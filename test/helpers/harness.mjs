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

/** Encode one masked client frame. */
function clientFrame(opcode, fin, payload) {
  const len = payload.length
  const header = []
  header.push((fin ? 0x80 : 0x00) | opcode)
  if (len < 126) {
    header.push(0x80 | len)
  } else if (len < 65536) {
    header.push(0x80 | 126, (len >> 8) & 0xff, len & 0xff)
  } else {
    header.push(0x80 | 127)
    const big = BigInt(len)
    for (let i = 7; i >= 0; i--) header.push(Number((big >> BigInt(i * 8)) & 0xffn))
  }
  const mask = [0x12, 0x34, 0x56, 0x78]
  for (const byte of mask) header.push(byte)
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4]
  return Buffer.concat([Buffer.from(header), masked])
}

/**
 * A raw WebSocket client used to exercise framing the browser does and the
 * standard Node client does not, such as fragmenting a large message.
 */
export class RawWsClient {
  constructor(port, token) {
    this.port = port
    this.token = token
    this.socket = null
    this.inbox = []
    this.pending = []
    this.buffer = Buffer.alloc(0)
    this.fragments = null
  }

  connect() {
    return new Promise((resolve, reject) => {
      const socket = net.connect(this.port, '127.0.0.1')
      this.socket = socket
      let handshake = ''
      const onData = (chunk) => {
        if (!this.upgraded) {
          handshake += chunk.toString('latin1')
          const end = handshake.indexOf('\r\n\r\n')
          if (end === -1) return
          const status = handshake.split('\r\n')[0]
          if (!/ 101 /.test(status)) { reject(new Error(`upgrade failed: ${status}`)); return }
          this.upgraded = true
          socket.off('data', onData)
          const rest = Buffer.from(handshake.slice(end + 4), 'latin1')
          socket.on('data', (next) => this.feed(next))
          if (rest.length > 0) this.feed(rest)
          resolve()
          return
        }
      }
      socket.on('data', onData)
      socket.on('error', reject)
      const key = Buffer.from(`raw-${Date.now()}`).toString('base64')
      socket.write(
        `GET /bridge?token=${encodeURIComponent(this.token)} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${this.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      )
    })
  }

  feed(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    for (;;) {
      const b = this.buffer
      if (b.length < 2) return
      const fin = (b[0] & 0x80) !== 0
      const opcode = b[0] & 0x0f
      let len = b[1] & 0x7f
      let offset = 2
      if (len === 126) {
        if (b.length < 4) return
        len = b.readUInt16BE(2)
        offset = 4
      } else if (len === 127) {
        if (b.length < 10) return
        len = Number(b.readBigUInt64BE(2))
        offset = 10
      }
      if (b.length < offset + len) return
      const payload = b.slice(offset, offset + len)
      this.buffer = b.slice(offset + len)
      if (opcode === 0x8) { this.close(); return }
      if (opcode === 0x9 || opcode === 0xA) continue
      if (opcode === 0x0) {
        this.fragments.push(payload)
        if (fin) { this.deliver(Buffer.concat(this.fragments)); this.fragments = null }
        continue
      }
      if (!fin) { this.fragments = [payload]; continue }
      this.deliver(payload)
    }
  }

  deliver(payload) {
    const msg = JSON.parse(payload.toString('utf8'))
    const waiting = this.pending.shift()
    if (waiting) waiting(msg)
    else this.inbox.push(msg)
  }

  next(timeoutMs = 3000) {
    if (this.inbox.length > 0) return Promise.resolve(this.inbox.shift())
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('raw client timeout')), timeoutMs)
      this.pending.push((msg) => { clearTimeout(timer); resolve(msg) })
    })
  }

  sendText(text, { fragments = 1 } = {}) {
    const payload = Buffer.from(text, 'utf8')
    if (fragments <= 1) {
      this.socket.write(clientFrame(0x1, true, payload))
      return
    }
    const size = Math.ceil(payload.length / fragments)
    for (let i = 0; i < fragments; i++) {
      const slice = payload.slice(i * size, Math.min(payload.length, (i + 1) * size))
      this.socket.write(clientFrame(i === 0 ? 0x1 : 0x0, i === fragments - 1, slice))
    }
  }

  close() {
    if (this.socket) { try { this.socket.destroy() } catch { /* ignore */ } this.socket = null }
  }
}


/** Invoke a registered tool with a normal (not aborted) signal. */
export function runTool(tools, name, args = {}) {
  const def = tools.get(name)
  if (!def) throw new Error(`tool ${name} is not registered`)
  return def.execute(args, { signal: new AbortController().signal })
}
