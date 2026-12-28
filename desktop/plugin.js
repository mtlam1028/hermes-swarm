// hermes-swarm Desktop pane (optional, read-only) with live swarm animation.
//
// Public Desktop Plugin SDK only: imports from @hermes/plugin-sdk, react and
// react/jsx-runtime; no JSX (the disk file loads uncompiled), no DOM patching,
// no eval. Data comes from this package's own backend namespace through
// ctx.rest('/board') -> GET /api/plugins/hermes-swarm/board (dashboard/plugin_api.py).
//
// Antigravity-style live swarm view:
//   - ACTIVE workers pulse and carry a spinning orbit ring.
//   - WAITING workers breathe slowly; STOPPED dim; KILLED fade to a red cross.
//   - New board posts / mentions trigger transient message-flow edges and
//     travelling dots (message-flow triggers are derived from post.seq deltas).
//   - Member state changes (wake/finish/spawn/stop/kill) emit a transition ring.
//   - prefers-reduced-motion disables all motion (static state colours remain)
//     and never starts the animation ticker.
//   - When no swarm is running, the animation ticker is stopped and torn down,
//     so the idle pane costs no animation timers. (The existing read-only board
//     poll still runs while the pane is mounted.)
//
// VERIFICATION CAVEAT: the pure animation state logic below is covered in Node
// by tests-js/animations.test.mjs; the Electron SVG/CSS pixel render is NOT
// runtime-verified in this build environment. Only the state machine, timer
// lifecycle and ESM contract are proven.

import { host } from '@hermes/plugin-sdk'
import { useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

let restClient = null

export const FLOW_TTL_MS = 2400
export const TRANSITION_TTL_MS = 1400
export const ANIMATION_TICK_MS = 250

const KNOWN_STATES = new Set(['active', 'waiting', 'stopped', 'killed'])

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

export function prefersReducedMotion(win) {
  if (!win || typeof win.matchMedia !== 'function') return false
  try {
    const mq = win.matchMedia('(prefers-reduced-motion: reduce)')
    return Boolean(mq && mq.matches)
  } catch (err) {
    return false
  }
}

export function watchReducedMotion(win, onChange) {
  if (!win || typeof win.matchMedia !== 'function') return () => {}
  let mq = null
  try {
    mq = win.matchMedia('(prefers-reduced-motion: reduce)')
  } catch (err) {
    return () => {}
  }
  if (!mq) return () => {}
  const handler = (event) => {
    const next = event && typeof event.matches === 'boolean' ? event.matches : Boolean(mq.matches)
    onChange(next)
  }
  if (typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', handler)
    return () => {
      try {
        mq.removeEventListener('change', handler)
      } catch (err) {
        /* media query object went away with the window */
      }
    }
  }
  if (typeof mq.addListener === 'function') {
    mq.addListener(handler)
    return () => {
      try {
        mq.removeListener(handler)
      } catch (err) {
        /* legacy listener cleanup best effort */
      }
    }
  }
  return () => {}
}

export function nodeMotion(state, options) {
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
    id: `tr-${swarmId}-${name}-${from || 'new'}-${to || 'gone'}-${now}-${index}`,
    name,
    from,
    to,
    kind,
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
  return { from, to }
}

export function deriveAnimationState(prev, board, options) {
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
    ? board.posts.filter((post) => post && typeof post.seq !== 'undefined')
    : []
  const lastSeqNow = posts.reduce((max, post) => Math.max(max, Number(post.seq) || 0), 0)

  const sameSwarm = Boolean(prev && prev.swarmId === swarmId)
  const baseline = !sameSwarm
  const prevStates = sameSwarm && prev.memberStates ? prev.memberStates : {}
  const prevSeq = sameSwarm && typeof prev.lastSeq === 'number' ? prev.lastSeq : lastSeqNow

  const carriedFlows = sameSwarm && animationEnabled && Array.isArray(prev.flows)
    ? prev.flows.filter((flow) => flow && Number(flow.until) > now)
    : []
  const carriedTransitions = sameSwarm && animationEnabled && Array.isArray(prev.transitions)
    ? prev.transitions.filter((item) => item && Number(item.until) > now)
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
      name,
      role: member.role || '',
      state,
      grp: member.grp || '',
      model_pin: member.model_pin || '',
      branch: member.branch || '',
      live: state === 'active' || state === 'waiting',
      motion: nodeMotion(state, { active, animationEnabled }),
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
      .filter((post) => (Number(post.seq) || 0) > prevSeq)
      .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))
    for (const post of newPosts) {
      const from = String(post.author || 'coordinator')
      const mentions = Array.isArray(post.mentions) ? post.mentions : []
      const seq = Number(post.seq) || 0
      const text = String(post.text || '')
      if (mentions.length === 0) {
        flows.push({
          id: `flow-${swarmId}-${seq}-post`,
          seq,
          from,
          to: 'coordinator',
          kind: 'post',
          text,
          at: now,
          until: now + FLOW_TTL_MS
        })
      } else {
        mentions.forEach((raw, index) => {
          const to = String(raw || '').replace(/^@/, '')
          if (!to) return
          flows.push({
            id: `flow-${swarmId}-${seq}-${index}-${to}`,
            seq,
            from,
            to,
            kind: 'mention',
            text,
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
      (flow) => flow.from === parsed.from && flow.to === parsed.to
    )
    edges.push({
      id: `${parsed.from}->${parsed.to}`,
      from: parsed.from,
      to: parsed.to,
      count,
      flowing
    })
  }

  const allTransitions = carriedTransitions.concat(transitions)
  const lastSeq = sameSwarm ? Math.max(prevSeq, lastSeqNow) : lastSeqNow

  return {
    swarmId,
    status,
    active,
    reducedMotion,
    animationEnabled,
    nodes,
    edges,
    flows,
    transitions: allTransitions,
    memberStates: currentStates,
    lastSeq,
    now,
    frame: (prev && prev.frame) || 0
  }
}

export function layoutSwarmNodes(roster, options) {
  const opts = options || {}
  const width = Number(opts.width) > 0 ? Number(opts.width) : 240
  const height = Number(opts.height) > 0 ? Number(opts.height) : 200
  const cx = typeof opts.cx === 'number' ? opts.cx : width / 2
  const cy = typeof opts.cy === 'number' ? opts.cy : height / 2
  const rx = typeof opts.rx === 'number' ? opts.rx : 82
  const ry = typeof opts.ry === 'number' ? opts.ry : 66
  const members = (Array.isArray(roster) ? roster : []).filter((member) => member && member.name)
  const total = members.length
  return members.map((member, index) => {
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

export function createSwarmAnimator(options) {
  const opts = options || {}
  const intervalMs = Number(opts.intervalMs) > 0 ? Number(opts.intervalMs) : ANIMATION_TICK_MS
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const setIntervalFn = typeof opts.setInterval === 'function'
    ? opts.setInterval
    : (fn, ms) => globalThis.setInterval(fn, ms)
  const clearIntervalFn = typeof opts.clearInterval === 'function'
    ? opts.clearInterval
    : (id) => globalThis.clearInterval(id)
  const onUpdate = typeof opts.onUpdate === 'function' ? opts.onUpdate : () => {}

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
      timer = setIntervalFn(() => {
        tick()
      }, intervalMs)
    } else if (!shouldRun && timer !== null) {
      stopTimer()
    }
  }

  function recompute(board) {
    state = deriveAnimationState(state, board, { reducedMotion, now: nowFn() })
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
      state = { ...state, reducedMotion, animationEnabled: false }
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
    const flows = (state.flows || []).filter((flow) => flow && Number(flow.until) > now)
    const transitions = (state.transitions || []).filter((item) => item && Number(item.until) > now)
    const edges = (state.edges || []).map((edge) => ({
      ...edge,
      flowing: state.animationEnabled && flows.some(
        (flow) => flow.from === edge.from && flow.to === edge.to
      )
    }))
    const changed = flows.length !== (state.flows || []).length
      || transitions.length !== (state.transitions || []).length
    if (changed) {
      state = {
        ...state,
        flows,
        transitions,
        edges,
        now,
        frame: (state.frame || 0) + 1
      }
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
    update,
    setReducedMotion,
    tick,
    dispose,
    getState: () => state,
    isRunning: () => timer !== null && !disposed
  }
}

const SWARM_ANIMATION_CSS = `
.hs-swarm-stage {
  border: 1px solid var(--ui-stroke-secondary, rgba(148, 163, 184, 0.25));
  border-radius: 8px;
  background: radial-gradient(circle at 50% 45%, color-mix(in srgb, var(--ui-accent, #38bdf8) 10%, transparent), transparent 70%);
  overflow: hidden;
}
.hs-swarm-canvas { display: block; width: 100%; height: auto; }
.hs-swarm-edge {
  stroke: var(--ui-stroke-secondary, rgba(148, 163, 184, 0.35));
  stroke-width: 1;
  fill: none;
}
.hs-swarm-edge-flow {
  stroke: var(--ui-accent, #38bdf8);
  stroke-width: 1.4;
  stroke-dasharray: 4 4;
  animation: hs-swarm-dash 0.7s linear infinite;
}
.hs-swarm-flow-edge {
  stroke: var(--ui-accent, #38bdf8);
  stroke-width: 1.2;
  stroke-dasharray: 3 3;
  opacity: 0.85;
  animation: hs-swarm-dash 0.55s linear infinite;
}
.hs-swarm-flow-dot {
  fill: var(--ui-accent, #38bdf8);
  filter: drop-shadow(0 0 3px var(--ui-accent, #38bdf8));
  animation: hs-swarm-flow 1.2s ease-out forwards;
}
.hs-swarm-core {
  fill: color-mix(in srgb, var(--ui-accent, #38bdf8) 22%, transparent);
  stroke: var(--ui-accent, #38bdf8);
  stroke-width: 1.5;
}
.hs-swarm-core-live { animation: hs-swarm-pulse 1.5s ease-in-out infinite; }
.hs-swarm-core-idle, .hs-swarm-core-static { stroke: var(--ui-stroke-secondary, rgba(148, 163, 184, 0.45)); }
.hs-swarm-node-core {
  fill: color-mix(in srgb, var(--ui-text-primary, #e2e8f0) 12%, transparent);
  stroke: var(--ui-text-tertiary, #94a3b8);
  stroke-width: 1.4;
}
.hs-swarm-state-active .hs-swarm-node-core {
  stroke: var(--ui-accent, #38bdf8);
  fill: color-mix(in srgb, var(--ui-accent, #38bdf8) 22%, transparent);
}
.hs-swarm-state-waiting .hs-swarm-node-core {
  stroke: #f59e0b;
  fill: rgba(245, 158, 11, 0.12);
}
.hs-swarm-state-stopped .hs-swarm-node-core {
  stroke: var(--ui-text-tertiary, #94a3b8);
  opacity: 0.65;
}
.hs-swarm-state-killed .hs-swarm-node-core {
  stroke: #ef4444;
  fill: rgba(239, 68, 68, 0.15);
  opacity: 0.75;
}
.hs-motion-orbit .hs-swarm-node-core { animation: hs-swarm-pulse 1.4s ease-in-out infinite; }
.hs-motion-breathe .hs-swarm-node-core { animation: hs-swarm-breathe 3.2s ease-in-out infinite; }
.hs-swarm-orbit-ring {
  fill: none;
  stroke: var(--ui-accent, #38bdf8);
  stroke-width: 1;
  stroke-dasharray: 4 3;
  transform-box: fill-box;
  transform-origin: center;
  animation: hs-swarm-spin 2.4s linear infinite;
}
.hs-swarm-transition {
  fill: none;
  stroke: var(--ui-accent, #38bdf8);
  stroke-width: 1.4;
  transform-box: fill-box;
  transform-origin: center;
  animation: hs-swarm-transition 0.9s ease-out forwards;
}
.hs-transition-woke { stroke: #22c55e; }
.hs-transition-finished { stroke: #38bdf8; }
.hs-transition-stopped { stroke: var(--ui-text-tertiary, #94a3b8); }
.hs-transition-killed { stroke: #ef4444; }
.hs-transition-spawned { stroke: #a855f7; }
.hs-swarm-label {
  fill: var(--ui-text-secondary, #cbd5e1);
  font-size: 7px;
  text-anchor: middle;
  pointer-events: none;
}
.hs-swarm-kill-slash {
  stroke: #ef4444;
  stroke-width: 1.4;
  animation: hs-swarm-kill 0.6s ease-out both;
}
@keyframes hs-swarm-spin { to { transform: rotate(360deg); } }
@keyframes hs-swarm-pulse {
  0%, 100% { opacity: 0.7; transform: scale(0.94); }
  50% { opacity: 1; transform: scale(1.1); }
}
@keyframes hs-swarm-breathe {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 0.95; }
}
@keyframes hs-swarm-dash { to { stroke-dashoffset: -16; } }
@keyframes hs-swarm-flow {
  0% { opacity: 0; offset-distance: 0%; }
  12% { opacity: 1; }
  85% { opacity: 1; }
  100% { opacity: 0; offset-distance: 100%; }
}
@keyframes hs-swarm-transition {
  0% { opacity: 0.95; transform: scale(0.7); }
  100% { opacity: 0; transform: scale(1.9); }
}
@keyframes hs-swarm-kill {
  0% { opacity: 0; transform: scale(1.4); }
  100% { opacity: 1; transform: scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  .hs-swarm-stage *,
  .hs-swarm-stage *::before,
  .hs-swarm-stage *::after {
    animation: none !important;
    transition: none !important;
  }
}
`

const STAGE_W = 240
const STAGE_H = 200
const CENTER = { x: 120, y: 98 }

function shortName(name, maxLength) {
  const text = String(name || '')
  const limit = maxLength || 10
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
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
  for (const item of layout) positions[item.name] = item

  const pointFor = (name) => {
    const key = String(name || '').replace(/^@/, '')
    return positions[key] || CENTER
  }

  const children = []
  const edges = Array.isArray(anim.edges) ? anim.edges : []
  edges.forEach((edge, index) => {
    const start = pointFor(edge.from)
    const end = pointFor(edge.to)
    if (start.x === end.x && start.y === end.y) return
    const flowing = Boolean(anim.animationEnabled && edge.flowing)
    children.push(jsx('line', {
      x1: start.x,
      y1: start.y,
      x2: end.x,
      y2: end.y,
      className: `hs-swarm-edge${flowing ? ' hs-swarm-edge-flow' : ''}`,
      style: { opacity: Math.min(1, 0.35 + (Number(edge.count) || 1) * 0.15) }
    }, `edge-${edge.id}-${index}`))
  })

  const flows = Array.isArray(anim.flows) ? anim.flows : []
  flows.forEach((flow, index) => {
    const start = pointFor(flow.from)
    const end = pointFor(flow.to)
    if (start.x === end.x && start.y === end.y) return
    const path = `M ${start.x} ${start.y} L ${end.x} ${end.y}`
    children.push(jsx('line', {
      x1: start.x,
      y1: start.y,
      x2: end.x,
      y2: end.y,
      className: 'hs-swarm-flow-edge'
    }, `flow-line-${flow.id}-${index}`))
    if (anim.animationEnabled) {
      children.push(jsx('circle', {
        cx: start.x,
        cy: start.y,
        r: 3,
        className: 'hs-swarm-flow-dot',
        style: { offsetPath: `path("${path}")` }
      }, `flow-dot-${flow.id}-${index}`))
    }
  })

  const transitions = Array.isArray(anim.transitions) ? anim.transitions : []
  transitions.forEach((item, index) => {
    const point = pointFor(item.name)
    children.push(jsx('circle', {
      cx: point.x,
      cy: point.y,
      r: 11,
      className: `hs-swarm-transition hs-transition-${item.kind}`
    }, `transition-${item.id}-${index}`))
  })

  const coreClass = !anim.active
    ? 'hs-swarm-core hs-swarm-core-idle'
    : (anim.animationEnabled ? 'hs-swarm-core hs-swarm-core-live' : 'hs-swarm-core hs-swarm-core-static')
  children.push(jsx('circle', {
    cx: CENTER.x,
    cy: CENTER.y,
    r: 12,
    className: coreClass
  }, 'core'))
  children.push(jsx('text', {
    x: CENTER.x,
    y: CENTER.y + 3,
    className: 'hs-swarm-label',
    style: { fontSize: '6.5px' },
    children: 'core'
  }, 'core-label'))

  const nodes = Array.isArray(anim.nodes) ? anim.nodes : []
  nodes.forEach((node) => {
    const point = pointFor(node.name)
    const motionClass = `hs-motion-${node.motion}`
    const stateClass = `hs-swarm-state-${node.state}`
    const groupChildren = [jsx('title', {
      children: `@${node.name} [${node.state}]${node.role ? ` ${node.role}` : ''}`
    }, `title-${node.name}`)]
    if (node.spin) {
      groupChildren.push(jsx('circle', {
        cx: 0,
        cy: 0,
        r: 12,
        className: 'hs-swarm-orbit-ring'
      }, `orbit-${node.name}`))
    }
    groupChildren.push(jsx('circle', {
      cx: 0,
      cy: 0,
      r: 8,
      className: 'hs-swarm-node-core'
    }, `core-${node.name}`))
    if (node.state === 'killed') {
      groupChildren.push(jsx('line', {
        x1: -5, y1: -5, x2: 5, y2: 5, className: 'hs-swarm-kill-slash'
      }, `kill-a-${node.name}`))
      groupChildren.push(jsx('line', {
        x1: -5, y1: 5, x2: 5, y2: -5, className: 'hs-swarm-kill-slash'
      }, `kill-b-${node.name}`))
    } else if (node.state === 'active') {
      groupChildren.push(jsx('circle', {
        cx: 0, cy: 0, r: 2.4, className: 'hs-swarm-node-dot',
        style: { fill: 'var(--ui-accent, #38bdf8)' }
      }, `dot-${node.name}`))
    } else if (node.state === 'waiting') {
      groupChildren.push(jsx('circle', {
        cx: 0, cy: 0, r: 2, className: 'hs-swarm-node-dot',
        style: { fill: '#f59e0b' }
      }, `dot-${node.name}`))
    }
    groupChildren.push(jsx('text', {
      x: 0,
      y: 21,
      className: 'hs-swarm-label',
      children: shortName(node.name, 11)
    }, `label-${node.name}`))
    children.push(jsxs('g', {
      transform: `translate(${point.x} ${point.y})`,
      className: `hs-swarm-node ${stateClass} ${motionClass}`,
      children: groupChildren
    }, `node-${node.name}`))
  })

  return jsxs('div', {
    className: 'hs-swarm-stage',
    children: [
      jsx('style', { children: SWARM_ANIMATION_CSS }, 'hs-swarm-anim-css'),
      jsxs('svg', {
        viewBox: `0 0 ${STAGE_W} ${STAGE_H}`,
        className: 'hs-swarm-canvas',
        role: 'img',
        'aria-label': `Swarm ${anim.swarmId || ''} activity: ${anim.status || 'idle'}`,
        children
      }, 'hs-swarm-svg')
    ]
  }, 'hs-swarm-stage-wrap')
}

function SwarmPane() {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [animation, setAnimation] = useState(null)

  useEffect(() => {
    let alive = true
    const win = typeof window !== 'undefined' ? window : null
    const animator = createSwarmAnimator({
      reducedMotion: prefersReducedMotion(win),
      intervalMs: ANIMATION_TICK_MS,
      onUpdate: (next) => {
        if (alive) setAnimation(next)
      }
    })
    const stopMotionWatch = watchReducedMotion(win, (flag) => {
      if (!alive) return
      const next = animator.setReducedMotion(flag)
      setAnimation(next)
    })
    const load = async () => {
      if (!restClient) return
      try {
        const answer = await restClient('/board?limit=50')
        if (!alive) return
        const next = animator.update(answer)
        setData(answer)
        setAnimation(next)
        setError('')
      } catch (err) {
        if (alive) setError(String((err && err.message) || err))
      }
    }
    load()
    const timer = win && typeof win.setInterval === 'function'
      ? win.setInterval(load, 3000)
      : null
    return () => {
      alive = false
      if (timer !== null && win && typeof win.clearInterval === 'function') {
        win.clearInterval(timer)
      }
      stopMotionWatch()
      animator.dispose()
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

  const anim = animation || deriveAnimationState(null, data, { reducedMotion: false })
  const nodesByName = {}
  for (const node of anim.nodes || []) nodesByName[node.name] = node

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

  const roster = (data.roster || []).map((member) => {
    const node = nodesByName[member.name]
    const badge = node && node.motion !== 'static' && node.motion !== 'dim' && node.motion !== 'gone'
      ? ` ·${node.motion}`
      : ''
    return jsx('div', {
      key: member.name,
      className: `py-0.5 hs-swarm-roster-row hs-swarm-state-${member.state}`,
      children: `@${member.name} [${member.state}] ${member.role}${badge}`
        + (member.grp ? ` group=${member.grp}` : '')
        + (member.model_pin ? ` model=${member.model_pin}` : '')
        + (member.worktree_mode === 'branch' ? ` branch=${member.branch || '?'}` : '')
    }, `member-${member.name}`)
  })

  const mentions = (data.mentions || []).map((edge) =>
    jsx('div', {
      key: edge.edge,
      className: 'py-0.5 text-(--ui-text-tertiary)',
      children: `${edge.edge} (${edge.count})`
    }, `mention-${edge.edge}`)
  )

  const activityItems = []
  for (const flow of (anim.flows || []).slice(-3)) {
    activityItems.push(jsx('div', {
      key: `act-${flow.id}`,
      className: 'hs-swarm-activity-item',
      children: `↝ ${flow.from} → @${flow.to} (${flow.kind})`
    }, `activity-${flow.id}`))
  }
  for (const item of (anim.transitions || []).slice(-3)) {
    activityItems.push(jsx('div', {
      key: `act-${item.id}`,
      className: `hs-swarm-activity-item hs-transition-text-${item.kind}`,
      children: `@${item.name} ${item.from || 'new'} → ${item.to || 'gone'} (${item.kind})`
    }, `activity-${item.id}`))
  }

  const motionLabel = anim.reducedMotion
    ? 'reduced motion'
    : (anim.animationEnabled ? 'live' : 'idle')
  const liveCount = (anim.nodes || []).filter((node) => node.state === 'active').length
  const waitingCount = (anim.nodes || []).filter((node) => node.state === 'waiting').length

  return jsxs('div', {
    className: 'flex h-full flex-col gap-2 overflow-auto p-3 text-sm',
    children: [
      jsxs('div', {
        children: [
          jsx('div', {
            className: 'font-medium',
            children: `Swarm ${data.swarm.id} [${data.swarm.status}]`
          }),
          jsx('div', {
            className: 'text-(--ui-text-tertiary)',
            children: data.swarm.task
          })
        ]
      }),
      jsx('div', {
        className: 'flex items-center justify-between text-(--ui-text-tertiary)',
        children: [
          jsx('span', {
            key: 'summary',
            children: `${liveCount} active · ${waitingCount} waiting · ${anim.status || 'idle'}`
          }),
          jsx('span', { key: 'motion', children: motionLabel })
        ]
      }),
      jsx(SwarmStage, { data, anim }, 'stage'),
      jsx('div', { className: 'font-medium pt-2', children: `Roster (${(data.roster || []).length})` }),
      jsxs('div', { children: roster }),
      jsx('div', { className: 'font-medium pt-2', children: 'Live flow' }),
      jsxs('div', {
        className: 'text-(--ui-text-tertiary)',
        children: activityItems.length
          ? activityItems
          : [jsx('div', { key: 'calm', children: anim.animationEnabled ? 'listening for posts and mentions…' : 'animation idle' })]
      }),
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
    restClient = ctx.rest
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
