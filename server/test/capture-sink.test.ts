import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { close, fsync, mkdtempSync, readFileSync, rmSync, symlinkSync, write } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { CaptureSink, type SinkIO } from "../src/capture-sink.js";
import { ExtensionHub } from "../src/hub.js";
import { registerTools } from "../src/tools.js";
import { WatchSession, defaultWatchOpts, watchRegistry } from "../src/watch.js";

const io: SinkIO = {
  write: (fd, data, offset, length, cb) => write(fd, data, offset, length, null, cb),
  sync: fsync,
  close,
};
const diskFull = Object.assign(new Error("disk full"), { code: "ENOSPC" });
const temp = () => mkdtempSync(join(tmpdir(), "bb-sink-regression-"));

for (const failure of ["write", "sync", "zero-write"] as const) {
  test(`CaptureSink reports ${failure} failure and never counts an unpersisted batch`, async () => {
    const dir = temp(), path = join(dir, "capture.jsonl");
    const disk: SinkIO = { ...io };
    if (failure === "write") disk.write = (_fd, _data, _offset, _length, cb) => cb(diskFull, 0);
    if (failure === "sync") disk.sync = (_fd, cb) => cb(diskFull);
    if (failure === "zero-write") disk.write = (_fd, _data, _offset, _length, cb) => cb(null, 0);
    const sink = new CaptureSink(path, disk);
    const hub = new ExtensionHub(createServer(), "test");
    hub.registerSessionSink(1, sink);
    try {
      sink.append([{ secret: "must be durable" }]);
      await assert.rejects(sink.drain(), (e: any) => e.code === "CAPTURE_IO_ERROR");
      assert.equal(sink.written, 0);
      assert.equal(sink.queued, 1);
      assert.match(sink.error!, /disk full|no progress/);
      assert.match(hub.sessionSinkList()[0].error!, /persistence failed/);
      assert.equal(hub.persistenceErrors.length, 1);
      sink.append([{ later: "not accepted" }]);
      assert.equal(sink.queued, 1);
      await assert.rejects(hub.settleSessionSink(1, 1), /persistence failed/);
      const replacement = new CaptureSink(path);
      replacement.close(); await replacement.drain();
    } finally { sink.close(); await sink.drain().catch(() => {}); rmSync(dir, { recursive: true, force: true }); }
  });
}

test("short writes retry the remaining UTF-8 bytes without corrupting JSONL", async () => {
  const dir = temp(), path = join(dir, "short.jsonl");
  let writes = 0;
  const sink = new CaptureSink(path, { ...io, write(fd, data, offset, length, cb) {
    writes++;
    io.write(fd, data, offset, Math.min(3, length), cb);
  } });
  try {
    const rows = [{ text: "שלום 🌍" }, { text: "second" }];
    sink.append(rows);
    assert.equal(sink.written, 0);
    sink.close(); await sink.drain();
    assert.ok(writes > 2);
    assert.equal(sink.written, 2);
    assert.deepEqual(readFileSync(path, "utf8").trim().split("\n").map((s) => JSON.parse(s)), rows);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("output ownership covers aliases and remains reserved until close drains", async () => {
  const dir = temp(), path = join(dir, "capture.jsonl");
  const sink = new CaptureSink(path);
  try {
    sink.append([{ retained: true }]);
    symlinkSync(path, join(dir, "alias.jsonl"));
    for (const alias of [path, relative(process.cwd(), path), join(dir, "alias.jsonl")]) {
      assert.throws(() => new CaptureSink(alias), /already writing/);
    }
    sink.close();
    assert.throws(() => new CaptureSink(path), /already writing/);
    await sink.drain();
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { retained: true });
    const next = new CaptureSink(path); next.close(); await next.drain();
  } finally { sink.close(); await sink.drain(); rmSync(dir, { recursive: true, force: true }); }
});

test("simultaneous MCP capture starts reserve the shared path before awaiting extension setup", async () => {
  const dir = temp(), path = join(dir, "capture.jsonl");
  const hub = new ExtensionHub(createServer(), "test");
  const tools = new Map<string, (args: any) => Promise<any>>();
  registerTools({ registerTool(name: string, _cfg: any, cb: any) { tools.set(name, cb); } } as any, hub);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  (hub as any).call = async (_method: string, args: any) => { await gate; return { tabId: args.tabId, capturing: true }; };
  try {
    const first = tools.get("net_capture_start")!({ tabId: 1, persist: true, savePath: path });
    const second = await tools.get("net_capture_start")!({ tabId: 2, persist: true, savePath: relative(process.cwd(), path) });
    assert.equal(second.isError, true);
    assert.match(second.content[0].text, /already writing/);
    release(); assert.equal((await first).isError, undefined);
    (hub as any).onCapture({ tabId: 1, entries: [{ tab: 1 }] });
    await hub.closeCaptureSink(1);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { tab: 1 });
  } finally { release(); await hub.drainSinks(); rmSync(dir, { recursive: true, force: true }); }
});

test("failed setup releases its output reservation and watch health exposes digest failures", async () => {
  const dir = temp(), path = join(dir, "capture.jsonl");
  const hub = new ExtensionHub(createServer(), "test");
  const tools = new Map<string, (args: any) => Promise<any>>();
  registerTools({ registerTool(name: string, _cfg: any, cb: any) { tools.set(name, cb); } } as any, hub);
  (hub as any).call = async () => { throw new Error("setup failed"); };
  try {
    const failed = await tools.get("net_capture_start")!({ tabId: 1, persist: true, savePath: path });
    assert.equal(failed.isError, true);
    const sink = new CaptureSink(path, { ...io, sync: (_fd, cb) => cb(diskFull) });
    const session = new WatchSession("w", 1, defaultWatchOpts(), Date.now());
    session.setSink(sink);
    sink.append([{ kind: "watch-header" }]);
    await assert.rejects(sink.drain(), /persistence failed/);
    assert.match(session.health(true, Date.now()).warnings.join(" "), /disk full/);
    session.stop(Date.now());
    await assert.rejects(session.drainSink(), /persistence failed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("watch_stop cleans every sink and removes the watch before reporting a network disk failure", async () => {
  const dir = temp(), netPath = join(dir, "net.jsonl"), digestPath = join(dir, "digest.jsonl");
  const hub = new ExtensionHub(createServer(), "test");
  const tools = new Map<string, (args: any) => Promise<any>>();
  registerTools({ registerTool(name: string, _cfg: any, cb: any) { tools.set(name, cb); } } as any, hub);
  (hub as any).call = async () => ({ stopped: true });
  const session = watchRegistry.create("disk-error-watch", 1, defaultWatchOpts(), Date.now());
  const digest = new CaptureSink(digestPath);
  session.setSink(digest);
  const net = new CaptureSink(netPath, { ...io, sync: (_fd, cb) => cb(diskFull) });
  session.netSinks.set(1, Promise.resolve(net));
  hub.registerCaptureSink(1, net);
  try {
    net.append([{ kind: "net" }]);
    await assert.rejects(net.drain(), /persistence failed/);
    const result = await tools.get("watch_stop")!({ watchId: session.watchId });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /CAPTURE_IO_ERROR/);
    assert.equal(watchRegistry.get(session.watchId), undefined);
    assert.equal(CaptureSink.pathInUse(digestPath), false);
    assert.equal(CaptureSink.pathInUse(netPath), false);
  } finally { watchRegistry.remove(session.watchId); digest.close(); await digest.drain(); rmSync(dir, { recursive: true, force: true }); }
});

for (const fail of [false, true]) {
  test(`watch_stop waits for network done before detach reply (late ${fail ? "failure" : "success"})`, async () => {
    const dir = temp(), path = join(dir, "net.jsonl");
    const hub = new ExtensionHub(createServer(), "test");
    const tools = new Map<string, (args: any) => Promise<any>>();
    registerTools({ registerTool(name: string, _cfg: any, cb: any) { tools.set(name, cb); } } as any, hub);
    let release!: () => void;
    const delay = new Promise<void>(resolve => { release = resolve; });
    const sink = new CaptureSink(path, { ...io, sync(fd, cb) {
      void delay.then(() => fail ? cb(diskFull) : io.sync(fd, cb));
    } });
    const session = watchRegistry.create("late-network", 1, defaultWatchOpts(), Date.now());
    session.netSinks.set(1, Promise.resolve(sink));
    hub.registerCaptureSink(1, sink);
    (hub as any).call = async (method: string) => {
      if (method === "debugger_detach") (hub as any).onCapture({ tabId: 1, entries: [{ kind: "net" }], done: true });
      return {};
    };
    try {
      let finished = false;
      const stop = tools.get("watch_stop")!({ watchId: session.watchId }).then(r => { finished = true; return r; });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(hub.activeCaptureSink(1), undefined);
      assert.equal(finished, false);
      release();
      const r = await stop;
      assert.equal(!!r.isError, fail);
      if (fail) assert.match(r.content[0].text, /CAPTURE_IO_ERROR/);
      else assert.equal(sink.written, 1);
      assert.equal(CaptureSink.pathInUse(path), false);
    } finally {
      release();
      watchRegistry.remove(session.watchId);
      await hub.drainSinks();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
