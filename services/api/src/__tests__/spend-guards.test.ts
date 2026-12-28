import { describe, it, expect } from "vitest";
import type { FastifyRequest } from "fastify";
import { clientIp } from "../lib/client-ip.js";
import { GuardedQuota, InMemoryDeviceQuotaGuard } from "../lib/device-quota.js";
import { pipelineForwardHeaders } from "../lib/publisher.js";
import { createWaitlistRateLimiter } from "../rate-limit.js";

const req = (headers: Record<string, string>) =>
  ({ headers, socket: { remoteAddress: "10.0.0.1" } }) as unknown as FastifyRequest;

describe("spend guards", () => {
  it("keys on the last X-Forwarded-For entry; BFF client IP needs the secret", () => {
    const headers = { "x-forwarded-for": "6.6.6.6, 2.2.2.2", "x-bff-client-ip": "3.3.3.3" };
    expect(clientIp(req(headers), "s")).toBe("2.2.2.2");
    expect(clientIp(req({ ...headers, "x-bff-proxy-secret": "s" }), "s")).toBe("3.3.3.3");
  });

  it("refuses unissued tokens and caps all devices together", async () => {
    const quota = new GuardedQuota(
      new InMemoryDeviceQuotaGuard(5),
      new InMemoryDeviceQuotaGuard(2),
      async (t) => t.startsWith("issued"),
    );
    expect(await quota.checkAndConsume("made-up")).toBe(false);
    expect(await quota.checkAndConsume("issued-1")).toBe(true);
    expect(await quota.checkAndConsume("issued-2")).toBe(true);
    expect(await quota.checkAndConsume("issued-3")).toBe(false);
  });

  it("fails closed in production without Upstash", async () => {
    const limiter = createWaitlistRateLimiter(
      { upstashRedisRestUrl: null, upstashRedisRestToken: null, isProduction: true },
      () => {},
    );
    expect(await limiter.check("ip")).toBe(false);
  });

  it("forwards the pipeline secret only to the pipeline origin", () => {
    const pipeline = { baseUrl: "https://p.example", secret: "s" };
    expect(pipelineForwardHeaders("https://p.example/hops/media-triage", pipeline)).toEqual({
      "Upstash-Forward-X-Internal-Secret": "s",
    });
    expect(pipelineForwardHeaders("https://p.example.evil/x", pipeline)).toEqual({});
  });
});
