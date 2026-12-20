import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { ExtensionHub } from "../src/hub.js";
import { registerTools } from "../src/tools.js";
import { CaptureSink } from "../src/capture-sink.js";
import { pruneOld } from "../src/retention.js";
import { WatchRegistry, defaultWatchOpts, watchRegistry } from "../src/watch.js";
import { fakeBridge } from "./helpers/fake-server.js";

const temp = () => mkdtempSync(join(tmpdir(), "bb-watch-"));

test("network setup failure releases the digest, stops only the new group and allows retry", async () => {
  const dir = temp(), digestPath = join(dir, "digest.jsonl");
  const watchId = "setup";
  const b = fakeBridge({
    watch_start: () => ({ watchId, tabId: 7 }),
    net_capture_start: () => { throw new Error("attach failed"); },
    watch_stop: () => ({ stopped: [watchId] }),
  });
  try {
    const result = await b.invoke("watch_start", { tabId: 7, digestPath, network: true });
    assert.match(result.content[0].text, /attach failed/);
    assert.deepEqual(b.calls.at(-1), { method: "watch_stop", params: { watchId, tabIds: [7] } });
    assert.equal(watchRegistry.forTab(7), undefined);
    assert.equal(watchRegistry.startPending, false);
    assert.equal(CaptureSink.pathInUse(digestPath), false);
    assert.equal(CaptureSink.pathInUse(join(dir, "digest.net.7.jsonl")), false);
    const retry = await b.invoke("watch_start", { tabId: 7, digestPath });
    assert.equal(JSON.parse(retry.content[0].text).digestPath, digestPath);
  } finally {
    await b.invoke("watch_stop", { watchId });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed adoption never disarms an existing browser group", async () => {
  const dir = temp();
  const b = fakeBridge({ watch_start: () => ({ tabId: 9, watchId: "existing", resumed: true }) });
  try {
    const r = await b.invoke("watch_start", { digestPath: dir });
    assert.equal(r.isError, true);
    assert.deepEqual(b.calls.map(c => c.method), ["watch_start"]);
    assert.equal(watchRegistry.forTab(9), undefined);
    assert.equal(CaptureSink.pathInUse(dir), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("watch_read pages escaped JSON without skipped actions in live and file mode", async () => {
  const dir = temp(), file = join(dir, "watch.jsonl"), watchId = "paging";
  const b = fakeBridge({ watch_start: () => ({ tabId: 1, watchId }), watch_stop: () => ({}) });
  try {
    const start = await b.invoke("watch_start", { digestPath: file, console: "calls" });
    const { cursor } = JSON.parse(start.content[0].text);
    const session = watchRegistry.get(watchId)!;
    const now = Date.now();
    session.ingest({ tabId: 1 }, Array.from({ length: 60 }, (_, i) => ({
      t: now - 2000 + i, k: "console" as const, level: "error" as const, text: '"'.repeat(496) + i,
    })), now);
    session.pump(now, true);
    await session.drainSink();
    for (const source of [{ watchId }, { file }]) {
      const read = async (since: string) => {
        const r = await b.invoke("watch_read", { ...source, since, format: "json" });
        assert.ok(r.content[0].text.length <= 60000);
        return JSON.parse(r.content[0].text);
      };
      const first = await read(cursor);
      assert.equal(first.more, true);
      assert.ok(first.actions.length > 0 && first.actions.length < 60);
      assert.equal(first.remaining, 60 - first.actions.length);
      const next = await read(first.nextCursor);
      assert.equal(next.more, false);
      assert.deepEqual([...first.actions, ...next.actions].map(a => a.seq), Array.from({ length: 60 }, (_, i) => i + 1));
    }
  } finally {
    await b.invoke("watch_stop", { watchId });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shutdown flushes a typing burst and awaits every digest even if a peer fails", async () => {
  const registry = new WatchRegistry(), now = Date.now();
  const session = registry.create("slow", 1, defaultWatchOpts(), now);
  const peer = registry.create("failed", 2, defaultWatchOpts(), now);
  const calls: string[] = [];
  let release!: () => void;
  const delay = new Promise<void>(resolve => { release = resolve; });
  session.setSink({ path: "slow", append(rows) { calls.push(...rows.map(r => r.kind)); },
    close() { calls.push("close"); }, async drain() { await delay; calls.push("drain"); } });
  peer.setSink({ path: "failed", append() {}, close() {}, async drain() { throw new Error("disk full"); } });
  session.ingest({ tabId: 1 }, [{ k: "input", t: now, el: { tag: "input", selector: "#field" }, value: "pending" }], now);
  const done = assert.rejects(registry.shutdown(now), /disk full/).then(() => calls.push("done"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["input", "close"]);
  release();
  await done;
  assert.deepEqual(calls, ["input", "close", "drain", "done"]);
});

test("retention skips idle active files and parent directories until close", async () => {
  const dir = temp(), sub = join(dir, "watch"), nested = join(sub, "nested");
  mkdirSync(nested, { recursive: true });
  const sinks = [new CaptureSink(join(sub, "idle")), new CaptureSink(join(nested, "idle"))];
  try {
    for (const path of [...sinks.map(s => s.path), nested]) utimesSync(path, 1, 1);
    assert.deepEqual((await pruneOld(dir, 1)).removed, []);
    for (const s of sinks) {
      assert.ok(existsSync(s.path));
      s.close();
      await s.drain();
    }
    assert.equal((await pruneOld(dir, 1)).removed.length, 2);
  } finally {
    for (const s of sinks) { s.close(); await s.drain(); }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one-shot output tools cannot overwrite a live sink through an alias", async () => {
  const dir = temp(), path = join(dir, "digest"), alias = join(dir, "alias");
  const sink = new CaptureSink(path);
  const b = fakeBridge({ screenshot: () => ({ base64: "UE5H" }), save_page: () => ({ mhtml: "page" }) });
  try {
    sink.append([{ id: 1 }]);
    await sink.drain();
    symlinkSync(path, alias);
    for (const tool of ["screenshot", "save_page", "playbook_save"]) {
      const r = await b.invoke(tool, { savePath: alias, markdown: "text" });
      assert.match(r.content[0].text, /already writing/);
    }
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { id: 1 });
  } finally { sink.close(); await sink.drain(); rmSync(dir, { recursive: true, force: true }); }
});

test("cancelling during network startup unwinds the browser watch, attachment and files", async () => {
  const dir = temp(), digestPath = join(dir, "cancel.jsonl"), watchId = "cancel";
  const abort = new AbortController();
  const hub = new ExtensionHub(createServer(), "test");
  const calls: string[] = [];
  const tools = new Map<string, (args: any, extra: any) => Promise<any>>();
  registerTools({ registerTool(name: string, _cfg: any, cb: any) { tools.set(name, cb); } } as any, hub);
  hub.call = async (method: string) => {
    calls.push(method);
    if (method === "net_capture_start") abort.abort();
    return { watchId, tabId: 3 };
  };
  const result = await tools.get("watch_start")!({ tabId: 3, digestPath, network: true }, { signal: abort.signal });
  try {
    assert.match(result.content[0].text, /CANCELLED/);
    assert.deepEqual(calls, ["watch_start", "net_capture_start", "watch_stop", "debugger_detach"]);
    assert.equal(watchRegistry.get(watchId), undefined);
    assert.equal(CaptureSink.pathInUse(dir), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
