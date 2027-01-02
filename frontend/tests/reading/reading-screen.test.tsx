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
import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
import { setVoicePolicyPreferences } from "@/lib/reading/session-voice-lock";
import { ServiceError } from "@/lib/api/service-error";
import type { SpeechService } from "@/lib/api/speech-service";
import * as offlineBridge from "@/lib/offline/offline-reading-bridge";
import {
  currentEdition,
  forgetEditions,
  withholdEdition,
} from "@/lib/offline/reviewed-edition";
import { AuthRuntimeContext } from "@/components/auth/auth-service-provider";
import {
  AppStoreContext,
  type AppStore,
} from "@/components/providers/app-store-provider";
import {
  clearUserCache,
  readUserCache,
  writeUserCache,
} from "@/lib/cache/user-query-cache";
import type { ReadingUiState } from "@/types/reading";
import type { WordTimedPlayOptions } from "@/hooks/use-speech-player";
import { ReadingScreen } from "@/components/reading/reading-screen";
import * as localRecognition from "@/lib/reading/local-segment-speech-recognition";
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
  TutorAction,
} from "@/types/reading";
const TEST_QUESTION_ID = "80000000-0000-4000-8000-000000000001";
let previousSpeechRecognition: PropertyDescriptor | undefined;
const {
  servicesHook,
  speechRecorderMock,
  speechPlayerMock,
  speechServiceMock,
  compareTranscriptMock,
  recorderErrorHandler,
} = vi.hoisted(() => ({
  recorderErrorHandler: {
    current: undefined as ((error: Error) => void) | undefined,
  },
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
    isPaused: false,
    resume: vi.fn(),
    play: vi.fn(),
    playWithWordTimings: vi.fn(),
    setCacheContext: vi.fn(),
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
  useSpeechRecorder: (onError?: (error: Error) => void) => {
    recorderErrorHandler.current = onError;
    return speechRecorderMock;
  },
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

// Typed, test-local responses only. The application provider still uses
// unavailable Reading/AI services; these fixtures exercise existing UI handlers.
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
function assessmentFor(
  page: ReadingPageDTO,
  statuses: readonly string[] = page.words.map(() => "CORRECT"),
) {
  return page.words.map((word, index) => ({
    word_id: word.word_id,
    status: statuses[index],
  }));
}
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
  pages: [
    {
      page_id: pageFour.page_id,
      page_revision_id: pageFour.page_revision_id,
      page_number: pageFour.page_number,
      page_order: 0,
      status: "IN_PROGRESS",
      started_at: null,
      completed_at: null,
    },
    {
      page_id: pageFive.page_id,
      page_revision_id: pageFive.page_revision_id,
      page_number: pageFive.page_number,
      page_order: 1,
      status: "PENDING",
      started_at: null,
      completed_at: null,
    },
  ],
};
const tutorAction: TutorAction = {
  action: "READ_EXAMPLE",
  action_id: "70000000-0000-4000-8000-000000000001",
  page_revision_word_id: pageFour.words[3].word_id,
  tts_text: "đang",
};
function createReadingFixtures() {
  return {
    bookService: {
      list: vi
        .fn<ReadingServices["bookService"]["list"]>()
        .mockResolvedValue([bookFixture]),
      get: vi
        .fn<ReadingServices["bookService"]["get"]>()
        .mockResolvedValue(bookFixture),
      listPages: vi
        .fn<ReadingServices["bookService"]["listPages"]>()
        .mockResolvedValue(previews),
    },
    childService: {
      list: vi
        .fn<ReadingServices["childService"]["list"]>()
        .mockResolvedValue([childFixture]),
      get: vi
        .fn<ReadingServices["childService"]["get"]>()
        .mockResolvedValue(childFixture),
      create: vi
        .fn<ReadingServices["childService"]["create"]>()
        .mockRejectedValue(new Error("Unused test write")),
      update: vi
        .fn<ReadingServices["childService"]["update"]>()
        .mockRejectedValue(new Error("Unused test write")),
      delete: vi
        .fn<ReadingServices["childService"]["delete"]>()
        .mockRejectedValue(new Error("Unused test write")),
      uploadAvatar: vi
        .fn<ReadingServices["childService"]["uploadAvatar"]>()
        .mockRejectedValue(new Error("Unused test write")),
      removeAvatar: vi
        .fn<ReadingServices["childService"]["removeAvatar"]>()
        .mockRejectedValue(new Error("Unused test write")),
    },
    comprehensionService: {
      skipQuestion: vi.fn().mockResolvedValue(undefined),
      getQuestion: vi
        .fn<ReadingServices["comprehensionService"]["getQuestion"]>()
        .mockResolvedValue({
          question: {
            id: TEST_QUESTION_ID,
            type: "FACTUAL",
            prompt: "Bé mèo nằm ở đâu?",
            page_revision_id: pageFour.page_revision_id,
            source_span: {
              start_word_index: 0,
              end_word_index_exclusive: 4,
              sentence_index: 0,
            },
            difficulty: 1,
            answered: false,
          },
          progress_label: "Câu 1",
          choices: [
            { id: "A", label: "Trên bàn", value: "Trên bàn" },
            { id: "B", label: "Bên cửa sổ", value: "Bên cửa sổ" },
          ],
        }),
      submitAnswer: vi
        .fn<ReadingServices["comprehensionService"]["submitAnswer"]>()
        .mockRejectedValue(
          new Error("Configure the answer response in its test"),
        ),
    },
    devicePermissionService: {
      getSnapshot: vi
        .fn<ReadingServices["devicePermissionService"]["getSnapshot"]>()
        .mockResolvedValue({ camera: "ready", microphone: "ready" }),
      getMicrophonePermissionState: vi.fn().mockResolvedValue("prompt"),
      watchMicrophonePermissionState: vi
        .fn()
        .mockResolvedValue(() => undefined),
      requestAccess: vi
        .fn<ReadingServices["devicePermissionService"]["requestAccess"]>()
        .mockResolvedValue({
          status: "granted",
          verified: true,
          message: "Device is available",
          mediaRecorderSupported: true,
        }),
      retry: vi
        .fn<ReadingServices["devicePermissionService"]["retry"]>()
        .mockResolvedValue("ready"),
    },
    pageMatchService: {
      retryCurrentPage: vi
        .fn<ReadingServices["pageMatchService"]["retryCurrentPage"]>()
        .mockResolvedValue(pageFour),
      selectPage: vi
        .fn<ReadingServices["pageMatchService"]["selectPage"]>()
        .mockResolvedValue(pageFive),
      prefetchPage:
        undefined as ReadingServices["pageMatchService"]["prefetchPage"],
    },
    readingService: {
      create: vi
        .fn<ReadingServices["readingService"]["create"]>()
        .mockRejectedValue(new Error("Unused test write")),
      get: vi.fn<ReadingServices["readingService"]["get"]>().mockResolvedValue({
        ...sessionSummaryFixture,
        state: "PAGE_READY",
        ended_at: null,
        duration_ms: null,
      }),
      getCurrentPage: vi
        .fn<ReadingServices["readingService"]["getCurrentPage"]>()
        .mockResolvedValue(pageFour),
      getPageProgress: vi
        .fn<ReadingServices["readingService"]["getPageProgress"]>()
        .mockResolvedValue(pageProgressFixture),
      navigateToPage: vi
        .fn<ReadingServices["readingService"]["navigateToPage"]>()
        .mockResolvedValue(pageProgressFixture),
      completeCurrentPage: vi
        .fn<ReadingServices["readingService"]["completeCurrentPage"]>()
        .mockResolvedValue({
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
      getCompletionSummary: vi
        .fn<ReadingServices["readingService"]["getCompletionSummary"]>()
        .mockResolvedValue({
          duration_minutes: 8,
          pages_explored: 2,
          practiced_words: 0,
        }),
      finish: vi.fn().mockResolvedValue({
        // Giữ nguyên dữ liệu hiện tại
      }),
      createRetryEvent: vi.fn().mockResolvedValue(undefined),
    },
    readingSocketAdapter: {
      subscribe: vi
        .fn<ReadingServices["readingSocketAdapter"]["subscribe"]>()
        .mockReturnValue(vi.fn()),
      sendControl: vi
        .fn<ReadingServices["readingSocketAdapter"]["sendControl"]>()
        .mockResolvedValue("LISTENING"),
      reconnect: vi
        .fn<ReadingServices["readingSocketAdapter"]["reconnect"]>()
        .mockResolvedValue("recovered"),
      getSafetySnapshot: vi
        .fn<ReadingServices["readingSocketAdapter"]["getSafetySnapshot"]>()
        .mockReturnValue({
          connection: "connected",
          scoring_active: false,
          evidence_valid: false,
          child_error_events: [],
        }),
    },
    tutorService: {
      requestReadExample: vi
        .fn<ReadingServices["tutorService"]["requestReadExample"]>()
        .mockResolvedValue(tutorAction),
      retryReadExample: vi
        .fn<ReadingServices["tutorService"]["retryReadExample"]>()
        .mockResolvedValue(tutorAction),
    },
  } satisfies ReadingServices;
}

let services: ReturnType<typeof createReadingFixtures>;
beforeEach(() => {
  // The baseline scenarios inject speechService.transcribe as their decoder.
  allowFixtureSpeechUpload();
  previousSpeechRecognition = Object.getOwnPropertyDescriptor(
    window,
    "SpeechRecognition",
  );
  services = createReadingFixtures();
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
  speechPlayerMock.isPaused = false;
  speechPlayerMock.resume.mockReset();
  speechPlayerMock.setCacheContext.mockReset();
  speechPlayerMock.play.mockReset().mockResolvedValue(undefined);
  speechPlayerMock.playWithWordTimings.mockReset().mockResolvedValue(undefined);
  speechPlayerMock.stop.mockReset();
  speechServiceMock.synthesize.mockReset();
  speechServiceMock.transcribe.mockReset().mockRejectedValue(
    new ServiceError({
      code: "STT_QUOTA_EXCEEDED",
      status: 503,
      message: "Dịch vụ nhận diện giọng nói đã hết lượt sử dụng.",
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
  vi.restoreAllMocks();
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
function renderReading(
  state: ReadingUiState,
  requestedSessionId = TEST_SESSION_ID,
) {
  return render(
    <ReadingScreen
      initialUiState={state}
      reconnectMode="recover"
      sessionId={requestedSessionId}
    />,
  );
}

describe("ReadingScreen presentation with typed test-local service responses", () => {
  it.each(["pause", "stop"])(
    "does not re-upload or score noise rejected on %s",
    async (boundary) => {
      class NoiseCapture
        extends localRecognition.LocalSegmentSpeechRecognition
      {
        static instances: NoiseCapture[] = [];
        private captureId = 0;
        constructor() {
          super(speechServiceMock as unknown as SpeechService);
          NoiseCapture.instances.push(this);
        }
        override start() {
          this.captureId++;
        }
        override getEpoch() {
          return this.captureId;
        }
        override async whenAudioGraphReady() {
          return true;
        }
        override stop() {
          if (boundary === "stop") this.onBackgroundNoise?.();
          this.onend?.();
        }
        override abort() {}
      }
      Object.defineProperty(window, "SpeechRecognition", {
        configurable: true,
        value: NoiseCapture,
      });
      services.readingService.getPageProgress.mockResolvedValue({
        ...pageProgressFixture,
        persisted: false,
      });
      // The recorder still returns a non-empty Blob. Re-decoding it would
      // send a confident-looking final even though the segment had no speech.
      speechServiceMock.transcribe.mockResolvedValue({
        text: "tôi rồi",
        words: [],
      });
      const user = userEvent.setup();
      renderReading("reading");
      await user.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      if (boundary === "pause") {
        await act(async () => NoiseCapture.instances[0].onBackgroundNoise?.());
        expect(screen.getByRole("button", { name: "Bé" })).toHaveAttribute(
          "data-reading-state",
          "uncertain",
        );
      }
      await user.click(
        screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
      );
      await user.click(
        await screen.findByRole("button", { name: "Lưu và dừng" }),
      );
      await waitFor(() =>
        expect(services.readingService.finish).toHaveBeenCalledOnce(),
      );
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      expect(compareTranscriptMock).not.toHaveBeenCalled();
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    },
  );
  describe("continuous passage help", () => {
    class Recognition {
      static instances: Recognition[] = [];
      onend: (() => void) | null = null;
      onresult:
        | ((event: {
            resultIndex: number;
            results: {
              isFinal: boolean;
              0: { transcript: string; confidence: number };
            }[];
          }) => void)
        | null = null;
      constructor() {
        Recognition.instances.push(this);
      }
      start() {}
      stop() {
        this.onend?.();
      }
      say(texts: string[], isFinal = true, confidence = 0.95) {
        this.onresult?.({
          resultIndex: 0,
          results: texts.map((transcript) => ({
            isFinal,
            0: { transcript, confidence },
          })),
        });
      }
    }
    beforeEach(() => {
      Recognition.instances.length = 0;
      Object.defineProperty(window, "SpeechRecognition", {
        configurable: true,
        value: Recognition,
      });
    });

    function repeatedLinePage() {
      const words: ReadingPageDTO["words"][number][] = [];
      const lines = [
        "Sáng nay trời trong và mát",
        "Bé Lan đi chợ.",
        "Ngoài sân có nắng vàng",
        "Bé Lan đi học.",
      ];
      for (const [line_index, line] of lines.entries()) {
        for (const [x, text] of line.split(" ").entries()) {
          const word_index = words.length;
          words.push({
            text,
            line_index,
            word_index,
            word_id:
              "50000000-0000-4000-8000-" +
              String(600 + word_index).padStart(12, "0"),
            bbox: [0.05 + x * 0.15, 0.05 + line_index * 0.2, 0.1, 0.05],
          });
        }
      }
      const current = { ...pageFour, words };
      vi.mocked(services.readingService.getCurrentPage).mockResolvedValue(
        current,
      );
      return current;
    }

    it.each(["live", "batch", "undecided"] as const)(
      "similar lines keep only the heard prefix in the saved assessment (%s)",
      async (mode) => {
        const current = repeatedLinePage();
        if (mode === "batch") {
          Reflect.deleteProperty(window, "SpeechRecognition");
          speechServiceMock.transcribe.mockResolvedValue({
            text: "Bé Lan đi",
            language_code: "vi",
            language_probability: 0.99,
            words: null,
          });
        }
        const user = userEvent.setup();
        renderReading("reading");
        await user.click(
          await screen.findByRole("button", {
            name: "Bé đọc với nhận diện giọng nói",
          }),
        );
        const stop = await screen.findByRole("button", {
          name: "Dừng nhận diện giọng nói",
        });
        if (mode === "batch") await user.click(stop);
        else {
          await waitFor(() =>
            expect(Recognition.instances[0]?.onresult).toBeTypeOf("function"),
          );
          const rec = Recognition.instances[0]!;
          await act(async () => rec.say(["Bé Lan đi"], false));
          expect(screen.queryByTestId("reading-line-choice")).toBeNull();
          speechRecorderMock.getIsSpeaking.mockReturnValue(true);
          await act(async () => rec.say(["Bé Lan đi"]));
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 420));
          });
          expect(screen.queryByTestId("reading-line-choice")).toBeNull();
          speechRecorderMock.getIsSpeaking.mockReturnValue(false);
        }
        const panel = await screen.findByTestId(
          "reading-line-choice",
          {},
          { timeout: 1800 },
        );
        const options = within(panel).getAllByRole("button");
        expect(options).toHaveLength(2);
        expect(options[0]).toHaveTextContent("Bé Lan đi chợ.");
        expect(options[0]).toHaveTextContent("mát");
        expect(options[1]).toHaveTextContent("Bé Lan đi học.");
        expect(options[1]).toHaveTextContent("vàng");
        // The yellow bookmark remains, but it is not the word we heard.
        expect(screen.queryByText(/Từ đang đọc/)).not.toBeInTheDocument();
        expect(
          services.readingService.completeCurrentPage,
        ).not.toHaveBeenCalled();
        if (mode !== "undecided") {
          await user.click(options[1]);
          expect(screen.queryByTestId("reading-line-choice")).toBeNull();
          if (mode === "live")
            expect(screen.getByText(/Từ đang đọc/)).toHaveTextContent("học.");
        }
        expect(speechPlayerMock.play).not.toHaveBeenCalled();
        expect(speechRecorderMock.start).toHaveBeenCalledOnce();
        await user.click(
          screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
        );
        await user.click(
          await screen.findByRole("button", { name: "Lưu và dừng" }),
        );
        await waitFor(() =>
          expect(compareTranscriptMock).toHaveBeenCalledOnce(),
        );
        const [, transcript, , details] = compareTranscriptMock.mock.calls[0]!;
        expect(transcript).toBe("Bé Lan đi");
        expect(details.initial_assessment).toEqual(
          assessmentFor(
            current,
            current.words.map((_, i) =>
              mode !== "undecided" && i >= 15 && i <= 17
                ? "CORRECT"
                : "UNCERTAIN",
            ),
          ),
        );
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      },
      15000,
    );

    it("opens the mic at the first committed page control", async () => {
      repeatedLinePage();
      let clicked = false;
      // Observe the first committed control, not a later polling interval
      // after passive effects have already had a chance to initialize it.
      const observer = new MutationObserver(() => {
        const control = screen.queryByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        });
        if (
          !(control instanceof HTMLButtonElement) ||
          control.disabled ||
          clicked
        )
          return;
        clicked = true;
        observer.disconnect();
        control.click();
      });
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["disabled"],
      });
      try {
        render(profileView(childFixture.id));
        await waitFor(() => expect(clicked).toBe(true));
        await screen.findByRole("button", {
          name: "Dừng nhận diện giọng nói",
        });
        const rec = Recognition.instances[0]!;
        expect(rec.onresult).toBeTypeOf("function");
        await act(async () => rec.say(["Bé Lan đi"]));
        const panel = await screen.findByTestId(
          "reading-line-choice",
          {},
          { timeout: 1800 },
        );
        expect(within(panel).getAllByRole("button")).toHaveLength(2);
        expect(speechPlayerMock.play).not.toHaveBeenCalled();
        expect(compareTranscriptMock).not.toHaveBeenCalled();
      } finally {
        observer.disconnect();
      }
    });

    it.each(["a new final", "a change of reader"] as const)(
      "similar lines cancel the old question on %s",
      async (reason) => {
        repeatedLinePage();
        const view = render(profileView(childFixture.id));
        const start = await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        });
        vi.useFakeTimers();
        // Verify the 300ms boundary using the same integer clock as the fake
        // intervals: a fractional monotonic origin can subtract to 299.99999999999994.
        const fakeClockOrigin = Date.now();
        vi.spyOn(performance, "now").mockImplementation(
          () => Date.now() - fakeClockOrigin,
        );
        try {
          await act(async () => fireEvent.click(start));
          const rec = Recognition.instances[0]!;
          expect(rec.onresult).toBeTypeOf("function");
          await act(async () => rec.say(["Bé Lan đi"]));

          // The line picker waits for 300 ms of quiet while the mic is live.
          await act(async () => vi.advanceTimersByTimeAsync(299));
          expect(screen.queryByTestId("reading-line-choice")).toBeNull();
          await act(async () => vi.advanceTimersByTimeAsync(1));
          const old = screen.getByTestId("reading-line-choice");

          if (reason === "a new final") {
            await act(async () => rec.say(["Bé Lan đi", "chợ"]));
          } else {
            view.rerender(profileView("sibling"));
            expect(speechRecorderMock.cancel).toHaveBeenCalled();
          }
          expect(old).not.toBeInTheDocument();
          expect(screen.queryByTestId("reading-line-choice")).toBeNull();
          expect(speechPlayerMock.play).not.toHaveBeenCalled();
          expect(compareTranscriptMock).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      },
    );

    function profileView(selectedChildId: string | null) {
      const store: AppStore = {
        selectedChildId,
        validatedSelectedChild:
          selectedChildId === childFixture.id ? childFixture : null,
        selectChild: vi.fn(),
        clearSelectedChild: vi.fn(),
        setValidatedSelectedChild: vi.fn(),
      };
      return (
        <AppStoreContext.Provider value={store}>
          <ReadingScreen
            initialUiState="reading"
            reconnectMode="recover"
            sessionId={TEST_SESSION_ID}
          />
        </AppStoreContext.Provider>
      );
    }

    it.each(["sibling", null])(
      "retires the old turn when the active profile changes to %s, including a late final result",
      async (next) => {
        const page = render(profileView(childFixture.id));
        fireEvent.click(
          await screen.findByRole("button", {
            name: "Bé đọc với nhận diện giọng nói",
          }),
        );
        await waitFor(() =>
          expect(Recognition.instances[0]?.onresult).toBeTypeOf("function"),
        );
        const recognition = Recognition.instances[0]!;
        const delayed = recognition.onresult!;
        speechRecorderMock.cancel.mockClear();
        page.rerender(profileView(childFixture.id));
        expect(speechRecorderMock.cancel).not.toHaveBeenCalled();
        expect(recognition.onresult).toBe(delayed);
        page.rerender(profileView(next));
        expect(speechRecorderMock.cancel).toHaveBeenCalled();
        expect(recognition.onresult).toBeNull();
        expect(recognition.onend).toBeNull();
        await act(async () =>
          delayed({
            resultIndex: 0,
            results: [
              { isFinal: true, 0: { transcript: "Bé mèo", confidence: 0.99 } },
            ],
          }),
        );
        page.rerender(profileView(childFixture.id));
        expect(
          screen.getByText("Hồ sơ đã thay đổi. Hãy chọn lại."),
        ).toBeVisible();
        expect(screen.getByRole("link", { name: "Chọn bé" })).toHaveAttribute(
          "href",
          "/dashboard",
        );
        expect(Recognition.instances).toHaveLength(1);
        expect(compareTranscriptMock).not.toHaveBeenCalled();
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      },
    );

    it("protects a directly opened session when the first selected profile is a different reader", async () => {
      const page = render(profileView(null));
      fireEvent.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      await waitFor(() =>
        expect(Recognition.instances[0]?.onresult).toBeTypeOf("function"),
      );
      const recognition = Recognition.instances[0]!;
      speechRecorderMock.cancel.mockClear();
      page.rerender(profileView("sibling"));
      expect(speechRecorderMock.cancel).toHaveBeenCalled();
      expect(recognition.onresult).toBeNull();
      expect(
        screen.getByText("Hồ sơ đã thay đổi. Hãy chọn lại."),
      ).toBeVisible();
      expect(compareTranscriptMock).not.toHaveBeenCalled();
    });

    it("allows initial child hydration without reopening, then cancels a pending mic start on an actual change", async () => {
      let finish!: () => void;
      speechRecorderMock.start.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      const page = render(profileView(null));
      const button = await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      });
      page.rerender(profileView(childFixture.id));
      expect(button).toBeInTheDocument();
      fireEvent.click(button);
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      page.rerender(profileView("sibling"));
      speechRecorderMock.cancel.mockClear();
      await act(async () => finish());
      expect(Recognition.instances).toHaveLength(0);
      expect(speechRecorderMock.cancel).toHaveBeenCalled();
      expect(compareTranscriptMock).not.toHaveBeenCalled();
    });

    it.each(["after", "before", "failed"] as const)(
      "keeps manual sample evidence in order when played %s the child's reading",
      async (mode) => {
        const user = userEvent.setup();
        renderReading("reading");
        const start = await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        });
        if (mode === "failed")
          speechPlayerMock.play.mockRejectedValueOnce(
            new Error("audio unavailable"),
          );
        if (mode === "after") {
          await user.click(start);
          await act(async () => Recognition.instances[0].say(["Bé mèo"]));
        }
        await user.click(await screen.findByRole("button", { name: "Bé" }));
        await waitFor(() =>
          expect(speechPlayerMock.play).toHaveBeenCalledWith("Bé", {
            wordSample: true,
          }),
        );
        if (mode !== "after")
          await user.click(
            await screen.findByRole("button", {
              name: "Bé đọc với nhận diện giọng nói",
            }),
          );
        await waitFor(() =>
          expect(Recognition.instances.length).toBeGreaterThan(
            mode === "after" ? 1 : 0,
          ),
        );
        await act(async () =>
          Recognition.instances
            .at(-1)!
            .say([mode === "after" ? "nhỏ đang" : "Bé mèo nhỏ đang"]),
        );
        await user.click(
          screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
        );
        await user.click(
          await screen.findByRole("button", { name: "Lưu và dừng" }),
        );
        await waitFor(() =>
          expect(compareTranscriptMock).toHaveBeenCalledOnce(),
        );
        const saved = compareTranscriptMock.mock.calls[0][3].initial_assessment;
        expect(saved[0]).toEqual({
          word_id: pageFour.words[0].word_id,
          ...(mode === "before"
            ? { status: "UNCERTAIN", assisted: true }
            : { status: "CORRECT" }),
        });
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      },
    );

    it("retains preceding read words, models the next word, resumes and excludes a repeated help command from first-pass scoring", async () => {
      const user = userEvent.setup();
      renderReading("reading");
      await user.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      const first = Recognition.instances[0];
      act(() => first.say(["con không biết"], false));
      expect(speechPlayerMock.play).not.toHaveBeenCalled();
      act(() => first.say(["Bé mèo", "Con không biết đọc từ này ạ."]));
      await waitFor(() => expect(Recognition.instances).toHaveLength(2));
      expect(speechPlayerMock.play.mock.calls).toEqual([
        ["nhỏ", { wordSample: true }],
      ]);
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      // Policy change (automatic reading flow): a repeated request is not
      // ignored any more. The help ladder steps up to a slower model of the same
      // word, and the command itself is still never scored as reading.
      await act(async () => Recognition.instances[1].say(["con không biết"]));
      await waitFor(() =>
        expect(speechPlayerMock.play.mock.calls).toEqual([
          ["nhỏ", { wordSample: true }],
          ["nhỏ", { wordSample: true }],
        ]),
      );
      await waitFor(() => expect(Recognition.instances).toHaveLength(3));
      await user.click(
        screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
      );
      await user.click(
        await screen.findByRole("button", { name: "Lưu và dừng" }),
      );
      await waitFor(() => expect(compareTranscriptMock).toHaveBeenCalledOnce());
      expect(compareTranscriptMock.mock.calls[0][1]).toBe("Bé mèo");
      expect(compareTranscriptMock.mock.calls[0][3].initial_assessment).toEqual(
        assessmentFor(pageFour, [
          "CORRECT",
          "CORRECT",
          "UNCERTAIN",
          "UNCERTAIN",
        ]),
      );
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    });

    it("reads the same phrase as passage text when it is expected", async () => {
      const words = ["Con", "không", "biết", "bay"];
      services.readingService.getCurrentPage.mockResolvedValue({
        ...pageFour,
        words: pageFour.words.map((word, index) => ({
          ...word,
          text: words[index],
        })),
      });
      const user = userEvent.setup();
      renderReading("reading");
      await user.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      act(() => Recognition.instances[0].say(["Con không biết"]));
      expect(speechPlayerMock.play).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "biết" })).toHaveClass(
        "bg-success-surface",
      );
      expect(speechRecorderMock.stop).not.toHaveBeenCalled();
    });

    it("replays the interrupted silence cue instead of modeling the next word or opening capture", async () => {
      await act(async () => {
        renderReading("reading");
      });
      const start = await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      });
      speechPlayerMock.play.mockRejectedValueOnce(
        Object.assign(new Error("cue stopped"), {
          name: "PartialPlaybackError",
        }),
      );
      vi.useFakeTimers();
      try {
        await act(async () => fireEvent.click(start));
        act(() => Recognition.instances[0].say(["Bé mèo"]));
        await act(async () => vi.advanceTimersByTimeAsync(10_000));
        expect(speechPlayerMock.play).toHaveBeenCalledExactlyOnceWith(
          expect.stringMatching(/thong thả/),
          { coaching: true },
        );
        // The recovery UI is a lazy chunk and can be the first tutor panel of the session.
        await act(async () => {
          await vi.dynamicImportSettled();
        });
        const replay = screen.getByRole("button", { name: "Nghe lại" });
        await act(async () => fireEvent.click(replay));
        await act(async () => vi.advanceTimersByTimeAsync(15_000));
        expect(speechPlayerMock.play).toHaveBeenCalledTimes(2);
        expect(speechPlayerMock.play.mock.calls[1]).toEqual(
          speechPlayerMock.play.mock.calls[0],
        );
        expect(speechRecorderMock.start).toHaveBeenCalledOnce();
        expect(Recognition.instances).toHaveLength(1);
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
        expect(compareTranscriptMock).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("waits at the last page after interrupted praise until the child explicitly finishes", async () => {
      const last: ReadingSessionPageProgressDTO = {
        ...pageProgressFixture,
        end_page_id: pageFour.page_id,
        end_page_number: pageFour.page_number,
        total_pages: 1,
        pages: [pageProgressFixture.pages[0]],
      };
      services.readingService.getPageProgress.mockResolvedValue(last);
      services.readingService.completeCurrentPage.mockResolvedValue({
        ...last,
        completed_pages: 1,
        pages: [{ ...last.pages[0], status: "COMPLETED" }],
      });
      const user = userEvent.setup();
      renderReading("reading");
      await user.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      speechPlayerMock.play.mockRejectedValueOnce(
        Object.assign(new Error("praise stopped"), {
          name: "PartialPlaybackError",
        }),
      );
      await act(async () => Recognition.instances[0].say(["Bé mèo nhỏ đang"]));
      await waitFor(() =>
        expect(
          services.readingService.completeCurrentPage,
        ).toHaveBeenCalledOnce(),
      );
      await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalledOnce());
      expect(compareTranscriptMock).not.toHaveBeenCalled();
      const replay = await screen.findByRole("button", { name: "Nghe lại" });
      await user.click(replay);
      await waitFor(() =>
        expect(speechPlayerMock.play).toHaveBeenCalledTimes(2),
      );
      expect(speechPlayerMock.play.mock.calls[1]).toEqual(
        speechPlayerMock.play.mock.calls[0],
      );
      expect(compareTranscriptMock).not.toHaveBeenCalled();
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      expect(
        services.readingService.completeCurrentPage,
      ).toHaveBeenCalledOnce();
      await user.click(
        screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
      );
      await user.click(
        await screen.findByRole("button", { name: "Lưu và dừng" }),
      );
      await waitFor(() => expect(compareTranscriptMock).toHaveBeenCalledOnce());
      expect(
        services.readingService.completeCurrentPage,
      ).toHaveBeenCalledOnce();
    });

    it("keeps the last confirmed browser words and reminds without revealing the next word", async () => {
      // The page's passive effect creates the alignment engine. Flush loading
      // before installing the fake clock or starting a capture of that engine.
      await act(async () => {
        renderReading("reading");
      });
      const start = await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      });
      vi.useFakeTimers();
      try {
        await act(async () => fireEvent.click(start));
        act(() => Recognition.instances[0].say(["Bé mèo"]));
        for (const name of ["Bé", "mèo"]) {
          expect(screen.getByRole("button", { name })).toHaveClass(
            "bg-success-surface",
          );
        }
        await act(async () => vi.advanceTimersByTimeAsync(10_000));
        expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
        expect(speechPlayerMock.play).toHaveBeenCalledExactlyOnceWith(
          expect.stringMatching(/thong thả/),
          { coaching: true },
        );
        expect(speechPlayerMock.play.mock.calls[0][0]).not.toContain("nhỏ");
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("offers a break after a single silence reminder without a failed attempt", async () => {
      await act(async () => {
        renderReading("reading");
      });
      const start = await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      });
      speechRecorderMock.stop.mockResolvedValue(null);
      vi.useFakeTimers();
      try {
        await act(async () => fireEvent.click(start));
        await act(async () => vi.advanceTimersByTimeAsync(8999));
        expect(speechPlayerMock.play).not.toHaveBeenCalled();
        await act(async () => vi.advanceTimersByTimeAsync(250));
        expect(speechPlayerMock.play).toHaveBeenCalledExactlyOnceWith(
          expect.stringMatching(/thong thả/),
          { coaching: true },
        );
        await act(async () => vi.advanceTimersByTimeAsync(45000));
        expect(speechPlayerMock.play).toHaveBeenCalledTimes(1);
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
        expect(screen.getByTestId("reading-tutor-choices")).toHaveTextContent(
          "Nghe mẫu",
        );
        expect(
          screen.queryByRole("button", { name: "Dừng nhận diện giọng nói" }),
        ).toBeNull();
        expect(compareTranscriptMock).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps an unrecognized page recording on the device even when the server is reachable", async () => {
      setVoicePolicyPreferences({ providerMode: "local_only" });
      Reflect.deleteProperty(window, "SpeechRecognition");
      const user = userEvent.setup();
      await act(async () => {
        renderReading("reading");
      });
      await user.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledOnce(),
      );
      await user.click(
        screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
      );
      await user.click(
        await screen.findByRole("button", { name: "Lưu và dừng" }),
      );
      await waitFor(() => expect(speechRecorderMock.stop).toHaveBeenCalled());
      await waitFor(() =>
        expect(services.readingService.finish).toHaveBeenCalled(),
      );
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      expect(compareTranscriptMock).not.toHaveBeenCalled();
    });

    it("keeps the printed ngọn out of live and batch decoding when the recording says ngon", async () => {
      Reflect.deleteProperty(window, "SpeechRecognition");
      const resolve = vi.spyOn(
        localRecognition,
        "resolveLocalFirstSpeechRecognitionConstructor",
      );
      const texts = ["Bé", "leo", "ngọn", "đồi"];
      const page = {
        ...pageFour,
        words: pageFour.words.map((w, i) => ({ ...w, text: texts[i] })),
      };
      vi.mocked(services.readingService.getCurrentPage).mockResolvedValue(page);
      speechServiceMock.transcribe.mockImplementation(
        async (_blob, options) => ({
          text: options?.keyterms?.includes("ngọn")
            ? "Bé leo ngọn đồi"
            : "Bé leo ngon đồi",
          language_code: "vi",
          words: null,
        }),
      );
      const user = userEvent.setup();
      await act(async () => {
        renderReading("reading");
      });
      await user.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledOnce(),
      );
      await waitFor(() => expect(resolve).toHaveBeenCalled());
      const contexts = resolve.mock.calls.map((args) => args[2]?.());
      expect
        .soft(contexts.some((ctx) => ctx?.pageId === page.page_id))
        .toBe(true);
      for (const context of contexts)
        expect.soft(context?.keyterms).toBeUndefined();
      await user.click(
        screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
      );
      await user.click(
        await screen.findByRole("button", { name: "Lưu và dừng" }),
      );
      await waitFor(() => expect(compareTranscriptMock).toHaveBeenCalledOnce());
      expect(speechServiceMock.transcribe).toHaveBeenCalledOnce();
      expect
        .soft(speechServiceMock.transcribe.mock.calls[0][1]?.keyterms)
        .toBeUndefined();
      expect
        .soft(compareTranscriptMock.mock.calls[0][1])
        .toBe("Bé leo ngon đồi");
      const saved = compareTranscriptMock.mock.calls[0][3].initial_assessment;
      expect
        .soft(saved)
        .toEqual(
          assessmentFor(page, ["CORRECT", "CORRECT", "UNCERTAIN", "CORRECT"]),
        );
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    });

    it("waits for a delayed recorder-only correction and follows the next word without a stale reminder", async () => {
      Reflect.deleteProperty(window, "SpeechRecognition");
      speechRecorderMock.getStream.mockReturnValue({
        getAudioTracks: () => [{ readyState: "live" }],
      });
      speechServiceMock.transcribe.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return { text: "Bé mèo", language_code: "vi", words: null };
      });
      await act(async () => {
        renderReading("reading");
      });
      const start = await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      });
      vi.useFakeTimers();
      try {
        await act(async () => fireEvent.click(start));
        await act(async () => vi.advanceTimersByTimeAsync(10500));
        expect(speechServiceMock.transcribe).toHaveBeenCalledOnce();
        expect(speechPlayerMock.play).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "mèo" })).toHaveClass(
          "bg-success-surface",
        );
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
        speechServiceMock.transcribe.mockResolvedValueOnce({
          text: "Con không biết đọc.",
          language_code: "vi",
          words: null,
        });
        await act(async () => vi.advanceTimersByTimeAsync(10600));
        expect(speechPlayerMock.play).toHaveBeenCalledExactlyOnceWith("nhỏ", {
          wordSample: true,
        });
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("filters an exact recorder-only help request before reporting and accepts the child's next utterance", async () => {
      Reflect.deleteProperty(window, "SpeechRecognition");
      speechRecorderMock.getStream.mockReturnValue({
        getAudioTracks: () => [{ readyState: "live" }],
      });
      speechServiceMock.transcribe
        .mockResolvedValueOnce({
          text: "Con không biết đọc.",
          language_code: "vie",
          words: null,
        })
        .mockResolvedValueOnce({
          text: "Bé mèo nhỏ đang",
          language_code: "vie",
          words: null,
        });
      // Flush the page effect that initializes alignment before starting the
      // recorder or arming the silence timer against that engine.
      await act(async () => {
        renderReading("reading");
      });
      const start = await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      });
      vi.useFakeTimers();
      try {
        await act(async () => fireEvent.click(start));
        await act(async () => vi.advanceTimersByTimeAsync(10_000));
      } finally {
        vi.useRealTimers();
      }
      expect(speechServiceMock.transcribe).toHaveBeenCalledOnce();
      expect(speechPlayerMock.play).toHaveBeenCalledWith("Bé", {
        wordSample: true,
      });
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
      const user = userEvent.setup();
      await user.click(
        screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
      );
      await user.click(
        await screen.findByRole("button", { name: "Lưu và dừng" }),
      );
      await waitFor(() => expect(compareTranscriptMock).toHaveBeenCalledOnce());
      expect(compareTranscriptMock.mock.calls[0][1]).toBe("Bé mèo nhỏ đang");
      const rest = assessmentFor(pageFour, [
        "UNCERTAIN",
        "CORRECT",
        "CORRECT",
        "CORRECT",
      ]);
      expect(compareTranscriptMock.mock.calls[0][3].initial_assessment).toEqual(
        [{ ...rest[0], assisted: true }, ...rest.slice(1)],
      );
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    });
  });
  it("recovers from a live recorder failure without a false transcript or stale listening indicator", async () => {
    const user = userEvent.setup();
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    await screen.findByRole("button", { name: "Dừng nhận diện giọng nói" });
    act(() =>
      recorderErrorHandler.current?.(new Error("Microphone disconnected")),
    );
    await screen.findByRole("dialog", { name: "Mình chưa nghe thấy giọng bé" });
    expect(
      screen.queryByRole("button", { name: "Dừng nhận diện giọng nói" }),
    ).not.toBeInTheDocument();
    expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
    expect(compareTranscriptMock).not.toHaveBeenCalled();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Thử lại" }));
    await screen.findByRole("button", { name: "Dừng nhận diện giọng nói" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
  });
  it("restores a saved initial error and retry counter after refresh without opening the microphone", async () => {
    const getPracticeState = vi.fn().mockResolvedValue({
      session_id: TEST_SESSION_ID,
      legacy_evidence_present: false,
      pages: [
        {
          page_id: pageFour.page_id,
          page_revision_id: pageFour.page_revision_id,
          page_number: 4,
          transcript: "Bé chó nhỏ đang",
          initial_assessment: pageFour.words.map((word, index) => ({
            word_id: word.word_id,
            word_index: word.word_index,
            text: word.text,
            status: index === 1 ? "MISPRONUNCIATION" : "CORRECT",
          })),
        },
      ],
      words: [
        {
          page_id: pageFour.page_id,
          page_revision_id: pageFour.page_revision_id,
          word_id: pageFour.words[1].word_id,
          retry_attempt_count: 2,
          incorrect_retry_count: 2,
          resolution_status: "RETRYING",
        },
      ],
    });
    Object.assign(services.readingService, { getPracticeState });
    speechServiceMock.transcribe.mockResolvedValue({
      text: "chó",
      language_code: "vi",
      language_probability: 0.98,
      words: [],
    });
    const user = userEvent.setup();
    renderReading("ready");
    await screen.findByRole("button", { name: "Đồng ý, đọc lại" });
    expect(speechRecorderMock.prepare).not.toHaveBeenCalled();
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
    expect(compareTranscriptMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Đồng ý, đọc lại" }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledOnce(),
    );
    await user.click(
      await screen.findByRole("button", { name: "Dừng nhận diện giọng nói" }),
    );
    await waitFor(() =>
      expect(services.readingService.createRetryEvent).toHaveBeenCalledOnce(),
    );
    expect(services.readingService.createRetryEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "FAILED",
        wordId: pageFour.words[1].word_id,
        metadata: expect.objectContaining({
          retry_attempt: 3,
          incorrect_retry_count: 3,
          resolution_status: "UNRESOLVED",
        }),
      }),
    );
    expect(services.readingService.finish).not.toHaveBeenCalled();
    await user.click(await screen.findByRole("button", { name: "Đọc tiếp" }));
    await screen.findByText(/Đúng 3\/4 từ/, {}, { timeout: 5000 });
    expect(screen.getByText("75%")).toBeInTheDocument();
    expect(compareTranscriptMock).not.toHaveBeenCalled();
  });
  it("provides one stop action for a whole-word spelling fallback without starting a duplicate sample", async () => {
    const user = userEvent.setup();
    const old = Promise.withResolvers<void>();
    speechPlayerMock.play.mockReturnValueOnce(old.promise);
    services.readingService.getCurrentPage.mockResolvedValue({
      ...pageFour,
      text: "12 mèo nhỏ đang",
      words: pageFour.words.map((w, i) => (i === 0 ? { ...w, text: "12" } : w)),
    });
    renderReading("reading");
    const spell = await screen.findByRole("button", { name: "Nghe đánh vần" });
    await user.click(spell);
    await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalledOnce());
    const stop = await screen.findByRole("button", { name: "Dừng phát" });
    expect(screen.queryByRole("button", { name: "Nghe từ" })).toBeNull();
    await user.click(spell);
    await user.click(screen.getByRole("button", { name: "12" }));
    expect(speechPlayerMock.play).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Dừng phát" })).toBe(stop);
    speechPlayerMock.stop.mockClear();
    await user.click(stop);
    expect(speechPlayerMock.stop).toHaveBeenCalled();
    expect(speechPlayerMock.play).toHaveBeenCalledOnce();
    await act(async () => old.resolve());
    expect(
      await screen.findByRole("button", { name: "Nghe từ" }),
    ).toBeEnabled();
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
  });
  it.each(["SGK", "trng", "k9", "hòá"])(
    "keeps a direct tap on %s silent and leaves the next real word playable",
    async (text) => {
      const user = userEvent.setup();
      services.readingService.getCurrentPage.mockResolvedValue({
        ...pageFour,
        text: text + " mèo nhỏ đang",
        words: pageFour.words.map((word, i) =>
          i === 0 ? { ...word, text } : word,
        ),
      });
      renderReading("reading");
      await user.click(await screen.findByRole("button", { name: text }));
      expect(speechPlayerMock.play).not.toHaveBeenCalled();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      // Unreadable text must not wait for the audio and glossary bundle.
      expect(screen.getByTestId("phonics-lesson-unsupported")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Nghe từ" })).toBeNull();
      await user.click(screen.getByRole("button", { name: "mèo" }));
      await waitFor(() =>
        expect(speechPlayerMock.play).toHaveBeenCalledExactlyOnceWith("mèo", {
          wordSample: true,
        }),
      );
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    },
  );

  it("keeps the newer single-word sample active after an older word is canceled", async () => {
    const user = userEvent.setup();
    let cancelFirst!: (error: Error) => void;
    let finishSecond!: () => void;
    const first = new Promise<void>((_resolve, reject) => {
      cancelFirst = reject;
    });
    const second = new Promise<void>((resolve) => {
      finishSecond = resolve;
    });
    speechPlayerMock.play
      .mockImplementationOnce(() => {
        speechPlayerMock.isPlaying = true;
        return first;
      })
      .mockImplementationOnce(() => {
        speechPlayerMock.isPlaying = true;
        return second;
      });
    speechPlayerMock.stop.mockImplementation(() => {
      speechPlayerMock.isPlaying = false;
      cancelFirst(new DOMException("Stopped", "AbortError"));
    });
    renderReading("reading");
    await user.click(await screen.findByRole("button", { name: /^Bé$/ }));
    await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalledOnce());
    await user.click(screen.getByRole("button", { name: /^mèo$/ }));
    await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Đọc mẫu từ")).toBeInTheDocument();
    expect(screen.queryByText("Đọc mẫu cả đoạn:")).not.toBeInTheDocument();
    await act(async () => finishSecond());
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
  });

  it("retains only the last finished page sample across first mic start and never resubmits its echo", async () => {
    const user = userEvent.setup();
    const stopForListening = vi.fn();
    const matchesRecentRecording = vi.fn(async () => true);
    Object.assign(speechPlayerMock, {
      stopForListening,
      matchesRecentRecording,
    });
    try {
      renderReading("reading");
      const sample = await screen.findByRole("button", {
        name: "Nghe đọc mẫu cả trang",
      });
      await user.click(sample);
      await waitFor(() =>
        expect(speechPlayerMock.playWithWordTimings).toHaveBeenCalledOnce(),
      );
      await waitFor(() => expect(sample).toBeEnabled());
      const staleStops = speechPlayerMock.stop.mock.calls.length;
      await user.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledOnce(),
      );
      expect.soft(stopForListening).toHaveBeenCalledOnce();
      expect.soft(speechPlayerMock.stop).toHaveBeenCalledTimes(staleStops);
      await user.click(
        await screen.findByRole("button", { name: "Dừng nhận diện giọng nói" }),
      );
      await waitFor(() =>
        expect(speechRecorderMock.stop).toHaveBeenCalledOnce(),
      );
      await waitFor(() =>
        expect(matchesRecentRecording).toHaveBeenCalledWith(expect.any(Blob)),
      );
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      expect(compareTranscriptMock).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(speechPlayerMock, "stopForListening");
      Reflect.deleteProperty(speechPlayerMock, "matchesRecentRecording");
    }
  });

  it("tags a page fallback for acoustic matching without treating the sentence as a word", async () => {
    const user = userEvent.setup();
    speechPlayerMock.playWithWordTimings.mockImplementationOnce(
      async (_words, _opts, fallback) => fallback(),
    );
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", { name: "Nghe đọc mẫu cả trang" }),
    );
    await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalledOnce());
    const [text, options] = speechPlayerMock.play.mock.calls[0];
    expect(text).toContain(" ");
    expect(options.utteranceKind).toBe("page_sample");
    expect(options.wordSample).not.toBe(true);
  });

  it("releases the page sample controls after playback with an idle microphone", async () => {
    const user = userEvent.setup();
    renderReading("reading");
    const listen = await screen.findByRole("button", {
      name: "Nghe đọc mẫu cả trang",
    });

    await user.click(listen);

    await waitFor(() =>
      expect(speechPlayerMock.playWithWordTimings).toHaveBeenCalledOnce(),
    );
    await waitFor(() => expect(listen).toBeEnabled());
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
  });

  it.each(["Nghe đọc mẫu cả trang", "Bé", "Nghe đánh vần"] as const)(
    "keeps capture off after an involuntary pause and restarts only %s from the beginning on request",
    async (button) => {
      const user = userEvent.setup();
      const start = vi.fn();
      class Recognition {
        onresult = null;
        onerror = null;
        onend: (() => void) | null = null;
        start = start;
        stop() {
          this.onend?.();
        }
      }
      Object.defineProperty(window, "SpeechRecognition", {
        configurable: true,
        value: Recognition,
      });
      renderReading("reading");
      await user.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      await waitFor(() => expect(start).toHaveBeenCalledOnce());
      // This tap explicitly started both the local recognition and recorder.
      // No additional capture may be created by playback error or replay.
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      speechRecorderMock.start.mockClear();
      speechRecorderMock.cancel.mockClear();
      const play =
        button === "Nghe đọc mẫu cả trang"
          ? speechPlayerMock.playWithWordTimings
          : speechPlayerMock.play;
      play.mockClear();
      play.mockRejectedValueOnce(
        Object.assign(new Error("test only"), { name: "PartialPlaybackError" }),
      );
      await user.click(await screen.findByRole("button", { name: button }));
      const replay = await screen.findByRole("button", { name: "Nghe lại" });
      expect(screen.getByText(/Âm thanh bị gián đoạn/)).toBeVisible();
      expect(play).toHaveBeenCalledOnce();
      expect(start).toHaveBeenCalledOnce();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
        retainStream: false,
      });
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      await user.click(replay);
      await waitFor(() => expect(play.mock.calls.length).toBeGreaterThan(1));
      expect(play.mock.calls[1][0]).toEqual(play.mock.calls[0][0]);
      expect(screen.queryByText(/Âm thanh bị gián đoạn/)).toBeNull();
      expect(start).toHaveBeenCalledOnce();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
    },
  );

  it("shows a recoverable page sample failure without automatically starting the microphone", async () => {
    const user = userEvent.setup();
    speechPlayerMock.playWithWordTimings.mockRejectedValueOnce(
      new Error("All TTS providers unavailable"),
    );
    speechRecorderMock.start.mockRejectedValueOnce(
      new Error("Microphone permission denied"),
    );
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", {
        name: "Nghe đọc mẫu cả trang",
      }),
    );
    expect(
      await screen.findByText(
        "Mình chưa phát được âm thanh. Bé vẫn có thể nhìn chữ và đọc tiếp nhé.",
      ),
    ).toBeVisible();
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
    expect(compareTranscriptMock).not.toHaveBeenCalled();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Đọc tiếp" }));
    expect(
      await screen.findByRole("button", { name: "Nghe đọc mẫu cả trang" }),
    ).toBeEnabled();
  });

  it("cancels a page sample on navigation and ignores every stale sample callback", async () => {
    const user = userEvent.setup();
    let callbacks!: WordTimedPlayOptions;
    let cancel!: (error: Error) => void;
    const playback = new Promise<void>((_resolve, reject) => {
      cancel = reject;
    });
    speechPlayerMock.playWithWordTimings.mockImplementationOnce(
      (_words, options: WordTimedPlayOptions) => {
        callbacks = options;
        speechPlayerMock.isPlaying = true;
        options.onWordChange?.(1);
        return playback;
      },
    );
    speechPlayerMock.stop.mockImplementation(() => {
      speechPlayerMock.isPlaying = false;
      cancel(new DOMException("Stopped", "AbortError"));
    });
    services.readingService.getCurrentPage
      .mockResolvedValueOnce(pageFour)
      .mockResolvedValue(pageFive);
    services.readingService.navigateToPage.mockResolvedValue({
      ...pageProgressFixture,
      current_page_id: pageFive.page_id,
      current_page_number: 5,
      current_index: 1,
    });
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", {
        name: "Nghe đọc mẫu cả trang",
      }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Trang tiếp theo" }),
      ).toBeEnabled(),
    );
    await user.click(screen.getByRole("button", { name: "Trang tiếp theo" }));
    await screen.findByLabelText("Trang sách 5");
    const firstWord = document.querySelector(
      `[data-word-id="${pageFive.words[0].word_id}"]`,
    );
    const previousClass = firstWord?.className;
    act(() => {
      callbacks.onPlay?.();
      callbacks.onWordChange?.(2);
      callbacks.onEnded?.();
    });
    expect(firstWord?.className).toBe(previousClass);
    expect(speechPlayerMock.stop).toHaveBeenCalled();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    expect(compareTranscriptMock).not.toHaveBeenCalled();
  });

  it.each([
    [false, "Bé chó nhỏ đang", "Bé mèo nhỏ đang", true],
    [false, "Bé mèo nhỏ đang", "Bé chó nhỏ đang", false],
    [true, "Bé chó nhỏ đang", "Bé mèo nhỏ đang", true],
    [true, "Bé mèo nhỏ đang", "Bé chó nhỏ đang", false],
  ] as const)(
    "keeps report and retry on the same final source (auto-page=%s, browser=%s)",
    async (autoPage, browserText, providerText, needsRetry) => {
      class Recognition {
        static instances: Recognition[] = [];
        onresult:
          | ((event: {
              resultIndex: number;
              results: Array<{ isFinal: boolean; 0: { transcript: string } }>;
            }) => void)
          | null = null;
        onend: (() => void) | null = null;
        constructor() {
          Recognition.instances.push(this);
        }
        start() {}
        stop() {
          this.onend?.();
        }
      }
      Object.defineProperty(window, "SpeechRecognition", {
        configurable: true,
        value: Recognition,
      });
      services.readingService.getPageProgress.mockResolvedValue({
        ...pageProgressFixture,
        persisted: autoPage,
      });
      speechServiceMock.transcribe.mockResolvedValue({
        text: providerText,
        language_code: "vi",
        words: [{ text: "provider-only-timing", start: 0, end: 1 }],
      });
      const user = userEvent.setup();
      renderReading("reading");
      await user.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      await waitFor(() => expect(Recognition.instances).toHaveLength(1));
      act(() =>
        Recognition.instances[0].onresult?.({
          resultIndex: 0,
          results: [{ isFinal: true, 0: { transcript: browserText } }],
        }),
      );
      if (autoPage) {
        await screen.findByLabelText("Trang sách 5");
        // The next page opens a fresh mic, but the child finishes without
        // speaking there. Only the confirmed first-page words were read.
        await waitFor(() => expect(Recognition.instances).toHaveLength(2));
        speechRecorderMock.stop.mockResolvedValueOnce(null);
        expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      }
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
        ).toBeEnabled(),
      );
      await user.click(
        screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
      );
      await user.click(
        await screen.findByRole("button", { name: "Lưu và dừng" }),
      );
      await waitFor(() =>
        expect(compareTranscriptMock).toHaveBeenCalledWith(
          TEST_SESSION_ID,
          browserText,
          [],
          {
            page_id: pageFour.page_id,
            page_revision_id: pageFour.page_revision_id,
            initial_assessment: assessmentFor(pageFour, [
              "CORRECT",
              needsRetry ? "MISPRONUNCIATION" : "CORRECT",
              "CORRECT",
              "CORRECT",
            ]),
          },
        ),
      );
      if (needsRetry) {
        expect(
          await screen.findByRole("button", { name: "Đồng ý, đọc lại" }),
        ).toBeInTheDocument();
        expect(screen.getByText(/Bé còn 1 từ cần đọc lại/)).toBeInTheDocument();
        expect(services.readingService.finish).not.toHaveBeenCalled();
      } else {
        await waitFor(() =>
          expect(services.readingService.finish).toHaveBeenCalledOnce(),
        );
        expect(
          screen.queryByRole("button", { name: "Đồng ý, đọc lại" }),
        ).not.toBeInTheDocument();
      }
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    },
  );

  it.each(["played", "failed"] as const)(
    "releases a prepared microphone before voice preview: %s",
    async (outcome) => {
      let settlePreview: () => void = () => undefined;
      const playback = new Promise<void>((resolve, reject) => {
        settlePreview = () =>
          outcome === "played"
            ? resolve()
            : reject(new Error("Preview unavailable"));
      });
      let captureReleasedBeforePlayback = false;
      speechPlayerMock.playWithWordTimings.mockImplementationOnce(() => {
        captureReleasedBeforePlayback =
          speechRecorderMock.cancel.mock.calls.length === 1 &&
          speechRecorderMock.start.mock.calls.length === 0;
        return playback;
      });

      const user = userEvent.setup();
      renderReading("reading");
      await user.click(
        await screen.findByRole("button", { name: "Giọng đọc" }),
      );
      // The trigger is ready before the on-demand voice dialog. Isolate
      // microphone release by the preview from any cleanup during opening.
      const preview = await screen.findByRole(
        "button",
        { name: "Nghe thử" },
        { timeout: 5_000 },
      );
      speechRecorderMock.cancel.mockClear();
      await user.click(preview);
      await waitFor(() =>
        expect(speechPlayerMock.playWithWordTimings).toHaveBeenCalledOnce(),
      );
      expect(captureReleasedBeforePlayback).toBe(true);
      expect(speechRecorderMock.cancel).toHaveBeenCalledOnce();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      await act(async () => settlePreview());
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      expect(compareTranscriptMock).not.toHaveBeenCalled();
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    },
  );

  it.each([
    [false, false],
    [true, false],
    [true, true],
  ])(
    "keeps browser final speech page-scoped without duplicate alignment (duplicate %s, timed %s)",
    async (duplicate, timed) => {
      class FakeSpeechRecognition {
        static instances: FakeSpeechRecognition[] = [];
        onresult:
          | ((event: {
              resultIndex: number;
              results: Array<{
                isFinal: boolean;
                0: { transcript: string };
              }>;
            }) => void)
          | null = null;
        onerror: ((event: { error?: string }) => void) | null = null;
        onend: (() => void) | null = null;
        continuous = false;
        interimResults = false;
        lang = "";
        maxAlternatives = 1;

        constructor() {
          FakeSpeechRecognition.instances.push(this);
        }

        start() {}
        stop() {
          this.onend?.();
        }
      }

      Object.defineProperty(window, "SpeechRecognition", {
        configurable: true,
        value: FakeSpeechRecognition,
      });

      const user = userEvent.setup();
      renderReading("ready");
      await user.click(
        await screen.findByRole("button", { name: "Bắt đầu đọc" }),
      );

      await user.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      await screen.findByRole("button", {
        name: "Dừng nhận diện giọng nói",
      });
      await waitFor(() => {
        expect(speechRecorderMock.start).toHaveBeenCalledOnce();
        expect(FakeSpeechRecognition.instances).toHaveLength(1);
      });

      const recognition = FakeSpeechRecognition.instances[0];
      act(() => {
        recognition.onresult?.({
          resultIndex: 0,
          results: [{ isFinal: false, 0: { transcript: "Bé mèo" } }],
        });
      });
      const words = timed
        ? [
            { text: "Bé", start: 0, end: 0.2 },
            { text: "mèo", start: 2.7, end: 3 },
          ]
        : [];
      const finalEvent = {
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: "Bé mèo" }, words }],
      };
      expect(screen.getByRole("button", { name: "Bé" })).toHaveAttribute(
        "data-reading-state",
        "preview-correct",
      );
      expect(screen.getByText(/Đã đọc 0\/4 từ/)).toBeInTheDocument();
      act(() => {
        recognition.onresult?.(finalEvent);
        if (duplicate) recognition.onresult?.(finalEvent);
      });
      expect(screen.getByRole("button", { name: "Bé" })).toHaveClass(
        "bg-success-surface",
      );
      expect(screen.getByRole("button", { name: "mèo" })).toHaveAttribute(
        "data-reading-state",
        "correct",
      );
      expect(screen.getByRole("button", { name: "mèo" })).toHaveClass(
        "bg-success-surface",
      );
      expect(screen.getByRole("button", { name: "nhỏ" })).not.toHaveClass(
        "bg-orange-200",
      );

      await user.click(
        screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
      );
      await user.click(
        await screen.findByRole("button", { name: "Lưu và dừng" }),
      );
      await user.click(await screen.findByRole("button", { name: "Bỏ qua" }));
      await waitFor(() => {
        expect(speechServiceMock.transcribe).toHaveBeenCalledTimes(
          timed ? 0 : 1,
        );
        expect(compareTranscriptMock).toHaveBeenCalledOnce();
        expect(services.readingService.finish).toHaveBeenCalledOnce();
      });

      expect(compareTranscriptMock).toHaveBeenCalledWith(
        TEST_SESSION_ID,
        "Bé mèo",
        words,
        {
          page_id: pageFour.page_id,
          page_revision_id: pageFour.page_revision_id,
          initial_assessment: assessmentFor(pageFour, [
            "CORRECT",
            "CORRECT",
            "OMISSION",
            "OMISSION",
          ]).map((word, index) =>
            timed && index === 1 ? { ...word, hesitated: true } : word,
          ),
        },
      );
      expect(
        screen.queryByText("Báo cáo đọc chưa sẵn sàng"),
      ).not.toBeInTheDocument();
    },
  );

  it("displays committed finals plus active interim without concatenating interim onto final", async () => {
    class FakeSpeechRecognition {
      static instances: FakeSpeechRecognition[] = [];
      onresult:
        | ((event: {
            resultIndex: number;
            results: Array<{
              isFinal: boolean;
              0: { transcript: string; confidence?: number };
            }>;
          }) => void)
        | null = null;
      onerror: ((event: { error?: string }) => void) | null = null;
      onend: (() => void) | null = null;
      continuous = false;
      interimResults = false;
      lang = "";
      maxAlternatives = 1;

      constructor() {
        FakeSpeechRecognition.instances.push(this);
      }

      start() {}
      stop() {
        this.onend?.();
      }
    }

    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: FakeSpeechRecognition,
    });

    const user = userEvent.setup();
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    await screen.findByRole("button", {
      name: "Dừng nhận diện giọng nói",
    });
    await waitFor(() => {
      expect(FakeSpeechRecognition.instances).toHaveLength(1);
    });

    const recognition = FakeSpeechRecognition.instances[0];
    act(() => {
      recognition.onresult?.({
        resultIndex: 0,
        results: [{ isFinal: false, 0: { transcript: "Bé mèo" } }],
      });
    });
    const readingSection = document.querySelector(
      "section[data-reading-focus]",
    );
    expect(readingSection).toHaveAttribute("data-latest-transcript", "Bé mèo");

    act(() => {
      recognition.onresult?.({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: "Bé mèo" } }],
      });
    });
    expect(readingSection).toHaveAttribute("data-latest-transcript", "Bé mèo");
    expect(readingSection?.getAttribute("data-latest-transcript")).not.toMatch(
      /Bé mèo Bé mèo/,
    );

    act(() => {
      recognition.onresult?.({
        resultIndex: 1,
        results: [
          { isFinal: true, 0: { transcript: "Bé mèo" } },
          { isFinal: false, 0: { transcript: "nhỏ" } },
        ],
      });
    });
    expect(readingSection).toHaveAttribute(
      "data-latest-transcript",
      "Bé mèo nhỏ",
    );

    act(() => {
      recognition.onresult?.({
        resultIndex: 1,
        results: [
          { isFinal: true, 0: { transcript: "Bé mèo" } },
          { isFinal: true, 0: { transcript: "nhỏ" } },
        ],
      });
    });
    expect(readingSection).toHaveAttribute(
      "data-latest-transcript",
      "Bé mèo nhỏ",
    );
    expect(readingSection?.getAttribute("data-latest-transcript")).not.toMatch(
      /nhỏ nhỏ/,
    );
  });

  it.each([
    "correct",
    "incorrect-limit",
    "technical-error",
    "third-correct",
    "save-recovery",
    "stale-restart",
    "multiple-words",
    "low-confidence-keyterm",
    "wrong-language-keyterm",
    "browser-corroborated-keyterm",
    "pause-retry",
    "stop-retry-tts-from-settings",
    "asks-for-help",
    "strong-browser-service-outage",
    "browser-error-keeps-recording",
    "late-browser-final",
    "silent-help-limit",
  ] as const)(
    "uses recorded Vietnamese STT for retry outcome: %s",
    { timeout: 15_000 },
    async (outcome) => {
      class FakeSpeechRecognition {
        static instances: FakeSpeechRecognition[] = [];
        onresult:
          | ((event: {
              resultIndex: number;
              results: Array<{
                isFinal: boolean;
                length: number;
                0: { transcript: string; confidence?: number };
              }>;
            }) => void)
          | null = null;
        onerror: ((event: { error?: string }) => void) | null = null;
        onend: (() => void) | null = null;
        continuous = false;
        interimResults = false;
        lang = "";
        maxAlternatives = 1;

        constructor() {
          FakeSpeechRecognition.instances.push(this);
        }

        start() {}
        stop() {
          if (
            outcome === "late-browser-final" &&
            this === FakeSpeechRecognition.instances[2]
          ) {
            this.onresult?.({
              resultIndex: 0,
              results: [
                {
                  isFinal: true,
                  length: 1,
                  0: { transcript: "Mèo.", confidence: 0.93 },
                },
              ],
            });
          }
          this.onend?.();
        }
      }

      Object.defineProperty(window, "SpeechRecognition", {
        configurable: true,
        value: FakeSpeechRecognition,
      });

      const user = userEvent.setup();
      renderReading("ready");
      await user.click(
        await screen.findByRole("button", { name: "Bắt đầu đọc" }),
      );
      await user.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      await screen.findByRole("button", {
        name: "Dừng nhận diện giọng nói",
      });

      await waitFor(() => {
        expect(FakeSpeechRecognition.instances).toHaveLength(1);
        expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      });

      act(() => {
        FakeSpeechRecognition.instances[0].onresult?.({
          resultIndex: 0,
          results: [
            {
              isFinal: true,
              length: 1,
              0: {
                transcript:
                  outcome === "multiple-words" ? "Bé đang" : "Bé nhỏ đang",
              },
            },
          ],
        });
      });

      await screen.findByLabelText("Trang sách 5");
      await waitFor(() =>
        expect(FakeSpeechRecognition.instances).toHaveLength(2),
      );
      // The child stops without speaking on page 5. Retry uploads must start
      // with the first word on page 4, not a fake recording from page 5.
      speechRecorderMock.stop.mockResolvedValueOnce(null);
      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
        ).toBeEnabled();
      });
      await user.click(
        screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
      );
      await user.click(
        await screen.findByRole(
          "button",
          { name: "Lưu và dừng" },
          { timeout: 5000 },
        ),
      );
      const retryConsent = await screen.findByRole("button", {
        name: "Đồng ý, đọc lại",
      });
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      const startsBeforeRetry = speechRecorderMock.start.mock.calls.length;
      const expectRetryCaptureStarts = (count: number) =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(
          startsBeforeRetry + count,
        );
      await waitFor(() => expect(retryConsent).toBeEnabled());
      expect(
        screen.getByText(
          outcome === "multiple-words"
            ? /Bé còn 2 từ cần đọc lại/
            : /Bé còn 1 từ cần đọc lại/,
        ),
      ).toBeInTheDocument();

      await user.click(retryConsent);
      await screen.findByText(/Bé đọc lại từ/);
      expect(
        screen.getByText(
          (_, element) =>
            element?.tagName === "P" &&
            element.textContent === "Từ cần luyện mèo",
        ),
      ).toBeInTheDocument();
      await waitFor(() => {
        expect(services.readingService.navigateToPage).toHaveBeenCalledWith(
          TEST_SESSION_ID,
          pageFour.page_id,
        );
      });
      await waitFor(() => {
        expect(speechRecorderMock.prepare).toHaveBeenCalledTimes(2);
        expectRetryCaptureStarts(1);
        expect(speechPlayerMock.play).toHaveBeenCalledExactlyOnceWith("mèo", {
          wordSample: true,
          onPlay: expect.any(Function),
        });
      });
      expect(
        screen.queryByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      ).not.toBeInTheDocument();
      expect(screen.queryByText(/Chuẩn bị đọc:/)).not.toBeInTheDocument();

      await waitFor(() => {
        expect(FakeSpeechRecognition.instances).toHaveLength(3);
        expectRetryCaptureStarts(1);
      });
      const firstRetryRecognition = FakeSpeechRecognition.instances[2];
      // These cases test independent browser evidence. Include real elapsed
      // time after the teacher's sample instead of replaying it in the echo tail.
      if (
        outcome === "browser-corroborated-keyterm" ||
        outcome === "strong-browser-service-outage" ||
        outcome === "late-browser-final"
      ) {
        const realNow = performance.now.bind(performance);
        vi.spyOn(performance, "now").mockImplementation(
          () => realNow() + 1_650,
        );
      }

      if (
        outcome === "browser-error-keeps-recording" ||
        outcome === "late-browser-final"
      ) {
        speechServiceMock.transcribe.mockClear();
        speechServiceMock.transcribe.mockResolvedValueOnce({
          text: "mèo",
          language_code: "vi",
          words: [],
        });
        if (outcome === "browser-error-keeps-recording") {
          speechRecorderMock.stop.mockClear();
          act(() => firstRetryRecognition.onerror?.({ error: "network" }));
          expect(speechRecorderMock.stop).not.toHaveBeenCalled();
        }
        await user.click(
          screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
        );
        await waitFor(() =>
          expect(services.readingService.createRetryEvent).toHaveBeenCalledWith(
            expect.objectContaining({ status: "CONFIRMED" }),
          ),
        );
        expect(speechServiceMock.transcribe).toHaveBeenCalledTimes(
          outcome === "late-browser-final" ? 0 : 1,
        );
        return;
      }

      if (outcome === "strong-browser-service-outage") {
        speechServiceMock.transcribe.mockClear();
        const event = {
          resultIndex: 0,
          results: [
            {
              isFinal: true,
              length: 1,
              0: { transcript: "mèo", confidence: 0.94 },
            },
          ],
        };
        act(() => FakeSpeechRecognition.instances.at(-1)?.onresult?.(event));
        await waitFor(
          () =>
            expect(
              services.readingService.createRetryEvent,
            ).toHaveBeenCalledWith(
              expect.objectContaining({
                status: "CONFIRMED",
                wordId: pageFour.words[1].word_id,
              }),
            ),
          { timeout: 2000 },
        );
        expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
        return;
      }
      if (outcome === "asks-for-help" || outcome === "silent-help-limit") {
        const finishSilentCapture = async () => {
          speechRecorderMock.stop.mockResolvedValueOnce(null);
          await user.click(
            screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
          );
        };
        const askForHelp = () =>
          act(() =>
            FakeSpeechRecognition.instances.at(-1)?.onresult?.({
              resultIndex: 0,
              results: [
                {
                  isFinal: true,
                  length: 1,
                  0: { transcript: "Con chưa biết từ này." },
                },
              ],
            }),
          );
        if (outcome === "silent-help-limit") {
          await finishSilentCapture();
          await waitFor(() => expectRetryCaptureStarts(2));
          await finishSilentCapture();
        } else {
          askForHelp();
        }
        if (outcome === "silent-help-limit") {
          expect(
            await screen.findByRole("button", { name: "Nghe lại và thử" }),
          ).toBeEnabled();
          expectRetryCaptureStarts(2);
          expect(
            speechPlayerMock.play.mock.calls.map((call) => call[0]),
          ).toEqual(["mèo", expect.stringContaining("đang nghe")]);
        } else {
          await waitFor(() => expectRetryCaptureStarts(2));
          expect(
            speechPlayerMock.play.mock.calls.map((call) => call[0]),
          ).toEqual(["mèo", "mèo"]);
          askForHelp();
          await waitFor(() => expectRetryCaptureStarts(3));
          expect(
            speechPlayerMock.play.mock.calls.map((call) => call[0]),
          ).toEqual(["mèo", "mèo", "mèo"]);
        }
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
        return;
      }
      if (outcome === "stop-retry-tts-from-settings") {
        let rejectSamplePlayback!: (error: DOMException) => void;
        speechPlayerMock.play.mockImplementation(async (text: string) => {
          if (text === "mèo") {
            speechPlayerMock.isPlaying = true;
            return new Promise<void>((_resolve, reject) => {
              rejectSamplePlayback = reject;
            });
          }
        });
        speechPlayerMock.stop.mockImplementation(() => {
          speechPlayerMock.isPlaying = false;
          rejectSamplePlayback?.(
            new DOMException("Stopped by child", "AbortError"),
          );
        });

        await user.click(
          screen.getByRole("button", { name: "Nghe mẫu từ cần đọc lại" }),
        );
        await user.click(screen.getByRole("button", { name: "Giọng đọc" }));
        await user.click(
          await screen.findByRole("button", { name: "Dừng nghe thử" }),
        );

        expect(
          await screen.findByRole("button", { name: "Nghe lại và thử" }),
        ).toBeEnabled();
        expectRetryCaptureStarts(1);
        expect(
          screen.queryByRole("button", { name: "Dừng nhận diện giọng nói" }),
        ).toBeNull();
        return;
      }

      if (outcome === "pause-retry") {
        await user.click(
          screen.getByRole("button", { name: "Tạm dừng buổi đọc" }),
        );
        await screen.findByText("Bé đang nghỉ một chút");
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
        expect(speechRecorderMock.cancel).toHaveBeenCalled();
        expect(speechPlayerMock.stop).toHaveBeenCalled();
        expectRetryCaptureStarts(1);
        await user.click(screen.getByRole("button", { name: "Đọc tiếp" }));
        await waitFor(() => expectRetryCaptureStarts(2));
        expect(
          screen.getByText(
            (_, element) =>
              element?.tagName === "P" &&
              element.textContent === "Từ cần luyện mèo",
          ),
        ).toBeInTheDocument();
        expect(speechPlayerMock.play.mock.calls.map((call) => call[0])).toEqual(
          ["mèo", "mèo"],
        );
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
        return;
      }

      if (
        outcome === "low-confidence-keyterm" ||
        outcome === "wrong-language-keyterm" ||
        outcome === "browser-corroborated-keyterm"
      ) {
        speechServiceMock.transcribe
          .mockResolvedValueOnce({
            text: outcome === "browser-corroborated-keyterm" ? "" : "mèo",
            language_code: outcome === "wrong-language-keyterm" ? "en" : "vi",
            words: [{ text: "mèo", start: 0, end: 1, logprob: -5 }],
          })
          .mockResolvedValueOnce({
            text: "mèo",
            // low-confidence-keyterm: correct language but logprob below
            // the −0.5 high-confidence gate → still rejected.
            // wrong-language-keyterm: non-Vietnamese language_code →
            // hasUsableTranscript rejects regardless of logprob.
            // browser-corroborated-keyterm: good confidence + browser
            // confirmation → accepted.
            language_code: outcome === "wrong-language-keyterm" ? "en" : "vi",
            words: [
              {
                text: "mèo",
                start: 0,
                end: 1,
                logprob: outcome === "low-confidence-keyterm" ? -0.8 : -0.1,
              },
            ],
          });
        if (outcome === "browser-corroborated-keyterm") {
          act(() =>
            firstRetryRecognition.onresult?.({
              resultIndex: 0,
              results: [
                {
                  isFinal: true,
                  length: 1,
                  0: { transcript: "mèo", confidence: 0.8 },
                },
              ],
            }),
          );
          await user.click(
            screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
          );
          await waitFor(() =>
            expect(
              services.readingService.createRetryEvent,
            ).toHaveBeenCalledOnce(),
          );
          expect(services.readingService.createRetryEvent).toHaveBeenCalledWith(
            expect.objectContaining({
              status: "CONFIRMED",
              metadata: expect.objectContaining({
                resolution_status: "ASSISTED",
                assisted: true,
              }),
            }),
          );
        } else {
          await user.click(
            screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
          );
          // An unclear capture resumes listening without saving a scored retry.
          await waitFor(() => expectRetryCaptureStarts(2));
          expect(
            services.readingService.createRetryEvent,
          ).not.toHaveBeenCalled();
          expect(services.readingService.finish).not.toHaveBeenCalled();
          expect(screen.getByRole("button", { name: "mèo" })).not.toHaveClass(
            "bg-green-200",
          );
          expect(screen.getByRole("button", { name: "mèo" })).not.toHaveClass(
            "bg-success-surface",
          );
        }
        const hintedCalls = speechServiceMock.transcribe.mock.calls.filter(
          ([, options]) => options?.keyterms?.length,
        );
        expect(hintedCalls).toHaveLength(
          outcome === "wrong-language-keyterm" ? 0 : 1,
        );
        return;
      }

      if (outcome === "multiple-words") {
        for (let count = 1; count <= 3; count += 1) {
          speechServiceMock.transcribe.mockResolvedValueOnce({
            text: "chó",
            language_code: "vi",
            words: [],
          });
          await user.click(
            screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
          );
          await waitFor(() =>
            expect(
              services.readingService.createRetryEvent,
            ).toHaveBeenCalledTimes(count),
          );
          if (count < 3) {
            await waitFor(() => expectRetryCaptureStarts(count + 1));
          }
        }
        expect(services.readingService.finish).not.toHaveBeenCalled();
        await user.click(
          await screen.findByRole("button", { name: "Đọc tiếp" }),
        );
        await screen.findByText(
          (_, element) =>
            element?.tagName === "P" &&
            element.textContent === "Từ cần luyện nhỏ",
        );
        await waitFor(() => expectRetryCaptureStarts(4));
        expect(services.readingService.finish).not.toHaveBeenCalled();
        expect(
          services.readingService.createRetryEvent,
        ).toHaveBeenLastCalledWith(
          expect.objectContaining({
            wordId: pageFour.words[1].word_id,
            metadata: expect.objectContaining({
              retry_attempt: 3,
              incorrect_retry_count: 3,
              resolution_status: "UNRESOLVED",
            }),
          }),
        );
        // A callback retained by the browser for the previous word is obsolete.
        act(() =>
          firstRetryRecognition.onresult?.({
            resultIndex: 0,
            results: [{ isFinal: true, length: 1, 0: { transcript: "mèo" } }],
          }),
        );
        expect(services.readingService.createRetryEvent).toHaveBeenCalledTimes(
          3,
        );
        speechServiceMock.transcribe.mockResolvedValueOnce({
          text: "nhỏ",
          language_code: "vi",
          words: [],
        });
        await user.click(
          screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
        );
        await waitFor(() =>
          expect(services.readingService.finish).toHaveBeenCalledOnce(),
        );
        expect(services.readingService.createRetryEvent).toHaveBeenCalledTimes(
          4,
        );
        expect(
          services.readingService.createRetryEvent,
        ).toHaveBeenLastCalledWith(
          expect.objectContaining({
            wordId: pageFour.words[2].word_id,
            status: "CONFIRMED",
            metadata: expect.objectContaining({
              retry_attempt: 1,
              incorrect_retry_count: 0,
              resolution_status: "ASSISTED",
              assisted: true,
            }),
          }),
        );
        expect(
          await screen.findByText(/Đúng 2\/4 từ/, {}, { timeout: 5000 }),
        ).toHaveTextContent("Bỏ sót 2 từ");
        expect(screen.getByText("50%")).toBeInTheDocument();
        return;
      }

      if (outcome === "stale-restart") {
        const restartCallbacks: Array<() => void> = [];
        const setTimeout = globalThis.setTimeout.bind(globalThis);
        const timeoutSpy = vi
          .spyOn(globalThis, "setTimeout")
          .mockImplementation((handler, delay, ...args) => {
            if (delay === 250 && typeof handler === "function") {
              restartCallbacks.push(() => handler(...args));
              return setTimeout(() => undefined, 0);
            }
            return setTimeout(handler, delay, ...args);
          });
        let finishCaptureStart: () => void = () => undefined;
        speechRecorderMock.start.mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finishCaptureStart = resolve;
            }),
        );
        try {
          act(() => firstRetryRecognition.onend?.());
          expect(restartCallbacks).toHaveLength(1);
          await user.click(
            screen.getByRole("button", { name: "Nghe mẫu từ cần đọc lại" }),
          );
          await waitFor(() => expectRetryCaptureStarts(2));
          act(() => restartCallbacks[0]());
          expectRetryCaptureStarts(2);
          expect(FakeSpeechRecognition.instances).toHaveLength(3);
        } finally {
          timeoutSpy.mockRestore();
          await act(async () => finishCaptureStart());
        }
        await waitFor(() =>
          expect(FakeSpeechRecognition.instances).toHaveLength(4),
        );
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
        return;
      }

      act(() => {
        firstRetryRecognition.onresult?.({
          resultIndex: 0,
          results: [
            {
              isFinal: true,
              length: 1,
              0: { transcript: "méo" },
            },
          ],
        });
      });
      expect(screen.getByText("Đang nghe bé")).toBeInTheDocument();
      if (outcome === "technical-error") {
        await user.click(
          screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
        );
        expect(
          await screen.findByText(/Chưa kết nối được dịch vụ nhận diện/),
        ).toBeInTheDocument();
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
        expect(services.readingService.finish).not.toHaveBeenCalled();
        await user.click(
          screen.getByRole("button", { name: "Nghe lại và thử" }),
        );
        await waitFor(() => expectRetryCaptureStarts(2));
      }
      if (outcome === "save-recovery") {
        services.readingService.createRetryEvent.mockRejectedValueOnce(
          new Error("Temporary save failure"),
        );
      }
      speechServiceMock.transcribe.mockResolvedValueOnce({
        text:
          outcome === "correct" ||
          outcome === "technical-error" ||
          outcome === "save-recovery"
            ? "mèo"
            : "chó",
        language_code: "vi",
        language_probability: 0.98,
        words: [],
      });
      await user.click(
        await screen.findByRole("button", {
          name: "Dừng nhận diện giọng nói",
        }),
      );

      if (outcome === "save-recovery") {
        await screen.findByText("Chưa lưu được kết quả đọc lại.");
        expect(services.readingService.finish).not.toHaveBeenCalled();
        const originalPayload =
          services.readingService.createRetryEvent.mock.calls[0][0];
        await user.click(screen.getByRole("button", { name: "Thử lưu lại" }));
        await waitFor(() =>
          expect(services.readingService.finish).toHaveBeenCalledOnce(),
        );
        expect(services.readingService.createRetryEvent).toHaveBeenCalledTimes(
          2,
        );
        expect(
          services.readingService.createRetryEvent.mock.calls[1][0],
        ).toEqual(originalPayload);
        expect(
          await screen.findByText(/Đúng 3\/4 từ/, {}, { timeout: 5000 }),
        ).toHaveTextContent("Bỏ sót 1 từ");
        return;
      }

      if (outcome === "incorrect-limit" || outcome === "third-correct") {
        for (let incorrectCount = 1; incorrectCount <= 3; incorrectCount += 1) {
          await waitFor(() => {
            expect(
              services.readingService.createRetryEvent,
            ).toHaveBeenCalledTimes(incorrectCount);
          });
          expect(
            services.readingService.createRetryEvent,
          ).toHaveBeenLastCalledWith(
            expect.objectContaining({
              status:
                outcome === "third-correct" && incorrectCount === 3
                  ? "CONFIRMED"
                  : "FAILED",
              metadata: expect.objectContaining({
                retry_attempt: incorrectCount,
                incorrect_retry_count:
                  outcome === "third-correct" && incorrectCount === 3
                    ? 2
                    : incorrectCount,
                resolution_status:
                  incorrectCount === 3
                    ? outcome === "third-correct"
                      ? "ASSISTED"
                      : "UNRESOLVED"
                    : "RETRYING",
              }),
            }),
          );
          if (incorrectCount === 3) break;
          await waitFor(() => {
            expectRetryCaptureStarts(incorrectCount + 1);
          });
          if (incorrectCount === 2) {
            expect(
              screen.queryByText("mèo nhỏ đang", { exact: true }),
            ).toBeNull();
            expect(
              speechPlayerMock.play.mock.calls.map((c) => c[0]),
            ).not.toContain("mèo nhỏ đang");
          }
          const heard =
            outcome === "third-correct" && incorrectCount === 2
              ? "mèo nhỏ đang"
              : "chó";
          speechServiceMock.transcribe.mockResolvedValueOnce({
            text: heard,
            language_code: "vi",
            words: heard.split(" ").map((text, i) => ({
              text,
              start: i * 0.25,
              end: i * 0.25 + 0.21,
              logprob: -0.06,
            })),
          });
          await user.click(
            await screen.findByRole("button", {
              name: "Dừng nhận diện giọng nói",
            }),
          );
        }
        if (outcome === "incorrect-limit") {
          expect(services.readingService.finish).not.toHaveBeenCalled();
          await user.click(
            await screen.findByRole("button", { name: "Đọc tiếp" }),
          );
        }
        await waitFor(() => {
          expect(services.readingService.finish).toHaveBeenCalledOnce();
        });
        expect(services.readingService.createRetryEvent).toHaveBeenCalledTimes(
          3,
        );
        expect(
          await screen.findByText(/Đúng 3\/4 từ/, {}, { timeout: 5000 }),
        ).toHaveTextContent("Bỏ sót 1 từ");
        expect(screen.getByText("75%")).toBeInTheDocument();
        return;
      }

      await waitFor(() => {
        expect(speechServiceMock.transcribe).toHaveBeenCalledTimes(
          outcome === "technical-error" ? 2 : 1,
        );
        expect(services.readingService.finish).toHaveBeenCalledOnce();
      });
      expect(services.readingService.createRetryEvent).toHaveBeenCalledOnce();
      expect(services.readingService.createRetryEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "CONFIRMED",
          pageId: pageFour.page_id,
          pageRevisionId: pageFour.page_revision_id,
          wordId: pageFour.words[1].word_id,
          metadata: expect.objectContaining({
            retry_attempt: 1,
            incorrect_retry_count: 0,
            resolution_status: "ASSISTED",
            assisted: true,
            original_status: "OMISSION",
            recognized_text: "mèo",
            target_word: "mèo",
          }),
        }),
      );
      expect(
        await screen.findByText(/Đúng 3\/4 từ/, {}, { timeout: 5000 }),
      ).toHaveTextContent("Bỏ sót 1 từ");
      expect(screen.getByText("75%")).toBeInTheDocument();
      expect(compareTranscriptMock).toHaveBeenCalledOnce();
      expect(compareTranscriptMock).toHaveBeenCalledWith(
        TEST_SESSION_ID,
        "Bé nhỏ đang",
        [],
        {
          page_id: pageFour.page_id,
          page_revision_id: pageFour.page_revision_id,
          initial_assessment: assessmentFor(pageFour, [
            "CORRECT",
            "OMISSION",
            "CORRECT",
            "CORRECT",
          ]),
        },
      );
    },
  );

  it("preserves a retry candidate and offers page recovery when its original revision cannot be reopened", async () => {
    class FakeSpeechRecognition {
      static instances: FakeSpeechRecognition[] = [];
      onresult:
        | ((event: {
            resultIndex: number;
            results: Array<{
              isFinal: boolean;
              length: number;
              0: { transcript: string };
            }>;
          }) => void)
        | null = null;
      onerror: ((event: { error?: string }) => void) | null = null;
      onend: (() => void) | null = null;
      continuous = false;
      interimResults = false;
      lang = "";
      maxAlternatives = 1;

      constructor() {
        FakeSpeechRecognition.instances.push(this);
      }

      start() {}
      stop() {
        this.onend?.();
      }
    }

    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: FakeSpeechRecognition,
    });
    services.readingService.getCurrentPage
      .mockResolvedValueOnce(pageFour)
      .mockResolvedValueOnce(pageFour);
    services.readingService.navigateToPage.mockRejectedValueOnce(
      new Error("temporary retry navigation failure"),
    );

    const user = userEvent.setup();
    renderReading("ready");
    await user.click(
      await screen.findByRole("button", { name: "Bắt đầu đọc" }),
    );
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    await waitFor(() => {
      expect(FakeSpeechRecognition.instances).toHaveLength(1);
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
    });

    act(() => {
      FakeSpeechRecognition.instances[0].onresult?.({
        resultIndex: 0,
        results: [
          {
            isFinal: true,
            length: 1,
            0: { transcript: "Bé nhỏ đang" },
          },
        ],
      });
    });

    await screen.findByLabelText("Trang sách 5");
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
      ).toBeEnabled();
    });
    await user.click(screen.getByRole("button", { name: "Kết thúc buổi đọc" }));
    await user.click(
      await screen.findByRole("button", { name: "Lưu và dừng" }),
    );
    await user.click(
      await screen.findByRole("button", { name: "Đồng ý, đọc lại" }),
    );

    await screen.findByText(/Bé đọc lại từ/);
    await waitFor(() => {
      expect(services.readingService.navigateToPage).toHaveBeenCalledWith(
        TEST_SESSION_ID,
        pageFour.page_id,
      );
    });
    expect(services.readingService.navigateToPage).toHaveBeenCalledOnce();
    expect(
      screen.getByText(
        (_, element) =>
          element?.tagName === "P" &&
          element.textContent === "Từ cần luyện mèo",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/Chưa mở lại được trang 4/)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Thử mở lại trang" }),
    ).toBeEnabled();
    expect(screen.getByRole("button", { name: "Bật mic" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Bỏ qua từ này" }),
    ).toBeDisabled();
    expect(services.readingService.finish).not.toHaveBeenCalled();

    speechPlayerMock.setCacheContext.mockClear();
    speechPlayerMock.play.mockClear();

    // The live player stops a clip when its page or revision changes.
    // Snapshot the scope at the time of play, not after the render completes.
    const sampleScopes: unknown[] = [];
    speechPlayerMock.play.mockImplementation(async (text, options) => {
      if (text === "mèo" && options?.wordSample) {
        sampleScopes.push(speechPlayerMock.setCacheContext.mock.lastCall?.[0]);
      }
    });
    await user.click(screen.getByRole("button", { name: "Thử mở lại trang" }));
    await waitFor(() => {
      expect(services.readingService.navigateToPage).toHaveBeenCalledTimes(2);
      expect(services.readingService.navigateToPage).toHaveBeenNthCalledWith(
        2,
        TEST_SESSION_ID,
        pageFour.page_id,
      );
    });
    const restoredPage = await screen.findByLabelText("Trang sách 4");
    await waitFor(() =>
      expect(speechPlayerMock.play).toHaveBeenCalledWith(
        "mèo",
        expect.objectContaining({ wordSample: true }),
      ),
    );
    // A late context reset would stop the new prompt before the child hears it.
    expect(speechPlayerMock.setCacheContext).toHaveBeenCalledBefore(
      speechPlayerMock.play,
    );
    expect(speechPlayerMock.setCacheContext).not.toHaveBeenCalledWith(null);
    expect(speechPlayerMock.setCacheContext).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pageId: pageFour.page_id,
        pageRevisionId: pageFour.page_revision_id,
      }),
    );
    await waitFor(() => {
      expect(restoredPage).toHaveAttribute(
        "data-page-revision-id",
        pageFour.page_revision_id,
      );
    });
    expect(
      screen.getByText(
        (_, element) =>
          element?.tagName === "P" &&
          element.textContent === "Từ cần luyện mèo",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/Chưa mở lại được trang 4/),
    ).not.toBeInTheDocument();
    await waitFor(() => expect(sampleScopes).toHaveLength(1));
    expect(sampleScopes[0]).toMatchObject({
      pageId: pageFour.page_id,
      pageRevisionId: pageFour.page_revision_id,
    });
    const skipWordButton = screen.getByRole("button", {
      name: "Bỏ qua từ này",
    });
    await waitFor(() => expect(skipWordButton).toBeEnabled());
    expect(screen.getByText(/Bé đọc lại từ ·/)).toHaveTextContent("1/1");
    await user.click(skipWordButton);

    await waitFor(() => {
      expect(services.readingService.finish).toHaveBeenCalledOnce();
    });
    expect(services.readingService.createRetryEvent).toHaveBeenCalledOnce();
    expect(services.readingService.createRetryEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        pageId: pageFour.page_id,
        pageRevisionId: pageFour.page_revision_id,
        wordId: pageFour.words[1].word_id,
        status: "UNCERTAIN",
        metadata: expect.objectContaining({
          retry_attempt: 1,
          incorrect_retry_count: 0,
          resolution_status: "UNRESOLVED",
          skip_reason: "TECHNICAL_OR_MANUAL",
        }),
      }),
    );
  });

  it("does not finish twice on compare or socket failure", async () => {
    class FakeSpeechRecognition {
      static instances: FakeSpeechRecognition[] = [];
      onresult:
        | ((event: {
            resultIndex: number;
            results: Array<{ isFinal: boolean; 0: { transcript: string } }>;
          }) => void)
        | null = null;
      onerror: ((event: { error?: string }) => void) | null = null;
      onend: (() => void) | null = null;
      continuous = false;
      interimResults = false;
      lang = "";
      maxAlternatives = 1;

      constructor() {
        FakeSpeechRecognition.instances.push(this);
      }
      start() {}
      stop() {
        this.onend?.();
      }
    }

    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: FakeSpeechRecognition,
    });
    compareTranscriptMock.mockRejectedValueOnce(
      new Error("temporary comparison failure"),
    );
    services.readingSocketAdapter.sendControl.mockImplementation(
      async (_sessionId, command) => {
        if (command === "finish") {
          throw new Error("websocket unavailable");
        }
        return "LISTENING";
      },
    );

    const user = userEvent.setup();
    renderReading("ready");
    await user.click(
      await screen.findByRole("button", { name: "Bắt đầu đọc" }),
    );
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    await screen.findByRole("button", {
      name: "Dừng nhận diện giọng nói",
    });
    await waitFor(() => {
      expect(FakeSpeechRecognition.instances).toHaveLength(1);
    });

    act(() => {
      FakeSpeechRecognition.instances[0].onresult?.({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: "Con mèo" } }],
      });
    });
    await user.click(screen.getByRole("button", { name: "Kết thúc buổi đọc" }));
    await user.click(
      await screen.findByRole("button", { name: "Lưu và dừng" }),
    );
    await screen.findByText(/Chưa lưu được bài đọc/);
    expect(compareTranscriptMock).toHaveBeenCalledOnce();
    expect(services.readingService.finish).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "Đồng ý, đọc lại" }),
    ).not.toBeInTheDocument();
    const originalSnapshot = compareTranscriptMock.mock.calls[0];
    await user.click(screen.getByRole("button", { name: "Lưu và dừng" }));
    await user.click(await screen.findByRole("button", { name: "Bỏ qua" }));

    await waitFor(() => {
      expect(compareTranscriptMock).toHaveBeenCalledTimes(2);
      expect(services.readingService.finish).toHaveBeenCalledOnce();
      expect(services.readingService.getCompletionSummary).toHaveBeenCalled();
    });
    expect(compareTranscriptMock.mock.calls[1]).toEqual(originalSnapshot);
    expect(services.readingSocketAdapter.sendControl).toHaveBeenCalledWith(
      TEST_SESSION_ID,
      "finish",
    );
  });

  it("retires cached history for the finished child only after the server confirms the save", async () => {
    const user = userEvent.setup();
    const owner = childFixture.parent_id;
    const key = `session-history:${childFixture.id}:p1`;
    const finish = Promise.withResolvers<typeof sessionSummaryFixture>();
    services.readingService.finish.mockReturnValueOnce(finish.promise);
    writeUserCache(owner, key, "before");
    writeUserCache(owner, "session-history:another-child:p1", "other");
    try {
      render(
        <AuthRuntimeContext.Provider
          value={{
            initialUserId: owner,
            initializationFailure: null,
            isPasswordRecovery: false,
            lastEvent: null,
            mode: "supabase",
            session: null,
            status: "ready",
          }}
        >
          <ReadingScreen
            initialUiState="reading"
            reconnectMode="recover"
            sessionId={TEST_SESSION_ID}
          />
        </AuthRuntimeContext.Provider>,
      );
      await user.click(
        await screen.findByRole("button", { name: "Kết thúc buổi đọc" }),
      );
      await user.click(
        await screen.findByRole("button", { name: "Lưu và dừng" }),
      );
      await waitFor(() =>
        expect(services.readingService.finish).toHaveBeenCalledOnce(),
      );
      expect(readUserCache(owner, key)).toBe("before");
      await act(async () => finish.resolve(sessionSummaryFixture));
      await waitFor(() => expect(readUserCache(owner, key)).toBeNull());
      expect(readUserCache(owner, "session-history:another-child:p1")).toBe(
        "other",
      );
    } finally {
      clearUserCache(owner);
    }
  });

  it("offers a retry on a failed finish and never claims that the session was saved early", async () => {
    services.readingService.finish.mockRejectedValueOnce(
      new Error("finish interrupted"),
    );
    const user = userEvent.setup();
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", { name: "Kết thúc buổi đọc" }),
    );
    await user.click(
      await screen.findByRole("button", { name: "Lưu và dừng" }),
    );
    expect(await screen.findByText(/Chưa lưu được bài đọc/)).toBeVisible();
    expect(screen.queryByText(/Đã lưu buổi đọc/)).not.toBeInTheDocument();
    expect(services.readingService.getCompletionSummary).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Lưu và dừng" }));
    expect(
      await screen.findByText(
        /Đã lưu buổi đọc.*lời.*đọc/,
        {},
        { timeout: 5000 },
      ),
    ).toBeVisible();
    expect(services.readingService.finish).toHaveBeenCalledTimes(2);
    expect(compareTranscriptMock).not.toHaveBeenCalled();
  });

  it("finishes the session without inventing a report when neither STT source has final text", async () => {
    class EmptySpeechRecognition {
      static instances: EmptySpeechRecognition[] = [];
      onresult:
        | ((event: {
            resultIndex: number;
            results: Array<{ isFinal: boolean; 0: { transcript: string } }>;
          }) => void)
        | null = null;
      onerror: ((event: { error?: string }) => void) | null = null;
      onend: (() => void) | null = null;
      continuous = false;
      interimResults = false;
      lang = "";
      maxAlternatives = 1;

      constructor() {
        EmptySpeechRecognition.instances.push(this);
      }
      start() {}
      stop() {
        this.onend?.();
      }
    }

    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: EmptySpeechRecognition,
    });

    const user = userEvent.setup();
    renderReading("ready");
    await user.click(
      await screen.findByRole("button", { name: "Bắt đầu đọc" }),
    );
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    await screen.findByRole("button", {
      name: "Dừng nhận diện giọng nói",
    });
    await waitFor(() => {
      expect(EmptySpeechRecognition.instances).toHaveLength(1);
    });

    await user.click(screen.getByRole("button", { name: "Kết thúc buổi đọc" }));
    await user.click(
      await screen.findByRole("button", { name: "Lưu và dừng" }),
    );

    await waitFor(
      () => {
        expect(services.readingService.finish).toHaveBeenCalledOnce();
        expect(
          screen.getByText(/Đã lưu buổi đọc.*lời.*đọc/),
        ).toBeInTheDocument();
      },
      { timeout: 5000 },
    );
    expect(compareTranscriptMock).not.toHaveBeenCalled();
    expect(
      screen.queryByText("Báo cáo đọc chưa sẵn sàng"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Thử lưu báo cáo lại")).not.toBeInTheDocument();
  });

  it.each(["pause", "navigate"] as const)(
    "cancels the microphone countdown on %s",
    async (action) => {
      services.readingService.getCurrentPage
        .mockResolvedValueOnce(pageFour)
        .mockResolvedValue(pageFive);
      renderReading("ready");
      const startButton = await screen.findByRole("button", {
        name: "Bắt đầu đọc",
      });
      vi.useFakeTimers();
      try {
        await act(async () => {
          fireEvent.click(startButton);
        });
        expect(speechRecorderMock.start).not.toHaveBeenCalled();
        await act(async () => {
          fireEvent.click(
            screen.getByRole("button", {
              name:
                action === "pause" ? "Tạm dừng buổi đọc" : "Trang tiếp theo",
            }),
          );
        });
        if (action === "pause") {
          expect(
            screen.getByRole("dialog", { name: "Bé đang nghỉ một chút" }),
          ).toBeInTheDocument();
        } else {
          expect(screen.getByLabelText("Trang sách 5")).toBeInTheDocument();
        }
        for (let tick = 0; tick < 5; tick += 1) {
          await act(async () => {
            await vi.advanceTimersByTimeAsync(1000);
          });
        }
        expect(speechRecorderMock.start).not.toHaveBeenCalled();
        expect(speechRecorderMock.cancel).toHaveBeenCalled();
        expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  describe("background microphone safety", () => {
    function mockVisibility() {
      let hidden = false;
      vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
      return (value: boolean) =>
        act(async () => {
          hidden = value;
          document.dispatchEvent(new Event("visibilitychange"));
        });
    }

    async function advanceSeconds(seconds: number) {
      for (let tick = 0; tick < seconds; tick += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
        });
      }
    }

    function expectSafePause() {
      expect(
        screen.getByRole("dialog", { name: "Bé đang nghỉ một chút" }),
      ).toBeInTheDocument();
      expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
      expect(compareTranscriptMock).not.toHaveBeenCalled();
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    }

    it.each([
      ["viread:android-background", "spelling"],
      ["pagehide", "spelling"],
      ["hidden", "spelling"],
      ["viread:android-background", "sample"],
      ["pagehide", "sample"],
      ["hidden", "sample"],
    ] as const)(
      "releases manual playback on %s during a %s and ignores a late completion",
      async (event, mode) => {
        const setHidden = mockVisibility();
        const user = userEvent.setup();
        let finishOld!: () => void;
        let finishNext!: () => void;
        speechPlayerMock.play
          .mockImplementationOnce(() => {
            speechPlayerMock.isPlaying = true;
            return new Promise<void>((resolve) => {
              finishOld = resolve;
            });
          })
          .mockImplementationOnce(() => {
            speechPlayerMock.isPlaying = true;
            return new Promise<void>((resolve) => {
              finishNext = resolve;
            });
          });
        speechPlayerMock.stop.mockImplementation(() => {
          speechPlayerMock.isPlaying = false;
        });
        renderReading("reading");
        const spelling = mode === "spelling";
        const trigger = { name: spelling ? "Nghe đánh vần" : "Bé" };
        await user.click(await screen.findByRole("button", trigger));
        await waitFor(() =>
          expect(speechPlayerMock.play).toHaveBeenCalledOnce(),
        );
        if (spelling) {
          expect(
            await screen.findByRole("button", { name: "Dừng đánh vần" }),
          ).toBeVisible();
        }
        speechPlayerMock.stop.mockClear();
        if (event === "hidden") await setHidden(true);
        else
          fireEvent(event === "pagehide" ? window : document, new Event(event));
        const resume = await screen.findByRole("button", { name: "Đọc tiếp" });
        expectSafePause();
        expect(speechPlayerMock.stop).toHaveBeenCalled();
        await setHidden(false);
        await user.click(resume);
        expect(speechRecorderMock.start).not.toHaveBeenCalled();
        expect(
          screen.queryByRole("button", { name: "Dừng đánh vần" }),
        ).toBeNull();
        expect(screen.queryByText("Đọc mẫu từ")).toBeNull();
        const replay = screen.getAllByRole("button", trigger)[0]!;
        expect(replay).toBeEnabled();
        await user.click(replay);
        await waitFor(() =>
          expect(speechPlayerMock.play).toHaveBeenCalledTimes(2),
        );
        await act(async () => finishOld());
        if (spelling) {
          expect(
            screen.getByRole("button", { name: "Dừng đánh vần" }),
          ).toBeEnabled();
        } else {
          expect(screen.getByText("Đọc mẫu từ")).toBeVisible();
        }
        expect(speechPlayerMock.play).toHaveBeenCalledTimes(2);
        await act(async () => {
          speechPlayerMock.isPlaying = false;
          finishNext();
        });
        expect(speechRecorderMock.start).not.toHaveBeenCalled();
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      },
    );

    it.each(["Dừng đánh vần", "Đóng hướng dẫn đánh vần"])(
      "cancels every remaining spelling step after %s even when the first clip resolves late",
      async (button) => {
        const user = userEvent.setup();
        let finish!: () => void;
        speechPlayerMock.play.mockImplementationOnce(() => {
          speechPlayerMock.isPlaying = true;
          return new Promise<void>((resolve) => {
            finish = resolve;
          });
        });
        speechPlayerMock.stop.mockImplementation(() => {
          speechPlayerMock.isPlaying = false;
        });
        renderReading("reading");
        await user.click(
          await screen.findByRole("button", { name: "Nghe đánh vần" }),
        );
        await waitFor(() =>
          expect(speechPlayerMock.play).toHaveBeenCalledOnce(),
        );
        await user.click(await screen.findByRole("button", { name: button }));
        await act(async () => finish());
        expect(speechPlayerMock.play).toHaveBeenCalledOnce();
        expect(screen.queryByText(/Giờ con đọc trọn tiếng/u)).toBeNull();
        expect(speechRecorderMock.start).not.toHaveBeenCalled();
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      },
    );

    it("keeps the new spelling turn when an old page sample fails after resuming", async () => {
      const user = userEvent.setup();
      let failOld!: (error: Error) => void;
      let finish!: () => void;
      speechPlayerMock.playWithWordTimings.mockImplementationOnce(() => {
        speechPlayerMock.isPlaying = true;
        return new Promise<void>((_resolve, reject) => {
          failOld = reject;
        });
      });
      speechPlayerMock.play.mockImplementationOnce(() => {
        speechPlayerMock.isPlaying = true;
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      });
      speechPlayerMock.stop.mockImplementation(() => {
        speechPlayerMock.isPlaying = false;
      });
      renderReading("reading");
      await user.click(
        await screen.findByRole("button", { name: "Nghe đọc mẫu cả trang" }),
      );
      await waitFor(() =>
        expect(speechPlayerMock.playWithWordTimings).toHaveBeenCalledOnce(),
      );
      fireEvent(window, new Event("pagehide"));
      const resume = await screen.findByRole("button", { name: "Đọc tiếp" });
      fireEvent(window, new Event("pageshow"));
      await user.click(resume);
      await user.click(screen.getByRole("button", { name: "Nghe đánh vần" }));
      await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalledOnce());
      await act(async () => {
        failOld(new Error("Late audio error"));
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      });
      expect(
        screen.getByRole("button", { name: "Dừng đánh vần" }),
      ).toBeEnabled();
      expect(screen.queryByText(/Mình chưa phát được âm thanh/u)).toBeNull();
      await act(async () => {
        speechPlayerMock.isPlaying = false;
        finish();
      });
      expect(speechPlayerMock.play.mock.calls.length).toBeGreaterThan(1);
      expect(screen.queryByText(/Mình chưa phát được âm thanh/u)).toBeNull();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    });

    it("spells the selected second word after returning to a paused word sample", async () => {
      const user = userEvent.setup();
      let finish!: () => void;
      speechPlayerMock.play.mockImplementationOnce(() => {
        speechPlayerMock.isPlaying = true;
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      });
      speechPlayerMock.stop.mockImplementation(() => {
        speechPlayerMock.isPlaying = false;
      });
      renderReading("reading");
      await user.click(await screen.findByRole("button", { name: "mèo" }));
      await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalledOnce());
      fireEvent(window, new Event("pagehide"));
      const resume = await screen.findByRole("button", { name: "Đọc tiếp" });
      fireEvent(window, new Event("pageshow"));
      await user.click(resume);
      await act(async () => finish());
      await user.click(screen.getByRole("button", { name: "Nghe đánh vần" }));
      await waitFor(() =>
        expect(speechPlayerMock.play.mock.calls.length).toBeGreaterThan(1),
      );
      const spoken = speechPlayerMock.play.mock.calls
        .slice(1)
        .map(([word]) => word)
        .join(" ");
      expect(spoken).toMatch(/mèo/iu);
      expect(spoken).not.toMatch(/bé/iu);
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
    });

    it.each(["stop", "pagehide"] as const)(
      "keeps the child's word when a highlighted page sample ends through %s",
      async (event) => {
        const user = userEvent.setup();
        const pending = holdPageSample();
        renderReading("reading");
        await user.click(
          await screen.findByRole("button", { name: "Nghe đọc mẫu cả trang" }),
        );
        const stop = await screen.findByRole("button", { name: "Dừng mẫu" });
        if (event === "stop") await user.click(stop);
        else {
          fireEvent(window, new Event("pagehide"));
          const resume = await screen.findByRole("button", {
            name: "Đọc tiếp",
          });
          fireEvent(window, new Event("pageshow"));
          await user.click(resume);
        }
        await act(async () => pending.resolve());
        await user.click(screen.getByRole("button", { name: "Nghe đánh vần" }));
        await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalled());
        const spoken = speechPlayerMock.play.mock.calls
          .map(([text]) => text)
          .join(" ");
        expect(spoken).toMatch(/bé/iu);
        expect(spoken).not.toMatch(/nhỏ/iu);
        expect(speechRecorderMock.start).not.toHaveBeenCalled();
      },
    );

    it.each(["switch", "pagehide"] as const)(
      "waits for the manual switch fade and respects %s",
      async (action) => {
        const user = userEvent.setup();
        const old = Promise.withResolvers<void>();
        const ramp = Promise.withResolvers<void>();
        const fade = vi.fn(() => ramp.promise);
        Object.assign(speechPlayerMock, { stopForSwitch: fade });
        try {
          speechPlayerMock.play.mockReturnValueOnce(old.promise);
          renderReading("reading");
          await user.click(await screen.findByRole("button", { name: "Bé" }));
          await waitFor(() =>
            expect(speechPlayerMock.play).toHaveBeenCalledOnce(),
          );
          const spell = screen.getAllByRole("button", {
            name: "Nghe đánh vần",
          })[0]!;
          await user.click(spell);
          await user.click(spell);
          expect(fade).toHaveBeenCalledOnce();
          await act(async () => old.resolve());
          expect(speechPlayerMock.play).toHaveBeenCalledOnce();
          if (action === "pagehide") fireEvent(window, new Event("pagehide"));
          await act(async () => ramp.resolve());
          if (action === "switch")
            await waitFor(() =>
              expect(speechPlayerMock.play.mock.calls.length).toBeGreaterThan(
                1,
              ),
            );
          else expect(speechPlayerMock.play).toHaveBeenCalledOnce();
          expect(speechRecorderMock.start).not.toHaveBeenCalled();
        } finally {
          Reflect.deleteProperty(speechPlayerMock, "stopForSwitch");
        }
      },
    );

    it.each(["page", "spelling"] as const)(
      "switches from audible %s to the other reading action in one tap",
      async (first) => {
        const user = userEvent.setup();
        const old = Promise.withResolvers<void>(),
          ramp = Promise.withResolvers<void>();
        const fade = vi.fn(() => ramp.promise);
        const pageFirst = first === "page";
        const playOld = pageFirst
          ? speechPlayerMock.playWithWordTimings
          : speechPlayerMock.play;
        const playNew = pageFirst
          ? speechPlayerMock.play
          : speechPlayerMock.playWithWordTimings;
        Object.assign(speechPlayerMock, { stopForSwitch: fade });
        try {
          playOld.mockImplementationOnce(
            (_input: unknown, options?: WordTimedPlayOptions) => {
              speechPlayerMock.isPlaying = true;
              if (pageFirst) {
                options?.onPlay?.();
                options?.onWordChange?.(1);
              }
              return old.promise;
            },
          );
          renderReading("reading");
          const sample = "Nghe đọc mẫu cả trang",
            spell = "Nghe đánh vần";
          await user.click(
            await screen.findByRole("button", {
              name: pageFirst ? sample : spell,
            }),
          );
          await waitFor(() => expect(playOld).toHaveBeenCalledOnce());
          await user.click(
            screen.getAllByRole("button", {
              name: pageFirst ? spell : sample,
            })[0]!,
          );
          expect(fade).toHaveBeenCalledOnce();
          expect(playNew).not.toHaveBeenCalled();
          await act(async () => {
            speechPlayerMock.isPlaying = false;
            old.resolve();
            ramp.resolve();
          });
          await waitFor(() => expect(playNew).toHaveBeenCalled());
          expect(speechRecorderMock.start).not.toHaveBeenCalled();
        } finally {
          Reflect.deleteProperty(speechPlayerMock, "stopForSwitch");
        }
      },
    );

    it("releases the spelling controls when page audio replaces a pending clip", async () => {
      const user = userEvent.setup();
      const pending = Promise.withResolvers<void>();
      speechPlayerMock.play.mockReturnValueOnce(pending.promise);
      renderReading("reading");
      await user.click(
        await screen.findByRole("button", { name: "Nghe đánh vần" }),
      );
      await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalledOnce());
      await user.click(
        screen.getByRole("button", { name: "Nghe đọc mẫu cả trang" }),
      );
      await waitFor(() =>
        expect(speechPlayerMock.playWithWordTimings).toHaveBeenCalledOnce(),
      );
      await act(async () => pending.resolve());
      expect(
        screen.queryByRole("button", { name: "Dừng đánh vần" }),
      ).toBeNull();
      expect(speechPlayerMock.play).toHaveBeenCalledOnce();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
    });

    it.each(["page", "preview"] as const)(
      "ignores a pending %s audio fallback after pagehide",
      async (source) => {
        const user = userEvent.setup();
        const pending = holdPageSample();
        renderReading("reading");
        if (source === "preview") {
          await user.click(
            await screen.findByRole("button", { name: "Giọng đọc" }),
          );
          await user.click(
            await screen.findByRole("button", { name: "Nghe thử" }),
          );
        } else {
          await user.click(
            await screen.findByRole("button", {
              name: "Nghe đọc mẫu cả trang",
            }),
          );
        }
        await waitFor(() =>
          expect(speechPlayerMock.playWithWordTimings).toHaveBeenCalledOnce(),
        );
        const fallback = speechPlayerMock.playWithWordTimings.mock.calls[0][2];
        expect(fallback).toBeTypeOf("function");
        fireEvent(window, new Event("pagehide"));
        await screen.findByText("Bé đang nghỉ một chút");
        await act(async () => {
          await fallback();
          pending.resolve();
        });
        expect(speechPlayerMock.play).not.toHaveBeenCalled();
        expect(speechRecorderMock.start).not.toHaveBeenCalled();
      },
    );

    it.each(["Nghe đánh vần", "Bé"] as const)(
      "releases %s when the tutor replaces a pending clip",
      async (button) => {
        const user = userEvent.setup();
        const pending = Promise.withResolvers<void>();
        speechPlayerMock.play.mockReturnValueOnce(pending.promise);
        renderReading("reading");
        await user.click(await screen.findByRole("button", { name: button }));
        await waitFor(() =>
          expect(speechPlayerMock.play).toHaveBeenCalledOnce(),
        );
        speechPlayerMock.stop.mockClear();
        await user.click(
          screen.getByRole("button", { name: "Nhờ gia sư giúp đọc" }),
        );
        await waitFor(() =>
          expect(speechPlayerMock.play).toHaveBeenCalledTimes(2),
        );
        const stoppedBeforeTutor = speechPlayerMock.stop.mock.calls.length;
        await act(async () => pending.resolve());
        await user.click(
          await screen.findByRole("button", { name: "Đọc tiếp" }),
        );
        expect(
          screen.queryByRole("button", { name: "Dừng đánh vần" }),
        ).toBeNull();
        expect(screen.queryByText("Đọc mẫu từ")).toBeNull();
        expect(stoppedBeforeTutor).toBeGreaterThan(0);
        expect(speechPlayerMock.play).toHaveBeenCalledTimes(2);
        // The default fixture intentionally returns an action for word four.
        // Only word one is selected and approved for this playback.
        expect(speechPlayerMock.play.mock.calls[1][0]).toBe("Bé");
        expect(speechRecorderMock.start).not.toHaveBeenCalled();
      },
    );

    it.each(["current", "offline", "stale"] as const)(
      "retries the current tutor word after a page change when the tutor API is %s",
      async (source) => {
        const user = userEvent.setup();
        const secondPage = {
          ...pageFive,
          words: pageFive.words.map((word, index) =>
            index === 0 ? { ...word, text: "Mẹ" } : word,
          ),
        };
        const firstAction = {
          ...tutorAction,
          page_revision_word_id: pageFour.words[0].word_id,
          tts_text: pageFour.words[0].text,
        };
        const secondAction = {
          ...tutorAction,
          action_id: "70000000-0000-4000-8000-000000000002",
          page_revision_word_id: secondPage.words[0].word_id,
          tts_text: secondPage.words[0].text,
        };
        services.readingService.getCurrentPage
          .mockResolvedValueOnce(pageFour)
          .mockResolvedValue(secondPage);
        services.readingService.navigateToPage.mockResolvedValue({
          ...pageProgressFixture,
          current_page_id: secondPage.page_id,
          current_page_number: 5,
          current_index: 1,
        });
        services.tutorService.requestReadExample.mockResolvedValueOnce(
          firstAction,
        );
        if (source !== "offline") {
          services.tutorService.requestReadExample.mockResolvedValue(
            secondAction,
          );
        } else {
          services.tutorService.requestReadExample.mockRejectedValue(
            new Error("offline"),
          );
        }
        if (source === "stale") {
          services.tutorService.retryReadExample.mockResolvedValue(firstAction);
        } else {
          services.tutorService.retryReadExample.mockRejectedValue(
            new Error("offline"),
          );
        }
        renderReading("reading");
        await user.click(
          await screen.findByRole("button", { name: "Nhờ gia sư giúp đọc" }),
        );
        await waitFor(() =>
          expect(speechPlayerMock.play).toHaveBeenCalledWith(
            "Bé",
            expect.anything(),
          ),
        );
        await user.click(
          await screen.findByRole("button", { name: "Đọc tiếp" }),
        );
        await user.click(
          screen.getByRole("button", { name: "Trang tiếp theo" }),
        );
        await screen.findByLabelText("Trang sách 5");
        speechPlayerMock.play
          .mockClear()
          .mockRejectedValueOnce(new Error("speaker unavailable"));
        await user.click(
          await screen.findByRole("button", { name: "Nhờ gia sư giúp đọc" }),
        );
        await user.click(
          await screen.findByRole("button", { name: "Thử nghe lại" }),
        );
        await waitFor(() =>
          expect(speechPlayerMock.play).toHaveBeenCalledTimes(2),
        );
        expect(speechPlayerMock.play.mock.calls.map(([text]) => text)).toEqual([
          "Mẹ",
          "Mẹ",
        ]);
        expect(services.tutorService.retryReadExample).not.toHaveBeenCalledWith(
          firstAction,
        );
        if (source !== "offline") {
          expect(
            services.tutorService.retryReadExample,
          ).toHaveBeenCalledExactlyOnceWith(secondAction);
        } else {
          expect(services.tutorService.retryReadExample).not.toHaveBeenCalled();
        }
      },
    );

    it("ignores a tutor response that arrives after pagehide", async () => {
      const user = userEvent.setup();
      const pending = Promise.withResolvers<TutorAction>();
      services.tutorService.requestReadExample.mockReturnValueOnce(
        pending.promise,
      );
      renderReading("reading");
      await user.click(
        await screen.findByRole("button", { name: "Nhờ gia sư giúp đọc" }),
      );
      await waitFor(() =>
        expect(services.tutorService.requestReadExample).toHaveBeenCalledOnce(),
      );
      fireEvent(window, new Event("pagehide"));
      await screen.findByText("Bé đang nghỉ một chút");
      await act(async () => pending.resolve(tutorAction));
      expect(speechPlayerMock.play).not.toHaveBeenCalled();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    });

    it("ignores a late resume rejection after pausing the reader", async () => {
      const user = userEvent.setup();
      const pending = holdPageSample();
      const resume = Promise.withResolvers<void>();
      speechPlayerMock.isPaused = true;
      speechPlayerMock.resume.mockReturnValueOnce(resume.promise);
      renderReading("reading");
      await user.click(
        await screen.findByRole("button", { name: "Nghe đọc mẫu cả trang" }),
      );
      await user.click(
        await screen.findByRole("button", { name: "Tiếp tục mẫu" }),
      );
      expect(speechPlayerMock.resume).toHaveBeenCalledOnce();
      fireEvent(window, new Event("pagehide"));
      await screen.findByText("Bé đang nghỉ một chút");
      await act(async () => {
        pending.resolve();
        resume.reject(new DOMException("Stopped", "AbortError"));
      });
      expectSafePause();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
    });

    function holdPageSample(index = 2) {
      const pending = Promise.withResolvers<void>();
      speechPlayerMock.playWithWordTimings.mockImplementationOnce(
        (_words: unknown, options: WordTimedPlayOptions) => {
          speechPlayerMock.isPlaying = true;
          options.onPlay?.();
          options.onWordChange?.(index);
          return pending.promise;
        },
      );
      speechPlayerMock.stop.mockImplementation(() => {
        speechPlayerMock.isPlaying = false;
      });
      return pending;
    }

    it.each(["hidden", "pagehide", "viread:android-background"] as const)(
      "cancels countdown on %s and waits for a new microphone gesture",
      async (event) => {
        const setHidden = mockVisibility();
        renderReading("ready");
        const start = await screen.findByRole("button", {
          name: "Bắt đầu đọc",
        });
        vi.useFakeTimers();
        try {
          await act(async () => fireEvent.click(start));
          await advanceSeconds(2);
          expect(speechRecorderMock.prepare).toHaveBeenCalledOnce();
          expect(speechRecorderMock.start).not.toHaveBeenCalled();
          if (event === "hidden") await setHidden(true);
          else {
            await act(async () => {
              const target = event === "pagehide" ? window : document;
              target.dispatchEvent(new Event(event));
            });
          }
          await advanceSeconds(2);
          expect(speechRecorderMock.start).not.toHaveBeenCalled();
          await setHidden(false);
          await advanceSeconds(4);
          expectSafePause();
          expect(speechRecorderMock.cancel).toHaveBeenCalled();
          await act(async () =>
            fireEvent.click(screen.getByRole("button", { name: "Đọc tiếp" })),
          );
          await advanceSeconds(4);
          expect(speechRecorderMock.start).not.toHaveBeenCalled();
          await act(async () =>
            fireEvent.click(
              screen.getByRole("button", {
                name: "Bé đọc với nhận diện giọng nói",
              }),
            ),
          );
          expect(speechRecorderMock.start).toHaveBeenCalledOnce();
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("does not prewarm or start the mic after a delayed session start across hide and return", async () => {
      const setHidden = mockVisibility();
      let finishStart: () => void = () => undefined;
      services.readingSocketAdapter.sendControl.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishStart = () => resolve("LISTENING");
          }),
      );
      renderReading("ready");
      const start = await screen.findByRole("button", { name: "Bắt đầu đọc" });
      vi.useFakeTimers();
      try {
        await act(async () => fireEvent.click(start));
        await setHidden(true);
        await setHidden(false);
        await act(async () => finishStart());
        await advanceSeconds(5);
        expect(speechRecorderMock.prepare).not.toHaveBeenCalled();
        expect(speechRecorderMock.start).not.toHaveBeenCalled();
        expectSafePause();
      } finally {
        vi.useRealTimers();
      }
    });

    it("discards pending microphone setup after hide and return during manual start", async () => {
      const setHidden = mockVisibility();
      let finishStart: () => void = () => undefined;
      speechRecorderMock.start.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishStart = resolve;
          }),
      );
      renderReading("reading");
      const mic = await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      });
      vi.useFakeTimers();
      try {
        await act(async () => fireEvent.click(mic));
        expect(speechRecorderMock.start).toHaveBeenCalledOnce();
        await setHidden(true);
        await setHidden(false);
        const browserConstructor = vi.fn();
        Object.defineProperty(window, "SpeechRecognition", {
          configurable: true,
          value: browserConstructor,
        });
        await act(async () => finishStart());
        await advanceSeconds(4);
        expect(browserConstructor).not.toHaveBeenCalled();
        expect(speechRecorderMock.cancel).toHaveBeenCalled();
        expectSafePause();
      } finally {
        await act(async () => finishStart());
        vi.useRealTimers();
      }
    });

    it("requires another tap if permission was granted after leaving the tab", async () => {
      const setHidden = mockVisibility();
      let grant: () => void = () => undefined;
      services.devicePermissionService.retry.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            grant = () => resolve("ready");
          }),
      );
      renderReading("microphone-denied");
      const retry = await screen.findByRole("button", { name: "Thử lại" });
      await act(async () => fireEvent.click(retry));
      await setHidden(true);
      await setHidden(false);
      await act(async () => grant());
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      expect(retry).toBeEnabled();
      await act(async () => fireEvent.click(retry));
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
    });

    function interruptedAudio() {
      return Object.assign(new Error("paused mid-clip"), {
        name: "PartialPlaybackError",
      });
    }

    it("drops an interrupted replay on leaving even if the player has already stopped", async () => {
      const setHidden = mockVisibility();
      const user = userEvent.setup();
      renderReading("reading");
      const target = await screen.findByRole("button", { name: "Bé" });
      speechPlayerMock.play.mockRejectedValueOnce(interruptedAudio());
      await user.click(target);
      expect(
        await screen.findByRole("button", { name: "Nghe lại" }),
      ).toBeVisible();
      await setHidden(true);
      await setHidden(false);
      expect(screen.queryByText(/Âm thanh bị gián đoạn/)).toBeNull();
      expect(screen.queryByRole("button", { name: "Nghe lại" })).toBeNull();
      expect(speechPlayerMock.play).toHaveBeenCalledOnce();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
    });

    it.each(["prompt", "replay"] as const)(
      "can stop the end question during %s and leave the saved words alone",
      async (kind) => {
        const start = vi.fn();
        class PromptRecognition {
          start = start;
          stop = vi.fn();
        }
        Object.defineProperty(window, "SpeechRecognition", {
          configurable: true,
          value: PromptRecognition,
        });
        const originalAudioContext = window.AudioContext;
        Object.defineProperty(window, "AudioContext", {
          configurable: true,
          value: class FakeAudioContext {},
        });
        try {
          const user = userEvent.setup();
          restoreWrongWordPrompt();
          const pending = Promise.withResolvers<void>();
          if (kind === "replay")
            speechPlayerMock.play.mockRejectedValueOnce(interruptedAudio());
          speechPlayerMock.play.mockReturnValueOnce(pending.promise);
          renderReading("ready");
          const consent = await screen.findByRole("button", {
            name: "Đồng ý, đọc lại",
          });
          if (kind === "replay")
            await user.click(
              await screen.findByRole("button", { name: "Nghe lại" }),
            );
          const stop = await screen.findByRole("button", { name: "Dừng phát" });
          speechPlayerMock.stop.mockClear();
          await user.click(stop);
          expect(speechPlayerMock.stop).toHaveBeenCalledOnce();
          await act(async () => {
            pending.resolve();
          });
          expect(start).not.toHaveBeenCalled();
          expect(consent).toBeEnabled();
          const clip = speechPlayerMock.play.mock.calls[0];
          speechPlayerMock.play.mockClear();
          await user.click(screen.getByRole("button", { name: "Nghe lại" }));
          await waitFor(() =>
            expect(speechPlayerMock.play.mock.calls).toEqual([clip]),
          );
          expect(screen.queryByText(/Âm thanh bị gián đoạn/)).toBeNull();
          expect(start).not.toHaveBeenCalled();
          expect(speechRecorderMock.start).not.toHaveBeenCalled();
          expect(
            services.readingService.createRetryEvent,
          ).not.toHaveBeenCalled();
        } finally {
          Object.defineProperty(window, "AudioContext", {
            configurable: true,
            value: originalAudioContext,
          });
        }
      },
    );

    it("replays an interrupted end question only on tap and never opens yes/no capture", async () => {
      const start = vi.fn();
      class PromptRecognition {
        start = start;
        stop = vi.fn();
      }
      Object.defineProperty(window, "SpeechRecognition", {
        configurable: true,
        value: PromptRecognition,
      });
      const originalAudioContext = window.AudioContext;
      Object.defineProperty(window, "AudioContext", {
        configurable: true,
        value: class FakeAudioContext {},
      });
      try {
        const user = userEvent.setup();
        restoreWrongWordPrompt();
        speechPlayerMock.play.mockRejectedValueOnce(interruptedAudio());
        renderReading("ready");
        const retry = await screen.findByRole("button", {
          name: "Đồng ý, đọc lại",
        });
        await waitFor(() =>
          expect(speechPlayerMock.play).toHaveBeenCalledOnce(),
        );
        await act(
          async () => new Promise((resolve) => window.setTimeout(resolve, 25)),
        );
        expect(start).not.toHaveBeenCalled();
        await user.click(
          await screen.findByRole("button", { name: "Nghe lại" }),
        );
        await waitFor(() =>
          expect(speechPlayerMock.play).toHaveBeenCalledTimes(2),
        );
        expect(speechPlayerMock.play.mock.calls[1][0]).toBe(
          speechPlayerMock.play.mock.calls[0][0],
        );
        expect(screen.queryByText(/Âm thanh bị gián đoạn/)).toBeNull();
        expect(start).not.toHaveBeenCalled();
        expect(retry).toBeEnabled();
        expect(speechRecorderMock.start).not.toHaveBeenCalled();
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(window, "AudioContext", {
          configurable: true,
          value: originalAudioContext,
        });
      }
    });

    it("stops the unfinished invitation when the child switches to a manual retry", async () => {
      setVoicePolicyPreferences({ providerMode: "local_only" });
      vi.stubGlobal("MediaRecorder", undefined);
      vi.stubGlobal("AudioContext", class FakeAudioContext {});
      const pending = Promise.withResolvers<void>();
      try {
        const user = userEvent.setup();
        restoreWrongWordPrompt();
        speechPlayerMock.play.mockReturnValueOnce(pending.promise);
        renderReading("ready");
        const accept = await screen.findByRole("button", {
          name: "Đồng ý, đọc lại",
        });
        await screen.findByRole("button", { name: "Dừng phát" });
        await waitFor(() =>
          expect(speechPlayerMock.play).toHaveBeenCalledOnce(),
        );
        speechPlayerMock.stop.mockClear();
        speechRecorderMock.prepare.mockClear();
        await user.click(accept);
        await screen.findByText("Máy chưa nghe được. Con tự đọc từ này nhé.");
        expect(speechPlayerMock.stop).toHaveBeenCalledOnce();
        await act(async () => pending.resolve());
        expect(speechPlayerMock.play).toHaveBeenCalledOnce();
        expect(speechRecorderMock.prepare).not.toHaveBeenCalled();
        expect(speechRecorderMock.start).not.toHaveBeenCalled();
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      } finally {
        pending.resolve();
        vi.unstubAllGlobals();
      }
    });

    it("keeps one microphone action when permission can be retried", async () => {
      const user = userEvent.setup();
      restoreWrongWordPrompt();
      speechRecorderMock.prepare.mockRejectedValueOnce(
        new DOMException("permission denied", "NotAllowedError"),
      );
      renderReading("ready");
      await user.click(
        await screen.findByRole("button", { name: "Đồng ý, đọc lại" }),
      );
      const retry = await screen.findByRole("button", { name: "Thử bật mic" });
      expect(screen.getAllByRole("button", { name: /bật mic/i })).toHaveLength(
        1,
      );
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      expect(
        screen.getByRole("button", { name: "Bỏ qua từ này" }),
      ).toBeEnabled();
      await user.click(retry);
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledOnce(),
      );
      expect(speechRecorderMock.prepare).toHaveBeenCalledTimes(2);
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    });

    it("offers a manual retry without requesting a microphone when device-only recording is unsupported", async () => {
      setVoicePolicyPreferences({ providerMode: "local_only" });
      vi.stubGlobal("MediaRecorder", undefined);
      try {
        const user = userEvent.setup();
        restoreWrongWordPrompt();
        renderReading("ready");
        const accept = await screen.findByRole("button", {
          name: "Đồng ý, đọc lại",
        });
        speechPlayerMock.play.mockClear();
        speechRecorderMock.prepare.mockClear();
        await user.click(accept);
        expect(speechRecorderMock.prepare).not.toHaveBeenCalled();
        const manual = "Máy chưa nghe được. Con tự đọc từ này nhé.";
        await screen.findByText(manual);
        expect(speechPlayerMock.play).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: /bật mic/i })).toBeNull();
        await user.click(
          screen.getByRole("button", { name: "Nghe mẫu từ cần đọc lại" }),
        );
        await waitFor(() =>
          expect(speechPlayerMock.play).toHaveBeenCalledOnce(),
        );
        expect(speechPlayerMock.play.mock.calls[0][0]).toBe(
          pageFour.words[1].text,
        );
        await screen.findByText(manual);
        expect(screen.queryByRole("button", { name: /bật mic/i })).toBeNull();
        expect(speechRecorderMock.prepare).not.toHaveBeenCalled();
        expect(speechRecorderMock.start).not.toHaveBeenCalled();
        expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
        await user.click(screen.getByRole("button", { name: "Đọc tiếp" }));
        await waitFor(() =>
          expect(
            services.readingService.createRetryEvent,
          ).toHaveBeenCalledOnce(),
        );
        expect(services.readingService.createRetryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: TEST_SESSION_ID,
            wordId: pageFour.words[1].word_id,
            status: "UNCERTAIN",
            metadata: expect.objectContaining({
              skip_reason: "TECHNICAL_OR_MANUAL",
              resolution_status: "UNRESOLVED",
              incorrect_retry_count: 1,
            }),
          }),
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("replays an interrupted retry word without opening another attempt or microphone", async () => {
      const user = userEvent.setup();
      restoreWrongWordPrompt();
      renderReading("ready");
      const accept = await screen.findByRole("button", {
        name: "Đồng ý, đọc lại",
      });
      speechPlayerMock.play
        .mockClear()
        .mockRejectedValueOnce(interruptedAudio());
      await user.click(accept);
      await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalledOnce());
      const replay = await screen.findByRole("button", { name: "Nghe lại" });
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      speechRecorderMock.prepare.mockClear();
      await user.click(replay);
      await waitFor(() =>
        expect(speechPlayerMock.play).toHaveBeenCalledTimes(2),
      );
      expect(speechPlayerMock.play.mock.calls[1][0]).toBe(
        speechPlayerMock.play.mock.calls[0][0],
      );
      expect(screen.queryByText(/Âm thanh bị gián đoạn/)).toBeNull();
      expect(speechRecorderMock.prepare).not.toHaveBeenCalled();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    });

    it("stops the yes/no listener and its pending restart when the tab is hidden", async () => {
      const setHidden = mockVisibility();
      class PromptRecognition {
        static instances: PromptRecognition[] = [];
        onerror: ((event: { error?: string }) => void) | null = null;
        onend: (() => void) | null = null;
        start = vi.fn();
        stop = vi.fn();
        constructor() {
          PromptRecognition.instances.push(this);
        }
      }
      Object.defineProperty(window, "SpeechRecognition", {
        configurable: true,
        value: PromptRecognition,
      });
      const originalAudioContext = window.AudioContext;
      Object.defineProperty(window, "AudioContext", {
        configurable: true,
        value: class FakeAudioContext {},
      });
      try {
        restoreWrongWordPrompt();
        renderReading("ready");
        const retry = await screen.findByRole("button", {
          name: "Đồng ý, đọc lại",
        });
        await waitFor(() =>
          expect(PromptRecognition.instances[0]?.start).toHaveBeenCalledOnce(),
        );
        const prompt = PromptRecognition.instances[0];
        vi.useFakeTimers();
        act(() => {
          prompt.onerror?.({ error: "no-speech" });
          prompt.onend?.();
        });
        await setHidden(true);
        await setHidden(false);
        await advanceSeconds(1);
        expect(prompt.start).toHaveBeenCalledOnce();
        expect(prompt.stop).toHaveBeenCalledOnce();
        expect(PromptRecognition.instances).toHaveLength(1);
        expect(retry).toBeEnabled();
        expect(speechRecorderMock.start).not.toHaveBeenCalled();
        expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        Object.defineProperty(window, "AudioContext", {
          configurable: true,
          value: originalAudioContext,
        });
      }
    });

    it("keeps the countdown running on a visible visibilitychange event", async () => {
      const setHidden = mockVisibility();
      renderReading("ready");
      const start = await screen.findByRole("button", { name: "Bắt đầu đọc" });
      vi.useFakeTimers();
      try {
        await act(async () => fireEvent.click(start));
        await advanceSeconds(2);
        await setHidden(false);
        await advanceSeconds(2);
        expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("does not start a second recorder when countdown ends during microphone setup", async () => {
    let finishStart: () => void = () => undefined;
    speechRecorderMock.start.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishStart = resolve;
        }),
    );
    renderReading("ready");
    const startButton = await screen.findByRole("button", {
      name: "Bắt đầu đọc",
    });
    vi.useFakeTimers();
    try {
      await act(async () => {
        fireEvent.click(startButton);
      });
      act(() => {
        fireEvent.click(
          screen.getByRole("button", {
            name: "Bé đọc với nhận diện giọng nói",
          }),
        );
      });
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      for (let tick = 0; tick < 5; tick += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
        });
      }
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
    } finally {
      await act(async () => finishStart());
      vi.useRealTimers();
    }
  });

  it("cancels pending microphone setup before finishing an empty session", async () => {
    let finishStart: () => void = () => undefined;
    speechRecorderMock.start.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishStart = resolve;
        }),
    );
    renderReading("ready");
    const start = await screen.findByRole("button", { name: "Bắt đầu đọc" });
    vi.useFakeTimers();
    try {
      await act(async () => fireEvent.click(start));
      for (let tick = 0; tick < 5; tick += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
        });
      }
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      await act(async () =>
        fireEvent.click(
          screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
        ),
      );
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "Lưu và dừng" })),
      );
      expect(services.readingService.finish).toHaveBeenCalledOnce();
      const browserConstructor = vi.fn();
      Object.defineProperty(window, "SpeechRecognition", {
        configurable: true,
        value: browserConstructor,
      });
      await act(async () => finishStart());
      expect(browserConstructor).not.toHaveBeenCalled();
      expect(compareTranscriptMock).not.toHaveBeenCalled();
    } finally {
      await act(async () => finishStart());
      vi.useRealTimers();
    }
  });

  it("ignores microphone setup that resolves after the reading screen unmounts", async () => {
    let finishStart: () => void = () => undefined;
    speechRecorderMock.start.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishStart = resolve;
        }),
    );
    const { unmount } = renderReading("reading");
    const button = await screen.findByRole("button", {
      name: "Bé đọc với nhận diện giọng nói",
    });
    fireEvent.click(button);
    expect(speechRecorderMock.start).toHaveBeenCalledOnce();
    const browserConstructor = vi.fn();
    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: browserConstructor,
    });
    unmount();
    speechRecorderMock.cancel.mockClear();
    await act(async () => finishStart());
    expect(browserConstructor).not.toHaveBeenCalled();
    expect(speechRecorderMock.cancel).toHaveBeenCalled();
    expect(compareTranscriptMock).not.toHaveBeenCalled();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
  });

  it("does not restart an obsolete browser recognizer after a TTS handoff", async () => {
    class Recognition {
      static instances: Recognition[] = [];
      onresult = null;
      onerror = null;
      onend: (() => void) | null = null;
      start = vi.fn();
      constructor() {
        Recognition.instances.push(this);
      }
      stop() {
        this.onend?.();
      }
    }
    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: Recognition,
    });
    const user = userEvent.setup();
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    expect(Recognition.instances).toHaveLength(1);
    const old = Recognition.instances[0];
    const callbacks: Array<() => void> = [];
    const originalTimeout = globalThis.setTimeout.bind(globalThis);
    const spy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation((callback, delay, ...args) => {
        if (delay === 80) {
          callbacks.push(() => callback(...args));
          return originalTimeout(() => undefined, 0);
        }
        return originalTimeout(callback, delay, ...args);
      });
    try {
      act(() => old.onend?.());
      expect(callbacks).toHaveLength(1);
      await user.click(screen.getByRole("button", { name: "Bé" }));
      await waitFor(() => expect(Recognition.instances).toHaveLength(2));
      act(() => callbacks[0]());
      expect(old.start).toHaveBeenCalledOnce();
      expect(Recognition.instances[1].start).toHaveBeenCalledOnce();
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("opens the reading controls after start without claiming the microphone is already recording", async () => {
    const user = userEvent.setup();
    renderReading("ready");
    expect(
      await screen.findByRole("heading", { level: 1, name: bookFixture.title }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Microphone sẽ bật khi bắt đầu đọc."),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Bắt đầu đọc" }));
    expect(
      await screen.findByRole("navigation", { name: "Điều khiển buổi đọc" }),
    ).toBeInTheDocument();
    expect(services.readingSocketAdapter.sendControl).toHaveBeenCalledWith(
      TEST_SESSION_ID,
      "start",
    );
    expect(screen.getByText("Mình đang chờ bé")).toBeInTheDocument();
    expect(screen.queryByText("Mình đang nghe bé đọc")).not.toBeInTheDocument();
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Trạng thái kết nối: đã kết nối\./),
    ).toBeInTheDocument();
  });

  it("shows the selected range and navigates only to a saved next page", async () => {
    const user = userEvent.setup();
    renderReading("reading");

    expect(await screen.findByText(/Đọc trang 4–5/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Trang trước" })).toBeDisabled();
    const nextButton = screen.getByRole("button", { name: "Trang tiếp theo" });
    expect(nextButton).toBeEnabled();

    await user.click(nextButton);

    await waitFor(() => {
      expect(services.readingService.navigateToPage).toHaveBeenCalledWith(
        TEST_SESSION_ID,
        pageFive.page_id,
      );
    });
  });

  it.each([true, false])(
    "manual page turn reuses only a confirmed matching prefetch (matching=%s)",
    async (matchesRevision) => {
      const prefetchedPage = matchesRevision
        ? pageFive
        : { ...pageFive, page_revision_id: pageFour.page_revision_id };
      const prefetchPage = vi.fn().mockResolvedValue(prefetchedPage);
      services.pageMatchService.prefetchPage = prefetchPage;
      const committed = Promise.withResolvers<ReadingSessionPageProgressDTO>();
      const fallbackPage = Promise.withResolvers<ReadingPageDTO>();
      services.readingService.getCurrentPage
        .mockResolvedValueOnce(pageFour)
        .mockReturnValue(fallbackPage.promise);
      services.readingService.navigateToPage.mockReturnValueOnce(
        committed.promise,
      );
      const user = userEvent.setup();
      renderReading("reading");
      try {
        await screen.findByLabelText("Trang sách 4");
        await waitFor(() =>
          expect(prefetchPage).toHaveBeenCalledWith(
            TEST_SESSION_ID,
            pageFive.page_id,
            pageFive.page_revision_id,
            expect.any(AbortSignal),
          ),
        );
        await user.click(
          screen.getByRole("button", { name: "Trang tiếp theo" }),
        );
        await waitFor(() =>
          expect(services.readingService.navigateToPage).toHaveBeenCalledOnce(),
        );
        expect(screen.getByLabelText("Trang sách 4")).toBeVisible();
        expect(screen.queryByLabelText("Trang sách 5")).not.toBeInTheDocument();
        const initialCalls =
          services.readingService.getCurrentPage.mock.calls.length;
        await act(async () =>
          committed.resolve({
            ...pageProgressFixture,
            current_page_id: pageFive.page_id,
            current_page_number: pageFive.page_number,
            current_index: 1,
          }),
        );
        if (matchesRevision) {
          expect(
            await screen.findByLabelText("Trang sách 5", {}, { timeout: 1000 }),
          ).toBeVisible();
          expect(services.readingService.getCurrentPage).toHaveBeenCalledTimes(
            initialCalls,
          );
        } else {
          await waitFor(() =>
            expect(
              services.readingService.getCurrentPage,
            ).toHaveBeenCalledTimes(initialCalls + 1),
          );
          expect(
            screen.queryByLabelText("Trang sách 5"),
          ).not.toBeInTheDocument();
          await act(async () => fallbackPage.resolve(pageFive));
          expect(await screen.findByLabelText("Trang sách 5")).toBeVisible();
        }
      } finally {
        fallbackPage.resolve(pageFive);
      }
    },
  );

  it.each([
    ["manual", false],
    ["automatic", false],
    ["automatic", true],
  ] as const)(
    "preserves first-page errors across %s page transitions (retry a partial write: %s)",
    async (transition, retryPartialWrite) => {
      class Recognition {
        static instances: Recognition[] = [];
        onresult:
          | ((event: {
              resultIndex: number;
              results: Array<{ isFinal: boolean; 0: { transcript: string } }>;
            }) => void)
          | null = null;
        onerror: ((event: { error: string }) => void) | null = null;
        onend: (() => void) | null = null;
        start = vi.fn();
        constructor() {
          Recognition.instances.push(this);
        }
        stop() {
          this.onend?.();
        }
        say(text: string) {
          this.onresult?.({
            resultIndex: 0,
            results: [{ isFinal: true, 0: { transcript: text } }],
          });
        }
      }
      Object.defineProperty(window, "SpeechRecognition", {
        configurable: true,
        value: Recognition,
      });
      const nextProgress: ReadingSessionPageProgressDTO = {
        ...pageProgressFixture,
        current_page_id: pageFive.page_id,
        current_page_number: 5,
        current_index: 1,
        completed_pages: transition === "automatic" ? 1 : 0,
        pages: [
          pageProgressFixture.pages[0],
          { ...pageProgressFixture.pages[1], status: "IN_PROGRESS" },
        ],
      };
      services.readingService.getCurrentPage
        .mockResolvedValueOnce(pageFour)
        .mockResolvedValue(pageFive);
      services.readingService.getPageProgress
        .mockResolvedValueOnce(pageProgressFixture)
        .mockResolvedValue(nextProgress);
      services.readingService.navigateToPage.mockResolvedValue(nextProgress);
      const completedFirst = await services.readingService.completeCurrentPage(
        TEST_SESSION_ID,
        pageFour.page_id,
      );
      services.readingService.completeCurrentPage
        .mockClear()
        .mockImplementation(async (_sessionId, pageId) =>
          pageId === pageFour.page_id
            ? completedFirst
            : {
                ...nextProgress,
                pages: [
                  nextProgress.pages[0],
                  { ...nextProgress.pages[1], status: "COMPLETED" },
                ],
              },
        );
      speechServiceMock.transcribe.mockResolvedValue({
        text: "Bé nhỏ đang",
        words: [],
      });
      if (retryPartialWrite) {
        compareTranscriptMock
          .mockResolvedValueOnce({
            page_id: pageFour.page_id,
            page_revision_id: pageFour.page_revision_id,
          })
          .mockRejectedValueOnce(new Error("Only the second page failed"));
      }
      const user = userEvent.setup();
      renderReading("reading");
      await user.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      const old = Recognition.instances[0];
      act(() => old.say(transition === "manual" ? "Bé nhỏ" : "Bé nhỏ đang"));
      if (transition === "manual") {
        await user.click(
          screen.getByRole("button", { name: "Trang tiếp theo" }),
        );
      }
      await screen.findByLabelText("Trang sách 5");
      if (transition === "automatic") {
        await waitFor(() =>
          expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
        );
        expect(
          screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
        ).toBeInTheDocument();
      } else {
        await user.click(
          screen.getByRole("button", {
            name: "Bé đọc với nhận diện giọng nói",
          }),
        );
      }
      expect(Recognition.instances).toHaveLength(2);
      const current = Recognition.instances[1];
      speechServiceMock.transcribe.mockResolvedValue({
        text: "Bé mèo nhỏ đang",
        words: [],
      });
      act(() => {
        old.onerror?.({ error: "not-allowed" });
        old.say("Bé mèo nhỏ đang");
        current.say("Bé mèo nhỏ đang");
      });
      if (retryPartialWrite) {
        await screen.findByText(/Chưa lưu được bài đọc/);
        expect(services.readingService.finish).not.toHaveBeenCalled();
        await user.click(screen.getByRole("button", { name: "Lưu và dừng" }));
      }
      await user.click(await screen.findByRole("button", { name: "Bỏ qua" }));
      await screen.findByText(
        transition === "manual" ? /Đúng 6\/8 từ/ : /Đúng 7\/8 từ/,
        {},
        { timeout: 5000 },
      );
      expect(compareTranscriptMock).toHaveBeenCalledTimes(
        retryPartialWrite ? 3 : 2,
      );
      if (retryPartialWrite) {
        expect(
          compareTranscriptMock.mock.calls.map((args) => args[3].page_id),
        ).toEqual([pageFour.page_id, pageFive.page_id, pageFive.page_id]);
        expect(compareTranscriptMock.mock.calls[2]).toEqual(
          compareTranscriptMock.mock.calls[1],
        );
      }
      expect(compareTranscriptMock).toHaveBeenCalledWith(
        TEST_SESSION_ID,
        // The report must preserve the exact finals used for each page's
        // initial assessment, including a manually stopped partial capture.
        transition === "manual" ? "Bé nhỏ" : "Bé nhỏ đang",
        [],
        {
          page_id: pageFour.page_id,
          page_revision_id: pageFour.page_revision_id,
          initial_assessment: assessmentFor(pageFour, [
            "CORRECT",
            "OMISSION",
            "CORRECT",
            transition === "manual" ? "OMISSION" : "CORRECT",
          ]),
        },
      );
      expect(compareTranscriptMock).toHaveBeenCalledWith(
        TEST_SESSION_ID,
        "Bé mèo nhỏ đang",
        [],
        {
          page_id: pageFive.page_id,
          page_revision_id: pageFive.page_revision_id,
          initial_assessment: assessmentFor(pageFive),
        },
      );
    },
  );

  it("keeps the page-save failure visible when final speech arrives during microphone startup", async () => {
    class Recognition {
      static started = false;
      static stops = 0;
      onresult:
        | ((event: {
            resultIndex: number;
            results: Array<{
              isFinal: boolean;
              0: { transcript: string; confidence: number };
            }>;
          }) => void)
        | null = null;
      onerror: ((event: { error: string }) => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        if (Recognition.started) return;
        Recognition.started = true;
        // The provider can return a final before startListening's promise
        // settles, e.g. when an already-running recognizer delivers queued speech.
        this.onresult?.({
          resultIndex: 0,
          results: [
            {
              isFinal: true,
              0: { transcript: "Bé mèo nhỏ đang", confidence: 0.95 },
            },
          ],
        });
      }
      stop() {
        Recognition.stops += 1;
        this.onend?.();
      }
    }
    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: Recognition,
    });
    const nextProgress: ReadingSessionPageProgressDTO = {
      ...pageProgressFixture,
      current_page_id: pageFive.page_id,
      current_page_number: 5,
      current_index: 1,
      completed_pages: 1,
      pages: [
        { ...pageProgressFixture.pages[0], status: "COMPLETED" },
        { ...pageProgressFixture.pages[1], status: "IN_PROGRESS" },
      ],
    };
    services.readingService.getCurrentPage
      .mockResolvedValueOnce(pageFour)
      .mockResolvedValue(pageFive);
    services.readingService.getPageProgress
      .mockResolvedValueOnce(pageProgressFixture)
      .mockResolvedValue(nextProgress);
    speechRecorderMock.stop.mockResolvedValue(null);
    services.readingService.completeCurrentPage.mockImplementationOnce(
      async () => {
        window.dispatchEvent(new Event("offline"));
        throw new Error("Temporary network outage");
      },
    );
    const user = userEvent.setup();
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    await waitFor(() =>
      expect(
        services.readingService.completeCurrentPage,
      ).toHaveBeenCalledOnce(),
    );
    expect(await screen.findByText(/Chưa lưu được trang này/i)).toBeVisible();
    expect(screen.getByLabelText("Trang sách 4")).toBeVisible();
    expect(Recognition.stops).toBe(1);
    expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
    expect(services.pageMatchService.selectPage).not.toHaveBeenCalled();
    expect(services.readingService.completeCurrentPage).toHaveBeenCalledOnce();
    for (const word of pageFour.words) {
      expect(screen.getByRole("button", { name: word.text })).toHaveAttribute(
        "data-reading-state",
        "correct",
      );
    }
    await act(async () => window.dispatchEvent(new Event("online")));
    expect(await screen.findByLabelText("Trang sách 5")).toBeVisible();
    expect(services.readingService.completeCurrentPage.mock.calls).toEqual([
      [TEST_SESSION_ID, pageFour.page_id],
      [TEST_SESSION_ID, pageFour.page_id],
    ]);
    expect(
      services.pageMatchService.selectPage,
    ).toHaveBeenCalledExactlyOnceWith(TEST_SESSION_ID, pageFive.page_id);
    expect(
      screen.queryByText(/Chưa lưu được trang này/i),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Kết thúc buổi đọc" }));
    await user.click(
      await screen.findByRole("button", { name: "Lưu và dừng" }),
    );
    await waitFor(() =>
      expect(compareTranscriptMock).toHaveBeenCalledExactlyOnceWith(
        TEST_SESSION_ID,
        "Bé mèo nhỏ đang",
        [],
        {
          page_id: pageFour.page_id,
          page_revision_id: pageFour.page_revision_id,
          initial_assessment: assessmentFor(pageFour),
        },
      ),
    );
  });

  it("does not apply a late first-page STT response to the next page", async () => {
    let resolveTranscript: (value: { text: string; words: [] }) => void = () =>
      undefined;
    speechServiceMock.transcribe.mockImplementationOnce(
      () =>
        new Promise<{ text: string; words: [] }>((resolve) => {
          resolveTranscript = resolve;
        }),
    );
    let cancelSamplePlayback: ((error: Error) => void) | null = null;
    speechPlayerMock.play.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          speechPlayerMock.isPlaying = true;
          cancelSamplePlayback = reject;
        }),
    );
    speechPlayerMock.stop.mockImplementation(() => {
      speechPlayerMock.isPlaying = false;
      cancelSamplePlayback?.(new DOMException("Stopped", "AbortError"));
      cancelSamplePlayback = null;
    });
    services.readingService.getCurrentPage
      .mockResolvedValueOnce(pageFour)
      .mockResolvedValue(pageFive);
    services.readingService.navigateToPage.mockResolvedValue({
      ...pageProgressFixture,
      current_page_id: pageFive.page_id,
      current_page_number: 5,
      current_index: 1,
    });
    const user = userEvent.setup();
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    // A word sample stops capture without blocking TTS playback on slow STT;
    // page navigation can still overlap its background STT request.
    await user.click(screen.getByRole("button", { name: "Bé" }));
    await waitFor(() => {
      expect(speechServiceMock.transcribe).toHaveBeenCalledOnce();
      expect(speechPlayerMock.play).toHaveBeenCalledWith("Bé", {
        wordSample: true,
      });
    });
    await user.click(screen.getByRole("button", { name: "Trang tiếp theo" }));
    await screen.findByLabelText("Trang sách 5");
    expect(speechRecorderMock.stop).toHaveBeenCalledOnce();
    expect(speechServiceMock.transcribe).toHaveBeenCalledOnce();
    await act(async () =>
      resolveTranscript({ text: "Bé mèo nhỏ đang", words: [] }),
    );
    const nextWord = screen.getByRole("button", { name: "Bé" });
    expect(nextWord.className).not.toContain("bg-green-200");
    expect(nextWord.className).not.toContain("bg-success-surface");
    expect(speechRecorderMock.start).toHaveBeenCalledOnce();
    expect(services.readingService.completeCurrentPage).not.toHaveBeenCalled();
  });

  it("does not turn an unread completed page into child omissions", async () => {
    services.readingService.getCurrentPage.mockResolvedValue(pageFive);
    services.readingService.getPageProgress.mockResolvedValue({
      ...pageProgressFixture,
      current_page_id: pageFive.page_id,
      current_page_number: 5,
      current_index: 1,
    });
    services.readingService.completeCurrentPage.mockResolvedValue({
      ...pageProgressFixture,
      current_page_id: pageFive.page_id,
      current_page_number: 5,
      current_index: 1,
      pages: [
        pageProgressFixture.pages[0],
        { ...pageProgressFixture.pages[1], status: "COMPLETED" },
      ],
    });
    const user = userEvent.setup();
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", { name: "Đánh dấu trang đã đọc xong" }),
    );
    await waitFor(() =>
      expect(
        services.readingService.completeCurrentPage,
      ).toHaveBeenCalledOnce(),
    );
    await user.click(screen.getByRole("button", { name: "Kết thúc buổi đọc" }));
    await user.click(
      await screen.findByRole("button", { name: "Lưu và dừng" }),
    );
    await waitFor(() =>
      expect(services.readingService.finish).toHaveBeenCalledOnce(),
    );
    expect(compareTranscriptMock).not.toHaveBeenCalled();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    expect(
      screen.queryByText(/Bé còn 4 từ cần đọc lại/),
    ).not.toBeInTheDocument();
  });

  it.each(["pause", "microphone-stop"] as const)(
    "continues sequential alignment after a partial-reading %s",
    async (action) => {
      services.readingService.getPageProgress.mockResolvedValue({
        ...pageProgressFixture,
        persisted: false,
      });
      speechServiceMock.transcribe
        .mockResolvedValueOnce({ text: "Bé", words: [] })
        .mockResolvedValueOnce({ text: "mèo nhỏ đang", words: [] });
      const user = userEvent.setup();
      renderReading("reading");
      await user.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      await user.click(
        screen.getByRole("button", {
          name:
            action === "pause"
              ? "Tạm dừng buổi đọc"
              : "Dừng nhận diện giọng nói",
        }),
      );
      if (action === "pause") {
        await user.click(
          await screen.findByRole("button", { name: "Đọc tiếp" }),
        );
      }
      await user.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      await user.click(
        screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
      );
      await user.click(
        await screen.findByRole("button", { name: "Lưu và dừng" }),
      );
      await waitFor(() =>
        expect(services.readingService.finish).toHaveBeenCalledOnce(),
      );
      expect(
        await screen.findByText(/Đúng 4\/4 từ/, {}, { timeout: 5000 }),
      ).toBeInTheDocument();
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
      expect(compareTranscriptMock).toHaveBeenCalledWith(
        TEST_SESSION_ID,
        "Bé mèo nhỏ đang",
        [],
        {
          page_id: pageFour.page_id,
          page_revision_id: pageFour.page_revision_id,
          initial_assessment: assessmentFor(pageFour),
        },
      );
    },
  );

  it.each([
    "SILENCE",
    "LOW_VOLUME",
    "BACKGROUND_NOISE",
    "INVALID_AUDIO",
    "AUDIO_TOO_SHORT",
  ])("does not upload or score %s capture", async (status) => {
    services.readingService.getPageProgress.mockResolvedValue({
      ...pageProgressFixture,
      persisted: false,
    });
    speechRecorderMock.getQuality.mockReturnValue({ status, durationMs: 1200 });
    speechServiceMock.transcribe.mockResolvedValue({
      text: "Bé chó nhỏ đang",
      words: [],
    });
    const user = userEvent.setup();
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Kết thúc buổi đọc" }));
    await user.click(
      await screen.findByRole("button", { name: "Lưu và dừng" }),
    );
    await waitFor(() =>
      expect(services.readingService.finish).toHaveBeenCalledOnce(),
    );
    expect(speechServiceMock.transcribe).not.toHaveBeenCalled();
    expect(compareTranscriptMock).not.toHaveBeenCalled();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
  });

  it("keeps confirmed words and records unknown words after a failed later capture", async () => {
    services.readingService.getPageProgress.mockResolvedValue({
      ...pageProgressFixture,
      persisted: false,
    });
    speechServiceMock.transcribe
      .mockResolvedValueOnce({ text: "Bé", words: [] })
      .mockRejectedValueOnce(new Error("offline"));
    const user = userEvent.setup();
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    await user.click(
      screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
    );
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Kết thúc buổi đọc" }));
    await user.click(
      await screen.findByRole("button", { name: "Lưu và dừng" }),
    );
    await waitFor(() =>
      expect(services.readingService.finish).toHaveBeenCalledOnce(),
    );
    expect(compareTranscriptMock).toHaveBeenCalledExactlyOnceWith(
      TEST_SESSION_ID,
      "Bé",
      [],
      {
        page_id: pageFour.page_id,
        page_revision_id: pageFour.page_revision_id,
        initial_assessment: assessmentFor(pageFour, [
          "CORRECT",
          "UNCERTAIN",
          "UNCERTAIN",
          "UNCERTAIN",
        ]),
      },
    );
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
  });

  it("keeps untouched words neutral after an unclear capture and scores later clear speech", async () => {
    services.readingService.getPageProgress.mockResolvedValue({
      ...pageProgressFixture,
      persisted: false,
    });
    const clearWords = ["mèo", "nhỏ", "đan"].map((text, index) => ({
      text,
      start: index * 0.3,
      end: index * 0.3 + 0.24,
      logprob: -0.09,
    }));
    speechServiceMock.transcribe
      .mockResolvedValueOnce({ text: "", words: [] })
      .mockResolvedValueOnce({ text: "mèo nhỏ đan", words: clearWords });
    const user = userEvent.setup();
    renderReading("reading");
    const start = { name: "Bé đọc với nhận diện giọng nói" };
    const stop = { name: "Dừng nhận diện giọng nói" };
    await user.click(await screen.findByRole("button", start));
    await user.click(await screen.findByRole("button", stop));
    expect(screen.getByRole("button", { name: "đang" })).toHaveAttribute(
      "data-reading-state",
      "unread",
    );
    await user.click(await screen.findByRole("button", start));
    await user.click(await screen.findByRole("button", stop));
    await user.click(screen.getByRole("button", { name: "Kết thúc buổi đọc" }));
    await user.click(
      await screen.findByRole("button", { name: "Lưu và dừng" }),
    );
    await waitFor(() =>
      expect(compareTranscriptMock).toHaveBeenCalledWith(
        TEST_SESSION_ID,
        "mèo nhỏ đan",
        clearWords,
        {
          page_id: pageFour.page_id,
          page_revision_id: pageFour.page_revision_id,
          initial_assessment: assessmentFor(pageFour, [
            "UNCERTAIN",
            "CORRECT",
            "CORRECT",
            "MISPRONUNCIATION",
          ]),
        },
      ),
    );
    expect(screen.getByRole("button", { name: "đang" })).toHaveClass(
      "bg-red-200",
    );
  });

  it("keeps a correct word green after a pause and still marks a separate repetition", async () => {
    speechServiceMock.transcribe.mockResolvedValue({
      text: "Bé Bé mèo nhỏ",
      words: [
        { text: "Bé", start: 0, end: 0.2 },
        { text: "Bé", start: 0.2, end: 0.4 },
        { text: "mèo", start: 0.4, end: 0.6 },
        { text: "nhỏ", start: 3.1, end: 3.5 },
      ],
    });
    const user = userEvent.setup();
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    await user.click(
      await screen.findByRole("button", { name: "Dừng nhận diện giọng nói" }),
    );
    expect(screen.getByRole("button", { name: "Bé" })).toHaveAttribute(
      "data-reading-state",
      "repeated",
    );
    expect(screen.getByRole("button", { name: "Bé" })).toHaveClass(
      "bg-purple-200",
    );
    expect(screen.getByRole("button", { name: "nhỏ" })).toHaveAttribute(
      "data-reading-state",
      "correct",
    );
    expect(screen.getByRole("button", { name: "nhỏ" })).toHaveClass(
      "bg-success-surface",
    );
    expect(screen.getByRole("button", { name: "mèo" })).toHaveAttribute(
      "data-reading-state",
      "correct",
    );
  });

  it("preserves the first completed page assessment when revisiting and reading it correctly", async () => {
    const nextProgress = {
      ...pageProgressFixture,
      current_page_id: pageFive.page_id,
      current_page_number: 5,
      current_index: 1,
    };
    services.readingService.getCurrentPage
      .mockResolvedValueOnce(pageFour)
      .mockResolvedValueOnce(pageFive)
      .mockResolvedValue(pageFour);
    services.readingService.navigateToPage
      .mockResolvedValueOnce(nextProgress)
      .mockResolvedValueOnce(pageProgressFixture);
    speechServiceMock.transcribe
      .mockResolvedValueOnce({ text: "Bé chó nhỏ đang", words: [] })
      .mockResolvedValueOnce({ text: "Bé mèo nhỏ đang", words: [] });
    const user = userEvent.setup();
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Trang tiếp theo" }));
    await screen.findByLabelText("Trang sách 5");
    await user.click(screen.getByRole("button", { name: "Trang trước" }));
    await screen.findByLabelText("Trang sách 4");
    await user.click(
      screen.getByRole("button", { name: "Bé đọc với nhận diện giọng nói" }),
    );
    await user.click(screen.getByRole("button", { name: "Kết thúc buổi đọc" }));
    await user.click(
      await screen.findByRole("button", { name: "Lưu và dừng" }),
    );
    await waitFor(() =>
      expect(compareTranscriptMock).toHaveBeenCalledExactlyOnceWith(
        TEST_SESSION_ID,
        "Bé chó nhỏ đang",
        [],
        {
          page_id: pageFour.page_id,
          page_revision_id: pageFour.page_revision_id,
          initial_assessment: assessmentFor(pageFour, [
            "CORRECT",
            "MISPRONUNCIATION",
            "CORRECT",
            "CORRECT",
          ]),
        },
      ),
    );
    expect(
      await screen.findByText(/Bé còn 1 từ cần đọc lại/),
    ).toBeInTheDocument();
    expect(services.readingService.finish).not.toHaveBeenCalled();
  });

  it("keeps confirmed initial errors eligible for retry after an uncertain later capture", async () => {
    services.readingService.getPageProgress.mockResolvedValue({
      ...pageProgressFixture,
      persisted: false,
    });
    speechServiceMock.transcribe
      .mockResolvedValueOnce({ text: "Bé chó nhỏ", words: [] })
      .mockRejectedValueOnce(new Error("offline"));
    const user = userEvent.setup();
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    await user.click(
      screen.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
    );
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Kết thúc buổi đọc" }));
    await user.click(
      await screen.findByRole("button", { name: "Lưu và dừng" }),
    );
    await waitFor(() =>
      expect(compareTranscriptMock).toHaveBeenCalledExactlyOnceWith(
        TEST_SESSION_ID,
        "Bé chó nhỏ",
        [],
        {
          page_id: pageFour.page_id,
          page_revision_id: pageFour.page_revision_id,
          initial_assessment: assessmentFor(pageFour, [
            "CORRECT",
            "MISPRONUNCIATION",
            "CORRECT",
            "UNCERTAIN",
          ]),
        },
      ),
    );
    expect(
      await screen.findByText(/Bé còn 1 từ cần đọc lại/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "mèo" })).toHaveAttribute(
      "data-reading-state",
      "incorrect",
    );
    expect(screen.getByRole("button", { name: "đang" })).toHaveAttribute(
      "data-reading-state",
      "uncertain",
    );
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    expect(services.readingService.finish).not.toHaveBeenCalled();
  });

  it("counts correctly read repeated words as correct while preserving the repeated transcript", async () => {
    services.readingService.getPageProgress.mockResolvedValue({
      ...pageProgressFixture,
      persisted: false,
    });
    speechServiceMock.transcribe.mockResolvedValue({
      text: "Bé mèo mèo nhỏ đang",
      words: [],
    });
    const user = userEvent.setup();
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Kết thúc buổi đọc" }));
    await user.click(
      await screen.findByRole("button", { name: "Lưu và dừng" }),
    );
    await waitFor(() =>
      expect(compareTranscriptMock).toHaveBeenCalledExactlyOnceWith(
        TEST_SESSION_ID,
        "Bé mèo mèo nhỏ đang",
        [],
        {
          page_id: pageFour.page_id,
          page_revision_id: pageFour.page_revision_id,
          initial_assessment: assessmentFor(pageFour).map((word, index) =>
            index === 1 ? { ...word, repeated: true } : word,
          ),
        },
      ),
    );
    expect(
      await screen.findByText(/Đúng 4\/4 từ/, {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
  });

  it.each(["low-confidence", "empty", "other-language"])(
    "does not score %s provider speech",
    async (kind) => {
      services.readingService.getPageProgress.mockResolvedValue({
        ...pageProgressFixture,
        persisted: false,
      });
      speechServiceMock.transcribe.mockResolvedValue({
        text: kind === "empty" ? "" : "Bé chó nhỏ đang",
        language_code: kind === "other-language" ? "en" : "vi",
        words:
          kind === "low-confidence"
            ? [{ text: "chó", start: 0, end: 1, logprob: -5 }]
            : [],
      });
      const user = userEvent.setup();
      renderReading("reading");
      await user.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      await user.click(
        screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
      );
      await user.click(
        await screen.findByRole("button", { name: "Lưu và dừng" }),
      );
      await waitFor(() =>
        expect(services.readingService.finish).toHaveBeenCalledOnce(),
      );
      expect(compareTranscriptMock).not.toHaveBeenCalled();
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    },
  );

  it("lets the child explicitly confirm the current page completion", async () => {
    const user = userEvent.setup();
    services.readingService.getCurrentPage.mockResolvedValue(pageFive);
    services.readingService.getPageProgress.mockResolvedValue({
      ...pageProgressFixture,
      current_page_id: pageFive.page_id,
      current_page_number: pageFive.page_number,
      current_index: 1,
      pages: [
        {
          ...pageProgressFixture.pages[0],
          status: "COMPLETED",
          completed_at: "2026-10-21T07:00:00Z",
        },
        {
          ...pageProgressFixture.pages[1],
          status: "IN_PROGRESS",
          started_at: "2026-10-21T07:00:00Z",
        },
      ],
      completed_pages: 1,
    });
    renderReading("reading");

    const completePageButton = await screen.findByRole("button", {
      name: "Đánh dấu trang đã đọc xong",
    });
    await user.click(completePageButton);

    await waitFor(() => {
      expect(services.readingService.completeCurrentPage).toHaveBeenCalledWith(
        TEST_SESSION_ID,
        pageFive.page_id,
      );
    });
  });

  it("displays supplied paused/reconnecting safety status without adding evidence", async () => {
    const user = userEvent.setup();
    const { container, unmount } = renderReading("paused");
    expect(
      await screen.findByRole("dialog", { name: "Bé đang nghỉ một chút" }),
    ).toBeInTheDocument();
    expect(container.firstElementChild).toHaveAttribute(
      "data-child-error-count",
      "0",
    );
    expect(container.firstElementChild).toHaveAttribute(
      "data-scoring-active",
      "false",
    );
    await user.click(screen.getByRole("button", { name: "Đọc tiếp" }));
    expect(await screen.findByText("Mình đang chờ bé")).toBeInTheDocument();
    expect(screen.queryByText("Mình đang nghe bé đọc")).not.toBeInTheDocument();
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
    expect(services.readingSocketAdapter.sendControl).toHaveBeenCalledWith(
      TEST_SESSION_ID,
      "resume",
    );
    unmount();
    renderReading("reconnecting");
    expect(
      await screen.findByRole("dialog", { name: "Đợi mình một chút nhé…" }),
    ).toHaveTextContent("không tạo lỗi đọc");
  });

  it("never requests camera permission from the reading screen", async () => {
    renderReading("camera-denied");
    expect(await screen.findByText(/Đọc trang/)).toBeInTheDocument();
    expect(
      screen.queryByRole("dialog", { name: "Camera chưa sẵn sàng" }),
    ).not.toBeInTheDocument();
    expect(services.devicePermissionService.retry).not.toHaveBeenCalledWith(
      "camera",
    );
  });

  it("offers safe-exit confirmation without immediately finishing the session", async () => {
    const user = userEvent.setup();
    renderReading("microphone-denied");
    await screen.findByRole("dialog", { name: "Mình chưa nghe thấy giọng bé" });
    await user.click(screen.getByRole("button", { name: "Kết thúc an toàn" }));
    expect(
      screen.getByRole("dialog", { name: "Bé muốn nghỉ hôm nay?" }),
    ).toBeInTheDocument();
    expect(services.readingService.finish).not.toHaveBeenCalled();
  });

  it("offers camera retry and safe exit without a manual page picker", async () => {
    const user = userEvent.setup();
    renderReading("page-confidence-low");
    const dialog = await screen.findByRole("dialog", {
      name: "Mình chưa nhìn rõ trang sách",
    });
    expect(
      within(dialog).getByRole("button", { name: "Thử lại" }),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole("button", { name: "Kết thúc an toàn" }),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole("button", { name: "Chọn trang" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("dialog", { name: "Bé đang đọc trang nào?" }),
    ).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Thử lại" }));
    expect(services.pageMatchService.retryCurrentPage).toHaveBeenCalledWith(
      TEST_SESSION_ID,
    );
    expect(await screen.findByLabelText("Trang sách 4")).toBeInTheDocument();
  });

  it("does not open the microphone when completing an idle page", async () => {
    const user = userEvent.setup();
    renderReading("reading");
    await user.click(
      await screen.findByRole("button", { name: "Đánh dấu trang đã đọc xong" }),
    );
    await screen.findByLabelText("Trang sách 5");
    vi.useFakeTimers();
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      expect(compareTranscriptMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rebinds the highlighted word to the new immutable page revision", async () => {
    renderReading("page-turn");
    const page = await screen.findByLabelText("Trang sách 5");
    await waitFor(() =>
      expect(page).toHaveAttribute(
        "data-page-revision-id",
        pageFive.page_revision_id,
      ),
    );
    expect(page.querySelector('[data-word-id$="000000000503"]')).toBeTruthy();
    expect(page.querySelector('[data-word-id$="000000000403"]')).toBeNull();
  });

  it("reveals the saved answer only after grading and finishes without a second attempt", async () => {
    services.comprehensionService.submitAnswer.mockResolvedValueOnce({
      answer_id: "90000000-0000-4000-8000-000000000001",
      question_id: TEST_QUESTION_ID,
      submitted_answer: "Trên bàn",
      is_correct: false,
      score: 0,
      feedback_code: "TRY_AGAIN",
      correct_answer: "Bên cửa sổ",
    });
    renderReading("question");
    const wrong = await screen.findByRole(
      "button",
      { name: /Trên bàn/ },
      { timeout: 5000 },
    );
    const right = screen.getByRole("button", { name: /Bên cửa sổ/ });
    expect(document.body.textContent).not.toContain("expected_answer");
    expect(right).toHaveAttribute("data-choice-state", "default");
    vi.useFakeTimers();
    try {
      fireEvent.click(wrong);
      expect(wrong).toHaveAttribute("data-choice-state", "checking");
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(wrong).toHaveAttribute("data-choice-state", "wrong");
      expect(right).toHaveAttribute("data-choice-state", "correct");
      expect(right).toBeDisabled();
      fireEvent.click(right);
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(
        services.comprehensionService.submitAnswer,
      ).toHaveBeenCalledExactlyOnceWith(
        TEST_SESSION_ID,
        TEST_QUESTION_ID,
        "Trên bàn",
      );
    } finally {
      vi.useRealTimers();
    }
    expect(
      await screen.findByRole(
        "heading",
        { name: "Buổi đọc đã hoàn thành" },
        { timeout: 5_000 },
      ),
    ).toBeInTheDocument();
  });

  it.each(["parallel withdrawal", "page refusal", "book refusal"])(
    "keeps an online session closed on %s during its first page request",
    async (reason) => {
      const owner = childFixture.parent_id;
      const page = Promise.withResolvers<ReadingPageDTO>();
      const book = Promise.withResolvers<typeof bookFixture>();
      services.readingService.getCurrentPage.mockReturnValueOnce(page.promise);
      services.bookService.get.mockReturnValueOnce(book.promise);
      const denial = new ServiceError({
        code: "RESOURCE_NOT_FOUND",
        status: 404,
        message: "Private refusal",
        request_id: "test",
        retryable: false,
      });
      const reader = render(
        <AuthRuntimeContext.Provider
          value={{
            initialUserId: owner,
            initializationFailure: null,
            isPasswordRecovery: false,
            lastEvent: null,
            mode: "supabase",
            session: null,
            status: "ready",
          }}
        >
          <ReadingScreen
            initialUiState="reading"
            reconnectMode="recover"
            sessionId={TEST_SESSION_ID}
          />
        </AuthRuntimeContext.Provider>,
      );
      try {
        await waitFor(() =>
          expect(services.readingService.getCurrentPage).toHaveBeenCalled(),
        );
        await act(async () => {
          if (reason === "parallel withdrawal") {
            withholdEdition(owner, bookFixture.id);
          }
          if (reason === "page refusal") page.reject(denial);
          else page.resolve(pageFour);
          if (reason === "book refusal") book.reject(denial);
          else book.resolve(bookFixture);
          await Promise.allSettled([page.promise, book.promise]);
        });
        expect(currentEdition(owner, bookFixture.id)).toMatch(/^held:/);
        expect(await screen.findByRole("alert")).toHaveTextContent(
          "Chưa mở được trang này",
        );
        expect(
          reader.container.querySelector("article[data-page-id]"),
        ).toBeNull();
        expect(screen.queryByText("Private refusal")).not.toBeInTheDocument();
      } finally {
        reader.unmount();
        forgetEditions(owner);
      }
    },
  );

  it.each([0, 200, 410, 503])(
    "only tries the saved session after genuine network loss (status %i)",
    async (status) => {
      const connection = vi
        .spyOn(navigator, "onLine", "get")
        .mockReturnValue(true);
      const fallback = vi
        .spyOn(offlineBridge, "resolveOfflineReadingSessionFallback")
        .mockResolvedValue(null);
      services.readingService.get.mockImplementationOnce(async () => {
        connection.mockReturnValue(false);
        throw new ServiceError({
          code: "NETWORK_ERROR",
          status,
          message: "Unavailable",
          request_id: "test",
          retryable: status === 0,
        });
      });
      renderReading("ready");
      expect(
        await screen.findByRole("heading", { name: "Chưa mở được buổi đọc" }),
      ).toBeInTheDocument();
      expect(fallback).toHaveBeenCalledTimes(status === 0 ? 1 : 0);
      expect(services.readingService.getCurrentPage).not.toHaveBeenCalled();
    },
  );

  it("renders safe not-found when the service rejects an inaccessible session", async () => {
    services.readingService.get.mockRejectedValueOnce(
      new ServiceError({
        code: "RESOURCE_NOT_FOUND",
        status: 404,
        message: "Private session details",
        request_id: "test",
        retryable: false,
      }),
    );
    renderReading("ready", "ffffffff-ffff-4fff-8fff-ffffffffffff");
    expect(
      await screen.findByRole("heading", { name: "Không tìm thấy buổi đọc" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/không tồn tại hoặc không thuộc tài khoản hiện tại/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Private session details"),
    ).not.toBeInTheDocument();
    expect(services.readingService.getCurrentPage).not.toHaveBeenCalled();
  });

  it("shows a retryable error instead of a fabricated session for an unavailable service", async () => {
    services.readingService.get.mockRejectedValueOnce(
      new Error("ReadingService is not implemented yet."),
    );
    renderReading("ready");
    expect(
      await screen.findByRole("heading", { name: "Chưa mở được buổi đọc" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Về thư viện" })).toHaveAttribute(
      "href",
      "/books",
    );
    expect(
      screen.queryByText("ReadingService is not implemented yet."),
    ).not.toBeInTheDocument();
    expect(services.readingSocketAdapter.subscribe).not.toHaveBeenCalled();
  });

  it("allows closing the phonics lesson card and clears it on page navigation", async () => {
    services.readingService.getCurrentPage
      .mockResolvedValueOnce(pageFour)
      .mockResolvedValue(pageFive);
    services.readingService.navigateToPage.mockResolvedValue({
      ...pageProgressFixture,
      current_page_id: pageFive.page_id,
      current_page_number: 5,
      current_index: 1,
    });
    const user = userEvent.setup();
    renderReading("reading");

    await user.click(
      await screen.findByRole("button", { name: "Nghe đánh vần" }),
    );
    expect(
      await screen.findByTestId("phonics-lesson-card", {}, { timeout: 5000 }),
    ).toBeVisible();

    await user.click(
      screen.getByRole("button", { name: "Đóng hướng dẫn đánh vần" }),
    );
    expect(screen.queryByTestId("phonics-lesson-card")).toBeNull();

    // Re-open phonics card, then navigate to page 5 -> must clear automatically
    await user.click(screen.getByRole("button", { name: "Nghe đánh vần" }));
    expect(
      await screen.findByTestId("phonics-lesson-card", {}, { timeout: 5000 }),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Trang tiếp theo" }));
    await screen.findByLabelText("Trang sách 5");
    expect(screen.queryByTestId("phonics-lesson-card")).toBeNull();
  });

  it("does not trigger the page sample banner while phonics playback is active and persists reading mode across page turns", async () => {
    let finishPhonics!: () => void;
    const phonicsPlayback = new Promise<void>((resolve) => {
      finishPhonics = resolve;
    });
    speechPlayerMock.play.mockImplementationOnce(() => {
      speechPlayerMock.isPlaying = true;
      return phonicsPlayback;
    });
    services.readingService.getCurrentPage
      .mockResolvedValueOnce({
        ...pageFour,
        image_url: "https://example.test/page-4.png",
        // A text-free flag alone cannot authorize a legacy illustration URL.
        illustration_url: "https://example.test/page-4-art.webp",
        illustration_text_free: true,
      })
      .mockResolvedValue({
        ...pageFive,
        image_url: "https://example.test/page-5.png",
        illustration_url:
          "/studio/assets/55555555-5555-4555-8555-555555555555/media",
        illustration_text_free: true,
      });
    services.readingService.navigateToPage.mockResolvedValue({
      ...pageProgressFixture,
      current_page_id: pageFive.page_id,
      current_page_number: 5,
      current_index: 1,
    });

    const user = userEvent.setup();
    renderReading("reading");

    await screen.findByLabelText("Trang sách 4");
    const switcher = screen.getByTestId("reading-mode-switcher");
    expect(switcher).toBeInTheDocument();
    expect(
      screen.queryByRole("tab", { name: "Đọc có tranh" }),
    ).not.toBeInTheDocument();

    // Start phonics playback -> MUST NOT show the full-page "Đọc mẫu" banner!
    await user.click(screen.getByRole("button", { name: "Nghe đánh vần" }));
    expect(
      await screen.findByTestId("phonics-lesson-card", {}, { timeout: 5000 }),
    ).toBeVisible();
    expect(
      screen.queryByText("Đang phát âm toàn bộ trang sách theo giọng mẫu..."),
    ).not.toBeInTheDocument();

    await act(async () => {
      speechPlayerMock.isPlaying = false;
      finishPhonics();
    });

    // Switch reading mode to ORIGINAL ("Trang gốc đối chiếu") on page 4
    await user.click(screen.getByRole("tab", { name: "Trang gốc đối chiếu" }));
    expect(screen.getByRole("article")).toHaveAttribute(
      "data-reading-mode",
      "ORIGINAL",
    );

    // Turn to page 5 (even with a verified illustration) -> session mode persists as ORIGINAL!
    await user.click(screen.getByRole("button", { name: "Trang tiếp theo" }));
    await screen.findByLabelText("Trang sách 5");
    expect(screen.getByRole("article")).toHaveAttribute(
      "data-reading-mode",
      "ORIGINAL",
    );
    expect(
      screen.getByRole("tab", { name: "Đọc có tranh" }),
    ).toBeInTheDocument();
  });

  it("does not auto-reopen the microphone when handleReadSample fails with a TTS error", async () => {
    let recStartCount = 0;
    class TrackingRecognition {
      onresult: null = null;
      onerror: null = null;
      onend: (() => void) | null = null;
      start() {
        recStartCount += 1;
      }
      stop() {
        this.onend?.();
      }
    }
    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: TrackingRecognition,
    });
    speechPlayerMock.playWithWordTimings.mockRejectedValueOnce(
      new Error("TTS_UNAVAILABLE"),
    );

    const user = userEvent.setup();
    renderReading("reading");

    // Start mic listening first so wasListening = true when tapping "Nghe đọc mẫu"
    await user.click(
      await screen.findByRole("button", {
        name: "Bé đọc với nhận diện giọng nói",
      }),
    );
    await waitFor(() => expect(recStartCount).toBe(1));

    await user.click(
      screen.getByRole("button", { name: "Nghe đọc mẫu cả trang" }),
    );
    expect(
      await screen.findByText(/Mình chưa phát được âm thanh/i),
    ).toBeInTheDocument();
    // Microphone must NOT have been auto-reopened after TTS failure
    expect(recStartCount).toBe(1);
  });

  it("restarts retryPrompt voice listener on no-speech and preserves word #1 TTS when child says Có", async () => {
    class PromptSpeechRecognition {
      static instances: PromptSpeechRecognition[] = [];
      onresult:
        | ((event: {
            resultIndex: number;
            results: Array<{
              isFinal: boolean;
              length: number;
              0: { transcript: string; confidence?: number };
            }>;
          }) => void)
        | null = null;
      onerror: ((event: { error?: string }) => void) | null = null;
      onend: (() => void) | null = null;
      continuous = false;
      interimResults = false;
      lang = "";
      maxAlternatives = 1;
      constructor() {
        PromptSpeechRecognition.instances.push(this);
      }
      start = vi.fn();
      stop = vi.fn(() => {
        this.onend?.();
      });
    }
    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: PromptSpeechRecognition,
    });
    const originalAudioContext = window.AudioContext;
    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      value: class FakeAudioContext {
        createOscillator() {
          return {
            type: "sine",
            frequency: { value: 0 },
            connect: vi.fn(),
            start: vi.fn(),
            stop: vi.fn(),
          };
        }
        createGain() {
          return {
            gain: {
              setValueAtTime: vi.fn(),
              exponentialRampToValueAtTime: vi.fn(),
            },
            connect: vi.fn(),
          };
        }
        get destination() {
          return {};
        }
        get currentTime() {
          return 0;
        }
        close() {
          return Promise.resolve();
        }
      },
    });
    try {
      services.readingService.getCurrentPage.mockResolvedValue(pageFour);
      const user = userEvent.setup();
      renderReading("ready");
      await user.click(
        await screen.findByRole("button", { name: "Bắt đầu đọc" }),
      );
      await user.click(
        await screen.findByRole("button", {
          name: "Bé đọc với nhận diện giọng nói",
        }),
      );
      await waitFor(() =>
        expect(PromptSpeechRecognition.instances.length).toBeGreaterThanOrEqual(
          1,
        ),
      );
      act(() => {
        PromptSpeechRecognition.instances[0].onresult?.({
          resultIndex: 0,
          results: [
            {
              isFinal: true,
              length: 1,
              0: { transcript: "Bé nhỏ đang", confidence: 0.95 },
            },
          ],
        });
      });

      await screen.findByLabelText("Trang sách 5");
      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
        ).toBeEnabled();
      });
      await user.click(
        screen.getByRole("button", { name: "Kết thúc buổi đọc" }),
      );
      await user.click(
        await screen.findByRole(
          "button",
          { name: "Lưu và dừng" },
          { timeout: 5000 },
        ),
      );

      await screen.findByRole("button", { name: "Đồng ý, đọc lại" });
      await waitFor(() =>
        expect(PromptSpeechRecognition.instances.length).toBeGreaterThanOrEqual(
          2,
        ),
      );

      const promptRec =
        PromptSpeechRecognition.instances[
          PromptSpeechRecognition.instances.length - 1
        ];
      await waitFor(() => expect(promptRec.start).toHaveBeenCalledTimes(1));

      // 1) Gentle restart on no-speech (up to 2 retries)
      act(() => {
        promptRec.onerror?.({ error: "no-speech" });
        promptRec.onend?.();
      });
      await waitFor(() => expect(promptRec.start).toHaveBeenCalledTimes(2), {
        timeout: 2000,
      });

      const stopCountBeforeYes = speechPlayerMock.stop.mock.calls.length;

      // 2) Child agrees via voice -> enters retry mode without cutting off retry word #1 TTS via cleanup stop()
      act(() => {
        promptRec.onresult?.({
          resultIndex: 0,
          results: [
            {
              isFinal: true,
              length: 1,
              0: { transcript: "Đồng ý", confidence: 0.95 },
            },
          ],
        });
      });

      await screen.findByText(
        (_, element) =>
          element?.tagName === "P" &&
          element.textContent === "Từ cần luyện mèo",
      );
      expect(speechPlayerMock.stop.mock.calls.length).toBe(stopCountBeforeYes);
    } finally {
      Object.defineProperty(window, "AudioContext", {
        configurable: true,
        value: originalAudioContext,
      });
    }
  });

  function restoreWrongWordPrompt() {
    const getPracticeState = vi.fn().mockResolvedValue({
      session_id: TEST_SESSION_ID,
      legacy_evidence_present: false,
      pages: [
        {
          page_id: pageFour.page_id,
          page_revision_id: pageFour.page_revision_id,
          page_number: 4,
          transcript: "Bé chó nhỏ đang",
          initial_assessment: pageFour.words.map((word, index) => ({
            word_id: word.word_id,
            word_index: word.word_index,
            text: word.text,
            status: index === 1 ? "MISPRONUNCIATION" : "CORRECT",
          })),
        },
      ],
      words: [
        {
          page_id: pageFour.page_id,
          page_revision_id: pageFour.page_revision_id,
          word_id: pageFour.words[1].word_id,
          retry_attempt_count: 1,
          incorrect_retry_count: 1,
          resolution_status: "RETRYING",
        },
      ],
    });
    Object.assign(services.readingService, { getPracticeState });
  }

  it("stopping voice preview inside ReadingVoiceSettings during wrong-word retry falls back cleanly and never auto-opens the retry microphone", async () => {
    restoreWrongWordPrompt();
    speechServiceMock.transcribe.mockResolvedValue({
      text: "",
      language_code: "vi",
      language_probability: 0.2,
      words: [],
    });

    const user = userEvent.setup();
    renderReading("ready");
    await user.click(
      await screen.findByRole("button", { name: "Đồng ý, đọc lại" }),
    );
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1),
    );
    await user.click(
      await screen.findByRole("button", { name: "Dừng nhận diện giọng nói" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Giọng đọc" })).toBeEnabled(),
    );

    speechRecorderMock.start.mockClear();
    let rejectPreviewWithAbort!: () => void;
    speechPlayerMock.playWithWordTimings.mockImplementationOnce(
      async (
        _words: readonly string[],
        _opts: unknown,
        fallback?: () => Promise<void>,
      ) => {
        if (!fallback) {
          throw new Error("Missing fallback callback on handleVoicePreview");
        }
        await fallback();
      },
    );
    speechPlayerMock.play.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectPreviewWithAbort = () => {
            reject(new DOMException("Stopped preview", "AbortError"));
          };
        }),
    );
    speechPlayerMock.stop.mockImplementationOnce(() => {
      rejectPreviewWithAbort?.();
    });

    await user.click(screen.getByRole("button", { name: "Giọng đọc" }));
    await user.click(await screen.findByRole("button", { name: "Nghe thử" }));
    await waitFor(() =>
      expect(speechPlayerMock.play).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          coaching: true,
          cacheScope: "COACHING",
          bypassSessionLock: true,
          utteranceKind: "voice_preview",
        }),
      ),
    );

    await user.click(
      await screen.findByRole("button", { name: "Dừng nghe thử" }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Nghe thử" }),
      ).toBeInTheDocument(),
    );
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
  });
});
