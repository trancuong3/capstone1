import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PracticeArt } from "@/components/entertainment/practice-art";
import { SAMPLE_PRACTICE_PICTURES } from "@/components/entertainment/sample-word-practice";
import { EntertainmentScreen } from "@/components/entertainment/entertainment-screen";
import { AppServicesProvider } from "@/components/providers/app-services-provider";
import {
  AppStoreContext,
  type AppStore,
} from "@/components/providers/app-store-provider";
import { setEntertainmentPreferences } from "@/hooks/use-entertainment-preferences";
import type { EntertainmentRecommendationsDTO } from "@/types/adaptive-learning";
import { childFixture } from "@/test/fixtures/report-data-fixture";

const mocks = vi.hoisted(() => ({
  getRecommendations: vi.fn(),
  speechWarmup: vi.fn(),
  play: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn(),
  listNotebook: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/api/adaptive-learning-service", () => ({
  createAdaptiveLearningService: () => ({
    getRecommendations: mocks.getRecommendations,
  }),
}));
vi.mock("@/lib/api/vocabulary-notebook-service", () => ({
  createVocabularyNotebookService: () => ({ listNotebook: mocks.listNotebook }),
}));
vi.mock("@/hooks/use-validated-selected-child", async () => {
  const { useAppStore } =
    await import("@/components/providers/app-store-provider");
  return {
    useValidatedSelectedChild: () => {
      const { validatedSelectedChild: child } = useAppStore();
      return {
        state: child ? { status: "ready", child } : { status: "loading" },
      };
    },
  };
});
vi.mock("@/hooks/use-speech-player", () => ({
  useSpeechPlayer: (options?: { autoWarmup?: boolean }) => {
    mocks.speechWarmup(options);
    return { play: mocks.play, stop: mocks.stop };
  },
}));

function recommendations(
  id: string,
  words: string[],
): EntertainmentRecommendationsDTO {
  return {
    child_id: id,
    child_alias: "Bé An",
    child_grade: 2,
    focus_difficult_words: words,
    mascot_greeting_vi: "Chào bé!",
    today_activities_count: 0,
    natural_break_reminder_vi: "Nghỉ mắt một chút nhé.",
    primary_recommendation: {
      game_key: "MEMORY_GAME",
      href: "/entertainment/memory-game",
      quick_play_href: "/entertainment/memory-game?autoplay=1",
      zone_title_vi: "Nhớ tranh",
      game_title_vi: "Nhớ tranh",
      reason_vi: "Nhìn tranh rồi kể lại.",
      suggested_difficulty: 1,
      suggested_mode: "GUIDED_RECALL",
      target_words: ["từ minh họa"],
      priority: 1,
    },
    recommendations: [],
  };
}

function liveHub(id: string | null) {
  const store: AppStore = {
    selectedChildId: id,
    validatedSelectedChild: id ? { ...childFixture, id } : null,
    clearSelectedChild: vi.fn(),
    setValidatedSelectedChild: vi.fn(),
    selectChild: vi.fn(),
  };
  return (
    <AppServicesProvider>
      <AppStoreContext.Provider value={store}>
        <EntertainmentScreen startPractice />
      </AppStoreContext.Provider>
    </AppServicesProvider>
  );
}

function chooseWord(word: string) {
  fireEvent.click(
    within(screen.getByTestId("practice-choices")).getByRole("button", {
      name: word,
    }),
  );
}

describe("Reading words in Play & Learn", () => {
  it("uses the matching reading picture only and never leaks its name in the cue", async () => {
    const source = {
      ...recommendations("a", ["hai con voi", "kiên trì"]),
      practice_pictures: [
        {
          word: "hai con voi",
          count: 2,
          sprite_key: "art_1f418",
          color_hex: "#1F8A4C",
          color_stroke_hex: "#11522C",
          color_light_hex: "#73DC9D",
          illustration: {
            subject: "🐘",
            companion: null,
            effect: "still" as const,
          },
        },
      ],
    };
    render(
      <EntertainmentScreen startPractice initialRecommendations={source} />,
    );
    await waitFor(() =>
      expect(
        [
          ...screen
            .getByTestId("practice-cue")
            .querySelectorAll("[data-subject]"),
        ].map((element) => element.getAttribute("data-subject")),
      ).toEqual(["🐘", "🐘"]),
    );
    expect(screen.getByTestId("practice-cue")).not.toHaveTextContent(
      "hai con voi",
    );
    chooseWord("hai con voi");
    fireEvent.click(screen.getByRole("button", { name: "Từ tiếp theo" }));
    expect(screen.getByTestId("practice-cue").querySelector("svg")).toBeNull();
    expect(screen.getByTestId("practice-cue")).not.toHaveTextContent(
      "kiên trì",
    );
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getRecommendations.mockReset();
    window.localStorage.clear();
    setEntertainmentPreferences({ autoPlayFlow: false, calmSound: true });
  });
  afterEach(() => {
    window.history.replaceState(null, "", "/");
    vi.useRealTimers();
  });

  it("lets a child hear, reconsider, recall, reuse and repeat without exposing the answer in the prompt", async () => {
    const source = recommendations("a", [
      " cánh   diều ",
      "CÁNH DIỀU",
      "lấp lánh".normalize("NFD"),
    ]);
    render(<EntertainmentScreen initialRecommendations={source} />);
    fireEvent.click(screen.getByRole("button", { name: "Ôn từ nhanh" }));
    expect(screen.queryByTestId("hub-misread-word-chips")).toBeNull();
    expect(screen.getByTestId("practice-cue")).not.toHaveTextContent(
      "cánh diều",
    );
    expect(screen.getByTestId("practice-cue")).toHaveTextContent("c");
    expect(screen.getAllByText("cánh diều")).toHaveLength(1);
    expect(mocks.play).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Nghe từ" }));
    expect(mocks.play).toHaveBeenCalledWith(
      "cánh diều",
      expect.objectContaining({ wordSample: true }),
    );
    chooseWord("lấp lánh");
    expect(screen.getByRole("status")).toHaveTextContent(/Thử lại/);
    expect(screen.getByTestId("practice-cue")).not.toHaveTextContent(
      "cánh diều",
    );
    expect(screen.queryByRole("button", { name: "Từ tiếp theo" })).toBeNull();
    chooseWord("cánh diều");
    expect(screen.getByRole("status")).toHaveTextContent("Đúng rồi");
    fireEvent.click(screen.getByRole("button", { name: "Từ tiếp theo" }));
    expect(screen.getByText("Từ 2/2")).toBeInTheDocument();
    chooseWord("lấp lánh");
    expect(
      screen.getByRole("heading", { name: "Con đã ghép đúng 2 từ!" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/đặt một câu/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Chơi lại" }));
    expect(screen.getByText("Từ 1/2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Chọn trò khác" }));
    expect(screen.getByRole("button", { name: "Ôn từ nhanh" })).toHaveFocus();
    expect(screen.getAllByRole("article")).toHaveLength(4);
  });

  it("offers a short optional replay of just the words that needed a hint or another try", () => {
    render(
      <EntertainmentScreen
        startPractice
        initialRecommendations={recommendations("a", [
          "con thỏ",
          "chim hót",
          "voi",
        ])}
      />,
    );
    chooseWord("voi");
    chooseWord("con thỏ");
    fireEvent.click(screen.getByRole("button", { name: "Từ tiếp theo" }));
    chooseWord("chim hót");
    fireEvent.click(screen.getByRole("button", { name: "Từ tiếp theo" }));
    fireEvent.click(screen.getByRole("button", { name: "Xem từ" }));
    fireEvent.click(screen.getByRole("button", { name: "Con nhớ rồi" }));
    chooseWord("voi");
    expect(
      screen.getByRole("heading", { name: "Con đã ghép đúng 3 từ!" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Ôn lại 2 từ" }));
    expect(screen.getByText("Từ 1/2")).toBeVisible();
    expect(screen.getByTestId("practice-cue")).toHaveTextContent("c•• t••");
    chooseWord("con thỏ");
    fireEvent.click(screen.getByRole("button", { name: "Từ tiếp theo" }));
    expect(screen.getByText("Từ 2/2")).toBeVisible();
    chooseWord("voi");
    expect(screen.queryByRole("button", { name: /Ôn lại/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Chơi lại" }));
    expect(screen.getByText("Từ 1/3")).toBeVisible();
  });

  it("opens directly with one owned word, keeps a silent study step separate, and leaves no practice flag on exit", () => {
    window.history.replaceState(null, "", "/entertainment?practice=1");
    setEntertainmentPreferences({ calmSound: false, autoPlayFlow: true });
    render(
      <EntertainmentScreen
        startPractice
        initialRecommendations={recommendations("a", ["ở"])}
      />,
    );
    expect(screen.queryByRole("button", { name: "Nghe từ" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Xem từ" }));
    expect(screen.queryByTestId("practice-choices")).toBeNull();
    expect(screen.getByText("ở")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Con nhớ rồi" }));
    expect(
      within(screen.getByTestId("practice-choices")).getAllByRole("button"),
    ).toHaveLength(3);
    expect(screen.getByTestId("practice-cue")).not.toHaveTextContent("ở");
    chooseWord("ở");
    expect(screen.getByRole("link", { name: "Về tủ sách" })).toHaveAttribute(
      "href",
      "/books",
    );
    fireEvent.click(screen.getByRole("button", { name: "Chọn trò khác" }));
    expect(window.location.search).toBe("");
    expect(mocks.play).not.toHaveBeenCalled();
  });

  it("defers device voice warmup while browsing and enables it only for an active audible round", () => {
    render(
      <EntertainmentScreen
        initialRecommendations={recommendations("a", ["con thỏ"])}
      />,
    );
    expect(mocks.speechWarmup).toHaveBeenLastCalledWith({ autoWarmup: false });
    fireEvent.click(screen.getByRole("button", { name: "Ôn từ nhanh" }));
    expect(mocks.speechWarmup).toHaveBeenLastCalledWith({ autoWarmup: true });
    act(() => setEntertainmentPreferences({ calmSound: false }));
    expect(mocks.speechWarmup).toHaveBeenLastCalledWith({ autoWarmup: false });
  });

  it("does not warm device voice for a direct link containing only unusable words", () => {
    render(
      <EntertainmentScreen
        startPractice
        initialRecommendations={recommendations("a", ["  ", "--"])}
      />,
    );
    expect(screen.queryByTestId("word-practice")).toBeNull();
    expect(mocks.speechWarmup).toHaveBeenLastCalledWith({ autoWarmup: false });
    fireEvent.click(screen.getByTestId("hub-start-practice"));
    expect(screen.getByTestId("word-practice")).toBeVisible();
    expect(mocks.speechWarmup).toHaveBeenLastCalledWith({ autoWarmup: false });
  });

  it("offers explicit sample practice alongside other games when the reading queue is empty", () => {
    render(
      <EntertainmentScreen
        initialRecommendations={recommendations("a", ["  "])}
      />,
    );
    expect(screen.queryByTestId("practice-choices")).toBeNull();
    expect(screen.queryByTestId("hub-misread-word-chips")).toBeNull();
    expect(screen.getByTestId("hub-owl-quick-play")).toHaveAttribute(
      "href",
      "/entertainment/memory-game",
    );
    expect(screen.getByRole("link", { name: "Về tủ sách" })).toBeVisible();
    expect(mocks.play).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Chơi 5 cụm mẫu" }));
    expect(screen.getByText("Cụm mẫu")).toBeVisible();
    expect(screen.getByText("Cụm 1/5")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Chọn trò khác" }));
    expect(
      screen.getByRole("button", { name: "Chơi 5 cụm mẫu" }),
    ).toHaveFocus();
    expect(screen.queryByTestId("hub-misread-word-chips")).toBeNull();
  });

  it("shows the rabbit and carrot before either local sheet loads and keeps the clue on a partial failure", () => {
    const { container } = render(
      <PracticeArt object={SAMPLE_PRACTICE_PICTURES[0]} />,
    );
    const picture = container.querySelector('[data-effect="eat"]');
    expect(picture).toHaveTextContent("🐇🥕");
    const sheets = [...container.querySelectorAll("defs image")];
    expect(sheets).toHaveLength(2);
    fireEvent.load(sheets[0]!);
    expect(picture?.querySelectorAll("use")).toHaveLength(1);
    expect(picture?.querySelectorAll("text")).toHaveLength(1);
    fireEvent.error(sheets[1]!);
    expect(picture?.querySelectorAll("use")).toHaveLength(1);
    expect(picture?.querySelectorAll("text")).toHaveLength(1);
    expect(container.querySelector("svg")).toHaveAttribute(
      "data-art-ready",
      "true",
    );
    expect(container).not.toHaveTextContent("thỏ ăn cà rốt");
  });

  it("draws two elephants immediately and swaps both together after their shared sheet loads", () => {
    const { container } = render(
      <PracticeArt object={SAMPLE_PRACTICE_PICTURES[1]} />,
    );
    expect(container).toHaveTextContent("🐘🐘");
    expect(container.querySelectorAll("defs image")).toHaveLength(1);
    fireEvent.load(container.querySelector("defs image")!);
    expect(container.querySelectorAll("use")).toHaveLength(2);
    expect(container.querySelectorAll("text")).toHaveLength(0);
    expect(container).not.toHaveTextContent("hai con voi");
  });

  it("offers five labelled, on-device examples from a direct link without generating pictures or recording answers", async () => {
    const examples = [
      ["thỏ ăn cà rốt", "🐇", "eat", 1],
      ["hai con voi", "🐘", "still", 2],
      ["chim hót", "🐦", "sing", 1],
      ["cá heo bơi", "🐬", "swim", 1],
      ["bướm bay", "🦋", "fly", 1],
    ] as const;
    const before = { ...window.localStorage };
    window.history.replaceState(
      null,
      "",
      "/entertainment?practice=1&childId=a&from=desk",
    );
    mocks.getRecommendations.mockResolvedValueOnce(recommendations("a", []));
    render(liveHub("a"));
    const offer = await screen.findByRole("button", { name: "Chơi 5 cụm mẫu" });
    expect(screen.queryByTestId("word-practice")).toBeNull();
    fireEvent.click(offer);
    expect(screen.getByTestId("word-practice")).toBeVisible();
    for (const [index, [word, subject, effect, count]] of examples.entries()) {
      expect(screen.getByText("Cụm mẫu")).toBeVisible();
      expect(screen.getByText(`Cụm ${index + 1}/5`)).toBeVisible();
      const cue = screen.getByTestId("practice-cue");
      expect(cue).not.toHaveTextContent(word);
      // Read attributes directly: jsdom's Unicode CSS selector engine does not
      // reliably match astral-plane emoji in attribute selectors.
      await waitFor(() => {
        const drawings = Array.from(
          screen
            .getByTestId("practice-cue")
            .querySelectorAll("[data-subject][data-effect]"),
        );
        expect(
          drawings.map((drawing) => [
            drawing.getAttribute("data-subject"),
            drawing.getAttribute("data-effect"),
          ]),
        ).toEqual(Array.from({ length: count }, () => [subject, effect]));
      });
      if (index === 0) {
        for (const sheet of cue.querySelectorAll("defs image"))
          fireEvent.load(sheet);
        expect(cue.querySelectorAll("use")).toHaveLength(2);
      }
      fireEvent.click(screen.getByRole("button", { name: "Nghe từ" }));
      expect(mocks.play).toHaveBeenLastCalledWith(
        word,
        expect.objectContaining({ deviceOnly: true, ephemeral: true }),
      );
      chooseWord(word);
      if (index < examples.length - 1) {
        fireEvent.click(screen.getByRole("button", { name: "Cụm tiếp theo" }));
      }
    }
    expect(
      screen.getByRole("heading", { name: "Con đã ghép đúng 5 cụm!" }),
    ).toBeVisible();
    expect(screen.getByText("Cụm mẫu")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "chim hót" }));
    expect(mocks.play).toHaveBeenLastCalledWith(
      "chim hót",
      expect.objectContaining({ deviceOnly: true, ephemeral: true }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Chơi lại" }));
    expect(screen.getByText("Cụm 1/5")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Chọn trò khác" }));
    expect(window.location.search).toBe("?from=desk");
    expect({ ...window.localStorage }).toEqual(before);
  });

  async function startAudibleSample() {
    setEntertainmentPreferences({ autoPlayFlow: true, calmSound: true });
    mocks.getRecommendations.mockResolvedValueOnce(recommendations("a", []));
    render(liveHub("a"));
    const offer = await screen.findByRole("button", { name: "Chơi 5 cụm mẫu" });
    vi.useFakeTimers();
    fireEvent.click(offer);
    await act(() => vi.advanceTimersByTimeAsync(1));
  }

  async function advanceSample(word: string) {
    chooseWord(word);
    fireEvent.click(screen.getByRole("button", { name: "Cụm tiếp theo" }));
    await act(() => vi.advanceTimersByTimeAsync(1));
  }

  it("backs off failed sample audio across cards while keeping Listen available", async () => {
    mocks.play.mockRejectedValueOnce(new Error("voice files unavailable"));
    await startAudibleSample();
    expect(screen.getByText(/Chưa nghe được âm thanh/)).toBeVisible();
    await advanceSample("thỏ ăn cà rốt");
    expect(mocks.play).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Chưa nghe được âm thanh/)).toBeVisible();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Nghe từ" }));
    });
    expect(mocks.play).toHaveBeenCalledTimes(2);
    expect(mocks.play).toHaveBeenLastCalledWith(
      "hai con voi",
      expect.objectContaining({ deviceOnly: true, ephemeral: true }),
    );
    expect(screen.queryByText(/Chưa nghe được âm thanh/)).toBeNull();
    await advanceSample("hai con voi");
    expect(mocks.play).toHaveBeenCalledTimes(3);
    expect(mocks.play).toHaveBeenLastCalledWith("chim hót", expect.any(Object));
  });

  it.each(["online", "timeout"] as const)(
    "resumes automatic sample audio at the next card after %s, never mid-question",
    async (recovery) => {
      mocks.play.mockRejectedValueOnce(new Error("offline"));
      await startAudibleSample();
      if (recovery === "online") window.dispatchEvent(new Event("online"));
      else await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(mocks.play).toHaveBeenCalledTimes(1);
      await advanceSample("thỏ ăn cà rốt");
      expect(mocks.play).toHaveBeenCalledTimes(2);
      expect(mocks.play).toHaveBeenLastCalledWith(
        "hai con voi",
        expect.objectContaining({ deviceOnly: true, ephemeral: true }),
      );
    },
  );

  it("keeps the next sample audible when a previous prompt is canceled", async () => {
    mocks.play.mockRejectedValueOnce(new DOMException("stopped", "AbortError"));
    await startAudibleSample();
    expect(screen.queryByText(/Chưa nghe được âm thanh/)).toBeNull();
    await advanceSample("thỏ ăn cà rốt");
    expect(mocks.play).toHaveBeenCalledTimes(2);
    expect(mocks.play).toHaveBeenLastCalledWith(
      "hai con voi",
      expect.objectContaining({ deviceOnly: true, ephemeral: true }),
    );
  });

  it("does not suppress the next personal reading word after one playback failure", async () => {
    setEntertainmentPreferences({ autoPlayFlow: true, calmSound: true });
    mocks.play.mockRejectedValueOnce(new Error("one unavailable word"));
    render(
      <EntertainmentScreen
        startPractice
        initialRecommendations={recommendations("a", ["mèo", "đỏ"])}
      />,
    );
    expect(await screen.findByText(/Chưa nghe được âm thanh/)).toBeVisible();
    chooseWord("mèo");
    fireEvent.click(screen.getByRole("button", { name: "Từ tiếp theo" }));
    await waitFor(() =>
      expect(mocks.play).toHaveBeenLastCalledWith("đỏ", expect.any(Object)),
    );
    expect(mocks.play.mock.calls.at(-1)?.[1]).not.toHaveProperty("deviceOnly");
  });

  it("ignores an old audio failure after a successful manual replay", async () => {
    let rejectOld!: (error: Error) => void;
    mocks.play.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectOld = reject;
        }),
    );
    await startAudibleSample();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Nghe từ" }));
    });
    await act(async () => rejectOld(new Error("late failure")));
    expect(screen.queryByText(/Chưa nghe được âm thanh/)).toBeNull();
    await advanceSample("thỏ ăn cà rốt");
    expect(mocks.play).toHaveBeenCalledTimes(3);
  });

  it("drops example play when a different profile has real review words and clears the game on deselection", async () => {
    mocks.getRecommendations
      .mockResolvedValueOnce(recommendations("a", []))
      .mockResolvedValueOnce(recommendations("b", ["cánh buồm"]));
    const { rerender } = render(liveHub("a"));
    const offer = await screen.findByRole("button", { name: "Chơi 5 cụm mẫu" });
    expect(screen.queryByTestId("word-practice")).toBeNull();
    fireEvent.click(offer);
    expect(screen.getByText("Cụm mẫu")).toBeVisible();
    rerender(liveHub("b"));
    expect(screen.queryByText("Cụm mẫu")).toBeNull();
    expect(await screen.findByText("Từ 1/1")).toBeVisible();
    expect(screen.getByTestId("practice-choices")).toHaveTextContent(
      "cánh buồm",
    );
    rerender(liveHub(null));
    expect(screen.queryByTestId("word-practice")).toBeNull();
    expect(screen.queryByTestId("hub-start-practice")).toBeNull();
    expect(screen.getByRole("link", { name: "Chọn hồ sơ bé" })).toBeVisible();
  });

  it("opens the requested practice as soon as this profile resolves, ignores late data and stops audio when switching", async () => {
    const first = Promise.withResolvers<EntertainmentRecommendationsDTO>();
    const second = Promise.withResolvers<EntertainmentRecommendationsDTO>();
    mocks.getRecommendations
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { rerender } = render(liveHub("a"));
    expect(screen.queryByTestId("practice-choices")).toBeNull();
    expect(
      screen.getByTestId("entertainment-recommendations-progress"),
    ).toBeInTheDocument();
    rerender(liveHub("b"));
    await act(async () => second.resolve(recommendations("b", ["thuyền"])));
    expect(await screen.findByTestId("practice-choices")).toHaveTextContent(
      "thuyền",
    );
    fireEvent.click(screen.getByRole("button", { name: "Nghe từ" }));
    await act(async () => first.resolve(recommendations("a", ["của An"])));
    expect(screen.queryByText("của An")).toBeNull();
    expect(screen.getByTestId("practice-choices")).toHaveTextContent("thuyền");
    mocks.stop.mockClear();
    rerender(liveHub(null));
    expect(screen.queryByText("thuyền")).toBeNull();
    expect(mocks.stop).toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "Chọn hồ sơ bé" })).toHaveAttribute(
      "href",
      "/dashboard?focus=child-selection&reason=missing",
    );
  });

  it("stays on the hub when choosing a different child after leaving a direct round", async () => {
    mocks.getRecommendations
      .mockResolvedValueOnce(recommendations("a", ["mưa"]))
      .mockResolvedValueOnce(recommendations("b", ["nắng"]));
    const { rerender } = render(liveHub("a"));
    expect(await screen.findByTestId("practice-choices")).toHaveTextContent(
      "mưa",
    );
    fireEvent.click(screen.getByRole("button", { name: "Chọn trò khác" }));
    rerender(liveHub("b"));
    expect(
      await screen.findByTestId("hub-misread-word-chips"),
    ).toHaveTextContent("nắng");
    expect(screen.queryByTestId("practice-choices")).toBeNull();
    expect(screen.queryByText("mưa")).toBeNull();
  });

  it("drops visually ambiguous decoys and offers a study path after audio failure", async () => {
    mocks.play.mockRejectedValueOnce(new Error("offline"));
    render(
      <EntertainmentScreen
        startPractice
        initialRecommendations={recommendations("a", ["mèo", "mưa", "đỏ"])}
      />,
    );
    const options = within(screen.getByTestId("practice-choices"));
    expect(options.queryByRole("button", { name: "mưa" })).toBeNull();
    expect(options.getByRole("button", { name: "mèo" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Nghe từ" }));
    expect(await screen.findByText(/Chưa nghe được âm thanh/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Xem từ" }));
    expect(screen.queryByTestId("practice-choices")).toBeNull();
    expect(screen.getByTestId("practice-cue")).toHaveTextContent("mèo");
  });

  it("rejects a different child's response, retries a failed request, and advances only on a correct choice when enabled", async () => {
    mocks.getRecommendations
      .mockResolvedValueOnce(recommendations("old", ["của bạn"]))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(recommendations("a", ["đóa hoa", "con thỏ"]));
    setEntertainmentPreferences({ autoPlayFlow: true });
    render(liveHub("a"));
    fireEvent.click(await screen.findByRole("button", { name: "Thử lại" }));
    expect(screen.queryByText("của bạn")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Thử lại" }));
    await screen.findByTestId("practice-choices");
    await waitFor(() =>
      expect(mocks.play).toHaveBeenCalledWith("đóa hoa", expect.any(Object)),
    );
    vi.useFakeTimers();
    chooseWord("con thỏ");
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.getByText("Từ 1/2")).toBeInTheDocument();
    chooseWord("đóa hoa");
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.getByText("Từ 2/2")).toBeInTheDocument();
  });
});
