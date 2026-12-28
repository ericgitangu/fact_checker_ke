import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { EditorQueueItem } from "@fact-checker-ke/core";
import { createDb, schema, type Database } from "@fact-checker-ke/db";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { resolveConfig } from "../config.js";
import { AuthService } from "../lib/auth/service.js";
import { hotp } from "../lib/auth/totp.js";
import type { SignatureVerifier } from "../lib/internal-auth.js";
import { setAutonomousPublishKillSwitch } from "../lib/publish-kill-switch.js";
import { setFetchEngineKillSwitch } from "../lib/fetch-kill-switch.js";
import { runSubmissionOrchestration } from "../lib/submission-orchestrator.js";
import { requireIntegrationDatabaseUrl } from "./integration-env.js";

/**
 * The human review gate: a claim that names a person, or whose confidence is
 * below the publish bar, is never auto-published and appears in the editor
 * queue.
 *
 * Real path: POST /internal/hops/orchestrate (and /reverify) -> a real spawned
 * services/pipeline (deterministic fake LLM, no vendor keys) -> real Postgres
 * -> GET /v1/editor/queue behind a real editor login. The app config comes from
 * `resolveConfig` with NO feature flag set, i.e. the default configuration.
 * The few stubbed-pipeline cases cover responses the real pipeline's fake
 * cannot be made to produce.
 */
const connectionString = requireIntegrationDatabaseUrl();

const PIPELINE_PORT = 8741;
const PIPELINE_BASE_URL = `http://127.0.0.1:${PIPELINE_PORT}`;
const ORG_ID = "00000000-0000-0000-0000-000000000001";
const allowAll: SignatureVerifier = { verify: async () => true };

// Markers understood by app/fakes/fake_llm_client.py.
const ABOVE_BAR = "AUTO_PUBLISH_FIXTURE_HIGH_CONFIDENCE"; // confidence 0.97: clears Tier A, not Tier B
const ABOVE_NAMED_BAR = "REVERIFY_CLEARS_FIXTURE_HIGH_CONFIDENCE"; // confidence 0.99: clears every tier
const NAMED = "NAMED_PERSON_FIXTURE";
const UNSCREENED = "PERSON_SCREEN_UNANSWERED"; // the model omits `named_person`

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function totpCode(secret: string, stepOffset: number): string {
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of secret.toUpperCase()) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return hotp(Buffer.from(bytes), Math.floor(Date.now() / 1000 / 30) + stepOffset);
}

async function waitForHealthy(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`pipeline did not become healthy at ${url} within ${timeoutMs}ms`);
}

function receivedEvent(submissionId: string, text: string) {
  return {
    event_id: randomUUID(),
    occurred_at: new Date().toISOString(),
    submission_id: submissionId,
    org_id: ORG_ID,
    event_type: "submission.received" as const,
    schema_version: "v1" as const,
    payload: {
      url: null,
      text,
      submitted_by: null,
      quote: null,
      timestamp_sec: null,
      ingest_source: "submission" as const,
      engagement: null,
      virality_score: null,
    },
  };
}

describe.skipIf(!connectionString)("human review gate (real routes, real pipeline, real DB)", () => {
  let db: Database;
  let close: () => Promise<void>;
  let pipelineProcess: ChildProcess;
  let defaultApp: FastifyInstance;
  let threadsApp: FastifyInstance;
  let editorToken: string;

  function appFor(env: Record<string, string>): Promise<FastifyInstance> {
    return buildApp({
      logger: false,
      signatureVerifier: allowAll,
      config: resolveConfig({ DATABASE_URL: connectionString as string, PIPELINE_BASE_URL, ...env }),
    });
  }

  beforeAll(async () => {
    const created = createDb(connectionString as string);
    db = created.db;
    close = created.close;

    const [admin] = await db
      .insert(schema.users)
      .values({ email: `review-gate-admin-${randomUUID()}@example.test`, passwordHash: "x", role: "admin" })
      .returning();
    // Both switches are seeded frozen; unfreeze so "not published" below is the
    // review gate's doing, never the kill switch's.
    await setAutonomousPublishKillSwitch(db, { actorId: admin!.id, enabled: false });
    await setFetchEngineKillSwitch(db, { actorId: admin!.id, enabled: false });

    const auth = new AuthService(db);
    const email = `review-gate-editor-${randomUUID()}@example.test`;
    const password = "demo-editor-password-123";
    const registered = await auth.register(email, password);
    if (!registered.ok) throw new Error("setup failed: register");
    const enrolled = await auth.enrollTotp(registered.value.id);
    if (!enrolled.ok) throw new Error("setup failed: enrol");
    const verified = await auth.verifyTotpEnrollment(registered.value.id, totpCode(enrolled.value.secret, 0));
    if (!verified.ok) throw new Error("setup failed: verify");
    const grant = await auth.grantRole({ id: admin!.id, role: "admin" }, registered.value.id, "editor");
    if (!grant.ok) throw new Error("setup failed: grant");
    const login = await auth.login(email, password, totpCode(enrolled.value.secret, 1));
    if (!login.ok) throw new Error("setup failed: login");
    editorToken = login.value.token;

    pipelineProcess = spawn("uv", ["run", "uvicorn", "app.main:app", "--port", String(PIPELINE_PORT), "--host", "127.0.0.1"], {
      cwd: new URL("../../../pipeline", import.meta.url).pathname,
      // Hop behaviour is under test here, not caller auth (see pipeline test_caller_guard.py).
      env: { ...process.env, ANTHROPIC_API_KEY: "", PIPELINE_ALLOW_UNAUTHENTICATED: "true" },
      stdio: "pipe",
    });
    await waitForHealthy(PIPELINE_BASE_URL);

    defaultApp = await appFor({});
    threadsApp = await appFor({ FEATURE_PRELIMINARY_THREADS: "true" });
  }, 60_000);

  afterAll(async () => {
    await defaultApp?.close();
    await threadsApp?.close();
    pipelineProcess?.kill();
    await close();
  });

  async function newSubmission(text: string): Promise<string> {
    const id = randomUUID();
    await db.insert(schema.submissions).values({ id, orgId: ORG_ID, url: null, text, submittedBy: null, ingestSource: "submission" });
    return id;
  }

  async function checkFor(submissionId: string) {
    const [check] = await db.select().from(schema.checks).where(eq(schema.checks.submissionId, submissionId));
    if (!check) throw new Error(`no check for submission ${submissionId}`);
    return check;
  }

  async function orchestrate(app: FastifyInstance, text: string) {
    const submissionId = await newSubmission(text);
    const res = await app.inject({ method: "POST", url: "/internal/hops/orchestrate", payload: receivedEvent(submissionId, text) });
    expect(res.statusCode).toBe(200);
    return { submissionId, check: await checkFor(submissionId) };
  }

  async function editorQueueItem(checkId: string): Promise<EditorQueueItem | undefined> {
    const res = await defaultApp.inject({ method: "GET", url: "/v1/editor/queue", headers: { authorization: `Bearer ${editorToken}` } });
    expect(res.statusCode).toBe(200);
    return (res.json() as { items: EditorQueueItem[] }).items.find((item) => item.checkId === checkId);
  }

  const claim = (...markers: string[]) => `${markers.join(" ")} fuel prices rose 10 percent this month (run ${randomUUID()})`;

  describe("first pass, default configuration", () => {
    it("still auto-publishes a claim that names nobody and clears the bar, and does not queue it", async () => {
      const { check } = await orchestrate(defaultApp, claim(ABOVE_BAR));

      expect(check.publishedAt).not.toBeNull();
      expect(check.lifecycleState).toBe("published");
      expect(await editorQueueItem(check.id)).toBeUndefined();
    });

    it.each([
      ["names a person and clears even the highest bar", claim(NAMED, ABOVE_NAMED_BAR)],
      ["names a person and is below the bar", claim(NAMED, ABOVE_BAR)],
    ])("holds and queues a claim that %s", async (_label, text) => {
      const { check } = await orchestrate(defaultApp, text);

      expect(check.publishedAt).toBeNull();
      expect(check.isDraft).toBe(true);
      expect(check.lifecycleState).toBe("editor_review");
      expect(check.rating).toBeNull();
      const item = await editorQueueItem(check.id);
      expect(item?.namedPersonClaims.map((c) => c.text)).toEqual([text]);

      const publicRead = await defaultApp.inject({ method: "GET", url: `/v1/checks/${check.id}` });
      expect((publicRead.json() as { rating: unknown }).rating).toBeNull();
    });

    it("holds and queues a claim below the bar that names nobody", async () => {
      const { check } = await orchestrate(defaultApp, claim());

      expect(check.publishedAt).toBeNull();
      expect(check.lifecycleState).toBe("editor_review");
      const item = await editorQueueItem(check.id);
      expect(item).toBeDefined();
      expect(item!.namedPersonClaims).toEqual([]);
    });

    it("fails closed: holds an above-bar claim when the model does not answer the named-person question", async () => {
      const { check } = await orchestrate(defaultApp, claim(UNSCREENED, ABOVE_NAMED_BAR));

      expect(check.publishedAt).toBeNull();
      expect(check.lifecycleState).toBe("editor_review");
      expect((await editorQueueItem(check.id))?.namedPersonClaims).toHaveLength(1);
    });
  });

  describe("first pass, FEATURE_PRELIMINARY_THREADS on", () => {
    it("keeps a below-bar claim as a preliminary thread AND queues it for the editor", async () => {
      const { check } = await orchestrate(threadsApp, claim());

      expect(check.publishedAt).toBeNull();
      expect(["preliminary", "awaiting_sources"]).toContain(check.lifecycleState);
      expect(await editorQueueItem(check.id)).toBeDefined();
    });

    it("never makes a below-bar named-person claim a public thread", async () => {
      const { check } = await orchestrate(threadsApp, claim(NAMED, ABOVE_BAR));

      expect(check.publishedAt).toBeNull();
      expect(check.lifecycleState).toBe("editor_review");
      expect(check.rating).toBeNull();
      expect(await editorQueueItem(check.id)).toBeDefined();
    });
  });

  describe("pipeline responses the API must not trust (stubbed pipeline)", () => {
    function stubPipeline(args: {
      namedPerson?: boolean;
      rating?: string | null;
      lifecycle?: string;
    }): typeof fetch {
      return (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.endsWith("/hops/analyze")) {
          const claimRow = { text: `stubbed claim ${randomUUID()}`, claim_type: "checkable", sampled_for_editor_review: false };
          return Response.json({
            language: "en",
            translation_en: "x",
            claims: [args.namedPerson === undefined ? claimRow : { ...claimRow, named_person: args.namedPerson }],
            attribution: null,
            needs_quote: false,
          });
        }
        return Response.json({
          verdict: {
            rating: args.rating === undefined ? "False" : args.rating,
            rationale: "The record does not support this.",
            confidence: 0.995,
            what_would_change_this: "A primary source.",
            context: "What the record shows.",
          },
          rejected: false,
          rejection_reason: null,
          reused_existing_check: false,
          evidence: [
            { url: "https://nation.africa/story", title: "Nation", publisher: "nation.africa", credibility_tier: "tier2_established_media", quote: "A quote.", published_at: null },
          ],
          publish: {
            risk_tier: "A",
            auto_publish: true,
            reason: "cleared band",
            publish_mode: "plain_caveat",
            queued_for_async_audit: false,
            requires_human_tap: false,
            lifecycle: args.lifecycle ?? "published",
          },
        });
      }) as unknown as typeof fetch;
    }

    async function run(fetchImpl: typeof fetch) {
      const submissionId = await newSubmission("stubbed");
      const outcome = await runSubmissionOrchestration({
        db,
        pipelineBaseUrl: "http://pipeline.invalid",
        event: receivedEvent(submissionId, "stubbed"),
        fetchImpl,
      });
      const [submission] = await db.select().from(schema.submissions).where(eq(schema.submissions.id, submissionId));
      return { outcome, submission: submission!, check: await checkFor(submissionId) };
    }

    it.each([
      ["an analyze response with no named-person field", { namedPerson: undefined }],
      ["a hop that says editor_review while the preliminary-threads flag is off", { namedPerson: false, lifecycle: "editor_review" }],
    ])("holds and queues on %s, even with auto_publish=true", async (_label, args) => {
      const { check } = await run(stubPipeline(args));

      expect(check.publishedAt).toBeNull();
      expect(check.lifecycleState).toBe("editor_review");
      expect(await editorQueueItem(check.id)).toBeDefined();
    });

    it("queues an unrated named-person draft instead of marking the submission failed", async () => {
      const { outcome, submission, check } = await run(stubPipeline({ namedPerson: true, rating: null }));

      expect(outcome.kind).toBe("check_created");
      expect(submission.status).not.toBe("failed");
      expect(check.publishedAt).toBeNull();
      expect(await editorQueueItem(check.id)).toBeDefined();
    });
  });

  describe("crowdsourced re-verify (real pipeline)", () => {
    async function seedThread(args: { lifecycleState: "preliminary" | "editor_review"; namedPerson: boolean | null }) {
      const submissionId = await newSubmission("an open thread");
      const [check] = await db
        .insert(schema.checks)
        .values({
          submissionId,
          orgId: ORG_ID,
          summary: "Preliminary: awaiting corroborating sources.",
          isDraft: true,
          publishedAt: null,
          lifecycleState: args.lifecycleState,
          lastActivityAt: new Date(),
        })
        .returning();
      // `null` = a row written before the gate existed: nobody screened it.
      if (args.namedPerson !== null) {
        await db.insert(schema.claims).values({
          orgId: ORG_ID,
          checkId: check!.id,
          text: "an open thread",
          claimType: "checkable",
          namedPerson: args.namedPerson,
        });
      }
      return { submissionId, checkId: check!.id };
    }

    async function reverify(app: FastifyInstance, submissionId: string) {
      const res = await app.inject({
        method: "POST",
        url: "/internal/hops/reverify",
        payload: {
          submission_id: submissionId,
          org_id: ORG_ID,
          claim_text: claim(ABOVE_NAMED_BAR),
          language: "en",
          injected_docs: [1, 2].map((i) => ({
            url: `https://nation.africa/story-${i}`,
            title: "nation.africa",
            text: "Reader-submitted corroboration of the reported figure from an established outlet.",
          })),
        },
      });
      expect(res.statusCode).toBe(200);
      return checkFor(submissionId);
    }

    it("still publishes a screened, nobody-named thread that now clears the bar", async () => {
      const { submissionId } = await seedThread({ lifecycleState: "preliminary", namedPerson: false });

      const check = await reverify(threadsApp, submissionId);

      expect(check.publishedAt).not.toBeNull();
    });

    it.each([
      ["a named-person thread", { lifecycleState: "preliminary", namedPerson: true } as const],
      ["a thread that was never screened for named people", { lifecycleState: "preliminary", namedPerson: null } as const],
      ["an item already waiting for an editor", { lifecycleState: "editor_review", namedPerson: false } as const],
    ])("does not publish %s, and leaves it in the queue", async (_label, seed) => {
      for (const app of [defaultApp, threadsApp]) {
        const { submissionId, checkId } = await seedThread(seed);

        const check = await reverify(app, submissionId);

        expect(check.publishedAt).toBeNull();
        expect(check.lifecycleState).toBe("editor_review");
        expect(await editorQueueItem(checkId)).toBeDefined();
      }
    });
  });
});
