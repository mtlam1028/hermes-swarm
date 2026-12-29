# hermes-swarm Pane Upgrade Spec (2026-12-29)

Companion to `REPORT.md` (defect IDs D1–D19 referenced below). Owner split per coordinator plan:
**Wave 2:** @pane owns `desktop/plugin.js` + `tests-js/`; @api owns `dashboard/plugin_api.py` + `hermes_swarm/` read seams + `tests/` — only the BACKEND items marked REQUIRED below. @verifier checks both.
**Wave 3:** fixes → independent QA acceptance → install to `/opt/data/plugins/hermes-swarm` + `/opt/data/desktop-plugins/hermes-swarm` **only after the swarm retires** (python-plugin hot-reload mid-swarm can orphan members). Nobody edits live installs or the live `swarm.db` before then.

Design target: the official Antigravity pane grammar (`evidence/reference-antigravity-*.png`): interaction is a *story in time* — packets move along edges when posts arrive, wakes/stops are visible events, the aggregate graph is a replayable weighted map, and the board is scannable. Priorities: **P0 live interaction visualization → P1 cleanliness/declutter → P2 replay & polish.**

Global constraints (all items):
- Public SDK only (`@hermes/plugin-sdk`, `react`, `react/jsx-runtime`); no JSX on disk, no DOM patching, no eval; keep the registration contract (`desktop_plugin.test.mjs`).
- Backend stays strictly read-only (`mode=ro`), no Hermes core imports, no network/credentials; additive response fields only (existing keys/shapes unchanged).
- All motion gated by `prefers-reduced-motion` (existing `useReducedMotion`); timers/animators torn down on unmount; idle/stopped swarms render zero animations.
- Every PANE item lands with tests-js coverage; every BACKEND item with python unittest coverage. Existing 191 python + 26 JS tests must stay green.

---

## P0 — Live agent-to-agent interaction visualization

### PANE-1 · Stage must never collapse (fixes D1) — CRITICAL
Change: `.hs-swarm-stage { flex: none; }` (and `flex: none` on header/status/tab rows so only the feed scrolls). Keep stage `overflow:hidden`.
Acceptance:
1. With a 200-post board at 320×900, `.hs-swarm-stage` bounding height ≥ 200px on **every** tab; SVG fully inside the wrapper.
2. Harness screenshot shows the stage above the tabs on the Board tab (compare `evidence/17-proposed-fix-board-stage-visible.png`).
3. tests-js: layout regression test asserting stage wrapper declares `flex: none` (CSS-string assertion, same style as `animations.test.mjs`) + pane root still `overflow-auto`.
Verified-in-harness: yes (stage 2px → 247px).

### PANE-2 · Flow packets must ride their edges (fixes D2) — CRITICAL
Change: flow-dot circle `cx:0, cy:0` (offset-path already carries absolute viewBox coords); keep `offsetDistance 0%→100%` ease-out over `FLOW_TTL_MS`.
Acceptance:
1. For every flow edge, sampled dot centers lie within 3px of the edge segment for the whole flight (harness geometry probe, `probe2.mjs` method).
2. Dots never leave the viewBox (no clipping mid-flight).
3. tests-js: assert dot JSX uses `cx:0, cy:0` and offsetPath endpoints equal the edge endpoints.
Verified-in-harness: yes (`distToEdgePx: 0` both edges, `evidence/18-proposed-fix-flow-on-edge.png`).

### PANE-3 · Every post produces a visible flow — including coordinator→unborn and user posts (fixes D3)
Change: replace the `CENTER` fallback in `pointFor` with deterministic staging:
- coordinator stays center; **unknown/unborn targets** get reserved slots on an outer dashed arc ("pending spawn" positions, stable hash of name), never coincident with the source;
- `user` (and any non-roster author) gets a fixed ingress slot (e.g. top-left outside the ring);
- remove the `start==end` skip for flows (keep it only for genuine self-edges, which render as a small loop arc instead);
- unborn targets drawn dashed/hollow with `not spawned yet` title; when the member later appears in roster, its node transitions from the staging slot to its ring position (reuse transition-ring machinery).
Acceptance:
1. This swarm's fixture (`board-81e283842ac8.json`): coordinator plan post yields ≥3 visible flow edges + dots (currently 0).
2. No flow is ever silently skipped except true self-mentions (which draw a loop).
3. Unborn nodes visually distinct from roster members (dash/hollow + tooltip), and distinct from `@all` broadcast rendering.
4. tests-js: `buildStageChildren`/`pointFor` unit tests — unborn target ≠ source point, user ingress stable, self-edge loop, no skip.

### PANE-4 · Live graph must animate the story (fixes D5, D15)
Change: in Live mode, when new posts arrive: (a) highlight the touched edges (accent stroke + dash-flow animation, same grammar as stage flow edges) for `FLOW_TTL_MS`; (b) run a packet dot along each touched graph edge (reuse PANE-2 mechanism); (c) fade non-recent edges toward low opacity so the aggregate stays readable (recency weighting, e.g. edges touched in last N posts full opacity, older 0.15–0.35). Stage: privilege recent edges the same way instead of drawing all-history chords at full strength.
Acceptance:
1. On a live fixture with a new post, `animatedEdgesInLiveMode > 0` and packet dots present on the graph (harness measurement, currently 0).
2. Live-mode animation respects reduced-motion (0 animated elements) and idle swarms (0).
3. Highlight decays after TTL; no permanent "live" class in Live mode when nothing new arrived.
4. tests-js: extend `pane_tabs.test.mjs` — live-mode flow highlight derived from new posts, TTL expiry, reduced-motion off switch.

### PANE-5 · Semantic event cues: wake / steer / stop / dispatch / land (fixes D8, pane side; needs BACKEND-1)
Change: consume `events` from `/board` (BACKEND-1). Map kinds to cues: `relay:wake` → wake ring + inbound packet from coordinator; `relay:steer` → steered ring + dashed packet; `relay:stop`/`dispatch:stopped_race` → stopped ring; `child:started`/`dispatch:ok` → spawn animation (node fades/scales in at its slot — pairs with PANE-3 unborn→born transition); `land:*` → land badge/flash on the member; `state:a->b` → existing transition rings but event-timed (not poll-diffed). Activity feed becomes event-driven text with timestamps (and gets real styles, see PANE-10).
Acceptance:
1. With fixture events injected, each kind produces its cue exactly once (dedupe by event id), in event order, even when multiple events land between polls.
2. State transitions faster than the poll interval are still shown (event-sourced, not diff-sourced).
3. Graceful degradation: when `events` is absent (old backend), pane falls back to current roster-diff behavior — no crash, no empty feed.
4. tests-js: event→cue mapping table test, dedupe, ordering, fallback.

### BACKEND-1 · Expose `events` in `/board` — **REQUIRED** (data exists; read seam missing)
`dashboard/plugin_api.py`: add `events` to the response via the existing read path — `SELECT id, member, kind, detail, created_at FROM events WHERE swarm_id=? ORDER BY id DESC LIMIT ?` (mirror `board.py:648–654`; default limit 100, optional `events_limit` query param capped 500). Additive key; nothing else changes. `hermes_swarm/board.py` needs **no change** (`events()` already exists) unless @api prefers reusing it through a read-only connection helper.
Required because: the pane cannot read the DB directly (SDK-only rule); without events the live interaction story is impossible (D8).
Acceptance:
1. `/board` returns `events` list with `id, member, kind, detail, created_at` for the chosen swarm, newest-first, bounded.
2. Read-only guarantee intact (`mode=ro`), no writes, no core imports; existing response keys byte-identical in shape.
3. python tests: events present/ordered/limited; empty-swarm and missing-DB cases; `since`-style incremental compatibility (events carry monotonic ids so the pane can cursor them).
4. Live-DB smoke check performed read-only against a scratch copy, never the live file.

---

## P1 — Cleanliness / declutter

### PANE-6 · Board post anatomy (fixes D7, D19)
Change: single-line header — bold `@author`, muted `→ @recipients` (chips, wrap-free with `+N` overflow), right-aligned `#seq · time`; body clamp to ~6 lines with bottom fade + click-to-expand (per-post state); highlight `@mention` tokens and `#N` refs inside bodies as chips; thin dividers instead of boxed cards; tab count badges (`Board N`, `Members N`).
Acceptance:
1. 17-post fixture: initial feed scrollHeight ≤ ~3× pane height (currently 23×); every long post expandable to full text; expanded state survives re-renders/polls.
2. Meta never wraps to >1 line at 320px (overflow chips collapse to `+N`).
3. Search/filter still operate on full text (not the clamped preview).
4. tests-js: clamp/expand behavior, mention-chip rendering, count badges, meta overflow.

### PANE-7 · Follow = real auto-scroll (fixes D4)
Change: when `follow` is on and new posts arrive, scroll the feed container to the newest post (scroll container ref; `scrollIntoView`/`scrollTop`), but only if the user is already near the bottom (don't yank a user who scrolled up); keep existing mark-read semantics and the New divider for follow-off.
Acceptance:
1. Harness: with Follow:on, after a new post `lastPostBelowFold == false` (currently true, scrollTop 0).
2. Follow:off preserves manual scroll position and shows the New divider.
3. User scrolled up + Follow:on → no forced jump until they return to bottom (standard chat behavior).
4. tests-js: follow effect scrolls the container ref; near-bottom guard logic unit-tested.

### PANE-8 · Graph declutter + grammar (fixes D6, D10, D11, D9)
Change:
- Node classes: roster members (filled, state-colored ring), coordinator (center, labeled **coordinator** everywhere — rename stage `core`→`coordinator`), unborn (dashed hollow, PANE-3), `user` (distinct ingress glyph), `@all` **not a node** (broadcast edges rendered dashed to all roster members, or a single dashed broadcast halo — choose one, document it); prose false-positive tokens (`file`, `mention`, …) excluded via BACKEND-2 classification when available, else heuristic: targets that never appear in any roster and are not announced in a coordinator dispatch post are dropped from the node set (keep the edge count honest).
- Curved edges (quadratic bézier with perpendicular offset) instead of straight chords; arrowheads for direction; width ∝ count (existing) with a minimum gap between parallel edges.
- Count labels: offset from midpoint along the curve normal + halo/background pill; collision-avoidance (nudge or hide-on-hover when overlapping); node labels get a background halo so edges don't strike through them.
- Status line counts **rendered** edges (self-edges drawn as loops or excluded consistently — pick one and make count match).
- Legend row (active/waiting/stopped/killed colors, edge width = mentions, dashed = broadcast/unborn) + `Hide inactive` and `Expand @all` toggles (reference grammar).
Acceptance:
1. af0094c820a3 fixture: node set = 8 members + coordinator (+user if authoring); no `all`/`file` nodes; unborn dashed in this-swarm fixture.
2. `countOverlaps == 0` in the harness measurement at 320px (currently 12); labels never struck through (halo).
3. Status edge count == rendered edge count (currently 36 vs 30).
4. Stage and graph both say `coordinator`; toggles work and persist per session; legend present.
5. tests-js: node classification, self-edge handling, count consistency, toggle behavior, curved-edge geometry sanity.

### PANE-9 · Members tab: briefs + tidy groups (fixes D12; needs BACKEND-3)
Change: show `brief` (clamped 2 lines, expandable) and `owns`/`done_when` as compact chips/tooltip per member; keep latest-post snippet but strip raw markdown to plain text; hide empty groups (no `RETIRED (0)`); coordinator row stays first. Click-to-open-conversation is **out of scope** unless the SDK exposes navigation (platform-only row 20).
Acceptance:
1. With BACKEND-3 fields present, every member row shows its brief; without them, rows render exactly as today (graceful).
2. No empty group headers; snippets plain-text, clamped.
3. tests-js: brief rendering + fallback, empty-group suppression.

### BACKEND-2 · Mention target classification — **OPTIONAL but recommended** (data exists; needs routing rules)
Add to `/board` a `reserved_names` list (from `routing.RESERVED_NAMES`) and/or per-mention `target_kind` (`member|unborn|broadcast|token`) computed at read time against the swarm roster + routing rules. This lets PANE-8 drop prose false-positives authoritatively instead of heuristically.
Required? **No** — PANE-8's heuristic covers the observed cases; but classification is the correct fix and cheap (one roster query already made). If @api has capacity, do it; otherwise PANE-8 ships with the heuristic and a TODO.
Acceptance (if implemented): kinds correct for `all`, roster members, announced-but-unborn workers, and prose tokens on all 8 live fixtures; python tests cover each kind; additive fields only.

### BACKEND-3 · Roster brief fields — **REQUIRED for PANE-9** (data exists; SELECT omits it)
`dashboard/plugin_api.py:136–140`: extend the roster SELECT with `brief, owns, avoid, done_when` (columns already in `members`). Additive fields only.
Required because: briefs are the "what is this agent supposed to do" story; the pane cannot read the DB.
Acceptance:
1. Roster rows carry the four fields (empty string when null); existing fields unchanged.
2. python tests: fields present, null-safe, read-only intact.

### PANE-10 · Activity feed styling + semantic text (fixes D16; consumes BACKEND-1)
Change: real CSS for `.hs-swarm-activity-item` and `.hs-transition-text-*` (color per transition kind, compact mono meta, timestamps); event-driven entries from PANE-5 (`@dispatch woke by @coordinator`, `@cards landed branch x`, …) instead of generic `(mention)` spam; cap visible items (~8) with the rest collapsed.
Acceptance: styled items (computed color ≠ inherited default), kind-correct colors, ≤8 visible, tests-js coverage.

---

## P2 — Replay & polish

### PANE-11 · Replay transport grammar (fixes D13)
Change: timeline scrubber (range input over window posts, drag = seek), speed selector (0.5×/1×/2×/4× applied to `REPLAY_STEP_MS`), pacing toggle (fixed-step vs real-time using `created_at` deltas, capped), metadata line `N posts over Xm Ys`; current-post preview clamped like PANE-6; keep ⏮ ◀ ▶/⏸ ▶| Live semantics and reduced-motion disabling.
Acceptance: scrubber seeks to any seq and graph matches cumulative edges at that seq; speed changes step interval; real-time pacing respects timestamps (cap gap ≤ 5s); metadata correct on fixtures; tests-js for seek/speed/pacing math.

### PANE-12 · Incremental polling (fixes D14) — **pane-only; API already exists**
Change: poll `/board?since=<lastSeq>&limit=200` after the first full fetch; merge new posts client-side (keep window cap 200, drop oldest); cursor events by id when BACKEND-1 lands; stagger simultaneous flows by ~150ms each; raise `FLOW_TTL_MS` or align it with the poll interval so there's no dead gap. Optionally use `ctx.socket` push if the host broadcasts board changes (investigate; polling fallback mandatory).
Acceptance: steady-state poll payload contains only new posts (harness `__restCalls` inspection); no post lost/duplicated across 10 poll cycles with live inserts; flows staggered; tests-js for merge/dedupe/window-trim logic.
Backend required? **No** — `since` already implemented (`plugin_api.py:117–123`).

### PANE-13 · Loading state + glyph fallback (fixes D17, D18)
Change: first-paint skeleton/"Loading swarm…" instead of "No swarm in this profile yet" until the first fetch resolves (keep the empty message for genuinely empty profiles); transport buttons get text `title` + ASCII fallback if the glyph font is missing (verify in real desktop font).
Acceptance: harness first-paint shows loading state with fixture pending; empty profile still shows the guidance message; tests-js coverage.

### BACKEND-4 · Pending delivery targets — **OPTIONAL** (data exists)
Expose `pending` as `[{target, kind, queued_at}]` alongside the existing count (additive) so the pane can badge "queued wake" on members. Not required for any P0/P1 item; skip if @api is tight.
Acceptance (if implemented): targets match `deliveries` rows read-only; count unchanged; python tests.

---

## Verification & install plan (Wave 3)

1. @verifier runs: all three tests-js suites + full python suite (baseline 191 + new), then the eval harness (`/opt/data/cache/scratch/eval/shots.mjs`, `probe2.mjs`) against the **fixed** plugin with the same real fixtures; acceptance = every numeric criterion above (stage height ≥200px on Board, dot distToEdge <3px, unborn flows >0, follow scrolls, live animated edges >0, countOverlaps 0, edge-count consistency, feed scrollHeight ≤3× pane).
2. Vision pass on fresh screenshots vs `reference-antigravity-*.png` for the cleanliness criteria.
3. Reduced-motion + idle regressions re-checked (must stay 0 animations).
4. Install by copying repo → `/opt/data/plugins/hermes-swarm` and `/opt/data/desktop-plugins/hermes-swarm` **after `/swarm stop` retires this swarm**; verify pane loads in the real desktop app (Electron) — the one layer this harness could not exercise (no Electron/react-dom available here); keep the previous install as rollback.
5. Never write the live `swarm.db`; no gateway restart, no config edits, no git commit/push (per task rules).

## Effort guidance
- PANE-1/2 are one-line-class fixes, already harness-verified — land first.
- P0 remainder (PANE-3/4/5 + BACKEND-1) is the bulk of the interaction story.
- BACKEND-1/3 are small additive SELECT/response changes (~30 lines + tests each); BACKEND-2/4 optional.
- P1 is mostly rendering polish with clear acceptance numbers; P2 last.
