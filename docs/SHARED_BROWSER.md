# Sharing Chrome with an agent

Update both the server and the unpacked extension to 0.20.0. Reconnect your MCP client so it sees the new tool and instructions. No additional Chrome permissions are required.

## Use a page you already opened

Tell the agent which page you mean. For example, “I signed in on the Expenses tab. Fill the draft there and leave it for me to review.” You can switch to another tab immediately. If several tabs match, the agent should ask which one to use.

An agent can make these calls in order, using the actual ID returned by Chrome.

```js
tabs_list({short: true})
browser_task({action: "bind", tabId: 42})
snapshot({})
fill({selector: "#description", value: "Train ticket"})
snapshot({})
browser_task({action: "release"})
```

Binding leaves the tab in its window with its current document, history and unsaved state. Actions can change the page, scroll it or focus a field inside it. If you keep that tab visible, you will see those changes. Release leaves tabs open. After release, the next unbound call follows your default mode.

## Start new work

```js
browser_task({action: "start", taskId: "research", mode: "background"})
tab_new({taskId: "research", url: "https://example.org/"})
get_page_text({taskId: "research"})
browser_task({action: "status", taskId: "research"})
browser_task({action: "release", taskId: "research"})
```

Open the Browser Bridge popup to choose the default for new tasks.

| Mode | New tabs | Calls without a target |
| --- | --- | --- |
| Background | Chrome is asked to create an unfocused window. The bridge reuses it while unfocused and containing only agent-created tabs. | Require a target for page operations. |
| Shared | Open inactive tabs in your window. Site-opened links may select another tab there. | Require a target for page operations. |
| Foreground, the compatibility default | Use the original Chrome behavior. | Use the active tab for ordinary page operations. |

An explicit start or bind opts into protected work even with the foreground default. By default, the extension opens a blank tab, mutes it, then starts navigation. If Chrome cannot confirm the mute, the destination stays unloaded. Binding an existing tab leaves its audio setting alone. A separate window shares the browser profile, sign-in state and system clipboard. Choose `regularWindow:true` for a regular tab when working from an incognito window.

Each MCP client has a default task. To run parallel jobs, start or bind distinct names and include the matching `taskId` on each call. Put it on the outer `browser_batch`, once. A one-off explicit tab ID overrides a bound tab for that step. A successful `tab_new` changes the target for subsequent steps. Site-created children appear under `childTabIds` in status and leave the parent selected as the task target. Bind a child explicitly to follow it. After reconnecting a client, rediscover the target and bind again.

## Stay in control

- Use **Show** to bring a target forward. Simply viewing it is fine. Pointer presses, typing or wheel events in the monitored page normally pause work there. **Pause agent** pauses automation across tabs. You can assign a keyboard shortcut at `chrome://extensions/shortcuts`.
- After you take over a page, select **Resume** next to its title and tab ID. **Resume agent** clears a global pause and leaves individually paused tabs alone. The agent should take a fresh snapshot and verify the page before proceeding. Failed batches stay stopped. Actions already sent to the page may have taken effect.
- The badge shows **RUN** during protected work, **II** for pause and **!** for a pending approval. By default the popup asks before clipboard paste that uses the real clipboard, downloads through `download_resource`, activating coordinate input and foreground video export. **Allow once** permits a matching retry for one minute. It does not execute anything on its own. Choose **Decline** to discard a request. Only one request can be pending at a time. Tab-specific approvals apply to the current document. A full navigation, tab closure or extension worker restart invalidates them.
- Use standalone `tab_activate` only when the person asks to see the tab. It raises the window directly. Prefer `file_upload` for a file input. Real clipboard operations overwrite the shared clipboard.

## If an operation stops

A service worker restart preserves task bindings and pause states in Chrome session storage. A browser restart, extension reload or new MCP client session requires a fresh binding. Use the popup to check the connection and paused tabs. If you change the server port, save the new value in **Connection settings**.

With takeover detection on, protected input pauses if the extension cannot confirm its page monitor. Check for a browser dialog, an unresponsive page or a restricted URL. Resolve the problem and resume that tab. If you were typing during a slow page load, the agent should locate the newly opened tab with `tabs_list` and inspect it before continuing.

## Capture and recovery

Prefer a snapshot or page text. A viewport screenshot can capture the active tab of an unfocused window without raising it. Hidden tabs and advanced captures can require `allowDebugger:true`. Chrome may show a banner and resize windows. Temporary focus emulation can trigger page events. Short, standalone debugger uses can detach after eight idle seconds. Stateful features such as live network capture keep their sessions.

Protected tasks disable automatic covered-click escalation and script fallback by default. Explicit trusted input, deep inspection and other requested debugger features remain available.

| Result | Next step |
| --- | --- |
| `TARGET_REQUIRED` or `TARGET_LOST` | Identify and bind the intended tab again. A missing target never authorizes switching to the human's active tab. |
| `HUMAN_TAKEOVER` | Wait for human resume. Inspect the page again before acting. |
| `FOREGROUND_REQUIRED` | Read the reason. Wait for popup approval when requested, or choose a permitted inspection method. |
| `CAPTURE_CHANGED` or `FRAME_UNCONFIRMED` | Check the application state before requesting another image. Never repeat a submission to refresh an image. |

These conditions stop a batch even with `continueOnError`. Status includes browser-session counters for interruptions, blocked approval requests, debugger attachments, explicit tab activations and frame timeouts.

Takeover detection is best effort. It relies on events in scriptable frames and distinguishes expected trusted agent input by event details and timing. It cannot cover every page, native dialog, keyboard shortcut or simultaneous input. Site scripts, audio, permission prompts, page-triggered downloads and OS window management can still interrupt. Watch mode remains a separate feature for observing human activity.
