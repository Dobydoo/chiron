"""Chiron app tools: let the chat agent use the workspace's own apps.

One tool per app surface, all scoped to the signed-in user:

* ``calendar_events`` — list / create / update / delete calendar events
  (reminders included) through the same :class:`CalendarStore` the
  Calendar app uses.
* ``email_messages`` — list / search / read mail. Mirrors the Email
  app's access pattern exactly: messages are fetched live from IMAP,
  page by page (headers + snippet only); a full body is downloaded
  only for the one message being read; search runs as an IMAP SEARCH
  on the server. Nothing is mirrored or cached locally.
* ``email_draft`` — save a draft into the mailbox's Drafts folder.
* ``email_send`` — send through the same SMTP path as the Email app.
  Kept separate from drafting so sending is always a deliberate call.
* ``chiron_notes`` — list / read / create / update / soft-delete the
  Notes app's notes (its own store, not the Chiron notebook).
* ``task_board`` — list / create / update the Task Board's cards.
* ``find_books`` — search Project Gutenberg + Open Library (Internet
  Archive as fallback, same as the Find Books tab) and download a
  public book into the user's Library.

The owning user is trusted server-side state: the chat pipeline
injects ``_chiron_user_id`` (mirrors the ``save_practice_task``
pattern); outside a turn the tools fall back to ``get_current_user()``.
The model can never pick whose data to touch.
"""

from __future__ import annotations

import asyncio
import json
import re
from datetime import date, datetime, timedelta
import time
from typing import Any
import uuid
from zoneinfo import ZoneInfo

from chiron.core.tool_protocol import (
    BaseTool,
    ToolDefinition,
    ToolParameter,
    ToolResult,
)


EMAIL_LIST_MAX = 25
EMAIL_SEARCH_MAX = 25
EMAIL_BODY_MAX_CHARS = 12_000
NOTE_LIST_MAX = 50
NOTE_BODY_MAX_CHARS = 12_000
BOOK_LIST_MAX = 10
CALENDAR_LIST_MAX = 100
TASK_LIST_MAX = 100

DEFAULT_TZID = "Asia/Jakarta"


def _user_id(kwargs: dict[str, Any]) -> str:
    """The turn's user, from the pipeline injection or the auth context."""
    user_id = str(kwargs.get("_chiron_user_id") or "")
    if not user_id:
        try:
            from chiron.multi_user.context import get_current_user

            user_id = str(get_current_user().id or "")
        except Exception:
            user_id = ""
    return user_id


def _fail(message: str) -> ToolResult:
    return ToolResult(content=message, success=False)


def _no_user() -> ToolResult:
    return _fail("Tidak bisa melanjutkan: pengguna tidak dikenali.")


def _parse_range(start_raw: str, end_raw: str, tzid: str) -> tuple[datetime, datetime]:
    """Parse a list range; a bare date means that whole local day."""
    from chiron.services.calendar.recurrence import parse_instant

    zone = ZoneInfo(tzid)

    def _parse(value: str, *, is_end: bool) -> datetime:
        value = (value or "").strip()
        if len(value) == 10:
            day = date.fromisoformat(value)
            start_of_day = datetime(day.year, day.month, day.day, tzinfo=zone)
            return start_of_day + timedelta(days=1) if is_end else start_of_day
        return parse_instant(value)

    first, last = _parse(start_raw, is_end=False), _parse(end_raw, is_end=True)
    if not first < last or last - first > timedelta(days=400):
        raise ValueError("Rentang harus antara satu detik dan 400 hari.")
    return first, last


class CalendarEventsTool(BaseTool):
    """Read and write the user's Calendar through its own store."""

    def get_definition(self) -> ToolDefinition:
        return ToolDefinition(
            name="calendar_events",
            description=(
                "Use the user's Calendar app. action='list' shows events "
                "between `start` and `end` (ISO dates like '2026-12-09' "
                "mean that whole local day; datetimes with an offset are "
                "also accepted) — use it to answer what is on the user's "
                "schedule. action='create' adds an event (title, start, "
                "end, optional location/notes/all_day/reminders as "
                "minutes-before integers like [30], optional rrule). "
                "action='update' changes fields of the event with "
                "`event_id` (from a list result). action='delete' removes "
                "the whole event/series with `event_id`. Times are in "
                "`tzid` (default Asia/Jakarta)."
            ),
            parameters=[
                ToolParameter(
                    name="action",
                    type="string",
                    description="What to do.",
                    enum=["list", "create", "update", "delete"],
                ),
                ToolParameter(
                    name="start",
                    type="string",
                    description="list/create/update: start of the range or of the event (ISO date or datetime).",
                    required=False,
                ),
                ToolParameter(
                    name="end",
                    type="string",
                    description="list/create/update: end of the range or of the event (ISO date or datetime).",
                    required=False,
                ),
                ToolParameter(
                    name="tzid",
                    type="string",
                    description="IANA timezone for the times, e.g. 'Asia/Jakarta'.",
                    required=False,
                ),
                ToolParameter(
                    name="event_id",
                    type="string",
                    description="update/delete: the event_id from a list result.",
                    required=False,
                ),
                ToolParameter(
                    name="title",
                    type="string",
                    description="create/update: event title.",
                    required=False,
                ),
                ToolParameter(
                    name="location",
                    type="string",
                    description="create/update: event location.",
                    required=False,
                ),
                ToolParameter(
                    name="notes",
                    type="string",
                    description="create/update: event notes.",
                    required=False,
                ),
                ToolParameter(
                    name="all_day",
                    type="boolean",
                    description="create/update: true for an all-day event (start/end are dates).",
                    required=False,
                ),
                ToolParameter(
                    name="reminders",
                    type="array",
                    description="create/update: reminder offsets in minutes before the start, e.g. [30] or [10, 1440].",
                    required=False,
                    items={"type": "integer"},
                ),
                ToolParameter(
                    name="calendar_id",
                    type="string",
                    description="create: target calendar id; omit for the default calendar.",
                    required=False,
                ),
                ToolParameter(
                    name="rrule",
                    type="string",
                    description="create: optional RFC 5545 RRULE value (no 'RRULE:' prefix), e.g. 'FREQ=WEEKLY'.",
                    required=False,
                ),
            ],
        )

    async def execute(self, **kwargs: Any) -> ToolResult:
        if not _user_id(kwargs):
            return _no_user()
        action = str(kwargs.get("action") or "")
        tzid = str(kwargs.get("tzid") or DEFAULT_TZID)
        from chiron.services.calendar.store import get_calendar_store

        try:
            store = get_calendar_store()
            if action == "list":
                return await self._list(store, kwargs, tzid)
            if action == "create":
                return await self._create(store, kwargs, tzid)
            if action == "update":
                return await self._update(store, kwargs)
            if action == "delete":
                return await self._delete(store, kwargs)
        except ValueError as exc:
            return _fail(f"Permintaan kalender tidak valid: {exc}")
        except Exception as exc:  # noqa: BLE001 - surfaced to the model
            return _fail(f"Kalender gagal diakses: {exc}")
        return _fail(f"Aksi kalender tidak dikenal: {action!r}")

    async def _list(self, store: Any, kwargs: dict[str, Any], tzid: str) -> ToolResult:
        if not kwargs.get("start") or not kwargs.get("end"):
            return _fail("Untuk melihat jadwal, sebutkan tanggal mulai dan selesai (start/end).")
        first, last = _parse_range(str(kwargs["start"]), str(kwargs["end"]), tzid)
        result = await asyncio.to_thread(store.occurrences, first, last, tzid)
        occurrences = result["occurrences"][:CALENDAR_LIST_MAX]
        rows = []
        for occ in occurrences:
            rows.append(
                {
                    "event_id": occ.event_id,
                    "title": occ.title,
                    "start": occ.start,
                    "end": occ.end,
                    "all_day": occ.all_day,
                    "location": occ.location,
                    "calendar_id": occ.calendar_id,
                    "reminders": occ.reminders,
                    "recurring": occ.recurring,
                    "source": occ.source,
                }
            )
        if not rows:
            content = f"Tidak ada acara antara {kwargs['start']} dan {kwargs['end']} ({tzid})."
        else:
            lines = [
                f"- [{row['event_id']}] {row['title'] or '(tanpa judul)'} — "
                f"{row['start']} s.d. {row['end']}"
                + (f" di {row['location']}" if row["location"] else "")
                + (f" (pengingat: {row['reminders']} menit sebelum)" if row["reminders"] else "")
                + (" (berulang)" if row["recurring"] else "")
                for row in rows
            ]
            content = f"{len(rows)} acara ({tzid}):\n" + "\n".join(lines)
        return ToolResult(content=content, metadata={"occurrences": rows})

    async def _create(self, store: Any, kwargs: dict[str, Any], tzid: str) -> ToolResult:
        from chiron.services.calendar.models import EventInput

        if not kwargs.get("start") or not kwargs.get("end"):
            return _fail("Untuk membuat acara, sebutkan waktu mulai dan selesai (start/end).")
        payload = EventInput(
            calendar_id=kwargs.get("calendar_id") or None,
            title=str(kwargs.get("title") or ""),
            notes=str(kwargs.get("notes") or ""),
            location=str(kwargs.get("location") or ""),
            all_day=bool(kwargs.get("all_day") or False),
            start=str(kwargs["start"]),
            end=str(kwargs["end"]),
            tzid=tzid,
            rrule=kwargs.get("rrule") or None,
            reminders=[int(m) for m in (kwargs.get("reminders") or [])],
        )
        result = await asyncio.to_thread(store.create, payload)
        event = result["event"]
        return ToolResult(
            content=(
                f"Acara dibuat: \"{event.title or '(tanpa judul)'}\" "
                f"({event.start} s.d. {event.end}, {tzid})"
                + (f", pengingat {event.reminders} menit sebelum." if event.reminders else ".")
            ),
            metadata={"event": event.model_dump(mode="json")},
        )

    async def _update(self, store: Any, kwargs: dict[str, Any]) -> ToolResult:
        from chiron.services.calendar.models import EventPatch, EventPatchRequest

        event_id = str(kwargs.get("event_id") or "")
        if not event_id:
            return _fail("Untuk mengubah acara, sebutkan event_id dari hasil list.")
        changes: dict[str, Any] = {}
        for field in ("title", "location", "notes", "start", "end", "tzid", "rrule", "calendar_id"):
            if kwargs.get(field) is not None:
                changes[field] = kwargs[field]
        if kwargs.get("all_day") is not None:
            changes["all_day"] = bool(kwargs["all_day"])
        if kwargs.get("reminders") is not None:
            changes["reminders"] = [int(m) for m in kwargs["reminders"]]
        if not changes:
            return _fail("Tidak ada perubahan yang disebutkan.")
        request = EventPatchRequest(changes=EventPatch(**changes), scope="all")
        await asyncio.to_thread(store.update, event_id, request)
        return ToolResult(content=f"Acara {event_id} diperbarui: {', '.join(sorted(changes))}.")

    async def _delete(self, store: Any, kwargs: dict[str, Any]) -> ToolResult:
        event_id = str(kwargs.get("event_id") or "")
        if not event_id:
            return _fail("Untuk menghapus acara, sebutkan event_id dari hasil list.")
        await asyncio.to_thread(store.delete, event_id, "all")
        return ToolResult(content=f"Acara {event_id} dihapus dari kalender.")


def _email_cfg(user_id: str, kwargs: dict[str, Any]) -> dict[str, Any] | None:
    from chiron.api.routers.chiron_email import _load, _read_store

    account = str(kwargs.get("account") or "").strip()
    if account:
        cfg = _load(user_id, account)
        if cfg is not None:
            return cfg


        store = _read_store(user_id)
        for raw in store.get("accounts") or []:
            if str(raw.get("email") or "").lower() == account.lower():
                return _load(user_id, str(raw.get("id") or "") or None)
        return None
    return _load(user_id, None)


def _message_row(message: dict[str, Any]) -> dict[str, Any]:
    return {
        "uid": message.get("uid"),
        "from": message.get("from", ""),
        "subject": message.get("subject", ""),
        "date": message.get("date", ""),
        "seen": bool(message.get("seen")),
        "snippet": message.get("snippet", ""),
    }


def _message_lines(messages: list[dict[str, Any]]) -> str:
    lines = []
    for message in messages:
        row = _message_row(message)
        lines.append(
            f"- [uid {row['uid']}] {row['from']} — \"{row['subject']}\" "
            f"({row['date']}){' (belum dibaca)' if not row['seen'] else ''}\n"
            f"  {row['snippet']}"
        )
    return "\n".join(lines)


def _search_blocking(cfg: dict[str, Any], folder: str, query: str, limit: int) -> dict[str, Any]:
    """Search one folder the way the Email app fetches: server-side
    IMAP SEARCH for the matching uid set, then paged header fetches
    (newest first) filtered to that set. Falls back to matching the
    fetched headers/snippets locally when the server refuses SEARCH.
    Bodies are never downloaded here."""
    from chiron.api.routers.chiron_email import (
        _imap_connect,
        _messages_blocking,
        _q,
    )

    needle = " ".join(query.split())[:120]
    uid_set: set[str] | None = None
    via = "local"
    try:
        conn = _imap_connect(cfg)
        try:
            typ, _ = conn.select(_q(folder), readonly=True)
            if typ != "OK":
                raise RuntimeError(f"Folder tidak bisa dibuka: {folder}")
            safe = needle.replace("\\", " ").replace('"', " ").strip()
            criteria = f'(OR OR FROM "{safe}" SUBJECT "{safe}" TEXT "{safe}")'
            typ, data = conn.uid("SEARCH", None, criteria)
            if typ == "OK" and data and data[0]:
                uid_set = {part.decode("ascii", "replace") for part in data[0].split()}
                via = "server"
        finally:
            try:
                conn.logout()
            except Exception:
                pass
    except Exception:
        uid_set = None
        via = "local"

    folded = needle.casefold()
    results: list[dict[str, Any]] = []
    scanned = 0
    offset = 0
    while len(results) < limit and scanned < 500:
        page = _messages_blocking(cfg, folder, 100, offset)
        messages = page["messages"]
        if not messages:
            break
        for message in messages:
            scanned += 1
            if uid_set is not None:
                hit = str(message.get("uid")) in uid_set
            else:
                haystack = (
                    f"{message.get('from', '')} {message.get('subject', '')} "
                    f"{message.get('snippet', '')}"
                ).casefold()
                hit = folded in haystack
            if hit:
                results.append(message)
                if len(results) >= limit:
                    break
        offset += len(messages)
        if offset >= int(page.get("total") or 0):
            break
    return {
        "messages": results,
        "folder": folder,
        "via": via,
        "server_matches": len(uid_set) if uid_set is not None else None,
        "scanned": scanned,
    }


def _draft_blocking(
    cfg: dict[str, Any], to: str, subject: str, body: str, cc: str = ""
) -> dict[str, Any]:
    """Save a draft by APPENDing to the mailbox's Drafts folder — the
    same IMAP path the send flow uses for the Sent folder."""
    from email.message import EmailMessage

    from chiron.api.routers.chiron_email import (
        _folders_blocking,
        _imap_connect,
        _q,
    )

    folders = _folders_blocking(cfg)
    target = next((f["name"] for f in folders if f.get("kind") == "drafts"), None)
    if target is None:
        target = next(
            (
                f["name"]
                for f in folders
                if f["name"] in ("Drafts", "[Gmail]/Drafts", "INBOX.Drafts", "INBOX/Drafts")
            ),
            None,
        )
    if target is None:
        raise RuntimeError("Folder Drafts tidak ditemukan di server email")
    msg = EmailMessage()
    sender = cfg.get("email") or cfg.get("username") or ""
    display = (cfg.get("display_name") or "").strip()
    msg["From"] = f"{display} <{sender}>" if display else sender
    msg["To"] = to
    if cc.strip():
        msg["Cc"] = cc.strip()
    msg["Subject"] = subject
    msg.set_content(body)
    conn = _imap_connect(cfg)
    try:
        typ, _ = conn.append(_q(target), "(\\Draft)", None, msg.as_bytes())
        if typ != "OK":
            raise RuntimeError("Server email menolak menyimpan draf")
    finally:
        try:
            conn.logout()
        except Exception:
            pass
    return {"ok": True, "folder": target}


class EmailMessagesTool(BaseTool):
    """List, search, and read the user's mail (live from IMAP)."""

    def get_definition(self) -> ToolDefinition:
        return ToolDefinition(
            name="email_messages",
            description=(
                "Use the user's Email app. Messages are fetched live "
                "from the mail server, headers and snippets only. "
                "action='list' shows the newest messages in a folder "
                "(default INBOX). action='search' finds messages by "
                "keyword across sender, subject, and body text "
                "(server-side search). action='read' opens ONE message "
                "in full — pass its `uid` from a list/search result; "
                "only call it for a message the user actually wants "
                "opened, since reading marks it as seen. action="
                "'folders' lists the mailbox's folders."
            ),
            parameters=[
                ToolParameter(
                    name="action",
                    type="string",
                    description="What to do.",
                    enum=["list", "search", "read", "folders"],
                ),
                ToolParameter(
                    name="folder",
                    type="string",
                    description="Folder name (default 'INBOX'). Use action='folders' to discover names.",
                    required=False,
                ),
                ToolParameter(
                    name="query",
                    type="string",
                    description="search: the keyword or phrase to look for.",
                    required=False,
                ),
                ToolParameter(
                    name="uid",
                    type="string",
                    description="read: the message uid from a list/search result.",
                    required=False,
                ),
                ToolParameter(
                    name="limit",
                    type="integer",
                    description="list/search: maximum messages to return (default 20, max 25).",
                    required=False,
                ),
                ToolParameter(
                    name="account",
                    type="string",
                    description="Optional email account id or email address; omit for the active account.",
                    required=False,
                ),
            ],
        )

    async def execute(self, **kwargs: Any) -> ToolResult:
        user_id = _user_id(kwargs)
        if not user_id:
            return _no_user()
        action = str(kwargs.get("action") or "")
        folder = str(kwargs.get("folder") or "INBOX")
        limit = max(1, min(int(kwargs.get("limit") or 20), EMAIL_LIST_MAX))
        try:
            cfg = _email_cfg(user_id, kwargs)
            if cfg is None:
                return _fail(
                    "Akun email belum dikonfigurasi. Minta pengguna "
                    "menghubungkan akun email dulu di aplikasi Email."
                )
            from chiron.api.routers.chiron_email import (
                _folders_blocking,
                _message_blocking,
                _messages_blocking,
            )

            if action == "folders":
                folders = await asyncio.to_thread(_folders_blocking, cfg)
                lines = [f"- {f['name']} ({f['kind']})" for f in folders]
                return ToolResult(
                    content=f"{len(folders)} folder email:\n" + "\n".join(lines),
                    metadata={"folders": folders},
                )
            if action == "list":
                page = await asyncio.to_thread(_messages_blocking, cfg, folder, limit, 0)
                messages = page["messages"]
                if not messages:
                    return ToolResult(content=f"Folder {folder} kosong.")
                return ToolResult(
                    content=(
                        f"{len(messages)} pesan terbaru di {folder} "
                        f"(total {page['total']}):\n" + _message_lines(messages)
                    ),
                    metadata={"messages": [_message_row(m) for m in messages]},
                )
            if action == "search":
                query = str(kwargs.get("query") or "").strip()
                if not query:
                    return _fail("Untuk mencari email, sebutkan kata kuncinya.")
                result = await asyncio.to_thread(
                    _search_blocking, cfg, folder, query, min(limit, EMAIL_SEARCH_MAX)
                )
                messages = result["messages"]
                if not messages:
                    return ToolResult(
                        content=f"Tidak ada email yang cocok dengan \"{query}\" di {folder}."
                    )
                return ToolResult(
                    content=(
                        f"{len(messages)} email cocok dengan \"{query}\" di {folder}:\n"
                        + _message_lines(messages)
                    ),
                    metadata={
                        "messages": [_message_row(m) for m in messages],
                        "search_via": result["via"],
                    },
                )
            if action == "read":
                uid = str(kwargs.get("uid") or "")
                if not uid:
                    return _fail("Untuk membaca email, sebutkan uid dari hasil list/search.")
                message = await asyncio.to_thread(_message_blocking, cfg, folder, uid)
                body = str(message.get("body") or "")
                truncated = len(body) > EMAIL_BODY_MAX_CHARS
                if truncated:
                    body = body[:EMAIL_BODY_MAX_CHARS] + "\n…(isi dipotong)"
                return ToolResult(
                    content=(
                        f"Dari: {message.get('from', '')}\n"
                        f"Kepada: {message.get('to', '')}\n"
                        f"Subjek: {message.get('subject', '')}\n"
                        f"Tanggal: {message.get('date', '')}\n\n{body}"
                    ),
                    metadata={"message": {k: v for k, v in message.items() if k != "html"}},
                )
        except Exception as exc:  # noqa: BLE001 - surfaced to the model
            return _fail(f"Email gagal diakses: {exc}")
        return _fail(f"Aksi email tidak dikenal: {action!r}")


class EmailDraftTool(BaseTool):
    """Save an email draft into the mailbox's Drafts folder."""

    def get_definition(self) -> ToolDefinition:
        return ToolDefinition(
            name="email_draft",
            description=(
                "Save an email as a draft in the user's Drafts folder "
                "(nothing is sent). Use this when the user wants a "
                "message prepared for later review in the Email app."
            ),
            parameters=[
                ToolParameter(name="to", type="string", description="Recipient address."),
                ToolParameter(name="subject", type="string", description="Subject line."),
                ToolParameter(name="body", type="string", description="Message body (plain text)."),
                ToolParameter(
                    name="cc",
                    type="string",
                    description="Optional Cc address.",
                    required=False,
                ),
                ToolParameter(
                    name="account",
                    type="string",
                    description="Optional email account id or email address; omit for the active account.",
                    required=False,
                ),
            ],
        )

    async def execute(self, **kwargs: Any) -> ToolResult:
        user_id = _user_id(kwargs)
        if not user_id:
            return _no_user()
        to = str(kwargs.get("to") or "").strip()
        if not to:
            return _fail("Untuk membuat draf, sebutkan alamat tujuannya.")
        try:
            cfg = _email_cfg(user_id, kwargs)
            if cfg is None:
                return _fail("Akun email belum dikonfigurasi.")
            result = await asyncio.to_thread(
                _draft_blocking,
                cfg,
                to,
                str(kwargs.get("subject") or ""),
                str(kwargs.get("body") or ""),
                str(kwargs.get("cc") or ""),
            )
        except Exception as exc:  # noqa: BLE001
            return _fail(f"Draf gagal disimpan: {exc}")
        return ToolResult(
            content=(
                f"Draf tersimpan di folder {result['folder']}: "
                f"untuk {to}, subjek \"{kwargs.get('subject') or ''}\". "
                "Draf ini belum terkirim; pengguna bisa meninjaunya di aplikasi Email."
            ),
            metadata=result,
        )


class EmailSendTool(BaseTool):
    """Send an email through the user's configured account."""

    def get_definition(self) -> ToolDefinition:
        return ToolDefinition(
            name="email_send",
            description=(
                "Send an email from the user's account RIGHT NOW. "
                "Sending cannot be undone. Before calling this tool, "
                "confirm the recipient, subject, and body with the "
                "user in the conversation and only proceed once they "
                "have agreed — unless the user has already stated the "
                "recipient, subject, and content explicitly in their "
                "request. When in doubt, save an email_draft instead "
                "and let the user review it."
            ),
            parameters=[
                ToolParameter(name="to", type="string", description="Recipient address."),
                ToolParameter(name="subject", type="string", description="Subject line."),
                ToolParameter(name="body", type="string", description="Message body (plain text)."),
                ToolParameter(
                    name="cc",
                    type="string",
                    description="Optional Cc address.",
                    required=False,
                ),
                ToolParameter(
                    name="bcc",
                    type="string",
                    description="Optional Bcc address.",
                    required=False,
                ),
                ToolParameter(
                    name="account",
                    type="string",
                    description="Optional email account id or email address; omit for the active account.",
                    required=False,
                ),
            ],
        )

    async def execute(self, **kwargs: Any) -> ToolResult:
        user_id = _user_id(kwargs)
        if not user_id:
            return _no_user()
        to = str(kwargs.get("to") or "").strip()
        if not to:
            return _fail("Untuk mengirim email, sebutkan alamat tujuannya.")
        try:
            cfg = _email_cfg(user_id, kwargs)
            if cfg is None:
                return _fail("Akun email belum dikonfigurasi.")
            from chiron.api.routers.chiron_email import _send_blocking

            result = await asyncio.to_thread(
                _send_blocking,
                cfg,
                to,
                str(kwargs.get("subject") or ""),
                str(kwargs.get("body") or ""),
                str(kwargs.get("cc") or ""),
                str(kwargs.get("bcc") or ""),
            )
        except Exception as exc:  # noqa: BLE001
            return _fail(f"Email gagal terkirim: {exc}")
        return ToolResult(
            content=f"Email terkirim ke {to} dengan subjek \"{kwargs.get('subject') or ''}\".",
            metadata=result,
        )


class ChironNotesTool(BaseTool):
    """Read and write the Notes app's notes (its own per-user store)."""

    def get_definition(self) -> ToolDefinition:
        return ToolDefinition(
            name="chiron_notes",
            description=(
                "Use the user's Notes app (the standalone notes in "
                "Chiron, separate from the chat notebook). action="
                "'list' shows notes (pinned first, newest first). "
                "action='read' opens one note in full by `note_id`. "
                "action='create' adds a note with title and body. "
                "action='update' changes title/body/pinned of a note. "
                "action='delete' moves a note to the trash (it can be "
                "restored from the Notes app)."
            ),
            parameters=[
                ToolParameter(
                    name="action",
                    type="string",
                    description="What to do.",
                    enum=["list", "read", "create", "update", "delete"],
                ),
                ToolParameter(
                    name="note_id",
                    type="string",
                    description="read/update/delete: the note id from a list result.",
                    required=False,
                ),
                ToolParameter(
                    name="title",
                    type="string",
                    description="create/update: note title.",
                    required=False,
                ),
                ToolParameter(
                    name="body",
                    type="string",
                    description="create/update: note body (markdown text).",
                    required=False,
                ),
                ToolParameter(
                    name="pinned",
                    type="boolean",
                    description="update: pin or unpin the note.",
                    required=False,
                ),
            ],
        )

    async def execute(self, **kwargs: Any) -> ToolResult:
        user_id = _user_id(kwargs)
        if not user_id:
            return _no_user()
        from chiron.api.routers.chiron_notes import _find, _public, _read_notes, _write_notes

        action = str(kwargs.get("action") or "")
        notes = _read_notes(user_id)

        if action == "list":
            visible = [n for n in notes if not n.get("deleted_at")]
            visible.sort(key=lambda n: (not n.get("pinned", False), -(n.get("updated_at") or 0)))
            visible = visible[:NOTE_LIST_MAX]
            if not visible:
                return ToolResult(content="Belum ada catatan di aplikasi Notes.")
            lines = []
            for note in visible:
                public = _public(note)
                body = str(public["body"] or "").replace("\n", " ")
                if len(body) > 200:
                    body = body[:200] + "…"
                lines.append(
                    f"- [{public['id']}] {public['title'] or '(tanpa judul)'}"
                    + (" (disematkan)" if public["pinned"] else "")
                    + (f" — {body}" if body else "")
                )
            return ToolResult(
                content=f"{len(visible)} catatan:\n" + "\n".join(lines),
                metadata={"notes": [_public(n) for n in visible]},
            )

        if action == "create":
            now = time.time()
            note = {
                "id": uuid.uuid4().hex,
                "title": str(kwargs.get("title") or "")[:300],
                "body": str(kwargs.get("body") or "")[:200_000],
                "pinned": False,
                "created_at": now,
                "updated_at": now,
                "deleted_at": None,
            }
            notes.append(note)
            _write_notes(user_id, notes)
            return ToolResult(
                content=f"Catatan dibuat: \"{note['title'] or '(tanpa judul)'}\" (id {note['id']}).",
                metadata={"note": _public(note)},
            )

        note_id = str(kwargs.get("note_id") or "")
        note = _find(notes, note_id) if note_id else None
        if note is None or note.get("deleted_at"):
            return _fail("Catatan tidak ditemukan. Lihat dulu daftarnya dengan action='list'.")

        if action == "read":
            public = _public(note)
            body = str(public["body"] or "")
            if len(body) > NOTE_BODY_MAX_CHARS:
                body = body[:NOTE_BODY_MAX_CHARS] + "\n…(isi dipotong)"
            return ToolResult(
                content=f"# {public['title'] or '(tanpa judul)'}\n\n{body}",
                metadata={"note": public},
            )
        if action == "update":
            if kwargs.get("title") is not None:
                note["title"] = str(kwargs["title"])[:300]
            if kwargs.get("body") is not None:
                note["body"] = str(kwargs["body"])[:200_000]
            if kwargs.get("pinned") is not None:
                note["pinned"] = bool(kwargs["pinned"])
            note["updated_at"] = time.time()
            _write_notes(user_id, notes)
            return ToolResult(
                content=f"Catatan \"{note['title'] or '(tanpa judul)'}\" diperbarui.",
                metadata={"note": _public(note)},
            )
        if action == "delete":
            note["deleted_at"] = time.time()
            _write_notes(user_id, notes)
            return ToolResult(
                content=(
                    f"Catatan \"{note.get('title') or '(tanpa judul)'}\" dipindah ke sampah "
                    "(bisa dipulihkan dari aplikasi Notes)."
                )
            )
        return _fail(f"Aksi catatan tidak dikenal: {action!r}")


class TaskBoardTool(BaseTool):
    """Read and write the user's Task Board cards."""

    def get_definition(self) -> ToolDefinition:
        return ToolDefinition(
            name="task_board",
            description=(
                "Use the user's Task Board. action='list' shows task "
                "cards (optionally filtered by `status`: todo, doing, "
                "done). action='create' adds a card with a title, an "
                "optional note, and an optional due_date "
                "(YYYY-MM-DD). action='update' changes a card by "
                "`card_id`: title, note, status (set status='done' "
                "to complete a task), due_date, or archived."
            ),
            parameters=[
                ToolParameter(
                    name="action",
                    type="string",
                    description="What to do.",
                    enum=["list", "create", "update"],
                ),
                ToolParameter(
                    name="card_id",
                    type="string",
                    description="update: the card id from a list result.",
                    required=False,
                ),
                ToolParameter(
                    name="title",
                    type="string",
                    description="create/update: card title (max 160 chars).",
                    required=False,
                ),
                ToolParameter(
                    name="note",
                    type="string",
                    description="create/update: card note text.",
                    required=False,
                ),
                ToolParameter(
                    name="status",
                    type="string",
                    description="list filter / update: the card's column.",
                    required=False,
                    enum=["todo", "doing", "done"],
                ),
                ToolParameter(
                    name="due_date",
                    type="string",
                    description="create/update: due date as YYYY-MM-DD.",
                    required=False,
                ),
                ToolParameter(
                    name="archived",
                    type="boolean",
                    description="update: archive or unarchive the card.",
                    required=False,
                ),
            ],
        )

    async def execute(self, **kwargs: Any) -> ToolResult:
        if not _user_id(kwargs):
            return _no_user()
        from chiron.services.task_board import (
            CreateCard,
            UpdateCard,
            get_task_board_store,
        )

        action = str(kwargs.get("action") or "")
        try:
            store = get_task_board_store()
            if action == "list":
                board = await asyncio.to_thread(store.read)
                status = str(kwargs.get("status") or "")
                cards = [c for c in board.cards if not c.archived]
                if status:
                    cards = [c for c in cards if c.status == status]
                cards.sort(key=lambda c: c.updated_at, reverse=True)
                cards = cards[:TASK_LIST_MAX]
                if not cards:
                    return ToolResult(content="Papan tugas kosong" + (f" untuk status {status}." if status else "."))
                lines = [
                    f"- [{c.id}] ({c.status}) {c.title}"
                    + (f" — tenggat {c.due_date}" if c.due_date else "")
                    + (f" — {c.note[:120]}" if c.note else "")
                    for c in cards
                ]
                return ToolResult(
                    content=f"{len(cards)} kartu tugas:\n" + "\n".join(lines),
                    metadata={"cards": [c.model_dump(mode="json") for c in cards]},
                )
            if action == "create":
                title = str(kwargs.get("title") or "").strip()
                if not title:
                    return _fail("Untuk membuat tugas, sebutkan judulnya.")
                workspace_id = ""
                try:
                    from chiron.services.workspace.context import current_workspace_id

                    workspace_id = current_workspace_id() or ""
                except Exception:
                    workspace_id = ""
                before = {c.id for c in store.read().cards}
                payload = CreateCard(
                    title=title,
                    note=str(kwargs.get("note") or ""),
                    due_date=kwargs.get("due_date") or None,
                )
                board = await asyncio.to_thread(
                    store.create, payload, workspace_id or None
                )
                new_cards = [c for c in board.cards if c.id not in before]
                card = new_cards[0] if new_cards else None
                return ToolResult(
                    content=(
                        f"Tugas dibuat: \"{title}\" (status todo)"
                        + (f", id {card.id}." if card else ".")
                    ),
                    metadata={"card": card.model_dump(mode="json") if card else None},
                )
            if action == "update":
                card_id = str(kwargs.get("card_id") or "")
                if not card_id:
                    return _fail("Untuk mengubah tugas, sebutkan card_id dari hasil list.")
                board = await asyncio.to_thread(store.read)
                card = next((c for c in board.cards if c.id == card_id), None)
                if card is None:
                    return _fail("Kartu tugas tidak ditemukan.")
                changes: dict[str, Any] = {}
                for field in ("title", "note", "status", "due_date"):
                    if kwargs.get(field) is not None:
                        changes[field] = kwargs[field]
                if kwargs.get("archived") is not None:
                    changes["archived"] = bool(kwargs["archived"])
                if not changes:
                    return _fail("Tidak ada perubahan yang disebutkan.")
                await asyncio.to_thread(
                    store.update,
                    card_id,
                    UpdateCard(**changes),
                    workspace_id=card.workspace_id or "",
                )
                done_note = " Tugas selesai." if changes.get("status") == "done" else ""
                return ToolResult(content=f"Kartu \"{card.title}\" diperbarui.{done_note}")
        except ValueError as exc:
            return _fail(f"Permintaan tugas tidak valid: {exc}")
        except KeyError:
            return _fail("Kartu tugas tidak ditemukan.")
        except Exception as exc:  # noqa: BLE001
            return _fail(f"Papan tugas gagal diakses: {exc}")
        return _fail(f"Aksi tugas tidak dikenal: {action!r}")


def _clip_text(value: Any, limit: int) -> str:
    text = " ".join(str(value or "").split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def _book_row(item: dict[str, Any]) -> dict[str, Any]:
    book_key = str(item.get("book_key") or "")
    source, _, book_id = book_key.partition(":")
    # Open Library search rows carry the work id in book_id, while the
    # downloadable Library key carries the Internet Archive id. The agent
    # must pass the latter back to the Library downloader.
    if source in ("openlibrary", "archive") and book_id:
        pass
    elif item.get("book_id"):
        book_id = str(item["book_id"])
    return {
        "source": source,
        "book_id": book_id,
        "title": _clip_text(item.get("title"), 180),
        "authors": [_clip_text(a, 80) for a in (item.get("authors") or [])[:3]],
        "year": item.get("year"),
        "language": item.get("language", ""),
        "has_download": bool(item.get("has_download")),
        "formats": list(item.get("formats") or [])[:3],
        "in_library": bool(item.get("in_library")),
        "source_label": item.get("source", ""),
    }


def _structured_tool_result(payload: dict[str, Any], *, success: bool = True) -> ToolResult:
    return ToolResult(
        content=json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
        success=success,
        metadata=payload,
    )


class FindBooksTool(BaseTool):
    """Search catalogs; the Library downloader owns book downloads."""

    def get_definition(self) -> ToolDefinition:
        return ToolDefinition(
            name="find_books",
            description=(
                "Search for books the way the Find Books tab does: Project "
                "Gutenberg and Open Library first, Internet Archive as a "
                "fallback. action='search' takes `query` and optional `lang` "
                "('en' or 'id') and returns a compact structured list. "
                "action='download' takes `source` and `book_id` from a search "
                "result and starts the Library downloader on the server; the "
                "agent never downloads book bytes itself and must not use exec, "
                "curl, or a shell for books. action='status' takes "
                "`download_id` (or source + book_id) and returns the Library "
                "downloader's structured status. For download, also pass "
                "`title` and `authors` from the search result so Library "
                "rows and same-title fallback keep the real metadata. "
                "Only claim a book is saved "
                "when status is 'done' or 'already'; if it is queued, "
                "downloading, or processing, call status again or tell the user "
                "progress is visible in Library. If status is 'failed', "
                "report the structured error plainly and offer retry; "
                "never describe a failed download as a truncated result. "
                "Only has_download=true rows can be downloaded."
            ),
            parameters=[
                ToolParameter(
                    name="action",
                    type="string",
                    description="What to do.",
                    enum=["search", "download", "status"],
                ),
                ToolParameter(
                    name="query",
                    type="string",
                    description="search: title, author, or keywords.",
                    required=False,
                ),
                ToolParameter(
                    name="lang",
                    type="string",
                    description="search: optional language filter.",
                    required=False,
                    enum=["", "en", "id"],
                ),
                ToolParameter(
                    name="limit",
                    type="integer",
                    description="search: maximum results to show (default 5, max 10).",
                    required=False,
                ),
                ToolParameter(
                    name="source",
                    type="string",
                    description="download/status: the source from the search result.",
                    required=False,
                    enum=["gutenberg", "openlibrary", "archive"],
                ),
                ToolParameter(
                    name="book_id",
                    type="string",
                    description="download/status: the book_id from the search result.",
                    required=False,
                ),
                ToolParameter(
                    name="title",
                    type="string",
                    description="download: book title from the search result.",
                    required=False,
                ),
                ToolParameter(
                    name="authors",
                    type="array",
                    description="download: author names from the search result.",
                    required=False,
                    items={"type": "string"},
                ),
                ToolParameter(
                    name="download_id",
                    type="string",
                    description="status: download_id returned by action='download'.",
                    required=False,
                ),
            ],
        )

    async def execute(self, **kwargs: Any) -> ToolResult:
        user_id = _user_id(kwargs)
        if not user_id:
            return _no_user()
        action = str(kwargs.get("action") or "")
        try:
            if action == "search":
                return await self._search(user_id, kwargs)
            if action == "download":
                return await self._download(user_id, kwargs)
            if action == "status":
                return await self._status(user_id, kwargs)
        except Exception as exc:  # noqa: BLE001
            return _structured_tool_result(
                {"status": "failed", "error": _clip_text(exc, 240), "downloader": "library"},
                success=False,
            )
        return _fail(f"Aksi buku tidak dikenal: {action!r}")

    async def _search(self, user_id: str, kwargs: dict[str, Any]) -> ToolResult:
        from chiron.api.routers.chiron_books import (
            _book_index,
            _search_archive,
            _search_gutendex,
            _search_openlibrary,
        )

        query = str(kwargs.get("query") or "").strip()
        if not query:
            return _fail("Untuk mencari buku, sebutkan kata kuncinya.")
        lang = str(kwargs.get("lang") or "")
        if lang not in ("", "id", "en"):
            return _fail("Filter bahasa tidak dikenal (pakai 'en' atau 'id').")
        limit = max(1, min(int(kwargs.get("limit") or 5), BOOK_LIST_MAX))
        per_page = min(limit, 25)
        gut, ol = await asyncio.gather(
            _search_gutendex(query, lang, 1, per_page),
            _search_openlibrary(query, lang, 1, per_page),
            return_exceptions=True,
        )
        results: list[dict[str, Any]] = []
        for part in (gut, ol):
            if isinstance(part, Exception):
                continue
            part_results, _total = part
            results.extend(part_results)
        if not results:
            try:
                results, _total = await _search_archive(query, lang, 1, per_page)
            except Exception:
                results = []
        index = await _book_index(user_id)
        for item in results:
            item["in_library"] = item.get("book_key") in index

        def rank(item: dict[str, Any]) -> tuple[int, int, int]:
            title = re.sub(r"[^a-z0-9]+", " ", str(item.get("title") or "").lower()).strip()
            wanted = re.sub(r"[^a-z0-9]+", " ", query.lower()).strip()
            exact = 0 if title == wanted else 1 if wanted and wanted in title else 2
            return (exact, 0 if item.get("has_download") else 1, 0 if item.get("in_library") else 1)

        results.sort(key=rank)
        rows = [_book_row(item) for item in results[:limit]]
        return _structured_tool_result({
            "status": "ok",
            "query": _clip_text(query, 180),
            "returned": len(rows),
            "truncated": len(results) > len(rows),
            "results": rows,
        })

    async def _download(self, user_id: str, kwargs: dict[str, Any]) -> ToolResult:
        from chiron.api.routers.chiron_books import start_book_download, wait_book_download

        source = str(kwargs.get("source") or "").strip().lower()
        book_id = str(kwargs.get("book_id") or "").strip()
        if source not in ("gutenberg", "openlibrary", "archive") or not book_id:
            return _fail("Untuk mengunduh, sebutkan source dan book_id dari hasil pencarian.")
        title = _clip_text(kwargs.get("title"), 300)
        raw_authors = kwargs.get("authors") or []
        if isinstance(raw_authors, str):
            raw_authors = [raw_authors]
        authors = [_clip_text(a, 120) for a in raw_authors if str(a).strip()][:5]
        started = await start_book_download(user_id, source, book_id, title, authors)
        status = await wait_book_download(user_id, started["download_id"], timeout=100.0)
        payload = dict(status or started)
        payload["agent_downloaded"] = False
        if payload.get("status") == "failed":
            payload["message"] = (
                f"Library download failed for {payload.get('title') or book_id}: "
                f"{payload.get('error') or 'unknown error'}. Tell the user it "
                "failed and can be retried from Library or by asking again; "
                "do not say the result was truncated."
            )
        return _structured_tool_result(payload, success=payload.get("status") != "failed")

    async def _status(self, user_id: str, kwargs: dict[str, Any]) -> ToolResult:
        from chiron.api.routers.chiron_books import book_download_status

        status = await book_download_status(
            user_id,
            download_id=str(kwargs.get("download_id") or ""),
            source=str(kwargs.get("source") or ""),
            book_id=str(kwargs.get("book_id") or ""),
        )
        if status is None:
            return _structured_tool_result(
                {"status": "not_found", "downloader": "library", "agent_downloaded": False},
                success=False,
            )
        payload = dict(status)
        payload["agent_downloaded"] = False
        if payload.get("status") == "failed":
            payload["message"] = (
                f"Library download failed for {payload.get('title') or 'this book'}: "
                f"{payload.get('error') or 'unknown error'}. Tell the user it "
                "failed and can be retried from Library or by asking again; "
                "do not say the result was truncated."
            )
        return _structured_tool_result(payload, success=payload.get("status") != "failed")
