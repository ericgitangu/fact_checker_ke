"""Caller authentication and request-size cap for every pipeline route.

The service is publicly reachable (Cloud Run allUsers), and its routes spend
LLM/STT/vendor budget, so every path except `/health` requires the shared
`x-internal-secret` header (the value of PIPELINE_CALLBACK_SECRET, already
provisioned on both services). Fails closed: with no secret configured the
routes answer 503. Local development and tests opt out explicitly with
PIPELINE_ALLOW_UNAUTHENTICATED=true.
"""

from __future__ import annotations

import os
import secrets

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

# Base64 media is the largest legitimate payload.
MAX_BODY_BYTES = 12 * 1024 * 1024
_OPEN_PATHS = frozenset({"/health"})


class CallerGuardMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["path"] in _OPEN_PATHS:
            await self.app(scope, receive, send)
            return

        headers = dict(scope["headers"])
        if os.environ.get("PIPELINE_ALLOW_UNAUTHENTICATED", "").lower() != "true":
            # Trimmed: HTTP strips surrounding whitespace from header values, so a stored
            # trailing newline would otherwise reject every caller.
            expected = os.environ.get("PIPELINE_CALLBACK_SECRET", "").strip()
            if not expected:
                await JSONResponse({"detail": "caller_auth_not_configured"}, 503)(scope, receive, send)
                return
            if not secrets.compare_digest(headers.get(b"x-internal-secret", b""), expected.encode()):
                await JSONResponse({"detail": "unauthorized"}, 401)(scope, receive, send)
                return

        # Buffer up to the cap, so a missing or false Content-Length cannot bypass it.
        body = bytearray()
        more = True
        while more:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            body += message.get("body", b"")
            more = message.get("more_body", False)
            if len(body) > MAX_BODY_BYTES:
                await JSONResponse({"detail": "payload_too_large"}, 413)(scope, receive, send)
                return

        replayed = False

        async def replay() -> Message:
            nonlocal replayed
            if replayed:
                return await receive()
            replayed = True
            return {"type": "http.request", "body": bytes(body), "more_body": False}

        await self.app(scope, replay, send)
