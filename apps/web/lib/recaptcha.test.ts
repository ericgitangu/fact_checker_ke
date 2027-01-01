import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyRecaptcha } from "./recaptcha";

afterEach(() => vi.unstubAllEnvs());

describe("verifyRecaptcha without a secret", () => {
  it("refuses on a production deploy unless explicitly optional", async () => {
    vi.stubEnv("RECAPTCHA_SECRET_KEY", "");
    vi.stubEnv("VERCEL_ENV", "production");
    expect((await verifyRecaptcha("t")).ok).toBe(false);
    vi.stubEnv("RECAPTCHA_OPTIONAL", "true");
    expect((await verifyRecaptcha("t")).ok).toBe(true);
  });

  it("stays a no-op outside production", async () => {
    vi.stubEnv("RECAPTCHA_SECRET_KEY", "");
    vi.stubEnv("VERCEL_ENV", "preview");
    expect((await verifyRecaptcha("t")).ok).toBe(true);
  });
});

describe("verifyRecaptcha fail-closed logging", () => {
  it("logs the missing production secret once per process", async () => {
    vi.resetModules();
    const { verifyRecaptcha: fresh } = await import("./recaptcha");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("RECAPTCHA_SECRET_KEY", "");
    vi.stubEnv("VERCEL_ENV", "production");
    await fresh("t");
    await fresh("t");
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]![0]).toContain("RECAPTCHA_SECRET_KEY");
    error.mockRestore();
  });
});
