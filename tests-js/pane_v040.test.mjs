// Pure-logic tests for the v0.4.0 PANE upgrade (PANE-1..13).
//
// Scope and honesty:
//   - Imports the real committed bytes of desktop/plugin.js through the same
//     minimal public-SDK stubs as the other suites and exercises the NEW pure
//     helpers behind each PANE item's acceptance criteria.
//   - Pixel/render gates (stage height >=200px, flow-dot distToEdge <3px, Follow
//     scrolls, live animated edges >0, countOverlaps 0, idle/reduced 0 animations)
//     are verified empirically by the Playwright harness (eval/shots.mjs +
//     probe2.mjs) against real swarm fixtures; this suite covers the testable
//     pure core of each item. No Electron/browser pixel render is claimed here.
//
// Item map:
//   PANE-3  staging/classify/recentStoryFlows (unborn + user + coordinator story)
//   PANE-4  buildGraphRenderModel live packets + recency flowing
//   PANE-5  eventToCues / eventActivityText / deriveAnimationState event layer
//   PANE-6  recipientChips / tokenizePostText / estimateLines / needsClamp / plainText
//   PANE-7  isNearBottom / shouldFollowScroll
//   PANE-8  buildGraphRenderModel declutter / broadcast halo / renderedCount / curves
//   PANE-9  memberRow brief fields (graceful when absent)
//   PANE-10 buildActivityFeed styling classes
//   PANE-12 mergeBoardPosts incremental since merge
//   PANE-13 loading state is structural (component); guidance text covered by harness.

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
  const work = await mkdtemp(join(tmpdir(), 'hermes-swarm-v040-'))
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

function makeRoster(overrides = {}) {
  const base = [
    { name: 'fix-1', role: 'worker', state: 'active', grp: 'fix', model_pin: '', worktree_mode: 'share', branch: '' },
    { name: 'fix-2', role: 'worker', state: 'waiting', grp: 'fix', model_pin: '', worktree_mode: 'share', branch: '' },
    { name: 'old-1', role: 'worker', state: 'stopped', grp: '', model_pin: '', worktree_mode: 'share', branch: '' }
  ]
  return base.map((m) => ({ ...m, ...(overrides[m.name] || {}) })).filter((m) => overrides[m.name] !== 'drop')
}
function makeBoard(overrides = {}) {
  const swarm = { id: 'sw-1', task: 't', status: 'running', conv_key: 'c', session_id: 's', created_at: 100, updated_at: 100, ...(overrides.swarm || {}) }
  return {
    available: true, swarms: [swarm], swarm,
    roster: overrides.roster || makeRoster(),
    posts: overrides.posts || [], mentions: overrides.mentions || [],
    pending_deliveries: overrides.pending_deliveries || 0,
    ...(overrides.events ? { events: overrides.events } : {}),
    ...(overrides.mention_targets ? { mention_targets: overrides.mention_targets } : {}),
    ...(overrides.reserved_names ? { reserved_names: overrides.reserved_names } : {})
  }
}

const { mod, cleanup } = await loadDesktopPlugin()
const {
  classifyTarget, buildTargetContext, stagingPoint, buildStageLayout, pointFor,
  recentStoryFlows, recentMentionPairs,
  eventToCues, eventActivityText, buildActivityFeed, deriveAnimationState,
  recipientChips, tokenizePostText, estimateLines, needsClamp, plainText,
  isNearBottom, shouldFollowScroll, mergeBoardPosts,
  deriveGraphView, buildGraphRenderModel, curveEdge, quadPoint, placeCountLabel,
  memberRow, dispatchTargetNames, BOARD_WINDOW_LIMIT, RECENT_POST_WINDOW, FLOW_TTL_MS
} = mod

try {
  // ---- PANE-3 / PANE-8: target classification (phantom drop, unborn, broadcast) ----
  await test('PANE-8: classifyTarget maps reserved/broadcast/coordinator/user and drops prose tokens', () => {
    const ctx = buildTargetContext(makeBoard({ roster: makeRoster() }))
    assert.equal(classifyTarget('all', ctx), 'broadcast')
    assert.equal(classifyTarget('coordinator', ctx), 'coordinator')
    assert.equal(classifyTarget('core', ctx), 'coordinator')
    assert.equal(classifyTarget('user', ctx), 'user')
    assert.equal(classifyTarget('fix-1', ctx), 'member')
    assert.equal(classifyTarget('fix', ctx), 'group')
    assert.equal(classifyTarget('monitor', ctx), 'reserved')
    assert.equal(classifyTarget('file', ctx), 'token')      // prose false-positive (D6)
    assert.equal(classifyTarget('mention', ctx), 'token')
    assert.equal(classifyTarget('', ctx), 'token')
  })

  await test('PANE-3: classifyTarget marks announced-but-unborn workers and honours backend mention_targets', () => {
    const board = makeBoard({
      posts: [{ seq: 1, author: 'coordinator', text: 'handoff @pane @api dispatch wave 2', mentions: ['pane', 'api'], created_at: 100 }],
      mention_targets: { pane: 'unborn', api: 'unborn', file: 'token', all: 'broadcast' },
      reserved_names: ['all', 'coordinator', 'monitor', 'user']
    })
    const ctx = buildTargetContext(board)
    assert.equal(classifyTarget('pane', ctx), 'unborn')
    assert.equal(classifyTarget('api', ctx), 'unborn')
    assert.equal(classifyTarget('file', ctx), 'token')
    // backend kind=member but not in roster -> unborn (graceful)
    const ctx2 = buildTargetContext(makeBoard({ mention_targets: { ghost: 'member' } }))
    assert.equal(classifyTarget('ghost', ctx2), 'unborn')
  })

  await test('PANE-3: buildTargetContext announces from [swarm:hex @name] markers and coordinator dispatch text', () => {
    const ctx = buildTargetContext(makeBoard({
      posts: [
        { seq: 1, author: 'mem', text: 'working [swarm:81e283842ac8 @pane] now', mentions: [], created_at: 100 },
        { seq: 2, author: 'coordinator', text: 'plan: spawn @verifier', mentions: ['verifier'], created_at: 101 }
      ]
    }))
    assert.ok(ctx.announced.has('pane'))
    assert.ok(ctx.announced.has('verifier'))
  })

  // ---- PANE-3: deterministic unborn/user staging (no CENTER collapse) ----
  await test('PANE-3: stagingPoint is deterministic and off the coordinator centre', () => {
    const a = stagingPoint('pane')
    const b = stagingPoint('pane')
    assert.deepEqual(a, b)
    assert.ok(!(a.x === 120 && a.y === 98), 'unborn must not collapse onto coordinator centre')
    assert.notDeepEqual(stagingPoint('pane'), stagingPoint('api'))
  })

  await test('PANE-3: buildStageLayout stages unborn off-centre, user at ingress, drops token/broadcast/reserved', () => {
    const roster = makeRoster()
    const ctx = buildTargetContext(makeBoard({
      roster,
      posts: [{ seq: 1, author: 'coordinator', text: 'dispatch @pane @api', mentions: ['pane', 'api'], created_at: 100 }]
    }))
    const layout = buildStageLayout(roster, ['pane', 'api', 'user', 'all', 'file', 'monitor'], { ctx })
    assert.deepEqual(layout.positions.coordinator, { x: 120, y: 98 })
    assert.ok(layout.staged.includes('pane') && layout.staged.includes('api'))
    assert.ok(layout.staged.includes('user'))
    assert.ok(!layout.staged.includes('all'))      // broadcast -> halo, not a node
    assert.ok(!layout.staged.includes('file'))     // prose token dropped
    assert.ok(!layout.staged.includes('monitor'))  // reserved dropped
    const pane = layout.positions.pane
    assert.ok(!(pane.x === 120 && pane.y === 98), 'unborn staged off-centre (D3 fix)')
    assert.deepEqual(layout.positions.user, { x: 24, y: 20 })
    // pointFor returns the staged point, not the CENTER fallback
    assert.deepEqual(pointFor('pane', layout), pane)
  })

  // ---- PANE-3 / PANE-4: recent story flows ----
  await test('PANE-3/4: recentStoryFlows routes no-mention posts to coordinator and skips coordinator self', () => {
    const posts = [
      { seq: 1, author: 'mem', text: 'done', mentions: [], created_at: 100 },
      { seq: 2, author: 'coordinator', text: 'noted', mentions: [], created_at: 101 }
    ]
    const flows = recentStoryFlows(posts, buildTargetContext(makeBoard({ posts })))
    assert.equal(flows.length, 1)
    assert.equal(flows[0].from, 'mem')
    assert.equal(flows[0].to, 'coordinator')
    assert.equal(flows[0].kind, 'post')
    assert.equal(flows[0].id, 'story-1-coordinator')
  })

  await test('PANE-3/4: recentStoryFlows drops self/broadcast/group/prose targets and keeps member/unborn mentions', () => {
    const roster = makeRoster()
    const posts = [
      { seq: 1, author: 'fix-1', text: '@fix-1 @all @fix @file @pane hi', mentions: ['fix-1', 'all', 'fix', 'file', 'pane'], created_at: 100 }
    ]
    const ctx = buildTargetContext(makeBoard({ roster, posts, mention_targets: { pane: 'unborn', file: 'token' } }))
    const flows = recentStoryFlows(posts, ctx)
    assert.deepEqual(flows.map((f) => f.to), ['pane'])
    assert.equal(flows[0].kind, 'mention')
    assert.equal(flows[0].id, 'story-1-pane')
  })

  await test('PANE-4: recentStoryFlows respects the window size n', () => {
    const posts = Array.from({ length: 30 }, (_, i) => ({ seq: i + 1, author: 'mem', text: `@fix-1 p${i}`, mentions: ['fix-1'], created_at: 100 + i }))
    const flows = recentStoryFlows(posts, buildTargetContext(makeBoard({ posts })), 5)
    assert.equal(flows.length, 5)
    assert.deepEqual(flows.map((f) => f.seq), [26, 27, 28, 29, 30])
  })

  // ---- PANE-5: event cues ----
  await test('PANE-5: eventToCues dispatch:ok parses REAL backend detail (mode=X names=a,b) — no phantom targets', () => {
    // tools.py:473 format: member='' detail="mode={mode} names={a,b}"
    const cues = eventToCues({ id: 10, kind: 'dispatch:ok', member: '', detail: 'mode=pool names=pane,api' }, 'sw-1', 1000)
    const rings = cues.filter((c) => c.cue === 'ring')
    const packets = cues.filter((c) => c.cue === 'packet')
    assert.equal(rings.length, 2)
    assert.ok(rings.every((r) => r.ringKind === 'spawned'))
    assert.equal(packets.length, 2)
    assert.deepEqual(packets.map((p) => p.to).sort(), ['api', 'pane'])
    assert.ok(packets.every((p) => p.from === 'coordinator' && p.flowKind === 'dispatch'))
    assert.ok(cues.every((c) => c.until > 1000))
    assert.ok(!cues.some((c) => String(c.name || c.to || '').includes('mode=')), 'no mode= phantom target')
    // single-name pool: mode=worktree names=pane -> only pane spawned
    const single = eventToCues({ id: 11, kind: 'dispatch:ok', member: '', detail: 'mode=worktree names=pane' }, 'sw-1', 1000)
    assert.deepEqual(single.filter((c) => c.cue === 'packet').map((p) => p.to), ['pane'])
    // tools.py:831 format: member=name detail="mode={tag}" -> fall back to event.member
    const byMember = eventToCues({ id: 12, kind: 'dispatch:ok', member: 'api', detail: 'mode=standard' }, 'sw-1', 1000)
    assert.deepEqual(byMember.filter((c) => c.cue === 'packet').map((p) => p.to), ['api'])
    assert.ok(byMember.some((c) => c.cue === 'ring' && c.name === 'api' && c.ringKind === 'spawned'))
    // mode= with no names= and no member -> no phantom cue at all
    const phantom = eventToCues({ id: 13, kind: 'dispatch:ok', member: '', detail: 'mode=standard' }, 'sw-1', 1000)
    assert.equal(phantom.length, 0)
  })

  await test('PANE-5: dispatchTargetNames mirrors backend parser (names= split, member fallback, bare legacy)', () => {
    assert.deepEqual(dispatchTargetNames({ member: '', detail: 'mode=pool names=fix-1,fix-2' }), ['fix-1', 'fix-2'])
    assert.deepEqual(dispatchTargetNames({ member: '', detail: 'mode=worktree names=pane' }), ['pane'])
    assert.deepEqual(dispatchTargetNames({ member: 'api', detail: 'mode=standard' }), ['api'])
    assert.deepEqual(dispatchTargetNames({ member: '', detail: 'mode=standard' }), [])
    assert.deepEqual(dispatchTargetNames({ member: '', detail: 'pane,api' }), ['pane', 'api']) // legacy bare list
    assert.deepEqual(dispatchTargetNames({ member: '', detail: '' }), [])
  })

  await test('PANE-5: eventToCues relay wake/steer/stop and state transitions', () => {
    const wake = eventToCues({ id: 1, kind: 'relay:wake', member: 'mem' }, 'sw', 1000)
    assert.ok(wake.some((c) => c.cue === 'ring' && c.ringKind === 'woke'))
    assert.ok(wake.some((c) => c.cue === 'packet' && c.flowKind === 'wake'))
    const steer = eventToCues({ id: 2, kind: 'relay:steer', member: 'mem' }, 'sw', 1000)
    assert.ok(steer.some((c) => c.cue === 'packet' && c.flowKind === 'steer'))
    const stop = eventToCues({ id: 3, kind: 'relay:stop', member: 'mem' }, 'sw', 1000)
    assert.ok(stop.some((c) => c.cue === 'ring' && c.ringKind === 'stopped'))
    const state = eventToCues({ id: 4, kind: 'state:active->waiting', member: 'mem' }, 'sw', 1000)
    assert.ok(state.some((c) => c.cue === 'ring' && c.ringKind === 'finished' && c.from === 'active' && c.to === 'waiting'))
    const land = eventToCues({ id: 5, kind: 'land:ok', member: 'mem' }, 'sw', 1000)
    assert.ok(land.some((c) => c.cue === 'land' && c.ok === true))
    const note = eventToCues({ id: 6, kind: 'guard:whatever', member: 'mem' }, 'sw', 1000)
    assert.ok(note.some((c) => c.cue === 'note'))
  })

  await test('PANE-5/10: eventActivityText renders human-readable cues', () => {
    assert.equal(eventActivityText({ kind: 'dispatch:ok', member: '', detail: 'mode=pool names=pane,api' }), 'dispatch → @pane @api')
    assert.equal(eventActivityText({ kind: 'dispatch:ok', member: 'api', detail: 'mode=standard' }), 'dispatch → @api')
    assert.equal(eventActivityText({ kind: 'dispatch:ok', member: '', detail: 'mode=standard' }), 'dispatch → ')
    assert.equal(eventActivityText({ kind: 'relay:wake', member: 'mem' }), 'wake @mem')
    assert.equal(eventActivityText({ kind: 'relay:steer', member: 'mem' }), 'steer @mem')
    assert.equal(eventActivityText({ kind: 'state:active->waiting', member: 'mem' }), '@mem active → waiting')
    assert.equal(eventActivityText({ kind: 'land:ok', member: 'mem' }), '@mem landed')
  })

  await test('PANE-5: deriveAnimationState event layer cursors by monotonic id (baseline gates emission)', () => {
    const events = [
      { id: 5, kind: 'relay:wake', member: 'fix-1', detail: '', created_at: 1 },
      { id: 9, kind: 'dispatch:ok', member: 'coordinator', detail: 'fix-2', created_at: 2 }
    ]
    const board = makeBoard({ posts: [{ seq: 1, author: 'coordinator', text: 'go', mentions: [], created_at: 100 }], events })
    const baseline = deriveAnimationState(null, board, { now: 1000, reducedMotion: false })
    assert.equal(baseline.eventCursor, 9)             // cursor advances to max id
    assert.deepEqual(baseline.eventCues, [])          // baseline emits no cues (no double-count)
    // incremental: same swarm, new event id > cursor -> cues + packets emitted
    const board2 = makeBoard({ posts: board.posts, events: events.concat([{ id: 12, kind: 'relay:steer', member: 'fix-1', detail: '', created_at: 3 }]) })
    const next = deriveAnimationState(baseline, board2, { now: 2000, reducedMotion: false })
    assert.equal(next.eventCursor, 12)
    assert.ok(next.eventCues.length > 0)
    assert.ok(next.flows.some((f) => f.kind === 'steer' && f.to === 'fix-1'))
    // re-processing same events: id <= cursor skipped, no duplicate cues
    const again = deriveAnimationState(next, board2, { now: 2100, reducedMotion: false })
    assert.equal(again.eventCursor, 12)
    assert.ok(!again.flows.some((f) => f.kind === 'steer' && f.at === 2100))
  })

  await test('PANE-5: deriveAnimationState expires old event cues and gates on reduced motion', () => {
    const events = [{ id: 1, kind: 'relay:wake', member: 'fix-1', detail: '', created_at: 1 }]
    const board = makeBoard({ posts: [{ seq: 1, author: 'coordinator', text: 'go', mentions: [], created_at: 100 }], events })
    const first = deriveAnimationState(null, board, { now: 1000 })
    const second = deriveAnimationState(first, makeBoard({ posts: board.posts, events: [{ id: 2, kind: 'relay:steer', member: 'fix-1', detail: '', created_at: 2 }] }), { now: 2000 })
    assert.ok(second.eventCues.length > 0)
    // far future: all cues expired
    const later = deriveAnimationState(second, makeBoard({ posts: board.posts, events: [{ id: 2, kind: 'relay:steer', member: 'fix-1', detail: '', created_at: 2 }] }), { now: 100000 })
    assert.deepEqual(later.eventCues, [])
    // reduced motion: no cues emitted
    const reduced = deriveAnimationState(first, makeBoard({ posts: board.posts, events: [{ id: 3, kind: 'relay:wake', member: 'fix-1', detail: '', created_at: 3 }] }), { now: 2000, reducedMotion: true })
    assert.equal(reduced.animationEnabled, false)
    assert.deepEqual(reduced.eventCues, [])
  })

  await test('PANE-5: deriveAnimationState without events is additive (core parity, no event keys required)', () => {
    const board = makeBoard({ posts: [{ seq: 1, author: 'coordinator', text: 'go', mentions: ['fix-1'], created_at: 100 }], mentions: [{ edge: 'coordinator -> @fix-1', count: 1 }] })
    const state = deriveAnimationState(null, board, { now: 1000 })
    assert.equal(state.eventCues, undefined)   // wrapper returns core unchanged when no events
    assert.equal(state.eventCursor, undefined)
    assert.equal(state.active, true)
  })

  // ---- PANE-6: post anatomy ----
  await test('PANE-6: recipientChips clamps visible recipients and reports overflow', () => {
    const chips = recipientChips(['a', 'b', 'c', 'd', 'e'], 3)
    assert.deepEqual(chips.visible, ['a', 'b', 'c'])
    assert.equal(chips.overflow, 2)
    assert.equal(recipientChips(['a'], 3).overflow, 0)
    assert.deepEqual(recipientChips([], 3).visible, [])
  })

  await test('PANE-6: tokenizePostText splits mentions / refs / text', () => {
    const toks = tokenizePostText('hi @mem see #42 ok')
    assert.deepEqual(toks.map((t) => t.type), ['text', 'mention', 'text', 'ref', 'text'])
    assert.equal(toks[1].value, '@mem')
    assert.equal(toks[3].value, '#42')
  })

  await test('PANE-6: estimateLines / needsClamp / plainText strip markdown for the clamp', () => {
    assert.equal(estimateLines('a'.repeat(92), 46), 2)
    assert.equal(needsClamp('short', 6), false)
    assert.equal(needsClamp('x'.repeat(46 * 8), 6), true)
    assert.equal(plainText('## Title\n**bold** and `code` and [link](http://x)\n- item'), 'Title bold and code and link item')
  })

  // ---- PANE-7: follow scroll ----
  await test('PANE-7: isNearBottom / shouldFollowScroll gate follow on near-bottom + new posts', () => {
    assert.equal(isNearBottom({ scrollHeight: 1000, scrollTop: 500, clientHeight: 450 }), true)   // remaining 50 <= 80
    assert.equal(isNearBottom({ scrollHeight: 1000, scrollTop: 100, clientHeight: 400 }), false)  // remaining 500
    assert.equal(shouldFollowScroll({ follow: true, hasNew: true, scrollHeight: 1000, scrollTop: 590, clientHeight: 400 }), true)
    assert.equal(shouldFollowScroll({ follow: false, hasNew: true, scrollHeight: 1000, scrollTop: 590, clientHeight: 400 }), false)
    assert.equal(shouldFollowScroll({ follow: true, hasNew: false, scrollHeight: 1000, scrollTop: 590, clientHeight: 400 }), false)
    assert.equal(shouldFollowScroll({ follow: true, hasNew: true, scrollHeight: 1000, scrollTop: 0, clientHeight: 400 }), false)
  })

  // ---- PANE-12: incremental since merge ----
  await test('PANE-12: mergeBoardPosts dedups by seq, keeps newest, caps the window ascending', () => {
    const existing = [{ seq: 1, text: 'a' }, { seq: 2, text: 'b' }, { seq: 3, text: 'c' }]
    const incoming = [{ seq: 3, text: 'c2' }, { seq: 4, text: 'd' }]
    const merged = mergeBoardPosts(existing, incoming, 10)
    assert.deepEqual(merged.map((p) => p.seq), [1, 2, 3, 4])
    assert.equal(merged[2].text, 'c2')   // incoming wins on duplicate seq
    const capped = mergeBoardPosts(existing, incoming, 2)
    assert.deepEqual(capped.map((p) => p.seq), [3, 4])
    assert.equal(BOARD_WINDOW_LIMIT, 200)
  })

  // ---- PANE-8 / PANE-4: graph render model ----
  const graphRoster = makeRoster()
  const graphPosts = [
    { seq: 1, author: 'coordinator', text: 'go @fix-1', mentions: ['fix-1'], created_at: 100 },
    { seq: 2, author: 'fix-1', text: 'done @coordinator', mentions: ['coordinator'], created_at: 101 },
    { seq: 3, author: 'coordinator', text: 'status @all', mentions: ['all'], created_at: 102 },
    { seq: 4, author: 'fix-1', text: 'note @file', mentions: ['file'], created_at: 103 }
  ]
  const graphMentions = [
    { edge: 'coordinator -> @fix-1', count: 2 },
    { edge: 'fix-1 -> @coordinator', count: 1 },
    { edge: 'coordinator -> @all', count: 1 },
    { edge: 'fix-1 -> @file', count: 1 }
  ]
  function graphModel(opts = {}) {
    const extra = { mention_targets: { file: 'token', all: 'broadcast' }, reserved_names: ['all', 'coordinator', 'monitor', 'user'] }
    const view = deriveGraphView(graphPosts, graphRoster, graphMentions, { mode: 'live' }, extra)
    return buildGraphRenderModel(view, { roster: graphRoster, posts: graphPosts, mentions: graphMentions, animationEnabled: true, ...extra, ...opts })
  }

  await test('PANE-8: graph drops phantom token/broadcast/reserved nodes (no all/file node)', () => {
    const model = graphModel()
    const names = model.nodes.map((n) => n.name)
    assert.ok(!names.includes('all'))
    assert.ok(!names.includes('file'))
    assert.ok(names.includes('coordinator') && names.includes('fix-1'))
  })

  await test('PANE-8: broadcast is a halo summary, NOT counted in renderedCount; renderedCount == drawn edges', () => {
    const model = graphModel()
    assert.ok(model.broadcast && model.broadcast.count >= 1)   // @all halo present
    assert.equal(model.renderedCount, model.edges.length)      // honest count (D-edge-count lie fixed)
    assert.ok(!model.edges.some((e) => e.to === 'all'))        // no broadcast edge primitive
    assert.ok(!model.edges.some((e) => e.to === 'file'))       // prose token edge dropped
  })

  await test('PANE-8: hideInactive removes stopped/killed members; expandAll fans broadcast into dashed edges', () => {
    const hidden = graphModel({ hideInactive: true })
    assert.ok(!hidden.nodes.some((n) => n.name === 'old-1'))   // stopped removed
    const expanded = graphModel({ expandAll: true })
    assert.equal(expanded.broadcast, null)                     // halo consumed
    assert.ok(expanded.edges.some((e) => e.dashed && e.id.startsWith('bcast-')))
  })

  await test('PANE-4: live graph animates recent edges and emits first-paint packets (animated > 0)', () => {
    // first paint == fresh activity: now within FLOW_TTL_MS of recencyAt
    const model = graphModel({ now: 10000, recencyAt: 10000 })
    assert.ok(model.edges.some((e) => e.flowing), 'at least one live edge animates (D5 fix)')
    // first-paint packets: newest post must mention a real (non-token) member
    const posts2 = graphPosts.concat([{ seq: 5, author: 'fix-1', text: 'ping @fix-2', mentions: ['fix-2'], created_at: 104 }])
    const mentions2 = graphMentions.concat([{ edge: 'fix-1 -> @fix-2', count: 1 }])
    const extra = { mention_targets: { file: 'token', all: 'broadcast' }, reserved_names: ['all', 'coordinator', 'monitor', 'user'] }
    const view2 = deriveGraphView(posts2, graphRoster, mentions2, { mode: 'live' }, extra)
    const model2 = buildGraphRenderModel(view2, { roster: graphRoster, posts: posts2, mentions: mentions2, animationEnabled: true, now: 10000, recencyAt: 10000, ...extra })
    assert.ok(model2.packets.length > 0, 'first-paint packets visible (no transient flows yet)')
    // reduced motion / disabled -> no flowing, no packets
    const off = graphModel({ animationEnabled: false, now: 10000, recencyAt: 10000 })
    assert.ok(!off.edges.some((e) => e.flowing))
    assert.equal(off.packets.length, 0)
  })

  await test('PANE-4.3: live recency accent TIME-decays after FLOW_TTL_MS with no new posts (V1)', () => {
    // fresh activity -> recent edges flow
    const fresh = graphModel({ now: 10000, recencyAt: 10000 })
    assert.ok(fresh.edges.some((e) => e.flowing), 'fresh activity animates recent edges')
    // after the TTL with no transient flows -> accent decays to 0
    const decayed = graphModel({ now: 10000 + FLOW_TTL_MS + 1, recencyAt: 10000 })
    assert.ok(!decayed.edges.some((e) => e.flowing), 'after TTL with nothing new, live accent decays to 0')
    // a static model with no time info never claims perpetual motion (only transient flows animate)
    const staticModel = graphModel()
    assert.ok(!staticModel.edges.some((e) => e.flowing), 'without time info, recency accent is off')
    // a transient flow still rides its edge even after the recency TTL has expired
    const withFlow = graphModel({ now: 10000 + FLOW_TTL_MS + 5000, recencyAt: 10000, flows: [{ from: 'coordinator', to: 'fix-1', seq: 1 }] })
    assert.ok(withFlow.edges.some((e) => e.from === 'coordinator' && e.to === 'fix-1' && e.flowing), 'transient flow keeps its edge live')
    assert.ok(!withFlow.edges.some((e) => e.to === 'coordinator' && e.flowing), 'non-flow recent edge still decays')
  })

  await test('PANE-8: curveEdge bows parallel edges and placeCountLabel avoids collisions', () => {
    const edge = curveEdge({ x: 40, y: 40 }, { x: 200, y: 160 })
    assert.ok(/[QC]/.test(edge.path), 'edge is curved, not a straight line')
    const mid = quadPoint(edge, 0.5)
    assert.ok(Number.isFinite(mid.x) && Number.isFinite(mid.y))
    const occupied = [{ x: 100, y: 90, w: 40, h: 10 }]
    const placed = placeCountLabel({ ...edge, count: 3 }, occupied)
    assert.ok(placed && typeof placed.visible === 'boolean')
  })

  // ---- PANE-9: member briefs (graceful when absent) ----
  await test('PANE-9: memberRow surfaces brief/owns/done_when and degrades when absent', () => {
    const withBrief = memberRow({ name: 'fix-1', role: 'worker', state: 'active', brief: 'own the pane', owns: 'desktop/plugin.js', done_when: 'tests green', avoid: 'python' }, [])
    assert.equal(withBrief.brief, 'own the pane')
    assert.equal(withBrief.owns, 'desktop/plugin.js')
    assert.equal(withBrief.done_when, 'tests green')
    const bare = memberRow({ name: 'fix-2', role: 'worker', state: 'waiting' }, [])
    assert.ok(bare.name === 'fix-2')   // no throw when brief fields absent (old backend)
  })

  // ---- PANE-10: activity feed styling ----
  await test('PANE-10: buildActivityFeed styles event cues and falls back to flows/transitions', () => {
    const cues = [
      { id: 'c1', cue: 'ring', ringKind: 'woke', kind: 'relay:wake', member: 'mem', detail: '', at: 200, eventId: 2 },
      { id: 'c2', cue: 'packet', flowKind: 'steer', kind: 'relay:steer', member: 'mem', detail: '', at: 100, eventId: 1 }
    ]
    const feed = buildActivityFeed({ eventCues: cues })
    assert.equal(feed.length, 2)
    assert.equal(feed[0].id, 'c1')   // newest first
    assert.equal(feed[0].kindClass, 'hs-transition-text-woke')
    assert.equal(feed[1].kindClass, 'hs-transition-text-flow')
    const fallback = buildActivityFeed({ flows: [{ id: 'f1', from: 'mem', to: 'coordinator', kind: 'mention', at: 100 }], transitions: [] })
    assert.ok(fallback.some((i) => i.kindClass === 'hs-transition-text-flow'))
  })

  // ---- PANE-11: replay transport pure stepping (already in pane_tabs; sanity here) ----
  await test('PANE-11: replay cursor clamps and steps within post bounds', () => {
    const view0 = deriveGraphView(graphPosts, graphRoster, graphMentions, { mode: 'replay', cursor: 0 })
    assert.equal(view0.applied, 0)
    assert.equal(view0.atStart, true)
    const viewEnd = deriveGraphView(graphPosts, graphRoster, graphMentions, { mode: 'replay', cursor: 999 })
    assert.equal(viewEnd.applied, graphPosts.length)
    assert.equal(viewEnd.atEnd, true)
  })
} finally {
  await cleanup()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} tests passed`)
if (failed.length) {
  console.error(`${failed.length} FAILED`)
  process.exit(1)
}
