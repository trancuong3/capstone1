import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EntertainmentScreen } from "@/components/entertainment/entertainment-screen";
import { SAMPLE_PRACTICE_WORDS } from "@/components/entertainment/sample-word-practice";
import type { VocabularyNotebookService } from "@/lib/api/vocabulary-notebook-service";
import { TEST_CHILD_ID } from "@/test/fixtures/report-data-fixture";
import { WithSelectedChild } from "@/test/fixtures/selected-child-test-provider";
import type { EntertainmentRecommendationsDTO } from "@/types/adaptive-learning";

const { getRecommendations, play, stop } = vi.hoisted(() => ({
  getRecommendations: vi.fn(),
  play: vi.fn(async () => undefined),
  stop: vi.fn(),
}));
vi.mock("@/lib/api/adaptive-learning-service", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/api/adaptive-learning-service")
  >()),
  createAdaptiveLearningService: () => ({ getRecommendations }),
}));
vi.mock("@/hooks/use-speech-player", () => ({
  useSpeechPlayer: () => ({ play, stop, isPlaying: false }),
}));
vi.mock("@/hooks/use-entertainment-preferences", () => ({
  useEntertainmentPreferences: () => ({
    calmSound: false,
    autoPlayFlow: false,
    reducedMotion: true,
    autopilotEnabled: false,
    toggleCalmSound: vi.fn(),
    toggleAutoPlayFlow: vi.fn(),
    toggleReducedMotion: vi.fn(),
  }),
}));

const empty: EntertainmentRecommendationsDTO = {
  child_id: TEST_CHILD_ID,
  child_alias: "Bé thử",
  child_grade: 2,
  mascot_greeting_vi: "Chào bé!",
  natural_break_reminder_vi: "Nghỉ mắt nhé!",
  today_activities_count: 0,
  focus_difficult_words: [],
  recommendations: [],
  primary_recommendation: {
    game_key: "MEMORY_GAME",
    zone_title_vi: "Nhớ tranh",
    game_title_vi: "Nhớ tranh",
    reason_vi: "Nhìn tranh",
    suggested_mode: "GUIDED_RECALL",
    suggested_difficulty: 1,
    target_words: [],
    href: "/entertainment/memory-game",
    priority: 1,
  },
};
const notebook: VocabularyNotebookService = {
  listNotebook: vi.fn(async () => ({
    child_id: TEST_CHILD_ID,
    total: 0,
    items: [],
    storytelling_words: [],
  })),
  explainWord: vi.fn(),
  saveWord: vi.fn(),
  deleteWord: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => cleanup());

describe("Entertainment quick practice availability", () => {
  it("asks before entering local sample phrases after actual empty recommendations, then retries just the missed phrase", async () => {
    render(
      <EntertainmentScreen
        startPractice
        initialRecommendations={empty}
        vocabularyService={notebook}
      />,
    );
    expect(screen.queryByTestId("word-practice")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Ôn từ nhanh" })).toBeVisible();
    expect(screen.getByText(/Chưa có từ cần ôn/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Chơi 5 cụm mẫu" }));
    const round = screen.getByTestId("word-practice");
    expect(within(round).getByText("Cụm mẫu", { exact: true })).toBeVisible();
    for (const [i, phrase] of SAMPLE_PRACTICE_WORDS.entries()) {
      expect(
        within(round).getByText(`Cụm ${i + 1}/5`, { exact: true }),
      ).toBeVisible();
      const choices = within(round).getByTestId("practice-choices");
      if (i === 0) {
        const wrong = within(choices)
          .getAllByRole("button")
          .find((button) => button.textContent !== phrase)!;
        fireEvent.click(wrong);
        expect(within(round).getByRole("status")).toHaveTextContent("Thử lại");
      }
      fireEvent.click(within(choices).getByRole("button", { name: phrase }));
      if (i < SAMPLE_PRACTICE_WORDS.length - 1)
        fireEvent.click(
          within(round).getByRole("button", { name: "Cụm tiếp theo" }),
        );
    }
    expect(
      within(round).getByRole("heading", { name: "Con đã ghép đúng 5 cụm!" }),
    ).toBeVisible();
    fireEvent.click(
      within(round).getByRole("button", { name: "Ôn lại 1 cụm" }),
    );
    expect(within(round).getByText("Cụm 1/1", { exact: true })).toBeVisible();
    fireEvent.click(within(round).getByRole("button", { name: "Xem từ" }));
    expect(within(round).getByTestId("practice-cue")).toHaveTextContent(
      SAMPLE_PRACTICE_WORDS[0],
    );
    fireEvent.click(within(round).getByRole("button", { name: "Con nhớ rồi" }));
    fireEvent.click(
      within(round).getByRole("button", {
        name: SAMPLE_PRACTICE_WORDS[0],
      }),
    );
    expect(
      within(round).getByRole("heading", { name: "Con đã ghép đúng 1 cụm!" }),
    ).toBeVisible();
    expect(play).not.toHaveBeenCalled();
    expect(notebook.saveWord).not.toHaveBeenCalled();
    expect(notebook.deleteWord).not.toHaveBeenCalled();
  });

  it("does not offer sample practice while recommendation is unknown, loading or failed", async () => {
    let reject!: (error: Error) => void;
    getRecommendations.mockReturnValueOnce(
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
    );
    render(
      <WithSelectedChild childId={TEST_CHILD_ID}>
        <EntertainmentScreen startPractice vocabularyService={notebook} />
      </WithSelectedChild>,
    );
    expect(screen.queryByTestId("word-practice")).not.toBeInTheDocument();
    expect(
      screen.getByTestId("entertainment-recommendations-progress"),
    ).toHaveTextContent("Đang tải từ cần ôn và gợi ý");
    expect(
      screen.queryByTestId("entertainment-recommendations-progress-pct"),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("hub-start-practice")).not.toBeInTheDocument();
    await act(async () => reject(new Error("mock failed")));
    expect(
      await screen.findByText("Không thể tải gợi ý học tập lúc này."),
    ).toBeVisible();
    expect(screen.queryByTestId("word-practice")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Chơi 5 cụm mẫu" }),
    ).not.toBeInTheDocument();
    getRecommendations.mockResolvedValueOnce(empty);
    fireEvent.click(screen.getByRole("button", { name: "Thử lại" }));
    expect(
      await screen.findByRole("button", { name: "Chơi 5 cụm mẫu" }),
    ).toBeVisible();
    expect(screen.queryByTestId("word-practice")).not.toBeInTheDocument();
  });

  it("bounds a stalled practice load and ignores its late response after retry", async () => {
    vi.useFakeTimers();
    try {
      let finishOld!: (value: EntertainmentRecommendationsDTO) => void;
      getRecommendations.mockReturnValueOnce(
        new Promise((resolve) => {
          finishOld = resolve;
        }),
      );
      render(
        <WithSelectedChild childId={TEST_CHILD_ID}>
          <EntertainmentScreen startPractice vocabularyService={notebook} />
        </WithSelectedChild>,
      );
      const signal = getRecommendations.mock.calls.at(-1)?.[2]?.signal;
      expect(signal?.aborted).toBe(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(
        screen.getByText("Không thể tải gợi ý học tập lúc này."),
      ).toBeVisible();
      expect(signal.aborted).toBe(true);
      expect(screen.queryByTestId("hub-start-practice")).toBeNull();
      getRecommendations.mockResolvedValueOnce(empty);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Thử lại" }));
      });
      const offer = screen.getByRole("button", { name: "Chơi 5 cụm mẫu" });
      expect(offer).toBeVisible();
      await act(async () => {
        finishOld({ ...empty, focus_difficult_words: ["lượt trước"] });
      });
      expect(screen.queryByTestId("word-practice")).toBeNull();
      expect(offer).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("has no sample offer without a selected child", () => {
    render(<EntertainmentScreen startPractice vocabularyService={notebook} />);
    expect(screen.queryByTestId("word-practice")).not.toBeInTheDocument();
    expect(screen.queryByTestId("hub-start-practice")).not.toBeInTheDocument();
    expect(getRecommendations).not.toHaveBeenCalled();
  });

  it("does not trust an empty recommendation belonging to another child", async () => {
    getRecommendations.mockResolvedValueOnce({
      ...empty,
      child_id: "other-child",
    });
    render(
      <WithSelectedChild childId={TEST_CHILD_ID}>
        <EntertainmentScreen startPractice vocabularyService={notebook} />
      </WithSelectedChild>,
    );
    expect(
      await screen.findByText("Không thể tải gợi ý học tập lúc này."),
    ).toBeVisible();
    expect(screen.queryByTestId("hub-start-practice")).not.toBeInTheDocument();
    expect(screen.queryByTestId("word-practice")).not.toBeInTheDocument();
  });

  it("keeps direct real-word practice when owned recommendations contain a due word", () => {
    render(
      <EntertainmentScreen
        startPractice
        initialRecommendations={{ ...empty, focus_difficult_words: ["trồng"] }}
        vocabularyService={notebook}
      />,
    );
    const round = screen.getByTestId("word-practice");
    expect(within(round).getByText("Từ 1/1", { exact: true })).toBeVisible();
    expect(
      within(round).queryByText("Cụm mẫu", { exact: true }),
    ).not.toBeInTheDocument();
    expect(within(round).getByRole("button", { name: "trồng" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Chơi 5 cụm mẫu" }),
    ).not.toBeInTheDocument();
  });
});
