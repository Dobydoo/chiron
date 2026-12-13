from __future__ import annotations

import json

import pytest

from chiron.api.routers import chiron_books
from chiron.runtime.agentic.tool_dispatch import compact_tool_result_text
from chiron.tools.chiron_apps import FindBooksTool


@pytest.mark.asyncio
async def test_find_books_download_delegates_to_library_downloader(monkeypatch) -> None:
    calls = []

    async def fake_start(user_id, source, book_id, title="", authors=None):
        calls.append(("start", user_id, source, book_id, title, authors))
        return {"download_id": "book:gutenberg:11", "status": "queued", "downloader": "library"}

    async def fake_wait(user_id, download_id, timeout=100.0):
        calls.append(("wait", user_id, download_id))
        return {
            "download_id": download_id,
            "status": "done",
            "title": "Alice's Adventures in Wonderland",
            "authors": ["Lewis Carroll"],
            "format": "EPUB",
            "size_bytes": 123,
            "location": "Library",
            "downloader": "library",
        }

    monkeypatch.setattr(chiron_books, "start_book_download", fake_start)
    monkeypatch.setattr(chiron_books, "wait_book_download", fake_wait)

    result = await FindBooksTool().execute(
        action="download", source="gutenberg", book_id="11",
        title="Alice's Adventures in Wonderland", authors=["Lewis Carroll"],
        _chiron_user_id="u1",
    )
    payload = json.loads(result.content)
    assert result.success is True
    assert payload["status"] == "done"
    assert payload["downloader"] == "library"
    assert payload["agent_downloaded"] is False
    assert calls == [
        ("start", "u1", "gutenberg", "11", "Alice's Adventures in Wonderland", ["Lewis Carroll"]),
        ("wait", "u1", "book:gutenberg:11"),
    ]


@pytest.mark.asyncio
async def test_find_books_search_is_compact_and_structured(monkeypatch) -> None:
    async def fake_gutendex(query, lang, page, per_page):
        return ([{
            "book_key": "gutenberg:11",
            "book_id": "11",
            "title": "Alice's Adventures in Wonderland",
            "authors": ["Lewis Carroll"],
            "year": None,
            "language": "en",
            "has_download": True,
            "formats": ["EPUB"],
            "source": "Project Gutenberg",
        }], 1)

    async def fake_openlibrary(query, lang, page, per_page):
        return ([], 0)

    async def fake_index(user_id):
        return {}

    monkeypatch.setattr(chiron_books, "_search_gutendex", fake_gutendex)
    monkeypatch.setattr(chiron_books, "_search_openlibrary", fake_openlibrary)
    monkeypatch.setattr(chiron_books, "_book_index", fake_index)

    result = await FindBooksTool().execute(
        action="search", query="Alice's Adventures in Wonderland", _chiron_user_id="u1"
    )
    payload = json.loads(result.content)
    assert payload["returned"] == 1
    assert payload["truncated"] is False
    assert payload["results"][0]["book_id"] == "11"
    assert len(result.content) < 1000


def test_large_tool_result_compaction_is_explicit() -> None:
    text = "head " + ("x" * 30_000) + " tail"
    compacted = compact_tool_result_text("exec", text, limit=2_000)
    assert len(compacted) <= 2_100
    assert "tool_result_truncated" in compacted
    assert "unknown_from_excerpt" in compacted
    assert "middle omitted" in compacted


@pytest.mark.asyncio
async def test_gutenberg_resolve_bypasses_unreachable_gutendex(monkeypatch) -> None:
    async def dead_gutendex(url, params=None, timeout=25.0):
        raise chiron_books.httpx.ReadTimeout("slow")

    async def fake_rdf(book_id):
        return {
            "title": "The Adventures of Sherlock Holmes",
            "authors": ["Doyle, Arthur Conan"],
            "year": None,
            "publisher": "Project Gutenberg",
            "cover_url": "",
        }

    monkeypatch.setattr(chiron_books, "_get_json", dead_gutendex)
    monkeypatch.setattr(chiron_books, "_gutenberg_rdf_fields", fake_rdf)
    monkeypatch.setattr(chiron_books, "_GUTENBERG_DL_CACHE", {})
    url, kind, fields = await chiron_books._resolve_gutenberg("1661")
    assert url == "https://www.gutenberg.org/ebooks/1661.epub3.images"
    assert kind == "epub"
    assert fields["title"] == "The Adventures of Sherlock Holmes"
    assert fields["authors"] == ["Doyle, Arthur Conan"]


@pytest.mark.asyncio
async def test_failed_download_message_is_explicit(monkeypatch) -> None:
    async def fake_start(user_id, source, book_id, title="", authors=None):
        return {"download_id": "book:gutenberg:1661", "status": "queued", "downloader": "library"}

    async def fake_wait(user_id, download_id, timeout=100.0):
        return {
            "download_id": download_id,
            "status": "failed",
            "title": "The Adventures of Sherlock Holmes",
            "error": "Project Gutenberg tidak terjangkau",
            "downloader": "library",
        }

    monkeypatch.setattr(chiron_books, "start_book_download", fake_start)
    monkeypatch.setattr(chiron_books, "wait_book_download", fake_wait)
    result = await FindBooksTool().execute(
        action="download", source="gutenberg", book_id="1661",
        title="The Adventures of Sherlock Holmes", _chiron_user_id="u1",
    )
    payload = json.loads(result.content)
    assert result.success is False
    assert "download failed" in payload["message"]
    assert "do not say the result was truncated" in payload["message"]
