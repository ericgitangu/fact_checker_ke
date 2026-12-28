import type { FastifyInstance } from "fastify";
import { WaitlistSignupInputSchema } from "@fact-checker-ke/core";
import type { WaitlistRepository } from "../repositories/types.js";
import type { RateLimiter } from "../rate-limit.js";
import { clientIp } from "../lib/client-ip.js";

export async function waitlistRoutes(
  app: FastifyInstance,
  deps: {
    waitlist: WaitlistRepository;
    rateLimiter: RateLimiter;
    globalRateLimiter?: RateLimiter;
    bffProxySecret?: string | null;
  },
): Promise<void> {
  app.post("/v1/waitlist", async (request, reply) => {
    const allowed = await deps.rateLimiter.check(clientIp(request, deps.bffProxySecret));
    if (!allowed) {
      return reply.status(429).send({ error: "rate_limited", message: "Too many requests. Try again shortly." });
    }

    const parseResult = WaitlistSignupInputSchema.safeParse(request.body);
    if (!parseResult.success) {
      return reply.status(400).send({
        error: "validation_error",
        issues: parseResult.error.issues,
      });
    }

    if (deps.globalRateLimiter && !(await deps.globalRateLimiter.check("all"))) {
      return reply.status(429).send({ error: "rate_limited", message: "Too many requests. Try again later." });
    }

    const result = await deps.waitlist.join(parseResult.data);
    if (!result.ok) {
      return reply.status(500).send({ error: "internal", message: result.error.message });
    }

    const statusCode = result.value.status === "joined" ? 201 : 200;
    return reply.status(statusCode).send(result.value);
  });
}
