"""Chiron document tools + visual signature — fork addition.

Conversions run server-side (LibreOffice headless + Python PDF libs)
and ALWAYS save their result as a NEW Library document through the
shared ingest path; originals are never modified:

- POST /api/chiron/doctools/convert/pdf-to-docx    {file_id}
- POST /api/chiron/doctools/convert/office-to-pdf  {file_id}
- POST /api/chiron/doctools/convert/pdf-to-images  {file_id}
- POST /api/chiron/doctools/convert/pdf-to-text    {file_id, format}
- POST /api/chiron/doctools/convert/images-to-pdf  {file_ids}
- POST /api/chiron/doctools/convert/merge-pdf      {file_ids}
- POST /api/chiron/doctools/convert/split-pdf      {file_id, from_page, to_page}
- POST /api/chiron/doctools/convert/note-to-pdf    {note_id}

Visual signature (flattened onto a copy of the PDF, original kept):
- GET    /api/chiron/doctools/signature/status   {pin_set, has_signature, verified}
- POST   /api/chiron/doctools/signature/verify   {pin} or {password}
- PUT    /api/chiron/doctools/signature          {image_png_base64}   [gated]
- GET    /api/chiron/doctools/signature/image                        [gated]
- DELETE /api/chiron/doctools/signature                              [gated]
- POST   /api/chiron/doctools/sign               {file_id, page, x, y, w,
                                                  image_png_base64?}  [gated]

SECURITY GATE (user requirement): using a signature — saving one OR
applying one — requires fresh re-verification. When the user has a
privacy PIN, the PIN is checked; otherwise the account password is.
A successful verify mints a short-lived (5 minute) in-memory grant
bound to (user, auth session); the stored signature's bytes are only
ever served or used while a grant is live. Wrong entries feed the
same failure lockout as the privacy lock prompt (5 failures -> 60 s).
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import logging
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Cookie, Depends, Header, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

from chiron.api.routers.auth import TokenPayload, require_auth
from chiron.api.routers.chiron_privacy import (
    _check_account_password,
    _check_pin,
    _privacy,
    _token_key,
    _write_json,
    library_guard,
)
from chiron.multi_user.paths import USERS_ROOT

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/api/chiron/doctools",
    tags=["chiron-doctools"],
    dependencies=[Depends(library_guard())],
)

MAX_BYTES = 60 * 1024 * 1024
MAX_PAGES = 60
GRANT_TTL_S = 5 * 60
_MAX_VERIFY_FAILURES = 5
_VERIFY_LOCKOUT_SECONDS = 60

# (user_id, token_key) -> expiry epoch. In-memory on purpose: a
# backend restart must revoke signing sessions.
_grants: dict[tuple[str, str], float] = {}

OFFICE_EXTS = {".doc", ".docx", ".odt", ".rtf", ".xls", ".xlsx", ".ods", ".ppt", ".pptx", ".odp", ".txt", ".md", ".csv", ".html", ".htm"}
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff"}


# ── helpers ──────────────────────────────────────────────────────────


def _user_dir(user_id: str) -> Path:
    safe = "".join(c for c in user_id if c.isalnum() or c in ("-", "_")) or "local"
    d = USERS_ROOT / safe / "chiron"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _ext(filename: str) -> str:
    return Path(filename or "").suffix.lower()


def _base(filename: str) -> str:
    return Path(filename or "dokumen").stem or "dokumen"


async def _entry_and_bytes(user_id: str, file_id: str) -> tuple[dict[str, Any], bytes]:
    from chiron.api.routers.chiron_storage import fetch_library_doc_bytes
    from chiron.services.storage import file_library as _fl

    store = _fl.get_file_library_store()
    entry = await store.get_file(file_id)
    if entry is None or entry.get("is_deleted"):
        raise HTTPException(404, "File not found")
    data = await fetch_library_doc_bytes(user_id, entry)
    if data is None:
        raise HTTPException(404, "File not found")
    if len(data) > MAX_BYTES:
        raise HTTPException(413, "File too large")
    return entry, data


async def _save_new(user_id: str, data: bytes, filename: str, mime: str) -> dict[str, Any]:
    """Save conversion output as a NEW Library document (shared ingest)."""
    from chiron.api.routers.chiron_library import _kb_add_doc
    from chiron.api.routers.chiron_storage import place_library_doc
    from chiron.services.storage import file_library as _fl

    store = _fl.get_file_library_store()
    entry = await store.add_file(data=data, filename=filename, mime_type=mime)
    try:
        await place_library_doc(user_id, entry, data)
    except Exception:
        logger.exception("doctools: storage placement failed for %s", filename)
    try:
        await _kb_add_doc(entry, user_id)
    except Exception:
        logger.exception("doctools: KB mirror failed for %s", filename)
    return {"id": entry["id"], "filename": filename, "mime_type": mime, "size_bytes": len(data)}


def _fail(detail: str) -> HTTPException:
    return HTTPException(400, detail)


# ── conversions (sync workers, run in a thread) ─────────────────────


def _pdf_to_docx(data: bytes) -> bytes:
    from pdf2docx import Converter

    with tempfile.TemporaryDirectory() as td:
        src = Path(td) / "in.pdf"
        dst = Path(td) / "out.docx"
        src.write_bytes(data)
        cv = Converter(str(src))
        try:
            cv.convert(str(dst))
        finally:
            cv.close()
        return dst.read_bytes()


def _office_to_pdf(data: bytes, filename: str) -> bytes:
    with tempfile.TemporaryDirectory() as td:
        src = Path(td) / (filename or "in.bin")
        src.write_bytes(data)
        proc = subprocess.run(
            ["soffice", "--headless", "--norestore", "--convert-to", "pdf", "--outdir", td, str(src)],
            capture_output=True, timeout=240,
        )
        out = Path(td) / (src.stem + ".pdf")
        if proc.returncode != 0 or not out.exists():
            raise ValueError("office conversion failed")
        return out.read_bytes()


def _images_to_pdf(images: list[bytes]) -> bytes:
    from PIL import Image

    pages = []
    for raw in images:
        im = Image.open(io.BytesIO(raw))
        if im.mode in ("RGBA", "LA", "P"):
            im = im.convert("RGB")
        pages.append(im)
    if not pages:
        raise ValueError("no images")
    buf = io.BytesIO()
    pages[0].save(buf, "PDF", save_all=True, append_images=pages[1:])
    return buf.getvalue()


def _pdf_to_images(data: bytes) -> list[bytes]:
    import fitz

    doc = fitz.open(stream=data, filetype="pdf")
    out = []
    for page in doc:
        pix = page.get_pixmap(dpi=150)
        out.append(pix.tobytes("png"))
    return out


def _pdf_to_text(data: bytes, fmt: str) -> str:
    if fmt == "md":
        import pymupdf4llm

        with tempfile.TemporaryDirectory() as td:
            src = Path(td) / "in.pdf"
            src.write_bytes(data)
            return pymupdf4llm.to_markdown(str(src))
    import fitz

    doc = fitz.open(stream=data, filetype="pdf")
    return "\n\n".join(page.get_text() for page in doc)


def _merge_pdfs(datas: list[bytes]) -> bytes:
    from pypdf import PdfReader, PdfWriter

    writer = PdfWriter()
    for data in datas:
        reader = PdfReader(io.BytesIO(data))
        for page in reader.pages:
            writer.add_page(page)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _split_pdf(data: bytes, from_page: int, to_page: int) -> bytes:
    from pypdf import PdfReader, PdfWriter

    reader = PdfReader(io.BytesIO(data))
    total = len(reader.pages)
    lo = max(1, from_page)
    hi = min(total, to_page)
    if lo > hi:
        raise ValueError("invalid page range")
    writer = PdfWriter()
    for i in range(lo - 1, hi):
        writer.add_page(reader.pages[i])
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _note_to_pdf(title: str, body: str) -> bytes:
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.styles import getSampleStyleSheet
    from reportlab.lib.units import mm
    from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer

    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=A4, leftMargin=18 * mm, rightMargin=18 * mm, topMargin=18 * mm, bottomMargin=18 * mm)
    styles = getSampleStyleSheet()
    story: list[Any] = []
    if title.strip():
        story.append(Paragraph(_xml(title.strip()), styles["Title"]))
        story.append(Spacer(1, 6 * mm))
    for raw in (body or "").splitlines():
        line = raw.strip()
        if not line:
            story.append(Spacer(1, 3 * mm))
            continue
        style = styles["BodyText"]
        if line.startswith("### "):
            line, style = line[4:], styles["Heading3"]
        elif line.startswith("## "):
            line, style = line[3:], styles["Heading2"]
        elif line.startswith("# "):
            line, style = line[2:], styles["Heading1"]
        elif line.startswith("- ") or line.startswith("* "):
            line = "• " + line[2:]
        story.append(Paragraph(_xml(line), style))
    doc.build(story)
    return buf.getvalue()


def _xml(text: str) -> str:
    return (
        text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    )


def _apply_signature(pdf: bytes, png: bytes, page_no: int, x: float, y: float, w: float) -> bytes:
    import fitz
    from PIL import Image

    doc = fitz.open(stream=pdf, filetype="pdf")
    if page_no < 1 or page_no > len(doc):
        raise ValueError("page out of range")
    page = doc[page_no - 1]
    im = Image.open(io.BytesIO(png))
    aspect = im.height / max(1, im.width)
    pw, ph = page.rect.width, page.rect.height
    width = max(20.0, min(w, 1.0)) * pw
    height = width * aspect
    left = max(0.0, min(x, 1.0)) * pw
    top = max(0.0, min(y, 1.0)) * ph
    left = min(left, pw - width)
    top = min(top, ph - height)
    rect = fitz.Rect(left, top, left + width, top + height)
    page.insert_image(rect, stream=png)
    buf = io.BytesIO()
    doc.save(buf, deflate=True)
    return buf.getvalue()


# ── request models ───────────────────────────────────────────────────


class FileReq(BaseModel):
    file_id: str
    lang: str = "id"


class TextReq(FileReq):
    format: str = Field(default="md", pattern=r"^(md|txt)$")


class FilesReq(BaseModel):
    file_ids: list[str] = Field(min_length=1, max_length=40)
    lang: str = "id"


class SplitReq(FileReq):
    from_page: int = Field(ge=1)
    to_page: int = Field(ge=1)


class NoteReq(BaseModel):
    note_id: str
    lang: str = "id"


class VerifyReq(BaseModel):
    pin: str | None = None
    password: str | None = None


class SaveSignatureReq(BaseModel):
    image_png_base64: str = Field(min_length=50, max_length=8_000_000)


class SignReq(BaseModel):
    file_id: str
    page: int = Field(ge=1)
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)
    w: float = Field(gt=0, le=1)
    image_png_base64: str | None = Field(default=None, max_length=8_000_000)
    lang: str = "id"


def _names(lang: str) -> dict[str, str]:
    if lang.startswith("en"):
        return {"word": "Word", "pdf": "PDF", "page": "page", "pages": "pages", "text": "text", "combined": "Combined images", "merged": "Merged", "signed": "signed"}
    return {"word": "Word", "pdf": "PDF", "page": "halaman", "pages": "halaman", "text": "teks", "combined": "Gabungan gambar", "merged": "Gabungan", "signed": "ditandatangani"}


# ── conversion endpoints ─────────────────────────────────────────────


@router.post("/convert/pdf-to-docx")
async def pdf_to_docx(payload: FileReq, user: TokenPayload = Depends(require_auth)):
    entry, data = await _entry_and_bytes(user.user_id, payload.file_id)
    if _ext(entry["filename"]) != ".pdf":
        raise _fail("not a PDF")
    try:
        out = await asyncio.to_thread(_pdf_to_docx, data)
    except Exception as exc:
        logger.warning("pdf-to-docx failed: %s", exc)
        raise _fail("conversion failed")
    name = f"{_base(entry['filename'])} ({_names(payload.lang)['word']}).docx"
    return {"created": await _save_new(user.user_id, out, name, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")}


@router.post("/convert/office-to-pdf")
async def office_to_pdf(payload: FileReq, user: TokenPayload = Depends(require_auth)):
    entry, data = await _entry_and_bytes(user.user_id, payload.file_id)
    if _ext(entry["filename"]) not in OFFICE_EXTS:
        raise _fail("not an office document")
    try:
        out = await asyncio.to_thread(_office_to_pdf, data, entry["filename"])
    except Exception as exc:
        logger.warning("office-to-pdf failed: %s", exc)
        raise _fail("conversion failed")
    name = f"{_base(entry['filename'])} ({_names(payload.lang)['pdf']}).pdf"
    return {"created": await _save_new(user.user_id, out, name, "application/pdf")}


@router.post("/convert/pdf-to-images")
async def pdf_to_images(payload: FileReq, user: TokenPayload = Depends(require_auth)):
    entry, data = await _entry_and_bytes(user.user_id, payload.file_id)
    if _ext(entry["filename"]) != ".pdf":
        raise _fail("not a PDF")
    try:
        images = await asyncio.to_thread(_pdf_to_images, data)
    except Exception as exc:
        logger.warning("pdf-to-images failed: %s", exc)
        raise _fail("conversion failed")
    if len(images) > MAX_PAGES:
        raise _fail("too many pages")
    n = _names(payload.lang)
    created = []
    for i, png in enumerate(images):
        created.append(await _save_new(user.user_id, png, f"{_base(entry['filename'])} - {n['page']} {i + 1}.png", "image/png"))
    return {"created_list": created}


@router.post("/convert/pdf-to-text")
async def pdf_to_text(payload: TextReq, user: TokenPayload = Depends(require_auth)):
    entry, data = await _entry_and_bytes(user.user_id, payload.file_id)
    if _ext(entry["filename"]) != ".pdf":
        raise _fail("not a PDF")
    try:
        text = await asyncio.to_thread(_pdf_to_text, data, payload.format)
    except Exception as exc:
        logger.warning("pdf-to-text failed: %s", exc)
        raise _fail("conversion failed")
    n = _names(payload.lang)
    if payload.format == "md":
        name, mime = f"{_base(entry['filename'])} ({n['text']}).md", "text/markdown"
    else:
        name, mime = f"{_base(entry['filename'])} ({n['text']}).txt", "text/plain"
    return {"created": await _save_new(user.user_id, text.encode("utf-8"), name, mime)}


@router.post("/convert/images-to-pdf")
async def images_to_pdf(payload: FilesReq, user: TokenPayload = Depends(require_auth)):
    datas = []
    for fid in payload.file_ids:
        entry, data = await _entry_and_bytes(user.user_id, fid)
        if _ext(entry["filename"]) not in IMAGE_EXTS and not (entry.get("mime_type") or "").startswith("image/"):
            raise _fail("not an image")
        datas.append(data)
    try:
        out = await asyncio.to_thread(_images_to_pdf, datas)
    except Exception as exc:
        logger.warning("images-to-pdf failed: %s", exc)
        raise _fail("conversion failed")
    name = f"{_names(payload.lang)['combined']}.pdf"
    return {"created": await _save_new(user.user_id, out, name, "application/pdf")}


@router.post("/convert/merge-pdf")
async def merge_pdf(payload: FilesReq, user: TokenPayload = Depends(require_auth)):
    datas = []
    for fid in payload.file_ids:
        entry, data = await _entry_and_bytes(user.user_id, fid)
        if _ext(entry["filename"]) != ".pdf":
            raise _fail("not a PDF")
        datas.append(data)
    if len(datas) < 2:
        raise _fail("need at least two PDFs")
    try:
        out = await asyncio.to_thread(_merge_pdfs, datas)
    except Exception as exc:
        logger.warning("merge-pdf failed: %s", exc)
        raise _fail("conversion failed")
    name = f"{_names(payload.lang)['merged']}.pdf"
    return {"created": await _save_new(user.user_id, out, name, "application/pdf")}


@router.post("/convert/split-pdf")
async def split_pdf(payload: SplitReq, user: TokenPayload = Depends(require_auth)):
    entry, data = await _entry_and_bytes(user.user_id, payload.file_id)
    if _ext(entry["filename"]) != ".pdf":
        raise _fail("not a PDF")
    try:
        out = await asyncio.to_thread(_split_pdf, data, payload.from_page, payload.to_page)
    except Exception as exc:
        logger.warning("split-pdf failed: %s", exc)
        raise _fail("conversion failed")
    n = _names(payload.lang)
    name = f"{_base(entry['filename'])} ({n['pages']} {payload.from_page}-{payload.to_page}).pdf"
    return {"created": await _save_new(user.user_id, out, name, "application/pdf")}


@router.post("/convert/note-to-pdf")
async def note_to_pdf(payload: NoteReq, user: TokenPayload = Depends(require_auth)):
    from chiron.api.routers.chiron_notes import _read_notes

    note = next((x for x in _read_notes(user.user_id) if x["id"] == payload.note_id), None)
    if note is None:
        raise HTTPException(404, "Note not found")
    try:
        out = await asyncio.to_thread(_note_to_pdf, str(note.get("title") or ""), str(note.get("body") or ""))
    except Exception as exc:
        logger.warning("note-to-pdf failed: %s", exc)
        raise _fail("conversion failed")
    name = f"{(note.get('title') or 'Catatan').strip() or 'Catatan'}.pdf"
    return {"created": await _save_new(user.user_id, out, name, "application/pdf")}


# ── signature gate ───────────────────────────────────────────────────


def _grant_live(user_id: str, token_key: str) -> bool:
    exp = _grants.get((user_id, token_key))
    if exp is None:
        return False
    if exp < time.time():
        _grants.pop((user_id, token_key), None)
        return False
    return True


def _require_grant(user_id: str, authorization: str | None, dt_token: str | None) -> None:
    if not _grant_live(user_id, _token_key(authorization, dt_token)):
        raise HTTPException(403, "signature verification required")


def _signature_path(user_id: str) -> Path:
    return _user_dir(user_id) / "signature.png"


@router.get("/signature/status")
async def signature_status(
    user: TokenPayload = Depends(require_auth),
    authorization: str | None = Header(default=None, alias="Authorization"),
    dt_token: str | None = Cookie(default=None),
):
    privacy = _privacy(user.user_id)
    return {
        "pin_set": bool(privacy.get("pin")),
        "has_signature": _signature_path(user.user_id).exists(),
        "verified": _grant_live(user.user_id, _token_key(authorization, dt_token)),
    }


@router.post("/signature/verify")
async def signature_verify(
    payload: VerifyReq,
    user: TokenPayload = Depends(require_auth),
    authorization: str | None = Header(default=None, alias="Authorization"),
    dt_token: str | None = Cookie(default=None),
):
    privacy = _privacy(user.user_id)
    failures = privacy.get("verify_failures") or {}
    if float(failures.get("locked_until") or 0) > time.time():
        raise HTTPException(429, "Too many attempts; try again shortly")
    pin_set = bool(privacy.get("pin"))
    if pin_set:
        ok = bool(payload.pin) and _check_pin(user.user_id, payload.pin.strip())
    else:
        ok = bool(payload.password) and _check_account_password(user.username, payload.password)
    if not ok:
        count = int(failures.get("count") or 0) + 1
        record: dict[str, Any] = {"count": count}
        if count >= _MAX_VERIFY_FAILURES:
            record = {"count": 0, "locked_until": time.time() + _VERIFY_LOCKOUT_SECONDS}
        privacy["verify_failures"] = record
        _write_json(user.user_id, "privacy.json", privacy)
        raise HTTPException(403, "Incorrect PIN" if pin_set else "Incorrect password")
    if failures:
        privacy.pop("verify_failures", None)
        _write_json(user.user_id, "privacy.json", privacy)
    key = _token_key(authorization, dt_token)
    _grants[(user.user_id, key)] = time.time() + GRANT_TTL_S
    return {"verified": True, "pin_set": pin_set}


@router.put("/signature")
async def save_signature(
    payload: SaveSignatureReq,
    user: TokenPayload = Depends(require_auth),
    authorization: str | None = Header(default=None, alias="Authorization"),
    dt_token: str | None = Cookie(default=None),
):
    _require_grant(user.user_id, authorization, dt_token)
    try:
        raw = base64.b64decode(payload.image_png_base64.split(",")[-1], validate=True)
        from PIL import Image

        im = Image.open(io.BytesIO(raw))
        im.verify()
    except Exception:
        raise _fail("invalid image")
    if len(raw) > 4 * 1024 * 1024:
        raise HTTPException(413, "Image too large")
    _signature_path(user.user_id).write_bytes(raw)
    return {"saved": True}


@router.get("/signature/image")
async def signature_image(
    user: TokenPayload = Depends(require_auth),
    authorization: str | None = Header(default=None, alias="Authorization"),
    dt_token: str | None = Cookie(default=None),
):
    _require_grant(user.user_id, authorization, dt_token)
    path = _signature_path(user.user_id)
    if not path.exists():
        raise HTTPException(404, "No signature saved")
    return Response(content=path.read_bytes(), media_type="image/png")


@router.delete("/signature")
async def delete_signature(
    user: TokenPayload = Depends(require_auth),
    authorization: str | None = Header(default=None, alias="Authorization"),
    dt_token: str | None = Cookie(default=None),
):
    _require_grant(user.user_id, authorization, dt_token)
    path = _signature_path(user.user_id)
    if path.exists():
        path.unlink()
    return {"deleted": True}


@router.post("/sign")
async def sign_document(
    payload: SignReq,
    user: TokenPayload = Depends(require_auth),
    authorization: str | None = Header(default=None, alias="Authorization"),
    dt_token: str | None = Cookie(default=None),
):
    _require_grant(user.user_id, authorization, dt_token)
    if payload.image_png_base64:
        try:
            png = base64.b64decode(payload.image_png_base64.split(",")[-1], validate=True)
        except Exception:
            raise _fail("invalid image")
    else:
        path = _signature_path(user.user_id)
        if not path.exists():
            raise _fail("no signature saved")
        png = path.read_bytes()
    entry, data = await _entry_and_bytes(user.user_id, payload.file_id)
    if _ext(entry["filename"]) != ".pdf":
        raise _fail("not a PDF")
    try:
        out = await asyncio.to_thread(_apply_signature, data, png, payload.page, payload.x, payload.y, payload.w)
    except Exception as exc:
        logger.warning("sign failed: %s", exc)
        raise _fail("signing failed")
    name = f"{_base(entry['filename'])} ({_names(payload.lang)['signed']}).pdf"
    return {"created": await _save_new(user.user_id, out, name, "application/pdf")}
