"""Chiron per-user library metadata + reading positions (fork addition).

The upstream file library (chiron.services.storage.file_library) is a
flat, per-user store with no folders and no reading state. Chiron keeps
both as small per-user JSON sidecars instead of touching upstream schema:

- GET/PUT /api/chiron/library/meta   folder list + file->folder assignments
- GET     /api/chiron/reading        all reading positions {file_id: pos}
- PUT     /api/chiron/reading/{file_id}  save one position (page/cfi/etc.)

Files live under data/users/<user_id>/chiron/.
"""

from __future__ import annotations

import json
import logging
import re
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, Request, UploadFile
from pydantic import BaseModel

from chiron.api.routers.auth import TokenPayload, require_auth
from chiron.api.routers.chiron_privacy import library_guard
from chiron.multi_user.paths import USERS_ROOT

_log = logging.getLogger(__name__)

router = APIRouter(
    prefix="/api/chiron",
    tags=["chiron"],
    dependencies=[Depends(library_guard())],
)


def _user_dir(user_id: str) -> Path:
    safe = "".join(c for c in user_id if c.isalnum() or c in ("-", "_")) or "local"
    d = USERS_ROOT / safe / "chiron"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _read_json(path: Path, default: Any) -> Any:
    try:
        if path.exists():
            return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        pass
    return default


def _write_json(path: Path, data: Any) -> None:
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")


# ── library meta (folders) ────────────────────────────────────────────────

class LibraryMeta(BaseModel):
    folders: list[str] = []
    assignments: dict[str, str] = {}


@router.get("/library/meta")
async def library_meta_get(payload: TokenPayload = Depends(require_auth)) -> dict:
    data = _read_json(_user_dir(payload.user_id) / "library-meta.json",
                      {"folders": [], "assignments": {}})
    return {"folders": data.get("folders", []), "assignments": data.get("assignments", {})}


@router.put("/library/meta")
async def library_meta_put(body: LibraryMeta, payload: TokenPayload = Depends(require_auth)) -> dict:
    folders = sorted({f.strip().strip("/") for f in body.folders if f.strip()})
    assignments = {k: v.strip().strip("/") for k, v in body.assignments.items() if v and v.strip()}
    _write_json(_user_dir(payload.user_id) / "library-meta.json",
                {"folders": folders, "assignments": assignments})
    return {"folders": folders, "assignments": assignments}


# ── reading positions ─────────────────────────────────────────────────────

class ReadingPosition(BaseModel):
    page: int | None = None
    cfi: str | None = None
    fraction: float | None = None
    updated_at: str | None = None


@router.get("/reading")
async def reading_all(payload: TokenPayload = Depends(require_auth)) -> dict:
    return _read_json(_user_dir(payload.user_id) / "reading.json", {})


@router.put("/reading/{file_id}")
async def reading_put(file_id: str, body: ReadingPosition,
                      payload: TokenPayload = Depends(require_auth)) -> dict:
    path = _user_dir(payload.user_id) / "reading.json"
    data = _read_json(path, {})
    data[file_id] = body.model_dump()
    _write_json(path, data)
    return {"ok": True, "file_id": file_id, "position": data[file_id]}


def _ensure_library_kb_at(root: Path) -> None:
    from chiron.knowledge.manager import KnowledgeBaseManager

    (root / "library").mkdir(parents=True, exist_ok=True)
    manager = KnowledgeBaseManager(base_dir=str(root))
    if "library" not in manager.list_knowledge_bases():
        manager.register_knowledge_base("library", "Dokumen dari Library kamu")


def ensure_library_kb(user_id: str, is_admin: bool = False) -> None:
    """Create the account's 'library' knowledge base if it does not exist.

    Chiron's Chat always sends knowledge_bases=['library'], but upstream
    only creates that KB once a document is indexed, so a fresh account's
    chat failed with "Knowledge base 'library' not found". Admins resolve
    KBs from the shared admin root; regular users from their own tree.
    Idempotent and never raises: KB provisioning must not break account
    creation.
    """
    try:
        if is_admin:
            from chiron.multi_user.paths import get_admin_path_service

            _ensure_library_kb_at(get_admin_path_service().get_knowledge_bases_root())
        else:
            safe = "".join(c for c in user_id if c.isalnum() or c in ("-", "_")) or "local"
            _ensure_library_kb_at(USERS_ROOT / safe / "knowledge_bases")
    except Exception:
        pass


def ensure_library_kb_all_users() -> None:
    """Startup sweep: the admin root and every user tree get a 'library' KB."""
    try:
        from chiron.multi_user.paths import get_admin_path_service

        _ensure_library_kb_at(get_admin_path_service().get_knowledge_bases_root())
    except Exception:
        pass
    try:
        for entry in USERS_ROOT.iterdir():
            if entry.is_dir():
                ensure_library_kb(entry.name)
    except Exception:
        pass


# ── library trash (soft delete wired to the knowledge base) ──────────────
#
# The upstream file-library store already soft-deletes, but the plain
# DELETE /files/library/{id} endpoint leaves the mirrored copy inside
# the 'library' knowledge base untouched, so a "deleted" document kept
# grounding Chat answers. These fork endpoints are the delete path the
# Chiron UI uses instead:
#
# - DELETE /api/chiron/library/{id}         move to trash: soft-delete
#   the entry AND remove its document from the KB (raw file + hash
#   record via the knowledge router's own delete path, then drop the
#   KB's stored index versions — the only way its vectors actually
#   stop being retrievable; see _kb_after_doc_removed). Whether the
#   file was a KB member is remembered in library-trash.json so
#   restore can mirror it back.
# - POST   /api/chiron/library/{id}/restore undo the above.
# - DELETE /api/chiron/library/{id}/purge   permanent: hard-delete the
#   entry + file on disk, drop any KB remnant, the folder assignment,
#   and the saved reading position for the file.
# - GET    /api/chiron/library/trash        soft-deleted entries.
#
# KB operations are best effort: a KB problem must never block the
# library operation itself, so every helper swallows its errors and the
# endpoints report what happened in their response payload.

KB_NAME = "library"


def _trash_sidecar_read(user_id: str) -> dict[str, Any]:
    return _read_json(_user_dir(user_id) / "library-trash.json", {})


def _trash_sidecar_write(user_id: str, data: dict[str, Any]) -> None:
    _write_json(_user_dir(user_id) / "library-trash.json", data)


def _kb_doc_present(filename: str) -> bool:
    """True when the user's 'library' KB raw dir holds this filename."""
    try:
        from chiron.api.routers.knowledge import _writable_kb

        manager, resolved, _base = _writable_kb(KB_NAME)
        kb_dir = manager.get_knowledge_base_path(resolved)
        return (kb_dir / "raw" / filename).is_file()
    except Exception:
        return False


async def _kb_remove_doc(filename: str) -> tuple[bool, bool]:
    """Remove one document from the KB. Returns (removed, was_indexed).

    Reuses the knowledge router's own delete path so provider-specific
    cleanup (raw file, hash record, PageIndex document, visual assets)
    matches what a manual KB deletion would do. Never raises.
    """
    try:
        from chiron.api.routers.knowledge import delete_kb_file

        res = await delete_kb_file(KB_NAME, filename)
        return True, bool(res.get("was_indexed"))
    except Exception:
        _log.exception("KB remove failed for %s", filename)
        return False, False


def _kb_after_doc_removed() -> None:
    """Make a KB document removal stick in retrieval. Never raises.

    delete_kb_file drops the raw file and its hash record but not the
    document's vectors: for the llamaindex provider the index is
    versioned by embedding signature only, and the re-index endpoint
    treats an existing signature-matching version as up to date (a
    no-op), so a plain re-index never purges a removed document — Chat
    kept reading trashed files. Dropping the stored index versions
    leaves nothing retrievable; when other raw files remain, the
    re-index scheduled afterwards rebuilds a fresh index from exactly
    those files. (PageIndex removes the document itself inside
    delete_kb_file, so only llamaindex needs this.)
    """
    try:
        import shutil

        from chiron.api.routers.knowledge import _writable_kb
        from chiron.services.rag.index_versioning import (
            kb_versions_dir,
            legacy_storage_dir,
        )

        manager, resolved, _base = _writable_kb(KB_NAME)
        kb_dir = manager.get_knowledge_base_path(resolved)
        meta = _read_json(kb_dir / "metadata.json", {})
        provider = str(meta.get("rag_provider") or "llamaindex").lower()
        if provider != "llamaindex":
            return
        dropped = False
        for child in kb_dir.glob("version-*"):
            if child.is_dir():
                shutil.rmtree(child, ignore_errors=True)
                dropped = True
        for legacy in (kb_versions_dir(kb_dir), legacy_storage_dir(kb_dir)):
            if legacy.is_dir():
                shutil.rmtree(legacy, ignore_errors=True)
                dropped = True
        if dropped:
            _log.info("Dropped stale index versions of KB %s after doc removal", resolved)
        raw = kb_dir / "raw"
        if raw.is_dir() and any(p.is_file() for p in raw.rglob("*")):
            _kb_schedule_reindex()
    except Exception:
        _log.exception("KB post-removal index cleanup failed")


def _kb_schedule_reindex() -> None:
    """Fire-and-forget re-index of the 'library' KB (purges vectors of
    documents whose raw file was removed). Never raises."""

    async def _run() -> None:
        try:
            from starlette.background import BackgroundTasks

            from chiron.api.routers.knowledge import reindex_knowledge_base

            bg = BackgroundTasks()
            # Direct call: the Form() defaults are marker objects, not
            # empty strings — a truthy marker makes the endpoint reject
            # the request as a per-KB LightRAG override. Pass real
            # empty values explicitly.
            await reindex_knowledge_base(
                KB_NAME, bg, indexing_llm="", config_fingerprint="", embedding_model=""
            )
            await bg()
        except Exception:
            _log.exception("KB reindex failed")

    import asyncio

    try:
        asyncio.get_running_loop().create_task(_run())
    except RuntimeError:
        pass


async def _kb_add_doc(entry: dict[str, Any], user_id: str) -> bool:
    """Mirror a library file into the KB through the knowledge
    router's own upload path (indexing runs in background). The bytes
    come through the shared storage layer: local disk for local
    documents, a bucket download staged via the local index cache
    for R2-placed ones. Retries a few times: right after a trash
    move, the re-index worker may still own the KB and reject the
    upload transiently. Never raises."""
    import asyncio
    import io

    from starlette.background import BackgroundTasks
    from starlette.datastructures import Headers, UploadFile

    from chiron.api.routers.chiron_storage import fetch_library_doc_bytes
    from chiron.api.routers.knowledge import upload_files

    data = await fetch_library_doc_bytes(user_id, entry)
    if data is None:
        return False
    for attempt in range(3):
        try:
            upload = UploadFile(
                filename=entry["filename"],
                file=io.BytesIO(data),
                size=len(data),
                headers=Headers({
                    "content-type": entry.get("mime_type") or "application/octet-stream",
                }),
            )
            bg = BackgroundTasks()
            # Direct call: pass the Form() parameters explicitly —
            # their defaults are marker objects, and a non-None marker
            # rag_provider crashes provider validation.
            await upload_files(
                KB_NAME, bg, files=[upload],
                rag_provider=None, rel_paths=None, dest_subdir=None,
                image_analysis=None,
            )
            asyncio.get_running_loop().create_task(bg())
            return True
        except Exception:
            _log.exception("KB add failed for %s (attempt %d)", entry["filename"], attempt + 1)
            if attempt < 2:
                await asyncio.sleep(2)
    return False


@router.get("/library/trash")
async def library_trash_list(payload: TokenPayload = Depends(require_auth)) -> dict:
    from chiron.services.storage import file_library as _fl

    files = await _fl.get_file_library_store().list_deleted_files(limit=200)
    return {"files": files}


@router.delete("/library/{file_id}")
async def library_trash_move(file_id: str, payload: TokenPayload = Depends(require_auth)) -> dict:
    from fastapi import HTTPException

    from chiron.services.storage import file_library as _fl

    store = _fl.get_file_library_store()
    entry = await store.get_file(file_id)
    if entry is None:
        raise HTTPException(status_code=404, detail="File not found")

    kb_member = _kb_doc_present(entry["filename"])
    if not entry.get("is_deleted"):
        await store.delete_file(file_id)
    kb_removed = False
    if kb_member:
        kb_removed, _was_indexed = await _kb_remove_doc(entry["filename"])
        if kb_removed:
            _kb_after_doc_removed()
    sidecar = _trash_sidecar_read(payload.user_id)
    sidecar[file_id] = {"kb_member": kb_member}
    _trash_sidecar_write(payload.user_id, sidecar)
    return {"id": file_id, "deleted": True, "kb_removed": kb_removed}


@router.post("/library/{file_id}/restore")
async def library_trash_restore(file_id: str, payload: TokenPayload = Depends(require_auth)) -> dict:
    from fastapi import HTTPException

    from chiron.services.storage import file_library as _fl

    store = _fl.get_file_library_store()
    entry = await store.get_file(file_id)
    if entry is None or not entry.get("is_deleted"):
        raise HTTPException(status_code=404, detail="File not found in trash")
    try:
        await store.restore_file(file_id)
    except _fl.FileLibraryContentConflict:
        raise HTTPException(
            status_code=409,
            detail="A file with the same content is already active in your library.",
        )
    sidecar = _trash_sidecar_read(payload.user_id)
    info = sidecar.pop(file_id, {})
    _trash_sidecar_write(payload.user_id, sidecar)
    kb_restored = False
    if info.get("kb_member"):
        entry = await store.get_file(file_id) or entry
        kb_restored = await _kb_add_doc(entry, payload.user_id)
    return {"id": file_id, "restored": True, "kb_restored": kb_restored}


@router.delete("/library/{file_id}/purge")
async def library_trash_purge(file_id: str, payload: TokenPayload = Depends(require_auth)) -> dict:
    from fastapi import HTTPException

    from chiron.services.storage import file_library as _fl

    store = _fl.get_file_library_store()
    entry = await store.get_file(file_id)
    if entry is None:
        raise HTTPException(status_code=404, detail="File not found")
    if not entry.get("is_deleted"):
        raise HTTPException(status_code=409, detail="File is not in the trash")

    # KB remnant first (the filename is all the KB side knows).
    kb_removed, _was_indexed = await _kb_remove_doc(entry["filename"])
    if kb_removed:
        _kb_after_doc_removed()

    # Folder assignment + saved reading position die with the file.
    user_dir = _user_dir(payload.user_id)
    meta = _read_json(user_dir / "library-meta.json", {"folders": [], "assignments": {}})
    if isinstance(meta.get("assignments"), dict) and file_id in meta["assignments"]:
        del meta["assignments"][file_id]
        _write_json(user_dir / "library-meta.json", meta)
    reading = _read_json(user_dir / "reading.json", {})
    if isinstance(reading, dict) and file_id in reading:
        del reading[file_id]
        _write_json(user_dir / "reading.json", reading)

    sidecar = _trash_sidecar_read(payload.user_id)
    if file_id in sidecar:
        del sidecar[file_id]
        _trash_sidecar_write(payload.user_id, sidecar)

    # R2-placed documents: drop the bucket object with the entry
    # (best effort — the registry entry goes either way).
    try:
        from chiron.api.routers.chiron_storage import delete_library_doc_object

        await delete_library_doc_object(payload.user_id, file_id)
    except Exception:
        _log.exception("R2 object delete failed for purged file %s", file_id)

    drop_cached_cover(payload.user_id, file_id)
    await store.hard_delete_file(file_id)
    return {"id": file_id, "purged": True, "kb_removed": kb_removed}


# ── ingest + content through the shared storage layer ────────────────
#
# Manual uploads join OpenAlex downloads on ONE ingest path: bytes
# enter the file-library store, the storage layer decides where the
# durable copy lives (the user's R2 bucket when configured and
# healthy, local disk otherwise), and the document mirrors into the
# 'library' KB. Reads go through /library/{id}/content, which serves
# local files directly (FileResponse, Range-capable) and relays R2
# objects as a Range stream — pre-layer local documents are
# unaffected (dual location, no forced migration).

@router.post("/library/upload")
async def library_upload(
    file: UploadFile = File(...), payload: TokenPayload = Depends(require_auth)
) -> dict:
    from chiron.services.storage import file_library as _fl

    data = await file.read()
    store = _fl.get_file_library_store()
    entry = await store.add_file(
        data=data, filename=file.filename or "file",
        mime_type=file.content_type or "",
    )
    mode = "local"
    try:
        from chiron.api.routers.chiron_storage import place_library_doc

        mode = await place_library_doc(payload.user_id, entry, data)
    except Exception:
        _log.exception("Storage placement failed for upload %s", entry.get("id"))
    kb_added = False
    try:
        kb_added = await _kb_add_doc(entry, payload.user_id)
    except Exception:
        _log.exception("KB mirror failed for upload %s", entry.get("id"))
    cover_url = ""
    mime = file.content_type or ""
    if _cover_renderable(mime, entry.get("filename") or ""):
        if await ensure_cover_cached(
            payload.user_id, entry["id"], data, mime,
            entry.get("filename") or "",
        ):
            cover_url = cover_url_for(entry["id"])
    return {**entry, "storage": mode, "kb_added": kb_added,
            "cover_url": cover_url}


@router.get("/library/{file_id}/content")
async def library_content(
    file_id: str, request: Request, download: int = 0,
    payload: TokenPayload = Depends(require_auth),
) -> Any:
    from fastapi import HTTPException
    from fastapi.responses import FileResponse

    from chiron.services.storage import file_library as _fl

    store = _fl.get_file_library_store()
    entry = await store.get_file(file_id)
    if entry is None or entry.get("is_deleted"):
        raise HTTPException(status_code=404, detail="File not found")
    from chiron.api.routers.chiron_storage import doc_location, stream_library_doc

    if doc_location(payload.user_id, file_id) is not None:
        resp = await stream_library_doc(
            payload.user_id, entry, request.headers.get("range")
        )
        if download:
            resp.headers["content-disposition"] = (
                f'attachment; filename="{entry.get("filename") or "file"}"'
            )
        return resp
    path = store.resolve_path(file_id)
    if path is None:
        raise HTTPException(status_code=404, detail="File not found")
    return FileResponse(
        path,
        media_type=entry.get("mime_type") or "application/octet-stream",
        filename=entry.get("filename") if download else None,
        content_disposition_type="attachment" if download else "inline",
    )


# ── library covers ────────────────────────────────────────────────────────
#
# Every Library item can show a cover. Sourced downloads (Cari Buku)
# store the source's cover_url in the refs sidecar; journal papers and
# uploads without a source cover get a locally rendered thumbnail
# (first PDF page, or the EPUB's embedded cover image) generated ONCE
# at ingest and cached on disk under chiron/library-covers/. Items
# downloaded before covers existed are backfilled lazily: the refs
# read derives a source cover from the stored book_key (no book
# re-download), and GET /library/{id}/cover renders + caches the
# thumbnail on first request for PDFs/EPUBs that still have none.
# A failed render writes a 24 h "miss" marker so opening the Library
# never re-renders a broken file on every visit; the client falls
# back to a generated title/author cover on any 404.

_COVER_MAX_SOURCE_BYTES = 96 * 1024 * 1024
_COVER_MISS_TTL_SECONDS = 24 * 3600
_COVER_WIDTH = 320


def cover_url_for(file_id: str) -> str:
    return f"/api/chiron/library/{file_id}/cover"


def _cover_dir(user_id: str, create: bool = False) -> Path:
    d = _user_dir(user_id) / "library-covers"
    if create:
        d.mkdir(parents=True, exist_ok=True)
    return d


def cover_cache_path(user_id: str, file_id: str) -> Path:
    safe = "".join(c for c in file_id if c.isalnum() or c in ("-", "_")) or "cover"
    return _cover_dir(user_id) / f"{safe}.jpg"


def _cover_miss_path(user_id: str, file_id: str) -> Path:
    return cover_cache_path(user_id, file_id).with_suffix(".miss")


def derive_source_cover_url(ref: dict[str, Any]) -> str:
    """Source cover URL derivable from a stored book_key alone, so
    books downloaded before covers were stored can be backfilled
    from their origin reference without re-downloading the book.
    Gutenberg serves a predictable cover path; Open Library items
    and Internet Archive items share the Archive's image service.
    The client falls back gracefully when a derived URL 404s (some
    Gutenberg books have no cover image)."""
    book_key = str(ref.get("book_key") or "")
    source, _, ident = book_key.partition(":")
    if source == "gutenberg" and ident.isdigit():
        return (
            f"https://www.gutenberg.org/cache/epub/{ident}"
            f"/pg{ident}.cover.medium.jpg"
        )
    if source in ("openlibrary", "archive") and re.fullmatch(
        r"[A-Za-z0-9._\-]+", ident or ""
    ):
        return f"https://archive.org/services/img/{ident}"
    return ""


def _cover_renderable(mime: str, filename: str) -> bool:
    name = (filename or "").lower()
    return (
        mime == "application/pdf"
        or "epub" in mime
        or mime.startswith("image/")
        or name.endswith((".pdf", ".epub"))
    )


def _pdf_cover_bytes(data: bytes) -> bytes | None:
    import pymupdf

    with pymupdf.open(stream=data, filetype="pdf") as doc:
        if doc.needs_pass or doc.page_count < 1:
            return None
        page = doc[0]
        rect = page.rect
        if rect.width <= 0 or rect.height <= 0:
            return None
        zoom = max(0.2, min(2.0, _COVER_WIDTH / rect.width))
        pixmap = page.get_pixmap(
            matrix=pymupdf.Matrix(zoom, zoom), alpha=False
        )
        if pixmap.width < 8 or pixmap.height < 8:
            return None
        return pixmap.tobytes("jpeg", jpg_quality=80)


def _image_cover_bytes(data: bytes) -> bytes | None:
    import io

    from PIL import Image

    with Image.open(io.BytesIO(data)) as img:
        img.load()
        if img.mode in ("RGBA", "LA", "P"):
            img = img.convert("RGBA")
            background = Image.new("RGB", img.size, (255, 255, 255))
            background.paste(img, mask=img.split()[-1])
            img = background
        else:
            img = img.convert("RGB")
        img.thumbnail((_COVER_WIDTH, 480))
        out = io.BytesIO()
        img.save(out, "JPEG", quality=82)
        return out.getvalue()


def _epub_cover_bytes(data: bytes) -> bytes | None:
    """The EPUB's declared cover image (OPF meta/item properties),
    else the most cover-like image member. Member sizes are capped
    so a hostile archive cannot expand without bound."""
    import io
    import posixpath
    import zipfile
    from urllib.parse import unquote
    from xml.etree import ElementTree

    max_member = 8 * 1024 * 1024
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        infos = {i.filename: i for i in zf.infolist() if not i.is_dir()}
        if len(infos) > 4000:
            return None
        by_lower = {name.lower(): name for name in infos}

        def read(name: str) -> bytes | None:
            info = infos.get(name)
            if info is None or info.file_size > max_member:
                return None
            return zf.read(name)

        cover_name: str | None = None
        container = read(by_lower.get("meta-inf/container.xml", ""))
        opf_name = ""
        if container:
            try:
                root_el = ElementTree.fromstring(container)
                for el in root_el.iter():
                    if el.tag.rsplit("}", 1)[-1] == "rootfile":
                        opf_name = el.get("full-path") or ""
                        break
            except Exception:
                opf_name = ""
        opf_bytes = read(opf_name) if opf_name else None
        if opf_bytes:
            try:
                opf = ElementTree.fromstring(opf_bytes)
                items: dict[str, tuple[str, str]] = {}
                cover_id = ""
                for el in opf.iter():
                    tag = el.tag.rsplit("}", 1)[-1]
                    if tag == "item":
                        items[el.get("id") or ""] = (
                            el.get("href") or "",
                            el.get("properties") or "",
                        )
                    elif tag == "meta" and (el.get("name") or "") == "cover":
                        cover_id = el.get("content") or ""
                href = ""
                if cover_id and cover_id in items:
                    href = items[cover_id][0]
                if not href:
                    for item_href, props in items.values():
                        if "cover-image" in props.split():
                            href = item_href
                            break
                if href:
                    base = posixpath.dirname(opf_name)
                    joined = posixpath.normpath(
                        posixpath.join(base, unquote(href))
                    )
                    cover_name = infos.get(joined) and joined or by_lower.get(
                        joined.lower()
                    )
            except Exception:
                cover_name = None
        if not cover_name:
            images = [
                i for i in infos.values()
                if i.filename.lower().endswith(
                    (".jpg", ".jpeg", ".png", ".webp")
                )
                and 1024 < i.file_size <= max_member
            ]
            named = [i for i in images if "cover" in i.filename.lower()]
            pool = named or images
            if pool:
                cover_name = max(pool, key=lambda i: i.file_size).filename
        if not cover_name:
            return None
        raw = read(cover_name)
        return _image_cover_bytes(raw) if raw else None


def render_cover_bytes(data: bytes, mime: str, filename: str) -> bytes | None:
    """One cover JPEG from document bytes, or None. Never raises:
    a cover is decoration and must not break ingest or listing."""
    try:
        if not data or len(data) > _COVER_MAX_SOURCE_BYTES:
            return None
        name = (filename or "").lower()
        if mime == "application/pdf" or name.endswith(".pdf"):
            return _pdf_cover_bytes(data)
        if "epub" in mime or name.endswith(".epub"):
            return _epub_cover_bytes(data)
        if mime.startswith("image/"):
            return _image_cover_bytes(data)
    except Exception:
        _log.warning("Cover render failed for %s", filename, exc_info=True)
    return None


async def ensure_cover_cached(
    user_id: str, file_id: str, data: bytes, mime: str, filename: str
) -> bool:
    """Render + cache the cover thumbnail once. True when a cached
    cover exists afterwards. Never raises."""
    import asyncio

    path = cover_cache_path(user_id, file_id)
    try:
        if path.is_file() and path.stat().st_size > 0:
            return True
        rendered = await asyncio.to_thread(
            render_cover_bytes, data, mime, filename
        )
        if not rendered:
            return False
        _cover_dir(user_id, create=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_bytes(rendered)
        tmp.replace(path)
        _cover_miss_path(user_id, file_id).unlink(missing_ok=True)
        return True
    except Exception:
        _log.exception("Cover cache write failed for %s", file_id)
        return False


def drop_cached_cover(user_id: str, file_id: str) -> None:
    try:
        cover_cache_path(user_id, file_id).unlink(missing_ok=True)
        _cover_miss_path(user_id, file_id).unlink(missing_ok=True)
    except Exception:
        pass


def _backfill_ref_cover(user_id: str, file_id: str) -> None:
    """Record the local cover in the refs sidecar after a lazy
    render, touching only the cover_url metadata field."""
    try:
        path = _user_dir(user_id) / "library-refs.json"
        refs = _read_json(path, {})
        if not isinstance(refs, dict):
            return
        ref = refs.get(file_id)
        if isinstance(ref, dict) and not str(ref.get("cover_url") or ""):
            ref["cover_url"] = cover_url_for(file_id)
            _write_json(path, refs)
    except Exception:
        _log.exception("Cover backfill failed for %s", file_id)


@router.get("/library/{file_id}/cover")
async def library_cover(
    file_id: str, request: Request,
    payload: TokenPayload = Depends(require_auth),
) -> Any:
    """Cached cover thumbnail for one Library item. Renders and
    caches on first request (old downloads, journal PDFs); later
    requests are a plain file serve with cache headers."""
    import asyncio
    import time

    from fastapi import HTTPException
    from fastapi.responses import FileResponse

    from chiron.services.storage import file_library as _fl

    store = _fl.get_file_library_store()
    entry = await store.get_file(file_id)
    if entry is None or entry.get("is_deleted"):
        raise HTTPException(status_code=404, detail="File not found")
    path = cover_cache_path(payload.user_id, file_id)
    if not (path.is_file() and path.stat().st_size > 0):
        miss = _cover_miss_path(payload.user_id, file_id)
        if miss.is_file() and time.time() - miss.stat().st_mtime < _COVER_MISS_TTL_SECONDS:
            raise HTTPException(status_code=404, detail="No cover")
        mime = str(entry.get("mime_type") or "")
        filename = str(entry.get("filename") or "")
        if not _cover_renderable(mime, filename) or int(
            entry.get("size_bytes") or 0
        ) > _COVER_MAX_SOURCE_BYTES:
            raise HTTPException(status_code=404, detail="No cover")
        data: bytes | None = None
        local = store.resolve_path(file_id)
        if local is not None and Path(local).is_file():
            data = await asyncio.to_thread(Path(local).read_bytes)
        else:
            from chiron.api.routers.chiron_storage import (
                fetch_library_doc_bytes,
            )

            data = await fetch_library_doc_bytes(payload.user_id, entry)
        ok = bool(data) and await ensure_cover_cached(
            payload.user_id, file_id, data or b"", mime, filename
        )
        if not ok:
            try:
                _cover_dir(payload.user_id, create=True)
                miss.write_text(str(int(time.time())), encoding="utf-8")
            except Exception:
                pass
            raise HTTPException(status_code=404, detail="No cover")
        _backfill_ref_cover(payload.user_id, file_id)
    stat = path.stat()
    etag = f'"{stat.st_size}-{int(stat.st_mtime)}"'
    headers = {
        "Cache-Control": "private, max-age=86400",
        "ETag": etag,
    }
    if request.headers.get("if-none-match") == etag:
        from fastapi.responses import Response

        return Response(status_code=304, headers=headers)
    return FileResponse(path, media_type="image/jpeg", headers=headers)
