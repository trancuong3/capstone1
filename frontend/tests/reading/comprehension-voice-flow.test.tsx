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

let previousRecognition: PropertyDescriptor | undefined;

beforeEach(() => {
  QuizRecognition.instances.length = 0;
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
  it("completes 3 questions with 0 clicks: reads question & A/B/C, blocks echo, accepts voice A/B/C & content, auto-advances", async () => {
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

    // Q1: Reads question + A, B, C + asks "Bé chọn đáp án nào?", then opens mic
    await waitFor(() => expect(QuizRecognition.instances).toHaveLength(1));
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

    // Auto-advances to Q2 and opens mic #2 without any button click
    await screen.findByText("Bé đi đâu buổi sáng?");
    await waitFor(() => expect(QuizRecognition.instances).toHaveLength(2));
    expect(submitAnswer).toHaveBeenCalledWith(
      TEST_SESSION_ID,
      q1.question.id,
      "Con mèo",
    );

    // Q2: Child answers using Vietnamese letter name "con chọn bê"
    now += 2_000;
    act(() => lastRec().say("con chọn bê"));

    // Auto-advances to Q3 and opens mic #3 with 0 clicks
    await screen.findByText("Ai nấu cơm cho bé?");
    await waitFor(() => expect(QuizRecognition.instances).toHaveLength(3));
    expect(submitAnswer).toHaveBeenCalledWith(
      TEST_SESSION_ID,
      q2.question.id,
      "Đi học",
    );

    // Q3: Child answers by speaking the choice content "Mẹ của bé"
    now += 2_000;
    act(() => lastRec().say("Mẹ của bé"));

    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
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

  it("waits 260ms for bare single-letter 'A', cancels on interim speech, and commits cross-segment self-correction 'B'", async () => {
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

    // Bare single-letter "A" previews A and does NOT submit at 150ms (< 260ms)
    act(() => lastRec().say("A"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(submitAnswer).not.toHaveBeenCalled();

    // New interim speech cancels the 260ms settle timer cleanly
    act(() => lastRec().sayInterim("à không"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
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

  it("fences late Q1 STT results out of Q2, adapts Thầy persona, speaks story_hint on wrong choice, and prevents double-submit", async () => {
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

    let resolveManual!: (val: unknown) => void;
    const submitAnswer = vi
      .fn()
      .mockResolvedValueOnce({
        answer_id: "ans-wrong",
        question_id: q1.question.id,
        submitted_answer: "Bạn Lan",
        is_correct: false,
        score: 0,
        feedback_code: "TRY_AGAIN",
        story_hint:
          "Con nhớ lại chi tiết: “Tan học, trời đổ mưa. Mi che ô cho…” nhé!",
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveManual = resolve;
          }),
      );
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

    await waitFor(() => expect(QuizRecognition.instances).toHaveLength(1));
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

    // Wrong voice choice records exact choice first, speaks story_hint, and re-opens mic
    now += 2_000;
    act(() => q1Rec.say("Bạn Lan"));
    await waitFor(() => expect(QuizRecognition.instances).toHaveLength(2));
    expect(submitAnswer).toHaveBeenCalledWith(
      TEST_SESSION_ID,
      q1.question.id,
      "Bạn Lan",
    );
    expect(
      screen.getByText(/Tan học, trời đổ mưa\. Mi che ô cho/),
    ).toBeInTheDocument();

    // Simultaneous click + STT does not double-submit
    const btnB = screen.getByRole("button", { name: /Bạn An/ });
    fireEvent.click(btnB);
    act(() => lastRec().say("con chọn B"));
    expect(submitAnswer).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveManual({
        answer_id: "ans-right",
        question_id: q1.question.id,
        submitted_answer: "Bạn An",
        is_correct: true,
        score: 1,
        feedback_code: "CORRECT",
      });
    });

    // Auto-praises and advances to Q2 cleanly
    await screen.findByText("Trời hôm đó thế nào?");
    await waitFor(() => expect(QuizRecognition.instances).toHaveLength(3));

    // Late result carrying Q1's pageId or stale epoch must NOT affect Q2
    now += 2_000;
    act(() =>
      lastRec().say("con chọn A", 0.95, {
        pageId: `quiz:${q1.question.id}`,
        sessionId: TEST_SESSION_ID,
      }),
    );
    expect(submitAnswer).toHaveBeenCalledTimes(2);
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

  it("speaks story_hint aloud on manual wrong tap and supports barge-in when tapping another choice (Mũi D P1)", async () => {
    const q1 = makeQuizQuestion(1, 1, "Mi cầm gì che mưa?", [
      "Chiếc ô",
      "Quả táo",
      "Quyển sách",
    ]);
    let resolveHintPlay: () => void = () => undefined;
    const submitAnswer = vi
      .fn()
      .mockResolvedValueOnce({
        answer_id: "ans-wrong-tap",
        question_id: q1.question.id,
        submitted_answer: "Quả táo",
        is_correct: false,
        score: 0,
        feedback_code: "TRY_AGAIN",
        story_hint: "Trong bài có câu: Mi cầm … che mưa cho bạn.",
      })
      .mockResolvedValueOnce({
        answer_id: "ans-right-tap",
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

    await waitFor(() => expect(QuizRecognition.instances).toHaveLength(1));
    speechPlayerMock.play.mockClear();
    speechPlayerMock.stop.mockClear();
    speechPlayerMock.play.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveHintPlay = resolve;
        }),
    );

    // Manual tap on wrong choice "Quả táo" -> must read story_hint aloud
    fireEvent.click(screen.getByRole("button", { name: /Quả táo/ }));
    await waitFor(() =>
      expect(speechPlayerMock.play).toHaveBeenCalledWith(
        expect.stringContaining("Mi cầm … che mưa cho bạn"),
        { coaching: true },
      ),
    );

    // Barge-in: child taps correct choice "Chiếc ô" while hint audio is still playing
    fireEvent.click(screen.getByRole("button", { name: /Chiếc ô/ }));
    expect(speechPlayerMock.stop).toHaveBeenCalled();
    act(() => resolveHintPlay());

    await waitFor(() =>
      expect(submitAnswer).toHaveBeenCalledWith(
        TEST_SESSION_ID,
        q1.question.id,
        "Chiếc ô",
      ),
    );
  });

  it("dispatches question prompt before prefetching choices A/B/C from index 0 and aborts in-flight prefetch on barge-in", async () => {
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
    // Question prompt MUST be dispatched before Choice A prefetch from index 0
    expect(callOrder[0]).toBe("play:Mi cầm gì che mưa?");
    expect(callOrder[1]).toBe("prefetch:Đáp án A: Chiếc ô");
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    // Barge-in tap aborts the in-flight prefetch signal immediately
    fireEvent.click(screen.getByRole("button", { name: /Chiếc ô/ }));
    expect(capturedSignal?.aborted).toBe(true);
    act(() => resolveQuestionPlay());
    await waitFor(() => expect(submitAnswer).toHaveBeenCalledTimes(1));
  });

  it("AUTO-QUIZ-02: speaks 10s silence reminder #1 and 12s reminder #2 (max 2), and scrolls beingRead option on mobile", async () => {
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

      // 12s more silence -> reminder #2
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_050);
      });
      expect(speechPlayerMock.play).toHaveBeenCalledTimes(2);

      // Another 20s silence -> NO 3rd reminder (capped at 2)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(speechPlayerMock.play).toHaveBeenCalledTimes(2);
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it("AUTO-QUIZ-03: walks 3-step anti-stuck ladder (hint -> eliminate -> explain & auto-advance), supports 'bỏ qua câu này', and recovers from API 500 without duplicate submits", async () => {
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
      // Q1 wrong #1 -> story_hint
      .mockResolvedValueOnce({
        answer_id: "w1",
        question_id: q1.question.id,
        submitted_answer: "Con vịt",
        is_correct: false,
        score: 0,
        feedback_code: "TRY_AGAIN",
        story_hint: "Con mèo thích ăn cá rán.",
      })
      // Q1 wrong #2 -> eliminates wrong choices
      .mockResolvedValueOnce({
        answer_id: "w2",
        question_id: q1.question.id,
        submitted_answer: "Con gà",
        is_correct: false,
        score: 0,
        feedback_code: "TRY_AGAIN",
        story_hint: "Con mèo thích ăn cá rán.",
      })
      // Q1 wrong #3 -> explains answer and auto-advances to Q2
      .mockResolvedValueOnce({
        answer_id: "w3",
        question_id: q1.question.id,
        submitted_answer: "Con vịt",
        is_correct: false,
        score: 0,
        feedback_code: "TRY_AGAIN",
        story_hint: "Con mèo thích ăn cá rán.",
      });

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

    // API 500 on getQuestion -> shows retry button -> recovers cleanly
    const retryBtn = await screen.findByRole("button", { name: /Thử lại/ });
    fireEvent.click(retryBtn);

    await waitFor(() => expect(QuizRecognition.instances).toHaveLength(1));

    // Wrong #1 -> story_hint
    now += 2_000;
    act(() => lastRec().say("Con vịt"));
    await waitFor(() => expect(submitAnswer).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/Con mèo thích ăn cá rán/)).toBeInTheDocument();

    // Wrong #2 -> eliminates wrong choices ("Con vịt" and "Con gà" marked data-eliminated-choice)
    now += 2_000;
    act(() => lastRec().say("Con gà"));
    await waitFor(() => expect(submitAnswer).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: /Con vịt/ })).toHaveAttribute(
      "data-eliminated-choice",
      "true",
    );
    expect(screen.getByRole("button", { name: /Con gà/ })).toHaveAttribute(
      "data-eliminated-choice",
      "true",
    );

    // Wrong #3 -> step 3 explains & auto-advances to Q2
    now += 2_000;
    act(() => lastRec().say("đáp án B"));
    await waitFor(() => expect(submitAnswer).toHaveBeenCalledTimes(3));
    await screen.findByText("Bé đi đâu buổi sáng?");
    await waitFor(() => expect(QuizRecognition.instances).toHaveLength(4));

    // On Q2: child says "bỏ qua câu này" -> advances & completes quiz without calling submitAnswer
    now += 2_000;
    act(() => lastRec().say("bỏ qua câu này"));
    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(submitAnswer).toHaveBeenCalledTimes(3);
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

  it("recovers mic across >=6 no-speech/onend cycles, visibilitychange hidden->visible, and wrong-touch story_hint retry", async () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);

    const q1 = makeQuizQuestion(1, 1, "Bé Thỏ hái gì tặng mẹ?", [
      "Quả táo đỏ",
      "Chiếc lá vàng",
      "Những bông hoa hồng",
    ]);
    const submitAnswer = vi
      .fn()
      .mockResolvedValueOnce({
        answer_id: "ans-wrong-touch",
        question_id: q1.question.id,
        submitted_answer: "Quả táo đỏ",
        is_correct: false,
        score: 0,
        feedback_code: "TRY_AGAIN",
        story_hint: "Ở góc vườn đầy nắng có những bông hoa hồng thơm ngát.",
        correct_answer: "Những bông hoa hồng",
      })
      .mockResolvedValueOnce({
        answer_id: "ans-right-voice",
        question_id: q1.question.id,
        submitted_answer: "Những bông hoa hồng",
        is_correct: true,
        score: 1,
        feedback_code: "CORRECT",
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

    await waitFor(() => expect(QuizRecognition.instances).toHaveLength(1));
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
    await waitFor(() =>
      expect(QuizRecognition.instances.length).toBe(countBeforeHide + 1),
    );

    // Wrong touch + story_hint restores voice listening so spoken retry completes question
    const countBeforeTouch = QuizRecognition.instances.length;
    fireEvent.click(screen.getByRole("button", { name: /Quả táo đỏ/ }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Quả táo đỏ/ }),
      ).toHaveAttribute("data-choice-state", "wrong"),
    );
    expect(
      screen.getByRole("button", { name: /Những bông hoa hồng/ }),
    ).toHaveAttribute("data-choice-state", "correct");
    await waitFor(() =>
      expect(QuizRecognition.instances.length).toBe(countBeforeTouch + 1),
    );

    now += 2_000;
    act(() => lastRec().say("hoa hồng"));
    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(submitAnswer).toHaveBeenLastCalledWith(
      TEST_SESSION_ID,
      q1.question.id,
      "Những bông hoa hồng",
    );
  });
});
