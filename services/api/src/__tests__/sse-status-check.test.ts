import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import type { Database } from "@fact-checker-ke/db";
import type { SubmissionStatus } from "@fact-checker-ke/core";
import { sseRoutes } from "../routes/sse.js";
import { InMemoryPubSub } from "../lib/pubsub.js";
import { InMemoryConcurrencyGuard } from "../lib/concurrency-guard.js";
import { signCapabilityToken } from "../lib/device-token.js";

const SECRET = "test-sse-secret";
const ID = "3f2b8c1e-5a7d-4f19-9c3a-1b2d4e6f8a90";

/** Streams one submission whose stored status follows `reads`, never publishing. */
async function stream(reads: Array<SubmissionStatus | Error>): Promise<{ body: string; tookMs: number }> {
  let call = 0;
  const limit = async () => {
    const next = reads[Math.min(call++, reads.length - 1)]!;
    if (next instanceof Error) throw next;
    return [{ status: next, updatedAt: new Date("2026-01-01T00:00:00.000Z") }];
  };
  const db = { select: () => ({ from: () => ({ where: () => ({ limit }) }) }) } as unknown as Database; // only the chain the route uses

  const app = Fastify();
  await app.register(async (scope) =>
    sseRoutes(scope, {
      db,
      pubsub: new InMemoryPubSub(),
      capabilityTokenSecret: SECRET,
      deviceGuard: new InMemoryConcurrencyGuard(2),
      ipGuard: new InMemoryConcurrencyGuard(50),
      statusCheckMs: 10,
      maxDurationMs: 2_000,
      heartbeatMs: 50_000,
    }),
  );
  const token = await signCapabilityToken(SECRET, ID, 90);
  const startedAt = Date.now();
  const res = await app.inject({ method: "GET", url: `/v1/submissions/${ID}/events?token=${token}` });
  await app.close();
  return { body: res.body, tookMs: Date.now() - startedAt };
}

const statuses = (body: string): string[] => [...body.matchAll(/"status":"(\w+)"/g)].map((m) => m[1]!);

describe("SSE status re-check", () => {
  it("sends each unpublished status change once and closes on a terminal one", async () => {
    const { body, tookMs } = await stream(["received", "received", "analyzing", "analyzing", "ready"]);
    expect(statuses(body)).toEqual(["received", "analyzing", "ready"]);
    expect(tookMs).toBeLessThan(1_500);
  });

  it("keeps the stream open when a status read fails", async () => {
    const { body } = await stream(["received", new Error("connection reset"), "ready"]);
    expect(statuses(body)).toEqual(["received", "ready"]);
  });
});

describe("SSE per-IP stream cap", () => {
  it("counts the viewer the web proxy names, not the proxy's own address", async () => {
    const keys: string[] = [];
    const app = Fastify();
    await app.register(async (scope) =>
      sseRoutes(scope, {
        db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) } as unknown as Database,
        pubsub: new InMemoryPubSub(),
        capabilityTokenSecret: SECRET,
        bffProxySecret: "proxy-secret",
        deviceGuard: new InMemoryConcurrencyGuard(2),
        ipGuard: { acquire: async (key: string) => (keys.push(key), true), release: async () => {} },
      }),
    );
    const token = await signCapabilityToken(SECRET, ID, 90);
    await app.inject({
      method: "GET",
      url: `/v1/submissions/${ID}/events?token=${token}`,
      headers: { "x-bff-proxy-secret": "proxy-secret", "x-bff-client-ip": "203.0.113.7" },
    });
    await app.close();
    expect(keys).toEqual(["203.0.113.7"]);
  });
});
