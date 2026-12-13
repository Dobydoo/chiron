"""Listening/speaking practice, streaks, import and export helpers.

Voice questions live in the same question bank as every other practice
question (``question_type`` = ``listening`` / ``speaking``). What does
not fit the notebook schema — the listening script (transcript), the
speaking rubric, play counts, speaking attempts and the stored
real recordings — live in a per-user sidecar next to ``tasks.json``:

    data/users/<user_id>/chiron/practice-voice.json
    data/users/<user_id>/chiron/voice-audio/<hash>.<ext>
    data/users/<user_id>/chiron/voice-recordings/<attempt>.<ext>

Honesty rules enforced here (user decision 13 Dec 2026):

- Listening uses REAL recorded audio from clearly licensed sources
  (public domain / Creative Commons) with a verifiable transcript —
  never TTS, not even as a silent fallback. Questions are written
  from the transcript, and source + license ride along to the
  question and the review. Audio is downloaded once and stored in
  the learner's folder so sessions do not depend on the origin.
- When no suitable licensed audio is found for a theme/level/goal,
  listening is simply not made and the learner is told plainly and
  offered other question types; unclear-license audio is never used.
- Speaking transcription (STT) is only used when the admin catalog
  has an active model (``services.stt``); otherwise the learner types
  the answer instead.
- A listening transcript is never returned by the sanitized question
  payload; it is released with the solution after answering.
- Speaking recordings stay in the learner's own folder and are sent
  only to the configured STT provider. Old recordings are pruned.
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import re
import time
import uuid
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

VOICE_KINDS = {"listening", "speaking"}
MAX_AUDIO_TEXT = 4000
MAX_RUBRIC = 2000
MAX_AUDIO_FILES = 100
MAX_AUDIO_BYTES = 15 * 1024 * 1024
MAX_RECORDINGS = 20
MAX_RECORDING_BYTES = 25 * 1024 * 1024


# ── Sidecar store ────────────────────────────────────────────────────


def _user_dir(user_id: str) -> Path:
    # Same layout as chiron_tasks._user_dir, duplicated to avoid a
    # circular import (the router imports this service).
    from chiron.multi_user.paths import USERS_ROOT

    safe = "".join(c for c in user_id if c.isalnum() or c in ("-", "_")) or "local"
    d = USERS_ROOT / safe / "chiron"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _sidecar_path(user_id: str) -> Path:
    return _user_dir(user_id) / "practice-voice.json"


def read_sidecar(user_id: str) -> dict[str, Any]:
    try:
        path = _sidecar_path(user_id)
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                data.setdefault("questions", {})
                data.setdefault("attempts", [])
                data.setdefault("plays", {})
                return data
    except Exception:
        pass
    return {"questions": {}, "attempts": [], "plays": {}}


def write_sidecar(user_id: str, data: dict[str, Any]) -> None:
    _sidecar_path(user_id).write_text(
        json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8"
    )


def set_question_voice(
    user_id: str,
    entry_id: int,
    *,
    kind: str,
    audio_text: str = "",
    rubric: str = "",
    language: str = "",
    source: dict[str, Any] | None = None,
    audio_file: str = "",
) -> None:
    if kind not in VOICE_KINDS:
        return
    data = read_sidecar(user_id)
    data["questions"][str(int(entry_id))] = {
        "kind": kind,
        # For listening this is the verifiable transcript of the real
        # recording; it is released only in review (or explicit
        # reading fallback), never in the sanitized payload.
        "audio_text": (audio_text or "").strip()[:MAX_AUDIO_TEXT],
        "rubric": (rubric or "").strip()[:MAX_RUBRIC],
        "language": (language or "").strip()[:10],
        "source": source or {},
        "audio_file": audio_file or "",
    }
    write_sidecar(user_id, data)


def question_voice(user_id: str, entry_id: int) -> dict[str, Any] | None:
    row = read_sidecar(user_id)["questions"].get(str(int(entry_id)))
    return row if isinstance(row, dict) else None


def voice_map(user_id: str) -> dict[str, dict[str, Any]]:
    return {
        k: v for k, v in read_sidecar(user_id)["questions"].items()
        if isinstance(v, dict)
    }


# ── Provider status (never assume voice is configured) ──────────────


def voice_status() -> dict[str, Any]:
    """Real STT configuration state from the admin catalog.

    Listening needs no provider: it plays real licensed recordings
    stored on the instance. Speaking transcription needs an active
    STT model; without one the UI offers typed answers. Provider and
    model names only — never keys.
    """
    out: dict[str, Any] = {
        "listening": {
            "mode": "real_audio",
            "note": (
                "Audio asli berlisensi jelas (public domain / Creative "
                "Commons) dengan transkrip, disimpan di instans ini. "
                "Bukan TTS."
            ),
        }
    }
    try:
        from chiron.services.config.provider_runtime import (
            resolve_stt_runtime_config,
        )

        cfg = resolve_stt_runtime_config()
        out["stt"] = {
            "configured": True,
            "provider": cfg.provider_name,
            "model": cfg.model,
        }
    except Exception:
        out["stt"] = {"configured": False, "provider": "", "model": ""}
    out["settings_hint"] = (
        "Admin: Settings > Voice (model catalog services.stt), "
        "add a provider profile and set the active model."
    )
    return out


def max_plays(practice_type: str, goal_text: str = "", standard_basis: str = "") -> int:
    """Replay budget for one listening question in one session.

    Casual practice replays freely (a generous anti-abuse cap).
    Professional sets follow the exam standard: IELTS listening audio
    is played once; other timed standards get two plays.
    """
    if practice_type != "professional":
        return 20
    haystack = f"{goal_text} {standard_basis}".lower()
    if "ielts" in haystack:
        return 1
    return 2


def register_play(
    user_id: str, entry_id: int, session_id: str, limit: int
) -> tuple[int, bool]:
    """Count one play in this session; returns (plays_used, allowed)."""
    data = read_sidecar(user_id)
    key = f"{session_id}:{int(entry_id)}"
    used = int(data["plays"].get(key) or 0)
    if used >= limit:
        return used, False
    data["plays"][key] = used + 1
    # Play counters are session-scoped; keep the sidecar small.
    if len(data["plays"]) > 500:
        data["plays"] = dict(list(data["plays"].items())[-250:])
    write_sidecar(user_id, data)
    return used + 1, True


# ── Real licensed listening audio ────────────────────────────────────
#
# Discovery searches openly licensed corpora whose transcripts are
# exact, so questions are written from what the recording actually
# says:
# - LibriSpeech (CC BY 4.0): LibriVox public-domain audiobooks,
#   segmented and aligned to Project Gutenberg texts.
# - Mozilla Common Voice (CC0): crowd-recorded sentences in many
#   languages, including Indonesian and English.
# Both are read through the Hugging Face datasets-server search API.
# The chat agent may also supply its own researched source (LibriVox,
# Wikimedia Commons, ...) through save_practice_task / import, which
# must carry source + license + transcript and passes the same
# download guard. Anything without a clear license is refused.

_LICENSED_DATASETS = [
    {
        "dataset": "openslr/librispeech_asr",
        "config": "all",
        "split": "test.clean",
        "languages": {"en"},
        "text_field": "text",
        "source_name": "LibriSpeech (LibriVox recordings)",
        "license": "CC BY 4.0",
        "license_url": "https://creativecommons.org/licenses/by/4.0/",
        "attribution": (
            "LibriSpeech corpus (Panayotov et al.), derived from "
            "LibriVox public-domain audiobooks and Project Gutenberg texts"
        ),
        "source_url": "https://www.openslr.org/12",
    },
    {
        "dataset": "fsicoli/common_voice_22_0",
        "config": None,  # per-language config: "en", "id", ...
        "split": "test",
        "languages": {"en", "id"},
        "text_field": "sentence",
        "source_name": "Mozilla Common Voice",
        "license": "CC0 1.0",
        "license_url": "https://creativecommons.org/publicdomain/zero/1.0/",
        "attribution": "Mozilla Common Voice contributors",
        "source_url": "https://commonvoice.mozilla.org/",
    },
]

# Hosts the downloader may fetch audio from. Agent/import-supplied
# URLs outside this list still pass the generic guard below (https,
# public address, size cap, audio magic bytes), but catalog discovery
# only ever produces these.
_AUDIO_HOSTS = {
    "datasets-server.huggingface.co", "huggingface.co",
    "archive.org", "librivox.org", "upload.wikimedia.org",
    "commons.wikimedia.org",
}
_AUDIO_MAGIC = (
    (b"ID3", "mp3"), (b"\xff\xfb", "mp3"), (b"\xff\xf3", "mp3"),
    (b"\xff\xf2", "mp3"), (b"OggS", "ogg"), (b"fLaC", "flac"),
    (b"RIFF", "wav"),
)


def _audio_ext(data: bytes, content_type: str = "") -> str | None:
    for magic, ext in _AUDIO_MAGIC:
        if data.startswith(magic):
            return ext
    if len(data) > 12 and data[4:8] == b"ftyp":
        return "m4a"
    if content_type.startswith("audio/"):
        subtype = content_type.split("/", 1)[1].split(";")[0].strip()
        return {"mpeg": "mp3", "x-wav": "wav", "wave": "wav"}.get(subtype, subtype)
    return None


def _check_public_host(host: str) -> None:
    """SSRF guard: refuse hosts resolving to non-public addresses."""
    import ipaddress
    import socket

    if host in _AUDIO_HOSTS or host.endswith(".archive.org") \
            or host.endswith(".huggingface.co"):
        return
    try:
        infos = socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP)
    except OSError as exc:
        raise ValueError(f"host audio tidak bisa dijangkau: {host}") from exc
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if not ip.is_global:
            raise ValueError("URL audio menunjuk alamat non-publik; ditolak")


def _http_client(timeout: float):
    """httpx client honouring the egress proxy env, nothing else.

    trust_env also parses NO_PROXY, whose IPv6 entries crash httpx
    URL parsing on some hosts; the proxy itself is what we need.
    """
    import os

    import httpx

    proxy = (
        os.environ.get("https_proxy") or os.environ.get("HTTPS_PROXY")
        or os.environ.get("http_proxy") or os.environ.get("HTTP_PROXY")
        or None
    )
    ca = os.environ.get("SSL_CERT_FILE") or None
    return httpx.AsyncClient(
        timeout=timeout, proxy=proxy, trust_env=False,
        verify=ca if ca and os.path.exists(ca) else True,
    )


async def download_audio(url: str) -> tuple[bytes, str]:
    """Download one real audio file with the usual safety checks.

    https only, public hosts only, redirects revalidated, 15 MB cap,
    and the bytes must actually look like audio. Returns (bytes, ext).
    """
    import httpx
    from urllib.parse import urlparse

    current = (url or "").strip()
    if not current:
        raise ValueError("URL audio kosong")
    async with _http_client(60) as client:
        for _ in range(4):
            parsed = urlparse(current)
            if parsed.scheme != "https" or not parsed.hostname:
                raise ValueError("URL audio harus https")
            _check_public_host(parsed.hostname)
            async with client.stream(
                "GET", current,
                headers={"User-Agent": "Chiron listening practice (self-hosted)"},
            ) as response:
                if response.status_code in {301, 302, 303, 307, 308}:
                    location = response.headers.get("location") or ""
                    if not location:
                        raise ValueError("Unduhan audio gagal (redirect kosong)")
                    from urllib.parse import urljoin

                    current = urljoin(current, location)
                    continue
                if response.status_code != 200:
                    raise ValueError(
                        f"Unduhan audio gagal (HTTP {response.status_code})"
                    )
                declared = int(response.headers.get("content-length") or 0)
                if declared > MAX_AUDIO_BYTES:
                    raise ValueError("Audio terlalu besar (maksimal 15 MB)")
                chunks: list[bytes] = []
                total = 0
                async for chunk in response.aiter_bytes(65536):
                    total += len(chunk)
                    if total > MAX_AUDIO_BYTES:
                        raise ValueError("Audio terlalu besar (maksimal 15 MB)")
                    chunks.append(chunk)
                data = b"".join(chunks)
                ext = _audio_ext(
                    data, response.headers.get("content-type", "")
                )
                if not data or ext is None:
                    raise ValueError("Berkas dari URL itu bukan audio yang dikenal")
                return data, ext
    raise ValueError("Unduhan audio gagal (terlalu banyak redirect)")


def _audio_dir(user_id: str) -> Path:
    d = _user_dir(user_id) / "voice-audio"
    d.mkdir(parents=True, exist_ok=True)
    return d


def store_audio(user_id: str, data: bytes, ext: str) -> str:
    """Store a downloaded recording in the learner's folder.

    FLAC/WAV are transcoded to MP3 when ffmpeg is available so every
    browser can play them; otherwise the original bytes are kept.
    """
    folder = _audio_dir(user_id)
    digest = hashlib.sha256(data).hexdigest()[:32]
    if ext in {"flac", "wav", "ogg"}:
        converted = _transcode_mp3(data, ext)
        if converted:
            data, ext = converted, "mp3"
            digest = hashlib.sha256(data).hexdigest()[:32]
    name = f"{digest}.{ext}"
    path = folder / name
    if not path.exists():
        path.write_bytes(data)
    files = sorted(folder.iterdir(), key=lambda p: p.stat().st_mtime)
    for stale in files[:-MAX_AUDIO_FILES]:
        stale.unlink(missing_ok=True)
    return name


def _transcode_mp3(data: bytes, ext: str) -> bytes | None:
    import shutil
    import subprocess
    import tempfile

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return None
    try:
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / f"in.{ext}"
            dst = Path(tmp) / "out.mp3"
            src.write_bytes(data)
            subprocess.run(
                [ffmpeg, "-v", "error", "-i", str(src),
                 "-codec:a", "libmp3lame", "-b:a", "64k", str(dst)],
                check=True, timeout=120,
            )
            out = dst.read_bytes()
            return out if out else None
    except Exception:
        return None


def read_stored_audio(user_id: str, name: str) -> tuple[bytes, str] | None:
    safe = Path(name or "").name
    if not safe:
        return None
    path = _audio_dir(user_id) / safe
    if not path.exists():
        return None
    types = {
        "mp3": "audio/mpeg", "ogg": "audio/ogg", "opus": "audio/opus",
        "flac": "audio/flac", "wav": "audio/wav", "m4a": "audio/mp4",
        "aac": "audio/aac", "webm": "audio/webm",
    }
    return path.read_bytes(), types.get(path.suffix.lstrip("."), "audio/mpeg")


_STOPWORDS = {
    "the", "a", "an", "and", "or", "of", "to", "in", "for", "with",
    "listening", "speaking", "practice", "latihan", "soal", "ielts",
    "toefl", "english", "bahasa", "inggris", "level", "test", "exam",
    "ujian", "section", "part", "yang", "dan", "untuk", "dari",
}


def _topic_keywords(topic: str, goal_text: str = "") -> list[str]:
    words = re.findall(r"[a-zA-Z]{3,}", f"{topic} {goal_text}".lower())
    out: list[str] = []
    for word in words:
        if word not in _STOPWORDS and word not in out:
            out.append(word)
    return out[:6]


async def discover_listening(
    *,
    topic: str,
    goal_text: str = "",
    language: str = "en",
    count: int = 2,
) -> list[dict[str, Any]]:
    """Find real licensed recordings with exact transcripts.

    Searches the licensed corpora by topic keywords. A candidate is
    suitable when its transcript is a usable listening length and,
    for topic-specific sets, actually contains a topic keyword.
    Language-learning goals (IELTS/English/listening) accept general
    read speech and are labelled as such by their source. Returns []
    when nothing suitable exists — the caller must say so honestly
    instead of substituting TTS or unclear-license audio.
    """
    import httpx

    keywords = _topic_keywords(topic, goal_text)
    general = not keywords or bool(
        re.search(r"ielts|toefl|english|listening|menyimak", f"{topic} {goal_text}", re.I)
    )
    # Listening audio language: English for language goals, otherwise
    # the set language (Common Voice carries Indonesian).
    audio_lang = "en" if general or language.startswith("en") else "id"
    queries = keywords or ["the"]
    if general and keywords:
        queries = keywords + ["the"]
    candidates: list[dict[str, Any]] = []
    seen_texts: set[str] = set()
    async with _http_client(30) as client:
        for spec in _LICENSED_DATASETS:
            if audio_lang not in spec["languages"]:
                continue
            config = spec["config"] or audio_lang
            for query in queries:
                if len(candidates) >= count * 3:
                    break
                try:
                    response = await client.get(
                        "https://datasets-server.huggingface.co/search",
                        params={
                            "dataset": spec["dataset"], "config": config,
                            "split": spec["split"], "query": query,
                            "offset": 0, "length": 30,
                        },
                        headers={"User-Agent": "Chiron listening practice (self-hosted)"},
                    )
                    if response.status_code != 200:
                        continue
                    rows = response.json().get("rows") or []
                except Exception:
                    continue
                for item in rows:
                    row = item.get("row") or {}
                    transcript = str(row.get(spec["text_field"]) or "").strip()
                    words = transcript.split()
                    if not 8 <= len(words) <= 70:
                        continue
                    lowered = transcript.lower()
                    if keywords and not general and not any(
                        k in lowered for k in keywords
                    ):
                        continue
                    audio = row.get("audio")
                    src = ""
                    if isinstance(audio, list) and audio:
                        src = str(audio[0].get("src") or "")
                    elif isinstance(audio, dict):
                        src = str(audio.get("src") or "")
                    if not src.startswith("https://"):
                        continue
                    key = lowered[:120]
                    if key in seen_texts:
                        continue
                    seen_texts.add(key)
                    candidates.append({
                        "transcript": transcript,
                        "audio_url": src,
                        "source": {
                            "name": spec["source_name"],
                            "title": str(row.get("id") or row.get("path") or spec["source_name"]),
                            "url": spec["source_url"],
                            "license": spec["license"],
                            "license_url": spec["license_url"],
                            "attribution": spec["attribution"],
                        },
                    })
                    if len(candidates) >= count * 3:
                        break
    # Prefer topic-matching, mid-length transcripts.
    def rank(c: dict[str, Any]) -> tuple[int, int]:
        lowered = c["transcript"].lower()
        hits = sum(1 for k in keywords if k in lowered)
        return (-hits, abs(len(c["transcript"].split()) - 30))

    candidates.sort(key=rank)
    return candidates[:count]


# ── Speaking attempts + rubric grading ───────────────────────────────

_FILLERS = {"um", "uh", "erm", "eh", "hmm", "like", "you know", "anu", "ehm", "emm"}


def _fallback_grade(transcript: str, duration_seconds: float, language: str) -> dict[str, Any]:
    """Deterministic rubric read when no AI provider can grade.

    Judges only what a transcript shows: amount of speech, pace,
    fillers, sentence shape and vocabulary range. It says so plainly
    instead of pretending to be an examiner.
    """
    words = re.findall(r"[A-Za-zÀ-ÿ']+", transcript.lower())
    n = len(words)
    sentences = [s for s in re.split(r"[.!?]+", transcript) if s.strip()]
    unique_ratio = (len(set(words)) / n) if n else 0.0
    fillers = sum(1 for w in words if w in _FILLERS)
    wpm = round(n / (duration_seconds / 60)) if duration_seconds > 3 and n else None

    content = 0 if n == 0 else min(100, 30 + n)  # ~70 words reaches 100
    fluency = 50
    if wpm is not None:
        fluency = 90 if 110 <= wpm <= 170 else 70 if 80 <= wpm <= 200 else 45
    fluency = max(10, fluency - fillers * 4)
    vocab = round(min(100, unique_ratio * 160)) if n else 0
    if sentences and n:
        avg_len = n / len(sentences)
        vocab = round((vocab + (85 if 8 <= avg_len <= 22 else 55)) / 2)
    score = round(0.4 * content + 0.3 * fluency + 0.3 * vocab) if n else 0
    id_lang = language.startswith("id")
    if n == 0:
        feedback = (
            "Belum ada ucapan yang terbaca. Coba rekam lagi atau ketik jawabanmu."
            if id_lang else
            "No speech was captured. Record again or type your answer."
        )
    elif id_lang:
        feedback = (
            f"Penilaian dasar dari transkrip (provider AI tidak tersedia): "
            f"{n} kata"
            + (f", sekitar {wpm} kata per menit" if wpm else "")
            + (f", {fillers} kata pengisi" if fillers else "")
            + ". Perpanjang jawaban dengan contoh konkret dan variasikan kosakata."
        )
    else:
        feedback = (
            f"Basic transcript-based grade (AI provider unavailable): {n} words"
            + (f", about {wpm} words per minute" if wpm else "")
            + (f", {fillers} filler words" if fillers else "")
            + ". Extend the answer with concrete examples and wider vocabulary."
        )
    return {
        "score": score,
        "content": round(content),
        "fluency": round(fluency),
        "vocabulary_grammar": round(vocab),
        "feedback": feedback,
        "strengths": [],
        "improvements": [],
        "words": n,
        "words_per_minute": wpm,
        "fillers": fillers,
        "graded_by": "basic",
    }


async def grade_speaking(
    *,
    prompt: str,
    rubric: str,
    transcript: str,
    duration_seconds: float,
    language: str,
    practice_type: str = "casual",
    goal_text: str = "",
) -> dict[str, Any]:
    """Agent rubric grade for one speaking answer, honest fallback."""
    words = len(re.findall(r"\S+", transcript))
    wpm = (
        round(words / (duration_seconds / 60))
        if duration_seconds > 3 and words else None
    )
    try:
        import asyncio

        from chiron.services.llm import complete as llm_complete

        lang_name = "Bahasa Indonesia" if language.startswith("id") else "English"
        system = (
            "You are a speaking examiner inside a self-hosted study app. "
            "Grade ONLY from the transcript and timing given; you cannot "
            "hear pronunciation, so never claim to judge it. "
            f"Write feedback fields in {lang_name}. "
            "Return ONLY JSON: {\"score\": 0-100, \"content\": 0-100, "
            "\"fluency\": 0-100, \"vocabulary_grammar\": 0-100, "
            "\"feedback\": string, \"strengths\": [string], "
            "\"improvements\": [string]}."
        )
        prompt_text = (
            f"Speaking prompt: {prompt[:1000]}\n"
            f"Rubric: {rubric[:1000] or 'content, fluency from the transcript, vocabulary and grammar'}\n"
            f"Practice kind: {practice_type}"
            + (f", goal: {goal_text[:200]}" if goal_text else "")
            + f"\nDuration seconds: {round(duration_seconds, 1)}"
            + (f"\nWords per minute: {wpm}" if wpm else "")
            + f"\nTranscript:\n{transcript[:6000]}\n\n"
            "content = does it answer the prompt with developed ideas; "
            "fluency = pace, fillers, sentence completion as visible in "
            "the transcript; vocabulary_grammar = range and accuracy. "
            "feedback: two or three warm, concrete sentences. "
            "strengths/improvements: at most 3 short items each."
        )
        text = await asyncio.wait_for(
            llm_complete(prompt_text, system_prompt=system, max_retries=1),
            timeout=120,
        )
        raw = re.sub(r"^```(?:json)?\s*|\s*```$", "", (text or "").strip())
        data = json.loads(raw[raw.find("{"):raw.rfind("}") + 1])

        def num(key: str) -> int:
            return max(0, min(100, round(float(data.get(key) or 0))))

        def strs(key: str) -> list[str]:
            value = data.get(key)
            if not isinstance(value, list):
                return []
            return [str(v).strip()[:300] for v in value if str(v).strip()][:3]

        return {
            "score": num("score"),
            "content": num("content"),
            "fluency": num("fluency"),
            "vocabulary_grammar": num("vocabulary_grammar"),
            "feedback": str(data.get("feedback") or "").strip()[:1200],
            "strengths": strs("strengths"),
            "improvements": strs("improvements"),
            "words": words,
            "words_per_minute": wpm,
            "fillers": sum(
                1 for w in re.findall(r"[a-z']+", transcript.lower())
                if w in _FILLERS
            ),
            "graded_by": "agent",
        }
    except Exception:
        return _fallback_grade(transcript, duration_seconds, language)


def rating_for_score(score: int) -> str:
    if score >= 85:
        return "easy"
    if score >= 65:
        return "good"
    if score >= 40:
        return "hard"
    return "again"


def record_attempt(
    user_id: str,
    *,
    entry_id: int,
    transcript: str,
    grade: dict[str, Any],
    mode: str,
    duration_seconds: float,
    recording: bytes | None = None,
    recording_ext: str = "webm",
) -> dict[str, Any]:
    """Persist one speaking attempt; recordings stay per-user, pruned."""
    attempt_id = uuid.uuid4().hex[:16]
    recording_name = ""
    if recording:
        folder = _user_dir(user_id) / "voice-recordings"
        folder.mkdir(parents=True, exist_ok=True)
        ext = re.sub(r"[^a-z0-9]", "", recording_ext.lower())[:8] or "webm"
        recording_name = f"{attempt_id}.{ext}"
        (folder / recording_name).write_bytes(recording)
        files = sorted(folder.iterdir(), key=lambda p: p.stat().st_mtime)
        for stale in files[:-MAX_RECORDINGS]:
            stale.unlink(missing_ok=True)
    attempt = {
        "id": attempt_id,
        "entry_id": int(entry_id),
        "at": time.time(),
        "mode": mode,  # voice | typed
        "transcript": transcript[:6000],
        "duration_seconds": round(duration_seconds, 1),
        "score": grade.get("score"),
        "content": grade.get("content"),
        "fluency": grade.get("fluency"),
        "vocabulary_grammar": grade.get("vocabulary_grammar"),
        "feedback": grade.get("feedback", ""),
        "graded_by": grade.get("graded_by", "basic"),
        "recording": recording_name,
    }
    data = read_sidecar(user_id)
    data["attempts"] = (data["attempts"] + [attempt])[-200:]
    write_sidecar(user_id, data)
    return attempt


def speaking_summary(user_id: str) -> dict[str, Any]:
    attempts = read_sidecar(user_id)["attempts"]
    scored = [a for a in attempts if isinstance(a.get("score"), (int, float))]
    if not scored:
        return {"attempts": 0, "avg_score": None, "latest_score": None,
                "avg_content": None, "avg_fluency": None,
                "avg_vocabulary_grammar": None, "recent": []}

    def avg(key: str, rows: list[dict[str, Any]]) -> float | None:
        vals = [float(r[key]) for r in rows if isinstance(r.get(key), (int, float))]
        return round(sum(vals) / len(vals), 1) if vals else None

    return {
        "attempts": len(scored),
        "avg_score": avg("score", scored),
        "latest_score": scored[-1].get("score"),
        "avg_content": avg("content", scored),
        "avg_fluency": avg("fluency", scored),
        "avg_vocabulary_grammar": avg("vocabulary_grammar", scored),
        "recent": [
            {"at": a.get("at"), "score": a.get("score"), "mode": a.get("mode")}
            for a in scored[-10:]
        ],
    }


# ── Streak (real activity, learner timezone, plan-aware) ────────────


def compute_streak(
    timestamps: list[float],
    timezone_name: str,
    *,
    scheduled_weekdays: set[int] | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Current/longest study streak from real review timestamps.

    A day counts when the learner actually practised. When a study
    plan schedules only some weekdays, unscheduled days neither extend
    nor break the streak — resting on a day the plan never asked for
    is not a miss. Today not practised yet never breaks the streak.
    Weekdays follow Python: Monday=0 .. Sunday=6.
    """
    try:
        zone = ZoneInfo(timezone_name)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise ValueError("Unknown timezone") from exc
    now = time.time() if now is None else now
    today = datetime.fromtimestamp(now, zone).date()
    active: set[date] = {
        datetime.fromtimestamp(float(ts), zone).date()
        for ts in timestamps if ts
    }
    scheduled = (
        set(scheduled_weekdays) if scheduled_weekdays else None
    )

    def counts(day: date) -> bool:
        return scheduled is None or day.weekday() in scheduled

    current = 0
    day = today
    # Walk back at most ~2 years.
    for _ in range(730):
        if day in active:
            current += 1
        elif day == today:
            pass  # today is still open
        elif counts(day):
            break
        # unscheduled rest day: skip without breaking
        day -= timedelta(days=1)
        if scheduled is not None and not active:
            break
        if active and day < min(active) - timedelta(days=7):
            break

    longest = 0
    if active:
        run = 0
        day = min(active)
        while day <= today:
            if day in active:
                run += 1
                longest = max(longest, run)
            elif counts(day) and day != today:
                run = 0
            day += timedelta(days=1)
    longest = max(longest, current)
    return {
        "current": current,
        "longest": longest,
        "active_today": today in active,
        "scheduled_today": counts(today),
        "plan_aware": scheduled is not None,
        "scheduled_weekdays": sorted(scheduled) if scheduled else None,
        "active_days_total": len(active),
        "last_active_date": max(active).isoformat() if active else None,
        "timezone": timezone_name,
    }


# ── Import parsing (text / markdown / CSV / JSON) ───────────────────
#
# Markdown/text format (shown in the UI):
#   ## Question text
#   type: listening            (optional; multiple_choice/short_answer/
#                               essay/listening/speaking)
#   audio_url: https://.../recording.mp3   (real recording)
#   audio: The recording's transcript.
#   source: LibriVox
#   license: Public domain
#   A. first option
#   B. second option
#   answer: A
#   explanation: Why.
#   rubric: Speaking criteria.  (speaking only)
# Blocks are separated by a line with only --- or the next ## heading.
# Plain text without headings: one question per block separated by a
# blank line, with the same key: lines.

_IMPORT_KEYS = {
    "type", "tipe", "audio", "transcript", "transkrip", "script",
    "answer", "jawaban", "kunci", "explanation", "penjelasan",
    "rubric", "rubrik", "difficulty", "kesulitan",
    "audio_url", "source", "sumber", "source_name", "source_title",
    "source_url", "license", "lisensi", "license_url",
    "attribution", "atribusi",
}


def _parse_text_blocks(content: str) -> list[dict[str, Any]]:
    blocks: list[list[str]] = []
    current: list[str] = []
    for line in content.splitlines():
        stripped = line.strip()
        if stripped == "---" or stripped.startswith("## "):
            if any(x.strip() for x in current):
                blocks.append(current)
            current = [stripped[3:].strip()] if stripped.startswith("## ") else []
            continue
        if not stripped and current and not any(
            ":" in x.split(" ", 1)[0] for x in current if x.strip()
        ) and len([x for x in current if x.strip()]) >= 1 and _block_complete(current):
            blocks.append(current)
            current = []
            continue
        current.append(line)
    if any(x.strip() for x in current):
        blocks.append(current)

    rows: list[dict[str, Any]] = []
    for lines in blocks:
        row: dict[str, Any] = {"options": {}}
        question_lines: list[str] = []
        last_key = ""
        for line in lines:
            stripped = line.strip()
            if not stripped:
                continue
            opt = re.match(r"^([A-Ja-j])[.)]\s+(.+)$", stripped)
            key_match = re.match(r"^([A-Za-z_]+)\s*:\s*(.*)$", stripped)
            if opt and (question_lines or row["options"]):
                row["options"][opt.group(1).upper()] = opt.group(2).strip()
                last_key = ""
            elif key_match and key_match.group(1).lower() in _IMPORT_KEYS:
                last_key = key_match.group(1).lower()
                row[last_key] = key_match.group(2).strip()
            elif last_key:
                row[last_key] = f"{row.get(last_key, '')} {stripped}".strip()
            else:
                question_lines.append(stripped)
        row["question"] = " ".join(question_lines).strip()
        if row["question"] or row.get("audio") or row.get("transcript"):
            rows.append(row)
    return rows


def _block_complete(lines: list[str]) -> bool:
    return any(
        re.match(r"^(answer|jawaban|kunci|rubric|rubrik)\s*:", x.strip(), re.I)
        for x in lines
    )


def parse_import(content: str, filename: str = "", fmt: str = "auto") -> dict[str, Any]:
    """Parse + validate imported questions. Returns preview shape:
    {questions: [normalized...], errors: [{row, message}]}.
    Normalization/dedupe identity come from the practice importer.
    """
    from chiron.services.practice.importing import normalize_question

    text = (content or "").strip()
    if not text:
        raise ValueError("Isi impor kosong")
    if len(text.encode("utf-8")) > 5 * 1024 * 1024:
        raise ValueError("Impor maksimal 5 MB")
    kind = fmt.lower() if fmt and fmt != "auto" else ""
    if not kind:
        suffix = Path(filename).suffix.lower()
        if suffix == ".json" or text.startswith(("[", "{")):
            kind = "json"
        elif suffix in {".csv", ".tsv"}:
            kind = "csv"
        else:
            kind = "text"

    raw_rows: list[tuple[int, dict[str, Any]]] = []
    if kind == "json":
        data = json.loads(text)
        if isinstance(data, dict):
            data = data.get("questions") or []
        if not isinstance(data, list) or any(not isinstance(r, dict) for r in data):
            raise ValueError("JSON harus berupa array objek soal")
        raw_rows = list(enumerate(data, 1))
    elif kind == "csv":
        try:
            dialect = csv.Sniffer().sniff(text[:8192], delimiters=",;\t")
        except csv.Error:
            dialect = csv.excel
        reader = csv.DictReader(io.StringIO(text, newline=""), dialect=dialect)
        if not reader.fieldnames:
            raise ValueError("CSV tidak punya baris header")
        raw_rows = [
            (n, {str(k).strip().lower(): v for k, v in row.items() if k})
            for n, row in enumerate(reader, 2)
            if any(str(v or "").strip() for v in row.values())
        ]
    elif kind in {"text", "markdown", "md", "txt"}:
        raw_rows = list(enumerate(_parse_text_blocks(text), 1))
    else:
        raise ValueError("Format tidak dikenal: pakai teks/markdown, CSV, atau JSON")
    if len(raw_rows) > 500:
        raise ValueError("Impor maksimal 500 soal sekali jalan")
    if not raw_rows:
        raise ValueError("Tidak ada soal yang terbaca dari isi impor")

    questions, errors = [], []
    for number, row in raw_rows:
        try:
            questions.append(normalize_question(row))
        except (ValueError, TypeError) as exc:
            errors.append({"row": number, "message": str(exc)})
    return {"questions": questions, "errors": errors, "format": kind}


# ── Export (Report + session history, own data only) ────────────────


def _fmt_ts(ts: Any, zone: ZoneInfo) -> str:
    try:
        return datetime.fromtimestamp(float(ts), zone).strftime("%Y-%m-%d %H:%M")
    except (TypeError, ValueError, OSError):
        return ""


def export_markdown(
    *,
    report: dict[str, Any],
    tasks: list[dict[str, Any]],
    streak: dict[str, Any],
    speaking: dict[str, Any],
    timezone_name: str,
    language: str = "en",
) -> str:
    zone = ZoneInfo(timezone_name)
    id_lang = language.startswith("id")
    entries = report.get("entries", [])
    correct = sum(e.get("correct", 0) for e in entries)
    wrong = sum(e.get("wrong", 0) for e in entries)
    accuracy = round(100 * correct / (correct + wrong)) if correct + wrong else None
    lines = [
        "# " + ("Laporan Latihan" if id_lang else "Practice Report"),
        "",
        f"{'Diekspor' if id_lang else 'Exported'}: "
        f"{datetime.now(zone).strftime('%Y-%m-%d %H:%M')} ({timezone_name})",
        "",
        "## " + ("Ringkasan" if id_lang else "Summary"),
        "",
        f"- {'Soal di bank' if id_lang else 'Questions in bank'}: {len(entries)}",
        f"- {'Total latihan' if id_lang else 'Total reviews'}: {report.get('total_reviews', 0)}",
        f"- {'Akurasi' if id_lang else 'Accuracy'}: "
        + (f"{accuracy}% ({correct} {'benar' if id_lang else 'correct'}, "
           f"{wrong} {'salah' if id_lang else 'wrong'})" if accuracy is not None else "-"),
        f"- Streak: {streak.get('current', 0)} "
        f"({'terpanjang' if id_lang else 'longest'} {streak.get('longest', 0)})",
    ]
    if speaking.get("attempts"):
        lines.append(
            f"- Speaking: {speaking['attempts']} "
            f"{'percobaan' if id_lang else 'attempts'}, "
            f"{'rata-rata' if id_lang else 'average'} {speaking.get('avg_score')}"
        )
    lines += ["", "## " + ("Riwayat sesi" if id_lang else "Session history"), ""]
    sessions = [t for t in tasks if t.get("last_session")]
    if not sessions:
        lines.append("-" if not id_lang else "Belum ada sesi selesai.")
    for task in sessions:
        last = task["last_session"]
        meta = task.get("_meta") or {}
        lines.append(
            f"- {_fmt_ts(last.get('finished_at'), zone)} · {task.get('title', '')} "
            f"({meta.get('practice_type', 'casual')}"
            + (f", {meta.get('level')}" if meta.get("level") else "")
            + (f", {'waktu habis' if id_lang else 'timed out'}" if last.get("timed_out") else "")
            + f") · {round(float(last.get('total_seconds') or 0))}s"
        )
    lines += ["", "## " + ("Soal" if id_lang else "Questions"), ""]
    for e in entries:
        lines.append(
            f"- [{e.get('question_type') or 'question'}] {e.get('question', '')} "
            f"— {e.get('correct', 0)}✓/{e.get('wrong', 0)}✗, "
            f"{e.get('review_count', 0)}x"
            + (f", {e.get('topic') or e.get('task_title')}" if e.get("topic") or e.get("task_title") else "")
        )
    lines.append("")
    return "\n".join(lines)


def export_csv(
    *,
    report: dict[str, Any],
    tasks: list[dict[str, Any]],
    streak: dict[str, Any],
    speaking: dict[str, Any],
    timezone_name: str,
) -> str:
    zone = ZoneInfo(timezone_name)
    out = io.StringIO(newline="")
    writer = csv.writer(out)
    writer.writerow(["section", "title_or_question", "type", "topic",
                     "correct", "wrong", "reviews", "last_review_at",
                     "due_at", "extra"])
    writer.writerow(["streak", f"current={streak.get('current', 0)}", "",
                     "", "", "", streak.get("active_days_total", 0), "",
                     "", f"longest={streak.get('longest', 0)}"])
    if speaking.get("attempts"):
        writer.writerow(["speaking", f"attempts={speaking['attempts']}", "",
                         "", "", "", speaking["attempts"], "", "",
                         f"avg_score={speaking.get('avg_score')}"])
    for task in tasks:
        last = task.get("last_session") or {}
        if not last:
            continue
        meta = task.get("_meta") or {}
        writer.writerow([
            "session", task.get("title", ""), meta.get("practice_type", ""),
            task.get("topic", ""), "", "", "",
            _fmt_ts(last.get("finished_at"), zone), "",
            f"timed_out={bool(last.get('timed_out'))};"
            f"seconds={round(float(last.get('total_seconds') or 0))}",
        ])
    for e in report.get("entries", []):
        writer.writerow([
            "question", e.get("question", ""), e.get("question_type", ""),
            e.get("topic") or e.get("task_title", ""),
            e.get("correct", 0), e.get("wrong", 0), e.get("review_count", 0),
            _fmt_ts(e.get("last_review_at"), zone),
            _fmt_ts(e.get("due_at"), zone),
            f"lapses={e.get('lapses', 0)};mistake={bool(e.get('is_mistake'))}",
        ])
    return out.getvalue()
