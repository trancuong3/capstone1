import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DifficultWordPracticePanel } from "@/components/reports/difficult-word-practice-panel";
import type { AudioQualitySnapshot } from "@/lib/reading/audio-quality";
import * as browserWasmStt from "@/lib/reading/browser-wasm-stt";
import * as localRecognition from "@/lib/reading/local-segment-speech-recognition";
import { resetAndroidNativeSpeechBridgeForTests } from "@/lib/reading/native-speech-bridge";
import {
  resetVoiceLockAndPolicyForTests,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";
import * as shortWordAudio from "@/lib/reading/short-word-audio";
import {
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
} from "@/lib/reading/voice-engine-status";
import type {
  DifficultWordDTO,
  DifficultWordPracticeAttemptDTO,
} from "@/types/reports";
import {
  childFixture,
  TEST_CHILD_ID,
} from "@/test/fixtures/report-data-fixture";

const {
  speechPlayerMock,
  speechRecorderMock,
  evaluatePracticeWordMock,
  getPracticeHistoryMock,
  difficultWordServiceMock,
} = vi.hoisted(() => {
  const evaluatePracticeWord = vi.fn();
  const getPracticeHistory = vi.fn(async () => ({
    storage_ready: true,
    items: [],
  }));
  return {
    speechPlayerMock: {
      isPlaying: false,
      isPaused: false,
      state: "idle" as const,
      fallbackNotice: null,
      play: vi.fn<
        (text: string, options?: { onPlay?: () => void }) => Promise<void>
      >(async () => {}),
      prefetch: vi.fn(async () => {}),
      playWithWordTimings: vi.fn(async () => {}),
      matchesRecentPlayback: vi.fn(() => false),
      pause: vi.fn(),
      resume: vi.fn(async () => {}),
      stop: vi.fn(),
    },
    speechRecorderMock: {
      isRecording: false,
      isSpeaking: false,
      audioLevel: 0,
      prepare: vi.fn(async () => {}),
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => new Blob(["wav-bytes"], { type: "audio/webm" })),
      cancel: vi.fn(),
      getStream: vi.fn(() => null),
      getIsSpeaking: vi.fn(() => false),
      getQuality: vi.fn<() => AudioQualitySnapshot>(),
      getSettings: vi.fn(() => ({})),
    },
    evaluatePracticeWordMock: evaluatePracticeWord,
    getPracticeHistoryMock: getPracticeHistory,
    difficultWordServiceMock: {
      getPracticeHistory,
      evaluatePracticeWord,
    },
  };
});

vi.mock("@/hooks/use-speech-player", () => ({
  useSpeechPlayer: () => speechPlayerMock,
}));
vi.mock("@/hooks/use-speech-recorder", () => ({
  useSpeechRecorder: () => speechRecorderMock,
}));
vi.mock("@/hooks/use-report-services", () => ({
  useReportServices: () => ({
    difficultWordService: difficultWordServiceMock,
  }),
}));

const wordItem: DifficultWordDTO = {
  normalized_word: "một",
  display_text: "một",
  difficulty_score: 3,
  omission_count: 0,
  repetition_count: 0,
  long_pause_count: 0,
  read_example_count: 0,
  session_count: 1,
  mispronunciation_count: 1,
  last_seen_at: "2026-11-18T00:00:00Z",
  practice_status: "NOT_PRACTICED",
  evidence_word_ids: ["33333333-3333-4333-8333-333333333333"],
};

const nextWordItem: DifficultWordDTO = {
  ...wordItem,
  normalized_word: "có",
  display_text: "có",
  evidence_word_ids: ["33333333-3333-4333-8333-333333333334"],
};

let fixtureAttemptId = 0;
function makeAttempt(
  status: DifficultWordPracticeAttemptDTO["assessment_status"],
  transcript: string | null,
): DifficultWordPracticeAttemptDTO {
  return {
    attempt_id: `44444444-4444-4444-8444-${String(++fixtureAttemptId).padStart(12, "0")}`,
    child_id: TEST_CHILD_ID,
    normalized_word: "một",
    display_text: "một",
    attempt_number: 1,
    state: "COMPLETED",
    assessment_status: status,
    recognition_source:
      status === "NO_CLEAR_AUDIO" ? "AUDIO_QUALITY_GATE" : "SERVER_STT",
    spoken_transcript: transcript,
    confidence: null,
    audio_duration_ms: 700,
    assessment_version: 1,
    evidence_word_ids: ["33333333-3333-4333-8333-333333333333"],
    evidence_count_unchanged: true,
    started_at: "2026-11-18T00:00:00Z",
    completed_at: "2026-11-18T00:00:01Z",
    feedback_message:
      status === "INCORRECT"
        ? "Con nghe lại rồi đọc theo nhé!"
        : "Máy chưa nghe rõ giọng của con.",
    next_recommended_word: null,
    word_progress: {
      normalized_word: "một",
      practice_status:
        status === "CORRECT" ? "IN_PROGRESS" : "NEEDS_MORE_PRACTICE",
      practice_attempts_count: 1,
      practice_correct_count: status === "CORRECT" ? 1 : 0,
      practice_incorrect_count: status === "INCORRECT" ? 1 : 0,
      practice_uncertain_count:
        status === "UNCERTAIN" || status === "NO_CLEAR_AUDIO" ? 1 : 0,
      consecutive_correct_count: status === "CORRECT" ? 1 : 0,
      required_consecutive_correct: 2,
      last_practiced_at: "2026-11-18T00:00:01Z",
      last_practice_status: status,
    },
  };
}

describe("DifficultWordPracticePanel hands-free pre-warm + auto-retry + loop breaker", () => {
  beforeEach(() => {
    speechPlayerMock.play.mockReset().mockResolvedValue(undefined);
    speechPlayerMock.stop.mockClear();
    speechPlayerMock.prefetch.mockClear();
    speechPlayerMock.matchesRecentPlayback.mockReset().mockReturnValue(false);
    speechRecorderMock.getStream.mockReset().mockReturnValue(null);
    speechRecorderMock.prepare.mockReset().mockResolvedValue(undefined);
    speechRecorderMock.start.mockReset().mockResolvedValue(undefined);
    speechRecorderMock.stop
      .mockReset()
      .mockResolvedValue(new Blob(["wav-bytes"], { type: "audio/webm" }));
    speechRecorderMock.cancel.mockClear();
    speechRecorderMock.getQuality.mockReset().mockReturnValue({
      status: "SPEECH_DETECTED",
      durationMs: 700,
      speechDurationMs: 180,
      silenceDurationMs: 400,
      rms: 0.02,
      peak: 0.07,
      noiseFloor: 0.001,
      clipped: false,
      isSpeaking: false,
    });
    evaluatePracticeWordMock.mockReset();
    getPracticeHistoryMock.mockReset().mockResolvedValue({
      storage_ready: true,
      items: [],
    });
    resetVoiceEngineStatus();
    resetVoiceLockAndPolicyForTests();
    browserWasmStt.resetBrowserWasmSttForTests();
    resetAndroidNativeSpeechBridgeForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetVoiceEngineStatus();
    resetVoiceLockAndPolicyForTests();
    browserWasmStt.resetBrowserWasmSttForTests();
    resetAndroidNativeSpeechBridgeForTests();
  });

  it("keeps an interim target out of assessment and lets the child finish without answer hints", async () => {
    const user = userEvent.setup();
    const segment = Object.assign(
      Object.create(localRecognition.LocalSegmentSpeechRecognition.prototype),
      {
        start: vi.fn(),
        stop: vi.fn(() => segment.onend?.()),
        abort: vi.fn(),
        getEpoch: () => 1,
      },
    );
    const resolve = vi
      .spyOn(localRecognition, "resolveLocalFirstSpeechRecognitionConstructor")
      .mockReturnValue(
        class {
          constructor() {
            return segment;
          }
        } as never,
      );
    speechRecorderMock.getStream.mockReturnValue({
      getAudioTracks: () => [{}],
    } as never);
    evaluatePracticeWordMock.mockResolvedValue(
      makeAttempt("NO_CLEAR_AUDIO", null),
    );
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await waitFor(() => expect(segment.start).toHaveBeenCalledOnce());
    const context = resolve.mock.calls[0][2]?.();
    expect.soft(context?.keyterms).toBeUndefined();
    const now = performance.now() + 2000;
    vi.spyOn(performance, "now").mockReturnValue(now);
    await act(async () =>
      segment.onresult({
        resultIndex: 0,
        results: [
          {
            isFinal: false,
            length: 1,
            epoch: 1,
            onsetAt: now - 150,
            0: { transcript: "một", confidence: 0.96 },
          },
        ],
      }),
    );
    expect(speechRecorderMock.stop).not.toHaveBeenCalled();
    expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(evaluatePracticeWordMock).toHaveBeenCalledOnce(),
    );
    const payload = evaluatePracticeWordMock.mock.calls[0][1];
    expect(payload.browser_transcript).toBeUndefined();
    expect(payload.browser_confidence).toBeUndefined();
  });

  it("offers the next word without starting a recording on an unsupported token", async () => {
    const word = { ...wordItem, normalized_word: "trng", display_text: "trng" };
    const choose = vi.fn();
    render(
      <DifficultWordPracticePanel
        autoStart
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={choose}
        word={word}
        words={[word, nextWordItem]}
      />,
    );
    const next = await screen.findByRole("button", {
      name: /Sang từ tiếp theo/,
    });
    expect(
      screen.queryByRole("button", {
        name: /Nghe từ|Nghe phát âm mẫu|Bắt đầu luyện/,
      }),
    ).toBeNull();
    fireEvent.click(next);
    expect(choose).toHaveBeenCalledWith(nextWordItem.normalized_word, {
      autoStart: false,
    });
    expect(speechRecorderMock.prepare).not.toHaveBeenCalled();
    expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
  });

  it.each(["a+b", "A.I.", "hòá", "trng", "SGK", "Bé@Lan", "k9"])(
    "will not warm, speak or assess an ambiguous source even on auto-start: %s",
    async (text) => {
      const word = { ...wordItem, normalized_word: text, display_text: text };
      render(
        <DifficultWordPracticePanel
          autoStart
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={vi.fn()}
          word={word}
          words={[word]}
        />,
      );
      await screen.findByTestId("phonics-lesson-unsupported");
      expect(screen.queryByText(/vẫn có thể nghe đọc mẫu cả từ/i)).toBeNull();
      expect(screen.queryByTestId("phonics-tab-meaning")).toBeNull();
      await act(async () => new Promise((r) => setTimeout(r, 18)));
      for (const button of screen.queryAllByRole("button", {
        name: /Nghe phát âm mẫu|Bắt đầu luyện|Nghe từ/,
      })) {
        fireEvent.click(button);
      }
      expect(speechPlayerMock.prefetch).not.toHaveBeenCalled();
      expect(speechPlayerMock.play).not.toHaveBeenCalled();
      expect(speechRecorderMock.prepare).not.toHaveBeenCalled();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
    },
  );

  it("allows a nine-second cold sample to finish without reopening the mic", async () => {
    vi.useFakeTimers();
    try {
      speechPlayerMock.play.mockImplementationOnce(
        async (_text, options?: { onPlay?: () => void }) => {
          await new Promise((r) => setTimeout(r, 9_000));
          options?.onPlay?.();
          await new Promise((r) => setTimeout(r, 8_100));
        },
      );
      render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={vi.fn()}
          word={wordItem}
          words={[wordItem]}
        />,
      );
      const button = screen.getByRole("button", { name: "Nghe phát âm mẫu" });
      speechPlayerMock.stop.mockClear();
      fireEvent.click(button);
      await act(async () => vi.advanceTimersByTimeAsync(16_900));
      fireEvent.click(button);
      expect(speechPlayerMock.play).toHaveBeenCalledOnce();
      expect(speechPlayerMock.stop).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(300));
      fireEvent.click(button);
      expect(speechPlayerMock.play).toHaveBeenCalledTimes(2);
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks the child to wait while the teacher loads and never records after Pause", async () => {
    let finish!: () => void;
    const user = userEvent.setup();
    speechPlayerMock.play.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const panel = (
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />
    );
    render(panel);
    try {
      Object.assign(speechPlayerMock, { state: "loading", isPlaying: true });
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalledOnce());
      expect(screen.getByText("Đang chuẩn bị giọng đọc")).toBeVisible();
      expect(screen.getByText(/Bé chờ.*Đang nghe bé/)).toBeVisible();
      expect(screen.queryByText("Con đọc từ trên màn hình nhé.")).toBeNull();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: /Tạm dừng/ }));
      await act(async () => finish());
      expect(
        screen.getByRole("button", { name: /Tiếp tục luyện/ }),
      ).toBeEnabled();
      expect(screen.queryByText("Đang chuẩn bị giọng đọc")).toBeNull();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
    } finally {
      Object.assign(speechPlayerMock, { state: "idle", isPlaying: false });
    }
  });

  it("does not listen or evaluate after an instruction fails to play", async () => {
    speechPlayerMock.play.mockRejectedValueOnce(new Error("no audio"));
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalledOnce());
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
    expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
    expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
      retainStream: false,
    });
    const retry = screen.getByRole("button", { name: "Thử lại từ này" });
    expect(retry).toBeEnabled();
    await userEvent.setup().click(retry);
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledOnce(),
    );
    expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
  });

  it("does not truncate a practice sample on a repeat tap and lets the child replay once it ends", async () => {
    const user = userEvent.setup();
    let finish!: () => void;
    speechPlayerMock.play.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );
    const sample = screen.getByRole("button", { name: "Nghe phát âm mẫu" });
    await user.click(sample);
    await user.click(sample);
    expect(speechPlayerMock.play).toHaveBeenCalledOnce();
    await act(async () => finish());
    await user.click(sample);
    expect(speechPlayerMock.play).toHaveBeenCalledTimes(2);
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
  });

  it("keeps an acoustic copy of the just-played sample out of word practice evaluation", async () => {
    speechPlayerMock.matchesRecentPlayback.mockReturnValue(true);
    const user = userEvent.setup();
    const progress = vi.fn(async () => {});
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={progress}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await user.click(
      await screen.findByRole("button", { name: /Dừng ghi âm/ }),
    );
    await waitFor(() =>
      expect(speechPlayerMock.matchesRecentPlayback).toHaveBeenCalled(),
    );
    expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalled();
    expect(screen.queryByText("Đọc sai")).not.toBeInTheDocument();
  });

  it("keeps a clear try separate from noise, spells only on two fresh turns and waits for an explicit choice after the phrase", async () => {
    const onSelectWord = vi.fn();
    const user = userEvent.setup();
    const lesson = vi
      .fn<(plan: { steps: readonly { kind: string }[] }) => Promise<void>>()
      .mockResolvedValue(undefined);
    Object.assign(speechPlayerMock, { playPhonicsLesson: lesson });
    try {
      let attempt = 0;
      evaluatePracticeWordMock.mockImplementation(async () => {
        attempt++;
        return {
          ...makeAttempt(
            attempt === 1 ? "UNCERTAIN" : "INCORRECT",
            attempt === 1 ? "mốt" : "ghế",
          ),
          attempt_id: "turn-" + attempt,
        };
      });
      render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={onSelectWord}
          contextPhrase="Bé cầm một bông hoa."
          word={wordItem}
          words={[wordItem, nextWordItem]}
        />,
      );
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      const submit = async (at: number) => {
        await waitFor(() =>
          expect(speechRecorderMock.start).toHaveBeenCalledTimes(at),
        );
        await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
        await waitFor(() =>
          expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(at),
        );
      };
      await submit(1);
      await submit(2);
      expect(lesson).not.toHaveBeenCalled();
      expect(screen.queryByTestId("practice-phrase-prompt")).toBeNull();
      await submit(3);
      await waitFor(() => expect(lesson).toHaveBeenCalledTimes(1));
      expect(
        lesson.mock.calls[0][0].steps.map((step) => step.kind),
      ).not.toContain("context_phrase");
      expect(
        speechPlayerMock.play.mock.calls.map(([text]) => text).join(" "),
      ).not.toMatch(/một bông|Đến lượt/i);
      await submit(4);
      expect(
        await screen.findByTestId("practice-phrase-prompt"),
      ).toHaveTextContent("một bông hoa");
      expect(
        speechPlayerMock.play.mock.calls.filter(
          ([text]) => text === "một bông hoa",
        ),
      ).toHaveLength(1);
      expect(onSelectWord).not.toHaveBeenCalled();
      expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
        retainStream: false,
      });
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(4);
      await user.click(
        await screen.findByRole("button", { name: /Nghe phát âm mẫu/ }),
      );
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(4);
      await user.click(screen.getByRole("button", { name: /Tiếp tục thử/ }));
      await submit(5);
      expect(
        await screen.findByRole("button", { name: /Tiếp tục thử/ }),
      ).toBeEnabled();
      expect(lesson).toHaveBeenCalledTimes(1);
      expect(
        speechPlayerMock.play.mock.calls.filter(
          ([text]) => text === "một bông hoa",
        ),
      ).toHaveLength(1);
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(5);
      await user.click(screen.getByRole("button", { name: "Tạm dừng" }));
      expect(
        screen.getByRole("button", { name: /Tiếp tục luyện/ }),
      ).toBeEnabled();
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(5);
    } finally {
      Reflect.deleteProperty(speechPlayerMock, "playPhonicsLesson");
    }
  }, 20000);

  it("does not escalate a replay of the same evaluation or let it open an endless mic loop", async () => {
    const user = userEvent.setup();
    evaluatePracticeWordMock.mockResolvedValue(makeAttempt("INCORRECT", "ghế"));
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        contextPhrase="Bé cầm một bông hoa."
        word={wordItem}
        words={[wordItem, nextWordItem]}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    for (const turn of [1, 2]) {
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(turn),
      );
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    }
    expect(
      await screen.findByRole("button", { name: /Tiếp tục thử/ }),
    ).toBeEnabled();
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
    expect(
      speechPlayerMock.play.mock.calls.map(([text]) => text).join(" "),
    ).not.toMatch(/một bông|mờ|một$/i);
    expect(screen.queryByTestId("practice-phrase-prompt")).toBeNull();
  });

  it("pre-warms mic before prompt, auto-reopens mic after wrong pronunciation, and pauses with explicit buttons on repeated silence", async () => {
    const order: string[] = [];
    speechRecorderMock.prepare.mockImplementation(async () => {
      order.push("prepare");
    });
    speechPlayerMock.play.mockImplementation(async (txt: string) => {
      order.push(`tts:${txt}`);
    });
    speechRecorderMock.start.mockImplementation(async () => {
      order.push("start");
    });

    evaluatePracticeWordMock.mockResolvedValueOnce(
      makeAttempt("INCORRECT", "mốt"),
    );

    const user = userEvent.setup();
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1),
    );
    // Verify pre-warmed mic order: prepare -> TTS prompt -> warm start(short-word, retainStream)
    expect(order.slice(0, 3)).toEqual([
      "prepare",
      "tts:Con đọc từ trên màn hình nhé.",
      "start",
    ]);
    expect(speechRecorderMock.start).toHaveBeenCalledWith({
      mode: "short-word",
      retainStream: true,
    });
    expect(screen.getByText("Đang nghe bé")).toBeInTheDocument();

    // Turn 1: INCORRECT ("mốt") -> auto-reopens mic WITHOUT extra user taps
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
    );
    expect(screen.queryByText("Đọc sai")).toBeNull();

    speechRecorderMock.getQuality.mockReturnValue({
      ...speechRecorderMock.getQuality(),
      status: "SILENCE",
      speechDurationMs: 0,
      rms: 0,
      peak: 0,
    });
    // The first silent capture retries, while the second plays one model.
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(3),
    );

    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    expect(
      await screen.findByRole("button", { name: /Tiếp tục thử/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Tạm dừng" }),
    ).toBeInTheDocument();
    expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
      retainStream: false,
    });
    expect(
      speechPlayerMock.play.mock.calls
        .map(([text]) => text)
        .filter((s) => s.includes("đang nghe")),
    ).toHaveLength(1);
    expect(
      speechPlayerMock.play.mock.calls.map(([text]) => text),
    ).not.toContain("một");
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(3);
    expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(1);

    // Explicit continue button resumes fresh cycle
    await user.click(screen.getByRole("button", { name: /Tiếp tục thử/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(4),
    );
  }, 15_000);

  it("cancels TTS/recorder on exit during evaluation (discarding late responses) and advances to next word after retry-then-CORRECT", async () => {
    const onSelectWord = vi.fn();
    const onClose = vi.fn();
    let resolveLateEval:
      ((value: DifficultWordPracticeAttemptDTO) => void) | undefined;

    evaluatePracticeWordMock.mockImplementationOnce(
      () =>
        new Promise<DifficultWordPracticeAttemptDTO>((resolve) => {
          resolveLateEval = resolve;
        }),
    );

    const user = userEvent.setup();
    const { unmount } = render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={onClose}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={onSelectWord}
        word={wordItem}
        words={[wordItem, nextWordItem]}
      />,
    );

    // Scenario A: Exit while EVALUATING is in flight -> cancels mic & ignores late evaluation
    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1),
    );
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(1),
    );

    await user.click(screen.getByRole("button", { name: /Quay về danh sách/ }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(speechPlayerMock.stop).toHaveBeenCalled();
    expect(speechRecorderMock.cancel).toHaveBeenCalled();

    // Resolving late promise after close/unmount must not call onSelectWord
    resolveLateEval?.(makeAttempt("CORRECT", "một"));
    await Promise.resolve();
    expect(onSelectWord).not.toHaveBeenCalled();
    unmount();

    // Scenario B: UNCERTAIN -> auto-retry -> CORRECT resets loop and auto-advances to next word
    evaluatePracticeWordMock
      .mockResolvedValueOnce(makeAttempt("UNCERTAIN", "bé hãy đọc"))
      .mockResolvedValueOnce(makeAttempt("CORRECT", "một"));

    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={onSelectWord}
        word={wordItem}
        words={[wordItem, nextWordItem]}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
    );
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(3),
    );
    expect(screen.getByText("Nghe chưa rõ")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(
      () =>
        expect(onSelectWord).toHaveBeenCalledWith("có", {
          autoStart: true,
        }),
      { timeout: 4000 },
    );
  }, 15_000);

  it("isolates PARENT_PRIVATE book difficult words to PRIVATE TTS cache scope (never shared CATALOG)", async () => {
    const user = userEvent.setup();
    const privateWord: DifficultWordDTO = {
      ...wordItem,
      normalized_word: "bướm",
      display_text: "bướm",
      sources: [
        {
          book_id: "99999999-9999-4999-8999-999999999999",
          visibility_scope: "PARENT_PRIVATE",
          is_private_book: true,
          page_id: "88888888-8888-4888-8888-888888888888",
          page_revision_id: "77777777-7777-4777-8777-777777777777",
          context_phrase: "con bướm vàng",
          last_seen_at: "2026-11-26T00:00:00Z",
        },
      ],
    };

    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={privateWord}
        words={[privateWord]}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Nghe phát âm mẫu/i }));
    await waitFor(() =>
      expect(speechPlayerMock.play).toHaveBeenCalledWith(
        "bướm",
        expect.objectContaining({
          wordSample: true,
          bookId: "99999999-9999-4999-8999-999999999999",
          isPrivateBook: true,
          cacheScope: "PRIVATE",
        }),
      ),
    );
  });

  it("does not reopen a server-paused mic for a manual sample", async () => {
    const user = userEvent.setup();
    evaluatePracticeWordMock.mockResolvedValueOnce(
      makeAttempt("UNCERTAIN", "dừng luyện"),
    );
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await user.click(
      await screen.findByRole("button", { name: /Dừng ghi âm/ }),
    );
    expect(
      await screen.findByRole("button", { name: /Tiếp tục luyện/ }),
    ).toBeEnabled();
    await user.click(screen.getByRole("button", { name: /Nghe phát âm mẫu/ }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 450)));
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole("button", { name: /Tiếp tục luyện/ }),
    ).toBeEnabled();
  });

  it("AUTO-DW-01: hands-free ladder (first miss -> waits -> 'đánh vần giúp con' -> partial syllable SPELLING_STEP_ONLY -> full word CORRECT -> auto-advances with autoStart=true)", async () => {
    class DwRecognition {
      static instances: DwRecognition[] = [];
      onresult: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      continuous = true;
      interimResults = true;
      lang = "vi-VN";
      constructor() {
        DwRecognition.instances.push(this);
      }
      start() {}
      stop() {
        this.onend?.();
      }
      abort() {}
      say(transcript: string, confidence = 0.95) {
        this.onresult?.({
          resultIndex: 0,
          results: [
            { isFinal: true, length: 1, 0: { transcript, confidence } },
          ],
        });
      }
    }
    const prevRec = Object.getOwnPropertyDescriptor(
      window,
      "SpeechRecognition",
    );
    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: DwRecognition,
    });
    try {
      const phraseWord: DifficultWordDTO = {
        ...wordItem,
        normalized_word: "có",
        display_text: "có",
        sources: [
          {
            book_id: "33333333-3333-4333-8333-333333333333",
            visibility_scope: "PUBLIC_CATALOG",
            is_private_book: false,
            page_id: "55555555-5555-4555-8555-555555555555",
            page_revision_id: "66666666-6666-4666-8666-666666666666",
            context_phrase: "Bé có một bông hoa.",
            last_seen_at: "2026-11-26T00:00:00Z",
          },
        ],
      };
      const secondWord: DifficultWordDTO = {
        ...wordItem,
        normalized_word: "ngập ngừng",
        display_text: "ngập ngừng",
      };
      const onSelectWord = vi.fn();

      // Turn 1: INCORRECT ("cò") -> switches to context phrase
      // Turn 4 (after phonics + SPELLING_STEP_ONLY): CORRECT ("có")
      evaluatePracticeWordMock
        .mockResolvedValueOnce({
          ...makeAttempt("INCORRECT", "cò"),
          normalized_word: "có",
          display_text: "có",
        })
        .mockResolvedValueOnce({
          ...makeAttempt("CORRECT", "có"),
          normalized_word: "có",
          display_text: "có",
          next_recommended_word: "ngập ngừng",
        });

      const user = userEvent.setup();
      render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={onSelectWord}
          word={phraseWord}
          words={[phraseWord, secondWord]}
        />,
      );

      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(1),
      );
      // Wait for the child before choosing the next level of support.
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
      expect(
        speechPlayerMock.play.mock.calls.map(([text]) => text).join(" "),
      ).not.toContain("có một bông");
      expect(screen.queryByTestId("practice-phrase-prompt")).toBeNull();
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
      );

      // Attempt 2: child asks "đánh vần giúp con" -> runs phonics steps & reopens mic
      DwRecognition.instances.at(-1)!.say("đánh vần giúp con");
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(3),
      );
      expect(speechPlayerMock.play).toHaveBeenCalledWith(
        expect.stringContaining("Đến lượt con"),
        expect.any(Object),
      );

      // Attempt 3: child says partial syllable ("cờ o") -> SPELLING_STEP_ONLY (must NOT evaluate or advance!)
      const evalCallsBeforePartial = evaluatePracticeWordMock.mock.calls.length;
      DwRecognition.instances.at(-1)!.say("cờ o");
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(4),
      );
      expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(
        evalCallsBeforePartial,
      );
      expect(speechPlayerMock.play.mock.calls.at(-1)?.[0]).toMatch(
        /đọc trọn tiếng/i,
      );
      expect(speechPlayerMock.play.mock.calls.at(-1)?.[0]).not.toMatch(/“có”/i);
      expect(onSelectWord).not.toHaveBeenCalled();
      DwRecognition.instances.at(-1)!.say("cờ o");
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
      expect(
        await screen.findByRole("button", { name: /Tiếp tục thử/ }),
      ).toBeEnabled();
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(4);
      expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(
        evalCallsBeforePartial,
      );
      expect(
        speechPlayerMock.play.mock.calls.filter(([s]) =>
          s.includes("đọc trọn tiếng"),
        ),
      ).toHaveLength(1);
      await user.click(screen.getByRole("button", { name: /Tiếp tục thử/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(5),
      );

      // Attempt 4: child says full word "có" -> CORRECT_AFTER_SPELLING -> auto-advances with autoStart=true
      DwRecognition.instances.at(-1)!.say("có");
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
      await waitFor(
        () =>
          expect(onSelectWord).toHaveBeenCalledWith("ngập ngừng", {
            autoStart: true,
          }),
        { timeout: 4000 },
      );
      expect(evaluatePracticeWordMock.mock.calls[0][1].assisted).not.toBe(true);
      expect(evaluatePracticeWordMock.mock.calls.at(-1)?.[1]).toMatchObject({
        assisted: true,
      });
      expect(screen.getByTestId("word-mastery-outcome")).toHaveAttribute(
        "data-mastery-outcome",
        "CORRECT_AFTER_SPELLING",
      );
    } finally {
      if (prevRec) Object.defineProperty(window, "SpeechRecognition", prevRec);
      else Reflect.deleteProperty(window, "SpeechRecognition");
    }
  }, 15_000);

  it("AUTO-DW-02: max attempts waits for explicit next, voice 'từ tiếp theo'/'dừng luyện' work, and offline evaluate retries idempotently with same request_id", async () => {
    class DwRecognition {
      static instances: DwRecognition[] = [];
      onresult: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      continuous = true;
      interimResults = true;
      lang = "vi-VN";
      constructor() {
        DwRecognition.instances.push(this);
      }
      start() {}
      stop() {
        this.onend?.();
      }
      abort() {}
      say(transcript: string, confidence = 0.95) {
        this.onresult?.({
          resultIndex: 0,
          results: [
            { isFinal: true, length: 1, 0: { transcript, confidence } },
          ],
        });
      }
    }
    const prevRec = Object.getOwnPropertyDescriptor(
      window,
      "SpeechRecognition",
    );
    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: DwRecognition,
    });
    try {
      const onSelectWord = vi.fn();
      const user = userEvent.setup();

      // 1) Offline failure -> idempotent retry keeps exact same request_id
      evaluatePracticeWordMock
        .mockRejectedValueOnce(new Error("Network offline"))
        .mockResolvedValueOnce(makeAttempt("CORRECT", "một"));

      const { unmount } = render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={onSelectWord}
          word={wordItem}
          words={[wordItem, nextWordItem]}
        />,
      );

      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(1),
      );
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));

      const retrySaveBtn = await screen.findByRole("button", {
        name: /Lưu lại kết quả/,
      });
      const firstRequestId =
        evaluatePracticeWordMock.mock.calls[0][1].request_id;
      await user.click(retrySaveBtn);
      await waitFor(() =>
        expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(2),
      );
      expect(evaluatePracticeWordMock.mock.calls[1][1].request_id).toBe(
        firstRequestId,
      );
      unmount();

      // 2) Voice "dừng luyện" -> PAUSED, then "từ tiếp theo" -> auto-advances
      const { unmount: unmountPause } = render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={onSelectWord}
          word={wordItem}
          words={[wordItem, nextWordItem]}
        />,
      );
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
      );
      DwRecognition.instances.at(-1)!.say("dừng luyện");
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
      expect(
        await screen.findByRole("button", { name: /Tiếp tục luyện/ }),
      ).toBeInTheDocument();
      await user.click(
        screen.getByRole("button", { name: "Nghe phát âm mẫu" }),
      );
      await act(async () => new Promise((resolve) => setTimeout(resolve, 450)));
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
      expect(
        screen.getByRole("button", { name: /Tiếp tục luyện/ }),
      ).toBeEnabled();
      await user.click(screen.getByRole("button", { name: /Tiếp tục luyện/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(3),
      );
      onSelectWord.mockClear();
      DwRecognition.instances.at(-1)!.say("từ tiếp theo");
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
      expect(onSelectWord).toHaveBeenCalledWith("có", { autoStart: true });
      unmountPause();

      let attempt = 0;
      evaluatePracticeWordMock.mockImplementation(async () => ({
        ...makeAttempt("INCORRECT", "ghế"),
        attempt_id: "try-" + ++attempt,
      }));
      onSelectWord.mockClear();
      render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={onSelectWord}
          word={wordItem}
          words={[wordItem, nextWordItem]}
        />,
      );
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      for (let i = 1; i <= 3; i += 1) {
        await waitFor(() =>
          expect(speechRecorderMock.start).toHaveBeenCalledTimes(3 + i),
        );
        await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
      }
      const next = await screen.findByRole("button", {
        name: /Sang từ tiếp theo/,
      });
      expect(onSelectWord).not.toHaveBeenCalled();
      expect(
        speechPlayerMock.play.mock.calls.map(([text]) => text).join(" "),
      ).not.toContain("từ này mình luyện thêm sau");
      await user.click(next);
      expect(onSelectWord).toHaveBeenCalledWith("có", { autoStart: true });
    } finally {
      if (prevRec) Object.defineProperty(window, "SpeechRecognition", prevRec);
      else Reflect.deleteProperty(window, "SpeechRecognition");
    }
  }, 20_000);

  it.each([
    ["LOCAL_VOICE_UNAVAILABLE", 4_000, true],
    ["LOCAL_VOICE_UNCONFIGURED", 30_000, true],
    ["LOCAL_STT_UNAVAILABLE", 30_000, false],
  ] as const)(
    "keeps Pause available while loading the recognizer for %s",
    async (errorCode, expectedInitMs, ready) => {
      const ttsOnly = errorCode === "LOCAL_STT_UNAVAILABLE";
      setCachedVoiceEngineHealth({
        default_mode: "local_only",
        default_voice_id: "local_north_truc_ly",
        local: {
          available: ttsOnly,
          stt_ready: false,
          tts_ready: ttsOnly,
          configured: errorCode !== "LOCAL_VOICE_UNCONFIGURED",
          error_code: errorCode,
        },
        google: {
          stt_configured: false,
          tts_configured: false,
          stt_cooldown: false,
          tts_cooldown: false,
        },
      });
      vi.spyOn(browserWasmStt, "detectBrowserWasmSttSupport").mockReturnValue({
        supported: true,
        worker: true,
        wasm: true,
        simd: true,
        indexedDb: true,
        subtleCrypto: true,
        isSecureContext: true,
        reason: null,
      });

      let capturedSignal: AbortSignal | undefined;
      let capturedOpts:
        | { initTimeoutMs?: number; timeoutMs?: number; signal?: AbortSignal }
        | undefined;
      let resolveWasm:
        | ((val: { readonly text: string; readonly decodeMs: number }) => void)
        | undefined;

      const fakeWasmClient = {
        isReady: () => ready,
        subscribeProgress: () => () => {},
        init: vi.fn(async () => {}),
        transcribeSamples: vi.fn(),
        transcribeBlob: vi.fn(
          (
            _blob: Blob,
            opts?: {
              initTimeoutMs?: number;
              timeoutMs?: number;
              signal?: AbortSignal;
            },
          ) => {
            capturedOpts = opts;
            capturedSignal = opts?.signal;
            return new Promise<{
              readonly text: string;
              readonly decodeMs: number;
            }>((resolve, reject) => {
              resolveWasm = resolve;
              opts?.signal?.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            });
          },
        ),
      };
      vi.spyOn(browserWasmStt, "getBrowserWasmSttClient").mockReturnValue(
        fakeWasmClient as unknown as browserWasmStt.BrowserWasmSttClient,
      );

      const user = userEvent.setup();
      render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={vi.fn()}
          word={wordItem}
          words={[wordItem]}
        />,
      );

      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(1),
      );

      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));

      // Immediately transitions to EVALUATING while WASM is still decoding
      expect(await screen.findByText("Đang kiểm tra")).toBeInTheDocument();
      const progress = screen.getByTestId("practice-evaluating-progress");
      expect(progress).toHaveAttribute("role", "progressbar");
      expect(progress).not.toHaveAttribute("aria-valuenow");
      expect(progress).not.toHaveTextContent(/\d+%/);
      await waitFor(() =>
        expect(fakeWasmClient.transcribeBlob).toHaveBeenCalledTimes(1),
      );
      expect(capturedOpts?.initTimeoutMs).toBe(expectedInitMs);
      expect(screen.getByText(/bé chưa cần đọc lại/i)).toBeVisible();
      expect(capturedOpts?.timeoutMs).toBe(8_000);
      expect(capturedSignal?.aborted).toBe(false);
      expect(evaluatePracticeWordMock).not.toHaveBeenCalled();

      // Pause aborts the WASM AbortSignal and exits EVALUATING cleanly
      await user.click(screen.getByRole("button", { name: /Tạm dừng/ }));
      expect(capturedSignal?.aborted).toBe(true);
      expect(
        await screen.findByRole("button", { name: /Tiếp tục luyện/ }),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("practice-evaluating-progress"),
      ).not.toBeInTheDocument();

      // Late WASM resolution must never trigger backend evaluation
      resolveWasm?.({ text: "một", decodeMs: 50 });
      await Promise.resolve();
      expect(evaluatePracticeWordMock).not.toHaveBeenCalled();

      // Resuming works cleanly (stopCaptureLockRef and evaluationRef were reset)
      await user.click(screen.getByRole("button", { name: /Tiếp tục luyện/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
      );
    },
  );

  function prepareDeviceRecognition(unconfigured = false) {
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleSttFallback: false,
    });
    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: {
        available: false,
        stt_ready: false,
        tts_ready: false,
        error_code: unconfigured
          ? "LOCAL_VOICE_UNCONFIGURED"
          : "LOCAL_VOICE_UNAVAILABLE",
      },
      google: {
        stt_configured: true,
        tts_configured: true,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    });
    vi.spyOn(browserWasmStt, "detectBrowserWasmSttSupport").mockReturnValue({
      supported: true,
      worker: true,
      wasm: true,
      simd: true,
      indexedDb: true,
      subtleCrypto: true,
      isSecureContext: true,
      reason: null,
    });

    const pcm16k = new Float32Array(3200).fill(0.05);
    const wavWithPcm = Object.assign(
      new Blob(["wav-16k"], { type: "audio/wav" }),
      {
        pcm16k,
      },
    );
    vi.spyOn(shortWordAudio, "prepareShortWordAudio").mockResolvedValue(
      wavWithPcm as never,
    );
  }

  it.each([false, true])(
    "does not upload or grade missing speech and stops after one retry (cloud allowed: %s)",
    async (cloud) => {
      prepareDeviceRecognition();
      setVoicePolicyPreferences({
        providerMode: cloud ? "local_with_google_fallback" : "local_only",
        allowGoogleSttFallback: cloud,
      });
      const transcribeSamples = vi
        .fn()
        .mockResolvedValue(
          cloud
            ? { text: "", decodeMs: 0, noSpeech: true }
            : { text: "  ", decodeMs: 8 },
        );
      vi.spyOn(browserWasmStt, "getBrowserWasmSttClient").mockReturnValue({
        isReady: () => true,
        transcribeSamples,
      } as unknown as browserWasmStt.BrowserWasmSttClient);
      const saved = vi.fn(async () => {});
      const user = userEvent.setup();
      render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={saved}
          onSelectWord={vi.fn()}
          word={wordItem}
          words={[wordItem]}
        />,
      );
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      for (const attempt of [1, 2]) {
        await waitFor(() =>
          expect(speechRecorderMock.start).toHaveBeenCalledTimes(attempt),
        );
        await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
        await waitFor(() =>
          expect(transcribeSamples).toHaveBeenCalledTimes(attempt),
        );
        expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
        expect(saved).not.toHaveBeenCalled();
      }
      expect(
        await screen.findByRole("button", { name: /Tiếp tục thử/ }),
      ).toBeInTheDocument();
      expect(screen.getAllByText(/Nghe chưa rõ/)).toHaveLength(1);
      const retry = screen.getByRole("button", { name: /Tiếp tục thử/ });
      const spelling = screen.getByRole("button", { name: /^Nghe đánh vần$/ });
      expect(
        retry.compareDocumentPosition(spelling) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
      expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
        retainStream: false,
      });
    },
  );

  it.each(["gửi vào", "suối", ""])(
    "does not grade an unstable single-word decode when a second pass hears '%s'",
    async (second) => {
      prepareDeviceRecognition(true);
      const transcribeSamples = vi
        .fn()
        .mockResolvedValueOnce({ text: "dưới", decodeMs: 90 })
        .mockResolvedValueOnce({ text: second, decodeMs: 76 });
      vi.spyOn(browserWasmStt, "getBrowserWasmSttClient").mockReturnValue({
        isReady: () => true,
        transcribeSamples,
      } as unknown as browserWasmStt.BrowserWasmSttClient);
      const item = {
        ...wordItem,
        normalized_word: "suối",
        display_text: "suối",
      };
      const saved = vi.fn(async () => {});
      const user = userEvent.setup();
      render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={saved}
          onSelectWord={vi.fn()}
          word={item}
          words={[item]}
        />,
      );
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await user.click(
        await screen.findByRole("button", { name: /Dừng ghi âm/ }),
      );
      await waitFor(() => expect(transcribeSamples).toHaveBeenCalledTimes(2));
      expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
      expect(saved).not.toHaveBeenCalled();
      expect(transcribeSamples.mock.calls[1][0].length).toBe(3200 + 2 * 1920);
      expect(transcribeSamples.mock.calls[1][0].slice(1920, 5120)).toEqual(
        transcribeSamples.mock.calls[0][0],
      );
      expect(screen.getByText(/Nghe chưa rõ/)).toBeVisible();
    },
  );

  it.each([true, false])(
    "keeps a failed device decode private when the host has no STT, then grades only the successful retry (unconfigured: %s)",
    async (unconfigured) => {
      prepareDeviceRecognition(unconfigured);
      const transcribeSamples = vi
        .fn()
        .mockRejectedValueOnce(new Error("WASM STT request timed out"))
        .mockResolvedValueOnce({ text: "một", decodeMs: 15 });
      vi.spyOn(browserWasmStt, "getBrowserWasmSttClient").mockReturnValue({
        isReady: () => true,
        transcribeSamples,
      } as unknown as browserWasmStt.BrowserWasmSttClient);
      evaluatePracticeWordMock.mockResolvedValue(makeAttempt("CORRECT", "một"));
      const saved = vi.fn(async () => {});
      const user = userEvent.setup();
      render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={saved}
          onSelectWord={vi.fn()}
          word={wordItem}
          words={[wordItem]}
        />,
      );
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await user.click(
        await screen.findByRole("button", { name: /Dừng ghi âm/ }),
      );
      await waitFor(() => expect(transcribeSamples).toHaveBeenCalledTimes(1));
      expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
      expect(saved).not.toHaveBeenCalled();
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1);
      expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
        retainStream: false,
      });
      expect(
        await screen.findByText(/Lượt này chưa tính điểm.*Tiếp tục thử/),
      ).toBeVisible();
      expect(screen.queryByText(/Dịch vụ nghe đọc đang tạm dừng/)).toBeNull();
      await user.click(screen.getByRole("button", { name: /Tiếp tục thử/ }));
      await user.click(
        await screen.findByRole("button", { name: /Dừng ghi âm/ }),
      );
      await waitFor(() =>
        expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(1),
      );
      expect(transcribeSamples).toHaveBeenCalledTimes(2);
      expect(evaluatePracticeWordMock.mock.calls[0][1]).toMatchObject({
        browser_transcript: "một",
        audio_quality_status: "BROWSER_WASM_VERIFIED",
        audio: undefined,
      });
      expect(screen.queryByText(/Lượt này chưa tính điểm/)).toBeNull();
    },
  );

  it("omits WAV upload and sends BROWSER_WASM_VERIFIED on WASM match/mismatch under local_only, and skips cold WASM when cloud fallback is enabled", async () => {
    prepareDeviceRecognition();

    let wasmReady = true;
    const transcribeSamples = vi
      .fn()
      .mockResolvedValueOnce({ text: "mốt", decodeMs: 18 })
      .mockResolvedValueOnce({ text: "một", decodeMs: 15 });
    const transcribeBlob = vi.fn();
    vi.spyOn(browserWasmStt, "getBrowserWasmSttClient").mockReturnValue({
      isReady: () => wasmReady,
      transcribeSamples,
      transcribeBlob,
    } as unknown as browserWasmStt.BrowserWasmSttClient);

    evaluatePracticeWordMock
      .mockResolvedValueOnce(makeAttempt("INCORRECT", "mốt"))
      .mockResolvedValueOnce(makeAttempt("CORRECT", "một"));

    const user = userEvent.setup();
    const { unmount } = render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1),
    );

    // Turn 1: WASM mismatch ("mốt") under local_only -> omits audio, uses transcribeSamples & BROWSER_WASM_VERIFIED
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(1),
    );
    expect(transcribeSamples).toHaveBeenCalledTimes(1);
    expect(transcribeBlob).not.toHaveBeenCalled();
    expect(evaluatePracticeWordMock.mock.calls[0][1]).toMatchObject({
      audio: undefined,
      audio_quality_status: "BROWSER_WASM_VERIFIED",
      browser_transcript: "mốt",
      browser_confidence: undefined,
      includeNextRecommended: false,
    });

    // An exact transcript is not a calibrated probability. Keep self-playback local.
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
    );
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(2),
    );
    expect(evaluatePracticeWordMock.mock.calls[1][1]).toMatchObject({
      audio: undefined,
      audio_quality_status: "BROWSER_WASM_VERIFIED",
      browser_transcript: "một",
      browser_confidence: undefined,
      includeNextRecommended: false,
    });
    expect(
      screen.getByRole("button", { name: /Nghe lại giọng bé/ }),
    ).toBeInTheDocument();
    unmount();

    // Scenario 2: Cloud fallback enabled + cold WASM (isReady=false) -> skips cold WASM and uploads audio directly
    wasmReady = false;
    transcribeSamples.mockClear();
    transcribeBlob.mockClear();
    evaluatePracticeWordMock
      .mockReset()
      .mockResolvedValueOnce(makeAttempt("CORRECT", "một"));
    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleSttFallback: true,
    });

    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(3),
    );
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(1),
    );
    expect(transcribeSamples).not.toHaveBeenCalled();
    expect(transcribeBlob).not.toHaveBeenCalled();
    expect(evaluatePracticeWordMock.mock.calls[0][1].audio).toBeInstanceOf(
      Blob,
    );
    expect(evaluatePracticeWordMock.mock.calls[0][1].audio_quality_status).toBe(
      "SPEECH_DETECTED",
    );
    expect(
      evaluatePracticeWordMock.mock.calls[0][1].includeNextRecommended,
    ).toBe(false);
  }, 15_000);

  async function startNativePractice() {
    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: {
        available: false,
        stt_ready: false,
        tts_ready: false,
        error_code: "LOCAL_VOICE_UNAVAILABLE",
      },
      google: {
        stt_configured: false,
        tts_configured: false,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    });
    const messageListeners = new Set<(ev: { data: string }) => void>();
    let activeSttRequestId: string | null = null;
    const emitNative = (payload: Record<string, unknown>) => {
      const data = JSON.stringify(payload);
      for (const listener of [...messageListeners]) {
        listener({ data });
      }
    };
    const nativePort = {
      addEventListener: (type: string, fn: (ev: { data: string }) => void) => {
        if (type === "message") messageListeners.add(fn);
      },
      removeEventListener: (
        type: string,
        fn: (ev: { data: string }) => void,
      ) => {
        if (type === "message") messageListeners.delete(fn);
      },
      postMessage: (raw: string) => {
        const msg = JSON.parse(raw) as { action?: string; requestId?: string };
        if (msg.action === "getCapabilities" && msg.requestId) {
          queueMicrotask(() =>
            emitNative({
              type: "capabilities",
              requestId: msg.requestId,
              ttsAvailable: true,
              viVoicesCount: 1,
              sttAvailable: true,
              onDeviceSttAvailable: true,
              platform: "android-webview",
            }),
          );
        } else if (msg.action === "startStt" && msg.requestId) {
          activeSttRequestId = msg.requestId;
          queueMicrotask(() =>
            emitNative({ type: "stt_ready", requestId: msg.requestId }),
          );
        } else if (
          (msg.action === "stopStt" || msg.action === "cancelStt") &&
          msg.requestId
        ) {
          const rid = activeSttRequestId ?? msg.requestId;
          queueMicrotask(() => emitNative({ type: "stt_end", requestId: rid }));
        }
      },
    };
    vi.stubGlobal("ViReadNativeSpeech", nativePort);

    evaluatePracticeWordMock.mockResolvedValueOnce(
      makeAttempt("INCORRECT", "mốt"),
    );

    const user = userEvent.setup();
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await screen.findByRole("button", { name: /Dừng ghi âm/ });
    await waitFor(() => expect(activeSttRequestId).not.toBeNull());
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
    return { user, emitNative, currentRequest: () => activeSttRequestId };
  }

  it("does not grade Android returning the spoken sample with no independent onset after a replay", async () => {
    const { user, emitNative, currentRequest } = await startNativePractice();
    const original = currentRequest();
    act(() =>
      emitNative({
        type: "stt_final",
        requestId: original,
        transcript: "nghe lại",
      }),
    );
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(speechPlayerMock.play).toHaveBeenCalledWith(
        "một",
        expect.objectContaining({ wordSample: true }),
      ),
    );
    await waitFor(() => expect(currentRequest()).not.toBe(original));
    expect(currentRequest()).not.toBeNull();
    const received = performance.now() + 480;
    vi.spyOn(performance, "now").mockReturnValue(received);
    act(() =>
      emitNative({
        type: "stt_final",
        requestId: currentRequest(),
        transcript: "một",
      }),
    );
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
  });

  it("omits fabricated silent WAV and sends ANDROID_NATIVE_STT on Android native speech", async () => {
    const { user, emitNative, currentRequest } = await startNativePractice();
    const activeSttRequestId = currentRequest();
    act(() => {
      emitNative({
        type: "stt_final",
        requestId: activeSttRequestId,
        transcript: "mốt",
        alternatives: ["mốt"],
        onsetAt: performance.now() + 500,
      });
    });

    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(1),
    );
    expect(evaluatePracticeWordMock.mock.calls[0][1]).toMatchObject({
      audio: undefined,
      audio_quality_status: "ANDROID_NATIVE_STT",
      browser_transcript: "mốt",
      browser_confidence: undefined,
      includeNextRecommended: false,
    });
  }, 15_000);

  it("sends includeNextRecommended=false, skips redundant onProgressSaved on failed attempts, and updates history locally", async () => {
    const onProgressSaved = vi.fn(async () => {});
    const onAttemptCompleted = vi.fn();
    const completedAttempt: DifficultWordPracticeAttemptDTO = {
      ...makeAttempt("CORRECT", "một"),
      attempt_id: "55555555-5555-4555-8555-555555555555",
      attempt_number: 2,
      word_progress: {
        ...makeAttempt("CORRECT", "một").word_progress,
        practice_status: "COMPLETED",
        practice_attempts_count: 2,
        consecutive_correct_count: 2,
      },
    };
    evaluatePracticeWordMock
      .mockResolvedValueOnce(makeAttempt("INCORRECT", "mốt"))
      .mockResolvedValueOnce(completedAttempt);

    const user = userEvent.setup();
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onAttemptCompleted={onAttemptCompleted}
        onClose={vi.fn()}
        onProgressSaved={onProgressSaved}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );

    await waitFor(() =>
      expect(getPracticeHistoryMock).toHaveBeenCalledTimes(1),
    );

    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1),
    );

    // Turn 1: INCORRECT -> updates local state/history without calling onProgressSaved or refetching history
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
    );
    expect(
      evaluatePracticeWordMock.mock.calls[0][1].includeNextRecommended,
    ).toBe(false);
    expect(onAttemptCompleted).toHaveBeenCalledTimes(1);
    expect(onProgressSaved).not.toHaveBeenCalled();
    expect(getPracticeHistoryMock).toHaveBeenCalledTimes(1);
    expect(
      screen.getByText(/Lịch sử luyện từ này \(1 lượt\)/),
    ).toBeInTheDocument();

    // Turn 2: COMPLETED -> triggers onProgressSaved once while still updating history locally
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() => expect(onProgressSaved).toHaveBeenCalledTimes(1));
    expect(
      evaluatePracticeWordMock.mock.calls[1][1].includeNextRecommended,
    ).toBe(false);
    expect(onAttemptCompleted).toHaveBeenCalledTimes(2);
    expect(getPracticeHistoryMock).toHaveBeenCalledTimes(1);
    expect(
      screen.getByText(/Lịch sử luyện từ này \(2 lượt\)/),
    ).toBeInTheDocument();
  }, 15_000);
});
