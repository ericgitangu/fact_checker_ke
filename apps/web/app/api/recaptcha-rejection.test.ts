import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../auth", () => ({ auth: async () => ({ user: { email: "reader@example.test" } }) }));

const { POST: submissions } = await import("./submissions/route");
const { POST: waitlist } = await import("./waitlist/route");
const { POST: checkSources } = await import("./checks/[id]/sources/route");
const { POST: submissionSources } = await import("./submissions/[id]/sources/route");

const request = (body: unknown): Request =>
  new Request("http://web.test/api", { method: "POST", body: JSON.stringify(body) });
const context = { params: Promise.resolve({ id: "x" }) };

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("reCAPTCHA rejection is observable", () => {
  it.each([
    ["submissions", () => submissions(request({}))],
    ["waitlist", () => waitlist(request({ email: "reader@example.test" }))],
    ["check sources", () => checkSources(request({}), context)],
    ["submission sources", () => submissionSources(request({}), context)],
  ])("%s: 400 carries the reason and it is logged", async (_name, call) => {
    vi.stubEnv("RECAPTCHA_SECRET_KEY", "");
    vi.stubEnv("VERCEL_ENV", "production");

    const res = await call();

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "recaptcha_failed", reason: "recaptcha_not_configured" });
    expect(warn).toHaveBeenCalledWith("[recaptcha] rejected", {
      reason: "recaptcha_not_configured",
      score: null,
      action: null,
    });
  });
});

describe("submission validation rejection is observable", () => {
  it("logs issue paths and codes, never the submitted values", async () => {
    vi.stubEnv("RECAPTCHA_SECRET_KEY", "");
    vi.stubEnv("VERCEL_ENV", "preview");

    const res = await submissions(request({ url: "not-a-url-secret" }));

    expect(res.status).toBe(400);
    const call = warn.mock.calls.find((args: unknown[]) => args[0] === "[submissions] validation_error");
    expect(call?.[1]).toEqual({ issues: expect.arrayContaining([expect.objectContaining({ path: "url" })]) });
    expect(JSON.stringify(call)).not.toContain("not-a-url-secret");
  });
});
