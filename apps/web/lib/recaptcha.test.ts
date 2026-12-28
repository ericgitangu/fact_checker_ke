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
