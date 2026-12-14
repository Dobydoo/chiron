"""ChatGPT Responses provider: 401 refresh-once and plan error copy."""

from __future__ import annotations

from typing import Any

import httpx
import pytest

from chiron.services.chatgpt_auth.contracts import ChatGPTToken
from chiron.services.llm.provider_core.chatgpt_provider import ChatGPTProvider

SSE_OK = (
    'data: {"type":"response.output_text.delta","delta":"hello"}\n\n'
    'data: {"type":"response.completed","response":{"output":[]}}\n\n'
)


class FakeService:
    def __init__(self) -> None:
        self.recover_calls = 0

    def ensure_plan_usage(self) -> None:
        return None

    async def get_token(self) -> ChatGPTToken:
        return ChatGPTToken(access_token="token-1", expires_at=9999999999, generation=1)

    async def recover_after_unauthorized(self, generation: int) -> ChatGPTToken:
        self.recover_calls += 1
        return ChatGPTToken(access_token="token-2", expires_at=9999999999, generation=2)

    def validate_runtime_profile(self, token: ChatGPTToken, model_slug: str) -> None:
        return None


def _provider(handler: Any, service: FakeService) -> ChatGPTProvider:
    return ChatGPTProvider(
        default_model="gpt-5",
        service=service,
        transport=httpx.MockTransport(handler),
    )


@pytest.mark.asyncio
async def test_401_refreshes_once_and_retries() -> None:
    service = FakeService()
    seen_auth: list[str] = []
    seen_bodies: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == "https://api.openai.com/v1/responses"
        seen_auth.append(request.headers["authorization"])
        import json

        seen_bodies.append(json.loads(request.content))
        if len(seen_auth) == 1:
            return httpx.Response(401, json={"error": {"code": "invalid_token"}})
        return httpx.Response(200, text=SSE_OK, headers={"content-type": "text/event-stream"})

    provider = _provider(handler, service)
    response = await provider.chat([{"role": "user", "content": "hi"}], model="chatgpt/gpt-5")
    assert response.content == "hello"
    assert response.finish_reason == "stop"
    assert seen_auth == ["Bearer token-1", "Bearer token-2"]
    assert service.recover_calls == 1
    assert seen_bodies[0]["model"] == "gpt-5"
    assert seen_bodies[0]["stream"] is True


@pytest.mark.asyncio
async def test_eligibility_and_limit_errors_are_honest() -> None:
    cases = [
        (
            403,
            "subscription_sharing_user_not_eligible",
            "Plus or Pro",
        ),
        (
            429,
            "subscription_sharing_usage_limit_exceeded",
            "chatgpt.com/settings/usage",
        ),
    ]
    for status, code, fragment in cases:
        service = FakeService()

        def handler(request: httpx.Request, status=status, code=code) -> httpx.Response:
            return httpx.Response(status, json={"error": {"code": code}})

        provider = _provider(handler, service)
        response = await provider.chat([{"role": "user", "content": "hi"}])
        assert response.finish_reason == "error"
        assert fragment in response.content
        assert service.recover_calls == 0
