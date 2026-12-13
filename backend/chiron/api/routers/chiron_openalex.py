"""Chiron OpenAlex journal search + library ingest (fork addition).

The Library window gets a "Cari Jurnal" (journal search) mode backed by
the OpenAlex scholarly catalog (https://api.openalex.org; the app
identifies itself with a polite-pool mailto and, when the server has
a registered key in env OPENALEX_API_KEY, sends it as api_key so the
quota is ours instead of the shared keyless per-IP budget). Actions:

- GET  /api/chiron/openalex/search   proxy + normalize OpenAlex works
  (keyword/title search, year range + open-access filters, paging).
- POST /api/chiron/openalex/download fetch a work server-side, take the
  PDF URL ONLY from that fresh OpenAlex record's official open-access
  location, download the PDF, and ingest it through the exact same
  path as a manual upload (file-library store + mirror into the
  'library' knowledge base). Paywalled works are never fetched from
  anywhere else — there is no other download source.
- POST /api/chiron/openalex/save-reference for works without an OA PDF:
  store a small markdown note (metadata + reconstructed abstract + DOI
  link) in the Library instead, so Chat can still find the reference.

Reference metadata (source, OpenAlex id, DOI, authors, year, venue,
volume/issue/pages) lives in a per-user sidecar
``data/users/<uid>/chiron/library-refs.json`` keyed by library file id;
it powers the dedupe check ("Sudah ada") and the citation formatter in
the client. Sidecar entries whose file is gone are pruned on read.
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import time
from typing import Any

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from chiron.api.routers.auth import TokenPayload, require_auth
from chiron.api.routers.chiron_library import (
    _kb_add_doc,
    _read_json,
    _user_dir,
    _write_json,
    cover_cache_path,
    cover_url_for,
    derive_source_cover_url,
    ensure_cover_cached,
)
from chiron.api.routers.chiron_privacy import library_guard

_log = logging.getLogger(__name__)

router = APIRouter(
    prefix="/api/chiron/openalex",
    tags=["chiron"],
    dependencies=[Depends(library_guard())],
)

# ── Download progress registry (Job 9) ────────────────────────────
# The /download endpoint streams the PDF in chunks; this in-memory
# per-user registry records bytes received / total (from the source's
# Content-Length when it sends one) so the Library window can show
# HONEST progress: a percent only when the total is known, otherwise
# running bytes with an indeterminate bar. Finished records are kept
# for two minutes so the panel can show done/failed states.
_downloads: dict[str, dict[str, dict[str, Any]]] = {}
_DL_KEEP_SECONDS = 120.0


def _dl_start(user_id: str, key: str, title: str) -> None:
    _downloads.setdefault(user_id, {})[key] = {
        "id": key,
        "title": title,
        "received": 0,
        "total": None,
        "status": "downloading",
        "error": "",
        "started_at": time.time(),
        "finished_at": None,
    }


def _dl_progress(user_id: str, key: str, received: int, total: int | None) -> None:
    rec = _downloads.get(user_id, {}).get(key)
    if rec is not None:
        rec["received"] = received
        rec["total"] = total


def _dl_finish(user_id: str, key: str, status: str, error: str = "") -> None:
    rec = _downloads.get(user_id, {}).get(key)
    if rec is not None:
        rec["status"] = status
        rec["error"] = error
        rec["finished_at"] = time.time()


@router.get("/downloads")
async def openalex_downloads(
    payload: TokenPayload = Depends(require_auth),
) -> dict[str, Any]:
    now = time.time()
    mine = _downloads.get(payload.user_id, {})
    for key in [k for k, r in mine.items()
                if r["status"] != "downloading"
                and r.get("finished_at") and now - r["finished_at"] > _DL_KEEP_SECONDS]:
        mine.pop(key, None)
    items = sorted(mine.values(), key=lambda r: r["started_at"], reverse=True)
    return {"downloads": items[:10]}


OPENALEX_BASE = "https://api.openalex.org"
# Polite-pool identification for the keyless OpenAlex API. Installers
# can set OPENALEX_MAILTO to their own contact address.
OPENALEX_MAILTO = os.environ.get("OPENALEX_MAILTO", "chiron@example.com")
_USER_AGENT = f"Chiron/0.1.0 (mailto:{OPENALEX_MAILTO})"
_SELECT = (
    "id,doi,title,publication_year,authorships,primary_location,"
    "best_oa_location,locations,open_access,biblio,cited_by_count,type,"
    "abstract_inverted_index"
)
MAX_PDF_BYTES = 64 * 1024 * 1024
_SEARCH_TIMEOUT = 25.0
_PDF_TIMEOUT = 120.0
# One publisher host can stall or refuse while its mirror works
# (e.g. IOP's own PDF endpoint hangs but the arXiv mirror answers),
# so each candidate URL gets its own read budget.
_PER_URL_READ_TIMEOUT = 30.0

# TLS context trusting the OS certificate store. httpx's default
# (certifi) does not include this host's egress-proxy CA, so PDF
# hosts reached through the egress MITM fail there; the OS store
# (which curl also uses) does include it, and still trusts the
# public roots for hosts that are passed through unmodified.
import ssl as _ssl

_SSL_CONTEXT = _ssl.create_default_context()


# ── OpenAlex access ───────────────────────────────────────────────────────

def _openalex_base() -> str:
    import os

    return os.environ.get("CHIRON_OPENALEX_BASE", OPENALEX_BASE).rstrip("/")


async def _openalex_get(path: str, params: dict[str, Any]) -> dict[str, Any]:
    """One GET against OpenAlex with honest error mapping.

    A 429 from OpenAlex (shared keyless daily budget exhausted) is
    passed through as 429 so the client can say "try again later"
    instead of showing a generic failure.
    """
    q = dict(params)
    q["mailto"] = OPENALEX_MAILTO
    # Registered API key (env OPENALEX_API_KEY, loaded from the unit's
    # EnvironmentFile) moves the quota off the shared keyless per-IP
    # budget. Keyless still works as fallback when the env is empty.
    # The key value is a credential: never logged, never returned.
    import os as _os

    _api_key = (_os.environ.get("OPENALEX_API_KEY") or "").strip()
    if _api_key:
        q["api_key"] = _api_key
    try:
        async with httpx.AsyncClient(
            timeout=_SEARCH_TIMEOUT, follow_redirects=True,
            verify=_SSL_CONTEXT, headers={"User-Agent": _USER_AGENT},
        ) as client:
            resp = await client.get(f"{_openalex_base()}{path}", params=q)
    except httpx.HTTPError as exc:
        _log.warning("OpenAlex request failed: %s", exc)
        raise HTTPException(status_code=502, detail="OpenAlex tidak terjangkau") from exc
    if resp.status_code == 403 and "not_activated" in resp.text:
        # The registered key is being sent (proof of installation) but
        # the user has not clicked OpenAlex's activation link yet.
        raise HTTPException(
            status_code=403,
            detail="Kunci OpenAlex terpasang tapi belum diaktivasi; klik tautan aktivasi di email OpenAlex dulu",
        )
    if resp.status_code == 429:
        raise HTTPException(
            status_code=429,
            detail="OpenAlex sedang membatasi permintaan (kuota harian bersama habis); coba lagi nanti",
        )
    if resp.status_code == 404:
        raise HTTPException(status_code=404, detail="Karya tidak ditemukan di OpenAlex")
    if resp.status_code >= 400:
        _log.warning("OpenAlex %s -> %s", path, resp.status_code)
        raise HTTPException(status_code=502, detail="OpenAlex membalas dengan error")
    try:
        return resp.json()
    except ValueError as exc:
        raise HTTPException(status_code=502, detail="Jawaban OpenAlex tidak valid") from exc


def _strip_prefix(value: str | None, prefix: str) -> str:
    v = (value or "").strip()
    return v[len(prefix):] if v.startswith(prefix) else v


def reconstruct_abstract(inverted: Any) -> str:
    """OpenAlex stores abstracts as {word: [positions]}; rebuild text."""
    if not isinstance(inverted, dict) or not inverted:
        return ""
    placed: list[tuple[int, str]] = []
    for word, positions in inverted.items():
        if isinstance(positions, list):
            for pos in positions:
                if isinstance(pos, int):
                    placed.append((pos, str(word)))
    placed.sort(key=lambda p: p[0])
    return " ".join(word for _pos, word in placed)


def _oa_pdf_urls(work: dict[str, Any]) -> list[str]:
    """All candidate PDF URLs in priority order, deduplicated:
    best OA location first, then every location OpenAlex marks with
    a PDF, then the primary location. A work whose publisher host
    stalls or refuses can still be fetched from a mirror (arXiv,
    PMC, a university repository)."""
    urls: list[str] = []
    best = work.get("best_oa_location") or {}
    if isinstance(best, dict) and best.get("pdf_url"):
        urls.append(str(best["pdf_url"]))
    for loc in work.get("locations") or []:
        if isinstance(loc, dict) and loc.get("pdf_url"):
            urls.append(str(loc["pdf_url"]))
    primary = work.get("primary_location") or {}
    if isinstance(primary, dict) and primary.get("pdf_url"):
        urls.append(str(primary["pdf_url"]))
    seen: set[str] = set()
    out: list[str] = []
    for url in urls:
        if url not in seen:
            seen.add(url)
            out.append(url)
    return out


def _oa_pdf_url(work: dict[str, Any]) -> str:
    """The official OA PDF URL of a work, or "" — best OA location
    first, then any location OpenAlex itself marks with a PDF."""
    urls = _oa_pdf_urls(work)
    return urls[0] if urls else ""


def normalize_work(work: dict[str, Any]) -> dict[str, Any]:
    """One OpenAlex work -> the compact shape the client uses for both
    result cards and citation formatting. Missing fields degrade to
    empty values; nothing is invented."""
    biblio = work.get("biblio") or {}
    first = str(biblio.get("first_page") or "")
    last = str(biblio.get("last_page") or "")
    pages = f"{first}-{last}" if first and last and first != last else first
    authors = []
    for a in work.get("authorships") or []:
        if isinstance(a, dict):
            name = ((a.get("author") or {}).get("display_name") or "").strip()
            if name:
                authors.append(name)
    venue = ""
    for loc_key in ("primary_location", "best_oa_location"):
        loc = work.get(loc_key) or {}
        src = (loc.get("source") or {}) if isinstance(loc, dict) else {}
        if src.get("display_name"):
            venue = str(src["display_name"])
            break
    oa = work.get("open_access") or {}
    return {
        "source": "OpenAlex",
        "openalex_id": _strip_prefix(work.get("id"), "https://openalex.org/"),
        "doi": _strip_prefix(work.get("doi"), "https://doi.org/"),
        "title": str(work.get("title") or work.get("display_name") or ""),
        "authors": authors,
        "year": work.get("publication_year"),
        "venue": venue,
        "volume": str(biblio.get("volume") or ""),
        "issue": str(biblio.get("issue") or ""),
        "pages": pages,
        "type": str(work.get("type") or ""),
        "cited_by_count": int(work.get("cited_by_count") or 0),
        "is_oa": bool(oa.get("is_oa")),
        "has_pdf": bool(_oa_pdf_url(work)),
        # OpenAlex carries no cover art; the journal PDF's first
        # page becomes the cover thumbnail at ingest instead.
        "cover_url": "", 
        "abstract": reconstruct_abstract(work.get("abstract_inverted_index")),
    }


# ── reference metadata sidecar ────────────────────────────────────────────

def _refs_path(user_id: str):
    return _user_dir(user_id) / "library-refs.json"


def _refs_read(user_id: str) -> dict[str, Any]:
    data = _read_json(_refs_path(user_id), {})
    return data if isinstance(data, dict) else {}


def _refs_write(user_id: str, data: dict[str, Any]) -> None:
    _write_json(_refs_path(user_id), data)


async def _refs_pruned(user_id: str) -> dict[str, Any]:
    """Refs whose library file is still active; dead entries pruned."""
    from chiron.services.storage import file_library as _fl

    refs = _refs_read(user_id)
    if not refs:
        return {}
    store = _fl.get_file_library_store()
    alive: dict[str, Any] = {}
    changed = False
    for file_id, ref in refs.items():
        entry = await store.get_file(file_id)
        if entry is not None and not entry.get("is_deleted"):
            alive[file_id] = ref
        else:
            changed = True
    # Backfill covers for items downloaded before cover_url was
    # stored: derive the source cover from the book_key reference
    # (metadata only, the book itself is never re-downloaded), or
    # point at an already-rendered local thumbnail. Written once;
    # later reads see cover_url and skip this entirely.
    for file_id, ref in alive.items():
        if isinstance(ref, dict) and not str(ref.get("cover_url") or ""):
            derived = derive_source_cover_url(ref) or (
                cover_url_for(file_id)
                if cover_cache_path(user_id, file_id).is_file()
                else ""
            )
            if derived:
                ref["cover_url"] = derived
                changed = True
    if changed:
        _refs_write(user_id, alive)
    return alive


async def _dedupe_index(user_id: str) -> dict[str, str]:
    """openalex_id / doi(lowercase) -> library file id, active only."""
    refs = await _refs_pruned(user_id)
    index: dict[str, str] = {}
    for file_id, ref in refs.items():
        if not isinstance(ref, dict):
            continue
        oid = str(ref.get("openalex_id") or "")
        doi = str(ref.get("doi") or "").lower()
        if oid:
            index[f"oa:{oid}"] = file_id
        if doi:
            index[f"doi:{doi}"] = file_id
    return index


def _work_key(openalex_id: str, doi: str) -> list[str]:
    keys = []
    if openalex_id:
        keys.append(f"oa:{openalex_id}")
    if doi:
        keys.append(f"doi:{doi.lower()}")
    return keys


# ── search ────────────────────────────────────────────────────────────────

@router.get("/search")
async def openalex_search(
    payload: TokenPayload = Depends(require_auth),
    q: str = Query(..., min_length=1, max_length=300),
    year_from: int | None = Query(None, ge=1000, le=2100),
    year_to: int | None = Query(None, ge=1000, le=2100),
    oa_only: bool = False,
    page: int = Query(1, ge=1, le=200),
    per_page: int = Query(10, ge=1, le=25),
) -> dict[str, Any]:
    filters = []
    if year_from:
        filters.append(f"from_publication_date:{year_from}-01-01")
    if year_to:
        filters.append(f"to_publication_date:{year_to}-12-31")
    if oa_only:
        filters.append("open_access.is_oa:true")
    params: dict[str, Any] = {
        "search": q,
        "page": page,
        "per-page": per_page,
        "select": _SELECT,
    }
    if filters:
        params["filter"] = ",".join(filters)
    data = await _openalex_get("/works", params)
    index = await _dedupe_index(payload.user_id)
    results = []
    for raw in data.get("results") or []:
        if not isinstance(raw, dict):
            continue
        work = normalize_work(raw)
        hit = None
        for key in _work_key(work["openalex_id"], work["doi"]):
            if key in index:
                hit = index[key]
                break
        work["in_library"] = hit is not None
        work["library_file_id"] = hit
        results.append(work)
    meta = data.get("meta") or {}
    return {
        "results": results,
        "total": int(meta.get("count") or 0),
        "page": page,
        "per_page": per_page,
    }


# ── ingest ────────────────────────────────────────────────────────────────

class WorkBody(BaseModel):
    openalex_id: str


def _parse_work_id(raw: str) -> str:
    wid = _strip_prefix(raw.strip(), "https://openalex.org/")
    if not re.fullmatch(r"W\d+", wid):
        raise HTTPException(status_code=422, detail="ID OpenAlex tidak valid")
    return wid


async def _fetch_work(openalex_id: str) -> dict[str, Any]:
    data = await _openalex_get(f"/works/{openalex_id}", {"select": _SELECT})
    if not isinstance(data, dict) or not data.get("id"):
        raise HTTPException(status_code=404, detail="Karya tidak ditemukan di OpenAlex")
    return data


def _slug_filename(title: str, fallback: str) -> str:
    slug = re.sub(r"[^\w\s.-]+", "", title, flags=re.UNICODE)
    slug = re.sub(r"\s+", " ", slug).strip(" .")
    if len(slug) > 110:
        slug = slug[:110].rstrip()
    return slug or fallback


async def _unique_filename(store: Any, filename: str, openalex_id: str) -> str:
    """The KB mirrors library files keyed by filename, so a name that
    is already taken by different content gets an id suffix."""
    try:
        existing = await store.list_files(limit=500)
    except Exception:
        return filename
    names = {str(e.get("filename") or "") for e in existing if not e.get("is_deleted")}
    if filename not in names:
        return filename
    stem, dot, ext = filename.rpartition(".")
    return f"{stem} [{openalex_id}]{dot}{ext}" if dot else f"{filename} [{openalex_id}]"


async def _ingest(
    payload: TokenPayload, data: bytes, filename: str, mime: str,
    ref: dict[str, Any],
) -> dict[str, Any]:
    """Store bytes in the file library, record the reference metadata,
    and mirror into the 'library' KB — the manual-upload path."""
    from chiron.services.storage import file_library as _fl

    store = _fl.get_file_library_store()
    entry = await store.add_file(data=data, filename=filename, mime_type=mime)
    # Through the shared storage layer, exactly like a manual upload:
    # with a healthy R2 config the durable copy moves to the bucket
    # (and the KB mirror below then reads it back through the layer).
    try:
        from chiron.api.routers.chiron_storage import place_library_doc

        await place_library_doc(payload.user_id, entry, data)
    except Exception:
        _log.exception("Storage placement failed for OpenAlex ingest %s", filename)
    # Cover: keep the source cover when the ref carries one (Cari
    # Buku); otherwise render the thumbnail once from the bytes
    # already in memory (journal PDF first page, EPUB cover image)
    # and cache it, so opening the Library never pays for it.
    ref = dict(ref)
    if not str(ref.get("cover_url") or "") and mime in (
        "application/pdf", "application/epub+zip",
    ):
        if await ensure_cover_cached(
            payload.user_id, entry["id"], data, mime, filename
        ):
            ref["cover_url"] = cover_url_for(entry["id"])
    refs = _refs_read(payload.user_id)
    already_ref = entry["id"] in refs
    if not already_ref:
        refs[entry["id"]] = ref
        _refs_write(payload.user_id, refs)
    elif str(ref.get("cover_url") or ""):
        existing = refs.get(entry["id"])
        if isinstance(existing, dict) and not str(
            existing.get("cover_url") or ""
        ):
            existing["cover_url"] = ref["cover_url"]
            _refs_write(payload.user_id, refs)
    kb_added = False
    if not already_ref:
        try:
            kb_added = await _kb_add_doc(entry, payload.user_id)
        except Exception:
            _log.exception("KB mirror failed for OpenAlex ingest %s", filename)
    return {"entry": entry, "ref": ref, "kb_added": kb_added, "already": already_ref}


async def _existing_result(payload: TokenPayload, file_id: str) -> dict[str, Any] | None:
    from chiron.services.storage import file_library as _fl

    store = _fl.get_file_library_store()
    entry = await store.get_file(file_id)
    if entry is None or entry.get("is_deleted"):
        return None
    refs = _refs_read(payload.user_id)
    return {"entry": entry, "ref": refs.get(file_id) or {}, "kb_added": False, "already": True}


@router.post("/download")
async def openalex_download(
    body: WorkBody, payload: TokenPayload = Depends(require_auth),
) -> dict[str, Any]:
    openalex_id = _parse_work_id(body.openalex_id)
    index = await _dedupe_index(payload.user_id)
    if f"oa:{openalex_id}" in index:
        found = await _existing_result(payload, index[f"oa:{openalex_id}"])
        if found is not None:
            return found
    work = await _fetch_work(openalex_id)
    norm = normalize_work(work)
    for key in _work_key(norm["openalex_id"], norm["doi"]):
        if key in index:
            found = await _existing_result(payload, index[key])
            if found is not None:
                return found
    pdf_urls = _oa_pdf_urls(work)
    if not pdf_urls:
        raise HTTPException(
            status_code=422,
            detail="Karya ini tidak punya PDF open access resmi; simpan sebagai referensi saja",
        )
    # Download the PDF from the official OA locations OpenAlex
    # reports, reporting byte progress to the registry as chunks
    # arrive. Candidates are tried in order: a publisher host that
    # stalls, refuses, or serves a non-PDF falls through to the next
    # mirror instead of failing the whole download. Each URL gets
    # its own read budget so one dead host cannot eat the whole
    # timeout; TLS uses the OS store (see _SSL_CONTEXT). A transient
    # transport failure (timeout, dropped connection) is retried
    # ONCE per URL before moving on — the 19:40-19:53 WIB log shows
    # several single-candidate works dying exactly that way
    # (ReadTimeout, RemoteProtocolError) while a later retry of a
    # different work from the same session succeeded. Failures name
    # the host and the reason, so the toast says which publisher
    # refused instead of a bare "failed".
    _dl_start(payload.user_id, openalex_id, norm["title"] or openalex_id)
    try:
        data: bytes | None = None
        last_error = "Unduhan PDF gagal"
        for pdf_url in pdf_urls:
            host = httpx.URL(pdf_url).host or pdf_url
            chunks: list[bytes] = []
            size = 0
            for attempt in (1, 2):
                chunks = []
                size = 0
                try:
                    async with httpx.AsyncClient(
                        timeout=httpx.Timeout(
                            _PDF_TIMEOUT, connect=15.0,
                            read=_PER_URL_READ_TIMEOUT,
                        ),
                        follow_redirects=True, verify=_SSL_CONTEXT,
                        headers={
                            "User-Agent": _USER_AGENT,
                            "Accept": "application/pdf, */*",
                        },
                    ) as client:
                        async with client.stream("GET", pdf_url) as resp:
                            if resp.status_code >= 400:
                                last_error = (
                                    f"Sumber PDF ({host}) menolak "
                                    f"unduhan ({resp.status_code})"
                                )
                                _log.warning(
                                    "OA PDF %s -> %s", pdf_url, resp.status_code
                                )
                                break
                            total_hdr = resp.headers.get("content-length")
                            total = (
                                int(total_hdr)
                                if total_hdr and total_hdr.isdigit()
                                else None
                            )
                            async for chunk in resp.aiter_bytes(65536):
                                size += len(chunk)
                                if size > MAX_PDF_BYTES:
                                    last_error = "PDF terlalu besar (maks 64 MB)"
                                    chunks = []
                                    break
                                chunks.append(chunk)
                                _dl_progress(
                                    payload.user_id, openalex_id, size, total
                                )
                    break
                except httpx.TimeoutException as exc:
                    # repr, not str: some timeout errors stringify empty.
                    _log.warning("OA PDF download failed (%s): %r", pdf_url, exc)
                    last_error = (
                        f"Sumber PDF ({host}) tidak merespons tepat waktu"
                    )
                    if attempt == 1:
                        await asyncio.sleep(1.0)
                        continue
                    break
                except httpx.TransportError as exc:
                    _log.warning("OA PDF download failed (%s): %r", pdf_url, exc)
                    last_error = f"Sumber PDF ({host}) memutus koneksi"
                    if attempt == 1:
                        await asyncio.sleep(1.0)
                        continue
                    break
                except httpx.HTTPError as exc:
                    _log.warning("OA PDF download failed (%s): %r", pdf_url, exc)
                    last_error = "Unduhan PDF gagal"
                    break
            if not chunks:
                if last_error == "Unduhan PDF gagal":
                    last_error = "Sumber PDF tidak mengirim berkas"
                continue
            candidate = b"".join(chunks)
            if b"%PDF" not in candidate[:1024]:
                _log.warning("OA PDF not a PDF (%s)", pdf_url)
                last_error = "Berkas dari sumber resmi bukan PDF yang valid"
                continue
            data = candidate
            break
        if data is None:
            raise HTTPException(status_code=502, detail=last_error)
        from chiron.services.storage import file_library as _fl

        store = _fl.get_file_library_store()
        filename = await _unique_filename(
            store, _slug_filename(norm["title"], openalex_id) + ".pdf", openalex_id
        )
        ref = {**norm, "note": False}
        ref.pop("abstract", None)
        ref.pop("in_library", None)
        ref.pop("library_file_id", None)
        result = await _ingest(payload, data, filename, "application/pdf", ref)
    except HTTPException as exc:
        _dl_finish(payload.user_id, openalex_id, "failed", str(exc.detail))
        raise
    except Exception as exc:  # noqa: BLE001 — surface as a failed download
        _dl_finish(payload.user_id, openalex_id, "failed", str(exc)[:160])
        raise
    _dl_finish(payload.user_id, openalex_id, "done")
    return result


@router.post("/save-reference")
async def openalex_save_reference(
    body: WorkBody, payload: TokenPayload = Depends(require_auth),
) -> dict[str, Any]:
    openalex_id = _parse_work_id(body.openalex_id)
    index = await _dedupe_index(payload.user_id)
    work = await _fetch_work(openalex_id)
    norm = normalize_work(work)
    for key in _work_key(norm["openalex_id"], norm["doi"]):
        if key in index:
            found = await _existing_result(payload, index[key])
            if found is not None:
                return found
    lines = [f"# {norm['title'] or openalex_id}", ""]
    if norm["authors"]:
        lines.append(f"- **Penulis:** {'; '.join(norm['authors'])}")
    if norm["year"]:
        lines.append(f"- **Tahun:** {norm['year']}")
    if norm["venue"]:
        lines.append(f"- **Jurnal:** {norm['venue']}")
    pub_bits = []
    if norm["volume"]:
        pub_bits.append(f"Volume {norm['volume']}")
    if norm["issue"]:
        pub_bits.append(f"Edisi {norm['issue']}")
    if norm["pages"]:
        pub_bits.append(f"Halaman {norm['pages'].replace('-', '–')}")
    if pub_bits:
        lines.append(f"- **Publikasi:** {', '.join(pub_bits)}")
    if norm["doi"]:
        lines.append(f"- **DOI:** https://doi.org/{norm['doi']}")
    lines.append(f"- **OpenAlex:** https://openalex.org/{openalex_id}")
    if norm["cited_by_count"]:
        lines.append(f"- **Dikutip sebanyak:** {norm['cited_by_count']} kali")
    lines += ["", "## Abstrak", "", norm["abstract"] or "Abstrak tidak tersedia dari OpenAlex.", ""]
    data = "\n".join(lines).encode("utf-8")
    from chiron.services.storage import file_library as _fl

    store = _fl.get_file_library_store()
    filename = await _unique_filename(
        store, _slug_filename(norm["title"], openalex_id) + " (Referensi).md", openalex_id
    )
    ref = {**norm, "note": True}
    ref.pop("abstract", None)
    ref.pop("in_library", None)
    ref.pop("library_file_id", None)
    return await _ingest(payload, data, filename, "text/markdown", ref)


@router.get("/refs")
async def openalex_refs(payload: TokenPayload = Depends(require_auth)) -> dict[str, Any]:
    """Reference metadata of the caller's library items, by file id."""
    return {"refs": await _refs_pruned(payload.user_id)}
