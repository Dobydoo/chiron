"""Offline replica sync endpoints (desktop connect mode).

Server half: pair a device, serve the caller's manifest/files to a
sync token. Replica half (only when CHIRON_DESKTOP_REPLICA=1, set by
the desktop shell): connect with server credentials, report status,
sync now, disconnect-and-wipe on logout.
"""

from __future__ import annotations

import asyncio
import os
import platform
import time

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from pydantic import BaseModel, Field

from chiron.api.routers.auth import TokenPayload, require_auth
from chiron.services import offline_sync as sync

router = APIRouter(prefix="/api/chiron/sync", tags=["chiron-sync"])


def _caller(sync_token: str | None, payload: TokenPayload | None) -> tuple[str, str, str]:
    if sync_token:
        rec = sync.verify_sync_token(sync_token)
        if rec:
            return rec["user_id"], rec["username"], rec["role"]
        raise HTTPException(status_code=401, detail="Invalid or revoked sync token")
    if payload is not None:
        return payload.user_id, payload.username, payload.role
    raise HTTPException(status_code=401, detail="Not authenticated")


async def _optional_auth(request: Request) -> TokenPayload | None:
    from chiron.api.routers.auth import _extract_token
    from chiron.services.auth import decode_token

    token = _extract_token(request.headers.get("authorization"), request.cookies.get("dt_token"))
    return decode_token(token) if token else None


class PairBody(BaseModel):
    device: str = Field(default="Desktop", max_length=80)


@router.post("/pair")
async def pair(body: PairBody, payload: TokenPayload = Depends(require_auth)) -> dict:
    token = sync.issue_sync_token(payload.user_id, payload.username, payload.role, body.device)
    return {"token": token, "user_id": payload.user_id,
            "username": payload.username, "role": payload.role}


@router.post("/revoke")
async def revoke(x_chiron_sync_token: str | None = Header(default=None)) -> dict:
    if not x_chiron_sync_token or not sync.revoke_sync_token(x_chiron_sync_token):
        raise HTTPException(status_code=401, detail="Invalid sync token")
    return {"ok": True}


@router.get("/manifest")
async def manifest(request: Request,
                   x_chiron_sync_token: str | None = Header(default=None)) -> dict:
    user_id, _name, role = _caller(x_chiron_sync_token, await _optional_auth(request))
    files = await asyncio.to_thread(sync.build_manifest, user_id, role)
    return {"server_time": time.time(), "files": sorted(files.values(), key=lambda f: f["path"])}


@router.get("/file")
async def file_get(path: str, request: Request,
                   x_chiron_sync_token: str | None = Header(default=None)) -> Response:
    user_id, _name, role = _caller(x_chiron_sync_token, await _optional_auth(request))
    target = sync.resolve_logical(user_id, role, path)
    if target is None or not target.is_file():
        raise HTTPException(status_code=404, detail="File not found")
    data = await asyncio.to_thread(sync.snapshot_bytes, target)
    return Response(content=data, media_type="application/octet-stream",
                    headers={"X-Chiron-Mtime": str(target.stat().st_mtime)})


@router.put("/file")
async def file_put(path: str, request: Request,
                   x_chiron_sync_token: str | None = Header(default=None),
                   x_chiron_mtime: str | None = Header(default=None)) -> dict:
    user_id, _name, role = _caller(x_chiron_sync_token, await _optional_auth(request))
    target = sync.resolve_logical(user_id, role, path)
    if target is None:
        raise HTTPException(status_code=400, detail="Path not syncable")
    data = await request.body()
    if len(data) > sync.MAX_FILE_BYTES:
        raise HTTPException(status_code=413, detail="File too large to sync")
    mtime = float(x_chiron_mtime) if x_chiron_mtime else time.time()
    await asyncio.to_thread(sync.write_file_atomic, target, data, mtime)
    return {"ok": True, "path": path, "size": len(data)}


@router.delete("/file")
async def file_delete(path: str, request: Request,
                      x_chiron_sync_token: str | None = Header(default=None)) -> dict:
    user_id, _name, role = _caller(x_chiron_sync_token, await _optional_auth(request))
    target = sync.resolve_logical(user_id, role, path)
    if target is None:
        raise HTTPException(status_code=400, detail="Path not syncable")
    target.unlink(missing_ok=True)
    return {"ok": True, "path": path}


# --- replica half -------------------------------------------------------------

def _replica_only() -> None:
    if os.environ.get("CHIRON_DESKTOP_REPLICA") != "1":
        raise HTTPException(status_code=404, detail="Not a desktop replica")


def _async_client():
    import httpx

    kwargs = dict(timeout=httpx.Timeout(30.0, connect=8.0), follow_redirects=True)
    try:
        return httpx.AsyncClient(**kwargs)
    except Exception:
        return httpx.AsyncClient(trust_env=False, **kwargs)


class ConnectBody(BaseModel):
    server: str = Field(min_length=4, max_length=500)
    username: str = Field(min_length=1, max_length=100)
    password: str = Field(min_length=1, max_length=500)


@router.post("/connect")
async def connect(body: ConnectBody, response: Response) -> dict:
    """Pair this replica with the server and pull the first copy.

    The password is used once against the server and never stored; a
    local mirror account with the same username/password/role/user_id
    is created so the replica UI login works while offline.
    """
    _replica_only()
    import httpx

    server = body.server.strip().rstrip("/")
    if not server.startswith(("http://", "https://")):
        server = f"https://{server}"
    device = f"Desktop {platform.system()}"
    async with _async_client() as client:
        login = await client.post(f"{server}/api/auth/login",
                                  json={"username": body.username, "password": body.password})
        if login.status_code != 200:
            raise HTTPException(status_code=401, detail="Server rejected those credentials")
        info = login.json()
        paired = await client.post(f"{server}/api/chiron/sync/pair",
                                   json={"device": device}, cookies=login.cookies)
        if paired.status_code != 200:
            raise HTTPException(status_code=502, detail="Server does not support offline sync yet")
        pair_info = paired.json()
    cfg = {"server": server, "token": pair_info["token"], "device": device,
           "user_id": pair_info["user_id"], "username": pair_info["username"],
           "role": pair_info["role"]}
    sync.save_config(cfg)
    _mirror_account(body.username, body.password, cfg)
    status = await asyncio.to_thread(sync.run_sync, cfg)
    from chiron.services.auth import create_token

    token = create_token(cfg["username"], cfg["role"], user_id=cfg["user_id"])
    response.set_cookie("dt_token", token, httponly=True, samesite="lax", path="/")
    return {"ok": True, "username": cfg["username"], "sync": status}


def _mirror_account(username: str, password: str, cfg: dict) -> None:
    from chiron.multi_user import identity
    from chiron.services.auth import hash_password

    record = identity.save_user(username, hash_password(password), role=cfg["role"])
    if record.get("id") != cfg["user_id"]:
        users = identity.load_users()
        if username in users:
            users[username]["id"] = cfg["user_id"]
            identity._write_users(users)


@router.get("/status")
async def status(payload: TokenPayload = Depends(require_auth)) -> dict:
    cfg = sync.load_config()
    if not cfg:
        return {"configured": False, "state": "not_configured", "pending": 0, "conflicts": []}
    st = sync.load_status()
    try:
        st["pending"] = len(await asyncio.to_thread(sync.pending_queue, cfg))
    except Exception:
        pass
    return {"configured": True, "server": cfg["server"], "username": cfg["username"], **st}


@router.post("/now")
async def sync_now(payload: TokenPayload = Depends(require_auth)) -> dict:
    cfg = sync.load_config()
    if not cfg:
        raise HTTPException(status_code=409, detail="Offline sync is not configured")
    return await asyncio.to_thread(sync.run_sync, cfg)


@router.post("/disconnect")
async def disconnect(payload: TokenPayload = Depends(require_auth)) -> dict:
    """Logout on a replica: revoke the token and wipe the local copy."""
    _replica_only()
    cfg = sync.load_config()
    if cfg:
        await asyncio.to_thread(sync.wipe_replica, cfg)
    return {"ok": True, "wiped": bool(cfg)}


async def periodic_sync_task() -> None:
    """Replica loop: sync on start and every 30 s; offline is normal."""
    while True:
        try:
            if sync.load_config():
                await asyncio.to_thread(sync.run_sync)
        except Exception:
            pass
        await asyncio.sleep(30)


# --- desktop connection setting ---------------------------------------------
# The desktop shell remembers the chosen mode itself. Changing it later
# happens in Settings inside the app: this writes a one-shot switch file
# in the backend home, and the shell applies (and deletes) it on the next
# app open, before anything starts.

class DesktopConnectionBody(BaseModel):
    mode: str = Field(pattern="^(local|client)$")
    server: str | None = Field(default=None, max_length=500)
    username: str | None = Field(default=None, max_length=100)
    password: str | None = Field(default=None, max_length=500)


def _is_desktop() -> bool:
    return "CHIRON_DESKTOP_REPLICA" in os.environ


@router.get("/desktop-connection")
async def desktop_connection(payload: TokenPayload = Depends(require_auth)) -> dict:
    if not _is_desktop():
        return {"desktop": False}
    replica = os.environ.get("CHIRON_DESKTOP_REPLICA") == "1"
    cfg = sync.load_config() if replica else None
    return {
        "desktop": True,
        "mode": "client" if replica else "local",
        "server": cfg["server"] if cfg else None,
        "username": cfg["username"] if cfg else None,
    }


@router.post("/desktop-connection")
async def set_desktop_connection(
    body: DesktopConnectionBody, payload: TokenPayload = Depends(require_auth)
) -> dict:
    if not _is_desktop():
        raise HTTPException(status_code=404, detail="Not a desktop install")
    if payload.role != "admin":
        raise HTTPException(status_code=403, detail="Admin only")
    if body.mode == "client" and not (body.server and body.username and body.password):
        raise HTTPException(status_code=400, detail="Server, username and password are required")
    from chiron.runtime.home import get_runtime_home

    home = get_runtime_home()
    home.mkdir(parents=True, exist_ok=True)
    switch = home / "desktop-switch.json"
    data = {"mode": body.mode, "server": body.server,
            "username": body.username, "password": body.password}
    tmp = switch.with_suffix(".tmp")
    tmp.write_text(__import__("json").dumps(data), encoding="utf-8")
    os.chmod(tmp, 0o600)
    os.replace(tmp, switch)
    return {"ok": True, "applies_on_restart": True}
