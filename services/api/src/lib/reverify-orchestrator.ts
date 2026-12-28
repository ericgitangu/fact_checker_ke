import { desc, eq } from "drizzle-orm";
import { schema, type Database } from "@fact-checker-ke/db";
import { TERMINAL_CHECK_LIFECYCLES, type CheckLifecycle, type Rating } from "@fact-checker-ke/core";
import {
  postJson,
  normalizeCredibilityTier,
  parseDateOrNull,
  type VerifyHopResponseBody,
} from "./submission-orchestrator.js";
import { enactPublishDecision } from "./publish-enactment.js";
import type { ReverifyPayload } from "./claim-source.js";

/**
 * ADR-0038 Wave 2 re-verify PERSISTENCE closer.
 *
 * THE GAP this closes: crowdsourced sources (`POST /v1/checks/:id/sources`,
 * lib/claim-source.ts) enqueue a re-verify to the pipeline's STATELESS
 * `/hops/verify`. The pipeline re-verifies WITH the injected crowdsourced
 * sources and returns a fresh verdict — but nothing ever wrote that result
 * back, so the check stayed `preliminary`/`awaiting_sources` forever and the
 * sources moved nothing.
 *
 * This module is the API-side relay+persister that `POST /internal/hops/reverify`
 * drives: it calls the pipeline verify hop with the injected docs, then
 * PROGRESSES THE SAME EXISTING check row (UPDATE, not a new INSERT — this is
 * advancing the one thread the sources attached to, NOT an ADR-0025 correction
 * of a published verdict). It mirrors `runSubmissionOrchestration`'s persist
 * semantics exactly — evidence rows, the `publishable = hasEvidence && hasContext`
 * gate, and the HARD named-person invariant: a named-person (or never-screened),
 * escalated, or already-editor-held item is NEVER auto-published by this
 * autonomous edge, whatever the feature flag says; it is held for a human editor.
 *
 * Idempotent / fail-closed:
 *   - No check for the submission, or an ALREADY-TERMINAL check
 *     (published/dismissed/archived_expired, or a non-null publishedAt) → no-op.
 *     A published item is not re-verified by community sources.
 *   - A rejected / rating-less verify response → no-op (the check is left as-is;
 *     a weaker/empty re-verify must not downgrade an existing open thread).
 */

export interface RunReverifyOrchestrationArgs {
  db: Database;
  pipelineBaseUrl: string;
  pipelineSecret?: string | null;
  payload: ReverifyPayload;
  /** Injectable for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /**
   * ADR-0038 (FEATURE_PRELIMINARY_THREADS): mirrors the submission
   * orchestrator — only when on are the verify-hop `lifecycle`/`source_kind`/
   * `authoritative` fields trusted and persisted. The review gate (named person /
   * editor_review) applies either way.
   */
  featurePreliminaryThreads?: boolean;
  /**
   * ADR-0038 HYBRID THRESHOLD (credibility guard). The TRIGGER threshold
   * (claim-source.ts `reverifyThreshold`, default 1) decides when ONE accepted
   * authoritative source enqueues a re-verify — enough to lift a thread to a
   * caveated `preliminary`. This SEPARATE publish threshold (default 2) is the
   * minimum number of independent accepted community sources required before a
   * re-verify may AUTO-PUBLISH a hard verdict: a lone community source must
   * never flip a public verdict on its own. A re-verify that would publish but
   * is backed by fewer sources is held as a caveated `preliminary` instead.
   * Read from the payload's `injected_docs` length (== the accepted count at
   * enqueue time). Named persons are never auto-published regardless.
   */
  publishMinAcceptedSources?: number;
}

export type ReverifyOutcome =
  // No open check to progress (none for the submission, or already terminal).
  | { outcome: "noop"; reason: string }
  // Re-verified, content + evidence persisted, the check left as a non-publish
  // open thread (preliminary/awaiting_sources/editor_review) — includes the
  // named-person editor_review hold.
  | { outcome: "updated"; checkId: string; lifecycle: CheckLifecycle | null }
  // Re-verified and the existing check was published (non-named, cleared the band).
  | { outcome: "published"; checkId: string };

/**
 * Lifecycle progress rank for the ADR-0038 no-downgrade guard. A community
 * re-verify may move a thread FORWARD (toward published) or hold it, never
 * backward: a `preliminary` already shows an AI-grounded conclusion, so a weaker
 * re-verify must not drop it to `awaiting_sources`. Terminal/verifying states
 * rank 0 (they are handled by the terminal no-op before this is consulted).
 */
function lifecycleRank(ls: CheckLifecycle | null): number {
  switch (ls) {
    case "published":
      return 4;
    case "editor_review":
      return 3;
    case "preliminary":
      return 2;
    case "awaiting_sources":
      return 1;
    default:
      return 0;
  }
}

export async function runReverifyOrchestration(
  args: RunReverifyOrchestrationArgs,
): Promise<ReverifyOutcome> {
  const fetchImpl = args.fetchImpl ?? fetch;
  const { payload } = args;

  // (a) Resolve the EXISTING check for this submission — the most-recent one
  // (the public trending stream exposes submissionId, never the draft check id,
  // so the re-verify is keyed on submission_id; see claim-source.ts). A re-verify
  // for an unknown submission, or one whose check is already terminal, is an
  // idempotent no-op — a published/dismissed/archived item is not re-verified by
  // community source-weight.
  const [check] = await args.db
    .select({
      id: schema.checks.id,
      orgId: schema.checks.orgId,
      lifecycleState: schema.checks.lifecycleState,
      isDraft: schema.checks.isDraft,
      publishedAt: schema.checks.publishedAt,
    })
    .from(schema.checks)
    .where(eq(schema.checks.submissionId, payload.submission_id))
    .orderBy(desc(schema.checks.createdAt))
    .limit(1);

  if (!check) {
    return { outcome: "noop", reason: "no check found for submission" };
  }
  // Terminal = already published (publishedAt set) OR a terminal lifecycle
  // state. Fail-closed on either signal.
  const lifecycle = (check.lifecycleState as CheckLifecycle | null) ?? null;
  const isTerminal =
    check.publishedAt !== null || (lifecycle !== null && TERMINAL_CHECK_LIFECYCLES.includes(lifecycle));
  if (isTerminal) {
    return { outcome: "noop", reason: "check is terminal (published/dismissed/archived_expired)" };
  }

  // Review gate: was this thread screened for named people, and did it name
  // one? No claim row means it predates the gate, so fail closed.
  const screened = await args.db
    .select({ namedPerson: schema.claims.namedPerson })
    .from(schema.claims)
    .where(eq(schema.claims.checkId, check.id));
  const namedPersonInvolved = screened.length === 0 || screened.some((c) => c.namedPerson);

  // (b) Drive the pipeline verify hop WITH the injected crowdsourced docs. Same
  // response shape the submission orchestrator consumes.
  const verify = await postJson<VerifyHopResponseBody>(fetchImpl, `${args.pipelineBaseUrl}/hops/verify`, {
    submission_id: payload.submission_id,
    org_id: payload.org_id,
    claim_text: payload.claim_text,
    language: payload.language && payload.language !== "unknown" ? payload.language : "en",
    injected_docs: payload.injected_docs,
    named_person_involved: namedPersonInvolved,
  }, args.pipelineSecret);

  // (c) A rejected / rating-less / summary-less re-verify is a no-op: a
  // re-verification that found nothing stronger must not tear down the existing
  // open thread. Leave the check exactly as it was.
  const summary = verify.verdict?.rationale?.trim() || null;
  const rating = verify.verdict?.rating ?? null;
  if (!verify.publish || verify.rejected || !summary || !rating) {
    return { outcome: "noop", reason: verify.rejection_reason ?? "re-verify produced no actionable verdict" };
  }

  // ADR-0038 contract A gating — identical to runSubmissionOrchestration.
  const lifecycleOn = args.featurePreliminaryThreads === true;
  const hopLifecycle = lifecycleOn ? (verify.publish.lifecycle ?? null) : null;
  let nonPublishLifecycle: NonNullable<(typeof schema.checks.$inferSelect)["lifecycleState"]> | null =
    hopLifecycle === "preliminary" ||
    hopLifecycle === "awaiting_sources" ||
    hopLifecycle === "dismissed" ||
    hopLifecycle === "editor_review"
      ? hopLifecycle
      : null;
  const hopSourceKind = lifecycleOn ? (verify.publish.source_kind ?? null) : null;
  const hopAuthoritative = lifecycleOn ? (verify.publish.authoritative ?? true) : true;

  const evidenceItems = verify.evidence ?? [];
  const hasEvidence = evidenceItems.length > 0;
  const hasContext = typeof verify.verdict?.context === "string" && verify.verdict.context.trim().length > 0;
  const publishable = hasEvidence && hasContext;
  // HARD named-person invariant: a named person cleared by crowdsourced sources
  // is held for a human editor, never auto-published; so is anything an editor
  // already holds. Independent of FEATURE_PRELIMINARY_THREADS.
  const escalated = namedPersonInvolved || verify.publish.lifecycle === "editor_review";
  const wouldAutoPublish =
    verify.publish.auto_publish && publishable && !escalated && lifecycle !== "editor_review";
  if (escalated && lifecycle !== "editor_review") {
    nonPublishLifecycle = "editor_review";
  }

  // HYBRID THRESHOLD publish cap (ADR-0038 credibility guard): a re-verify that
  // WOULD auto-publish but is backed by fewer than `publishMinAcceptedSources`
  // (default 2) independent accepted community sources is NOT published — one
  // community source must never flip a public verdict on its own. Instead it is
  // held as a caveated `preliminary` (non-named; a named person is already
  // excluded from `wouldAutoPublish` above and routes to editor_review). The
  // source count is the payload's injected_docs length (== accepted count at
  // enqueue time). Only applies when the lifecycle track is on.
  const acceptedSourceCount = args.payload.injected_docs?.length ?? 0;
  const publishMinAcceptedSources = args.publishMinAcceptedSources ?? 2;
  const cappedBelowPublishThreshold =
    wouldAutoPublish && lifecycleOn && acceptedSourceCount < publishMinAcceptedSources;
  const autoPublish = wouldAutoPublish && !cappedBelowPublishThreshold;
  if (cappedBelowPublishThreshold) {
    // Lift to a caveated preliminary rather than publishing. Overrides the
    // hop's "published" lifecycle (which mapped nonPublishLifecycle -> null).
    nonPublishLifecycle = "preliminary";
  }

  // NO-DOWNGRADE GUARD (ADR-0038): a community re-verify may only move a thread
  // FORWARD (toward published) or hold it — never BACKWARD. If the non-publish
  // outcome ranks below the current lifecycle (e.g. preliminary -> awaiting_sources),
  // keep the existing thread + its conclusion intact; only note the activity so the
  // expiry clock advances. Submitting a source must never make a thread weaker.
  if (!autoPublish && nonPublishLifecycle !== null && lifecycleRank(nonPublishLifecycle) < lifecycleRank(lifecycle)) {
    await args.db.update(schema.checks).set({ lastActivityAt: new Date() }).where(eq(schema.checks.id, check.id));
    return { outcome: "noop", reason: `re-verify would downgrade ${lifecycle ?? "null"} -> ${nonPublishLifecycle}; thread kept` };
  }

  // (d) PERSIST onto the EXISTING check. First the fresh evidence rows (sources +
  // check_evidence), same shape as the orchestrator — a published check must cite
  // at least one source, and these are the re-verify's cited sources.
  for (const ev of evidenceItems) {
    const [src] = await args.db
      .insert(schema.sources)
      .values({
        orgId: check.orgId,
        url: ev.url,
        title: ev.title,
        publisher: ev.publisher,
        credibilityTier: normalizeCredibilityTier(ev.credibility_tier),
        publishedAt: parseDateOrNull(ev.published_at),
        excerpt: ev.quote.slice(0, 2000),
      })
      .returning({ id: schema.sources.id });
    if (!src) continue;
    await args.db.insert(schema.checkEvidence).values({
      checkId: check.id,
      sourceId: src.id,
      quote: ev.quote.slice(0, 2000),
    });
  }

  // Update the check's CONTENT from the fresh verdict (same fields the
  // orchestrator sets on INSERT). This runs on BOTH the publish and the
  // update branches so the published row carries the re-verified content, and a
  // held thread shows the progressed assessment. `rating` is NOT set here — it
  // is set atomically by enactPublishDecision on publish, and deliberately left
  // as-is (typically null) on the non-publish branch, mirroring the orchestrator.
  const now = new Date();
  await args.db
    .update(schema.checks)
    .set({
      summary,
      context: verify.verdict?.context ?? null,
      whatWouldChangeThis: verify.verdict?.what_would_change_this ?? null,
      rawConfidence: verify.verdict ? String(verify.verdict.confidence) : null,
      calibratedConfidence: verify.verdict ? String(verify.verdict.confidence) : null,
      agreementState: verify.publish.corroboration_state ?? null,
      riskTier: verify.publish.risk_tier,
      sourceKind: hopSourceKind,
      authoritative: hopAuthoritative,
      lastActivityAt: now,
    })
    .where(eq(schema.checks.id, check.id));

  // Same publish gate as the orchestrator, including the HARD named-person
  // invariant: an un-cited or context-less verdict is never auto-published, and
  // an item the pipeline routed to editor_review (named-person / escalated) is
  // NEVER auto-published by this autonomous edge regardless of auto_publish.
  if (autoPublish) {
    const enactment = await enactPublishDecision(args.db, {
      checkId: check.id,
      actorId: null,
      // A re-verify only ever runs on a submission-origin crowdsourced thread;
      // enactPublishDecision carries this onto the published check's provenance.
      ingestSource: "submission",
      rating,
      summary,
      riskTier: verify.publish.risk_tier,
      decision: {
        autoPublish: true,
        reason: verify.publish.reason,
        publishMode: verify.publish.publish_mode,
        queuedForAsyncAudit: verify.publish.queued_for_async_audit,
        requiresHumanTap: verify.publish.requires_human_tap,
      },
      sampleRateAtQueueTime: verify.publish.queued_for_async_audit ? 1.0 : undefined,
    });
    // enactPublishDecision is fail-closed (kill switches / missing summary) and
    // may decline to publish — only report "published" when it actually did.
    if (enactment.kind === "published") {
      return { outcome: "published", checkId: check.id };
    }
    // Declined (kill switch / fail-closed): the check keeps its open lifecycle,
    // content already updated above. Report as a (content) update.
    return { outcome: "updated", checkId: check.id, lifecycle };
  }

  // Non-publish branch: progress the lifecycle to the hop's non-publish state
  // (preliminary/awaiting_sources/editor_review) when the lifecycle track is on,
  // and bump the activity clock. NEVER publishes. When the flag is off and the
  // item is not escalated, `nonPublishLifecycle` is null and the lifecycle column
  // is left unchanged, only the activity clock advances.
  if (nonPublishLifecycle !== null) {
    // ADR-0038 Wave 3 stance persistence (mirrors runSubmissionOrchestration):
    // a NON-named (`risk_tier !== 'C'`) PRELIMINARY carries the fresh AI draft
    // stance so the public feed shows it behind the "AI-grounded" caveat; any
    // other non-publish state (awaiting_sources / editor_review / a named 'C'
    // item) has its rating withheld (set null) — defence-in-depth against a
    // prior stance lingering on a row that re-verify moved to a protected state.
    const preliminaryDraftRating: Rating | null =
      nonPublishLifecycle === "preliminary" && verify.publish.risk_tier !== "C" ? rating : null;
    await args.db
      .update(schema.checks)
      .set({ lifecycleState: nonPublishLifecycle, rating: preliminaryDraftRating, lastActivityAt: now })
      .where(eq(schema.checks.id, check.id));
    return { outcome: "updated", checkId: check.id, lifecycle: nonPublishLifecycle };
  }
  return { outcome: "updated", checkId: check.id, lifecycle };
}
