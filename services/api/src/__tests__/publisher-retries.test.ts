import { describe, expect, it, vi } from "vitest";

const publishJSON = vi.fn().mockResolvedValue({ messageId: "m-1" });
vi.mock("@upstash/qstash", () => ({
  Client: class {
    publishJSON = publishJSON;
  },
}));

const { QStashPublisher, QSTASH_RETRIES } = await import("../lib/publisher.js");

describe("QStashPublisher", () => {
  it("sets the retry count the consumer uses to recognise the last delivery", async () => {
    await new QStashPublisher("token").publish({ url: "http://x", body: {}, deduplicationId: "d" });

    expect(publishJSON).toHaveBeenCalledWith(expect.objectContaining({ retries: QSTASH_RETRIES }));
    expect(QSTASH_RETRIES).toBe(3);
  });
});
