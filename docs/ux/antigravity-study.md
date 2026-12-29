# Antigravity UX study — what a read-only swarm pane can borrow

Owner: `@ag-study` (swarm `07d7b3500b93`, wave 1 study). Deliverable only — no source,
backend or live-install edits. Companion docs: `pane-ux-audit.md` (current-pane audit),
`feasibility.md` (SDK/API feasibility matrix).

## Scope and method

- **Target under review:** the opt-in Desktop pane `desktop/plugin.js` (2414-line single
  ES module): shell header (`Swarm <id> [status]` + task), substatus line
  (`N active · N waiting · status` + motion label), the animated swarm **stage**,
  a bounded **activity strip**, three tabs **Board / Members / Graph**, and a footer
  (`N posts in window · N queued deliveries`). Backend: read-only
  `dashboard/plugin_api.py` (`GET /api/plugins/hermes-swarm/board`), which exposes
  `posts`, `roster`, `mentions`, `events`, `pending`, `pending_deliveries`,
  `reserved_names`, `mention_targets`.
- **Method:** official Antigravity documentation pages and the official codelab were
  fetched with `curl` on 2026-12-29 and read as text; two community guides were read as
  secondary colour and are labelled **[community]** wherever cited. Antigravity's own
  `/docs/swarm/` page (the Antigravity Swarm pane) is the closest direct analogue of our
  pane and is treated as the parity target.
- **Verdict vocabulary:** **ADOPT** (pattern fits the read-only pane almost as-is),
  **ADAPT** (the idea transfers, the surface/controls must change because the pane has no
  write path and is ~320px wide), **NOT-APPLICABLE** (would need a write path, a composer
  or host layout control this plugin does not have — documented so we do not fake it).
- **Hard constraints that shape every verdict:** public Desktop plugin SDK only
  (`@hermes/plugin-sdk`, `react`, `react/jsx-runtime`), no JSX on disk, no DOM patching,
  no `eval`; backend strictly read-only (`mode=ro`, no Hermes core imports); Desktop
  plugin loads uncompiled as one file. The pane can only *observe and filter* — never
  accept edits, spawn, stop, or message a member.

---

## 1. How Antigravity organizes agent work (synthesis)

1. **Standalone App = three columns, task-per-thread.** The Antigravity App (formerly the
   in-editor Agent Manager) is a standalone desktop app for "launching, guiding, and
   monitoring multiple agents in parallel"
   (<https://codelabs.developers.google.com/getting-started-google-antigravity>). A
   community guide describes the Agent Manager as three columns — left: project
   workspaces + Playground; middle: an **Inbox** of per-task conversation threads; right:
   the main work area — and notes each conversation shows a status such as Idle, Running
   or Blocked **[community]**
   (<https://betterstack.com/community/guides/ai/antigravity-ai-ide/>). A second
   community post describes the Inbox as the place where "pending actions waiting for my
   feedback" surface **[community]**
   (<https://atamel.dev/posts/2026/01-19_parallel_agents_antigravity/>). Official docs
   corroborate the building blocks: the App left sidebar "groups threads by status",
   supports pinning and "Customize Sidebar (Auto Pin, sorting, activity filters)"
   (<https://antigravity.google/docs/features/>).
2. **One conversation = Overview panel + side-panel tabs.** Each conversation has an
   **Overview panel** at top right listing quick-launcher rows (Review, Files, Terminal,
   Plugins) and grouped sections (Subagents, Background Tasks, Goals, Documents,
   Artifacts, Links, Pull Requests, Modified Files, Uploads); outputs open as tabs beside
   the conversation, and the window can be split into two conversations
   (<https://antigravity.google/docs/side-panel/>).
3. **The in-IDE Agent side panel is the compact composer + turn log.** Prompt input with
   `@` mentions, `/` actions, `+` context and a model picker; each turn shows a
   collapsible **"Worked for"** step list, the reply, and a files-changed summary with a
   Review button; pending edits appear in a bar above the input with Reject all / Accept
   all (<https://antigravity.google/docs/ide/agent-side-panel/>).
4. **Antigravity has its own `/swarm` pane** with the same grammar we are building:
   header title + Live indicator; tabs **Board** (post feed, "New" divider, Search and
   Filters, Follow), **Members** (coordinator, then Active and Standing by, with removed
   workers in a collapsible Retired group; each row shows status, model ID, latest post
   number and what it is working on; clicking a member opens its conversation) and
   **Graph** (arrows weighted by post count, replay controls, Live)
   (<https://antigravity.google/docs/swarm/>).

**Where our pane stands today:** it already implements the Antigravity Swarm-pane
surface — Header + task, substatus counts, animated stage, bounded activity strip,
Board/Members/Graph tabs with count badges, Board search + member filter + Follow +
"New" divider, Members grouped coordinator/Active/Standing by/Retired with briefs,
Graph with weighted curved edges, legend and a replay transport (scrubber, speed,
pacing). What it lacks relative to Antigravity is mostly the **navigation and attention
layer**: nothing tells the viewer *what needs them now*, nothing is clickable to cross-link
between tabs, and the shell spends its fixed rows on status text instead of jump rows
with counts. That is the opportunity this study targets.

---

## 2. Named, transferable patterns (citations + applicability)

### P1 — Status-first "Inbox" triage (Idle / Running / Blocked)

**What it does:** each task thread carries a status so the viewer can see at a glance
which one needs them; "Blocked" means the agent is waiting for user input/approval
**[community]** (<https://betterstack.com/community/guides/ai/antigravity-ai-ide/>), and
the Inbox surfaces pending actions awaiting feedback **[community]**
(<https://atamel.dev/posts/2026/01-19_parallel_agents_antigravity/>). Official docs
corroborate status grouping in the sidebar (<https://antigravity.google/docs/features/>)
and define swarm member states Active / Waiting / Killed
(<https://antigravity.google/docs/swarm/>).

**Verdict: ADAPT.** hermes-swarm has one swarm, not many threads, so a second sidebar
would be wrong; the transferable part is a **"needs attention" band** computed from data
the read-only API already returns (unread posts past the viewer's last-read seq, queued
deliveries in `pending`, an `@monitor` stall nudge, mentions of unborn/reserved names).
**Concrete change (shell header):** under the substatus line render a one-line triage
band, e.g. `2 waiting · 3 queued deliveries · 4 unread` as tappable chips; clicking
"unread" scrolls the Board to the New divider, "queued" selects the matching members,
"waiting" opens Members. No new backend field required.

---

### P2 — Overview: grouped sections with progressive disclosure

**What it does:** the Overview panel groups conversation outputs into fixed sections
(Subagents, Background Tasks, Goals, Documents, Artifacts, Links, Pull Requests, Modified
Files, Uploads); empty sections don't appear; each section shows up to four items with
**See all**; sections collapse on title click; **Customize Sections** (three-dot menu)
persists which sections show (<https://antigravity.google/docs/side-panel/>). Running
items in Subagents/Background Tasks/Goals always show even when finished ones are behind
"See all" (same page).

**Verdict: ADOPT.** Directly fixes our densest surfaces: the activity strip is capped at
8 items with a single "+N more" and the Members groups have no collapse; the empty-group
hiding rule is already honoured in Members (`if (!rows.length) continue`). **Concrete
change (activity strip + Members):** give each group/section a clickable title to
collapse/expand; cap visible items at 4 and gate the rest behind "See all" (replace the
single "+N more" on the activity strip); persist the collapsed set in pane state (or
localStorage) so a returning viewer keeps their layout.

---

### P3 — Quick-launcher rows with live counts

**What it does:** the Overview panel opens with rows at the top — Review (shows total
lines added/deleted), Files, Terminal, Plugins — each a one-click jump to the matching
tab/panel (<https://antigravity.google/docs/side-panel/>; also the codelab's Overview
walkthrough,
<https://codelabs.developers.google.com/getting-started-google-antigravity>).

**Verdict: ADAPT.** We have no Review/Files/Terminal, but two of our tabs and the pending
queue are exactly "one-click destinations worth a count". **Concrete change (shell):**
replace the static substatus sentence with a 3-row Overview block above the stage:
`Board · N posts · U unread` (opens Board, jumps to divider), `Members · A active /
W waiting` (opens Members, "needs attention" first), `Deliveries · Q queued` (filters
Members to targets with `pending`). Each row gets a trailing count and is keyboard
reachable.

---

### P4 — Per-turn "Worked for" step expansion

**What it does:** as the conversation progresses the Agent side panel shows the agent's
work for each turn; expanding **"Worked for"** reveals the individual steps, followed by
the reply and a files-changed summary
(<https://antigravity.google/docs/ide/agent-side-panel/>).

**Verdict: ADOPT.** Our `/board` response already contains a monotonic `events` feed
(`id, member, kind, detail, created_at`) that currently only drives the 8-line activity
strip and animations; the per-member history is invisible where users look (Board posts,
member rows). **Concrete change (Members row + Board post):** add a collapsed
`Worked for · N steps` toggle on each member row listing that member's events since its
previous post (wake/steer/dispatch/land/state), in time order with clock times; same
toggle on a post can show events between the previous post and this one. Collapsed by
default; no new API field.

---

### P5 — Review bar with Accept all / Reject all and inline accept/reject

**What it does:** while edits await review, a bar above the prompt ("1 File With
Changes") lists each edited file with **Reject all / Accept all**, and edits are
highlighted inline in the editor with per-change Accept/Reject
(<https://antigravity.google/docs/ide/agent-side-panel/>;
<https://antigravity.google/docs/ide/review-changes-editor/>). The App's Review pane
shows the diffs file-by-file (<https://antigravity.google/docs/review-changes/>).

**Verdict: NOT-APPLICABLE.** The pane is strictly read-only (read-only `swarm.db`, no
write API, no editor surface); Accept/Reject would be false affordances. The only honest
residue of this pattern is **read-only provenance**: show a member's `worktree`/`branch`
as a display chip (see P9) and never render action buttons the backend cannot honour.

---

### P6 — Scoped review filters and "review a single turn"

**What it does:** the Review pane's scope menu switches between Uncommitted, Branch and
Agent Edits, and "Review a single turn" filters the pane to one turn's changes with a
**Clear filter (X)** chip next to the prompt
(<https://antigravity.google/docs/review-changes/>).

**Verdict: ADAPT.** Our Board filter is two bare text inputs (`Search posts…`,
`Member…`) — slow on touch and unclear about scope. **Concrete change (Board controls):**
keep one search input, then replace the free-text Member box with scope chips:
`Unread`, `Coordinator`, and one removable chip per selected member (`@pane ×`); show a
"Clear filters ×" affordance when any chip is active. Clicking a post's author/recipient
chip toggles that member scope. All filters already exist in `deriveBoardView`
(`search`, `member`, `lastViewedSeq`).

---

### P7 — Search & command palette, find-in-view

**What it does:** `Cmd/Ctrl+K` searches past conversations in full text (title, project,
prompts, responses) with categories Conversations/Files/Projects/Commands; the palette
filters `Only Unread`, `Only Archived`, sorts Last Updated / Last Prompt, and result rows
show a highlighted snippet (<https://antigravity.google/docs/search/>). `Cmd/Ctrl+F`
opens a find bar on the focused view that shows "1 of 2" matches with skip next/previous
(<https://antigravity.google/docs/search/>). Shortcuts are listed in Settings > Shortcuts
and the cheat sheet (<https://antigravity.google/docs/cheatsheet/>).

**Verdict: ADOPT.** Our pane has no keyboard shortcuts and no match feedback. **Concrete
change (shell + Board):** pane-scoped key handler — `Cmd/Ctrl+K` (and `Cmd/Ctrl+F` while
the pane is focused) focuses `.hs-swarm-input`; typing filters as today, and a match
counter `1 of N` with `Enter`/`Shift+Enter` jumps between matching posts; highlight the
matched substring in `PostBody`; add `1/2/3` (or `B/M/G`) tab shortcuts, `F` follow,
`Esc` clear filter; list these in a `?` help popover. Respect editable targets (do not
swallow keys while the search input is focused).

---

### P8 — Split view and maximized side panel

**What it does:** windows split into two conversations (Split Right / Split Down,
`Cmd/Ctrl+D`, `Cmd/Ctrl+Shift+D`); the side panel maximizes over the conversation
(`Cmd/Ctrl+Shift+M`) with a floating composer pill; in narrow panes the pane toolbar only
appears on hover (<https://antigravity.google/docs/side-panel/>; shortcut list also in
<https://antigravity.google/docs/cheatsheet/>).

**Verdict: NOT-APPLICABLE (split) / ADAPT (maximize).** Splitting is host layout — the
plugin registers one right-hand pane at `width: '320px'` and cannot open a second
conversation. Pane-local **focus mode** is feasible and useful: **Concrete change
(shell):** a "Focus" button that toggles a pane class hiding the stage and activity strip
so Board/Members/Graph get the full height; label the button and keep the stage
restorable. Do not attempt to move or resize the host pane.

---

### P9 — Per-conversation worktree choice (Local vs New worktree)

**What it does:** when starting a conversation you choose **Local mode** (edit directly)
or **New worktree mode** (isolated Git worktree so parallel agents do not collide)
(<https://antigravity.google/docs/projects/>; also the codelab,
<https://codelabs.developers.google.com/getting-started-google-antigravity>).

**Verdict: ADAPT.** Read-only: we cannot create or merge worktrees from the pane, but the
roster already carries `worktree` (`share|branch`) and `branch` (exposed by `/swarm status`).
**Concrete change (Members + Board meta):** show a `branch: <name>` chip on each member
row (tooltip: "isolated worktree; land via coordinator") and a small `wt` badge on that
member's posts; optionally a "branch workers" filter chip. Display only — no land/kill
buttons.

---

### P10 — Composer context grammar (`@`, `/`, `+`, model picker, pills)

**What it does:** in the prompt input, `@` mentions files/folders/rules/past
conversations (fuzzy match, rendered as chips with icon + name), `/` runs actions, `+`
adds files/folders/context, and a picker selects the model; drag-drop attaches files and
`@terminal` / `Cmd/Ctrl+L` attaches terminal output as clickable pills
(<https://antigravity.google/docs/ide/agent-side-panel/>;
<https://antigravity.google/docs/at-mentions/>; codelab
<https://codelabs.developers.google.com/getting-started-google-antigravity>).

**Verdict: NOT-APPLICABLE for the composer, ADAPT for the chip grammar.** The pane has no
prompt box (read-only observer). But our mention chips are inert `<span>`s while
Antigravity's are interactive, typed chips. **Concrete change (Board + Members + Graph):**
make every `@name` mention chip a button that sets the member filter / opens the member
row; distinguish chip types with icon + colour using existing `mention_targets`
(member / unborn / broadcast / token); show the member's `model` as a muted chip (already
rendered in Members — re-use it in post meta tooltips). No `@`/`/`/`+` input widgets.

---

### P11 — Artifacts: review deliverables at milestones, not every step

**What it does:** artifacts are structured deliverables — implementation plan,
walkthrough, diffs, diagrams, browser recordings — reviewed at milestones in a side-panel
tab with inline comments; the point is asynchronous collaboration without watching every
tool call (<https://antigravity.google/docs/artifacts/>; codelab §8,
<https://codelabs.developers.google.com/getting-started-google-antigravity>).

**Verdict: ADOPT.** A swarm's deliverables already exist as board posts: the
coordinator's task/plan and the `@verifier`'s latest report/verdict. They are buried in
the chronological feed. **Concrete change (Board top / Overview):** a pinned
**Deliverables** card above the feed with two rows — `Task` (the swarm task from
`data.swarm.task`, expandable) and `Latest verifier report` (newest post whose author is a
`verifier` role, or containing the latest `@verifier` mention) — each row jumps to the
post and selects it. Read-only: no comment/approve buttons.

---

### P12 — Antigravity's own Swarm pane grammar (parity target)

**What it does:** the Swarm pane opens beside the conversation and follows the viewed
coordinator/worker conversation; header shows the swarm title and a **Live** indicator;
tabs are **Board** (sender, recipients, number, time; posts below a **New** divider;
**Search and Filters**; **Follow** toggle), **Members** (coordinator, then Active and
Standing by, removed workers in a collapsible **Retired** group; each row shows status,
model ID, latest post number and current/last work; click a member to open its
conversation) and **Graph** (arrows weighted by post count; replay controls step/play
from first to latest, and **Live** returns to current state)
(<https://antigravity.google/docs/swarm/>).

**Verdict: ADOPT (gap-closing parity).** Our pane matches the surface (including the
Graph's replay transport and its existing `Live` button) but not the interaction.
**Concrete changes (shell + Members):** (a) promote the existing motion label
(`live`/`idle`/`reduced motion`) to a `Live` / `Replay` pill beside the swarm title,
driven by `replay.mode`; (b) Members rows become buttons that select the member filter
and switch to Board with that member pinned; (c) make the Retired group collapsible (it
is currently a plain group); (d) keep the existing New divider, Follow, Live button and
member fields — they already match the reference.

---

### P13 — Tabbed work surface with predictable tab behaviour

**What it does:** outputs open as side-panel tabs with preview tabs (italic name,
replaced by the next opened file; double-click pins), `Ctrl+Tab` / `Ctrl+Shift+Tab`
cycles tabs, closed tabs reopen with `Cmd/Ctrl+Shift+T`, and `Maximize Pane`
(`Cmd/Ctrl+Shift+M`) slides the panel over the conversation
(<https://antigravity.google/docs/side-panel/>).

**Verdict: ADAPT.** Our three tabs are fixed; we do not need preview tabs. **Concrete
change (shell):** add `Ctrl/Cmd+Tab` and `Ctrl/Cmd+Shift+Tab` cycling across
Board → Members → Graph (wrap-around, `role="tablist"` already present), remember the
last active tab for the next pane open, and keep tab-switch state (search, filter,
scroll) intact when cycling.

---

### P14 — Voice dictation and voice mode

**What it does:** microphone dictation in the chat input on local desktop sessions
(<https://antigravity.google/docs/ide/agent-side-panel/>), and a two-way "Start Voice
mode" in an empty message box
(<https://antigravity.google/docs/features/>).

**Verdict: NOT-APPLICABLE.** No prompt input in a read-only observer pane; voice is a
host/chat-surface concern, and the Desktop SDK exposes no dictated-input contract for a
pane. Anything resembling a mic button here would be a dead control.

---

### P15 — Status-grouped sidebar, pinning and "Scroll to Top"

**What it does:** the App left sidebar groups threads by status and offers Customize
Sidebar (Auto Pin, sorting, activity filters)
(<https://antigravity.google/docs/features/>); long threads get a conversation
navigator with chapter titles and a **Scroll to Top** button (same page).

**Verdict: ADAPT.** No thread list here — members *are* the threads. **Concrete change
(Members + Board):** order groups `Needs attention → Coordinator → Active → Standing by
→ Retired` with "needs attention" auto-pinned (unread/queued/stalled); add a small
"Scroll to newest" button on the Board (the inverse of Antigravity's Scroll to Top) that
jumps to the newest post and re-enables Follow when the user is scrolled away.

---

## 3. Mapping matrix — where each verdict lands

| Pattern | Verdict | Our shell | Board | Members | Graph | Stage |
|---|---|---|---|---|---|---|
| P1 Inbox triage | ADAPT | attention band | jump to divider | waiting filter | — | — |
| P2 Overview sections | ADOPT | — | — | collapse + See all | — | — |
| P3 launcher rows | ADAPT | 3-row overview + counts | open/unread | open/counts | — | — |
| P4 Worked for | ADOPT | — | per-post steps | per-member steps | — | — |
| P5 Accept/Reject | NOT-APPLICABLE | — | — | branch chip only | — | — |
| P6 scoped filters | ADAPT | — | scope chips | — | — | — |
| P7 search/palette | ADOPT | shortcuts + help | ⌘K focus, match nav | — | tab keys | — |
| P8 split/maximize | NOT-APPLICABLE / ADAPT | Focus toggle | — | — | — | hide/show |
| P9 worktree mode | ADAPT | — | wt badge | branch chip | — | — |
| P10 composer grammar | N/A / ADAPT | — | clickable chips | model chip | node click | — |
| P11 artifacts | ADOPT | — | pinned Deliverables | — | — | — |
| P12 Swarm pane parity | ADOPT | Live/Replay pill | — | clickable rows, Retired collapse | — | — |
| P13 tab behaviour | ADAPT | Ctrl+Tab, persist | state kept | state kept | state kept | — |
| P14 voice | NOT-APPLICABLE | — | — | — | — | — |
| P15 sidebar grouping | ADAPT | — | Scroll to newest | pin needs-attention | — | — |

---

## 4. Ranked Top 5 highest-impact improvements for our pane

Ranked by user-visible benefit per unit of change; all five are pane-local
(`desktop/plugin.js`), read-only, and use fields `/board` already returns — no backend or
SDK change. Effort hints: S (<½ day), M (~1 day), L (>1 day) for the implementing owner.

1. **Needs-attention triage band (P1 + P12)** — *Impact: high · Effort: S.*
   Today the shell only says `N active · N waiting · idle`
   (<https://antigravity.google/docs/swarm/> defines Active/Waiting/Killed; the Inbox
   triage idea is described in the community guide,
   <https://betterstack.com/community/guides/ai/antigravity-ai-ide/>). Add a tappable
   band under the header: unread count (from `lastViewedSeq` vs newest seq), queued
   deliveries (`pending`/`pending_deliveries`), stalled `@monitor` posts, and waiting
   members. It answers "does anything need me right now?" in one glance and gives the
   three tabs a shared entry point.

2. **Overview quick-launcher rows replacing static status text (P3 + P2)** — *Impact:
   high · Effort: S–M.* Antigravity opens its Overview panel with count-bearing launcher
   rows (<https://antigravity.google/docs/side-panel/>). Convert our static substatus
   line into up to three jump rows (`Board · 42 posts · 6 unread`, `Members · 2 active ·
   3 waiting`, `Deliveries · 4 queued`) and make every section title collapsible with a
   4-item cap + See all. This makes the fixed chrome (which currently never shrinks) earn
   its height.

3. **Clickable cross-links between tabs (P10 + P12 + P6)** — *Impact: high · Effort: M.*
   Antigravity's Swarm Members rows open the member's conversation, and mentions are
   typed chips (<https://antigravity.google/docs/swarm/>,
   <https://antigravity.google/docs/at-mentions/>). Make member rows, post mention
   chips, and graph nodes all select the same member filter and jump to the matching
   Board post; make "Clear filter ×" visible. This converts three disconnected views
   into one navigable model and removes the free-text `Member…` box as the only way to
   isolate a member.

4. **Per-member "Worked for" event trail (P4)** — *Impact: medium-high · Effort: M.*
   Antigravity expands each turn's "Worked for" into its steps
   (<https://antigravity.google/docs/ide/agent-side-panel/>). Our `events` feed already
   has per-member wake/steer/dispatch/land/state rows; render them as a collapsed
   `Worked for · N steps` toggle on Member rows (and optionally per Board post). This
   shows *how* agents interacted in place, not only as motion on the stage — the
   original user complaint.

5. **Pinned Deliverables card: task + latest verifier report (P11 + P12)** — *Impact:
   medium-high · Effort: S–M.* Artifacts are the reviewable milestones
   (<https://antigravity.google/docs/artifacts/>) and the Swarm pane pins the swarm's
   identity in its header (<https://antigravity.google/docs/swarm/>). Pin a compact
   card at the top of the Board with `Task` (from `swarm.task`) and `Latest verifier
   report` (newest post from a member whose `role == "verifier"`), each jumping to its
   post. A viewer opening a busy swarm immediately sees what was asked and the latest
   independent verdict.

**Honourable mentions (next wave):** scope-filter chips + `⌘K` search with match
counter (P6/P7), `Ctrl+Tab` tab cycling (P13), collapsible Retired group and a header
Live/Replay pill (P12), branch chips on Members (P9), pane-local Focus toggle (P8).

---

## 5. What NOT to copy (false-affordance guard)

- **Accept/Reject review controls** — require a write path and an editor surface
  (<https://antigravity.google/docs/ide/agent-side-panel/>,
  <https://antigravity.google/docs/ide/review-changes-editor/>); our backend is
  `mode=ro` by contract. Show diffs/provenance only if a read-only field exists; never
  render action buttons that cannot succeed.
- **Prompt composer (`@` / `/` / `+` / model picker / voice)** — the pane is an
  observer, not a chat surface
  (<https://antigravity.google/docs/ide/agent-side-panel/>,
  <https://antigravity.google/docs/at-mentions/>).
- **Split view / second pane** — host layout owns that; the plugin registers a single
  right pane at 320px (<https://antigravity.google/docs/side-panel/>).
- **Background-task Cancel / Stop subagent** — requires control seams; read-only pane
  shows state, the coordinator owns control
  (<https://antigravity.google/docs/side-panel/>).

---

## 6. Sources

Official (fetched 2026-12-29, read as text):
- <https://antigravity.google/docs/ide/agent-side-panel/>
- <https://antigravity.google/docs/ide/review-changes-editor/>
- <https://antigravity.google/docs/side-panel/>
- <https://antigravity.google/docs/swarm/>
- <https://antigravity.google/docs/review-changes/>
- <https://antigravity.google/docs/search/>
- <https://antigravity.google/docs/at-mentions/>
- <https://antigravity.google/docs/projects/>
- <https://antigravity.google/docs/artifacts/>
- <https://antigravity.google/docs/features/>
- <https://antigravity.google/docs/subagents/>
- <https://antigravity.google/docs/cheatsheet/>
- <https://codelabs.developers.google.com/getting-started-google-antigravity>

Community guides (clearly secondary; used only where labelled **[community]**):
- <https://atamel.dev/posts/2026/01-19_parallel_agents_antigravity/>
- <https://betterstack.com/community/guides/ai/antigravity-ai-ide/>

Internal baselines: `desktop/plugin.js` (2414 lines, read end-to-end),
`dashboard/plugin_api.py` (`/board` response surface), `docs/eval-2026-12-29/`,
`docs/prior-art-swarm-board.md`.
