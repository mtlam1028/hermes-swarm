// hermes-swarm Desktop pane (optional, read-only): Antigravity-style
// Board / Members / Graph tabs over a live animated swarm stage.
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
// Three switchable tabs (v0.3.0), all derived from the same read-only /board
// response (posts / roster / mentions) — no backend change, no new writes:
//   - Board:   posts with author / recipients / #seq / time, text Search,
//              member Filter, Follow auto-select, and a "New" unread divider.
//   - Members: coordinator first, workers grouped Active / Standing by /
//              Retired, with role / state / model / latest #seq / snippet.
//   - Graph:   weighted directed mention graph with replay (step / play / Live).
// New motion (graph replay auto-play) is gated by prefers-reduced-motion and
// torn down when idle; the existing animation ticker lifecycle is unchanged.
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

function deriveAnimationStateCore(prev, board, options) {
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
    const eventCues = Array.isArray(state.eventCues)
      ? state.eventCues.filter((cue) => cue && Number(cue.until) > now)
      : null
    const changed = flows.length !== (state.flows || []).length
      || transitions.length !== (state.transitions || []).length
      || (eventCues !== null && eventCues.length !== state.eventCues.length)
    if (changed) {
      state = {
        ...state,
        flows,
        transitions,
        edges,
        now,
        frame: (state.frame || 0) + 1
      }
      if (eventCues !== null) state.eventCues = eventCues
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

// ---- v0.4.0 additive constants ---------------------------------------------
// Poll faster than the flow TTL so a live packet never fully expires between
// polls (no dead gap on a busy swarm). Kept < FLOW_TTL_MS deliberately.
const POLL_MS = 2000
const FLOW_STAGGER_MS = 150
const RECENT_POST_WINDOW = 12
const ACTIVITY_CAP = 8
// UXD-1: durable activity buffer (text history), independent of animation TTLs.
export const ACTIVITY_BUFFER_CAP = 60
export const PANE_TABS = ['board', 'members', 'graph']
export const BOARD_WINDOW_LIMIT = 200
export const REPLAY_STEP_MS = 700
const REPLAY_SPEEDS = [0.5, 1, 2, 4]
const REPLAY_REALTIME_MIN_MS = 150
const REPLAY_REALTIME_CAP_MS = 5000
const STAGE_W = 240
const STAGE_H = 200
const CENTER = { x: 120, y: 98 }
const USER_INGRESS = { x: 24, y: 20 }

// ---- responsive stage geometry (PANE-14: container-driven layout) -----------
// The stage and graph SVGs used to share one fixed 240x200 coordinate space,
// so resizing the pane uniformly zoomed a fixed layout (letterboxed) instead
// of re-laying out. stageGeometry derives the coordinate space from the
// MEASURED container width: nodes spread with the pane while margins, node
// sizes and label metrics stay constant. At 240x200 every value equals the
// legacy constants exactly. Floors keep PANE-1 (stage >= 200px, never
// collapses); the max height keeps the stage from dominating the pane.
export const STAGE_MIN_W = 200
export const STAGE_MIN_H = 200
export const STAGE_MAX_H = 320
export const GRAPH_MAX_H = 360

export function stageGeometry(width, height, options) {
  const opts = options || {}
  const maxH = Number(opts.maxHeight) > 0 ? Number(opts.maxHeight) : STAGE_MAX_H
  const measuredW = Number(width)
  const w = Math.max(STAGE_MIN_W, Math.round(measuredW > 0 ? measuredW : STAGE_W))
  const measuredH = Number(height)
  const rawH = measuredH > 0 ? measuredH : w * (STAGE_H / STAGE_W)
  const h = Math.min(maxH, Math.max(STAGE_MIN_H, Math.round(rawH)))
  const cx = w / 2
  const cy = h / 2 - 2
  const rx = Math.max(40, w / 2 - 38)
  const ry = Math.max(30, h / 2 - 34)
  const stagingRx = Math.max(rx + 12, w / 2 - 14)
  const stagingRy = Math.max(ry + 8, h / 2 - 18)
  const haloRx = Math.max(20, (rx + stagingRx) / 2 - 2)
  const haloRy = Math.max(16, Math.min(haloRx, h / 2 - 26))
  return {
    width: w,
    height: h,
    cx,
    cy,
    rx,
    ry,
    stagingRx,
    stagingRy,
    haloRx,
    haloRy,
    userIngress: { x: USER_INGRESS.x, y: USER_INGRESS.y },
    viewBox: `0 0 ${w} ${h}`
  }
}

// rAF-throttled container measurement, pure/injectable like createSwarmAnimator.
// A ResizeObserver (or window-resize fallback) schedules at most ONE pending
// animation frame; the frame reads the element's content-box size and reports
// only actual changes, so dragging the pane edge re-lays out smoothly without
// a resize storm. attach() measures once synchronously (correct first paint);
// detach()/dispose() cancel the pending frame, disconnect the observer and
// remove listeners — no leaks on unmount, tab change or stop. No timers run
// while nothing resizes, so the idle pane stays animation-timer-free.
export function createResizeController(options) {
  const opts = options || {}
  const onResize = typeof opts.onResize === 'function' ? opts.onResize : () => {}
  const hasRaf = typeof globalThis.requestAnimationFrame === 'function'
  const raf = typeof opts.requestAnimationFrame === 'function'
    ? opts.requestAnimationFrame
    : (hasRaf ? (fn) => globalThis.requestAnimationFrame(fn) : (fn) => globalThis.setTimeout(fn, 16))
  const caf = typeof opts.cancelAnimationFrame === 'function'
    ? opts.cancelAnimationFrame
    : (hasRaf ? (id) => globalThis.cancelAnimationFrame(id) : (id) => globalThis.clearTimeout(id))
  const ObserverCtor = typeof opts.ResizeObserver === 'function'
    ? opts.ResizeObserver
    : (typeof globalThis.ResizeObserver === 'function' ? globalThis.ResizeObserver : null)
  const win = opts.win !== undefined ? opts.win : (typeof globalThis.window !== 'undefined' ? globalThis.window : null)

  let target = null
  let observer = null
  let winListener = null
  let pending = null
  let disposed = false
  let last = { width: 0, height: 0 }

  function measure() {
    if (!target) return { width: 0, height: 0 }
    let width = Number(target.clientWidth) || 0
    let height = Number(target.clientHeight) || 0
    if ((!width || !height) && typeof target.getBoundingClientRect === 'function') {
      try {
        const rect = target.getBoundingClientRect()
        if (!width) width = Number(rect && rect.width) || 0
        if (!height) height = Number(rect && rect.height) || 0
      } catch (err) { /* detached node */ }
    }
    return { width, height }
  }

  function flush() {
    pending = null
    if (disposed || !target) return
    const size = measure()
    if (size.width === last.width && size.height === last.height) return
    last = size
    onResize(size)
  }

  function schedule() {
    if (disposed || pending !== null) return
    pending = raf(() => { flush() })
  }

  function detach() {
    if (pending !== null) { caf(pending); pending = null }
    if (observer) { observer.disconnect(); observer = null }
    if (winListener && win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('resize', winListener)
    }
    winListener = null
    target = null
    last = { width: 0, height: 0 }
  }

  function attach(el) {
    if (disposed) return
    detach()
    target = el || null
    if (!target) return
    if (ObserverCtor) {
      observer = new ObserverCtor(() => schedule())
      observer.observe(target)
    } else if (win && typeof win.addEventListener === 'function') {
      winListener = () => schedule()
      win.addEventListener('resize', winListener)
    }
    flush()
  }

  function dispose() {
    disposed = true
    detach()
  }

  return {
    attach,
    detach,
    dispose,
    isDisposed: () => disposed,
    getSize: () => ({ width: last.width, height: last.height })
  }
}

// ---- event layer wrapper (BACKEND-1; strictly additive) --------------------
// deriveAnimationStateCore above is byte-identical to the dashboard IIFE bundle.
// This wrapper augments its result ONLY when board.events is an array; for an
// event-less board it returns the core result unchanged (parity preserved).
export function deriveAnimationState(prev, board, options) {
  const base = deriveAnimationStateCore(prev, board, options)
  const rawEvents = Array.isArray(board && board.events) ? board.events : null
  if (!rawEvents) return base
  const opts = options || {}
  const now = Number.isFinite(opts.now) ? opts.now : Date.now()
  const swarmId = base.swarmId
  const sameSwarm = Boolean(prev) && prev.swarmId === swarmId
  const baseline = !sameSwarm
  const animationEnabled = base.animationEnabled
  let eventCues = sameSwarm && animationEnabled && Array.isArray(prev.eventCues)
    ? prev.eventCues.filter((cue) => cue && Number(cue.until) > now)
    : []
  let eventCursor = sameSwarm && typeof prev.eventCursor === 'number' ? prev.eventCursor : 0
  const sortedEvents = rawEvents
    .filter((ev) => ev && ev.id !== undefined && ev.id !== null)
    .slice()
    .sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0))
  let maxEventId = eventCursor
  const eventRings = []
  const eventPackets = []
  if (!baseline && animationEnabled) {
    for (const ev of sortedEvents) {
      const id = Number(ev.id) || 0
      if (id <= eventCursor) continue
      for (const cue of eventToCues(ev, swarmId, now)) {
        eventCues.push(cue)
        if (cue.cue === 'ring') {
          eventRings.push({ id: cue.id, name: cue.name, from: cue.from || null, to: cue.to || null, kind: cue.ringKind, at: now, until: now + TRANSITION_TTL_MS })
        } else if (cue.cue === 'packet') {
          eventPackets.push({ id: `flow-${cue.id}`, seq: 0, from: cue.from, to: cue.to, kind: cue.flowKind, text: cue.detail, at: now, until: now + FLOW_TTL_MS })
        }
      }
    }
    if (eventRings.length) {
      const covered = new Set(eventRings.map((r) => `${r.name}|${r.kind}`))
      base.transitions = base.transitions.filter((t) => !covered.has(`${t.name}|${t.kind}`))
    }
  }
  for (const ev of sortedEvents) {
    const id = Number(ev.id) || 0
    if (id > maxEventId) maxEventId = id
  }
  base.transitions = base.transitions.concat(eventRings)
  base.flows = base.flows.concat(eventPackets)
  base.eventCues = eventCues
  base.eventCursor = maxEventId
  return base
}

// ---- small shared helpers --------------------------------------------------
export function stripAt(name) {
  return String(name == null ? '' : name).replace(/^@/, '')
}

function shortName(name, max) {
  const n = stripAt(name)
  const m = Number(max) > 0 ? Number(max) : 12
  return n.length > m ? `${n.slice(0, m - 1)}…` : n
}

export function snippet(text, max) {
  const collapsed = String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
  const limit = Number(max) > 0 ? Number(max) : 80
  return collapsed.length > limit ? `${collapsed.slice(0, limit - 1)}…` : collapsed
}

function formatClock(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return ''
  try {
    const d = new Date(n)
    const p = (v) => String(v).padStart(2, '0')
    return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
  } catch (err) {
    return ''
  }
}

export function mentionNames(post) {
  const raw = Array.isArray(post && post.mentions) ? post.mentions : []
  return raw.map(stripAt).filter(Boolean)
}

// ---- mention / target classification (BACKEND-2) ---------------------------
export function buildTargetContext(board) {
  const b = board || {}
  const roster = Array.isArray(b.roster) ? b.roster : []
  const rosterNames = new Set()
  const groups = new Set()
  for (const member of roster) {
    if (member && member.name) {
      rosterNames.add(String(member.name))
      if (member.grp) groups.add(String(member.grp))
    }
  }
  const reserved = new Set(['monitor'])
  const reservedNames = Array.isArray(b.reserved_names) ? b.reserved_names : []
  for (const name of reservedNames) reserved.add(stripAt(name))
  const kinds = b.mention_targets && typeof b.mention_targets === 'object' ? b.mention_targets : null
  const announced = new Set()
  const posts = sortPostsAscending(b.posts)
  for (const post of posts) {
    const text = String(post.text || '')
    for (const match of text.matchAll(/\[swarm:[a-f0-9]{6,32}\s+@([a-zA-Z0-9_-]+)\]/g)) announced.add(match[1])
    if (String(post.author || '') !== 'coordinator') continue
    if (!/delegate_task|dispatch|handoff|spawn|wave|plan|worker/i.test(text)) continue
    for (const name of mentionNames(post)) announced.add(name)
  }
  return { rosterNames, groups, reserved, kinds, announced }
}

// Classify a mention/author token. Returns one of:
//   coordinator | user | member | group | unborn | broadcast | reserved | token
export function classifyTarget(name, ctx) {
  const n = stripAt(name)
  if (!n) return 'token'
  if (n === 'all') return 'broadcast'
  if (n === 'coordinator' || n === 'core') return 'coordinator'
  if (n === 'user') return 'user'
  if (ctx && ctx.kinds && typeof ctx.kinds[n] === 'string') {
    const kind = ctx.kinds[n]
    if (kind === 'broadcast') return 'broadcast'
    if (kind === 'token') return 'token'
    if (kind === 'unborn') return 'unborn'
    if (kind === 'member') {
      if (ctx.rosterNames.has(n)) return 'member'
      if (ctx.groups.has(n)) return 'group'
      if (ctx.reserved.has(n)) return 'reserved'
      return 'unborn'
    }
  }
  if (ctx) {
    if (ctx.rosterNames.has(n)) return 'member'
    if (ctx.groups.has(n)) return 'group'
    if (ctx.reserved.has(n)) return 'reserved'
    if (ctx.announced.has(n)) return 'unborn'
  }
  return 'token'
}

export function groupMembers(name, roster) {
  const grp = stripAt(name)
  const list = Array.isArray(roster) ? roster : []
  const direct = list.filter((m) => m && m.grp === grp).map((m) => String(m.name))
  if (direct.length) return direct
  return list.filter((m) => m && typeof m.name === 'string' && m.name.startsWith(`${grp}-`)).map((m) => String(m.name))
}

// ---- staging layout (coordinator center + ring + unborn arc + user ingress) -
function hashName(name) {
  let h = 5381
  const s = String(name)
  for (let i = 0; i < s.length; i += 1) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0
  return h
}

export function stagingPoint(name, options) {
  const opts = options || {}
  const cx = typeof opts.cx === 'number' ? opts.cx : CENTER.x
  const cy = typeof opts.cy === 'number' ? opts.cy : CENTER.y
  const rx = typeof opts.rx === 'number' ? opts.rx : 106
  const ry = typeof opts.ry === 'number' ? opts.ry : 82
  const angle = ((hashName(name) % 360) * Math.PI) / 180
  return {
    x: Math.round((cx + Math.cos(angle) * rx) * 10) / 10,
    y: Math.round((cy + Math.sin(angle) * ry) * 10) / 10
  }
}

export function buildStageLayout(roster, extraNames, options) {
  const opts = options || {}
  const ctx = opts.ctx || null
  const geo = opts.geometry || null
  const center = geo ? { x: geo.cx, y: geo.cy } : CENTER
  const positions = { coordinator: { x: center.x, y: center.y } }
  const kinds = { coordinator: 'coordinator' }
  const ring = layoutSwarmNodes(roster, geo
    ? { width: geo.width, height: geo.height, cx: geo.cx, cy: geo.height / 2, rx: geo.rx, ry: geo.ry }
    : {})
  for (const item of ring) {
    positions[item.name] = { x: item.x, y: item.y }
    kinds[item.name] = 'member'
  }
  const placed = Object.values(positions)
  const staged = []
  for (const raw of (Array.isArray(extraNames) ? extraNames : [])) {
    const name = stripAt(raw)
    if (!name || positions[name]) continue
    const kind = classifyTarget(name, ctx)
    if (kind === 'token' || kind === 'broadcast' || kind === 'reserved') continue
    let point
    if (kind === 'user') {
      point = geo ? { x: geo.userIngress.x, y: geo.userIngress.y } : { x: USER_INGRESS.x, y: USER_INGRESS.y }
    } else {
      const stagingOpts = geo ? { cx: geo.cx, cy: geo.cy, rx: geo.stagingRx, ry: geo.stagingRy } : {}
      point = stagingPoint(name, stagingOpts)
      let tries = 0
      while (placed.some((p) => Math.hypot(p.x - point.x, p.y - point.y) < 16) && tries < 8) {
        point = stagingPoint(`${name}#${tries}`, stagingOpts)
        tries += 1
      }
    }
    positions[name] = point
    kinds[name] = kind
    staged.push(name)
    placed.push(point)
  }
  return { positions, kinds, staged }
}

export function pointFor(name, layout, fallback) {
  const key = stripAt(name)
  const p = layout && layout.positions ? layout.positions[key] : null
  return p || fallback || { x: CENTER.x, y: CENTER.y }
}

export function recentMentionPairs(posts, n) {
  const windowSize = Number(n) > 0 ? Number(n) : RECENT_POST_WINDOW
  const windowPosts = sortPostsAscending(posts).slice(-windowSize)
  const pairs = new Set()
  for (const post of windowPosts) {
    const from = String(post.author || 'coordinator')
    const targets = mentionNames(post)
    if (!targets.length) pairs.add(`${from}->coordinator`)
    for (const to of targets) pairs.add(`${from}->${to}`)
  }
  return pairs
}

// PANE-3/4: the recent interaction "story" — mention/post flows from the last N
// posts, rendered continuously so the stage tells the dispatch story even on
// first paint (when deriveAnimationState's baseline gate emits no transient
// flows). Broadcast/group/self/prose targets are excluded to keep it legible.
export function recentStoryFlows(posts, ctx, n) {
  const windowSize = Number(n) > 0 ? Number(n) : RECENT_POST_WINDOW
  const context = ctx || buildTargetContext({ posts })
  const windowPosts = sortPostsAscending(posts).slice(-windowSize)
  const out = []
  for (const post of windowPosts) {
    const seq = Number(post.seq) || 0
    const from = String(post.author || 'coordinator')
    const targets = mentionNames(post)
    if (!targets.length) {
      if (from !== 'coordinator') out.push({ id: `story-${seq}-coordinator`, seq, from, to: 'coordinator', kind: 'post' })
      continue
    }
    for (const to of targets) {
      if (to === from) continue
      const kind = classifyTarget(to, context)
      if (kind === 'token' || kind === 'reserved' || kind === 'broadcast' || kind === 'group') continue
      out.push({ id: `story-${seq}-${to}`, seq, from, to, kind: 'mention' })
    }
  }
  return out
}

export function selfLoopPath(point) {
  const x = point.x
  const y = point.y
  return `M ${x - 5} ${y - 7} C ${x - 14} ${y - 20}, ${x + 14} ${y - 20}, ${x + 5} ${y - 7}`
}

function selfLoopGeo(point) {
  return { path: selfLoopPath(point), x: point.x, y: point.y, self: true }
}

export function curveEdge(start, end, offset) {
  const off = typeof offset === 'number' ? offset : 14
  const dx = end.x - start.x
  const dy = end.y - start.y
  const len = Math.sqrt(dx * dx + dy * dy) || 1
  const ux = dx / len
  const uy = dy / len
  const nx = -uy
  const ny = ux
  const x1 = start.x + ux * 10
  const y1 = start.y + uy * 10
  const x2 = end.x - ux * 12
  const y2 = end.y - uy * 12
  const cx = (x1 + x2) / 2 + nx * off
  const cy = (y1 + y2) / 2 + ny * off
  const r = (v) => Math.round(v * 10) / 10
  return { path: `M ${r(x1)} ${r(y1)} Q ${r(cx)} ${r(cy)} ${r(x2)} ${r(y2)}`, x1, y1, x2, y2, cx, cy, nx, ny }
}

export function quadPoint(edge, t) {
  const u = 1 - t
  return {
    x: u * u * edge.x1 + 2 * u * t * edge.cx + t * t * edge.x2,
    y: u * u * edge.y1 + 2 * u * t * edge.cy + t * t * edge.y2
  }
}

function boxesOverlap(a, b) {
  return a.x < b.x + b.w + 1 && b.x < a.x + a.w + 1 && a.y < b.y + b.h + 1 && b.y < a.y + a.h + 1
}

export function placeCountLabel(edge, occupied) {
  const text = String(edge.count)
  const w = Math.max(8, text.length * 4.5 + 4)
  const h = 9
  const boxes = occupied || []
  if (edge.self) {
    const x = edge.x
    const y = edge.y - 24
    const box = { x: x - w / 2, y: y - h + 2, w, h }
    if (!boxes.some((o) => boxesOverlap(box, o))) return { x, y, visible: true, box }
    return { x: 0, y: 0, visible: false, box: null }
  }
  const ts = [0.5, 0.38, 0.62, 0.28, 0.72]
  const offsets = [9, -9, 15, -15, 21, -21]
  for (const t of ts) {
    const p = quadPoint(edge, t)
    for (const off of offsets) {
      const x = p.x + edge.nx * off
      const y = p.y + edge.ny * off
      const box = { x: x - w / 2, y: y - h + 2, w, h }
      if (!boxes.some((o) => boxesOverlap(box, o))) {
        return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, visible: true, box }
      }
    }
  }
  return { x: 0, y: 0, visible: false, box: null }
}

// ---- event -> cue mapping (BACKEND-1) --------------------------------------
function stateRingKind(to) {
  if (to === 'active') return 'woke'
  if (to === 'waiting') return 'finished'
  if (to === 'stopped') return 'stopped'
  if (to === 'killed') return 'killed'
  return 'changed'
}

// Parse the spawned targets from a dispatch:ok event using the REAL backend detail
// formats (mirrors dashboard/plugin_api.py): tools.py:473 emits member='' with
// detail="mode={mode} names={a,b}"; tools.py:831 emits member=name with
// detail="mode={tag}" (single member). A bare comma list (no mode=/names=) is kept as
// a legacy fallback. Never returns mode= tokens as targets.
export function dispatchTargetNames(event) {
  const detail = String((event && event.detail) || '')
  const member = stripAt((event && event.member) || '')
  const namesAt = detail.indexOf('names=')
  if (namesAt >= 0) {
    return detail.slice(namesAt + 'names='.length).split(',').map((s) => stripAt(s.trim())).filter(Boolean)
  }
  if (member) return [member]
  if (detail && detail.indexOf('mode=') < 0) {
    return detail.split(',').map((s) => stripAt(s.trim())).filter(Boolean)
  }
  return []
}

export function eventToCues(event, swarmId, now) {
  const out = []
  if (!event || typeof event !== 'object') return out
  const kind = String(event.kind || '')
  const member = stripAt(event.member || '')
  const detail = String(event.detail || '')
  const id = Number(event.id) || 0
  const base = { eventId: id, member, kind, detail }
  const ring = (name, ringKind, from, to) => out.push({ ...base, cue: 'ring', id: `evt-ring-${id}-${out.length}`, name, ringKind, from: from || '', to: to || '', at: now, until: now + TRANSITION_TTL_MS })
  const packet = (from, to, flowKind) => out.push({ ...base, cue: 'packet', id: `evt-pkt-${id}-${out.length}`, from, to, flowKind, at: now, until: now + FLOW_TTL_MS })
  const note = () => out.push({ ...base, cue: 'note', id: `evt-note-${id}`, at: now, until: now + FLOW_TTL_MS })
  if (kind === 'dispatch:ok') {
    const names = dispatchTargetNames(event)
    for (const name of names) {
      ring(name, 'spawned')
      packet('coordinator', name, 'dispatch')
    }
    return out
  }
  if (kind === 'relay:wake') { if (member) { ring(member, 'woke'); packet('coordinator', member, 'wake') } return out }
  if (kind === 'relay:steer') { if (member) { ring(member, 'steered'); packet('coordinator', member, 'steer') } return out }
  if (kind === 'relay:stop' || kind === 'relay:stop_after_bind') { if (member) { ring(member, 'stopped'); packet('coordinator', member, 'stop') } return out }
  if (kind.indexOf('state:') === 0) {
    const parts = kind.slice(6).split('->')
    const from = parts[0] || ''
    const to = parts[1] || ''
    if (member) ring(member, stateRingKind(to), from, to)
    return out
  }
  if (kind === 'added' || kind === 'child:started') { if (member) ring(member, 'spawned'); return out }
  if (kind === 'child:woken') { if (member) ring(member, 'woke'); return out }
  if (kind === 'child:finished_again') { if (member) ring(member, 'finished'); return out }
  if (kind === 'child:stopped_in_state') { if (member) ring(member, 'stopped'); return out }
  if (kind.indexOf('land:') === 0) {
    if (member) out.push({ ...base, cue: 'land', id: `evt-land-${id}`, name: member, ok: kind === 'land:ok' || kind === 'land:joined', at: now, until: now + FLOW_TTL_MS })
    return out
  }
  note()
  return out
}

export function eventActivityText(event) {
  const kind = String((event && event.kind) || '')
  const member = event && event.member ? `@${stripAt(event.member)}` : ''
  const detail = String((event && event.detail) || '')
  if (kind === 'dispatch:ok') return `dispatch → ${dispatchTargetNames(event).map((n) => `@${n}`).join(' ')}`
  if (kind === 'relay:wake') return `wake ${member}`
  if (kind === 'relay:steer') return `steer ${member}`
  if (kind === 'relay:stop' || kind === 'relay:stop_after_bind') return `stop ${member}`
  if (kind.indexOf('state:') === 0) {
    const parts = kind.slice(6).split('->')
    return `${member} ${parts[0] || '?'} → ${parts[1] || '?'}`
  }
  if (kind === 'added') return `${member} joined`
  if (kind === 'child:started') return `${member} spawned`
  if (kind === 'child:woken') return `${member} woken`
  if (kind === 'child:finished_again') return `${member} finished`
  if (kind === 'child:stopped_in_state') return `${member} stopped`
  if (kind === 'land:ok' || kind === 'land:joined') return `${member} landed`
  if (kind === 'land:conflict_aborted') return `${member} land aborted (conflict)`
  if (kind.indexOf('land:') === 0) return `${member} ${kind.slice(5)}`
  if (kind === 'child:stopped') return `${member || 'worker'} stopped${detail ? ` · ${snippet(detail, 40)}` : ''}`
  if (kind === 'relay:action_issued') return `asked ${member || 'worker'} to continue${detail ? ` · ${snippet(detail, 28)}` : ''}`
  if (kind === 'hop_cap_escalated') return `${member || 'worker'} hit the hop cap — coordinator notified`
  if (kind === 'monitor:nudge') return `quiet for a while — @monitor nudged the coordinator${detail ? ` · ${snippet(detail, 24)}` : ''}`
  if (kind === 'seam:delegate_nested_unavailable') return `handoff refused${member ? ` for ${member}` : ''} — host cannot dispatch nested work`
  if (kind === 'swarm:started') return `swarm started${member ? ` (${member})` : ''}`
  if (kind === 'swarm:stopped') return `swarm stopped${member ? ` (${member})` : ''}`
  if (kind.indexOf('guard:') === 0) return `guard ${kind.slice(6)}${member ? ` ${member}` : ''}`
  return `${kind}${member ? ` ${member}` : ''}${detail ? `: ${snippet(detail, 60)}` : ''}`
}

// UXD-1: durable event-derived activity rows. One row per event id (a wake /
// steer / stop / dispatch that emits both a ring and a packet cue is printed
// ONCE), sorted newest-first by monotonic event id, with the event's own
// created_at (seconds -> ms) rather than the transient cue clock.
export function eventKindClass(kind) {
  const k = String(kind || '')
  if (k === 'dispatch:ok' || k === 'added' || k === 'child:started') return 'hs-transition-text-spawned'
  if (k === 'relay:wake' || k === 'child:woken') return 'hs-transition-text-woke'
  if (k === 'relay:steer') return 'hs-transition-text-steered'
  if (k === 'relay:stop' || k === 'relay:stop_after_bind' || k === 'child:stopped_in_state') return 'hs-transition-text-stopped'
  if (k === 'child:finished_again') return 'hs-transition-text-finished'
  if (k.indexOf('state:') === 0) {
    const to = k.slice(6).split('->')[1] || ''
    return `hs-transition-text-${stateRingKind(to)}`
  }
  if (k.indexOf('land:') === 0) return 'hs-transition-text-land'
  return 'hs-transition-text-note'
}

export function durableActivityRow(event) {
  const id = Number(event && event.id) || 0
  const created = Number(event && event.created_at)
  return {
    id: `evt-${id}`,
    eventId: id,
    text: eventActivityText(event),
    kindClass: eventKindClass(event && event.kind),
    time: Number.isFinite(created) && created > 0 ? created * 1000 : 0
  }
}

export function buildDurableActivity(events, limit) {
  const cap = Number(limit) > 0 ? Number(limit) : ACTIVITY_BUFFER_CAP
  const byId = new Map()
  for (const ev of (Array.isArray(events) ? events : [])) {
    if (!ev || ev.id === undefined || ev.id === null) continue
    byId.set(Number(ev.id) || 0, ev)
  }
  return Array.from(byId.values())
    .sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0))
    .slice(0, cap)
    .map(durableActivityRow)
}

export function buildActivityFeed(anim) {
  const cues = Array.isArray(anim && anim.eventCues) ? anim.eventCues : null
  if (cues && cues.length) {
    // UXD-6/1: a single event can emit BOTH a ring and a packet cue (wake /
    // steer / stop / dispatch). Print the event once, preferring the ring cue.
    const seenEvents = new Set()
    const rows = []
    const sorted = cues.slice()
      .sort((a, b) => ((b.at || 0) - (a.at || 0)) || ((b.eventId || 0) - (a.eventId || 0)))
    for (const cue of sorted) {
      if (cue && cue.eventId !== undefined && cue.eventId !== null) {
        const eid = Number(cue.eventId) || 0
        if (seenEvents.has(eid)) continue
        seenEvents.add(eid)
      }
      rows.push({
        id: cue.id,
        text: eventActivityText({ kind: cue.kind, member: cue.member, detail: cue.detail }),
        kindClass: cue.cue === 'ring' ? `hs-transition-text-${cue.ringKind}`
          : cue.cue === 'packet' ? 'hs-transition-text-flow'
            : cue.cue === 'land' ? 'hs-transition-text-land'
              : 'hs-transition-text-note',
        time: cue.at
      })
    }
    return rows
  }
  const items = []
  const flows = Array.isArray(anim && anim.flows) ? anim.flows : []
  const transitions = Array.isArray(anim && anim.transitions) ? anim.transitions : []
  for (const flow of flows.slice(-ACTIVITY_CAP)) {
    items.push({ id: `act-flow-${flow.id}`, text: `↝ ${flow.from} → @${flow.to} (${flow.kind})`, kindClass: 'hs-transition-text-flow', time: flow.at })
  }
  for (const tr of transitions.slice(-ACTIVITY_CAP)) {
    items.push({ id: `act-tr-${tr.id}`, text: `@${tr.name} ${tr.from || 'new'} → ${tr.to || 'gone'} (${tr.kind})`, kindClass: `hs-transition-text-${tr.kind}`, time: tr.at })
  }
  return items.sort((a, b) => (b.time || 0) - (a.time || 0))
}

// ---- post anatomy (PANE-6) -------------------------------------------------
export function recipientChips(names, maxVisible) {
  const list = (Array.isArray(names) ? names : []).map(stripAt).filter(Boolean)
  const max = Number(maxVisible) > 0 ? Number(maxVisible) : 3
  return { visible: list.slice(0, max), overflow: Math.max(0, list.length - max) }
}

export function tokenizePostText(text) {
  const src = String(text == null ? '' : text)
  const out = []
  const re = /(@[a-zA-Z0-9_-]+|#\d+)/g
  let last = 0
  for (const match of src.matchAll(re)) {
    if (match.index > last) out.push({ type: 'text', value: src.slice(last, match.index) })
    out.push({ type: match[0][0] === '@' ? 'mention' : 'ref', value: match[0] })
    last = match.index + match[0].length
  }
  if (last < src.length) out.push({ type: 'text', value: src.slice(last) })
  return out
}

export function estimateLines(text, charsPerLine) {
  const cpl = Number(charsPerLine) > 0 ? Number(charsPerLine) : 46
  let lines = 0
  for (const line of String(text == null ? '' : text).split('\n')) {
    lines += Math.max(1, Math.ceil(line.length / cpl))
  }
  return lines
}

export function needsClamp(text, maxLines) {
  const max = Number(maxLines) > 0 ? Number(maxLines) : 6
  return estimateLines(text) > max
}

export function plainText(text) {
  let s = String(text == null ? '' : text)
  s = s.replace(/```[\s\S]*?```/g, ' ')
  s = s.replace(/`([^`]*)`/g, '$1')
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, '')
  s = s.replace(/(\*\*|__)(.*?)\1/g, '$2')
  s = s.replace(/(\*|_)(.*?)\1/g, '$2')
  s = s.replace(/^\s{0,3}>\s?/gm, '')
  s = s.replace(/^\s*[-*+]\s+/gm, '')
  s = s.replace(/^\s*\d+\.\s+/gm, '')
  s = s.replace(/\|/g, ' ')
  s = s.replace(/\s+/g, ' ').trim()
  return s
}

// ---- follow scroll (PANE-7) ------------------------------------------------
export function isNearBottom(metrics, threshold) {
  const m = metrics || {}
  const t = Number(threshold) > 0 ? Number(threshold) : 80
  const remaining = (Number(m.scrollHeight) || 0) - (Number(m.scrollTop) || 0) - (Number(m.clientHeight) || 0)
  return remaining <= t
}

export function shouldFollowScroll(opts) {
  const o = opts || {}
  return Boolean(o.follow) && Boolean(o.hasNew) && isNearBottom(o, o.threshold)
}

// ---- incremental merge (PANE-12) -------------------------------------------
export function mergeBoardPosts(existing, incoming, limit) {
  const cap = Number(limit) > 0 ? Number(limit) : BOARD_WINDOW_LIMIT
  const bySeq = new Map()
  for (const post of (Array.isArray(existing) ? existing : [])) {
    if (post && typeof post.seq !== 'undefined') bySeq.set(Number(post.seq), post)
  }
  for (const post of (Array.isArray(incoming) ? incoming : [])) {
    if (post && typeof post.seq !== 'undefined') bySeq.set(Number(post.seq), post)
  }
  return Array.from(bySeq.values()).sort((a, b) => Number(a.seq) - Number(b.seq)).slice(-cap)
}

// ---- tab helpers -----------------------------------------------------------
export function normalizeTab(tab) {
  return PANE_TABS.indexOf(tab) >= 0 ? tab : 'board'
}
export function switchTab(current, next) {
  return normalizeTab(next)
}
export function cycleTab(current, delta) {
  const index = PANE_TABS.indexOf(normalizeTab(current))
  const step = Number(delta) || 0
  const next = (index + step + PANE_TABS.length * Math.abs(step)) % PANE_TABS.length
  return PANE_TABS[next]
}

// ---- board helpers ---------------------------------------------------------
export function sortPostsAscending(posts) {
  return (Array.isArray(posts) ? posts : [])
    .filter((post) => post && typeof post.seq !== 'undefined')
    .slice()
    .sort((a, b) => Number(a.seq) - Number(b.seq))
}

export function newestSeq(posts) {
  let max = 0
  for (const post of (Array.isArray(posts) ? posts : [])) {
    if (post && typeof post.seq !== 'undefined' && Number(post.seq) > max) max = Number(post.seq)
  }
  return max
}

export function postMatchesSearch(post, query) {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return true
  const text = String((post && post.text) || '').toLowerCase()
  const author = String((post && post.author) || '').toLowerCase()
  if (text.indexOf(q) >= 0 || author.indexOf(q) >= 0) return true
  return mentionNames(post).some((name) => name.toLowerCase().indexOf(q) >= 0)
}

export function postMatchesMember(post, member) {
  const m = stripAt(member)
  if (!m) return true
  if (String((post && post.author) || '') === m) return true
  return mentionNames(post).indexOf(m) >= 0
}

export function filterBoardPosts(posts, options) {
  const opts = options || {}
  const postSeq = Number(opts.postSeq) || 0
  return sortPostsAscending(posts).filter((post) => {
    if (postSeq > 0 && Number(post.seq) !== postSeq) return false
    return postMatchesSearch(post, opts.search) && postMatchesMember(post, opts.member)
  })
}

export function unreadDividerIndex(posts, lastViewedSeq) {
  const asc = sortPostsAscending(posts)
  const last = Number(lastViewedSeq) || 0
  for (let i = 0; i < asc.length; i += 1) {
    if (Number(asc[i].seq) > last) return i
  }
  return -1
}

export function deriveBoardView(posts, options) {
  const opts = options || {}
  const filtered = filterBoardPosts(posts, { search: opts.search, member: opts.member, postSeq: opts.postSeq })
  const follow = Boolean(opts.follow)
  const lastViewedSeq = Number(opts.lastViewedSeq) || 0
  const dividerIndex = unreadDividerIndex(filtered, lastViewedSeq)
  const hasUnread = dividerIndex >= 0
  const newest = filtered.length ? Number(filtered[filtered.length - 1].seq) : 0
  const selectedSeq = follow && filtered.length ? newest : null
  const postRef = Number(opts.postSeq) || 0
  return { posts: filtered, follow, dividerIndex, hasUnread, selectedSeq, newestSeq: newest, postRef }
}

// ---- members helpers -------------------------------------------------------
export function memberGroup(state) {
  if (state === 'active') return 'active'
  if (state === 'waiting') return 'standingBy'
  if (state === 'stopped' || state === 'killed') return 'retired'
  return 'standingBy'
}

// UXD-9: state is never colour-only — every row carries a text label.
export function memberStateLabel(state) {
  const s = String(state || '')
  if (s === 'active') return 'working'
  if (s === 'waiting') return 'standing by'
  if (s === 'stopped') return 'stopped'
  if (s === 'killed') return 'killed'
  if (s === 'blocked') return 'blocked'
  if (!s) return 'unknown'
  return s
}

// P4 (optional): per-member "Worked for" event trail (oldest first).
export function eventsForMember(events, name) {
  const target = stripAt(name)
  if (!target) return []
  return (Array.isArray(events) ? events : [])
    .filter((ev) => {
      if (!ev) return false
      const owner = stripAt(ev.member || '')
      if (owner === target) return true
      return target === 'coordinator' && !owner
    })
    .slice()
    .sort((a, b) => ((Number(a.created_at) || 0) - (Number(b.created_at) || 0)) || ((Number(a.id) || 0) - (Number(b.id) || 0)))
}

export function latestPostBy(posts, name) {
  const target = stripAt(name)
  let latest = null
  for (const post of sortPostsAscending(posts)) {
    if (String(post.author || '') === target) latest = post
  }
  return latest
}

export function memberRow(member, posts) {
  const latest = latestPostBy(posts, member && member.name)
  return {
    name: String((member && member.name) || ''),
    role: String((member && member.role) || 'worker'),
    state: String((member && member.state) || ''),
    group: String((member && member.grp) || ''),
    model: String((member && member.model_pin) || 'inherited'),
    brief: String((member && member.brief) || ''),
    owns: String((member && member.owns) || ''),
    avoid: String((member && member.avoid) || ''),
    done_when: String((member && member.done_when) || ''),
    child_session_id: String((member && (member.child_session_id || member.session_id || member.subagent_id)) || ''),
    latestSeq: latest ? Number(latest.seq) : 0,
    lastSnippet: latest ? snippet(plainText(latest.text), 80) : ''
  }
}

export function deriveMembersView(roster, posts, options) {
  const opts = options || {}
  const search = String(opts.search || '').trim().toLowerCase()
  const members = Array.isArray(roster) ? roster.filter((m) => m && m.name) : []
  const matches = (row) => {
    if (!search) return true
    return row.name.toLowerCase().indexOf(search) >= 0 || row.role.toLowerCase().indexOf(search) >= 0
  }
  const coordinatorLatest = latestPostBy(posts, 'coordinator')
  // UXD-9: derive the coordinator's state from the swarm status instead of
  // hard-coding 'active' (a stopped swarm showed a blue active coordinator).
  const swarmStatus = String(opts.swarmStatus || opts.status || '')
  const coordinatorState = !swarmStatus ? 'active' : (swarmStatus === 'running' ? 'active' : 'stopped')
  const coordinatorRow = {
    name: 'coordinator',
    role: 'coordinator',
    state: coordinatorState,
    group: '',
    model: 'inherited',
    brief: '',
    owns: '',
    avoid: '',
    done_when: '',
    child_session_id: '',
    latestSeq: coordinatorLatest ? Number(coordinatorLatest.seq) : 0,
    lastSnippet: coordinatorLatest ? snippet(plainText(coordinatorLatest.text), 80) : ''
  }
  const coordinator = matches(coordinatorRow) ? coordinatorRow : null
  const groups = { active: [], standingBy: [], retired: [] }
  for (const member of members) {
    const row = memberRow(member, posts)
    if (!matches(row)) continue
    groups[memberGroup(row.state)].push(row)
  }
  return { coordinator, groups }
}

// ---- graph helpers ---------------------------------------------------------
export function edgesFromPosts(posts) {
  const map = {}
  for (const post of sortPostsAscending(posts)) {
    const from = String(post.author || 'coordinator')
    for (const to of mentionNames(post)) {
      if (from === to) continue
      const key = `${from}->${to}`
      map[key] = (map[key] || 0) + 1
    }
  }
  return Object.keys(map).map((key) => {
    const parts = key.split('->')
    return { id: key, from: parts[0], to: parts[1], count: map[key] }
  })
}

export function edgesFromMentions(mentions) {
  const map = {}
  for (const item of (Array.isArray(mentions) ? mentions : [])) {
    const parsed = parseMentionEdge(item && item.edge)
    if (!parsed) continue
    if (parsed.from === parsed.to) continue
    const key = `${parsed.from}->${parsed.to}`
    map[key] = (map[key] || 0) + (Number(item.count) || 0)
  }
  return Object.keys(map).map((key) => {
    const parts = key.split('->')
    return { id: key, from: parts[0], to: parts[1], count: map[key] }
  })
}

// ---- swarm switcher helpers (UXD-5 / P3) -----------------------------------
// /board already returns `swarms[]` (created_at DESC); the pane picker labels
// each entry with a short id, status and a one-line task, and defaults to the
// newest running swarm when one exists, else the newest swarm.
export function swarmPickerLabel(swarm, max) {
  const s = swarm || {}
  const idShort = String(s.id || '').slice(0, 8) || '?'
  const status = String(s.status || 'unknown')
  const task = snippet(s.task || '(no task)', Number(max) > 0 ? Number(max) : 48)
  return `${idShort} · ${status} — ${task}`
}

export function pickDefaultSwarm(swarms) {
  const list = (Array.isArray(swarms) ? swarms : []).filter((s) => s && s.id)
  if (!list.length) return null
  return list.find((s) => s.status === 'running') || list[0]
}

export function swarmOptionList(swarms, fallbackSwarm) {
  const list = (Array.isArray(swarms) ? swarms : []).filter((s) => s && s.id)
  if (list.length) return list
  return fallbackSwarm && fallbackSwarm.id ? [fallbackSwarm] : []
}

// graphNodeNames excludes @all (broadcast halo, not a node) and prose tokens /
// reserved non-participants (PANE-8). extra carries backend classification.
export function graphNodeNames(roster, posts, mentions, extra) {
  const ctx = buildTargetContext({ roster, posts, mentions, ...(extra || {}) })
  const names = []
  const seen = new Set()
  const add = (raw) => {
    const name = stripAt(raw)
    if (!name || seen.has(name)) return
    const kind = classifyTarget(name, ctx)
    if (kind === 'broadcast' || kind === 'token' || kind === 'reserved') return
    seen.add(name)
    names.push(name)
  }
  add('coordinator')
  for (const member of (Array.isArray(roster) ? roster : [])) add(member && member.name)
  for (const post of sortPostsAscending(posts)) add(post.author)
  for (const item of (Array.isArray(mentions) ? mentions : [])) {
    const parsed = parseMentionEdge(item && item.edge)
    if (!parsed) continue
    add(parsed.from)
    add(parsed.to)
  }
  return names
}

export function clampReplayCursor(cursor, total) {
  const t = Math.max(0, Number(total) || 0)
  const c = Math.round(Number(cursor) || 0)
  if (c < 0) return 0
  if (c > t) return t
  return c
}

export function stepReplayCursor(cursor, delta, total) {
  return clampReplayCursor((Number(cursor) || 0) + (Number(delta) || 0), total)
}

export function deriveGraphView(posts, roster, mentions, replay, extra, options) {
  const asc = sortPostsAscending(posts)
  const total = asc.length
  const state = replay || {}
  const mode = state.mode === 'replay' ? 'replay' : 'live'
  const cursor = mode === 'replay' ? clampReplayCursor(state.cursor, total) : total
  const visiblePosts = asc.slice(0, cursor)
  const edges = mode === 'replay' ? edgesFromPosts(visiblePosts) : edgesFromMentions(mentions)
  const names = graphNodeNames(roster, posts, mentions, extra)
  const ctx = buildTargetContext({ roster, posts, mentions, ...(extra || {}) })
  const rosterSet = new Set((Array.isArray(roster) ? roster : []).map((m) => String(m && m.name)))
  const extras = []
  for (const name of names) {
    if (name !== 'coordinator' && !rosterSet.has(name)) extras.push(name)
  }
  const geo = (options || {}).geometry || null
  const layout = buildStageLayout(roster, extras, { ctx, geometry: geo })
  const stateByName = {}
  for (const member of (Array.isArray(roster) ? roster : [])) {
    if (member && member.name) stateByName[String(member.name)] = String(member.state || '')
  }
  const nodes = names.map((name) => {
    const p = layout.positions[name] || (geo ? { x: geo.cx, y: geo.cy } : CENTER)
    return { name, x: p.x, y: p.y, kind: layout.kinds[name] || classifyTarget(name, ctx), state: stateByName[name] || '' }
  })
  const currentPost = cursor > 0 ? asc[cursor - 1] : null
  return {
    mode,
    cursor,
    total,
    applied: cursor,
    atStart: cursor === 0,
    atEnd: cursor >= total,
    currentPost,
    posts: visiblePosts,
    edges,
    nodes
  }
}

// Graph render model: filters phantom/broadcast tokens, curves parallel edges,
// places collision-free count labels, and emits live packets. renderedCount is
// exactly the number of edge primitives drawn (status line must equal it).
export function buildGraphRenderModel(view, options) {
  const opts = options || {}
  const ctx = opts.ctx || buildTargetContext({ roster: opts.roster, posts: opts.posts, mentions: opts.mentions, mention_targets: opts.mention_targets, reserved_names: opts.reserved_names })
  const hideInactive = Boolean(opts.hideInactive)
  const expandAll = Boolean(opts.expandAll)
  const flows = Array.isArray(opts.flows) ? opts.flows : []
  const animationEnabled = Boolean(opts.animationEnabled)
  const recent = opts.recent instanceof Set ? opts.recent : recentMentionPairs(opts.posts, RECENT_POST_WINDOW)
  // PANE-4.3: the post-count `recent` set selects WHICH edges belong to the recent
  // story, but the live accent is TIME-gated: it only rides them while now is within
  // FLOW_TTL_MS of the last activity (recencyAt), both in ms (animator clock). With no
  // explicit time info the recency accent is off, so a static model never claims
  // perpetual motion — only transient flows (already TTL-pruned by the animator) animate.
  const nowMs = Number(opts.now)
  const recencyAtMs = Number(opts.recencyAt)
  const recencyLive = nowMs > 0 && recencyAtMs > 0 && (nowMs - recencyAtMs) < FLOW_TTL_MS
  const mode = view && view.mode === 'replay' ? 'replay' : 'live'
  const nodeByName = {}
  const nodes = []
  for (const node of ((view && view.nodes) || [])) {
    const kind = node.kind || classifyTarget(node.name, ctx)
    if (kind === 'token' || kind === 'broadcast' || kind === 'reserved') continue
    if (hideInactive && kind === 'member' && (node.state === 'stopped' || node.state === 'killed')) continue
    const entry = { ...node, kind }
    nodeByName[stripAt(node.name)] = entry
    nodes.push(entry)
  }
  const visible = (name) => Boolean(nodeByName[stripAt(name)])
  const edges = []
  let broadcast = null
  for (const edge of ((view && view.edges) || [])) {
    const fromKind = classifyTarget(edge.from, ctx)
    const toKind = classifyTarget(edge.to, ctx)
    if (fromKind === 'token' || toKind === 'token' || fromKind === 'reserved' || toKind === 'reserved') continue
    if (toKind === 'broadcast') {
      if (!broadcast) broadcast = { count: 0, authors: [] }
      broadcast.count += Number(edge.count) || 0
      if (broadcast.authors.indexOf(edge.from) < 0) broadcast.authors.push(edge.from)
      continue
    }
    if (!visible(edge.from) || !visible(edge.to)) continue
    const start = nodeByName[stripAt(edge.from)]
    const end = nodeByName[stripAt(edge.to)]
    const isRecent = recent.has(`${edge.from}->${edge.to}`)
    // PANE-4: a live edge animates while a transient flow rides it OR while it is
    // part of the recent story AND the recency time-TTL is still active (PANE-4.3).
    // The accent decays to 0 after FLOW_TTL_MS when nothing new arrives.
    const transientFlow = flows.some((f) => f && f.from === edge.from && f.to === edge.to)
    const flowing = mode === 'live'
      ? animationEnabled && (transientFlow || (isRecent && recencyLive))
      : animationEnabled && Boolean(opts.playing)
    const opacity = mode === 'live'
      ? (flowing ? 1 : (isRecent && recencyLive ? 0.9 : 0.25))
      : Math.min(1, 0.4 + (Number(edge.count) || 0) * 0.15)
    const self = start.x === end.x && start.y === end.y
    const geo = self ? selfLoopGeo(start) : curveEdge(start, end)
    edges.push({ id: edge.id, from: edge.from, to: edge.to, count: Number(edge.count) || 0, flowing, opacity, dashed: false, ...geo })
  }
  if (broadcast && expandAll) {
    for (const author of broadcast.authors) {
      if (!visible(author)) continue
      const start = nodeByName[stripAt(author)]
      for (const node of nodes) {
        if (node.kind !== 'member' || node.name === author) continue
        const geo = curveEdge(start, node)
        edges.push({ id: `bcast-${author}->${node.name}`, from: author, to: node.name, count: broadcast.count, flowing: false, opacity: 0.5, dashed: true, ...geo })
      }
    }
    broadcast = null
  }
  const occupied = []
  for (const node of nodes) {
    const label = shortName(node.name, 11)
    const w = Math.max(10, label.length * 4.2)
    occupied.push({ x: node.x - w / 2, y: node.y + 13, w, h: 10 })
  }
  for (const edge of edges) {
    const placed = placeCountLabel(edge, occupied)
    edge.label = placed
    if (placed.visible && placed.box) occupied.push(placed.box)
  }
  const packets = []
  if (animationEnabled && mode === 'live') {
    flows.forEach((flow, index) => {
      if (!flow) return
      const edge = edges.find((e) => e.from === flow.from && e.to === flow.to && !e.dashed)
      if (!edge) return
      packets.push({ id: `pkt-${flow.id}`, path: edge.path, kind: flow.kind || 'mention', delay: Math.min(index * FLOW_STAGGER_MS, 900) })
    })
    // On first paint (baseline) there are no transient flows yet; animate the
    // newest post's mention edges so the live story is visible immediately.
    if (!packets.length) {
      const newest = sortPostsAscending(opts.posts).slice(-1)[0]
      if (newest) {
        for (const to of mentionNames(newest)) {
          const edge = edges.find((e) => e.from === newest.author && e.to === to && !e.dashed)
          if (edge) packets.push({ id: `pkt-new-${to}`, path: edge.path, kind: 'mention', delay: 0 })
        }
      }
    }
  }
  // PANE-8: honest count == number of drawn directed-edge primitives. The
  // broadcast halo is a summary glyph, not an edge, so it is not counted.
  const renderedCount = edges.length
  return { nodes, edges, broadcast, packets, renderedCount, mode }
}

// ---- replay transport (PANE-11) --------------------------------------------
export function replayStepMs(speed) {
  const s = Number(speed) > 0 ? Number(speed) : 1
  return Math.round(REPLAY_STEP_MS / s)
}

export function replayDelayMs(posts, cursor, speed, pacing) {
  const fixed = replayStepMs(speed)
  if (pacing !== 'realtime') return fixed
  const asc = sortPostsAscending(posts)
  const idx = clampReplayCursor(cursor, asc.length)
  const prev = idx > 0 ? asc[idx - 1] : null
  const next = idx < asc.length ? asc[idx] : null
  const a = Number(prev && prev.created_at)
  const b = Number(next && next.created_at)
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0 || b <= a) return fixed
  const s = Number(speed) > 0 ? Number(speed) : 1
  const delta = ((b - a) * 1000) / s
  return Math.max(REPLAY_REALTIME_MIN_MS, Math.min(REPLAY_REALTIME_CAP_MS, Math.round(delta)))
}

export function replayMeta(posts) {
  const asc = sortPostsAscending(posts)
  const count = asc.length
  if (count < 2) return { count, spanMs: 0, label: `${count} post${count === 1 ? '' : 's'}` }
  const first = Number(asc[0].created_at)
  const last = Number(asc[count - 1].created_at)
  if (!Number.isFinite(first) || !Number.isFinite(last) || first <= 0 || last <= first) {
    return { count, spanMs: 0, label: `${count} posts` }
  }
  const spanMs = Math.round((last - first) * 1000)
  const totalSec = Math.round(spanMs / 1000)
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return { count, spanMs, label: `${count} posts over ${m}m ${s}s` }
}

// ---- glyph fallback (PANE-11) ----------------------------------------------
export const TRANSPORT_GLYPHS = { start: '⏮', back: '◀', play: '▶', pause: '⏸', forward: '▶▶', end: '⏭' }
export const TRANSPORT_ASCII = { start: '|<', back: '<', play: '>', pause: '||', forward: '>>', end: '>|' }

export function detectGlyphSupport(win) {
  try {
    if (!win || !win.document || typeof win.document.createElement !== 'function') return true
    const canvas = win.document.createElement('canvas')
    if (!canvas || typeof canvas.getContext !== 'function') return true
    const ctx2d = canvas.getContext('2d')
    if (!ctx2d || typeof ctx2d.measureText !== 'function') return true
    ctx2d.font = '16px sans-serif'
    const missing = ctx2d.measureText('\uFFFF').width
    const glyph = ctx2d.measureText('⏮').width
    return Math.abs(glyph - missing) > 0.5
  } catch (err) {
    return true
  }
}

// ---- stage element builder (PANE-1/2/3/4/5/8) ------------------------------
export function buildStageChildren(anim, board, options) {
  const opts = options || {}
  const roster = Array.isArray(board && board.roster) ? board.roster : []
  const ctx = opts.ctx || buildTargetContext(board)
  const edges = Array.isArray(anim && anim.edges) ? anim.edges : []
  const flows = Array.isArray(anim && anim.flows) ? anim.flows : []
  const transitions = Array.isArray(anim && anim.transitions) ? anim.transitions : []
  const eventCues = Array.isArray(anim && anim.eventCues) ? anim.eventCues : []
  const animationEnabled = Boolean(anim && anim.animationEnabled)
  const pending = opts.pending || {}
  const onSelectMember = typeof opts.onSelectMember === 'function' ? opts.onSelectMember : null
  const geo = opts.geometry || null
  const center = geo ? { x: geo.cx, y: geo.cy } : CENTER
  const nodeByName = {}
  for (const node of ((anim && anim.nodes) || [])) nodeByName[node.name] = node

  const seen = new Set(roster.map((m) => String(m && m.name)))
  const extra = []
  const consider = (name) => {
    const n = stripAt(name)
    if (n && !seen.has(n)) { seen.add(n); extra.push(n) }
  }
  for (const e of edges) { consider(e.from); consider(e.to) }
  for (const f of flows) { consider(f.from); consider(f.to) }
  for (const t of transitions) consider(t.name)
  const layout = buildStageLayout(roster, extra, { ctx, geometry: geo })
  const recent = recentMentionPairs(board && board.posts, RECENT_POST_WINDOW)
  const children = []
  let broadcastCount = 0

  edges.forEach((edge, index) => {
    const fromKind = classifyTarget(edge.from, ctx)
    const toKind = classifyTarget(edge.to, ctx)
    if (fromKind === 'token' || toKind === 'token' || fromKind === 'reserved' || toKind === 'reserved') return
    if (toKind === 'broadcast') { broadcastCount += Number(edge.count) || 0; return }
    const start = pointFor(edge.from, layout, center)
    const end = pointFor(edge.to, layout, center)
    const flowing = animationEnabled && Boolean(edge.flowing)
    const isRecent = recent.has(`${edge.from}->${edge.to}`)
    const opacity = flowing ? 1 : (isRecent ? 0.85 : 0.22)
    const width = Math.min(4, 1 + (Number(edge.count) || 0) * 0.35)
    if (start.x === end.x && start.y === end.y) {
      children.push(jsx('path', { d: selfLoopPath(start), className: 'hs-swarm-edge hs-swarm-self-edge', style: { opacity, strokeWidth: width } }, `edge-self-${edge.id}-${index}`))
      return
    }
    children.push(jsx('line', { x1: start.x, y1: start.y, x2: end.x, y2: end.y, className: `hs-swarm-edge${flowing ? ' hs-swarm-edge-flow' : ''}`, style: { opacity, strokeWidth: width } }, `edge-${edge.id}-${index}`))
  })

  if (broadcastCount > 0) {
    children.push(jsx('ellipse', { cx: center.x, cy: center.y - 4, rx: geo ? geo.haloRx : 92, ry: geo ? geo.haloRy : 92, className: 'hs-swarm-broadcast-halo' }, 'broadcast-halo'))
    children.push(jsx('text', { x: center.x, y: 12, 'text-anchor': 'middle', className: 'hs-swarm-broadcast-label', children: `@all ×${broadcastCount}` }, 'broadcast-label'))
  }

  const pushFlow = (flow, start, end, index, suffix, dashed) => {
    const self = start.x === end.x && start.y === end.y
    const path = self ? selfLoopPath(start) : `M ${start.x} ${start.y} L ${end.x} ${end.y}`
    const edgeClass = `hs-swarm-flow-edge${dashed ? ' hs-swarm-flow-edge-dashed' : ''}`
    children.push(self
      ? jsx('path', { d: path, className: edgeClass }, `flow-edge-${flow.id}-${suffix}`)
      : jsx('line', { x1: start.x, y1: start.y, x2: end.x, y2: end.y, className: edgeClass }, `flow-edge-${flow.id}-${suffix}`))
    if (animationEnabled) {
      const dotClass = `hs-swarm-flow-dot${flow.kind === 'steer' ? ' hs-swarm-flow-dot-steer' : flow.kind === 'wake' ? ' hs-swarm-flow-dot-wake' : ''}`
      children.push(jsx('circle', { cx: 0, cy: 0, r: 3, className: dotClass, style: { offsetPath: `path("${path}")`, animationDelay: `${Math.min(index * FLOW_STAGGER_MS, 900)}ms` } }, `flow-dot-${flow.id}-${suffix}`))
    }
  }

  flows.forEach((flow, index) => {
    const fromKind = classifyTarget(flow.from, ctx)
    const toKind = classifyTarget(flow.to, ctx)
    if (fromKind === 'token' || toKind === 'token' || fromKind === 'reserved' || toKind === 'reserved') return
    const start = pointFor(flow.from, layout, center)
    if (toKind === 'broadcast' || toKind === 'group') {
      const targets = toKind === 'group' ? groupMembers(flow.to, roster) : roster.map((m) => String(m && m.name)).filter(Boolean)
      targets.forEach((t, ti) => {
        const end = pointFor(t, layout, center)
        pushFlow(flow, start, end, index, `${t}-${ti}`, true)
      })
      return
    }
    const end = pointFor(flow.to, layout, center)
    pushFlow(flow, start, end, index, 'main', toKind === 'unborn')
  })

  // Recent-story flows (PANE-3): keep the dispatch/interaction story visible on
  // live load. Dedup against transient flows so a new post is not drawn twice.
  const transientKeys = new Set(flows.map((f) => `${Number(f.seq) || 0}|${f.from}|${f.to}`))
  const storyFlows = recentStoryFlows(board && board.posts, ctx, RECENT_POST_WINDOW).slice(0, 10)
  storyFlows.forEach((flow, index) => {
    if (transientKeys.has(`${flow.seq}|${flow.from}|${flow.to}`)) return
    const start = pointFor(flow.from, layout, center)
    const end = pointFor(flow.to, layout, center)
    pushFlow(flow, start, end, index, 'story', classifyTarget(flow.to, ctx) === 'unborn')
  })

  transitions.forEach((item, index) => {
    const p = pointFor(item.name, layout, center)
    children.push(jsx('circle', { cx: p.x, cy: p.y, r: 13, className: `hs-swarm-transition hs-transition-${item.kind}` }, `transition-${item.id}-${index}`))
  })

  const coreState = anim && anim.memberStates ? anim.memberStates.coordinator : undefined
  const coreClass = `hs-swarm-core${animationEnabled && coreState === 'active' ? ' hs-swarm-core-live' : ''}`
  children.push(jsxs('g', { className: coreClass, style: { transform: `translate(${center.x}px, ${center.y}px)` }, children: [
    jsx('title', { children: 'coordinator (this session)' }, 'core-title'),
    jsx('circle', { cx: 0, cy: 0, r: 11, className: 'hs-swarm-core-dot' }, 'core-dot'),
    jsx('text', { x: 0, y: 22, 'text-anchor': 'middle', className: 'hs-swarm-label', children: 'coordinator' }, 'core-label')
  ] }, 'core'))

  const spawnNames = new Set()
  for (const cue of eventCues) if (cue.cue === 'ring' && cue.ringKind === 'spawned') spawnNames.add(cue.name)
  for (const tr of transitions) if (tr.kind === 'spawned') spawnNames.add(tr.name)

  const ring = layoutSwarmNodes(roster, geo
    ? { width: geo.width, height: geo.height, cx: geo.cx, cy: geo.height / 2, rx: geo.rx, ry: geo.ry }
    : {})
  ring.forEach((item) => {
    const node = nodeByName[item.name] || { state: '', motion: 'static', spin: false }
    const stateClass = node.knownState === false ? 'hs-swarm-state-unknown' : `hs-swarm-state-${node.state}`
    const spawn = spawnNames.has(item.name) ? ' hs-swarm-node-spawn' : ''
    const pendingCount = Number(pending[item.name]) || 0
    const nodeChildren = [jsx('title', { children: `${item.name} · ${node.state} · ${node.motion}` }, 'title')]
    if (node.spin) {
      nodeChildren.push(jsx('circle', { cx: 0, cy: 0, r: 14, className: 'hs-swarm-orbit-ring' }, 'orbit'))
    }
    nodeChildren.push(jsx('circle', { cx: 0, cy: 0, r: 9, className: `hs-swarm-node-core ${stateClass}` }, 'core'))
    if (node.state === 'killed') {
      nodeChildren.push(jsx('path', { d: 'M -7 -7 L 7 7 M -7 7 L 7 -7', className: 'hs-swarm-kill-slash' }, 'slash'))
    } else {
      nodeChildren.push(jsx('circle', { cx: 0, cy: 0, r: 3, className: 'hs-swarm-node-dot' }, 'dot'))
    }
    nodeChildren.push(jsx('text', { x: 0, y: 22, 'text-anchor': 'middle', className: 'hs-swarm-label', children: shortName(item.name, 10) }, 'label'))
    if (pendingCount > 0) {
      nodeChildren.push(jsx('circle', { cx: 9, cy: -9, r: 3, className: 'hs-swarm-pending-dot', children: jsx('title', { children: `${pendingCount} queued delivery(ies)` }, 'pt') }, 'pending'))
    }
    const nodeProps = { className: `hs-swarm-node hs-motion-${node.motion}${spawn}`, style: { transform: `translate(${item.x}px, ${item.y}px)` }, children: nodeChildren }
    if (onSelectMember) nodeProps.onClick = () => onSelectMember(item.name)
    children.push(jsxs('g', nodeProps, `node-${item.name}`))
  })

  for (const name of layout.staged) {
    const kind = layout.kinds[name]
    const p = layout.positions[name]
    if (kind === 'user') {
      children.push(jsxs('g', { className: 'hs-swarm-node hs-swarm-node-user', style: { transform: `translate(${p.x}px, ${p.y}px)` }, children: [
        jsx('path', { d: 'M 0 -7 L 7 0 L 0 7 L -7 0 Z', className: 'hs-swarm-user-glyph' }, 'user-glyph'),
        jsx('text', { x: 0, y: 18, 'text-anchor': 'middle', className: 'hs-swarm-label', children: 'user' }, 'user-label')
      ] }, `node-user-${name}`))
      continue
    }
    const spawn = spawnNames.has(name) ? ' hs-swarm-node-spawn' : ''
    const pendingCount = Number(pending[name]) || 0
    children.push(jsxs('g', { className: `hs-swarm-node hs-swarm-node-unborn${spawn}`, style: { transform: `translate(${p.x}px, ${p.y}px)` }, children: [
      jsx('circle', { cx: 0, cy: 0, r: 8, className: 'hs-swarm-node-unborn-circle' }, 'unborn-circle'),
      jsx('text', { x: 0, y: 19, 'text-anchor': 'middle', className: 'hs-swarm-label hs-swarm-label-unborn', children: shortName(name, 10) }, 'unborn-label'),
      jsx('title', { children: `@${name} — not spawned yet` }, 'unborn-title'),
      pendingCount > 0 ? jsx('circle', { cx: 8, cy: -8, r: 3, className: 'hs-swarm-pending-dot' }, 'pending') : null
    ] }, `node-unborn-${name}`))
  }

  for (const cue of eventCues) {
    if (cue.cue !== 'land') continue
    const p = pointFor(cue.name, layout, center)
    children.push(jsxs('g', { className: `hs-swarm-land-badge${cue.ok ? '' : ' hs-swarm-land-badge-fail'}`, style: { transform: `translate(${p.x + 12}px, ${p.y - 14}px)` }, children: [
      jsx('rect', { x: -10, y: -7, width: 26, height: 12, rx: 3 }, 'badge-rect'),
      jsx('text', { x: 3, y: 2, 'text-anchor': 'middle', className: 'hs-swarm-land-text', children: cue.ok ? 'land' : 'land!' }, 'badge-text')
    ] }, `land-${cue.id}`))
  }

  return children
}

// ---- CSS -------------------------------------------------------------------
const SWARM_ANIMATION_CSS = `
.hs-swarm-stage {
  flex: none;
  border: 1px solid var(--ui-stroke-secondary);
  border-radius: 0.5rem;
  background: var(--ui-bg-secondary);
  overflow: hidden;
}
.hs-swarm-svg { display: block; width: 100%; height: auto; }
.hs-swarm-edge { stroke: var(--ui-stroke-secondary); stroke-linecap: round; }
.hs-swarm-edge-flow { stroke: var(--ui-accent); }
.hs-swarm-self-edge { fill: none; }
.hs-swarm-flow-edge { stroke: var(--ui-accent); stroke-width: 1.4; opacity: 0.55; fill: none; }
.hs-swarm-flow-edge-dashed { stroke-dasharray: 4 3; opacity: 0.4; }
.hs-swarm-flow-dot { fill: var(--ui-accent); animation: hs-swarm-flow ${FLOW_TTL_MS}ms ease-out forwards; }
.hs-swarm-flow-dot-steer { fill: #f59e0b; }
.hs-swarm-flow-dot-wake { fill: #22c55e; }
.hs-swarm-transition { fill: none; stroke-width: 2; opacity: 0.9; animation: hs-swarm-transition ${TRANSITION_TTL_MS}ms ease-out forwards; }
.hs-transition-woke { stroke: #22c55e; }
.hs-transition-finished { stroke: #38bdf8; }
.hs-transition-stopped { stroke: #94a3b8; }
.hs-transition-killed { stroke: #ef4444; }
.hs-transition-spawned { stroke: #a855f7; }
.hs-transition-removed { stroke: #94a3b8; }
.hs-transition-changed { stroke: #cbd5e1; }
.hs-transition-steered { stroke: #f59e0b; }
.hs-swarm-core-dot { fill: var(--ui-accent); opacity: 0.9; }
.hs-swarm-core-live .hs-swarm-core-dot { animation: hs-swarm-pulse 2.4s ease-in-out infinite; }
.hs-swarm-node { transition: transform 0.6s ease; }
.hs-swarm-node-core { stroke: var(--ui-bg-secondary); stroke-width: 1.5; }
.hs-swarm-node-dot { fill: var(--ui-bg-secondary); }
.hs-swarm-orbit-ring {
  fill: none;
  stroke: var(--ui-accent);
  stroke-width: 1.5;
  stroke-dasharray: 6 10;
  opacity: 0.7;
  transform-box: fill-box;
  transform-origin: center;
}
.hs-motion-orbit .hs-swarm-orbit-ring { animation: hs-swarm-spin 6s linear infinite; }
.hs-motion-orbit .hs-swarm-node-core { animation: hs-swarm-pulse 2.4s ease-in-out infinite; }
.hs-motion-breathe .hs-swarm-node-core { animation: hs-swarm-breathe 3.6s ease-in-out infinite; }
.hs-motion-dim { opacity: 0.55; }
.hs-motion-gone { opacity: 0.35; }
.hs-swarm-node-spawn { animation: hs-swarm-spawn 0.7s ease-out; }
.hs-swarm-state-active { fill: #38bdf8; }
.hs-swarm-state-waiting { fill: #f59e0b; }
.hs-swarm-state-stopped { fill: #94a3b8; }
.hs-swarm-state-killed { fill: #ef4444; }
.hs-swarm-state-unknown { fill: #cbd5e1; }
.hs-swarm-kill-slash { stroke: #ef4444; stroke-width: 2; fill: none; animation: hs-swarm-kill 0.5s ease-out; }
.hs-swarm-node-unborn-circle { fill: transparent; stroke: var(--ui-text-tertiary); stroke-width: 1.4; stroke-dasharray: 3 2; }
.hs-swarm-user-glyph { fill: var(--ui-text-secondary); stroke: var(--ui-bg-secondary); stroke-width: 1; }
.hs-swarm-broadcast-halo { fill: none; stroke: var(--ui-accent); stroke-dasharray: 5 4; opacity: 0.5; }
.hs-swarm-broadcast-label { fill: var(--ui-text-tertiary); font-size: 8px; }
.hs-swarm-pending-dot { fill: #f59e0b; stroke: var(--ui-bg-secondary); stroke-width: 1; }
.hs-swarm-land-badge rect { fill: #2dd4bf; opacity: 0.9; }
.hs-swarm-land-badge-fail rect { fill: #ef4444; }
.hs-swarm-land-text { fill: #0f172a; font-size: 7px; font-weight: 600; }
.hs-swarm-label { fill: var(--ui-text-secondary); font-size: 9px; paint-order: stroke; stroke: var(--ui-bg-secondary); stroke-width: 2.5px; }
.hs-swarm-label-unborn { fill: var(--ui-text-tertiary); }
@keyframes hs-swarm-spin { to { transform: rotate(360deg); } }
@keyframes hs-swarm-pulse { 0%, 100% { transform: scale(1); opacity: 1; } 50% { transform: scale(1.12); opacity: 0.75; } }
@keyframes hs-swarm-breathe { 0%, 100% { opacity: 0.55; } 50% { opacity: 1; } }
@keyframes hs-swarm-dash { to { stroke-dashoffset: -28; } }
@keyframes hs-swarm-flow { 0% { opacity: 0; offset-distance: 0%; } 12% { opacity: 1; } 85% { opacity: 1; } 100% { opacity: 0; offset-distance: 100%; } }
@keyframes hs-swarm-transition { 0% { opacity: 0.9; transform: scale(0.6); } 100% { opacity: 0; transform: scale(1.5); } }
@keyframes hs-swarm-kill { from { stroke-dashoffset: 28; } to { stroke-dashoffset: 0; } }
@keyframes hs-swarm-spawn { 0% { opacity: 0; transform: scale(0.3); } 100% { opacity: 1; transform: scale(1); } }
@media (prefers-reduced-motion: reduce) {
  .hs-swarm-stage * { animation: none !important; transition: none !important; }
}
`

const SWARM_TABS_CSS = `
.hs-swarm-tab { padding: 0.15rem 0.6rem; border-radius: 0.375rem; border: 1px solid var(--ui-stroke-secondary); background: transparent; color: var(--ui-text-secondary); cursor: pointer; }
.hs-swarm-tab-active { background: var(--ui-control-active-background, var(--ui-bg-tertiary)); color: var(--ui-text-primary); border-color: var(--ui-accent); }
.hs-swarm-input { padding: 0.2rem 0.45rem; border-radius: 0.375rem; border: 1px solid var(--ui-stroke-secondary); background: var(--ui-input-background, var(--ui-bg-secondary)); color: var(--ui-text-primary); min-width: 0; }
.hs-swarm-select { padding: 0.15rem 0.3rem; border-radius: 0.375rem; border: 1px solid var(--ui-stroke-secondary); background: var(--ui-input-background, var(--ui-bg-secondary)); color: var(--ui-text-primary); }
.hs-swarm-btn { padding: 0.15rem 0.5rem; border-radius: 0.375rem; border: 1px solid var(--ui-stroke-secondary); background: transparent; color: var(--ui-text-secondary); cursor: pointer; }
.hs-swarm-btn-on { background: var(--ui-control-active-background, var(--ui-bg-tertiary)); color: var(--ui-text-primary); border-color: var(--ui-accent); }
.hs-swarm-btn:disabled { opacity: 0.45; cursor: default; }
.hs-swarm-post { padding: 0.25rem 0.4rem; border-radius: 0.375rem; border: 1px solid transparent; }
.hs-swarm-post-selected { border-color: var(--ui-accent); background: var(--ui-bg-secondary); }
.hs-swarm-post-meta { display: flex; align-items: center; gap: 4px; overflow: hidden; color: var(--ui-text-tertiary); margin-bottom: 0.15rem; }
.hs-post-author { flex: none; font-weight: 600; color: var(--ui-text-secondary); white-space: nowrap; font-size: 11px; }
.hs-post-recips { display: flex; gap: 2px; overflow: hidden; flex: 0 1 auto; min-width: 0; }
.hs-post-seqtime { margin-left: auto; flex: none; white-space: nowrap; color: var(--ui-text-tertiary); font-size: 10px; }
.hs-chip { display: inline-block; font-size: 10px; line-height: 1.4; padding: 0 4px; border-radius: 4px; background: var(--ui-bg-tertiary, rgba(148,163,184,0.14)); color: var(--ui-text-secondary); white-space: nowrap; }
.hs-chip-btn { border: none; cursor: pointer; font-family: inherit; }
.hs-chip-btn:hover { filter: brightness(1.25); }
.hs-chip-mention { color: var(--ui-accent); }
.hs-chip-ref { color: #a855f7; }
.hs-chip-more { color: var(--ui-text-tertiary); }
.hs-chip-owns { color: #22c55e; }
.hs-chip-avoid { color: #ef4444; }
.hs-chip-done { color: #2dd4bf; }
.hs-swarm-task { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ui-text-tertiary); }
.hs-swarm-status-chip { text-transform: lowercase; }
.hs-swarm-status-running { color: #22c55e; }
.hs-swarm-status-stopped { color: #94a3b8; }
.hs-swarm-member-clickable { cursor: pointer; }
.hs-swarm-member-clickable:hover { border-color: var(--ui-accent); }
.hs-swarm-state-word { font-size: 10px; color: var(--ui-text-tertiary); white-space: nowrap; }
.hs-swarm-state-word-active { color: #38bdf8; }
.hs-swarm-state-word-waiting { color: #f59e0b; }
.hs-swarm-state-word-killed { color: #ef4444; }
.hs-swarm-state-word-blocked { color: #ef4444; }
.hs-swarm-graph-gnode { cursor: pointer; }
.hs-swarm-graph-stage .hs-swarm-node { cursor: pointer; }
.hs-swarm-filter-chips { display: flex; flex-wrap: wrap; gap: 4px; }
button.hs-post-author { background: none; border: none; padding: 0; cursor: pointer; font-family: inherit; }
.hs-swarm-worked { display: flex; flex-direction: column; gap: 1px; border-left: 2px solid var(--ui-stroke-secondary); padding-left: 6px; margin-top: 2px; font-size: 10px; }
.hs-swarm-post-bodywrap { font-size: 12px; }
.hs-swarm-post-body { white-space: pre-wrap; word-break: break-word; color: var(--ui-text-primary); }
.hs-clamped { display: -webkit-box; -webkit-line-clamp: 6; -webkit-box-orient: vertical; overflow: hidden; mask-image: linear-gradient(#000 70%, transparent); -webkit-mask-image: linear-gradient(#000 70%, transparent); }
.hs-clamp-2 { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.hs-clamp-toggle { background: none; border: none; padding: 0; margin-top: 2px; color: var(--ui-accent); font-size: 10px; cursor: pointer; }
.hs-swarm-post-text { white-space: pre-wrap; word-break: break-word; }
.hs-swarm-unread { text-align: center; color: var(--ui-accent); font-size: 10px; border-top: 1px dashed var(--ui-accent); padding-top: 2px; }
.hs-swarm-member { padding: 0.25rem 0.4rem; border-radius: 0.375rem; border: 1px solid var(--ui-stroke-secondary); }
.hs-swarm-dot { display: inline-block; width: 0.5rem; height: 0.5rem; border-radius: 999px; background: #94a3b8; }
.hs-swarm-dot.hs-swarm-state-active { background: #38bdf8; }
.hs-swarm-dot.hs-swarm-state-waiting { background: #f59e0b; }
.hs-swarm-dot.hs-swarm-state-stopped { background: #94a3b8; }
.hs-swarm-dot.hs-swarm-state-killed { background: #ef4444; }
.hs-swarm-member-briefwrap { color: var(--ui-text-secondary); margin-top: 2px; font-size: 11px; }
.hs-swarm-member-brief { white-space: pre-wrap; word-break: break-word; }
.hs-swarm-graph-stage { flex: none; border: 1px solid var(--ui-stroke-secondary); border-radius: 0.5rem; background: var(--ui-bg-secondary); overflow: hidden; }
.hs-swarm-graph-svg { display: block; width: 100%; height: auto; }
.hs-swarm-graph-edge { fill: none; stroke: var(--ui-stroke-secondary); }
.hs-swarm-graph-edge-live { stroke: var(--ui-accent); }
.hs-swarm-graph-edge-dashed { stroke-dasharray: 4 3; }
.hs-swarm-graph-count { fill: var(--ui-text-secondary); font-size: 8px; paint-order: stroke; stroke: var(--ui-bg-secondary); stroke-width: 3px; }
.hs-swarm-arrow-head { fill: var(--ui-text-tertiary); }
.hs-swarm-graph-core { fill: var(--ui-accent); }
.hs-swarm-graph-node { stroke: var(--ui-bg-secondary); stroke-width: 1.5; }
.hs-gstate-active { fill: #38bdf8; }
.hs-gstate-waiting { fill: #f59e0b; }
.hs-gstate-stopped { fill: #94a3b8; }
.hs-gstate-killed { fill: #ef4444; }
.hs-gstate-unknown { fill: #cbd5e1; }
.hs-swarm-graph-node-unborn { fill: transparent; stroke: var(--ui-text-tertiary); stroke-width: 1.4; stroke-dasharray: 3 2; }
.hs-swarm-legend { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; font-size: 10px; color: var(--ui-text-tertiary); }
.hs-legend-swatch { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 2px; }
.hs-swarm-scrubber { width: 100%; }
.hs-swarm-fixed { flex: none; }
.hs-swarm-tabbody { flex: 1 1 auto; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; }
.hs-swarm-board { flex: 1; min-height: 0; }
.hs-swarm-feed { flex: 1; min-height: 80px; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; padding-right: 2px; }
.hs-swarm-activity { display: flex; flex-direction: column; gap: 1px; font-size: 10px; max-height: 96px; min-height: 44px; overflow-y: auto; }
.hs-swarm-activity-item { display: flex; gap: 5px; align-items: baseline; }
.hs-swarm-activity-time { color: var(--ui-text-tertiary); font-size: 9px; flex: none; }
.hs-transition-text-woke { color: #22c55e; }
.hs-transition-text-finished { color: #38bdf8; }
.hs-transition-text-stopped { color: #94a3b8; }
.hs-transition-text-killed { color: #ef4444; }
.hs-transition-text-spawned { color: #a855f7; }
.hs-transition-text-removed { color: #94a3b8; }
.hs-transition-text-changed { color: #cbd5e1; }
.hs-transition-text-steered { color: #f59e0b; }
.hs-transition-text-flow { color: var(--ui-accent); }
.hs-transition-text-land { color: #2dd4bf; }
.hs-transition-text-note { color: var(--ui-text-tertiary); }
.hs-swarm-loading { display: flex; flex-direction: column; gap: 8px; padding: 12px; }
.hs-swarm-loading-bar { height: 12px; border-radius: 4px; background: var(--ui-bg-tertiary, rgba(148,163,184,0.14)); animation: hs-swarm-breathe 1.6s ease-in-out infinite; }
.hs-glyphs-missing .hs-glyph { font-size: 0; }
.hs-glyphs-missing .hs-glyph::after { content: attr(data-ascii); font-size: 12px; }
@media (prefers-reduced-motion: reduce) {
  .hs-swarm-graph * { transition: none !important; }
  .hs-swarm-graph .hs-swarm-flow-dot { animation: none !important; }
  .hs-swarm-graph-edge-live { animation: none !important; }
  .hs-swarm-loading-bar { animation: none !important; }
}
`

// ---- components ------------------------------------------------------------
export function SwarmStage(props) {
  // PANE-14: the stage coordinate space follows the measured container width
  // (ResizeObserver, rAF-throttled). First paint falls back to the legacy
  // 240x200 space; the effect measures synchronously on attach and re-lays
  // out on every real resize. Disposed on pane unmount — no observer leaks.
  const [size, setSize] = useState({ width: 0, height: 0 })
  useEffect(() => {
    if (typeof document === 'undefined') return undefined
    const el = document.querySelector('.hs-swarm-stage')
    if (!el) return undefined
    const controller = createResizeController({
      onResize: (next) => setSize((prev) => (prev.width === next.width && prev.height === next.height ? prev : next))
    })
    controller.attach(el)
    return () => controller.dispose()
  }, [])
  const geo = stageGeometry(size.width)
  const children = buildStageChildren(props.anim, props.data, { pending: props.pending, geometry: geo, onSelectMember: props.onSelectMember })
  return jsxs('div', { className: 'hs-swarm-stage', children: [
    jsx('style', { children: SWARM_ANIMATION_CSS }, 'hs-swarm-anim-css'),
    jsxs('svg', { viewBox: geo.viewBox, className: 'hs-swarm-svg', style: { height: `${geo.height}px` }, role: 'img', 'aria-label': 'Swarm interaction stage', children }, 'hs-swarm-svg')
  ] }, 'hs-swarm-stage-wrap')
}

function TabBar(props) {
  const counts = props.counts || {}
  return jsxs('div', { className: 'hs-swarm-fixed flex gap-1', role: 'tablist', children: PANE_TABS.map((tab) => {
    const active = props.tab === tab
    const label = tab.charAt(0).toUpperCase() + tab.slice(1)
    const count = Number(counts[tab])
    const badge = Number.isFinite(count) && count > 0
      ? jsx('span', { className: 'hs-swarm-tab-count', 'aria-hidden': true, children: String(count) }, 'count')
      : null
    return jsxs('button', {
      role: 'tab',
      'data-tab': tab,
      'aria-selected': active,
      className: `hs-swarm-tab${active ? ' hs-swarm-tab-active' : ''}`,
      onClick: () => props.onSelect(tab),
      children: badge ? [label, badge] : label
    }, `tab-${tab}`)
  }) }, 'hs-swarm-tabbar')
}

function PostBody(props) {
  const text = String(props.text == null ? '' : props.text)
  const expanded = Boolean(props.expanded)
  const clampable = needsClamp(text)
  const tokens = tokenizePostText(text)
  // UXD-7 / P10: mention (@name) and ref (#seq) chips are real buttons that
  // filter the Board; when no handler is supplied they stay inert spans.
  const body = tokens.map((tok, i) => {
    if (tok.type === 'text') return jsx('span', { children: tok.value }, `t-${i}`)
    if (tok.type === 'mention') {
      const name = stripAt(tok.value)
      if (typeof props.onMention === 'function') {
        return jsx('button', { type: 'button', className: 'hs-chip hs-chip-mention hs-chip-btn', title: `Show posts from/to @${name}`, onClick: (e) => { if (e && e.stopPropagation) e.stopPropagation(); props.onMention(name) }, children: tok.value }, `t-${i}`)
      }
      return jsx('span', { className: 'hs-chip hs-chip-mention', children: tok.value }, `t-${i}`)
    }
    const seq = Number(tok.value.replace('#', ''))
    if (typeof props.onRef === 'function' && seq > 0) {
      return jsx('button', { type: 'button', className: 'hs-chip hs-chip-ref hs-chip-btn', title: `Show post #${seq}`, onClick: (e) => { if (e && e.stopPropagation) e.stopPropagation(); props.onRef(seq) }, children: tok.value }, `t-${i}`)
    }
    return jsx('span', { className: 'hs-chip hs-chip-ref', children: tok.value }, `t-${i}`)
  })
  return jsxs('div', { className: 'hs-swarm-post-bodywrap', children: [
    jsx('div', { className: `hs-swarm-post-body${clampable && !expanded ? ' hs-clamped' : ''}`, children: body }, 'body'),
    clampable ? jsx('button', { className: 'hs-clamp-toggle', onClick: props.onToggle, children: expanded ? '▴ collapse' : '▾ expand' }, 'toggle') : null
  ] }, 'post-bodywrap')
}

function BoardTab(props) {
  const view = props.view
  const feedScroll = props.feedScroll
  // PANE-7: run on EVERY commit (no deps) — the feed DOM is re-inserted on each
  // reconcile (and the animator re-renders every tick), which resets scrollTop;
  // re-asserting here keeps Follow pinned to the newest post. Guards preserve
  // manual scroll-up (nearBottom false) and Follow:off.
  useEffect(() => {
    if (typeof document === 'undefined') return
    if (!props.follow) return
    if (!view.newestSeq || view.newestSeq <= 0) return
    if (feedScroll && !feedScroll.nearBottom) return
    const el = document.querySelector('.hs-swarm-feed')
    if (el) el.scrollTop = el.scrollHeight
  })
  const rows = []
  view.posts.forEach((post, index) => {
    if (view.hasUnread && index === view.dividerIndex) {
      rows.push(jsx('div', { className: 'hs-swarm-unread', children: 'New' }, `unread-${index}`))
    }
    const seq = Number(post.seq)
    const selected = view.selectedSeq === seq
    const chips = recipientChips(mentionNames(post), 3)
    const time = formatClock(Number(post.created_at) * 1000)
    const author = String(post.author || 'coordinator')
    const filterMember = typeof props.onFilterMember === 'function' ? props.onFilterMember : null
    const filterRef = typeof props.onFilterRef === 'function' ? props.onFilterRef : null
    rows.push(jsxs('div', {
      className: `hs-swarm-post${selected ? ' hs-swarm-post-selected' : ''}`,
      onClick: () => props.onMarkRead(seq),
      children: [
        jsxs('div', { className: 'hs-swarm-post-meta', children: [
          filterMember
            ? jsx('button', { type: 'button', className: 'hs-post-author hs-chip-btn', title: `Show posts from/to @${author}`, onClick: (e) => { if (e && e.stopPropagation) e.stopPropagation(); filterMember(author) }, children: `@${author}` }, 'author')
            : jsx('span', { className: 'hs-post-author', children: `@${author}` }, 'author'),
          chips.visible.length ? jsxs('span', { className: 'hs-post-recips', children: [
            ...chips.visible.map((n) => filterMember
              ? jsx('button', { type: 'button', className: 'hs-chip hs-chip-mention hs-chip-btn', title: `Show posts from/to @${n}`, onClick: (e) => { if (e && e.stopPropagation) e.stopPropagation(); filterMember(n) }, children: `@${n}` }, `chip-${n}`)
              : jsx('span', { className: 'hs-chip hs-chip-mention', children: `@${n}` }, `chip-${n}`)),
            chips.overflow ? jsx('span', { className: 'hs-chip hs-chip-more', title: `+${chips.overflow} more recipients`, children: `+${chips.overflow}` }, 'chip-more') : null
          ] }, 'recips') : null,
          jsx('span', { className: 'hs-post-seqtime', children: `#${seq}${time ? ` · ${time}` : ''}` }, 'seqtime')
        ] }, 'meta'),
        jsx(PostBody, {
          text: post.text,
          expanded: Boolean(props.expandedPosts[seq]),
          onToggle: () => props.onToggleExpand(seq),
          onMention: filterMember,
          onRef: filterRef
        }, 'body')
      ]
    }, `post-${seq}`))
  })
  const filterChips = []
  if (props.member) {
    filterChips.push(jsx('button', { type: 'button', className: 'hs-chip hs-chip-mention hs-chip-btn', title: 'Clear member filter', onClick: () => { if (props.onClearFilters) props.onClearFilters() }, children: `@${props.member} ×` }, 'filter-chip-member'))
  }
  if (Number(props.postSeq) > 0) {
    filterChips.push(jsx('button', { type: 'button', className: 'hs-chip hs-chip-ref hs-chip-btn', title: 'Clear post filter', onClick: () => { if (props.onClearFilters) props.onClearFilters() }, children: `#${Number(props.postSeq)} ×` }, 'filter-chip-post'))
  }
  const hasFilter = Boolean(props.search || props.member || Number(props.postSeq) > 0)
  const emptyText = hasFilter ? 'No posts match — clear filters to see all.' : 'No posts yet — the coordinator\'s plan will appear here.'
  return jsxs('div', { className: 'hs-swarm-board flex flex-col gap-2', children: [
    jsxs('div', { className: 'hs-swarm-fixed flex gap-1 items-center flex-wrap', children: [
      jsx('input', { className: 'hs-swarm-input flex-1', placeholder: 'Search posts…', value: props.search, onChange: (e) => props.onSearch(e.target.value) }, 'board-search'),
      jsx('input', { className: 'hs-swarm-input', placeholder: 'Member…', value: props.member, onChange: (e) => props.onMember(e.target.value) }, 'board-member'),
      jsx('button', { className: `hs-swarm-btn${props.follow ? ' hs-swarm-btn-on' : ''}`, onClick: props.onToggleFollow, children: props.follow ? 'Follow: on' : 'Follow: off' }, 'board-follow')
    ] }, 'board-controls'),
    filterChips.length ? jsx('div', { className: 'hs-swarm-fixed hs-swarm-filter-chips', children: filterChips }, 'board-filter-chips') : null,
    jsxs('div', {
      className: 'hs-swarm-feed',
      onScroll: (e) => {
        const el = e.target
        if (feedScroll) feedScroll.nearBottom = isNearBottom({ scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight })
      },
      children: rows.length ? rows : [jsx('div', { className: 'text-(--ui-text-tertiary)', children: emptyText }, 'empty')]
    }, 'board-feed')
  ] }, 'board-tab')
}

function MemberRowView(props) {
  const row = props.row
  const briefExpanded = Boolean(props.briefExpanded)
  const briefClampable = needsClamp(row.brief, 2)
  const clickable = typeof props.onOpen === 'function'
  const workedCount = Number(props.workedCount) || 0
  const workedOpen = Boolean(props.workedOpen)
  const rowProps = {
    className: `hs-swarm-member${clickable ? ' hs-swarm-member-clickable' : ''}`,
    children: [
      jsxs('div', { className: 'flex items-center gap-1 flex-wrap', children: [
        jsx('span', { className: `hs-swarm-dot hs-swarm-state-${row.state || 'unknown'}` }, 'dot'),
        jsx('span', { className: 'font-medium', children: `@${row.name}` }, 'name'),
        jsx('span', { className: 'text-(--ui-text-tertiary)', children: row.role }, 'role'),
        jsx('span', { className: `hs-swarm-state-word hs-swarm-state-word-${row.state || 'unknown'}`, children: memberStateLabel(row.state) }, 'state'),
        row.owns ? jsx('span', { className: 'hs-chip hs-chip-owns', title: `owns: ${row.owns}`, children: `owns: ${snippet(row.owns, 24)}` }, 'owns') : null,
        row.avoid ? jsx('span', { className: 'hs-chip hs-chip-avoid', title: `must not touch: ${row.avoid}`, children: `avoid: ${snippet(row.avoid, 24)}` }, 'avoid') : null,
        row.done_when ? jsx('span', { className: 'hs-chip hs-chip-done', title: `done when: ${row.done_when}`, children: `done: ${snippet(row.done_when, 24)}` }, 'done') : null,
        jsx('span', { className: 'text-(--ui-text-tertiary)', children: row.model }, 'model')
      ] }, 'head'),
      row.brief ? jsxs('div', { className: 'hs-swarm-member-briefwrap', children: [
        jsx('div', { className: `hs-swarm-member-brief${briefClampable && !briefExpanded ? ' hs-clamp-2' : ''}`, children: plainText(row.brief) }, 'brief'),
        briefClampable ? jsx('button', { className: 'hs-clamp-toggle', onClick: (e) => { if (e && e.stopPropagation) e.stopPropagation(); props.onToggleBrief() }, children: briefExpanded ? '▴ collapse' : '▾ expand' }, 'brief-toggle') : null
      ] }, 'briefwrap') : null,
      row.lastSnippet ? jsx('div', { className: 'text-(--ui-text-tertiary)', children: `#${row.latestSeq} ${row.lastSnippet}` }, 'last') : null,
      // P4: per-member event trail ("Worked for · N steps")
      typeof props.onToggleWorked === 'function' && workedCount > 0
        ? jsx('button', { type: 'button', className: 'hs-clamp-toggle', title: 'Show this member\'s event trail', onClick: (e) => { if (e && e.stopPropagation) e.stopPropagation(); props.onToggleWorked() }, children: workedOpen ? `▴ Worked for · ${workedCount} steps` : `▾ Worked for · ${workedCount} steps` }, 'worked-toggle')
        : null,
      workedOpen && Array.isArray(props.workedEvents) && props.workedEvents.length
        ? jsx('div', { className: 'hs-swarm-worked', children: props.workedEvents.map((claim) => jsxs('div', { className: 'hs-swarm-activity-item', children: [
          jsx('span', { className: 'hs-swarm-activity-time', children: formatClock((Number(claim.created_at) || 0) * 1000) }, 't'),
          jsx('span', { className: eventKindClass(claim.kind), children: eventActivityText(claim) }, 't')
        ] }, `worked-${claim.id}`)) }, 'worked')
        : null
    ]
  }
  if (clickable) {
    rowProps.role = 'button'
    rowProps.tabIndex = 0
    rowProps.title = 'Open conversation'
    rowProps.onClick = () => props.onOpen()
    rowProps.onKeyDown = (e) => {
      if (!e) return
      if (e.key === 'Enter' || e.key === ' ') {
        if (typeof e.preventDefault === 'function') e.preventDefault()
        props.onOpen()
      }
    }
  }
  return jsxs('div', rowProps, `member-${row.name}`)
}

function MembersTab(props) {
  const [briefExpanded, setBriefExpanded] = useState({})
  const [workedExpanded, setWorkedExpanded] = useState({})
  const view = props.view
  const toggleBrief = (name) => setBriefExpanded((prev) => ({ ...prev, [name]: !prev[name] }))
  const toggleWorked = (name) => setWorkedExpanded((prev) => ({ ...prev, [name]: !prev[name] }))
  const events = Array.isArray(props.events) ? props.events : []
  const rowProps = (row) => {
    const worked = typeof props.onOpen === 'function' ? eventsForMember(events, row.name) : []
    const out = { row, briefExpanded: briefExpanded[row.name], onToggleBrief: () => toggleBrief(row.name), onOpen: () => { if (props.onOpen) props.onOpen(row) } }
    if (worked.length) {
      out.workedCount = worked.length
      out.workedEvents = worked
      out.workedOpen = Boolean(workedExpanded[row.name])
      out.onToggleWorked = () => toggleWorked(row.name)
    }
    return out
  }
  const sections = []
  if (view.coordinator) {
    sections.push(jsxs('div', { children: [
      jsx('div', { className: 'text-(--ui-text-tertiary)', children: 'Coordinator' }, 'title'),
      jsx(MemberRowView, rowProps(view.coordinator), 'coordinator')
    ] }, 'group-coordinator'))
  }
  const groupDefs = [['active', 'Active'], ['standingBy', 'Standing by'], ['retired', 'Retired']]
  for (const [key, label] of groupDefs) {
    const rows = view.groups[key]
    if (!rows.length) continue
    sections.push(jsxs('div', { children: [
      jsx('div', { className: 'text-(--ui-text-tertiary)', children: `${label} (${rows.length})` }, 'title'),
      ...rows.map((row) => jsx(MemberRowView, rowProps(row), row.name))
    ] }, `group-${key}`))
  }
  return jsxs('div', { className: 'flex flex-col gap-2', children: [
    jsx('div', { className: 'hs-swarm-fixed', children: jsx('input', { className: 'hs-swarm-input', placeholder: 'Search members…', value: props.search, onChange: (e) => props.onSearch(e.target.value) }, 'member-search') }, 'members-controls'),
    ...sections,
    sections.length ? null : jsx('div', { className: 'text-(--ui-text-tertiary)', children: 'No members match.' }, 'empty')
  ] }, 'members-tab')
}

export function GraphSVG(props) {
  const model = props.model
  const geo = props.geometry || null
  const center = geo ? { x: geo.cx, y: geo.cy } : CENTER
  const children = []
  children.push(jsx('defs', { children: jsx('marker', { id: 'hs-swarm-arrow', viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: 5, markerHeight: 5, orient: 'auto-start-reverse', children: jsx('path', { d: 'M 0 0 L 10 5 L 0 10 z', className: 'hs-swarm-arrow-head' }, 'arrow-path') }, 'arrow') }, 'defs'))
  for (const edge of model.edges) {
    const live = (model.mode === 'live' && edge.flowing) || (model.mode === 'replay' && props.playing)
    const cls = `hs-swarm-graph-edge${live ? ' hs-swarm-graph-edge-live' : ''}${edge.dashed ? ' hs-swarm-graph-edge-dashed' : ''}`
    const width = Math.min(6, 1 + (Number(edge.count) || 0) * 0.5)
    children.push(jsx('path', { d: edge.path, className: cls, style: { strokeWidth: width, opacity: edge.opacity }, markerEnd: 'url(#hs-swarm-arrow)', children: jsx('title', { children: `${edge.from} → @${edge.to} ×${edge.count}` }, 't') }, `gedge-${edge.id}`))
    if (edge.label && edge.label.visible) {
      children.push(jsx('text', { x: edge.label.x, y: edge.label.y, 'text-anchor': 'middle', className: 'hs-swarm-graph-count', children: String(edge.count) }, `gcount-${edge.id}`))
    }
  }
  if (model.broadcast) {
    children.push(jsx('ellipse', { cx: center.x, cy: center.y - 4, rx: geo ? geo.haloRx : 92, ry: geo ? geo.haloRy : 92, className: 'hs-swarm-broadcast-halo' }, 'gbroadcast-halo'))
    children.push(jsx('text', { x: center.x, y: 12, 'text-anchor': 'middle', className: 'hs-swarm-broadcast-label', children: `@all ×${model.broadcast.count}` }, 'gbroadcast-label'))
  }
  if (props.animationEnabled && !props.reducedMotion) {
    for (const pkt of model.packets) {
      const cls = `hs-swarm-flow-dot${pkt.kind === 'steer' ? ' hs-swarm-flow-dot-steer' : pkt.kind === 'wake' ? ' hs-swarm-flow-dot-wake' : ''}`
      children.push(jsx('circle', { cx: 0, cy: 0, r: 2.5, className: cls, style: { offsetPath: `path("${pkt.path}")`, animationDelay: `${pkt.delay}ms` } }, `gpkt-${pkt.id}`))
    }
  }
  for (const node of model.nodes) {
    const kind = node.kind
    let glyph
    if (kind === 'coordinator') glyph = jsx('circle', { cx: 0, cy: 0, r: 10, className: 'hs-swarm-graph-core' }, 'g')
    else if (kind === 'user') glyph = jsx('path', { d: 'M 0 -7 L 7 0 L 0 7 L -7 0 Z', className: 'hs-swarm-user-glyph' }, 'g')
    else if (kind === 'unborn' || kind === 'group') glyph = jsx('circle', { cx: 0, cy: 0, r: 8, className: 'hs-swarm-graph-node-unborn' }, 'g')
    else glyph = jsx('circle', { cx: 0, cy: 0, r: 8, className: `hs-swarm-graph-node hs-gstate-${node.state || 'unknown'}` }, 'g')
    const title = kind === 'unborn' ? `@${node.name} — not spawned yet` : `${node.name}${node.state ? ` · ${node.state}` : ''}`
    // UXD-7: graph nodes are destinations — clicking filters the Board.
    const gnodeProps = { className: 'hs-swarm-graph-gnode', style: { transform: `translate(${node.x}px, ${node.y}px)` }, children: [
      glyph,
      jsx('text', { x: 0, y: 20, 'text-anchor': 'middle', className: 'hs-swarm-label', children: shortName(node.name, 11) }, 'l'),
      jsx('title', { children: title }, 't')
    ] }
    if (typeof props.onSelectNode === 'function') {
      gnodeProps.role = 'button'
      gnodeProps.tabIndex = 0
      gnodeProps.onClick = (e) => { if (e && e.stopPropagation) e.stopPropagation(); props.onSelectNode(node.name) }
      gnodeProps.onKeyDown = (e) => { if (e && (e.key === 'Enter' || e.key === ' ')) { if (typeof e.preventDefault === 'function') e.preventDefault(); props.onSelectNode(node.name) } }
    }
    children.push(jsxs('g', gnodeProps, `gnode-${node.name}`))
  }
  const svgProps = { viewBox: geo ? geo.viewBox : `0 0 ${STAGE_W} ${STAGE_H}`, className: 'hs-swarm-graph-svg', role: 'img', 'aria-label': 'Swarm mention graph', children }
  if (geo) svgProps.style = { height: `${geo.height}px` }
  return jsxs('svg', svgProps, 'hs-swarm-graph-svg')
}

function transportButton(key, glyph, ascii, title, onClick, disabled) {
  return jsx('button', {
    className: 'hs-swarm-btn',
    title,
    disabled: Boolean(disabled),
    onClick,
    children: jsx('span', { className: 'hs-glyph', 'data-ascii': ascii, children: glyph }, 'g')
  }, key)
}

export function GraphTab(props) {
  const [previewExpanded, setPreviewExpanded] = useState({})
  // PANE-14: measure the graph container and re-lay out on resize. The effect
  // tears the controller down on unmount (tab change) — same lifecycle as the
  // pane-level graph clock. Width-only geometry avoids a height feedback loop.
  const [graphSize, setGraphSize] = useState({ width: 0, height: 0 })
  useEffect(() => {
    if (typeof document === 'undefined') return undefined
    const el = document.querySelector('.hs-swarm-graph-stage')
    if (!el) return undefined
    const controller = createResizeController({
      onResize: (next) => setGraphSize((prev) => (prev.width === next.width && prev.height === next.height ? prev : next))
    })
    controller.attach(el)
    return () => controller.dispose()
  }, [])
  const graphGeo = stageGeometry(graphSize.width, undefined, { maxHeight: GRAPH_MAX_H })
  const extra = { mention_targets: props.mentionTargets, reserved_names: props.reservedNames }
  const view = deriveGraphView(props.posts, props.roster, props.mentions, props.replay, extra, { geometry: graphGeo })
  const ctx = buildTargetContext({ roster: props.roster, posts: props.posts, mentions: props.mentions, ...extra })
  const model = buildGraphRenderModel(view, {
    ctx,
    hideInactive: props.hideInactive,
    expandAll: props.expandAll,
    flows: props.flows,
    animationEnabled: props.animationEnabled,
    playing: view.mode === 'replay' && Boolean(props.replay.playing),
    posts: props.posts,
    roster: props.roster,
    now: props.now,
    recencyAt: props.recencyAt
  })
  const total = view.total
  const setReplay = props.onReplay
  const status = view.mode === 'live'
    ? `Live · ${model.renderedCount} edges`
    : `Replay · post ${view.applied}/${total} · ${model.renderedCount} edges`
  const meta = replayMeta(props.posts)
  const currentSeq = view.currentPost ? Number(view.currentPost.seq) : null
  const legend = jsxs('div', { className: 'hs-swarm-legend', children: [
    jsx('span', { children: [jsx('span', { className: 'hs-legend-swatch', style: { background: '#38bdf8' } }, 's'), 'active'] }, 'l-active'),
    jsx('span', { children: [jsx('span', { className: 'hs-legend-swatch', style: { background: '#f59e0b' } }, 's'), 'waiting'] }, 'l-waiting'),
    jsx('span', { children: [jsx('span', { className: 'hs-legend-swatch', style: { background: '#94a3b8' } }, 's'), 'stopped'] }, 'l-stopped'),
    jsx('span', { children: [jsx('span', { className: 'hs-legend-swatch', style: { background: '#ef4444' } }, 's'), 'killed'] }, 'l-killed'),
    jsx('span', { children: 'width = mentions' }, 'l-width'),
    jsx('span', { children: 'dashed = broadcast/unborn' }, 'l-dashed')
  ] }, 'legend')
  return jsxs('div', { className: 'hs-swarm-graph flex flex-col gap-2', children: [
    jsxs('div', { className: 'hs-swarm-fixed flex gap-1 items-center flex-wrap', children: [
      transportButton('replay-start', TRANSPORT_GLYPHS.start, TRANSPORT_ASCII.start, 'Restart (|<)', () => setReplay((r) => ({ ...r, mode: 'replay', cursor: 0, playing: false }))),
      transportButton('replay-back', TRANSPORT_GLYPHS.back, TRANSPORT_ASCII.back, 'Step back (<)', () => setReplay((r) => ({ ...r, mode: 'replay', cursor: stepReplayCursor(r.mode === 'live' ? total : r.cursor, -1, total), playing: false }))),
      transportButton('replay-play', props.replay.playing ? TRANSPORT_GLYPHS.pause : TRANSPORT_GLYPHS.play, props.replay.playing ? TRANSPORT_ASCII.pause : TRANSPORT_ASCII.play, props.reducedMotion ? 'auto-play disabled under reduced motion' : (props.replay.playing ? 'Pause (||)' : 'Play (>)'), () => setReplay((r) => ({ ...r, mode: 'replay', playing: !r.playing })), props.reducedMotion),
      transportButton('replay-forward', TRANSPORT_GLYPHS.forward, TRANSPORT_ASCII.forward, 'Step forward (>>)', () => setReplay((r) => ({ ...r, mode: 'replay', cursor: stepReplayCursor(r.mode === 'live' ? total : r.cursor, 1, total), playing: false }))),
      transportButton('replay-end', TRANSPORT_GLYPHS.end, TRANSPORT_ASCII.end, 'Jump to end (>|)', () => setReplay((r) => ({ ...r, mode: 'replay', cursor: total, playing: false }))),
      jsx('button', { className: `hs-swarm-btn${view.mode === 'live' ? ' hs-swarm-btn-on' : ''}`, onClick: () => setReplay((r) => ({ ...r, mode: 'live', playing: false })), children: 'Live' }, 'replay-live'),
      jsxs('select', { className: 'hs-swarm-select', value: String(props.replay.speed || 1), title: 'replay speed', onChange: (e) => setReplay((r) => ({ ...r, speed: Number(e.target.value) || 1 })), children: REPLAY_SPEEDS.map((s) => jsx('option', { value: String(s), children: `${s}×` }, `speed-${s}`)) }, 'replay-speed'),
      jsx('button', { className: 'hs-swarm-btn', title: 'pacing: fixed step vs real-time timestamps', onClick: () => setReplay((r) => ({ ...r, pacing: r.pacing === 'realtime' ? 'fixed' : 'realtime' })), children: props.replay.pacing === 'realtime' ? 'Pacing: real' : 'Pacing: fixed' }, 'replay-pacing')
    ] }, 'graph-transport'),
    jsx('input', { type: 'range', className: 'hs-swarm-scrubber hs-swarm-fixed', min: 0, max: total, step: 1, value: view.mode === 'live' ? total : view.cursor, title: 'timeline scrubber', onChange: (e) => setReplay((r) => ({ ...r, mode: 'replay', cursor: clampReplayCursor(Number(e.target.value), total), playing: false })) }, 'replay-scrubber'),
    jsx('div', { className: 'hs-swarm-replay-status hs-swarm-fixed', children: status }, 'graph-status'),
    jsx('div', { className: 'hs-swarm-replay-meta hs-swarm-fixed', children: meta.label }, 'graph-meta'),
    jsxs('div', { className: 'hs-swarm-fixed flex gap-1 items-center flex-wrap', children: [
      legend,
      jsx('button', { className: `hs-swarm-btn${props.hideInactive ? ' hs-swarm-btn-on' : ''}`, onClick: props.onToggleHideInactive, children: 'Hide inactive' }, 'toggle-hide-inactive'),
      jsx('button', { className: `hs-swarm-btn${props.expandAll ? ' hs-swarm-btn-on' : ''}`, onClick: props.onToggleExpandAll, children: 'Expand @all' }, 'toggle-expand-all')
    ] }, 'graph-toggles'),
    jsx('div', { className: 'hs-swarm-graph-stage', children: jsx(GraphSVG, { model, playing: view.mode === 'replay' && Boolean(props.replay.playing), reducedMotion: props.reducedMotion, animationEnabled: props.animationEnabled, geometry: graphGeo, onSelectNode: props.onSelectNode }, 'graph-svg') }, 'graph-stage'),
    view.currentPost ? jsxs('div', { className: 'hs-swarm-replay-post', children: [
      jsx('div', { className: 'hs-swarm-post-meta', children: `@${view.currentPost.author} · #${currentSeq}` }, 'replay-meta'),
      jsx(PostBody, { text: view.currentPost.text, expanded: Boolean(previewExpanded[currentSeq]), onToggle: () => setPreviewExpanded((prev) => ({ ...prev, [currentSeq]: !prev[currentSeq] })), onMention: props.onFilterMember, onRef: props.onFilterRef }, 'replay-body')
    ] }, 'replay-post') : null
  ] }, 'graph-tab')
}

function SwarmPane() {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [animation, setAnimation] = useState(null)
  const [tab, setTab] = useState('board')
  const [boardSearch, setBoardSearch] = useState('')
  const [memberFilter, setMemberFilter] = useState('')
  const [follow, setFollow] = useState(true)
  const [lastViewedSeq, setLastViewedSeq] = useState(0)
  const [memberSearch, setMemberSearch] = useState('')
  const [replay, setReplay] = useState({ mode: 'live', cursor: 0, playing: false, speed: 1, pacing: 'fixed' })
  const [loading, setLoading] = useState(true)
  const [expandedPosts, setExpandedPosts] = useState({})
  const [hideInactive, setHideInactive] = useState(false)
  const [expandAll, setExpandAll] = useState(false)
  const [activityExpanded, setActivityExpanded] = useState(false)
  const [glyphsOk, setGlyphsOk] = useState(true)
  const [dataRef] = useState({ current: null })
  const [feedScroll] = useState({ nearBottom: true })
  // PANE-4.3: clock (ms) of the last new post / first load; gates the live recency
  // accent so it time-decays after FLOW_TTL_MS when nothing new arrives.
  const [activityClock] = useState({ lastAt: 0, lastSeq: 0 })
  // PANE-4.3: the animator only emits on flow-count change, so a quiet live graph
  // would never re-render to show the recency decay. This lightweight clock advances
  // `now` (and re-renders) while the live graph is active; cleared on idle/stop/reduced.
  const [graphNow, setGraphNow] = useState(0)
  // UXD-5: selected swarm id; UXD-1: durable activity rows + accumulation buffer;
  // UXD-7: post-ref filter (clickable #seq chips).
  const [swarmChoice, setSwarmChoice] = useState('')
  const [swarmRef] = useState({ current: '' })
  const [loaderRef] = useState({ current: null })
  const [activityRows, setActivityRows] = useState([])
  const [activityMeta] = useState({ swarmId: null, byId: new Map() })
  const [postRef, setPostRef] = useState(0)

  const paneWin = typeof window !== 'undefined' ? window : null
  const posts = data && Array.isArray(data.posts) ? data.posts : []
  const roster = data && Array.isArray(data.roster) ? data.roster : []
  const newest = newestSeq(posts)
  const reducedMotion = animation ? Boolean(animation.reducedMotion) : prefersReducedMotion(paneWin)
  const graphTotal = sortPostsAscending(posts).length
  const swarmActive = Boolean(data && data.swarm && data.swarm.status === 'running')

  useEffect(() => {
    let alive = true
    const win = typeof window !== 'undefined' ? window : null
    const animator = createSwarmAnimator({
      reducedMotion: prefersReducedMotion(win),
      intervalMs: ANIMATION_TICK_MS,
      onUpdate: (next) => { if (alive) setAnimation(next) }
    })
    const stopMotionWatch = watchReducedMotion(win, (flag) => {
      if (!alive) return
      const next = animator.setReducedMotion(flag)
      setAnimation(next)
    })
    const load = async () => {
      if (!restClient) { if (alive) setLoading(false); return }
      try {
        const prev = dataRef.current
        const since = prev && prev.swarm ? newestSeq(prev.posts) : 0
        const params = [`limit=${BOARD_WINDOW_LIMIT}`]
        if (since > 0) params.push(`since=${since}`)
        if (swarmRef.current) params.push(`swarm=${encodeURIComponent(swarmRef.current)}`)
        const path = `/board?${params.join('&')}`
        const answer = await restClient(path)
        if (!alive) return
        // UXD-5: on first paint with no explicit choice, default to the newest
        // RUNNING swarm when one exists (else the newest swarm). Re-fetch once
        // with ?swarm=<id> when the backend's default pick differs.
        if (!swarmRef.current && answer && Array.isArray(answer.swarms) && answer.swarms.length) {
          const preferred = pickDefaultSwarm(answer.swarms)
          if (preferred && answer.swarm && String(preferred.id) !== String(answer.swarm.id)) {
            swarmRef.current = String(preferred.id)
            dataRef.current = null
            return load()
          }
          if (answer.swarm && answer.swarm.id) swarmRef.current = String(answer.swarm.id)
        }
        const sameSwarm = prev && prev.swarm && answer && answer.swarm && String(prev.swarm.id) === String(answer.swarm.id)
        const merged = sameSwarm && since > 0
          ? { ...answer, posts: mergeBoardPosts(prev.posts, answer.posts, BOARD_WINDOW_LIMIT) }
          : answer
        dataRef.current = merged
        // UXD-1: accumulate raw board events (monotonic id) into a durable
        // buffer; text rows are independent of the animation TTL / animator.
        if (merged && merged.swarm && merged.swarm.id) {
          const sid = String(merged.swarm.id)
          if (swarmRef.current !== sid) swarmRef.current = sid
          setSwarmChoice(sid)
        }
        if (merged && Array.isArray(merged.events)) {
          const sid = merged && merged.swarm && merged.swarm.id ? String(merged.swarm.id) : ''
          if (activityMeta.swarmId !== sid) {
            activityMeta.swarmId = sid
            activityMeta.byId.clear()
          }
          for (const ev of merged.events) {
            if (ev && ev.id !== undefined && ev.id !== null) activityMeta.byId.set(Number(ev.id) || 0, ev)
          }
          if (activityMeta.byId.size > ACTIVITY_BUFFER_CAP) {
            const ids = Array.from(activityMeta.byId.keys()).sort((a, b) => a - b)
            while (ids.length > ACTIVITY_BUFFER_CAP) activityMeta.byId.delete(ids.shift())
          }
          setActivityRows(buildDurableActivity(Array.from(activityMeta.byId.values()), ACTIVITY_BUFFER_CAP))
        }
        const mergedSeq = newestSeq(merged.posts)
        if (activityClock.lastAt === 0 || mergedSeq > activityClock.lastSeq) {
          activityClock.lastAt = Date.now()
          activityClock.lastSeq = mergedSeq
        }
        const next = animator.update(merged)
        setData(merged)
        setAnimation(next)
        setError('')
        setLoading(false)
      } catch (err) {
        if (alive) {
          setError(String((err && err.message) || err))
          setLoading(false)
        }
      }
    }
    loaderRef.current = load
    load()
    const timer = win && typeof win.setInterval === 'function' ? win.setInterval(load, POLL_MS) : null
    return () => {
      alive = false
      loaderRef.current = null
      if (timer !== null && win && typeof win.clearInterval === 'function') win.clearInterval(timer)
      stopMotionWatch()
      animator.dispose()
    }
  }, [])

  useEffect(() => {
    if (follow && newest > 0) setLastViewedSeq(newest)
  }, [follow, newest])

  useEffect(() => {
    setGlyphsOk(detectGlyphSupport(paneWin))
  }, [])

  // PANE-4.3: advance the live-graph clock so the recency accent time-decays even
  // when no new posts arrive (the animator stays quiet then). Only runs while the
  // live graph is active and motion is allowed; torn down on tab change/stop/reduced.
  useEffect(() => {
    if (tab !== 'graph' || !swarmActive || reducedMotion || replay.mode !== 'live') return undefined
    const win = typeof window !== 'undefined' ? window : null
    if (!win || typeof win.setInterval !== 'function') return undefined
    setGraphNow(Date.now())
    const id = win.setInterval(() => setGraphNow(Date.now()), 300)
    return () => { if (win && typeof win.clearInterval === 'function') win.clearInterval(id) }
  }, [tab, swarmActive, reducedMotion, replay.mode])

  useEffect(() => {
    if (tab !== 'graph') return undefined
    if (replay.mode !== 'replay' || !replay.playing) return undefined
    // UXD-3: replay playback is gated ONLY by prefers-reduced-motion (a stopped
    // swarm is replayable). The animator's idle rule is independent and stays.
    if (reducedMotion) return undefined
    if (replay.cursor >= graphTotal) return undefined
    const win = typeof window !== 'undefined' ? window : null
    if (!win || typeof win.setTimeout !== 'function') return undefined
    const delay = replayDelayMs(posts, replay.cursor, replay.speed, replay.pacing)
    const id = win.setTimeout(() => {
      setReplay((r) => {
        const next = stepReplayCursor(r.cursor, 1, graphTotal)
        return { ...r, cursor: next, playing: next < graphTotal }
      })
    }, delay)
    return () => { if (win && typeof win.clearTimeout === 'function') win.clearTimeout(id) }
  }, [tab, replay.mode, replay.playing, replay.cursor, replay.speed, replay.pacing, graphTotal, reducedMotion, newest])

  if (loading && !data) {
    return jsxs('div', { className: 'flex h-full flex-col gap-2 overflow-auto p-3 text-sm', children: [
      jsx('style', { children: SWARM_TABS_CSS }, 'tabs-css'),
      jsxs('div', { className: 'hs-swarm-loading', children: [
        jsx('div', { children: 'Loading swarm…' }, 'loading-text'),
        jsx('div', { className: 'hs-swarm-loading-bar' }, 'bar-1'),
        jsx('div', { className: 'hs-swarm-loading-bar' }, 'bar-2'),
        jsx('div', { className: 'hs-swarm-loading-bar' }, 'bar-3')
      ] }, 'loading')
    ] }, 'pane-root')
  }
  if (error && !data) {
    return jsx('div', { className: 'p-3 text-sm text-(--ui-text-tertiary)', children: `Swarm board unavailable: ${error}` })
  }
  if (!data || !data.available || !data.swarm) {
    return jsx('div', { className: 'p-3 text-sm text-(--ui-text-tertiary)', children: 'No swarm in this profile yet. Start one with /swarm <task> in a chat.' })
  }

  const anim = animation || deriveAnimationState(null, data, { reducedMotion: false })
  const pendingByTarget = {}
  for (const item of (Array.isArray(data.pending) ? data.pending : [])) {
    if (item && item.target) {
      const key = stripAt(item.target)
      pendingByTarget[key] = (pendingByTarget[key] || 0) + 1
    }
  }
  const boardView = deriveBoardView(posts, { search: boardSearch, member: memberFilter, follow, lastViewedSeq, postSeq: postRef })
  const membersView = deriveMembersView(roster, posts, { search: memberSearch, swarmStatus: data.swarm && data.swarm.status })
  // UXD-1: durable text rows from board.events when the backend provides them;
  // otherwise fall back to the transient cue feed (old backend parity).
  const activity = Array.isArray(data.events) ? activityRows : buildActivityFeed(anim)
  const visibleActivity = activityExpanded ? activity : activity.slice(0, ACTIVITY_CAP)
  const toggleExpand = (seq) => setExpandedPosts((prev) => ({ ...prev, [seq]: !prev[seq] }))
  const liveCount = (anim.nodes || []).filter((node) => node.state === 'active').length
  const waitingCount = (anim.nodes || []).filter((node) => node.state === 'waiting').length
  const motionLabel = anim.reducedMotion ? 'reduced motion' : (anim.animationEnabled ? 'live' : 'idle')

  // UXD-5: swarm picker selection — reset per-swarm view state and refetch.
  const selectSwarm = (id) => {
    const next = String(id || '')
    if (!next) return
    if (data && data.swarm && String(data.swarm.id) === next) return
    swarmRef.current = next
    dataRef.current = null
    activityMeta.swarmId = null
    activityMeta.byId.clear()
    setActivityRows([])
    setSwarmChoice(next)
    setLastViewedSeq(0)
    setPostRef(0)
    setMemberFilter('')
    setReplay((r) => ({ ...r, mode: 'live', cursor: 0, playing: false }))
    setError('')
    if (loaderRef.current) loaderRef.current()
  }

  // UXD-7 / P12: clickable cross-links.
  // Member row -> host.openSession(child_session_id || swarm.session_id, {intent:'tab'})
  const openSessionFor = (row) => {
    const fallback = data && data.swarm && data.swarm.session_id ? String(data.swarm.session_id) : ''
    const id = row && row.child_session_id ? String(row.child_session_id) : fallback
    if (!id) return
    try {
      if (host && typeof host.openSession === 'function') host.openSession(id, { intent: 'tab' })
    } catch (err) { /* bare host stubs / missing desktop surface: ignore */ }
  }
  // Mention chip / graph node -> Board member filter + clearable chip
  const openBoardMember = (name) => {
    const m = stripAt(name)
    if (!m) return
    setMemberFilter(m)
    setPostRef(0)
    setTab('board')
  }
  // #seq chip -> Board post filter + clearable chip
  const openBoardRef = (seq) => {
    const n = Number(seq) || 0
    if (!n) return
    setPostRef(n)
    setMemberFilter('')
    setTab('board')
  }
  const clearBoardFilters = () => {
    setMemberFilter('')
    setPostRef(0)
  }

  let tabContent
  if (tab === 'members') {
    tabContent = jsx(MembersTab, { view: membersView, search: memberSearch, onSearch: setMemberSearch, events: data.events, onOpen: openSessionFor }, 'members')
  } else if (tab === 'graph') {
    tabContent = jsx(GraphTab, {
      posts,
      roster,
      mentions: data.mentions,
      replay,
      onReplay: setReplay,
      reducedMotion,
      flows: anim.flows,
      animationEnabled: anim.animationEnabled,
      swarmActive,
      hideInactive,
      onToggleHideInactive: () => setHideInactive((v) => !v),
      expandAll,
      onToggleExpandAll: () => setExpandAll((v) => !v),
      mentionTargets: data.mention_targets,
      reservedNames: data.reserved_names,
      now: graphNow || Date.now(),
      recencyAt: activityClock.lastAt,
      onSelectNode: openBoardMember,
      onFilterMember: openBoardMember,
      onFilterRef: openBoardRef
    }, 'graph')
  } else {
    tabContent = jsx(BoardTab, {
      view: boardView,
      follow,
      onToggleFollow: () => setFollow((v) => !v),
      search: boardSearch,
      onSearch: setBoardSearch,
      member: memberFilter,
      onMember: (value) => { setMemberFilter(value); if (value) setPostRef(0) },
      postSeq: postRef,
      onFilterMember: openBoardMember,
      onFilterRef: openBoardRef,
      onClearFilters: clearBoardFilters,
      onMarkRead: (seq) => setLastViewedSeq((v) => Math.max(v, Number(seq) || 0)),
      expandedPosts,
      onToggleExpand: toggleExpand,
      feedScroll
    }, 'board')
  }

  const swarmList = swarmOptionList(data.swarms, data.swarm)
  const headerTask = String((data.swarm && data.swarm.task) || '')
  const headerStatus = String((data.swarm && data.swarm.status) || 'unknown')
  const headerSwarmId = String(data.swarm.id)

  const activityItems = visibleActivity.map((item) => jsxs('div', { className: `hs-swarm-activity-item ${item.kindClass}`, children: [
    jsx('span', { className: 'hs-swarm-activity-time', children: formatClock(item.time) }, 'time'),
    jsx('span', { children: item.text }, 'text')
  ] }, item.id))

  return jsxs('div', { className: `flex h-full flex-col gap-2 overflow-auto p-3 text-sm${glyphsOk ? '' : ' hs-glyphs-missing'}`, children: [
    jsx('style', { children: SWARM_TABS_CSS }, 'hs-swarm-tabs-css'),
    jsxs('div', { className: 'hs-swarm-fixed', children: [
      jsxs('div', { className: 'flex items-center gap-1', children: [
        jsx('select', {
          className: 'hs-swarm-select hs-swarm-swarm-picker',
          title: 'Switch swarm',
          'aria-label': 'Swarm',
          value: swarmChoice || headerSwarmId,
          onChange: (e) => selectSwarm(e.target.value),
          children: swarmList.map((s) => jsx('option', { value: String(s.id), title: String(s.task || ''), children: swarmPickerLabel(s) }, `swarm-${s.id}`))
        }, 'swarm-picker'),
        jsx('span', { className: `hs-chip hs-swarm-status-chip hs-swarm-status-${headerStatus}`, children: headerStatus }, 'swarm-status')
      ] }, 'header-row'),
      jsx('div', { className: 'hs-swarm-task', title: headerTask, children: headerTask || '(no task)' }, 'task')
    ] }, 'header'),
    jsxs('div', { className: 'hs-swarm-fixed flex items-center justify-between text-(--ui-text-tertiary)', children: [
      jsx('span', { children: `${liveCount} active · ${waitingCount} waiting · ${anim.status || 'idle'}` }, 'summary'),
      jsx('span', { children: motionLabel }, 'motion')
    ] }, 'substatus'),
    jsx(SwarmStage, { data, anim, pending: pendingByTarget, onSelectMember: openBoardMember }, 'stage'),
    jsxs('div', { className: 'hs-swarm-activity hs-swarm-fixed', children: [
      ...activityItems,
      activity.length > ACTIVITY_CAP ? jsx('button', { className: 'hs-clamp-toggle', onClick: () => setActivityExpanded((v) => !v), children: activityExpanded ? '▴ show less' : `+${activity.length - ACTIVITY_CAP} more` }, 'activity-more') : null,
      activityItems.length ? null : jsx('div', { className: 'hs-transition-text-note', children: anim.animationEnabled ? 'listening for posts and mentions…' : 'animation idle' }, 'activity-empty')
    ] }, 'activity'),
    jsx(TabBar, { tab, onSelect: setTab, counts: { board: posts.length, members: roster.length + 1, graph: Array.isArray(data.mentions) ? data.mentions.length : 0 } }, 'tabbar'),
    jsx('div', { className: 'hs-swarm-tabbody', children: tabContent }, 'tabbody'),
    jsx('div', { className: 'hs-swarm-fixed text-(--ui-text-tertiary)', children: `${posts.length} posts in window · ${Number(data.pending_deliveries) || 0} queued deliveries` }, 'footer')
  ] }, 'pane-root')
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
