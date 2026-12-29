# VERIFY — Wave 2 independent verification (hermes-swarm pane + backend upgrade)

Verifier: `@verifier` · swarm `81e283842ac8` · 2026-12-29
Method: **re-measured, author numbers not trusted.** Playwright harness running the *committed* `desktop/plugin.js` at 320×900 against real read-only fixtures from the live `swarm.db`; pure-function probes; full test suites re-run; backend smoke on a scratch DB copy; git/live-install ownership audit; vision pass vs the official Antigravity references.

Harness + probes + fixtures: `/opt/data/cache/scratch/verify/` (`shots.mjs`, `probe2.mjs`, `verify-extra.mjs`, `verify-followup.mjs`, `verify-replay.mjs`, `dispatch-probe.mjs`; logs `extra-log.json`, `followup-log.json`, `replay-log.json`; screenshots `shots/`). Live DB opened `mode=ro` only; sha256 unchanged before/after.

---

## OVERALL VERDICT: **PASS** (after fix round; initial Wave-2 pass was FAIL on V1/V2)

> **Status history:** first independent pass (2026-12-29 ~04:14) returned **FAIL** on two localized pane defects (V1 live-flow TTL decay, V2 dispatch cue parsing). `@pane` fixed both (board #128); this **re-verification (~04:30) confirms both gates PASS**, suites green, ownership clean. See **§Re-verification** for the fresh evidence. The original FAIL findings are retained below as history, marked **RESOLVED**.

Both defects were in `desktop/plugin.js` (owned by `@pane`); everything else — all 13 PANE items' remaining criteria, all 4 BACKEND items, all regressions, ownership, and the vision/cleanliness pass — passed on the first pass and still passes.

| # | Defect (first pass) | Item | File:line | First-pass measured vs required | Status |
|---|--------|------|-----------|----------------------|--------|
| V1 | Live graph highlight never time-decays (recency-gated, permanent "live" class) | PANE-4.3 | `desktop/plugin.js` graph `flowing` gate | 26 live edges at first paint **and still 26 after 5 s**; required **0** after TTL | **RESOLVED** → 26→**0** (see §Re-verification) |
| V2 | `dispatch:ok` cue/text parsing mishandles the real backend detail format → phantom spawn target; ignores `event.member` | PANE-5 + PANE-10 text | `eventToCues` / `eventActivityText` | `mode=pool names=fix-1,fix-2` → phantom `mode=pool names=fix-1`; required `fix-1`,`fix-2` | **RESOLVED** → correct targets, no phantom |

---

## Suite counts (fresh re-run, this verification)

| Suite | Command | Result |
|---|---|---|
| desktop_plugin contract | `node tests-js/desktop_plugin.test.mjs` | **OK** (1) — `id=hermes-swarm pane=pane area=panes placement=right element=SwarmPane` |
| animations | `node tests-js/animations.test.mjs` | **11 OK** |
| pane_tabs | `node tests-js/pane_tabs.test.mjs` | **14 OK** |
| pane_v040 | `node tests-js/pane_v040.test.mjs` | **27/27 OK** |
| **JS total** | | **53 green** |
| python (full) | `PYTHONPATH=. python3 -m unittest discover -s tests -p 'test_*.py'` | **Ran 225 tests — OK** (191 baseline + 34 backend) |
| backend module | `PYTHONPATH=.:tests python3 -m unittest test_dashboard_backend` | **34 OK** |

No failures in any suite. (Python emits a benign `ResourceWarning`; suite reports OK.)

---

## Per-gate PASS/FAIL table (measured)

### P0 — live interaction visualization

| Gate | Criterion (SPEC) | Measured | Verdict |
|---|---|---|---|
| PANE-1 | stage ≥200px on **every** tab @320×900, 200-post board; `flex:none` | stage **247px** on Board **and** Members **and** Graph; `flexShrink=0`; SVG inside wrapper; root `overflow:auto` (E1) | **PASS** |
| PANE-2 | flow-dot center within 3px of its edge whole flight; no viewBox clipping | **12/12 dots `distToEdge=0px`** every sample (probe2, 6 samples); E6 dot samples ≤0.7px; `dotsInsideViewBox=true` | **PASS** |
| PANE-3 | unborn/coordinator/user flows visible on this-swarm (was 0); dashed unborn; user ingress | this-swarm **4 flow lines + 1 self-loop arc, 5 dots** (1 solid→eval, 3 dashed→unborn pane/api/verifier); after new post 5 lines+arc/6 dots; user ingress appears + stable on fresh user post (F3); coordinator labelled `coordinator` | **PASS** |
| PANE-4.1 | live animated edges >0 with new posts | E4 beforeNewPost **animated 26 / packets 5**; afterNewPost animated 25 / packets 1; first-paint packets present | **PASS** |
| PANE-4.2 | reduced-motion / idle → 0 | E10 graph 0; E10b 0 | **PASS** |
| **PANE-4.3** | **highlight decays after TTL; no permanent "live" class when nothing new** | **RESOLVED (fix round):** F1 firstPaint 26 → after5sNoNewPosts **0**; codeProof flowing-with-zero-transient **0**. Time gate `recencyLive=(now-recencyAt)<FLOW_TTL_MS` + 300ms graph clock (see §Re-verification) | **PASS** |
| PANE-4.4 | pane_tabs test: live highlight from new posts, **TTL expiry**, reduced-motion off | **RESOLVED:** `pane_tabs.test.mjs:316` "PANE-4.4: live graph flowing accent expires after FLOW_TTL_MS" — fresh→flowing, +TTL→0, transient flow stays live | **PASS** |
| PANE-5.1 | each kind → cue once, dedupe by id, in order, multi-event-between-polls | wake/steer/stop/state/land/added/child correct (F7, E12). **dispatch:ok RESOLVED** — `dispatchTargetNames` parses real `mode=X names=a,b`, honors `event.member`, no phantom (see §Re-verification) | **PASS** |
| PANE-5.2 | fast same-second transitions both captured | E12 `fastTransitions` = 2 (`active→waiting`, `waiting→active` same second) | **PASS** |
| PANE-5.3 | graceful when `events` absent | E12c old-backend: activityItems 0, no crash, core parity | **PASS** |
| PANE-5.4 | event→cue mapping test | **RESOLVED:** `pane_v040.test.mjs:223` rewritten to real `mode=X names=a,b` + single-member `event.member` + phantom-avoidance + `dispatchTargetNames mirrors backend parser` | **PASS** |
| BACKEND-1 | `events` newest-first, bounded, `events_limit` clamp 1..500, monotonic-id cursor independent of `since`, `[]` on missing/empty | 34 tests cover present/ordered/limited/capped/floor, empty+missing-DB, monotonic-id cursoring, since-compat, read-only. Live smoke: 18 events newest-first | **PASS** |

### P1 — cleanliness / declutter

| Gate | Criterion | Measured | Verdict |
|---|---|---|---|
| PANE-6 | feed scrollHeight ≤~3× pane; long posts expandable; search on full text; 1-line meta | feed **2473px / pane 900 = 2.75×**; meta maxHeight **15.94px** (1 line); **all 15 long posts expand** (clamped→expanded, survives poll, F5); search `revision` (seq 87, beyond clamp) → count 1 | **PASS** |
| PANE-7 | Follow scrolls; manual scroll-up + Follow:off respected | E3 scrollTop **0→2048** initial / **2116** after new post; `lastPostBelowFold=false` both; manual scroll-up → scrollTop 0, belowFold true (not yanked back); Follow:off → divider "New", button "Follow: off" | **PASS** |
| PANE-8 | no all/file/mention phantoms; countOverlaps 0; labelOverlaps []; status==rendered; halo; legend; coordinator naming; toggles | af: **nodes 10** (8 members+coordinator+user), no all/file/mention; **countOverlaps 0**, **labelOverlaps []**; **statusCount 27 == drawn 27**; @all halo ×2; curved 27 + arrows 27; legend present; `coordinator` (no 'core'); Hide inactive / Expand @all work (expandAll dashed 15 / drawn 42 / status 42); unborn nodes dashed-hollow + "not spawned yet" | **PASS** |
| PANE-9 | member briefs clamp+expand; graceful when absent | F8 live-enriched briefs (len 2918…) clamped + toggle + expand works; E12c old-backend briefs 0 graceful; no empty groups | **PASS** |
| BACKEND-2 | `mention_targets` kinds correct on all 8 live fixtures; prose shield; additive | smoke: all 8 fixtures classify (prose `file`/`mention`/`name`/`group`→token, `all`→broadcast, roster/reserved→member, announced→unborn); `reserved_names` sorted | **PASS** |
| BACKEND-3 | roster +brief/owns/avoid/done_when null-safe, existing 8 fields unchanged | COALESCE '' tests; additive-shape assertions; live smoke briefs populated | **PASS** |
| PANE-10 | activity items styled (color ≠ default), kind-correct, ≤8 visible, event-driven | computed colors woke `#22c55e` / steered `#f59e0b` / flow accent / land `#2dd4bf` ≠ default `rgb(226,232,240)`; **8 visible + "+11 more"** → expand 19; event-driven text (wake/steer/land/spawned/state) | **PASS** |

### P2 — replay & polish

| Gate | Criterion | Measured | Verdict |
|---|---|---|---|
| PANE-11 | replay seek/speed/pacing math + transport | `replayStepMs` 0.5/1/2/4 → **1400/700/350/175**; clamp neg→0/over→17/mid→5; step fwd/atEnd/back correct; pacing fixed 700, realtime **cap 5000 (≤5s)** / floor 150 / norm 2000 / 2× 1000; meta "17 posts over 25m 7s"; **seek cursor 5 → applied 5, rendered 9 == drawn 9**, status "Replay · post 5/17 · 9 edges"; speed select→2, pacing→"Pacing: real"; scrubber/speed/pacing/Live all present; errors [] | **PASS** (functional) |
| PANE-11 tests | tests-js seek/speed/pacing | only cursor clamp/step tested (pane_v040 L444); **speed/pacing/replayMeta not tested** in pane_tabs or pane_v040 | **GAP** (minor) |
| PANE-12 | incremental `since` polling: only new posts, no loss/dup | E8/F6 repeated polls return only new posts; `mergeBoardPosts` dedupe + cap; window trim 200; no loss/duplication | **PASS** |
| PANE-13 | first-paint loading; empty guidance; glyph fallback | F2 first-paint "Loading swarm…" (loading=true,data=null) → resolves to stage; empty "No swarm in this profile yet"; ASCII glyph fallback | **PASS** |
| BACKEND-4 | `pending` list + unchanged count | `[{target,kind,queued_at}]` ORDER BY id; `pending_deliveries` unchanged; smoke pending 2 | **PASS** |

### Regressions

| Check | Measured | Verdict |
|---|---|---|
| reduced-motion | E10: stage 0 / graph 0 animations, motion label shown; **play disabled** (title "auto-play disabled under reduced motion") | **PASS** |
| idle/stopped swarm | E10b: stage animated 0; graph animated 0 / liveEdges 0 / packets 0 | **PASS** |
| timers torn down on unmount | E11: intervals [1,2] → **[]**, timeouts **[]**, frameChildren **0**, restCalls stop | **PASS** |
| registration contract | desktop_plugin OK: `id=hermes-swarm pane=pane area=panes placement=right element=SwarmPane` | **PASS** |
| graceful degradation (old backend: no events/mention_targets/briefs/pending) | E12c: board activityItems 0, posts 17, members briefs 0, graph 27 edges — no crash | **PASS** |

### Backend read-only / additive proof

- `mode=ro` connection; write-rejection test; **live DB sha256 `d2a3404e…785a1` unchanged** before/after all runs.
- Additive-only shapes: existing `/board` keys byte-identical; new keys (`events`, `reserved_names`, `mention_targets`, `pending`, roster brief fields) appended. Covered by additive-shape tests.
- Smoke on **scratch copy** of live DB: 18 events newest-first, briefs populated, `eval/pane/api=member`, `verifier` classification correct, pending 2, `since`-compat OK. All 8 live fixtures classify correctly.
- Note: `scratch/api/smoke_backend.py` hardcodes `verifier=unborn`; the live snapshot now has verifier spawned → `member`. **Stale assertion in the scratch smoke script, not a backend defect** (live `member` is correct).

---

## Ownership audit — **PASS**

`git status --porcelain` (changes confined exactly to the allowed scope):
```
 M dashboard/plugin_api.py
 M desktop/plugin.js
 M tests-js/pane_tabs.test.mjs
?? docs/eval-2026-12-29/
?? tests-js/pane_v040.test.mjs
?? tests/test_dashboard_backend.py
?? verdict_bind/            (pre-existing untracked)
```
- `git diff --stat`: 3 tracked files (plugin.js, plugin_api.py, pane_tabs.test.mjs). No other tracked file touched.
- **Live installs untouched:** `/opt/data/plugins/hermes-swarm/desktop/plugin.js` sha `b28520a2…` == repo-**HEAD** (not the modified `a0cf06ac…`); `dashboard/plugin_api.py` `9bde6cc9…` == repo-HEAD. `/opt/data/desktop-plugins/hermes-swarm/plugin.js` is a built flat artifact, mtime 01:41 (pre-Wave 2). Install correctly **not** performed (gated on swarm retirement).
- **Live DB:** sha256 unchanged. **No config/gateway edits, no git commit/push.**
- **Install-time note (CORRECTED per coordinator measurement, re-verified):** **NO build step is needed.** sha256 of `/opt/data/desktop-plugins/hermes-swarm/plugin.js` == sha256 of `git HEAD:desktop/plugin.js` (`b28520a224c20d93672f294a63f0b588eff778be780cf46669377d9c3f439e81`); the file header states it "loads uncompiled". The earlier 54 KB-vs-101 KB size difference is simply the old HEAD version vs the upgraded source — same uncompiled format. **Wave 3 install = direct file copy** of repo `desktop/plugin.js` → both live targets, gated on PASS + swarm retirement.

---

## Vision pass — cleanliness criteria **MET**

Fresh 320×900 screenshots (`shots/v-board-17posts.png`, `v-graph-clean.png`, `v-members-live.png`) vs `evidence/reference-antigravity-board.png` / `reference-antigravity-graph.png`:

- **Board:** scannable posts — bold `@author`, recipient chips, right-aligned `#seq · time`, clamped body + `▾ expand` (not a text wall); visible animation stage at top; coordinator labelled `coordinator`; **no struck-through/illegible labels**. Matches the Antigravity `@author → @recipients / #n · time / body` grammar, and *adds* the animation stage (Antigravity's Board has none).
- **Graph:** full legend (active/waiting/stopped/killed, `width=mentions`, `dashed=broadcast/unborn`); curved directed edges + arrowheads + numeric count labels; `@all ×2` broadcast **halo** (no `all` node); **no phantom all/file/mention nodes**; `coordinator` hub; replay transport (scrubber/speed/pacing/step) + Hide inactive / Expand @all toggles. Matches the Antigravity curved count-weighted hub-and-spoke grammar.
- **Minor polish observations (not gate failures):** tab counts glued (`Board17`); a clipped ghost row at the feed top (follow-scroll edge); slight count-label density near the hub (numeric `countOverlaps=0` — geometrically non-overlapping); the `go` subtitle is the swarm's stored `task` (`plugin.js:2135`, af test swarm task = "go") — **correct rendering, not a defect**.

---

## Defects (first pass — both RESOLVED in fix round, see §Re-verification)

### V1 — PANE-4.3: live graph highlight never time-decays
- **File:line:** `desktop/plugin.js:1261-1262` — `const flowing = isRecent || transientFlow`; `RECENT_POST_WINDOW = 12` (L46) is a **post count**, not a time window.
- **Measured vs required:** F1 (`verify-followup.mjs`): firstPaint `liveEdges=26`; after **5 s with no new posts** `liveEdges=26`. SPEC PANE-4.3 requires the highlight to **decay after TTL** (→ 0) when nothing new arrives. Code proof: with **zero** transient flows, 26 edges still carry the live class purely from recency.
- **Why:** `isRecent` is true for any edge whose mention is within the last 12 posts, regardless of age; on a static board it never expires. Only `transientFlow` (new-post packets) is TTL-gated.
- **Repro:** `node /opt/data/cache/scratch/verify/verify-followup.mjs` → `F1-live-ttl-decay`.
- **Fix direction:** gate the live accent on a time TTL (e.g. edge `lastSeen` within `FLOW_TTL_MS`/recency-time), not solely on post-count recency; add a pane_tabs TTL-expiry test (PANE-4.4).

### V2 — PANE-5: dispatch:ok cue/text parsing mishandles the real detail format
- **File:line:** `desktop/plugin.js:814-820` (`eventToCues` dispatch branch) and `:848` (`eventActivityText`) — both do `detail.split(',')` with no `names=`/`mode=` handling and never read `event.member`.
- **Real backend format:** `hermes_swarm/tools.py:473` → `detail="mode={mode} names={','.join(names)}"`; `tools.py:831` → `member=name, detail="mode={mode_tag}"`. The backend's own announcement parser (`dashboard/plugin_api.py:206-207`) correctly splits on `names=` — the pane is inconsistent with it.
- **Measured vs required** (`dispatch-probe.mjs`):
  - `mode=pool names=fix-1,fix-2` → cues on **`mode=pool names=fix-1`** (phantom) + `fix-2`; `fix-1` never spawned. Required: `fix-1`,`fix-2`.
  - `mode=worktree names=pane` → only phantom `mode=worktree names=pane`; `pane` gets **no** spawn cue.
  - `member=api, detail=mode=standard` → phantom `mode=standard`; `event.member=api` ignored.
  - Activity text renders `dispatch → @mode=pool names=fix-1` (malformed).
- **Test gap:** `tests-js/pane_v040.test.mjs` dispatch test uses bare `pane,api` — a format the backend never emits → false confidence.
- **Repro:** `node /opt/data/cache/scratch/verify/dispatch-probe.mjs`.
- **Fix direction:** parse `names=` like the backend (`detail.split('names=')[1].split(',')`), fall back to `event.member` for the single-member format; strip `mode=`; add a test using the real `mode=X names=a,b` detail.

---

## Install-ready
All of PANE-1..13, BACKEND-1/2/3/4, every regression, the read-only/additive backend contract, ownership, and the Antigravity-parity cleanliness pass. V1 + V2 are **resolved and re-verified** (§Re-verification). **Ready for the gated Wave 3 install** (direct file copy after swarm retirement).

**VERDICT: PASS**

---

## Re-verification (fix round, 2026-12-29 ~04:30) — VERDICT flips FAIL → PASS

Scope (per coordinator): re-run only what changed — V1/V2 repro gates, all suites, the new 300ms graph-clock teardown, ownership vs the prior verification state, and the corrected install note. **Not** a full Wave-2 re-audit. Verifier made **no source/test edits**; all probes in `/opt/data/cache/scratch/verify/`.

### 1. V1 repro gate — `verify-followup.mjs` F1 (fresh, fixed plugin): **PASS**
| Probe | First pass (FAIL) | Re-verify (fixed) | Required |
|---|---|---|---|
| F1 `atFirstPaint` liveEdges | 26 | 26 | — |
| F1 `after5sNoNewPosts` liveEdges | **26** | **0** | **0** |
| F1 `codeProof_flowingWithZeroTransientFlows` | 26 | **0** | 0 |
| F1 `requiredAfterTTL` | 0 | 0 | 0 |

All **8 followup probes `errors=[]`** (F2 loading, F3 user-ingress, F4 hide-inactive, F5 expand, F6 trim, F7 activity, F8 briefs — no regression). Fix: time gate `recencyLive=(now-recencyAt)<FLOW_TTL_MS` (2400ms); `flowing = animationEnabled && (transientFlow || (isRecent && recencyLive))`; `RECENT_POST_WINDOW` still selects *which* edges are the recent story, accent is time-gated; `recencyAt` tracked via `activityClock` (updated only on first load / higher newestSeq, so quiet polls don't refresh it).

### 2. V2 repro gate — `dispatch-probe.mjs` (fresh): **PASS**
| Case | Detail / member | Spawn cues (fixed) | Text | Phantom? |
|---|---|---|---|---|
| A | `mode=pool names=fix-1,fix-2` | **fix-1 AND fix-2** | `dispatch → @fix-1 @fix-2` | none |
| A1 | `mode=worktree names=pane` | **pane only** | `dispatch → @pane` | none |
| B | `member=api`, `mode=standard` | **api** (event.member fallback) | `dispatch → @api` | none |
| C | bare `pane,api` (legacy) | pane, api | `dispatch → @pane @api` | none |

No `mode=` phantom target anywhere; `event.member` honored. Fix: shared `dispatchTargetNames(event)` mirroring `dashboard/plugin_api.py` (split on `names=` then `,`, fall back to `event.member`, keep bare comma list as legacy, never return `mode=` tokens), used in both `eventToCues` and `eventActivityText`.

### 3. Suites (fresh) + test-gap closure
| Suite | Re-verify result |
|---|---|
| desktop_plugin contract | OK (1) |
| animations | **11 OK** |
| pane_tabs | **15 OK** (+1 TTL) |
| pane_v040 | **29/29 OK** (+2) |
| **JS total** | **56 green** |
| python full | **Ran 225 — OK** (191+34, untouched) |

- **PANE-4.4 gap closed:** `pane_tabs.test.mjs:316` "live graph flowing accent expires after FLOW_TTL_MS (time TTL, not post-count)" — fresh→flowing, `now=recencyAt+TTL+1`→**0 flowing**, transient-flow edge stays live.
- **PANE-5.4 gap closed:** `pane_v040.test.mjs:223` dispatch test rewritten to real `mode=X names=a,b` + single-name + `event.member` fallback + no-`mode=`-phantom assertion; new `dispatchTargetNames mirrors backend parser` test; activity-text test uses real formats.

### 4. New 300ms graph-clock spot-check — `verify-clock.mjs`: **PASS**
| State | 300ms clock | liveEdges | flowDots | Notes |
|---|---|---|---|---|
| Board tab | **absent** | — | — | 2 intervals (poll+animator) |
| Graph tab (fresh) | active (id 3) | 26 | 15 | |
| Graph after TTL (>2400ms, no new posts) | active | **0** | — | decay observable |
| back to Board | **cleared** | — | — | tab-change teardown |
| back to Graph | active (new id 4) | — | — | resumes |
| swarm stopped | **cleared** | **0** | **0** | stop teardown |
| reduced-motion | **absent** | **0** | **0** | play **disabled** |
| unmount | intervals **[]**, timeouts **[]**, frameChildren **0** | — | — | full teardown |

`errors=[]` in both normal and reduced-motion contexts. Effect guards `[tab, swarmActive, reducedMotion, replay.mode]` + `clearInterval` cleanup. **No animator/core changes:** fix-round diff (pre-fix baseline `eval/harness/plugin.js` md5 `a8d38b82…` vs current) is **93 lines**, first hunk at line 802 → lines 1–802 (`deriveAnimationStateCore`, `createSwarmAnimator`, `deriveAnimationState`) **byte-identical**. Reduced-motion + idle/stopped still **0 animations**.

### 5. Ownership (fix round vs prior verification state): **PASS**
- Only `desktop/plugin.js` (mtime 04:21), `tests-js/pane_tabs.test.mjs` (04:23), `tests-js/pane_v040.test.mjs` (04:22) changed this round. `dashboard/plugin_api.py` + `tests/test_dashboard_backend.py` still mtime 03:17 (untouched); `plugin_api.py` diff still 236 lines. `git status` set unchanged (allowed scope + pre-existing `verdict_bind/`).
- **Live installs still == repo-HEAD** (`b28520a2…`, `9bde6cc9…`); install correctly **not** performed.
- **Live DB:** all verifier accesses `mode=ro`. The DB sha256 differs from the first-pass baseline only because the **live swarm itself kept writing** (board posts #126–130, deliveries, state) — not worker edits.
- No config/gateway edits, no git commit/push.

### 6. Install note correction (coordinator, re-verified): **confirmed**
`/opt/data/desktop-plugins/hermes-swarm/plugin.js` sha256 == `git HEAD:desktop/plugin.js` (`b28520a2…e81`); header "loads uncompiled". **No build step — Wave 3 install is a direct file copy.** VERIFY.md install note updated accordingly.

### Remaining minor, non-gating observations (unchanged, not in fix scope)
- PANE-11 speed/pacing/replayMeta have no dedicated tests-js coverage (functional behavior verified empirically in §PANE-11; only cursor clamp/step unit-tested). Optional follow-up.
- Old-backend `fe017ba3164f` `mention` phantom is the documented prose-heuristic limitation that BACKEND-2 fixes on the new backend (not an acceptance fixture).

**RE-VERIFICATION VERDICT: PASS** — V1 + V2 fixed and re-measured green; 56 JS / 225 python green; both named test gaps closed; graph-clock teardown + reduced-motion/idle verified; ownership clean; install is a direct copy. Proceed to gated Wave 3 install after swarm retirement.
