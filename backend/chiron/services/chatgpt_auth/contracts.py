"""Data contracts for the official Sign in with ChatGPT flow."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from .constants import CHATGPT_PLAN_USAGE_SCOPE, CHATGPT_USAGE_SETTINGS_URL


class ChatGPTAuthError(RuntimeError):
    """An OAuth/API error whose string form is safe to expose to a user."""

    def __init__(self, code: str, public_message: str, http_status: int = 400) -> None:
        super().__init__(public_message)
        self.code = code
        self.public_message = public_message
        self.http_status = http_status

    def __str__(self) -> str:
        return self.public_message


def plan_usage_error(code: str, http_status: int) -> ChatGPTAuthError | None:
    """Map the documented plan-usage error codes to honest user copy.

    Returns ``None`` for anything else so callers fall back to their own
    generic handling. Free accounts are not promised to work: the
    eligibility error says a Plus or Pro plan is required, because that
    is what OpenAI documents for plan usage.
    """
    if code == "subscription_sharing_user_not_eligible":
        return ChatGPTAuthError(
            code,
            "This ChatGPT account cannot use plan usage. Sign in with "
            "ChatGPT needs a Plus or Pro plan; a Free account is not "
            "enough. You can keep using an OpenAI API key instead.",
            403,
        )
    if code == "subscription_sharing_usage_limit_exceeded":
        return ChatGPTAuthError(
            code,
            "Your ChatGPT plan usage limit for connected apps is used up. "
            f"Check {CHATGPT_USAGE_SETTINGS_URL} and try again later, or "
            "use an OpenAI API key instead.",
            429,
        )
    return None


def api_error_from_payload(
    status_code: int, payload: Any, *, fallback_code: str, fallback_message: str
) -> ChatGPTAuthError:
    """Build a safe error from an OpenAI API error body, if it has one."""
    code = ""
    if isinstance(payload, Mapping):
        error = payload.get("error")
        if isinstance(error, Mapping):
            raw = error.get("code") or error.get("type")
            if isinstance(raw, str):
                code = raw
        elif isinstance(error, str):
            code = error
        if not code:
            raw = payload.get("code")
            if isinstance(raw, str):
                code = raw
    mapped = plan_usage_error(code, status_code) if code else None
    if mapped is not None:
        return mapped
    return ChatGPTAuthError(fallback_code, fallback_message, status_code)


@dataclass(frozen=True)
class ChatGPTCredentials:
    """One account's registration plus tokens, stored owner-only."""

    schema_version: int
    client_id: str
    subject: str
    email: str | None
    plan: str | None
    access_token: str
    refresh_token: str
    id_token: str
    scopes: tuple[str, ...]
    expires_at: int
    generation: int
    ext_agent_host_id: str

    @property
    def plan_usage_enabled(self) -> bool:
        return CHATGPT_PLAN_USAGE_SCOPE in self.scopes

    def public_token(self) -> ChatGPTToken:
        return ChatGPTToken(
            access_token=self.access_token,
            expires_at=self.expires_at,
            generation=self.generation,
        )

    def to_dict(self) -> dict[str, object]:
        return {
            "schema_version": self.schema_version,
            "client_id": self.client_id,
            "subject": self.subject,
            "email": self.email,
            "plan": self.plan,
            "access_token": self.access_token,
            "refresh_token": self.refresh_token,
            "id_token": self.id_token,
            "scopes": list(self.scopes),
            "expires_at": self.expires_at,
            "generation": self.generation,
            "ext_agent_host_id": self.ext_agent_host_id,
        }

    @classmethod
    def from_dict(cls, payload: Mapping[str, Any]) -> ChatGPTCredentials:
        def corrupt() -> ChatGPTAuthError:
            return ChatGPTAuthError(
                "credential_corrupt",
                "Stored ChatGPT credentials are invalid.",
                500,
            )

        try:
            schema_version = payload["schema_version"]
            client_id = payload["client_id"]
            subject = payload["subject"]
            email = payload.get("email")
            plan = payload.get("plan")
            access_token = payload["access_token"]
            refresh_token = payload["refresh_token"]
            id_token = payload["id_token"]
            scopes = payload["scopes"]
            expires_at = payload["expires_at"]
            generation = payload["generation"]
            host_id = payload["ext_agent_host_id"]
            if (
                isinstance(schema_version, bool)
                or schema_version != 1
                or not all(
                    isinstance(value, str) and bool(value)
                    for value in (
                        client_id,
                        subject,
                        access_token,
                        refresh_token,
                        id_token,
                        host_id,
                    )
                )
                or client_id == "dynamic_agent_client"
                or (email is not None and not isinstance(email, str))
                or (plan is not None and not isinstance(plan, str))
                or not isinstance(scopes, list)
                or not all(isinstance(scope, str) and scope for scope in scopes)
                or isinstance(expires_at, bool)
                or not isinstance(expires_at, int)
                or expires_at <= 0
                or isinstance(generation, bool)
                or not isinstance(generation, int)
                or generation < 0
            ):
                raise ValueError
            return cls(
                schema_version=schema_version,
                client_id=client_id,
                subject=subject,
                email=email or None,
                plan=plan or None,
                access_token=access_token,
                refresh_token=refresh_token,
                id_token=id_token,
                scopes=tuple(scopes),
                expires_at=expires_at,
                generation=generation,
                ext_agent_host_id=host_id,
            )
        except (KeyError, TypeError, ValueError) as exc:
            raise corrupt() from exc


@dataclass(frozen=True)
class ChatGPTToken:
    access_token: str
    expires_at: int
    generation: int


@dataclass(frozen=True)
class ChatGPTModel:
    slug: str
    display_name: str


def plan_from_claims(claims: Mapping[str, Any]) -> str | None:
    """Best-effort plan label from validated ID-token claims.

    The plan claim name is not part of the documented contract, so this
    only surfaces a value when one of the known shapes is present and
    never guesses.
    """
    for key in ("chatgpt_plan_type", "plan_type", "plan", "subscription_plan"):
        value = claims.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    auth_claim = claims.get("https://api.openai.com/auth")
    if isinstance(auth_claim, Mapping):
        for key in ("chatgpt_plan_type", "plan_type", "plan"):
            value = auth_claim.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return None
