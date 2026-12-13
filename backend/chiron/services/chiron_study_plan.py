"""Study Plan: recurring practice schedules per theme (Chiron fork).

A plan says "theme X, casual/professional, on these weekdays at this
time". Sessions are materialised 14 days ahead from the plan and run a
small lifecycle driven by the learner's decisions (13 Dec 2026):

- A session may be done any time ahead of its day, however far. Doing
  it early marks it ``done_early``; on the day itself it is not owed
  any more but may be done again. A finished session (early or on the
  day) expires the day after its scheduled date (``expired_done``).
- An unfinished session that passes its day is shifted to the next
  day (``shifted``, one miss). Missing that day too (second miss)
  expires it on the third day (``expired``). Expiry only ever happens
  after two misses without doing it, or the day after finishing.
- The weekly recommendation is about ALL themes together: every theme
  should get at least one session within a week. It suggests, never
  forces; weekdays stay free-form.
- Email reminders are opt-in and off by default.

State lives in one sidecar per user,
``data/users/<uid>/chiron/study-plan.json`` (same pattern as tasks).
The cycle logic is pure with an injectable ``now`` so it can be
simulated in tests; task completion is fed in as ``task_states``.
"""

from __future__ import annotations

import json
import re
import time
import uuid
from copy import deepcopy
from datetime import date, datetime, time as dtime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from chiron.multi_user.paths import USERS_ROOT

PRACTICE_TYPES = {"casual", "professional"}
CASUAL_LEVELS = ["first-timer", "newbie", "intermediate", "advanced", "proficient"]
GOAL_TYPES = {"certification", "exam", "olympiad", "other"}
MATERIALIZE_DAYS = 14
PREPARE_WINDOW_S = 24 * 3600
MAX_PLANS = 50
_TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")

_TERMINAL = {"expired", "expired_done"}
_DONE = {"done", "done_early"}


# ── Store ────────────────────────────────────────────────────────────


def user_dir(user_id: str) -> Path:
    safe = "".join(c for c in str(user_id) if c.isalnum() or c in ("-", "_")) or "local"
    d = USERS_ROOT / safe / "chiron"
    d.mkdir(parents=True, exist_ok=True)
    return d


def store_path(user_id: str) -> Path:
    return user_dir(user_id) / "study-plan.json"


def read_state(user_id: str) -> dict[str, Any]:
    try:
        path = store_path(user_id)
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                plans = [p for p in data.get("plans") or [] if isinstance(p, dict) and p.get("id")]
                sessions = [
                    s for s in data.get("sessions") or []
                    if isinstance(s, dict) and s.get("id")
                ]
                return {"plans": plans, "sessions": sessions}
    except Exception:
        pass
    return {"plans": [], "sessions": []}


def write_state(user_id: str, state: dict[str, Any]) -> None:
    path = store_path(user_id)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(
        json.dumps(
            {"plans": state.get("plans", []), "sessions": state.get("sessions", [])},
            indent=2, ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    tmp.replace(path)


def has_state_file(user_id: str) -> bool:
    safe = "".join(c for c in str(user_id) if c.isalnum() or c in ("-", "_")) or "local"
    return (USERS_ROOT / safe / "chiron" / "study-plan.json").exists()


# ── Validation (shared by the router and the agent tool) ────────────


def _ask(what: str) -> ValueError:
    return ValueError(
        f"info study plan belum jelas: {what}; tanya user dulu lewat "
        "kartu ask_user sebelum membuat study plan"
    )


def validate_plan(
    payload: dict[str, Any],
    *,
    source: str = "manual",
    existing: dict[str, Any] | None = None,
    now: float | None = None,
    strict_agent: bool = False,
) -> dict[str, Any]:
    """Normalise a plan payload or raise ValueError telling the agent
    to clarify with an ask_user card (mirrors save_practice_task).

    ``strict_agent`` additionally requires the decisions only the
    learner can make to be explicit: timezone, question count (or an
    explicit agent recommendation), and email reminders on or off.
    """
    if not isinstance(payload, dict):
        raise _ask("payload study plan bukan objek")
    now = time.time() if now is None else now

    theme = str(payload.get("theme") or "").strip()[:200]
    if not theme:
        raise _ask("tema belum disebut")
    practice_type = str(payload.get("practice_type") or "").strip().lower()
    if practice_type not in PRACTICE_TYPES:
        raise _ask("jenis practice belum jelas, casual atau professional")

    level = str(payload.get("level") or "").strip().lower() or None
    goal_type = str(payload.get("goal_type") or "").strip().lower() or None
    goal_text = str(payload.get("goal_text") or "").strip()[:500]
    if practice_type == "casual":
        if level not in CASUAL_LEVELS:
            raise _ask(
                "casual butuh level: first-timer, newbie, intermediate, "
                "advanced, atau proficient"
            )
        goal_type, goal_text = None, ""
    else:
        if goal_type is not None and goal_type not in GOAL_TYPES:
            raise _ask(
                "professional butuh jenis tujuan: certification, exam, "
                "olympiad, atau other"
            )
        if goal_type is None and not goal_text:
            raise _ask(
                "professional butuh tujuan (sertifikasi, ujian, "
                "olimpiade, atau lainnya) beserta detailnya"
            )
        level = None

    weekdays_raw = payload.get("weekdays")
    if not isinstance(weekdays_raw, list) or not weekdays_raw:
        raise _ask("hari latihan belum dipilih (weekdays 0=Senin..6=Minggu)")
    weekdays: list[int] = []
    for day in weekdays_raw:
        if isinstance(day, bool) or not isinstance(day, int) or not 0 <= day <= 6:
            raise _ask("weekdays harus angka 0 (Senin) sampai 6 (Minggu)")
        if day not in weekdays:
            weekdays.append(day)
    weekdays.sort()

    time_str = str(payload.get("time") or "").strip()
    if not _TIME_RE.match(time_str):
        raise _ask("jam latihan belum jelas, format HH:MM")

    timezone = str(payload.get("timezone") or "").strip()
    if not timezone:
        if strict_agent:
            raise _ask("zona waktu user belum jelas")
        timezone = "Asia/Jakarta"
    try:
        ZoneInfo(timezone)
    except (ZoneInfoNotFoundError, ValueError):
        raise _ask(f"zona waktu tidak dikenal: {timezone}")

    count_raw = payload.get("count")
    count: int | None = None
    if count_raw is not None:
        if isinstance(count_raw, bool) or not isinstance(count_raw, int):
            raise _ask("jumlah soal harus angka")
        if not 1 <= count_raw <= 40:
            raise _ask("jumlah soal harus 1 sampai 40")
        count = count_raw
    count_source = str(payload.get("count_source") or "").strip().lower()
    if count_source not in {"user", "agent"}:
        if strict_agent and count is None:
            raise _ask(
                "jumlah soal belum jelas: user memilih sendiri atau "
                "agent merekomendasikan dari kebiasaan belajar"
            )
        count_source = "user" if count is not None else "agent"
    if count is None:
        # No count yet: the set size is decided at preparation time
        # (casual recommendation / professional standard research).
        count_source = "agent"

    reminders_raw = payload.get("reminders")
    if strict_agent and not (
        isinstance(reminders_raw, dict)
        and isinstance(reminders_raw.get("email"), bool)
    ):
        raise _ask(
            "pengingat email belum jelas: email itu opsional dan mati "
            "bawaan, tanya user mau dinyalakan atau tidak"
        )
    reminders_in = reminders_raw if isinstance(reminders_raw, dict) else {}
    reminders = {
        "in_app": bool(reminders_in.get("in_app", True)),
        "calendar": bool(reminders_in.get("calendar", True)),
        "email": bool(reminders_in.get("email", False)),
    }

    active = payload.get("active", True)
    if not isinstance(active, bool):
        active = bool(active)
    language = "en" if str(payload.get("language") or "en").startswith("en") else "id"

    time_limit = payload.get("time_limit_minutes")
    if isinstance(time_limit, bool) or not isinstance(time_limit, int) or time_limit < 1:
        time_limit = None
    else:
        time_limit = min(time_limit, 600)

    skills_raw = payload.get("skills")
    skills = sorted(
        {str(x).strip().lower() for x in skills_raw}
        & {"listening", "speaking"}
    ) if isinstance(skills_raw, list) else []
    # A theme that plainly names a voice skill (IELTS listening,
    # speaking practice) schedules that skill even when the caller
    # did not pass it explicitly.
    theme_lower = theme.lower()
    if not skills:
        if "listening" in theme_lower or "menyimak" in theme_lower:
            skills.append("listening")
        if "speaking" in theme_lower or "berbicara" in theme_lower:
            skills.append("speaking")

    plan = {
        "id": (existing or {}).get("id") or uuid.uuid4().hex[:16],
        "theme": theme,
        "skills": skills,
        "practice_type": practice_type,
        "level": level,
        "goal_type": goal_type,
        "goal_text": goal_text,
        "weekdays": weekdays,
        "time": time_str,
        "timezone": timezone,
        "count": count,
        "count_source": count_source,
        "reminders": reminders,
        "active": active,
        "source": source if source in {"manual", "agent"} else "manual",
        "created_at": (existing or {}).get("created_at") or now,
        "updated_at": now,
        # Internal fields (not part of the public contract): they ride
        # along so set preparation and reminders need no other lookup.
        "language": language,
        "recommendation_reason": str(
            payload.get("recommendation_reason") or ""
        ).strip()[:500],
        "time_limit_minutes": time_limit if practice_type == "professional" else None,
        "standard_basis": (
            str(payload.get("standard_basis") or "").strip()[:1000]
            if practice_type == "professional" else ""
        ),
    }
    return plan


def public_plan(plan: dict[str, Any]) -> dict[str, Any]:
    reminders = plan.get("reminders") or {}
    return {
        "id": plan["id"],
        "theme": plan.get("theme", ""),
        "skills": list(plan.get("skills") or []),
        "practice_type": plan.get("practice_type", "casual"),
        "level": plan.get("level"),
        "goal_type": plan.get("goal_type"),
        "goal_text": plan.get("goal_text", ""),
        "weekdays": list(plan.get("weekdays") or []),
        "time": plan.get("time", "19:00"),
        "timezone": plan.get("timezone", "Asia/Jakarta"),
        "count": plan.get("count"),
        "count_source": plan.get("count_source", "user"),
        "reminders": {
            "in_app": bool(reminders.get("in_app", True)),
            "calendar": bool(reminders.get("calendar", True)),
            "email": bool(reminders.get("email", False)),
        },
        "active": bool(plan.get("active", True)),
        "source": plan.get("source", "manual"),
        "created_at": plan.get("created_at"),
        "updated_at": plan.get("updated_at"),
    }


def public_session(
    session: dict[str, Any], plan: dict[str, Any] | None
) -> dict[str, Any]:
    status = session.get("status", "upcoming")
    can_start = status in {"upcoming", "ready", "shifted", "done_early", "done"} and bool(
        plan and plan.get("active", True)
    )
    return {
        "id": session["id"],
        "plan_id": session.get("plan_id", ""),
        "theme": session.get("theme", ""),
        "practice_type": session.get("practice_type", "casual"),
        "level": session.get("level"),
        "goal_text": session.get("goal_text", ""),
        "scheduled_at": session.get("scheduled_at"),
        "scheduled_date": session.get("scheduled_date", ""),
        "status": status,
        "misses": int(session.get("misses") or 0),
        "task_id": session.get("task_id"),
        "task_status": session.get("task_status"),
        "count": session.get("count"),
        "completed_at": session.get("completed_at"),
        "expires_at": session.get("expires_at"),
        "can_start": can_start,
    }


# ── Cycle logic ──────────────────────────────────────────────────────


def _zone(name: str | None) -> ZoneInfo:
    try:
        return ZoneInfo(name or "Asia/Jakarta")
    except (ZoneInfoNotFoundError, ValueError):
        return ZoneInfo("Asia/Jakarta")


def _at(day: date, time_str: str, zone: ZoneInfo) -> float:
    match = _TIME_RE.match(time_str or "")
    hour, minute = (int(match.group(1)), int(match.group(2))) if match else (19, 0)
    return datetime.combine(day, dtime(hour, minute), zone).timestamp()


def _midnight(day: date, zone: ZoneInfo) -> float:
    return datetime.combine(day, dtime(0, 0), zone).timestamp()


def _parse_date(value: Any) -> date | None:
    try:
        return date.fromisoformat(str(value))
    except (TypeError, ValueError):
        return None


def _new_session(plan: dict[str, Any], day: date) -> dict[str, Any]:
    zone = _zone(plan.get("timezone"))
    return {
        "id": f"{plan['id']}-{day.isoformat()}",
        "plan_id": plan["id"],
        "theme": plan.get("theme", ""),
        "skills": list(plan.get("skills") or []),
        "practice_type": plan.get("practice_type", "casual"),
        "level": plan.get("level"),
        "goal_type": plan.get("goal_type"),
        "goal_text": plan.get("goal_text", ""),
        "timezone": plan.get("timezone", "Asia/Jakarta"),
        "time": plan.get("time", "19:00"),
        "original_date": day.isoformat(),
        "scheduled_date": day.isoformat(),
        "scheduled_at": _at(day, plan.get("time", "19:00"), zone),
        "status": "upcoming",
        "misses": 0,
        "task_id": None,
        "task_status": None,
        "count": plan.get("count"),
        "completed_at": None,
        "expires_at": _midnight(day + timedelta(days=2), zone),
        "reminders_sent": [],
        "reminder_attempts": {},
        "calendar_event_id": None,
        "calendar_signature": "",
    }


def reconcile(
    state: dict[str, Any],
    *,
    now: float,
    task_states: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Materialise upcoming sessions and advance every session's
    lifecycle to ``now``. Pure: returns a new state dict.

    ``task_states`` maps task_id -> {answered, total, status,
    completed_at}; a session counts as done when its set is fully
    answered.
    """
    state = deepcopy(state)
    plans = state.get("plans") or []
    sessions = state.get("sessions") or []
    task_states = task_states or {}
    by_id = {s["id"]: s for s in sessions}

    # Materialise the next MATERIALIZE_DAYS for active plans. Sessions
    # never backfill before the plan existed.
    for plan in plans:
        if not plan.get("active", True):
            continue
        zone = _zone(plan.get("timezone"))
        today = datetime.fromtimestamp(now, zone).date()
        created = plan.get("created_at")
        created_day = (
            datetime.fromtimestamp(float(created), zone).date()
            if created else today
        )
        weekdays = set(plan.get("weekdays") or [])
        for offset in range(MATERIALIZE_DAYS + 1):
            day = today + timedelta(days=offset)
            if day.weekday() not in weekdays or day < created_day:
                continue
            sid = f"{plan['id']}-{day.isoformat()}"
            if sid not in by_id:
                session = _new_session(plan, day)
                sessions.append(session)
                by_id[sid] = session

    plan_by_id = {p["id"]: p for p in plans}
    for session in sessions:
        plan = plan_by_id.get(session.get("plan_id"))
        # Plan edits (count, level, goal) flow into sessions whose set
        # has not been prepared yet.
        if (
            plan
            and session.get("status") in {"upcoming", "ready", "shifted"}
            and not session.get("task_id")
        ):
            session["theme"] = plan.get("theme", session.get("theme", ""))
            session["count"] = plan.get("count")
            session["level"] = plan.get("level")
            session["goal_text"] = plan.get("goal_text", "")
        zone = _zone(session.get("timezone") or (plan or {}).get("timezone"))
        today = datetime.fromtimestamp(now, zone).date()
        original = _parse_date(session.get("original_date")) or _parse_date(
            session.get("scheduled_date")
        )
        effective = _parse_date(session.get("scheduled_date")) or original
        if original is None or effective is None:
            continue
        status = session.get("status", "upcoming")

        # Completion from the bound task's stats.
        task_id = session.get("task_id")
        tstate = task_states.get(task_id) if task_id else None
        if tstate is not None:
            session["task_status"] = tstate.get("status")
        completed_at = session.get("completed_at")
        if (
            tstate
            and int(tstate.get("total") or 0) > 0
            and int(tstate.get("answered") or 0) >= int(tstate.get("total") or 0)
        ):
            completed_at = completed_at or tstate.get("completed_at") or now
            session["completed_at"] = completed_at

        if completed_at and status not in _TERMINAL:
            done_day = datetime.fromtimestamp(float(completed_at), zone).date()
            last_chance = original + timedelta(days=1)
            if done_day <= last_chance:
                if status not in _DONE:
                    status = "done_early" if done_day < original else "done"
                obligation = original if status == "done_early" else effective
                # Finished sessions expire the day after their day:
                # doing it early (or on the day) keeps it open for a
                # redo through that day, then it is done for good.
                if today > obligation:
                    status = "expired_done"
                    session["expires_at"] = _midnight(
                        obligation + timedelta(days=1), zone
                    )
                else:
                    session["expires_at"] = _midnight(
                        obligation + timedelta(days=1), zone
                    )
                session["status"] = status
                continue
            # Finished after it already expired: stays expired below.

        if status in _DONE:
            # Was marked done but completion evidence vanished (task
            # deleted): keep the recorded completion, just expire it
            # on schedule.
            obligation = original if status == "done_early" else effective
            if today > obligation:
                session["status"] = "expired_done"
            continue
        if status in _TERMINAL:
            continue

        overdue = (today - effective).days
        if overdue > 0:
            misses = min(2, int(session.get("misses") or 0) + overdue)
            session["misses"] = misses
            if misses >= 2:
                # Two misses without doing it: expired on the third
                # day. This is the only way an undone session dies.
                session["status"] = "expired"
                session["expires_at"] = _midnight(
                    original + timedelta(days=2), zone
                )
                continue
            # First miss: shifted to the next day, still owed.
            effective = effective + timedelta(days=1)
            session["scheduled_date"] = effective.isoformat()
            session["scheduled_at"] = _at(
                effective, session.get("time", "19:00"), zone
            )
            session["status"] = "shifted"
            session["expires_at"] = _midnight(
                original + timedelta(days=2), zone
            )
            continue

        if int(session.get("misses") or 0) > 0:
            session["status"] = "shifted"
        elif today == effective:
            session["status"] = "ready"
        else:
            session["status"] = "upcoming"
        session["expires_at"] = _midnight(original + timedelta(days=2), zone)

    # Keep history bounded: drop the oldest terminal sessions past a
    # generous cap (adherence only reads recent history anyway).
    if len(sessions) > 1000:
        terminal = [s for s in sessions if s.get("status") in _TERMINAL]
        terminal.sort(key=lambda s: s.get("scheduled_at") or 0)
        drop = {s["id"] for s in terminal[: len(sessions) - 1000]}
        sessions = [s for s in sessions if s["id"] not in drop]

    sessions.sort(key=lambda s: (s.get("scheduled_at") or 0, s["id"]))
    state["plans"] = plans
    state["sessions"] = sessions
    return state


def sessions_to_prepare(
    state: dict[str, Any], *, now: float, window_s: float = PREPARE_WINDOW_S
) -> list[dict[str, Any]]:
    """Sessions whose set should exist already: due within the
    preparation window (or already due/shifted) and not finished."""
    out = []
    plan_by_id = {p["id"]: p for p in state.get("plans") or []}
    for session in state.get("sessions") or []:
        if session.get("status") not in {"upcoming", "ready", "shifted"}:
            continue
        plan = plan_by_id.get(session.get("plan_id"))
        if not plan or not plan.get("active", True):
            continue
        if session.get("task_id") and session.get("task_status") not in (
            None, "failed",
        ):
            continue
        scheduled_at = float(session.get("scheduled_at") or 0)
        if scheduled_at - now <= window_s:
            out.append(session)
    return out


# ── Weekly coverage across ALL themes ────────────────────────────────


def _theme_key(theme: Any) -> str:
    return str(theme or "").strip().lower()


def weekly_coverage(
    state: dict[str, Any], *, now: float, timezone: str = "Asia/Jakarta"
) -> dict[str, Any]:
    """At least one session per theme within the week, all themes
    together. A suggestion only: free weekdays stay free, but a theme
    with no session this week is named so it can be added."""
    zone = _zone(timezone)
    today = datetime.fromtimestamp(now, zone).date()
    monday = today - timedelta(days=today.weekday())
    sunday = monday + timedelta(days=6)

    themes: dict[str, str] = {}
    for plan in state.get("plans") or []:
        if plan.get("active", True):
            themes.setdefault(_theme_key(plan.get("theme")), plan.get("theme", ""))

    covered: set[str] = set()
    for session in state.get("sessions") or []:
        key = _theme_key(session.get("theme"))
        if key not in themes or session.get("status") == "expired":
            continue
        original = _parse_date(session.get("original_date"))
        if original and monday <= original <= sunday:
            covered.add(key)
            continue
        completed_at = session.get("completed_at")
        if completed_at:
            done_day = datetime.fromtimestamp(float(completed_at), zone).date()
            if monday <= done_day <= sunday:
                covered.add(key)

    missing = [name for key, name in themes.items() if key not in covered]
    if not themes:
        recommendation = (
            "Belum ada tema di study plan. Tambahkan tema pertamamu, "
            "lalu atur harinya bebas; yang disarankan hanya semua tema "
            "kebagian minimal satu sesi dalam seminggu."
        )
    elif missing:
        recommendation = (
            "Tema " + ", ".join(missing) + " belum kebagian sesi minggu "
            "ini. Tambahkan satu sesi untuk tiap tema itu minggu ini "
            "supaya semua tema kebagian minimal seminggu sekali."
        )
    else:
        recommendation = (
            "Semua tema sudah kebagian minimal satu sesi minggu ini."
        )
    return {
        "themes_total": len(themes),
        "themes_covered": len(covered & set(themes)),
        "missing_themes": missing,
        "recommendation": recommendation,
    }


# ── Review grouping (due questions follow the schedule) ─────────────


def review_groups(
    items: list[dict[str, Any]],
    state: dict[str, Any],
    *,
    now: float,
    timezone: str = "Asia/Jakarta",
    disabled_categories: list[str] | None = None,
) -> dict[str, Any]:
    """Group due review questions by theme and split billed-today vs
    waiting: a theme scheduled today is billed today, a theme whose
    plan runs on other days waits for its day, and a theme with no
    plan at all is billed today. Snoozed, excluded, and switched-off
    categories are respected (left out entirely)."""
    zone = _zone(timezone)
    today = datetime.fromtimestamp(now, zone).date()
    disabled = set(disabled_categories or [])

    plans_by_theme: dict[str, list[dict[str, Any]]] = {}
    for plan in state.get("plans") or []:
        if plan.get("active", True):
            plans_by_theme.setdefault(_theme_key(plan.get("theme")), []).append(plan)

    scheduled_today: set[str] = set()
    next_session: dict[str, float] = {}
    for plan in state.get("plans") or []:
        if not plan.get("active", True):
            continue
        if today.weekday() in (plan.get("weekdays") or []):
            scheduled_today.add(_theme_key(plan.get("theme")))
    for session in state.get("sessions") or []:
        if session.get("status") not in {"upcoming", "ready", "shifted"}:
            continue
        key = _theme_key(session.get("theme"))
        effective = _parse_date(session.get("scheduled_date"))
        if effective == today:
            scheduled_today.add(key)
        scheduled_at = session.get("scheduled_at")
        if scheduled_at is not None and float(scheduled_at) >= _midnight(today, zone):
            if key not in next_session or float(scheduled_at) < next_session[key]:
                next_session[key] = float(scheduled_at)

    groups: dict[str, dict[str, Any]] = {}
    for item in items:
        if item.get("excluded"):
            continue
        snoozed_until = item.get("snoozed_until")
        if snoozed_until and float(snoozed_until) > now:
            continue
        if item.get("category") and item["category"] in disabled:
            continue
        theme = str(item.get("theme") or "").strip() or "Umum"
        key = _theme_key(theme)
        group = groups.setdefault(
            key,
            {
                "theme": theme,
                "due_count": 0,
                "scheduled_today": key in scheduled_today,
                "next_session_at": next_session.get(key),
                "_has_plan": key in plans_by_theme,
            },
        )
        group["due_count"] += 1

    due_today = 0
    due_waiting = 0
    out = []
    for group in groups.values():
        billed = group["scheduled_today"] or not group["_has_plan"]
        if billed:
            due_today += group["due_count"]
        else:
            due_waiting += group["due_count"]
        out.append(
            {
                "theme": group["theme"],
                "due_count": group["due_count"],
                "scheduled_today": bool(group["scheduled_today"]),
                "next_session_at": group["next_session_at"],
                "_billed": billed,
            }
        )
    out.sort(key=lambda g: (not g["_billed"], g["theme"].lower()))
    for group in out:
        group.pop("_billed", None)
    return {
        "review_groups": out,
        "due_today_count": due_today,
        "due_waiting_count": due_waiting,
    }


# ── Adherence for the Report ─────────────────────────────────────────


def adherence(
    state: dict[str, Any], *, now: float
) -> list[dict[str, Any]]:
    """Per-theme schedule adherence over sessions that have come due
    (or were finished early): scheduled, completed, shifted, expired."""
    rows: dict[str, dict[str, Any]] = {}
    for session in state.get("sessions") or []:
        zone = _zone(session.get("timezone"))
        today = datetime.fromtimestamp(now, zone).date()
        original = _parse_date(session.get("original_date"))
        if original is None:
            continue
        status = session.get("status", "upcoming")
        if original > today and status not in _DONE and status != "expired_done":
            continue  # not due yet; future sessions do not dilute
        theme = session.get("theme", "") or "Umum"
        row = rows.setdefault(
            _theme_key(theme),
            {
                "theme": theme,
                "scheduled": 0,
                "completed": 0,
                "shifted": 0,
                "expired": 0,
                "misses": 0,
            },
        )
        row["scheduled"] += 1
        row["misses"] += int(session.get("misses") or 0)
        if int(session.get("misses") or 0) > 0 and status != "expired":
            row["shifted"] += 1
        if status in _DONE or status == "expired_done":
            row["completed"] += 1
        elif status == "expired":
            row["expired"] += 1
    out = []
    for row in rows.values():
        decided = row["completed"] + row["expired"]
        row["completion_rate"] = (
            round(100 * row["completed"] / decided) if decided else None
        )
        out.append(row)
    out.sort(key=lambda r: r["theme"].lower())
    return out


# ── Reminder stages ──────────────────────────────────────────────────


def reminder_stages_due(
    session: dict[str, Any], plan: dict[str, Any], *, now: float
) -> list[str]:
    """Email reminder stages due for a session: ``before`` (30 minutes
    ahead) and ``at`` (the scheduled time). Email is opt-in: with
    ``reminders.email`` off this always returns nothing. Each stage
    fires once per session (tracked in ``reminders_sent``)."""
    reminders = plan.get("reminders") or {}
    if not reminders.get("email", False):
        return []
    if session.get("status") not in {"upcoming", "ready", "shifted"}:
        return []
    sent = set(session.get("reminders_sent") or [])
    scheduled_at = float(session.get("scheduled_at") or 0)
    zone = _zone(session.get("timezone") or plan.get("timezone"))
    effective = _parse_date(session.get("scheduled_date"))
    day_end = (
        _midnight(effective + timedelta(days=1), zone) if effective else scheduled_at
    )
    due: list[str] = []
    if now >= scheduled_at and now < day_end:
        if "at" not in sent:
            due.append("at")
    elif scheduled_at - 1800 <= now < scheduled_at:
        if "before" not in sent:
            due.append("before")
    return due


# ── Plan mutations on a state dict ───────────────────────────────────


def add_plan(
    state: dict[str, Any], payload: dict[str, Any], *, source: str,
    now: float, strict_agent: bool = False,
) -> dict[str, Any]:
    if len(state.get("plans") or []) >= MAX_PLANS:
        raise ValueError("study plan sudah terlalu banyak")
    plan = validate_plan(
        payload, source=source, now=now, strict_agent=strict_agent
    )
    state.setdefault("plans", []).append(plan)
    return plan


def update_plan(
    state: dict[str, Any], plan_id: str, payload: dict[str, Any], *,
    source: str, now: float,
) -> dict[str, Any]:
    plans = state.get("plans") or []
    existing = next((p for p in plans if p["id"] == plan_id), None)
    if existing is None:
        raise LookupError("Study plan not found")
    # Editing a plan does not change who created it.
    plan = validate_plan(
        payload, source=existing.get("source") or source,
        existing=existing, now=now,
    )
    # A schedule change invalidates not-yet-due sessions so they are
    # rematerialised from the new weekdays/time; owed (shifted),
    # finished, and history sessions stay untouched.
    schedule_changed = any(
        existing.get(k) != plan.get(k)
        for k in ("weekdays", "time", "timezone", "theme", "active")
    )
    if schedule_changed:
        zone = _zone(existing.get("timezone"))
        today = datetime.fromtimestamp(now, zone).date()
        kept = []
        for session in state.get("sessions") or []:
            effective = _parse_date(session.get("scheduled_date"))
            if (
                session.get("plan_id") == plan_id
                and session.get("status") in {"upcoming", "ready"}
                and int(session.get("misses") or 0) == 0
                and effective is not None
                and effective >= today
            ):
                continue
            kept.append(session)
        state["sessions"] = kept
    plans[plans.index(existing)] = plan
    state["plans"] = plans
    return plan


def delete_plan(state: dict[str, Any], plan_id: str) -> None:
    plans = state.get("plans") or []
    if not any(p["id"] == plan_id for p in plans):
        raise LookupError("Study plan not found")
    state["plans"] = [p for p in plans if p["id"] != plan_id]
    # Open sessions go with the plan; finished/expired history stays
    # for the Report's adherence read (excluded from the session list
    # because its plan is gone).
    state["sessions"] = [
        s for s in state.get("sessions") or []
        if s.get("plan_id") != plan_id or s.get("status") in _TERMINAL
    ]


# ── Agent entry points ───────────────────────────────────────────────


def save_study_plan_for_agent(
    user_id: str, payload: dict[str, Any], *, now: float | None = None
) -> dict[str, Any]:
    """Create a plan from the chat agent with strict validation: any
    missing decision raises ValueError telling the agent to ask with
    an ask_user card first."""
    now = time.time() if now is None else now
    state = read_state(user_id)
    plan = add_plan(state, payload, source="agent", now=now, strict_agent=True)
    state = reconcile(state, now=now)
    write_state(user_id, state)
    return {
        "plan": public_plan(plan),
        "weekly": weekly_coverage(
            state, now=now, timezone=plan.get("timezone", "Asia/Jakarta")
        ),
    }


def list_study_plans_for_agent(
    user_id: str, *, now: float | None = None
) -> dict[str, Any]:
    now = time.time() if now is None else now
    state = reconcile(read_state(user_id), now=now)
    write_state(user_id, state)
    timezone = (
        state["plans"][0].get("timezone", "Asia/Jakarta")
        if state.get("plans") else "Asia/Jakarta"
    )
    return {
        "plans": [public_plan(p) for p in state.get("plans") or []],
        "weekly": weekly_coverage(state, now=now, timezone=timezone),
    }
