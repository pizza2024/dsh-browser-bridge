/**
 * Agent-facing `browser_*` tools. Each tool dispatches a command to the Chrome
 * extension's background service worker through the bridge and returns a string
 * result. Control tools are gated behind the user's "allow control" switch.
 * Most tools accept a `tabId` to target any tab; otherwise the tab selected in
 * the extension popup (or the active tab) is used.
 */

import { writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CONTROL_DISABLED = 'browser control is disabled; ask the user to run /browser-allow on (or enable it in the plugin config)'

const TAB_ID = {
  type: 'integer',
  description: 'Target tab id (must be in the controlled set; see browser_status controlledTabIds). Omit to target the whole controlled set: 1 tab returns a single result, multiple tabs return a broadcast array.',
}

const FRAME_ID = {
  type: 'string',
  description: 'Frame id to target (see browser_frames). Defaults to the main frame.',
}

function fmt(value) {
  if (value === undefined || value === null) return String(value)
  if (typeof value === 'string') return value
  return JSON.stringify(value, null, 2)
}

const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

export function registerTools(ctx, bridge) {
  ctx.tools.register({
    name: 'browser_status',
    description: 'Check the local browser bridge: connection state, the current page, and open tabs.',
    parameters: {},
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute() {
      return fmt(bridge.status())
    },
  })

  ctx.tools.register({
    name: 'browser_extract',
    description: 'Extract structured information from a page in the connected Chrome browser. Use `kind` to choose what to read and `selector` to narrow it.',
    parameters: {
      kind: {
        type: 'string',
        required: true,
        description: 'What to extract: elements (by selector), links, images, headings, forms, tables, meta, openGraph, jsonld, or text (visible body text).',
      },
      selector: { type: 'string', description: 'CSS selector to narrow the extraction. Required for kind "elements"; optional otherwise.' },
      limit: { type: 'integer', description: 'Maximum number of items to return. Default 50.' },
      tabId: TAB_ID,
      frameId: FRAME_ID,
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const result = await bridge.call('page.extract', args, { signal: exec.signal })
      return fmt(result)
    },
  })

  ctx.tools.register({
    name: 'browser_eval',
    description: 'Evaluate a JavaScript expression in a page and return its JSON-serializable value. This is a general read/write primitive and requires the user to have enabled browser control.',
    parameters: {
      expr: { type: 'string', required: true, description: 'JavaScript expression to evaluate in the page context.' },
      tabId: TAB_ID,
      frameId: FRAME_ID,
    },
    output: textOutput,
    async execute(args, exec) {
      if (!bridge.allowControl()) throw new Error(CONTROL_DISABLED)
      const result = await bridge.call('page.eval', args, { signal: exec.signal })
      return fmt(result)
    },
  })

  ctx.tools.register({
    name: 'browser_frames',
    description: 'List the frames in the target tab (main frame and child iframes), with their ids for cross-frame operations.',
    parameters: {
      tabId: TAB_ID,
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const result = await bridge.call('page.frames', args || {}, { signal: exec.signal })
      return fmt(result)
    },
  })

  ctx.tools.register({
    name: 'browser_interact',
    description: 'Operate a page like a real mouse and keyboard (Chrome DevTools Protocol real input). Actions: click (left/right/middle, single/double), hover (move mouse over an element without clicking), move (move mouse to a point), drag (press-move-release), fill (set an input value), press (keyboard keys), scroll (to a selector or wheel delta), or wait (for a selector or condition). Requires the user to have enabled browser control.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: 'Interaction: "click" (by selector or x/y), "hover" (move mouse over selector/x-y, no click), "move" (move mouse to selector/x-y), "drag" (from/to), "fill" (set an input value), "press" (keyboard keys), "scroll" (to selector or wheel deltaY), or "wait" (for a selector or condition).',
      },
      selector: { type: 'string', description: 'CSS selector target for click/hover/move/fill/scroll/wait; for "drag" it is the start point when `from` is omitted.' },
      value: { type: 'string', description: 'Text to fill, for action "fill".' },
      keys: { type: 'string', description: 'Keys to press, for action "press" (e.g. "Enter" or "Control+a").' },
      x: { type: 'integer', description: 'Viewport x coordinate for click/hover/move/scroll; for "drag" it is the end x when `to` is omitted.' },
      y: { type: 'integer', description: 'Viewport y coordinate for click/hover/move/scroll; for "drag" it is the end y when `to` is omitted.' },
      button: { type: 'string', description: 'Mouse button for action "click": left, right, or middle. Default left.' },
      clickCount: { type: 'integer', description: 'Click count for action "click": 1 or 2. Default 1.' },
      from: { type: 'string', description: 'CSS selector for the drag start point (action "drag").' },
      to: { type: 'string', description: 'CSS selector for the drag end point (action "drag").' },
      deltaY: { type: 'integer', description: 'Vertical wheel delta in pixels for action "scroll" (positive scrolls down).' },
      steps: { type: 'integer', description: 'Interpolation steps for mouse movement (hover/move/drag). Default 12.' },
      timeoutMs: { type: 'integer', description: 'Timeout in milliseconds for action "wait". Default 5000.' },
      tabId: TAB_ID,
    },
    output: textOutput,
    async execute(args, exec) {
      if (!bridge.allowControl()) throw new Error(CONTROL_DISABLED)
      const result = await bridge.call('dom.interact', args, { signal: exec.signal })
      return fmt(result)
    },
  })

  ctx.tools.register({
    name: 'browser_navigate',
    description: 'Navigate or open tabs and windows. Actions: goto (navigate a tab to a URL and bring it to front), newtab (open a URL in a new foreground tab), newwindow (open a URL in a new focused window), reload, back, forward, or activate (bring a tab to front). Requires the user to have enabled browser control.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: 'Navigation: "goto" (needs url), "newtab" (needs url, opens a new foreground tab), "newwindow" (needs url, opens a new focused window), "reload", "back", "forward", or "activate" (brings a tab to front).',
      },
      url: { type: 'string', description: 'Destination URL for action "goto"/"newtab"/"newwindow".' },
      tabId: TAB_ID,
    },
    output: textOutput,
    async execute(args, exec) {
      if (!bridge.allowControl()) throw new Error(CONTROL_DISABLED)
      const result = await bridge.call('page.navigate', args, { signal: exec.signal })
      return fmt(result)
    },
  })

  ctx.tools.register({
    name: 'browser_network',
    description: 'List recent network requests observed for the target tab (captured by the background service worker via the Chrome debugger).',
    parameters: {
      limit: { type: 'integer', description: 'Maximum number of requests to return. Default 50.' },
      tabId: TAB_ID,
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const result = await bridge.call('page.network', args || {}, { signal: exec.signal })
      return fmt(result)
    },
  })

  ctx.tools.register({
    name: 'browser_console',
    description: 'Read recent console messages and exceptions from the target tab (uses the Chrome debugger).',
    parameters: {
      limit: { type: 'integer', description: 'Maximum number of messages to return. Default 100.' },
      level: { type: 'string', description: 'Filter by level: log, warning, error, info, debug. Omit for all.' },
      tabId: TAB_ID,
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const result = await bridge.call('page.console', args || {}, { signal: exec.signal })
      return fmt(result)
    },
  })

  ctx.tools.register({
    name: 'browser_screenshot',
    description: 'Capture a screenshot of the target tab and save it to a local PNG file. Returns the file path (uses the Chrome debugger).',
    parameters: {
      fullPage: { type: 'boolean', description: 'Capture the full page height. Default false (viewport only).' },
      tabId: TAB_ID,
    },
    output: textOutput,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      // Screenshots legitimately take longer than ordinary commands, and the
      // extension needs room to try the compositor and renderer paths in turn.
      const shot = await bridge.call('page.screenshot', args || {}, { signal: exec.signal, timeoutMs: 30_000 })
      if (!shot || typeof shot.data !== 'string') return fmt(shot)
      const dir = join(tmpdir(), 'dsh-browser-bridge')
      await mkdir(dir, { recursive: true })
      const file = join(dir, `screenshot-${Date.now()}.png`)
      await writeFile(file, Buffer.from(shot.data, 'base64'))
      return fmt({ path: file, width: shot.width, height: shot.height, bytes: Buffer.byteLength(shot.data, 'base64') })
    },
  })

  ctx.tools.register({
    name: 'browser_reload_extension',
    description: 'Reload the Chrome browser bridge extension. The extension reloads itself and reconnects automatically; use after editing extension files. The connection drops briefly and comes back.',
    parameters: {},
    output: textOutput,
    async execute(args, exec) {
      const result = await bridge.call('extension.reload', {}, { signal: exec.signal, timeoutMs: 5000 })
      return fmt(result)
    },
  })

  ctx.tools.register({
    name: 'browser_set_human_mouse',
    description: 'Enable or disable the visual human-like mouse cursor in the Chrome extension: a simulated cursor element that moves along a human-like trajectory, with a click ripple. When disabled, mouse movement is the plain linear path with no visual cursor.',
    parameters: {
      enabled: { type: 'boolean', required: true, description: 'True to enable the simulated human mouse, false to disable it.' },
    },
    output: textOutput,
    async execute(args, exec) {
      const result = await bridge.call('extension.humanMouse', args, { signal: exec.signal })
      return fmt(result)
    },
  })

  ctx.tools.register({
    name: 'browser_set_human_mouse_speed',
    description: 'Set the movement speed of the simulated human-like mouse cursor (1.0 is natural; higher is faster, lower is slower). Range 0.5 – 2.5.',
    parameters: {
      speed: { type: 'number', required: true, description: 'Speed multiplier, 0.5 – 2.5. Default 1.0.' },
    },
    output: textOutput,
    async execute(args, exec) {
      const result = await bridge.call('extension.humanMouseSpeed', args, { signal: exec.signal })
      return fmt(result)
    },
  })

  ctx.tools.register({
    name: 'browser_close_tab',
    description: 'Close one tab. The tab must be in the controlled set, and browser control must be enabled. Unlike other tools this never broadcasts: an omitted tabId is an error, not "close everything".',
    parameters: {
      tabId: {
        type: 'integer',
        required: true,
        description: 'Tab id to close; see browser_status. It must be in the controlled set.',
      },
    },
    output: textOutput,
    async execute(args, exec) {
      if (!bridge.allowControl()) throw new Error(CONTROL_DISABLED)
      if (!Number.isInteger(args && args.tabId)) throw new Error('browser_close_tab needs an explicit tabId')
      const result = await bridge.call('tabs.close', args, { signal: exec.signal })
      return fmt(result)
    },
  })

  ctx.tools.register({
    name: 'browser_set_auto_attach',
    description: 'Control whether a tab opened from an attached tab (a target="_blank" link or window.open) joins the controlled set automatically. Only tabs whose opener is already attached are auto-attached; tabs the user opens directly are never touched.',
    parameters: {
      enabled: { type: 'boolean', required: true, description: 'True to auto-attach tabs opened from attached tabs, false to require explicit attachment.' },
    },
    output: textOutput,
    async execute(args, exec) {
      const result = await bridge.call('extension.autoAttach', args, { signal: exec.signal })
      return fmt(result)
    },
  })

  ctx.tools.register({
    name: 'browser_set_controlled_tabs',
    description: 'Set the whitelist of tabs the agent may control. Tab ids come from the browser_status tabs list. Uncontrolled tabs are left for the user. Commands without an explicit tabId are broadcast to every controlled tab.',
    parameters: {
      tabIds: {
        type: 'array',
        required: true,
        items: { type: 'integer' },
        description: 'Tab ids to allow controlling (the complete list; pass [] to clear).',
      },
    },
    output: textOutput,
    async execute(args, exec) {
      const result = await bridge.call('extension.controlledTabs', args, { signal: exec.signal })
      return fmt(result)
    },
  })
}
