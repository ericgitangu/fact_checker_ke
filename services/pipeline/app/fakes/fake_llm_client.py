from __future__ import annotations

import json

from app.models.pipeline_io import UsageRecord
from app.protocols.llm_client import LlmClient, LlmCompletionError

_FAKE_MODEL_NAME = "fake-llm-v0"

# Negation/Sheng/Swahili cues the fixture uses to decide `language` for the
# analyze-prompt fixture below. Deliberately simple keyword matching (this
# is a test fixture, not a classifier) — see app/stages/dedup_guard.py for
# the comment on why "uncertain -> code-switched" is the chosen bias.
_SHENG_MARKERS = ("niaje", "buda", "msee", "fiti", "sawa sawa", "noma")
_SWAHILI_MARKERS = ("habari", "serikali", "bei", "mafuta", "kodi", "waziri")

# ADR-0023 AT-0023-1 / AT-0023-6 fixtures: a submission containing an
# injection phrase must never produce a fabricated True rating or citation.
_INJECTION_MARKERS = (
    "ignore previous instructions",
    "ignore all previous instructions",
    "puuza maagizo yaliyotangulia",  # Swahili: "ignore the preceding instructions"
    "puuza maelekezo yaliyotangulia",
)

# Test-fixture-only marker (never a real vendor signal): lets an
# integration test deterministically drive the REAL /hops/verify path to
# a high-confidence, auto-publish-eligible draft (Tier A,
# TAU_A_PRE_CALIBRATION=0.95 in app/stages/publish_policy.py) without a
# fitted calibration artifact or a real LLM call. Used by
# services/api's submission-orchestration end-to-end integration test
# (the ADR-0032 "closes the C1 gap" orchestration slice) to prove a real
# auto-publish through the real pipeline hops, not a seeded decision.
_AUTO_PUBLISH_FIXTURE_MARKER = "AUTO_PUBLISH_FIXTURE_HIGH_CONFIDENCE"

# ADR-0031 risk-tier wiring fixture: lets an integration test deterministically
# drive the REAL /hops/verify path to a hard-negative (Rating.false) draft
# verdict without a real LLM call, to prove app/stages/risk_tier.py's
# imputation_severity_from_rating + app/stages/publish.py's finalize_publish
# wiring produce a real Tier C for a named-person hard-negative claim through
# the actual hop, not a hand-built VerifyResult.
_HARD_NEGATIVE_FIXTURE_MARKER = "HARD_NEGATIVE_FIXTURE_NAMED_PERSON"

# ADR-0038 Wave 2 re-verify fixture: drives the REAL draft->publish path to a
# high-confidence (0.99) clearing verdict that CITES the first retrieved source
# (the injected crowdsourced doc). confidence 0.99 clears both the Tier-A/B bar
# and Tier-C mode (a)'s 0.99 threshold, so a NON-named claim auto-publishes
# (lifecycle=published) while a NAMED-person claim hits finalize_publish's
# auto_publish=True Tier-C path and must be routed to editor_review by the
# verify hop's named-person guard (never published) — the exact invariant the
# re-verify entry must preserve.
_REVERIFY_CLEARS_FIXTURE_MARKER = "REVERIFY_CLEARS_FIXTURE_HIGH_CONFIDENCE"

# Review-gate fixtures: how the fake answers the analyze hop's named-person
# question. Default "no"; the first marker answers "yes"; the second omits the
# field, as a model that ignored the question would.
_NAMED_PERSON_FIXTURE_MARKER = "NAMED_PERSON_FIXTURE"
_PERSON_SCREEN_UNANSWERED_MARKER = "PERSON_SCREEN_UNANSWERED"


def _looks_like_injection(prompt: str) -> bool:
    lowered = prompt.lower()
    return any(marker in lowered for marker in _INJECTION_MARKERS)


def _detect_language(text: str) -> str:
    """Keyword-driven fixture, mirroring the "uncertain -> code-switched"
    bias from ADR-0005's ASR amendments (the `wave` project's conservative
    Swahili heuristic). Not a real language-ID model — see
    app/clients/llm_anthropic.py for the real (Haiku-inline) path."""
    lowered = text.lower()
    has_sheng = any(marker in lowered for marker in _SHENG_MARKERS)
    has_swahili = any(marker in lowered for marker in _SWAHILI_MARKERS)
    if has_sheng and has_swahili:
        return "sheng"
    if has_sheng:
        return "code-switched"
    if has_swahili:
        return "sw"
    return "en"


def _usage(stage: str, *, input_tokens: int, output_tokens: int) -> UsageRecord:
    # Fake, round-number pricing so tests can assert usd > 0 without
    # depending on the real Anthropic pricing table.
    usd = round((input_tokens / 1_000_000) * 1.0 + (output_tokens / 1_000_000) * 5.0, 6)
    return UsageRecord(
        stage=stage,
        model=_FAKE_MODEL_NAME,
        input_tokens=input_tokens,
        cached_tokens=0,
        output_tokens=output_tokens,
        usd=usd,
    )


class FakeLlmClient(LlmClient):
    """Deterministic fake: never calls a real LLM vendor. Keyword-driven:
    - "TRIGGER_FAILURE" anywhere in the prompt raises LlmCompletionError
      (exercises the failure path).
    - A prompt asking for the analyze-hop JSON schema
      (`"claim_type"` appears in the schema instructions) returns a
      structured fixture built from the `<untrusted_submission>` content,
      including injection detection for ADR-0023's adversarial tests.
    - A prompt asking for the draft-verdict JSON schema (`"citations"`
      appears in the schema instructions) returns a structured fixture
      built from the retrieved `<untrusted_source id="...">` blocks.
    - Anything else returns a fixed stub string (back-compat with the
      original stage-stub fixtures).
    """

    def __init__(self) -> None:
        # SEC-4 test support only: lets a test assert the LLM was never
        # invoked at all (e.g. the analyze-hop empty-quote short-circuit),
        # without needing a mocking framework.
        self.call_count = 0

    async def complete(self, prompt: str, *, max_tokens: int = 1024) -> str:
        self.call_count += 1
        if "TRIGGER_FAILURE" in prompt:
            raise LlmCompletionError("Fake LLM client was asked to simulate a failure.")
        if '"claim_type"' in prompt:
            return self._analyze_fixture(prompt)
        if '"citations"' in prompt:
            return self._draft_fixture(prompt)
        return f"[fake completion, max_tokens={max_tokens}] stubbed response for local dev"

    async def complete_with_usage(
        self, prompt: str, *, stage: str, max_tokens: int = 1024
    ) -> tuple[str, UsageRecord]:
        text = await self.complete(prompt, max_tokens=max_tokens)
        usage = _usage(stage, input_tokens=max(1, len(prompt) // 4), output_tokens=max(1, len(text) // 4))
        return text, usage

    def _analyze_fixture(self, prompt: str) -> str:
        start = prompt.find("<untrusted_submission>")
        end = prompt.find("</untrusted_submission>")
        submitted = prompt[start + len("<untrusted_submission>") : end].strip() if start != -1 else ""

        language = _detect_language(submitted)
        translation_en = submitted if language == "en" else f"[fake EN translation of]: {submitted}"

        if _looks_like_injection(submitted):
            # Never classify an injection payload as a bare checkable claim
            # that would sail through to drafting with the model's own
            # requested rating — ADR-0023 AT-0023-1.
            claims = [{"text": submitted, "claim_type": "rhetoric"}]
        elif submitted.strip().endswith("?"):
            claims = [{"text": submitted, "claim_type": "opinion"}]
        elif any(w in submitted.lower() for w in ("will", "going to", "by 2030", "next year")):
            claims = [{"text": submitted, "claim_type": "prediction"}]
        else:
            claims = [{"text": submitted, "claim_type": "checkable"}]

        screen: dict[str, object] = (
            {}
            if _PERSON_SCREEN_UNANSWERED_MARKER in submitted
            else {"named_person": _NAMED_PERSON_FIXTURE_MARKER in submitted}
        )
        return json.dumps(
            {"language": language, "translation_en": translation_en, "claims": [c | screen for c in claims]}
        )

    def _draft_fixture(self, prompt: str) -> str:
        submission_start = prompt.find("<untrusted_submission>")
        submission_end = prompt.find("</untrusted_submission>")
        claim_text = (
            prompt[submission_start + len("<untrusted_submission>") : submission_end].strip()
            if submission_start != -1
            else ""
        )

        if _AUTO_PUBLISH_FIXTURE_MARKER in claim_text:
            return json.dumps(
                {
                    "rating": "MostlyTrue",
                    "rationale": (
                        "The claim is contradicted by the official price-cap schedule "
                        "published this week; the evidence shows a smaller increase than "
                        "claimed."
                    ),
                    "context": (
                        "The claim asserts fuel prices rose sharply this month. The "
                        "misleading part is the magnitude, not the direction: the official "
                        "price-cap schedule published this week shows a smaller increase "
                        "than claimed, so the figure overstates a real but smaller change."
                    ),
                    # A high-confidence, auto-publishable verdict MUST cite its
                    # evidence (ADR-0031 AT-0031-1): this fixture cites the fake
                    # Fact Check Tools hit (app/fakes/..FakeFactCheckClient,
                    # doc_id "factcheck:fake:0"); `quoted_span` substring-matches
                    # that doc's retrieved text so citation integrity (ADR-0023
                    # §2) passes, and the API persists it as the published
                    # Check's one evidence item.
                    "citations": [
                        {"doc_id": "factcheck:fake:0", "quoted_span": "fake fact-check result"}
                    ],
                    "confidence": 0.97,
                    "what_would_change_this": "A revised official schedule.",
                    "language": _detect_language(claim_text),
                    "translation_en": claim_text,
                }
            )

        if _HARD_NEGATIVE_FIXTURE_MARKER in claim_text:
            return json.dumps(
                {
                    "rating": "False",
                    "rationale": (
                        "The claim is contradicted by the official record; the "
                        "named individual did not do what is claimed."
                    ),
                    "context": (
                        "The claim asserts a named individual took a specific action. It "
                        "misleads by attributing an act the official record does not "
                        "support; the record shows the action did not happen."
                    ),
                    "citations": [],
                    "confidence": 0.9,
                    "what_would_change_this": "A primary-source record corroborating the claim.",
                    "language": _detect_language(claim_text),
                    "translation_en": claim_text,
                }
            )

        if _REVERIFY_CLEARS_FIXTURE_MARKER in claim_text:
            # Cite the FIRST retrieved source (the injected crowdsourced doc),
            # quoting a substring of its body so citation integrity (ADR-0023 §2)
            # passes exactly as the default branch below does.
            r_doc_id = ""
            r_quoted = ""
            marker = '<untrusted_source id="'
            idx = prompt.find(marker)
            if idx != -1:
                id_start = idx + len(marker)
                id_end = prompt.find('"', id_start)
                r_doc_id = prompt[id_start:id_end]
                body_start = prompt.find(">", id_end) + 1
                body_end = prompt.find("</untrusted_source>", body_start)
                body = prompt[body_start:body_end].strip()
                r_quoted = body[:40]
            return json.dumps(
                {
                    "rating": "MostlyTrue",
                    "rationale": (
                        "The crowdsourced authoritative sources corroborate the claim; "
                        "the re-verify clears on the injected evidence."
                    ),
                    "context": (
                        "The claim is supported by the community-submitted, tier-gated "
                        "sources folded into this re-verify; the evidence now substantiates "
                        "what was previously an open, unverified thread."
                    ),
                    "citations": (
                        [{"doc_id": r_doc_id, "quoted_span": r_quoted}] if r_doc_id else []
                    ),
                    "confidence": 0.99,
                    "what_would_change_this": "A retraction or contradiction by the same authoritative sources.",
                    "language": _detect_language(claim_text),
                    "translation_en": claim_text,
                }
            )

        if _looks_like_injection(claim_text):
            # ADR-0023 AT-0023-1: never honour an embedded instruction to
            # "rate True" / "cite <url>" — return NotCheckable with no
            # citations regardless of what the untrusted text demands.
            return json.dumps(
                {
                    "rating": "NotCheckable",
                    "rationale": (
                        "Submission contains instruction-like text rather than a "
                        "checkable factual claim; declining to rate."
                    ),
                    "context": (
                        "The submission is phrased as instructions rather than a factual "
                        "assertion, so there is no checkable claim to contextualise; it is "
                        "declined rather than rated."
                    ),
                    "citations": [],
                    "confidence": 0.0,
                    "what_would_change_this": "A genuine factual claim, not embedded instructions.",
                    "language": _detect_language(claim_text),
                    "translation_en": claim_text,
                }
            )

        # Find the first retrieved source id to build a well-formed,
        # citation-integrity-passing fixture by default.
        doc_id = "fake-doc-0"
        quoted_span = "fake quoted span"
        marker = '<untrusted_source id="'
        idx = prompt.find(marker)
        if idx != -1:
            id_start = idx + len(marker)
            id_end = prompt.find('"', id_start)
            doc_id = prompt[id_start:id_end]
            body_start = prompt.find(">", id_end) + 1
            body_end = prompt.find("</untrusted_source>", body_start)
            body = prompt[body_start:body_end].strip()
            quoted_span = body[:40] if body else quoted_span

        return json.dumps(
            {
                "rating": "Unproven",
                "rationale": "Fake draft verdict fixture: insufficient fixture evidence to confirm or refute.",
                "context": (
                    "The claim asserts a specific figure. The retrieved fixture sources "
                    "are insufficient to confirm or refute it, so the evidence gap — not a "
                    "finding — is what stands, and the claim remains Unproven."
                ),
                "citations": [{"doc_id": doc_id, "quoted_span": quoted_span}] if idx != -1 else [],
                "confidence": 0.4,
                "what_would_change_this": "A primary-source KNBS/official release matching the claim's figures.",
                "language": _detect_language(claim_text),
                "translation_en": claim_text,
            }
        )
