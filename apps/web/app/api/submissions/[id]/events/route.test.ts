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

  it("passes the viewer's IP on, so the API's stream cap is per viewer", async () => {
    vi.stubEnv("BFF_PROXY_SECRET", "proxy-secret");
    const upstream = vi.fn<typeof fetch>(async () => new Response("data: {}\n\n"));
    vi.stubGlobal("fetch", upstream);
    await GET(new Request("http://web.test/api/submissions/sub-1/events", { headers: { "x-real-ip": "203.0.113.7" } }), {
      params: Promise.resolve({ id: "sub-1" }),
    });
    expect(upstream.mock.calls[0]![1]?.headers).toMatchObject({
      "x-bff-proxy-secret": "proxy-secret",
      "x-bff-client-ip": "203.0.113.7",
    });
  });

  it("adds no query when the client sent no token", async () => {
    expect(await upstreamUrlFor("http://web.test/api/submissions/sub-1/events")).toBe(
      "http://api.test/v1/submissions/sub-1/events",
    );
  });
});
