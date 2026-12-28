"""@monitor: deterministic stall watch. No model calls, no polling of transcripts.

One asyncio task per activation (SetupContext.spawn). It sleeps, then checks
whether every live member of a running swarm is WAITING and the board has been
quiet past the stall timeout. Only then does it post a public @monitor nudge,
queue a coordinator notify delivery and best-effort inject a coordinator turn.
While progress is being made it stays silent.
"""

from __future__ import annotations

import asyncio
import time

from . import runtime as rt
from . import states

CHECK_INTERVAL_SECONDS = 30.0
NUDGE_COOLDOWN_SECONDS = 300.0


def stall_detected(
    *, last_activity: float | None, now: float, stall_seconds: float,
    live_members: list[dict], swarm_status: str,
) -> bool:
    """Pure stall predicate, unit-testable without a clock or host."""
    if swarm_status != "running":
        return False
    if not live_members:
        return False
    if any(m["state"] == states.ACTIVE for m in live_members):
        return False  # someone is working right now
    if last_activity is None:
        return False
    return (now - last_activity) >= stall_seconds


def monitor_text(swarm_id: str, quiet_minutes: float) -> str:
    return (
        f"@coordinator Stall watch: every member of swarm {swarm_id} has been "
        f"quiet for {quiet_minutes:.0f}+ minutes and the task is not marked done. "
        "Read the board with swarm_read, then wake the member who owns the next "
        "step (swarm_relay) or finish the task."
    )


async def monitor_loop() -> None:
    """Runs until the activation unloads; cancelled cleanly by the host."""
    while True:
        await asyncio.sleep(CHECK_INTERVAL_SECONDS)
        handle = rt.try_runtime()
        if handle is None or not handle.settings.monitor_enabled:
            continue
        try:
            check_swarms(handle)
        except Exception:
            # A monitor failure must never take down the host or the swarm.
            continue


def check_swarms(handle: rt.Runtime, *, now: float | None = None) -> int:
    """Run one deterministic pass; returns the number of nudges posted."""
    with handle.monitor_lock:
        now = time.time() if now is None else now
        stall_seconds = handle.settings.stall_minutes * 60.0
        board = handle.board
        posted = 0
        for swarm in board.running_swarms():
            swarm_id = swarm["id"]
            live = board.live_members(swarm_id)
            last = board.last_post_at(swarm_id)
            if not stall_detected(
                last_activity=last, now=now, stall_seconds=stall_seconds,
                live_members=live, swarm_status=swarm["status"],
            ):
                continue
            last_nudge = handle.last_nudge.get(swarm_id, 0.0)
            if now - last_nudge < NUDGE_COOLDOWN_SECONDS:
                continue
            handle.last_nudge[swarm_id] = now
            quiet_minutes = (now - (last or now)) / 60.0
            seq = board.post(
                swarm_id, "monitor", monitor_text(swarm_id, quiet_minutes),
                mentions=["coordinator"],
            )
            board.record_event(swarm_id, "monitor:nudge", member="monitor", detail=f"post #{seq}")
            board.queue_delivery(
                swarm_id, "coordinator", "notify",
                payload=f"stall nudge #{seq}", post_seq=seq,
            )
            handle.notify_coordinator(
                swarm_id,
                f"[hermes-swarm] @monitor posted stall nudge #{seq} for swarm "
                f"{swarm_id}. Call swarm_read then swarm_relay to resume work.",
            )
            posted += 1
        return posted
