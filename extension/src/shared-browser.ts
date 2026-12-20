// A browser task is scoped to one MCP client. The server carries the stable target on
// every call. Browser-owned state survives worker suspension, but not a browser restart.
import { withTimeout } from "./timeout";

export type Mode = "foreground" | "shared" | "background";
export interface Task {
  key: string;
  mode?: Mode;
  tabId?: number;
  instance?: string;
  tool: string;
  batch: boolean;
}
type Prefs = { mode: Mode; takeover: boolean; mute: boolean; protectClipboard: boolean; askDownloads: boolean; autoDebugger: boolean };
export const defaults: Prefs = {
  mode: "foreground", takeover: true, mute: true, protectClipboard: true, askDownloads: true, autoDebugger: false,
};

interface State {
  instance: string;
  paused: boolean;
  stopped: number[];
  stale: number[];
  owned: number[];
  windows: Record<string, number>;
  targets: Record<string, number>;
  children: Record<number, number[]>;
  notices: string;
  counters: { takeovers: number; blocked: number; debuggerAttaches: number; frameTimeouts: number; activations: number };
}

const storageKey = "bb.shared.v1";
const prefKey = "bbPreferences";
const initial: State = {
  instance: crypto.randomUUID(), paused: false, stopped: [], stale: [], owned: [], windows: {}, targets: {}, children: {}, notices: "",
  counters: { takeovers: 0, blocked: 0, debuggerAttaches: 0, frameTimeouts: 0, activations: 0 },
};
let state = initial;
let prefs = defaults;
let writes = Promise.resolve();
let active = 0;
let epoch = 0;
const revisions = new Map<number, number>();
const revision = (id?: number) => id == null ? 0 : revisions.get(id) ?? 0;
const manual = new WeakMap<object, number>();
let approval: { id: string; documentId?: string; fingerprint: string; site?: string; method: string; tabId?: number; key: string; expires: number; approved: boolean } | undefined;
const ready = Promise.all([chrome.storage.local.get(prefKey), chrome.storage.session.get(storageKey)]).then(async ([local, session]) => {
  prefs = { ...defaults, ...local[prefKey] };
  state = session[storageKey] ?? initial;
  // Approval capabilities are deliberately memory-only. Never advertise an expired grant.
  if (state.notices.startsWith("Approval needed") || state.notices.startsWith("Allowed once")) {
    state.notices = "Approval expired. Request it again.";
  }
  // Persist even a fresh instance before accepting a task or a worker restart can lose its identity.
  await save();
});
const running = new WeakMap<object, { tabId?: number; epoch: number; revision: number; mode: Mode }>();
const switches = new Map<number, number>();
const nowPaused = (id?: number) => state.paused || (id != null && state.stopped.includes(id));
// Monitor newly allocated tabs from their first commit, even if load is still pending.
const opening = new Map<object, number>();
const guarded = (id: number) => Object.values(state.targets).includes(id) || [...opening.values()].includes(id);
export const activationCount = (id: number) => switches.get(id) ?? 0;
export const isQuiet = (params: object) => running.has(params);
export const needsDebuggerConsent = () => !prefs.autoDebugger;
export function failure(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function badge() {
  const stop = state.paused || state.stopped.length;
  const label = stop ? "II" : approval ? "!" : active ? "RUN" : "";
  void chrome.action.setBadgeText({ text: label }).catch(() => {});
  void chrome.action.setBadgeBackgroundColor({ color: stop || approval ? "#ad4623" : "#14644f" }).catch(() => {});
}
function save() {
  badge();
  const snapshot = structuredClone(state);
  writes = writes.catch(() => {}).then(() => chrome.storage.session.set({ [storageKey]: snapshot }));
  return writes;
}
export function countEffect(key: keyof State["counters"]) {
  state.counters[key]++;
  return save();
}
function pause(tabId?: number) {
  if (tabId == null) epoch++;
  else revisions.set(tabId, revision(tabId) + 1);
  approval = undefined;
  for (const id of tabId == null ? Object.values(state.targets) : [tabId]) {
    if (!state.stale.includes(id)) state.stale.push(id);
    if (tabId == null) void chrome.scripting.executeScript({
      target: { tabId: id, allFrames: true }, injectImmediately: true,
      func: () => { const g = (window as any).__bbGuard; if (g) g.stopped = true; },
    }).catch(() => {});
  }
  if (tabId == null) state.paused = true;
  else if (!state.stopped.includes(tabId)) state.stopped.push(tabId);
  state.notices = tabId == null ? "Paused by you" : "You took over tab " + tabId;
  return countEffect("takeovers");
}
export function checkTask(params: object) {
  const job = running.get(params);
  if (opening.has(params) && nowPaused(opening.get(params))) {
    throw failure("HUMAN_TAKEOVER", "The human took over the new tab while it was loading. Inspect tabs_list before continuing.");
  }
  if ((manual.has(params) && manual.get(params) !== epoch) || (job && (job.epoch !== epoch || job.revision !== revision(job.tabId) || nowPaused(job.tabId)))) {
    throw failure("HUMAN_TAKEOVER", "Automation paused. Let the human resume in Browser Bridge, then take a fresh snapshot before continuing.");
  }
}

// Isolated world only. Never relay keystrokes, field values or DOM content. A CDP input
// is trusted too, so suppress only the matching event for the command about to run.
function installGuard(enabled: boolean) {
  const w = window as any;
  if (!enabled) {
    w.__bbGuard?.controller.abort();
    delete w.__bbGuard;
    return;
  }
  if (w.__bbGuard) return !w.__bbGuard.stopped;
  const guard = w.__bbGuard = { controller: new AbortController(), stopped: false, expected: null as any };
  for (const name of ["pointerdown", "keydown", "wheel"]) {
    window.addEventListener(name, (e: any) => {
      if (!e.isTrusted || guard.stopped) return;
      const exp = guard.expected;
      if (exp && performance.now() < exp.until && exp.type === name &&
          (name === "keydown" ? exp.key === e.key : name === "wheel" ||
            (Math.abs(exp.x - e.clientX) < 2 && Math.abs(exp.y - e.clientY) < 2))) {
        guard.expected = null;
        return;
      }
      guard.stopped = true;
      void chrome.runtime.sendMessage({ cmd: "bb-takeover" }).catch(() => {});
    }, { capture: true, passive: true, signal: guard.controller.signal });
  }
  return true;
}
async function monitor(tabId: number, enabled: boolean, frameId?: number) {
  const target = frameId == null ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] };
  const frames = await withTimeout(
    chrome.scripting.executeScript({ target, injectImmediately: true, func: installGuard, args: [enabled] }),
    1500, "Timed out updating the takeover monitor",
  );
  return !enabled || (frames.some(f => f.frameId === (frameId ?? 0) && f.result === true) &&
    !frames.some(f => f.result === false));
}

export interface FramePointer {
  frameId: number;
  localX: number;
  localY: number;
}

export async function expectedInput(tabId: number, method: string, p: any, pointer?: FramePointer) {
  if (!guarded(tabId) || !prefs.takeover) return;
  const type = method === "Input.dispatchKeyEvent" && ["rawKeyDown", "keyDown"].includes(p.type) ? "keydown"
    : p.type === "mousePressed" ? "pointerdown" : p.type === "mouseWheel" ? "wheel" : null;
  if (!type) return; // Always let button/key releases finish.
  const first = epoch, version = revision(tabId);
  await withTimeout(chrome.scripting.executeScript({
    // CDP receives viewport coordinates, but the target sees frame-local clientX/Y.
    target: pointer ? { tabId, frameIds: [pointer.frameId] } : { tabId, allFrames: true },
    injectImmediately: true,
    func: (match: any) => {
      const guard = (window as any).__bbGuard;
      if (guard) guard.expected = { ...match, until: performance.now() + 300 };
    },
    args: [{ type, key: p.key ?? "", x: pointer?.localX ?? p.x ?? 0, y: pointer?.localY ?? p.y ?? 0 }],
  }), 1500, "Timed out preparing trusted input. Check the tab for an open dialog.");
  if (nowPaused(tabId) || epoch !== first || revision(tabId) !== version) throw failure("HUMAN_TAKEOVER", "Input paused by the human.");
}

async function bind(key: string, tabId: number, requireGuard = false) {
  const old = state.targets[key];
  state.targets[key] = tabId;
  if (old !== undefined && old !== tabId && !guarded(old)) void monitor(old, false).catch(() => {});
  if (old !== tabId) await save();
  if (!prefs.takeover) return false;
  const armed = await monitor(tabId, true).catch(() => false);
  if (!armed && requireGuard) {
    await existing(tabId);
    if (!nowPaused(tabId)) await pause(tabId);
    state.notices = "Takeover monitoring unavailable on tab " + tabId + ". Check the page before resuming.";
    await save();
    throw failure("HUMAN_TAKEOVER", "Could not confirm takeover monitoring. No input sent. Check the page and resume from Browser Bridge.");
  }
  return armed;
}

async function release(key: string) {
  const old = state.targets[key];
  delete state.targets[key];
  if (approval?.key === key) {
    approval = undefined;
    state.notices = "";
  }
  if (old != null && !guarded(old)) {
    await monitor(old, false).catch(() => {});
  }
  await save();
}

function expireApproval() {
  if (!approval || Date.now() < approval.expires) return;
  approval = undefined;
  state.notices = "Approval expired.";
  void save();
}

async function requireApproval(method: string, key: string, p: any) {
  const tabId = p.tabId;
  const frame = tabId == null ? undefined : await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  if (tabId != null && !frame?.documentId) throw failure("TARGET_LOST", "Cannot identify the current document for approval.");
  const documentId = frame?.documentId;
  const bytes = new TextEncoder().encode(JSON.stringify(p));
  const fingerprint = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).join("-");
  if (nowPaused(tabId)) throw failure("HUMAN_TAKEOVER", "Paused by the human.");
  if (approval?.approved && approval.documentId === documentId && approval.fingerprint === fingerprint && approval.method === method && approval.tabId === tabId && approval.key === key && Date.now() < approval.expires) {
    approval = undefined;
    state.notices = "";
    void save();
    return;
  }
  let site: string | undefined;
  try { site = new URL(frame?.url ?? p.url).hostname; } catch { /* no URL on input operations */ }
  approval = { id: crypto.randomUUID(), documentId, fingerprint, site, method, key, tabId, expires: Date.now() + 60_000, approved: false };
  setTimeout(expireApproval, 60_001);
  state.notices = `Approval needed for ${method}`;
  countEffect("blocked");
  throw failure("FOREGROUND_REQUIRED", `${method} needs permission in the Browser Bridge popup. Nothing was dispatched. Retry only after approval.`);
}

const noTarget = new Set(["tab_new", "tab_close", "tabs_list", "identity_list", "identity_purge", "cookies_get", "cookies_set",
  "cookies_delete", "download_resource", "download_status", "download_cancel", "fetch_resources", "watch_start", "watch_stop",
  "watch_status", "session_record_status", "debugger_status"]);
const inspect = new Set(["snapshot", "ax_snapshot", "get_page_text", "net_get_requests", "net_get_body", "net_get_ws_frames", "console_get",
  "debugger_status", "tabs_list", "watch_status", "session_record_status", "download_status"]);
const cleanup = new Set(["watch_stop", "debugger_detach", "session_record_stop", "console_stop", "intercept_stop", "download_cancel", "emulate_reset"]);
const inputs = new Set(["click", "fill", "type", "press_key", "hover", "scroll", "input", "file_upload", "paste_image", "paste_html", "eval_js", "cdp_eval"]);

async function existing(id: number) {
  try { return await chrome.tabs.get(id); }
  catch { throw failure("TARGET_LOST", `Tab ${id} is gone. Bind another tab explicitly. No active-tab fallback.`); }
}

export async function route(task: Task | undefined, method: string, p: any, dispatch: () => Promise<any>) {
  await ready;
  if (method === "release_tasks") {
    await Promise.all(p.keys.map(release));
    return { result: {} };
  }
  const mode = task?.mode ?? prefs.mode;
  const key = task?.key;
  if (method === "browser_task" && key) {
    if (p.action === "status" && task.instance && task.instance !== state.instance) {
      throw failure("TARGET_LOST", "The browser restarted. Bind the task again.");
    }
    const selected: Mode = p.mode ?? (mode === "foreground" ? "background" : mode);
    const id = p.action === "bind" ? p.tabId : p.action === "start" ? undefined : task.tabId;
    if (p.action === "release" || p.action === "start") await release(key);
    let monitoring: boolean | undefined;
    if (p.action === "bind") {
      await existing(id);
      monitoring = await bind(key, id);
    }
    const binding = p.action === "bind" || p.action === "start" ? { mode: selected, tabId: id, instance: state.instance } : undefined;
    const tab = id != null && p.action !== "release" ? await chrome.tabs.get(id).catch(() => null) : undefined;
    return { binding, result: { monitoring, mode: binding?.mode ?? mode, tabId: tab?.id, windowId: tab?.windowId,
      createdByAgent: tab ? state.owned.includes(tab.id!) : undefined,
      childTabIds: tab ? state.children[tab.id!] ?? [] : [], paused: nowPaused(id), lost: tab === null,
      released: p.action === "release", effects: state.counters } };
  }
  if (task?.instance && task.instance !== state.instance) throw failure("TARGET_LOST", "The browser restarted. Bind the task again.");
  const exporting = task?.tool === "render_recording_video";
  const readOnly = inspect.has(method) || cleanup.has(method);
  if (!readOnly) {
    if (state.paused) throw failure("HUMAN_TAKEOVER", "Paused in Browser Bridge.");
    manual.set(p, epoch);
  }
  if (!key && mode !== "foreground" && !readOnly && !["watch_start", "net_capture_start"].includes(method)) {
    throw failure("TARGET_REQUIRED", "Update the bridge server to use the background or shared preference.");
  }
  if (!readOnly && (nowPaused(task?.tabId) || p.tabIds?.some((id: number) => nowPaused(id)))) {
    throw failure("HUMAN_TAKEOVER", "Paused by the human. Resume from the extension popup.");
  }
  if (mode === "foreground" || !key) {
    if (!readOnly && state.stopped.length && !noTarget.has(method) && p.tabId == null) {
      const [selected] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (selected) p.tabId = selected.id;
    }
    if (!readOnly && nowPaused(p.tabId)) throw failure("HUMAN_TAKEOVER", "Paused in Browser Bridge.");
    return { result: await dispatch() };
  }
  if (exporting) {
    if (method === "tab_new") await requireApproval(task.tool, key, p);
    return { result: await dispatch() };
  }
  const scoped = !noTarget.has(method);
  if (scoped) {
    p.tabId ??= task.tabId;
    if (p.tabId == null) throw failure("TARGET_REQUIRED", "Use tabs_list and bind the intended tab with browser_task, or open a new tab with tab_new.");
    if (method !== "handle_dialog" && !cleanup.has(method)) await existing(p.tabId);
  }
  if (!readOnly && nowPaused(p.tabId)) {
    throw failure("HUMAN_TAKEOVER", "Paused by the human. Resume from the extension popup.");
  }
  if (p.ref != null && state.stale.includes(p.tabId)) throw new Error("stale-ref after human input. Take a new snapshot.");
  if (method === "tab_activate" && task.batch) throw failure("FOREGROUND_REQUIRED", "Show a tab only by an explicit standalone tab_activate.");
  if ((prefs.protectClipboard && (method === "paste_html" || (method === "paste_image" && p.trusted))) ||
      (method === "input" && p.activate) || (method === "download_resource" && prefs.askDownloads)) {
    await requireApproval(method, key, p);
  }
  if (method === "eval_js" && !prefs.autoDebugger && !p.cdp && p.noFallback == null) p.noFallback = true;
  if (method === "click" && !prefs.autoDebugger && !p.trusted && p.autoTrusted == null) p.noEscalate = true;
  // A one-off explicit override must never redirect the rest of a batch.
  const target = task.tabId ?? (scoped && !cleanup.has(method) ? p.tabId : undefined);
  const temporary = scoped && p.tabId !== target && !readOnly && inputs.has(method) ? crypto.randomUUID() : undefined;
  active++;
  badge();
  try {
    if (scoped && !readOnly && !["tab_activate", "handle_dialog"].includes(method)) {
      running.set(p, { tabId: p.tabId, epoch, revision: revision(p.tabId), mode });
      if (temporary || (target === p.tabId && (inputs.has(method) || !guarded(p.tabId)))) await bind(temporary ?? key, p.tabId, inputs.has(method));
    } else if (method === "tab_new") {
      running.set(p, { tabId: target, epoch, revision: revision(target), mode });
    }
    checkTask(p);
    const result = await dispatch().catch(error => {
      checkTask(p);
      if (scoped && /no tab with id|tab .*not found/i.test(error?.message ?? "")) {
        throw failure("TARGET_LOST", "The target disappeared during the operation. Verify its outcome before continuing.");
      }
      throw error;
    });
    if (!readOnly && method !== "tab_close") checkTask(p);
    if ((method === "snapshot" || method === "ax_snapshot") && !nowPaused(p.tabId) && state.stale.includes(p.tabId)) {
      state.stale = state.stale.filter(id => id !== p.tabId);
      await save();
    }
    const tabId = method === "tab_new" ? result.tabId : target;
    if (method === "tab_new") {
      result.mode = mode;
      await bind(key, tabId);
    } else if (target != null && scoped && readOnly && !cleanup.has(method) && task.tabId == null) {
      await bind(key, target);
    }
    return { result, binding: tabId == null ? undefined : { mode, tabId, instance: state.instance } };
  } finally {
    active--;
    badge();
    const pending = opening.get(p);
    opening.delete(p);
    if (pending != null && !guarded(pending)) void monitor(pending, false).catch(() => {});
    if (temporary) await release(temporary);
  }
}

export async function openQuietTab(p: any): Promise<chrome.tabs.Tab> {
  const mode = running.get(p)!.mode;
  const front = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
  const privateWindow = !p.regularWindow && front.incognito;
  const profile = privateWindow ? "private" : "regular";
  const known = state.windows[profile];
  let win = mode === "background" && known != null ? await chrome.windows.get(known, { populate: true }).catch(() => null) : null;
  // Never select a new tab over a human's tab, even inside a former agent window.
  if (win && (win.incognito !== privateWindow || win.focused || win.tabs?.some(t => !state.owned.includes(t.id!) || nowPaused(t.id)))) win = null;
  checkTask(p);
  // Mute before any site script or media can run. Keep existing user tabs untouched.
  const mute = prefs.mute;
  const url = "about:blank";
  let tab: chrome.tabs.Tab;
  if (mode === "shared" && front.incognito === privateWindow) {
    tab = await chrome.tabs.create({ windowId: front.id, active: false, url });
  } else if (win) {
    tab = await chrome.tabs.create({ windowId: win.id, active: true, url });
  } else {
    const created = await chrome.windows.create({ url, focused: false, incognito: privateWindow });
    if (!created.tabs?.[0]?.id) throw failure("TARGET_LOST", "Could not open an unfocused agent window.");
    tab = created.tabs[0];
    state.windows[profile] = tab.windowId;
  }
  opening.set(p, tab.id!);
  state.owned.push(tab.id!);
  await save();
  if (mute) {
    const blank = await chrome.tabs.update(tab.id!, { muted: true });
    if (!blank?.mutedInfo?.muted) throw failure("FOREGROUND_REQUIRED", "Could not mute the new tab. The destination was not loaded.");
  }
  checkTask(p);
  return tab;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[prefKey]) return;
  prefs = { ...defaults, ...changes[prefKey].newValue };
  for (const id of Object.values(state.targets)) void monitor(id, prefs.takeover).catch(() => {});
});
chrome.tabs.onActivated.addListener(info => switches.set(info.windowId, activationCount(info.windowId) + 1));
chrome.windows.onRemoved.addListener(id => switches.delete(id));
chrome.webNavigation.onCommitted.addListener(d => {
  void ready.then(() => {
    if (d.frameId === 0 && approval?.tabId === d.tabId && approval.documentId !== d.documentId) {
      approval = undefined;
      state.notices = "Page changed. Request approval again.";
      void save();
    }
    if (prefs.takeover && guarded(d.tabId)) return monitor(d.tabId, true, d.frameId);
  }).catch(() => {});
});
chrome.webNavigation.onCreatedNavigationTarget.addListener(d => {
  void ready.then(async () => {
    if (!guarded(d.sourceTabId) && !state.owned.includes(d.sourceTabId)) return;
    const children = state.children[d.sourceTabId] ??= [];
    if (!children.includes(d.tabId)) children.push(d.tabId);
    await save();
  });
});
function removed(id: number) {
  revisions.delete(id);
  void ready.then(() => {
    if (approval?.tabId === id) {
      approval = undefined;
      state.notices = "";
      void save();
    }
    if (state.notices === "You took over tab " + id) state.notices = "";
    if (!state.stale.includes(id) && !guarded(id) && !state.owned.includes(id) && !state.stopped.includes(id) &&
        !Object.values(state.children).some(ids => ids.includes(id))) return;
    for (const [key, target] of Object.entries(state.targets)) if (target === id) delete state.targets[key];
    state.stale = state.stale.filter(t => t !== id);
    state.owned = state.owned.filter(t => t !== id);
    state.stopped = state.stopped.filter(t => t !== id);
    delete state.children[id];
    for (const ids of Object.values(state.children)) if (ids.includes(id)) ids.splice(ids.indexOf(id), 1);
    return save();
  });
}
chrome.tabs.onRemoved.addListener(removed);
chrome.tabs.onReplaced.addListener((_newId, oldId) => removed(oldId));
chrome.commands.onCommand.addListener(command => {
  if (command === "pause-agent") void ready.then(() => pause());
});
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg?.cmd === "bb-takeover" && sender.tab?.id != null) {
    const id = sender.tab.id;
    void ready.then(async () => {
      if (prefs.takeover && guarded(id)) await pause(id);
      respond({ ok: true });
    }).catch(() => respond({ ok: false }));
    return true;
  }
  if (msg?.cmd !== "bb-controls" || sender.url !== chrome.runtime.getURL("options.html")) return false;
  void ready.then(async () => {
    if (msg.action === "pause") await pause();
    if (msg.action === "resume" || msg.action === "resumeTab") {
      const single = msg.action === "resumeTab";
      const ids = single ? [msg.tabId] : [...new Set(Object.values(state.targets))].filter(id => !state.stopped.includes(id));
      const before = epoch;
      // Keep writes blocked while rearming. A newer human pause always wins.
      await Promise.all(ids.map(async id => {
        if (single && (!state.stopped.includes(id) || state.paused)) return;
        const version = revision(id);
        await monitor(id, false).catch(() => {});
        if (guarded(id) && prefs.takeover && !await monitor(id, true).catch(() => false)) {
          if (!state.stopped.includes(id)) state.stopped.push(id);
          return;
        }
        if (epoch === before && revision(id) === version) state.stopped = state.stopped.filter(t => t !== id);
      }));
      if (epoch === before && !single) state.paused = false;
      if (!state.paused) state.notices = state.stopped.length ? "Some tabs are still paused." : "";
      await save();
    }
    expireApproval();
    if (msg.action === "deny" && approval && !approval.approved && approval.id === msg.approvalId) {
      approval = undefined;
      state.notices = "Request declined.";
      await save();
    }
    if (msg.action === "approve" && approval && !approval.approved && msg.approvalId === approval.id) {
      approval.approved = true;
      state.notices = "Allowed once. Retry the operation within one minute.";
      approval.expires = Date.now() + 60_000;
      setTimeout(expireApproval, 60_001);
    }
    const ids = [...new Set([...state.stopped, ...Object.values(state.targets)])];
    const tabs = await Promise.all(ids.map(async id => {
      const tab = await chrome.tabs.get(id).catch(() => null);
      return { id, title: tab?.title ?? "Closed", paused: nowPaused(id) };
    }));
    badge();
    respond({ tabs, globalPause: state.paused, pending: approval && !approval.approved ? { id: approval.id, method: approval.method, site: approval.site, tabId: approval.tabId } : undefined, paused: state.paused || state.stopped.length > 0,
      notice: state.notices, active, counters: state.counters, prefs });
  }).catch(() => respond({ error: "Could not update agent controls" }));
  return true;
});
