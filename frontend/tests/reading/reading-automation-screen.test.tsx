import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockReadyDeviceTranscription } from "@/test/fixtures/on-device-transcription";
import * as voiceEngine from "@/lib/reading/voice-engine-status";
import { setVoicePolicyPreferences } from "@/lib/reading/session-voice-lock";
import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
import { ServiceError } from "@/lib/api/service-error";
import type { ReadingUiState } from "@/types/reading";
import { ReadingScreen } from "@/components/reading/reading-screen";
import type { ReadingServices } from "@/hooks/use-reading-services";
import {
  bookFixture,
  childFixture,
  sessionSummaryFixture,
  TEST_SESSION_ID,
} from "@/test/fixtures/report-data-fixture";
import type {
  ReadingPageDTO,
  ReadingSessionPageProgressDTO,
} from "@/types/reading";
import {
  resetAutomationPreferencesCache,
  setAutomationPreferences,
} from "@/lib/reading/automation-preferences";
import { LocalSegmentSpeechRecognition } from "@/lib/reading/local-segment-speech-recognition";
import * as authRuntime from "@/hooks/use-auth-runtime";
import * as offlineBridge from "@/lib/offline/offline-reading-bridge";
import * as offlineOutbox from "@/lib/offline/offline-session-outbox";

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
    getQuality: vi.fn(),
  },
  speechPlayerMock: {
    isPlaying: false,
    play: vi.fn(),
    playWithWordTimings: vi.fn(),
    stop: vi.fn(),
  },
  speechServiceMock: { synthesize: vi.fn(), transcribe: vi.fn() },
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

const pageFour: ReadingPageDTO = {
  page_id: "30000000-0000-4000-8000-000000000014",
  page_revision_id: "40000000-0000-4000-8000-000000000014",
  page_number: 4,
  confidence: 0.95,
  width: 600,
  height: 800,
  words: ["Bé", "mèo", "nhỏ", "đang"].map((text, index) => ({
    word_id: `50000000-0000-4000-8000-00000000040${index}`,
    word_index: index,
    text,
    bbox: [0.1 + index * 0.15, 0.2, 0.1, 0.05] as const,
  })),
};
const pageFive: ReadingPageDTO = {
  ...pageFour,
  page_id: "30000000-0000-4000-8000-000000000015",
  page_revision_id: "40000000-0000-4000-8000-000000000015",
  page_number: 5,
  words: pageFour.words.map((word, index) => ({
    ...word,
    word_id: `50000000-0000-4000-8000-00000000050${index}`,
  })),
};
const previews = [pageFour, pageFive].map((page) => ({
  page_id: page.page_id,
  page_number: page.page_number,
  lifecycle_status: "ACTIVE" as const,
  current_verified_revision_id: page.page_revision_id,
  preview_url: "https://example.com/test-page.png",
}));
const pageProgressFixture: ReadingSessionPageProgressDTO = {
  session_id: TEST_SESSION_ID,
  persisted: true,
  start_page_id: pageFour.page_id,
  end_page_id: pageFive.page_id,
  current_page_id: pageFour.page_id,
  start_page_number: pageFour.page_number,
  end_page_number: pageFive.page_number,
  current_page_number: pageFour.page_number,
  current_index: 0,
  total_pages: 2,
  completed_pages: 0,
  pages: [pageFour, pageFive].map((page, order) => ({
    page_id: page.page_id,
    page_revision_id: page.page_revision_id,
    page_number: page.page_number,
    page_order: order,
    status: order === 0 ? ("IN_PROGRESS" as const) : ("PENDING" as const),
    started_at: null,
    completed_at: null,
  })),
};

function createServices() {
  return {
    bookService: {
      list: vi.fn().mockResolvedValue([bookFixture]),
      get: vi.fn().mockResolvedValue(bookFixture),
      listPages: vi.fn().mockResolvedValue(previews),
    },
    childService: {
      list: vi.fn().mockResolvedValue([childFixture]),
      get: vi.fn().mockResolvedValue(childFixture),
      create: vi.fn().mockRejectedValue(new Error("Unused test write")),
      update: vi.fn().mockRejectedValue(new Error("Unused test write")),
      delete: vi.fn().mockRejectedValue(new Error("Unused test write")),
      uploadAvatar: vi.fn().mockRejectedValue(new Error("Unused test write")),
      removeAvatar: vi.fn().mockRejectedValue(new Error("Unused test write")),
    },
    comprehensionService: {
      getQuestion: vi.fn().mockRejectedValue(new Error("No question")),
      submitAnswer: vi.fn().mockRejectedValue(new Error("No answer")),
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
      retryCurrentPage: vi.fn().mockResolvedValue(pageFour),
      selectPage: vi.fn().mockResolvedValue(pageFive),
    },
    readingService: {
      create: vi.fn().mockRejectedValue(new Error("Unused test write")),
      get: vi.fn().mockResolvedValue({
        ...sessionSummaryFixture,
        state: "PAGE_READY",
        ended_at: null,
        duration_ms: null,
      }),
      getCurrentPage: vi.fn().mockResolvedValue(pageFour),
      getPageProgress: vi.fn().mockResolvedValue(pageProgressFixture),
      navigateToPage: vi.fn().mockResolvedValue(pageProgressFixture),
      completeCurrentPage: vi.fn().mockResolvedValue({
        ...pageProgressFixture,
        completed_pages: 1,
        pages: [
          {
            ...pageProgressFixture.pages[0],
            status: "COMPLETED",
            completed_at: "2026-10-21T07:00:00Z",
          },
          pageProgressFixture.pages[1],
        ],
      }),
      getCompletionSummary: vi.fn().mockResolvedValue({
        duration_minutes: 8,
        pages_explored: 2,
        practiced_words: 0,
      }),
      finish: vi.fn().mockResolvedValue({}),
      createRetryEvent: vi.fn().mockResolvedValue(undefined),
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
      requestReadExample: vi.fn(),
      retryReadExample: vi.fn(),
    },
  } as unknown as ReadingServices & {
    readingService: {
      completeCurrentPage: ReturnType<typeof vi.fn>;
      finish: ReturnType<typeof vi.fn>;
    };
  };
}

/** Browser SpeechRecognition double. Results accumulate like the real API. */
class AutoRecognition {
  static instances: AutoRecognition[] = [];
  onend: (() => void) | null = null;
  onresult: ((event: unknown) => void) | null = null;
  private results: {
    isFinal: boolean;
    length: number;
    0: { transcript: string; confidence: number };
    words?: { text: string; start: number; end: number }[];
    wordTimingOriginAt?: number;
  }[] = [];
  constructor() {
    AutoRecognition.instances.push(this);
  }
  start() {}
  abort() {}
  stop() {
    this.onend?.();
  }
  say(
    transcript: string,
    confidence = 0.95,
    timing?: {
      words: { text: string; start: number; end: number }[];
      wordTimingOriginAt?: number;
    },
  ) {
    this.results.push({
      isFinal: true,
      length: 1,
      0: { transcript, confidence },
      ...timing,
    });
    this.onresult?.({
      resultIndex: this.results.length - 1,
      results: [...this.results],
    });
  }
}
const lastRecognition = () =>
  AutoRecognition.instances[AutoRecognition.instances.length - 1];

let services: ReturnType<typeof createServices>;
beforeEach(() => {
  window.localStorage.clear();
  resetAutomationPreferencesCache();
  previousSpeechRecognition = Object.getOwnPropertyDescriptor(
    window,
    "SpeechRecognition",
  );
  AutoRecognition.instances.length = 0;
  Object.defineProperty(window, "SpeechRecognition", {
    configurable: true,
    value: AutoRecognition,
  });
  services = createServices();
  servicesHook.mockReset().mockReturnValue(services);
  speechRecorderMock.start.mockReset().mockResolvedValue(undefined);
  speechRecorderMock.prepare.mockReset().mockResolvedValue(undefined);
  speechRecorderMock.stop
    .mockReset()
    .mockResolvedValue(new Blob(["x".repeat(256)], { type: "audio/webm" }));
  speechRecorderMock.cancel.mockReset();
  speechRecorderMock.getStream.mockReset().mockReturnValue(null);
  speechRecorderMock.getIsSpeaking.mockReset().mockReturnValue(false);
  speechRecorderMock.getQuality.mockReset().mockReturnValue(undefined);
  speechPlayerMock.isPlaying = false;
  speechPlayerMock.play.mockReset().mockResolvedValue(undefined);
  speechPlayerMock.playWithWordTimings.mockReset().mockResolvedValue(undefined);
  speechPlayerMock.stop.mockReset();
  speechServiceMock.transcribe.mockReset().mockRejectedValue(
    new ServiceError({
      code: "STT_QUOTA_EXCEEDED",
      status: 503,
      message: "quota",
      request_id: "quota-test",
      retryable: false,
    }),
  );
  compareTranscriptMock.mockReset().mockResolvedValue({
    session_id: TEST_SESSION_ID,
    page_id: pageFour.page_id,
    page_revision_id: pageFour.page_revision_id,
    distance: 0,
    alignment: [],
    summary: {
      missing_words: [],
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
  vi.restoreAllMocks();
  voiceEngine.resetVoiceEngineStatus();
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

function renderReading(state: ReadingUiState) {
  return render(
    <ReadingScreen
      initialUiState={state}
      reconnectMode="recover"
      sessionId={TEST_SESSION_ID}
    />,
  );
}
const MIC_BUTTON = { name: "Bé đọc với nhận diện giọng nói" } as const;

/** Mount in "reading", start the mic, then switch to fake timers. */
async function startWithFakeClock() {
  await act(async () => {
    renderReading("reading");
  });
  const start = await screen.findByRole("button", MIC_BUTTON);
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  await act(async () => fireEvent.click(start));
  return lastRecognition();
}
const word = (name: string) => screen.getByRole("button", { name });
const SUCCESS = "bg-success-surface";

describe("automatic reading flow on the reading screen", () => {
  it.each([
    { pauseMs: 1_800, withClock: true },
    { pauseMs: 2_500, withClock: true },
    { pauseMs: 2_500, withClock: false },
  ])(
    "keeps a correct word green after a $pauseMs ms pause (shared clock: $withClock)",
    async ({ pauseMs, withClock }) => {
      const recognition = await startWithFakeClock();
      await act(async () => {
        recognition.say("Bé mèo", 0.95, {
          words: [
            { text: "Bé", start: 0, end: 0.2 },
            { text: "mèo", start: 0.2, end: 0.5 },
          ],
          wordTimingOriginAt: withClock ? 1_000 : undefined,
        });
        recognition.say("nhỏ", 0.95, {
          words: [{ text: "nhỏ", start: 0, end: 0.25 }],
          wordTimingOriginAt: withClock ? 1_500 + pauseMs : undefined,
        });
      });
      expect(word("nhỏ")).toHaveAttribute("data-reading-state", "correct");
      expect(word("nhỏ")).toHaveClass(SUCCESS);
      expect(
        screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
      ).toBeInTheDocument();
    },
  );

  it("respects an early start and stop instead of reopening the microphone at zero", async () => {
    renderReading("ready");
    const start = await screen.findByRole("button", { name: "Bắt đầu đọc" });
    vi.useFakeTimers();
    await act(async () => fireEvent.click(start));
    await act(async () => vi.advanceTimersByTimeAsync(450));
    await act(async () =>
      fireEvent.click(screen.getByRole("button", MIC_BUTTON)),
    );
    expect(speechRecorderMock.start).toHaveBeenCalledOnce();
    const stop = screen.getByRole("button", {
      name: "Dừng nhận diện giọng nói",
    });
    await act(async () => fireEvent.click(stop));
    for (let i = 0; i < 4; i++)
      await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(speechRecorderMock.start).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", MIC_BUTTON)).toBeEnabled();
    expect(
      screen.queryByText("Bé sẵn sàng đọc to nhé"),
    ).not.toBeInTheDocument();
  });

  it.each(["live", "ended", "denied"] as const)(
    "only arms standby with the original live microphone during countdown (%s)",
    async (state) => {
      class CountdownRecognition extends LocalSegmentSpeechRecognition {}
      const arm = vi
        .spyOn(CountdownRecognition.prototype, "armStandby")
        .mockResolvedValue(true);
      Object.defineProperty(window, "SpeechRecognition", {
        configurable: true,
        value: CountdownRecognition,
      });
      const track = { readyState: state };
      if (state === "denied") {
        speechRecorderMock.prepare.mockRejectedValueOnce(
          new DOMException("Permission denied", "NotAllowedError"),
        );
      } else {
        speechRecorderMock.getStream.mockReturnValue({
          getAudioTracks: () => [track],
        });
      }
      renderReading("ready");
      const start = await screen.findByRole("button", { name: "Bắt đầu đọc" });
      vi.useFakeTimers();
      await act(async () => fireEvent.click(start));
      await act(async () => vi.advanceTimersByTimeAsync(450));
      if (state === "live") expect(arm).toHaveBeenCalledWith(track);
      else expect(arm).not.toHaveBeenCalled();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
    },
  );

  it("opening voice settings during the countdown cancels the scheduled microphone", async () => {
    renderReading("ready");
    const start = await screen.findByRole("button", { name: "Bắt đầu đọc" });
    vi.useFakeTimers();
    await act(async () => fireEvent.click(start));
    await act(async () => vi.advanceTimersByTimeAsync(450));
    const voice = screen.getByRole("button", { name: "Giọng đọc" });
    expect(voice).toBeEnabled();
    expect(speechRecorderMock.prepare).toHaveBeenCalledOnce();
    speechRecorderMock.cancel.mockClear();
    await act(async () => fireEvent.click(voice));
    expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
      retainStream: false,
    });
    for (let i = 0; i < 4; i++)
      await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
    expect(
      screen.queryByText("Bé sẵn sàng đọc to nhé"),
    ).not.toBeInTheDocument();
  });

  it("starts capture at countdown zero and stays pending until the microphone opens", async () => {
    let openMic!: () => void;
    speechRecorderMock.start.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          openMic = resolve;
        }),
    );
    renderReading("ready");
    const start = await screen.findByRole("button", { name: "Bắt đầu đọc" });
    vi.useFakeTimers();
    await act(async () => fireEvent.click(start));
    expect(speechRecorderMock.prepare).toHaveBeenCalledWith("child-passage");
    for (let remaining = 3; remaining > 0; remaining -= 1) {
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
    }
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(speechRecorderMock.start).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(900));
    expect(screen.getByText("Đang chuẩn bị microphone...")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Giọng đọc" })).toBeDisabled();
    expect(screen.queryByText("Bắt đầu đọc")).not.toBeInTheDocument();
    expect(screen.queryByText(/Tự sửa rất nhanh/)).not.toBeInTheDocument();
    await act(async () => openMic());
    expect(
      screen.queryByText("Đang chuẩn bị microphone..."),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
    ).toBeInTheDocument();
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
  });

  it.each(["này Bé mèo", "Bé này mèo"])(
    "ignores an unrelated word in %s without showing or playing praise",
    async (transcript) => {
      const recognition = await startWithFakeClock();
      await act(async () => recognition.say(transcript));
      expect(word("Bé")).toHaveAttribute("data-reading-state", "correct");
      expect(word("mèo")).toHaveAttribute("data-reading-state", "correct");
      expect(screen.queryByText(/Tự sửa rất nhanh/)).not.toBeInTheDocument();
      expect(speechPlayerMock.play).not.toHaveBeenCalled();
    },
  );

  it("marks real self-correction and clears its notice on a new capture", async () => {
    const recognition = await startWithFakeClock();
    await act(async () => recognition.say("Bé méo mèo"));
    expect(word("mèo")).toHaveAttribute("data-reading-state", "self-corrected");
    expect(screen.getByText(/Tự sửa rất nhanh/)).toBeInTheDocument();
    expect(speechPlayerMock.play).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
      );
    });
    await act(async () =>
      fireEvent.click(screen.getByRole("button", MIC_BUTTON)),
    );
    await act(async () => recognition.say("nhõ nhỏ"));
    expect(screen.queryByText(/Tự sửa rất nhanh/)).not.toBeInTheDocument();
    expect(word("mèo")).toHaveAttribute("data-reading-state", "self-corrected");
    expect(word("nhỏ")).not.toHaveAttribute(
      "data-reading-state",
      "self-corrected",
    );
  });

  it("needs no click after Start: the mic opens by itself, a fluent page saves once, the next page keeps listening (G5)", async () => {
    const user = userEvent.setup();
    renderReading("ready");
    await user.click(
      await screen.findByRole("button", { name: "Bắt đầu đọc" }),
    );
    // No further interaction from here on.
    await waitFor(() => expect(AutoRecognition.instances).toHaveLength(1), {
      timeout: 8000,
    });
    expect(speechRecorderMock.start).toHaveBeenCalledOnce();
    act(() => lastRecognition().say("Bé mèo nhỏ đang"));
    await screen.findByLabelText("Trang sách 5");
    await waitFor(() =>
      expect(services.readingService.completeCurrentPage).toHaveBeenCalledTimes(
        1,
      ),
    );
    await waitFor(
      () => expect(AutoRecognition.instances.length).toBeGreaterThan(1),
      {
        timeout: 5000,
      },
    );
    expect(services.readingService.completeCurrentPage).toHaveBeenCalledTimes(
      1,
    );
    expect(speechPlayerMock.play).not.toHaveBeenCalled(); // no needless help
  }, 30_000);

  function prepareAutomaticTurn(nextPage: ReadingPageDTO) {
    const advanced: ReadingSessionPageProgressDTO = {
      ...pageProgressFixture,
      current_page_id: nextPage.page_id,
      current_page_number: nextPage.page_number,
      current_index: 1,
      completed_pages: 1,
      pages: [
        { ...pageProgressFixture.pages[0], status: "COMPLETED" },
        { ...pageProgressFixture.pages[1], status: "IN_PROGRESS" },
      ],
    };
    services.pageMatchService.selectPageWithProgress = vi
      .fn()
      .mockResolvedValue({
        page: nextPage,
        progress: advanced,
      });
    services.readingService.completeCurrentPage
      .mockResolvedValueOnce({
        ...pageProgressFixture,
        completed_pages: 1,
        pages: [advanced.pages[0], pageProgressFixture.pages[1]],
      })
      .mockResolvedValue({
        ...advanced,
        completed_pages: 2,
        pages: [
          advanced.pages[0],
          { ...advanced.pages[1], status: "COMPLETED" },
        ],
      });
  }

  it("counts two clear attempts on the new page after self-correction on the previous page", async () => {
    prepareAutomaticTurn(pageFive);
    const first = await startWithFakeClock();
    act(() => first.say("Bé mèo bàn"));
    act(() => first.say("nhỏ đang"));
    for (const ms of [1_000, 2_000, 2_000])
      await act(async () => vi.advanceTimersByTimeAsync(ms));
    expect(screen.getByLabelText("Trang sách 5")).toBeInTheDocument();
    expect(lastRecognition()).not.toBe(first);
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
    act(() => lastRecognition().say("Bé mèo bàn"));
    await act(async () => vi.advanceTimersByTimeAsync(1_700));
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
    act(() => lastRecognition().say("ghế"));
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    const spoken = speechPlayerMock.play.mock.calls.map(([text]) => text);
    expect(spoken).toContainEqual(expect.stringContaining("nhỏ"));
    expect(spoken).not.toContain("Bé mèo nhỏ");
    expect(word("nhỏ")).not.toHaveClass(SUCCESS);
  });

  function useScoredRecording(texts: string[]) {
    speechRecorderMock.getStream.mockReturnValue({
      getAudioTracks: () => [{ readyState: "live" }],
    });
    speechServiceMock.transcribe.mockResolvedValue({
      text: texts.join(" "),
      language_code: "vi",
      words: texts.map((text, i) => ({
        text,
        start: i * 0.4,
        end: i * 0.4 + 0.3,
        logprob: -0.02,
      })),
    });
  }

  it("keeps scored recorder evidence after an automatic page turn", async () => {
    allowFixtureSpeechUpload();
    const texts = ["Thỏ", "trắng", "đi", "học"];
    const nextPage = {
      ...pageFive,
      words: pageFive.words.map((word, i) => ({ ...word, text: texts[i] })),
    };
    prepareAutomaticTurn(nextPage);
    vi.mocked(
      services.readingService.getCompletionSummary,
    ).mockRejectedValueOnce(new Error("Summary unavailable"));
    useScoredRecording(texts);

    const first = await startWithFakeClock();
    act(() => first.say("Bé mèo nhỏ đang"));
    for (const ms of [1_000, 2_000, 2_000])
      await act(async () => vi.advanceTimersByTimeAsync(ms));
    expect(word("Thỏ")).toBeInTheDocument();
    expect(lastRecognition()).not.toBe(first);
    // A late result from the first microphone cannot score the new page.
    act(() => first.say("Thỏ trắng đi học"));
    expect(word("Thỏ")).not.toHaveClass(SUCCESS);
    // On the next page only the recorder returns speech, as the tutor
    // drains pending audio before prompting. No live result arrives.
    for (let i = 0; i < 10 && compareTranscriptMock.mock.calls.length < 2; i++)
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(speechServiceMock.transcribe).toHaveBeenCalledOnce();
    expect(compareTranscriptMock).toHaveBeenCalledTimes(2);
    for (const [index, expected] of [pageFour, nextPage].entries()) {
      expect(
        compareTranscriptMock.mock.calls[index][3].initial_assessment,
      ).toEqual(
        expected.words.map(({ word_id }) =>
          expect.objectContaining({ word_id, status: "CORRECT" }),
        ),
      );
    }
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    vi.useRealTimers();
    expect(
      (await screen.findByText("Đã hoàn thành", {}, { timeout: 5000 }))
        .parentElement,
    ).toHaveTextContent("2 trang");
  });

  it.each(["echo", "unreadable", "reference-error", "decoder-error"] as const)(
    "keeps device-only speech unscored after a %s and never resubmits the take",
    async (cause) => {
      setVoicePolicyPreferences({
        providerMode: "local_only",
        allowGoogleSttFallback: false,
      });
      // A retry would appear to match the whole page. It is not new evidence.
      const decode = mockReadyDeviceTranscription(
        pageFour.words.map(({ text }) => text).join(" "),
      );
      const compare = vi.fn(async () =>
        cause === "unreadable" ? null : cause === "echo",
      );
      if (cause === "reference-error") {
        compare.mockRejectedValueOnce(new Error("reference unavailable"));
      }
      if (cause === "decoder-error") {
        decode.mockRejectedValueOnce(new Error("decoder unavailable"));
      }
      Object.assign(speechPlayerMock, { matchesRecentRecording: compare });
      try {
        await startWithFakeClock();
        await act(async () => {
          fireEvent.click(
            screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
          );
          await vi.advanceTimersByTimeAsync(2_000);
        });
        expect(compare).toHaveBeenCalledOnce();
        expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
        expect(decode).toHaveBeenCalledTimes(cause === "decoder-error" ? 1 : 0);
        expect(
          services.readingService.completeCurrentPage,
        ).not.toHaveBeenCalled();
        expect(word("Bé")).not.toHaveClass(SUCCESS);
        expect(screen.getByRole("button", MIC_BUTTON)).toBeEnabled();
      } finally {
        Reflect.deleteProperty(speechPlayerMock, "matchesRecentRecording");
      }
    },
  );

  it("keeps a captured take on the device when permission changes during the echo check", async () => {
    const decode = mockReadyDeviceTranscription("");
    const compare = vi.fn(async () => {
      setVoicePolicyPreferences({
        providerMode: "local_with_google_fallback",
        allowGoogleSttFallback: true,
      });
      return false;
    });
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleSttFallback: false,
    });
    Object.assign(speechPlayerMock, { matchesRecentRecording: compare });
    try {
      await startWithFakeClock();
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
        );
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(compare).toHaveBeenCalledOnce();
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      expect(decode).toHaveBeenCalledOnce();
      expect(word("Bé")).not.toHaveClass(SUCCESS);
    } finally {
      Reflect.deleteProperty(speechPlayerMock, "matchesRecentRecording");
      setVoicePolicyPreferences({
        providerMode: "local_only",
        allowGoogleSttFallback: false,
      });
    }
  });

  function markSpeechServerUnavailable() {
    vi.spyOn(voiceEngine, "getVoiceEngineHealthForRouting").mockReturnValue({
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
  }

  it.each([
    { online: true, allowServer: false },
    { online: false, allowServer: false },
    { online: true, allowServer: true },
    { online: false, allowServer: true },
  ])(
    "uses a ready decoder for a recorder-only turn during an outage (online=$online, consent=$allowServer)",
    async ({ online, allowServer }) => {
      if (allowServer) allowFixtureSpeechUpload();
      const decode = mockReadyDeviceTranscription("Bé");
      await startWithFakeClock();
      vi.spyOn(navigator, "onLine", "get").mockReturnValue(online);
      markSpeechServerUnavailable();
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
        );
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      expect(decode).toHaveBeenCalledOnce();
      expect(word("Bé")).toHaveClass(SUCCESS);
      expect(word("mèo")).not.toHaveClass(SUCCESS);
      expect(
        services.readingService.completeCurrentPage,
      ).not.toHaveBeenCalled();
    },
  );

  it.each(["echo", "echo-on-stop", "echo-restart", "recorder-only"] as const)(
    "does not replay a discarded server segment after the reference expires (%s)",
    async (mode) => {
      allowFixtureSpeechUpload();
      vi.spyOn(voiceEngine, "getVoiceEngineHealthForRouting").mockReturnValue({
        default_mode: "local_only",
        default_voice_id: "local_north_truc_ly",
        local: { available: true, stt_ready: true, tts_ready: true },
        google: {
          stt_configured: false,
          tts_configured: false,
          stt_cooldown: false,
          tts_cooldown: false,
        },
      });
      const compare = vi.fn(() => true);
      const decode = mockReadyDeviceTranscription("Bé");
      const fallback = vi.fn().mockResolvedValue({ text: "Bé", words: null });
      speechServiceMock.transcribe.mockImplementation(fallback);
      const captures: LocalSegmentSpeechRecognition[] = [];
      let cycles = 0;
      class ServerRecognition extends LocalSegmentSpeechRecognition {
        constructor() {
          super(speechServiceMock as never, () => ({
            matchesRecentPlayback: compare,
          }));
          captures.push(this);
          const mic = this as unknown as {
            openAudioGraph: () => Promise<boolean>;
            consumeSamples16k: (pcm: Float32Array) => void;
          };
          mic.openAudioGraph = async () => {
            cycles++;
            if (mode !== "recorder-only" && cycles === 1) {
              for (let i = 0; i < 12; i++)
                mic.consumeSamples16k(new Float32Array(640).fill(0.095));
              if (mode !== "echo-on-stop")
                for (let i = 0; i < 20; i++)
                  mic.consumeSamples16k(new Float32Array(640));
            }
            return true;
          };
        }
      }
      Object.defineProperty(window, "SpeechRecognition", {
        configurable: true,
        value: ServerRecognition,
      });
      await startWithFakeClock();
      if (mode === "echo" || mode === "echo-restart") {
        expect(compare).toHaveBeenCalled();
        compare.mockReturnValue(false);
        if (mode === "echo-restart") {
          await act(async () => {
            captures[0].abort();
            await vi.advanceTimersByTimeAsync(140);
          });
          expect(cycles).toBe(2);
        }
      }
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
        );
        await vi.advanceTimersByTimeAsync(2000);
      });
      if (mode !== "recorder-only") expect(compare).toHaveBeenCalled();
      expect(fallback).toHaveBeenCalledTimes(mode === "recorder-only" ? 1 : 0);
      expect(decode).not.toHaveBeenCalled();
      if (mode === "recorder-only") expect(word("Bé")).toHaveClass(SUCCESS);
      else expect(word("Bé")).not.toHaveClass(SUCCESS);
      expect(
        services.readingService.completeCurrentPage,
      ).not.toHaveBeenCalled();
    },
  );

  async function refreshPageFour(
    view: ReturnType<typeof renderReading>,
    sameRevision = false,
    behindDialog = false,
  ) {
    const updated = sameRevision
      ? { ...pageFour, words: [...pageFour.words] }
      : {
          ...pageFour,
          page_revision_id: "40000000-0000-4000-8000-000000000045",
          words: pageFour.words.map((w, i) => ({
            ...w,
            text: ["Bé", "chim", "hót", "vang"][i],
          })),
        };
    vi.mocked(services.readingService.getCurrentPage).mockResolvedValue(
      updated,
    );
    vi.mocked(services.readingService.getPageProgress).mockResolvedValue({
      ...pageProgressFixture,
      pages: pageProgressFixture.pages.map((p, i) =>
        i === 0 ? { ...p, page_revision_id: updated.page_revision_id } : p,
      ),
    });
    await act(async () => {
      view.rerender(
        <ReadingScreen
          initialUiState="reading"
          reconnectMode="recover"
          sessionId={TEST_SESSION_ID}
          initialPageId={pageFour.page_id}
        />,
      );
      await vi.advanceTimersByTimeAsync(100);
    });
    if (!behindDialog)
      expect(word(sameRevision ? "mèo" : "chim")).toBeInTheDocument();
  }

  it.each(["preparing", "countdown", "control", "permission-retry"] as const)(
    "does not start the next revision from a stale %s gesture",
    async (phase) => {
      let resolve!: () => void;
      const pending = new Promise<void>((done) => {
        resolve = done;
      });
      const retry = phase === "permission-retry";
      if (phase === "control") {
        vi.mocked(
          services.readingSocketAdapter.sendControl,
        ).mockImplementationOnce(async () => {
          await pending;
          return "LISTENING" as const;
        });
      }
      if (phase === "preparing") {
        speechRecorderMock.prepare.mockImplementationOnce(() => pending);
      }
      if (retry) {
        vi.mocked(
          services.devicePermissionService.retry,
        ).mockImplementationOnce(async () => {
          await pending;
          return "ready" as const;
        });
      }
      const view = renderReading(retry ? "microphone-denied" : "ready");
      const button = await screen.findByRole("button", {
        name: retry ? "Thử lại" : "Bắt đầu đọc",
      });
      vi.useFakeTimers();
      await act(async () => {
        fireEvent.click(button);
        await vi.advanceTimersByTimeAsync(150);
      });
      if (retry)
        expect(services.devicePermissionService.retry).toHaveBeenCalledWith(
          "microphone",
        );
      else
        expect(services.readingSocketAdapter.sendControl).toHaveBeenCalledWith(
          TEST_SESSION_ID,
          "start",
        );
      const prepared = phase === "countdown" || phase === "preparing";
      expect(speechRecorderMock.prepare).toHaveBeenCalledTimes(
        prepared ? 1 : 0,
      );
      speechRecorderMock.cancel.mockClear();
      await refreshPageFour(view, false, !prepared);
      expect(services.readingService.getCurrentPage).toHaveBeenCalledTimes(2);
      await act(async () => resolve());
      for (let step = 0; step < 4; step++) {
        await act(async () => vi.advanceTimersByTimeAsync(1_010));
      }
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      expect(speechRecorderMock.prepare).toHaveBeenCalledTimes(
        prepared ? 1 : 0,
      );
      if (prepared) {
        expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
          retainStream: false,
        });
        expect(screen.getByRole("button", MIC_BUTTON)).toBeEnabled();
        expect(
          screen.queryByText("Bé sẵn sàng đọc to nhé"),
        ).not.toBeInTheDocument();
      }
      expect(AutoRecognition.instances).toHaveLength(0);
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      expect(
        services.readingService.completeCurrentPage,
      ).not.toHaveBeenCalled();
    },
  );

  it.each([
    "recorder-stop",
    "echo-check",
    "local-decode",
    "server-response",
    "server-error",
  ] as const)(
    "isolates a new revision of the same page during a pending %s",
    async (phase) => {
      if (phase !== "local-decode") allowFixtureSpeechUpload();
      const transcript = { text: "Bé", words: null };
      const decode = mockReadyDeviceTranscription("Bé");
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      if (phase === "recorder-stop")
        speechRecorderMock.stop.mockImplementation(async () => {
          await pending;
          return new Blob(["synthetic"], { type: "audio/webm" });
        });
      const compare = vi.fn(async () => {
        if (phase === "echo-check") await pending;
        return false;
      });
      const request = vi.fn<
        (
          audio: Blob,
          options: { signal: AbortSignal },
        ) => Promise<typeof transcript>
      >(async () => {
        if (phase.startsWith("server")) await pending;
        if (phase === "server-error") throw new Error("revision expired");
        return transcript;
      });
      if (phase === "local-decode")
        decode.mockImplementation(async () => {
          await pending;
          return { text: "Bé", decodeMs: 10 };
        });
      speechServiceMock.transcribe.mockImplementation(request);
      Object.assign(speechPlayerMock, { matchesRecentRecording: compare });
      try {
        const view = renderReading("reading");
        const start = await screen.findByRole("button", MIC_BUTTON);
        vi.useFakeTimers();
        vi.spyOn(performance, "now").mockImplementation(() => Date.now());
        await act(async () => fireEvent.click(start));
        await act(async () => {
          fireEvent.click(
            screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
          );
          await vi.advanceTimersByTimeAsync(30);
        });
        expect(compare).toHaveBeenCalledTimes(
          phase === "recorder-stop" ? 0 : 1,
        );
        if (phase === "local-decode") expect(decode).toHaveBeenCalledOnce();
        if (phase.startsWith("server")) expect(request).toHaveBeenCalledOnce();
        await refreshPageFour(view);
        if (phase.startsWith("server"))
          expect(request.mock.calls[0]?.[1].signal.aborted).toBe(true);
        if (phase === "local-decode")
          expect(decode.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
        await act(async () => {
          release();
          await vi.advanceTimersByTimeAsync(2000);
        });
        expect(compare).toHaveBeenCalledTimes(
          phase === "recorder-stop" ? 0 : 1,
        );
        expect(word("Bé")).not.toHaveClass(SUCCESS);
        expect(word("chim")).not.toHaveClass(SUCCESS);
        expect(
          services.readingService.completeCurrentPage,
        ).not.toHaveBeenCalled();
        expect(compareTranscriptMock).not.toHaveBeenCalled();
        expect(request).toHaveBeenCalledTimes(
          phase.startsWith("server") ? 1 : 0,
        );
        expect(decode).toHaveBeenCalledTimes(phase === "local-decode" ? 1 : 0);
        expect(screen.getByRole("button", MIC_BUTTON)).toBeEnabled();
      } finally {
        release();
        Reflect.deleteProperty(speechPlayerMock, "matchesRecentRecording");
      }
    },
  );

  it.each(["private", "server"] as const)(
    "discards an open microphone when a new revision replaces its page (%s)",
    async (phase) => {
      if (phase === "server") allowFixtureSpeechUpload();
      const sample = mockReadyDeviceTranscription("Bé");
      const response = vi.fn(async () => ({ text: "Bé", words: null }));
      speechServiceMock.transcribe.mockImplementation(response);
      const view = renderReading("reading");
      const button = await screen.findByRole("button", MIC_BUTTON);
      vi.useFakeTimers();
      vi.spyOn(performance, "now").mockImplementation(() => Date.now());
      await act(async () => fireEvent.click(button));
      const prior = lastRecognition();
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      await refreshPageFour(view);

      const oldMic = screen.queryByRole("button", {
        name: "Dừng nhận diện giọng nói",
      });
      if (oldMic)
        await act(async () => {
          fireEvent.click(oldMic);
          await vi.advanceTimersByTimeAsync(1500);
        });
      await act(async () => {
        prior.say("Bé chim hót vang");
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(sample).not.toHaveBeenCalled();
      expect(response).not.toHaveBeenCalled();
      expect(word("Bé")).not.toHaveClass(SUCCESS);
      expect(word("chim")).not.toHaveClass(SUCCESS);
      expect(
        services.readingService.completeCurrentPage,
      ).not.toHaveBeenCalled();
      expect(compareTranscriptMock).not.toHaveBeenCalled();
      expect(speechRecorderMock.cancel).toHaveBeenCalled();
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      expect(oldMic).toBeNull();
      expect(screen.getByRole("button", MIC_BUTTON)).toBeEnabled();
    },
  );

  it.each(["pending-permission", "same-revision", "next-turn"] as const)(
    "maintains the microphone boundary for %s",
    async (phase) => {
      mockReadyDeviceTranscription("Bé");
      let grant!: () => void;
      if (phase === "pending-permission")
        speechRecorderMock.start.mockImplementationOnce(
          () =>
            new Promise<void>((r) => {
              grant = r;
            }),
        );
      const view = renderReading("reading");
      const first = await screen.findByRole("button", MIC_BUTTON);
      vi.useFakeTimers();
      vi.spyOn(performance, "now").mockImplementation(() => Date.now());
      await act(async () => {
        fireEvent.click(first);
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      const initialStops = speechRecorderMock.cancel.mock.calls.length;
      if (phase === "same-revision") {
        await act(async () => {
          lastRecognition().say("Bé mèo");
          await vi.advanceTimersByTimeAsync(130);
        });
        expect(word("mèo")).toHaveClass(SUCCESS);
      }
      await refreshPageFour(view, phase === "same-revision");
      expect(services.readingService.getCurrentPage).toHaveBeenCalledTimes(2);
      if (phase === "same-revision") {
        expect(word("mèo")).toHaveClass(SUCCESS);
        expect(speechRecorderMock.cancel).toHaveBeenCalledTimes(initialStops);
        expect(
          screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
        ).toBeEnabled();
        await act(async () => {
          lastRecognition().say("nhỏ");
          await vi.advanceTimersByTimeAsync(130);
        });
        expect(word("nhỏ")).toHaveClass(SUCCESS);
        expect(word("đang")).not.toHaveClass(SUCCESS);
        expect(speechRecorderMock.start).toHaveBeenCalledOnce();
        expect(
          services.readingService.completeCurrentPage,
        ).not.toHaveBeenCalled();
        return;
      }
      expect(word("chim")).toBeInTheDocument();
      if (phase === "pending-permission") {
        await act(async () => {
          grant();
          await vi.advanceTimersByTimeAsync(350);
        });
        expect(AutoRecognition.instances).toHaveLength(0);
      }
      const again = screen.getByRole("button", MIC_BUTTON);
      expect(again).toBeEnabled();
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      await act(async () => {
        fireEvent.click(again);
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
      const fresh = lastRecognition();
      expect(fresh).toBeDefined();
      await act(async () => {
        fresh.say("Bé chim");
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(word("Bé")).toHaveClass(SUCCESS);
      expect(word("chim")).toHaveClass(SUCCESS);
      expect(word("hót")).not.toHaveClass(SUCCESS);
      expect(
        services.readingService.completeCurrentPage,
      ).not.toHaveBeenCalled();
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "uses evidence from this live device turn rather than the status badge (received frames: %s)",
    async (receivedFrames) => {
      const decode = mockReadyDeviceTranscription("Bé");
      const frames = vi.fn();
      class DeviceRecognition extends LocalSegmentSpeechRecognition {
        constructor() {
          super(speechServiceMock as never);
          // Use the real recognizer lifecycle. Replace only the microphone input.
          const mic = this as unknown as {
            openAudioGraph: () => Promise<boolean>;
            consumeSamples16k: (pcm: Float32Array) => void;
          };
          mic.openAudioGraph = async () => {
            if (receivedFrames) {
              frames();
              mic.consumeSamples16k(new Float32Array(320));
            }
            return true;
          };
        }
      }
      Object.defineProperty(window, "SpeechRecognition", {
        configurable: true,
        value: DeviceRecognition,
      });
      await startWithFakeClock();
      expect(frames).toHaveBeenCalledTimes(receivedFrames ? 1 : 0);
      // An unrelated readiness update must neither lose a recorder-only take
      // nor re-grade what the live recognizer heard as silence.
      act(() =>
        voiceEngine.recordSttEngineUsage({
          provider: receivedFrames ? "local" : "wasm",
          fallbackUsed: false,
        }),
      );
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
        );
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      expect(decode).toHaveBeenCalledTimes(receivedFrames ? 0 : 1);
      if (receivedFrames) expect(word("Bé")).not.toHaveClass(SUCCESS);
      else expect(word("Bé")).toHaveClass(SUCCESS);
      expect(
        services.readingService.completeCurrentPage,
      ).not.toHaveBeenCalled();
    },
  );

  async function readOfflineAndSkipLastWord(
    next: string,
    storedPage = pageFour,
  ) {
    const last = {
      ...pageFive,
      text: "giấy",
      words: [{ ...pageFive.words[0], text: "giấy" }],
    };
    const owner = childFixture.parent_id;
    const edition = "checked:reading-test";
    window.localStorage.setItem(
      `viread:offline-edition:${encodeURIComponent(owner)}:${encodeURIComponent(bookFixture.id)}`,
      edition,
    );
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    vi.spyOn(
      offlineBridge,
      "resolveOfflineReadingSessionFallback",
    ).mockResolvedValue({
      book: bookFixture,
      child: childFixture,
      currentPage: pageFour,
      pageProgress: pageProgressFixture,
      completion: {
        duration_minutes: 0,
        pages_explored: 0,
        practiced_words: 0,
      },
      context: {
        parentAccountId: owner,
        childProfileId: childFixture.id,
        clientSessionId: TEST_SESSION_ID,
        loadedPack: {
          book: bookFixture,
          pages: [storedPage, last],
          edition,
          phonicsKeytermsByPageId: {},
          // Navigation must use the reviewed pages, never the download metadata.
          get manifest(): never {
            throw new Error(
              "Unexpected manifest access during offline reading",
            );
          },
          get summary(): never {
            throw new Error("Unexpected summary access during offline reading");
          },
        },
      },
    });
    const queue = vi
      .spyOn(offlineOutbox, "enqueueOfflineSessionEvent")
      .mockResolvedValue({} as offlineOutbox.StoredOutboxRecord);
    const rec = await startWithFakeClock();
    act(() => rec.say("Bé mèo"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: next }));
      await vi.advanceTimersByTimeAsync(1200);
    });
    await act(() => vi.advanceTimersByTimeAsync(1800));
    expect(screen.getByLabelText("Trang sách 5")).toBeInTheDocument();
    const start = screen.queryByRole("button", MIC_BUTTON);
    if (start) await act(async () => fireEvent.click(start));
    act(() => lastRecognition().say("cưới ông"));
    await act(() => vi.advanceTimersByTimeAsync(3900));
    act(() => lastRecognition().say("cưới ông"));
    await act(() => vi.advanceTimersByTimeAsync(2500));
    const options = within(screen.getByTestId("reading-tutor-choices"));
    await act(async () =>
      fireEvent.click(options.getByRole("button", { name: "Đọc tiếp" })),
    );
    await act(() => vi.advanceTimersByTimeAsync(6000));

    const dialog = within(
      screen.getByRole("dialog", {
        name: "Mình đọc lại những từ này nhé?",
      }),
    );
    return { queue, last, dialog };
  }

  it("reopens an earlier offline retry from the same pack without contacting the server", async () => {
    const { dialog } = await readOfflineAndSkipLastWord("Trang tiếp theo");
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: "Đồng ý, đọc lại" })),
    );
    await act(() => vi.advanceTimersByTimeAsync(1800));
    expect(services.readingService.navigateToPage).not.toHaveBeenCalled();
    expect(services.readingService.getCurrentPage).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Trang sách 4")).toBeInTheDocument();
    expect(screen.queryByText(/Chưa mở lại được trang/)).toBeNull();
  });

  it("rejects an offline retry with a different page revision without marking the child wrong", async () => {
    const { dialog } = await readOfflineAndSkipLastWord("Trang tiếp theo", {
      ...pageFour,
      page_revision_id: "40000000-0000-4000-8000-000000000099",
    });
    const before = speechRecorderMock.start.mock.calls.length;
    await act(async () =>
      fireEvent.click(dialog.getByRole("button", { name: "Đồng ý, đọc lại" })),
    );
    await act(() => vi.advanceTimersByTimeAsync(1800));
    expect(screen.getByText(/Chưa mở lại được trang 4/)).toBeInTheDocument();
    expect(screen.queryByText(/Từ này chưa đúng/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Thử mở lại trang" }),
    ).toBeEnabled();
    expect(screen.queryByLabelText("Trang sách 4")).toBeNull();
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(before);
    expect(services.readingService.navigateToPage).not.toHaveBeenCalled();
    expect(services.readingService.getCurrentPage).not.toHaveBeenCalled();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
  });

  it.each(["Trang tiếp theo", "Đánh dấu trang đã đọc xong"])(
    "keeps offline speech with its original revision when using %s and skipping the last word",
    async (next) => {
      const { queue, last, dialog } = await readOfflineAndSkipLastWord(next);
      await act(async () =>
        fireEvent.click(dialog.getByRole("button", { name: "Bỏ qua" })),
      );
      const events = queue.mock.calls.map(([event]) => event);
      const pages = events.filter((event) => event.eventKind === "PAGE_READ");
      const lastPage = pages.filter((event) => event.pageId === last.page_id);
      expect(lastPage).toHaveLength(1);
      expect(lastPage[0].pageRevisionId).toBe(last.page_revision_id);
      expect(lastPage[0].transcript).toBeUndefined();
      expect(lastPage[0].initialAssessment).toBeUndefined();
      expect(pages.filter((event) => event.transcript)).toEqual([
        expect.objectContaining({
          pageId: pageFour.page_id,
          pageRevisionId: pageFour.page_revision_id,
          transcript: "Bé mèo",
          initialAssessment: expect.any(Array),
        }),
      ]);
      expect(
        events.filter((event) => event.eventKind === "SESSION_FINISH"),
      ).toHaveLength(1);
      expect(JSON.stringify(events)).not.toMatch(/cưới|ông/);
      expect(compareTranscriptMock).not.toHaveBeenCalled();
      expect(
        services.readingService.completeCurrentPage,
      ).not.toHaveBeenCalled();
    },
  );

  it.each(["unknown", "unavailable"] as const)(
    "queues only the last revision after disconnecting with on-device STT and %s server health",
    async (health) => {
      setVoicePolicyPreferences({
        providerMode: "local_only",
        allowGoogleSttFallback: false,
      });
      const decode = mockReadyDeviceTranscription(
        pageFive.words.map(({ text }) => text).join(" "),
      );
      const connection = vi
        .spyOn(navigator, "onLine", "get")
        .mockReturnValue(true);
      vi.spyOn(authRuntime, "useAuthRuntime").mockReturnValue({
        initialUserId: childFixture.parent_id,
        initializationFailure: null,
        isPasswordRecovery: false,
        lastEvent: null,
        mode: "supabase",
        session: null,
        status: "ready",
      });
      const queue = vi
        .spyOn(offlineOutbox, "enqueueOfflineSessionEvent")
        .mockResolvedValue({} as offlineOutbox.StoredOutboxRecord);
      prepareAutomaticTurn(pageFive);
      speechRecorderMock.getStream.mockReturnValue({
        getAudioTracks: () => [{ readyState: "live" }],
      });
      const first = await startWithFakeClock();
      act(() => first.say("Bé mèo nhỏ đang"));
      for (const ms of [1_000, 2_000, 2_000])
        await act(async () => vi.advanceTimersByTimeAsync(ms));
      expect(screen.getByLabelText("Trang sách 5")).toBeInTheDocument();
      connection.mockReturnValue(false);
      if (health === "unavailable") markSpeechServerUnavailable();
      for (let i = 0; i < 10 && !queue.mock.calls.length; i++)
        await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      expect(decode).toHaveBeenCalledOnce();
      expect(voiceEngine.getVoiceEngineStatus().stt).toMatchObject({
        tier: "browser_wasm",
        fallbackUsed: false,
      });
      const finishes = queue.mock.calls
        .map(([input]) => input)
        .filter((input) => input.eventKind === "SESSION_FINISH");
      expect(finishes).toEqual([
        expect.objectContaining({
          pageId: pageFive.page_id,
          pageRevisionId: pageFive.page_revision_id,
        }),
      ]);
      expect(services.readingService.finish).not.toHaveBeenCalled();
      expect(screen.getByText("Đã lưu tiến độ đọc")).toBeInTheDocument();
    },
  );

  it("shows the next verified page within two seconds even if the old mic never sends onend", async () => {
    const completedProgress: ReadingSessionPageProgressDTO = {
      ...pageProgressFixture,
      completed_pages: 1,
      pages: [
        { ...pageProgressFixture.pages[0], status: "COMPLETED" },
        pageProgressFixture.pages[1],
      ],
    };
    const advancedProgress: ReadingSessionPageProgressDTO = {
      ...completedProgress,
      current_page_id: pageFive.page_id,
      current_page_number: pageFive.page_number,
      current_index: 1,
      pages: [
        completedProgress.pages[0],
        { ...completedProgress.pages[1], status: "IN_PROGRESS" },
      ],
    };
    const delayed = <T,>(value: T) =>
      new Promise<T>((resolve) => setTimeout(() => resolve(value), 650));
    const prefetchPage = vi.fn().mockResolvedValue(pageFive);
    const selectPageWithProgress = vi.fn(() =>
      delayed({ page: pageFive, progress: advancedProgress }),
    );
    services.pageMatchService.prefetchPage = prefetchPage;
    services.pageMatchService.selectPageWithProgress = selectPageWithProgress;
    services.readingService.completeCurrentPage.mockImplementation(() =>
      delayed(completedProgress),
    );

    const recognition = await startWithFakeClock();
    vi.spyOn(recognition, "stop").mockImplementation(() => undefined);
    speechRecorderMock.stop.mockImplementation(
      () => new Promise(() => undefined),
    );

    act(() => recognition.say("Bé mèo nhỏ đang"));
    await act(async () => vi.advanceTimersByTimeAsync(700));
    await act(async () => vi.advanceTimersByTimeAsync(1_150));

    expect(screen.getByLabelText("Trang sách 5")).toBeInTheDocument();
    expect(prefetchPage).toHaveBeenCalledWith(
      TEST_SESSION_ID,
      pageFive.page_id,
      pageFive.page_revision_id,
      expect.any(AbortSignal),
    );
    expect(selectPageWithProgress).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION_ID,
      pageFive.page_id,
      expect.objectContaining({ page: pageFive }),
    );
    expect(
      services.readingService.completeCurrentPage,
    ).toHaveBeenCalledExactlyOnceWith(TEST_SESSION_ID, pageFour.page_id);
    expect(services.readingService.getPageProgress).toHaveBeenCalledTimes(1);
    expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
      retainStream: false,
    });
    expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
  });

  it("with automatic page turning off the page is not turned or saved until the child asks", async () => {
    setAutomationPreferences({ autoAdvance: false });
    const user = userEvent.setup();
    renderReading("reading");
    await user.click(await screen.findByRole("button", MIC_BUTTON));
    act(() => lastRecognition().say("Bé mèo nhỏ đang"));
    await waitFor(() => expect(word("đang")).toHaveClass(SUCCESS));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(services.readingService.completeCurrentPage).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Trang sách 5")).toBeNull();
    await user.click(
      await screen.findByRole("button", { name: "Đánh dấu trang đã đọc xong" }),
    );
    await waitFor(() =>
      expect(services.readingService.completeCurrentPage).toHaveBeenCalledWith(
        TEST_SESSION_ID,
        pageFour.page_id,
      ),
    );
  });

  it("ignores the echo of its own help sample but accepts the child's later imitation (G4)", async () => {
    const recognition = await startWithFakeClock();
    act(() => recognition.say("Bé mèo"));
    act(() => recognition.say("đọc mẫu giúp con"));
    await act(async () => vi.advanceTimersByTimeAsync(430));
    expect(speechPlayerMock.play).toHaveBeenCalledWith("nhỏ", {
      wordSample: true,
    });
    const listening = lastRecognition();
    expect(listening).not.toBe(recognition);

    act(() => listening.say("nhỏ")); // echo, straight after the sample ended
    expect(word("nhỏ")).not.toHaveClass(SUCCESS);
    expect(word("nhỏ")).not.toHaveClass("underline");

    await act(async () => vi.advanceTimersByTimeAsync(2000));
    act(() => listening.say("nhỏ")); // the child's own try
    expect(word("nhỏ")).not.toHaveClass(SUCCESS); // helped: never plain green
    expect(word("nhỏ")).toHaveClass("underline"); // marked "assisted", not colour alone
    act(() => listening.say("đang"));
    expect(word("đang")).toHaveClass(SUCCESS);
  });

  it("keeps a child's manual microphone stop through idle timers and recovery", async () => {
    await startWithFakeClock();
    await act(async () =>
      fireEvent.click(
        screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
      ),
    );
    const starts = speechRecorderMock.start.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(45_000));
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(starts);
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
    expect(screen.getByRole("button", MIC_BUTTON)).toBeEnabled();
  });

  function useLastPage() {
    const finalProgress: ReadingSessionPageProgressDTO = {
      ...pageProgressFixture,
      current_page_id: pageFive.page_id,
      current_page_number: pageFive.page_number,
      current_index: 1,
      completed_pages: 1,
      pages: [
        {
          ...pageProgressFixture.pages[0],
          status: "COMPLETED",
          completed_at: "2026-10-21T07:00:00Z",
        },
        {
          ...pageProgressFixture.pages[1],
          status: "IN_PROGRESS",
        },
      ],
    };
    (
      services.readingService.getCurrentPage as ReturnType<typeof vi.fn>
    ).mockResolvedValue(pageFive);
    (
      services.readingService.getPageProgress as ReturnType<typeof vi.fn>
    ).mockResolvedValue(finalProgress);
    services.readingService.completeCurrentPage.mockResolvedValue({
      ...finalProgress,
      completed_pages: 2,
      pages: [
        finalProgress.pages[0],
        {
          ...finalProgress.pages[1],
          status: "COMPLETED",
          completed_at: "2026-10-21T07:01:00Z",
        },
      ],
    });
    return finalProgress;
  }

  it.each(["quiet", "unrelated", "echo"] as const)(
    "keeps the unattempted word out of the retry queue when leaving after a sample (%s)",
    async (sound) => {
      const rec = await startWithFakeClock();
      act(() => rec.say("Bé mèo"));
      act(() => rec.say("đọc mẫu giúp con"));
      await act(async () => vi.advanceTimersByTimeAsync(430));
      expect(speechPlayerMock.play).toHaveBeenCalledWith("nhỏ", {
        wordSample: true,
      });
      if (sound === "echo") act(() => lastRecognition().say("nhỏ"));
      if (sound === "unrelated") {
        await act(async () => vi.advanceTimersByTimeAsync(2100));
        act(() => lastRecognition().say("dự báo thời tiết hôm nay"));
      }
      expect(word("nhỏ")).not.toHaveClass(SUCCESS);

      const next = useLastPage();
      vi.mocked(services.readingService.navigateToPage).mockResolvedValue(next);
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Trang tiếp theo" }),
        );
        await vi.advanceTimersByTimeAsync(1200);
      });
      expect(screen.getByLabelText("Trang sách 5")).toBeInTheDocument();
      const start = screen.queryByRole("button", MIC_BUTTON);
      if (start) await act(async () => fireEvent.click(start));
      act(() => lastRecognition().say("Bé mèo nhỏ đang"));
      await act(async () => vi.advanceTimersByTimeAsync(4_000));

      const first = compareTranscriptMock.mock.calls.find(
        (call) =>
          call[3]?.initial_assessment?.[0]?.word_id ===
          pageFour.words[0].word_id,
      );
      expect(first?.[3]?.initial_assessment).toEqual([
        expect.objectContaining({ status: "CORRECT" }),
        expect.objectContaining({ status: "CORRECT" }),
        expect.objectContaining({ status: "UNCERTAIN" }),
        expect.objectContaining({ status: "UNCERTAIN" }),
      ]);
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    },
  );

  it("honours the child's final self-correction during microphone drain before tutoring", async () => {
    useLastPage();
    const rec = await startWithFakeClock();
    act(() => rec.say("Bé mèo bàn"));
    act(() => rec.say("ghế"));
    const stop = rec.stop.bind(rec);
    rec.stop = () => {
      rec.stop = stop;
      rec.say("nhỏ");
      stop();
    };
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
    expect(word("nhỏ")).toHaveClass(SUCCESS);
    expect(word("nhỏ")).not.toHaveClass("underline");
    expect(
      screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
    ).toBeEnabled();
    expect(screen.queryByTestId("reading-tutor-choices")).toBeNull();
    act(() => lastRecognition().say("đang"));
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(
      compareTranscriptMock.mock.calls[0]?.[3]?.initial_assessment[2],
    ).toMatchObject({ status: "CORRECT" });
  });

  it("keeps independent credit for the word before a final assisted phrase", async () => {
    useLastPage();
    const rec = await startWithFakeClock();
    act(() => rec.say("Bé mèo nhỏ bàn"));
    act(() => rec.say("ghế"));
    await act(async () => vi.advanceTimersByTimeAsync(4300));
    expect(word("nhỏ")).toHaveClass(SUCCESS);
    act(() => lastRecognition().say("bàn"));
    await act(async () => vi.advanceTimersByTimeAsync(2100));
    expect(speechPlayerMock.play.mock.calls.map(([text]) => text)).toContain(
      "nhỏ đang",
    );
    const panel = within(screen.getByTestId("reading-tutor-choices"));
    await act(async () =>
      fireEvent.click(panel.getByRole("button", { name: "Đọc tiếp" })),
    );
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(
      compareTranscriptMock.mock.calls[0]?.[3]?.initial_assessment[2],
    ).toEqual({ word_id: pageFive.words[2].word_id, status: "CORRECT" });
  });

  it.each(["repeat", "wait"] as const)(
    "keeps the last word giấy ungraded after a split result and %s until the child decides",
    async (next) => {
      useLastPage();
      vi.mocked(services.readingService.getCurrentPage).mockResolvedValue({
        ...pageFive,
        text: "giấy",
        words: [{ ...pageFive.words[0], text: "giấy" }],
      });
      const rec = await startWithFakeClock();
      act(() => rec.say("cưới ông"));
      await act(() => vi.advanceTimersByTimeAsync(3900));
      expect(speechPlayerMock.play).toHaveBeenCalledTimes(1);
      expect(speechPlayerMock.play.mock.calls[0][0]).toMatch(
        /chưa nghe rõ|chưa đủ rõ/i,
      );
      if (next === "repeat") act(() => lastRecognition().say("cưới ông"));
      await act(() =>
        vi.advanceTimersByTimeAsync(next === "repeat" ? 2500 : 14500),
      );
      expect(speechPlayerMock.play).toHaveBeenCalledTimes(1);
      expect(word("giấy")).not.toHaveClass("bg-red-200");
      expect(word("giấy")).not.toHaveClass(SUCCESS);
      const options = within(screen.getByTestId("reading-tutor-choices"));
      const starts = speechRecorderMock.start.mock.calls.length;
      const obsolete = lastRecognition();
      act(() => obsolete.say("giấy"));
      await act(async () =>
        fireEvent.click(options.getByRole("button", { name: "Nghe mẫu" })),
      );
      await act(() => vi.advanceTimersByTimeAsync(3500));
      expect(speechPlayerMock.play.mock.calls.at(-1)?.[0]).toBe("giấy");
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(starts);
      expect(
        services.readingService.completeCurrentPage,
      ).not.toHaveBeenCalled();
      expect(compareTranscriptMock).not.toHaveBeenCalled();
      const panel = within(screen.getByTestId("reading-tutor-choices"));
      await act(async () =>
        fireEvent.click(panel.getByRole("button", { name: "Đọc tiếp" })),
      );
      await act(() => vi.advanceTimersByTimeAsync(6000));
      expect(
        services.readingService.completeCurrentPage,
      ).toHaveBeenCalledOnce();
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      expect(compareTranscriptMock).not.toHaveBeenCalled();
      // An explicit next-page request is not evidence that the word was read.
      expect(speechPlayerMock.play.mock.calls.map(([text]) => text)).toEqual([
        expect.stringMatching(/chưa nghe rõ|chưa đủ rõ/i),
        "giấy",
      ]);
    },
  );

  it("offers one repeat for an unanchored pair and keeps it out of the saved passage", async () => {
    useLastPage();
    const rec = await startWithFakeClock();
    act(() => rec.say("Bé mèo"));
    act(() => rec.say("cưới ông"));
    expect(word("nhỏ")).not.toHaveClass("underline");
    expect(word("nhỏ")).not.toHaveClass("bg-red-200");
    expect(word("đang")).not.toHaveClass("bg-red-200");
    expect(word("nhỏ")).not.toHaveClass(SUCCESS);
    expect(word("đang")).not.toHaveClass("underline");
    await act(async () => vi.advanceTimersByTimeAsync(1100));
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(2400));
    expect(speechPlayerMock.play).toHaveBeenCalledTimes(1);
    expect(speechPlayerMock.play.mock.calls[0][0]).toMatch(
      /chưa nghe rõ|chưa đủ rõ/i,
    );
    expect(speechPlayerMock.play.mock.calls[0][0]).not.toContain("nhỏ");
    expect(screen.queryByTestId("reading-tutor-choices")).toBeNull();
    act(() => lastRecognition().say("cưới ông"));
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    const panel = within(screen.getByTestId("reading-tutor-choices"));
    expect(panel.getByRole("button", { name: "Nghe mẫu" })).toBeEnabled();
    expect(panel.queryByRole("button", { name: "Thử lại" })).toBeNull();
    expect(word("nhỏ")).not.toHaveClass("underline");
    expect(word("nhỏ")).not.toHaveClass("bg-red-200");
    expect(compareTranscriptMock).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(60000));
    expect(speechPlayerMock.play).toHaveBeenCalledTimes(1);
    await act(async () =>
      fireEvent.click(panel.getByRole("button", { name: "Đọc tiếp" })),
    );
    await act(async () => vi.advanceTimersByTimeAsync(600));
    act(() => lastRecognition().say("đang"));
    await act(async () => vi.advanceTimersByTimeAsync(3500));
    const call = compareTranscriptMock.mock.calls[0];
    expect(call?.[3]?.initial_assessment).toEqual([
      { word_id: pageFive.words[0].word_id, status: "CORRECT" },
      { word_id: pageFive.words[1].word_id, status: "CORRECT" },
      { word_id: pageFive.words[2].word_id, status: "UNCERTAIN" },
      { word_id: pageFive.words[3].word_id, status: "CORRECT" },
    ]);
    expect(JSON.stringify(call)).not.toMatch(/cưới|ông/);
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    expect(speechPlayerMock.play).toHaveBeenCalledTimes(1);
  });

  it("acknowledges the completed page without inferring fluency or promising a page after the last", async () => {
    useLastPage();
    const rec = await startWithFakeClock();
    act(() => rec.say("Bé mèo nhỏ đang"));
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(speechPlayerMock.play).toHaveBeenCalledOnce();
    const text = speechPlayerMock.play.mock.calls[0][0];
    expect(text).toMatch(/hết trang|xong trang|hết bài|xong bài/i);
    expect(text).not.toMatch(
      /trôi chảy|mượt mà|lật sang|trang mới|trang tiếp/i,
    );
    expect(services.readingService.completeCurrentPage).toHaveBeenCalledOnce();
    expect(services.readingService.finish).toHaveBeenCalledOnce();
  });

  it("cancels the unclear-pair invitation when the next speech locates the word", async () => {
    useLastPage();
    const rec = await startWithFakeClock();
    act(() => rec.say("Bé mèo"));
    act(() => rec.say("cưới ông"));
    await act(async () => vi.advanceTimersByTimeAsync(1150));
    act(() => rec.say("nhỏ"));
    await act(async () => vi.advanceTimersByTimeAsync(2200));
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
    expect(word("nhỏ")).toHaveClass(SUCCESS);
    expect(screen.queryByTestId("reading-tutor-choices")).toBeNull();
    act(() => rec.say("đang"));
    await act(async () => vi.advanceTimersByTimeAsync(4000));
    expect(
      speechPlayerMock.play.mock.calls.every(
        ([text]) => !/chưa nghe rõ|chưa đủ rõ/i.test(text),
      ),
    ).toBe(true);
    const call = compareTranscriptMock.mock.calls[0];
    expect(call?.[3]?.initial_assessment[2]).toEqual({
      word_id: pageFive.words[2].word_id,
      status: "CORRECT",
    });
    expect(JSON.stringify(call)).not.toContain("cưới");
  });

  it("reminds once on silence, keeps the cursor and lets the child rest without saving a mistake", async () => {
    await startWithFakeClock();
    act(() => lastRecognition().say("Bé mèo"));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(speechPlayerMock.play).toHaveBeenCalledTimes(1);
    expect(speechPlayerMock.play.mock.calls[0][0]).toContain("thong thả");
    expect(speechPlayerMock.play.mock.calls[0][0]).not.toContain("nhỏ");
    await act(async () => vi.advanceTimersByTimeAsync(14_000));
    const panel = within(screen.getByTestId("reading-tutor-choices"));
    expect(panel.getByRole("button", { name: "Nghe mẫu" })).toBeEnabled();
    expect(panel.queryByRole("button", { name: "Đọc tiếp" })).toBeNull();
    const starts = speechRecorderMock.start.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(speechRecorderMock.start.mock.calls.length).toBe(starts);
    expect(speechPlayerMock.play).toHaveBeenCalledTimes(1);
    expect(word("nhỏ")).not.toHaveClass(SUCCESS);
    expect(word("nhỏ")).not.toHaveClass("underline");
    expect(compareTranscriptMock).not.toHaveBeenCalled();
    await act(async () =>
      fireEvent.click(panel.getByRole("button", { name: "Tạm dừng" })),
    );
    expect(
      screen.getByRole("dialog", { name: "Bé đang nghỉ một chút" }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("reading-tutor-choices")).toBeNull();
    expect(compareTranscriptMock).not.toHaveBeenCalled();
  });

  it("a spoken stop command pauses and nothing reopens the microphone by itself", async () => {
    const recognition = await startWithFakeClock();
    const starts = speechRecorderMock.start.mock.calls.length;
    act(() => recognition.say("dừng lại"));
    await act(async () => vi.advanceTimersByTimeAsync(100));
    expect(
      screen.getByRole("dialog", { name: "Bé đang nghỉ một chút" }),
    ).toBeInTheDocument();
    expect(
      speechRecorderMock.stop.mock.calls.length +
        speechRecorderMock.cancel.mock.calls.length,
    ).toBeGreaterThan(0);
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(speechRecorderMock.start.mock.calls.length).toBe(starts);
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
  });

  it("'đợi con' holds back automatic help for a while, then help resumes", async () => {
    const recognition = await startWithFakeClock();
    act(() => recognition.say("đợi con"));
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(25_000));
    expect(speechPlayerMock.play).toHaveBeenCalledTimes(1);
    expect(speechPlayerMock.play.mock.calls[0]?.[0]).toContain("thong thả");
  });

  it("with automatic help off it never intervenes on silence, but still answers a spoken request", async () => {
    setAutomationPreferences({ assist: false });
    const recognition = await startWithFakeClock();
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
    act(() => recognition.say("đọc mẫu giúp con"));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(speechPlayerMock.play).toHaveBeenCalledWith("Bé", {
      wordSample: true,
    });
  });

  it("does not colour or keep speech that does not follow the book", async () => {
    const recognition = await startWithFakeClock();
    act(() => recognition.say("hôm nay trời mưa to lắm"));
    for (const name of ["Bé", "mèo", "nhỏ", "đang"]) {
      expect(word(name)).not.toHaveClass(SUCCESS);
      expect(word(name)).not.toHaveClass("bg-red-200");
    }
    act(() => recognition.say("Bé mèo"));
    expect(word("Bé")).toHaveClass(SUCCESS);
    expect(word("mèo")).toHaveClass(SUCCESS);
  });

  it("stays on the page with a Chưa lưu notice when saving fails, then recovers on retry (G10)", async () => {
    const completedProgress = {
      ...pageProgressFixture,
      completed_pages: 1,
      pages: [
        {
          ...pageProgressFixture.pages[0],
          status: "COMPLETED" as const,
          completed_at: "2026-10-21T07:00:00Z",
        },
        pageProgressFixture.pages[1],
      ],
    };
    services.readingService.completeCurrentPage
      .mockRejectedValueOnce(new Error("Network offline"))
      .mockResolvedValueOnce(completedProgress);

    const user = userEvent.setup();
    renderReading("reading");
    await user.click(await screen.findByRole("button", MIC_BUTTON));
    act(() => lastRecognition().say("Bé mèo nhỏ đang"));

    await screen.findByText(/Chưa lưu được trang này/i);
    expect(screen.queryByLabelText("Trang sách 5")).toBeNull();
    expect(screen.getByLabelText("Trang sách 4")).toBeInTheDocument();
    expect(services.readingService.completeCurrentPage).toHaveBeenCalledTimes(
      1,
    );

    await user.click(
      screen.getByRole("button", { name: "Đánh dấu trang đã đọc xong" }),
    );
    await screen.findByLabelText("Trang sách 5");
    expect(services.readingService.completeCurrentPage).toHaveBeenCalledTimes(
      2,
    );
  });

  it.each([
    { transcript: "Bé mèo nhỏ đang", selfCorrected: false },
    { transcript: "Bé méo mèo nhỏ đang", selfCorrected: true },
  ])(
    "AUTO-READ-01: finishes and saves $transcript with the mic closed",
    async ({ transcript, selfCorrected }) => {
      useLastPage();

      const user = userEvent.setup();
      renderReading("reading");
      await user.click(await screen.findByRole("button", MIC_BUTTON));
      const startsBeforeFinish = speechRecorderMock.start.mock.calls.length;
      act(() => lastRecognition().say(transcript));

      await waitFor(() =>
        expect(
          services.readingService.completeCurrentPage,
        ).toHaveBeenCalledWith(TEST_SESSION_ID, pageFive.page_id),
      );
      // Auto-runs prepareInitialReading() -> finish() -> transitions to SessionComplete with 0 extra clicks
      await waitFor(() =>
        expect(services.readingService.finish).toHaveBeenCalledWith(
          TEST_SESSION_ID,
        ),
      );
      expect(
        await screen.findByRole(
          "heading",
          { name: /Buổi đọc đã hoàn thành/i },
          { timeout: 5000 },
        ),
      ).toBeInTheDocument();
      expect(services.readingService.completeCurrentPage).toHaveBeenCalledTimes(
        1,
      );
      expect(
        compareTranscriptMock.mock.calls[0]?.[3]?.initial_assessment[1],
      ).toEqual({
        word_id: pageFive.words[1].word_id,
        status: "CORRECT",
        ...(selfCorrected ? { self_corrected: true } : {}),
      });
      expect(speechRecorderMock.start.mock.calls.length).toBe(
        startsBeforeFinish,
      );
    },
  );

  it("does not trigger false scoring or automatic help on an image-only page with no OCR words", async () => {
    const imageOnlyPage: ReadingPageDTO = {
      ...pageFour,
      words: [],
    };
    (
      services.readingService.getCurrentPage as ReturnType<typeof vi.fn>
    ).mockResolvedValue(imageOnlyPage);

    await startWithFakeClock();
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
    expect(compareTranscriptMock).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Trang tiếp theo" }),
    ).toBeEnabled();
  });

  it("accepts Grade-1 phonics spelling-out ('ô i ôi' ... 'tờ ôi tôi') without interrupting (G19)", async () => {
    const phonicsPage: ReadingPageDTO = {
      ...pageFour,
      text: "Tôi ăn cơm.",
      words: ["Tôi", "ăn", "cơm."].map((text, index) => ({
        word_id: `50000000-0000-4000-8000-00000000060${index}`,
        word_index: index,
        text,
        bbox: [0.1 + index * 0.2, 0.2, 0.14, 0.05] as const,
      })),
    };
    (
      services.readingService.getCurrentPage as ReturnType<typeof vi.fn>
    ).mockResolvedValue(phonicsPage);

    const recognition = await startWithFakeClock();
    // Child starts spelling out "Tôi" slowly ("ô i ôi") then pauses 10s
    act(() => recognition.say("ô i ôi"));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    // Must NOT interrupt or offer automatic help while spelling is in progress!
    expect(speechPlayerMock.play).not.toHaveBeenCalled();

    // Child finishes spelling "tờ ôi tôi" and continues "ăn cơm"
    act(() => recognition.say("tờ ôi tôi ăn cơm"));
    expect(word("Tôi")).toHaveClass(SUCCESS);
    expect(word("ăn")).toHaveClass(SUCCESS);
    expect(word("cơm.")).toHaveClass(SUCCESS);
  });

  it("invites full-sentence re-reading ('Tôi ăn cơm.') after practicing a difficult word without overwriting first-pass assessment (G20)", async () => {
    const sentencePage: ReadingPageDTO = {
      ...pageFour,
      text: "Tôi ăn cơm. Mẹ nấu canh.",
      words: ["Tôi", "ăn", "cơm.", "Mẹ", "nấu", "canh."].map((text, index) => ({
        word_id: `50000000-0000-4000-8000-00000000070${index}`,
        word_index: index,
        text,
        bbox: [0.05 + index * 0.14, 0.2, 0.12, 0.05] as const,
      })),
    };
    (
      services.readingService.getCurrentPage as ReturnType<typeof vi.fn>
    ).mockResolvedValue(sentencePage);

    const recognition = await startWithFakeClock();
    // Child gets stuck on "Tôi" and asks for help -> receives sample
    act(() => recognition.say("đọc mẫu giúp con"));
    await act(async () => vi.advanceTimersByTimeAsync(100));
    expect(speechPlayerMock.play).toHaveBeenCalledWith("Tôi", {
      wordSample: true,
    });

    // Wait past echo tail guard -> child pronounces "Tôi" -> praises without forcing full-sentence re-read
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    act(() => lastRecognition().say("Tôi"));
    await act(async () => vi.advanceTimersByTimeAsync(100));

    expect(screen.queryByText(/Đọc lại cả câu:/)).not.toBeInTheDocument();
    // First-pass rule preserved: "Tôi" was helped so it is assisted, never plain green
    expect(word("Tôi")).not.toHaveClass(SUCCESS);

    // Child continues reading forward ("ăn cơm.") -> accepted & scored cleanly!
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    act(() => lastRecognition().say("ăn cơm"));
    await act(async () => vi.advanceTimersByTimeAsync(100));

    expect(word("ăn")).toHaveClass(SUCCESS);
    expect(word("cơm.")).toHaveClass(SUCCESS);
    expect(word("Tôi")).not.toHaveClass(SUCCESS);
  });

  it("uses the current page for help on pages two and three without stale closure", async () => {
    const pageFive: ReadingPageDTO = {
      ...pageFour,
      page_id: "30000000-0000-4000-8000-000000000005",
      page_revision_id: "40000000-0000-4000-8000-000000000005",
      page_number: 5,
      text: "Chú chó trắng chạy",
      words: ["Chú", "chó", "trắng", "chạy"].map((text, index) => ({
        word_id: `50000000-0000-4000-8000-00000000005${index}`,
        word_index: index,
        text,
        bbox: [0.05 + index * 0.18, 0.2, 0.14, 0.05] as const,
      })),
    };
    const pageSix: ReadingPageDTO = {
      ...pageFour,
      page_id: "30000000-0000-4000-8000-000000000006",
      page_revision_id: "40000000-0000-4000-8000-000000000006",
      page_number: 6,
      text: "Bông hoa hồng nở",
      words: ["Bông", "hoa", "hồng", "nở"].map((text, index) => ({
        word_id: `50000000-0000-4000-8000-00000000006${index}`,
        word_index: index,
        text,
        bbox: [0.05 + index * 0.18, 0.2, 0.14, 0.05] as const,
      })),
    };
    const allPages = [pageFour, pageFive, pageSix];
    let currentPageIdx = 0;
    const makeThreeProgress = (idx: number, completedCount: number) => ({
      session_id: TEST_SESSION_ID,
      persisted: true,
      start_page_id: pageFour.page_id,
      end_page_id: pageSix.page_id,
      current_page_id: allPages[idx].page_id,
      start_page_number: pageFour.page_number,
      end_page_number: pageSix.page_number,
      current_page_number: allPages[idx].page_number,
      current_index: idx,
      total_pages: 3,
      completed_pages: completedCount,
      pages: allPages.map((p, order) => ({
        page_id: p.page_id,
        page_revision_id: p.page_revision_id,
        page_number: p.page_number,
        page_order: order,
        status:
          order < completedCount
            ? ("COMPLETED" as const)
            : order === idx
              ? ("IN_PROGRESS" as const)
              : ("PENDING" as const),
        started_at: null,
        completed_at: null,
      })),
    });
    (
      services.readingService.getPageProgress as ReturnType<typeof vi.fn>
    ).mockImplementation(async () =>
      makeThreeProgress(currentPageIdx, currentPageIdx),
    );
    (
      services.readingService.getCurrentPage as ReturnType<typeof vi.fn>
    ).mockImplementation(async () => allPages[currentPageIdx]);
    (
      services.readingService.completeCurrentPage as ReturnType<typeof vi.fn>
    ).mockImplementation(async () =>
      makeThreeProgress(currentPageIdx, currentPageIdx + 1),
    );
    (
      services.readingService.navigateToPage as ReturnType<typeof vi.fn>
    ).mockImplementation(async (_sid: string, targetPageId: string) => {
      const idx = allPages.findIndex((p) => p.page_id === targetPageId);
      if (idx >= 0) currentPageIdx = idx;
      return makeThreeProgress(currentPageIdx, currentPageIdx);
    });
    (
      services.pageMatchService.selectPage as ReturnType<typeof vi.fn>
    ).mockImplementation(async (_sid: string, targetPageId: string) => {
      const idx = allPages.findIndex((p) => p.page_id === targetPageId);
      if (idx >= 0) currentPageIdx = idx;
      return allPages[currentPageIdx];
    });

    const rec1 = await startWithFakeClock();
    // Finish Page 1 fluently -> auto-advances to Page 2 (pageFive)
    act(() => rec1.say("Bé mèo nhỏ đang"));
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(word("Chú")).toBeInTheDocument();

    // Explicit help must use the new page and current word.
    speechPlayerMock.play.mockClear();
    act(() => lastRecognition().say("Chú chó"));
    act(() => lastRecognition().say("đọc mẫu giúp con"));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(speechPlayerMock.play).toHaveBeenCalledWith("trắng", {
      wordSample: true,
    });

    // Finish Page 2 -> auto-advances to Page 3 (pageSix)
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    act(() => lastRecognition().say("trắng chạy"));
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(word("Bông")).toBeInTheDocument();

    // Repeat the same request after another page transition.
    speechPlayerMock.play.mockClear();
    act(() => lastRecognition().say("Bông hoa"));
    act(() => lastRecognition().say("đọc mẫu giúp con"));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(speechPlayerMock.play).toHaveBeenCalledWith("hồng", {
      wordSample: true,
    });
  });

  it("handles REPLAY voice command ('đọc lại') by speaking current word without marking SUBSTITUTE (Mũi B P1)", async () => {
    const recognition = await startWithFakeClock();
    speechPlayerMock.play.mockClear();
    act(() => recognition.say("đọc lại"));
    await act(async () => vi.advanceTimersByTimeAsync(100));
    expect(speechPlayerMock.play).toHaveBeenCalledWith("Bé", {
      wordSample: true,
    });
    expect(word("Bé")).not.toHaveClass("bg-red-200");
    expect(word("Bé")).not.toHaveClass(SUCCESS);
  });

  it("AUTO-READ-02: autoAdvance=false responds to voice 'sang trang', 'dừng lại' (I1 0 mic/TTS auto-run), and 'đọc tiếp'", async () => {
    setAutomationPreferences({ autoAdvance: false });
    const recognition = await startWithFakeClock();

    // Reading page 4 completely does not auto-turn when autoAdvance=false
    act(() => recognition.say("Bé mèo nhỏ đang"));
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(services.readingService.completeCurrentPage).not.toHaveBeenCalled();

    // Voice "sang trang" turns to page 5
    const recCountBeforeTurn = AutoRecognition.instances.length;
    act(() => recognition.say("sang trang"));
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(services.readingService.completeCurrentPage).toHaveBeenCalledTimes(
      1,
    );
    expect(screen.getByLabelText("Trang sách 5")).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(AutoRecognition.instances.length).toBeGreaterThan(
      recCountBeforeTurn,
    );

    // Voice "đọc tiếp" while active triggers RESUME without breaking flow
    act(() => lastRecognition().say("đọc tiếp"));
    await act(async () => vi.advanceTimersByTimeAsync(50));

    // Voice "dừng lại" pauses and obeys I1 invariant (0 mic/TTS auto-run for 120s)
    const startsBeforeStop = speechRecorderMock.start.mock.calls.length;
    speechPlayerMock.play.mockClear();
    act(() => lastRecognition().say("dừng lại"));
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(
      screen.getByRole("dialog", { name: "Bé đang nghỉ một chút" }),
    ).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(speechRecorderMock.start.mock.calls.length).toBe(startsBeforeStop);
    expect(speechPlayerMock.play).not.toHaveBeenCalled();
  });

  it("AUTO-READ-03: offline during page save keeps transcript and 'online' triggers idempotent single retry to turn page", async () => {
    const completedProgress = {
      ...pageProgressFixture,
      completed_pages: 1,
      pages: [
        {
          ...pageProgressFixture.pages[0],
          status: "COMPLETED" as const,
          completed_at: "2026-10-21T07:00:00Z",
        },
        pageProgressFixture.pages[1],
      ],
    };
    services.readingService.completeCurrentPage
      .mockRejectedValueOnce(new Error("Network offline"))
      .mockResolvedValueOnce(completedProgress);

    const user = userEvent.setup();
    renderReading("reading");
    await user.click(await screen.findByRole("button", MIC_BUTTON));

    // Page save fails while going offline -> keeps transcript & stays on page 4
    act(() => {
      lastRecognition().say("Bé mèo nhỏ đang");
    });
    await screen.findByText(/Chưa lưu được trang này/i);
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(screen.getByLabelText("Trang sách 4")).toBeInTheDocument();
    expect(services.readingService.completeCurrentPage).toHaveBeenCalledTimes(
      1,
    );

    // Come back online -> ReadingAutomationRuntime triggers single idempotent retry and turns to page 5!
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await screen.findByLabelText("Trang sách 5");
    expect(services.readingService.completeCurrentPage).toHaveBeenCalledTimes(
      2,
    );
  });

  it("AUTO-READ-01 (retryPrompt & quiz): end of last page opens retryPrompt when misread word exists, or transitions to ComprehensionQuestion when quiz exists", async () => {
    const finalProgress: ReadingSessionPageProgressDTO = {
      ...pageProgressFixture,
      current_page_id: pageFive.page_id,
      current_page_number: pageFive.page_number,
      current_index: 1,
      completed_pages: 1,
      pages: [
        {
          ...pageProgressFixture.pages[0],
          status: "COMPLETED",
          completed_at: "2026-10-21T07:00:00Z",
        },
        {
          ...pageProgressFixture.pages[1],
          status: "IN_PROGRESS",
        },
      ],
    };
    (
      services.readingService.getCurrentPage as ReturnType<typeof vi.fn>
    ).mockResolvedValue(pageFive);
    (
      services.readingService.getPageProgress as ReturnType<typeof vi.fn>
    ).mockResolvedValue(finalProgress);
    services.readingService.completeCurrentPage.mockResolvedValue({
      ...finalProgress,
      completed_pages: 2,
      pages: [
        finalProgress.pages[0],
        {
          ...finalProgress.pages[1],
          status: "COMPLETED",
          completed_at: "2026-10-21T07:01:00Z",
        },
      ],
    });

    const user = userEvent.setup();
    const { unmount } = renderReading("reading");
    await user.click(await screen.findByRole("button", MIC_BUTTON));
    // Skip "mèo" -> creates retry candidate, then read "nhỏ đang" to finish last page
    act(() => lastRecognition().say("Bé nhỏ đang"));

    await waitFor(() =>
      expect(services.readingService.completeCurrentPage).toHaveBeenCalledTimes(
        1,
      ),
    );
    expect(
      await screen.findByRole("dialog", {
        name: "Mình đọc lại những từ này nhé?",
      }),
    ).toBeInTheDocument();
    unmount();

    // Variant B: Fluent last page + comprehension question available -> transitions directly to ComprehensionQuestion
    (
      services.comprehensionService as unknown as {
        prepareQuestions: ReturnType<typeof vi.fn>;
        getQuestion: ReturnType<typeof vi.fn>;
      }
    ).prepareQuestions = vi.fn().mockResolvedValue({ total: 1 });
    (
      services.comprehensionService.getQuestion as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      question: {
        id: "80000000-0000-4000-8000-000000000001",
        type: "FACTUAL",
        prompt: "Bạn nào thích ăn cá?",
        page_revision_id: pageFive.page_revision_id,
        source_span: {
          start_word_index: 0,
          end_word_index_exclusive: 2,
          sentence_index: 0,
        },
        difficulty: 1,
        answered: false,
      },
      choices: [
        { id: "A", label: "Con mèo", value: "Con mèo" },
        { id: "B", label: "Con vịt", value: "Con vịt" },
        { id: "C", label: "Con gà", value: "Con gà" },
      ],
      position: 1,
      total: 1,
      progress_label: "Câu 1/1",
    });
    renderReading("reading");
    await user.click(await screen.findByRole("button", MIC_BUTTON));
    act(() => lastRecognition().say("Bé mèo nhỏ đang"));
    expect(
      await screen.findByText("Bạn nào thích ăn cá?", {}, { timeout: 4000 }),
    ).toBeInTheDocument();
  });
});
