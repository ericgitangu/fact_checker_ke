import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, schema, type Database } from "@fact-checker-ke/db";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { resolveConfig } from "../config.js";
import type { SignatureVerifier } from "../lib/internal-auth.js";
import { QSTASH_RETRIES } from "../lib/publisher.js";
import { requireIntegrationDatabaseUrl } from "./integration-env.js";

/**
 * A hop that keeps failing (the provider rejects the key, say) must end in a
 * visible `failed` submission once QStash has no delivery left.
 *
 * Real route and real Postgres; only the pipeline is a stub, answering each hop
 * with the status under test.
 */
const connectionString = requireIntegrationDatabaseUrl();

const ORG_ID = "00000000-0000-0000-0000-000000000001";
const allowAll: SignatureVerifier = { verify: async () => true };

describe.skipIf(!connectionString)("orchestration failure (real route, real DB, stub pipeline)", () => {
  let db: Database;
  let close: () => Promise<void>;
  let app: FastifyInstance;
  let pipeline: Server;
  let failingHop: "/hops/analyze" | "/hops/verify" = "/hops/analyze";

  beforeAll(async () => {
    const created = createDb(connectionString as string);
    db = created.db;
    close = created.close;

    pipeline = createServer((request, response) => {
      request.resume();
      if (request.url === failingHop) {
        response.writeHead(422, { "content-type": "application/json" });
        response.end(JSON.stringify({ detail: "Anthropic API call failed" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          language: "en",
          translation_en: "claim",
          claims: [
            { text: `claim ${randomUUID()}`, claim_type: "checkable", sampled_for_editor_review: false, named_person: false },
          ],
          attribution: null,
          needs_quote: false,
        }),
      );
    });
    await new Promise<void>((resolve) => pipeline.listen(0, "127.0.0.1", resolve));
    const { port } = pipeline.address() as AddressInfo; // listening on TCP, so never a string

    app = await buildApp({
      logger: false,
      signatureVerifier: allowAll,
      config: resolveConfig({
        DATABASE_URL: connectionString as string,
        PIPELINE_BASE_URL: `http://127.0.0.1:${port}`,
      }),
    });
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => pipeline.close(() => resolve()));
    await close?.();
  });

  async function newSubmission(): Promise<{ id: string; event: Record<string, unknown> }> {
    const id = randomUUID();
    await db
      .insert(schema.submissions)
      .values({ id, orgId: ORG_ID, url: null, text: "a claim", submittedBy: null, ingestSource: "submission" });
    const event = {
      event_id: randomUUID(),
      occurred_at: new Date().toISOString(),
      submission_id: id,
      org_id: ORG_ID,
      event_type: "submission.received",
      schema_version: "v1",
      payload: {
        url: null,
        text: "a claim",
        submitted_by: null,
        quote: null,
        timestamp_sec: null,
        ingest_source: "submission",
        engagement: null,
        virality_score: null,
      },
    };
    return { id, event };
  }

  async function deliver(event: Record<string, unknown>, retried: number) {
    return app.inject({
      method: "POST",
      url: "/internal/hops/orchestrate",
      headers: { "upstash-retried": String(retried) },
      payload: event,
    });
  }

  async function statusOf(id: string): Promise<string | undefined> {
    const [row] = await db.select().from(schema.submissions).where(eq(schema.submissions.id, id));
    return row?.status;
  }

  it.each([
    ["/hops/analyze", "analyzing"],
    ["/hops/verify", "verifying"],
  ] as const)("keeps %s retryable, then fails the submission on the last delivery", async (hop, inFlight) => {
    failingHop = hop;
    const { id, event } = await newSubmission();

    for (let retried = 0; retried < QSTASH_RETRIES; retried += 1) {
      expect((await deliver(event, retried)).statusCode).toBe(500);
      expect(await statusOf(id)).toBe(inFlight);
    }

    expect((await deliver(event, QSTASH_RETRIES)).statusCode).toBe(500);
    expect(await statusOf(id)).toBe("failed");
  });
});
