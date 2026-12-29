// Dedicated PANE-11 replay-transport tests (closes the VERIFY.md non-gating gap:
// "speed/pacing/replayMeta not tested in pane_tabs or pane_v040").
//
// Scope and honesty:
//   - Imports the real committed bytes of desktop/plugin.js through the same
//     minimal public-SDK stubs as the other suites (copy into a temp dir, stub
//     node_modules, dynamic import) and exercises the replay transport API:
//       * pure math:  replayStepMs / replayDelayMs / replayMeta,
//                     clampReplayCursor / stepReplayCursor, deriveGraphView seek,
//                     buildGraphRenderModel replay flowing gates.
//       * component:  the real SwarmPane (reached through the plugin's registered
//                     render descriptor, exactly as the host mounts it) driven by
//                     a tiny stateful hook runtime + fake window timers, so the
//                     auto-play useEffect guards (reduced motion / idle / stopped /
//                     paused / at-end / off-graph), speed→delay wiring, pacing
//                     toggle, scrubber seek and teardown are tested for real.
//   - The react stub is extended ONLY inside this test file (runtime dispatcher);
//     with no runtime installed it behaves exactly like the other suites' stubs.
//     No source file is edited. No Electron/browser pixel render is claimed here.
//
// PANE-11 acceptance map (SPEC.md):
//   speed changes step interval .......... replayStepMs + speed-select timer tests
//   real-time pacing respects timestamps . replayDelayMs cap 5000 / floor 150
//   scrubber seeks to any seq ............ deriveGraphView seek + scrubber handler
//   graph matches cumulative edges ....... seek edge accumulation + status line
//   metadata correct on fixtures ......... replayMeta ("17 posts over 25m 7s")
//   reduced-motion disabling ............. guard matrix + disabled play button

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, copyFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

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
  const work = await mkdtemp(join(tmpdir(), 'hermes-swarm-replay-'))
  const stub = async (name, files) => {
    const dir = join(work, 'node_modules', name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      name, version: '0.0.0-test', type: 'module',
      exports: { '.': './index.js', './jsx-runtime': './jsx-runtime.js' }
    }))
    for (const [file, body] of Object.entries(files)) await writeFile(join(dir, file), body)
  }
  await stub('@hermes/plugin-sdk', {
    'index.js': `
      export const host = { notify: () => {} }
      export const useValue = () => undefined
      export const atom = (v) => ({ get: () => v, set: () => {} })
    `
  })
  // Same shape as the other suites, plus a runtime dispatcher: when the test
  // installs globalThis.__hsReplayRuntime, useState/useEffect delegate to it
  // (stateful hooks + captured effects); otherwise the classic no-op stubs.
  await stub('react', {
    'index.js': `
      const fallback = {
        useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
        useEffect: () => {}
      }
      const rt = () => globalThis.__hsReplayRuntime || fallback
      export const useState = (v) => rt().useState(v)
      export const useEffect = (fn, deps) => rt().useEffect(fn, deps)
      export default { useState, useEffect }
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

// ---- fixtures ---------------------------------------------------------------
const roster = [
  { name: 'fix-1', role: 'worker', state: 'active', grp: 'fix', model_pin: '', worktree_mode: 'share', branch: '' },
  { name: 'fix-2', role: 'worker', state: 'waiting', grp: 'fix', model_pin: '', worktree_mode: 'share', branch: '' },
  { name: 'old-1', role: 'worker', state: 'stopped', grp: '', model_pin: '', worktree_mode: 'share', branch: '' }
]
const posts = [
  { seq: 1, author: 'coordinator', text: 'go @fix-1', mentions: ['fix-1'], created_at: 100 },
  { seq: 2, author: 'fix-1', text: 'done @fix-2', mentions: ['fix-2'], created_at: 101 },
  { seq: 3, author: 'fix-2', text: 'review @coordinator', mentions: ['coordinator'], created_at: 102 },
  { seq: 4, author: 'coordinator', text: 'note @fix-1', mentions: ['fix-1'], created_at: 103 },
  { seq: 5, author: 'fix-1', text: 'ping @fix-2', mentions: ['fix-2'], created_at: 104 }
]
const mentions = [
  { edge: 'coordinator -> @fix-1', count: 2 },
  { edge: 'fix-1 -> @fix-2', count: 2 },
  { edge: 'fix-2 -> @coordinator', count: 1 }
]
// Timestamp fixture for pacing math: gaps of 2s (normal), 10s (cap), 0.05s (floor).
const rtPosts = [
  { seq: 1, author: 'coordinator', text: 'a @fix-1', mentions: ['fix-1'], created_at: 1000 },
  { seq: 2, author: 'fix-1', text: 'b @fix-2', mentions: ['fix-2'], created_at: 1002 },
  { seq: 3, author: 'fix-2', text: 'c @coordinator', mentions: ['coordinator'], created_at: 1012 },
  { seq: 4, author: 'coordinator', text: 'd @fix-1', mentions: ['fix-1'], created_at: 1012.05 }
]
const edgeMap = (edges) => Object.fromEntries(edges.map((e) => [`${e.from}->${e.to}`, e.count]))
function makeBoard(overrides = {}) {
  const swarm = { id: 'sw-1', task: 't', status: 'running', created_at: 100, updated_at: 100, ...(overrides.swarm || {}) }
  return {
    available: true, swarms: [swarm], swarm,
    roster: overrides.roster || roster,
    posts: overrides.posts || posts,
    mentions: overrides.mentions || mentions,
    pending_deliveries: 0
  }
}

const { mod, cleanup } = await loadDesktopPlugin()
const {
  REPLAY_STEP_MS, replayStepMs, replayDelayMs, replayMeta,
  clampReplayCursor, stepReplayCursor, sortPostsAscending, edgesFromPosts,
  deriveGraphView, buildGraphRenderModel, deriveAnimationState
} = mod

// ---- component harness: tiny stateful hook runtime + fake window ------------
function makeRuntime() {
  const hooks = []
  const effects = []
  const rt = { hooks, effects, cursor: 0, effectCursor: 0, dirty: false, renders: 0 }
  rt.useState = (init) => {
    const idx = rt.cursor++
    if (!hooks[idx]) hooks[idx] = { value: typeof init === 'function' ? init() : init }
    const hook = hooks[idx]
    const set = (next) => {
      const value = typeof next === 'function' ? next(hook.value) : next
      if (!Object.is(value, hook.value)) { hook.value = value; rt.dirty = true }
    }
    return [hook.value, set]
  }
  rt.useEffect = (fn, deps) => {
    const idx = rt.effectCursor++
    const prev = effects[idx]
    const changed = !prev || !Array.isArray(deps) || !Array.isArray(prev.deps)
      || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))
    if (changed) {
      if (prev && prev.cleanup) prev.cleanup()
      const cleanup = fn()
      effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
    }
  }
  rt.unmount = () => {
    for (const e of effects) if (e && e.cleanup) e.cleanup()
    effects.length = 0
  }
  return rt
}

function makeFakeWindow(reducedMotion = false) {
  let nextId = 1
  const timeouts = new Map()
  const intervals = new Map()
  return {
    matchMedia: () => ({
      matches: reducedMotion,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}
    }),
    setTimeout: (fn, ms) => { const id = nextId++; timeouts.set(id, { fn, ms }); return id },
    clearTimeout: (id) => { timeouts.delete(id) },
    setInterval: (fn, ms) => { const id = nextId++; intervals.set(id, { fn, ms }); return id },
    clearInterval: (id) => { intervals.delete(id) },
    __timeouts: timeouts,
    __intervals: intervals,
    __fire: (id) => { const t = timeouts.get(id); timeouts.delete(id); if (t) t.fn() }
  }
}

function* walk(node) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const child of node) yield* walk(child); return }
  if (node.type !== undefined && node.props !== undefined) {
    yield node
    yield* walk(node.props.children)
  }
}
function findByKey(tree, key) {
  for (const n of walk(tree)) if (n.key === key) return n
  return null
}

async function renderPane(comp, rt, win) {
  globalThis.__hsReplayRuntime = rt
  globalThis.window = win
  let tree
  for (let pass = 0; pass < 60; pass++) {
    rt.cursor = 0
    rt.effectCursor = 0
    rt.dirty = false
    rt.renders++
    tree = comp()
    for (let k = 0; k < 6; k++) await Promise.resolve()   // flush the async /board load
    if (!rt.dirty) break
  }
  globalThis.__hsReplayRuntime = null
  return tree
}

// GraphTab is a plain function component in the jsx tree; render it with its
// own isolated hook runtime (it owns one useState for the preview clamp).
function renderGraphTab(paneTree) {
  const el = findByKey(paneTree, 'graph')
  assert.ok(el && typeof el.type === 'function', 'graph tab element present')
  const graphRt = makeRuntime()
  globalThis.__hsReplayRuntime = graphRt
  const tree = el.type(el.props)
  globalThis.__hsReplayRuntime = null
  return { tree, props: el.props }
}

// The animator falls back to globalThis.setInterval; record instead of scheduling
// so no real timer keeps the process alive. Restored in the finally block.
const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
const globalIntervals = new Map()
let globalTimerId = 100000

try {
  // ===========================================================================
  // Pure transport math (the VERIFY.md gap: speed / pacing / replayMeta)
  // ===========================================================================

  await test('PANE-11: replayStepMs maps 0.5/1/2/4× to 1400/700/350/175 and falls back to 1× on bad speed', () => {
    assert.equal(REPLAY_STEP_MS, 700)
    assert.equal(replayStepMs(0.5), 1400)
    assert.equal(replayStepMs(1), 700)
    assert.equal(replayStepMs(2), 350)
    assert.equal(replayStepMs(4), 175)
    assert.equal(replayStepMs(3), 233)          // Math.round(700/3)
    assert.equal(replayStepMs('2'), 350)        // numeric string coerced
    for (const bad of [0, -2, NaN, undefined, null, 'fast', {}]) {
      assert.equal(replayStepMs(bad), 700, `bad speed ${String(bad)} falls back to 1×`)
    }
  })

  await test('PANE-11: fixed pacing returns the speed step interval regardless of timestamps', () => {
    for (const pacing of ['fixed', undefined, 'bogus']) {
      assert.equal(replayDelayMs(rtPosts, 1, 1, pacing), 700)
      assert.equal(replayDelayMs(rtPosts, 1, 2, pacing), 350)
      assert.equal(replayDelayMs(rtPosts, 1, 0.5, pacing), 1400)
      assert.equal(replayDelayMs([], 0, 4, pacing), 175)
    }
  })

  await test('PANE-11: real-time pacing uses created_at deltas divided by speed', () => {
    // cursor 1: gap seq1(1000) -> seq2(1002) = 2s
    assert.equal(replayDelayMs(rtPosts, 1, 1, 'realtime'), 2000)
    assert.equal(replayDelayMs(rtPosts, 1, 2, 'realtime'), 1000)
    assert.equal(replayDelayMs(rtPosts, 1, 4, 'realtime'), 500)
    assert.equal(replayDelayMs(rtPosts, 1, 0.5, 'realtime'), 4000)
    assert.equal(replayDelayMs(rtPosts, 1, 'nope', 'realtime'), 2000)  // bad speed -> 1×
    // input order does not matter: posts are sorted ascending internally
    assert.equal(replayDelayMs([rtPosts[1], rtPosts[0]], 1, 1, 'realtime'), 2000)
  })

  await test('PANE-11: real-time pacing caps long gaps at 5000ms (≤5s)', () => {
    // cursor 2: gap seq2(1002) -> seq3(1012) = 10s
    assert.equal(replayDelayMs(rtPosts, 2, 1, 'realtime'), 5000)
    assert.equal(replayDelayMs(rtPosts, 2, 2, 'realtime'), 5000)   // 10000/2 still at cap
    assert.equal(replayDelayMs(rtPosts, 2, 4, 'realtime'), 2500)   // 10000/4 under cap
    const huge = [
      { seq: 1, author: 'a', text: 'x', mentions: [], created_at: 1 },
      { seq: 2, author: 'b', text: 'y', mentions: [], created_at: 100000 }
    ]
    assert.equal(replayDelayMs(huge, 1, 0.5, 'realtime'), 5000)
  })

  await test('PANE-11: real-time pacing floors tiny gaps at 150ms', () => {
    // cursor 3: gap seq3(1012) -> seq4(1012.05) = 50ms
    assert.equal(replayDelayMs(rtPosts, 3, 1, 'realtime'), 150)
    assert.equal(replayDelayMs(rtPosts, 3, 4, 'realtime'), 150)
    const sameInstant = [
      { seq: 1, author: 'a', text: 'x', mentions: [], created_at: 5 },
      { seq: 2, author: 'b', text: 'y', mentions: [], created_at: 5 }
    ]
    // b <= a is not a usable delta -> fixed step, not a zero/negative timer
    assert.equal(replayDelayMs(sameInstant, 1, 1, 'realtime'), 700)
  })

  await test('PANE-11: real-time pacing falls back to the fixed step at the boundaries and on bad timestamps', () => {
    assert.equal(replayDelayMs(rtPosts, 0, 1, 'realtime'), 700)    // no previous post
    assert.equal(replayDelayMs(rtPosts, 4, 1, 'realtime'), 700)    // at end: no next post
    assert.equal(replayDelayMs(rtPosts, 999, 1, 'realtime'), 700)  // over-clamped to end
    assert.equal(replayDelayMs([], 0, 1, 'realtime'), 700)
    for (const bad of [0, -5, NaN, undefined, 'x']) {
      const broken = [
        { seq: 1, author: 'a', text: 'x', mentions: [], created_at: 1000 },
        { seq: 2, author: 'b', text: 'y', mentions: [], created_at: bad }
      ]
      assert.equal(replayDelayMs(broken, 1, 1, 'realtime'), 700, `created_at ${String(bad)} -> fixed`)
    }
    const descending = [
      { seq: 1, author: 'a', text: 'x', mentions: [], created_at: 2000 },
      { seq: 2, author: 'b', text: 'y', mentions: [], created_at: 1000 }
    ]
    assert.equal(replayDelayMs(descending, 1, 1, 'realtime'), 700)  // b <= a -> fixed
  })

  await test('PANE-11: replayMeta counts posts and uses singular/plural labels', () => {
    assert.deepEqual(replayMeta([]), { count: 0, spanMs: 0, label: '0 posts' })
    assert.deepEqual(replayMeta([posts[0]]), { count: 1, spanMs: 0, label: '1 post' })
    const two = replayMeta([posts[0], posts[1]])
    assert.equal(two.count, 2)
    assert.equal(two.label, '2 posts over 0m 1s')   // 101 - 100 = 1s
  })

  await test('PANE-11: replayMeta span math matches the VERIFY fixture (17 posts over 25m 7s)', () => {
    const seventeen = Array.from({ length: 17 }, (_, i) => ({
      seq: i + 1, author: 'mem', text: `p${i}`, mentions: [],
      created_at: 1000 + i * (1507 / 16)            // first 1000, last 2507 -> 1507s
    }))
    const meta = replayMeta(seventeen)
    assert.equal(meta.count, 17)
    assert.equal(meta.spanMs, 1507000)
    assert.equal(meta.label, '17 posts over 25m 7s')
    // exact minutes render 0s; sub-second spans round to whole seconds
    const exact = [
      { seq: 1, author: 'a', text: 'x', mentions: [], created_at: 10 },
      { seq: 2, author: 'b', text: 'y', mentions: [], created_at: 130 }
    ]
    assert.equal(replayMeta(exact).label, '2 posts over 2m 0s')
    const subSecond = [
      { seq: 1, author: 'a', text: 'x', mentions: [], created_at: 100 },
      { seq: 2, author: 'b', text: 'y', mentions: [], created_at: 100.4 }
    ]
    assert.equal(replayMeta(subSecond).spanMs, 400)
    assert.equal(replayMeta(subSecond).label, '2 posts over 0m 0s')
  })

  await test('PANE-11: replayMeta degrades on bad timestamps and sorts/filters input', () => {
    for (const bad of [0, -1, NaN, undefined]) {
      const broken = [
        { seq: 1, author: 'a', text: 'x', mentions: [], created_at: 100 },
        { seq: 2, author: 'b', text: 'y', mentions: [], created_at: bad }
      ]
      assert.deepEqual(replayMeta(broken), { count: 2, spanMs: 0, label: '2 posts' })
    }
    const flat = [
      { seq: 1, author: 'a', text: 'x', mentions: [], created_at: 100 },
      { seq: 2, author: 'b', text: 'y', mentions: [], created_at: 100 }
    ]
    assert.deepEqual(replayMeta(flat), { count: 2, spanMs: 0, label: '2 posts' })  // last <= first
    // unsorted input + entries without seq are handled like the board window
    const shuffled = [posts[4], { author: 'ghost' }, posts[0], posts[2]]
    const meta = replayMeta(shuffled)
    assert.equal(meta.count, 3)
    assert.equal(meta.spanMs, 4000)                 // seq1 t100 -> seq5 t104
    assert.equal(meta.label, '3 posts over 0m 4s')
  })

  // ===========================================================================
  // Step / scrubber cursor behavior and bounds
  // ===========================================================================

  await test('PANE-11: clampReplayCursor bounds, rounds and coerces the scrubber value', () => {
    assert.equal(clampReplayCursor(-5, 7), 0)
    assert.equal(clampReplayCursor(99, 7), 7)
    assert.equal(clampReplayCursor(3, 7), 3)
    assert.equal(clampReplayCursor(3.4, 7), 3)
    assert.equal(clampReplayCursor(3.6, 7), 4)
    assert.equal(clampReplayCursor('4', 7), 4)      // range input delivers strings
    assert.equal(clampReplayCursor(NaN, 7), 0)
    assert.equal(clampReplayCursor(undefined, 7), 0)
    assert.equal(clampReplayCursor(5, -3), 0)       // negative total floors to 0
    assert.equal(clampReplayCursor(5, 0), 0)
  })

  await test('PANE-11: stepReplayCursor steps ±1 and clamps large/NaN deltas', () => {
    assert.equal(stepReplayCursor(0, 1, 5), 1)
    assert.equal(stepReplayCursor(4, 1, 5), 5)
    assert.equal(stepReplayCursor(5, 1, 5), 5)      // forward at end stays
    assert.equal(stepReplayCursor(1, -1, 5), 0)
    assert.equal(stepReplayCursor(0, -1, 5), 0)     // back at start stays
    assert.equal(stepReplayCursor(3, 100, 5), 5)
    assert.equal(stepReplayCursor(3, -100, 5), 0)
    assert.equal(stepReplayCursor(3, NaN, 5), 3)    // NaN delta is a no-op
    assert.equal(stepReplayCursor(2.5, 1, 5), 4)    // 3.5 rounds to 4
  })

  await test('PANE-11: scrubber seek to any seq shows exactly the cumulative edges at that seq', () => {
    const asc = sortPostsAscending(posts)
    for (let cursor = 0; cursor <= asc.length; cursor++) {
      const view = deriveGraphView(posts, roster, mentions, { mode: 'replay', cursor })
      assert.equal(view.mode, 'replay')
      assert.equal(view.applied, cursor)
      assert.equal(view.total, asc.length)
      assert.equal(view.atStart, cursor === 0)
      assert.equal(view.atEnd, cursor === asc.length)
      assert.equal(view.currentPost, cursor > 0 ? asc[cursor - 1] : null)
      assert.deepEqual(view.posts.map((p) => p.seq), asc.slice(0, cursor).map((p) => p.seq))
      assert.deepEqual(edgeMap(view.edges), edgeMap(edgesFromPosts(asc.slice(0, cursor))))
    }
    // out-of-range scrubber values clamp; shuffled input still seeks ascending
    assert.equal(deriveGraphView(posts, roster, mentions, { mode: 'replay', cursor: 999 }).applied, 5)
    assert.equal(deriveGraphView(posts, roster, mentions, { mode: 'replay', cursor: -3 }).applied, 0)
    const shuffled = deriveGraphView([posts[3], posts[0], posts[4], posts[1], posts[2]], roster, mentions, { mode: 'replay', cursor: 2 })
    assert.deepEqual(shuffled.posts.map((p) => p.seq), [1, 2])
    // Live ignores the cursor and always shows the full mention summary
    const live = deriveGraphView(posts, roster, mentions, { mode: 'live', cursor: 2 })
    assert.equal(live.applied, live.total)
    assert.deepEqual(edgeMap(live.edges), edgeMap(edgesFromPosts(posts)))
  })

  await test('PANE-11: replay edge motion is gated by playing AND animationEnabled (reduced-motion core)', () => {
    const view = deriveGraphView(posts, roster, mentions, { mode: 'replay', cursor: 5 })
    const base = { roster, posts, mentions }
    const playing = buildGraphRenderModel(view, { ...base, animationEnabled: true, playing: true })
    assert.ok(playing.edges.some((e) => e.flowing), 'playing replay animates its edges')
    const paused = buildGraphRenderModel(view, { ...base, animationEnabled: true, playing: false })
    assert.ok(!paused.edges.some((e) => e.flowing), 'paused replay has no motion')
    const reduced = buildGraphRenderModel(view, { ...base, animationEnabled: false, playing: true })
    assert.ok(!reduced.edges.some((e) => e.flowing), 'reduced motion disables replay motion even while playing')
    assert.equal(playing.renderedCount, playing.edges.length)   // honest count in replay too
  })

  await test('PANE-11: animation state sources for the replay guards (reduced motion / idle / stopped)', () => {
    const running = deriveAnimationState(null, makeBoard(), { now: 1000, reducedMotion: false })
    assert.equal(running.active, true)
    assert.equal(running.animationEnabled, true)
    const reduced = deriveAnimationState(null, makeBoard(), { now: 1000, reducedMotion: true })
    assert.equal(reduced.animationEnabled, false)
    for (const status of ['stopped', 'retired', '']) {
      const idle = deriveAnimationState(null, makeBoard({ swarm: { status } }), { now: 1000 })
      assert.equal(idle.active, false, `status ${status || '(empty)'} is not active`)
      assert.equal(idle.animationEnabled, false)
    }
  })

  // ===========================================================================
  // Component level: the real SwarmPane replay timer + transport wiring
  // ===========================================================================
  globalThis.setInterval = (fn, ms) => { const id = ++globalTimerId; globalIntervals.set(id, { fn, ms }); return id }
  globalThis.clearInterval = (id) => { globalIntervals.delete(id) }

  const cPosts = [
    { seq: 1, author: 'coordinator', text: 'go @fix-1', mentions: ['fix-1'], created_at: 1000 },
    { seq: 2, author: 'fix-1', text: 'done @fix-2', mentions: ['fix-2'], created_at: 1002 },
    { seq: 3, author: 'fix-2', text: 'review @coordinator', mentions: ['coordinator'], created_at: 1012 },
    { seq: 4, author: 'coordinator', text: 'note @fix-1', mentions: ['fix-1'], created_at: 1012.05 },
    { seq: 5, author: 'fix-1', text: 'ping @fix-2', mentions: ['fix-2'], created_at: 1013 }
  ]
  const cMentions = [
    { edge: 'coordinator -> @fix-1', count: 2 },
    { edge: 'fix-1 -> @fix-2', count: 2 },
    { edge: 'fix-2 -> @coordinator', count: 1 }
  ]

  async function mount({ status = 'running', reduced = false } = {}) {
    const win = makeFakeWindow(reduced)
    const fixture = {
      available: true,
      swarm: { id: 'sw-r', task: 'replay demo', status, created_at: 1, updated_at: 1 },
      roster, posts: cPosts, mentions: cMentions, pending_deliveries: 0
    }
    let registered = null
    mod.default.register({ rest: async () => fixture, register: (d) => { registered = d } })
    const comp = registered.render().type          // the real SwarmPane function
    const rt = makeRuntime()
    const tree = await renderPane(comp, rt, win)
    assert.ok(findByKey(tree, 'tabbar'), 'pane mounted past the loading state')
    return { win, rt, comp, tree }
  }
  async function openGraph(m) {
    findByKey(m.tree, 'tabbar').props.onSelect('graph')
    m.tree = await renderPane(m.comp, m.rt, m.win)
    return renderGraphTab(m.tree)
  }
  const pendingDelays = (win) => [...win.__timeouts.values()].map((t) => t.ms)
  const replayOf = (paneTree) => findByKey(paneTree, 'graph').props.replay

  await test('PANE-11 component: transport handlers drive replay state (play/step/start/end/Live pause semantics)', async () => {
    const m = await mount()
    let g = await openGraph(m)
    assert.equal(g.props.replay.mode, 'live')
    assert.equal(findByKey(g.tree, 'replay-scrubber').props.value, 5)   // Live pins scrubber to end
    const click = async (key) => {
      findByKey(g.tree, key).props.onClick()
      m.tree = await renderPane(m.comp, m.rt, m.win)
      g = renderGraphTab(m.tree)
    }
    await click('replay-play')                     // play enters replay mode
    assert.deepEqual(replayOf(m.tree), { mode: 'replay', cursor: 0, playing: true, speed: 1, pacing: 'fixed' })
    await click('replay-forward')
    assert.equal(replayOf(m.tree).cursor, 1)
    assert.equal(replayOf(m.tree).playing, false)  // manual step pauses auto-play
    await click('replay-back')
    assert.equal(replayOf(m.tree).cursor, 0)
    await click('replay-end')
    assert.equal(replayOf(m.tree).cursor, 5)
    await click('replay-start')
    assert.equal(replayOf(m.tree).cursor, 0)
    await click('replay-play')
    assert.equal(replayOf(m.tree).playing, true)
    await click('replay-live')
    assert.equal(replayOf(m.tree).mode, 'live')
    assert.equal(replayOf(m.tree).playing, false)
    assert.equal(pendingDelays(m.win).length, 0)   // Live schedules no replay timer
    m.rt.unmount()
  })

  await test('PANE-11 component: speed selector changes the auto-play timer interval (1400/700/350/175)', async () => {
    const m = await mount()
    let g = await openGraph(m)
    const select = findByKey(g.tree, 'replay-speed')
    assert.deepEqual(select.props.children.map((o) => o.props.value), ['0.5', '1', '2', '4'])
    findByKey(g.tree, 'replay-play').props.onClick()
    m.tree = await renderPane(m.comp, m.rt, m.win)
    for (const [speed, expected] of [['0.5', 1400], ['1', 700], ['2', 350], ['4', 175]]) {
      g = renderGraphTab(m.tree)
      findByKey(g.tree, 'replay-speed').props.onChange({ target: { value: speed } })
      m.tree = await renderPane(m.comp, m.rt, m.win)
      assert.equal(replayOf(m.tree).speed, Number(speed))
      assert.deepEqual(pendingDelays(m.win), [expected], `speed ${speed}× schedules ${expected}ms`)
    }
    m.rt.unmount()
  })

  await test('PANE-11 component: pacing toggle drives real-time delays through the scheduler (cap 5000 / floor 150)', async () => {
    const m = await mount()
    let g = await openGraph(m)
    assert.equal(findByKey(g.tree, 'replay-pacing').props.children, 'Pacing: fixed')
    const seek = async (value) => {
      g = renderGraphTab(m.tree)
      findByKey(g.tree, 'replay-scrubber').props.onChange({ target: { value } })
      m.tree = await renderPane(m.comp, m.rt, m.win)
    }
    const play = async () => {
      g = renderGraphTab(m.tree)
      findByKey(g.tree, 'replay-play').props.onClick()
      m.tree = await renderPane(m.comp, m.rt, m.win)
    }
    await seek('1')
    await play()
    g = renderGraphTab(m.tree)
    findByKey(g.tree, 'replay-pacing').props.onClick()   // fixed -> realtime
    m.tree = await renderPane(m.comp, m.rt, m.win)
    g = renderGraphTab(m.tree)
    assert.equal(findByKey(g.tree, 'replay-pacing').props.children, 'Pacing: real')
    assert.equal(replayOf(m.tree).pacing, 'realtime')
    assert.deepEqual(pendingDelays(m.win), [2000])       // gap seq1->seq2 = 2s at 1×
    // 2× halves the real-time gap
    findByKey(g.tree, 'replay-speed').props.onChange({ target: { value: '2' } })
    m.tree = await renderPane(m.comp, m.rt, m.win)
    assert.deepEqual(pendingDelays(m.win), [1000])
    // 10s gap caps at 5000ms; 50ms gap floors at 150ms
    await seek('2')
    await play()
    assert.deepEqual(pendingDelays(m.win), [5000])
    await seek('3')
    await play()
    assert.deepEqual(pendingDelays(m.win), [150])
    m.rt.unmount()
  })

  await test('PANE-11 component: auto-play advances one post per tick and auto-pauses at the end', async () => {
    const m = await mount()
    let g = await openGraph(m)
    findByKey(g.tree, 'replay-scrubber').props.onChange({ target: { value: '0' } })
    m.tree = await renderPane(m.comp, m.rt, m.win)
    g = renderGraphTab(m.tree)
    findByKey(g.tree, 'replay-play').props.onClick()
    m.tree = await renderPane(m.comp, m.rt, m.win)
    assert.deepEqual(pendingDelays(m.win), [700])
    const firstId = [...m.win.__timeouts.keys()][0]
    m.win.__fire(firstId)                          // one tick: cursor 0 -> 1
    m.tree = await renderPane(m.comp, m.rt, m.win)
    assert.equal(replayOf(m.tree).cursor, 1)
    assert.equal(replayOf(m.tree).playing, true)
    assert.deepEqual(pendingDelays(m.win), [700])  // next tick re-armed
    // jump to the last post and let the final tick land
    g = renderGraphTab(m.tree)
    findByKey(g.tree, 'replay-scrubber').props.onChange({ target: { value: '4' } })
    m.tree = await renderPane(m.comp, m.rt, m.win)
    g = renderGraphTab(m.tree)
    findByKey(g.tree, 'replay-play').props.onClick()
    m.tree = await renderPane(m.comp, m.rt, m.win)
    const lastId = [...m.win.__timeouts.keys()][0]
    m.win.__fire(lastId)
    m.tree = await renderPane(m.comp, m.rt, m.win)
    assert.equal(replayOf(m.tree).cursor, 5)
    assert.equal(replayOf(m.tree).playing, false)  // auto-pause at end
    assert.deepEqual(pendingDelays(m.win), [])     // no timer re-armed at end
    m.rt.unmount()
  })

  await test('PANE-11 component: no auto-play timer while paused / live / off-graph / at end', async () => {
    const m = await mount()
    let g = await openGraph(m)
    const setReplay = (patch) => {
      findByKey(m.tree, 'graph').props.onReplay((r) => ({ ...r, ...patch }))
    }
    const settle = async () => { m.tree = await renderPane(m.comp, m.rt, m.win) }
    // playing in replay mode on the graph tab: exactly one timer
    setReplay({ mode: 'replay', cursor: 0, playing: true })
    await settle()
    assert.deepEqual(pendingDelays(m.win), [700])
    // paused
    setReplay({ playing: false })
    await settle()
    assert.deepEqual(pendingDelays(m.win), [])
    // live mode never auto-plays
    setReplay({ mode: 'live', playing: true })
    await settle()
    assert.deepEqual(pendingDelays(m.win), [])
    // at end: nothing left to step
    setReplay({ mode: 'replay', cursor: 5, playing: true })
    await settle()
    assert.deepEqual(pendingDelays(m.win), [])
    // off the graph tab the replay timer is torn down
    setReplay({ cursor: 0 })
    await settle()
    assert.deepEqual(pendingDelays(m.win), [700])
    findByKey(m.tree, 'tabbar').props.onSelect('board')
    await settle()
    assert.deepEqual(pendingDelays(m.win), [])
    m.rt.unmount()
  })

  await test('PANE-11 component: reduced motion disables auto-play; a stopped swarm is replayable (UXD-3)', async () => {
    // reduced motion: Play disabled, no timer, no motion
    const rm = await mount({ reduced: true })
    const g = await openGraph(rm)
    assert.equal(findByKey(g.tree, 'replay-play').props.disabled, true, 'play button disabled under reduced motion')
    findByKey(rm.tree, 'graph').props.onReplay((r) => ({ ...r, mode: 'replay', cursor: 0, playing: true }))
    rm.tree = await renderPane(rm.comp, rm.rt, rm.win)
    assert.deepEqual(pendingDelays(rm.win), [], 'no auto-play timer under reduced motion')
    const g2 = renderGraphTab(rm.tree)
    assert.equal(g2.props.animationEnabled, false)
    const svg = findByKey(g2.tree, 'graph-svg')
    assert.ok(!svg.props.model.edges.some((e) => e.flowing), 'no flowing edges while guarded')
    rm.rt.unmount()

    // stopped swarm: Play is enabled and auto-play schedules (UXD-3); the
    // animator's idle rule still keeps live motion at zero (animationEnabled false)
    const st = await mount({ status: 'stopped' })
    const sg = await openGraph(st)
    assert.equal(findByKey(sg.tree, 'replay-play').props.disabled, false, 'stopped swarm is replayable')
    findByKey(sg.tree, 'replay-play').props.onClick()
    st.tree = await renderPane(st.comp, st.rt, st.win)
    assert.equal(replayOf(st.tree).playing, true)
    assert.deepEqual(pendingDelays(st.win), [700], 'auto-play timer armed on a stopped swarm')
    const gs = renderGraphTab(st.tree)
    assert.equal(gs.props.animationEnabled, false, 'idle swarm renders zero live animation')
    const svgS = findByKey(gs.tree, 'graph-svg')
    assert.ok(!svgS.props.model.edges.some((e) => e.flowing), 'no flowing edges on a stopped swarm')
    st.rt.unmount()
  })

  await test('PANE-11 component: stepping out of Live seeds the cursor at the latest post (UXD-4)', async () => {
    const m = await mount()
    let g = await openGraph(m)
    assert.equal(g.props.replay.mode, 'live')
    assert.equal(findByKey(g.tree, 'replay-scrubber').props.value, 5)
    findByKey(g.tree, 'replay-back').props.onClick()
    m.tree = await renderPane(m.comp, m.rt, m.win)
    assert.equal(replayOf(m.tree).mode, 'replay')
    assert.equal(replayOf(m.tree).cursor, 4)   // total - 1, not 0
    assert.equal(replayOf(m.tree).playing, false)
    // forward step from Live seeds at total (stays at the end, not post 1)
    findByKey(m.tree, 'graph').props.onReplay((r) => ({ ...r, mode: 'live', cursor: 0, playing: false }))
    m.tree = await renderPane(m.comp, m.rt, m.win)
    g = renderGraphTab(m.tree)
    findByKey(g.tree, 'replay-forward').props.onClick()
    m.tree = await renderPane(m.comp, m.rt, m.win)
    assert.equal(replayOf(m.tree).mode, 'replay')
    assert.equal(replayOf(m.tree).cursor, 5)
    m.rt.unmount()
  })

  await test('PANE-11 component: scrubber seeks/clamps/pauses; status and metadata lines are honest', async () => {
    const m = await mount()
    let g = await openGraph(m)
    const scrubber = findByKey(g.tree, 'replay-scrubber')
    assert.equal(scrubber.props.type, 'range')
    assert.equal(scrubber.props.min, 0)
    assert.equal(scrubber.props.max, 5)
    assert.equal(scrubber.props.step, 1)
    const seek = async (value) => {
      g = renderGraphTab(m.tree)
      findByKey(g.tree, 'replay-scrubber').props.onChange({ target: { value } })
      m.tree = await renderPane(m.comp, m.rt, m.win)
      g = renderGraphTab(m.tree)
    }
    await seek('3')
    assert.deepEqual(replayOf(m.tree), { mode: 'replay', cursor: 3, playing: false, speed: 1, pacing: 'fixed' })
    assert.equal(findByKey(g.tree, 'replay-scrubber').props.value, 3)
    const model = findByKey(g.tree, 'graph-svg').props.model
    assert.equal(findByKey(g.tree, 'graph-status').props.children, `Replay · post 3/5 · ${model.renderedCount} edges`)
    assert.equal(model.renderedCount, model.edges.length)
    assert.equal(model.renderedCount, 3)           // cumulative edges at seq 3
    assert.equal(findByKey(g.tree, 'graph-meta').props.children, replayMeta(cPosts).label)
    assert.equal(findByKey(g.tree, 'graph-meta').props.children, '5 posts over 0m 13s')
    // current-post preview follows the cursor
    assert.ok(findByKey(g.tree, 'replay-post'), 'current post preview present at cursor 3')
    await seek('999')
    assert.equal(replayOf(m.tree).cursor, 5)       // over-range clamps to total
    await seek('-2')
    assert.equal(replayOf(m.tree).cursor, 0)       // under-range clamps to 0
    assert.equal(findByKey(g.tree, 'replay-post'), null)  // no preview at start
    m.rt.unmount()
  })

  await test('PANE-11 component: unmount tears down the replay timer, poll interval and animator ticker', async () => {
    const m = await mount()
    const g = await openGraph(m)
    findByKey(g.tree, 'replay-play').props.onClick()
    m.tree = await renderPane(m.comp, m.rt, m.win)
    assert.deepEqual(pendingDelays(m.win), [700])
    assert.ok(m.win.__intervals.size >= 1, 'board poll interval armed')
    assert.ok(globalIntervals.size >= 1, 'animator ticker armed for the running swarm')
    m.rt.unmount()
    assert.deepEqual(pendingDelays(m.win), [])
    assert.equal(m.win.__intervals.size, 0)
    assert.equal(globalIntervals.size, 0)
  })
} finally {
  globalThis.setInterval = realSetInterval
  globalThis.clearInterval = realClearInterval
  delete globalThis.__hsReplayRuntime
  delete globalThis.window
  await cleanup()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} tests passed`)
if (failed.length) {
  console.error(`${failed.length} FAILED`)
  process.exit(1)
}
