# Changelog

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
