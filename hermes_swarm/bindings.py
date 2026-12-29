"""Plugin declaration wiring: tools, /swarm command, hooks, middleware, setup."""

from __future__ import annotations

import asyncio

from hermes_sdk import Plugin, SetupContext, middleware
from hermes_sdk.hooks import session, subagent

from . import commands, hooks, modelpin, monitor, prompt, runtime as rt, tools


def register(plugin: Plugin) -> None:
    plugin.tool(
        tools.swarm_dispatch,
        summary="Spawn swarm workers with public briefs",
    )
    plugin.tool(
        tools.swarm_post,
        summary="Post to the shared swarm board",
    )
    plugin.tool(
        tools.swarm_read,
        summary="Read the swarm board and roster",
    )
    plugin.tool(
        tools.swarm_relay,
        summary="Deliver queued swarm board mentions",
    )
    plugin.tool(
        tools.swarm_admin,
        summary="Administer the swarm (create/status/kill/stop/land/model/sync)",
    )
    plugin.command(
        "swarm",
        description="Antigravity-style swarm coordinator: /swarm <task>|status|board|add|say|kill|land|stop",
        args_hint="<task>|status|board [N]|add <name> ...|say <@target> <text>|kill <name|all>|land <name>|stop",
        argument_mode="text",
    )(commands.handle_swarm)

    plugin.on(subagent.started)(hooks.on_subagent_started)
    plugin.on(subagent.stopped)(hooks.on_subagent_stopped)
    plugin.on(session.compacted)(hooks.on_session_compacted)

    plugin.middleware(middleware.llm_request)(modelpin.llm_request_handler)

    plugin.system_prompt_section("swarm-protocol", prompt.render)

    @plugin.setup
    def setup(ctx: SetupContext) -> None:
        handle = rt.init_runtime(ctx.services, ctx.plugin_id)
        ctx.on_cleanup(rt.shutdown_runtime)
        if handle.settings.monitor_enabled:
            try:
                asyncio.get_running_loop()
            except RuntimeError:
                # Synchronous activation (e.g. a plain sync test host): the
                # monitor is an asyncio task and needs a running loop.
                handle.board.record_event("", "monitor:skipped", detail="no running event loop")
                return
            ctx.spawn(monitor.monitor_loop(), "hermes-swarm-monitor")
