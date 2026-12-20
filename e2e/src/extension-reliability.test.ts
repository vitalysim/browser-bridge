import { test } from "node:test";
import assert from "node:assert/strict";
import { Harness } from "./harness.js";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function setup(h: Harness) {
  await h.setup();
  const call = async (name: string, args: object = {}) => {
    const result = await h.call(name, args);
    assert.ok(!result.isError, result.text.slice(0, 300));
    return result.json;
  };
  const context = h.context!;
  const worker = context.serviceWorkers().find(w => w.url().startsWith("chrome-extension://"))!;
  const popup = async () => {
    const page = await context.newPage();
    await page.goto(new URL("options.html", worker.url()).href);
    await page.locator("#explain").filter({ hasText: /./ }).waitFor({ timeout: 5000 });
    return page;
  };
  return { context, worker, popup, call, url: h.fixtureUrl("core-form.html") };
}

test("a worker restart preserves targets and pauses, and global resume respects individual takeovers", { timeout: 50000 }, async () => {
  const h = new Harness({ logName: "worker-restart.log" });
  try {
    const { context, worker, popup, call, url } = await setup(h);
    const { tabId } = await call("tab_new", { url });
    const page = context.pages().find(p => p.url() === url)!;
    await call("browser_task", { action: "bind", tabId });
    await page.click("#name");
    await page.keyboard.type("human draft");
    const panel = await popup();
    await panel.getByRole("button", { name: "Resume tab " + tabId }).waitFor({ timeout: 5000 });
    await panel.locator("#pause").click();
    await panel.getByRole("button", { name: "Resume agent" }).waitFor({ timeout: 5000 });
    await panel.close();
    const cdp = await context.newCDPSession(page);
    await worker.evaluate(() => { (globalThis as any).__beforeStop = true; });
    await cdp.send("ServiceWorker.enable");
    await cdp.send("ServiceWorker.stopAllWorkers");
    await sleep(350);
    const restored = await popup();
    const live = context.serviceWorkers().find(w => w.url() === worker.url())!;
    assert.equal(await live.evaluate(() => (globalThis as any).__beforeStop), undefined);
    await restored.getByRole("button", { name: "Resume agent" }).waitFor({ timeout: 5000 });
    const status = await call("browser_task", { action: "status" });
    assert.equal(status.tabId, tabId);
    assert.equal(status.paused, true);
    await restored.locator("#pause").click();
    const resume = restored.getByRole("button", { name: "Resume tab " + tabId });
    await resume.waitFor({ timeout: 5000 });
    assert.match((await h.call("fill", { selector: "#name", value: "wrong" })).text, /HUMAN_TAKEOVER/);
    assert.equal(await page.inputValue("#name"), "human draft");
    await resume.click();
    await resume.waitFor({ state: "hidden", timeout: 5000 });
    await call("fill", { selector: "#third", value: "resumed" });
    assert.equal(await page.inputValue("#third"), "resumed");
  } finally { await h.teardown(); }
});

test("approvals cannot be reused on a new document or after being declined", { timeout: 40000 }, async () => {
  const h = new Harness({ logName: "document-approval.log" });
  try {
    const { popup, call, url } = await setup(h);
    const { tabId } = await call("tab_new", { url });
    await call("browser_task", { action: "bind", tabId });
    const panel = await popup();
    const request = { action: "mouse_move", activate: true, x: 11, y: 12 };
    const blocked = async () => assert.match((await h.call("input", request)).text, /FOREGROUND_REQUIRED/);
    await blocked();
    await panel.locator("#approve").click({ timeout: 4000 });
    await panel.getByText(/Allowed once/).waitFor({ timeout: 4000 });
    await call("navigate", { url: url + "?different-document" });
    await blocked();
    await panel.locator("#deny").click({ timeout: 4000 });
    await panel.getByText(/Request declined/).waitFor({ timeout: 4000 });
    await blocked();
    assert.equal((await call("debugger_status", { tabId })).attached, false);
    assert.equal((await call("tabs_list")).find((t: any) => t.id === tabId).active, false);
  } finally { await h.teardown(); }
});

test("failed takeover monitoring stops the batch before input, and a different task remains usable", { timeout: 40000 }, async () => {
  const h = new Harness({ logName: "guard-failure.log" });
  try {
    const { call, worker, context, url } = await setup(h);
    const { tabId } = await call("tab_new", { url });
    await call("fill", { selector: "#name", value: "draft" });
    await call("browser_task", { action: "bind", tabId });
    await worker.evaluate(id => {
      const api = (globalThis as any).chrome.scripting;
      const inject = api.executeScript.bind(api);
      api.executeScript = (o: any) => {
        if (o.target.tabId === id && o.func?.name === "installGuard") return Promise.reject(new Error("Renderer unavailable"));
        return inject(o);
      };
    }, tabId);
    const batch = await call("browser_batch", { actions: [
      { name: "fill", input: { selector: "#name", value: "wrong" }, continueOnError: true },
      { name: "tab_new", input: { url: url + "?unexpected" } },
    ] });
    assert.equal(batch.code, "HUMAN_TAKEOVER");
    assert.equal(batch.stoppedAt, 0);
    assert.equal(await context.pages().find(p => p.url() === url)!.inputValue("#name"), "draft");
    assert.match((await h.call("tab_new", { url })).text, /HUMAN_TAKEOVER/);
    const taskId = "independent";
    await call("browser_task", { action: "start", taskId });
    await call("tab_new", { url: url + "?independent", taskId });
    await call("fill", { selector: "#name", value: "allowed", taskId });
  } finally { await h.teardown(); }
});

test("new tabs are muted before navigation and a human-owned window is never reused", { timeout: 40000 }, async () => {
  const h = new Harness({ logName: "mute-before-load.log" });
  try {
    const { worker, call, url } = await setup(h);
    await worker.evaluate(() => {
      const w = globalThis as any;
      w.muteChecks = [];
      w.chrome.webNavigation.onBeforeNavigate.addListener((d: any) => {
        if (d.frameId === 0 && d.url.includes("?agent")) {
          w.chrome.tabs.get(d.tabId).then((t: any) => w.muteChecks.push(t.mutedInfo.muted));
        }
      });
    });
    await call("browser_task", { action: "start" });
    const first = await call("tab_new", { url: url + "?agent1" });
    const userId = await worker.evaluate(async windowId => {
      return (await (globalThis as any).chrome.tabs.create({ windowId, active: true, url: "about:blank" })).id;
    }, first.windowId);
    const second = await call("tab_new", { url: url + "?agent2" });
    assert.notEqual(second.windowId, first.windowId);
    assert.equal((await call("tabs_list")).find((t: any) => t.id === userId).active, true);
    assert.deepEqual(await worker.evaluate(() => (globalThis as any).muteChecks), [true, true]);
  } finally { await h.teardown(); }
});

test("human input while a new page is still loading stops the remaining batch", { timeout: 35000 }, async () => {
  const h = new Harness({ logName: "loading-takeover.log" });
  let unblock!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  try {
    const { context, call, url } = await setup(h);
    await context.route("**/delayed-image", async route => {
      await gate;
      await route.abort().catch(() => {});
    });
    await context.route("**/loading-form", route => route.fulfill({
      contentType: "text/html", body: '<input id="name"><img src="/delayed-image">',
    }));
    await call("browser_task", { action: "start" });
    const opened = context.waitForEvent("page", { timeout: 5000 });
    const batch = call("browser_batch", { actions: [
      { name: "tab_new", input: { url: new URL("/loading-form", url).href }, continueOnError: true },
      { name: "fill", input: { selector: "#name", value: "agent" } },
    ] });
    const page = await opened;
    await page.locator("#name").waitFor({ timeout: 5000 });
    await page.bringToFront();
    await page.click("#name", { timeout: 5000 });
    await page.keyboard.type("draft");
    const result = await batch;
    unblock();
    assert.equal(result.code, "HUMAN_TAKEOVER");
    assert.equal(result.stoppedAt, 0);
    assert.equal(await page.inputValue("#name"), "draft");
  } finally { unblock(); await h.teardown(); }
});

test("popup validates ports, synchronizes preferences and reconnects using the latest saved port", { timeout: 40000 }, async () => {
  const h = new Harness({ logName: "popup-reconnect.log" });
  try {
    const { popup, worker, call, url } = await setup(h);
    const panel = await popup();
    const other = await popup();
    await panel.locator("#mode").selectOption("shared");
    await other.waitForFunction(() => (document.querySelector("#mode") as HTMLSelectElement).value === "shared", null, { timeout: 5000 });
    await panel.locator("summary").click();
    await panel.locator("#port").fill("65536");
    await panel.locator("#save").click();
    assert.equal(await worker.evaluate(() => (globalThis as any).chrome.storage.local.get("port").then((v: any) => v.port)), h.bridgePort);
    // Delay the first connection settings read so it completes after the second edit.
    await worker.evaluate(async ({ first, last }) => {
      const storage = (globalThis as any).chrome.storage.local;
      const get = storage.get.bind(storage);
      let release!: () => void;
      let observed!: () => void;
      const started = new Promise<void>(resolve => { observed = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      storage.get = async (keys: any) => {
        const value = await get(keys);
        if (keys?.port && value.port === first) {
          observed();
          await gate;
        }
        return value;
      };
      await storage.set({ port: first });
      await started;
      await storage.set({ port: last });
      await new Promise(r => setTimeout(r, 100));
      storage.get = get;
      release();
    }, { first: Number(new URL(url).port), last: h.bridgePort });
    await panel.locator("#status.connected").waitFor({ timeout: 5000 });
    assert.equal((await h.health()).extensionConnected, true);
    assert.equal((await call("browser_task", { action: "status" })).mode, "shared");
  } finally { await h.teardown(); }
});
