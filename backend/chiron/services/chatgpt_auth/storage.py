"""Private, generation-safe storage for ChatGPT sign-in credentials.

Layout mirrors the Codex store (``private/<asset>/`` under the owner's
secret root) but is a separate directory with its own generation counter:
the two logins never share files, so signing out of one cannot disturb
the other.

The state file keeps two non-secret registration values across logout:
the host's ``ext_agent_host_id`` (stable per host by contract) and the
issued ``client_id`` (reauthorization must reuse it instead of running
dynamic registration again). Tokens live only in the credentials file
and are deleted on logout.
"""

from __future__ import annotations

from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import replace
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import threading
from typing import Any, BinaryIO
import uuid

from .contracts import ChatGPTAuthError, ChatGPTCredentials

_SCHEMA_VERSION = 1


def _is_reparse_point(path: Path) -> bool:
    try:
        attributes = getattr(os.lstat(path), "st_file_attributes", 0)
    except FileNotFoundError:
        return False
    return bool(attributes & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0))


def _unsafe_path() -> ChatGPTAuthError:
    return ChatGPTAuthError(
        "unsafe_storage_path",
        "ChatGPT authentication storage uses an unsafe filesystem path.",
        500,
    )


def _assert_safe_directory(path: Path) -> None:
    if path.is_symlink() or _is_reparse_point(path):
        raise _unsafe_path()
    if path.exists() and not path.is_dir():
        raise _unsafe_path()


def _assert_safe_regular_path(path: Path) -> None:
    _assert_safe_directory(path.parent)
    if path.is_symlink() or _is_reparse_point(path):
        raise _unsafe_path()
    if path.exists() and not path.is_file():
        raise _unsafe_path()


@contextmanager
def _locked_file(path: Path) -> Iterator[BinaryIO]:
    _assert_safe_regular_path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as handle:
        os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)
        handle.seek(0, os.SEEK_END)
        if handle.tell() == 0:
            handle.write(b"\0")
            handle.flush()
        handle.seek(0)
        if sys.platform == "win32":
            import msvcrt

            msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl

            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            yield handle
        finally:
            handle.seek(0)
            if sys.platform == "win32":
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def _atomic_write_json(path: Path, payload: Mapping[str, Any]) -> None:
    """Write JSON atomically with owner-only permissions (0600)."""
    _assert_safe_regular_path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(
        prefix=f".{path.name}.",
        suffix=".tmp",
        dir=path.parent,
    )
    temp_path = Path(temp_name)
    try:
        os.chmod(temp_path, stat.S_IRUSR | stat.S_IWUSR)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_path, path)
        os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)
    finally:
        temp_path.unlink(missing_ok=True)


class ChatGPTCredentialStore:
    """Store credentials only below the explicitly supplied owner root."""

    def __init__(self, user_root: Path) -> None:
        self.root = Path(user_root) / "private" / "chatgpt"
        self.credentials_path = self.root / "credentials.v1.json"
        self.state_path = self.root / "state.v1.json"
        self.models_cache_path = self.root / "models-cache.v1.json"
        self.lock_path = self.root / "auth.lock"
        self._thread_lock = threading.Lock()

    def _ensure_root(self) -> None:
        private_root = self.root.parent
        private_root.mkdir(parents=True, exist_ok=True)
        _assert_safe_directory(private_root)
        self.root.mkdir(exist_ok=True)
        _assert_safe_directory(self.root)
        os.chmod(private_root, stat.S_IRWXU)
        os.chmod(self.root, stat.S_IRWXU)

    @contextmanager
    def _locked(self) -> Iterator[None]:
        with self._thread_lock:
            self._ensure_root()
            with _locked_file(self.lock_path):
                yield

    @staticmethod
    def _read_json(path: Path, *, code: str, message: str) -> dict[str, Any] | None:
        _assert_safe_regular_path(path)
        if not path.exists():
            return None
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ChatGPTAuthError(code, message, 500) from exc
        if not isinstance(payload, dict):
            raise ChatGPTAuthError(code, message, 500)
        return payload

    def _read_state_unlocked(self) -> dict[str, Any]:
        state = self._read_json(
            self.state_path,
            code="state_corrupt",
            message="Stored ChatGPT authentication state is invalid.",
        )
        if state is None:
            return {"schema_version": _SCHEMA_VERSION, "generation": 0}
        generation = state.get("generation")
        if isinstance(generation, bool) or not isinstance(generation, int) or generation < 0:
            raise ChatGPTAuthError(
                "state_corrupt",
                "Stored ChatGPT authentication state is invalid.",
                500,
            )
        return state

    @staticmethod
    def _generation_changed() -> ChatGPTAuthError:
        return ChatGPTAuthError(
            "generation_changed",
            "ChatGPT authentication changed while this operation was running.",
            409,
        )

    def current_generation(self) -> int:
        with self._locked():
            return int(self._read_state_unlocked()["generation"])

    def ensure_host_id(self) -> str:
        """Return the stable per-host id, creating and persisting it once."""
        with self._locked():
            state = self._read_state_unlocked()
            host_id = state.get("ext_agent_host_id")
            if isinstance(host_id, str) and host_id:
                return host_id
            host_id = f"urn:uuid:{uuid.uuid4()}"
            _atomic_write_json(
                self.state_path,
                {**state, "schema_version": _SCHEMA_VERSION, "ext_agent_host_id": host_id},
            )
            return host_id

    def retained_client_id(self) -> str | None:
        """Issued client_id from a previous registration, if one is kept."""
        with self._locked():
            state = self._read_state_unlocked()
            client_id = state.get("client_id")
            if isinstance(client_id, str) and client_id and client_id != "dynamic_agent_client":
                return client_id
            return None

    def retain_client_id(self, client_id: str) -> None:
        """Persist the issued registration before code exchange.

        OpenAI's invalid_grant recovery is a fresh authorization with
        the issued client_id retained from the failed attempt, so it
        must survive an exchange that never commits credentials.
        """
        if not client_id or client_id == "dynamic_agent_client" or len(client_id) > 256:
            raise ChatGPTAuthError(
                "registration_incomplete",
                "ChatGPT registration did not return an issued client ID.",
                502,
            )
        with self._locked():
            state = self._read_state_unlocked()
            _atomic_write_json(
                self.state_path,
                {**state, "schema_version": _SCHEMA_VERSION, "client_id": client_id},
            )

    def mark_authentication_rejected(self, generation: int) -> None:
        with self._locked():
            state = self._read_state_unlocked()
            if state["generation"] != generation:
                return
            _atomic_write_json(self.state_path, {**state, "rejected_generation": generation})

    def authentication_rejected(self, generation: int) -> bool:
        with self._locked():
            state = self._read_state_unlocked()
            rejected = state.get("rejected_generation")
            return type(rejected) is int and rejected == generation == state["generation"]

    def set_last_error(self, code: str, message: str) -> None:
        with self._locked():
            state = self._read_state_unlocked()
            _atomic_write_json(
                self.state_path,
                {**state, "last_error": {"code": code, "message": message}},
            )

    def clear_last_error(self) -> None:
        with self._locked():
            state = self._read_state_unlocked()
            if "last_error" not in state:
                return
            state.pop("last_error", None)
            _atomic_write_json(self.state_path, state)

    def last_error(self) -> dict[str, str] | None:
        with self._locked():
            state = self._read_state_unlocked()
            error = state.get("last_error")
            if isinstance(error, dict):
                code = error.get("code")
                message = error.get("message")
                if isinstance(code, str) and code and isinstance(message, str):
                    return {"code": code, "message": message}
            return None

    def load_credentials(self) -> ChatGPTCredentials | None:
        with self._locked():
            state_generation = int(self._read_state_unlocked()["generation"])
            payload = self._read_json(
                self.credentials_path,
                code="credential_corrupt",
                message="Stored ChatGPT credentials are invalid.",
            )
            if payload is None:
                return None
            credentials = ChatGPTCredentials.from_dict(payload)
            if credentials.generation != state_generation:
                return None
            return credentials

    def commit_credentials(
        self,
        credentials: ChatGPTCredentials,
        expected_generation: int,
    ) -> ChatGPTCredentials:
        with self._locked():
            state = self._read_state_unlocked()
            current_generation = int(state["generation"])
            if current_generation != expected_generation:
                raise self._generation_changed()
            next_generation = current_generation + 1
            committed = replace(
                credentials,
                schema_version=_SCHEMA_VERSION,
                generation=next_generation,
            )
            next_state = {
                **state,
                "schema_version": _SCHEMA_VERSION,
                "generation": next_generation,
                "ext_agent_host_id": committed.ext_agent_host_id,
                "client_id": committed.client_id,
            }
            next_state.pop("rejected_generation", None)
            next_state.pop("last_error", None)
            _atomic_write_json(self.state_path, next_state)
            _atomic_write_json(self.credentials_path, committed.to_dict())
            return committed

    def clear_credentials(self, expected_generation: int | None = None) -> int:
        """Delete tokens locally; keep host id + issued client_id.

        Keeping the issued client_id is what lets the next sign-in be a
        reauthorization of the same registration instead of a fresh
        dynamic registration. No token material survives this call.
        """
        with self._locked():
            state = self._read_state_unlocked()
            current_generation = int(state["generation"])
            if expected_generation is not None and current_generation != expected_generation:
                raise self._generation_changed()
            next_generation = current_generation + 1
            state.pop("rejected_generation", None)
            state.pop("last_error", None)
            _atomic_write_json(
                self.state_path,
                {
                    **state,
                    "schema_version": _SCHEMA_VERSION,
                    "generation": next_generation,
                },
            )
            for path in (self.credentials_path, self.models_cache_path):
                _assert_safe_regular_path(path)
                path.unlink(missing_ok=True)
            return next_generation

    def load_models_cache(self) -> dict[str, Any] | None:
        with self._locked():
            return self._read_json(
                self.models_cache_path,
                code="catalog_corrupt",
                message="Stored ChatGPT model data is invalid.",
            )

    def save_models_cache(self, payload: Mapping[str, Any], *, generation: int) -> None:
        with self._locked():
            if int(self._read_state_unlocked()["generation"]) != generation:
                raise self._generation_changed()
            _atomic_write_json(self.models_cache_path, payload)
