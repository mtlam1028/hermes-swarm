# Feasibility matrix — Antigravity-style interactions in the Hermes Desktop swarm panel

Author: @feasibility (hermes-swarm UX study, wave 1). Status: **study only** — no source, backend, live-install or DB change was made.
Scope: the opt-in Desktop pane (`desktop/plugin.js`, v0.4.0, single ES module) and its read-only backend
(`dashboard/plugin_api.py`, one route `GET /api/plugins/hermes-swarm/board`).

Verdict legend: **YES** = doable today with only pane-side code, on the documented public SDK + the current
`/board` payload. **PARTIAL** = a real SDK door or data field exists, but at least one concrete seam is missing
(additive read field, route, or SDK export) — named below. **NO** = no supported door at all under the current
constraints (read-only backend, public SDK only).

---

## 1. What "public SDK" actually is here (verified)

The Desktop ships `@hermes/plugin-sdk` as a TypeScript barrel, `/opt/hermes/apps/desktop/src/sdk/index.ts`
(1977 lines). Runtime-loaded (disk) plugins get the **same** object: `sdk/runtime.ts` builds an import-map shim
that re-exports *every* named export of that namespace, and `contrib/runtime-loader.ts:513` registers the plugin
through `createPluginContext(...)` — the identical `PluginContext` bundled plugins receive. So the pane may use
anything the barrel exports (`host`, SDK UI components, `useQuery`, `atom`, `ROUTES_AREA`, …), subject only to the
no-JSX / no-DOM-patching / no-eval rules.

Doors the pane can call today (file:line = definition):

| Door | Signature / shape | Source |
|---|---|---|
| `host.openSession` | `(storedSessionId: string, options?: PluginOpenSessionOptions) => Promise<void>`; `intent?: 'in-place'\|'main'\|'stack'\|'tab'\|'window'`, `profile`, `route`, `tabTitle`, `awaitHydration` | `sdk/index.ts:777`, options `:216`; intents `app/open-session.ts:40` |
| `host.request` | `<T>(method: string, params?, timeoutMs?) => Promise<T>` — gateway JSON-RPC | `sdk/index.ts:1401` |
| `host.notify` / `host.notifyError` | in-app toast `{ kind, message }` | `sdk/index.ts:563` |
| `host.navigate` | `(path: string)` — writes `location.hash` + `syncWorkspaceRoute` | `sdk/index.ts:579` |
| `host.openWorkspace` | `(id, { render, title?, surface?: 'tool-panel'\|'workspace', dock?, onClose? }) => () => void` | `sdk/index.ts:1125`, type `contrib/types.ts:54` |
| `host.revealPane` / `paneVisibility` / `undismissPane` | pane id is `<pluginId>:<paneId>` (e.g. `hermes-swarm:pane`) | `sdk/index.ts:1227 / 1206 / 1215` |
| `host.composer.*` | `getDraft / setDraft(sessionId, text) / insertText(sessionId, text, { mode }) / submit / focus` | `sdk/index.ts:1422`, `sdk/composer.ts` |
| `host.listPersistedSessions` | `(route, { profile, limit }) => PaginatedSessions` | `sdk/index.ts:1325` (query is hard-coded, `:1341-1348`) |
| `host.onEvent` | `(type, listener)` gateway event tap, `'*'` = all | `sdk/index.ts:1244`, `contrib/events.ts` |
| `ctx.rest` | `(path, { method?, body?, upload?, timeoutMs? })` — namespace `/api/plugins/<id>` | `contrib/plugin.ts:162`, `api/plugins.ts:76` |
| `ctx.socket` | `(path, onMessage) => disposer` — live WebSocket twin of `ctx.rest`, auto-reconnect, OAuth-remote no-op | `contrib/plugin.ts:167`, `api/plugins.ts:191` |
| `ctx.os.notify` | `{ title, body?, silent?, icon?, activate?: HermesOpenTarget, onActivate?, actions?: [{id,label,activate?,onAction?}] }` | `contrib/plugin.ts:75`, type `store/native-notifications.ts:427` |
| `ctx.storage` | namespaced JSON persistence (`hermes.plugin.<id>.*`) | `contrib/plugin.ts:192` |
| `ctx.onDispose / setTimeout / setInterval / addEventListener / onEvent` | plugin-lifetime-scoped; retired on unload | `contrib/plugin.ts:131-160` |
| Export areas | `PANES_AREA`, `STATUSBAR_AREAS`, `ROUTES_AREA` + `RouteContribution`, `SIDEBAR_NAV_AREA`, `PALETTE_AREA`, `KEYBINDS_AREA` | `sdk/areas.ts:5-6`, `sdk/index.ts:1510/1547/1548/1793` |
| Export UI | `Tabs`, `TabsList`, `TabsTrigger`, `SearchField`, `ScrollArea`, `FadeScroll`, `Badge`, `Button`, `EmptyState`, `Tooltip`, `Popover`, `Streamdown`, `Codicon`, `useQuery` (`:1967`) … | `sdk/index.ts:1597-1851` |

Backend / gateway surfaces that matter (all reachable from the pane today, no new SDK needed):

- `/board` payload (`dashboard/plugin_api.py:387` → `_board_impl`): `available, swarms`, `swarm` (`id, task, status, conv_key, session_id, created_at, updated_at`), `posts`, `roster`, `mentions`, `events`, `pending`, `pending_deliveries`, `reserved_names`, `mention_targets`.
  - `roster` SELECT (`plugin_api.py:327`) = `name, role, state, grp, model_pin, worktree_mode, branch, hop_depth, brief, owns, avoid, done_when`.
  - `posts` = `seq, author, text, mentions[], hop_depth, created_at`. `events` = `id, member, kind, detail, created_at` (cursorable by monotonic `id`). `pending` = `target, kind, queued_at`.
- Gateway JSON-RPC via `host.request` (`tui_gateway/methods_*.py`): `subagent.list / roster / tail / steer / interrupt`, `session.list / history / resume`, `slash.exec` (`methods_tools.py:1064`), `command.dispatch`, `file.attach` (`methods_prompt.py:1262`). **No** session-search RPC exists.
- Core REST that exists but is **not** reachable from a plugin: `/api/sessions/search?q=` (FTS5 over message bodies) lives on `search_router` in `hermes_cli/web_routers/sessions.py`, wrapped by `api/sessions.ts:661 searchSessions` — **not exported** by the SDK barrel. `/api/profiles/sessions` accepts `search=` (`web_routers/profiles.py:822`) but `host.listPersistedSessions` never passes it.

Current pane behaviour that the matrix is anchored to: one pane contribution (`desktop/plugin.js:2406-2411`,
`id:'pane'`, `area:'panes'`, `placement:'right'`, `width:'320px'`), one `ctx.rest` client (`:2404`), a fixed
`POLL_MS = 2000` (`:454`) loop (`:2221-2259`) that requests `/board?since=<seq>&limit=…` (`:2226-2227`), a single
`host.notify` at registration (`:2405`). No `host.openSession`, no `host.composer`, no `ctx.socket`, no `ctx.storage`,
no `swarm=` parameter anywhere (no swarm switcher), no `swarms[]` usage.

---

## 2. The matrix (13 candidate interactions)

| # | Antigravity-style interaction | Verdict today | Public API / code path it would use | Missing seam (exact) | SDK-legal fallback (no new seam) |
|---|---|---|---|---|---|
| 1 | **Open/focus a specific member's conversation** | **PARTIAL** | `host.openSession(childSessionId, { intent: 'tab', profile, awaitHydration: true })` (`sdk/index.ts:777,216`); id from `members.child_session_id` (`hermes_swarm/board.py:97`) | `/board` roster omits `child_session_id` and `subagent_id` — SELECT at `plugin_api.py:327`; ids are real (`20261229_075619_11052e`, verified in `state.db.sessions` + `swarm.db.members`) | Focus the **parent** conversation instead: `host.openSession(data.swarm.session_id, { intent: 'tab' })` — `swarm.session_id` *is* exposed (`plugin_api.py:294`). Member row falls back to a copyable id chip. |
| 2 | **Focus the swarm's coordinator chat** (the task thread) | **YES** | `host.openSession(data.swarm.session_id, { intent: 'tab', profile })` | — (`session_id` present in the current payload) | — |
| 3 | **Cross-task navigation: swarm switcher** (Agent Manager task list) | **PARTIAL** | `/board?swarm=<id>` accepted (`plugin_api.py:387`); `swarms[]` already in every response (`:294`), so a dropdown needs no new endpoint — only one extra request per switch | Pane ignores `swarms[]` and never passes `swarm=` (`desktop/plugin.js:2226`); nothing server-side is missing | Client-only change: header select → refetch with `swarm=`; `seq`-cursor merge must reset when `swarm.id` changes (`:2229` already detects a different swarm). |
| 4 | **Inbox across swarms / unread attention** (Agent Manager inbox) | **PARTIAL** | `posts.mentions[]`, `mention_targets{}`, `pending[]`, `swarms[]` + `ctx.storage` for local read marks; or `STATUSBAR_AREAS.right` badge (kanban precedent `plugins/kanban/plugin.tsx:118`) | No server-side read/unread or "addressed to me" state (`posts` has no read column); no cross-swarm query — an inbox needs N `GET /board?swarm=…` fan-out, and `limit` is per swarm | Fan-out on a slow timer (e.g. 15-30 s) over the ≤20 swarms in `swarms[]`, cache in `ctx.storage`; today the pane can already derive "mentions @user/@coordinator" for the **current** swarm only. |
| 5 | **Threaded replies / reply-to-post navigation** | **NO** | — | `posts` schema has `seq, author, text, mentions, hop_depth, created_at` only — no `parent_seq`/`reply_to` (`board.py:104`); `/board` `posts` SELECT mirrors that (`plugin_api.py:309`) | Reconstruct "threads" from mention edges client-side (author → recipient) and filter by author/target — the existing member filter is already this. A per-post "context" action can open the author's conversation (row 1/2 caveats). |
| 6 | **Review a diff, accept / reject per file** | **NO** | — (no diff payload; no accept/reject verb) | (a) No diff content anywhere in `/board` or `swarm.db` — only `worktree_mode, branch` are exposed (`plugin_api.py:327`); `worktree_path, base_branch` exist in `members` but are not selected. (b) Accept = `/swarm land <name>` (`hermes_swarm/commands.py:302`), reject = `/swarm kill` — human-gated slash commands, no RPC/verb for a pane, and the backend is `mode=ro` (`plugin_api.py:173`). (c) Core's `review` pane is not a plugin-reachable surface (no SDK export mentions review/diff) | Show `branch` + a **copyable** `/swarm land @name` command (`ctx.os.writeClipboard`) and `ctx.os.revealPath(worktree_path)` once `worktree_path` is exposed (additive field). Do not add an accept button: it would bypass the user gate and the read-only contract. |
| 7 | **Server push** (live feed) vs 2 s polling | **PARTIAL** | `ctx.socket('/events?since=<cursor>', cb)` (`contrib/plugin.ts:167`; `api/plugins.ts:191`) + a `@router.websocket("/events")` route in `plugin_api.py`; WebSocket upgrades to `/api/plugins/<id>/…` are already gated (`web_server_dashboard.py:1130 PluginApiWebSocketGate`, router dependency reaches `@router.websocket`) | `plugin_api.py` has exactly one route — `GET /board` (`:387`); there is no `/events` and the DB helper opens/closes a ro connection per request (`:173`). Alternative push path without a socket: `hermes_cli.plugin_events.broadcast_plugin_event("hermes-swarm", …)` from the **writer** side (`hermes_swarm/tools.py`) consumed by `host.onEvent('plugin.hermes-swarm.…')` — also a source edit | Keep the 2 s poll as the baseline (it is the documented fallback for `ctx.socket` anyway: "treat it as an accelerator over your polling, never a replacement"). Exact blueprint exists: kanban's `_EventTail` + `@router.websocket("/events")` with 0.3 s SQLite tail (`/opt/hermes/plugins/kanban/dashboard/plugin_api.py:1817-1922`) and `bindApi(ctx.rest, ctx.storage, ctx.socket, …)` in `plugins/kanban/plugin.tsx:90`. Swarm's `events.id` / `posts.seq` are already monotonic cursors. |
| 8 | **Deep link to the board / to a post** | **PARTIAL** | `hermes://open/hermes-swarm?swarm=<id>&post=<seq>` (or `{ path:'/hermes-swarm', params }`) → `normalizeHermesOpenString` (`lib/hermes-open-target.ts`) → `/hermes-swarm`; page needs a `ROUTES_AREA` route (`sdk/index.ts:1547`, `RouteContribution.path`, single segment) | No such route is registered today — the plugin registers only a `panes` contribution (`:2406`); `ROUTES_AREA` and `host.navigate` are unused. Also no SDK hook to read query params (`useSearchParams` is not exported): the page must read `window.location.hash` and re-read on `hashchange` via `ctx.addEventListener(window, 'hashchange', …)` | Deep link **to the pane**: `host.revealPane('hermes-swarm:pane')` (`sdk/index.ts:1227`); from a notification's `onActivate` callback. In-app toast `host.notify({kind:'info', message})` works today. |
| 9 | **Deep link / notification to a bound kanban card** | **NO** | — | `swarms.card_id` / `board_slug` exist (`hermes_swarm/board.py:141-142`) but `/board` selects neither (`plugin_api.py:294`); kanban's board/card selection lives in its own `ctx.storage` key `boardSlug` (`plugins/kanban/api.ts:99,445`) and its route `/kanban` takes no params (`app/routes.ts:111` "One segment; no params") — so no URL can address a card | `host.navigate('/kanban')` opens the board (kanban does this from a statusbar pill, `plugins/kanban/plugin.tsx:73`); put `card_id` on the clipboard and let the user paste it. |
| 10 | **Split view / multiple panes** (stage beside board, or full-page Agent Manager) | **YES** | Register extra `panes` contributions with distinct ids (`ctx.register({id:'board', area:'panes', …})`) — proven pattern: hermes-bots registers both `'pane'` (left) and `'routines'` (main, `dock:{pane:'workspace',pos:'right'}`, `defaultCollapsed`, `width`) in `plugins/hermes-bots/plugin.tsx:487-597`; or `host.openWorkspace(id, { surface:'workspace'\|'tool-panel', dock, render })` (`sdk/index.ts:1125`, `contrib/types.ts:54`); or a `ROUTES_AREA` page for a full Agent-Manager layout | Nothing in the SDK — only pane-side code. (Pane can also split internally with CSS, no new contribution.) | Today: keep the single 320 px pane; widen it via `data.width` or move a detail view into `host.openWorkspace`. |
| 11 | **Attach context to a message** (files / screenshots / post refs) | **PARTIAL** | `host.composer.setDraft(sessionId, text)` / `insertText(sessionId, text, {mode:'block'\|'inline'\|'prefix'})` — `@`-refs and `/` tokens hydrate into chips "exactly like an official paste" (`sdk/composer.ts`); `host.request('file.attach', { session_id, path })` returns `ref_text: '@file:…'` (`methods_prompt.py:1262`) | Target must be a **chat** session id, and nothing can be written to the swarm board: `ctx.rest` supports `method/body` (`api/plugins.ts:76`) but `plugin_api.py` exposes only `GET /board` and opens the DB `mode=ro`. There is no `swarm_post`-equivalent RPC/tool door for the pane | Compose into the coordinator chat: `host.composer.insertText(swarm.session_id, '@file:<path> …')` or insert `/swarm say @<member> …` and let the user press Enter. No silent submit (`submit` exists but would send as the user — gate it behind an explicit click). |
| 12 | **Search across conversations** | **NO** (transcripts) / **PARTIAL** (swarm posts) | In-swarm: current client-side filter already works. Across swarms: N × `/board?swarm=` (see row 4). Transcripts: no door | Core has `GET /api/sessions/search?q=` (FTS5, `web_routers/sessions.py search_router`) and `searchSessions` (`api/sessions.ts:661`) — **not exported by the SDK barrel**; `host.listPersistedSessions` hard-codes its query with no `search` (`sdk/index.ts:1341-1348`) though the endpoint accepts `search=` (`web_routers/profiles.py:822`). Gateway RPC list has no search method | Offer in-pane search over loaded posts (today) and title-only filtering via `listPersistedSessions` (no message-body search). Document the missing seam rather than faking it. |
| 13 | **Reply / post to the board from the pane** (write path) | **NO** | — (writes only exist in `swarm_post` / `/swarm say`) | `plugin_api.py` is read-only by contract (`mode=ro`, `:173`); no POST route, no `swarm_post` RPC. Adding one would break the "read-only backend" hard constraint | Same as row 11: stage `/swarm say @name …` into the composer for the user to send; or copy the text. A `/swarm` slash command is also reachable programmatically via `host.request('slash.exec', { session_id, command })` (`methods_tools.py:1064`) — do **not** use it silently: it mutates swarm state and bypasses the human gate. |

---

## 3. Missing seams, ranked (all additive, none require a new dependency)

| Seam | Where | Change | Unlocks |
|---|---|---|---|
| **S1. Roster ids** | `dashboard/plugin_api.py:327` | add `child_session_id, subagent_id, worktree_path, base_branch` to the roster SELECT (columns already exist, `board.py:97` and `:80-104`) | rows 1, 6 (diff target), "open member chat", "reveal worktree" |
| **S2. `/events` websocket** | `dashboard/plugin_api.py` (new `@router.websocket("/events")`) + `desktop/plugin.js` | kanban's `_EventTail` pattern (`plugins/kanban/dashboard/plugin_api.py:1817`); cursor = `posts.seq` (or `events.id`); ro connection held per socket | row 7 (push), removes 2 s polling from a busy swarm; still read-only |
| **S3. Page route + nav** | `desktop/plugin.js` | `ctx.register({ id:'page', area: ROUTES_AREA, data:{path:'/hermes-swarm'}, render })` (+ optional `SIDEBAR_NAV_AREA`, `PALETTE_AREA`, `KEYBINDS_AREA`, `STATUSBAR_AREAS.right` badge) | rows 8, 10 (full Agent Manager layout), 4 (badge) |
| **S4. Cross-swarm inbox** | new `GET /board/inbox` or `swarms=all` param in `dashboard/plugin_api.py` | one read query over the ≤20 swarms: posts with `mentions` ∋ `user`/`coordinator` + `pending` + last-seen watermark passed by the pane | rows 4, 12 (cross-task) |
| **S5. Swarm card id in payload** | `dashboard/plugin_api.py:294` | add `card_id, board_slug` (already in `swarms`, `board.py:141`) | row 9 (needs a kanban card deep link to be useful; today kanban has none) |
| **S6. Session search for plugins** | SDK barrel (`sdk/index.ts`) — not our repo | export `searchSessions` or add `search` to `listPersistedSessions` | row 12 (transcript search). Upstream request, not a swarm-plugin change. |
| **S7. Query-param reader** | SDK barrel — not our repo | export `useSearchParams`-style hook; today `window.location.hash` + `hashchange` is the workaround | row 8 polish (deep-link land on the exact post) |

Only S1-S5 are inside this repo; S6/S7 are SDK gaps to file as seam issues, not to hack around.

---

## 4. Things this rules out (do not promise them in SPEC-v2)

1. **In-pane approve/reject of worker diffs.** No diff bytes exist in the swarm store; landing is an irreversible
   git merge behind a human gate. A button would need (a) a diff producer (git diff of the worktree), (b) a write
   endpoint, (c) a consent model — three new seams, not one.
2. **Posting replies from the pane** while the backend stays `mode=ro`.
3. **Opening a member's chat by clicking the member**, until `child_session_id` is in `/board`. Also note
   subagent sessions are hidden from the sidebar by default (`tui_gateway/methods_session.py:455` →
   `show_subagent_sessions`, config `sessions.show_subagents`); `host.openSession(id)` by stored id may still
   hydrate one, but that is **runtime-unverified** here (no Electron in this environment) — treat row 1 as
   "SDK-plumbed, needs a 10-minute Desktop smoke test".
4. **Real-time push today** — 2 s polling is what exists; a socket is a backend edit (S2), and `ctx.socket`'s own
   contract says keep polling as the fallback.
5. **A kanban-card deep link** — kanban addresses boards via plugin storage, not the URL.

## 5. What is cheap and purely client-side (safe for the next implementation wave)

Estimated as "pane file only, no backend edit": swarm switcher from `swarms[]` (row 3), coordinator focus
(row 2), OS notification + `revealPane` on new `@user` mentions (row 8 fallback), a second pane or
`host.openWorkspace` detail view (row 10), "attach this post as context" into the coordinator composer (row 11),
copyable `/swarm land` command + branch chip (row 6 fallback), and replacing the hand-rolled `<select>`/buttons
with SDK UI components (`Tabs`, `SearchField`, `ScrollArea`, `Badge`, `Tooltip`) — all exported, no JSX needed
(`jsx()`/`jsxs()` calls), verified reachable at runtime via `sdk/runtime.ts`. `useQuery`/`useQueryClient` (`sdk/index.ts:1967`) let the pane drop its hand-rolled `setInterval` loop for cached, deduped polling.

## 6. Verification log

Inspected (read-only; nothing under `/opt/hermes` or the live installs was modified):

- `/opt/hermes/apps/desktop/src/sdk/index.ts` — host block lines 501-1431; exports; `PluginOpenSessionOptions`.
- `/opt/hermes/apps/desktop/src/sdk/composer.ts`, `sdk/areas.ts`, `sdk/runtime.ts`, `contrib/plugin.ts`,
  `contrib/events.ts`, `contrib/types.ts`, `store/native-notifications.ts:418-442`,
  `lib/hermes-open-target.ts`, `api/plugins.ts:76-260`, `hermes.ts`/`api/sessions.ts:661`.
- `/opt/hermes/apps/desktop/src/plugins/kanban/plugin.tsx`, `kanban/api.ts`, `kanban/board.tsx`;
  `plugins/hermes-bots/plugin.tsx:487-597`; `/opt/hermes/plugins/kanban/dashboard/plugin_api.py:1817-1922`.
- `/opt/hermes/hermes_cli/plugin_events.py`, `web_server_dashboard.py:1096-1150`,
  `web_routers/sessions.py` (`search_router`), `web_routers/profiles.py:679-840`,
  `hermes_cli/session_listing.py:16-46`, `persistence/conversation/sessions.py:136`.
- `/opt/hermes/tui_gateway/methods_subagents.py`, `methods_session.py` (session.list/history),
  `methods_tools.py:1011-1120` (slash.exec), `methods_prompt.py:1262` (file.attach); RPC method-name sweep.
- `/opt/data/hermes-swarm/desktop/plugin.js` (imports, `POLL_MS`, poll effect, registration);
  `dashboard/plugin_api.py` (entire file); `hermes_swarm/board.py` (schema, member/swarm rows);
  `hermes_swarm/commands.py`, `hermes_swarm/tools.py` (land events), `hermes_swarm/worktree.py`.
- Live data, **read-only**: `sqlite3 file:/opt/data/plugin-data/hermes-swarm/swarm.db?mode=ro` — `members`
  columns incl. `child_session_id/subagent_id/worktree_path`; `sqlite3 file:/opt/data/state.db?mode=ro` —
  `sessions` rows for `20261229_075619_11052e` / `…451a28` (`source='subagent'`, `parent_session_id=local-6b51…`,
  message_count 86/26). **No DB was written.**

Limits of this check: no Electron/Desktop window was available, so behaviour that depends on the running app
(`host.openSession` on a `source='subagent'` stored session; `ctx.socket` handshake against this profile; whether
`ROUTES_AREA` pages receive stray query params) is marked unverified rather than claimed. Every API name,
signature and line number above was read from the TypeScript/Python source, not inferred.
