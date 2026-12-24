"use client";

import {
  ArrowLeft,
  BookHeart,
  SlidersHorizontal,
  CheckCircle2,
  Clock,
  Eye,
  EyeOff,
  Lightbulb,
  Mic,
  MicOff,
  RefreshCw,
  Sparkles,
  Star,
  Volume2,
  VolumeX,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import playStyles from "@/components/entertainment/play-learn.module.css";
import { AiProgressBar } from "@/components/common/ai-progress-bar";
import { Button, ButtonLink } from "@/components/common/button";
import { EmptyState } from "@/components/common/empty-state";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import {
  MemorySceneCanvas,
  MemoryWordIllustration,
} from "@/components/entertainment/memory-game/memory-scene-canvas";
import {
  PictureWordGame,
  StoryStarters,
} from "@/components/entertainment/picture-word-game";
import {
  endsInStoryStarter,
  storyWordMatcher,
  uniqueStoryWords,
} from "@/lib/entertainment/story-words";
import { ReadingVoiceSettings } from "@/components/reading/reading-voice-settings";
import { VoiceEngineBadge } from "@/components/reading/voice-engine-badge";
import { VocabularyNotebookDrawer } from "@/components/reading/vocabulary-notebook-drawer";
import { useAiProgress } from "@/hooks/use-ai-progress";
import {
  getEntertainmentPreferences,
  subscribeEntertainmentPreferences,
  useEntertainmentPreferences,
} from "@/hooks/use-entertainment-preferences";
import { useTranslations } from "@/hooks/use-i18n";
import { useSpeechPlayer } from "@/hooks/use-speech-player";
import {
  ActivityMicMeter,
  useMagicStageVisibility,
} from "@/components/entertainment/magic-voice-feedback";
import { useSpeechRecorder } from "@/hooks/use-speech-recorder";
import { useTeacherPersona } from "@/hooks/use-teacher-persona";
import { useValidatedSelectedChild } from "@/hooks/use-validated-selected-child";
import {
  createMemoryGameService,
  type MemoryGameService,
} from "@/lib/api/memory-game-service";
import { createAdaptiveLearningService } from "@/lib/api/adaptive-learning-service";
import { isServiceError } from "@/lib/api/service-error";
import {
  TTS_MIC_COOLDOWN_MS,
  countMeaningfulWords,
  formatCountdownSeconds,
  resolveAllowedQueryParam,
  resolveAutoPlayFlag,
} from "@/lib/entertainment/autopilot";
import {
  createSpeechService,
  type SpeechService,
} from "@/lib/api/speech-service";
import {
  createVocabularyNotebookService,
  type VocabularyNotebookListDTO,
  type VocabularyNotebookService,
} from "@/lib/api/vocabulary-notebook-service";
import { useWordGlossaryTranslations } from "@/messages/features/word_glossary";
import {
  collectActivitySpeech,
  finishActivityRecognition,
  transcribeActivitySpeech,
} from "@/lib/reading/activity-dictation";
import {
  detectBrowserWasmSttSupport,
  getBrowserWasmSttClient,
} from "@/lib/reading/browser-wasm-stt";
import { isConfirmedSilentVoiceCapture } from "@/lib/reading/voice-capture-guard";
import {
  BrowserTranscriptCollector,
  type BrowserRecognitionEventLike,
} from "@/lib/reading/browser-transcript-collector";
import { EchoGuard } from "@/lib/reading/echo-guard";
import {
  isInjectedTestSpeechRecognition,
  resolveLocalFirstSpeechRecognitionConstructor,
  shouldPreferAndroidNativeStt,
} from "@/lib/reading/local-segment-speech-recognition";
import {
  lockSessionVoice,
  releaseSessionVoiceLock,
} from "@/lib/reading/session-voice-lock";
import {
  fetchVoiceEngineHealth,
  getFreshVoiceEngineHealth,
  getVoiceEngineHealthForRouting,
} from "@/lib/reading/voice-engine-status";
import { adaptTextToTeacherPersona } from "@/lib/reading/voice-persona";
import {
  awaitSttReadyBeforeListening,
  preloadReadingVoiceEngines,
} from "@/lib/reading/voice-preloader";
import { cn } from "@/lib/utils/cn";
import type {
  MatchedFactDTO,
  MemoryEvaluationDTO,
  MemoryHintDTO,
  MemoryInputMode,
  MemoryRecallMode,
  MemorySessionDTO,
  MemorySessionSummaryDTO,
  MemoryThemeSelection,
  MemoryThemesCatalogDTO,
  MemoryTimerMode,
  MissedFactDTO,
} from "@/types/memory-game";

type GameStage =
  "SETUP" | "OBSERVE" | "RECALL" | "REVEAL" | "CREATIVE" | "SUMMARY";

interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: BrowserRecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognition;

const RECALL_SILENCE_AUTO_SUBMIT_MS = 2500;
const RECALL_SILENCE_TICK_MS = 100;
const MEMORY_THEMES_PAGE_SIZE = 6;
const MEMORY_HISTORY_PAGE_SIZE = 6;

const FALLBACK_TIMER_OPTIONS: ReadonlyArray<{
  mode: MemoryTimerMode;
  seconds: number | null;
  labelKey: string;
  recommendedForKey: string;
}> = [
  {
    mode: "10S",
    seconds: 10,
    labelKey: "memoryGame.timers.10S.label",
    recommendedForKey: "memoryGame.timers.10S.recommended",
  },
  {
    mode: "20S",
    seconds: 20,
    labelKey: "memoryGame.timers.20S.label",
    recommendedForKey: "memoryGame.timers.20S.recommended",
  },
  {
    mode: "30S",
    seconds: 30,
    labelKey: "memoryGame.timers.30S.label",
    recommendedForKey: "memoryGame.timers.30S.recommended",
  },
  {
    mode: "60S",
    seconds: 60,
    labelKey: "memoryGame.timers.60S.label",
    recommendedForKey: "memoryGame.timers.60S.recommended",
  },
  {
    mode: "90S",
    seconds: 90,
    labelKey: "memoryGame.timers.90S.label",
    recommendedForKey: "memoryGame.timers.90S.recommended",
  },
  {
    mode: "120S",
    seconds: 120,
    labelKey: "memoryGame.timers.120S.label",
    recommendedForKey: "memoryGame.timers.120S.recommended",
  },
  {
    mode: "UNLIMITED",
    seconds: null,
    labelKey: "memoryGame.timers.UNLIMITED.label",
    recommendedForKey: "memoryGame.timers.UNLIMITED.recommended",
  },
];

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

function renderStars(count: number, ariaLabel: string) {
  return (
    <span aria-label={ariaLabel} className="inline-flex items-center gap-1">
      {[1, 2, 3].map((idx) => (
        <Star
          key={idx}
          aria-hidden="true"
          className={`size-5 ${
            idx <= count
              ? "fill-amber-400 text-amber-500"
              : "fill-transparent text-border"
          }`}
        />
      ))}
    </span>
  );
}

const VALID_RECALL_MODES: readonly MemoryRecallMode[] = [
  "FREE_RECALL",
  "GUIDED_RECALL",
];

export interface MemoryGameScreenProps {
  readonly service?: MemoryGameService;
  readonly autoPlay?: boolean;
  readonly initialRecallMode?: MemoryRecallMode;
  readonly vocabularyService?: VocabularyNotebookService;
}

export function MemoryGameScreen(props: MemoryGameScreenProps = {}) {
  const profile = useValidatedSelectedChild();
  const childId = profile.state.childId;
  const [entryChild, setEntryChild] = useState(childId);
  // A profile change unmounts active audio, drafts, timers and async updates
  // together. A legacy link is scoped to the reader who opened it.
  if (!entryChild && childId) setEntryChild(childId);
  return (
    <MemoryRound
      key={childId}
      {...props}
      profile={profile}
      useLinkWords={entryChild === childId}
    />
  );
}

function MemoryRound({
  profile,
  useLinkWords,
  service,
  autoPlay,
  initialRecallMode,
  vocabularyService,
}: MemoryGameScreenProps & {
  profile: ReturnType<typeof useValidatedSelectedChild>;
  useLinkWords: boolean;
}) {
  const isMobile = useIsMobileViewport();
  const tRaw = useTranslations("games");
  const tCommon = useTranslations("common");
  const tEntertainment = useTranslations("entertainment");
  const tGlossary = useWordGlossaryTranslations();
  const teacherPersona = useTeacherPersona();
  const t = useCallback(
    (key: string, params?: Parameters<typeof tRaw>[1], defaultValue?: string) =>
      adaptTextToTeacherPersona(
        tRaw(key, params, defaultValue),
        teacherPersona.gender,
      ),
    [tRaw, teacherPersona.gender],
  );
  const resolvedVocabService = useMemo(
    () => vocabularyService ?? createVocabularyNotebookService(),
    [vocabularyService],
  );
  const defaultErrorMessage = t("memoryGame.defaultError");
  const autoPlayRequested = resolveAutoPlayFlag(autoPlay);
  const resolvedInitialRecallMode = useMemo(
    () =>
      resolveAllowedQueryParam(
        initialRecallMode,
        "recall_mode",
        VALID_RECALL_MODES,
      ),
    [initialRecallMode],
  );
  const memoryService = useMemo(
    () => service ?? createMemoryGameService(),
    [service],
  );
  const { state: childState, retry: retryChild } = profile;
  const child = childState.status === "ready" ? childState.child : null;
  const childId = child?.id ?? null;
  const memoryVoiceSessionId = childId
    ? `game_memory_${childId}`
    : "game_memory";
  const speechPlayer = useSpeechPlayer();
  const speechPlayerRef = useRef(speechPlayer);
  useEffect(() => {
    speechPlayerRef.current = speechPlayer;
  }, [speechPlayer]);
  const onCaptureInterrupted = useRef<() => void>(() => undefined);
  const recorder = useSpeechRecorder(() => onCaptureInterrupted.current());
  const speechService = useMemo<SpeechService>(() => createSpeechService(), []);
  const echoGuard = useMemo(() => new EchoGuard(), []);
  const {
    reducedMotion,
    calmSound,
    autoPlayFlow,
    autopilotEnabled,
    toggleCalmSound,
    toggleAutoPlayFlow,
    setAutoPlayFlow,
  } = useEntertainmentPreferences();

  const [urlFocusWords] = useState<string[]>(() => {
    if (!useLinkWords || typeof window === "undefined") return [];
    try {
      const params = new URLSearchParams(window.location.search);
      const raw = params.get("focus") ?? "";
      return raw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
        .slice(0, 6);
    } catch {
      return [];
    }
  });
  const [notebookData, setNotebookData] =
    useState<VocabularyNotebookListDTO | null>(null);
  const [notebookDrawerOpen, setNotebookDrawerOpen] = useState(false);

  useEffect(() => {
    if (!childId) return;
    const controller = new AbortController();
    void resolvedVocabService
      .listNotebook(childId, 12, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setNotebookData(data);
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [childId, resolvedVocabService]);

  const activeNotebook =
    notebookData && notebookData.child_id === childId ? notebookData : null;
  const [fetchedDueFocusWords, setFetchedDueFocusWords] = useState<string[]>(
    [],
  );
  const [ephemeralCreativeCleared, setEphemeralCreativeCleared] =
    useState(false);

  useEffect(() => {
    if (!childId || urlFocusWords.length > 0) return;
    const controller = new AbortController();
    void createAdaptiveLearningService()
      .getRecommendations(childId, teacherPersona.gender, {
        signal: controller.signal,
      })
      .then((recs) => {
        if (!controller.signal.aborted && recs.child_id === childId) {
          setFetchedDueFocusWords(
            (recs.focus_difficult_words ?? []).slice(0, 5),
          );
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [childId, teacherPersona.gender, urlFocusWords.length]);

  const effectiveDueFocusWords = useMemo(
    () =>
      (urlFocusWords.length > 0 ? urlFocusWords : fetchedDueFocusWords).slice(
        0,
        5,
      ),
    [fetchedDueFocusWords, urlFocusWords],
  );
  const notebookBonusWords = useMemo(() => {
    if (!activeNotebook) return [];
    const raw = activeNotebook.storytelling_words?.length
      ? activeNotebook.storytelling_words
      : activeNotebook.items.map((item) => item.word);
    return raw.filter(Boolean).slice(0, 3);
  }, [activeNotebook]);
  const combinedFocusWords = useMemo(
    () =>
      Array.from(
        new Set([...effectiveDueFocusWords, ...notebookBonusWords]),
      ).slice(0, 6),
    [effectiveDueFocusWords, notebookBonusWords],
  );

  // Catalog & history
  const [catalog, setCatalog] = useState<MemoryThemesCatalogDTO | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogRetry, setCatalogRetry] = useState(0);
  const [historyState, setHistory] = useState<{
    childId: string;
    items: MemorySessionSummaryDTO[];
  } | null>(null);
  const [themesPage, setThemesPage] = useState(1);
  const [historyPage, setHistoryPage] = useState(1);
  const history = historyState?.childId === childId ? historyState.items : [];
  const catalogLoading = catalog === null && catalogError === null;

  // Stage A — Setup selections
  const [selectedTheme, setSelectedTheme] =
    useState<MemoryThemeSelection>("random");
  const [timerMode, setTimerMode] = useState<MemoryTimerMode>("30S");
  const [recallMode, setRecallMode] = useState<MemoryRecallMode>(
    () => resolvedInitialRecallMode ?? "FREE_RECALL",
  );
  const [showObservationGuide, setShowObservationGuide] = useState(true);
  const [showColorCues, setShowColorCues] = useState(true);
  const [hasCustomizedGradeDefaults, setHasCustomizedGradeDefaults] =
    useState(false);

  // Active session & stage progression
  const [stage, setStage] = useState<GameStage>("SETUP");
  const [session, setSession] = useState<MemorySessionDTO | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.dispatchEvent(
      new CustomEvent("viread:immersive-mode", {
        detail: { active: isMobile && stage !== "SETUP" },
      }),
    );
    return () => {
      window.dispatchEvent(
        new CustomEvent("viread:immersive-mode", {
          detail: { active: false },
        }),
      );
    };
  }, [isMobile, stage]);
  const [isStarting, setIsStarting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [autopilotSessionActive, setAutopilotSessionActive] = useState<boolean>(
    autoPlayRequested && autoPlayFlow,
  );
  const [autoRecallPaused, setAutoRecallPaused] = useState(false);
  const [nativeRecallReady, setNativeRecallReady] = useState(false);
  const [recallSilenceCountdown, setRecallSilenceCountdown] = useState<{
    text: string;
    remainingMs: number;
  } | null>(null);

  // Stage B — Observe timer (starts STRICTLY AFTER sceneReady === true)
  const [sceneReady, setSceneReady] = useState(false);
  const [remainingSeconds, setRemainingSeconds] = useState<number | null>(null);

  // Stage C — Recall, Progressive Hints & Supported Peek
  const [recallText, setRecallText] = useState("");
  const [recallInputMode, setRecallInputMode] =
    useState<MemoryInputMode>("TEXT");
  const [activeHint, setActiveHint] = useState<MemoryHintDTO | null>(null);
  const [isLoadingHint, setIsLoadingHint] = useState(false);
  const [isPeeking, setIsPeeking] = useState(false);
  const [peekRemaining, setPeekRemaining] = useState(0);
  const [peekNotice, setPeekNotice] = useState<string | null>(null);

  // Stage D — Creative Story Extension
  const [creativeText, setCreativeText] = useState("");
  const creativeInputRef = useRef<HTMLTextAreaElement>(null);
  const [creativeInputMode, setCreativeInputMode] =
    useState<MemoryInputMode>("TEXT");

  // Stage E & F — Evaluations & Interactive Spotlight
  const [recallEvaluation, setRecallEvaluation] =
    useState<MemoryEvaluationDTO | null>(null);
  const [creativeEvaluation, setCreativeEvaluation] =
    useState<MemoryEvaluationDTO | null>(null);
  const [focusedObjectId, setFocusedObjectId] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);
  const startProgress = useAiProgress({
    active: isStarting,
    stages: [
      { atPct: 0, label: tCommon("aiProgress.preparing") },
      { atPct: 48, label: tCommon("aiProgress.analyzing") },
      { atPct: 84, label: tCommon("aiProgress.finalizing") },
    ],
    expectedDurationMs: 6_000,
  });
  const hintProgress = useAiProgress({
    active: isLoadingHint,
    stages: [
      { atPct: 0, label: tCommon("aiProgress.generatingHint") },
      { atPct: 74, label: tCommon("aiProgress.finalizing") },
    ],
    expectedDurationMs: 4_000,
  });
  const submitProgress = useAiProgress({
    active: isSubmitting,
    stages: [
      { atPct: 0, label: tCommon("aiProgress.evaluatingAnswer") },
      { atPct: 55, label: tCommon("aiProgress.analyzing") },
      { atPct: 85, label: tCommon("aiProgress.finalizing") },
    ],
    expectedDurationMs: 8_000,
  });

  // Anti-TTS-Self-Capture Voice Lifecycle (matching G10) + Hands-Free Autopilot
  const [isListeningVoice, setIsListeningVoice] = useState(false);
  const [isTranscribingVoice, setIsTranscribingVoice] = useState(false);
  const [voiceTarget, setVoiceTarget] = useState<"RECALL" | "CREATIVE" | null>(
    null,
  );
  const recordingControlsRef = useMagicStageVisibility(
    isListeningVoice ? voiceTarget : null,
  );
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const [isSpeakingPrompt, setIsSpeakingPrompt] = useState(false);
  const [autoSubmitStage, setAutoSubmitStage] = useState<
    "RECALL" | "CREATIVE" | null
  >(null);
  const [revealAutopilotCountdown, setRevealAutopilotCountdown] = useState<
    number | null
  >(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const parallelRecognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const browserCollectorRef = useRef(new BrowserTranscriptCollector());
  const voiceTurnBaseDraftRef = useRef("");
  const liveTurnRef = useRef("");
  const openingRecorderRef = useRef(false);
  const recallInputRef = useRef<HTMLTextAreaElement | null>(null);
  const recorderActiveRef = useRef(false);
  const recorderTargetRef = useRef<"RECALL" | "CREATIVE" | null>(null);
  const hadRecorderSpeechRef = useRef(false);
  const sttAbortRef = useRef<AbortController | null>(null);
  const recorderCancelRef = useRef(recorder.cancel);
  const isSpeakingPromptRef = useRef(false);
  const ttsGenerationRef = useRef(0);
  const micGenerationRef = useRef(0);
  const mountedRef = useRef(true);
  const ttsCooldownUntilRef = useRef<number>(0);
  const ttsRunTokenRef = useRef(0);
  const micArmTimeoutRef = useRef<number | null>(null);
  const recallSilenceTimerRef = useRef<number | null>(null);
  const autopilotPhaseTimerRef = useRef<number | null>(null);
  const peekIntervalRef = useRef<number | null>(null);
  const autopilotPhaseRef = useRef(0);
  const autoStartedFromQueryRef = useRef(false);
  const observeCueSessionRef = useRef<string | null>(null);
  const recallAutopilotKeyRef = useRef<string | null>(null);
  const revealAutopilotSessionRef = useRef<string | null>(null);
  const recallTextRef = useRef(recallText);
  const recallInputModeRef = useRef(recallInputMode);
  const calmSoundRef = useRef(calmSound);
  const autoPlayFlowRef = useRef(autoPlayFlow);
  const autopilotSessionActiveRef = useRef(autopilotSessionActive);
  const stageRef = useRef<GameStage>(stage);
  const isListeningVoiceRef = useRef(isListeningVoice);
  const silenceStopTimerRef = useRef<number | null>(null);
  const autoSubmitTimerRef = useRef<number | null>(null);
  const revealAutopilotTimerRef = useRef<number | null>(null);
  const creativeTextRef = useRef(creativeText);
  const startVoiceCaptureRef = useRef<
    (
      target: "RECALL" | "CREATIVE",
      options?: { fromAutopilot?: boolean },
    ) => void
  >(() => undefined);
  const handleSubmitRecallRef = useRef<
    (overrideText?: string, overrideMode?: MemoryInputMode) => Promise<void>
  >(async () => undefined);
  const handleSubmitCreativeRef = useRef<
    (overrideText?: string, overrideMode?: MemoryInputMode) => Promise<void>
  >(async () => undefined);

  useEffect(() => {
    recallTextRef.current = recallText;
  }, [recallText]);

  useEffect(() => {
    recallInputModeRef.current = recallInputMode;
  }, [recallInputMode]);

  useEffect(() => {
    calmSoundRef.current = calmSound;
  }, [calmSound]);

  useEffect(() => {
    autoPlayFlowRef.current = autoPlayFlow;
  }, [autoPlayFlow]);

  useEffect(() => {
    autopilotSessionActiveRef.current = autopilotSessionActive;
  }, [autopilotSessionActive]);

  useEffect(() => {
    stageRef.current = stage;
  }, [stage]);

  useEffect(() => {
    isListeningVoiceRef.current = isListeningVoice;
  }, [isListeningVoice]);

  useEffect(() => {
    speechPlayerRef.current = speechPlayer;
    recorderCancelRef.current = recorder.cancel;
    recallTextRef.current = recallText;
    creativeTextRef.current = creativeText;
  }, [creativeText, recallText, recorder.cancel, speechPlayer]);

  const clearRecallSilenceTimer = useCallback(() => {
    if (recallSilenceTimerRef.current !== null) {
      window.clearInterval(recallSilenceTimerRef.current);
      recallSilenceTimerRef.current = null;
    }
  }, []);

  const clearAutopilotPhaseTimer = useCallback(() => {
    if (autopilotPhaseTimerRef.current !== null) {
      window.clearTimeout(autopilotPhaseTimerRef.current);
      autopilotPhaseTimerRef.current = null;
    }
  }, []);

  const clearSilenceStopTimer = useCallback(() => {
    if (silenceStopTimerRef.current !== null) {
      window.clearTimeout(silenceStopTimerRef.current);
      silenceStopTimerRef.current = null;
    }
  }, []);

  const cancelAutoSubmit = useCallback(() => {
    setNativeRecallReady(false);
    if (autoSubmitTimerRef.current !== null) {
      window.clearTimeout(autoSubmitTimerRef.current);
      autoSubmitTimerRef.current = null;
    }
    setAutoSubmitStage(null);
  }, []);

  const cancelRevealAutopilot = useCallback(() => {
    if (revealAutopilotTimerRef.current !== null) {
      window.clearTimeout(revealAutopilotTimerRef.current);
      revealAutopilotTimerRef.current = null;
    }
    setRevealAutopilotCountdown(null);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    lockSessionVoice(memoryVoiceSessionId);
    void preloadReadingVoiceEngines();
    return () => {
      mountedRef.current = false;
      releaseSessionVoiceLock(memoryVoiceSessionId);
    };
  }, [memoryVoiceSessionId]);

  const stopMicCapture = useCallback(() => {
    micGenerationRef.current += 1;
    clearSilenceStopTimer();
    hadRecorderSpeechRef.current = false;
    sttAbortRef.current?.abort();
    sttAbortRef.current = null;
    setIsTranscribingVoice(false);
    setVoiceNotice(null);
    if (recorderActiveRef.current || openingRecorderRef.current) {
      openingRecorderRef.current = false;
      recorderActiveRef.current = false;
      recorderTargetRef.current = null;
      recorderCancelRef.current();
    }
    if (micArmTimeoutRef.current !== null) {
      window.clearTimeout(micArmTimeoutRef.current);
      micArmTimeoutRef.current = null;
    }
    clearRecallSilenceTimer();
    setNativeRecallReady(false);
    const stopRec = (rec: BrowserSpeechRecognition | null) => {
      if (!rec) return;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort();
      } catch {
        try {
          rec.stop();
        } catch {
          // Ignore browser speech stop errors.
        }
      }
    };
    const active = recognitionRef.current;
    recognitionRef.current = null;
    stopRec(active);
    const parallelActive = parallelRecognitionRef.current;
    parallelRecognitionRef.current = null;
    stopRec(parallelActive);
    browserCollectorRef.current.reset();
    liveTurnRef.current = "";
    isListeningVoiceRef.current = false;
    setIsListeningVoice(false);
    setVoiceTarget(null);
  }, [clearRecallSilenceTimer, clearSilenceStopTimer]);

  useEffect(() => {
    onCaptureInterrupted.current = () => {
      if (!mountedRef.current) return;
      cancelAutoSubmit();
      stopMicCapture();
      setRecallSilenceCountdown(null);
      setVoiceNotice(t("memoryGame.voiceDisconnected"));
    };
  }, [cancelAutoSubmit, stopMicCapture, t]);

  const stopAllTts = useCallback(() => {
    ttsRunTokenRef.current += 1;
    ttsGenerationRef.current += 1;
    const currentPlayer = speechPlayerRef.current;
    const wasSpeaking = isSpeakingPromptRef.current || currentPlayer.isPlaying;
    currentPlayer.stop();
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore unavailable synthesis cancel.
      }
    }
    isSpeakingPromptRef.current = false;
    setIsSpeakingPrompt(false);
    if (wasSpeaking) {
      ttsCooldownUntilRef.current = Date.now() + TTS_MIC_COOLDOWN_MS;
    }
  }, []);

  useEffect(() => {
    return subscribeEntertainmentPreferences(() => {
      if (!getEntertainmentPreferences().calmSound) {
        stopAllTts();
      }
    });
  }, [stopAllTts]);

  function cancelVoiceForTextEntry() {
    // A prompt's completion callback must not re-arm the mic over typed text.
    autopilotPhaseRef.current += 1;
    clearAutopilotPhaseTimer();
    cancelAutoSubmit();
    stopMicCapture();
    if (isSpeakingPromptRef.current) stopAllTts();
  }

  const speakVietnamesePrompt = useCallback(
    (
      text: string,
      options?: {
        wordSample?: boolean;
        ephemeral?: boolean;
        onFinished?: () => void;
      },
    ) => {
      if (!calmSoundRef.current) return false;
      const adapted = options?.wordSample
        ? text.trim()
        : adaptTextToTeacherPersona(text, teacherPersona.gender);
      if (!adapted.trim()) return false;
      // Anti-self-capture invariant: ALWAYS abort active mic BEFORE speaking TTS!
      cancelAutoSubmit();
      stopMicCapture();
      setVoiceNotice(null);
      stopAllTts();
      const runToken = ttsRunTokenRef.current;
      const generation = ++ttsGenerationRef.current;
      const playbackId = `memory-tts-${generation}`;
      isSpeakingPromptRef.current = true;
      setIsSpeakingPrompt(true);
      echoGuard.playbackStarted(playbackId, adapted, performance.now());

      let settled = false;
      const finishSpeak = () => {
        if (settled) return;
        settled = true;
        echoGuard.playbackEnded(playbackId, performance.now());
        if (ttsGenerationRef.current !== generation) return;
        isSpeakingPromptRef.current = false;
        if (mountedRef.current) {
          setIsSpeakingPrompt(false);
        }
        ttsCooldownUntilRef.current = Date.now() + TTS_MIC_COOLDOWN_MS;
        if (mountedRef.current && ttsRunTokenRef.current === runToken) {
          options?.onFinished?.();
        }
      };

      void speechPlayerRef.current
        .play(
          adapted,
          options?.wordSample
            ? {
                wordSample: true,
                utteranceKind: "word_sample",
                ...(options.ephemeral
                  ? { ephemeral: true, speedScale: 0.9 }
                  : {}),
              }
            : {
                coaching: true,
                utteranceKind: "game_prompt",
              },
        )
        .then(finishSpeak)
        .catch(() => {
          if (!mountedRef.current || ttsGenerationRef.current !== generation) {
            echoGuard.playbackEnded(playbackId, performance.now());
            return;
          }
          // Strictly forbid raw genderless SpeechSynthesisUtterance fallback so a
          // male/female teacher selection never switches genders mid-session.
          finishSpeak();
        });
      return true;
    },
    [
      cancelAutoSubmit,
      echoGuard,
      stopAllTts,
      stopMicCapture,
      teacherPersona.gender,
    ],
  );

  const stopRecorderAndTranscribe = useCallback(
    async (options?: {
      fromAutopilot?: boolean;
      submitWhenReady?: boolean;
    }) => {
      const external = recognitionRef.current;
      if (!recorderActiveRef.current && !external) return;
      recognitionRef.current = null;
      clearSilenceStopTimer();
      clearRecallSilenceTimer();
      hadRecorderSpeechRef.current = false;
      const target = recorderTargetRef.current ?? "RECALL";
      recorderActiveRef.current = false;
      recorderTargetRef.current = null;
      isListeningVoiceRef.current = false;
      setIsListeningVoice(false);
      setVoiceTarget(null);

      const recognizer = external ?? parallelRecognitionRef.current;
      parallelRecognitionRef.current = null;
      const priorDraft = voiceTurnBaseDraftRef.current;
      sttAbortRef.current?.abort();
      const controller = new AbortController();
      sttAbortRef.current = controller;
      setIsTranscribingVoice(true);
      setVoiceNotice(null);

      try {
        const [audioBlob] = await Promise.all([
          external ? null : recorder.stop().catch(() => null),
          finishActivityRecognition(
            recognizer,
            controller.signal,
            external ? 2200 : 400,
          ),
        ]);
        if (controller.signal.aborted) return;
        const finalText = browserCollectorRef.current.getTranscript();
        const parallelTranscript = liveTurnRef.current || finalText;
        browserCollectorRef.current.reset();
        liveTurnRef.current = "";
        const captureQuality = external ? undefined : recorder.getQuality?.();
        if (
          isConfirmedSilentVoiceCapture(captureQuality) &&
          !parallelTranscript
        ) {
          if (!options?.fromAutopilot) {
            setVoiceNotice(
              t(
                "memoryGame.quietVoicePrompt",
                undefined,
                "Cô chưa nghe thấy tiếng bé nói. Bé hãy đưa micro gần hơn và nói to rõ hơn nhé!",
              ),
            );
          }
          return;
        }
        const keyterms = session
          ? Array.from(
              new Set([
                ...session.scene_spec.matched_focus_words,
                ...(session.scene_spec.creative_focus_words ?? []),
                ...combinedFocusWords,
                ...session.scene_spec.objects.flatMap((obj) =>
                  obj.color_vi ? [obj.name_vi, obj.color_vi] : [obj.name_vi],
                ),
              ]),
            )
              .filter(Boolean)
              .slice(0, 18)
          : combinedFocusWords;
        const { text: transcript, needsReview } =
          await transcribeActivitySpeech(
            isConfirmedSilentVoiceCapture(captureQuality) ? null : audioBlob,
            {
              service: speechService,
              signal: controller.signal,
              liveText: parallelTranscript,
              finalText,
              keyterms,
            },
          );
        if (controller.signal.aborted) return;
        if (!transcript) {
          if (!options?.fromAutopilot) {
            setVoiceNotice(
              t(
                "memoryGame.quietVoicePrompt",
                undefined,
                "Cô chưa nghe rõ tiếng bé nói. Bé hãy đưa micro gần hơn hoặc gõ chữ nhé!",
              ),
            );
          }
          return;
        }
        setVoiceNotice(null);
        const combinedText = priorDraft
          ? `${priorDraft} ${transcript}`
          : transcript;
        if (target === "RECALL") {
          recallTextRef.current = combinedText;
          recallInputModeRef.current = "VOICE";
          setRecallText(combinedText);
          setRecallInputMode("VOICE");
        } else {
          creativeTextRef.current = combinedText;
          setCreativeText(combinedText);
          setCreativeInputMode("VOICE");
        }
        if (needsReview) {
          cancelAutoSubmit();
          setVoiceNotice(tCommon("aiProgress.reviewDictation"));
          return;
        }
        if (options?.submitWhenReady) {
          sttAbortRef.current = null;
          setIsTranscribingVoice(false);
          // Chọn đúng bước nhớ tranh hoặc kể chuyện khi bản ghi âm đã chuyển thành chữ để không
          // chấm nhầm thang điểm.
          const submit =
            target === "RECALL"
              ? handleSubmitRecallRef
              : handleSubmitCreativeRef;
          void submit.current(combinedText, "VOICE");
          return;
        }
        if (
          options?.fromAutopilot &&
          getEntertainmentPreferences().autopilotEnabled
        ) {
          const words = combinedText.match(/\p{L}+/gu) ?? [];
          if (words.length >= 2) {
            cancelAutoSubmit();
            setAutoSubmitStage(target);
            autoSubmitTimerRef.current = window.setTimeout(() => {
              autoSubmitTimerRef.current = null;
              setAutoSubmitStage(null);
              if (target === "RECALL") {
                void handleSubmitRecallRef.current(
                  recallTextRef.current || transcript,
                  "VOICE",
                );
              } else {
                void handleSubmitCreativeRef.current(undefined, "VOICE");
              }
            }, 1500);
          }
        }
      } catch {
        if (!controller.signal.aborted && !options?.fromAutopilot) {
          setVoiceNotice(t("memoryGame.voiceDisconnected"));
        }
      } finally {
        if (sttAbortRef.current === controller) {
          sttAbortRef.current = null;
          setIsTranscribingVoice(false);
        }
      }
    },
    [
      cancelAutoSubmit,
      clearRecallSilenceTimer,
      clearSilenceStopTimer,
      combinedFocusWords,
      recorder,
      session,
      speechService,
      t,
      tCommon,
    ],
  );

  const startVoiceCapture = useCallback(
    (target: "RECALL" | "CREATIVE", options?: { fromAutopilot?: boolean }) => {
      cancelAutoSubmit();
      clearSilenceStopTimer();
      if (isListeningVoiceRef.current) {
        if (options?.fromAutopilot) return;
        void stopRecorderAndTranscribe({ fromAutopilot: false });
        return;
      }
      if (openingRecorderRef.current) return;
      // A new take owns its draft. Results from a prior take must never overwrite it.
      sttAbortRef.current?.abort();
      sttAbortRef.current = null;
      liveTurnRef.current = "";

      if (!options?.fromAutopilot) {
        autopilotPhaseRef.current += 1;
        clearAutopilotPhaseTimer();
        setAutoRecallPaused(false);
      }

      // Anti-self-capture invariant: ALWAYS cancel TTS BEFORE arming microphone!
      stopAllTts();

      if (
        process.env.NODE_ENV !== "test" &&
        !getVoiceEngineHealthForRouting()
      ) {
        void fetchVoiceEngineHealth().catch(() => null);
      }

      voiceTurnBaseDraftRef.current =
        target === "RECALL"
          ? recallTextRef.current.trim()
          : creativeTextRef.current.trim();
      browserCollectorRef.current.reset();

      const rawCtor = getSpeechRecognitionCtor();
      const TestSpeechRecognition = isInjectedTestSpeechRecognition(rawCtor)
        ? rawCtor
        : null;

      const armPhase = autopilotPhaseRef.current;
      const captureGen = ++micGenerationRef.current;

      const startRecognizerNow = () => {
        if (!mountedRef.current || micGenerationRef.current !== captureGen) {
          return;
        }
        micArmTimeoutRef.current = null;
        if (
          !mountedRef.current ||
          (options?.fromAutopilot && autopilotPhaseRef.current !== armPhase) ||
          (typeof document !== "undefined" && document.hidden)
        ) {
          return;
        }
        setActionError(null);

        const updateLiveDraft = (event: BrowserRecognitionEventLike) => {
          if (
            !mountedRef.current ||
            micGenerationRef.current !== captureGen ||
            isSpeakingPromptRef.current ||
            (!isListeningVoiceRef.current && !sttAbortRef.current)
          )
            return;
          const spoken = collectActivitySpeech(
            browserCollectorRef.current,
            event,
            (text, onsetAt) =>
              echoGuard.evaluate({
                text,
                onsetAt,
                receivedAt: performance.now(),
              }).accept,
          );
          const replacedInterim = !!liveTurnRef.current;
          liveTurnRef.current = spoken;
          if (!spoken && !replacedInterim) return;
          if (spoken) hadRecorderSpeechRef.current = true;
          // A rejected final also retracts its interim preview.
          const combined = [voiceTurnBaseDraftRef.current, spoken]
            .filter(Boolean)
            .join(" ");
          if (target === "RECALL") {
            recallTextRef.current = combined;
            recallInputModeRef.current = "VOICE";
            setRecallText(combined);
            setRecallInputMode("VOICE");
          } else {
            creativeTextRef.current = combined;
            setCreativeText(combined);
            setCreativeInputMode("VOICE");
          }
        };

        const memoryKeyterms = session
          ? Array.from(
              new Set([
                ...session.scene_spec.matched_focus_words,
                ...(session.scene_spec.creative_focus_words ?? []),
                ...combinedFocusWords,
                ...session.scene_spec.objects.flatMap((obj) =>
                  obj.color_vi ? [obj.name_vi, obj.color_vi] : [obj.name_vi],
                ),
              ]),
            )
              .filter(Boolean)
              .slice(0, 18)
          : combinedFocusWords;

        if (TestSpeechRecognition || shouldPreferAndroidNativeStt()) {
          const NativeCtor =
            TestSpeechRecognition ??
            (typeof window !== "undefined"
              ? (resolveLocalFirstSpeechRecognitionConstructor(
                  window as unknown as Parameters<
                    typeof resolveLocalFirstSpeechRecognitionConstructor
                  >[0],
                  speechService,
                  () => ({
                    sessionId: memoryVoiceSessionId,
                    keyterms: memoryKeyterms,
                  }),
                ) as SpeechRecognitionCtor | undefined)
              : undefined);
          if (NativeCtor) {
            setVoiceNotice(t("memoryGame.voiceListening"));
            try {
              const recognition = new NativeCtor();
              recognition.lang = "vi-VN";
              recognition.continuous = true;
              recognition.interimResults = true;
              recognition.onresult = (event) => {
                updateLiveDraft(event);
                if (
                  recognitionRef.current !== recognition ||
                  !liveTurnRef.current ||
                  !getEntertainmentPreferences().autopilotEnabled ||
                  (target === "RECALL" && autopilotSessionActiveRef.current)
                )
                  return;
                clearSilenceStopTimer();
                const pause =
                  (session?.child_grade ?? child?.grade ?? 2) <= 2
                    ? 2600
                    : 2000;
                silenceStopTimerRef.current = window.setTimeout(() => {
                  if (recognitionRef.current === recognition)
                    void stopRecorderAndTranscribe({ fromAutopilot: true });
                }, pause);
              };
              recognition.onerror = () => {
                if (recognitionRef.current !== recognition) return;
                clearSilenceStopTimer();
                stopMicCapture();
                setVoiceNotice(t("memoryGame.voiceDisconnected"));
              };
              recognition.onend = () => {
                if (recognitionRef.current !== recognition) return;
                recognitionRef.current = null;
                recorderTargetRef.current = null;
                clearSilenceStopTimer();
                const preview = liveTurnRef.current;
                // Some native engines end as soon as the final phrase arrives.
                // Keep the existing countdown but never auto-send a preview.
                const keepCountdown =
                  target === "RECALL" &&
                  autopilotSessionActiveRef.current &&
                  autoPlayFlowRef.current &&
                  countMeaningfulWords(preview) >= 2 &&
                  preview === browserCollectorRef.current.getTranscript();
                if (!keepCountdown) clearRecallSilenceTimer();
                setNativeRecallReady(keepCountdown);
                isListeningVoiceRef.current = false;
                setIsListeningVoice(false);
                setVoiceTarget(null);
                setVoiceNotice(
                  !preview
                    ? t(
                        "memoryGame.quietVoicePrompt",
                        undefined,
                        "Cô chưa nghe rõ tiếng bé nói. Bé hãy đưa micro gần hơn hoặc gõ chữ nhé!",
                      )
                    : preview !== browserCollectorRef.current.getTranscript()
                      ? tCommon("aiProgress.reviewDictation")
                      : null,
                );
              };
              recognitionRef.current = recognition;
              recorderTargetRef.current = target;
              isListeningVoiceRef.current = true;
              setIsListeningVoice(true);
              setVoiceTarget(target);
              recognition.start();
              return;
            } catch {
              stopMicCapture();
              setVoiceNotice(t("memoryGame.voiceUnavailable"));
              return;
            }
          }
        }

        const hasMediaMic =
          typeof navigator !== "undefined" &&
          typeof navigator.mediaDevices?.getUserMedia === "function";
        if (!hasMediaMic && typeof MediaRecorder === "undefined") {
          setVoiceNotice(
            options?.fromAutopilot
              ? t("memoryGame.autoRecallFallbackNotice")
              : t("memoryGame.voiceUnsupported"),
          );
          return;
        }

        hadRecorderSpeechRef.current = false;
        openingRecorderRef.current = true;
        setVoiceNotice(tEntertainment("karaoke.stage.micArmingStatus"));
        void recorder
          .start({ mode: "child-passage", retainStream: false })
          .then(() => {
            if (micGenerationRef.current !== captureGen) return;
            openingRecorderRef.current = false;
            if (!mountedRef.current || isSpeakingPromptRef.current) {
              recorderCancelRef.current();
              return;
            }
            recorderActiveRef.current = true;
            recorderTargetRef.current = target;
            isListeningVoiceRef.current = true;
            setIsListeningVoice(true);
            setVoiceTarget(target);
            setVoiceNotice(t("memoryGame.voiceListening"));

            const sharedTrack = recorder.getStream?.()?.getAudioTracks()?.[0];
            const WebLocalCtor = sharedTrack
              ? (resolveLocalFirstSpeechRecognitionConstructor(
                  window as unknown as Parameters<
                    typeof resolveLocalFirstSpeechRecognitionConstructor
                  >[0],
                  speechService,
                  () => ({
                    sessionId: memoryVoiceSessionId,
                    keyterms: memoryKeyterms,
                  }),
                  () => recorder.getStream?.()?.getAudioTracks()?.[0],
                ) as SpeechRecognitionCtor | undefined)
              : undefined;
            if (WebLocalCtor) {
              try {
                const localRec = new WebLocalCtor();
                localRec.lang = "vi-VN";
                localRec.continuous = true;
                localRec.interimResults = true;
                localRec.onresult = updateLiveDraft;
                localRec.onerror = () => undefined;
                localRec.onend = () => {
                  if (parallelRecognitionRef.current === localRec) {
                    parallelRecognitionRef.current = null;
                  }
                };
                parallelRecognitionRef.current = localRec;
                localRec.start();
              } catch {
                parallelRecognitionRef.current = null;
              }
            }
          })
          .catch(() => {
            if (!mountedRef.current || micGenerationRef.current !== captureGen)
              return;
            openingRecorderRef.current = false;
            recorderActiveRef.current = false;
            recorderTargetRef.current = null;
            isListeningVoiceRef.current = false;
            setIsListeningVoice(false);
            setVoiceTarget(null);
            setVoiceNotice(
              options?.fromAutopilot
                ? t("memoryGame.autoRecallFallbackNotice")
                : t("memoryGame.voiceUnavailable"),
            );
          });
      };

      const beginCapture = () => {
        const freshHealth =
          getVoiceEngineHealthForRouting() ?? getFreshVoiceEngineHealth();
        const localSttReady = Boolean(
          freshHealth?.local.available && freshHealth.local.stt_ready,
        );
        const needsWasmWarmup =
          !shouldPreferAndroidNativeStt() &&
          !isInjectedTestSpeechRecognition(rawCtor) &&
          !localSttReady &&
          detectBrowserWasmSttSupport().supported &&
          !getBrowserWasmSttClient().isReady();
        if (needsWasmWarmup) {
          void awaitSttReadyBeforeListening(4_000)
            .catch(() => false)
            .then(() => startRecognizerNow());
          return;
        }
        startRecognizerNow();
      };

      const remainingCooldown = ttsCooldownUntilRef.current - Date.now();
      if (remainingCooldown > 0 && remainingCooldown <= TTS_MIC_COOLDOWN_MS) {
        // Brief guard against acoustic echo right after TTS stops
        micArmTimeoutRef.current = window.setTimeout(() => {
          beginCapture();
        }, remainingCooldown);
      } else {
        beginCapture();
      }
    },
    [
      cancelAutoSubmit,
      child?.grade,
      clearAutopilotPhaseTimer,
      clearRecallSilenceTimer,
      clearSilenceStopTimer,
      combinedFocusWords,
      echoGuard,
      memoryVoiceSessionId,
      recorder,
      session,
      speechService,
      stopAllTts,
      stopMicCapture,
      stopRecorderAndTranscribe,
      t,
      tCommon,
      tEntertainment,
    ],
  );

  // Grade-adaptive silence auto-stop for local MediaRecorder voice capture
  useEffect(() => {
    if (!isListeningVoice || !recorderActiveRef.current || !autopilotEnabled) {
      clearSilenceStopTimer();
      return;
    }
    if (recorder.isSpeaking) {
      hadRecorderSpeechRef.current = true;
      clearSilenceStopTimer();
      return;
    }
    if (!hadRecorderSpeechRef.current) {
      return;
    }
    const silenceMs =
      (session?.child_grade ?? child?.grade ?? 2) <= 2 ? 1700 : 1300;
    clearSilenceStopTimer();
    silenceStopTimerRef.current = window.setTimeout(() => {
      silenceStopTimerRef.current = null;
      if (recorderActiveRef.current) {
        void stopRecorderAndTranscribe({ fromAutopilot: true });
      }
    }, silenceMs);
    return () => {
      clearSilenceStopTimer();
    };
  }, [
    autopilotEnabled,
    child?.grade,
    clearSilenceStopTimer,
    isListeningVoice,
    recorder.isSpeaking,
    session?.child_grade,
    stopRecorderAndTranscribe,
  ]);

  // Stop mic, TTS, and peek timers cleanly on backgrounding / unmount
  useEffect(() => {
    mountedRef.current = true;
    const handleBackground = () => {
      autopilotPhaseRef.current += 1;
      clearAutopilotPhaseTimer();
      cancelRevealAutopilot();
      cancelAutoSubmit();
      stopMicCapture();
      stopAllTts();
    };
    const handleVisibility = () => {
      if (document.visibilityState === "hidden") {
        handleBackground();
      }
    };
    const handleAndroidBg = () => {
      handleBackground();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    document.addEventListener("viread:android-background", handleAndroidBg);
    window.addEventListener("pagehide", handleBackground);
    return () => {
      mountedRef.current = false;
      autopilotPhaseRef.current += 1;
      clearAutopilotPhaseTimer();
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("pagehide", handleBackground);
      document.removeEventListener(
        "viread:android-background",
        handleAndroidBg,
      );
      cancelRevealAutopilot();
      cancelAutoSubmit();
      stopMicCapture();
      stopAllTts();
      if (peekIntervalRef.current) clearInterval(peekIntervalRef.current);
    };
  }, [
    cancelAutoSubmit,
    cancelRevealAutopilot,
    clearAutopilotPhaseTimer,
    stopAllTts,
    stopMicCapture,
  ]);

  // Load theme catalog & child history
  useEffect(() => {
    if (!childId) return;
    const controller = new AbortController();

    void memoryService
      .getThemes(controller.signal, childId)
      .then((themesData) => {
        if (controller.signal.aborted) return;
        setCatalog(themesData);
        setCatalogError(null);
        if (!hasCustomizedGradeDefaults && child) {
          const rec = themesData.grade_recommendations.find(
            (r) => r.grade === child.grade,
          );
          if (rec) {
            setTimerMode(rec.recommended_timer);
            if (!resolvedInitialRecallMode) {
              setRecallMode(rec.recommended_recall_mode);
            }
          }
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setCatalogError(
          isServiceError(err) ? err.message : defaultErrorMessage,
        );
      });

    return () => controller.abort();
  }, [
    child,
    childId,
    catalogRetry,
    defaultErrorMessage,
    hasCustomizedGradeDefaults,
    memoryService,
    resolvedInitialRecallMode,
  ]);

  // History is optional and must never delay loading the playable catalog.
  useEffect(() => {
    if (!childId) return;
    const controller = new AbortController();
    void memoryService
      .listSessions(childId, 6, controller.signal)
      .then((recentSessions) => {
        if (!controller.signal.aborted)
          setHistory({ childId, items: recentSessions });
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [childId, memoryService]);

  const handleSceneReady = useCallback(() => {
    setSceneReady(true);
  }, []);

  // Observation countdown — starts STRICTLY AFTER sceneReady === true and skips UNLIMITED
  useEffect(() => {
    // Chỉ đếm giờ quan sát khi cảnh đã sẵn sàng. Bé không mất thời gian quan sát trong lúc
    // trình duyệt dựng tranh.
    if (stage !== "OBSERVE" || !session || !sceneReady) return;
    if (session.timer_mode === "UNLIMITED" || session.timer_seconds === null) {
      return;
    }
    if (remainingSeconds === null || remainingSeconds <= 0) return;

    const id = window.setInterval(() => {
      setRemainingSeconds((prev) => {
        if (prev === null) return null;
        if (prev <= 1) {
          setStage("RECALL");
          if (
            !autopilotSessionActiveRef.current &&
            getEntertainmentPreferences().autopilotEnabled
          ) {
            startVoiceCaptureRef.current("RECALL", { fromAutopilot: true });
          }
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => window.clearInterval(id);
  }, [remainingSeconds, sceneReady, session, stage]);

  const startNewSession = useCallback(
    async (options?: { autoSelect?: boolean; enableAutopilot?: boolean }) => {
      if (!childId || isStarting) return;
      autopilotPhaseRef.current += 1;
      clearAutopilotPhaseTimer();
      cancelRevealAutopilot();
      cancelAutoSubmit();
      stopMicCapture();
      stopAllTts();
      observeCueSessionRef.current = null;
      recallAutopilotKeyRef.current = null;
      revealAutopilotSessionRef.current = null;
      setAutoRecallPaused(false);
      setRecallSilenceCountdown(null);
      const nextAutopilotActive = Boolean(options?.enableAutopilot);
      autopilotSessionActiveRef.current = nextAutopilotActive;
      setAutopilotSessionActive(nextAutopilotActive);
      setIsStarting(true);
      setEphemeralCreativeCleared(false);
      setActionError(null);
      setActiveHint(null);
      setPeekNotice(null);
      recallTextRef.current = "";
      recallInputModeRef.current = "TEXT";
      setRecallText("");
      setCreativeText("");
      setRecallInputMode("TEXT");
      setCreativeInputMode("TEXT");
      setRecallEvaluation(null);
      setCreativeEvaluation(null);
      setFocusedObjectId(null);
      setSceneReady(false);

      const gradeDefault = catalog?.grade_recommendations.find(
        (item) => item.grade === child?.grade,
      );
      const effectiveTimer = options?.autoSelect
        ? (gradeDefault?.recommended_timer ?? timerMode)
        : timerMode;
      const effectiveRecall = options?.autoSelect
        ? (resolvedInitialRecallMode ??
          gradeDefault?.recommended_recall_mode ??
          recallMode)
        : recallMode;

      const sessionFocusWords = options?.autoSelect
        ? urlFocusWords
        : combinedFocusWords;

      try {
        const created = await memoryService.createSession({
          child_id: childId,
          theme_key: options?.autoSelect ? undefined : selectedTheme,
          timer_mode: effectiveTimer,
          recall_mode: effectiveRecall,
          ...(sessionFocusWords.length > 0
            ? { focus_words: sessionFocusWords }
            : {}),
        });
        if (!mountedRef.current) return;
        if (created.child_id !== childId) {
          setActionError(defaultErrorMessage);
          return;
        }
        setSession(created);
        setRemainingSeconds(created.timer_seconds);
        setStage("OBSERVE");
      } catch (err: unknown) {
        setActionError(isServiceError(err) ? err.message : defaultErrorMessage);
      } finally {
        setIsStarting(false);
      }
    },
    [
      cancelAutoSubmit,
      cancelRevealAutopilot,
      catalog,
      child?.grade,
      childId,
      clearAutopilotPhaseTimer,
      combinedFocusWords,
      defaultErrorMessage,
      isStarting,
      memoryService,
      recallMode,
      resolvedInitialRecallMode,
      selectedTheme,
      stopAllTts,
      stopMicCapture,
      timerMode,
      urlFocusWords,
    ],
  );

  const finishObservingEarly = () => {
    stopAllTts();
    setStage("RECALL");
    if (
      !autopilotSessionActiveRef.current &&
      getEntertainmentPreferences().autopilotEnabled
    ) {
      startVoiceCapture("RECALL", { fromAutopilot: true });
    }
  };

  const handleRequestHint = async () => {
    if (!session || isLoadingHint) return;
    cancelAutoSubmit();
    setIsLoadingHint(true);
    setActionError(null);
    try {
      const hint = await memoryService.requestHint(session.id, {
        mentioned_text: recallText,
      });
      setActiveHint(hint);
      setSession((prev) =>
        prev ? { ...prev, hints_used: hint.hints_used } : prev,
      );
    } catch (err: unknown) {
      setActionError(isServiceError(err) ? err.message : defaultErrorMessage);
    } finally {
      setIsLoadingHint(false);
    }
  };

  const handleSupportedPeek = async () => {
    if (!session || isPeeking) return;
    cancelAutoSubmit();
    stopMicCapture();
    setActionError(null);
    try {
      // Đợi máy chủ ghi nhận lần xem lại và trả số giây cho
      // phép rồi mới mở tranh trong khoảng thời gian đó.
      const peek = await memoryService.recordPeek(session.id);
      setSession((prev) =>
        prev ? { ...prev, peek_count: peek.peek_count } : prev,
      );
      setPeekNotice(peek.message_vi);
      setIsPeeking(true);
      setPeekRemaining(peek.peek_duration_seconds);

      if (peekIntervalRef.current) clearInterval(peekIntervalRef.current);
      peekIntervalRef.current = window.setInterval(() => {
        setPeekRemaining((prev) => {
          if (prev <= 1) {
            if (peekIntervalRef.current) {
              clearInterval(peekIntervalRef.current);
              peekIntervalRef.current = null;
            }
            setIsPeeking(false);
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    } catch (err: unknown) {
      setActionError(isServiceError(err) ? err.message : defaultErrorMessage);
    }
  };

  const handleSubmitRecall = useCallback(
    async (textOverride?: string, modeOverride?: MemoryInputMode) => {
      cancelAutoSubmit();
      if (!session || isSubmittingRef.current || sttAbortRef.current) return;
      // Native recognition can finalize multiple phrases in a single take.
      // Flush the tail even if the currently visible phrase is already final.
      if (isListeningVoiceRef.current) {
        await stopRecorderAndTranscribe({ submitWhenReady: true });
        return;
      }
      const trimmed = (
        textOverride !== undefined ? textOverride : recallTextRef.current
      ).trim();
      const effectiveMode = modeOverride ?? recallInputModeRef.current;
      if (!trimmed) {
        setActionError(t("memoryGame.recallEmptyError"));
        return;
      }
      autopilotPhaseRef.current += 1;
      clearAutopilotPhaseTimer();
      stopMicCapture();
      stopAllTts();
      setRecallSilenceCountdown(null);
      isSubmittingRef.current = true;
      setIsSubmitting(true);
      setActionError(null);

      try {
        // Gửi giai đoạn nhớ tranh trên phiên hiện tại. Dùng danh sách chi tiết còn thiếu từ kết
        // quả để chỉ đúng chỗ cho bé xem lại.
        const result = await memoryService.submitAttempt(session.id, {
          stage: "RECALL",
          input_mode: effectiveMode,
          response_text: trimmed,
          teacher_gender: teacherPersona.gender,
        });
        if (!mountedRef.current) return;
        if (
          result.session.child_id !== childId ||
          result.session.id !== session.id
        ) {
          setActionError(defaultErrorMessage);
          return;
        }
        setSession(result.session);
        setRecallEvaluation(result.attempt.evaluation);
        const firstMissed = result.attempt.evaluation.missed_facts[0];
        setFocusedObjectId(firstMissed ? firstMissed.object_id : null);
        setStage("REVEAL");
        if (
          !autopilotSessionActiveRef.current &&
          effectiveMode === "VOICE" &&
          getEntertainmentPreferences().autopilotEnabled
        ) {
          if (
            getEntertainmentPreferences().calmSound &&
            result.attempt.evaluation.praise_message_vi
          ) {
            speakVietnamesePrompt(result.attempt.evaluation.praise_message_vi);
          }
          cancelRevealAutopilot();
          const stepRevealToCreative = (remaining: number) => {
            if (
              !mountedRef.current ||
              !getEntertainmentPreferences().autopilotEnabled
            ) {
              setRevealAutopilotCountdown(null);
              return;
            }
            if (remaining <= 0) {
              revealAutopilotTimerRef.current = null;
              setRevealAutopilotCountdown(null);
              setFocusedObjectId(null);
              setStage("CREATIVE");
              startVoiceCaptureRef.current("CREATIVE", { fromAutopilot: true });
              return;
            }
            setRevealAutopilotCountdown(remaining);
            revealAutopilotTimerRef.current = window.setTimeout(
              () => stepRevealToCreative(remaining - 1),
              1000,
            );
          };
          stepRevealToCreative(6);
        }
      } catch (err: unknown) {
        // Preserve child's recall draft cleanly on transient error!
        setActionError(isServiceError(err) ? err.message : defaultErrorMessage);
      } finally {
        isSubmittingRef.current = false;
        setIsSubmitting(false);
      }
    },
    [
      cancelAutoSubmit,
      cancelRevealAutopilot,
      childId,
      clearAutopilotPhaseTimer,
      defaultErrorMessage,
      memoryService,
      session,
      speakVietnamesePrompt,
      stopAllTts,
      stopMicCapture,
      stopRecorderAndTranscribe,
      t,
      teacherPersona.gender,
    ],
  );

  const handleSubmitCreative = async (
    overrideText?: string,
    overrideMode?: MemoryInputMode,
  ) => {
    cancelAutoSubmit();
    if (!session || isSubmittingRef.current || sttAbortRef.current) return;
    if (isListeningVoiceRef.current) {
      await stopRecorderAndTranscribe({ submitWhenReady: true });
      return;
    }
    const trimmed = (overrideText ?? creativeText).trim();
    const effectiveMode = overrideMode ?? creativeInputMode;
    if (!trimmed || endsInStoryStarter(trimmed)) {
      setActionError(t("memoryGame.creativeEmptyError"));
      return;
    }
    stopMicCapture();
    stopAllTts();
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setActionError(null);

    try {
      // Câu chuyện được lưu thành lượt riêng ở cùng phiên. Phần tổng kết dùng dữ liệu trả về
      // sau khi ghi thành công.
      const result = await memoryService.submitAttempt(session.id, {
        stage: "CREATIVE",
        input_mode: effectiveMode,
        response_text: trimmed,
        teacher_gender: teacherPersona.gender,
      });
      if (!mountedRef.current) return;
      if (
        result.session.child_id !== childId ||
        result.session.id !== session.id
      ) {
        setActionError(defaultErrorMessage);
        return;
      }
      setSession(result.session);
      setCreativeEvaluation(result.attempt.evaluation);
      setEphemeralCreativeCleared(true);
      setStage("SUMMARY");
      if (
        effectiveMode === "VOICE" &&
        getEntertainmentPreferences().autopilotEnabled &&
        getEntertainmentPreferences().calmSound &&
        (result.attempt.evaluation.story_praise_vi ||
          result.attempt.evaluation.praise_message_vi)
      ) {
        speakVietnamesePrompt(
          result.attempt.evaluation.story_praise_vi ||
            result.attempt.evaluation.praise_message_vi,
        );
      }
      if (childId) {
        void memoryService
          .listSessions(childId, 6)
          .then((items) => setHistory({ childId, items }))
          .catch(() => undefined);
      }
    } catch (err: unknown) {
      setActionError(isServiceError(err) ? err.message : defaultErrorMessage);
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };
  useEffect(() => {
    startVoiceCaptureRef.current = startVoiceCapture;
    handleSubmitRecallRef.current = handleSubmitRecall;
    handleSubmitCreativeRef.current = handleSubmitCreative;
  });

  const resetToSetup = () => {
    autopilotPhaseRef.current += 1;
    clearAutopilotPhaseTimer();
    cancelRevealAutopilot();
    cancelAutoSubmit();
    stopMicCapture();
    stopAllTts();
    if (peekIntervalRef.current) {
      clearInterval(peekIntervalRef.current);
      peekIntervalRef.current = null;
    }
    observeCueSessionRef.current = null;
    recallAutopilotKeyRef.current = null;
    revealAutopilotSessionRef.current = null;
    autopilotSessionActiveRef.current = false;
    setAutopilotSessionActive(false);
    setAutoRecallPaused(false);
    setRecallSilenceCountdown(null);
    setIsPeeking(false);
    setStage("SETUP");
    setSession(null);
    setSceneReady(false);
    setActiveHint(null);
    setRecallEvaluation(null);
    setCreativeEvaluation(null);
    setEphemeralCreativeCleared(true);
    setFocusedObjectId(null);
    setActionError(null);
  };

  const startNewSessionRef = useRef(startNewSession);
  const speakVietnamesePromptRef = useRef(speakVietnamesePrompt);

  useEffect(() => {
    startNewSessionRef.current = startNewSession;
  }, [startNewSession]);

  useEffect(() => {
    speakVietnamesePromptRef.current = speakVietnamesePrompt;
  }, [speakVietnamesePrompt]);

  // ?autoplay=1: auto-start with theme_key=undefined + grade-recommended timer (respecting autoPlayFlow=false)
  useEffect(() => {
    if (!autoPlayRequested || autoStartedFromQueryRef.current) return;
    if (!autoPlayFlow) {
      autoStartedFromQueryRef.current = true;
      return;
    }
    if (!childId || (catalog === null && catalogError === null)) return;
    if (stage !== "SETUP" || session || isStarting) return;
    let active = true;
    void Promise.resolve().then(() => {
      if (!active || autoStartedFromQueryRef.current) return;
      autoStartedFromQueryRef.current = true;
      void startNewSessionRef.current({
        autoSelect: true,
        enableAutopilot: true,
      });
    });
    return () => {
      active = false;
    };
  }, [
    autoPlayFlow,
    autoPlayRequested,
    catalog,
    catalogError,
    childId,
    isStarting,
    session,
    stage,
  ]);

  // Stage B Autopilot: speak calm observation cue once scene finishes painting
  useEffect(() => {
    if (
      !autopilotSessionActive ||
      !autoPlayFlow ||
      stage !== "OBSERVE" ||
      !session ||
      !sceneReady ||
      !calmSound
    ) {
      return;
    }
    if (observeCueSessionRef.current === session.id) return;
    observeCueSessionRef.current = session.id;
    speakVietnamesePromptRef.current(t("memoryGame.observeAutoCue"));
  }, [
    autopilotSessionActive,
    autoPlayFlow,
    calmSound,
    sceneReady,
    session,
    stage,
    t,
  ]);

  // Stage C Autopilot: speak recall prompt, wait 280ms cooldown, auto-arm voice recall
  useEffect(() => {
    if (
      !autopilotSessionActive ||
      !autoPlayFlow ||
      autoRecallPaused ||
      stage !== "RECALL" ||
      !session ||
      isSubmitting ||
      (typeof document !== "undefined" && document.hidden)
    ) {
      return;
    }
    if (recallAutopilotKeyRef.current === session.id) return;
    recallAutopilotKeyRef.current = session.id;
    const phase = ++autopilotPhaseRef.current;

    const armRecallVoice = () => {
      if (
        !mountedRef.current ||
        autopilotPhaseRef.current !== phase ||
        stageRef.current !== "RECALL" ||
        !autoPlayFlowRef.current ||
        !autopilotSessionActiveRef.current ||
        (typeof document !== "undefined" && document.hidden)
      ) {
        return;
      }
      startVoiceCaptureRef.current("RECALL", { fromAutopilot: true });
    };

    const spoke = calmSoundRef.current
      ? speakVietnamesePromptRef.current(
          t("memoryGame.recallTtsPrompt", { theme: session.theme_name_vi }),
          { onFinished: armRecallVoice },
        )
      : false;

    if (!spoke) {
      clearAutopilotPhaseTimer();
      armRecallVoice();
    }
  }, [
    autoPlayFlow,
    autoRecallPaused,
    autopilotSessionActive,
    clearAutopilotPhaseTimer,
    isSubmitting,
    session,
    stage,
    t,
  ]);

  // Keep one deadline per draft, even if the platform closes its own mic.
  const recallSilenceEligible =
    stage === "RECALL" &&
    ((isListeningVoice && voiceTarget === "RECALL") || nativeRecallReady) &&
    autoPlayFlow &&
    !autoRecallPaused &&
    !isSubmitting &&
    countMeaningfulWords(recallText) >= 2;
  useEffect(() => {
    clearRecallSilenceTimer();
    if (!recallSilenceEligible) return;

    const snapshot = recallText;
    const deadline = Date.now() + RECALL_SILENCE_AUTO_SUBMIT_MS;
    const timer = window.setInterval(() => {
      if (
        !mountedRef.current ||
        stageRef.current !== "RECALL" ||
        recallTextRef.current !== snapshot ||
        (typeof document !== "undefined" && document.hidden)
      ) {
        clearRecallSilenceTimer();
        return;
      }
      const remainingMs = Math.max(0, deadline - Date.now());
      setRecallSilenceCountdown({ text: snapshot, remainingMs });
      if (remainingMs <= 0) {
        clearRecallSilenceTimer();
        void handleSubmitRecallRef.current(recallTextRef.current);
      }
    }, RECALL_SILENCE_TICK_MS);

    recallSilenceTimerRef.current = timer;
    return () => {
      window.clearInterval(timer);
      if (recallSilenceTimerRef.current === timer) {
        recallSilenceTimerRef.current = null;
      }
    };
  }, [clearRecallSilenceTimer, recallSilenceEligible, recallText]);

  // Stage E Autopilot: speak celebration + practiced misread words on entering REVEAL
  useEffect(() => {
    if (
      !autopilotSessionActive ||
      !autoPlayFlow ||
      !calmSound ||
      stage !== "REVEAL" ||
      !session ||
      !recallEvaluation
    ) {
      return;
    }
    if (revealAutopilotSessionRef.current === session.id) return;
    revealAutopilotSessionRef.current = session.id;
    const practicedWords = Array.from(
      new Set([
        ...(recallEvaluation.practiced_difficult_words ?? []),
        ...(recallEvaluation.used_focus_words ?? []),
      ]),
    );
    const celebration = [
      recallEvaluation.praise_message_vi,
      practicedWords.length > 0
        ? `${t("memoryGame.practicedWordsRevealPrefix")} ${practicedWords.join(", ")}`
        : "",
    ]
      .filter((item) => Boolean(item && item.trim()))
      .join(" ");
    if (celebration) {
      speakVietnamesePromptRef.current(celebration);
    }
  }, [
    autopilotSessionActive,
    autoPlayFlow,
    calmSound,
    recallEvaluation,
    session,
    stage,
    t,
  ]);

  const matchedFacts: readonly MatchedFactDTO[] = useMemo(
    () => recallEvaluation?.matched_facts ?? [],
    [recallEvaluation],
  );
  const missedFacts: readonly MissedFactDTO[] = useMemo(
    () => recallEvaluation?.missed_facts ?? [],
    [recallEvaluation],
  );

  const matchedObjectIds = useMemo(
    () => new Set(matchedFacts.map((f) => f.object_id)),
    [matchedFacts],
  );
  const missedObjectIds = useMemo(
    () => new Set(missedFacts.map((f) => f.object_id)),
    [missedFacts],
  );

  const focusedObject = useMemo(() => {
    if (!session || !focusedObjectId) return null;
    return (
      session.scene_spec.objects.find((obj) => obj.id === focusedObjectId) ??
      null
    );
  }, [focusedObjectId, session]);

  if (childState.status === "loading") {
    return (
      <section className="mx-auto flex w-full max-w-[1040px] flex-col gap-4">
        <Skeleton className="h-12 w-64" />
        <Skeleton className="h-72 w-full rounded-card" />
      </section>
    );
  }

  if (childState.status === "error") {
    return (
      <section className="mx-auto flex w-full max-w-[1040px] flex-col gap-4">
        <StatusMessage tone="error">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>{t("memoryGame.childLoadError")}</span>
            <Button
              fullWidth={false}
              onClick={retryChild}
              size="compact"
              variant="secondary"
            >
              {t("memoryGame.retry")}
            </Button>
          </div>
        </StatusMessage>
      </section>
    );
  }

  if (childState.status === "redirecting" || !child) {
    return (
      <section className="mx-auto flex w-full max-w-[1040px] flex-col gap-4">
        <EmptyState
          action={
            <ButtonLink fullWidth={false} href="/children" size="compact">
              {t("memoryGame.selectChildAction")}
            </ButtonLink>
          }
          description={t("memoryGame.noChildDescription")}
          title={t("memoryGame.noChildTitle")}
        />
      </section>
    );
  }

  const timerOptions = catalog?.timer_options
    ? catalog.timer_options.map((opt) => ({
        mode: opt.mode,
        seconds: opt.seconds,
        label: opt.label_vi,
        recommendedFor: opt.recommended_for_vi,
      }))
    : FALLBACK_TIMER_OPTIONS.map((opt) => ({
        mode: opt.mode,
        seconds: opt.seconds,
        label: t(opt.labelKey),
        recommendedFor: t(opt.recommendedForKey),
      }));
  const gradeRec = catalog?.grade_recommendations.find(
    (item) => item.grade === child.grade,
  );

  // Calm SVG countdown ring geometry
  const totalSec = session?.timer_seconds ?? 0;
  const ringRadius = 24;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const progressFraction =
    totalSec > 0 && remainingSeconds !== null
      ? Math.max(0, Math.min(1, remainingSeconds / totalSec))
      : 1;
  const ringDashOffset = ringCircumference * (1 - progressFraction);

  const displayFactualScore =
    session?.best_factual_score ?? recallEvaluation?.factual_score ?? 0;
  const displayCreativeScore =
    session?.best_creative_score ?? creativeEvaluation?.creative_score ?? 0;

  const memorySteps = [
    ["SETUP", t("memoryGame.steps.setup")],
    ["OBSERVE", t("memoryGame.steps.observe")],
    ["RECALL", t("memoryGame.steps.recall")],
    ["REVEAL", t("memoryGame.steps.reveal")],
    ["CREATIVE", t("memoryGame.steps.creative")],
    ["SUMMARY", t("memoryGame.steps.summary")],
  ] as const;
  const activeStepIndex = Math.max(
    0,
    memorySteps.findIndex(([stepKey]) => stepKey === stage),
  );
  const activeStepEntry = memorySteps[activeStepIndex] ?? memorySteps[0];

  const creativePracticeWords = ephemeralCreativeCleared
    ? []
    : uniqueStoryWords(effectiveDueFocusWords);
  const matchesCreativeDraft = storyWordMatcher(creativeText);
  const creativeMagicWords = session
    ? uniqueStoryWords(
        [
          ...(session.scene_spec.creative_focus_words ?? []),
          ...session.scene_spec.matched_focus_words,
          ...notebookBonusWords,
        ],
        creativePracticeWords,
      )
    : [];

  return (
    <section
      className={cn(
        "mx-auto flex w-full max-w-[1060px] flex-col gap-3.5 pb-4 sm:gap-5 sm:pb-10",
        reducedMotion && "motion-reduce",
      )}
      data-autopilot={autopilotEnabled ? "true" : "false"}
      data-calm-sound={calmSound ? "true" : "false"}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      data-stage={stage}
      data-testid="memory-game-screen"
    >
      <header className="relative">
        <div className="flex min-h-12 items-center gap-1.5 pe-[3.25rem] sm:gap-4">
          <Link
            className="inline-flex min-h-12 min-w-11 shrink-0 items-center justify-center gap-2 rounded-full font-extrabold text-primary hover:bg-sky"
            href="/entertainment"
            aria-label={t("memoryGame.backToEntertainment")}
          >
            <ArrowLeft aria-hidden="true" className="viread-rtl-flip size-5" />
            {!isMobile ? t("memoryGame.backToEntertainment") : null}
          </Link>
          <h1 className="book-title me-auto min-w-0 text-xl leading-tight text-ink sm:text-3xl">
            {t("memoryGame.heading")}
          </h1>
          <button
            aria-pressed={calmSound}
            aria-label={t("memoryGame.calmSound")}
            title={
              calmSound ? t("memoryGame.calmSound") : t("memoryGame.soundMuted")
            }
            className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-2 rounded-full border border-border bg-white px-2 font-bold text-primary hover:bg-sky sm:px-4"
            onClick={toggleCalmSound}
            type="button"
          >
            {calmSound ? (
              <Volume2 aria-hidden="true" className="size-5" />
            ) : (
              <VolumeX aria-hidden="true" className="size-5" />
            )}
            <span className="hidden md:inline">
              {calmSound
                ? t("memoryGame.calmSound")
                : t("memoryGame.soundMuted")}
            </span>
          </button>
        </div>
        <details key={stage} className="group" data-testid="memory-options">
          <summary
            className="absolute end-0 top-0.5 flex size-11 cursor-pointer list-none items-center justify-center rounded-full border border-border bg-white text-primary hover:bg-sky group-open:bg-sky [&::-webkit-details-marker]:hidden"
            title={t("memoryGame.options")}
          >
            <SlidersHorizontal aria-hidden="true" className="size-5" />
            <span className="sr-only">{t("memoryGame.options")}</span>
          </summary>
          <div className="mt-2 flex flex-wrap items-center gap-2 rounded-card border border-border bg-white p-3">
            <VoiceEngineBadge compact />
            <ReadingVoiceSettings
              childId={child.id}
              disabled={isListeningVoice}
              fallbackNotice={speechPlayer.fallbackNotice}
              isPreviewing={speechPlayer.isPlaying && !speechPlayer.isPaused}
              onPreview={(sample) => {
                stopMicCapture();
                stopAllTts();
                return speechPlayer.play(sample, {
                  coaching: true,
                  cacheScope: "COACHING",
                  isPrivateBook: false,
                  bypassSessionLock: true,
                  utteranceKind: "voice_preview",
                });
              }}
              onStopPreview={stopAllTts}
            />
            <Button
              aria-pressed={autoPlayFlow}
              className="min-h-11"
              data-testid="memory-autopilot-toggle"
              fullWidth={false}
              onClick={() => {
                if (autoPlayFlow || autopilotEnabled) {
                  cancelRevealAutopilot();
                  cancelAutoSubmit();
                }
                toggleAutoPlayFlow();
              }}
              size="compact"
              type="button"
              variant={autoPlayFlow ? "secondary" : "quiet"}
            >
              <Mic aria-hidden="true" className="size-4" />
              {autoPlayFlow
                ? t("memoryGame.autoPlayFlowOn")
                : t("memoryGame.autoPlayFlowOff")}
            </Button>
            <Button
              className="min-h-11"
              data-testid="memory-open-notebook-btn"
              fullWidth={false}
              onClick={() => setNotebookDrawerOpen(true)}
              size="compact"
              type="button"
              variant="secondary"
            >
              <BookHeart aria-hidden="true" className="size-4 text-amber-700" />
              {activeNotebook && activeNotebook.total > 0
                ? tGlossary("hubNotebookButton", {
                    count: activeNotebook.total,
                  })
                : tGlossary("hubNotebookButtonEmpty")}
            </Button>
          </div>
        </details>
      </header>

      {notebookBonusWords.length > 0 ? (
        <div
          className="flex flex-wrap items-center gap-2 rounded-card border border-amber-200 bg-amber-50/75 px-4 py-2.5"
          data-testid="memory-notebook-bonus-words"
        >
          <span className="inline-flex items-center gap-1.5 text-xs font-extrabold text-amber-950">
            <BookHeart aria-hidden="true" className="size-4 text-amber-700" />
            {tGlossary("bonusStoryWordsLabel")}
          </span>
          {notebookBonusWords.map((word) => (
            <button
              className="viread-learning-content inline-flex min-h-8 items-center gap-1 rounded-full border border-amber-300 bg-white px-3 py-0.5 text-xs font-extrabold text-amber-950 transition hover:bg-amber-100"
              data-testid={`memory-notebook-word-${word}`}
              dir="ltr"
              key={word}
              lang="vi"
              onClick={() => speakVietnamesePrompt(word, { wordSample: true })}
              type="button"
            >
              <Sparkles aria-hidden="true" className="size-3 text-amber-600" />
              {word}
            </button>
          ))}
        </div>
      ) : null}

      <VocabularyNotebookDrawer
        childAlias={child.alias}
        childId={child.id}
        initialNotebook={activeNotebook}
        onClose={() => setNotebookDrawerOpen(false)}
        onNotebookChange={setNotebookData}
        open={notebookDrawerOpen}
        service={resolvedVocabService}
        showGameLinks={false}
        speechPlayer={speechPlayer}
      />

      {/* Stage progress indicator */}
      {isMobile ? (
        <nav
          aria-label={t("memoryGame.stepsNavAria")}
          className="flex flex-col gap-1.5"
        >
          <div className="flex items-center justify-between gap-2 text-xs font-extrabold">
            <span
              aria-current="step"
              className="truncate rounded-full bg-primary px-3 py-1 text-white"
            >
              {activeStepEntry[1]}
            </span>
            <span className="shrink-0 tabular-nums text-muted">
              {activeStepIndex + 1}/{memorySteps.length}
            </span>
          </div>
          <div
            aria-hidden="true"
            className="h-1.5 w-full overflow-hidden rounded-full bg-sky"
          >
            <div
              className="h-full rounded-full bg-primary transition-[width]"
              style={{
                width: `${((activeStepIndex + 1) / memorySteps.length) * 100}%`,
              }}
            />
          </div>
        </nav>
      ) : (
        <nav
          aria-label={t("memoryGame.stepsNavAria")}
          className="flex flex-wrap items-center gap-2"
        >
          {memorySteps.map(([stepKey, label]) => {
            const isCurrent = stage === stepKey;
            return (
              <span
                key={stepKey}
                aria-current={isCurrent ? "step" : undefined}
                className={`rounded-full px-3 py-1 text-sm font-bold transition-colors ${
                  isCurrent
                    ? "bg-primary text-white"
                    : "border border-border bg-cream text-muted"
                }`}
              >
                {label}
              </span>
            );
          })}
        </nav>
      )}

      {actionError ? (
        <StatusMessage tone="error">{actionError}</StatusMessage>
      ) : null}

      {/* ===================== STAGE A: SETUP ===================== */}
      {stage === "SETUP" ? (
        <div className="flex flex-col gap-5">
          {catalogError ? (
            <StatusMessage tone="error">
              {catalogError}
              <Button
                data-testid="retry-memory-catalog-btn"
                fullWidth={false}
                onClick={() => {
                  setCatalogError(null);
                  setCatalogRetry((value) => value + 1);
                }}
                size="compact"
                variant="secondary"
              >
                <RefreshCw aria-hidden="true" className="size-4" />
                {t("memoryGame.retry")}
              </Button>
            </StatusMessage>
          ) : null}

          <div
            className={playStyles.memoryCard}
            data-testid="memory-quick-play-card"
          >
            <div aria-hidden="true" className={playStyles.memoryCover} />
            <div className="flex min-w-0 flex-col gap-2">
              <p className="text-lg font-extrabold text-ink sm:text-xl">
                {t("memoryGame.quickPlayDifficultHint", { grade: child.grade })}
              </p>
              {catalog?.focus_difficult_words &&
              catalog.focus_difficult_words.length > 0 ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="w-full text-sm font-bold text-primary">
                    {t("memoryGame.focusWordsReviewLabel")}
                  </span>
                  {catalog.focus_difficult_words.map((word) => (
                    <span
                      className="viread-learning-content max-w-full rounded-full border border-[#e2ae3f] bg-[#fff4cf] px-3 py-1.5 text-base font-extrabold text-ink [overflow-wrap:anywhere]"
                      dir="ltr"
                      key={word}
                      lang="vi"
                    >
                      {word}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
            <Button
              className="min-h-14 w-full rounded-2xl text-lg font-extrabold"
              data-testid="memory-quick-play-btn"
              fullWidth={false}
              isLoading={isStarting}
              onClick={() =>
                void startNewSession({
                  autoSelect: true,
                  enableAutopilot: true,
                })
              }
            >
              <Sparkles aria-hidden="true" className="size-5" />
              {t("memoryGame.quickPlayDifficultCta")}
            </Button>
          </div>

          <details
            className="group rounded-card border border-border bg-white px-4 py-1.5"
            data-testid="memory-customize"
          >
            <summary className="min-h-12 cursor-pointer py-3 text-base font-extrabold text-primary marker:text-primary">
              {t("memoryGame.customize")}
            </summary>
            <div className="flex flex-col gap-4 pb-4">
              {gradeRec ? (
                <div className="rounded-card border border-border bg-sky px-5 py-4 text-ink">
                  <p
                    className="viread-learning-content text-body font-bold"
                    dir="ltr"
                    lang="vi"
                  >
                    {gradeRec.note_vi}
                  </p>
                </div>
              ) : null}

              {/* Theme selector */}
              <div className="rounded-card border border-border bg-white p-5 sm:p-6">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-xl font-extrabold text-ink">
                    {t("memoryGame.chooseThemeHeading")}
                  </h2>
                  <button
                    aria-pressed={selectedTheme === "random"}
                    className={`min-h-11 rounded-control border px-4 py-2 text-sm font-bold transition-colors ${
                      selectedTheme === "random"
                        ? "border-primary bg-primary text-white"
                        : "border-border bg-cream text-ink hover:bg-sky"
                    }`}
                    onClick={() => setSelectedTheme("random")}
                    type="button"
                  >
                    {t("memoryGame.randomThemeButton")}
                  </button>
                </div>

                {catalogLoading ? (
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {[1, 2, 3, 4, 5, 6].map((n) => (
                      <Skeleton key={n} className="h-28 rounded-card" />
                    ))}
                  </div>
                ) : (
                  (() => {
                    const allThemes = catalog?.themes ?? [];
                    const totalThemesPages = Math.max(
                      1,
                      Math.ceil(allThemes.length / MEMORY_THEMES_PAGE_SIZE),
                    );
                    const safeThemesPage = Math.min(
                      Math.max(1, themesPage),
                      totalThemesPages,
                    );
                    const visibleThemes = allThemes.slice(
                      (safeThemesPage - 1) * MEMORY_THEMES_PAGE_SIZE,
                      safeThemesPage * MEMORY_THEMES_PAGE_SIZE,
                    );
                    return (
                      <>
                        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                          {visibleThemes.map((theme) => {
                            const isActive = selectedTheme === theme.theme_key;
                            return (
                              <button
                                key={theme.theme_key}
                                aria-pressed={isActive}
                                className={`flex flex-col items-start gap-2 rounded-card border-2 p-4 text-start transition-colors ${
                                  isActive
                                    ? "border-primary bg-sky/70"
                                    : "border-border bg-cream hover:border-primary/50"
                                }`}
                                onClick={() =>
                                  setSelectedTheme(theme.theme_key)
                                }
                                type="button"
                              >
                                <div className="flex w-full items-center justify-between gap-2">
                                  <span
                                    className="viread-learning-content text-lg font-extrabold text-ink"
                                    dir="ltr"
                                    lang="vi"
                                  >
                                    {theme.name_vi}
                                  </span>
                                  <span
                                    className="viread-learning-content rounded-full px-2.5 py-0.5 text-xs font-bold text-white"
                                    dir="ltr"
                                    lang="vi"
                                    style={{
                                      backgroundColor: theme.accent_hex,
                                    }}
                                  >
                                    {theme.badge_vi}
                                  </span>
                                </div>
                                <p
                                  className="viread-learning-content text-sm leading-5 text-muted"
                                  dir="ltr"
                                  lang="vi"
                                >
                                  {theme.description_vi}
                                </p>
                              </button>
                            );
                          })}
                        </div>
                        <PaginationBar
                          className="mt-4"
                          compact
                          onPageChange={setThemesPage}
                          page={safeThemesPage}
                          pageSize={MEMORY_THEMES_PAGE_SIZE}
                          total={allThemes.length}
                        />
                      </>
                    );
                  })()
                )}
              </div>

              {/* Timer & Recall mode */}
              <div className="grid gap-5 md:grid-cols-2">
                <div className="rounded-card border border-border bg-white p-5">
                  <h2 className="mb-3 flex items-center gap-2 text-lg font-extrabold text-ink">
                    <Clock aria-hidden="true" className="size-5 text-primary" />
                    {t("memoryGame.timerHeading")}
                  </h2>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {timerOptions.map((opt) => {
                      const isActive = timerMode === opt.mode;
                      return (
                        <button
                          key={opt.mode}
                          aria-pressed={isActive}
                          className={`flex min-h-11 flex-col items-start rounded-control border px-3 py-2.5 text-start transition-colors ${
                            isActive
                              ? "border-primary bg-primary text-white"
                              : "border-border bg-cream text-ink hover:bg-sky"
                          }`}
                          data-testid={`timer-option-${opt.mode}`}
                          onClick={() => {
                            setTimerMode(opt.mode);
                            setHasCustomizedGradeDefaults(true);
                          }}
                          type="button"
                        >
                          <span className="text-base font-extrabold">
                            {opt.label}
                          </span>
                          <span
                            className={`text-xs ${isActive ? "text-white/90" : "text-muted"}`}
                          >
                            {opt.recommendedFor}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex flex-col gap-4 rounded-card border border-border bg-white p-5">
                  <div>
                    <h2 className="mb-3 text-lg font-extrabold text-ink">
                      {t("memoryGame.recallModeHeading")}
                    </h2>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {(
                        [
                          [
                            "FREE_RECALL",
                            t("memoryGame.freeRecallTitle"),
                            t("memoryGame.freeRecallDesc"),
                          ],
                          [
                            "GUIDED_RECALL",
                            t("memoryGame.guidedRecallTitle"),
                            t("memoryGame.guidedRecallDesc"),
                          ],
                        ] as const
                      ).map(([modeValue, title, desc]) => {
                        const active = recallMode === modeValue;
                        return (
                          <button
                            key={modeValue}
                            aria-pressed={active}
                            className={`flex min-h-11 flex-col items-start gap-1 rounded-control border p-3 text-start transition-colors ${
                              active
                                ? "border-primary bg-sky text-ink"
                                : "border-border bg-cream text-ink hover:bg-sky/50"
                            }`}
                            onClick={() => {
                              setRecallMode(modeValue);
                              setHasCustomizedGradeDefaults(true);
                            }}
                            type="button"
                          >
                            <span className="font-extrabold">{title}</span>
                            <span className="text-xs text-muted">{desc}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5 border-t border-border pt-3">
                    <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm font-bold text-ink">
                      <input
                        checked={showObservationGuide}
                        className="size-5 accent-primary"
                        onChange={(e) =>
                          setShowObservationGuide(e.target.checked)
                        }
                        type="checkbox"
                      />
                      {t("memoryGame.showObservationGuideLabel")}
                    </label>
                    <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm font-bold text-ink">
                      <input
                        checked={showColorCues}
                        className="size-5 accent-primary"
                        onChange={(e) => setShowColorCues(e.target.checked)}
                        type="checkbox"
                      />
                      {t("memoryGame.showColorCuesLabel")}
                    </label>
                  </div>
                </div>
              </div>

              <div className="flex flex-col items-center gap-3">
                <Button
                  className="max-w-md text-lg"
                  data-testid="start-memory-game-btn"
                  isLoading={isStarting}
                  onClick={() => void startNewSession()}
                >
                  <Sparkles aria-hidden="true" className="size-5" />
                  {t("memoryGame.startObserveButton")}
                </Button>
                {isStarting ? (
                  <div className="w-full max-w-md">
                    <AiProgressBar
                      active
                      label={
                        startProgress.stageLabel ??
                        tCommon("aiProgress.preparing")
                      }
                      percent={startProgress.percent}
                      size="sm"
                      testId="memory-game-starting-progress"
                    />
                  </div>
                ) : null}
              </div>
            </div>
          </details>

          {/* Recent sessions */}
          {history.length > 0
            ? (() => {
                const totalHistoryPages = Math.max(
                  1,
                  Math.ceil(history.length / MEMORY_HISTORY_PAGE_SIZE),
                );
                const safeHistoryPage = Math.min(
                  Math.max(1, historyPage),
                  totalHistoryPages,
                );
                const visibleHistory = history.slice(
                  (safeHistoryPage - 1) * MEMORY_HISTORY_PAGE_SIZE,
                  safeHistoryPage * MEMORY_HISTORY_PAGE_SIZE,
                );
                return (
                  <div className="rounded-card border border-border bg-cream p-5">
                    <h2 className="mb-3 text-lg font-extrabold text-ink">
                      {t("memoryGame.recentHeading")}
                    </h2>
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                      {visibleHistory.map((item) => (
                        <div
                          key={item.id}
                          className="flex flex-col gap-1.5 rounded-control border border-border bg-white p-3.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span
                              className="viread-learning-content font-extrabold text-ink"
                              dir="ltr"
                              lang="vi"
                            >
                              {item.theme_name_vi}
                            </span>
                            {renderStars(
                              item.stars,
                              t("memoryGame.starsAria", { count: item.stars }),
                            )}
                          </div>
                          <p className="text-xs text-muted">
                            {t("memoryGame.historyDetailsCount", {
                              count: item.object_count,
                            })}{" "}
                            ·{" "}
                            {item.timer_seconds
                              ? `${item.timer_seconds}s`
                              : t("memoryGame.timers.UNLIMITED.label")}
                          </p>
                          <div className="mt-1 flex flex-wrap gap-2 text-xs font-bold">
                            <span className="rounded-full bg-success-surface px-2.5 py-0.5 text-success-ink">
                              {t("memoryGame.historyMemoryScore", {
                                score: item.best_factual_score,
                              })}
                            </span>
                            <span className="rounded-full bg-purple px-2.5 py-0.5 text-purple-ink">
                              {t("memoryGame.historyCreativeScore", {
                                score: item.best_creative_score,
                              })}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                    <PaginationBar
                      className="mt-4"
                      compact
                      onPageChange={setHistoryPage}
                      page={safeHistoryPage}
                      pageSize={MEMORY_HISTORY_PAGE_SIZE}
                      total={history.length}
                    />
                  </div>
                );
              })()
            : null}
        </div>
      ) : null}

      {/* ===================== STAGE B: OBSERVE ===================== */}
      {stage === "OBSERVE" && session ? (
        <div
          className="flex flex-col gap-3 sm:gap-4"
          data-testid="observe-stage"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-white p-2 sm:gap-4 sm:p-4">
            <div className="flex items-center gap-3">
              {session.timer_mode === "UNLIMITED" ||
              session.timer_seconds === null ? (
                <div
                  className="flex items-center gap-2 rounded-full bg-sky px-4 py-2 font-extrabold text-primary-hover"
                  data-testid="timer-unlimited-badge"
                >
                  <Clock aria-hidden="true" className="size-5" />
                  {t("memoryGame.unlimitedTimeBadge")}
                </div>
              ) : (
                <div
                  className="flex items-center gap-1.5 sm:gap-3"
                  data-testid="observe-countdown"
                >
                  <svg
                    aria-hidden="true"
                    className="size-9 shrink-0 -rotate-90 sm:size-14"
                    viewBox="0 0 60 60"
                  >
                    <circle
                      cx={30}
                      cy={30}
                      r={ringRadius}
                      fill="none"
                      stroke="#E2EFEA"
                      strokeWidth={6}
                    />
                    <circle
                      cx={30}
                      cy={30}
                      r={ringRadius}
                      fill="none"
                      stroke="#087467"
                      strokeDasharray={ringCircumference}
                      strokeDashoffset={ringDashOffset}
                      strokeLinecap="round"
                      strokeWidth={6}
                    />
                  </svg>
                  <div>
                    <p
                      className="text-lg font-extrabold tabular-nums text-ink sm:text-2xl"
                      data-testid="countdown-seconds"
                    >
                      {sceneReady
                        ? t("memoryGame.secondsLeft", {
                            seconds: remainingSeconds ?? session.timer_seconds,
                          })
                        : t("memoryGame.preparingScene")}
                    </p>
                    <p className="sr-only font-semibold text-muted sm:not-sr-only sm:text-sm">
                      {t("memoryGame.observeCarefullyHint")}
                    </p>
                  </div>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                className="min-h-12"
                data-testid="finish-observe-btn"
                fullWidth={false}
                onClick={finishObservingEarly}
                size="compact"
              >
                <CheckCircle2 aria-hidden="true" className="size-4" />
                {t("memoryGame.finishObserveButton")}
              </Button>
            </div>
          </div>

          <MemorySceneCanvas
            mode="observe"
            onSceneReady={handleSceneReady}
            reducedMotion={reducedMotion}
            sceneSpec={session.scene_spec}
            showColorCues={showColorCues}
          />

          {session.scene_spec.matched_focus_words.length > 0 ? (
            <div className="rounded-2xl border border-border bg-white px-4 py-3 text-base font-bold text-ink">
              <div className="mb-1 text-sm font-extrabold text-primary">
                {t("memoryGame.focusWordsInScene")}
              </div>
              <span className="viread-learning-content" dir="ltr" lang="vi">
                {session.scene_spec.matched_focus_words.join(", ")}
              </span>
            </div>
          ) : null}

          {showObservationGuide &&
          session.scene_spec.observation_tips_vi.length > 0 ? (
            <details className="rounded-card border border-border bg-cream px-4 pb-2">
              <summary className="flex min-h-12 cursor-pointer items-center gap-2 text-base font-extrabold text-ink">
                <Lightbulb aria-hidden="true" className="size-5 text-warning" />
                {t("memoryGame.observationTipsHeading")}
              </summary>
              <ul className="list-disc space-y-1 ps-5 text-sm text-muted">
                {session.scene_spec.observation_tips_vi.map((tip) => (
                  <li
                    className="viread-learning-content"
                    dir="ltr"
                    key={tip}
                    lang="vi"
                  >
                    {adaptTextToTeacherPersona(tip, teacherPersona.gender)}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}

      {/* ===================== STAGE C: RECALL (HIDDEN SCENE) ===================== */}
      {stage === "RECALL" && session ? (
        <div className="flex flex-col gap-5" data-testid="recall-stage">
          {isPeeking ? (
            <div
              className="flex flex-col gap-3"
              data-testid="supported-peek-view"
            >
              <div className="flex items-center justify-between rounded-control bg-warning-surface px-4 py-2.5 font-bold text-warning">
                <span className="flex items-center gap-2">
                  <Eye aria-hidden="true" className="size-5" />
                  {t("memoryGame.peekingCountdown", { seconds: peekRemaining })}
                </span>
                <span>
                  {t("memoryGame.peekCountLabel", {
                    count: session.peek_count,
                  })}
                </span>
              </div>
              <MemorySceneCanvas
                mode="peek"
                reducedMotion={reducedMotion}
                sceneSpec={session.scene_spec}
                showColorCues={showColorCues}
              />
            </div>
          ) : (
            <div
              className="flex flex-col items-center justify-center gap-3 rounded-card border-2 border-dashed border-primary/40 bg-sky/45 px-4 py-5 text-center sm:px-6 sm:py-10"
              data-testid="scene-hidden-curtain"
            >
              <div className="grid size-12 place-items-center rounded-full bg-white text-primary shadow-xs sm:size-16">
                <EyeOff aria-hidden="true" className="size-6 sm:size-8" />
              </div>
              <h2 className="text-xl font-extrabold text-ink sm:text-2xl">
                {t("memoryGame.curtainTitle")}
              </h2>
              <p className="max-w-xl text-sm leading-6 text-muted sm:text-body">
                {t("memoryGame.curtainPromptPrefix")}{" "}
                <strong className="viread-learning-content" dir="ltr" lang="vi">
                  “{session.theme_name_vi}”
                </strong>{" "}
                {t("memoryGame.curtainPromptSuffix")}
              </p>
              {isLoadingHint ? (
                <div className="mx-auto w-full max-w-sm">
                  <AiProgressBar
                    active
                    label={
                      hintProgress.stageLabel ??
                      tCommon("aiProgress.generatingHint")
                    }
                    percent={hintProgress.percent}
                    size="compact"
                    testId="memory-game-hint-progress"
                  />
                </div>
              ) : null}
              <div className="flex flex-wrap justify-center gap-2 pt-1">
                <Button
                  data-testid="request-hint-btn"
                  fullWidth={false}
                  isLoading={isLoadingHint}
                  onClick={() => void handleRequestHint()}
                  size={isMobile ? "touch" : "compact"}
                  variant="secondary"
                >
                  <Lightbulb aria-hidden="true" className="size-4" />
                  {t("memoryGame.hintButton", { count: session.hints_used })}
                </Button>
                <Button
                  data-testid="supported-peek-btn"
                  fullWidth={false}
                  onClick={() => void handleSupportedPeek()}
                  size={isMobile ? "touch" : "compact"}
                  variant="quiet"
                >
                  <Eye aria-hidden="true" className="size-4" />
                  {t("memoryGame.peekButton", { count: session.peek_count })}
                </Button>
                <Button
                  disabled={!calmSound}
                  fullWidth={false}
                  onClick={() =>
                    isSpeakingPrompt
                      ? stopAllTts()
                      : speakVietnamesePrompt(
                          t("memoryGame.recallTtsPrompt", {
                            theme: session.theme_name_vi,
                          }),
                        )
                  }
                  size={isMobile ? "touch" : "compact"}
                  variant="quiet"
                >
                  {isSpeakingPrompt ? (
                    <VolumeX aria-hidden="true" className="size-4" />
                  ) : (
                    <Volume2 aria-hidden="true" className="size-4" />
                  )}
                  {isSpeakingPrompt
                    ? t("memoryGame.stopAudio")
                    : t("memoryGame.listenGuide")}
                </Button>
              </div>
            </div>
          )}

          {peekNotice ? (
            <div className="rounded-control border border-border bg-warning-surface/70 px-4 py-2.5 text-sm font-semibold text-warning">
              <span className="viread-learning-content" dir="ltr" lang="vi">
                {adaptTextToTeacherPersona(peekNotice, teacherPersona.gender)}
              </span>
            </div>
          ) : null}

          {activeHint ? (
            <div
              className="rounded-card border border-amber-300 bg-warning-surface p-4 text-ink"
              data-testid="memory-hint-card"
            >
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="font-extrabold text-warning">
                  {t("memoryGame.hintTierBadge", { tier: activeHint.tier })}
                </span>
                <span className="text-xs font-bold text-muted">
                  {t("memoryGame.remainingDetails", {
                    count: activeHint.remaining_unmentioned_count,
                  })}
                </span>
              </div>
              <p
                className="viread-learning-content text-body font-bold"
                dir="ltr"
                lang="vi"
              >
                {adaptTextToTeacherPersona(
                  activeHint.hint_text_vi,
                  teacherPersona.gender,
                )}
              </p>
            </div>
          ) : null}

          {session.recall_mode === "GUIDED_RECALL" &&
          session.scene_spec.guided_questions_vi.length > 0 ? (
            <div className="rounded-card border border-border bg-cream p-4">
              <p className="mb-2 text-sm font-extrabold text-ink">
                {t("memoryGame.guidedQuestionsHeading")}
              </p>
              <ul className="list-disc space-y-1 ps-5 text-sm text-muted">
                {session.scene_spec.guided_questions_vi.map((q) => (
                  <li
                    className="viread-learning-content"
                    dir="ltr"
                    key={q}
                    lang="vi"
                  >
                    {adaptTextToTeacherPersona(q, teacherPersona.gender)}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {/* Voice or Text Recall Input */}
          <div className="flex flex-col gap-3 rounded-card border border-border bg-white p-5">
            <div
              ref={recordingControlsRef}
              className="flex scroll-mt-24 scroll-mb-[min(55svh,24rem)] flex-wrap items-center justify-between gap-2"
            >
              <label
                className="text-lg font-extrabold text-ink"
                htmlFor="memory-recall-input"
              >
                {t("memoryGame.recallTextareaLabel")}
              </label>
              <Button
                data-testid="recall-voice-btn"
                disabled={isTranscribingVoice}
                fullWidth={false}
                onClick={() => startVoiceCapture("RECALL")}
                size="compact"
                variant={
                  isListeningVoice && voiceTarget === "RECALL"
                    ? "destructive"
                    : "secondary"
                }
              >
                {isListeningVoice && voiceTarget === "RECALL" ? (
                  <>
                    <MicOff aria-hidden="true" className="size-4" />
                    {t("memoryGame.stopVoiceButton")}
                  </>
                ) : (
                  <>
                    <Mic aria-hidden="true" className="size-4" />
                    {t("memoryGame.speakVoiceButton")}
                  </>
                )}
              </Button>
            </div>

            {autoSubmitStage === "RECALL" && !isSubmitting ? (
              <div
                aria-live="polite"
                className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-emerald-300 bg-emerald-50 px-4 py-2.5"
                data-testid="memory-autosubmit-banner"
                role="status"
              >
                <p className="text-sm font-extrabold text-emerald-950">
                  {t(
                    "memoryGame.autoSubmittingRecall",
                    undefined,
                    "Đang tự động gửi câu trả lời của bé…",
                  )}
                </p>
                <Button
                  fullWidth={false}
                  onClick={cancelAutoSubmit}
                  size="compact"
                  variant="secondary"
                >
                  {t("memoryGame.editBeforeSubmit", undefined, "Sửa lại")}
                </Button>
              </div>
            ) : null}

            {isListeningVoice && recorder.isRecording ? (
              <ActivityMicMeter
                audioLevel={recorder.audioLevel}
                isSpeaking={recorder.isSpeaking}
              />
            ) : null}

            {voiceNotice || isTranscribingVoice ? (
              <p
                className="text-sm font-semibold text-primary"
                data-testid="memory-voice-notice"
                role="status"
              >
                {isTranscribingVoice
                  ? tCommon("aiProgress.transcribing")
                  : voiceNotice}
              </p>
            ) : null}

            {(() => {
              if (!recallSilenceEligible) return null;
              const remainingMs =
                recallSilenceCountdown?.text === recallText
                  ? recallSilenceCountdown.remainingMs
                  : RECALL_SILENCE_AUTO_SUBMIT_MS;
              return (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-primary/35 bg-sky/25 px-3.5 py-2.5 text-sm font-bold text-ink"
                  data-testid="memory-recall-auto-submit-bar"
                  role="status"
                >
                  <span className="text-primary">
                    {t("memoryGame.autoSubmitCountdown", {
                      seconds: formatCountdownSeconds(remainingMs),
                    })}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      data-testid="memory-send-now-btn"
                      fullWidth={false}
                      onClick={() => void handleSubmitRecall(recallText)}
                      size="compact"
                      type="button"
                    >
                      {t("memoryGame.sendNowButton")}
                    </Button>
                    <Button
                      data-testid="memory-switch-to-text-btn"
                      fullWidth={false}
                      onClick={() => {
                        clearRecallSilenceTimer();
                        setRecallSilenceCountdown(null);
                        setAutoRecallPaused(true);
                        stopMicCapture();
                        recallInputRef.current?.focus();
                      }}
                      size="compact"
                      type="button"
                      variant="secondary"
                    >
                      {t("memoryGame.switchToTextButton")}
                    </Button>
                    <Button
                      data-testid="memory-turn-off-auto-btn"
                      fullWidth={false}
                      onClick={() => {
                        clearRecallSilenceTimer();
                        setRecallSilenceCountdown(null);
                        setAutoRecallPaused(true);
                        setAutoPlayFlow(false);
                      }}
                      size="compact"
                      type="button"
                      variant="quiet"
                    >
                      {t("memoryGame.turnOffAutoButton")}
                    </Button>
                  </div>
                </div>
              );
            })()}

            <textarea
              className="viread-learning-content min-h-32 w-full rounded-control border border-border bg-cream p-3.5 text-body text-ink focus:border-primary focus:outline-none"
              data-testid="recall-textarea"
              dir="ltr"
              id="memory-recall-input"
              lang="vi"
              onChange={(e) => {
                recallTextRef.current = e.target.value;
                recallInputModeRef.current = "TEXT";
                cancelVoiceForTextEntry();
                setRecallText(e.target.value);
                setRecallInputMode("TEXT");
              }}
              placeholder={t("memoryGame.recallPlaceholder")}
              ref={recallInputRef}
              value={recallText}
            />

            <div className="flex flex-wrap justify-end gap-3">
              <Button
                data-testid="submit-recall-btn"
                disabled={isTranscribingVoice}
                fullWidth={false}
                isLoading={isSubmitting}
                onClick={() => void handleSubmitRecall()}
              >
                {t("memoryGame.submitRecallButton")}
              </Button>
            </div>
            {isSubmitting ? (
              <AiProgressBar
                active
                label={
                  submitProgress.stageLabel ??
                  tCommon("aiProgress.evaluatingAnswer")
                }
                percent={submitProgress.percent}
                size="compact"
                testId="memory-game-recall-evaluating-progress"
              />
            ) : null}
          </div>
        </div>
      ) : null}

      {/* ===================== STAGE E: REVEAL & INTERACTIVE SPOTLIGHT ===================== */}
      {stage === "REVEAL" && session && recallEvaluation ? (
        <div className="flex flex-col gap-5" data-testid="reveal-stage">
          <div className="grid gap-4 sm:grid-cols-2">
            <div
              className="rounded-card border-2 border-emerald-500/50 bg-success-surface p-5"
              data-testid="factual-score-card"
            >
              <p className="text-sm font-bold text-success-ink">
                {t("memoryGame.factualScoreAccurateLabel")}
              </p>
              <div className="mt-1 flex items-baseline justify-between">
                <span className="text-4xl font-extrabold tabular-nums text-ink">
                  {recallEvaluation.factual_score}/100
                </span>
                {renderStars(
                  recallEvaluation.stars,
                  t("memoryGame.starsAria", { count: recallEvaluation.stars }),
                )}
              </div>
              <p
                className="viread-learning-content mt-2 text-sm font-semibold text-ink"
                dir="ltr"
                lang="vi"
              >
                {adaptTextToTeacherPersona(
                  recallEvaluation.praise_message_vi,
                  teacherPersona.gender,
                )}
              </p>
            </div>

            <div className="flex flex-col justify-between rounded-card border border-border bg-purple/50 p-5">
              <div>
                <p className="text-sm font-bold text-purple-ink">
                  {t("memoryGame.nextStepCreativeLabel")}
                </p>
                <p
                  className="viread-learning-content mt-1 text-body font-bold text-ink"
                  dir="ltr"
                  lang="vi"
                >
                  {adaptTextToTeacherPersona(
                    recallEvaluation.creative_followup_vi,
                    teacherPersona.gender,
                  )}
                </p>
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                <Button
                  data-testid="reveal-play-new-btn"
                  fullWidth={false}
                  isLoading={isStarting}
                  onClick={() =>
                    void startNewSession({
                      autoSelect: true,
                      enableAutopilot: true,
                    })
                  }
                  variant="secondary"
                >
                  <RefreshCw aria-hidden="true" className="size-4" />
                  {t("memoryGame.playNewRoundNowButton")}
                </Button>
                <Button
                  data-testid="go-creative-stage-btn"
                  fullWidth={false}
                  onClick={() => {
                    cancelRevealAutopilot();
                    setFocusedObjectId(null);
                    setStage("CREATIVE");
                    if (getEntertainmentPreferences().autopilotEnabled) {
                      startVoiceCapture("CREATIVE", { fromAutopilot: true });
                    }
                  }}
                >
                  <Sparkles aria-hidden="true" className="size-5" />
                  {t("memoryGame.goCreativeButton")}
                </Button>
                {revealAutopilotCountdown !== null ? (
                  <div
                    aria-live="polite"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-extrabold text-emerald-950"
                    data-testid="memory-autopilot-reveal-coach"
                    role="status"
                  >
                    <span>
                      🤖 Tự động sang Vòng 2 sau{" "}
                      <span data-testid="memory-reveal-autopilot-countdown">
                        {revealAutopilotCountdown}
                      </span>
                      s…
                    </span>
                    <button
                      className="cursor-pointer rounded-full bg-white px-2.5 py-1 font-extrabold text-primary underline hover:bg-cream"
                      data-testid="memory-cancel-reveal-autopilot"
                      onClick={cancelRevealAutopilot}
                      type="button"
                    >
                      Dừng tự động
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          {(() => {
            const practicedWords = Array.from(
              new Set([
                ...(recallEvaluation.practiced_difficult_words ?? []),
                ...(recallEvaluation.used_focus_words ?? []),
              ]),
            );
            const focusFeedback = recallEvaluation.focus_word_feedback_vi;
            if (practicedWords.length === 0 && !focusFeedback) return null;
            return (
              <div
                className="flex flex-wrap items-center gap-2 rounded-control border border-emerald-300 bg-success-surface/60 px-4 py-2.5 text-sm font-bold text-success-ink"
                data-testid="reveal-practiced-words"
              >
                {practicedWords.length > 0 ? (
                  <>
                    <span>{t("memoryGame.practicedWordsRevealPrefix")}</span>
                    {practicedWords.map((word) => (
                      <span
                        className="viread-learning-content rounded-full border border-emerald-400/50 bg-white px-2.5 py-0.5 text-xs font-extrabold text-success-ink"
                        dir="ltr"
                        key={word}
                        lang="vi"
                      >
                        {word}
                      </span>
                    ))}
                  </>
                ) : null}
                {focusFeedback ? (
                  <span
                    className="viread-learning-content text-ink"
                    dir="ltr"
                    lang="vi"
                  >
                    {focusFeedback}
                  </span>
                ) : null}
              </div>
            );
          })()}

          {recallEvaluation.support_summary_vi ? (
            <div className="rounded-control border border-border bg-cream px-4 py-2.5 text-sm font-semibold text-muted">
              <span className="viread-learning-content" dir="ltr" lang="vi">
                {adaptTextToTeacherPersona(
                  recallEvaluation.support_summary_vi,
                  teacherPersona.gender,
                )}
              </span>
            </div>
          ) : null}

          <PictureWordGame
            key={session.id}
            cards={session.scene_spec.objects.map((object) => ({
              word: object.focus_word_vi || object.name_vi,
              hint: object.category_vi,
              priority:
                (missedObjectIds.has(object.id) ? 2 : 0) +
                (object.is_focus_word ? 1 : 0),
              illustration: <MemoryWordIllustration object={object} />,
            }))}
            onStart={() => {
              cancelRevealAutopilot();
              stopAllTts();
              setFocusedObjectId(null);
            }}
            onMatch={(word) =>
              setFocusedObjectId(
                session.scene_spec.objects.find(
                  (object) => (object.focus_word_vi || object.name_vi) === word,
                )?.id ?? null,
              )
            }
            onListen={
              calmSound
                ? (word) => {
                    speakVietnamesePrompt(word, { wordSample: true });
                  }
                : undefined
            }
          />
          <MemorySceneCanvas
            focusedObjectId={focusedObjectId}
            matchedObjectIds={matchedObjectIds}
            missedObjectIds={missedObjectIds}
            mode="reveal"
            onSelectObject={(id) => {
              cancelRevealAutopilot();
              setFocusedObjectId((prev) => (prev === id ? null : id));
            }}
            reducedMotion={reducedMotion}
            sceneSpec={session.scene_spec}
            showColorCues={showColorCues}
          />

          {focusedObject ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-amber-400 bg-warning-surface px-4 py-3 text-sm font-bold text-ink"
              data-testid="spotlight-caption"
            >
              <span>
                {t("memoryGame.spotlightLabel")}{" "}
                <strong className="viread-learning-content" dir="ltr" lang="vi">
                  {focusedObject.count > 1 ? `${focusedObject.count} ` : ""}
                  {focusedObject.name_vi}
                </strong>{" "}
                —{" "}
                <span className="viread-learning-content" dir="ltr" lang="vi">
                  {focusedObject.color_vi ? `${focusedObject.color_vi}, ` : ""}
                  {focusedObject.position_zone} ({focusedObject.action_vi})
                </span>
              </span>
              <button
                className="inline-flex min-h-11 items-center px-2 text-xs font-extrabold text-primary underline"
                onClick={() => setFocusedObjectId(null)}
                type="button"
              >
                {t("memoryGame.viewWholeScene")}
              </button>
            </div>
          ) : null}

          {/* Interactive matched & missed fact pills */}
          <div className="grid gap-4 md:grid-cols-2">
            <div className="rounded-card border border-border bg-white p-4">
              <h3 className="mb-3 text-base font-extrabold text-success-ink">
                {t("memoryGame.matchedFactsHeading", {
                  count: matchedFacts.length,
                })}
              </h3>
              {matchedFacts.length === 0 ? (
                <p className="text-sm text-muted">
                  {t("memoryGame.noMatchedFactsHint")}
                </p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {matchedFacts.map((fact) => (
                    <button
                      key={fact.object_id}
                      className={`viread-learning-content min-h-11 rounded-control border px-3 py-2 text-start text-sm font-bold transition-colors ${
                        focusedObjectId === fact.object_id
                          ? "border-emerald-700 bg-emerald-600 text-white"
                          : "border-emerald-300 bg-success-surface text-success-ink hover:bg-emerald-100"
                      }`}
                      data-testid={`matched-fact-${fact.object_id}`}
                      dir="ltr"
                      lang="vi"
                      onClick={() => {
                        cancelRevealAutopilot();
                        setFocusedObjectId(fact.object_id);
                      }}
                      type="button"
                    >
                      ✓ {fact.detail_vi}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="rounded-card border border-border bg-white p-4">
              <h3 className="mb-3 text-base font-extrabold text-warning">
                {t("memoryGame.missedFactsHeading", {
                  count: missedFacts.length,
                })}
              </h3>
              {missedFacts.length === 0 ? (
                <p className="text-sm font-bold text-success-ink">
                  {t("memoryGame.allFactsRemembered")}
                </p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {missedFacts.map((fact) => (
                    <button
                      key={fact.object_id}
                      className={`viread-learning-content min-h-11 rounded-control border px-3 py-2 text-start text-sm font-bold transition-colors ${
                        focusedObjectId === fact.object_id
                          ? "border-amber-700 bg-amber-600 text-white"
                          : "border-amber-300 bg-warning-surface text-warning hover:bg-amber-100"
                      }`}
                      data-testid={`missed-fact-${fact.object_id}`}
                      dir="ltr"
                      lang="vi"
                      onClick={() => {
                        cancelRevealAutopilot();
                        setFocusedObjectId(fact.object_id);
                      }}
                      type="button"
                    >
                      ★ {fact.detail_vi}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* ===================== STAGE D: CREATIVE STORY EXTENSION ===================== */}
      {stage === "CREATIVE" && session ? (
        <div className="flex flex-col gap-5" data-testid="creative-stage">
          <div className="rounded-card border-2 border-purple-ink/25 bg-purple/60 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-sm font-extrabold text-purple-ink">
                  {t("memoryGame.creativeStageBadge")}
                </p>
                <h2 className="mt-1 text-2xl font-extrabold text-ink">
                  {t("memoryGame.creativeStageTitle")}
                </h2>
                <p
                  className="viread-learning-content mt-1 text-body text-muted"
                  dir="ltr"
                  lang="vi"
                >
                  {adaptTextToTeacherPersona(
                    session.scene_spec.creative_prompt_vi,
                    teacherPersona.gender,
                  )}
                </p>
              </div>
              <Button
                disabled={!calmSound}
                fullWidth={false}
                onClick={() =>
                  isSpeakingPrompt
                    ? stopAllTts()
                    : speakVietnamesePrompt(
                        `${t("memoryGame.creativeStageTitle")} ${session.scene_spec.creative_prompt_vi}`,
                      )
                }
                size="compact"
                variant="quiet"
              >
                {isSpeakingPrompt ? (
                  <VolumeX aria-hidden="true" className="size-4" />
                ) : (
                  <Volume2 aria-hidden="true" className="size-4" />
                )}
                {isSpeakingPrompt
                  ? t("memoryGame.stopAudio")
                  : t("memoryGame.listenQuestion")}
              </Button>
            </div>
          </div>

          <MemorySceneCanvas
            matchedObjectIds={matchedObjectIds}
            missedObjectIds={missedObjectIds}
            mode="reveal"
            reducedMotion={reducedMotion}
            sceneSpec={session.scene_spec}
            showColorCues={showColorCues}
          />

          <div className="flex flex-col gap-3 rounded-card border border-border bg-white p-5">
            <div
              ref={recordingControlsRef}
              className="flex scroll-mt-24 scroll-mb-[min(55svh,24rem)] flex-wrap items-center justify-between gap-2"
            >
              <label
                className="text-lg font-extrabold text-ink"
                htmlFor="memory-creative-input"
              >
                {t("memoryGame.creativeTextareaLabel")}
              </label>
              <Button
                data-testid="creative-voice-btn"
                disabled={isTranscribingVoice}
                fullWidth={false}
                onClick={() => startVoiceCapture("CREATIVE")}
                size="compact"
                variant={
                  isListeningVoice && voiceTarget === "CREATIVE"
                    ? "destructive"
                    : "secondary"
                }
              >
                {isListeningVoice && voiceTarget === "CREATIVE" ? (
                  <>
                    <MicOff aria-hidden="true" className="size-4" />
                    {t("memoryGame.stopVoiceButton")}
                  </>
                ) : (
                  <>
                    <Mic aria-hidden="true" className="size-4" />
                    {t("memoryGame.speakCreativeButton")}
                  </>
                )}
              </Button>
            </div>

            {isListeningVoice && recorder.isRecording ? (
              <ActivityMicMeter
                audioLevel={recorder.audioLevel}
                isSpeaking={recorder.isSpeaking}
              />
            ) : null}

            {creativePracticeWords.length > 0 ? (
              <div
                className="flex flex-col gap-2 rounded-control border-2 border-amber-300 bg-gradient-to-r from-amber-50 via-white to-purple/40 px-4 py-3"
                data-testid="memory-ephemeral-focus-bar"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-extrabold text-amber-950">
                    {t("memoryGame.ephemeralFocusBarTitle")}
                  </span>
                  <span className="text-xs font-semibold text-muted">
                    {t("memoryGame.ephemeralFocusBarHint")}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {creativePracticeWords.map((word) => {
                    const matched = matchesCreativeDraft(word);
                    return (
                      <button
                        className={cn(
                          "viread-learning-content inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 py-1 text-sm font-extrabold transition",
                          matched
                            ? "border-emerald-400 bg-emerald-50 text-emerald-950"
                            : "border-amber-300 bg-white text-amber-950 hover:bg-amber-100",
                        )}
                        data-word-matched={matched}
                        data-testid={`memory-ephemeral-word-${word}`}
                        dir="ltr"
                        key={word}
                        lang="vi"
                        disabled={
                          !calmSound || isSubmitting || isTranscribingVoice
                        }
                        onClick={() =>
                          speakVietnamesePrompt(word, {
                            wordSample: true,
                            ephemeral: true,
                          })
                        }
                        type="button"
                      >
                        {matched ? (
                          <CheckCircle2 aria-hidden="true" className="size-4" />
                        ) : (
                          <Volume2
                            aria-hidden="true"
                            className="size-3.5 text-amber-700"
                          />
                        )}
                        ⭐ {word}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {creativeMagicWords.length > 0 ? (
              <div
                className="flex flex-wrap items-center gap-2 rounded-control border border-amber-200 bg-amber-50/75 px-3.5 py-2.5"
                data-testid="memory-creative-focus-words"
              >
                <span className="text-xs font-extrabold text-amber-900">
                  ⭐{" "}
                  {t(
                    "memoryGame.magicFocusWordsLabel",
                    undefined,
                    "Từ khóa phép thuật bé đang luyện:",
                  )}
                </span>
                {creativeMagicWords.map((word) => {
                  const matched = matchesCreativeDraft(word);
                  return (
                    <button
                      className={cn(
                        "viread-learning-content inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 py-1 text-sm font-extrabold transition",
                        matched
                          ? "border-emerald-400 bg-emerald-50 text-emerald-950"
                          : "border-amber-300 bg-white text-amber-950 hover:bg-amber-100",
                      )}
                      disabled={
                        !calmSound ||
                        isSubmitting ||
                        isListeningVoice ||
                        isTranscribingVoice
                      }
                      data-word-matched={matched}
                      dir="ltr"
                      key={word}
                      lang="vi"
                      onClick={() =>
                        speakVietnamesePrompt(word, { wordSample: true })
                      }
                      type="button"
                    >
                      {matched ? (
                        <CheckCircle2 aria-hidden="true" className="size-4" />
                      ) : (
                        <Volume2 aria-hidden="true" className="size-4" />
                      )}
                      {word}
                    </button>
                  );
                })}
              </div>
            ) : null}

            {autoSubmitStage === "CREATIVE" && !isSubmitting ? (
              <div
                aria-live="polite"
                className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-emerald-300 bg-emerald-50 px-4 py-2.5"
                data-testid="memory-autosubmit-banner"
                role="status"
              >
                <p className="text-sm font-extrabold text-emerald-950">
                  {t(
                    "memoryGame.autoSubmittingCreative",
                    undefined,
                    "Đang tự động gửi câu chuyện sáng tạo của bé…",
                  )}
                </p>
                <Button
                  fullWidth={false}
                  onClick={cancelAutoSubmit}
                  size="compact"
                  variant="secondary"
                >
                  {t("memoryGame.editBeforeSubmit", undefined, "Sửa lại")}
                </Button>
              </div>
            ) : null}

            {voiceNotice || isTranscribingVoice ? (
              <p className="text-sm font-semibold text-primary" role="status">
                {isTranscribingVoice
                  ? tCommon("aiProgress.transcribing")
                  : voiceNotice}
              </p>
            ) : null}

            <StoryStarters
              draft={creativeText}
              disabled={isSubmitting || isListeningVoice || isTranscribingVoice}
              onChange={(next) => {
                cancelVoiceForTextEntry();
                creativeTextRef.current = next;
                setCreativeText(next);
                setCreativeInputMode("TEXT");
                creativeInputRef.current?.focus();
              }}
            />
            <textarea
              ref={creativeInputRef}
              maxLength={2000}
              className="viread-learning-content min-h-32 w-full rounded-control border border-border bg-cream p-3.5 text-body text-ink focus:border-primary focus:outline-none"
              data-testid="creative-textarea"
              dir="ltr"
              id="memory-creative-input"
              lang="vi"
              onChange={(e) => {
                cancelVoiceForTextEntry();
                creativeTextRef.current = e.target.value;
                setCreativeText(e.target.value);
                setCreativeInputMode("TEXT");
              }}
              placeholder={t("memoryGame.creativePlaceholder")}
              value={creativeText}
            />

            <div className="flex flex-col-reverse gap-2.5 sm:flex-row sm:justify-between sm:gap-3">
              <Button
                fullWidth={isMobile}
                onClick={() => {
                  cancelAutoSubmit();
                  stopMicCapture();
                  stopAllTts();
                  setStage("REVEAL");
                }}
                size="compact"
                variant="quiet"
              >
                {t("memoryGame.backToRevealButton")}
              </Button>
              <Button
                data-testid="submit-creative-btn"
                disabled={
                  isTranscribingVoice ||
                  (!isListeningVoice && endsInStoryStarter(creativeText))
                }
                fullWidth={isMobile}
                isLoading={isSubmitting}
                onClick={() => void handleSubmitCreative()}
              >
                <Sparkles aria-hidden="true" className="size-5" />
                {t("memoryGame.submitCreativeButton")}
              </Button>
            </div>
            {isSubmitting ? (
              <AiProgressBar
                active
                label={
                  submitProgress.stageLabel ??
                  tCommon("aiProgress.evaluatingAnswer")
                }
                percent={submitProgress.percent}
                size="compact"
                testId="memory-game-creative-evaluating-progress"
              />
            ) : null}
          </div>
        </div>
      ) : null}

      {/* ===================== STAGE F: WARM DUAL-TRACK FEEDBACK ===================== */}
      {stage === "SUMMARY" && session ? (
        <div className="flex flex-col gap-5" data-testid="summary-stage">
          <div className="rounded-card border border-border bg-cream p-6 text-center">
            <div className="mb-2 flex justify-center">
              {renderStars(
                session.stars,
                t("memoryGame.starsAria", { count: session.stars }),
              )}
            </div>
            <h2 className="text-3xl font-extrabold text-ink">
              {t("memoryGame.summaryPraiseTitle", { alias: child.alias })}
            </h2>
            <p
              className="viread-learning-content mt-2 text-body font-semibold text-muted"
              dir="ltr"
              lang="vi"
            >
              {adaptTextToTeacherPersona(
                creativeEvaluation?.praise_message_vi ??
                  recallEvaluation?.praise_message_vi ??
                  "",
                teacherPersona.gender,
              )}
            </p>
          </div>

          {/* SEPARATE DUAL-TRACK SCORE CARDS */}
          <div className="grid gap-4 sm:grid-cols-2">
            <div
              className="flex flex-col gap-2 rounded-card border-2 border-emerald-500/50 bg-success-surface p-5"
              data-testid="factual-score-card"
            >
              <span className="text-sm font-extrabold uppercase tracking-wide text-success-ink">
                {t("memoryGame.factualScoreTitle")}
              </span>
              <span
                className="text-4xl font-extrabold tabular-nums text-ink"
                data-testid="factual-score-value"
              >
                {displayFactualScore}/100
              </span>
              <p className="text-sm text-ink">
                {recallEvaluation?.praise_message_vi ? (
                  <span className="viread-learning-content" dir="ltr" lang="vi">
                    {adaptTextToTeacherPersona(
                      recallEvaluation.praise_message_vi,
                      teacherPersona.gender,
                    )}
                  </span>
                ) : (
                  t("memoryGame.factualDefaultPraise")
                )}
              </p>
            </div>

            <div
              className="flex flex-col gap-2 rounded-card border-2 border-purple-500/40 bg-purple p-5"
              data-testid="creative-score-card"
            >
              <span className="text-sm font-extrabold uppercase tracking-wide text-purple-ink">
                {t("memoryGame.creativeScoreTitle")}
              </span>
              <span
                className="text-4xl font-extrabold tabular-nums text-ink"
                data-testid="creative-score-value"
              >
                {displayCreativeScore}/100
              </span>
              <p className="text-sm text-ink">
                {creativeEvaluation?.story_praise_vi ? (
                  <span className="viread-learning-content" dir="ltr" lang="vi">
                    {adaptTextToTeacherPersona(
                      creativeEvaluation.story_praise_vi,
                      teacherPersona.gender,
                    )}
                  </span>
                ) : (
                  adaptTextToTeacherPersona(
                    t("memoryGame.creativeDefaultPraise"),
                    teacherPersona.gender,
                  )
                )}
              </p>
            </div>
          </div>

          {creativeEvaluation?.creative_highlights &&
          creativeEvaluation.creative_highlights.length > 0 ? (
            <div className="rounded-card border border-border bg-white p-5">
              <h3 className="mb-2 text-lg font-extrabold text-purple-ink">
                {adaptTextToTeacherPersona(
                  t("memoryGame.creativeHighlightsHeading"),
                  teacherPersona.gender,
                )}
              </h3>
              <ul className="list-disc space-y-1.5 ps-5 text-body text-ink">
                {creativeEvaluation.creative_highlights.map((item) => (
                  <li
                    className="viread-learning-content"
                    dir="ltr"
                    key={item}
                    lang="vi"
                  >
                    {item}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {(creativeEvaluation?.support_summary_vi ??
          recallEvaluation?.support_summary_vi) ? (
            <div className="rounded-control border border-border bg-cream px-4 py-3 text-sm font-semibold text-muted">
              <span className="viread-learning-content" dir="ltr" lang="vi">
                {adaptTextToTeacherPersona(
                  (creativeEvaluation?.support_summary_vi ??
                    recallEvaluation?.support_summary_vi)!,
                  teacherPersona.gender,
                )}
              </span>
            </div>
          ) : null}

          <MemorySceneCanvas
            focusedObjectId={focusedObjectId}
            matchedObjectIds={matchedObjectIds}
            missedObjectIds={missedObjectIds}
            mode="reveal"
            onSelectObject={(id) =>
              setFocusedObjectId((prev) => (prev === id ? null : id))
            }
            reducedMotion={reducedMotion}
            sceneSpec={session.scene_spec}
            showColorCues={showColorCues}
          />

          <div className="flex flex-wrap justify-center gap-3">
            <Button
              data-testid="summary-play-new-btn"
              fullWidth={false}
              isLoading={isStarting}
              onClick={() =>
                void startNewSession({
                  autoSelect: true,
                  enableAutopilot: true,
                })
              }
            >
              <Sparkles aria-hidden="true" className="size-4" />
              {t("memoryGame.playNewRoundNowButton")}
            </Button>
            <Button
              data-testid="play-again-btn"
              fullWidth={false}
              onClick={resetToSetup}
              variant="secondary"
            >
              <RefreshCw aria-hidden="true" className="size-4" />
              {t("memoryGame.playAgainButton")}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
