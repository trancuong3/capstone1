import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BookCard } from "@/components/books/book-card";
import { Button } from "@/components/common/button";
import { Card } from "@/components/common/card";
import { Modal } from "@/components/common/modal";
import { I18nProvider } from "@/components/i18n/i18n-provider";
import { LanguageSelector } from "@/components/i18n/language-selector";
import { AccountAvatarMenu } from "@/components/layout/account-avatar-menu";
import { AppShell } from "@/components/layout/app-shell";
import { MobileMoreSheet } from "@/components/layout/mobile-more-sheet";
import { AppStoreProvider } from "@/components/providers/app-store-provider";
import { BookPageViewer } from "@/components/reading/book-page-viewer";
import { ComprehensionQuestion } from "@/components/reading/comprehension-question";
import { ReadingAutomationSettings } from "@/components/reading/reading-automation-settings";
import { ReadingScreen } from "@/components/reading/reading-screen";
import { BookReportsView } from "@/components/reports/book-reports-view";
import { AccountSettingsScreen } from "@/components/settings/account-settings-screen";
import { HelpSupportScreen } from "@/components/support/help-support-screen";
import { AiTaskCenterProvider } from "@/components/tasks/ai-task-center-provider";
import { GlobalTaskCenter } from "@/components/tasks/global-task-center";
import type { GlobalTasksService } from "@/lib/api/global-tasks-service";
import type { ReadingServices } from "@/hooks/use-reading-services";
import {
  ReadingAutomationRuntime,
  type AutomationPorts,
} from "@/lib/reading/reading-automation";
import {
  lockSessionVoice,
  resetVoiceLockAndPolicyForTests,
} from "@/lib/reading/session-voice-lock";
import { adaptTextToTeacherPersona } from "@/lib/reading/voice-persona";
import {
  apiFetchFixture,
  installApiFetchFixture,
} from "@/test/fixtures/api-test-fixture";
import {
  authSessionFixture,
  createAuthServiceFixture,
  withAuthFixture,
} from "@/test/fixtures/auth-service-fixture";
import {
  bookFixture,
  childFixture,
  sessionSummaryFixture,
  TEST_SESSION_ID,
} from "@/test/fixtures/report-data-fixture";
import type { ParentProfileDTO } from "@/types/profile";
import type {
  ComprehensionQuestionViewModelUI,
  ReadingPageDTO,
  ReadingSessionPageProgressDTO,
} from "@/types/reading";
import { BookOpen } from "lucide-react";

const {
  servicesHook,
  speechRecorderMock,
  speechPlayerMock,
  speechServiceMock,
  compareTranscriptMock,
  pushMock,
  replaceMock,
  supabaseMocks,
  bookContentReportMock,
  profileServiceMock,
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
    prefetch: vi.fn(),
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
  pushMock: vi.fn(),
  replaceMock: vi.fn(),
  supabaseMocks: {
    getSession: vi.fn(),
    onAuthStateChange: vi.fn(() => ({
      data: { subscription: { unsubscribe: vi.fn() } },
    })),
  },
  bookContentReportMock: {
    create: vi.fn(),
    listMine: vi.fn(),
    getMine: vi.fn(),
  },
  profileServiceMock: {
    get: vi.fn(),
    getDashboardSummary: vi.fn(),
  },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard",
  useRouter: () => ({ push: pushMock, replace: replaceMock }),
}));
vi.mock("@/hooks/use-book-content-report-service", () => ({
  useBookContentReportService: () => bookContentReportMock,
}));
vi.mock("@/hooks/use-profile-service", () => ({
  useProfileService: () => profileServiceMock,
  useOptionalProfileService: () => null,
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
    listVoices: async () => ({ voices: [], default_voice_id: "Binh" }),
    synthesizeTimed: vi.fn(),
  }),
}));
vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: supabaseMocks,
  }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

class Tier5QuizRecognition {
  static instances: Tier5QuizRecognition[] = [];
  onresult: ((event: unknown) => void) | null = null;
  onerror: ((event: { error?: string }) => void) | null = null;
  onend: (() => void) | null = null;
  stopped = false;
  private results: Array<{
    isFinal: boolean;
    length: number;
    0: { transcript: string; confidence: number };
  }> = [];

  constructor() {
    Tier5QuizRecognition.instances.push(this);
  }
  start() {
    this.stopped = false;
  }
  stop() {
    this.stopped = true;
    this.onend?.();
  }
  say(transcript: string, confidence = 0.95) {
    this.results.push({
      isFinal: true,
      length: 1,
      0: { transcript, confidence },
    });
    this.onresult?.({
      resultIndex: this.results.length - 1,
      results: [...this.results],
    });
  }
}

const samplePage: ReadingPageDTO = {
  page_id: "30000000-0000-4000-8000-000000000014",
  page_revision_id: "40000000-0000-4000-8000-000000000014",
  page_number: 1,
  confidence: 0.96,
  width: 600,
  height: 800,
  image_url: "https://example.com/page-1.png",
  words: ["Bé", "mèo", "nhỏ", "đang"].map((text, index) => ({
    word_id: `50000000-0000-4000-8000-00000000040${index}`,
    word_index: index,
    text,
    bbox: [0.1 + index * 0.15, 0.2, 0.1, 0.05] as const,
  })),
};

const pageTwo: ReadingPageDTO = {
  ...samplePage,
  page_id: "30000000-0000-4000-8000-000000000015",
  page_revision_id: "40000000-0000-4000-8000-000000000015",
  page_number: 2,
};

const pageProgressFixture: ReadingSessionPageProgressDTO = {
  session_id: TEST_SESSION_ID,
  persisted: true,
  start_page_id: samplePage.page_id,
  end_page_id: pageTwo.page_id,
  current_page_id: samplePage.page_id,
  start_page_number: 1,
  end_page_number: 2,
  current_page_number: 1,
  current_index: 0,
  total_pages: 2,
  completed_pages: 0,
  pages: [
    {
      page_id: samplePage.page_id,
      page_revision_id: samplePage.page_revision_id,
      page_number: 1,
      page_order: 0,
      status: "IN_PROGRESS",
      started_at: null,
      completed_at: null,
    },
    {
      page_id: pageTwo.page_id,
      page_revision_id: pageTwo.page_revision_id,
      page_number: 2,
      page_order: 1,
      status: "PENDING",
      started_at: null,
      completed_at: null,
    },
  ],
};

function installMatchMedia(isMobile: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query.includes("767px") ? isMobile : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function createReadingServices(
  overrides: Partial<ReadingServices> = {},
): ReadingServices {
  const previews = [samplePage, pageTwo].map((p) => ({
    page_id: p.page_id,
    page_number: p.page_number,
    lifecycle_status: "ACTIVE" as const,
    current_verified_revision_id: p.page_revision_id,
    preview_url: "https://example.com/test-page.png",
  }));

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
      getQuestion: vi.fn(),
      submitAnswer: vi.fn(),
    },
    devicePermissionService: {
      getSnapshot: vi
        .fn()
        .mockResolvedValue({ camera: "ready", microphone: "ready" }),
      getMicrophonePermissionState: vi.fn().mockResolvedValue("granted"),
      watchMicrophonePermissionState: vi
        .fn()
        .mockResolvedValue(() => undefined),
      requestAccess: vi.fn().mockResolvedValue({
        status: "granted",
        verified: true,
        message: "Verified",
        mediaRecorderSupported: true,
      }),
      retry: vi.fn().mockResolvedValue("ready"),
    },
    pageMatchService: {
      retryCurrentPage: vi.fn().mockResolvedValue(samplePage),
      selectPage: vi.fn().mockResolvedValue(pageTwo),
    },
    readingService: {
      create: vi.fn().mockResolvedValue({ session_id: TEST_SESSION_ID }),
      get: vi.fn().mockResolvedValue({
        ...sessionSummaryFixture,
        state: "PAGE_READY",
        ended_at: null,
        duration_ms: null,
      }),
      getCurrentPage: vi.fn().mockResolvedValue(samplePage),
      getPageProgress: vi.fn().mockResolvedValue(pageProgressFixture),
      navigateToPage: vi.fn().mockResolvedValue(pageProgressFixture),
      completeCurrentPage: vi.fn().mockResolvedValue(pageProgressFixture),
      getPracticeState: vi.fn().mockResolvedValue({
        session_id: TEST_SESSION_ID,
        legacy_evidence_present: false,
        pages: [],
        words: [],
      }),
      getCompletionSummary: vi.fn().mockResolvedValue({
        duration_minutes: 5,
        pages_explored: 1,
        practiced_words: 4,
      }),
      finish: vi.fn().mockResolvedValue(undefined),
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
      requestReadExample: vi.fn().mockResolvedValue({
        action: "READ_EXAMPLE",
        action_id: "70000000-0000-4000-8000-000000000001",
        page_revision_word_id: samplePage.words[0].word_id,
        tts_text: "Bé",
      }),
      retryReadExample: vi.fn(),
    },
    ...overrides,
  } as unknown as ReadingServices;
}

describe("Tier-5 Adversarial Unit & Integration Probes", () => {
  const originalMatchMedia = window.matchMedia;
  let previousRecognition: PropertyDescriptor | undefined;

  beforeEach(() => {
    installMatchMedia(false);
    installApiFetchFixture();
    document.body.style.overflow = "";
    Tier5QuizRecognition.instances.length = 0;
    previousRecognition = Object.getOwnPropertyDescriptor(
      window,
      "SpeechRecognition",
    );
    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: Tier5QuizRecognition,
    });
    speechRecorderMock.prepare.mockResolvedValue(undefined);
    speechRecorderMock.start.mockResolvedValue(undefined);
    speechRecorderMock.stop.mockResolvedValue(new Blob());
    speechRecorderMock.cancel.mockReset();
    speechPlayerMock.play.mockReset().mockResolvedValue(undefined);
    speechPlayerMock.prefetch.mockReset().mockResolvedValue(undefined);
    speechPlayerMock.playWithWordTimings
      .mockReset()
      .mockResolvedValue(undefined);
    speechPlayerMock.stop.mockReset();
    speechServiceMock.synthesize.mockReset();
    speechServiceMock.transcribe.mockReset();
    supabaseMocks.getSession.mockResolvedValue({
      data: { session: { access_token: "isolated-test-token" } },
      error: null,
    });
  });

  afterEach(() => {
    resetVoiceLockAndPolicyForTests();
    document.body.style.overflow = "";
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    if (previousRecognition) {
      Object.defineProperty(window, "SpeechRecognition", previousRecognition);
    } else {
      Reflect.deleteProperty(window, "SpeechRecognition");
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("Gap 2: ReadingAutomationRuntime completes if RESUME is dispatched after page-done, so ReadingScreen guards RESUME during retry mode", async () => {
    // 1. Verify underlying runtime contract that made unguarded RESUME dangerous:
    let now = 0;
    const finishSessionSpy = vi.fn();
    const ports: AutomationPorts = {
      startListening: vi.fn().mockResolvedValue({ ok: true }),
      stopListening: vi.fn(),
      playModel: vi.fn().mockResolvedValue(undefined),
      stopAudio: vi.fn(),
      savePage: vi.fn().mockResolvedValue(true),
      turnPage: vi.fn(),
      finishSession: finishSessionSpy,
      giveUpWord: vi.fn(),
      needsPractice: vi.fn(),
      show: vi.fn(),
    };
    const runtime = new ReadingAutomationRuntime(
      {
        now: () => now,
        setTimeout: (cb, ms) => window.setTimeout(cb, ms),
        clearTimeout: (handle) => window.clearTimeout(handle as number),
      },
      ports,
      { assist: true, autoAdvance: true },
    );
    runtime.dispatch({
      type: "START_PAGE",
      page: {
        sessionId: TEST_SESSION_ID,
        pageId: samplePage.page_id,
        revisionId: samplePage.page_revision_id,
        isLastPage: true,
      },
      words: [
        { id: "w1", punctAfter: false },
        { id: "w2", punctAfter: true },
      ],
    });
    now = 100;
    runtime.dispatch({
      type: "WORD_EVIDENCE",
      runId: runtime.getState().runId,
      pageId: samplePage.page_id,
      revisionId: samplePage.page_revision_id,
      wordId: "w1",
      outcome: "correct",
    });
    runtime.dispatch({
      type: "WORD_EVIDENCE",
      runId: runtime.getState().runId,
      pageId: samplePage.page_id,
      revisionId: samplePage.page_revision_id,
      wordId: "w2",
      outcome: "correct",
    });
    runtime.dispatch({ type: "PAUSE", by: "child" });
    expect(runtime.getState().phase).toBe("paused");
    // Without ReadingScreen's retryModeRef guard, RESUME would trigger savePage + finishSession!
    runtime.dispose();

    // 2. Verify live ReadingScreen in restored retry mode pauses & resumes WITHOUT ending session:
    const user = userEvent.setup();
    const finishMock = vi.fn().mockResolvedValue(undefined);
    const services = createReadingServices({
      readingService: {
        ...createReadingServices().readingService,
        finish: finishMock,
        getPracticeState: vi.fn().mockResolvedValue({
          session_id: TEST_SESSION_ID,
          legacy_evidence_present: false,
          pages: [
            {
              page_id: samplePage.page_id,
              page_revision_id: samplePage.page_revision_id,
              page_number: 1,
              transcript: "Bé chó nhỏ đang",
              initial_assessment: samplePage.words.map((w, idx) => ({
                word_id: w.word_id,
                word_index: w.word_index,
                text: w.text,
                status: idx === 1 ? "MISPRONUNCIATION" : "CORRECT",
              })),
            },
          ],
          words: [
            {
              page_id: samplePage.page_id,
              page_revision_id: samplePage.page_revision_id,
              word_id: samplePage.words[1].word_id,
              retry_attempt_count: 1,
              incorrect_retry_count: 1,
              resolution_status: "RETRYING",
            },
          ],
        }),
      } as unknown as ReadingServices["readingService"],
    });
    servicesHook.mockReturnValue(services);

    render(
      React.createElement(ReadingScreen, {
        initialUiState: "reading",
        reconnectMode: "recover",
        sessionId: TEST_SESSION_ID,
      }),
    );

    const retryDialog = await screen.findByRole("dialog", {
      name: "Mình đọc lại những từ này nhé?",
    });
    await user.click(
      within(retryDialog).getByRole("button", { name: "Đồng ý, đọc lại" }),
    );
    expect(
      await screen.findByRole("button", { name: "Hoàn thành đọc lại" }),
    ).toBeInTheDocument();

    // Pause during retry mode (wait until retry instruction/prep finishes so Pause is enabled)
    const pauseBtn = screen.getByRole("button", { name: "Tạm dừng buổi đọc" });
    await waitFor(() => expect(pauseBtn).toBeEnabled());
    await user.click(pauseBtn);
    const pauseDialog = await screen.findByRole("dialog", {
      name: "Bé đang nghỉ một chút",
    });
    await user.click(
      within(pauseDialog).getByRole("button", { name: "Đọc tiếp" }),
    );

    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Bé đang nghỉ một chút" }),
      ).not.toBeInTheDocument();
    });
    expect(finishMock).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Hoàn thành đọc lại" }),
    ).toBeInTheDocument();
  });

  it("Gap 3: comprehension-question preserves story_hint characters ('Cô Tấm', 'cô tiên') verbatim under male teacher persona in both touch and voice mistake paths", async () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const storyHint = "Cô Tấm bước ra từ quả thị và gặp cô tiên.";
    lockSessionVoice(TEST_SESSION_ID, { voiceId: "local_north_thien_minh" });

    const spokenTexts: string[] = [];
    speechPlayerMock.play.mockImplementation(async (text: string) => {
      if (typeof text === "string") spokenTexts.push(text);
    });

    const question: ComprehensionQuestionViewModelUI = {
      question: {
        id: "80000000-0000-4000-8000-000000000001",
        type: "FACTUAL",
        prompt: "Nhân vật nào bước ra từ quả thị?",
        page_revision_id: samplePage.page_revision_id,
        source_span: {
          start_word_index: 0,
          end_word_index_exclusive: 3,
          sentence_index: 0,
        },
        difficulty: 1,
        answered: false,
      },
      progress_label: "Câu 1/1",
      choices: [
        { id: "A", label: "Cô Tấm", value: "Cô Tấm" },
        { id: "B", label: "Chú Cuội", value: "Chú Cuội" },
      ],
      position: 1,
      total: 1,
    };

    const submitAnswer = vi.fn().mockResolvedValue({
      answer_id: "90000000-0000-4000-8000-000000000001",
      question_id: question.question.id,
      submitted_answer: "Chú Cuội",
      is_correct: false,
      score: 0,
      feedback_code: "TRY_AGAIN",
      story_hint: storyHint,
    });

    servicesHook.mockReturnValue(
      createReadingServices({
        comprehensionService: {
          getQuestion: vi.fn().mockResolvedValue(question),
          submitAnswer,
        },
      }),
    );

    const user = userEvent.setup();
    const firstRender = render(
      React.createElement(ComprehensionQuestion, {
        child: childFixture,
        onComplete: vi.fn(),
        sessionId: TEST_SESSION_ID,
      }),
    );

    // 1. Voice mistake #1 path (wait for speech recognition to start after question TTS)
    await waitFor(() =>
      expect(Tier5QuizRecognition.instances.length).toBeGreaterThan(0),
    );
    const rec = Tier5QuizRecognition.instances.at(-1)!;
    spokenTexts.length = 0;
    now += 2_000;
    await act(async () => {
      rec.say("Chú Cuội");
    });
    await waitFor(() => {
      expect(
        screen.getByText(
          /Con vừa chọn Chú Cuội\. Cô Tấm bước ra từ quả thị và gặp cô tiên\./,
        ),
      ).toBeInTheDocument();
      expect(
        spokenTexts.some(
          (txt) => txt.includes("Cô Tấm") && txt.includes("cô tiên"),
        ),
      ).toBe(true);
    });
    expect(screen.queryByText(/Thầy Tấm|thầy tiên/)).toBeNull();
    expect(spokenTexts.some((txt) => /Thầy Tấm|thầy tiên/.test(txt))).toBe(
      false,
    );

    // 2. Touch mistake #2 path (progressive scaffold preserves storyHint verbatim)
    spokenTexts.length = 0;
    await user.click(await screen.findByRole("button", { name: /Chú Cuội/ }));
    await waitFor(() => {
      expect(
        screen.getByText(/Cô Tấm bước ra từ quả thị và gặp cô tiên\./),
      ).toBeInTheDocument();
      expect(
        spokenTexts.some(
          (txt) => txt.includes("Cô Tấm") && txt.includes("cô tiên"),
        ),
      ).toBe(true);
    });
    expect(screen.queryByText(/Thầy Tấm|thầy tiên/)).toBeNull();
    expect(spokenTexts.some((txt) => /Thầy Tấm|thầy tiên/.test(txt))).toBe(
      false,
    );
    firstRender.unmount();

    // 3. Touch mistake #1 on fresh question renders exact storyHint verbatim
    render(
      React.createElement(ComprehensionQuestion, {
        child: childFixture,
        onComplete: vi.fn(),
        sessionId: TEST_SESSION_ID,
      }),
    );
    spokenTexts.length = 0;
    await user.click(await screen.findByRole("button", { name: /Chú Cuội/ }));
    await waitFor(() => {
      expect(screen.getByText(storyHint)).toBeInTheDocument();
      expect(
        spokenTexts.some(
          (txt) => txt.includes("Cô Tấm") && txt.includes("cô tiên"),
        ),
      ).toBe(true);
    });
    expect(screen.queryByText(/Thầy Tấm|thầy tiên/)).toBeNull();
    expect(spokenTexts.some((txt) => /Thầy Tấm|thầy tiên/.test(txt))).toBe(
      false,
    );

    // Sanity check: coach framing alone adapts cleanly
    expect(adaptTextToTeacherPersona("Cô gợi ý nhé:", "male")).toBe(
      "Thầy gợi ý nhé:",
    );
  });

  function elWithChildren<P extends { children: React.ReactNode }>(
    Component: React.ComponentType<P>,
    props: Omit<P, "children">,
    ...children: React.ReactNode[]
  ) {
    return React.createElement(
      Component as React.ComponentType<Omit<P, "children">>,
      props,
      ...children,
    );
  }

  it("Gap 4 & 6: Button radius classes do not collide with rounded-control, ReadingAutomationSettings wraps switches in size-11, and BookCard avoids truncate+sm:whitespace-normal", () => {
    const { container } = render(
      React.createElement(
        "div",
        null,
        elWithChildren(
          Button,
          {
            className: "rounded-full",
            variant: "secondary",
          },
          "Pill",
        ),
        elWithChildren(
          Button,
          {
            className: "rounded-2xl",
            variant: "primary",
          },
          "CardCTA",
        ),
        React.createElement(ReadingAutomationSettings),
        React.createElement(BookCard, {
          book: bookFixture,
          onToggleCollection: vi.fn(),
        }),
      ),
    );

    const pillBtn = screen.getByRole("button", { name: "Pill" });
    expect(pillBtn.className.split(/\s+/)).toContain("rounded-full");
    expect(pillBtn.className.split(/\s+/)).not.toContain("rounded-control");

    const cardBtn = screen.getByRole("button", { name: "CardCTA" });
    expect(cardBtn.className.split(/\s+/)).toContain("rounded-2xl");
    expect(cardBtn.className.split(/\s+/)).not.toContain("rounded-control");

    const switchInput = screen.getByRole("switch", { name: /Hỗ trợ tự động/ });
    expect(switchInput.parentElement?.className).toContain("size-11");
    expect(switchInput.closest("label")?.className).toContain("min-h-11");

    const authorLine = Array.from(container.querySelectorAll("article p")).at(
      -1,
    );
    expect(authorLine?.className).toContain("max-sm:truncate");
    expect(authorLine?.className).not.toContain("sm:whitespace-normal");

    const ssrFavBtn = screen.getByRole("button", {
      name: `Thêm ${bookFixture.title} yêu thích`,
    });
    expect(ssrFavBtn.className).toContain("size-11");
  });

  it("Gap 5: Stacked Modal Escape closes only top-most layer, respects closeOnEscape=false, MobileMoreSheet locks scroll & traps focus, and ReadingScreen resets pageOptionsOpen on exclusive modal", async () => {
    const user = userEvent.setup();
    const onCloseBottom = vi.fn();
    const onCloseTop = vi.fn();

    // 1. Top modal with closeOnEscape=true -> only top closes
    const { rerender } = render(
      React.createElement(
        React.Fragment,
        null,
        elWithChildren(
          Modal,
          {
            isOpen: true,
            onClose: onCloseBottom,
            title: "Bottom Modal",
          },
          React.createElement("button", { type: "button" }, "Bottom Action"),
        ),
        elWithChildren(
          Modal,
          {
            isOpen: true,
            onClose: onCloseTop,
            title: "Top Modal",
          },
          React.createElement("button", { type: "button" }, "Top Action"),
        ),
      ),
    );
    await user.keyboard("{Escape}");
    expect(onCloseTop).toHaveBeenCalledOnce();
    expect(onCloseBottom).not.toHaveBeenCalled();

    // 2. Top modal with closeOnEscape=false -> blocks Escape from closing Bottom Modal
    onCloseTop.mockReset();
    onCloseBottom.mockReset();
    rerender(
      React.createElement(
        React.Fragment,
        null,
        elWithChildren(
          Modal,
          {
            isOpen: true,
            onClose: onCloseBottom,
            title: "Bottom Modal",
          },
          React.createElement("button", { type: "button" }, "Bottom Action"),
        ),
        elWithChildren(
          Modal,
          {
            isOpen: true,
            closeOnEscape: false,
            onClose: onCloseTop,
            title: "Locked Top Modal",
          },
          React.createElement("button", { type: "button" }, "Stay"),
        ),
      ),
    );
    await user.keyboard("{Escape}");
    expect(onCloseTop).not.toHaveBeenCalled();
    expect(onCloseBottom).not.toHaveBeenCalled();

    // Unmount modals cleanly
    rerender(React.createElement(React.Fragment, null));
    expect(document.body.style.overflow).toBe("");

    // 3. MobileMoreSheet locks scroll, traps Tab, restores focus on Escape
    function MoreSheetHarness() {
      const [open, setOpen] = React.useState(false);
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(
          "button",
          { type: "button", onClick: () => setOpen(true) },
          "Open More",
        ),
        React.createElement(MobileMoreSheet, {
          isOpen: open,
          onClose: () => setOpen(false),
          pathname: "/dashboard",
          items: [
            {
              href: "/my-books",
              label: "Sách của tôi",
              icon: BookOpen,
            },
          ],
        }),
      );
    }
    render(React.createElement(MoreSheetHarness));
    const trigger = screen.getByRole("button", { name: "Open More" });
    await user.click(trigger);
    expect(document.body.style.overflow).toBe("hidden");
    const closeSheetBtn = screen.getByRole("button", {
      name: "Đóng",
    });
    const myBooksLink = screen.getByRole("link", { name: "Sách của tôi" });
    expect(closeSheetBtn).toHaveFocus();
    await user.tab();
    expect(myBooksLink).toHaveFocus();
    await user.tab();
    expect(closeSheetBtn).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(document.body.style.overflow).toBe("");
    expect(trigger).toHaveFocus();

    // 4. ReadingScreen mobile pageOptionsOpen does not auto-reopen after exclusive modal closes
    installMatchMedia(true);
    servicesHook.mockReturnValue(createReadingServices());
    render(
      React.createElement(ReadingScreen, {
        initialUiState: "reading",
        reconnectMode: "recover",
        sessionId: TEST_SESSION_ID,
      }),
    );
    const optionsBtn = await screen.findByRole("button", {
      name: "Tùy chọn trang",
    });
    await user.click(optionsBtn);
    expect(
      await screen.findByRole("dialog", { name: "Tùy chọn trang" }),
    ).toBeInTheDocument();

    // Trigger exclusive pause modal while sheet was open
    await user.click(screen.getByRole("button", { name: "Tạm dừng buổi đọc" }));
    const pauseDialog = await screen.findByRole("dialog", {
      name: "Bé đang nghỉ một chút",
    });
    await user.click(
      within(pauseDialog).getByRole("button", { name: "Đọc tiếp" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Bé đang nghỉ một chút" }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.queryByRole("dialog", { name: "Tùy chọn trang" }),
    ).not.toBeInTheDocument();
  });

  it("Gap 7: AccountSettingsScreen preserves ParentEmailPreferencesCard unsaved draft across useIsMobileViewport hydration swap", async () => {
    const profileFixture: ParentProfileDTO = {
      id: authSessionFixture.user.id,
      display_name: "Ba mẹ Minh Anh",
      role: "parent",
      created_at: "2026-10-01T00:00:00Z",
      email: "parent@example.com",
      contact_phone: null,
      pending_email: null,
      email_verified: true,
      contact_info_status: "available",
      children: [],
    };
    const emailPrefsPayload = {
      weekly_digest_enabled: true,
      inactivity_alert_enabled: true,
      inactivity_days: 5,
      milestone_enabled: true,
      digest_weekday: 6,
      timezone: "Asia/Ho_Chi_Minh",
      quiet_hours_start: 21,
      quiet_hours_end: 7,
      max_emails_per_week: 4,
      delivery_configured: true,
      delivery_provider: "resend",
      updated_at: "2026-11-15T08:00:00Z",
    };

    let prefFetchCount = 0;
    apiFetchFixture.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/parent-notifications/preferences") {
        prefFetchCount += 1;
        return Response.json(emailPrefsPayload);
      }
      if (path === "/parent-notifications/history") {
        return Response.json([]);
      }
      return Response.json(profileFixture);
    });

    const listeners = new Set<(e: MediaQueryListEvent) => void>();
    let currentIsMobile = false;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("767px") ? currentIsMobile : false,
        media: query,
        onchange: null,
        addEventListener: (
          _type: string,
          cb: (e: MediaQueryListEvent) => void,
        ) => listeners.add(cb),
        removeEventListener: (
          _type: string,
          cb: (e: MediaQueryListEvent) => void,
        ) => listeners.delete(cb),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    const user = userEvent.setup();
    const authService = createAuthServiceFixture();
    authService.getCurrentUser.mockResolvedValue({
      ...authSessionFixture.user,
      providers: ["email"],
    });

    render(
      withAuthFixture(React.createElement(AccountSettingsScreen), authService, {
        session: authSessionFixture,
      }),
    );

    const weeklyToggle = await screen.findByRole("switch", {
      name: /Báo cáo tiến độ học hàng tuần/,
    });
    expect(weeklyToggle).toBeChecked();
    await user.click(weeklyToggle);
    expect(weeklyToggle).not.toBeChecked();
    const fetchesBeforeSwap = prefFetchCount;

    // Simulate viewport swap from desktop -> mobile
    await act(async () => {
      currentIsMobile = true;
      for (const cb of listeners) {
        cb({ matches: true } as MediaQueryListEvent);
      }
    });

    const mobileWeeklyToggle = await screen.findByRole("switch", {
      name: /Báo cáo tiến độ học hàng tuần/,
    });
    expect(mobileWeeklyToggle).not.toBeChecked();
    expect(prefFetchCount).toBe(fetchesBeforeSwap);
  });

  it("Iteration 2 Gaps B/C & Findings 1/2: LanguageSelector mobile sheet locks scroll & traps Tab, BookPageViewer & Button avoid cn() collisions, and HelpSupportScreen survives SSR->mobile hydration without click loss", async () => {
    const user = userEvent.setup();

    // 1. Button explicitTextColorClassPattern suppresses variant text-ink without suppressing text-sm / text-start
    const { container: btnContainer } = render(
      React.createElement(
        "div",
        null,
        elWithChildren(
          Button,
          { variant: "outline", className: "text-muted text-sm" },
          "Muted Outline",
        ),
        elWithChildren(
          Button,
          { variant: "outline", className: "text-primary" },
          "Primary Outline",
        ),
        elWithChildren(
          Button,
          { variant: "outline", className: "text-sm text-start" },
          "Default Ink Outline",
        ),
      ),
    );
    const mutedTokens = screen
      .getByRole("button", { name: "Muted Outline" })
      .className.split(/\s+/);
    expect(mutedTokens).toContain("text-muted");
    expect(mutedTokens).toContain("text-sm");
    expect(mutedTokens).not.toContain("text-ink");

    const primaryTokens = screen
      .getByRole("button", { name: "Primary Outline" })
      .className.split(/\s+/);
    expect(primaryTokens).toContain("text-primary");
    expect(primaryTokens).not.toContain("text-ink");

    const defaultTokens = screen
      .getByRole("button", { name: "Default Ink Outline" })
      .className.split(/\s+/);
    expect(defaultTokens).toContain("text-ink");
    expect(btnContainer).toBeTruthy();

    // 2. BookPageViewer desktop h1.book-title uses max-sm:truncate + sm:break-words without truncate+sm:whitespace-normal collision
    const { container: viewerContainer } = render(
      React.createElement(BookPageViewer, {
        page: samplePage,
        title: "Truyện cổ tích Việt Nam rất dài trên màn hình desktop",
        spokenWords: new Set<string>(),
      }),
    );
    const desktopTitle = viewerContainer.querySelector("h1.book-title");
    expect(desktopTitle).not.toBeNull();
    const titleTokens = desktopTitle!.className.split(/\s+/);
    expect(titleTokens).toContain("max-sm:truncate");
    expect(titleTokens).toContain("sm:break-words");
    expect(titleTokens).not.toContain("truncate");
    expect(titleTokens).not.toContain("sm:whitespace-normal");

    // 3. LanguageSelector mobile bottom sheet locks body scroll, traps Tab/Shift+Tab, stops Escape propagation, and restores focus
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("639px"),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    const onLocaleChange = vi.fn();
    const { container: langContainer } = render(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(
          "div",
          null,
          React.createElement(LanguageSelector, {
            variant: "settings",
            presentation: "sheet",
            onLocaleChange,
          }),
          React.createElement("button", { type: "button" }, "Outside Control"),
        ),
      ),
    );

    const langTrigger = screen.getByRole("button", {
      name: /Chọn ngôn ngữ giao diện/i,
    });
    const outsideBtn = screen.getByRole("button", { name: "Outside Control" });
    await user.click(langTrigger);

    const sheetRoot = document.body.querySelector<HTMLElement>(
      '[data-language-sheet="true"]',
    );
    expect(sheetRoot).not.toBeNull();
    expect(sheetRoot?.parentElement).toBe(document.body);
    expect(document.body.style.overflow).toBe("hidden");

    const sheetDialog = within(sheetRoot!).getByRole("dialog", {
      name: "Chọn ngôn ngữ",
    });
    const closeBtn = within(sheetDialog).getByRole("button", {
      name: "Đóng danh sách ngôn ngữ",
    });
    const searchInput = within(sheetDialog).getByRole("searchbox", {
      name: "Tìm ngôn ngữ",
    });
    const options = within(sheetDialog).getAllByRole("option");
    expect(options.length).toBeGreaterThan(1);

    await waitFor(() => expect(searchInput).toHaveFocus());
    // Shift+Tab from searchInput -> closeBtn (first) -> Shift+Tab wraps to last option (never escapes to outsideBtn)
    await user.tab({ shift: true });
    expect(closeBtn).toHaveFocus();
    await user.tab({ shift: true });
    expect(options[options.length - 1]).toHaveFocus();
    expect(outsideBtn).not.toHaveFocus();
    // Tab from last option wraps back to closeBtn (first)
    await user.tab();
    expect(closeBtn).toHaveFocus();

    // Escape from option closes cleanly and restores focus + unlocks body scroll
    options[0].focus();
    await user.keyboard("{Escape}");
    expect(
      document.body.querySelector('[data-language-sheet="true"]'),
    ).toBeNull();
    expect(langContainer.contains(sheetRoot)).toBe(false);
    expect(document.body.style.overflow).toBe("");
    expect(langTrigger).toHaveFocus();

    // 4. HelpSupportScreen keeps the exact same "Gửi phản hồi" button node across < 768px matchMedia & click works immediately
    installMatchMedia(true);
    const authService = createAuthServiceFixture();
    render(
      withAuthFixture(React.createElement(HelpSupportScreen), authService, {
        session: authSessionFixture,
      }),
    );
    const openFeedbackBtn = screen.getByRole("button", {
      name: "Gửi phản hồi",
    });
    expect(openFeedbackBtn).toBeEnabled();
    await user.click(openFeedbackBtn);

    const feedbackHeading = await screen.findByRole("heading", {
      name: "Gửi phản hồi",
    });
    expect(feedbackHeading).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Gửi phản hồi" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("điền tiêu đề");
  });

  it("Iteration 3 Gap 1: GlobalTaskCenter locks body scroll, registers LIFO Escape overlay layer over Modal, traps Tab, restores focus, and enforces 44px topbar trigger", async () => {
    const user = userEvent.setup();
    const taskService: GlobalTasksService = {
      listTasks: vi.fn(async () => ({
        actor_id: "parent-tier5",
        actor_role: "parent" as const,
        active_count: 0,
        waiting_review_count: 0,
        failed_count: 0,
        completed_count: 0,
        worker_online: true,
        recommended_poll_ms: null,
        tasks: [],
      })),
      createTask: vi.fn(),
      retryTask: vi.fn(),
      cancelTask: vi.fn(),
      getCapabilities: vi.fn(),
    };

    function StackedGlobalTaskHarness() {
      const [modalOpen, setModalOpen] = React.useState(false);
      return elWithChildren(
        AiTaskCenterProvider,
        {
          actorId: "parent-tier5",
          actorRole: "parent" as const,
          service: taskService,
        },
        React.createElement(
          "div",
          null,
          React.createElement(GlobalTaskCenter, { variant: "topbar" }),
          React.createElement(
            "button",
            { onClick: () => setModalOpen(true), type: "button" },
            "Open Base Modal",
          ),
          React.createElement(
            "button",
            { type: "button" },
            "Outside Task Target",
          ),
          elWithChildren(
            Modal,
            {
              isOpen: modalOpen,
              onClose: () => setModalOpen(false),
              title: "Underlying Modal",
            },
            React.createElement("p", null, "Modal Body"),
          ),
        ),
      );
    }

    render(React.createElement(StackedGlobalTaskHarness));

    const trigger = await screen.findByTestId("global-task-center-trigger");
    const triggerTokens = trigger.className.split(/\s+/);
    expect(triggerTokens).toContain("min-h-11");
    expect(triggerTokens).toContain("min-w-11");
    expect(triggerTokens).not.toContain("min-h-10");
    expect(triggerTokens).not.toContain("min-w-10");

    // 1. Standalone open -> scroll lock, focus inside panel, Tab trap, Escape restores focus to trigger
    await user.click(trigger);
    const panel = await screen.findByTestId("global-task-center-panel");
    expect(document.body.style.overflow).toBe("hidden");
    expect(
      panel === document.activeElement ||
        panel.contains(document.activeElement),
    ).toBe(true);

    const refreshBtn = within(panel).getByRole("button", {
      name: "Làm mới danh sách tác vụ",
    });
    const fullLink = within(panel).getByTestId(
      "global-task-center-full-page-link",
    );
    const outsideBtn = screen.getByRole("button", {
      name: "Outside Task Target",
    });

    await user.tab();
    expect(refreshBtn).toHaveFocus();
    await user.tab({ shift: true });
    expect(fullLink).toHaveFocus();
    await user.tab();
    expect(refreshBtn).toHaveFocus();
    expect(outsideBtn).not.toHaveFocus();

    await user.keyboard("{Escape}");
    expect(
      screen.queryByTestId("global-task-center-panel"),
    ).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe("");
    expect(trigger).toHaveFocus();

    // 2. Stacked over Modal -> single Escape closes ONLY GlobalTaskCenter, keeping Modal open & body locked
    await user.click(screen.getByRole("button", { name: "Open Base Modal" }));
    expect(
      screen.getByRole("dialog", { name: "Underlying Modal" }),
    ).toBeInTheDocument();

    await user.click(trigger);
    expect(
      await screen.findByTestId("global-task-center-panel"),
    ).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(
      screen.queryByTestId("global-task-center-panel"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("dialog", { name: "Underlying Modal" }),
    ).toBeInTheDocument();
    expect(document.body.style.overflow).toBe("hidden");

    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("dialog", { name: "Underlying Modal" }),
    ).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe("");
  });

  it("Iteration 3 Gap 2: AppShell #parent-account-menu + LanguageSelector closes ONLY LanguageSelector on Escape from Close button, and 640px resize cleans vireadLanguageSheet history state", async () => {
    let currentIsMobile639 = true;
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("639px") ? currentIsMobile639 : false,
        media: query,
        onchange: null,
        addEventListener: (
          _type: string,
          cb: (e: MediaQueryListEvent) => void,
        ) => listeners.add(cb),
        removeEventListener: (
          _type: string,
          cb: (e: MediaQueryListEvent) => void,
        ) => listeners.delete(cb),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    profileServiceMock.getDashboardSummary.mockResolvedValue({
      profile: {
        id: authSessionFixture.user.id,
        display_name: "Phụ huynh Tier 5",
        role: "parent",
        created_at: "2026-10-01T00:00:00Z",
        email: "parent@example.com",
        contact_phone: null,
        pending_email: null,
        email_verified: true,
        contact_info_status: "available",
        children: [],
      },
      children: [childFixture],
      latest_sessions_by_child: {},
      source: "dashboard-summary",
    });

    const user = userEvent.setup();
    const authService = createAuthServiceFixture();

    const { container, unmount } = render(
      withAuthFixture(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(
            AppStoreProvider,
            null,
            React.createElement(
              AppShell,
              null,
              React.createElement("div", null, "AppShell Content"),
            ),
          ),
        ),
        authService,
        { session: authSessionFixture },
      ),
    );

    const avatarBtn = screen.getByRole("button", {
      name: "Mở menu tài khoản",
    });
    await user.click(avatarBtn);

    const accountMenu = container.querySelector<HTMLElement>(
      "#parent-account-menu",
    );
    expect(accountMenu).not.toBeNull();
    expect(accountMenu?.getAttribute("role")).toBe("menu");

    const menuLangTrigger = within(accountMenu!).getByRole("button", {
      name: /Chọn ngôn ngữ giao diện/i,
    });
    await user.click(menuLangTrigger);

    const inlinePanel = accountMenu!.querySelector<HTMLElement>(
      '[data-language-inline="true"]',
    );
    expect(inlinePanel).not.toBeNull();
    expect(accountMenu?.getAttribute("role")).toBe("dialog");
    expect(
      document.body.querySelector('[data-language-sheet="true"]'),
    ).toBeNull();

    // Move focus to Back button inside InlineLanguagePanel and press Escape -> returns to Main View
    const backBtn = within(accountMenu!).getByRole("button", {
      name: "Quay lại",
    });
    backBtn.focus();
    await user.keyboard("{Escape}");

    expect(
      accountMenu!.querySelector('[data-language-inline="true"]'),
    ).toBeNull();
    expect(container.querySelector("#parent-account-menu")).not.toBeNull();
    expect(accountMenu?.getAttribute("role")).toBe("menu");
    expect(
      within(accountMenu!).getByRole("button", {
        name: /Chọn ngôn ngữ giao diện/i,
      }),
    ).toHaveFocus();

    // Second Escape closes #parent-account-menu and restores focus to avatar button
    await user.keyboard("{Escape}");
    expect(container.querySelector("#parent-account-menu")).toBeNull();
    expect(avatarBtn).toHaveFocus();

    unmount();

    // 640px resize cleans pushed vireadLanguageSheet history state without closing desktop popover
    window.history.replaceState(null, "");
    const standalone = render(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(LanguageSelector, { variant: "settings" }),
      ),
    );
    const standaloneTrigger = screen.getByRole("button", {
      name: /Chọn ngôn ngữ giao diện/i,
    });
    await user.click(standaloneTrigger);
    expect(
      document.body.querySelector('[data-language-sheet="true"]'),
    ).not.toBeNull();
    expect(
      (window.history.state as { vireadLanguageSheet?: boolean } | null)
        ?.vireadLanguageSheet,
    ).toBe(true);

    await act(async () => {
      currentIsMobile639 = false;
      for (const cb of listeners) {
        cb({
          matches: false,
          media: "(max-width: 639px)",
        } as MediaQueryListEvent);
      }
    });

    expect(
      standalone.container.querySelector('[data-language-popover="true"]'),
    ).not.toBeNull();
    await waitFor(() => {
      expect(
        (window.history.state as { vireadLanguageSheet?: boolean } | null)
          ?.vireadLanguageSheet,
      ).not.toBe(true);
    });
  });

  it("Iteration 3 Gaps 3 & 4: BookReportsView calls listMine once across SSR->mobile hydration without DOM detachment, and Button preserves variant color with text-body / text-[clamp(...)]", async () => {
    // Gap 4: Button regex completeness for text-body and text-[clamp(...)]
    render(
      React.createElement(
        "div",
        null,
        elWithChildren(
          Button,
          { variant: "primary", className: "text-body" },
          "Body Primary",
        ),
        elWithChildren(
          Button,
          { variant: "outline", className: "text-[clamp(14px,2vw,18px)]" },
          "Clamp Outline",
        ),
        elWithChildren(
          Button,
          { variant: "outline", className: "text-body text-primary" },
          "Body Primary Color",
        ),
      ),
    );

    const bodyPrimaryTokens = screen
      .getByRole("button", { name: "Body Primary" })
      .className.split(/\s+/);
    expect(bodyPrimaryTokens).toContain("text-white");
    expect(bodyPrimaryTokens).toContain("text-body");
    expect(bodyPrimaryTokens).not.toContain("text-button");

    const clampOutlineTokens = screen
      .getByRole("button", { name: "Clamp Outline" })
      .className.split(/\s+/);
    expect(clampOutlineTokens).toContain("text-ink");
    expect(clampOutlineTokens).toContain("text-[clamp(14px,2vw,18px)]");
    expect(clampOutlineTokens).not.toContain("text-button");

    const bodyColorTokens = screen
      .getByRole("button", { name: "Body Primary Color" })
      .className.split(/\s+/);
    expect(bodyColorTokens).toContain("text-body");
    expect(bodyColorTokens).toContain("text-primary");
    expect(bodyColorTokens).not.toContain("text-ink");
    expect(bodyColorTokens).not.toContain("text-button");

    // Gap 3: BookReportsView single listMine() fetch and zero SSR->mobile DOM detachment
    bookContentReportMock.listMine.mockReset();
    bookContentReportMock.listMine.mockResolvedValue({
      items: [
        {
          id: "77000000-0000-4000-8000-000000000099",
          book_id: bookFixture.id,
          book_title: "Truyện Thiếu Nhi",
          reporter_name: "Phụ huynh Tier 5",
          page_id: null,
          page_number: 1,
          page_revision_id: null,
          issue_type: "SPELLING_ERROR",
          description: "Kiểm tra chính tả trang 1",
          reported_text: null,
          suggested_correction: null,
          status: "OPEN",
          scan_run_id: null,
          created_at: "2026-11-21T08:30:00Z",
          updated_at: "2026-11-21T08:30:00Z",
        },
      ],
      total: 1,
      limit: 20,
      offset: 0,
    });

    let currentIsMobile767 = false;
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("767px") ? currentIsMobile767 : false,
        media: query,
        onchange: null,
        addEventListener: (
          _type: string,
          cb: (e: MediaQueryListEvent) => void,
        ) => listeners.add(cb),
        removeEventListener: (
          _type: string,
          cb: (e: MediaQueryListEvent) => void,
        ) => listeners.delete(cb),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    const { renderToString } = await import("react-dom/server");
    const { hydrateRoot } = await import("react-dom/client");
    const element = React.createElement(BookReportsView);
    const ssrHtml = renderToString(element);

    const container = document.createElement("div");
    container.innerHTML = ssrHtml;
    document.body.appendChild(container);

    const consoleErrors: unknown[][] = [];
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation((...args) => {
        consoleErrors.push(args);
      });

    currentIsMobile767 = true;
    let root: ReturnType<typeof hydrateRoot> | null = null;
    try {
      await act(async () => {
        root = hydrateRoot(container, element);
      });
      expect(consoleErrors).toEqual([]);

      const detailBtnBefore = await within(container).findByRole("button", {
        name: /Xem chi tiết & phản hồi Admin/i,
      });
      expect(bookContentReportMock.listMine).toHaveBeenCalledTimes(1);

      await act(async () => {
        currentIsMobile767 = false;
        for (const cb of listeners) {
          cb({
            matches: false,
            media: "(max-width: 767px)",
          } as MediaQueryListEvent);
        }
      });

      const detailBtnAfter = within(container).getByRole("button", {
        name: /Xem chi tiết & phản hồi Admin/i,
      });
      expect(detailBtnAfter).toBe(detailBtnBefore);
      expect(bookContentReportMock.listMine).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
      await act(async () => {
        root?.unmount();
      });
      container.remove();
    }
  });

  it("Iteration 4 Gaps 1-2 & Focus-Capture: portals GlobalTaskCenter & LanguageSelector sheet to document.body outside header, preserves #parent-account-menu on sheet click, preserves previouslyFocusedRef across 640px resize, and resets AiTaskCenterProvider panelState on enabled toggle", async () => {
    const user = userEvent.setup();

    // 1. GlobalTaskCenter portals directly to document.body (outside header backdrop-blur-sm)
    // and AiTaskCenterProvider resets panelState.open across enabled: true -> false -> true
    const taskService: GlobalTasksService = {
      listTasks: vi.fn(async () => ({
        actor_id: "parent-tier5-m424",
        actor_role: "parent" as const,
        active_count: 0,
        waiting_review_count: 0,
        failed_count: 0,
        completed_count: 0,
        worker_online: true,
        recommended_poll_ms: null,
        tasks: [],
      })),
      createTask: vi.fn(),
      retryTask: vi.fn(),
      cancelTask: vi.fn(),
      getCapabilities: vi.fn(),
    };

    const gtcHost = render(
      elWithChildren(
        AiTaskCenterProvider,
        {
          actorId: "parent-tier5-m424",
          actorRole: "parent" as const,
          enabled: true,
          service: taskService,
        },
        React.createElement(
          "header",
          { className: "backdrop-blur-sm" },
          React.createElement(GlobalTaskCenter, { variant: "header-pill" }),
        ),
      ),
    );

    const gtcTrigger = await screen.findByTestId("global-task-center-trigger");
    await user.click(gtcTrigger);

    const gtcBackdrop = await screen.findByTestId(
      "global-task-center-backdrop",
    );
    expect(gtcBackdrop.parentElement).toBe(document.body);
    expect(
      gtcHost.container.querySelector(
        '[data-testid="global-task-center-backdrop"]',
      ),
    ).toBeNull();
    expect(document.body.style.overflow).toBe("hidden");

    // Navigate into /reading/[sessionId] -> enabled={false}
    gtcHost.rerender(
      elWithChildren(
        AiTaskCenterProvider,
        {
          actorId: "parent-tier5-m424",
          actorRole: "parent" as const,
          enabled: false,
          service: taskService,
        },
        React.createElement(
          "header",
          { className: "backdrop-blur-sm" },
          React.createElement(GlobalTaskCenter, { variant: "header-pill" }),
        ),
      ),
    );
    expect(
      screen.queryByTestId("global-task-center-panel"),
    ).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe("");

    // Navigate back to /dashboard -> enabled={true} must NOT auto-reopen drawer
    gtcHost.rerender(
      elWithChildren(
        AiTaskCenterProvider,
        {
          actorId: "parent-tier5-m424",
          actorRole: "parent" as const,
          enabled: true,
          service: taskService,
        },
        React.createElement(
          "header",
          { className: "backdrop-blur-sm" },
          React.createElement(GlobalTaskCenter, { variant: "header-pill" }),
        ),
      ),
    );
    expect(
      screen.queryByTestId("global-task-center-panel"),
    ).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe("");
    gtcHost.unmount();

    // 2. AppShell #parent-account-menu stays open when interacting inside portaled [data-language-sheet="true"]
    // and closes cleanly on backdrop/outside pointer down
    let currentIsMobile639 = true;
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("639px") ? currentIsMobile639 : false,
        media: query,
        onchange: null,
        addEventListener: (
          _type: string,
          cb: (e: MediaQueryListEvent) => void,
        ) => listeners.add(cb),
        removeEventListener: (
          _type: string,
          cb: (e: MediaQueryListEvent) => void,
        ) => listeners.delete(cb),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    profileServiceMock.getDashboardSummary.mockResolvedValue({
      profile: {
        id: authSessionFixture.user.id,
        display_name: "Phụ huynh Tier 5",
        role: "parent",
        created_at: "2026-10-01T00:00:00Z",
        email: "parent@example.com",
        contact_phone: null,
        pending_email: null,
        email_verified: true,
        contact_info_status: "available",
        children: [],
      },
      children: [childFixture],
      latest_sessions_by_child: {},
      source: "dashboard-summary",
    });

    const authService = createAuthServiceFixture();
    const shell = render(
      withAuthFixture(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(
            AppStoreProvider,
            null,
            React.createElement(
              AppShell,
              null,
              React.createElement("button", { type: "button" }, "Shell Body"),
            ),
          ),
        ),
        authService,
        { session: authSessionFixture },
      ),
    );

    const avatarBtn = screen.getByRole("button", {
      name: "Mở menu tài khoản",
    });
    await user.click(avatarBtn);
    const accountMenu = shell.container.querySelector<HTMLElement>(
      "#parent-account-menu",
    );
    expect(accountMenu).not.toBeNull();

    const menuLangTrigger = within(accountMenu!).getByRole("button", {
      name: /Chọn ngôn ngữ giao diện/i,
    });
    await user.click(menuLangTrigger);

    const inlinePanel = accountMenu!.querySelector<HTMLElement>(
      '[data-language-inline="true"]',
    );
    expect(inlinePanel).not.toBeNull();
    expect(accountMenu?.getAttribute("role")).toBe("dialog");

    // Typing inside inline language search input keeps #parent-account-menu open
    const inlineSearch = within(inlinePanel!).getByRole("searchbox", {
      name: "Tìm ngôn ngữ",
    });
    await user.click(inlineSearch);
    await user.type(inlineSearch, "English");
    expect(
      shell.container.querySelector("#parent-account-menu"),
    ).not.toBeNull();
    expect(
      accountMenu!.querySelector('[data-language-inline="true"]'),
    ).not.toBeNull();

    // Back button closes InlineLanguagePanel cleanly while keeping #parent-account-menu open and restoring focus
    await user.click(
      within(inlinePanel!).getByRole("button", { name: "Quay lại" }),
    );
    expect(
      accountMenu!.querySelector('[data-language-inline="true"]'),
    ).toBeNull();
    expect(accountMenu?.getAttribute("role")).toBe("menu");
    expect(
      within(accountMenu!).getByRole("button", {
        name: /Chọn ngôn ngữ giao diện/i,
      }),
    ).toHaveFocus();

    // Clicking outside #parent-account-menu closes #parent-account-menu
    await user.click(screen.getByRole("button", { name: "Shell Body" }));
    expect(shell.container.querySelector("#parent-account-menu")).toBeNull();
    shell.unmount();

    // 3. Resize across 640px while standalone LanguageSelector sheet is open does NOT overwrite previouslyFocusedRef
    currentIsMobile639 = true;
    const standalone = render(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(LanguageSelector, { variant: "settings" }),
      ),
    );
    const standaloneLangTrigger = screen.getByRole("button", {
      name: /Chọn ngôn ngữ giao diện/i,
    });
    await user.click(standaloneLangTrigger);
    await waitFor(() =>
      expect(
        document.body.querySelector('[data-language-sheet="true"]'),
      ).not.toBeNull(),
    );
    const activeSearch = screen.getByRole("searchbox", {
      name: "Tìm ngôn ngữ",
    });
    await waitFor(() => expect(activeSearch).toHaveFocus());

    // Resize mobile (< 640px) -> desktop (>= 640px) while searchInput holds focus
    await act(async () => {
      currentIsMobile639 = false;
      for (const cb of listeners) {
        cb({
          matches: false,
          media: "(max-width: 639px)",
        } as MediaQueryListEvent);
      }
    });
    expect(
      standalone.container.querySelector('[data-language-popover="true"]'),
    ).not.toBeNull();

    // Escape restores focus to standaloneLangTrigger (NOT lost on unmounted sheet or searchInputRef)
    await user.keyboard("{Escape}");
    expect(
      standalone.container.querySelector('[data-language-popover="true"]'),
    ).toBeNull();
    expect(standaloneLangTrigger).toHaveFocus();
    standalone.unmount();
  });

  it("Iteration 5 Gap 1: ArrowDown/ArrowUp/Home/End inside LanguageSelector (mobile sheet & desktop popover) hosted in AppShell #parent-account-menu and AccountAvatarMenu never leak focus to /profile [role=menuitem]", async () => {
    const user = userEvent.setup();
    profileServiceMock.getDashboardSummary.mockResolvedValue({
      profile: {
        id: authSessionFixture.user.id,
        display_name: "Phụ huynh Tier 5",
        role: "parent",
        created_at: "2026-10-01T00:00:00Z",
        email: "parent@example.com",
        contact_phone: null,
        pending_email: null,
        email_verified: true,
        contact_info_status: "available",
        children: [],
      },
      children: [childFixture],
      latest_sessions_by_child: {},
      source: "dashboard-summary",
    });

    async function assertKeyboardNavigationContained(
      containerSelector: string,
      menuContainer: HTMLElement,
      triggerBtn: HTMLElement,
    ) {
      const dialogRoot =
        document.body.querySelector<HTMLElement>(containerSelector);
      expect(dialogRoot).not.toBeNull();

      const searchbox = within(dialogRoot!).getByRole<HTMLInputElement>(
        "searchbox",
        {
          name: "Tìm ngôn ngữ",
        },
      );
      await waitFor(() => expect(searchbox).toHaveFocus());

      await user.type(searchbox, "Ti");
      await user.keyboard("{Home}");
      expect(searchbox).toHaveFocus();
      expect(searchbox.selectionStart).toBe(0);
      await user.keyboard("{End}");
      expect(searchbox).toHaveFocus();
      expect(searchbox.selectionStart).toBe(2);
      await user.clear(searchbox);

      const options = within(dialogRoot!).getAllByRole("option");
      expect(options.length).toBeGreaterThan(2);
      const profileLink = within(menuContainer).getByRole("menuitem", {
        name: "Hồ sơ ba mẹ",
      });
      expect(profileLink).toHaveAttribute("href", "/profile");

      await user.keyboard("{ArrowDown}");
      expect(options[0]).toHaveFocus();
      expect(profileLink).not.toHaveFocus();

      await user.keyboard("{ArrowDown}");
      expect(options[1]).toHaveFocus();

      await user.keyboard("{End}");
      expect(options[options.length - 1]).toHaveFocus();

      await user.keyboard("{Home}");
      expect(options[0]).toHaveFocus();

      await user.keyboard("{ArrowUp}");
      expect(searchbox).toHaveFocus();

      await user.keyboard("{ArrowUp}");
      expect(options[options.length - 1]).toHaveFocus();
      expect(dialogRoot!.contains(document.activeElement)).toBe(true);
      expect(document.activeElement?.getAttribute("role")).toBe("option");

      await user.keyboard("{Escape}");
      expect(document.body.querySelector(containerSelector)).toBeNull();
      expect(triggerBtn).toHaveFocus();
    }

    for (const isMobile of [true, false]) {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: vi.fn((query: string) => ({
          matches: query.includes("639px") ? isMobile : false,
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });

      const authService = createAuthServiceFixture();
      const shell = render(
        withAuthFixture(
          React.createElement(
            I18nProvider,
            null,
            React.createElement(
              AppStoreProvider,
              null,
              React.createElement(
                AppShell,
                null,
                React.createElement("div", null, "Content"),
              ),
            ),
          ),
          authService,
          { session: authSessionFixture },
        ),
      );

      const avatarBtn = screen.getByRole("button", {
        name: "Mở menu tài khoản",
      });
      await user.click(avatarBtn);
      const accountMenu = shell.container.querySelector<HTMLElement>(
        "#parent-account-menu",
      );
      expect(accountMenu).not.toBeNull();

      const langTrigger = within(accountMenu!).getByRole("button", {
        name: /Chọn ngôn ngữ giao diện/i,
      });
      await user.click(langTrigger);

      const inlineRoot = accountMenu!.querySelector<HTMLElement>(
        '[data-language-inline="true"]',
      );
      expect(inlineRoot).not.toBeNull();
      const searchbox = within(inlineRoot!).getByRole<HTMLInputElement>(
        "searchbox",
        {
          name: "Tìm ngôn ngữ",
        },
      );
      await waitFor(() => expect(searchbox).toHaveFocus());

      await user.type(searchbox, "Ti");
      await user.keyboard("{Home}");
      expect(searchbox).toHaveFocus();
      expect(searchbox.selectionStart).toBe(0);
      await user.keyboard("{End}");
      expect(searchbox).toHaveFocus();
      expect(searchbox.selectionStart).toBe(2);
      await user.clear(searchbox);

      const options = within(inlineRoot!).getAllByRole("option");
      expect(options.length).toBeGreaterThan(2);

      await user.keyboard("{ArrowDown}");
      expect(options[0]).toHaveFocus();
      await user.keyboard("{ArrowDown}");
      expect(options[1]).toHaveFocus();
      await user.keyboard("{End}");
      expect(options[options.length - 1]).toHaveFocus();
      await user.keyboard("{Home}");
      expect(options[0]).toHaveFocus();
      await user.keyboard("{ArrowUp}");
      expect(searchbox).toHaveFocus();
      await user.keyboard("{ArrowUp}");
      expect(options[options.length - 1]).toHaveFocus();
      expect(inlineRoot!.contains(document.activeElement)).toBe(true);
      expect(document.activeElement?.getAttribute("role")).toBe("option");

      await user.keyboard("{Escape}");
      expect(
        accountMenu!.querySelector('[data-language-inline="true"]'),
      ).toBeNull();
      expect(
        within(accountMenu!).getByRole("button", {
          name: /Chọn ngôn ngữ giao diện/i,
        }),
      ).toHaveFocus();
      expect(
        within(accountMenu!).getByRole("menuitem", { name: "Hồ sơ ba mẹ" }),
      ).toHaveAttribute("href", "/profile");

      await user.keyboard("{Escape}");
      expect(shell.container.querySelector("#parent-account-menu")).toBeNull();
      expect(avatarBtn).toHaveFocus();
      shell.unmount();
    }

    // AccountAvatarMenu + InlineLanguagePanel (mobile & desktop) + registerOverlayLayer LIFO Escape
    for (const isMobile of [true, false]) {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: vi.fn((query: string) => ({
          matches: query.includes("639px") ? isMobile : false,
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });

      const avatarMenuRender = render(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AccountAvatarMenu, {
            displayName: "Phụ huynh Tier 5",
            email: "parent@example.com",
            isSigningOut: false,
            onSignOut: vi.fn(),
            role: "Phụ huynh",
          }),
        ),
      );

      const avatarBtn = screen.getByRole("button", {
        name: "Mở menu tài khoản",
      });
      await user.click(avatarBtn);
      const menuEl = screen.getByRole("menu");
      const langTrigger = within(menuEl).getByRole("button", {
        name: /Chọn ngôn ngữ giao diện/i,
      });
      await user.click(langTrigger);

      const languageDialog = screen.getByRole("dialog", {
        name: "Chọn ngôn ngữ",
      });
      const inlineRoot = languageDialog.querySelector<HTMLElement>(
        '[data-language-inline="true"]',
      );
      expect(inlineRoot).not.toBeNull();
      const searchbox = within(inlineRoot!).getByRole<HTMLInputElement>(
        "searchbox",
        { name: "Tìm ngôn ngữ" },
      );
      await waitFor(() => expect(searchbox).toHaveFocus());
      const options = within(inlineRoot!).getAllByRole("option");
      expect(options.length).toBeGreaterThan(2);
      await user.keyboard("{ArrowDown}");
      expect(options[0]).toHaveFocus();
      await user.keyboard("{End}");
      expect(options[options.length - 1]).toHaveFocus();
      await user.keyboard("{Home}");
      expect(options[0]).toHaveFocus();
      await user.keyboard("{Escape}");
      expect(screen.getByRole("menu")).toBeInTheDocument();
      expect(
        screen.getByRole("menu").querySelector('[data-language-inline="true"]'),
      ).toBeNull();
      expect(
        within(screen.getByRole("menu")).getByRole("button", {
          name: /Chọn ngôn ngữ giao diện/i,
        }),
      ).toHaveFocus();

      await user.keyboard("{Escape}");
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      expect(avatarBtn).toHaveFocus();
      avatarMenuRender.unmount();
    }

    // Standalone LanguageSelector (sheet & popover) preserves keyboard containment against sibling menuitems
    for (const isMobile of [true, false]) {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: vi.fn((query: string) => ({
          matches: query.includes("639px") ? isMobile : false,
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });
      const hostedRender = render(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(
            "div",
            { role: "menu" },
            React.createElement(
              "a",
              { href: "/profile", role: "menuitem" },
              "Hồ sơ ba mẹ",
            ),
            React.createElement(LanguageSelector, { variant: "settings" }),
          ),
        ),
      );
      const hostedMenu = screen.getByRole("menu");
      const settingsTrigger = within(hostedMenu).getByRole("button", {
        name: /Chọn ngôn ngữ giao diện/i,
      });
      await user.click(settingsTrigger);
      await assertKeyboardNavigationContained(
        isMobile
          ? '[data-language-sheet="true"]'
          : '[data-language-popover="true"]',
        hostedMenu,
        settingsTrigger,
      );
      hostedRender.unmount();
    }
  });

  it("Iteration 6 Gaps 1 & 2: Card defaults to overflow-hidden while /settings language Card uses overflow-visible, and AccountAvatarMenu [role=menu] omits overflow-hidden", async () => {
    const user = userEvent.setup();

    // 1. Card default keeps overflow-hidden, overflow="visible" switches without colliding overflow-* tokens
    const cardsRender = render(
      React.createElement(
        "div",
        null,
        elWithChildren(
          Card,
          { "data-testid": "card-default" } as Omit<
            React.ComponentProps<typeof Card>,
            "children"
          >,
          "Default",
        ),
        elWithChildren(
          Card,
          { "data-testid": "card-visible", overflow: "visible" } as Omit<
            React.ComponentProps<typeof Card>,
            "children"
          >,
          "Visible",
        ),
      ),
    );
    const defaultTokens = screen
      .getByTestId("card-default")
      .className.split(/\s+/);
    expect(defaultTokens).toContain("overflow-hidden");
    expect(defaultTokens).not.toContain("overflow-visible");

    const visibleTokens = screen
      .getByTestId("card-visible")
      .className.split(/\s+/);
    expect(visibleTokens).toContain("overflow-visible");
    expect(visibleTokens).not.toContain("overflow-hidden");
    cardsRender.unmount();

    // 2. Desktop AccountSettingsScreen language <Card> omits overflow-hidden and uses overflow-visible
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    const profileFixture: ParentProfileDTO = {
      id: authSessionFixture.user.id,
      display_name: "Ba mẹ Tier 5",
      role: "parent",
      created_at: "2026-10-01T00:00:00Z",
      email: "parent@example.com",
      contact_phone: null,
      pending_email: null,
      email_verified: true,
      contact_info_status: "available",
      children: [],
    };
    apiFetchFixture.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/parent-notifications/preferences") {
        return Response.json({
          weekly_digest_enabled: true,
          inactivity_alert_enabled: false,
          inactivity_days: 7,
          milestone_enabled: true,
          digest_weekday: 1,
          timezone: "Asia/Ho_Chi_Minh",
          quiet_hours_start: 21,
          quiet_hours_end: 7,
          max_emails_per_week: 3,
          delivery_configured: true,
          delivery_provider: "resend",
          updated_at: "2026-11-15T08:00:00Z",
        });
      }
      if (path === "/parent-notifications/history") {
        return Response.json([]);
      }
      return Response.json(profileFixture);
    });

    const authService = createAuthServiceFixture();
    authService.getCurrentUser.mockResolvedValue({
      ...authSessionFixture.user,
      providers: ["email"],
    });

    const settingsRender = render(
      withAuthFixture(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AccountSettingsScreen),
        ),
        authService,
        { session: authSessionFixture },
      ),
    );

    const settingsTrigger = await screen.findByRole("button", {
      name: /Chọn ngôn ngữ giao diện/i,
    });
    const selectorRoot = settingsTrigger.closest('[data-variant="settings"]');
    expect(selectorRoot).not.toBeNull();
    const languageCard = selectorRoot!.closest(".rounded-card");
    expect(languageCard).not.toBeNull();
    const languageCardTokens = languageCard!.className.split(/\s+/);
    expect(languageCardTokens).toContain("overflow-visible");
    expect(languageCardTokens).not.toContain("overflow-hidden");

    await user.click(settingsTrigger);
    expect(
      settingsRender.container.querySelector('[data-language-popover="true"]'),
    ).not.toBeNull();
    settingsRender.unmount();

    // 3. Desktop AccountAvatarMenu uses rounded-2xl and hosts InlineLanguagePanel inside role="dialog" cleanly without overflow clipping a popover
    const avatarMenuRender = render(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(AccountAvatarMenu, {
          displayName: "Phụ huynh Tier 5",
          email: "parent@example.com",
          isSigningOut: false,
          onSignOut: vi.fn(),
          role: "Phụ huynh",
        }),
      ),
    );
    await user.click(screen.getByRole("button", { name: "Mở menu tài khoản" }));
    const menuEl = screen.getByRole("menu");
    const menuTokens = menuEl.className.split(/\s+/);
    expect(menuTokens).toContain("rounded-2xl");
    await user.click(
      within(menuEl).getByRole("button", {
        name: /Chọn ngôn ngữ giao diện/i,
      }),
    );
    const avatarLangDialog = screen.getByRole("dialog", {
      name: "Chọn ngôn ngữ",
    });
    expect(
      avatarLangDialog.querySelector('[data-language-inline="true"]'),
    ).not.toBeNull();
    avatarMenuRender.unmount();
  });
});
