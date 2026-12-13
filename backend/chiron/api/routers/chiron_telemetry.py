"""Chiron telemetry consent endpoints (fork addition).

Admin-only: telemetry is one decision per instance, made by the
admin in the setup wizard or Settings > About. The logic and the
privacy contract live in ``chiron.services.chiron_telemetry``.

- GET    /api/chiron/telemetry                 State + pending crashes.
- PUT    /api/chiron/telemetry                 {enabled} opt in/out.
- POST   /api/chiron/telemetry/crash/{id}/send Send an approved report.
- DELETE /api/chiron/telemetry/crash/{id}      Discard a pending report.
"""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from chiron.api.routers.auth import TokenPayload, require_admin
from chiron.services import chiron_telemetry as telemetry

router = APIRouter(prefix="/api/chiron", tags=["chiron"])


class TelemetryBody(BaseModel):
    enabled: bool


@router.get("/telemetry")
async def telemetry_get(_: TokenPayload = Depends(require_admin)) -> dict:
    return telemetry.public_state()


@router.put("/telemetry")
async def telemetry_put(
    body: TelemetryBody, _: TokenPayload = Depends(require_admin)
) -> dict:
    state = telemetry.set_enabled(body.enabled)
    if body.enabled:
        # The single startup event, off the request path: a slow or
        # unreachable receiver must never stall the toggle.
        asyncio.get_running_loop().run_in_executor(None, telemetry.send_startup)
    return state


@router.post("/telemetry/crash/{crash_id}/send")
async def telemetry_crash_send(
    crash_id: str, _: TokenPayload = Depends(require_admin)
) -> dict:
    # This click is the per-report approval. General opt-in alone
    # never sends a crash report.
    sent = await asyncio.to_thread(telemetry.send_pending_crash, crash_id)
    if not sent:
        raise HTTPException(
            status_code=502,
            detail="The report could not be sent. It stays pending; "
            "check that telemetry is on and try again later.",
        )
    return telemetry.public_state()


@router.delete("/telemetry/crash/{crash_id}")
async def telemetry_crash_discard(
    crash_id: str, _: TokenPayload = Depends(require_admin)
) -> dict:
    telemetry.discard_pending_crash(crash_id)
    return telemetry.public_state()
