// Real MCP clients and a throwaway profile. Raw Chromium avoids Playwright's focus emulation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Harness } from "./harness.js";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
function client(h: Harness) {
  return async (name: string, args: any = {}) => {
    const r = await h.call(name, args);
    assert.ok(!r.isError, name + " " + r.text.slice(0, 300));
    return r.json;
  };
}

test("hand off a logged-in tab in place, open separate work, preserve the draft and stop on target loss", { timeout: 90000 }, async () => {
  const h = new Harness({ rawBrowser: true, logName: "shared-raw.log" });
  try {
    await h.setup();
    const call = client(h);
    const url = h.fixtureUrl("core-form.html");
    const tabId = (await call("tab_new", { url: url + "?existing" })).tabId;
    await call("eval_js", { tabId, code: 'window.beforeHandoff = 123' });
    const user = (await call("tab_new", { url: url + "?user" })).tabId;
    await call("fill", { tabId: user, selector: "#name", value: "draft" });
    await call("eval_js", { tabId: user, code: 'window.blurs=0;window.onblur=()=>blurs++;true' });
    const original = (await call("tabs_list")).find((t: any) => t.id === tabId);
    const bound = await call("browser_task", { action: "bind", tabId });
    assert.equal(bound.windowId, original.windowId);
    assert.equal(bound.createdByAgent, false);
    assert.equal((await call("eval_js", { code: "window.beforeHandoff" })).value, "123");
    const batch = await call("browser_batch", { actions: [
      { name: "wait_for", input: { timeoutMs: 150 } },
      { name: "fill", input: { selector: "#name", value: "bound" } },
    ] });
    assert.equal(batch.executed, 2);
    const taskId = "research";
    await call("browser_task", { action: "start", taskId });
    const missing = await h.call("fill", { taskId, selector: "#name", value: "wrong" });
    assert.match(missing.text, /TARGET_REQUIRED/);
    const opened = await call("tab_new", { url: url + "?agent", taskId });
    assert.notEqual(opened.windowId, original.windowId);
    assert.equal(opened.muted, true);
    const another = await call("tab_new", { url: url + "?agent2", taskId });
    assert.equal(another.windowId, opened.windowId);
    await call("fill", { taskId, selector: "#name", value: "separate" });
    assert.ok((await h.call("screenshot", { taskId })).content.some((c: any) => c.type === "image"));
    const value = async (params: object) => (await call("eval_js", { ...params, code: 'document.querySelector("#name").value' })).value;
    assert.equal(await value({}), "bound");
    assert.equal(await value({ taskId }), "separate");
    assert.equal(await value({ tabId: user }), "draft");
    assert.equal((await call("eval_js", { tabId: user, code: 'document.hasFocus() && !blurs && document.activeElement.id==="name"' })).value, "true");
    assert.match((await h.call("paste_html", { html: "<b>no</b>", text: "no" })).text, /FOREGROUND_REQUIRED/);
    assert.match((await h.call("download_resource", { url: h.fixtureUrl("core-download.txt") })).text, /FOREGROUND_REQUIRED/);
    const blocked = await call("browser_batch", { actions: [
      { name: "tab_activate", input: { tabId }, continueOnError: true },
      { name: "fill", input: { selector: "#name", value: "unexpected" } },
    ] });
    assert.equal(blocked.code, "FOREGROUND_REQUIRED");
    assert.equal(await value({}), "bound");
    const override = await call("browser_batch", { actions: [
      { name: "fill", input: { tabId: opened.tabId, selector: "#name", value: "override" } },
      { name: "fill", input: { selector: "#name", value: "still bound" } },
    ] });
    assert.equal(override.executed, 2);
    assert.equal(await value({}), "still bound");
    assert.equal(await value({ tabId: opened.tabId }), "override");
    await call("browser_task", { action: "start", taskId: "light", mode: "shared" });
    const light = await call("tab_new", { taskId: "light", url: url + "?light" });
    assert.equal(light.windowId, original.windowId);
    assert.equal(light.active, false);
    assert.match((await h.call("screenshot", { taskId: "light" })).text, /FOREGROUND_REQUIRED/);
    await call("eval_js", { taskId: "light", code: `document.body.innerHTML="<div style='position:fixed;inset:0;background:rgb(13,97,191)'></div>";true` });
    const hidden = await h.call("screenshot", { taskId: "light", allowDebugger: true });
    const png = hidden.content.find((c: any) => c.type === "image");
    assert.ok(png, hidden.text.slice(0, 150));
    const pixel = await call("eval_js", { taskId, code: `(async () => {
      const img = new Image();
      img.src = "data:image/png;base64,${png.data}";
      await img.decode();
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.drawImage(img, 0, 0);
      return Array.from(ctx.getImageData(10,10,1,1).data).join(",");
    })()` });
    assert.equal(pixel.value, "13,97,191,255");
    assert.equal((await call("eval_js", { tabId: user, code: 'document.hasFocus() && !blurs && document.activeElement.id==="name"' })).value, "true");
    await call("tab_close", { taskId, tabId: another.tabId });
    assert.match((await h.call("fill", { taskId, selector: "#name", value: "wrong" })).text, /TARGET_LOST/);
    await call("browser_task", { action: "release" });
    assert.ok((await call("tabs_list")).some((t: any) => t.id === tabId));
  } finally { await h.teardown(); }
});

test("viewing is allowed, physical input pauses waits, popup resumes, trusted automation does not self-pause", { timeout: 90000 }, async () => {
  const h = new Harness({ logName: "shared-popup.log" });
  try {
    await h.setup();
    const call = client(h);
    const url = h.fixtureUrl("core-form.html");
    const { tabId } = await call("tab_new", { url });
    const page = h.context!.pages().find(p => p.url() === url)!;
    await call("browser_task", { action: "bind", tabId });
    await call("type", { selector: "#name", text: "machine", trusted: true });
    assert.equal(await page.inputValue("#name"), "machine");
    await call("click", { selector: "#btn-plain", trusted: true });
    await page.bringToFront();
    await call("fill", { selector: "#third", value: "allowed" });
    const wait = h.call("browser_batch", { actions: [
      { name: "click", input: { selector: "#late", timeoutMs: 4000 }, continueOnError: true },
      { name: "fill", input: { selector: "#third", value: "bad" } },
    ] });
    await sleep(300);
    await page.click("#second");
    await page.keyboard.type("human");
    await page.evaluate(() => { document.querySelector("#btn-plain")!.id = "late"; });
    const result = await wait;
    assert.equal(result.json?.code, "HUMAN_TAKEOVER", result.text);
    assert.equal(await page.inputValue("#third"), "allowed");
    assert.equal(await page.evaluate(() => (window as any).__plainClicks), 1);
    assert.equal((await call("browser_task", { action: "status" })).paused, true);
    await call("browser_task", { action: "release" });
    assert.equal((await call("browser_task", { action: "bind", tabId })).paused, true);
    assert.match((await h.call("fill", { selector: "#third", value: "bad" })).text, /HUMAN_TAKEOVER/);
    const sw = h.context!.serviceWorkers().find(w => w.url().startsWith("chrome-extension://"))!;
    const popup = await h.context!.newPage();
    await popup.goto(new URL("options.html", sw.url()).href);
    await popup.getByRole("button", { name: "Resume tab " + tabId }).click({ timeout: 5000 });
    await popup.getByRole("button", { name: "Resume tab " + tabId }).waitFor({ state: "hidden", timeout: 5000 });
    await popup.getByRole("button", { name: "Pause agent" }).waitFor({ timeout: 5000 });
    assert.match((await h.call("click", { ref: 1 })).text, /stale-ref/);
    await call("snapshot");
    const request = { action: "mouse_move", x: 20, y: 20, activate: true };
    assert.match((await h.call("input", request)).text, /FOREGROUND_REQUIRED/);
    await popup.getByRole("button", { name: "Allow once" }).click({ timeout: 5000 });
    await popup.getByText(/Allowed once/).waitFor({ timeout: 5000 });
    await call("input", request);
    assert.match((await h.call("input", request)).text, /FOREGROUND_REQUIRED/);
    await call("fill", { selector: "#third", value: "resumed" });
    assert.equal(await page.inputValue("#third"), "resumed");
    assert.equal(await page.inputValue("#second"), "human");
    await popup.getByRole("button", { name: "Pause agent" }).click();
    await popup.getByRole("button", { name: "Resume agent" }).waitFor({ timeout: 5000 });
    assert.match((await h.call("fill", { selector: "#name", value: "bad" })).text, /HUMAN_TAKEOVER/);
  } finally { await h.teardown(); }
});

test("page-opened tabs stay discoverable, the task keeps its parent and a short debugger attachment ends", { timeout: 60000 }, async () => {
  const h = new Harness({ rawBrowser: true, logName: "shared-children.log" });
  try {
    await h.setup();
    const call = client(h);
    const url = h.fixtureUrl("core-form.html");
    const { tabId: human } = await call("tab_new", { url });
    await call("fill", { selector: "#name", value: "draft" });
    await call("browser_task", { action: "start" });
    const { tabId, windowId } = await call("tab_new", { url: h.fixtureUrl("record-form.html") });
    await call("click", { selector: "#popup" });
    let status = await call("browser_task", { action: "status" });
    for (let n = 0; !status.childTabIds.length && n < 30; ++n) {
      await sleep(100);
      status = await call("browser_task", { action: "status" });
    }
    assert.equal(status.tabId, tabId);
    assert.equal(status.childTabIds.length, 1);
    const tabs = await call("tabs_list");
    assert.equal(tabs.find((t: any) => t.id === status.childTabIds[0]).windowId, windowId);
    assert.equal(tabs.find((t: any) => t.id === human).active, true);
    assert.equal((await call("eval_js", { tabId: human, code: 'document.hasFocus() && document.activeElement.id==="name"' })).value, "true");
    assert.match((await h.call("fill", { taskId: "typo", selector: "#name", value: "bad" })).text, /TARGET_REQUIRED/);
    const batch = await call("browser_batch", { actions: [
      { name: "tab_new", input: { url: url + "?next" } },
      { name: "type", input: { trusted: true, selector: "#name", text: "next" } },
    ] });
    assert.equal(batch.executed, 2);
    const next = (await call("browser_task", { action: "status" })).tabId;
    assert.notEqual(next, tabId);
    assert.equal((await call("debugger_status", { tabId: next })).attached, true);
    await call("snapshot");
    await sleep(8500);
    assert.equal((await call("debugger_status", { tabId: next })).attached, false);
  } finally { await h.teardown(); }
});

test("popup preference protects unbound calls and a switch away and back invalidates a capture", { timeout: 60000 }, async () => {
  const h = new Harness({ logName: "shared-selection.log" });
  try {
    await h.setup();
    const call = client(h);
    const url = h.fixtureUrl("core-form.html");
    const { tabId: first } = await call("tab_new", { url: url + "?first" });
    const { tabId: second } = await call("tab_new", { url: url + "?second" });
    const sw = h.context!.serviceWorkers().find(w => w.url().startsWith("chrome-extension://"))!;
    const options = await h.context!.newPage();
    await options.goto(new URL("options.html", sw.url()).href);
    await options.getByText(/Unbound tools/).waitFor({ timeout: 5000 });
    await options.getByLabel("New task behavior").selectOption("background");
    await options.getByText("Saved", { exact: true }).waitFor({ timeout: 5000 });
    await options.close();
    assert.match((await h.call("fill", { selector: "#name", value: "wrong" })).text, /TARGET_REQUIRED/);
    await call("browser_task", { action: "bind", tabId: first });
    await call("tab_activate", { tabId: first });
    // Force a switch while the real native capture is in flight. A check of only the
    // final active tab would accept the wrong image after the user returned.
    await sw.evaluate(({ first, second }) => {
      const tabs = (globalThis as any).chrome.tabs;
      const capture = tabs.captureVisibleTab.bind(tabs);
      tabs.captureVisibleTab = async (...args: any[]) => {
        await tabs.update(second, { active: true });
        const image = await capture(...args);
        await tabs.update(first, { active: true });
        await new Promise(r => setTimeout(r, 60));
        return image;
      };
    }, { first, second });
    const shot = await h.call("screenshot");
    assert.match(shot.text, /CAPTURE_CHANGED/);
    assert.ok(!shot.content.some((c: any) => c.type === "image"));
    await call("browser_task", { action: "release" });
    const opened = await call("tab_new", { url });
    assert.equal(opened.mode, "background");
    assert.equal(opened.muted, true);
  } finally { await h.teardown(); }
});

test("trusted clicks inside a frame do not look like a human taking over", { timeout: 45000 }, async () => {
  const h = new Harness({ logName: "shared-frame.log" });
  try {
    await h.setup();
    const call = client(h);
    const { tabId } = await call("tab_new", { url: h.fixtureUrl("duplicate-selector.html") });
    await call("browser_task", { action: "bind", tabId });
    await call("click", { selector: "#frame-email", trusted: true });
    await sleep(100);
    assert.equal((await call("browser_task", { action: "status" })).paused, false);
    await call("fill", { selector: "#frame-email", value: "example" });
    const page = h.context!.pages().find(p => p.url().endsWith("duplicate-selector.html"))!;
    const field = page.frameLocator("iframe").locator("#frame-email");
    assert.equal(await field.inputValue({ timeout: 3000 }), "example");
    await field.click({ timeout: 3000 });
    await sleep(100);
    assert.equal((await call("browser_task", { action: "status" })).paused, true);
  } finally { await h.teardown(); }
});
