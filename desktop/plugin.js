// hermes-swarm Desktop pane (optional, read-only).
//
// Public Desktop Plugin SDK only: imports from @hermes/plugin-sdk, react and
// react/jsx-runtime; no JSX (the disk file loads uncompiled), no DOM patching,
// no eval. Data comes from this package's own backend namespace through
// ctx.rest('/board') -> GET /api/plugins/hermes-swarm/board (dashboard/plugin_api.py).

import { host } from '@hermes/plugin-sdk'
import { useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

let rest = null

function SwarmPane() {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    const load = async () => {
      if (!rest) return
      try {
        const answer = await rest('/board?limit=50')
        if (alive) {
          setData(answer)
          setError('')
        }
      } catch (err) {
        if (alive) setError(String((err && err.message) || err))
      }
    }
    load()
    const timer = window.setInterval(load, 3000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [])

  if (error && !data) {
    return jsx('div', {
      className: 'p-3 text-sm text-(--ui-text-tertiary)',
      children: `Swarm board unavailable: ${error}`
    })
  }
  if (!data || !data.available || !data.swarm) {
    return jsx('div', {
      className: 'p-3 text-sm text-(--ui-text-tertiary)',
      children: 'No swarm in this profile yet. Start one with /swarm <task> in a chat.'
    })
  }

  const posts = (data.posts || []).map((post) =>
    jsx('div', {
      key: post.seq,
      className: 'border-b border-(--ui-stroke-secondary) py-1',
      children: jsxs('div', {
        children: [
          jsx('span', {
            className: 'text-(--ui-accent)',
            children: `#${post.seq} ${post.author}: `
          }),
          jsx('span', { children: post.text })
        ]
      })
    }, `post-${post.seq}`)
  )

  const roster = (data.roster || []).map((member) =>
    jsx('div', {
      key: member.name,
      className: 'py-0.5',
      children: `@${member.name} [${member.state}] ${member.role}`
        + (member.grp ? ` group=${member.grp}` : '')
        + (member.model_pin ? ` model=${member.model_pin}` : '')
        + (member.worktree_mode === 'branch' ? ` branch=${member.branch || '?'}` : '')
    }, `member-${member.name}`)
  )

  const mentions = (data.mentions || []).map((edge) =>
    jsx('div', {
      key: edge.edge,
      className: 'py-0.5 text-(--ui-text-tertiary)',
      children: `${edge.edge} (${edge.count})`
    }, `mention-${edge.edge}`)
  )

  return jsxs('div', {
    className: 'flex h-full flex-col gap-2 overflow-auto p-3 text-sm',
    children: [
      jsx('div', {
        className: 'font-medium',
        children: `Swarm ${data.swarm.id} [${data.swarm.status}]`
      }),
      jsx('div', {
        className: 'text-(--ui-text-tertiary)',
        children: data.swarm.task
      }),
      jsx('div', { className: 'font-medium pt-2', children: `Roster (${roster.length})` }),
      jsxs('div', { children: roster }),
      jsx('div', {
        className: 'font-medium pt-2',
        children: `Board (${data.posts.length} posts, ${data.pending_deliveries} queued deliveries)`
      }),
      jsxs('div', { children: posts }),
      jsx('div', { className: 'font-medium pt-2', children: 'Mention graph' }),
      jsxs('div', {
        children: mentions.length
          ? mentions
          : [jsx('div', { key: 'none', className: 'text-(--ui-text-tertiary)', children: 'no mentions yet' })]
      })
    ]
  })
}

export default {
  id: 'hermes-swarm',
  name: 'Swarm',
  defaultEnabled: false,
  register(ctx) {
    rest = ctx.rest
    host.notify({ kind: 'info', message: 'hermes-swarm pane registered' })
    ctx.register({
      id: 'pane',
      area: 'panes',
      title: 'swarm',
      data: { placement: 'right', width: '320px' },
      render: () => jsx(SwarmPane, {})
    })
  }
}
