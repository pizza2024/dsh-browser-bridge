/* DSH Browser Bridge — side panel. Persistent control panel: connection,
 * multi-select controlled tabs, and the human-mouse visuals. */

const $ = (id) => document.getElementById(id)

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message })
      else resolve(resp || { ok: false, error: 'no response' })
    })
  })
}

function renderStatus(status) {
  const on = status.connected === true
  $('dot').className = 'dot ' + (on ? 'on' : 'off')
  $('status').textContent = on ? 'Connected' : 'Disconnected'
  $('connect').disabled = on
  $('disconnect').disabled = !on
}

let controlled = new Set()

function renderTabs(tabs) {
  const box = $('tabs')
  box.innerHTML = ''
  for (const t of tabs) {
    const label = document.createElement('label')
    label.className = 'tab'
    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.checked = controlled.has(t.id)
    cb.addEventListener('change', () => {
      if (cb.checked) controlled.add(t.id)
      else controlled.delete(t.id)
      persistControlled()
    })
    const title = document.createElement('span')
    title.textContent = t.title || '(no title)'
    const url = document.createElement('span')
    url.className = 'url'
    url.textContent = t.url || ''
    label.appendChild(cb)
    label.appendChild(title)
    label.appendChild(url)
    box.appendChild(label)
  }
}

async function persistControlled() {
  await send({ type: 'set-controlled-tabs', tabIds: [...controlled] })
}

async function refreshTabs() {
  const res = await send({ type: 'get-tabs' })
  if (Array.isArray(res.tabs)) {
    controlled = new Set((res.controlledTabIds || []).filter((n) => Number.isInteger(n)))
    renderTabs(res.tabs)
  }
}

async function refresh() {
  const saved = await chrome.storage.local.get(['port', 'token', 'humanMouse', 'humanMouseSpeed', 'autoAttachChildTabs'])
  if (saved.port) $('port').value = saved.port
  if (saved.token) $('token').value = saved.token
  $('human-mouse').checked = saved.humanMouse === true
  $('auto-attach').checked = saved.autoAttachChildTabs === true
  const speed = saved.humanMouseSpeed !== undefined ? saved.humanMouseSpeed : 1.0
  $('human-mouse-speed').value = speed
  $('speed-value').textContent = Number(speed).toFixed(1) + 'x'
  renderStatus(await send({ type: 'get-status' }))
  refreshTabs()
}

$('connect').addEventListener('click', async () => {
  const port = parseInt($('port').value, 10) || 8787
  const token = $('token').value.trim()
  if (!token) { $('status').textContent = 'Need token'; return }
  const r = await send({ type: 'connect', port, token })
  if (r.ok) { renderStatus({ connected: true }); refreshTabs() }
  else { renderStatus({ connected: false }); $('status').textContent = r.error || 'Connect failed' }
})

$('disconnect').addEventListener('click', async () => {
  await send({ type: 'disconnect' })
  renderStatus({ connected: false })
})

$('select-all').addEventListener('click', async () => {
  const res = await send({ type: 'get-tabs' })
  if (Array.isArray(res.tabs)) {
    controlled = new Set(res.tabs.map((t) => t.id))
    renderTabs(res.tabs)
    persistControlled()
  }
})

$('select-none').addEventListener('click', async () => {
  controlled = new Set()
  const res = await send({ type: 'get-tabs' })
  if (Array.isArray(res.tabs)) renderTabs(res.tabs)
  persistControlled()
})

$('human-mouse').addEventListener('change', async () => {
  const enabled = $('human-mouse').checked
  await chrome.storage.local.set({ humanMouse: enabled })
  await send({ type: 'set-human-mouse', enabled })
})

$('auto-attach').addEventListener('change', async () => {
  const enabled = $('auto-attach').checked
  await chrome.storage.local.set({ autoAttachChildTabs: enabled })
  await send({ type: 'set-auto-attach', enabled })
  refreshTabs()
})

$('human-mouse-speed').addEventListener('input', async () => {
  const speed = parseFloat($('human-mouse-speed').value)
  $('speed-value').textContent = speed.toFixed(1) + 'x'
  await chrome.storage.local.set({ humanMouseSpeed: speed })
  await send({ type: 'set-human-mouse-speed', speed })
})

document.addEventListener('DOMContentLoaded', refresh)
