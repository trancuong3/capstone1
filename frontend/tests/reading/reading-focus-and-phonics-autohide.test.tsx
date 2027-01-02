import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PhonicsLessonCard } from "@/components/reading/phonics-lesson-card";
import { PhonicsUnavailableNotice } from "@/components/reading/phonics-unavailable-notice";
import { ReadingLayout } from "@/components/reading/reading-layout";
import { ReadingScreen } from "@/components/reading/reading-screen";
import type { ReadingServices } from "@/hooks/use-reading-services";
import type { AudioQualitySnapshot } from "@/lib/reading/audio-quality";
import {
  buildPhonicsLesson,
  type SupportedPhonicsLessonPlan,
} from "@/lib/reading/phonics-lesson";
import { resetAutomationPreferencesCache } from "@/lib/reading/automation-preferences";
import { resetVoiceLockAndPolicyForTests } from "@/lib/reading/session-voice-lock";
import { resetSpeechPreferencesCache } from "@/lib/reading/speech-preferences";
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

const {
  servicesHook,
  speechRecorderMock,
  speechPlayerMock,
  speechServiceMock,
} = vi.hoisted(() => ({
  servicesHook: vi.fn<() => ReadingServices>(),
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
  speechPlayerMock: {
    isPlaying: false,
    isPaused: false,
    state: "idle" as const,
    fallbackNotice: null,
    play: vi.fn<(text: string, options?: unknown) => Promise<void>>(
      async () => {},
    ),
    playWithWordTimings: vi.fn(async () => {}),
    playPhonicsLesson: vi.fn<
      (
        lesson: SupportedPhonicsLessonPlan,
        opts?: { readonly onStepChange?: (stepIndex: number) => void },
      ) => Promise<void>
    >(async () => {}),
    pause: vi.fn(),
    resume: vi.fn(async () => {}),
    stop: vi.fn(),
  },
  speechServiceMock: {
    synthesize: vi.fn(),
    synthesizePhonics: vi.fn(),
    transcribe: vi.fn(),
    getVoiceStatus: vi.fn(),
  },
}));

const delayedPhonicsCard = vi.hoisted(() => ({
  hold: false,
  release: null as (() => void) | null,
}));

vi.mock("@/components/reading/phonics-lesson-card", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/components/reading/phonics-lesson-card")
    >();
  const { createElement, useEffect, useState } = await import("react");
  return {
    ...actual,
    PhonicsLessonCard: (
      props: import("@/components/reading/phonics-lesson-card").PhonicsLessonCardProps,
    ) => {
      const [ready, setReady] = useState(!delayedPhonicsCard.hold);
      useEffect(() => {
        if (!ready) delayedPhonicsCard.release = () => setReady(true);
        return () => {
          delayedPhonicsCard.release = null;
        };
      }, [ready]);
      return ready ? createElement(actual.PhonicsLessonCard, props) : null;
    },
  };
});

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
vi.mock("@/lib/api/voice-studio-service", () => ({
  createVoiceStudioService: () => ({
    listVoices: async () => ({
      voices: [],
      default_voice_id: "local_north_truc_ly",
    }),
  }),
}));

function makePage(
  words: readonly string[],
  pageNum = 1,
  text?: string,
): ReadingPageDTO {
  return {
    page_id: `30000000-0000-4000-8000-0000000000${String(pageNum).padStart(2, "0")}`,
    page_revision_id: `40000000-0000-4000-8000-0000000000${String(pageNum).padStart(2, "0")}`,
    page_number: pageNum,
    text: text ?? words.join(" "),
    confidence: 0.98,
    width: 600,
    height: 800,
    words: words.map((w, index) => ({
      word_id: `50000000-0000-4000-8000-00000000${String(pageNum).padStart(2, "0")}${String(index).padStart(2, "0")}`,
      word_index: index,
      text: w,
      bbox: [
        0.06 + (index % 5) * 0.16,
        0.18 + Math.floor(index / 5) * 0.1,
        0.12,
        0.05,
      ] as const,
    })),
  };
}

function createReadingServices(activePage: ReadingPageDTO): ReadingServices {
  const secondPage = makePage(["Sang", "trang", "hai."], 2);
  const progress: ReadingSessionPageProgressDTO = {
    session_id: TEST_SESSION_ID,
    persisted: true,
    start_page_id: activePage.page_id,
    end_page_id: secondPage.page_id,
    current_page_id: activePage.page_id,
    start_page_number: activePage.page_number,
    end_page_number: secondPage.page_number,
    current_page_number: activePage.page_number,
    current_index: 0,
    total_pages: 2,
    completed_pages: 0,
    pages: [activePage, secondPage].map((p, order) => ({
      page_id: p.page_id,
      page_revision_id: p.page_revision_id,
      page_number: p.page_number,
      page_order: order,
      status: order === 0 ? ("IN_PROGRESS" as const) : ("PENDING" as const),
      started_at: null,
      completed_at: null,
    })),
  };

  return {
    bookService: {
      list: vi.fn().mockResolvedValue([bookFixture]),
      get: vi.fn().mockResolvedValue(bookFixture),
      listPages: vi.fn().mockResolvedValue([]),
    },
    childService: {
      list: vi.fn().mockResolvedValue([childFixture]),
      get: vi.fn().mockResolvedValue(childFixture),
    },
    comprehensionService: {
      getQuestion: vi.fn().mockRejectedValue(new Error("No question")),
      submitAnswer: vi.fn().mockRejectedValue(new Error("No answer")),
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
        message: "OK",
        mediaRecorderSupported: true,
      }),
      retry: vi.fn().mockResolvedValue("ready"),
    },
    pageMatchService: {
      retryCurrentPage: vi.fn().mockResolvedValue(activePage),
      selectPage: vi.fn().mockResolvedValue(secondPage),
    },
    readingService: {
      get: vi.fn().mockResolvedValue({
        ...sessionSummaryFixture,
        state: "PAGE_READY",
        ended_at: null,
        duration_ms: null,
      }),
      getCurrentPage: vi.fn().mockResolvedValue(activePage),
      getPageProgress: vi.fn().mockResolvedValue(progress),
      navigateToPage: vi.fn().mockResolvedValue(progress),
      completeCurrentPage: vi.fn().mockResolvedValue({
        ...progress,
        completed_pages: 1,
      }),
      getCompletionSummary: vi.fn().mockResolvedValue({
        duration_minutes: 3,
        pages_explored: 1,
        practiced_words: 1,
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
  } as unknown as ReadingServices;
}

describe("Reading focus decluttering & phonics auto-hide", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delayedPhonicsCard.hold = false;
    delayedPhonicsCard.release = null;
    resetVoiceLockAndPolicyForTests();
    resetSpeechPreferencesCache();
    resetAutomationPreferencesCache();
    speechPlayerMock.play.mockResolvedValue(undefined);
    speechPlayerMock.playPhonicsLesson.mockResolvedValue(undefined);
    speechRecorderMock.getQuality.mockReturnValue({
      status: "SPEECH_DETECTED",
      durationMs: 1200,
      speechDurationMs: 700,
      silenceDurationMs: 500,
      rms: 0.05,
      peak: 0.08,
      noiseFloor: 0.005,
      clipped: false,
      isSpeaking: false,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it("keeps unsupported word actions disabled during capture or scoring and toggles only the owned audio", () => {
    const lesson = buildPhonicsLesson("12");
    if (lesson.supported) throw new Error("Expected a whole-word fallback");
    expect(lesson.canPlayWholeWord).toBe(true);
    const onPlayWord = vi.fn();
    const onStopAudio = vi.fn();
    const onUserInteract = vi.fn();
    const props = { lesson, onPlayWord, onStopAudio, onUserInteract };
    const { rerender } = render(
      <PhonicsUnavailableNotice {...props} isPlayingWord isListeningRetry />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dừng phát" }));
    expect(screen.getByRole("button", { name: "Dừng phát" })).toBeDisabled();
    rerender(
      <PhonicsUnavailableNotice {...props} isPlayingWord practicePending />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dừng phát" }));
    expect(screen.getByRole("button", { name: "Dừng phát" })).toBeDisabled();
    rerender(
      <PhonicsUnavailableNotice
        {...props}
        isPlayingWord
        onStopAudio={undefined}
      />,
    );
    expect(screen.getByRole("button", { name: "Nghe từ" })).toBeDisabled();
    expect(onPlayWord).not.toHaveBeenCalled();
    expect(onStopAudio).not.toHaveBeenCalled();
    expect(onUserInteract).not.toHaveBeenCalled();

    rerender(<PhonicsUnavailableNotice {...props} isPlayingWord />);
    const stop = screen.getByRole("button", { name: "Dừng phát" });
    expect(stop).toBeEnabled();
    expect(stop).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(stop);
    expect(onStopAudio).toHaveBeenCalledOnce();
    expect(onPlayWord).not.toHaveBeenCalled();
    expect(onUserInteract).toHaveBeenCalledOnce();
    expect(onUserInteract.mock.invocationCallOrder[0]).toBeLessThan(
      onStopAudio.mock.invocationCallOrder[0]!,
    );
    rerender(<PhonicsUnavailableNotice {...props} />);
    const listen = screen.getByRole("button", { name: "Nghe từ" });
    expect(listen).toBe(stop);
    expect(listen).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(listen);
    expect(onPlayWord).toHaveBeenCalledOnce();
    expect(onStopAudio).toHaveBeenCalledOnce();
  });

  it("retains the explicit glossary when the whole word has no verified spelling", () => {
    const lesson = buildPhonicsLesson("Lan", {
      rejectCapitalizedProperNoun: true,
    });
    if (lesson.supported) throw new Error("Expected an unverified proper noun");
    expect(lesson.canPlayWholeWord).toBe(true);
    const onPlayWord = vi.fn();
    render(
      <PhonicsLessonCard
        activeStepIndex={null}
        lesson={lesson}
        glossaryWord="Lan"
        onPlayWord={onPlayWord}
      />,
    );
    expect(screen.getByTestId("phonics-lesson-unsupported")).toBeVisible();
    expect(screen.getByTestId("phonics-tab-meaning")).toBeVisible();
    expect(screen.getByRole("button", { name: "Nghe từ" })).toBeEnabled();
    expect(onPlayWord).not.toHaveBeenCalled();
  });

  it("renders PhonicsLessonCard auto-hide bar and notifies onUserInteract on Meaning tab or Listen word", () => {
    const lesson = buildPhonicsLesson("bông");
    const onUserInteract = vi.fn();
    const onPlayWord = vi.fn();

    render(
      <PhonicsLessonCard
        activeStepIndex={null}
        autoHideDurationMs={1800}
        compact
        isAutoHiding
        lesson={lesson}
        onPlayWord={onPlayWord}
        onUserInteract={onUserInteract}
      />,
    );

    const card = screen.getByTestId("phonics-lesson-card");
    expect(card).toHaveAttribute("data-phonics-auto-hiding", "true");
    expect(screen.getByTestId("phonics-auto-hide-bar")).toBeInTheDocument();
    expect(
      screen.getByText("Đánh vần xong · Tự ẩn để bé nhìn rõ chữ…"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Nghe từ" }));
    expect(onUserInteract).toHaveBeenCalledTimes(1);
    expect(onPlayWord).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("phonics-tab-meaning"));
    expect(onUserInteract).toHaveBeenCalledTimes(2);
  });

  it("keeps ReadingLayout feedback slot collapsed during smooth reading and lets companion bubble dismiss", () => {
    const page = makePage(["Nắng", "sáng", "rồi."], 1);
    const onDismissCompanion = vi.fn();

    const { rerender, container } = render(
      <ReadingLayout
        bookTitle="Chuyện buổi sáng"
        currentWordId={page.words[0]!.word_id}
        currentWordText="Nắng"
        exitHref="/books"
        isListening
        isMicRecording
        latestTranscript="Nắng sáng"
        onFinish={vi.fn()}
        onHelp={vi.fn()}
        onPause={vi.fn()}
        page={page}
      />,
    );

    const root = container.querySelector("section[data-reading-focus]");
    expect(root).toHaveAttribute("data-reading-focus", "active");
    expect(
      container.querySelector('[data-reading-feedback="true"]'),
    ).toBeNull();

    rerender(
      <ReadingLayout
        bookTitle="Chuyện buổi sáng"
        companionBubble={{
          mood: "celebrating",
          title: "Khen bé",
          message: "Con đọc rất rõ ràng!",
        }}
        currentWordId={page.words[0]!.word_id}
        currentWordText="Nắng"
        exitHref="/books"
        isListening={false}
        isMicRecording={false}
        onDismissCompanion={onDismissCompanion}
        onFinish={vi.fn()}
        onHelp={vi.fn()}
        onPause={vi.fn()}
        page={page}
      />,
    );

    expect(screen.getByTestId("reading-companion-bubble")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("dismiss-companion-bubble-btn"));
    expect(onDismissCompanion).toHaveBeenCalledTimes(1);
  });

  it("gives teacher playback priority over a stale celebration and keeps live teaching cues", () => {
    const page = makePage(["Nắng", "sáng", "rồi."], 1);
    const props = {
      bookTitle: "Chuyện buổi sáng",
      currentWordId: page.words[0]!.word_id,
      exitHref: "/books",
      isListening: false,
      onFinish: vi.fn(),
      onHelp: vi.fn(),
      onPause: vi.fn(),
      page,
      companionBubble: {
        mood: "celebrating" as const,
        title: "Con giỏi lắm!",
        message: "Con đã tự sửa được lỗi rồi!",
      },
    };

    const { rerender } = render(<ReadingLayout {...props} isPlayingSample />);
    expect(screen.queryByTestId("reading-companion-bubble")).toBeNull();
    rerender(<ReadingLayout {...props} isReadingWord />);
    expect(screen.queryByTestId("reading-companion-bubble")).toBeNull();
    rerender(<ReadingLayout {...props} isCompanionSpeaking />);
    expect(screen.queryByTestId("reading-companion-bubble")).toBeNull();
    rerender(
      <ReadingLayout
        {...props}
        isCompanionSpeaking
        companionBubble={{
          mood: "teaching",
          title: "Cùng đọc nhé",
          message: "Mình thử đọc từng tiếng nhé.",
        }}
      />,
    );
    expect(screen.getByTestId("reading-companion-bubble")).toHaveTextContent(
      "Mình thử đọc từng tiếng nhé.",
    );
  });

  it("keeps the phonics lesson available if audio finishes before its lazy card renders", async () => {
    servicesHook.mockReturnValue(
      createReadingServices(makePage(["Nắng", "vàng."])),
    );
    render(
      <ReadingScreen
        initialUiState="reading"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );
    await screen.findByLabelText("Trang sách 1");

    // Warm the module itself, then delay the card's actual render to model a
    // slow lazy component mount while cached guidance finishes immediately.
    fireEvent.click(screen.getByRole("button", { name: "Nghe đánh vần" }));
    await screen.findByTestId("phonics-lesson-card");
    fireEvent.click(
      screen.getByRole("button", { name: "Đóng hướng dẫn đánh vần" }),
    );
    expect(screen.queryByTestId("phonics-lesson-card")).toBeNull();

    delayedPhonicsCard.hold = true;
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Nghe đánh vần" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(delayedPhonicsCard.release).toEqual(expect.any(Function));
    expect(screen.queryByTestId("phonics-lesson-card")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    // The original code consumes its 1.8s countdown while the panel is absent.
    expect(delayedPhonicsCard.release).toEqual(expect.any(Function));
    await act(async () => delayedPhonicsCard.release?.());
    expect(screen.getByTestId("phonics-lesson-card")).toBeVisible();
    expect(screen.getByTestId("phonics-auto-hide-bar")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1700);
    });
    expect(screen.getByTestId("phonics-lesson-card")).toBeVisible();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(screen.queryByTestId("phonics-lesson-card")).toBeNull();
  });

  it("auto-hides phonics card after spelling completes, pauses auto-hide on Meaning tab, and keeps utility tools collapsed by default", async () => {
    const multiSentencePage = makePage(
      ["Nắng", "vàng", "chiếu", "nhẹ.", "Mèo", "nhỏ", "nằm", "ngoan."],
      1,
      "Nắng vàng chiếu nhẹ. Mèo nhỏ nằm ngoan.",
    );
    servicesHook.mockReturnValue(createReadingServices(multiSentencePage));

    render(
      <ReadingScreen
        initialUiState="reading"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );

    await screen.findByLabelText("Trang sách 1");

    // Secondary tools (prosody cues, co-reading, duet mode) are collapsed out of the reading flow by default!
    expect(screen.queryByTestId("reading-tools-popover")).toBeNull();
    expect(screen.queryByTestId("prosody-breathing-cues-bar")).toBeNull();
    expect(screen.queryByTestId("duet-mode-toggle")).toBeNull();

    // Clicking the single Options/Tools chip reveals all secondary study tools cleanly on demand.
    fireEvent.click(screen.getByTestId("reading-tools-toggle"));
    expect(screen.getByTestId("reading-tools-popover")).toBeVisible();
    expect(screen.getByTestId("prosody-breathing-cues-bar")).toBeVisible();
    expect(screen.getByTestId("reading-open-co-reading-btn")).toBeVisible();
    expect(screen.getByTestId("duet-mode-toggle")).toBeVisible();
    fireEvent.click(screen.getByTestId("reading-tools-toggle"));
    expect(screen.queryByTestId("reading-tools-popover")).toBeNull();

    // Pre-load the dynamic PhonicsLessonCard chunk before switching to fake timers.
    fireEvent.click(screen.getByRole("button", { name: "Nghe đánh vần" }));
    const firstCard = await screen.findByTestId(
      "phonics-lesson-card",
      {},
      { timeout: 5000 },
    );
    expect(firstCard).toBeVisible();

    // Clicking a word on the page immediately dismisses the phonics frame for clear reading.
    fireEvent.click(screen.getByRole("button", { name: "vàng" }));
    expect(screen.queryByTestId("phonics-lesson-card")).toBeNull();

    // Now test auto-hide after spelling completes with fake timers.
    vi.useFakeTimers();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Nghe đánh vần" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const autoHideCard = screen.getByTestId("phonics-lesson-card");
    expect(autoHideCard).toHaveAttribute("data-phonics-auto-hiding", "true");
    expect(screen.getByTestId("phonics-auto-hide-bar")).toBeInTheDocument();

    // Before 1800ms it is still visible; after 1800ms it hides automatically!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.getByTestId("phonics-lesson-card")).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(screen.queryByTestId("phonics-lesson-card")).toBeNull();

    // Re-open phonics, then switch to "Nghĩa từ" tab while auto-hiding -> auto-hide cancels!
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Nghe đánh vần" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("phonics-lesson-card")).toHaveAttribute(
      "data-phonics-auto-hiding",
      "true",
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId("phonics-tab-meaning"));
    });
    expect(screen.getByTestId("phonics-lesson-card")).not.toHaveAttribute(
      "data-phonics-auto-hiding",
      "true",
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByTestId("phonics-lesson-card")).toBeInTheDocument();
  });
});
