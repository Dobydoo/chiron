"""Chiron setup endpoints (fork addition, not upstream Chiron).

Serves the first-run wizard:
- GET  /api/chiron/setup/status          Whether first-run setup is needed.
- POST /api/chiron/setup/test-provider   Probe an AI provider endpoint.
- POST /api/chiron/setup/complete        Create the first (admin) account,
                                         save the AI provider, log in.
- GET  /api/chiron/setup/hermes          Detect a Hermes install on this machine.
- GET  /api/chiron/setup/hermes-connect  Read the admin's saved choice.
- POST /api/chiron/setup/hermes-connect  Save the admin's choice.

"Setup needed" follows the identity store, exactly like upstream
``/api/auth/register``: auth must be enabled and no account may exist
yet. The moment the first account exists, the setup endpoints close.

The actual one-way Hermes -> Chiron memory sync lands in M1; M0 only
detects, recommends, and records the decision (default: admin only).
"""

from __future__ import annotations

import json
import logging
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, field_validator

from chiron.api.routers.auth import (
    _COOKIE_MAX_AGE,
    RegisterRequest,
    TokenPayload,
    _cookie_attrs,
    _validate_display_name,
    require_admin,
)
from chiron.multi_user.context import (
    reset_current_user,
    set_current_user,
    user_from_token_payload,
)
from chiron.multi_user.paths import SYSTEM_ROOT
from chiron.services.auth import (
    AUTH_ENABLED,
    POCKETBASE_ENABLED,
    add_user,
    authenticate_pb,
    create_token,
    is_first_user,
    list_users,
    register_pb,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/chiron", tags=["chiron"])

_STATE_FILE = SYSTEM_ROOT / "chiron.json"


def _hermes_home() -> Path:
    return Path.home() / ".hermes"


def _detect_hermes() -> dict:
    home = _hermes_home()
    detected = home.is_dir()
    has_memory = False
    if detected:
        candidates = [home / "memories", home / "memory", home / "MEMORY.md"]
        has_memory = any(c.exists() for c in candidates)
    return {"detected": detected, "path": str(home) if detected else "", "has_memory": has_memory}


def _read_state() -> dict:
    try:
        if _STATE_FILE.exists():
            return json.loads(_STATE_FILE.read_text(encoding="utf-8"))
    except Exception:
        pass
    return {}


def _write_state(patch: dict) -> dict:
    state = _read_state()
    state.update(patch)
    _STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    _STATE_FILE.write_text(json.dumps(state, indent=2), encoding="utf-8")
    return state


@router.get("/setup/hermes")
async def hermes_detect(_: TokenPayload = Depends(require_admin)) -> dict:
    return _detect_hermes()


class HermesConnectBody(BaseModel):
    connect: bool


@router.get("/setup/hermes-connect")
async def hermes_connect_get(_: TokenPayload = Depends(require_admin)) -> dict:
    hermes = _read_state().get("hermes") or {}
    return {"connect": bool(hermes.get("connect", False)), "decided_at": hermes.get("decided_at")}


@router.post("/setup/hermes-connect")
async def hermes_connect_set(body: HermesConnectBody, _: TokenPayload = Depends(require_admin)) -> dict:
    det = _detect_hermes()
    state = _write_state({
        "hermes": {
            "connect": body.connect,
            "detected_path": det["path"],
            "decided_at": datetime.now(timezone.utc).isoformat(),
        }
    })
    return {"ok": True, "hermes": state["hermes"]}


# ── First-run wizard ─────────────────────────────────────────────────
#
# Public on purpose: on a fresh install nobody can sign in yet, so these
# endpoints gate on the install still being fresh instead of on a token.
# The gate is the identity store itself (same rule as /api/auth/register):
# auth enabled AND zero accounts. The first account closes them for good.


def _setup_needed() -> bool:
    return bool(AUTH_ENABLED and len(list_users()) == 0)


def _provider_configured() -> bool:
    """Whether the settings catalog already yields a usable main connection."""
    try:
        from chiron.services.chiron_model_slots import main_connection

        return main_connection() is not None
    except Exception:
        return False


@router.get("/setup/status")
async def first_run_setup_status() -> dict:
    has_users = len(list_users()) > 0
    return {
        "setup_needed": bool(AUTH_ENABLED and not has_users),
        "auth_enabled": AUTH_ENABLED,
        "has_users": has_users,
        "provider_configured": _provider_configured(),
    }


def _probe_provider(base_url: str, api_key: str) -> dict:
    """Lightweight provider check: GET {base_url}/models with the key.

    Same shape as ``chiron_model_slots.fetch_endpoint_models`` (httpx,
    no proxy env, short timeout), but reports *why* it failed so the
    wizard can tell the user what to fix.
    """
    base = (base_url or "").strip().rstrip("/")
    if not base:
        return {"ok": False, "error": "Enter the provider base URL first."}
    try:
        import httpx

        headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        with httpx.Client(timeout=8.0, trust_env=False) as client:
            resp = client.get(f"{base}/models", headers=headers)
    except Exception:
        logger.debug("setup: provider probe failed for %s", base, exc_info=True)
        return {
            "ok": False,
            "error": "Could not reach the provider. Check the base URL and that the provider is online.",
        }
    if resp.status_code in (401, 403):
        return {
            "ok": False,
            "error": f"The provider rejected the API key (HTTP {resp.status_code}).",
        }
    if resp.status_code != 200:
        return {
            "ok": False,
            "error": f"The provider answered HTTP {resp.status_code} for its model list.",
        }
    ids: list[str] = []
    try:
        data = resp.json()
        rows = data.get("data") if isinstance(data, dict) else data
        if isinstance(rows, list):
            for row in rows:
                if isinstance(row, dict):
                    mid = str(row.get("id") or row.get("name") or "").strip()
                    if mid and mid not in ids:
                        ids.append(mid)
                elif isinstance(row, str) and row not in ids:
                    ids.append(row)
    except Exception:
        pass
    return {"ok": True, "models": ids[:200], "model_count": len(ids)}


class ProviderTestBody(BaseModel):
    base_url: str
    api_key: str = ""
    model: str = ""


@router.post("/setup/test-provider")
async def first_run_test_provider(body: ProviderTestBody) -> dict:
    if not AUTH_ENABLED:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Auth is disabled — setup is not available.",
        )
    if not _setup_needed():
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Setup is already complete.",
        )
    result = _probe_provider(body.base_url, body.api_key.strip())
    if result.get("ok") and body.model.strip():
        result["model_listed"] = body.model.strip() in (result.get("models") or [])
    return result


def _save_provider_profile(base_url: str, api_key: str, model: str) -> None:
    """Create the install's first LLM profile in the settings catalog
    and make it the active chat connection.

    A self-contained OpenAI-compatible profile (binding "custom") —
    the same shape the Settings UI saves — so every later consumer
    (turn executor, model slots) resolves it unchanged.
    """
    from chiron.services.config.model_catalog import get_model_catalog_service

    profile_id = f"llm-profile-{uuid4().hex[:8]}"
    model_id = f"llm-model-{uuid4().hex[:8]}"
    profile = {
        "id": profile_id,
        "name": urlparse(base_url).hostname or "My provider",
        "binding": "custom",
        "base_url": base_url,
        "api_key": api_key,
        "api_version": "",
        "extra_headers": {},
        "models": [{"id": model_id, "name": model, "model": model}],
    }

    def _mutator(catalog: dict) -> None:
        service = catalog.setdefault("services", {}).setdefault("llm", {})
        service.setdefault("profiles", []).append(profile)
        service["active_profile_id"] = profile_id
        service["active_model_id"] = model_id

    get_model_catalog_service().update(_mutator)
    try:
        from chiron.services.llm import clear_llm_config_cache

        clear_llm_config_cache()
    except Exception:
        pass


class FirstRunSetupBody(RegisterRequest):
    """Wizard payload: the first account plus its AI provider.

    Username/password validation is inherited from RegisterRequest so
    the wizard enforces exactly the rules registration always has.
    """

    name: str = ""
    # Provider fields are optional: the wizard Skip path creates the
    # account only; both must be present to save a provider.
    base_url: str = ""
    api_key: str = ""
    model: str = ""

    @field_validator("name")
    @classmethod
    def name_valid(cls, v: str) -> str:
        return _validate_display_name(v)

    @field_validator("base_url")
    @classmethod
    def base_url_valid(cls, v: str) -> str:
        v = v.strip().rstrip("/")
        if not v:
            return v
        if not (v.startswith("http://") or v.startswith("https://")):
            raise ValueError("Base URL must start with http:// or https://")
        return v

    @field_validator("model")
    @classmethod
    def model_valid(cls, v: str) -> str:
        return v.strip()


@router.post("/setup/complete")
async def first_run_setup_complete(body: FirstRunSetupBody, response: Response) -> dict:
    """Create the first account, save its AI provider, and sign in.

    Mirrors /api/auth/register (bootstrap-only, library KB for the new
    admin, closed once any account exists) and /api/auth/login (the
    session cookie), so the wizard ends with the user inside the app.
    """
    if not AUTH_ENABLED:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Auth is disabled — setup is not available.",
        )
    response.headers["Cache-Control"] = "no-store"
    if not _setup_needed():
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Setup is already complete. Sign in with the existing admin account.",
        )

    if POCKETBASE_ENABLED:
        result = register_pb(
            username=body.username, email=body.username, password=body.password
        )
        if not result:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Setup failed — username or email may already be taken.",
            )
        if body.base_url and body.model:
            _save_provider_profile(body.base_url, body.api_key.strip(), body.model)
        _write_state({
            "first_run": {
                "completed_at": datetime.now(timezone.utc).isoformat(),
                "username": body.username,
            }
        })
        try:
            from chiron.api.routers.chiron_prefs import mark_tour_pending

            mark_tour_pending(str(result.get("id") or ""))
        except Exception:
            pass
        pb = authenticate_pb(body.username, body.password)
        if pb:
            payload, pb_token = pb
            response.set_cookie(value=pb_token, max_age=_COOKIE_MAX_AGE, **_cookie_attrs())
            return {
                "ok": True,
                "user_id": payload.user_id,
                "username": payload.username,
                "role": payload.role,
                "is_admin": payload.role == "admin",
            }
        return {
            "ok": True,
            "user_id": result.get("id", ""),
            "username": body.username,
            "role": "user",
            "is_admin": False,
        }

    existing = {u["username"] for u in list_users()}
    if body.username in existing:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Username already taken",
        )

    add_user(body.username, body.password, display_name=body.name or None)
    user_id = ""
    role = "user"
    for item in list_users():
        if item.get("username") == body.username:
            user_id = str(item.get("id") or "")
            role = str(item.get("role") or "user")
            break
    # Chiron: the first admin needs a 'library' KB too (see /api/auth/register).
    try:
        from chiron.api.routers.chiron_library import ensure_library_kb

        ensure_library_kb(user_id, is_admin=True)
    except Exception:
        pass

    # Save the provider as the new admin: install their user context so
    # the catalog write lands in the admin scope, exactly like a save
    # from Settings by the signed-in admin would.
    payload = TokenPayload(username=body.username, role=role, user_id=user_id)
    ctx_token = set_current_user(user_from_token_payload(payload))
    if body.base_url and body.model:
        try:
            _save_provider_profile(body.base_url, body.api_key.strip(), body.model)
        finally:
            reset_current_user(ctx_token)

    _write_state({
        "first_run": {
            "completed_at": datetime.now(timezone.utc).isoformat(),
            "username": body.username,
        }
    })
    # First entry into the shell shows the one-time UI tour.
    try:
        from chiron.api.routers.chiron_prefs import mark_tour_pending

        mark_tour_pending(user_id)
    except Exception:
        pass

    token = create_token(body.username, role, user_id)
    response.set_cookie(value=token, max_age=_COOKIE_MAX_AGE, **_cookie_attrs())
    logger.info("First-run setup completed for '%s'", body.username)
    return {
        "ok": True,
        "user_id": user_id,
        "username": body.username,
        "role": role,
        "is_admin": role == "admin",
    }
