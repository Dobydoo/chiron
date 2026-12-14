"""ChatGPT sign-in orchestration and managed model-catalog integration.

One registration per account owner, resolved exactly like the Codex
login (owner secret root + owner catalog) but stored separately. The
managed catalog profile carries no secret: the provider reads the
access token from this service at call time.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Mapping
from copy import deepcopy
from dataclasses import dataclass
import hashlib
import logging
import secrets
import time
from typing import Any
from urllib.parse import parse_qs, urlsplit

import httpx

from chiron.services.config.model_catalog import ModelCatalogService

from .constants import (
    CHATGPT_API_BASE,
    CHATGPT_CALLBACK_HOST,
    CHATGPT_CALLBACK_PATH,
    CHATGPT_CALLBACK_PORTS,
    CHATGPT_DEFAULT_EXPIRES_IN,
    CHATGPT_DYNAMIC_CLIENT_ID,
    CHATGPT_LOGIN_TIMEOUT_SECONDS,
    CHATGPT_PLAN_USAGE_SCOPE,
    CHATGPT_REFRESH_MARGIN_SECONDS,
)
from .contracts import (
    ChatGPTAuthError,
    ChatGPTCredentials,
    ChatGPTToken,
    plan_from_claims,
    plan_usage_error,
)
from .oauth import (
    ChatGPTOAuthClient,
    LoopbackCallback,
    OAuthCallbackResult,
    PkceCodes,
    build_authorize_url,
    generate_pkce,
    oauth_state_matches,
)
from .storage import ChatGPTCredentialStore

logger = logging.getLogger(__name__)

MANAGED_BY = "chatgpt_oauth"
CHATGPT_PROFILE_ID = "llm-profile-chatgpt-managed"


@dataclass
class _LoginOperation:
    operation_id: str
    state_secret: str
    nonce: str
    pkce: PkceCodes
    callback: Any
    redirect_uri: str
    authorize_url: str
    deadline: float
    expected_generation: int
    # Issued client_id retained from an earlier registration, or None
    # when this attempt is the first-time dynamic registration.
    retained_client_id: str | None
    operation_state: str = "waiting"
    error_code: str | None = None
    activated: bool = False
    task: asyncio.Task[None] | None = None


def parse_oauth_callback_url(raw: str, expected_redirect_uri: str) -> OAuthCallbackResult:
    """Read the OAuth result out of a pasted callback address.

    The remote/Docker recovery path, same shape as the Codex one: the
    browser lands on ``127.0.0.1:<port>/auth/callback`` on the user's
    own machine while the listener sits on the server, so the user
    pastes the address back. It must be this login's exact callback
    target, a repeated parameter is refused, and the string is parsed
    then dropped — never fetched, stored, or echoed.
    """

    def _fail(message: str) -> ChatGPTAuthError:
        return ChatGPTAuthError("callback_url_invalid", message, 400)

    try:
        pasted = urlsplit(raw.strip())
        expected = urlsplit(expected_redirect_uri)
    except ValueError as exc:
        raise _fail("That does not look like a callback address.") from exc
    if not pasted.scheme or not pasted.netloc:
        raise _fail("Paste the whole address, including http://.")
    try:
        pasted_port = pasted.port
    except ValueError as exc:
        raise _fail("That does not look like a callback address.") from exc
    same_target = (
        pasted.scheme.lower() == expected.scheme.lower()
        and (pasted.hostname or "").lower() == (expected.hostname or "").lower()
        and pasted_port == expected.port
        and pasted.path.rstrip("/") == expected.path.rstrip("/")
    )
    if not same_target:
        raise _fail("That address is not the callback this sign-in is waiting for.")

    params = parse_qs(pasted.query, keep_blank_values=True)
    if any(len(values) > 1 for values in params.values()):
        raise _fail("That address repeats an OAuth parameter.")

    def first(name: str) -> str | None:
        values = params.get(name)
        return values[0] if values else None

    code = first("code")
    error = first("error")
    if not code and not error:
        raise _fail("That address carries no authorization result.")
    return OAuthCallbackResult(
        code=code,
        state=first("state"),
        error=error,
        client_id=first("client_id"),
        scope=first("scope"),
    )


def chatgpt_model_id(slug: str) -> str:
    digest = hashlib.sha256(slug.encode("utf-8")).hexdigest()[:16]
    return f"llm-model-chatgpt-{digest}"


def _account_binding(client_id: str, subject: str) -> str:
    return hashlib.sha256(f"{client_id}\n{subject}".encode("utf-8")).hexdigest()


def _managed_profile(
    model_slugs: list[str],
    *,
    account_binding: str,
) -> dict[str, Any]:
    return {
        "id": CHATGPT_PROFILE_ID,
        "name": "ChatGPT",
        "binding": "chatgpt",
        "base_url": CHATGPT_API_BASE,
        "api_key": "",
        "api_version": "",
        "extra_headers": {},
        "managed_by": MANAGED_BY,
        "read_only": True,
        # A ChatGPT token authorizes exactly one person's plan, so this
        # profile is never lent to another account through grants.
        "owner_bound": True,
        "chatgpt_account_binding": account_binding,
        "models": [
            {
                "id": chatgpt_model_id(slug),
                "name": slug,
                "model": slug,
                "managed_by": MANAGED_BY,
            }
            for slug in model_slugs
        ],
    }


def _managed_profile_indexes(profiles: list[Any]) -> list[int]:
    return [
        index
        for index, profile in enumerate(profiles)
        if isinstance(profile, Mapping) and profile.get("managed_by") == MANAGED_BY
    ]


def reconcile_chatgpt_catalog_update(
    current_catalog: Mapping[str, Any],
    proposed_catalog: Mapping[str, Any],
) -> dict[str, Any]:
    """Keep the provider-owned ChatGPT profile authoritative on writes.

    Same contract as the Codex reconcile: a catalog save from the UI
    can neither forge, edit, nor drop the managed profile; only this
    service (login, model refresh, logout) changes it.
    """
    reconciled = deepcopy(dict(proposed_catalog))
    current_profiles = current_catalog.get("services", {}).get("llm", {}).get("profiles", [])
    proposed_services_raw = reconciled.get("services")
    proposed_services = (
        dict(proposed_services_raw) if isinstance(proposed_services_raw, Mapping) else {}
    )
    reconciled["services"] = proposed_services
    proposed_llm_raw = proposed_services.get("llm")
    proposed_llm = dict(proposed_llm_raw) if isinstance(proposed_llm_raw, Mapping) else {}
    proposed_services["llm"] = proposed_llm
    proposed_profiles = proposed_llm.get("profiles")
    if not isinstance(proposed_profiles, list):
        proposed_profiles = []
        proposed_llm["profiles"] = proposed_profiles
    if not isinstance(current_profiles, list):
        return reconciled

    current_indexes = _managed_profile_indexes(current_profiles)
    proposed_indexes = _managed_profile_indexes(proposed_profiles)
    proposed_index_set = set(proposed_indexes)
    unmanaged = [
        profile
        for index, profile in enumerate(proposed_profiles)
        if index not in proposed_index_set
    ]
    if not current_indexes:
        proposed_llm["profiles"] = unmanaged
        if proposed_llm.get("active_profile_id") == CHATGPT_PROFILE_ID:
            proposed_llm["active_profile_id"] = None
            proposed_llm["active_model_id"] = None
        return reconciled

    current_profile = deepcopy(dict(current_profiles[current_indexes[0]]))
    proposed_profile = proposed_profiles[proposed_indexes[0]] if proposed_indexes else None
    if isinstance(proposed_profile, Mapping) and proposed_profile.get(
        "chatgpt_account_binding"
    ) == current_profile.get("chatgpt_account_binding"):
        label = proposed_profile.get("user_name")
        if isinstance(label, str) and label.strip():
            current_profile["name"] = current_profile["user_name"] = label.strip()
    insert_at = proposed_indexes[0] if proposed_indexes else current_indexes[0]
    unmanaged.insert(min(insert_at, len(unmanaged)), current_profile)
    proposed_llm["profiles"] = unmanaged
    return reconciled


def sync_chatgpt_catalog(
    catalog_service: ModelCatalogService,
    model_slugs: list[str],
    *,
    account_binding: str,
) -> bool:
    """Publish the managed ChatGPT profile; return whether it activated.

    Activation stays the operator's call, except on a deployment with
    no active LLM at all, where a fresh sign-in should just work.
    """
    activated = False

    def mutate(catalog: dict[str, Any]) -> None:
        nonlocal activated
        llm = catalog["services"]["llm"]
        profiles = llm.setdefault("profiles", [])
        managed_indexes = _managed_profile_indexes(profiles)
        existing = profiles[managed_indexes[0]] if managed_indexes else None
        profile = _managed_profile(model_slugs, account_binding=account_binding)
        if (
            isinstance(existing, Mapping)
            and existing.get("chatgpt_account_binding") == account_binding
        ):
            label = existing.get("user_name")
            if isinstance(label, str) and label.strip():
                profile["name"] = profile["user_name"] = label.strip()
        if managed_indexes:
            first_index = managed_indexes[0]
            managed_index_set = set(managed_indexes)
            profiles[:] = [
                item for index, item in enumerate(profiles) if index not in managed_index_set
            ]
            profiles.insert(min(first_index, len(profiles)), profile)
        else:
            profiles.append(profile)

        if not profile["models"]:
            return
        current_profile_id = llm.get("active_profile_id")
        if not current_profile_id:
            llm["active_profile_id"] = CHATGPT_PROFILE_ID
            llm["active_model_id"] = profile["models"][0]["id"]
            activated = True
        elif current_profile_id == CHATGPT_PROFILE_ID:
            valid_model_ids = {model["id"] for model in profile["models"]}
            if llm.get("active_model_id") not in valid_model_ids:
                llm["active_model_id"] = profile["models"][0]["id"]

    catalog_service.update(mutate)
    return activated


def remove_chatgpt_catalog(catalog_service: ModelCatalogService) -> dict[str, Any]:
    """Drop the managed ChatGPT profile and any dangling selection."""

    def mutate(catalog: dict[str, Any]) -> None:
        llm = catalog["services"]["llm"]
        current_is_managed = llm.get("active_profile_id") == CHATGPT_PROFILE_ID
        llm["profiles"] = [
            profile
            for profile in llm.get("profiles", [])
            if not (isinstance(profile, Mapping) and profile.get("managed_by") == MANAGED_BY)
        ]
        if current_is_managed:
            llm["active_profile_id"] = None
            llm["active_model_id"] = None

    return catalog_service.update(mutate)


class ChatGPTOAuthService:
    """Coordinate ChatGPT login, refresh, catalog sync, and logout."""

    _TERMINAL_STATES = {"completed", "cancelled", "expired", "failed"}

    def __init__(
        self,
        store: ChatGPTCredentialStore,
        model_catalog: ModelCatalogService,
        *,
        oauth_client: ChatGPTOAuthClient | None = None,
        callback_factory: Callable[[str], Awaitable[Any]] | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._store = store
        self._model_catalog = model_catalog
        self._owned_http: httpx.AsyncClient | None = None
        if oauth_client is None:
            self._owned_http = httpx.AsyncClient(timeout=30)
            oauth_client = ChatGPTOAuthClient(self._owned_http, clock=clock)
        self._oauth = oauth_client
        self._callback_factory = callback_factory or self._start_default_callback
        self._clock = clock
        self._operation: _LoginOperation | None = None
        self._operation_lock = asyncio.Lock()
        self._refresh_lock = asyncio.Lock()
        self._catalog_sync_lock = asyncio.Lock()

    @staticmethod
    async def _start_default_callback(expected_state: str) -> LoopbackCallback:
        return await LoopbackCallback.start(
            CHATGPT_CALLBACK_PORTS,
            expected_state=expected_state,
        )

    async def start_login(self) -> dict[str, Any]:
        async with self._operation_lock:
            if self._operation_is_active():
                return self._login_start_payload(self._operation)

            credentials = self._store.load_credentials()
            retained_client_id = (
                credentials.client_id
                if credentials is not None
                else self._store.retained_client_id()
            )
            host_id = self._store.ensure_host_id()
            pkce = generate_pkce()
            state_secret = secrets.token_urlsafe(32)
            nonce = secrets.token_urlsafe(32)
            callback = await self._callback_factory(state_secret)
            redirect_uri = f"http://{CHATGPT_CALLBACK_HOST}:{callback.port}{CHATGPT_CALLBACK_PATH}"
            # Hints only while a registration is retained with its ID
            # token; after logout both are gone and the account
            # selector shows, per the documented returning flow.
            id_token_hint = credentials.id_token if credentials is not None else None
            login_hint = credentials.email if credentials is not None else None
            operation = _LoginOperation(
                operation_id=secrets.token_urlsafe(24),
                state_secret=state_secret,
                nonce=nonce,
                pkce=pkce,
                callback=callback,
                redirect_uri=redirect_uri,
                authorize_url=build_authorize_url(
                    client_id=retained_client_id or CHATGPT_DYNAMIC_CLIENT_ID,
                    redirect_uri=redirect_uri,
                    state=state_secret,
                    nonce=nonce,
                    pkce=pkce,
                    ext_agent_host_id=host_id,
                    id_token_hint=id_token_hint,
                    login_hint=login_hint,
                ),
                deadline=self._clock() + CHATGPT_LOGIN_TIMEOUT_SECONDS,
                expected_generation=self._store.current_generation(),
                retained_client_id=retained_client_id,
            )
            self._operation = operation
            operation.task = asyncio.create_task(self._run_login(operation))
            return self._login_start_payload(operation)

    def _login_start_payload(self, operation: _LoginOperation | None) -> dict[str, Any]:
        if operation is None:
            raise ChatGPTAuthError(
                "login_not_started",
                "ChatGPT sign-in has not been started.",
                409,
            )
        return {
            "operation_id": operation.operation_id,
            "authorize_url": operation.authorize_url,
            "expires_in": max(0, int(operation.deadline - self._clock())),
            "callback_port": operation.callback.port,
            "redirect_uri": operation.redirect_uri,
        }

    def _operation_is_active(self) -> bool:
        operation = self._operation
        return bool(
            operation is not None
            and operation.operation_state not in self._TERMINAL_STATES
            and (operation.task is None or not operation.task.done())
        )

    async def complete_login_with_callback_url(self, callback_url: str) -> dict[str, Any]:
        """Finish a waiting login from the callback address the user pasted.

        The remote-server/Docker path: the loopback listener is on the
        server, the browser is on the user's machine, so the redirect
        never reaches the listener. The pasted address goes through the
        same state check and exchange as a delivered callback.
        """
        operation = self._operation
        if operation is None or not self._operation_is_active():
            raise ChatGPTAuthError(
                "login_not_active",
                "ChatGPT sign-in is not waiting for a callback.",
                409,
            )
        result = parse_oauth_callback_url(callback_url, operation.redirect_uri)
        if not oauth_state_matches(result.state, operation.state_secret):
            raise ChatGPTAuthError(
                "state_mismatch",
                "ChatGPT sign-in returned an invalid state.",
                400,
            )
        operation.callback.submit(result)
        return self.public_status()

    async def _run_login(self, operation: _LoginOperation) -> None:
        try:
            callback = await operation.callback.wait(
                timeout=max(0, operation.deadline - self._clock())
            )
            client_id = self._resolve_callback_client_id(callback, operation)
            self._store.retain_client_id(client_id)
            operation.operation_state = "exchanging"
            payload = await self._oauth.exchange_code(
                client_id=client_id,
                code=callback.code or "",
                redirect_uri=operation.redirect_uri,
                verifier=operation.pkce.verifier,
            )
            credentials = await self._credentials_from_payload(
                payload,
                client_id=client_id,
                nonce=operation.nonce,
                expected_generation=operation.expected_generation,
            )
            existing = self._store.load_credentials()
            if (
                operation.retained_client_id is not None
                and existing is not None
                and existing.subject != credentials.subject
            ):
                raise ChatGPTAuthError(
                    "account_changed",
                    "ChatGPT sign-in returned a different account than the "
                    "registered one. Sign out first to switch accounts.",
                    409,
                )
            async with self._catalog_sync_lock:
                committed = self._store.commit_credentials(
                    credentials,
                    expected_generation=operation.expected_generation,
                )
                if not committed.plan_usage_enabled:
                    remove_chatgpt_catalog(self._model_catalog)
                    error = plan_usage_error("subscription_sharing_user_not_eligible", 403)
                    assert error is not None
                    self._store.set_last_error(error.code, error.public_message)
                    operation.error_code = error.code
                    operation.operation_state = "completed"
                    return
            operation.operation_state = "fetching_models"
            await self._refresh_models_locked(committed, operation=operation)
            operation.operation_state = "completed"
        except ChatGPTAuthError as exc:
            operation.error_code = exc.code
            self._store.set_last_error(exc.code, exc.public_message)
            if exc.code == "login_cancelled":
                operation.operation_state = "cancelled"
            elif exc.code == "login_timeout":
                operation.operation_state = "expired"
            else:
                operation.operation_state = "failed"
        except asyncio.CancelledError:
            operation.error_code = "login_cancelled"
            operation.operation_state = "cancelled"
        except Exception:
            logger.exception("ChatGPT sign-in failed")
            operation.error_code = "login_failed"
            operation.operation_state = "failed"

    @staticmethod
    def _resolve_callback_client_id(
        callback: OAuthCallbackResult, operation: _LoginOperation
    ) -> str:
        if callback.error is not None:
            code = (
                "authorization_denied"
                if callback.error == "access_denied"
                else "oauth_callback_failed"
            )
            raise ChatGPTAuthError(code, "ChatGPT sign-in was not authorized.", 401)
        if not oauth_state_matches(callback.state, operation.state_secret):
            raise ChatGPTAuthError(
                "state_mismatch",
                "ChatGPT sign-in returned an invalid state.",
                400,
            )
        if not callback.code:
            raise ChatGPTAuthError(
                "authorization_code_missing",
                "ChatGPT sign-in did not return an authorization code.",
                400,
            )
        retained = operation.retained_client_id
        if retained is not None:
            if callback.client_id and callback.client_id != retained:
                raise ChatGPTAuthError(
                    "client_id_mismatch",
                    "ChatGPT sign-in returned a different client registration.",
                    400,
                )
            return retained
        issued = callback.client_id
        if not issued or issued == CHATGPT_DYNAMIC_CLIENT_ID:
            raise ChatGPTAuthError(
                "registration_incomplete",
                "ChatGPT registration did not return an issued client ID.",
                502,
            )
        return issued

    async def cancel_login(self) -> dict[str, Any]:
        async with self._operation_lock:
            operation = self._operation
            if not self._operation_is_active() or operation is None:
                return self.public_status()
            await operation.callback.cancel()
            await asyncio.sleep(0)
            if operation.task is not None and not operation.task.done():
                operation.task.cancel()
            task = operation.task
        if task is not None:
            await asyncio.gather(task, return_exceptions=True)
        return self.public_status()

    async def logout(self) -> dict[str, Any]:
        """Delete local tokens and the managed profile.

        There is no documented revocation call in this flow, so logout
        is local: tokens are deleted, the registration (issued
        client_id + host id) is kept for reauthorization.
        """
        await self.cancel_login()
        async with self._catalog_sync_lock:
            credentials = self._store.load_credentials()
            generation = (
                credentials.generation
                if credentials is not None
                else self._store.current_generation()
            )
            self._store.clear_credentials(expected_generation=generation)
            remove_chatgpt_catalog(self._model_catalog)
            self._operation = None
            return self.public_status()

    async def refresh_models(self) -> dict[str, Any]:
        token = await self.get_token()
        credentials = self._store.load_credentials()
        if credentials is None or credentials.generation != token.generation:
            raise ChatGPTAuthError(
                "authentication_changed",
                "ChatGPT authentication changed before models could be refreshed.",
                409,
            )
        if not credentials.plan_usage_enabled:
            error = plan_usage_error("subscription_sharing_user_not_eligible", 403)
            assert error is not None
            self._store.set_last_error(error.code, error.public_message)
            raise error
        await self._refresh_models_locked(credentials)
        return self.public_status()

    async def _refresh_models_locked(
        self,
        credentials: ChatGPTCredentials,
        *,
        operation: _LoginOperation | None = None,
    ) -> None:
        try:
            models = await self._oauth.fetch_models(credentials.access_token)
        except ChatGPTAuthError as exc:
            self._store.set_last_error(exc.code, exc.public_message)
            if operation is not None:
                # Login itself succeeded; a model-list failure (plan
                # eligibility, usage limit) is reported in status
                # instead of failing the whole sign-in.
                operation.error_code = exc.code
                return
            raise
        async with self._catalog_sync_lock:
            current = self._store.load_credentials()
            if current is None or current.generation != credentials.generation:
                raise ChatGPTAuthError(
                    "authentication_changed",
                    "ChatGPT authentication changed before models could be refreshed.",
                    409,
                )
            activated = sync_chatgpt_catalog(
                self._model_catalog,
                models,
                account_binding=_account_binding(credentials.client_id, credentials.subject),
            )
            if operation is not None:
                operation.activated = activated
            self._store.save_models_cache(
                {
                    "models": models,
                    "fetched_at": int(self._clock()),
                    "generation": credentials.generation,
                },
                generation=credentials.generation,
            )
            self._store.clear_last_error()

    async def get_token(self) -> ChatGPTToken:
        async with self._refresh_lock:
            credentials = self._load_usable_credentials()
            if credentials.expires_at - int(self._clock()) > CHATGPT_REFRESH_MARGIN_SECONDS:
                return credentials.public_token()
            refreshed = await self._refresh_credentials(credentials)
            return refreshed.public_token()

    async def recover_after_unauthorized(self, generation: int) -> ChatGPTToken:
        """Force one refresh after a 401, unless someone already did."""
        async with self._refresh_lock:
            credentials = self._load_usable_credentials()
            if credentials.generation != generation:
                return credentials.public_token()
            refreshed = await self._refresh_credentials(credentials)
            return refreshed.public_token()

    def _load_usable_credentials(self) -> ChatGPTCredentials:
        credentials = self._store.load_credentials()
        if credentials is None:
            raise ChatGPTAuthError(
                "authentication_required",
                "Sign in with ChatGPT before using this model.",
                401,
            )
        if self._store.authentication_rejected(credentials.generation):
            raise ChatGPTAuthError(
                "authentication_required",
                "ChatGPT sign-in could not be renewed. Sign in with ChatGPT again.",
                401,
            )
        return credentials

    def ensure_plan_usage(self) -> None:
        credentials = self._store.load_credentials()
        if credentials is not None and not credentials.plan_usage_enabled:
            error = plan_usage_error("subscription_sharing_user_not_eligible", 403)
            assert error is not None
            raise error

    async def _refresh_credentials(self, credentials: ChatGPTCredentials) -> ChatGPTCredentials:
        try:
            payload = await self._oauth.refresh(
                client_id=credentials.client_id,
                refresh_token=credentials.refresh_token,
            )
        except ChatGPTAuthError as exc:
            if exc.code == "token_refresh_rejected":
                self._store.mark_authentication_rejected(credentials.generation)
            raise
        refreshed = await self._credentials_from_payload(
            payload,
            client_id=credentials.client_id,
            nonce=None,
            expected_generation=credentials.generation,
            fallback=credentials,
        )
        if refreshed.subject != credentials.subject:
            raise ChatGPTAuthError(
                "account_changed",
                "ChatGPT authentication returned a different account.",
                409,
            )
        return self._store.commit_credentials(
            refreshed,
            expected_generation=credentials.generation,
        )

    async def _credentials_from_payload(
        self,
        payload: dict[str, Any],
        *,
        client_id: str,
        nonce: str | None,
        expected_generation: int,
        fallback: ChatGPTCredentials | None = None,
    ) -> ChatGPTCredentials:
        access_token = _required_string(payload.get("access_token")) or (
            fallback.access_token if fallback is not None else None
        )
        # Refresh tokens rotate: a returned one replaces the old, and
        # only a response without one keeps the previous token.
        refresh_token = _required_string(payload.get("refresh_token")) or (
            fallback.refresh_token if fallback is not None else None
        )
        id_token = _required_string(payload.get("id_token")) or (
            fallback.id_token if fallback is not None else None
        )
        if not access_token or not refresh_token or not id_token:
            raise ChatGPTAuthError(
                "token_response_invalid",
                "ChatGPT returned incomplete authentication data.",
                502,
            )
        claims = await self._oauth.validate_id_token(id_token, client_id=client_id, nonce=nonce)
        subject = claims["sub"]
        email = claims.get("email")
        if not isinstance(email, str) or not email:
            email = fallback.email if fallback is not None else None
        plan = plan_from_claims(claims) or (fallback.plan if fallback is not None else None)

        scope_value = payload.get("scope")
        if isinstance(scope_value, str) and scope_value.split():
            scopes = tuple(dict.fromkeys(scope_value.split()))
        elif fallback is not None:
            scopes = fallback.scopes
        else:
            scopes = ()

        expires_in = payload.get("expires_in")
        if isinstance(expires_in, bool) or not isinstance(expires_in, int) or expires_in <= 0:
            expires_in = CHATGPT_DEFAULT_EXPIRES_IN
        return ChatGPTCredentials(
            schema_version=1,
            client_id=client_id,
            subject=subject,
            email=email,
            plan=plan,
            access_token=access_token,
            refresh_token=refresh_token,
            id_token=id_token,
            scopes=scopes,
            expires_at=int(self._clock()) + expires_in,
            generation=expected_generation,
            ext_agent_host_id=(
                fallback.ext_agent_host_id if fallback is not None else self._store.ensure_host_id()
            ),
        )

    def profile_matches_current_account(self, profile: Mapping[str, Any]) -> bool:
        credentials = self._store.load_credentials()
        return bool(
            credentials is not None
            and profile.get("managed_by") == MANAGED_BY
            and profile.get("chatgpt_account_binding")
            == _account_binding(credentials.client_id, credentials.subject)
        )

    def validate_runtime_profile(self, token: ChatGPTToken, model_slug: str) -> None:
        """Reject a model config that no longer belongs to the token."""
        credentials = self._store.load_credentials()
        catalog = self._model_catalog.load()
        profiles = catalog.get("services", {}).get("llm", {}).get("profiles", [])
        managed_indexes = _managed_profile_indexes(profiles) if isinstance(profiles, list) else []
        profile = profiles[managed_indexes[0]] if managed_indexes else None
        stale = ChatGPTAuthError(
            "chatgpt_catalog_unavailable",
            "Refresh ChatGPT models before using this configuration.",
            409,
        )
        if (
            credentials is None
            or credentials.generation != token.generation
            or not isinstance(profile, Mapping)
            or profile.get("chatgpt_account_binding")
            != _account_binding(credentials.client_id, credentials.subject)
        ):
            raise stale
        for model in profile.get("models", []):
            if isinstance(model, Mapping) and model.get("model") == model_slug:
                return
        raise stale

    def public_status(self) -> dict[str, Any]:
        """Status for the Settings UI. Never contains token material."""
        operation = self._operation
        credentials: ChatGPTCredentials | None = None
        storage_error: str | None = None
        try:
            credentials = self._store.load_credentials()
            if credentials is not None and self._store.authentication_rejected(
                credentials.generation
            ):
                storage_error = "authentication_required"
        except ChatGPTAuthError as exc:
            storage_error = exc.code

        active_operation = self._operation_is_active()
        if active_operation:
            connection = "authorizing"
        elif storage_error is not None:
            connection = "error"
        elif credentials is not None:
            connection = "connected"
        elif operation is not None and operation.operation_state == "failed":
            connection = "error"
        else:
            connection = "disconnected"

        last_error = None
        try:
            last_error = self._store.last_error()
        except ChatGPTAuthError:
            last_error = None
        models = self._status_models(credentials)
        return {
            "connection": connection,
            "connected": credentials is not None and storage_error is None,
            "operation_id": operation.operation_id if operation is not None else None,
            "operation_state": operation.operation_state if operation is not None else None,
            "authorize_url": (
                operation.authorize_url if active_operation and operation is not None else None
            ),
            "expires_in": (
                max(0, int(operation.deadline - self._clock()))
                if active_operation and operation is not None
                else None
            ),
            "callback_port": operation.callback.port if operation is not None else None,
            "redirect_uri": operation.redirect_uri if operation is not None else None,
            "email": credentials.email if credentials is not None else None,
            "plan": credentials.plan if credentials is not None else None,
            "scopes": list(credentials.scopes) if credentials is not None else [],
            "plan_usage_enabled": bool(
                credentials is not None and CHATGPT_PLAN_USAGE_SCOPE in credentials.scopes
            ),
            "models": models,
            "model_count": len(models),
            "active_model": self._active_chatgpt_model(),
            "activated": operation.activated if operation is not None else False,
            "error_code": storage_error
            or (operation.error_code if operation is not None and operation.error_code else None)
            or (last_error or {}).get("code"),
            "error_message": (last_error or {}).get("message"),
        }

    def _status_models(self, credentials: ChatGPTCredentials | None) -> list[dict[str, Any]]:
        if credentials is None:
            return []
        catalog = self._model_catalog.load()
        profiles = catalog.get("services", {}).get("llm", {}).get("profiles", [])
        if not isinstance(profiles, list):
            return []
        managed_indexes = _managed_profile_indexes(profiles)
        if managed_indexes:
            profile = profiles[managed_indexes[0]]
            if isinstance(profile, Mapping) and profile.get(
                "chatgpt_account_binding"
            ) == _account_binding(credentials.client_id, credentials.subject):
                result = []
                for model in profile.get("models", []):
                    if isinstance(model, Mapping) and isinstance(model.get("model"), str):
                        slug = model["model"]
                        name = model.get("name")
                        result.append(
                            {
                                "model": slug,
                                "name": name if isinstance(name, str) and name else slug,
                            }
                        )
                if result:
                    return result
        try:
            cache = self._store.load_models_cache()
        except ChatGPTAuthError:
            cache = None
        if cache and cache.get("generation") == credentials.generation:
            cached = cache.get("models")
            if isinstance(cached, list):
                return [
                    {"model": slug, "name": slug}
                    for slug in cached
                    if isinstance(slug, str) and slug
                ]
        return []

    def _active_chatgpt_model(self) -> str | None:
        catalog = self._model_catalog.load()
        llm = catalog.get("services", {}).get("llm", {})
        if llm.get("active_profile_id") != CHATGPT_PROFILE_ID:
            return None
        model = self._model_catalog.get_active_model(catalog, "llm")
        if model is None:
            return None
        value = model.get("model")
        return value if isinstance(value, str) and value else None


def _required_string(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


_SERVICE_INSTANCES: dict[str, ChatGPTOAuthService] = {}


def get_chatgpt_oauth_service() -> ChatGPTOAuthService:
    """Per-owner service instance, resolved like the Codex login.

    Credentials go to the owner's secret root (never sandbox-visible)
    and the managed profile to the owner's catalog, so a token and the
    profile it authorizes can never land in different accounts.
    """
    from chiron.multi_user.paths import get_owner_secrets_dir
    from chiron.multi_user.personal_models import owner_catalog_service

    secrets_root = get_owner_secrets_dir()
    key = str(secrets_root)
    service = _SERVICE_INSTANCES.get(key)
    if service is None:
        service = ChatGPTOAuthService(
            ChatGPTCredentialStore(secrets_root),
            owner_catalog_service(),
        )
        _SERVICE_INSTANCES[key] = service
    return service
