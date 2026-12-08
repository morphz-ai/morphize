"""Morphize ContextEngine and MemoryProvider plugin entrypoints for Hermes Agent.

Note: Keeps ContextEngine / register_context_engine and MemoryProvider /
register_memory_provider explicitly visible within the top bytes so Hermes
Agent's directory plugin scanners discover both capabilities automatically.
"""

from __future__ import annotations

from typing import Any, Optional

from .config import MorphizeHermesConfig, resolve_config
from .context_engine import MorphizeContextEngine
from .memory_provider import MorphizeMemoryProvider

ContextEngine = MorphizeContextEngine
MemoryProvider = MorphizeMemoryProvider

__version__ = "0.1.0"

__all__ = [
    "ContextEngine",
    "MemoryProvider",
    "MorphizeContextEngine",
    "MorphizeHermesConfig",
    "MorphizeMemoryProvider",
    "__version__",
    "register",
    "register_memory",
]


def register_memory(ctx: Any, *, config: Optional[MorphizeHermesConfig] = None) -> MorphizeMemoryProvider:
    """Register a fresh MorphizeMemoryProvider instance for Hermes memory discovery."""
    provider = MorphizeMemoryProvider(config or resolve_config())
    if hasattr(ctx, "register_memory_provider"):
        ctx.register_memory_provider(provider)
    return provider


def register(ctx: Any, *, config: Optional[MorphizeHermesConfig] = None) -> None:
    """Hermes Agent directory plugin entrypoint for ContextEngine and/or MemoryProvider."""
    resolved = config or resolve_config()

    if hasattr(ctx, "register_context_engine"):
        engine = MorphizeContextEngine(resolved)
        ctx.register_context_engine(engine)

        if hasattr(ctx, "register_hook"):
            ctx.register_hook("pre_tool_call", engine.check_pre_tool_call)

        if hasattr(ctx, "register_command"):
            ctx.register_command(
                "morphize",
                engine.handle_command,
                description="Inspect and control Morphize Context & Memory limits.",
                args_hint="[status | <limit> | auto | inspect | recall <query>]",
            )

    if hasattr(ctx, "register_memory_provider"):
        ctx.register_memory_provider(MorphizeMemoryProvider(resolved))
