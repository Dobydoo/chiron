"""What a turn needs to know to decide which provider tools it may use.

Deliberately a plain input record, not a protocol every provider must
implement: MCP and CLI apps differ in what their grants are keyed by (tool
names vs. app ids), in what "not ready" means, and in whether preloading is
even meaningful. Forcing one policy interface over both would buy a shared
type and pay for it with per-kind branches hidden inside it. The branches
live in :mod:`chiron.runtime.providers.authorize`, named and readable.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class ToolScope:
    """Identity + per-turn policy inputs for external-provider tools."""


    #: secrets) is addressed by this, and reading it under one identity while


    owner_id: str = ""

    workspace_mcp: frozenset[str] | None = None

    #: workspace; its own configured filter is the authority for its surface,

    is_partner: bool = False
    session_id: str = ""


    caller_whitelist: frozenset[str] | None = None

    #: surface, so provider tools must not be advertised (see ``authorize``).
    exclusive_capability: bool = False


__all__ = ["ToolScope"]
