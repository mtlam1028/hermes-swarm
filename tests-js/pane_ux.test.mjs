// Wave-2 UX tests (UXD-1, UXD-5, UXD-7, UXD-9, UXD-3/4, P4).
//
// Scope and honesty:
//   - Imports the real committed bytes of desktop/plugin.js through the same
//     minimal public-SDK stubs as the other suites (copy into a temp dir, stub
//     node_modules, dynamic import).
//   - Exercises the new pure helpers and the real SwarmPane / tab components
//     driven by a tiny stateful hook runtime + fake window timers. No Electron
//     or browser pixel render is claimed.
//   - Only public SDK doors are used (host.openSession, ctx.rest).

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
  const work = await mkdtemp(join(tmpdir(), 'hermes-swarm-ux-'))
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
      export const host = {
        notify: () => {},
        openSession: (id, opts) => { (globalThis.__hsOpenSession ||= []).push({ id, opts }) }
      }
      export const useValue = () => undefined
      export const atom = (v) => ({ get: () => v, set: () => {} })
    `
  })
  await stub('react', {
    'index.js': `
      const fallback = {
        useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
        useEffect: () => {}
      }
      const rt = () => globalThis.__hsUxRuntime || fallback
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

const { mod, cleanup } = await loadDesktopPlugin()
const {
  ACTIVITY_BUFFER_CAP, buildDurableActivity, buildActivityFeed, eventActivityText,
  eventKindClass, eventsForMember, filterBoardPosts, deriveBoardView,
  deriveMembersView, memberRow, memberStateLabel, pickDefaultSwarm,
  swarmPickerLabel, swarmOptionList
} = mod

// ---- fixtures ---------------------------------------------------------------
const swarmA = { id: 'sw-a', task: 'build the pane', status: 'running', session_id: 'sess-a', created_at: 2, updated_at: 2 }
const swarmB = { id: 'sw-b', task: 'older stopped task', status: 'stopped', session_id: 'sess-b', created_at: 1, updated_at: 1 }

const roster = [
  { name: 'fix-1', role: 'worker', state: 'active', grp: 'fix', model_pin: '', worktree_mode: 'share', branch: '', brief: 'own the pane', owns: 'desktop/plugin.js', avoid: 'hermes_swarm/', done_when: 'green tests', child_session_id: 'child-sess-1' },
  { name: 'fix-2', role: 'worker', state: 'waiting', grp: 'fix', model_pin: '', worktree_mode: 'share', branch: '', brief: 'audit replay', owns: '', avoid: '', done_when: '' },
  { name: 'old-1', role: 'worker', state: 'stopped', grp: '', model_pin: '', worktree_mode: 'share', branch: '' }
]

const posts = [
  { seq: 1, author: 'coordinator', text: 'go @fix-1 and see #3', mentions: ['fix-1'], created_at: 100 },
  { seq: 2, author: 'fix-1', text: 'done @coordinator', mentions: ['coordinator'], created_at: 101 },
  { seq: 3, author: 'coordinator', text: 'note @fix-2', mentions: ['fix-2'], created_at: 102 }
]

const events = [
  { id: 5, member: 'fix-1', kind: 'relay:wake', detail: '', created_at: 105 },
  { id: 7, member: 'fix-1', kind: 'relay:steer', detail: '', created_at: 107 },
  { id: 9, member: '', kind: 'dispatch:ok', detail: 'mode=pool names=fix-1,fix-2', created_at: 109 },
  { id: 11, member: 'fix-1', kind: 'state:active->waiting', detail: '', created_at: 111 }
]

function boardFor(swarm, extra = {}) {
  return {
    available: true,
    swarms: [swarmB, swarmA],
    swarm,
    roster,
    posts,
    mentions: [{ edge: 'coordinator -> @fix-1', count: 1 }],
    events,
    pending: [],
    pending_deliveries: 0,
    ...extra
  }
}

// ---- component harness ------------------------------------------------------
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
    __intervals: intervals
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
function collect(tree, pred) {
  const out = []
  for (const n of walk(tree)) if (pred(n)) out.push(n)
  return out
}
function textOf(node) {
  if (node == null) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return textOf(node.props && node.props.children)
  return ''
}
async function renderPane(comp, rt, win) {
  globalThis.__hsUxRuntime = rt
  globalThis.window = win
  let tree
  for (let pass = 0; pass < 60; pass++) {
    rt.cursor = 0
    rt.effectCursor = 0
    rt.dirty = false
    rt.renders++
    tree = comp()
    for (let k = 0; k < 10; k++) await Promise.resolve()
    if (!rt.dirty) break
  }
  globalThis.__hsUxRuntime = null
  return tree
}
// Expand a function-component element from the pane tree with its own hooks.
function expand(el) {
  assert.ok(el && typeof el.type === 'function', 'component element present')
  const rt = makeRuntime()
  globalThis.__hsUxRuntime = rt
  try {
    return { tree: el.type(el.props), props: el.props, rt }
  } finally {
    globalThis.__hsUxRuntime = null
  }
}

const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
const globalIntervals = new Map()
let globalTimerId = 200000

async function mount({ reduced = false } = {}) {
  const win = makeFakeWindow(reduced)
  const calls = []
  const rest = async (path) => {
    calls.push(path)
    if (/swarm=sw-b/.test(path)) return boardFor(swarmB)
    if (/swarm=sw-a/.test(path)) return boardFor(swarmA)
    return boardFor(swarmB)   // backend default would pick swarms[0] = swB (newest stopped)
  }
  let registered = null
  mod.default.register({ rest, register: (d) => { registered = d } })
  const comp = registered.render().type
  const rt = makeRuntime()
  const tree = await renderPane(comp, rt, win)
  assert.ok(findByKey(tree, 'tabbar'), 'pane mounted past the loading state')
  return { win, rt, comp, tree, calls }
}

try {
  // ===========================================================================
  // Pure logic
  // ===========================================================================
  await test('UXD-1: durable activity rows are seeded from /board events (non-empty on load), newest first, one row per event', () => {
    const rows = buildDurableActivity(events)
    assert.equal(rows.length, 4)
    assert.deepEqual(rows.map((r) => r.eventId), [11, 9, 7, 5])
    assert.equal(rows[0].id, 'evt-11')
    assert.equal(rows[0].time, 111000)      // created_at seconds -> ms
    assert.equal(rows[1].text, 'dispatch → @fix-1 @fix-2')
    assert.equal(rows[2].text, 'steer @fix-1')
    assert.equal(rows[3].kindClass, 'hs-transition-text-woke')
    // duplicate ids collapse; cap respected; bad input tolerated
    const dup = buildDurableActivity([...events, { id: 7, member: 'fix-1', kind: 'relay:steer', created_at: 107 }])
    assert.equal(dup.length, 4)
    assert.equal(buildDurableActivity(events, 2).length, 2)
    assert.deepEqual(buildDurableActivity(null), [])
    assert.ok(ACTIVITY_BUFFER_CAP >= 50)
  })

  await test('UXD-1/6: buildActivityFeed prints one row per event (ring+packet deduped) while keeping distinct events', () => {
    const cues = [
      { id: 'r1', cue: 'ring', ringKind: 'woke', kind: 'relay:wake', member: 'mem', detail: '', at: 200, eventId: 2 },
      { id: 'p1', cue: 'packet', flowKind: 'wake', kind: 'relay:wake', member: 'mem', detail: '', at: 200, eventId: 2 },
      { id: 'p2', cue: 'packet', flowKind: 'steer', kind: 'relay:steer', member: 'mem', detail: '', at: 100, eventId: 1 }
    ]
    const feed = buildActivityFeed({ eventCues: cues })
    assert.equal(feed.length, 2)
    assert.equal(feed[0].id, 'r1')          // ring cue wins for event 2
    assert.equal(feed[0].kindClass, 'hs-transition-text-woke')
    assert.equal(feed[1].kindClass, 'hs-transition-text-flow')
  })

  await test('UXD-6: eventActivityText adds human phrases for common machine kinds', () => {
    assert.equal(eventActivityText({ kind: 'child:stopped', member: 'mem', detail: 'status=completed post=3' }), '@mem stopped · status=completed post=3')
    assert.equal(eventActivityText({ kind: 'relay:action_issued', member: 'mem', detail: 'continue post #4' }), 'asked @mem to continue · continue post #4')
    assert.ok(eventActivityText({ kind: 'hop_cap_escalated', member: 'mem' }).includes('hop cap'))
    assert.ok(eventActivityText({ kind: 'monitor:nudge', member: 'monitor' }).includes('@monitor'))
    assert.ok(eventActivityText({ kind: 'seam:delegate_nested_unavailable', member: 'mem' }).includes('handoff refused'))
    assert.equal(eventKindClass('relay:steer'), 'hs-transition-text-steered')
    assert.equal(eventKindClass('land:ok'), 'hs-transition-text-land')
    assert.equal(eventKindClass('weird:thing'), 'hs-transition-text-note')
  })

  await test('UXD-7: board filters support a #seq post ref and member scope together with deriveBoardView', () => {
    assert.deepEqual(filterBoardPosts(posts, { postSeq: 3 }).map((p) => p.seq), [3])
    assert.deepEqual(filterBoardPosts(posts, { postSeq: 2, member: 'fix-1' }).map((p) => p.seq), [2])
    assert.deepEqual(filterBoardPosts(posts, { postSeq: 2, member: 'fix-2' }).map((p) => p.seq), [])
    const view = deriveBoardView(posts, { postSeq: 3 })
    assert.deepEqual(view.posts.map((p) => p.seq), [3])
    assert.equal(view.postRef, 3)
  })

  await test('UXD-9: member rows carry avoid/child_session_id and a text state label; coordinator state follows swarm status', () => {
    const row = memberRow(roster[0], posts)
    assert.equal(row.avoid, 'hermes_swarm/')
    assert.equal(row.child_session_id, 'child-sess-1')
    assert.equal(memberRow(roster[1], posts).child_session_id, '')
    assert.equal(memberStateLabel('active'), 'working')
    assert.equal(memberStateLabel('waiting'), 'standing by')
    assert.equal(memberStateLabel('stopped'), 'stopped')
    assert.equal(memberStateLabel('killed'), 'killed')
    assert.equal(memberStateLabel('blocked'), 'blocked')
    const running = deriveMembersView(roster, posts, { swarmStatus: 'running' })
    assert.equal(running.coordinator.state, 'active')
    const stopped = deriveMembersView(roster, posts, { swarmStatus: 'stopped' })
    assert.equal(stopped.coordinator.state, 'stopped')
    const legacy = deriveMembersView(roster, posts, {})
    assert.equal(legacy.coordinator.state, 'active')   // old callers without swarmStatus keep parity
  })

  await test('UXD-5: swarm picker helpers default to the newest running swarm and label entries', () => {
    assert.equal(pickDefaultSwarm([swarmB, swarmA]).id, 'sw-a')
    assert.equal(pickDefaultSwarm([swarmB]).id, 'sw-b')
    assert.equal(pickDefaultSwarm([]), null)
    assert.equal(swarmPickerLabel(swarmA), 'sw-a · running — build the pane')
    assert.deepEqual(swarmOptionList([swarmA, swarmB], swarmA).map((s) => s.id), ['sw-a', 'sw-b'])
    assert.deepEqual(swarmOptionList(undefined, swarmA).map((s) => s.id), ['sw-a'])
  })

  await test('P4: eventsForMember selects a member trail in time order', () => {
    const trail = eventsForMember(events, 'fix-1')
    assert.deepEqual(trail.map((e) => e.id), [5, 7, 11])
    assert.deepEqual(eventsForMember(events, 'nobody'), [])
    assert.equal(eventsForMember(null, 'fix-1').length, 0)
  })

  // ===========================================================================
  // Component level
  // ===========================================================================
  globalThis.setInterval = (fn, ms) => { const id = ++globalTimerId; globalIntervals.set(id, { fn, ms }); return id }
  globalThis.clearInterval = (id) => { globalIntervals.delete(id) }

  await test('UXD-1 component: activity strip renders event text on first paint (durable, not empty)', async () => {
    const m = await mount()
    const activity = findByKey(m.tree, 'activity')
    assert.ok(activity, 'activity strip rendered')
    const rows = collect(activity, (el) => typeof el.props.className === 'string' && el.props.className.includes('hs-swarm-activity-item'))
    assert.equal(rows.length, 4)
    const text = rows.map((r) => textOf(r)).join(' | ')
    assert.ok(text.includes('wake @fix-1'))
    assert.ok(text.includes('dispatch → @fix-1 @fix-2'))
    assert.ok(text.includes('steer @fix-1'))
    // wake/steer/dispatch appear exactly once each (no ring+packet duplicates)
    assert.equal((text.match(/wake @fix-1/g) || []).length, 1)
    assert.equal((text.match(/steer @fix-1/g) || []).length, 1)
    assert.equal((text.match(/dispatch →/g) || []).length, 1)
    assert.equal(findByKey(activity, 'activity-empty'), null)
    m.rt.unmount()
  })

  await test('UXD-1 component: activity keeps more than 8 rows behind a +N more affordance', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, member: 'fix-1', kind: 'relay:wake', detail: '', created_at: 100 + i }))
    const win = makeFakeWindow(false)
    let registered = null
    mod.default.register({ rest: async () => boardFor(swarmA, { events: many, swarms: [swarmA] }), register: (d) => { registered = d } })
    const comp = registered.render().type
    const rt = makeRuntime()
    let tree = await renderPane(comp, rt, win)
    const activity = findByKey(tree, 'activity')
    const rows = collect(activity, (el) => typeof el.props.className === 'string' && el.props.className.includes('hs-swarm-activity-item'))
    assert.equal(rows.length, 8)
    const more = findByKey(activity, 'activity-more')
    assert.ok(more && String(more.props.children).includes('+4 more'))
    more.props.onClick()
    tree = await renderPane(comp, rt, win)
    const rows2 = collect(findByKey(tree, 'activity'), (el) => typeof el.props.className === 'string' && el.props.className.includes('hs-swarm-activity-item'))
    assert.equal(rows2.length, 12)
    rt.unmount()
  })

  await test('UXD-5 component: header picker defaults to newest running swarm, sends ?swarm=, switches swarms', async () => {
    const m = await mount()
    // first response was sw-b (newest, stopped) but the pane re-fetched sw-a (running)
    assert.ok(m.calls.some((p) => p.includes('swarm=sw-a')), 'auto-selected newest running swarm with ?swarm=')
    const picker = findByKey(m.tree, 'swarm-picker')
    assert.ok(picker, 'swarm picker rendered')
    assert.equal(picker.props.value, 'sw-a')
    assert.deepEqual(picker.props.children.map((o) => o.props.value), ['sw-b', 'sw-a'])
    assert.ok(picker.props.children[1].props.children.includes('build the pane'))
    assert.equal(findByKey(m.tree, 'swarm-status').props.children, 'running')
    assert.equal(findByKey(m.tree, 'task').props.children, 'build the pane')
    // selecting sw-b refetches with ?swarm=sw-b and updates the header
    picker.props.onChange({ target: { value: 'sw-b' } })
    m.tree = await renderPane(m.comp, m.rt, m.win)
    assert.ok(m.calls.some((p) => p.includes('swarm=sw-b')), 'selection polled with ?swarm=sw-b')
    assert.equal(findByKey(m.tree, 'swarm-status').props.children, 'stopped')
    assert.equal(findByKey(m.tree, 'task').props.children, 'older stopped task')
    assert.equal(findByKey(m.tree, 'swarm-picker').props.value, 'sw-b')
    m.rt.unmount()
  })

  await test('UXD-7 component: member row click opens host.openSession(child_session_id || swarm.session_id)', async () => {
    globalThis.__hsOpenSession = []
    const m = await mount()
    findByKey(m.tree, 'tabbar').props.onSelect('members')
    m.tree = await renderPane(m.comp, m.rt, m.win)
    const members = expand(findByKey(m.tree, 'members'))
    const row1 = findByKey(members.tree, 'fix-1')
    assert.equal(typeof row1.props.onOpen, 'function')
    const row1View = expand(row1)
    assert.equal(row1View.tree.props.role, 'button')
    row1View.tree.props.onClick()
    const row2 = findByKey(members.tree, 'fix-2')
    expand(row2).tree.props.onClick()
    assert.deepEqual(globalThis.__hsOpenSession, [
      { id: 'child-sess-1', opts: { intent: 'tab' } },
      { id: 'sess-a', opts: { intent: 'tab' } }   // fallback to swarm.session_id
    ])
    m.rt.unmount()
  })

  await test('UXD-9 component: Members renders avoid chip, state text and real coordinator state on a stopped swarm', async () => {
    const win = makeFakeWindow(false)
    let registered = null
    mod.default.register({ rest: async () => boardFor(swarmB, { swarms: [swarmB, swarmA] }), register: (d) => { registered = d } })
    const comp = registered.render().type
    const rt = makeRuntime()
    let tree = await renderPane(comp, rt, win)
    findByKey(tree, 'tabbar').props.onSelect('members')
    tree = await renderPane(comp, rt, win)
    const members = expand(findByKey(tree, 'members'))
    const row1El = findByKey(members.tree, 'fix-1')
    const row1 = expand(row1El)   // MemberRowView uses no hooks
    const rowText = textOf(row1.tree)
    assert.ok(rowText.includes('avoid: hermes_swarm/'), 'avoid metadata rendered')
    assert.ok(rowText.includes('working'), 'state text label (active) rendered')
    const coordEl = findByKey(members.tree, 'coordinator')
    assert.equal(coordEl.props.row.state, 'stopped', 'coordinator state derived from stopped swarm')
    const coord = expand(coordEl)
    assert.ok(textOf(coord.tree).includes('stopped'))
    rt.unmount()
  })

  await test('UXD-7 component: mention/#seq chips and graph nodes filter the Board with a clearable chip', async () => {
    const m = await mount()
    // --- board: click @fix-1 mention chip in a post body
    let board = expand(findByKey(m.tree, 'board'))
    let bodyEl = findByKey(board.tree, 'body')
    // PostBody uses no hooks; render it directly
    const bodyTree = bodyEl.type(bodyEl.props)
    const mentionBtn = collect(bodyTree, (el) => el.type === 'button' && String(el.props.className).includes('hs-chip-mention'))[0]
    assert.ok(mentionBtn, '@mention chip is a button')
    mentionBtn.props.onClick()
    m.tree = await renderPane(m.comp, m.rt, m.win)
    board = expand(findByKey(m.tree, 'board'))
    let chip = findByKey(board.tree, 'filter-chip-member')
    assert.ok(chip, 'clearable member filter chip rendered')
    assert.equal(chip.props.children, '@fix-1 ×')
    assert.equal(findByKey(board.tree, 'board-member').props.value, 'fix-1')
    // clear
    chip.props.onClick()
    m.tree = await renderPane(m.comp, m.rt, m.win)
    board = expand(findByKey(m.tree, 'board'))
    assert.equal(findByKey(board.tree, 'board-filter-chips'), null)
    // --- board: click #3 ref chip
    bodyEl = findByKey(board.tree, 'body')
    const bodyTree2 = bodyEl.type(bodyEl.props)
    const refBtn = collect(bodyTree2, (el) => el.type === 'button' && String(el.props.className).includes('hs-chip-ref'))[0]
    assert.ok(refBtn, '#seq chip is a button')
    refBtn.props.onClick()
    m.tree = await renderPane(m.comp, m.rt, m.win)
    board = expand(findByKey(m.tree, 'board'))
    chip = findByKey(board.tree, 'filter-chip-post')
    assert.ok(chip, 'clearable post filter chip rendered')
    assert.equal(chip.props.children, '#3 ×')
    const postRows = collect(board.tree, (el) => el.props.className === 'hs-swarm-post' || String(el.props.className).startsWith('hs-swarm-post '))
    assert.equal(postRows.length, 1)
    chip.props.onClick()
    m.tree = await renderPane(m.comp, m.rt, m.win)
    // --- graph: click a node -> switches to Board with the member filter
    findByKey(m.tree, 'tabbar').props.onSelect('graph')
    m.tree = await renderPane(m.comp, m.rt, m.win)
    const graph = expand(findByKey(m.tree, 'graph'))
    const svgEl = findByKey(graph.tree, 'graph-svg')
    const svgTree = svgEl.type(svgEl.props)
    const gnode = findByKey(svgTree, 'gnode-fix-1')
    assert.ok(typeof gnode.props.onClick === 'function', 'graph node clickable')
    gnode.props.onClick()
    m.tree = await renderPane(m.comp, m.rt, m.win)
    assert.ok(findByKey(m.tree, 'board'), 'clicking a graph node jumps to the Board tab')
    board = expand(findByKey(m.tree, 'board'))
    assert.equal(findByKey(board.tree, 'filter-chip-member').props.children, '@fix-1 ×')
    m.rt.unmount()
  })

  await test('P4 component: member row exposes Worked for · N steps trail', async () => {
    const m = await mount()
    findByKey(m.tree, 'tabbar').props.onSelect('members')
    m.tree = await renderPane(m.comp, m.rt, m.win)
    const members = expand(findByKey(m.tree, 'members'))
    const row1El = findByKey(members.tree, 'fix-1')
    assert.equal(row1El.props.workedCount, 3)
    const row1 = expand(row1El)
    const toggle = findByKey(row1.tree, 'worked-toggle')
    assert.ok(toggle && textOf(toggle).includes('Worked for · 3 steps'))
    m.rt.unmount()
  })
} finally {
  globalThis.setInterval = realSetInterval
  globalThis.clearInterval = realClearInterval
  delete globalThis.__hsUxRuntime
  delete globalThis.window
  delete globalThis.__hsOpenSession
  await cleanup()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} tests passed`)
if (failed.length) {
  console.error(`${failed.length} FAILED`)
  process.exit(1)
}
