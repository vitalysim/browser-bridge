// Tests for ExtensionHub (server/src/hub.ts) over a real local WebSocket: reconnect grace, cancel-on-
// timeout, and quiet dropping of late replies. The "extension" is a plain ws client with the
// chrome-extension:// origin the hub requires.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { connect } from "net";
import { WebSocket } from "ws";
import { ExtensionHub } from "../src/hub.js";
import { withRequestSignal } from "../src/request-context.js";

const TOKEN = "test-token";

async function startHub(graceMs: number): Promise<{ hub: ExtensionHub; server: Server; url: string }> {
  const server = createServer();
  const hub = new ExtensionHub(server, TOKEN, "0.0.0", { reconnectGraceMs: graceMs });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  return { hub, server, url: `ws://127.0.0.1:${port}/ws?token=${TOKEN}` };
}

// `onMessage` is attached BEFORE the socket opens: the hub sends a waiting call the instant the
// connection lands, which can beat a listener added after `open` resolves.
function connectExt(url: string, onMessage?: (msg: any, ws: WebSocket) => void): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { origin: "chrome-extension://test" });
    if (onMessage) ws.on("message", (d) => onMessage(JSON.parse(d.toString()), ws));
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

async function stop(server: Server, ...sockets: WebSocket[]) {
  for (const s of sockets) s.terminate();
  server.closeAllConnections?.();
  await new Promise<void>((r) => server.close(() => r()));
}

test("call fails with NO_EXTENSION after the grace when nothing connects", async () => {
  const { hub, server } = await startHub(100);
  const t0 = Date.now();
  await assert.rejects(hub.call("tabs_list"), /not connected/);
  assert.ok(Date.now() - t0 >= 90, "waited for the reconnect grace");
  await stop(server);
});

test("malformed unauthenticated upgrade targets cannot crash or replace the hub", async () => {
  const { hub, server, url } = await startHub(0);
  const ext = await connectExt(url, (m, ws) => { if (m.method) ws.send(JSON.stringify({ id: m.id, ok: true, result: "alive" })); });
  try {
    for (const target of ["//[", "//other/ws", "http://[", "/%", "/wrong"]) {
      await new Promise<void>((resolve, reject) => {
        const socket = connect((server.address() as AddressInfo).port, "127.0.0.1", () => {
          socket.write(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nOrigin: https://untrusted.test\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
        });
        socket.setTimeout(2000, () => { socket.destroy(); reject(new Error("bad socket was not closed")); });
        socket.on("error", reject);
        socket.once("close", () => resolve());
      });
      assert.equal(hub.connected, true);
      assert.equal(await hub.call("tabs_list"), "alive");
    }
  } finally { await stop(server, ext); }
});

test("request abort cancels only its hub call and drops late replies", async () => {
  const { hub, server, url } = await startHub(0);
  let slowId = "";
  let entered!: () => void, cancelled!: () => void;
  const started = new Promise<void>((r) => { entered = r; });
  const sawCancel = new Promise<void>((r) => { cancelled = r; });
  const ext = await connectExt(url, (msg, ws) => {
    if (msg.method === "slow") { slowId = msg.id; entered(); }
    else if (msg.method) ws.send(JSON.stringify({ id: msg.id, ok: true, result: "unaffected" }));
    if (msg.type === "cancel") { assert.equal(msg.id, slowId); cancelled(); }
  });
  const abort = new AbortController();
  try {
    const call = withRequestSignal(abort.signal, () => hub.call("slow", {}, 5000));
    const rejected = assert.rejects(call, (e: any) => e.code === "CANCELLED");
    await started;
    const other = hub.call("fast");
    abort.abort();
    await rejected;
    await sawCancel;
    assert.equal(await other, "unaffected");
    ext.send(JSON.stringify({ id: slowId, ok: true, result: "late" }));
    assert.equal(await hub.call("again"), "unaffected");
    assert.equal((hub as any).pending.size, 0);
  } finally { await stop(server, ext); }
});

test("abort during reconnect grace rejects promptly and removes its listener", async () => {
  const { hub, server } = await startHub(10000);
  const abort = new AbortController();
  try {
    const call = hub.call("tabs_list", {}, 30000, abort.signal);
    abort.abort();
    await assert.rejects(call, (e: any) => e.code === "CANCELLED");
    assert.equal((hub as any).connWatchers.size, 0);
  } finally { await stop(server); }
});

test("call waits for an extension that reconnects within the grace", async () => {
  const { hub, server, url } = await startHub(2_000);
  const p = hub.call("tabs_list", {}, 2_000);
  await new Promise((r) => setTimeout(r, 150));
  const ext = await connectExt(url, (msg, ws) => {
    if (msg.method) ws.send(JSON.stringify({ id: msg.id, ok: true, result: ["tab"] }));
  });
  try {
    assert.deepEqual(await p, ["tab"]);
  } finally {
    await stop(server, ext);
  }
});

test("a timed-out call sends {type:'cancel', id} and drops the late reply quietly", async () => {
  const { hub, server, url } = await startHub(0);
  const ext = await connectExt(url);
  const seen: any[] = [];
  let callId = "";
  const cancelled = new Promise<void>((resolve) => {
    ext.on("message", (d) => {
      const msg = JSON.parse(d.toString());
      seen.push(msg);
      if (msg.method) callId = msg.id;
      if (msg.type === "cancel") resolve();
    });
  });
  await assert.rejects(hub.call("slow", {}, 80), /timed out after 80ms/);
  await cancelled;
  const cancel = seen.find((m) => m.type === "cancel");
  assert.equal(cancel.id, callId, "cancel names the timed-out call");
  // A late reply for the cancelled id must not throw or disturb the next call.
  ext.send(JSON.stringify({ id: callId, ok: true, result: "late" }));
  ext.removeAllListeners("message");
  ext.on("message", (d) => {
    const msg = JSON.parse(d.toString());
    if (msg.method) ext.send(JSON.stringify({ id: msg.id, ok: true, result: "fresh" }));
  });
  assert.equal(await hub.call("next", {}, 1_000), "fresh");
  await stop(server, ext);
});

test("an in-flight call is rejected (not hung) when the extension disconnects", async () => {
  const { hub, server, url } = await startHub(0);
  const ext = await connectExt(url);
  const p = hub.call("never", {}, 5_000);
  await new Promise((r) => setTimeout(r, 50));
  ext.close();
  await assert.rejects(p, /disconnected before responding/);
  await stop(server, ext);
});
