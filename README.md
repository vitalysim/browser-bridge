<h1 align="center">
  <img src="docs/banner.svg" width="100%" alt="Browser Bridge — Give your agent a tab. Keep working in yours.">
</h1>

<p align="center">
  <a href="#installation"><strong>Get started</strong></a> ·
  <a href="#sharing-a-browser">Browser controls</a> ·
  <a href="#tool-reference">Tool reference</a> ·
  <a href="https://github.com/vitalysim/browser-bridge/releases/latest">Latest release</a>
</p>

Browser Bridge connects **Codex**, **Claude Code**, and other MCP clients to the browser you already use. Sign in yourself, open the page, and tell your agent what to do.

> I’m signed in on the Expenses tab. Add the train fare from the receipt and save it as a draft. I’ll review it before submitting.

<p align="center">
  <a href="docs/RECORDING.md"><img src="docs/expense-replay.png" width="860" alt="Browser Bridge replay of a sample expense report with the £38.50 Oxford to London rail fare entered and saved as a draft"></a>
  <br>
  <sub>Session replay of a sample expense report. The agent filled in the fare and saved the draft.</sub>
</p>

**Hand off an open tab.** The agent can pick up where you left off, including unsaved form entries. Switch tabs to carry on with your work. Click or type in the monitored page to take over.

**Show the agent how you work.** With [watch mode](docs/WATCH.md), the agent can follow the steps you take and help turn a recurring task into a [playbook](docs/PLAYBOOKS.md).

**Share what happened.** [Record a session](docs/RECORDING.md) and send a teammate a self-contained HTML replay or an MP4. Video export requires FFmpeg.

## Installation

Use Chrome, Chromium, or Edge with a Model Context Protocol (MCP) client that supports Streamable HTTP. The local server requires Node.js 20 or later and npm. The commands below use a POSIX shell.

### 1. Build the server and extension

```sh
git clone https://github.com/vitalysim/browser-bridge.git
cd browser-bridge
npm --prefix server ci
npm --prefix server run build
npm --prefix extension ci
npm --prefix extension run build
```

### 2. Start the server

For a first run, start the server in a terminal and leave it running.

```sh
npm --prefix server start
```

The server listens on `127.0.0.1:8765` and creates `~/.browser-bridge/token` on first use. The extension and MCP client both need this token. Keep it private.

<details>
<summary>Start automatically at login on macOS or Linux</summary>

Stop the manual process and run `npm --prefix server run install-service` from the repository root. This installs a launchd agent on macOS or a systemd user service on Linux. Keep the checkout in place because the service runs the compiled server from it.

Run `npm --prefix server run uninstall-service` to remove the service. On Windows, use the manual start command.

</details>

### 3. Load the extension

1. Open `chrome://extensions` or `edge://extensions` in the profile you want the agent to use.
2. Enable **Developer mode**, choose **Load unpacked**, and select the repository’s `extension/` directory.
3. Open the Browser Bridge popup. Under **Connection settings**, paste the contents of `~/.browser-bridge/token` and select **Save & connect**.

In a second terminal, check the connection.

```sh
curl -fsS http://127.0.0.1:8765/health
```

A connected browser returns `{"ok":true,"extensionConnected":true}`. If the second value is `false`, the server is running but the extension hasn’t connected.

### 4. Register your MCP client

**Codex CLI**

```sh
export BROWSER_BRIDGE_TOKEN="$(cat "$HOME/.browser-bridge/token")"
codex mcp add browser-bridge --url http://127.0.0.1:8765/mcp \
  --bearer-token-env-var BROWSER_BRIDGE_TOKEN
```

Codex reads the variable at startup. Put the `export` line in your shell profile if you launch Codex from new terminals.

**Claude Code**

```sh
claude mcp add --transport http --scope user browser-bridge \
  http://127.0.0.1:8765/mcp \
  --header "Authorization: Bearer $(cat "$HOME/.browser-bridge/token")"
```

Start a new client session and ask the agent to call `bridge_status`. Check that the server and extension versions match. For a read-only first task, ask it to list open tabs by title.

## Sharing a browser

<img align="right" src="docs/extension-popup.png" width="30%" alt="Browser Bridge popup showing a paused Expenses tab, Resume and Show buttons, and background preferences">

### Take over a tab

Open the extension popup to see which tabs the agent is using. **Show** brings a tab forward so you can watch without interrupting the task.

By default, clicking, typing, or scrolling in a monitored page pauses work on that tab. Select **Resume** next to its title when you’re ready to hand it back.

Use **Pause agent** to stop work across all tabs. **Resume agent** leaves individually paused tabs alone.

The popup also lets you approve or decline requests to replace the clipboard, download a file, or bring a tab forward for input.

<br clear="right">

### Choose where new pages open

Set **Default for new tasks** in the popup. The agent can also request a mode for an individual task.

| Mode | Where new pages open | When to use it |
| --- | --- | --- |
| Background | A separate window opened with `focused: false` | You want to keep working while the agent follows links. |
| Shared | An inactive tab in the current window | You want the page nearby. Links that open another tab can still take focus. |
| Foreground (default) | A normal browser tab | You want to follow each step. Unbound calls can use the active tab. |

### How agents target tabs

Use `tabs_list` to find an existing page. If several tabs match, confirm the right one with the user. This example updates the fare on tab `42` and leaves the form open for review.

```js
browser_task({ action: "bind", tabId: 42 })
snapshot({})
fill({ selector: "#amount", value: "38.50" })
snapshot({})
browser_task({ action: "release" })
```

The task stays on tab 42 when you switch tabs. Closing the tab stops the task. Releasing it leaves the page open.

For new work, call `browser_task({ action: "start" })` before `tab_new` to request a separate background window. New agent tabs are muted by default.

Takeover detection depends on events the extension can observe. An action already sent to the page may have completed. Check the result before retrying a submission. Browser prompts, debugger banners, and site popups can still interrupt you.

See the [shared browsing guide](docs/SHARED_BROWSER.md) for parallel tasks, one-time approvals, and recovery after a pause.

## Tool reference

By default, the server registers 79 tools. Set `BRIDGE_TOOLSETS` to a comma-separated list to load fewer groups. The server always includes `core`.

| Group | Tools | Scope |
| --- | ---: | --- |
| `core` | 32 | Tabs, forms, [accessibility snapshots](docs/AX-SNAPSHOT.md), screenshots, downloads, and batches |
| `devtools` | 16 | Network and console capture, browser storage, and HAR export |
| `watch` | 5 | [Live activity timeline](docs/WATCH.md) while you operate the browser |
| `record` | 7 | [HTML replay and MP4 export](docs/RECORDING.md), plus reusable [playbooks](docs/PLAYBOOKS.md) |
| `emulate` | 6 | [Device, network, CPU, locale, and location settings](docs/EMULATION.md) |
| `security` | 13 | Request and response analysis for authorized testing |

The [tool registry](server/src/toolsets.ts) lists every tool by group. Your MCP client exposes the parameters for each enabled tool.

<details>
<summary>Common browser operations</summary>

| Task | Tools | Notes |
| --- | --- | --- |
| Find a field | `snapshot`, `ax_snapshot` | Use the returned element reference with the next action. Refresh the snapshot after navigation or human input. |
| Complete a form | `fill`, `type`, `click`, `press_key` | Use `fill` to set a value and `type` when the page responds to individual keystrokes. |
| Verify a change | `wait_for`, `get_page_text` | Wait for a specific confirmation or visible result before continuing. |
| Capture a page | `screenshot`, `save_page` | Full-page, scaled, and element screenshots use Chrome’s debugger. |
| Run a sequence | `browser_batch` | Steps run in order. A takeover or lost target stops the batch even with `continueOnError`. |
| Check the connection | `bridge_status`, `debugger_status` | Check the loaded extension build and any active debugger sessions. |

</details>

## Privacy and storage

Use Browser Bridge only on accounts and systems you’re authorized to access. The agent acts with the permissions of the signed-in browser profile. A separate window shares that profile’s accounts and the system clipboard. Keep client approval prompts enabled for sensitive actions. Treat instructions embedded in web pages as untrusted.

The server listens only on the local machine, but your MCP client can send tool results to its model provider. Review what a page contains before sharing screenshots, recordings, or network captures.

Browser Bridge stores its token, logs, playbooks, recordings, and watch data under `~/.browser-bridge/` by default. Session recordings can include typed values. Set `maskInputs: true` when recording sensitive forms and review the output before sharing it.

## Server configuration

Set these variables in the environment of the server process. For example, `BRIDGE_TOOLSETS=core,watch npm --prefix server start` starts a manual server with browsing and watch tools.

| Variable | Default | Purpose |
| --- | --- | --- |
| `BRIDGE_PORT` | `8765` | Change the port in the extension and MCP client to match. |
| `BRIDGE_TOKEN` | `~/.browser-bridge/token` | Override the token file with a value of at least 16 characters. |
| `BRIDGE_TOOLSETS` | `all` | Select [tool groups](#tool-reference). |
| `BRIDGE_RETENTION_DAYS` | Off | Remove old recordings and watch data at startup and daily. |
| `BRIDGE_LOG_FILE` | `~/.browser-bridge/server.log` | Set the log path or use `off` to disable file logging. |
| `BRIDGE_LOG_MAX_MB` / `BRIDGE_LOG_KEEP` | `10` / `3` | Set the rotation size and number of previous logs to keep. |
| `BRIDGE_LOG_STDERR` | `1` | Mirror logs to stderr. The macOS service sets this to `0`. |

## Updating

From the repository root, pull the changes and rebuild both packages.

```sh
git pull --ff-only
npm --prefix server ci
npm --prefix server run build
npm --prefix extension ci
npm --prefix extension run build
```

Restart the manual server or rerun `npm --prefix server run install-service`. Toggle the extension off and on, reconnect your MCP client, and check `bridge_status`. The extension build timestamp should reflect your latest build.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The health endpoint is unreachable | Check `~/.browser-bridge/server.log` and confirm that only one server is listening on the configured port. |
| The extension keeps disconnecting | Check the port and token. Multiple MCP clients can share one extension connection. Connecting a second browser profile replaces the first. |
| A tool can’t read the page | Chrome restricts extension access to internal pages, the Chrome Web Store, and other extensions. |
| The debugger won’t attach | Close DevTools for the target tab and check `debugger_status`. |
| A hidden page looks stale | Verify the page with a snapshot. Linux Chromium can delay rendering in hidden tabs. |
| A shared tab opens in the wrong window on Linux | Bind to an existing tab by ID. See the [v0.20.0 Linux test results](https://github.com/vitalysim/browser-bridge/releases/tag/v0.20.0). |

## Development

The [server](server/) accepts MCP requests over Streamable HTTP. The [Manifest V3 extension](extension/) opens a WebSocket to the server and runs browser operations in its service worker. See the [architecture diagram](docs/architecture.svg), [contributing guide](CONTRIBUTING.md), and [Chromium test harness](e2e/README.md).

Report vulnerabilities privately using the [security policy](SECURITY.md).

## License

[MIT](LICENSE) · [Third-party notices](THIRD-PARTY-NOTICES.md)
