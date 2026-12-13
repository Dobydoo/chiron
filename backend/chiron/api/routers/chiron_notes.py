"""Chiron per-user notes (fork addition).

A small personal notes app for the workspace. Notes live in one JSON
sidecar per user — data/users/<user_id>/chiron/notes.json — following
the same pattern as the library metadata and reading positions:

- GET    /api/chiron/notes            active notes (pinned first, then
                                      most recently updated)
- POST   /api/chiron/notes            create
- PUT    /api/chiron/notes/{id}       update title / body / pinned
- DELETE /api/chiron/notes/{id}       soft delete (sets deleted_at)
- GET    /api/chiron/notes/trash      soft-deleted notes
- POST   /api/chiron/notes/{id}/restore
- DELETE /api/chiron/notes/{id}/purge permanent delete (trash only)

Ownership is structural: the file itself is per user, so an id that
belongs to another user simply does not exist here and yields 404.
"""

from __future__ import annotations

import time
import uuid
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from chiron.api.routers.auth import TokenPayload, require_auth
from chiron.api.routers.chiron_privacy import privacy_guard
from chiron.multi_user.paths import USERS_ROOT

router = APIRouter(
    prefix="/api/chiron",
    tags=["chiron"],
    dependencies=[Depends(privacy_guard("notes"))],
)

MAX_TITLE = 300
MAX_BODY = 200_000


def _user_dir(user_id: str) -> Path:
    safe = "".join(c for c in user_id if c.isalnum() or c in ("-", "_")) or "local"
    d = USERS_ROOT / safe / "chiron"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _read_notes(user_id: str) -> list[dict[str, Any]]:
    import json

    path = _user_dir(user_id) / "notes.json"
    try:
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("notes"), list):
                return [n for n in data["notes"] if isinstance(n, dict) and n.get("id")]
    except Exception:
        pass
    return []


def _write_notes(user_id: str, notes: list[dict[str, Any]]) -> None:
    import json

    path = _user_dir(user_id) / "notes.json"
    path.write_text(
        json.dumps({"notes": notes}, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )


def _public(note: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": note["id"],
        "title": note.get("title", ""),
        "body": note.get("body", ""),
        "pinned": bool(note.get("pinned", False)),
        "created_at": note.get("created_at"),
        "updated_at": note.get("updated_at"),
        "deleted_at": note.get("deleted_at"),
    }


def _find(notes: list[dict[str, Any]], note_id: str) -> dict[str, Any] | None:
    return next((n for n in notes if n.get("id") == note_id), None)


class NoteCreate(BaseModel):
    title: str = Field(default="", max_length=MAX_TITLE)
    body: str = Field(default="", max_length=MAX_BODY)


class NoteUpdate(BaseModel):
    title: str | None = Field(default=None, max_length=MAX_TITLE)
    body: str | None = Field(default=None, max_length=MAX_BODY)
    pinned: bool | None = None


@router.get("/notes")
async def notes_list(payload: TokenPayload = Depends(require_auth)) -> dict:
    notes = [n for n in _read_notes(payload.user_id) if not n.get("deleted_at")]
    notes.sort(key=lambda n: (not n.get("pinned", False), -(n.get("updated_at") or 0)))
    return {"notes": [_public(n) for n in notes]}


@router.post("/notes", status_code=201)
async def notes_create(body: NoteCreate, payload: TokenPayload = Depends(require_auth)) -> dict:
    notes = _read_notes(payload.user_id)
    now = time.time()
    note = {
        "id": uuid.uuid4().hex,
        "title": body.title,
        "body": body.body,
        "pinned": False,
        "created_at": now,
        "updated_at": now,
        "deleted_at": None,
    }
    notes.append(note)
    _write_notes(payload.user_id, notes)
    return _public(note)


@router.put("/notes/{note_id}")
async def notes_update(note_id: str, body: NoteUpdate,
                       payload: TokenPayload = Depends(require_auth)) -> dict:
    notes = _read_notes(payload.user_id)
    note = _find(notes, note_id)
    if note is None or note.get("deleted_at"):
        raise HTTPException(status_code=404, detail="Note not found")
    if body.title is not None:
        note["title"] = body.title
    if body.body is not None:
        note["body"] = body.body
    if body.pinned is not None:
        note["pinned"] = body.pinned
    note["updated_at"] = time.time()
    _write_notes(payload.user_id, notes)
    return _public(note)


@router.delete("/notes/{note_id}")
async def notes_soft_delete(note_id: str, payload: TokenPayload = Depends(require_auth)) -> dict:
    notes = _read_notes(payload.user_id)
    note = _find(notes, note_id)
    if note is None or note.get("deleted_at"):
        raise HTTPException(status_code=404, detail="Note not found")
    note["deleted_at"] = time.time()
    _write_notes(payload.user_id, notes)
    return {"id": note_id, "deleted": True}


@router.get("/notes/trash")
async def notes_trash(payload: TokenPayload = Depends(require_auth)) -> dict:
    notes = [n for n in _read_notes(payload.user_id) if n.get("deleted_at")]
    notes.sort(key=lambda n: -(n.get("deleted_at") or 0))
    return {"notes": [_public(n) for n in notes]}


@router.post("/notes/{note_id}/restore")
async def notes_restore(note_id: str, payload: TokenPayload = Depends(require_auth)) -> dict:
    notes = _read_notes(payload.user_id)
    note = _find(notes, note_id)
    if note is None or not note.get("deleted_at"):
        raise HTTPException(status_code=404, detail="Note not found in trash")
    note["deleted_at"] = None
    _write_notes(payload.user_id, notes)
    return _public(note)


@router.delete("/notes/{note_id}/purge")
async def notes_purge(note_id: str, payload: TokenPayload = Depends(require_auth)) -> dict:
    notes = _read_notes(payload.user_id)
    note = _find(notes, note_id)
    if note is None:
        raise HTTPException(status_code=404, detail="Note not found")
    if not note.get("deleted_at"):
        raise HTTPException(status_code=409, detail="Note is not in the trash")
    _write_notes(payload.user_id, [n for n in notes if n.get("id") != note_id])
    return {"id": note_id, "purged": True}
