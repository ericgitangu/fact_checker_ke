// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";
import { renderWithIntl } from "../test/render-with-intl";
import { StatusTracker } from "./status-tracker";

const opened: string[] = [];
class FakeEventSource {
  constructor(url: string) {
    opened.push(url);
  }
  close(): void {}
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  opened.length = 0;
});

describe("StatusTracker live updates", () => {
  it("subscribes with the token stored for this submission", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    sessionStorage.setItem("fck_events_token_sub-1", "cap.token");
    renderWithIntl(<StatusTracker submissionId="sub-1" initialStatus="received" />);
    expect(opened).toEqual(["/api/submissions/sub-1/events?token=cap.token"]);
  });
});
