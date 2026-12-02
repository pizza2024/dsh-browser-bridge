/**
 * DSH browser bridge: Client half. A minimal badge in the composer dock that
 * tells users the bridge exists and points them at the slash commands and the
 * companion Chrome extension's side panel. It renders no live state (that
 * requires a Remote); status is available via /browser-status and the side
 * panel itself.
 */

window.__ModuleLoader__.load({
  id: '@pizza2024/dsh-browser-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    function BridgeBadge() {
      return h('span', {
        title: 'DSH Browser Bridge — load the companion Chrome extension, click its toolbar icon to open the side panel, then use /browser-status and the browser_* tools.',
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          fontSize: '12px',
          lineHeight: 1,
          color: 'var(--dsw-alias-text-secondary, #888)',
          padding: '4px 8px',
        },
      },
        h('span', {
          style: { display: 'inline-block', width: '8px', height: '8px', borderRadius: '50%', background: 'var(--dsw-alias-accent, #247bbf)' },
        }),
        h('span', null, 'Browser Bridge'),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'dsh-browser-bridge', order: 5,
        }, BridgeBadge))
      },
    }
  },
})
