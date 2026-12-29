// Pure-logic tests for the v0.3.0 Antigravity-style Board / Members / Graph tabs.
//
// Scope and honesty:
//   - Imports the real committed bytes of desktop/plugin.js through the same
//     minimal public-SDK stubs as animations.test.mjs / desktop_plugin.test.mjs
//     and exercises the NEW pure tab/board/members/graph helpers.
//   - Covers: tab switching; Board search / member-filter / follow / unread
//     divider; Members grouping (Active / Standing by / Retired) + search +
//     coordinator-first; Graph replay step / play-step / Live and incremental
//     edge accumulation.
//   - The replay auto-play TIMER and its prefers-reduced-motion gating live in
//     the React component (useEffect) and are structural; the testable core of
//     "play" is the pure stepReplayCursor / clampReplayCursor stepping, which is
//     exercised here. No Electron/browser pixel render is claimed.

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
  const work = await mkdtemp(join(tmpdir(), 'hermes-swarm-tabs-'))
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

// ---- fixtures -------------------------------------------------------------
const roster = [
  { name: 'alpha', role: 'worker', state: 'active', grp: 'fix', model_pin: 'gpt-x' },
  { name: 'beta', role: 'worker', state: 'waiting', grp: 'fix' },
  { name: 'gamma', role: 'verifier', state: 'stopped' },
  { name: 'delta', role: 'worker', state: 'killed' },
  { name: 'epsilon', role: 'worker', state: 'active' }
]
const posts = [
  { seq: 1, author: 'coordinator', text: 'kick off @alpha', mentions: ['alpha'], created_at: 100 },
  { seq: 2, author: 'alpha', text: 'handoff @beta', mentions: ['beta'], created_at: 101 },
  { seq: 3, author: 'beta', text: 'need review @alpha @gamma', mentions: ['alpha', 'gamma'], created_at: 102 },
  { seq: 4, author: 'coordinator', text: 'status @all', mentions: ['all'], created_at: 103 },
  { seq: 5, author: 'alpha', text: 'again @beta', mentions: ['beta'], created_at: 104 }
]
const mentions = [
  { edge: 'coordinator -> @alpha', count: 1 },
  { edge: 'alpha -> @beta', count: 2 },
  { edge: 'beta -> @alpha', count: 1 },
  { edge: 'beta -> @gamma', count: 1 },
  { edge: 'coordinator -> @all', count: 1 }
]
const seqs = (list) => list.map((p) => p.seq)
const edgeMap = (edges) => Object.fromEntries(edges.map((e) => [`${e.from}->${e.to}`, e.count]))

const { mod, cleanup } = await loadDesktopPlugin()
const {
  PANE_TABS, normalizeTab, switchTab, cycleTab,
  sortPostsAscending, newestSeq, postMatchesSearch, postMatchesMember,
  filterBoardPosts, unreadDividerIndex, deriveBoardView,
  memberGroup, latestPostBy, snippet, memberRow, deriveMembersView,
  graphNodeNames, edgesFromPosts, edgesFromMentions,
  clampReplayCursor, stepReplayCursor, deriveGraphView, buildGraphRenderModel, FLOW_TTL_MS
} = mod

// ---- tab switching --------------------------------------------------------
await test('tab switching: normalize / switch / cycle across Board, Members, Graph', () => {
  assert.deepEqual(PANE_TABS, ['board', 'members', 'graph'])
  assert.equal(normalizeTab('board'), 'board')
  assert.equal(normalizeTab('members'), 'members')
  assert.equal(normalizeTab('graph'), 'graph')
  assert.equal(normalizeTab('bogus'), 'board')
  assert.equal(normalizeTab(undefined), 'board')
  assert.equal(switchTab('board', 'graph'), 'graph')
  assert.equal(switchTab('graph', 'nope'), 'board')
  assert.equal(cycleTab('board', 1), 'members')
  assert.equal(cycleTab('members', 1), 'graph')
  assert.equal(cycleTab('graph', 1), 'board')
  assert.equal(cycleTab('board', -1), 'graph')
  assert.equal(cycleTab('board', 3), 'board')
})

// ---- board: ordering / search / member filter ----------------------------
await test('board: posts sort ascending by seq and drop entries without seq', () => {
  const shuffled = [posts[3], posts[0], posts[2], posts[1], posts[4], { author: 'x' }]
  assert.deepEqual(seqs(sortPostsAscending(shuffled)), [1, 2, 3, 4, 5])
  assert.equal(newestSeq(posts), 5)
  assert.equal(newestSeq([]), 0)
})

await test('board search matches text, author and mentions, case-insensitive', () => {
  assert.equal(postMatchesSearch(posts[0], 'kick'), true)
  assert.equal(postMatchesSearch(posts[0], 'COORDINATOR'), true)
  assert.equal(postMatchesSearch(posts[1], 'beta'), true)
  assert.equal(postMatchesSearch(posts[0], 'zzz'), false)
  assert.equal(postMatchesSearch(posts[0], ''), true)
  assert.deepEqual(seqs(filterBoardPosts(posts, { search: 'review' })), [3])
})

await test('board member filter keeps authored-by OR mentioning posts', () => {
  assert.equal(postMatchesMember(posts[1], 'alpha'), true)   // author
  assert.equal(postMatchesMember(posts[0], 'alpha'), true)   // mention
  assert.equal(postMatchesMember(posts[1], 'beta'), true)    // mention
  assert.equal(postMatchesMember(posts[0], 'beta'), false)
  assert.equal(postMatchesMember(posts[0], ''), true)
  assert.equal(postMatchesMember(posts[1], '@alpha'), true)  // strips leading @
  assert.deepEqual(seqs(filterBoardPosts(posts, { member: 'alpha' })), [1, 2, 3, 5])
  assert.deepEqual(seqs(filterBoardPosts(posts, { member: 'beta', search: 'again' })), [5])
})

// ---- board: follow + unread divider --------------------------------------
await test('board unread divider sits before the first post newer than last-viewed seq', () => {
  assert.equal(unreadDividerIndex(posts, 0), 0)
  assert.equal(unreadDividerIndex(posts, 2), 2)
  assert.equal(unreadDividerIndex(posts, 3), 3)
  assert.equal(unreadDividerIndex(posts, 5), -1)
  assert.equal(unreadDividerIndex([], 0), -1)
})

await test('board follow auto-selects newest; unread divider tracks last-viewed seq', () => {
  const followOn = deriveBoardView(posts, { follow: true, lastViewedSeq: 0 })
  assert.equal(followOn.selectedSeq, 5)
  assert.equal(followOn.hasUnread, true)
  assert.equal(followOn.dividerIndex, 0)

  const followOff = deriveBoardView(posts, { follow: false, lastViewedSeq: 3 })
  assert.equal(followOff.selectedSeq, null)
  assert.equal(followOff.dividerIndex, 3)
  assert.equal(followOff.hasUnread, true)

  const caughtUp = deriveBoardView(posts, { follow: false, lastViewedSeq: 5 })
  assert.equal(caughtUp.hasUnread, false)
  assert.equal(caughtUp.dividerIndex, -1)

  const filteredFollow = deriveBoardView(posts, { follow: true, member: 'alpha', lastViewedSeq: 0 })
  assert.deepEqual(seqs(filteredFollow.posts), [1, 2, 3, 5])
  assert.equal(filteredFollow.selectedSeq, 5)
})

// ---- members: grouping + search ------------------------------------------
await test('members group states into Active / Standing by / Retired', () => {
  assert.equal(memberGroup('active'), 'active')
  assert.equal(memberGroup('waiting'), 'standingBy')
  assert.equal(memberGroup('stopped'), 'retired')
  assert.equal(memberGroup('killed'), 'retired')
  assert.equal(memberGroup('unknown'), 'standingBy')
})

await test('members latest post + snippet are derived from board posts', () => {
  assert.equal(latestPostBy(posts, 'alpha').seq, 5)
  assert.equal(latestPostBy(posts, 'beta').seq, 3)
  assert.equal(latestPostBy(posts, 'coordinator').seq, 4)
  assert.equal(latestPostBy(posts, 'nobody'), null)
  assert.equal(snippet('hello   world', 80), 'hello world')
  assert.equal(snippet('abcdefghij', 5), 'abcd…')
  const row = memberRow(roster[0], posts)
  assert.equal(row.latestSeq, 5)
  assert.equal(row.lastSnippet, 'again @beta')
  assert.equal(row.model, 'gpt-x')
})

await test('members view: coordinator first, workers grouped, model inherited when unpinned', () => {
  const view = deriveMembersView(roster, posts, {})
  assert.equal(view.coordinator.name, 'coordinator')
  assert.equal(view.coordinator.role, 'coordinator')
  assert.equal(view.coordinator.latestSeq, 4)
  assert.deepEqual(view.groups.active.map((r) => r.name), ['alpha', 'epsilon'])
  assert.deepEqual(view.groups.standingBy.map((r) => r.name), ['beta'])
  assert.deepEqual(view.groups.retired.map((r) => r.name), ['gamma', 'delta'])
  const beta = view.groups.standingBy[0]
  assert.equal(beta.model, 'inherited')
  assert.equal(beta.latestSeq, 3)
})

await test('members search filters by name or role and can hide the coordinator', () => {
  const byName = deriveMembersView(roster, posts, { search: 'alpha' })
  assert.equal(byName.coordinator, null)
  assert.deepEqual(byName.groups.active.map((r) => r.name), ['alpha'])
  assert.deepEqual(byName.groups.standingBy, [])
  assert.deepEqual(byName.groups.retired, [])
  const byRole = deriveMembersView(roster, posts, { search: 'verifier' })
  assert.deepEqual(byRole.groups.retired.map((r) => r.name), ['gamma'])
  assert.deepEqual(byRole.groups.active, [])
})

// ---- graph: edges + replay -----------------------------------------------
await test('graph accumulates directed weighted edges from posts and from the mention summary', () => {
  assert.deepEqual(edgesFromPosts([]), [])
  const fromPosts = edgeMap(edgesFromPosts(posts))
  assert.deepEqual(fromPosts, {
    'coordinator->alpha': 1,
    'alpha->beta': 2,
    'beta->alpha': 1,
    'beta->gamma': 1,
    'coordinator->all': 1
  })
  const fromMentions = edgeMap(edgesFromMentions(mentions))
  assert.deepEqual(fromMentions, fromPosts)
  for (const e of edgesFromPosts(posts)) {
    assert.notEqual(e.from, e.to)
    assert.ok(e.count >= 1)
  }
})

await test('graph replay cursor clamps and steps within [0, total]', () => {
  assert.equal(clampReplayCursor(-1, 5), 0)
  assert.equal(clampReplayCursor(99, 5), 5)
  assert.equal(clampReplayCursor(3, 5), 3)
  assert.equal(clampReplayCursor(2.6, 5), 3)
  assert.equal(stepReplayCursor(0, 1, 5), 1)
  assert.equal(stepReplayCursor(5, 1, 5), 5)
  assert.equal(stepReplayCursor(0, -1, 5), 0)
  assert.equal(stepReplayCursor(2, -5, 5), 0)
})

await test('graph replay steps accumulate edges incrementally in ascending seq', () => {
  const at0 = deriveGraphView(posts, roster, mentions, { mode: 'replay', cursor: 0 })
  assert.equal(at0.applied, 0)
  assert.equal(at0.atStart, true)
  assert.equal(at0.currentPost, null)
  assert.deepEqual(at0.edges, [])

  const at1 = deriveGraphView(posts, roster, mentions, { mode: 'replay', cursor: 1 })
  assert.deepEqual(edgeMap(at1.edges), { 'coordinator->alpha': 1 })
  assert.equal(at1.currentPost.seq, 1)

  const at2 = deriveGraphView(posts, roster, mentions, { mode: 'replay', cursor: 2 })
  assert.deepEqual(edgeMap(at2.edges), { 'coordinator->alpha': 1, 'alpha->beta': 1 })

  const at5 = deriveGraphView(posts, roster, mentions, { mode: 'replay', cursor: 5 })
  assert.equal(at5.atEnd, true)
  assert.equal(at5.currentPost.seq, 5)
  assert.deepEqual(edgeMap(at5.edges), edgeMap(edgesFromPosts(posts)))

  // stepping forward never loses edges and weights only grow
  let prev = {}
  for (let cursor = 0; cursor <= 5; cursor += 1) {
    const view = deriveGraphView(posts, roster, mentions, { mode: 'replay', cursor })
    const map = edgeMap(view.edges)
    for (const key of Object.keys(prev)) {
      assert.ok(map[key] >= prev[key], `edge ${key} must not shrink while stepping`)
    }
    prev = map
  }
  assert.equal(prev['alpha->beta'], 2)
})

await test('graph Live returns the full accumulated graph; nodes include coordinator + roster + mention targets', () => {
  const live = deriveGraphView(posts, roster, mentions, { mode: 'live' })
  assert.equal(live.mode, 'live')
  assert.equal(live.applied, live.total)
  assert.deepEqual(edgeMap(live.edges), edgeMap(edgesFromMentions(mentions)))
  const names = graphNodeNames(roster, posts, mentions)
  for (const expected of ['coordinator', 'alpha', 'beta', 'gamma', 'delta', 'epsilon']) {
    assert.ok(names.includes(expected), `graph must include node ${expected}`)
  }
  // PANE-8: @all is a broadcast halo, NOT a graph node; prose tokens are dropped.
  assert.ok(!names.includes('all'), '@all must be a broadcast halo, not a node')
  assert.ok(live.edges.some((e) => e.to === 'all'), 'broadcast edge still accumulated')
  assert.equal(live.nodes.length, names.length)
  // default (no replay state) is Live
  assert.equal(deriveGraphView(posts, roster, mentions).mode, 'live')
})

await test('PANE-4.4: live graph flowing accent expires after FLOW_TTL_MS (time TTL, not post-count)', () => {
  const view = deriveGraphView(posts, roster, mentions, { mode: 'live' })
  const base = { roster, posts, mentions, animationEnabled: true }
  // fresh activity (now within TTL of recencyAt) -> recent edges flow
  const fresh = buildGraphRenderModel(view, { ...base, now: 50000, recencyAt: 50000 })
  assert.ok(fresh.edges.some((e) => e.flowing), 'fresh activity animates recent edges')
  // after the TTL with no new posts and no transient flows -> 0 flowing edges
  const expired = buildGraphRenderModel(view, { ...base, now: 50000 + FLOW_TTL_MS + 1, recencyAt: 50000 })
  assert.equal(expired.edges.filter((e) => e.flowing).length, 0, 'flowing accent decays to 0 after TTL')
  // a transient flow keeps its own edge alive past the recency TTL
  const riding = buildGraphRenderModel(view, { ...base, now: 50000 + FLOW_TTL_MS + 1, recencyAt: 50000, flows: [{ from: 'alpha', to: 'beta', seq: 5 }] })
  assert.ok(riding.edges.some((e) => e.from === 'alpha' && e.to === 'beta' && e.flowing), 'transient flow edge stays live')
})

await cleanup()

const failed = results.filter((r) => !r.ok)
console.log(`\npane tabs logic ${failed.length ? 'FAILED' : 'OK'} (${results.length} tests; Electron/browser pixel render NOT verified)`)
if (failed.length) process.exit(1)
