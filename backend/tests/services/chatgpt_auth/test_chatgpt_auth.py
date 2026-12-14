"""Official Sign in with ChatGPT flow, exercised against MockTransport.

No network, no real account: the token/JWKS/models endpoints are faked
with a locally generated RSA key so ID-token validation runs for real.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import stat
import time
from typing import Any
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx
import pytest

from chiron.services.chatgpt_auth.contracts import ChatGPTAuthError, ChatGPTCredentials
from chiron.services.chatgpt_auth.oauth import (
    ChatGPTOAuthClient,
    OAuthCallbackResult,
    build_authorize_url,
    generate_pkce,
)
from chiron.services.chatgpt_auth.service import (
    CHATGPT_PROFILE_ID,
    MANAGED_BY,
    ChatGPTOAuthService,
    parse_oauth_callback_url,
    reconcile_chatgpt_catalog_update,
)
from chiron.services.chatgpt_auth.storage import ChatGPTCredentialStore
from chiron.services.config.model_catalog import ModelCatalogService

ISSUED_CLIENT_ID = "oaiapp_test123"
SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"


def _make_keypair() -> tuple[bytes, dict[str, Any]]:
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    import jwt as pyjwt

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private_pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    jwk = json.loads(pyjwt.algorithms.RSAAlgorithm.to_jwk(key.public_key()))
    jwk.update({"kid": "test-key-1", "use": "sig", "alg": "RS256"})
    return private_pem, jwk


PRIVATE_PEM, PUBLIC_JWK = _make_keypair()


def _id_token(
    *,
    nonce: str | None = None,
    audience: str = ISSUED_CLIENT_ID,
    subject: str = "user-1",
    email: str = "person@example.com",
    plan: str | None = "plus",
    private_pem: bytes = PRIVATE_PEM,
) -> str:
    import jwt as pyjwt

    now = int(time.time())
    claims: dict[str, Any] = {
        "iss": "https://auth.openai.com",
        "aud": audience,
        "sub": subject,
        "email": email,
        "iat": now,
        "exp": now + 3600,
    }
    if nonce is not None:
        claims["nonce"] = nonce
    if plan is not None:
        claims["https://api.openai.com/auth"] = {"chatgpt_plan_type": plan}
    return pyjwt.encode(claims, private_pem, algorithm="RS256", headers={"kid": "test-key-1"})


class FakeCallback:
    """Loopback listener stand-in driven by the test / paste path."""

    def __init__(self, port: int = 1455) -> None:
        self.port = port
        self._result: asyncio.Future[OAuthCallbackResult] = (
            asyncio.get_running_loop().create_future()
        )
        self._cancelled = False

    def submit(self, result: OAuthCallbackResult) -> None:
        if self._result.done():
            raise ChatGPTAuthError("login_not_active", "not waiting", 409)
        self._result.set_result(result)

    async def wait(self, timeout: float) -> OAuthCallbackResult:
        try:
            return await asyncio.wait_for(asyncio.shield(self._result), timeout=timeout)
        except asyncio.CancelledError as exc:
            if self._cancelled:
                raise ChatGPTAuthError("login_cancelled", "cancelled", 409) from exc
            raise

    async def cancel(self) -> None:
        self._cancelled = True
        if not self._result.done():
            self._result.cancel()


class FakeOpenAI:
    """Token + JWKS + models endpoints with request recording."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.nonce: str | None = None
        self.scope = SCOPE
        self.models_status = 200
        self.models_payload: Any = {"data": [{"id": "gpt-5"}, {"id": "gpt-5-mini"}]}
        self.refresh_status = 200
        self.exchange_status = 200
        self.refresh_counter = 0

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        url = str(request.url)
        if url.endswith("/.well-known/jwks.json"):
            return httpx.Response(200, json={"keys": [PUBLIC_JWK]})
        if url.endswith("/api/accounts/oauth/token"):
            form = dict(parse_qs(request.content.decode()))
            flat = {key: values[0] for key, values in form.items()}
            if flat.get("grant_type") == "refresh_token":
                if self.refresh_status != 200:
                    return httpx.Response(self.refresh_status, json={"error": "invalid_grant"})
                self.refresh_counter += 1
                return httpx.Response(
                    200,
                    json={
                        "access_token": f"access-refreshed-{self.refresh_counter}",
                        "refresh_token": f"refresh-rotated-{self.refresh_counter}",
                        "id_token": _id_token(),
                        "token_type": "Bearer",
                        "expires_in": 3600,
                        "scope": self.scope,
                    },
                )
            if self.exchange_status != 200:
                return httpx.Response(self.exchange_status, json={"error": "invalid_grant"})
            return httpx.Response(
                200,
                json={
                    "access_token": "access-1",
                    "refresh_token": "refresh-1",
                    "id_token": _id_token(nonce=self.nonce),
                    "token_type": "Bearer",
                    "expires_in": 3600,
                    "scope": self.scope,
                },
            )
        if url.endswith("/v1/models"):
            return httpx.Response(self.models_status, json=self.models_payload)
        return httpx.Response(404, json={"error": {"code": "not_found"}})

    def token_forms(self) -> list[dict[str, str]]:
        forms = []
        for request in self.requests:
            if str(request.url).endswith("/api/accounts/oauth/token"):
                parsed = parse_qs(request.content.decode())
                forms.append({key: values[0] for key, values in parsed.items()})
        return forms


def _catalog(tmp_path: Path) -> ModelCatalogService:
    service = ModelCatalogService(tmp_path / "model_catalog.json")
    catalog = service.load()
    catalog["services"]["llm"]["profiles"] = []
    catalog["services"]["llm"]["active_profile_id"] = None
    catalog["services"]["llm"]["active_model_id"] = None
    service.save(catalog)
    return service


def _service(
    tmp_path: Path, fake: FakeOpenAI
) -> tuple[ChatGPTOAuthService, ChatGPTCredentialStore, ModelCatalogService]:
    store = ChatGPTCredentialStore(tmp_path)
    catalog = _catalog(tmp_path)
    http = httpx.AsyncClient(transport=httpx.MockTransport(fake.handler), timeout=30)
    service = ChatGPTOAuthService(
        store,
        catalog,
        oauth_client=ChatGPTOAuthClient(http),
        callback_factory=lambda _state: _fake_callback(),
    )
    return service, store, catalog


async def _fake_callback() -> FakeCallback:
    return FakeCallback()


async def _wait_terminal(service: ChatGPTOAuthService) -> dict[str, Any]:
    for _ in range(200):
        status = service.public_status()
        if status["operation_state"] in {"completed", "failed", "cancelled", "expired"}:
            return status
        await asyncio.sleep(0.01)
    raise AssertionError("login operation never finished")


async def _login(
    service: ChatGPTOAuthService,
    fake: FakeOpenAI,
    *,
    client_id: str | None = ISSUED_CLIENT_ID,
) -> dict[str, Any]:
    start = await service.start_login()
    params = dict(parse_qsl(urlsplit(start["authorize_url"]).query))
    fake.nonce = params["nonce"]
    callback_params = {"code": "auth-code-1", "state": params["state"]}
    if client_id is not None:
        callback_params["client_id"] = client_id
    callback_url = f"{start['redirect_uri']}?{urlencode(callback_params)}"
    await service.complete_login_with_callback_url(callback_url)
    return await _wait_terminal(service)


def parse_qsl(query: str) -> list[tuple[str, str]]:
    from urllib.parse import parse_qsl as _parse

    return _parse(query)


def test_authorize_url_registration_and_reauthorization() -> None:
    pkce = generate_pkce()
    registration = build_authorize_url(
        client_id="dynamic_agent_client",
        redirect_uri="http://127.0.0.1:1455/auth/callback",
        state="state-1",
        nonce="nonce-1",
        pkce=pkce,
        ext_agent_host_id="urn:uuid:host-1",
    )
    parsed = urlsplit(registration)
    assert f"{parsed.scheme}://{parsed.netloc}{parsed.path}" == (
        "https://auth.openai.com/api/accounts/authorize"
    )
    params = dict(parse_qsl(parsed.query))
    assert params["client_id"] == "dynamic_agent_client"
    assert params["agent_name_hint"] == "Chiron"
    assert params["ext_agent_host_id"] == "urn:uuid:host-1"
    assert params["response_type"] == "code"
    assert params["redirect_uri"] == "http://127.0.0.1:1455/auth/callback"
    assert params["scope"] == SCOPE
    assert params["resource"] == "https://api.openai.com/v1"
    assert params["state"] == "state-1"
    assert params["nonce"] == "nonce-1"
    assert params["code_challenge"] == pkce.challenge
    assert params["code_challenge_method"] == "S256"
    assert "id_token_hint" not in params

    reauth = build_authorize_url(
        client_id=ISSUED_CLIENT_ID,
        redirect_uri="http://127.0.0.1:54321/auth/callback",
        state="state-2",
        nonce="nonce-2",
        pkce=pkce,
        ext_agent_host_id="urn:uuid:host-1",
        id_token_hint="old-id-token",
        login_hint="person@example.com",
    )
    params = dict(parse_qsl(urlsplit(reauth).query))
    assert params["client_id"] == ISSUED_CLIENT_ID
    assert "agent_name_hint" not in params
    assert params["id_token_hint"] == "old-id-token"
    assert params["login_hint"] == "person@example.com"


def test_parse_callback_url_rejects_wrong_targets() -> None:
    expected = "http://127.0.0.1:1455/auth/callback"
    result = parse_oauth_callback_url(
        f"{expected}?code=abc&state=xyz&client_id={ISSUED_CLIENT_ID}", expected
    )
    assert result.code == "abc"
    assert result.client_id == ISSUED_CLIENT_ID
    for bad in (
        "http://localhost:1455/auth/callback?code=abc&state=xyz",
        "http://127.0.0.1:9999/auth/callback?code=abc&state=xyz",
        "http://127.0.0.1:1455/callback?code=abc&state=xyz",
        f"{expected}?code=abc&code=def&state=xyz",
        f"{expected}?state=xyz",
        "not a url",
    ):
        with pytest.raises(ChatGPTAuthError):
            parse_oauth_callback_url(bad, expected)


@pytest.mark.asyncio
async def test_full_login_via_pasted_callback(tmp_path: Path) -> None:
    fake = FakeOpenAI()
    service, store, catalog = _service(tmp_path, fake)

    status = await _login(service, fake)

    assert status["operation_state"] == "completed"
    assert status["connected"] is True
    assert status["connection"] == "connected"
    assert status["email"] == "person@example.com"
    assert status["plan"] == "plus"
    assert status["plan_usage_enabled"] is True
    assert set(status["scopes"]) == set(SCOPE.split())
    assert [model["model"] for model in status["models"]] == ["gpt-5", "gpt-5-mini"]
    assert status["active_model"] == "gpt-5"
    assert status["error_code"] is None
    # Status must never carry token material.
    serialized = json.dumps(status)
    for secret in ("access-1", "refresh-1", ISSUED_CLIENT_ID):
        assert secret not in serialized

    # Token exchange: form-encoded, issued client_id, never dynamic.
    forms = fake.token_forms()
    assert len(forms) == 1
    form = forms[0]
    assert form["grant_type"] == "authorization_code"
    assert form["client_id"] == ISSUED_CLIENT_ID
    assert form["code"] == "auth-code-1"
    assert form["redirect_uri"] == "http://127.0.0.1:1455/auth/callback"
    assert form["resource"] == "https://api.openai.com/v1"
    assert form["code_verifier"]
    token_request = next(r for r in fake.requests if str(r.url).endswith("/oauth/token"))
    assert token_request.headers["content-type"].startswith("application/x-www-form-urlencoded")

    credentials = store.load_credentials()
    assert credentials is not None
    assert credentials.client_id == ISSUED_CLIENT_ID
    assert credentials.ext_agent_host_id.startswith("urn:uuid:")
    assert store.ensure_host_id() == credentials.ext_agent_host_id
    mode = stat.S_IMODE(store.credentials_path.stat().st_mode)
    assert mode == 0o600

    # Managed catalog profile: selectable, owner-bound, secret-free.
    profiles = catalog.load()["services"]["llm"]["profiles"]
    managed = [p for p in profiles if p.get("managed_by") == MANAGED_BY]
    assert len(managed) == 1
    assert managed[0]["id"] == CHATGPT_PROFILE_ID
    assert managed[0]["binding"] == "chatgpt"
    assert managed[0]["api_key"] == ""
    assert managed[0]["owner_bound"] is True
    assert [m["model"] for m in managed[0]["models"]] == ["gpt-5", "gpt-5-mini"]
    llm = catalog.load()["services"]["llm"]
    assert llm["active_profile_id"] == CHATGPT_PROFILE_ID


@pytest.mark.asyncio
async def test_registration_without_issued_client_id_fails(tmp_path: Path) -> None:
    fake = FakeOpenAI()
    service, store, _catalog_service = _service(tmp_path, fake)
    status = await _login(service, fake, client_id=None)
    assert status["operation_state"] == "failed"
    assert status["error_code"] == "registration_incomplete"
    assert status["connected"] is False
    assert store.load_credentials() is None
    assert fake.token_forms() == []


@pytest.mark.asyncio
async def test_reauth_rejects_different_client_id_and_logout_keeps_registration(
    tmp_path: Path,
) -> None:
    fake = FakeOpenAI()
    service, store, catalog = _service(tmp_path, fake)
    await _login(service, fake)
    host_id = store.ensure_host_id()

    # Reauthorization uses the issued id + hints, and a callback naming
    # a different registration is rejected.
    start = await service.start_login()
    params = dict(parse_qsl(urlsplit(start["authorize_url"]).query))
    assert params["client_id"] == ISSUED_CLIENT_ID
    assert "agent_name_hint" not in params
    assert params["id_token_hint"]
    assert params["ext_agent_host_id"] == host_id
    fake.nonce = params["nonce"]
    await service.complete_login_with_callback_url(
        f"{start['redirect_uri']}?code=x&state={params['state']}&client_id=oaiapp_other"
    )
    status = await _wait_terminal(service)
    assert status["operation_state"] == "failed"
    assert status["error_code"] == "client_id_mismatch"

    # Logout deletes tokens + managed profile, keeps the registration.
    status = await service.logout()
    assert status["connected"] is False
    assert not store.credentials_path.exists()
    assert store.retained_client_id() == ISSUED_CLIENT_ID
    assert store.ensure_host_id() == host_id
    profiles = catalog.load()["services"]["llm"]["profiles"]
    assert [p for p in profiles if p.get("managed_by") == MANAGED_BY] == []

    start = await service.start_login()
    params = dict(parse_qsl(urlsplit(start["authorize_url"]).query))
    assert params["client_id"] == ISSUED_CLIENT_ID
    assert "id_token_hint" not in params
    await service.cancel_login()


@pytest.mark.asyncio
async def test_id_token_validation() -> None:
    fake = FakeOpenAI()
    http = httpx.AsyncClient(transport=httpx.MockTransport(fake.handler))
    client = ChatGPTOAuthClient(http)

    claims = await client.validate_id_token(
        _id_token(nonce="n-1"), client_id=ISSUED_CLIENT_ID, nonce="n-1"
    )
    assert claims["sub"] == "user-1"

    other_pem, _other_jwk = _make_keypair()
    for token, nonce in (
        (_id_token(nonce="n-1"), "wrong-nonce"),
        (_id_token(nonce="n-1", audience="oaiapp_someone_else"), "n-1"),
        (_id_token(nonce="n-1", private_pem=other_pem), "n-1"),
        ("not-a-jwt", None),
    ):
        with pytest.raises(ChatGPTAuthError) as excinfo:
            await client.validate_id_token(token, client_id=ISSUED_CLIENT_ID, nonce=nonce)
        assert excinfo.value.code == "id_token_invalid"


def _seed_credentials(
    store: ChatGPTCredentialStore, *, expires_at: int, scopes: tuple[str, ...] | None = None
) -> ChatGPTCredentials:
    host_id = store.ensure_host_id()
    credentials = ChatGPTCredentials(
        schema_version=1,
        client_id=ISSUED_CLIENT_ID,
        subject="user-1",
        email="person@example.com",
        plan="plus",
        access_token="access-old",
        refresh_token="refresh-old",
        id_token=_id_token(),
        scopes=scopes or tuple(SCOPE.split()),
        expires_at=expires_at,
        generation=store.current_generation(),
        ext_agent_host_id=host_id,
    )
    return store.commit_credentials(credentials, expected_generation=store.current_generation())


@pytest.mark.asyncio
async def test_refresh_rotates_tokens(tmp_path: Path) -> None:
    fake = FakeOpenAI()
    service, store, _catalog_service = _service(tmp_path, fake)
    _seed_credentials(store, expires_at=int(time.time()) + 10)

    token = await service.get_token()
    assert token.access_token == "access-refreshed-1"
    credentials = store.load_credentials()
    assert credentials is not None
    assert credentials.refresh_token == "refresh-rotated-1"
    forms = fake.token_forms()
    assert forms[0]["grant_type"] == "refresh_token"
    assert forms[0]["client_id"] == ISSUED_CLIENT_ID
    assert forms[0]["refresh_token"] == "refresh-old"

    # Fresh token: no second refresh.
    token = await service.get_token()
    assert token.access_token == "access-refreshed-1"
    assert len(fake.token_forms()) == 1


@pytest.mark.asyncio
async def test_refresh_rejection_requires_new_sign_in(tmp_path: Path) -> None:
    fake = FakeOpenAI()
    fake.refresh_status = 400
    service, store, _catalog_service = _service(tmp_path, fake)
    _seed_credentials(store, expires_at=int(time.time()) + 10)

    with pytest.raises(ChatGPTAuthError) as excinfo:
        await service.get_token()
    assert excinfo.value.code == "token_refresh_rejected"
    with pytest.raises(ChatGPTAuthError) as excinfo:
        await service.get_token()
    assert excinfo.value.code == "authentication_required"
    # The rejected grant is not retried against the token endpoint.
    assert len(fake.token_forms()) == 1


@pytest.mark.asyncio
async def test_eligibility_error_is_reported_not_hidden(tmp_path: Path) -> None:
    fake = FakeOpenAI()
    fake.models_status = 403
    fake.models_payload = {"error": {"code": "subscription_sharing_user_not_eligible"}}
    service, _store, _catalog_service = _service(tmp_path, fake)
    status = await _login(service, fake)
    assert status["operation_state"] == "completed"
    assert status["connected"] is True
    assert status["error_code"] == "subscription_sharing_user_not_eligible"
    assert "Plus or Pro" in (status["error_message"] or "")
    assert status["models"] == []


@pytest.mark.asyncio
async def test_missing_plan_scope_disables_plan_usage(tmp_path: Path) -> None:
    fake = FakeOpenAI()
    fake.scope = "openid profile email offline_access resource.invoke"
    service, _store, _catalog_service = _service(tmp_path, fake)
    status = await _login(service, fake)
    assert status["connected"] is True
    assert status["plan_usage_enabled"] is False
    assert status["error_code"] == "subscription_sharing_user_not_eligible"
    with pytest.raises(ChatGPTAuthError):
        service.ensure_plan_usage()


def test_reconcile_keeps_managed_profile_authoritative() -> None:
    managed = {
        "id": CHATGPT_PROFILE_ID,
        "name": "ChatGPT",
        "binding": "chatgpt",
        "managed_by": MANAGED_BY,
        "chatgpt_account_binding": "binding-1",
        "models": [{"id": "m1", "model": "gpt-5", "managed_by": MANAGED_BY}],
    }
    current = {
        "services": {
            "llm": {
                "profiles": [managed],
                "active_profile_id": CHATGPT_PROFILE_ID,
                "active_model_id": "m1",
            }
        }
    }
    # A UI save that drops the managed profile gets it back.
    proposed = {
        "services": {
            "llm": {
                "profiles": [],
                "active_profile_id": CHATGPT_PROFILE_ID,
                "active_model_id": "m1",
            }
        }
    }
    reconciled = reconcile_chatgpt_catalog_update(current, proposed)
    assert reconciled["services"]["llm"]["profiles"] == [managed]

    # Without a real login, a forged managed profile is stripped.
    empty_current = {"services": {"llm": {"profiles": []}}}
    reconciled = reconcile_chatgpt_catalog_update(
        empty_current,
        proposed
        | {
            "services": {
                "llm": {
                    "profiles": [managed],
                    "active_profile_id": CHATGPT_PROFILE_ID,
                    "active_model_id": "m1",
                }
            }
        },
    )
    assert reconciled["services"]["llm"]["profiles"] == []
    assert reconciled["services"]["llm"]["active_profile_id"] is None


def test_provider_registry_entry() -> None:
    from chiron.services.provider_registry import find_by_name

    spec = find_by_name("chatgpt")
    assert spec is not None
    assert spec.backend == "chatgpt"
    assert spec.is_oauth is True
    assert spec.api_formats == ()


@pytest.mark.asyncio
async def test_loopback_listener_receives_callback(tmp_path: Path) -> None:
    """The real 127.0.0.1 listener path, not just the paste path."""
    fake = FakeOpenAI()
    store = ChatGPTCredentialStore(tmp_path)
    catalog = _catalog(tmp_path)
    http = httpx.AsyncClient(transport=httpx.MockTransport(fake.handler), timeout=30)
    service = ChatGPTOAuthService(store, catalog, oauth_client=ChatGPTOAuthClient(http))
    start = await service.start_login()
    assert start["redirect_uri"].startswith("http://127.0.0.1:")
    assert start["redirect_uri"].endswith("/auth/callback")
    params = dict(parse_qsl(urlsplit(start["authorize_url"]).query))
    fake.nonce = params["nonce"]

    async with httpx.AsyncClient(timeout=5, trust_env=False) as browser:
        response = await browser.get(
            start["redirect_uri"],
            params={
                "code": "auth-code-1",
                "state": params["state"],
                "client_id": ISSUED_CLIENT_ID,
            },
        )
    assert response.status_code == 200
    status = await _wait_terminal(service)
    assert status["operation_state"] == "completed"
    assert status["connected"] is True


@pytest.mark.asyncio
async def test_invalid_grant_retains_issued_client_id_for_fresh_authorization(tmp_path: Path) -> None:
    fake = FakeOpenAI()
    fake.exchange_status = 400
    service, store, _catalog_service = _service(tmp_path, fake)

    status = await _login(service, fake)

    assert status["operation_state"] == "failed"
    assert status["error_code"] == "token_exchange_invalid_grant"
    assert "invalid_grant" in status["error_message"]
    assert store.retained_client_id() == ISSUED_CLIENT_ID

    fake.exchange_status = 200
    start = await service.start_login()
    params = dict(parse_qsl(urlsplit(start["authorize_url"]).query))
    assert params["client_id"] == ISSUED_CLIENT_ID
    assert "agent_name_hint" not in params
    await service.cancel_login()
