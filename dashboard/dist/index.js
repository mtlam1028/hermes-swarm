// hermes-swarm Web Dashboard tab — Antigravity-style live swarm view.
//
// Plain IIFE bundle (no build step). Uses the public dashboard Plugin SDK on
// window.__HERMES_PLUGIN_SDK__ and talks only to this plugin's own read-only
// backend: GET /api/plugins/hermes-swarm/board (dashboard/plugin_api.py).
//
// Animation semantics match desktop/plugin.js (kept in sync by hand because the
// desktop disk loader only allows its own import list):
//   - ACTIVE members pulse + spin an orbit ring; WAITING breathe; STOPPED dim;
//     KILLED cross out.
//   - New posts/mentions (post.seq delta) emit transient message-flow edges and
//     travelling dots; member state changes emit transition rings.
//   - prefers-reduced-motion disables motion and never starts the animation
//     ticker (state colours stay static).
//   - When no swarm is running the animation ticker is stopped; idle costs no
//     animation timers. The 3s read-only board poll remains while mounted.
//
// Default export surface for Node tests: window.__HERMES_SWARM_ANIM__ exposes the
// pure state logic (deriveAnimationState, createSwarmAnimator, ...) without
// requiring Electron or a browser DOM.
//
// VERIFICATION CAVEAT: the state logic is tested in Node by
// tests-js/animations.test.mjs; the actual browser pixel render is NOT verified
// in this build environment.

(function () {
  'use strict'

  const FLOW_TTL_MS = 2400
  const TRANSITION_TTL_MS = 1400
  const ANIMATION_TICK_MS = 250
  const POLL_MS = 3000
  const KNOWN_STATES = new Set(['active', 'waiting', 'stopped', 'killed'])
  const API_PATH = '/api/plugins/hermes-swarm/board?limit=50'

  function emptyAnimationState(reducedMotion, now) {
    return {
      swarmId: null,
      status: '',
      active: false,
      reducedMotion: Boolean(reducedMotion),
      animationEnabled: false,
      nodes: [],
      edges: [],
      flows: [],
      transitions: [],
      memberStates: {},
      lastSeq: 0,
      now: typeof now === 'number' ? now : 0,
      frame: 0
    }
  }

  function prefersReducedMotion(win) {
    if (!win || typeof win.matchMedia !== 'function') return false
    try {
      const mq = win.matchMedia('(prefers-reduced-motion: reduce)')
      return Boolean(mq && mq.matches)
    } catch (err) {
      return false
    }
  }

  function watchReducedMotion(win, onChange) {
    if (!win || typeof win.matchMedia !== 'function') return function () {}
    let mq = null
    try {
      mq = win.matchMedia('(prefers-reduced-motion: reduce)')
    } catch (err) {
      return function () {}
    }
    if (!mq) return function () {}
    const handler = function (event) {
      const next = event && typeof event.matches === 'boolean' ? event.matches : Boolean(mq.matches)
      onChange(next)
    }
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', handler)
      return function () {
        try {
          mq.removeEventListener('change', handler)
        } catch (err) {
          /* window gone */
        }
      }
    }
    if (typeof mq.addListener === 'function') {
      mq.addListener(handler)
      return function () {
        try {
          mq.removeListener(handler)
        } catch (err) {
          /* legacy cleanup */
        }
      }
    }
    return function () {}
  }

  function nodeMotion(state, options) {
    const opts = options || {}
    const activeSwarm = Boolean(opts.active)
    const motionEnabled = Boolean(opts.animationEnabled)
    if (state === 'killed') return 'gone'
    if (state === 'stopped') return 'dim'
    if (!activeSwarm) return 'static'
    if (!motionEnabled) return 'static'
    if (state === 'active') return 'orbit'
    if (state === 'waiting') return 'breathe'
    return 'static'
  }

  function transitionKind(from, to) {
    if (to === 'killed') return 'killed'
    if (to === 'stopped') return 'stopped'
    if (to === null) return from === 'killed' ? 'killed' : 'removed'
    if (from === null) return 'spawned'
    if (from === 'waiting' && to === 'active') return 'woke'
    if (from === 'active' && to === 'waiting') return 'finished'
    return 'changed'
  }

  function makeTransition(swarmId, name, from, to, now, index) {
    const kind = transitionKind(from, to)
    return {
      id: 'tr-' + swarmId + '-' + name + '-' + (from || 'new') + '-' + (to || 'gone') + '-' + now + '-' + index,
      name: name,
      from: from,
      to: to,
      kind: kind,
      at: now,
      until: now + TRANSITION_TTL_MS
    }
  }

  function parseMentionEdge(edge) {
    if (!edge || typeof edge !== 'string') return null
    const marker = ' -> '
    const idx = edge.indexOf(marker)
    if (idx < 0) return null
    const from = edge.slice(0, idx).trim()
    const to = edge.slice(idx + marker.length).trim().replace(/^@/, '')
    if (!from || !to) return null
    return { from: from, to: to }
  }

  function deriveAnimationState(prev, board, options) {
    const opts = options || {}
    const reducedMotion = Boolean(opts.reducedMotion)
    const now = typeof opts.now === 'number' ? opts.now : Date.now()
    const hasSeed = Boolean(board && board.available !== false && board.swarm && board.swarm.id)

    if (!hasSeed) {
      const base = emptyAnimationState(reducedMotion, now)
      base.frame = (prev && prev.frame) || 0
      return base
    }

    const swarm = board.swarm
    const swarmId = String(swarm.id)
    const status = String(swarm.status || '')
    const active = status === 'running'
    const animationEnabled = active && !reducedMotion
    const roster = Array.isArray(board.roster) ? board.roster : []
    const posts = Array.isArray(board.posts)
      ? board.posts.filter(function (post) { return post && typeof post.seq !== 'undefined' })
      : []
    const lastSeqNow = posts.reduce(function (max, post) {
      return Math.max(max, Number(post.seq) || 0)
    }, 0)

    const sameSwarm = Boolean(prev && prev.swarmId === swarmId)
    const baseline = !sameSwarm
    const prevStates = sameSwarm && prev.memberStates ? prev.memberStates : {}
    const prevSeq = sameSwarm && typeof prev.lastSeq === 'number' ? prev.lastSeq : lastSeqNow

    const carriedFlows = sameSwarm && animationEnabled && Array.isArray(prev.flows)
      ? prev.flows.filter(function (flow) { return flow && Number(flow.until) > now })
      : []
    const carriedTransitions = sameSwarm && animationEnabled && Array.isArray(prev.transitions)
      ? prev.transitions.filter(function (item) { return item && Number(item.until) > now })
      : []

    const transitions = []
    const currentStates = {}
    const nodes = []

    for (const member of roster) {
      if (!member || !member.name) continue
      const name = String(member.name)
      const state = String(member.state || 'unknown')
      currentStates[name] = state
      if (!baseline && animationEnabled) {
        if (!Object.prototype.hasOwnProperty.call(prevStates, name)) {
          transitions.push(makeTransition(swarmId, name, null, state, now, transitions.length))
        } else if (prevStates[name] !== state) {
          transitions.push(makeTransition(swarmId, name, prevStates[name], state, now, transitions.length))
        }
      }
      nodes.push({
        name: name,
        role: member.role || '',
        state: state,
        grp: member.grp || '',
        model_pin: member.model_pin || '',
        branch: member.branch || '',
        live: state === 'active' || state === 'waiting',
        motion: nodeMotion(state, { active: active, animationEnabled: animationEnabled }),
        pulse: animationEnabled && state === 'active',
        spin: animationEnabled && state === 'active',
        knownState: KNOWN_STATES.has(state)
      })
    }

    if (!baseline && animationEnabled) {
      for (const name of Object.keys(prevStates)) {
        if (!Object.prototype.hasOwnProperty.call(currentStates, name)) {
          transitions.push(makeTransition(swarmId, name, prevStates[name], null, now, transitions.length))
        }
      }
    }

    const flows = carriedFlows.slice()
    if (!baseline && animationEnabled) {
      const newPosts = posts
        .filter(function (post) { return (Number(post.seq) || 0) > prevSeq })
        .sort(function (a, b) { return (Number(a.seq) || 0) - (Number(b.seq) || 0) })
      for (const post of newPosts) {
        const from = String(post.author || 'coordinator')
        const mentions = Array.isArray(post.mentions) ? post.mentions : []
        const seq = Number(post.seq) || 0
        const text = String(post.text || '')
        if (mentions.length === 0) {
          flows.push({
            id: 'flow-' + swarmId + '-' + seq + '-post',
            seq: seq,
            from: from,
            to: 'coordinator',
            kind: 'post',
            text: text,
            at: now,
            until: now + FLOW_TTL_MS
          })
        } else {
          mentions.forEach(function (raw, index) {
            const to = String(raw || '').replace(/^@/, '')
            if (!to) return
            flows.push({
              id: 'flow-' + swarmId + '-' + seq + '-' + index + '-' + to,
              seq: seq,
              from: from,
              to: to,
              kind: 'mention',
              text: text,
              at: now,
              until: now + FLOW_TTL_MS
            })
          })
        }
      }
    }

    const edges = []
    const rawEdges = Array.isArray(board.mentions) ? board.mentions : []
    for (const item of rawEdges) {
      if (!item) continue
      const parsed = parseMentionEdge(item.edge)
      if (!parsed) continue
      const count = Number(item.count) || 1
      const flowing = animationEnabled && flows.some(
        function (flow) { return flow.from === parsed.from && flow.to === parsed.to }
      )
      edges.push({
        id: parsed.from + '->' + parsed.to,
        from: parsed.from,
        to: parsed.to,
        count: count,
        flowing: flowing
      })
    }

    const allTransitions = carriedTransitions.concat(transitions)
    const lastSeq = sameSwarm ? Math.max(prevSeq, lastSeqNow) : lastSeqNow

    return {
      swarmId: swarmId,
      status: status,
      active: active,
      reducedMotion: reducedMotion,
      animationEnabled: animationEnabled,
      nodes: nodes,
      edges: edges,
      flows: flows,
      transitions: allTransitions,
      memberStates: currentStates,
      lastSeq: lastSeq,
      now: now,
      frame: (prev && prev.frame) || 0
    }
  }

  function layoutSwarmNodes(roster, options) {
    const opts = options || {}
    const width = Number(opts.width) > 0 ? Number(opts.width) : 240
    const height = Number(opts.height) > 0 ? Number(opts.height) : 200
    const cx = typeof opts.cx === 'number' ? opts.cx : width / 2
    const cy = typeof opts.cy === 'number' ? opts.cy : height / 2
    const rx = typeof opts.rx === 'number' ? opts.rx : 82
    const ry = typeof opts.ry === 'number' ? opts.ry : 66
    const members = (Array.isArray(roster) ? roster : []).filter(function (member) {
      return member && member.name
    })
    const total = members.length
    return members.map(function (member, index) {
      const angle = total <= 1
        ? -Math.PI / 2
        : -Math.PI / 2 + (index * 2 * Math.PI) / total
      return {
        name: String(member.name),
        x: Math.round((cx + Math.cos(angle) * rx) * 10) / 10,
        y: Math.round((cy + Math.sin(angle) * ry) * 10) / 10
      }
    })
  }

  function createSwarmAnimator(options) {
    const opts = options || {}
    const intervalMs = Number(opts.intervalMs) > 0 ? Number(opts.intervalMs) : ANIMATION_TICK_MS
    const nowFn = typeof opts.now === 'function' ? opts.now : function () { return Date.now() }
    const setIntervalFn = typeof opts.setInterval === 'function'
      ? opts.setInterval
      : function (fn, ms) { return globalThis.setInterval(fn, ms) }
    const clearIntervalFn = typeof opts.clearInterval === 'function'
      ? opts.clearInterval
      : function (id) { return globalThis.clearInterval(id) }
    const onUpdate = typeof opts.onUpdate === 'function' ? opts.onUpdate : function () {}

    let reducedMotion = Boolean(opts.reducedMotion)
    let lastBoard = opts.board || null
    let state = emptyAnimationState(reducedMotion, nowFn())
    let timer = null
    let disposed = false

    function stopTimer() {
      if (timer !== null) {
        clearIntervalFn(timer)
        timer = null
      }
    }

    function syncTimer() {
      const shouldRun = !disposed && state.active && state.animationEnabled
      if (shouldRun && timer === null) {
        timer = setIntervalFn(function () { tick() }, intervalMs)
      } else if (!shouldRun && timer !== null) {
        stopTimer()
      }
    }

    function recompute(board) {
      state = deriveAnimationState(state, board, { reducedMotion: reducedMotion, now: nowFn() })
      return state
    }

    function update(board) {
      if (disposed) return state
      lastBoard = board
      recompute(board)
      syncTimer()
      return state
    }

    function setReducedMotion(value) {
      if (disposed) return state
      reducedMotion = Boolean(value)
      if (lastBoard) {
        recompute(lastBoard)
      } else {
        state = Object.assign({}, state, { reducedMotion: reducedMotion, animationEnabled: false })
      }
      syncTimer()
      return state
    }

    function tick() {
      if (disposed) {
        stopTimer()
        return state
      }
      if (!state.active || !state.animationEnabled) {
        stopTimer()
        return state
      }
      const now = nowFn()
      const flows = (state.flows || []).filter(function (flow) {
        return flow && Number(flow.until) > now
      })
      const transitions = (state.transitions || []).filter(function (item) {
        return item && Number(item.until) > now
      })
      const edges = (state.edges || []).map(function (edge) {
        return Object.assign({}, edge, {
          flowing: state.animationEnabled && flows.some(function (flow) {
            return flow.from === edge.from && flow.to === edge.to
          })
        })
      })
      const changed = flows.length !== (state.flows || []).length
        || transitions.length !== (state.transitions || []).length
      if (changed) {
        state = Object.assign({}, state, {
          flows: flows,
          transitions: transitions,
          edges: edges,
          now: now,
          frame: (state.frame || 0) + 1
        })
        onUpdate(state)
      }
      return state
    }

    function dispose() {
      disposed = true
      stopTimer()
    }

    if (lastBoard) update(lastBoard)

    return {
      update: update,
      setReducedMotion: setReducedMotion,
      tick: tick,
      dispose: dispose,
      getState: function () { return state },
      isRunning: function () { return timer !== null && !disposed }
    }
  }

  const api = {
    FLOW_TTL_MS: FLOW_TTL_MS,
    TRANSITION_TTL_MS: TRANSITION_TTL_MS,
    ANIMATION_TICK_MS: ANIMATION_TICK_MS,
    POLL_MS: POLL_MS,
    prefersReducedMotion: prefersReducedMotion,
    watchReducedMotion: watchReducedMotion,
    nodeMotion: nodeMotion,
    deriveAnimationState: deriveAnimationState,
    layoutSwarmNodes: layoutSwarmNodes,
    createSwarmAnimator: createSwarmAnimator
  }

  const root = typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : null)
  if (root) root.__HERMES_SWARM_ANIM__ = api

  if (typeof window === 'undefined') return
  const SDK = window.__HERMES_PLUGIN_SDK__
  const registry = window.__HERMES_PLUGINS__
  if (!SDK || !SDK.React || !registry || typeof registry.register !== 'function') return

  const React = SDK.React
  const h = React.createElement

  const STAGE_W = 240
  const STAGE_H = 200
  const CENTER = { x: 120, y: 98 }

  function shortName(name, maxLength) {
    const text = String(name || '')
    const limit = maxLength || 10
    return text.length > limit ? text.slice(0, limit - 1) + '…' : text
  }

  function SwarmStage(props) {
    const data = props.data
    const anim = props.anim
    const roster = Array.isArray(data && data.roster) ? data.roster : []
    const layout = layoutSwarmNodes(roster, {
      width: STAGE_W,
      height: STAGE_H,
      cx: CENTER.x,
      cy: CENTER.y - 4,
      rx: 82,
      ry: 64
    })
    const positions = {}
    layout.forEach(function (item) { positions[item.name] = item })

    function pointFor(name) {
      const key = String(name || '').replace(/^@/, '')
      return positions[key] || CENTER
    }

    const children = []
    const edges = Array.isArray(anim.edges) ? anim.edges : []
    edges.forEach(function (edge, index) {
      const start = pointFor(edge.from)
      const end = pointFor(edge.to)
      if (start.x === end.x && start.y === end.y) return
      const flowing = Boolean(anim.animationEnabled && edge.flowing)
      children.push(h('line', {
        key: 'edge-' + edge.id + '-' + index,
        x1: start.x,
        y1: start.y,
        x2: end.x,
        y2: end.y,
        className: 'hs-swarm-edge' + (flowing ? ' hs-swarm-edge-flow' : ''),
        style: { opacity: Math.min(1, 0.35 + (Number(edge.count) || 1) * 0.15) }
      }))
    })

    const flows = Array.isArray(anim.flows) ? anim.flows : []
    flows.forEach(function (flow, index) {
      const start = pointFor(flow.from)
      const end = pointFor(flow.to)
      if (start.x === end.x && start.y === end.y) return
      const path = 'M ' + start.x + ' ' + start.y + ' L ' + end.x + ' ' + end.y
      children.push(h('line', {
        key: 'flow-line-' + flow.id + '-' + index,
        x1: start.x,
        y1: start.y,
        x2: end.x,
        y2: end.y,
        className: 'hs-swarm-flow-edge'
      }))
      if (anim.animationEnabled) {
        children.push(h('circle', {
          key: 'flow-dot-' + flow.id + '-' + index,
          cx: start.x,
          cy: start.y,
          r: 3,
          className: 'hs-swarm-flow-dot',
          style: { offsetPath: 'path("' + path + '")' }
        }))
      }
    })

    const transitions = Array.isArray(anim.transitions) ? anim.transitions : []
    transitions.forEach(function (item, index) {
      const point = pointFor(item.name)
      children.push(h('circle', {
        key: 'transition-' + item.id + '-' + index,
        cx: point.x,
        cy: point.y,
        r: 11,
        className: 'hs-swarm-transition hs-transition-' + item.kind
      }))
    })

    const coreClass = !anim.active
      ? 'hs-swarm-core hs-swarm-core-idle'
      : (anim.animationEnabled ? 'hs-swarm-core hs-swarm-core-live' : 'hs-swarm-core hs-swarm-core-static')
    children.push(h('circle', {
      key: 'core',
      cx: CENTER.x,
      cy: CENTER.y,
      r: 12,
      className: coreClass
    }))
    children.push(h('text', {
      key: 'core-label',
      x: CENTER.x,
      y: CENTER.y + 3,
      className: 'hs-swarm-label',
      style: { fontSize: '6.5px' }
    }, 'core'))

    const nodes = Array.isArray(anim.nodes) ? anim.nodes : []
    nodes.forEach(function (node) {
      const point = pointFor(node.name)
      const groupChildren = [h('title', { key: 'title-' + node.name },
        '@' + node.name + ' [' + node.state + ']' + (node.role ? ' ' + node.role : ''))]
      if (node.spin) {
        groupChildren.push(h('circle', {
          key: 'orbit-' + node.name,
          cx: 0, cy: 0, r: 12,
          className: 'hs-swarm-orbit-ring'
        }))
      }
      groupChildren.push(h('circle', {
        key: 'core-' + node.name,
        cx: 0, cy: 0, r: 8,
        className: 'hs-swarm-node-core'
      }))
      if (node.state === 'killed') {
        groupChildren.push(h('line', {
          key: 'kill-a-' + node.name, x1: -5, y1: -5, x2: 5, y2: 5, className: 'hs-swarm-kill-slash'
        }))
        groupChildren.push(h('line', {
          key: 'kill-b-' + node.name, x1: -5, y1: 5, x2: 5, y2: -5, className: 'hs-swarm-kill-slash'
        }))
      } else if (node.state === 'active' || node.state === 'waiting') {
        groupChildren.push(h('circle', {
          key: 'dot-' + node.name,
          cx: 0, cy: 0, r: node.state === 'active' ? 2.4 : 2,
          className: 'hs-swarm-node-dot',
          style: { fill: node.state === 'active' ? 'var(--ui-accent, #38bdf8)' : '#f59e0b' }
        }))
      }
      groupChildren.push(h('text', {
        key: 'label-' + node.name,
        x: 0, y: 21,
        className: 'hs-swarm-label'
      }, shortName(node.name, 11)))
      children.push(h('g', {
        key: 'node-' + node.name,
        transform: 'translate(' + point.x + ' ' + point.y + ')',
        className: 'hs-swarm-node hs-swarm-state-' + node.state + ' hs-motion-' + node.motion
      }, groupChildren))
    })

    return h('div', { className: 'hs-swarm-stage' },
      h('svg', {
        viewBox: '0 0 ' + STAGE_W + ' ' + STAGE_H,
        className: 'hs-swarm-canvas',
        role: 'img',
        'aria-label': 'Swarm ' + (anim.swarmId || '') + ' activity: ' + (anim.status || 'idle')
      }, children))
  }

  function SwarmPage() {
    const dataState = React.useState(null)
    const errorState = React.useState('')
    const animState = React.useState(null)
    const data = dataState[0]
    const setData = dataState[1]
    const error = errorState[0]
    const setError = errorState[1]
    const animation = animState[0]
    const setAnimation = animState[1]

    React.useEffect(function () {
      let alive = true
      const animator = createSwarmAnimator({
        reducedMotion: prefersReducedMotion(window),
        intervalMs: ANIMATION_TICK_MS,
        onUpdate: function (next) {
          if (alive) setAnimation(next)
        }
      })
      const stopMotionWatch = watchReducedMotion(window, function (flag) {
        if (!alive) return
        setAnimation(animator.setReducedMotion(flag))
      })
      function load() {
        SDK.fetchJSON(API_PATH).then(function (answer) {
          if (!alive) return
          const next = animator.update(answer)
          setData(answer)
          setAnimation(next)
          setError('')
        }).catch(function (err) {
          if (alive) setError(String((err && err.message) || err))
        })
      }
      load()
      const timer = window.setInterval(load, POLL_MS)
      return function () {
        alive = false
        window.clearInterval(timer)
        stopMotionWatch()
        animator.dispose()
      }
    }, [])

    if (error && !data) {
      return h('div', { className: 'hs-swarm-empty' }, 'Swarm board unavailable: ' + error)
    }
    if (!data || !data.available || !data.swarm) {
      return h('div', { className: 'hs-swarm-empty' },
        'No swarm in this profile yet. Start one with /swarm <task> in a chat.')
    }

    const anim = animation || deriveAnimationState(null, data, { reducedMotion: false })
    const nodesByName = {}
    ;(anim.nodes || []).forEach(function (node) { nodesByName[node.name] = node })

    const rosterRows = (data.roster || []).map(function (member) {
      const node = nodesByName[member.name]
      const badge = node && node.motion !== 'static' && node.motion !== 'dim' && node.motion !== 'gone'
        ? ' ·' + node.motion
        : ''
      return h('div', {
        key: member.name,
        className: 'hs-swarm-roster-row hs-swarm-state-' + member.state
      }, '@' + member.name + ' [' + member.state + '] ' + member.role + badge
        + (member.grp ? ' group=' + member.grp : '')
        + (member.model_pin ? ' model=' + member.model_pin : '')
        + (member.worktree_mode === 'branch' ? ' branch=' + (member.branch || '?') : ''))
    })

    const postRows = (data.posts || []).map(function (post) {
      return h('div', { key: post.seq, className: 'hs-swarm-post' },
        h('span', { className: 'hs-swarm-post-author' }, '#' + post.seq + ' ' + post.author + ': '),
        h('span', null, post.text))
    })

    const mentionRows = (data.mentions || []).map(function (edge) {
      return h('div', { key: edge.edge, className: 'hs-swarm-mention' },
        edge.edge + ' (' + edge.count + ')')
    })

    const activityItems = []
    ;(anim.flows || []).slice(-3).forEach(function (flow) {
      activityItems.push(h('div', { key: 'act-' + flow.id, className: 'hs-swarm-activity-item' },
        '↝ ' + flow.from + ' → @' + flow.to + ' (' + flow.kind + ')'))
    })
    ;(anim.transitions || []).slice(-3).forEach(function (item) {
      activityItems.push(h('div', {
        key: 'act-' + item.id,
        className: 'hs-swarm-activity-item hs-transition-text-' + item.kind
      }, '@' + item.name + ' ' + (item.from || 'new') + ' → ' + (item.to || 'gone') + ' (' + item.kind + ')'))
    })

    const liveCount = (anim.nodes || []).filter(function (node) { return node.state === 'active' }).length
    const waitingCount = (anim.nodes || []).filter(function (node) { return node.state === 'waiting' }).length
    const motionLabel = anim.reducedMotion
      ? 'reduced motion'
      : (anim.animationEnabled ? 'live' : 'idle')

    return h('div', { className: 'hs-swarm-page' },
      h('div', { className: 'hs-swarm-head' },
        h('div', { className: 'hs-swarm-title' },
          'Swarm ' + data.swarm.id + ' [' + data.swarm.status + ']'),
        h('div', { className: 'hs-swarm-task' }, data.swarm.task),
        h('div', { className: 'hs-swarm-meta' },
          h('span', null, liveCount + ' active · ' + waitingCount + ' waiting · ' + (anim.status || 'idle')),
          h('span', null, motionLabel))),
      h(SwarmStage, { data: data, anim: anim }),
      h('div', { className: 'hs-swarm-section-title' }, 'Roster (' + (data.roster || []).length + ')'),
      h('div', null, rosterRows),
      h('div', { className: 'hs-swarm-section-title' }, 'Live flow'),
      h('div', { className: 'hs-swarm-activity' },
        activityItems.length
          ? activityItems
          : h('div', { className: 'hs-swarm-calm' },
            anim.animationEnabled ? 'listening for posts and mentions…' : 'animation idle')),
      h('div', { className: 'hs-swarm-section-title' },
        'Board (' + (data.posts || []).length + ' posts, ' + (data.pending_deliveries || 0) + ' queued deliveries)'),
      h('div', null, postRows),
      h('div', { className: 'hs-swarm-section-title' }, 'Mention graph'),
      h('div', null, mentionRows.length
        ? mentionRows
        : h('div', { className: 'hs-swarm-calm' }, 'no mentions yet')))
  }

  registry.register('hermes-swarm', SwarmPage)
})()
