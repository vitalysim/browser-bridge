/// <reference types="chrome" />

import { withTimeout } from "./timeout";

const tokenInput = document.getElementById("token") as HTMLInputElement;
const portInput = document.getElementById("port") as HTMLInputElement;
const statusEl = document.getElementById("status") as HTMLDivElement;

const STATUS_TEXT: Record<string, string> = {
  connected: "Connected to bridge server",
  connecting: "Connecting…",
  disconnected: "Disconnected - is the server running?",
  "no-token": "No token set - paste the server token below",
  "auth-failed": "Server failed authentication",
  "token-rejected": "Token rejected by the server",
  "handshake-timeout": "Handshake timed out - retrying",
  "version-skew": "Server/extension version mismatch",
  replaced: "Another browser/profile took over the connection",
};

async function refresh() {
  const { bbStatus, bbDetail } = await chrome.storage.local.get(["bbStatus", "bbDetail"]);
  const status = bbStatus ?? "unknown";
  statusEl.className = status;
  statusEl.textContent = (STATUS_TEXT[status] ?? `status: ${status}`) + (bbDetail ? ` - ${bbDetail}` : "");
}

async function load() {
  const { token, port } = await chrome.storage.local.get({ token: "", port: 8765 });
  tokenInput.value = token;
  if (!token) {
    const connection = document.getElementById("connection") as HTMLDetailsElement;
    statusEl.after(connection);
    connection.open = true;
  }
  portInput.value = String(port);
  refresh();
}

document.getElementById("save")!.addEventListener("click", async () => {
  const port = portInput.valueAsNumber;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    portInput.reportValidity();
    return;
  }
  const token = tokenInput.value.trim();
  const save = control("save") as HTMLButtonElement;
  save.disabled = true;
  try {
    const previous = await chrome.storage.local.get(["token", "port", "bbStatus"]);
    // Chrome emits no change event for identical settings. Retry a failed connection
    // explicitly in that case, while leaving healthy connections undisturbed.
    if (previous.token === token && previous.port === port) {
      if (previous.bbStatus !== "connected") await chrome.runtime.sendMessage({ cmd: "reconnect" });
    } else {
      await chrome.storage.local.set({ token, port });
    }
    await refresh();
  } catch {
    statusEl.textContent = "Could not save the connection. Reopen the popup and try again.";
  } finally {
    save.disabled = false;
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.bbStatus || changes.bbDetail)) refresh();
  if (area === "local" && changes.bbPreferences) { initialized = false; void controls(); }
});

load();

const control = (id: string) => document.getElementById(id)!;
const mode = control("mode") as HTMLSelectElement;
const flags = ["takeover", "mute", "protectClipboard", "askDownloads", "autoDebugger"];
const explanations: Record<string, string> = {
  background: "Reuse an unfocused window for new pages. Existing tabs stay where you opened them.",
  shared: "Open new pages behind your current tab. Links opened by a site may still take focus.",
  foreground: "Unbound tools use your active tab. Agents can still request a background task.",
};
let paused = false;
let approvalId: string | undefined;
let serial = 0;
let applying = false;
function controlError(message: string) {
  control("controlError").hidden = !message;
  control("controlError").textContent = message;
}
let initialized = false;
let lastTabs = "";
async function controls(action = "status", tabId?: number) {
  if (applying) return;
  const current = ++serial;
  applying = action !== "status";
  try {
    const reply = await withTimeout(chrome.runtime.sendMessage({ cmd: "bb-controls", action, approvalId, tabId }), 5000, "Agent controls timeout");
    if (serial !== current) return;
    if (!reply || reply.error) throw new Error("No response");
    controlError("");
    renderControls(reply);
  } catch {
    if (serial !== current) return;
    controlError("Could not confirm agent status. Retrying…");
    control("permission").hidden = true;
  } finally {
    if (serial === current) applying = false;
  }
}
function renderControls(s: any) {
  if (!initialized) {
    mode.value = s.prefs.mode;
    control("explain").textContent = explanations[mode.value];
    for (const id of flags) (control(id) as HTMLInputElement).checked = s.prefs[id];
    initialized = true;
  }
  paused = s.globalPause;
  control("pause").textContent = paused ? "Resume agent" : "Pause agent";
  control("notice").textContent = s.notice;
  control("activity").hidden = !s.tabs.length;
  control("activity").textContent = s.active ? "Agent working" : "Agent tabs";
  const key = JSON.stringify([paused, s.tabs]);
  if (lastTabs !== key) {
    lastTabs = key;
    const list = control("targets");
    list.replaceChildren();
    for (const tab of s.tabs) {
      const row = document.createElement("div");
      row.className = "row";
      const name = document.createElement("span");
      row.classList.toggle("paused", tab.paused);
      const title = document.createElement("strong");
      title.textContent = tab.title || "Untitled";
      title.title = title.textContent;
      const detail = document.createElement("small");
      detail.textContent = (tab.paused ? "Paused · " : "") + "Tab " + tab.id;
      name.append(title, detail);
      const button = document.createElement("button");
      button.textContent = "Show";
      button.onclick = async () => {
        try {
          const shown = await chrome.tabs.update(tab.id, { active: true });
          if (shown) await chrome.windows.update(shown.windowId, { focused: true });
        } catch { void controls(); }
      };
      row.append(name);
      if (tab.paused && !paused) {
        const resume = document.createElement("button");
        resume.textContent = "Resume";
        resume.setAttribute("aria-label", "Resume tab " + tab.id);
        resume.onclick = () => void controls("resumeTab", tab.id);
        row.append(resume);
      }
      row.append(button);
      list.append(row);
    }
  }
  control("permission").hidden = !s.pending;
  if (s.pending) {
    approvalId = s.pending.id;
    const m = s.pending.method;
    const effect = m.startsWith("paste") ? "Focus the tab and replace your clipboard" :
      m === "download_resource" ? "Download a file. Chrome may show a prompt" :
      m === "render_recording_video" ? "Bring the replay to the foreground to export a video" : "Bring the tab forward for input";
    control("effect").textContent = effect + (s.pending.site ? " · " + s.pending.site : "") + (s.pending.tabId ? " · Tab " + s.pending.tabId : "") + ". Allow one matching retry within a minute.";
  }
}
for (const id of ["mode", ...flags]) control(id).onchange = async () => {
  const prefs = Object.fromEntries(flags.map(k => [k, (control(k) as HTMLInputElement).checked]));
  try {
    await chrome.storage.local.set({ bbPreferences: { ...prefs, mode: mode.value } });
    control("explain").textContent = explanations[mode.value];
    control("saved").textContent = "Saved";
  } catch {
    initialized = false;
    control("saved").textContent = "Could not save. Restoring previous settings.";
    void controls();
  }
};
control("pause").onclick = () => void controls(paused ? "resume" : "pause");
control("deny").onclick = () => void controls("deny");
control("approve").onclick = () => void controls("approve");
void controls();
setInterval(() => void controls(), 1000);
