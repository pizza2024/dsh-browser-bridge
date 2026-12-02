# Browser bridge

Connect a companion Chrome extension (toolbar side panel) so DeepSeek Harness agents can read and
control the tabs you attach, and so you can collect page extractions and element selections back
into DSH.

## What it does

- Runs a localhost-only bridge (default port `8787`) with a per-install pairing token that is
  checked before the WebSocket handshake and persisted across restarts.
- Registers 15 agent tools: `browser_status`, `browser_extract`, `browser_eval`,
  `browser_interact`, `browser_navigate`, `browser_frames`, `browser_network`, `browser_console`,
  `browser_screenshot`, `browser_close_tab`, `browser_set_controlled_tabs`,
  `browser_set_auto_attach`, `browser_set_human_mouse`, `browser_set_human_mouse_speed`,
  `browser_reload_extension`.
- Registers 5 human slash commands: `/browser-status`, `/browser-token`, `/browser-send`,
  `/browser-clear`, `/browser-allow`.

## Setup

1. Load the unpacked `chrome-extension/` directory from this package in `chrome://extensions`
   (Developer mode).
2. Click the extension's toolbar icon to open the side panel.
3. Run `/browser-token` in DSH, paste the token into the side panel, and click **Connect**.
4. Tick the tabs the agent may use, or let it call `browser_set_controlled_tabs`.

## Using it

- Use the side panel to push a page extraction or a selected element to DSH as an artifact, then run
  `/browser-send all` to hand it to the agent — or let the agent call `browser_extract` /
  `browser_status` directly.
- To let the agent operate pages, run `/browser-allow on`. Until then `browser_eval`,
  `browser_interact`, and `browser_navigate` fail with a control-disabled error.
- Commands only reach attached tabs. With several attached, a command without `tabId` broadcasts and
  returns an array of per-tab results.

## WebSocket protocol

`ws://127.0.0.1:<port>/bridge?token=<token>` — a JSON text protocol:

| Direction | Message |
|---|---|
| client → server | `{ type: 'hello', token, pageInfo?, tabs? }` |
| server → client | `{ type: 'hello-ok', commandTimeoutMs }` or `{ type: 'error', error }` |
| server → client | `{ type: 'command', id, method, params }` |
| client → server | `{ type: 'respond', id, result?, error? }` |
| client → server | `{ type: 'notify', event, data }` |

`notify` events: `connected`, `disconnected`, `selection`, `extraction`, `navigated`. Upgrades from
`http(s)://` page origins are rejected, and an unauthenticated upgrade never displaces the paired
connection. `GET /hello?token=…` is an HTTP token/health check.

## Config

| Field | Default | Meaning |
|---|---|---|
| `port` | `8787` | Loopback port for the bridge |
| `commandTimeoutMs` | `10000` | Timeout for one browser command |
| `maxArtifactBytes` | `524288` | Upper bound on one collected artifact |
| `allowControlDefault` | `false` | Whether agent control starts enabled |

## Limitations

- Chrome refuses a second debugger client on a tab, so DevTools must be closed on the tab the agent
  drives; the extension maps that failure to an actionable message. The extension's own DevTools
  panel uses `chrome.devtools.inspectedWindow` and keeps working for manual extract/select, but the
  agent tools cannot attach to that same tab while it is open.
- `chrome://` pages cannot be operated.
- Console, network, and screenshots attach `chrome.debugger` on demand, so Chrome shows a
  "started debugging" banner while they run.
- Commands that already reached the browser cannot be recalled; cancelling removes queued work only.

## Security

The bridge binds `127.0.0.1` only and requires a random per-install token, proven before the
WebSocket handshake. Page content is external, untrusted data and is never treated as instructions.
Agent control is off by default.
