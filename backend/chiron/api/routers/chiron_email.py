"""Chiron per-user email (IMAP/SMTP) — fork addition, M3.

Multiple mail accounts per user, configured in-app (multi-account,
Nov 2026). The accounts live in one per-user JSON sidecar
(data/users/<uid>/chiron/email.json), following the chiron_library.py
pattern: {"version": 2, "active_id": "<id>", "accounts": [...]}. A v1
file (one bare account dict) is migrated in place on first read. The
account marked active is the one the mailbox endpoints use unless the
caller passes ?account=<id>. The password is never returned by the API
(GET reports ``password_set`` instead) and is stored reversibly
obfuscated (base64 + XOR keystream derived from the user id) — the
codebase has no Fernet/encryption helper to reuse, so this is
dev-stage obfuscation, NOT real encryption. Flagged in NOTES.md; swap
for a real KMS/Fernet store before any production use.

Endpoints (all require_auth), prefix /api/chiron/email:
- GET  /account                 config without password
- PUT  /account                 save config ("***"/"" password keeps stored)
- POST /test                    try IMAP login + SMTP connect/login
- GET  /folders                 IMAP folder list
- GET  /messages                newest-first list (headers + snippet, PEEK)
- GET  /messages/{uid}          full message (marks seen on the server)
- POST /send                    SMTP send + best-effort APPEND to Sent
- GET  /autodiscover?email=     best-effort IMAP/SMTP server lookup for the
                                connect form (Mozilla ISPDB -> the domain's
                                own autoconfig -> RFC 6186 SRV via DoH);
                                stores nothing, misses report found:false
- GET  /oauth/providers         which OAuth providers are configured

OAuth (second router, prefix /api/email; client credentials come from the
CHIRON_GOOGLE_OAUTH_* / CHIRON_MS_OAUTH_* environment variables):
- GET  /oauth/{provider}/start     302 to the provider consent page
- GET  /oauth/{provider}/callback  code exchange; stores the account with
                                auth_type="oauth" + obfuscated refresh
                                token, then 302 back to the SPA with an
                                ?oauth=ok|error marker. Access tokens are
                                minted from the refresh token on demand
                                (XOAUTH2) and never stored.

All blocking IMAP/SMTP IO runs in asyncio.to_thread with ~20s timeouts.
Upstream mail errors surface as HTTP 502 with a short message.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import html as html_mod
import imaplib
import json
import os
import re
import secrets
import smtplib
import ssl
import time
import uuid
import xml.etree.ElementTree as ET
from email import policy
from email.message import EmailMessage
from email.parser import BytesParser
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

import httpx
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import RedirectResponse
from pydantic import BaseModel

from chiron.api.routers.auth import TokenPayload, require_admin, require_auth
from chiron.api.routers.chiron_privacy import privacy_guard
from chiron.multi_user.paths import USERS_ROOT

router = APIRouter(
    prefix="/api/chiron/email",
    tags=["chiron"],
    dependencies=[Depends(privacy_guard("email"))],
)
# OAuth consent routes live at the exact public paths the providers are
# registered with: /api/email/oauth/<provider>/start|callback.
oauth_router = APIRouter(prefix="/api/email", tags=["chiron"])
# The synced-contacts book lives outside the /email prefix
# (GET /api/chiron/contacts) but behind the same email PIN gate.
contacts_router = APIRouter(
    prefix="/api/chiron",
    tags=["chiron"],
    dependencies=[Depends(privacy_guard("email"))],
)

TIMEOUT = 20
_OBF_PREFIX = "obf1:"


# ── per-user storage (mirrors chiron_library.py) ──────────────────────────

def _user_dir(user_id: str) -> Path:
    safe = "".join(c for c in user_id if c.isalnum() or c in ("-", "_")) or "local"
    d = USERS_ROOT / safe / "chiron"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _read_json(path: Path, default: Any) -> Any:
    try:
        if path.exists():
            return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        pass
    return default


def _write_json(path: Path, data: Any) -> None:
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")


# ── password obfuscation (dev-stage; NOT encryption) ──────────────────────

def _keystream(user_id: str, n: int) -> bytes:
    seed = hashlib.sha256(f"chiron-email-v1:{user_id}".encode("utf-8")).digest()
    out = bytearray()
    block = seed
    while len(out) < n:
        out.extend(block)
        block = hashlib.sha256(block).digest()
    return bytes(out[:n])


def _obfuscate(user_id: str, plain: str) -> str:
    raw = plain.encode("utf-8")
    xored = bytes(b ^ k for b, k in zip(raw, _keystream(user_id, len(raw))))
    return _OBF_PREFIX + base64.b64encode(xored).decode("ascii")


def _deobfuscate(user_id: str, stored: str) -> str:
    if not stored:
        return ""
    if not stored.startswith(_OBF_PREFIX):
        return stored  # legacy/plaintext value
    try:
        raw = base64.b64decode(stored[len(_OBF_PREFIX):])
        plain = bytes(b ^ k for b, k in zip(raw, _keystream(user_id, len(raw))))
        return plain.decode("utf-8")
    except Exception:
        return ""


# ── account config ────────────────────────────────────────────────────────

class EmailAccountIn(BaseModel):
    email: str = ""
    display_name: str = ""
    imap_host: str = ""
    imap_port: int = 993
    smtp_host: str = ""
    smtp_port: int = 465
    username: str = ""
    password: str = ""


def _config_path(user_id: str) -> Path:
    return _user_dir(user_id) / "email.json"


def _new_account_id() -> str:
    return uuid.uuid4().hex[:12]


def _blank_account() -> dict:
    return {
        "id": _new_account_id(),
        "email": "",
        "display_name": "",
        "imap_host": "",
        "imap_port": 993,
        "smtp_host": "",
        "smtp_port": 465,
        "username": "",
        "password": "",
        "auth_type": "password",
        "oauth_provider": "",
        "refresh_token": "",
        # Google sync state (services/google_sync.py); only meaningful
        # for Google OAuth accounts. `scopes` is what the provider
        # actually granted at connect time.
        "scopes": [],
        "sync_calendar": True,
        "sync_contacts": True,
        "last_calendar_sync": None,
        "last_contacts_sync": None,
        "calendar_sync_error": None,
        "contacts_sync_error": None,
        "google_calendar_id": "",
    }


def _normalize_account(raw: Any) -> dict | None:
    """A stored account dict with defaults filled in, or None."""
    if not isinstance(raw, dict):
        return None
    cfg = _blank_account()
    for key in cfg:
        if key in raw and raw[key] is not None:
            cfg[key] = raw[key]
    cfg["imap_port"] = int(cfg["imap_port"] or 993)
    cfg["smtp_port"] = int(cfg["smtp_port"] or 465)
    if not cfg["id"]:
        cfg["id"] = _new_account_id()
    return cfg


def _read_store(user_id: str) -> dict:
    """The per-user account store.

    v2 shape: {"version": 2, "active_id": "<id>"|None,
    "accounts": [<account dict>, ...]}. A v1 file (one bare account
    dict) is migrated in place on first read: the account keeps every
    field, gains an id, and becomes the active account.
    """
    path = _config_path(user_id)
    data = _read_json(path, None)
    if isinstance(data, dict) and isinstance(data.get("accounts"), list):
        accounts = [a for a in (_normalize_account(x) for x in data["accounts"]) if a]
        active = data.get("active_id")
        if active not in [a["id"] for a in accounts]:
            active = accounts[0]["id"] if accounts else None
        return {"version": 2, "active_id": active, "accounts": accounts}
    if isinstance(data, dict) and data.get("imap_host"):
        account = _normalize_account(data)
        store = {"version": 2, "active_id": account["id"] if account else None,
                 "accounts": [account] if account else []}
        _write_json(path, store)
        return store
    return {"version": 2, "active_id": None, "accounts": []}


def _write_store(user_id: str, store: dict) -> None:
    _write_json(_config_path(user_id), store)


def _resolve(store: dict, account_id: str | None) -> dict | None:
    accounts = store["accounts"]
    if not accounts:
        return None
    if account_id:
        for a in accounts:
            if a["id"] == account_id:
                return a
        return None
    active = store.get("active_id")
    for a in accounts:
        if a["id"] == active:
            return a
    return accounts[0]


def _load(user_id: str, account_id: str | None = None) -> dict | None:
    """Stored account with secrets deobfuscated, or None.

    No account_id = the active account (first account as fallback).
    """
    store = _read_store(user_id)
    raw = _resolve(store, account_id)
    if raw is None:
        return None
    cfg = dict(raw)
    cfg["password"] = _deobfuscate(user_id, str(raw.get("password") or ""))
    cfg["refresh_token"] = _deobfuscate(user_id, str(raw.get("refresh_token") or ""))
    cfg.setdefault("auth_type", "password")
    # Private helpers for the OAuth refresh write-back; never persisted
    # (writes go through the store) and never exposed (_public builds
    # its dict explicitly).
    cfg["user_id"] = user_id
    return cfg


def _public(cfg: dict) -> dict:
    return {
        "id": cfg.get("id", ""),
        "configured": True,
        "email": cfg.get("email", ""),
        "display_name": cfg.get("display_name", ""),
        "imap_host": cfg.get("imap_host", ""),
        "imap_port": int(cfg.get("imap_port") or 993),
        "smtp_host": cfg.get("smtp_host", ""),
        "smtp_port": int(cfg.get("smtp_port") or 465),
        "username": cfg.get("username", ""),
        "password_set": bool(cfg.get("password")),
        "auth_type": cfg.get("auth_type") or "password",
        "oauth_provider": cfg.get("oauth_provider") or "",
        "scopes": list(cfg.get("scopes") or []),
        "sync_calendar": bool(cfg.get("sync_calendar", True)),
        "sync_contacts": bool(cfg.get("sync_contacts", True)),
        "last_calendar_sync": cfg.get("last_calendar_sync"),
        "last_contacts_sync": cfg.get("last_contacts_sync"),
        "calendar_sync_error": cfg.get("calendar_sync_error"),
        "contacts_sync_error": cfg.get("contacts_sync_error"),
        "google_calendar_id": cfg.get("google_calendar_id") or "",
    }


def _require_cfg(user_id: str, account_id: str | None = None) -> dict:
    cfg = _load(user_id, account_id)
    if cfg is None:
        raise HTTPException(status_code=400, detail="Akun email belum dikonfigurasi")
    return cfg


def _bad_gateway(exc: Exception) -> HTTPException:
    msg = str(exc).strip() or exc.__class__.__name__
    return HTTPException(status_code=502, detail=f"Server email bermasalah: {msg[:200]}")


# ── account endpoints ─────────────────────────────────────────────────────

@router.get("/account")
async def account_get(payload: TokenPayload = Depends(require_auth)) -> dict:
    cfg = _load(payload.user_id)
    if cfg is None:
        return {"configured": False}
    return _public(cfg)


@router.get("/accounts")
async def accounts_list(payload: TokenPayload = Depends(require_auth)) -> dict:
    store = _read_store(payload.user_id)
    return {"accounts": [_public(a) for a in store["accounts"]],
            "active_id": store.get("active_id")}


@router.post("/accounts")
async def account_create(body: EmailAccountIn,
                         payload: TokenPayload = Depends(require_auth)) -> dict:
    uid = payload.user_id
    if not body.email.strip() or not body.imap_host.strip():
        raise HTTPException(status_code=422,
                            detail="Alamat email dan server IMAP wajib diisi")
    store = _read_store(uid)
    clash = body.email.strip().lower()
    if any((a.get("email") or "").lower() == clash for a in store["accounts"]):
        raise HTTPException(status_code=409,
                            detail="Akun dengan alamat email itu sudah ada")
    password = body.password if body.password not in ("", "***") else ""
    stored = {
        "id": _new_account_id(),
        "email": body.email.strip(),
        "display_name": body.display_name.strip(),
        "imap_host": body.imap_host.strip(),
        "imap_port": int(body.imap_port or 993),
        "smtp_host": body.smtp_host.strip(),
        "smtp_port": int(body.smtp_port or 465),
        "username": body.username.strip(),
        "password": _obfuscate(uid, password) if password else "",
        "auth_type": "password",
        "oauth_provider": "",
        "refresh_token": "",
    }
    store["accounts"].append(stored)
    # The account just added becomes the active one.
    store["active_id"] = stored["id"]
    _write_store(uid, store)
    return _public({**stored, "password": password})


@router.delete("/accounts/{account_id}")
async def account_delete(account_id: str,
                         payload: TokenPayload = Depends(require_auth)) -> dict:
    uid = payload.user_id
    store = _read_store(uid)
    if not any(a["id"] == account_id for a in store["accounts"]):
        raise HTTPException(status_code=404, detail="Akun tidak ditemukan")
    store["accounts"] = [a for a in store["accounts"] if a["id"] != account_id]
    if store.get("active_id") == account_id:
        store["active_id"] = store["accounts"][0]["id"] if store["accounts"] else None
    _write_store(uid, store)
    return {"ok": True,
            "accounts": [_public(a) for a in store["accounts"]],
            "active_id": store.get("active_id")}


@router.post("/accounts/{account_id}/activate")
async def account_activate(account_id: str,
                           payload: TokenPayload = Depends(require_auth)) -> dict:
    uid = payload.user_id
    store = _read_store(uid)
    target = _resolve(store, account_id)
    if target is None:
        raise HTTPException(status_code=404, detail="Akun tidak ditemukan")
    store["active_id"] = target["id"]
    _write_store(uid, store)
    return _public(target)


class SyncPrefsIn(BaseModel):
    sync_calendar: bool | None = None
    sync_contacts: bool | None = None


@router.patch("/accounts/{account_id}/sync-prefs")
async def account_sync_prefs(account_id: str, body: SyncPrefsIn,
                             payload: TokenPayload = Depends(require_auth)) -> dict:
    uid = payload.user_id
    store = _read_store(uid)
    target = _resolve(store, account_id)
    if target is None:
        raise HTTPException(status_code=404, detail="Akun tidak ditemukan")
    if body.sync_calendar is not None:
        target["sync_calendar"] = bool(body.sync_calendar)
    if body.sync_contacts is not None:
        target["sync_contacts"] = bool(body.sync_contacts)
    _write_store(uid, store)
    return _public(target)


@router.post("/accounts/{account_id}/sync")
async def account_sync_now(account_id: str,
                           payload: TokenPayload = Depends(require_auth)) -> dict:
    """Run the Google sync for this account right now (per its opt-ins).

    Always answers 200 with the per-half outcome; a permission gap is
    reported on the account as *_sync_error="needs_reconnect", not as
    an HTTP failure.
    """
    uid = payload.user_id
    store = _read_store(uid)
    if _resolve(store, account_id) is None:
        raise HTTPException(status_code=404, detail="Akun tidak ditemukan")
    from chiron.services.google_sync import sync_account

    result = await sync_account(uid, account_id)
    fresh = _load(uid, account_id)
    return {"result": result,
            "account": _public(fresh) if fresh is not None else None}


@contacts_router.get("/contacts")
async def contacts_list(q: str = "", limit: int = 30,
                        payload: TokenPayload = Depends(require_auth)) -> dict:
    """The user's synced address book (Google contacts), for the
    compose form's address suggestions."""
    from chiron.services.google_sync import search_contacts

    items = search_contacts(payload.user_id, q, limit=max(1, min(limit, 100)))
    return {"contacts": items, "total": len(items)}


@router.put("/account")
async def account_put(body: EmailAccountIn, payload: TokenPayload = Depends(require_auth)) -> dict:
    uid = payload.user_id
    store = _read_store(uid)
    existing = _resolve(store, None)
    # An empty save clears the active account (the disconnect flow):
    # that account is removed, the rest are untouched.
    if not body.imap_host.strip():
        if existing is not None:
            store["accounts"] = [a for a in store["accounts"] if a["id"] != existing["id"]]
            if store.get("active_id") == existing["id"]:
                store["active_id"] = store["accounts"][0]["id"] if store["accounts"] else None
            _write_store(uid, store)
        return {"configured": False}
    password = body.password
    if password in ("", "***"):
        password = _deobfuscate(uid, str(existing.get("password") or "")) if existing else ""
    stored = {
        "id": existing["id"] if existing else _new_account_id(),
        "email": body.email.strip(),
        "display_name": body.display_name.strip(),
        "imap_host": body.imap_host.strip(),
        "imap_port": int(body.imap_port or 993),
        "smtp_host": body.smtp_host.strip(),
        "smtp_port": int(body.smtp_port or 465),
        "username": body.username.strip(),
        "password": _obfuscate(uid, password) if password else "",
        # A manual save is always a password account; it replaces any
        # OAuth link on the active account (the disconnect flow relies
        # on this clearing too).
        "auth_type": "password",
        "oauth_provider": "",
        "refresh_token": "",
    }
    if existing is not None:
        store["accounts"] = [stored if a["id"] == existing["id"] else a
                             for a in store["accounts"]]
    else:
        store["accounts"].append(stored)
        store["active_id"] = stored["id"]
    _write_store(uid, store)
    return _public({**stored, "password": password})


# ── server autodiscovery ──────────────────────────────────────────────────
# Best-effort lookup of a domain's IMAP/SMTP servers for the connect form:
# Mozilla ISPDB, then the domain's own autoconfig, then RFC 6186 SRV
# records via DNS-over-HTTPS. Nothing is stored, and upstream failures are
# never surfaced raw: any miss simply reports {"found": false}.

_LABEL = r"[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?"
_EMAIL_RE = re.compile(rf"^[A-Za-z0-9.!#$%&'*+/=?^_`{{|}}~-]+@({_LABEL}(?:\.{_LABEL})+)$")
_HOST_RE = re.compile(rf"^{_LABEL}(?:\.{_LABEL})+$")

_AUTOCONFIG_PER_SOURCE = 2.5  # seconds, per HTTP request
_AUTOCONFIG_BUDGET = 5.0      # seconds, whole discovery


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _parse_autoconfig(xml_text: str) -> dict | None:
    """Parse a Thunderbird config-v1.1 document into server settings.

    ElementTree never resolves external entities; DOCTYPE/ENTITY input is
    rejected up front anyway. Returns None when nothing usable is found.
    """
    if "<!DOCTYPE" in xml_text or "<!ENTITY" in xml_text:
        return None
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return None

    def servers(kind: str, want: str) -> list[dict]:
        out: list[dict] = []
        for el in root.iter():
            if _local_name(el.tag) != kind:
                continue
            etype = (el.get("type") or "").lower()
            if want == "imap" and etype != "imap":
                continue
            if want == "smtp" and etype not in ("", "smtp"):
                continue
            entry: dict[str, str] = {}
            for child in el:
                name = _local_name(child.tag)
                if name in ("hostname", "port", "socketType", "username"):
                    entry[name] = (child.text or "").strip()
            host = entry.get("hostname", "").lower()
            if host and _HOST_RE.match(host):
                entry["hostname"] = host
                out.append(entry)
        return out

    def pick(entries: list[dict]) -> dict | None:
        # Prefer TLS-wrapped servers over STARTTLS over anything else.
        for want in ("SSL", "STARTTLS"):
            for e in entries:
                if (e.get("socketType") or "").upper() == want:
                    return e
        return entries[0] if entries else None

    imap = pick(servers("incomingServer", "imap"))
    smtp = pick(servers("outgoingServer", "smtp"))
    if imap is None and smtp is None:
        return None

    provider = ""
    for el in root.iter():
        if _local_name(el.tag) == "displayName" and el.text and el.text.strip():
            candidate = el.text.strip()
            # Some servers (e.g. Mox) put a template like %EMAILADDRESS%
            # in displayName — that is not a human provider name.
            if "%" not in candidate:
                provider = candidate
                break

    def port_of(entry: dict | None, default: int) -> int | None:
        if entry is None:
            return None
        try:
            return int(entry["port"]) if entry.get("port") else default
        except ValueError:
            return default

    username = (imap or {}).get("username") or (smtp or {}).get("username") or None
    return {
        "provider": provider,
        "imap_host": imap["hostname"] if imap else None,
        "imap_port": port_of(imap, 993),
        "smtp_host": smtp["hostname"] if smtp else None,
        "smtp_port": port_of(smtp, 465),
        "username_pattern": username,
    }


async def _srv_lookup(client: httpx.AsyncClient, name: str,
                      timeout: float) -> tuple[str, int] | None:
    """Lowest-priority SRV target for *name* via Google DNS-over-HTTPS."""
    try:
        r = await client.get("https://dns.google/resolve",
                             params={"name": name, "type": "SRV"},
                             headers={"Accept": "application/dns-json"},
                             timeout=timeout)
        if r.status_code != 200:
            return None
        answers = r.json().get("Answer") or []
    except Exception:  # noqa: BLE001
        return None
    best: tuple[int, str, int] | None = None
    for ans in answers:
        if not isinstance(ans, dict) or ans.get("type") != 33:
            continue
        parts = str(ans.get("data") or "").split()
        if len(parts) != 4:
            continue
        try:
            priority, port = int(parts[0]), int(parts[2])
        except ValueError:
            continue
        host = parts[3].rstrip(".").lower()
        if not _HOST_RE.match(host):
            continue
        if best is None or priority < best[0]:
            best = (priority, host, port)
    if best is None:
        return None
    return best[1], best[2]


async def _autodiscover(domain: str) -> dict:
    result: dict[str, Any] = {
        "found": False, "provider": "", "imap_host": None, "imap_port": None,
        "smtp_host": None, "smtp_port": None, "username_pattern": None,
    }
    deadline = time.monotonic() + _AUTOCONFIG_BUDGET

    def budget() -> float:
        return min(_AUTOCONFIG_PER_SOURCE, max(0.0, deadline - time.monotonic()))

    async with httpx.AsyncClient(follow_redirects=True) as client:
        for url in (f"https://autoconfig.thunderbird.net/v1.1/{domain}",
                    f"https://autoconfig.{domain}/mail/config-v1.1.xml"):
            if result["imap_host"] or budget() <= 0:
                break
            try:
                r = await client.get(url, timeout=budget())
                if r.status_code == 200:
                    parsed = _parse_autoconfig(r.text)
                    if parsed:
                        for key, value in parsed.items():
                            if value is not None:
                                result[key] = value
            except Exception:  # noqa: BLE001
                pass
        if not result["imap_host"] and budget() > 0:
            srv = await _srv_lookup(client, f"_imaps._tcp.{domain}", budget())
            if srv:
                result["imap_host"], result["imap_port"] = srv
        if not result["smtp_host"] and budget() > 0:
            srv = await _srv_lookup(client, f"_submission._tcp.{domain}", budget())
            if srv:
                result["smtp_host"] = srv[0]
                result["smtp_port"] = srv[1] or 587
    if not result["provider"] and (result["imap_host"] or result["smtp_host"]):
        result["provider"] = domain
    result["found"] = bool(result["imap_host"] or result["smtp_host"])
    return result


@router.get("/autodiscover")
async def autodiscover(email: str,
                       payload: TokenPayload = Depends(require_auth)) -> dict:
    addr = (email or "").strip()
    m = _EMAIL_RE.match(addr)
    domain = m.group(1).lower() if m else ""
    labels = domain.split(".") if domain else []
    if (not m or len(addr) > 254 or len(domain) > 253 or not labels
            or not re.fullmatch(r"[A-Za-z]{2,}", labels[-1])):
        raise HTTPException(status_code=422, detail="Alamat email tidak valid")
    return await _autodiscover(domain)


# ── OAuth sign-in (Google / Microsoft) ────────────────────────────────────
# Authorization-code flow. Client credentials come from the environment
# (CHIRON_GOOGLE_OAUTH_CLIENT_ID/SECRET, CHIRON_MS_OAUTH_CLIENT_ID/SECRET);
# a provider without credentials reports "not configured" and its start
# endpoint answers 503. Only the refresh token is stored (obfuscated like
# the password, same email.json); access tokens are minted on demand.

_OAUTH_PROVIDERS: dict[str, dict[str, Any]] = {
    "google": {
        "label": "Google",
        "auth_url": "https://accounts.google.com/o/oauth2/v2/auth",
        "token_url": "https://oauth2.googleapis.com/token",
        "userinfo_url": "https://openidconnect.googleapis.com/v1/userinfo",
        # Calendar + contacts (read-only) scopes ride along with mail:
        # a connected Google account feeds the Google sync (services/
        # google_sync.py) — calendar events into the Calendar app and
        # contacts into the compose address book. The scopes Google
        # actually grants come back in the token response and are
        # stored on the account as `scopes`.
        "scopes": ("https://mail.google.com/ "
                   "https://www.googleapis.com/auth/calendar "
                   "https://www.googleapis.com/auth/contacts.readonly "
                   "openid email"),
        "extra_auth": {"access_type": "offline", "prompt": "consent"},
        "imap_host": "imap.gmail.com", "imap_port": 993,
        "smtp_host": "smtp.gmail.com", "smtp_port": 465,
        "env_id": "CHIRON_GOOGLE_OAUTH_CLIENT_ID",
        "env_secret": "CHIRON_GOOGLE_OAUTH_CLIENT_SECRET",
    },
    "microsoft": {
        "label": "Microsoft",
        "auth_url": "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
        "token_url": "https://login.microsoftonline.com/common/oauth2/v2.0/token",
        "userinfo_url": "https://graph.microsoft.com/oidc/userinfo",
        "scopes": ("https://outlook.office.com/IMAP.AccessAsUser.All "
                   "https://outlook.office.com/SMTP.Send "
                   "offline_access openid email"),
        "extra_auth": {},
        "imap_host": "outlook.office365.com", "imap_port": 993,
        "smtp_host": "smtp.office365.com", "smtp_port": 587,
        "env_id": "CHIRON_MS_OAUTH_CLIENT_ID",
        "env_secret": "CHIRON_MS_OAUTH_CLIENT_SECRET",
    },
}

_OAUTH_STATE_TTL = 600.0
_oauth_states: dict[str, tuple[str, str, float]] = {}  # state -> (user, provider, expiry)


def _oauth_client(provider: str) -> tuple[str, str] | None:
    cfgp = _OAUTH_PROVIDERS[provider]
    cid = (os.environ.get(cfgp["env_id"]) or "").strip()
    secret = (os.environ.get(cfgp["env_secret"]) or "").strip()
    if cid and secret:
        return (cid, secret)
    return _oauth_client_stored(provider)


# Admin-managed fallback: OAuth client credentials saved from
# Settings > Email live in a server-level file, the secret obfuscated
# with the same scheme as account passwords (keyed by a fixed server
# string instead of a user id). Environment variables keep
# precedence, so a deployment can still pin them and lock this out.
_OAUTH_CONFIG_PATH = Path(__file__).resolve().parents[3] / "data" / "oauth-clients.json"
_OAUTH_CONFIG_KEY = "_oauth_clients"


def _oauth_config_file() -> dict[str, Any]:
    try:
        data = json.loads(_OAUTH_CONFIG_PATH.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _oauth_client_stored(provider: str) -> tuple[str, str] | None:
    entry = _oauth_config_file().get(provider)
    if not isinstance(entry, dict):
        return None
    cid = str(entry.get("client_id") or "").strip()
    secret = _deobfuscate(_OAUTH_CONFIG_KEY, str(entry.get("client_secret") or "")).strip()
    return (cid, secret) if cid and secret else None


def _public_base() -> str:
    return (os.environ.get("CHIRON_PUBLIC_BASE_URL")
            or "http://127.0.0.1:8001").rstrip("/")


def _redirect_uri(provider: str) -> str:
    return f"{_public_base()}/api/email/oauth/{provider}/callback"


def _new_oauth_state(user_id: str, provider: str) -> str:
    now = time.monotonic()
    for stale in [s for s, v in _oauth_states.items() if v[2] < now]:
        _oauth_states.pop(stale, None)
    state = secrets.token_urlsafe(32)
    _oauth_states[state] = (user_id, provider, now + _OAUTH_STATE_TTL)
    return state


def _pop_oauth_state(state: str) -> tuple[str, str] | None:
    """Single-use: the state is consumed whether it validates or not."""
    entry = _oauth_states.pop(state, None)
    if entry is None or entry[2] < time.monotonic():
        return None
    return entry[0], entry[1]


def _id_token_claims(id_token: str) -> tuple[str, str]:
    """(email, name) from a JWT payload — fallback when userinfo has no
    email. The token arrived directly from the provider's token endpoint
    over TLS, so no signature check is needed for these display claims."""
    try:
        payload = id_token.split(".")[1]
        payload += "=" * (-len(payload) % 4)
        claims = json.loads(base64.urlsafe_b64decode(payload))
        return str(claims.get("email") or ""), str(claims.get("name") or "")
    except Exception:  # noqa: BLE001
        return "", ""


@router.get("/oauth/providers")
async def oauth_providers(payload: TokenPayload = Depends(require_auth)) -> dict:
    return {name: _oauth_client(name) is not None for name in _OAUTH_PROVIDERS}


class OAuthConfigBody(BaseModel):
    client_id: str = ""
    client_secret: str = ""


@oauth_router.get("/oauth/config")
async def oauth_config(payload: TokenPayload = Depends(require_admin)) -> dict:
    """Admin view of the saved OAuth clients. The secret itself is
    never returned, only whether one is stored."""
    assert payload is not None
    stored = _oauth_config_file()
    out: dict[str, Any] = {}
    for name, cfgp in _OAUTH_PROVIDERS.items():
        env_set = bool((os.environ.get(cfgp["env_id"]) or "").strip()
                       and (os.environ.get(cfgp["env_secret"]) or "").strip())
        entry = stored.get(name)
        entry = entry if isinstance(entry, dict) else {}
        out[name] = {
            "client_id": str(entry.get("client_id") or ""),
            "secret_set": bool(entry.get("client_secret")),
            "env_configured": env_set,
            "configured": _oauth_client(name) is not None,
        }
    return out


@oauth_router.put("/oauth/config/{provider}")
async def oauth_config_save(provider: str, body: OAuthConfigBody,
                            payload: TokenPayload = Depends(require_admin)) -> dict:
    """Save (or, with both fields empty, remove) a provider's OAuth
    client. A secret of "" or "***" keeps the stored one."""
    assert payload is not None
    if provider not in _OAUTH_PROVIDERS:
        raise HTTPException(status_code=404, detail="Penyedia OAuth tidak dikenal")
    data = _oauth_config_file()
    cid = body.client_id.strip()
    secret_in = body.client_secret.strip()
    if not cid and not secret_in:
        data.pop(provider, None)
    else:
        entry = data.get(provider)
        entry = dict(entry) if isinstance(entry, dict) else {}
        entry["client_id"] = cid
        if secret_in and secret_in != "***":
            entry["client_secret"] = _obfuscate(_OAUTH_CONFIG_KEY, secret_in)
        data[provider] = entry
    try:
        _OAUTH_CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
        _OAUTH_CONFIG_PATH.write_text(json.dumps(data, indent=1), encoding="utf-8")
    except OSError as ex:
        raise HTTPException(status_code=500, detail=f"Gagal menyimpan konfigurasi OAuth: {ex}")
    return {"ok": True, "configured": _oauth_client(provider) is not None}


@oauth_router.get("/oauth/{provider}/start")
async def oauth_start(provider: str,
                      payload: TokenPayload = Depends(require_auth)) -> RedirectResponse:
    cfgp = _OAUTH_PROVIDERS.get(provider)
    if cfgp is None:
        raise HTTPException(status_code=404, detail="Penyedia OAuth tidak dikenal")
    creds = _oauth_client(provider)
    if creds is None:
        raise HTTPException(
            status_code=503,
            detail=f"OAuth {cfgp['label']} belum dikonfigurasi di server "
                   f"(env {cfgp['env_id']} / {cfgp['env_secret']} kosong)")
    state = _new_oauth_state(payload.user_id, provider)
    params = {
        "client_id": creds[0],
        "redirect_uri": _redirect_uri(provider),
        "response_type": "code",
        "scope": cfgp["scopes"],
        "state": state,
        **cfgp["extra_auth"],
    }
    return RedirectResponse(f"{cfgp['auth_url']}?{urlencode(params)}", status_code=302)


@oauth_router.get("/oauth/{provider}/callback")
async def oauth_callback(provider: str, code: str = "", state: str = "",
                         error: str = "") -> RedirectResponse:
    def back(ok: bool) -> RedirectResponse:
        marker = "ok" if ok else "error"
        return RedirectResponse(f"/?oauth={marker}&provider={provider}", status_code=302)

    cfgp = _OAUTH_PROVIDERS.get(provider)
    if cfgp is None or error or not code or not state:
        return back(False)
    bound = _pop_oauth_state(state)
    if bound is None or bound[1] != provider:
        return back(False)
    user_id = bound[0]
    creds = _oauth_client(provider)
    if creds is None:
        return back(False)
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            tr = await client.post(cfgp["token_url"], data={
                "code": code,
                "client_id": creds[0],
                "client_secret": creds[1],
                "redirect_uri": _redirect_uri(provider),
                "grant_type": "authorization_code",
            })
            if tr.status_code != 200:
                return back(False)
            tok = tr.json()
            access = str(tok.get("access_token") or "")
            refresh = str(tok.get("refresh_token") or "")
            if not access:
                return back(False)
            email_addr, display = "", ""
            try:
                ur = await client.get(cfgp["userinfo_url"],
                                      headers={"Authorization": f"Bearer {access}"})
                if ur.status_code == 200:
                    info = ur.json()
                    email_addr = str(info.get("email") or info.get("mail") or "")
                    display = str(info.get("name") or "")
            except Exception:  # noqa: BLE001
                pass
            if not email_addr and tok.get("id_token"):
                email_addr, display = _id_token_claims(str(tok["id_token"]))
            if not email_addr:
                return back(False)
            if not refresh:
                # No fresh refresh token (provider may omit it when consent
                # was granted before): reuse the stored one for this same
                # provider account if there is one.
                store = _read_store(user_id)
                for a in store["accounts"]:
                    if (a.get("auth_type") == "oauth"
                            and a.get("oauth_provider") == provider
                            and (a.get("email") or "").lower() == email_addr.lower()):
                        refresh = _deobfuscate(user_id, str(a.get("refresh_token") or ""))
                        break
            if not refresh:
                return back(False)
    except Exception:  # noqa: BLE001
        return back(False)
    # Upsert: reconnecting the same provider account refreshes its token
    # in place; a new address is appended as another account. The
    # account just connected becomes the active one.
    store = _read_store(user_id)
    target = None
    for a in store["accounts"]:
        if (a.get("auth_type") == "oauth" and a.get("oauth_provider") == provider
                and (a.get("email") or "").lower() == email_addr.lower()):
            target = a
            break
    if target is None:
        target = _blank_account()
        store["accounts"].append(target)
    # What Google actually granted (the token response's scope list);
    # on a reconnect without a scope field, keep the previous grant.
    granted = str(tok.get("scope") or "").split() or list(target.get("scopes") or [])
    target.update({
        "email": email_addr,
        "display_name": display,
        "imap_host": cfgp["imap_host"],
        "imap_port": cfgp["imap_port"],
        "smtp_host": cfgp["smtp_host"],
        "smtp_port": cfgp["smtp_port"],
        "username": email_addr,
        "password": "",
        "auth_type": "oauth",
        "oauth_provider": provider,
        "refresh_token": _obfuscate(user_id, refresh),
        "scopes": granted,
    })
    store["active_id"] = target["id"]
    _write_store(user_id, store)
    if provider == "google":
        # First sync right away, in the background: the redirect back
        # to the app must not wait on Google's APIs.
        async def _kick() -> None:
            try:
                from chiron.services.google_sync import sync_account

                await sync_account(user_id, target["id"])
            except Exception:  # noqa: BLE001
                pass

        asyncio.create_task(_kick())
    return back(True)


def _oauth_refresh_sync(provider: str, refresh_token: str) -> tuple[str, str | None]:
    """Exchange a refresh token for an access token (blocking; the mail
    IO helpers run in threads). Returns (access_token, new_refresh|None)."""
    cfgp = _OAUTH_PROVIDERS[provider]
    creds = _oauth_client(provider)
    if creds is None:
        raise RuntimeError("OAuth belum dikonfigurasi di server")
    data = {
        "client_id": creds[0],
        "client_secret": creds[1],
        "refresh_token": refresh_token,
        "grant_type": "refresh_token",
    }
    if provider == "microsoft":
        data["scope"] = cfgp["scopes"]
    with httpx.Client(timeout=15.0) as client:
        r = client.post(cfgp["token_url"], data=data)
    if r.status_code != 200:
        raise RuntimeError("Gagal menyegarkan token OAuth, hubungkan ulang akun")
    body = r.json()
    access = str(body.get("access_token") or "")
    if not access:
        raise RuntimeError("Gagal menyegarkan token OAuth, hubungkan ulang akun")
    return access, (str(body["refresh_token"]) if body.get("refresh_token") else None)


def _access_token_for(cfg: dict) -> str:
    provider = str(cfg.get("oauth_provider") or "")
    refresh = str(cfg.get("refresh_token") or "")
    if provider not in _OAUTH_PROVIDERS or not refresh:
        raise RuntimeError("Token OAuth tidak tersedia, hubungkan ulang akun")
    access, new_refresh = _oauth_refresh_sync(provider, refresh)
    if new_refresh and new_refresh != refresh:
        # Microsoft rotates refresh tokens; persist the replacement.
        cfg["refresh_token"] = new_refresh
        uid = str(cfg.get("user_id") or "")
        account_id = str(cfg.get("id") or "")
        if uid and account_id:
            store = _read_store(uid)
            for a in store["accounts"]:
                if a["id"] == account_id:
                    a["refresh_token"] = _obfuscate(uid, new_refresh)
                    break
            _write_store(uid, store)
    return access


def _xoauth2_string(cfg: dict) -> str:
    user = cfg.get("email") or cfg.get("username") or ""
    return f"user={user}\x01auth=Bearer {_access_token_for(cfg)}\x01\x01"


# ── blocking mail IO (runs in threads) ────────────────────────────────────

# The runtime's transparent egress path intermittently blackholes a
# fresh direct TLS connection: TCP is accepted but the handshake never
# completes, surfacing as a full TIMEOUT "_ssl.c:983: The handshake
# operation timed out". A short bounded retry rides out those
# transient drops. Only transport errors (OSError covers ssl.SSLError,
# TimeoutError and ConnectionError) are retried; protocol/auth
# failures (imaplib.IMAP4.error, smtplib.SMTPException) propagate
# immediately.
_CONNECT_ATTEMPTS = 3
_CONNECT_RETRY_DELAYS = (2, 5)


def _connect_with_retry(open_fn):
    last_exc: Exception | None = None
    for attempt in range(_CONNECT_ATTEMPTS):
        try:
            return open_fn()
        except OSError as exc:
            last_exc = exc
            if attempt < len(_CONNECT_RETRY_DELAYS):
                time.sleep(_CONNECT_RETRY_DELAYS[attempt])
    assert last_exc is not None
    raise last_exc


def _imap_connect(cfg: dict) -> imaplib.IMAP4_SSL:
    def _open() -> imaplib.IMAP4_SSL:
        conn = imaplib.IMAP4_SSL(cfg["imap_host"], int(cfg.get("imap_port") or 993),
                                 timeout=TIMEOUT)
        if cfg.get("auth_type") == "oauth":
            auth = _xoauth2_string(cfg).encode("utf-8")
            conn.authenticate("XOAUTH2", lambda _challenge: auth)
        else:
            conn.login(cfg.get("username") or cfg.get("email") or "", cfg.get("password") or "")
        return conn

    return _connect_with_retry(_open)


def _smtp_open(cfg: dict) -> smtplib.SMTP:
    def _open() -> smtplib.SMTP:
        host = cfg["smtp_host"]
        port = int(cfg.get("smtp_port") or 465)
        if port == 465:
            conn: smtplib.SMTP = smtplib.SMTP_SSL(host, port, timeout=TIMEOUT)
        else:
            conn = smtplib.SMTP(host, port, timeout=TIMEOUT)
            conn.ehlo()
            conn.starttls()
            conn.ehlo()
        if cfg.get("auth_type") == "oauth":
            auth = _xoauth2_string(cfg)
            conn.auth("XOAUTH2", lambda _challenge=None: auth)
        else:
            conn.login(cfg.get("username") or cfg.get("email") or "", cfg.get("password") or "")
        return conn

    return _connect_with_retry(_open)


def _test_blocking(cfg: dict) -> dict:
    result: dict[str, Any] = {"imap": False, "smtp": False}
    errors: list[str] = []
    try:
        conn = _imap_connect(cfg)
        try:
            conn.logout()
        except Exception:
            pass
        result["imap"] = True
    except Exception as exc:  # noqa: BLE001
        errors.append(f"IMAP: {str(exc)[:160]}")
    try:
        conn = _smtp_open(cfg)
        try:
            conn.quit()
        except Exception:
            pass
        result["smtp"] = True
    except Exception as exc:  # noqa: BLE001
        errors.append(f"SMTP: {str(exc)[:160]}")
    if errors:
        result["error"] = "; ".join(errors)
    return result


@router.post("/test")
async def account_test(body: EmailAccountIn | None = None,
                       account: str = "",
                       payload: TokenPayload = Depends(require_auth)) -> dict:
    uid = payload.user_id
    existing = _load(uid, account or None)
    if existing is not None and existing.get("auth_type") == "oauth":
        # A form payload cannot express OAuth; always test the stored
        # OAuth account through the XOAUTH2 path.
        cfg = existing
    elif body is not None and (body.imap_host or body.smtp_host):
        cfg = body.model_dump()
        if cfg["password"] in ("", "***"):
            cfg["password"] = existing["password"] if existing else ""
    else:
        cfg = existing
        if cfg is None:
            return {"imap": False, "smtp": False,
                    "error": "Akun email belum dikonfigurasi"}
    return await asyncio.to_thread(_test_blocking, cfg)


# ── folders ───────────────────────────────────────────────────────────────

def _parse_folder_line(line: bytes) -> tuple[list[str], str] | None:
    text = line.decode("utf-8", "replace")
    m = re.match(r"\((?P<flags>[^)]*)\)\s+(?:\"[^\"]*\"|NIL)\s+(?P<rest>.+)$", text)
    if not m:
        return None
    name = m.group("rest").strip()
    if name.startswith('"') and name.endswith('"') and len(name) >= 2:
        name = name[1:-1].replace('\\"', '"').replace("\\\\", "\\")
    return (m.group("flags").split(), name)


# Folder kinds, from the IMAP special-use attributes (RFC 6154) the
# server reports in LIST — Gmail in particular names its system
# folders "[Gmail]/Sent Mail" etc., so the raw name is meaningless to
# a reader while the attribute is exact. A small exact-name table is
# the fallback for servers that omit the attributes; anything else is
# a user label and keeps its raw name.
_FOLDER_FLAG_KINDS = [
    ("\\all", "all"),
    ("\\sent", "sent"),
    ("\\drafts", "drafts"),
    ("\\trash", "trash"),
    ("\\junk", "spam"),
    ("\\important", "important"),
    ("\\flagged", "starred"),
    ("\\inbox", "inbox"),
]
_FOLDER_NAME_KINDS = {
    "inbox": "inbox",
    "sent": "sent", "sent mail": "sent", "sent items": "sent",
    "drafts": "drafts", "draft": "drafts",
    "trash": "trash", "deleted": "trash", "deleted items": "trash",
    "spam": "spam", "junk": "spam", "junk email": "spam",
    "all mail": "all",
    "important": "important",
    "starred": "starred",
}


def _folder_kind(flags: list[str], name: str) -> str:
    low = {f.lower() for f in flags}
    for flag, kind in _FOLDER_FLAG_KINDS:
        if flag in low:
            return kind
    if name.strip().lower() == "inbox":
        return "inbox"
    base = re.split(r"[/.]", name)[-1].strip().lower()
    return _FOLDER_NAME_KINDS.get(base, "label")


def _folders_blocking(cfg: dict) -> list[dict]:
    conn = _imap_connect(cfg)
    try:
        typ, data = conn.list()
        folders: list[dict] = []
        if typ == "OK" and data:
            for line in data:
                if not line:
                    continue
                parsed = _parse_folder_line(line)
                if not parsed:
                    continue
                flags, name = parsed
                # Namespace parents (Gmail's "[Gmail]") cannot be
                # opened; servers mark them \Noselect.
                if any(f.lower() == "\\noselect" for f in flags):
                    continue
                if name == "[Gmail]":
                    continue
                folders.append({"id": name, "name": name,
                                "kind": _folder_kind(flags, name)})
        return folders
    finally:
        try:
            conn.logout()
        except Exception:
            pass


@router.get("/folders")
async def folders_list(account: str = "",
                       payload: TokenPayload = Depends(require_auth)) -> dict:
    cfg = _require_cfg(payload.user_id, account or None)
    try:
        folders = await asyncio.to_thread(_folders_blocking, cfg)
    except Exception as exc:  # noqa: BLE001
        raise _bad_gateway(exc) from exc
    return {"folders": folders}


# ── message list ──────────────────────────────────────────────────────────

def _q(folder: str) -> str:
    return '"' + folder.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _header_str(value: Any) -> str:
    return str(value) if value is not None else ""


def _date_iso(value: Any) -> str:
    raw = _header_str(value)
    if not raw:
        return ""
    try:
        dt = parsedate_to_datetime(raw)
        return dt.isoformat() if dt else raw
    except Exception:
        return raw


_B64_CHARS = re.compile(r"[^A-Za-z0-9+/=]")


def _decode_snippet(raw: bytes, encoding: str) -> str:
    data = raw
    enc = (encoding or "").lower()
    if enc == "base64":
        cleaned = _B64_CHARS.sub("", raw.decode("ascii", "ignore"))
        cleaned = cleaned[: len(cleaned) - (len(cleaned) % 4)]
        try:
            data = base64.b64decode(cleaned) if cleaned else b""
        except Exception:
            data = raw
    elif enc == "quoted-printable":
        import quopri

        data = quopri.decodestring(raw)
    text = data.decode("utf-8", "replace")
    # In case part 1 is HTML: drop <style>/<script> blocks INCLUDING
    # their content first (their CSS/JS text used to leak into the
    # message-list preview), then strip the remaining tags.
    text = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", " ", text)
    text = re.sub(r"<[^>]+>", " ", text)
    text = html_mod.unescape(text)
    return re.sub(r"\s+", " ", text).strip()[:140]


def _messages_blocking(cfg: dict, folder: str, limit: int, offset: int) -> dict:
    conn = _imap_connect(cfg)
    try:
        typ, _ = conn.select(_q(folder), readonly=True)
        if typ != "OK":
            raise RuntimeError(f"Folder tidak bisa dibuka: {folder}")
        typ, data = conn.uid("SEARCH", None, "ALL")
        uids = data[0].split() if typ == "OK" and data and data[0] else []
        total = len(uids)
        newest_first = list(reversed(uids))
        page = newest_first[offset:offset + limit]
        messages: list[dict] = []
        for uid_b in page:
            uid = uid_b.decode("ascii", "replace")
            typ, fetched = conn.uid(
                "FETCH", uid,
                "(FLAGS BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)] "
                "BODY.PEEK[1.MIME] BODY.PEEK[1]<0.4096>)")
            if typ != "OK" or not fetched:
                continue
            flags: list[str] = []
            header_bytes = b""
            mime_bytes = b""
            part1 = b""

            def scan_flags(text: str) -> None:
                m = re.search(r"FLAGS \((?P<f>[^)]*)\)", text)
                if m:
                    flags.extend(m.group("f").split())

            for item in fetched:
                if not isinstance(item, tuple):
                    if isinstance(item, bytes):
                        scan_flags(item.decode("ascii", "replace"))
                    continue
                meta, payload_bytes = item
                meta_s = meta.decode("ascii", "replace") if isinstance(meta, bytes) else str(meta)
                scan_flags(meta_s)
                if "1.MIME" in meta_s:
                    mime_bytes = payload_bytes or b""
                elif "HEADER" in meta_s.upper():
                    header_bytes = payload_bytes or b""
                elif re.search(r"BODY\[1\]", meta_s):
                    part1 = payload_bytes or b""
            enc_m = re.search(rb"(?i)content-transfer-encoding:\s*(\S+)", mime_bytes)
            part1_encoding = enc_m.group(1).decode("ascii", "replace") if enc_m else ""
            msg = BytesParser(policy=policy.default).parsebytes(header_bytes) if header_bytes else None
            snippet = _decode_snippet(part1, part1_encoding) if part1 else ""
            messages.append({
                "uid": uid,
                "from": _header_str(msg["From"]) if msg else "",
                "subject": _header_str(msg["Subject"]) if msg else "",
                "date": _date_iso(msg["Date"]) if msg else "",
                "seen": "\\Seen" in flags,
                "snippet": snippet,
            })
        return {"messages": messages, "total": total, "folder": folder}
    finally:
        try:
            conn.close()
        except Exception:
            pass
        try:
            conn.logout()
        except Exception:
            pass


@router.get("/messages")
async def messages_list(folder: str = "INBOX", limit: int = 30, offset: int = 0,
                        account: str = "",
                        payload: TokenPayload = Depends(require_auth)) -> dict:
    cfg = _require_cfg(payload.user_id, account or None)
    limit = max(1, min(limit, 100))
    offset = max(0, offset)
    try:
        return await asyncio.to_thread(_messages_blocking, cfg, folder, limit, offset)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise _bad_gateway(exc) from exc


# ── full message ──────────────────────────────────────────────────────────

def _strip_html(raw: str) -> str:
    text = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", " ", raw)
    text = re.sub(r"(?i)<br\s*/?>", "\n", text)
    text = re.sub(r"(?i)</p\s*>", "\n\n", text)
    text = re.sub(r"<[^>]+>", "", text)
    return html_mod.unescape(text).strip()


def _extract_parts(msg: Any) -> tuple[str, str | None]:
    """(plain-text body, raw HTML part or None).

    The text body prefers the sender's text/plain part and falls back
    to a tag-stripped rendering of the HTML. The HTML part is returned
    alongside so the client can render the formatted message
    (sanitized client-side, remote images blocked by default); it is
    never modified here.
    """
    plain: str | None = None
    html_part: str | None = None
    if msg.is_multipart():
        parts = list(msg.walk())
    else:
        parts = [msg]
    for part in parts:
        if part.is_multipart():
            continue
        disp = str(part.get("Content-Disposition") or "")
        if "attachment" in disp.lower():
            continue
        ctype = part.get_content_type()
        if ctype not in ("text/plain", "text/html"):
            continue
        try:
            content = part.get_content()
        except Exception:
            payload_bytes = part.get_payload(decode=True) or b""
            charset = part.get_content_charset() or "utf-8"
            content = payload_bytes.decode(charset, "replace")
        if ctype == "text/plain" and plain is None:
            plain = str(content)
        elif ctype == "text/html" and html_part is None:
            html_part = str(content)
    if plain is not None:
        return plain.strip(), html_part
    if html_part is not None:
        return _strip_html(html_part), html_part
    return "", None


def _message_blocking(cfg: dict, folder: str, uid: str) -> dict:
    conn = _imap_connect(cfg)
    try:
        typ, _ = conn.select(_q(folder), readonly=False)
        if typ != "OK":
            raise RuntimeError(f"Folder tidak bisa dibuka: {folder}")
        typ, fetched = conn.uid("FETCH", uid, "(RFC822)")
        raw = b""
        if typ == "OK" and fetched:
            for item in fetched:
                if isinstance(item, tuple) and item[1]:
                    raw = item[1]
                    break
        if not raw:
            raise RuntimeError("Email tidak ditemukan")
        # RFC822 fetch already implies \Seen on most servers; set it explicitly.
        try:
            conn.uid("STORE", uid, "+FLAGS", "(\\Seen)")
        except Exception:
            pass
        msg = BytesParser(policy=policy.default).parsebytes(raw)
        body_text, html_part = _extract_parts(msg)
        return {
            "uid": uid,
            "folder": folder,
            "from": _header_str(msg["From"]),
            "to": _header_str(msg["To"]),
            "subject": _header_str(msg["Subject"]),
            "date": _date_iso(msg["Date"]),
            "body": body_text,
            "html": html_part,
            "seen": True,
        }
    finally:
        try:
            conn.close()
        except Exception:
            pass
        try:
            conn.logout()
        except Exception:
            pass


@router.get("/messages/{uid}")
async def message_get(uid: str, folder: str = "INBOX",
                      account: str = "",
                      payload: TokenPayload = Depends(require_auth)) -> dict:
    cfg = _require_cfg(payload.user_id, account or None)
    try:
        return await asyncio.to_thread(_message_blocking, cfg, folder, uid)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise _bad_gateway(exc) from exc


# ── send ──────────────────────────────────────────────────────────────────

class SendIn(BaseModel):
    to: str
    cc: str = ""
    bcc: str = ""
    subject: str = ""
    body: str = ""


def _find_sent_folder(cfg: dict) -> str | None:
    try:
        conn = _imap_connect(cfg)
        try:
            typ, data = conn.list()
            if typ == "OK" and data:
                fallback = None
                for line in data:
                    if not line:
                        continue
                    parsed = _parse_folder_line(line)
                    if not parsed:
                        continue
                    flags, name = parsed
                    if "\\Sent" in flags:
                        return name
                    if name.lower() in ("sent", "sent mail", "inbox.sent"):
                        fallback = name
                return fallback
        finally:
            try:
                conn.logout()
            except Exception:
                pass
    except Exception:
        pass
    return None


def _send_blocking(cfg: dict, to: str, subject: str, body: str,
                   cc: str = "", bcc: str = "") -> dict:
    from email.utils import getaddresses

    msg = EmailMessage()
    sender = cfg.get("email") or cfg.get("username") or ""
    display = (cfg.get("display_name") or "").strip()
    msg["From"] = f"{display} <{sender}>" if display else sender
    msg["To"] = to
    if cc.strip():
        msg["Cc"] = cc.strip()
    msg["Subject"] = subject
    msg.set_content(body)
    # Bcc rides only in the envelope recipient list (parsed from all
    # three fields), never as a header, so no recipient can see it.
    recipients = [addr for _name, addr in
                  getaddresses([to, cc, bcc]) if addr]
    conn = _smtp_open(cfg)
    try:
        conn.sendmail(sender, recipients, msg.as_bytes())
    finally:
        try:
            conn.quit()
        except Exception:
            pass
    appended = False
    sent_folder = _find_sent_folder(cfg)
    if sent_folder:
        try:
            imap = _imap_connect(cfg)
            try:
                imap.append(_q(sent_folder), "(\\Seen)", None, msg.as_bytes())
                appended = True
            finally:
                try:
                    imap.logout()
                except Exception:
                    pass
        except Exception:
            appended = False
    return {"ok": True, "appended_to_sent": appended}


@router.post("/send")
async def send_message(body: SendIn, account: str = "",
                       payload: TokenPayload = Depends(require_auth)) -> dict:
    cfg = _require_cfg(payload.user_id, account or None)
    if not body.to.strip():
        raise HTTPException(status_code=400, detail="Tujuan email kosong")
    try:
        return await asyncio.to_thread(
            _send_blocking, cfg, body.to.strip(), body.subject, body.body,
            body.cc, body.bcc)
    except Exception as exc:  # noqa: BLE001
        raise _bad_gateway(exc) from exc
