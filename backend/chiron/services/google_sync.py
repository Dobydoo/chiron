"""Google sync for Chiron — Calendar events + Contacts (fork addition).

Pulls a connected Google account's calendar events into a dedicated
local calendar named "Google Calendar" and its contacts into a
per-user address book (chiron/contacts.json) that powers address
suggestions in the Email compose form. One-way (Google -> Chiron);
synced calendar rows are read-only in the UI (source="import",
external_id=<google event id>).

State lives on the email account record (email.json): sync_calendar /
sync_contacts opt-ins, last_*_sync stamps, *_sync_error (None, or
"needs_reconnect" when Google refuses for a permission reason — the
account was connected before the scope existed, or the refresh token
died, e.g. the 7-day expiry of an OAuth app still in Testing mode),
and google_calendar_id (the local calendar the sync owns).

Driven three ways: once in the background right after the OAuth
callback, on demand via POST /api/chiron/email/accounts/{id}/sync,
and by a ~15-minute sweep started in api/main.py. Microsoft accounts
are never touched here.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import logging
import ssl
from typing import Any

import httpx

logger = logging.getLogger(__name__)

GOOGLE_CALENDAR_NAME = "Google Calendar"
GOOGLE_CALENDAR_COLOR = "#188038"
# The pre-2026-12 default. A synced calendar still carrying it is
# migrated to GOOGLE_CALENDAR_COLOR on the next sync; any other colour
# is a pick the user made with the calendar colour picker and is kept.
LEGACY_GOOGLE_CALENDAR_COLOR = "#4285f4"
# Google's own per-event reminders are not read. Synced events get
# this single default instead (minutes before the start, the same
# shape local events use) so they appear in the reminders panel.
GOOGLE_DEFAULT_REMINDER_MINUTES = 30
CONTACTS_SCOPE_MARK = "contacts"
NEEDS_RECONNECT = "needs_reconnect"

_TOKEN_URL = "https://oauth2.googleapis.com/token"
_CAL_BASE = "https://www.googleapis.com/calendar/v3"
_PEOPLE_URL = "https://people.googleapis.com/v1/people/me/connections"

SWEEP_INTERVAL_SECONDS = 900  # 15 minutes


# ── account record helpers (store IO stays in chiron_email) ──────────────


def _mail():
    from chiron.api.routers import chiron_email

    return chiron_email


def _user_for(user_id: str):
    """CurrentUser for *user_id*, mirroring chiron_memory's sweep."""
    from chiron.multi_user.context import user_from_token_payload
    from chiron.multi_user.identity import list_user_info

    rec: dict[str, Any] = {}
    try:
        for row in list_user_info():
            if str(row.get("id") or "") == user_id:
                rec = row
                break
    except Exception:  # noqa: BLE001
        rec = {}

    class _P:  # minimal TokenPayload-shaped adapter
        pass

    p = _P()
    p.user_id = user_id
    p.username = str(rec.get("username") or user_id)
    p.role = str(rec.get("role") or "user")
    return user_from_token_payload(p)


def _update_account(user_id: str, account_id: str, **fields: Any) -> None:
    mail = _mail()
    store = mail._read_store(user_id)
    for a in store["accounts"]:
        if a["id"] == account_id:
            a.update(fields)
            break
    mail._write_store(user_id, store)


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class SyncRefused(Exception):
    """Google refused; `stored` is what lands in the account's
    *_sync_error field ("needs_reconnect" for permission gaps the user
    fixes by reconnecting, a short message otherwise)."""

    def __init__(self, stored: str):
        super().__init__(stored)
        self.stored = stored


def _refusal_reason(resp: httpx.Response) -> str | None:
    """Classify a Google refusal: NEEDS_RECONNECT, "api_disabled", None.

    Only permission/token problems are reconnect-fixable. An API that
    was never enabled in the user's Cloud project (403
    accessNotConfigured) is a different fix, and quota 403s are
    transient — neither may be reported as needs_reconnect.
    """
    try:
        body = resp.json()
    except Exception:  # noqa: BLE001
        body = {}
    err = body.get("error") if isinstance(body, dict) else None
    text = ""
    if isinstance(err, dict):
        text = f"{err.get('status', '')} {err.get('message', '')}"
        for detail in err.get("details") or []:
            if isinstance(detail, dict):
                text += f" {detail.get('reason', '')}"
        for sub in err.get("errors") or []:
            if isinstance(sub, dict):
                text += f" {sub.get('reason', '')} {sub.get('message', '')}"
    elif isinstance(err, str):
        text = err
    low = text.lower()
    if "accessnotconfigured" in low.replace(" ", "") or "has not been used in project" in low:
        return "api_disabled"
    if "invalid_grant" in low or "insufficient" in low:
        return NEEDS_RECONNECT
    if resp.status_code == 401:
        return NEEDS_RECONNECT
    return None


async def _access_token(user_id: str, account: dict) -> str:
    mail = _mail()
    creds = mail._oauth_client("google")
    if creds is None:
        raise SyncRefused("OAuth Google belum dikonfigurasi di server")
    refresh = str(account.get("refresh_token") or "")
    if not refresh:
        raise SyncRefused(NEEDS_RECONNECT)
    async with httpx.AsyncClient(timeout=30.0) as client:
        r = await client.post(_TOKEN_URL, data={
            "client_id": creds[0],
            "client_secret": creds[1],
            "refresh_token": refresh,
            "grant_type": "refresh_token",
        })
    if r.status_code != 200:
        if _refusal_reason(r) == NEEDS_RECONNECT:
            raise SyncRefused(NEEDS_RECONNECT)
        raise RuntimeError(f"Token Google gagal ({r.status_code})")
    body = r.json()
    access = str(body.get("access_token") or "")
    if not access:
        raise RuntimeError("Token Google kosong")
    # The refresh response restates the granted scopes; keep the
    # account record truthful (accounts connected before scope storage
    # existed learn their real grant here).
    granted = str(body.get("scope") or "").split()
    if granted and granted != list(account.get("scopes") or []):
        _update_account(user_id, account["id"], scopes=granted)
        account["scopes"] = granted
    return access


async def _get_json(client: httpx.AsyncClient, url: str, access: str,
                    params: dict | None = None, api_label: str = "Google") -> dict:
    r = await client.get(url, params=params,
                         headers={"Authorization": f"Bearer {access}"})
    if r.status_code != 200:
        reason = _refusal_reason(r)
        if reason == NEEDS_RECONNECT:
            raise SyncRefused(NEEDS_RECONNECT)
        if reason == "api_disabled":
            raise SyncRefused(
                f"API {api_label} belum diaktifkan di Google Cloud")
        raise RuntimeError(f"Google menjawab {r.status_code}")
    data = r.json()
    return data if isinstance(data, dict) else {}


# ── Calendar ─────────────────────────────────────────────────────────────


def _map_event(item: dict) -> dict | None:
    """One Google Calendar event -> EventInput-shaped dict (or None)."""
    if item.get("status") == "cancelled":
        return None
    start = item.get("start") or {}
    end = item.get("end") or {}
    title = str(item.get("summary") or "")[:200]
    notes = str(item.get("description") or "")[:5000]
    location = str(item.get("location") or "")[:300]
    if start.get("date"):  # all-day; Google's end date is exclusive, like ours
        s = str(start["date"])
        e = str(end.get("date") or s)
        if e <= s:  # defensive: a zero-length all-day event still shows
            e = (datetime.fromisoformat(s) + timedelta(days=1)).date().isoformat()
        return {"title": title, "notes": notes, "location": location,
                "all_day": True, "start": s, "end": e, "tzid": "UTC",
                "rrule": None, "reminders": [GOOGLE_DEFAULT_REMINDER_MINUTES]}
    sdt = str(start.get("dateTime") or "")
    edt = str(end.get("dateTime") or "")
    if not sdt or not edt:
        return None
    return {"title": title, "notes": notes, "location": location,
            "all_day": False, "start": sdt, "end": edt,
            "tzid": str(start.get("timeZone") or "UTC"),
            "rrule": None, "reminders": [GOOGLE_DEFAULT_REMINDER_MINUTES]}


def _replace_calendar_events(user, calendar_id_hint: str,
                             mapped: list[tuple[dict, str | None]]) -> tuple[str, int]:
    """Swap the whole synced set in the user's "Google Calendar".

    Runs inside the account's user context so the store resolves to
    that user's own calendar database. Returns (calendar_id, count).
    """
    from chiron.multi_user.paths import user_context
    from chiron.services.calendar.models import CreateCalendar, UpdateCalendar
    from chiron.services.calendar.store import get_calendar_store

    with user_context(user):
        store = get_calendar_store()
        calendars = store.calendars()["calendars"]
        target = None
        for c in calendars:
            if calendar_id_hint and c.id == calendar_id_hint:
                target = c
                break
        if target is None:
            for c in calendars:
                if c.name == GOOGLE_CALENDAR_NAME:
                    target = c
                    break
        if target is None:
            target = store.create_calendar(CreateCalendar(
                name=GOOGLE_CALENDAR_NAME, color=GOOGLE_CALENDAR_COLOR))["calendar"]
        elif target.color == LEGACY_GOOGLE_CALENDAR_COLOR:
            # Migrate the old default colour to the new one. Any other
            # colour is a user pick and survives the full-replace sync.
            try:
                target = store.update_calendar(
                    target.id, UpdateCalendar(color=GOOGLE_CALENDAR_COLOR))["calendar"]
            except Exception:  # noqa: BLE001 - a colour never sinks a sync
                logger.debug("google sync: colour migration failed", exc_info=True)
        with store.connect(write=True) as db:
            db.execute("DELETE FROM events WHERE calendar_id=?", (target.id,))
            count = 0
            for data, gid in mapped:
                try:
                    store._new(db, {**data, "calendar_id": target.id},
                               source="import", external_id=gid)
                    count += 1
                except Exception:  # noqa: BLE001 - one bad event never sinks the set
                    logger.debug("google sync: skipped unmappable event", exc_info=True)
            store._changed(db)
        return target.id, count


async def _sync_calendar(user_id: str, account: dict) -> dict:
    access = await _access_token(user_id, account)
    now = datetime.now(timezone.utc)
    params: dict[str, Any] = {
        "singleEvents": "true",
        "orderBy": "startTime",
        "timeMin": (now - timedelta(days=30)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "timeMax": (now + timedelta(days=180)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "maxResults": 2500,
    }
    items: list[dict] = []
    async with httpx.AsyncClient(timeout=60.0) as client:
        while True:
            page = await _get_json(
                client, f"{_CAL_BASE}/calendars/primary/events", access, params,
                api_label="Kalender Google")
            items.extend(x for x in page.get("items") or [] if isinstance(x, dict))
            token = page.get("nextPageToken")
            if not token:
                break
            params["pageToken"] = token
    mapped = []
    for x in items:
        m = _map_event(x)
        if m is not None:
            mapped.append((m, str(x.get("id") or "") or None))
    user = _user_for(user_id)
    cal_id, count = await asyncio.to_thread(
        _replace_calendar_events, user, str(account.get("google_calendar_id") or ""),
        mapped)
    stamp = _now_iso()
    _update_account(user_id, account["id"], google_calendar_id=cal_id,
                    last_calendar_sync=stamp, calendar_sync_error=None)
    return {"events": count, "synced_at": stamp}


# ── Contacts ─────────────────────────────────────────────────────────────


def _contacts_path(user_id: str):
    return _mail()._user_dir(user_id) / "contacts.json"


def _read_contacts(user_id: str) -> list[dict]:
    data = _mail()._read_json(_contacts_path(user_id), [])
    return data if isinstance(data, list) else []


def _map_contact(person: dict, account_email: str) -> dict | None:
    names = person.get("names") or []
    name = ""
    if names and isinstance(names[0], dict):
        name = str(names[0].get("displayName") or "")
    emails = person.get("emailAddresses") or []
    email = ""
    if emails and isinstance(emails[0], dict):
        email = str(emails[0].get("value") or "")
    phones = person.get("phoneNumbers") or []
    phone = ""
    if phones and isinstance(phones[0], dict):
        phone = str(phones[0].get("value") or "")
    if not email and not name:
        return None
    return {"name": name, "email": email, "phone": phone,
            "source": "google", "account": account_email}


async def _sync_contacts(user_id: str, account: dict) -> dict:
    scopes = account.get("scopes") or []
    if scopes and not any(CONTACTS_SCOPE_MARK in s for s in scopes):
        # The stored grant predates the contacts scope; don't even ask.
        raise SyncRefused(NEEDS_RECONNECT)
    access = await _access_token(user_id, account)
    params: dict[str, Any] = {
        "personFields": "names,emailAddresses,phoneNumbers",
        "pageSize": 1000,
    }
    people: list[dict] = []
    async with httpx.AsyncClient(timeout=60.0) as client:
        for _ in range(3):  # at most ~3 pages (3000 contacts)
            page = await _get_json(client, _PEOPLE_URL, access, params,
                                   api_label="Kontak Google")
            people.extend(
                x for x in page.get("connections") or [] if isinstance(x, dict))
            token = page.get("nextPageToken")
            if not token:
                break
            params["pageToken"] = token
    account_email = str(account.get("email") or "")
    fresh = [c for c in (_map_contact(p, account_email) for p in people) if c]
    kept = [c for c in _read_contacts(user_id)
            if isinstance(c, dict) and c.get("account") != account_email]
    _mail()._write_json(_contacts_path(user_id), kept + fresh)
    stamp = _now_iso()
    _update_account(user_id, account["id"], last_contacts_sync=stamp,
                    contacts_sync_error=None)
    return {"contacts": len(fresh), "synced_at": stamp}


def _is_connection_failure(exc: BaseException) -> bool:
    """True when the failure is transport-level (TLS verify, proxy or
    DNS/connect errors) anywhere in the exception chain — httpx wraps
    the ssl error, so the chain has to be walked, not just the type
    of the outermost exception."""
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if isinstance(cur, (ssl.SSLError, httpx.ConnectError)):
            return True
        text = str(cur)
        if "CERTIFICATE_VERIFY_FAILED" in text or "certificate verify failed" in text:
            return True
        cur = cur.__cause__ or cur.__context__
    return False


# ── Orchestration ────────────────────────────────────────────────────────


async def sync_account(user_id: str, account_id: str) -> dict:
    """Sync one Google account per its opt-ins; never raises.

    Each half records its own outcome on the account record, so a
    contacts permission gap never blocks the calendar (or vice versa).
    """
    mail = _mail()
    account = mail._load(user_id, account_id)
    result: dict[str, Any] = {"calendar": None, "contacts": None}
    if account is None:
        return {**result, "error": "Akun tidak ditemukan"}
    if account.get("auth_type") != "oauth" or account.get("oauth_provider") != "google":
        return {**result, "error": "Bukan akun Google"}

    def _fail(kind: str, exc: Exception) -> dict:
        if isinstance(exc, SyncRefused):
            stored = exc.stored
        elif isinstance(exc, httpx.TimeoutException):
            stored = "Google lambat merespons; sinkron dicoba lagi nanti"
        elif _is_connection_failure(exc):
            # TLS/certificate and connection problems are plumbing,
            # not something the user can act on: one plain sentence,
            # never the raw "[SSL: CERTIFICATE_VERIFY_FAILED] ..."
            # text the HTTP stack produces.
            stored = "Tidak bisa tersambung ke Google. Coba lagi nanti."
        else:
            stored = str(exc)[:160] or exc.__class__.__name__
        _update_account(user_id, account_id, **{f"{kind}_sync_error": stored})
        return {"error": stored}

    if account.get("sync_calendar", True):
        try:
            result["calendar"] = await _sync_calendar(user_id, account)
        except Exception as exc:  # noqa: BLE001
            result["calendar"] = _fail("calendar", exc)
    if account.get("sync_contacts", True):
        try:
            result["contacts"] = await _sync_contacts(user_id, account)
        except Exception as exc:  # noqa: BLE001
            result["contacts"] = _fail("contacts", exc)
    return result


def search_contacts(user_id: str, q: str, limit: int = 30) -> list[dict]:
    needle = (q or "").strip().lower()
    out = []
    for c in _read_contacts(user_id):
        if not isinstance(c, dict) or not c.get("email"):
            continue
        if needle and needle not in f"{c.get('name', '')} {c.get('email', '')}".lower():
            continue
        out.append({"name": c.get("name", ""), "email": c.get("email", ""),
                    "phone": c.get("phone", ""), "source": c.get("source", "google"),
                    "account": c.get("account", "")})
        if len(out) >= limit:
            break
    return out


# ── Periodic sweep ───────────────────────────────────────────────────────


def _sweep_candidates() -> list[tuple[str, str]]:
    """(user_id, account_id) pairs with a Google account to sync."""
    mail = _mail()
    from chiron.multi_user.identity import list_user_info

    pairs: list[tuple[str, str]] = []
    try:
        records = list_user_info()
    except Exception:  # noqa: BLE001
        records = []
    for rec in records:
        uid = str(rec.get("id") or "")
        if not uid or rec.get("disabled"):
            continue
        try:
            store = mail._read_store(uid)
        except Exception:  # noqa: BLE001
            continue
        for a in store["accounts"]:
            if a.get("auth_type") != "oauth" or a.get("oauth_provider") != "google":
                continue
            if not (a.get("sync_calendar", True) or a.get("sync_contacts", True)):
                continue
            # A permission refusal only clears by reconnecting; the
            # sweep leaves those accounts alone instead of hammering.
            wanted = set()
            if a.get("sync_calendar", True):
                wanted.add(a.get("calendar_sync_error"))
            if a.get("sync_contacts", True):
                wanted.add(a.get("contacts_sync_error"))
            if wanted and wanted == {NEEDS_RECONNECT}:
                continue
            pairs.append((uid, a["id"]))
    return pairs


async def _sweep_once() -> dict[str, Any]:
    pairs = _sweep_candidates()
    outcomes: dict[str, Any] = {}
    for user_id, account_id in pairs:
        try:
            outcomes[account_id] = await sync_account(user_id, account_id)
        except Exception:  # noqa: BLE001
            logger.debug("google sync: sweep skipped an account", exc_info=True)
            outcomes[account_id] = {"error": "sweep_exception"}
    return {"candidates": len(pairs), "outcomes": outcomes}


async def periodic_google_sync_task() -> None:
    """Background loop: refresh Google calendar + contacts every ~15 min."""
    logger.info(
        "google sync: periodic sweep task started (first run in 240s, "
        "then every %ss)",
        SWEEP_INTERVAL_SECONDS,
    )
    await asyncio.sleep(240)  # let the server settle after startup
    while True:
        try:
            summary = await _sweep_once()
            logger.info("google sync: sweep finished: %s", summary)
        except Exception:  # noqa: BLE001
            logger.debug("google sync: sweep failed", exc_info=True)
        await asyncio.sleep(SWEEP_INTERVAL_SECONDS)
