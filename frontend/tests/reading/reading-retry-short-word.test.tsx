import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReadingScreen } from "@/components/reading/reading-screen";
import { setVoicePolicyPreferences } from "@/lib/reading/session-voice-lock";
import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
import type { ReadingServices } from "@/hooks/use-reading-services";
import { resetBrowserWasmSttForTests } from "@/lib/reading/browser-wasm-stt";
import { encodeFloat32ToWav16kBlob } from "@/lib/reading/local-segment-speech-recognition";
import {
  resetAndroidNativeSpeechBridgeForTests,
  type ViReadNativeSpeechPort,
} from "@/lib/reading/native-speech-bridge";
import {
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
} from "@/lib/reading/voice-engine-status";
import {
  bookFixture,
  childFixture,
  sessionSummaryFixture,
  TEST_SESSION_ID,
} from "@/test/fixtures/report-data-fixture";
import type {
  ReadingPageDTO,
  ReadingSessionPageProgressDTO,
  TutorAction,
} from "@/types/reading";

let previousSpeechRecognition: PropertyDescriptor | undefined;

const {
  servicesHook,
  speechRecorderMock,
  speechPlayerMock,
  speechServiceMock,
  compareTranscriptMock,
} = vi.hoisted(() => ({
  servicesHook: vi.fn<() => ReadingServices>(),
  speechRecorderMock: {
    isRecording: false,
    isSpeaking: false,
    audioLevel: 0,
    prepare: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    cancel: vi.fn(),
    getStream: vi.fn(),
    getIsSpeaking: vi.fn(),
    getSpeechCandidateStart: vi.fn(),
    getQuality: vi.fn(),
  },
  speechPlayerMock: {
    isPlaying: false,
    isPaused: false,
    state: "idle" as const,
    play: vi.fn(),
    playWithWordTimings: vi.fn(),
    matchesRecentPlayback: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    stop: vi.fn(),
  },
  speechServiceMock: {
    synthesize: vi.fn(),
    transcribe: vi.fn(),
  },
  compareTranscriptMock: vi.fn(),
}));

vi.mock("@/hooks/use-reading-services", () => ({
  useReadingServices: servicesHook,
}));
vi.mock("@/hooks/use-speech-recorder", () => ({
  useSpeechRecorder: () => speechRecorderMock,
}));
vi.mock("@/hooks/use-speech-player", () => ({
  useSpeechPlayer: () => speechPlayerMock,
}));
vi.mock("@/lib/api/speech-service", () => ({
  createSpeechService: () => speechServiceMock,
}));
vi.mock("@/lib/api/comparison-service", () => ({
  compareTranscript: compareTranscriptMock,
}));
vi.mock("@/lib/api/voice-studio-service", () => ({
  createVoiceStudioService: () => ({
    listVoices: async () => ({ voices: [], default_voice_id: "test-voice" }),
  }),
}));

const PAGE_ID = "30000000-0000-4000-8000-000000000099";
const REV_ID = "40000000-0000-4000-8000-000000000099";

const flowerPage: ReadingPageDTO = {
  page_id: PAGE_ID,
  page_revision_id: REV_ID,
  page_number: 1,
  confidence: 0.98,
  width: 600,
  height: 800,
  text: "Bé có một bông hoa.",
  words: ["Bé", "có", "một", "bông", "hoa."].map((text, index) => ({
    word_id: `50000000-0000-4000-8000-00000000090${index}`,
    word_index: index,
    text,
    bbox: [0.05 + index * 0.16, 0.2, 0.12, 0.05] as const,
  })),
};

const coWord = flowerPage.words[1];

const pageProgress: ReadingSessionPageProgressDTO = {
  session_id: TEST_SESSION_ID,
  persisted: true,
  start_page_id: PAGE_ID,
  end_page_id: PAGE_ID,
  current_page_id: PAGE_ID,
  start_page_number: 1,
  end_page_number: 1,
  current_page_number: 1,
  current_index: 0,
  total_pages: 1,
  completed_pages: 0,
  pages: [
    {
      page_id: PAGE_ID,
      page_revision_id: REV_ID,
      page_number: 1,
      page_order: 0,
      status: "IN_PROGRESS",
      started_at: null,
      completed_at: null,
    },
  ],
};

const tutorAction: TutorAction = {
  action: "READ_EXAMPLE",
  action_id: "70000000-0000-4000-8000-000000000001",
  page_revision_word_id: coWord.word_id,
  tts_text: "có",
};

describe("ReadingScreen short-word 'có' retry state synchronization", () => {
  let services: ReadingServices;
  const stopMic = { name: "Dừng nhận diện giọng nói" };
  const silentQuality = {
    status: "SILENCE",
    durationMs: 0,
    speechDurationMs: 0,
    silenceDurationMs: 0,
    rms: 0,
    peak: 0,
    noiseFloor: 0.002,
    clipped: false,
    isSpeaking: false,
  };

  function renderReading() {
    return render(
      <ReadingScreen
        initialUiState="ready"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );
  }

  async function acceptRetry() {
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: "Đồng ý, đọc lại" }));
  }

  async function tick(ms: number) {
    await act(() => vi.advanceTimersByTimeAsync(ms));
  }

  async function startTimedRecorder() {
    vi.stubGlobal("SpeechRecognition", undefined);
    vi.stubGlobal("webkitSpeechRecognition", undefined);
    speechRecorderMock.getQuality.mockReturnValue(silentQuality);
    let recorderReady: () => void = () => {};
    speechRecorderMock.start.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          recorderReady = resolve;
        }),
    );
    const view = renderReading();
    await acceptRetry();
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledOnce(),
    );
    vi.useFakeTimers();
    await tick(3_500);
    expect(screen.queryByRole("button", stopMic)).not.toBeInTheDocument();
    await act(async () => recorderReady());
    expect(screen.getByRole("button", stopMic)).toBeInTheDocument();
    return view;
  }

  beforeEach(() => {
    allowFixtureSpeechUpload();
    previousSpeechRecognition = Object.getOwnPropertyDescriptor(
      window,
      "SpeechRecognition",
    );
    services = {
      bookService: {
        list: vi.fn().mockResolvedValue([bookFixture]),
        get: vi.fn().mockResolvedValue(bookFixture),
        listPages: vi.fn().mockResolvedValue([
          {
            page_id: PAGE_ID,
            page_number: 1,
            lifecycle_status: "ACTIVE",
            current_verified_revision_id: REV_ID,
            preview_url: "https://example.com/page-1.png",
          },
        ]),
      },
      childService: {
        list: vi.fn().mockResolvedValue([childFixture]),
        get: vi.fn().mockResolvedValue(childFixture),
        create: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
        uploadAvatar: vi.fn(),
        removeAvatar: vi.fn(),
      },
      comprehensionService: {
        skipQuestion: vi.fn().mockResolvedValue(undefined),
        getQuestion: vi.fn().mockRejectedValue(new Error("none")),
        submitAnswer: vi.fn(),
      },
      devicePermissionService: {
        getSnapshot: vi
          .fn()
          .mockResolvedValue({ camera: "ready", microphone: "ready" }),
        getMicrophonePermissionState: vi.fn().mockResolvedValue("prompt"),
        watchMicrophonePermissionState: vi
          .fn()
          .mockResolvedValue(() => undefined),
        requestAccess: vi.fn().mockResolvedValue({
          status: "granted",
          verified: true,
          message: "Device is available",
          mediaRecorderSupported: true,
        }),
        retry: vi.fn().mockResolvedValue("ready"),
      },
      pageMatchService: {
        retryCurrentPage: vi.fn().mockResolvedValue(flowerPage),
        selectPage: vi.fn().mockResolvedValue(flowerPage),
      },
      readingService: {
        create: vi.fn(),
        get: vi.fn().mockResolvedValue({
          ...sessionSummaryFixture,
          state: "PAGE_READY",
          ended_at: null,
          duration_ms: null,
        }),
        getCurrentPage: vi.fn().mockResolvedValue(flowerPage),
        getPageProgress: vi.fn().mockResolvedValue(pageProgress),
        navigateToPage: vi.fn().mockResolvedValue(pageProgress),
        completeCurrentPage: vi.fn().mockResolvedValue({
          ...pageProgress,
          completed_pages: 1,
        }),
        createRetryEvent: vi.fn().mockResolvedValue(undefined),
        getPracticeState: vi.fn().mockResolvedValue({
          session_id: TEST_SESSION_ID,
          legacy_evidence_present: false,
          pages: [
            {
              page_id: PAGE_ID,
              page_revision_id: REV_ID,
              page_number: 1,
              transcript: "Bé một bông hoa",
              initial_assessment: flowerPage.words.map((word) => ({
                word_id: word.word_id,
                word_index: word.word_index,
                text: word.text,
                status:
                  word.word_id === coWord.word_id ? "OMISSION" : "CORRECT",
              })),
            },
          ],
          words: [],
        }),
        getCompletionSummary: vi.fn().mockResolvedValue({
          duration_minutes: 2,
          pages_explored: 1,
          practiced_words: 1,
        }),
        finish: vi.fn().mockResolvedValue({
          duration_minutes: 2,
          pages_explored: 1,
          practiced_words: 1,
        }),
      },
      readingSocketAdapter: {
        subscribe: vi.fn().mockReturnValue(vi.fn()),
        sendControl: vi.fn().mockResolvedValue("LISTENING"),
        reconnect: vi.fn().mockResolvedValue("recovered"),
        getSafetySnapshot: vi.fn().mockReturnValue({
          connection: "connected",
          scoring_active: false,
          evidence_valid: false,
          child_error_events: [],
        }),
      },
      tutorService: {
        requestReadExample: vi.fn().mockResolvedValue(tutorAction),
        retryReadExample: vi.fn().mockResolvedValue(tutorAction),
      },
    };
    servicesHook.mockReset().mockReturnValue(services);
    speechRecorderMock.start.mockReset().mockResolvedValue(undefined);
    speechRecorderMock.prepare.mockReset().mockResolvedValue(undefined);
    speechRecorderMock.stop
      .mockReset()
      .mockResolvedValue(new Blob(["synthetic-co"], { type: "audio/webm" }));
    speechRecorderMock.cancel.mockReset();
    speechRecorderMock.getStream.mockReset().mockReturnValue(null);
    speechRecorderMock.getIsSpeaking.mockReset().mockReturnValue(false);
    speechRecorderMock.getSpeechCandidateStart
      .mockReset()
      .mockReturnValue(null);
    speechRecorderMock.getQuality.mockReset().mockReturnValue({
      status: "SPEECH_DETECTED",
      durationMs: 1400,
      speechDurationMs: 900,
      silenceDurationMs: 300,
      rms: 0.04,
      peak: 0.1,
      noiseFloor: 0.002,
      clipped: false,
      isSpeaking: false,
    });
    speechPlayerMock.play.mockReset().mockResolvedValue(undefined);
    speechPlayerMock.playWithWordTimings
      .mockReset()
      .mockResolvedValue(undefined);
    speechPlayerMock.stop.mockReset();
    speechPlayerMock.matchesRecentPlayback.mockReset().mockReturnValue(false);
    speechServiceMock.transcribe.mockReset();
    compareTranscriptMock.mockReset().mockResolvedValue({
      session_id: TEST_SESSION_ID,
      page_id: PAGE_ID,
      page_revision_id: REV_ID,
      distance: 1,
      alignment: [
        {
          book_word: "Bé",
          spoken_word: "Bé",
          book_index: 0,
          spoken_index: 0,
          status: "MATCH",
        },
        {
          book_word: "có",
          spoken_word: null,
          book_index: 1,
          spoken_index: null,
          status: "DELETE",
        },
        {
          book_word: "một",
          spoken_word: "một",
          book_index: 2,
          spoken_index: 1,
          status: "MATCH",
        },
        {
          book_word: "bông",
          spoken_word: "bông",
          book_index: 3,
          spoken_index: 2,
          status: "MATCH",
        },
        {
          book_word: "hoa",
          spoken_word: "hoa",
          book_index: 4,
          spoken_index: 3,
          status: "MATCH",
        },
      ],
      summary: {
        missing_words: ["có"],
        extra_words: [],
        substitutions: [],
        repeated_count: 0,
        repeated_words: [],
        hesitations: [],
        hesitation_seconds: null,
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    window.sessionStorage.clear();
    resetAndroidNativeSpeechBridgeForTests();
    resetBrowserWasmSttForTests();
    resetVoiceEngineStatus();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (previousSpeechRecognition) {
      Object.defineProperty(
        window,
        "SpeechRecognition",
        previousSpeechRecognition,
      );
    } else {
      Reflect.deleteProperty(window, "SpeechRecognition");
    }
  });

  it("releases a silent MediaRecorder at 3000 ms and gives the next attempt a fresh timer", async () => {
    const view = await startTimedRecorder();
    speechRecorderMock.cancel.mockClear();
    await tick(2_000);
    expect(screen.getByRole("button", stopMic)).toBeInTheDocument();
    await tick(999);
    expect(speechRecorderMock.cancel).not.toHaveBeenCalled();
    await tick(1);
    expect(screen.queryByRole("button", stopMic)).not.toBeInTheDocument();
    expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
      retainStream: false,
    });
    expect(speechRecorderMock.stop).not.toHaveBeenCalled();
    expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();

    await tick(500);
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
    await tick(2_999);
    expect(screen.getByRole("button", stopMic)).toBeInTheDocument();
    view.unmount();
    expect(speechRecorderMock.cancel).toHaveBeenLastCalledWith();
    await tick(1_000);
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
  });

  it("waits for the child when the mic only picked up faint sound at the deadline", async () => {
    await startTimedRecorder();
    speechRecorderMock.getQuality.mockReturnValue({
      ...silentQuality,
      status: "LOW_VOLUME",
      durationMs: 2980,
      speechDurationMs: 0,
      rms: 0.0008,
      peak: 0.003,
      isSpeaking: false,
    });
    await tick(2999);
    expect(screen.getByRole("button", stopMic)).toBeEnabled();
    await tick(1);
    expect(
      screen.getByText("Tiếng hơi nhỏ. Con thử lại khi sẵn sàng nhé."),
    ).toBeVisible();
    expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
      retainStream: false,
    });
    await tick(12000);
    expect(speechRecorderMock.start).toHaveBeenCalledOnce();
    expect(speechRecorderMock.stop).not.toHaveBeenCalled();
    expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Nghe lại và thử" }),
    ).toBeEnabled();
    await act(async () =>
      screen.getByRole("button", { name: "Bỏ qua từ này" }).click(),
    );
    expect(
      services.readingService.createRetryEvent,
    ).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        status: "UNCERTAIN",
        metadata: expect.objectContaining({
          skip_reason: "TECHNICAL_OR_MANUAL",
          incorrect_retry_count: 0,
        }),
      }),
    );
  });

  it("offers a child-controlled retry after background sound with no speech, then scores only the fresh take", async () => {
    await startTimedRecorder();
    speechRecorderMock.getQuality.mockReturnValue({
      ...silentQuality,
      status: "BACKGROUND_NOISE",
      durationMs: 2_980,
      rms: 0.018,
      noiseFloor: 0.018,
    });
    await tick(2_999);
    expect(screen.getByRole("button", stopMic)).toBeEnabled();
    await tick(1);
    const hint = "Nếu chỗ con ồn, thử lại khi yên hơn nhé.";
    expect(screen.getByText(hint)).toBeVisible();
    expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
      retainStream: false,
    });
    await tick(12_000);
    expect(screen.getByText(hint)).toBeVisible();
    expect(screen.queryByRole("button", stopMic)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Bỏ qua từ này" })).toBeEnabled();
    expect(speechRecorderMock.start).toHaveBeenCalledOnce();
    expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();

    speechRecorderMock.getQuality.mockReturnValue({
      ...silentQuality,
      status: "SPEECH_DETECTED",
      durationMs: 900,
      speechDurationMs: 420,
    });
    speechServiceMock.transcribe.mockResolvedValueOnce({
      text: "có",
      language_code: "vie",
      words: [{ text: "có", start: 0, end: 0.4, logprob: -0.04 }],
    });
    act(() => screen.getByRole("button", { name: "Nghe lại và thử" }).click());
    await tick(500);
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
    await act(async () => screen.getByRole("button", stopMic).click());
    await tick(350);
    expect(
      services.readingService.createRetryEvent,
    ).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        wordId: coWord.word_id,
        status: "CONFIRMED",
        metadata: expect.objectContaining({
          retry_attempt: 1,
          incorrect_retry_count: 0,
          original_status: "OMISSION",
          recognized_text: "có",
        }),
      }),
    );
  });

  it.each([
    ["NO_AUDIO", false, "Chưa thu được tiếng. Nhờ người lớn xem micro nhé."],
    [
      "INVALID_AUDIO",
      false,
      "Chưa thu được tiếng. Nhờ người lớn xem micro nhé.",
    ],
    ["INVALID_AUDIO", true, "Tiếng bị vỡ. Thử để micro xa hơn một chút nhé."],
  ] as const)(
    "keeps %s clipped=%s out of evidence and allows an unscored skip",
    async (status, clipped, hint) => {
      await startTimedRecorder();
      speechRecorderMock.getQuality.mockReturnValue({
        ...silentQuality,
        status,
        durationMs: 750,
        clipped,
      });
      await act(async () => screen.getByRole("button", stopMic).click());
      await tick(8_000);
      expect(screen.getByText(hint)).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Nghe lại và thử" }),
      ).toBeEnabled();
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      const persist = vi.mocked(services.readingService.createRetryEvent);
      expect(persist).not.toHaveBeenCalled();
      await act(async () =>
        screen.getByRole("button", { name: "Bỏ qua từ này" }).click(),
      );
      expect(persist).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          wordId: coWord.word_id,
          status: "UNCERTAIN",
          metadata: expect.objectContaining({
            resolution_status: "UNRESOLVED",
            original_status: "OMISSION",
            skip_reason: "TECHNICAL_OR_MANUAL",
            incorrect_retry_count: 0,
            retry_attempt: 1,
          }),
        }),
      );
      expect(persist.mock.calls[0]?.[0].metadata).not.toHaveProperty(
        "recognized_text",
      );
      expect(screen.queryByText(hint)).not.toBeInTheDocument();
    },
  );

  it.each([
    ["BACKGROUND_NOISE", false],
    ["INVALID_AUDIO", true],
  ] as const)(
    "still transcribes usable speech with %s instead of interrupting",
    async (status, clipped) => {
      await startTimedRecorder();
      speechRecorderMock.getQuality.mockReturnValue({
        ...silentQuality,
        status,
        clipped,
        rms: 0.02,
        speechDurationMs: 200,
        durationMs: 600,
      });
      speechServiceMock.transcribe.mockResolvedValueOnce({
        text: "có",
        language_code: "vi",
        words: [{ text: "có", start: 0, end: 0.2, logprob: -0.04 }],
      });
      await act(async () => screen.getByRole("button", stopMic).click());
      await tick(350);
      expect(speechServiceMock.transcribe).toHaveBeenCalledOnce();
      expect(
        services.readingService.createRetryEvent,
      ).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          status: "CONFIRMED",
          wordId: coWord.word_id,
        }),
      );
      expect(
        screen.queryByText(/Nếu chỗ con ồn|Tiếng bị vỡ/),
      ).not.toBeInTheDocument();
    },
  );

  it("does not turn a too-short sample into transcript evidence or a forced pause", async () => {
    await startTimedRecorder();
    speechRecorderMock.getQuality.mockReturnValue({
      ...silentQuality,
      status: "AUDIO_TOO_SHORT",
      durationMs: 80,
    });
    await act(async () => screen.getByRole("button", stopMic).click());
    await tick(500);
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", stopMic)).toBeEnabled();
    expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
  });

  function installBrowserGuess(
    transcript: string,
    timing: "live" | "stop",
    confidence = 0.99,
  ) {
    let deliver: (event: unknown) => void;
    const send = vi.fn(() => {
      const result = Object.assign([{ transcript, confidence }], {
        isFinal: true,
      });
      deliver({ resultIndex: 0, results: [result] });
    });
    class Recognition {
      onresult: ((result: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        deliver = (event) => this.onresult?.(event);
      }
      abort = vi.fn();
      stop() {
        if (timing === "stop") send();
        this.onend?.();
      }
    }
    vi.stubGlobal("SpeechRecognition", Recognition);
    return send;
  }

  it.each(["có", "nhà", "bỏ qua từ này"])(
    "does not grade a confident browser guess %s when decoded audio is silence",
    async (transcript) => {
      const decoded = vi.fn(async () => ({
        numberOfChannels: 1,
        getChannelData: () => new Float32Array(16000),
      }));
      vi.stubGlobal(
        "OfflineAudioContext",
        class {
          decodeAudioData = decoded;
        },
      );
      const file = Object.assign(new Blob(["recording"]), {
        arrayBuffer: async () => new ArrayBuffer(32),
      });
      speechRecorderMock.stop.mockResolvedValueOnce(file);
      const sent = installBrowserGuess(transcript, "stop");
      renderReading();
      await acceptRetry();
      await userEvent.click(await screen.findByRole("button", stopMic));
      expect(sent).toHaveBeenCalledOnce();
      await waitFor(() => expect(decoded).toHaveBeenCalledOnce());
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      expect(
        screen.getByRole("button", { name: "Nghe lại và thử" }),
      ).toBeEnabled();
    },
  );

  function mockRetryTake(signal: "mixed" | "playback" | "missing" | "clear") {
    const samples = new Float32Array(22_400);
    for (let i = 0; i < 4_000; i++) {
      const phase = (2 * Math.PI * 440 * i) / 16_000;
      samples[i] = 0.08 * Math.sin(phase) + 0.012 * Math.sin(2 * phase);
      if (signal === "mixed")
        samples[i + 12_800] =
          0.0018 * Math.sin(phase / 2) + 0.0006 * Math.sin(phase);
    }
    const decoded = vi.fn(async () => ({
      numberOfChannels: 1,
      getChannelData: () => samples,
    }));
    vi.stubGlobal(
      "OfflineAudioContext",
      class {
        decodeAudioData = decoded;
      },
    );
    speechRecorderMock.stop.mockResolvedValueOnce(
      signal === "missing"
        ? null
        : Object.assign(new Blob(["take"], { type: "audio/webm" }), {
            arrayBuffer: async () => new ArrayBuffer(32),
          }),
    );
    speechPlayerMock.matchesRecentPlayback.mockReturnValue(
      signal === "playback",
    );
    return decoded;
  }

  async function expectOneUnscoredSkip() {
    const submit = services.readingService.createRetryEvent;
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        wordId: coWord.word_id,
        status: "UNCERTAIN",
        metadata: expect.objectContaining({ resolution_status: "UNRESOLVED" }),
      }),
    );
  }

  it.each([
    ["live", 0.55, false],
    ["stop", 0.55, false],
    ["live", 0.99, true],
    ["stop", 0.99, true],
  ] as const)(
    "handles a %s browser-only skip at confidence %s (skip=%s)",
    async (timing, confidence, shouldSkip) => {
      speechRecorderMock.start.mockRejectedValue(new Error("No MediaRecorder"));
      const send = installBrowserGuess("bỏ qua từ này", timing, confidence);
      renderReading();
      await acceptRetry();
      const stop = await screen.findByRole("button", stopMic);
      if (timing === "live") await act(async () => send());
      else await userEvent.click(stop);
      expect(send).toHaveBeenCalledOnce();
      if (shouldSkip) {
        await expectOneUnscoredSkip();
      } else {
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
        expect(
          await screen.findByRole("button", { name: "Bỏ qua từ này" }),
        ).toBeEnabled();
      }
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["live", "mixed"],
    ["stop", "mixed"],
    ["live", "playback"],
    ["stop", "missing"],
    ["live", "clear"],
    ["stop", "clear"],
  ] as const)(
    "checks a %s browser skip command against a %s recording before moving on",
    async (timing, signal) => {
      mockRetryTake(signal);
      const send = installBrowserGuess("bỏ qua từ này", timing);
      renderReading();
      await acceptRetry();
      const stop = await screen.findByRole("button", stopMic);
      if (timing === "live") await act(async () => send());
      else await userEvent.click(stop);
      expect(send).toHaveBeenCalledOnce();
      if (signal === "clear") {
        await expectOneUnscoredSkip();
      } else {
        expect(
          await screen.findByRole("button", { name: "Nghe lại và thử" }),
        ).toBeEnabled();
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      }
      expect(speechRecorderMock.stop).toHaveBeenCalledOnce();
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
    },
  );

  it.each(["có", "ô"])(
    "does not grade separated competing sounds as %s on a retry",
    async (heard) => {
      const decoded = mockRetryTake("mixed");
      speechServiceMock.transcribe.mockResolvedValue({
        text: heard,
        language_code: "vie",
        words: [{ text: heard, start: 0, end: 0.22, logprob: -0.04 }],
      });
      renderReading();
      await acceptRetry();
      await userEvent.click(await screen.findByRole("button", stopMic));
      await waitFor(() => expect(decoded).toHaveBeenCalledOnce());
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      expect(
        await screen.findByRole("button", { name: "Nghe lại và thử" }),
      ).toBeEnabled();
      expect(screen.queryByText("Đọc sai")).not.toBeInTheDocument();
    },
  );

  it("does not transcribe, confirm or fail a retry containing only the just-played sample", async () => {
    speechPlayerMock.matchesRecentPlayback.mockReturnValue(true);
    speechServiceMock.transcribe.mockResolvedValue({
      text: "có",
      language_code: "vie",
      words: [{ text: "có", start: 0, end: 0.22, logprob: -0.04 }],
    });
    renderReading();
    await acceptRetry();
    await userEvent.click(await screen.findByRole("button", stopMic));
    await waitFor(() =>
      expect(speechPlayerMock.matchesRecentPlayback).toHaveBeenCalled(),
    );
    expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    expect(screen.queryByText("Đọc sai")).not.toBeInTheDocument();
  });

  it.each([2_999, 3_000])(
    "allows speech already starting at %i ms to finish VAD confirmation and the word",
    async (onset) => {
      await startTimedRecorder();
      const readyAt = performance.now();
      speechRecorderMock.cancel.mockClear();
      await tick(2_999);
      speechRecorderMock.getSpeechCandidateStart.mockReturnValue(
        readyAt + onset,
      );
      await tick(1);
      expect(speechRecorderMock.cancel).not.toHaveBeenCalled();
      expect(speechRecorderMock.stop).not.toHaveBeenCalled();
      await tick(45);
      speechRecorderMock.getIsSpeaking.mockReturnValue(true);
      speechRecorderMock.getQuality.mockReturnValue({
        ...silentQuality,
        status: "SPEECH_DETECTED",
        speechDurationMs: 80,
        isSpeaking: true,
        peak: 0.1,
        rms: 0.04,
      });
      await tick(1_200);
      expect(speechRecorderMock.stop).not.toHaveBeenCalled();
      expect(screen.getByRole("button", stopMic)).toBeEnabled();
      speechRecorderMock.getIsSpeaking.mockReturnValue(false);
      speechRecorderMock.getSpeechCandidateStart.mockReturnValue(null);
      speechRecorderMock.getQuality.mockReturnValue({
        ...silentQuality,
        status: "SPEECH_DETECTED",
        speechDurationMs: 750,
      });
      await tick(1_050);
      expect(speechRecorderMock.stop).toHaveBeenCalledOnce();
    },
  );

  it.each(["click", "after", "different burst", "stale", "stalled"])(
    "never credits a %s at the end of the onset window",
    async (kind) => {
      await startTimedRecorder();
      const readyAt = performance.now();
      speechRecorderMock.cancel.mockClear();
      await tick(2_999);
      speechRecorderMock.getSpeechCandidateStart.mockReturnValue(
        kind === "stale"
          ? readyAt - 1
          : readyAt + (kind === "after" ? 3_001 : 2_999),
      );
      await tick(1);
      if (kind === "different burst") {
        speechRecorderMock.getSpeechCandidateStart.mockReturnValue(
          readyAt + 3_010,
        );
        speechRecorderMock.getIsSpeaking.mockReturnValue(true);
      } else if (kind === "click") {
        speechRecorderMock.getSpeechCandidateStart.mockReturnValue(null);
      }
      await tick(150);
      expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
        retainStream: false,
      });
      expect(speechRecorderMock.stop).not.toHaveBeenCalled();
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    },
  );

  it.each([1_000, 2_900])(
    "keeps VAD speech starting at %i ms through the deadline and a short pause",
    async (startAt) => {
      await startTimedRecorder();
      await tick(startAt);
      speechRecorderMock.getIsSpeaking.mockReturnValue(true);
      const voicedQuality = {
        ...silentQuality,
        status: "SPEECH_DETECTED",
        speechDurationMs: 450,
        peak: 0.1,
        rms: 0.04,
      };
      speechRecorderMock.getQuality.mockReturnValue(voicedQuality);
      await tick(3_300 - startAt);
      expect(speechRecorderMock.stop).not.toHaveBeenCalled();

      speechRecorderMock.getIsSpeaking.mockReturnValue(false);
      speechRecorderMock.getQuality.mockReturnValue({
        ...voicedQuality,
        rms: 0,
      });
      await tick(450);
      expect(speechRecorderMock.stop).not.toHaveBeenCalled();
      speechRecorderMock.getIsSpeaking.mockReturnValue(true);
      await tick(200);
      speechRecorderMock.getIsSpeaking.mockReturnValue(false);
      speechServiceMock.transcribe.mockResolvedValueOnce({
        text: "có",
        language_code: "vie",
        words: [{ text: "có", start: 0, end: 0.8, logprob: -0.04 }],
      });
      await tick(960);
      expect(speechRecorderMock.stop).toHaveBeenCalledOnce();
      expect(
        services.readingService.createRetryEvent,
      ).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          wordId: coWord.word_id,
          status: "CONFIRMED",
        }),
      );
    },
  );

  it("device-only never opens Web Speech when the local recorder fails", async () => {
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleSttFallback: false,
    });
    const opened = vi.fn();
    vi.stubGlobal(
      "SpeechRecognition",
      class {
        start = opened;
        stop = vi.fn();
        abort = vi.fn();
      },
    );
    speechRecorderMock.start.mockRejectedValue(new Error("No MediaRecorder"));
    renderReading();
    await acceptRetry();
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledOnce(),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(opened).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", stopMic)).not.toBeInTheDocument();
    expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
  });

  it("device-only cancels a scheduled Web Speech retry when access is revoked", async () => {
    const opened = vi.fn(),
      aborted = vi.fn();
    let last: { onend?: (() => void) | null } | undefined;
    vi.stubGlobal(
      "SpeechRecognition",
      class {
        onend: (() => void) | null = null;
        start = () => {
          last = { onend: this.onend };
          opened();
        };
        abort = aborted;
        stop = vi.fn();
      },
    );
    speechRecorderMock.start.mockRejectedValue(new Error("No MediaRecorder"));
    renderReading();
    await acceptRetry();
    await waitFor(() => expect(opened).toHaveBeenCalledOnce());
    vi.useFakeTimers();
    act(() => {
      last?.onend?.();
      setVoicePolicyPreferences({
        providerMode: "local_only",
        allowGoogleSttFallback: false,
      });
      setVoicePolicyPreferences({
        providerMode: "local_with_google_fallback",
        allowGoogleSttFallback: true,
      });
    });
    await tick(800);
    expect(opened).toHaveBeenCalledOnce();
    expect(aborted).toHaveBeenCalled();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
  });

  it("keeps the browser deadline when SpeechRecognition ends and restarts early", async () => {
    class EarlyEndingRecognition {
      static instances: EarlyEndingRecognition[] = [];
      onaudiostart: (() => void) | null = null;
      onend: (() => void) | null = null;
      start = vi.fn();
      stop = vi.fn();
      abort = vi.fn();

      constructor() {
        EarlyEndingRecognition.instances.push(this);
      }
    }
    vi.stubGlobal("SpeechRecognition", EarlyEndingRecognition);
    // The failed recorder's last snapshot must not drive the current browser take.
    speechRecorderMock.getQuality.mockReturnValue({
      ...silentQuality,
      status: "BACKGROUND_NOISE",
      durationMs: 3_000,
    });
    speechRecorderMock.start.mockRejectedValue(
      new Error("MediaRecorder unavailable"),
    );
    renderReading();
    await acceptRetry();
    await waitFor(() =>
      expect(EarlyEndingRecognition.instances).toHaveLength(1),
    );
    const recognition = EarlyEndingRecognition.instances[0];
    vi.useFakeTimers();
    await tick(4_000);
    expect(recognition.abort).not.toHaveBeenCalled();
    act(() => recognition.onaudiostart?.());
    await tick(2_000);
    act(() => {
      recognition.onend?.();
      recognition.onend?.();
    });
    await tick(999);
    expect(recognition.start).toHaveBeenCalledTimes(2);
    expect(recognition.abort).not.toHaveBeenCalled();
    await tick(1);
    expect(recognition.abort).toHaveBeenCalledOnce();
    expect(EarlyEndingRecognition.instances).toHaveLength(1);
    expect(screen.queryByText(/Nếu chỗ con ồn/)).not.toBeInTheDocument();
    await tick(500);
    expect(EarlyEndingRecognition.instances).toHaveLength(2);
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
  });

  it.each([
    ["unattributed return in the playback tail", 540, null, false],
    ["first onset after a delayed timeout callback", 3_080, 3_001, false],
    ["first final after a delayed timeout callback", 3_080, null, false],
    ["on-time native signal arriving after the deadline", 3_080, 3_000, true],
    ["independent native reading after the tail", 2_100, null, true],
  ] as const)(
    "checks the native retry clock and echo evidence for %s",
    async (_case, received, onset, accepted) => {
      const commands: Array<Record<string, unknown>> = [];
      const port: ViReadNativeSpeechPort = {
        onmessage: null,
        postMessage(raw) {
          commands.push(JSON.parse(raw) as Record<string, unknown>);
        },
      };
      vi.stubGlobal("ViReadNativeSpeech", port);
      renderReading();
      await acceptRetry();
      await waitFor(() =>
        expect(commands.some((item) => item.action === "startStt")).toBe(true),
      );
      const { requestId } = commands.find(
        (item) => item.action === "startStt",
      )!;
      const emit = (type: string, fields = {}) =>
        act(() => {
          port.onmessage?.({
            data: JSON.stringify({ type, requestId, ...fields }),
          });
        });
      const readyAt = performance.now();
      const clock = vi.spyOn(performance, "now").mockReturnValue(readyAt);
      emit("stt_ready");
      clock.mockReturnValue(readyAt + received);
      if (onset !== null) emit("stt_onset", { onsetAt: readyAt + onset });
      emit("stt_final", { transcript: "có" });
      emit("stt_end");
      await act(async () => {
        await Promise.resolve();
      });
      expect(speechPlayerMock.play).toHaveBeenCalledWith(
        "có",
        expect.anything(),
      );
      if (accepted) {
        await waitFor(() =>
          expect(
            services.readingService.createRetryEvent,
          ).toHaveBeenCalledOnce(),
        );
      } else {
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      }
    },
  );

  it("starts Android's clock at stt_ready and keeps listening after a late native onset", async () => {
    const commands: Array<Record<string, unknown>> = [];
    const port: ViReadNativeSpeechPort = {
      onmessage: null,
      postMessage(raw) {
        commands.push(JSON.parse(raw) as Record<string, unknown>);
      },
    };
    vi.stubGlobal("ViReadNativeSpeech", port);
    renderReading();
    await acceptRetry();
    await waitFor(() =>
      expect(commands.some((item) => item.action === "startStt")).toBe(true),
    );
    const { requestId } = commands.find((item) => item.action === "startStt")!;
    const emit = (type: string, fields = {}) =>
      act(() => {
        port.onmessage?.({
          data: JSON.stringify({ type, requestId, ...fields }),
        });
      });
    // Playback already ran on performance.now(). Keep that origin when
    // switching to virtual time so a slow render cannot look like TTS echo.
    const beforeTimers = performance.now();
    vi.useFakeTimers();
    const elapsed = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(
      () => beforeTimers + elapsed(),
    );
    await tick(4_000);
    expect(screen.queryByRole("button", stopMic)).not.toBeInTheDocument();
    emit("stt_ready");
    await tick(2_900);
    emit("stt_onset");
    await tick(1_200);
    expect(screen.getByRole("button", stopMic)).toBeInTheDocument();
    expect(
      commands.filter(
        (item) => item.action === "cancelStt" || item.action === "stopStt",
      ),
    ).toHaveLength(0);
    emit("stt_final", { transcript: "có" });
    emit("stt_end");
    await tick(0);
    expect(
      services.readingService.createRetryEvent,
    ).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ wordId: coWord.word_id, status: "CONFIRMED" }),
    );
    expect(speechRecorderMock.prepare).not.toHaveBeenCalled();
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
  });

  it("finishes after multiple retries and opens review once preparation can recover", async () => {
    const secondWord = flowerPage.words[3];
    const practice = vi.mocked(services.readingService.getPracticeState!);
    const originalPractice = await practice(TEST_SESSION_ID);
    practice.mockClear().mockResolvedValue({
      ...originalPractice,
      pages: originalPractice.pages.map((saved) => ({
        ...saved,
        initial_assessment: saved.initial_assessment.map((word) => ({
          ...word,
          status:
            word.word_id === secondWord.word_id
              ? "MISPRONUNCIATION"
              : word.status,
        })),
      })),
    });
    const prepareQuestions = vi
      .fn()
      .mockRejectedValueOnce(new Error("Generation unavailable"))
      .mockResolvedValueOnce({
        total: 0,
        unavailableReason: "INSUFFICIENT_SOURCE",
      })
      .mockResolvedValueOnce({ total: 1 });
    services.comprehensionService.prepareQuestions = prepareQuestions;
    vi.mocked(services.comprehensionService.getQuestion).mockResolvedValue({
      question: {
        id: coWord.word_id,
        type: "CLOZE",
        prompt: "Bé có một bông ____.",
        page_revision_id: REV_ID,
        source_span: {
          start_word_index: 0,
          end_word_index_exclusive: 5,
          sentence_index: null,
        },
        difficulty: 1,
        answered: false,
      },
      progress_label: "Câu 1/1",
      choices: [
        { id: "A", label: "hoa", value: "hoa" },
        { id: "B", label: "bông", value: "bông" },
      ],
      position: 1,
      total: 1,
    });
    const user = userEvent.setup();
    renderReading();
    await acceptRetry();
    for (const word of [coWord, secondWord]) {
      speechServiceMock.transcribe.mockResolvedValueOnce({
        text: word.text,
        language_code: "vie",
        words: [{ text: word.text, start: 0, end: 0.4, logprob: -0.04 }],
      });
      await user.click(await screen.findByRole("button", stopMic));
      await waitFor(() =>
        expect(services.readingService.createRetryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            wordId: word.word_id,
            status: "CONFIRMED",
          }),
        ),
      );
    }
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Bé có thể thử lại",
    );
    expect(
      screen.getByRole("button", { name: "Bỏ qua và xem kết quả" }),
    ).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Thử lại" }));
    expect(
      await screen.findByText(/Chưa đủ nội dung đã đọc/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Bỏ qua và xem kết quả" }),
    ).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Thử lại" }));
    expect(await screen.findByText("Bé có một bông ____.")).toBeInTheDocument();
    expect(services.readingService.finish).toHaveBeenCalledOnce();
    expect(services.readingService.createRetryEvent).toHaveBeenCalledTimes(2);
    expect(prepareQuestions).toHaveBeenCalledTimes(3);
  });

  it("credits a confirmed 'có' after the spoken example as assisted, never as independent", async () => {
    const user = userEvent.setup();

    render(
      <ReadingScreen
        initialUiState="ready"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );

    // 1) Wait for retry prompt after restoring page 'Bé có một bông hoa.' with missed 'có'
    const agreeBtn = await screen.findByRole("button", {
      name: "Đồng ý, đọc lại",
    });

    // Before retry confirmation, 'có' starts RED
    const coBtnRed = screen.getByRole("button", { name: "có" });
    expect(coBtnRed.className).toContain("bg-red-200");

    // 2) Enter active retry for 'có' -> opens short-word mic mode
    await user.click(agreeBtn);
    await waitFor(() => {
      expect(speechRecorderMock.start).toHaveBeenCalledWith(
        expect.objectContaining({ retainStream: false, mode: "short-word" }),
      );
    });

    // Simulate soft Grade-1 child voice on retry (LOW_VOLUME passes short-word gate!)
    speechRecorderMock.getQuality.mockReturnValue({
      status: "LOW_VOLUME",
      durationMs: 700,
      speechDurationMs: 220,
      silenceDurationMs: 420,
      rms: 0.006,
      peak: 0.01,
      noiseFloor: 0.002,
      clipped: false,
      isSpeaking: false,
    });

    // Active retry target 'có' shows yellow active ring
    const coBtnListening = screen.getByRole("button", { name: "có" });
    expect(coBtnListening.className).toContain("ring-yellow-500");

    // 3) Child speaks 'có' once -> stop mic -> CONFIRMED -> turns GREEN
    speechServiceMock.transcribe.mockResolvedValueOnce({
      text: "có",
      language_code: "vie",
      language_probability: 0.99,
      words: [{ text: "có", start: 0, end: 0.22, logprob: -0.04 }],
    });

    await user.click(
      await screen.findByRole("button", { name: "Dừng nhận diện giọng nói" }),
    );

    await waitFor(() => {
      expect(services.readingService.createRetryEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: TEST_SESSION_ID,
          wordId: coWord.word_id,
          status: "CONFIRMED",
          metadata: expect.objectContaining({
            target_word: "có",
            recognized_text: "có",
            resolution_status: "ASSISTED",
            assisted: true,
          }),
        }),
      );
    });

    const coBtnConfirmed = screen.getByRole("button", { name: "có" });
    expect(coBtnConfirmed.className).toContain("bg-sky");
    expect(coBtnConfirmed).toHaveAccessibleDescription("Đọc được sau hỗ trợ");
    expect(screen.queryByText("Bé đã tự sửa đúng")).not.toBeInTheDocument();
    expect(screen.getAllByText("Đọc được sau hỗ trợ").length).toBeGreaterThan(
      0,
    );
  });

  it("prompts once for silence, then releases the mic and waits even when the child listens again", async () => {
    await startTimedRecorder();
    speechPlayerMock.play.mockClear();
    await tick(9000);
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
    expect(speechPlayerMock.play.mock.calls.map((c) => c[0])).toEqual([
      expect.stringMatching(/đang nghe|thong thả/i),
    ]);
    expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
      retainStream: false,
    });
    expect(screen.getByRole("button", { name: "Bật mic" })).toBeEnabled();
    await act(async () =>
      screen.getByRole("button", { name: "Nghe mẫu từ cần đọc lại" }).click(),
    );
    await tick(15000);
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
    expect(speechPlayerMock.play.mock.calls.map((c) => c[0]).at(-1)).toBe("có");
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
  });

  it("spells on the second clear retry, gives context only after the third, and waits without a fourth graded turn", async () => {
    const user = userEvent.setup();
    const lesson = vi
      .fn<(plan: { steps: { kind: string }[] }) => Promise<void>>()
      .mockResolvedValue(undefined);
    Object.assign(speechPlayerMock, { playPhonicsLesson: lesson });
    try {
      renderReading();
      await acceptRetry();
      await screen.findByRole("button", stopMic);
      speechPlayerMock.play.mockClear();
      for (const retry of [1, 2, 3]) {
        speechServiceMock.transcribe.mockResolvedValueOnce({
          text: "ghế",
          language_code: "vi",
          words: [{ text: "ghế", start: 0, end: 0.4, logprob: -0.02 }],
        });
        await user.click(await screen.findByRole("button", stopMic));
        await waitFor(() =>
          expect(
            services.readingService.createRetryEvent,
          ).toHaveBeenCalledTimes(retry),
        );
        if (retry < 3)
          await waitFor(
            () =>
              expect(speechRecorderMock.start).toHaveBeenCalledTimes(retry + 1),
            { timeout: 2000 },
          );
        expect(lesson).toHaveBeenCalledTimes(retry === 1 ? 0 : 1);
        if (retry < 3) expect(speechPlayerMock.play).not.toHaveBeenCalled();
      }
      expect(lesson.mock.calls[0][0].steps.map((s) => s.kind)).not.toContain(
        "context_phrase",
      );
      const next = await screen.findByRole("button", { name: "Đọc tiếp" });
      expect(speechPlayerMock.play.mock.calls.map((c) => c[0])).toEqual([
        "có một bông",
      ]);
      expect(services.readingService.finish).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Bật mic" })).toBeNull();
      await user.click(
        screen.getByRole("button", { name: "Nghe mẫu từ cần đọc lại" }),
      );
      await waitFor(() =>
        expect(speechPlayerMock.play.mock.calls.at(-1)?.[0]).toBe("có"),
      );
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(3);
      await user.click(next);
      await waitFor(() =>
        expect(services.readingService.finish).toHaveBeenCalledTimes(1),
      );
      expect(services.readingService.createRetryEvent).toHaveBeenCalledTimes(3);
    } finally {
      Reflect.deleteProperty(speechPlayerMock, "playPhonicsLesson");
    }
  }, 18000);

  it("does not cut an audible nine-second sample off at six seconds, and starts the window only when finished", async () => {
    let finish!: () => void;
    speechPlayerMock.play.mockImplementation(
      async (text: string, options?: { onPlay?: () => void }) => {
        options?.onPlay?.();
        if (text === "có")
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
      },
    );
    renderReading();
    const agree = await screen.findByRole("button", {
      name: "Đồng ý, đọc lại",
    });
    vi.useFakeTimers();
    await act(async () => agree.click());
    await tick(20);
    expect(finish).toBeTypeOf("function");
    const stops = speechPlayerMock.stop.mock.calls.length;
    await tick(9050);
    expect(speechPlayerMock.stop).toHaveBeenCalledTimes(stops);
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
    await act(async () => finish());
    await tick(350);
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(1);
  });

  it("releases capture on a failed retry sample and never silently starts listening", async () => {
    speechPlayerMock.play.mockRejectedValueOnce(new Error("unavailable"));
    renderReading();
    await acceptRetry();
    expect(
      await screen.findByRole("button", { name: "Nghe lại và thử" }),
    ).toBeEnabled();
    expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
      retainStream: false,
    });
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
  });

  it.each(["có một bông", "cò một bông", "có"])(
    "keeps an explicitly requested guided take of %s without claiming self-correction or a new failure",
    async (secondTake) => {
      const user = userEvent.setup();
      renderReading();
      await acceptRetry();
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledOnce(),
      );
      speechServiceMock.transcribe.mockResolvedValueOnce({
        text: "cò",
        language_code: "vi",
        language_probability: 0.99,
        words: [{ text: "cò", start: 0, end: 0.25, logprob: -0.05 }],
      });
      await user.click(await screen.findByRole("button", stopMic));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
      );
      expect(
        speechPlayerMock.play.mock.calls.map((c) => c[0]).join(" "),
      ).not.toContain("có một bông");
      speechServiceMock.transcribe.mockResolvedValueOnce({
        text: "cò",
        language_code: "vi",
        words: [{ text: "cò", start: 0, end: 0.25, logprob: -0.05 }],
      });
      await user.click(await screen.findByRole("button", stopMic));
      const guided = await screen.findByRole("button", {
        name: "Nghe lại và thử",
      });
      expect(
        speechPlayerMock.play.mock.calls.map((c) => c[0]).join(" "),
      ).not.toContain("có một bông");
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      await user.click(guided);
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(3),
      );
      expect(speechPlayerMock.play).toHaveBeenCalledWith(
        expect.stringContaining("có một bông"),
        expect.objectContaining({ coaching: true }),
      );
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      expect(speechServiceMock.transcribe).toHaveBeenCalledTimes(2);
      speechServiceMock.transcribe.mockResolvedValueOnce({
        text: secondTake,
        language_code: "vi",
        language_probability: 0.99,
        words: secondTake.split(" ").map((text, i) => ({
          text,
          start: i * 0.3,
          end: i * 0.3 + 0.25,
          logprob: -0.05,
        })),
      });
      await user.click(await screen.findByRole("button", stopMic));
      await waitFor(() =>
        expect(
          services.readingService.createRetryEvent,
        ).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            status: "UNCERTAIN",
            wordId: coWord.word_id,
            metadata: expect.objectContaining({
              incorrect_retry_count: 0,
              retry_attempt: 1,
              resolution_status: "UNRESOLVED",
              recognized_text: secondTake,
            }),
          }),
        ),
      );
    },
  );

  it.each([
    ["mộc", "một bông hoa", -0.04],
    ["mộc", "bông hoa", -0.04],
    ["mộc [tiếng ồn]", "mộc bông hoa", -0.04],
    ["mộc", "một bông hoa", -3],
  ] as const)(
    "does not coach a final consonant into a score (%s then %s at %s)",
    async (heard, reply, logprob) => {
      const target = flowerPage.words[2];
      const practice = vi.mocked(services.readingService.getPracticeState!);
      const state = await practice(TEST_SESSION_ID);
      practice.mockClear().mockResolvedValue({
        ...state,
        pages: state.pages.map((page) => ({
          ...page,
          transcript: "Bé có bông hoa",
          initial_assessment: page.initial_assessment.map((word) => ({
            ...word,
            status: word.word_id === target.word_id ? "OMISSION" : "CORRECT",
          })),
        })),
      });
      const user = userEvent.setup();
      renderReading();
      await acceptRetry();
      const take = (text: string, confidence: number) => ({
        text,
        language_code: "vi",
        words: [{ text, start: 0, end: 0.35, logprob: confidence }],
      });
      speechServiceMock.transcribe
        .mockResolvedValueOnce(take(heard, logprob))
        .mockResolvedValueOnce(take(heard, logprob))
        .mockResolvedValueOnce(take(reply, -0.03));
      await user.click(await screen.findByRole("button", stopMic));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
      );
      expect(speechServiceMock.transcribe).toHaveBeenCalledTimes(1);
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      expect(
        speechPlayerMock.play.mock.calls.map((c) => c[0]).join(" "),
      ).not.toContain("một bông hoa");
      await user.click(await screen.findByRole("button", stopMic));
      const guided = await screen.findByRole("button", {
        name: "Nghe lại và thử",
      });
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      expect(
        speechPlayerMock.play.mock.calls.map((c) => c[0]).join(" "),
      ).not.toContain("một bông hoa");
      await user.click(guided);
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(3),
      );
      expect(speechPlayerMock.play).toHaveBeenCalledWith(
        expect.stringContaining("một bông hoa"),
        expect.objectContaining({ coaching: true }),
      );
      await user.click(await screen.findByRole("button", stopMic));
      await waitFor(() =>
        expect(
          services.readingService.createRetryEvent,
        ).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            wordId: target.word_id,
            status: "UNCERTAIN",
            metadata: expect.objectContaining({
              incorrect_retry_count: 0,
              resolution_status: "UNRESOLVED",
              recognized_text: reply,
            }),
          }),
        ),
      );
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(3);
      expect(speechServiceMock.transcribe).toHaveBeenCalledTimes(3);
      for (const call of speechServiceMock.transcribe.mock.calls)
        expect(call[1]?.keyterms).toBeUndefined();
    },
  );

  it("never fills a missing target from its neighbours or asks the same recording a leading question", async () => {
    const user = userEvent.setup();
    renderReading();
    await acceptRetry();
    const read = async (text: string, attempt: number) => {
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(attempt),
      );
      speechServiceMock.transcribe.mockResolvedValueOnce({
        text,
        language_code: "vi",
        language_probability: 0.99,
        words: text.split(" ").map((word, i) => ({
          text: word,
          start: i * 0.3,
          end: i * 0.3 + 0.25,
          logprob: -0.05,
        })),
      });
      await user.click(await screen.findByRole("button", stopMic));
    };
    await read("cò", 1);
    await read("cò", 2);
    await user.click(
      await screen.findByRole("button", { name: "Nghe lại và thử" }),
    );
    await read("một bông", 3);
    await waitFor(() =>
      expect(
        services.readingService.createRetryEvent,
      ).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          status: "UNCERTAIN",
          wordId: coWord.word_id,
          metadata: expect.objectContaining({
            incorrect_retry_count: 0,
            retry_attempt: 1,
            recognized_text: "một bông",
          }),
        }),
      ),
    );
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(3);
    expect(speechServiceMock.transcribe).toHaveBeenCalledTimes(3);
  });

  it("does not give a phrase or another charge after one reliable mismatch followed by a low-confidence turn", async () => {
    const user = userEvent.setup();

    render(
      <ReadingScreen
        initialUiState="ready"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );

    await user.click(
      await screen.findByRole("button", { name: "Đồng ý, đọc lại" }),
    );
    await waitFor(() => {
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByText("Bíp! Bé đọc từ trên màn hình nhé."),
    ).toBeInTheDocument();

    // Attempt 1 fails with an unrelated word -> saves FAILED and enables phrase for attempt 2.
    speechServiceMock.transcribe.mockResolvedValueOnce({
      text: "bò",
      language_code: "vi",
      language_probability: 0.99,
      words: [],
    });
    await user.click(
      await screen.findByRole("button", { name: "Dừng nhận diện giọng nói" }),
    );
    await waitFor(() => {
      expect(services.readingService.createRetryEvent).toHaveBeenCalledTimes(1);
    });
    expect(services.readingService.createRetryEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: "FAILED",
        metadata: expect.objectContaining({
          retry_attempt: 1,
          resolution_status: "RETRYING",
        }),
      }),
    );

    // Wait for attempt 2 phrase prompt + reopened mic.
    await waitFor(() => {
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
    });
    expect(
      speechPlayerMock.play.mock.calls.map((c) => c[0]).join(" "),
    ).not.toContain("có một bông");

    // Attempt 2 receives UNCERTAIN (low logprob) -> must NOT auto-terminate into UNRESOLVED.
    speechServiceMock.transcribe
      .mockResolvedValueOnce({
        text: "bò",
        language_code: "vi",
        words: [{ text: "bò", start: 0, end: 0.2, logprob: -5 }],
      })
      .mockResolvedValueOnce({
        text: "bò",
        language_code: "vi",
        words: [{ text: "bò", start: 0, end: 0.2, logprob: -5 }],
      });
    await user.click(
      await screen.findByRole("button", { name: "Dừng nhận diện giọng nói" }),
    );
    await waitFor(() => {
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(3);
    });
    expect(services.readingService.createRetryEvent).toHaveBeenCalledTimes(1);
    expect(services.readingService.finish).not.toHaveBeenCalled();
  });

  it("never confirms an empty unprompted retry using only a high scoring hint", async () => {
    const user = userEvent.setup();

    render(
      <ReadingScreen
        initialUiState="ready"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );

    await user.click(
      await screen.findByRole("button", { name: "Đồng ý, đọc lại" }),
    );
    await waitFor(() => {
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1);
    });

    speechServiceMock.transcribe
      .mockResolvedValueOnce({
        text: "",
        language_code: "vi",
        words: [{ text: "có", start: 0, end: 0.2, logprob: -5 }],
      })
      .mockResolvedValueOnce({
        text: "có",
        language_code: "vi",
        words: [{ text: "có", start: 0, end: 0.2, logprob: -0.2 }],
      });

    await user.click(
      await screen.findByRole("button", { name: "Dừng nhận diện giọng nói" }),
    );

    await waitFor(() =>
      expect(speechServiceMock.transcribe).toHaveBeenCalled(),
    );
    expect(speechServiceMock.transcribe).toHaveBeenCalledTimes(1);
    expect(
      speechServiceMock.transcribe.mock.calls[0]?.[1]?.keyterms,
    ).toBeUndefined();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
  });

  it("handles replay and skip voice intents during retry mode", async () => {
    const user = userEvent.setup();

    render(
      <ReadingScreen
        initialUiState="ready"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );

    await user.click(
      await screen.findByRole("button", { name: "Đồng ý, đọc lại" }),
    );
    await waitFor(() => {
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1);
    });

    speechPlayerMock.play.mockClear();
    speechServiceMock.transcribe.mockResolvedValueOnce({
      text: "nghe lại mẫu",
      language_code: "vi",
      words: [],
    });
    await user.click(
      await screen.findByRole("button", { name: "Dừng nhận diện giọng nói" }),
    );

    await waitFor(() => {
      expect(speechPlayerMock.play).toHaveBeenCalledExactlyOnceWith("có", {
        wordSample: true,
        onPlay: expect.any(Function),
      });
    });
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();

    await waitFor(() => {
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
    });
    speechServiceMock.transcribe.mockResolvedValueOnce({
      text: "bỏ qua từ này",
      language_code: "vi",
      words: [],
    });
    await user.click(
      await screen.findByRole("button", { name: "Dừng nhận diện giọng nói" }),
    );

    await waitFor(() => {
      expect(services.readingService.createRetryEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          wordId: coWord.word_id,
          status: "UNCERTAIN",
          metadata: expect.objectContaining({
            resolution_status: "UNRESOLVED",
          }),
        }),
      );
    });
  });

  it("resumes retry listening and never sticks on 'Đang kiểm tra' after phonics voice command during stopRetryListeningAndTranscribe", async () => {
    const user = userEvent.setup();

    render(
      <ReadingScreen
        initialUiState="ready"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );

    await user.click(
      await screen.findByRole("button", { name: "Đồng ý, đọc lại" }),
    );
    await waitFor(() => {
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1);
    });

    speechServiceMock.transcribe.mockResolvedValueOnce({
      text: "đánh vần giúp con",
      language_code: "vi",
      words: [],
    });

    await user.click(
      await screen.findByRole("button", { name: "Dừng nhận diện giọng nói" }),
    );

    expect(
      await screen.findByTestId("phonics-lesson-card", {}, { timeout: 5000 }),
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByText("Đang kiểm tra")).not.toBeInTheDocument();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
  });

  it("skips Pass 2 keyterm backend STT when localSttConfirmedDown or Pass 1 ran on WASM", async () => {
    class FakeWasmWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: ErrorEvent) => void) | null = null;
      postMessage(msg: { type: string; id: string }) {
        queueMicrotask(() => {
          if (msg.type === "init") {
            this.onmessage?.({
              data: { type: "ready", id: msg.id },
            } as MessageEvent);
          } else if (msg.type === "transcribe") {
            this.onmessage?.({
              data: {
                type: "result",
                id: msg.id,
                text: "",
                decodeMs: 5,
              },
            } as MessageEvent);
          }
        });
      }
      terminate() {}
    }

    vi.stubGlobal("Worker", FakeWasmWorker);
    if (!globalThis.crypto?.subtle) {
      vi.stubGlobal("crypto", { subtle: { digest: vi.fn() } });
    }
    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: { available: false, stt_ready: false, tts_ready: false },
      google: {
        stt_configured: false,
        tts_configured: false,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    });
    speechRecorderMock.stop.mockResolvedValueOnce(
      encodeFloat32ToWav16kBlob(new Float32Array(3200).fill(0.05)),
    );

    const user = userEvent.setup();
    render(
      <ReadingScreen
        initialUiState="ready"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );

    await user.click(
      await screen.findByRole("button", { name: "Đồng ý, đọc lại" }),
    );
    await waitFor(() => {
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1);
    });

    await user.click(
      await screen.findByRole("button", { name: "Dừng nhận diện giọng nói" }),
    );

    await waitFor(() => {
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
    });
    // Pass 1 ran via Browser WASM and Pass 2 server keyterm STT was skipped completely.
    expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
  });

  it("calls recognition.abort() when browserFinalResult hits the 300ms timeout during stopRetryListeningAndTranscribe", async () => {
    class HangingSpeechRecognition {
      static instances: HangingSpeechRecognition[] = [];
      continuous = false;
      interimResults = false;
      lang = "";
      maxAlternatives = 1;
      onresult: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start = vi.fn();
      // Intentionally never invokes onend so the 300ms timeout fires.
      stop = vi.fn();
      abort = vi.fn();

      constructor() {
        HangingSpeechRecognition.instances.push(this);
      }
    }

    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: HangingSpeechRecognition,
    });

    const user = userEvent.setup();
    render(
      <ReadingScreen
        initialUiState="ready"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );

    await user.click(
      await screen.findByRole("button", { name: "Đồng ý, đọc lại" }),
    );
    await waitFor(() => {
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1);
      expect(HangingSpeechRecognition.instances).toHaveLength(1);
    });

    speechServiceMock.transcribe.mockResolvedValueOnce({
      text: "có",
      language_code: "vi",
      language_probability: 0.99,
      words: [{ text: "có", start: 0, end: 0.2, logprob: -0.05 }],
    });

    await user.click(
      await screen.findByRole("button", { name: "Dừng nhận diện giọng nói" }),
    );

    await waitFor(
      () => {
        expect(services.readingService.createRetryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            wordId: coWord.word_id,
            status: "CONFIRMED",
          }),
        );
      },
      { timeout: 3000 },
    );
    expect(HangingSpeechRecognition.instances[0].stop).toHaveBeenCalledOnce();
    expect(HangingSpeechRecognition.instances[0].abort).toHaveBeenCalledOnce();
  });
});
