import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeBridge } from "./helpers/fake-server.js";
import { requestSignal } from "../src/request-context.js";

test("cancellation racing download creation still cancels the created download", async () => {
  const abort = new AbortController();
  const b = fakeBridge({
    download_resource: () => { abort.abort(); return { downloadId: 42 }; },
    download_cancel: ({ downloadId }) => {
      assert.equal(downloadId, 42);
      assert.equal(requestSignal(), undefined, "cleanup must run outside the aborted context");
      return { cancelled: true };
    },
  });
  const result = await b.invoke("download_resource", { url: "https://fixture.test/file" }, { signal: abort.signal });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /CANCELLED/);
  assert.deepEqual(b.calls.map((c) => c.method), ["download_resource", "download_cancel"]);
});

test("cancellation racing export tab creation closes the tab and preserves prior output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bb-cancel-render-"));
  const htmlPath = join(dir, "recording.html"), out = join(dir, "video.mp4");
  writeFileSync(htmlPath, "<!doctype html>"); writeFileSync(out, "prior completed video");
  const abort = new AbortController();
  const b = fakeBridge({
    tab_new: () => { abort.abort(); return { tabId: 7 }; },
    tab_close: ({ tabIds }) => {
      assert.deepEqual(tabIds, [7]);
      assert.equal(requestSignal(), undefined);
      return { closed: tabIds };
    },
  });
  try {
    const result = await b.invoke("render_recording_video", { htmlPath, out }, { signal: abort.signal });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /CANCELLED/);
    assert.deepEqual(b.calls.map((c) => c.method), ["tab_new", "tab_close"]);
    assert.equal(readFileSync(out, "utf8"), "prior completed video");
    assert.deepEqual(readdirSync(dir).sort(), ["recording.html", "video.mp4"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
