"""Agentic chat capability."""

from __future__ import annotations

from chiron.agents.chat.agentic_pipeline import AgenticChatPipeline
from chiron.core.capability_protocol import TurnCapability
from chiron.core.context import UnifiedContext
from chiron.runtime.bootstrap.builtin_capabilities import builtin_capability_manifest
from chiron.runtime.stream_bus import StreamBus


class ChatCapability(TurnCapability):
    manifest = builtin_capability_manifest("chat")

    async def run(self, context: UnifiedContext, stream: StreamBus) -> None:
        pipeline = AgenticChatPipeline(language=context.language)
        await pipeline.run(context, stream)
