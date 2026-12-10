// @vitest-environment jsdom
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl/server", async () => {
  const mod = await import("../../../test/mock-next-intl-server");
  return mod.createNextIntlServerMock("en");
});
// Awaited inline by the page; irrelevant to the structured data under test.
vi.mock("../../../components/premium/premium-upsell", () => ({ PremiumUpsell: async () => null }));

const { default: CheckPage } = await import("./page");

afterEach(() => {
  vi.unstubAllGlobals();
});

const CHECK_ID = "22222222-2222-4222-8222-222222222222";
const SOURCE_ID = "33333333-3333-4333-8333-333333333333";

function publishedCheck(claimText: string) {
  const at = "2026-10-03T07:00:00.000Z";
  return {
    id: CHECK_ID,
    submissionId: "44444444-4444-4444-8444-444444444444",
    summary: "The published schedule shows a smaller change than claimed.",
    rating: "Misleading",
    isDraft: false,
    reviewedBy: null,
    createdAt: at,
    publishedAt: at,
    claims: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        checkId: CHECK_ID,
        text: claimText,
        claimType: "checkable",
        spanStart: null,
        spanEnd: null,
        namedPerson: false,
        attribution: "not_applicable",
        createdAt: at,
      },
    ],
    sources: [
      {
        id: SOURCE_ID,
        url: "https://example.com/schedule",
        title: "Official schedule",
        publisher: "Regulator",
        credibilityTier: "tier1_primary",
        retrievedAt: at,
      },
    ],
    calibratedConfidence: 0.97,
    whatWouldChangeThis: "A revised official schedule.",
    context: "The claim overstates the size of a real change.",
    evidence: [{ sourceId: SOURCE_ID, quote: "Official schedule" }],
    riskTier: "A",
  };
}

/** Runs the real page (real API client + schema + ClaimReview builder) and returns the JSON-LD tag's HTML. */
async function jsonLdMarkup(claimText: string): Promise<string> {
  vi.stubGlobal("fetch", async () => Response.json(publishedCheck(claimText)));
  const page = (await CheckPage({ params: Promise.resolve({ id: CHECK_ID }) })) as ReactElement<{
    children: ReactElement[];
  }>;
  return renderToStaticMarkup(page.props.children[0]);
}

describe("/checks/[id] ClaimReview JSON-LD", () => {
  it.each([
    ["an ordinary claim", "Fuel prices rose 10 percent this month."],
    ["a claim that tries to close the script tag", "x</script><script>alert(1)</script>"],
  ])("carries %s as data only, in exactly one script element", async (_label, claimText) => {
    const markup = await jsonLdMarkup(claimText);

    expect(markup.match(/<\/script/gi)).toHaveLength(1);
    const body = markup.slice(markup.indexOf(">") + 1, markup.lastIndexOf("</script>"));
    expect((JSON.parse(body) as { claimReviewed: string }).claimReviewed).toBe(claimText);
  });
});
