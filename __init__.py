"""hermes-swarm plugin entry point (Python SDK, Hermes >= 1.1.1)."""

from hermes_sdk import Plugin

from .hermes_swarm import bindings

plugin = Plugin()
bindings.register(plugin)
