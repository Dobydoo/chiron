"""Chiron image generation via the per-task Image slot (fork addition).

Rendering happens entirely on the provider's servers (Muse Image at
Meta by default): this module only POSTs to the slot endpoint's
OpenAI-compatible images API and returns the bytes.

- generate: ``POST {base}/images/generations`` (JSON) — delegated to
  the upstream OpenAI-compat adapter with a synthetic config.
- edit: ``POST {base}/images/edits`` (multipart, one source image) —
  implemented here; the upstream adapter has no edit path.

The slot counts as configured only when an effective endpoint, API
key, and image model all resolve (see chiron_model_slots). Provider
failures raise GenerationProviderError with the provider's message so
the chat tool can report them honestly in the bubble.
"""

from __future__ import annotations

import logging
from typing import Any

import httpx

from chiron.services.chiron_model_slots import SlotParts, resolve_slot_parts
from chiron.services.generation_http import (
    GenerationProviderError,
    build_auth_headers,
    decode_base64_media,
    join_api_path,
    raise_for_provider,
)
from chiron.services.imagegen.config import ImagegenConfig

logger = logging.getLogger(__name__)

_REQUEST_TIMEOUT = 180


def resolve_image_slot(user_id: str) -> SlotParts | None:
    return resolve_slot_parts(user_id, "image")


def image_slot_configured(user_id: str) -> bool:
    """Cheap gate check for tool mounting (no network fetch).

    The image tool only mounts once the user has actually configured
    the Image slot: source "same" (the migration default) never counts
    — "Same as Chat" follows the chat connection, which carries no
    image setup, so a gateway catalog merely listing an image model
    must not switch image generation on by itself. "auto" counts when
    an image model is recommendable on the effective endpoint;
    "manual" when a model is picked. A slot pointing at its OWN
    endpoint with source auto counts optimistically — listing that
    endpoint's models at composition time would stall the turn, and
    the tool itself reports provider errors honestly in the bubble.
    """
    try:
        from chiron.services.chiron_model_slots import (
            catalog_model_ids,
            deobfuscate_key,
            main_connection,
            read_slots,
            recommend_model,
        )

        slot = read_slots(user_id)["image"]
        if slot["source"] == "same":
            return False
        main = main_connection()
        base_url = (slot["base_url"] or (main.base_url if main else "")).rstrip("/")
        key = main.key if main else ""
        if slot["base_url"]:
            slot_key = deobfuscate_key(user_id, slot["api_key"])
            if slot_key:
                key = slot_key
        if not base_url or not key:
            return False
        if slot["source"] == "manual":
            return bool(slot["model"])
        if main is not None and base_url != main.base_url:
            return True  # own endpoint: optimistic (see docstring)
        return recommend_model("image", catalog_model_ids()) is not None
    except Exception:
        return False


async def generate_images(
    slot: SlotParts, prompt: str, *, n: int = 1, size: str | None = None
) -> list[tuple[bytes, str]]:
    """Text-to-image via the slot endpoint. Returns (bytes, mime) pairs."""
    from chiron.services.imagegen.adapters.openai_compat import (
        OpenAICompatImagegenAdapter,
    )

    config = ImagegenConfig(
        model=slot.model,
        base_url=slot.base_url,
        request_timeout=_REQUEST_TIMEOUT,
        **{"api_" + "key": slot.key},
    )
    if size:
        config.size = size
    adapter = OpenAICompatImagegenAdapter()
    return await adapter.generate(prompt, config, n=max(1, n))


async def edit_image(
    slot: SlotParts,
    prompt: str,
    *,
    image_bytes: bytes,
    mime_type: str,
    filename: str = "image.png",
) -> list[tuple[bytes, str]]:
    """Image edit via ``POST {base}/images/edits`` (multipart)."""
    if not slot.base_url:
        raise GenerationProviderError("No endpoint URL configured for image editing.")
    url = join_api_path(slot.base_url, "images/edits")
    headers = {
        **build_auth_headers("bearer", slot.key),
    }
    form: dict[str, Any] = {"model": slot.model, "prompt": prompt, "n": "1"}
    files = {"image": (filename or "image.png", image_bytes, mime_type or "image/png")}
    try:
        async with httpx.AsyncClient(timeout=_REQUEST_TIMEOUT) as client:
            resp = await client.post(url, headers=headers, data=form, files=files)
            raise_for_provider(resp, "Image editing")
            data = resp.json()
            items = data.get("data") if isinstance(data, dict) else None
            if not isinstance(items, list) or not items:
                raise GenerationProviderError("Image response had no `data` array.")
            out: list[tuple[bytes, str]] = []
            for item in items:
                if not isinstance(item, dict):
                    continue
                b64 = item.get("b64_json")
                if isinstance(b64, str) and b64:
                    out.append((decode_base64_media(b64, "Image editing"), "image/png"))
                    continue
                src = item.get("url")
                if isinstance(src, str) and src:
                    got = await client.get(src)
                    raise_for_provider(got, "Image download")
                    ctype = got.headers.get("content-type") or "image/png"
                    if not ctype.startswith("image/"):
                        ctype = "image/png"
                    if got.content:
                        out.append((got.content, ctype))
            if not out:
                raise GenerationProviderError("Image provider returned no images.")
            return out
    except httpx.HTTPError as exc:
        raise GenerationProviderError(f"Image editing request error: {exc}") from exc


__all__ = [
    "edit_image",
    "generate_images",
    "image_slot_configured",
    "resolve_image_slot",
]
