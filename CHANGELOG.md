# Changelog

Notable changes to hermes-swarm. Versions match `plugin.yaml`. The 0.4.0
entry summarizes the pane/backend upgrade audited in
[docs/eval-2026-12-29/](docs/eval-2026-12-29/) — `REPORT.md` (defects D1–D19),
`SPEC.md` (PANE-1..13 + BACKEND-1..4) and `VERIFY.md` (independent
verification, final **PASS**).

## 0.5.1 — 2026-12-30

PR review follow-up (#178916): truthful land abort/cleanup reporting and a
co-installation note. No new tools, hooks, config keys or schema changes.

- **F1 — conflict-abort truthfulness.** `worktree.land_commands` checks the
  `git merge --abort` exit status: `LAND_OK` / `LAND_CONFLICT` (exit 1) /
  `LAND_ABORT_FAILED` (exit 3). A merge conflict is reported as aborted only
  when the abort is verified to succeed. When abort recovery fails, `land`
  returns outcome `error` stage `abort_failed` and records event
  `land:abort_failed`; it never claims `conflict_aborted`, preserves the
  worktree, binding and worker edits, and returns retryable info (`MERGE_HEAD`
  may remain — re-run `git merge --abort` before retry).
- **F2 — retryable cleanup.** A post-merge cleanup failure returns outcome
  `landed_cleanup_failed` (event `land:cleanup_failed`) and retains the
  worktree binding instead of claiming `landed`; the retry is idempotent (the
  binding is cleared only when all removals succeed or are already achieved).
  `kill`/`stop` keep the member retryable and report accurate reason text.
- **Co-install note.** The catalog plugin `swarm-board` (bwotec/hermes-swarm,
  catalog key `swarm-board`) declares the same `swarm_admin`, `swarm_post` and
  `swarm_read` tool names, and Hermes core `tools/registry.py` cannot retain two
  independent handlers for the same tool name in one scope — do NOT enable both
  `hermes-swarm` and `swarm-board` in the same profile (the second plugin's
  same-named handlers are dropped). Disclosed in `plugin.yaml` and the catalog
  template `known_issues`.
- **Seam issue.** The cross-profile worker seam (B2) is now referenced as
  NousResearch/hermes-agent issue **#178579** (replaces the earlier unfiled
  wording in `plugin.yaml`, the catalog template, `README.md` and
  `docs/seam-issues.md`).
- **Docs.** `README.md`, `docs/seam-issues.md`, `plugin.yaml` and the catalog
  template now state the verified-abort and retryable-cleanup land semantics
  precisely.

## 0.5.0 — 2026-12-29

Headless swarm creation surface: `swarm_admin action=create` starts an ACTIVE
swarm bound to the calling session/conversation — the tool-call equivalent of
`/swarm <task>`. Args: `task` (required), `context` (optional background posted
to the board and included in the coordinator turn), `card` and `board` (optional
kanban bind with the same best-effort bind comment as `/swarm --card`). Returns
`{outcome: "created", swarm_id, status, swarm, coordinator_turn_queued, ...}`.
Refuses an empty task, an already-active swarm in the same conversation, and
delegated children. The shared start path lives in `tools.start_swarm` and is
also used by `commands._start`, so `/swarm <task>` and the tool cannot diverge.
Existing actions (status/kill/stop/land/model/sync) are unchanged.
Tests: new `tests/test_swarm_admin_create.py` (19 tests: create happy path,
refusal paths, tool schema, existing-action regression); full suite **247
Python tests green**. This release also includes the wave-2 pane usability work
below.

### wave-2 pane usability (Antigravity UX audit)

Applied the verified wave-1 findings (`docs/ux/pane-ux-audit.md`,
`docs/ux/antigravity-study.md`, `docs/ux/feasibility.md`) to the opt-in Desktop
pane only (`desktop/plugin.js`). Read-only backend, public SDK imports
(`@hermes/plugin-sdk`, `react`, `react/jsx-runtime`), no JSX on disk, no DOM
patching, no eval; reduced-motion gate and timer/observer teardown preserved.

- **UXD-1 (Critical) — durable activity strip.** The activity text is seeded
  from `/board` `events` on first paint (non-empty at load) and accumulated
  client-side by monotonic event id (60-row buffer), newest-first, independent
  of the animation TTL. Only motion cues (rings/packets) still expire; the
  8-row cap keeps a `+N more` expander in a scrollable strip. One row per
  event id, so wake/steer/stop/dispatch (which emit ring+packet cues) print
  once. Common machine kinds (`child:stopped`, `relay:action_issued`,
  `hop_cap_escalated`, `monitor:nudge`, `seam:*`, `guard:*`, `swarm:*`) get
  plain-language phrases.
- **UXD-5 / P3 — swarm switcher.** Header picker over the `swarms[]` already
  returned by `/board` (short id · status — task), plus a status chip and a
  one-line task label; polls send `?swarm=<id>`, switching resets per-swarm
  cursors/filters and refetches. Defaults to the newest RUNNING swarm when
  one exists, else the newest swarm.
- **UXD-7 / P10+P12+P6 — clickable cross-links.** Member rows (and the
  coordinator row) are keyboard-reachable buttons that call
  `host.openSession(row.child_session_id || swarm.session_id, { intent: 'tab' })`
  with a graceful fallback while `/board` does not yet expose per-member ids.
  `@name` and `#seq` chips (post body, author, recipients), graph nodes and
  stage nodes filter the Board: a member filter or `#seq` post filter with a
  clearable chip row; empty-filter copy distinguishes no-post vs no-match.
- **UXD-9 — Members correctness.** `avoid` (`must not touch`) is rendered as a
  chip with a full-text tooltip; every row carries a text state label
  (`working` / `standing by` / `stopped` / `killed` / `blocked`), never colour
  alone; the coordinator row's state follows `swarm.status` instead of a
  hard-coded `active`; member head wraps at 320px.
- **UXD-3 / UXD-4 — replay for stopped swarms + cursor seed.** Play/auto-play
  is gated only by `prefers-reduced-motion` (a stopped/completed swarm is
  replayable; the animator's idle rule still renders zero live motion). Step
  back/forward from Live seeds the cursor at the latest post index (`total − 1`
  / `total`), not 0. `tests-js/pane_replay.test.mjs` updated accordingly.
- **P4 (optional) — Worked for · N steps.** Collapsible per-member event trail
  on Members rows (`eventsForMember`), oldest-first with clock times.
- **Tests.** New `tests-js/pane_ux.test.mjs` (14 tests) covers the durable
  activity, switcher/default selection, `host.openSession` cross-links, filter
  chips / graph nodes, Members metadata + coordinator state, and the P4 trail.

## 0.4.0 — 2026-12-29

Live agent-interaction animation upgrade for the optional Desktop pane, plus
an additive read-only backend. Core swarm behaviour, commands, settings and
the board schema are unchanged. Verified: **102 JS tests + 225 Python tests
green**; independent Playwright-harness re-measurement at 320×900 against real
read-only fixtures with a vision pass vs the official Antigravity references
(`docs/eval-2026-12-29/VERIFY.md`).

### Pane — live interaction (P0)

- **PANE-1** Stage never collapses: `flex: none` on stage/header/status/tab
  rows so only the feed scrolls (stage ≥200px on every tab at 320×900;
  measured 247px). Fixes D1.
- **PANE-2** Flow packets ride their edges: dot `cx/cy = 0` with offset-path
  carrying absolute viewBox coordinates; every sampled dot within 3px of its
  edge for the whole flight (measured 0px). Fixes D2.
- **PANE-3** Every post produces a visible flow, including coordinator→unborn
  dispatches and user posts: deterministic staging slots on a dashed outer arc
  for unborn targets (`not spawned yet`, transition to ring position on
  spawn), fixed `user` ingress slot, self-mentions drawn as loops instead of
  skipped. Fixes D3.
- **PANE-4** Live graph animates the story: new posts highlight touched edges
  and run packet dots; highlights are **time-TTL gated** (`FLOW_TTL_MS`) and
  decay to zero on a quiet board; reduced-motion and idle swarms render zero
  animations. Fixes D5, D15.
- **PANE-5** Semantic event cues from `/board` `events`: wake / steer / stop /
  dispatch / land / state transitions mapped to rings, packets and badges,
  deduped by event id, in event order (fast same-second transitions captured);
  graceful roster-diff fallback when `events` is absent. Fixes D8 (pane side).

### Pane — cleanliness / declutter (P1)

- **PANE-6** Board post anatomy: single-line meta (bold `@author`, recipient
  chips with `+N` overflow, right-aligned `#seq · time`), ~6-line body clamp
  with click-to-expand surviving polls, mention/`#N` chips, tab count badges;
  search/filter operate on full text (feed height ≤~3× pane; measured 2.75×).
  Fixes D7, D19.
- **PANE-7** Follow = real auto-scroll to the newest post, with a near-bottom
  guard so a user who scrolled up is never yanked back; Follow:off keeps
  manual position + the "New" divider. Fixes D4.
- **PANE-8** Graph declutter + grammar: no `all`/prose phantom nodes (`@all`
  is a dashed broadcast halo), coordinator labelled `coordinator` everywhere,
  dashed-hollow unborn nodes, distinct `user` ingress glyph, curved directed
  edges with arrowheads, halo'd count labels with collision avoidance
  (measured 0 overlaps), legend, Hide inactive / Expand @all toggles, status
  edge count == rendered count. Fixes D6, D9, D10, D11.
- **PANE-9** Members tab shows each member's brief (clamped, expandable) plus
  `owns`/`avoid`/`done_when` metadata; plain-text snippets; empty groups
  hidden; graceful when brief fields are absent. Fixes D12.
- **PANE-10** Activity feed: real per-kind styling and timestamps,
  event-driven semantic text (wake/steer/land/spawned/state) instead of
  generic mention spam, ≤8 visible items with the rest collapsed. Fixes D16.

### Pane — replay & polish (P2)

- **PANE-11** Replay transport: timeline scrubber (drag = seek), speed
  selector (0.5×/1×/2×/4×), pacing toggle (fixed-step vs real-time from
  `created_at` deltas, gap capped at 5s), `N posts over Xm Ys` metadata line;
  step/play/Live semantics and reduced-motion gating kept. Fixes D13.
- **PANE-12** Incremental polling: `/board?since=<lastSeq>` after the first
  full fetch; client-side merge with dedupe and 200-post window trim; events
  cursored by monotonic id; simultaneous flows staggered. Fixes D14.
- **PANE-13** First-paint "Loading swarm…" skeleton (empty-profile guidance
  kept for genuinely empty profiles); transport glyph ASCII fallback.
  Fixes D17, D18.
- **PANE-14** Responsive stage + graph: ResizeObserver-driven viewBox AND
  layout re-computation (rAF-throttled, re-layout not zoom), floors 200×200,
  caps `STAGE_MAX_H=320` / `GRAPH_MAX_H=360`; pixel-verified at
  320/480/700/1000px including live resize without reload (24-test
  `pane_resize` suite).

### Backend — additive, strictly read-only (`mode=ro`)

- **BACKEND-1** `/board` exposes `events` (`id, member, kind, detail,
  created_at`), newest-first and bounded (`events_limit`, clamped 1..500);
  monotonic ids let the pane cursor events independently of `since`; `[]` on
  empty/missing DB.
- **BACKEND-2** Authoritative mention classification: `mention_targets`
  (`member | unborn | broadcast | token`) computed against roster + routing
  rules, plus `reserved_names` — drops prose false-positives without
  heuristics.
- **BACKEND-3** Roster rows carry `brief`, `owns`, `avoid`, `done_when`
  (null-safe `''`); existing roster fields unchanged.
- **BACKEND-4** `pending` delivery targets as `[{target, kind, queued_at}]`
  alongside the unchanged pending count.

All backend changes are additive response fields only — existing `/board`
keys/shapes byte-identical, no writes, no Hermes core imports; live DB
verified untouched (sha256 unchanged across verification runs).

### Fix round (V1/V2, found by independent verification, re-verified PASS)

- **V1 (PANE-4.3)** Live-graph highlight now decays on a **time TTL**
  (`recencyLive = (now − recencyAt) < FLOW_TTL_MS`) instead of post-count
  recency, which never expired on a static board (26 live edges → 0 after
  TTL). `RECENT_POST_WINDOW` still selects which edges are the recent story;
  a 300ms graph clock drives decay and is torn down on tab change / stop /
  unmount / reduced motion.
- **V2 (PANE-5)** Dispatch-detail parsing now mirrors the backend's real
  format (`mode=X names=a,b`): shared `dispatchTargetNames` splits on
  `names=`, falls back to `event.member` for the single-member format, keeps
  bare comma lists as legacy, and never emits `mode=` phantom targets.

### Tests

- JS (102 green): `desktop_plugin` 1, `animations` 11, `pane_tabs` 15 (+1
  live-flow TTL expiry), `pane_v040` 29 (+2 real-format dispatch parsing),
  `pane_replay` 22 (replay transport speed/pacing/replayMeta), `pane_resize`
  24 (responsive sizing).
- Python (225 green): 191 baseline + 34 new dashboard-backend tests
  (`tests/test_dashboard_backend.py`) covering events ordering/limits/cursor,
  mention classification on all 8 live fixtures, roster brief fields, pending
  targets, read-only and additive-shape guarantees.
- Known non-gating gap at release: PANE-11 speed/pacing/replayMeta verified
  empirically in the harness but without dedicated unit tests — closed
  post-release by the `pane_replay` suite (22 tests).

### Install note

The desktop plugin loads uncompiled — upgrading the pane is a **direct file
copy** of `desktop/plugin.js` (no build step), gated on swarm retirement so a
mid-swarm hot-reload cannot orphan members.

## 0.3.0

Optional Desktop pane upgraded to Antigravity-style **Board / Members /
Graph** tabs: post search / member-filter / follow / unread-divider,
coordinator-first member grouping with search, and a weighted mention graph
with step/play/Live replay — keeping the animated swarm stage and all core
swarm behaviour unchanged.

## 0.2.0

Optional kanban card bridge (`/swarm --card`, `swarm_admin sync`, best-effort
bind/stop comments via the public `kanban_comment` tool) and a fix for the
recovery↔handoff race that could orphan workers on a same-process hot-reload.
Profile-pinned workers (B2) cut per advisor ruling (cross-profile seam gap).
