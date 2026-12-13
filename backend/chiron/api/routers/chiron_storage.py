"""Chiron shared durable-storage layer (fork addition).

One storage layer for everything Chiron keeps durably beyond the
local caches, configured once (Settings -> Storage; the config
lives in the user's storage-settings.json):

- Library documents      -> user uploads AND OpenAlex OA downloads
                            both ingest through this layer: with an
                            R2 config the durable copy is the bucket
                            object ``library/<file_id>-<name>`` and
                            the local file is removed; without one,
                            documents stay on local disk exactly as
                            before. Pre-config local documents keep
                            reading from disk (dual location, no
                            forced migration). The registry is
                            ``library-storage.json`` in the user's
                            chiron dir.
- Backups                 -> per-user tar.gz archives written through
                            the same layer (``backup/<uid>/...`` in
                            R2, or the requester's local backups
                            folder). Sources are never modified.
- GET /api/chiron/storage/stats -> the Storage & Cache panel data:
                            a single-pass measurement of the whole
                            Chiron tree plus (when configured) the
                            bucket usage aggregated from ListObjects.

The S3 client is a hand-rolled SigV4-over-httpx design
(path-style URLs, region "auto"); it is proven against
the signature-verifying stub in tools/test_r2_stub.py. The real R2
path can only be exercised once the user fills in credentials.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import io
import json
import logging
import os
import re
import tarfile
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from starlette.background import BackgroundTask

from chiron.api.routers.auth import TokenPayload, require_admin
from chiron.multi_user.paths import USERS_ROOT

_log = logging.getLogger(__name__)

router = APIRouter(
    prefix="/api/chiron/storage",
    tags=["chiron"],
    dependencies=[Depends(require_admin)],
)

CHIRON_ROOT = Path(__file__).resolve().parents[4]
R2_QUOTA_BYTES = 10 * 1024 * 1024 * 1024  # free-tier reference, not a hard cap


def _chiron_dir(user_id: str) -> Path:
    safe = "".join(c for c in user_id if c.isalnum() or c in ("-", "_")) or "local"
    d = USERS_ROOT / safe / "chiron"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _read_json(path: Path, default: Any) -> Any:
    import json

    try:
        if path.exists():
            return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        pass
    return default


def _write_json(path: Path, data: Any) -> None:
    import json

    path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")


# ── config ─────────────────────────────────────────────────────────

def storage_config(user_id: str) -> dict[str, str] | None:
    """The user's effective R2 config, or None for local mode. Read
    fresh on every call: the mode is decided at action time."""
    from chiron.api.routers.chiron_email import _deobfuscate

    data = _read_json(_chiron_dir(user_id) / "storage-settings.json", {})
    endpoint = str(data.get("r2_endpoint") or "").strip().rstrip("/")
    bucket = str(data.get("r2_bucket") or "").strip()
    account_id = str(data.get("r2_account_id") or "").strip()
    access_key = _deobfuscate(user_id, str(data.get("r2_access_key") or "")) if data.get("r2_access_key") else ""
    secret_key = _deobfuscate(user_id, str(data.get("r2_secret_key") or "")) if data.get("r2_secret_key") else ""
    if not endpoint and account_id:
        endpoint = f"https://{account_id}.r2.cloudflarestorage.com"
    if not endpoint or not bucket or not access_key or not secret_key:
        return None
    return {
        "endpoint": endpoint, "bucket": bucket, "account_id": account_id,
        "access_key": access_key, "secret_key": secret_key,
    }


# ── SigV4 S3 client ───────────────────────────────────────────────────

def _sigv4_key(secret: str, datestamp: str, region: str = "auto", service: str = "s3") -> bytes:
    def _h(key: bytes, msg: str) -> bytes:
        return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()

    k_date = _h(("AWS4" + secret).encode("utf-8"), datestamp)
    k_region = _h(k_date, region)
    k_service = _h(k_region, service)
    return _h(k_service, "aws4_request")


def s3_url(cfg: dict[str, str], key: str = "") -> str:
    base = f"{cfg['endpoint']}/{quote(cfg['bucket'], safe='')}"
    if key:
        base += "/" + "/".join(quote(seg, safe="") for seg in key.split("/"))
    return base


def s3_signed_headers(
    cfg: dict[str, str], method: str, url: str, body: bytes = b"",
    extra: dict[str, str] | None = None,
) -> dict[str, str]:
    parts = urlsplit(url)
    now = datetime.now(timezone.utc)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    datestamp = now.strftime("%Y%m%d")
    payload_hash = hashlib.sha256(body).hexdigest()
    headers: dict[str, str] = {
        "host": parts.netloc,
        "x-amz-content-sha256": payload_hash,
        "x-amz-date": amz_date,
    }
    if extra:
        headers.update(extra)
    signed_names = sorted(headers.keys())
    canonical_headers = "".join(f"{n}:{headers[n].strip()}\n" for n in signed_names)
    canonical_request = "\n".join([
        method, parts.path or "/", parts.query or "",
        canonical_headers, ";".join(signed_names), payload_hash,
    ])
    scope = f"{datestamp}/auto/s3/aws4_request"
    string_to_sign = "\n".join([
        "AWS4-HMAC-SHA256", amz_date, scope,
        hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
    ])
    signature = hmac.new(
        _sigv4_key(cfg["secret_key"], datestamp), string_to_sign.encode("utf-8"), hashlib.sha256
    ).hexdigest()
    headers["authorization"] = (
        f"AWS4-HMAC-SHA256 Credential={cfg['access_key']}/{scope}, "
        f"SignedHeaders={';'.join(signed_names)}, Signature={signature}"
    )
    return headers


async def s3_put(cfg: dict[str, str], key: str, body: bytes, content_type: str) -> None:
    url = s3_url(cfg, key)
    headers = s3_signed_headers(cfg, "PUT", url, body, {"content-type": content_type})
    async with httpx.AsyncClient(timeout=300.0) as client:
        resp = await client.put(url, content=body, headers=headers)
    if resp.status_code >= 300:
        raise HTTPException(status_code=502, detail=f"R2 menolak unggahan (HTTP {resp.status_code})")


async def s3_get_bytes(cfg: dict[str, str], key: str) -> bytes | None:
    url = s3_url(cfg, key)
    headers = s3_signed_headers(cfg, "GET", url)
    async with httpx.AsyncClient(timeout=300.0) as client:
        resp = await client.get(url, headers=headers)
    if resp.status_code == 404:
        return None
    if resp.status_code >= 300:
        raise HTTPException(status_code=502, detail=f"R2 membalas HTTP {resp.status_code}")
    return resp.content


async def s3_head(cfg: dict[str, str], key: str = "") -> bool:
    url = s3_url(cfg, key)
    headers = s3_signed_headers(cfg, "HEAD", url)
    async with httpx.AsyncClient(timeout=30.0) as client:
        resp = await client.head(url, headers=headers)
    return resp.status_code == 200


async def s3_delete(cfg: dict[str, str], key: str) -> None:
    url = s3_url(cfg, key)
    headers = s3_signed_headers(cfg, "DELETE", url)
    async with httpx.AsyncClient(timeout=30.0) as client:
        resp = await client.delete(url, headers=headers)
    if resp.status_code not in (200, 204, 404):
        raise HTTPException(status_code=502, detail=f"R2 menolak penghapusan (HTTP {resp.status_code})")


async def s3_list(cfg: dict[str, str], prefix: str = "") -> list[tuple[str, int]]:
    """All (key, size) under a prefix via ListObjectsV2 pagination."""
    out: list[tuple[str, int]] = []
    token = ""
    ns = "{http://s3.amazonaws.com/doc/2006-03-01/}"
    for _page in range(100):  # hard cap: 100k objects
        params: dict[str, str] = {"list-type": "2", "max-keys": "1000"}
        if prefix:
            params["prefix"] = prefix
        if token:
            params["continuation-token"] = token
        qs = "&".join(f"{quote(k, safe='')}={quote(v, safe='')}" for k, v in sorted(params.items()))
        url = f"{s3_url(cfg)}?{qs}"
        headers = s3_signed_headers(cfg, "GET", url)
        async with httpx.AsyncClient(timeout=60.0) as client:
            resp = await client.get(url, headers=headers)
        if resp.status_code >= 300:
            raise HTTPException(status_code=502, detail=f"R2 menolak list (HTTP {resp.status_code})")
        root = ET.fromstring(resp.content)
        for contents in root.findall(f"{ns}Contents"):
            k = contents.findtext(f"{ns}Key") or ""
            try:
                size = int(contents.findtext(f"{ns}Size") or 0)
            except ValueError:
                size = 0
            out.append((k, size))
        truncated = (root.findtext(f"{ns}IsTruncated") or "false") == "true"
        token = root.findtext(f"{ns}NextContinuationToken") or ""
        if not truncated or not token:
            break
    return out


# Bucket health (HEAD bucket), cached per user for a minute so an
# ingest burst does not pay one probe per document.
_health_cache: dict[str, tuple[float, bool]] = {}


async def r2_healthy(user_id: str, cfg: dict[str, str]) -> bool:
    now = time.time()
    hit = _health_cache.get(user_id)
    if hit and now - hit[0] < 60:
        return hit[1]
    try:
        ok = await s3_head(cfg)
    except Exception:
        ok = False
    _health_cache[user_id] = (now, ok)
    return ok


# ── library document placement ────────────────────────────────────────

def _doc_registry(user_id: str) -> dict[str, Any]:
    data = _read_json(_chiron_dir(user_id) / "library-storage.json", {})
    return data if isinstance(data, dict) else {}


def doc_location(user_id: str, file_id: str) -> dict[str, Any] | None:
    loc = _doc_registry(user_id).get(file_id)
    return loc if isinstance(loc, dict) and loc.get("mode") == "r2" else None


def _safe_name(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", name)[:100] or "doc"


async def place_library_doc(user_id: str, entry: dict[str, Any], data: bytes) -> str:
    """Decide where a freshly ingested document durably lives.

    Returns 'r2' when the bytes now live in the bucket (registry
    written, local copy removed) and 'local' otherwise — config
    empty, bucket unhealthy, an already-placed dedupe hit, or any
    failure (a document is never lost over a storage decision)."""
    file_id = str(entry.get("id") or "")
    if not file_id:
        return "local"
    registry = _doc_registry(user_id)
    if file_id in registry:
        return "r2"  # dedupe hit on an already-placed document
    cfg = storage_config(user_id)
    if cfg is None:
        return "local"
    if not await r2_healthy(user_id, cfg):
        _log.warning("R2 configured but bucket unhealthy; keeping %s local", file_id)
        return "local"
    key = f"library/{file_id}-{_safe_name(str(entry.get('filename') or 'doc'))}"
    try:
        await s3_put(cfg, key, data, str(entry.get("mime_type") or "application/octet-stream"))
    except Exception:
        _log.exception("R2 PUT failed for library doc %s; keeping local", file_id)
        return "local"
    registry[file_id] = {
        "mode": "r2", "key": key, "size": len(data),
        "contentType": str(entry.get("mime_type") or "application/octet-stream"),
        "placedAt": int(time.time()),
    }
    _write_json(_chiron_dir(user_id) / "library-storage.json", registry)
    # The durable copy is in the bucket now; drop the local file the
    # store just wrote. Bytes are fetched back through
    # fetch_library_doc_bytes wherever the app needs them.
    try:
        from chiron.services.storage import file_library as _fl

        path = _fl.get_file_library_store().resolve_path(file_id)
        if path is not None and path.exists():
            path.unlink()
    except Exception:
        _log.exception("Could not remove local copy of R2-placed doc %s", file_id)
    return "r2"


async def fetch_library_doc_bytes(user_id: str, entry: dict[str, Any]) -> bytes | None:
    """The document's bytes wherever they durably live. R2 documents
    are staged through the local index-cache dir (that staging copy
    is cache-class and removed immediately; the KB's own raw copy is
    the durable index artifact)."""
    file_id = str(entry.get("id") or "")
    loc = doc_location(user_id, file_id)
    if loc is not None:
        cfg = storage_config(user_id)
        if cfg is None:
            return None
        data = await s3_get_bytes(cfg, str(loc["key"]))
        if data is None:
            return None
        cache_dir = _chiron_dir(user_id) / "library-index-cache"
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
            tmp = cache_dir / f"{file_id}.part"
            tmp.write_bytes(data)
            staged = tmp.read_bytes()
            tmp.unlink()
            return staged
        except Exception:
            return data
    try:
        from chiron.services.storage import file_library as _fl

        path = _fl.get_file_library_store().resolve_path(file_id)
        if path is not None and path.exists():
            return path.read_bytes()
    except Exception:
        _log.exception("Local doc read failed for %s", file_id)
    return None


async def delete_library_doc_object(user_id: str, file_id: str) -> None:
    """Purge path: drop the bucket object + registry entry (best
    effort; the local DB row removal is the caller's job)."""
    registry = _doc_registry(user_id)
    loc = registry.pop(file_id, None)
    if file_id in registry or loc is not None:
        _write_json(_chiron_dir(user_id) / "library-storage.json", registry)
    if isinstance(loc, dict) and loc.get("mode") == "r2":
        cfg = storage_config(user_id)
        if cfg is not None:
            try:
                await s3_delete(cfg, str(loc["key"]))
            except Exception:
                _log.exception("R2 delete failed for library doc %s", file_id)


async def stream_library_doc(user_id: str, entry: dict[str, Any], range_header: str | None):
    """StreamingResponse for an R2-placed document (Range relayed so
    the Reader can seek), or None when the document is local."""
    loc = doc_location(user_id, str(entry.get("id") or ""))
    if loc is None:
        return None
    cfg = storage_config(user_id)
    if cfg is None:
        raise HTTPException(
            status_code=409,
            detail="Dokumen ini tersimpan di R2, tetapi konfigurasi R2 sudah dikosongkan.",
        )
    url = s3_url(cfg, str(loc["key"]))
    headers = s3_signed_headers(cfg, "GET", url)
    if range_header:
        headers["range"] = range_header
    client = httpx.AsyncClient(timeout=180.0)
    req = client.build_request("GET", url, headers=headers)
    resp = await client.send(req, stream=True)
    if resp.status_code >= 400 and resp.status_code != 416:
        body = await resp.aread()
        await resp.aclose()
        await client.aclose()
        _log.warning("R2 doc stream failed: HTTP %s (%s)", resp.status_code, body[:120])
        raise HTTPException(status_code=502, detail="Dokumen di R2 tidak bisa diambil")

    async def _cleanup() -> None:
        await resp.aclose()
        await client.aclose()

    out_headers = {}
    for name in ("content-type", "content-length", "content-range", "accept-ranges"):
        if resp.headers.get(name):
            out_headers[name] = resp.headers[name]
    if "content-type" not in out_headers and loc.get("contentType"):
        out_headers["content-type"] = str(loc["contentType"])
    return StreamingResponse(
        resp.aiter_bytes(), status_code=resp.status_code, headers=out_headers,
        background=BackgroundTask(_cleanup),
    )


# ── backups ───────────────────────────────────────────────────────────
#
# Per-user tar.gz of the data that defines the account: preferences,
# notes, long-term memory, library metadata (meta/refs/trash JSON +
# the file-library DB). NEVER included: caches (library index
# cache) and storage-settings.json, which holds obfuscated R2 secrets
# (excluded explicitly in _backup_members).
# Building an archive only READS the sources.

_BACKUP_SKIP_DIRS = {"media", "library-index-cache", "backups"}
_BACKUP_SKIP_FILES = {"backups-index.json"}


def _backup_members(uid: str) -> list[tuple[str, Path]]:
    root = USERS_ROOT / uid
    members: list[tuple[str, Path]] = []
    chiron = root / "chiron"
    if chiron.is_dir():
        for path in sorted(chiron.rglob("*")):
            if not path.is_file():
                continue
            rel = path.relative_to(chiron)
            parts = rel.parts
            if parts[0] == "storage-settings.json":
                continue
            if any(part in _BACKUP_SKIP_DIRS for part in parts[:-1]):
                continue
            if path.name in _BACKUP_SKIP_FILES:
                continue
            members.append((f"chiron/{rel.as_posix()}", path))
    memory = root / "memory"
    if memory.is_dir():
        for path in sorted(memory.rglob("*")):
            if path.is_file():
                members.append((f"memory/{path.relative_to(memory).as_posix()}", path))
    library_db = root / "user" / "workspace" / "library" / "library.db"
    if library_db.is_file():
        members.append(("library/library.db", library_db))
    kb_meta = root / "knowledge_bases" / "library" / "metadata.json"
    if kb_meta.is_file():
        members.append(("library/kb-metadata.json", kb_meta))
    return members


def _build_archive(uid: str) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for arcname, path in _backup_members(uid):
            try:
                tar.add(path, arcname=arcname)
            except Exception:
                _log.exception("Backup member failed: %s", path)
    return buf.getvalue()


def _user_ids() -> list[str]:
    try:
        return sorted(p.name for p in USERS_ROOT.iterdir() if p.is_dir())
    except Exception:
        return []


def _backup_index_path(user_id: str) -> Path:
    return _chiron_dir(user_id) / "backups-index.json"


def _local_backups_dir(user_id: str) -> Path:
    d = _chiron_dir(user_id) / "backups"
    d.mkdir(parents=True, exist_ok=True)
    return d


async def run_backup(requester_id: str) -> list[dict[str, Any]]:
    """One archive per user, written through the requester's storage
    mode (decided now, at action time). Never touches the sources."""
    cfg = storage_config(requester_id)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    results: list[dict[str, Any]] = []
    index = _read_json(_backup_index_path(requester_id), {"entries": []})
    entries = index.get("entries") if isinstance(index, dict) else []
    if not isinstance(entries, list):
        entries = []
    for uid in _user_ids():
        data = await asyncio.to_thread(_build_archive, uid)
        name = f"chiron-backup-{uid}-{stamp}.tar.gz"
        if cfg is not None:
            key = f"backup/{uid}/{name}"
            await s3_put(cfg, key, data, "application/gzip")
            results.append({"user": uid, "mode": "r2", "key": key, "size": len(data)})
            entries.append({"user": uid, "mode": "r2", "key": key, "size": len(data),
                            "ts": int(time.time())})
        else:
            dest_dir = _local_backups_dir(requester_id) / uid
            dest_dir.mkdir(parents=True, exist_ok=True)
            dest = dest_dir / name
            tmp = dest.with_suffix(".tmp")
            tmp.write_bytes(data)
            tmp.replace(dest)
            results.append({"user": uid, "mode": "local", "key": f"{uid}/{name}", "size": len(data)})
            entries.append({"user": uid, "mode": "local", "key": f"{uid}/{name}", "size": len(data),
                            "ts": int(time.time())})
    _write_json(_backup_index_path(requester_id), {"entries": entries[-200:]})
    return results


def _backup_info(requester_id: str) -> dict[str, Any]:
    index = _read_json(_backup_index_path(requester_id), {"entries": []})
    entries = index.get("entries") if isinstance(index, dict) else []
    if not isinstance(entries, list) or not entries:
        return {"lastAt": None, "count": 0}
    return {"lastAt": max(int(e.get("ts") or 0) for e in entries), "count": len(entries)}


# Weekly automatic backup: an in-process timer, armed by the first
# storage request (which also tells it whose config/mode to use).
# Every 6 hours it checks the newest archive's age; older than 7
# days means one run. It exists while the backend runs — the same
# liveness contract as the other in-process sweeps.
_auto_state: dict[str, Any] = {"requester": None, "task": None}


def _arm_auto_backup(requester_id: str) -> None:
    _auto_state["requester"] = requester_id
    if _auto_state["task"] is not None:
        return

    async def _loop() -> None:
        while True:
            await asyncio.sleep(6 * 3600)
            try:
                requester = _auto_state.get("requester")
                if not requester:
                    continue
                info = _backup_info(str(requester))
                last = info.get("lastAt")
                if last is None or time.time() - float(last) > 7 * 86400:
                    await run_backup(str(requester))
            except Exception:
                _log.exception("Automatic backup check failed")

    try:
        _auto_state["task"] = asyncio.get_running_loop().create_task(_loop())
    except RuntimeError:
        pass


# ── late migration: local durable files -> bucket ─────────────────────
#
# A long-time user who only configures cloud storage later already has
# durable files on local disk (Library documents).
# Ingest only ever places NEW files, so without this migration the old
# ones would stay local forever. The migration is explicit (the panel's
# "Sinkron ke server" button + confirmation dialog), runs in the
# background per file — copy, verify (size + SHA-256 of the object read
# back), only then delete the local copy and flip the index/registry —
# and persists per-file status in storage-migration.json so an
# interrupted run resumes where it stopped: already-migrated files are
# no longer candidates, failed files stay local and untouched. Cache
# folders are never candidates (only saved media + library documents).

_MIGRATION_STATE_FILE = "storage-migration.json"
_migration_tasks: dict[str, asyncio.Task] = {}


def _migration_state(user_id: str) -> dict[str, Any]:
    data = _read_json(_chiron_dir(user_id) / _MIGRATION_STATE_FILE, {})
    return data if isinstance(data, dict) else {}


def _save_migration_state(user_id: str, state: dict[str, Any]) -> None:
    state["updatedAt"] = int(time.time())
    _write_json(_chiron_dir(user_id) / _MIGRATION_STATE_FILE, state)


async def _doc_candidates(user_id: str) -> list[dict[str, Any]]:
    registry = _doc_registry(user_id)
    out: list[dict[str, Any]] = []
    try:
        from chiron.services.storage import file_library as _fl

        store = _fl.get_file_library_store()
        offset = 0
        while True:
            entries = await store.list_files(limit=200, offset=offset)
            if not entries:
                break
            for entry in entries:
                file_id = str(entry.get("id") or "")
                if not file_id or file_id in registry:
                    continue
                path = store.resolve_path(file_id)
                if path is not None and path.is_file():
                    out.append({
                        "kind": "doc", "id": file_id, "path": path,
                        "size": path.stat().st_size,
                        "name": str(entry.get("filename") or "doc"),
                        "contentType": str(entry.get("mime_type") or "application/octet-stream"),
                    })
            if len(entries) < 200:
                break
            offset += 200
    except Exception:
        _log.exception("Migration doc candidate scan failed")
    return out


async def _pending_summary(user_id: str) -> dict[str, int]:
    docs = await _doc_candidates(user_id)
    return {
        "files": len(docs),
        "bytes": sum(i["size"] for i in docs),
        "media": 0,
        "docs": len(docs),
    }


async def _migrate_one(user_id: str, cfg: dict[str, str], item: dict[str, Any]) -> None:
    """Copy -> verify -> flip record -> delete local, for one file.

    Any failure raises and leaves the local file and its record
    exactly as they were, so the file stays readable from disk.
    """
    path: Path = item["path"]
    data = await asyncio.to_thread(path.read_bytes)
    digest = hashlib.sha256(data).hexdigest()
    # Same key shape place_library_doc writes, so the existing
    # read paths (doc_location/fetch/stream) find the object.
    key = f"library/{item['id']}-{_safe_name(item['name'])}"
    await s3_put(cfg, key, data, item["contentType"])
    back = await s3_get_bytes(cfg, key)
    if back is None or len(back) != len(data) or hashlib.sha256(back).hexdigest() != digest:
        raise RuntimeError("verification failed: size or checksum mismatch after upload")
        registry = _doc_registry(user_id)
        registry[item["id"]] = {
            "mode": "r2", "key": key, "size": len(data),
            "contentType": item["contentType"], "placedAt": int(time.time()),
        }
        _write_json(_chiron_dir(user_id) / "library-storage.json", registry)
    try:
        path.unlink()
    except OSError:
        _log.warning("Migrated %s but could not remove local copy %s", key, path)


async def _run_migration(user_id: str) -> None:
    cfg = storage_config(user_id)
    state = _migration_state(user_id)
    if cfg is None:
        state.update({"status": "failed", "error": "not_configured"})
        _save_migration_state(user_id, state)
        return
    items = await _doc_candidates(user_id)
    previous = state.get("items") if isinstance(state.get("items"), dict) else {}
    records: dict[str, Any] = {
        k: v for k, v in previous.items()
        if isinstance(v, dict) and v.get("status") == "done"
    }
    for item in items:
        records[f"{item['kind']}:{item['id']}"] = {
            "kind": item["kind"], "status": "pending", "size": item["size"],
        }
    state = {
        "status": "running",
        "startedAt": int(time.time()),
        "total": len(items),
        "done": 0,
        "failed": 0,
        "bytesTotal": sum(i["size"] for i in items),
        "bytesDone": 0,
        "items": records,
    }
    _save_migration_state(user_id, state)
    for item in items:
        record_key = f"{item['kind']}:{item['id']}"
        try:
            await _migrate_one(user_id, cfg, item)
            records[record_key] = {"kind": item["kind"], "status": "done", "size": item["size"]}
            state["done"] += 1
            state["bytesDone"] += item["size"]
        except Exception as exc:
            _log.warning("Migration failed for %s (%s)", record_key, type(exc).__name__)
            records[record_key] = {
                "kind": item["kind"], "status": "failed", "size": item["size"],
                "error": type(exc).__name__,
            }
            state["failed"] += 1
        _save_migration_state(user_id, state)
    state["status"] = "done" if state["failed"] == 0 else "failed"
    _save_migration_state(user_id, state)


async def _migration_info(user_id: str) -> dict[str, Any]:
    cfg = storage_config(user_id)
    task = _migration_tasks.get(user_id)
    running = task is not None and not task.done()
    pending = (
        await _pending_summary(user_id)
        if cfg is not None
        else {"files": 0, "bytes": 0, "media": 0, "docs": 0}
    )
    state = _migration_state(user_id)
    return {
        "configured": cfg is not None,
        "running": running,
        "pending": pending,
        "state": state or None,
    }


@router.get("/migration")
async def storage_migration(payload: TokenPayload = Depends(require_admin)) -> dict[str, Any]:
    assert payload is not None
    return await _migration_info(payload.user_id)


@router.post("/migrate")
async def storage_migrate(payload: TokenPayload = Depends(require_admin)) -> dict[str, Any]:
    assert payload is not None
    user_id = payload.user_id
    cfg = storage_config(user_id)
    if cfg is None:
        raise HTTPException(status_code=409, detail="Penyimpanan cloud belum diatur")
    if not await r2_healthy(user_id, cfg):
        raise HTTPException(status_code=502, detail="Penyimpanan cloud tidak terjangkau")
    task = _migration_tasks.get(user_id)
    if task is None or task.done():
        _migration_tasks[user_id] = asyncio.get_running_loop().create_task(_run_migration(user_id))
    return await _migration_info(user_id)


# ── stats (Storage & Cache panel) ─────────────────────────────────────
#
# Category definitions (kept stable; see NOTES.md):
#   system     runtime code + dependencies (.venv, backend minus its
#              data dir, web node_modules/dist/src)
#   userData   everything under any data tree not claimed below
#              (accounts, settings, memory, KB indexes, chat data)
#   mediaLocal saved media on local disk (saved-media dirs)
#   library    Library document files on local disk
#              (workspace/library/files of every user root)
#   cache      disposable caches: library index staging cache
#   others     anything else in the tree (tools, docs, logs, assets)
# R2 parts (media/library/backup) are bucket-object sums by key
# prefix and join the pie as their own slices when configured.

_local_stats_cache: dict[str, Any] = {"at": 0.0, "data": None}
_r2_stats_cache: dict[str, tuple[float, dict[str, Any]]] = {}

# The full-tree walk behind _measure_local takes ~10s on this host, so
# the panel must never block on it after a restart: the last measured
# totals are persisted to disk, served immediately (stale), and a
# background refresh replaces them. Only the first-ever request (no
# disk copy yet) waits for a synchronous walk.
_STATS_DISK_CACHE = CHIRON_ROOT / "backend" / "data" / "storage-stats-cache.json"
_local_stats_refreshing = False


def _load_disk_stats() -> dict[str, int] | None:
    try:
        raw = json.loads(_STATS_DISK_CACHE.read_text(encoding="utf-8"))
        return {str(k): int(v) for k, v in raw["totals"].items()}
    except Exception:
        return None


def _save_disk_stats(totals: dict[str, int]) -> None:
    try:
        _STATS_DISK_CACHE.parent.mkdir(parents=True, exist_ok=True)
        _STATS_DISK_CACHE.write_text(
            json.dumps({"at": time.time(), "totals": totals}), encoding="utf-8"
        )
    except OSError:
        pass


async def _refresh_local_stats() -> None:
    global _local_stats_refreshing
    if _local_stats_refreshing:
        return
    _local_stats_refreshing = True
    try:
        data = await asyncio.to_thread(_measure_local)
        _local_stats_cache["data"] = data
        _local_stats_cache["at"] = time.time()
        _save_disk_stats(data)
    except Exception:
        _log.exception("local storage stats refresh failed")
    finally:
        _local_stats_refreshing = False


def _classify(parts: tuple[str, ...]) -> str:
    if "saved-media" in parts:
        return "mediaLocal"
    if "library-index-cache" in parts:
        return "cache"
    for i in range(len(parts) - 2):
        if parts[i] == "workspace" and parts[i + 1] == "library" and parts[i + 2] == "files":
            return "library"
    if "data" in parts:
        return "userData"
    if parts[0] in (".venv", "backend"):
        return "system"
    if parts[:2] in (("web", "node_modules"), ("web", "dist"), ("web", "src")):
        return "system"
    return "others"


def _measure_local() -> dict[str, int]:
    totals: dict[str, int] = {k: 0 for k in ("system", "userData", "mediaLocal", "library", "cache", "others")}
    for dirpath, _dirnames, filenames in os.walk(CHIRON_ROOT):
        for name in filenames:
            try:
                p = Path(dirpath) / name
                size = p.stat().st_size
            except OSError:
                continue
            rel = p.relative_to(CHIRON_ROOT).parts
            totals[_classify(rel)] += size
    return totals


def _clear_cache_dirs() -> tuple[int, int]:
    """Delete every file the stats panel counts as "cache" (library
    index staging cache) across all user trees.
    Saved media, chat data, sessions and credentials are other
    categories and are never touched. Returns (bytes freed, files
    removed)."""
    freed = 0
    removed = 0
    for dirpath, _dirnames, filenames in os.walk(USERS_ROOT):
        for name in filenames:
            p = Path(dirpath) / name
            try:
                rel = p.relative_to(CHIRON_ROOT).parts
            except ValueError:
                continue
            if _classify(rel) != "cache":
                continue
            try:
                size = p.stat().st_size
                p.unlink()
            except OSError:
                continue
            freed += size
            removed += 1
    return freed, removed


async def _r2_usage(user_id: str, cfg: dict[str, str]) -> dict[str, Any]:
    now = time.time()
    hit = _r2_stats_cache.get(user_id)
    if hit and now - hit[0] < 300:
        return hit[1]
    media = 0
    library = sum(size for _k, size in await s3_list(cfg, "library/"))
    backup = sum(size for _k, size in await s3_list(cfg, "backup/"))
    total = sum(size for _k, size in await s3_list(cfg, ""))
    usage = {
        "bucket": cfg["bucket"],
        "totalBytes": total,
        "quotaBytes": R2_QUOTA_BYTES,
        "parts": {
            "media": media, "library": library, "backup": backup,
            "other": max(0, total - media - library - backup),
        },
        "measuredAt": int(now),
    }
    _r2_stats_cache[user_id] = (now, usage)
    return usage


# ── storage config (Settings -> Storage) ──────────────────────────
#
# The R2 config endpoints live here in the release tree: admins read
# (masked), save, clear, and test the cloud-storage config that
# storage_config() above consumes. Values are stored obfuscated in
# the user's storage-settings.json, the same scheme as email secrets.

_R2_FIELDS = ("r2_endpoint", "r2_bucket", "r2_account_id", "r2_access_key", "r2_secret_key")


class R2ConfigBody(BaseModel):
    endpoint: str = ""
    bucket: str = ""
    account_id: str = ""
    access_key: str = ""  # empty = keep the stored value
    secret_key: str = ""  # empty = keep the stored value


def _r2_stored(user_id: str) -> dict[str, str]:
    from chiron.api.routers.chiron_email import _deobfuscate

    data = _read_json(_chiron_dir(user_id) / "storage-settings.json", {})
    out: dict[str, str] = {}
    for f in _R2_FIELDS:
        out[f] = str(data.get(f) or "")
    if out["r2_access_key"]:
        out["r2_access_key"] = _deobfuscate(user_id, out["r2_access_key"])
    if out["r2_secret_key"]:
        out["r2_secret_key"] = _deobfuscate(user_id, out["r2_secret_key"])
    return out


def _r2_effective(stored: dict[str, str], body: R2ConfigBody | None = None) -> dict[str, str] | None:
    """Merge a candidate form body over the stored config; return the
    usable config or None when anything essential is missing."""
    vals = dict(stored)
    if body is not None:
        if body.endpoint.strip():
            vals["r2_endpoint"] = body.endpoint.strip()
        if body.bucket.strip():
            vals["r2_bucket"] = body.bucket.strip()
        if body.account_id.strip():
            vals["r2_account_id"] = body.account_id.strip()
        if body.access_key.strip():
            vals["r2_access_key"] = body.access_key.strip()
        if body.secret_key.strip():
            vals["r2_secret_key"] = body.secret_key.strip()
    endpoint = vals["r2_endpoint"].strip().rstrip("/")
    bucket = vals["r2_bucket"].strip()
    account_id = vals["r2_account_id"].strip()
    if not endpoint and account_id:
        endpoint = f"https://{account_id}.r2.cloudflarestorage.com"
    if not endpoint or not bucket or not vals["r2_access_key"] or not vals["r2_secret_key"]:
        return None
    return {
        "endpoint": endpoint, "bucket": bucket, "account_id": account_id,
        "access_key": vals["r2_access_key"], "secret_key": vals["r2_secret_key"],
    }


def _r2_info(user_id: str) -> dict[str, Any]:
    stored = _r2_stored(user_id)
    cfg = _r2_effective(stored)
    ak = stored["r2_access_key"]
    return {
        "configured": cfg is not None,
        "mode": "r2" if cfg else "local",
        "endpoint": stored["r2_endpoint"].strip().rstrip("/"),
        "bucket": stored["r2_bucket"].strip(),
        "account_id": stored["r2_account_id"].strip(),
        "access_key_tail": ak[-4:] if ak else "",
        "has_secret": bool(stored["r2_secret_key"]),
    }


async def _s3_test_connection(cfg: dict[str, str]) -> tuple[bool, str]:
    """HEAD the bucket: 200 = reachable + authorized; classify the
    common failures so the Settings test button can speak plainly."""
    url = s3_url(cfg)
    headers = s3_signed_headers(cfg, "HEAD", url)
    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.head(url, headers=headers)
    except httpx.HTTPError as exc:
        return False, f"Tidak bisa menjangkau endpoint penyimpanan: {exc}"
    if resp.status_code == 200:
        return True, "Bucket terjangkau dan kredensial diterima."
    if resp.status_code == 404:
        return False, f"Bucket '{cfg['bucket']}' tidak ditemukan di endpoint ini (HTTP 404)."
    if resp.status_code in (401, 403):
        return False, f"Kredensial ditolak (HTTP {resp.status_code}). Periksa access key dan secret."
    return False, f"Endpoint membalas HTTP {resp.status_code}."


@router.get("/config")
async def storage_config_info(payload: TokenPayload = Depends(require_admin)) -> dict[str, Any]:
    assert payload is not None
    return _r2_info(payload.user_id)


@router.put("/config")
async def storage_config_save(
    body: R2ConfigBody, payload: TokenPayload = Depends(require_admin)
) -> dict[str, Any]:
    assert payload is not None
    from chiron.api.routers.chiron_email import _obfuscate

    path = _chiron_dir(payload.user_id) / "storage-settings.json"
    data = _read_json(path, {})
    if body.endpoint.strip():
        data["r2_endpoint"] = body.endpoint.strip().rstrip("/")
    if body.bucket.strip():
        data["r2_bucket"] = body.bucket.strip()
    if body.account_id.strip():
        data["r2_account_id"] = body.account_id.strip()
    if body.access_key.strip():
        data["r2_access_key"] = _obfuscate(payload.user_id, body.access_key.strip())
    if body.secret_key.strip():
        data["r2_secret_key"] = _obfuscate(payload.user_id, body.secret_key.strip())
    _write_json(path, data)
    return _r2_info(payload.user_id)


@router.delete("/config")
async def storage_config_clear(payload: TokenPayload = Depends(require_admin)) -> dict[str, Any]:
    assert payload is not None
    path = _chiron_dir(payload.user_id) / "storage-settings.json"
    data = _read_json(path, {})
    for f in _R2_FIELDS:
        data.pop(f, None)
    _write_json(path, data)
    return _r2_info(payload.user_id)


@router.post("/config/test")
async def storage_config_test(
    body: R2ConfigBody | None = None, payload: TokenPayload = Depends(require_admin)
) -> dict[str, Any]:
    assert payload is not None
    cfg = _r2_effective(_r2_stored(payload.user_id), body)
    if cfg is None:
        return {
            "ok": False,
            "detail": "Konfigurasi belum lengkap: bucket, access key, secret, dan endpoint (atau account id) wajib terisi.",
        }
    ok, detail = await _s3_test_connection(cfg)
    return {"ok": ok, "detail": detail}


@router.get("/stats")
async def storage_stats(payload: TokenPayload = Depends(require_admin)) -> dict[str, Any]:
    assert payload is not None
    _arm_auto_backup(payload.user_id)
    now = time.time()
    if _local_stats_cache["data"] is None:
        disk = _load_disk_stats()
        if disk is not None:
            # Serve the persisted totals at once; the refresh below
            # (at=0.0 marks them stale) swaps in fresh numbers.
            _local_stats_cache["data"] = disk
            _local_stats_cache["at"] = 0.0
    if _local_stats_cache["data"] is None:
        await _refresh_local_stats()
    elif now - float(_local_stats_cache["at"]) > 60:
        asyncio.create_task(_refresh_local_stats())
    local: dict[str, int] = _local_stats_cache["data"]
    categories = [{"key": k, "bytes": int(v)} for k, v in local.items() if v > 0]
    total = sum(local.values())
    r2 = None
    cfg = storage_config(payload.user_id)
    if cfg is not None:
        try:
            r2 = await _r2_usage(payload.user_id, cfg)
            total += int(r2["totalBytes"])
            for part_key, cat_key in (("media", "mediaR2"), ("library", "libraryR2"), ("backup", "backupR2")):
                if r2["parts"][part_key] > 0:
                    categories.append({"key": cat_key, "bytes": int(r2["parts"][part_key])})
            if r2["parts"]["other"] > 0:
                categories.append({"key": "othersR2", "bytes": int(r2["parts"]["other"])})
        except Exception:
            _log.exception("R2 usage measurement failed")
            r2 = None
    local_pending = None
    if cfg is not None:
        try:
            local_pending = await _pending_summary(payload.user_id)
        except Exception:
            _log.exception("Local pending-migration measurement failed")
    return {
        "measuredAt": int(now),
        "totalBytes": total,
        "categories": categories,
        "r2": r2,
        "backup": _backup_info(payload.user_id),
        "localPending": local_pending,
    }


@router.post("/clear-cache")
async def storage_clear_cache(payload: TokenPayload = Depends(require_admin)) -> dict[str, Any]:
    assert payload is not None
    freed, removed = await asyncio.to_thread(_clear_cache_dirs)
    if freed:
        # The panel reads from the stats caches; subtract the freed
        # bytes from their "cache" category so it reflects the cleanup
        # at once (the next background refresh re-measures exactly).
        if _local_stats_cache["data"] is not None:
            data = dict(_local_stats_cache["data"])
            data["cache"] = max(0, int(data.get("cache", 0)) - freed)
            _local_stats_cache["data"] = data
        disk = _load_disk_stats()
        if disk is not None:
            disk["cache"] = max(0, int(disk.get("cache", 0)) - freed)
            _save_disk_stats(disk)
    return {"ok": True, "freedBytes": freed, "filesRemoved": removed}


@router.post("/backup")
async def storage_backup(payload: TokenPayload = Depends(require_admin)) -> dict[str, Any]:
    assert payload is not None
    _arm_auto_backup(payload.user_id)
    results = await run_backup(payload.user_id)
    return {"ok": True, "results": results, "backup": _backup_info(payload.user_id)}


@router.get("/backups")
async def storage_backups(payload: TokenPayload = Depends(require_admin)) -> dict[str, Any]:
    assert payload is not None
    index = _read_json(_backup_index_path(payload.user_id), {"entries": []})
    entries = index.get("entries") if isinstance(index, dict) else []
    return {"entries": entries if isinstance(entries, list) else []}
