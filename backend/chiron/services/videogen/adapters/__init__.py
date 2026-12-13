"""Video-generation adapter registry.

Adapters are stateless singletons keyed by the ``adapter`` field on the resolved
config. The async-task adapter covers the submit → poll → download lifecycle
shared by Volcengine Ark Seedance and similar providers; register bespoke
providers by adding new keys here.
"""

from __future__ import annotations

from chiron.services.generation_http import GenerationProviderError
from chiron.services.videogen.adapters.async_task import AsyncTaskVideogenAdapter
from chiron.services.videogen.adapters.dashscope import DashScopeVideogenAdapter
from chiron.services.videogen.adapters.xai import XaiVideogenAdapter
from chiron.services.videogen.base import BaseVideogenAdapter

VIDEOGEN_ADAPTERS: dict[str, BaseVideogenAdapter] = {
    "async_task": AsyncTaskVideogenAdapter(),
    "dashscope": DashScopeVideogenAdapter(),
    "xai": XaiVideogenAdapter(),
}


def get_videogen_adapter(name: str) -> BaseVideogenAdapter:
    adapter = VIDEOGEN_ADAPTERS.get(name or "async_task")
    if adapter is None:
        raise GenerationProviderError(f"Unsupported videogen adapter: {name!r}")
    return adapter


__all__ = [
    "VIDEOGEN_ADAPTERS",
    "get_videogen_adapter",
    "DashScopeVideogenAdapter",
]
