/* DSH Browser Bridge — DevTools panel.
 * A lightweight UI for extracting/selecting page data on the inspected tab.
 * It no longer holds the bridge connection; results are forwarded to the
 * background service worker (which owns the persistent WebSocket). */

const $ = (id) => document.getElementById(id)

function log(text, cls) {
  const div = document.createElement('div')
  div.className = 'line' + (cls ? ' ' + cls : '')
  div.textContent = text
  const box = $('log')
  box.appendChild(div)
  box.scrollTop = box.scrollHeight
}

function evalInPage(expr) {
  return new Promise((resolve, reject) => {
    chrome.devtools.inspectedWindow.eval(expr, (result, exception) => {
      if (exception) reject(new Error(exception.isError ? (exception.value || exception.description) : exception.description))
      else resolve(result)
    })
  })
}

async function jsonEval(expr) {
  const raw = await evalInPage(expr)
  if (typeof raw !== 'string') return raw
  try { return JSON.parse(raw) } catch { return raw }
}

function sendArtifact(event, data) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'artifact', event, data }, (resp) => {
      if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message })
      else resolve(resp || { ok: false, error: 'no response' })
    })
  })
}

function pageInfo() {
  return jsonEval(`(function(){
    var metas = {};
    document.querySelectorAll('meta').forEach(function(m){
      var key = m.getAttribute('name') || m.getAttribute('property') || m.getAttribute('http-equiv');
      if (key) metas[key] = m.getAttribute('content') || '';
    });
    var og = {};
    document.querySelectorAll('meta[property^="og:"]').forEach(function(m){ og[m.getAttribute('property')] = m.getAttribute('content') || ''; });
    var canon = document.querySelector('link[rel="canonical"]');
    return JSON.stringify({ url: location.href, title: document.title, readyState: document.readyState, viewport: { width: window.innerWidth, height: window.innerHeight }, encoding: document.characterSet, meta: { description: metas.description || null, keywords: metas.keywords || null, robots: metas.robots || null, canonical: canon ? canon.href : null }, openGraph: og });
  })()`)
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
          return { tag: el.tagName, text: clip(el.innerText || el.textContent), html: clip(el.outerHTML), attributes: Object.fromEntries(Array.from(el.attributes).map(function(a){ return [a.name, a.value]; })) };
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
          return { action: f.action || null, method: (f.method || 'get').toUpperCase(), inputs: Array.from(f.querySelectorAll('input,select,textarea')).slice(0, 100).map(function(el){
            var label = null; if (el.id) { var l = document.querySelector('label[for="' + el.id + '"]'); if (l) label = clip(l.innerText); }
            return { tag: el.tagName, name: el.name || null, type: el.type || null, value: clip(el.value), placeholder: el.placeholder || null, label: label };
          }) };
        }) };
        break;
      }
      case 'tables': {
        var ts = Array.from(document.querySelectorAll('table')).slice(0, limit);
        out = { kind: kind, count: ts.length, items: ts.map(function(t){
          var rows = Array.from(t.querySelectorAll('tr')).slice(0, 50).map(function(tr){ return Array.from(tr.querySelectorAll('th,td')).map(function(c){ return clip(c.innerText || c.textContent); }); });
          return { caption: (t.caption ? clip(t.caption.innerText) : null), rows: rows };
        }) };
        break;
      }
      case 'meta': case 'openGraph': case 'jsonld': {
        var metas2 = {}, og2 = {};
        document.querySelectorAll('meta').forEach(function(m){ var key = m.getAttribute('name') || m.getAttribute('property') || m.getAttribute('http-equiv'); if (key) metas2[key] = m.getAttribute('content') || ''; });
        document.querySelectorAll('meta[property^="og:"]').forEach(function(m){ og2[m.getAttribute('property')] = m.getAttribute('content') || ''; });
        var jsonld = Array.from(document.querySelectorAll('script[type="application/ld+json"]')).slice(0, limit).map(function(s){ try { return JSON.parse(s.textContent); } catch { return { error: 'invalid JSON-LD' }; } });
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

async function refreshPageInfo() {
  try {
    const info = await pageInfo()
    $('page-info').textContent = JSON.stringify(info, null, 2)
  } catch (error) {
    $('page-info').textContent = 'Error: ' + error.message
  }
}

async function doExtract() {
  const kind = $('extract-kind').value
  const selector = $('extract-selector').value.trim() || undefined
  try {
    const data = await jsonEval(extractExpr(kind, selector, 50))
    log('Extracted ' + kind, 'ok')
    const r = await sendArtifact('extraction', { kind, selector, title: kind + (selector ? ' ' + selector : ''), data })
    log(r.ok ? 'Sent extraction to DSH.' : 'Send failed: ' + r.error, r.ok ? 'ok' : 'err')
  } catch (error) {
    log('Extract error: ' + error.message, 'err')
  }
}

/* ---------------- selection mode ---------------- */

let selecting = false

function startSelection() {
  if (selecting) return
  selecting = true
  $('select-mode').textContent = 'Selecting… (Esc to cancel)'
  log('Select an element on the page…')

  const script = `(function(){
    if (window.__dshSelectActive) return 'already';
    window.__dshSelectActive = true; window.__dshSelection = null;
    var overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #247bbf;background:rgba(36,123,191,0.15);transition:all .05s;';
    document.documentElement.appendChild(overlay);
    function cssPath(node){
      if (node.id) return '#' + CSS.escape(node.id);
      var parts = [], n = node;
      while (n && n.nodeType === 1 && n !== document.body) {
        var part = n.tagName.toLowerCase();
        if (n.className && typeof n.className === 'string') {
          var cls = n.className.trim().split(/\\s+/).filter(Boolean).slice(0,2).map(function(c){ return '.' + CSS.escape(c); }).join('');
          if (cls) part += cls;
        }
        parts.unshift(part); n = n.parentElement;
      }
      return parts.join(' > ');
    }
    function xpath(el){
      var parts = [], n = el;
      while (n && n.nodeType === 1) {
        var i = 1, s = n; while ((s = s.previousElementSibling)) if (s.tagName === n.tagName) i++;
        parts.unshift(n.tagName.toLowerCase() + '[' + i + ']'); n = n.parentElement;
      }
      return '/' + parts.join('/');
    }
    function build(el){
      var r = el.getBoundingClientRect();
      return { tag: el.tagName, css: cssPath(el), xpath: xpath(el), text: (el.innerText || el.textContent || '').slice(0, 1000), html: (el.outerHTML || '').slice(0, 2000), attributes: Object.fromEntries(Array.from(el.attributes).map(function(a){ return [a.name, a.value]; })), box: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }, url: location.href, title: document.title };
    }
    function onMove(e){ var el = e.target; if (el === overlay) return; var r = el.getBoundingClientRect(); overlay.style.left = r.left + 'px'; overlay.style.top = r.top + 'px'; overlay.style.width = r.width + 'px'; overlay.style.height = r.height + 'px'; }
    function onClick(e){ e.preventDefault(); e.stopPropagation(); cleanup(); window.__dshSelection = build(e.target); }
    function onKey(e){ if (e.key === 'Escape') { cleanup(); window.__dshSelection = { cancelled: true }; } }
    function cleanup(){ document.removeEventListener('mousemove', onMove, true); document.removeEventListener('click', onClick, true); document.removeEventListener('keydown', onKey, true); if (overlay.parentNode) overlay.parentNode.removeChild(overlay); window.__dshSelectActive = false; }
    document.addEventListener('mousemove', onMove, true); document.addEventListener('click', onClick, true); document.addEventListener('keydown', onKey, true);
    return 'selecting';
  })()`

  evalInPage(script).then(() => pollSelection())
}

async function pollSelection() {
  try {
    const result = await jsonEval('(function(){ var r = window.__dshSelection; window.__dshSelection = null; return r || null; })()')
    if (result === null || result === undefined) { if (selecting) setTimeout(pollSelection, 200); return }
    selecting = false
    $('select-mode').textContent = 'Select element'
    if (result.cancelled) { log('Selection cancelled.'); return }
    log('Selected: ' + result.css, 'ok')
    const r = await sendArtifact('selection', result)
    log(r.ok ? 'Sent selection to DSH.' : 'Send failed: ' + r.error, r.ok ? 'ok' : 'err')
  } catch (error) {
    selecting = false
    $('select-mode').textContent = 'Select element'
    log('Selection error: ' + error.message, 'err')
  }
}

function init() {
  $('extract').addEventListener('click', doExtract)
  $('select-mode').addEventListener('click', startSelection)
  refreshPageInfo()
  chrome.devtools.inspectedWindow.onResourceAdded.addListener(refreshPageInfo)
}

document.addEventListener('DOMContentLoaded', init)
