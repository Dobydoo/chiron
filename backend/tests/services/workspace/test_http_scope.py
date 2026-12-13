from __future__ import annotations

import asyncio

from fastapi import Depends, FastAPI, Request
from fastapi.testclient import TestClient
import pytest

from chiron.api.routers import book, mastery_path, reading, sessions, video_learning, workspace
from chiron.api.routers.auth import _install_request_workspace
from chiron.book.models import Book
from chiron.book.storage import get_book_storage
from chiron.services.session import get_sqlite_session_store
from chiron.services.workspace.activity import WorkspaceActivityMiddleware
from chiron.services.workspace.context import workspace_context
from chiron.video_learning.service import get_timed_media_store
from tests.services.workspace.test_data_scope import account as account


@pytest.fixture
def scoped_client(account):
    async def select(request: Request):
        _install_request_workspace(request)

    app = FastAPI(dependencies=[Depends(select)])
    app.add_middleware(WorkspaceActivityMiddleware)
    app.include_router(book.router, prefix="/api/book")
    app.include_router(mastery_path.router, prefix="/api/mastery-paths")
    app.include_router(reading.router, prefix="/api/reading")
    app.include_router(video_learning.router, prefix="/api/video-learning")
    app.include_router(sessions.router, prefix="/api/sessions")
    app.include_router(workspace.settings_router, prefix="/api/settings/workspace")
    with TestClient(app) as client:
        yield client


def test_http_lists_direct_access_and_uploads_are_isolated(account, scoped_client):
    client = scoped_client
    a = account.create_workspace("A")["workspace_id"]
    b = account.create_workspace("B")["workspace_id"]
    headers = {"X-Chiron-Workspace": a}
    uploaded = client.post(
        "/api/reading/materials",
        headers=headers,
        files={"file": ("lesson.txt", b"A private lesson about vectors.", "text/plain")},
    )
    assert uploaded.status_code == 200, uploaded.text
    material_id = uploaded.json()["material_id"]
    topic = client.post(
        "/api/mastery-paths/topics",
        headers=headers,
        json={"name": "Private path", "goal": "Learn vectors"},
    )
    assert topic.status_code == 200, topic.text
    topic_id = topic.json()["path_id"]
    with workspace_context(a):
        get_book_storage().save_book(Book(id="bk_scope", title="Private Book"))
        get_timed_media_store().save(
            {
                "material_id": "0123456789abcdef",
                "type": "timed_media",
                "metadata": {"title": "Private Video"},
            }
        )
        session = asyncio.run(get_sqlite_session_store().create_session("Private conversation"))
    for endpoint in (
        f"/api/mastery-paths/topics/{topic_id}",
        f"/api/reading/materials/{material_id}",
        "/api/book/books/bk_scope",
        "/api/video-learning/materials/0123456789abcdef",
        f"/api/sessions/{session['id']}",
    ):
        response = client.get(endpoint, headers=headers)
        assert response.status_code == 200, response.text
        for wid in ("", b):
            response = client.get(endpoint, headers={"X-Chiron-Workspace": wid})
            assert response.status_code == 404, (endpoint, response.text)
    assert client.get("/api/reading/materials", headers={"X-Chiron-Workspace": b}).json() == []
    assert client.get("/api/book/books", headers={"X-Chiron-Workspace": b}).json()["books"] == []
    conflict = client.get(
        "/api/reading/materials?dt_workspace=" + a, headers={"X-Chiron-Workspace": b}
    )
    assert conflict.status_code == 400


def test_recovery_settings_remain_available_with_invalid_active_workspace(account, scoped_client):
    response = scoped_client.get("/api/settings/workspace/data/operations?dt_workspace=ws_missing")
    assert response.status_code == 200, response.text
