"""AnthropicClient against the real SDK, with only the HTTP transport faked.

Covers what leaves the process (thinking/effort per tier), the total deadline
including the SDK's own retries, and incomplete responses being errors.
"""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Awaitable, Callable
from typing import Any

import httpx2
import pytest
from anthropic import AsyncAnthropic

from app.clients.llm_anthropic import AnthropicClient
from app.fakes.fake_llm_client import FakeLlmClient
from app.models.hop_requests import AnalyzeHopRequest, HopContent
from app.protocols.llm_client import LlmCompletionError
from app.stages.analyze import run_analyze_hop
from app.stages.citation_guard import RetrievedDoc
from app.stages.idempotency import InMemoryIdempotencyStore
from app.stages.verify import _draft_once

Handler = Callable[[httpx2.Request], Awaitable[httpx2.Response]]


def _client(handler: Handler, *, is_sonnet: bool = False) -> AnthropicClient:
    client = AnthropicClient(is_sonnet=is_sonnet)
    client._client = AsyncAnthropic(
        api_key="test-key",
        http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(handler)),
    )
    return client


def _message(*, stop_reason: str = "end_turn", content: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    return {
        "id": "msg_test",
        "type": "message",
        "role": "assistant",
        "model": "claude-test",
        "content": content if content is not None else [{"type": "text", "text": "{}"}],
        "stop_reason": stop_reason,
        "stop_sequence": None,
        "usage": {"input_tokens": 10, "output_tokens": 5},
    }


async def _sent_body(*, is_sonnet: bool) -> dict[str, Any]:
    sent: dict[str, Any] = {}

    async def handler(request: httpx2.Request) -> httpx2.Response:
        sent.update(json.loads(request.content))
        return httpx2.Response(200, json=_message())

    await _client(handler, is_sonnet=is_sonnet).complete("prompt")
    return sent


async def test_extraction_tier_turns_thinking_off() -> None:
    body = await _sent_body(is_sonnet=False)
    assert body["thinking"] == {"type": "disabled"}
    assert "output_config" not in body


async def test_draft_tier_sets_adaptive_thinking_at_medium_effort() -> None:
    body = await _sent_body(is_sonnet=True)
    assert body["thinking"] == {"type": "adaptive"}
    assert body["output_config"] == {"effort": "medium"}


async def test_thinking_blocks_are_not_part_of_the_answer() -> None:
    async def handler(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            200,
            json=_message(
                content=[
                    {"type": "thinking", "thinking": "", "signature": "sig"},
                    {"type": "text", "text": '{"ok": true}'},
                ]
            ),
        )

    assert await _client(handler, is_sonnet=True).complete("prompt") == '{"ok": true}'


@pytest.mark.parametrize("stop_reason", ["max_tokens", "refusal", "model_context_window_exceeded"])
async def test_incomplete_response_is_an_error(stop_reason: str) -> None:
    async def handler(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, json=_message(stop_reason=stop_reason))

    with pytest.raises(LlmCompletionError, match=stop_reason):
        await _client(handler).complete("prompt")


@pytest.mark.parametrize("is_sonnet", [False, True])
def test_deadline_fits_inside_the_hop_request_timeout(is_sonnet: bool) -> None:
    # Each hop makes at most two calls; Cloud Run and the orchestrator's
    # fetch() both give up on a hop at 300s.
    assert 0 < AnthropicClient(is_sonnet=is_sonnet)._deadline_s <= 75


async def test_deadline_bounds_a_hung_request() -> None:
    async def handler(_request: httpx2.Request) -> httpx2.Response:
        await asyncio.sleep(30)
        return httpx2.Response(200, json=_message())

    client = _client(handler)
    client._deadline_s = 0.2
    started = time.monotonic()
    with pytest.raises(LlmCompletionError, match="deadline"):
        await client.complete("prompt")
    assert time.monotonic() - started < 2


async def test_deadline_includes_the_sdk_retries() -> None:
    attempts = 0

    async def handler(_request: httpx2.Request) -> httpx2.Response:
        nonlocal attempts
        attempts += 1
        return httpx2.Response(
            529,
            headers={"retry-after": "5"},
            json={"type": "error", "error": {"type": "overloaded_error", "message": "busy"}},
        )

    client = _client(handler)
    client._deadline_s = 0.5
    started = time.monotonic()
    with pytest.raises(LlmCompletionError, match="deadline"):
        await client.complete("prompt")
    assert time.monotonic() - started < 2
    assert attempts == 1


async def test_rejected_key_fails_at_once() -> None:
    async def handler(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(
            401,
            json={"type": "error", "error": {"type": "authentication_error", "message": "bad key"}},
        )

    with pytest.raises(LlmCompletionError, match="401"):
        await _client(handler).complete("prompt")


class _RecordingLlm(FakeLlmClient):
    def __init__(self) -> None:
        super().__init__()
        self.max_tokens: list[int] = []

    async def complete(self, prompt: str, *, max_tokens: int = 1024) -> str:
        self.max_tokens.append(max_tokens)
        return await super().complete(prompt, max_tokens=max_tokens)


async def test_analyze_asks_for_room_to_translate_a_long_submission() -> None:
    llm = _RecordingLlm()
    request = AnalyzeHopRequest(
        submission_id="s", org_id="o", content=HopContent(text="KNBS reports inflation at 7%.")
    )
    await run_analyze_hop(request, llm=llm, store=InMemoryIdempotencyStore())
    assert llm.max_tokens == [8192]


async def test_draft_asks_for_room_for_thinking_and_answer() -> None:
    llm = _RecordingLlm()
    await _draft_once(
        claim_text="KNBS reports inflation at 7%.",
        retrieved=[RetrievedDoc(doc_id="d1", text="KNBS reports inflation at 7% in 2026.")],
        llm=llm,
        named_person_involved=False,
    )
    assert llm.max_tokens == [8192]
