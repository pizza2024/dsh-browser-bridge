/**
 * Human slash commands for the browser bridge. Registered against `ctx.commands`
 * so they run directly on the agent without becoming a model message.
 */

function artifactText(artifact) {
  const time = new Date(artifact.ts).toLocaleString()
  const body = typeof artifact.data === 'string' ? artifact.data : JSON.stringify(artifact.data, null, 2)
  return `## ${artifact.title} (${artifact.kind}, ${time})\n\`\`\`\n${body}\n\`\`\``
}

export function registerCommands(ctx, bridge) {
  ctx.commands.register({
    name: 'browser-status',
    description: 'Show the browser bridge connection, page, tabs, and collected artifacts',
    handler: () => {
      const s = bridge.status()
      const lines = [
        `Connected: ${s.connected}`,
        `Port: ${s.port}`,
        `Allow control: ${s.allowControl}`,
        `Artifacts: ${s.artifactCount}`,
      ]
      if (s.pageInfo) lines.push(`Page: ${s.pageInfo.url ?? ''} ${s.pageInfo.title ? `(${s.pageInfo.title})` : ''}`)
      if (Array.isArray(s.tabs) && s.tabs.length > 0) {
        lines.push('Tabs:')
        for (const tab of s.tabs) lines.push(`  - [${tab.active ? '*' : ' '}] ${tab.title ?? ''} ${tab.url ?? ''}`)
      }
      return { kind: 'success', text: lines.join('\n') }
    },
  })

  ctx.commands.register({
    name: 'browser-token',
    description: 'Show the bridge pairing token to enter in the Chrome extension side panel',
    handler: () => ({ kind: 'success', text: `Bridge token: ${bridge.getToken()}\nPaste it into the DSH Browser Bridge side panel in Chrome, then click Connect.` }),
  })

  ctx.commands.register({
    name: 'browser-send',
    description: 'Send collected browser artifacts into the agent context',
    input: { hint: '<id|all|latest>' },
    handler: ({ agent, rawInput }) => {
      const artifacts = bridge.listArtifacts()
      if (artifacts.length === 0) return { kind: 'error', text: 'No artifacts collected yet.' }
      const arg = (rawInput || 'latest').trim()
      let selected
      if (arg === 'all') {
        selected = artifacts
      } else if (arg === 'latest') {
        selected = [artifacts[0]]
      } else {
        selected = artifacts.filter((a) => a.id === arg || a.id.startsWith(arg))
      }
      if (selected.length === 0) return { kind: 'error', text: `No artifact matches "${arg}".` }
      const text = selected.map(artifactText).join('\n\n')
      agent.inject({ content: [{ type: 'text', text }], source: { kind: 'browser-bridge' } })
      return { kind: 'success', text: `Injected ${selected.length} artifact(s) into the agent context.` }
    },
  })

  ctx.commands.register({
    name: 'browser-clear',
    description: 'Clear collected browser artifacts',
    handler: () => {
      bridge.clearArtifacts()
      return { kind: 'success', text: 'Cleared browser artifacts.' }
    },
  })

  ctx.commands.register({
    name: 'browser-allow',
    description: 'Enable or disable agent control of the page',
    input: { hint: '<on|off|status>' },
    handler: async ({ rawInput }) => {
      const arg = (rawInput || 'status').trim().toLowerCase()
      if (arg === 'on' || arg === 'off') {
        const value = arg === 'on'
        bridge.setAllowControl(value)
        try {
          const creds = ctx.credentials
          if (creds && typeof creds.modifyRecord === 'function') {
            await creds.modifyRecord('dsh-browser-bridge/allow-control', () => ({ kind: 'grant', payload: { allowControl: value } }))
          }
        } catch (error) {
          ctx.logger?.warn?.(`[dsh-browser-bridge] could not persist allow-control: ${error.message}`)
        }
        return { kind: 'success', text: `Browser control ${value ? 'enabled' : 'disabled'} (persisted).` }
      }
      return { kind: 'success', text: `Browser control is ${bridge.allowControl() ? 'on' : 'off'}.` }
    },
  })
}
