import sqlite3
from pathlib import Path

from chiron.services.offline_sync import _conflict_name, _included, merge_sqlite


def _db(path: Path, rows: list[tuple]) -> bytes:
    conn = sqlite3.connect(str(path))
    conn.execute("CREATE TABLE practice_review_events (request_id TEXT PRIMARY KEY, answer TEXT, reviewed_at REAL)")
    conn.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT)")
    conn.executemany("INSERT INTO practice_review_events VALUES (?, ?, ?)", rows)
    conn.commit()
    conn.close()
    return path.read_bytes()


def test_merge_sqlite_unions_rows_and_keeps_newer(tmp_path):
    local = _db(tmp_path / "l.db", [("r1", "B", 200.0), ("r2", "A", 150.0)])
    remote = _db(tmp_path / "r.db", [("r1", "C", 100.0), ("r3", "D", 120.0)])
    merged = tmp_path / "m.db"
    merged.write_bytes(merge_sqlite(local, remote))
    conn = sqlite3.connect(str(merged))
    rows = dict(conn.execute("SELECT request_id, answer FROM practice_review_events"))
    assert rows == {"r1": "B", "r2": "A", "r3": "D"}


def test_sync_scope_excludes_secrets_and_caches():
    assert _included("chiron/notes.json")
    assert _included("workspace/library/files/book.epub")
    assert _included("db/chat_history.db")
    assert _included("board/tasks.sqlite")
    assert not _included("chiron/email.json")
    assert not _included("chiron/signature.png")
    assert not _included("workspace/.cache/x.bin")
    assert not _included("db/other.db")


def test_conflict_copy_for_db_lands_in_chiron_conflicts():
    name = _conflict_name("db/chat_history.db", "Desktop Linux")
    assert name.startswith("chiron/conflicts/db-chat_history.conflict-")
    assert name.endswith(".db")
