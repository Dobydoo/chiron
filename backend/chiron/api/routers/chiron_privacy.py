"""Chiron privacy locks with a per-user PIN (fork addition).

Design
------
- The PIN is stored ONLY as a salted PBKDF2-HMAC-SHA256 hash
  (stdlib ``hashlib.pbkdf2_hmac``, 200k iterations, random 16-byte
  salt) in the per-user sidecar ``chiron/privacy.json``. Plaintext
  PINs never touch disk.
- Lock toggles (email / notes / library / gallery / app) live in the
  same file. Enforcement is server-side: the data routers for notes,
  library (gallery shares its endpoints) and email carry a guard
  dependency that rejects with 403 ``{"code": "locked"}`` while the
  caller's session holds no grant for that scope.
- A grant is per auth session: ``privacy-grants.json`` maps
  sha256(raw JWT) -> granted scopes with an expiry. It dies with the
  token (logout discards the cookie), on manual re-lock, and at the
  latest 12 hours after it was issued.
- Recovery is always possible: changing the PIN accepts the old PIN
  OR the account password; deleting the PIN requires the account
  password. A user can never lock themselves out permanently.
- Verify attempts are throttled: 5 failures lock verification for
  60 seconds (per user, recorded in privacy.json).
- Auto-lock (per user, stored in privacy.json as ``auto_lock``):
  ``"session"`` (default; grants live until logout / manual lock /
  the 12h cap), ``"immediate"`` (the client revokes grants when an
  app window closes or the tab hides; the server treats it like
  ``"session"``), or an idle timeout in seconds as a string
  (``"60"``/``"300"``/``"900"``/``"1800"``/``"3600"``). Grants carry a
  last-activity stamp (``act``): the client heartbeats it via
  ``POST /activity`` while the user is active, and the guard treats a
  grant as expired once it has been idle longer than the configured
  timeout (the 12h absolute cap still applies). Changing the setting
  therefore takes effect on the next guard check.

The "app" scope has no data endpoints of its own — it is the
workspace gate the frontend holds after login, backed by the same
verify endpoint.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import secrets
import time
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Cookie, Depends, Header, HTTPException
from pydantic import BaseModel

from chiron.api.routers.auth import TokenPayload, require_auth
from chiron.multi_user.paths import USERS_ROOT

router = APIRouter(prefix="/api/chiron/privacy", tags=["chiron"])

SCOPES = ("email", "notes", "library", "gallery", "app")
_PIN_RE = re.compile(r"^\d{4,8}$")
_PBKDF2_ITERATIONS = 200_000
_GRANT_TTL_SECONDS = 12 * 3600
_MAX_VERIFY_FAILURES = 5
_VERIFY_LOCKOUT_SECONDS = 60
# Auto-lock choices: "session" (no idle expiry), "immediate"
# (client-driven), or an idle timeout in seconds (stored as string).
_AUTO_LOCK_VALUES = ("immediate", "60", "300", "900", "1800", "3600", "session")


def _auto_lock(user_id: str) -> str:
    value = _privacy(user_id).get("auto_lock")
    return value if value in _AUTO_LOCK_VALUES else "session"


# ---------------------------------------------------------------------------
# Storage
# ---------------------------------------------------------------------------


def _user_dir(user_id: str) -> Path:
    safe = "".join(c for c in user_id if c.isalnum() or c in ("-", "_")) or "local"
    d = USERS_ROOT / safe / "chiron"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _read_json(user_id: str, name: str) -> dict[str, Any]:
    try:
        path = _user_dir(user_id) / name
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


def _write_json(user_id: str, name: str, data: dict[str, Any]) -> None:
    (_user_dir(user_id) / name).write_text(
        json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8"
    )


def _privacy(user_id: str) -> dict[str, Any]:
    data = _read_json(user_id, "privacy.json")
    locks = data.get("locks")
    if not isinstance(locks, dict):
        locks = {}
    data["locks"] = {scope: bool(locks.get(scope)) for scope in SCOPES}
    return data


# ---------------------------------------------------------------------------
# PIN hashing / account password
# ---------------------------------------------------------------------------


def _hash_pin(pin: str) -> dict[str, Any]:
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", pin.encode(), salt, _PBKDF2_ITERATIONS)
    return {
        "algo": "pbkdf2_sha256",
        "iterations": _PBKDF2_ITERATIONS,
        "salt": salt.hex(),
        "hash": digest.hex(),
    }


def _check_pin(user_id: str, pin: str) -> bool:
    record = _privacy(user_id).get("pin")
    if not isinstance(record, dict) or not record.get("hash"):
        return False
    try:
        digest = hashlib.pbkdf2_hmac(
            "sha256",
            pin.encode(),
            bytes.fromhex(str(record["salt"])),
            int(record.get("iterations") or _PBKDF2_ITERATIONS),
        )
    except Exception:
        return False
    return hmac.compare_digest(digest.hex(), str(record["hash"]))


def _check_account_password(username: str, password: str) -> bool:
    if not password:
        return False
    try:
        from chiron.services.auth import _load_users, verify_password

        record = _load_users().get(username) or {}
        hashed = str(record.get("hash") or "")
        return bool(hashed) and verify_password(password, hashed)
    except Exception:
        return False


# ---------------------------------------------------------------------------
# Session grants
# ---------------------------------------------------------------------------


def _token_key(authorization: str | None, dt_token: str | None) -> str:
    raw = ""
    if authorization and authorization.lower().startswith("bearer "):
        raw = authorization[7:].strip()
    if not raw and dt_token:
        raw = dt_token.strip()
    return hashlib.sha256(raw.encode()).hexdigest() if raw else ""


def _grants(user_id: str) -> dict[str, Any]:
    data = _read_json(user_id, "privacy-grants.json")
    now = time.time()
    auto = _auto_lock(user_id)
    idle_limit = int(auto) if auto.isdigit() else None
    live = {}
    for k, v in data.items():
        if not isinstance(v, dict) or float(v.get("exp") or 0) <= now:
            continue
        # Timed auto-lock: a grant dies once it has been idle (no
        # client activity heartbeat) longer than the configured
        # timeout, regardless of the 12h absolute cap.
        if idle_limit is not None and now - float(v.get("act") or 0) > idle_limit:
            continue
        live[k] = v
    if len(live) != len(data):
        _write_json(user_id, "privacy-grants.json", live)
    return live


def unlocked_scopes(user_id: str, token_key: str) -> list[str]:
    if not token_key:
        return []
    entry = _grants(user_id).get(token_key) or {}
    scopes = entry.get("scopes")
    return [s for s in scopes if s in SCOPES] if isinstance(scopes, list) else []


def is_unlocked(user_id: str, token_key: str, scope: str) -> bool:
    return scope in unlocked_scopes(user_id, token_key)


def _grant(user_id: str, token_key: str, scope: str) -> None:
    if not token_key:
        return
    grants = _grants(user_id)
    entry = grants.get(token_key) or {"scopes": []}
    scopes = set(entry.get("scopes") or [])
    scopes.add(scope)
    now = time.time()
    grants[token_key] = {
        "scopes": sorted(scopes),
        "exp": now + _GRANT_TTL_SECONDS,
        "act": now,
    }
    _write_json(user_id, "privacy-grants.json", grants)


def _revoke(user_id: str, token_key: str, scope: str | None) -> None:
    grants = _grants(user_id)
    if scope is None:
        grants.pop(token_key, None)
    elif token_key in grants:
        scopes = [s for s in grants[token_key].get("scopes") or [] if s != scope]
        if scopes:
            grants[token_key]["scopes"] = scopes
        else:
            grants.pop(token_key, None)
    _write_json(user_id, "privacy-grants.json", grants)


# ---------------------------------------------------------------------------
# Guard dependency for data routers
# ---------------------------------------------------------------------------


def privacy_guard(scope: str):
    """FastAPI dependency: 403 {"code": "locked"} while `scope` is
    locked for this user and the session holds no grant for it."""

    async def _dep(
        user: TokenPayload = Depends(require_auth),
        authorization: str | None = Header(default=None, alias="Authorization"),
        dt_token: str | None = Cookie(default=None),
    ) -> None:
        if user is None:
            return
        privacy = _privacy(user.user_id)
        if not privacy["locks"].get(scope):
            return
        if is_unlocked(user.user_id, _token_key(authorization, dt_token), scope):
            return
        raise HTTPException(status_code=403, detail={"code": "locked", "scope": scope})

    return _dep


def library_guard():
    """Guard for the shared library data endpoints.

    Gallery is a view over the same library data, so the client
    declares which app is asking via ``X-Chiron-Scope`` (``gallery``
    from the Gallery window, ``library`` otherwise) and that scope's
    lock applies.
    """

    async def _dep(
        user: TokenPayload = Depends(require_auth),
        authorization: str | None = Header(default=None, alias="Authorization"),
        dt_token: str | None = Cookie(default=None),
        x_chiron_scope: str | None = Header(default=None, alias="X-Chiron-Scope"),
    ) -> None:
        if user is None:
            return
        scope = x_chiron_scope if x_chiron_scope in ("library", "gallery") else "library"
        privacy = _privacy(user.user_id)
        if not privacy["locks"].get(scope):
            return
        if is_unlocked(user.user_id, _token_key(authorization, dt_token), scope):
            return
        raise HTTPException(status_code=403, detail={"code": "locked", "scope": scope})

    return _dep


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------


class PinBody(BaseModel):
    pin: str


class ChangePinBody(BaseModel):
    new_pin: str
    old_pin: str | None = None
    password: str | None = None


class PasswordBody(BaseModel):
    password: str


class VerifyBody(BaseModel):
    pin: str
    scope: str


class LockBody(BaseModel):
    scope: str | None = None


class AutoLockBody(BaseModel):
    value: str


class LocksBody(BaseModel):
    locks: dict[str, bool]
    password: str | None = None


def _validate_pin(pin: str) -> str:
    pin = (pin or "").strip()
    if not _PIN_RE.match(pin):
        raise HTTPException(status_code=400, detail="PIN must be 4-8 digits")
    return pin


@router.get("/status")
async def privacy_status(
    user: TokenPayload = Depends(require_auth),
    authorization: str | None = Header(default=None, alias="Authorization"),
    dt_token: str | None = Cookie(default=None),
) -> dict[str, Any]:
    privacy = _privacy(user.user_id)
    return {
        "pin_set": bool(privacy.get("pin")),
        "locks": privacy["locks"],
        "unlocked": unlocked_scopes(user.user_id, _token_key(authorization, dt_token)),
        "auto_lock": _auto_lock(user.user_id),
    }


@router.post("/set-pin")
async def set_pin(body: PinBody, user: TokenPayload = Depends(require_auth)) -> dict[str, Any]:
    privacy = _privacy(user.user_id)
    if privacy.get("pin"):
        raise HTTPException(status_code=409, detail="PIN already set; use change-pin")
    privacy["pin"] = _hash_pin(_validate_pin(body.pin))
    privacy.pop("verify_failures", None)
    _write_json(user.user_id, "privacy.json", privacy)
    return {"pin_set": True}


@router.post("/change-pin")
async def change_pin(
    body: ChangePinBody, user: TokenPayload = Depends(require_auth)
) -> dict[str, Any]:
    privacy = _privacy(user.user_id)
    if not privacy.get("pin"):
        raise HTTPException(status_code=404, detail="No PIN set")
    ok = (body.old_pin and _check_pin(user.user_id, body.old_pin.strip())) or (
        body.password and _check_account_password(user.username, body.password)
    )
    if not ok:
        raise HTTPException(status_code=403, detail="Old PIN or account password required")
    privacy["pin"] = _hash_pin(_validate_pin(body.new_pin))
    privacy.pop("verify_failures", None)
    _write_json(user.user_id, "privacy.json", privacy)
    return {"pin_set": True}


@router.post("/delete-pin")
async def delete_pin(
    body: PasswordBody, user: TokenPayload = Depends(require_auth)
) -> dict[str, Any]:
    if not _check_account_password(user.username, body.password):
        raise HTTPException(status_code=403, detail="Account password required")
    privacy = _privacy(user.user_id)
    privacy["pin"] = None
    privacy["locks"] = {scope: False for scope in SCOPES}
    privacy.pop("verify_failures", None)
    _write_json(user.user_id, "privacy.json", privacy)
    _write_json(user.user_id, "privacy-grants.json", {})
    return {"pin_set": False}


@router.post("/verify")
async def verify_pin(
    body: VerifyBody,
    user: TokenPayload = Depends(require_auth),
    authorization: str | None = Header(default=None, alias="Authorization"),
    dt_token: str | None = Cookie(default=None),
) -> dict[str, Any]:
    scope = body.scope if body.scope in SCOPES else None
    if scope is None:
        raise HTTPException(status_code=400, detail="unknown scope")
    privacy = _privacy(user.user_id)
    failures = privacy.get("verify_failures") or {}
    locked_until = float(failures.get("locked_until") or 0)
    if locked_until > time.time():
        raise HTTPException(status_code=429, detail="Too many attempts; try again shortly")
    if not _check_pin(user.user_id, (body.pin or "").strip()):
        count = int(failures.get("count") or 0) + 1
        record: dict[str, Any] = {"count": count}
        if count >= _MAX_VERIFY_FAILURES:
            record = {"count": 0, "locked_until": time.time() + _VERIFY_LOCKOUT_SECONDS}
        privacy["verify_failures"] = record
        _write_json(user.user_id, "privacy.json", privacy)
        raise HTTPException(status_code=403, detail="Incorrect PIN")
    if failures:
        privacy.pop("verify_failures", None)
        _write_json(user.user_id, "privacy.json", privacy)
    key = _token_key(authorization, dt_token)
    _grant(user.user_id, key, scope)
    return {"unlocked": unlocked_scopes(user.user_id, key)}


@router.post("/lock")
async def lock_now(
    body: LockBody,
    user: TokenPayload = Depends(require_auth),
    authorization: str | None = Header(default=None, alias="Authorization"),
    dt_token: str | None = Cookie(default=None),
) -> dict[str, Any]:
    key = _token_key(authorization, dt_token)
    scope = body.scope if body.scope in SCOPES else None
    _revoke(user.user_id, key, scope)
    return {"unlocked": unlocked_scopes(user.user_id, key)}


@router.put("/locks")
async def set_locks(body: LocksBody, user: TokenPayload = Depends(require_auth)) -> dict[str, Any]:
    privacy = _privacy(user.user_id)
    new_locks = {scope: bool(body.locks.get(scope)) for scope in SCOPES}
    if any(new_locks.values()) and not privacy.get("pin"):
        raise HTTPException(status_code=400, detail="Set a PIN before enabling locks")
    turning_off = [s for s in SCOPES if privacy["locks"].get(s) and not new_locks[s]]
    if turning_off and not _check_account_password(user.username, body.password or ""):
        raise HTTPException(
            status_code=403, detail="Account password required to disable a lock"
        )
    privacy["locks"] = new_locks
    _write_json(user.user_id, "privacy.json", privacy)
    return {"locks": new_locks}


@router.put("/auto-lock")
async def set_auto_lock(
    body: AutoLockBody, user: TokenPayload = Depends(require_auth)
) -> dict[str, Any]:
    if body.value not in _AUTO_LOCK_VALUES:
        raise HTTPException(status_code=400, detail="Unknown auto-lock value")
    privacy = _privacy(user.user_id)
    privacy["auto_lock"] = body.value
    _write_json(user.user_id, "privacy.json", privacy)
    return {"auto_lock": body.value}


@router.post("/activity")
async def privacy_activity(
    user: TokenPayload = Depends(require_auth),
    authorization: str | None = Header(default=None),
    dt_token: str | None = Cookie(default=None),
) -> dict[str, Any]:
    """Client heartbeat: while the user is active in the app, this
    refreshes the idle stamp on the session's grants so a timed
    auto-lock only bites after real inactivity."""
    key = _token_key(authorization, dt_token)
    if key:
        grants = _grants(user.user_id)
        entry = grants.get(key)
        if isinstance(entry, dict):
            entry["act"] = time.time()
            grants[key] = entry
            _write_json(user.user_id, "privacy-grants.json", grants)
    return {"unlocked": unlocked_scopes(user.user_id, key)}
