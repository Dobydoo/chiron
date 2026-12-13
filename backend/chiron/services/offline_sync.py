"""Offline replica sync for the desktop client mode.

The desktop app in connect mode runs the bundled backend as a local
replica of the user's server account. This module is both halves:

- Server side: a per-user file manifest + file transfer over the
  caller's own sync roots, authorised by a revocable device sync token
  (only its SHA-256 hash is stored) or a normal login JWT.
- Replica side: a three-way sync against the last-synced base manifest.
  Local changes made while the server is down are the pending queue
  (persisted with ids and timestamps); when the server answers again
  they upload, remote changes download, and a file changed on both
  sides keeps the newer copy at the real path while the older copy is
  preserved next to it as ``*.conflict-<device>-<time>.*`` and reported
  in the sync status. Nothing is silently dropped: delete-vs-modify
  keeps the modified file.

Sync roots (logical prefix -> disk):
  chiron/    data/users/<uid>/chiron  notes, tasks, study plan,
             library meta/reading/trash/refs, preferences, covers
  workspace/ <scope>/user/workspace   library book files + library.db,
             memory, notebook, book and chat outputs
  db/        chat_history.db          chat history + practice state

Excluded on purpose: email credentials, signature image, provider API
keys, caches, logs, WAL sidecars. SQLite files are snapshotted with the
backup API so a live database syncs consistently. Chat AI while
offline therefore only works if a provider is configured locally in
the replica; server-side keys never leave the server.
"""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import shutil
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any

MAX_FILE_BYTES = 200 * 1024 * 1024
_EXCLUDE_NAMES = {"email.json", "signature.png", ".DS_Store"}
_EXCLUDE_SUFFIXES = (".tmp", ".part", "-wal", "-shm", ".lock", ".miss")
_EXCLUDE_DIRS = {"__pycache__", ".cache", "logs", ".runtime", "parse_cache"}
_lock = threading.Lock()


def _safe_uid(user_id: str) -> str:
    return "".join(c for c in user_id if c.isalnum() or c in ("-", "_")) or "local"


def sync_roots(user_id: str, role: str) -> dict[str, Path]:
    from chiron.multi_user.paths import USERS_ROOT, get_path_service_for_scope, scope_for_user

    scope = scope_for_user(user_id, is_admin=role == "admin")
    ps = get_path_service_for_scope(scope)
    return {
        "chiron": USERS_ROOT / _safe_uid(user_id) / "chiron",
        "workspace": ps.get_workspace_dir(),
        "db": ps.get_user_root(),
        "board": ps.get_runtime_state_dir() / "task-board",
    }


def _included(logical: str) -> bool:
    parts = logical.split("/")
    if any(p in _EXCLUDE_DIRS for p in parts):
        return False
    name = parts[-1]
    if name in _EXCLUDE_NAMES or name.endswith(_EXCLUDE_SUFFIXES):
        return False
    if logical.startswith("db/"):
        return logical == "db/chat_history.db"
    if logical.startswith("board/"):
        return logical == "board/tasks.sqlite"
    return True


def resolve_logical(user_id: str, role: str, logical: str) -> Path | None:
    if not logical or logical.startswith("/") or ".." in logical.split("/"):
        return None
    prefix, _, rest = logical.partition("/")
    roots = sync_roots(user_id, role)
    root = roots.get(prefix)
    if root is None or not rest or not _included(logical):
        return None
    target = (root / rest).resolve()
    if target != root.resolve() and root.resolve() not in target.parents:
        return None
    return target


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 256), b""):
            h.update(chunk)
    return h.hexdigest()


def snapshot_bytes(path: Path) -> bytes:
    """Consistent bytes for a file; SQLite via the backup API."""
    if path.suffix in (".db", ".sqlite") and path.exists():
        tmp = path.with_name(f".{path.name}.sync-{uuid.uuid4().hex[:8]}.tmp")
        try:
            src = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=30)
            dst = sqlite3.connect(str(tmp))
            with dst:
                src.backup(dst)
            dst.close()
            src.close()
            return tmp.read_bytes()
        finally:
            tmp.unlink(missing_ok=True)
    return path.read_bytes()


def file_entry(path: Path, logical: str) -> dict[str, Any]:
    data_hash = hashlib.sha256(snapshot_bytes(path)).hexdigest() if path.suffix in (".db", ".sqlite") else _sha256_file(path)
    st = path.stat()
    return {"path": logical, "size": st.st_size, "mtime": st.st_mtime, "sha256": data_hash}


def build_manifest(user_id: str, role: str) -> dict[str, dict[str, Any]]:
    files: dict[str, dict[str, Any]] = {}
    for prefix, root in sync_roots(user_id, role).items():
        if not root.is_dir():
            continue
        candidates = ([root / "chat_history.db"] if prefix == "db"
                      else [root / "tasks.sqlite"] if prefix == "board"
                      else [p for p in root.rglob("*") if p.is_file()])
        for path in candidates:
            if not path.is_file():
                continue
            logical = f"{prefix}/{path.relative_to(root).as_posix()}"
            if not _included(logical) or path.stat().st_size > MAX_FILE_BYTES:
                continue
            try:
                files[logical] = file_entry(path, logical)
            except OSError:
                continue
    return files


def write_file_atomic(target: Path, data: bytes, mtime: float | None) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f".{target.name}.sync-{uuid.uuid4().hex[:8]}.tmp")
    tmp.write_bytes(data)
    os.replace(tmp, target)
    if mtime:
        os.utime(target, (mtime, mtime))
    try:
        os.chmod(target, 0o600)
    except OSError:
        pass


def merge_sqlite(local_bytes: bytes, remote_bytes: bytes) -> bytes:
    """Row-level union of two SQLite copies (chat/practice/board DBs).

    Starts from the remote copy and applies local rows: missing rows are
    inserted, conflicting primary keys keep the row with the newer
    timestamp column (updated_at / last_review_at / created_at), and
    autoincrement-id collisions with different content are re-inserted
    under a fresh id. This is what lets an offline practice answer and
    a server restart both survive the reconnect sync.
    """
    import tempfile

    with tempfile.TemporaryDirectory() as td:
        local_path, merged_path = Path(td) / "local.db", Path(td) / "merged.db"
        local_path.write_bytes(local_bytes)
        merged_path.write_bytes(remote_bytes)
        local = sqlite3.connect(str(local_path))
        local.row_factory = sqlite3.Row
        merged = sqlite3.connect(str(merged_path))
        merged.row_factory = sqlite3.Row
        merged.execute("PRAGMA foreign_keys=OFF")
        tables = [r[0] for r in merged.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
        for table in tables:
            try:
                local_cols = [r[1] for r in local.execute(f'PRAGMA table_info("{table}")')]
            except sqlite3.Error:
                continue
            if not local_cols:
                continue
            info = list(merged.execute(f'PRAGMA table_info("{table}")'))
            cols = [r[1] for r in info if r[1] in local_cols]
            pk = [r[1] for r in sorted((r for r in info if r[5]), key=lambda r: r[5])]
            ts_col = next((c for c in ("updated_at", "last_review_at", "reviewed_at",
                                       "created_at") if c in cols), None)
            col_sql = ", ".join(f'"{c}"' for c in cols)
            marks = ", ".join("?" for _ in cols)
            for row in local.execute(f'SELECT {col_sql} FROM "{table}"'):
                values = [row[c] for c in cols]
                existing = None
                if pk:
                    where = " AND ".join(f'"{c}" IS ?' for c in pk)
                    existing = merged.execute(
                        f'SELECT {col_sql} FROM "{table}" WHERE {where}',
                        [row[c] for c in pk]).fetchone()
                if existing is None:
                    merged.execute(f'INSERT OR IGNORE INTO "{table}" ({col_sql}) VALUES ({marks})', values)
                elif [existing[c] for c in cols] != values:
                    single_int_pk = len(pk) == 1 and isinstance(row[pk[0]], int)
                    if single_int_pk and ts_col is None:
                        keep = [c for c in cols if c != pk[0]]
                        merged.execute(
                            f'INSERT OR IGNORE INTO "{table}" '
                            f'({", ".join(chr(34)+c+chr(34) for c in keep)}) '
                            f'VALUES ({", ".join("?" for _ in keep)})',
                            [row[c] for c in keep])
                    elif ts_col is None or (row[ts_col] or 0) >= (existing[ts_col] or 0):
                        merged.execute(f'INSERT OR REPLACE INTO "{table}" ({col_sql}) VALUES ({marks})', values)
        merged.commit()
        merged.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        merged.close()
        local.close()
        return merged_path.read_bytes()



# --- device sync tokens (server side) ---------------------------------------

def _tokens_path() -> Path:
    from chiron.multi_user.paths import SYSTEM_ROOT

    return SYSTEM_ROOT / "auth" / "sync_tokens.json"


def _load_tokens() -> list[dict[str, Any]]:
    try:
        data = json.loads(_tokens_path().read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _save_tokens(records: list[dict[str, Any]]) -> None:
    path = _tokens_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(records, indent=2), encoding="utf-8")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def issue_sync_token(user_id: str, username: str, role: str, device: str) -> str:
    token = "chs_" + secrets.token_urlsafe(32)
    with _lock:
        records = [r for r in _load_tokens() if not r.get("revoked_at")]
        records.append({
            "id": uuid.uuid4().hex,
            "token_hash": hashlib.sha256(token.encode()).hexdigest(),
            "user_id": user_id, "username": username, "role": role,
            "device": device[:80] or "Desktop",
            "created_at": time.time(), "last_seen_at": time.time(),
            "revoked_at": None,
        })
        _save_tokens(records)
    return token


def verify_sync_token(token: str) -> dict[str, Any] | None:
    if not token.startswith("chs_"):
        return None
    digest = hashlib.sha256(token.encode()).hexdigest()
    with _lock:
        records = _load_tokens()
        for rec in records:
            if rec.get("token_hash") == digest and not rec.get("revoked_at"):
                rec["last_seen_at"] = time.time()
                _save_tokens(records)
                return rec
    return None


def revoke_sync_token(token: str) -> bool:
    digest = hashlib.sha256(token.encode()).hexdigest()
    with _lock:
        records = _load_tokens()
        hit = False
        for rec in records:
            if rec.get("token_hash") == digest and not rec.get("revoked_at"):
                rec["revoked_at"] = time.time()
                hit = True
        if hit:
            _save_tokens(records)
        return hit


# --- replica side ------------------------------------------------------------

def _state_dir() -> Path:
    from chiron.runtime.home import get_runtime_home

    d = get_runtime_home() / "data" / "offline-sync"
    d.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(d, 0o700)
    except OSError:
        pass
    return d


def _read_json(path: Path, default: Any) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def _write_json_private(path: Path, data: Any) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def load_config() -> dict[str, Any] | None:
    cfg = _read_json(_state_dir() / "config.json", None)
    return cfg if isinstance(cfg, dict) and cfg.get("server") and cfg.get("token") else None


def save_config(cfg: dict[str, Any]) -> None:
    _write_json_private(_state_dir() / "config.json", cfg)


def load_status() -> dict[str, Any]:
    return _read_json(_state_dir() / "status.json", {"state": "never", "pending": 0, "conflicts": []})


def _save_status(status: dict[str, Any]) -> None:
    _write_json_private(_state_dir() / "status.json", status)


def pending_queue(cfg: dict[str, Any]) -> list[dict[str, Any]]:
    """Local changes vs the base manifest, persisted with ids/timestamps."""
    base = _read_json(_state_dir() / "base.json", {})
    local = build_manifest(cfg["user_id"], cfg["role"])
    old = {q["path"]: q for q in _read_json(_state_dir() / "queue.json", []) if isinstance(q, dict)}
    queue = []
    for path in sorted(set(local) | set(base)):
        lh = (local.get(path) or {}).get("sha256")
        bh = (base.get(path) or {}).get("sha256")
        if lh == bh:
            continue
        prev = old.get(path) or {}
        queue.append({
            "id": prev.get("id") or uuid.uuid4().hex,
            "path": path,
            "kind": "delete" if path not in local else "upsert",
            "queued_at": prev.get("queued_at") or time.time(),
            "sha256": lh,
        })
    _write_json_private(_state_dir() / "queue.json", queue)
    return queue


def _conflict_name(logical: str, device: str) -> str:
    stamp = time.strftime("%Y%m%d-%H%M%S")
    safe_device = "".join(c for c in device if c.isalnum() or c in "-_") or "desktop"
    if logical.startswith(("db/", "board/")):
        flat = logical.replace("/", "-")
        stem, dot, ext = flat.rpartition(".")
        return f"chiron/conflicts/{stem}.conflict-{safe_device}-{stamp}.{ext}"
    head, _, name = logical.rpartition("/")
    stem, dot, ext = name.rpartition(".")
    tagged = f"{stem}.conflict-{safe_device}-{stamp}.{ext}" if dot else f"{name}.conflict-{safe_device}-{stamp}"
    return f"{head}/{tagged}" if head else tagged


def http_client(**kwargs: Any):
    """httpx client that survives a malformed NO_PROXY in the environment."""
    import httpx

    try:
        return httpx.Client(**kwargs)
    except Exception:
        return httpx.Client(trust_env=False, **kwargs)


def run_sync(cfg: dict[str, Any] | None = None) -> dict[str, Any]:
    """One two-way sync round. Safe to call while the server is down:
    it records state=offline and leaves the queue untouched."""
    import httpx

    cfg = cfg or load_config()
    if not cfg:
        return {"state": "not_configured", "pending": 0, "conflicts": []}
    status = load_status()
    headers = {"X-Chiron-Sync-Token": cfg["token"]}
    base_url = cfg["server"].rstrip("/")
    try:
        with http_client(timeout=httpx.Timeout(30.0, connect=8.0), follow_redirects=True) as client:
            resp = client.get(f"{base_url}/api/chiron/sync/manifest", headers=headers)
            resp.raise_for_status()
            remote = {f["path"]: f for f in resp.json().get("files", [])}
            base = _read_json(_state_dir() / "base.json", {})
            local = build_manifest(cfg["user_id"], cfg["role"])
            conflicts: list[dict[str, Any]] = []
            uploaded = downloaded = deleted = 0
            new_base: dict[str, Any] = {}

            def download(path: str) -> bytes:
                r = client.get(f"{base_url}/api/chiron/sync/file",
                               params={"path": path}, headers=headers)
                r.raise_for_status()
                return r.content

            def upload(path: str, data: bytes, mtime: float) -> None:
                r = client.put(f"{base_url}/api/chiron/sync/file",
                               params={"path": path}, content=data,
                               headers={**headers, "X-Chiron-Mtime": str(mtime)})
                r.raise_for_status()

            def apply_local(path: str, data: bytes, mtime: float) -> None:
                target = resolve_logical(cfg["user_id"], cfg["role"], path)
                if target is not None:
                    write_file_atomic(target, data, mtime)

            def remove_local(path: str) -> None:
                target = resolve_logical(cfg["user_id"], cfg["role"], path)
                if target is not None:
                    target.unlink(missing_ok=True)

            def remove_remote(path: str) -> None:
                r = client.delete(f"{base_url}/api/chiron/sync/file",
                                  params={"path": path}, headers=headers)
                if r.status_code not in (200, 404):
                    r.raise_for_status()

            for path in sorted(set(local) | set(remote) | set(base)):
                lh = (local.get(path) or {}).get("sha256")
                rh = (remote.get(path) or {}).get("sha256")
                bh = (base.get(path) or {}).get("sha256")
                if lh == rh:
                    if lh:
                        new_base[path] = local[path]
                    continue
                if not base and rh is not None:
                    if lh is not None:
                        loser = _conflict_name(path, cfg.get("device", "desktop"))
                        target = resolve_logical(cfg["user_id"], cfg["role"], path)
                        loser_target = resolve_logical(cfg["user_id"], cfg["role"], loser)
                        if target is not None and loser_target is not None:
                            write_file_atomic(loser_target, snapshot_bytes(target),
                                              local[path]["mtime"])
                            upload(loser, snapshot_bytes(loser_target), local[path]["mtime"])
                    apply_local(path, download(path), remote[path]["mtime"])
                    downloaded += 1
                    new_base[path] = remote[path]
                    continue
                local_changed, remote_changed = lh != bh, rh != bh
                if local_changed and not remote_changed:
                    if lh is None:
                        remove_remote(path); deleted += 1
                    else:
                        target = resolve_logical(cfg["user_id"], cfg["role"], path)
                        upload(path, snapshot_bytes(target), local[path]["mtime"])
                        uploaded += 1
                        new_base[path] = local[path]
                elif remote_changed and not local_changed:
                    if rh is None:
                        remove_local(path); deleted += 1
                    else:
                        apply_local(path, download(path), remote[path]["mtime"])
                        downloaded += 1
                        new_base[path] = remote[path]
                else:
                    # Both changed. Delete-vs-modify keeps the modification.
                    if lh is None or rh is None:
                        keep_local = lh is not None
                        conflicts.append({"path": path, "kind": "delete-vs-modify",
                                          "kept": "local" if keep_local else "remote",
                                          "at": time.time()})
                        if keep_local:
                            target = resolve_logical(cfg["user_id"], cfg["role"], path)
                            upload(path, snapshot_bytes(target), local[path]["mtime"])
                            new_base[path] = local[path]
                        else:
                            apply_local(path, download(path), remote[path]["mtime"])
                            new_base[path] = remote[path]
                        continue
                    if path.endswith((".db", ".sqlite")):
                        target = resolve_logical(cfg["user_id"], cfg["role"], path)
                        remote_bytes = download(path)
                        merged = merge_sqlite(snapshot_bytes(target), remote_bytes)
                        loser = _conflict_name(path, cfg.get("device", "desktop"))
                        apply_local(loser, remote_bytes, remote[path]["mtime"])
                        upload(loser, remote_bytes, remote[path]["mtime"])
                        apply_local(path, merged, max(local[path]["mtime"], remote[path]["mtime"]))
                        upload(path, merged, max(local[path]["mtime"], remote[path]["mtime"]))
                        new_base[path] = file_entry(target, path)
                        conflicts.append({"path": path, "kind": "sqlite-merge",
                                          "kept": "merged", "conflict_copy": loser,
                                          "at": time.time()})
                        continue
                    # Newer mtime wins the real path; loser is preserved.
                    local_wins = local[path]["mtime"] >= remote[path]["mtime"]
                    loser = _conflict_name(path, cfg.get("device", "desktop"))
                    if local_wins:
                        apply_local(loser, download(path), remote[path]["mtime"])
                        target = resolve_logical(cfg["user_id"], cfg["role"], path)
                        upload(path, snapshot_bytes(target), local[path]["mtime"])
                        loser_target = resolve_logical(cfg["user_id"], cfg["role"], loser)
                        upload(loser, snapshot_bytes(loser_target), remote[path]["mtime"])
                        new_base[path] = local[path]
                    else:
                        target = resolve_logical(cfg["user_id"], cfg["role"], path)
                        loser_bytes = snapshot_bytes(target)
                        apply_local(loser, loser_bytes, local[path]["mtime"])
                        upload(loser, loser_bytes, local[path]["mtime"])
                        apply_local(path, download(path), remote[path]["mtime"])
                        new_base[path] = remote[path]
                    conflicts.append({"path": path, "kind": "both-modified",
                                      "kept": "local" if local_wins else "remote",
                                      "conflict_copy": loser, "at": time.time()})
            # Conflict copies join the base so they are not re-queued.
            final_local = build_manifest(cfg["user_id"], cfg["role"])
            for c in conflicts:
                copy = c.get("conflict_copy")
                if copy and copy in final_local:
                    new_base[copy] = final_local[copy]
            _write_json_private(_state_dir() / "base.json", new_base)
            queue = pending_queue(cfg)
            status = {
                "state": "synced", "server": base_url,
                "last_sync_at": time.time(), "last_attempt_at": time.time(),
                "uploaded": uploaded, "downloaded": downloaded, "deleted": deleted,
                "pending": len(queue),
                "conflicts": (status.get("conflicts") or [])[-20:] + conflicts,
                "error": None,
            }
    except Exception as exc:  # server down is the normal offline case
        try:
            pending = len(pending_queue(cfg))
        except Exception:
            pending = status.get("pending", 0)
        status = {**status, "state": "offline", "server": base_url,
                  "last_attempt_at": time.time(), "pending": pending,
                  "error": f"{type(exc).__name__}: {exc}"[:300]}
    _save_status(status)
    return status


def wipe_replica(cfg: dict[str, Any]) -> None:
    """Logout: revoke the token if reachable, delete the local copy."""
    import httpx

    try:
        with http_client(timeout=8.0) as client:
            client.post(f"{cfg['server'].rstrip('/')}/api/chiron/sync/revoke",
                        headers={"X-Chiron-Sync-Token": cfg["token"]})
    except Exception:
        pass
    for root in sync_roots(cfg["user_id"], cfg["role"]).values():
        if root.name == "user":  # db root: only the database file
            (root / "chat_history.db").unlink(missing_ok=True)
        elif root.is_dir():
            shutil.rmtree(root, ignore_errors=True)
    shutil.rmtree(_state_dir(), ignore_errors=True)
