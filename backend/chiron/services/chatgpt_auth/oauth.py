"""PKCE, loopback callback, token HTTP, and ID-token validation.

Implements the documented open-source Sign in with ChatGPT flow:
dynamic registration on first sign-in, issued client_id afterwards,
form-encoded token grants without a client secret, and ID-token
verification against OpenAI's JWKS (signature, issuer, audience,
expiry, nonce).
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterable
from dataclasses import dataclass
import json
import logging
import re
import secrets
import time
from typing import Any
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx

# PKCE generation and constant-time state comparison are identical to
# the Codex flow; reuse them instead of forking a second implementation.
from chiron.services.codex_auth.oauth import PkceCodes, generate_pkce, oauth_state_matches

from .constants import (
    CHATGPT_AGENT_NAME_HINT,
    CHATGPT_AUTHORIZE_URL,
    CHATGPT_CALLBACK_HOST,
    CHATGPT_CALLBACK_PATH,
    CHATGPT_DYNAMIC_CLIENT_ID,
    CHATGPT_ISSUER,
    CHATGPT_JWKS_URL,
    CHATGPT_MODELS_URL,
    CHATGPT_RESOURCE,
    CHATGPT_SCOPE,
    CHATGPT_TOKEN_URL,
)
from .contracts import ChatGPTAuthError, api_error_from_payload

logger = logging.getLogger(__name__)

__all__ = [
    "ChatGPTOAuthClient",
    "LoopbackCallback",
    "OAuthCallbackResult",
    "PkceCodes",
    "build_authorize_url",
    "generate_pkce",
    "oauth_state_matches",
]


@dataclass(frozen=True)
class OAuthCallbackResult:
    code: str | None
    state: str | None
    error: str | None
    client_id: str | None = None
    scope: str | None = None


def build_authorize_url(
    *,
    client_id: str,
    redirect_uri: str,
    state: str,
    nonce: str,
    pkce: PkceCodes,
    ext_agent_host_id: str,
    id_token_hint: str | None = None,
    login_hint: str | None = None,
) -> str:
    """Authorize URL for registration (dynamic) or reauthorization.

    ``agent_name_hint`` goes only on the initial dynamic-registration
    request; ``id_token_hint`` / ``login_hint`` only on reauthorization
    with a retained registration. The host id is sent on both so the
    same host keeps its identity across sign-ins.
    """
    params: dict[str, str] = {
        "client_id": client_id,
        "ext_agent_host_id": ext_agent_host_id,
        "response_type": "code",
        "redirect_uri": redirect_uri,
        "scope": CHATGPT_SCOPE,
        "resource": CHATGPT_RESOURCE,
        "state": state,
        "nonce": nonce,
        "code_challenge": pkce.challenge,
        "code_challenge_method": "S256",
    }
    if client_id == CHATGPT_DYNAMIC_CLIENT_ID:
        params["agent_name_hint"] = CHATGPT_AGENT_NAME_HINT
    else:
        if id_token_hint:
            params["id_token_hint"] = id_token_hint
        if login_hint:
            params["login_hint"] = login_hint
    return f"{CHATGPT_AUTHORIZE_URL}?{urlencode(params)}"


class LoopbackCallback:
    """One-shot callback listener bound only to 127.0.0.1.

    The redirect URI contract is ``http://127.0.0.1:<port>/auth/callback``
    with only the port allowed to vary, so unlike the Codex listener
    this binds IPv4 loopback only and never answers on ``localhost``
    names or other interfaces.
    """

    def __init__(
        self,
        server: asyncio.AbstractServer,
        result: asyncio.Future[OAuthCallbackResult],
        port: int,
    ) -> None:
        self._server = server
        self._result = result
        self._cancelled = False
        self._accepting = True
        self.port = port

    @classmethod
    async def start(
        cls,
        ports: Iterable[int],
        expected_state: str | None = None,
    ) -> LoopbackCallback:
        loop = asyncio.get_running_loop()
        result: asyncio.Future[OAuthCallbackResult] = loop.create_future()
        callback: LoopbackCallback | None = None

        async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            status = "404 Not Found"
            body = (
                "<!doctype html><title>Chiron ChatGPT</title>"
                "<p>This callback path is not available.</p>"
            )
            try:
                request = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=2)
                request_line = request.split(b"\r\n", 1)[0].decode("ascii")
                method, target, _version = request_line.split(" ", 2)
                parsed = urlsplit(target)
                if method == "GET" and parsed.path == CHATGPT_CALLBACK_PATH:
                    query = parse_qs(parsed.query, keep_blank_values=True)
                    duplicated = any(
                        len(query.get(name, [])) > 1
                        for name in ("code", "state", "error", "client_id")
                    )
                    states = query.get("state", [])
                    if duplicated or (
                        expected_state is not None
                        and (len(states) != 1 or not oauth_state_matches(states[0], expected_state))
                    ):
                        status = "400 Bad Request"
                        body = (
                            "<!doctype html><title>Chiron ChatGPT</title>"
                            "<p>The authentication callback was invalid.</p>"
                        )
                    else:
                        callback_result = OAuthCallbackResult(
                            code=_first(query.get("code")),
                            state=_first(states),
                            error=_first(query.get("error")),
                            client_id=_first(query.get("client_id")),
                            scope=_first(query.get("scope")),
                        )
                        assert callback is not None
                        try:
                            callback.submit(callback_result)
                        except ChatGPTAuthError:
                            status = "409 Conflict"
                            body = (
                                "<!doctype html><title>Chiron ChatGPT</title>"
                                "<p>Authentication could not be received.</p>"
                            )
                        else:
                            status = "200 OK"
                            body = (
                                "<!doctype html><title>Chiron ChatGPT</title>"
                                "<p>Authentication received. You can return to Chiron.</p>"
                            )
            except (ValueError, UnicodeDecodeError, asyncio.IncompleteReadError, TimeoutError):
                status = "400 Bad Request"
                body = (
                    "<!doctype html><title>Chiron ChatGPT</title>"
                    "<p>The authentication callback was invalid.</p>"
                )

            encoded = body.encode("utf-8")
            writer.write(
                (
                    f"HTTP/1.1 {status}\r\n"
                    "Content-Type: text/html; charset=utf-8\r\n"
                    f"Content-Length: {len(encoded)}\r\n"
                    "Cache-Control: no-store\r\n"
                    "Connection: close\r\n\r\n"
                ).encode("ascii")
                + encoded
            )
            try:
                await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()

        server: asyncio.AbstractServer | None = None
        for port in ports:
            try:
                server = await asyncio.start_server(
                    handle, CHATGPT_CALLBACK_HOST, port, start_serving=False
                )
            except OSError:
                server = None
                continue
            break
        if server is None or not server.sockets:
            raise ChatGPTAuthError(
                "callback_unavailable",
                "Chiron could not start the local ChatGPT sign-in callback.",
                503,
            )
        bound_port = int(server.sockets[0].getsockname()[1])
        callback = cls(server=server, result=result, port=bound_port)
        await server.start_serving()
        return callback

    def submit(self, result: OAuthCallbackResult) -> None:
        if not self._accepting or self._result.done():
            raise ChatGPTAuthError(
                "login_not_active",
                "ChatGPT sign-in is not waiting for a callback.",
                409,
            )
        self._accepting = False
        self._result.set_result(result)

    async def _close(self) -> None:
        self._server.close()
        await self._server.wait_closed()

    async def wait(self, timeout: float) -> OAuthCallbackResult:
        try:
            callback = await asyncio.wait_for(asyncio.shield(self._result), timeout=timeout)
        except TimeoutError as exc:
            self._accepting = False
            await self._close()
            raise ChatGPTAuthError(
                "login_timeout",
                (
                    "The Chiron server did not receive the ChatGPT OAuth callback "
                    f"on 127.0.0.1:{self.port}. If Chiron runs on a remote server "
                    "or in Docker, paste the callback address from your browser "
                    "into Settings instead."
                ),
                408,
            ) from exc
        except asyncio.CancelledError as exc:
            self._accepting = False
            await self._close()
            if self._cancelled:
                raise ChatGPTAuthError(
                    "login_cancelled",
                    "ChatGPT sign-in was cancelled.",
                    409,
                ) from exc
            raise
        self._accepting = False
        await self._close()
        return callback

    async def cancel(self) -> None:
        self._cancelled = True
        self._accepting = False
        if not self._result.done():
            self._result.cancel()
        await self._close()


def _first(values: list[str] | None) -> str | None:
    if not values:
        return None
    return values[0]


class ChatGPTOAuthClient:
    """HTTP client for the documented ChatGPT OAuth + model endpoints."""

    def __init__(
        self,
        http: httpx.AsyncClient,
        *,
        token_url: str = CHATGPT_TOKEN_URL,
        jwks_url: str = CHATGPT_JWKS_URL,
        issuer: str = CHATGPT_ISSUER,
        models_url: str = CHATGPT_MODELS_URL,
        clock: Any = time.time,
    ) -> None:
        self._http = http
        self._token_url = token_url
        self._jwks_url = jwks_url
        self._issuer = issuer
        self._models_url = models_url
        self._clock = clock
        self._jwks_cache: tuple[float, list[dict[str, Any]]] | None = None

    async def exchange_code(
        self,
        *,
        client_id: str,
        code: str,
        redirect_uri: str,
        verifier: str,
    ) -> dict[str, Any]:
        if client_id == CHATGPT_DYNAMIC_CLIENT_ID:
            raise ChatGPTAuthError(
                "registration_incomplete",
                "ChatGPT registration did not return an issued client ID.",
                502,
            )
        return await self._token_request(
            data={
                "grant_type": "authorization_code",
                "client_id": client_id,
                "code": code,
                "code_verifier": verifier,
                "redirect_uri": redirect_uri,
                "resource": CHATGPT_RESOURCE,
            },
            error_code="token_exchange_failed",
            public_message=("ChatGPT sign-in could not be completed. Start the sign-in again."),
        )

    async def refresh(self, *, client_id: str, refresh_token: str) -> dict[str, Any]:
        return await self._token_request(
            data={
                "grant_type": "refresh_token",
                "client_id": client_id,
                "refresh_token": refresh_token,
                "resource": CHATGPT_RESOURCE,
            },
            error_code="token_refresh_failed",
            public_message="ChatGPT authentication could not be refreshed.",
            refresh=True,
        )

    async def _token_request(
        self,
        *,
        data: dict[str, str],
        error_code: str,
        public_message: str,
        refresh: bool = False,
    ) -> dict[str, Any]:
        try:
            response = await self._http.post(
                self._token_url,
                data=data,
                headers={"Accept": "application/json"},
            )
        except httpx.HTTPError as exc:
            raise ChatGPTAuthError(error_code, public_message, 502) from exc
        if response.status_code != 200:
            rejection: Any = None
            try:
                rejection = response.json()
            except ValueError:
                rejection = None
            raw_error = rejection.get("error") if isinstance(rejection, dict) else None
            error_name = (
                raw_error
                if isinstance(raw_error, str)
                and re.fullmatch(r"[a-z0-9_.-]{1,80}", raw_error)
                else None
            )
            logger.warning(
                "ChatGPT token request rejected: status=%s error=%s",
                response.status_code,
                error_name or "unknown",
            )
            if not refresh and error_name == "invalid_grant":
                raise ChatGPTAuthError(
                    "token_exchange_invalid_grant",
                    "OpenAI rejected the authorization code (invalid_grant). "
                    "That callback address cannot be reused. Your ChatGPT "
                    "registration was saved, so start sign-in again and paste "
                    "the new callback address.",
                    502,
                )
            if not refresh and error_name:
                raise ChatGPTAuthError(
                    f"token_exchange_{error_name}",
                    f"OpenAI rejected the ChatGPT sign-in exchange ({error_name}). "
                    "Start sign-in again and paste the new callback address.",
                    502,
                )
            if (
                refresh
                and response.status_code in {400, 401}
                and error_name
                in {
                    "invalid_grant",
                    "invalid_token",
                }
            ):
                raise ChatGPTAuthError(
                    "token_refresh_rejected",
                    "ChatGPT sign-in could not be renewed. Sign in with ChatGPT again.",
                    401,
                )
            raise ChatGPTAuthError(error_code, public_message, 502)
        try:
            payload = response.json()
        except ValueError as exc:
            raise ChatGPTAuthError(error_code, public_message, 502) from exc
        if not isinstance(payload, dict):
            raise ChatGPTAuthError(error_code, public_message, 502)
        return payload

    async def fetch_models(self, access_token: str) -> list[str]:
        """Model ids the signed-in account may use, via GET /v1/models."""
        try:
            response = await self._http.get(
                self._models_url,
                headers={
                    "Authorization": f"Bearer {access_token}",
                    "Accept": "application/json",
                },
            )
        except httpx.HTTPError as exc:
            raise ChatGPTAuthError(
                "models_fetch_failed",
                "Could not fetch the ChatGPT model list.",
                502,
            ) from exc
        if response.status_code != 200:
            payload: Any = None
            try:
                payload = response.json()
            except ValueError:
                payload = None
            raise api_error_from_payload(
                response.status_code,
                payload,
                fallback_code="models_fetch_failed",
                fallback_message="Could not fetch the ChatGPT model list.",
            )
        try:
            payload = response.json()
        except ValueError as exc:
            raise ChatGPTAuthError(
                "models_fetch_failed",
                "Could not fetch the ChatGPT model list.",
                502,
            ) from exc
        data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(data, list):
            raise ChatGPTAuthError(
                "models_fetch_failed",
                "Could not fetch the ChatGPT model list.",
                502,
            )
        models: list[str] = []
        for item in data:
            model_id = item.get("id") if isinstance(item, dict) else None
            if isinstance(model_id, str) and model_id and model_id not in models:
                models.append(model_id)
        return models

    async def validate_id_token(
        self,
        id_token: str,
        *,
        client_id: str,
        nonce: str | None,
    ) -> dict[str, Any]:
        """Verify signature (JWKS), issuer, audience, expiry, and nonce.

        Uses python-jose (the server module's JWT dependency) and falls
        back to PyJWT where only that is installed.
        """

        def invalid() -> ChatGPTAuthError:
            return ChatGPTAuthError(
                "id_token_invalid",
                "ChatGPT returned an ID token that could not be verified.",
                401,
            )

        header = _unverified_header(id_token)
        if header is None:
            raise invalid()
        algorithm = header.get("alg")
        kid = header.get("kid")
        if algorithm not in {"RS256", "RS384", "RS512", "ES256", "ES384", "ES512"}:
            raise invalid()
        if not isinstance(kid, str) or not kid:
            raise invalid()

        jwk = await self._signing_jwk(kid, force_refresh=False)
        if jwk is None:
            # Key rotation: one refetch before giving up.
            jwk = await self._signing_jwk(kid, force_refresh=True)
        if jwk is None:
            raise invalid()

        claims = _decode_verified(
            id_token,
            jwk=jwk,
            algorithm=algorithm,
            audience=client_id,
            issuer=self._issuer,
        )
        if claims is None:
            raise invalid()
        if nonce is not None:
            returned_nonce = claims.get("nonce")
            if not isinstance(returned_nonce, str) or not secrets.compare_digest(
                returned_nonce, nonce
            ):
                raise invalid()
        subject = claims.get("sub")
        if not isinstance(subject, str) or not subject:
            raise invalid()
        return claims

    async def _signing_jwk(self, kid: str, *, force_refresh: bool) -> dict[str, Any] | None:
        keys = await self._jwks(force_refresh=force_refresh)
        for jwk in keys:
            if jwk.get("kid") != kid:
                continue
            if jwk.get("use") not in (None, "sig"):
                continue
            if jwk.get("kty") not in {"RSA", "EC"}:
                continue
            return jwk
        return None

    async def _jwks(self, *, force_refresh: bool) -> list[dict[str, Any]]:
        now = float(self._clock())
        cached = self._jwks_cache
        if not force_refresh and cached is not None and now - cached[0] < 3600:
            return cached[1]
        try:
            response = await self._http.get(self._jwks_url, headers={"Accept": "application/json"})
            response.raise_for_status()
            payload = response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise ChatGPTAuthError(
                "id_token_invalid",
                "ChatGPT returned an ID token that could not be verified.",
                502,
            ) from exc
        keys = payload.get("keys") if isinstance(payload, dict) else None
        if not isinstance(keys, list):
            raise ChatGPTAuthError(
                "id_token_invalid",
                "ChatGPT returned an ID token that could not be verified.",
                502,
            )
        parsed = [key for key in keys if isinstance(key, dict)]
        self._jwks_cache = (now, parsed)
        return parsed


def _unverified_header(id_token: str) -> dict[str, Any] | None:
    try:
        from jose import jwt as jose_jwt

        header = jose_jwt.get_unverified_header(id_token)
    except ImportError:
        try:
            import jwt as pyjwt

            header = pyjwt.get_unverified_header(id_token)
        except Exception:
            return None
    except Exception:
        return None
    return header if isinstance(header, dict) else None


def _decode_verified(
    id_token: str,
    *,
    jwk: dict[str, Any],
    algorithm: str,
    audience: str,
    issuer: str,
) -> dict[str, Any] | None:
    """Decode with signature/iss/aud/exp enforced; None on any failure."""
    try:
        from jose import jwt as jose_jwt
    except ImportError:
        jose_jwt = None  # type: ignore[assignment]
    if jose_jwt is not None:
        try:
            claims = jose_jwt.decode(
                id_token,
                jwk,
                algorithms=[algorithm],
                audience=audience,
                issuer=issuer,
                options={"require_exp": True, "require_iat": False},
            )
        except Exception:
            return None
        if not isinstance(claims, dict):
            return None
        # jose does not require iss/aud/sub presence on its own when the
        # claims are absent, so check the contract explicitly.
        if claims.get("iss") != issuer or claims.get("aud") != audience:
            return None
        if not isinstance(claims.get("exp"), (int, float)):
            return None
        return claims
    try:
        import jwt as pyjwt

        kty = jwk.get("kty")
        if kty == "RSA":
            key = pyjwt.algorithms.RSAAlgorithm.from_jwk(json.dumps(jwk))
        elif kty == "EC":
            key = pyjwt.algorithms.ECAlgorithm.from_jwk(json.dumps(jwk))
        else:
            return None
        claims = pyjwt.decode(
            id_token,
            key=key,
            algorithms=[algorithm],
            audience=audience,
            issuer=issuer,
            options={"require": ["exp", "iss", "aud", "sub"]},
        )
    except Exception:
        return None
    return claims if isinstance(claims, dict) else None
