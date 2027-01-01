import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DifficultWordPracticePanel } from "@/components/reports/difficult-word-practice-panel";
import type { SupportedPhonicsLessonPlan } from "@/lib/reading/phonics-lesson";
import { childFixture } from "@/test/fixtures/report-data-fixture";
import type { DifficultWordDTO } from "@/types/reports";

const { explain, save, play, spell, stop, cancel, reports } = vi.hoisted(
  () => ({
    explain: vi.fn(),
    save: vi.fn(),
    play: vi.fn(),
    spell: vi.fn(),
    stop: vi.fn(),
    cancel: vi.fn(),
    reports: {
      getPracticeHistory: vi.fn(async () => ({
        storage_ready: true,
        items: [],
      })),
    },
  }),
);

const analyze = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/speech-service", async (original) => ({
  ...(await original<typeof import("@/lib/api/speech-service")>()),
  createSpeechService: () => ({ analyzePhonics: analyze }),
}));
vi.mock("@/lib/reading/device-teacher-voice", async (original) => ({
  ...(await original<typeof import("@/lib/reading/device-teacher-voice")>()),
  requiresDeviceTeacherVoice: () => false,
}));

vi.mock("@/hooks/use-report-services", () => ({
  useReportServices: () => ({ difficultWordService: reports }),
}));
vi.mock("@/hooks/use-speech-player", () => ({
  useSpeechPlayer: () => ({
    play,
    playPhonicsLesson: spell,
    stop,
    isPlaying: false,
  }),
}));
vi.mock("@/hooks/use-speech-recorder", () => ({
  useSpeechRecorder: () => ({ cancel, audioLevel: 0 }),
}));
vi.mock("@/lib/api/vocabulary-notebook-service", async (original) => ({
  ...(await original<typeof import("@/lib/api/vocabulary-notebook-service")>()),
  createVocabularyNotebookService: () => ({
    explainWord: explain,
    saveWord: save,
  }),
}));

const excerpt = "…may bị gió làm rách quai nên…";
const bookId = "33333333-3333-4333-8333-333333333333";
const pageId = "44444444-4444-4444-8444-444444444444";
const explanation = {
  word: "làm",
  normalized_word: "làm",
  grade_band: "GRADE_1_2",
  definition_vi: "Khiến một điều gì đó xảy ra.",
  example_sentence_vi: "Gió làm chiếc chong chóng quay.",
  spoken_tts_text:
    "Từ làm. Khiến một điều gì đó xảy ra. Ví dụ: Gió làm chiếc chong chóng quay.",
  safety_checked: true,
  is_saved_in_notebook: false,
};

function openPractice(
  target = "làm",
  context = excerpt,
  scope = "PUBLIC_CATALOG",
) {
  const word: DifficultWordDTO = {
    display_text: target,
    normalized_word: target.normalize("NFC"),
    omission_count: 1,
    difficulty_score: 1,
    repetition_count: 0,
    long_pause_count: 0,
    read_example_count: 0,
    session_count: 1,
    last_seen_at: "",
    evidence_word_ids: [],
    sources: [
      {
        book_id: bookId,
        page_id: pageId,
        visibility_scope: scope,
        context_phrase: context,
        last_seen_at: "",
      },
    ],
  };
  return render(
    <DifficultWordPracticePanel
      child={{ ...childFixture, grade: 2 }}
      word={word}
      words={[word]}
      onSelectWord={vi.fn()}
      onProgressSaved={vi.fn()}
      onClose={vi.fn()}
    />,
  );
}

describe("Luyện từ khó – đánh vần và tra nghĩa theo từ đang chọn", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    analyze.mockReset().mockResolvedValue(null);
    explain.mockReset().mockResolvedValue(explanation);
    save.mockReset().mockResolvedValue({ id: "notebook-item" });
    spell.mockResolvedValue(undefined);
    play.mockResolvedValue(undefined);
  });
  afterEach(cleanup);

  it.each([false, undefined])(
    "ẩn lời giải chưa xác nhận (%s), chỉ cho nghe và lưu sau khi thử lại thành công",
    async (checked) => {
      explain.mockResolvedValueOnce({
        ...explanation,
        safety_checked: checked,
        definition_vi: "Cùng nhau vượt suối.",
        spoken_tts_text: "Cùng nhau vượt suối.",
      });
      openPractice();
      fireEvent.click(screen.getByTestId("phonics-tab-meaning"));
      await waitFor(() =>
        expect(
          screen.queryByTestId("glossary-loading"),
        ).not.toBeInTheDocument(),
      );
      expect(screen.queryByText(/vượt suối/)).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("glossary-listen-tts-btn"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("glossary-save-notebook-btn"),
      ).not.toBeInTheDocument();
      expect(explain).toHaveBeenCalledTimes(1);
      expect(play).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId("glossary-retry-btn"));
      expect(
        await screen.findByTestId("glossary-definition-text"),
      ).toHaveTextContent(explanation.definition_vi);
      expect(screen.getByTestId("glossary-listen-tts-btn")).toBeEnabled();
      expect(screen.getByTestId("glossary-save-notebook-btn")).toBeEnabled();
      expect(explain).toHaveBeenCalledTimes(2);
    },
  );

  it("không để lượt nghe cũ tắt nút Dừng khi bé nghe lại cùng lời giải", async () => {
    const ends: (() => void)[] = [];
    for (let turn = 0; turn < 2; turn++) {
      play.mockImplementationOnce(
        () => new Promise<void>((resolve) => ends.push(resolve)),
      );
    }
    openPractice();
    fireEvent.click(screen.getByTestId("phonics-tab-meaning"));
    const listen = await screen.findByTestId("glossary-listen-tts-btn");
    fireEvent.click(listen);
    fireEvent.click(listen);
    fireEvent.click(listen);
    expect(play).toHaveBeenCalledTimes(2);
    await act(async () => ends[0]!());
    expect(listen).toHaveTextContent(/Dừng/);
    await act(async () => ends[1]!());
    expect(listen).toHaveTextContent(/Nghe/);
  });

  it("đánh vần đúng tiếng có dấu và chỉ đọc thêm cụm ngắn như lúc bé luyện", async () => {
    openPractice("la\u0300m");
    expect(screen.getByTestId("phonics-focus-syllable")).toHaveTextContent(
      "làm",
    );
    fireEvent.click(screen.getByRole("button", { name: /Nghe đánh vần/i }));
    await waitFor(() => expect(spell).toHaveBeenCalledTimes(1));
    const lesson = spell.mock.calls[0]![0] as SupportedPhonicsLessonPlan;
    expect(lesson.focusSyllable).toBe("làm");
    expect(lesson.steps.map((step) => step.spokenText)).toEqual([
      "a, mờ, am.",
      "lờ, am, lam.",
      "huyền, làm.",
      "làm.",
      "làm rách quai.",
    ]);
    expect(explain).not.toHaveBeenCalled();
  });

  it("ghép lại cả câu ngắn sau khi đánh vần, chỉ tra tiếng bé chọn", async () => {
    const sentence = "Hai mươi mốt bông hoa.";
    explain.mockResolvedValueOnce({
      ...explanation,
      word: "mốt",
      normalized_word: "mốt",
    });
    openPractice("mốt", sentence);
    fireEvent.click(screen.getByRole("button", { name: /Nghe đánh vần/i }));
    await waitFor(() => expect(spell).toHaveBeenCalledTimes(1));
    const lesson = spell.mock.calls[0]![0] as SupportedPhonicsLessonPlan;
    expect(lesson.focusSyllable).toBe("mốt");
    expect(lesson.steps.at(-1)?.spokenText).toBe("hai mươi mốt bông hoa.");
    fireEvent.click(screen.getByTestId("phonics-tab-meaning"));
    await screen.findByTestId("glossary-definition-text");
    expect(explain).toHaveBeenCalledWith(
      childFixture.id,
      { word: "mốt", context_sentence: sentence, grade_override: 2 },
      expect.any(AbortSignal),
    );
  });

  it.each([
    "…gió làm rách quai…",
    "...gió làm rách quai...",
    "Bé đi học. Gió làm rách quai.",
    "Gió làm rách quai Bé đi học",
  ])(
    "chỉ ghép cụm chứa từ khi ngữ cảnh bị cắt hoặc lẫn câu khác – %s",
    async (context) => {
      openPractice("làm", context);
      fireEvent.click(screen.getByRole("button", { name: /Nghe đánh vần/i }));
      await waitFor(() => expect(spell).toHaveBeenCalledTimes(1));
      const lesson = spell.mock.calls[0]![0] as SupportedPhonicsLessonPlan;
      expect(lesson.focusSyllable).toBe("làm");
      expect(lesson.steps.at(-1)?.spokenText).toBe("làm rách quai.");
    },
  );

  it.each(["CATALOG", "PARENT_PRIVATE", "UNKNOWN"])(
    "không tự gửi từ chưa có quy tắc đánh vần khi bé mở thẻ – %s",
    async (scope) => {
      const sentence = "Bé đi học. ".repeat(16) + "Bé thấy robot biết đi.";
      explain.mockResolvedValueOnce({
        ...explanation,
        word: "robot",
        normalized_word: "robot",
      });
      openPractice("robot", sentence, scope);
      await screen.findByTestId("phonics-lesson-unsupported");
      expect(analyze).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId("phonics-tab-meaning"));
      await screen.findByTestId("glossary-definition-text");
      expect(explain).toHaveBeenCalledWith(
        childFixture.id,
        {
          word: "robot",
          context_sentence: scope === "CATALOG" ? sentence : null,
          ...(scope === "CATALOG" ? {} : { private_source: true }),
          grade_override: 2,
        },
        expect.any(AbortSignal),
      );
    },
  );

  it.each(["123", "x".repeat(81)])(
    "không mở tra nghĩa cho dữ liệu ngoài giới hạn từ điển – %s",
    async (word) => {
      openPractice(word, "");
      await screen.findByTestId("phonics-lesson-unsupported");
      expect(screen.queryByTestId("phonics-tab-meaning")).toBeNull();
      expect(explain).not.toHaveBeenCalled();
      expect(analyze).not.toHaveBeenCalled();
    },
  );

  it("tách bảy tiếng trong câu khỏi từ tra, đọc và lưu đúng từ cho đúng hồ sơ", async () => {
    openPractice("la\u0300m");
    fireEvent.click(screen.getByTestId("phonics-tab-meaning"));
    expect(
      await screen.findByTestId("glossary-definition-text"),
    ).toHaveTextContent(explanation.definition_vi);
    expect(screen.getByTestId("glossary-example-text")).toHaveTextContent(
      explanation.example_sentence_vi,
    );
    expect(explain).toHaveBeenCalledWith(
      childFixture.id,
      {
        word: "làm",
        context_sentence: excerpt,
        grade_override: 2,
      },
      expect.any(AbortSignal),
    );
    fireEvent.click(screen.getByTestId("glossary-listen-tts-btn"));
    await waitFor(() =>
      expect(play).toHaveBeenCalledWith(
        explanation.spoken_tts_text,
        expect.anything(),
      ),
    );
    fireEvent.click(screen.getByTestId("glossary-save-notebook-btn"));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        childFixture.id,
        expect.objectContaining({
          word: "làm",
          source_book_id: bookId,
          source_page_id: pageId,
        }),
      ),
    );
    fireEvent.click(screen.getByTestId("phonics-tab-spelling"));
    fireEvent.click(screen.getByTestId("phonics-tab-meaning"));
    expect(explain).toHaveBeenCalledTimes(1);
  });

  it("giữ trọn từ nhiều tiếng và không gửi câu trích của sách riêng để tra nghĩa", async () => {
    explain.mockResolvedValueOnce({
      ...explanation,
      word: "lung linh",
      normalized_word: "lung linh",
    });
    openPractice("lung linh", "Đèn lồng sáng lung linh.", "PARENT_PRIVATE");
    fireEvent.click(screen.getByTestId("phonics-tab-meaning"));
    await waitFor(() =>
      expect(explain).toHaveBeenCalledWith(
        childFixture.id,
        {
          word: "lung linh",
          context_sentence: null,
          private_source: true,
          grade_override: 2,
        },
        expect.any(AbortSignal),
      ),
    );
  });

  it("không lưu lời giải sách gia đình vào bộ nhớ âm thanh dùng chung", async () => {
    openPractice("làm", excerpt, "PARENT_PRIVATE");
    fireEvent.click(screen.getByTestId("phonics-tab-meaning"));
    fireEvent.click(await screen.findByTestId("glossary-listen-tts-btn"));
    await waitFor(() =>
      expect(play).toHaveBeenCalledWith(
        explanation.spoken_tts_text,
        expect.objectContaining({ cacheScope: "PRIVATE", isPrivateBook: true }),
      ),
    );
  });

  it("không gửi đoạn sách khi chưa xác định được phạm vi chia sẻ", async () => {
    openPractice("làm", excerpt, "UNKNOWN");
    fireEvent.click(screen.getByTestId("phonics-tab-meaning"));
    await screen.findByTestId("glossary-definition-text");
    expect(explain).toHaveBeenCalledWith(
      childFixture.id,
      {
        word: "làm",
        context_sentence: null,
        private_source: true,
        grade_override: 2,
      },
      expect.any(AbortSignal),
    );
  });

  it("báo lỗi lưu và cho phép lưu lại mà không tra lại nghĩa", async () => {
    save.mockRejectedValueOnce(new Error("notebook unavailable"));
    openPractice();
    fireEvent.click(screen.getByTestId("phonics-tab-meaning"));
    const button = await screen.findByTestId("glossary-save-notebook-btn");
    fireEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Chưa lưu được từ này",
    );
    expect(button).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute("aria-pressed", "true"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(explain).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("giữ đúng từ khi câu dài hơn giới hạn giải nghĩa", async () => {
    openPractice("làm", "Bé đi học. ".repeat(40) + "Gió làm rách quai đèn.");
    fireEvent.click(screen.getByTestId("phonics-tab-meaning"));
    await waitFor(() =>
      expect(explain).toHaveBeenCalledWith(
        childFixture.id,
        {
          word: "làm",
          context_sentence: "làm rách quai",
          grade_override: 2,
        },
        expect.any(AbortSignal),
      ),
    );
  });

  it("chỉ gửi lại khi bé bấm Thử lại và hủy yêu cầu cũ khi chuyển thẻ", async () => {
    explain
      .mockRejectedValueOnce(new Error("temporary"))
      .mockImplementationOnce(() => new Promise(() => {}));
    openPractice();
    fireEvent.click(screen.getByTestId("phonics-tab-meaning"));
    const retry = await screen.findByTestId("glossary-retry-btn");
    expect(explain).toHaveBeenCalledTimes(1);
    fireEvent.click(retry);
    expect(explain).toHaveBeenCalledTimes(2);
    const pending = explain.mock.calls[1]![2] as AbortSignal;
    fireEvent.click(screen.getByTestId("phonics-tab-spelling"));
    expect(pending.aborted).toBe(true);
    await act(async () =>
      fireEvent.click(screen.getByTestId("phonics-tab-meaning")),
    );
    expect(
      await screen.findByTestId("glossary-example-text"),
    ).toHaveTextContent(explanation.example_sentence_vi);
    expect(explain).toHaveBeenCalledTimes(3);
  });
});
