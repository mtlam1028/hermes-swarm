// Pure-logic tests for the PANE-14 responsive-sizing fix (container-driven layout).
//
// Scope and honesty:
//   - Imports the real committed bytes of desktop/plugin.js through the same
//     minimal public-SDK stubs as the other suites and exercises the NEW pure
//     helpers behind the resize acceptance criteria: stageGeometry,
//     createResizeController, geometry-threaded buildStageLayout /
//     buildStageChildren / deriveGraphView / GraphSVG / SwarmStage / GraphTab.
//   - Pixel/render gates (stage fills its container at 320/480/700/1000px pane
//     widths, flow-dot distToEdge 0, labelOverlaps [], no letterbox gaps >8px)
//     are verified empirically by the Playwright resize probe
//     (scratch/resize/probe.mjs) against real swarm fixtures; this suite covers
//     the testable pure core. No Electron/browser pixel render is claimed here.
//
// Item map:
//   PANE-14.1 stageGeometry: measured width drives viewBox + coordinate space;
//             min floors (PANE-1 never collapses), max height cap, legacy
//             240x200 equivalence at the legacy size.
//   PANE-14.2 layout re-computation: buildStageLayout / buildStageChildren /
//             deriveGraphView re-lay out nodes at the measured size; dots stay
//             exactly on edges (cx/cy=0, offsetPath == edge endpoints); unborn
//             dashed staging arcs, user ingress and coordinator center follow.
//   PANE-14.3 createResizeController: immediate measure, rAF throttling,
//             change dedup, ResizeObserver teardown, window-resize fallback,
//             dispose cancels pending frames (no leaks).
//   PANE-14.4 component wiring: SwarmStage / GraphTab measure their wrappers
//             via effect, drive viewBox + explicit height, and dispose the
//             controller on unmount (tab change / stop).
//   PANE-14.5 invariants preserved: PANE-1 stage CSS byte-identical,
//             reduced-motion block intact, registration contract intact,
//             resize adds no animation timers.

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, copyFile, rm, readFile } from 'node:fs/promises'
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
  const work = await mkdtemp(join(tmpdir(), 'hermes-swarm-resize-'))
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
  await stub('react', {
    'index.js': `
      export const useEffect = (fn, deps) => { (globalThis.__resizeEffects ||= []).push({ fn, deps }) }
      export const useState = (v) => {
        const init = typeof v === 'function' ? v() : v
        const value = (init && typeof init === 'object' && 'width' in init && 'height' in init && globalThis.__resizeSize)
          ? globalThis.__resizeSize
          : init
        return [value, (next) => { (globalThis.__resizeSetCalls ||= []).push(next) }]
      }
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

function makeRoster(names) {
  return names.map((name, i) => ({
    name, role: i === 0 ? 'worker' : 'worker',
    state: i % 3 === 0 ? 'active' : (i % 3 === 1 ? 'waiting' : 'stopped'),
    grp: '', model_pin: '', worktree_mode: 'share', branch: ''
  }))
}
function makeBoard(overrides = {}) {
  const swarm = { id: 'sw-1', task: 't', status: 'running', conv_key: 'c', session_id: 's', created_at: 100, updated_at: 100, ...(overrides.swarm || {}) }
  return {
    available: true, swarms: [swarm], swarm,
    roster: overrides.roster || makeRoster(['fix-1', 'fix-2', 'fix-3']),
    posts: overrides.posts || [], mentions: overrides.mentions || [],
    pending_deliveries: overrides.pending_deliveries || 0,
    ...(overrides.events ? { events: overrides.events } : {}),
    ...(overrides.mention_targets ? { mention_targets: overrides.mention_targets } : {}),
    ...(overrides.reserved_names ? { reserved_names: overrides.reserved_names } : {})
  }
}

const { mod, cleanup } = await loadDesktopPlugin()
const {
  stageGeometry, createResizeController, STAGE_MIN_W, STAGE_MIN_H, STAGE_MAX_H, GRAPH_MAX_H,
  layoutSwarmNodes, buildStageLayout, buildStageChildren, pointFor, deriveGraphView,
  buildGraphRenderModel, deriveAnimationState, SwarmStage, GraphSVG, GraphTab
} = mod

// ---- fixtures ---------------------------------------------------------------

const ROSTER8 = makeRoster(['fix-1', 'fix-2', 'fix-3', 'fix-4', 'api-1', 'api-2', 'docs-1', 'verifier-1'])
const POSTS8 = [
  { seq: 1, author: 'coordinator', text: '@fix-1 @fix-2 split the work', mentions: ['fix-1', 'fix-2'], ts: 100 },
  { seq: 2, author: 'fix-1', text: '@coordinator starting parser', mentions: ['coordinator'], ts: 110 },
  { seq: 3, author: 'fix-2', text: '@fix-1 handoff ready', mentions: ['fix-1'], ts: 120 },
  { seq: 4, author: 'coordinator', text: '@api-1 @api-2 @docs-1 go', mentions: ['api-1', 'api-2', 'docs-1'], ts: 130 },
  { seq: 5, author: 'verifier-1', text: '@all checks green', mentions: ['all'], ts: 140 },
  { seq: 6, author: 'user', text: '@coordinator status?', mentions: ['coordinator'], ts: 150 },
  { seq: 7, author: 'coordinator', text: '@new-guy @late-1 dispatch wave 2', mentions: ['new-guy', 'late-1'], ts: 160 }
]
const MENTIONS8 = [
  { from: 'coordinator', to: 'fix-1' }, { from: 'coordinator', to: 'fix-2' },
  { from: 'fix-1', to: 'coordinator' }, { from: 'fix-2', to: 'fix-1' },
  { from: 'coordinator', to: 'api-1' }, { from: 'coordinator', to: 'api-2' },
  { from: 'coordinator', to: 'docs-1' }, { from: 'fix-3', to: 'verifier-1' }
]
function animWithFlows() {
  return {
    animationEnabled: true,
    edges: [
      { id: 'e1', seq: 1, from: 'coordinator', to: 'fix-1', kind: 'mention' },
      { id: 'e2', seq: 3, from: 'fix-2', to: 'fix-1', kind: 'mention' },
      { id: 'e3', seq: 5, from: 'verifier-1', to: 'all', kind: 'broadcast', count: 1 }
    ],
    flows: [
      { id: 'f1', seq: 1, from: 'coordinator', to: 'fix-1', kind: 'mention' },
      { id: 'f2', seq: 3, from: 'fix-2', to: 'fix-1', kind: 'wake' },
      { id: 'f3', seq: 7, from: 'coordinator', to: 'new-guy', kind: 'mention' },
      { id: 'f4', seq: 6, from: 'user', to: 'coordinator', kind: 'post' }
    ],
    transitions: [], eventCues: [], nodes: [], memberStates: {}
  }
}
function graphTabProps(overrides = {}) {
  return {
    posts: POSTS8, roster: ROSTER8, mentions: MENTIONS8,
    replay: { mode: 'live', cursor: 0, playing: false, speed: 1, pacing: 'fixed' },
    onReplay: () => {}, reducedMotion: false, flows: [], animationEnabled: true,
    swarmActive: true, hideInactive: false, onToggleHideInactive: () => {},
    expandAll: false, onToggleExpandAll: () => {}, mentionTargets: [], reservedNames: [],
    now: 1000, recencyAt: 0,
    ...overrides
  }
}
function findByKey(el, key) {
  if (Array.isArray(el)) {
    for (const k of el) {
      const hit = findByKey(k, key)
      if (hit) return hit
    }
    return null
  }
  if (!el || typeof el !== 'object') return null
  if (el.key === key) return el
  const kids = el.props && el.props.children
  const list = Array.isArray(kids) ? kids : (kids ? [kids] : [])
  for (const k of list) {
    const hit = findByKey(k, key)
    if (hit) return hit
  }
  return null
}
function collect(el, pred, out = []) {
  if (Array.isArray(el)) {
    for (const k of el) collect(k, pred, out)
    return out
  }
  if (!el || typeof el !== 'object') return out
  if (pred(el)) out.push(el)
  const kids = el.props && el.props.children
  const list = Array.isArray(kids) ? kids : (kids ? [kids] : [])
  for (const k of list) collect(k, pred, out)
  return out
}
function parseOffsetPath(style) {
  const m = /path\("([^"]+)"\)/.exec((style && style.offsetPath) || '')
  return m ? m[1] : null
}
function lineEndpoints(d) {
  const m = /^M\s+([\d.-]+)\s+([\d.-]+)\s+L\s+([\d.-]+)\s+([\d.-]+)$/.exec(d)
  return m ? { x1: +m[1], y1: +m[2], x2: +m[3], y2: +m[4] } : null
}

// ---- fake browser plumbing for controller / effect tests ---------------------

function makeFakeRaf() {
  const queue = new Map()
  let nextId = 1
  return {
    raf: (fn) => { const id = nextId++; queue.set(id, fn); return id },
    caf: (id) => queue.delete(id),
    runAll: () => { const fns = [...queue.values()]; queue.clear(); fns.forEach((fn) => fn()) },
    pending: () => queue.size
  }
}
function makeFakeRO() {
  class FakeRO {
    constructor(cb) { this.cb = cb; this.observed = []; this.disconnected = false; FakeRO.instances.push(this) }
    observe(el) { this.observed.push(el) }
    disconnect() { this.disconnected = true }
    fire() { this.cb([{ target: this.observed[0] }]) }
  }
  FakeRO.instances = []
  return FakeRO
}
function makeEl(width, height) {
  return { clientWidth: width, clientHeight: height }
}

// ---- PANE-14.1 stageGeometry --------------------------------------------------

await test('PANE-14.1: stageGeometry at the legacy size equals every legacy constant', () => {
  const g = stageGeometry(240, 200)
  assert.equal(g.width, 240)
  assert.equal(g.height, 200)
  assert.equal(g.cx, 120)
  assert.equal(g.cy, 98)
  assert.equal(g.rx, 82)
  assert.equal(g.ry, 66)
  assert.equal(g.stagingRx, 106)
  assert.equal(g.stagingRy, 82)
  assert.equal(g.haloRx, 92)
  assert.deepEqual(g.userIngress, { x: 24, y: 20 })
  assert.equal(g.viewBox, '0 0 240 200')
  // unmeasured first paint falls back to the same legacy space
  assert.deepEqual(stageGeometry(), g)
  assert.deepEqual(stageGeometry(0, 0), g)
})

await test('PANE-14.1: stageGeometry re-lays out with measured width (viewBox + coordinate space)', () => {
  const widths = [294, 454, 674, 974]
  let prevRx = 0
  for (const w of widths) {
    const g = stageGeometry(w)
    assert.equal(g.width, w)
    assert.equal(g.viewBox, `0 0 ${w} ${g.height}`)
    assert.equal(g.cx, w / 2)
    assert.ok(g.rx > prevRx, `ring radius must grow with width (${w})`)
    prevRx = g.rx
    assert.ok(g.height >= STAGE_MIN_H && g.height <= STAGE_MAX_H)
    // ring + staging stay inside the box with label margin
    assert.ok(g.cx + g.stagingRx <= w - 10)
    assert.ok(g.cy + g.stagingRy <= g.height - 10)
  }
})

await test('PANE-14.1: min floors keep PANE-1 (never collapses) and max height caps the stage', () => {
  const tiny = stageGeometry(40)
  assert.ok(tiny.width >= STAGE_MIN_W)
  assert.ok(tiny.height >= STAGE_MIN_H)
  const neg = stageGeometry(-5, -9)
  assert.ok(neg.width >= STAGE_MIN_W && neg.height >= STAGE_MIN_H)
  const nan = stageGeometry(Number.NaN)
  assert.equal(nan.width, 240)
  const wide = stageGeometry(2000)
  assert.equal(wide.height, STAGE_MAX_H)
  const graph = stageGeometry(2000, undefined, { maxHeight: GRAPH_MAX_H })
  assert.equal(graph.height, GRAPH_MAX_H)
  // explicit measured height is honored within the caps
  const tall = stageGeometry(400, 260)
  assert.equal(tall.height, 260)
  const over = stageGeometry(400, 9000)
  assert.equal(over.height, STAGE_MAX_H)
})

// ---- PANE-14.2 layout re-computation ------------------------------------------

await test('PANE-14.2: buildStageLayout default output is unchanged; legacy-size geometry is identical', () => {
  const board = makeBoard({ roster: ROSTER8, posts: POSTS8, mentions: MENTIONS8 })
  const base = buildStageLayout(ROSTER8, ['new-guy', 'late-1', 'user'], { ctx: null })
  assert.deepEqual(base.positions.coordinator, { x: 120, y: 98 })
  assert.deepEqual(base.positions.user, { x: 24, y: 20 })
  const ring = layoutSwarmNodes(ROSTER8)
  for (const item of ring) assert.deepEqual(base.positions[item.name], { x: item.x, y: item.y })
  const legacy = buildStageLayout(ROSTER8, ['new-guy', 'late-1', 'user'], { ctx: null, geometry: stageGeometry(240, 200) })
  assert.deepEqual(legacy.positions, base.positions)
  assert.deepEqual(legacy.kinds, base.kinds)
})

await test('PANE-14.2: buildStageLayout re-lays out at measured size; ingress/center follow geometry', () => {
  const g = stageGeometry(974)
  const board = makeBoard({ roster: ROSTER8, posts: POSTS8, mentions: MENTIONS8 })
  const ctx = mod.buildTargetContext(board)
  const layout = buildStageLayout(ROSTER8, ['new-guy', 'late-1', 'user'], { ctx, geometry: g })
  assert.deepEqual(layout.positions.coordinator, { x: g.cx, y: g.cy })
  assert.deepEqual(layout.positions.user, { x: 24, y: 20 })
  const legacy = buildStageLayout(ROSTER8, ['new-guy', 'late-1', 'user'], { ctx })
  const spreadX = (l) => Math.max(...Object.values(l.positions).map((p) => p.x)) - Math.min(...Object.values(l.positions).map((p) => p.x))
  assert.ok(spreadX(layout) > spreadX(legacy) * 2, 'nodes must spread with the pane, not zoom')
  for (const p of Object.values(layout.positions)) {
    assert.ok(p.x >= 0 && p.x <= g.width, `x in bounds: ${p.x}`)
    assert.ok(p.y >= 0 && p.y <= g.height, `y in bounds: ${p.y}`)
  }
  // unborn staging nodes sit on the geometry-driven staging ellipse
  const unborn = layout.positions['new-guy']
  const dx = (unborn.x - g.cx) / g.stagingRx
  const dy = (unborn.y - g.cy) / g.stagingRy
  assert.ok(Math.abs(dx * dx + dy * dy - 1) < 0.02, 'unborn node on staging ellipse')
})

await test('PANE-14.2: flow dots stay exactly on edges (cx/cy=0, path==edge) at every size', () => {
  const board = makeBoard({ roster: ROSTER8, posts: POSTS8, mentions: MENTIONS8 })
  const anim = animWithFlows()
  for (const w of [240, 294, 454, 674, 974]) {
    const geo = stageGeometry(w)
    const tree = buildStageChildren(anim, board, { pending: {}, geometry: geo })
    const dots = collect(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('hs-swarm-flow-dot'))
    assert.ok(dots.length >= 3, `dots rendered at width ${w}`)
    const edges = collect(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('hs-swarm-flow-edge'))
    const edgeByKey = new Map(edges.map((e) => [e.key, e]))
    for (const dot of dots) {
      assert.equal(dot.props.cx, 0, `dot cx=0 at width ${w}`)
      assert.equal(dot.props.cy, 0, `dot cy=0 at width ${w}`)
      const edgeKey = dot.key.replace('flow-dot-', 'flow-edge-')
      const edge = edgeByKey.get(edgeKey)
      assert.ok(edge, `matching edge for ${dot.key} at width ${w}`)
      const path = parseOffsetPath(dot.props.style)
      assert.ok(path, `offsetPath present at width ${w}`)
      if (edge.type === 'path') {
        // self-loop: the dot rides exactly the same cubic as the edge
        assert.equal(path, edge.props.d, `self-loop dot on edge at width ${w}`)
      } else {
        const ep = lineEndpoints(path)
        assert.ok(ep, `linear path at width ${w}: ${path}`)
        assert.equal(ep.x1, edge.props.x1)
        assert.equal(ep.y1, edge.props.y1)
        assert.equal(ep.x2, edge.props.x2)
        assert.equal(ep.y2, edge.props.y2)
      }
    }
    // edge endpoints are the geometry-layout node positions (on-edge by construction)
    const layout = buildStageLayout(ROSTER8, ['new-guy', 'late-1', 'user'], { ctx: mod.buildTargetContext(board), geometry: geo })
    const e1 = edgeByKey.get('flow-edge-f1-main')
    const from = pointFor('coordinator', layout, { x: geo.cx, y: geo.cy })
    const to = pointFor('fix-1', layout, { x: geo.cx, y: geo.cy })
    assert.equal(e1.props.x1, from.x)
    assert.equal(e1.props.y1, from.y)
    assert.equal(e1.props.x2, to.x)
    assert.equal(e1.props.y2, to.y)
  }
})

await test('PANE-14.2: unborn dashed arcs, user ingress and coordinator center survive resize', () => {
  const board = makeBoard({ roster: ROSTER8, posts: POSTS8, mentions: MENTIONS8 })
  const anim = animWithFlows()
  for (const w of [294, 974]) {
    const geo = stageGeometry(w)
    const tree = buildStageChildren(anim, board, { pending: {}, geometry: geo })
    const dashed = collect(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('hs-swarm-flow-edge-dashed'))
    assert.ok(dashed.length >= 1, `unborn dashed staging arc at width ${w}`)
    const core = collect(tree, (el) => el.type === 'g' && typeof el.props.className === 'string' && el.props.className.startsWith('hs-swarm-core'))
    assert.ok(core.length >= 1)
    assert.ok(core[0].props.style.transform.includes(`translate(${geo.cx}px, ${geo.cy}px)`), `core centered at width ${w}`)
    const userNodes = collect(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('hs-swarm-node-user'))
    assert.ok(userNodes.length === 1, `user ingress node at width ${w}`)
    assert.ok(userNodes[0].props.style.transform.includes('translate(24px, 20px)'))
    const halo = collect(tree, (el) => el.props.className === 'hs-swarm-broadcast-halo')
    assert.ok(halo.length === 1, `broadcast halo at width ${w}`)
    assert.equal(halo[0].props.cx, geo.cx)
    assert.equal(halo[0].props.rx, geo.haloRx)
    assert.equal(halo[0].props.ry, geo.haloRy)
  }
})

await test('PANE-14.2: deriveGraphView re-lays out with geometry; 5-arg default unchanged; replay semantics intact', () => {
  const extra = { mention_targets: [], reserved_names: [] }
  const replay = { mode: 'replay', cursor: 3, playing: false, speed: 1, pacing: 'fixed' }
  const base = deriveGraphView(POSTS8, ROSTER8, MENTIONS8, replay, extra)
  const legacyGeo = deriveGraphView(POSTS8, ROSTER8, MENTIONS8, replay, extra, { geometry: stageGeometry(240, 200) })
  assert.deepEqual(legacyGeo.nodes, base.nodes)
  assert.equal(base.applied, 3)
  assert.equal(legacyGeo.applied, 3)
  const g = stageGeometry(974)
  const wide = deriveGraphView(POSTS8, ROSTER8, MENTIONS8, replay, extra, { geometry: g })
  assert.equal(wide.applied, 3)
  assert.equal(wide.atStart, false)
  assert.equal(wide.atEnd, false)
  const coord = wide.nodes.find((n) => n.name === 'coordinator')
  assert.deepEqual({ x: coord.x, y: coord.y }, { x: g.cx, y: g.cy })
  const baseCoord = base.nodes.find((n) => n.name === 'coordinator')
  assert.deepEqual({ x: baseCoord.x, y: baseCoord.y }, { x: 120, y: 98 })
  const wideSpread = Math.max(...wide.nodes.map((n) => n.x)) - Math.min(...wide.nodes.map((n) => n.x))
  const baseSpread = Math.max(...base.nodes.map((n) => n.x)) - Math.min(...base.nodes.map((n) => n.x))
  assert.ok(wideSpread > baseSpread * 2)
  // replay cursor 0 / end still clamp with geometry
  const start = deriveGraphView(POSTS8, ROSTER8, MENTIONS8, { ...replay, cursor: 0 }, extra, { geometry: g })
  assert.equal(start.atStart, true)
  const end = deriveGraphView(POSTS8, ROSTER8, MENTIONS8, { ...replay, cursor: POSTS8.length }, extra, { geometry: g })
  assert.equal(end.atEnd, true)
})

await test('PANE-14.2: visible graph labels never overlap at any measured size', () => {
  const extra = { mention_targets: [], reserved_names: [] }
  const replay = { mode: 'live', cursor: 0, playing: false, speed: 1, pacing: 'fixed' }
  const overlap = (a, b) => a.x < b.x + b.w + 1 && a.x + a.w + 1 > b.x && a.y < b.y + b.h + 1 && a.y + a.h + 1 > b.y
  for (const w of [240, 294, 454, 674, 974]) {
    const geo = stageGeometry(w)
    const view = deriveGraphView(POSTS8, ROSTER8, MENTIONS8, replay, extra, { geometry: geo })
    const model = buildGraphRenderModel(view, { ctx: null, posts: POSTS8, roster: ROSTER8, animationEnabled: false })
    const boxes = []
    for (const e of model.edges) {
      if (e.label && e.label.visible !== false && e.label.box) boxes.push(e.label.box)
    }
    for (const n of model.nodes) {
      const label = String(n.name).slice(0, 11)
      boxes.push({ x: n.x - Math.max(10, label.length * 4.2) / 2, y: n.y + 13, w: Math.max(10, label.length * 4.2), h: 10 })
    }
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        assert.ok(!overlap(boxes[i], boxes[j]), `label overlap at width ${w}: ${JSON.stringify(boxes[i])} vs ${JSON.stringify(boxes[j])}`)
      }
    }
    assert.equal(model.renderedCount, model.edges.length)
  }
})

// ---- PANE-14.3 createResizeController ------------------------------------------

await test('PANE-14.3: attach measures synchronously; identical sizes are deduped', () => {
  const FakeRO = makeFakeRO()
  const fake = makeFakeRaf()
  const calls = []
  const el = makeEl(300, 250)
  const c = createResizeController({
    onResize: (s) => calls.push(s),
    ResizeObserver: FakeRO,
    requestAnimationFrame: fake.raf,
    cancelAnimationFrame: fake.caf
  })
  c.attach(el)
  assert.deepEqual(calls, [{ width: 300, height: 250 }])
  assert.deepEqual(c.getSize(), { width: 300, height: 250 })
  assert.equal(FakeRO.instances.length, 1)
  assert.deepEqual(FakeRO.instances[0].observed, [el])
  // same-size observer notification -> no extra callback
  FakeRO.instances[0].fire()
  fake.runAll()
  assert.equal(calls.length, 1)
  c.dispose()
})

await test('PANE-14.3: resize storm is rAF-throttled to one re-layout per frame', () => {
  const FakeRO = makeFakeRO()
  const fake = makeFakeRaf()
  const calls = []
  const el = makeEl(300, 250)
  const c = createResizeController({
    onResize: (s) => calls.push(s),
    ResizeObserver: FakeRO,
    requestAnimationFrame: fake.raf,
    cancelAnimationFrame: fake.caf
  })
  c.attach(el)
  const ro = FakeRO.instances[0]
  el.clientWidth = 500
  ro.fire(); ro.fire(); ro.fire(); ro.fire(); ro.fire()
  assert.equal(fake.pending(), 1, 'at most one pending frame during a drag')
  assert.equal(calls.length, 1, 'no synchronous re-layout storm')
  fake.runAll()
  assert.deepEqual(calls[1], { width: 500, height: 250 })
  assert.equal(fake.pending(), 0)
  c.dispose()
})

await test('PANE-14.3: dispose cancels pending frames, disconnects observer, ignores late callbacks', () => {
  const FakeRO = makeFakeRO()
  const fake = makeFakeRaf()
  const calls = []
  const el = makeEl(300, 250)
  const c = createResizeController({
    onResize: (s) => calls.push(s),
    ResizeObserver: FakeRO,
    requestAnimationFrame: fake.raf,
    cancelAnimationFrame: fake.caf
  })
  c.attach(el)
  const ro = FakeRO.instances[0]
  el.clientWidth = 700
  ro.fire()
  assert.equal(fake.pending(), 1)
  c.dispose()
  assert.equal(fake.pending(), 0, 'pending rAF cancelled on dispose')
  assert.equal(ro.disconnected, true)
  assert.equal(c.isDisposed(), true)
  ro.fire()
  fake.runAll()
  assert.equal(calls.length, 1, 'no callbacks after dispose')
  // attach after dispose is a no-op (no zombie observers)
  c.attach(makeEl(900, 400))
  assert.equal(FakeRO.instances.length, 1)
})

await test('PANE-14.3: re-attach disconnects the previous observer; detach clears target', () => {
  const FakeRO = makeFakeRO()
  const fake = makeFakeRaf()
  const calls = []
  const c = createResizeController({
    onResize: (s) => calls.push(s),
    ResizeObserver: FakeRO,
    requestAnimationFrame: fake.raf,
    cancelAnimationFrame: fake.caf
  })
  const el1 = makeEl(300, 250)
  const el2 = makeEl(600, 400)
  c.attach(el1)
  c.attach(el2)
  assert.equal(FakeRO.instances.length, 2)
  assert.equal(FakeRO.instances[0].disconnected, true)
  assert.deepEqual(FakeRO.instances[1].observed, [el2])
  assert.deepEqual(calls[calls.length - 1], { width: 600, height: 400 })
  c.detach()
  assert.equal(FakeRO.instances[1].disconnected, true)
  assert.deepEqual(c.getSize(), { width: 0, height: 0 })
  c.dispose()
})

await test('PANE-14.3: window-resize fallback when ResizeObserver is unavailable; listener removed on dispose', () => {
  const fake = makeFakeRaf()
  const calls = []
  const listeners = []
  const win = {
    addEventListener: (type, fn) => listeners.push({ type, fn }),
    removeEventListener: (type, fn) => {
      const i = listeners.findIndex((l) => l.type === type && l.fn === fn)
      if (i >= 0) listeners.splice(i, 1)
    }
  }
  const el = makeEl(320, 260)
  const c = createResizeController({
    onResize: (s) => calls.push(s),
    ResizeObserver: null,
    win,
    requestAnimationFrame: fake.raf,
    cancelAnimationFrame: fake.caf
  })
  // Node has no global ResizeObserver -> fallback path
  c.attach(el)
  assert.equal(listeners.length, 1)
  assert.equal(listeners[0].type, 'resize')
  assert.deepEqual(calls, [{ width: 320, height: 260 }])
  el.clientWidth = 480
  listeners[0].fn()
  assert.equal(fake.pending(), 1)
  fake.runAll()
  assert.deepEqual(calls[1], { width: 480, height: 260 })
  c.dispose()
  assert.equal(listeners.length, 0, 'window listener removed on dispose')
})

await test('PANE-14.3: getBoundingClientRect fallback when client sizes are zero', () => {
  const FakeRO = makeFakeRO()
  const fake = makeFakeRaf()
  const calls = []
  const el = { clientWidth: 0, clientHeight: 0, getBoundingClientRect: () => ({ width: 454, height: 380 }) }
  const c = createResizeController({
    onResize: (s) => calls.push(s),
    ResizeObserver: FakeRO,
    requestAnimationFrame: fake.raf,
    cancelAnimationFrame: fake.caf
  })
  c.attach(el)
  assert.deepEqual(calls, [{ width: 454, height: 380 }])
  c.dispose()
})

// ---- PANE-14.4 component wiring + teardown -------------------------------------

await test('PANE-14.4: SwarmStage first paint uses legacy space; measured size drives viewBox + height', () => {
  globalThis.__resizeEffects = []
  globalThis.__resizeSize = undefined
  const board = makeBoard({ roster: ROSTER8, posts: POSTS8, mentions: MENTIONS8 })
  const first = SwarmStage({ anim: animWithFlows(), data: board, pending: {} })
  assert.equal(first.props.className, 'hs-swarm-stage')
  const svg0 = first.props.children[1]
  assert.equal(svg0.props.viewBox, '0 0 240 200')
  assert.equal(svg0.props.style.height, '200px')
  // measured 674px content width -> capped height, viewBox matches geometry
  globalThis.__resizeSize = { width: 674, height: 562 }
  const measured = SwarmStage({ anim: animWithFlows(), data: board, pending: {} })
  const svg1 = measured.props.children[1]
  const g = stageGeometry(674)
  assert.equal(svg1.props.viewBox, g.viewBox)
  assert.equal(svg1.props.style.height, `${g.height}px`)
  assert.ok(g.height >= STAGE_MIN_H && g.height <= STAGE_MAX_H)
  // dots still exactly on edges in the measured render
  const dots = collect(measured, (el) => typeof el.props.className === 'string' && el.props.className.includes('hs-swarm-flow-dot'))
  assert.ok(dots.length >= 3)
  for (const d of dots) { assert.equal(d.props.cx, 0); assert.equal(d.props.cy, 0) }
  globalThis.__resizeSize = undefined
})

await test('PANE-14.4: SwarmStage viewBox follows the pane through 320/480/700/1000px', () => {
  const board = makeBoard({ roster: ROSTER8, posts: POSTS8, mentions: MENTIONS8 })
  // content width = pane width - 24 (p-3) - 2 (stage border)
  for (const pane of [320, 480, 700, 1000]) {
    const content = pane - 26
    globalThis.__resizeSize = { width: content, height: content }
    globalThis.__resizeEffects = []
    const tree = SwarmStage({ anim: animWithFlows(), data: board, pending: {} })
    const svg = tree.props.children[1]
    const g = stageGeometry(content)
    assert.equal(svg.props.viewBox, `0 0 ${content} ${g.height}`, `viewBox at pane ${pane}`)
    assert.equal(svg.props.style.height, `${g.height}px`)
    const core = collect(tree, (el) => el.type === 'g' && typeof el.props.className === 'string' && el.props.className.startsWith('hs-swarm-core'))
    assert.ok(core[0].props.style.transform.includes(`translate(${g.cx}px, ${g.cy}px)`))
  }
  globalThis.__resizeSize = undefined
})

await test('PANE-14.4: GraphSVG honors geometry prop; default stays legacy 240x200', () => {
  const view = deriveGraphView(POSTS8, ROSTER8, MENTIONS8, { mode: 'live', cursor: 0, playing: false, speed: 1, pacing: 'fixed' }, { mention_targets: [], reserved_names: [] })
  const model = buildGraphRenderModel(view, { ctx: null, posts: POSTS8, roster: ROSTER8, animationEnabled: false })
  const plain = GraphSVG({ model, playing: false, reducedMotion: false, animationEnabled: false })
  assert.equal(plain.props.viewBox, '0 0 240 200')
  assert.equal(plain.props.style, undefined)
  const g = stageGeometry(974, undefined, { maxHeight: GRAPH_MAX_H })
  const wide = GraphSVG({ model, playing: false, reducedMotion: false, animationEnabled: false, geometry: g })
  assert.equal(wide.props.viewBox, g.viewBox)
  assert.equal(wide.props.style.height, `${g.height}px`)
})

await test('PANE-14.4: GraphTab measures its wrapper and threads geometry into the graph', () => {
  globalThis.__resizeEffects = []
  globalThis.__resizeSize = { width: 972, height: 700 }
  const tree = GraphTab(graphTabProps())
  const wrap = findByKey(tree, 'graph-stage')
  assert.ok(wrap, 'graph stage wrapper present')
  assert.equal(wrap.props.className, 'hs-swarm-graph-stage')
  const svgEl = wrap.props.children
  assert.equal(svgEl.type, GraphSVG)
  const g = stageGeometry(972, undefined, { maxHeight: GRAPH_MAX_H })
  assert.equal(svgEl.props.geometry.width, 972)
  assert.equal(svgEl.props.geometry.height, g.height)
  assert.equal(g.height, GRAPH_MAX_H)
  globalThis.__resizeSize = undefined
})

await test('PANE-14.4: stage + graph effects attach ResizeObserver and dispose on unmount (no leaks)', () => {
  const FakeRO = makeFakeRO()
  const fake = makeFakeRaf()
  const stageEl = makeEl(294, 247)
  const graphEl = makeEl(292, 245)
  globalThis.ResizeObserver = FakeRO
  globalThis.requestAnimationFrame = fake.raf
  globalThis.cancelAnimationFrame = fake.caf
  globalThis.document = { querySelector: (sel) => (sel === '.hs-swarm-stage' ? stageEl : (sel === '.hs-swarm-graph-stage' ? graphEl : null)) }
  try {
    const board = makeBoard({ roster: ROSTER8, posts: POSTS8, mentions: MENTIONS8 })
    globalThis.__resizeEffects = []
    globalThis.__resizeSize = undefined
    SwarmStage({ anim: animWithFlows(), data: board, pending: {} })
    assert.equal(globalThis.__resizeEffects.length, 1)
    const stageCleanup = globalThis.__resizeEffects[0].fn()
    assert.equal(typeof stageCleanup, 'function')
    assert.equal(FakeRO.instances.length, 1)
    assert.deepEqual(FakeRO.instances[0].observed, [stageEl])
    // a resize schedules one frame; unmount cancels it and disconnects
    stageEl.clientWidth = 454
    FakeRO.instances[0].fire()
    assert.equal(fake.pending(), 1)
    stageCleanup()
    assert.equal(fake.pending(), 0, 'pending resize frame cancelled on unmount')
    assert.equal(FakeRO.instances[0].disconnected, true)

    globalThis.__resizeEffects = []
    GraphTab(graphTabProps())
    assert.equal(globalThis.__resizeEffects.length, 1)
    const graphCleanup = globalThis.__resizeEffects[0].fn()
    assert.equal(FakeRO.instances.length, 2)
    assert.deepEqual(FakeRO.instances[1].observed, [graphEl])
    graphEl.clientWidth = 672
    FakeRO.instances[1].fire()
    assert.equal(fake.pending(), 1)
    graphCleanup()
    assert.equal(fake.pending(), 0)
    assert.equal(FakeRO.instances[1].disconnected, true)
    // late observer callbacks after teardown must not schedule anything
    FakeRO.instances[0].fire()
    FakeRO.instances[1].fire()
    assert.equal(fake.pending(), 0)
    fake.runAll()
  } finally {
    delete globalThis.ResizeObserver
    delete globalThis.requestAnimationFrame
    delete globalThis.cancelAnimationFrame
    delete globalThis.document
    globalThis.__resizeSize = undefined
  }
})

await test('PANE-14.4: resize re-layout goes through setState (React-idiomatic), not DOM patching', () => {
  const FakeRO = makeFakeRO()
  const fake = makeFakeRaf()
  const stageEl = makeEl(294, 247)
  globalThis.ResizeObserver = FakeRO
  globalThis.requestAnimationFrame = fake.raf
  globalThis.cancelAnimationFrame = fake.caf
  globalThis.document = { querySelector: (sel) => (sel === '.hs-swarm-stage' ? stageEl : null) }
  try {
    const board = makeBoard({ roster: ROSTER8, posts: POSTS8, mentions: MENTIONS8 })
    globalThis.__resizeEffects = []
    globalThis.__resizeSetCalls = []
    globalThis.__resizeSize = undefined
    SwarmStage({ anim: animWithFlows(), data: board, pending: {} })
    const cleanup = globalThis.__resizeEffects[0].fn()
    assert.equal(globalThis.__resizeSetCalls.length, 1, 'initial measure reports via setState')
    stageEl.clientWidth = 674
    FakeRO.instances[0].fire()
    fake.runAll()
    assert.equal(globalThis.__resizeSetCalls.length, 2, 'resize reports via setState')
    const updater = globalThis.__resizeSetCalls[1]
    assert.deepEqual(updater({ width: 294, height: 247 }), { width: 674, height: 247 })
    // identical size -> same state reference (no re-render churn)
    const prev = { width: 674, height: 247 }
    assert.equal(updater(prev), prev)
    cleanup()
  } finally {
    delete globalThis.ResizeObserver
    delete globalThis.requestAnimationFrame
    delete globalThis.cancelAnimationFrame
    delete globalThis.document
    globalThis.__resizeSetCalls = []
  }
})

// ---- PANE-14.5 preserved invariants --------------------------------------------

await test('PANE-14.5: PANE-1 stage CSS, svg sizing and reduced-motion block stay intact', async () => {
  const src = await readFile(join(repoRoot, 'desktop', 'plugin.js'), 'utf8')
  assert.ok(src.includes('.hs-swarm-stage {\n  flex: none;'), 'PANE-1 anti-collapse flex:none preserved')
  assert.ok(src.includes('.hs-swarm-svg { display: block; width: 100%; height: auto; }'))
  assert.ok(src.includes('.hs-swarm-graph-stage { flex: none;'))
  assert.ok(src.includes('.hs-swarm-graph-svg { display: block; width: 100%; height: auto; }'))
  assert.ok(src.includes('@media (prefers-reduced-motion: reduce) {\n  .hs-swarm-stage * { animation: none !important; transition: none !important; }\n}'))
  assert.ok(!src.includes('ResizeObserver') || src.includes('createResizeController'))
  // no DOM patching / eval introduced
  assert.ok(!/\.innerHTML\s*=/.test(src))
  assert.ok(!/\beval\s*\(/.test(src))
})

await test('PANE-14.5: resize adds no animation timers; idle pane stays timer-free', () => {
  const FakeRO = makeFakeRO()
  const fake = makeFakeRaf()
  const el = makeEl(300, 250)
  let timeoutCalls = 0
  const origSetTimeout = globalThis.setTimeout
  const origSetInterval = globalThis.setInterval
  globalThis.setTimeout = (...args) => { timeoutCalls += 1; return origSetTimeout(...args) }
  globalThis.setInterval = (...args) => { timeoutCalls += 1; return origSetInterval(...args) }
  try {
    const c = createResizeController({
      onResize: () => {},
      ResizeObserver: FakeRO,
      requestAnimationFrame: fake.raf,
      cancelAnimationFrame: fake.caf
    })
    c.attach(el)
    FakeRO.instances[0].fire()
    fake.runAll()
    c.dispose()
    assert.equal(timeoutCalls, 0, 'controller never starts timers when rAF is available')
  } finally {
    globalThis.setTimeout = origSetTimeout
    globalThis.setInterval = origSetInterval
  }
  // reduced-motion / idle animation state unchanged by geometry work
  const board = makeBoard({ roster: ROSTER8, posts: POSTS8, mentions: MENTIONS8 })
  const reduced = deriveAnimationState(null, board, { now: 1000, reducedMotion: true })
  assert.equal(reduced.animationEnabled, false)
  assert.equal(reduced.flows.length, 0)
})

await test('PANE-14.5: registration contract intact (id/pane/area/placement/element)', () => {
  const contributions = []
  const restCalls = []
  mod.default.register({
    register: (c) => { contributions.push(c); return () => {} },
    registerMany: (cs) => { contributions.push(...cs); return () => {} },
    rest: (path, opts) => { restCalls.push({ path, opts }); return Promise.resolve({}) },
    socket: () => () => {},
    onEvent: () => () => {},
    onDispose: () => {},
    setTimeout: () => () => {},
    setInterval: () => () => {},
    storage: {},
    os: {}
  })
  assert.equal(mod.default.id, 'hermes-swarm')
  assert.equal(mod.default.defaultEnabled, false)
  const pane = contributions.find((c) => c.area === 'panes')
  assert.ok(pane, 'panes contribution registered')
  assert.equal(pane.id, 'pane')
  assert.equal(pane.title, 'swarm')
  assert.deepEqual(pane.data, { placement: 'right', width: '320px' })
  const el = pane.render()
  assert.equal(typeof el.type, 'function')
  assert.equal(el.type.name, 'SwarmPane')
  assert.equal(restCalls.length, 0, 'register must not call ctx.rest eagerly')
})

await cleanup()
const failed = results.filter((r) => !r.ok)
if (failed.length > 0) {
  console.error(`\n${failed.length}/${results.length} tests FAILED`)
  process.exit(1)
}
console.log(`\n${results.length}/${results.length} tests passed`)
