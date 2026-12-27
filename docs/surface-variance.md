# C3 — surface variance observations

Hermes v1.1.1 delegates differently per surface (`tools/delegate_task_tool.py`
`_DESCRIPTION_DELIVERY`, `agent/subagents/continuation.py` `_refusal`):

- **Interactive top-level chats** (classic CLI, TUI, Desktop, a gateway chat):
  `delegate_task` runs in the background; the tool returns a dispatch handle
  (`status: dispatched`, `subagent_ids`) and child results re-enter the chat as
  a new message. This is the surface where "waiting workers sleep at zero token
  cost" holds: a finished child is idle, its conversation is retained, and
  `action=continue` wakes it.
- **One-shot / cron / inline gateway (`delegation.gateway_mode`)** sessions:
  `delegate_task` joins inline and blocks the call until children finish; the
  result JSON has `results` plus a `note`; `action=continue` is refused
  ("action='continue' is unavailable in one-shot sessions").

## What was observed on the real v1.1.1 runtime

| Surface | Observation |
|---|---|
| interactive classic CLI (`hermes chat --cli`, real PTY) | `/swarm <task>` injected the coordinator turn **only after** `plugins.entries.hermes-swarm.allow_gateway_injection: true` was set; children dispatched in background; a finished `@verifier` was woken with `continue` (see docs/demo-transcript.md) |
| interactive classic CLI, injection flag missing | command ran, `ctx.session.inject` returned `False`; host log: `inject_message: gateway injection denied for plugin hermes-swarm; set plugins.entries.hermes-swarm.allow_gateway_injection: true to allow it` |
| one-shot `hermes -z "/swarm <task>"` | command ran and returned `Swarm … started. Coordinator turn NOT queued.` — a one-shot session has no next user turn, so the command cannot turn it into a coordinator. Spawn-capable one-shot use requires the model to call `swarm_dispatch` itself with an existing `/swarm` state |
| synthetic TestHost | both response shapes are parsed: `mode: background` and `mode: inline` (`DispatchAndHookTests.test_inline_spawn_reports_inline_mode`) |

## Consequences disclosed in the README

- `/swarm <task>` needs `allow_gateway_injection: true` on gateway-backed
  surfaces (TUI/Desktop/classic CLI attached to a gateway) to inject the
  coordinator turn.
- On inline surfaces `swarm_dispatch` joins; there is no wake-after-finish.
  `swarm_relay` will record `relay:continue_failed` with the host's refusal
  instead of pretending a wake happened.
- "Zero token cost while waiting" is about **idle (finished) children only**.
  An active worker is a full agent session and the coordinator is too.
