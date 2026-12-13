"""Chiron sample data ("data contoh") — fork addition, ADMIN ONLY.

Seeds the admin's own workspace with clearly-marked sample content so
every app can be tried and screenshotted without real data:

- Library: a "Contoh" folder with a generated PDF, a DOCX, a Markdown
  document, and an image (the image also shows up in the Gallery).
- Calendar: five "[Contoh]" events spread over today / tomorrow /
  this week (they also fill the sidebar's Reminder - Weekly group).
- Notes: three "[Contoh]" notes, one pinned.
- Tasks: one task generated through the REAL deep_question path, plus
  one fixed-question task (notebook upserts) with three questions
  pre-answered (one wrong) so progress, score, and the review queue
  are visible immediately.
- Memory: sample facts appended to the L3 profile/preferences docs
  through the normal document overwrite path. The FULL prior content
  of every memory doc is snapshotted into the manifest first and
  restored byte-for-byte on cleanup.
- Chat: one sample conversation created through the real session
  store; both messages are explicitly labelled as sample content
  (nothing is presented as genuine model output).

Email is intentionally NOT seeded (they need real
accounts); the Settings panel says so.

Everything created is recorded in a per-user manifest
(chiron/seed-manifest.json). Create is idempotent: a second run while
a manifest exists changes nothing. Cleanup removes exactly what the
manifest lists and restores the memory snapshot.

Endpoints (all admin-only):
- GET  /api/chiron/seed/status
- POST /api/chiron/seed/create   {tz}
- POST /api/chiron/seed/cleanup
"""

from __future__ import annotations

import asyncio
import io
import json
import logging
import time
import uuid
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from chiron.api.routers.auth import TokenPayload, require_admin
from chiron.multi_user.paths import USERS_ROOT

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/chiron/seed", tags=["chiron-seed"])

FOLDER = "Contoh"
MARK = "[Contoh]"


# ── manifest ─────────────────────────────────────────────────────────


def _user_dir(user_id: str) -> Path:
    safe = "".join(c for c in user_id if c.isalnum() or c in ("-", "_")) or "local"
    d = USERS_ROOT / safe / "chiron"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _manifest_path(user_id: str) -> Path:
    return _user_dir(user_id) / "seed-manifest.json"


def _read_manifest(user_id: str) -> dict[str, Any] | None:
    path = _manifest_path(user_id)
    try:
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("created_at"):
                return data
    except Exception:
        pass
    return None


def _write_manifest(user_id: str, data: dict[str, Any]) -> None:
    _manifest_path(user_id).write_text(
        json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8"
    )


def _status(manifest: dict[str, Any] | None) -> dict[str, Any]:
    if not manifest:
        return {"exists": False}
    return {
        "exists": True,
        "created_at": manifest.get("created_at"),
        "counts": {
            "library": len(manifest.get("library_ids") or []),
            "calendar": len(manifest.get("event_ids") or []),
            "notes": len(manifest.get("note_ids") or []),
            "tasks": len(manifest.get("task_ids") or []),
            "memory_facts": int(manifest.get("memory_facts") or 0),
            "chat": 1 if manifest.get("session_id") else 0,
        },
    }


@router.get("/status")
async def seed_status(user: TokenPayload = Depends(require_admin)):
    return _status(_read_manifest(user.user_id))


# ── sample file bytes ────────────────────────────────────────────────


def _sample_pdf() -> bytes:
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    cv = canvas.Canvas(buf, pagesize=A4)
    cv.setFont("Helvetica-Bold", 16)
    cv.drawString(56, 780, "Panduan Belajar Efektif (Contoh)")
    cv.setFont("Helvetica", 11)
    lines = [
        "Dokumen ini adalah CONTOH yang dibuat otomatis untuk mencoba",
        "fitur Perpustakaan dan Pembaca PDF di Chiron. Isinya bukan data asli.",
        "",
        "1. Buat jadwal belajar singkat setiap hari, 25 menit per sesi.",
        "2. Setelah membaca, buat soal latihan dari bahan yang baru dipelajari.",
        "3. Ulangi soal yang pernah salah sampai benar-benar paham.",
        "4. Catat hal penting dengan kata-katamu sendiri.",
    ]
    y = 748
    for line in lines:
        cv.drawString(56, y, line)
        y -= 20
    cv.showPage()
    cv.setFont("Helvetica-Bold", 13)
    cv.drawString(56, 780, "Halaman 2 - Contoh")
    cv.setFont("Helvetica", 11)
    cv.drawString(56, 748, "Halaman kedua dokumen contoh. Gunakan halaman ini untuk")
    cv.drawString(56, 728, "mencoba mode tanda tangan di Pembaca PDF.")
    cv.showPage()
    cv.save()
    return buf.getvalue()


def _sample_docx() -> bytes:
    from docx import Document

    doc = Document()
    doc.add_heading("Proposal Kegiatan (Contoh)", level=1)
    doc.add_paragraph(
        "Dokumen Word contoh untuk mencoba fitur ubah ke PDF di Perpustakaan. "
        "Isinya hanya contoh dan bukan data asli."
    )
    doc.add_paragraph(
        "Kegiatan belajar kelompok akan diadakan setiap Jumat sore, "
        "membahas soal-soal latihan dari tugas minggu berjalan."
    )
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def _sample_png() -> bytes:
    from PIL import Image, ImageDraw

    im = Image.new("RGB", (640, 400), (28, 24, 20))
    dr = ImageDraw.Draw(im)
    for i in range(40):
        shade = 40 + i * 4
        dr.line([(0, i * 10), (640, i * 10)], fill=(shade, shade - 12, 30))
    dr.ellipse([240, 90, 400, 250], fill=(205, 116, 56))
    dr.text((252, 285), "GAMBAR CONTOH", fill=(255, 240, 220))
    dr.text((190, 312), "dibuat otomatis untuk mencoba Galeri", fill=(230, 215, 195))
    buf = io.BytesIO()
    im.save(buf, "PNG")
    return buf.getvalue()


_SAMPLE_MD = """# Catatan Riset (Contoh)

Dokumen Markdown contoh untuk mencoba Perpustakaan Chiron.

## Ringkasan

- Fotosintesis adalah proses tumbuhan membuat makanan dari cahaya matahari.
- Klorofil menangkap cahaya di daun.
- Hasilnya glukosa dan oksigen.

Dokumen ini contoh dan aman dihapus dari panel Alat Uji di Pengaturan.
"""


# ── fixed sample task ────────────────────────────────────────────────

_FIXED_QUESTIONS = [
    {
        "question": "Apa ibu kota provinsi Jawa Barat?",
        "question_type": "choice",
        "options": {"A": "Bandung", "B": "Semarang", "C": "Surabaya", "D": "Medan"},
        "correct_answer": "A",
        "explanation": "Bandung adalah ibu kota provinsi Jawa Barat. Semarang ibu kota Jawa Tengah, Surabaya ibu kota Jawa Timur, dan Medan ibu kota Sumatra Utara.",
        "answer": "A", "rating": "good", "self_report": False,
    },
    {
        "question": "Sungai terpanjang di Indonesia adalah...",
        "question_type": "choice",
        "options": {"A": "Sungai Musi", "B": "Sungai Kapuas", "C": "Sungai Bengawan Solo", "D": "Sungai Mahakam"},
        "correct_answer": "B",
        "explanation": "Sungai Kapuas di Kalimantan Barat adalah sungai terpanjang di Indonesia, sekitar 1.143 km.",
        "answer": "A", "rating": "again", "self_report": False,  # answered WRONG on purpose
    },
    {
        "question": "Gunung tertinggi di Indonesia adalah...",
        "question_type": "choice",
        "options": {"A": "Gunung Semeru", "B": "Gunung Kerinci", "C": "Puncak Jaya", "D": "Gunung Rinjani"},
        "correct_answer": "C",
        "explanation": "Puncak Jaya di Papua adalah titik tertinggi Indonesia, sekitar 4.884 meter di atas permukaan laut.",
        "answer": None, "rating": None, "self_report": False,
    },
    {
        "question": "Sebutkan nama selat yang memisahkan Pulau Jawa dan Pulau Sumatra.",
        "question_type": "short_answer",
        "options": None,
        "correct_answer": "Selat Sunda",
        "explanation": "Selat Sunda memisahkan Pulau Jawa dan Pulau Sumatra, menghubungkan Laut Jawa dengan Samudra Hindia.",
        "answer": "Selat Sunda", "rating": "good", "self_report": True,
    },
    {
        "question": "Apa nama ibu kota negara Indonesia?",
        "question_type": "short_answer",
        "options": None,
        "correct_answer": "Jakarta",
        "explanation": "Jakarta adalah ibu kota negara Indonesia.",
        "answer": None, "rating": None, "self_report": True,
    },
]


# ── create ───────────────────────────────────────────────────────────


class CreateReq(BaseModel):
    tz: str = "UTC"


@router.post("/create")
async def seed_create(payload: CreateReq, user: TokenPayload = Depends(require_admin)):
    user_id = user.user_id
    existing = _read_manifest(user_id)
    if existing:
        return _status(existing)  # idempotent: never duplicate

    manifest: dict[str, Any] = {
        "created_at": time.time(),
        "library_ids": [],
        "folder_created": False,
        "note_ids": [],
        "event_ids": [],
        "task_ids": [],
        "entry_ids": [],
        "session_id": "",
        "memory_snapshot": {},
        "memory_facts": 0,
    }

    # ── Library ──
    from chiron.api.routers.chiron_doctools import _save_new

    files = [
        (_sample_pdf(), "Contoh - Panduan Belajar.pdf", "application/pdf"),
        (_sample_docx(), "Contoh - Proposal Kegiatan.docx",
         "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        (_SAMPLE_MD.encode("utf-8"), "Contoh - Catatan Riset.md", "text/markdown"),
        (_sample_png(), "Contoh - Gambar Oranye.png", "image/png"),
    ]
    for data, name, mime in files:
        created = await _save_new(user_id, data, name, mime)
        manifest["library_ids"].append(created["id"])
    meta_path = _user_dir(user_id) / "library-meta.json"
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8")) if meta_path.exists() else {}
    except Exception:
        meta = {}
    folders = list(meta.get("folders") or [])
    if FOLDER not in folders:
        folders.append(FOLDER)
        manifest["folder_created"] = True
    assignments = dict(meta.get("assignments") or {})
    for fid in manifest["library_ids"]:
        assignments[fid] = FOLDER
    meta_path.write_text(
        json.dumps({"folders": sorted(set(folders)), "assignments": assignments}, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )
    # The manifest is rewritten after EVERY section so a failure
    # halfway can never orphan data cleanup does not know about.
    _write_manifest(user_id, manifest)

    # ── Calendar ──
    from chiron.services.calendar.models import EventInput
    from chiron.services.calendar.store import get_calendar_store

    try:
        tz = ZoneInfo(payload.tz)
    except Exception:
        tz = ZoneInfo("UTC")
    now_local = datetime.now(tz)
    today = now_local.date()

    def at(day_offset: int, hh: int, mm: int) -> str:
        d = today + timedelta(days=day_offset)
        return datetime(d.year, d.month, d.day, hh, mm, tzinfo=tz).isoformat()

    def day(offset: int) -> str:
        return (today + timedelta(days=offset)).isoformat()

    cal_store = get_calendar_store()
    cal_entries = (cal_store.calendars() or {}).get("calendars") or []
    first = cal_entries[0] if cal_entries else None
    cal_id = first.get("id") if isinstance(first, dict) else getattr(first, "id", None)
    events = [
        EventInput(calendar_id=cal_id, title=f"{MARK} Sesi belajar kelompok", all_day=False,
                   start=at(0, 19, 0), end=at(0, 20, 0), tzid=payload.tz, reminders=[30],
                   notes="Acara contoh dari panel Alat Uji.", location=""),
        EventInput(calendar_id=cal_id, title=f"{MARK} Hari tanpa tugas", all_day=True,
                   start=day(0), end=day(1), tzid=payload.tz, reminders=[], notes="", location=""),
        EventInput(calendar_id=cal_id, title=f"{MARK} Kelas online contoh", all_day=False,
                   start=at(1, 9, 0), end=at(1, 10, 30), tzid=payload.tz, reminders=[10],
                   notes="Acara contoh dari panel Alat Uji.", location="Daring"),
        EventInput(calendar_id=cal_id, title=f"{MARK} Latihan soal bersama", all_day=False,
                   start=at(3, 15, 0), end=at(3, 16, 0), tzid=payload.tz, reminders=[30],
                   notes="Acara contoh dari panel Alat Uji.", location=""),
        EventInput(calendar_id=cal_id, title=f"{MARK} Ujian simulasi", all_day=False,
                   start=at(5, 8, 0), end=at(5, 9, 0), tzid=payload.tz, reminders=[60, 1440],
                   notes="Acara contoh dari panel Alat Uji.", location=""),
    ]
    for ev in events:
        created = await asyncio.to_thread(cal_store.create, ev)
        # CalendarStore.create returns {"event": <CalendarEvent>, ...}.
        event_obj = created.get("event") if isinstance(created, dict) else created
        eid = event_obj.get("id") if isinstance(event_obj, dict) else getattr(event_obj, "id", None)
        if eid:
            manifest["event_ids"].append(str(eid))
    _write_manifest(user_id, manifest)

    # ── Notes ──
    from chiron.api.routers.chiron_notes import _read_notes, _write_notes

    notes = _read_notes(user_id)
    samples = [
        ("[Contoh] Rencana belajar minggu ini", "Senin: matematika diskret\nRabu: biologi bab fotosintesis\nJumat: latihan soal campuran\n\nCatatan contoh dari panel Alat Uji.", True),
        ("[Contoh] Istilah penting biologi", "Klorofil: pigmen hijau penangkap cahaya.\nStomata: pori di daun untuk pertukaran gas.\nGlukosa: hasil utama fotosintesis.", False),
        ("[Contoh] Ide proyek kecil", "Buat kartu hafalan dari soal yang pernah salah, lalu ulangi tiap dua hari.", False),
    ]
    for title, body, pinned in samples:
        nid = uuid.uuid4().hex[:16]
        notes.append({
            "id": nid, "title": title, "body": body, "pinned": pinned,
            "created_at": time.time(), "updated_at": time.time(), "deleted_at": None,
        })
        manifest["note_ids"].append(nid)
    _write_notes(user_id, notes)
    _write_manifest(user_id, manifest)

    # ── Tasks ──
    from chiron.api.routers import chiron_tasks
    from chiron.services.practice.storage import PracticeStore
    from chiron.services.session import get_sqlite_session_store

    store = get_sqlite_session_store()
    fixed_id = "seed" + uuid.uuid4().hex[:12]
    tasks = chiron_tasks._read_tasks(user_id)
    tasks.append({
        "id": fixed_id, "title": "[Contoh] Geografi Indonesia", "topic": "Geografi Indonesia",
        "document_id": None, "document_title": "", "count": len(_FIXED_QUESTIONS),
        "difficulty": "easy", "due_date": None, "language": "id",
        "status": "ready", "error": "", "entry_ids": [],
        "created_at": time.time(), "updated_at": time.time(),
    })
    chiron_tasks._write_tasks(user_id, tasks)
    entry_ids: list[int] = []
    for i, q in enumerate(_FIXED_QUESTIONS):
        qid = f"seed-{fixed_id}-{i + 1}"
        await store.upsert_notebook_entries(None, [{
            "session_id": "", "origin_type": "document_analysis", "origin_ref": fixed_id,
            "turn_id": "", "question_id": qid, "question": q["question"],
            "question_type": q["question_type"], "options": q["options"],
            "correct_answer": q["correct_answer"], "explanation": q["explanation"],
            "difficulty": "easy", "user_answer": "", "source": "deep_question",
            "is_correct": False, "attempt_count": 0,
        }])
        entry = await store.find_notebook_entry_by_origin("document_analysis", fixed_id, qid, turn_id="")
        if entry and entry.get("id") is not None:
            entry_ids.append(int(entry["id"]))
    chiron_tasks._update_task(user_id, fixed_id, entry_ids=entry_ids)
    manifest["task_ids"].append(fixed_id)
    manifest["entry_ids"].extend(entry_ids)

    practice = PracticeStore(store.db_path)
    for q, eid in zip(_FIXED_QUESTIONS, entry_ids):
        if q["answer"] is None:
            continue
        await asyncio.to_thread(
            practice.review, eid, "seed" + uuid.uuid4().hex[:20], 0,
            q["rating"], q["answer"], self_report=bool(q["self_report"]),
        )

    # Real-generation task through the same path as the app.
    gen_id = "seed" + uuid.uuid4().hex[:12]
    tasks = chiron_tasks._read_tasks(user_id)
    tasks.append({
        "id": gen_id, "title": "[Contoh] Sistem Tata Surya", "topic": "Sistem Tata Surya dan planet-planetnya",
        "document_id": None, "document_title": "", "count": 5,
        "difficulty": "medium", "due_date": (today + timedelta(days=3)).isoformat(), "language": "id",
        "status": "generating", "error": "", "entry_ids": [],
        "created_at": time.time(), "updated_at": time.time(),
    })
    chiron_tasks._write_tasks(user_id, tasks)
    job = asyncio.get_running_loop().create_task(chiron_tasks._generate(user_id, gen_id))
    chiron_tasks._jobs[(user_id, gen_id)] = job
    manifest["task_ids"].append(gen_id)
    _write_manifest(user_id, manifest)

    # ── Memory (snapshot FIRST, then append sample facts) ──
    from chiron.services.memory import L3_SLOTS, SURFACES, get_memory_store

    mem = get_memory_store()
    snapshot: dict[str, str] = {}
    for layer, keys in (("L2", SURFACES), ("L3", L3_SLOTS)):
        for key in keys:
            try:
                snapshot[f"{layer}/{key}"] = mem.read_raw(layer, key)  # type: ignore[arg-type]
            except Exception:
                snapshot[f"{layer}/{key}"] = ""
    manifest["memory_snapshot"] = snapshot

    facts = {
        "profile": [
            "[Contoh] Pengguna sedang mempelajari sistem tata surya untuk ujian sains",
            "[Contoh] Pengguna suka belajar dengan kuis singkat dan latihan soal",
            "[Contoh] Pengguna menargetkan nilai bagus pada ujian sains semester ini",
        ],
        "preferences": [
            "[Contoh] Pengguna lebih suka penjelasan singkat dengan contoh nyata",
            "[Contoh] Pengguna paling fokus belajar pada malam hari",
        ],
    }
    counter = 0
    for slot, lines in facts.items():
        content = snapshot.get(f"L3/{slot}", "")
        add = ""
        for line in lines:
            counter += 1
            add += f"- {line} <!--m_SEED{counter:02d}-->\n"
        new_content = (content.rstrip("\n") + "\n" + add) if content.strip() else f"# {slot}\n\n{add}"
        await mem.overwrite_doc("L3", slot, new_content)  # type: ignore[arg-type]
    manifest["memory_facts"] = counter
    _write_manifest(user_id, manifest)

    # ── Chat (real session store; both messages labelled sample) ──
    session = await store.create_session(title="[Contoh] Percakapan perkenalan")
    sid = session.get("id") or session.get("session_id")
    if sid:
        await store.add_message(
            sid, "user",
            "[Contoh] Halo! Ini adalah percakapan contoh untuk melihat tampilan Chat di Chiron.",
            capability="chat",
        )
        await store.add_message(
            sid, "assistant",
            "[Contoh] Halo! Jawaban ini adalah contoh tampilan jawaban di Chat, dibuat dari panel "
            "Alat Uji di Pengaturan. Ini bukan jawaban asli dari AI. Kamu bisa menghapus data "
            "contoh kapan saja dari panel yang sama.",
            capability="chat",
        )
        manifest["session_id"] = sid

    _write_manifest(user_id, manifest)
    return _status(manifest)


# ── cleanup ──────────────────────────────────────────────────────────


async def _sweep_orphans(user_id: str, user: TokenPayload) -> dict[str, int]:
    """Remove seed leftovers the manifest does not know about.

    Every seed artefact carries an unmistakable marker ("[Contoh]"
    titles / "Contoh -" filenames / m_SEED memory anchors), so a
    title/filename sweep is precise. This guards against partial
    failures where a manifest was lost before cleanup could read it.
    """
    swept = {"library": 0, "calendar": 0, "notes": 0, "tasks": 0, "chat": 0}
    from chiron.api.routers.chiron_library import library_trash_move, library_trash_purge
    from chiron.services.storage import file_library as _fl

    try:
        store = _fl.get_file_library_store()
        for entry in await store.list_files(300):
            if (entry.get("filename") or "").startswith("Contoh -"):
                try:
                    await library_trash_move(entry["id"], user)
                    await library_trash_purge(entry["id"], user)
                    swept["library"] += 1
                except Exception:
                    pass
    except Exception:
        logger.exception("seed sweep: library")

    try:
        from chiron.services.calendar.store import get_calendar_store

        cal_store = get_calendar_store()
        _cals, events = await asyncio.to_thread(cal_store.export)
        for ev in events:
            title = ev.get("title") if isinstance(ev, dict) else getattr(ev, "title", "")
            eid = ev.get("id") if isinstance(ev, dict) else getattr(ev, "id", None)
            if eid and (title or "").startswith(MARK):
                try:
                    await asyncio.to_thread(cal_store.delete, str(eid), "all")
                    swept["calendar"] += 1
                except Exception:
                    pass
    except Exception:
        logger.exception("seed sweep: calendar")

    try:
        from chiron.api.routers.chiron_notes import _read_notes, _write_notes

        notes = _read_notes(user_id)
        kept = [n for n in notes if not (n.get("title") or "").startswith(MARK)]
        if len(kept) != len(notes):
            swept["notes"] = len(notes) - len(kept)
            _write_notes(user_id, kept)
    except Exception:
        logger.exception("seed sweep: notes")

    try:
        from chiron.api.routers import chiron_tasks
        from chiron.services.session import get_sqlite_session_store

        store = get_sqlite_session_store()
        tasks = chiron_tasks._read_tasks(user_id)
        doomed = [x for x in tasks if (x.get("title") or "").startswith(MARK)]
        if doomed:
            for x in doomed:
                for eid in x.get("entry_ids") or []:
                    try:
                        await store.delete_notebook_entry(int(eid))
                    except Exception:
                        pass
            chiron_tasks._write_tasks(
                user_id, [x for x in tasks if not (x.get("title") or "").startswith(MARK)])
            swept["tasks"] = len(doomed)
        sessions = await store.list_sessions(100)
        for s in sessions:
            if (s.get("title") or "").startswith(MARK):
                sid = s.get("id") or s.get("session_id")
                if sid:
                    try:
                        await store.soft_delete_session(sid)
                        await store.hard_delete_session(sid)
                        swept["chat"] += 1
                    except Exception:
                        pass
    except Exception:
        logger.exception("seed sweep: tasks/chat")
    return swept


@router.post("/cleanup")
async def seed_cleanup(user: TokenPayload = Depends(require_admin)):
    user_id = user.user_id
    manifest = _read_manifest(user_id)
    if not manifest:
        # No manifest: still sweep marker-carrying leftovers (and any
        # anchored sample memory facts) so a lost manifest can never
        # strand sample data in the workspace.
        swept = await _sweep_orphans(user_id, user)
        try:
            from chiron.services.memory import get_memory_store

            mem = get_memory_store()
            for slot in ("profile", "preferences"):
                content = mem.read_raw("L3", slot)  # type: ignore[arg-type]
                if "m_SEED" in content:
                    kept = [ln for ln in content.split("\n") if "m_SEED" not in ln]
                    await mem.overwrite_doc("L3", slot, "\n".join(kept))  # type: ignore[arg-type]
        except Exception:
            logger.exception("seed sweep: memory anchors")
        return {"cleaned": any(swept.values()), "swept": swept}
    removed = {"library": 0, "calendar": 0, "notes": 0, "tasks": 0, "chat": 0}

    # Library files: soft delete + purge through the real handlers.
    from chiron.api.routers.chiron_library import library_trash_move, library_trash_purge

    for fid in manifest.get("library_ids") or []:
        try:
            await library_trash_move(fid, user)
            await library_trash_purge(fid, user)
            removed["library"] += 1
        except Exception:
            logger.exception("seed cleanup: library %s", fid)
    # Folder: drop it only if the seed created it and it is now empty.
    meta_path = _user_dir(user_id) / "library-meta.json"
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8")) if meta_path.exists() else {}
        assignments = dict(meta.get("assignments") or {})
        for fid in manifest.get("library_ids") or []:
            assignments.pop(fid, None)
        folders = list(meta.get("folders") or [])
        if manifest.get("folder_created") and FOLDER in folders and FOLDER not in assignments.values():
            folders.remove(FOLDER)
        meta_path.write_text(
            json.dumps({"folders": folders, "assignments": assignments}, indent=2, ensure_ascii=False),
            encoding="utf-8",
        )
    except Exception:
        logger.exception("seed cleanup: library meta")

    # Calendar events.
    from chiron.services.calendar.store import get_calendar_store

    cal_store = get_calendar_store()
    for eid in manifest.get("event_ids") or []:
        try:
            await asyncio.to_thread(cal_store.delete, eid, "all")
            removed["calendar"] += 1
        except Exception:
            logger.exception("seed cleanup: event %s", eid)

    # Notes: drop the records entirely (same as purge).
    from chiron.api.routers.chiron_notes import _read_notes, _write_notes

    note_ids = set(manifest.get("note_ids") or [])
    if note_ids:
        kept = [n for n in _read_notes(user_id) if n.get("id") not in note_ids]
        removed["notes"] = len(_read_notes(user_id)) - len(kept)
        _write_notes(user_id, kept)

    # Tasks + their notebook entries.
    from chiron.api.routers import chiron_tasks
    from chiron.services.session import get_sqlite_session_store

    store = get_sqlite_session_store()
    task_ids = set(manifest.get("task_ids") or [])
    # Collect bound entry ids from the task records FIRST: the
    # generated task binds its entries after the manifest was written.
    entry_ids = set(manifest.get("entry_ids") or [])
    if task_ids:
        tasks = chiron_tasks._read_tasks(user_id)
        for x in tasks:
            if x["id"] in task_ids:
                entry_ids.update(int(e) for e in x.get("entry_ids") or [])
        chiron_tasks._write_tasks(user_id, [x for x in tasks if x["id"] not in task_ids])
        removed["tasks"] = len(task_ids)
    for eid in entry_ids:
        try:
            await store.delete_notebook_entry(int(eid))
        except Exception:
            logger.exception("seed cleanup: entry %s", eid)

    # Memory: restore the snapshot byte-for-byte.
    from chiron.services.memory import get_memory_store

    mem = get_memory_store()
    for compound, content in (manifest.get("memory_snapshot") or {}).items():
        layer, key = compound.split("/", 1)
        try:
            await mem.overwrite_doc(layer, key, content)  # type: ignore[arg-type]
        except Exception:
            logger.exception("seed cleanup: memory %s", compound)

    # Chat session: soft-delete then hard-delete so no sample
    # conversation lingers in the recycle bin either.
    if manifest.get("session_id"):
        try:
            await store.soft_delete_session(manifest["session_id"])
            await store.hard_delete_session(manifest["session_id"])
            removed["chat"] = 1
        except Exception:
            logger.exception("seed cleanup: session")

    # Belt and braces: sweep anything marker-carrying the manifest
    # missed (e.g. entries bound after the manifest was written).
    swept = await _sweep_orphans(user_id, user)
    for key, val in swept.items():
        removed[key] = removed.get(key, 0) + val

    _manifest_path(user_id).unlink(missing_ok=True)
    return {"cleaned": True, "removed": removed}
