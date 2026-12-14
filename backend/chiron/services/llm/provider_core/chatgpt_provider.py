"""ChatGPT provider backed by official Sign in with ChatGPT tokens.

Calls the public Responses API (``https://api.openai.com/v1/responses``)
with the OAuth access token from ``chiron.services.chatgpt_auth`` so
usage counts against the signed-in ChatGPT plan. This is not the Codex
backend-api path and shares nothing with it beyond the Responses
converters.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any

import httpx
from loguru import logger

from chiron.services.chatgpt_auth import ChatGPTAuthError, get_chatgpt_oauth_service
from chiron.services.chatgpt_auth.constants import CHATGPT_RESPONSES_URL
from chiron.services.chatgpt_auth.contracts import api_error_from_payload
from chiron.services.llm.exceptions import LLMProviderTransportError
from chiron.services.llm.openai_http_client import disable_ssl_verify_enabled
from chiron.services.llm.provider_core.base import LLMProvider, LLMResponse, ToolCallRequest
from chiron.services.llm.provider_core.openai_responses import (
    consume_sse,
    convert_messages,
    convert_tool_choice,
    convert_tools,
)
from chiron.services.llm.request_compat import is_transient_transport_error


class ChatGPTHTTPError(RuntimeError):
    def __init__(self, status_code: int, safe_message: str, code: str = "") -> None:
        super().__init__(safe_message)
        self.status_code = status_code
        self.code = code


class ChatGPTProvider(LLMProvider):
    """Use Sign in with ChatGPT tokens to call the Responses API."""

    def __init__(
        self,
        default_model: str = "gpt-5",
        extra_headers: dict[str, str] | None = None,
        *,
        service: Any | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ):
        super().__init__(api_key=None, api_base=None)
        self.default_model = default_model
        self.extra_headers = dict(extra_headers or {})
        self._service = service
        self._transport = transport

    def _oauth_service(self) -> Any:
        if self._service is None:
            self._service = get_chatgpt_oauth_service()
        return self._service

    async def _call_chatgpt(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        model: str | None,
        reasoning_effort: str | None,
        tool_choice: str | dict[str, Any] | None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        extra_headers: dict[str, str] | None = None,
    ) -> LLMResponse:
        model_slug = _strip_model_prefix(model or self.default_model)
        system_prompt, input_items = convert_messages(messages)
        body: dict[str, Any] = {
            "model": model_slug,
            "store": False,
            "stream": True,
            "instructions": system_prompt,
            "input": input_items,
            "tool_choice": convert_tool_choice(tool_choice) or "auto",
            "parallel_tool_calls": True,
        }
        if reasoning_effort and reasoning_effort != "none":
            body["reasoning"] = {"effort": reasoning_effort}
        if tools:
            body["tools"] = convert_tools(tools)
            for tool in body["tools"]:
                if tool.get("type") == "function":
                    tool.setdefault("strict", False)

        service = self._oauth_service()
        try:
            service.ensure_plan_usage()
            token = await service.get_token()
            service.validate_runtime_profile(token, model_slug)
            headers = _build_headers(
                token.access_token,
                extra_headers={**self.extra_headers, **(extra_headers or {})},
            )
            try:
                content, tool_calls, finish_reason = await self._request(
                    headers, body, on_content_delta=on_content_delta
                )
            except ChatGPTHTTPError as exc:
                if exc.status_code != 401:
                    raise
                # One forced refresh, one retry. A second 401 is a real
                # sign-in problem and is reported as such.
                try:
                    token = await service.recover_after_unauthorized(token.generation)
                except ChatGPTAuthError as refresh_error:
                    logger.warning("ChatGPT token renewal after HTTP 401 failed")
                    if refresh_error.code in {
                        "authentication_required",
                        "token_refresh_rejected",
                    }:
                        raise ChatGPTHTTPError(
                            401,
                            "ChatGPT login expired and could not be renewed. "
                            "Sign in with ChatGPT again.",
                        ) from None
                    raise
                headers = _build_headers(
                    token.access_token,
                    extra_headers={**self.extra_headers, **(extra_headers or {})},
                )
                content, tool_calls, finish_reason = await self._request(
                    headers, body, on_content_delta=on_content_delta
                )
            return LLMResponse(
                content=content,
                tool_calls=tool_calls,
                finish_reason=finish_reason,
            )
        except ChatGPTHTTPError as exc:
            return LLMResponse(
                content=f"Error calling ChatGPT: {exc}",
                finish_reason="error",
            )
        except ChatGPTAuthError as exc:
            return LLMResponse(
                content=f"Error calling ChatGPT: {exc.public_message}",
                finish_reason="error",
            )
        except Exception as exc:
            if is_transient_transport_error(exc):
                logger.warning("ChatGPT transport request failed: {}", type(exc).__name__)
                raise LLMProviderTransportError("ChatGPT transport request failed.") from exc
            logger.exception("ChatGPT request failed")
            return LLMResponse(
                content="Error calling ChatGPT: ChatGPT request failed. Please try again.",
                finish_reason="error",
            )

    async def _request(
        self,
        headers: dict[str, str],
        body: dict[str, Any],
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
    ) -> tuple[str, list[ToolCallRequest], str]:
        async with httpx.AsyncClient(
            timeout=120.0,
            verify=not disable_ssl_verify_enabled(),
            transport=self._transport,
        ) as client:
            async with client.stream(
                "POST", CHATGPT_RESPONSES_URL, headers=headers, json=body
            ) as response:
                if response.status_code != 200:
                    raw = await response.aread()
                    payload: Any = None
                    try:
                        import json

                        payload = json.loads(raw.decode("utf-8", "ignore"))
                    except ValueError:
                        payload = None
                    error = api_error_from_payload(
                        response.status_code,
                        payload,
                        fallback_code="chatgpt_request_failed",
                        fallback_message=_friendly_error(response.status_code),
                    )
                    raise ChatGPTHTTPError(response.status_code, error.public_message, error.code)
                return await consume_sse(response, on_content_delta)

    async def chat(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        model: str | None = None,
        max_tokens: int = 4096,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        tool_choice: str | dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> LLMResponse:
        del max_tokens, temperature
        kwargs.pop("chiron_session_id", None)
        return await self._call_chatgpt(
            messages,
            tools,
            model,
            reasoning_effort,
            tool_choice,
            extra_headers=kwargs.pop("extra_headers", None),
        )

    async def chat_stream(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        model: str | None = None,
        max_tokens: int = 4096,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        tool_choice: str | dict[str, Any] | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        on_reasoning_delta: Callable[[str], Awaitable[None]] | None = None,
        **kwargs: Any,
    ) -> LLMResponse:
        del max_tokens, temperature, on_reasoning_delta
        kwargs.pop("chiron_session_id", None)
        return await self._call_chatgpt(
            messages,
            tools,
            model,
            reasoning_effort,
            tool_choice,
            on_content_delta,
            extra_headers=kwargs.pop("extra_headers", None),
        )

    def get_default_model(self) -> str:
        return self.default_model


def _strip_model_prefix(model: str) -> str:
    if model.startswith("chatgpt/"):
        return model.split("/", 1)[1]
    return model


def _build_headers(
    token: str,
    extra_headers: dict[str, str] | None = None,
) -> dict[str, str]:
    if not token:
        raise ChatGPTAuthError(
            "authentication_required",
            "Sign in with ChatGPT before using this model.",
            401,
        )
    headers = {
        "Authorization": f"Bearer {token}",
        "User-Agent": "Chiron (python)",
        "accept": "text/event-stream",
        "content-type": "application/json",
    }
    # OAuth identity and transport headers are not user-overridable.
    managed = {
        "authorization",
        "cookie",
        "cookie2",
        "host",
        "content-length",
        "connection",
        "transfer-encoding",
        "accept",
        "content-type",
    }
    for name, value in (extra_headers or {}).items():
        if name.lower() in managed:
            continue
        for existing in list(headers):
            if existing.lower() == name.lower():
                del headers[existing]
        headers[name] = value
    return headers


def _friendly_error(status_code: int) -> str:
    if status_code == 401:
        return "ChatGPT login expired. Sign in with ChatGPT again."
    if status_code == 403:
        return "This ChatGPT account is not allowed to make the requested call."
    if status_code == 429:
        return "ChatGPT usage limit reached or rate limit triggered. Please try again later."
    return f"ChatGPT returned HTTP {status_code}."
