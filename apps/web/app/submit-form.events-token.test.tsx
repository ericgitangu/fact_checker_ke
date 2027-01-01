// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithIntl } from "../test/render-with-intl";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
}));

const { SubmitForm } = await import("./submit-form");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe("SubmitForm accepted submission", () => {
  it("stores the events token before navigating to the tracker", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ id: "sub-9", eventsToken: "cap.token" }), { status: 202 })),
    );
    renderWithIntl(<SubmitForm />);
    const input = screen.getByLabelText(/paste a link or type a claim/i);
    fireEvent.change(input, { target: { value: "Fuel prices will drop tomorrow" } });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() => expect(push).toHaveBeenCalledWith("/submissions/sub-9"));
    expect(sessionStorage.getItem("fck_events_token_sub-9")).toBe("cap.token");
  });
});
