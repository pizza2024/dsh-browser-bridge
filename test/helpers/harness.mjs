/**
 * Test helpers: a mock DSH Host context and a fake Chrome extension that speaks
 * the bridge's WebSocket protocol. No Chrome and no DSH installation required.
 */

import net from 'node:net'

export function createContext() {
  const tools = new Map()
  const commands = new Map()
  const records = new Map()
  const prompts = []
  const cleanups = []
  const logs = []

  const ctx = {
    tools: { register: (def) => tools.set(def.name, def) },
    commands: { register: (def) => commands.set(def.name, def) },
    systemPrompt: { section: (section) => prompts.push(section) },
    credentials: {
      async readRecord(key) { return records.get(key) ?? null },
      async modifyRecord(key, fn) { const value = fn(); records.set(key, value); return value },
    },
    logger: {
      info: (m) => logs.push(`info: ${m}`),
      warn: (m) => logs.push(`warn: ${m}`),
      error: (m) => logs.push(`error: ${m}`),
    },
    effect(fn) {
      const cleanup = fn()
      cleanups.push(cleanup)
      return () => {}
    },
  }

  return { ctx, tools, commands, records, prompts, logs, cleanups }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export const TOKEN_KEY = 'dsh-browser-bridge/bridge-token'

/** Load the plugin into a fresh mock context and wait until it is listening. */
export async function startPlugin(port, config = {}) {
  const mod = await import('../../index.js')
  const env = createContext()
  mod.apply(env.ctx, { port, ...config })

  let token = null
  for (let i = 0; i < 200; i++) {
    const record = env.records.get(TOKEN_KEY)
    if (record?.payload?.token) { token = record.payload.token; break }
    await sleep(10)
  }
  if (!token) throw new Error('bridge token was never persisted')

  for (let i = 0; i < 200; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/hello?token=${token}`)
      if (res.ok) break
    } catch { /* not listening yet */ }
    await sleep(10)
  }

  return {
    ...env,
    port,
    token,
    close() { for (const cleanup of env.cleanups) cleanup() },
  }
}

/** A fake extension: holds the WebSocket and answers commands. */
export class FakeExtension {
  constructor(port, token, { onCommand } = {}) {
    this.port = port
    this.token = token
    this.onCommand = onCommand ?? ((cmd) => ({ ok: true, echo: cmd.method, params: cmd.params }))
    this.received = []
    this.ws = null
  }

  async connect() {
    const ws = new WebSocket(`ws://127.0.0.1:${this.port}/bridge?token=${encodeURIComponent(this.token)}`)
    this.ws = ws
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('connect timeout')), 3000)
      ws.onopen = () => { clearTimeout(timer); resolve() }
      ws.onerror = () => { clearTimeout(timer); reject(new Error('websocket error')) }
    })
    const helloOk = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('hello-ok timeout')), 3000)
      ws.onmessage = (event) => {
        const msg = JSON.parse(event.data)
        this.received.push(msg)
        if (msg.type === 'hello-ok') { clearTimeout(timer); resolve(msg) }
      }
    })
    ws.send(JSON.stringify({ type: 'hello', token: this.token }))
    const reply = await helloOk
    ws.onmessage = (event) => this.handle(JSON.parse(event.data))
    return reply
  }

  handle(msg) {
    this.received.push(msg)
    if (msg.type !== 'command') return
    const result = this.onCommand(msg)
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify({ type: 'respond', id: msg.id, result }))
    }
  }

  notify(event, data) {
    this.ws.send(JSON.stringify({ type: 'notify', event, data }))
  }

  commands() {
    return this.received.filter((msg) => msg.type === 'command')
  }

  close() {
    if (this.ws) { try { this.ws.close() } catch { /* ignore */ } this.ws = null }
  }
}

/** Send a raw HTTP upgrade request, bypassing the WebSocket client. */
export function rawUpgrade(port, { path = '/bridge', origin } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    let data = ''
    socket.on('connect', () => {
      const key = Buffer.from(`test-${Date.now()}`).toString('base64')
      let request = `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n`
      if (origin) request += `Origin: ${origin}\r\n`
      socket.write(request + '\r\n')
    })
    const finish = (status) => { resolve({ status, data, socket }) }
    socket.on('data', (chunk) => {
      data += chunk.toString('latin1')
      if (data.includes('\r\n\r\n')) finish(data.split('\r\n')[0])
    })
    socket.on('error', () => finish('ERROR'))
    socket.setTimeout(3000, () => finish('TIMEOUT'))
  })
}

export { sleep }

/** Invoke a registered tool with a normal (not aborted) signal. */
export function runTool(tools, name, args = {}) {
  const def = tools.get(name)
  if (!def) throw new Error(`tool ${name} is not registered`)
  return def.execute(args, { signal: new AbortController().signal })
}
