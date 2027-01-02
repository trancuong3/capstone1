import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComprehensionQuestion } from "@/components/reading/comprehension-question";
import type { ReadingServices } from "@/hooks/use-reading-services";
import { matchComprehensionVoiceInput } from "@/lib/reading/comprehension-voice-matcher";
import * as wasmStt from "@/lib/reading/browser-wasm-stt";
import * as voiceHealth from "@/lib/reading/voice-engine-status";
import * as preloader from "@/lib/reading/voice-preloader";
import {
  lockSessionVoice,
  resetVoiceLockAndPolicyForTests,
} from "@/lib/reading/session-voice-lock";
import {
  childFixture,
  TEST_SESSION_ID,
} from "@/test/fixtures/report-data-fixture";
import type { ComprehensionQuestionViewModelUI } from "@/types/reading";

const { servicesHook, speechPlayerMock } = vi.hoisted(() => ({
  servicesHook: vi.fn<() => ReadingServices>(),
  speechPlayerMock: {
    isPlaying: false,
    isPaused: false,
    fallbackNotice: null,
    play: vi.fn(),
    prefetch: vi.fn(),
    playWithWordTimings: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    stop: vi.fn(),
  },
}));

vi.mock("@/hooks/use-reading-services", () => ({
  useReadingServices: servicesHook,
}));
vi.mock("@/hooks/use-speech-player", () => ({
  useSpeechPlayer: () => speechPlayerMock,
}));

class QuizRecognition {
  static instances: QuizRecognition[] = [];
  static waitForMic = false;
  oncapturechange: ((ready: boolean) => void) | null = null;
  hasPendingUploads = vi.fn(() => false);
  hasPendingSpeech = vi.fn(() => false);
  continuous = true;
  interimResults = true;
  lang = "vi-VN";
  maxAlternatives = 1;
  onresult: ((event: unknown) => void) | null = null;
  onerror: ((event: { error?: string }) => void) | null = null;
  onend: (() => void) | null = null;
  stopped = false;
  startCount = 0;
  private results: Array<{
    isFinal: boolean;
    length: number;
    epoch?: number;
    sessionId?: string | null;
    pageId?: string | null;
    [index: number]: { transcript: string; confidence: number };
  }> = [];

  constructor() {
    QuizRecognition.instances.push(this);
  }
  start() {
    if (this.startCount > 0) {
      this.results = [];
    }
    this.startCount += 1;
    this.stopped = false;
    if (!QuizRecognition.waitForMic) this.oncapturechange?.(true);
  }
  stop() {
    this.stopped = true;
    this.onend?.();
  }
  say(
    transcript: string,
    confidence = 0.95,
    meta?: {
      epoch?: number;
      sessionId?: string | null;
      pageId?: string | null;
    },
  ) {
    this.sayAlternatives([{ transcript, confidence }], meta);
  }
  sayAlternatives(
    alts: ReadonlyArray<{ transcript: string; confidence?: number }>,
    meta?: {
      epoch?: number;
      sessionId?: string | null;
      pageId?: string | null;
    },
  ) {
    const entry: {
      isFinal: boolean;
      length: number;
      epoch?: number;
      sessionId?: string | null;
      pageId?: string | null;
      [index: number]: { transcript: string; confidence: number };
    } = {
      isFinal: true,
      length: alts.length,
      epoch: meta?.epoch,
      sessionId: meta?.sessionId,
      pageId: meta?.pageId,
    };
    alts.forEach((alt, idx) => {
      entry[idx] = {
        transcript: alt.transcript,
        confidence: alt.confidence ?? 0.95,
      };
    });
    this.results.push(entry);
    this.onresult?.({
      resultIndex: this.results.length - 1,
      results: [...this.results],
    });
  }
  sayInterim(
    transcript: string,
    meta?: {
      epoch?: number;
      sessionId?: string | null;
      pageId?: string | null;
    },
  ) {
    this.onresult?.({
      resultIndex: this.results.length,
      results: [
        ...this.results,
        {
          isFinal: false,
          length: 1,
          epoch: meta?.epoch,
          sessionId: meta?.sessionId,
          pageId: meta?.pageId,
          0: { transcript, confidence: 0 },
        },
      ],
    });
  }
}

const lastRec = () =>
  QuizRecognition.instances[QuizRecognition.instances.length - 1];

async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

let previousRecognition: PropertyDescriptor | undefined;

beforeEach(() => {
  QuizRecognition.instances.length = 0;
  QuizRecognition.waitForMic = false;
  previousRecognition = Object.getOwnPropertyDescriptor(
    window,
    "SpeechRecognition",
  );
  Object.defineProperty(window, "SpeechRecognition", {
    configurable: true,
    value: QuizRecognition,
  });
  speechPlayerMock.play.mockReset().mockResolvedValue(undefined);
  speechPlayerMock.prefetch.mockReset().mockResolvedValue(undefined);
  speechPlayerMock.stop.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetVoiceLockAndPolicyForTests();
  if (previousRecognition) {
    Object.defineProperty(window, "SpeechRecognition", previousRecognition);
  } else {
    Reflect.deleteProperty(window, "SpeechRecognition");
  }
});

function makeQuizQuestion(
  position: number,
  total: number,
  prompt: string,
  choices: readonly [string, string, string],
): ComprehensionQuestionViewModelUI {
  return {
    question: {
      id: `80000000-0000-4000-8000-00000000000${position}`,
      type: "FACTUAL",
      prompt,
      page_revision_id: "70000000-0000-4000-8000-000000000001",
      source_span: {
        start_word_index: 0,
        end_word_index_exclusive: 3,
        sentence_index: null,
      },
      difficulty: 1,
      answered: false,
    },
    progress_label: `Câu ${position}/${total}`,
    choices: [
      { id: "A", label: choices[0], value: choices[0] },
      { id: "B", label: choices[1], value: choices[1] },
      { id: "C", label: choices[2], value: choices[2] },
    ],
    position,
    total,
  };
}

describe("comprehension voice matcher (G24)", () => {
  const choices = [
    { id: "A", label: "Con mèo", value: "Con mèo" },
    { id: "B", label: "Con cá vàng", value: "Con cá vàng" },
    { id: "C", label: "Ông mặt trời", value: "Ông mặt trời" },
  ];

  it.each([
    ["A", "A", "letter"],
    ["đáp án a", "A", "letter"],
    ["bê", "B", "letter"],
    ["con chọn bê", "B", "letter"],
    ["xê", "C", "letter"],
    ["đáp án xê", "C", "letter"],
    ["câu một", "A", "ordinal"],
    ["chọn câu hai", "B", "ordinal"],
    ["số 3", "C", "ordinal"],
    ["con cá vàng", "B", "content"],
    ["ông mặt trời", "C", "content"],
  ] as const)("maps '%s' -> choice %s (%s)", (spoken, expectedId, kind) => {
    const matched = matchComprehensionVoiceInput(spoken, choices);
    expect(matched).toMatchObject({
      type: "CHOICE",
      matchedBy: kind,
      choice: { id: expectedId },
    });
  });

  it("ignores ambiguous speech ('a hay bê') and recognises replay/stop commands", () => {
    expect(matchComprehensionVoiceInput("a hay bê", choices)).toEqual({
      type: "NONE",
    });
    expect(matchComprehensionVoiceInput("cô đọc lại", choices)).toEqual({
      type: "REPLAY",
    });
    expect(matchComprehensionVoiceInput("dừng lại", choices)).toEqual({
      type: "STOP",
    });
  });
});

describe("hands-free voice comprehension quiz flow (G24)", () => {
  async function openClueQuestion(
    getClue = vi.fn().mockResolvedValue("Chú mèo thích nằm …"),
    choiceCount = 3,
  ) {
    vi.useFakeTimers();
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const base = makeQuizQuestion(1, 1, "Chú mèo thích nằm ở đâu?", [
      "Bên cửa sổ",
      "Trên mái nhà",
      "Dưới gầm bàn",
    ]);
    const question = {
      ...base,
      choices: [
        ...base.choices,
        { id: "D", label: "Trên ghế", value: "Trên ghế" },
      ].slice(0, choiceCount),
    };
    const submitAnswer = vi.fn().mockReturnValue(new Promise(() => {}));
    const skipQuestion = vi.fn();
    servicesHook.mockReturnValue({
      comprehensionService: {
        getQuestion: vi.fn().mockResolvedValue(question),
        getClue,
        submitAnswer,
        skipQuestion,
      },
    } as unknown as ReadingServices);
    render(
      <ComprehensionQuestion
        child={childFixture}
        onComplete={vi.fn()}
        sessionId={TEST_SESSION_ID}
      />,
    );
    await tick(50);
    now += 3_000;
    speechPlayerMock.play.mockClear();
    return {
      getClue,
      submitAnswer,
      skipQuestion,
      question,
      advance: () => {
        now += 3_000;
      },
    };
  }

  it.each([
    [2, "A, B"],
    [3, "A, B, C"],
    [4, "A, B, C, D"],
  ] as const)(
    "offers exactly the %i available letters while listening",
    async (count, letters) => {
      await openClueQuestion(undefined, count);
      expect(screen.getByText(`Chạm đáp án hoặc nói ${letters}`)).toBeVisible();
      expect(
        screen.getByText("Con cũng có thể đọc nội dung đáp án."),
      ).toBeVisible();
    },
  );

  it("waits for microphone frames, counts only listening time and never speaks a fixed list of letters", async () => {
    QuizRecognition.waitForMic = true;
    const { submitAnswer } = await openClueQuestion(undefined, 4);
    await tick(15_000);
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
    expect(screen.queryByText("Đang nghe bé nói")).not.toBeInTheDocument();
    expect(screen.getByText("Chạm vào đáp án con chọn.")).toBeVisible();
    act(() => lastRec().oncapturechange?.(true));
    expect(screen.getByText("Chạm đáp án hoặc nói A, B, C, D")).toBeVisible();
    await tick(9_999);
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
    await tick(1);
    expect(speechPlayerMock.play).toHaveBeenCalledOnce();
    expect(speechPlayerMock.play.mock.calls[0]?.[0]).not.toMatch(/A, B, C/);
    expect(submitAnswer).not.toHaveBeenCalled();
  });

  it("does not restart a paused question on a late readiness notification", async () => {
    QuizRecognition.waitForMic = true;
    const { submitAnswer } = await openClueQuestion();
    const ready = lastRec().oncapturechange;
    expect(ready).toBeTypeOf("function");
    fireEvent.click(screen.getByRole("button", { name: /Tạm dừng nghe/ }));
    act(() => ready?.(true));
    await tick(30_000);
    expect(screen.queryByText("Đang nghe bé nói")).not.toBeInTheDocument();
    expect(screen.getByText("Chạm vào đáp án con chọn.")).toBeVisible();
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
    expect(submitAnswer).not.toHaveBeenCalled();
  });

  it("suspends the reminder across a network gap and waits for fresh audio after restart", async () => {
    await openClueQuestion(undefined, 2);
    await tick(9_200);
    QuizRecognition.waitForMic = true;
    const rec = lastRec();
    act(() => {
      rec.onerror?.({ error: "network" });
      rec.onend?.();
    });
    expect(screen.queryByText("Đang nghe bé nói")).not.toBeInTheDocument();
    await tick(15_000);
    expect(rec.startCount).toBe(2);
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
    act(() => rec.oncapturechange?.(true));
    expect(screen.getByText("Chạm đáp án hoặc nói A, B")).toBeVisible();
    await tick(900);
    expect(speechPlayerMock.play).toHaveBeenCalledOnce();
    expect(speechPlayerMock.play.mock.calls[0]?.[0]).not.toMatch(/A, B, C/);
  });

  it("never interrupts a word in flight at the silence deadline", async () => {
    const { submitAnswer, question } = await openClueQuestion();
    lastRec().hasPendingUploads.mockReturnValue(true);
    await tick(11_000);
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
    lastRec().hasPendingUploads.mockReturnValue(false);
    act(() => lastRec().say("con chọn B"));
    await tick(1_000);
    expect(submitAnswer).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION_ID,
      question.question.id,
      "Trên mái nhà",
    );
  });

  it("keeps a late spoken answer instead of stopping the mic at the 12-second break", async () => {
    QuizRecognition.waitForMic = true;
    const { submitAnswer, question, advance } = await openClueQuestion(
      undefined,
      4,
    );
    act(() => lastRec().oncapturechange?.(true));
    await tick(10_000);
    expect(speechPlayerMock.play).toHaveBeenCalledOnce();
    expect(QuizRecognition.instances).toHaveLength(2);
    act(() => lastRec().oncapturechange?.(true));
    await tick(11_999);
    const rec = lastRec();
    expect(rec.stopped).toBe(false);
    rec.hasPendingUploads.mockReturnValue(true);
    await tick(750);
    expect(rec.stopped).toBe(false);
    advance();
    rec.hasPendingUploads.mockReturnValue(false);
    act(() => rec.say("con chọn D"));
    await tick(1_000);
    expect(submitAnswer).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION_ID,
      question.question.id,
      "Trên ghế",
    );
    expect(speechPlayerMock.play).toHaveBeenCalledOnce();
  });

  function partialClip() {
    return Object.assign(new Error("simulated external pause"), {
      name: "PartialPlaybackError",
    });
  }

  it.each([0, 1, 2, 3, 4, 5])(
    "stops at interrupted quiz clip %i and replays only that clip with capture off",
    async (cut) => {
      const { submitAnswer, skipQuestion } = await openClueQuestion(
        undefined,
        4,
      );
      const first = lastRec();
      const previous = QuizRecognition.instances.length;
      const replay = screen.getByRole("button", { name: "Nghe lại" });
      for (let i = 0; i < cut; i++)
        speechPlayerMock.play.mockResolvedValueOnce(undefined);
      speechPlayerMock.play.mockRejectedValueOnce(partialClip());
      fireEvent.click(replay);
      await tick(30_000);
      expect(first.stopped).toBe(true);
      expect(QuizRecognition.instances).toHaveLength(previous);
      expect(speechPlayerMock.play).toHaveBeenCalledTimes(cut + 1);
      expect(screen.getByText(/Âm thanh bị gián đoạn/)).toBeVisible();
      const interrupted = speechPlayerMock.play.mock.calls[cut];
      if (cut === 3) expect(interrupted[0]).toContain("Dưới gầm bàn");
      const letter = cut >= 1 && cut <= 4 ? "ABCD"[cut - 1] : null;
      if (letter) {
        expect(replay).toHaveAccessibleDescription(`Chỉ đọc đáp án ${letter}`);
        expect(screen.getByText(/Âm thanh bị gián đoạn/)).toHaveTextContent(
          `Nghe lại riêng đáp án ${letter}`,
        );
      } else {
        expect(replay).not.toHaveAttribute("aria-describedby");
      }
      expect(
        screen.getByRole("button", { name: "Bật nghe giọng nói" }),
      ).toBeEnabled();
      for (let n = 0; n < 2; n++) {
        speechPlayerMock.play.mockClear();
        fireEvent.click(replay);
        await tick(30_000);
        expect(speechPlayerMock.play.mock.calls).toEqual([interrupted]);
        expect(QuizRecognition.instances).toHaveLength(previous);
        if (letter)
          expect(replay).toHaveAccessibleDescription(
            `Chỉ đọc đáp án ${letter}`,
          );
        expect(screen.queryByText(/Âm thanh bị gián đoạn/)).toBeNull();
        expect(submitAnswer).not.toHaveBeenCalled();
        expect(skipQuestion).not.toHaveBeenCalled();
      }
      fireEvent.click(screen.getByRole("button", { name: /Trên ghế/ }));
      await tick(1);
      expect(submitAnswer).toHaveBeenCalledOnce();
      expect(QuizRecognition.instances).toHaveLength(previous);
    },
  );

  it.each([
    ["before replay", false],
    ["while replaying", true],
  ] as const)(
    "keeps only interrupted C on an explicit tap after a background round trip %s",
    async (_, playing) => {
      const { submitAnswer, skipQuestion } = await openClueQuestion(
        undefined,
        4,
      );
      const previous = QuizRecognition.instances.length;
      const replay = screen.getByRole("button", { name: "Nghe lại" });
      for (let i = 0; i < 3; i++)
        speechPlayerMock.play.mockResolvedValueOnce(undefined);
      speechPlayerMock.play.mockRejectedValueOnce(partialClip());
      fireEvent.click(replay);
      await tick(120);
      const clip = speechPlayerMock.play.mock.calls[3];
      expect(clip[0]).toContain("Dưới gầm bàn");
      expect(replay).toHaveAccessibleDescription("Chỉ đọc đáp án C");
      speechPlayerMock.play.mockClear();
      const pending = Promise.withResolvers<void>();
      if (playing) {
        speechPlayerMock.play.mockReturnValueOnce(pending.promise);
        fireEvent.click(replay);
        await tick(10);
        expect(speechPlayerMock.play.mock.calls).toEqual([clip]);
        expect(replay).toBeDisabled();
        speechPlayerMock.play.mockClear();
      }

      fireEvent(document, new Event("viread:android-background"));
      fireEvent(window, new Event("pagehide"));
      if (playing) await act(async () => pending.reject(partialClip()));
      fireEvent(window, new Event("viread:android-resume"));
      fireEvent(window, new Event("pageshow"));
      fireEvent(window, new Event("focus"));
      await tick(30_000);
      expect(speechPlayerMock.play).not.toHaveBeenCalled();
      expect(QuizRecognition.instances).toHaveLength(previous);
      expect(replay).toBeEnabled();
      expect.soft(replay).toHaveAccessibleDescription("Chỉ đọc đáp án C");
      fireEvent.click(replay);
      await tick(30_000);
      expect(speechPlayerMock.play.mock.calls).toEqual([clip]);
      expect(QuizRecognition.instances).toHaveLength(previous);
      expect(submitAnswer).not.toHaveBeenCalled();
      expect(skipQuestion).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["page", "success"],
    ["tab", "error"],
    ["android", "late"],
  ] as const)(
    "holds the first unfinished C when %s suspends before its %s outcome",
    async (surface, outcome) => {
      const { submitAnswer, skipQuestion } = await openClueQuestion(
        undefined,
        4,
      );
      const count = QuizRecognition.instances.length;
      const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
      const pending = Promise.withResolvers<void>();
      const replay = screen.getByRole("button", { name: "Nghe lại" });
      for (let i = 0; i < 3; i++)
        speechPlayerMock.play.mockResolvedValueOnce(undefined);
      speechPlayerMock.play.mockReturnValueOnce(pending.promise);
      fireEvent.click(replay);
      await tick(30);
      const clip = speechPlayerMock.play.mock.calls[3];
      expect(clip[0]).toContain("Đáp án C:");
      speechPlayerMock.play.mockClear();
      if (surface === "tab") {
        hidden.mockReturnValue(true);
        fireEvent(document, new Event("visibilitychange"));
      } else if (surface === "android") {
        fireEvent(document, new Event("viread:android-background"));
      }
      fireEvent(window, new Event("pagehide"));
      if (outcome === "error")
        await act(async () => pending.reject(partialClip()));
      if (outcome === "success") await act(async () => pending.resolve());
      hidden.mockReturnValue(false);
      fireEvent(document, new Event("visibilitychange"));
      fireEvent(window, new Event("pageshow"));
      fireEvent(window, new Event("viread:android-resume"));
      await tick(30_000);
      expect(speechPlayerMock.play).not.toHaveBeenCalled();
      expect(QuizRecognition.instances).toHaveLength(count);
      expect(replay).toHaveAccessibleDescription("Chỉ đọc đáp án C");
      expect(screen.getByText(/Nghe lại riêng đáp án C/)).toBeVisible();
      const retry = Promise.withResolvers<void>();
      speechPlayerMock.play.mockReturnValueOnce(retry.promise);
      fireEvent.click(replay);
      if (outcome === "late")
        await act(async () => pending.reject(partialClip()));
      await tick(20);
      expect(replay).toBeDisabled();
      await act(async () => retry.resolve());
      await tick(30_000);
      expect(speechPlayerMock.play.mock.calls).toEqual([clip]);
      expect(QuizRecognition.instances).toHaveLength(count);
      expect(submitAnswer).not.toHaveBeenCalled();
      expect(skipQuestion).not.toHaveBeenCalled();
    },
  );

  it.each(["clue", "settings"])(
    "remembers C after opening %s without a new answer",
    async (tool) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockRejectedValue(new TypeError("Offline")),
      );
      const { submitAnswer, getClue } = await openClueQuestion(undefined, 4);
      const count = QuizRecognition.instances.length;
      const replay = screen.getByRole("button", { name: "Nghe lại" });
      for (let i = 0; i < 3; i++)
        speechPlayerMock.play.mockResolvedValueOnce(undefined);
      speechPlayerMock.play.mockRejectedValueOnce(partialClip());
      fireEvent.click(replay);
      await tick(30);
      const clip = speechPlayerMock.play.mock.calls[3];
      expect(replay).toHaveAccessibleDescription("Chỉ đọc đáp án C");
      speechPlayerMock.play.mockClear();
      if (tool === "clue") {
        fireEvent.click(screen.getByRole("button", { name: /Gợi ý/ }));
        await tick(100);
        expect(getClue).toHaveBeenCalledOnce();
        expect(screen.getByText("Chú mèo thích nằm …")).toBeVisible();
      } else {
        fireEvent.click(screen.getByRole("button", { name: /Giọng đọc/ }));
        await tick(100);
        fireEvent.click(screen.getByRole("button", { name: "Đóng hộp thoại" }));
      }
      await tick(1_000);
      expect(replay).toHaveAccessibleDescription("Chỉ đọc đáp án C");
      fireEvent.click(replay);
      await tick(30_000);
      expect(speechPlayerMock.play.mock.calls).toEqual([clip]);
      expect(QuizRecognition.instances).toHaveLength(count);
      expect(submitAnswer).not.toHaveBeenCalled();
    },
  );

  it.each(["saving", "showing feedback"])(
    "resumes the silent reveal after choosing by hand and leaving while %s",
    async (stage) => {
      vi.useFakeTimers();
      const question = makeQuizQuestion(1, 1, "Mèo thích gì?", [
        "Cá",
        "Rau",
        "Quả",
      ]);
      const saved = Promise.withResolvers<{
        question_id: string;
        submitted_answer: string;
        correct_answer: string;
        is_correct: boolean;
      }>();
      const submitAnswer = vi.fn().mockReturnValue(saved.promise);
      const onComplete = vi.fn();
      servicesHook.mockReturnValue({
        comprehensionService: {
          getQuestion: vi.fn().mockResolvedValue(question),
          submitAnswer,
        },
      } as unknown as ReadingServices);
      for (let i = 0; i < 3; i++)
        speechPlayerMock.play.mockResolvedValueOnce(undefined);
      speechPlayerMock.play.mockRejectedValueOnce(partialClip());
      render(
        <ComprehensionQuestion
          child={childFixture}
          sessionId={TEST_SESSION_ID}
          onComplete={onComplete}
        />,
      );
      await tick(50);
      expect(screen.getByText(/Nghe lại riêng đáp án C/)).toBeVisible();
      speechPlayerMock.play.mockClear();
      fireEvent.click(screen.getByRole("button", { name: /Rau/ }));
      if (stage === "saving") fireEvent(window, new Event("pagehide"));
      await act(async () =>
        saved.resolve({
          question_id: question.question.id,
          submitted_answer: "Rau",
          correct_answer: "Cá",
          is_correct: false,
        }),
      );
      await tick(800);
      if (stage === "showing feedback")
        fireEvent(window, new Event("pagehide"));
      await tick(12_000);
      expect(onComplete).not.toHaveBeenCalled();
      fireEvent(window, new Event("pageshow"));
      await tick(1_999);
      expect(onComplete).not.toHaveBeenCalled();
      await tick(1);
      expect(onComplete).toHaveBeenCalledOnce();
      expect(QuizRecognition.instances).toHaveLength(0);
      expect(speechPlayerMock.play).not.toHaveBeenCalled();
      expect(submitAnswer).toHaveBeenCalledOnce();
    },
  );

  it("keeps an interrupted first walkthrough quiet even after another interruption or a repeated replay tap", async () => {
    let captures = 0;
    const audio: string[] = [];
    speechPlayerMock.play.mockImplementation(async (text: string) => {
      audio.push(text);
      if (text.includes("Dưới gầm bàn") && ++captures <= 2) throw partialClip();
    });
    const { submitAnswer } = await openClueQuestion(undefined, 4);
    expect(audio).toHaveLength(4);
    expect(QuizRecognition.instances).toHaveLength(0);
    const replay = screen.getByRole("button", { name: "Nghe lại" });
    fireEvent.click(replay);
    await tick(5);
    expect(screen.getByText(/Âm thanh bị gián đoạn/)).toBeVisible();
    expect(audio.at(-1)).toBe(audio[3]);
    const pending = Promise.withResolvers<void>();
    speechPlayerMock.play.mockClear().mockReturnValueOnce(pending.promise);
    fireEvent.click(replay);
    fireEvent.click(replay);
    expect(speechPlayerMock.play).toHaveBeenCalledExactlyOnceWith(audio[3], {
      coaching: true,
      ephemeral: true,
    });
    await act(async () => {
      pending.resolve();
    });
    await tick(30_000);
    expect(QuizRecognition.instances).toHaveLength(0);
    expect(submitAnswer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Bật nghe giọng nói" }));
    await tick(500);
    expect(QuizRecognition.instances).toHaveLength(1);
  });

  it.each(["clue", "reminder"] as const)(
    "holds an interrupted %s and cancels its replay on background",
    async (kind) => {
      const { getClue, submitAnswer } = await openClueQuestion();
      const before = QuizRecognition.instances.length;
      speechPlayerMock.play.mockRejectedValueOnce(partialClip());
      if (kind === "clue")
        fireEvent.click(screen.getByRole("button", { name: /Gợi ý/ }));
      await tick(35_000);
      expect(QuizRecognition.instances).toHaveLength(before);
      expect(lastRec().stopped).toBe(true);
      const interrupted = speechPlayerMock.play.mock.calls[0];
      expect(speechPlayerMock.play).toHaveBeenCalledOnce();
      fireEvent.click(screen.getByRole("button", { name: "Nghe lại" }));
      await tick(200);
      expect(speechPlayerMock.play.mock.calls).toEqual([
        interrupted,
        interrupted,
      ]);
      expect(getClue).toHaveBeenCalledTimes(kind === "clue" ? 1 : 0);
      fireEvent(window, new Event("pagehide"));
      fireEvent(window, new Event("pageshow"));
      await tick(25_000);
      expect(speechPlayerMock.play).toHaveBeenCalledTimes(2);
      expect(QuizRecognition.instances).toHaveLength(before);
      expect(submitAnswer).not.toHaveBeenCalled();
    },
  );

  it("holds interrupted spoken feedback without advancing, regrading or enabling capture", async () => {
    vi.useFakeTimers();
    const q = makeQuizQuestion(1, 1, "Mèo thích gì?", ["Cá", "Rau", "Quả"]);
    const submitAnswer = vi.fn().mockResolvedValue({
      question_id: q.question.id,
      submitted_answer: "Rau",
      correct_answer: "Cá",
      is_correct: false,
    });
    const onComplete = vi.fn();
    servicesHook.mockReturnValue({
      comprehensionService: {
        getQuestion: vi.fn().mockResolvedValue(q),
        submitAnswer,
      },
    } as unknown as ReadingServices);
    render(
      <ComprehensionQuestion
        child={childFixture}
        sessionId={TEST_SESSION_ID}
        onComplete={onComplete}
      />,
    );
    await tick(50);
    const n = QuizRecognition.instances.length;
    speechPlayerMock.play.mockClear().mockRejectedValueOnce(partialClip());
    fireEvent.click(screen.getByRole("button", { name: /Rau/ }));
    await tick(15_000);
    expect(onComplete).not.toHaveBeenCalled();
    const interrupted = speechPlayerMock.play.mock.calls[0];
    expect(interrupted[0]).toContain("Cá");
    fireEvent.click(screen.getByRole("button", { name: "Nghe lại" }));
    await tick(20_000);
    expect(speechPlayerMock.play.mock.calls).toEqual([
      interrupted,
      interrupted,
    ]);
    expect(QuizRecognition.instances).toHaveLength(n);
    expect(submitAnswer).toHaveBeenCalledOnce();
    expect(onComplete).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", {
        name: /Xong|Hoàn thành|Kết thúc|Xem kết quả/,
      }),
    );
    expect(onComplete).toHaveBeenCalledOnce();
    expect(submitAnswer).toHaveBeenCalledOnce();
  });

  it("lets the child stop a replay of interrupted C without arming the microphone or running D", async () => {
    const { submitAnswer } = await openClueQuestion(undefined, 4);
    const previous = QuizRecognition.instances.length;
    const replay = screen.getByRole("button", { name: "Nghe lại" });
    for (let i = 0; i < 3; i++)
      speechPlayerMock.play.mockResolvedValueOnce(undefined);
    speechPlayerMock.play.mockRejectedValueOnce(partialClip());
    fireEvent.click(replay);
    await tick(120);
    const clip = speechPlayerMock.play.mock.calls[3];
    expect(clip[0]).toContain("Dưới gầm bàn");
    const pending = Promise.withResolvers<void>();
    speechPlayerMock.play.mockClear().mockReturnValueOnce(pending.promise);
    fireEvent.click(replay);
    await tick(10);
    expect(replay).toBeDisabled();
    expect(screen.getByText("Chỉ đọc đáp án C")).toBeVisible();
    expect(screen.queryByText(/đang đọc câu hỏi/i)).toBeNull();
    const stop = screen.getByRole("button", { name: "Dừng phát" });
    expect(stop).toBeEnabled();
    speechPlayerMock.stop.mockClear();
    fireEvent.click(stop);
    expect(speechPlayerMock.stop).toHaveBeenCalledOnce();
    await act(async () => {
      pending.reject(partialClip());
    });
    await tick(30_000);
    expect(QuizRecognition.instances).toHaveLength(previous);
    expect(screen.queryByText(/Âm thanh bị gián đoạn/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Bật nghe giọng nói" }),
    ).toBeEnabled();
    expect(speechPlayerMock.play.mock.calls).toEqual([clip]);
    fireEvent.click(replay);
    await tick(30_000);
    expect(speechPlayerMock.play.mock.calls).toEqual([clip, clip]);
    expect(submitAnswer).not.toHaveBeenCalled();
    expect(QuizRecognition.instances).toHaveLength(previous);
    expect(replay).toHaveAccessibleDescription("Chỉ đọc đáp án C");
  });

  it.each([
    ["session", false],
    ["child", false],
    ["session", true],
    ["child", true],
  ] as const)(
    "drops interrupted quiz clips and private text when the %s changes (away: %s)",
    async (kind, away) => {
      vi.useFakeTimers();
      const first = makeQuizQuestion(1, 1, "Cún tìm gì?", [
        "Bóng",
        "Kẹo",
        "Hộp bút",
      ]);
      const second = makeQuizQuestion(1, 1, "Chim ăn gì?", [
        "Hạt",
        "Cá",
        "Rau",
      ]);
      const pending = Promise.withResolvers<typeof second>();
      const getQuestion = vi
        .fn()
        .mockResolvedValueOnce(first)
        .mockReturnValueOnce(pending.promise);
      const submitAnswer = vi.fn();
      servicesHook.mockReturnValue({
        comprehensionService: { getQuestion, submitAnswer },
      } as unknown as ReadingServices);
      speechPlayerMock.play.mockRejectedValueOnce(partialClip());
      const view = render(
        <ComprehensionQuestion
          child={childFixture}
          sessionId={TEST_SESSION_ID}
          onComplete={vi.fn()}
        />,
      );
      await tick(50);
      expect(screen.getByText(/Âm thanh bị gián đoạn/)).toBeVisible();
      speechPlayerMock.play.mockClear();
      if (away) fireEvent(window, new Event("pagehide"));
      view.rerender(
        <ComprehensionQuestion
          child={
            kind === "child"
              ? { ...childFixture, id: "62000000-0000-4000-8000-000000000099" }
              : childFixture
          }
          sessionId={
            kind === "session"
              ? "83000000-0000-4000-8000-000000000099"
              : TEST_SESSION_ID
          }
          onComplete={vi.fn()}
        />,
      );
      await tick(50);
      expect(screen.queryByText(first.question.prompt)).toBeNull();
      expect(screen.queryByText(/Âm thanh bị gián đoạn/)).toBeNull();
      expect(screen.queryByRole("button", { name: "Nghe lại" })).toBeNull();
      expect(QuizRecognition.instances).toHaveLength(0);
      if (away) fireEvent(window, new Event("pageshow"));
      await act(async () => {
        pending.resolve(second);
      });
      await tick(10);
      expect(screen.getByText(second.question.prompt)).toBeVisible();
      expect(getQuestion).toHaveBeenCalledTimes(2);
      expect(
        speechPlayerMock.play.mock.calls.some(
          ([text]) => text === first.question.prompt,
        ),
      ).toBe(false);
      expect(submitAnswer).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["A", 1, new DOMException("Voice deadline expired", "TimeoutError")],
    ["C", 3, new Error("Offline")],
  ] as const)(
    "keeps an unheard answer %s available when loading fails before playback",
    async (letter, cut, failure) => {
      const { submitAnswer, skipQuestion } = await openClueQuestion(
        undefined,
        4,
      );
      const previous = QuizRecognition.instances.length;
      const replay = screen.getByRole("button", { name: "Nghe lại" });
      for (let i = 0; i < cut; i++)
        speechPlayerMock.play.mockResolvedValueOnce(undefined);
      speechPlayerMock.play.mockRejectedValueOnce(failure);
      fireEvent.click(replay);
      await tick(30_000);
      expect(speechPlayerMock.play).toHaveBeenCalledTimes(cut + 1);
      const missing = speechPlayerMock.play.mock.calls[cut];
      expect(missing[0]).toContain(`Đáp án ${letter}:`);
      expect(replay).toHaveAccessibleDescription(`Chỉ đọc đáp án ${letter}`);
      expect(QuizRecognition.instances).toHaveLength(previous);

      speechPlayerMock.play.mockClear().mockRejectedValueOnce(failure);
      fireEvent.click(replay);
      await tick(30_000);
      expect(speechPlayerMock.play.mock.calls).toEqual([missing]);
      expect(replay).toHaveAccessibleDescription(`Chỉ đọc đáp án ${letter}`);
      expect(QuizRecognition.instances).toHaveLength(previous);

      fireEvent.click(replay);
      await tick(30_000);
      expect(speechPlayerMock.play.mock.calls).toEqual([missing, missing]);
      expect(QuizRecognition.instances).toHaveLength(previous);
      expect(submitAnswer).not.toHaveBeenCalled();
      expect(skipQuestion).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: /Trên ghế/ }));
      await tick(1);
      expect(submitAnswer).toHaveBeenCalledOnce();
    },
  );

  it("treats an aborted quiz audio request as a stop, never as a finished answer", async () => {
    speechPlayerMock.play
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new DOMException("stopped", "AbortError"));
    const spoken: string[] = [];
    speechPlayerMock.play.mockImplementation(async (text: string) => {
      spoken.push(text);
    });
    const { submitAnswer } = await openClueQuestion(undefined, 4);
    await tick(30_000);
    expect(QuizRecognition.instances).toHaveLength(0);
    expect(spoken).toEqual([]);
    expect(screen.queryByText(/Âm thanh bị gián đoạn/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Bật nghe giọng nói" }),
    ).toBeEnabled();
    expect(submitAnswer).not.toHaveBeenCalled();
  });

  it("replays only the question and choices after a silence pause, without rearming the mic", async () => {
    const { question, submitAnswer, skipQuestion } = await openClueQuestion(
      undefined,
      4,
    );
    await tick(22_005);
    expect(lastRec().stopped).toBe(true);
    const closed = QuizRecognition.instances.length;
    const enable = screen.getByRole("button", { name: "Bật nghe giọng nói" });
    for (let attempt = 0; attempt < 2; attempt++) {
      speechPlayerMock.play.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Nghe lại" }));
      await tick(30_000);
      const prompts = speechPlayerMock.play.mock.calls.map(([text]) => text);
      expect(prompts).toHaveLength(5);
      expect(prompts[0]).toBe(question.question.prompt);
      expect(prompts.at(-1)).toContain("Trên ghế");
      expect(QuizRecognition.instances).toHaveLength(closed);
      expect(enable).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByText("Chạm vào đáp án con chọn.")).toBeVisible();
      expect(submitAnswer).not.toHaveBeenCalled();
      expect(skipQuestion).not.toHaveBeenCalled();
    }
    fireEvent.click(screen.getByRole("button", { name: /Trên ghế/ }));
    await tick(10);
    expect(submitAnswer).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION_ID,
      question.question.id,
      "Trên ghế",
    );
    expect(QuizRecognition.instances).toHaveLength(closed);
  });

  it("stops two quick replays when a child taps an answer and ignores late audio completions", async () => {
    const { question, submitAnswer, skipQuestion } = await openClueQuestion(
      undefined,
      4,
    );
    await tick(22_005);
    const closed = QuizRecognition.instances.length;
    const finish: Array<() => void> = [];
    const delayAudio = () =>
      new Promise<void>((resolve) => finish.push(resolve));
    speechPlayerMock.play
      .mockClear()
      .mockImplementationOnce(delayAudio)
      .mockImplementationOnce(delayAudio);
    const replay = screen.getByRole("button", { name: "Nghe lại" });
    fireEvent.click(replay);
    await tick(40);
    fireEvent.click(replay);
    await tick(40);
    expect(finish).toHaveLength(2);
    expect(QuizRecognition.instances).toHaveLength(closed);
    speechPlayerMock.stop.mockClear();
    fireEvent.click(screen.getByRole("button", { name: /Trên ghế/ }));
    expect(speechPlayerMock.stop).toHaveBeenCalledOnce();
    finish[1]!();
    finish[0]!();
    await tick(30_000);
    expect(speechPlayerMock.play).toHaveBeenCalledTimes(2);
    expect(QuizRecognition.instances).toHaveLength(closed);
    expect(submitAnswer).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION_ID,
      question.question.id,
      "Trên ghế",
    );
    expect(skipQuestion).not.toHaveBeenCalled();
  });

  it("enables the mic once on request during a silent replay and ignores the old narration", async () => {
    const { submitAnswer } = await openClueQuestion();
    await tick(22_005);
    const closed = QuizRecognition.instances.length;
    let finish!: () => void;
    speechPlayerMock.play.mockClear().mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Nghe lại" }));
    await tick(50);
    expect(QuizRecognition.instances).toHaveLength(closed);
    speechPlayerMock.stop.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Bật nghe giọng nói" }));
    await tick(10);
    expect(speechPlayerMock.stop).toHaveBeenCalledOnce();
    expect(screen.getByText("Đang nghe bé nói")).toBeVisible();
    finish();
    await tick(1_000);
    expect(QuizRecognition.instances).toHaveLength(closed + 1);
    expect(speechPlayerMock.play).toHaveBeenCalledOnce();
    expect(submitAnswer).not.toHaveBeenCalled();
  });

  it.each(["A", "con chọn A", "Bên cửa sổ"])(
    "uses the final self-correction after %s when two results arrive in the same event",
    async (first) => {
      const { submitAnswer, question } = await openClueQuestion();
      const rec = lastRec();
      const batch = {
        resultIndex: 0,
        results: [first, "à không, con chọn B"].map((transcript) => ({
          isFinal: true,
          length: 1,
          0: { transcript, confidence: 0.96 },
        })),
      };
      act(() => rec.onresult?.(batch));
      await tick(1_200);
      act(() => rec.onresult?.(batch));
      await tick(1_200);
      expect(submitAnswer).toHaveBeenCalledExactlyOnceWith(
        TEST_SESSION_ID,
        question.question.id,
        "Trên mái nhà",
      );
    },
  );

  it.each([
    ["hay B", true],
    ["à không, con chọn B", false],
    ["tạm dừng", true],
  ] as const)(
    "never submits an earlier choice over a later fragment %s in the same batch",
    async (second, isFinal) => {
      const { submitAnswer, skipQuestion } = await openClueQuestion();
      const rec = lastRec();
      act(() =>
        rec.onresult?.({
          resultIndex: 0,
          results: [
            {
              isFinal: true,
              length: 1,
              0: { transcript: "con chọn A", confidence: 0.95 },
            },
            { isFinal, length: 1, 0: { transcript: second, confidence: 0.95 } },
          ],
        }),
      );
      await tick(1_200);
      expect(submitAnswer).not.toHaveBeenCalled();
      expect(skipQuestion).not.toHaveBeenCalled();
      if (second === "tạm dừng") {
        expect(rec.stopped).toBe(true);
        expect(screen.getByText("Đã tạm dừng mic")).toBeVisible();
      }
    },
  );

  it("excludes unrelated page results from a batched correction", async () => {
    const { submitAnswer, question } = await openClueQuestion();
    act(() =>
      lastRec().onresult?.({
        resultIndex: 0,
        results: [
          {
            isFinal: true,
            length: 1,
            0: { transcript: "A", confidence: 0.95 },
          },
          {
            isFinal: true,
            pageId: "old-question",
            length: 1,
            0: { transcript: "à không, con chọn B", confidence: 0.95 },
          },
        ],
      }),
    );
    await tick(1_200);
    expect(submitAnswer).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION_ID,
      question.question.id,
      "Bên cửa sổ",
    );
  });

  it.each(["hasPendingSpeech", "hasPendingUploads"] as const)(
    "does not lock in A while the child is already correcting it to B (%s)",
    async (pending) => {
      const { submitAnswer, question } = await openClueQuestion();
      const rec = lastRec();
      act(() => rec.say("A"));
      await tick(750);
      rec[pending].mockReturnValue(true);
      await tick(180);
      expect(submitAnswer).not.toHaveBeenCalled();
      expect(rec.stopped).toBe(false);
      rec[pending].mockReturnValue(false);
      act(() => rec.say("à không, con chọn B"));
      await tick(1_100);
      expect(submitAnswer).toHaveBeenCalledExactlyOnceWith(
        TEST_SESSION_ID,
        question.question.id,
        "Trên mái nhà",
      );
    },
  );

  it("accepts explicit D once when the fourth choice exists", async () => {
    const { submitAnswer, question } = await openClueQuestion(undefined, 4);
    act(() => lastRec().say("con chọn D"));
    await tick(1_000);
    expect(submitAnswer).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION_ID,
      question.question.id,
      "Trên ghế",
    );
  });

  it.each(["pause", "not-allowed", "audio-capture", "stt-unavailable"])(
    "only suggests touch when the microphone is unavailable (%s)",
    async (reason) => {
      const { submitAnswer, question } = await openClueQuestion(undefined, 4);
      if (reason === "pause") {
        fireEvent.click(screen.getByRole("button", { name: /Tạm dừng nghe/ }));
      } else {
        act(() => lastRec().onerror?.({ error: reason }));
      }
      await tick(0);
      expect(
        screen.queryByText(/Chạm đáp án hoặc nói/),
      ).not.toBeInTheDocument();
      expect(screen.getByText("Chạm vào đáp án con chọn.")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: /Trên ghế/ }));
      await tick(0);
      expect(submitAnswer).toHaveBeenCalledExactlyOnceWith(
        TEST_SESSION_ID,
        question.question.id,
        "Trên ghế",
      );
    },
  );

  it.each([
    "expired",
    "ready",
    "unavailable",
    "device-only",
    "fixture",
  ] as const)(
    "checks STT availability during a question without speculative model downloads (%s)",
    async (state) => {
      if (state !== "device-only" && state !== "fixture")
        allowFixtureSpeechUpload();
      if (state !== "fixture") {
        // A normal WASM-capable browser, without the scripted quiz recognizer.
        vi.stubGlobal("SpeechRecognition", undefined);
        vi.stubGlobal("AudioContext", class {});
      }
      const preload = vi
        .spyOn(preloader, "preloadReadingVoiceEngines")
        .mockResolvedValue();
      const health: voiceHealth.VoiceEngineHealthSnapshot = {
        default_mode: "local_only",
        default_voice_id: "teacher",
        local: {
          available: true,
          stt_ready: state === "ready" || state === "device-only",
          tts_ready: true,
        },
        google: {
          stt_configured: false,
          tts_configured: false,
          stt_cooldown: false,
          tts_cooldown: false,
        },
      };
      vi.spyOn(voiceHealth, "getVoiceEngineHealthForRouting").mockReturnValue(
        state === "expired" ? null : health,
      );
      const refresh = vi
        .spyOn(voiceHealth, "fetchVoiceEngineHealth")
        .mockResolvedValue(health);
      vi.spyOn(wasmStt, "detectBrowserWasmSttSupport").mockReturnValue({
        ...wasmStt.detectBrowserWasmSttSupport(),
        supported: true,
      });
      const client = wasmStt.getBrowserWasmSttClient();
      vi.spyOn(client, "isReady").mockReturnValue(false);
      const init = vi.spyOn(client, "init").mockResolvedValue();
      // Keep the prompt playing. Starting to listen is a separate decision.
      speechPlayerMock.play.mockImplementation(() => new Promise(() => {}));
      const { question } = await openClueQuestion();
      expect(screen.getByText(question.question.prompt)).toBeVisible();
      expect(refresh).toHaveBeenCalledTimes(state === "expired" ? 1 : 0);
      expect(init).toHaveBeenCalledTimes(
        state === "unavailable" || state === "device-only" ? 1 : 0,
      );
      expect(preload).toHaveBeenCalledWith(
        expect.objectContaining({ warmWasmStt: false }),
      );
      expect(QuizRecognition.instances).toHaveLength(0);
    },
  );

  it.each([
    "Con chưa biết ạ",
    "Cô ơi, gợi ý cho con",
    "Con không nhớ",
    "Con bí rồi",
    "Cho con một gợi ý",
  ])(
    "offers the reviewed clue for %s without grading or taking a lower answer",
    async (words) => {
      const { getClue, submitAnswer, skipQuestion, question, advance } =
        await openClueQuestion();
      act(() =>
        lastRec().sayAlternatives([
          { transcript: words, confidence: 0.92 },
          { transcript: "đáp án B", confidence: 0.86 },
        ]),
      );
      await tick(1000);
      expect(submitAnswer).not.toHaveBeenCalled();
      expect(skipQuestion).not.toHaveBeenCalled();
      expect(getClue).toHaveBeenCalledTimes(1);
      expect(getClue).toHaveBeenCalledWith(
        TEST_SESSION_ID,
        question.question.id,
        question.question.page_revision_id,
        expect.any(AbortSignal),
      );
      expect(screen.getByText(/Chú mèo thích nằm …/)).toBeVisible();
      expect(speechPlayerMock.play).toHaveBeenCalledTimes(1);
      expect(speechPlayerMock.play.mock.calls[0][0]).toContain(
        "Chú mèo thích nằm …",
      );
      expect(speechPlayerMock.play.mock.calls[0][1]).toMatchObject({
        ephemeral: true,
      });
      expect(speechPlayerMock.play.mock.calls[0][0]).not.toContain("cửa sổ");
      advance();
      act(() => lastRec().say("Con chọn bên cửa sổ"));
      await tick(1000);
      expect(submitAnswer).toHaveBeenCalledWith(
        TEST_SESSION_ID,
        question.question.id,
        "Bên cửa sổ",
      );
    },
  );

  it.each([
    ["đáp án A", "đáp án B"],
    ["đáp án B", "đáp án C"],
    ["chưa nghe rõ", "bỏ qua"],
    ["Con không biết có phải đáp án A không", "đáp án B"],
  ])(
    "does not grade conflicting hypotheses or skip on a secondary guess (%s, %s)",
    async (first, second) => {
      const { submitAnswer, skipQuestion } = await openClueQuestion();
      act(() =>
        lastRec().sayAlternatives([
          { transcript: first, confidence: 0.88 },
          { transcript: second, confidence: 0.86 },
        ]),
      );
      await tick(1_200);
      expect(submitAnswer).not.toHaveBeenCalled();
      expect(skipQuestion).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: /Trên mái nhà/ }));
      expect(submitAnswer).toHaveBeenCalledTimes(1);
    },
  );

  it("aborts a late clue on a tap and never speaks over the selected answer", async () => {
    let release!: (value: string) => void;
    const { getClue, submitAnswer } = await openClueQuestion(
      vi.fn().mockImplementation(
        () =>
          new Promise<string>((resolve) => {
            release = resolve;
          }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: /Gợi ý/ }));
    const signal = getClue.mock.calls[0][3] as AbortSignal;
    expect(signal.aborted).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /Bên cửa sổ/ }));
    expect(signal.aborted).toBe(true);
    release("Manh mối đã cũ");
    await tick(100);
    expect(screen.queryByText(/Manh mối đã cũ/)).toBeNull();
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
    expect(submitAnswer).toHaveBeenCalledTimes(1);
  });

  it("keeps a silent quiz silent when a child taps to see a clue", async () => {
    const { getClue, submitAnswer } = await openClueQuestion();
    fireEvent.click(screen.getByRole("button", { name: /Tạm dừng nghe/ }));
    const count = QuizRecognition.instances.length;
    fireEvent.click(screen.getByRole("button", { name: /Gợi ý/ }));
    await tick(500);
    expect(getClue).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Chú mèo thích nằm …/)).toBeVisible();
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
    expect(QuizRecognition.instances).toHaveLength(count);
    expect(submitAnswer).not.toHaveBeenCalled();
  });

  it.each(["tab", "page", "android"] as const)(
    "waits for the %s to return before reading a late question, then listens only once",
    async (surface) => {
      vi.useFakeTimers();
      const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
      const question = makeQuizQuestion(1, 1, "Bé đi đâu?", [
        "Đi học",
        "Đi bơi",
        "Đi chơi",
      ]);
      const getQuestion = vi.fn().mockResolvedValue(question);
      servicesHook.mockReturnValue({
        comprehensionService: { getQuestion },
      } as unknown as ReadingServices);
      render(
        <ComprehensionQuestion
          child={childFixture}
          onComplete={vi.fn()}
          sessionId={TEST_SESSION_ID}
        />,
      );
      if (surface === "tab") {
        hidden.mockReturnValue(true);
        fireEvent(document, new Event("visibilitychange"));
      } else if (surface === "page") {
        fireEvent(window, new Event("pagehide"));
      } else {
        fireEvent(document, new Event("viread:android-background"));
      }
      await tick(15_000);
      expect(speechPlayerMock.play).not.toHaveBeenCalled();
      expect(speechPlayerMock.prefetch).not.toHaveBeenCalled();
      expect(QuizRecognition.instances).toHaveLength(0);

      if (surface === "tab") {
        hidden.mockReturnValue(false);
        fireEvent(document, new Event("visibilitychange"));
      } else if (surface === "page") {
        fireEvent(window, new Event("pageshow"));
      } else {
        fireEvent(window, new Event("viread:android-resume"));
      }
      fireEvent(document, new Event("visibilitychange"));
      fireEvent(window, new Event("focus"));
      await tick(0);
      expect(speechPlayerMock.play.mock.calls.map(([line]) => line)).toEqual([
        question.question.prompt,
        "Đáp án A: Đi học",
        "Đáp án B: Đi bơi",
        "Đáp án C: Đi chơi",
        "Bé chọn đáp án nào?",
      ]);
      expect(QuizRecognition.instances).toHaveLength(1);
      expect(getQuestion).toHaveBeenCalledOnce();
    },
  );

  it("stops saved quiz feedback mid-clip without advancing or losing the manual replay", async () => {
    vi.useFakeTimers();
    const q = makeQuizQuestion(1, 1, "Mèo thích gì?", ["Cá", "Rau", "Quả"]);
    const submitAnswer = vi.fn().mockResolvedValue({
      question_id: q.question.id,
      submitted_answer: "Rau",
      correct_answer: "Cá",
      is_correct: false,
    });
    const onComplete = vi.fn();
    servicesHook.mockReturnValue({
      comprehensionService: {
        getQuestion: vi.fn().mockResolvedValue(q),
        submitAnswer,
      },
    } as unknown as ReadingServices);
    render(
      <ComprehensionQuestion
        child={childFixture}
        sessionId={TEST_SESSION_ID}
        onComplete={onComplete}
      />,
    );
    await tick(50);
    const previous = QuizRecognition.instances.length;
    const pending = Promise.withResolvers<void>();
    speechPlayerMock.play.mockClear().mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole("button", { name: /Rau/ }));
    await tick(100);
    const feedback = speechPlayerMock.play.mock.calls[0];
    expect(feedback[0]).toContain("Cá");
    speechPlayerMock.stop.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Dừng phát" }));
    expect(speechPlayerMock.stop).toHaveBeenCalledOnce();
    await act(async () => {
      pending.resolve();
    });
    await tick(30_000);
    expect(screen.queryByText(/Âm thanh bị gián đoạn/)).toBeNull();
    expect(onComplete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Nghe lại" }));
    await tick(30_000);
    expect(speechPlayerMock.play.mock.calls).toEqual([feedback, feedback]);
    expect(onComplete).not.toHaveBeenCalled();
    expect(submitAnswer).toHaveBeenCalledOnce();
    expect(QuizRecognition.instances).toHaveLength(previous);
    fireEvent.click(
      screen.getByRole("button", {
        name: /Xong|Hoàn thành|Kết thúc|Xem kết quả/,
      }),
    );
    expect(onComplete).toHaveBeenCalledOnce();
  });

  it("replays interrupted feedback on Android without reopening the mic or resubmitting", async () => {
    vi.useFakeTimers();
    const question = makeQuizQuestion(1, 1, "Bé đi đâu?", [
      "Đi học",
      "Đi bơi",
      "Đi chơi",
    ]);
    const submitAnswer = vi.fn().mockResolvedValue({
      question_id: question.question.id,
      submitted_answer: "Đi bơi",
      correct_answer: "Đi học",
      is_correct: false,
    });
    servicesHook.mockReturnValue({
      comprehensionService: {
        getQuestion: vi.fn().mockResolvedValue(question),
        submitAnswer,
      },
    } as unknown as ReadingServices);
    const onComplete = vi.fn();
    render(
      <ComprehensionQuestion
        child={childFixture}
        onComplete={onComplete}
        sessionId={TEST_SESSION_ID}
      />,
    );
    await tick(0);
    speechPlayerMock.play
      .mockClear()
      .mockImplementationOnce(() => new Promise<void>(() => undefined));
    fireEvent.click(screen.getByRole("button", { name: /Đi bơi/ }));
    await tick(1_000);
    expect(speechPlayerMock.play).toHaveBeenCalledOnce();
    fireEvent(document, new Event("viread:android-background"));
    await tick(10_000);
    expect(onComplete).not.toHaveBeenCalled();
    expect(lastRec().stopped).toBe(true);
    expect(speechPlayerMock.play).toHaveBeenCalledOnce();
    fireEvent(window, new Event("focus"));
    fireEvent(document, new Event("visibilitychange"));
    await tick(1_999);
    expect(speechPlayerMock.play).toHaveBeenCalledTimes(2);
    expect(speechPlayerMock.play.mock.calls[1]).toEqual(
      speechPlayerMock.play.mock.calls[0],
    );
    expect(onComplete).not.toHaveBeenCalled();
    await tick(1);
    expect(onComplete).toHaveBeenCalledOnce();
    expect(submitAnswer).toHaveBeenCalledOnce();
    expect(QuizRecognition.instances).toHaveLength(1);
  });

  it.each(["paused", "denied"])(
    "does not reopen a %s microphone on return or lose the saved answer",
    async (reason) => {
      vi.useFakeTimers();
      const question = makeQuizQuestion(1, 1, "Bé đi đâu?", [
        "Đi học",
        "Đi bơi",
        "Đi chơi",
      ]);
      const submitAnswer = vi.fn().mockResolvedValue({
        question_id: question.question.id,
        submitted_answer: "Đi học",
        correct_answer: "Đi học",
        is_correct: true,
      });
      servicesHook.mockReturnValue({
        comprehensionService: {
          getQuestion: vi.fn().mockResolvedValue(question),
          submitAnswer,
        },
      } as unknown as ReadingServices);
      const onComplete = vi.fn();
      render(
        <ComprehensionQuestion
          child={childFixture}
          onComplete={onComplete}
          sessionId={TEST_SESSION_ID}
        />,
      );
      await tick(0);
      if (reason === "paused") {
        fireEvent.click(screen.getByRole("button", { name: /Tạm dừng nghe/ }));
      } else {
        act(() => lastRec().onerror?.({ error: "not-allowed" }));
      }
      expect(lastRec().stopped).toBe(true);
      speechPlayerMock.play.mockClear();
      fireEvent(window, new Event("pagehide"));
      fireEvent(window, new Event("focus"));
      fireEvent(window, new Event("pageshow"));
      await tick(0);
      expect(QuizRecognition.instances).toHaveLength(1);
      expect(speechPlayerMock.play).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: /Đi học/ }));
      fireEvent(document, new Event("viread:android-background"));
      await tick(10_000);
      expect(speechPlayerMock.play).not.toHaveBeenCalled();
      expect(onComplete).not.toHaveBeenCalled();
      fireEvent(document, new Event("viread:android-resume"));
      await tick(2_000);
      expect(QuizRecognition.instances).toHaveLength(1);
      expect(speechPlayerMock.play).toHaveBeenCalledTimes(
        reason === "paused" ? 0 : 1,
      );
      expect(onComplete).toHaveBeenCalledOnce();
      expect(submitAnswer).toHaveBeenCalledOnce();
    },
  );

  it("completes 3 questions with 0 clicks: reads question & A/B/C, blocks echo, accepts voice A/B/C & content, auto-advances", async () => {
    vi.useFakeTimers();
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);

    const q1 = makeQuizQuestion(1, 3, "Bạn nào thích ăn cá?", [
      "Con mèo",
      "Con vịt",
      "Con gà",
    ]);
    const q2 = makeQuizQuestion(2, 3, "Bé đi đâu buổi sáng?", [
      "Đi ngủ",
      "Đi học",
      "Đi bơi",
    ]);
    const q3 = makeQuizQuestion(3, 3, "Ai nấu cơm cho bé?", [
      "Bác gấu",
      "Chú thỏ",
      "Mẹ của bé",
    ]);
    const correctValues = new Set(["Con mèo", "Đi học", "Mẹ của bé"]);

    const getQuestion = vi
      .fn()
      .mockResolvedValueOnce(q1)
      .mockResolvedValueOnce(q2)
      .mockResolvedValueOnce(q3);
    const submitAnswer = vi
      .fn()
      .mockImplementation(
        async (_session: string, questionId: string, answer: string) => ({
          answer_id: `ans-${questionId}`,
          question_id: questionId,
          submitted_answer: answer,
          is_correct: correctValues.has(answer),
          score: correctValues.has(answer) ? 1 : 0,
          feedback_code: correctValues.has(answer) ? "CORRECT" : "TRY_AGAIN",
        }),
      );
    servicesHook.mockReturnValue({
      comprehensionService: { getQuestion, submitAnswer },
    } as unknown as ReadingServices);

    const onComplete = vi.fn();
    render(
      <ComprehensionQuestion
        child={childFixture}
        onComplete={onComplete}
        sessionId={TEST_SESSION_ID}
      />,
    );

    // Wait for the question and all three choices before answering.
    await tick(0);
    expect(QuizRecognition.instances).toHaveLength(1);
    expect(speechPlayerMock.play.mock.calls.map(([t]) => t)).toEqual([
      "Bạn nào thích ăn cá?",
      "Đáp án A: Con mèo",
      "Đáp án B: Con vịt",
      "Đáp án C: Con gà",
      "Bé chọn đáp án nào?",
    ]);

    // Immediate echo of "Đáp án B: Con vịt" right after TTS ends is blocked!
    act(() => lastRec().say("Đáp án B: Con vịt"));
    expect(submitAnswer).not.toHaveBeenCalled();

    // Advance past 1.5s echo tail guard -> child answers Q1 by letter "A"
    now += 2_000;
    act(() => lastRec().say("đáp án A"));

    await tick(0);
    expect(screen.getByRole("button", { name: /Con mèo/ })).toHaveAttribute(
      "data-choice-state",
      "correct",
    );
    await tick(2_000);
    expect(screen.getByText("Bé đi đâu buổi sáng?")).toBeInTheDocument();
    expect(QuizRecognition.instances).toHaveLength(2);
    expect(submitAnswer).toHaveBeenCalledWith(
      TEST_SESSION_ID,
      q1.question.id,
      "Con mèo",
    );

    // Q2: Child answers using Vietnamese letter name "con chọn bê"
    now += 2_000;
    act(() => lastRec().say("con chọn bê"));

    await tick(4_000);
    expect(screen.getByText("Ai nấu cơm cho bé?")).toBeInTheDocument();
    expect(QuizRecognition.instances).toHaveLength(3);
    expect(submitAnswer).toHaveBeenCalledWith(
      TEST_SESSION_ID,
      q2.question.id,
      "Đi học",
    );

    // Q3: Child answers by speaking the choice content "Mẹ của bé"
    now += 2_000;
    act(() => lastRec().say("Mẹ của bé"));
    await tick(4_000);
    expect(onComplete).toHaveBeenCalledOnce();
    expect(submitAnswer).toHaveBeenCalledTimes(3);
  });

  it("allows immediate touch/click interruption while TTS is reading the question and cancels old audio", async () => {
    let resolvePendingPlay: () => void = () => undefined;
    speechPlayerMock.play.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePendingPlay = resolve;
        }),
    );

    const q1 = makeQuizQuestion(1, 1, "Câu hỏi đang đọc dở?", [
      "Đáp án đúng",
      "Đáp án sai 1",
      "Đáp án sai 2",
    ]);
    const submitAnswer = vi.fn().mockResolvedValue({
      answer_id: "ans-1",
      question_id: q1.question.id,
      submitted_answer: "Đáp án đúng",
      is_correct: true,
      score: 1,
      feedback_code: "CORRECT",
    });
    servicesHook.mockReturnValue({
      comprehensionService: {
        getQuestion: vi.fn().mockResolvedValueOnce(q1),
        submitAnswer,
      },
    } as unknown as ReadingServices);

    render(
      <ComprehensionQuestion
        child={childFixture}
        onComplete={vi.fn()}
        sessionId={TEST_SESSION_ID}
      />,
    );

    const choiceBtn = await screen.findByRole("button", {
      name: /Đáp án đúng/,
    });
    // Click mid-TTS before question finishes reading
    fireEvent.click(choiceBtn);
    expect(speechPlayerMock.stop).toHaveBeenCalled();
    await waitFor(() =>
      expect(submitAnswer).toHaveBeenCalledWith(
        TEST_SESSION_ID,
        q1.question.id,
        "Đáp án đúng",
      ),
    );
    // Settling the aborted old TTS promise must NOT open recognition or advance
    act(() => resolvePendingPlay());
    expect(QuizRecognition.instances).toHaveLength(0);
  });

  it("waits 850ms for bare single-letter 'A', cancels on interim speech, and commits cross-segment self-correction 'B'", async () => {
    vi.useFakeTimers();
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);

    const q1 = makeQuizQuestion(1, 1, "Mi che ô cho ai?", [
      "Bạn Lan",
      "Bạn An",
      "Cô giáo",
    ]);
    const submitAnswer = vi.fn().mockResolvedValue({
      answer_id: "ans-1",
      question_id: q1.question.id,
      submitted_answer: "Bạn An",
      is_correct: true,
      score: 1,
      feedback_code: "CORRECT",
    });
    servicesHook.mockReturnValue({
      comprehensionService: {
        getQuestion: vi.fn().mockResolvedValueOnce(q1),
        submitAnswer,
      },
    } as unknown as ReadingServices);

    render(
      <ComprehensionQuestion
        child={childFixture}
        onComplete={vi.fn()}
        sessionId={TEST_SESSION_ID}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(QuizRecognition.instances).toHaveLength(1);
    now += 2_000;

    // Interim highlight only previews and NEVER submits
    act(() => lastRec().sayInterim("Bạn Lan"));
    expect(screen.getByRole("button", { name: /Bạn Lan/ })).toHaveAttribute(
      "data-preview-choice",
      "true",
    );
    expect(submitAnswer).not.toHaveBeenCalled();

    // Bare single-letter "A" previews A and does NOT submit at 500ms (< 850ms)
    act(() => lastRec().say("A"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(submitAnswer).not.toHaveBeenCalled();

    // New interim speech cancels the 850ms settle timer cleanly
    act(() => lastRec().sayInterim("à không"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(submitAnswer).not.toHaveBeenCalled();

    // Child completes self-correction "à không, con chọn B" -> submits Bạn An
    act(() => lastRec().say("à không, con chọn B"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(submitAnswer).toHaveBeenCalledTimes(1);
    expect(submitAnswer).toHaveBeenCalledWith(
      TEST_SESSION_ID,
      q1.question.id,
      "Bạn An",
    );
  });

  it("reveals a spoken miss once and fences late Q1 speech out of Q2", async () => {
    vi.useFakeTimers();
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    lockSessionVoice(TEST_SESSION_ID, {
      voiceId: "local_north_thien_minh",
      forceUpdate: true,
    });

    const q1 = makeQuizQuestion(1, 2, "Mi che ô cho ai?", [
      "Bạn Lan",
      "Bạn An",
      "Cô giáo",
    ]);
    const q2 = makeQuizQuestion(2, 2, "Trời hôm đó thế nào?", [
      "Trời nắng",
      "Trời đổ mưa",
      "Có tuyết",
    ]);
    const getQuestion = vi
      .fn()
      .mockResolvedValueOnce(q1)
      .mockResolvedValueOnce(q2);

    const submitAnswer = vi.fn().mockResolvedValue({
      answer_id: "ans-wrong",
      question_id: q1.question.id,
      submitted_answer: "Bạn Lan",
      is_correct: false,
      score: 0,
      feedback_code: "TRY_AGAIN",
      correct_answer: "Bạn An",
    });
    servicesHook.mockReturnValue({
      comprehensionService: { getQuestion, submitAnswer },
    } as unknown as ReadingServices);

    render(
      <ComprehensionQuestion
        child={childFixture}
        onComplete={vi.fn()}
        sessionId={TEST_SESSION_ID}
      />,
    );

    await tick(0);
    expect(QuizRecognition.instances).toHaveLength(1);
    const q1Rec = lastRec();
    // Male voice selected: story choices ("Đáp án C: Cô giáo") MUST stay verbatim
    // (P1-10: never rewrite story characters into "Thầy"), while teacher prompts have zero "Cô".
    const playedUtterances = speechPlayerMock.play.mock.calls.map(([t]) =>
      String(t),
    );
    expect(playedUtterances).toContain("Đáp án C: Cô giáo");
    const teacherPrompts = playedUtterances.filter(
      (t) => t !== q1.question.prompt && !t.startsWith("Đáp án "),
    );
    expect(teacherPrompts.join(" ")).not.toMatch(
      /(^|[^\p{L}])Cô(?=$|[^\p{L}])/u,
    );

    now += 2_000;
    act(() => q1Rec.say("Bạn Lan"));
    expect(screen.getByRole("button", { name: /Bạn Lan/ })).toHaveAttribute(
      "data-choice-state",
      "checking",
    );
    expect(q1Rec.stopped).toBe(true);
    await tick(0);
    const btnB = screen.getByRole("button", { name: /Bạn An/ });
    expect(btnB).toHaveAttribute("data-choice-state", "correct");
    expect(btnB).toBeDisabled();
    expect(speechPlayerMock.play).toHaveBeenLastCalledWith(
      expect.stringContaining("Bạn An"),
      { coaching: true, ephemeral: true },
    );
    fireEvent.click(btnB);
    act(() => q1Rec.say("con chọn B"));
    expect(submitAnswer).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION_ID,
      q1.question.id,
      "Bạn Lan",
    );
    await tick(2_000);
    expect(screen.getByText("Trời hôm đó thế nào?")).toBeInTheDocument();
    expect(QuizRecognition.instances).toHaveLength(2);

    // Late result carrying Q1's pageId or stale epoch must NOT affect Q2
    now += 2_000;
    act(() =>
      lastRec().say("con chọn A", 0.95, {
        pageId: `quiz:${q1.question.id}`,
        sessionId: TEST_SESSION_ID,
      }),
    );
    expect(submitAnswer).toHaveBeenCalledTimes(1);
  });

  it("guarantees single submit on rapid clicks and duplicate STT final results", async () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);

    const q1 = makeQuizQuestion(1, 1, "Ai nấu cơm cho bé?", [
      "Bác gấu",
      "Chú thỏ",
      "Mẹ của bé",
    ]);
    let resolveSubmit!: (val: unknown) => void;
    const submitAnswer = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    servicesHook.mockReturnValue({
      comprehensionService: {
        getQuestion: vi.fn().mockResolvedValueOnce(q1),
        submitAnswer,
      },
    } as unknown as ReadingServices);

    const onComplete = vi.fn();
    render(
      <ComprehensionQuestion
        child={childFixture}
        onComplete={onComplete}
        sessionId={TEST_SESSION_ID}
      />,
    );

    await waitFor(() => expect(QuizRecognition.instances).toHaveLength(1));
    const rec = lastRec();
    now += 2_000;

    // Duplicate final STT results fired back-to-back must only submit once
    act(() => {
      rec.say("đáp án B");
      rec.say("đáp án B");
    });
    expect(submitAnswer).toHaveBeenCalledTimes(1);

    // Rapid clicks while first submit is still in flight must not double-submit
    const btnA = screen.getByRole("button", { name: /Bác gấu/ });
    const btnC = screen.getByRole("button", { name: /Mẹ của bé/ });
    fireEvent.click(btnA);
    fireEvent.click(btnC);
    expect(submitAnswer).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSubmit({
        answer_id: "ans-1",
        question_id: q1.question.id,
        submitted_answer: "Chú thỏ",
        is_correct: true,
        score: 1,
        feedback_code: "CORRECT",
      });
    });

    // Clicking again after correct answer is solved must not re-submit
    fireEvent.click(btnC);
    expect(submitAnswer).toHaveBeenCalledTimes(1);
  });

  it("finishes after a wrong tap even if spoken feedback never finishes", async () => {
    vi.useFakeTimers();
    const q1 = makeQuizQuestion(1, 1, "Mi cầm gì che mưa?", [
      "Chiếc ô",
      "Quả táo",
      "Quyển sách",
    ]);
    const submitAnswer = vi.fn().mockResolvedValue({
      answer_id: "ans-wrong-tap",
      question_id: q1.question.id,
      submitted_answer: "Quả táo",
      is_correct: false,
      score: 0,
      feedback_code: "TRY_AGAIN",
      correct_answer: "Chiếc ô",
    });
    servicesHook.mockReturnValue({
      comprehensionService: {
        getQuestion: vi.fn().mockResolvedValue(q1),
        submitAnswer,
      },
    } as unknown as ReadingServices);
    const onComplete = vi.fn();
    render(
      <ComprehensionQuestion
        child={childFixture}
        onComplete={onComplete}
        sessionId={TEST_SESSION_ID}
      />,
    );
    await tick(0);
    speechPlayerMock.play.mockImplementationOnce(
      () => new Promise<void>(() => {}),
    );
    fireEvent.click(screen.getByRole("button", { name: /Quả táo/ }));
    await tick(2_000);
    expect(speechPlayerMock.play).toHaveBeenLastCalledWith(
      expect.stringContaining("Chiếc ô"),
      { coaching: true, ephemeral: true },
    );
    const correct = screen.getByRole("button", { name: /Chiếc ô/ });
    expect(correct).toBeDisabled();
    fireEvent.click(correct);
    await tick(2_000);
    expect(onComplete).not.toHaveBeenCalled();
    await tick(4_000);
    expect(submitAnswer).toHaveBeenCalledOnce();
    expect(onComplete).toHaveBeenCalledOnce();
  });

  it("dispatches question prompt before prefetching choices B/C and aborts in-flight prefetch on barge-in", async () => {
    const callOrder: string[] = [];
    let capturedSignal: AbortSignal | undefined;
    let resolveQuestionPlay: () => void = () => undefined;

    speechPlayerMock.play.mockImplementationOnce(
      (text: string) =>
        new Promise<void>((resolve) => {
          callOrder.push(`play:${text}`);
          resolveQuestionPlay = resolve;
        }),
    );
    speechPlayerMock.prefetch.mockImplementation(
      (text: string, options?: { signal?: AbortSignal }) => {
        callOrder.push(`prefetch:${text}`);
        capturedSignal = options?.signal;
        return new Promise<void>(() => {
          // keep pending until aborted
        });
      },
    );

    const q1 = makeQuizQuestion(1, 1, "Mi cầm gì che mưa?", [
      "Chiếc ô",
      "Quả táo",
      "Quyển sách",
    ]);
    const submitAnswer = vi.fn().mockResolvedValue({
      answer_id: "ans-barge",
      question_id: q1.question.id,
      submitted_answer: "Chiếc ô",
      is_correct: true,
      score: 1,
      feedback_code: "CORRECT",
    });

    servicesHook.mockReturnValue({
      comprehensionService: {
        getQuestion: vi.fn().mockResolvedValueOnce(q1),
        submitAnswer,
      },
    } as unknown as ReadingServices);

    render(
      <ComprehensionQuestion
        child={childFixture}
        onComplete={vi.fn()}
        sessionId={TEST_SESSION_ID}
      />,
    );

    await waitFor(() => expect(callOrder.length).toBeGreaterThanOrEqual(2));
    // Question prompt MUST be dispatched before Choice B prefetch
    expect(callOrder[0]).toBe("play:Mi cầm gì che mưa?");
    expect(callOrder[1]).toBe("prefetch:Đáp án B: Quả táo");
    expect(speechPlayerMock.play.mock.calls[0][1]).toMatchObject({
      ephemeral: true,
    });
    expect(speechPlayerMock.prefetch.mock.calls[0][1]).toMatchObject({
      ephemeral: true,
    });
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    // Barge-in tap aborts the in-flight prefetch signal immediately
    fireEvent.click(screen.getByRole("button", { name: /Chiếc ô/ }));
    expect(capturedSignal?.aborted).toBe(true);
    act(() => resolveQuestionPlay());
    await waitFor(() => expect(submitAnswer).toHaveBeenCalledTimes(1));
  });

  it("AUTO-QUIZ-02: reminds once after 10s, then pauses after another 12s without changing the question", async () => {
    vi.useFakeTimers();
    const scrollIntoViewMock = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    try {
      const q1 = makeQuizQuestion(1, 1, "Ai nấu cơm cho bé?", [
        "Bác gấu",
        "Chú thỏ",
        "Mẹ của bé",
      ]);
      speechPlayerMock.play.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            window.setTimeout(resolve, 20);
          }),
      );
      servicesHook.mockReturnValue({
        comprehensionService: {
          getQuestion: vi.fn().mockResolvedValueOnce(q1),
          submitAnswer: vi.fn(),
        },
      } as unknown as ReadingServices);

      render(
        <ComprehensionQuestion
          child={childFixture}
          onComplete={vi.fn()}
          sessionId={TEST_SESSION_ID}
        />,
      );

      for (let step = 0; step < 8; step += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(25);
        });
      }
      expect(QuizRecognition.instances).toHaveLength(1);
      expect(scrollIntoViewMock).toHaveBeenCalled();

      speechPlayerMock.play.mockClear();

      // 10s silence -> reminder #1
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_050);
      });
      expect(speechPlayerMock.play).toHaveBeenCalledTimes(1);

      // A second stretch of silence pauses the microphone, without another prompt.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_050);
      });
      expect(speechPlayerMock.play).toHaveBeenCalledOnce();
      expect(lastRec().stopped).toBe(true);
      expect(screen.getByText("Ai nấu cơm cho bé?")).toBeVisible();
      expect(screen.getByRole("button", { name: "Nghe lại" })).toBeEnabled();
      const resume = screen.getByRole("button", { name: "Bật nghe giọng nói" });
      expect(resume).toBeEnabled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(speechPlayerMock.play).toHaveBeenCalledOnce();
      fireEvent.click(resume);
      await tick(0);
      expect(screen.getByText("Đang nghe bé nói")).toBeVisible();
      expect(screen.getByText("Ai nấu cơm cho bé?")).toBeVisible();
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it("recovers from load and grading errors, then saves a voice skip for just the last question", async () => {
    vi.useFakeTimers();
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);

    const q1 = makeQuizQuestion(1, 2, "Bạn nào thích ăn cá?", [
      "Con mèo",
      "Con vịt",
      "Con gà",
    ]);
    const q2 = makeQuizQuestion(2, 2, "Bé đi đâu buổi sáng?", [
      "Đi ngủ",
      "Đi học",
      "Đi bơi",
    ]);
    const getQuestion = vi
      .fn()
      // Initial load returns 500 -> recovers cleanly via Thử lại
      .mockRejectedValueOnce(new Error("HTTP 500"))
      .mockResolvedValueOnce(q1)
      .mockResolvedValueOnce(q2);
    const submitAnswer = vi
      .fn()
      .mockRejectedValueOnce(new Error("HTTP 500"))
      .mockResolvedValueOnce({
        answer_id: "w1",
        question_id: q1.question.id,
        submitted_answer: "Con vịt",
        is_correct: false,
        score: 0,
        feedback_code: "TRY_AGAIN",
        correct_answer: "Con mèo",
      });
    const skipQuestion = vi.fn().mockResolvedValue(undefined);
    servicesHook.mockReturnValue({
      comprehensionService: { getQuestion, submitAnswer, skipQuestion },
    } as unknown as ReadingServices);

    const onComplete = vi.fn();
    render(
      <ComprehensionQuestion
        child={childFixture}
        onComplete={onComplete}
        sessionId={TEST_SESSION_ID}
      />,
    );

    await tick(0);
    fireEvent.click(screen.getByRole("button", { name: /Thử lại/ }));
    await tick(0);
    expect(QuizRecognition.instances).toHaveLength(1);
    now += 2_000;
    act(() => lastRec().say("Con vịt"));
    await tick(0);
    expect(screen.getByRole("button", { name: /Con vịt/ })).toBeEnabled();
    expect(screen.getByText(/chưa lưu được/)).toBeInTheDocument();
    expect(QuizRecognition.instances).toHaveLength(2);
    now += 2_000;
    act(() => lastRec().say("Con vịt"));
    await tick(4_000);
    expect(screen.getByText("Bé đi đâu buổi sáng?")).toBeInTheDocument();
    expect(QuizRecognition.instances).toHaveLength(3);
    now += 2_000;
    act(() => lastRec().say("bỏ qua câu này"));
    await tick(0);
    expect(onComplete).toHaveBeenCalledOnce();
    expect(skipQuestion).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION_ID,
      q2.question.id,
    );
    expect(submitAnswer).toHaveBeenCalledTimes(2);
  });

  it("configures maxAlternatives=3, rescues noisy alt[0] via alt[1], and shows yellow checking preview during 850ms bare-letter settle", async () => {
    vi.useFakeTimers();
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);

    const q1 = makeQuizQuestion(1, 2, "Bé Thỏ nhìn thấy gì?", [
      "Một chú chim nhỏ",
      "Ông mặt trời to tròn",
      "Những bông hoa hồng",
    ]);
    const q2 = makeQuizQuestion(2, 2, "Ai hót trên cành cây?", [
      "Một chú chim nhỏ",
      "Chú mèo mướp",
      "Bác gấu nâu",
    ]);
    const getQuestion = vi
      .fn()
      .mockResolvedValueOnce(q1)
      .mockResolvedValueOnce(q2);
    const submitAnswer = vi
      .fn()
      .mockResolvedValueOnce({
        answer_id: "ans-alt-rescue",
        question_id: q1.question.id,
        submitted_answer: "Ông mặt trời to tròn",
        is_correct: true,
        score: 1,
        feedback_code: "CORRECT",
        correct_answer: "Ông mặt trời to tròn",
      })
      .mockResolvedValueOnce({
        answer_id: "ans-retract-a",
        question_id: q2.question.id,
        submitted_answer: "Một chú chim nhỏ",
        is_correct: true,
        score: 1,
        feedback_code: "CORRECT",
        correct_answer: "Một chú chim nhỏ",
      });
    servicesHook.mockReturnValue({
      comprehensionService: { getQuestion, submitAnswer },
    } as unknown as ReadingServices);

    render(
      <ComprehensionQuestion
        child={childFixture}
        onComplete={vi.fn()}
        sessionId={TEST_SESSION_ID}
      />,
    );

    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(QuizRecognition.instances).toHaveLength(1);
    expect(lastRec().maxAlternatives).toBe(3);

    // Rescue noisy alt[0] using alt[1] ("đáp án B")
    now += 2_000;
    act(() =>
      lastRec().sayAlternatives([
        { transcript: "tiếng gió thổi ngoài vườn", confidence: 0.91 },
        { transcript: "đáp án B", confidence: 0.86 },
        { transcript: "tờ rơi", confidence: 0.41 },
      ]),
    );
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(submitAnswer).toHaveBeenCalledWith(
      TEST_SESSION_ID,
      q1.question.id,
      "Ông mặt trời to tròn",
    );
    await tick(4_000);
    expect(QuizRecognition.instances).toHaveLength(2);

    // Bare "B" shows immediate yellow checking preview with 0 submissions, then retracts cleanly on "à không, con chọn A"
    now += 2_000;
    act(() => lastRec().say("B"));
    expect(
      screen.getByRole("button", { name: /Chú mèo mướp/ }),
    ).toHaveAttribute("data-choice-state", "checking");
    expect(submitAnswer).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
    });
    act(() => lastRec().say("à không, con chọn A"));
    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(
      screen.getByRole("button", { name: /Chú mèo mướp/ }),
    ).toHaveAttribute("data-choice-state", "default");
    expect(submitAnswer).toHaveBeenCalledTimes(2);
    expect(submitAnswer).toHaveBeenLastCalledWith(
      TEST_SESSION_ID,
      q2.question.id,
      "Một chú chim nhỏ",
    );
  });

  it("recovers the mic after silence and backgrounding, then keeps it off after a miss", async () => {
    vi.useFakeTimers();

    const q1 = makeQuizQuestion(1, 1, "Bé Thỏ hái gì tặng mẹ?", [
      "Quả táo đỏ",
      "Chiếc lá vàng",
      "Những bông hoa hồng",
    ]);
    const submitAnswer = vi.fn().mockResolvedValueOnce({
      answer_id: "ans-wrong-touch",
      question_id: q1.question.id,
      submitted_answer: "Quả táo đỏ",
      is_correct: false,
      score: 0,
      feedback_code: "TRY_AGAIN",
      story_hint: "Ở góc vườn đầy nắng có những bông hoa hồng thơm ngát.",
      correct_answer: "Những bông hoa hồng",
    });
    servicesHook.mockReturnValue({
      comprehensionService: {
        getQuestion: vi.fn().mockResolvedValueOnce(q1),
        submitAnswer,
      },
    } as unknown as ReadingServices);

    const onComplete = vi.fn();
    render(
      <ComprehensionQuestion
        child={childFixture}
        onComplete={onComplete}
        sessionId={TEST_SESSION_ID}
      />,
    );

    await tick(0);
    expect(QuizRecognition.instances).toHaveLength(1);
    const pauseBtn = screen.getByRole("button", { name: /Tạm dừng nghe/i });
    expect(pauseBtn).toHaveAttribute("aria-pressed", "false");

    // 7 consecutive no-speech / onend cycles must keep mic alive without collapsing
    for (let cycle = 0; cycle < 7; cycle += 1) {
      const startsBefore = lastRec().startCount;
      act(() => {
        if (cycle % 2 === 0) {
          lastRec().onerror?.({ error: "no-speech" });
        }
        lastRec().onend?.();
      });
      expect(lastRec().startCount).toBe(startsBefore + 1);
    }
    expect(pauseBtn).toHaveAttribute("aria-pressed", "false");

    // visibilitychange hidden -> visible pauses cleanly then creates a fresh listening instance
    const countBeforeHide = QuizRecognition.instances.length;
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => false,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await tick(0);
    expect(QuizRecognition.instances.length).toBe(countBeforeHide + 1);

    const countBeforeTouch = QuizRecognition.instances.length;
    fireEvent.click(screen.getByRole("button", { name: /Quả táo đỏ/ }));
    await tick(0);
    expect(screen.getByRole("button", { name: /Quả táo đỏ/ })).toHaveAttribute(
      "data-choice-state",
      "wrong",
    );
    expect(
      screen.getByRole("button", { name: /Những bông hoa hồng/ }),
    ).toHaveAttribute("data-choice-state", "correct");
    expect(lastRec().stopped).toBe(true);
    act(() => lastRec().say("hoa hồng"));
    await tick(2_000);
    expect(QuizRecognition.instances).toHaveLength(countBeforeTouch);
    expect(onComplete).toHaveBeenCalledOnce();
    expect(submitAnswer).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION_ID,
      q1.question.id,
      "Quả táo đỏ",
    );
  });
});
