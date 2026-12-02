/* DSH Browser Bridge — background service worker (v2).
 * Owns the persistent WebSocket to the DSH bridge, drives chrome.debugger (CDP)
 * against any tab, and serves the toolbar side panel and popup. */

const CONSOLE_MAX = 500
const NETWORK_MAX = 300

const bridge = {
  ws: null,
  port: 8787,
  token: '',
  connected: false,
  controlledTabIds: new Set(), // whitelist of tabs the agent may control
  handshakeOk: false,
  userDisconnected: false,
  humanMouse: false,
  humanMouseSpeed: 1.0,
  // When on, a tab opened from an attached tab (e.g. a target="_blank" link)
  // joins the controlled set automatically.
  autoAttachChildTabs: false,
}

const cdp = {
  attached: new Map(), // tabId -> { consoleBuffer, networkBuffer }
  attaching: new Map(), // tabId -> Promise
}

// Chrome drops the debugger session on its own (DevTools opened on the tab, the
// infobar dismissed, or the worker restarted). Forget the cache entry so the
// next command re-attaches instead of failing forever.
chrome.debugger.onDetach.addListener((source) => {
  if (source && Number.isInteger(source.tabId)) cdp.attached.delete(source.tabId)
})

/* ---------------- badge ---------------- */

function updateBadge() {
  chrome.action.setBadgeText({ text: bridge.connected ? 'ON' : 'OFF' })
  chrome.action.setBadgeBackgroundColor({ color: bridge.connected ? '#3fb950' : '#f85149' })
}

/* ---------------- console / network buffers ---------------- */

function describeRemoteObject(obj) {
  if (obj === undefined || obj === null) return String(obj)
  if (typeof obj.value !== 'undefined') return obj.value
  if (obj.preview) {
    const props = (obj.preview.properties || []).map((p) => {
      const v = typeof p.value !== 'undefined' ? p.value : (p.type || '')
      return `${p.name}: ${v}`
    }).join(', ')
    const desc = obj.preview.description || obj.type || 'Object'
    return props.length > 0 ? `${desc} { ${props} }` : desc
  }
  if (typeof obj.description !== 'undefined') return obj.description
  return ''
}

function normalizeConsole(method, params) {
  if (method === 'Runtime.consoleAPICalled') {
    return { level: params.type || 'log', args: (params.args || []).map(describeRemoteObject), timestamp: Date.now() }
  }
  if (method === 'Runtime.exceptionThrown') {
    const d = params.exceptionDetails || {}
    return { level: 'error', args: [d.text || (d.exception && d.exception.description) || 'Uncaught exception'], url: d.url || null, timestamp: Date.now() }
  }
  if (method === 'Log.entryAdded') {
    const e = params.entry || {}
    return { level: e.level || 'log', args: [e.text || ''], source: e.source || null, url: e.url || null, timestamp: Date.now() }
  }
  return { level: 'log', args: [], timestamp: Date.now() }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined) return
  const rec = cdp.attached.get(source.tabId)
  if (!rec) return
  if (method === 'Runtime.consoleAPICalled' || method === 'Runtime.exceptionThrown' || method === 'Log.entryAdded') {
    rec.consoleBuffer.push(normalizeConsole(method, params))
    if (rec.consoleBuffer.length > CONSOLE_MAX) rec.consoleBuffer = rec.consoleBuffer.slice(-CONSOLE_MAX)
  } else if (method === 'Network.requestWillBeSent') {
    const r = params.request || {}
    rec.networkBuffer.push({ requestId: params.requestId, method: r.method, url: r.url, status: null, mimeType: null, time: params.timestamp })
    if (rec.networkBuffer.length > NETWORK_MAX) rec.networkBuffer = rec.networkBuffer.slice(-NETWORK_MAX)
  } else if (method === 'Network.responseReceived') {
    const resp = params.response || {}
    const entry = rec.networkBuffer.find((e) => e.requestId === params.requestId)
    if (entry) {
      entry.status = resp.status
      entry.statusText = resp.statusText
      entry.mimeType = resp.mimeType
    }
  }
})

/* ---------------- debugger helpers ---------------- */

async function cdpSend(tabId, method, params) {
  try {
    const result = await chrome.debugger.sendCommand({ tabId }, method, params || {})
    return { ok: true, result }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

async function attach(tabId) {
  if (cdp.attached.has(tabId)) return { ok: true }
  if (cdp.attaching.has(tabId)) return cdp.attaching.get(tabId)
  const p = (async () => {
    try {
      await chrome.debugger.attach({ tabId }, '1.3')
      await cdpSend(tabId, 'Runtime.enable')
      await cdpSend(tabId, 'Log.enable')
      await cdpSend(tabId, 'Network.enable')
      await cdpSend(tabId, 'Page.enable')
      cdp.attached.set(tabId, { consoleBuffer: [], networkBuffer: [] })
      return { ok: true }
    } catch (error) {
      const message = error && error.message ? error.message : String(error)
      // Chrome refuses a second debugger client on the same tab, which is exactly
      // what happens when DevTools is open on the tab the agent wants to drive.
      if (/another debugger|already attached/i.test(message)) {
        return { ok: false, error: `cannot attach to this tab because another debugger is already attached; close DevTools on that tab and use the extension side panel instead (${message})` }
      }
      return { ok: false, error: message }
    } finally {
      cdp.attaching.delete(tabId)
    }
  })()
  cdp.attaching.set(tabId, p)
  return p
}

async function detach(tabId) {
  cdp.attached.delete(tabId)
  try { await chrome.debugger.detach({ tabId }) } catch { /* already detached */ }
}

// Resolve the target tabs for a command. An explicit tabId must be in the
// controlled whitelist; without one, the whole whitelist is targeted (1 tab =
// single, >=2 tabs = broadcast).
function resolveTargets(params) {
  if (params && Number.isInteger(params.tabId)) {
    if (!bridge.controlledTabIds.has(params.tabId)) {
      throw new Error(`tab ${params.tabId} is not in the controlled set`)
    }
    return [params.tabId]
  }
  const ids = [...bridge.controlledTabIds]
  if (ids.length === 0) throw new Error('no controlled tab selected (pick tabs in the side panel or use browser_set_controlled_tabs)')
  return ids
}

async function tabTitle(tabId) {
  try { const t = await chrome.tabs.get(tabId); return t.title || '' } catch { return '' }
}

/* ---------------- page evaluation ---------------- */

async function evalPage(tabId, expression) {
  const r = await cdpSend(tabId, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (!r.ok) throw new Error(r.error)
  if (r.result && r.result.exceptionDetails) {
    const d = r.result.exceptionDetails
    throw new Error(d.text || (d.exception && d.exception.description) || 'page evaluate failed')
  }
  return r.result && r.result.result ? r.result.result.value : undefined
}

async function evalJson(tabId, expression) {
  const value = await evalPage(tabId, expression)
  if (typeof value === 'string') { try { return JSON.parse(value) } catch { return value } }
  return value
}

// Evaluate in a specific frame by creating an isolated world in that frame and
// running the expression there (for cross-iframe access).
async function evalInFrame(tabId, frameId, expression) {
  const world = await cdpSend(tabId, 'Page.createIsolatedWorld', { frameId, worldName: 'dsh-browser-bridge', grantUniveralAccess: true })
  if (!world.ok) throw new Error(world.error)
  const contextId = world.result && world.result.executionContextId
  if (contextId === undefined) throw new Error('createIsolatedWorld returned no executionContextId')
  const r = await cdpSend(tabId, 'Runtime.evaluate', { expression, contextId, returnByValue: true, awaitPromise: true })
  if (!r.ok) throw new Error(r.error)
  if (r.result && r.result.exceptionDetails) {
    const d = r.result.exceptionDetails
    throw new Error(d.text || (d.exception && d.exception.description) || 'frame evaluate failed')
  }
  return r.result && r.result.result ? r.result.result.value : undefined
}

// Flatten the frame tree into a list of { id, parentId, url, name }.
async function listFrames(tabId) {
  const r = await cdpSend(tabId, 'Page.getFrameTree')
  if (!r.ok) return { ok: false, error: r.error }
  const frames = []
  const walk = (node, parentId) => {
    if (node && node.frame) {
      frames.push({ id: node.frame.id, parentId, url: node.frame.url, name: node.frame.name || null, securityOrigin: node.frame.securityOrigin || null })
      for (const child of node.childFrames || []) walk(child, node.frame.id)
    }
  }
  walk(r.result && r.result.frameTree)
  return { ok: true, frames }
}

/* ---------------- injected scripts ---------------- */

function pageInfoExpr() {
  return `(function(){
    var metas = {};
    document.querySelectorAll('meta').forEach(function(m){
      var key = m.getAttribute('name') || m.getAttribute('property') || m.getAttribute('http-equiv');
      if (key) metas[key] = m.getAttribute('content') || '';
    });
    var og = {};
    document.querySelectorAll('meta[property^="og:"]').forEach(function(m){
      og[m.getAttribute('property')] = m.getAttribute('content') || '';
    });
    var canon = document.querySelector('link[rel="canonical"]');
    return JSON.stringify({
      url: location.href, title: document.title, readyState: document.readyState,
      viewport: { width: window.innerWidth, height: window.innerHeight }, encoding: document.characterSet,
      meta: { description: metas.description || null, keywords: metas.keywords || null, robots: metas.robots || null, canonical: canon ? canon.href : null },
      openGraph: og
    });
  })()`
}

function extractExpr(kind, selector, limit) {
  const args = { kind, selector, limit }
  return `(function(){
    var args = ${JSON.stringify(args)};
    var kind = args.kind, sel = args.selector, limit = args.limit || 50;
    function clip(s){ s = (s == null ? '' : String(s)); return s.length > 500 ? s.slice(0,500)+'…' : s; }
    var out;
    switch (kind) {
      case 'elements': {
        var nodes = sel ? Array.from(document.querySelectorAll(sel)).slice(0, limit) : [];
        out = { kind: kind, selector: sel, count: nodes.length, items: nodes.map(function(el){
          return { tag: el.tagName, text: clip(el.innerText || el.textContent), html: clip(el.outerHTML),
            attributes: Object.fromEntries(Array.from(el.attributes).map(function(a){ return [a.name, a.value]; })) };
        }) };
        break;
      }
      case 'links': {
        var links = Array.from(document.querySelectorAll('a[href]')).slice(0, limit);
        out = { kind: kind, count: links.length, items: links.map(function(a){ return { text: clip(a.innerText || a.textContent), href: a.href, title: a.title || null }; }) };
        break;
      }
      case 'images': {
        var imgs = Array.from(document.querySelectorAll('img')).slice(0, limit);
        out = { kind: kind, count: imgs.length, items: imgs.map(function(i){ return { src: i.currentSrc || i.src, alt: i.alt || null, width: i.naturalWidth, height: i.naturalHeight }; }) };
        break;
      }
      case 'headings': {
        var hs = Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6')).slice(0, limit);
        out = { kind: kind, count: hs.length, items: hs.map(function(h){ return { level: h.tagName, text: clip(h.innerText || h.textContent) }; }) };
        break;
      }
      case 'forms': {
        var fs = Array.from(document.querySelectorAll('form')).slice(0, limit);
        out = { kind: kind, count: fs.length, items: fs.map(function(f){
          return { action: f.action || null, method: (f.method || 'get').toUpperCase(),
            inputs: Array.from(f.querySelectorAll('input,select,textarea')).slice(0, 100).map(function(el){
              var label = null;
              if (el.id) { var l = document.querySelector('label[for="' + el.id + '"]'); if (l) label = clip(l.innerText); }
              return { tag: el.tagName, name: el.name || null, type: el.type || null, value: clip(el.value), placeholder: el.placeholder || null, label: label };
            }) };
        }) };
        break;
      }
      case 'tables': {
        var ts = Array.from(document.querySelectorAll('table')).slice(0, limit);
        out = { kind: kind, count: ts.length, items: ts.map(function(t){
          var rows = Array.from(t.querySelectorAll('tr')).slice(0, 50).map(function(tr){
            return Array.from(tr.querySelectorAll('th,td')).map(function(c){ return clip(c.innerText || c.textContent); });
          });
          return { caption: (t.caption ? clip(t.caption.innerText) : null), rows: rows };
        }) };
        break;
      }
      case 'meta': case 'openGraph': case 'jsonld': {
        var metas2 = {}, og2 = {};
        document.querySelectorAll('meta').forEach(function(m){
          var key = m.getAttribute('name') || m.getAttribute('property') || m.getAttribute('http-equiv');
          if (key) metas2[key] = m.getAttribute('content') || '';
        });
        document.querySelectorAll('meta[property^="og:"]').forEach(function(m){ og2[m.getAttribute('property')] = m.getAttribute('content') || ''; });
        var jsonld = Array.from(document.querySelectorAll('script[type="application/ld+json"]')).slice(0, limit).map(function(s){
          try { return JSON.parse(s.textContent); } catch { return { error: 'invalid JSON-LD' }; }
        });
        if (kind === 'meta') out = { kind: kind, title: document.title, url: location.href, metas: metas2 };
        else if (kind === 'openGraph') out = { kind: kind, openGraph: og2 };
        else out = { kind: kind, jsonld: jsonld };
        break;
      }
      default: {
        var text = (document.body ? document.body.innerText : '') || '';
        out = { kind: 'text', text: text.slice(0, 50000), truncated: text.length > 50000 };
        break;
      }
    }
    return JSON.stringify(out);
  })()`
}

function centerExpr(selector) {
  return `(function(){
    var el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return JSON.stringify({ ok: false, error: 'target not found' });
    el.scrollIntoView({ block: 'center' });
    var r = el.getBoundingClientRect();
    return JSON.stringify({ ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), tag: el.tagName, text: (el.innerText || el.textContent || '').slice(0, 200) });
  })()`
}

function focusExpr(selector) {
  return `(function(){
    var el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return JSON.stringify({ ok: false, error: 'target not found' });
    el.focus(); try { el.select(); } catch (e) {}
    return JSON.stringify({ ok: true, tag: el.tagName });
  })()`
}

function navigateExpr(action, url) {
  return `(function(){
    var action = ${JSON.stringify(action)}, url = ${JSON.stringify(url)};
    if (action === 'goto') { if (!url) return JSON.stringify({ ok:false, error:'url required for goto' }); location.href = url; return JSON.stringify({ ok:true, url: url }); }
    if (action === 'back') { history.back(); return JSON.stringify({ ok:true, action:'back' }); }
    if (action === 'forward') { history.forward(); return JSON.stringify({ ok:true, action:'forward' }); }
    return JSON.stringify({ ok:false, error:'unknown action ' + action });
  })()`
}

function interactExpr(action, selector, value, keys, x, y) {
  const sel = selector ? JSON.stringify(selector) : 'null'
  const val = value == null ? 'null' : JSON.stringify(value)
  const ks = keys == null ? 'null' : JSON.stringify(keys)
  const px = x == null ? 'null' : String(x)
  const py = y == null ? 'null' : String(y)
  const act = JSON.stringify(action)
  return `(function(){
    var action = ${act}, sel = ${sel}, val = ${val}, keys = ${ks}, x = ${px}, y = ${py};
    function q(sel){ return document.querySelector(sel); }
    function setNativeValue(el, value) {
      var proto = Object.getPrototypeOf(el);
      var desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(el, value); else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    var el;
    switch (action) {
      case 'click': {
        el = sel ? q(sel) : (x !== null && y !== null ? document.elementFromPoint(x, y) : null);
        if (!el) return JSON.stringify({ ok: false, error: 'click target not found' });
        el.scrollIntoView({ block: 'center' }); el.click();
        return JSON.stringify({ ok: true, tag: el.tagName, text: (el.innerText || el.textContent || '').slice(0, 300) });
      }
      case 'fill': {
        el = sel ? q(sel) : null;
        if (!el) return JSON.stringify({ ok: false, error: 'fill target not found' });
        el.focus(); setNativeValue(el, val == null ? '' : val);
        return JSON.stringify({ ok: true, tag: el.tagName, value: val == null ? '' : val });
      }
      case 'press': {
        el = sel ? q(sel) : (document.activeElement || document.body);
        if (!el) return JSON.stringify({ ok: false, error: 'press target not found' });
        el.focus();
        var k = keys || 'Enter';
        ['keydown','keyup'].forEach(function(type){ el.dispatchEvent(new KeyboardEvent(type, { key: k, bubbles: true })); });
        return JSON.stringify({ ok: true, key: k, tag: el.tagName });
      }
      case 'scroll': {
        if (sel) { el = q(sel); if (!el) return JSON.stringify({ ok: false, error: 'scroll target not found' }); el.scrollIntoView({ block: 'start' }); }
        else if (x !== null && y !== null) window.scrollTo(x, y);
        else window.scrollTo(0, document.body.scrollHeight);
        return JSON.stringify({ ok: true });
      }
      default: return JSON.stringify({ ok: false, error: 'unknown action ' + action });
    }
  })()`
}

/* ---------------- mouse gestures ---------------- */

let lastMouse = { x: 0, y: 0 }

function buttonMask(button) {
  return button === 'right' ? 2 : button === 'middle' ? 4 : 1
}

function interpolate(a, b, steps) {
  const pts = []
  for (let i = 1; i <= steps; i++) pts.push({ x: Math.round(a.x + (b.x - a.x) * i / steps), y: Math.round(a.y + (b.y - a.y) * i / steps) })
  return pts
}

function easeInOut(t) {
  return t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t
}

function stepCount(dist) {
  return Math.max(12, Math.min(60, Math.round(dist / 8)))
}

function clampSpeed(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 1.0
  return Math.max(0.5, Math.min(2.5, n))
}

// Human-like trajectory: a quadratic bezier arc (control point offset
// perpendicular to the line) with ease-in-out timing and mid-path jitter.
function humanPath(a, b, steps) {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const dist = Math.hypot(dx, dy) || 1
  const px = -dy / dist
  const py = dx / dist
  const bend = (Math.random() * 2 - 1) * dist * 0.15
  const cx = (a.x + b.x) / 2 + px * bend
  const cy = (a.y + b.y) / 2 + py * bend
  const jitterAmp = Math.min(3, Math.max(0.5, dist * 0.008))
  const pts = []
  for (let i = 1; i <= steps; i++) {
    const t = i / steps
    const e = easeInOut(t)
    const q = 1 - e
    let x = q * q * a.x + 2 * q * e * cx + e * e * b.x
    let y = q * q * a.y + 2 * q * e * cy + e * e * b.y
    const j = Math.sin(Math.PI * t) * jitterAmp
    x += (Math.random() - 0.5) * 2 * j
    y += (Math.random() - 0.5) * 2 * j
    pts.push({ x: Math.round(x), y: Math.round(y) })
  }
  return pts
}

async function mouseSeq(tabId, events, stepMs = 0) {
  for (const ev of events) {
    const r = await cdpSend(tabId, 'Input.dispatchMouseEvent', ev)
    if (!r.ok) return r
    if (stepMs > 0) await new Promise((res) => setTimeout(res, stepMs))
  }
  return { ok: true }
}

/* ---- visual simulated cursor + click ripple (human-mouse mode) ---- */

const CURSOR_OVERLAY_SCRIPT = `(function(){
  if (window.__dshCursor) return 'exists';
  var style = document.createElement('style');
  style.textContent = '.dsh-cursor{position:fixed;z-index:2147483647;pointer-events:none;left:0;top:0;width:0;height:0;transition:transform .25s cubic-bezier(.22,.61,.36,1);}' +
    '.dsh-cursor svg{position:absolute;left:-11px;top:-3px;filter:drop-shadow(0 0 4px rgba(36,123,191,.9));}' +
    '.dsh-ripple{position:fixed;z-index:2147483646;pointer-events:none;border-radius:50%;border:2px solid rgba(36,123,191,.85);transform:translate(-50%,-50%);animation:dsh-ripple .55s ease-out forwards;}' +
    '@keyframes dsh-ripple{from{width:12px;height:12px;opacity:.9;}to{width:72px;height:72px;opacity:0;}}';
  document.head.appendChild(style);
  var cursor = document.createElement('div');
  cursor.className = 'dsh-cursor';
  cursor.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24"><path d="M4 2 L20 12 L12 13.2 L8.8 20 Z" fill="#247bbf" stroke="#fff" stroke-width="1"/></svg>';
  document.body.appendChild(cursor);
  window.__dshCursor = cursor;
  window.__dshMoveCursor = function(x, y){ cursor.style.transform = 'translate(' + x + 'px,' + y + 'px)'; };
  window.__dshRipple = function(x, y){
    var r = document.createElement('div');
    r.className = 'dsh-ripple';
    r.style.left = x + 'px'; r.style.top = y + 'px';
    document.body.appendChild(r);
    setTimeout(function(){ if (r.parentNode) r.parentNode.removeChild(r); }, 600);
  };
  return 'created';
})()`

async function ensureCursorOverlay(tabId) {
  try { await evalPage(tabId, CURSOR_OVERLAY_SCRIPT) } catch { /* ignore */ }
}

async function moveVisualCursor(tabId, x, y) {
  try { await evalPage(tabId, `window.__dshMoveCursor && window.__dshMoveCursor(${Math.round(x)}, ${Math.round(y)})`) } catch { /* ignore */ }
}

async function ripple(tabId, x, y) {
  try { await evalPage(tabId, `window.__dshRipple && window.__dshRipple(${Math.round(x)}, ${Math.round(y)})`) } catch { /* ignore */ }
}

async function moveMouse(tabId, target, { human = false, buttons = 0, steps = 12, stepMs = 16 } = {}) {
  const start = (lastMouse && typeof lastMouse.x === 'number') ? lastMouse : { x: 0, y: 0 }
  const dist = Math.hypot(target.x - start.x, target.y - start.y)
  if (dist < 2) {
    lastMouse = { x: target.x, y: target.y }
    if (human) { await ensureCursorOverlay(tabId); await moveVisualCursor(tabId, target.x, target.y) }
    return { ok: true }
  }
  if (human) await ensureCursorOverlay(tabId)
  const n = human ? stepCount(dist) : Math.max(1, steps)
  const pts = human ? humanPath(start, target, n) : interpolate(start, target, n)
  let ms = stepMs
  if (human) {
    const base = Math.max(200, Math.min(800, 150 + dist * 2))
    ms = Math.max(4, Math.round((base / bridge.humanMouseSpeed) / n))
  }
  const events = pts.map((p) => ({ type: 'mouseMoved', x: p.x, y: p.y, button: 'none', buttons }))
  const r = await mouseSeq(tabId, events, ms)
  if (r.ok) {
    lastMouse = { x: target.x, y: target.y }
    if (human) await moveVisualCursor(tabId, target.x, target.y)
  }
  return r
}

async function resolvePoint(tabId, selector, x, y) {
  if (selector) {
    const r = await evalJson(tabId, centerExpr(selector)).catch(() => null)
    if (r && r.ok) return { x: r.x, y: r.y, tag: r.tag, text: r.text }
    return null
  }
  if (x != null && y != null) return { x: Number(x), y: Number(y) }
  return null
}

function keySpec(key) {
  const map = {
    Enter: { code: 'Enter', text: '\r' }, Tab: { code: 'Tab', text: '' }, Escape: { code: 'Escape', text: '' },
    Backspace: { code: 'Backspace', text: '' }, Delete: { code: 'Delete', text: '' },
    ArrowUp: { code: 'ArrowUp', text: '' }, ArrowDown: { code: 'ArrowDown', text: '' },
    ArrowLeft: { code: 'ArrowLeft', text: '' }, ArrowRight: { code: 'ArrowRight', text: '' },
    PageUp: { code: 'PageUp', text: '' }, PageDown: { code: 'PageDown', text: '' },
    Home: { code: 'Home', text: '' }, End: { code: 'End', text: '' },
  }
  if (map[key]) return map[key]
  if (key && key.length === 1) return { code: /[A-Za-z]/.test(key) ? 'Key' + key.toUpperCase() : key, text: key }
  return { code: key, text: '' }
}

function parseKeys(keys) {
  const parts = String(keys || 'Enter').split('+').map((s) => s.trim())
  const key = parts[parts.length - 1]
  let modifiers = 0
  for (const m of parts.slice(0, -1)) {
    const mm = m.toLowerCase()
    if (mm === 'ctrl' || mm === 'control') modifiers |= 2
    else if (mm === 'alt') modifiers |= 1
    else if (mm === 'shift') modifiers |= 8
    else if (mm === 'meta' || mm === 'cmd') modifiers |= 4
  }
  return { key, modifiers }
}

async function domInteract(tabId, params) {
  const { action, selector, value, keys, x, y, button, clickCount, from, to, deltaY, steps } = params
  const btn = button || 'left'
  const cc = clickCount || 1
  const nSteps = Math.max(1, Number.isInteger(steps) ? steps : 12)
  const human = bridge.humanMouse === true

  if (action === 'hover' || action === 'move') {
    const pt = await resolvePoint(tabId, selector, x, y)
    if (!pt) return { ok: false, error: 'no target for ' + action }
    const r = await moveMouse(tabId, pt, { human, steps: nSteps })
    return r.ok ? { ok: true, x: pt.x, y: pt.y, via: 'cdp', action, human } : r
  }

  if (action === 'click') {
    const pt = await resolvePoint(tabId, selector, x, y)
    if (!pt) return { ok: false, error: 'click target not found' }
    if (human) await moveMouse(tabId, pt, { human: true })
    const events = []
    for (let i = 1; i <= cc; i++) {
      events.push({ type: 'mousePressed', x: pt.x, y: pt.y, button: btn, buttons: buttonMask(btn), clickCount: i })
      events.push({ type: 'mouseReleased', x: pt.x, y: pt.y, button: btn, buttons: 0, clickCount: i })
    }
    const r = await mouseSeq(tabId, events, 30)
    if (r.ok) {
      lastMouse = { x: pt.x, y: pt.y }
      if (human) await ripple(tabId, pt.x, pt.y)
    }
    return r.ok ? { ok: true, x: pt.x, y: pt.y, button: btn, clickCount: cc, via: 'cdp', action, human } : r
  }

  if (action === 'drag') {
    const start = await resolvePoint(tabId, from || selector, null, null)
    const end = await resolvePoint(tabId, to, x, y)
    if (!start || !end) return { ok: false, error: 'drag needs a start and end point' }
    if (human) await moveMouse(tabId, start, { human: true })
    const events = [{ type: 'mousePressed', x: start.x, y: start.y, button: 'left', buttons: 1, clickCount: 1 }]
    const dist = Math.hypot(end.x - start.x, end.y - start.y)
    const n = human ? stepCount(dist) : nSteps
    const pts = human ? humanPath(start, end, n) : interpolate(start, end, n)
    for (const p of pts) events.push({ type: 'mouseMoved', x: p.x, y: p.y, button: 'left', buttons: 1 })
    events.push({ type: 'mouseReleased', x: end.x, y: end.y, button: 'left', buttons: 0, clickCount: 1 })
    const r = await mouseSeq(tabId, events, 16)
    if (r.ok) {
      lastMouse = { x: end.x, y: end.y }
      if (human) { await moveVisualCursor(tabId, end.x, end.y); await ripple(tabId, end.x, end.y) }
    }
    return r.ok ? { ok: true, via: 'cdp', action, human } : r
  }

  if (action === 'scroll' && deltaY != null) {
    const pt = (await resolvePoint(tabId, selector, x, y)) || lastMouse
    const r = await mouseSeq(tabId, [{ type: 'mouseWheel', x: pt.x, y: pt.y, deltaX: 0, deltaY: Number(deltaY) }], 0)
    return r.ok ? { ok: true, deltaY: Number(deltaY), via: 'cdp', action } : r
  }

  if (action === 'fill' && selector) {
    const focus = await evalJson(tabId, focusExpr(selector)).catch(() => null)
    if (!focus || !focus.ok) return { ok: false, error: 'fill target not found' }
    const r = await cdpSend(tabId, 'Input.insertText', { text: value == null ? '' : String(value) })
    return r.ok ? { ok: true, tag: focus.tag, value: value == null ? '' : value, via: 'cdp' } : r
  }

  if (action === 'press') {
    const focus = selector ? await evalJson(tabId, focusExpr(selector)).catch(() => null) : { ok: true }
    if (!focus || !focus.ok) return { ok: false, error: 'press target not found' }
    const { key, modifiers } = parseKeys(keys)
    const spec = keySpec(key)
    const r1 = await cdpSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key, code: spec.code, text: spec.text, modifiers })
    if (!r1.ok) return r1
    const r2 = await cdpSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key, code: spec.code, modifiers })
    return r2.ok ? { ok: true, key, via: 'cdp' } : r2
  }

  // fallback: synthetic DOM events
  return evalJson(tabId, interactExpr(action, selector, value, keys, x, y))
}

/* ---------------- command dispatch ---------------- */

async function handleCommand(cmd) {
  const { method, params = {} } = cmd

  // Self-reload: reload the extension (and its background worker) after a short
  // delay so the "respond" reaches the bridge first. Auto-reconnect then runs.
  if (method === 'extension.reload') {
    setTimeout(() => chrome.runtime.reload(), 300)
    return { ok: true, action: 'reload' }
  }

  // Toggle the visual human-like mouse cursor.
  if (method === 'extension.humanMouse') {
    bridge.humanMouse = params.enabled === true
    await chrome.storage.local.set({ humanMouse: bridge.humanMouse })
    await sendStatusNotify()
    return { ok: true, humanMouse: bridge.humanMouse }
  }

  // Set the human-like mouse movement speed (0.5 – 2.5, default 1.0).
  if (method === 'extension.humanMouseSpeed') {
    bridge.humanMouseSpeed = clampSpeed(params.speed)
    await chrome.storage.local.set({ humanMouseSpeed: bridge.humanMouseSpeed })
    await sendStatusNotify()
    return { ok: true, humanMouseSpeed: bridge.humanMouseSpeed }
  }

  // Set the whitelist of tabs the agent may control.
  if (method === 'extension.controlledTabs') {
    const ids = Array.isArray(params.tabIds) ? params.tabIds.filter((n) => Number.isInteger(n)) : []
    bridge.controlledTabIds = new Set(ids)
    await chrome.storage.local.set({ controlledTabIds: [...bridge.controlledTabIds] })
    await sendStatusNotify()
    return { ok: true, controlledTabIds: [...bridge.controlledTabIds] }
  }

  // Auto-attach tabs opened from an attached tab.
  if (method === 'extension.autoAttach') {
    bridge.autoAttachChildTabs = params.enabled === true
    await chrome.storage.local.set({ autoAttachChildTabs: bridge.autoAttachChildTabs })
    await sendStatusNotify()
    return { ok: true, autoAttachChildTabs: bridge.autoAttachChildTabs }
  }

  if (method === 'tabs.list') {
    const tabs = await chrome.tabs.query({})
    return tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active, windowId: t.windowId }))
  }

  // Close one tab. Deliberately refuses to broadcast: a missing tabId must not
  // mean "close everything".
  if (method === 'tabs.close') {
    const tabId = params.tabId
    if (!Number.isInteger(tabId)) throw new Error('tabs.close needs an explicit tabId')
    if (!bridge.controlledTabIds.has(tabId)) throw new Error(`tab ${tabId} is not in the controlled set`)
    await chrome.tabs.remove(tabId)
    bridge.controlledTabIds.delete(tabId)
    cdp.attached.delete(tabId)
    await chrome.storage.local.set({ controlledTabIds: [...bridge.controlledTabIds] })
    await sendStatusNotify()
    return { ok: true, closed: tabId }
  }

  // newtab / newwindow create a new foreground tab/window (no target needed).
  if (method === 'page.navigate' && (params.action === 'newtab' || params.action === 'newwindow')) {
    if (params.action === 'newtab') {
      const tab = await chrome.tabs.create({ url: params.url || 'chrome://newtab', active: true })
      bridge.controlledTabIds.add(tab.id)
      await chrome.storage.local.set({ controlledTabIds: [...bridge.controlledTabIds] })
      return { ok: true, tabId: tab.id, url: params.url, action: 'newtab' }
    }
    const win = await chrome.windows.create({ url: params.url || 'chrome://newtab', focused: true })
    return { ok: true, windowId: win.id, url: params.url, action: 'newwindow' }
  }

  const targets = resolveTargets(params)

  if (targets.length === 1) {
    return dispatchOne(targets[0], method, params)
  }

  // Broadcast: apply the same command to every controlled tab in parallel.
  const results = await Promise.all(targets.map(async (tabId) => {
    try {
      const result = await dispatchOne(tabId, method, params)
      return { tabId, title: await tabTitle(tabId), ok: true, result }
    } catch (error) {
      return { tabId, title: await tabTitle(tabId), ok: false, error: error.message }
    }
  }))
  return { broadcast: true, results }
}

async function dispatchOne(tabId, method, params) {
  // tabs/windows API methods (no debugger attach needed).
  if (method === 'page.navigate') {
    if (params.action === 'reload') {
      await chrome.tabs.reload(tabId)
      return { ok: true, action: 'reload', tabId }
    }
    if (params.action === 'goto') {
      await chrome.tabs.update(tabId, { url: params.url, active: false })
      return { ok: true, url: params.url, tabId, action: 'goto' }
    }
    if (params.action === 'activate') {
      await chrome.tabs.update(tabId, { active: true })
      return { ok: true, tabId, action: 'activate' }
    }
  }

  const rAttach = await attach(tabId)
  if (!rAttach.ok) return { ok: false, error: rAttach.error }

  return dispatchAttachedWithRetry(tabId, method, params)
}

function isDetachedError(value) {
  return !!value && value.ok === false && typeof value.error === 'string' && /not attached/i.test(value.error)
}

function isDetachedMessage(error) {
  return !!error && typeof error.message === 'string' && /not attached/i.test(error.message)
}

// A debugger session can vanish between commands, and every CDP call then fails
// with "Debugger is not attached". Re-attach once instead of surfacing a stale
// error the user cannot act on.
async function dispatchAttachedWithRetry(tabId, method, params) {
  try {
    const result = await dispatchAttached(tabId, method, params)
    if (!isDetachedError(result)) return result
  } catch (error) {
    if (!isDetachedMessage(error)) throw error
  }
  cdp.attached.delete(tabId)
  const retryAttach = await attach(tabId)
  if (!retryAttach.ok) return { ok: false, error: retryAttach.error }
  return dispatchAttached(tabId, method, params)
}

async function dispatchAttached(tabId, method, params) {
  if (method === 'page.info') return evalJson(tabId, pageInfoExpr())
  if (method === 'page.frames') return listFrames(tabId)
  if (method === 'page.extract') {
    const expr = extractExpr(params.kind, params.selector, params.limit)
    if (params.frameId) {
      const value = await evalInFrame(tabId, params.frameId, expr)
      return typeof value === 'string' ? (() => { try { return JSON.parse(value) } catch { return value } })() : value
    }
    return evalJson(tabId, expr)
  }
  if (method === 'page.eval') {
    try {
      const value = params.frameId
        ? await evalInFrame(tabId, params.frameId, params.expr)
        : await evalPage(tabId, params.expr)
      return { ok: true, value }
    } catch (error) {
      return { ok: false, error: error.message }
    }
  }
  if (method === 'dom.interact') {
    if (params.action === 'wait') {
      const timeoutMs = params.timeoutMs || 5000
      const deadline = Date.now() + timeoutMs
      const sel = params.selector
      while (Date.now() < deadline) {
        if (sel) {
          const found = await evalPage(tabId, `!!document.querySelector(${JSON.stringify(sel)})`)
          if (found) return { ok: true, waitedMs: timeoutMs - (deadline - Date.now()), selector: sel }
        } else {
          return { ok: true, waitedMs: timeoutMs }
        }
        await new Promise((res) => setTimeout(res, 200))
      }
      return { ok: false, error: 'wait timed out' }
    }
    return domInteract(tabId, params)
  }
  if (method === 'page.navigate') {
    // back/forward are history navigation via page eval.
    return evalJson(tabId, navigateExpr(params.action, params.url))
  }
  if (method === 'page.console') {
    const rec = cdp.attached.get(tabId)
    const buf = rec ? rec.consoleBuffer : []
    let items = buf.slice(-(params.limit || 100))
    if (params.level) items = items.filter((i) => i.level === params.level)
    return { items, count: items.length }
  }
  if (method === 'page.network') {
    const rec = cdp.attached.get(tabId)
    const buf = rec ? rec.networkBuffer : []
    return { items: buf.slice(-(params.limit || 50)), count: buf.length }
  }
  if (method === 'page.screenshot') {
    const shot = await captureScreenshot(tabId, params.fullPage === true)
    if (!shot.ok) return { ok: false, error: shot.error }
    let dims = null
    try {
      dims = await evalJson(tabId, `(function(){ var d = document.documentElement; return JSON.stringify({ width: window.innerWidth, height: window.innerHeight, fullWidth: d.scrollWidth, fullHeight: d.scrollHeight }); })()`)
    } catch { /* best effort */ }
    return { data: shot.data, width: dims && dims.width, height: dims && dims.height, fullWidth: dims && dims.fullWidth, fullHeight: dims && dims.fullHeight }
  }
  return { ok: false, error: 'unknown method ' + method }
}

function withCdpTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: `${label} timed out after ${ms}ms` }), ms)),
  ])
}

async function captureScreenshot(tabId, fullPage) {
  // Chrome does not composite a hidden or occluded tab, and Page.captureScreenshot
  // then never resolves. Try the cheap path first, then bring the page to front,
  // then fall back to the renderer-only surface. The whole chain stays under the
  // bridge's command timeout so a failure reads as an error, not a hang.
  const options = { format: 'png', captureBeyondViewport: fullPage, fromSurface: true }
  let r = await withCdpTimeout(cdpSend(tabId, 'Page.captureScreenshot', options), 2000, 'screenshot')
  if (!r.ok && /timed out/i.test(r.error || '')) {
    try {
      const tab = await chrome.tabs.get(tabId)
      if (!tab.active) await chrome.tabs.update(tabId, { active: true })
    } catch { /* best effort */ }
    await withCdpTimeout(cdpSend(tabId, 'Page.bringToFront', {}), 1000, 'bringToFront')
    r = await withCdpTimeout(cdpSend(tabId, 'Page.captureScreenshot', options), 4000, 'screenshot')
  }
  if (!r.ok && /timed out/i.test(r.error || '')) {
    r = await withCdpTimeout(cdpSend(tabId, 'Page.captureScreenshot', { ...options, fromSurface: false }), 2000, 'screenshot')
  }
  if (!r.ok) return { ok: false, error: r.error }
  return { ok: true, data: r.result.data }
}

/* ---------------- bridge WebSocket ---------------- */

async function currentTabInfo() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
  const tab = tabs[0]
  if (!tab) return null
  return { id: tab.id, url: tab.url, title: tab.title }
}

async function sendStatusNotify() {
  if (!bridge.ws || !bridge.connected) return
  try {
    const [tabs, pageInfo] = await Promise.all([chrome.tabs.query({}), currentTabInfo()])
    const payload = {
      type: 'notify', event: 'connected',
      data: {
        tabs: tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active, windowId: t.windowId })),
        pageInfo,
        humanMouse: bridge.humanMouse === true,
        humanMouseSpeed: bridge.humanMouseSpeed,
        autoAttachChildTabs: bridge.autoAttachChildTabs === true,
        controlledTabIds: [...bridge.controlledTabIds],
      },
    }
    bridge.ws.send(JSON.stringify(payload))
  } catch { /* ignore */ }
}

function handleWsMessage(text) {
  let msg
  try { msg = JSON.parse(text) } catch { return }

  if (msg.type === 'hello-ok') {
    bridge.connected = true
    bridge.handshakeOk = true
    updateBadge()
    sendStatusNotify()
    return
  }
  if (msg.type === 'error') {
    bridge.connected = false
    bridge.handshakeOk = false
    updateBadge()
    return
  }
  if (msg.type === 'command') {
    handleCommand(msg)
      .then((result) => {
        if (bridge.ws && bridge.connected) bridge.ws.send(JSON.stringify({ type: 'respond', id: msg.id, result }))
      })
      .catch((error) => {
        if (bridge.ws && bridge.connected) bridge.ws.send(JSON.stringify({ type: 'respond', id: msg.id, error: { message: error.message } }))
      })
  }
}

async function connectBridge() {
  const saved = await chrome.storage.local.get(['port', 'token'])
  bridge.port = saved.port ? parseInt(saved.port, 10) : 8787
  bridge.token = saved.token || ''
  if (!bridge.token) { updateBadge(); return { ok: false, error: 'no token stored' } }
  bridge.userDisconnected = false

  return new Promise((resolve) => {
    let settled = false
    // The token travels in the upgrade query so the bridge can reject unpaired
    // clients before completing the handshake (a web page cannot know it).
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/bridge?token=${encodeURIComponent(bridge.token)}`)
    bridge.ws = ws

    ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', token: bridge.token }))
    ws.onmessage = (e) => {
      let msg
      try { msg = JSON.parse(e.data) } catch { return }
      if (msg.type === 'hello-ok' && !settled) { settled = true; resolve({ ok: true }) }
      else if (msg.type === 'error' && !settled) { settled = true; resolve({ ok: false, error: msg.error }) }
      handleWsMessage(e.data)
    }
    ws.onclose = () => {
      bridge.ws = null
      bridge.connected = false
      bridge.handshakeOk = false
      updateBadge()
      if (bridge.token && !bridge.userDisconnected) scheduleReconnect()
    }
    ws.onerror = () => {}

    setTimeout(() => {
      if (!settled) { settled = true; resolve({ ok: false, error: 'connect timeout' }) }
    }, 5000)
  })
}

function scheduleReconnect() {
  setTimeout(() => {
    if (!bridge.connected && bridge.token && !bridge.userDisconnected) connectBridge().catch(() => {})
  }, 2000)
}

function disconnectBridge() {
  bridge.userDisconnected = true
  if (bridge.ws) {
    try { bridge.ws.send(JSON.stringify({ type: 'notify', event: 'disconnected' })) } catch { /* ignore */ }
    bridge.ws.close()
  }
  bridge.ws = null
  bridge.connected = false
  bridge.handshakeOk = false
  updateBadge()
}

/* ---------------- message API (popup + panel) ---------------- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  ;(async () => {
    switch (msg.type) {
      case 'get-status': {
        let currentTab = null
        try {
          const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
          currentTab = tabs[0] ? { id: tabs[0].id, url: tabs[0].url, title: tabs[0].title } : null
        } catch { /* ignore */ }
        sendResponse({ connected: bridge.connected, port: bridge.port, hasToken: !!bridge.token, currentTab })
        break
      }
      case 'connect': {
        if (msg.port) bridge.port = parseInt(msg.port, 10)
        if (msg.token) bridge.token = msg.token
        await chrome.storage.local.set({ port: bridge.port, token: bridge.token })
        const r = await connectBridge()
        sendResponse(r)
        break
      }
      case 'disconnect': {
        disconnectBridge()
        sendResponse({ ok: true })
        break
      }
      case 'get-tabs': {
        const tabs = await chrome.tabs.query({})
        sendResponse({ tabs: tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active })), controlledTabIds: [...bridge.controlledTabIds] })
        break
      }
      case 'set-controlled-tabs': {
        const ids = Array.isArray(msg.tabIds) ? msg.tabIds.filter((n) => Number.isInteger(n)) : []
        bridge.controlledTabIds = new Set(ids)
        await chrome.storage.local.set({ controlledTabIds: [...bridge.controlledTabIds] })
        sendResponse({ ok: true, controlledTabIds: [...bridge.controlledTabIds] })
        sendStatusNotify()
        break
      }
      case 'artifact': {
        // DevTools panel forwards a selection/extraction result to the bridge.
        if (bridge.ws && bridge.connected) {
          bridge.ws.send(JSON.stringify({ type: 'notify', event: msg.event || 'extraction', data: msg.data }))
          sendResponse({ ok: true })
        } else {
          sendResponse({ ok: false, error: 'bridge not connected' })
        }
        break
      }
      case 'set-human-mouse': {
        bridge.humanMouse = msg.enabled === true
        await chrome.storage.local.set({ humanMouse: bridge.humanMouse })
        sendResponse({ ok: true, humanMouse: bridge.humanMouse })
        break
      }
      case 'get-human-mouse': {
        sendResponse({ humanMouse: bridge.humanMouse === true })
        break
      }
      case 'set-human-mouse-speed': {
        bridge.humanMouseSpeed = clampSpeed(msg.speed)
        await chrome.storage.local.set({ humanMouseSpeed: bridge.humanMouseSpeed })
        sendResponse({ ok: true, humanMouseSpeed: bridge.humanMouseSpeed })
        break
      }
      case 'set-auto-attach': {
        bridge.autoAttachChildTabs = msg.enabled === true
        await chrome.storage.local.set({ autoAttachChildTabs: bridge.autoAttachChildTabs })
        sendResponse({ ok: true, autoAttachChildTabs: bridge.autoAttachChildTabs })
        sendStatusNotify()
        break
      }
      default:
        sendResponse({ ok: false, error: 'unknown message type ' + msg.type })
    }
  })().catch((error) => sendResponse({ ok: false, error: error.message }))
  return true
})

/* ---------------- lifecycle ---------------- */

chrome.runtime.onStartup.addListener(() => {
  updateBadge()
  chrome.storage.local.get(['token'], (saved) => {
    if (saved.token) connectBridge().catch(() => {})
  })
})

chrome.runtime.onInstalled.addListener(() => updateBadge())

// Toolbar icon click opens the side panel.
try {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {})
} catch { /* sidePanel unavailable */ }

// Drop closed tabs from the controlled whitelist.
chrome.tabs.onRemoved.addListener((tabId) => {
  cdp.attached.delete(tabId)
  if (bridge.controlledTabIds.has(tabId)) {
    bridge.controlledTabIds.delete(tabId)
    chrome.storage.local.set({ controlledTabIds: [...bridge.controlledTabIds] }).catch(() => {})
  }
})

// A tab opened from an attached tab (target="_blank", window.open) joins the
// controlled set only when the user turned auto-attach on, and only when its
// opener is attached — tabs you open yourself stay yours.
chrome.tabs.onCreated.addListener((tab) => {
  if (!bridge.autoAttachChildTabs) return
  if (!tab || !Number.isInteger(tab.id)) return
  if (!Number.isInteger(tab.openerTabId)) return
  if (!bridge.controlledTabIds.has(tab.openerTabId)) return
  bridge.controlledTabIds.add(tab.id)
  chrome.storage.local.set({ controlledTabIds: [...bridge.controlledTabIds] }).catch(() => {})
  sendStatusNotify()
})

updateBadge()
// Auto-connect whenever the service worker (re)starts and a token is stored,
// so the connection survives extension reloads without a manual Connect.
chrome.storage.local.get(['token', 'humanMouse', 'humanMouseSpeed', 'controlledTabIds', 'autoAttachChildTabs'], (saved) => {
  if (saved.humanMouse) bridge.humanMouse = true
  if (saved.humanMouseSpeed !== undefined) bridge.humanMouseSpeed = clampSpeed(saved.humanMouseSpeed)
  if (saved.autoAttachChildTabs) bridge.autoAttachChildTabs = true
  if (Array.isArray(saved.controlledTabIds)) bridge.controlledTabIds = new Set(saved.controlledTabIds.filter((n) => Number.isInteger(n)))
  if (saved.token) connectBridge().catch(() => {})
})

// Heartbeat: keep the bridge's tab list and current-page info fresh.
setInterval(() => {
  if (bridge.ws && bridge.connected) sendStatusNotify()
}, 25_000)
