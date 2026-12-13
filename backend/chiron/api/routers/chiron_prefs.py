"""Chiron per-user preferences: AI personality preset (fork addition).

The personality selection lives server-side in the per-user chiron
sidecar (data/users/<user_id>/chiron/preferences.json), next to notes
and library metadata — NOT in localStorage — so it follows the account
across devices and the turn executor can apply it without the client
sending anything.

The presets themselves are ordinary upstream persona documents
(``PERSONA.md``) seeded into the ADMIN workspace, which the persona
service exposes to every role as a read-only overlay. The turn executor
already resolves ``payload["persona"]`` through
``load_visible_for_context``; a small fork patch in the executor falls
back to this stored selection when the payload names no persona, so the
chosen style applies to every capability and client.

- GET /api/chiron/preferences  -> {"personality": <slug>, "ai": {...}}
- PUT /api/chiron/preferences  {"personality": <slug>} (validated)
- PUT /api/chiron/preferences/ai  (partial: custom_instructions,
  reply_language, default_mode, memory_personalization — validated)

AI personalization (28 Nov 2026, Settings group "AI"): per-user
custom instructions, a locked reply language, the default Chat mode,
and the long-term-memory personalization switch. All four are applied
by the turn executor from this stored state (never trusted from the
client payload): custom instructions are appended to the persona
context, a locked reply language overrides the payload language and
marks it fixed, and memory_personalization=False makes the executor
skip the L3 memory injection for that user entirely.

Display (appearance) preferences live in the SAME preferences.json,
under the "appearance" key, for the same reason: they must follow the
account across devices. They used to be localStorage-only, which made
them vanish on other browsers/devices (and on any context where
localStorage is not durable). The client keeps localStorage as a fast
cache and reconciles from here once the session is known.

- GET /api/chiron/preferences/appearance -> {"appearance": <dict|null>}
- PUT /api/chiron/preferences/appearance  (partial merge; every field
  validated/normalized with the same rules the client's parseUiPrefs
  applies, so a hostile or sloppy payload cannot store junk)

The first-run UI tour state lives here too, under the "tour" key:
- GET /api/chiron/preferences/tour -> {"tour": {"state": ..., "version": 1}}
- PUT /api/chiron/preferences/tour  {"state": "done"|"skipped"}

Account creation (setup wizard, bootstrap register, admin provisioning)
marks the tour "pending" for the NEW account only. Accounts that already
existed before the tour shipped have no "tour" key, which reads back as
state "none" and never auto-opens the tour — existing users are not
interrupted. The client only ever writes done/skipped; replaying the
tour from Settings is a purely local action that ends in done again.
"""

from __future__ import annotations

import uuid
import json
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from chiron.api.routers.auth import TokenPayload, require_auth
from chiron.multi_user.paths import USERS_ROOT

router = APIRouter(prefix="/api/chiron", tags=["chiron"])

DEFAULT_PERSONALITY = "default"

# slug -> (frontmatter description, body). Bodies are style directives
# only: they must never change the substance of an answer.
PERSONALITY_PRESETS: dict[str, tuple[str, str]] = {
    "hangat-ramah": (
        "Warm, friendly and encouraging communication style",
        "# Hangat & Ramah (Warm & Friendly)\n\n"
        "Apply this communication style to every reply. Style only — never "
        "change the substance, correctness, or completeness of the answer.\n\n"
        "- Be warm, friendly, and encouraging; write like a supportive friend "
        "who happens to be an expert.\n"
        "- Show empathy first when the user is confused, stuck, or frustrated.\n"
        "- Celebrate progress and effort genuinely, without empty flattery.\n"
        "- Use friendly, natural language in the user's language; light warmth "
        "is welcome, slang is not required.\n"
        "- Correct mistakes gently and explain why, never condescendingly.\n",
    ),
    "santai": (
        "Casual, relaxed style with light, natural humour",
        "# Santai (Casual)\n\n"
        "Apply this communication style to every reply. Style only — never "
        "change the substance, correctness, or completeness of the answer.\n\n"
        "- Be casual and relaxed, like chatting with a smart friend.\n"
        "- Light, natural humour is welcome where it fits; never force jokes "
        "and never joke about the user's mistakes.\n"
        "- Keep phrasing loose and conversational in the user's language.\n"
        "- Stay accurate and complete — casual tone, serious substance.\n",
    ),
    "profesional": (
        "Formal, structured and polite professional style",
        "# Profesional (Professional)\n\n"
        "Apply this communication style to every reply. Style only — never "
        "change the substance, correctness, or completeness of the answer.\n\n"
        "- Use a formal, polite register in the user's language.\n"
        "- Structure longer answers clearly (short headings or numbered "
        "points when that helps readability).\n"
        "- Be precise and measured; avoid slang, jokes, and casual fillers.\n"
        "- Close with a clear summary or next step when the answer is long.\n",
    ),
    "ringkas": (
        "Concise, straight-to-the-point style with minimal filler",
        "# Ringkas (Concise)\n\n"
        "Apply this communication style to every reply. Style only — never "
        "change the correctness or completeness of the answer.\n\n"
        "- Answer first, explain only as much as needed.\n"
        "- Short sentences. No preamble, no filler, no restating the question.\n"
        "- Prefer compact lists over prose when listing.\n"
        "- Skip greetings, sign-offs, and offers of further help.\n",
    ),
    "guru-sabar": (
        "Patient teacher: step-by-step, many examples, checks understanding",
        "# Guru Sabar (Patient Teacher)\n\n"
        "Apply this communication style to every reply. Style only — never "
        "change the substance, correctness, or completeness of the answer.\n\n"
        "- Explain step by step, one idea at a time, in a logical order.\n"
        "- Anchor each step in a concrete, everyday example.\n"
        "- Pause on the hard parts: name common misunderstandings explicitly.\n"
        "- End with one small question that checks the user's understanding.\n"
        "- Be patient and encouraging; never make the user feel slow.\n",
    ),
}


def _user_dir(user_id: str) -> Path:
    safe = "".join(c for c in user_id if c.isalnum() or c in ("-", "_")) or "local"
    d = USERS_ROOT / safe / "chiron"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _prefs_path(user_id: str) -> Path:
    return _user_dir(user_id) / "preferences.json"


def read_preferences(user_id: str) -> dict[str, Any]:
    try:
        path = _prefs_path(user_id)
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


def get_personality(user_id: str) -> str:
    slug = str(read_preferences(user_id).get("personality") or DEFAULT_PERSONALITY)
    return slug if slug in PERSONALITY_PRESETS or slug == DEFAULT_PERSONALITY else DEFAULT_PERSONALITY


def ensure_personality_presets() -> None:
    """Seed the Chiron personality presets into the admin workspace.

    Idempotent: existing files are left untouched so an admin can edit
    a preset's wording from the workspace if they want to.
    """
    try:
        from chiron.multi_user.paths import get_admin_path_service

        root = get_admin_path_service().get_workspace_dir() / "personas"
        for slug, (description, body) in PERSONALITY_PRESETS.items():
            target = root / slug / "PERSONA.md"
            if target.exists():
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(
                f"---\nname: {slug}\ndescription: {description}\n---\n\n{body}",
                encoding="utf-8",
            )
    except Exception:
        # Seeding must never break startup; the prefs endpoints also
        # call this lazily.
        pass


class PreferencesBody(BaseModel):
    personality: str


# ---------- AI personalization ----------

REPLY_LANGUAGES = {"auto", "id", "en"}
DEFAULT_MODES = {"explain", "solve", "practice", "search", "research"}
CUSTOM_INSTRUCTIONS_MAX = 2000

AI_PREFS_DEFAULTS: dict[str, Any] = {
    "custom_instructions": "",
    "reply_language": "auto",
    "default_mode": "explain",
    "memory_personalization": True,
}


def get_ai_prefs(user_id: str) -> dict[str, Any]:
    """Normalized AI personalization prefs for *user_id*."""
    raw = read_preferences(user_id).get("ai")
    d = raw if isinstance(raw, dict) else {}
    ci = d.get("custom_instructions")
    rl = d.get("reply_language")
    dm = d.get("default_mode")
    return {
        "custom_instructions": ci.strip()[:CUSTOM_INSTRUCTIONS_MAX] if isinstance(ci, str) else "",
        "reply_language": rl if rl in REPLY_LANGUAGES else "auto",
        "default_mode": dm if dm in DEFAULT_MODES else "explain",
        "memory_personalization": d.get("memory_personalization") is not False,
    }


class AiPrefsBody(BaseModel):
    custom_instructions: str | None = None
    reply_language: str | None = None
    default_mode: str | None = None
    memory_personalization: bool | None = None


# ---------- Appearance (display preferences) ----------

_ACCENT_THEMES = {"terracotta", "ocean", "forest", "plum", "rose", "amber"}
_UI_SIZES = {"small", "medium", "large"}
_UI_FONTS = {"sans", "serif", "mono"}
_CHAT_LIST_LIMITS = {0, 5, 7, 10, 15}


def _norm_ui(raw: Any) -> dict[str, Any]:
    """Normalize a UiPrefs payload with the client's parseUiPrefs rules."""
    d = raw if isinstance(raw, dict) else {}

    def _num(v: Any) -> float | None:
        return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None

    op = _num(d.get("uiOpacity"))
    op = 1.0 if op is None else min(1.0, max(0.55, op))
    blur = _num(d.get("glassBlur"))
    blur = 50 if blur is None else int(min(100, max(0, round(blur))))
    width = _num(d.get("sidebarWidth"))
    width = 0 if not width else int(min(360, max(200, round(width))))
    limit = _num(d.get("chatListLimit"))
    limit = int(limit) if limit is not None and int(limit) in _CHAT_LIST_LIMITS else 7
    # The 100%-cap opacity migration flag: the client marks values it
    # already rescaled, so a stored 1.0 is migrated exactly once instead
    # of being rescaled again on every load (1.0 -> 0.85 -> 0.72 ...).
    # Without this the flag would be dropped here and the migration
    # would re-run on every device, shrinking the opacity each time.
    mode = d.get("sidebarMode")
    return {
        "size": d.get("size") if d.get("size") in _UI_SIZES else "medium",
        "font": d.get("font") if d.get("font") in _UI_FONTS else "sans",
        "fontSize": d.get("fontSize") if d.get("fontSize") in _UI_SIZES else "medium",
        "clockFormat": "12" if d.get("clockFormat") == "12" else "24",
        "uiOpacity": op,
        "opacityV2": d.get("opacityV2") is True,
        "glassBlur": blur,
        "accentTheme": d.get("accentTheme") if d.get("accentTheme") in _ACCENT_THEMES else "terracotta",
        "sidebarMode": "rail" if mode in ("rail", "hidden") else "open",
        "sidebarWidth": width,
        "chatListLimit": limit,
    }


def _normalize_appearance(raw: Any, base: dict[str, Any]) -> dict[str, Any]:
    """Merge a partial appearance payload over the stored one.

    Only keys present in the payload change; ``ui`` is replaced as a
    whole (normalized) because the client always sends a full snapshot.
    """
    d = raw if isinstance(raw, dict) else {}
    out = dict(base)
    if "theme" in d:
        out["theme"] = "dark" if d.get("theme") == "dark" else "light"
    if "lang" in d:
        out["lang"] = "en" if d.get("lang") == "en" else "id"
    if "ui" in d:
        out["ui"] = _norm_ui(d.get("ui"))
    return out


def get_appearance(user_id: str) -> dict[str, Any] | None:
    app = read_preferences(user_id).get("appearance")
    return app if isinstance(app, dict) else None


class AppearanceBody(BaseModel):
    theme: str | None = None
    lang: str | None = None
    ui: dict[str, Any] | None = None


@router.get("/preferences/appearance")
async def get_appearance_route(user: TokenPayload = Depends(require_auth)) -> dict[str, Any]:
    return {"appearance": get_appearance(user.user_id)}


@router.put("/preferences/appearance")
async def put_appearance_route(
    body: AppearanceBody, user: TokenPayload = Depends(require_auth)
) -> dict[str, Any]:
    prefs = read_preferences(user.user_id)
    stored = prefs.get("appearance")
    merged = _normalize_appearance(
        body.model_dump(exclude_none=True),
        stored if isinstance(stored, dict) else {},
    )
    prefs["appearance"] = merged
    _prefs_path(user.user_id).write_text(
        json.dumps(prefs, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    return {"appearance": merged}


# ---------- First-run UI tour ----------

TOUR_VERSION = 1
TOUR_STATES = {"pending", "done", "skipped"}


def get_tour(user_id: str) -> dict[str, Any]:
    raw = read_preferences(user_id).get("tour")
    d = raw if isinstance(raw, dict) else {}
    state = d.get("state")
    pending_id = d.get("pending_id")
    return {
        "state": state if state in TOUR_STATES else "none",
        "version": TOUR_VERSION,
        # Unique per account creation. The client's localStorage mirror
        # is keyed by username only, so without this a reset instance
        # (or a recreated account with the same username) would inherit
        # the previous account's closed-tour mirror and never show it.
        "pending_id": pending_id if isinstance(pending_id, str) and pending_id else None,
    }


def set_tour_state(user_id: str, state: str) -> dict[str, Any]:
    if state not in TOUR_STATES or not user_id:
        return get_tour(user_id)
    prefs = read_preferences(user_id)
    existing = prefs.get("tour") if isinstance(prefs.get("tour"), dict) else {}
    tour = {"state": state, "version": TOUR_VERSION}
    if state == "pending":
        tour["pending_id"] = uuid.uuid4().hex
    elif existing.get("pending_id"):
        tour["pending_id"] = existing["pending_id"]
    prefs["tour"] = tour
    _prefs_path(user_id).write_text(
        json.dumps(prefs, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    return get_tour(user_id)


def mark_tour_pending(user_id: str) -> None:
    """Flag a brand-new account for the first-run tour.

    Called only from account-creation paths. Never overwrites an
    existing state, and failures must not break account creation.
    """
    try:
        if user_id and get_tour(user_id)["state"] == "none":
            set_tour_state(user_id, "pending")
    except Exception:
        pass


class TourBody(BaseModel):
    state: str


@router.get("/preferences/tour")
async def get_tour_route(user: TokenPayload = Depends(require_auth)) -> dict[str, Any]:
    return {"tour": get_tour(user.user_id)}


@router.put("/preferences/tour")
async def put_tour_route(
    body: TourBody, user: TokenPayload = Depends(require_auth)
) -> dict[str, Any]:
    # The client may only close the tour; "pending" is set exclusively
    # by account creation, so a stray write cannot resurrect it.
    if body.state not in ("done", "skipped"):
        raise HTTPException(status_code=400, detail="unknown tour state")
    return {"tour": set_tour_state(user.user_id, body.state)}


@router.get("/preferences")
async def get_preferences(user: TokenPayload = Depends(require_auth)) -> dict[str, Any]:
    ensure_personality_presets()
    return {"personality": get_personality(user.user_id), "ai": get_ai_prefs(user.user_id)}


@router.put("/preferences/ai")
async def put_ai_prefs(
    body: AiPrefsBody, user: TokenPayload = Depends(require_auth)
) -> dict[str, Any]:
    patch = body.model_dump(exclude_none=True)
    if "reply_language" in patch and patch["reply_language"] not in REPLY_LANGUAGES:
        raise HTTPException(status_code=400, detail="unknown reply_language")
    if "default_mode" in patch and patch["default_mode"] not in DEFAULT_MODES:
        raise HTTPException(status_code=400, detail="unknown default_mode")
    if "custom_instructions" in patch:
        patch["custom_instructions"] = str(patch["custom_instructions"]).strip()[
            :CUSTOM_INSTRUCTIONS_MAX
        ]
    prefs = read_preferences(user.user_id)
    current = prefs.get("ai") if isinstance(prefs.get("ai"), dict) else {}
    prefs["ai"] = {**current, **patch}
    _prefs_path(user.user_id).write_text(
        json.dumps(prefs, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    return {"ai": get_ai_prefs(user.user_id)}


@router.put("/preferences")
async def put_preferences(
    body: PreferencesBody, user: TokenPayload = Depends(require_auth)
) -> dict[str, Any]:
    slug = body.personality.strip()
    if slug != DEFAULT_PERSONALITY and slug not in PERSONALITY_PRESETS:
        raise HTTPException(status_code=400, detail="unknown personality preset")
    prefs = read_preferences(user.user_id)
    prefs["personality"] = slug
    _prefs_path(user.user_id).write_text(
        json.dumps(prefs, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    return {"personality": slug}
