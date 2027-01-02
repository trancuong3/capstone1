import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
  TutorAction,
} from "@/types/reading";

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
    isPaused: false,
    fallbackNotice: null,
    play: vi.fn(),
    playWithWordTimings: vi.fn(),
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

const pageFour: ReadingPageDTO = {
  page_id: "30000000-0000-4000-8000-000000000014",
  page_revision_id: "40000000-0000-4000-8000-000000000014",
  page_number: 4,
  confidence: 0.95,
  width: 600,
  height: 800,
  words: ["Bé", "mèo", "nhỏ"].map((text, index) => ({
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
  page_revision_word_id: pageFour.words[0].word_id,
  tts_text: "Bé",
};

function createReadingFixtures(): ReadingServices {
  return {
    bookService: {
      list: vi.fn().mockResolvedValue([bookFixture]),
      get: vi.fn().mockResolvedValue(bookFixture),
      listPages: vi.fn().mockResolvedValue(previews),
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
      getQuestion: vi.fn().mockResolvedValue({
        question: {
          id: "80000000-0000-4000-8000-000000000001",
          type: "FACTUAL",
          prompt: "Bé mèo nằm ở đâu?",
          page_revision_id: pageFour.page_revision_id,
          source_span: {
            start_word_index: 0,
            end_word_index_exclusive: 3,
            sentence_index: 0,
          },
          difficulty: 1,
          answered: false,
        },
        progress_label: "Câu 1",
        choices: [{ id: "A", label: "Trên bàn", value: "Trên bàn" }],
      }),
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
        message: "OK",
        mediaRecorderSupported: true,
      }),
      retry: vi.fn().mockResolvedValue("ready"),
    },
    pageMatchService: {
      retryCurrentPage: vi.fn().mockResolvedValue(pageFour),
      selectPage: vi.fn().mockResolvedValue(pageFive),
    },
    readingService: {
      create: vi.fn(),
      get: vi.fn().mockResolvedValue({
        ...sessionSummaryFixture,
        state: "PAGE_READY",
        ended_at: null,
        duration_ms: null,
      }),
      getCurrentPage: vi.fn().mockResolvedValue(pageFour),
      getPageProgress: vi.fn().mockResolvedValue(pageProgressFixture),
      navigateToPage: vi.fn().mockResolvedValue({
        ...pageProgressFixture,
        current_page_id: pageFive.page_id,
        current_page_number: pageFive.page_number,
        current_index: 1,
      }),
      completeCurrentPage: vi.fn(),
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
      requestReadExample: vi.fn().mockResolvedValue(tutorAction),
      retryReadExample: vi.fn().mockResolvedValue(tutorAction),
    },
  };
}

describe("M4-B ReadingScreen code-splitting", () => {
  beforeEach(() => {
    servicesHook.mockReset().mockReturnValue(createReadingFixtures());
    speechRecorderMock.prepare.mockReset().mockResolvedValue(undefined);
    speechRecorderMock.start.mockReset().mockResolvedValue(undefined);
    speechRecorderMock.stop.mockReset().mockResolvedValue(new Blob());
    speechPlayerMock.play.mockReset().mockResolvedValue(undefined);
    speechPlayerMock.playWithWordTimings
      .mockReset()
      .mockResolvedValue(undefined);
  });

  it("keeps whole-word fallback audio controls available while the phonics chunk is cold", async () => {
    vi.resetModules();
    const chunkReady = Promise.withResolvers<void>();
    const firstPlay = Promise.withResolvers<void>();
    const replay = Promise.withResolvers<void>();
    let chunkLoaded = false;
    vi.doMock(
      "@/components/reading/phonics-lesson-card",
      async (importOriginal) => {
        await chunkReady.promise;
        chunkLoaded = true;
        return importOriginal();
      },
    );
    const services = createReadingFixtures();
    services.readingService.getCurrentPage = vi.fn().mockResolvedValue({
      ...pageFour,
      text: "12 mèo nhỏ",
      words: pageFour.words.map((word, i) =>
        i === 0 ? { ...word, text: "12" } : word,
      ),
    });
    servicesHook.mockReturnValue(services);
    speechPlayerMock.play
      .mockReturnValueOnce(firstPlay.promise)
      .mockReturnValueOnce(replay.promise);
    try {
      const { ReadingScreen: IsolatedReadingScreen } =
        await import("@/components/reading/reading-screen");
      const user = userEvent.setup();
      render(
        <IsolatedReadingScreen
          initialUiState="reading"
          reconnectMode="recover"
          sessionId={TEST_SESSION_ID}
        />,
      );
      const spell = await screen.findByRole("button", {
        name: "Nghe đánh vần",
      });
      await user.click(spell);
      await waitFor(() =>
        expect(speechPlayerMock.play).toHaveBeenCalledExactlyOnceWith("12", {
          wordSample: true,
        }),
      );
      // The actual lazy chunk cannot resolve until the finally block. The
      // stop control must already be available while the sample is audible.
      const stop = await screen.findByRole("button", { name: "Dừng phát" });
      expect(stop).toBeEnabled();
      expect(chunkLoaded).toBe(false);
      expect(screen.queryByRole("button", { name: "Nghe từ" })).toBeNull();
      await user.click(spell);
      await user.click(screen.getByRole("button", { name: "12" }));
      expect(speechPlayerMock.play).toHaveBeenCalledOnce();
      expect(screen.getByRole("button", { name: "Dừng phát" })).toBe(stop);
      speechPlayerMock.stop.mockClear();
      await user.click(stop);
      expect(speechPlayerMock.stop).toHaveBeenCalled();
      expect(speechPlayerMock.play).toHaveBeenCalledOnce();
      await act(async () => firstPlay.resolve());
      const listen = await screen.findByRole("button", { name: "Nghe từ" });
      expect(listen).toBeEnabled();
      expect(listen).toBe(stop);

      await user.click(listen);
      await waitFor(() =>
        expect(speechPlayerMock.play).toHaveBeenCalledTimes(2),
      );
      expect(speechPlayerMock.play).toHaveBeenLastCalledWith("12", {
        wordSample: true,
      });
      expect(screen.getByRole("button", { name: "Dừng phát" })).toBe(stop);
      await user.click(
        screen.getByRole("button", { name: "Đóng hướng dẫn đánh vần" }),
      );
      expect(screen.queryByTestId("phonics-lesson-unsupported")).toBeNull();
      await act(async () => replay.resolve());
      expect(speechPlayerMock.play).toHaveBeenCalledTimes(2);

      // A completed fallback uses the same countdown, even though the
      // unavailable notice was never replaced by the dynamic card.
      await user.click(spell);
      await screen.findByTestId("phonics-auto-hide-bar");
      expect(chunkLoaded).toBe(false);
      expect(speechPlayerMock.play).toHaveBeenCalledTimes(3);
      await waitFor(
        () =>
          expect(screen.queryByTestId("phonics-lesson-unsupported")).toBeNull(),
        { timeout: 5000 },
      );
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      expect(compareTranscriptMock).not.toHaveBeenCalled();
      expect(services.readingService.createRetryEvent).not.toHaveBeenCalled();
    } finally {
      firstPlay.resolve();
      replay.resolve();
      chunkReady.resolve();
      vi.doUnmock("@/components/reading/phonics-lesson-card");
      vi.resetModules();
    }
  });

  it("loads ReadingPagePickerModal dynamically when choosing a page and navigates on confirm", async () => {
    const user = userEvent.setup();
    render(
      <ReadingScreen
        initialUiState="reading"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );

    const choosePageBtn = await screen.findByRole("button", {
      name: "Chọn trang",
    });
    expect(
      screen.queryByRole("dialog", { name: "Bé đang đọc trang nào?" }),
    ).not.toBeInTheDocument();

    await user.click(choosePageBtn);

    const dialog = await screen.findByRole(
      "dialog",
      { name: "Bé đang đọc trang nào?" },
      { timeout: 5000 },
    );
    expect(dialog).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Trang 5" }));
    await user.click(screen.getByRole("button", { name: "Đúng trang này" }));

    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Bé đang đọc trang nào?" }),
      ).not.toBeInTheDocument(),
    );
  });

  it("shows only the saving status when the session has no quiz service", async () => {
    render(
      <ReadingScreen
        initialUiState="finishing"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );
    const review = await screen.findByTestId("reading-review-transition");
    expect(within(review).getByRole("heading")).toHaveTextContent(
      "Đang hoàn thành buổi đọc",
    );
    expect(review).not.toHaveTextContent(/đố vui|câu hỏi|đọc lại đúng/i);
    expect(within(review).queryByRole("list")).toBeNull();
    expect(within(review).queryByRole("button")).toBeNull();
    expect(review).toHaveAttribute("aria-busy", "true");
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
  });

  it("keeps the book and a single review status visible through generation and the first question fetch", async () => {
    const services = createReadingFixtures();
    const generation = Promise.withResolvers<{ total: number }>();
    const firstQuestion = Promise.withResolvers<void>();
    const getQuestion = services.comprehensionService.getQuestion;
    services.comprehensionService.prepareQuestions = () => generation.promise;
    services.comprehensionService.getQuestion = async (sessionId) => {
      await firstQuestion.promise;
      return getQuestion(sessionId);
    };
    servicesHook.mockReturnValue(services);
    render(
      <ReadingScreen
        initialUiState="preparing-questions"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );

    const review = await screen.findByTestId("reading-review-transition");
    expect(review).not.toHaveAttribute("aria-busy", "true");
    expect(within(review).getByRole("status")).toHaveTextContent(/tạo câu hỏi/);
    expect(review).toHaveTextContent(bookFixture.title);
    expect(review).not.toHaveTextContent(/đọc lại đúng|tự sửa/i);
    expect(within(review).getAllByRole("listitem")).toHaveLength(2);
    expect(within(review).getByText("Câu hỏi")).toHaveAttribute(
      "aria-current",
      "step",
    );
    expect(
      within(review).getByRole("button", { name: "Bỏ qua và xem kết quả" }),
    ).toBeEnabled();

    await act(async () => generation.resolve({ total: 1 }));
    await waitFor(() =>
      expect(screen.getByTestId("reading-review-transition")).toHaveTextContent(
        /Đang tải câu hỏi/,
      ),
    );
    expect(screen.getByText(bookFixture.title)).toBeVisible();
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
    await act(async () => firstQuestion.resolve());
    expect(await screen.findByText("Bé mèo nằm ở đâu?")).toBeVisible();
    expect(
      screen.queryByTestId("reading-review-transition"),
    ).not.toBeInTheDocument();
  });

  it.each(["empty", "error"])(
    "keeps a saved reading recoverable when generation is %s",
    async (cause) => {
      const services = createReadingFixtures();
      const prepare = vi.fn().mockResolvedValue({ total: 1 });
      if (cause === "empty") prepare.mockResolvedValueOnce({ total: 0 });
      else prepare.mockRejectedValueOnce(new Error("Offline"));
      services.comprehensionService.prepareQuestions = prepare;
      servicesHook.mockReturnValue(services);
      const user = userEvent.setup();
      render(
        <ReadingScreen
          initialUiState="preparing-questions"
          reconnectMode="recover"
          sessionId={TEST_SESSION_ID}
        />,
      );
      const retry = await screen.findByRole("button", { name: "Thử lại" });
      const review = screen.getByTestId("reading-review-transition");
      expect(review).not.toHaveAttribute("aria-busy", "true");
      expect(review).toHaveTextContent(
        cause === "empty" ? /Chưa đủ nội dung/ : /Có lỗi xảy ra/,
      );
      expect(
        within(review).getByRole("link", { name: "Về thư viện" }),
      ).toHaveAttribute("href", "/books");
      expect(
        within(review).getByRole("button", { name: "Bỏ qua và xem kết quả" }),
      ).toBeEnabled();
      await user.click(retry);
      expect(await screen.findByText("Bé mèo nằm ở đâu?")).toBeVisible();
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(services.readingService.finish).not.toHaveBeenCalled();
    },
  );

  it("can leave a slow question preparation and cancels the pending request", async () => {
    const services = createReadingFixtures();
    const prepareQuestions = vi
      .fn<
        NonNullable<ReadingServices["comprehensionService"]["prepareQuestions"]>
      >()
      .mockReturnValue(new Promise<never>(() => {}));
    services.comprehensionService.prepareQuestions = prepareQuestions;
    servicesHook.mockReturnValue(services);
    const user = userEvent.setup();
    render(
      <ReadingScreen
        initialUiState="preparing-questions"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );

    await user.click(
      await screen.findByRole("button", { name: "Bỏ qua và xem kết quả" }),
    );
    expect(
      await screen.findByRole("heading", { name: "Buổi đọc đã hoàn thành" }),
    ).toBeInTheDocument();
    expect(prepareQuestions.mock.calls.at(-1)?.[1]?.aborted).toBe(true);
    expect(services.comprehensionService.getQuestion).not.toHaveBeenCalled();
  });

  it("stays on the report when the first question arrives after skipping", async () => {
    const services = createReadingFixtures();
    const firstQuestion = Promise.withResolvers<void>();
    const getQuestion = services.comprehensionService.getQuestion;
    services.comprehensionService.getQuestion = vi.fn(async (sessionId) => {
      await firstQuestion.promise;
      return getQuestion(sessionId);
    });
    servicesHook.mockReturnValue(services);
    const user = userEvent.setup();
    render(
      <ReadingScreen
        initialUiState="question"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );
    await waitFor(() =>
      expect(services.comprehensionService.getQuestion).toHaveBeenCalled(),
    );
    await user.click(
      screen.getByRole("button", { name: "Bỏ qua và xem kết quả" }),
    );
    const report = await screen.findByRole("heading", {
      name: "Buổi đọc đã hoàn thành",
    });
    await act(async () => firstQuestion.resolve());
    expect(report).toBeVisible();
    expect(screen.queryByText("Bé mèo nằm ở đâu?")).not.toBeInTheDocument();
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
  });

  it("warms the quiz view and deferred tutor code without asking for a question", async () => {
    vi.resetModules();
    const imported = vi.fn();
    const serviceImported = vi.fn();
    const createService = vi.fn();
    vi.doMock("@/lib/api/tutor-question-service", () => {
      serviceImported();
      return { createComprehensionService: createService };
    });
    vi.doMock("@/components/reading/comprehension-question", () => {
      imported();
      return {
        ComprehensionQuestion: () => <div>Prepared quiz module</div>,
      };
    });

    const services = createReadingFixtures();
    const generation = Promise.withResolvers<{ total: number }>();
    services.comprehensionService.prepareQuestions = vi.fn(
      () => generation.promise,
    );
    servicesHook.mockReturnValue(services);
    try {
      const { ReadingScreen: IsolatedReadingScreen } =
        await import("@/components/reading/reading-screen");
      render(
        <IsolatedReadingScreen
          initialUiState="preparing-questions"
          reconnectMode="recover"
          sessionId={TEST_SESSION_ID}
        />,
      );
      expect(
        await screen.findByTestId("reading-review-transition"),
      ).toBeVisible();
      await waitFor(() => expect(imported).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(serviceImported).toHaveBeenCalledTimes(1));
      expect(createService).not.toHaveBeenCalled();
      expect(
        screen.queryByText("Prepared quiz module"),
      ).not.toBeInTheDocument();
      expect(services.comprehensionService.getQuestion).not.toHaveBeenCalled();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      await act(async () => generation.resolve({ total: 1 }));
      expect(await screen.findByText("Prepared quiz module")).toBeVisible();
      expect(imported).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("@/components/reading/comprehension-question");
      vi.doUnmock("@/lib/api/tutor-question-service");
      vi.resetModules();
    }
  });

  it.each([
    { saveData: true, effectiveType: "4g" },
    { saveData: false, effectiveType: "3g" },
  ])(
    "preserves on-demand quiz loading with network hints %o",
    async (hints) => {
      const original = Object.getOwnPropertyDescriptor(navigator, "connection");
      Object.defineProperty(navigator, "connection", {
        configurable: true,
        value: hints,
      });
      vi.resetModules();
      const imported = vi.fn();
      const serviceImported = vi.fn();
      vi.doMock("@/lib/api/tutor-question-service", () => {
        serviceImported();
        return { createComprehensionService: vi.fn() };
      });
      vi.doMock("@/components/reading/comprehension-question", () => {
        imported();
        return { ComprehensionQuestion: () => <div>On-demand quiz</div> };
      });
      const services = createReadingFixtures();
      const generation = Promise.withResolvers<{ total: number }>();
      services.comprehensionService.prepareQuestions = vi.fn(
        () => generation.promise,
      );
      servicesHook.mockReturnValue(services);
      try {
        const { ReadingScreen: IsolatedReadingScreen } =
          await import("@/components/reading/reading-screen");
        render(
          <IsolatedReadingScreen
            initialUiState="preparing-questions"
            reconnectMode="recover"
            sessionId={TEST_SESSION_ID}
          />,
        );
        expect(
          await screen.findByTestId("reading-review-transition"),
        ).toBeVisible();
        await waitFor(() =>
          expect(
            services.comprehensionService.prepareQuestions,
          ).toHaveBeenCalled(),
        );
        expect(imported).not.toHaveBeenCalled();
        expect(serviceImported).not.toHaveBeenCalled();
        expect(
          services.comprehensionService.getQuestion,
        ).not.toHaveBeenCalled();
        await act(async () => generation.resolve({ total: 1 }));
        expect(await screen.findByText("On-demand quiz")).toBeVisible();
        expect(imported).toHaveBeenCalledTimes(1);
      } finally {
        if (original) Object.defineProperty(navigator, "connection", original);
        else Reflect.deleteProperty(navigator, "connection");
        vi.doUnmock("@/components/reading/comprehension-question");
        vi.doUnmock("@/lib/api/tutor-question-service");
        vi.resetModules();
      }
    },
  );

  it.each([
    { saveData: false, effectiveType: "4g", warm: true },
    { saveData: true, effectiveType: "4g", warm: false },
    { saveData: false, effectiveType: "3g", warm: false },
  ])(
    "waits for a visible question before warming only report code with %o",
    async ({ warm, ...hints }) => {
      const original = Object.getOwnPropertyDescriptor(navigator, "connection");
      Object.defineProperty(navigator, "connection", {
        configurable: true,
        value: hints,
      });
      vi.resetModules();
      const imported = vi.fn();
      const mounted = vi.fn(() => <div>Report mounted</div>);
      vi.doMock("@/components/reading/session-complete", () => {
        imported();
        return { SessionComplete: mounted };
      });
      const services = createReadingFixtures();
      const firstQuestion = Promise.withResolvers<void>();
      const question = services.comprehensionService.getQuestion;
      services.comprehensionService.getQuestion = vi.fn(async (id: string) => {
        await firstQuestion.promise;
        return question(id);
      });
      servicesHook.mockReturnValue(services);
      try {
        const { ReadingScreen: IsolatedReadingScreen } =
          await import("@/components/reading/reading-screen");
        render(
          <IsolatedReadingScreen
            initialUiState="question"
            reconnectMode="recover"
            sessionId={TEST_SESSION_ID}
          />,
        );
        await waitFor(() =>
          expect(services.comprehensionService.getQuestion).toHaveBeenCalled(),
        );
        expect(imported).not.toHaveBeenCalled();
        await act(async () => firstQuestion.resolve());
        expect(await screen.findByText("Bé mèo nằm ở đâu?")).toBeVisible();
        await vi.dynamicImportSettled();
        expect(imported).toHaveBeenCalledTimes(warm ? 1 : 0);
        expect(mounted).not.toHaveBeenCalled();
        expect(
          services.readingService.getCompletionSummary,
        ).not.toHaveBeenCalled();
        expect(
          services.comprehensionService.submitAnswer,
        ).not.toHaveBeenCalled();
      } finally {
        if (original) Object.defineProperty(navigator, "connection", original);
        else Reflect.deleteProperty(navigator, "connection");
        vi.doUnmock("@/components/reading/session-complete");
        vi.resetModules();
      }
    },
  );

  it.each([
    {
      name: "data saver",
      hints: { saveData: true, effectiveType: "4g" },
    },
    {
      name: "slow",
      hints: { saveData: false, effectiveType: "3g" },
    },
  ])(
    "loads the report on demand when skipping a pending question on $name",
    async ({ hints }) => {
      const original = Object.getOwnPropertyDescriptor(navigator, "connection");
      Object.defineProperty(navigator, "connection", {
        configurable: true,
        value: hints,
      });
      vi.resetModules();
      const moduleImported = vi.fn();
      const reportRendered = vi.fn();
      const moduleReady = Promise.withResolvers<void>();
      const firstQuestion = Promise.withResolvers<void>();
      vi.doMock("@/components/reading/session-complete", async () => {
        moduleImported();
        await moduleReady.promise;
        return {
          SessionComplete: () => {
            reportRendered();
            return <h1>Prepared completion module</h1>;
          },
        };
      });
      const services = createReadingFixtures();
      const getQuestion = services.comprehensionService.getQuestion;
      services.comprehensionService.getQuestion = vi.fn(async (sessionId) => {
        await firstQuestion.promise;
        return getQuestion(sessionId);
      });
      servicesHook.mockReturnValue(services);
      const user = userEvent.setup();
      try {
        const { ReadingScreen: IsolatedReadingScreen } =
          await import("@/components/reading/reading-screen");
        render(
          <IsolatedReadingScreen
            initialUiState="question"
            reconnectMode="recover"
            sessionId={TEST_SESSION_ID}
          />,
        );
        await waitFor(() =>
          expect(services.comprehensionService.getQuestion).toHaveBeenCalled(),
        );
        const skip = screen.getByRole("button", {
          name: "Bỏ qua và xem kết quả",
        });
        expect(moduleImported).not.toHaveBeenCalled();
        expect(reportRendered).not.toHaveBeenCalled();
        expect(
          screen.queryByRole("heading", { name: "Prepared completion module" }),
        ).not.toBeInTheDocument();
        expect(services.readingService.finish).not.toHaveBeenCalled();
        expect(speechRecorderMock.start).not.toHaveBeenCalled();

        await user.click(skip);
        await waitFor(() => expect(moduleImported).toHaveBeenCalledTimes(1));
        expect(screen.getByTestId("reading-complete-loading")).toBeVisible();
        expect(reportRendered).not.toHaveBeenCalled();
        await act(async () => moduleReady.resolve());
        expect(
          await screen.findByRole("heading", {
            name: "Prepared completion module",
          }),
        ).toBeVisible();
        expect(services.readingService.finish).not.toHaveBeenCalled();
        expect(moduleImported).toHaveBeenCalledTimes(1);
        await act(async () => firstQuestion.resolve());
        expect(reportRendered).toHaveBeenCalled();
      } finally {
        moduleReady.resolve();
        firstQuestion.resolve();
        if (original) Object.defineProperty(navigator, "connection", original);
        else Reflect.deleteProperty(navigator, "connection");
        vi.doUnmock("@/components/reading/session-complete");
        vi.resetModules();
      }
    },
  );

  it("renders dynamically split ComprehensionQuestion when initialUiState is question", async () => {
    render(
      <ReadingScreen
        initialUiState="question"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );

    expect(
      await screen.findByText("Bé mèo nằm ở đâu?", {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Mình cùng trả lời nhé" }),
    ).toBeInTheDocument();
  });

  it("renders dynamically split SessionComplete when initialUiState is complete", async () => {
    render(
      <ReadingScreen
        initialUiState="complete"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );

    expect(
      await screen.findByRole(
        "heading",
        { name: "Buổi đọc đã hoàn thành" },
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
  });

  it("retries the quiz chunk before asking for the first question", async () => {
    vi.resetModules();
    vi.doMock("next/dynamic", async () => ({
      default: (await import("next/dist/shared/lib/app-dynamic")).default,
    }));
    vi.doMock("@/components/reading/comprehension-question", () => {
      throw new Error("ChunkLoadError: Quiz offline");
    });
    const services = createReadingFixtures();
    servicesHook.mockReturnValue(services);
    try {
      const { ReadingScreen: IsolatedReadingScreen } =
        await import("@/components/reading/reading-screen");
      render(
        <IsolatedReadingScreen
          initialUiState="question"
          reconnectMode="recover"
          sessionId={TEST_SESSION_ID}
        />,
      );
      const failure = await screen.findByTestId("reading-question-load-error");
      expect(services.comprehensionService.getQuestion).not.toHaveBeenCalled();
      vi.doUnmock("@/components/reading/comprehension-question");
      await userEvent
        .setup()
        .click(within(failure).getByRole("button", { name: "Thử lại" }));
      expect(await screen.findByText("Bé mèo nằm ở đâu?")).toBeVisible();
      expect(services.comprehensionService.getQuestion).toHaveBeenCalledTimes(
        1,
      );
      expect(services.comprehensionService.submitAnswer).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("next/dynamic");
      vi.doUnmock("@/components/reading/comprehension-question");
      vi.resetModules();
    }
  });

  it("retries a report preload lost after the last answer without saving twice", async () => {
    vi.resetModules();
    // App Router keeps a rejected React.lazy loader across boundary resets.
    // Node's default next/dynamic entry point uses the Pages Router loader.
    vi.doMock("next/dynamic", async () => ({
      default: (await import("next/dist/shared/lib/app-dynamic")).default,
    }));
    const download = Promise.withResolvers<void>();
    const started = vi.fn();
    vi.doMock("@/components/reading/session-complete", async () => {
      started();
      await download.promise;
      throw new Error("ChunkLoadError: Report offline");
    });
    const services = createReadingFixtures();
    const quiz = services.comprehensionService;
    const getQuestion = quiz.getQuestion;
    quiz.getQuestion = vi.fn(async (id: string) => ({
      ...(await getQuestion(id)),
      position: 1,
      total: 1,
    }));
    quiz.submitAnswer = vi.fn().mockResolvedValue({
      is_correct: true,
      correct_answer: "Trên bàn",
      feedback_code: "CORRECT",
      score: 1,
    });
    servicesHook.mockReturnValue(services);
    try {
      const user = userEvent.setup();
      const { ReadingScreen: IsolatedReadingScreen } =
        await import("@/components/reading/reading-screen");
      render(
        <IsolatedReadingScreen
          initialUiState="question"
          reconnectMode="recover"
          sessionId={TEST_SESSION_ID}
        />,
      );
      const choice = await screen.findByRole("button", { name: /Trên bàn/ });
      await waitFor(() => expect(started).toHaveBeenCalledOnce());
      await user.click(choice);
      await user.click(
        await screen.findByRole("button", { name: "Hoàn thành" }),
      );
      expect(
        await screen.findByLabelText("Đang chuẩn bị buổi đọc"),
      ).toBeVisible();
      await act(async () => download.resolve());
      const failure = await screen.findByTestId("reading-complete-load-error");
      vi.doUnmock("@/components/reading/session-complete");
      await user.click(
        within(failure).getByRole("button", { name: "Thử lại" }),
      );
      expect(
        await screen.findByRole("heading", { name: "Buổi đọc đã hoàn thành" }),
      ).toBeVisible();
      expect(services.readingService.finish).not.toHaveBeenCalled();
      expect(quiz.getQuestion).toHaveBeenCalledOnce();
      expect(quiz.submitAnswer).toHaveBeenCalledOnce();
      expect(quiz.skipQuestion).not.toHaveBeenCalled();
    } finally {
      download.resolve();
      vi.doUnmock("next/dynamic");
      vi.doUnmock("@/components/reading/session-complete");
      vi.resetModules();
    }
  });

  it("keeps the review retryable when the comprehension chunk fails to load", async () => {
    vi.resetModules();
    vi.doMock("@/components/reading/comprehension-question", () => {
      throw new Error("ChunkLoadError: Loading chunk failed");
    });

    try {
      const { ReadingScreen: IsolatedReadingScreen } =
        await import("@/components/reading/reading-screen");

      render(
        <IsolatedReadingScreen
          initialUiState="question"
          reconnectMode="recover"
          sessionId={TEST_SESSION_ID}
        />,
      );

      const errorSection = await screen.findByTestId(
        "reading-question-load-error",
        {},
        { timeout: 5000 },
      );
      expect(errorSection).toBeInTheDocument();
      expect(errorSection).not.toHaveAttribute("aria-busy", "true");
      expect(
        screen.queryByLabelText("Đang chuẩn bị buổi đọc"),
      ).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Thử lại" })).toBeEnabled();
      const skip = screen.getByRole("button", {
        name: "Bỏ qua và xem kết quả",
      });
      expect(skip).toBeEnabled();
      expect(
        screen.queryByRole("heading", { name: "Buổi đọc đã hoàn thành" }),
      ).not.toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Về thư viện" })).toHaveAttribute(
        "href",
        "/books",
      );
      await userEvent.setup().click(skip);
      expect(
        await screen.findByRole("heading", { name: "Buổi đọc đã hoàn thành" }),
      ).toBeInTheDocument();
    } finally {
      vi.doUnmock("@/components/reading/comprehension-question");
      vi.resetModules();
    }
  });
});
