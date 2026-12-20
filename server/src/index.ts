import express from "express";
import { createServer } from "http";
import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { ExtensionHub } from "./hub.js";
import { registerTools, startWatchNetCapture } from "./tools.js";
import { renderActions, watchRegistry } from "./watch.js";
import { sessionsToReap, type SessionState } from "./session-reaper.js";
import { log, initFileLog, trimLaunchdLog, DEFAULT_LOG_MAX_BYTES, DEFAULT_LOG_KEEP } from "./log.js";
import { handleListenError } from "./listen.js";
import { TOOLSETS, parseToolsets } from "./toolsets.js";
import { dataDir, ensureDataDirs, tightenPermissions } from "./datadir.js";
import { loadToken, TokenError } from "./token.js";
import { parseRetentionDays, scheduleRetention } from "./retention.js";
import { safeEqual } from "./ws-auth.js";

const PORT = Number(process.env.BRIDGE_PORT ?? 8765);
const HOST = "127.0.0.1";

// Single source of truth for the server version - read from package.json (../package.json
// relative to the compiled dist/index.js) so it can't drift from the release number.
const VERSION = (() => {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    return String(JSON.parse(readFileSync(pkgPath, "utf8")).version || "0.0.0");
  } catch {
    return "0.0.0";
  }
})();

// Everything this process creates - token, logs, captures (cookies, auth headers, bodies), recordings
// (cleartext form input), watch digests, and files under caller-chosen savePaths - is owner-only.
process.umask(0o077);

const DATA_DIR = dataDir();
// Create ~/.browser-bridge + playbooks/recordings/watch (0700) before anything is written.
ensureDataDirs(DATA_DIR);

// The server owns its log file and rotates it (launchd can't rotate StandardErrorPath). launchd.log is
// only the pre-logger crash catcher; keep it small. See log.ts / scripts/install-service.mjs.
const LOG_FILE = process.env.BRIDGE_LOG_FILE ?? join(DATA_DIR, "server.log");
if (LOG_FILE && LOG_FILE !== "off" && LOG_FILE !== "0") {
  initFileLog(LOG_FILE, {
    maxBytes: Number(process.env.BRIDGE_LOG_MAX_MB) > 0 ? Number(process.env.BRIDGE_LOG_MAX_MB) * 1024 * 1024 : DEFAULT_LOG_MAX_BYTES,
    keep: Number(process.env.BRIDGE_LOG_KEEP) >= 1 ? Number(process.env.BRIDGE_LOG_KEEP) : DEFAULT_LOG_KEEP,
  });
}
trimLaunchdLog(join(DATA_DIR, "launchd.log"));

let token: string;
try {
  token = loadToken({ dir: DATA_DIR });
} catch (e: any) {
  log(`[browser-bridge] FATAL: ${e instanceof TokenError ? e.message : `cannot load token: ${e?.message ?? e}`}`);
  process.exit(1);
}

// Tighten whatever an older version left world/group-readable. Async + best-effort: never blocks or
// fails startup.
void tightenPermissions(DATA_DIR)
  .then((r) => {
    if (r.dirs || r.files) log(`[browser-bridge] tightened permissions under ${DATA_DIR}: ${r.dirs} dir(s) -> 0700, ${r.files} file(s) -> 0600`);
  })
  .catch(() => undefined);

// Opt-in retention (BRIDGE_RETENTION_DAYS): OFF unless set - nothing is deleted by default.
const retentionDays = parseRetentionDays(process.env.BRIDGE_RETENTION_DAYS);
if (retentionDays) {
  log(`[browser-bridge] retention: pruning recordings/ + watch/ items older than ${retentionDays}d (BRIDGE_RETENTION_DAYS), at startup and daily`);
  scheduleRetention(DATA_DIR, retentionDays, log);
}

// Delivered to every connected agent (Claude Code + Codex) in the MCP initialize response.
const PLAYBOOK_INSTRUCTIONS =
  "Shared browser: for a user-opened or logged-in page, use tabs_list and browser_task(action=bind, tabId) on the matching existing tab. " +
  "Never reopen it or guess between duplicates. For new work use browser_task(action=start) before tab_new. Keep one taskId per parallel job. " +
  "Use snapshots before screenshots. Only tab_activate when the human asks to see progress. Stop on HUMAN_TAKEOVER, TARGET_LOST or FOREGROUND_REQUIRED. " +
  "Release the task when done. Leave user tabs open. " +
  "Repeatable browser tasks can be saved as reusable 'playbooks' (Markdown) under ~/.browser-bridge/playbooks/*.md " +
  "(or ./playbooks/*.md in a project). Before a repeatable task, check there for a matching playbook and run it " +
  "(dry-run first). After resolving a new repeatable task, offer to save it: use playbook_record_start/stop to " +
  "capture a draft, then distill it and playbook_save. Format, execution protocol, and safety rules are in " +
  "docs/PLAYBOOKS.md. Never store secrets, cookies, or ephemeral refs/requestIds in a playbook; destructive or " +
  "irreversible steps require explicit confirmation. " +
  "To record a live interaction as a replayable video, use session_record_start / session_record_stop (produces a " +
  "self-contained HTML replay with a play/scrub timeline); see docs/RECORDING.md. " +
  "WATCH MODE: when the user wants you to follow along while THEY browse ('watch what I do', 'monitor this site', " +
  "'tell me what that click sent'), call watch_start, then read the timeline with watch_read({since: cursor}) - it " +
  "returns labeled navigations/clicks/typing/submits plus a next cursor, and watch_read({waitMs}) blocks until " +
  "something happens. Trust health.state: 'blind' means capture is down, not that the user is idle. See docs/WATCH.md.";

const app = express();
app.disable("x-powered-by");
// Body parsing is mounted on /mcp AFTER the auth check (below), so an unauthenticated caller can't make
// the server buffer and parse a 20 MB body. A supported 10 MB image grows to about 13.4 MB when encoded
// as base64 in an MCP request.
const jsonBody = express.json({ limit: "20mb" });

const httpServer = createServer(app);
const hub = new ExtensionHub(httpServer, token, VERSION);

// ---- watch mode wiring ----
// The registry is a module singleton (registerTools runs per MCP session), so this is attached once,
// here, rather than inside a tool closure.
function handleWatchBatch(msg: any, receivedAt: number): void {
  {
    let session = msg.watchId ? watchRegistry.get(msg.watchId) : watchRegistry.forTab(msg.tabId);
    // A late or buffered batch must not resurrect a stopped or rolled-back watch.
    if (!session && msg.watchId && watchRegistry.stoppedInfo(msg.watchId)) return;
    // A watch_start is in flight and this batch may be its first: hold it until the session exists with
    // the caller's opts (see WatchRegistry.beginStart), instead of adopting it with defaults.
    if (!session && msg.watchId && watchRegistry.startPending) {
      watchRegistry.bufferPending(msg, receivedAt);
      return;
    }
    // A batch for a watch the server lost (a restart, before the extension's hello re-announce lands):
    // adopt it rather than dropping the human's browsing on the floor. The page has been holding these
    // events; recreating the session lets them - and every later one - land.
    if (!session && msg.watchId) session = watchRegistry.adopt(msg.watchId, msg.tabId, [msg.tabId], receivedAt);
    if (!session) return;
    // A FOLLOWED tab (target=_blank / window.open / OAuth popup) streams under the same watchId but a
    // new tabId. Bind it so its net rows (which arrive on the capture channel, keyed only by tabId)
    // resolve to this session, and so health.tabs / watch_stop know it exists. The extension's own
    // `opened` event folds into the "tab added" line, so this does not stage a duplicate.
    if (session.followTab(msg.tabId)) watchRegistry.bindTab(msg.tabId, session.watchId);
    session.ingest({ tabId: msg.tabId, frameId: msg.frameId }, msg.entries ?? [], receivedAt);
    // The page reports its own overflow-drop count; record it as a visible gap rather than losing a
    // stretch of browsing silently.
    if (msg.dropped) session.notePageDropped(msg.tabId, msg.dropped, receivedAt);
    // A tab the watch just followed needs its own network capture, or "capture everything" silently
    // stops at the tab the watch started on - which is exactly where an OAuth popup or a
    // target=_blank checkout flow goes.
    if (session.netCapture && !session.netSinks.has(msg.tabId)) {
      void startWatchNetCapture(hub, session, msg.tabId).catch((e) => {
        log(`[watch] could not capture network on tab ${msg.tabId}: ${e?.message ?? e}`);
      });
    }
    return;
  }
}
watchRegistry.setBatchHandler(handleWatchBatch);

hub.registerTap((msg, receivedAt) => {
  if (msg.type === "watch") {
    handleWatchBatch(msg, receivedAt);
    return;
  }
  // Net rows arrive on the capture channel (persist:true with no sink registered). Only fold the
  // ones belonging to a watched tab; a plain net_capture_start is none of watch mode's business.
  if (msg.type === "capture" && !msg.stream) {
    const session = watchRegistry.forTab(msg.tabId);
    if (!session) return;
    const rows = (msg.entries ?? []).filter((e: any) => e && e.kind === "net");
    if (rows.length) session.ingestNet({ tabId: msg.tabId }, rows, receivedAt);
  }
});
hub.onConnectionChange((connected) => watchRegistry.setConnected(connected, Date.now()));
hub.onHello((hello) => {
  // The extension tells us which tabs it is still watching. Re-bind them so a service-worker respawn
  // or a server restart resumes the same timeline instead of silently capturing into nothing.
  const announced = new Set<string>();
  for (const g of hello?.watch?.groups ?? []) {
    announced.add(g.watchId);
    // The extension still has this watch. If the server lost it (a restart), recreate it so the
    // timeline resumes instead of every re-sent page event being dropped as unknown - "total loss
    // after a server restart" was exactly this gap.
    const session = watchRegistry.get(g.watchId) ?? watchRegistry.adopt(g.watchId, g.rootTabId ?? g.tabs?.[0] ?? -1, g.tabs ?? [], Date.now());
    session.markBrowserFound();
    for (const tabId of g.tabs ?? []) watchRegistry.bindTab(tabId, g.watchId);
    if (g.swRestarted) session.noteGap("sw-restarted", g.gapMs ?? 0, Date.now());
  }
  // And the negative direction, which matters more: a session the browser did NOT announce is dead,
  // however healthy the socket looks. Without this the server reports "live" while every page has
  // disarmed itself - the exact silent blindness the timeline is supposed to make impossible.
  for (const session of watchRegistry.list()) {
    if (!announced.has(session.watchId)) session.markBrowserLost(Date.now());
  }
});

// BRIDGE_TOOLSETS: parsed once, applied to every MCP session (see toolsets.ts). Unset = every tool.
const toolsets = parseToolsets(process.env.BRIDGE_TOOLSETS);
if (toolsets.unknown.length) {
  log(`[browser-bridge] BRIDGE_TOOLSETS: ignoring unknown group(s) ${toolsets.unknown.join(", ")} (known: ${TOOLSETS.join(", ")}, all)`);
}

function buildMcpServer(): McpServer {
  const server = new McpServer({ name: "browser-bridge", version: VERSION }, { instructions: PLAYBOOK_INSTRUCTIONS });
  registerTools(server, hub, VERSION, { toolsets });
  return server;
}

// sessionId -> transport (each MCP client gets its own session; all share the hub)
const transports = new Map<string, StreamableHTTPServerTransport>();
// Liveness per session, so sessions whose client vanished without a DELETE can be reclaimed. Each
// one retains its own McpServer + every registered tool, so leaking them grows the heap by ~1.2MB
// apiece - enough to OOM a long-lived server. Kept alongside `transports`, same keys.
const sessionState = new Map<string, SessionState>();
const servers = new Map<string, McpServer>(); // needed to close the server, not just the transport

function reapIdleSessions(now = Date.now()): void {
  for (const sid of sessionsToReap(sessionState, now)) {
    const t = transports.get(sid);
    const s = servers.get(sid);
    // Drop our bookkeeping first: transport.close() fires onclose, which would otherwise re-enter.
    transports.delete(sid);
    sessionState.delete(sid);
    servers.delete(sid);
    void Promise.resolve()
      .then(() => t?.close())
      .then(() => s?.close())
      .catch(() => undefined); // already gone
    log(`[mcp] session reaped (idle): ${sid}`);
  }
}
// Unref'd so the sweep never holds the process open.
setInterval(() => reapIdleSessions(), 5 * 60 * 1000).unref();

function authorized(req: express.Request): boolean {
  const host = (req.headers.host ?? "").split(":")[0];
  if (host !== "127.0.0.1" && host !== "localhost") return false;
  const h = req.headers.authorization;
  // Constant-time: a plain === leaks how many leading characters matched.
  return typeof h === "string" && safeEqual(h, `Bearer ${token}`);
}

function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (authorized(req)) return next();
  res.status(401).json({
    jsonrpc: "2.0",
    error: { code: -32001, message: "Unauthorized: missing or invalid bearer token" },
    id: null,
  });
}

app.all("/mcp", requireAuth, jsonBody, async (req, res) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  let transport = sessionId ? transports.get(sessionId) : undefined;

  if (!transport) {
    if (req.method === "POST" && isInitializeRequest(req.body)) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          transports.set(sid, transport!);
          sessionState.set(sid, { lastSeen: Date.now(), inflight: 0 });
          servers.set(sid, server);
          log(`[mcp] session initialized: ${sid}`);
        },
      });
      transport.onclose = () => {
        const sid = transport!.sessionId;
        if (sid && transports.has(sid)) {
          transports.delete(sid);
          sessionState.delete(sid);
          servers.delete(sid);
          log(`[mcp] session closed: ${sid}`);
        }
      };
      const server = buildMcpServer();
      await server.connect(transport);
    } else if (sessionId) {
      // 404 (not 400) is what tells an MCP client its session is gone and it should re-initialize.
      // Reaping idle sessions is only safe because of this: a client that comes back gets one 404
      // and transparently starts a new session.
      res.status(404).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Session not found or expired: re-initialize." },
        id: null,
      });
      return;
    } else {
      res.status(400).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Bad request: no valid session. Send an initialize request first." },
        id: null,
      });
      return;
    }
  }

  // Mark activity for the whole life of the request, so a long poll (watch_read waits ~25s) is
  // never mistaken for an idle session and reaped mid-flight.
  const sid = transport.sessionId;
  const st = sid ? sessionState.get(sid) : undefined;
  if (st) {
    st.lastSeen = Date.now();
    st.inflight++;
  }
  try {
    await transport.handleRequest(req, res, req.body);
  } finally {
    if (st) {
      st.inflight--;
      st.lastSeen = Date.now();
    }
  }
});

app.get("/health", (_req, res) => {
  res.json({ ok: true, extensionConnected: hub.connected });
});

// Watch-mode timeline over plain HTTP. This is what makes watch mode genuinely continuous: MCP is
// pull-only and cannot wake an agent turn, but a Claude Code UserPromptSubmit hook can curl this and
// prepend recent activity to every message - no tool call, no approval prompt, no polling loop.
// Same bearer auth as /mcp; see docs/WATCH.md for the hook snippet.
app.get("/watch", (req, res) => {
  if (!authorized(req)) {
    res.status(401).json({ error: "Unauthorized: missing or invalid bearer token" });
    return;
  }
  const session = typeof req.query.watchId === "string" ? watchRegistry.get(req.query.watchId) : watchRegistry.sole();
  if (!session) {
    res.json({ watching: false, actions: [], text: "" });
    return;
  }
  const limit = Math.max(1, Math.min(Number(req.query.limit) || 100, 1000));
  const cursor = typeof req.query.since === "string" ? req.query.since : "";
  const i = cursor.lastIndexOf(":");
  // "<watchId>.<epoch>:<seq>" - the epoch identifies this incarnation, so a cursor from before a
  // server restart is detected rather than silently pointing past the head. See tools.ts parseCursor.
  const head = i > 0 ? cursor.slice(0, i) : "";
  const reset = !!head && head !== `${session.watchId}.${session.epoch}`;
  let sinceSeq = reset || i < 0 ? 0 : Number(cursor.slice(i + 1)) || 0;
  if (!cursor) sinceSeq = Math.max(0, session.lastSeq - limit);

  session.pump(Date.now());
  const out = session.read(sinceSeq, {}, limit, 40_000);
  const nextCursor = `${session.watchId}.${session.epoch}:${Math.max(out.scannedTo, sinceSeq)}`;
  const multiTab = new Set(out.actions.map((a) => a.tabId)).size > 1;
  if (req.query.format === "json") {
    res.json({ watching: true, nextCursor, dropped: out.dropped, more: out.more, reset, actions: out.actions });
    return;
  }
  res.type("text/plain").send(
    (out.actions.length ? renderActions(out.actions, { multiTab }) + "\n" : "") + `cursor: ${nextCursor}\n`
  );
});

// Last in the chain: express's default handler echoes the stack trace unless NODE_ENV=production
// (launchd doesn't set it). A malformed/oversized body is the caller's problem - answer with a generic
// JSON-RPC 400/413 and never internals.
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = typeof err?.status === "number" && err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status >= 500) log(`[http] internal error: ${err?.name ?? "error"}: ${String(err?.message ?? err).slice(0, 200)}`);
  if (res.headersSent) return;
  res.status(status).json({
    jsonrpc: "2.0",
    error: {
      code: status === 400 ? -32700 : status >= 500 ? -32603 : -32600,
      message: status === 413 ? "Request body too large" : status >= 500 ? "Internal error" : "Bad request",
    },
    id: null,
  });
});

// Sink writes are async (see CaptureSink), so drain them before exiting or an abrupt kill loses the
// tail of an in-progress capture / session recording / playbook draft. Guarded against a double
// signal, and time-boxed so a wedged fsync can't hang the shutdown.
let shuttingDown = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Watch digests live outside the hub. A failed sink must not cut another drain short.
    const drained = Promise.allSettled([watchRegistry.shutdown(Date.now()), hub.drainSinks()]).then((results) => {
      for (const result of results) if (result.status === "rejected") throw result.reason;
    });
    void Promise.race([drained, new Promise((_, reject) => setTimeout(() => reject(new Error("sink drain timed out")), 2_000))]).then(
      () => process.exit(0),
      (error) => { log(`[shutdown] ${String(error)}`); process.exit(1); }
    );
  });
}

// Without this the 'error' event is unhandled: a taken port crashes the process with a stack dump and
// launchd relaunches it instantly, forever. See listen.ts.
httpServer.on("error", (err: NodeJS.ErrnoException) => {
  void handleListenError(err, { port: PORT, host: HOST, log, exit: (code) => process.exit(code) });
});

httpServer.listen(PORT, HOST, () => {
  if (toolsets.enabled) log(`[browser-bridge] toolsets: ${[...toolsets.enabled].join(", ")} (BRIDGE_TOOLSETS)`);
  log(`[browser-bridge] listening on http://${HOST}:${PORT}`);
  log(`[browser-bridge] MCP endpoint:  http://${HOST}:${PORT}/mcp  (Authorization: Bearer <token>)`);
  log(`[browser-bridge] extension WS:  ws://${HOST}:${PORT}/ws  (HMAC challenge-response; the token never crosses the wire)`);
  // Log the token FILE PATH, never the token value: a printed secret would linger in the log files.
  log(`[browser-bridge] token file: ${process.env.BRIDGE_TOKEN !== undefined ? "(BRIDGE_TOKEN env)" : join(DATA_DIR, "token")}`);
  if (LOG_FILE && LOG_FILE !== "off" && LOG_FILE !== "0") log(`[browser-bridge] log file: ${LOG_FILE} (rotated)`);
});
