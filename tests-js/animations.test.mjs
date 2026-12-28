// Animation state-logic tests for the Antigravity-style hermes-swarm view.
//
// Scope and honesty:
//   - Imports the real committed bytes of desktop/plugin.js through minimal
//     public-SDK stubs (same ESM contract as desktop_plugin.test.mjs) and
//     exercises the pure animation state machine: which members animate,
//     message-flow triggers from post.seq deltas, member state transitions,
//     prefers-reduced-motion gating, and idle timer teardown.
//   - Loads the dashboard bundle (dashboard/dist/index.js) in a Node vm context
//     and checks its window.__HERMES_SWARM_ANIM__ state logic matches the
//     desktop pane, plus the dashboard manifest wiring.
//   - Does NOT and cannot prove Electron/browser pixel rendering, CSS keyframe
//     execution, SVG geometry, or visual quality: no Electron or browser
//     runtime exists in this build environment. Only the state logic, timer
//     lifecycle, and ESM/IIFE load contracts are verified here.

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, copyFile, rm, readFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import vm from 'node:vm'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`ok - ${name}`)
  } catch (err) {
    results.push({ name, ok: false, err })
    console.error(`FAIL - ${name}`)
    console.error(err && err.stack ? err.stack : err)
  }
}

async function loadDesktopPlugin() {
  const work = await mkdtemp(join(tmpdir(), 'hermes-swarm-anim-'))
  const stub = async (name, files) => {
    const dir = join(work, 'node_modules', name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      name,
      version: '0.0.0-test',
      type: 'module',
      exports: { '.': './index.js', './jsx-runtime': './jsx-runtime.js' }
    }))
    for (const [file, body] of Object.entries(files)) {
      await writeFile(join(dir, file), body)
    }
  }
  await stub('@hermes/plugin-sdk', {
    'index.js': `
      export const host = { notify: () => {} }
      export const useValue = () => undefined
      export const atom = (v) => ({ get: () => v, set: () => {} })
    `
  })
  await stub('react', {
    'index.js': `
      export const useEffect = () => {}
      export const useState = (v) => [v, () => {}]
      export default { useEffect, useState }
    `,
    'jsx-runtime.js': `
      export const jsx = (type, props, key) => ({ type, props: props || {}, key })
      export const jsxs = (type, props, key) => ({ type, props: props || {}, key })
      export const Fragment = 'Fragment'
    `
  })
  const target = join(work, 'plugin.js')
  await copyFile(join(repoRoot, 'desktop', 'plugin.js'), target)
  try {
    const mod = await import(pathToFileURL(target).href)
    return { mod, cleanup: () => rm(work, { recursive: true, force: true }) }
  } catch (err) {
    await rm(work, { recursive: true, force: true })
    throw err
  }
}

function loadDashboardBundle() {
  const source = readFileSync(join(repoRoot, 'dashboard', 'dist', 'index.js'), 'utf8')
  const sandbox = { console }
  sandbox.window = sandbox
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'dashboard/dist/index.js' })
  return sandbox.__HERMES_SWARM_ANIM__ || sandbox.window.__HERMES_SWARM_ANIM__
}

function makeRoster(overrides = {}) {
  const base = [
    { name: 'fix-1', role: 'worker', state: 'active', grp: 'fix', model_pin: '', worktree_mode: 'share', branch: '' },
    { name: 'fix-2', role: 'worker', state: 'waiting', grp: 'fix', model_pin: '', worktree_mode: 'share', branch: '' },
    { name: 'old-1', role: 'worker', state: 'stopped', grp: '', model_pin: '', worktree_mode: 'share', branch: '' },
    { name: 'dead-1', role: 'verifier', state: 'killed', grp: '', model_pin: '', worktree_mode: 'branch', branch: 'swarm/dead-1' }
  ]
  return base.map((member) => ({ ...member, ...(overrides[member.name] || {}) }))
    .filter((member) => overrides[member.name] !== 'drop')
}

function makeBoard(overrides = {}) {
  const swarm = {
    id: 'sw-1',
    task: 'fix the thing',
    status: 'running',
    conv_key: 'conv-1',
    session_id: 'sess-1',
    created_at: 100,
    updated_at: 100,
    ...(overrides.swarm || {})
  }
  return {
    available: overrides.available !== undefined ? overrides.available : true,
    swarms: [swarm],
    swarm,
    roster: overrides.roster || makeRoster(),
    posts: overrides.posts || [],
    mentions: overrides.mentions || [],
    pending_deliveries: overrides.pending_deliveries || 0
  }
}

function makeFakeTimers() {
  let nextId = 1
  const active = new Map()
  const calls = { set: 0, clear: 0, intervals: [] }
  return {
    calls,
    setInterval(fn, ms) {
      calls.set += 1
      const id = nextId++
      active.set(id, { fn, ms })
      calls.intervals.push(ms)
      return id
    },
    clearInterval(id) {
      calls.clear += 1
      active.delete(id)
    },
    fireAll() {
      for (const entry of Array.from(active.values())) entry.fn()
    },
    activeCount() {
      return active.size
    }
  }
}

const { mod: desktop, cleanup } = await loadDesktopPlugin()
const dash = loadDashboardBundle()

try {
  await test('desktop plugin exports the pure animation state API', () => {
    for (const name of [
      'deriveAnimationState', 'createSwarmAnimator', 'prefersReducedMotion',
      'watchReducedMotion', 'nodeMotion', 'layoutSwarmNodes'
    ]) {
      assert.equal(typeof desktop[name], 'function', `desktop export ${name}`)
    }
    assert.equal(typeof desktop.default.register, 'function')
  })

  await test('active swarm: ACTIVE pulses/spins, WAITING breathes, STOPPED dims, KILLED gone', () => {
    const state = desktop.deriveAnimationState(null, makeBoard({
      posts: [{ seq: 1, author: 'coordinator', text: 'go', mentions: ['fix-1'] }],
      mentions: [{ edge: 'coordinator -> @fix-1', count: 1 }]
    }), { now: 1000, reducedMotion: false })
    assert.equal(state.active, true)
    assert.equal(state.animationEnabled, true)
    const byName = Object.fromEntries(state.nodes.map((node) => [node.name, node]))
    assert.equal(byName['fix-1'].motion, 'orbit')
    assert.equal(byName['fix-1'].pulse, true)
    assert.equal(byName['fix-1'].spin, true)
    assert.equal(byName['fix-2'].motion, 'breathe')
    assert.equal(byName['fix-2'].pulse, false)
    assert.equal(byName['old-1'].motion, 'dim')
    assert.equal(byName['dead-1'].motion, 'gone')
    // Baseline must not replay historical posts as message-flow animations.
    assert.deepEqual(state.flows, [])
    assert.deepEqual(state.transitions, [])
    assert.equal(state.edges.length, 1)
    assert.equal(state.edges[0].flowing, false)
  })

  await test('stopped swarm is idle: no animation enabled and all member motion static/dim/gone', () => {
    const state = desktop.deriveAnimationState(null, makeBoard({
      swarm: { status: 'stopped' },
      posts: [{ seq: 3, author: 'fix-1', text: 'late', mentions: [] }]
    }), { now: 1000 })
    assert.equal(state.active, false)
    assert.equal(state.animationEnabled, false)
    for (const node of state.nodes) {
      assert.equal(node.pulse, false)
      assert.equal(node.spin, false)
      assert.ok(['static', 'dim', 'gone'].includes(node.motion), `${node.name}: ${node.motion}`)
    }
    assert.deepEqual(state.flows, [])
    assert.deepEqual(state.transitions, [])
  })

  await test('prefers-reduced-motion gates motion, flows and transitions', () => {
    const before = desktop.deriveAnimationState(null, makeBoard({
      posts: [{ seq: 1, author: 'coordinator', text: 'start', mentions: [] }]
    }), { now: 1000 })
    const next = desktop.deriveAnimationState(before, makeBoard({
      roster: makeRoster({ 'fix-2': { state: 'active' }, 'fix-1': { state: 'waiting' } }),
      posts: [
        { seq: 1, author: 'coordinator', text: 'start', mentions: [] },
        { seq: 2, author: 'coordinator', text: '@fix-1 @fix-2 go', mentions: ['fix-1', 'fix-2'] }
      ],
      mentions: [
        { edge: 'coordinator -> @fix-1', count: 1 },
        { edge: 'coordinator -> @fix-2', count: 1 }
      ]
    }), { now: 2000, reducedMotion: true })
    assert.equal(next.reducedMotion, true)
    assert.equal(next.animationEnabled, false)
    assert.equal(next.active, true)
    assert.deepEqual(next.flows, [])
    assert.deepEqual(next.transitions, [])
    for (const node of next.nodes) {
      assert.ok(['static', 'dim', 'gone'].includes(node.motion), `${node.name}: ${node.motion}`)
      assert.ok(node.motion !== 'orbit' && node.motion !== 'breathe')
      assert.equal(node.pulse, false)
      assert.equal(node.spin, false)
    }
    const byName = Object.fromEntries(next.nodes.map((node) => [node.name, node]))
    assert.equal(byName['fix-1'].motion, 'static')
    assert.equal(byName['fix-2'].motion, 'static')
    for (const edge of next.edges) assert.equal(edge.flowing, false)

    assert.equal(desktop.prefersReducedMotion({ matchMedia: () => ({ matches: true }) }), true)
    assert.equal(desktop.prefersReducedMotion({ matchMedia: () => ({ matches: false }) }), false)
    assert.equal(desktop.prefersReducedMotion(null), false)

    let observed = null
    let removed = 0
    const mq = {
      matches: false,
      addEventListener: (type, fn) => { assert.equal(type, 'change'); mq.listener = fn },
      removeEventListener: () => { removed += 1 }
    }
    const stop = desktop.watchReducedMotion({ matchMedia: () => mq }, (flag) => { observed = flag })
    mq.listener({ matches: true })
    assert.equal(observed, true)
    stop()
    assert.equal(removed, 1)
  })

  await test('message-flow triggers only on new post.seq deltas and mentions light matching edges', () => {
    const first = desktop.deriveAnimationState(null, makeBoard({
      posts: [{ seq: 1, author: 'coordinator', text: 'start', mentions: [] }]
    }), { now: 1000 })
    assert.deepEqual(first.flows, [])

    const board2 = makeBoard({
      posts: [
        { seq: 1, author: 'coordinator', text: 'start', mentions: [] },
        { seq: 3, author: 'coordinator', text: '@fix-1 @fix-2 go', mentions: ['fix-1', 'fix-2'] },
        { seq: 4, author: 'fix-1', text: 'done', mentions: [] }
      ],
      mentions: [
        { edge: 'coordinator -> @fix-1', count: 1 },
        { edge: 'coordinator -> @fix-2', count: 1 }
      ]
    })
    const second = desktop.deriveAnimationState(first, board2, { now: 2000 })
    assert.equal(second.flows.length, 3)
    const mentionFlows = second.flows.filter((flow) => flow.kind === 'mention')
    const postFlows = second.flows.filter((flow) => flow.kind === 'post')
    assert.equal(mentionFlows.length, 2)
    assert.deepEqual(mentionFlows.map((flow) => `${flow.from}->${flow.to}`).sort(), [
      'coordinator->fix-1', 'coordinator->fix-2'
    ])
    assert.equal(postFlows.length, 1)
    assert.equal(postFlows[0].from, 'fix-1')
    assert.equal(postFlows[0].to, 'coordinator')
    assert.equal(postFlows[0].seq, 4)
    for (const edge of second.edges) assert.equal(edge.flowing, true)

    // Same board again: no duplicate flows, edges stay hot while the flow lives.
    const repeat = desktop.deriveAnimationState(second, board2, { now: 2500 })
    assert.equal(repeat.flows.length, 3)
    for (const edge of repeat.edges) assert.equal(edge.flowing, true)

    // After TTL the carried flows expire and never replay old seqs.
    const expired = desktop.deriveAnimationState(repeat, board2, { now: 2000 + desktop.FLOW_TTL_MS + 1 })
    assert.deepEqual(expired.flows, [])
    for (const edge of expired.edges) assert.equal(edge.flowing, false)
  })

  await test('member state transitions animate with wake/finish/spawn/kill/remove kinds', () => {
    const initialRoster = makeRoster().concat([
      { name: 'gone-1', role: 'worker', state: 'waiting', grp: '', model_pin: '', worktree_mode: 'share', branch: '' }
    ])
    const first = desktop.deriveAnimationState(null, makeBoard({ roster: initialRoster }), { now: 1000 })
    assert.deepEqual(first.transitions, [])
    const nextBoard = makeBoard({
      roster: makeRoster({
        'fix-1': { state: 'waiting' },
        'fix-2': { state: 'active' },
        'old-1': { state: 'killed' },
        'dead-1': 'drop'
      }).concat([
        { name: 'fix-3', role: 'worker', state: 'active', grp: 'fix', model_pin: '', worktree_mode: 'share', branch: '' }
      ])
    })
    const second = desktop.deriveAnimationState(first, nextBoard, { now: 2000 })
    const kinds = Object.fromEntries(second.transitions.map((item) => [item.name, item.kind]))
    assert.equal(kinds['fix-1'], 'finished')
    assert.equal(kinds['fix-2'], 'woke')
    assert.equal(kinds['old-1'], 'killed')
    assert.equal(kinds['dead-1'], 'killed')
    assert.equal(kinds['gone-1'], 'removed')
    assert.equal(kinds['fix-3'], 'spawned')
    for (const item of second.transitions) {
      assert.equal(item.until, 2000 + desktop.TRANSITION_TTL_MS)
    }
    const byName = Object.fromEntries(second.nodes.map((node) => [node.name, node]))
    assert.equal(byName['fix-2'].motion, 'orbit')
    assert.equal(byName['fix-1'].motion, 'breathe')
    assert.equal(byName['old-1'].motion, 'gone')
    assert.equal(byName['dead-1'], undefined)
  })

  await test('animator runs one timer only while active and tears it down when idle/disposed', () => {
    const timers = makeFakeTimers()
    const updates = []
    let now = 1000
    const animator = desktop.createSwarmAnimator({
      setInterval: (fn, ms) => timers.setInterval(fn, ms),
      clearInterval: (id) => timers.clearInterval(id),
      now: () => now,
      intervalMs: 250,
      onUpdate: (state) => updates.push(state)
    })

    // Idle: stopped swarm, no swarm, unavailable board -> zero timers.
    let state = animator.update(makeBoard({ swarm: { status: 'stopped' } }))
    assert.equal(state.active, false)
    assert.equal(animator.isRunning(), false)
    assert.equal(timers.calls.set, 0)
    state = animator.update(null)
    assert.equal(animator.isRunning(), false)
    state = animator.update({ available: false })
    assert.equal(animator.isRunning(), false)
    assert.equal(timers.calls.set, 0)

    // Active baseline starts exactly one animation timer.
    state = animator.update(makeBoard({
      posts: [{ seq: 1, author: 'coordinator', text: 'start', mentions: [] }]
    }))
    assert.equal(state.active, true)
    assert.equal(animator.isRunning(), true)
    assert.equal(timers.calls.set, 1)
    assert.equal(timers.activeCount(), 1)
    assert.equal(timers.calls.intervals[0], 250)

    // Another poll while active reuses the same timer.
    animator.update(makeBoard({
      posts: [{ seq: 1, author: 'coordinator', text: 'start', mentions: [] }]
    }))
    assert.equal(timers.calls.set, 1)
    assert.equal(timers.activeCount(), 1)

    // New post -> flow; timer tick expires it and notifies once.
    now = 2000
    state = animator.update(makeBoard({
      posts: [
        { seq: 1, author: 'coordinator', text: 'start', mentions: [] },
        { seq: 2, author: 'coordinator', text: '@fix-1 do it', mentions: ['fix-1'] }
      ],
      mentions: [{ edge: 'coordinator -> @fix-1', count: 1 }]
    }))
    assert.equal(state.flows.length, 1)
    assert.equal(updates.length, 0)
    now = 2000 + desktop.FLOW_TTL_MS + 1
    timers.fireAll()
    state = animator.getState()
    assert.deepEqual(state.flows, [])
    for (const edge of state.edges) assert.equal(edge.flowing, false)
    assert.equal(updates.length, 1)

    // Swarm stops -> timer cleared; further idle updates do not restart it.
    state = animator.update(makeBoard({ swarm: { status: 'stopped' } }))
    assert.equal(state.active, false)
    assert.equal(animator.isRunning(), false)
    assert.equal(timers.activeCount(), 0)
    assert.ok(timers.calls.clear >= 1)
    animator.update(null)
    assert.equal(timers.calls.set, 1)

    // Reduced motion while active stops the timer and freezes motion.
    now = 5000
    state = animator.update(makeBoard({ posts: [{ seq: 1, author: 'coordinator', text: 'x', mentions: [] }] }))
    assert.equal(animator.isRunning(), true)
    assert.equal(timers.calls.set, 2)
    state = animator.setReducedMotion(true)
    assert.equal(state.animationEnabled, false)
    assert.equal(animator.isRunning(), false)
    assert.equal(timers.activeCount(), 0)
    assert.equal(state.nodes.find((node) => node.name === 'fix-1').motion, 'static')
    // Turning motion back on restarts the timer for the active swarm.
    state = animator.setReducedMotion(false)
    assert.equal(state.animationEnabled, true)
    assert.equal(animator.isRunning(), true)
    assert.equal(timers.calls.set, 3)

    // dispose clears the timer and blocks further updates.
    animator.dispose()
    assert.equal(animator.isRunning(), false)
    assert.equal(timers.activeCount(), 0)
    animator.update(makeBoard())
    assert.equal(animator.isRunning(), false)
  })

  await test('reduced-motion animator never starts a timer even for an active swarm', () => {
    const timers = makeFakeTimers()
    const animator = desktop.createSwarmAnimator({
      reducedMotion: true,
      setInterval: (fn, ms) => timers.setInterval(fn, ms),
      clearInterval: (id) => timers.clearInterval(id),
      now: () => 1000
    })
    const state = animator.update(makeBoard())
    assert.equal(state.active, true)
    assert.equal(state.animationEnabled, false)
    assert.equal(animator.isRunning(), false)
    assert.equal(timers.calls.set, 0)
  })

  await test('layoutSwarmNodes places every roster member deterministically', () => {
    const roster = makeRoster()
    const layout = desktop.layoutSwarmNodes(roster, { width: 240, height: 200 })
    assert.equal(layout.length, roster.length)
    assert.deepEqual(layout.map((item) => item.name), roster.map((item) => item.name))
    assert.deepEqual(layout, desktop.layoutSwarmNodes(roster, { width: 240, height: 200 }))
    for (const item of layout) {
      assert.ok(Number.isFinite(item.x) && Number.isFinite(item.y))
      assert.ok(item.x >= 0 && item.x <= 240)
      assert.ok(item.y >= 0 && item.y <= 200)
    }
  })

  await test('dashboard bundle exposes matching animation state logic', () => {
    for (const name of [
      'deriveAnimationState', 'createSwarmAnimator', 'prefersReducedMotion',
      'watchReducedMotion', 'nodeMotion', 'layoutSwarmNodes'
    ]) {
      assert.equal(typeof dash[name], 'function', `dashboard export ${name}`)
    }
    const board = makeBoard({
      posts: [{ seq: 1, author: 'coordinator', text: 'start', mentions: [] }],
      mentions: [{ edge: 'coordinator -> @fix-1', count: 1 }]
    })
    const desktopState = desktop.deriveAnimationState(null, board, { now: 1000 })
    const dashState = dash.deriveAnimationState(null, board, { now: 1000 })
    assert.equal(JSON.stringify(dashState), JSON.stringify(desktopState))

    const nextBoard = makeBoard({
      roster: makeRoster({ 'fix-2': { state: 'active' } }),
      posts: [
        { seq: 1, author: 'coordinator', text: 'start', mentions: [] },
        { seq: 2, author: 'coordinator', text: '@fix-2 go', mentions: ['fix-2'] }
      ],
      mentions: [{ edge: 'coordinator -> @fix-2', count: 1 }]
    })
    const desktopNext = desktop.deriveAnimationState(desktopState, nextBoard, { now: 2000 })
    const dashNext = dash.deriveAnimationState(dashState, nextBoard, { now: 2000 })
    assert.equal(JSON.stringify(dashNext), JSON.stringify(desktopNext))
    assert.ok(dashNext.flows.length === 1)
    assert.ok(dashNext.transitions.some((item) => item.kind === 'woke'))

    // Dashboard animator also stays timer-free when idle and under reduced motion.
    const timers = makeFakeTimers()
    const animator = dash.createSwarmAnimator({
      setInterval: (fn, ms) => timers.setInterval(fn, ms),
      clearInterval: (id) => timers.clearInterval(id),
      now: () => 1000
    })
    let state = animator.update(makeBoard({ swarm: { status: 'stopped' } }))
    assert.equal(state.active, false)
    assert.equal(animator.isRunning(), false)
    assert.equal(timers.calls.set, 0)
    state = animator.update(makeBoard())
    assert.equal(state.active, true)
    assert.equal(animator.isRunning(), true)
    state = animator.setReducedMotion(true)
    assert.equal(state.animationEnabled, false)
    assert.equal(animator.isRunning(), false)
    animator.dispose()
  })

  await test('dashboard manifest wires the frontend entry/css/api and reduced-motion CSS exists', async () => {
    const manifest = JSON.parse(await readFile(join(repoRoot, 'dashboard', 'manifest.json'), 'utf8'))
    assert.equal(manifest.name, 'hermes-swarm')
    assert.equal(manifest.entry, 'dist/index.js')
    assert.equal(manifest.css, 'dist/style.css')
    assert.equal(manifest.api, 'plugin_api.py')
    assert.equal(manifest.tab.path, '/hermes-swarm')
    for (const file of [manifest.entry, manifest.css]) {
      const text = await readFile(join(repoRoot, 'dashboard', file), 'utf8')
      assert.ok(text.length > 0)
      if (file === manifest.css) {
        assert.ok(text.includes('prefers-reduced-motion'))
        assert.ok(text.includes('@keyframes hs-swarm-pulse'))
        assert.ok(text.includes('@keyframes hs-swarm-flow'))
      } else {
        assert.ok(text.includes('prefers-reduced-motion'))
        assert.ok(text.includes('__HERMES_PLUGINS__.register') || text.includes("registry.register('hermes-swarm'"))
      }
    }
  })
} finally {
  await cleanup()
}

const failed = results.filter((item) => !item.ok)
if (failed.length) {
  console.error(`\n${failed.length} animation test(s) failed`)
  process.exit(1)
}
console.log(`\nanimations state logic OK (${results.length} tests; Electron/browser pixel render NOT verified)`)
