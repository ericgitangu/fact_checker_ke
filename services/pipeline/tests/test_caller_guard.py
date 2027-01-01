"""Every spending route needs the shared secret and a bounded body."""

import pytest
from fastapi.testclient import TestClient

from app import guards
from app.main import app

client = TestClient(app)


@pytest.fixture(autouse=True)
def _enforced(monkeypatch):
    monkeypatch.delenv("PIPELINE_ALLOW_UNAUTHENTICATED", raising=False)
    monkeypatch.setenv("PIPELINE_CALLBACK_SECRET", "test-secret")


def test_fails_closed_without_configured_secret(monkeypatch):
    monkeypatch.delenv("PIPELINE_CALLBACK_SECRET")
    assert client.post("/stages/draft", json={"claim_text": "x"}).status_code == 503


def test_requires_secret_except_health():
    assert client.post("/stages/draft", json={"claim_text": "x"}).status_code == 401
    wrong = {"x-internal-secret": "nope"}
    assert client.post("/hops/fetch", json={}, headers=wrong).status_code == 401
    assert client.get("/health").status_code == 200
    ok = {"x-internal-secret": "test-secret"}
    assert client.post("/stages/normalize", json={"content": "hi"}, headers=ok).status_code == 200


def test_caps_body_size(monkeypatch):
    monkeypatch.setattr(guards, "MAX_BODY_BYTES", 16)
    res = client.post(
        "/stages/normalize", json={"content": "x" * 100}, headers={"x-internal-secret": "test-secret"}
    )
    assert res.status_code == 413


def test_stored_secret_with_trailing_newline_still_matches(monkeypatch):
    monkeypatch.setenv("PIPELINE_CALLBACK_SECRET", "test-secret\n")
    ok = {"x-internal-secret": "test-secret"}
    assert client.post("/stages/normalize", json={"content": "hi"}, headers=ok).status_code == 200
    assert client.post("/hops/fetch", json={}, headers={"x-internal-secret": "nope"}).status_code == 401


def test_blank_secret_fails_closed(monkeypatch):
    monkeypatch.setenv("PIPELINE_CALLBACK_SECRET", " \n")
    assert client.post("/stages/draft", json={"claim_text": "x"}).status_code == 503
