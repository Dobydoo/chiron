"""Chiron Hermes memory sync (fork addition).

One-way sync, Hermes -> Chiron, for the machine owner's (admin) account
only — the scope the user approved on 2026-11-26. Reads Hermes memory
markdown from ~/.hermes (memories/, memory/, MEMORY.md) and merges it into
the admin's Chiron L3 ``profile`` memory doc inside a marked section, so
Chiron's own synthesis outside the markers is never touched and re-syncs
are idempotent. Chiron never writes back to Hermes.

Endpoints (admin only):
- POST /api/chiron/hermes/sync         run a sync now
- GET  /api/chiron/hermes/sync-status  detection + choice + last sync info

A periodic task (registered from main.py) re-runs the sync every 30
minutes while the admin's saved choice (chiron.json hermes.connect) is on.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, Depends

from chiron.api.routers.auth import TokenPayload, require_admin
from chiron.multi_user.paths import SYSTEM_ROOT
from chiron.services.memory import get_memory_store

router = APIRouter(prefix="/api/chiron/hermes", tags=["chiron"])

_STATE_FILE = SYSTEM_ROOT / "chiron.json"
_MARK_START = "<!-- chiron:hermes-import:start -->"
_MARK_END = "<!-- chiron:hermes-import:end -->"
SYNC_INTERVAL_SECONDS = 1800


def _hermes_home() -> Path:
    return Path.home() / ".hermes"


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


def _hermes_sources() -> list[tuple[str, str]]:
    home = _hermes_home()
    files: list[Path] = []
    for sub in ("memories", "memory"):
        d = home / sub
        if d.is_dir():
            files.extend(sorted(d.glob("*.md")))
    top = home / "MEMORY.md"
    if top.exists():
        files.append(top)
    out: list[tuple[str, str]] = []
    for f in files:
        try:
            text = f.read_text(encoding="utf-8").strip()
        except Exception:
            continue
        if text:
            out.append((str(f.relative_to(home)), text))
    return out


def _build_section(sources: list[tuple[str, str]]) -> str:
    parts = ["## Memori dari Hermes (impor satu arah)",
             "_Disalin otomatis dari Hermes; sumber kebenaran tetap di Hermes._", ""]
    for name, text in sources:
        parts.append(f"### {name}")
        parts.append(text)
        parts.append("")
    return "\n".join(parts).strip()


async def run_sync() -> dict:
    """Perform one sync into the current (admin) memory scope."""
    sources = _hermes_sources()
    now = datetime.now(timezone.utc).isoformat()
    if not sources:
        info = {"at": now, "files": 0, "chars": 0, "note": "tidak ada file memori Hermes"}
        hermes = {**(_read_state().get("hermes") or {}), "last_sync": info}
        _write_state({"hermes": hermes})
        return {"ok": True, **info}
    section = _build_section(sources)
    store = get_memory_store()
    try:
        current = store.read_raw("L3", "profile")
    except Exception:
        current = ""
    current = current or ""
    if _MARK_START in current and _MARK_END in current:
        head, rest = current.split(_MARK_START, 1)
        _, tail = rest.split(_MARK_END, 1)
        merged = f"{head.rstrip()}\n\n{_MARK_START}\n{section}\n{_MARK_END}{tail}"
    else:
        merged = f"{current.rstrip()}\n\n{_MARK_START}\n{section}\n{_MARK_END}\n".strip()
    await store.overwrite_doc("L3", "profile", merged)
    info = {"at": now, "files": len(sources), "chars": len(section)}
    hermes = {**(_read_state().get("hermes") or {}), "last_sync": info}
    _write_state({"hermes": hermes})
    return {"ok": True, **info}


@router.post("/sync")
async def hermes_sync(_: TokenPayload = Depends(require_admin)) -> dict:
    return await run_sync()


@router.get("/sync-status")
async def hermes_sync_status(_: TokenPayload = Depends(require_admin)) -> dict:
    hermes = _read_state().get("hermes") or {}
    home = _hermes_home()
    return {
        "detected": home.is_dir(),
        "path": str(home) if home.is_dir() else "",
        "connect": bool(hermes.get("connect", False)),
        "source_files": len(_hermes_sources()),
        "last_sync": hermes.get("last_sync"),
    }


async def periodic_sync_task() -> None:
    """Background loop: sync every 30 min while the admin opted in."""
    while True:
        await asyncio.sleep(SYNC_INTERVAL_SECONDS)
        try:
            hermes = _read_state().get("hermes") or {}
            if hermes.get("connect"):
                await run_sync()
        except Exception:
            # Never let a sync failure kill the loop or the server.
            pass
