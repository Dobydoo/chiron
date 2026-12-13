"""Chiron telemetry consent (fork addition, not upstream Chiron).

Privacy contract, enforced here in one place:

- The backend never enables telemetry by itself. A new install
  consents in the setup wizard, where the checkbox starts checked
  next to the full explanation and can be unchecked (user decision
  13 Dec 2026); finishing unchecked sends nothing and creates no
  instance id. Existing installs stay off until their admin turns
  telemetry on in Settings.
- The payload is exactly the receiver contract and nothing else:
  ``{schema_version: 1, event, chiron_version, os, mode, instance_id}``
  plus ``crash_type`` / ``crash_message`` (sanitized, max 500 chars)
  for crash reports. No workspace contents, books, prompts, email,
  username, API keys, or IP address ever enter the payload.
- ``instance_id`` is a random UUID created locally at opt-in time and
  deleted on opt-out. It is never derived from any account or machine
  identifier.
- Sending is frugal: one ``startup`` event after opt-in, then at most
  one ``heartbeat`` per week, gated on the persisted last-sent time so
  restarts cannot spam. Failures are silent, the timeout is short,
  there are no retries, and sending never blocks startup.
- Crash summaries are captured locally only while telemetry is on,
  and a crash report is sent only after the admin approves that
  specific report in Settings. General opt-in alone never sends one.

State is per instance (one admin decision for the whole install) in
``data/system/telemetry.json``. The receiver is
``POST https://usechiron.app/api/telemetry`` (204 on success);
``CHIRON_TELEMETRY_ENDPOINT`` overrides it for tests and self-hosted
receivers. ``CHIRON_DESKTOP=1`` (or ``CHIRON_MODE=desktop``) marks a
desktop install; everything else reports ``mode: "server"``.
"""

from __future__ import annotations

import asyncio
import getpass
import json
import logging
import os
import platform
import re
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

logger = logging.getLogger(__name__)

# Keep in sync with web/src/version.ts (APP_VERSION), the version the
# UI shows in Settings > About.
CHIRON_VERSION = os.environ.get("CHIRON_VERSION", "").strip() or "0.1.0"
SCHEMA_VERSION = 1
DEFAULT_ENDPOINT = "https://usechiron.app/api/telemetry"
HEARTBEAT_INTERVAL = timedelta(days=7)
SEND_TIMEOUT_SECONDS = 3.0
CRASH_MESSAGE_MAX = 500
PENDING_CRASH_MAX = 10

_lock = threading.Lock()


def endpoint() -> str:
    return os.environ.get("CHIRON_TELEMETRY_ENDPOINT", "").strip() or DEFAULT_ENDPOINT


def mode() -> str:
    if os.environ.get("CHIRON_DESKTOP") == "1":
        return "desktop"
    if os.environ.get("CHIRON_MODE", "").strip().lower() == "desktop":
        return "desktop"
    return "server"


def os_name() -> str:
    system = platform.system().lower()
    return {"darwin": "macos", "windows": "windows", "linux": "linux"}.get(
        system, system or "unknown"
    )


def _state_path() -> Path:
    override = os.environ.get("CHIRON_TELEMETRY_STATE_FILE", "").strip()
    if override:
        return Path(override)
    from chiron.multi_user.paths import SYSTEM_ROOT

    return SYSTEM_ROOT / "telemetry.json"


def _read_state() -> dict:
    try:
        path = _state_path()
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


def _write_state(state: dict) -> dict:
    path = _state_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(state, indent=2), encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    tmp.replace(path)
    return state


def _pending(state: dict) -> list[dict]:
    rows = state.get("pending_crashes")
    return [r for r in rows if isinstance(r, dict)] if isinstance(rows, list) else []


def public_state() -> dict:
    """What Settings may see. Never includes the instance id itself."""
    with _lock:
        state = _read_state()
    return {
        "enabled": state.get("enabled") is True,
        "mode": mode(),
        "endpoint": endpoint(),
        "last_sent_at": state.get("last_sent_at"),
        "last_event": state.get("last_event"),
        "pending_crashes": [
            {
                "id": str(r.get("id") or ""),
                "crash_type": str(r.get("crash_type") or ""),
                "crash_message": str(r.get("crash_message") or ""),
                "captured_at": r.get("captured_at"),
            }
            for r in _pending(state)
        ],
    }


def is_enabled() -> bool:
    return _read_state().get("enabled") is True


def set_enabled(enabled: bool) -> dict:
    """Record the admin decision.

    Opt-in creates the anonymous instance id (once). Opt-out deletes
    it, so a later opt-in starts as a brand-new anonymous instance.
    Pending crash summaries stay local and unsendable while off; the
    admin can discard them in Settings.
    """
    with _lock:
        state = _read_state()
        state["enabled"] = bool(enabled)
        state["decided_at"] = datetime.now(timezone.utc).isoformat()
        if enabled:
            if not state.get("instance_id"):
                state["instance_id"] = str(uuid4())
        else:
            state["instance_id"] = None
        _write_state(state)
    return public_state()


def build_payload(event: str, state: dict, crash: dict | None = None) -> dict:
    """The exact receiver contract. No other fields, ever."""
    payload = {
        "schema_version": SCHEMA_VERSION,
        "event": event,
        "chiron_version": CHIRON_VERSION,
        "os": os_name(),
        "mode": mode(),
        "instance_id": str(state.get("instance_id") or ""),
    }
    if event == "crash" and crash:
        payload["crash_type"] = str(crash.get("crash_type") or "")[:100]
        message = str(crash.get("crash_message") or "")[:CRASH_MESSAGE_MAX]
        if message:
            payload["crash_message"] = message
    return payload


def _post(payload: dict) -> bool:
    """One short, silent attempt. True only on a 2xx answer."""
    try:
        import httpx

        # trust_env stays on so installs behind an operator proxy can
        # still reach the receiver; the payload itself is anonymous.
        with httpx.Client(timeout=SEND_TIMEOUT_SECONDS) as client:
            resp = client.post(
                endpoint(),
                json=payload,
                headers={"User-Agent": "Chiron telemetry"},
            )
        return 200 <= resp.status_code < 300
    except Exception:
        logger.debug("telemetry: send failed silently", exc_info=True)
        return False


def _send(event: str, crash: dict | None = None) -> bool:
    with _lock:
        state = _read_state()
        if state.get("enabled") is not True or not state.get("instance_id"):
            return False
        payload = build_payload(event, state, crash)
    if not _post(payload):
        return False
    with _lock:
        state = _read_state()
        # Opt-out may have landed while the request was in flight; do
        # not resurrect bookkeeping for an instance that opted out.
        if state.get("enabled") is True and state.get("instance_id") == payload["instance_id"]:
            state["last_sent_at"] = datetime.now(timezone.utc).isoformat()
            state["last_event"] = event
            _write_state(state)
    return True


def send_startup() -> bool:
    """The single startup event right after opt-in."""
    return _send("startup")


def _last_sent(state: dict) -> datetime | None:
    raw = state.get("last_sent_at")
    if not isinstance(raw, str):
        return None
    try:
        parsed = datetime.fromisoformat(raw)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def maybe_send_on_startup(now: datetime | None = None) -> str | None:
    """Startup hook: first event after opt-in, else weekly heartbeat.

    Returns the event sent, or None. Restarts inside the weekly
    window send nothing, so this can run on every boot safely.
    """
    now = now or datetime.now(timezone.utc)
    state = _read_state()
    if state.get("enabled") is not True or not state.get("instance_id"):
        return None
    last = _last_sent(state)
    if last is None:
        return "startup" if _send("startup") else None
    if now - last >= HEARTBEAT_INTERVAL:
        return "heartbeat" if _send("heartbeat") else None
    return None


async def periodic_telemetry_task() -> None:
    """Long-running servers: re-check the weekly heartbeat daily.

    The first check runs shortly after startup (never blocking it);
    after that a cheap state read once a day is all this costs.
    """
    await asyncio.sleep(10)
    while True:
        try:
            await asyncio.to_thread(maybe_send_on_startup)
        except Exception:
            logger.debug("telemetry: periodic check failed", exc_info=True)
        await asyncio.sleep(24 * 3600)


# ── Crash capture (local only, approval-gated sending) ───────────────

_PATH_RE = re.compile(r"(?:[A-Za-z]:\\|~/|/)[^\s:'\"()\[\]{}<>]*")
_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_SECRET_RE = re.compile(
    r"(?i)\b(?:bearer\s+\S+|sk-[A-Za-z0-9_-]{8,}|"
    r"(?:api[_-]?key|password|passwd|token|secret)\s*[:=]\s*\S+)"
)
_URL_RE = re.compile(r"https?://[^\s:'\"()\[\]{}<>]+")


def sanitize_crash_message(message: str) -> str:
    """Strip anything that could identify a person or their data.

    File paths, home directory, OS username, emails, URLs, and
    secret-looking tokens are removed before the summary is stored,
    so even the local pending copy holds nothing sensitive.
    """
    text = str(message or "")
    home = str(Path.home())
    if home and home != "/":
        text = text.replace(home, "~")
    try:
        user = getpass.getuser()
    except Exception:
        user = ""
    if user and len(user) > 2:
        text = re.sub(rf"\b{re.escape(user)}\b", "<user>", text)
    text = _URL_RE.sub("<url>", text)
    text = _EMAIL_RE.sub("<email>", text)
    text = _SECRET_RE.sub("<redacted>", text)
    text = _PATH_RE.sub("<path>", text)
    text = " ".join(text.split())
    return text[:CRASH_MESSAGE_MAX]


def record_crash(exc: BaseException) -> bool:
    """Store a sanitized pending summary. Local only, never sends.

    Captured only while telemetry is on: an install that never opted
    in stores nothing. Identical repeats collapse into one report.
    """
    try:
        crash_type = type(exc).__name__[:100]
        crash_message = sanitize_crash_message(str(exc))
        with _lock:
            state = _read_state()
            if state.get("enabled") is not True:
                return False
            pending = _pending(state)
            if any(
                r.get("crash_type") == crash_type
                and r.get("crash_message") == crash_message
                for r in pending
            ):
                return False
            pending.append(
                {
                    "id": uuid4().hex,
                    "crash_type": crash_type,
                    "crash_message": crash_message,
                    "captured_at": datetime.now(timezone.utc).isoformat(),
                }
            )
            state["pending_crashes"] = pending[-PENDING_CRASH_MAX:]
            _write_state(state)
        return True
    except Exception:
        # Crash capture must never become a second crash.
        logger.debug("telemetry: crash capture failed", exc_info=True)
        return False


def send_pending_crash(crash_id: str) -> bool:
    """Send one report the admin just approved in Settings.

    Requires general opt-in (for the instance id) plus this explicit
    per-report approval. On failure the report stays pending.
    """
    with _lock:
        state = _read_state()
        crash = next((r for r in _pending(state) if r.get("id") == crash_id), None)
    if crash is None:
        return False
    if not _send("crash", crash):
        return False
    with _lock:
        state = _read_state()
        state["pending_crashes"] = [r for r in _pending(state) if r.get("id") != crash_id]
        _write_state(state)
    return True


def discard_pending_crash(crash_id: str) -> bool:
    with _lock:
        state = _read_state()
        pending = _pending(state)
        kept = [r for r in pending if r.get("id") != crash_id]
        if len(kept) == len(pending):
            return False
        state["pending_crashes"] = kept
        _write_state(state)
    return True
