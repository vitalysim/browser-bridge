import { WebSocketServer, WebSocket } from "ws";
import type { Server as HttpServer, IncomingMessage } from "http";
import { randomUUID } from "crypto";
import { CaptureSink } from "./capture-sink.js";
import { versionSkewWarning } from "./version.js";
import { log } from "./log.js";
import { NOT_CONNECTED_MESSAGE, explainTimeout } from "./result.js";
import { WS_AUTH_VERSION, newNonce, safeEqual, srvMac, verifyAuthReply } from "./ws-auth.js";
import { currentTask, cancellationError, requestSignal, throwIfCancelled } from "./request-context.js";

export const CALL_TIMEOUT_MS = 30_000;

/** An unauthenticated socket must finish the challenge-response within this long. */
export const WS_AUTH_TIMEOUT_MS = 10_000;
/** Close code for a failed handshake; the extension shows it as a token mismatch. */
export const WS_AUTH_FAILED_CLOSE_CODE = 4001;
/** Close code when the extension never answered the challenge in time (e.g. its worker was suspended
 *  mid-handshake) - NOT a token problem, so the extension just retries with its normal backoff. */
export const WS_AUTH_TIMEOUT_CLOSE_CODE = 4002;

// How long hub.call waits for the extension to (re)connect before failing with NO_EXTENSION. The MV3
// service worker restarts often (dozens of times in one server run) and almost always reconnects within
// ~1s, so failing instantly turned a routine respawn into a spurious tool error.
export const RECONNECT_GRACE_MS = 3_000;

// How long capture/session sinks stay open after the extension socket drops. The extension keeps
// recording across SW restarts and replays its outbox on reconnect, so closing the sinks on close
// (as before) truncated every recording at the first socket blip. Past this, the sinks are finalized.
export const SINK_RECONNECT_GRACE_MS = 120_000;

export interface HubOptions {
  /** Override RECONNECT_GRACE_MS (tests). */
  reconnectGraceMs?: number;
  /** Override SINK_RECONNECT_GRACE_MS (tests). */
  sinkReconnectGraceMs?: number;
  /** Override WS_AUTH_TIMEOUT_MS (tests). */
  authTimeoutMs?: number;
}

// The `ws` default maxPayload is 100 MiB; a single reply over that closes the socket with 1009 and
// fails every in-flight call. Raise it generously so a big-but-legitimate frame (MHTML snapshot, HAR
// export, full-page screenshot) is delivered instead of dropping the whole connection.
const WS_MAX_PAYLOAD = 256 * 1024 * 1024;

interface Pending {
  resolve: (v: unknown, binding?: Partial<import("./request-context.js").BrowserTarget>) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  socket: WebSocket; // the connection this call was sent on; used to reject it if that socket closes
  cleanup: () => void;
}

/**
 * Holds the single WebSocket connection from the Chrome extension and
 * correlates request/response messages by id.
 */
/** A streamed capture batch: rrweb events, net rows, or watch-mode page events. */
export interface StreamMsg {
  type: "capture" | "watch";
  stream?: "session";
  recordingId?: string;
  watchId?: string;
  tabId: number;
  frameId?: number;
  entries: any[];
  /** Cumulative page-buffer overflow count (watch mode); the server records the increase as a gap. */
  dropped?: number;
  done?: boolean;
}
export type StreamTap = (msg: StreamMsg, receivedAt: number) => void;

export class ExtensionHub {
  private ws: WebSocket | null = null;
  private pending = new Map<string, Pending>();
  // Consumers of the raw inbound stream (watch mode). Taps run BEFORE sink routing and independently
  // of it: watch has no CaptureSink, so anything downstream of the `if (!sink) return` guard in
  // onCapture would never see an event.
  private taps = new Set<StreamTap>();
  private connWatchers = new Set<(connected: boolean) => void>();
  private helloWatchers = new Set<(hello: any) => void>();
  /** What the connected extension announced. Its `build` stamp is the only reliable way to tell
   *  whether Chrome picked up a rebuild - reloading an unpacked extension gives no feedback. */
  lastHello: { sharedBrowser?: boolean; version?: string; build?: string; at: number } | null = null;
  // Active on-disk capture sinks (persist:true captures), keyed by the tab being captured.
  private captureSinks = new Map<number, CaptureSink>();
  private retiringSinks = new Set<Promise<void>>();
  readonly persistenceErrors: { path: string; error: string }[] = [];
  // Active session-recording sinks (rrweb events), keyed by tab. Separate map + a stream:"session"
  // discriminator so a recording and a net-capture on the SAME tab don't write to the same file.
  private sessionSinks = new Map<number, CaptureSink>();
  // Optional record sink: when set, every hub.call is appended as a JSONL draft (playbook record-mode).
  private recordSink: CaptureSink | null = null;
  // Events-file path for each active session recording, keyed by tab. Lives on the hub (not a
  // per-MCP-session tool closure) so session_record_stop can resolve the path regardless of which
  // MCP client/session issued session_record_start (start+stop need not share a session).
  private recordingPaths = new Map<number, string>();
  private recordingStarts = new Set<number>();
  private recordingIds = new Map<number, string>();
  private recordingBatches = new Map<number, Set<string>>();
  // Last version-skew warning already logged, so a reconnecting extension doesn't spam the log.
  private lastSkewWarned: string | null = null;
  // session_record_stop waits for the recorder's streamed `done` before reading the events file.
  // A pending stop registers a one-shot resolver here (keyed by tab); onCapture fires it when the
  // `done` batch lands. The just-closed sink is retained so the stop can still await its drain()
  // after onCapture removed it from sessionSinks.
  private sessionDoneWaiters = new Map<number, () => void>();
  private closedSessionSinks = new Map<number, CaptureSink>();

  private reconnectGraceMs: number;
  private sinkReconnectGraceMs: number;
  private authTimeoutMs: number;
  // Set while the socket is down and capture/session sinks are being held open for a reconnect.
  private sinkGraceTimer: NodeJS.Timeout | null = null;

  constructor(httpServer: HttpServer, token: string, private version = "0.0.0", opts: HubOptions = {}) {
    this.reconnectGraceMs = opts.reconnectGraceMs ?? RECONNECT_GRACE_MS;
    this.sinkReconnectGraceMs = opts.sinkReconnectGraceMs ?? SINK_RECONNECT_GRACE_MS;
    this.authTimeoutMs = opts.authTimeoutMs ?? WS_AUTH_TIMEOUT_MS;
    const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD });

    httpServer.on("upgrade", (req, socket, head) => {
      let url: URL;
      try {
        // Only origin-form targets belong on this endpoint. In particular, //host must not be
        // interpreted as an authority, and a malformed URL must never escape this event handler.
        if (!req.url?.startsWith("/") || req.url.startsWith("//")) throw new Error("invalid request target");
        url = new URL(req.url, "http://127.0.0.1");
      } catch {
        socket.destroy();
        return;
      }
      if (url.pathname !== "/ws") {
        socket.destroy();
        return;
      }
      const origin = req.headers.origin ?? "";
      if (!origin.startsWith("chrome-extension://")) {
        log(`[hub] rejected WS: bad origin ${origin}`);
        socket.destroy();
        return;
      }
      const legacyToken = url.searchParams.get("token");
      if (legacyToken !== null) {
        // DEPRECATED (one release): extensions older than the v2 handshake send the token in the URL.
        // Still accepted so a server upgrade doesn't strand an older extension, but logged - that
        // extension leaks its token to anything squatting the port while the server is down.
        if (!safeEqual(legacyToken, token)) {
          log("[hub] rejected WS: bad token");
          socket.destroy();
          return;
        }
        log("[hub] extension used the deprecated ?token= handshake - update the extension (it must match the server version)");
        wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, req));
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => this.authenticate(ws, req, token));
    });
  }

  /**
   * v2 challenge-response (see ws-auth.ts). The socket is NOT attached - it cannot replace the live
   * connection, receive calls, or feed taps - until the extension proves it holds the token. We then
   * prove the same to it, so the extension never talks to an impostor on the port.
   */
  private authenticate(ws: WebSocket, req: IncomingMessage, token: string) {
    const sNonce = newNonce();
    let done = false;
    const finish = () => {
      done = true;
      clearTimeout(timer);
      ws.removeListener("message", onMessage);
    };
    const fail = (reason: string, code = WS_AUTH_FAILED_CLOSE_CODE) => {
      if (done) return;
      finish();
      const timedOut = code === WS_AUTH_TIMEOUT_CLOSE_CODE;
      log(`[hub] rejected WS: ${timedOut ? "handshake timed out" : "authentication failed"} (${reason})`);
      try {
        ws.close(code, timedOut ? "handshake timed out" : "authentication failed");
      } catch {
        ws.terminate();
      }
    };
    const timer = setTimeout(() => fail(`no auth reply within ${this.authTimeoutMs}ms`, WS_AUTH_TIMEOUT_CLOSE_CODE), this.authTimeoutMs);
    const onMessage = (data: any, isBinary?: boolean) => {
      if (done) return;
      // A handshake frame is ~250 bytes; anything big or binary from an unauthenticated peer is not one.
      const raw = isBinary ? "" : data.toString();
      if (!raw || raw.length > 4096) return fail("oversized or binary handshake frame");
      let msg: any;
      try {
        msg = JSON.parse(raw);
      } catch {
        return fail("unparseable handshake frame");
      }
      const v = verifyAuthReply(token, sNonce, msg);
      if (!v.ok) return fail(v.reason);
      finish();
      ws.send(JSON.stringify({ type: "auth-ok", v: WS_AUTH_VERSION, mac: srvMac(token, v.cNonce, sNonce) }));
      this.attach(ws, req);
    };
    ws.on("message", onMessage);
    ws.once("close", () => {
      done = true;
      clearTimeout(timer);
    });
    ws.on("error", () => undefined);
    ws.send(JSON.stringify({ type: "challenge", v: WS_AUTH_VERSION, nonce: sNonce }));
  }

  private attach(ws: WebSocket, req: IncomingMessage) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      log("[hub] replacing existing extension connection");
      this.ws.close(4000, "replaced by new connection");
    }
    this.lastHello = null;
    this.ws = ws;
    log(`[hub] extension connected (${req.headers.origin})`);
    this.notifyConn(true);

    ws.on("message", (data) => {
      let msg: any;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      }
      if (msg.type === "hello") {
        this.lastHello = { ...(msg.sharedBrowser ? { sharedBrowser: true } : {}), version: msg.version, build: msg.build, at: Date.now() };
        log(`[hub] extension hello: v${msg.version} (build ${msg.build ?? "unknown"})`);
        // Surface a version skew loudly, once per distinct mismatch - it silently breaks tools that
        // exist on only one side.
        const skew = versionSkewWarning(this.version, msg.version);
        if (skew && skew !== this.lastSkewWarned) {
          this.lastSkewWarned = skew;
          log(`[hub] version skew: ${skew}`);
        } else if (!skew) {
          this.lastSkewWarned = null;
        }
        this.readoptSinks(msg);
        // The extension re-announces its live watch state on every connect, so a server restart or a
        // service-worker respawn is recoverable without the agent doing anything.
        for (const w of this.helloWatchers) {
          try {
            w(msg);
          } catch {
            /* a watcher must never break the connection */
          }
        }
        return;
      }
      // Unsolicited streamed capture entries (persist captures) - routed to the tab's on-disk sink.
      // Handled before the id-correlation path; capture messages carry no `id`.
      if (msg.type === "capture") {
        this.onCapture(msg);
        return;
      }
      // Watch-mode page events. No sink, no disk - straight to the taps.
      if (msg.type === "watch") {
        this.emitTaps(msg);
        return;
      }
      const p = this.pending.get(msg.id);
      // A late reply for a call that already timed out (or was never ours) is dropped quietly.
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      p.cleanup();
      if (msg.ok) p.resolve(msg.result, msg.binding);
      else {
        // Carry the extension's structured code (e.g. RESULT_TOO_LARGE) onto the Error so the server
        // classifier prefers it over parsing the message.
        const e = new Error(msg.error ?? "unknown extension error");
        if (typeof msg.code === "string") (e as any).code = msg.code;
        p.reject(e);
      }
    });

    ws.on("close", () => {
      // Reject calls still in flight on THIS socket so they fail fast instead of
      // waiting out the full timeout. Only this socket's pending are rejected, so a
      // call issued on a freshly-replaced connection isn't killed by the old one's close.
      for (const [id, p] of this.pending) {
        if (p.socket !== ws) continue;
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.cleanup();
        p.reject(new Error("Browser extension disconnected before responding; it usually reconnects within seconds - retry in 2-3 seconds"));
      }
      // Only tear down capture/session sinks when the CURRENT (live) socket closes. If a stale
      // socket is closing because it was just REPLACED (SW respawn / reconnect), this.ws already
      // points at the new socket - closing sinks here would orphan the new connection's sinks and
      // every subsequent capture batch would be silently dropped (truncated JSONL / events file).
      if (this.ws === ws) {
        this.ws = null;
        log("[hub] extension disconnected");
        this.notifyConn(false);
        // Hold capture/session sinks open for a reconnect instead of finalizing them now: the
        // extension keeps recording across the gap and replays its outbox when it reconnects.
        this.holdSinksForReconnect();
      }
    });
    ws.on("error", (err) => log(`[hub] ws error: ${err.message}`));
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  // ---- stream taps + connection lifecycle (watch mode) ----

  registerTap(fn: StreamTap): () => void {
    this.taps.add(fn);
    return () => {
      this.taps.delete(fn);
    };
  }
  onConnectionChange(fn: (connected: boolean) => void): () => void {
    this.connWatchers.add(fn);
    return () => {
      this.connWatchers.delete(fn);
    };
  }
  onHello(fn: (hello: any) => void): () => void {
    this.helloWatchers.add(fn);
    return () => {
      this.helloWatchers.delete(fn);
    };
  }
  private emitTaps(msg: any): void {
    if (!this.taps.size) return;
    const now = Date.now();
    for (const t of this.taps) {
      try {
        t(msg, now);
      } catch {
        /* a tap must never break sink routing or the socket */
      }
    }
  }
  private notifyConn(connected: boolean): void {
    for (const w of this.connWatchers) {
      try {
        w(connected);
      } catch {
        /* ignore */
      }
    }
  }

  // ---- on-disk capture sinks (persist:true captures) ----

  // True if some active capture is already writing this exact path (reject a second one).
  captureSinkPathInUse(path: string): boolean {
    return CaptureSink.pathInUse(path);
  }

  private observeSink(sink: CaptureSink): void {
    sink.onError((error) => {
      this.persistenceErrors.push({ path: sink.path, error: error.message });
      if (this.persistenceErrors.length > 100) this.persistenceErrors.shift();
    });
  }

  private retireSink(sink: CaptureSink): void {
    sink.close();
    const draining = sink.drain().catch(() => { /* failure is logged and exposed by observeSink */ });
    this.retiringSinks.add(draining);
    void draining.finally(() => this.retiringSinks.delete(draining));
  }

  // Register a sink (already opened by the tool so a bad path fails synchronously) for a tab.
  // Replaces/closes any prior sink on that tab.
  registerCaptureSink(tabId: number, sink: CaptureSink): void {
    const previous = this.captureSinks.get(tabId);
    if (previous) this.retireSink(previous);
    this.observeSink(sink);
    this.captureSinks.set(tabId, sink);
  }

  activeCaptureSink(tabId: number): CaptureSink | undefined {
    return this.captureSinks.get(tabId);
  }

  async closeCaptureSink(tabId: number): Promise<number | undefined> {
    const s = this.captureSinks.get(tabId);
    if (!s) return undefined;
    s.close();
    this.captureSinks.delete(tabId);
    await s.drain();
    return s.written;
  }

  // ---- session-recording sinks (rrweb events) ----
  sessionSinkPathInUse(path: string): boolean {
    return CaptureSink.pathInUse(path);
  }
  registerSessionSink(tabId: number, sink: CaptureSink, recordingId?: string): void {
    const previous = this.sessionSinks.get(tabId);
    if (previous) this.retireSink(previous);
    this.observeSink(sink);
    this.sessionSinks.set(tabId, sink);
    if (recordingId) this.recordingIds.set(tabId, recordingId);
    this.recordingBatches.set(tabId, new Set());
  }
  reserveSessionStart(tabId: number): void {
    if (this.recordingStarts.has(tabId) || this.recordingPaths.has(tabId) || this.sessionSinks.has(tabId)) {
      throw new Error(`a recording is already active or awaiting assembly for tab ${tabId}; stop it first`);
    }
    this.recordingStarts.add(tabId);
  }
  releaseSessionStart(tabId: number): void {
    this.recordingStarts.delete(tabId);
  }
  async closeSessionSink(tabId: number): Promise<number | undefined> {
    const s = this.sessionSinks.get(tabId);
    if (!s) return undefined;
    s.close();
    this.sessionSinks.delete(tabId);
    await s.drain();
    return s.written;
  }
  // {tabId, path, written} for each active session recording (for session_record_status).
  sessionSinkList(): { tabId: number; path: string; written: number; queued: number; error?: string }[] {
    const held = this.sinksHeld;
    return [...this.sessionSinks.entries()].map(([tabId, s]) => ({ tabId, path: s.path, written: s.written, queued: s.queued, error: s.error, ...(held ? { awaitingReconnect: true } : {}) }));
  }
  // Events-file path bookkeeping for a recording, on the hub so start/stop work across MCP sessions.
  setRecordingPath(tabId: number, path: string): void {
    this.recordingPaths.set(tabId, path);
  }
  getRecordingPath(tabId: number): string | undefined {
    return this.recordingPaths.get(tabId);
  }
  /** Tabs with a recording the server knows the events file of (active, or stopped but unassembled). */
  recordingTabs(): number[] {
    return [...this.recordingPaths.keys()];
  }
  deleteRecordingPath(tabId: number): boolean {
    this.recordingIds.delete(tabId);
    this.recordingBatches.delete(tabId);
    return this.recordingPaths.delete(tabId);
  }

  // Await every live sink's queued writes. Sink writes are async (see CaptureSink), so a graceful
  // shutdown must drain them or an abrupt exit loses the tail of a capture/recording/playbook draft.
  async drainSinks(): Promise<void> {
    const pending = [
      ...[...this.captureSinks.values()].map((s) => s.drain()),
      ...[...this.sessionSinks.values()].map((s) => s.drain()),
      ...(this.recordSink ? [this.recordSink.drain()] : []),
      ...[...this.closedSessionSinks.values()].map((s) => s.drain()),
      ...this.retiringSinks,
    ];
    const results = await Promise.allSettled(pending);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  // ---- sink lifecycle across an extension reconnect ----

  /** Socket dropped: keep every open sink for the grace period, then finalize whatever is left. */
  private holdSinksForReconnect(): void {
    if (this.sinkGraceTimer || (!this.captureSinks.size && !this.sessionSinks.size)) return;
    log(`[hub] holding ${this.captureSinks.size} capture / ${this.sessionSinks.size} session sink(s) open for ${Math.round(this.sinkReconnectGraceMs / 1000)}s awaiting reconnect`);
    this.sinkGraceTimer = setTimeout(() => {
      this.sinkGraceTimer = null;
      if (this.connected) return; // reconnected without a hello: keep them
      log("[hub] extension did not reconnect within the sink grace period; finalizing sinks");
      for (const tabId of [...this.captureSinks.keys()]) this.finalizeCaptureSink(tabId);
      for (const tabId of [...this.sessionSinks.keys()]) this.finalizeSessionSink(tabId);
    }, this.sinkReconnectGraceMs);
    this.sinkGraceTimer.unref?.();
  }

  /**
   * The extension (re)announced itself: re-adopt the held sinks. A hello that lists its live
   * recordings / captures (`recordings` / `captures`: tab ids) re-adopts exactly those and finalizes
   * the rest; one that doesn't (older extension) re-adopts them all, as they were before the drop.
   */
  private readoptSinks(hello: any): void {
    if (!this.sinkGraceTimer) return;
    clearTimeout(this.sinkGraceTimer);
    this.sinkGraceTimer = null;
    const ids = (v: unknown) => (Array.isArray(v) ? new Set(v.map(Number)) : null);
    const rec = ids(hello?.recordings);
    const cap = ids(hello?.captures);
    if (rec) for (const tabId of [...this.sessionSinks.keys()]) if (!rec.has(tabId)) this.finalizeSessionSink(tabId);
    if (cap) for (const tabId of [...this.captureSinks.keys()]) if (!cap.has(tabId)) this.finalizeCaptureSink(tabId);
    log(`[hub] re-adopted ${this.captureSinks.size} capture / ${this.sessionSinks.size} session sink(s) after reconnect`);
  }

  private finalizeCaptureSink(tabId: number): void {
    const sink = this.captureSinks.get(tabId);
    if (!sink) return;
    this.retireSink(sink);
    this.captureSinks.delete(tabId);
  }

  // Hand the sink to closedSessionSinks (as onCapture does on `done`) so a session_record_stop still
  // awaits its drain instead of reading a half-flushed events file, and wake a stop waiting on a
  // streamed `done` that will now never come.
  private finalizeSessionSink(tabId: number): void {
    const sink = this.sessionSinks.get(tabId);
    if (!sink) return;
    sink.close();
    this.sessionSinks.delete(tabId);
    this.closedSessionSinks.set(tabId, sink);
    const w = this.sessionDoneWaiters.get(tabId);
    if (w) {
      this.sessionDoneWaiters.delete(tabId);
      w();
    }
  }

  /** True while the socket is down and sinks are being held open for a reconnect. */
  get sinksHeld(): boolean {
    return this.sinkGraceTimer !== null;
  }

  // Route a streamed {type:"capture", stream?, tabId, entries, done} message to the right sink.
  private onCapture(msg: any): void {
    // Taps first, and unconditionally: watch mode registers no sink, so anything after the `if
    // (!sink) return` below would never reach it.
    this.emitTaps(msg);
    const tabId = msg.tabId;
    const recordingId = this.recordingIds.get(tabId);
    if (msg.stream === "session" && recordingId && msg.recordingId !== recordingId) return;
    const sinks = msg.stream === "session" ? this.sessionSinks : this.captureSinks;
    const sink = sinks.get(tabId);
    if (!sink) return; // no sink (already closed, or capture wasn't started for this stream)
    if (msg.stream === "session" && typeof msg.documentId === "string" && Number.isSafeInteger(msg.seq)) {
      const seen = this.recordingBatches.get(tabId)!;
      const key = `${msg.documentId}:${msg.seq}`;
      if (seen?.has(key)) return;
      seen?.add(key);
      if (seen && seen.size > 4096) seen.delete(seen.values().next().value!);
    }
    if (Array.isArray(msg.entries) && msg.entries.length) sink.append(msg.entries);
    if (msg.done) {
      sink.close();
      sinks.delete(tabId);
      if (msg.stream === "session") {
        // Retain the closed sink so a pending session_record_stop can await its drain(), and wake it.
        this.closedSessionSinks.set(tabId, sink);
        const w = this.sessionDoneWaiters.get(tabId);
        if (w) {
          this.sessionDoneWaiters.delete(tabId);
          w();
        }
      } else {
        this.retireSink(sink);
      }
    }
  }

  // Wait (bounded) for a tab's session recording to receive its streamed `done`, then drain the sink
  // so every queued event is on disk before session_record_stop reads the file. Handles all three
  // orderings: `done` already arrived, `done` arrives within the timeout, or it never comes (extension
  // died mid-stop) - in which case we close+drain whatever was buffered rather than block or lose it.
  async settleSessionSink(tabId: number, timeoutMs = 3000): Promise<void> {
    if (tabId == null) return;
    if (!this.sessionSinks.has(tabId)) {
      // `done` already processed: onCapture closed the sink and chained its tail writes. Await them.
      const closed = this.closedSessionSinks.get(tabId);
      this.closedSessionSinks.delete(tabId);
      if (closed) await closed.drain();
      return;
    }
    // Still open: wait for onCapture to see the `done`, bounded by the timeout.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.sessionDoneWaiters.delete(tabId);
        resolve();
      }, timeoutMs);
      this.sessionDoneWaiters.set(tabId, () => {
        clearTimeout(timer);
        resolve();
      });
    });
    // Close+drain whichever handle we have (the retained closed one, or a still-open sink on timeout).
    const sink = this.closedSessionSinks.get(tabId) ?? this.sessionSinks.get(tabId);
    this.closedSessionSinks.delete(tabId);
    this.sessionSinks.delete(tabId);
    if (sink) {
      sink.close(); // idempotent
      await sink.drain();
    }
  }

  // ---- record mode: append every hub.call to a JSONL draft (seed for a playbook) ----
  // The draft is a raw tool-call log; the agent distills it into a durable playbook (ephemeral
  // refs/requestIds must become role/text locators, and any secret-bearing params must be stripped).
  async startRecording(savePath: string): Promise<{ saved: string }> {
    if (this.recordSink) await this.stopRecording();
    this.recordSink = new CaptureSink(savePath); // opens (truncating) now; a bad path throws here
    this.observeSink(this.recordSink);
    return { saved: savePath };
  }
  async stopRecording(): Promise<{ saved: string; count: number } | null> {
    if (!this.recordSink) return null;
    const sink = this.recordSink;
    this.recordSink = null;
    sink.close();
    await sink.drain();
    return { saved: sink.path, count: sink.written };
  }
  get recording(): boolean {
    return this.recordSink !== null;
  }

  // async so pre-send failures (not-connected guard, socket.send throw) reject the returned Promise
  // instead of throwing synchronously - honoring the Promise<any> contract for every .then/.catch caller.
  async call(method: string, params: Record<string, unknown> = {}, timeoutMs = CALL_TIMEOUT_MS, signal = requestSignal()): Promise<any> {
    throwIfCancelled(signal);
    if (!(await this.waitConnected(this.reconnectGraceMs, signal))) {
      throw new Error(NOT_CONNECTED_MESSAGE);
    }
    throwIfCancelled(signal);
    const id = randomUUID();
    const socket = this.ws!;
    const task = currentTask();
    if (task && (task.current.mode || method === "browser_task") && !this.lastHello?.sharedBrowser) {
      throw Object.assign(new Error("Reload the updated extension to use background tasks."), { code: "TARGET_LOST" });
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      const cancel = (error: Error) => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        clearTimeout(timer);
        cleanup();
        // Tell the extension to stop working on it: its retry/poll loops check for cancellation, and
        // a reply it still produces is dropped instead of being sent or queued.
        if (socket.readyState === WebSocket.OPEN) {
          try {
            socket.send(JSON.stringify({ type: "cancel", id }));
          } catch {
            /* socket going away - nothing to cancel on */
          }
        }
        reject(error);
      };
      const onAbort = () => cancel(cancellationError());
      const timer = setTimeout(() => cancel(new Error(explainTimeout(method, timeoutMs))), timeoutMs);
      const receive = (result: any, binding?: Partial<import("./request-context.js").BrowserTarget>) => {
        if (task && binding) {
          task.current.mode = binding.mode;
          task.current.tabId = binding.tabId;
          task.current.instance = binding.instance;
          if (method === "tab_new" || method === "browser_task" || task.target.tabId == null) {
            Object.assign(task.target, task.current);
          }
        }
        resolve(result);
      };
      this.pending.set(id, { resolve: receive, reject, timer, socket, cleanup });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) { onAbort(); return; }
      try {
        socket.send(JSON.stringify({ id, method, params,
          task: task ? { ...task.current, batch: task.batch, tool: task.tool } : undefined }));
        this.recordSink?.append([{ ts: Date.now(), method, params }]);
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        cleanup();
        reject(e);
      }
    });
  }

  /** Resolve true once the extension socket is OPEN, waiting up to `ms` for a reconnect. */
  private waitConnected(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (this.connected) return Promise.resolve(true);
    if (ms <= 0) return Promise.resolve(false);
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); off(); signal?.removeEventListener("abort", onAbort); };
      const onAbort = () => { cleanup(); reject(cancellationError()); };
      const off = this.onConnectionChange((c) => {
        if (!c || !this.connected) return;
        cleanup();
        resolve(true);
      });
      const timer = setTimeout(() => {
        cleanup();
        resolve(this.connected);
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }
}
