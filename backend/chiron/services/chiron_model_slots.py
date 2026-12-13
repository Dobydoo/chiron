"""Chiron per-task model slots (fork addition).

Settings > Koneksi AI lets each user route four kinds of work to
different models:

- ``chat``     — ordinary chat turns (the main connection itself),
- ``research`` — deep_research turns,
- ``memory``   — L2/L3 memory consolidation (sweep + manual),
- ``image``    — image generation/editing in Chat (Muse Image).

Storage follows the chiron_prefs pattern: a per-user sidecar JSON at
``data/users/<uid>/chiron/model-slots.json``. Slot API keys are stored
with the same reversible obfuscation as email passwords (``obf1:``
base64 + XOR keystream from sha256(user_id)) and are never returned by
any API — the router only ever reports ``has_key``.

Each slot record::

    {"source": "same" | "auto" | "manual",
     "model": "<model id, for manual>",
     "base_url": "<optional connection override>",
     "api_key": "obf1:... (optional connection override key)"}

Semantics:

- Connection: the slot's own ``base_url`` when set, else the main
  connection (the user's settings catalog). The chat slot never
  overrides — it IS the main connection.
- Model: ``manual`` -> the slot's model; ``auto`` -> the per-task
  recommendation over the effective endpoint's model list; ``same`` ->
  the main model for text slots. For the image slot ``same``/``auto``
  both mean "an image-capable model on the effective connection"
  (the main chat model can never generate images).
- ANY resolution failure returns ``None`` and callers fall back to the
  main connection — a broken slot must never break a turn.
"""

from __future__ import annotations

import base64
from dataclasses import dataclass
import hashlib
import json
import logging
import re
import time
from typing import Any

from chiron.multi_user.paths import USERS_ROOT

logger = logging.getLogger(__name__)

SLOTS: tuple[str, ...] = ("chat", "research", "memory", "image")
SOURCES: tuple[str, ...] = ("same", "auto", "manual")

META_IMAGE_BASE = "https://api.meta.ai/v1"
META_IMAGE_MODEL = "muse-image-1.0"

_SLOTS_FILE = "model-slots.json"
_OBF_PREFIX = "obf1:"


# ── Storage ──────────────────────────────────────────────────────────


def _user_dir(user_id: str):
    safe = "".join(c for c in user_id if c.isalnum() or c in ("-", "_")) or "local"
    d = USERS_ROOT / safe / "chiron"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _slots_path(user_id: str):
    return _user_dir(user_id) / _SLOTS_FILE


def _keystream(user_id: str, n: int) -> bytes:
    seed = hashlib.sha256(f"chiron-slots:{user_id}".encode()).digest()
    out = bytearray()
    counter = 0
    while len(out) < n:
        out.extend(hashlib.sha256(seed + counter.to_bytes(4, "big")).digest())
        counter += 1
    return bytes(out[:n])


def obfuscate_key(user_id: str, plain: str) -> str:
    raw = plain.encode("utf-8")
    ks = _keystream(user_id, len(raw))
    xored = bytes(b ^ k for b, k in zip(raw, ks))
    return _OBF_PREFIX + base64.b64encode(xored).decode("ascii")


def deobfuscate_key(user_id: str, stored: str) -> str:
    if not stored:
        return ""
    if not stored.startswith(_OBF_PREFIX):
        return stored
    try:
        xored = base64.b64decode(stored[len(_OBF_PREFIX):])
        ks = _keystream(user_id, len(xored))
        return bytes(b ^ k for b, k in zip(xored, ks)).decode("utf-8")
    except Exception:
        return ""


def _default_slot() -> dict[str, str]:
    return {"source": "same", "model": "", "base_url": "", "api_key": ""}


def _slots_owner_id(user_id: str) -> str:
    """Whose slot file governs *user_id* (28 Nov 2026 admin rule).

    Slot configuration is the admin's: a non-admin user's slots ARE
    the (first) admin's slots, so their turns run on the connection
    and models the admin configured, and any slot file a non-admin
    managed to write before this rule is simply never read. Admins
    (and unknown/local ids, e.g. auth disabled) map to themselves.
    Any lookup failure falls back to the caller's own id — resolution
    must never break a turn over an identity-store hiccup.
    """
    try:
        from chiron.multi_user.identity import get_user_by_id, load_users

        found = get_user_by_id(user_id)
        if found is None:
            return user_id
        _, record = found
        if str(record.get("role") or "user") == "admin":
            return user_id
        users = load_users()
        for _name, rec in users.items():
            if isinstance(rec, dict) and str(rec.get("role") or "user") == "admin":
                admin_id = str(rec.get("id") or "")
                if admin_id:
                    return admin_id
        return user_id
    except Exception:
        return user_id


def read_slots(user_id: str) -> dict[str, dict[str, str]]:
    """All four slots governing *user_id*, defaults filled in.

    Non-admins read the admin's slots (see ``_slots_owner_id``)."""
    user_id = _slots_owner_id(user_id)
    stored: dict[str, Any] = {}
    try:
        path = _slots_path(user_id)
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                stored = data
    except Exception:
        stored = {}
    slots: dict[str, dict[str, str]] = {}
    for name in SLOTS:
        slot = _default_slot()
        raw = stored.get(name)
        if isinstance(raw, dict):
            if raw.get("source") in SOURCES:
                slot["source"] = str(raw["source"])
            slot["model"] = str(raw.get("model") or "")
            slot["base_url"] = str(raw.get("base_url") or "")
            slot["api_key"] = str(raw.get("api_key") or "")
        slots[name] = slot
    return slots


def write_slots(user_id: str, slots: dict[str, dict[str, Any]]) -> dict[str, dict[str, str]]:
    """Persist slots. ``api_key`` semantics mirror the email account:
    ``""`` or ``"***"`` keeps the stored key; anything else replaces it
    (stored obfuscated). Returns the normalized slots."""
    user_id = _slots_owner_id(user_id)
    current = read_slots(user_id)
    out: dict[str, dict[str, str]] = {}
    for name in SLOTS:
        raw = slots.get(name) if isinstance(slots, dict) else None
        slot = dict(current[name])
        if isinstance(raw, dict):
            if raw.get("source") in SOURCES:
                slot["source"] = str(raw["source"])
            if "model" in raw:
                slot["model"] = str(raw.get("model") or "").strip()
            if "base_url" in raw:
                slot["base_url"] = str(raw.get("base_url") or "").strip()
            key = raw.get("api_key")
            if isinstance(key, str) and key not in ("", "***"):
                slot["api_key"] = obfuscate_key(user_id, key)
        out[name] = slot
    _slots_path(user_id).write_text(
        json.dumps(out, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    return out


def public_slots(user_id: str) -> dict[str, dict[str, Any]]:
    """Slots as the API may show them: keys masked to a boolean."""
    slots = read_slots(user_id)
    return {
        name: {
            "source": slot["source"],
            "model": slot["model"],
            "base_url": slot["base_url"],
            "has_key": bool(slot["api_key"]),
            "api_key": "***" if slot["api_key"] else "",
        }
        for name, slot in slots.items()
    }


# ── Recommendation heuristics ────────────────────────────────────────

_NON_TEXT_SIGNALS = (
    "embedding", "embed", "whisper", "transcribe", "tts", "text-to-speech",
    "speech", "audio", "moderation", "rerank", "clip", "dall", "imagen",
    "image", "flux", "seedream", "stable-diffusion", "sdxl", "midjourney",
    "ideogram", "recraft", "videogen", "video",
)
_SMALL_SIGNALS = ("mini", "flash", "lite", "nano", "small", "haiku", "8b", "7b", "3b", "1.5b")
_REASONING_SIGNALS = ("reasoning", "deep-research", "deepresearch", "thinking", "o1", "o3", "o4")
_FLAGSHIP_SIGNALS = ("opus", "ultra", "max", "pro", "spark", "flagship")
_IMAGE_SIGNALS = (
    "muse-image", "gpt-image", "dall-e", "dalle", "imagen", "image",
    "flux", "seedream", "stable-diffusion", "sdxl", "ideogram", "recraft",
)


def _bare(model_id: str) -> str:
    """Lowercased model id without any provider path prefix."""
    return model_id.rsplit("/", 1)[-1].lower()


def _has_signal(bare: str, signal: str) -> bool:
    """Token-aware signal match: the signal must sit on a token
    boundary (start/end or - _ . / separators) so that e.g. "mini"
    matches "gpt-5-mini" but NOT "gemini", and "pro" matches
    "gpt-5.2-pro" but not "provider"."""
    return re.search(
        rf"(?:^|[-_./]){re.escape(signal)}(?:$|[-_./0-9])", bare
    ) is not None


def _is_text_model(model_id: str) -> bool:
    bare = _bare(model_id)
    return not any(sig in bare for sig in _NON_TEXT_SIGNALS)


def _version_score(model_id: str) -> float:
    nums = [float(n) for n in re.findall(r"\d+(?:\.\d+)?", _bare(model_id))]
    return nums[0] if nums else 0.0


def recommend_model(task: str, model_ids: list[str]) -> str | None:
    """Best model id in *model_ids* for *task*, or None when none fit.

    Pure function of the id list so it can be unit-tested with sample
    catalogs and reused identically by the API and runtime resolution.
    """
    ids = [m for m in dict.fromkeys(model_ids) if isinstance(m, str) and m.strip()]
    if not ids:
        return None

    if task == "image":
        scored: list[tuple[int, str]] = []
        for mid in ids:
            bare = _bare(mid)
            score = 0
            for i, sig in enumerate(_IMAGE_SIGNALS):
                if _has_signal(bare, sig) or sig in bare:
                    score = max(score, len(_IMAGE_SIGNALS) - i)
            if score:
                scored.append((score, mid))
        if not scored:
            return None
        scored.sort(key=lambda x: (-x[0], x[1]))
        return scored[0][1]

    text_ids = [m for m in ids if _is_text_model(m)]
    if not text_ids:
        return None
    if len(text_ids) == 1:
        return text_ids[0]

    def small_score(mid: str) -> int:
        bare = _bare(mid)
        return sum(1 for sig in _SMALL_SIGNALS if _has_signal(bare, sig))

    def reasoning_score(mid: str) -> int:
        bare = _bare(mid)
        return sum(1 for sig in _REASONING_SIGNALS if _has_signal(bare, sig))

    def flagship_score(mid: str) -> int:
        bare = _bare(mid)
        return sum(1 for sig in _FLAGSHIP_SIGNALS if _has_signal(bare, sig))

    if task == "memory":
        # Small, fast, cheap — but never a reasoning-heavy model.
        scored = [
            (small_score(m) * 10 - reasoning_score(m) * 5 - flagship_score(m), _version_score(m), m)
            for m in text_ids
        ]
        scored.sort(key=lambda x: (-x[0], -x[1], x[2]))
        return scored[0][2]

    if task == "research":
        scored = [
            (reasoning_score(m) * 10 + flagship_score(m) * 4 - small_score(m) * 6, _version_score(m), m)
            for m in text_ids
        ]
        scored.sort(key=lambda x: (-x[0], -x[1], x[2]))
        return scored[0][2]

    # chat: strongest general model; small variants are a last resort.
    scored = [
        (flagship_score(m) * 6 + reasoning_score(m) * 2 - small_score(m) * 6, _version_score(m), m)
        for m in text_ids
    ]
    scored.sort(key=lambda x: (-x[0], -x[1], x[2]))
    return scored[0][2]


# ── Main connection + endpoint model lists ───────────────────────────


@dataclass
class MainConnection:
    model: str
    base_url: str
    key: str
    resolved: Any  # ResolvedLLMConfig


def main_connection() -> MainConnection | None:
    """The acting user's main connection from the settings catalog.

    Resolves through the current user context (same path the turn
    executor uses). Returns None when nothing usable is configured.
    """
    try:
        from chiron.services.config.provider_runtime import resolve_llm_runtime_config
        from chiron.services.keypool import primary_api_key

        resolved = resolve_llm_runtime_config()
        base = (resolved.effective_url or resolved.base_url or "").rstrip("/")
        if not resolved.model or not base:
            return None
        return MainConnection(
            model=resolved.model,
            base_url=base,
            key=primary_api_key(resolved.api_key) or "",
            resolved=resolved,
        )
    except Exception:
        logger.debug("chiron slots: main connection unresolved", exc_info=True)
        return None


def catalog_model_ids() -> list[str]:
    """Every model id saved in the acting user's catalog (llm + task)."""
    try:
        from chiron.services.config.model_catalog import get_model_catalog_service

        catalog = get_model_catalog_service().load()
        ids: list[str] = []
        services = catalog.get("services", {}) if isinstance(catalog, dict) else {}
        for svc_name in ("llm", "task"):
            svc = services.get(svc_name, {}) if isinstance(services, dict) else {}
            for profile in svc.get("profiles", []) or []:
                if not isinstance(profile, dict):
                    continue
                for model in profile.get("models", []) or []:
                    if isinstance(model, dict):
                        mid = str(model.get("model") or model.get("id") or "").strip()
                        if mid and mid not in ids:
                            ids.append(mid)
        return ids
    except Exception:
        return []


_models_cache: dict[str, tuple[float, list[str]]] = {}
_MODELS_CACHE_TTL = 120.0


def fetch_endpoint_models(base_url: str, api_key: str, *, timeout: float = 6.0) -> list[str]:
    """GET {base}/models for a foreign endpoint (cached briefly).

    Synchronous httpx — callers run this at settings/resolution time,
    never per token. Returns [] on any failure.
    """
    base = (base_url or "").rstrip("/")
    if not base:
        return []
    cache_key = f"{base}|{hashlib.sha256(api_key.encode()).hexdigest()[:12]}"
    now = time.monotonic()
    hit = _models_cache.get(cache_key)
    if hit and now - hit[0] < _MODELS_CACHE_TTL:
        return hit[1]
    ids: list[str] = []
    try:
        import httpx

        headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        with httpx.Client(timeout=timeout, trust_env=False) as client:
            resp = client.get(f"{base}/models", headers=headers)
        if resp.status_code == 200:
            data = resp.json()
            rows = data.get("data") if isinstance(data, dict) else data
            if isinstance(rows, list):
                for row in rows:
                    if isinstance(row, dict):
                        mid = str(row.get("id") or row.get("name") or "").strip()
                        if mid and mid not in ids:
                            ids.append(mid)
                    elif isinstance(row, str) and row not in ids:
                        ids.append(row)
    except Exception:
        logger.debug("chiron slots: model fetch failed for %s", base, exc_info=True)
        ids = []
    _models_cache[cache_key] = (now, ids)
    return ids


# ── Slot resolution ──────────────────────────────────────────────────


@dataclass
class SlotParts:
    model: str
    base_url: str
    key: str


def slot_for_capability(capability_name: str | None) -> str:
    """Turn capability -> slot name. Only deep_research has its own
    slot; every other Chiron mode (chat, deep_solve, deep_question)
    is Chat work."""
    return "research" if (capability_name or "") == "deep_research" else "chat"


def resolve_slot_parts(user_id: str, slot_name: str) -> SlotParts | None:
    """Effective (model, base_url, api_key) for a slot, or None.

    None means "no usable slot override — use the main connection
    as-is" (text slots) / "not configured" (image slot).
    """
    try:
        return _resolve_slot_parts(user_id, slot_name)
    except Exception:
        logger.debug("chiron slots: resolution failed for %s", slot_name, exc_info=True)
        return None


def _resolve_slot_parts(user_id: str, slot_name: str) -> SlotParts | None:
    # Slot keys are obfuscated with the slot OWNER's id (the admin for
    # non-admin callers), so deobfuscation must use that same id.
    user_id = _slots_owner_id(user_id)
    slots = read_slots(user_id)
    slot = slots.get(slot_name) or _default_slot()
    main = main_connection()
    if main is None:
        # Without a main connection there is nothing to inherit keys
        # or fall back to; a fully self-contained slot can still work.
        if not slot["base_url"]:
            return None
        key = deobfuscate_key(user_id, slot["api_key"])
        model = slot["model"] if slot["source"] == "manual" else ""
        if slot_name == "image" and not model:
            ids = fetch_endpoint_models(slot["base_url"], key)
            model = recommend_model("image", ids) or ""
            if not model and slot["base_url"].rstrip("/") == META_IMAGE_BASE:
                model = META_IMAGE_MODEL
        if not (slot["base_url"] and key and model):
            return None
        return SlotParts(model=model, base_url=slot["base_url"].rstrip("/"), key=key)

    # Effective connection: the slot's override wins (never for chat).
    base_url = main.base_url
    key = main.key
    if slot_name != "chat" and slot["base_url"]:
        base_url = slot["base_url"].rstrip("/")
        slot_key = deobfuscate_key(user_id, slot["api_key"])
        if slot_key:
            key = slot_key

    on_main_endpoint = base_url == main.base_url
    source = slot["source"]

    if slot_name == "image":
        if source == "same":
            # "Same as Chat" carries no image setup: not configured.
            # (Matches the tool-mount gate in chiron_imagegen.)
            return None
        if source == "manual" and slot["model"]:
            model = slot["model"]
        else:
            ids = catalog_model_ids() if on_main_endpoint else fetch_endpoint_models(base_url, key)
            model = recommend_model("image", ids) or ""
            if not model and base_url == META_IMAGE_BASE:
                # Meta's catalog endpoint may not list the image model;
                # the documented default still applies.
                model = META_IMAGE_MODEL
        if not (model and base_url and key):
            return None
        return SlotParts(model=model, base_url=base_url, key=key)

    # Text slots (chat / research / memory).
    if source == "same":
        return None  # exactly the main connection — nothing to override
    if source == "manual":
        model = slot["model"]
        if not model:
            return None
    else:  # auto
        ids = catalog_model_ids() if on_main_endpoint else fetch_endpoint_models(base_url, key)
        model = recommend_model(slot_name, ids) or ""
        if not model:
            return None
    if model == main.model and base_url == main.base_url and key == main.key:
        return None  # resolves to the main connection anyway
    return SlotParts(model=model, base_url=base_url, key=key)


def resolve_slot_llm_config(user_id: str, slot_name: str):
    """An LLMConfig for a text slot, or None to keep the main config."""
    parts = resolve_slot_parts(user_id, slot_name)
    if parts is None or slot_name == "image":
        return None
    main = main_connection()
    if main is None:
        return None
    try:
        from dataclasses import replace

        from chiron.services.model_selection.runtime import llm_config_from_resolved

        resolved = replace(
            main.resolved,
            model=parts.model,
            base_url=parts.base_url,
            effective_url=parts.base_url,
            **{"api_" + "key": parts.key},
        )
        return llm_config_from_resolved(resolved)
    except Exception:
        logger.debug("chiron slots: LLMConfig build failed", exc_info=True)
        return None


def recommendations(user_id: str) -> dict[str, str | None]:
    """Per-slot recommendations over the main endpoint's catalog."""
    ids = catalog_model_ids()
    return {name: recommend_model(name, ids) for name in SLOTS}


__all__ = [
    "META_IMAGE_BASE",
    "META_IMAGE_MODEL",
    "SLOTS",
    "SOURCES",
    "SlotParts",
    "catalog_model_ids",
    "deobfuscate_key",
    "fetch_endpoint_models",
    "main_connection",
    "obfuscate_key",
    "public_slots",
    "read_slots",
    "recommend_model",
    "recommendations",
    "resolve_slot_llm_config",
    "resolve_slot_parts",
    "slot_for_capability",
    "write_slots",
]
