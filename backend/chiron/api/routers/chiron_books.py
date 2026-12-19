"""Chiron free-book search + library ingest (fork addition).

The Library window gets a "Cari Buku" (book search) mode backed by
two free public-library catalogs that need no API keys:

- Project Gutenberg via the Gutendex catalog (https://gutendex.com):
  public-domain books with direct EPUB / PDF / plain-text files.
- Open Library (https://openlibrary.org): a general book catalog;
  only items it marks ``ebook_access == "public"`` with an Internet
  Archive id are downloadable (the file itself comes from
  archive.org). Everything else is metadata only.
- Internet Archive (https://archive.org) as a FALLBACK only: when
  both catalogs above return nothing (or are unreachable), the
  search falls back to the Archive's own texts index (tens of
  millions of items). Only items with a public, non-private EPUB /
  PDF / text file are downloadable, resolved from the same metadata
  record the Open Library path uses.

Downloads are re-resolved server-side from the catalog record (the
client only sends a source + book id, never a URL), verified by magic
bytes, and ingested through the exact same path as OpenAlex papers
and manual uploads (file-library store + mirror into the 'library'
knowledge base), reusing the OpenAlex module's ingest helpers and
its library-refs sidecar. The stored ref carries ``book_key``
("gutenberg:<id>" / "openlibrary:<ia-or-work-key>") which powers the
dedupe check ("Sudah ada").
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import xml.etree.ElementTree as ET
import time
from typing import Any
from urllib.parse import quote

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from chiron.api.routers.auth import TokenPayload, require_auth
from chiron.api.routers.chiron_openalex import (
    _SSL_CONTEXT,
    _USER_AGENT,
    _existing_result,
    _ingest,
    _proxy_url,
    _refs_pruned,
    _slug_filename,
    _unique_filename,
)
from chiron.api.routers.chiron_privacy import library_guard

_log = logging.getLogger(__name__)

router = APIRouter(
    prefix="/api/chiron/books",
    tags=["chiron"],
    dependencies=[Depends(library_guard())],
)


_downloads: dict[str, dict[str, dict[str, Any]]] = {}
_download_tasks: dict[tuple[str, str], asyncio.Task[dict[str, Any]]] = {}
_DL_KEEP_SECONDS = 600.0
_SOURCE_LABELS = {
    "gutenberg": "Project Gutenberg",
    "openlibrary": "Open Library",
    "archive": "Internet Archive",
}


def _public_download(rec: dict[str, Any]) -> dict[str, Any]:
    total = rec.get("total")
    received = int(rec.get("received") or 0)
    percent = None
    if isinstance(total, int) and total > 0:
        percent = min(100, round(received / total * 100))
    if rec.get("status") in ("done", "already"):
        percent = 100
    return {
        "id": rec.get("id", ""),
        "download_id": rec.get("id", ""),
        "source": rec.get("source", ""),
        "source_label": rec.get("source_label", ""),
        "resolved_source": rec.get("resolved_source", ""),
        "fallback_from": rec.get("fallback_from", ""),
        "book_id": rec.get("book_id", ""),
        "book_key": rec.get("book_key", ""),
        "title": rec.get("title", ""),
        "authors": list(rec.get("authors") or [])[:5],
        "format": rec.get("format", ""),
        "filename": rec.get("filename", ""),
        "received": received,
        "total": total,
        "size_bytes": rec.get("size_bytes"),
        "percent": percent,
        "status": rec.get("status", "queued"),
        "error": rec.get("error", ""),
        "library_file_id": rec.get("library_file_id"),
        "location": "Library",
        "downloader": "library",
        "started_at": rec.get("started_at"),
        "finished_at": rec.get("finished_at"),
    }


def _dl_record(
    user_id: str,
    key: str,
    *,
    source: str = "",
    book_id: str = "",
    title: str = "",
    authors: list[str] | None = None,
    status: str = "queued",
) -> dict[str, Any]:
    title = (title or "").strip()
    if title == book_id:
        title = ""
    clean_authors = [str(a).strip()[:120] for a in (authors or []) if str(a).strip()][:5]
    mine = _downloads.setdefault(user_id, {})
    rec = mine.get(key)
    if rec is None or rec.get("status") in ("done", "already", "failed"):
        rec = {
            "id": key,
            "source": source,
            "source_label": _SOURCE_LABELS.get(source, ""),
            "book_id": book_id,
            "book_key": f"{source}:{book_id}" if source and book_id else "",
            "title": title or (f"Project Gutenberg #{book_id}" if source == "gutenberg" and book_id else book_id),
            "authors": clean_authors,
            "resolved_source": "",
            "fallback_from": "",
            "format": "",
            "filename": "",
            "received": 0,
            "total": None,
            "size_bytes": None,
            "status": status,
            "error": "",
            "library_file_id": None,
            "started_at": time.time(),
            "finished_at": None,
        }
        mine[key] = rec
    else:
        if title:
            rec["title"] = title
        if clean_authors:
            rec["authors"] = clean_authors
        if source:
            rec["source"] = source
            rec["source_label"] = _SOURCE_LABELS.get(source, "")
        if book_id:
            rec["book_id"] = book_id
            rec["book_key"] = f"{source}:{book_id}" if source else rec.get("book_key", "")
    return rec


def _dl_start(user_id: str, key: str, title: str) -> None:
    rec = _dl_record(user_id, key, title=title, status="downloading")
    rec["status"] = "downloading"
    if title:
        rec["title"] = title


def _dl_progress(user_id: str, key: str, received: int, total: int | None) -> None:
    rec = _downloads.get(user_id, {}).get(key)
    if rec is not None:
        rec["received"] = received
        rec["total"] = total
        if rec.get("status") == "queued":
            rec["status"] = "downloading"


def _dl_finish(user_id: str, key: str, status: str, error: str = "") -> None:
    rec = _downloads.get(user_id, {}).get(key)
    if rec is not None:
        rec["status"] = status
        rec["error"] = error
        rec["finished_at"] = time.time()


def _prune_downloads(user_id: str) -> None:
    now = time.time()
    mine = _downloads.get(user_id, {})
    for key in [k for k, r in mine.items()
                if r["status"] not in ("queued", "downloading", "processing")
                and r.get("finished_at") and now - r["finished_at"] > _DL_KEEP_SECONDS]:
        mine.pop(key, None)


@router.get("/downloads")
async def book_downloads(
    payload: TokenPayload = Depends(require_auth),
) -> dict[str, Any]:
    _prune_downloads(payload.user_id)
    mine = _downloads.get(payload.user_id, {})
    items = sorted(mine.values(), key=lambda r: r["started_at"], reverse=True)
    return {"downloads": [_public_download(item) for item in items[:10]]}


GUTENDEX_BASE = "https://gutendex.com"
OPENLIBRARY_BASE = "https://openlibrary.org"
ARCHIVE_BASE = "https://archive.org"
COVERS_BASE = "https://covers.openlibrary.org"
GUTENBERG_BASE = "https://www.gutenberg.org"
MAX_BOOK_BYTES = 64 * 1024 * 1024
_SEARCH_TIMEOUT = 25.0
_DL_TIMEOUT = 120.0
_PER_URL_READ_TIMEOUT = 30.0
_OL_FIELDS = (
    "key,title,author_name,first_publish_year,cover_i,language,"
    "ebook_access,ia,publisher,subject"
)
_KIND_MIME = {
    "epub": "application/epub+zip",
    "pdf": "application/pdf",
    "txt": "text/plain",
}


_GUTENBERG_DL_CACHE: dict[str, tuple[float, str, str, dict[str, Any]]] = {}
_GUTENBERG_DL_TTL = 6 * 3600.0


def _gutendex_base() -> str:
    return os.environ.get("CHIRON_GUTENDEX_BASE", GUTENDEX_BASE).rstrip("/")


def _openlibrary_base() -> str:
    return os.environ.get("CHIRON_OPENLIBRARY_BASE", OPENLIBRARY_BASE).rstrip("/")


async def _get_json(
    url: str,
    params: dict[str, Any] | list[tuple[str, str]] | None = None,
    timeout: float = _SEARCH_TIMEOUT,
) -> dict[str, Any]:
    """One JSON GET; raises httpx errors / ValueError to the caller,
    which decides whether the failure is fatal (download resolve) or
    per-source (search). ``params`` may be a list of tuples for
    repeated keys (archive.org's fl[]); never embed a query string in
    ``url`` itself — httpx replaces the URL query with ``params``
    whenever params is passed, even an empty dict."""
    async with httpx.AsyncClient(
        timeout=timeout, follow_redirects=True,
        verify=_SSL_CONTEXT, headers={"User-Agent": _USER_AGENT},
        proxy=_proxy_url(), trust_env=False,
    ) as client:
        resp = await client.get(url, params=params or {})
        resp.raise_for_status()
        data = resp.json()
    if not isinstance(data, dict):
        raise ValueError("Jawaban bukan objek JSON")
    return data


def _gutenberg_pick_format(formats: dict[str, Any]) -> tuple[str, str] | None:
    """(url, kind) by priority: EPUB, then PDF, then plain text
    (skipping zipped text). None when nothing downloadable."""
    if not isinstance(formats, dict):
        return None
    epub = formats.get("application/epub+zip")
    if isinstance(epub, str) and epub:
        return epub, "epub"
    pdf = formats.get("application/pdf")
    if isinstance(pdf, str) and pdf:
        return pdf, "pdf"
    for mime, url in formats.items():
        if (
            isinstance(mime, str) and mime.startswith("text/plain")
            and isinstance(url, str) and url and not url.endswith(".zip")
        ):
            return url, "txt"
    return None


def _gutenberg_formats(formats: dict[str, Any]) -> list[str]:
    out: list[str] = []
    if not isinstance(formats, dict):
        return out
    if formats.get("application/epub+zip"):
        out.append("EPUB")
    if formats.get("application/pdf"):
        out.append("PDF")
    for mime, url in formats.items():
        if (
            isinstance(mime, str) and mime.startswith("text/plain")
            and isinstance(url, str) and url and not url.endswith(".zip")
        ):
            out.append("TXT")
            break
    return out


def normalize_gutenberg(book: dict[str, Any]) -> dict[str, Any]:
    gid = book.get("id")
    formats = book.get("formats") or {}
    authors = []
    for a in book.get("authors") or []:
        if isinstance(a, dict):
            name = str(a.get("name") or "").strip()
            if name:
                authors.append(name)
    languages = [str(x) for x in book.get("languages") or [] if x]
    available = _gutenberg_formats(formats)
    cover = formats.get("image/jpeg") if isinstance(formats, dict) else None
    return {
        "source": "Project Gutenberg",
        "book_id": str(gid),
        "book_key": f"gutenberg:{gid}",
        "title": str(book.get("title") or ""),
        "authors": authors,
        "year": None,
        "language": languages[0] if languages else "",
        "subjects": [str(s) for s in book.get("subjects") or []][:4],
        "cover_url": str(cover) if cover else "",
        "page_url": f"{GUTENBERG_BASE}/ebooks/{gid}",
        "has_download": bool(available),
        "formats": available,
    }


def normalize_openlibrary(doc: dict[str, Any]) -> dict[str, Any]:
    key = str(doc.get("key") or "")
    work_id = key[len("/works/"):] if key.startswith("/works/") else key
    ia_list = [str(x) for x in doc.get("ia") or [] if x]
    has_download = doc.get("ebook_access") == "public" and bool(ia_list)
    book_id = ia_list[0] if has_download else work_id
    book_key = f"openlibrary:{ia_list[0]}" if has_download else f"openlibrary:{key}"
    languages = [str(x) for x in doc.get("language") or [] if x]
    cover_i = doc.get("cover_i")
    year = doc.get("first_publish_year")
    return {
        "source": "Open Library",
        "book_id": book_id,
        "book_key": book_key,
        "title": str(doc.get("title") or ""),
        "authors": [str(a) for a in doc.get("author_name") or [] if a],
        "year": int(year) if isinstance(year, int) else None,
        "language": languages[0] if languages else "",
        "subjects": [str(s) for s in doc.get("subject") or []][:4],
        "cover_url": f"{COVERS_BASE}/b/id/{cover_i}-M.jpg" if cover_i else "",
        "page_url": f"{OPENLIBRARY_BASE}{key}",
        "has_download": has_download,
        "formats": ["EPUB", "PDF"] if has_download else [],
    }


async def _search_gutendex(
    q: str, lang: str, page: int, per_page: int,
) -> tuple[list[dict[str, Any]], int]:
    params: dict[str, Any] = {"search": q, "page": page}
    if lang:
        params["languages"] = lang
    data = await _get_json(f"{_gutendex_base()}/books/", params)
    results = []
    for raw in data.get("results") or []:
        if not isinstance(raw, dict):
            continue
        norm = normalize_gutenberg(raw)
        picked = _gutenberg_pick_format(raw.get("formats") or {})
        if picked is not None:
            _GUTENBERG_DL_CACHE[norm["book_key"]] = (
                time.time(), picked[0], picked[1], norm,
            )
        results.append(norm)
    return results[:per_page], int(data.get("count") or 0)


async def _search_openlibrary(
    q: str, lang: str, page: int, per_page: int,
) -> tuple[list[dict[str, Any]], int]:
    query = q
    if lang == "id":
        query += " language:ind"
    elif lang == "en":
        query += " language:eng"
    params: dict[str, Any] = {
        "q": query,
        "fields": _OL_FIELDS,
        "limit": per_page,
        "offset": (page - 1) * per_page,
    }
    data = await _get_json(f"{_openlibrary_base()}/search.json", params)
    results = [
        normalize_openlibrary(raw)
        for raw in data.get("docs") or []
        if isinstance(raw, dict)
    ]
    return results, int(data.get("numFound") or 0)


_ARCHIVE_DL_CACHE: dict[str, tuple[float, str, str, dict[str, Any]]] = {}
_ARCHIVE_DL_TTL = 6 * 3600.0


async def _ia_metadata(identifier: str) -> dict[str, Any] | None:
    try:
        return await _get_json(f"{ARCHIVE_BASE}/metadata/{identifier}")
    except (httpx.HTTPError, ValueError):
        return None


def _archive_fields(meta: dict[str, Any], identifier: str) -> dict[str, Any]:
    """Download ref fields from an archive.org metadata record
    (shared by the fallback search cache and its resolver)."""
    m = meta.get("metadata") or {}
    creator = m.get("creator")
    if isinstance(creator, list):
        authors = [str(c) for c in creator if c]
    elif creator:
        authors = [str(creator)]
    else:
        authors = []
    publisher = m.get("publisher")
    if isinstance(publisher, list):
        publisher = str(publisher[0]) if publisher else ""
    return {
        "title": str(m.get("title") or identifier),
        "authors": authors,
        "year": _ia_year(m),
        "publisher": str(publisher or ""),
        "cover_url": f"{ARCHIVE_BASE}/services/img/{identifier}",
    }


def normalize_archive(
    doc: dict[str, Any], picked: tuple[str, str] | None,
    formats_list: list[str],
) -> dict[str, Any]:
    identifier = str(doc.get("identifier") or "")
    creator = doc.get("creator")
    if isinstance(creator, list):
        authors = [str(c) for c in creator if c]
    elif creator:
        authors = [str(creator)]
    else:
        authors = []
    language = doc.get("language")
    if isinstance(language, list):
        language = str(language[0]) if language else ""
    year = doc.get("year")
    if not isinstance(year, int):
        m = re.search(r"\d{4}", str(doc.get("date") or ""))
        year = int(m.group(0)) if m else None
    raw_subjects = doc.get("subject") or []
    if isinstance(raw_subjects, str):
        raw_subjects = [raw_subjects]
    return {
        "source": "Internet Archive",
        "book_id": identifier,
        "book_key": f"archive:{identifier}",
        "title": str(doc.get("title") or identifier),
        "authors": authors,
        "year": year,
        "language": str(language or ""),
        "subjects": [str(s) for s in raw_subjects][:4],
        "cover_url": f"{ARCHIVE_BASE}/services/img/{identifier}" if identifier else "",
        "page_url": f"{ARCHIVE_BASE}/details/{identifier}",
        "has_download": picked is not None,
        "formats": formats_list if picked is not None else [],
    }


async def _search_archive(
    q: str, lang: str, page: int, per_page: int,
) -> tuple[list[dict[str, Any]], int]:
    """Fallback source: the Internet Archive texts index. Runs only
    when both primary catalogs found nothing (or failed); each hit's
    metadata record is fetched in parallel to confirm a public file
    exists and to cache its resolved download for a following click."""
    lang_clause = ""
    if lang == "en":
        lang_clause = " AND language:eng"
    elif lang == "id":
        lang_clause = " AND language:ind"


    resp: dict[str, Any] = {}
    for query in (
        f"(title:({q}) OR creator:({q})) AND mediatype:texts"
        f" AND NOT access-restricted-item:true{lang_clause}",
        f"({q}) AND mediatype:texts"
        f" AND NOT access-restricted-item:true{lang_clause}",
    ):
        data = await _get_json(f"{ARCHIVE_BASE}/advancedsearch.php", params=[
            ("q", query),
            ("fl[]", "identifier"), ("fl[]", "title"), ("fl[]", "creator"),
            ("fl[]", "date"), ("fl[]", "year"), ("fl[]", "language"),
            ("fl[]", "subject"),
            ("rows", str(per_page)), ("page", str(page)), ("output", "json"),
        ])
        resp = data.get("response") or {}
        if int(resp.get("numFound") or 0) > 0:
            break
    docs = [
        d for d in resp.get("docs") or []
        if isinstance(d, dict) and d.get("identifier")
    ]
    metas = await asyncio.gather(
        *[_ia_metadata(str(d["identifier"])) for d in docs]
    )
    results: list[dict[str, Any]] = []
    for doc, meta in zip(docs, metas):
        files = meta.get("files") if meta else None
        picked = _ia_pick_file(files)
        norm = normalize_archive(doc, picked, _ia_formats(files))
        if picked is not None and meta is not None:
            name, kind = picked
            _ARCHIVE_DL_CACHE[norm["book_key"]] = (
                time.time(),
                f"{ARCHIVE_BASE}/download/{norm['book_id']}/{quote(name, safe='/')}",
                kind,
                _archive_fields(meta, norm["book_id"]),
            )
        results.append(norm)
    return results, int(resp.get("numFound") or 0)


async def _book_index(user_id: str) -> dict[str, str]:
    """book_key -> library file id, from the shared refs sidecar."""
    refs = await _refs_pruned(user_id)
    index: dict[str, str] = {}
    for file_id, ref in refs.items():
        if isinstance(ref, dict):
            book_key = str(ref.get("book_key") or "")
            if book_key:
                index[book_key] = file_id
    return index


@router.get("/search")
async def books_search(
    payload: TokenPayload = Depends(require_auth),
    q: str = Query(..., min_length=1, max_length=300),
    lang: str = Query(""),
    page: int = Query(1, ge=1, le=200),
    per_page: int = Query(10, ge=1, le=25),
    source: str = Query(""),
) -> dict[str, Any]:
    if lang not in ("", "id", "en"):
        raise HTTPException(status_code=422, detail="Filter bahasa tidak dikenal")
    if source not in ("", "gutendex", "openlibrary", "archive"):
        raise HTTPException(status_code=422, detail="Sumber buku tidak dikenal")
    # One source per request lets the UI show each catalog's results
    # the moment they arrive instead of waiting for the slowest one.
    if source:
        fn = {
            "gutendex": _search_gutendex,
            "openlibrary": _search_openlibrary,
            "archive": _search_archive,
        }[source]
        try:
            results, total = await fn(q, lang, page, per_page)
        except Exception as exc:  # noqa: BLE001
            _log.warning("Book search source %s failed: %r", source, exc)
            raise HTTPException(
                status_code=502, detail="Sumber buku tidak terjangkau",
            ) from exc
        index = await _book_index(payload.user_id)
        for item in results:
            hit = index.get(item["book_key"])
            item["in_library"] = hit is not None
            item["library_file_id"] = hit
        return {"results": results, "total": total, "page": page,
                "per_page": per_page, "source": source}
    gut, ol = await asyncio.gather(
        _search_gutendex(q, lang, page, per_page),
        _search_openlibrary(q, lang, page, per_page),
        return_exceptions=True,
    )
    both_failed = isinstance(gut, Exception) and isinstance(ol, Exception)
    if both_failed:
        _log.warning("Book search failed on both sources: %r / %r", gut, ol)
    results: list[dict[str, Any]] = []
    total = 0
    for part in (gut, ol):
        if isinstance(part, Exception):
            if not both_failed:
                _log.warning("One book source failed: %r", part)
            continue
        part_results, part_total = part
        results.extend(part_results)
        total += part_total
    if not results:


        try:
            results, total = await _search_archive(q, lang, page, per_page)
        except Exception as exc:  # noqa: BLE001 — fallback is best-effort
            _log.warning("Internet Archive fallback failed: %r", exc)
            if both_failed:
                raise HTTPException(
                    status_code=502,
                    detail="Ketiga sumber buku (Project Gutenberg, Open Library, Internet Archive) tidak terjangkau",
                ) from exc
    index = await _book_index(payload.user_id)
    for item in results:
        hit = index.get(item["book_key"])
        item["in_library"] = hit is not None
        item["library_file_id"] = hit
    return {"results": results, "total": total, "page": page, "per_page": per_page}


class BookBody(BaseModel):
    source: str
    book_id: str
    title: str = ""
    authors: list[str] = []


def _verify_magic(data: bytes, kind: str) -> bool:
    if kind == "epub":
        return data[:4] == b"PK\x03\x04"
    if kind == "pdf":
        return b"%PDF" in data[:1024]
    return len(data) > 0


async def _stream_book(
    user_id: str, dl_key: str, url: str, kind: str,
) -> bytes:
    """Stream one resolved URL with progress + one transport retry,
    64 MB cap, and magic-byte verification. Raises HTTPException
    (502) naming the host on failure, like the OpenAlex downloader."""
    host = httpx.URL(url).host or url
    last_error = "Unduhan buku gagal"
    data: bytes | None = None
    for attempt in (1, 2):
        chunks: list[bytes] = []
        size = 0
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(
                    _DL_TIMEOUT, connect=15.0, read=_PER_URL_READ_TIMEOUT,
                ),
                follow_redirects=True, verify=_SSL_CONTEXT,
                proxy=_proxy_url(), trust_env=False,
                headers={"User-Agent": _USER_AGENT},
            ) as client:
                async with client.stream("GET", url) as resp:
                    if resp.status_code >= 400:
                        last_error = (
                            f"Sumber buku ({host}) menolak unduhan "
                            f"({resp.status_code})"
                        )
                        _log.warning("Book download %s -> %s", url, resp.status_code)
                        break
                    total_hdr = resp.headers.get("content-length")
                    total = int(total_hdr) if total_hdr and total_hdr.isdigit() else None
                    async for chunk in resp.aiter_bytes(65536):
                        size += len(chunk)
                        if size > MAX_BOOK_BYTES:
                            raise HTTPException(
                                status_code=502,
                                detail="Berkas buku terlalu besar (maks 64 MB)",
                            )
                        chunks.append(chunk)
                        _dl_progress(user_id, dl_key, size, total)
            data = b"".join(chunks)
            break
        except HTTPException:
            raise
        except httpx.TimeoutException as exc:
            _log.warning("Book download failed (%s): %r", url, exc)
            last_error = f"Sumber buku ({host}) tidak merespons tepat waktu"
            if attempt == 1:
                await asyncio.sleep(1.0)
                continue
        except httpx.TransportError as exc:
            _log.warning("Book download failed (%s): %r", url, exc)
            last_error = f"Sumber buku ({host}) memutus koneksi"
            if attempt == 1:
                await asyncio.sleep(1.0)
                continue
        except httpx.HTTPError as exc:
            _log.warning("Book download failed (%s): %r", url, exc)
            last_error = "Unduhan buku gagal"
            break
    if data is None:
        raise HTTPException(status_code=502, detail=last_error)
    if not _verify_magic(data, kind):
        raise HTTPException(
            status_code=502,
            detail=f"Berkas dari sumber ({host}) bukan {kind.upper()} yang valid",
        )
    return data


async def _gutenberg_rdf_fields(book_id: str) -> dict[str, Any]:
    """Title/authors straight from Project Gutenberg, bypassing Gutendex."""
    url = f"{GUTENBERG_BASE}/ebooks/{book_id}.rdf"
    async with httpx.AsyncClient(
        timeout=15.0, follow_redirects=True, verify=_SSL_CONTEXT,
        proxy=_proxy_url(), trust_env=False,
        headers={"User-Agent": _USER_AGENT},
    ) as client:
        resp = await client.get(url)
        resp.raise_for_status()
    root = ET.fromstring(resp.content)
    ns = {
        "dcterms": "http://purl.org/dc/terms/",
        "pgterms": "http://www.gutenberg.org/2009/pgterms/",
    }
    title = (root.findtext(".//dcterms:title", default="", namespaces=ns) or "").strip()
    authors = [
        (node.text or "").strip()
        for node in root.findall(".//dcterms:creator//pgterms:name", ns)
        if (node.text or "").strip()
    ]
    if not title:
        raise ValueError("Metadata Gutenberg tanpa judul")
    return {
        "title": title,
        "authors": authors,
        "year": None,
        "publisher": "Project Gutenberg",
        "cover_url": f"{GUTENBERG_BASE}/cache/epub/{book_id}/pg{book_id}.cover.medium.jpg",
    }


async def _resolve_gutenberg(
    book_id: str, title: str = "", authors: list[str] | None = None,
) -> tuple[str, str, dict[str, Any]]:
    """(url, kind, ref-fields); Gutendex is a catalog, not a single point
    of failure — when it is unreachable, resolve the deterministic
    Project Gutenberg EPUB and RDF metadata directly."""
    if not re.fullmatch(r"\d+", book_id):
        raise HTTPException(status_code=422, detail="ID buku Gutenberg tidak valid")
    cached = _GUTENBERG_DL_CACHE.get(f"gutenberg:{book_id}")
    if cached is not None and time.time() - cached[0] < _GUTENBERG_DL_TTL:
        _, url, kind, norm = cached
        return url, kind, {
            "title": norm["title"],
            "authors": norm["authors"],
            "year": None,
            "publisher": "",
            "cover_url": norm.get("cover_url") or "",
        }
    data = None
    last_exc: Exception | None = None
    for attempt in range(2):
        try:
            data = await _get_json(
                f"{_gutendex_base()}/books/{book_id}/", timeout=12.0
            )
            break
        except httpx.HTTPStatusError as exc:
            last_exc = exc
            if exc.response.status_code == 404:
                raise HTTPException(
                    status_code=404, detail="Buku tidak ditemukan di Project Gutenberg"
                ) from exc
            if attempt == 0:
                await asyncio.sleep(0.5)
        except (httpx.HTTPError, ValueError) as exc:
            last_exc = exc
            if attempt == 0:
                await asyncio.sleep(0.5)
    if data is not None:
        picked = _gutenberg_pick_format(data.get("formats") or {})
        if picked is not None:
            url, kind = picked
            norm = normalize_gutenberg(data)
            _GUTENBERG_DL_CACHE[norm["book_key"]] = (time.time(), url, kind, norm)
            return url, kind, {
                "title": norm["title"],
                "authors": norm["authors"],
                "year": None,
                "publisher": "",
                "cover_url": norm.get("cover_url") or "",
            }
        _log.warning("Gutendex record %s has no downloadable format; direct fallback", book_id)
    else:
        _log.warning("Gutendex resolve failed, direct Gutenberg fallback: %r", last_exc)
    try:
        fields = await _gutenberg_rdf_fields(book_id)
    except Exception as exc:  # noqa: BLE001 — supplied metadata is enough
        _log.warning("Gutenberg RDF metadata failed for %s: %r", book_id, exc)
        fields = {
            "title": title.strip() if title.strip() and title.strip() != book_id
            else f"Project Gutenberg #{book_id}",
            "authors": [str(a).strip() for a in (authors or []) if str(a).strip()][:5],
            "year": None,
            "publisher": "Project Gutenberg",
            "cover_url": f"{GUTENBERG_BASE}/cache/epub/{book_id}/pg{book_id}.cover.medium.jpg",
        }
    if title.strip() and title.strip() != book_id and fields["title"].startswith("Project Gutenberg #"):
        fields["title"] = title.strip()
    if authors and not fields.get("authors"):
        fields["authors"] = [str(a).strip() for a in authors if str(a).strip()][:5]
    return f"{GUTENBERG_BASE}/ebooks/{book_id}.epub3.images", "epub", fields


def _norm_title(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (value or "").lower()).strip()


async def _resolve_title_fallback(
    title: str, authors: list[str],
) -> tuple[str, str, dict[str, Any], str] | None:
    """Same-title Open Library / Internet Archive copy."""
    wanted = _norm_title(title)
    if not wanted or wanted.isdigit():
        return None
    query = title + (f" {authors[0]}" if authors else "")
    searches = await asyncio.gather(
        _search_openlibrary(query, "", 1, 10),
        _search_archive(query, "", 1, 10),
        return_exceptions=True,
    )
    candidates: list[dict[str, Any]] = []
    for part in searches:
        if isinstance(part, Exception):
            continue
        candidates.extend(part[0])
    surname = _norm_title(authors[0]).split()[0] if authors and _norm_title(authors[0]) else ""

    def title_score(item: dict[str, Any]) -> int | None:
        raw = re.sub(r"\[[^\]]*\]", " ", str(item.get("title") or ""))
        cand = _norm_title(raw.split("|")[0])
        inverted = re.sub(r"^(.+), the$", r"the \1", raw.strip().lower())
        cand_inv = _norm_title(inverted.split("|")[0])
        if cand == wanted or cand_inv == wanted:
            score = 0
        elif cand.startswith(wanted + " ") or cand_inv.startswith(wanted + " "):
            score = 1
        elif f" {wanted} " in f" {cand} ":
            score = 2
        else:
            return None
        cand_authors = _norm_title(" ".join(item.get("authors") or []))
        if surname and cand_authors and surname not in cand_authors and surname not in cand:
            return None
        return score

    ranked = sorted(
        (item for item in candidates if item.get("has_download") and title_score(item) is not None),
        key=lambda item: title_score(item) or 0,
    )
    for item in ranked:
        source_label = str(item.get("source") or "")
        book_id = str(item.get("book_key") or "").partition(":")[2] or str(item.get("book_id") or "")
        if source_label == "Open Library" and book_id:
            url, kind, fields = await _resolve_openlibrary(book_id)
            return url, kind, fields, "openlibrary"
        if source_label == "Internet Archive" and book_id:
            url, kind, fields = await _resolve_archive(book_id)
            return url, kind, fields, "archive"
    return None


def _ia_pick_file(files: Any) -> tuple[str, str] | None:
    """(name, kind) from an archive.org file list: skip encrypted /
    DAISY / private files, prefer EPUB, then the PDF flavours."""
    if not isinstance(files, list):
        return None
    usable = []
    for f in files:
        if not isinstance(f, dict):
            continue
        name = str(f.get("name") or "")
        if not name or "_encrypted" in name or name.endswith(".daisy.zip"):
            continue
        if f.get("private") in (True, "true"):
            continue
        usable.append(f)
    for wanted in ("EPUB", "Text PDF", "PDF", "Additional Text PDF"):
        for f in usable:
            if str(f.get("format") or "") == wanted:
                return str(f["name"]), "epub" if wanted == "EPUB" else "pdf"
    for wanted in ("DjVuTXT", "FULL TEXT"):
        for f in usable:
            if str(f.get("format") or "") == wanted:
                return str(f["name"]), "txt"
    return None


def _ia_formats(files: Any) -> list[str]:
    """Display labels for the public formats an archive.org record
    offers, mirroring :func:`_gutenberg_formats`."""
    if not isinstance(files, list):
        return []
    fmts = set()
    for f in files:
        if not isinstance(f, dict):
            continue
        if f.get("private") in (True, "true"):
            continue
        if "_encrypted" in str(f.get("name") or ""):
            continue
        fmts.add(str(f.get("format") or ""))
    out: list[str] = []
    if "EPUB" in fmts:
        out.append("EPUB")
    if fmts & {"Text PDF", "PDF", "Additional Text PDF"}:
        out.append("PDF")
    if fmts & {"DjVuTXT", "FULL TEXT"}:
        out.append("TXT")
    return out


def _ia_year(meta: dict[str, Any]) -> int | None:
    raw = str(meta.get("date") or meta.get("year") or "")
    m = re.search(r"\d{4}", raw)
    return int(m.group(0)) if m else None


async def _resolve_openlibrary(ia_id: str) -> tuple[str, str, dict[str, Any]]:
    """(url, kind, ref-fields) from the archive.org metadata record."""
    if not re.fullmatch(r"[A-Za-z0-9._\-]+", ia_id):
        raise HTTPException(status_code=422, detail="ID arsip Open Library tidak valid")
    try:
        data = await _get_json(f"{ARCHIVE_BASE}/metadata/{ia_id}")
    except httpx.HTTPStatusError as exc:
        raise HTTPException(
            status_code=502, detail="Open Library (archive.org) membalas dengan error"
        ) from exc
    except (httpx.HTTPError, ValueError) as exc:
        _log.warning("Archive metadata failed: %r", exc)
        raise HTTPException(
            status_code=502, detail="Open Library (archive.org) tidak terjangkau"
        ) from exc
    picked = _ia_pick_file(data.get("files"))
    if picked is None:
        raise HTTPException(
            status_code=422,
            detail="Buku ini tidak punya berkas unduhan publik di Open Library",
        )
    name, kind = picked
    meta = data.get("metadata") or {}
    creator = meta.get("creator")
    if isinstance(creator, list):
        authors = [str(c) for c in creator if c]
    elif creator:
        authors = [str(creator)]
    else:
        authors = []
    publisher = meta.get("publisher")
    if isinstance(publisher, list):
        publisher = str(publisher[0]) if publisher else ""
    fields = {
        "title": str(meta.get("title") or ia_id),
        "authors": authors,
        "year": _ia_year(meta),
        "publisher": str(publisher or ""),
        "cover_url": f"{ARCHIVE_BASE}/services/img/{ia_id}",
    }
    url = f"{ARCHIVE_BASE}/download/{ia_id}/{quote(name, safe='/')}"
    return url, kind, fields


async def _resolve_archive(identifier: str) -> tuple[str, str, dict[str, Any]]:
    """(url, kind, ref-fields) for an Internet Archive fallback hit,
    from the search-time cache when fresh, else its metadata record."""
    if not re.fullmatch(r"[A-Za-z0-9._\-]+", identifier):
        raise HTTPException(status_code=422, detail="ID arsip Internet Archive tidak valid")
    cached = _ARCHIVE_DL_CACHE.get(f"archive:{identifier}")
    if cached is not None and time.time() - cached[0] < _ARCHIVE_DL_TTL:
        _, url, kind, fields = cached
        return url, kind, fields
    try:
        data = await _get_json(f"{ARCHIVE_BASE}/metadata/{identifier}")
    except httpx.HTTPStatusError as exc:
        raise HTTPException(
            status_code=502, detail="Internet Archive membalas dengan error"
        ) from exc
    except (httpx.HTTPError, ValueError) as exc:
        _log.warning("Archive resolve failed: %r", exc)
        raise HTTPException(
            status_code=502, detail="Internet Archive tidak terjangkau"
        ) from exc
    picked = _ia_pick_file(data.get("files"))
    if picked is None:
        raise HTTPException(
            status_code=422,
            detail="Buku ini tidak punya berkas unduhan publik di Internet Archive",
        )
    name, kind = picked
    fields = _archive_fields(data, identifier)
    url = f"{ARCHIVE_BASE}/download/{identifier}/{quote(name, safe='/')}"
    _ARCHIVE_DL_CACHE[f"archive:{identifier}"] = (time.time(), url, kind, fields)
    return url, kind, fields


async def _run_book_download(
    user_id: str, source: str, book_id: str,
    title: str = "", authors: list[str] | None = None,
) -> dict[str, Any]:
    """Library-owned download job. Callers only start/check this job."""
    source_label = _SOURCE_LABELS[source]
    book_key = f"{source}:{book_id}"
    dl_key = f"book:{book_key}"
    payload = TokenPayload(username="", role="user", user_id=user_id)
    rec = _dl_record(user_id, dl_key, source=source, book_id=book_id, title=title, authors=authors, status="queued")
    try:
        index = await _book_index(user_id)
        if book_key in index:
            found = await _existing_result(payload, index[book_key])
            if found is not None:
                entry = found.get("entry") or {}
                ref = found.get("ref") or {}
                rec.update({
                    "title": ref.get("title") or entry.get("filename") or book_id,
                    "authors": ref.get("authors") or [],
                    "format": str(entry.get("filename") or "").rsplit(".", 1)[-1].upper(),
                    "filename": entry.get("filename") or "",
                    "received": int(entry.get("size_bytes") or 0),
                    "total": int(entry.get("size_bytes") or 0) or None,
                    "size_bytes": entry.get("size_bytes"),
                    "library_file_id": entry.get("id"),
                })
                _dl_finish(user_id, dl_key, "already")
                return _public_download(rec)
        rec["status"] = "downloading"
        if source == "gutenberg":
            url, kind, fields = await _resolve_gutenberg(book_id, title, authors)
        elif source == "archive":
            url, kind, fields = await _resolve_archive(book_id)
        else:
            url, kind, fields = await _resolve_openlibrary(book_id)
        rec.update({
            "title": fields.get("title") or title or book_id,
            "authors": fields.get("authors") or authors or [],
            "format": kind.upper(),
            "resolved_source": source,
        })
        try:
            data = await _stream_book(user_id, dl_key, url, kind)
        except HTTPException as primary_exc:
            fallback = None
            if source == "gutenberg":
                try:
                    fallback = await _resolve_title_fallback(
                        str(fields.get("title") or title),
                        list(fields.get("authors") or authors or []),
                    )
                except Exception as exc:  # noqa: BLE001
                    _log.warning("Title fallback resolve failed: %r", exc)
            if fallback is None:
                raise
            url, kind, fields, resolved = fallback
            _log.warning(
                "Book %s primary download failed (%s); using %s fallback",
                book_key, primary_exc.detail, resolved,
            )
            rec.update({
                "title": fields.get("title") or rec["title"],
                "authors": fields.get("authors") or rec["authors"],
                "format": kind.upper(),
                "resolved_source": resolved,
                "fallback_from": source,
                "received": 0,
                "total": None,
            })
            data = await _stream_book(user_id, dl_key, url, kind)
        rec["status"] = "processing"
        rec["received"] = len(data)
        rec["total"] = len(data)
        rec["size_bytes"] = len(data)
        from chiron.services.storage import file_library as _fl

        store = _fl.get_file_library_store()
        suffix = book_key.replace(":", "-")
        filename = await _unique_filename(
            store, _slug_filename(fields["title"], book_id) + f".{kind}", suffix
        )
        rec["filename"] = filename
        ref = {
            "source": _SOURCE_LABELS.get(str(rec.get("resolved_source") or source), source_label),
            "book_key": book_key,
            "openalex_id": "",
            "doi": "",
            "title": fields["title"],
            "authors": fields["authors"],
            "year": fields["year"],
            "venue": "",
            "volume": "",
            "issue": "",
            "pages": "",
            "note": False,
            "publisher": fields["publisher"],
            "cover_url": str(fields.get("cover_url") or ""),
        }
        result = await _ingest(payload, data, filename, _KIND_MIME[kind], ref)
        entry = result.get("entry") or {}
        rec.update({
            "filename": entry.get("filename") or filename,
            "size_bytes": entry.get("size_bytes") or len(data),
            "received": int(entry.get("size_bytes") or len(data)),
            "total": int(entry.get("size_bytes") or len(data)),
            "library_file_id": entry.get("id"),
        })
        _dl_finish(user_id, dl_key, "already" if result.get("already") else "done")
    except HTTPException as exc:
        _dl_finish(user_id, dl_key, "failed", str(exc.detail)[:240])
    except Exception as exc:  # noqa: BLE001
        _log.exception("Library book download failed for %s", book_key)
        _dl_finish(user_id, dl_key, "failed", str(exc)[:240])
    return _public_download(rec)


async def start_book_download(
    user_id: str, source: str, book_id: str, title: str = "",
    authors: list[str] | None = None,
) -> dict[str, Any]:
    source = (source or "").strip().lower()
    book_id = (book_id or "").strip()
    if source not in _SOURCE_LABELS:
        raise HTTPException(status_code=422, detail="Sumber buku tidak dikenal")
    if not book_id:
        raise HTTPException(status_code=422, detail="ID buku kosong")
    dl_key = f"book:{source}:{book_id}"
    _prune_downloads(user_id)
    task = _download_tasks.get((user_id, dl_key))
    if task is not None and not task.done():
        return _public_download(_dl_record(user_id, dl_key, source=source, book_id=book_id, title=title, authors=authors))
    rec = _dl_record(user_id, dl_key, source=source, book_id=book_id, title=title, authors=authors, status="queued")
    rec["status"] = "queued"
    rec["error"] = ""
    rec["finished_at"] = None
    task = asyncio.create_task(_run_book_download(user_id, source, book_id, title, authors))
    _download_tasks[(user_id, dl_key)] = task

    def _cleanup(done: asyncio.Task[dict[str, Any]]) -> None:
        if _download_tasks.get((user_id, dl_key)) is done:
            _download_tasks.pop((user_id, dl_key), None)

    task.add_done_callback(_cleanup)
    return _public_download(rec)


async def book_download_status(
    user_id: str,
    *,
    download_id: str = "",
    source: str = "",
    book_id: str = "",
) -> dict[str, Any] | None:
    _prune_downloads(user_id)
    key = download_id.strip()
    if not key and source and book_id:
        key = f"book:{source.strip().lower()}:{book_id.strip()}"
    rec = _downloads.get(user_id, {}).get(key) if key else None
    if rec is not None:
        return _public_download(rec)
    if source and book_id:
        source = source.strip().lower()
        book_id = book_id.strip()
        book_key = f"{source}:{book_id}"
        index = await _book_index(user_id)
        if book_key in index:
            payload = TokenPayload(username="", role="user", user_id=user_id)
            found = await _existing_result(payload, index[book_key])
            if found is not None:
                entry = found.get("entry") or {}
                ref = found.get("ref") or {}
                rec = _dl_record(user_id, key, source=source, book_id=book_id, status="already")
                rec.update({
                    "title": ref.get("title") or entry.get("filename") or book_id,
                    "authors": ref.get("authors") or [],
                    "format": str(entry.get("filename") or "").rsplit(".", 1)[-1].upper(),
                    "filename": entry.get("filename") or "",
                    "received": int(entry.get("size_bytes") or 0),
                    "total": int(entry.get("size_bytes") or 0) or None,
                    "size_bytes": entry.get("size_bytes"),
                    "library_file_id": entry.get("id"),
                })
                _dl_finish(user_id, key, "already")
                return _public_download(rec)
    return None


async def wait_book_download(
    user_id: str, download_id: str, timeout: float = 100.0
) -> dict[str, Any] | None:
    task = _download_tasks.get((user_id, download_id))
    if task is not None:
        try:
            return await asyncio.wait_for(asyncio.shield(task), timeout=timeout)
        except TimeoutError:
            pass
    return await book_download_status(user_id, download_id=download_id)


@router.post("/download", status_code=202)
async def books_download(
    body: BookBody, payload: TokenPayload = Depends(require_auth),
) -> dict[str, Any]:
    return await start_book_download(
        payload.user_id, body.source, body.book_id, body.title[:300],
        [str(a)[:120] for a in body.authors[:5]],
    )


@router.get("/downloads/status")
async def book_download_status_endpoint(
    payload: TokenPayload = Depends(require_auth),
    download_id: str = Query(""),
    source: str = Query(""),
    book_id: str = Query(""),
) -> dict[str, Any]:
    status = await book_download_status(
        payload.user_id, download_id=download_id, source=source, book_id=book_id
    )
    if status is None:
        raise HTTPException(status_code=404, detail="Unduhan tidak ditemukan")
    return status
