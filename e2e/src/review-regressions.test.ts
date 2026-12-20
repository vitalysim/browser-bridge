// Regressions found by the project review: exercise the real MCP boundary and the produced images
// and files, rather than merely checking that a tool name appears in this suite.
import { before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Harness } from "./harness.js";
import { scenario as defineScenario, printSummary, type Ctx } from "./scenario.js";

let h: Harness, outDir: string;
const scenario = (name: string, fn: (c: Ctx) => Promise<void>) => defineScenario(() => h, `review:${name}`, fn);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  h = new Harness({ logName: "server-review-regressions.log" });
  try { await h.setup(); } catch (error) { await h.teardown(); throw error; }
  outDir = join(h.tmpRoot, "out"); mkdirSync(outDir);
}, { timeout: 90000 });
after(async () => { printSummary(); await h?.teardown(); }, { timeout: 60000 });

scenario("page-websocket-cannot-crash-the-bridge", async (c) => {
  const tabId = await c.open("basic.html");
  const page = h.context!.pages().find((p) => p.url() === h.fixtureUrl("basic.html"))!;
  await page.evaluate(async (port) => {
    for (const path of ["//[", "//other/ws", "/wrong"]) {
      await new Promise<void>((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
        socket.onerror = () => resolve(); socket.onclose = () => resolve();
        setTimeout(() => { socket.close(); resolve(); }, 1500);
      });
    }
  }, h.bridgePort);
  c.expect((await h.health()).extensionConnected === true, "malformed socket killed the bridge or replaced the extension");
  c.expect(!(await c.call("snapshot", { tabId })).isError, "browser tools stopped working");
});

scenario("cancelled-batch-never-runs-its-later-click", async (c) => {
  const tabId = await c.open("basic.html");
  await c.evalJs(tabId, `window.__batchStarted=false; window.__clicks=0;
    document.body.innerHTML='<button id="review" onclick="window.__clicks++">Review</button>'; true`);
  const abort = new AbortController();
  const pending = h.call("browser_batch", { actions: [
    { name: "eval_js", input: { tabId, code: "window.__batchStarted=true" } },
    { name: "wait_for", input: { tabId, timeoutMs: 1500 }, continueOnError: true },
    { name: "click", input: { tabId, selector: "#review" } },
  ] }, { signal: abort.signal });
  const rejected = assert.rejects(pending, /abort|cancel/i);
  for (let i = 0; i < 30; i++) {
    if (await c.evalJs(tabId, "window.__batchStarted")) break;
    await sleep(25);
  }
  c.expect(await c.evalJs(tabId, "window.__batchStarted"), "batch never started before cancellation");
  abort.abort(); await rejected;
  await sleep(1800);
  c.expect(await c.evalJs(tabId, "window.__clicks") === 0, "a cancelled batch clicked the page");
});

scenario("cancelled-auto-wait-cannot-click-a-later-target", async (c) => {
  const tabId = await c.open("basic.html");
  await c.evalJs(tabId, `window.__clicks=0; document.body.innerHTML='';
    setTimeout(()=>{document.body.innerHTML='<button id="later" onclick="window.__clicks++">Later</button>';},800); true`);
  const abort = new AbortController();
  const pending = h.call("click", { tabId, selector: "#later", timeoutMs: 5000 }, { signal: abort.signal });
  const rejected = assert.rejects(pending, /abort|cancel/i);
  await sleep(200); abort.abort(); await rejected;
  await sleep(1200);
  c.expect(await c.evalJs(tabId, "window.__clicks") === 0, "auto-wait dispatched a late click after cancellation");
});

scenario("screenshot-coordinates-match-output-scale-and-clip-origin", async (c) => {
  const tabId = await c.open("basic.html");
  try {
    for (const devicePixelRatio of [1, 2]) {
      const emulated = await c.call("emulate_device", { tabId, width: 800, height: 600, deviceScaleFactor: devicePixelRatio });
      c.expect(!emulated.isError, "device emulation failed");
      await c.evalJs(tabId, `window.__clicks=0; document.body.style.cssText='margin:0;height:2000px';
        document.body.innerHTML='<button id="target" style="position:absolute;left:120px;top:350px;width:100px;height:60px" onclick="window.__clicks++">Target</button>'; window.scrollTo(0,200); true`);
      const box = await c.evalJs(tabId, "(()=>{const r=document.querySelector('#target').getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,sx:scrollX,sy:scrollY};})()");
      for (const scale of [1, 2]) {
        for (const mode of ["viewport", "element", "fullPage"] as const) {
          const path = join(outDir, `shot-${devicePixelRatio}-${scale}-${mode}.png`);
          const shot = await c.call("screenshot", { tabId, scale, savePath: path,
            ...(mode === "element" ? { selector: "#target" } : {}), ...(mode === "fullPage" ? { fullPage: true } : {}) });
          const meta = shot.json;
          c.expect(!shot.isError, `screenshot failed: ${shot.text}`);
          if (!meta?.capture || !existsSync(path)) continue;
          const png = readFileSync(path);
          c.expect(png.readUInt32BE(16) === Math.round(meta.capture.width * meta.dpr), "PNG width disagrees with coordinate scale");
          c.expect(png.readUInt32BE(20) === Math.round(meta.capture.height * meta.dpr), "PNG height disagrees with coordinate scale");
          c.expect(meta.dpr === scale && meta.devicePixelRatio === devicePixelRatio, `scale/display DPR confused: ${shot.text}`);
          // Compute the target's image location independently of the returned metadata. Then use
          // that metadata to map back to input; an incorrect scale OR origin must miss the button.
          const imageX = (mode === "element" ? box.w / 2 : box.x + box.w / 2 + (mode === "fullPage" ? box.sx : 0)) * scale;
          const imageY = (mode === "element" ? box.h / 2 : box.y + box.h / 2 + (mode === "fullPage" ? box.sy : 0)) * scale;
          await c.call("input", { tabId, action: "left_click", x: imageX / meta.dpr + meta.viewportOffset.x, y: imageY / meta.dpr + meta.viewportOffset.y });
        }
      }
      c.expect(await c.evalJs(tabId, "window.__clicks") === 6, "screenshot-derived clicks missed the target");
    }
  } finally { await c.call("emulate_reset", { tabId }); }
});

scenario("cancelled-trusted-typing-stops-sending-keystrokes", async (c) => {
  const tabId = await c.open("basic.html");
  await c.evalJs(tabId, "document.body.innerHTML='<input id=typing>';true");
  const abort = new AbortController();
  const pending = h.call("type", { tabId, selector: "#typing", trusted: true, text: "x".repeat(500) }, { signal: abort.signal });
  const rejected = assert.rejects(pending, /abort|cancel/i);
  let started = false;
  for (let i = 0; i < 60; i++) {
    if (await c.evalJs(tabId, "document.querySelector('#typing').value.length >= 3")) { started = true; break; }
    await sleep(25);
  }
  abort.abort(); await rejected;
  c.expect(started, "trusted typing did not begin before cancellation");
  await sleep(200);
  const stoppedLength = await c.evalJs(tabId, "document.querySelector('#typing').value.length");
  await sleep(350);
  c.expect(stoppedLength > 0 && stoppedLength < 500, "typing was not interrupted");
  c.expect(await c.evalJs(tabId, "document.querySelector('#typing').value.length") === stoppedLength, "more text arrived after cancellation settled");
});

scenario("batch-delivers-decodable-screenshot-images-and-metadata", async (c) => {
  const tabId = await c.open("basic.html");
  const out = await c.call("browser_batch", { actions: [
    { name: "screenshot", input: { tabId } }, { name: "screenshot", input: { tabId, scale: 2 } },
  ] });
  const images = out.content.filter((block) => block.type === "image");
  c.expect(images.length === 2, `batch returned ${images.length} images`);
  c.expect(JSON.stringify(out.json?.results.map((step: any) => step.imageIndexes)) === "[[0],[1]]", "step/image mapping lost");
  for (const image of images) {
    const png = Buffer.from(image.data, "base64");
    c.expect(image.mimeType === "image/png" && png.readUInt32BE(16) > 0, "image is not a valid PNG");
    const page = h.context!.pages().find((p) => p.url() === h.fixtureUrl("basic.html"))!;
    const decoded = await page.evaluate(async (data) => {
      const image = new Image(); image.src = `data:image/png;base64,${data}`; await image.decode(); return image.naturalWidth;
    }, image.data);
    c.expect(decoded === png.readUInt32BE(16), "browser could not decode returned image");
  }
  c.expect(out.json?.results.every((step: any) => /dpr/.test(step.result)), "image metadata lost");
});

scenario("concurrent-captures-cannot-truncate-the-same-file", async (c) => {
  const tabs = [await c.open("basic.html"), await c.open("basic2.html")];
  const path = join(outDir, "shared.jsonl");
  try {
    const results = await Promise.all(tabs.map((tabId, i) => c.call("net_capture_start", {
      tabId, persist: true, savePath: i ? join(outDir, "..", "out", "shared.jsonl") : path,
    })));
    c.expect(results.filter((r) => r.isError).length === 1, "both capture starts acquired the same output file");
    const winner = results.findIndex((r) => !r.isError);
    if (winner < 0) throw new Error("neither capture started");
    await c.evalJs(tabs[winner], `fetch(${JSON.stringify(h.fixtureUrl("basic.html"))}).then(r=>r.text()).then(()=>true)`);
    for (let i = 0; i < 50 && !readFileSync(path, "utf8").trim(); i++) await sleep(50);
    await c.call("debugger_detach", { tabId: tabs[winner] });
    const lines = readFileSync(path, "utf8").trim().split("\n");
    c.expect(lines.length > 0 && lines.every((line) => JSON.parse(line).kind === "net"), "capture is empty or corrupted JSONL");
  } finally { for (const tabId of tabs) await c.call("debugger_detach", { tabId }).catch(() => {}); }
});

scenario("failed-watch-rolls-back-and-active-digest-rejects-screenshots", async (c) => {
  const tabId = await c.open("basic.html");
  const digestPath = join(outDir, "watch.jsonl");
  const failed = await c.call("watch_start", { tabId, digestPath: outDir });
  assert.equal(failed.isError, true);
  const status = await c.call("watch_status");
  assert.ok(!status.json.watches.some((w: any) => w.tabs.includes(tabId)));
  const start = await c.call("watch_start", { tabId, digestPath });
  assert.equal(start.json?.digestPath, digestPath);
  assert.ok(!start.json.resumed);
  try {
    const before = readFileSync(digestPath);
    const shot = await c.call("screenshot", { tabId, savePath: digestPath });
    assert.equal(shot.isError, true);
    assert.match(shot.text, /already writing/);
    assert.deepEqual(readFileSync(digestPath).subarray(0, before.length), before);
  } finally {
    const stop = await c.call("watch_stop", { watchId: start.json.watchId });
    assert.ok(!stop.isError, stop.text);
  }
  assert.equal(JSON.parse(readFileSync(digestPath, "utf8").split("\n")[0]).kind, "watch-header");
});
