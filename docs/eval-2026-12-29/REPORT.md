# hermes-swarm Desktop Pane — Evaluation Report (2026-12-29)

Evaluator: @eval (Wave 1, read-only audit). Plugin v0.3.0, repo `/opt/data/hermes-swarm` (git main, clean).
User complaint (board #85): *"animation panel is not clean and working good. it doesnt show how agents interating with each other like in antigravity do."*

**Verdict: the complaint is reproduced and explained.** The pane's tests all pass, but three critical rendering defects make the animation panel invisible or broken exactly when a swarm is busy, and the data feed exposes no interaction *events* — so the pane can only draw a static aggregate of mentions, never the live story of agents waking, steering, handing off and landing work. Antigravity's Graph/Board grammar (curved weighted edges, replay pacing, fade-truncated posts, legend) is largely absent.

## 1. Method

- **Reference baseline (authoritative):** official Antigravity docs fetched via curl from `https://antigravity.google/docs/swarm.md` (240 lines; copy: `../../cache` scratch `eval/antigravity-swarm.md`) plus the two official pane screenshots embedded in that page, saved here as `evidence/reference-antigravity-board.png` and `evidence/reference-antigravity-graph.png`. The plugin README comparison table was NOT used as baseline.
- **Code audit:** `desktop/plugin.js` (1577 lines) read end-to-end; backend read path `dashboard/plugin_api.py` (180 lines), `hermes_swarm/board.py` read seams (`posts` L547, `events` L648, roster/members), `routing.py`, `states.py`, `tools.py` event catalogue.
- **Tests (all run, all green — baseline):**
  - `node tests-js/desktop_plugin.test.mjs` → PASS (registration contract: id `hermes-swarm`, pane `pane`, area `panes`, placement right, element `SwarmPane`).
  - `node tests-js/animations.test.mjs` → 11/11 ok.
  - `node tests-js/pane_tabs.test.mjs` → 14/14 ok.
  - `PYTHONPATH=. python3 -m unittest discover -s tests -p 'test_*.py'` → **191 tests, OK** (18.7s; two non-fatal `ResourceWarning` temp-dir cleanups).
  - Both JS animation suites explicitly state *"Electron/browser pixel render NOT verified"* — this audit supplies that missing layer.
- **Empirical harness (eval-only, never shipped):** `/opt/data/cache/scratch/eval/harness/` — mini-React shim (hooks, keyed reconciliation, effect cleanups), SDK stub (`register/rest/notify`), host-CSS approximation, `mount.js` registers the **committed** `desktop/plugin.js` unmodified. Driven by Playwright (`playwright-core@1.64.1` + local chromium headless shell) at the real pane size **320×900**.
- **Real live data, read-only:** fixtures exported via the plugin's own `_board_impl` from `file:/opt/data/plugin-data/hermes-swarm/swarm.db?mode=ro` (this running swarm is live test data). 8 swarms exported; primary scenarios: `af0094c820a3` (8 members, 17 posts, 36 mention edges, 108 events), `81e283842ac8` (this swarm: 1 member + coordinator, posts mentioning unborn @pane/@api/@verifier), `fe017ba3164f` (all stopped). **The live DB was never written.**
- Screenshots + numeric measurements: `evidence/*.png`, `evidence/measurements-shots.json`, `evidence/measurements-geometry.txt`. Zero console/page errors in every scenario — the defects below are visual/semantic, not crashes.

## 2. Defect list (severity · file:line · repro evidence)

### CRITICAL

**D1 — The animated stage collapses to 2px whenever the Board feed is long (the panel literally disappears).**
`desktop/plugin.js:1455` root is `flex h-full flex-col … overflow-auto`; the stage wrapper (`SwarmStage`, rendered at 1477) has default `flex-shrink:1` and no `flex:none` in `SWARM_STAGE_CSS` (739–743). With long board content the flex column shrinks the stage to its border.
*Evidence:* `measurements-geometry.txt` — Board tab: `stageBox {w:296, h:2}` while its SVG is 245px tall (clipped by `overflow:hidden`, 740); Graph tab (short content): `stageBox h:247`. `paneScrollHeight 20806 vs clientHeight 900`. `evidence/07b-stage-closeup.png` and `08-stage-state-transitions.png` are **592×6 px** element screenshots (2px CSS + borders). Vision analysis of `01-board-running.png` and `02-members-running.png`: *"No — the animated stage is not visible at the top."* This is the primary cause of "animation panel not working": on any busy swarm the user sees no animation at all.
*Fix verified in harness:* adding `flex: none` to `.hs-swarm-stage` → stage 247px on Board tab (`evidence/17-proposed-fix-board-stage-visible.png`, vision-confirmed clean).

**D2 — Flow dots never travel along their edges; they fly offset and exit the stage.**
`desktop/plugin.js:919–925`: the flow dot is a `<circle cx=start.x cy=start.y>` whose CSS `offsetPath` is the **absolute** viewBox path `M start L end` (923). Chromium's motion offset adds the path point to the circle's existing position, so the dot is permanently displaced and leaves the 240×200 viewBox (clipped by `overflow:hidden`).
*Evidence:* `measurements-geometry.txt` SAMPLE 0–5: dot on edge `120,30→120,98` stays at screen x=123 (edge is at x≈160), `distToEdge 36.7px` constant; second dot drifts to `distToEdge 107.5px`; at `offset-distance:100%` dot center maps to viewBox y≈218 (>200 → clipped). `evidence/07-stage-new-post-flow.png`.
*Fix verified in harness:* `cx:0, cy:0` (path already absolute) → `distToEdgePx: 0, onEdge: true` for **both** dots (`evidence/18-proposed-fix-flow-on-edge.png`).

### HIGH

**D3 — Flows to the coordinator and to not-yet-spawned workers are silently skipped: the most important interactions draw nothing.**
`pointFor` (880–886) falls back to `CENTER` for any name not in the roster; the coordinator is also `CENTER` (879); `buildStageChildren` skips edges with `start==end` (909). So coordinator→@pane/@api/@verifier (this swarm's entire dispatch story) and any user/unknown-author flow produce **zero** stage visuals.
*Evidence:* scenario `81e283842ac8`, post `coordinator → @pane @api @verifier`: `flowToUnborn.flowLines = []`, `dots 0` (`measurements-shots.json`); `evidence/10-flow-to-unborn-member.png` (14KB, empty stage). The activity ticker shows the text, the stage shows nothing.

**D4 — "Follow: on" does not follow: no auto-scroll anywhere.**
The follow effect (1418–1420) only marks posts read. There is no `scrollIntoView`/`scrollTop` write in the whole file (grep: zero `scroll` matches). Antigravity's Follow = *"auto-scroll new posts"* (official docs, Board tab).
*Evidence:* `followScroll: {scrollTop: 0, lastPostBelowFold: true, lastPostSeq: "#96 …"}` with Follow:on; newest post 20k px below the fold (`measurements-shots.json`).

**D5 — The Live graph is completely static: no animated message flow, no live edge highlighting.**
`MentionGraph` applies animation classes only when `props.playing` (replay) — `liveClass` at 1264. In Live mode: `animatedEdgesInLiveMode: 0` on a running 8-member swarm with fresh posts. The stage's flow edges (910–917) are not mirrored in the graph, and the graph never highlights the edge of the post that just arrived. This is the core of *"doesn't show how agents interacting"*.
*Evidence:* `measurements-shots.json` graph block; `evidence/03-graph-live.png`.

**D6 — Phantom nodes: broadcast tokens, prose false-positives and unborn workers are drawn as full members.**
`graphNodeNames` (638–661) adds every mention target/author; node rendering (1283) gives them all the same filled gray disc. `all` (broadcast), `file` and `mention` (prose false-positives parsed by the backend mention regex and stored in `posts.mentions`), and unborn `pane/api/verifier` appear indistinguishable from real workers.
*Evidence:* af0094c820a3 graph = 12 nodes for 8 members + coordinator; non-roster targets computed from real fixtures: `['all','file']` (af0094c820a3), `['all','mention']` (fe017ba3164f), `['api','pane','verifier']` (this swarm). Vision on `11-this-swarm-graph.png`: *"No visual distinction… a viewer cannot tell which nodes are real processes versus planned/absent ones."*

**D7 — Board is an unbounded wall of raw text; meta wraps to 3 lines.**
`BoardPost` (1110–1126) renders full `post.text` with no truncation/expand; meta line `#seq author → @mentions · time` wraps per recipient. 17 posts = 30,255 chars = **20,806px** of scroll (23 screens). Antigravity reference: single-line header (bold author + muted → recipients left, `#seq · time` right), rich body with code chips and `#N` ref badges, long bodies **fade-truncated and expandable**, thin dividers, tab count badges.
*Evidence:* `measurements-shots.json` board block; vision on `01-board-running.png` (*"nine recipients force the metadata to wrap across three lines… no truncation, no collapse/expand affordance"*) vs `reference-antigravity-board.png`.

**D8 — Interaction *events* are invisible: the backend never exposes them.**
The DB `events` table (108 rows for af0094c820a3) records `relay:wake/steer/stop`, `dispatch:ok/failed`, `child:started`, `land:*`, `state:a->b`, `hop_cap_escalated` with timestamps (`hermes_swarm/tools.py`, `board.py:640–654`). `/board` (`dashboard/plugin_api.py:153–161`) returns only posts/roster/mention-aggregate/pending-count — **no events**. The pane can only infer state changes by diffing roster snapshots every 3s (203–231), so wake/steer/stop/dispatch/land — the actual agent-to-agent mechanics — are never shown, and transitions faster than the poll interval are lost entirely.
*Evidence:* `/board` response keys in every fixture; activity feed contains only generic `↝ a → @b (mention)` and poll-granularity `(woke)/(finished)` items.

### MEDIUM

**D9 — Two different mental models: stage center is "core", graph center is "coordinator".**
Stage label hardcoded `'core'` (954); graph uses `'coordinator'` (655, 1285). Vision flagged the mismatch explicitly. Antigravity uses `@coordinator` everywhere.

**D10 — Graph status lies about edge count: "Live · 36 edges" but only 30 drawn.**
Status counts `view.edges.length` (1347) = 36 from the mention aggregate; rendering skips 6 self-edges (`start==end`, 1253): real self-mentions `verify-a→@verify-a`, `cards→@cards`, `mem→@mem`, `ssh→@ssh`, `storage→@storage`, `coordinator→@coordinator`. Also the aggregate covers **all** posts (plugin_api.py:145) while replay covers only the 200-post window — Live and end-of-replay graphs can disagree.

**D11 — Graph readability: straight chords through everything, overlapping count labels, no legend, no toggles.**
12 overlapping count-label pairs measured (`countOverlaps: 12`, e.g. `3@0` over `2@5`); labels struck through by edges (vision); edges are straight lines (1254–1266) vs Antigravity's curved béziers; no legend for colors/width/dashes; no `Hide inactive` / `Expand @all` toggles (both present in the official reference).

**D12 — Members tab shows no briefs: you can't tell what a member is supposed to do.**
Roster SELECT (plugin_api.py:136–140) omits `brief, owns, avoid, done_when` although the columns exist in `members`. `MemberRow` (1154–1184) shows name/state/role/model/latest-post# + raw snippet only. Antigravity Members: status, model, latest post #, current-work snippet, click-to-open-conversation. Vision on `02-members-running.png`: *"no task brief, no ownership scope, no acceptance criteria anywhere."* Also: empty `RETIRED (0)` header rendered (1519–1521), raw markdown leaks into snippets.

**D13 — Replay is missing the reference's transport grammar.**
No timeline scrubber, no speed control, no pacing (real-time vs fixed), no "N posts over Xm Ys" metadata, no legend; current post rendered as unbounded raw text (1352). Present: ⏮ ◀ ▶/⏸ ▶| Live, `#seq · author · time`. Antigravity reference has all of the missing controls. (`REPLAY_STEP_MS=700` fixed, plugin.js:459.)

**D14 — Polling is full-window and push-free.**
Every 3s the pane refetches the entire 200-post window (~30–60KB) — `/board?limit=200` (1392). The backend **already supports `since`** (plugin_api.py:117–123) and the SDK offers `ctx.socket`, both unused (grep: no `since`/`socket` in plugin.js). Consequences: up-to-3s latency, wasted bandwidth, and state transitions between polls lost (see D8). `FLOW_TTL_MS=2400 < 3000` poll also leaves a ~0.6s dead gap between flow bursts; multiple posts arriving in one poll fire all flows simultaneously with no stagger.

**D15 — Stage edge hairball: all-history mention chords with no recency weighting.**
Stage draws every accumulated mention edge (890–907) at opacity-by-count; old and new edges look identical, lines cross the center and node labels. Vision on the fix-preview still notes cross-edges through the core. Antigravity's graph is the place for aggregate weight; the stage should privilege *recent* flow.

### LOW

**D16 — Activity feed CSS classes are dead.** `hs-swarm-activity-item` and `hs-transition-text-*` (1028–1031) have no rules in either CSS block; items render as unstyled inherited 13px text (probe: `color rgb(148,163,184)`).
**D17 — First-paint flash:** before the first fetch resolves the pane shows *"No swarm in this profile yet. Start one with /swarm <task>…"* (1456–1461) even when a swarm exists — should be a loading state. (`evidence/15-first-paint-no-fixture.png`.)
**D18 — Transport glyphs can render as tofu:** ⏮ ⏭ ⏸ (1332–1339) showed as missing-glyph boxes in headless Chromium (font-dependent; verify in the real desktop font, provide text fallback).
**D19 — Board meta/time formatting:** `formatTime` is locale-dependent; reference uses compact `2:24 PM`; tab labels lack count badges (reference: `Board 8`, `Members 4`).

## 3. What already works (do not regress in Wave 2)

- Registration contract + SDK-only imports (no DOM patching, no eval) — `desktop_plugin.test.mjs` PASS.
- **Reduced motion fully honored:** 0 animated elements, replay Play disabled (`measurements-shots.json` reduced-motion; `evidence/14-reduced-motion.png`).
- **Idle/stopped swarms are static:** 0 animated elements (`evidence/12-stopped-idle.png`).
- State transitions *are* detected at poll granularity with semantic rings (`hs-transition-woke/finished/steered/stopped/killed`) + activity text — verified live (`evidence/16-proposed-fix-stage-transitions.png`).
- Replay accumulates edges correctly step-by-step; search/filter on Board and Members work; unread divider + mark-read logic sound; effect/timer/animator cleanup on unmount correct; swarm switching re-baselines animation state.
- Backend is strictly read-only (`mode=ro`), profile-aware, no core imports — keep it that way.

## 4. Antigravity feature matrix (official docs + official screenshots)

Classification: **C** = core coordination (runtime), **P** = presentation layer (pane scope), **X** = platform-only / out of scope for this pane.

| # | Feature (source: antigravity.google/docs/swarm.md + pane screenshots) | Class | hermes-swarm v0.3.0 status |
|---|---|---|---|
| 1 | Coordinator splits non-colliding work, does no technical work itself | C | Have (protocol + tools) |
| 2 | Named workers (@parser) and numbered pools (@fix-1..4, group=) | C | Have |
| 3 | Public briefs: owns / must-not-touch / done-when | C | Have in DB; **not surfaced in pane (D12)** |
| 4 | 1 verifier per 2–4 workers, reads diffs/runs tests | C | Have (role=verifier) |
| 5 | Single ordered append-only public board, #seq | C | Have |
| 6 | @name / @group / @all routing; worker-to-worker direct posts | C | Have (routing.py) |
| 7 | Idle members sleep token-free; wake on mention; steer running workers | C | Have; **invisible in pane (D8)** |
| 8 | @monitor posts-only-when-quiet pattern | C | Have (protocol guidance) |
| 9 | Model pinning per worker | C | Have; shown in Members |
| 10 | Per-worker git worktrees; land-before-remove; conflict abort | C | Have; **land events invisible (D8)** |
| 11 | Killed = permanent tombstones, never respawn | C | Have (states.py) |
| 12 | Quota warnings; workers pause on quota exhaustion | C | Warn have; **no paused state** (runtime gap, out of pane scope) |
| 13 | Relay/hop caps with escalation to coordinator | C | Have (hop_cap_escalated) |
| 14 | Swarm pane reachable from coordinator reply | P/X | Pane exists; chat→pane link is host SDK territory (X) |
| 15 | Header: swarm title + Live indicator | P | Have (title=task, status line) |
| 16 | Board tab: search, member filter, Follow=auto-scroll, New divider | P | Have except **Follow doesn't scroll (D4)** |
| 17 | Post anatomy: avatar/color, bold author → recipients, #seq·time right, rich body, fade-truncate+expand, ref badges | P | **Missing (D7)** — raw text wall |
| 18 | Tab count badges (Board 8 / Members 4) | P | Missing (D19) |
| 19 | Members tab: coordinator first, Active/Standing by/Retired groups, status+model, latest post #, work snippet | P | Mostly have; **briefs missing (D12)**, empty RETIRED(0) |
| 20 | Members: click opens member conversation | P/X | Needs host navigation API — platform-dependent (X unless SDK exposes it) |
| 21 | Graph tab: weighted mention arrows, step/play/Live replay | P | Have structurally; **Live static (D5)**, phantoms (D6), count lie (D10) |
| 22 | Graph grammar: pill nodes, curved edges, width=count, dashed=@all, legend, Hide inactive / Expand @all | P | **Missing (D6, D11)** |
| 23 | Replay transport: scrubber, speed, pacing (real-time/fixed), "N posts over T" | P | **Missing (D13)** |
| 24 | Animated message flow along edges; semantic wake/steer/stop cues | P | Stage attempts it but **broken (D1–D3)**; graph none (D5); events absent (D8) |
| 25 | CLI status line (workers active/waiting/total), Alt+S, /swarm board TUI with expand/collapse | X | Separate surface (CLI), not the desktop pane |
| 26 | Mobile Swarm sheet (board/members/graph) | X | Platform-only |
| 27 | Remote Agents (ssh, controls, modes) | X | Platform-only |
| 28 | Open in IDE | X | Platform-only |

**Scope conclusion:** everything needed to match Antigravity's *interaction story* is P-class and achievable inside `desktop/plugin.js` + small read-seam additions. No X-class feature is required.

## 5. Evidence index

| File | Shows |
|---|---|
| `01-board-running.png` | Board tab, 8-member live swarm: stage invisible (D1), text wall (D7), wrapped meta |
| `02-members-running.png` | Members tab: no briefs (D12), stage invisible, RETIRED(0) |
| `03-graph-live.png` | Live graph: 12 nodes incl. phantoms, 30 chords, overlapping counts, static (D5/D6/D11) |
| `04/05/06-graph-replay-*.png` | Replay step 0 / step 6 / playing — accumulation works |
| `07-stage-new-post-flow.png`, `07b-stage-closeup.png` (592×6px!) | Flow attempt; collapsed stage (D1), dots off-edge (D2) |
| `08-stage-state-transitions.png` (592×6px) | Transition rings exist but stage collapsed |
| `09-this-swarm-board.png`, `10-flow-to-unborn-member.png` | This swarm: coordinator→unborn flows draw nothing (D3) |
| `11-this-swarm-graph.png` | Phantom pane/api/verifier + isolated user node (D6) |
| `12-stopped-idle.png`, `13-stopped-graph.png` | Idle = static (correct) |
| `14-reduced-motion.png` | Reduced motion honored (correct) |
| `15-first-paint-no-fixture.png` | "No swarm" flash (D17) |
| `16/17/18-proposed-fix-*.png` | Harness-verified fixes: stage visible, dots on edges (D1/D2 acceptance previews) |
| `reference-antigravity-board.png`, `reference-antigravity-graph.png` | Official target design |
| `measurements-shots.json`, `measurements-geometry.txt` | All numeric measurements quoted above |

Harness + fixtures + drivers (eval-only): `/opt/data/cache/scratch/eval/` (`harness/`, `shots.mjs`, `probe2.mjs`, `probe3-fixcheck.mjs`, `board-*.json`). Repo changes by @eval: **this directory only** (`docs/eval-2026-12-29/`). No live install, no live DB writes, no git commits.
