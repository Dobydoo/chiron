"""Save chat-authored practice questions into Task & Practice.

Called by the ``save_practice_task`` chat tool when the learner agrees
to turn a suggestion into a real practice set. It reuses the task
store (``chiron_tasks``) and the question-notebook entry shape, so the
new task behaves exactly like one created inside the app: it appears
in Task & Practice with status ``ready`` and its questions open in
Practice. No generation turn runs here — the model already drafted
the questions; this only persists them.
"""

from __future__ import annotations

import time
import uuid
from typing import Any

from chiron.api.routers.chiron_tasks import (
    MAX_TASKS,
    _read_tasks,
    _write_tasks,
)
from chiron.services.session import get_sqlite_session_store

MAX_QUESTIONS = 40
_DIFFICULTIES = {"easy", "medium", "hard"}
_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"


def _normalize_options(raw: Any) -> dict[str, str] | None:
    """Model options -> the {"A": "..."} dict the app renders.

    Accepts a list of strings, a list of {"key", "text"} / {"label",
    "text"} objects, or a dict (keys kept, upper-cased when they are
    single letters). Anything with fewer than two usable options is
    not multiple choice and returns None.
    """
    options: dict[str, str] = {}
    if isinstance(raw, dict):
        for key, value in raw.items():
            text = str(value or "").strip()
            if not text:
                continue
            k = str(key or "").strip().upper()
            options[k or _LETTERS[len(options)]] = text
    elif isinstance(raw, list):
        for item in raw:
            if isinstance(item, str):
                text = item.strip()
                if text:
                    options[_LETTERS[len(options)]] = text
            elif isinstance(item, dict):
                text = str(
                    item.get("text") or item.get("label") or item.get("value") or ""
                ).strip()
                if not text:
                    continue
                k = str(item.get("key") or item.get("id") or "").strip().upper()
                options[k or _LETTERS[len(options)]] = text
    if len(options) < 2:
        return None
    return options


def _normalize_answer(raw: Any, options: dict[str, str] | None) -> str:
    """Correct answer -> an option key when the question is multiple
    choice (the model may pass the answer text instead of its key),
    otherwise the raw text."""
    text = str(raw or "").strip()
    if not options or not text:
        return text
    upper = text.upper()
    if upper in options:
        return upper
    for key, value in options.items():
        if value.strip().lower() == text.lower():
            return key
    return text


def _clean_question(raw: Any, index: int) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError(f"soal ke-{index + 1} bukan objek soal")
    question = str(raw.get("question") or "").strip()
    if not question:
        raise ValueError(f"soal ke-{index + 1} tidak punya teks soal")
    options = _normalize_options(raw.get("options"))
    qtype = str(raw.get("question_type") or "").strip().lower()
    audio_text = str(
        raw.get("audio_text") or raw.get("transcript") or raw.get("audio") or ""
    ).strip()[:4000]
    rubric = str(raw.get("rubric") or "").strip()[:2000]
    audio_url = str(raw.get("audio_url") or "").strip()
    source = {
        "name": str(raw.get("source_name") or "").strip()[:200],
        "title": str(raw.get("source_title") or "").strip()[:300],
        "url": str(raw.get("source_url") or "").strip()[:500],
        "license": str(raw.get("license") or "").strip()[:100],
        "license_url": str(raw.get("license_url") or "").strip()[:500],
        "attribution": str(raw.get("attribution") or "").strip()[:500],
    }
    if qtype == "listening":
        # Real recorded audio only, never TTS: the agent researches a
        # clearly licensed source (public domain / Creative Commons)
        # with a verifiable transcript and passes it here. Without
        # one, listening is not made; offer another question type.
        if not audio_text or not audio_url or not source["license"] \
                or not (source["name"] or source["url"]):
            raise ValueError(
                f"soal listening ke-{index + 1} butuh audio asli: "
                "audio_url, transkrip (audio_text), sumber, dan lisensi "
                "yang jelas (public domain/Creative Commons). Riset "
                "sumbernya dulu; bila tidak ada yang cocok, jujur ke "
                "user dan tawarkan tipe soal lain, jangan pakai TTS "
                "atau audio berlisensi tidak jelas"
            )
    elif qtype == "speaking":
        options = None
        if not rubric:
            rubric = (
                "Nilai isi jawaban, kelancaran dari transkrip, serta "
                "kosakata dan gramatika."
            )
    elif options:
        qtype = "multiple_choice"
    elif qtype not in {"short_answer", "essay"}:
        qtype = "short_answer"
    difficulty = str(raw.get("difficulty") or "").strip().lower()
    if difficulty not in _DIFFICULTIES:
        difficulty = ""
    return {
        "question": question,
        "question_type": qtype,
        "options": options,
        "correct_answer": _normalize_answer(raw.get("correct_answer"), options),
        "explanation": str(raw.get("explanation") or "").strip(),
        "difficulty": difficulty,
        "audio_text": audio_text if qtype == "listening" else "",
        "rubric": rubric if qtype == "speaking" else "",
        "audio_url": audio_url if qtype == "listening" else "",
        "source": source if qtype == "listening" else {},
    }


CASUAL_LEVELS = {"first-timer", "newbie", "intermediate", "advanced", "proficient"}
LEVEL_DIFFICULTY = {
    "first-timer": "easy", "newbie": "easy", "intermediate": "medium",
    "advanced": "hard", "proficient": "hard",
}
GOAL_TYPES = {"certification", "exam", "olympiad", "other"}


async def save_practice_task(
    user_id: str,
    *,
    title: str,
    topic: str,
    questions: list[dict[str, Any]],
    difficulty: str = "medium",
    language: str = "en",
    practice_type: str = "",
    level: str = "",
    count_source: str = "user",
    recommendation_reason: str = "",
    goal_type: str = "",
    goal_text: str = "",
    time_limit_minutes: int | None = None,
    standard_basis: str = "",
    skills: list[str] | None = None,
) -> dict[str, Any]:
    """Persist drafted questions as a ready Task & Practice task.

    Returns {"task_id", "title", "count", "entry_ids"}. Raises
    ValueError on bad input (empty title/topic, no usable questions,
    or a task-list that is already full).
    """
    title = (title or "").strip()
    topic = (topic or "").strip()
    if not topic:
        raise ValueError("topik soal tidak boleh kosong")
    if not title:
        title = topic[:80]
    if not isinstance(questions, list) or not questions:
        raise ValueError("tidak ada soal untuk disimpan")
    if len(questions) > MAX_QUESTIONS:
        raise ValueError(f"maksimal {MAX_QUESTIONS} soal per tugas")
    # The two practice kinds are mandatory and explicit: the agent
    # must clarify with an ask_user card before drafting when the
    # kind (and its required fields) are not already clear.
    practice_type = (practice_type or "").strip().lower()
    if practice_type not in {"casual", "professional"}:
        raise ValueError(
            "jenis practice belum jelas: tanya user dulu lewat kartu "
            "ask_user, casual atau professional"
        )
    level = (level or "").strip().lower()
    goal_type = (goal_type or "").strip().lower()
    if practice_type == "casual":
        if level not in CASUAL_LEVELS:
            raise ValueError(
                "casual practice butuh level: first-timer, newbie, "
                "intermediate, advanced, atau proficient; tanya user "
                "lewat kartu ask_user bila belum jelas"
            )
        difficulty = LEVEL_DIFFICULTY[level]
        goal_type, goal_text, standard_basis = "", "", ""
        time_limit_minutes = None
    else:
        if goal_type not in GOAL_TYPES and not (goal_text or "").strip():
            raise ValueError(
                "professional practice butuh tujuan (sertifikasi, ujian, "
                "olimpiade, atau lainnya); tanya user lewat kartu ask_user"
            )
        if not time_limit_minutes or int(time_limit_minutes) < 1:
            raise ValueError(
                "professional practice butuh limit waktu dari riset "
                "standar internasional tujuannya"
            )
        if not (standard_basis or "").strip():
            raise ValueError(
                "professional practice butuh dasar standar internasional "
                "yang dipakai menentukan jumlah soal dan limit waktu"
            )
        level = ""
    difficulty = (difficulty or "medium").strip().lower()
    if difficulty not in _DIFFICULTIES:
        difficulty = "medium"
    language = "en" if (language or "en").startswith("en") else "id"

    cleaned = [_clean_question(q, i) for i, q in enumerate(questions)]
    # Download the real recordings now (safety-checked, size-capped)
    # so the session never depends on the origin staying up. A failed
    # download fails the save honestly instead of storing a silent
    # listening question.
    from chiron.services.chiron_voice_practice import (
        download_audio,
        store_audio,
    )

    for q in cleaned:
        if q["question_type"] == "listening":
            try:
                data, ext = await download_audio(q["audio_url"])
            except ValueError as exc:
                raise ValueError(
                    f"audio listening tidak bisa diunduh: {exc}"
                ) from exc
            q["audio_file"] = store_audio(user_id, data, ext)
    skill_set = sorted(
        {str(x).strip().lower() for x in (skills or [])}
        & {"listening", "speaking"}
    )
    for q in cleaned:
        if q["question_type"] in {"listening", "speaking"} \
                and q["question_type"] not in skill_set:
            skill_set.append(q["question_type"])
    skill_set.sort()

    tasks = _read_tasks(user_id)
    if len(tasks) >= MAX_TASKS:
        raise ValueError("daftar tugas sudah penuh")
    task_id = uuid.uuid4().hex[:16]
    now = time.time()
    task = {
        "id": task_id,
        "title": title,
        "topic": topic,
        "document_id": None,
        "document_title": "",
        "count": len(cleaned),
        "difficulty": difficulty,
        "practice_type": practice_type,
        "level": level or None,
        "count_source": count_source if count_source in {"user", "agent"} else "user",
        "recommendation_reason": (recommendation_reason or "").strip()[:500],
        "goal_type": goal_type or None,
        "goal_text": (goal_text or "").strip()[:500],
        "time_limit_minutes": int(time_limit_minutes) if time_limit_minutes else None,
        "standard_basis": (standard_basis or "").strip()[:1000],
        "skills": skill_set,
        "last_session": None,
        "due_date": None,
        "language": language,
        "status": "ready",
        "error": "",
        "entry_ids": [],
        "created_at": now,
        "updated_at": now,
    }
    tasks.append(task)
    _write_tasks(user_id, tasks)

    store = get_sqlite_session_store()
    entry_ids: list[int] = []
    try:
        for i, q in enumerate(cleaned):
            qid = f"task-{task_id}-{i + 1}"
            item = {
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
                "difficulty": q["difficulty"] or difficulty,
                "user_answer": "",
                "source": "chat",
                "is_correct": False,
                "attempt_count": 0,
            }
            await store.upsert_notebook_entries(None, [item])
            entry = await store.find_notebook_entry_by_origin(
                "document_analysis", task_id, qid, turn_id=""
            )
            if entry and entry.get("id") is not None:
                entry_ids.append(int(entry["id"]))
    except Exception:
        # A half-written task is worse than none: roll the task
        # record back so the user never sees a broken entry.
        remaining = [t for t in _read_tasks(user_id) if t.get("id") != task_id]
        _write_tasks(user_id, remaining)
        raise
    if not entry_ids:
        remaining = [t for t in _read_tasks(user_id) if t.get("id") != task_id]
        _write_tasks(user_id, remaining)
        raise ValueError("soal tidak bisa disimpan ke notebook")
    task["entry_ids"] = entry_ids
    _write_tasks(user_id, tasks)
    # Voice metadata (listening script / speaking rubric) lives in
    # the per-user sidecar; the script must never ride the sanitized
    # question payload.
    from chiron.services.chiron_voice_practice import set_question_voice

    for q, eid in zip(cleaned, entry_ids):
        if q["question_type"] in {"listening", "speaking"}:
            set_question_voice(
                user_id, eid, kind=q["question_type"],
                audio_text=q.get("audio_text", ""),
                rubric=q.get("rubric", ""), language=language,
                source=q.get("source") or {},
                audio_file=q.get("audio_file", ""),
            )
    return {
        "task_id": task_id,
        "title": title,
        "count": len(entry_ids),
        "entry_ids": entry_ids,
    }
