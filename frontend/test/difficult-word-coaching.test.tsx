import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DifficultWordPracticePanel } from "@/components/reports/difficult-word-practice-panel";
import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
import { ServiceError } from "@/lib/api/service-error";
import { SHORT_WORD_CAPTURE_CONFIG } from "@/lib/reading/word-practice-engine";
import type {
  DifficultWordDTO,
  DifficultWordEvaluateDirectInput,
  DifficultWordPracticeHistoryDTO,
} from "@/types/reports";

const play = vi
  .fn<
    (
      text: string,
      options?: {
        wordSample?: boolean;
        coaching?: boolean;
        onPlay?: () => void;
      },
    ) => Promise<void>
  >()
  .mockResolvedValue(undefined);
const spell = vi
  .fn<
    (
      plan: { steps: { kind: string }[] },
      options?: { onPlay?: () => void },
    ) => Promise<void>
  >()
  .mockResolvedValue(undefined);
const recorder = {
  prepare: vi.fn(async () => {}),
  start: vi.fn(async () => {}),
  stop: vi.fn(async () => new Blob(["recording"], { type: "audio/webm" })),
  cancel: vi.fn(),
  getStream: () => null,
  getIsSpeaking: () => false,
  audioLevel: 0,
  getQuality: vi.fn(() => ({
    status: "SPEECH_DETECTED",
    durationMs: 650,
    rms: 0,
    speechDurationMs: 100,
  })),
};
const evaluate =
  vi.fn<
    (
      _child: string,
      _input: DifficultWordEvaluateDirectInput,
      _signal: AbortSignal,
    ) => Promise<unknown>
  >();
const service = {
  evaluatePracticeWord: evaluate,
  getPracticeHistory: async (): Promise<DifficultWordPracticeHistoryDTO> => ({
    storage_ready: true,
    items: [],
  }),
};
vi.mock("@/lib/api/vocabulary-notebook-service", () => ({
  createVocabularyNotebookService: () => ({
    explainWord: () => new Promise<never>(() => {}),
  }),
}));
vi.mock("@/hooks/use-report-services", () => ({
  useReportServices: () => ({ difficultWordService: service }),
}));
vi.mock("@/hooks/use-speech-recorder", () => ({
  useSpeechRecorder: () => recorder,
}));
vi.mock("@/hooks/use-speech-player", () => ({
  useSpeechPlayer: () => ({
    play,
    playPhonicsLesson: spell,
    isPlaying: false,
    stop: vi.fn(),
  }),
}));
const word: DifficultWordDTO = {
  normalized_word: "một",
  display_text: "một",
  omission_count: 1,
  difficulty_score: 1,
  repetition_count: 0,
  long_pause_count: 0,
  read_example_count: 0,
  session_count: 1,
  last_seen_at: "",
  evidence_word_ids: [],
};
class Recognition {
  onresult?: (e: {
    resultIndex: number;
    results: {
      isFinal: boolean;
      0: { transcript: string; confidence: number };
    }[];
  }) => void;
  onend?: () => void;
  start() {
    recognitions.push(this);
  }
  stop() {
    this.onend?.();
  }
}
const recognitions: Recognition[] = [];
let attemptNumber = 0;
const result = (status: string, transcript: string) => ({
  attempt_id: `reading-attempt-${++attemptNumber}`,
  assessment_status: status,
  spoken_transcript: transcript,
  audio_duration_ms: 650,
  word_progress: {
    practice_status: status === "CORRECT" ? "COMPLETED" : "IN_PROGRESS",
  },
});
const tick = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));
const sampleCount = () =>
  play.mock.calls.filter(
    ([text, options]) => text === "một" && options?.wordSample,
  ).length;
async function start(
  refresh = async () => {},
  target = word,
  onSelectWord = vi.fn(),
  words = [target],
) {
  await act(async () => {
    render(
      <DifficultWordPracticePanel
        child={{
          id: "child",
          parent_id: "parent",
          alias: "An",
          grade: 1,
          settings: {},
          created_at: "",
        }}
        word={target}
        words={words}
        onSelectWord={onSelectWord}
        onClose={vi.fn()}
        onProgressSaved={refresh}
      />,
    );
  });
  click("Bắt đầu luyện");
  await tick(SHORT_WORD_CAPTURE_CONFIG.acousticSettleMs + 30);
}
async function say(text: string, final = true) {
  act(() =>
    recognitions[recognitions.length - 1].onresult?.({
      resultIndex: 0,
      results: [{ isFinal: final, 0: { transcript: text, confidence: 0.95 } }],
    }),
  );
  const stop = screen.queryByRole("button", { name: "Dừng ghi âm" });
  if (stop) fireEvent.click(stop);
  await tick(SHORT_WORD_CAPTURE_CONFIG.acousticSettleMs + 30);
}
describe("hands-free word coaching", () => {
  beforeEach(() => {
    allowFixtureSpeechUpload();
    vi.useFakeTimers();
    vi.clearAllMocks();
    recognitions.length = 0;
    evaluate.mockReset();
    vi.stubGlobal("SpeechRecognition", Recognition);
    recorder.getQuality.mockReturnValue({
      status: "SPEECH_DETECTED",
      durationMs: 650,
      rms: 0,
      speechDurationMs: 100,
    });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const target = {
    ...word,
    sources: [{ context_phrase: "Bé có một bông hoa.", last_seen_at: "" }],
  };
  const next = { ...word, normalized_word: "có", display_text: "có" };

  it("leaves the first mismatch for self-correction and advances only after success", async () => {
    const selectWord = vi.fn();
    evaluate
      .mockResolvedValueOnce(result("INCORRECT", "mốt"))
      .mockResolvedValueOnce(result("CORRECT", "một"));
    await start(undefined, target, selectWord, [target, next]);
    await say("mốt");
    expect(screen.queryByTestId("practice-phrase-prompt")).toBeNull();
    expect(spell).not.toHaveBeenCalled();
    expect(sampleCount()).toBe(0);
    expect(selectWord).not.toHaveBeenCalled();
    await say("một");
    expect(screen.getByTestId("word-mastery-outcome")).toHaveTextContent(
      "Con tự sửa đúng rồi",
    );
    expect(evaluate.mock.calls.map(([, input]) => input.assisted)).toEqual([
      false,
      false,
    ]);
    await tick(SHORT_WORD_CAPTURE_CONFIG.autoAdvanceCorrectMs + 30);
    expect(selectWord).toHaveBeenCalledWith("có", { autoStart: true });
  });

  it("spells after two clear mismatches, models a phrase on the third and lets the child choose", async () => {
    const selectWord = vi.fn();
    for (let turn = 0; turn < 3; turn++) {
      evaluate.mockResolvedValueOnce(result("INCORRECT", "mốt"));
    }
    await start(undefined, target, selectWord, [target, next]);
    await say("mốt");
    expect(spell).not.toHaveBeenCalled();
    await say("mốt");
    expect(spell).toHaveBeenCalledOnce();
    expect(
      spell.mock.calls[0][0].steps.some(
        (step) => step.kind === "context_phrase",
      ),
    ).toBe(false);
    expect(screen.queryByTestId("practice-phrase-prompt")).toBeNull();
    await say("mốt");
    expect(screen.getByTestId("practice-phrase-prompt")).toHaveTextContent(
      /^một bông hoa$/,
    );
    expect(
      play.mock.calls.filter(([text]) => text === "một bông hoa"),
    ).toHaveLength(1);
    expect(spell).toHaveBeenCalledOnce();
    expect(evaluate.mock.calls.map(([, input]) => input.assisted)).toEqual([
      false,
      false,
      true,
    ]);
    await tick(20_000);
    expect(recorder.start).toHaveBeenCalledTimes(3);
    expect(selectWord).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Tiếp tục thử" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Tạm dừng" })).toBeEnabled();
  });

  it("never reveals an answer or advances on two uncertain turns", async () => {
    const selectWord = vi.fn();
    evaluate
      .mockResolvedValueOnce(result("UNCERTAIN", "mốt"))
      .mockResolvedValueOnce(result("UNCERTAIN", "mốt"));
    await start(undefined, target, selectWord, [target, next]);
    await say("mốt");
    await say("mốt");
    await tick(20_000);
    expect(screen.queryByTestId("practice-phrase-prompt")).toBeNull();
    expect(spell).not.toHaveBeenCalled();
    expect(sampleCount()).toBe(0);
    expect(
      play.mock.calls.filter(
        ([text]) => text === "Cô chưa nghe rõ. Con đọc lại nhé.",
      ),
    ).toHaveLength(1);
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(recorder.start).toHaveBeenCalledTimes(2);
    expect(selectWord).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Tiếp tục thử" })).toBeEnabled();
  });

  it("ngắt mic khi mở nghĩa và không chấm giọng đọc ví dụ thành bài của bé", async () => {
    await start();
    expect(recorder.start).toHaveBeenCalledTimes(1);
    recorder.cancel.mockClear();
    fireEvent.click(screen.getByTestId("phonics-tab-meaning"));
    expect(recorder.cancel).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Dừng ghi âm" })).toBeNull();
    await tick(15_000);
    expect(evaluate).not.toHaveBeenCalled();
    expect(recorder.start).toHaveBeenCalledTimes(1);
  });

  it("plays just the requested sample per explicit help request and never scores the request", async () => {
    await start();
    const openCalls = play.mock.calls.length;
    await say("Con không biết đọc.");
    expect(play.mock.calls.slice(openCalls)).toEqual([
      [
        "một",
        expect.objectContaining({
          wordSample: true,
          cacheScope: expect.stringMatching(/^(CATALOG|PRIVATE)$/),
          onPlay: expect.any(Function),
        }),
      ],
    ]);
    expect(recorder.start).toHaveBeenCalledTimes(2);
    await say("Con không biết.");
    expect(evaluate).not.toHaveBeenCalled();
    expect(recorder.start).toHaveBeenCalledTimes(3);
    expect(sampleCount()).toBe(2);
    expect(spell).not.toHaveBeenCalled();
  });

  it("prompts once for silence, then waits at the same word for listening, retry or rest", async () => {
    recorder.getQuality.mockReturnValue({
      status: "SILENCE",
      durationMs: 4500,
      rms: 0,
      speechDurationMs: 0,
    });
    await start();
    await tick(4_600);
    expect(sampleCount()).toBe(0);
    await tick(4_700);
    expect(sampleCount()).toBe(0);
    await tick(10_000);
    expect(
      play.mock.calls.filter(
        ([text]) => text === "Cô đang nghe. Con thử đọc nhé.",
      ),
    ).toHaveLength(1);
    expect(recorder.start).toHaveBeenCalledTimes(2);
    expect(evaluate).not.toHaveBeenCalled();
    expect(spell).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Tiếp tục thử" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Tạm dừng" })).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Nghe phát âm mẫu" }),
    ).toBeEnabled();
  });

  it("uses server-only help, accepts the guided read and shows success while refresh is pending", async () => {
    evaluate
      .mockResolvedValueOnce(result("UNCERTAIN", "con chưa biết"))
      .mockResolvedValueOnce(result("CORRECT", "một"));
    await start(() => new Promise<void>(() => {}));
    await say("con chưa biết", false);
    expect(evaluate.mock.calls[0][1].browser_transcript).toBeUndefined();
    expect(sampleCount()).toBe(1);
    await say("một");
    expect(screen.getByText("Hoàn thành từ này")).toBeVisible();
    const stage = screen.getByRole("heading", { name: "một" }).parentElement!;
    expect(stage).toHaveClass("bg-emerald-50");
    expect(stage).toHaveAttribute("data-capture-ms", "650");
    click("Nghe phát âm mẫu");
    await tick(0);
    expect(sampleCount()).toBe(2);
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  it("keeps the unsaved turn when a child listens to a sample after a lost reply", async () => {
    evaluate
      .mockRejectedValueOnce(
        new ServiceError({
          code: "STT_TEMPORARILY_UNAVAILABLE",
          message: "Service unavailable",
          status: 503,
          request_id: "fixture",
          retryable: true,
        }),
      )
      .mockResolvedValueOnce(result("CORRECT", "một"));
    await start();
    await say("một");
    expect(
      screen.getByRole("button", { name: "Lưu lại kết quả" }),
    ).toBeEnabled();
    click("Nghe phát âm mẫu");
    await tick(SHORT_WORD_CAPTURE_CONFIG.acousticSettleMs + 100);
    expect(recorder.start).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Đang nghe:/)).not.toBeInTheDocument();
    expect(screen.queryByText("Service unavailable")).not.toBeInTheDocument();
    expect(screen.getByText(/không cần đọc lại/i)).toBeVisible();
    click("Lưu lại kết quả");
    await tick(0);
    const [first, second] = evaluate.mock.calls;
    expect(first[1].request_id).toBe(second[1].request_id);
    expect(first[1].audio).toBe(second[1].audio);
    expect(second[1].assisted).toBe(first[1].assisted);
    expect(screen.getByTestId("word-mastery-outcome")).toHaveAttribute(
      "data-mastery-outcome",
      "FIRST_PASS_CORRECT",
    );
    expect(screen.getByText("Hoàn thành từ này")).toBeVisible();
    expect(recorder.start).toHaveBeenCalledTimes(1);
  });

  it.each([
    { kind: "sample", heard: true },
    { kind: "sample", heard: false },
    { kind: "phonics", heard: true },
    { kind: "phonics", heard: false },
  ])(
    "tracks interrupted $kind by first audio, not by tap or completion (heard=$heard)",
    async ({ kind, heard }) => {
      evaluate.mockResolvedValueOnce(result("CORRECT", "một"));
      await start();
      click("Tạm dừng");
      await tick(0);
      let firstSound!: () => void;
      let finish!: () => void;
      const pending = (_input: unknown, options?: { onPlay?: () => void }) =>
        new Promise<void>((resolve) => {
          firstSound = () => options?.onPlay?.();
          finish = resolve;
        });
      if (kind === "sample") {
        play.mockImplementationOnce(pending);
        click("Nghe phát âm mẫu");
      } else {
        spell.mockImplementationOnce(pending);
        click("Nghe đánh vần");
      }
      await tick(0);
      expect(firstSound).toBeTypeOf("function");
      if (heard) act(() => firstSound());
      if (kind === "phonics") click("Tạm dừng");
      click("Tiếp tục luyện");
      await tick(SHORT_WORD_CAPTURE_CONFIG.acousticSettleMs + 30);
      // A delayed event from the previous playback cannot mark this turn.
      await act(async () => {
        if (!heard) firstSound();
        finish();
      });
      await tick(0);
      await say("một");
      expect(evaluate).toHaveBeenCalledOnce();
      expect(evaluate.mock.calls[0][1].assisted).toBe(heard);
      expect(screen.getByTestId("word-mastery-outcome")).toHaveAttribute(
        "data-mastery-outcome",
        !heard
          ? "FIRST_PASS_CORRECT"
          : kind === "phonics"
            ? "CORRECT_AFTER_SPELLING"
            : "CORRECT_AFTER_HINT",
      );
    },
  );

  it("praises a guided read without announcing a completed word or list", async () => {
    evaluate.mockResolvedValueOnce({
      ...result("CORRECT", "một"),
      resolved_in_session: false,
      word_progress: {
        practice_status: "IN_PROGRESS",
        practice_correct_count: 0,
        practice_assisted_count: 1,
      },
    });
    await start();
    click("Tạm dừng");
    click("Nghe phát âm mẫu");
    await tick(0);
    click("Tiếp tục luyện");
    await tick(SHORT_WORD_CAPTURE_CONFIG.acousticSettleMs + 30);
    await say("một");
    expect(evaluate.mock.calls[0][1].assisted).toBe(true);
    expect(screen.getByTestId("word-mastery-outcome")).toHaveTextContent(
      "Đọc đúng sau gợi ý",
    );
    expect(screen.queryByText("Hoàn thành từ này")).toBeNull();
    expect(
      play.mock.calls.some(([text]) => text.includes("hoàn thành hết tất cả")),
    ).toBe(false);
    expect(
      screen.getByRole("button", { name: "Đọc lại từ này" }),
    ).toBeEnabled();
  });

  it("lets the child stop a word sample from the same button without replaying it or starting the mic", async () => {
    await start();
    click("Tạm dừng");
    await tick(0);
    const starts = recorder.start.mock.calls.length;
    let finish!: () => void;
    play.mockImplementationOnce(
      (_input, options) =>
        new Promise<void>((resolve) => {
          finish = resolve;
          options?.onPlay?.();
        }),
    );
    click("Nghe phát âm mẫu");
    await tick(0);
    expect(
      screen.queryByRole("button", { name: "Nghe phát âm mẫu" }),
    ).toBeNull();
    click("Dừng mẫu");
    expect(
      screen.getByRole("button", { name: "Nghe phát âm mẫu" }),
    ).toBeEnabled();
    await act(async () => finish());
    await tick(SHORT_WORD_CAPTURE_CONFIG.acousticSettleMs + 30);
    expect(sampleCount()).toBe(1);
    expect(recorder.start).toHaveBeenCalledTimes(starts);
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("retains a hint heard before the recording across a save retry", async () => {
    evaluate
      .mockRejectedValueOnce(new Error("Lost reply"))
      .mockResolvedValueOnce(result("CORRECT", "một"));
    await start();
    await say("Con không biết đọc.");
    await say("một");
    click("Lưu lại kết quả");
    await tick(0);
    expect(evaluate.mock.calls.map(([, input]) => input.assisted)).toEqual([
      true,
      true,
    ]);
    expect(screen.getByTestId("word-mastery-outcome")).toHaveAttribute(
      "data-mastery-outcome",
      "CORRECT_AFTER_HINT",
    );
  });

  it("uses the new hint for a deliberate rereading, never reusing the previous request", async () => {
    evaluate
      .mockRejectedValueOnce(new Error("Lost reply"))
      .mockResolvedValueOnce(result("CORRECT", "một"));
    await start();
    await say("một");
    click("Nghe phát âm mẫu");
    await tick(SHORT_WORD_CAPTURE_CONFIG.acousticSettleMs + 30);
    expect(recorder.start).toHaveBeenCalledTimes(1);
    click("Đọc lại từ này");
    await tick(SHORT_WORD_CAPTURE_CONFIG.acousticSettleMs + 30);
    expect(recorder.start).toHaveBeenCalledTimes(2);
    await say("một");
    const [first, second] = evaluate.mock.calls;
    expect(second[1].request_id).not.toBe(first[1].request_id);
    expect(first[1].assisted).toBe(false);
    expect(second[1].assisted).toBe(true);
    expect(screen.getByTestId("word-mastery-outcome")).toHaveAttribute(
      "data-mastery-outcome",
      "CORRECT_AFTER_HINT",
    );
  });

  it.each(["Nghe từ", "Nghe đánh vần", "Đọc lại"])(
    "keeps the in-flight score when the child taps %s in the lesson",
    async (label) => {
      let finish!: (value: unknown) => void;
      evaluate.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const saved = vi.fn(async () => {});
      await start(saved, target, vi.fn(), [target, next]);
      await say("một");
      expect(screen.getByText("Đang kiểm tra")).toBeVisible();
      const request = evaluate.mock.calls[0];
      const button = screen.getByRole("button", { name: label });
      fireEvent.click(button);
      await tick(SHORT_WORD_CAPTURE_CONFIG.acousticSettleMs + 30);
      await act(async () => finish(result("CORRECT", "một")));
      await tick(0);
      expect(request[2].aborted).toBe(false);
      expect(saved).toHaveBeenCalledOnce();
      expect(screen.getByText("Hoàn thành từ này")).toBeVisible();
      expect(evaluate).toHaveBeenCalledOnce();
      expect(recorder.start).toHaveBeenCalledOnce();
      expect(sampleCount()).toBe(0);
      expect(spell).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: label })).toBeEnabled();
    },
  );

  it.each(["Nghe đánh vần", "Nghĩa & Ví dụ", "Lỗi nghe mẫu", "Lỗi lời khen"])(
    "preserves a saved correct reading and the next word after %s",
    async (action) => {
      evaluate.mockResolvedValueOnce(result("CORRECT", "một"));
      await start(undefined, target, vi.fn(), [target, next]);
      if (action === "Lỗi lời khen")
        play.mockRejectedValueOnce(new Error("offline"));
      await say("một");
      if (action === "Nghe đánh vần") click(action);
      if (action === "Nghĩa & Ví dụ")
        fireEvent.click(screen.getByTestId("phonics-tab-meaning"));
      if (action === "Lỗi nghe mẫu") {
        play.mockRejectedValueOnce(new Error("offline"));
        click("Nghe phát âm mẫu");
      }
      await tick(0);
      expect(screen.queryByText("Hoàn thành từ này")).not.toBeNull();
      expect(
        screen.getByRole("button", { name: /Sang từ tiếp theo/ }),
      ).toBeEnabled();
      expect(screen.getByTestId("word-mastery-outcome")).toHaveAttribute(
        "data-mastery-outcome",
        "FIRST_PASS_CORRECT",
      );
      expect(recorder.start).toHaveBeenCalledOnce();
      expect(evaluate).toHaveBeenCalledOnce();
    },
  );

  it.each(["empty", "unavailable", "older", "duplicate"] as const)(
    "keeps a newly saved reading when a late history reply is %s",
    async (kind) => {
      let resolve!: (data: DifficultWordPracticeHistoryDTO) => void;
      let reject!: (reason: Error) => void;
      const history = vi
        .spyOn(service, "getPracticeHistory")
        .mockImplementationOnce(
          () =>
            new Promise((ok, fail) => {
              resolve = ok;
              reject = fail;
            }),
        );
      const current = result("CORRECT", "một");
      evaluate.mockResolvedValueOnce({ ...current, attempt_number: 2 });
      try {
        await start();
        await say("một");
        expect(
          screen.getByText("Lịch sử luyện từ này (1 lượt)"),
        ).toBeInTheDocument();
        await act(async () => {
          if (kind === "unavailable") {
            reject(new Error("unavailable"));
            return;
          }
          const older: DifficultWordPracticeHistoryDTO["items"][number] = {
            attempt_id: kind === "duplicate" ? current.attempt_id : "older",
            normalized_word: "một",
            display_text: "một",
            attempt_number: 1,
            state: "COMPLETED",
            assessment_status: "UNCERTAIN",
            recognition_source: null,
            spoken_transcript: "mốt",
            confidence: null,
            audio_duration_ms: 800,
            assessment_version: 1,
            started_at: "2026-01-03T15:00:00Z",
            completed_at: "2026-01-03T15:01:00Z",
          };
          resolve({
            storage_ready: true,
            items: kind === "empty" ? [] : [older],
          });
        });
        await tick(0);
        expect(
          screen.getByText(
            `Lịch sử luyện từ này (${kind === "older" ? 2 : 1} lượt)`,
          ),
        ).toBeInTheDocument();
        const rows = document.querySelectorAll("details li");
        expect(rows[0]).toHaveTextContent("Lần #2");
        if (kind === "older") expect(rows[1]).toHaveTextContent("Lần #1");
      } finally {
        history.mockRestore();
      }
    },
  );

  it("keeps the voice picker from cancelling an outstanding score", async () => {
    let complete!: (value: unknown) => void;
    evaluate.mockImplementationOnce(
      () =>
        new Promise((ok) => {
          complete = ok;
        }),
    );
    await start();
    await say("một");
    const picker = screen.getByRole("button", { name: "Giọng đọc" });
    expect(picker).toBeDisabled();
    expect(screen.getByRole("button", { name: "Tạm dừng" })).toBeEnabled();
    await act(async () => complete(result("CORRECT", "một")));
    await tick(0);
    expect(picker).toBeEnabled();
    expect(screen.getByText("Hoàn thành từ này")).toBeVisible();
  });

  it.each(["Nghe từ", "Đọc lại", "Nghe đánh vần"])(
    "finishes microphone preparation when a child touches %s while waiting",
    async (label) => {
      let ready!: () => void;
      recorder.prepare.mockImplementationOnce(
        () =>
          new Promise<void>((ok) => {
            ready = ok;
          }),
      );
      await start();
      expect(screen.getByText("Chuẩn bị micro")).toBeVisible();
      expect(screen.getByRole("button", { name: "Giọng đọc" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Tạm dừng" })).toBeEnabled();
      click(label);
      await act(async () => ready());
      await tick(SHORT_WORD_CAPTURE_CONFIG.acousticSettleMs + 30);
      expect(recorder.prepare).toHaveBeenCalledOnce();
      expect(recorder.start).toHaveBeenCalledOnce();
      expect(screen.getByRole("button", { name: "Dừng ghi âm" })).toBeEnabled();
      expect(spell).not.toHaveBeenCalled();
      expect(sampleCount()).toBe(0);
    },
  );

  it("clears the spelling play indicator when the child pauses during a hint", async () => {
    evaluate.mockRejectedValueOnce(new Error("offline"));
    await start();
    await say("một");
    let finish!: () => void;
    spell.mockImplementationOnce(
      () =>
        new Promise<void>((ok) => {
          finish = ok;
        }),
    );
    click("Nghe đánh vần");
    await tick(0);
    expect(screen.getByRole("button", { name: "Dừng đánh vần" })).toBeEnabled();
    click("Tạm dừng");
    await act(async () => finish());
    await tick(0);
    expect(screen.queryByRole("button", { name: "Dừng đánh vần" })).toBeNull();
    expect(screen.getByRole("button", { name: "Nghe đánh vần" })).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Lưu lại kết quả" }),
    ).toBeEnabled();
    expect(recorder.start).toHaveBeenCalledOnce();
  });

  it("aborts a stalled evaluation, reuses the same recording and ID, and ignores a late reply", async () => {
    let late!: (value: unknown) => void;
    evaluate
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            late = resolve;
          }),
      )
      .mockResolvedValueOnce(result("CORRECT", "một"));
    await start();
    await say("một");
    await tick(15_000);
    expect(evaluate.mock.calls[0][2].aborted).toBe(true);
    click("Lưu lại kết quả");
    await tick(0);
    const [first, second] = evaluate.mock.calls;
    expect(first[1].request_id).toBe(second[1].request_id);
    expect(first[1].audio).toBe(second[1].audio);
    await act(async () => late(result("INCORRECT", "mốt")));
    expect(screen.getByText("Hoàn thành từ này")).toBeVisible();
    expect(recorder.start).toHaveBeenCalledTimes(1);
  });
});
