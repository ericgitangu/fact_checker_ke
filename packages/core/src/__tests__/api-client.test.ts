import { describe, it, expect } from "vitest";
import { ApiClient } from "../client/api-client.js";

describe("ApiClient.submit", () => {
  it("keeps the SSE capability token from the 202 body", async () => {
    const accepted = { id: "3f2b8c1e-5a7d-4f19-9c3a-1b2d4e6f8a90", eventsToken: "cap.token" };
    const client = new ApiClient({
      baseUrl: "http://api.test",
      fetchImpl: async () => new Response(JSON.stringify(accepted), { status: 202 }),
    });

    await expect(client.submit({ text: "Fuel prices will drop tomorrow" })).resolves.toEqual(accepted);
  });
});
