import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function upstreamUrlFor(requestUrl: string): Promise<string> {
  vi.stubEnv("API_BASE_URL", "http://api.test");
  const upstream = vi.fn(async (...args: Parameters<typeof fetch>) => new Response(`data: ${String(args[0])}\n\n`, { status: 200 }));
  vi.stubGlobal("fetch", upstream);
  await GET(new Request(requestUrl), { params: Promise.resolve({ id: "sub-1" }) });
  return String(upstream.mock.calls[0]![0]);
}

describe("SSE proxy", () => {
  it("forwards the capability token upstream", async () => {
    expect(await upstreamUrlFor("http://web.test/api/submissions/sub-1/events?token=a.b%2Bc")).toBe(
      "http://api.test/v1/submissions/sub-1/events?token=a.b%2Bc",
    );
  });

  it("adds no query when the client sent no token", async () => {
    expect(await upstreamUrlFor("http://web.test/api/submissions/sub-1/events")).toBe(
      "http://api.test/v1/submissions/sub-1/events",
    );
  });
});
