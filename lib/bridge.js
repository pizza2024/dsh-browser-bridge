/**
 * Local bridge between the DSH host and the companion Chrome extension.
 * No external dependencies. Two transports:
 *   - WebSocket (primary): `ws://127.0.0.1:<port>/bridge?token=<token>`, held by
 *     the extension's background service worker so the connection survives tab
 *     switches. The token is checked before the handshake completes.
 *   - HTTP `GET /hello?token=…`: a lightweight token/health check.
 *
 * WebSocket protocol (JSON text messages):
 *   client -> server first message:  { type: 'hello', token, pageInfo?, tabs? }
 *   server -> client:                { type: 'hello-ok' } | { type: 'error', error }
 *   server -> client:                { type: 'command', id, method, params }
 *   client -> server:                { type: 'respond', id, result?, error? }
 *   client -> server:                { type: 'notify', event, data }
 */

import http from 'node:http'
import { randomBytes, randomUUID, timingSafeEqual, createHash } from 'node:crypto'

const CLIENT_TTL_MS = 90_000
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function json(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

function wsAcceptKey(key) {
  return createHash('sha1').update(key + WS_GUID).digest('base64')
}

function encodeFrame(opcode, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const len = buf.length
  if (len < 126) {
    const h = Buffer.allocUnsafe(2)
    h[0] = 0x80 | opcode
    h[1] = len
    return Buffer.concat([h, buf])
  }
  if (len < 65536) {
    const h = Buffer.allocUnsafe(4)
    h[0] = 0x80 | opcode
    h[1] = 126
    h.writeUInt16BE(len, 2)
    return Buffer.concat([h, buf])
  }
  const h = Buffer.allocUnsafe(10)
  h[0] = 0x80 | opcode
  h[1] = 127
  h.writeBigUInt64BE(BigInt(len), 2)
  return Buffer.concat([h, buf])
}

function encodeWsText(payload) {
  return encodeFrame(0x1, Buffer.from(payload, 'utf8'))
}

export function createBridge(options) {
  const state = {
    port: options.port,
    commandTimeoutMs: options.commandTimeoutMs,
    maxArtifactBytes: options.maxArtifactBytes,
    allowControl: options.allowControl === true,
    token: randomBytes(24).toString('hex'),
    client: null, // { id, lastSeen, pageInfo, tabs }
    pending: new Map(), // commandId -> { resolve, reject, timer }
    queue: [], // [{ id, method, params, seq }]
    seq: 0,
    ws: null, // active WsConn
    artifacts: [],
    server: null,
    closed: false,
  }

  function tokenOk(value) {
    if (typeof value !== 'string' || value.length !== state.token.length) return false
    return timingSafeEqual(Buffer.from(value), Buffer.from(state.token))
  }

  function clientAlive() {
    return state.client !== null && state.ws !== null
  }

  function flush() {
    if (!state.ws || !state.client) return
    while (state.queue.length > 0) {
      const cmd = state.queue[0]
      // Keep the command queued when the socket write fails, so a later flush
      // can still deliver it instead of dropping it on the floor.
      try { state.ws.send({ type: 'command', id: cmd.id, method: cmd.method, params: cmd.params }) }
      catch { break }
      state.queue.shift()
    }
  }

  function removeQueued(id) {
    state.queue = state.queue.filter((cmd) => cmd.id !== id)
  }

  function enqueue(method, params, timeoutMs) {
    const id = randomUUID()
    const timeout = Math.max(1, Math.min(timeoutMs || state.commandTimeoutMs, 120_000))
    let settle
    const promise = new Promise((resolve, reject) => {
      settle = (done) => {
        clearTimeout(timer)
        state.pending.delete(id)
        // A timed-out or aborted command must never be delivered later.
        removeQueued(id)
        done()
      }
      const timer = setTimeout(() => {
        settle(() => reject(new Error(`browser bridge command "${method}" timed out after ${timeout}ms`)))
      }, timeout)
      state.pending.set(id, { resolve: (v) => settle(() => resolve(v)), reject: (e) => settle(() => reject(e)) })
      state.seq += 1
      state.queue.push({ id, method, params, seq: state.seq })
      flush()
    })
    return { id, promise }
  }

  async function call(method, params, { signal, timeoutMs } = {}) {
    if (!clientAlive()) {
      throw new Error('browser bridge is not connected: open the extension side panel and click Connect')
    }
    if (signal && signal.aborted) {
      // Aborting before enqueue keeps the command off the wire entirely.
      throw new Error(`browser bridge command "${method}" was aborted`)
    }
    const { id, promise } = enqueue(method, params, timeoutMs)
    if (!signal) return promise
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const pending = state.pending.get(id)
        if (pending) pending.reject(new Error(`browser bridge command "${method}" was aborted`))
        else removeQueued(id)
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
        (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }

  function addArtifact(kind, title, data) {
    const bytes = Buffer.byteLength(JSON.stringify(data), 'utf8')
    if (bytes > state.maxArtifactBytes) {
      return { ok: false, error: `artifact is ${bytes} bytes, over the ${state.maxArtifactBytes} byte limit` }
    }
    const artifact = { id: randomUUID(), ts: Date.now(), kind, title, data, bytes }
    state.artifacts.push(artifact)
    if (state.artifacts.length > 100) state.artifacts = state.artifacts.slice(-100)
    return { ok: true, artifact }
  }

  function status() {
    return {
      connected: clientAlive(),
      port: state.port,
      allowControl: state.allowControl,
      humanMouse: clientAlive() && state.client.humanMouse === true,
      humanMouseSpeed: clientAlive() && typeof state.client.humanMouseSpeed === 'number' ? state.client.humanMouseSpeed : 1.0,
      autoAttachChildTabs: clientAlive() && state.client.autoAttachChildTabs === true,
      controlledTabIds: clientAlive() && Array.isArray(state.client.controlledTabIds) ? state.client.controlledTabIds : [],
      pageInfo: clientAlive() ? state.client.pageInfo : undefined,
      tabs: clientAlive() ? state.client.tabs : undefined,
      artifactCount: state.artifacts.length,
    }
  }

  function handleEvent(event, data = {}) {
    switch (event) {
      case 'connected': {
        state.client = {
          id: randomUUID(), lastSeen: Date.now(), pageInfo: data.pageInfo, tabs: data.tabs,
          humanMouse: data.humanMouse === true,
          humanMouseSpeed: typeof data.humanMouseSpeed === 'number' ? data.humanMouseSpeed : 1.0,
          autoAttachChildTabs: data.autoAttachChildTabs === true,
          controlledTabIds: Array.isArray(data.controlledTabIds) ? data.controlledTabIds : [],
        }
        break
      }
      case 'disconnected': {
        state.client = null
        for (const [, p] of state.pending) p.reject(new Error('browser bridge disconnected'))
        state.pending.clear()
        break
      }
      case 'selection': {
        addArtifact('selection', data.title || 'Selected element', data)
        break
      }
      case 'extraction': {
        addArtifact('extraction', data.title || data.kind || 'Extraction', data)
        break
      }
      case 'navigated': {
        if (state.client) {
          state.client.lastSeen = Date.now()
          state.client.pageInfo = { ...state.client.pageInfo, url: data.url, title: data.title }
        }
        break
      }
    }
  }

  function handleWsMessage(text) {
    let msg
    try { msg = JSON.parse(text) } catch { return }

    if (msg.type === 'hello') {
      if (tokenOk(msg.token)) {
        state.client = { id: randomUUID(), lastSeen: Date.now(), pageInfo: msg.pageInfo, tabs: msg.tabs }
        if (state.ws) state.ws.send({ type: 'hello-ok', commandTimeoutMs: state.commandTimeoutMs })
      } else {
        if (state.ws) state.ws.send({ type: 'error', error: 'invalid token' })
        if (state.ws) state.ws.destroy()
      }
      return
    }

    if (msg.type === 'respond') {
      const pending = state.pending.get(msg.id)
      if (!pending) return
      if (msg.error !== undefined && msg.error !== null) {
        pending.reject(new Error(typeof msg.error === 'string' ? msg.error : (msg.error.message || 'browser command failed')))
      } else {
        pending.resolve(msg.result)
      }
      return
    }

    if (msg.type === 'notify') {
      handleEvent(msg.event, msg.data)
      if (state.client) state.client.lastSeen = Date.now()
    }
  }

  // Minimal WebSocket connection: enough for small masked text frames both ways.
  function makeWs(socket) {
    const conn = {
      socket,
      buffer: Buffer.alloc(0),
      fragments: null,
      fragmentOpcode: 0,
      fragmentBytes: 0,
      send(obj) { try { socket.write(encodeWsText(JSON.stringify(obj))) } catch { /* ignore */ } },
      sendRaw(opcode, payload) {
        try { socket.write(encodeFrame(opcode, Buffer.from(payload))) } catch { /* ignore */ }
      },
      destroy() { try { socket.destroy() } catch { /* ignore */ } },
    }

    conn.handleData = (chunk) => {
      conn.buffer = Buffer.concat([conn.buffer, chunk])
      for (;;) {
        const b = conn.buffer
        if (b.length < 2) break
        const fin = (b[0] & 0x80) !== 0
        const opcode = b[0] & 0x0f
        const masked = (b[1] & 0x80) !== 0
        let len = b[1] & 0x7f
        let offset = 2
        if (len === 126) {
          if (b.length < 4) break
          len = b.readUInt16BE(2)
          offset = 4
        } else if (len === 127) {
          if (b.length < 10) break
          len = Number(b.readBigUInt64BE(2))
          offset = 10
        }
        let maskKey = null
        if (masked) {
          if (b.length < offset + 4) break
          maskKey = b.slice(offset, offset + 4)
          offset += 4
        }
        if (b.length < offset + len) break
        let payload = b.slice(offset, offset + len)
        if (masked) {
          const unmasked = Buffer.allocUnsafe(len)
          for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ maskKey[i % 4]
          payload = unmasked
        }
        conn.buffer = b.slice(offset + len)

        if (opcode === 0x8) { // close
          conn.sendRaw(0x8, Buffer.alloc(0))
          conn.destroy()
          break
        }
        if (opcode === 0x9) { // ping -> pong
          conn.sendRaw(0xA, payload)
          continue
        }
        if (opcode === 0xA) continue // pong
        if (opcode === 0x1 || opcode === 0x2) { // text / binary
          if (fin) {
            if (opcode === 0x1) handleWsMessage(payload.toString('utf8'))
            continue
          }
          // Chrome splits a large message into a FIN=0 first frame plus
          // continuation frames; reassemble them before parsing.
          conn.fragments = [payload]
          conn.fragmentOpcode = opcode
          conn.fragmentBytes = payload.length
          continue
        }
        if (opcode === 0x0) { // continuation
          if (!conn.fragments) continue
          conn.fragments.push(payload)
          conn.fragmentBytes += payload.length
          if (conn.fragmentBytes > MAX_MESSAGE_BYTES) { conn.destroy(); break }
          if (!fin) continue
          const whole = Buffer.concat(conn.fragments, conn.fragmentBytes)
          const wholeOpcode = conn.fragmentOpcode
          conn.fragments = null
          conn.fragmentOpcode = 0
          conn.fragmentBytes = 0
          if (wholeOpcode === 0x1) handleWsMessage(whole.toString('utf8'))
        }
      }
    }

    socket.on('data', (chunk) => conn.handleData(chunk))
    socket.on('error', () => conn.destroy())
    socket.on('close', () => {
      if (state.ws === conn) {
        state.ws = null
        state.client = null
        for (const [, p] of state.pending) p.reject(new Error('browser bridge disconnected'))
        state.pending.clear()
      }
    })

    return conn
  }

  function rejectUpgrade(socket, status, reason) {
    try {
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    } catch { /* ignore */ }
    socket.destroy()
  }

  function handleUpgrade(req, socket) {
    if (state.closed) { socket.destroy(); return }
    const key = req.headers['sec-websocket-key']
    if (!key) { socket.destroy(); return }

    // WebSocket is not subject to CORS: any page can open ws://127.0.0.1, so the
    // pairing token has to be proven before the handshake completes. Otherwise
    // any site could take the single bridge slot away from the real extension.
    // Browsers always attach Origin to a page-initiated WebSocket; the extension
    // service worker sends a chrome-extension:// origin (or none at all).
    const origin = req.headers.origin
    if (typeof origin === 'string' && /^https?:\/\//i.test(origin)) {
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }
    let url
    try { url = new URL(req.url || '/', 'http://127.0.0.1') } catch {
      rejectUpgrade(socket, 400, 'Bad Request')
      return
    }
    if (!tokenOk(url.searchParams.get('token'))) {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n` +
      '\r\n',
    )
    if (state.ws) { state.ws.destroy(); state.ws = null }
    state.ws = makeWs(socket)
  }

  function requestHandler(req, res) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      })
      return res.end()
    }
    if (req.method === 'GET' && req.url && req.url.startsWith('/hello')) {
      const url = new URL(req.url, 'http://127.0.0.1')
      return tokenOk(url.searchParams.get('token'))
        ? json(res, 200, { ok: true, version: 1 })
        : json(res, 401, { ok: false, error: 'invalid token' })
    }
    return json(res, 404, { ok: false, error: 'not found' })
  }

  return {
    start() {
      return new Promise((resolve, reject) => {
        if (state.closed) return reject(new Error('bridge already closed'))
        const server = http.createServer(requestHandler)
        server.on('upgrade', handleUpgrade)
        state.server = server
        server.once('error', reject)
        server.listen(state.port, '127.0.0.1', () => {
          server.off('error', reject)
          resolve({ port: state.port, token: state.token })
        })
      })
    },
    close() {
      if (state.closed) return
      state.closed = true
      if (state.ws) { state.ws.destroy(); state.ws = null }
      for (const [, p] of state.pending) p.reject(new Error('browser bridge closed'))
      state.pending.clear()
      if (state.server) { try { state.server.close() } catch { /* ignore */ } }
      state.server = null
    },
    call,
    status,
    getToken: () => state.token,
    setToken: (value) => { if (typeof value === 'string' && value.length > 0) state.token = value },
    allowControl: () => state.allowControl,
    setAllowControl(value) { state.allowControl = value === true },
    listArtifacts: () => [...state.artifacts].reverse(),
    clearArtifacts() { state.artifacts = [] },
    getArtifact: (id) => state.artifacts.find((a) => a.id === id),
  }
}
