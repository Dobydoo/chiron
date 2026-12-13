"""Chiron memory consolidation activation (fork addition).

Upstream Chiron ships the three-layer memory subsystem with an LLM
consolidator, but consolidation is a MANUAL workbench action only:

- ``services/memory/settings.py`` holds budgets (update/audit/dedup/
  merge/chunking/reference) — no schedule, no threshold, no auto flag.
- The only callers of ``run_update`` / ``consolidate_l2`` /
  ``consolidate_l3`` in the whole tree are the workbench endpoints in
  ``api/routers/memory.py`` (built for the upstream web Memory page)
  and the store shims. No turn-end hook, no scheduler, and the CLI
  (``chiron_cli/memory.py``) only shows/clears.

The Chiron fork replaced the frontend wholesale (custom shell in web/)
and never built a Memory page, so the sole trigger path does not exist
in this product: L1 traces accumulated (49 chat events on day one)
while L2/L3 stayed empty forever.

This router adds the missing trigger, fork-side only:

- ``POST /api/chiron/memory/consolidate`` — start consolidation for the
  caller's own scope in a background task (per-scope guard).
- ``GET  /api/chiron/memory/status`` — trace totals, backlog, last run.
- ``periodic_consolidation_task()`` — every 15 minutes, consolidate any
  account scope whose L1 backlog reaches ``BACKLOG_THRESHOLD``.

Hermes safety: the L3 ``profile`` doc may carry the marked Hermes
import block (see chiron_hermes). The consolidator rewrites docs via
``parse`` -> ``serialize``, and the parser keeps only anchored bullet
entries — free-form text, including the marked block, would be eaten.
:func:`consolidate_scope` therefore lifts the block out before the
profile update and merges it back afterwards, verbatim, in a
``finally`` so a failed run cannot strand it.

``preferences`` is never consolidated: upstream reserves that slot for
the ``write_memory`` tool (the workbench run endpoint refuses it too).
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import json
import logging
from pathlib import Path

from fastapi import APIRouter, Depends

from chiron.api.routers.auth import TokenPayload, require_auth
from chiron.api.routers.chiron_hermes import _MARK_END, _MARK_START
from chiron.services.memory import get_memory_store, paths

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/chiron/memory", tags=["chiron"])

CHECK_INTERVAL_SECONDS = 900  # 15 minutes
BACKLOG_THRESHOLD = 5
_L3_AUTO_SLOTS = ("recent", "profile", "scope")  # preferences excluded by design
_STATE_NAME = "chiron-consolidation.json"

# Per-scope (memory root path) consolidation task registry.
_running: dict[str, asyncio.Task] = {}


# ── Scope helpers ────────────────────────────────────────────────────────


def _state_path() -> Path:
    return paths.memory_root() / _STATE_NAME


def _read_state() -> dict:
    try:
        p = _state_path()
        if p.exists():
            return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        pass
    return {}


def _write_state(patch: dict) -> dict:
    state = _read_state()
    state.update(patch)
    try:
        p = _state_path()
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(state, indent=2), encoding="utf-8")
    except Exception:
        logger.debug("chiron memory: state write failed", exc_info=True)
    return state


def _trace_event_count() -> int:
    """Total L1 events across every surface/day file in this scope."""
    total = 0
    root = paths.memory_root() / "trace"
    if not root.exists():
        return 0
    for f in root.glob("*/*.jsonl"):
        try:
            with f.open(encoding="utf-8") as fh:
                total += sum(1 for line in fh if line.strip())
        except Exception:
            continue
    return total


def _scope_status() -> dict:
    store = get_memory_store()
    rows = store.overview()
    backlog = sum(r.backlog for r in rows if r.layer == "L2")
    state = _read_state()
    root = str(paths.memory_root())
    task = _running.get(root)
    return {
        "trace_events": _trace_event_count(),
        "backlog": backlog,
        "running": bool(task and not task.done()),
        "last_run": state.get("last_run"),
        "docs": [
            {
                "layer": r.layer,
                "key": r.key,
                "exists": r.exists,
                "updated_at": r.updated_at,
                "entry_count": r.entry_count,
                "backlog": r.backlog,
            }
            for r in rows
        ],
    }


# ── Hermes block protection ──────────────────────────────────────────────


def _lift_hermes_block(raw: str) -> tuple[str, str | None]:
    """Split the marked Hermes block out of a raw L3 profile doc."""
    if _MARK_START in raw and _MARK_END in raw:
        head, rest = raw.split(_MARK_START, 1)
        block, tail = rest.split(_MARK_END, 1)
        block = f"{_MARK_START}{block}{_MARK_END}"
        stripped = (head.rstrip() + "\n\n" + tail.lstrip()).strip() + "\n"
        return stripped, block
    return raw, None


async def _update_l3_slot(store, slot: str, *, language: str, user_label: str) -> None:
    from chiron.services.memory.consolidator import run_update

    if slot != "profile":
        await run_update("L3", slot, language=language, user_label=user_label)
        return
    # Profile: keep the Hermes import block out of the consolidator's
    # parse->serialize rewrite, then merge it back verbatim.
    try:
        raw = store.read_raw("L3", "profile")
    except Exception:
        raw = ""
    stripped, block = _lift_hermes_block(raw or "")
    if block is not None:
        await store.overwrite_doc("L3", "profile", stripped)
    try:
        await run_update("L3", "profile", language=language, user_label=user_label)
    finally:
        if block is not None:
            try:
                current = store.read_raw("L3", "profile") or ""
                if _MARK_START not in current:
                    merged = f"{current.rstrip()}\n\n{block}\n".strip() + "\n"
                    await store.overwrite_doc("L3", "profile", merged)
            except Exception:
                logger.warning(
                    "chiron memory: failed to restore Hermes block into L3 profile",
                    exc_info=True,
                )


# ── Core consolidation ───────────────────────────────────────────────────


async def consolidate_scope(*, language: str = "en", user_label: str = "scheduler") -> dict:
    """Consolidate the CURRENT scope on the Memory model slot.

    Chiron fork: when the user's Memory slot (Settings > Koneksi AI >
    Model per tugas) resolves to its own model, it is installed as the
    scoped LLM config for the whole pass — the consolidator's internal
    calls resolve through get_llm_config(), so they follow the scope.
    Any resolution failure leaves the main connection in charge.
    """
    slot_token = None
    try:
        from chiron.multi_user.context import get_current_user
        from chiron.services.chiron_model_slots import resolve_slot_llm_config
        from chiron.services.llm.config import set_scoped_llm_config

        config = resolve_slot_llm_config(get_current_user().id, "memory")
        if config is not None:
            slot_token = set_scoped_llm_config(config)
    except Exception:
        slot_token = None
    try:
        return await _consolidate_scope_inner(language=language, user_label=user_label)
    finally:
        if slot_token is not None:
            try:
                from chiron.services.llm.config import reset_scoped_llm_config

                reset_scoped_llm_config(slot_token)
            except Exception:
                pass


async def _consolidate_scope_inner(*, language: str = "en", user_label: str = "scheduler") -> dict:
    """Run one full consolidation pass for the CURRENT scope.

    L2 update for every surface with backlog, then L3 update for
    recent/profile/scope (never preferences). Records the outcome in
    the scope's state file. Raises on failure after recording it.
    """
    from chiron.services.memory.consolidator import run_update

    store = get_memory_store()
    started = datetime.now(timezone.utc).isoformat()
    summary: dict = {
        "at": started,
        "ok": False,
        "surfaces": [],
        "slots": [],
        "error": None,
    }
    try:
        rows = store.overview()
        for row in rows:
            if row.layer == "L2" and row.backlog > 0:
                await run_update(
                    "L2", row.key, language=language, user_label=user_label
                )
                summary["surfaces"].append(row.key)
        # L3 synthesises from L2; only run when some L2 doc exists.
        rows = store.overview()
        if any(r.layer == "L2" and r.exists for r in rows):
            for slot in _L3_AUTO_SLOTS:
                await _update_l3_slot(
                    store, slot, language=language, user_label=user_label
                )
                summary["slots"].append(slot)
        summary["ok"] = True
    except Exception as exc:  # noqa: BLE001 — recorded + re-raised for the caller log
        summary["error"] = f"{type(exc).__name__}: {exc}"
        _write_state({"last_run": summary})
        raise
    _write_state({"last_run": summary})
    return summary


def start_scope_consolidation(user, *, language: str = "en") -> bool:
    """Start a background consolidation for *user*'s scope if idle.

    Returns True when a new task was started. The caller's user context
    is captured explicitly: background tasks must not drift into
    whatever scope happens to be ambient when they wake up.
    """
    from chiron.multi_user.paths import user_context

    root_key_holder: dict[str, str] = {}

    async def _job() -> None:
        with user_context(user):
            root_key_holder["root"] = str(paths.memory_root())
            try:
                await consolidate_scope(language=language, user_label=user.username)
            except Exception:
                logger.info(
                    "chiron memory: consolidation failed for %s",
                    user.username,
                    exc_info=True,
                )

    # Resolve the scope root synchronously for the guard key.
    from chiron.multi_user.paths import get_path_service_for_scope

    try:
        root_key = str(get_path_service_for_scope(user.scope).get_memory_dir())
    except Exception:
        root_key = f"user:{user.id}"

    existing = _running.get(root_key)
    if existing is not None and not existing.done():
        return False
    task = asyncio.create_task(_job())
    _running[root_key] = task
    return True


# ── Endpoints ────────────────────────────────────────────────────────────


@router.get("/status")
async def memory_status(_: TokenPayload = Depends(require_auth)) -> dict:
    return _scope_status()


@router.post("/consolidate")
async def memory_consolidate(
    payload: TokenPayload = Depends(require_auth),
) -> dict:
    from chiron.multi_user.context import user_from_token_payload

    user = user_from_token_payload(payload)
    started = start_scope_consolidation(user)
    status = _scope_status()
    return {"started": started, **status}


# ── Periodic sweep ───────────────────────────────────────────────────────


def _candidate_users() -> list:
    """Local admin + every registered account, deduped by user id."""
    from chiron.multi_user.context import user_from_token_payload
    from chiron.multi_user.identity import list_user_info
    from chiron.multi_user.paths import local_admin_user

    users = [local_admin_user()]
    seen = {users[0].id}
    try:
        records = list_user_info()
    except Exception:
        records = []
    for rec in records:
        uid = str(rec.get("id") or "")
        if not uid or uid in seen or rec.get("disabled"):
            continue
        seen.add(uid)

        class _P:  # minimal TokenPayload-shaped adapter
            user_id = uid
            username = str(rec.get("username") or uid)
            role = str(rec.get("role") or "user")

        users.append(user_from_token_payload(_P()))
    return users


async def _sweep_once() -> None:
    from chiron.multi_user.paths import user_context

    for user in _candidate_users():
        try:
            with user_context(user):
                rows = get_memory_store().overview()
                backlog = sum(r.backlog for r in rows if r.layer == "L2")
            if backlog >= BACKLOG_THRESHOLD:
                start_scope_consolidation(user)
        except Exception:
            logger.debug(
                "chiron memory: sweep skipped a scope", exc_info=True
            )


async def periodic_consolidation_task() -> None:
    """Background loop: consolidate scopes whose backlog is big enough."""
    await asyncio.sleep(120)  # let the server settle after startup
    while True:
        try:
            await _sweep_once()
        except Exception:
            # Never let a consolidation failure kill the loop.
            logger.debug("chiron memory: sweep failed", exc_info=True)
        await asyncio.sleep(CHECK_INTERVAL_SECONDS)
