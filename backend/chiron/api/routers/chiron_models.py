"""Chiron per-task model slots API (fork addition).

- GET  /api/chiron/model-slots            -> slots (keys masked) + main
                                             connection summary + per-slot
                                             recommendations over the main
                                             endpoint's saved catalog.
- PUT  /api/chiron/model-slots            -> save all four slots
                                             (api_key "" / "***" keeps the
                                             stored key, like email).
- POST /api/chiron/model-slots/models     -> model ids of a slot's
                                             effective endpoint (for the
                                             combobox + recommendation of
                                             slots with their own endpoint).
- POST /api/chiron/model-slots/recommend  -> recommendation for one task
                                             over a caller-supplied id list
                                             (single heuristic implementation
                                             lives in the service module).

Slot semantics and storage: chiron/services/chiron_model_slots.py.

Admin-only (28 Nov 2026): configuring the AI connection and the
per-task model slots is the installer's/admin's job, never an ordinary
user's — every endpoint here rejects non-admins with 403. Ordinary
users' turns resolve through the admin's slots (see
``chiron_model_slots.read_slots`` owner mapping), i.e. the connection
the admin configured.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from chiron.api.routers.auth import TokenPayload, require_admin
from chiron.services import chiron_model_slots as slots_svc

router = APIRouter(prefix="/api/chiron/model-slots", tags=["chiron"])


class SlotBody(BaseModel):
    source: str = "same"
    model: str = ""
    base_url: str = ""
    api_key: str = ""


class SlotsBody(BaseModel):
    slots: dict[str, SlotBody]


class ModelsBody(BaseModel):
    slot: str
    base_url: str = ""
    api_key: str = ""


class RecommendBody(BaseModel):
    task: str
    models: list[str]


def _main_summary() -> dict[str, Any]:
    main = slots_svc.main_connection()
    if main is None:
        return {"model": "", "base_url": "", "has_key": False}
    return {"model": main.model, "base_url": main.base_url, "has_key": bool(main.key)}


@router.get("")
async def get_model_slots(user: TokenPayload = Depends(require_admin)) -> dict[str, Any]:
    return {
        "slots": slots_svc.public_slots(user.user_id),
        "main": _main_summary(),
        "recommendations": slots_svc.recommendations(user.user_id),
    }


@router.put("")
async def put_model_slots(
    body: SlotsBody, user: TokenPayload = Depends(require_admin)
) -> dict[str, Any]:
    for name in body.slots:
        if name not in slots_svc.SLOTS:
            raise HTTPException(status_code=400, detail=f"unknown slot: {name}")
    slots_svc.write_slots(user.user_id, {k: v.model_dump() for k, v in body.slots.items()})
    return {
        "slots": slots_svc.public_slots(user.user_id),
        "main": _main_summary(),
        "recommendations": slots_svc.recommendations(user.user_id),
    }


@router.post("/models")
async def slot_models(
    body: ModelsBody, user: TokenPayload = Depends(require_admin)
) -> dict[str, Any]:
    if body.slot not in slots_svc.SLOTS:
        raise HTTPException(status_code=400, detail=f"unknown slot: {body.slot}")
    stored = slots_svc.read_slots(user.user_id)[body.slot]
    main = slots_svc.main_connection()
    base_url = (body.base_url or stored["base_url"] or (main.base_url if main else "")).rstrip("/")
    if body.slot == "chat":
        base_url = main.base_url if main else ""
    if not base_url:
        return {"models": []}
    if main is not None and base_url == main.base_url:
        return {"models": slots_svc.catalog_model_ids()}
    key = body.api_key
    if not key or key == "***":
        key = slots_svc.deobfuscate_key(user.user_id, stored["api_key"])
    if not key and main is not None:
        key = main.key
    return {"models": slots_svc.fetch_endpoint_models(base_url, key)}


@router.post("/recommend")
async def recommend(
    body: RecommendBody, _: TokenPayload = Depends(require_admin)
) -> dict[str, Any]:
    if body.task not in slots_svc.SLOTS:
        raise HTTPException(status_code=400, detail=f"unknown task: {body.task}")
    return {"model": slots_svc.recommend_model(body.task, body.models)}


__all__ = ["router"]
