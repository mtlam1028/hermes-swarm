# hermes-swarm Desktop pane — heuristic usability audit

**Author:** `@pane-audit` · swarm `07d7b3500b93` · 2026-12-29 (wave 1, read-only)
**Scope:** the opt-in Desktop pane only — `desktop/plugin.js` (v0.4.0, 2414 lines) and the read-only read path `dashboard/plugin_api.py` (395 lines). No source, backend, test or live-install edits; no git commit.
**This file:** `docs/ux/pane-ux-audit.md` (only file written by this worker).

---

## 0. What the user is actually running

| | repo HEAD | live install |
|---|---|---|
| commit | `38cf826` "v0.4.0 … PANE-14 responsive stage/graph re-layout" | `18e8a98` "v0.4.0 live agent-interaction animation upgrade" |
| file | `desktop/plugin.js`, 2414 lines, sha256 `cab988a9…` | `/opt/data/desktop-plugins/hermes-swarm/plugin.js` (= `/opt/data/plugins/hermes-swarm/desktop/plugin.js`), 2224 lines, sha256 `d21de8d2…` |

The live pane is **not** the newest source: it is byte-identical to `git 18e8a98` — the v0.4.0 upgrade **without** PANE-14 (responsive re-layout). The user's "still not user friendly enough" complaint is against that build. Every finding below was checked against **both**; **line numbers are HEAD**. In the live build the pure helpers (lines 1–466) are identical and component-region lines are 171 lower: `TabBar` 1735, `PostBody` 1755, `BoardTab` 1769, `MemberRowView` 1826, `MembersTab` 1847, `GraphSVG` 1874, `GraphTab` 1924, `SwarmPane` 1983. PANE-14 changed geometry only, so no finding is created or fixed by the delta.

---

## 1. Method and evidence

- **Full read** of `desktop/plugin.js` (animation core 42–664 · layout 665–901 · event→cue 942–1059 · UI helpers 1061–1385 · graph model 1387–1532 · stage builder 1554–1720 · CSS 1722–1879 · components 1881–2414) and of `dashboard/plugin_api.py`.
- **Context read:** `docs/eval-2026-12-29/{REPORT,SPEC,VERIFY}.md`, `CHANGELOG.md` (0.4.0), `docs/seam-issues.md`, `docs/ux/antigravity-study.md`, `docs/ux/feasibility.md`.
- **Node probes on the committed bytes** (same stub-SDK loader as `tests-js/`), run against real fixtures exported **read-only** from the live board through the plugin's own `_board_impl` (`swarm.db?mode=ro`, never written):

  | fixture | swarm status | members | posts | events |
  |---|---|---|---|---|
  | `07d7b3500b93` (this swarm) | running | 4 active | 4 | 22 |
  | `af0094c820a3` | running | 8 waiting | 33 | 179 |
  | `342b14e7dfc6` | running | 4 stopped | 3 | 18 |
  | `20b552a9b496` | stopped (5 pending deliveries) | 3 stopped | 16 | 55 |

  The profile holds **10 swarms, 3 running**. Probe scripts: `/opt/data/cache/scratch/uxprobe1.mjs`, `uxprobe2.mjs`, `uxprobe6.mjs` (outside the repo, read-only).
- **Antigravity baseline:** official docs fetched 2026-12-29 — https://antigravity.google/docs/swarm/ (Swarm pane: header title + **Live**; Board / Members / Graph grammar; replay controls), https://antigravity.google/docs/side-panel/, https://antigravity.google/docs/ide/agent-side-panel/.
- **Limitation, stated up front:** no Chromium/Playwright exists in this worker's container, so this audit adds **no new pixel measurements**. Claims that depend on layout are marked **[CSS-derived]** and must be confirmed in the Playwright harness before becoming acceptance gates. Everything else is read from code or produced by the probes above.

---

## 2. Verdict

The v0.4.0 pane is a **read-only viewer that reports the present as an animation instead of as data**. Three root causes explain most of the user's "not user friendly" reaction:

1. **State is transient.** The only textual history ("activity") is built from animation cues that expire in 1.4–2.4 s and is *empty on first paint* (179 events → 0 lines). Blocked / stalled / failed conditions exist only as those flashes.
2. **Nothing is a destination.** Member rows, stage nodes, graph nodes and `#seq` references are all inert; the pane cannot switch swarms and cannot open anything. The only way to inspect a member is to retype its exact name into a free-text filter.
3. **The chrome speaks machine.** Header `Swarm 07d7b3500b93 [running]`, footer `17 posts in window · 5 queued deliveries`, activity lines like `seam:delegate_nested_unavailable @cards: delegate_task must be handled by the agent loop`, UTC clock with seconds.

What works well and must not regress: stage geometry and flow packets, reduced-motion handling, post anatomy (clamped body, chips, `#seq · time`), Follow auto-scroll, graph declutter (no phantom nodes, curved edges, collision-free labels, legend, toggles), loading skeleton, and the strictly read-only backend.

**23 findings:** 1 Critical · 8 High · 9 Medium · 5 Low.

| # | Sev | Finding | Principal heuristic |
|---|---|---|---|
| UXD-1 | **Critical** | Activity strip is empty on load and each entry dies in 1.4–2.4 s; history is discarded | #1 Visibility of system status |
| UXD-2 | High | A failed poll / stale board is invisible; no last-updated, no retry | #1, #9 |
| UXD-3 | High | Replay playback is disabled for every non-running swarm, with no reason shown | #1, #4 |
| UXD-4 | High | Step buttons in Live mode start from `cursor 0` → empty graph | #4, #5 |
| UXD-5 | High | Pane hard-pins the newest swarm; 10 swarms / 3 running are unreachable; header is a hex id | #6, #7 |
| UXD-6 | High | Activity is 79 % raw machine strings; every wake/steer/stop/dispatch prints twice | #2, #8 |
| UXD-7 | High | Click dead-ends: members, nodes, edges, `#seq` refs carry no link or action | #7, #6 |
| UXD-8 | High | Blocked / stalled / failed / "running with no workers" look healthy | #1, #9 |
| UXD-9 | High | Members: state is colour-only, `avoid` never shown, coordinator hard-coded `active` | #1, #2 (WCAG 1.4.1) |
| UXD-10 | Medium | 320 px: Members row and Board control row cannot wrap | #8, #4 |
| UXD-11 | Medium | All times are UTC `HH:MM:SS`, no zone, no relative time | #2 |
| UXD-12 | Medium | Copy is internal jargon (`[running]`, `live`/`idle`, `in window`, `deliveries`) | #2, #8 |
| UXD-13 | Medium | Empty / filtered-empty / unavailable all look alike; raw error, no retry | #9, #1 |
| UXD-14 | Medium | Keyboard & screen-reader path: clickable div, tablist keys, glyph-only buttons, placeholder-only labels | #4, #6 |
| UXD-15 | Medium | Stage is inert, un-collapsible, has no legend, 7–9 px labels, tooltip jargon | #6, #8, #10 |
| UXD-16 | Medium | Board member filter needs an exact name you must remember | #6, #5 |
| UXD-17 | Medium | Activity strip height jumps, moving the TabBar under the pointer | #4 |
| UXD-18 | Medium | Follow shows no "new posts" cue when the reader scrolled up | #1, #2 |
| UXD-19 | Low | Three nested scroll containers | #4, #8 |
| UXD-20 | Low | Graph chrome (6 rows) stacked above the graph; two status classes have no CSS | #8 |
| UXD-21 | Low | Tab badges: no CSS (`Board17`), three different units | #4, #2 |
| UXD-22 | Low | Killed and stopped merged in Members; tombstone marker only on the stage | #1 |
| UXD-23 | Low | No help / glossary; every explanation is a hover-only `title` | #10 |

---

## 3. Findings (severity-ranked)

### UXD-1 · Critical · The activity strip is empty on load and every entry dies in 1.4–2.4 s

**Problem.** The strip between the stage and the tabs is the pane's only running textual account of what agents did. On first paint it always shows the placeholder (`listening for posts and mentions…` / `animation idle`), whatever the history, because event cues are produced only for events with `id > eventCursor`, and the baseline render seeds `eventCursor` to the *newest* event. Each cue then lives only as long as its animation TTL (1,400 ms for ring cues, 2,400 ms for packet/note cues) and is pruned by the animator tick. There is no scrollback, no pause, no count — an entry is gone before most of one line has been read.

**Evidence.** `deriveAnimationState` L616–664 (baseline gate L637–654; cursor jumps to max id L655–662); `createSwarmAnimator.tick` L395–432 (TTL prune of `flows`/`transitions`/`eventCues`); `buildActivityFeed` L1034–1059; pane render L2326–2327 and L2388–2391; CSS `.hs-swarm-activity { max-height: 96px }` L1855.
**Probe (uxprobe1):** the four fixtures (22 / 179 / 18 / 55 events) all give `buildActivityFeed(...).length === 0` on first paint **and** after the next poll. **Probe (uxprobe2)** with one injected `relay:wake` on `af0094c820a3`: 2 items at +1 s, 1 item at +2.5 s, 0 at +3.6 s.

**Principle.** #1 Visibility of system status.

**Fix (SDK-legal).** Treat activity as persistent pane state, not as animation state. On every `/board` poll, append `board.events` rows with `id > cursor` into an append-only ring buffer (~50 rows) rendered newest-first; keep the TTL/prune logic only for the stage/graph animation. `events` is already in the response with monotonic ids (backend changed in v0.4.0), so this is pure `desktop/plugin.js`. (Same direction as `antigravity-study.md` P4.)

---

### UXD-2 · High · A failed poll or stale board is invisible

**Problem.** After the first successful fetch, `error` is set on a failed poll but never rendered (`if (error && !data)`), so the pane keeps showing the last good board with no banner, no "last updated", no retry, no indication that polling stopped. A swarm that stops while the API is unreachable still reads `[running]`. Nothing anywhere renders fetch time, `swarm.created_at` or `updated_at`, so "is this current?" is unanswerable.

**Evidence.** L2244–2248 (`catch` → `setError`), L2309–2311 (error screen only when `!data`), L2242 (cleared on success); header L2379–2382 shows id + status + task only.

**Principle.** #1 Visibility of system status; #9 Help users recognise, diagnose, and recover from errors.

**Fix.** Track `lastOkAt` on each success; when `error && data`, render a compact banner above the stage — *"Can't reach the board — showing data from 10:58:36 · Retry"* — with a Retry button that re-runs `load()`; show `updated 2s ago` in the substatus line. Pane-local state only.

---

### UXD-3 · High · Replay playback is disabled for every non-running swarm

**Problem.** Play/Pause is disabled unless `swarm.status === 'running'`, and the auto-step effect refuses to schedule in the same case. Replaying a *completed* swarm is the main reason to open Graph (7 of the 10 swarms in this profile are stopped), yet Play is dead there while ◀ ▶ ⏭ still work — so the transport is internally inconsistent and the disabled control explains nothing. On a stopped swarm the button carries `title="Play (>)"` while disabled: a click does nothing and no reason appears.

**Evidence.** L2150 (`disabled: props.reducedMotion || !props.swarmActive`), L2281–2296 (guard `if (reducedMotion || !swarmActive) return`), `swarmActive` L2206. The behaviour is deliberately locked by `tests-js/pane_replay.test.mjs:645` ("reduced motion and stopped swarm disable auto-play"). Note the README's replay paragraph (README:192) says auto-play is *"gated by `prefers-reduced-motion`"* and does not mention the swarm-status gate — the code goes further than the documented contract.

**Principle.** #1; #4 Consistency and standards; #5 Error prevention (a dead control must say why).

**Fix.** Gate auto-play on `tab === 'graph' && !reducedMotion` only; the "no live animation when idle" rule (animator) is independent and can stay. If the stopped-swarm gate is kept for cost/timer reasons, show the reason next to the control ("Replay unavailable — swarm stopped") and offer an explicit "Play anyway". This is a behaviour change: `pane_replay.test.mjs:645` (and the guard matrix at :442) must be updated in the same change; flag it in the wave-2 spec.

---

### UXD-4 · High · Step buttons in Live mode start from cursor 0 and empty the graph

**Problem.** Replay state starts `{mode:'live', cursor:0}`. In Live the *view* uses `total` as its cursor, but the ◀ / ▶▶ buttons act on `props.replay.cursor` — still 0. So pressing "Step back" while watching Live switches to replay at `clamp(0 − 1) = 0`: a graph with nodes and **no edges** and a status line reading `Replay · post 0/33 · 0 edges`. "Step forward" shows only post 1. The behaviour silently depends on whether the user has already dragged the scrubber (only the scrubber writes `cursor` while in Live).

**Evidence.** State init L2183; handlers L2148–2152; live cursor in the view `const cursor = mode === 'replay' ? clampReplayCursor(state.cursor, total) : total` L1352; scrubber value L2157.

**Principle.** #4 Consistency and standards; #5 Error prevention.

**Fix.** Seed from the visible cursor: `const from = r.mode === 'live' ? total : r.cursor; cursor: stepReplayCursor(from, delta, total)`. Add a `tests-js` case: live → step back → `cursor === total − 1`. (Alternative: disable step-back in Live and label forward as "Step from start".)

---

### UXD-5 · High · One swarm only, identified by a hex id; the other 9 are unreachable

**Problem.** `/board` returns `swarms` (up to 20, each with `task`, `status`, `created_at`) and accepts `?swarm=<id>`. The pane ignores `swarms` and never sends `swarm=`, so it always renders `swarms[0]`. This profile has **10 swarms, 3 running**: two other live swarms cannot be reached from the pane and nothing says the pane is showing only the newest. The header's identity is `Swarm 07d7b3500b93 [running]` — a debug line; the human title (the whole task sentence) is unbounded below it (2–4 lines at 320 px, permanently).

**Evidence.** Path built L2225–2227 (no `swarm=`); header L2379–2382; `data.swarms` never referenced (grep of the whole file); backend accepts `swarm` at `plugin_api.py:299, 388`; DB: 10 swarms / 3 running.

**Principle.** #6 Recognition rather than recall; #7 Flexibility and efficiency of use; #1.

**Fix.** Header row 1 becomes a `<select>` over `data.swarms` (`07d7b350 · running — <task>`, muted when stopped) plus a small "3 running" counter; on change refetch with `?swarm=<id>` and reset seq/event cursors (the merge already resets when `swarm.id` changes, L2229). Clamp the task to one line with the full text in a `title`. Client-only (`feasibility.md` row 3 confirms no new endpoint is needed).

---

### UXD-6 · High · Activity is mostly raw machine output, and every event is printed twice

**Problem.** `eventToCues` maps about a dozen kind patterns; everything else falls through to a `note` cue and `eventActivityText` prints `${kind} ${member}: ${detail}` verbatim. In the busiest live swarm **141 of 179 events (79 %)** are these notes; they read as logs and leak identifiers. Separately, wake / steer / stop / dispatch emit **two** cues (ring + packet) and both become activity rows, so each such event appears twice — in an 8-row cap.

**Evidence.** Mapping L970–1009 (default `note()` L1007); text L1011–1032 (fallback L1031); one row per cue L1034–1059; `ACTIVITY_CAP = 8` L457 used at L2327.
**Probe output (real events):** `seam:delegate_nested_unavailable @cards: delegate_task must be handled by the agent loop`; `child:stopped @verify-b: status=completed post=110 duration_ms=1252990`; `guard:steer_on_waiting @cards: steer not legal in state waiting`; `relay:action_issued @cards: continue post #111`; `hop_cap_escalated @verify-b: post #102`; `swarm:started: agent:main:local:dm:loca`. Injected wake → `["wake @verify-a", "wake @verify-a"]`.

**Principle.** #2 Match between the system and the real world (speak the user's language); #8 Aesthetic and minimalist design.

**Fix.** (a) Dedupe by `eventId` when building feed rows (one row per event; prefer the ring cue). (b) Add human phrases for the kinds `hermes_swarm` actually emits: `relay:action_issued` → "asked @x to continue", `child:stopped` → "@x finished · <status> · 20m", `hop_cap_escalated` → "@x hit the hop cap — coordinator notified", `monitor:nudge` → "no activity for 10m — @monitor nudged the coordinator", `seam:delegate_nested_unavailable` → "handoff to @x was refused (host cannot dispatch nested delegate_task)", `swarm:started/stopped` → "swarm started/stopped". (c) Put `detail` behind an expandable row or tooltip. Anything still unmapped collapses to one "N system events" row instead of printing prose-raw.

---

### UXD-7 · High · Click dead-ends: nothing in the pane goes anywhere

**Problem.** Antigravity's Members row opens the member's conversation and its board is inspectable. (The README discloses that member-conversation navigation is omitted — the gap is that **no in-pane substitute** was provided.) Ours has **no clickable data object at all** — only controls (tabs, transport, toggles, expand buttons) and post rows, which silently mark read: `MemberRowView` has no handlers; stage nodes/edges carry only native `<title>`; graph nodes carry only `<title>`; the Members "latest post `#42` snippet" is plain text; the replay preview header is plain text. To see what a member did you must memorise its name and type it into Board's exact-match `Member…` box (UXD-16). Even the visible `#42` references in bodies are chips, not links.

**Evidence.** `MemberRowView` L1997–2016 (no onClick/role/button), latest-post line L2014; stage nodes L1668–1708 (no handlers); `GraphSVG` L2070–2082 (no handlers); post rows *are* clickable — for mark-read only — L1964–1967.

**Principle.** #7 Flexibility and efficiency of use; #6 Recognition rather than recall; #2.

**Fix (works today, no host API).** Make member rows, stage nodes, graph nodes and `#seq` refs buttons that (1) switch to the Board tab, (2) set the member filter (or a `#seq` search), and (3) show a dismissible "Showing posts from/to @x — clear" chip. Make the Members latest-post line jump to that post. In a later wave, `host.openSession(swarm.session_id)` opens the coordinator conversation; member conversations need `child_session_id`, which `/board` does not expose yet (`feasibility.md` rows 1–2).

---

### UXD-8 · High · Blocked, stalled, failed and "running with nobody working" look healthy

**Problem.** The backend models no blocked/stalled state (`swarm.status` is only `running | stopped`), and the pane invents none. Failure and escalation live only in events — `hop_cap_escalated` (15 in `af0094c820a3`), `seam:delegate_nested_unavailable` (54), `guard:*`, `recovery:orphaned_active`, `monitor:nudge` — which are 1.4–2.4 s note flashes that vanish at load (UXD-1/6). `342b14e7dfc6` is `status=running` with **0 active, 0 waiting, 4 stopped**: the pane renders "0 active · 0 waiting · running" and a normal header. Pending deliveries are an amber dot with a `title` plus a footer count; the new `pending[]` list (`target`, `kind`, `queued_at`) is reduced to a per-target count, so "3 stop requests queued 40 min ago on a stopped swarm" is unreadable.

**Evidence.** Substatus L2329–2330, L2384; footer L2395; pending dot L1684–1686 (title text only); aggregation L2318–2323 (ignores `kind`/`queued_at`); backend `monitor.py:61–94` (stall nudge → post + `monitor:nudge` event, default `stall_minutes = 10`); fixture data above.

**Principle.** #1 Visibility of system status; #9 Help users recognise, diagnose, and recover from errors.

**Fix.** Add a read-only "needs attention" chip row under the header, computed in the pane from what `/board` already returns: (1a) newest event since the last coordinator post is `hop_cap_escalated` / `seam:*` / `guard:*` / `monitor:nudge`; (1b) `pending_deliveries > 0` while `status !== 'running'`; (2) `status === 'running'` with 0 active and 0 waiting → "No workers running"; (3) last post older than `stall_minutes` → "Quiet for 14m" (word the label as a heuristic — the state is not modelled). Each chip expands to the underlying events / deliveries with kind and age.

---

### UXD-9 · High · Members: state is colour-only, `avoid` is never shown, the coordinator is always "active"

**Problem.** (a) `MemberRowView` renders state only as a coloured dot; the word never appears and the colour legend lives on the Graph tab. (b) `avoid` ("what it must not touch" — a core protocol rule) is fetched by `memberRow` and **never rendered**; only `brief`, `owns`, `done_when` are. (c) The coordinator row is hard-coded `state: 'active'`, so on stopped swarms (`20b552a9b496`, `342b14e7dfc6`) the coordinator shows a blue "active" dot while every worker is gray.

**Evidence.** L1997–2016 (head L2002–2009, dot L2003; no state text), `avoid` at L1238, brief at L2010–2013, coordinator row L1254–1266 (`state: 'active'` L1257), CSS dots L1826–1830. README:170–176 claims rows *"show each member's brief … plus `owns` / `avoid` / `done_when` metadata"* — `avoid` is never rendered, so the doc and the code disagree (the doc is right about what should be there).

**Principle.** #1; #2; WCAG 1.4.1 Use of Color.

**Fix.** Append the state word ("@cards · working", "· standing by", "· stopped", "· killed"); derive the coordinator row's state from `swarm.status` (or render "coordinator" with no dot); add an `avoid` chip ("must not touch: …", tooltip with full text) beside `owns` / `done`.

---

### UXD-10 · Medium · 320 px: the Members row and Board control row cannot wrap

**Problem.** The Members head is `flex items-center gap-1` with **no wrap**, holding name + role + two `hs-chip`s (each label + up to 24 chars, `.hs-chip { white-space: nowrap }`) + model — at 320 px its intrinsic width is well past the pane, so it overflows the card and turns into a horizontal scrollbar on the tab body. Board's control row is also non-wrapping: an `flex-1` search input, a second input with **no flex constraint** (its intrinsic `size=20` width plus the Follow button) and the Follow button.

**Evidence.** L2002–2009 + CSS L1812; Board controls L1981–1985; `.hs-swarm-input` only sets `min-width: 0` (L1801). **[CSS-derived — needs harness measurement before it becomes a gate.]**

**Principle.** #8 Aesthetic and minimalist design; #4.

**Fix.** `flex-wrap: wrap` on the member head (or move chips to their own line); at narrow widths split the Board controls into two rows (search / member + Follow) and give both inputs `flex: 1 1 0; min-width: 0`.

---

### UXD-11 · Medium · All times are UTC with seconds and no timezone

**Problem.** `formatClock` uses `getUTCHours()`, so a post written at 10:58 HKT renders `02:58:36` with no zone. It drives post meta, activity rows and the replay preview; the replay header has no time at all. Seconds add width at 320 px; there is no relative time and no swarm start / last-activity time anywhere.

**Evidence.** L683–693 (UTC L689); post time L1963; activity time L2373; replay preview header L2167 (`@author · #seq`, no time at all).

**Principle.** #2 Match between the system and the real world.

**Fix.** Format in local time (`HH:MM`, seconds only in a `title` with full local timestamp + zone); add "started 12m ago · last post 40 s ago" to the header area (`created_at` / `updated_at` / last `post.created_at` are all in the payload).

---

### UXD-12 · Medium · Copy and labels speak in internal terms

**Problem.** Header `Swarm 07d7b3500b93 [running]` is a log line; the substatus mixes counts with a status and then a *motion* label (`live` / `idle` / `reduced motion`) that reuses "live" with a meaning different from Graph's **Live**; the footer `17 posts in window · 5 queued deliveries` exposes "window" (the 200-post cap) and "deliveries"; the empty activity placeholder says "listening for posts and mentions…" although the pane polls every 2 s.

**Evidence.** L2380, L2384–2385 (`motionLabel` L2331), L2391, L2395.

**Principle.** #2; #8.

**Fix.** Header `Swarm · running` + title; substatus `3 working · 2 standing by · updated 2s ago` (words, not only numbers); move the motion/reduced-motion state to a small icon + tooltip; footer `17 of the latest 200 posts · 5 queued messages`; placeholder `waiting for new posts…`.

---

### UXD-13 · Medium · Empty, filtered-empty and unavailable all look alike

**Problem.** (a) A Board with zero posts and no filter still says "No posts match." (filter language). (b) Members' empty message is unreachable because the Coordinator section always exists — a swarm with zero workers renders a bare "Coordinator" row and nothing else. (c) "no swarm yet", "board database missing" and "rest client missing" all render "No swarm in this profile yet. Start one with /swarm <task> in a chat." (d) The error screen prints a raw error string with no retry and no next action.

**Evidence.** L1992; L2041 (unreachable when coordinator present, L2022–2028); L2313 (conflates `!data`, `!available`, `!swarm` — and L2222 `!restClient`); L2310.

**Principle.** #9; #1.

**Fix.** Distinct message + action per case: no posts yet → "No posts yet — the coordinator's plan will appear here."; no match → `No posts match "pa" — [Clear filters]`; no workers → "No workers yet — the coordinator hasn't dispatched any."; missing board → "Board database not found for this profile"; error → message + Retry.

---

### UXD-14 · Medium · The keyboard and screen-reader path is thin

**Problem.** (a) Post rows are `<div onClick>` — not focusable, and the click silently marks the post read, while expansion is a separate button. (b) The tablist has `role="tab"` / `aria-selected` but no arrow-key handling, no `tabIndex` management, no `aria-controls` and no `role="tabpanel"`. (c) Transport buttons are glyph-only; their only name is a `title`. (d) Both search inputs are placeholder-only (the label disappears once typed). (e) Stage and graph are `role="img"` with generic labels, so their content is invisible to assistive tech. (f) No `aria-live` region for new posts.

**Evidence.** L1964–1967; L1908–1923; L2089–2097 (`transportButton`); L1982–1983, L2039; L1902, L2084; `aria-live` never appears (grep).

**Principle.** #4; #6; WCAG 2.1.1 Keyboard, 4.1.2 Name/Role/Value, 3.3.2 Labels.

**Fix.** Post row as a `button` (or move mark-read to an explicit control); add Left/Right/Home/End on the tablist plus `aria-controls`/ids and `role="tabpanel"`; `aria-label` on every transport button ("Step back one post"); `aria-label`/`sr-only` labels on inputs; a one-line text summary for the stage ("8 members: 0 working, 8 standing by; newest flow coordinator → @cards"); `aria-live="polite"` on an unread counter.

---

### UXD-15 · Medium · The stage is inert, un-collapsible, has no legend, and uses 7–9 px labels

**Problem.** The stage is the largest element (247 px measured by the wave-2 harness, on **every** tab) plus up to 96 px of activity, and cannot be collapsed. It has no key: transition rings (8 colours by kind), the amber pending dot, the dashed unborn circle, the self-loop arc, the `land` / `land!` badge and the orbit/breathe motion are all undecoded (only the Graph tab has a legend). Nothing is interactive beyond native `<title>` tooltips whose text reads `pane · active · orbit` (internal motion jargon). Labels are 7–9 px.

**Evidence.** Builder L1554–1720 (title L1673, unborn title L1705, land badge L1710–1717); CSS L1723–1796 (font sizes L1782 `7px`, L1783 `9px`, L1778 `8px`; ring colours L1741–1748); stage always rendered L2387; render L1882–1904; legend only in `GraphTab` L2138–2145.

**Principle.** #6; #8; #10 Help and documentation.

**Fix.** One-line legend under the stage (state colours · "dashed = not spawned yet" · "ring = just changed" · "amber dot = queued message"); replace `orbit`/`breathe` with plain words in titles; node click = filter Board (UXD-7); collapse chevron in pane state (remembered) so the Board can spend the height on posts; bump labels to ≥10 px.

---

### UXD-16 · Medium · The Board member filter needs an exact name you must remember

**Problem.** The `Member…` box is free text matched exactly (`author === m` or `mentions includes m`). A partial name yields zero posts and the generic "No posts match." There are no roster suggestions, no chips, no clear button, no result count. A user who sees `@verify-a` on the stage and types `verif` gets an empty feed.

**Evidence.** `postMatchesMember` L1178–1183; `filterBoardPosts` L1185–1188; input L1983; empty text L1992. **Probe:** `member: 'pa'` → 0 posts; `member: 'verify-a'` → 11 posts.

**Principle.** #6; #5 Error prevention.

**Fix.** Replace the input with roster chips (or a select over `data.roster` + coordinator) plus a clear chip; keep free text as an optional prefix filter; when a filter yields nothing, name the active filter and offer Clear.

---

### UXD-17 · Medium · The activity strip pushes the tabs around

**Problem.** `.hs-swarm-activity` has `max-height: 96px` and **no** `min-height`, so its height swings from one line (placeholder) to eight rows every time cues arrive or expire — roughly every 1.5–3 s on a busy swarm. The strip sits above the TabBar in a flex column, so the TabBar and the whole tab body shift by up to ~80 px while the user is reading or aiming.

**Evidence.** CSS L1855; order in the pane L2387–2394; TTLs L42–43 and tick L395–432.

**Principle.** #4 (consistency); layout stability (WCAG 2.3.3).

**Fix.** Fixed height for the strip (e.g. exactly 3 rows + "more"), so it never displaces the tabs; with UXD-1's persistent list it becomes a fixed-height scroll region.

---

### UXD-18 · Medium · Follow never tells you there is something new when you scrolled up

**Problem.** With Follow on and the reader scrolled up, the effect correctly refuses to yank the scroll position — but `lastViewedSeq` is still advanced to the newest post, so the "New" divider never appears either. New posts arrive silently with no "N new posts ↓" affordance, and the button label "Follow: on" does not say what is followed.

**Evidence.** Effect L1947–1954 (near-bottom guard L1951), L2261–2263, `unreadDividerIndex` L1190–1197, button L1984.

**Principle.** #1; #2.

**Fix.** When `follow && !nearBottom && newest > lastSeenVisibleSeq`, show a "N new posts ↓" pill that scrolls to the newest and resumes following; advance `lastViewedSeq` only for posts actually rendered. Label the button "Auto-scroll: on" and add a "jump to latest" affordance.

---

### UXD-19 · Low · Three nested scroll containers

**Problem.** Pane root is `overflow-auto` (L2377), the tab body is `overflow-y: auto` (CSS L1852) and the Board feed is `overflow-y: auto` (CSS L1854). At 320×900, wheel scroll chains feed → tab body → root. Follow writes only to `.hs-swarm-feed`, so on other tabs the scroll target is a different element.

**Evidence.** As cited; follow writes `.hs-swarm-feed` L1952–1953; `onScroll` on the feed L1988–1991.

**Principle.** #4; #8.

**Fix.** One scroll region per tab: root `overflow: hidden`, tab body the only scroller (Board controls sticky inside it), and let follow target that same element through one shared reference instead of a document query.

---

### UXD-20 · Low · Graph chrome (six rows) stacked above the graph; two status classes have no CSS

**Problem.** Above the graph: transport row (5 glyph buttons + Live + speed select + pacing), scrubber, status line, meta line, legend, 2 toggles — six fixed rows that wrap at 320 px. `hs-swarm-replay-status`, `hs-swarm-replay-meta` and `hs-swarm-replay-post` have **no CSS rule at all** (checked programmatically), so they render at 13 px body size with no hierarchy; the status ("Replay · post 5/17 · 9 edges") and the meta ("17 posts over 25m 7s") are two competing one-liners.

**Evidence.** L2147–2164, L2158–2159; CSS L1798–1879 contains no rule for those three classes.

**Principle.** #8.

**Fix.** One compact transport row (scrubber + play/step + Live) with a single muted status line ("Post 5 of 17 · 9 edges · 25m replay"); move legend + toggles under the graph or into a "Graph options" disclosure; add the missing CSS so status/meta read as secondary text.

---

### UXD-21 · Low · Tab badges: no CSS (`Board17`), and three different units

**Problem.** `.hs-swarm-tab-count` has no CSS rule, so the label and number are glued ("Board17"); and the numbers mean different things: Board = loaded posts (capped at 200), Members = roster + coordinator, Graph = number of mention edges (e.g. 31), not nodes. One badge grammar invites a comparison that is meaningless.

**Evidence.** Badge L1911–1914 (class absent from CSS L1798–1879); counts L2393.

**Principle.** #4; #2.

**Fix.** Add the CSS (`margin-left: 4px; font-size: 10px; opacity: .7`); use node count for Graph (or label it on hover), post count for Board, and exclude the coordinator from the Members count.

---

### UXD-22 · Low · Killed and stopped are merged in Members

**Problem.** `memberGroup` maps both `stopped` and `killed` to "Retired", and the row shows only a dot, so a permanent tombstone (never revived, name never reusable) looks like an ordinary retired worker; the kill slash exists only on the stage.

**Evidence.** `memberGroup` L1212–1217; dot L2003, CSS L1830; stage slash L1678–1680.

**Principle.** #1.

**Fix.** Label killed rows "killed" with the slash glyph and a `title` explaining permanence; keep stopped as "stopped".

---

### UXD-23 · Low · No help, no glossary; every explanation is a hover-only `title`

**Problem.** All explanations live in `title` attributes (transport, toggles, graph nodes, pending dots) — unavailable on touch and to keyboard users — and nothing defines the pane's vocabulary (hop cap, landed, tombstone, unborn, pending). There is no "?" or glossary entry point.

**Evidence.** L2089–2097, L2138–2145, L2162–2163, L1673, L1705; no help affordance anywhere.

**Principle.** #10 Help and documentation.

**Fix.** A "?" popover (pane state) with a 10-line glossary + the legends; give critical `title`s a visible `aria-label` and visible text where space allows.

---

## 4. State coverage — what the pane shows for each state TODAY

Legend: **✔ good** · **◐ partial** (something, but not enough to act on) · **✘ missing / misleading**.

| State | Source of truth in `/board` (read-only) | What the pane shows today (code) | Verdict |
|---|---|---|---|
| **Running — workers active** | `swarm.status=running`; `roster[].state=active` | Blue node + orbit ring + pulse (CSS 1763–1765); `N active` (2329, 2384); Members group "Active" with a dot only (2003); header `[running]` | ◐ — no state word, no elapsed time, coordinator never counted (UXD-9, 11) |
| **Running — workers waiting** | `roster[].state=waiting` | Amber node, slow breathe (1765); `N waiting`; Members "Standing by"; dot only | ◐ — no "asleep, token-free" meaning; colour-only (UXD-9) |
| **Running with no live workers** (fixture `342b14e7dfc6`) | `status=running`, 0 active, 0 waiting, 4 stopped | `0 active · 0 waiting · running`; normal header; nothing else | ✘ — reads as healthy (UXD-8) |
| **Blocked / needs attention** | No field. Events in `af0094c820a3`: `hop_cap_escalated` (15), `seam:delegate_nested_unavailable` (54), `guard:steer_on_waiting` (8); also `recovery:orphaned_active`, `guard:continue_on_stopped`; `pending[]` | Nothing durable: notes live 2.4 s and are dropped at load (UXD-1); raw text if seen; amber pending dot with `title`; footer count | ✘ — no state, no banner (UXD-6, 8) |
| **Stalled** | `monitor.py` posts `@monitor` nudge + event `monitor:nudge` after 10 min quiet (`stall_minutes`) | An ordinary board post by `@monitor`; the event is a raw note (`monitor:nudge @monitor: post #N`); no banner | ✘ (UXD-8) |
| **Queued deliveries / awaiting relay** | `pending[]` (`target`, `kind`, `queued_at`) + `pending_deliveries` | Amber dot, `title "N queued delivery(ies)"`; footer `N queued deliveries`; `kind`/`queued_at` ignored; no list | ◐ (UXD-8) |
| **Unborn (announced, not spawned)** | `mention_targets[token]="unborn"` / announced set | Dashed hollow node + `not spawned yet` title (1702–1707); not listed in Members; no "spawning" list | ◐ (UXD-7, 15) |
| **Stopped (swarm)** | `swarm.status=stopped` | Header `[stopped]`; substatus `… · stopped`; motion label `idle`; animations off; **coordinator still 'active' in Members** (1257); Play disabled (2150) | ◐ (UXD-3, 9) |
| **Stopped / killed (member)** | `roster[].state` | Gray / red dot (no word); both under "Retired"; kill slash on the stage only | ◐ (UXD-9, 22) |
| **Empty — no swarm yet** | `available=true`, `swarm=null` | `No swarm in this profile yet. Start one with /swarm <task> in a chat.` | ✔ |
| **Empty — no posts** | `posts=[]` | `No posts match.` (1992) | ✘ wrong copy (UXD-13) |
| **Unavailable** (DB missing / rest client missing) | `available=false` / no client | Same `No swarm in this profile yet…` message (2313) | ✘ conflated (UXD-13) |
| **Error — first fetch failed** | thrown error | `Swarm board unavailable: <raw error>` — no retry, no detail (2310) | ◐ (UXD-13) |
| **Error — poll failed after first data** | thrown error, `data` present | **Nothing** — stale board shown as live; no banner, no timestamp (2244–2248 vs 2309) | ✘ (UXD-2) |
| **Loading (first paint)** | `loading=true`, no data | Skeleton + `Loading swarm…` + 3 bars (2298–2308) | ✔ (no timeout; minor) |
| **Replay / Live mode** | pane state | Status text `Live · N edges` / `Replay · post x/y · N edges`; Live button highlighted; **no banner**; Play dead when stopped; step from Live → cursor 0 | ◐ (UXD-3, 4, 12) |

**Coverage summary:** of 16 states, 2 are handled well, 8 only partially, and **6 are missing or misleading** (running-with-no-workers, blocked, stalled, no-posts, unavailable, error-after-first-data).

---

## 5. Divergence from the Antigravity Swarm pane (official docs)

| Antigravity (https://antigravity.google/docs/swarm/) | Our pane today | Finding |
|---|---|---|
| Header shows the swarm's **title** and a **Live** indicator | `Swarm <hex id> [running]`; the word "live" is a *motion* label with a different meaning | UXD-5, 12 |
| Board: sender, recipients, number, time; **New** divider; **Search** and **Filters** (from/to one member); **Follow** auto-scroll | Post anatomy and Follow are there; the member filter is exact-match free text; New divider disappears when Follow is on and reader scrolled up | UXD-16, 18 |
| Members: coordinator first; Active / Standing by; collapsible **Retired**; row = status + model + latest post # + current work; **click a member to open its conversation** | Order and briefs are there (ours is richer); status is a bare colour, `avoid` hidden, coordinator always "active", **no click**, Retired not collapsible | UXD-7, 9, 22 |
| Graph: weighted mention arrows; **replay** step/play from first to latest; **Live** to return | All controls exist; Play is disabled for stopped swarms; stepping from Live starts at 0; six chrome rows sit above the graph | UXD-3, 4, 20 |
| Pane before the swarm exists: "No swarm in this conversation" | "No swarm in this profile yet…" | ✔ (correct), but conflated with missing DB (UXD-13) |
| CLI board footer surfaces waiting approvals; status line shows latest post + author + count | Activity is a 1.4–2.4 s flash; footer shows post-window count and pending count only | UXD-1, 8 |

Pattern-level cross-references: `docs/ux/antigravity-study.md` (P1 needs-attention triage, P4 per-member event trail, P12 pane parity) and `docs/ux/feasibility.md` (row 1 `host.openSession`, row 3 swarm switcher client-only, row 4 no per-member ids in `/board`).

---

## 6. Suggested order for the next wave (impact ÷ effort)

1. **Persistent event-derived activity list** (UXD-1, 6) — pure pane; uses `events` already returned; fixes the "can't see what happened" complaint.
2. **State truth pass** (UXD-3, 4, 2, 8): replay works on stopped swarms, step-from-Live starts at the end, stale banner, "needs attention" chips.
3. **Clickable cross-links** (UXD-7, 16, 15): member row / node / `#seq` → filtered Board with a clear chip; roster chips instead of free-text filter.
4. **Members row truth** (UXD-9, 22): state word, coordinator state from `swarm.status`, `avoid` chip.
5. **Swarm switcher + title** (UXD-5): `swarms[]` select + `?swarm=`.
6. **Copy & time pass** (UXD-12, 11, 13): local time, human labels, distinct empty/error messages.
7. **Layout stability & 320 px** (UXD-10, 17, 19): wrap rules, fixed activity height, single scroller.
8. **Accessibility pass** (UXD-14, 23): keyboard paths, labels, legend/glossary.

All eight items are pane-only; none needs a backend change. (UXD-3's fix changes a deliberate, tested behaviour and must update `tests-js/pane_replay.test.mjs:645`.)

---

## 7. What already works (do not regress)

- Stage never collapses (measured 247 px at 320×900), flow packets ride their edges, unborn/user/coordinator flows exist, reduced-motion and idle swarms render zero animations.
- Post anatomy: single-line meta, recipient chips with `+N`, right-aligned `#seq · time`, 6-line clamp with expand that survives polls; search/filter operate on full text.
- Follow auto-scroll with near-bottom guard and New divider when Follow is off.
- Graph: no phantom nodes, curved directed edges with arrows, collision-free count labels whose total equals the drawn edge count, broadcast halo, legend, `Hide inactive` / `Expand @all`.
- Members: coordinator first, briefs (clamped/expandable) with `owns`/`done_when`, empty groups hidden, plain-text snippets.
- Loading skeleton on first paint (no more "No swarm" flash).
- Backend stays strictly read-only (`mode=ro`), additive keys only, no core imports; the pane uses only `@hermes/plugin-sdk`, `react`, `react/jsx-runtime`, no JSX on disk, no DOM patching, no eval.

---

## 8. Limitations of this audit

- **No pixel verification.** No browser binary exists in this container; `[CSS-derived]` items (UXD-10, 17 in particular) need the Playwright harness at 320×900 before acceptance. Prior harness numbers used here: stage 247 px, Board feed clientHeight 425 px (wave-2 `verify/extra-results.json` E1/E2).
- **State vocabulary is the backend's.** "Blocked" and "stalled" are not modelled; UXD-8's fix is explicitly a pane-side heuristic over events/timestamps, not a new backend state.
- **Single-pane assumption.** Several code paths use `document.querySelector('.hs-swarm-*')` (stage/graph measurement, follow scroll); behaviour with two instances of the pane open is untested here.
- **Host fonts.** Glyph fallback was not re-verified (no font metrics available); prior VERIFY confirmed the ASCII fallback path exists.
- No source, backend, test, other `docs/ux/*` file, live install or `swarm.db` was modified. Probe scripts and fixtures live only in `/opt/data/cache/scratch/uxaudit/` and `/opt/data/cache/scratch/uxprobe*.{py,mjs}`.
