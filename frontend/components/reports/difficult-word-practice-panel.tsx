"use client";

import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  LoaderCircle,
  Mic,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
  Square,
  Volume2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/common/button";
import { PaginationBar } from "@/components/common/pagination-bar";
import { StatusMessage } from "@/components/common/status-message";
import { RegionalPhoneticProfileCard } from "@/components/profiles/regional-phonetic-profile-card";
import { PhonicsLessonCard } from "@/components/reading/phonics-lesson-card";
import { ReadingVoiceSettings } from "@/components/reading/reading-voice-settings";
import { VoiceEngineBadge } from "@/components/reading/voice-engine-badge";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { useReportServices } from "@/hooks/use-report-services";
import { useSpeechPlayer } from "@/hooks/use-speech-player";
import { useSpeechRecorder } from "@/hooks/use-speech-recorder";
import { useTeacherPersona } from "@/hooks/use-teacher-persona";
import { useRecordingPlayback } from "@/hooks/use-recording-playback";
import { createSpeechService } from "@/lib/api/speech-service";
import { translateMessage } from "@/lib/i18n/formatter";
import { normalizeLocale, type SupportedLocale } from "@/lib/i18n/locales";
import { readLocaleCookie } from "@/lib/i18n/persistence";
import { getCachedLocaleMessages } from "@/messages/loader";
import { useRegionalDialectTranslations } from "@/messages/features/regional_dialect";
import { viMessages } from "@/messages/vi";
import { prepareShortWordAudio } from "@/lib/reading/short-word-audio";
import { isUnstablePracticeWord } from "@/lib/reading/practice-word-stability";
import { withRequestDeadline } from "@/lib/api/request-deadline";
import { playWithFirstAudioDeadline } from "@/lib/reading/first-audio-deadline";
import { REPORT_TIMEZONE } from "@/lib/utils/report-state";
import {
  BrowserTranscriptCollector,
  type SegmentResultMeta,
} from "@/lib/reading/browser-transcript-collector";
import {
  detectBrowserWasmSttSupport,
  getBrowserWasmSttClient,
} from "@/lib/reading/browser-wasm-stt";
import { EchoGuard } from "@/lib/reading/echo-guard";
import {
  LocalSegmentSpeechRecognition,
  isInjectedTestSpeechRecognition,
  resolveLocalFirstSpeechRecognitionConstructor,
  shouldPreferAndroidNativeStt,
} from "@/lib/reading/local-segment-speech-recognition";
import {
  getAndroidSpeechCapabilities,
  isAndroidNativeSpeechAvailable,
} from "@/lib/reading/native-speech-bridge";
import {
  fetchVoiceEngineHealth,
  getVoiceEngineHealthForRouting,
  isPermanentlyHostedLocalUnconfigured,
  recordSttEngineUsage,
} from "@/lib/reading/voice-engine-status";
import {
  awaitSttReadyBeforeListening,
  preloadReadingVoiceEngines,
  shouldPreferWarmWasmBatchStt,
} from "@/lib/reading/voice-preloader";
import {
  buildPhonicsLesson,
  evaluatePostPhonicsAttempt,
  type ReadingWordMasteryOutcome,
  type SupportedPhonicsLessonPlan,
} from "@/lib/reading/phonics-lesson";
import { hasUsableBrowserConfidence } from "@/lib/reading/recognition-evidence";
import {
  getEffectiveTeacherPersona,
  getVoicePolicyPreferences,
  lockSessionVoice,
  releaseSessionVoiceLock,
} from "@/lib/reading/session-voice-lock";
import { parseVoiceIntent } from "@/lib/reading/voice-intent";
import { adaptTextToTeacherPersona } from "@/lib/reading/voice-persona";
import {
  isAssistantPromptBleed,
  shortWordContext,
  stripNonSpeechAnnotations,
} from "@/lib/reading/retry-word-recognition";
import {
  normalizeVietnameseWord,
  tokenizeVietnameseText,
} from "@/lib/reading/vietnamese-text";
import {
  isReplaySampleRequest,
  isSpellingHelpRequest,
  isWordHelpRequest,
  planWordSupport,
  type WordSupportReason,
} from "@/lib/reading/word-help";
import {
  SHORT_WORD_CAPTURE_CONFIG,
  PHRASE_CAPTURE_CONFIG,
  VOICE_PROMPTS,
  classifyShortWordFailureLabel,
  hasShortWordSpeechActivity,
  shouldAutoStopShortWordCapture,
  type ShortWordFailureLabel,
  type WordPracticeState,
} from "@/lib/reading/word-practice-engine";
import type { ChildProfileDTO } from "@/types/child";
import type {
  DifficultWordAssessmentStatus,
  DifficultWordDTO,
  DifficultWordPracticeAttemptDTO,
  DifficultWordPracticeHistoryItemDTO,
  DifficultWordPracticeStatus,
} from "@/types/reports";

interface BrowserSpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives?: number;
  onresult: ((event: BrowserSpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(track?: MediaStreamTrack): void;
  stop(): void;
  abort?(): void;
}

interface BrowserSpeechRecognitionEventLike {
  readonly resultIndex: number;
  readonly results: ArrayLike<{
    readonly isFinal: boolean;
    readonly onsetAt?: number | null;
    readonly 0?: { readonly transcript?: string; readonly confidence?: number };
  }>;
}

type SpeechRecognitionConstructor = new () => BrowserSpeechRecognitionLike;

interface WindowWithSpeechRecognition {
  SpeechRecognition?: SpeechRecognitionConstructor;
  webkitSpeechRecognition?: SpeechRecognitionConstructor;
}

interface CapturedAttemptPayload {
  readonly requestId: string;
  readonly correctOutcome: ReadingWordMasteryOutcome;
  readonly assisted: boolean;
  readonly audioBlob?: Blob | null;
  readonly durationMs: number;
  readonly audioQualityStatus: string | undefined;
  readonly browserTranscript: string | null;
  readonly browserConfidence: number | null;
}

type PreparedShortWordLike =
  | (Blob & { readonly pcm16k?: Float32Array | null })
  | { readonly blob: Blob; readonly pcm16k?: Float32Array | null };

function unpackPreparedShortWordAudio(
  prepared: PreparedShortWordLike | null,
): { readonly blob: Blob; readonly pcm16k: Float32Array | null } | null {
  if (!prepared) return null;
  if (prepared instanceof Blob) {
    return {
      blob: prepared,
      pcm16k: prepared.pcm16k ?? null,
    };
  }
  return {
    blob: prepared.blob,
    pcm16k: prepared.pcm16k ?? null,
  };
}

function hasTargetTokenSequence(
  spokenTokens: readonly string[],
  expectedTokens: readonly string[],
): boolean {
  if (
    expectedTokens.length === 0 ||
    spokenTokens.length < expectedTokens.length
  ) {
    return false;
  }
  for (let i = 0; i <= spokenTokens.length - expectedTokens.length; i += 1) {
    let matched = true;
    for (let j = 0; j < expectedTokens.length; j += 1) {
      if (spokenTokens[i + j] !== expectedTokens[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

function isBackendSttHealthyForPractice(): boolean {
  const routingHealth = getVoiceEngineHealthForRouting();
  if (!routingHealth) return false;
  if (routingHealth.local.available && routingHealth.local.stt_ready) {
    return true;
  }
  const policy = getVoicePolicyPreferences();
  const allowCloud =
    policy.providerMode === "local_with_google_fallback" &&
    policy.allowGoogleSttFallback;
  if (!allowCloud) return false;
  return Boolean(
    (routingHealth.google.stt_configured &&
      !routingHealth.google.stt_cooldown) ||
    (routingHealth.elevenlabs?.stt_configured &&
      !routingHealth.elevenlabs?.stt_cooldown),
  );
}

const PRACTICE_STATUS_KEYS: Record<DifficultWordPracticeStatus, string> = {
  NOT_PRACTICED: "practice.statusNotPracticed",
  IN_PROGRESS: "practice.statusInProgress",
  NEEDS_MORE_PRACTICE: "practice.statusNeedsMore",
  COMPLETED: "practice.statusCompleted",
};

const PRACTICE_STATUS_CLASSES: Record<DifficultWordPracticeStatus, string> = {
  NOT_PRACTICED: "border-red-200 bg-red-50 text-red-900",
  IN_PROGRESS: "border-amber-200 bg-amber-50 text-amber-900",
  NEEDS_MORE_PRACTICE: "border-red-200 bg-red-50 text-red-900",
  COMPLETED: "border-emerald-300 bg-emerald-50 text-emerald-900",
};

const ASSESSMENT_LABEL_KEYS: Record<DifficultWordAssessmentStatus, string> = {
  CORRECT: "practice.assessmentCorrect",
  INCORRECT: "practice.assessmentIncorrect",
  UNCERTAIN: "practice.assessmentUncertain",
  NO_CLEAR_AUDIO: "practice.assessmentNoClearAudio",
  ENGINE_ERROR: "practice.assessmentEngineError",
};

// A busy device is a UI retry state, never an assessment of the child's speech.
type PracticeFailureLabel = ShortWordFailureLabel | "Máy đang bận";
const FAILURE_LABEL_KEYS: Record<PracticeFailureLabel, string> = {
  "Đọc sai": "practice.stageRetry",
  "Nghe chưa rõ": "practice.assessmentUncertain",
  "Chưa nghe thấy": "practice.assessmentNoClearAudio",
  "Máy đang bận": "practice.assessmentEngineError",
};

const EVALUATION_TIMEOUT_MS = 13_000;
const STT_WARMUP_WAIT_CAP_MS = 1_500;
const WASM_INIT_TIMEOUT_MS = 4_000;
// On a device-only route the first model load can outlast the short server
// fallback budget. Wait for this recording instead of starting a second take.
const DEVICE_ONLY_INIT_TIMEOUT_MS = 30_000;
const WASM_DECODE_TIMEOUT_MS = 8_000;

// A saved result belongs to the reading, even when a later hint or praise
// is stopped, finishes or cannot play. Only a new take should clear success.
function audioTransition(next: WordPracticeState) {
  return (current: WordPracticeState): WordPracticeState =>
    current === "SUCCESS" ? current : next;
}

function resolvePracticeLocale(): SupportedLocale {
  if (typeof document !== "undefined") {
    const cookieLocale = readLocaleCookie();
    if (cookieLocale) return cookieLocale;
    const htmlLang = normalizeLocale(document.documentElement.lang);
    if (htmlLang) return htmlLang;
  }
  return "vi";
}

function createRequestUuid(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `00000000-0000-4000-8000-${Date.now().toString(16).padStart(12, "0").slice(-12)}`;
}

function mapMicrophoneErrorMessage(error: unknown): string {
  const locale = resolvePracticeLocale();
  const activeMessages = getCachedLocaleMessages(locale) ?? viMessages;
  const translateMic = (key: string) =>
    translateMessage(
      activeMessages,
      viMessages,
      locale,
      `difficultWords.practice.${key}`,
    );
  const errObj =
    typeof error === "object" && error !== null
      ? (error as { name?: unknown; message?: unknown })
      : null;
  const name = typeof errObj?.name === "string" ? errObj.name : "";
  const message =
    typeof errObj?.message === "string" ? errObj.message.toLowerCase() : "";
  if (
    name === "NotAllowedError" ||
    name === "PermissionDeniedError" ||
    message.includes("denied") ||
    message.includes("permission")
  ) {
    return translateMic("micPermissionError");
  }
  if (name === "NotFoundError" || message.includes("device not found")) {
    return translateMic("micNotFoundError");
  }
  if (message.includes("not supported")) {
    return translateMic("micUnsupportedError");
  }
  return translateMic("micGenericError");
}

interface DifficultWordPracticePanelProps {
  readonly autoStart?: boolean;
  readonly contextPhrase?: string | null;
  readonly visitedWords?: readonly string[];
  readonly child: ChildProfileDTO;
  readonly word: DifficultWordDTO;
  readonly words: readonly DifficultWordDTO[];
  readonly onSelectWord: (
    normalizedWord: string,
    options?: { readonly autoStart?: boolean },
  ) => void;
  readonly onClose: () => void;
  readonly onAttemptCompleted?: (
    attempt: DifficultWordPracticeAttemptDTO,
  ) => void;
  readonly onProgressSaved: () => Promise<void> | void;
}

export function DifficultWordPracticePanel({
  autoStart = false,
  contextPhrase: explicitContextPhrase,
  visitedWords,
  child,
  word,
  words,
  onSelectWord,
  onClose,
  onAttemptCompleted,
  onProgressSaved,
}: DifficultWordPracticePanelProps) {
  const { formatDateTime } = useI18n();
  const t = useTranslations("difficultWords");
  const tDialect = useRegionalDialectTranslations();
  const { difficultWordService } = useReportServices();
  const teacherPersona = useTeacherPersona();
  const speechService = useMemo(() => createSpeechService(), []);
  const speechPlayer = useSpeechPlayer();
  const matchesRecentPlayback = speechPlayer.matchesRecentPlayback;
  const echoGuard = useMemo(() => new EchoGuard(), []);
  const practiceSessionLockId = `practice_${child.id}`;

  const [flowState, setFlowState] = useState<WordPracticeState>("IDLE");
  const [phraseTurn, setPhraseTurn] = useState(false);
  const [sampleError, setSampleError] = useState<string | null>(null);
  const [coachCue, setCoachCue] = useState<string | null>(null);
  const [micError, setMicError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [evaluationDurationMs, setEvaluationDurationMs] = useState<
    number | null
  >(null);
  const {
    playing: isPlayingSelf,
    error: playbackError,
    stop: stopSelfPlayback,
    toggle: toggleSelfPlayback,
  } = useRecordingPlayback();
  const [liveTranscript, setLiveTranscript] = useState<string | null>(null);
  const [latestResult, setLatestResult] =
    useState<DifficultWordPracticeAttemptDTO | null>(null);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyStorageReady, setHistoryStorageReady] = useState(true);
  const [historyItems, setHistoryItems] = useState<
    readonly DifficultWordPracticeHistoryItemDTO[]
  >([]);
  const [historyPage, setHistoryPage] = useState(1);
  const HISTORY_PAGE_SIZE = 5;
  const [pendingSavePayload, setPendingSavePayload] =
    useState<CapturedAttemptPayload | null>(null);
  const [retryLoopPaused, setRetryLoopPaused] = useState(false);
  const [failureLabel, setFailureLabel] = useState<PracticeFailureLabel | null>(
    null,
  );
  const [activePhonicsStep, setActivePhonicsStep] = useState<number | null>(
    null,
  );
  const [activePhonicsUnit, setActivePhonicsUnit] = useState<number | null>(
    null,
  );
  const [isPlayingPhonics, setIsPlayingPhonics] = useState(false);
  const [masteryOutcome, setMasteryOutcome] =
    useState<ReadingWordMasteryOutcome | null>(null);
  const isEvaluatingPronunciation =
    flowState === "EVALUATING" || flowState === "SAVING";

  const mountedRef = useRef(true);
  const flowGenerationRef = useRef(0);
  const manualSampleGenerationRef = useRef<number | null>(null);
  const playbackSeqRef = useRef(0);
  const usingAndroidNativeSttRef = useRef(false);
  const pollTimeoutRef = useRef<number | null>(null);
  const autoAdvanceTimerRef = useRef<number | null>(null);
  const captureStartedAtRef = useRef(0);
  const speechObservedRef = useRef(false);
  const browserPulseRef = useRef(false);
  const silenceStartedAtRef = useRef<number | null>(null);
  const browserCollectorRef = useRef(new BrowserTranscriptCollector());
  const browserBestConfRef = useRef<number | null>(null);
  const recognitionRef = useRef<BrowserSpeechRecognitionLike | null>(null);
  const stopCaptureLockRef = useRef(false);
  const stopCaptureTokenRef = useRef(0);
  const sttWarmupAttemptedRef = useRef(false);
  const lastKnownPracticeStatusRef = useRef<DifficultWordPracticeStatus>(
    word.practice_status ?? "NOT_PRACTICED",
  );
  const seenAttemptIdsRef = useRef(new Set<string>());
  const incorrectCountRef = useRef(0);
  // A fresh listening window resets the streak, not the child's earlier effort.
  const hadClearRetryRef = useRef(false);
  const phraseTurnRef = useRef(false);
  const silenceStreakRef = useRef(0);
  const helpRoundsRef = useRef(0);
  const usedHintRef = useRef(false);
  const usedPhonicsRef = useRef(false);
  const micPreparedRef = useRef(false);
  const evaluationRef = useRef<AbortController | null>(null);
  const wordCardRef = useRef<HTMLDivElement | null>(null);
  const practiceActionsRef = useRef<HTMLDivElement | null>(null);
  const phonicsCardRef = useRef<HTMLDivElement | null>(null);
  const captureTurnRef = useRef<(generation: number) => Promise<void>>(
    async () => undefined,
  );
  const cleanupRef = useRef<() => void>(() => undefined);
  const didAutoStartRef = useRef(false);

  const speechRecorder = useSpeechRecorder((error) => {
    if (mountedRef.current) {
      setMicError(mapMicrophoneErrorMessage(error));
    }
  });

  const primarySource = word.sources?.[0];
  // API trả CATALOG, một số bản lưu cũ dùng PUBLIC_CATALOG. Thiếu phạm vi
  // thì không gửi câu trích đi tra nghĩa hoặc ghi âm thanh vào bộ nhớ chung.
  const isPublicBookSource =
    !primarySource?.is_private_book &&
    (primarySource?.visibility_scope === "CATALOG" ||
      primarySource?.visibility_scope === "PUBLIC_CATALOG");
  const isPrivateBookSource =
    primarySource?.visibility_scope === "PARENT_PRIVATE" ||
    Boolean(primarySource?.is_private_book) ||
    Boolean(primarySource?.book_id && !isPublicBookSource);
  const rawContextPhrase =
    explicitContextPhrase ?? primarySource?.context_phrase ?? null;
  const contextPhrase = shortWordContext(word.display_text, rawContextPhrase);
  const excerpt = rawContextPhrase?.normalize("NFC").trim() || null;
  const glossaryContext =
    isPublicBookSource && excerpt
      ? excerpt.length <= 300
        ? excerpt
        : contextPhrase && contextPhrase.length <= 300
          ? contextPhrase
          : null
      : null;
  // The child can only hear locally validated syllables. A generated reply
  // could never make an unsupported spelling valid, so do not send the word
  // or its page to a provider just because a practice card opened.
  const phonicsLesson = useMemo(() => {
    const targetLesson = buildPhonicsLesson(word.display_text);
    if (!targetLesson.supported) return targetLesson;
    // Khi bé đọc lại, lời nhắc chỉ dài tối đa ba tiếng. Riêng bước ghép
    // cuối bài nên đọc trọn câu ngắn, ví dụ “Hai mươi mốt bông hoa”.
    // Máy chủ lấy tối đa ba tiếng mỗi bên và cắt ở 120 ký tự. Dấu lửng,
    // nhiều câu hoặc chữ hoa sau chữ thường có thể báo hiệu OCR ghép câu.
    const completePhrase =
      excerpt &&
      excerpt.length < 120 &&
      /^[^.!?…;\r\n]+[.!?]?$/u.test(excerpt) &&
      !/\p{Ll}\s+\p{Lu}/u.test(excerpt)
        ? excerpt
        : null;
    const target = normalizeVietnameseWord(word.display_text);
    for (const phrase of [completePhrase, contextPhrase]) {
      if (!phrase) continue;
      const tokens = tokenizeVietnameseText(phrase);
      const focusSyllableIndex = tokens.indexOf(target);
      if (focusSyllableIndex < 0 || tokens.length < 2 || tokens.length > 7)
        continue;
      const lesson = buildPhonicsLesson(phrase, { focusSyllableIndex });
      if (lesson.supported && lesson.focusSyllable === target) return lesson;
    }
    // Từ nhiều tiếng có bài đánh vần riêng nên giữ nguyên cả từ.
    return targetLesson;
  }, [contextPhrase, excerpt, word.display_text]);
  const canPlayTarget =
    phonicsLesson.supported || phonicsLesson.canPlayWholeWord;
  const corePhonicsLesson = useMemo<SupportedPhonicsLessonPlan | null>(() => {
    if (!phonicsLesson.supported) return null;
    const coreSteps = phonicsLesson.steps.filter(
      (s) => s.kind !== "context_phrase",
    );
    if (!coreSteps.length || coreSteps.length === phonicsLesson.steps.length) {
      return phonicsLesson;
    }
    return { ...phonicsLesson, steps: coreSteps };
  }, [phonicsLesson]);
  const wordIndexInQueue = useMemo(
    () =>
      words.findIndex((item) => item.normalized_word === word.normalized_word),
    [word.normalized_word, words],
  );

  const nextWordTarget = useMemo(() => {
    const serverNext = latestResult?.next_recommended_word;
    if (serverNext) {
      const found = words.find((item) => item.normalized_word === serverNext);
      if (found) return found;
    }
    const incompleteOther = words.find(
      (item) =>
        item.normalized_word !== word.normalized_word &&
        item.practice_status !== "COMPLETED",
    );
    if (incompleteOther) return incompleteOther;
    return (
      words.find((item) => item.normalized_word !== word.normalized_word) ??
      null
    );
  }, [latestResult?.next_recommended_word, word.normalized_word, words]);

  const effectiveStatus: DifficultWordPracticeStatus =
    latestResult?.word_progress.practice_status ??
    word.practice_status ??
    "NOT_PRACTICED";

  const clearTimers = useCallback(() => {
    if (pollTimeoutRef.current !== null) {
      window.clearTimeout(pollTimeoutRef.current);
      pollTimeoutRef.current = null;
    }
    if (autoAdvanceTimerRef.current !== null) {
      window.clearTimeout(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = null;
    }
  }, []);

  const stopBrowserRecognition = useCallback(() => {
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.stop();
      } catch {
        try {
          rec.abort?.();
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  }, []);

  useEffect(() => {
    lastKnownPracticeStatusRef.current =
      word.practice_status ?? "NOT_PRACTICED";
  }, [word.normalized_word, word.practice_status]);

  // Tải mười lượt gần nhất theo cả hồ sơ và từ. Bỏ
  // phản hồi cũ nếu bé đã chuyển thẻ trong lúc chờ.
  useEffect(() => {
    let active = true;
    difficultWordService
      .getPracticeHistory(child.id, {
        normalizedWord: word.normalized_word,
        limit: 10,
      })
      .then((response) => {
        if (!active) return;
        setHistoryStorageReady(response.storage_ready);
        // This request can finish after the child has already completed a turn.
        // The panel is keyed by child and word. Keep only its newly saved attempts.
        const saved = new Set(seenAttemptIdsRef.current);
        setHistoryItems((prev) => {
          const local = prev.filter((row) => saved.has(row.attempt_id));
          const localIds = new Set(local.map((row) => row.attempt_id));
          return [
            ...local,
            ...response.items.filter((row) => !localIds.has(row.attempt_id)),
          ].slice(0, 10);
        });
      })
      .catch(() => {
        if (!active) return;
        setHistoryStorageReady(false);
      })
      .finally(() => {
        if (active) setHistoryLoading(false);
      });
    return () => {
      active = false;
    };
  }, [child.id, difficultWordService, word.normalized_word]);

  useEffect(() => {
    cleanupRef.current = () => {
      micPreparedRef.current = false;
      evaluationRef.current?.abort();
      evaluationRef.current = null;
      clearTimers();
      stopBrowserRecognition();
      speechPlayer.stop();
      speechRecorder.cancel({ retainStream: false });
      stopSelfPlayback();
    };
  });

  const setSpeechCacheContext = speechPlayer.setCacheContext;
  useEffect(() => {
    setSpeechCacheContext?.({
      bookId: primarySource?.book_id ?? null,
      pageId: primarySource?.page_id ?? null,
      pageRevisionId: primarySource?.page_revision_id ?? null,
      isPrivateBook: isPrivateBookSource,
    });
    return () => {
      setSpeechCacheContext?.(null);
    };
  }, [
    setSpeechCacheContext,
    primarySource?.book_id,
    primarySource?.page_id,
    primarySource?.page_revision_id,
    isPrivateBookSource,
  ]);

  useEffect(() => {
    mountedRef.current = true;
    lockSessionVoice(practiceSessionLockId, { forceUpdate: true });
    if (isAndroidNativeSpeechAvailable()) {
      void getAndroidSpeechCapabilities().catch(() => null);
    }
    if (!getVoiceEngineHealthForRouting()) {
      void fetchVoiceEngineHealth().catch(() => null);
    }
    return () => {
      mountedRef.current = false;
      flowGenerationRef.current += 1;
      cleanupRef.current();
      releaseSessionVoiceLock(practiceSessionLockId);
    };
  }, [practiceSessionLockId]);

  useEffect(() => {
    if (!canPlayTarget) return;
    void preloadReadingVoiceEngines({
      bookId: primarySource?.book_id ?? null,
      pageId: primarySource?.page_id ?? null,
      pageRevisionId: primarySource?.page_revision_id ?? null,
      isPrivateBook: isPrivateBookSource,
      previewWords: [word.display_text],
    });
  }, [
    canPlayTarget,
    isPrivateBookSource,
    primarySource?.book_id,
    primarySource?.page_id,
    primarySource?.page_revision_id,
    word.display_text,
  ]);

  const prefetchPhonics = speechPlayer.prefetchPhonics;
  useEffect(() => {
    if (typeof prefetchPhonics !== "function" || !corePhonicsLesson) return;
    const controller = new AbortController();
    void prefetchPhonics(corePhonicsLesson, {
      bookId: primarySource?.book_id ?? null,
      pageId: primarySource?.page_id ?? null,
      pageRevisionId: primarySource?.page_revision_id ?? null,
      isPrivateBook: isPrivateBookSource,
      cacheScope: isPrivateBookSource ? "PRIVATE" : "COACHING",
      signal: controller.signal,
    });
    return () => {
      controller.abort();
    };
  }, [
    corePhonicsLesson,
    isPrivateBookSource,
    prefetchPhonics,
    primarySource?.book_id,
    primarySource?.page_id,
    primarySource?.page_revision_id,
  ]);

  const pauseAfterPlaybackFailure = useCallback(
    (message: string) => {
      micPreparedRef.current = false;
      speechRecorder.cancel({ retainStream: false });
      speechPlayer.stop();
      setSampleError(message);
      setFlowState(audioTransition("TECHNICAL_ERROR"));
    },
    [speechPlayer, speechRecorder],
  );

  // Once the child has heard part of a hint, stopping it cannot turn the
  // next reading into an independent attempt. A late start from a cancelled
  // turn must not label a new recording. Only a full lesson counts as spelling.
  const onHintStart = useCallback(
    (generation: number, onPlay: () => void) => () => {
      onPlay();
      if (mountedRef.current && generation === flowGenerationRef.current)
        usedHintRef.current = true;
    },
    [],
  );

  const playCue = useCallback(
    async (
      text: string,
      generation: number,
      wordSample = false,
      options?: { readonly preserveBookText?: boolean },
    ) => {
      if (!mountedRef.current || generation !== flowGenerationRef.current)
        return false;
      // Pause recorder nodes before TTS playback so EchoGuard blocks speaker bleed,
      // while retaining the Web MediaStream across cues/retries for 0ms mic reopen
      // (releasing fully only on Android APK where HAL mic forces earpiece routing).
      stopBrowserRecognition();
      speechRecorder.cancel({
        retainStream: !isAndroidNativeSpeechAvailable(),
      });
      const adaptedText =
        wordSample || options?.preserveBookText
          ? text
          : adaptTextToTeacherPersona(
              text,
              getEffectiveTeacherPersona().gender,
            );
      setCoachCue(adaptedText);
      const playbackId = `practice-cue-${(playbackSeqRef.current += 1)}`;
      echoGuard.playbackStarted(playbackId, adaptedText, performance.now());
      try {
        const fromBook = wordSample || options?.preserveBookText;
        await playWithFirstAudioDeadline(
          (onPlay) =>
            fromBook
              ? speechPlayer.play(adaptedText, {
                  wordSample,
                  coaching: !wordSample,
                  bookId: primarySource?.book_id ?? null,
                  pageId: primarySource?.page_id ?? null,
                  pageRevisionId: primarySource?.page_revision_id ?? null,
                  isPrivateBook: isPrivateBookSource,
                  cacheScope: isPrivateBookSource ? "PRIVATE" : "CATALOG",
                  onPlay: onHintStart(generation, onPlay),
                })
              : speechPlayer.play(adaptedText, {
                  coaching: true,
                  isPrivateBook: false,
                  cacheScope: "COACHING",
                  onPlay,
                }),
          () => echoGuard.discardPlayback(playbackId),
        );
      } catch {
        if (!mountedRef.current || generation !== flowGenerationRef.current)
          return false;
        pauseAfterPlaybackFailure(t("practice.sampleErrorGeneric"));
        return false;
      } finally {
        echoGuard.playbackEnded(playbackId, performance.now());
      }
      return mountedRef.current && generation === flowGenerationRef.current;
    },
    [
      echoGuard,
      isPrivateBookSource,
      onHintStart,
      pauseAfterPlaybackFailure,
      primarySource?.book_id,
      primarySource?.page_id,
      primarySource?.page_revision_id,
      speechPlayer,
      speechRecorder,
      stopBrowserRecognition,
      t,
    ],
  );

  const waitForPracticeChoice = useCallback(() => {
    micPreparedRef.current = false;
    stopBrowserRecognition();
    speechRecorder.cancel({ retainStream: false });
    setRetryLoopPaused(true);
    setFlowState("NEEDS_RETRY");
  }, [speechRecorder, stopBrowserRecognition]);

  const runPhonicsGuidance = useCallback(
    async (
      generation: number,
      reopenMicAfter: boolean,
      automatic = false,
      returnPaused = false,
    ) => {
      if (!mountedRef.current || generation !== flowGenerationRef.current)
        return;
      stopBrowserRecognition();
      speechRecorder.cancel({
        retainStream: !isAndroidNativeSpeechAvailable(),
      });
      stopSelfPlayback();
      setSampleError(null);
      setFailureLabel(null);

      if (!phonicsLesson.supported) {
        if (phonicsLesson.canPlayWholeWord) {
          setFlowState(audioTransition("INSTRUCTING"));
          if (!(await playCue(word.display_text, generation, true))) return;
          usedHintRef.current = true;
          if (automatic) helpRoundsRef.current += 1;
          if (
            reopenMicAfter &&
            micPreparedRef.current &&
            mountedRef.current &&
            generation === flowGenerationRef.current
          ) {
            if (
              !automatic &&
              !(await playCue("Đến lượt con. Con đọc lại nhé.", generation))
            )
              return;
            await captureTurnRef.current(generation);
          } else if (
            mountedRef.current &&
            generation === flowGenerationRef.current
          ) {
            setFlowState(
              audioTransition(
                returnPaused
                  ? "PAUSED"
                  : retryLoopPaused
                    ? "NEEDS_RETRY"
                    : "IDLE",
              ),
            );
          }
        } else if (
          mountedRef.current &&
          generation === flowGenerationRef.current
        ) {
          setFlowState(audioTransition("IDLE"));
        }
        return;
      }

      const plan =
        automatic && corePhonicsLesson ? corePhonicsLesson : phonicsLesson;
      setFlowState(audioTransition("INSTRUCTING"));
      setIsPlayingPhonics(true);
      setActivePhonicsStep(null);
      setActivePhonicsUnit(null);
      const phonicsTeacher =
        getEffectiveTeacherPersona().gender === "male" ? "Thầy" : "Cô";
      setCoachCue(
        `${phonicsTeacher} đánh vần từng bước tiếng “${phonicsLesson.focusSyllable}” nhé.`,
      );

      const phonicsPlaybackId = `practice-phonics-${(playbackSeqRef.current += 1)}`;
      echoGuard.playbackStarted(
        phonicsPlaybackId,
        plan.steps.map((s) => s.spokenText).join(" "),
        performance.now(),
      );
      try {
        if (typeof speechPlayer.playPhonicsLesson === "function") {
          await playWithFirstAudioDeadline(
            (onFirstAudio) =>
              speechPlayer.playPhonicsLesson(plan, {
                bookId: primarySource?.book_id ?? null,
                pageId: primarySource?.page_id ?? null,
                pageRevisionId: primarySource?.page_revision_id ?? null,
                isPrivateBook: isPrivateBookSource,
                cacheScope: isPrivateBookSource ? "PRIVATE" : "CATALOG",
                onPlay: onHintStart(generation, onFirstAudio),
                onStepChange: (idx) => {
                  if (
                    mountedRef.current &&
                    generation === flowGenerationRef.current
                  ) {
                    setActivePhonicsStep(idx);
                    setActivePhonicsUnit(null);
                  }
                },
                onUnitChange: (_stepIndex, unitIndex) => {
                  if (
                    mountedRef.current &&
                    generation === flowGenerationRef.current
                  ) {
                    setActivePhonicsUnit(unitIndex);
                  }
                },
              }),
            () => echoGuard.discardPlayback(phonicsPlaybackId),
          );
        } else {
          for (const step of plan.steps) {
            if (!mountedRef.current || generation !== flowGenerationRef.current)
              break;
            setActivePhonicsStep(step.index);
            if (
              !(await playCue(step.spokenText, generation, false, {
                preserveBookText: true,
              }))
            )
              return;
          }
        }
      } catch {
        if (!mountedRef.current || generation !== flowGenerationRef.current)
          return;
        pauseAfterPlaybackFailure(t("practice.phonicsLockedBusy"));
        return;
      } finally {
        echoGuard.playbackEnded(phonicsPlaybackId, performance.now());
        if (mountedRef.current && generation === flowGenerationRef.current) {
          setIsPlayingPhonics(false);
        }
      }

      if (!mountedRef.current || generation !== flowGenerationRef.current)
        return;

      usedPhonicsRef.current = true;
      if (automatic) helpRoundsRef.current += 1;
      if (reopenMicAfter && micPreparedRef.current) {
        if (
          !automatic &&
          !(await playCue("Đến lượt con. Con đọc lại nhé.", generation))
        )
          return;
        await captureTurnRef.current(generation);
      } else {
        setFlowState(
          audioTransition(
            returnPaused ? "PAUSED" : retryLoopPaused ? "NEEDS_RETRY" : "IDLE",
          ),
        );
      }
    },
    [
      corePhonicsLesson,
      retryLoopPaused,
      echoGuard,
      onHintStart,
      pauseAfterPlaybackFailure,
      isPrivateBookSource,
      phonicsLesson,
      playCue,
      primarySource?.book_id,
      primarySource?.page_id,
      primarySource?.page_revision_id,
      speechPlayer,
      speechRecorder,
      stopBrowserRecognition,
      stopSelfPlayback,
      t,
      word.display_text,
    ],
  );

  const scheduleNextWord = useCallback(
    (generation: number, recommended?: string | null): boolean => {
      const currentNormalized = word.normalized_word;
      const eligible = words.filter(
        (item) =>
          item.normalized_word !== currentNormalized &&
          item.practice_status !== "COMPLETED" &&
          !visitedWords?.includes(item.normalized_word),
      );
      const next =
        eligible.find((item) => item.normalized_word === recommended) ??
        eligible[0];
      if (!next) return false;
      autoAdvanceTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current && generation === flowGenerationRef.current) {
          onSelectWord(next.normalized_word, { autoStart: true });
        }
      }, SHORT_WORD_CAPTURE_CONFIG.autoAdvanceCorrectMs);
      return true;
    },
    [onSelectWord, visitedWords, word.normalized_word, words],
  );

  const finishPartialSpelling = useCallback(
    async (generation: number) => {
      if (!mountedRef.current || generation !== flowGenerationRef.current)
        return;
      setFailureLabel(null);
      setLiveTranscript(null);
      const action = planWordSupport(
        "unclear",
        0,
        ++silenceStreakRef.current,
        helpRoundsRef.current,
        false,
      );
      if (action === "choose") {
        waitForPracticeChoice();
        return;
      }
      setFlowState("INSTRUCTING");
      if (await playCue("Con thử đọc trọn tiếng nhé.", generation))
        await captureTurnRef.current(generation);
    },
    [playCue, waitForPracticeChoice],
  );

  const retryTurn = useCallback(
    async (generation: number, reason: WordSupportReason) => {
      if (!mountedRef.current || generation !== flowGenerationRef.current)
        return;
      const unclear = reason === "silence" || reason === "unclear";
      silenceStreakRef.current = unclear ? silenceStreakRef.current + 1 : 0;
      if (reason === "incorrect") {
        hadClearRetryRef.current = true;
        incorrectCountRef.current++;
      } else if (unclear) incorrectCountRef.current = 0;
      const action = planWordSupport(
        reason,
        incorrectCountRef.current,
        silenceStreakRef.current,
        helpRoundsRef.current,
        Boolean(contextPhrase),
      );
      if (action === "choose") {
        if (reason === "incorrect") setMasteryOutcome("NEEDS_PRACTICE");
        waitForPracticeChoice();
        return;
      }
      if (action === "spell") {
        await runPhonicsGuidance(generation, true, true);
        return;
      }
      if (action === "phrase" && contextPhrase) {
        setFlowState("INSTRUCTING");
        setFailureLabel(null);
        setPhraseTurn(true);
        phraseTurnRef.current = true;
        if (
          !(await playCue(contextPhrase, generation, false, {
            preserveBookText: true,
          }))
        )
          return;
        usedHintRef.current = true;
        helpRoundsRef.current++;
        waitForPracticeChoice();
        return;
      }
      if (action === "sample") {
        setFlowState("INSTRUCTING");
        if (!(await playCue(word.display_text, generation, true))) return;
        usedHintRef.current = true;
      } else if (action === "remind") {
        setFlowState("INSTRUCTING");
        const cue =
          reason === "silence"
            ? "Cô đang nghe. Con thử đọc nhé."
            : "Cô chưa nghe rõ. Con đọc lại nhé.";
        if (!(await playCue(cue, generation))) return;
      }
      // One reliable mismatch is an invitation to self-correct, not a cue
      // to speak over the next attempt or reveal the answer.
      await captureTurnRef.current(generation);
    },
    [
      contextPhrase,
      playCue,
      runPhonicsGuidance,
      waitForPracticeChoice,
      word.display_text,
    ],
  );

  const submitEvaluation = useCallback(
    async (
      payload: CapturedAttemptPayload,
      generation: number,
      existingController?: AbortController,
      startedAtMs?: number,
    ) => {
      if (!mountedRef.current || generation !== flowGenerationRef.current) {
        return;
      }
      if (existingController) {
        if (existingController.signal.aborted) return;
      } else if (evaluationRef.current) {
        return;
      }
      const controller = existingController ?? new AbortController();
      const evaluationStart = startedAtMs ?? performance.now();
      evaluationRef.current = controller;
      setFlowState("EVALUATING");
      setSubmitError(null);
      setPendingSavePayload(null);

      try {
        const policy = getVoicePolicyPreferences();
        // Giữ cùng mã yêu cầu khi chấm trực tiếp hoặc đi qua hai bước bắt đầu và đánh giá.
        // Mã này giúp máy chủ nhận ra lượt được gửi lại.
        const evaluated = await withRequestDeadline(
          async (signal) => {
            if (difficultWordService.evaluatePracticeWord) {
              return difficultWordService.evaluatePracticeWord(
                child.id,
                {
                  request_id: payload.requestId,
                  assisted: payload.assisted,
                  normalized_word: word.normalized_word,
                  display_text: word.display_text,
                  context_phrase: rawContextPhrase ?? undefined,
                  audio: payload.audioBlob ?? undefined,
                  audio_duration_ms: payload.durationMs,
                  audio_quality_status: payload.audioQualityStatus ?? undefined,
                  browser_transcript: payload.browserTranscript ?? undefined,
                  browser_confidence: payload.browserConfidence ?? undefined,
                  book_id: primarySource?.book_id ?? undefined,
                  session_id: primarySource?.session_id ?? undefined,
                  page_id: primarySource?.page_id ?? undefined,
                  page_revision_id:
                    primarySource?.page_revision_id ?? undefined,
                  word_id: primarySource?.word_id ?? undefined,
                  evidence_word_ids: word.evidence_word_ids,
                  provider_mode: policy.providerMode,
                  allow_google_stt: policy.allowGoogleSttFallback,
                  includeNextRecommended: false,
                  timeoutMs: 12_000,
                },
                signal,
              );
            } else {
              const started = await difficultWordService.startPractice(
                child.id,
                {
                  request_id: payload.requestId,
                  normalized_word: word.normalized_word,
                  display_text: word.display_text,
                  evidence_word_ids: word.evidence_word_ids,
                },
                signal,
              );
              signal.throwIfAborted();
              return difficultWordService.evaluateAudio(
                child.id,
                started.attempt_id,
                {
                  completion_request_id: payload.requestId,
                  assisted: payload.assisted,
                  audio:
                    payload.audioBlob ?? new Blob([], { type: "audio/wav" }),
                  audio_duration_ms: payload.durationMs,
                  audio_quality_status: payload.audioQualityStatus ?? undefined,
                  browser_transcript: payload.browserTranscript ?? undefined,
                  browser_confidence: payload.browserConfidence ?? undefined,
                },
                signal,
              );
            }
          },
          controller.signal,
          EVALUATION_TIMEOUT_MS,
        );

        if (!mountedRef.current || generation !== flowGenerationRef.current) {
          return;
        }

        if (evaluationRef.current === controller) {
          evaluationRef.current = null;
        }
        setEvaluationDurationMs(
          Math.round(performance.now() - evaluationStart),
        );
        // Khi nhận kết quả chấm, chuyển tiến độ của từ về danh sách cha để số từ hoàn thành
        // và thứ tự luyện được cập nhật.
        const completedId = evaluated.attempt_id || payload.requestId;
        if (seenAttemptIdsRef.current.has(completedId)) {
          setFailureLabel("Nghe chưa rõ");
          waitForPracticeChoice();
          return;
        }
        seenAttemptIdsRef.current.add(completedId);
        const heard =
          evaluated.spoken_transcript ?? payload.browserTranscript ?? "";
        if (
          heard &&
          parseVoiceIntent(heard, { upcomingText: word.display_text }).type ===
            "STOP"
        ) {
          flowGenerationRef.current++;
          cleanupRef.current();
          setFlowState("PAUSED");
          return;
        }
        if (
          payload.correctOutcome === "CORRECT_AFTER_SPELLING" &&
          phonicsLesson.supported &&
          heard &&
          evaluatePostPhonicsAttempt(heard, phonicsLesson).kind ===
            "SPELLING_STEP_ONLY"
        ) {
          await finishPartialSpelling(generation);
          return;
        }
        setLatestResult(evaluated);
        onAttemptCompleted?.(evaluated);
        const prevPracticeStatus = lastKnownPracticeStatusRef.current;
        const nextPracticeStatus = evaluated.word_progress?.practice_status;
        if (nextPracticeStatus) {
          lastKnownPracticeStatusRef.current = nextPracticeStatus;
        }
        // Yêu cầu làm mới tiến độ đầy đủ khi từ vừa chuyển sang hoàn thành. Các lượt còn lại
        // vẫn cập nhật lịch sử tại chỗ.
        if (
          nextPracticeStatus === "COMPLETED" &&
          prevPracticeStatus !== "COMPLETED"
        ) {
          void Promise.resolve()
            .then(onProgressSaved)
            .catch(() => undefined);
        }
        const nowIso = new Date().toISOString();
        // Đưa lượt vừa lưu lên đầu và loại bản trùng mã trước khi cắt còn mười lượt. Gửi
        // lại cùng kết quả sẽ không tạo thêm dòng.
        setHistoryItems((prev) => {
          const attemptId = evaluated.attempt_id ?? payload.requestId;
          const deduped = prev.filter((item) => item.attempt_id !== attemptId);
          const localItem: DifficultWordPracticeHistoryItemDTO = {
            attempt_id: attemptId,
            normalized_word: evaluated.normalized_word ?? word.normalized_word,
            display_text: evaluated.display_text ?? word.display_text,
            attempt_number:
              typeof evaluated.attempt_number === "number"
                ? evaluated.attempt_number
                : deduped.length + 1,
            state: evaluated.state ?? "COMPLETED",
            assessment_status: evaluated.assessment_status ?? null,
            recognition_source: evaluated.recognition_source ?? null,
            spoken_transcript: evaluated.spoken_transcript ?? null,
            confidence: evaluated.confidence ?? null,
            audio_duration_ms:
              evaluated.audio_duration_ms ?? payload.durationMs,
            assessment_version: evaluated.assessment_version ?? 1,
            started_at: evaluated.started_at ?? nowIso,
            completed_at: evaluated.completed_at ?? nowIso,
          };
          return [localItem, ...deduped].slice(0, 10);
        });
        setHistoryLoading(false);

        if (!mountedRef.current || generation !== flowGenerationRef.current) {
          return;
        }

        if (evaluated.assessment_status === "CORRECT") {
          micPreparedRef.current = false;
          speechRecorder.cancel();
          silenceStreakRef.current = 0;
          setRetryLoopPaused(false);
          setFailureLabel(null);
          setMasteryOutcome(payload.correctOutcome);
          setFlowState("SUCCESS");
          if (!(await playCue(VOICE_PROMPTS.correctPraise(), generation)))
            return;
          const scheduled = scheduleNextWord(
            generation,
            evaluated.next_recommended_word,
          );
          if (!scheduled) {
            // A guided success or a skipped word can end the queue
            // without completing every word in the saved progress.
            const allQueueFinished =
              nextPracticeStatus === "COMPLETED" &&
              words.length > 0 &&
              words.every(
                (item) =>
                  item.normalized_word === word.normalized_word ||
                  item.practice_status === "COMPLETED",
              );
            if (allQueueFinished) {
              await playCue(
                "Tuyệt vời! Con đã hoàn thành hết tất cả các từ cần luyện hôm nay rồi! Hoan hô con!",
                generation,
              );
            }
          }
        } else if (evaluated.assessment_status === "ENGINE_ERROR") {
          speechRecorder.cancel();
          setFailureLabel(null);
          setFlowState("TECHNICAL_ERROR");
        } else {
          const nextFailureLabel = classifyShortWordFailureLabel(
            evaluated.assessment_status,
            payload.audioQualityStatus,
            evaluated.spoken_transcript,
          );
          setFailureLabel(nextFailureLabel);
          const spoken =
            evaluated.spoken_transcript ?? payload.browserTranscript ?? "";
          const spokenIntent = spoken
            ? parseVoiceIntent(spoken, { upcomingText: word.display_text })
            : { type: "NONE" as const };
          if (
            isSpellingHelpRequest(spoken, word.display_text) ||
            spokenIntent.type === "SPELL"
          ) {
            setFailureLabel(null);
            await runPhonicsGuidance(generation, true);
            return;
          }
          if (
            isReplaySampleRequest(spoken, word.display_text) ||
            spokenIntent.type === "REPLAY"
          ) {
            setFailureLabel(null);
            setFlowState("INSTRUCTING");
            if (!(await playCue(word.display_text, generation, true))) return;
            usedHintRef.current = true;
            if (!(await playCue("Đến lượt con. Con đọc lại nhé.", generation)))
              return;
            await captureTurnRef.current(generation);
            return;
          }
          if (spokenIntent.type === "SKIP") {
            speechRecorder.cancel();
            setFailureLabel(null);
            if (
              nextWordTarget &&
              nextWordTarget.normalized_word !== word.normalized_word
            ) {
              onSelectWord(nextWordTarget.normalized_word, { autoStart: true });
            } else {
              onClose();
            }
            return;
          }
          const askedForHelp =
            evaluated.assessment_status === "UNCERTAIN" &&
            isWordHelpRequest(spoken, word.display_text);
          const spokenTokens = tokenizeVietnameseText(
            stripNonSpeechAnnotations(spoken),
          );
          const heardSpeech =
            spokenTokens.length > 0 &&
            !isAssistantPromptBleed(
              spokenTokens,
              tokenizeVietnameseText(word.display_text),
            );
          await retryTurn(
            generation,
            askedForHelp
              ? "help"
              : nextFailureLabel === "Chưa nghe thấy"
                ? "silence"
                : nextFailureLabel === "Đọc sai" && heardSpeech
                  ? "incorrect"
                  : "unclear",
          );
        }
      } catch (error) {
        if (!mountedRef.current || generation !== flowGenerationRef.current) {
          return;
        }
        // Listening to a hint must not start another recording or replace a pending turn.
        micPreparedRef.current = false;
        stopBrowserRecognition();
        speechRecorder.cancel({ retainStream: false });
        setLiveTranscript(null);
        setFailureLabel(null);
        setLatestResult(null);
        setPendingSavePayload(payload);
        setFlowState("TECHNICAL_ERROR");
        if (error instanceof Error && error.name === "TimeoutError") {
          setSubmitError(t("practice.evaluationTimeoutError"));
        } else {
          setSubmitError(t("practice.evaluationSaveError"));
        }
      } finally {
        if (evaluationRef.current === controller) evaluationRef.current = null;
      }
    },
    [
      child.id,
      difficultWordService,
      nextWordTarget,
      onAttemptCompleted,
      onClose,
      onProgressSaved,
      onSelectWord,
      phonicsLesson,
      primarySource,
      rawContextPhrase,
      playCue,
      runPhonicsGuidance,
      scheduleNextWord,
      retryTurn,
      finishPartialSpelling,
      waitForPracticeChoice,
      speechRecorder,
      stopBrowserRecognition,
      t,
      word.display_text,
      word.evidence_word_ids,
      word.normalized_word,
      words,
    ],
  );

  const finalizeCaptureAndEvaluate = useCallback(
    async (generation: number) => {
      if (stopCaptureLockRef.current) return;
      const myStopToken = ++stopCaptureTokenRef.current;
      stopCaptureLockRef.current = true;
      // Freeze the support used before this recording. A hint heard while
      // retrying a save applies only to a future reading.
      const correctOutcome: ReadingWordMasteryOutcome = usedPhonicsRef.current
        ? "CORRECT_AFTER_SPELLING"
        : usedHintRef.current
          ? "CORRECT_AFTER_HINT"
          : hadClearRetryRef.current
            ? "SELF_CORRECTED"
            : "FIRST_PASS_CORRECT";
      const assisted = usedHintRef.current || usedPhonicsRef.current;
      clearTimers();

      const evalController = new AbortController();
      const evaluationStart = performance.now();
      evaluationRef.current?.abort();
      evaluationRef.current = evalController;
      setFlowState("EVALUATING");
      setSubmitError(null);
      setPendingSavePayload(null);

      const isStale = () =>
        !mountedRef.current ||
        generation !== flowGenerationRef.current ||
        evalController.signal.aborted;

      const releaseEvalControllerIfOwned = () => {
        if (evaluationRef.current === evalController) {
          evaluationRef.current = null;
        }
      };

      const releaseStopLockIfOwned = () => {
        if (stopCaptureTokenRef.current === myStopToken) {
          stopCaptureLockRef.current = false;
        }
      };

      try {
        const recognition = recognitionRef.current;
        // stop() may deliver its last final after the recorder has already stopped.
        const finalResult = recognition
          ? new Promise<void>((resolve) => {
              let settled = false;
              const finish = () => {
                if (settled) return;
                settled = true;
                window.clearTimeout(timer);
                evalController.signal.removeEventListener("abort", onAbort);
                resolve();
              };
              const onAbort = () => {
                try {
                  recognition.abort?.();
                } catch {
                  // Ignore abort errors
                }
                finish();
              };
              const timer = window.setTimeout(() => {
                try {
                  recognition.abort?.();
                } catch {
                  // Ignore abort errors
                }
                finish();
              }, 300);
              if (evalController.signal.aborted) {
                onAbort();
                return;
              }
              evalController.signal.addEventListener("abort", onAbort, {
                once: true,
              });
              recognition.onend = () => {
                finish();
              };
              try {
                recognition.stop();
              } catch {
                finish();
              }
            })
          : Promise.resolve();

        const usedAndroidNativeStt = usingAndroidNativeSttRef.current;
        let blob: Blob | null = null;
        if (!usedAndroidNativeStt) {
          try {
            blob = await speechRecorder.stop();
          } catch {
            blob = null;
          }
        }
        await finalResult;

        if (isStale()) {
          return;
        }
        stopBrowserRecognition();
        const transcript = browserCollectorRef.current.getTranscript() || "";
        const transcriptIntent = transcript
          ? parseVoiceIntent(transcript, { upcomingText: word.display_text })
          : { type: "NONE" as const };
        if (
          isSpellingHelpRequest(transcript, word.display_text) ||
          transcriptIntent.type === "SPELL"
        ) {
          releaseEvalControllerIfOwned();
          releaseStopLockIfOwned();
          setFailureLabel(null);
          setLiveTranscript(null);
          await runPhonicsGuidance(generation, true);
          return;
        }
        if (
          isReplaySampleRequest(transcript, word.display_text) ||
          transcriptIntent.type === "REPLAY"
        ) {
          releaseEvalControllerIfOwned();
          releaseStopLockIfOwned();
          setFailureLabel(null);
          setLiveTranscript(null);
          setFlowState("INSTRUCTING");
          if (!(await playCue(word.display_text, generation, true))) return;
          usedHintRef.current = true;
          if (!(await playCue("Đến lượt con. Con đọc lại nhé.", generation)))
            return;
          await captureTurnRef.current(generation);
          return;
        }
        if (transcriptIntent.type === "STOP") {
          releaseEvalControllerIfOwned();
          releaseStopLockIfOwned();
          flowGenerationRef.current += 1;
          cleanupRef.current();
          setFlowState("PAUSED");
          return;
        }
        if (transcriptIntent.type === "SKIP") {
          releaseEvalControllerIfOwned();
          releaseStopLockIfOwned();
          speechRecorder.cancel();
          setFailureLabel(null);
          setLiveTranscript(null);
          if (
            nextWordTarget &&
            nextWordTarget.normalized_word !== word.normalized_word
          ) {
            onSelectWord(nextWordTarget.normalized_word, { autoStart: true });
          } else {
            onClose();
          }
          return;
        }
        if (
          isWordHelpRequest(transcript, word.display_text) ||
          transcriptIntent.type === "HELP"
        ) {
          releaseEvalControllerIfOwned();
          releaseStopLockIfOwned();
          setFailureLabel(null);
          setLiveTranscript(null);
          await retryTurn(generation, "help");
          return;
        }
        if (usedPhonicsRef.current && phonicsLesson.supported && transcript) {
          const preCheck = evaluatePostPhonicsAttempt(
            transcript,
            phonicsLesson,
          );
          if (preCheck.kind === "SPELLING_STEP_ONLY") {
            releaseEvalControllerIfOwned();
            releaseStopLockIfOwned();
            await finishPartialSpelling(generation);
            return;
          }
        }

        if (usedAndroidNativeStt && (!blob || blob.size === 0)) {
          if (!transcript) {
            releaseEvalControllerIfOwned();
            releaseStopLockIfOwned();
            setRecordedBlob(null);
            setFailureLabel("Chưa nghe thấy");
            await retryTurn(generation, "silence");
            return;
          }
          const elapsed = Math.max(
            200,
            Math.round(performance.now() - captureStartedAtRef.current),
          );
          stopSelfPlayback();
          setRecordedBlob(null);
          const captured: CapturedAttemptPayload = {
            requestId: createRequestUuid(),
            assisted,
            correctOutcome,
            audioBlob: undefined,
            durationMs: elapsed,
            audioQualityStatus: "ANDROID_NATIVE_STT",
            browserTranscript: transcript,
            browserConfidence: browserBestConfRef.current || null,
          };
          releaseStopLockIfOwned();
          await submitEvaluation(
            captured,
            generation,
            evalController,
            evaluationStart,
          );
          return;
        }

        if (!blob || blob.size === 0) {
          releaseEvalControllerIfOwned();
          releaseStopLockIfOwned();
          speechRecorder.cancel({ retainStream: false });
          setMicError(t("practice.micEmptyAudioError"));
          setFlowState("NEEDS_RETRY");
          return;
        }

        const quality = speechRecorder.getQuality?.();
        const qualityStatus = quality?.status as string | undefined;
        if (
          qualityStatus === "CLIPPING" ||
          qualityStatus === "INVALID_AUDIO" ||
          qualityStatus === "AUDIO_TOO_SHORT"
        ) {
          releaseEvalControllerIfOwned();
          releaseStopLockIfOwned();
          setRecordedBlob(null);
          setFailureLabel("Nghe chưa rõ");
          await retryTurn(generation, "unclear");
          return;
        }
        const preparedRaw =
          quality?.status === "SILENCE" || quality?.status === "NO_AUDIO"
            ? null
            : await prepareShortWordAudio(blob);
        if (isStale()) return;
        const prepared = unpackPreparedShortWordAudio(
          preparedRaw as PreparedShortWordLike | null,
        );
        if (prepared && matchesRecentPlayback?.(prepared.pcm16k)) {
          releaseEvalControllerIfOwned();
          releaseStopLockIfOwned();
          setLiveTranscript(null);
          setRecordedBlob(null);
          setFailureLabel("Nghe chưa rõ");
          waitForPracticeChoice();
          return;
        }
        if (!prepared) {
          releaseEvalControllerIfOwned();
          releaseStopLockIfOwned();
          setRecordedBlob(null);
          setFailureLabel("Chưa nghe thấy");
          await retryTurn(generation, "silence");
          return;
        }
        const recording = prepared?.blob ?? blob;
        const preparedPcm16k = prepared?.pcm16k ?? null;
        const elapsed =
          quality?.durationMs && quality.durationMs > 0
            ? quality.durationMs
            : Math.max(
                0,
                Math.round(performance.now() - captureStartedAtRef.current),
              );

        stopSelfPlayback();
        setRecordedBlob(recording);

        const policy = getVoicePolicyPreferences();
        const allowCloudSttFallback =
          policy.providerMode === "local_with_google_fallback" &&
          policy.allowGoogleSttFallback;
        let effectiveTranscript = transcript
          ? transcript.normalize("NFC").trim()
          : null;
        let effectiveConfidence = browserBestConfRef.current;
        let effectiveQualityStatus: string | undefined = quality?.status;
        const routingHealth = getVoiceEngineHealthForRouting();
        const permanentlyUnconfigured =
          isPermanentlyHostedLocalUnconfigured(routingHealth);
        // A host can still play the instruction while its recognizer is down.
        // Do not send it a recording when no other engine is permitted.
        const hostSttUnavailable =
          permanentlyUnconfigured ||
          (routingHealth !== null &&
            (!routingHealth.local.available || !routingHealth.local.stt_ready));
        const deviceOnly = hostSttUnavailable && !allowCloudSttFallback;
        let uploadAudioBlob = deviceOnly ? undefined : recording;
        const preferDeviceRecognition =
          hostSttUnavailable ||
          (detectBrowserWasmSttSupport().supported &&
            shouldPreferWarmWasmBatchStt());
        if (
          preferDeviceRecognition &&
          !effectiveTranscript &&
          detectBrowserWasmSttSupport().supported
        ) {
          const wasmClient = getBrowserWasmSttClient();
          const shouldSkipColdWasm =
            allowCloudSttFallback && !wasmClient.isReady();
          if (!shouldSkipColdWasm) {
            let unclearTake = false;
            try {
              const wasmOpts = {
                initTimeoutMs:
                  deviceOnly &&
                  (permanentlyUnconfigured || !wasmClient.isReady())
                    ? DEVICE_ONLY_INIT_TIMEOUT_MS
                    : WASM_INIT_TIMEOUT_MS,
                timeoutMs: WASM_DECODE_TIMEOUT_MS,
                signal: evalController.signal,
                voicedDurationMs: quality?.speechDurationMs,
              };
              const wasmRes =
                preparedPcm16k && preparedPcm16k.length > 0
                  ? await wasmClient.transcribeSamples(preparedPcm16k, wasmOpts)
                  : await wasmClient.transcribeBlob(recording, wasmOpts);
              if (isStale()) {
                return;
              }
              const wasmText = wasmRes.text.normalize("NFC").trim();
              // A completed empty decode is different from a broken decoder.
              // A rejected recording is never a verified attempt or a cloud retry.
              unclearTake =
                Boolean(wasmRes.noSpeech) ||
                (!wasmText && !allowCloudSttFallback);
              if (
                !unclearTake &&
                !allowCloudSttFallback &&
                !phraseTurnRef.current &&
                preparedPcm16k
              ) {
                unclearTake = await isUnstablePracticeWord({
                  client: wasmClient,
                  samples: preparedPcm16k,
                  target: word.display_text,
                  heard: wasmText,
                  signal: evalController.signal,
                  voicedDurationMs: quality?.speechDurationMs,
                });
                if (isStale()) return;
              }
              if (!unclearTake && wasmText) {
                effectiveTranscript = wasmText;
                recordSttEngineUsage({
                  provider: "wasm",
                  fallbackUsed: !permanentlyUnconfigured,
                  fallbackReason: permanentlyUnconfigured
                    ? null
                    : "LOCAL_STT_UNAVAILABLE",
                });
                const isExactMatch =
                  normalizeVietnameseWord(wasmText) ===
                  normalizeVietnameseWord(word.display_text);
                const isPhraseMatch =
                  phraseTurnRef.current &&
                  Boolean(contextPhrase) &&
                  hasTargetTokenSequence(
                    tokenizeVietnameseText(wasmText),
                    tokenizeVietnameseText(word.display_text),
                  );
                const wasmIsCorrect = isExactMatch || isPhraseMatch;
                if (wasmIsCorrect || !allowCloudSttFallback) {
                  effectiveQualityStatus = "BROWSER_WASM_VERIFIED";
                  // The local decoder returns text without a calibrated
                  // probability. Agreement with the page is not a confidence score.
                  effectiveConfidence = null;
                  uploadAudioBlob = undefined;
                }
              }
            } catch {
              if (isStale()) {
                return;
              }
              // Only fall back when there is an eligible recognition route.
            }
            if (unclearTake) {
              releaseEvalControllerIfOwned();
              releaseStopLockIfOwned();
              setLiveTranscript(null);
              setRecordedBlob(null);
              setFailureLabel("Nghe chưa rõ");
              await retryTurn(generation, "unclear");
              return;
            }
          }
        }

        // A host without STT cannot grade audio. Keep this a technical retry,
        // without uploading the clip or counting an attempt against the child.
        if (deviceOnly && !effectiveTranscript) {
          releaseEvalControllerIfOwned();
          releaseStopLockIfOwned();
          setLiveTranscript(null);
          setFailureLabel("Máy đang bận");
          waitForPracticeChoice();
          return;
        }

        const captured: CapturedAttemptPayload = {
          requestId: createRequestUuid(),
          assisted,
          correctOutcome,
          audioBlob: uploadAudioBlob,
          durationMs: elapsed,
          audioQualityStatus: effectiveQualityStatus,
          browserTranscript: effectiveTranscript,
          browserConfidence: effectiveConfidence,
        };
        releaseStopLockIfOwned();
        await submitEvaluation(
          captured,
          generation,
          evalController,
          evaluationStart,
        );
      } finally {
        releaseStopLockIfOwned();
        releaseEvalControllerIfOwned();
      }
    },
    [
      clearTimers,
      contextPhrase,
      nextWordTarget,
      onClose,
      onSelectWord,
      phonicsLesson,
      playCue,
      retryTurn,
      finishPartialSpelling,
      runPhonicsGuidance,
      waitForPracticeChoice,
      matchesRecentPlayback,
      speechRecorder,
      stopBrowserRecognition,
      stopSelfPlayback,
      submitEvaluation,
      t,
      word.display_text,
      word.normalized_word,
    ],
  );

  const captureWordTurn = useCallback(
    async (generation: number) => {
      await new Promise<void>((resolve) =>
        window.setTimeout(resolve, SHORT_WORD_CAPTURE_CONFIG.acousticSettleMs),
      );
      if (!mountedRef.current || generation !== flowGenerationRef.current) {
        return;
      }

      const preferAndroidNativeStt = shouldPreferAndroidNativeStt();
      if (
        !sttWarmupAttemptedRef.current &&
        !preferAndroidNativeStt &&
        detectBrowserWasmSttSupport().supported &&
        !getBrowserWasmSttClient().isReady() &&
        !isBackendSttHealthyForPractice()
      ) {
        sttWarmupAttemptedRef.current = true;
        await awaitSttReadyBeforeListening(STT_WARMUP_WAIT_CAP_MS).catch(
          () => false,
        );
        if (!mountedRef.current || generation !== flowGenerationRef.current) {
          return;
        }
      }
      usingAndroidNativeSttRef.current = preferAndroidNativeStt;
      if (!preferAndroidNativeStt) {
        try {
          await speechRecorder.start({
            mode: SHORT_WORD_CAPTURE_CONFIG.mode,
            retainStream: !isAndroidNativeSpeechAvailable(),
          });
        } catch (error) {
          if (!mountedRef.current || generation !== flowGenerationRef.current) {
            return;
          }
          micPreparedRef.current = false;
          setMicError(mapMicrophoneErrorMessage(error));
          setFlowState("PAUSED");
          return;
        }
      }

      if (!mountedRef.current || generation !== flowGenerationRef.current) {
        speechRecorder.cancel({ retainStream: false });
        return;
      }

      setFlowState("LISTENING");
      setCoachCue(null);
      setEvaluationDurationMs(null);
      setLiveTranscript(null);
      setLatestResult(null);
      stopCaptureLockRef.current = false;
      browserCollectorRef.current.reset();
      browserBestConfRef.current = null;
      captureStartedAtRef.current = performance.now();
      speechObservedRef.current = false;
      browserPulseRef.current = false;
      silenceStartedAtRef.current = null;
      let prevSpeechDurationMs = 0;

      if (typeof window !== "undefined") {
        const win = window as unknown as WindowWithSpeechRecognition & {
          AudioContext?: typeof AudioContext;
          webkitAudioContext?: typeof AudioContext;
        };
        const liveTrack = speechRecorder.getStream()?.getAudioTracks()[0];
        const injectedCtor =
          win.SpeechRecognition || win.webkitSpeechRecognition;
        const allowParallelRecognition =
          preferAndroidNativeStt ||
          isInjectedTestSpeechRecognition(injectedCtor) ||
          Boolean(liveTrack) ||
          (process.env.NODE_ENV !== "test" &&
            typeof navigator !== "undefined" &&
            typeof navigator.mediaDevices?.getUserMedia === "function");
        // Keep the target and its context out of the evidence used for grading.
        const SpeechRec = allowParallelRecognition
          ? (resolveLocalFirstSpeechRecognitionConstructor(
              win as unknown as Parameters<
                typeof resolveLocalFirstSpeechRecognitionConstructor
              >[0],
              speechService,
              () => ({
                sessionId: practiceSessionLockId,
              }),
              () => speechRecorder.getStream()?.getAudioTracks()[0],
              {
                onBeforeExternalMicStart: () => {
                  usingAndroidNativeSttRef.current = true;
                  speechRecorder.cancel({ retainStream: false });
                },
              },
            ) as unknown as SpeechRecognitionConstructor | undefined)
          : undefined;
        if (SpeechRec) {
          try {
            const rec = new SpeechRec();
            rec.lang = "vi-VN";
            rec.continuous = true;
            rec.interimResults = true;
            rec.maxAlternatives = 1;
            rec.onresult = (event) => {
              if (
                !mountedRef.current ||
                generation !== flowGenerationRef.current ||
                recognitionRef.current !== rec
              ) {
                return;
              }
              const isLocalRec = rec instanceof LocalSegmentSpeechRecognition;
              let rejectedByQuality = false;
              const isFencedItem = (meta?: SegmentResultMeta): boolean => {
                if (!meta) return true;
                if (
                  isLocalRec &&
                  meta.epoch !== undefined &&
                  meta.epoch !== rec.getEpoch()
                ) {
                  return false;
                }
                if (
                  meta.sessionId !== undefined &&
                  meta.sessionId !== null &&
                  meta.sessionId !== practiceSessionLockId
                ) {
                  return false;
                }
                return true;
              };
              const isAcceptedPracticeSpeech = (
                text: string,
                onsetAt?: number | null,
              ) => {
                const normalizedOnset =
                  typeof onsetAt === "number" && Number.isFinite(onsetAt)
                    ? onsetAt
                    : null;
                const verdict = echoGuard.evaluate({
                  text,
                  receivedAt: performance.now(),
                  onsetAt: normalizedOnset,
                });
                if (verdict.accept) return true;
                if (
                  verdict.reason === "tail-overlap" &&
                  normalizedOnset === null &&
                  (isSpellingHelpRequest(text, word.display_text) ||
                    isReplaySampleRequest(text, word.display_text) ||
                    isWordHelpRequest(text, word.display_text) ||
                    (usedPhonicsRef.current &&
                      phonicsLesson.supported &&
                      evaluatePostPhonicsAttempt(text, phonicsLesson).kind ===
                        "SPELLING_STEP_ONLY"))
                ) {
                  return true;
                }
                return false;
              };
              const addedFinals = browserCollectorRef.current.addResults(
                event,
                (text, usable, _confidence, meta) => {
                  if (!isFencedItem(meta)) return false;
                  if (
                    meta?.audioQuality &&
                    (meta.audioQuality.status === "CLIPPING" ||
                      meta.audioQuality.status === "AUDIO_TOO_SHORT")
                  ) {
                    rejectedByQuality = true;
                    setFailureLabel("Nghe chưa rõ");
                    setCoachCue(
                      adaptTextToTeacherPersona(
                        "Cô chưa nghe rõ tiếng vừa rồi, con đọc lại nhé.",
                        getEffectiveTeacherPersona().gender,
                      ),
                    );
                    return false;
                  }
                  if (!usable) return false;
                  return isAcceptedPracticeSpeech(text, meta?.onsetAt);
                },
              );
              if (rejectedByQuality) {
                return;
              }
              if (addedFinals.length > 0) {
                speechObservedRef.current = true;
                browserPulseRef.current = true;
                silenceStartedAtRef.current = null;
              }
              let interimText = "";
              for (
                let i = event.resultIndex;
                i < event.results.length;
                i += 1
              ) {
                const item = event.results[
                  i
                ] as BrowserSpeechRecognitionEventLike["results"][number] &
                  SegmentResultMeta;
                if (!isFencedItem(item)) continue;
                const chunk = item?.[0]?.transcript?.trim() ?? "";
                const conf = item?.[0]?.confidence;
                if (!chunk || !hasUsableBrowserConfidence(conf)) continue;
                if (!isAcceptedPracticeSpeech(chunk, item?.onsetAt ?? null)) {
                  continue;
                }
                speechObservedRef.current = true;
                browserPulseRef.current = true;
                silenceStartedAtRef.current = null;
                if (item.isFinal && addedFinals.includes(chunk)) {
                  browserBestConfRef.current = Math.min(
                    browserBestConfRef.current ?? 1,
                    conf ?? 0,
                  );
                }
                if (!item.isFinal) {
                  interimText = chunk;
                }
              }
              const collected = browserCollectorRef.current.getTranscript();
              const displaySpeech = [collected, interimText]
                .filter(Boolean)
                .join(" ")
                .trim();
              if (displaySpeech) {
                setLiveTranscript(displaySpeech);
              }
              // A preview can change during a pause or a self-correction.
              // Only a final transcript or the completed recording can be assessed.
            };
            rec.onerror = () => undefined;
            rec.onend = () => {
              if (recognitionRef.current === rec) recognitionRef.current = null;
            };
            recognitionRef.current = rec;
            const track = speechRecorder.getStream()?.getAudioTracks()[0];
            if (track) rec.start(track);
            else rec.start();
          } catch {
            recognitionRef.current = null;
          }
        }
      }

      const schedulePoll = () => {
        pollTimeoutRef.current = window.setTimeout(() => {
          pollTimeoutRef.current = null;
          if (!mountedRef.current || generation !== flowGenerationRef.current) {
            return;
          }
          const now = performance.now();
          const elapsedMs = now - captureStartedAtRef.current;
          const quality = speechRecorder.getQuality?.();
          const browserPulse = browserPulseRef.current;
          browserPulseRef.current = false;
          const active = hasShortWordSpeechActivity({
            isSpeakingNow: speechRecorder.getIsSpeaking(),
            audioLevel:
              speechRecorder.getAudioLevel?.() ?? speechRecorder.audioLevel,
            quality,
            hasLiveBrowserSpeech: browserPulse,
            speechObserved: speechObservedRef.current,
            previousSpeechDurationMs: prevSpeechDurationMs,
          });
          prevSpeechDurationMs =
            quality?.speechDurationMs ?? prevSpeechDurationMs;
          if (active) {
            speechObservedRef.current = true;
            silenceStartedAtRef.current = null;
          } else if (
            speechObservedRef.current &&
            silenceStartedAtRef.current === null
          ) {
            silenceStartedAtRef.current = now;
          }

          const silenceElapsedMs =
            silenceStartedAtRef.current === null
              ? 0
              : now - silenceStartedAtRef.current;

          if (
            shouldAutoStopShortWordCapture({
              elapsedMs,
              speechObserved: speechObservedRef.current,
              silenceElapsedMs,
              config: phraseTurnRef.current ? PHRASE_CAPTURE_CONFIG : undefined,
            })
          ) {
            void finalizeCaptureAndEvaluate(generation);
            return;
          }
          schedulePoll();
        }, SHORT_WORD_CAPTURE_CONFIG.pollIntervalMs);
      };
      schedulePoll();
    },
    [
      echoGuard,
      finalizeCaptureAndEvaluate,
      phonicsLesson,
      practiceSessionLockId,
      speechRecorder,
      speechService,
      word.display_text,
    ],
  );

  useEffect(() => {
    captureTurnRef.current = captureWordTurn;
  }, [captureWordTurn]);

  const startHandsFreePractice = useCallback(async () => {
    if (!canPlayTarget || evaluationRef.current) return;
    const generation = ++flowGenerationRef.current;
    clearTimers();
    stopBrowserRecognition();
    speechPlayer.stop();
    stopSelfPlayback();
    incorrectCountRef.current = 0;
    // Keep support already given for this word across a choice or a pause.
    // The parent keys the panel by child and target.
    silenceStreakRef.current = 0;
    setActivePhonicsStep(null);
    setIsPlayingPhonics(false);
    setMasteryOutcome(null);
    setRetryLoopPaused(false);
    setFailureLabel(null);
    setSampleError(null);
    setMicError(null);
    setSubmitError(null);
    setPendingSavePayload(null);
    setRecordedBlob(null);
    setLatestResult(null);
    setLiveTranscript(null);
    browserCollectorRef.current.reset();
    browserBestConfRef.current = null;
    stopCaptureLockRef.current = false;

    setFlowState("PREPARING");
    void speechPlayer.prefetch?.("Con đọc từ trên màn hình nhé.", {
      coaching: true,
    });
    void speechPlayer.prefetch?.(word.display_text, {
      wordSample: true,
      cacheScope: isPrivateBookSource ? "PRIVATE" : "CATALOG",
    });
    let pendingWasmWarmup = false;
    if (shouldPreferAndroidNativeStt()) {
      micPreparedRef.current = true;
      sttWarmupAttemptedRef.current = true;
    } else {
      if (
        detectBrowserWasmSttSupport().supported &&
        !getBrowserWasmSttClient().isReady() &&
        !isBackendSttHealthyForPractice()
      ) {
        // Kick off WASM warmup in parallel with mic prep & teacher instruction
        // instead of blocking before speaking the cue.
        pendingWasmWarmup = true;
        void awaitSttReadyBeforeListening(STT_WARMUP_WAIT_CAP_MS).catch(
          () => false,
        );
      }
      sttWarmupAttemptedRef.current = true;
      try {
        await speechRecorder.prepare();
        if (!mountedRef.current || generation !== flowGenerationRef.current) {
          speechRecorder.cancel({ retainStream: false });
          return;
        }
        micPreparedRef.current = true;
      } catch (error) {
        if (!mountedRef.current || generation !== flowGenerationRef.current) {
          return;
        }
        micPreparedRef.current = false;
        setMicError(mapMicrophoneErrorMessage(error));
        setFlowState("PAUSED");
        return;
      }
    }

    if (!mountedRef.current || generation !== flowGenerationRef.current) {
      speechRecorder.cancel();
      return;
    }

    setFlowState("INSTRUCTING");
    if (!(await playCue("Con đọc từ trên màn hình nhé.", generation))) return;

    if (!mountedRef.current || generation !== flowGenerationRef.current) {
      return;
    }

    if (pendingWasmWarmup && !getBrowserWasmSttClient().isReady()) {
      await awaitSttReadyBeforeListening(STT_WARMUP_WAIT_CAP_MS).catch(
        () => false,
      );
      if (!mountedRef.current || generation !== flowGenerationRef.current) {
        return;
      }
    }

    await captureWordTurn(generation);
  }, [
    canPlayTarget,
    isPrivateBookSource,
    captureWordTurn,
    clearTimers,
    playCue,
    speechPlayer,
    speechRecorder,
    stopBrowserRecognition,
    stopSelfPlayback,
    word.display_text,
  ]);

  function handlePauseSession(): void {
    flowGenerationRef.current += 1;
    micPreparedRef.current = false;
    cleanupRef.current();
    setIsPlayingPhonics(false);
    setActivePhonicsStep(null);
    setActivePhonicsUnit(null);
    setFlowState("PAUSED");
  }

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (flowState === "NEEDS_RETRY" && retryLoopPaused) {
      practiceActionsRef.current?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    const isSmallScreen =
      window.innerWidth < 768 ||
      Boolean(window.matchMedia?.("(max-width: 767px)").matches);
    if (!isSmallScreen) return;
    if (
      flowState === "PREPARING" ||
      flowState === "INSTRUCTING" ||
      flowState === "LISTENING"
    ) {
      wordCardRef.current?.scrollIntoView?.({
        block: "nearest",
        behavior: "smooth",
      });
    }
  }, [flowState, retryLoopPaused, word.normalized_word]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!isPlayingPhonics && activePhonicsStep === null) return;
    const isSmallScreen =
      window.innerWidth < 768 ||
      Boolean(window.matchMedia?.("(max-width: 767px)").matches);
    if (!isSmallScreen) return;
    phonicsCardRef.current?.scrollIntoView?.({
      block: "nearest",
      behavior: "smooth",
    });
  }, [activePhonicsStep, isPlayingPhonics]);

  useEffect(() => {
    if (!autoStart || !canPlayTarget || didAutoStartRef.current) return;
    const timer = window.setTimeout(() => {
      if (!mountedRef.current || didAutoStartRef.current) return;
      didAutoStartRef.current = true;
      void startHandsFreePractice();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [autoStart, canPlayTarget, startHandsFreePractice]);

  async function handlePlaySample(): Promise<void> {
    if (!canPlayTarget || evaluationRef.current) return;
    if (manualSampleGenerationRef.current === flowGenerationRef.current) return;
    const generation = ++flowGenerationRef.current;
    manualSampleGenerationRef.current = generation;
    clearTimers();
    stopBrowserRecognition();
    speechRecorder.cancel({
      retainStream: !isAndroidNativeSpeechAvailable(),
    });
    setSampleError(null);
    stopSelfPlayback();
    const playbackId = `practice-sample-${(playbackSeqRef.current += 1)}`;
    echoGuard.playbackStarted(playbackId, word.display_text, performance.now());
    try {
      await playWithFirstAudioDeadline(
        (onPlay) =>
          speechPlayer.play(word.display_text, {
            wordSample: true,
            bookId: primarySource?.book_id ?? null,
            pageId: primarySource?.page_id ?? null,
            pageRevisionId: primarySource?.page_revision_id ?? null,
            isPrivateBook: isPrivateBookSource,
            cacheScope: isPrivateBookSource ? "PRIVATE" : "CATALOG",
            onPlay: onHintStart(generation, onPlay),
          }),
        () => echoGuard.discardPlayback(playbackId),
      );
      echoGuard.playbackEnded(playbackId, performance.now());
      if (mountedRef.current && generation === flowGenerationRef.current)
        usedHintRef.current = true;
      if (
        micPreparedRef.current &&
        mountedRef.current &&
        generation === flowGenerationRef.current
      ) {
        await captureWordTurn(generation);
      }
    } catch {
      if (mountedRef.current && generation === flowGenerationRef.current) {
        pauseAfterPlaybackFailure(t("practice.sampleErrorDevice"));
      }
    } finally {
      if (manualSampleGenerationRef.current === generation)
        manualSampleGenerationRef.current = null;
      echoGuard.playbackEnded(playbackId, performance.now());
    }
  }

  function handlePlayPhonics(): void {
    if (!canPlayTarget || isPlayingPhonics || evaluationRef.current) return;
    const generation = ++flowGenerationRef.current;
    clearTimers();
    void runPhonicsGuidance(
      generation,
      micPreparedRef.current,
      false,
      flowState === "PAUSED",
    );
  }

  function handleStopPhonicsOrSample(): void {
    // Mở phần giải nghĩa khi đang nghe phải ngắt mic trước khi đọc ví dụ.
    // Nếu kết quả đã gửi đi, vẫn để lượt chấm và lưu hoàn tất cho đúng bé.
    if (isEvaluatingPronunciation || evaluationRef.current) {
      speechPlayer.stop();
      return;
    }
    flowGenerationRef.current += 1;
    micPreparedRef.current = false;
    cleanupRef.current();
    setIsPlayingPhonics(false);
    setActivePhonicsStep(null);
    setActivePhonicsUnit(null);
    setFlowState(audioTransition("IDLE"));
  }

  async function handlePlaySelfRecording(): Promise<void> {
    if (!recordedBlob) return;
    flowGenerationRef.current += 1;
    clearTimers();
    speechPlayer.stop();
    await toggleSelfPlayback(recordedBlob);
  }

  const stageThemeClass =
    flowState === "SUCCESS"
      ? "border-emerald-300 bg-emerald-50"
      : flowState === "LISTENING" || flowState === "EVALUATING"
        ? "border-amber-300 bg-warning-surface/70"
        : failureLabel === "Đọc sai" &&
            (flowState === "INSTRUCTING" || flowState === "NEEDS_RETRY")
          ? "border-orange-300 bg-orange-50/90"
          : flowState === "NEEDS_RETRY" || flowState === "TECHNICAL_ERROR"
            ? "border-warning/30 bg-warning-surface"
            : "border-border bg-cream";

  const failureDisplay = failureLabel
    ? t(FAILURE_LABEL_KEYS[failureLabel])
    : null;

  const formatPracticeTimestamp = (isoValue: string | null | undefined) => {
    if (!isoValue) return t("practice.timeMissing");
    const parsed = new Date(isoValue);
    if (Number.isNaN(parsed.getTime())) return t("practice.timeInvalid");
    return formatDateTime(parsed, {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: REPORT_TIMEZONE,
    });
  };

  const loadingInstruction =
    flowState === "INSTRUCTING" &&
    !isPlayingPhonics &&
    speechPlayer.state === "loading";
  const waitingToSave =
    pendingSavePayload !== null &&
    (flowState === "TECHNICAL_ERROR" ||
      flowState === "IDLE" ||
      flowState === "PAUSED");
  const stageLabel = waitingToSave
    ? t("practice.stageSavePending")
    : flowState === "SUCCESS"
      ? t("practice.stageCorrect")
      : flowState === "PREPARING"
        ? t("practice.stagePreparing")
        : flowState === "INSTRUCTING"
          ? loadingInstruction
            ? t("practice.stageLoadingVoice")
            : t("practice.stageInstructing")
          : speechPlayer.isPlaying
            ? t("practice.stageSample")
            : flowState === "LISTENING"
              ? t("practice.stageListening")
              : flowState === "EVALUATING" || flowState === "SAVING"
                ? t("practice.stageEvaluating")
                : flowState === "NEEDS_RETRY" || flowState === "TECHNICAL_ERROR"
                  ? (failureDisplay ?? t("practice.stageRetry"))
                  : t("practice.stageIdle", { alias: child.alias });

  const statusBadgeClass = PRACTICE_STATUS_CLASSES[effectiveStatus];
  const practicePending =
    flowState === "PREPARING" || isEvaluatingPronunciation;
  const isBusyActive =
    practicePending ||
    flowState === "INSTRUCTING" ||
    flowState === "LISTENING" ||
    isPlayingPhonics;

  return (
    <section
      aria-labelledby="practice-word-heading"
      className="mx-auto flex w-full max-w-[780px] flex-col gap-4 rounded-3xl border border-border bg-white p-4 shadow-sm sm:gap-6 sm:rounded-card sm:p-8"
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-border pb-3 sm:gap-3 sm:pb-4">
        <Button
          className="sm:w-auto"
          onClick={() => {
            flowGenerationRef.current += 1;
            cleanupRef.current();
            onClose();
          }}
          size="compact"
          variant="secondary"
        >
          <ArrowLeft aria-hidden="true" className="viread-rtl-flip size-4" />
          {t("practice.backToList")}
        </Button>

        <div className="flex flex-wrap items-center gap-2">
          <VoiceEngineBadge compact />
          <ReadingVoiceSettings
            childId={child.id}
            triggerFullWidth={false}
            triggerClassName="rounded-xl"
            disabled={practicePending || flowState === "LISTENING"}
            fallbackNotice={speechPlayer.fallbackNotice}
            isPreviewing={speechPlayer.isPlaying && !speechPlayer.isPaused}
            onOpen={() => {
              flowGenerationRef.current += 1;
              cleanupRef.current();
              setIsPlayingPhonics(false);
              setFlowState((prev) => (prev === "INSTRUCTING" ? "IDLE" : prev));
            }}
            onPreview={(sample) => {
              flowGenerationRef.current += 1;
              clearTimers();
              stopBrowserRecognition();
              speechPlayer.stop();
              return speechPlayer.play(sample, {
                coaching: true,
                cacheScope: "COACHING",
                isPrivateBook: false,
                bypassSessionLock: true,
                utteranceKind: "voice_preview",
              });
            }}
            onStopPreview={() => {
              flowGenerationRef.current += 1;
              clearTimers();
              speechPlayer.stop();
            }}
          />
          {wordIndexInQueue >= 0 ? (
            <span className="rounded-full bg-surface-subtle px-3 py-1 text-xs font-bold text-muted">
              {t("practice.wordPosition", {
                current: wordIndexInQueue + 1,
                total: words.length,
              })}
            </span>
          ) : null}
          <span
            className={`rounded-full border px-3 py-1 text-xs font-extrabold ${statusBadgeClass}`}
          >
            {t(PRACTICE_STATUS_KEYS[effectiveStatus])}
          </span>
        </div>
      </div>

      {primarySource?.book_title ? (
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
          <BookOpen aria-hidden="true" className="size-4 text-primary" />
          <span
            className="viread-learning-content font-bold text-ink"
            dir="ltr"
            lang="vi"
          >
            {primarySource.book_title}
          </span>
          {primarySource.page_number ? (
            <span>
              {t("practice.pageNumber", { page: primarySource.page_number })}
            </span>
          ) : null}
          {primarySource.context_phrase ? (
            <span
              className="viread-learning-content rounded-control bg-surface-subtle px-2.5 py-0.5 text-xs italic text-muted"
              dir="ltr"
              lang="vi"
            >
              “{primarySource.context_phrase}”
            </span>
          ) : null}
        </div>
      ) : null}

      <div
        ref={wordCardRef}
        data-capture-ms={latestResult?.audio_duration_ms ?? undefined}
        data-evaluation-ms={evaluationDurationMs ?? undefined}
        className={`flex flex-col items-center gap-4 rounded-card border px-5 py-6 text-center transition-colors sm:py-8 ${stageThemeClass}`}
      >
        <p
          className="inline-flex items-center gap-2 text-sm font-extrabold text-primary"
          aria-live="polite"
        >
          {isEvaluatingPronunciation ||
          isPlayingPhonics ||
          loadingInstruction ? (
            <span
              aria-label={stageLabel}
              data-testid={
                isEvaluatingPronunciation
                  ? "practice-evaluating-progress"
                  : loadingInstruction
                    ? "practice-voice-progress"
                    : "practice-phonics-progress"
              }
              role="progressbar"
            >
              <LoaderCircle
                aria-hidden="true"
                className="size-4 motion-safe:animate-spin"
              />
            </span>
          ) : null}
          {stageLabel}
        </p>

        {failureDisplay &&
        failureDisplay !== stageLabel &&
        flowState !== "SUCCESS" ? (
          <span className="rounded-full border border-warning/30 bg-white/90 px-3 py-0.5 text-xs font-extrabold text-ink">
            {failureDisplay}
          </span>
        ) : null}
        {phraseTurn && contextPhrase && flowState !== "SUCCESS" ? (
          <p
            className="viread-learning-content rounded-control bg-white px-4 py-2 text-xl font-bold text-ink"
            data-testid="practice-phrase-prompt"
            dir="ltr"
            lang="vi"
          >
            {contextPhrase}
          </p>
        ) : null}

        <h2
          className="viread-learning-content text-5xl font-black tracking-tight text-ink sm:text-6xl"
          dir="ltr"
          id="practice-word-heading"
          lang="vi"
        >
          {word.display_text}
        </h2>

        <p aria-live="polite" className="max-w-md text-base font-bold text-ink">
          {waitingToSave
            ? submitError
            : !canPlayTarget
              ? t("practice.sampleErrorGeneric")
              : flowState === "PREPARING"
                ? t("practice.promptPreparing")
                : flowState === "INSTRUCTING"
                  ? loadingInstruction
                    ? t("practice.promptLoadingVoice", {
                        listening: t("practice.stageListening"),
                      })
                    : adaptTextToTeacherPersona(
                        coachCue ?? t("practice.promptInstructingFallback"),
                        teacherPersona.gender,
                      )
                  : flowState === "LISTENING"
                    ? phraseTurn
                      ? t("practice.promptListeningPhrase")
                      : t("practice.promptListeningWord")
                    : flowState === "EVALUATING" || flowState === "SAVING"
                      ? t("practice.promptEvaluating")
                      : flowState === "SUCCESS"
                        ? latestResult?.feedback_message
                          ? adaptTextToTeacherPersona(
                              latestResult.feedback_message,
                              teacherPersona.gender,
                            )
                          : VOICE_PROMPTS.correctPraise()
                        : flowState === "NEEDS_RETRY"
                          ? retryLoopPaused
                            ? failureLabel === "Máy đang bận"
                              ? t("practice.promptDeviceBusy", {
                                  action: t("practice.continueTry"),
                                })
                              : t("practice.promptLoopPaused", { prefix: "" })
                            : latestResult?.feedback_message
                              ? adaptTextToTeacherPersona(
                                  latestResult.feedback_message,
                                  teacherPersona.gender,
                                )
                              : VOICE_PROMPTS.retryGentle(word.display_text)
                          : flowState === "TECHNICAL_ERROR"
                            ? latestResult?.feedback_message
                              ? adaptTextToTeacherPersona(
                                  latestResult.feedback_message,
                                  teacherPersona.gender,
                                )
                              : VOICE_PROMPTS.technicalFallback()
                            : flowState === "PAUSED"
                              ? t("practice.promptPaused")
                              : t("practice.promptIdle")}
        </p>

        {latestResult?.spoken_transcript ? (
          <p className="rounded-full bg-white/85 px-4 py-1 text-sm font-semibold text-muted">
            {t("practice.heardFinalPrefix")}
            <span className="viread-learning-content" dir="ltr" lang="vi">
              “{latestResult.spoken_transcript}”
            </span>
          </p>
        ) : flowState === "LISTENING" && liveTranscript ? (
          <p className="rounded-full bg-white/85 px-4 py-1 text-sm font-semibold text-muted">
            {t("practice.heardLivePrefix")}
            <span className="viread-learning-content" dir="ltr" lang="vi">
              “{liveTranscript}”
            </span>
          </p>
        ) : null}

        {flowState === "SUCCESS" && effectiveStatus === "COMPLETED" ? (
          <div className="inline-flex items-center gap-2 rounded-full bg-emerald-600 px-4 py-1.5 text-sm font-extrabold text-white">
            <CheckCircle2 aria-hidden="true" className="size-4" />
            {t("practice.wordCompletedBadge")}
          </div>
        ) : null}

        {masteryOutcome ? (
          <span
            className="rounded-full border border-border bg-white px-3.5 py-1 text-xs font-extrabold text-primary"
            data-mastery-outcome={masteryOutcome}
            data-testid="word-mastery-outcome"
          >
            {t(`practice.mastery.${masteryOutcome}`)}
          </span>
        ) : null}
      </div>

      {sampleError ? (
        <StatusMessage tone="warning">{sampleError}</StatusMessage>
      ) : null}
      {micError ? (
        <StatusMessage tone="warning">{micError}</StatusMessage>
      ) : null}
      {playbackError ? (
        <StatusMessage tone="warning">{playbackError}</StatusMessage>
      ) : null}

      <div
        ref={practiceActionsRef}
        className="flex scroll-mb-28 flex-col items-stretch justify-center gap-3 sm:scroll-mb-6 sm:flex-row sm:flex-wrap"
      >
        {!canPlayTarget ? (
          nextWordTarget &&
          nextWordTarget.normalized_word !== word.normalized_word ? (
            <Button
              className="min-h-14 flex-1 rounded-2xl"
              onClick={() =>
                onSelectWord(nextWordTarget.normalized_word, {
                  autoStart: false,
                })
              }
            >
              {t("practice.nextWord")}
            </Button>
          ) : null
        ) : flowState === "LISTENING" ? (
          <>
            <Button
              className="min-h-14 flex-1 rounded-2xl text-base font-extrabold"
              onClick={() =>
                void finalizeCaptureAndEvaluate(flowGenerationRef.current)
              }
              variant="primary"
            >
              <Square aria-hidden="true" className="size-5 fill-current" />
              {t("practice.stopRecording")}
            </Button>
            <Button
              className="min-h-14 rounded-2xl sm:w-auto"
              onClick={handlePauseSession}
              variant="secondary"
            >
              <Pause aria-hidden="true" className="size-4" />
              {t("practice.pause")}
            </Button>
          </>
        ) : flowState === "PREPARING" ||
          flowState === "INSTRUCTING" ||
          flowState === "EVALUATING" ||
          flowState === "SAVING" ? (
          <Button
            className="min-h-14 rounded-2xl sm:w-auto"
            onClick={handlePauseSession}
            variant="secondary"
          >
            <Pause aria-hidden="true" className="size-4" />
            {t("practice.pause")}
          </Button>
        ) : flowState === "SUCCESS" ? (
          <>
            {nextWordTarget &&
            nextWordTarget.normalized_word !== word.normalized_word ? (
              <Button
                className="min-h-14 flex-1 rounded-2xl text-base font-extrabold"
                onClick={() => {
                  clearTimers();
                  onSelectWord(nextWordTarget.normalized_word, {
                    autoStart: true,
                  });
                }}
              >
                <Sparkles aria-hidden="true" className="size-5" />
                {t("practice.nextWordWithText", {
                  word: nextWordTarget.display_text,
                })}
                <ArrowRight
                  aria-hidden="true"
                  className="viread-rtl-flip size-4"
                />
              </Button>
            ) : (
              <Button
                className="min-h-14 flex-1 rounded-2xl text-base font-extrabold"
                onClick={() => {
                  clearTimers();
                  onClose();
                }}
              >
                <CheckCircle2 aria-hidden="true" className="size-5" />
                {t("practice.finishPractice")}
              </Button>
            )}
            <Button
              className="min-h-14 rounded-2xl sm:w-auto"
              onClick={() => void startHandsFreePractice()}
              variant="secondary"
            >
              <RotateCcw aria-hidden="true" className="size-4" />
              {t("practice.rereadWord")}
            </Button>
          </>
        ) : waitingToSave && pendingSavePayload ? (
          <>
            <Button
              className="min-h-14 flex-1 rounded-2xl text-base font-extrabold"
              onClick={() => {
                if (evaluationRef.current) return;
                const generation = ++flowGenerationRef.current;
                clearTimers();
                speechPlayer.stop();
                stopSelfPlayback();
                void submitEvaluation(pendingSavePayload, generation);
              }}
            >
              <RotateCcw aria-hidden="true" className="size-5" />
              {t("practice.saveResultAction")}
            </Button>
            <Button
              className="min-h-14 rounded-2xl sm:w-auto"
              onClick={() => void startHandsFreePractice()}
              variant="secondary"
            >
              <Mic aria-hidden="true" className="size-5" />
              {t("practice.rereadWord")}
            </Button>
          </>
        ) : flowState === "NEEDS_RETRY" && retryLoopPaused ? (
          <>
            <Button
              className="min-h-14 flex-1 rounded-2xl text-base font-extrabold"
              onClick={() => void startHandsFreePractice()}
            >
              <Mic aria-hidden="true" className="size-5" />
              {t("practice.continueTry")}
            </Button>
            {nextWordTarget &&
            nextWordTarget.normalized_word !== word.normalized_word ? (
              <Button
                className="min-h-14 rounded-2xl sm:w-auto"
                onClick={() => {
                  handlePauseSession();
                  onSelectWord(nextWordTarget.normalized_word, {
                    autoStart: true,
                  });
                }}
                variant="secondary"
              >
                {t("practice.nextWord")}
              </Button>
            ) : null}
            <Button
              className="min-h-14 rounded-2xl sm:w-auto"
              onClick={handlePauseSession}
              variant="secondary"
            >
              {t("practice.pause")}
            </Button>
          </>
        ) : (
          <Button
            className="min-h-14 flex-1 rounded-2xl text-base font-extrabold"
            onClick={() => void startHandsFreePractice()}
          >
            <Mic aria-hidden="true" className="size-5" />
            {flowState === "PAUSED"
              ? t("practice.resumePractice")
              : flowState === "NEEDS_RETRY" || flowState === "TECHNICAL_ERROR"
                ? t("practice.retryWord")
                : t("practice.startPractice")}
          </Button>
        )}

        {canPlayTarget ? (
          <Button
            className="min-h-14 rounded-2xl sm:w-auto"
            disabled={isBusyActive}
            onClick={() => void handlePlaySample()}
            variant="secondary"
          >
            <Volume2 aria-hidden="true" className="size-5" />
            {t("practice.listenSample")}
          </Button>
        ) : null}

        {recordedBlob ? (
          <Button
            className="min-h-14 rounded-2xl sm:w-auto"
            disabled={isBusyActive}
            onClick={() => void handlePlaySelfRecording()}
            variant="quiet"
          >
            <Play aria-hidden="true" className="size-4" />
            {isPlayingSelf
              ? t("practice.stopSelfPlayback")
              : t("practice.playSelfPlayback")}
          </Button>
        ) : null}
      </div>

      <div ref={phonicsCardRef}>
        <PhonicsLessonCard
          activeStepIndex={activePhonicsStep}
          activeUnitIndex={activePhonicsUnit}
          bookId={primarySource?.book_id}
          childAlias={child.alias}
          childGrade={child.grade}
          childId={child.id}
          contextSentence={glossaryContext}
          glossarySpeechPlayer={speechPlayer}
          glossaryWord={word.display_text}
          isListeningRetry={flowState === "LISTENING"}
          practicePending={practicePending}
          privateSource={!isPublicBookSource}
          isPlayingPhonics={isPlayingPhonics}
          isPlayingWord={speechPlayer.isPlaying && !isPlayingPhonics}
          isPreparing={isPlayingPhonics && speechPlayer.state === "loading"}
          lesson={phonicsLesson}
          onPlayPhonics={handlePlayPhonics}
          onPlayWord={() => void handlePlaySample()}
          onStartRetry={() => void startHandsFreePractice()}
          onStopAudio={handleStopPhonicsOrSample}
          pageId={primarySource?.page_id}
        />
      </div>

      <details className="group rounded-2xl border border-border bg-canvas/70 px-4 py-2 text-sm">
        <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 font-bold text-ink">
          <span>
            {t("practice.historySummary", { count: historyItems.length })}
          </span>
          <ChevronDown
            aria-hidden="true"
            className="size-4 shrink-0 text-muted transition-transform group-open:rotate-180"
          />
        </summary>
        <div className="mt-2.5 border-t border-border pt-3">
          {historyLoading ? (
            <p className="text-xs text-muted">{t("practice.historyLoading")}</p>
          ) : !historyStorageReady && historyItems.length === 0 ? (
            <p className="text-xs text-muted">
              {t("practice.historyUnavailable")}
            </p>
          ) : historyItems.length === 0 ? (
            <p className="text-xs text-muted">{t("practice.historyEmpty")}</p>
          ) : (
            <>
              <ul className="space-y-1.5 text-xs text-[#526970]">
                {(() => {
                  const totalHistoryPages = Math.max(
                    1,
                    Math.ceil(historyItems.length / HISTORY_PAGE_SIZE),
                  );
                  const safeHistoryPage = Math.min(
                    Math.max(1, historyPage),
                    totalHistoryPages,
                  );
                  return historyItems
                    .slice(
                      (safeHistoryPage - 1) * HISTORY_PAGE_SIZE,
                      safeHistoryPage * HISTORY_PAGE_SIZE,
                    )
                    .map((item) => (
                      <li
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-white px-3 py-2"
                        key={item.attempt_id}
                      >
                        <span className="font-bold text-[#213C42]">
                          {t("practice.attemptNumber", {
                            number: item.attempt_number,
                          })}
                          {item.assessment_status
                            ? t(ASSESSMENT_LABEL_KEYS[item.assessment_status])
                            : t("practice.attemptInProgress")}
                        </span>
                        <span>
                          {item.spoken_transcript ? (
                            <>
                              <span
                                className="viread-learning-content"
                                dir="ltr"
                                lang="vi"
                              >
                                “{item.spoken_transcript}”
                              </span>
                              {" · "}
                            </>
                          ) : (
                            ""
                          )}
                          {formatPracticeTimestamp(
                            item.completed_at ?? item.started_at,
                          )}
                        </span>
                      </li>
                    ));
                })()}
              </ul>
              <PaginationBar
                className="mt-2.5"
                compact
                onPageChange={setHistoryPage}
                page={Math.min(
                  Math.max(1, historyPage),
                  Math.max(
                    1,
                    Math.ceil(historyItems.length / HISTORY_PAGE_SIZE),
                  ),
                )}
                pageSize={HISTORY_PAGE_SIZE}
                total={historyItems.length}
              />
            </>
          )}
        </div>
      </details>

      <details
        className="rounded-2xl border border-amber-200/80 bg-amber-50/40 px-4 py-3 text-sm"
        data-testid="practice-regional-profile-details"
      >
        <summary className="cursor-pointer font-bold text-[#213C42]">
          {tDialect("practiceProfileToggle")}
        </summary>
        <div className="mt-3">
          <RegionalPhoneticProfileCard
            childAlias={child.alias}
            childId={child.id}
            compact
          />
        </div>
      </details>
    </section>
  );
}
