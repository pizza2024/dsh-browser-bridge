import test from 'node:test'
import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { startPlugin, FakeExtension, RawWsClient, rawUpgrade, runTool, sleep } from './helpers/harness.mjs'

const PORTS = { base: 18901 }
let nextPort = PORTS.base
const port = () => nextPort++

const EXPECTED_TOOLS = [
  'browser_close_tab', 'browser_console', 'browser_eval', 'browser_extract', 'browser_frames',
  'browser_interact', 'browser_navigate', 'browser_network',
  'browser_reload_extension', 'browser_screenshot', 'browser_set_auto_attach',
  'browser_set_controlled_tabs', 'browser_set_human_mouse', 'browser_set_human_mouse_speed',
  'browser_status',
]

test('registers the full tool, command, and prompt surface', async (t) => {
  const plugin = await startPlugin(port())
  t.after(() => plugin.close())

  assert.deepEqual([...plugin.tools.keys()].sort(), EXPECTED_TOOLS)
  assert.deepEqual([...plugin.commands.keys()].sort(), [
    'browser-allow', 'browser-clear', 'browser-send', 'browser-status', 'browser-token',
  ])
  assert.equal(plugin.prompts.length, 1)
  assert.equal(plugin.prompts[0].name, 'browser-bridge')
  assert.match(plugin.prompts[0].text, /side panel/)
  assert.equal(plugin.token.length, 48)
})

test('HTTP health check enforces the token', async (t) => {
  const plugin = await startPlugin(port())
  t.after(() => plugin.close())

  const ok = await fetch(`http://127.0.0.1:${plugin.port}/hello?token=${plugin.token}`)
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { ok: true, version: 1 })

  const bad = await fetch(`http://127.0.0.1:${plugin.port}/hello?token=nope`)
  assert.equal(bad.status, 401)

  const missing = await fetch(`http://127.0.0.1:${plugin.port}/hello`)
  assert.equal(missing.status, 401)
})

test('WebSocket upgrade requires the token and rejects page origins', async (t) => {
  const plugin = await startPlugin(port())
  t.after(() => plugin.close())

  const noToken = await rawUpgrade(plugin.port)
  assert.match(noToken.status, /^HTTP\/1\.1 401/)
  noToken.socket.destroy()

  const wrongToken = await rawUpgrade(plugin.port, { path: '/bridge?token=wrong' })
  assert.match(wrongToken.status, /^HTTP\/1\.1 401/)
  wrongToken.socket.destroy()

  const pageOrigin = await rawUpgrade(plugin.port, { path: `/bridge?token=${plugin.token}`, origin: 'https://evil.example' })
  assert.match(pageOrigin.status, /^HTTP\/1\.1 403/)
  pageOrigin.socket.destroy()
})

test('an unauthenticated client cannot displace the connected extension', async (t) => {
  const plugin = await startPlugin(port())
  t.after(() => plugin.close())

  const extension = new FakeExtension(plugin.port, plugin.token)
  await extension.connect()
  t.after(() => extension.close())

  const attacker = await rawUpgrade(plugin.port)
  assert.match(attacker.status, /^HTTP\/1\.1 401/)
  attacker.socket.destroy()

  assert.equal(extension.ws.readyState, 1, 'the paired extension must stay connected')
  const status = JSON.parse(await runTool(plugin.tools, 'browser_status'))
  assert.equal(status.connected, true)
})

test('control tools stay gated until /browser-allow on', async (t) => {
  const plugin = await startPlugin(port())
  t.after(() => plugin.close())

  const extension = new FakeExtension(plugin.port, plugin.token)
  await extension.connect()
  t.after(() => extension.close())

  for (const [name, args] of [
    ['browser_eval', { expr: '1 + 1' }],
    ['browser_interact', { action: 'click', selector: '#go' }],
    ['browser_navigate', { action: 'goto', url: 'https://example.com' }],
  ]) {
    await assert.rejects(runTool(plugin.tools, name, args), /control is disabled/)
  }
  assert.equal(extension.commands().length, 0)

  const allowed = await plugin.commands.get('browser-allow').handler({ rawInput: 'on' })
  assert.equal(allowed.kind, 'success')

  await runTool(plugin.tools, 'browser_eval', { expr: '1 + 1' })
  assert.equal(extension.commands().at(-1).method, 'page.eval')
})

test('every tool dispatches its documented bridge method', async (t) => {
  const plugin = await startPlugin(port())
  t.after(() => plugin.close())

  const extension = new FakeExtension(plugin.port, plugin.token)
  await extension.connect()
  t.after(() => extension.close())
  await plugin.commands.get('browser-allow').handler({ rawInput: 'on' })

  const calls = [
    ['browser_extract', { kind: 'meta' }, 'page.extract'],
    ['browser_eval', { expr: 'document.title' }, 'page.eval'],
    ['browser_frames', {}, 'page.frames'],
    ['browser_interact', { action: 'click', selector: '#go' }, 'dom.interact'],
    ['browser_navigate', { action: 'goto', url: 'https://example.com' }, 'page.navigate'],
    ['browser_console', { limit: 5 }, 'page.console'],
    ['browser_network', { limit: 5 }, 'page.network'],
    ['browser_reload_extension', {}, 'extension.reload'],
    ['browser_set_human_mouse', { enabled: true }, 'extension.humanMouse'],
    ['browser_set_human_mouse_speed', { speed: 2 }, 'extension.humanMouseSpeed'],
    ['browser_set_controlled_tabs', { tabIds: [42] }, 'extension.controlledTabs'],
    ['browser_set_auto_attach', { enabled: true }, 'extension.autoAttach'],
    ['browser_close_tab', { tabId: 42 }, 'tabs.close'],
  ]

  for (const [name, args, method] of calls) {
    await runTool(plugin.tools, name, args)
    assert.equal(extension.commands().at(-1).method, method, `${name} should send ${method}`)
  }
})

test('screenshot writes a PNG and reports its metadata', async (t) => {
  const plugin = await startPlugin(port())
  t.after(() => plugin.close())

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const extension = new FakeExtension(plugin.port, plugin.token, {
    onCommand: (cmd) => cmd.method === 'page.screenshot'
      ? { data: png.toString('base64'), width: 800, height: 600 }
      : { ok: true },
  })
  await extension.connect()
  t.after(() => extension.close())

  const result = JSON.parse(await runTool(plugin.tools, 'browser_screenshot', {}))
  assert.equal(result.width, 800)
  assert.equal(result.height, 600)
  assert.equal(result.bytes, png.length)
  assert.ok((await stat(result.path)).isFile())
})

test('collected artifacts can be injected into the agent context', async (t) => {
  const plugin = await startPlugin(port())
  t.after(() => plugin.close())

  const extension = new FakeExtension(plugin.port, plugin.token)
  await extension.connect()
  t.after(() => extension.close())

  extension.notify('extraction', { kind: 'meta', title: 'Meta tags', data: { title: 'Example' } })
  await sleep(100)

  let injected = null
  const sent = await plugin.commands.get('browser-send').handler({
    agent: { inject: (message) => { injected = message } },
    rawInput: 'all',
  })
  assert.equal(sent.kind, 'success')
  assert.match(injected.content[0].text, /Meta tags/)

  const status = await plugin.commands.get('browser-status').handler({})
  assert.match(status.text, /Artifacts: 1/)

  await plugin.commands.get('browser-clear').handler({})
  const cleared = await plugin.commands.get('browser-status').handler({})
  assert.match(cleared.text, /Artifacts: 0/)
})

test('a timed-out command is removed from the queue', async (t) => {
  const plugin = await startPlugin(port(), { commandTimeoutMs: 150 })
  t.after(() => plugin.close())

  const silent = new FakeExtension(plugin.port, plugin.token)
  await silent.connect()
  silent.handle = (msg) => silent.received.push(msg) // accept the command, never answer
  t.after(() => silent.close())

  await assert.rejects(runTool(plugin.tools, 'browser_extract', { kind: 'text' }), /timed out after 150ms/)

  const fresh = new FakeExtension(plugin.port, plugin.token)
  await fresh.connect()
  t.after(() => fresh.close())
  await sleep(150)
  assert.equal(fresh.commands().length, 0, 'the stale command must not be replayed')
})

test('an aborted tool call never reaches the browser', async (t) => {
  const plugin = await startPlugin(port())
  t.after(() => plugin.close())

  const extension = new FakeExtension(plugin.port, plugin.token)
  await extension.connect()
  t.after(() => extension.close())

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    plugin.tools.get('browser_extract').execute({ kind: 'text' }, { signal: controller.signal }),
    /aborted/,
  )
  await sleep(100)
  assert.equal(extension.commands().length, 0)
})

test('disconnecting flips status and fails tools with a readable error', async (t) => {
  const plugin = await startPlugin(port())
  t.after(() => plugin.close())

  const extension = new FakeExtension(plugin.port, plugin.token)
  await extension.connect()
  extension.close()
  await sleep(100)

  const status = JSON.parse(await runTool(plugin.tools, 'browser_status'))
  assert.equal(status.connected, false)
  await assert.rejects(runTool(plugin.tools, 'browser_extract', { kind: 'text' }), /not connected/)
})

test('reassembles a message Chrome split into continuation frames', async (t) => {
  const plugin = await startPlugin(port())
  t.after(() => plugin.close())

  // Chrome fragments large outgoing WebSocket messages; the bridge must join
  // them or every big response (screenshots, wide extractions) times out.
  const client = new RawWsClient(plugin.port, plugin.token)
  await client.connect()
  t.after(() => client.close())

  client.sendText(JSON.stringify({ type: 'hello', token: plugin.token }))
  assert.equal((await client.next()).type, 'hello-ok')

  const blob = 'z'.repeat(200_000)
  const pending = runTool(plugin.tools, 'browser_extract', { kind: 'text' })
  const command = await client.next()
  assert.equal(command.type, 'command')

  client.sendText(JSON.stringify({ type: 'respond', id: command.id, result: { blob } }), { fragments: 4 })
  const output = await pending
  assert.equal(JSON.parse(output).blob.length, blob.length)
})

test('closing a tab needs control and an explicit tab id', async (t) => {
  const plugin = await startPlugin(port())
  t.after(() => plugin.close())

  const extension = new FakeExtension(plugin.port, plugin.token)
  await extension.connect()
  t.after(() => extension.close())

  await assert.rejects(
    runTool(plugin.tools, 'browser_close_tab', { tabId: 42 }),
    /control is disabled/,
  )

  await plugin.commands.get('browser-allow').handler({ rawInput: 'on' })
  await assert.rejects(
    runTool(plugin.tools, 'browser_close_tab', {}),
    /explicit tabId/,
  )
  assert.equal(extension.commands().length, 0, 'a bad close request must not reach the browser')

  await runTool(plugin.tools, 'browser_close_tab', { tabId: 42 })
  assert.equal(extension.commands().at(-1).method, 'tabs.close')
  assert.equal(extension.commands().at(-1).params.tabId, 42)
})
