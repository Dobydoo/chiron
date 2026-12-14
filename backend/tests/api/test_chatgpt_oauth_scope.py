"""Who may drive the ChatGPT sign-in lifecycle.

Unlike Codex (personal, per-account), the official ChatGPT login is
an admin-managed connection: its managed profile lands in the shared
catalog, so every lifecycle endpoint is administrator-only.
"""

from __future__ import annotations

from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from chiron.api.routers import settings as settings_router
from chiron.multi_user.models import CurrentUser, UserScope

CHATGPT_ROUTES = [
    ("post", "/api/settings/providers/chatgpt/oauth/start", None),
    ("get", "/api/settings/providers/chatgpt/oauth/status", None),
    (
        "post",
        "/api/settings/providers/chatgpt/oauth/complete",
        {"callback_url": "http://127.0.0.1:1455/auth/callback?code=x&state=y"},
    ),
    ("post", "/api/settings/providers/chatgpt/oauth/cancel", None),
    ("post", "/api/settings/providers/chatgpt/oauth/logout", None),
    ("post", "/api/settings/providers/chatgpt/models/refresh", None),
]


class _Service:
    def __init__(self) -> None:
        self.calls: list[str] = []

    async def start_login(self) -> dict[str, Any]:
        self.calls.append("start")
        return {"operation_id": "op-1", "authorize_url": "https://auth.openai.com/x"}

    def public_status(self) -> dict[str, Any]:
        self.calls.append("status")
        return {"connection": "disconnected", "connected": False}

    async def complete_login_with_callback_url(self, callback_url: str) -> dict[str, Any]:
        self.calls.append("complete")
        return {"connection": "authorizing"}

    async def cancel_login(self) -> dict[str, Any]:
        self.calls.append("cancel")
        return {"connection": "disconnected"}

    async def logout(self) -> dict[str, Any]:
        self.calls.append("logout")
        return {"connection": "disconnected"}

    async def refresh_models(self) -> dict[str, Any]:
        self.calls.append("refresh")
        return {"connection": "connected"}


def _user(uid: str, *, role: str, root) -> CurrentUser:
    return CurrentUser(
        id=uid,
        username=uid,
        role=role,
        scope=UserScope(kind="user", user_id=uid, root=root),
    )


@pytest.fixture
def client(tmp_path, monkeypatch) -> tuple[TestClient, _Service, dict[str, CurrentUser]]:
    service = _Service()
    monkeypatch.setattr(settings_router, "get_chatgpt_oauth_service", lambda: service)
    current: dict[str, CurrentUser] = {
        "user": _user("u_alice", role="user", root=tmp_path / "alice")
    }
    monkeypatch.setattr(settings_router, "get_current_user", lambda: current["user"])

    app = FastAPI()
    app.include_router(settings_router.router, prefix="/api/settings")
    return TestClient(app), service, current


def test_non_admin_is_refused_on_every_chatgpt_route(client, tmp_path) -> None:
    test_client, service, _current = client
    for method, path, body in CHATGPT_ROUTES:
        response = (
            getattr(test_client, method)(path, json=body)
            if body
            else getattr(test_client, method)(path)
        )
        assert response.status_code == 403, path
    assert service.calls == []


def test_admin_can_drive_the_lifecycle(client, tmp_path) -> None:
    test_client, service, current = client
    current["user"] = _user("u_admin", role="admin", root=tmp_path / "admin")
    for method, path, body in CHATGPT_ROUTES:
        response = (
            getattr(test_client, method)(path, json=body)
            if body
            else getattr(test_client, method)(path)
        )
        assert response.status_code == 200, (path, response.text)
    assert service.calls == ["start", "status", "complete", "cancel", "logout", "refresh"]
