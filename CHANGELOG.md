# Changelog

## 1.0.2 — Tab lifecycle

- New `browser_close_tab` tool: closes one controlled tab. It refuses to broadcast — a missing
  `tabId` is an error, not "close everything" — and requires control to be enabled.
- New auto-attach switch (`browser_set_auto_attach`, plus a side panel toggle): a tab opened from
  an attached tab, such as a `target="_blank"` link, joins the controlled set automatically. Only
  tabs whose opener is already attached qualify, so tabs the user opens stay the user's.
- `browser_status` now reports `autoAttachChildTabs`.

## 1.0.1 — Fixes found while driving a real browser

- Reassemble WebSocket continuation frames. Chrome splits a large outgoing message
  into a first frame plus continuation frames; the bridge only accepted single
  frames, so any response over the first-frame limit (wide extractions,
  screenshots) timed out.
- Forget a debugger session when Chrome drops it (`chrome.debugger.onDetach`), and
  re-attach once when a command reports "not attached". Previously one dropped
  session broke every later command until the extension was reloaded.
- Screenshots no longer hang on a tab Chrome is not compositing: bring the page
  forward, fall back to the renderer-only surface, cap each CDP attempt so a
  failure reads as an error, and give the tool a 30 s budget.
- Add a `node:test` regression that feeds a fragmented 200 KB message through the
  protocol.

## 1.0.0 — Initial public release

First public release of DSH Browser Bridge.

- DSH Host bundle with 13 `browser_*` tools and 5 `/browser-*` commands, zero external dependencies.
- Chrome MV3 extension: persistent background WebSocket, toolbar side panel, popup, DevTools panel,
  arbitrary tab/frame access through `chrome.debugger`.
- Structured extraction, console and network capture, screenshots, real CDP mouse and keyboard
  input, navigation, and multi-tab broadcast with an explicit controlled-tab whitelist.
- Optional human-like cursor with Bézier trajectory, easing, jitter, and click ripples.
- Security: token proven during the WebSocket upgrade, `http(s)://` page origins rejected, loopback
  only, agent control off by default.
- Fixes: unauthenticated upgrades can no longer displace the paired extension; timed-out and
  aborted commands are removed from the queue instead of executing later; failed socket writes keep
  the command queued; frame encoding handles payloads over 125 bytes; the unused `agents` host
  dependency is gone.
- Tests: `node:test` protocol suite covering token enforcement, hijack attempts, control gating,
  tool dispatch, timeouts, aborts, screenshots, artifacts, and disconnects.
