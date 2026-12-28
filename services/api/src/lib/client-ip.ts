import { timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";

function header(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function matches(provided: string | undefined, expected: string): boolean {
  const a = Buffer.from(provided ?? "");
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Rate-limit key for the caller. Only the LAST X-Forwarded-For entry is
 * written by Cloud Run; earlier ones are caller-supplied. The web BFF's
 * `X-BFF-Client-IP` is believed only alongside the shared BFF secret.
 */
export function clientIp(request: FastifyRequest, bffSecret: string | null | undefined): string {
  const forwarded = header(request, "x-bff-client-ip")?.trim();
  if (bffSecret && forwarded && matches(header(request, "x-bff-proxy-secret"), bffSecret)) {
    return forwarded;
  }
  const last = header(request, "x-forwarded-for")?.split(",").pop()?.trim();
  return last || request.socket.remoteAddress || "unknown";
}
