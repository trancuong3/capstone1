import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  StoryWordIcon,
  useStoryPractice,
} from "@/components/entertainment/story-practice";

const { recommendations, lookup } = vi.hoisted(() => ({
  recommendations: vi.fn(),
  lookup: vi.fn(),
}));
vi.mock("@/lib/api/adaptive-learning-service", () => ({
  createAdaptiveLearningService: () => ({
    getRecommendations: recommendations,
  }),
}));
vi.mock("@/lib/api/word-illustration-service", () => ({
  requestWordIllustration: lookup,
}));

function Story({ id = "a", link = [] }: { id?: string; link?: string[] }) {
  const next = useStoryPractice(id, "female", link);
  return next.words.map((word) => (
    <button key={word}>
      <StoryWordIcon practice={next} word={word} />
      {word}
    </button>
  ));
}
const data = {
  child_id: "a",
  focus_difficult_words: ["mây", "lựu", "khế"],
  practice_pictures: [
    {
      word: "MÂY",
      count: 1,
      sprite_key: "cloud",
      color_hex: "#C2E6FA",
      color_light_hex: "#F0FDFF",
      color_stroke_hex: "#2879A1",
    },
  ],
};

describe("Reading hints during storytelling", () => {
  beforeEach(() => {
    recommendations.mockResolvedValue(data);
    lookup.mockResolvedValue({ status: "unavailable" });
  });
  afterEach(() => vi.resetAllMocks());

  it("uses only the first word missing from this child's picture set", async () => {
    lookup.mockResolvedValue({
      status: "ready",
      image_data_url: "data:image/webp;base64,QUJD",
    });
    const view = render(<Story />);
    const word = await screen.findByRole("button", { name: "lựu" });
    await waitFor(() => expect(word.querySelector("img")).toBeTruthy());
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith("a", "lựu", expect.any(AbortSignal));
    view.rerender(<Story id="b" />);
    await act(() => Promise.resolve());
    expect(screen.queryByRole("button")).toBeNull();
    expect(lookup.mock.calls[0][2].aborted).toBe(true);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("never sends legacy URL suggestions for illustration", async () => {
    render(<Story link={["từ gợi ý"]} />);
    expect(screen.getByRole("button", { name: "từ gợi ý" })).toBeVisible();
    expect(recommendations).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("does not restore an old picture when returning from a link with the same word", async () => {
    lookup.mockResolvedValueOnce({
      status: "ready",
      image_data_url: "data:image/webp;base64,QUJD",
    });
    const view = render(<Story />);
    const word = await screen.findByRole("button", { name: "lựu" });
    await waitFor(() => expect(word.querySelector("img")).toBeTruthy());
    view.rerender(<Story link={["lựu"]} />);
    expect(word.querySelector("img")).toBeNull();
    view.rerender(<Story />);
    await act(() => Promise.resolve());
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(
      screen.getByRole("button", { name: "lựu" }).querySelector("img"),
    ).toBeNull();
  });

  it("leaves a known word usable when the list has no missing picture", async () => {
    recommendations.mockResolvedValue({
      ...data,
      focus_difficult_words: ["mây"],
    });
    render(<Story />);
    const action = await screen.findByRole("button", { name: "mây" });
    expect(action).toBeEnabled();
    await waitFor(() =>
      expect(action.querySelector('[data-sprite-key="cloud"]')).toBeTruthy(),
    );
    expect(lookup).not.toHaveBeenCalled();
  });

  it("removes repeated suggestions before asking for a missing image", async () => {
    recommendations.mockResolvedValue({
      ...data,
      focus_difficult_words: ["mây", "nai", "  NAI ", "khế"],
    });
    render(<Story />);
    expect(await screen.findByRole("button", { name: "nai" })).toBeEnabled();
    expect(screen.getAllByRole("button")).toHaveLength(3);
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});
