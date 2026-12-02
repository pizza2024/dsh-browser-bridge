/* DSH Browser Bridge — browser action popup. Controls the persistent background
 * connection and selects which tab the agent operates. */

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

async function renderTabs() {
  const res = await send({ type: 'get-tabs' })
  if (!res.tabs) return
  const box = $('tabs')
  box.innerHTML = ''
  const currentTabId = res.currentTabId
  for (const t of res.tabs) {
    const label = document.createElement('label')
    label.className = 'tab' + (t.id === currentTabId ? ' selected' : '')
    const radio = document.createElement('input')
    radio.type = 'radio'
    radio.name = 'tab'
    radio.value = String(t.id)
    radio.checked = t.id === currentTabId
    radio.addEventListener('change', async () => {
      await send({ type: 'set-tab', tabId: t.id })
      renderTabs()
    })
    const title = document.createElement('span')
    title.textContent = t.title || '(no title)'
    const url = document.createElement('span')
    url.className = 'url'
    url.textContent = t.url || ''
    label.appendChild(radio)
    label.appendChild(title)
    label.appendChild(url)
    box.appendChild(label)
  }
}

async function refresh() {
  const saved = await chrome.storage.local.get(['port', 'token', 'humanMouse', 'humanMouseSpeed'])
  if (saved.port) $('port').value = saved.port
  if (saved.token) $('token').value = saved.token
  $('human-mouse').checked = saved.humanMouse === true
  const speed = saved.humanMouseSpeed !== undefined ? saved.humanMouseSpeed : 1.0
  $('human-mouse-speed').value = speed
  $('speed-value').textContent = Number(speed).toFixed(1) + 'x'
  const status = await send({ type: 'get-status' })
  renderStatus(status)
  renderTabs()
}

$('human-mouse').addEventListener('change', async () => {
  const enabled = $('human-mouse').checked
  await chrome.storage.local.set({ humanMouse: enabled })
  await send({ type: 'set-human-mouse', enabled })
})

$('human-mouse-speed').addEventListener('input', async () => {
  const speed = parseFloat($('human-mouse-speed').value)
  $('speed-value').textContent = speed.toFixed(1) + 'x'
  await chrome.storage.local.set({ humanMouseSpeed: speed })
  await send({ type: 'set-human-mouse-speed', speed })
})

$('connect').addEventListener('click', async () => {
  const port = parseInt($('port').value, 10) || 8787
  const token = $('token').value.trim()
  if (!token) { $('status').textContent = 'Need token'; return }
  const r = await send({ type: 'connect', port, token })
  if (r.ok) { renderStatus({ connected: true }); renderTabs() }
  else { renderStatus({ connected: false }); $('status').textContent = r.error || 'Connect failed' }
})

$('disconnect').addEventListener('click', async () => {
  await send({ type: 'disconnect' })
  renderStatus({ connected: false })
})

document.addEventListener('DOMContentLoaded', refresh)
