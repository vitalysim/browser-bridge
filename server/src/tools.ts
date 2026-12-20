import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { writeFileSync, readFileSync, renameSync, copyFileSync, unlinkSync, mkdirSync, mkdtempSync, rmSync, existsSync } from "fs";
import { writeFile as writeFileAsync } from "fs/promises";
import { homedir, tmpdir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { CALL_TIMEOUT_MS, type ExtensionHub } from "./hub.js";
import { reserveOutput } from "./output-path.js";
import { CaptureSink } from "./capture-sink.js";
import { inlineAssets } from "./rrweb-inline.js";
import { classifyError, resultObject, stepFailure, truncateForText } from "./result.js";
import { logCall } from "./log.js";
import { isToolEnabled, parseToolsets, type ToolsetSelection } from "./toolsets.js";
import { versionSkewWarning } from "./version.js";
import { buildHar, parseSessionEventsStream } from "./capture-format.js";
import { renderAxSnapshot, type AxSnapshot } from "./ax.js";
import { registerEmulateTools } from "./emulate.js";
import { downloadVerdict, DEFAULT_STALL_MS } from "./download-watch.js";
import { inputHubTimeout, SCREENSHOT_HUB_TIMEOUT_MS } from "./timeouts.js";
import { currentTask, withTask, type BrowserTarget, requestSignal, throwIfCancelled, withRequestSignal } from "./request-context.js";
import {
  DEFAULT_INCLUDE,
  defaultWatchOpts,
  renderActions,
  watchRegistry,
  type Action,
  type ActionKind,
  type WatchSession,
} from "./watch.js";

const MAX_TEXT_CHARS = 60_000;

// First bound the ring scan cheaply. fitWatchPage checks the exact final encoding.
const WATCH_CHAR_BUDGET = 40_000;
// After the first matching action, wait this long for the rest of the burst so a flurry of activity
// returns as one batch instead of one action per round trip.
const WATCH_SETTLE_MS = 300;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const MAX_BATCH_ACTIONS = 50;

// get_page_text paging. The default slice leaves headroom under MAX_TEXT_CHARS for the JSON envelope
// (title/url plus escaping of quotes/newlines), so a page never falls into the prefix-preview path,
// which would have no way to fetch the rest.
const PAGE_TEXT_DEFAULT_CHARS = 40_000;
const PAGE_TEXT_MAX_CHARS = 55_000;

/**
 * Slice the extension's {title, url, text} to one page: {text, totalChars, offset, nextOffset|null}.
 * If JSON escaping would still push the envelope over budget, the slice shrinks until it fits, so the
 * agent always gets a valid page and an exact nextOffset. Exported for tests.
 */
export function pageTextSlice(
  r: any,
  opts: { tabId?: number; offset?: number; maxChars?: number },
  budget = MAX_TEXT_CHARS - 500
): Record<string, unknown> {
  const full: string = typeof r?.text === "string" ? r.text : "";
  const totalChars = full.length;
  const offset = Math.min(Math.max(0, Math.floor(opts.offset ?? 0)), totalChars);
  let take = Math.max(1, Math.min(Math.floor(opts.maxChars ?? PAGE_TEXT_DEFAULT_CHARS), PAGE_TEXT_MAX_CHARS));
  const build = (n: number) => {
    const end = Math.min(totalChars, offset + n);
    return {
      // The extension does not report which tab it read; echo the caller's tabId when given.
      ...(opts.tabId !== undefined ? { tabId: opts.tabId } : {}),
      ...(r && typeof r === "object" ? { ...r, text: undefined } : {}),
      text: full.slice(offset, end),
      totalChars,
      offset,
      nextOffset: end < totalChars ? end : null,
    };
  };
  let out = build(take);
  while (take > 1 && JSON.stringify(out).length > budget) {
    take = Math.floor(take / 2);
    out = build(take);
  }
  return out;
}

// Tools that drive the page on the agent's behalf. A watch timeline entry whose ts falls in one of
// these calls' windows is labeled [agent], so the agent's own clicks/fills are told apart from the
// human's. The window runs from just before the call to a short tail after it, covering the folded
// click/input and the reorder hold (see WatchSession.reorderMs).
const AGENT_ACTION_TOOLS = new Set([
  "click", "fill", "type", "press_key", "navigate", "scroll", "hover",
  "go_back", "go_forward", "input", "file_upload", "paste_image", "paste_html",
]);
const AGENT_ACTION_SLACK_MS = 1500;

// Parallel same-origin script fetches for `analyze deep:true`. Bounded on purpose - see the call site.
const DEEP_SCRIPT_CONCURRENCY = 6;

// Tools browser_batch may run. An ALLOWLIST, not a denylist, and deliberately narrow: the MCP client
// prompts for permission per tool call, so a batch approved once would otherwise run N tools
// unprompted. The bar for membership is that batching the tool adds no approval surface - it either
// changes nothing outside the page the caller is already driving, or it changes nothing at all.
//
// Deliberately NOT batchable, and each for a reason:
//   cookies_get / storage_dump      - read HttpOnly cookies and origin storage (data exposure)
//   cookies_set/delete, storage_*   - mutate credentials and origin state
//   identity_capture / purge        - snapshot or destroy credential sets
//   intercept_start/stop/resolve    - can rewrite live traffic
//   request_to_curl                 - reproduces the real sent Cookie header (see note below)
//   fuzz, authz_matrix, replay_request, analyze - issue outbound requests to a target
//   download_resource, file_upload, paste_image, save_page, export_har - cross the disk boundary
//   playbook_* , session_record_*, render_recording_video - persist artifacts
//   watch_start / watch_stop        - register content scripts, may attach the debugger, write artifacts
//   input, cdp_eval, tab_close, console_start/stop, net_capture_start, debugger_detach
//                                   - attach/detach the debugger or close tabs (visible side effects)
const BATCHABLE_TOOLS = new Set([
  // navigation + interaction: the sequences batching exists to collapse
  "navigate",
  "go_back",
  "go_forward",
  "tabs_list",
  "tab_new",
  "tab_activate",
  "click",
  "fill",
  "hover",
  "type",
  "press_key",
  "scroll",
  "wait_for",
  // page reads
  "snapshot",
  "ax_snapshot",
  "get_page_text",
  "screenshot",
  "eval_js",
  // pure computation - no I/O at all
  "jwt_decode",
  "response_diff",
  // status reads - server-local or a trivial extension query; no page state touched
  "bridge_status",
  "debugger_status",
  "identity_list",
  "session_record_status",
  // capture-buffer reads. These CAN surface auth headers and cookies, but only for traffic the user
  // already opted into capturing: each is downstream of a start tool (net_capture_start,
  // console_start, intercept_start) that is deliberately NOT batchable. So the credential-bearing
  // read stays gated behind an explicit, separately-approved capture - unlike cookies_get, which
  // works cold and is therefore excluded. (request_to_curl is excluded for the same reason: with a
  // requestId it reproduces the real sent Cookie header, and its ad-hoc path is a pure echo that
  // gains nothing from batching.)
  "net_get_requests",
  "net_get_body",
  "net_get_ws_frames",
  "console_get",
  "intercept_pending",
  // watch_read is the same shape of read: a server-local buffer downstream of watch_start, which is
  // itself not batchable. Its waitMs is forced to 0 inside a batch so it can never stall the sequence.
  "watch_read",
  "watch_status",
  // watch_detail reads the watch's own network JSONL (already gated behind network:true at start).
  "watch_detail",
]);

// The check and synchronous filesystem operation must stay in the same event-loop turn.
function checkOutput(path: string): void {
  if (CaptureSink.pathInUse(path)) throw new Error(`another active capture is already writing ${path}`);
}

// Expand a leading ~/ to the home dir (Node fs doesn't do it). For playbook/record paths.
const expandHome = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

// Watch cursors are "<watchId>.<epoch>:<seq>" and opaque to the caller. The epoch identifies the
// server-side INCARNATION: the extension keeps its watch group across a server restart, so the
// watchId alone is stable while the seq counter restarts at 0 - and a pre-restart cursor would then
// be accepted as current and silently point past the head (0 actions, dropped:0, while the human is
// actively browsing). The epoch makes that stale cursor detectable instead.
function parseCursor(cursor?: string): { watchId: string | null; epoch: string | null; seq: number } {
  if (!cursor) return { watchId: null, epoch: null, seq: 0 };
  const i = cursor.lastIndexOf(":");
  if (i < 0) return { watchId: null, epoch: null, seq: Number(cursor) || 0 };
  const head = cursor.slice(0, i);
  const seq = Number(cursor.slice(i + 1)) || 0;
  const dot = head.lastIndexOf(".");
  if (dot < 0) return { watchId: head || null, epoch: null, seq };
  return { watchId: head.slice(0, dot) || null, epoch: head.slice(dot + 1) || null, seq };
}

/** True when the cursor came from a different watch, or from a previous incarnation of this one. */
function cursorIsStale(c: { watchId: string | null; epoch: string | null }, s: { watchId: string; epoch: string }) {
  if (!c.watchId) return false;
  return c.watchId !== s.watchId || c.epoch !== s.epoch;
}

const multiTab = (actions: Action[]) => new Set(actions.map((a) => a.tabId)).size > 1;

/**
 * Attach a durable network capture to one tab of a watch.
 *
 * One file per tab (`<base>.net.<tabId>.jsonl`) because CaptureSink is keyed by tab and a tab's
 * capture is torn down independently. `persistBodies` fetches each response body eagerly at
 * load-finish, which is the only way to keep it: Chrome evicts a body once its document is replaced,
 * so an on-demand net_get_body after a navigation returns "No resource with given identifier found".
 *
 * Exported because index.ts calls it when a NEW tab joins a network-enabled watch.
 */
export async function startWatchNetCapture(hub: ExtensionHub, session: WatchSession, tabId: number): Promise<string | null> {
  const cfg = session.netCapture;
  if (!cfg || session.netSinks.has(tabId)) return null;
  const path = `${cfg.basePath}.net.${tabId}.jsonl`;
  const attach = async () => {
    mkdirSync(dirname(path), { recursive: true });
    const sink = new CaptureSink(path);
    try {
      const r = await hub.call("net_capture_start", {
        tabId, persist: true, persistBodies: cfg.bodies, maxEntries: cfg.maxEntries,
        excludeExtensionTraffic: true,
      });
      if (r?.tabId !== tabId) throw new Error("extension did not return the captured tabId");
      hub.registerCaptureSink(tabId, sink);
      return sink;
    } catch (error) {
      sink.close();
      await sink.drain();
      throw error;
    }
  };
  const pending = attach();
  session.netSinks.set(tabId, pending);
  try {
    await pending;
    return path;
  } catch (error) {
    session.netSinks.delete(tabId);
    throw error;
  }
}

// Shared by normal stop and failed startup. Stop accepting new followed tabs before awaiting
// pending attaches. A streamed done may have already removed the sink from the hub.
async function finishWatch(hub: ExtensionHub, session: WatchSession): Promise<void> {
  session.netCapture = null;
  const errors: unknown[] = [];
  for (const [tabId, pending] of session.netSinks) {
    try {
      const sink = await pending;
      if (hub.activeCaptureSink(tabId) === sink) {
        await hub.call("debugger_detach", { tabId }).catch(() => {});
        if (hub.activeCaptureSink(tabId) === sink) await hub.closeCaptureSink(tabId);
      }
      await sink.drain?.();
    } catch (error) {
      errors.push(error);
    }
  }
  session.stop(Date.now());
  watchRegistry.remove(session.watchId);
  await session.drainSink().catch((error) => { errors.push(error); });
  if (errors.length) throw errors[0];
}

/**
 * Find one captured request in a watch's on-disk network JSONL, by requestId.
 *
 * The full traffic (headers, bodies, timing) is one file per tab (`<base>.net.<tabId>.jsonl`), so
 * watch_detail can drill into a timeline `net` line without starting a separate capture. Scans the
 * files for the tabs the watch attached to; returns the matching row or null.
 */
export function findWatchNetRow(session: WatchSession, requestId: string): any | null {
  const cfg = session.netCapture;
  if (!cfg) return null;
  for (const tabId of session.netSinks.keys()) {
    const path = `${cfg.basePath}.net.${tabId}.jsonl`;
    if (!existsSync(path)) continue;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    // Scan from the end: a request the agent just saw is near the tail of the file.
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.trim() || !line.includes(requestId)) continue;
      try {
        const row = JSON.parse(line);
        if (row && row.kind === "net" && row.requestId === requestId) return row;
      } catch {
        /* torn line - keep scanning */
      }
    }
  }
  return null;
}

// Parse pixel dimensions from a PNG or JPEG buffer (header only).
function imageDims(buf: Buffer): { width: number; height: number } | null {
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }; // PNG IHDR
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let o = 2;
    while (o + 9 < buf.length) {
      if (buf[o] !== 0xff) {
        o++;
        continue;
      }
      const marker = buf[o + 1];
      if (marker >= 0xc0 && marker <= 0xc3) return { height: buf.readUInt16BE(o + 5), width: buf.readUInt16BE(o + 7) };
      o += 2 + buf.readUInt16BE(o + 2);
    }
  }
  return null;
}

// `hint` is what a truncated result tells the agent to do instead. Pass one only when the tool really
// has a narrowing/paging parameter; the default hint is deliberately tool-agnostic.
function textResult(value: unknown, hint?: string) {
  // Structure-aware so a trimmed result is still valid JSON (see result.ts); a blind slice of a JSON
  // string yields something no agent can parse.
  const { text } = truncateForText(value, MAX_TEXT_CHARS, hint);
  return { content: [{ type: "text" as const, text }] };
}

// Page before textResult can trim the payload. Rebuild metadata for each candidate so
// escaped JSON, rendered text and the cursor all describe exactly the actions delivered.
function fitWatchPage(actions: Action[], render: (page: Action[]) => string) {
  let text = render(actions);
  if (text.length <= MAX_TEXT_CHARS) return textResult(text);
  let lo = 0, hi = actions.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = render(actions.slice(0, mid));
    if (candidate.length <= MAX_TEXT_CHARS) {
      lo = mid;
      text = candidate;
    } else hi = mid - 1;
  }
  if (!lo) throw new Error("Result too large for one watch action or its metadata. Narrow the filter or use the digest file.");
  return textResult(text);
}

function errorResult(err: unknown) {
  // Keep the human-readable message, and prefix a stable machine code the agent can branch on.
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text" as const, text: `Error [${classifyError(err)}]: ${message}` }],
    isError: true,
    _meta: { code: classifyError(err) },
  };
}

const tabIdParam = z
  .number()
  .optional()
  .describe("Target from tabs_list. Defaults to the bound task tab, or the active tab in legacy foreground mode.");

const withSnapshotParam = z
  .boolean()
  .optional()
  .describe("Also return a fresh shallow snapshot (as `snapshot`) after the action, to skip a separate follow-up snapshot call.");

const timeoutMsParam = z
  .number()
  .optional()
  .describe("Max ms to auto-wait for the element to become actionable (found + visible + enabled). Default 5000. On failure the result is {notActionable, reason: 'not-found-after…'|'hidden'|'disabled'|'covered'}.");

// The extension's own actionability budget (background.ts `interact`, default 5000) is independent of
// the hub's per-call timer. Without this the hub would fire at CALL_TIMEOUT_MS while the extension is
// still retrying - the caller gets a timeout error but the browser still acts. Mirrors wait_for's
// `+5_000` slack. Math.max so the budget can only ever GROW: the default stays exactly CALL_TIMEOUT_MS.
const actionHubTimeout = (t?: number) => Math.max(CALL_TIMEOUT_MS, (t ?? 5_000) + 5_000);

const onDialogParam = z
  .enum(["accept", "dismiss"])
  .optional()
  .describe(
    "Answer any alert/confirm/prompt this action opens (within ~3s) instead of leaving it open: 'accept' = OK, " +
      "'dismiss' = Cancel. What was shown is returned in dialogs[]. Omit to leave dialogs for the user."
  );
const promptTextParam = z.string().optional().describe("Text to answer a prompt() with when onDialog is 'accept'");

const keepAliveParam = z
  .boolean()
  .optional()
  .describe(
    "Hidden tab (window covered/minimized/other desktop, or another tab in front) renders no frames, so rAF-driven UIs " +
      "(React-Aria, Radix…) may not update. When the target tab is hidden the action keeps it rendering via the debugger " +
      "for the action's duration - automatically if a debugger session already exists or the action is trusted; " +
      "true = also attach the debugger for it (banner); false = never. Results report tabHidden/keptAlive/warning."
  );

const waitUntilParam = z
  .enum(["load", "domcontentloaded", "none"])
  .optional()
  .describe(
    "When to return: 'load' (default) waits for the full load event, 'domcontentloaded' for the DOM to be parsed, " +
      "'none' returns as soon as the navigation is issued. Waiting is capped at ~20s; if the cap is hit the result " +
      "has loadTimedOut:true (the page may still be usable)."
  );

export interface RegisterOptions {
  /** Which tool groups to register (see toolsets.ts). Defaults to BRIDGE_TOOLSETS, i.e. all when unset. */
  toolsets?: ToolsetSelection;
}

/**
 * Wrap a tool handler with one structured stderr line per call (see log.ts). Logs the tool name, a
 * numeric tabId (from the args, else the result), duration and outcome - NEVER parameter values.
 * Exported for tests.
 */
export function withCallLog(name: string, handler: (args: any, extra?: any) => Promise<any>) {
  return async (args: any, extra?: any) => {
    const t0 = performance.now();
    try {
      const out = await handler(args, extra);
      try {
        const obj = resultObject(out);
        const f = stepFailure(out, obj);
        logCall({ tool: name, tabId: args?.tabId ?? obj?.tabId, ms: performance.now() - t0, outcome: f?.outcome ?? "ok", detail: f?.reason });
      } catch {
        /* logging must never fail a call */
      }
      return out;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logCall({ tool: name, tabId: args?.tabId, ms: performance.now() - t0, outcome: "error", detail: `[${classifyError(err)}] ${msg}` });
      throw err;
    }
  };
}

export function registerTools(server: McpServer, hub: ExtensionHub, version = "0.0.0", opts: RegisterOptions = {}) {
  const toolsets = opts.toolsets ?? parseToolsets(process.env.BRIDGE_TOOLSETS);
  // Every registered tool, so browser_batch can invoke the SAME handler the MCP layer would - no
  // duplicated dispatch logic to drift. The schema is kept because calling a handler directly
  // bypasses the SDK's own zod validation, so batch must re-validate each item itself.
  const targets = new Map<string, BrowserTarget>();
  if (server.server) {
    const previous = server.server.onclose;
    server.server.onclose = () => {
      const keys = Array.from(targets.values()).filter(t => t.mode).map(t => t.key);
      if (keys.length) void hub.call("release_tasks", { keys }, 3000).catch(() => {});
      targets.clear();
      previous?.();
    };
  }
  const taskId = z.string().min(1).max(100).optional().describe("Optional task name for parallel work on this MCP client. Omit for the default task.");
  const registry = new Map<string, { schema: z.ZodRawShape; handler: (args: any, extra?: any) => Promise<any> }>();

  // Async request context carries the SDK's AbortSignal through every nested hub call.
  const tool = (
    name: string,
    description: string,
    inputSchema: z.ZodRawShape,
    handler: (args: any, extra?: any) => Promise<any>
  ) => {
    // BRIDGE_TOOLSETS: a tool outside the chosen groups is simply not registered (nor batchable).
    if (!isToolEnabled(name, toolsets)) return;
    // Acting tools mark the window they run in as agent-driven, so watch mode labels the clicks/fills
    // they cause as [agent] rather than as the human's. Done here (not in each handler) so it also
    // covers the batched path, which invokes `handler` directly and would otherwise bypass it.
    const acting = AGENT_ACTION_TOOLS.has(name)
      ? async (args: any, extra?: any) => {
          const from = Date.now();
          try {
            return await handler(args, extra);
          } finally {
            const sess = (args?.tabId !== undefined ? watchRegistry.forTab(args.tabId) : undefined) ?? watchRegistry.sole();
            // Trusted (debugger-driven) input produces isTrusted events just like the human's, so the
            // window may claim those; synthetic input is identified by isTrusted:false alone.
            const trustedInput = !!args?.trusted || name === "input" || name === "paste_html";
            sess?.noteAgentCall(from, Date.now() + AGENT_ACTION_SLACK_MS, trustedInput);
          }
        }
      : handler;
    // Logged here (not at the MCP layer) so batched steps get their own line too.
    const wrapped = withCallLog(name, acting);
    registry.set(name, { schema: inputSchema, handler: wrapped });
    const scoped = "tabId" in inputSchema || ["browser_task", "browser_batch", "tab_new", "download_resource", "render_recording_video"].includes(name);
    server.registerTool(name, { description, inputSchema: scoped ? { ...inputSchema, taskId } : inputSchema }, async (args: any, extra: any) => {
      try {
        return await withRequestSignal(extra?.signal, async () => {
          throwIfCancelled();
          const { taskId: label = "", ...input } = args ?? {};
          let target = targets.get(label);
          if (label && name !== "browser_task" && !target?.mode) {
            throw Object.assign(new Error("Start or bind this taskId with browser_task first."), { code: "TARGET_REQUIRED" });
          }
          if (!target) {
            if (targets.size >= 128) throw new Error("Release an unused browser_task before starting another task.");
            target = { key: randomUUID() };
            if (name !== "browser_task" || input.action === "start" || input.action === "bind") targets.set(label, target);
          }
          const out = await withTask(target, name, () => wrapped(input, extra));
          if (name === "browser_task" && input.action === "release" && !out.isError) targets.delete(label);
          return out;
        });
      } catch (err) {
        return errorResult(err);
      }
    });
  };

  tool(
    "browser_task",
    "Start background work before tab_new, or bind a user-provided logged-in tab in place by tabId from tabs_list. " +
      "The task remembers its tab across calls and batches. Use status for child tabs and pauses. Release ends targeting without closing tabs. " +
      "Use distinct taskId values for parallel jobs. Only the human can resume a paused tab.",
    {
      action: z.enum(["start", "bind", "status", "release"]),
      tabId: z.number().int().positive().optional().describe("Required for bind. Existing tabs stay in their current window."),
      mode: z.enum(["background", "shared"]).optional().describe("background uses a separate unfocused window for new tabs. shared opens inactive tabs."),
    },
    async ({ action, tabId, mode }) => {
      if (action === "bind" && tabId == null) throw new Error("Provide the tabId from tabs_list to bind.");
      return textResult(await hub.call("browser_task", { action, tabId, mode }));
    }
  );

  tool(
    "tabs_list",
    "List all open browser tabs with their id, title, url, and active state. Use short:true for a compact form (id, title, origin, active - no path/query) when you only need to identify tabs, e.g. by site.",
    {
      short: z
        .boolean()
        .optional()
        .describe("Return id, title, origin (scheme+host only), and active - omitting the full url's path/query, which can carry long opaque ids."),
    },
    async ({ short }) => textResult(await hub.call("tabs_list", { short }))
  );

  tool(
    "tab_new",
    "Open and target a new browser tab. In background mode the agent window stays unfocused. Returns the new tab's id once the page finishes loading (see waitUntil).",
    {
      url: z.string().describe("URL to open"),
      regularWindow: z.boolean().optional().describe("Open in a regular, non-incognito window regardless of which window is active"),
      waitUntil: waitUntilParam,
    },
    async ({ url, regularWindow, waitUntil }) => textResult(await hub.call("tab_new", { url, regularWindow, waitUntil }))
  );

  tool(
    "tab_activate",
    "Bring a tab to the foreground (focuses its window too).",
    { tabId: z.number().describe("Tab id from tabs_list") },
    async ({ tabId }) => textResult(await hub.call("tab_activate", { tabId }))
  );

  tool(
    "tab_close",
    "Close one or more tabs by id (from tabs_list). Pass tabId for a single tab or tabIds for several.",
    {
      tabId: z.number().optional().describe("Single tab id to close"),
      tabIds: z.array(z.number()).optional().describe("Multiple tab ids to close"),
    },
    async ({ tabId, tabIds }) => {
      const ids = [...(tabIds ?? []), ...(tabId !== undefined ? [tabId] : [])];
      if (ids.length === 0) throw new Error("Provide tabId or tabIds");
      return textResult(await hub.call("tab_close", { tabIds: ids }));
    }
  );

  tool(
    "navigate",
    "Navigate a tab to a URL and wait for the page to finish loading (see waitUntil). If the page's beforeunload " +
      "dialog blocks the navigation this reports it (navigated:false) instead of success - resolve it with handle_dialog.",
    { url: z.string().describe("URL to navigate to"), tabId: tabIdParam, waitUntil: waitUntilParam },
    async ({ url, tabId, waitUntil }) => textResult(await hub.call("navigate", { url, tabId, waitUntil }))
  );

  tool(
    "get_page_text",
    "Get the visible text content of a page (title, url, and rendered body text). The primary tool for reading " +
      "pages, e.g. summarizing a feed. Reads `innerText` (rendered text) by default, which OMITS `display:none` / " +
      "collapsed content (e.g. un-expanded accordion bodies). Set includeHidden:true to read `textContent` instead, " +
      "capturing hidden-but-present DOM (loses some block line breaks). Truly virtualized/unmounted content still " +
      "needs a scroll/expand first. Long pages are PAGED: the result carries totalChars and nextOffset - call again " +
      "with offset:nextOffset to read the rest (nextOffset is null on the last page).",
    {
      tabId: tabIdParam,
      includeHidden: z.boolean().optional().describe("Include display:none/collapsed text via textContent (default false = rendered innerText only)"),
      offset: z.number().int().min(0).optional().describe("Character offset into the page text to start from (default 0); pass the previous result's nextOffset"),
      maxChars: z
        .number()
        .int()
        .min(1)
        .max(PAGE_TEXT_MAX_CHARS)
        .optional()
        .describe(`Max characters of text to return (default ${PAGE_TEXT_DEFAULT_CHARS}, max ${PAGE_TEXT_MAX_CHARS})`),
    },
    async ({ tabId, includeHidden, offset, maxChars }) => {
      const r = await hub.call("get_page_text", { tabId, includeHidden });
      return textResult(pageTextSlice(r, { tabId, offset, maxChars }), "page with offset/maxChars (see nextOffset)");
    }
  );

  tool(
    "snapshot",
    "List the interactive elements on the page - links, buttons, inputs, selects, ARIA widgets (tab, option, " +
      "checkbox, switch, combobox, slider, treeitem...), summary, contenteditable, focusable/onclick elements, " +
      "cursor:pointer clickables, and visually-hidden checkboxes/radios via their label - including iframes and " +
      "open shadow DOM. RECOMMENDED DEFAULT for finding something to act on. Each element: {ref, tag, role, name, " +
      "type, value, checked/selected/expanded/disabled, inViewport, frameId (child frames)}; empty fields omitted. " +
      "A NAMELESS element (icon-only button, sidebar item) gets `hint` instead: its tooltip/title, data-testid=..., " +
      "data-key=..., id=..., or icon:<name> (e.g. icon:play) - use it to pick or build a selector. " +
      "Ordered by priority: open dialogs/popovers first, then in-viewport, then the rest. Result has count/total/" +
      "truncated (+hint) - when truncated, pass a higher limit, filter, or viewportOnly. When a modal is open, " +
      "elements behind it are marked behindModal:true (modalOnly:true drops them). Refs work with click/fill/hover/" +
      "type/scroll. Taking ANY snapshot (snapshot or ax_snapshot) invalidates refs from earlier snapshots. " +
      "deep:true also reaches CLOSED shadow roots via the debugger (banner; deep refs need trusted:true actions).",
    {
      tabId: tabIdParam,
      deep: z.boolean().optional().describe("Pierce closed shadow roots via chrome.debugger (shows banner)"),
      limit: z.number().int().min(1).max(2000).optional().describe("Max elements/refs across all frames (default 400, max 2000)"),
      filter: z.string().optional().describe("Only elements whose tag/role/type/name/hint/value/href contains this text (case-insensitive)"),
      viewportOnly: z.boolean().optional().describe("Only elements currently in the viewport"),
      modalOnly: z.boolean().optional().describe("When a modal dialog is open, list only elements inside it"),
    },
    async ({ tabId, deep, limit, filter, viewportOnly, modalOnly }) =>
      textResult(await hub.call("snapshot", { tabId, deep, limit, filter, viewportOnly, modalOnly }))
  );

  tool(
    "click",
    "Click an element, identified by a ref from snapshot or a CSS selector. Auto-waits for the element to be " +
      "actionable (found + visible + enabled, default 5s). If the element is covered by an overlay it " +
      "auto-escalates to a real trusted CDP click (via:'trusted', shows the banner) unless autoTrusted:false / " +
      "noEscalate:true. Background tasks default to no escalation. Set trusted:true to force the trusted path (also required for deep-snapshot refs). " +
      "Result reports via:'synthetic'|'trusted' plus {url, title, urlChanged, newTabId?}, or {notActionable, reason} on failure. " +
      "If the click may open an alert/confirm/prompt, pass onDialog so the click answers it itself (reported in dialogs[]); " +
      "otherwise the dialog stays open for the user and later calls on that tab fail until it is closed.",
    {
      ref: z.number().optional().describe("Element ref from a prior snapshot call"),
      selector: z.string().optional().describe("CSS selector (alternative to ref)"),
      trusted: z.boolean().optional().describe("Force a real trusted click via chrome.debugger (shows banner)"),
      autoTrusted: z.boolean().optional().describe("Escalate to a trusted click when the target is covered (default true)"),
      noEscalate: z.boolean().optional().describe("Never auto-escalate to trusted; report {notActionable} instead"),
      onDialog: onDialogParam,
      promptText: promptTextParam,
      timeoutMs: timeoutMsParam,
      withSnapshot: withSnapshotParam,
      keepAlive: keepAliveParam,
      tabId: tabIdParam,
    },
    async ({ ref, selector, trusted, autoTrusted, noEscalate, onDialog, promptText, timeoutMs, withSnapshot, keepAlive, tabId }) => {
      if (ref === undefined && !selector) throw new Error("Provide either ref or selector");
      return textResult(
        await hub.call(
          "click",
          { ref, selector, trusted, autoTrusted, noEscalate, onDialog, promptText, timeoutMs, withSnapshot, keepAlive, tabId },
          actionHubTimeout(timeoutMs)
        )
      );
    }
  );

  tool(
    "fill",
    "Fill a text input, textarea, select, or contenteditable element with a value. Auto-waits for the element " +
      "to be actionable (default 5s). Uses React's native value setter (+ input/change) for inputs, and " +
      "execCommand('insertText') for contenteditable/rich editors (ProseMirror/Quill/CodeMirror) so the value " +
      "registers. Returns {filled, via?} or {notActionable, reason}.",
    {
      value: z.string().describe("Text value to set"),
      ref: z.number().optional().describe("Element ref from a prior snapshot call"),
      selector: z.string().optional().describe("CSS selector (alternative to ref)"),
      timeoutMs: timeoutMsParam,
      withSnapshot: withSnapshotParam,
      keepAlive: keepAliveParam,
      tabId: tabIdParam,
    },
    async ({ value, ref, selector, timeoutMs, withSnapshot, keepAlive, tabId }) => {
      if (ref === undefined && !selector) throw new Error("Provide either ref or selector");
      return textResult(await hub.call("fill", { value, ref, selector, timeoutMs, withSnapshot, keepAlive, tabId }, actionHubTimeout(timeoutMs)));
    }
  );

  tool(
    "hover",
    "Hover an element (dispatches pointerover/mouseover/mouseenter/mousemove) to reveal " +
      "hover-triggered menus. Identify it by ref from snapshot or a CSS selector. Set trusted:true " +
      "for a real cursor move via the debugger (shows banner) that also triggers pure-CSS :hover styling.",
    {
      ref: z.number().optional().describe("Element ref from a prior snapshot call"),
      selector: z.string().optional().describe("CSS selector (alternative to ref)"),
      trusted: z.boolean().optional().describe("Use a real trusted mouse move via chrome.debugger (fires CSS :hover; shows banner)"),
      timeoutMs: timeoutMsParam,
      withSnapshot: withSnapshotParam,
      keepAlive: keepAliveParam,
      tabId: tabIdParam,
    },
    async ({ ref, selector, trusted, timeoutMs, withSnapshot, keepAlive, tabId }) => {
      if (ref === undefined && !selector) throw new Error("Provide either ref or selector");
      return textResult(await hub.call("hover", { ref, selector, trusted, timeoutMs, withSnapshot, keepAlive, tabId }, actionHubTimeout(timeoutMs)));
    }
  );

  tool(
    "type",
    "Type text character-by-character into an element (dispatches real keydown/keypress/input/keyup " +
      "per character), for autocomplete/typeahead fields that ignore fill's single-shot value set. " +
      "Identify it by ref from snapshot or a CSS selector. Set trusted:true for real (isTrusted) " +
      "keystrokes with real timing via the debugger (shows banner).",
    {
      text: z.string().describe("Text to type"),
      ref: z.number().optional().describe("Element ref from a prior snapshot call"),
      selector: z.string().optional().describe("CSS selector (alternative to ref)"),
      trusted: z.boolean().optional().describe("Use real trusted keystrokes via chrome.debugger (shows banner)"),
      timeoutMs: timeoutMsParam,
      withSnapshot: withSnapshotParam,
      keepAlive: keepAliveParam,
      tabId: tabIdParam,
    },
    async ({ text, ref, selector, trusted, timeoutMs, withSnapshot, keepAlive, tabId }) => {
      if (ref === undefined && !selector) throw new Error("Provide either ref or selector");
      return textResult(await hub.call("type", { text, ref, selector, trusted, timeoutMs, withSnapshot, keepAlive, tabId }, actionHubTimeout(timeoutMs)));
    }
  );

  tool(
    "press_key",
    "Send a keyboard key or combo (e.g. 'Enter', 'Escape', 'Tab', 'Shift+Tab', 'ArrowDown', 'Control+a') to the " +
      "focused element, in whichever frame holds focus. Synthetic by default: Enter submits the field's form only " +
      "if the page didn't preventDefault() the keydown; Tab/Shift+Tab move focus. Set trusted:true for real " +
      "(isTrusted) key events via the debugger (shows banner). Returns {pressed, target, url, title, urlChanged, newTabId?}.",
    {
      key: z.string().describe("Key value or combo, e.g. 'Enter', 'Shift+Tab'"),
      trusted: z.boolean().optional().describe("Use a real trusted key press via chrome.debugger (shows banner)"),
      onDialog: onDialogParam,
      promptText: promptTextParam,
      withSnapshot: withSnapshotParam,
      keepAlive: keepAliveParam,
      tabId: tabIdParam,
    },
    async ({ key, trusted, onDialog, promptText, withSnapshot, keepAlive, tabId }) =>
      textResult(await hub.call("press_key", { key, trusted, onDialog, promptText, withSnapshot, keepAlive, tabId }))
  );

  tool(
    "input",
    "Raw COORDINATE-level trusted input via CDP Input - for targets the element-based click/fill/type can't reach: " +
      "a <canvas> remote desktop (VNC/RDP/Amazon DCV), a game, a WebGL/drawing app. Coordinates are CSS VIEWPORT " +
      "pixels (top-left origin); since screenshots are DEVICE pixels, map them with the dpr the screenshot tool " +
      "returns: inputCoord = screenshotPixel / dpr + viewportOffset (per axis; offset is zero for viewport shots). Trusted (isTrusted) events via chrome.debugger, so it shows the " +
      "banner. Actions: mouse_move · left_click/right_click/middle_click · double_click · left_mouse_down/left_mouse_up " +
      "(held drags) · left_click_drag (x,y → x2,y2) · scroll (dx/dy at x,y) · type (per-char keystrokes to the FOCUSED " +
      "element - click the field/canvas first) · key (a key or combo like 'Enter', 'Escape', 'ctrl+c', 'ctrl+shift+k'). " +
      "NOTE: on a hidden/backgrounded tab the tab is kept rendering for the duration of the input (debugger focus " +
      "emulation; result has tabHidden/keptAlive), but it stops rendering again afterwards - use activate:true (or " +
      "tab_activate) to watch later updates. For ordinary DOM, prefer click/fill/type.",
    {
      action: z
        .enum(["mouse_move", "left_click", "right_click", "middle_click", "double_click", "left_mouse_down", "left_mouse_up", "left_click_drag", "scroll", "type", "key"])
        .describe("The input action"),
      x: z.number().optional().describe("X in CSS viewport pixels (required for mouse actions)"),
      y: z.number().optional().describe("Y in CSS viewport pixels (required for mouse actions)"),
      x2: z.number().optional().describe("Drag end X (left_click_drag)"),
      y2: z.number().optional().describe("Drag end Y (left_click_drag)"),
      dx: z.number().optional().describe("Horizontal wheel delta (scroll)"),
      dy: z.number().optional().describe("Vertical wheel delta (scroll; negative = up)"),
      text: z.string().optional().describe("Text to type char-by-char into the focused element (action:type)"),
      key: z.string().optional().describe("Key or combo (action:key), e.g. 'Enter', 'Escape', 'ArrowUp', 'ctrl+c'"),
      code: z.string().optional().describe("Explicit CDP key code escape hatch, e.g. 'KeyC' (with action:key)"),
      keyCode: z.number().optional().describe("Explicit Windows virtual key code escape hatch (with action:key)"),
      clickCount: z.number().optional().describe("Click count for a click action (default 1)"),
      activate: z.boolean().optional().describe("Foreground the tab first so you can observe the result (default false)"),
      tabId: tabIdParam,
    },
    async (args) => {
      if (["mouse_move", "left_click", "right_click", "middle_click", "double_click", "left_mouse_down", "left_mouse_up", "scroll", "left_click_drag"].includes(args.action) && (args.x === undefined || args.y === undefined))
        throw new Error(`input action '${args.action}' requires x and y (CSS viewport pixels)`);
      if (args.action === "type" && args.text === undefined) throw new Error("input action 'type' requires text");
      if (args.action === "key" && !args.key && !args.code) throw new Error("input action 'key' requires key or code");
      return textResult(await hub.call("input", args, inputHubTimeout(args)));
    }
  );

  tool(
    "go_back",
    "Navigate the tab back in its history (like the browser Back button).",
    { tabId: tabIdParam },
    async ({ tabId }) => textResult(await hub.call("go_back", { tabId }))
  );

  tool(
    "go_forward",
    "Navigate the tab forward in its history (like the browser Forward button).",
    { tabId: tabIdParam },
    async ({ tabId }) => textResult(await hub.call("go_forward", { tabId }))
  );

  tool(
    "handle_dialog",
    "Accept or dismiss a JavaScript dialog (alert/confirm/prompt/beforeunload) that is blocking a tab. While a " +
      "dialog is open the page's JS is frozen, so injected tools time out - their error says to call this. Uses " +
      "chrome.debugger (shows the banner). Returns {handled:true, type, message} or {handled:false} when no dialog is showing.",
    {
      tabId: tabIdParam,
      accept: z.boolean().optional().describe("true (default) = OK/Leave; false = Cancel/Stay"),
      promptText: z.string().optional().describe("Text to enter into a prompt() dialog before accepting"),
    },
    async ({ tabId, accept, promptText }) => textResult(await hub.call("handle_dialog", { tabId, accept, promptText }))
  );

  tool(
    "file_upload",
    "Set a file on an <input type=file> element, identified by ref or CSS selector. Provide EITHER " +
      "base64 (contents, keep under ~5 MB; banner-free) OR path (an absolute local file path Chrome " +
      "can read; uses the debugger's DOM.setFileInputFiles - most reliable, no size limit, shows banner).",
    {
      base64: z.string().optional().describe("File contents, base64-encoded (banner-free path)"),
      filename: z.string().optional().describe("File name to present to the page (with base64)"),
      path: z.string().optional().describe("Absolute local file path (uses chrome.debugger; shows banner)"),
      mimeType: z.string().optional().describe("MIME type, e.g. 'image/png'. Defaults to application/octet-stream."),
      ref: z.number().optional().describe("Element ref from a prior snapshot call"),
      selector: z.string().optional().describe("CSS selector (alternative to ref)"),
      tabId: tabIdParam,
    },
    async ({ base64, filename, path, mimeType, ref, selector, tabId }) => {
      if (ref === undefined && !selector) throw new Error("Provide either ref or selector");
      if (!base64 && !path) throw new Error("Provide either base64 (contents) or path (local file path)");
      return textResult(await hub.call("file_upload", { base64, filename, path, mimeType, ref, selector, tabId }));
    }
  );

  tool(
    "paste_html",
    "Paste formatted HTML through the real clipboard into the focused rich-text editor. Uses a trusted paste so the platform saves its editor model. Replaces the clipboard; never submits a form.",
    { html: z.string().max(1000000), text: z.string().max(1000000), tabId: tabIdParam },
    async ({ html, text, tabId }) => textResult(await hub.call("paste_html", { html, text, tabId }, 45000))
  );

  tool(
    "paste_image",
    "Paste a LOCAL IMAGE into a rich-text / contenteditable field that accepts pasted images (comment " +
      "boxes, compose editors, etc.). For an <input type=file> use file_upload instead. Target by ref or " +
      "CSS selector; give the image as base64 or an absolute local path. Banner-free (synthetic events); " +
      "method 'paste' (default), 'drop', or 'both' - some editors accept one but not the other. Set " +
      "trusted:true for STRICT editors that ignore synthetic events (e.g. YesWeHack): puts the image on the " +
      "real OS clipboard and sends a genuine Cmd/Ctrl+V via chrome.debugger (shows the banner; needs the " +
      "Chrome window focused/frontmost).",
    {
      base64: z.string().optional().describe("Image contents, base64-encoded"),
      path: z.string().optional().describe("Absolute local image path (read by the server)"),
      mimeType: z.string().optional().describe("e.g. image/png (inferred from a path's extension if omitted)"),
      method: z.enum(["paste", "drop", "both"]).optional().describe("Synthetic delivery: paste (default), drop, or both"),
      trusted: z.boolean().optional().describe("Real clipboard + trusted Cmd/Ctrl+V via chrome.debugger (for strict editors; shows banner)"),
      ref: z.number().optional().describe("Element ref from a prior snapshot call"),
      selector: z.string().optional().describe("CSS selector (alternative to ref)"),
      tabId: tabIdParam,
    },
    async ({ base64, path, mimeType, method, trusted, ref, selector, tabId }) => {
      if (ref === undefined && !selector) throw new Error("Provide either ref or selector");
      let b64 = base64;
      let mt = mimeType;
      if (path) {
        const buf = readFileSync(path);
        if (buf.length > 10 * 1024 * 1024) throw new Error("Image too large (>10 MB)");
        b64 = buf.toString("base64");
        if (!mt) {
          const ext = (path.toLowerCase().split(".").pop() || "");
          mt = ({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", svg: "image/svg+xml" } as Record<string, string>)[ext] || "application/octet-stream";
        }
      }
      if (!b64) throw new Error("Provide either base64 (image contents) or path (local image file)");
      return textResult(await hub.call("paste_image", { base64: b64, mimeType: mt ?? "image/png", method, trusted, ref, selector, tabId }, 45_000));
    }
  );

  tool(
    "scroll",
    "Scroll the page or a scroll container. With ref/selector and no dy/dx/direction: scroll that element into " +
      "view. With ref/selector AND dy/dx/direction: scroll the element's nearest scrollable container (inner " +
      "panes, virtualized lists, Gmail/Slack message lists). With neither: scroll the window - or, if the document " +
      "itself doesn't scroll (app shells), the scroll container under the viewport center. Returns {scrolled, " +
      "container:'window'|'tag#id', scrollTop, atStart, atEnd} - atEnd:true means no more content is reachable " +
      "by scrolling further (yet; infinite lists may load more after a moment).",
    {
      ref: z.number().optional().describe("Element ref from the latest snapshot"),
      selector: z.string().optional().describe("CSS selector (searched in all frames; the visible/top-frame match wins)"),
      dy: z.number().optional().describe("Vertical pixels (positive = down). Default 600 when nothing else is given."),
      dx: z.number().optional().describe("Horizontal pixels (positive = right)"),
      direction: z.enum(["up", "down", "left", "right", "top", "bottom"]).optional().describe("Scroll by `amount` (default 80% of the container) or jump to top/bottom"),
      amount: z.number().optional().describe("Pixels per direction step (default 80% of the container's visible size)"),
      withSnapshot: withSnapshotParam,
      tabId: tabIdParam,
    },
    async ({ ref, selector, dy, dx, direction, amount, withSnapshot, tabId }) =>
      textResult(await hub.call("scroll", { ref, selector, dy, dx, direction, amount, withSnapshot, tabId }))
  );

  tool(
    "screenshot",
    "Screenshot a tab. Default: banner-free visible-viewport PNG. Options (these use chrome.debugger, " +
      "showing the banner): fullPage:true captures the ENTIRE scrollable page; scale (e.g. 2) renders at " +
      "high DPI/retina; format 'jpeg'+quality for smaller files; selector clips to one element; savePath " +
      "writes the image to that absolute path and returns metadata instead of the (possibly large) inline image.",
    {
      tabId: tabIdParam,
      allowDebugger: z.boolean().optional().describe("Allow a background CDP screenshot. Attaching the debugger can resize the human window."),
      fullPage: z.boolean().optional().describe("Capture the entire scrollable page (chrome.debugger)"),
      scale: z.number().optional().describe("Device scale factor, e.g. 2 for retina-crisp output"),
      format: z.enum(["png", "jpeg"]).optional().describe("Image format (default png)"),
      quality: z.number().optional().describe("JPEG quality 0-100 (default 90)"),
      selector: z.string().optional().describe("Clip to this CSS element instead of the page/viewport"),
      savePath: z.string().optional().describe("Absolute path to write the image to (returns metadata, not the image)"),
    },
    async ({ tabId, fullPage, scale, format, quality, selector, savePath, allowDebugger }) => {
      const r = await hub.call("screenshot", { tabId, fullPage, scale, format, quality, selector, allowDebugger }, SCREENSHOT_HUB_TIMEOUT_MS);
      const buf = Buffer.from(r.base64, "base64");
      const dims = imageDims(buf);
      const mimeType = r.format === "jpeg" ? ("image/jpeg" as const) : ("image/png" as const);
      // Viewport/visibility metadata: dpr maps screenshot device-pixels → CSS input coords
      // (inputCoord = screenshotPixel / dpr); visibilityState + warning flag a throttled/stale frame.
      const view = { wasHidden: r.wasHidden, focusEmulated: r.focusEmulated, dpr: r.dpr, devicePixelRatio: r.devicePixelRatio, viewportOffset: r.viewportOffset, capture: r.capture, cssWidth: r.cssWidth, cssHeight: r.cssHeight, visibilityState: r.visibilityState, hidden: r.hidden, hasFocus: r.hasFocus };
      if (savePath) {
        checkOutput(savePath);
        writeFileSync(savePath, buf);
        return textResult({ path: savePath, bytes: buf.length, width: dims?.width, height: dims?.height, format: r.format, ...view, warning: r.warning });
      }
      const meta =
        `${dims?.width ?? "?"}×${dims?.height ?? "?"} ${r.format}, ${buf.length} bytes` +
        (r.dpr ? ` · dpr ${r.dpr} · css ${r.cssWidth}×${r.cssHeight} · ${r.visibilityState}` : "") +
        (r.focusEmulated ? " · focus emulated for hidden capture" : "") +
        (r.viewportOffset ? ` · viewportOffset (${r.viewportOffset.x}, ${r.viewportOffset.y})` : "") +
        (r.warning ? `\n⚠ ${r.warning}` : "");
      return {
        content: [
          { type: "image" as const, data: r.base64, mimeType },
          { type: "text" as const, text: meta },
        ],
      };
    }
  );

  tool(
    "download_resource",
    "Download a resource (URL) to disk using Chrome's own download engine - reliably handles files " +
      "up to 100MB and well beyond (pass a larger maxBytes, or omit it, for bigger files), with correct " +
      "binary handling and the real browser session's cookies sent automatically. Banner-free (no " +
      "chrome.debugger involved). Cookie/Host/Origin/Referer/Content-Length headers are browser-forbidden " +
      "and ignored; Authorization works for token-gated downloads. Always uses the live browser session - " +
      "can't be pointed at a captured identity's snapshotted cookies.",
    {
      url: z.string().describe("URL of the resource to download"),
      savePath: z.string().optional().describe("Absolute destination path; if omitted, the file stays wherever Chrome's Downloads folder puts it"),
      filename: z.string().optional().describe("Initial relative filename/subpath within Chrome's Downloads directory"),
      headers: z.record(z.string(), z.string()).optional().describe("Extra request headers, e.g. Authorization"),
      maxBytes: z.number().optional().describe("Cancel the download if size exceeds this (bytes). Omit for unlimited (the default)."),
      timeoutMs: z.number().optional().describe("Max time to wait for completion (default 600000 = 10 min; large/slow downloads may need more)"),
      stallTimeoutMs: z
        .number()
        .optional()
        .describe(`Fail if no bytes arrive for this long (default ${DEFAULT_STALL_MS}; 0 disables). A dangerous-file prompt or a paused download fails immediately.`),
    },
    async ({ url, savePath, filename, headers, maxBytes, timeoutMs, stallTimeoutMs }) => {
      // Retain the download id even if cancellation races creation, so cleanup can cancel it.
      const start = await withRequestSignal(undefined, () => hub.call("download_resource", { url, filename, headers }, 20_000));
      const cap = maxBytes; // undefined = unlimited, as documented
      const overallTimeout = timeoutMs ?? 600_000;
      const deadline = Date.now() + overallTimeout;
      const progress = { lastBytes: 0, lastProgressAt: Date.now() };
      let status: any;
      try {
        throwIfCancelled();
        while (true) {
          status = await hub.call("download_status", { downloadId: start.downloadId }, 10_000);
          const v = downloadVerdict(status, progress, { now: Date.now(), cap, stallMs: stallTimeoutMs, downloadId: start.downloadId });
          if (v.kind === "complete") break;
          if (v.kind === "fail") {
            if (v.cancel) await hub.call("download_cancel", { downloadId: start.downloadId }, 10_000).catch(() => {});
            throw new Error(v.message);
          }
          if (Date.now() > deadline) {
            throw new Error(
              `Timed out after ${overallTimeout}ms waiting for download to complete (downloadId ${start.downloadId} may still be running - check chrome://downloads or retry).`
            );
          }
          await sleep(750);
        }
        throwIfCancelled();
        let outPath = status.filename;
        if (savePath && savePath !== status.filename) {
          checkOutput(savePath);
          try {
            renameSync(status.filename, savePath);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "EXDEV") {
              copyFileSync(status.filename, savePath);
              unlinkSync(status.filename);
            } else throw e;
          }
          outPath = savePath;
        }
        return textResult({ path: outPath, bytes: status.fileSize ?? status.bytesReceived, mimeType: status.mime, url });
      } catch (error) {
        if (requestSignal()?.aborted) {
          await withRequestSignal(undefined, () => hub.call("download_cancel", { downloadId: start.downloadId }, 10_000)).catch(() => {});
        }
        throw error;
      }
    }
  );

  tool(
    "eval_js",
    "Evaluate JavaScript in the page's main world and return its JSON-serialized result. Banner-free by " +
      "default (injected eval). On strict-CSP pages that forbid `unsafe-eval`, it **auto-falls back to CDP " +
      "`Runtime.evaluate`** (see cdp_eval), which bypasses the CSP but shows the debugger banner - the result " +
      "then includes `via:\"cdp-fallback\"`. Set `noFallback:true` to fail instead, or `cdp:true` to skip " +
      "straight to the CDP path. Use `awaitPromise:false` if you don't want to await a returned Promise.",
    {
      code: z.string().describe("JavaScript to evaluate (expression or statements)"),
      cdp: z.boolean().optional().describe("Force the CDP Runtime.evaluate path (bypasses CSP; shows the banner)"),
      noFallback: z.boolean().optional().describe("Do not fall back to CDP if the page CSP blocks in-page eval"),
      awaitPromise: z.boolean().optional().describe("Await a returned Promise (default true)"),
      timeoutMs: z.number().optional().describe("Max time to wait for the result (default 30000). Raise it if the code awaits/polls for longer than 30s."),
      tabId: tabIdParam,
    },
    async (args) => textResult(await hub.call("eval_js", args, args.timeoutMs ?? 30_000))
  );

  tool(
    "cdp_eval",
    "Evaluate JavaScript in the page's real main-world context via CDP `Runtime.evaluate` - the DevTools-" +
      "console path, which **is not subject to the page's CSP `unsafe-eval`**, so it runs arbitrary code on " +
      "strict-CSP sites (Copilot, HackerOne, YesWeHack…) where `eval_js` is blocked. Unlike the isolated-world " +
      "read/interact tools, this reaches the page's live JS: in-memory state, framework internals, closures, and " +
      "the app's own functions. Uses `chrome.debugger`, so it **shows the debugging banner** (auto-detaches when " +
      "idle). `eval_js` already auto-falls back to this on CSP-blocked pages; call `cdp_eval` directly when you " +
      "want the CDP path unconditionally.",
    {
      code: z.string().describe("JavaScript to evaluate (expression or statements) in the page's main world"),
      awaitPromise: z.boolean().optional().describe("Await a returned Promise (default true)"),
      timeoutMs: z.number().optional().describe("Max time to wait for the result (default 30000). Raise it for a long await/poll inside the evaluated code (the fixed 30s cap otherwise kills it)."),
      tabId: tabIdParam,
    },
    async (args) => textResult(await hub.call("cdp_eval", args, args.timeoutMs ?? 30_000))
  );

  tool(
    "wait_for",
    "Wait for an element to reach a state, in any frame and open shadow DOM. Target by selector, text, and/or " +
      "role(+name) - all given criteria must hold for the same element. state: visible (default), attached, " +
      "hidden, detached (hidden/detached must hold in every frame). Returns {found, state, elapsedMs, matchCount, " +
      "tag, name, ref (when the element is in the latest snapshot), frameId}. An invalid selector errors " +
      "immediately. With no selector/text/role it just sleeps timeoutMs (default 1000ms).",
    {
      selector: z.string().optional().describe("CSS selector"),
      text: z.string().optional().describe("Visible text the element contains (case-insensitive, whitespace-normalized)"),
      role: z.string().optional().describe("ARIA role (explicit or implicit), e.g. 'button', 'dialog', 'link'"),
      name: z.string().optional().describe("With role: accessible-name substring (case-insensitive)"),
      state: z.enum(["attached", "visible", "hidden", "detached"]).optional().describe("Condition to wait for (default visible)"),
      timeoutMs: z.number().optional().describe("Max wait in ms (default 10000 with a target; sleep length without one, default 1000)"),
      tabId: tabIdParam,
    },
    async ({ selector, text, role, name, state, timeoutMs, tabId }) =>
      textResult(
        await hub.call(
          "wait_for",
          { selector, text, role, name, state, timeoutMs, tabId },
          (timeoutMs ?? (selector || text || role ? 10_000 : 1_000)) + 5_000
        )
      )
  );

  // ---- chrome.debugger (CDP) mode: network capture. Attaching shows Chrome's
  // "started debugging this browser" banner and conflicts with open DevTools on that tab. ----

  tool(
    "net_capture_start",
    "Start capturing network traffic on a tab via chrome.debugger (shows the debugging banner). Then " +
      "navigate/reload the tab to capture its load traffic, and read it with net_get_requests. The in-memory " +
      "buffer is a ring capped at maxEntries (default 500). Set persist:true + savePath to ALSO stream each " +
      "finished request and WebSocket frame to a JSON-Lines file on disk - a DURABLE record that survives the " +
      "ring cap and (up to the last ~300ms batch) a service-worker crash. NOTE: persistence is durability, NOT " +
      "continuity - if the SW dies the debugger detaches and capture stops until you restart it; the file keeps " +
      "what was captured before that. persistBodies:true also writes response bodies (heavier).",
    {
      urlFilter: z.string().optional().describe("Only buffer requests whose URL contains this substring"),
      excludeExtensionTraffic: z
        .boolean()
        .optional()
        .describe("Drop non-http(s) requests - i.e. traffic from your OTHER installed extensions, which inject scripts and fonts into every page and can outnumber the page's own requests 20:1. Default false (capture everything)."),
      persist: z.boolean().optional().describe("Also stream finished requests/frames to savePath as JSON Lines (durable, survives ring cap + SW crash)"),
      savePath: z.string().optional().describe("Absolute path for the persist JSONL file (required when persist:true)"),
      persistBodies: z.boolean().optional().describe("Include response bodies in the persisted stream (heavier; fetched eagerly at load-finish)"),
      maxEntries: z.number().optional().describe("In-memory ring cap for requests (default 500, max 5000)"),
      tabId: tabIdParam,
    },
    async ({ urlFilter, persist, savePath, persistBodies, maxEntries, tabId, excludeExtensionTraffic }) => {
      if (!persist) {
        return textResult(await hub.call("net_capture_start", { urlFilter, maxEntries, tabId, excludeExtensionTraffic }));
      }
      if (!savePath) throw new Error("persist:true requires savePath");
      if (hub.captureSinkPathInUse(savePath)) throw new Error(`another active capture is already writing ${savePath}`);
      const sink = new CaptureSink(savePath); // opens the file now → a bad path fails THIS call, not mid-stream
      try {
        const r = await hub.call("net_capture_start", { urlFilter, persist: true, persistBodies: !!persistBodies, maxEntries, tabId, excludeExtensionTraffic });
        if (r?.tabId == null) throw new Error("extension did not return the captured tabId");
        hub.registerCaptureSink(r.tabId, sink);
        return textResult({ ...r, persist: true, savePath });
      } catch (e) {
        sink.close();
        await sink.drain();
        throw e;
      }
    },
  );

  tool(
    "net_get_requests",
    "Return captured network requests (method, url, status, headers, timing). Set includeBodies:true " +
      "to also fetch response bodies (size-capped). Filter by urlFilter substring.",
    {
      urlFilter: z.string().optional().describe("Only return requests whose URL contains this substring"),
      includeBodies: z.boolean().optional().describe("Also fetch response bodies (slower, size-capped)"),
      limit: z.number().optional().describe("Max requests to return (default 100, newest kept)"),
      tabId: tabIdParam,
    },
    async ({ urlFilter, includeBodies, limit, tabId }) =>
      textResult(await hub.call("net_get_requests", { urlFilter, includeBodies, limit, tabId }, 60_000), "narrow with urlFilter/limit, or drop includeBodies"),
  );

  tool(
    "net_get_body",
    "Fetch a single captured response body by requestId (from net_get_requests).",
    { requestId: z.string().describe("requestId from net_get_requests"), tabId: tabIdParam },
    async ({ requestId, tabId }) => textResult(await hub.call("net_get_body", { requestId, tabId })),
  );

  tool(
    "debugger_detach",
    "Detach the debugger from a tab (removes the debugging banner) and clears its capture buffer.",
    { tabId: tabIdParam },
    async ({ tabId }) => textResult(await hub.call("debugger_detach", { tabId })),
  );

  tool(
    "debugger_status",
    "Report debugger sessions: whether a tab is attached/capturing, buffered request count, idle time, live emulate_* overrides (emulating). " +
      "Omit tabId to list all sessions.",
    { tabId: z.number().optional().describe("Tab id; omit to list all sessions") },
    async ({ tabId }) => textResult(await hub.call("debugger_status", { tabId })),
  );

  // ---- web-security capabilities: WS frames, identities, in-session replay, authz diffing ----

  tool(
    "net_get_ws_frames",
    "Return captured WebSocket / EventSource frames (dir, opcode, payload) from the active capture. " +
      "Requires net_capture_start first.",
    {
      urlFilter: z.string().optional().describe("Only frames whose socket URL contains this substring"),
      limit: z.number().optional().describe("Max frames (default 200, newest kept)"),
      tabId: tabIdParam,
    },
    async ({ urlFilter, limit, tabId }) => textResult(await hub.call("net_get_ws_frames", { urlFilter, limit, tabId }), "narrow with urlFilter/limit"),
  );

  tool(
    "identity_capture",
    "Snapshot the current tab's session as a named identity: cookies (incl. HttpOnly, via the debugger), " +
      "local/sessionStorage, and any Authorization bearer seen in the capture buffer. Log in as the account " +
      "first, then capture. Use the names with replay_request/authz_matrix. Shows the debugging banner.",
    {
      name: z.string().describe("Identity name, e.g. 'A', 'B', or 'admin'"),
      domain: z.string().optional().describe("Only keep cookies for this domain (e.g. 'example.com')"),
      tabId: tabIdParam,
    },
    async ({ name, domain, tabId }) => textResult(await hub.call("identity_capture", { name, domain, tabId })),
  );

  tool(
    "identity_list",
    "List captured identities (name, cookie count, whether a bearer was captured).",
    {},
    async () => textResult(await hub.call("identity_list", {})),
  );

  tool(
    "identity_purge",
    "Delete a captured identity from memory.",
    { name: z.string().describe("Identity name to remove") },
    async ({ name }) => textResult(await hub.call("identity_purge", { name })),
  );

  tool(
    "replay_request",
    "Re-issue a request from the tab's live session (an in-session Repeater). Give a requestId (from " +
      "net_get_requests) or an ad-hoc {url,method,headers,body}; optional overrides {url,method,headers,body}. " +
      "A captured request is replayed with ALL its headers fetch() can set (Authorization, CSRF, x-*, Accept...; " +
      "not Cookie/Host/Origin/sec-*/hop-by-hop); an override header set to \"\" removes it. " +
      "Overriding the url to another host still sends those captured headers (incl. Authorization) there, and the " +
      "default session identity uses credentials:'include', so the target host's own cookies go too. " +
      "Set identity to send as a captured identity or 'anon' (strips cookies/bearer) - this uses the CDP Fetch " +
      "path to override forbidden headers like Cookie. Returns {status,headers,body}. Shows the banner when identity/forbidden headers are used.",
    {
      requestId: z.string().optional().describe("requestId from net_get_requests to replay"),
      url: z.string().optional().describe("Ad-hoc request URL (if no requestId)"),
      method: z.string().optional().describe("HTTP method (default GET)"),
      headers: z.record(z.string(), z.string()).optional().describe("Ad-hoc request headers"),
      body: z.string().optional().describe("Request body"),
      overrides: z
        .object({ url: z.string().optional(), method: z.string().optional(), headers: z.record(z.string(), z.string()).optional(), body: z.string().optional() })
        .optional()
        .describe("Fields to override on the base request"),
      identity: z.string().optional().describe("Send as this captured identity, or 'anon'"),
      viaAppClient: z.boolean().optional().describe("Replay through the PAGE'S OWN fetch (main world) so the app's CSRF tokens, auth interceptors, and service worker apply (practically same-origin; result via:'app-fetch'). Default uses the banner-free background fetch."),
      tabId: tabIdParam,
    },
    async (args) => textResult(await hub.call("replay_request", args, 45_000)),
  );

  tool(
    "authz_matrix",
    "Access-control (BOLA/IDOR/BFLA) oracle: replay each captured request under each identity and diff the " +
      "responses. Flags when a non-baseline identity (or 'anon') reaches the same resource as the baseline. " +
      "Set mutateIds:true to also probe an id+1 neighbor. Shows the banner.",
    {
      requestIds: z.array(z.string()).describe("requestIds (from net_get_requests) to test"),
      identities: z.array(z.string()).describe("Identity names to replay as; first is the baseline. Include 'anon' to test unauthenticated."),
      mutateIds: z.boolean().optional().describe("Also replay an id+1 neighbor of each request"),
      tabId: tabIdParam,
    },
    async ({ requestIds, identities, mutateIds, tabId }) => {
      const res = await hub.call("authz_matrix", { requestIds, identities, mutateIds, tabId }, 90_000);
      // annotate cells with response_diff vs the baseline identity + access-control flags
      for (const row of res.rows ?? []) {
        const base = row.cells?.[0];
        for (const cell of row.cells ?? []) {
          if (!base || cell === base || cell.error) continue;
          cell.diff = responseDiff(base, cell);
          if (cell.status && cell.status < 400 && cell.diff.similarity > 0.6)
            cell.flag = "ACCESS-CONTROL: reached the same resource as the baseline identity";
          else if (cell.identity === "anon" && cell.status && cell.status < 400) cell.flag = "BROKEN-AUTH: anonymous access succeeded";
        }
      }
      return textResult(res);
    },
  );

  tool(
    "response_diff",
    "Structurally diff two responses (status equality, length delta, token-Jaccard similarity with " +
      "nonce/CSRF/timestamp noise suppressed). Pass a and b as {status, body}.",
    {
      a: z.object({ status: z.number().optional(), body: z.string().optional() }).describe("Baseline response"),
      b: z.object({ status: z.number().optional(), body: z.string().optional() }).describe("Comparison response"),
    },
    async ({ a, b }) => textResult(responseDiff(a as any, b as any)),
  );

  // ---- intercept (live request/response tampering via CDP Fetch) ----
  const interceptSet = z
    .object({
      url: z.string().optional(),
      method: z.string().optional(),
      headers: z.record(z.string(), z.string()).optional(),
      postData: z.string().optional(),
      errorReason: z.string().optional(),
    })
    .optional();
  const interceptResponse = z
    .object({
      status: z.number().optional(),
      headers: z.record(z.string(), z.string()).optional(),
      body: z.string().optional(),
      bodyIsBase64: z.boolean().optional(),
    })
    .optional();

  tool(
    "intercept_start",
    "Begin live request/response interception on the tab (Burp-Proxy style, via CDP Fetch - shows the debugger " +
      "banner). Matching requests pause; a paused request that matches a `rules` entry is auto-resolved, otherwise " +
      "it queues for intercept_pending/intercept_resolve. WARNING: a paused request blocks the page until resolved.",
    {
      patterns: z
        .array(z.any())
        .optional()
        .describe("CDP Fetch patterns, e.g. [{urlPattern:'*://api.example.com/*'}]; add {requestStage:'Response'} for responses. Defaults from `stage`."),
      stage: z.enum(["Request", "Response", "both"]).optional().describe("Shortcut for default patterns (default Request)"),
      rules: z
        .array(
          z.object({
            match: z
              .object({
                urlContains: z.string().optional(),
                method: z.string().optional(),
                resourceType: z.string().optional(),
                stage: z.enum(["Request", "Response"]).optional(),
              })
              .optional(),
            action: z.enum(["continue", "fail", "fulfill", "modify"]).optional(),
            set: interceptSet,
            response: interceptResponse,
          }),
        )
        .optional()
        .describe("Auto-apply rules matched top-to-bottom against each paused request"),
      tabId: tabIdParam,
    },
    async (args) => textResult(await hub.call("intercept_start", args)),
  );

  tool(
    "intercept_pending",
    "List requests/responses currently paused by interception, awaiting resolution. Set withBodies to also fetch " +
      "Response-stage bodies.",
    { withBodies: z.boolean().optional().describe("Fetch response bodies for Response-stage paused entries"), tabId: tabIdParam },
    async (args) => textResult(await hub.call("intercept_pending", args)),
  );

  tool(
    "intercept_resolve",
    "Resolve a paused request: continue (optionally mutating via `set`: url/method/headers/postData), fail " +
      "(block it), or fulfill/modify (synthesize/replace the response via `response`: status/headers/body). Pass a " +
      "requestId (from intercept_pending) or all:true.",
    {
      requestId: z.string().optional().describe("Paused requestId from intercept_pending"),
      all: z.boolean().optional().describe("Apply to every currently-paused entry"),
      action: z.enum(["continue", "fail", "fulfill", "modify"]).optional().describe("Default continue"),
      set: interceptSet,
      response: interceptResponse,
      tabId: tabIdParam,
    },
    async (args) => textResult(await hub.call("intercept_resolve", args)),
  );

  tool(
    "intercept_stop",
    "Stop interception, release any still-paused requests, and disable CDP Fetch (removes the banner after idle).",
    { tabId: tabIdParam },
    async (args) => textResult(await hub.call("intercept_stop", args)),
  );

  // ---- fuzz (intruder) ----
  tool(
    "fuzz",
    "Intruder-style fuzzer over a request template, fired from the live session (banner-free). Returns per-request " +
      "{status,length,timeMs,contentType,snippet} with anomalies (deviating status/length or errors) flagged first. " +
      "Modes: 'sniper' (default; one marker, payloads[]), 'pitchfork' (multiple markers, i-th of each payloadSets[]), " +
      "'clusterbomb' (all combinations of payloadSets[]), 'race' (fire raceCount identical requests together for " +
      "race-condition testing - best-effort single-packet via concurrent release). Pairs with response_diff/authz_matrix.",
    {
      template: z
        .union([
          z.string(),
          z.object({ url: z.string(), method: z.string().optional(), headers: z.record(z.string(), z.string()).optional(), body: z.string().optional() }),
        ])
        .describe("URL string containing the marker(s), or {url,method,headers,body} with the marker(s) in any field"),
      mode: z.enum(["sniper", "pitchfork", "clusterbomb", "race"]).optional().describe("Attack type (default sniper)"),
      payloads: z.array(z.string()).optional().describe("sniper: payloads substituted for `marker` (one request each)"),
      payloadSets: z.array(z.array(z.string())).optional().describe("pitchfork/clusterbomb: one payload array per marker"),
      markers: z.array(z.string()).optional().describe("pitchfork/clusterbomb marker strings (default ['§1§','§2§',…])"),
      marker: z.string().optional().describe("sniper/race single marker (default §)"),
      payload: z.string().optional().describe("race: the single payload substituted into every request"),
      raceCount: z.number().optional().describe("race: number of simultaneous requests (default 20, max 50)"),
      method: z.string().optional().describe("Default method when template is a bare URL"),
      headers: z.record(z.string(), z.string()).optional().describe("Extra/base request headers"),
      body: z.string().optional().describe("Request body when template is a bare URL"),
      concurrency: z.number().optional().describe("Parallel requests for non-race modes (default 10, max 30)"),
      identity: z.string().optional().describe("'anon' strips cookies; default uses the live session"),
      tabId: tabIdParam,
    },
    async (args) => textResult(await hub.call("fuzz", args, 120_000)),
  );

  // ---- cookies (chrome.cookies - real flags incl. HttpOnly) ----
  tool(
    "cookies_get",
    "Read cookies from the real browser jar, including HttpOnly, with full flags (secure, sameSite, expirationDate, " +
      "path, domain). Filter by url and/or domain and/or name.",
    {
      url: z.string().optional().describe("Cookies readable for this URL"),
      domain: z.string().optional().describe("Cookies for this domain"),
      name: z.string().optional().describe("Only cookies with this name"),
    },
    async (args) => textResult(await hub.call("cookies_get", args)),
  );

  tool(
    "cookies_set",
    "Create or overwrite a cookie in the real browser jar (set/tamper flags: httpOnly, secure, sameSite, expiry).",
    {
      url: z.string().describe("URL the cookie applies to (scheme+host+path)"),
      name: z.string(),
      value: z.string().optional(),
      domain: z.string().optional(),
      path: z.string().optional(),
      secure: z.boolean().optional(),
      httpOnly: z.boolean().optional(),
      sameSite: z.enum(["no_restriction", "lax", "strict", "unspecified"]).optional(),
      expirationDate: z.number().optional().describe("Unix seconds; omit for a session cookie"),
    },
    async (args) => textResult(await hub.call("cookies_set", args)),
  );

  tool(
    "cookies_delete",
    "Delete a cookie from the real browser jar.",
    { url: z.string().describe("URL the cookie applies to"), name: z.string() },
    async (args) => textResult(await hub.call("cookies_delete", args)),
  );

  // ---- web storage (localStorage / sessionStorage) ----
  tool(
    "storage_dump",
    "Dump this tab's origin web storage (localStorage + sessionStorage) as key/value maps.",
    { kinds: z.array(z.enum(["local", "session"])).optional().describe("Which stores (default both)"), tabId: tabIdParam },
    async (args) => textResult(await hub.call("storage_dump", args)),
  );

  tool(
    "storage_set",
    "Set a key in this tab's localStorage or sessionStorage.",
    { area: z.enum(["local", "session"]).optional().describe("Default local"), key: z.string(), value: z.string(), tabId: tabIdParam },
    async (args) => textResult(await hub.call("storage_set", args)),
  );

  tool(
    "storage_remove",
    "Remove a key from this tab's localStorage or sessionStorage.",
    { area: z.enum(["local", "session"]).optional().describe("Default local"), key: z.string(), tabId: tabIdParam },
    async (args) => textResult(await hub.call("storage_remove", args)),
  );

  tool(
    "storage_clear",
    "Clear this tab's localStorage or sessionStorage.",
    { area: z.enum(["local", "session"]).optional().describe("Default local"), tabId: tabIdParam },
    async (args) => textResult(await hub.call("storage_clear", args)),
  );

  // ---- console/log capture ----
  tool(
    "console_start",
    "Start buffering this tab's console output, uncaught exceptions, and CSP/log violations (via CDP; CSP-independent).",
    { tabId: tabIdParam },
    async (args) => textResult(await hub.call("console_start", args)),
  );

  tool(
    "console_get",
    "Return buffered console/log entries. Filter by `pattern` (regex on text) and/or `level`; `limit` caps the count (default 200).",
    {
      pattern: z.string().optional().describe("Case-insensitive regex over entry text"),
      level: z.string().optional().describe("Filter by level (e.g. error, warning, info, log)"),
      limit: z.number().optional().describe("Max entries to return (default 200)"),
      tabId: tabIdParam,
    },
    async (args) => textResult(await hub.call("console_get", args), "narrow with pattern/level/limit"),
  );

  tool(
    "console_stop",
    "Stop console/log capture on this tab.",
    { tabId: tabIdParam },
    async (args) => textResult(await hub.call("console_stop", args)),
  );

  // ---- save_page (MHTML evidence snapshot) ----
  tool(
    "save_page",
    "Save the tab as a single self-contained .mhtml file (evidence snapshot; opens in Chrome). Writes to savePath.",
    { savePath: z.string().describe("Absolute path to write the .mhtml file"), tabId: tabIdParam },
    async ({ savePath, tabId }) => {
      const r = await hub.call("save_page", { tabId }, 60_000);
      if (!r?.mhtml) throw new Error("Empty page snapshot");
      checkOutput(savePath);
      writeFileSync(savePath, r.mhtml, "utf8");
      return textResult({ saved: savePath, bytes: Buffer.byteLength(r.mhtml), url: r.url, title: r.title });
    },
  );

  // ---- passive recon + JWT ----
  tool(
    "analyze",
    "One-call passive security analysis of a page: fetches the URL from the live session and grades its " +
      "response security headers (CSP weaknesses, HSTS, X-Frame-Options/frame-ancestors, CORS, Referrer-Policy, " +
      "X-Content-Type-Options, version leakage), the cookie flags (Secure/HttpOnly/SameSite), and sweeps the " +
      "response body for exposed secrets/API-keys/JWTs. Returns findings ranked by severity. No banner.",
    {
      url: z.string().optional().describe("URL to analyze (defaults to the tab's current URL)"),
      deep: z.boolean().optional().describe("Also fetch same-origin external <script src> bundles and sweep them for secrets (bounded to ~15 scripts). Default off (single fast request)."),
      tabId: tabIdParam,
    },
    async ({ url, deep, tabId }) => {
      let target = url;
      if (!target) {
        const pt = await hub.call("get_page_text", { tabId });
        target = pt?.url;
      }
      if (!target) throw new Error("No URL to analyze (provide url or a loaded tab)");
      const resp = await hub.call("replay_request", { url: target, method: "GET", tabId }, 45_000);
      if (resp?.error) throw new Error(`fetch failed: ${resp.error}`);
      const headers = resp.headers || {};
      let cookies: any[] = [];
      try {
        const cg = await hub.call("cookies_get", { url: target });
        cookies = cg?.cookies || [];
      } catch {
        /* cookies optional */
      }
      const isHttps = target.startsWith("https:");
      const findings = [
        ...analyzeHeaders(headers, isHttps),
        ...analyzeCookies(cookies, isHttps),
        ...scanSecrets(resp.body || ""),
      ];
      let scannedScripts = 0;
      if (deep && typeof resp.body === "string") {
        const scripts = extractSameOriginScripts(resp.body, target).slice(0, 15);
        // Fetched with bounded concurrency rather than one-at-a-time. Bounded (not all 15 at once)
        // because analyze points at a single origin: a burst can trip a WAF or rate limiter and
        // change the findings. Drop DEEP_SCRIPT_CONCURRENCY to 1 to restore fully serial fetching.
        const bodies = new Array<string | null>(scripts.length).fill(null);
        let next = 0;
        await Promise.all(
          Array.from({ length: Math.min(DEEP_SCRIPT_CONCURRENCY, scripts.length) }, async () => {
            for (let i = next++; i < scripts.length; i = next++) {
              try {
                const jr = await hub.call("replay_request", { url: scripts[i], method: "GET", tabId }, 30_000);
                if (typeof jr?.body === "string") bodies[i] = jr.body;
              } catch {
                /* unreachable/blocked script - skip */
              }
            }
          })
        );
        // Folded in original script order, so findings stay deterministic regardless of fetch order.
        for (let i = 0; i < scripts.length; i++) {
          const body = bodies[i];
          if (body === null) continue;
          scannedScripts++;
          for (const f of scanSecrets(body)) findings.push({ ...f, detail: `${f.detail} - external script`, evidence: `${f.evidence ?? ""} @ ${scripts[i]}` });
        }
      }
      findings.sort((a, b) => sevRank(b.severity) - sevRank(a.severity));
      return textResult({
        url: target,
        status: resp.status,
        findings,
        summary: { total: findings.length, high: findings.filter((f) => f.severity === "high").length, medium: findings.filter((f) => f.severity === "medium").length },
        cookies: cookies.map((c) => ({ name: c.name, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite })),
        note: deep
          ? `Swept the fetched response + ${scannedScripts} same-origin external script(s). Cross-origin bundles and lazy-loaded chunks aren't followed.`
          : "Body sweep covers the fetched response (inline HTML/JS). Pass deep:true to also fetch same-origin external <script src> bundles.",
      });
    },
  );

  tool(
    "jwt_decode",
    "Decode a JWT (accepts a raw token or a 'Bearer …' string) into its header + payload without verifying " +
      "the signature, and flag risks: alg:none, HS/RS alg-confusion exposure, and expiry (exp/nbf/iat).",
    { token: z.string().describe("The JWT (or 'Bearer <jwt>')") },
    async ({ token }) => textResult(decodeJwt(token)),
  );

  // ---- capture export ----
  tool(
    "export_har",
    "Write the tab's captured network traffic to a HAR 1.2 file (importable into Burp, DevTools, or Playwright) " +
      "for durable, portable captures. Requires an active net_capture_start on the tab; includes response bodies " +
      "by default.",
    {
      savePath: z.string().describe("Absolute path to write the .har file"),
      includeBodies: z.boolean().optional().describe("Include response bodies (default true)"),
      maxBodyBytes: z.number().optional().describe("Cap each inlined body to N chars (base64 kept decodable); real size stays in content.size and the count of capped bodies is reported"),
      tabId: tabIdParam,
    },
    async ({ savePath, includeBodies, maxBodyBytes, tabId }) => {
      // Up to 5000 rows WITH bodies can land here; assemble, then report the on-disk size so a huge
      // capture is visible rather than a silent multi-hundred-MB write.
      const cap = await hub.call("net_get_requests", { tabId, includeBodies: includeBodies !== false, limit: 5000 }, 120_000);
      const rows: any[] = cap?.requests || [];
      const { har, bodiesCapped } = buildHar(rows, { name: "browser-bridge", version }, new Date().toISOString(), { maxBodyBytes });
      const json = JSON.stringify(har, null, 2);
      checkOutput(savePath);
      writeFileSync(savePath, json);
      return textResult({
        saved: savePath,
        entries: rows.length,
        bytes: Buffer.byteLength(json),
        bodiesCapped: bodiesCapped || undefined,
        note: cap?.totalBuffered ? `${cap.totalBuffered} buffered on tab` : undefined,
      });
    },
  );

  tool(
    "request_to_curl",
    "Emit a ready-to-run curl command that reproduces a request - from a captured requestId (reusing the REAL " +
      "sent headers incl. Cookie, plus the POST body) or an ad-hoc {url,method,headers,body}. For copying a request " +
      "out to a terminal / Burp workflow. Pure server-side assembly; values are shell-quoted; HTTP/2 pseudo-headers " +
      "and Content-Length are dropped (curl recomputes).",
    {
      requestId: z.string().optional().describe("requestId from net_get_requests (reuses its real headers + body)"),
      url: z.string().optional().describe("Ad-hoc request URL (if no requestId)"),
      method: z.string().optional().describe("HTTP method (default GET)"),
      headers: z.record(z.string(), z.string()).optional().describe("Ad-hoc request headers"),
      body: z.string().optional().describe("Request body"),
      tabId: tabIdParam,
    },
    async (args) => {
      if (!args.requestId && !args.url) throw new Error("Provide a requestId or a url");
      const d = await hub.call("request_details", args);
      if (d?.error) throw new Error(d.error);
      return textResult({ curl: toCurl(d), url: d.url, method: (d.method || "GET").toUpperCase() });
    },
  );

  // ---- playbooks (saved, self-healing task recipes; see docs/PLAYBOOKS.md) ----
  tool(
    "playbook_record_start",
    "Start RECORD MODE: append every subsequent tool call (method + params, timestamped) to a JSON-Lines file as a " +
      "DRAFT SEED for a playbook. Perform the repeatable task once, then call playbook_record_stop. The draft is a raw " +
      "call log - you then DISTILL it into a durable playbook (docs/PLAYBOOKS.md): translate ephemeral refs/requestIds " +
      "into role/accessible-name locators, generalize concrete values into params, add checkpoints + 'understanding' " +
      "notes, and STRIP any secrets/cookies/bearers. Never ship the raw draft as the playbook.",
    { savePath: z.string().describe("Absolute path (or ~/…) for the draft .jsonl, e.g. ~/.browser-bridge/playbooks/<slug>.draft.jsonl") },
    async ({ savePath }) => {
      const p = expandHome(savePath);
      mkdirSync(dirname(p), { recursive: true });
      return textResult(await hub.startRecording(p));
    }
  );

  tool(
    "playbook_record_stop",
    "Stop record mode and close the draft JSONL. Returns {saved, count} where count is the number of calls recorded.",
    {},
    async () => textResult((await hub.stopRecording()) ?? { recording: false, note: "was not recording" })
  );

  tool(
    "playbook_save",
    "Write a playbook's Markdown to disk server-side (so it lands in the global home regardless of the client's write " +
      "scope). Playbooks live at ~/.browser-bridge/playbooks/<slug>.md (global, cross-project) or ./playbooks/<slug>.md " +
      "(project-local, git-shareable). NEVER include secrets, cookies, bearers, refs, or requestIds - only descriptions, " +
      "role/text locators, checkpoints, and 'understanding' notes. Format + protocol: docs/PLAYBOOKS.md.",
    {
      savePath: z.string().describe("Absolute path (or ~/…) to write the .md playbook to"),
      markdown: z.string().describe("The full playbook Markdown (YAML frontmatter + steps), per docs/PLAYBOOKS.md"),
    },
    async ({ savePath, markdown }) => {
      const p = expandHome(savePath);
      mkdirSync(dirname(p), { recursive: true });
      checkOutput(p);
      writeFileSync(p, markdown, "utf8");
      return textResult({ saved: p, bytes: Buffer.byteLength(markdown) });
    }
  );

  // ---- session recording (rrweb -> self-contained HTML replay) ----
  // The tabId -> events-file path bookkeeping lives on the hub singleton (hub.setRecordingPath/…),
  // NOT a per-MCP-session closure, so session_record_stop resolves the path even if start and stop
  // are issued from different MCP sessions/clients (e.g. after a reconnect, or Claude Code + Codex).

  tool(
    "session_record_start",
    "Start recording the tab as a session replay (rrweb): captures the DOM + mutations + input/scroll/mouse over " +
      "time, BANNER-FREE (no debugger). Interact with the page, then call session_record_stop to get a self-contained " +
      "HTML file that plays the whole interaction back with a timeline/scrubber. allFrames:true also records " +
      "cross-origin iframes (a browser-bridge superpower over page-level rrweb). maskInputs:true redacts form values " +
      "(default OFF - the replay contains cleartext inputs/passwords). One recording per tab.",
    {
      tabId: tabIdParam,
      allFrames: z.boolean().optional().describe("Also record cross-origin iframes (default false = top frame + same-origin subframes)"),
      maskInputs: z.boolean().optional().describe("Redact form input values in the recording (default false)"),
      recordCanvas: z.boolean().optional().describe("Capture <canvas>/WebGL as periodic image frames the replay paints (heavier; default false). See docs/RECORDING.md."),
      canvasFps: z.number().optional().describe("Canvas frames/sec when recordCanvas (default 4)"),
      canvasQuality: z.number().optional().describe("Canvas WebP quality 0-1 when recordCanvas (default 0.6)"),
      canvasMaxDim: z.number().optional().describe("Downscale canvases past this longest edge, px (default 1280)"),
      canvasBudgetMB: z.number().optional().describe("Total encoded-canvas byte budget in MB; capture stops past it (default 32)"),
      eventsPath: z.string().optional().describe("Absolute path (or ~/…) for the raw events JSONL; default ~/.browser-bridge/recordings/session-<ts>.events.jsonl"),
    },
    async (args) => {
      // Resolve/check before opening a file. Register the sink BEFORE injection can emit its base
      // snapshot, and reserve on the shared hub so concurrent MCP clients cannot replace it.
      const prepared = await hub.call("session_record_prepare", { tabId: args.tabId });
      const tabId = prepared?.tabId;
      if (typeof tabId !== "number") throw new Error("extension did not return the target tabId");
      hub.reserveSessionStart(tabId);
      const recordingId = randomUUID();
      const eventsPath = expandHome(
        args.eventsPath ||
          join(homedir(), ".browser-bridge", "recordings", `session-${new Date().toISOString().replace(/[:.]/g, "-")}-${recordingId.slice(0, 8)}.events.jsonl`)
      );
      let sink: CaptureSink | undefined;
      try {
        mkdirSync(dirname(eventsPath), { recursive: true });
        if (hub.sessionSinkPathInUse(eventsPath)) throw new Error(`another recording is already writing ${eventsPath}`);
        sink = new CaptureSink(eventsPath);
        hub.registerSessionSink(tabId, sink, recordingId);
        hub.setRecordingPath(tabId, eventsPath);
        const r = await hub.call("session_record_start", {
          tabId,
          recordingId,
          allFrames: !!args.allFrames,
          maskInputs: !!args.maskInputs,
          recordCanvas: !!args.recordCanvas,
          canvasFps: args.canvasFps,
          canvasQuality: args.canvasQuality,
          canvasMaxDim: args.canvasMaxDim,
          canvasBudgetBytes: args.canvasBudgetMB != null ? Math.round(args.canvasBudgetMB * 1024 * 1024) : undefined,
        });
        if (r?.tabId == null) throw new Error("extension did not return the recorded tabId");
        return textResult({ ...r, eventsPath });
      } catch (e) {
        if (sink) {
          await hub.closeSessionSink(tabId);
          await sink.drain();
          hub.deleteRecordingPath(tabId);
        }
        throw e;
      } finally {
        hub.releaseSessionStart(tabId);
      }
    }
  );

  tool(
    "session_record_stop",
    "Stop the tab's session recording and assemble a SELF-CONTAINED, offline-faithful HTML replay at savePath. By " +
      "default it inlines every external asset - cross-origin stylesheets, fonts, images - fetched through the " +
      "extension (no CORS wall, session cookies), strips other extensions' injected nodes, and inlines rrweb-player. " +
      "Open the .html in any browser (offline) to replay with play/pause/scrub/speed. Returns {saved, htmlBytes, " +
      "eventCount, durationMs, inlined, skipped}.",
    {
      savePath: z.string().optional().describe("Absolute path (or ~/…) for the .html replay; default = the events file with .html"),
      title: z.string().optional().describe("Title shown on the replay page"),
      autoplay: z.boolean().optional().describe("Autoplay on open (default false)"),
      skipInactive: z.boolean().optional().describe("Fast-forward idle/scroll-only stretches in the player (default false = play everything in real time)"),
      inlineAssets: z.boolean().optional().describe("Inline external CSS/fonts/images for a self-contained offline file (default true)"),
      assetBudgetMB: z.number().optional().describe("Total inline budget in MB (default 50); oversized/over-budget assets are left live and reported in `skipped`"),
      perAssetMB: z.number().optional().describe("Per-asset size cap in MB (default 2); a single asset larger than this is left live and reported in `skipped`"),
      tabId: tabIdParam,
    },
    async (args) => {
      // The events file is the server's: if the extension can't stop the recorder (socket still down
      // after a drop, or its SW lost the recording), still assemble what reached disk rather than
      // stranding the recording.
      let r: any;
      let stopError: string | undefined;
      try {
        r = await hub.call("session_record_stop", { tabId: args.tabId }, 30_000);
      } catch (e) {
        const known = hub.recordingTabs();
        const fallback = args.tabId != null ? (hub.getRecordingPath(args.tabId) ? args.tabId : undefined) : known.length === 1 ? known[0] : undefined;
        if (fallback == null) throw e;
        stopError = e instanceof Error ? e.message : String(e);
        r = { tabId: fallback };
      }
      const tabId = r?.tabId;
      // The recorder's final batch is streamed separately and can arrive AFTER this ack; its sink
      // writes are async. Wait (bounded) for the streamed `done` and drain the sink to disk BEFORE
      // reading, or the tail of the recording is silently lost from the replay.
      await hub.settleSessionSink(tabId);
      const eventsPath = hub.getRecordingPath(tabId);
      if (!eventsPath) throw new Error("no recording was active for this tab");
      const events = await parseSessionEventsStream(eventsPath); // line-stream: a recording can be 100s of MB
      const metaIndex = events.findIndex((e) => e.type === 4 && e.data?.width > 0 && e.data?.height > 0);
      if (metaIndex < 0 || !events.slice(metaIndex + 1).some((e) => e.type === 2 && e.data?.node)) {
        hub.deleteRecordingPath(tabId);
        throw new Error(`recording has no usable Meta/full snapshot pair (${eventsPath}); raw events retained, no replay written`);
      }
      // Inline external assets so the replay is self-contained/offline-faithful (fetched via the extension).
      const perAssetMaxBytes = Math.round((args.perAssetMB ?? 2) * 1024 * 1024);
      let report: { inlined: number; bytesInlined: number; skipped: any[] } | undefined;
      if (args.inlineAssets !== false) {
        const fetchBatch = async (urls: string[]) => {
          // Forward the per-asset cap so the extension doesn't drop assets between 2MB and the cap.
          const res = await hub.call("fetch_resources", { urls, perAssetMaxBytes }, 120_000);
          const map: Record<string, any> = {};
          for (const it of res?.resources || []) map[it.url] = it;
          return map;
        };
        report = await inlineAssets(events, fetchBatch, {
          totalBudgetBytes: (args.assetBudgetMB ?? 50) * 1024 * 1024,
          perAssetMaxBytes,
        });
      }
      const savePath = expandHome(args.savePath || eventsPath.replace(/\.events\.jsonl$|\.jsonl$/, "") + ".html");
      mkdirSync(dirname(savePath), { recursive: true });
      const htmlBytes = await writeRrwebHtml(savePath, events, { title: args.title, autoplay: !!args.autoplay, skipInactive: !!args.skipInactive });
      hub.deleteRecordingPath(tabId);
      let min = Infinity, max = 0;
      for (const e of events) {
        const t = e.timestamp || 0;
        if (t) {
          if (t < min) min = t;
          if (t > max) max = t;
        }
      }
      return textResult({
        tabId,
        saved: savePath,
        htmlBytes,
        eventCount: events.length,
        durationMs: max > min ? max - min : 0,
        inlined: report?.inlined ?? 0,
        inlinedBytes: report?.bytesInlined ?? 0,
        skipped: report?.skipped ?? [],
        eventsPath,
        ...(r?.warnings?.length ? { warnings: r.warnings } : {}),
        ...(stopError ? { note: `the extension could not stop the recorder (${stopError}); assembled the events already on disk` } : {}),
      });
    }
  );

  tool(
    "session_record_status",
    "List active session recordings (tab, events-file path, events written so far).",
    {},
    async () => textResult({ recordings: hub.sessionSinkList() })
  );

  tool(
    "render_recording_video",
    "Render a saved session replay (.html from session_record_stop, v0.14+) into a high-resolution MP4. Deterministic: " +
      "opens the replay in a tab, seeks the player frame-by-frame and captures each frame as a lossless PNG at `scale`x " +
      "(the page + green mouse-trail/click/keystroke overlay, no player bars), then ffmpeg -> H.264. Frame-exact, no " +
      "dropped frames. NOTE it drives a focused tab for the whole render (steals focus) and takes a while (~frames * ~0.4s). " +
      "Returns {saved, frames, fps, scale, width, height, durationMs}.",
    {
      htmlPath: z.string().describe("Absolute path (or ~/…) to a saved replay .html (must be v0.14+ with the export harness)"),
      out: z.string().optional().describe("Absolute path (or ~/…) for the .mp4; default = the .html path with .mp4"),
      fps: z.number().optional().describe("Frames per second (default 30)"),
      scale: z.number().optional().describe("Resolution multiplier over the recorded viewport (default 2 = ~retina/4K; 1 = native)"),
      crf: z.number().optional().describe("H.264 quality, lower=better (default 16, ~visually lossless)"),
      settleMs: z.number().optional().describe("Wait after each seek before capture (default 40)"),
      chrome: z.boolean().optional().describe("Include the minimal unbranded playback controls instead of just the recorded page + interaction overlay (default false)"),
    },
    async (args) => {
      const htmlPath = expandHome(args.htmlPath);
      if (!existsSync(htmlPath)) throw new Error(`replay html not found: ${htmlPath}`);
      const out = expandHome(args.out || htmlPath.replace(/\.html?$/i, "") + ".mp4");
      const fps = Math.max(1, Math.min(60, Math.round(args.fps ?? 30)));
      const scale = Math.max(1, Math.min(4, args.scale ?? 2));
      const crf = Math.max(0, Math.min(51, Math.round(args.crf ?? 16)));
      const settleMs = Math.max(0, Math.round(args.settleMs ?? 40));
      const withChrome = !!args.chrome;
      const frameDir = mkdtempSync(join(tmpdir(), "bb-frames-"));
      const evalJs = async (tabId: number, code: string) => {
        const r = await hub.call("eval_js", { tabId, code, awaitPromise: true }, 20_000);
        if (r?.error) throw new Error(String(r.error));
        return r;
      };
      let tabId: number | undefined;
      let encodeDir: string | undefined;
      let releaseOutput: (() => void) | undefined;
      try {
        mkdirSync(dirname(out), { recursive: true });
        releaseOutput = reserveOutput(out);
        encodeDir = mkdtempSync(join(dirname(out), ".bb-video-"));
        // Retain the temporary tab id if cancellation races creation, so finally can close it.
        const tab = await withRequestSignal(undefined, () => hub.call("tab_new", { url: "file://" + htmlPath, waitUntil: "domcontentloaded" }, 30_000));
        tabId = tab?.tabId;
        if (tabId == null) throw new Error("could not open the replay tab");
        throwIfCancelled();
        // Read dimensions BEFORE fitting the viewer. Older replays expose vw/vh too; their
        // synchronous renderAt is awaited via the same Promise-compatible eval path.
        let total = 0;
        let viewport: { vw: number; vh: number; version?: number; controlsHeight?: number } | undefined;
        for (let i = 0; i < 80; i++) {
          const r = await evalJs(
            tabId,
            "(function(){ var e=window.__bbExport; return e ? JSON.stringify({total:e.total,vw:e.vw,vh:e.vh,version:e.version,controlsHeight:e.controlsHeight}) : 'nope'; })()"
          );
          const v = r?.value;
          if (v && v !== "nope") {
            const meta = JSON.parse(v);
            total = meta.total || 0;
            viewport = meta;
            break;
          }
          await sleep(300);
        }
        if (!total) throw new Error("replay export harness not ready (regenerate the replay with v0.14+), or zero duration");
        if (!viewport || !(viewport.vw > 0 && viewport.vh > 0)) throw new Error("replay has no recorded viewport dimensions");
        const width = Math.round(viewport.vw);
        const height = Math.round(viewport.vh) + (withChrome ? viewport.controlsHeight ?? 124 : 0);
        if (width * scale > 16384 || height * scale > 16384) throw new Error("export dimensions exceed 16384px; lower scale");
        await hub.call("emulate_device", { tabId, metrics: { width, height, deviceScaleFactor: 1, mobile: false }, touch: false });
        // Resize listeners in older replay files debounce by 100ms.
        await sleep(150);
        await evalJs(tabId, `window.__bbExport.enterMode(${withChrome})`);

        // Wait for any captured canvas frames to finish decoding before the first seek, so an exported
        // frame never screenshots a canvas that hasn't been painted yet (older replays lack this and
        // report ready immediately).
        let ready = false;
        for (let i = 0; i < 100; i++) {
          const r = await evalJs(tabId, "String(!window.__bbExport.framesReady || window.__bbExport.framesReady())");
          if (r?.value === "true") { ready = true; break; }
          await sleep(100);
        }
        if (!ready) throw new Error("captured canvas images did not finish decoding");

        const nframes = Math.max(1, Math.ceil((total / 1000) * fps));
        for (let f = 0; f < nframes; f++) {
          const t = Math.min(total, Math.round((f * 1000) / fps));
          await evalJs(tabId, "window.__bbExport.renderAt(" + t + ")");
          if (settleMs) await sleep(settleMs);
          // hub.call hits the EXTENSION directly (returns base64); savePath is a server-tool concern, so
          // we write the frame ourselves.
          const shot = await hub.call(
            "screenshot",
            { tabId, scale, format: "png" },
            60_000
          );
          if (!shot?.base64) throw new Error(`empty screenshot at frame ${f} (t=${t}ms)`);
          if (shot.format && shot.format !== "png")
            throw new Error(`frame ${f} came back as ${shot.format}, not png (frame too large at scale ${scale}) - lower scale`);
          const dims = imageDims(Buffer.from(shot.base64, "base64"));
          if (!dims || dims.width !== Math.round(width * scale) || dims.height !== Math.round(height * scale)) {
            throw new Error(`export frame ${f} has unexpected dimensions ${dims?.width}x${dims?.height}; expected ${Math.round(width * scale)}x${Math.round(height * scale)}`);
          }
          writeFileSync(join(frameDir, "f" + String(f).padStart(6, "0") + ".png"), Buffer.from(shot.base64, "base64"));
        }

        const encoded = join(encodeDir, "video.mp4");
        await runFfmpeg(frameDir, fps, crf, encoded);
        throwIfCancelled();
        renameSync(encoded, out); // publish only a complete video; failed renders preserve prior output
        return textResult({ saved: out, frames: nframes, fps, scale, crf, width: Math.floor(Math.round(width * scale) / 2) * 2, height: Math.floor(Math.round(height * scale) / 2) * 2, durationMs: total });
      } finally {
        releaseOutput?.();
        // Cleanup must outlive the cancelled request; otherwise its temporary browser tab leaks.
        if (tabId != null) await withRequestSignal(undefined, () => hub.call("tab_close", { tabIds: [tabId] }, 15_000)).catch(() => {});
        try { rmSync(frameDir, { recursive: true, force: true }); } catch { /* best-effort */ }
        if (encodeDir) try { rmSync(encodeDir, { recursive: true, force: true }); } catch { /* best-effort */ }
      }
    }
  );

  tool(
    "bridge_status",
    "Check whether the Chrome extension is currently connected to the bridge.",
    {},
    async () => {
      // Compare the two versions instead of just printing them side by side: a skew is a common,
      // silent cause of a tool existing on one side but not the other.
      const warning = versionSkewWarning(version, hub.lastHello?.version);
      return textResult({
        extensionConnected: hub.connected,
        recording: hub.recording,
        // Which extension bundle is actually loaded. If this build stamp is older than your last
        // `npm run build`, Chrome is still running the previous code - reload it at chrome://extensions.
        extension: hub.lastHello ?? undefined,
        serverVersion: version,
        warning: warning ?? undefined,
        persistenceErrors: hub.persistenceErrors,
      });
    }
  );

  // ---- watch mode (the human browses; the agent reads a live semantic timeline) ----
  // The extension's content script emits already-labeled events; watch.ts folds them. Session state
  // is a MODULE singleton (watchRegistry), not a closure here, because registerTools runs once per
  // MCP session - two clients (Claude Code + Codex) share one watch with independent cursors.

  tool(
    "watch_start",
    "Start WATCH MODE: the human browses normally and every action is folded into a live, semantic " +
      "timeline the agent can read at any moment - navigations, clicks (with the element's real label " +
      "and a usable selector), typed text, keystrokes, form submits. Follows tabs the watched tab " +
      "opens (target=_blank, window.open, OAuth popups). Banner-free by default. `network:true` also " +
      "folds in requests so you get 'clicked Publish → POST /save → 302', but it attaches " +
      "chrome.debugger and SHOWS CHROME'S DEBUGGING BANNER for the whole session. Read the timeline " +
      "with watch_read({since}) and stop with watch_stop. Returns {watchId, cursor, tabId, banner}.",
    {
      tabId: tabIdParam,
      network: z
        .boolean()
        .optional()
        .describe(
          "Also capture network traffic (default false). Attaches chrome.debugger - SHOWS THE DEBUGGING BANNER. " +
            "Requests appear in the timeline (method/url/status/ms, attributed to the action that caused them) AND " +
            "the FULL traffic - request+response headers, request body, response bodies - is streamed to disk, " +
            "surviving navigation and the in-memory ring. Also attaches to tabs the watch later follows."
        ),
      networkBodies: z
        .boolean()
        .optional()
        .describe("Capture response BODIES durably (default true when network:true). Bodies are fetched eagerly at load-finish because Chrome evicts them once the document is replaced. Set false for a lighter capture."),
      networkSavePath: z
        .string()
        .optional()
        .describe("Base path (or ~/…) for the network JSONL; one file per tab as <base>.net.<tabId>.jsonl. Default alongside the digest."),
      console: z
        .union([z.boolean(), z.literal("calls")])
        .optional()
        .describe(
          "Fold page errors into the timeline, banner-free. true (default when watching): uncaught errors and " +
            "unhandled rejections, captured passively from an isolated world - touches no page global and is " +
            "invisible to the page. \"calls\": ALSO wraps console.error/warn to catch explicit calls - this modifies " +
            "the page's console, so this extension's file appears in the page's own stack traces and in any error " +
            "telemetry the site ships. Avoid it on targets you'd rather not tell you're instrumented; the CDP path " +
            "(console_start, or network:true) captures console calls passively instead. false: no error capture."
        ),
      redact: z
        .enum(["auto", "all", "none"])
        .optional()
        .describe("auto (default): mask values in password/secret-looking fields. all: mask every typed value. none: raw cleartext."),
      include: z
        .array(z.enum(["nav", "click", "input", "submit", "key", "copy", "paste", "scroll", "console", "net", "tab", "gap"]))
        .optional()
        .describe("Action kinds to record. Default: everything except scroll (which is mostly noise)."),
      retain: z
        .enum(["digest", "none"])
        .optional()
        .describe("digest (default): also append the timeline to a JSONL on disk (~KB/hour) so it survives the in-memory ring. none: memory only."),
      digestPath: z.string().optional().describe("Absolute path (or ~/…) for the digest JSONL; default ~/.browser-bridge/watch/watch-<ts>.jsonl"),
      ringSize: z.number().optional().describe("In-memory action ring size (default 5000, max 50000)"),
    },
    async (args) => {
      const now = Date.now();
      const include = new Set<ActionKind>((args.include as ActionKind[]) ?? DEFAULT_INCLUDE.filter((k) => k !== "scroll"));
      const opts = defaultWatchOpts({
        redact: args.redact ?? "auto",
        include,
        network: !!args.network,
        console: args.console !== false,
        ringCount: Math.max(100, Math.min(args.ringSize ?? 5000, 50_000)),
      });

      // Hold first batches for unknown watches until this start has created its session (see
      // WatchRegistry.beginStart); the finally below replays them into it.
      watchRegistry.beginStart();
      let started: WatchSession | undefined;
      let newGroup = false;
      try {
        const r = await withRequestSignal(undefined, () =>
          hub.call("watch_start", { tabId: args.tabId, console: args.console ?? true }));
        if (r?.tabId == null || !r?.watchId) throw new Error("extension did not return the watch id/tab");
        // Already watching this tab (e.g. after a server restart): adopt the existing browser-side
        // group rather than starting a second one on top of it.
        const existing = watchRegistry.get(r.watchId);
        if (existing && !existing.isStopped) {
          return textResult({
            watching: true,
            watchId: existing.watchId,
            tabId: r.tabId,
            url: r.url,
            cursor: existing.cursorAt,
            resumed: true,
            inject: r.inject,
            digestPath: existing.digestPath ?? undefined,
          });
        }

        const session = watchRegistry.create(r.watchId, r.tabId, opts, now);
        started = session;
        newGroup = !r.resumed;
        throwIfCancelled();
        // Taken BEFORE the held first batches replay into the session, so watch_read({since: cursor})
        // still returns them.
        const startCursor = session.cursorAt;
        const defaultBase = join(
          homedir(),
          ".browser-bridge",
          "watch",
          `watch-${new Date(now).toISOString().replace(/[:.]/g, "-")}`
        );

        if ((args.retain ?? "digest") !== "none") {
          const digestPath = expandHome(args.digestPath || `${defaultBase}.jsonl`);
          mkdirSync(dirname(digestPath), { recursive: true });
          const sink = new CaptureSink(digestPath); // opens now - a bad path fails THIS call, not mid-stream
          sink.append([{ kind: "watch-header", watchId: session.watchId, startedAt: now, rootTabId: r.tabId, version }]);
          session.setSink(sink);
          await sink.drain();
        }

        // Network capture serves BOTH consumers off one stream: the hub tap folds each row into the
        // timeline, and the CaptureSink writes the full row (headers + bodies) to disk. The tap runs
        // before the sink lookup in hub.onCapture, so neither depends on the other.
        let banner = false;
        let networkPath: string | undefined;
        if (args.network) {
          const base = expandHome(args.networkSavePath || (session.digestPath ?? defaultBase).replace(/\.jsonl$/, ""));
          session.netCapture = {
            basePath: base,
            bodies: args.networkBodies !== false,
            // A watch runs for hours; the default 500-entry ring would evict the recent window that
            // net_get_requests serves. The JSONL is the complete record either way.
            maxEntries: 2000,
          };
          networkPath = (await withRequestSignal(undefined, () => startWatchNetCapture(hub, session, r.tabId))) ?? undefined;
          banner = true;
        }

        throwIfCancelled();
        return textResult({
          watching: true,
          watchId: session.watchId,
          tabId: r.tabId,
          url: r.url,
          cursor: startCursor,
          banner,
          // What actually happened when the listener was injected. Surfaced because a failed injection
          // is otherwise indistinguishable from a quiet user.
          inject: r.inject,
          digestPath: session.digestPath ?? undefined,
          networkPath,
          redact: opts.redact,
          note: "Browse normally, then call watch_read({since: cursor}) - it returns everything new plus the next cursor.",
        });
      } catch (error) {
        const session = started;
        if (session) {
          await withRequestSignal(undefined, async () => {
            let rollbackError: unknown;
            if (newGroup) {
              try {
                await hub.call("watch_stop", { watchId: session.watchId, tabIds: [...session.tabs] });
              } catch (e) { rollbackError = e; }
            }
            await finishWatch(hub, session);
            if (rollbackError) throw new Error(`${error}. Could not stop browser watch ${session.watchId}: ${rollbackError}`);
          });
        }
        throw error;
      } finally {
        watchRegistry.endStart();
      }
    }
  );

  tool(
    "watch_read",
    "Read the watch-mode timeline. Pass `since` (the cursor from watch_start or the previous read) to " +
      "get only what is new; omit it for the recent tail. Returns a compact one-line-per-action " +
      "timeline plus {nextCursor, dropped, more, health}. `waitMs` blocks up to that long for new " +
      "activity so you see an action the moment it happens (max 25000; forced to 0 inside " +
      "browser_batch). `health.state` tells you whether capture is live or blind - trust it rather " +
      "than reading silence as inactivity.",
    {
      since: z.string().optional().describe("Opaque cursor from a previous call. Pass it back verbatim."),
      waitMs: z.number().optional().describe("Block up to this long (max 25000) until new matching activity arrives. 0 = return immediately (default)."),
      limit: z.number().optional().describe("Max actions to return (default 200, max 1000)"),
      tabId: z.number().optional().describe("Only actions from this tab"),
      include: z
        .array(z.enum(["nav", "click", "input", "submit", "key", "copy", "paste", "scroll", "console", "net", "tab", "gap"]))
        .optional()
        .describe("Only these action kinds"),
      format: z.enum(["text", "json"]).optional().describe("text (default): compact timeline. json: structured actions."),
      file: z.string().optional().describe("Read a saved watch digest JSONL instead of the live session"),
      watchId: z.string().optional().describe("Which watch to read (default: the current one)"),
    },
    async (args, extra) => {
      const limit = Math.max(1, Math.min(args.limit ?? 200, 1000));
      const include = args.include ? new Set<ActionKind>(args.include as ActionKind[]) : undefined;

      // Offline: fold a saved digest. Same renderer, so a retro-read looks exactly like a live one.
      if (args.file) {
        const path = expandHome(args.file);
        if (!existsSync(path)) throw new Error(`watch digest not found: ${path}`);
        const rows = readFileSync(path, "utf8")
          .split("\n")
          .filter((l) => l.trim())
          .map((l) => {
            try {
              return JSON.parse(l);
            } catch {
              return null; // torn last line - the sink fsyncs per batch, so only the tail can be partial
            }
          })
          .filter((r: any) => r && r.kind !== "watch-header") as Action[];
        const sinceSeq = parseCursor(args.since).seq;
        const picked = rows.filter(
          (a) => a.seq > sinceSeq && (args.tabId === undefined || a.tabId === args.tabId) && (!include || include.has(a.kind))
        );
        return fitWatchPage(picked.slice(0, limit), (page) => {
          const more = picked.length > page.length;
          const nextCursor = String(page.at(-1)?.seq ?? sinceSeq);
          if (args.format === "json") {
            return JSON.stringify({ file: path, actions: page, nextCursor, more, remaining: picked.length - page.length, total: rows.length });
          }
          const header = `WATCH  file  ${path}  actions=${page.length}/${rows.length}  nextCursor=${nextCursor}  more=${more}`;
          return renderActions(page, { multiTab: multiTab(page), header });
        });
      }

      const session = args.watchId ? watchRegistry.get(args.watchId) : watchRegistry.sole();
      if (!session) {
        // A cursor (or watchId) naming a real watch, but no session right now, is the server-restart
        // window: the extension is about to re-announce and the page is still holding its events.
        // Don't throw "No watch session" - signal reset so the agent re-syncs once it re-adopts.
        const wantId = args.watchId ?? parseCursor(args.since).watchId;
        const stopped = wantId ? watchRegistry.stoppedInfo(wantId) : undefined;
        if (wantId && stopped) {
          const res = {
            stopped: true,
            watchId: wantId,
            actions: [] as unknown[],
            totalActions: stopped.actions,
            digestPath: stopped.digestPath ?? undefined,
            note: stopped.digestPath
              ? `This watch was stopped. Read its full timeline with watch_read({file: ${JSON.stringify(stopped.digestPath)}}), or call watch_start for a new one.`
              : "This watch was stopped (it kept no digest file). Call watch_start for a new one.",
          };
          if (args.format === "json") return textResult(res);
          return textResult(`WATCH  stopped  ${wantId}  ${res.note}`);
        }
        if (wantId) {
          const meta = {
            nextCursor: args.since ?? "",
            dropped: 0,
            more: false,
            remaining: 0,
            reset: true,
            recovering: true,
            health: {
              state: "blind" as const,
              extensionConnected: watchRegistry.extensionConnected,
              lastEventAgeMs: null,
              tabs: [] as number[],
              ring: { size: 0, bytes: 0, minSeq: 1, maxSeq: 0, evicted: 0 },
              warnings: ["watch session not resident (the server restarted); it re-binds when the extension reconnects - retry shortly, or call watch_start again if it does not"],
            },
          };
          if (args.format === "json") return textResult({ ...meta, actions: [] });
          return textResult(
            "WATCH  recovering  the server restarted; this watch re-binds when the extension reconnects. Retry shortly.\n" +
              JSON.stringify(meta)
          );
        }
        throw new Error("No watch session. Call watch_start first.");
      }

      const cursor = parseCursor(args.since);
      // A cursor from a previous watch, or a previous incarnation of this one, cannot be honored -
      // say so instead of silently pointing past the head.
      const reset = cursorIsStale(cursor, session);
      let sinceSeq = reset ? 0 : cursor.seq;
      // No cursor at all: serve the recent tail rather than replaying the whole session.
      if (!args.since) sinceSeq = Math.max(0, session.lastSeq - limit);

      session.pump(Date.now());
      const match = (a: Action) =>
        (args.tabId === undefined || a.tabId === args.tabId) && (!include || include.has(a.kind));

      let result = session.read(sinceSeq, { tabId: args.tabId, include }, limit, WATCH_CHAR_BUDGET);
      const waitMs = Math.max(0, Math.min(args.waitMs ?? 0, 25_000));
      if (!result.actions.length && waitMs > 0 && !session.isStopped && watchRegistry.extensionConnected) {
        await session.wait(match, waitMs, WATCH_SETTLE_MS, extra?.signal);
        session.pump(Date.now());
        result = session.read(sinceSeq, { tabId: args.tabId, include }, limit, WATCH_CHAR_BUDGET);
      }

      const health = session.health(watchRegistry.extensionConnected, Date.now());
      return fitWatchPage(result.actions, (actions) => {
        const omitted = result.actions.length - actions.length;
        const scannedTo = omitted ? actions[actions.length - 1].seq : result.scannedTo;
        const meta = {
          nextCursor: `${session.watchId}.${session.epoch}:${Math.max(scannedTo, sinceSeq)}`,
          dropped: result.dropped,
          more: result.more || omitted > 0,
          remaining: result.remaining + omitted,
          reset: reset || undefined,
          health,
        };
        if (args.format === "json") return JSON.stringify({ ...meta, actions });

        const parts = [JSON.stringify(meta)];
        if (reset) parts.push("NOTE  that cursor is from an earlier watch session (the server restarted) - serving from the start of the current one.");
        if (result.dropped) parts.push(`NOTE  ${result.dropped} actions were evicted from the ring before this read.`);
        const header = `WATCH  ${health.state}  tabs=${health.tabs.join(",")}  actions=${actions.length}` +
          `  dropped=${result.dropped}  more=${meta.more}`;
        parts.push(renderActions(actions, { multiTab: multiTab(actions), header }));
        return parts.join("\n");
      });
    }
  );

  tool(
    "watch_status",
    "Is watch mode running, on which tabs, and is capture actually live? Returns per-watch health " +
      "(extension connected, last-event age, ring occupancy, warnings) without any cursor or actions.",
    {},
    async () => {
      const now = Date.now();
      return textResult({
        extensionConnected: watchRegistry.extensionConnected,
        watches: watchRegistry.list().map((s) => ({
          watchId: s.watchId,
          rootTabId: s.rootTabId,
          tabs: [...s.tabs],
          startedAt: new Date(s.startedAt).toISOString(),
          actions: s.lastSeq,
          digestPath: s.digestPath ?? undefined,
          stopped: s.isStopped || undefined,
          health: s.health(watchRegistry.extensionConnected, now),
        })),
      });
    }
  );

  tool(
    "watch_stop",
    "Stop watch mode: unregisters the content scripts, flushes any pending typing burst into the " +
      "timeline, and closes the digest file. The timeline stays readable afterwards via " +
      "watch_read({file: digestPath}). Returns {stopped, watchId, actions, digestPath}.",
    {
      watchId: z.string().optional().describe("Which watch to stop (default: the current one)"),
    },
    async (args) => {
      const session = args.watchId ? watchRegistry.get(args.watchId) : watchRegistry.sole();
      if (!session) throw new Error("No watch session is running.");
      const tabs = [...session.tabs];
      let extensionError: string | undefined;
      try {
        // Send the watchId so the extension stops ONLY this watch. tabIds stays for back-compat: an
        // older extension that ignored watchId would otherwise stop every watch it holds.
        await hub.call("watch_stop", { watchId: session.watchId, tabIds: tabs });
      } catch (e) {
        // The browser side may already be gone (tab closed, extension reloaded). The digest is still
        // ours to finish, so report the failure rather than losing the timeline to it.
        extensionError = e instanceof Error ? e.message : String(e);
      }
      const digestPath = session.digestPath;
      await withRequestSignal(undefined, () => finishWatch(hub, session));
      return textResult({
        stopped: true,
        watchId: session.watchId,
        tabs,
        actions: session.lastSeq,
        digestPath: digestPath ?? undefined,
        extensionError,
      });
    }
  );

  tool(
    "watch_detail",
    "Return the full request+response (headers, request/response bodies, timing) for one network line " +
      "of the watch timeline, by its `seq` or `requestId`, read from the watch's on-disk capture " +
      "(needs network:true). Lets you drill into a request without starting a separate capture.",
    {
      seq: z.number().optional().describe("The #seq of a `net` line in the timeline"),
      requestId: z.string().optional().describe("A requestId (from watch_read format:'json') instead of a seq"),
      watchId: z.string().optional().describe("Which watch to read (default: the current one)"),
    },
    async (args) => {
      const session = args.watchId ? watchRegistry.get(args.watchId) : watchRegistry.sole();
      if (!session) throw new Error("No watch session. Call watch_start first.");
      if (!session.netCapture) throw new Error("This watch has no network capture - start it with network:true to record request/response detail.");
      let requestId: string | undefined = args.requestId;
      if (!requestId && args.seq !== undefined) {
        const a = session.findBySeq(args.seq);
        if (!a) throw new Error(`No action #${args.seq} is still in the timeline (it may have been evicted from the ring).`);
        if (a.kind !== "net") throw new Error(`Action #${args.seq} is a '${a.kind}', not a captured request.`);
        requestId = (a as any).requestId;
        if (!requestId) throw new Error(`Action #${args.seq} carries no requestId.`);
      }
      if (!requestId) throw new Error("Provide seq or requestId.");
      const row = findWatchNetRow(session, requestId);
      if (!row) throw new Error(`Request ${requestId} was not found in the watch network capture (it may not have finished, or its body was excluded).`);
      return textResult(row);
    }
  );

  tool(
    "ax_snapshot",
    "Compact accessibility tree of the page (role + name + states like checked/expanded/level, " +
      "indented YAML-like, incl. iframes and open shadow DOM). Interactive nodes carry a [ref=N] " +
      "usable with click/fill/hover/type. Use it to understand page STRUCTURE and forms; for simply finding " +
      "something to act on, snapshot is the recommended default. interactiveOnly:true trims to actionable nodes. " +
      "Refs go to open dialogs first, then in-viewport, then the rest; past `limit` nodes are listed without a " +
      "ref and a note says so. Taking ANY snapshot (snapshot or ax_snapshot) invalidates refs from earlier " +
      "snapshots. See docs/AX-SNAPSHOT.md.",
    {
      tabId: tabIdParam,
      interactiveOnly: z.boolean().optional().describe("Keep only interactive nodes and the containers leading to them"),
      limit: z.number().int().min(1).max(2000).optional().describe("Max refs across all frames (default 400, max 2000)"),
    },
    async ({ tabId, interactiveOnly, limit }) => {
      const snap = (await hub.call("ax_snapshot", { tabId, limit })) as AxSnapshot;
      return textResult(renderAxSnapshot(snap, { interactiveOnly }));
    }
  );

  // ---- batch (registered LAST: it reads `registry`, which every tool() call above populates) ----
  tool(
    "browser_batch",
    "Run a SEQUENCE of browser tools in ONE call. Each item is {name, input} where input is exactly " +
      "what you'd pass to that tool standalone. Use this whenever you can predict two or more steps " +
      "ahead - e.g. navigate → click → fill → press_key → screenshot - because the round trip per " +
      "tool call, not the browser, is what makes multi-step tasks slow. Actions run SEQUENTIALLY and " +
      "STOP at the first error - including a step that returns {notActionable} or {filled:false} or an `error` " +
      "field (set continueOnError:true on a step to tolerate that, or stopOnNotActionable:false for the whole " +
      "batch); the result reports what completed plus the failing index, tool and reason, " +
      "so a partial run is always legible. Only navigation/interaction/read tools may be batched " +
      `(${[...BATCHABLE_TOOLS].join(", ")}); anything else must be called directly so it keeps its own ` +
      "per-call approval. Screenshot images are returned as MCP image blocks; each step's imageIndexes points into the ordered image blocks (zero-based). Cannot be nested.",
    {
      actions: z
        .array(
          z.object({
            name: z.string().describe("Tool name, e.g. 'click'"),
            input: z.record(z.string(), z.any()).optional().describe("That tool's input - the same shape you'd pass calling it directly"),
            continueOnError: z
              .boolean()
              .optional()
              .describe("Keep going if THIS step fails (error, notActionable, filled:false); the failure is recorded in its result"),
          })
        )
        .min(1)
        .max(MAX_BATCH_ACTIONS)
        .describe(`Tools to run in order (max ${MAX_BATCH_ACTIONS}). Executed sequentially; stops at the first failure.`),
      stopOnNotActionable: z
        .boolean()
        .optional()
        .describe("Halt when a step returns {notActionable} or {filled:false} (default true). Errors always halt unless the step sets continueOnError."),
    },
    async ({ actions, stopOnNotActionable }, extra) => runBatch(actions, { stopOnNotActionable }, extra)
  );

  async function runBatch(
    actions: { name: string; input?: Record<string, any>; continueOnError?: boolean }[],
    { stopOnNotActionable = true }: { stopOnNotActionable?: boolean } = {},
    extra?: any
  ) {
    const results: any[] = [];
    const images: { type: "image"; data: string; mimeType: string }[] = [];
    const batchResult = (value: unknown) => {
      const out = textResult(value);
      return { ...out, content: [...out.content, ...images] };
    };
    for (let i = 0; i < actions.length; i++) {
      throwIfCancelled();
      const { name, input, continueOnError } = actions[i];
      const fail = (error: string, outcome: "error" | "notActionable" = "error") =>
        batchResult({ executed: results.length, total: actions.length, results, stoppedAt: i, failedTool: name, outcome, error });

      if (name === "browser_batch") return fail("browser_batch cannot be nested.");
      const entry = registry.get(name);
      if (!entry) return fail(`Unknown tool '${name}'.`);
      if (!BATCHABLE_TOOLS.has(name)) {
        return fail(`'${name}' is not batchable - call it directly so it keeps its own per-call approval.`);
      }

      // The SDK validates args before a normal tool call; invoking the handler directly skips that,
      // so re-validate here rather than letting a malformed input reach the browser.
      let args: any;
      try {
        args = z.object(entry.schema).parse(input ?? {});
      } catch (err) {
        return fail(`Invalid input for '${name}': ${err instanceof Error ? err.message : String(err)}`);
      }

      // watch_read can block for up to 25s waiting for the human to do something. Inside a batch
      // that would stall every remaining action behind it, so a batched read always returns now.
      if (name === "watch_read") args.waitMs = 0;

      let out: any;
      try {
        out = await entry.handler(args, extra);
      } catch (err) {
        throwIfCancelled(); // continueOnError must never override request cancellation
        const message = err instanceof Error ? err.message : String(err);
        const code = classifyError(err);
        if ((name === "tab_new" && currentTask()?.current.mode) || ["HUMAN_TAKEOVER", "TARGET_LOST", "TARGET_REQUIRED", "FOREGROUND_REQUIRED", "FRAME_UNCONFIRMED", "CAPTURE_CHANGED"].includes(code)) {
          return batchResult({ executed: results.length, total: actions.length, results, stoppedAt: i, failedTool: name, outcome: "error", code, error: message });
        }
        if (continueOnError) {
          results.push({ index: i, tool: name, error: message, outcome: "error" });
          continue;
        }
        return fail(message);
      }
      // Handlers return the MCP content envelope; unwrap to keep the batch result readable. A
      // handler that returned isError (rather than throwing) still halts the run - and so does a
      // NORMAL result that reports failure ({notActionable}, {filled:false}, an `error` field):
      // otherwise the next step types into whatever the failed click left focused.
      throwIfCancelled();
      const text = (out?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
      const imageIndexes: number[] = [];
      for (const block of out?.content ?? []) {
        if (block.type === "image") { imageIndexes.push(images.length); images.push(block); }
      }
      const failure = stepFailure(out);
      if (!failure) {
        results.push({ index: i, tool: name, result: text, ...(imageIndexes.length ? { imageIndexes } : {}) });
        continue;
      }
      results.push(
        out?.isError
          ? { index: i, tool: name, error: text, outcome: failure.outcome }
          : { index: i, tool: name, result: text, outcome: failure.outcome, reason: failure.reason }
      );
      if (continueOnError) continue;
      if (failure.outcome === "notActionable" && !stopOnNotActionable) continue;
      return fail(out?.isError ? text || `'${name}' failed.` : `'${name}' ${failure.reason}`, failure.outcome);
    }
    return batchResult({ executed: results.length, total: actions.length, results });
  }

  // Environment emulation (device / network / locale / geolocation) - self-contained in emulate.ts.
  registerEmulateTools(tool, hub);
}

// ---- server-side response diffing (used by authz_matrix + the response_diff tool) ----

const NOISE = /("(?:csrf|token|nonce|_token|authenticity_token|timestamp|ts|time|date|expires|iat|exp|sid|requestid)"\s*:\s*"[^"]*")/gi;

function tokenize(s: string): Set<string> {
  return new Set((String(s || "").toLowerCase().replace(NOISE, "").match(/[a-z0-9_]+/g) || []).slice(0, 5000));
}

function jaccard(a: string, b: string): number {
  const A = tokenize(a);
  const B = tokenize(b);
  if (!A.size && !B.size) return 1;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

function responseDiff(a: { status?: number; body?: string; bytes?: number }, b: { status?: number; body?: string; bytes?: number }) {
  const aLen = a.bytes ?? (a.body ? a.body.length : 0);
  const bLen = b.bytes ?? (b.body ? b.body.length : 0);
  return {
    sameStatus: a.status === b.status,
    statusA: a.status,
    statusB: b.status,
    lenDelta: bLen - aLen,
    similarity: Number(jaccard(a.body || "", b.body || "").toFixed(3)),
  };
}

// ---- passive analysis helpers (pure) ----
type Finding = { severity: "high" | "medium" | "low" | "info"; id: string; detail: string; evidence?: string };
const sevRank = (s: string) => ({ high: 3, medium: 2, low: 1, info: 0 } as any)[s] ?? 0;
const hget = (h: Record<string, string>, k: string) => h[k] ?? h[k.toLowerCase()] ?? h[k.toUpperCase()];

function analyzeHeaders(h: Record<string, string>, isHttps: boolean): Finding[] {
  const f: Finding[] = [];
  const csp = hget(h, "content-security-policy");
  if (!csp) f.push({ severity: "medium", id: "csp-missing", detail: "No Content-Security-Policy header" });
  else {
    if (/'unsafe-inline'/.test(csp)) f.push({ severity: "medium", id: "csp-unsafe-inline", detail: "CSP allows 'unsafe-inline'" });
    if (/'unsafe-eval'/.test(csp)) f.push({ severity: "low", id: "csp-unsafe-eval", detail: "CSP allows 'unsafe-eval'" });
    if (/(?:script-src|default-src)[^;]*\s\*(?:\s|;|$)/.test(csp)) f.push({ severity: "medium", id: "csp-wildcard", detail: "Wildcard * source in script-src/default-src" });
    if (!/object-src/.test(csp)) f.push({ severity: "low", id: "csp-no-object-src", detail: "No object-src (plugin/embed) restriction" });
    if (!/base-uri/.test(csp)) f.push({ severity: "low", id: "csp-no-base-uri", detail: "No base-uri (base-tag injection risk)" });
    if (!/frame-ancestors/.test(csp)) f.push({ severity: "info", id: "csp-no-frame-ancestors", detail: "No frame-ancestors (relies on X-Frame-Options)" });
  }
  if (isHttps && !hget(h, "strict-transport-security")) f.push({ severity: "low", id: "no-hsts", detail: "No Strict-Transport-Security (HSTS) header" });
  const xfo = hget(h, "x-frame-options");
  if (!xfo && !(csp && /frame-ancestors/.test(csp))) f.push({ severity: "medium", id: "clickjacking", detail: "No X-Frame-Options and no CSP frame-ancestors - page is framable (clickjacking)" });
  const acao = hget(h, "access-control-allow-origin");
  const acac = hget(h, "access-control-allow-credentials");
  const corsCreds = String(acac).toLowerCase() === "true";
  if (acao === "*" && corsCreds) f.push({ severity: "high", id: "cors-wildcard-creds", detail: "CORS ACAO:* with Allow-Credentials:true (invalid+dangerous combo)" });
  else if ((acao || "").toLowerCase() === "null" && corsCreds) f.push({ severity: "high", id: "cors-null-creds", detail: "CORS ACAO:null with Allow-Credentials:true - any sandboxed/opaque origin (e.g. a data: or sandboxed iframe) can read credentialed responses", evidence: acao });
  else if (acao && acao !== "*" && /^https?:\/\//.test(acao) && corsCreds) f.push({ severity: "medium", id: "cors-reflect-creds", detail: `CORS reflects an origin (${acao}) with credentials - verify allow-list`, evidence: acao });
  if (!hget(h, "x-content-type-options")) f.push({ severity: "low", id: "no-nosniff", detail: "No X-Content-Type-Options: nosniff" });
  if (!hget(h, "referrer-policy")) f.push({ severity: "info", id: "no-referrer-policy", detail: "No Referrer-Policy header" });
  const server = hget(h, "server");
  const xpb = hget(h, "x-powered-by");
  if (server && /\d/.test(server)) f.push({ severity: "info", id: "server-version", detail: `Server header leaks version: ${server}`, evidence: server });
  if (xpb) f.push({ severity: "info", id: "x-powered-by", detail: `X-Powered-By leaks stack: ${xpb}`, evidence: xpb });
  return f;
}

function analyzeCookies(cookies: any[], isHttps: boolean): Finding[] {
  const f: Finding[] = [];
  for (const c of cookies) {
    const name = c.name;
    const sessiony = /sess|token|auth|sid|jwt|csrf/i.test(name);
    if (isHttps && !c.secure) f.push({ severity: sessiony ? "medium" : "low", id: "cookie-not-secure", detail: `Cookie '${name}' missing Secure flag` });
    if (sessiony && !c.httpOnly) f.push({ severity: "medium", id: "cookie-not-httponly", detail: `Session-like cookie '${name}' missing HttpOnly` });
    const ss = String(c.sameSite || "").toLowerCase();
    if ((ss === "none" || ss === "no_restriction") && !c.secure) f.push({ severity: "medium", id: "cookie-samesite-none-insecure", detail: `Cookie '${name}' SameSite=None without Secure` });
    if (!c.sameSite || ss === "unspecified") f.push({ severity: "info", id: "cookie-no-samesite", detail: `Cookie '${name}' has no explicit SameSite` });
  }
  return f;
}

const SECRET_PATTERNS: { id: string; severity: Finding["severity"]; re: RegExp }[] = [
  { id: "aws-akia", severity: "high", re: /AKIA[0-9A-Z]{16}/g },
  { id: "google-api-key", severity: "high", re: /AIza[0-9A-Za-z_\-]{35}/g },
  { id: "slack-token", severity: "high", re: /xox[baprs]-[0-9A-Za-z\-]{10,}/g },
  { id: "github-token", severity: "high", re: /gh[pousr]_[0-9A-Za-z]{20,}/g },
  { id: "private-key", severity: "high", re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g },
  { id: "jwt", severity: "medium", re: /eyJ[A-Za-z0-9_\-]{8,}\.eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{6,}/g },
  { id: "generic-secret", severity: "medium", re: /["']?(?:api[_-]?key|secret|client[_-]?secret|password|passwd|access[_-]?token)["']?\s*[:=]\s*["'][^"'\s]{8,}["']/gi },
];
function redact(s: string): string {
  return s.length <= 12 ? s.slice(0, 3) + "…" : s.slice(0, 6) + "…" + s.slice(-4);
}
function scanSecrets(body: string): Finding[] {
  const f: Finding[] = [];
  const seen = new Set<string>();
  for (const p of SECRET_PATTERNS) {
    const m = body.match(p.re);
    if (m) {
      for (const hit of Array.from(new Set(m)).slice(0, 5)) {
        const key = p.id + ":" + hit;
        if (seen.has(key)) continue;
        seen.add(key);
        f.push({ severity: p.severity, id: `secret-${p.id}`, detail: `Possible ${p.id} in response body`, evidence: redact(hit) });
      }
    }
  }
  return f;
}

// Extract absolute same-origin <script src> URLs from an HTML body (for analyze deep sweep).
function extractSameOriginScripts(html: string, pageUrl: string): string[] {
  let origin = "";
  try {
    origin = new URL(pageUrl).origin;
  } catch {
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    let abs: string;
    try {
      abs = new URL(m[1], pageUrl).href;
    } catch {
      continue;
    }
    try {
      if (new URL(abs).origin !== origin) continue;
    } catch {
      continue;
    }
    if (!seen.has(abs)) {
      seen.add(abs);
      out.push(abs);
    }
  }
  return out;
}

// ---- curl generation (pure) ----
function shq(s: string): string {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}
function toCurl(d: { url: string; method?: string; headers?: Record<string, string>; body?: string }): string {
  const parts = ["curl", shq(d.url)];
  const method = (d.method || "GET").toUpperCase();
  if (method !== "GET") parts.push("-X", method);
  for (const [k, v] of Object.entries(d.headers || {})) {
    if (k.startsWith(":") || /^content-length$/i.test(k)) continue; // HTTP/2 pseudo-headers / auto-computed
    parts.push("-H", shq(`${k}: ${v}`));
  }
  if (d.body != null && d.body !== "") parts.push("--data-raw", shq(d.body));
  return parts.join(" ");
}

// ---- JWT decode (pure) ----
function b64urlToStr(s: string): string {
  const b = s.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(b.padEnd(Math.ceil(b.length / 4) * 4, "="), "base64").toString("utf8");
}
function decodeJwt(raw: string): any {
  const token = raw.trim().replace(/^Bearer\s+/i, "");
  const parts = token.split(".");
  if (parts.length < 2) throw new Error("Not a JWT (expected header.payload[.signature])");
  const parse = (s: string) => {
    try {
      return JSON.parse(b64urlToStr(s));
    } catch {
      return { __undecodable: s.slice(0, 24) + "…" };
    }
  };
  const header = parse(parts[0]);
  const payload = parse(parts[1]);
  const now = Math.floor(Date.now() / 1000);
  const findings: Finding[] = [];
  const alg = header?.alg;
  if (alg === "none" || alg === "None") findings.push({ severity: "high", id: "alg-none", detail: "alg:none - signature not verified; forgeable if the server accepts it" });
  if (typeof alg === "string" && /^HS/.test(alg)) findings.push({ severity: "info", id: "hmac-alg", detail: `HMAC (${alg}) - check for RS↔HS alg-confusion if the server also accepts RS* verified with the public key as HMAC secret` });
  if (payload?.exp && payload.exp < now) findings.push({ severity: "info", id: "expired", detail: `Token expired ${now - payload.exp}s ago` });
  if (payload?.nbf && payload.nbf > now) findings.push({ severity: "info", id: "not-yet-valid", detail: "Token not valid yet (nbf in the future)" });
  return {
    header,
    payload,
    alg,
    signaturePresent: parts.length === 3 && !!parts[2],
    expiresInSec: payload?.exp ? payload.exp - now : null,
    expired: payload?.exp ? payload.exp < now : null,
    findings,
  };
}

// HAR export lives in capture-format.ts (buildHar), split out so it's unit-testable without the hub.

// ---- session replay: assemble a self-contained rrweb-player HTML (pure) ----
// Vendored rrweb-player (MIT), read once. Path is relative to the compiled dist/tools.js.
const VENDOR_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "vendor");
let PLAYER_JS = "";
let PLAYER_CSS = "";
try {
  PLAYER_JS = readFileSync(join(VENDOR_DIR, "rrweb-player.umd.min.js"), "utf8");
  PLAYER_CSS = readFileSync(join(VENDOR_DIR, "rrweb-player.css"), "utf8");
} catch {
  /* vendored player missing - writeRrwebHtml throws a clear error */
}
const htmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

// Resolve the ffmpeg binary by absolute path - the launchd service's PATH omits Homebrew's bin, so a
// bare "ffmpeg" spawn ENOENTs.
function ffmpegBin(): string {
  const envBin = process.env.FFMPEG_PATH;
  const candidates = [envBin, "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].filter(Boolean) as string[];
  for (const c of candidates) if (existsSync(c)) return c;
  return "ffmpeg";
}

// Assemble the PNG frames (fNNNNNN.png) in `dir` into an H.264 MP4 via ffmpeg. yuv420p needs even
// dimensions, so we round the frame down to even with a scale filter.
function runFfmpeg(dir: string, fps: number, crf: number, out: string): Promise<void> {
  const signal = requestSignal();
  throwIfCancelled(signal);
  return new Promise((resolve, reject) => {
    const args = [
      "-y",
      "-framerate", String(fps),
      "-start_number", "0",
      "-i", join(dir, "f%06d.png"),
      "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-c:v", "libx264",
      "-preset", "medium",
      "-crf", String(crf),
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart",
      out,
    ];
    const p = spawn(ffmpegBin(), args, { stdio: ["ignore", "ignore", "pipe"], signal });
    let err = "";
    p.stderr.on("data", (d) => { err += String(d); if (err.length > 12000) err = err.slice(-12000); });
    p.on("error", (e) => reject(new Error(`ffmpeg failed to start (is it installed?): ${e.message}`)));
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${err.slice(-1400)}`))));
  });
}

// Write one offline HTML file that inlines the player + events, opening with play/scrub controls.
// The replay FILLS the viewer window at the RECORDED page's exact aspect ratio (fit-to-viewport):
// the player box is sized to the recorded viewport's aspect scaled to fit the window, so there is no
// internal letterbox - the only empty space is the dark page background around the replay. It rescales
// on window/visualViewport resize and honors mid-session viewport changes via the Replayer 'resize'.
export async function writeRrwebHtml(savePath: string, events: any[], meta: { title?: string; autoplay?: boolean; skipInactive?: boolean }): Promise<number> {
  if (!PLAYER_JS) throw new Error("vendored rrweb-player not found in server/vendor/ - build/vendor it first");
  const title = htmlEsc(meta.title || "Session replay");
  // Escape '<' in the events JSON so a captured "</script>" can't close our inline <script> block.
  const json = JSON.stringify(events).replace(/</g, "\\u003c");
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>${PLAYER_CSS}</style>
<style>
  /* Minimal, unbranded replay controls. */
  :root{
    --ink:#000;--ink-2:#050506;--surface:#0a0a0b;--surface-2:#101012;--surface-3:#17171a;
    --white:#fff;--text:#ededee;--text-2:#a2a2a7;--text-3:#6c6c73;--text-4:#3b3b41;
    --line:rgba(255,255,255,.09);--line-2:rgba(255,255,255,.17);--line-hair:rgba(255,255,255,.045);
    --live:#4ade80;--live-line:rgba(74,222,128,.42);--live-bg:rgba(74,222,128,.10);
    --font-mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace;
    --font-disp:"Inter Tight","Helvetica Neue",Helvetica,Arial,sans-serif;
    --bar-top:0px;--bar-bot:64px;
  }
  *{box-sizing:border-box}
  html,body{margin:0;height:100%;background:var(--ink);color:var(--text);font-family:var(--font-mono);overflow:hidden}
  /* stage: the replay is centered above the compact bottom control bar.
     Do NOT touch .rr-player__frame width or .replayer-wrapper transform - it breaks the computed scale. */
  #bb-player{position:relative;z-index:2;display:flex;align-items:center;justify-content:center;width:100vw;height:100vh;padding:var(--bar-top) 0 var(--bar-bot);overflow:hidden}
  #bb-player .rr-player{float:none;border-radius:2px;background:var(--ink);box-shadow:0 0 0 1px var(--line),0 40px 90px rgba(0,0,0,.62);margin-bottom:-80px}
  /* ^ .rr-player still reserves the HIDDEN 80px controller at its bottom (frame + 80); negate it via
     CSS (the player only ever sets inline width/height, never margin, so this persists) so the visible
     FRAME - not the frame+controller box - is what centers above the controls. */
  #bb-player .rr-player__frame{border-radius:2px}
  #bb-player .rr-controller{display:none!important} /* hidden: still mounts + emits ui-update time/state to our bar */

  /* ---- bottom control bar ---- */
  #bb-bar{position:fixed;left:0;right:0;bottom:0;z-index:30;height:var(--bar-bot);display:flex;align-items:center;gap:16px;padding:0 22px;background:rgba(5,5,6,.86);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border-top:1px solid var(--line);font-family:var(--font-mono)}
  .bb-ic{width:38px;height:38px;flex:none;display:inline-flex;align-items:center;justify-content:center;padding:0;border:1px solid var(--line-2);border-radius:3px;background:transparent;color:var(--text);cursor:pointer;transition:border-color .16s,color .16s,opacity .16s,background .16s}
  .bb-ic:hover{border-color:var(--white);color:var(--white)}
  .bb-ic svg{width:15px;height:15px}
  #bb-play{border-color:var(--white);background:var(--white);color:var(--ink)} /* the single solid mark */
  #bb-play:hover{opacity:.82}
  .bb-time{font-size:11px;letter-spacing:.06em;color:var(--text-3);white-space:nowrap;font-variant-numeric:tabular-nums}
  .bb-time b{color:var(--white);font-weight:600}
  .bb-track{position:relative;flex:1;min-width:80px;height:26px;display:flex;align-items:center;cursor:pointer;touch-action:none}
  .bb-track .rail{position:absolute;left:0;right:0;height:2px;background:var(--line-2);transition:height .12s}
  .bb-track .fill{position:absolute;left:0;height:2px;background:var(--white);width:0;transition:height .12s}
  .bb-track .knob{position:absolute;left:0;width:3px;height:13px;background:var(--white);transform:translateX(-50%)}
  .bb-track:hover .rail,.bb-track:hover .fill{height:3px}
  .bb-chips{display:flex;gap:6px;align-items:center}
  .bb-chip{font-family:var(--font-mono);font-size:10px;letter-spacing:.1em;text-transform:uppercase;padding:7px 12px;border-radius:999px;border:1px solid var(--line);color:var(--text-3);background:transparent;cursor:pointer;transition:border-color .14s,color .14s,background .14s;white-space:nowrap}
  .bb-chip:hover{border-color:var(--line-2);color:var(--text)}
  .bb-chip.on{background:var(--white);border-color:var(--white);color:var(--ink);font-weight:600}
  .bb-chip.live.on{background:var(--live);border-color:var(--live);color:var(--ink)}
  .bb-div{width:1px;height:26px;background:var(--line);flex:none}
  @media(max-width:820px){#bb-bar{gap:10px;padding:0 12px}.bb-hide-sm{display:none}}

  /* ---- interaction overlay: smooth "live" comet trail + click ripples + keystroke HUD ---- */
  .bb-trail{position:absolute;left:0;top:0;pointer-events:none}
  .bb-click{position:absolute;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:50%;border:1.5px solid var(--live);background:var(--live-bg);pointer-events:none;animation:bb-ripple .6s ease-out forwards}
  @keyframes bb-ripple{0%{transform:scale(.3);opacity:.95}100%{transform:scale(2.7);opacity:0}}
  .bb-hud{position:fixed;left:50%;bottom:calc(var(--bar-bot) + 16px);transform:translateX(-50%);z-index:29;display:flex;gap:5px;align-items:center;flex-wrap:wrap;justify-content:center;max-width:80vw;padding:8px 10px;border-radius:8px;background:rgba(5,5,6,.9);border:1px solid var(--line);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);box-shadow:0 12px 34px rgba(0,0,0,.55);opacity:0;transition:opacity .2s;pointer-events:none}
  .bb-hud.show{opacity:1}
  .bb-key{font-family:var(--font-mono);font-size:12px;letter-spacing:.02em;padding:3px 8px;border-radius:3px;background:var(--surface-3);border:1px solid var(--line-2);color:var(--text);white-space:pre}
  .bb-key.mod{color:var(--live);border-color:var(--live-line);background:var(--live-bg)}
</style>
</head><body>
<div id="bb-player"></div>
<div id="bb-bar">
  <button id="bb-play" class="bb-ic" title="Play / pause"></button>
  <div class="bb-time"><b id="bb-cur">0:00</b> / <span id="bb-total">0:00</span></div>
  <div id="bb-track" class="bb-track"><div class="rail"></div><div class="fill"></div><div class="knob"></div></div>
  <div class="bb-div bb-hide-sm"></div>
  <div id="bb-speeds" class="bb-chips"><button class="bb-chip on" data-s="1">1&#215;</button><button class="bb-chip" data-s="2">2&#215;</button><button class="bb-chip" data-s="4">4&#215;</button><button class="bb-chip" data-s="8">8&#215;</button></div>
  <div class="bb-div bb-hide-sm"></div>
  <button id="bb-skip" class="bb-chip${meta.skipInactive ? " on" : ""} bb-hide-sm" title="Skip idle stretches">Skip idle</button>
  <button id="bb-keys" class="bb-chip live on" title="Show clicks &amp; keystrokes">Keys</button>
  <button id="bb-full" class="bb-ic" title="Fullscreen"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg></button>
</div>
<script id="bb-events" type="application/json">${json}</script>
<script>${PLAYER_JS}</script>
<script>
(function(){
  var events = JSON.parse(document.getElementById('bb-events').textContent);
  var g = window.rrwebPlayer || {};
  var P = g.default || g.Player || g;
  // Recorded viewport (CSS pixels) from the first Meta (type 4) event; the viewer window is also in CSS
  // pixels, so the fit math is DPR-correct by construction - never multiply by devicePixelRatio.
  var m = events.find(function(e){ return e.type === 4; });
  var vw = (m && m.data && m.data.width) || 1024, vh = (m && m.data && m.data.height) || 576;
  var recordedWidth=vw, recordedHeight=vh, exportChrome=false, exportMode=false;
  var CTRL = 64; // compact bottom controls; no header or branding
  var player = new P({ target: document.getElementById('bb-player'),
    props: { events: events, showController: true, autoPlay: ${meta.autoplay ? "true" : "false"},
             skipInactive: ${meta.skipInactive ? "true" : "false"}, speedOption: [1,2,4,8],
             width: vw, height: vh,
             mouseTail: false, /* disable rrweb's red, hard-cornered trail; we draw a smooth one below */
             maxScale: 0 /* uncap scaling so small/mobile recordings upscale to fill; relies on the vendored player's "a && push(a)" falsy-guard */ } });
  function fit(){
    var s = Math.min(window.innerWidth / vw, (window.innerHeight - (exportMode ? (exportChrome ? CTRL : 0) : CTRL)) / vh);
    if (!(s > 0)) s = 0.1;
    try { player.$set({ width: Math.round(vw * s), height: Math.round(vh * s) }); } catch(e){}
    try { if (player.triggerResize) player.triggerResize(); } catch(e){}
    // (the hidden controller's 80px reserve is negated in CSS via .rr-player margin-bottom, so the
    // frame centers in the band; doing it here in JS gets wiped by the player's async re-render)
  }
  var t; function refit(){ clearTimeout(t); t = setTimeout(fit, 100); }
  window.addEventListener('resize', refit);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', refit);
  // Mid-session viewport changes (reload/resize during the recording): re-fit to each new aspect.
  try {
    var rp = player.getReplayer && player.getReplayer();
    if (rp && rp.on) rp.on('resize', function(d){ if (d && d.width && d.height){ vw = d.width; vh = d.height; fit(); } });
  } catch(e){}
  requestAnimationFrame(fit);

  // ---- interaction overlay: smooth mouse trail (always on) + click ripples + keystroke HUD (toggle, default ON) ----
  (function(){
    var replayer = null;
    try { replayer = player.getReplayer(); } catch(e){}
    if (!replayer || !replayer.on) return;
    var hasKeys = false;
    for (var i=0;i<events.length;i++){ var e=events[i]; if(e && e.type===5 && e.data && e.data.tag==='bb-key'){ hasKeys=true; break; } }
    var show = true;              // interactions overlay default ON
    var pts = [];                 // {x,y,t} recent mouse points for the smooth trail
    var LIFE = 700;               // trail fade window (ms)
    var wrap=null, trail=null, ctx=null, hud=null, mouseEl=null;
    var lastVal = {};             // per-input last value (typed-text fallback / paste detection)
    var hudTokens = [], hudTimer=null;
    // Canvas/WebGL frames the recorder streamed as CanvasMutation events. rrweb ignores them
    // (UNSAFE_replayCanvas stays false); an inert bitmap layer displays the latest captured frame
    // on each replayed canvas, scoped by document and node id. Export waits for decoding and layout.
    var canvasFrames = {};        // id -> [{t, img}] sorted by relative time
    var canvasIds = [];           // Object.keys(canvasFrames) cached
    var canvasPending = 0, canvasLoaded = 0, canvasFailed = 0, liveT = 0;
    var canvasSegments=[], canvasBackgrounds=new Map();
    var canvasBase = events.length ? (events[0].timestamp||0) : 0; // player time 0 = first event

    function ensure(){
      wrap = document.querySelector('.replayer-wrapper'); // the single scaled element; recorded x/y map into it
      if(!wrap){ requestAnimationFrame(ensure); return; }
      trail = document.createElement('canvas');
      trail.className = 'bb-trail';
      trail.width = vw; trail.height = vh;
      mouseEl = wrap.querySelector('.replayer-mouse');
      if(mouseEl) wrap.insertBefore(trail, mouseEl); else wrap.appendChild(trail); // above iframe, below cursor
      ctx = trail.getContext('2d');
      hud = document.createElement('div');
      hud.className = 'bb-hud';
      document.getElementById('bb-player').appendChild(hud);
      replayer.on('event-cast', onCast);
      requestAnimationFrame(draw);
      buildBar();
      exSetup();
      buildCanvasIndex();
      if(canvasIds.length){
        // Repaint on every time tick (playback + scrub). ui-update-current-time fires after goto() too.
        player.addEventListener('ui-update-current-time', function(d){ liveT=(d&&d.payload)||0; if(!exportMode) paintCanvasesAt(liveT); });
        // Frames decode async; repaint until all images are in, so the first painted frame isn't missed.
        paintCanvasesAt(0);
        var settle=setInterval(function(){ if(!exportMode) paintCanvasesAt(liveT); if(canvasLoaded>=canvasPending){ clearInterval(settle); } }, 200);
      }
    }
    // Data URLs also work inside sandboxed child documents and shadow-root CSS (no blob-origin dependency).
    function buildCanvasIndex(){
      var segment='legacy-0', legacy=0;
      for(var i=0;i<events.length;i++){ var e=events[i];
        if(e && e.type===4){ segment=e.bbDocumentId || ('legacy-'+(++legacy)); canvasSegments.push({t:(e.timestamp||0)-canvasBase,id:segment}); }
        if(!e || e.type!==3 || !e.data || e.data.source!==9 || typeof e.data.id!=='number') continue;
        var cmds=e.data.commands, img64=null, mime='';
        if(cmds) for(var j=0;j<cmds.length;j++){ var c=cmds[j];
          if(c && c.property==='drawImage' && c.args && c.args[0] && c.args[0].rr_type==='ImageBitmap'){
            var bl=c.args[0].args && c.args[0].args[0];
            if(bl && bl.rr_type==='Blob' && bl.data && bl.data[0] && bl.data[0].rr_type==='ArrayBuffer'){ img64=bl.data[0].base64; mime=bl.type||''; }
          }
        }
        if(!img64) continue;
        var im=new Image(); canvasPending++;
        im.onload=function(){ canvasLoaded++; }; im.onerror=function(){ canvasLoaded++; canvasFailed++; };
        try{ im.src='data:'+(mime||'image/webp')+';base64,'+img64; }catch(err){ canvasLoaded++; canvasFailed++; continue; }
        var id=(e.bbDocumentId || segment)+'|'+e.data.id; if(!canvasFrames[id]) canvasFrames[id]=[];
        canvasFrames[id].push({t:(e.timestamp||0)-canvasBase, img:im});
      }
      for(var k in canvasFrames){ canvasFrames[k].sort(function(a,b){return a.t-b.t;}); }
      canvasIds=Object.keys(canvasFrames);
    }
    // Sandboxed, script-disabled replay canvases can have readable pixels yet composite blank in
    // Chromium. An inert CSS bitmap paints reliably without enabling scripts in recorded content.
    function paintCanvasesAt(t){
      var props=['background-image','background-size','background-position','background-repeat','display','width','height'];
      canvasBackgrounds.forEach(function(state,node){
        for(var i=0;i<props.length;i++){ var p=props[i];
          if(node.style.getPropertyValue(p)===state.applied[p]){
            if(state.original[p]) node.style.setProperty(p,state.original[p].value,state.original[p].priority);
            else node.style.removeProperty(p);
          }
        }
      });
      canvasBackgrounds.clear();
      if(!canvasIds.length || !replayer || !replayer.getMirror) return;
      var segment=canvasSegments.length?canvasSegments[0].id:'legacy-0';
      for(var i=0;i<canvasSegments.length;i++){ if(canvasSegments[i].t>t) break; segment=canvasSegments[i].id; }
      var mirror; try{ mirror=replayer.getMirror(); }catch(e){ return; }
      for(var i=0;i<canvasIds.length;i++){ var key=canvasIds[i], split=key.lastIndexOf('|');
        if(key.slice(0,split)!==segment) continue;
        var list=canvasFrames[key], frame=null;
        for(var j=0;j<list.length;j++){ if(list[j].t<=t) frame=list[j]; else break; }
        if(frame && (!frame.img.complete || frame.img.naturalWidth===0)) continue;
        var node=mirror.getNode(parseInt(key.slice(split+1),10));
        if(!node || node.nodeName!=='CANVAS') continue;
        try{
          var win=node.ownerDocument.defaultView, css=win.getComputedStyle(node), original={}, applied={};
          var display=css.display, savedDisplay=node.style.getPropertyValue('display'), savedPriority=node.style.getPropertyPriority('display');
          // With scripts disabled Chromium lays canvas out as fallback content, losing its replaced
          // element dimensions. Probe authored sizing as inline, then restore intrinsic dimensions
          // where CSS says auto, and make default inline canvases paint as inline-blocks.
          node.style.setProperty('display','inline','important');
          var sizing=win.getComputedStyle(node), width=sizing.width, height=sizing.height;
          if(savedDisplay) node.style.setProperty('display',savedDisplay,savedPriority); else node.style.removeProperty('display');
          css=win.getComputedStyle(node);
          var values=[frame?'url("'+frame.img.src+'"), '+css.backgroundImage:css.backgroundImage,frame?'100% 100%, '+css.backgroundSize:css.backgroundSize,frame?'0 0, '+css.backgroundPosition:css.backgroundPosition,frame?'no-repeat, '+css.backgroundRepeat:css.backgroundRepeat,display==='inline'?'inline-block':display,width==='auto'?node.width+'px':width,height==='auto'?node.height+'px':height];
          for(var j=0;j<props.length;j++){ var p=props[j], v=node.style.getPropertyValue(p);
            original[p]=v?{value:v,priority:node.style.getPropertyPriority(p)}:null;
            node.style.setProperty(p,values[j],'important'); applied[p]=node.style.getPropertyValue(p);
          }
          canvasBackgrounds.set(node,{original:original,applied:applied});
        }catch(e){}
      }
    }
    function fmt(ms){ var s=Math.max(0,Math.round(ms/1000)); var m=Math.floor(s/60); s=s%60; return m+':'+(s<10?'0':'')+s; }
    var ICON_PLAY='<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
    var ICON_PAUSE='<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 4h4v16H6zM14 4h4v16h-4z"/></svg>';
    function buildBar(){
      var play=document.getElementById('bb-play');
      if(!play){ requestAnimationFrame(buildBar); return; }
      var total=1; try{ total=(player.getMetaData()||{}).totalTime||1; }catch(e){}
      var totEl=document.getElementById('bb-total'); if(totEl) totEl.textContent=fmt(total);
      var curEl=document.getElementById('bb-cur');
      var fill=document.querySelector('#bb-track .fill'), knob=document.querySelector('#bb-track .knob'), track=document.getElementById('bb-track');
      var dragging=false;
      function setProg(ms){ var f=total>0?Math.max(0,Math.min(1,ms/total)):0; fill.style.width=(f*100)+'%'; knob.style.left=(f*100)+'%'; if(curEl) curEl.textContent=fmt(ms); }
      // play / pause
      play.innerHTML = ${meta.autoplay ? "ICON_PAUSE" : "ICON_PLAY"};
      play.addEventListener('click', function(){ try{ player.toggle(); }catch(e){} });
      // time + state (the hidden vendored controller still dispatches these)
      player.addEventListener('ui-update-current-time', function(d){ if(!dragging) setProg((d&&d.payload)||0); });
      player.addEventListener('ui-update-player-state', function(d){ var pl=(d&&d.payload)==='playing'; play.innerHTML=pl?ICON_PAUSE:ICON_PLAY; });
      // scrub
      function seekAt(cx){ var r=track.getBoundingClientRect(); var f=r.width>0?(cx-r.left)/r.width:0; f=Math.max(0,Math.min(1,f)); setProg(f*total); try{ player.goto(f*total); }catch(e){} }
      track.addEventListener('pointerdown', function(ev){ dragging=true; try{ track.setPointerCapture(ev.pointerId); }catch(e){} seekAt(ev.clientX); });
      track.addEventListener('pointermove', function(ev){ if(dragging) seekAt(ev.clientX); });
      window.addEventListener('pointerup', function(){ dragging=false; });
      // speed
      var chips=document.querySelectorAll('#bb-speeds .bb-chip');
      for(var i=0;i<chips.length;i++){ (function(c){ c.addEventListener('click', function(){ var sp=parseInt(c.getAttribute('data-s'),10)||1; try{ player.setSpeed(sp); }catch(e){} for(var j=0;j<chips.length;j++) chips[j].classList.remove('on'); c.classList.add('on'); }); })(chips[i]); }
      // skip idle
      var skip=document.getElementById('bb-skip');
      if(skip) skip.addEventListener('click', function(){ try{ player.toggleSkipInactive(); }catch(e){} skip.classList.toggle('on'); });
      // clicks + keystrokes toggle (default ON)
      var keys=document.getElementById('bb-keys');
      if(keys) keys.addEventListener('click', function(){ show=!show; keys.classList.toggle('on', show); if(!show){ hud.classList.remove('show'); hudTokens=[]; } });
      // fullscreen
      var full=document.getElementById('bb-full');
      if(full) full.addEventListener('click', function(){ var el=document.getElementById('bb-player'); try{ if(document.fullscreenElement) document.exitFullscreen(); else el.requestFullscreen(); }catch(e){} });
    }
    function catmull(p0,p1,p2,p3,t){ // centripetal-ish Catmull-Rom: a smooth curve THROUGH the points
      var t2=t*t, t3=t2*t;
      return { x:0.5*(2*p1.x+(p2.x-p0.x)*t+(2*p0.x-5*p1.x+4*p2.x-p3.x)*t2+(3*p1.x-p0.x-3*p2.x+p3.x)*t3),
               y:0.5*(2*p1.y+(p2.y-p0.y)*t+(2*p0.y-5*p1.y+4*p2.y-p3.y)*t2+(3*p1.y-p0.y-3*p2.y+p3.y)*t3) };
    }
    function draw(){
      requestAnimationFrame(draw);
      if(exportMode) return; // export drives the canvas deterministically via renderAt()
      if(!ctx) return;
      if(trail.width!==vw || trail.height!==vh){ trail.width=vw; trail.height=vh; } // track mid-session viewport
      var now = performance.now();
      // Sample the CURSOR's live position each frame so the trail TRAILS the mouse. (Feeding it from
      // batched MouseMove events made the trail jump ahead of the still-animating cursor - it led the
      // mouse instead of following it.) The head point is thus always exactly at the cursor.
      if(mouseEl){
        var lx=parseFloat(mouseEl.style.left), ly=parseFloat(mouseEl.style.top);
        if(!isNaN(lx) && !isNaN(ly)){
          var last = pts.length ? pts[pts.length-1] : null;
          var far = last ? (Math.abs(last.x-lx)>400 || Math.abs(last.y-ly)>400) : false; // seek jump: reset
          if(far) pts.length = 0;
          if(!last || Math.abs(last.x-lx)>0.5 || Math.abs(last.y-ly)>0.5) pts.push({x:lx,y:ly,t:now});
        }
      }
      while(pts.length && now - pts[0].t > LIFE) pts.shift();
      ctx.clearRect(0,0,trail.width,trail.height);
      var n = pts.length;
      if(n < 2) return;
      ctx.lineCap='round'; ctx.lineJoin='round';
      // Draw a Catmull-Rom spline through the points, finely resampled (SEG sub-steps per span) into a
      // tapered, fading comet - fluid and rounded even when the recorded samples are sparse.
      var SEG = 18;
      for(var i=0;i<n-1;i++){
        var p0=pts[i>0?i-1:0], p1=pts[i], p2=pts[i+1], p3=pts[i<n-2?i+2:n-1];
        var prev=p1;
        for(var s=1;s<=SEG;s++){
          var pt=catmull(p0,p1,p2,p3,s/SEG);
          var frac=(i+s/SEG)/(n-1);        // 0 = oldest tail .. 1 = newest head
          ctx.strokeStyle='rgba(74,222,128,'+(0.12+0.62*frac).toFixed(3)+')'; // interaction overlay green
          ctx.lineWidth=1.2+3.3*frac;      // taper: thin faint tail -> thick bright head
          ctx.beginPath(); ctx.moveTo(prev.x,prev.y); ctx.lineTo(pt.x,pt.y); ctx.stroke();
          prev=pt;
        }
      }
    }
    function ripple(x,y){
      if(!show || !wrap) return;
      var el=document.createElement('span');
      el.className='bb-click';
      el.style.left=x+'px'; el.style.top=y+'px';
      wrap.appendChild(el);
      setTimeout(function(){ if(el.parentNode) el.parentNode.removeChild(el); }, 650);
    }
    function renderHud(){
      hud.textContent='';
      for(var i=0;i<hudTokens.length;i++){
        var c=document.createElement('span');
        c.className='bb-key'+(hudTokens[i].mod?' mod':'');
        c.textContent=hudTokens[i].text; // textContent, not innerHTML: the recording's own text stays inert
        hud.appendChild(c);
      }
    }
    function hudPush(text, mod){
      if(!show || !text) return;
      hudTokens.push({text:text, mod:!!mod});
      if(hudTokens.length>16) hudTokens.shift();
      renderHud();
      hud.classList.add('show');
      clearTimeout(hudTimer);
      hudTimer=setTimeout(function(){ hud.classList.remove('show'); hudTokens=[]; }, 1400);
    }
    var SPECIAL={Enter:'↵',Tab:'⇥',Escape:'⎋',Backspace:'⌫',Delete:'⌦',ArrowLeft:'←',ArrowUp:'↑',ArrowRight:'→',ArrowDown:'↓',' ':'␣',CapsLock:'⇪',PageUp:'PgUp',PageDown:'PgDn',Home:'Home',End:'End'};
    function fmtKey(p){
      var k=p.key;
      if(k==='Shift'||k==='Control'||k==='Alt'||k==='Meta'||k==='Dead') return null; // lone modifier: skip
      var parts=[];
      if(p.meta) parts.push('⌘'); if(p.ctrl) parts.push('⌃'); if(p.alt) parts.push('⌥');
      if(p.shift && (!k || k.length>1)) parts.push('⇧'); // shift shown for non-printables; printables already cased
      parts.push(SPECIAL[k] || k);
      return { text: parts.join(' '), mod: !!(p.meta||p.ctrl||p.alt) };
    }
    function onInput(d){
      var prev = lastVal[d.id]!=null ? lastVal[d.id] : '';
      var cur = d.text!=null ? String(d.text) : '';
      lastVal[d.id]=cur;
      var delta;
      if(cur.length>=prev.length && cur.slice(0,prev.length)===prev) delta=cur.slice(prev.length);
      else delta=cur; // replaced / backspaced: show the current value
      if(!delta) return;
      if(hasKeys && delta.length<2) return; // physical keys already cover single chars; keep pastes/autofill
      hudPush(delta, false);
    }
    function onCast(e){
      if(exportMode) return; // overlay is reconstructed per-frame by renderAt() during export
      if(!e || !e.data) return;
      if(e.type===3){
        var d=e.data;
        // (mouse trail is fed by sampling the cursor in draw(), not from these MouseMove batches)
        if(d.source===2 && (d.type===2||d.type===4||d.type===7) && d.x!=null){ ripple(d.x,d.y); } // Click/DblClick/TouchStart
        else if(d.source===5){ onInput(d); }
      } else if(e.type===5 && e.data.tag==='bb-key'){
        var tk=fmtKey(e.data.payload||{});
        if(tk) hudPush(tk.text, tk.mod);
      }
    }
    // ---- export harness: deterministic per-frame render for high-res MP4 export ----
    // Reconstructs the overlay (trail/clicks/keystrokes) at an arbitrary replay time from the event
    // data, so an external renderer can seek + screenshot each frame (the live rAF/event-cast path is
    // gated off via exportMode). window.__bbExport is published once the canvas/HUD exist.
    var EX_MOVES=[], EX_CLICKS=[], EX_KEYS=[], startT = events.length ? (events[0].timestamp||0) : 0;
    function exPrepare(){
      var lv={};
      for(var i=0;i<events.length;i++){ var e=events[i]; if(!e || e.timestamp==null) continue; var base=e.timestamp-startT;
        if(e.type===3 && e.data){ var d=e.data;
          if(d.source===1 && d.positions){ for(var j=0;j<d.positions.length;j++){ var q=d.positions[j]; if(q && q.x!=null) EX_MOVES.push({t:base+(q.timeOffset||0),x:q.x,y:q.y}); } }
          else if(d.source===2 && (d.type===2||d.type===4||d.type===7) && d.x!=null){ EX_CLICKS.push({t:base,x:d.x,y:d.y}); }
          else if(d.source===5){ var pv=lv[d.id]!=null?lv[d.id]:''; var cv=d.text!=null?String(d.text):''; lv[d.id]=cv; var dl=(cv.length>=pv.length && cv.slice(0,pv.length)===pv)?cv.slice(pv.length):cv; if(dl && !(hasKeys && dl.length<2)) EX_KEYS.push({t:base,text:dl,mod:false}); }
        } else if(e.type===5 && e.data && e.data.tag==='bb-key'){ var tk=fmtKey(e.data.payload||{}); if(tk) EX_KEYS.push({t:base,text:tk.text,mod:tk.mod}); }
      }
      EX_MOVES.sort(function(a,b){return a.t-b.t;}); EX_CLICKS.sort(function(a,b){return a.t-b.t;}); EX_KEYS.sort(function(a,b){return a.t-b.t;});
    }
    // Exact-ms cursor position, LINEARLY INTERPOLATED from the ~60Hz EX_MOVES. This is what the live rAF
    // path gets by sampling the continuously-tweened sprite; rrweb's goto() only snaps to the last ~500ms
    // batch, so we compute the true sub-batch position ourselves and drive everything from it.
    function exCursorAt(T){
      var n=EX_MOVES.length; if(!n) return null;
      if(T<=EX_MOVES[0].t) return {x:EX_MOVES[0].x,y:EX_MOVES[0].y};
      if(T>=EX_MOVES[n-1].t) return {x:EX_MOVES[n-1].x,y:EX_MOVES[n-1].y};
      var lo=0,hi=n-1; while(lo+1<hi){ var mid=(lo+hi)>>1; if(EX_MOVES[mid].t<=T) lo=mid; else hi=mid; }
      var a=EX_MOVES[lo],b=EX_MOVES[hi]; var dt=b.t-a.t; var f=dt>0?(T-a.t)/dt:0;
      return {x:a.x+(b.x-a.x)*f, y:a.y+(b.y-a.y)*f};
    }
    function exTrail(T, hx, hy){
      var raw=[]; for(var i=0;i<EX_MOVES.length;i++){ var mm=EX_MOVES[i]; if(mm.t>T) break; if(mm.t>=T-LIFE) raw.push(mm); }
      // Mirror live draw()'s far-jump reset: drop everything before a >400px inter-sample gap so a fast
      // cross-screen flick doesn't spline into one long streak the live path would have cleared.
      var pts=[]; for(var i=0;i<raw.length;i++){ if(pts.length){ var l=pts[pts.length-1]; if(Math.abs(l.x-raw[i].x)>400 || Math.abs(l.y-raw[i].y)>400) pts=[]; } pts.push(raw[i]); }
      // Head = the exact-ms interpolated cursor (the SAME point we override the sprite to), so the bright
      // comet head, the trail body, and the visible cursor all coincide - exactly like the live path.
      if(hx!=null && hy!=null && !isNaN(hx) && !isNaN(hy)){
        var lastp=pts.length?pts[pts.length-1]:null;
        if(!lastp || Math.abs(lastp.x-hx)>0.5 || Math.abs(lastp.y-hy)>0.5) pts.push({t:T,x:hx,y:hy});
      }
      var n=pts.length; if(n<2) return;
      ctx.lineCap='round'; ctx.lineJoin='round'; var SEG=18;
      for(var i=0;i<n-1;i++){ var p0=pts[i>0?i-1:0],p1=pts[i],p2=pts[i+1],p3=pts[i<n-2?i+2:n-1]; var prev=p1;
        for(var s=1;s<=SEG;s++){ var pt=catmull(p0,p1,p2,p3,s/SEG); var frac=(i+s/SEG)/(n-1); ctx.strokeStyle='rgba(74,222,128,'+(0.12+0.62*frac).toFixed(3)+')'; ctx.lineWidth=1.2+3.3*frac; ctx.beginPath(); ctx.moveTo(prev.x,prev.y); ctx.lineTo(pt.x,pt.y); ctx.stroke(); prev=pt; } }
    }
    function exClicks(T){
      // Match the live CSS ripple (.6s ease-out; scale .3->2.7; opacity .95->0; translucent green fill).
      for(var i=0;i<EX_CLICKS.length;i++){ var c=EX_CLICKS[i]; var age=T-c.t; if(age<0) break; if(age>600) continue;
        var lin=age/600, p=1-(1-lin)*(1-lin); // ease-out
        var r=13*(0.3+2.4*p), eop=0.95*(1-p);
        ctx.beginPath(); ctx.arc(c.x,c.y,r,0,6.2832);
        ctx.globalAlpha=eop*0.12; ctx.fillStyle='#4ade80'; ctx.fill();
        ctx.globalAlpha=eop; ctx.strokeStyle='#4ade80'; ctx.lineWidth=1.5; ctx.stroke();
        ctx.globalAlpha=1; }
    }
    function exHud(T){
      // Reproduce live's shared 1400ms timer: tokens accumulate through a burst, then ALL clear at once
      // 1400ms after the LAST key (not a per-token sliding window).
      var last=-1; for(var i=0;i<EX_KEYS.length;i++){ if(EX_KEYS[i].t>T) break; last=i; }
      if(last<0 || (T-EX_KEYS[last].t)>1400){ hud.classList.remove('show'); hud.textContent=''; return; }
      var start=last; while(start>0 && (EX_KEYS[start].t-EX_KEYS[start-1].t)<1400) start--;
      var toks=EX_KEYS.slice(start,last+1); toks=toks.slice(-16);
      hud.textContent='';
      for(var i=0;i<toks.length;i++){ var el=document.createElement('span'); el.className='bb-key'+(toks[i].mod?' mod':''); el.textContent=toks[i].text; hud.appendChild(el); }
      hud.classList.add('show');
    }
    function exSetup(){
      exPrepare();
      window.__bbExport = {
        total: (function(){ try{ return (player.getMetaData()||{}).totalTime||0; }catch(e){ return 0; } })(),
        vw: recordedWidth, vh: recordedHeight,
        version: 2,
        controlsHeight: CTRL,
        // The exporter fixes the tab viewport to the initial recording dimensions. Later viewport
        // changes fit inside that same output frame, so ffmpeg never sees varying frame sizes.
        enterMode: function(keepChrome){
          exportMode=true; exportChrome=!!keepChrome;
          var br=document.getElementById('bb-bar');
          if(br) br.style.display=keepChrome?'flex':'none';
          document.getElementById('bb-player').style.padding=keepChrome?'0 0 '+CTRL+'px':'0';
          hud.style.bottom=(keepChrome?CTRL+16:16)+'px';
          fit();
          return true;
        },
        // Seek to ms and draw the reconstructed overlay for that instant (call, wait a beat, screenshot).
        renderAt: async function(ms){
          try{ player.pause(); }catch(e){}
          try{ player.goto(ms); }catch(e){}
          try{ player.pause(); }catch(e){}
          // goto() and the Svelte frame sizing can rebuild asynchronously. Paint only once the
          // current document, its layout and decoded bitmaps are ready.
          await new Promise(function(resolve){requestAnimationFrame(function(){requestAnimationFrame(resolve);});});
          if(canvasLoaded<canvasPending || canvasFailed) throw new Error('captured canvas images are not ready');
          fit();
          await new Promise(function(resolve){requestAnimationFrame(resolve);});
          // Do NOT trust the seeked sprite: rrweb snaps it to the last ~500ms MouseMove BATCH, so it lags
          // and steps. Interpolate the exact-ms cursor from the dense EX_MOVES and OVERRIDE the sprite (after
          // goto, transition already off) so the visible cursor, comet head, and trail body are ONE source -
          // exactly the single-source coincidence that makes the live rAF path smooth.
          var cur=exCursorAt(ms);
          if(cur){ try{ var me=document.querySelector('.replayer-mouse'); if(me){ me.style.left=cur.x+'px'; me.style.top=cur.y+'px'; } }catch(e){} }
          if(trail.width!==vw||trail.height!==vh){ trail.width=vw; trail.height=vh; }
          ctx.clearRect(0,0,trail.width,trail.height);
          exTrail(ms, cur?cur.x:null, cur?cur.y:null); exClicks(ms); exHud(ms);
          paintCanvasesAt(ms);
          await new Promise(function(resolve){requestAnimationFrame(function(){requestAnimationFrame(resolve);});});
          return true;
        },
        // True once every captured canvas image has decoded - the exporter waits on this before the
        // first frame so a seek never screenshots a canvas that hasn't been painted yet.
        framesReady: function(){ return canvasLoaded>=canvasPending; }
      };
    }

    ensure();
  })();
})();
</script>
</body></html>`;
  const release = reserveOutput(savePath);
  try {
    await writeFileAsync(savePath, html, "utf8");
  } finally {
    release();
  }
  return Buffer.byteLength(html);
}

// Session-event parsing lives in capture-format.ts (parseSessionEvents / parseSessionEventsStream).
