import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WordPractice } from "@/components/entertainment/word-practice";
import { setEntertainmentPreferences } from "@/hooks/use-entertainment-preferences";
import type { SpeechPlayer } from "@/hooks/use-speech-player";
import { requestWordIllustration } from "@/lib/api/word-illustration-service";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/lib/api/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/api/api-client")>()),
  requestApi: api,
}));

const image =
  "data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
const ready = {
  status: "ready",
  image_data_url: image,
  retry_after_seconds: null,
};
const pending = {
  status: "pending",
  image_data_url: null,
  retry_after_seconds: 3,
};
const speech = {
  play: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn(),
} as unknown as SpeechPlayer;

function round(id = "a", picture = false) {
  return (
    <WordPractice
      childId={id}
      words={["cầu", "nghiêng"]}
      pictures={
        picture
          ? [
              {
                word: "cầu",
                count: 1,
                sprite_key: "art_1f309",
                color_hex: "#1F8A4C",
                color_stroke_hex: "#11522C",
                color_light_hex: "#73DC9D",
                illustration: {
                  subject: "🌉",
                  companion: null,
                  effect: "still",
                },
              },
            ]
          : undefined
      }
      speech={speech}
      onExit={vi.fn()}
    />
  );
}

function cueImage() {
  return screen.getByTestId("practice-cue").querySelector("img");
}

describe("Reviewed word art", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    api.mockReset();
    setEntertainmentPreferences({ autoPlayFlow: false, calmSound: false });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it("keeps choices live and checks pending at the server's cadence, without a prompt or book id", async () => {
    api.mockResolvedValueOnce(pending).mockResolvedValueOnce(ready);
    render(round());
    expect(screen.getByTestId("practice-choices")).toHaveTextContent("cầu");
    await act(() => vi.advanceTimersByTimeAsync(2999));
    expect(api).toHaveBeenCalledTimes(1);
    expect(api.mock.calls[0][0]).toBe("/games/word-illustrations");
    expect(api.mock.calls[0][3].body).toEqual({ child_id: "a", word: "cầu" });
    expect(cueImage()).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(cueImage()).toHaveAttribute("src", image);
    expect(cueImage()).toHaveAttribute("alt", "");
    expect(screen.getByTestId("practice-cue")).not.toHaveTextContent("cầu");
    expect(speech.play).not.toHaveBeenCalled();
  });

  it("reveals one extra letter after a quiet pause without giving away the answer", async () => {
    api.mockResolvedValue({ status: "unavailable" });
    setEntertainmentPreferences({ calmSound: false, autoPlayFlow: true });
    render(round());
    expect(screen.getByTestId("practice-cue")).toHaveTextContent("c••");
    await act(() => vi.advanceTimersByTimeAsync(10000));
    expect(screen.getByTestId("practice-cue")).toHaveTextContent("cầ•");
    expect(speech.play).not.toHaveBeenCalled();
    expect(screen.getByTestId("practice-choices")).toBeVisible();
  });

  it("uses available local pictures without starting a provider job", async () => {
    render(round("a", true));
    await act(() => vi.advanceTimersByTimeAsync(15000));
    expect(api).not.toHaveBeenCalled();
  });

  it("never transfers an image to another profile or renders a late response after changing words", async () => {
    const slow = Promise.withResolvers<typeof ready>();
    api
      .mockResolvedValueOnce(ready)
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValue({ status: "unavailable" });
    const { rerender } = render(round());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(cueImage()).toBeTruthy();
    rerender(round("b"));
    expect(cueImage()).toBeNull();
    const signal = api.mock.calls[1][2] as AbortSignal;
    fireEvent.click(
      within(screen.getByTestId("practice-choices")).getByRole("button", {
        name: "cầu",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Từ tiếp theo" }));
    expect(signal.aborted).toBe(true);
    await act(async () => slow.resolve(ready));
    expect(cueImage()).toBeNull();
    expect(api.mock.calls.at(-1)?.[3].body).toEqual({
      child_id: "b",
      word: "nghiêng",
    });
  });

  it("stops polling when hidden, checks again on return and clears the picture on leave", async () => {
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    api.mockResolvedValueOnce(pending).mockResolvedValueOnce(ready);
    const { unmount } = render(round());
    await act(() => vi.advanceTimersByTimeAsync(1));
    visibility.mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    await act(() => vi.advanceTimersByTimeAsync(12000));
    expect(api).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(cueImage()).toBeTruthy();
    visibility.mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    expect(cueImage()).toBeNull();
    unmount();
    expect(api.mock.calls[1][2].aborted).toBe(true);
  });

  it("covers a slow review, then revalidates the final picture when the tab returns", async () => {
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    api.mockImplementation(async () =>
      api.mock.calls.length >= 14
        ? ready
        : { ...pending, retry_after_seconds: 5 },
    );
    render(round());
    await act(() => vi.advanceTimersByTimeAsync(240000));
    expect(cueImage()).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(90000));
    expect(cueImage()).toBeTruthy();
    visibility.mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    expect(cueImage()).toBeNull();
    visibility.mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(api).toHaveBeenCalledTimes(15);
    expect(cueImage()).toBeTruthy();
  });

  it("caps requests, degrades to the word cue, and never waits for art to accept an answer", async () => {
    api.mockResolvedValue(pending);
    render(round());
    await act(() => vi.advanceTimersByTimeAsync(360000));
    expect(api.mock.calls.length).toBeGreaterThan(1);
    expect(api.mock.calls.length).toBeLessThanOrEqual(14);
    const total = api.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(300000));
    expect(api).toHaveBeenCalledTimes(total);
    fireEvent.click(
      within(screen.getByTestId("practice-choices")).getByRole("button", {
        name: "cầu",
      }),
    );
    expect(screen.getByTestId("practice-cue")).toHaveTextContent("cầu");
  });

  it("rejects arbitrary URLs, mismatched states, fake or oversized WebP payloads", async () => {
    api.mockResolvedValue(ready);
    await requestWordIllustration("a", "cầu");
    const schema = api.mock.calls[0][1];
    expect(schema.safeParse(ready).success).toBe(true);
    expect(schema.safeParse(pending).success).toBe(true);
    expect(
      schema.safeParse({
        status: "unavailable",
        image_data_url: null,
        retry_after_seconds: null,
      }).success,
    ).toBe(true);
    for (const bad of [
      { status: "ready" },
      { ...ready, image_data_url: "https://example.invalid/demo.webp" },
      { ...ready, image_data_url: "data:image/webp;base64,AAAA" },
      { ...ready, image_data_url: image + "!!" },
      { ...ready, image_data_url: image + "A".repeat(132000) },
      { ...pending, image_data_url: image },
      { ...pending, retry_after_seconds: 0 },
      { ...ready, status: "unavailable" },
    ])
      expect(schema.safeParse(bad).success).toBe(false);
  });
});
