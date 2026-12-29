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

// ---------------------------------------------------------------------------
// v0.3.0 — Antigravity-style Board / Members / Graph tabs.
//
// Everything below is PURE logic derived only from the read-only
// GET /api/plugins/hermes-swarm/board response (posts / roster / mentions).
// No backend change, no new writes, no Hermes core import. The animated swarm
// stage above is untouched; these helpers power the three switchable tabs.
// ---------------------------------------------------------------------------

export const PANE_TABS = ['board', 'members', 'graph']
// The board API caps `limit` at 200; the pane loads the latest window once and
// derives Board / Members / Graph (incl. replay) from it. Disclosed in README.
export const BOARD_WINDOW_LIMIT = 200
export const REPLAY_STEP_MS = 700

export function normalizeTab(tab) {
  return PANE_TABS.indexOf(tab) >= 0 ? tab : 'board'
}

export function switchTab(current, target) {
  return normalizeTab(target)
}

export function cycleTab(current, delta) {
  const n = PANE_TABS.length
  const idx = PANE_TABS.indexOf(normalizeTab(current))
  const step = Number(delta) || 0
  return PANE_TABS[((idx + step) % n + n) % n]
}

function seqOf(post) {
  return Number(post && post.seq) || 0
}

function stripAt(name) {
  return String(name || '').replace(/^@/, '').trim()
}

function mentionNames(post) {
  const raw = Array.isArray(post && post.mentions) ? post.mentions : []
  return raw.map((m) => stripAt(m)).filter(Boolean)
}

export function sortPostsAscending(posts) {
  return (Array.isArray(posts) ? posts : [])
    .filter((post) => post && typeof post.seq !== 'undefined')
    .slice()
    .sort((a, b) => seqOf(a) - seqOf(b))
}

export function newestSeq(posts) {
  return sortPostsAscending(posts).reduce((max, post) => Math.max(max, seqOf(post)), 0)
}

export function postMatchesSearch(post, query) {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return true
  const text = String((post && post.text) || '').toLowerCase()
  const author = String((post && post.author) || '').toLowerCase()
  if (text.includes(q) || author.includes(q)) return true
  return mentionNames(post).some((m) => m.toLowerCase().includes(q))
}

export function postMatchesMember(post, member) {
  const m = stripAt(member)
  if (!m) return true
  if (String((post && post.author) || '') === m) return true
  return mentionNames(post).includes(m)
}

export function filterBoardPosts(posts, options) {
  const opts = options || {}
  return sortPostsAscending(posts).filter(
    (post) => postMatchesSearch(post, opts.search) && postMatchesMember(post, opts.member)
  )
}

// Index of the first post newer than lastViewedSeq (the "New" divider goes
// before it). Returns -1 when nothing is unread.
export function unreadDividerIndex(posts, lastViewedSeq) {
  const asc = sortPostsAscending(posts)
  const viewed = Number(lastViewedSeq) || 0
  for (let i = 0; i < asc.length; i += 1) {
    if (seqOf(asc[i]) > viewed) return i
  }
  return -1
}

export function deriveBoardView(posts, options) {
  const opts = options || {}
  const filtered = filterBoardPosts(posts, opts)
  const follow = Boolean(opts.follow)
  const newest = filtered.length ? seqOf(filtered[filtered.length - 1]) : 0
  const selectedSeq = follow && filtered.length
    ? newest
    : (opts.selectedSeq != null ? opts.selectedSeq : null)
  const dividerIndex = unreadDividerIndex(filtered, opts.lastViewedSeq)
  return {
    posts: filtered,
    follow,
    selectedSeq,
    newestSeq: newest,
    dividerIndex,
    hasUnread: dividerIndex >= 0
  }
}

export function memberGroup(state) {
  if (state === 'active') return 'active'
  if (state === 'waiting') return 'standingBy'
  if (state === 'stopped' || state === 'killed') return 'retired'
  return 'standingBy'
}

export function latestPostBy(posts, name) {
  const target = String(name || '')
  let latest = null
  for (const post of sortPostsAscending(posts)) {
    if (String(post.author || '') === target) latest = post
  }
  return latest
}

export function snippet(text, maxLength) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim()
  const limit = Number(maxLength) > 0 ? Number(maxLength) : 80
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat
}

export function memberRow(member, posts) {
  const latest = latestPostBy(posts, member.name)
  return {
    name: String(member.name || ''),
    role: String(member.role || 'worker'),
    state: String(member.state || 'unknown'),
    grp: member.grp || '',
    model: member.model_pin ? String(member.model_pin) : 'inherited',
    model_pin: member.model_pin || '',
    worktree_mode: member.worktree_mode || '',
    branch: member.branch || '',
    latestSeq: latest ? seqOf(latest) : null,
    lastSnippet: latest ? snippet(latest.text, 80) : ''
  }
}

export function deriveMembersView(roster, posts, options) {
  const opts = options || {}
  const search = String(opts.search || '').trim().toLowerCase()
  const members = (Array.isArray(roster) ? roster : []).filter((m) => m && m.name)
  let coordinator = null
  const workers = []
  for (const member of members) {
    if (String(member.name) === 'coordinator' || String(member.role) === 'coordinator') {
      coordinator = memberRow(member, posts)
    } else {
      workers.push(member)
    }
  }
  if (!coordinator) {
    // The coordinator is the parent conversation, not a member row; synthesize
    // its row from the board so it still leads the Members list.
    const latest = latestPostBy(posts, 'coordinator')
    coordinator = {
      name: 'coordinator',
      role: 'coordinator',
      state: 'coordinator',
      grp: '',
      model: 'inherited',
      model_pin: '',
      worktree_mode: '',
      branch: '',
      latestSeq: latest ? seqOf(latest) : null,
      lastSnippet: latest ? snippet(latest.text, 80) : '',
      synthesized: true
    }
  }
  const matches = (row) => !search
    || row.name.toLowerCase().includes(search)
    || row.role.toLowerCase().includes(search)
  const groups = { active: [], standingBy: [], retired: [] }
  for (const member of workers) {
    const row = memberRow(member, posts)
    if (!matches(row)) continue
    groups[memberGroup(row.state)].push(row)
  }
  return {
    coordinator: matches(coordinator) ? coordinator : null,
    groups,
    search
  }
}

export function graphNodeNames(roster, posts, mentions) {
  const names = []
  const seen = new Set()
  const add = (raw) => {
    const name = stripAt(raw)
    if (name && !seen.has(name)) {
      seen.add(name)
      names.push(name)
    }
  }
  add('coordinator')
  for (const member of (Array.isArray(roster) ? roster : [])) {
    if (member && member.name) add(member.name)
  }
  for (const post of sortPostsAscending(posts)) add(post.author)
  for (const item of (Array.isArray(mentions) ? mentions : [])) {
    const edge = parseMentionEdge(item && item.edge)
    if (edge) {
      add(edge.from)
      add(edge.to)
    }
  }
  return names
}

// Accumulate directed mention edges from a run of posts (replay).
export function edgesFromPosts(posts) {
  const counts = {}
  for (const post of sortPostsAscending(posts)) {
    const from = String(post.author || 'coordinator')
    for (const to of mentionNames(post)) {
      const key = `${from}->${to}`
      counts[key] = (counts[key] || 0) + 1
    }
  }
  return Object.keys(counts).sort().map((key) => {
    const parts = key.split('->')
    return { id: key, from: parts[0], to: parts[1], count: counts[key] }
  })
}

// Full-board accumulated edges from the API mention summary (Live mode).
export function edgesFromMentions(mentions) {
  const out = []
  for (const item of (Array.isArray(mentions) ? mentions : [])) {
    const edge = parseMentionEdge(item && item.edge)
    if (!edge) continue
    out.push({
      id: `${edge.from}->${edge.to}`,
      from: edge.from,
      to: edge.to,
      count: Number(item.count) || 1
    })
  }
  return out
}

export function clampReplayCursor(cursor, total) {
  const t = Math.max(0, Number(total) || 0)
  const c = Math.round(Number(cursor) || 0)
  return Math.max(0, Math.min(t, c))
}

export function stepReplayCursor(cursor, delta, total) {
  return clampReplayCursor((Number(cursor) || 0) + (Number(delta) || 0), total)
}

export function deriveGraphView(posts, roster, mentions, replay) {
  const asc = sortPostsAscending(posts)
  const total = asc.length
  const r = replay || {}
  const mode = r.mode === 'replay' ? 'replay' : 'live'
  const cursor = clampReplayCursor(r.cursor, total)
  const names = graphNodeNames(roster, posts, mentions)
  const nodes = layoutSwarmNodes(names.map((name) => ({ name })), { width: 240, height: 200 })
  const edges = mode === 'live'
    ? edgesFromMentions(mentions)
    : edgesFromPosts(asc.slice(0, cursor))
  return {
    mode,
    cursor,
    total,
    applied: mode === 'live' ? total : cursor,
    atStart: cursor <= 0,
    atEnd: cursor >= total,
    nodes,
    edges,
    currentPost: mode === 'replay' && cursor > 0 ? asc[cursor - 1] : null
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

const SWARM_TABS_CSS = `
.hs-swarm-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--ui-stroke-secondary, rgba(148,163,184,0.25)); padding-bottom: 4px; }
.hs-swarm-tab { flex: 1; padding: 4px 6px; font-size: 12px; border-radius: 6px; border: 1px solid transparent; background: transparent; color: var(--ui-text-tertiary, #94a3b8); cursor: pointer; }
.hs-swarm-tab-active { color: var(--ui-text-primary, #e2e8f0); border-color: var(--ui-stroke-secondary, rgba(148,163,184,0.35)); background: color-mix(in srgb, var(--ui-accent, #38bdf8) 12%, transparent); }
.hs-swarm-controls { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.hs-swarm-input, .hs-swarm-select { background: transparent; border: 1px solid var(--ui-stroke-secondary, rgba(148,163,184,0.35)); border-radius: 6px; color: var(--ui-text-primary, #e2e8f0); padding: 3px 6px; font-size: 12px; min-width: 0; }
.hs-swarm-input { flex: 1; }
.hs-swarm-btn { border: 1px solid var(--ui-stroke-secondary, rgba(148,163,184,0.35)); background: transparent; color: var(--ui-text-secondary, #cbd5e1); border-radius: 6px; padding: 3px 7px; font-size: 12px; cursor: pointer; }
.hs-swarm-btn-on { color: var(--ui-accent, #38bdf8); border-color: var(--ui-accent, #38bdf8); }
.hs-swarm-btn:disabled { opacity: 0.45; cursor: default; }
.hs-swarm-divider { display: flex; align-items: center; gap: 6px; color: var(--ui-accent, #38bdf8); font-size: 11px; margin: 4px 0; }
.hs-swarm-divider::before, .hs-swarm-divider::after { content: ''; flex: 1; height: 1px; background: color-mix(in srgb, var(--ui-accent, #38bdf8) 45%, transparent); }
.hs-swarm-post { border-bottom: 1px solid var(--ui-stroke-secondary, rgba(148,163,184,0.2)); padding: 4px 2px; cursor: pointer; }
.hs-swarm-post-selected { background: color-mix(in srgb, var(--ui-accent, #38bdf8) 10%, transparent); border-radius: 6px; }
.hs-swarm-post-meta { color: var(--ui-text-tertiary, #94a3b8); font-size: 11px; }
.hs-swarm-post-text { color: var(--ui-text-secondary, #cbd5e1); white-space: pre-wrap; word-break: break-word; }
.hs-swarm-group-header { color: var(--ui-text-tertiary, #94a3b8); font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; margin-top: 6px; }
.hs-swarm-member-row { padding: 3px 2px; border-bottom: 1px solid var(--ui-stroke-secondary, rgba(148,163,184,0.15)); }
.hs-swarm-member-head { color: var(--ui-text-secondary, #cbd5e1); font-size: 12px; }
.hs-swarm-member-name { color: var(--ui-text-primary, #e2e8f0); }
.hs-swarm-member-state, .hs-swarm-member-model, .hs-swarm-member-seq { color: var(--ui-text-tertiary, #94a3b8); }
.hs-swarm-member-snippet { color: var(--ui-text-tertiary, #94a3b8); font-size: 11px; }
.hs-swarm-graph-edge { stroke: var(--ui-accent, #38bdf8); fill: none; }
.hs-swarm-graph-edge-live { stroke-dasharray: 4 3; animation: hs-swarm-dash 0.7s linear infinite; }
.hs-swarm-arrow-head { fill: var(--ui-accent, #38bdf8); }
.hs-swarm-graph-node { fill: color-mix(in srgb, var(--ui-text-primary, #e2e8f0) 12%, transparent); stroke: var(--ui-text-tertiary, #94a3b8); stroke-width: 1.4; }
.hs-swarm-graph-count { fill: var(--ui-text-secondary, #cbd5e1); font-size: 7px; text-anchor: middle; }
.hs-swarm-replay-status { color: var(--ui-text-tertiary, #94a3b8); font-size: 11px; }
@media (prefers-reduced-motion: reduce) {
  .hs-swarm-graph-edge-live { animation: none !important; }
  .hs-swarm-tabs *, .hs-swarm-graph * { transition: none !important; }
}
`

function formatPostTime(createdAt) {
  const n = Number(createdAt)
  if (!Number.isFinite(n) || n <= 0) return ''
  const ms = n < 1e12 ? n * 1000 : n
  try {
    return new Date(ms).toISOString().slice(11, 19)
  } catch (err) {
    return ''
  }
}

function TabBar(props) {
  const tab = props.tab
  const onSelect = props.onSelect
  const labels = { board: 'Board', members: 'Members', graph: 'Graph' }
  return jsxs('div', {
    className: 'hs-swarm-tabs',
    role: 'tablist',
    children: PANE_TABS.map((t) => jsx('button', {
      role: 'tab',
      'aria-selected': t === tab,
      className: `hs-swarm-tab${t === tab ? ' hs-swarm-tab-active' : ''}`,
      onClick: () => onSelect(switchTab(tab, t)),
      children: labels[t]
    }, `tab-${t}`))
  }, 'hs-swarm-tabbar')
}

function BoardTab(props) {
  const view = deriveBoardView(props.posts, {
    search: props.search,
    member: props.member,
    follow: props.follow,
    lastViewedSeq: props.lastViewedSeq
  })
  const memberNames = []
  const seen = new Set(['coordinator'])
  memberNames.push('coordinator')
  for (const m of (Array.isArray(props.roster) ? props.roster : [])) {
    if (m && m.name && !seen.has(m.name)) {
      seen.add(m.name)
      memberNames.push(m.name)
    }
  }
  const rows = []
  view.posts.forEach((post, index) => {
    if (index === view.dividerIndex) {
      rows.push(jsx('div', { className: 'hs-swarm-divider', children: 'New' }, 'unread-divider'))
    }
    const seq = seqOf(post)
    const recipients = mentionNames(post).map((m) => `@${m}`).join(' ')
    const time = formatPostTime(post.created_at)
    const selected = view.selectedSeq != null && seq === view.selectedSeq
    rows.push(jsx('div', {
      className: `hs-swarm-post${selected ? ' hs-swarm-post-selected' : ''}`,
      onClick: () => props.onMarkRead(seq),
      children: jsxs('div', {
        children: [
          jsx('div', {
            className: 'hs-swarm-post-meta',
            children: `#${seq} ${post.author}`
              + (recipients ? ` → ${recipients}` : '')
              + (time ? ` · ${time}` : '')
          }),
          jsx('div', { className: 'hs-swarm-post-text', children: post.text })
        ]
      })
    }, `post-${seq}`))
  })
  return jsxs('div', {
    className: 'flex flex-col gap-2',
    children: [
      jsxs('div', {
        className: 'hs-swarm-controls',
        children: [
          jsx('input', {
            className: 'hs-swarm-input',
            type: 'text',
            value: props.search,
            placeholder: 'Search posts…',
            onChange: (e) => props.onSearch(e.target.value)
          }, 'board-search'),
          jsxs('select', {
            className: 'hs-swarm-select',
            value: props.member,
            onChange: (e) => props.onMember(e.target.value),
            children: [jsx('option', { value: '', children: 'All members' }, 'opt-all')]
              .concat(memberNames.map((name) => jsx('option', { value: name, children: `@${name}` }, `opt-${name}`)))
          }, 'board-member-filter'),
          jsx('button', {
            className: `hs-swarm-btn${props.follow ? ' hs-swarm-btn-on' : ''}`,
            onClick: () => props.onFollow(!props.follow),
            children: props.follow ? 'Follow: on' : 'Follow: off'
          }, 'board-follow')
        ]
      }),
      jsxs('div', {
        children: rows.length
          ? rows
          : [jsx('div', { key: 'empty', className: 'text-(--ui-text-tertiary)', children: 'no posts match' })]
      })
    ]
  }, 'board-tab')
}

function MemberRowView(props) {
  const row = props.row
  return jsxs('div', {
    className: `hs-swarm-member-row hs-swarm-state-${row.state}`,
    children: [
      jsxs('div', {
        className: 'hs-swarm-member-head',
        children: [
          jsx('span', { className: 'hs-swarm-member-name', children: `@${row.name}` }),
          jsx('span', { className: 'hs-swarm-member-state', children: ` [${row.state}]` }),
          jsx('span', { children: ` ${row.role}` }),
          jsx('span', { className: 'hs-swarm-member-model', children: ` · ${row.model}` }),
          row.latestSeq != null
            ? jsx('span', { className: 'hs-swarm-member-seq', children: ` · #${row.latestSeq}` })
            : null
        ]
      }),
      row.lastSnippet
        ? jsx('div', { className: 'hs-swarm-member-snippet', children: row.lastSnippet })
        : null
    ]
  }, `member-${row.name}`)
}

function MembersTab(props) {
  const view = deriveMembersView(props.roster, props.posts, { search: props.search })
  const groupDefs = [
    ['active', 'Active'],
    ['standingBy', 'Standing by'],
    ['retired', 'Retired']
  ]
  const sections = []
  if (view.coordinator) {
    sections.push(jsx(MemberRowView, { row: view.coordinator }, 'coordinator'))
  }
  for (const [key, label] of groupDefs) {
    const rows = view.groups[key]
    sections.push(jsx('div', {
      className: 'hs-swarm-group-header',
      children: `${label} (${rows.length})`
    }, `header-${key}`))
    if (rows.length) {
      for (const row of rows) sections.push(jsx(MemberRowView, { row }, `row-${row.name}`))
    } else {
      sections.push(jsx('div', {
        className: 'text-(--ui-text-tertiary)',
        children: 'none'
      }, `empty-${key}`))
    }
  }
  return jsxs('div', {
    className: 'flex flex-col gap-1',
    children: [
      jsx('div', {
        className: 'hs-swarm-controls',
        children: [jsx('input', {
          className: 'hs-swarm-input',
          type: 'text',
          value: props.search,
          placeholder: 'Search members…',
          onChange: (e) => props.onSearch(e.target.value)
        }, 'member-search')]
      }),
      jsxs('div', { children: sections })
    ]
  }, 'members-tab')
}

function GraphSVG(props) {
  const view = props.view
  const positions = {}
  for (const node of view.nodes) positions[node.name] = node
  const pointFor = (name) => positions[stripAt(name)] || { x: 120, y: 100 }
  const children = []
  children.push(jsx('defs', {
    children: jsx('marker', {
      id: 'hs-swarm-arrow',
      viewBox: '0 0 8 8',
      refX: 7,
      refY: 4,
      markerWidth: 5,
      markerHeight: 5,
      orient: 'auto-start-reverse',
      children: jsx('path', { d: 'M0,0 L8,4 L0,8 z', className: 'hs-swarm-arrow-head' })
    }, 'marker')
  }, 'defs'))
  for (const edge of view.edges) {
    const start = pointFor(edge.from)
    const end = pointFor(edge.to)
    if (start.x === end.x && start.y === end.y) continue
    const dx = end.x - start.x
    const dy = end.y - start.y
    const len = Math.sqrt(dx * dx + dy * dy) || 1
    const ux = dx / len
    const uy = dy / len
    const x1 = start.x + ux * 10
    const y1 = start.y + uy * 10
    const x2 = end.x - ux * 12
    const y2 = end.y - uy * 12
    const width = Math.min(4, 1 + (edge.count - 1) * 0.6)
    const liveClass = props.playing && !props.reducedMotion ? ' hs-swarm-graph-edge-live' : ''
    children.push(jsx('line', {
      x1, y1, x2, y2,
      className: `hs-swarm-graph-edge${liveClass}`,
      style: { strokeWidth: width, opacity: Math.min(1, 0.4 + edge.count * 0.15) },
      markerEnd: 'url(#hs-swarm-arrow)'
    }, `gedge-${edge.id}`))
    children.push(jsx('text', {
      x: (x1 + x2) / 2,
      y: (y1 + y2) / 2,
      className: 'hs-swarm-graph-count',
      children: String(edge.count)
    }, `gcount-${edge.id}`))
  }
  for (const node of view.nodes) {
    const point = pointFor(node.name)
    children.push(jsxs('g', {
      transform: `translate(${point.x} ${point.y})`,
      children: [
        jsx('circle', { cx: 0, cy: 0, r: 8, className: 'hs-swarm-graph-node' }),
        jsx('text', { x: 0, y: 20, className: 'hs-swarm-label', children: shortName(node.name, 11) }),
        jsx('title', { children: `@${node.name}` })
      ]
    }, `gnode-${node.name}`))
  }
  return jsxs('svg', {
    viewBox: '0 0 240 200',
    className: 'hs-swarm-canvas',
    role: 'img',
    'aria-label': 'Who mentioned whom',
    children
  }, 'graph-svg')
}

function GraphTab(props) {
  const view = deriveGraphView(props.posts, props.roster, props.mentions, props.replay)
  const total = view.total
  const setReplay = props.onReplay
  const playing = props.replay.mode === 'replay' && Boolean(props.replay.playing)
  const step = (delta) => setReplay((r) => ({
    ...r,
    mode: 'replay',
    playing: false,
    cursor: stepReplayCursor(r.cursor, delta, total)
  }))
  const togglePlay = () => setReplay((r) => {
    const atEnd = r.cursor >= total
    const startPlaying = !r.playing
    return {
      ...r,
      mode: 'replay',
      playing: startPlaying,
      cursor: startPlaying && atEnd ? 0 : r.cursor
    }
  })
  const goLive = () => setReplay({ mode: 'live', cursor: total, playing: false })
  const status = view.mode === 'live'
    ? `Live · ${view.edges.length} edges`
    : `Replay · post ${view.applied}/${total}`
  return jsxs('div', {
    className: 'flex flex-col gap-2 hs-swarm-graph',
    children: [
      jsxs('div', {
        className: 'hs-swarm-controls',
        children: [
          jsx('button', { className: 'hs-swarm-btn', onClick: () => setReplay({ mode: 'replay', cursor: 0, playing: false }), children: '⏮' }, 'replay-start'),
          jsx('button', { className: 'hs-swarm-btn', onClick: () => step(-1), disabled: view.atStart && view.mode === 'replay', children: '◀' }, 'replay-back'),
          jsx('button', {
            className: `hs-swarm-btn${playing ? ' hs-swarm-btn-on' : ''}`,
            onClick: togglePlay,
            disabled: props.reducedMotion,
            title: props.reducedMotion ? 'auto-play disabled under reduced motion' : 'play / pause',
            children: playing ? '⏸' : '▶'
          }, 'replay-play'),
          jsx('button', { className: 'hs-swarm-btn', onClick: () => step(1), disabled: view.atEnd && view.mode === 'replay', children: '▶▶' }, 'replay-forward'),
          jsx('button', { className: 'hs-swarm-btn', onClick: () => setReplay({ mode: 'replay', cursor: total, playing: false }), children: '⏭' }, 'replay-end'),
          jsx('button', {
            className: `hs-swarm-btn${view.mode === 'live' ? ' hs-swarm-btn-on' : ''}`,
            onClick: goLive,
            children: 'Live'
          }, 'replay-live')
        ]
      }),
      jsx('div', { className: 'hs-swarm-replay-status', children: status }, 'replay-status'),
      jsx(GraphSVG, { view, playing, reducedMotion: props.reducedMotion }, 'graph-svg'),
      view.currentPost
        ? jsx('div', {
            className: 'hs-swarm-post-text',
            children: `#${seqOf(view.currentPost)} ${view.currentPost.author}: ${view.currentPost.text}`
          }, 'replay-current')
        : null
    ]
  }, 'graph-tab')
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
  const [replay, setReplay] = useState({ mode: 'live', cursor: 0, playing: false })

  const posts = data && Array.isArray(data.posts) ? data.posts : []
  const newest = newestSeq(posts)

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
        const answer = await restClient(`/board?limit=${BOARD_WINDOW_LIMIT}`)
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

  // Follow auto-marks the newest post read; with Follow off, newer posts stay
  // unread behind the "New" divider until the viewer catches up.
  useEffect(() => {
    if (follow && newest > 0) setLastViewedSeq(newest)
  }, [follow, newest])

  const paneWin = typeof window !== 'undefined' ? window : null
  const reducedMotion = animation
    ? Boolean(animation.reducedMotion)
    : prefersReducedMotion(paneWin)
  const graphTotal = sortPostsAscending(posts).length

  // Graph replay auto-play is a NEW timer: it only runs while actually playing
  // in replay mode on the Graph tab, never under reduced motion, and is torn
  // down on pause / reaching the end / leaving the tab / unmount. The existing
  // animation ticker lifecycle above is unchanged.
  useEffect(() => {
    if (tab !== 'graph') return undefined
    if (replay.mode !== 'replay' || !replay.playing) return undefined
    if (reducedMotion) return undefined
    if (replay.cursor >= graphTotal) return undefined
    const win = typeof window !== 'undefined' ? window : null
    if (!win || typeof win.setInterval !== 'function') return undefined
    const id = win.setInterval(() => {
      setReplay((r) => {
        const next = stepReplayCursor(r.cursor, 1, graphTotal)
        return { ...r, cursor: next, playing: next < graphTotal }
      })
    }, REPLAY_STEP_MS)
    return () => {
      if (win && typeof win.clearInterval === 'function') win.clearInterval(id)
    }
  }, [tab, replay.mode, replay.playing, graphTotal, reducedMotion])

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

  let tabContent
  if (tab === 'members') {
    tabContent = jsx(MembersTab, {
      roster: data.roster,
      posts: data.posts,
      search: memberSearch,
      onSearch: setMemberSearch
    }, 'members')
  } else if (tab === 'graph') {
    tabContent = jsx(GraphTab, {
      posts: data.posts,
      roster: data.roster,
      mentions: data.mentions,
      replay,
      onReplay: setReplay,
      reducedMotion
    }, 'graph')
  } else {
    tabContent = jsx(BoardTab, {
      posts: data.posts,
      roster: data.roster,
      search: boardSearch,
      onSearch: setBoardSearch,
      member: memberFilter,
      onMember: setMemberFilter,
      follow,
      onFollow: setFollow,
      lastViewedSeq,
      onMarkRead: (seq) => setLastViewedSeq((v) => Math.max(v, seq))
    }, 'board')
  }

  return jsxs('div', {
    className: 'flex h-full flex-col gap-2 overflow-auto p-3 text-sm',
    children: [
      jsx('style', { children: SWARM_TABS_CSS }, 'hs-swarm-tabs-css'),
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
      jsxs('div', {
        className: 'text-(--ui-text-tertiary)',
        children: activityItems.length
          ? activityItems
          : [jsx('div', { key: 'calm', children: anim.animationEnabled ? 'listening for posts and mentions…' : 'animation idle' })]
      }),
      jsx(TabBar, { tab, onSelect: setTab }, 'tabbar'),
      tabContent,
      jsx('div', {
        className: 'text-(--ui-text-tertiary)',
        children: `${(data.posts || []).length} posts in window · ${data.pending_deliveries} queued deliveries`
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
