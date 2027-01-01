import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { createElement } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { useTheme } from "./use-theme";

function mockMatchMedia(matches: boolean): void {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

describe("useTheme", () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    mockMatchMedia(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("defaults to the system theme (light) and sets data-theme on <html>", () => {
    const { result } = renderHook(() => useTheme());
    expect(result.current[0]).toBe("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });

  it("defaults to dark when the OS prefers dark and nothing is stored", () => {
    mockMatchMedia(true);
    const { result } = renderHook(() => useTheme());
    expect(result.current[0]).toBe("dark");
  });

  it("toggle() flips the theme and persists the choice to localStorage", () => {
    const { result } = renderHook(() => useTheme());
    act(() => {
      result.current[1]();
    });
    expect(result.current[0]).toBe("dark");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(window.localStorage.getItem("fck-theme")).toBe("dark");
  });

  it("reads a previously stored theme over the system preference", () => {
    window.localStorage.setItem("fck-theme", "dark");
    mockMatchMedia(false);
    const { result } = renderHook(() => useTheme());
    expect(result.current[0]).toBe("dark");
  });

  it("hydrates without a mismatch when the browser's theme differs from the server's", async () => {
    const Probe = (): React.JSX.Element => createElement("span", null, useTheme()[0]);
    // The server has no theme to read, so it renders the light default.
    const container = document.createElement("div");
    container.innerHTML = renderToString(createElement(Probe));
    document.body.append(container);

    // The browser prefers dark, and the pre-paint script has already said so.
    mockMatchMedia(true);
    document.documentElement.setAttribute("data-theme", "dark");
    const applied: Array<string | null> = [];
    const setAttribute = document.documentElement.setAttribute.bind(document.documentElement);
    vi.spyOn(document.documentElement, "setAttribute").mockImplementation((name, value) => {
      applied.push(value);
      setAttribute(name, value);
    });
    const onRecoverableError = vi.fn();

    const root = await act(async () => hydrateRoot(container, createElement(Probe), { onRecoverableError }));

    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(container.textContent).toBe("dark");
    expect(applied).not.toContain("light");
    act(() => root.unmount());
    container.remove();
  });
});
