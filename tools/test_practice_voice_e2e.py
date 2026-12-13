"""Chiron Tasks & Practice voice/streak/import/export E2E (13 Dec 2026).

Runs against a throwaway CHIRON_HOME with sample data only.
LLM and STT are mocked; the ONE real network use is listening
discovery + download from the licensed catalogs (LibriSpeech
CC BY 4.0 / Mozilla Common Voice CC0) so the example source and
license in the report are real.

Run: .venv/bin/python tools/test_practice_voice_e2e.py
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import time

HOME = tempfile.mkdtemp(prefix="chiron-voice-test-")
os.environ["CHIRON_HOME"] = HOME
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "backend"))

RESULTS: list[tuple[str, bool, str]] = []


def check(name: str, cond: bool, extra: str = "") -> None:
    RESULTS.append((name, bool(cond), extra))
    print(("PASS " if cond else "FAIL ") + name + (f" — {extra}" if extra else ""))


def main() -> int:
    from fastapi.testclient import TestClient

    from chiron.api.main import app
    from chiron.services import chiron_voice_practice as voice

    client = TestClient(app)
    r = client.post("/api/auth/register", json={
        "username": "uji", "password": "uji-password-123",
    })
    if r.status_code not in (200, 201):
        # Auth disabled in a fresh home: local single-user login.
        r = client.post("/api/auth/login", json={
            "username": "uji", "password": "uji-password-123",
        })
    check("sample user session", r.status_code in (200, 201), f"{r.status_code}")
    me = client.get("/api/auth/me").json()
    user_id = me.get("user_id") or me.get("id") or me.get("username") or "local"
    print("sample user_id:", user_id)

    T = "/api/chiron/tasks"

    # ── ask_user protocol: unclear practice kind is rejected with
    #    instructions to ask via the ask_user card ──
    from chiron.services.chiron_practice import save_practice_task
    from chiron.services.chiron_study_plan import save_study_plan_for_agent

    async def unclear():
        try:
            await save_practice_task(
                user_id=user_id, title="Soal", topic="IELTS", questions=[{
                    "question": "Q?", "options": ["a", "b"],
                    "correct_answer": "A",
                }],
            )
            return ""
        except ValueError as exc:
            return str(exc)

    err = asyncio.run(unclear())
    check("save set without kind -> ask_user instruction",
          "ask_user" in err, err[:140])

    try:
        save_study_plan_for_agent(user_id, {"theme": "IELTS"})
        err = ""
    except ValueError as exc:
        err = str(exc)
    check("study plan with unclear info -> ask_user instruction",
          "ask_user" in err, err[:140])

    plan = save_study_plan_for_agent(user_id, {
        "theme": "IELTS listening dan speaking",
        "goal_text": "IELTS band 7",
        "practice_type": "professional",
        "weekdays": [0, 2, 4],
        "time": "19:00",
        "minutes_per_session": 30,
        "skills": ["listening", "speaking"],
        "timezone": "Asia/Jakarta",
        "count": 10, "count_source": "user",
        "reminders": {"email": False},
    })["plan"]
    check("complete study plan with skills saved",
          plan.get("skills") == ["listening", "speaking"], str(plan.get("skills")))

    # ── real listening discovery (one real call) ──
    candidates = asyncio.run(voice.discover_listening(
        topic="IELTS listening English", goal_text="IELTS band 7",
        language="en", count=2,
    ))
    check("real licensed listening discovery returns candidates",
          len(candidates) > 0,
          (candidates[0]["source"]["name"] + " / "
           + candidates[0]["source"]["license"] + " / "
           + candidates[0]["transcript"][:80]) if candidates else "none")
    example = candidates[0] if candidates else None

    # honest not-found: impossible specific topic
    none_found = asyncio.run(voice.discover_listening(
        topic="xqzjwkvb plovercraft zzzqq", goal_text="",
        language="en", count=1,
    ))
    check("impossible topic -> no candidates (no TTS substitute)",
          none_found == [], str(len(none_found)))

    if example:
        data, ext = asyncio.run(voice.download_audio(example["audio_url"]))
        check("real audio download passes guard",
              len(data) > 1000, f"{len(data)} bytes .{ext}")
        stored = voice.store_audio(user_id, data, ext)
        check("audio stored per user", bool(stored), stored)
        audio_url = example["audio_url"]
        transcript = example["transcript"]
        src = example["source"]
    else:
        audio_url = ""
        transcript = "The train leaves at nine in the morning."
        src = {"name": "LibriSpeech", "license": "CC BY 4.0",
               "url": "https://www.openslr.org/12"}

    # ── import: markdown with listening+speaking+MC, preview/dedupe ──
    md = f"""## What does the recording say?
type: listening
audio_url: {audio_url}
audio: {transcript}
source: {src['name']}
license: {src['license']}
source_url: {src['url']}
A. The first option
B. The second option
answer: A
explanation: From the transcript.
---
## Describe your hometown.
type: speaking
rubric: Content, fluency, vocabulary and grammar; about one minute.
---
## Capital of France?
A. Paris
B. Rome
answer: A
---
## Capital of France?
A. Paris
B. Rome
answer: A
"""
    payload = {
        "content": md, "filename": "uji.md", "format": "auto",
        "title": "Set impor uji", "practice_type": "casual",
        "level": "intermediate", "language": "en",
    }
    r = client.post(f"{T}/import/preview", json=payload)
    body = r.json()
    check("import preview validates + dedupes in-file",
          r.status_code == 200 and body.get("valid") == 4
          and body.get("duplicates") == 1,
          f"{r.status_code} {body.get('valid')} valid {body.get('duplicates')} dup")
    listening_row = next(
        (q for q in body.get("questions", []) if q["question_type"] == "listening"),
        {},
    )
    check("import preview shows source+license",
          listening_row.get("source", {}).get("license") == src["license"],
          str(listening_row.get("source")))

    # listening without license is rejected at preview
    bad = dict(payload, content=md.replace(f"license: {src['license']}\n", ""))
    r = client.post(f"{T}/import/preview", json=bad)
    check("listening without license rejected",
          r.json().get("errors"), str(r.json().get("errors"))[:160])

    r = client.post(f"{T}/import/commit", json=payload)
    body = r.json()
    check("import commit creates ready set",
          r.status_code in (200, 201) and body.get("imported") == 3,
          f"{r.status_code} {body}")
    task_id = body.get("id", "")

    r = client.get(f"{T}/{task_id}/questions")
    questions = r.json().get("questions", [])
    listening_q = next((q for q in questions if q["question_type"] == "listening"), None)
    speaking_q = next((q for q in questions if q["question_type"] == "speaking"), None)
    check("sanitized questions carry voice payload without transcript",
          bool(listening_q and speaking_q)
          and listening_q["voice"]["has_audio"]
          and transcript[:40] not in json.dumps(questions),
          str(listening_q and listening_q.get("voice")))

    # ── listening playback + replay limits ──
    if listening_q:
        eid = listening_q["entry_id"]
        r = client.post(f"{T}/questions/{eid}/audio", json={
            "session_id": "s1", "practice_type": "professional",
            "goal_text": "IELTS band 7", "standard_basis": "IELTS",
        })
        check("professional IELTS audio serves once",
              r.status_code == 200 and len(r.content) > 1000,
              f"{r.status_code} {len(r.content)} bytes")
        r = client.post(f"{T}/questions/{eid}/audio", json={
            "session_id": "s1", "practice_type": "professional",
            "goal_text": "IELTS band 7", "standard_basis": "IELTS",
        })
        check("professional IELTS second play blocked",
              r.status_code == 429, f"{r.status_code}")
        r = client.get(f"{T}/questions/{eid}/solution")
        check("transcript hidden before review",
              not r.json().get("transcript"), str(r.json())[:120])
        r = client.post(f"{T}/questions/{eid}/reading-fallback", json={})
        check("explicit reading fallback labelled",
              r.json().get("mode") == "reading_fallback"
              and bool(r.json().get("transcript")), str(r.json())[:120])

    # ── speaking: STT not configured -> honest 409, typed graded ──
    r = client.get(f"{T}/voice-status")
    status = r.json()
    check("voice status: listening real audio, STT honest",
          status.get("listening", {}).get("mode") == "real_audio"
          and status.get("stt", {}).get("configured") is False,
          json.dumps(status)[:200])
    if speaking_q:
        eid = speaking_q["entry_id"]
        r = client.post(
            f"{T}/questions/{eid}/speaking",
            files={"file": ("a.webm", b"\x1aE\xdf\xa3fake", "audio/webm")},
            data={"duration_seconds": "20", "language": "en"},
        )
        check("speaking audio without STT -> honest 409",
              r.status_code == 409, f"{r.status_code} {r.text[:160]}")
        r = client.post(
            f"{T}/questions/{eid}/speaking",
            data={
                "transcript": "My hometown is a small city near the river. "
                              "People there are friendly and the food is "
                              "famous, especially the grilled fish.",
                "duration_seconds": "25", "language": "en",
            },
        )
        body = r.json()
        check("typed speaking graded with rubric breakdown",
              r.status_code == 200 and body.get("grade", {}).get("score", 0) > 0
              and body.get("mode") == "typed",
              f"{r.status_code} {json.dumps(body)[:200]}")

        # mock STT provider path
        import chiron.services.voice as voice_service
        original = voice_service.transcribe_audio

        async def fake_stt(audio, filename="a.webm", language=None, **kwargs):
            return "I live in a small city and I like it very much."

        voice_service.transcribe_audio = fake_stt
        voice.voice_status = lambda: {  # type: ignore[assignment]
            "listening": {"mode": "real_audio", "note": ""},
            "stt": {"configured": True, "provider": "mock", "model": "mock"},
            "settings_hint": "",
        }
        try:
            r = client.post(
                f"{T}/questions/{eid}/speaking",
                files={"file": ("a.webm", b"\x1aE\xdf\xa3fakeaudio", "audio/webm")},
                data={"duration_seconds": "18", "language": "en"},
            )
            body = r.json()
            check("mock STT speaking transcribed + graded",
                  r.status_code == 200 and body.get("mode") == "voice"
                  and "small city" in body.get("transcript", ""),
                  f"{r.status_code} {json.dumps(body)[:200]}")
        finally:
            voice_service.transcribe_audio = original

    # Record reviews like the runner does (feeds streak/report).
    for q in questions:
        r = client.post(
            f"/api/question-notebook/practice/questions/{q['entry_id']}/review",
            json={"answer": "A", "self_report": q["question_type"] == "speaking",
                  "request_id": f"uji-request-{q['entry_id']}-0001",
                  "version": q.get("version", 0), "rating": "good"},
        )
        check(f"review recorded {q['question_type']}",
              r.status_code == 200, f"{r.status_code} {r.text[:120]}")
    if listening_q:
        r = client.get(f"{T}/questions/{listening_q['entry_id']}/solution")
        check("transcript + source released after review",
              bool(r.json().get("transcript"))
              and r.json().get("source", {}).get("license") == src["license"],
              str(r.json())[:200])

    # ── professional session timeout result ──
    r = client.post(f"{T}/{task_id}/session-result", json={
        "timed_out": True, "total_seconds": 60,
        "results": [
            {"entry_id": 1, "correct": True, "seconds": 30, "answered": True},
            {"entry_id": 2, "correct": None, "seconds": 0, "answered": False},
        ],
    })
    check("professional timed-out session recorded",
          r.status_code == 200 and r.json().get("insights", {}).get("unanswered") == 1, f"{r.status_code} {r.text[:160]}")

    # ── streak: plan weekdays Mon/Wed/Fri, rest day does not break ──
    from datetime import datetime
    from zoneinfo import ZoneInfo
    tz = ZoneInfo("Asia/Jakarta")
    # Mon 7 + Wed 9 Dec 2026 active; Fri 11 scheduled, not yet done.
    stamps = [
        datetime(2026, 12, 7, 19, 0, tzinfo=tz).timestamp(),
        datetime(2026, 12, 9, 19, 0, tzinfo=tz).timestamp(),
    ]
    streak = voice.compute_streak(
        stamps, timezone_name="Asia/Jakarta", scheduled_weekdays=[0, 2, 4],
        now=datetime(2026, 12, 11, 10, 0, tzinfo=tz).timestamp(),
    )
    check("streak counts scheduled active days",
          streak["current"] >= 2 and streak["plan_aware"],
          json.dumps(streak))
    r = client.get(f"{T}/streak", params={"timezone": "Asia/Jakarta"})
    check("streak endpoint answers", r.status_code == 200, f"{r.status_code}")

    # ── report + deep analysis (mock LLM) + cache ──
    r = client.get(f"{T}/report", params={"timezone": "Asia/Jakarta"})
    report = r.json()
    check("report carries streak + speaking",
          "streak" in report and report.get("speaking", {}).get("attempts", 0) >= 1,
          json.dumps({k: report.get(k) for k in ("streak", "speaking")})[:220])

    import chiron.services.llm as llm_service
    original_complete = llm_service.complete
    calls = {"n": 0}

    async def fake_complete(prompt, **kwargs):
        calls["n"] += 1
        return json.dumps({
            "headline": "Kemajuan stabil",
            "summary": "Latihan konsisten minggu ini.",
            "strengths": ["Konsisten"],
            "focus": ["Listening"],
            "next_steps": ["Satu set listening"],
        })

    llm_service.complete = fake_complete
    try:
        r = client.post(f"{T}/report/analysis", json={
            "timezone": "Asia/Jakarta",
        "count": 10, "count_source": "user",
        "reminders": {"email": False}, "language": "id",
        })
        first = r.json()
        r = client.post(f"{T}/report/analysis", json={
            "timezone": "Asia/Jakarta",
        "count": 10, "count_source": "user",
        "reminders": {"email": False}, "language": "id",
        })
        second = r.json()
        check("report deep analysis runs + caches",
              first.get("status") in ("ready", "ok") and calls["n"] == 1,
              f"{json.dumps(first)[:160]} calls={calls['n']}")
    finally:
        llm_service.complete = original_complete

    # ── CSV + JSON import formats ──
    csv_payload = dict(payload, filename="uji.csv", content=(
        "question,options,correct_answer\n"
        '"2+2?","3|4|5",B\n'
    ))
    r = client.post(f"{T}/import/preview", json=csv_payload)
    check("CSV import preview", r.json().get("valid") == 1, str(r.json())[:160])
    json_payload = dict(payload, filename="uji.json", content=json.dumps([
        {"question": "Sky color?", "options": ["Blue", "Green"],
         "correct_answer": "A"},
    ]))
    r = client.post(f"{T}/import/preview", json=json_payload)
    check("JSON import preview", r.json().get("valid") == 1, str(r.json())[:160])

    # ── export md/csv, only this user's data ──
    for fmt in ("md", "csv"):
        r = client.get(f"{T}/export", params={
            "format": fmt, "timezone": "Asia/Jakarta",
        "count": 10, "count_source": "user",
        "reminders": {"email": False}, "language": "id",
        })
        check(f"export {fmt} downloads with streak/speaking",
              r.status_code == 200 and len(r.content) > 100
              and b"streak" in r.content.lower(),
              f"{r.status_code} {len(r.content)} bytes")

    # ── set generation: listening written from real transcript ──
    from chiron.api.routers.chiron_tasks import _generate_voice_questions
    import chiron.services.llm as llm_service2
    original2 = llm_service2.complete

    async def fake_gen(prompt, **kwargs):
        if "transcript" in prompt.lower() and "index" in prompt:
            return json.dumps([{
                "index": 0, "question": "What was engaged?",
                "options": ["A band", "A train", "A ship", "A school"],
                "correct_answer": "A", "explanation": "From the recording.",
            }])
        return json.dumps([{
            "question": "Describe your hometown.",
            "rubric": "Content, fluency, vocabulary and grammar; 1 minute.",
            "explanation": "Cover place, people, food.",
        }])

    llm_service2.complete = fake_gen
    try:
        task = {"topic": "IELTS listening English", "language": "en",
                "difficulty": "medium", "practice_type": "professional",
                "goal_text": "IELTS band 7", "standard_basis": "IELTS",
                "time_limit_minutes": 30}
        questions_gen, note = asyncio.run(_generate_voice_questions(
            user_id, task, {"listening": 1, "speaking": 1}))
        kinds = sorted(q["question_type"] for q in questions_gen)
        listening_gen = next(
            (q for q in questions_gen if q["question_type"] == "listening"), {})
        check("generation builds listening from real licensed audio",
              kinds == ["listening", "speaking"]
              and bool(listening_gen.get("audio_file"))
              and listening_gen.get("source", {}).get("license") == "CC BY 4.0",
              f"{kinds} {listening_gen.get('source')}")
        task2 = dict(task, topic="xqzjwkvb plovercraft zzzqq",
                     practice_type="casual", level="intermediate",
                     goal_text="", standard_basis="")
        questions_gen, note = asyncio.run(_generate_voice_questions(
            user_id, task2, {"listening": 1}))
        check("generation listening not-found is honest, no TTS",
              questions_gen == [] and "tidak dibuat" in note and "TTS" in note,
              note[:200])
    finally:
        llm_service2.complete = original2

    failed = [n for n, ok, _ in RESULTS if not ok]
    print(f"\n{len(RESULTS) - len(failed)}/{len(RESULTS)} passed; home={HOME}")
    if example:
        print("EXAMPLE AUDIO:", json.dumps(example["source"], ensure_ascii=False))
        print("EXAMPLE TRANSCRIPT:", example["transcript"][:200])
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
