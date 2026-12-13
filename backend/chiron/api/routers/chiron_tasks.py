"""Chiron "Tugas & Latihan" (Tasks & Practice) — fork addition.

A per-user assignment layer on top of the upstream question notebook +
practice engine:

- Tasks live in one JSON sidecar per user —
  data/users/<user_id>/chiron/tasks.json (same pattern as notes).
- Creating a task runs ONE deep_question turn in-process (the same
  pipeline Chat's Practice mode uses) in a throwaway session; the
  generated questions are upserted into the question notebook with
  origin_type="document_analysis", origin_ref=<task id>, and the
  resulting entry ids are bound to the task. The throwaway session is
  soft-deleted afterwards so it never clutters the conversation list.
- The runner-facing endpoints NEVER expose the answer key before the
  learner answers: /questions returns sanitized questions + practice
  state, and the solution (correct answer + explanation) is only
  released once the practice store shows a recorded review for that
  entry. Grading itself goes through the upstream practice endpoints
  (check / review with the SM-2 scheduler) — this router adds no
  parallel grading logic.
- Deleting a task removes only the task record; the questions stay in
  the user's question bank (they are bank entries first, task members
  second).

Endpoints (all under /api/chiron/tasks):
- GET    /                        task list (+ progress, last score)
- POST   /                        create + start generation
- GET    /review-queue            due review entries (sanitized)
- GET    /report                  per-question report aggregation
- POST   /report/analysis         cached LLM deep analysis of the report
- POST   /session-analysis        cached LLM weakness analysis of one session
- POST   /questions/sanitized     sanitized questions for entry ids
- GET    /questions/{id}/solution gated answer + explanation
- GET    /{task_id}               one task
- DELETE /{task_id}               delete the task record
- GET    /{task_id}/questions     sanitized questions bound to a task
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import time
import uuid
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, Form, HTTPException, Response, UploadFile
from pydantic import BaseModel, Field

from chiron.api.routers.auth import TokenPayload, require_auth
from chiron.multi_user.paths import USERS_ROOT
from chiron.services import chiron_voice_practice as _voice
from chiron.services.practice.storage import PracticeStore, question_key
from chiron.services.session import get_sqlite_session_store

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/chiron/tasks", tags=["chiron-tasks"])


def _uid(user: Any) -> str:
    """User id, or the local single user when auth is disabled."""
    return str(getattr(user, "user_id", "") or "local")

MAX_TASKS = 200
GEN_TIMEOUT_S = 20 * 60

# Two practice kinds (user decision 13 Dec 2026). Casual carries a
# learner level; professional is time-based, goal-driven, and has no
# level — its question count and time limit come from the agent's
# research into the goal's international standard.
PRACTICE_TYPES = {"casual", "professional"}
CASUAL_LEVELS = ["first-timer", "newbie", "intermediate", "advanced", "proficient"]
LEVEL_DIFFICULTY = {
    "first-timer": "easy", "newbie": "easy", "intermediate": "medium",
    "advanced": "hard", "proficient": "hard",
}
GOAL_TYPES = {"certification", "exam", "olympiad", "other"}


def _practice_meta(task: dict[str, Any]) -> dict[str, Any]:
    """Normalised practice-kind fields; legacy sets read as casual."""
    ptype = task.get("practice_type")
    if ptype not in PRACTICE_TYPES:
        ptype = "casual"
    level = task.get("level") if task.get("level") in CASUAL_LEVELS else None
    return {
        "practice_type": ptype,
        "level": level if ptype == "casual" else None,
        "count_source": task.get("count_source") or "user",
        "recommendation_reason": task.get("recommendation_reason") or "",
        "goal_type": task.get("goal_type") if ptype == "professional" else None,
        "goal_text": task.get("goal_text") or "" if ptype == "professional" else "",
        "time_limit_minutes": task.get("time_limit_minutes") if ptype == "professional" else None,
        "standard_basis": task.get("standard_basis") or "" if ptype == "professional" else "",
        "skills": sorted(
            {str(x).lower() for x in (task.get("skills") or [])}
            & {"listening", "speaking"}
        ),
        "last_session": task.get("last_session"),
    }

# Running generation jobs, keyed (user_id, task_id), so a delete can
# cancel one and a duplicate create cannot double-run.
_jobs: dict[tuple[str, str], asyncio.Task] = {}


# ── Sidecar store ────────────────────────────────────────────────────


def _user_dir(user_id: str) -> Path:
    safe = "".join(c for c in user_id if c.isalnum() or c in ("-", "_")) or "local"
    d = USERS_ROOT / safe / "chiron"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _read_tasks(user_id: str) -> list[dict[str, Any]]:
    path = _user_dir(user_id) / "tasks.json"
    try:
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("tasks"), list):
                return [x for x in data["tasks"] if isinstance(x, dict) and x.get("id")]
    except Exception:
        pass
    return []


def _write_tasks(user_id: str, tasks: list[dict[str, Any]]) -> None:
    path = _user_dir(user_id) / "tasks.json"
    path.write_text(
        json.dumps({"tasks": tasks}, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )


def _update_task(user_id: str, task_id: str, **fields: Any) -> dict[str, Any] | None:
    tasks = _read_tasks(user_id)
    for task in tasks:
        if task["id"] == task_id:
            task.update(fields)
            task["updated_at"] = time.time()
            _write_tasks(user_id, tasks)
            return task
    return None


# ── Progress + score (from the practice store) ───────────────────────


def _stats_sync(db_path: Path, entry_ids: list[int]) -> dict[str, Any]:
    """Answered count + last score for a set of notebook entries.

    Answered = the entry has at least one recorded review. Score =
    percent correct over each entry's LATEST objectively graded review
    (self-reported essay reviews carry correct=None and are excluded).
    """
    if not entry_ids:
        return {"answered": 0, "total": 0, "score": None}
    practice = PracticeStore(db_path)
    answered = 0
    for eid in entry_ids:
        try:
            if int(practice.state(int(eid)).get("review_count") or 0) > 0:
                answered += 1
        except Exception:
            continue
    graded = 0
    correct = 0
    try:
        with practice.connect() as conn:
            placeholders = ",".join("?" for _ in entry_ids)
            rows = conn.execute(
                f"SELECT entry_id, outcome_json FROM practice_review_events "
                f"WHERE entry_id IN ({placeholders}) ORDER BY reviewed_at ASC",  # nosec B608 - placeholders only
                [int(e) for e in entry_ids],
            ).fetchall()
        latest: dict[int, Any] = {}
        for row in rows:
            try:
                latest[int(row["entry_id"])] = json.loads(row["outcome_json"]).get("correct")
            except Exception:
                continue
        for value in latest.values():
            if value is True:
                graded += 1
                correct += 1
            elif value is False:
                graded += 1
    except Exception:
        pass
    return {
        "answered": answered,
        "total": len(entry_ids),
        "score": round(100 * correct / graded) if graded else None,
    }


def _public(task: dict[str, Any], stats: dict[str, Any]) -> dict[str, Any]:
    total = stats["total"]
    answered = stats["answered"]
    if task.get("status") == "ready" and total and answered >= total:
        status = "done"
    elif task.get("status") == "ready" and answered > 0:
        status = "in_progress"
    else:
        status = task.get("status") or "ready"
    return {
        "id": task["id"],
        "title": task.get("title", ""),
        "topic": task.get("topic", ""),
        "document_id": task.get("document_id"),
        "document_title": task.get("document_title", ""),
        "count": task.get("count", 0),
        "difficulty": task.get("difficulty", "medium"),
        "due_date": task.get("due_date"),
        "status": status,
        "gen_status": task.get("status"),
        "error": task.get("error", ""),
        "entry_ids": task.get("entry_ids", []),
        "answered": answered,
        "total_questions": total,
        "score": stats["score"],
        "created_at": task.get("created_at"),
        "updated_at": task.get("updated_at"),
        **_practice_meta(task),
    }


async def _public_list(user_id: str) -> list[dict[str, Any]]:
    tasks = _read_tasks(user_id)
    store = get_sqlite_session_store()
    out = []
    for task in tasks:
        stats = await asyncio.to_thread(
            _stats_sync, store.db_path, list(task.get("entry_ids") or [])
        )
        out.append(_public(task, stats))
    out.sort(key=lambda x: x.get("created_at") or 0, reverse=True)
    return out


def _sanitize(
    entry: dict[str, Any], state: dict[str, Any],
    voice: dict[str, Any] | None = None,
) -> dict[str, Any]:
    options = entry.get("options")
    if not options and entry.get("options_json"):
        try:
            options = json.loads(entry["options_json"])
        except Exception:
            options = None
    kind = str(entry.get("question_type") or "")
    voice_out = None
    if kind in {"listening", "speaking"}:
        src = (voice or {}).get("source") or {}
        voice_out = {
            "kind": kind,
            # Real recording stored on the instance; the transcript
            # is released only in review (or explicit reading mode).
            "has_audio": bool((voice or {}).get("audio_file")),
            "has_script": bool((voice or {}).get("audio_text")),
            "rubric": (voice or {}).get("rubric", "") if kind == "speaking" else "",
            "source": {
                "name": src.get("name", ""),
                "title": src.get("title", ""),
                "url": src.get("url", ""),
                "license": src.get("license", ""),
                "license_url": src.get("license_url", ""),
                "attribution": src.get("attribution", ""),
            } if kind == "listening" else None,
        }
    return {
        "entry_id": entry.get("id"),
        "question": entry.get("question", ""),
        "question_type": kind,
        "options": options or None,
        "difficulty": entry.get("difficulty", ""),
        "voice": voice_out,
        "state": {
            "version": state.get("version", 0),
            "review_count": state.get("review_count", 0),
            "due_at": state.get("due_at"),
            "is_mistake": bool(state.get("is_mistake")),
        },
    }


async def _sanitized_for(user_id: str, entry_ids: list[int]) -> list[dict[str, Any]]:
    store = get_sqlite_session_store()
    practice = PracticeStore(store.db_path)
    voices = _voice.voice_map(user_id)
    out = []
    for eid in entry_ids:
        entry = await store.get_notebook_entry(int(eid))
        if entry is None:
            continue
        state = await asyncio.to_thread(practice.state, int(eid))
        out.append(_sanitize(entry, state, voices.get(str(int(eid)))))
    return out


# ── Generation (one deep_question turn, in-process) ──────────────────

_DIFF_ID = {"easy": "mudah", "medium": "sedang", "hard": "sulit"}


def _prompt(task: dict[str, Any]) -> str:
    count = int(task.get("count") or 5)
    topic = (task.get("topic") or "").strip()
    diff = task.get("difficulty") or "medium"
    doc = (task.get("document_title") or "").strip()
    meta = _practice_meta(task)
    if (task.get("language") or "en") == "en":
        text = (
            f"Create {count} practice questions about this topic: {topic}. "
            f"Difficulty: {diff}. Most questions multiple choice, the rest "
            "short essay questions. Every question must include an answer "
            "key and an explanation."
        )
        if meta["practice_type"] == "casual" and meta["level"]:
            text += f" Learner level: {meta['level']}; calibrate wording and depth to that level."
        if meta["practice_type"] == "professional":
            text += (
                f" This is a timed professional practice set for the goal: "
                f"{meta['goal_text'] or meta['goal_type']}. Standard basis: "
                f"{meta['standard_basis']}. Time limit {meta['time_limit_minutes']} minutes "
                f"for {count} questions; match the real exam's format, "
                "question styles, and pacing."
            )
        if meta["skills"]:
            text += (
                f" This set also trains {', '.join(meta['skills'])}; keep "
                "the written questions in the same theme and level."
            )
        if doc:
            text += f' Use my Library document titled "{doc}" as the main source material for the questions.'
        return text
    text = (
        f"Buatkan {count} soal latihan tentang topik berikut: {topic}. "
        f"Tingkat kesulitan: {_DIFF_ID.get(diff, 'sedang')}. Sebagian besar "
        "soal pilihan ganda, sisanya soal uraian singkat. Setiap soal wajib "
        "punya kunci jawaban dan penjelasan."
    )
    if meta["practice_type"] == "casual" and meta["level"]:
        text += f" Level peserta: {meta['level']}; sesuaikan bahasa dan kedalaman soal dengan level itu."
    if meta["practice_type"] == "professional":
        text += (
            f" Ini set latihan profesional berwaktu untuk tujuan: "
            f"{meta['goal_text'] or meta['goal_type']}. Dasar standar: "
            f"{meta['standard_basis']}. Limit waktu {meta['time_limit_minutes']} menit "
            f"untuk {count} soal; ikuti format, gaya soal, dan tempo ujian aslinya."
        )
    if meta["skills"]:
        text += (
            f" Set ini juga melatih {', '.join(meta['skills'])}; soal "
            "tertulisnya tetap satu tema dan satu level dengan itu."
        )
    if doc:
        text += f' Gunakan dokumen Perpustakaan saya yang berjudul "{doc}" sebagai bahan utama pembuatan soal.'
    return text


def _collect_qa_pairs(node: Any, out: list[dict[str, Any]], seen: set[str]) -> None:
    # Dedupe by question TEXT: the pipeline reuses per-template ids
    # ("q_1", "q_2", ...) across events, so ids are not a safe key.
    if isinstance(node, dict):
        qa = node.get("qa_pair")
        if isinstance(qa, dict) and qa.get("question"):
            key = str(qa.get("question")).strip()
            if key and key not in seen:
                seen.add(key)
                out.append(qa)
        for value in node.values():
            _collect_qa_pairs(value, out, seen)
    elif isinstance(node, list):
        for value in node:
            _collect_qa_pairs(value, out, seen)


async def _run_generation_turn(
    task: dict[str, Any], count_override: int | None = None,
) -> tuple[list[dict[str, Any]], str | None, str]:
    """One deep_question turn; returns (qa_pairs, session_id, last_error).

    The count/difficulty/types MUST go through the turn config: the
    capability reads them from config_overrides (num_questions defaults
    to 1 when absent — prose in the prompt does not control it). The
    result payload rides in the terminal result event's metadata.
    """
    from chiron.app.facade import ChironApp

    count = int(count_override or task.get("count") or 5)
    n_choice = max(1, round(count * 0.7))
    per_type: dict[str, int] = {"choice": n_choice}
    if count - n_choice > 0:
        per_type["short_answer"] = count - n_choice
    topic = (task.get("topic") or "").strip()
    doc = (task.get("document_title") or "").strip()
    if doc:
        topic = f"{topic} (based on the library document titled \"{doc}\")"
    app = ChironApp()
    session, turn = await asyncio.wait_for(
        app.start_turn(
            {
                "content": _prompt(task),
                "capability": "deep_question",
                "language": task.get("language") or "en",
                "knowledge_bases": ["library"],
                "session_id": None,
                "config": {
                    "mode": "custom",
                    "topic": topic,
                    "num_questions": count,
                    "difficulty": task.get("difficulty") or "medium",
                    "question_types": list(per_type.keys()),
                    "per_type_counts": per_type,
                },
            }
        ),
        timeout=120,
    )
    session_id = None
    if isinstance(session, dict):
        session_id = session.get("id") or session.get("session_id")
    turn_id = (turn or {}).get("id") if isinstance(turn, dict) else None
    if not turn_id:
        raise RuntimeError("generation turn did not start")

    qa_pairs: list[dict[str, Any]] = []
    seen: set[str] = set()
    last_error = ""

    async def _consume() -> None:
        nonlocal last_error
        # Consume until the stream itself ends (the turn's terminal
        # state closes the subscription). Stage/tool events can carry
        # type "done"/"error", so they are not safe stop signals; the
        # outer wait_for bounds the wait.
        async for event in app.stream_turn(turn_id):
            _collect_qa_pairs(event, qa_pairs, seen)
            if isinstance(event, dict) and event.get("type") == "error":
                last_error = str(event.get("content") or "")[:300]

    await asyncio.wait_for(_consume(), timeout=GEN_TIMEOUT_S)
    return qa_pairs, session_id, last_error



def _voice_allocation(task: dict[str, Any]) -> dict[str, int]:
    """How many listening/speaking questions this set carries.

    Voice skills take about 40% of the set (at least one each when
    selected); the written pipeline fills the rest. A set of 1-2 with
    a voice skill is all voice, which is what the learner asked for.
    """
    skills = _practice_meta(task)["skills"]
    if not skills:
        return {}
    count = int(task.get("count") or 5)
    voice_total = max(len(skills), round(count * 0.4))
    voice_total = min(count, voice_total)
    base, extra = divmod(voice_total, len(skills))
    return {
        skill: base + (1 if i < extra else 0)
        for i, skill in enumerate(skills)
    }


async def _generate_voice_questions(
    user_id: str, task: dict[str, Any], allocation: dict[str, int]
) -> tuple[list[dict[str, Any]], str]:
    """Voice questions: speaking drafted, listening from real audio.

    Speaking prompts are drafted by the model with a rubric.
    Listening questions are written FROM the transcript of a real,
    clearly licensed recording found by discovery (LibriSpeech CC BY
    / Common Voice CC0) and downloaded to the learner's folder —
    never TTS, never an invented script. When no suitable licensed
    recording exists for the theme, listening is skipped and the
    returned note says so honestly so the set can offer other types.
    Returns (questions, honest_note).
    """
    from chiron.services.chiron_practice import _clean_question
    from chiron.services.llm import complete as llm_complete

    meta = _practice_meta(task)
    lang_name = "English" if (task.get("language") or "en") == "en" else "Bahasa Indonesia"
    kind_line = (
        f"casual level {meta['level']}" if meta["practice_type"] == "casual"
        else f"professional, goal {meta['goal_text'] or meta['goal_type']}, "
             f"standard: {meta['standard_basis']}, "
             f"time limit {meta['time_limit_minutes']} minutes"
    )
    out: list[dict[str, Any]] = []
    notes: list[str] = []

    # ── Listening from real licensed recordings ──
    listening_wanted = allocation.get("listening", 0)
    if listening_wanted:
        candidates = await _voice.discover_listening(
            topic=task.get("topic", ""),
            goal_text=meta["goal_text"],
            language=task.get("language") or "en",
            count=listening_wanted,
        )
        usable: list[dict[str, Any]] = []
        for cand in candidates:
            try:
                data, ext = await _voice.download_audio(cand["audio_url"])
            except ValueError:
                continue
            cand = {**cand, "audio_file": _voice.store_audio(user_id, data, ext)}
            usable.append(cand)
        if not usable:
            notes.append(
                "Soal listening tidak dibuat: tidak ditemukan audio asli "
                "berlisensi jelas (public domain/Creative Commons) dengan "
                "transkrip yang cocok untuk tema/level/tujuan ini. "
                "Coba tema listening yang lebih umum, atau pakai tipe "
                "soal lain. Audio tidak diganti TTS."
            )
        else:
            prompt = (
                "Write listening comprehension questions FROM these real "
                "recording transcripts. Every question must be decidable "
                "from listening to its transcript alone; never invent "
                "details that are not in the transcript.\n"
                f"Theme: {task.get('topic', '')}. Practice kind: {kind_line}. "
                f"Difficulty: {task.get('difficulty', 'medium')}. "
                f"Write questions/options/explanations in {lang_name}. "
                "For IELTS goals use IELTS listening question styles, "
                "but the recording is a real licensed excerpt, not an "
                "official IELTS recording.\n"
                + "\n".join(
                    f"[{i}] Transcript: {c['transcript']}"
                    for i, c in enumerate(usable)
                )
                + "\nReturn ONLY a JSON array with one item per transcript: "
                '{"index": int, "question": "...", '
                '"options": ["A", "B", "C", "D"], '
                '"correct_answer": "A|B|C|D", "explanation": "..."}'
            )
            try:
                text = await asyncio.wait_for(
                    llm_complete(prompt, max_retries=1), timeout=180
                )
                raw = re.sub(r"^```(?:json)?\s*|\s*```$", "", (text or "").strip())
                data = json.loads(raw[raw.find("["):raw.rfind("]") + 1])
            except Exception as exc:  # noqa: BLE001
                data = []
                notes.append(
                    f"Soal listening gagal dibuat dari transkrip: {exc}"[:220]
                )
            for item in data if isinstance(data, list) else []:
                if not isinstance(item, dict):
                    continue
                try:
                    cand = usable[int(item.get("index"))]
                except (TypeError, ValueError, IndexError):
                    continue
                try:
                    q = _clean_question({
                        "question_type": "listening",
                        "question": item.get("question"),
                        "options": item.get("options"),
                        "correct_answer": item.get("correct_answer"),
                        "explanation": item.get("explanation"),
                        "audio_text": cand["transcript"],
                        "audio_url": cand["audio_url"],
                        "source_name": cand["source"]["name"],
                        "source_title": cand["source"]["title"],
                        "source_url": cand["source"]["url"],
                        "license": cand["source"]["license"],
                        "license_url": cand["source"]["license_url"],
                        "attribution": cand["source"]["attribution"],
                    }, len(out))
                except ValueError:
                    continue
                q["audio_file"] = cand["audio_file"]
                out.append(q)

    # ── Speaking prompts with rubric ──
    speaking_wanted = allocation.get("speaking", 0)
    if speaking_wanted:
        prompt = (
            f"Draft {speaking_wanted} speaking practice prompts about: "
            f"{task.get('topic', '')}.\n"
            f"Practice kind: {kind_line}. Difficulty: "
            f"{task.get('difficulty', 'medium')}. Write in {lang_name} "
            "(the prompt uses the language being practised when the "
            "topic is language learning). For IELTS goals follow the "
            "real IELTS speaking parts.\n"
            "Return ONLY a JSON array. Each item: "
            '{"question": "the speaking prompt", '
            '"rubric": "criteria covering content, fluency, vocabulary '
            'and grammar, plus target length 30-120 seconds", '
            '"explanation": "what a strong answer covers"}'
        )
        try:
            text = await asyncio.wait_for(
                llm_complete(prompt, max_retries=1), timeout=180
            )
            raw = re.sub(r"^```(?:json)?\s*|\s*```$", "", (text or "").strip())
            data = json.loads(raw[raw.find("["):raw.rfind("]") + 1])
        except Exception as exc:  # noqa: BLE001
            data = []
            notes.append(f"Soal speaking gagal dibuat: {exc}"[:220])
        made = 0
        for item in data if isinstance(data, list) else []:
            if made >= speaking_wanted or not isinstance(item, dict):
                continue
            try:
                q = _clean_question({
                    "question_type": "speaking",
                    "question": item.get("question"),
                    "rubric": item.get("rubric"),
                    "explanation": item.get("explanation"),
                }, len(out))
            except ValueError:
                continue
            out.append(q)
            made += 1

    return out, " ".join(notes)

async def _generate(user_id: str, task_id: str) -> None:
    tasks = _read_tasks(user_id)
    task = next((x for x in tasks if x["id"] == task_id), None)
    if task is None:
        return
    session_ids: list[str] = []
    try:
        qa_pairs: list[dict[str, Any]] = []
        last_error = ""
        allocation = _voice_allocation(task)
        voice_pairs: list[dict[str, Any]] = []
        voice_error = ""
        if allocation:
            try:
                voice_pairs, voice_error = await _generate_voice_questions(
                    user_id, task, allocation
                )
            except Exception as exc:  # noqa: BLE001 - surfaced on the task
                voice_error = str(exc)[:300]
                logger.warning(
                    "chiron task %s voice generation failed: %s", task_id, exc
                )
        written_count = int(task.get("count") or 5) - len(voice_pairs)
        if written_count > 0:
            # One retry: the question pipeline explores with tools and a
            # transient upstream failure otherwise fails the whole task.
            for attempt in range(2):
                qa_pairs, sid, last_error = await _run_generation_turn(
                    task, count_override=written_count
                )
                if sid:
                    session_ids.append(sid)
                if qa_pairs:
                    break
                logger.warning(
                    "chiron task %s generation attempt %d produced no questions (last error: %s)",
                    task_id, attempt + 1, last_error or "-",
                )
            qa_pairs = qa_pairs[:written_count]
        qa_pairs = qa_pairs + [
            {
                "question": q["question"],
                "question_type": q["question_type"],
                "options": q["options"],
                "correct_answer": q["correct_answer"],
                "explanation": q["explanation"],
                "difficulty": q["difficulty"],
                "audio_text": q.get("audio_text", ""),
                "rubric": q.get("rubric", ""),
                "source": q.get("source") or {},
                "audio_file": q.get("audio_file", ""),
            }
            for q in voice_pairs
        ]
        # The pipeline sometimes repeats a question inside one set;
        # keep the first copy so the bank never gains twins from here.
        seen_keys: set = set()
        unique_pairs: list[dict[str, Any]] = []
        for qa in qa_pairs:
            key = question_key(qa.get("question"), qa.get("options"))
            if key is not None:
                if key in seen_keys:
                    continue
                seen_keys.add(key)
            unique_pairs.append(qa)
        qa_pairs = unique_pairs
        if not qa_pairs:
            raise RuntimeError(f"no questions were generated ({last_error or 'turn ended without a result'})")

        store = get_sqlite_session_store()
        entry_ids: list[int] = []
        for i, qa in enumerate(qa_pairs):
            # Own stable ids per task: pipeline question_ids repeat
            # across questions and would collapse the origin dedupe.
            qid = f"task-{task_id}-{i + 1}"
            item = {
                "session_id": "",
                "origin_type": "document_analysis",
                "origin_ref": task_id,
                "turn_id": "",
                "question_id": qid,
                "question": str(qa.get("question") or ""),
                "question_type": str(qa.get("question_type") or ""),
                "options": qa.get("options") if isinstance(qa.get("options"), dict) else None,
                "correct_answer": str(qa.get("correct_answer") or ""),
                "explanation": str(qa.get("explanation") or ""),
                "difficulty": str(qa.get("difficulty") or task.get("difficulty") or ""),
                "user_answer": "",
                "source": "deep_question",
                "is_correct": False,
                "attempt_count": 0,
            }
            await store.upsert_notebook_entries(None, [item])
            entry = await store.find_notebook_entry_by_origin(
                "document_analysis", task_id, qid, turn_id=""
            )
            if entry and entry.get("id") is not None:
                entry_ids.append(int(entry["id"]))
        if not entry_ids:
            raise RuntimeError("generated questions could not be saved")
        for qa, eid in zip(qa_pairs, entry_ids):
            if qa.get("question_type") in {"listening", "speaking"}:
                _voice.set_question_voice(
                    user_id, eid, kind=qa["question_type"],
                    audio_text=qa.get("audio_text", ""),
                    rubric=qa.get("rubric", ""),
                    language=task.get("language") or "en",
                    source=qa.get("source") or {},
                    audio_file=qa.get("audio_file", ""),
                )
        _update_task(
            user_id, task_id, status="ready", entry_ids=entry_ids,
            error=voice_error[:500],
        )
        logger.info("chiron task %s ready with %d questions", task_id, len(entry_ids))
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # noqa: BLE001 - recorded on the task for the UI
        logger.warning("chiron task %s generation failed: %s", task_id, exc)
        _update_task(user_id, task_id, status="failed", error=str(exc)[:300])
    finally:
        for sid in session_ids:
            try:
                await get_sqlite_session_store().soft_delete_session(sid)
            except Exception:
                pass
        _jobs.pop((user_id, task_id), None)


# ── Endpoints ────────────────────────────────────────────────────────


class CreateTaskRequest(BaseModel):
    title: str = Field(default="", max_length=200)
    topic: str = Field(min_length=1, max_length=2000)
    document_id: str | None = None
    document_title: str = Field(default="", max_length=500)
    count: int = Field(default=5, ge=1, le=40)
    difficulty: str = Field(default="medium", pattern=r"^(easy|medium|hard)$")
    due_date: str | None = Field(default=None, max_length=10)
    language: str = Field(default="en", max_length=5)
    practice_type: str = Field(default="casual", pattern=r"^(casual|professional)$")
    level: str | None = Field(
        default=None,
        pattern=r"^(first-timer|newbie|intermediate|advanced|proficient)$",
    )
    count_source: str = Field(default="user", pattern=r"^(user|agent)$")
    recommendation_reason: str = Field(default="", max_length=500)
    goal_type: str | None = Field(
        default=None, pattern=r"^(certification|exam|olympiad|other)$"
    )
    goal_text: str = Field(default="", max_length=500)
    time_limit_minutes: int | None = Field(default=None, ge=1, le=600)
    standard_basis: str = Field(default="", max_length=1000)
    skills: list[str] = Field(default_factory=list, max_length=2)


def _derive_skills(payload: CreateTaskRequest) -> list[str]:
    """Explicit skills win; a topic/goal that plainly names listening
    or speaking (or IELTS, whose test has both sections) schedules
    those voice skills even when the form left them untouched."""
    skills = sorted(
        {str(x).strip().lower() for x in payload.skills}
        & {"listening", "speaking"}
    )
    if skills:
        return skills
    haystack = f"{payload.topic} {payload.goal_text}".lower()
    if "ielts" in haystack:
        return ["listening", "speaking"]
    if "listening" in haystack or "menyimak" in haystack:
        skills.append("listening")
    if "speaking" in haystack or "berbicara" in haystack:
        skills.append("speaking")
    return sorted(skills)


async def _professional_plan(payload: CreateTaskRequest) -> dict[str, Any]:
    """Agent-determined count/time/standard for a professional set.

    The chat agent does live deep research before saving; the in-app
    form has no research turn, so the configured provider is asked to
    name the governing international standard and derive count and
    time limit from it. Any failure falls back to a sane timed set
    and says so in the basis instead of inventing a standard.
    """
    fallback = {
        "count": 20,
        "time_limit_minutes": 60,
        "standard_basis": (
            "Standar umum latihan berwaktu (provider AI tidak tersedia "
            "untuk riset standar saat set dibuat)."
            if not payload.language.startswith("en") else
            "General timed-practice standard (AI provider unavailable "
            "for standard research when this set was created)."
        ),
    }
    try:
        from chiron.services.llm import complete as llm_complete

        prompt = (
            "A learner wants a timed PROFESSIONAL practice set.\n"
            f"Topic: {payload.topic}\n"
            f"Goal type: {payload.goal_type}\n"
            f"Goal detail: {payload.goal_text or '-'}\n\n"
            "Determine, from the real international standard that governs "
            "this goal (official exam/certification/olympiad format), a "
            "practice set size and time limit. Return ONLY JSON: "
            '{"count": int 5-40, "time_limit_minutes": int, '
            '"standard_basis": "one or two sentences naming the standard '
            'and how count/time derive from it"}. '
            f"Write standard_basis in {'English' if payload.language.startswith('en') else 'Bahasa Indonesia'}."
        )
        text = await asyncio.wait_for(
            llm_complete(prompt, max_retries=1), timeout=120
        )
        raw = re.sub(r"^```(?:json)?\s*|\s*```$", "", (text or "").strip())
        data = json.loads(raw[raw.find("{"):raw.rfind("}") + 1])
        count = max(5, min(40, int(data["count"])))
        minutes = max(5, min(600, int(data["time_limit_minutes"])))
        basis = str(data.get("standard_basis") or "").strip()[:1000]
        if not basis:
            return fallback
        return {"count": count, "time_limit_minutes": minutes,
                "standard_basis": basis}
    except Exception as exc:  # noqa: BLE001 - fallback is the honest path
        logger.warning("professional plan failed: %s", exc)
        return fallback


def _casual_recommendation(tasks: list[dict[str, Any]], report: dict[str, Any]) -> dict[str, Any]:
    """Suggested casual set size from the learner's own habits."""
    entries = report.get("entries", [])
    total_reviews = int(report.get("total_reviews") or 0)
    correct = sum(e.get("correct", 0) for e in entries)
    wrong = sum(e.get("wrong", 0) for e in entries)
    graded = correct + wrong
    accuracy = round(100 * correct / graded) if graded else None
    daily = [d for d in (report.get("daily_accuracy") or []) if d.get("graded")]
    per_active_day = (
        round(sum(d["graded"] for d in daily) / len(daily)) if daily else None
    )
    if per_active_day:
        count = max(3, min(20, per_active_day))
    elif total_reviews >= 50:
        count = 10
    elif total_reviews >= 10:
        count = 5
    else:
        count = 5
    if accuracy is not None and accuracy < 50 and count > 5:
        count = 5
    return {
        "count": count,
        "basis": {
            "total_reviews": total_reviews,
            "accuracy_pct": accuracy,
            "per_active_day": per_active_day,
            "bank_questions": len(entries),
            "sets": len(tasks),
        },
    }


class SanitizedRequest(BaseModel):
    entry_ids: list[int] = Field(min_length=1, max_length=100)


@router.get("")
async def list_tasks(user: TokenPayload = Depends(require_auth)):
    return {"tasks": await _public_list(_uid(user))}


@router.post("", status_code=201)
async def create_task(payload: CreateTaskRequest, user: TokenPayload = Depends(require_auth)):
    tasks = _read_tasks(_uid(user))
    if len(tasks) >= MAX_TASKS:
        raise HTTPException(400, "Too many tasks")
    if payload.practice_type == "professional" and not (
        payload.goal_type or payload.goal_text.strip()
    ):
        raise HTTPException(
            422, "Professional practice needs a goal (certification, exam, olympiad, or other)"
        )
    plan: dict[str, Any] = {}
    if payload.practice_type == "professional" and (
        not payload.time_limit_minutes or not payload.standard_basis.strip()
    ):
        plan = await _professional_plan(payload)
    task = _task_record(payload, plan)
    _start_task(_uid(user), task)
    stats = {"answered": 0, "total": 0, "score": None}
    return _public(task, stats)


def _task_record(payload: CreateTaskRequest, plan: dict[str, Any]) -> dict[str, Any]:
    """One task record from a create payload (+ professional plan
    fields). Shared by the create endpoint and study-plan session
    preparation so both generate sets the same way."""
    task_id = uuid.uuid4().hex[:16]
    title = payload.title.strip() or payload.topic.strip()[:80]
    task = {
        "id": task_id,
        "title": title,
        "topic": payload.topic.strip(),
        "document_id": payload.document_id,
        "document_title": payload.document_title.strip(),
        "count": int(plan.get("count") or payload.count),
        "difficulty": (
            LEVEL_DIFFICULTY.get(payload.level or "", payload.difficulty)
            if payload.practice_type == "casual" else payload.difficulty
        ),
        "practice_type": payload.practice_type,
        "level": payload.level if payload.practice_type == "casual" else None,
        "count_source": payload.count_source,
        "recommendation_reason": payload.recommendation_reason.strip(),
        "goal_type": payload.goal_type if payload.practice_type == "professional" else None,
        "goal_text": payload.goal_text.strip() if payload.practice_type == "professional" else "",
        "time_limit_minutes": (
            int(plan.get("time_limit_minutes") or payload.time_limit_minutes or 60)
            if payload.practice_type == "professional" else None
        ),
        "standard_basis": (
            (plan.get("standard_basis") or payload.standard_basis).strip()
            if payload.practice_type == "professional" else ""
        ),
        "skills": _derive_skills(payload),
        "last_session": None,
        "due_date": payload.due_date or None,
        "language": "en" if payload.language.startswith("en") else "id",
        "status": "generating",
        "error": "",
        "entry_ids": [],
        "created_at": time.time(),
        "updated_at": time.time(),
    }
    return task


@router.get("/recommendation")
async def casual_recommendation(
    timezone: str = "UTC",
    user: TokenPayload = Depends(require_auth),
):
    """Agent-suggested casual set size from the learner's habits."""
    store = get_sqlite_session_store()
    tasks = _read_tasks(_uid(user))
    owner: dict[int, dict[str, str]] = {}
    for task in tasks:
        for eid in task.get("entry_ids") or []:
            owner[int(eid)] = {"title": task.get("title", ""), "topic": task.get("topic", "")}
    try:
        report = await asyncio.to_thread(_report_sync, store.db_path, owner, timezone)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return _casual_recommendation(tasks, report)


class SessionResultRequest(BaseModel):
    results: list[dict[str, Any]] = Field(default_factory=list, max_length=100)
    timed_out: bool = False
    total_seconds: float = Field(default=0, ge=0, le=86400)


def _timing_insights(results: list[dict[str, Any]], timed_out: bool) -> dict[str, Any]:
    """Deterministic pacing read: slow-but-right, fast-but-wrong, etc."""
    rows = []
    for r in results:
        try:
            seconds = max(0.0, float(r.get("seconds") or 0))
        except (TypeError, ValueError):
            seconds = 0.0
        rows.append({"entry_id": r.get("entry_id"), "correct": r.get("correct"),
                     "seconds": round(seconds, 1),
                     "answered": bool(r.get("answered", True))})
    timed = [r for r in rows if r["seconds"] > 0]
    avg = round(sum(r["seconds"] for r in timed) / len(timed), 1) if timed else None
    slow_right = [r for r in timed if r["correct"] is True and avg and r["seconds"] >= 2 * avg]
    fast_wrong = [r for r in timed if r["correct"] is False and avg and r["seconds"] <= 0.5 * avg]
    unanswered = [r for r in rows if not r.get("answered", True)]
    return {
        "avg_seconds": avg,
        "total_seconds": round(sum(r["seconds"] for r in rows), 1),
        "slow_but_correct": len(slow_right),
        "fast_but_wrong": len(fast_wrong),
        "unanswered": len(unanswered),
        "timed_out": timed_out,
        "per_question": rows,
    }


@router.post("/{task_id}/session-result")
async def record_session_result(
    task_id: str,
    payload: SessionResultRequest,
    user: TokenPayload = Depends(require_auth),
):
    """Store per-question timing for the finished session.

    Feeds the professional weakness analysis (Report deep analysis
    reads it through the analysis payload and fingerprint)."""
    tasks = _read_tasks(_uid(user))
    task = next((x for x in tasks if x["id"] == task_id), None)
    if task is None:
        raise HTTPException(404, "Task not found")
    insights = _timing_insights(payload.results, payload.timed_out)
    session = {
        "finished_at": time.time(),
        "timed_out": payload.timed_out,
        "total_seconds": payload.total_seconds or insights["total_seconds"],
        "insights": insights,
    }
    _update_task(_uid(user), task_id, last_session=session)
    return {"recorded": True, "insights": insights}


@router.get("/review-queue")
async def review_queue(
    timezone: str = "UTC",
    user: TokenPayload = Depends(require_auth),
):
    """Due questions the learner can inspect before starting review.

    ``items`` are due now and not snoozed/excluded; ``hidden`` are the
    snoozed/excluded ones so the UI can show and undo them. Category
    on/off preferences ride along; the category itself is derived in
    the frontend (same patterns as the session summary), so the
    frontend separates category-hidden items from ``items``.
    """
    store = get_sqlite_session_store()
    practice = PracticeStore(store.db_path)
    try:
        from chiron.services.practice.scheduler import day_bounds

        day_bounds(timezone, time.time())
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    raw_items, disabled = await asyncio.gather(
        asyncio.to_thread(practice.review_items),
        asyncio.to_thread(practice.disabled_categories),
    )
    tasks = _read_tasks(_uid(user))
    owner: dict[int, dict[str, str]] = {}
    for task in tasks:
        for eid in task.get("entry_ids") or []:
            owner[int(eid)] = {
                "title": task.get("title", ""),
                "topic": task.get("topic", ""),
            }
    now = time.time()
    items, hidden = [], []
    for item in raw_items:
        theme = owner.get(item["entry_id"], {})
        enriched = {
            **item,
            "task_title": theme.get("title", ""),
            "topic": theme.get("topic", ""),
        }
        snoozed = bool(item.get("snoozed_until") and item["snoozed_until"] > now)
        if item.get("excluded") or snoozed:
            hidden.append(enriched)
        else:
            items.append(enriched)
    return {"items": items, "hidden": hidden, "disabled_categories": disabled}


class ReviewPrefsRequest(BaseModel):
    disabled_categories: list[str] = Field(default_factory=list, max_length=50)


@router.put("/review-prefs")
async def update_review_prefs(
    payload: ReviewPrefsRequest, user: TokenPayload = Depends(require_auth)
):
    store = get_sqlite_session_store()
    practice = PracticeStore(store.db_path)
    disabled = await asyncio.to_thread(
        practice.set_disabled_categories, payload.disabled_categories
    )
    return {"disabled_categories": disabled}


# Category derivation mirrors the frontend patterns in tasks.tsx
# (category is derived, never stored), so deleting a category here
# removes exactly the questions the UI labels with that category.
_CATEGORY_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("Reading", re.compile(r"\breading\b|membaca|passage|bacaan", re.I)),
    ("Writing", re.compile(r"\bwriting\b|menulis|essay writing", re.I)),
    ("Speaking", re.compile(r"\bspeaking\b|berbicara", re.I)),
    ("Listening", re.compile(r"\blistening\b|menyimak|mendengarkan", re.I)),
    ("Grammar", re.compile(r"\bgrammar\b|tata bahasa", re.I)),
    ("Vocabulary", re.compile(r"\bvocabulary\b|kosakata|vocab\b", re.I)),
    ("Mathematics", re.compile(r"\bmath|matematika|algebra|geometry|geometri|calculus|kalkulus", re.I)),
    ("Science", re.compile(r"\bscience\b|sains|biology|biologi|chemistry|kimia|physics|fisika|photosynthesis|fotosintesis", re.I)),
    ("History", re.compile(r"\bhistory\b|sejarah", re.I)),
    ("Geography", re.compile(r"\bgeography\b|geografi", re.I)),
]
_CATEGORY_LABELS = {label for label, _ in _CATEGORY_PATTERNS} | {"Multiple choice", "Essay"}


def _category_of(question_type: str, question: str, has_options: bool, session_title: str) -> str:
    own = f"{question_type} {(question or '')[:240]}"
    for label, pattern in _CATEGORY_PATTERNS:
        if pattern.search(own):
            return label
    for label, pattern in _CATEGORY_PATTERNS:
        if pattern.search(session_title or ""):
            return label
    return "Multiple choice" if has_options else "Essay"


class ReviewCategoryDeleteRequest(BaseModel):
    category: str = Field(min_length=1, max_length=80)


@router.post("/review-categories/delete")
async def delete_review_category(
    payload: ReviewCategoryDeleteRequest, user: TokenPayload = Depends(require_auth)
):
    """Permanently delete every bank question in one review category.

    The practice sets themselves stay; only their questions in this
    category leave the bank, so a set whose questions were all in the
    category can no longer be practiced. Duplicate copies of the same
    question share the category derivation, so they are deleted too.
    """
    category = payload.category.strip()
    if category not in _CATEGORY_LABELS:
        raise HTTPException(422, "Unknown review category")
    store = get_sqlite_session_store()
    practice = PracticeStore(store.db_path)
    tasks = _read_tasks(_uid(user))
    owner: dict[int, str] = {}
    for task in tasks:
        for eid in task.get("entry_ids") or []:
            owner[int(eid)] = task.get("title", "") or task.get("topic", "")
    entries = await asyncio.to_thread(practice.bank_entries)
    doomed: list[int] = []
    for entry in entries:
        try:
            options = json.loads(entry.get("options_json") or "{}")
        except Exception:
            options = {}
        has_options = bool(options) and len(options) >= 2
        label = _category_of(
            entry.get("question_type") or "",
            entry.get("question") or "",
            has_options,
            owner.get(int(entry["id"]), ""),
        )
        if label == category:
            doomed.append(int(entry["id"]))
    deleted = await asyncio.to_thread(practice.delete_entries, doomed)
    # Keep task records honest: drop deleted ids, keep the set itself.
    if doomed:
        gone = set(doomed)
        changed = False
        for task in tasks:
            ids = task.get("entry_ids") or []
            kept = [eid for eid in ids if int(eid) not in gone]
            if len(kept) != len(ids):
                task["entry_ids"] = kept
                changed = True
        if changed:
            _write_tasks(_uid(user), tasks)
    disabled = await asyncio.to_thread(practice.disabled_categories)
    if category in disabled:
        await asyncio.to_thread(
            practice.set_disabled_categories,
            [c for c in disabled if c != category],
        )
    return {"category": category, "deleted": deleted}


class ReviewControlRequest(BaseModel):
    action: str = Field(pattern=r"^(snooze|exclude|restore|unsnooze)$")
    days: int = Field(default=1, ge=1, le=90)


@router.post("/review-queue/{entry_id}/control")
async def review_question_control(
    entry_id: int,
    payload: ReviewControlRequest,
    user: TokenPayload = Depends(require_auth),
):
    store = get_sqlite_session_store()
    practice = PracticeStore(store.db_path)
    try:
        return await asyncio.to_thread(
            practice.set_question_control, entry_id, payload.action, payload.days
        )
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


def _report_sync(db_path: Path, owner: dict[int, dict[str, str]], timezone: str) -> dict[str, Any]:
    """Per-question aggregation for the Report page.

    Category derivation stays in the frontend (same patterns as the
    session summary), so this returns the raw per-entry facts: task
    theme, review counts, graded correct/wrong event counts, lapses,
    mistake flag and effective due time. No answer keys are exposed.
    """
    from datetime import datetime, timedelta
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

    try:
        zone = ZoneInfo(timezone)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise ValueError("Unknown timezone") from exc
    now = time.time()
    practice = PracticeStore(db_path)
    with practice.connect() as conn:
        rows = conn.execute(
            """
            SELECT n.id, n.question, n.question_type, n.options_json,
                   n.material_title, n.source, n.created_at,
                   COALESCE(r.review_count, 0) AS review_count,
                   COALESCE(r.lapses, 0) AS lapses,
                   COALESCE(r.is_mistake, 0) AS is_mistake,
                   COALESCE(r.excluded, 0) AS excluded,
                   r.snoozed_until,
                   r.last_review_at,
                   (CASE WHEN (n.resolved=1 OR n.is_correct=1)
                         AND COALESCE(r.review_count, 0)=0
                         THEN n.updated_at + 259200
                         ELSE COALESCE(r.due_at, n.created_at) END) AS due_at
            FROM notebook_entries n
            LEFT JOIN sessions s ON s.id = n.session_id
            LEFT JOIN practice_review_state r ON r.entry_id = n.id
            WHERE (n.session_id IS NULL OR s.deleted_at IS NULL)
            ORDER BY n.created_at DESC, n.id DESC
            LIMIT 1000
            """
        ).fetchall()
        events = conn.execute(
            """
            SELECT e.entry_id, e.reviewed_at, e.outcome_json
            FROM practice_review_events e
            JOIN notebook_entries n ON n.id = e.entry_id
            LEFT JOIN sessions s ON s.id = n.session_id
            WHERE (n.session_id IS NULL OR s.deleted_at IS NULL)
            ORDER BY e.reviewed_at ASC
            """
        ).fetchall()
    per_entry: dict[int, dict[str, int]] = {}
    today = datetime.fromtimestamp(now, zone).date()
    daily: dict[str, dict[str, int]] = {
        (today - timedelta(days=i)).isoformat(): {"graded": 0, "correct": 0}
        for i in range(29, -1, -1)
    }
    total_reviews = 0
    for ev in events:
        total_reviews += 1
        try:
            correct = json.loads(ev["outcome_json"]).get("correct")
        except Exception:
            correct = None
        bucket = per_entry.setdefault(int(ev["entry_id"]), {"correct": 0, "wrong": 0})
        if correct is True:
            bucket["correct"] += 1
        elif correct is False:
            bucket["wrong"] += 1
        if correct in (True, False):
            day = datetime.fromtimestamp(float(ev["reviewed_at"]), zone).date().isoformat()
            if day in daily:
                daily[day]["graded"] += 1
                if correct is True:
                    daily[day]["correct"] += 1
    entries = []
    merged: dict[object, dict[str, Any]] = {}
    for row in rows:
        eid = int(row["id"])
        counts = per_entry.get(eid, {"correct": 0, "wrong": 0})
        try:
            options = json.loads(row["options_json"] or "{}")
        except Exception:
            options = {}
        theme = owner.get(eid, {})
        entry = {
            "entry_id": eid,
            "question": (row["question"] or "")[:240],
            "question_type": row["question_type"] or "",
            "has_options": bool(options) and len(options) >= 2,
            "task_title": theme.get("title", ""),
            "topic": theme.get("topic", ""),
            "material_title": row["material_title"] or "",
            "source": row["source"] or "",
            "review_count": int(row["review_count"] or 0),
            "lapses": int(row["lapses"] or 0),
            "is_mistake": bool(row["is_mistake"]),
            "excluded": bool(row["excluded"]),
            "snoozed_until": row["snoozed_until"],
            "due_at": row["due_at"],
            "last_review_at": row["last_review_at"],
            "correct": counts["correct"],
            "wrong": counts["wrong"],
        }
        # Duplicate bank entries of one question report as a single
        # question, so the Report due count matches the review queue.
        key = question_key(row["question"], options)
        group_key: object = key if key is not None else ("__entry__", eid)
        existing = merged.get(group_key)
        if existing is None:
            merged[group_key] = entry
            entries.append(entry)
            continue
        existing["review_count"] += entry["review_count"]
        existing["lapses"] += entry["lapses"]
        existing["correct"] += entry["correct"]
        existing["wrong"] += entry["wrong"]
        existing["is_mistake"] = existing["is_mistake"] or entry["is_mistake"]
        existing["excluded"] = existing["excluded"] or entry["excluded"]
        snoozes = [d for d in (existing["snoozed_until"], entry["snoozed_until"]) if d is not None]
        existing["snoozed_until"] = max(snoozes) if snoozes else None
        dues = [d for d in (existing["due_at"], entry["due_at"]) if d is not None]
        existing["due_at"] = min(dues) if dues else None
        lasts = [d for d in (existing["last_review_at"], entry["last_review_at"]) if d is not None]
        existing["last_review_at"] = max(lasts) if lasts else None
        if not existing["task_title"] and entry["task_title"]:
            existing["task_title"] = entry["task_title"]
            existing["topic"] = entry["topic"]
    return {
        "disabled_categories": practice.disabled_categories(),
        "entries": entries,
        "daily_accuracy": [{"date": d, **c} for d, c in daily.items()],
        "total_reviews": total_reviews,
        "generated_at": now,
        # Real review moments; the streak is computed from these in
        # the learner's timezone, never from scheduled intentions.
        "activity_timestamps": [float(ev["reviewed_at"]) for ev in events][-3000:],
    }


def _scheduled_weekdays(user_id: str) -> set[int] | None:
    """Union of active study-plan weekdays; None without a plan."""
    if not _sp.has_state_file(user_id):
        return None
    days: set[int] = set()
    for plan in _sp.read_state(user_id).get("plans") or []:
        if plan.get("active", True):
            days.update(int(d) for d in plan.get("weekdays") or [])
    return days or None


def _streak_for(user_id: str, report: dict[str, Any], timezone: str) -> dict[str, Any]:
    return _voice.compute_streak(
        list(report.get("activity_timestamps") or []),
        timezone,
        scheduled_weekdays=_scheduled_weekdays(user_id),
    )


@router.get("/report")
async def practice_report(
    timezone: str = "UTC",
    user: TokenPayload = Depends(require_auth),
):
    store = get_sqlite_session_store()
    owner: dict[int, dict[str, str]] = {}
    for task in _read_tasks(_uid(user)):
        for eid in task.get("entry_ids") or []:
            owner[int(eid)] = {
                "title": task.get("title", ""),
                "topic": task.get("topic", ""),
            }
    try:
        report = await asyncio.to_thread(_report_sync, store.db_path, owner, timezone)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    report["study_plan_adherence"] = await _study_adherence(_uid(user))
    report["streak"] = _streak_for(_uid(user), report, timezone)
    report["speaking"] = _voice.speaking_summary(_uid(user))
    report.pop("activity_timestamps", None)
    return report



# ── Report deep analysis (LLM, cached per learning-data fingerprint) ──
# The Report page asks for an analysis when opened. The cache key is a
# fingerprint of the learner's practice data, so reopening the page
# reuses the cached analysis with no model call, and only a real change
# (new reviews, bank edits, finished sets) triggers a fresh analysis
# that replaces the cache.

_CATEGORY_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("Reading", re.compile(r"\breading\b|membaca|passage|bacaan", re.I)),
    ("Writing", re.compile(r"\bwriting\b|menulis|essay writing", re.I)),
    ("Speaking", re.compile(r"\bspeaking\b|berbicara", re.I)),
    ("Listening", re.compile(r"\blistening\b|menyimak|mendengarkan", re.I)),
    ("Grammar", re.compile(r"\bgrammar\b|tata bahasa", re.I)),
    ("Vocabulary", re.compile(r"\bvocabulary\b|kosakata|vocab\b", re.I)),
    ("Mathematics", re.compile(r"\bmath|matematika|algebra|geometry|geometri|calculus|kalkulus", re.I)),
    ("Science", re.compile(r"\bscience\b|sains|biology|biologi|chemistry|kimia|physics|fisika|photosynthesis|fotosintesis", re.I)),
    ("History", re.compile(r"\bhistory\b|sejarah", re.I)),
    ("Geography", re.compile(r"\bgeography\b|geografi", re.I)),
]


def _category_of(entry: dict[str, Any]) -> str:
    own = f"{entry.get('question_type', '')} {str(entry.get('question', ''))[:240]}"
    for label, pattern in _CATEGORY_PATTERNS:
        if pattern.search(own):
            return label
    title = entry.get("task_title") or entry.get("topic") or ""
    for label, pattern in _CATEGORY_PATTERNS:
        if pattern.search(title):
            return label
    return "Multiple choice" if entry.get("has_options") else "Essay"


# Bump when the analysis prompt/presentation changes: old cached
# analyses (e.g. the raw-data dump format) must not survive it.
ANALYSIS_FORMAT_VERSION = 3


def _analysis_fingerprint(
    report: dict[str, Any], tasks: list[dict[str, Any]],
    adherence_rows: list[dict[str, Any]] | None = None,
    speaking: dict[str, Any] | None = None,
) -> str:
    """Hash of the learning data the analysis is based on.

    Absolute timestamps are excluded on purpose: the mere passage of
    time (a question becoming due) must not invalidate the cache, only
    changes the learner actually makes.
    """
    canonical = {
        "format": ANALYSIS_FORMAT_VERSION,
        "total_reviews": report.get("total_reviews", 0),
        "disabled_categories": sorted(report.get("disabled_categories") or []),
        "entries": sorted(
            [
                e.get("question", ""), e.get("question_type", ""),
                e.get("task_title", ""), e.get("topic", ""),
                e.get("review_count", 0), e.get("correct", 0),
                e.get("wrong", 0), e.get("lapses", 0),
                bool(e.get("is_mistake")), bool(e.get("excluded")),
                bool(e.get("snoozed_until")),
            ]
            for e in report.get("entries", [])
        ),
        "study_plan_adherence": sorted(
            [r.get("theme", ""), r.get("scheduled", 0), r.get("completed", 0),
             r.get("shifted", 0), r.get("expired", 0), r.get("misses", 0)]
            for r in (adherence_rows or [])
        ),
        "speaking": [
            (speaking or {}).get("attempts", 0),
            (speaking or {}).get("avg_score"),
            (speaking or {}).get("latest_score"),
        ],
        "tasks": sorted(
            [t.get("title", ""), t.get("topic", ""), t.get("status", ""),
             len(t.get("entry_ids") or []),
             _practice_meta(t)["practice_type"], _practice_meta(t)["level"],
             _practice_meta(t)["goal_type"],
             json.dumps((t.get("last_session") or {}).get("insights") or {},
                        sort_keys=True)]
            for t in tasks
        ),
    }
    blob = json.dumps(canonical, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


def _analysis_cache_path(user_id: str) -> Path:
    return _user_dir(user_id) / "report-analysis.json"


def _read_analysis_cache(user_id: str) -> dict[str, Any]:
    try:
        path = _analysis_cache_path(user_id)
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


def _write_analysis_cache(user_id: str, cache: dict[str, Any]) -> None:
    _analysis_cache_path(user_id).write_text(
        json.dumps(cache, indent=2, ensure_ascii=False), encoding="utf-8"
    )


_analysis_locks: dict[str, asyncio.Lock] = {}


def _analysis_payload(
    report: dict[str, Any], tasks: list[dict[str, Any]],
    adherence_rows: list[dict[str, Any]] | None = None,
    speaking: dict[str, Any] | None = None,
    streak: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Aggregated learning data handed to the model. No answer keys.

    Keys are plain phrases on purpose: the model must never echo
    internal field names back to the learner, and the daily series is
    summarised as a trend instead of a per-date list.
    """
    now = time.time()
    disabled = set(report.get("disabled_categories") or [])
    entries = report.get("entries", [])

    def agg(key_of) -> list[dict[str, Any]]:
        rows: dict[str, dict[str, Any]] = {}
        for e in entries:
            name = key_of(e)
            row = rows.setdefault(name, {"name": name, "questions": 0, "times practised": 0,
                                         "answered correctly": 0, "answered wrongly": 0,
                                         "waiting for review": 0, "ever missed": 0})
            row["questions"] += 1
            row["times practised"] += e.get("review_count", 0)
            row["answered correctly"] += e.get("correct", 0)
            row["answered wrongly"] += e.get("wrong", 0)
            if e.get("is_mistake"):
                row["ever missed"] += 1
            if (e.get("due_at") and e["due_at"] <= now and not e.get("excluded")
                    and not (e.get("snoozed_until") and e["snoozed_until"] > now)
                    and _category_of(e) not in disabled):
                row["waiting for review"] += 1
        for row in rows.values():
            graded = row["answered correctly"] + row["answered wrongly"]
            row["accuracy percent"] = (
                round(100 * row["answered correctly"] / graded) if graded else None
            )
        return sorted(rows.values(), key=lambda r: -r["questions"])

    missed = sorted(
        (e for e in entries if e.get("wrong", 0) > 0 or e.get("lapses", 0) > 0),
        key=lambda e: -(e.get("wrong", 0) + e.get("lapses", 0)),
    )[:10]

    daily = report.get("daily_accuracy") or []
    active = [d for d in daily if d.get("graded")]
    def _acc(rows):
        graded = sum(d.get("graded", 0) for d in rows)
        return round(100 * sum(d.get("correct", 0) for d in rows) / graded) if graded else None
    half = max(1, len(active) // 2)
    activity = {
        "days practised in the last two weeks": len(active),
        "accuracy percent in the earlier active days": _acc(active[:half]) if len(active) > 1 else None,
        "accuracy percent in the recent active days": _acc(active[half:]) if len(active) > 1 else _acc(active),
    }

    def timing_words(insights: Any) -> dict[str, Any] | None:
        if not isinstance(insights, dict):
            return None
        return {
            "average seconds per question": insights.get("avg_seconds"),
            "correct but far slower than average": insights.get("slow_but_correct"),
            "wrong and far faster than average": insights.get("fast_but_wrong"),
            "left unanswered": insights.get("unanswered"),
            "ran out of time": bool(insights.get("timed_out")),
        }

    return {
        "questions in the bank": len(entries),
        "times practised in total": report.get("total_reviews", 0),
        "answered correctly in total": sum(e.get("correct", 0) for e in entries),
        "answered wrongly in total": sum(e.get("wrong", 0) for e in entries),
        "questions waiting for review now": sum(
            1 for e in entries
            if e.get("due_at") and e["due_at"] <= now and not e.get("excluded")
            and not (e.get("snoozed_until") and e["snoozed_until"] > now)
            and _category_of(e) not in disabled
        ),
        "categories the learner switched off": sorted(disabled),
        "themes studied": agg(lambda e: e.get("topic") or e.get("task_title")
                              or e.get("material_title") or "Untitled"),
        "question categories": agg(_category_of),
        "practice sets": [
            {"title": t.get("title", ""), "topic": t.get("topic", ""),
             "finished": t.get("status", "") == "done",
             "questions": len(t.get("entry_ids") or []),
             "kind": _practice_meta(t)["practice_type"],
             "level": _practice_meta(t)["level"],
             "goal": _practice_meta(t)["goal_text"],
             "time limit minutes": _practice_meta(t)["time_limit_minutes"],
             "standard it follows": _practice_meta(t)["standard_basis"],
             "timing in the latest session": timing_words(
                 (t.get("last_session") or {}).get("insights"))}
            for t in tasks
        ],
        "questions that have tripped the learner up": [
            {"question": e.get("question", "")[:200],
             "category": _category_of(e),
             "theme": e.get("topic") or e.get("task_title") or "",
             "times answered correctly": e.get("correct", 0),
             "times answered wrongly": e.get("wrong", 0),
             "times forgotten after knowing it": e.get("lapses", 0)}
            for e in missed
        ],
        "recent activity": activity,
        "study streak": {
            "current streak days": (streak or {}).get("current", 0),
            "longest streak days": (streak or {}).get("longest", 0),
            "practised today": bool((streak or {}).get("active_today")),
            "today is a scheduled study day": bool(
                (streak or {}).get("scheduled_today", True)
            ),
        },
        "speaking practice": {
            "attempts": (speaking or {}).get("attempts", 0),
            "average score of 100": (speaking or {}).get("avg_score"),
            "latest score of 100": (speaking or {}).get("latest_score"),
            "average content": (speaking or {}).get("avg_content"),
            "average fluency": (speaking or {}).get("avg_fluency"),
            "average vocabulary and grammar": (
                (speaking or {}).get("avg_vocabulary_grammar")
            ),
        },
        "study plan adherence by theme": [
            {"theme": r.get("theme", ""),
             "sessions scheduled": r.get("scheduled", 0),
             "sessions completed": r.get("completed", 0),
             "sessions shifted after a miss": r.get("shifted", 0),
             "sessions expired undone": r.get("expired", 0),
             "completion rate percent": r.get("completion_rate")}
            for r in (adherence_rows or [])
        ],
    }


_INTERNAL_TOKEN = re.compile(r"\b[a-z]+(?:_[a-z]+)+\b")


def _scrub_analysis_text(value: str) -> str:
    """Never show internal field names (snake_case) to the learner."""
    return _INTERNAL_TOKEN.sub(lambda m: m.group(0).replace("_", " "), value)


def _parse_analysis(text: str) -> dict[str, Any] | None:
    raw = (text or "").strip()
    raw = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw)
    start, end = raw.find("{"), raw.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        data = json.loads(raw[start:end + 1])
    except Exception:
        return None
    if not isinstance(data, dict):
        return None

    def strs(value: Any, limit: int) -> list[str]:
        if not isinstance(value, list):
            return []
        return [_scrub_analysis_text(str(v).strip())[:600]
                for v in value if str(v).strip()][:limit]

    suggestions = []
    for item in data.get("suggestions") or []:
        if isinstance(item, dict):
            title = _scrub_analysis_text(str(item.get("title", "")).strip())[:160]
            detail = _scrub_analysis_text(str(item.get("detail", "")).strip())[:600]
            action = item.get("action") if item.get("action") in ("review", "new") else None
        else:
            title, detail, action = _scrub_analysis_text(str(item).strip())[:160], "", None
        if title:
            suggestions.append({"title": title, "detail": detail, "action": action})
    analysis = {
        "summary": _scrub_analysis_text(str(data.get("summary", "")).strip())[:1200],
        "strengths": strs(data.get("strengths"), 6),
        "weaknesses": strs(data.get("weaknesses"), 6),
        "patterns": strs(data.get("patterns"), 6),
        "suggestions": suggestions[:6],
    }
    if not analysis["summary"] and not analysis["weaknesses"]:
        return None
    return analysis


async def _run_deep_analysis(payload: dict[str, Any], language: str) -> dict[str, Any]:
    from chiron.services.llm import complete as llm_complete

    lang_name = "Bahasa Indonesia" if language == "id" else "English"
    system = (
        "You are a learning analyst inside a self-hosted study app. "
        "You write for the learner, in warm plain language, about their "
        "overall learning across every theme and practice question they "
        "have studied so far. "
        f"Write every field in {lang_name}. "
        "Return ONLY a JSON object, no markdown fences, with keys: "
        "summary (string), strengths (array of strings), "
        "weaknesses (array of strings), patterns (array of strings), "
        "suggestions (array of objects with title, detail, action "
        "where action is 'review', 'new', or null)."
    )
    prompt = (
        "What the learner has studied so far:\n"
        + json.dumps(payload, ensure_ascii=False)
        + "\n\nWrite the overall picture, not a data dump:\n"
        "- summary: two or three sentences telling the learner where "
        "they stand overall across all their themes, in plain words.\n"
        "- strengths: what is genuinely going well, at most 3 short "
        "sentences.\n"
        "- weaknesses: only weaknesses the evidence really confirms, "
        "at most 4 short sentences. If none is confirmed yet, say so "
        "plainly and name what to watch. A category at 90% accuracy "
        "is not a weakness just because it is the lowest.\n"
        "- patterns: how they learn, at most 3 short sentences: "
        "concentration in one theme, consistency, pacing in timed "
        "sets, whether accuracy is settling or still forming.\n"
        "- suggestions: concrete next steps in priority order, at "
        "most 4, each a short title plus one or two sentences on what "
        "to do and why. Use action 'review' for clearing due reviews, "
        "'new' for creating a new practice set, otherwise null.\n"
        "- Numbers are evidence, not the story: mention at most a "
        "few figures where they genuinely help, woven into sentences. "
        "Never list counts back to back, never give per-date figures, "
        "never name data fields or use technical/internal terms, and "
        "never quote the input structure. Speak to the learner "
        "directly.\n"
        "- Be honest about thin data: with little practice so far, "
        "say the picture is still forming instead of inventing "
        "strengths or weaknesses. For timed professional sets, read "
        "the timing words for pacing risk; for casual sets, judge "
        "from final answers and level.\n"
        "- Read the study plan adherence by theme: when a theme's "
        "sessions keep shifting or expiring undone, suggest a concrete "
        "plan adjustment in suggestions (move the day or time, fewer "
        "sessions, or a smaller set); when a theme is missing from the "
        "plan or never scheduled, suggest adding it so every theme "
        "gets at least one session a week. Only when the adherence "
        "evidence shows it; do not invent schedule problems.\n"
        "- Read the streak honestly: unscheduled rest days do not "
        "break it, and a day the plan never scheduled is not a miss; "
        "never guilt-trip the learner about resting. Read speaking "
        "scores by rubric part (content, fluency, vocabulary and "
        "grammar) when attempts exist, and listening/speaking "
        "categories like any other skill.\n"
        "- No generic filler. Do not repeat the same advice in "
        "different words."
    )
    text = await asyncio.wait_for(
        llm_complete(prompt, system_prompt=system, max_retries=1),
        timeout=180,
    )
    analysis = _parse_analysis(text)
    if analysis is None:
        raise ValueError("model returned unparseable analysis")
    return analysis


class ReportAnalysisRequest(BaseModel):
    language: str = Field(default="en", pattern=r"^(id|en)$")
    timezone: str = "UTC"
    force: bool = False


@router.post("/report/analysis")
async def practice_report_analysis(
    payload: ReportAnalysisRequest,
    user: TokenPayload = Depends(require_auth),
):
    store = get_sqlite_session_store()
    tasks = _read_tasks(_uid(user))
    owner: dict[int, dict[str, str]] = {}
    for task in tasks:
        for eid in task.get("entry_ids") or []:
            owner[int(eid)] = {"title": task.get("title", ""), "topic": task.get("topic", "")}
    try:
        report = await asyncio.to_thread(_report_sync, store.db_path, owner, payload.timezone)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    # No answers yet means no analysis: a bank full of unanswered
    # questions must not spend a model call concluding the obvious,
    # and the empty state must never overwrite a cached analysis.
    entries = report.get("entries") or []
    has_answers = (
        int(report.get("total_reviews") or 0) > 0
        or any(int(e.get("review_count") or 0) > 0
               or int(e.get("correct") or 0) > 0
               or int(e.get("wrong") or 0) > 0 for e in entries)
        or any(task.get("score") is not None
               or ((task.get("last_session") or {}).get("insights") or {})
               .get("per_question")
               and any(q.get("answered") for q in
                       ((task.get("last_session") or {}).get("insights") or {})
                       .get("per_question") or [])
               for task in tasks)
    )
    if not entries or not has_answers:
        return {"status": "empty", "cached": False, "analysis": None, "generated_at": None}
    adherence_rows = await _study_adherence(_uid(user))
    speaking = _voice.speaking_summary(_uid(user))
    streak = _streak_for(_uid(user), report, payload.timezone)
    fingerprint = _analysis_fingerprint(report, tasks, adherence_rows, speaking)
    lock = _analysis_locks.setdefault(_uid(user), asyncio.Lock())
    async with lock:
        cache = _read_analysis_cache(_uid(user))
        slot = cache.get(payload.language) or {}
        if (not payload.force and slot.get("format") == ANALYSIS_FORMAT_VERSION
                and slot.get("fingerprint") == fingerprint and slot.get("analysis")):
            return {"status": "ok", "cached": True,
                    "analysis": slot["analysis"],
                    "generated_at": slot.get("generated_at")}
        try:
            analysis = await _run_deep_analysis(
                _analysis_payload(
                    report, tasks, adherence_rows, speaking, streak
                ),
                payload.language,
            )
        except Exception as exc:  # provider missing/down: honest fallback
            logger.warning("chiron report analysis failed: %s", exc)
            reason = ("provider_not_configured"
                      if "not configured" in str(exc).lower()
                      or "no active" in str(exc).lower() else "failed")
            return {"status": "unavailable", "reason": reason, "cached": False,
                    "analysis": None, "generated_at": None}
        generated_at = time.time()
        cache[payload.language] = {
            "format": ANALYSIS_FORMAT_VERSION,
            "fingerprint": fingerprint,
            "generated_at": generated_at,
            "analysis": analysis,
        }
        _write_analysis_cache(_uid(user), cache)
        return {"status": "ok", "cached": False,
                "analysis": analysis, "generated_at": generated_at}


# ── Session weakness analysis (LLM, cached per session result) ──
# The result screen of one finished session shows its own weakness
# analysis. The cache key is a fingerprint of that session's results,
# so reopening the same result never calls the model again; rating
# an essay afterwards changes the fingerprint and refreshes it. This
# is deliberately separate from the overall Report analysis above.

class SessionAnalysisRequest(BaseModel):
    language: str = Field(default="en", pattern=r"^(id|en)$")
    force: bool = False
    title: str = Field(default="", max_length=300)
    practice_type: str = Field(default="casual", pattern=r"^(casual|professional)$")
    level: str | None = Field(default=None, max_length=40)
    goal_text: str = Field(default="", max_length=300)
    standard_basis: str = Field(default="", max_length=500)
    timed_out: bool = False
    results: list[dict[str, Any]] = Field(default_factory=list, max_length=100)


def _session_rows(payload: SessionAnalysisRequest) -> list[dict[str, Any]]:
    rows = []
    for r in payload.results:
        try:
            seconds = max(0.0, float(r.get("seconds") or 0))
        except (TypeError, ValueError):
            seconds = 0.0
        rows.append({
            "question": str(r.get("question", ""))[:500],
            "category": str(r.get("category", ""))[:80],
            "correct": r.get("correct") if isinstance(r.get("correct"), bool) else None,
            "self rating": r.get("rating") if r.get("rating") in
                ("again", "hard", "good", "easy") else None,
            "seconds taken": round(seconds, 1),
            "answered": bool(r.get("answered", True)),
            "learner answer": str(r.get("answer", ""))[:500],
            "explanation": str(r.get("explanation", ""))[:500],
            "speaking score of 100": r.get("speaking_score"),
            "speaking feedback": str(r.get("speaking_feedback", ""))[:500],
            "answer mode": str(r.get("mode", ""))[:40],
        })
    return rows


def _session_fingerprint(payload: SessionAnalysisRequest,
                         rows: list[dict[str, Any]]) -> str:
    canonical = {
        "format": ANALYSIS_FORMAT_VERSION,
        "title": payload.title, "kind": payload.practice_type,
        "level": payload.level, "goal": payload.goal_text,
        "timed_out": payload.timed_out, "rows": rows,
    }
    blob = json.dumps(canonical, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


def _session_cache_path(user_id: str) -> Path:
    return _user_dir(user_id) / "session-analysis.json"


def _read_session_cache(user_id: str) -> dict[str, Any]:
    try:
        path = _session_cache_path(user_id)
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


def _write_session_cache(user_id: str, cache: dict[str, Any]) -> None:
    # Keep only the most recent session analyses.
    if len(cache) > 50:
        cache = dict(sorted(cache.items(),
                            key=lambda kv: kv[1].get("generated_at", 0))[-50:])
    _session_cache_path(user_id).write_text(
        json.dumps(cache, indent=2, ensure_ascii=False), encoding="utf-8"
    )


def _session_fallback(payload: SessionAnalysisRequest,
                      rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Honest rule-based read when no AI provider is available."""
    id_lang = payload.language == "id"
    graded = [r for r in rows if r["correct"] is not None]
    wrong = [r for r in graded if not r["correct"]]
    unanswered = [r for r in rows if not r["answered"]]
    hard = [r for r in rows if r["self rating"] in ("again", "hard")]
    timed = [r for r in rows if r["seconds taken"] > 0]
    avg = (sum(r["seconds taken"] for r in timed) / len(timed)) if timed else 0
    slow_right = [r for r in timed if r["correct"] and avg
                  and r["seconds taken"] >= 2 * avg]
    fast_wrong = [r for r in timed if r["correct"] is False and avg
                  and r["seconds taken"] <= 0.5 * avg]
    perfect = bool(graded) and not wrong and not unanswered and not hard
    if id_lang:
        summary = ("Sesi ini bersih: semua soal ternilai benar, jadi belum ada "
                   "kelemahan yang terkonfirmasi dari sesi ini. Yang perlu "
                   "diuji berikutnya adalah apakah hasil ini bertahan di "
                   "soal yang lebih sulit atau tema yang lebih luas."
                   if perfect else
                   "Analisa dasar dari sesi ini, berdasarkan jawaban dan "
                   "waktu pengerjaanmu.")
        weaknesses = []
        if wrong:
            cats = sorted({r["category"] for r in wrong if r["category"]})
            weaknesses.append(
                f"{len(wrong)} soal salah"
                + (f", terutama di {', '.join(cats)}" if cats else "")
                + ". Baca lagi penjelasannya di review soal di bawah.")
        if hard:
            weaknesses.append(
                f"{len(hard)} soal uraian kamu nilai sulit sendiri, itu "
                "bagian yang paling perlu diulang.")
        if unanswered:
            weaknesses.append(
                f"{len(unanswered)} soal tidak terjawab"
                + (" saat waktu habis, alokasi waktumu perlu diatur ulang."
                   if payload.timed_out else "."))
        if not weaknesses:
            weaknesses.append("Tidak ada kelemahan terkonfirmasi dari sesi ini.")
        patterns = []
        if slow_right:
            patterns.append(f"{len(slow_right)} soal benar tapi jauh lebih "
                            "lama dari rata-rata: pengetahuanmu ada, temponya "
                            "yang perlu dilatih.")
        if fast_wrong:
            patterns.append(f"{len(fast_wrong)} soal salah dan dijawab jauh "
                            "lebih cepat dari rata-rata: kemungkinan terburu-buru.")
        suggestions = [{
            "title": "Ulangi soal yang belum tuntas" if (wrong or hard) else "Naikkan tantangannya",
            "detail": ("Kerjakan review soal yang jatuh tempo supaya soal "
                       "yang salah atau terasa sulit itu kembali terjadwal."
                       if (wrong or hard) else
                       "Buat set berikutnya dengan level atau tema yang "
                       "lebih menantang untuk menguji batasmu."),
            "action": "review" if (wrong or hard) else "new",
        }]
    else:
        summary = ("A clean session: every graded question was correct, so "
                   "this session confirms no weakness. What to test next is "
                   "whether it holds on harder questions or a wider theme."
                   if perfect else
                   "A basic read of this session, from your answers and "
                   "how long each question took.")
        weaknesses = []
        if wrong:
            cats = sorted({r["category"] for r in wrong if r["category"]})
            weaknesses.append(
                f"{len(wrong)} wrong"
                + (f", mainly in {', '.join(cats)}" if cats else "")
                + ". Re-read those explanations in the review below.")
        if hard:
            weaknesses.append(
                f"{len(hard)} written questions you rated hard yourself; "
                "those need the most repetition.")
        if unanswered:
            weaknesses.append(
                f"{len(unanswered)} questions left unanswered"
                + (" when time ran out; your time allocation needs work."
                   if payload.timed_out else "."))
        if not weaknesses:
            weaknesses.append("No confirmed weakness from this session.")
        patterns = []
        if slow_right:
            patterns.append(f"{len(slow_right)} correct but far slower than "
                            "average: the knowledge is there, pacing needs work.")
        if fast_wrong:
            patterns.append(f"{len(fast_wrong)} wrong and far faster than "
                            "average: likely rushing.")
        suggestions = [{
            "title": "Repeat what is not settled" if (wrong or hard) else "Raise the challenge",
            "detail": ("Clear the due reviews so the wrong or hard questions "
                       "come back on schedule."
                       if (wrong or hard) else
                       "Make the next set harder or wider to find your limit."),
            "action": "review" if (wrong or hard) else "new",
        }]
    return {"summary": summary, "strengths": [], "weaknesses": weaknesses,
            "patterns": patterns, "suggestions": suggestions}


async def _run_session_analysis(payload: SessionAnalysisRequest,
                                rows: list[dict[str, Any]]) -> dict[str, Any]:
    from chiron.services.llm import complete as llm_complete

    lang_name = "Bahasa Indonesia" if payload.language == "id" else "English"
    data = {
        "session": payload.title,
        "kind": payload.practice_type,
        "level": payload.level,
        "goal": payload.goal_text,
        "standard it follows": payload.standard_basis,
        "ran out of time": payload.timed_out,
        "questions": rows,
    }
    system = (
        "You are a learning analyst inside a self-hosted study app. "
        "You analyse ONE practice session the learner just finished, "
        "in warm plain language. "
        f"Write every field in {lang_name}. "
        "Return ONLY a JSON object, no markdown fences, with keys: "
        "summary (string), strengths (array of strings), "
        "weaknesses (array of strings), patterns (array of strings), "
        "suggestions (array of objects with title, detail, action "
        "where action is 'review', 'new', or null)."
    )
    prompt = (
        "The session that just finished:\n"
        + json.dumps(data, ensure_ascii=False)
        + "\n\nAnalyse this session only, not the learner's whole history:\n"
        "- summary: two or three sentences on how this session went.\n"
        "- strengths: what went genuinely well in this session, at "
        "most 3 short sentences.\n"
        "- weaknesses: what this session actually exposed, at most 4 "
        "short sentences, naming the kind of question or sub-skill "
        "that went wrong. If the session was perfect or near it, say "
        "plainly that it confirms no weakness and name what to test "
        "next instead of inventing one.\n"
        "- patterns: pacing and approach in this session, at most 3 "
        "short sentences: slow but correct, fast but wrong, "
        "unanswered, self-rated difficulty. For a timed professional "
        "session, judge pacing against the time limit; for casual, "
        "judge from answers, level, and time taken.\n"
        "- suggestions: the next concrete steps after this session, "
        "at most 3, short title plus one or two sentences. Use action "
        "'review' for clearing due reviews, 'new' for a new practice "
        "set, otherwise null.\n"
        "- Speaking rows carry a rubric score and feedback: judge "
        "content, fluency, and vocabulary/grammar from them. A "
        "listening row answered in reading fallback mode (transcript "
        "shown because no voice provider is configured) is not "
        "evidence about listening skill; say so instead of scoring "
        "the skill.\n"
        "- Plain human language throughout: no data dumps, no lists "
        "of counts, no internal or technical terms, speak to the "
        "learner directly. A few figures woven into sentences are "
        "fine where they help."
    )
    text = await asyncio.wait_for(
        llm_complete(prompt, system_prompt=system, max_retries=1),
        timeout=180,
    )
    analysis = _parse_analysis(text)
    if analysis is None:
        raise ValueError("model returned unparseable analysis")
    return analysis


@router.post("/session-analysis")
async def practice_session_analysis(
    payload: SessionAnalysisRequest,
    user: TokenPayload = Depends(require_auth),
):
    rows = _session_rows(payload)
    if not rows:
        return {"status": "empty", "cached": False, "analysis": None,
                "generated_at": None}
    fingerprint = _session_fingerprint(payload, rows)
    key = f"{payload.language}:{fingerprint}"
    lock = _analysis_locks.setdefault(f"{_uid(user)}:session", asyncio.Lock())
    async with lock:
        cache = _read_session_cache(_uid(user))
        slot = cache.get(key) or {}
        if (not payload.force and slot.get("format") == ANALYSIS_FORMAT_VERSION
                and slot.get("analysis")):
            return {"status": slot.get("status", "ok"), "cached": True,
                    "reason": slot.get("reason"),
                    "analysis": slot["analysis"],
                    "generated_at": slot.get("generated_at")}
        status, reason = "ok", None
        try:
            analysis = await _run_session_analysis(payload, rows)
        except Exception as exc:  # provider missing/down: honest fallback
            logger.warning("chiron session analysis failed: %s", exc)
            status = "unavailable"
            reason = ("provider_not_configured"
                      if "not configured" in str(exc).lower()
                      or "no active" in str(exc).lower() else "failed")
            analysis = _session_fallback(payload, rows)
        generated_at = time.time()
        cache[key] = {
            "format": ANALYSIS_FORMAT_VERSION,
            "status": status,
            "reason": reason,
            "generated_at": generated_at,
            "analysis": analysis,
        }
        _write_session_cache(_uid(user), cache)
        return {"status": status, "reason": reason, "cached": False,
                "analysis": analysis, "generated_at": generated_at}

@router.post("/questions/sanitized")
async def sanitized_questions(
    payload: SanitizedRequest, user: TokenPayload = Depends(require_auth)
):
    return {"questions": await _sanitized_for(_uid(user), payload.entry_ids)}


@router.get("/questions/{entry_id}/solution")
async def question_solution(entry_id: int, user: TokenPayload = Depends(require_auth)):
    store = get_sqlite_session_store()
    practice = PracticeStore(store.db_path)
    state = await asyncio.to_thread(practice.state, entry_id)
    entry = await store.get_notebook_entry(entry_id)
    if entry is None:
        raise HTTPException(404, "Question not found")
    # Self-rated questions (essay/short answer, no objective key) show
    # their explanation in the final review BEFORE the learner rates
    # difficulty, so the review-count gate only applies to objectively
    # graded questions.
    kind = str(entry.get("question_type") or "")
    options = entry.get("options")
    if not options and entry.get("options_json"):
        try:
            options = json.loads(entry["options_json"])
        except Exception:
            options = None
    self_rated = (
        kind in {"qualitative", "short_answer", "essay", "free_response", "speaking"}
        or not options
    )
    if int(state.get("review_count") or 0) <= 0 and not self_rated:
        raise HTTPException(403, "Answer this question first")
    voice = _voice.question_voice(_uid(user), entry_id) or {}
    return {
        "entry_id": entry_id,
        "correct_answer": entry.get("correct_answer", ""),
        "explanation": entry.get("explanation", ""),
        # Released only after a recorded review: the listening
        # script must not leak mid-session through this endpoint.
        "transcript": (
            voice.get("audio_text", "")
            if int(state.get("review_count") or 0) > 0 else ""
        ),
        "rubric": voice.get("rubric", ""),
        "source": voice.get("source") or {},
    }


# ── Voice practice, streak, import, export ──────────────────────────
# Listening/speaking questions share the bank and the runner. Voice
# providers come from the admin catalog (services.tts / services.stt)
# and may simply not be configured: every endpoint below answers that
# state honestly so the UI can offer its labelled fallback (device
# voice, reading the transcript, typing the answer) instead of a
# silent empty question.


@router.get("/voice-status")
async def voice_status(user: TokenPayload = Depends(require_auth)):
    return _voice.voice_status()


class ListeningAudioRequest(BaseModel):
    session_id: str = Field(default="", max_length=64)
    practice_type: str = Field(default="casual", pattern=r"^(casual|professional)$")
    goal_text: str = Field(default="", max_length=500)
    standard_basis: str = Field(default="", max_length=1000)


@router.post("/questions/{entry_id}/audio")
async def listening_audio(
    entry_id: int,
    payload: ListeningAudioRequest,
    user: TokenPayload = Depends(require_auth),
):
    """The real recording for one listening question.

    Audio was downloaded at creation time from its licensed source
    and is served from the learner's folder. Replay budget: casual
    replays freely; professional follows the goal standard (IELTS
    once, otherwise twice) per session. There is no TTS fallback:
    a missing file is reported honestly and the UI offers reading
    the transcript as labelled reading practice.
    """
    voice = _voice.question_voice(_uid(user), entry_id)
    if not voice or voice.get("kind") != "listening":
        raise HTTPException(404, "Bukan soal listening")
    limit = _voice.max_plays(
        payload.practice_type, payload.goal_text, payload.standard_basis
    )
    session_id = payload.session_id or "default"
    used, allowed = _voice.register_play(_uid(user), entry_id, session_id, limit)
    if not allowed:
        raise HTTPException(
            429,
            {
                "code": "replay_limit",
                "message": (
                    "Batas putar ulang sesi ini sudah habis "
                    f"({limit}x, sesuai standar tujuan)."
                ),
                "plays_used": used,
                "max_plays": limit,
            },
        )
    stored = _voice.read_stored_audio(_uid(user), voice.get("audio_file", ""))
    if stored is None:
        raise HTTPException(
            409,
            {
                "code": "audio_missing",
                "message": (
                    "Berkas audio soal ini tidak ada di instans. Kamu "
                    "bisa membaca transkripnya sebagai latihan membaca, "
                    "atau buat set listening baru."
                ),
                "plays_used": used,
                "max_plays": limit,
            },
        )
    audio, content_type = stored
    return Response(
        content=audio,
        media_type=content_type,
        headers={
            "Cache-Control": "no-store",
            "X-Chiron-Plays-Used": str(used),
            "X-Chiron-Max-Plays": str(limit),
        },
    )


@router.post("/questions/{entry_id}/reading-fallback")
async def listening_reading_fallback(
    entry_id: int,
    user: TokenPayload = Depends(require_auth),
):
    """Explicit reading mode: reveal the transcript before answering.

    Only on the learner's explicit choice (audio missing, hearing
    accessibility, or preference). The session analysis is told the
    mode, so it never reads this as listening evidence.
    """
    voice = _voice.question_voice(_uid(user), entry_id)
    if not voice or voice.get("kind") != "listening":
        raise HTTPException(404, "Bukan soal listening")
    return {
        "transcript": voice.get("audio_text", ""),
        "source": voice.get("source") or {},
        "mode": "reading_fallback",
    }


@router.post("/questions/{entry_id}/speaking")
async def speaking_attempt(
    entry_id: int,
    file: UploadFile | None = File(default=None),
    transcript: str = Form(default=""),
    duration_seconds: float = Form(default=0),
    language: str = Form(default="en"),
    practice_type: str = Form(default="casual"),
    goal_text: str = Form(default=""),
    user: TokenPayload = Depends(require_auth),
):
    """Grade one speaking answer against its rubric.

    Audio goes only to the configured STT provider and is stored in
    the learner's own folder (pruned). Without STT the endpoint says
    so and the UI falls back to a typed answer, graded the same way.
    """
    store = get_sqlite_session_store()
    entry = await store.get_notebook_entry(entry_id)
    if entry is None:
        raise HTTPException(404, "Question not found")
    voice = _voice.question_voice(_uid(user), entry_id) or {}
    rubric = voice.get("rubric", "")
    mode = "typed"
    recording: bytes | None = None
    recording_ext = "webm"
    text = (transcript or "").strip()
    if file is not None:
        recording = await file.read()
        if recording and len(recording) > _voice.MAX_RECORDING_BYTES:
            raise HTTPException(413, "Rekaman terlalu besar (maksimal 25 MB)")
        if recording:
            if not _voice.voice_status()["stt"]["configured"]:
                raise HTTPException(
                    409,
                    {
                        "code": "stt_not_configured",
                        "message": (
                            "Provider transkrip (STT) belum diatur admin, "
                            "jadi rekaman belum bisa ditranskrip. Ketik "
                            "jawabanmu sebagai gantinya. Admin bisa "
                            "mengaturnya di Settings > Voice."
                        ),
                    },
                )
            from chiron.services.voice import transcribe_audio

            try:
                text = (
                    await transcribe_audio(
                        recording,
                        filename=file.filename or "audio.webm",
                        content_type=file.content_type or "application/octet-stream",
                        language=None,
                    )
                ).strip()
            except Exception as exc:
                logger.warning("speaking STT failed: %s", exc)
                raise HTTPException(
                    502,
                    {
                        "code": "stt_failed",
                        "message": "Provider transkrip gagal membaca rekaman. Coba lagi, atau ketik jawabanmu.",
                    },
                ) from exc
            mode = "voice"
            recording_ext = Path(file.filename or "audio.webm").suffix.lstrip(".") or "webm"
        else:
            recording = None
    if not text:
        raise HTTPException(422, "Belum ada jawaban: rekam atau ketik dulu")
    grade = await _voice.grade_speaking(
        prompt=str(entry.get("question") or ""),
        rubric=rubric,
        transcript=text,
        duration_seconds=max(0.0, duration_seconds),
        language=language,
        practice_type=practice_type if practice_type in PRACTICE_TYPES else "casual",
        goal_text=goal_text,
    )
    attempt = _voice.record_attempt(
        _uid(user),
        entry_id=entry_id,
        transcript=text,
        grade=grade,
        mode=mode,
        duration_seconds=max(0.0, duration_seconds),
        recording=recording,
        recording_ext=recording_ext,
    )
    return {
        "attempt_id": attempt["id"],
        "mode": mode,
        "transcript": text,
        "grade": grade,
        "rating": _voice.rating_for_score(int(grade.get("score") or 0)),
    }


@router.get("/streak")
async def practice_streak(
    timezone: str = "Asia/Jakarta",
    user: TokenPayload = Depends(require_auth),
):
    store = get_sqlite_session_store()
    owner: dict[int, dict[str, str]] = {}
    try:
        report = await asyncio.to_thread(_report_sync, store.db_path, owner, timezone)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return _streak_for(_uid(user), report, timezone)


class ImportRequest(BaseModel):
    content: str = Field(min_length=1, max_length=5 * 1024 * 1024)
    filename: str = Field(default="", max_length=200)
    format: str = Field(default="auto", pattern=r"^(auto|text|markdown|md|txt|csv|json)$")
    title: str = Field(default="", max_length=200)
    practice_type: str = Field(default="casual", pattern=r"^(casual|professional)$")
    level: str | None = Field(
        default="intermediate",
        pattern=r"^(first-timer|newbie|intermediate|advanced|proficient)$",
    )
    goal_type: str | None = Field(
        default=None, pattern=r"^(certification|exam|olympiad|other)$"
    )
    goal_text: str = Field(default="", max_length=500)
    time_limit_minutes: int | None = Field(default=None, ge=1, le=600)
    standard_basis: str = Field(default="", max_length=1000)
    language: str = Field(default="en", max_length=5)


async def _import_preview(user_id: str, payload: ImportRequest) -> dict[str, Any]:
    try:
        parsed = _voice.parse_import(payload.content, payload.filename, payload.format)
    except (ValueError, json.JSONDecodeError) as exc:
        raise HTTPException(422, str(exc)) from exc
    # Duplicates: within the file and against the existing bank, by
    # the same question identity the review queue dedupes with.
    store = get_sqlite_session_store()
    practice = PracticeStore(store.db_path)
    bank = await asyncio.to_thread(practice.bank_entries)
    bank_keys = set()
    for row in bank:
        key = question_key(row.get("question"), row.get("options_json"))
        if key is not None:
            bank_keys.add(key)
    seen: set = set()
    questions = []
    duplicates = 0
    for q in parsed["questions"]:
        key = question_key(q["question"], q.get("options"))
        duplicate = key is not None and (key in seen or key in bank_keys)
        if key is not None:
            seen.add(key)
        if duplicate:
            duplicates += 1
        questions.append({
            "question": q["question"],
            "question_type": q["question_type"],
            "options": q.get("options") or None,
            "correct_answer": q.get("correct_answer", ""),
            "explanation": q.get("explanation", ""),
            "audio_text": q.get("audio_text", ""),
            "rubric": q.get("rubric", ""),
            "audio_url": q.get("audio_url", ""),
            "source": q.get("source") or {},
            "duplicate": duplicate,
        })
    return {
        "format": parsed["format"],
        "total": len(questions) + len(parsed["errors"]),
        "valid": len(questions),
        "duplicates": duplicates,
        "errors": parsed["errors"],
        "questions": questions,
    }


@router.post("/import/preview")
async def import_preview(
    payload: ImportRequest, user: TokenPayload = Depends(require_auth)
):
    """Validate + preview imported questions before they enter the bank."""
    return await _import_preview(_uid(user), payload)


@router.post("/import/commit", status_code=201)
async def import_commit(
    payload: ImportRequest, user: TokenPayload = Depends(require_auth)
):
    """Import previewed questions as a ready practice set.

    Duplicates (in-file or already in the bank) are skipped, never
    doubled. The set follows the same two practice kinds as any
    other: casual with a level, professional timed with a goal.
    """
    preview = await _import_preview(_uid(user), payload)
    fresh = [q for q in preview["questions"] if not q["duplicate"]]
    if preview["errors"] and not fresh:
        raise HTTPException(422, "Tidak ada soal valid untuk diimpor")
    if not fresh:
        raise HTTPException(
            422, "Semua soal sudah ada di bank soalmu (duplikat), tidak ada yang diimpor"
        )
    if len(fresh) > 40:
        raise HTTPException(422, "Maksimal 40 soal per set; pecah impornya")
    if payload.practice_type == "professional" and not (
        payload.goal_type or payload.goal_text.strip()
    ):
        raise HTTPException(
            422, "Professional practice needs a goal (certification, exam, olympiad, or other)"
        )
    tasks = _read_tasks(_uid(user))
    if len(tasks) >= MAX_TASKS:
        raise HTTPException(400, "Too many tasks")
    # Real recordings are downloaded (safety-checked, size-capped)
    # before anything is stored; a failed download rejects the
    # import honestly instead of creating silent listening questions.
    for q in fresh:
        if q["question_type"] == "listening":
            try:
                data, ext = await _voice.download_audio(q.get("audio_url", ""))
            except ValueError as exc:
                raise HTTPException(
                    422, f"Audio listening tidak bisa diunduh: {exc}"
                ) from exc
            q["audio_file"] = _voice.store_audio(_uid(user), data, ext)
    skills = sorted(
        {q["question_type"] for q in fresh} & {"listening", "speaking"}
    )
    title = payload.title.strip() or "Soal impor"
    task_id = uuid.uuid4().hex[:16]
    now = time.time()
    professional = payload.practice_type == "professional"
    task = {
        "id": task_id,
        "title": title,
        "topic": title,
        "document_id": None,
        "document_title": "",
        "count": len(fresh),
        "difficulty": (
            LEVEL_DIFFICULTY.get(payload.level or "", "medium")
            if not professional else "medium"
        ),
        "practice_type": payload.practice_type,
        "level": payload.level if not professional else None,
        "count_source": "user",
        "recommendation_reason": "",
        "goal_type": payload.goal_type if professional else None,
        "goal_text": payload.goal_text.strip() if professional else "",
        "time_limit_minutes": (
            int(payload.time_limit_minutes or 60) if professional else None
        ),
        "standard_basis": (
            payload.standard_basis.strip()
            or "Set impor berwaktu dari soal pengguna."
        ) if professional else "",
        "skills": skills,
        "last_session": None,
        "due_date": None,
        "language": "en" if payload.language.startswith("en") else "id",
        "status": "ready",
        "error": "",
        "entry_ids": [],
        "created_at": now,
        "updated_at": now,
    }
    tasks.append(task)
    _write_tasks(_uid(user), tasks)
    store = get_sqlite_session_store()
    entry_ids: list[int] = []
    try:
        for i, q in enumerate(fresh):
            qid = f"task-{task_id}-{i + 1}"
            await store.upsert_notebook_entries(None, [{
                "session_id": "",
                "origin_type": "document_analysis",
                "origin_ref": task_id,
                "turn_id": "",
                "question_id": qid,
                "question": q["question"],
                "question_type": q["question_type"],
                "options": q["options"],
                "correct_answer": q["correct_answer"],
                "explanation": q["explanation"],
                "difficulty": task["difficulty"],
                "user_answer": "",
                "source": "import",
                "is_correct": False,
                "attempt_count": 0,
            }])
            entry = await store.find_notebook_entry_by_origin(
                "document_analysis", task_id, qid, turn_id=""
            )
            if entry and entry.get("id") is not None:
                entry_ids.append(int(entry["id"]))
                if q["question_type"] in {"listening", "speaking"}:
                    _voice.set_question_voice(
                        _uid(user), int(entry["id"]),
                        kind=q["question_type"],
                        audio_text=q.get("audio_text", ""),
                        rubric=q.get("rubric", ""),
                        language=task["language"],
                        source=q.get("source") or {},
                        audio_file=q.get("audio_file", ""),
                    )
    except Exception:
        remaining = [t for t in _read_tasks(_uid(user)) if t.get("id") != task_id]
        _write_tasks(_uid(user), remaining)
        raise
    task["entry_ids"] = entry_ids
    _write_tasks(_uid(user), tasks)
    stats = {"answered": 0, "total": len(entry_ids), "score": None}
    return {
        **_public(task, stats),
        "imported": len(entry_ids),
        "duplicates_skipped": preview["duplicates"],
        "errors": preview["errors"],
    }


@router.get("/export")
async def export_report(
    format: str = "md",
    timezone: str = "Asia/Jakarta",
    language: str = "en",
    user: TokenPayload = Depends(require_auth),
):
    """Downloadable Report + session history (own data only)."""
    if format not in {"md", "markdown", "csv"}:
        raise HTTPException(422, "Format ekspor: md atau csv")
    store = get_sqlite_session_store()
    tasks = _read_tasks(_uid(user))
    owner: dict[int, dict[str, str]] = {}
    for task in tasks:
        for eid in task.get("entry_ids") or []:
            owner[int(eid)] = {
                "title": task.get("title", ""), "topic": task.get("topic", ""),
            }
    try:
        report = await asyncio.to_thread(
            _report_sync, store.db_path, owner, timezone
        )
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    streak = _streak_for(_uid(user), report, timezone)
    speaking = _voice.speaking_summary(_uid(user))
    export_tasks = [{**t, "_meta": _practice_meta(t)} for t in tasks]
    stamp = time.strftime("%Y%m%d")
    if format == "csv":
        body = _voice.export_csv(
            report=report, tasks=export_tasks, streak=streak,
            speaking=speaking, timezone_name=timezone,
        )
        return Response(
            content=body.encode("utf-8-sig"),
            media_type="text/csv",
            headers={
                "Content-Disposition":
                    f'attachment; filename="chiron-practice-report-{stamp}.csv"'
            },
        )
    body = _voice.export_markdown(
        report=report, tasks=export_tasks, streak=streak,
        speaking=speaking, timezone_name=timezone, language=language,
    )
    return Response(
        content=body.encode("utf-8"),
        media_type="text/markdown",
        headers={
            "Content-Disposition":
                f'attachment; filename="chiron-practice-report-{stamp}.md"'
        },
    )




# ── Study Plan (recurring practice schedule per theme) ──────────────
# Contract with the Study Plan page (which replaces Review; the old
# review controls above stay). Lifecycle, weekly all-theme coverage,
# review grouping, and validation live in services/chiron_study_plan;
# this router binds sessions to generated practice sets, calendar
# reminder events, and email reminders.

from chiron.services import chiron_study_plan as _sp  # noqa: E402


class StudyPlanRequest(BaseModel):
    theme: str = Field(default="", max_length=200)
    practice_type: str = Field(default="", max_length=20)
    level: str | None = Field(default=None, max_length=40)
    goal_type: str | None = Field(default=None, max_length=40)
    goal_text: str = Field(default="", max_length=500)
    weekdays: list[int] = Field(default_factory=list, max_length=7)
    time: str = Field(default="", max_length=5)
    timezone: str = Field(default="Asia/Jakarta", max_length=64)
    count: int | None = Field(default=None, ge=1, le=40)
    count_source: str = Field(default="user", pattern=r"^(user|agent)$")
    reminders: dict[str, bool] | None = None
    active: bool = True
    language: str = Field(default="en", max_length=5)
    recommendation_reason: str = Field(default="", max_length=500)
    time_limit_minutes: int | None = Field(default=None, ge=1, le=600)
    standard_basis: str = Field(default="", max_length=1000)
    skills: list[str] = Field(default_factory=list, max_length=2)


async def _task_states(
    user_id: str, state: dict[str, Any]
) -> dict[str, dict[str, Any]]:
    """Completion evidence for the tasks bound to sessions."""
    tasks = {t["id"]: t for t in _read_tasks(user_id)}
    wanted = {
        s["task_id"] for s in state.get("sessions") or [] if s.get("task_id")
    }
    store = get_sqlite_session_store()
    out: dict[str, dict[str, Any]] = {}
    for task_id in wanted:
        task = tasks.get(task_id)
        if task is None:
            continue
        stats = await asyncio.to_thread(
            _stats_sync, store.db_path, list(task.get("entry_ids") or [])
        )
        status = task.get("status") or "ready"
        if stats["total"] and stats["answered"] >= stats["total"]:
            status = "done"
        elif status == "ready" and stats["answered"] > 0:
            status = "in_progress"
        out[task_id] = {
            "answered": stats["answered"],
            "total": stats["total"],
            "status": status,
            "completed_at": (task.get("last_session") or {}).get("finished_at"),
        }
    return out


async def _study_adherence(user_id: str) -> list[dict[str, Any]]:
    """Schedule adherence per theme for the Report (empty without a
    study plan)."""
    if not _sp.has_state_file(user_id):
        return []
    state = _sp.read_state(user_id)
    now = time.time()
    state = _sp.reconcile(
        state, now=now, task_states=await _task_states(user_id, state)
    )
    return _sp.adherence(state, now=now)


def _start_task(user_id: str, task: dict[str, Any]) -> None:
    tasks = _read_tasks(user_id)
    tasks.append(task)
    _write_tasks(user_id, tasks)
    job = asyncio.get_running_loop().create_task(_generate(user_id, task["id"]))
    _jobs[(user_id, task["id"])] = job


_prepare_bg_tasks: set[asyncio.Task] = set()


async def _prepare_session(
    user_id: str,
    state: dict[str, Any],
    session: dict[str, Any],
    *,
    await_professional: bool,
    casual_count_cache: dict[str, Any],
) -> bool:
    """Make sure a session has its practice set, creating the task and
    starting generation when needed. Returns True when a new task was
    created. Professional count/time/standard come from
    _professional_plan when the plan does not carry them; in a plain
    GET that research runs in the background so the response never
    blocks on it. Casual counts come from the habit recommendation
    when the plan leaves the count to the agent."""
    plan = next(
        (p for p in state.get("plans") or [] if p["id"] == session.get("plan_id")),
        None,
    )
    if plan is None:
        return False
    tasks = {t["id"]: t for t in _read_tasks(user_id)}
    existing = tasks.get(session.get("task_id") or "")
    if existing is not None and existing.get("status") != "failed":
        session["task_status"] = existing.get("status")
        return False
    if len(tasks) >= MAX_TASKS:
        logger.warning("study plan prepare skipped: task list full for %s", user_id)
        return False

    count = session.get("count") or plan.get("count")
    plan_fields: dict[str, Any] = {}
    if plan.get("practice_type") == "professional":
        if plan.get("time_limit_minutes") and (plan.get("standard_basis") or "").strip():
            plan_fields = {
                "count": count,
                "time_limit_minutes": plan["time_limit_minutes"],
                "standard_basis": plan["standard_basis"],
            }
        elif not await_professional:
            job = asyncio.get_running_loop().create_task(
                _prepare_session_bg(user_id, session["id"])
            )
            _prepare_bg_tasks.add(job)
            job.add_done_callback(_prepare_bg_tasks.discard)
            return False
        else:
            plan_fields = await _professional_plan(
                CreateTaskRequest(
                    topic=plan["theme"],
                    practice_type="professional",
                    goal_type=plan.get("goal_type"),
                    goal_text=plan.get("goal_text", ""),
                    count=int(count or 20),
                    language=plan.get("language", "id"),
                )
            )
        count = count or plan_fields.get("count")
        if count:
            # A count the learner chose wins over the researched one.
            plan_fields["count"] = count
    elif not count:
        if "count" not in casual_count_cache:
            store = get_sqlite_session_store()
            owner: dict[int, dict[str, str]] = {}
            for task in tasks.values():
                for eid in task.get("entry_ids") or []:
                    owner[int(eid)] = {
                        "title": task.get("title", ""),
                        "topic": task.get("topic", ""),
                    }
            try:
                report = await asyncio.to_thread(
                    _report_sync, store.db_path, owner,
                    plan.get("timezone", "Asia/Jakarta"),
                )
                casual_count_cache["count"] = _casual_recommendation(
                    list(tasks.values()), report
                )["count"]
            except Exception:
                casual_count_cache["count"] = 5
        count = casual_count_cache["count"]

    payload = CreateTaskRequest(
        title=plan["theme"],
        topic=plan["theme"],
        count=int(count or 5),
        practice_type=plan["practice_type"],
        level=plan.get("level"),
        count_source=plan.get("count_source", "user"),
        recommendation_reason=plan.get("recommendation_reason", ""),
        goal_type=plan.get("goal_type"),
        goal_text=plan.get("goal_text", ""),
        time_limit_minutes=plan_fields.get("time_limit_minutes"),
        standard_basis=plan_fields.get("standard_basis", ""),
        due_date=session.get("scheduled_date"),
        language=plan.get("language", "id"),
        skills=list(plan.get("skills") or []),
    )
    task = _task_record(payload, plan_fields)
    _start_task(user_id, task)
    session["task_id"] = task["id"]
    session["task_status"] = "generating"
    session["count"] = task["count"]
    return True


async def _prepare_session_bg(user_id: str, session_id: str) -> None:
    try:
        state = _sp.read_state(user_id)
        state = _sp.reconcile(
            state, now=time.time(),
            task_states=await _task_states(user_id, state),
        )
        session = next(
            (s for s in state.get("sessions") or [] if s["id"] == session_id),
            None,
        )
        if session is None or session.get("status") not in {
            "upcoming", "ready", "shifted",
        }:
            return
        await _prepare_session(
            user_id, state, session,
            await_professional=True, casual_count_cache={},
        )
        _sp.write_state(user_id, state)
    except Exception:
        logger.exception("study plan background prepare failed for %s", user_id)


def _calendar_sync(state: dict[str, Any]) -> None:
    """Create/update/delete calendar reminder events for sessions.

    Runs in a thread; the calendar store resolves the account from
    the current-user context, which the auth dependency (API) or the
    sweep (background) sets before calling. Best effort: a calendar
    failure never breaks the study plan itself. The event's
    reminders [30, 0] are what the frontend reminder engine polls, so
    this is also the in-app reminder channel."""
    from datetime import datetime as _dt
    from datetime import timedelta as _td
    from datetime import timezone as _tz

    try:
        from chiron.services.calendar.models import (
            EventInput,
            EventPatch,
            EventPatchRequest,
        )
        from chiron.services.calendar.store import get_calendar_store

        store = get_calendar_store()
    except Exception:
        logger.exception("study plan calendar store unavailable")
        return
    plan_by_id = {p["id"]: p for p in state.get("plans") or []}
    for session in state.get("sessions") or []:
        plan = plan_by_id.get(session.get("plan_id"))
        reminders = (plan or {}).get("reminders") or {}
        desired = bool(
            plan
            and plan.get("active", True)
            and reminders.get("calendar", True)
            and session.get("status") in {"upcoming", "ready", "shifted"}
        )
        event_id = session.get("calendar_event_id")
        try:
            if not desired:
                if event_id:
                    try:
                        store.delete(event_id)
                    except Exception:
                        pass
                    session["calendar_event_id"] = None
                    session["calendar_signature"] = ""
                continue
            start = _dt.fromtimestamp(
                float(session["scheduled_at"]), _tz.utc
            )
            minutes = max(30, int(plan.get("time_limit_minutes") or 30))
            kind = (
                f"casual level {plan.get('level')}"
                if plan.get("practice_type") == "casual"
                else f"professional: {plan.get('goal_text') or plan.get('goal_type') or ''}"
            )
            count = session.get("count") or plan.get("count")
            fields = {
                "title": f"Latihan {plan.get('theme', '')}",
                "notes": (
                    f"Sesi study plan ({kind})"
                    + (f", {count} soal" if count else "")
                    + ". Boleh dikerjakan lebih awal."
                ),
                "start": start.isoformat().replace("+00:00", "Z"),
                "end": (start + _td(minutes=minutes)).isoformat().replace(
                    "+00:00", "Z"
                ),
                "tzid": plan.get("timezone", "Asia/Jakarta"),
                "reminders": [30, 0] if reminders.get("in_app", True) else [],
            }
            signature = json.dumps(fields, sort_keys=True)
            if event_id and session.get("calendar_signature") == signature:
                continue
            if event_id:
                try:
                    store.update(
                        event_id,
                        EventPatchRequest(changes=EventPatch(**fields)),
                    )
                except Exception:
                    event_id = None
            if not event_id:
                created = store.create(EventInput(**fields))
                event = created.get("event") if isinstance(created, dict) else None
                session["calendar_event_id"] = (
                    getattr(event, "id", None)
                    or (event.get("id") if isinstance(event, dict) else None)
                )
            session["calendar_signature"] = signature
        except Exception:
            logger.exception(
                "study plan calendar sync failed for session %s",
                session.get("id"),
            )


def _calendar_delete_events(event_ids: list[str]) -> None:
    try:
        from chiron.services.calendar.store import get_calendar_store

        store = get_calendar_store()
    except Exception:
        return
    for event_id in event_ids:
        try:
            store.delete(event_id)
        except Exception:
            pass


async def _study_state_payload(
    user_id: str, timezone_name: str, *, now: float | None = None
) -> dict[str, Any]:
    """Reconcile the cycle, prepare sets inside the window without
    blocking, sync calendar reminders, and return the contract state."""
    now = time.time() if now is None else now
    state = _sp.read_state(user_id)
    state = _sp.reconcile(
        state, now=now, task_states=await _task_states(user_id, state)
    )
    casual_cache: dict[str, Any] = {}
    for session in _sp.sessions_to_prepare(state, now=now):
        await _prepare_session(
            user_id, state, session,
            await_professional=False, casual_count_cache=casual_cache,
        )
    await asyncio.to_thread(_calendar_sync, state)
    _sp.write_state(user_id, state)

    # Review grouping: due questions follow the schedule.
    store = get_sqlite_session_store()
    practice = PracticeStore(store.db_path)
    # Sequential on purpose: both calls initialise the practice
    # tables, which races on a fresh database.
    raw_items = await asyncio.to_thread(practice.review_items)
    disabled = await asyncio.to_thread(practice.disabled_categories)
    owner: dict[int, dict[str, str]] = {}
    for task in _read_tasks(user_id):
        for eid in task.get("entry_ids") or []:
            owner[int(eid)] = {
                "title": task.get("title", ""),
                "topic": task.get("topic", ""),
            }
    items = []
    for item in raw_items:
        theme = owner.get(item["entry_id"], {})
        items.append(
            {
                **item,
                "theme": theme.get("topic") or theme.get("title") or "",
                "category": _category_of(
                    {
                        "question": item.get("question", ""),
                        "question_type": item.get("question_type", ""),
                        "has_options": item.get("has_options"),
                        "task_title": theme.get("title", ""),
                        "topic": theme.get("topic", ""),
                    }
                ),
            }
        )
    grouped = _sp.review_groups(
        items, state, now=now, timezone=timezone_name,
        disabled_categories=disabled,
    )

    from datetime import datetime as _dt
    from datetime import timedelta as _td
    from zoneinfo import ZoneInfo as _ZI

    try:
        zone = _ZI(timezone_name)
    except Exception:
        zone = _ZI("Asia/Jakarta")
    cutoff = (_dt.fromtimestamp(now, zone).date() - _td(days=14)).isoformat()
    plan_by_id = {p["id"]: p for p in state.get("plans") or []}
    sessions = [
        _sp.public_session(s, plan_by_id.get(s.get("plan_id")))
        for s in state.get("sessions") or []
        if s.get("plan_id") in plan_by_id
        and (
            s.get("status") not in {"expired", "expired_done"}
            or (s.get("scheduled_date") or "") >= cutoff
        )
    ]
    return {
        "plans": [_sp.public_plan(p) for p in state.get("plans") or []],
        "sessions": sessions,
        "weekly": _sp.weekly_coverage(state, now=now, timezone=timezone_name),
        "due_today_count": grouped["due_today_count"],
        "due_waiting_count": grouped["due_waiting_count"],
        "review_groups": grouped["review_groups"],
    }


def _check_timezone(timezone_name: str) -> None:
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

    try:
        ZoneInfo(timezone_name)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise HTTPException(422, "Unknown timezone") from exc


@router.get("/study-plan")
async def get_study_plan(
    timezone: str = "Asia/Jakarta",
    user: TokenPayload = Depends(require_auth),
):
    _check_timezone(timezone)
    return await _study_state_payload(_uid(user), timezone)


@router.post("/study-plan", status_code=201)
async def create_study_plan(
    payload: StudyPlanRequest,
    user: TokenPayload = Depends(require_auth),
):
    state = _sp.read_state(_uid(user))
    try:
        _sp.add_plan(
            state, payload.model_dump(), source="manual", now=time.time()
        )
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    _sp.write_state(_uid(user), state)
    return await _study_state_payload(_uid(user), payload.timezone)


@router.put("/study-plan/{plan_id}")
async def update_study_plan(
    plan_id: str,
    payload: StudyPlanRequest,
    user: TokenPayload = Depends(require_auth),
):
    state = _sp.read_state(_uid(user))
    try:
        _sp.update_plan(
            state, plan_id, payload.model_dump(),
            source="manual", now=time.time(),
        )
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    _sp.write_state(_uid(user), state)
    return await _study_state_payload(_uid(user), payload.timezone)


@router.delete("/study-plan/{plan_id}")
async def delete_study_plan(
    plan_id: str,
    timezone: str = "Asia/Jakarta",
    user: TokenPayload = Depends(require_auth),
):
    _check_timezone(timezone)
    state = _sp.read_state(_uid(user))
    event_ids = [
        s["calendar_event_id"]
        for s in state.get("sessions") or []
        if s.get("plan_id") == plan_id and s.get("calendar_event_id")
    ]
    try:
        _sp.delete_plan(state, plan_id)
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    _sp.write_state(_uid(user), state)
    if event_ids:
        await asyncio.to_thread(_calendar_delete_events, event_ids)
    return await _study_state_payload(_uid(user), timezone)


@router.post("/study-plan/sessions/{session_id}/prepare")
async def prepare_study_session(
    session_id: str,
    user: TokenPayload = Depends(require_auth),
):
    """Prepare a session's set now (any time ahead of schedule), or
    return the set that already exists."""
    state = _sp.read_state(_uid(user))
    state = _sp.reconcile(
        state, now=time.time(),
        task_states=await _task_states(_uid(user), state),
    )
    session = next(
        (s for s in state.get("sessions") or [] if s["id"] == session_id), None
    )
    if session is None:
        raise HTTPException(404, "Study session not found")
    if session.get("status") in {"expired", "expired_done"}:
        raise HTTPException(422, "Sesi ini sudah hangus")
    await _prepare_session(
        _uid(user), state, session,
        await_professional=True, casual_count_cache={},
    )
    await asyncio.to_thread(_calendar_sync, state)
    _sp.write_state(_uid(user), state)
    plan = next(
        (p for p in state.get("plans") or [] if p["id"] == session.get("plan_id")),
        None,
    )
    return {
        "session": _sp.public_session(session, plan),
        "task_id": session.get("task_id"),
    }


# ── Study plan reminder sweep (started from api/main.py lifespan) ───


def _reminder_email(
    session: dict[str, Any], plan: dict[str, Any], stage: str
) -> tuple[str, str]:
    from datetime import datetime as _dt
    from zoneinfo import ZoneInfo as _ZI

    try:
        zone = _ZI(plan.get("timezone", "Asia/Jakarta"))
    except Exception:
        zone = _ZI("Asia/Jakarta")
    when = _dt.fromtimestamp(float(session["scheduled_at"]), zone)
    kind = (
        f"casual level {plan.get('level')}"
        if plan.get("practice_type") == "casual"
        else f"professional ({plan.get('goal_text') or plan.get('goal_type') or ''})"
    )
    count = session.get("count") or plan.get("count")
    count_text = f"{count} soal" if count else "jumlah soal sesuai rekomendasi"
    lead = (
        "30 menit lagi" if stage == "before" else "sekarang waktunya"
    )
    subject = f"Pengingat latihan {plan.get('theme', '')}"
    body = (
        f"Halo,\n\n{lead.capitalize()} sesi latihan {plan.get('theme', '')} "
        f"({kind}, {count_text}) terjadwal "
        f"{when.strftime('%A %d %B %Y pukul %H:%M')} "
        f"({plan.get('timezone', 'Asia/Jakarta')}).\n\n"
        "Set soalnya sudah disiapkan di Study Plan dan boleh "
        "dikerjakan kapan saja. Kalau terlewat hari ini, sesi digeser "
        "ke besok; dua kali terlewat tanpa dikerjakan, sesi hangus.\n"
    )
    return subject, body


async def _send_due_email_reminders(user_id: str, *, now: float) -> None:
    """Email reminders, opt-in per plan (off by default), once per
    session per stage, through the user's own SMTP account."""
    state = _sp.read_state(user_id)
    plan_by_id = {p["id"]: p for p in state.get("plans") or []}
    changed = False
    for session in state.get("sessions") or []:
        plan = plan_by_id.get(session.get("plan_id"))
        if plan is None:
            continue
        for stage in _sp.reminder_stages_due(session, plan, now=now):
            attempts = session.setdefault("reminder_attempts", {})
            last_try = float(attempts.get(stage) or 0)
            if now - last_try < 3600:
                continue  # a recent failure: retry at most hourly
            try:
                from chiron.api.routers.chiron_email import (
                    _load as _load_email,
                )
                from chiron.api.routers.chiron_email import (
                    _send_blocking,
                )

                cfg = _load_email(user_id)
                if not cfg or not cfg.get("smtp_host") or not cfg.get("email"):
                    return  # no mail account: nothing to send through
                subject, body = _reminder_email(session, plan, stage)
                await asyncio.to_thread(
                    _send_blocking, cfg, cfg["email"], subject, body
                )
            except Exception:
                logger.exception(
                    "study plan email reminder failed for %s", user_id
                )
                attempts[stage] = now
                changed = True
                continue
            sent = session.setdefault("reminders_sent", [])
            if stage not in sent:
                sent.append(stage)
            if stage == "at" and "before" not in sent:
                sent.append("before")  # the moment passed; do not nag late
            changed = True
    if changed:
        _sp.write_state(user_id, state)


async def _study_plan_sweep_once() -> dict[str, Any]:
    """Reconcile every user with a study plan: materialise, prepare
    sets entering the window, sync calendar events, send due email
    reminders. The per-user calendar context is set explicitly, the
    same way the auth dependency sets it for API calls."""
    from chiron.multi_user.context import (
        reset_current_user,
        set_current_user,
    )
    from chiron.multi_user.identity import list_user_info
    from chiron.multi_user.models import CurrentUser
    from chiron.multi_user.paths import scope_for_user

    records: dict[str, dict[str, Any]] = {}
    try:
        for rec in list_user_info():
            if rec.get("id") and not rec.get("disabled"):
                records[str(rec["id"])] = rec
    except Exception:
        pass
    candidates = set(records)
    try:
        if USERS_ROOT.exists():
            for child in USERS_ROOT.iterdir():
                if (child / "chiron" / "study-plan.json").exists():
                    candidates.add(child.name)
    except Exception:
        pass

    swept = 0
    for user_id in sorted(candidates):
        if not _sp.has_state_file(user_id):
            continue
        rec = records.get(user_id) or {}
        role = str(rec.get("role") or ("admin" if user_id == "local-admin" else "user"))
        token = set_current_user(
            CurrentUser(
                id=user_id,
                username=str(rec.get("username") or user_id),
                role=role,  # type: ignore[arg-type]
                scope=scope_for_user(user_id, is_admin=role == "admin"),
            )
        )
        try:
            state = _sp.read_state(user_id)
            timezone_name = (
                state["plans"][0].get("timezone", "Asia/Jakarta")
                if state.get("plans") else "Asia/Jakarta"
            )
            await _study_state_payload(user_id, timezone_name)
            await _send_due_email_reminders(user_id, now=time.time())
            swept += 1
        except Exception:
            logger.exception("study plan sweep failed for %s", user_id)
        finally:
            reset_current_user(token)
    return {"users": swept}


async def periodic_study_plan_task() -> None:
    """Background loop: study plan reconcile + reminders every 5 min."""
    logger.info("study plan: periodic sweep task started (every 300s)")
    await asyncio.sleep(60)  # let the server settle after startup
    while True:
        try:
            summary = await _study_plan_sweep_once()
            logger.debug("study plan: sweep finished: %s", summary)
        except Exception:
            logger.debug("study plan: sweep failed", exc_info=True)
        await asyncio.sleep(300)


@router.get("/{task_id}")
async def get_task(task_id: str, user: TokenPayload = Depends(require_auth)):
    tasks = _read_tasks(_uid(user))
    task = next((x for x in tasks if x["id"] == task_id), None)
    if task is None:
        raise HTTPException(404, "Task not found")
    store = get_sqlite_session_store()
    stats = await asyncio.to_thread(
        _stats_sync, store.db_path, list(task.get("entry_ids") or [])
    )
    return _public(task, stats)


@router.delete("/{task_id}")
async def delete_task(task_id: str, user: TokenPayload = Depends(require_auth)):
    job = _jobs.pop((_uid(user), task_id), None)
    if job is not None:
        job.cancel()
    tasks = _read_tasks(_uid(user))
    kept = [x for x in tasks if x["id"] != task_id]
    if len(kept) == len(tasks):
        raise HTTPException(404, "Task not found")
    _write_tasks(_uid(user), kept)
    return {"deleted": True}


@router.get("/{task_id}/questions")
async def task_questions(task_id: str, user: TokenPayload = Depends(require_auth)):
    tasks = _read_tasks(_uid(user))
    task = next((x for x in tasks if x["id"] == task_id), None)
    if task is None:
        raise HTTPException(404, "Task not found")
    return {"questions": await _sanitized_for(_uid(user), list(task.get("entry_ids") or []))}
