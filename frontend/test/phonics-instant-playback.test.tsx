import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PhonicsLessonCard } from "@/components/reading/phonics-lesson-card";
import { ReadingScreen } from "@/components/reading/reading-screen";
import { DifficultWordPracticePanel } from "@/components/reports/difficult-word-practice-panel";
import type { ReadingServices } from "@/hooks/use-reading-services";
import type { PhonicsPlayOptions } from "@/hooks/use-speech-player";
import {
  createSpeechService,
  type SpeechService,
} from "@/lib/api/speech-service";
import type { VoiceStudioService } from "@/lib/api/voice-studio-service";
import type { AudioQualitySnapshot } from "@/lib/reading/audio-quality";
import * as browserWasmTts from "@/lib/reading/browser-wasm-tts";
import type { BrowserWasmPhonicsStepEvent } from "@/lib/reading/browser-wasm-tts";
import {
  buildPhonicsLesson,
  type SupportedPhonicsLessonPlan,
} from "@/lib/reading/phonics-lesson";
import { resetAutomationPreferencesCache } from "@/lib/reading/automation-preferences";
import {
  resetVoiceLockAndPolicyForTests,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";
import { resetSpeechPreferencesCache } from "@/lib/reading/speech-preferences";
import {
  resetSharedPhonicsCachesForTests,
  TtsPlayback,
} from "@/lib/reading/tts-playback";
import {
  markHostedLocalUnconfigured,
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
} from "@/types/reading";
import type { DifficultWordDTO } from "@/types/reports";

const {
  servicesHook,
  speechRecorderMock,
  speechPlayerMock,
  difficultWordServiceMock,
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
    state: "idle" as
      | "idle"
      | "loading"
      | "playing"
      | "paused"
      | "completed"
      | "fallback"
      | "error",
    fallbackNotice: null as string | null,
    setCacheContext: vi.fn(),
    play: vi.fn<(text: string, options?: unknown) => Promise<void>>(
      async () => {},
    ),
    prefetch: vi.fn(async () => {}),
    prefetchPhonics: vi.fn<
      (
        lesson: SupportedPhonicsLessonPlan,
        options?: PhonicsPlayOptions,
      ) => Promise<void>
    >(async () => {}),
    playWithWordTimings: vi.fn(async () => {}),
    playPhonicsLesson: vi.fn<
      (
        lesson: SupportedPhonicsLessonPlan,
        options?: PhonicsPlayOptions,
      ) => Promise<void>
    >(async () => {}),
    pause: vi.fn(),
    resume: vi.fn(async () => {}),
    stop: vi.fn(),
  },
  difficultWordServiceMock: {
    getPracticeHistory: vi.fn(async () => ({
      storage_ready: true,
      items: [],
    })),
    evaluatePracticeWord: vi.fn(),
  },
}));

vi.mock("@/lib/api/browser-auth", () => ({
  getBrowserAccessToken: vi.fn(async () => "instant-phonics-test-token"),
  invalidateBrowserTokenCache: vi.fn(),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));
vi.mock("@/hooks/use-reading-services", () => ({
  useReadingServices: servicesHook,
}));
vi.mock("@/hooks/use-report-services", () => ({
  useReportServices: () => ({
    difficultWordService: difficultWordServiceMock,
  }),
}));
vi.mock("@/hooks/use-speech-recorder", () => ({
  useSpeechRecorder: () => speechRecorderMock,
}));
vi.mock("@/hooks/use-speech-player", () => ({
  useSpeechPlayer: () => speechPlayerMock,
}));
vi.mock("@/lib/api/voice-studio-service", () => ({
  createVoiceStudioService: () => ({
    listVoices: async () => ({
      voices: [],
      default_voice_id: "local_north_truc_ly",
    }),
    synthesizeTimed: vi.fn(),
  }),
}));

function makeWavBuffer(tag = 1): ArrayBuffer {
  const buf = new ArrayBuffer(48);
  const view = new DataView(buf);
  view.setUint32(0, 0x46464952, true); // RIFF
  view.setUint32(4, 40, true);
  view.setUint32(8, 0x45564157, true); // WAVE
  view.setUint32(44, tag, true);
  return buf;
}

function makeHostedNoLiveHealth() {
  return {
    default_mode: "local_only",
    default_voice_id: "local_north_truc_ly",
    local: {
      configured: false,
      available: false,
      stt_ready: false,
      tts_ready: false,
      error_code: "LOCAL_VOICE_UNCONFIGURED",
      stt_error_code: "LOCAL_VOICE_UNCONFIGURED",
      tts_error_code: "LOCAL_VOICE_UNCONFIGURED",
    },
    google: {
      stt_configured: false,
      tts_configured: false,
      stt_cooldown: false,
      tts_cooldown: false,
    },
  } as never;
}

function makePage(words: readonly string[], pageNum = 1): ReadingPageDTO {
  return {
    page_id: `30000000-0000-4000-8000-0000000000${String(pageNum).padStart(2, "0")}`,
    page_revision_id: `40000000-0000-4000-8000-0000000000${String(pageNum).padStart(2, "0")}`,
    page_number: pageNum,
    text: words.join(" "),
    confidence: 0.98,
    width: 600,
    height: 800,
    words: words.map((w, index) => ({
      word_id: `50000000-0000-4000-8000-00000000${String(pageNum).padStart(2, "0")}${String(index).padStart(2, "0")}`,
      word_index: index,
      text: w,
      bbox: [0.06 + index * 0.16, 0.2, 0.12, 0.05] as const,
    })),
  };
}

function createReadingServices(activePage: ReadingPageDTO): ReadingServices {
  const progress: ReadingSessionPageProgressDTO = {
    session_id: TEST_SESSION_ID,
    persisted: true,
    start_page_id: activePage.page_id,
    end_page_id: activePage.page_id,
    current_page_id: activePage.page_id,
    start_page_number: 1,
    end_page_number: 1,
    current_page_number: 1,
    current_index: 0,
    total_pages: 1,
    completed_pages: 0,
    pages: [
      {
        page_id: activePage.page_id,
        page_revision_id: activePage.page_revision_id,
        page_number: 1,
        page_order: 0,
        status: "IN_PROGRESS",
        started_at: null,
        completed_at: null,
      },
    ],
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
      selectPage: vi.fn().mockResolvedValue(activePage),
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
      completeCurrentPage: vi.fn().mockResolvedValue(progress),
      getCompletionSummary: vi.fn().mockResolvedValue({
        duration_minutes: 1,
        pages_explored: 1,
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
  } as unknown as ReadingServices;
}

describe("Instant Vietnamese Phonics Spelling Playback", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    resetVoiceLockAndPolicyForTests();
    resetVoiceEngineStatus();
    resetSpeechPreferencesCache();
    resetAutomationPreferencesCache();
    resetSharedPhonicsCachesForTests();

    speechPlayerMock.isPlaying = false;
    speechPlayerMock.isPaused = false;
    speechPlayerMock.state = "idle";
    speechPlayerMock.fallbackNotice = null;
    speechPlayerMock.play.mockReset().mockResolvedValue(undefined);
    speechPlayerMock.prefetch.mockReset().mockResolvedValue(undefined);
    speechPlayerMock.prefetchPhonics.mockReset().mockResolvedValue(undefined);
    speechPlayerMock.playPhonicsLesson.mockReset().mockResolvedValue(undefined);
    speechPlayerMock.playWithWordTimings
      .mockReset()
      .mockResolvedValue(undefined);
    speechPlayerMock.stop.mockReset();
    speechPlayerMock.setCacheContext.mockReset();

    speechRecorderMock.isRecording = false;
    speechRecorderMock.isSpeaking = false;
    speechRecorderMock.prepare.mockReset().mockResolvedValue(undefined);
    speechRecorderMock.start.mockReset().mockResolvedValue(undefined);
    speechRecorderMock.stop
      .mockReset()
      .mockResolvedValue(new Blob(["wav"], { type: "audio/webm" }));
    speechRecorderMock.cancel.mockReset();
    speechRecorderMock.getQuality.mockReset().mockReturnValue({
      status: "SPEECH_DETECTED",
      durationMs: 700,
      voicedDurationMs: 400,
      peakRms: 0.1,
      rmsMean: 0.04,
      clipped: false,
    } as unknown as AudioQualitySnapshot);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetSharedPhonicsCachesForTests();
    resetVoiceLockAndPolicyForTests();
    resetVoiceEngineStatus();
  });

  it("does not reuse a WASM spelling step as a passage when streaming and the combined clip fail", async () => {
    const plan = buildPhonicsLesson("giấy");
    if (!plan.supported) throw new Error("Expected a spelling lesson");
    const whole = plan.steps.at(-1)!;
    expect(whole.kind).toBe("whole_syllable");
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleTtsFallback: false,
    });
    setCachedVoiceEngineHealth(makeHostedNoLiveHealth());
    markHostedLocalUnconfigured();
    vi.spyOn(browserWasmTts, "detectBrowserWasmTtsSupport").mockReturnValue({
      supported: true,
      worker: true,
      wasm: true,
      simd: true,
      indexedDb: true,
      subtleCrypto: true,
    });
    const phrases = vi.fn(async (text: string) => {
      expect(text.trim()).not.toBe("");
      return { wavBuffer: makeWavBuffer(), durationSeconds: 0.2 };
    });
    const client = {
      isReady: () => true,
      synthesizePhonicsStream: vi
        .fn()
        .mockRejectedValue(new Error("stream busy")),
      synthesizePhonics: vi.fn().mockRejectedValue(new Error("cannot combine")),
      synthesize: phrases,
    };
    vi.spyOn(browserWasmTts, "getBrowserWasmTtsClient").mockReturnValue(
      client as unknown as browserWasmTts.BrowserWasmTtsClient,
    );
    const api = {
      synthesize: vi.fn(),
      synthesizePhonics: vi.fn(),
      transcribe: vi.fn(),
    };
    const player = new TtsPlayback(api, {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn(),
    });
    player.setCacheContext({
      bookId: "book",
      pageId: "page",
      pageRevisionId: "first",
    });
    const media = vi
      .spyOn(
        player as unknown as {
          playAudio: (
            op: unknown,
            source: Blob,
            tl: unknown,
            off: number,
            start: (duration: number) => void,
          ) => Promise<number>;
        },
        "playAudio",
      )
      .mockImplementation(async (_op, _src, _timeline, _offset, start) => {
        start(0.2);
        return 0.2;
      });
    const calls = () =>
      phrases.mock.calls.filter(([text]) => text === whole.spokenText).length;
    try {
      await player.playPhonicsLesson(plan, {
        manualRequestAt: performance.now(),
      });
      expect(client.synthesizePhonicsStream).toHaveBeenCalled();
      expect(client.synthesizePhonics).toHaveBeenCalled();
      expect(calls()).toBeGreaterThan(0);
      const before = calls();
      const lastStep = media.mock.calls.at(-1)?.[1];
      await player.play(whole.spokenText);
      expect(calls()).toBe(before + 1);
      expect(media.mock.calls.at(-1)?.[1]).not.toBe(lastStep);
      await player.play(whole.spokenText);
      expect(calls()).toBe(before + 1);
      expect(api.synthesize).not.toHaveBeenCalled();
      expect(api.synthesizePhonics).not.toHaveBeenCalled();
    } finally {
      player.dispose();
    }
  });

  it("streams Step 0 immediately BEFORE Steps 1-3 finish synthesizing and advances step highlights accurately", async () => {
    const lesson = buildPhonicsLesson("nhìn");
    expect(lesson.supported).toBe(true);
    if (!lesson.supported) return;
    expect(lesson.steps.length).toBeGreaterThanOrEqual(3);

    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleTtsFallback: false,
    });
    setCachedVoiceEngineHealth(makeHostedNoLiveHealth());
    markHostedLocalUnconfigured();

    vi.spyOn(browserWasmTts, "detectBrowserWasmTtsSupport").mockReturnValue({
      supported: true,
      worker: true,
      wasm: true,
      simd: true,
      indexedDb: true,
      subtleCrypto: true,
    });

    let releaseRemainingSteps!: () => void;
    const remainingStepsGate = new Promise<void>((resolve) => {
      releaseRemainingSteps = resolve;
    });

    const synthesizePhonicsStreamMock = vi.fn(
      async (
        steps: readonly {
          readonly index: number;
          readonly kind?: string;
          readonly pauseAfterMs: number;
        }[],
        opts: {
          readonly priority?: "high" | "low";
          readonly onStepReady: (evt: BrowserWasmPhonicsStepEvent) => void;
        },
      ) => {
        // Emit Step 0 right away while Steps 1..N are still gated!
        opts.onStepReady({
          stepIndex: steps[0]!.index,
          sequenceIndex: 0,
          totalSteps: steps.length,
          wavBuffer: makeWavBuffer(10),
          sampleRate: 22050,
          durationSeconds: 0.25,
          pauseAfterMs: steps[0]!.pauseAfterMs,
          synthMs: 40,
          gender: "female",
        });

        await remainingStepsGate;

        for (let i = 1; i < steps.length; i += 1) {
          opts.onStepReady({
            stepIndex: steps[i]!.index,
            sequenceIndex: i,
            totalSteps: steps.length,
            wavBuffer: makeWavBuffer(10 + i),
            sampleRate: 22050,
            durationSeconds: 0.25,
            pauseAfterMs: steps[i]!.pauseAfterMs,
            synthMs: 35,
            gender: "female",
          });
        }
      },
    );

    vi.spyOn(browserWasmTts, "getBrowserWasmTtsClient").mockReturnValue({
      isReady: () => true,
      synthesizePhonicsStream: synthesizePhonicsStreamMock,
      synthesizePhonics: vi.fn(),
      synthesize: vi.fn(),
    } as unknown as browserWasmTts.BrowserWasmTtsClient);

    const mockSpeech: SpeechService = {
      synthesize: vi.fn(),
      synthesizePhonics: vi.fn(),
      transcribe: vi.fn(),
    };
    const mockStudio: VoiceStudioService = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn(),
    };
    const playback = new TtsPlayback(mockSpeech, mockStudio);

    const playedBlobs: Blob[] = [];
    let notifyStep0Started!: () => void;
    const step0StartedPromise = new Promise<void>((resolve) => {
      notifyStep0Started = resolve;
    });

    vi.spyOn(
      playback as unknown as {
        playAudio: (
          op: unknown,
          source: Blob,
          tl: unknown,
          off: number,
          onStart: (d: number) => void,
        ) => Promise<number>;
      },
      "playAudio",
    ).mockImplementation(async (_op, source, _tl, _off, onStart) => {
      playedBlobs.push(source);
      onStart(0.25);
      if (playedBlobs.length === 1) {
        notifyStep0Started();
      }
      return 0.25;
    });

    const stepChanges: number[] = [];
    const onPlay = vi.fn();
    const onEnded = vi.fn();

    const playPromise = playback.playPhonicsLesson(lesson, {
      onStepChange: (idx) => stepChanges.push(idx),
      onPlay,
      onEnded,
    });

    // Step 0 MUST begin playing BEFORE remainingStepsGate is released!
    await step0StartedPromise;
    expect(playedBlobs).toHaveLength(1);
    expect(stepChanges).toEqual([lesson.steps[0]!.index]);
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(mockSpeech.synthesizePhonics).not.toHaveBeenCalled();

    // Release Steps 1..N and confirm all steps finish in order.
    // Cold Step 0 for "nhìn" ("i, nờ, in.") is micro-split into a lead_unit
    // audio slot + the remaining Step 0 units, so 5 audio blobs play across
    // the 4 logical phonics steps without emitting duplicate step highlights.
    releaseRemainingSteps();
    await playPromise;

    const requestedSteps = synthesizePhonicsStreamMock.mock.calls[0]?.[0] ?? [];
    expect(requestedSteps).toHaveLength(lesson.steps.length + 1);
    expect(requestedSteps[0]?.kind).toBe("lead_unit");
    expect(playedBlobs).toHaveLength(lesson.steps.length + 1);
    expect(stepChanges).toEqual(lesson.steps.map((s) => s.index));
    expect(onEnded).toHaveBeenCalledTimes(1);
    expect(synthesizePhonicsStreamMock).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ priority: "high" }),
    );
    playback.dispose();
  });

  it.each([null, 1, 2])(
    "reuses the contiguous prefix and plays all steps after prefetch stopped at %s",
    async (prefix) => {
      const lesson = buildPhonicsLesson("bông");
      expect(lesson.supported).toBe(true);
      if (!lesson.supported) return;

      setVoicePolicyPreferences({
        providerMode: "local_only",
        allowGoogleTtsFallback: false,
      });
      setCachedVoiceEngineHealth(makeHostedNoLiveHealth());
      markHostedLocalUnconfigured();

      vi.spyOn(browserWasmTts, "detectBrowserWasmTtsSupport").mockReturnValue({
        supported: true,
        worker: true,
        wasm: true,
        simd: true,
        indexedDb: true,
        subtleCrypto: true,
      });

      const synthesizePhonicsStreamMock = vi.fn(
        async (
          steps: readonly {
            readonly index: number;
            readonly kind?: string;
            readonly pauseAfterMs: number;
          }[],
          opts: {
            readonly priority?: "high" | "low";
            readonly onStepReady: (evt: BrowserWasmPhonicsStepEvent) => void;
          },
        ) => {
          for (let i = 0; i < steps.length; i += 1) {
            if (opts.priority === "low" && prefix !== null && i === prefix) {
              throw new DOMException("prefetch interrupted", "AbortError");
            }
            opts.onStepReady({
              stepIndex: steps[i]!.index,
              sequenceIndex: i,
              totalSteps: steps.length,
              wavBuffer: makeWavBuffer(20 + i),
              sampleRate: 22050,
              durationSeconds: 0.2,
              pauseAfterMs: steps[i]!.pauseAfterMs,
              synthMs: 15,
              gender: "female",
            });
          }
        },
      );

      vi.spyOn(browserWasmTts, "getBrowserWasmTtsClient").mockReturnValue({
        isReady: () => true,
        synthesizePhonicsStream: synthesizePhonicsStreamMock,
        synthesizePhonics: vi.fn(),
        synthesize: vi.fn(),
      } as unknown as browserWasmTts.BrowserWasmTtsClient);

      const mockSpeech: SpeechService = {
        synthesize: vi.fn(),
        synthesizePhonics: vi.fn(),
        transcribe: vi.fn(),
      };
      const mockStudio: VoiceStudioService = {
        listVoices: vi.fn(),
        synthesizeTimed: vi.fn(),
      };

      const firstInstance = new TtsPlayback(mockSpeech, mockStudio);
      expect(firstInstance.getState()).toBe("idle");
      await firstInstance.prefetchPhonics(lesson);
      expect(firstInstance.getState()).toBe("idle");
      expect(synthesizePhonicsStreamMock).toHaveBeenCalledTimes(1);
      expect(synthesizePhonicsStreamMock).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining({ priority: "low" }),
      );
      firstInstance.dispose();

      // A new player must reuse every cached step and synthesize only the missing tail.
      const secondInstance = new TtsPlayback(mockSpeech, mockStudio);
      const playAudioSpy = vi
        .spyOn(
          secondInstance as unknown as {
            playAudio: (
              op: unknown,
              source: Blob,
              tl: unknown,
              off: number,
              onStart: (d: number) => void,
            ) => Promise<number>;
          },
          "playAudio",
        )
        .mockImplementation(async (_op, _src, _tl, _off, onStart) => {
          onStart(0.2);
          return 0.2;
        });

      const stepIndices: number[] = [];
      const onPlay = vi.fn();
      const onEnded = vi.fn();
      await secondInstance.playPhonicsLesson(lesson, {
        onStepChange: (idx) => stepIndices.push(idx),
        onPlay,
        onEnded,
      });

      const missing = prefix !== null && prefix < lesson.steps.length;
      expect(synthesizePhonicsStreamMock).toHaveBeenCalledTimes(
        missing ? 2 : 1,
      );
      if (missing) {
        expect(synthesizePhonicsStreamMock.mock.calls[1][1].priority).toBe(
          "high",
        );
        expect(
          synthesizePhonicsStreamMock.mock.calls[1][0].map((s) => s.index),
        ).toEqual(lesson.steps.slice(prefix).map((s) => s.index));
      }
      expect(playAudioSpy).toHaveBeenCalledTimes(lesson.steps.length);
      expect(stepIndices).toEqual(lesson.steps.map((s) => s.index));
      expect(onPlay).toHaveBeenCalledTimes(1);
      expect(onEnded).toHaveBeenCalledTimes(1);
      secondInstance.dispose();
    },
  );

  it("bypasses shared WASM and backend phonics caches when ephemeral: true", async () => {
    const lesson = buildPhonicsLesson("mèo");
    expect(lesson.supported).toBe(true);
    if (!lesson.supported) return;

    // 1. Backend ephemeral isolation across mounts
    const synthesizePhonicsMock = vi.fn<
      NonNullable<SpeechService["synthesizePhonics"]>
    >(async (steps) => ({
      audio: new Blob([makeWavBuffer(30)], { type: "audio/wav" }),
      durationSeconds: 0.4,
      stepTimings: steps.map((s, idx) => ({
        id: s.id,
        index: idx,
        start: idx * 0.1,
        end: (idx + 1) * 0.1,
      })),
      provider: "local",
      resolvedVoiceId: "local_north_truc_ly",
      region: "north",
      modelVersion: "v1",
    }));
    const mockSpeech: SpeechService = {
      synthesize: vi.fn(),
      synthesizePhonics: synthesizePhonicsMock,
      transcribe: vi.fn(),
    };
    const mockStudio: VoiceStudioService = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn(),
    };

    // Populate shared backend cache with a normal non-ephemeral play first
    const p1 = new TtsPlayback(mockSpeech, mockStudio);
    vi.spyOn(
      p1 as unknown as { playAudio: () => Promise<number> },
      "playAudio",
    ).mockResolvedValue(0.2);
    await p1.playPhonicsLesson(lesson);
    expect(synthesizePhonicsMock).toHaveBeenCalledTimes(1);
    p1.dispose();

    // Ephemeral prefetch is a strict no-op, and ephemeral play on a new instance MUST bypass shared backend cache!
    const p2 = new TtsPlayback(mockSpeech, mockStudio);
    vi.spyOn(
      p2 as unknown as { playAudio: () => Promise<number> },
      "playAudio",
    ).mockResolvedValue(0.2);
    await p2.prefetchPhonics(lesson, { ephemeral: true });
    expect(synthesizePhonicsMock).toHaveBeenCalledTimes(1);

    await p2.playPhonicsLesson(lesson, { ephemeral: true });
    expect(synthesizePhonicsMock).toHaveBeenCalledTimes(2);
    p2.dispose();

    // 2. WASM ephemeral isolation: ephemeral prefetch is a no-op and ephemeral play skips SHARED_WASM_PHONICS_STEPS_CACHE
    resetSharedPhonicsCachesForTests();
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleTtsFallback: false,
    });
    setCachedVoiceEngineHealth(makeHostedNoLiveHealth());
    markHostedLocalUnconfigured();

    vi.spyOn(browserWasmTts, "detectBrowserWasmTtsSupport").mockReturnValue({
      supported: true,
      worker: true,
      wasm: true,
      simd: true,
      indexedDb: true,
      subtleCrypto: true,
    });
    const streamMock = vi.fn(
      async (
        steps: readonly {
          readonly index: number;
          readonly pauseAfterMs: number;
        }[],
        opts: {
          readonly onStepReady: (evt: BrowserWasmPhonicsStepEvent) => void;
        },
      ) => {
        steps.forEach((s, i) => {
          opts.onStepReady({
            stepIndex: s.index,
            sequenceIndex: i,
            totalSteps: steps.length,
            wavBuffer: makeWavBuffer(40 + i),
            sampleRate: 22050,
            durationSeconds: 0.2,
            pauseAfterMs: s.pauseAfterMs,
            synthMs: 10,
            gender: "female",
          });
        });
      },
    );
    vi.spyOn(browserWasmTts, "getBrowserWasmTtsClient").mockReturnValue({
      isReady: () => true,
      synthesizePhonicsStream: streamMock,
      synthesizePhonics: vi.fn(),
      synthesize: vi.fn(),
    } as unknown as browserWasmTts.BrowserWasmTtsClient);

    const pWasm = new TtsPlayback(mockSpeech, mockStudio);
    vi.spyOn(
      pWasm as unknown as { playAudio: () => Promise<number> },
      "playAudio",
    ).mockResolvedValue(0.2);

    await pWasm.prefetchPhonics(lesson, { ephemeral: true });
    expect(streamMock).not.toHaveBeenCalled();

    await pWasm.playPhonicsLesson(lesson, { ephemeral: true });
    await pWasm.playPhonicsLesson(lesson, { ephemeral: true });
    // Ephemeral NEVER retains cached steps between calls
    expect(streamMock).toHaveBeenCalledTimes(2);
    for (const [, opts] of streamMock.mock.calls)
      expect(opts).toMatchObject({ unitCacheScope: null });
    pWasm.dispose();
  });

  it("skips backend Render HTTP waterfall for private-book phonics even before WASM finishes warming", async () => {
    const lesson = buildPhonicsLesson("trăng");
    expect(lesson.supported).toBe(true);
    if (!lesson.supported) return;

    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleTtsFallback: false,
    });
    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: {
        configured: true,
        available: false,
        stt_ready: false,
        tts_ready: false,
      },
      google: {
        stt_configured: false,
        tts_configured: false,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    } as never);

    vi.spyOn(browserWasmTts, "detectBrowserWasmTtsSupport").mockReturnValue({
      supported: true,
      worker: true,
      wasm: true,
      simd: true,
      indexedDb: true,
      subtleCrypto: true,
    });
    const streamMock = vi.fn(
      async (
        steps: readonly {
          readonly index: number;
          readonly pauseAfterMs: number;
        }[],
        opts: {
          readonly onStepReady: (evt: BrowserWasmPhonicsStepEvent) => void;
        },
      ) => {
        steps.forEach((s, i) => {
          opts.onStepReady({
            stepIndex: s.index,
            sequenceIndex: i,
            totalSteps: steps.length,
            wavBuffer: makeWavBuffer(50 + i),
            sampleRate: 22050,
            durationSeconds: 0.2,
            pauseAfterMs: s.pauseAfterMs,
            synthMs: 25,
            gender: "female",
          });
        });
      },
    );
    vi.spyOn(browserWasmTts, "getBrowserWasmTtsClient").mockReturnValue({
      isReady: () => false, // WASM NOT yet warm!
      synthesizePhonicsStream: streamMock,
      synthesizePhonics: vi.fn(),
      synthesize: vi.fn(),
    } as unknown as browserWasmTts.BrowserWasmTtsClient);

    const mockSpeech: SpeechService = {
      synthesize: vi.fn(),
      synthesizePhonics: vi.fn(),
      transcribe: vi.fn(),
    };
    const mockStudio: VoiceStudioService = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn(),
    };
    const playback = new TtsPlayback(mockSpeech, mockStudio);
    vi.spyOn(
      playback as unknown as {
        playAudio: (...args: unknown[]) => Promise<number>;
      },
      "playAudio",
    ).mockImplementation(async (...args) => {
      (args[4] as ((duration: number) => void) | undefined)?.(0.2);
      return 0.2;
    });

    await playback.playPhonicsLesson(lesson, {
      bookId: "private-book-1",
      pageId: "private-page-1",
      isPrivateBook: true,
    });

    expect(mockSpeech.synthesizePhonics).not.toHaveBeenCalled();
    expect(streamMock).toHaveBeenCalledTimes(1);
    playback.dispose();
  });

  it("forwards phonics_step: true in speechService.synthesize JSON payload when phonicsStep is true", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(Uint8Array.from([1, 2, 3, 4]), {
        status: 200,
        headers: { "Content-Type": "audio/wav" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const service = createSpeechService();
    await service.synthesize("bờ, ông, bông", {
      phonicsStep: true,
      ephemeral: true,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toMatchObject({
      text: "bờ, ông, bông",
      phonics_step: true,
    });
  });

  it("PhonicsLessonCard renders subtle preparing indicator when isPreparing is true", () => {
    const lesson = buildPhonicsLesson("bông");
    expect(lesson.supported).toBe(true);
    if (!lesson.supported) return;

    const { rerender } = render(
      <PhonicsLessonCard
        activeStepIndex={0}
        isPlayingPhonics
        isPreparing
        lesson={lesson}
      />,
    );
    expect(screen.getByTestId("phonics-preparing-indicator")).toBeVisible();
    expect(screen.getByTestId("phonics-preparing-indicator")).toHaveTextContent(
      "Đang chuẩn bị",
    );

    rerender(
      <PhonicsLessonCard
        activeStepIndex={0}
        isPlayingPhonics
        isPreparing={false}
        lesson={lesson}
      />,
    );
    expect(screen.queryByTestId("phonics-preparing-indicator")).toBeNull();
  });

  it("decouples trailing context_phrase in TtsPlayback so core steps reuse prefetched shared WASM/COACHING cache while context_phrase plays afterward", async () => {
    const fullLesson = buildPhonicsLesson("con bướm vàng", {
      focusSyllableIndex: 1,
    });
    expect(fullLesson.supported).toBe(true);
    if (!fullLesson.supported) return;
    const coreSteps = fullLesson.steps.filter(
      (s) => s.kind !== "context_phrase",
    );
    const contextSteps = fullLesson.steps.filter(
      (s) => s.kind === "context_phrase",
    );
    expect(coreSteps.length).toBeGreaterThanOrEqual(2);
    expect(contextSteps.length).toBe(1);
    const coreLesson: SupportedPhonicsLessonPlan = {
      ...fullLesson,
      steps: coreSteps,
    };

    // 1. WASM streaming: prefetch coreLesson, then play fullLesson -> ONLY the 1 trailing context_phrase is streamed!
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleTtsFallback: false,
    });
    setCachedVoiceEngineHealth(makeHostedNoLiveHealth());
    markHostedLocalUnconfigured();

    vi.spyOn(browserWasmTts, "detectBrowserWasmTtsSupport").mockReturnValue({
      supported: true,
      worker: true,
      wasm: true,
      simd: true,
      indexedDb: true,
      subtleCrypto: true,
    });

    const streamedBatches: string[][] = [];
    const streamMock = vi.fn(
      async (
        steps: readonly {
          readonly index: number;
          readonly spokenText: string;
          readonly pauseAfterMs: number;
        }[],
        opts: {
          readonly onStepReady: (evt: BrowserWasmPhonicsStepEvent) => void;
        },
      ) => {
        streamedBatches.push(steps.map((s) => s.spokenText));
        steps.forEach((s, i) => {
          opts.onStepReady({
            stepIndex: s.index,
            sequenceIndex: i,
            totalSteps: steps.length,
            wavBuffer: makeWavBuffer(70 + i),
            sampleRate: 22050,
            durationSeconds: 0.2,
            pauseAfterMs: s.pauseAfterMs,
            synthMs: 12,
            gender: "female",
          });
        });
      },
    );
    vi.spyOn(browserWasmTts, "getBrowserWasmTtsClient").mockReturnValue({
      isReady: () => true,
      synthesizePhonicsStream: streamMock,
      synthesizePhonics: vi.fn(),
      synthesize: vi.fn(),
    } as unknown as browserWasmTts.BrowserWasmTtsClient);

    const playback = new TtsPlayback(
      {
        synthesize: vi.fn(),
        synthesizePhonics: vi.fn(),
        transcribe: vi.fn(),
      },
      { listVoices: vi.fn(), synthesizeTimed: vi.fn() },
    );
    vi.spyOn(
      playback as unknown as {
        playAudio: (...args: unknown[]) => Promise<number>;
      },
      "playAudio",
    ).mockImplementation(async (...args) => {
      (args[4] as ((duration: number) => void) | undefined)?.(0.2);
      return 0.2;
    });

    await playback.prefetchPhonics(coreLesson);
    const stepHighlights: number[] = [];
    await playback.playPhonicsLesson(fullLesson, {
      onStepChange: (idx) => stepHighlights.push(idx),
    });

    // First batch prefetched core steps; second batch streamed ONLY the trailing context_phrase step!
    expect(streamedBatches).toHaveLength(2);
    const scope = expect.any(String);
    expect(streamMock.mock.calls[0]?.[1]).toMatchObject({
      unitCacheScope: scope,
    });
    expect(streamMock.mock.calls[1]?.[1]).toMatchObject({
      unitCacheScope: scope,
    });
    expect(streamedBatches[0]).toEqual(coreSteps.map((s) => s.spokenText));
    expect(streamedBatches[1]).toEqual(contextSteps.map((s) => s.spokenText));
    expect(stepHighlights).toEqual(fullLesson.steps.map((s) => s.index));
    playback.dispose();
  });

  it("DifficultWordPracticePanel prefetches core phonics without context_phrase and does NOT abort playback after 16s once onPlay fires", async () => {
    const wordWithContext: DifficultWordDTO = {
      normalized_word: "bướm",
      display_text: "bướm",
      difficulty_score: 4,
      omission_count: 0,
      repetition_count: 0,
      long_pause_count: 0,
      read_example_count: 0,
      session_count: 1,
      mispronunciation_count: 2,
      last_seen_at: "2026-11-28T00:00:00Z",
      practice_status: "NOT_PRACTICED",
      evidence_word_ids: ["33333333-3333-4333-8333-333333333333"],
      sources: [
        {
          book_id: "11111111-1111-4111-8111-111111111111",
          visibility_scope: "PUBLIC_CATALOG",
          is_private_book: false,
          page_id: "22222222-2222-4222-8222-222222222222",
          page_revision_id: "33333333-3333-4333-8333-333333333333",
          context_phrase: "con bướm vàng",
          last_seen_at: "2026-11-28T00:00:00Z",
        },
      ],
    };

    let finishPhonics!: () => void;
    speechPlayerMock.playPhonicsLesson.mockImplementation(
      async (lesson, opts) => {
        // First audio starts immediately (within 100ms), then audio continues for >16s!
        opts?.onPlay?.(20);
        opts?.onStepChange?.(0, lesson.steps[0]!);
        await new Promise<void>((resolve) => {
          finishPhonics = resolve;
        });
      },
    );

    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn()}
        onSelectWord={vi.fn()}
        word={wordWithContext}
        words={[wordWithContext]}
      />,
    );

    // 1. Mount proactively prefetches core phonics steps WITHOUT context_phrase
    await waitFor(() => {
      expect(speechPlayerMock.prefetchPhonics).toHaveBeenCalledTimes(1);
    });
    const prefetchedLesson = speechPlayerMock.prefetchPhonics.mock.calls[0]![0];
    expect(
      prefetchedLesson.steps.some((s) => s.kind === "context_phrase"),
    ).toBe(false);

    // 2. Click "Nghe đánh vần" and advance fake timers past 16s after onPlay fired!
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: /Nghe đánh vần/i }));

    await act(async () => {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(20_000);
    });

    // Playback MUST NOT have been aborted by the old 16s total deadline!
    expect(speechPlayerMock.stop).not.toHaveBeenCalled();
    expect(speechPlayerMock.playPhonicsLesson).toHaveBeenCalledTimes(1);

    // Both paths must refer to the same reviewed public revision. Otherwise
    // tapping the button loses the prepared steps or starts a second request.
    expect(
      speechPlayerMock.playPhonicsLesson.mock.calls[0]?.[1]?.manualRequestAt,
    ).toEqual(expect.any(Number));
    const source = wordWithContext.sources![0];
    const context = {
      bookId: source.book_id,
      pageId: source.page_id,
      pageRevisionId: source.page_revision_id,
      cacheScope: "CATALOG",
      isPrivateBook: false,
    };
    expect(speechPlayerMock.prefetchPhonics.mock.calls[0]?.[1]).toMatchObject(
      context,
    );
    expect(speechPlayerMock.playPhonicsLesson.mock.calls[0]?.[1]).toMatchObject(
      context,
    );

    await act(async () => {
      finishPhonics();
      await Promise.resolve();
    });
  });

  it.each([
    { scope: undefined, isPrivateBook: true },
    { scope: "PARENT_PRIVATE" as const, isPrivateBook: true },
    { scope: "CATALOG" as const, isPrivateBook: false },
  ])(
    "scopes spelling warmups with a $scope book before exposing the first word",
    async ({ scope, isPrivateBook }) => {
      const activePage = makePage(["Giấy", "trắng"], 1);
      const services = createReadingServices(activePage);
      vi.mocked(services.bookService.get).mockResolvedValue({
        ...bookFixture,
        visibility_scope: scope,
      });
      servicesHook.mockReturnValue(services);
      const scopeWhenVisible: unknown[] = [];
      const { unmount } = render(
        <Profiler
          id="first-visible-spell-control"
          onRender={() => {
            // Inspect the first committed control, before passive effects.
            // Waiting for cache context here would hide a stale book scope.
            if (
              !scopeWhenVisible.length &&
              document.querySelector('button[aria-label="Nghe đánh vần"]')
            ) {
              scopeWhenVisible.push(
                speechPlayerMock.setCacheContext.mock.calls.at(-1)?.[0],
              );
            }
          }}
        >
          <ReadingScreen
            initialUiState="reading"
            reconnectMode="recover"
            sessionId={TEST_SESSION_ID}
          />
        </Profiler>,
      );
      const spell = await screen.findByRole("button", {
        name: "Nghe đánh vần",
      });
      expect(scopeWhenVisible).toEqual([
        expect.objectContaining({
          bookId: bookFixture.id,
          pageId: activePage.page_id,
          pageRevisionId: activePage.page_revision_id,
          isPrivateBook,
        }),
      ]);
      expect(speechPlayerMock.setCacheContext).toHaveBeenCalledWith(
        expect.objectContaining({
          pageId: activePage.page_id,
          isPrivateBook,
        }),
      );
      speechPlayerMock.prefetchPhonics.mockClear();
      fireEvent.focus(spell);
      const options = speechPlayerMock.prefetchPhonics.mock.calls[0]?.[1];
      expect(options).toMatchObject({
        bookId: bookFixture.id,
        pageId: activePage.page_id,
        pageRevisionId: activePage.page_revision_id,
        isPrivateBook,
      });
      expect(options?.signal?.aborted).toBe(false);
      unmount();
      expect(options?.signal?.aborted).toBe(true);
    },
  );

  it("keeps the current word playing on a double tap, but switches immediately to another word", async () => {
    const activePage = makePage(["Giấy", "trắng"], 1);
    servicesHook.mockReturnValue(createReadingServices(activePage));
    let finishFirst!: () => void;
    speechPlayerMock.play.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishFirst = resolve;
        }),
    );
    render(
      <ReadingScreen
        initialUiState="reading"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );
    const first = await screen.findByRole("button", { name: "Giấy" });
    await act(async () => fireEvent.click(first));
    await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalledOnce());
    await act(async () => fireEvent.click(first));
    expect(speechPlayerMock.play).toHaveBeenCalledOnce();
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "trắng" })),
    );
    expect(speechPlayerMock.play).toHaveBeenCalledTimes(2);
    expect(speechPlayerMock.play.mock.calls[1][0]).toBe("trắng");
    await act(async () => finishFirst());
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(first));
    expect(speechPlayerMock.play).toHaveBeenCalledTimes(3);
  });

  it("lets a pending spelling request finish when its launch button is tapped twice", async () => {
    servicesHook.mockReturnValue(
      createReadingServices(makePage(["Giấy", "trắng"], 1)),
    );
    let finish!: () => void;
    speechPlayerMock.playPhonicsLesson.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    render(
      <ReadingScreen
        initialUiState="reading"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );
    await screen.findByLabelText("Trang sách 1");
    const spell = screen.getByRole("button", { name: "Nghe đánh vần" });
    await act(async () => fireEvent.click(spell));
    await waitFor(() =>
      expect(speechPlayerMock.playPhonicsLesson).toHaveBeenCalledOnce(),
    );
    const stops = speechPlayerMock.stop.mock.calls.length;
    expect(
      speechPlayerMock.playPhonicsLesson.mock.calls[0]?.[1]?.manualRequestAt,
    ).toEqual(expect.any(Number));
    await act(async () => fireEvent.click(spell));
    expect(speechPlayerMock.playPhonicsLesson).toHaveBeenCalledOnce();
    expect(speechPlayerMock.stop).toHaveBeenCalledTimes(stops);
    await act(async () => finish());
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
  });

  it("never arms an idle microphone when switching from spelling to word playback", async () => {
    const activePage = makePage(["Giấy", "trắng"], 1);
    servicesHook.mockReturnValue(createReadingServices(activePage));
    let finishSpelling!: () => void;
    speechPlayerMock.playPhonicsLesson.mockImplementationOnce(
      async (_lesson, opts) => {
        opts?.onPlay?.(1);
        await new Promise<void>((resolve) => {
          finishSpelling = resolve;
        });
      },
    );
    render(
      <ReadingScreen
        initialUiState="reading"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );
    await screen.findByLabelText("Trang sách 1");
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "Nghe đánh vần" })),
    );
    await waitFor(() =>
      expect(speechPlayerMock.playPhonicsLesson).toHaveBeenCalledOnce(),
    );
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "trắng" })),
    );
    await waitFor(() =>
      expect(speechPlayerMock.play).toHaveBeenCalledWith(
        "trắng",
        expect.objectContaining({ wordSample: true }),
      ),
    );
    await act(async () => finishSpelling());
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
    expect(speechRecorderMock.prepare).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: /Dừng nhận diện giọng nói/ }),
    ).toBeNull();
  });

  it("ReadingScreen starts explicit phonics in under a second during a stalled mic handoff", async () => {
    const activePage = makePage(["Nắng", "vàng", "chiếu", "nhẹ."], 1);
    servicesHook.mockReturnValue(createReadingServices(activePage));

    // Simulate a slow speechRecorder.stop() so listeningStopRef is in-flight when user clicks "Nghe đánh vần"
    let resolveSlowStop!: (blob: Blob) => void;
    speechRecorderMock.stop.mockImplementation(
      () =>
        new Promise<Blob>((resolve) => {
          resolveSlowStop = resolve;
        }),
    );

    const stopCalls: Array<{ nonBlockingDrain?: boolean }> = [];
    class MockRecognition {
      lang = "vi-VN";
      continuous = true;
      interimResults = true;
      onresult: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start() {}
      stop() {
        stopCalls.push({ nonBlockingDrain: true });
      }
      abort() {}
    }
    vi.stubGlobal("SpeechRecognition", MockRecognition);

    render(
      <ReadingScreen
        initialUiState="reading"
        reconnectMode="recover"
        sessionId={TEST_SESSION_ID}
      />,
    );

    await screen.findByLabelText("Trang sách 1");

    // Trigger proactive debounced prefetch (220ms) for the focused word
    await waitFor(
      () => {
        expect(speechPlayerMock.prefetchPhonics).toHaveBeenCalled();
      },
      { timeout: 1500 },
    );

    // Start listening via the mic toggle button (stays in active reading state, isBusy === false)
    const startMicBtn = screen.getByRole("button", {
      name: /Bé đọc với nhận diện giọng nói|Bật mic/i,
    });
    speechRecorderMock.isRecording = true;
    fireEvent.click(startMicBtn);

    // Wait for mic button to flip to "Dừng nhận diện giọng nói" (confirming listening is active)
    await screen.findByRole("button", {
      name: /Dừng nhận diện giọng nói/i,
    });

    vi.useFakeTimers();
    const onAudioStart = vi.fn();
    speechPlayerMock.playPhonicsLesson.mockImplementation(
      async (plan, opts) => {
        onAudioStart(plan.focusSyllable);
        opts?.onPlay?.(1);
      },
    );

    // The sample begins stopping the recorder, and neither recorder nor
    // recognizer acknowledges the stop before the explicit spelling request.
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "vàng" })),
    );
    expect(speechRecorderMock.stop).toHaveBeenCalled();
    expect(
      speechPlayerMock.prefetchPhonics.mock.calls.some(
        ([plan]) => plan.focusSyllable === "vàng",
      ),
    ).toBe(true);
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "Nghe đánh vần" })),
    );
    await act(async () => vi.advanceTimersByTimeAsync(800));
    expect(onAudioStart).toHaveBeenCalledExactlyOnceWith("vàng");
    expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
      retainStream: false,
    });

    await act(async () => {
      speechRecorderMock.isRecording = false;
      resolveSlowStop?.(new Blob(["wav"], { type: "audio/webm" }));
    });
    expect(onAudioStart).toHaveBeenCalledTimes(1);
  });
});
