"use client";

import {
  ArrowRight,
  CheckCircle2,
  LoaderCircle,
  Mic,
  MicOff,
  RefreshCw,
  Sparkles,
  Volume2,
  XCircle,
} from "lucide-react";
import Image from "next/image";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { BookChildHeader } from "@/components/books/book-child-header";
import { AiProgressBar } from "@/components/common/ai-progress-bar";
import { Button } from "@/components/common/button";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { ReadingVoiceSettings } from "@/components/reading/reading-voice-settings";
import { VoiceEngineBadge } from "@/components/reading/voice-engine-badge";
import { useAiProgress } from "@/hooks/use-ai-progress";
import { useTranslations } from "@/hooks/use-i18n";
import { useReadingServices } from "@/hooks/use-reading-services";
import { useSpeechPlayer } from "@/hooks/use-speech-player";
import { useTeacherPersona } from "@/hooks/use-teacher-persona";
import { invalidateApiReadCacheByPrefix } from "@/lib/api/read-cache";
import { isServiceError } from "@/lib/api/service-error";
import { createSpeechService } from "@/lib/api/speech-service";
import {
  detectBrowserWasmSttSupport,
  getBrowserWasmSttClient,
} from "@/lib/reading/browser-wasm-stt";
import {
  isInjectedTestSpeechRecognition,
  resolveLocalFirstSpeechRecognitionConstructor,
} from "@/lib/reading/local-segment-speech-recognition";
import { isAndroidNativeSpeechAvailable } from "@/lib/reading/native-speech-bridge";
import {
  getActiveSessionVoiceLock,
  getEffectiveTeacherPersona,
  getEffectiveVoiceId,
  lockSessionVoice,
  setActiveVoiceSession,
} from "@/lib/reading/session-voice-lock";
import { getSpeechPreferences } from "@/lib/reading/speech-preferences";
import {
  analyzeComprehensionVoiceInput,
  choiceLetterForSpeech,
  type ComprehensionVoiceAnalysis,
} from "@/lib/reading/comprehension-voice-matcher";
import { EchoGuard } from "@/lib/reading/echo-guard";
import { InteractivePromptSelector } from "@/lib/reading/interactive-prompts";
import { parseVoiceIntent } from "@/lib/reading/voice-intent";
import {
  getFreshVoiceEngineHealth,
  getVoiceEngineHealthForRouting,
} from "@/lib/reading/voice-engine-status";
import { adaptTextToTeacherPersona } from "@/lib/reading/voice-persona";
import {
  awaitSttReadyBeforeListening,
  preloadReadingVoiceEngines,
} from "@/lib/reading/voice-preloader";
import { cn } from "@/lib/utils/cn";
import type { ChildProfileDTO } from "@/types/child";
import type {
  ComprehensionAnswerResultDTO,
  ComprehensionChoiceUI,
  ComprehensionQuestionViewModelUI,
} from "@/types/reading";

interface ComprehensionQuestionProps {
  child: ChildProfileDTO;
  onComplete: () => void;
  sessionId: string;
}

type QuestionLoadState =
  | { status: "loading" }
  | { status: "ready"; value: ComprehensionQuestionViewModelUI }
  | { status: "error" };

type VoicePhase = "idle" | "reading" | "listening" | "paused";

export type ComprehensionChoiceVisualState =
  "default" | "checking" | "correct" | "wrong";

interface BrowserSpeechRecognitionAlternative {
  readonly transcript?: string;
  readonly confidence?: number;
}
interface BrowserSpeechRecognitionResult {
  readonly isFinal?: boolean;
  readonly length?: number;
  readonly epoch?: number;
  readonly onsetAt?: number | null;
  readonly audioEndedAt?: number | null;
  readonly sessionId?: string | null;
  readonly pageId?: string | null;
  readonly turnId?: string;
  readonly segmentId?: string;
  readonly [index: number]: BrowserSpeechRecognitionAlternative | undefined;
}
interface BrowserSpeechRecognitionEvent {
  readonly resultIndex?: number;
  readonly results: ArrayLike<BrowserSpeechRecognitionResult>;
}
interface BrowserSpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort?: () => void;
}
type BrowserSpeechRecognitionCtor = new () => BrowserSpeechRecognition;

const QUIZ_SILENCE_FLUSH_MS = 550;
const QUIZ_MAX_ALTERNATIVES = 3;

function normalizeAnswerCompare(value: string): string {
  return value.normalize("NFC").trim().toLowerCase();
}

export function matchesCorrectChoice(
  choice: ComprehensionChoiceUI,
  correctAnswer: string | null | undefined,
): boolean {
  if (!correctAnswer) return false;
  const target = normalizeAnswerCompare(correctAnswer);
  if (!target) return false;
  return (
    normalizeAnswerCompare(choice.value) === target ||
    normalizeAnswerCompare(choice.label) === target ||
    normalizeAnswerCompare(choice.id) === target
  );
}

export function resolveChoiceVisualState(params: {
  readonly choice: ComprehensionChoiceUI;
  readonly selectedAnswer: string | null;
  readonly isSubmitting: boolean;
  readonly settlingChoiceId: string | null;
  readonly result: ComprehensionAnswerResultDTO | null;
}): ComprehensionChoiceVisualState {
  const { choice, selectedAnswer, isSubmitting, settlingChoiceId, result } =
    params;
  const isSelected = selectedAnswer === choice.value;
  if ((isSelected && isSubmitting) || settlingChoiceId === choice.id) {
    return "checking";
  }
  if (isSelected && result?.is_correct === true) {
    return "correct";
  }
  if (isSelected && result?.is_correct === false) {
    return "wrong";
  }
  if (
    result?.is_correct === false &&
    matchesCorrectChoice(choice, result.correct_answer)
  ) {
    return "correct";
  }
  return "default";
}

function buildQuestionKeyterms(
  value: ComprehensionQuestionViewModelUI,
): readonly string[] {
  const terms = new Set<string>([
    "đáp án A",
    "đáp án B",
    "đáp án C",
    "bê",
    "xê",
    "bờ",
    "cờ",
  ]);
  value.choices.forEach((choice, idx) => {
    const letter = choiceLetterForSpeech(choice, idx);
    terms.add(letter);
    terms.add(`đáp án ${letter}`);
    const label = choice.label.normalize("NFC").trim();
    if (label) {
      terms.add(label);
    }
  });
  return Array.from(terms);
}

interface NormalizedSpeechAlternative {
  readonly transcript: string;
  readonly confidence: number | undefined;
}

function extractSpeechAlternatives(
  item: BrowserSpeechRecognitionResult,
): readonly NormalizedSpeechAlternative[] {
  const count = Math.min(5, Math.max(item.length ?? 0, item[0] ? 1 : 0));
  const out: NormalizedSpeechAlternative[] = [];
  for (let i = 0; i < count; i += 1) {
    const raw = item[i];
    const transcript = (raw?.transcript ?? "").normalize("NFC").trim();
    if (!transcript) continue;
    const confidence = raw?.confidence;
    if (typeof confidence === "number" && confidence > 0 && confidence < 0.35) {
      continue;
    }
    out.push({ transcript, confidence });
  }
  return out;
}

type ResolvedSpeechAlternative =
  | { readonly kind: "empty" }
  | { readonly kind: "echo_blocked" }
  | { readonly kind: "skip"; readonly transcript: string }
  | {
      readonly kind: "analysis";
      readonly transcript: string;
      readonly analysis: ComprehensionVoiceAnalysis;
    }
  | { readonly kind: "none"; readonly transcript: string };

function resolveBestSpeechAlternative(
  item: BrowserSpeechRecognitionResult,
  choices: readonly ComprehensionChoiceUI[],
  echoGuard: EchoGuard,
): ResolvedSpeechAlternative {
  const alts = extractSpeechAlternatives(item);
  if (!alts.length) return { kind: "empty" };

  const onsetAt =
    typeof item.onsetAt === "number" && Number.isFinite(item.onsetAt)
      ? item.onsetAt
      : null;
  const audioEndedAt =
    typeof item.audioEndedAt === "number" && Number.isFinite(item.audioEndedAt)
      ? item.audioEndedAt
      : null;
  const now = performance.now();

  if (
    !echoGuard.evaluate({
      text: alts[0].transcript,
      receivedAt: now,
      onsetAt,
      audioEndedAt,
    }).accept
  ) {
    return { kind: "echo_blocked" };
  }

  let fallbackClarification: {
    readonly transcript: string;
    readonly analysis: ComprehensionVoiceAnalysis;
  } | null = null;

  for (let i = 0; i < alts.length; i += 1) {
    const candidate = alts[i];
    if (
      i > 0 &&
      !echoGuard.evaluate({
        text: candidate.transcript,
        receivedAt: now,
        onsetAt,
        audioEndedAt,
      }).accept
    ) {
      continue;
    }
    if (isSkipQuestionVoiceCommand(candidate.transcript)) {
      return { kind: "skip", transcript: candidate.transcript };
    }
    const analysis = analyzeComprehensionVoiceInput(
      candidate.transcript,
      choices,
    );
    if (i === 0 && analysis.type !== "NONE") {
      return { kind: "analysis", transcript: candidate.transcript, analysis };
    }
    if (
      i > 0 &&
      (analysis.type === "CHOICE" ||
        analysis.type === "REPLAY" ||
        analysis.type === "STOP")
    ) {
      return { kind: "analysis", transcript: candidate.transcript, analysis };
    }
    if (i > 0 && analysis.type !== "NONE" && !fallbackClarification) {
      fallbackClarification = { transcript: candidate.transcript, analysis };
    }
  }

  if (fallbackClarification) {
    return {
      kind: "analysis",
      transcript: fallbackClarification.transcript,
      analysis: fallbackClarification.analysis,
    };
  }
  return { kind: "none", transcript: alts[0].transcript };
}

function getSpeechRecognitionCtor(): BrowserSpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: BrowserSpeechRecognitionCtor;
    webkitSpeechRecognition?: BrowserSpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

function hasBrowserAudioOrVoiceApi(): boolean {
  if (typeof window === "undefined") return false;
  const win = window as unknown as {
    AudioContext?: unknown;
    webkitAudioContext?: unknown;
  };
  return (
    Boolean(getSpeechRecognitionCtor()) ||
    isAndroidNativeSpeechAvailable() ||
    typeof win.AudioContext === "function" ||
    typeof win.webkitAudioContext === "function" ||
    Boolean(window.speechSynthesis?.getVoices?.().length)
  );
}

const REMIND_SILENCE_MS = 10_000;
const SECOND_REMIND_SILENCE_MS = 12_000;
const MAX_SILENCE_REMINDERS = 2;
const BARE_LETTER_SETTLE_MS = 260;

function hasQuizVoiceCapabilities(): boolean {
  if (typeof window === "undefined") return false;
  return (
    Boolean(getSpeechRecognitionCtor()) ||
    isAndroidNativeSpeechAvailable() ||
    typeof window.AudioContext === "function" ||
    Boolean(window.speechSynthesis?.getVoices?.().length)
  );
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
  );
}

function isSkipQuestionVoiceCommand(transcript: string): boolean {
  if (parseVoiceIntent(transcript).type === "SKIP") {
    return true;
  }
  const normalized = transcript
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return /^(?:(?:cô|thầy)\s+)?(?:ơi\s+)?(?:cho\s+(?:con|bé|em)\s+)?bỏ\s+qua(?:\s+câu(?:\s+này)?)?(?:\s+(?:ạ|nhé|nha|đi))?$/u.test(
    normalized,
  );
}

export function ComprehensionQuestion({
  child,
  onComplete,
  sessionId,
}: ComprehensionQuestionProps) {
  const t = useTranslations("reading");
  const tCommon = useTranslations("common");
  const { comprehensionService } = useReadingServices();
  const teacherPersona = useTeacherPersona();
  const speechService = useMemo(() => createSpeechService(), []);
  const speechPlayer = useSpeechPlayer();
  const echoGuard = useMemo(() => new EchoGuard(), []);
  const prompts = useMemo(() => new InteractivePromptSelector(), []);

  const [loadKey, setLoadKey] = useState(0);
  const [loadState, setLoadState] = useState<QuestionLoadState>({
    status: "loading",
  });
  const [selectedAnswer, setSelectedAnswer] = useState<string | null>(null);
  const [result, setResult] = useState<ComprehensionAnswerResultDTO | null>(
    null,
  );
  const [isSubmitting, setIsSubmitting] = useState(false);
  const questionGenProgress = useAiProgress({
    active: loadState.status === "loading",
    stages: [
      { atPct: 0, label: tCommon("aiProgress.generatingQuestion") },
      { atPct: 58, label: tCommon("aiProgress.analyzing") },
      { atPct: 86, label: tCommon("aiProgress.finalizing") },
    ],
    expectedDurationMs: 6_000,
  });
  const evalAnswerProgress = useAiProgress({
    active: isSubmitting,
    stages: [
      { atPct: 0, label: tCommon("aiProgress.evaluatingAnswer") },
      { atPct: 72, label: tCommon("aiProgress.finalizing") },
    ],
    expectedDurationMs: 3_500,
  });
  const [progress, setProgress] = useState<{
    position?: number;
    total?: number;
  }>({});
  const [readingChoiceId, setReadingChoiceId] = useState<string | null>(null);
  const [previewChoiceId, setPreviewChoiceId] = useState<string | null>(null);
  const [settlingChoiceId, setSettlingChoiceId] = useState<string | null>(null);
  const [lastHeardTranscript, setLastHeardTranscript] = useState<string | null>(
    null,
  );
  const [voicePhase, setVoicePhase] = useState<VoicePhase>("idle");
  const [voicePausedByUser, setVoicePausedByUser] = useState(false);
  const [feedbackNote, setFeedbackNote] = useState<string | null>(null);
  const [wrongCount, setWrongCount] = useState(0);
  const [eliminatedValues, setEliminatedValues] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [revealedHint, setRevealedHint] = useState<string | null>(null);
  const [feedbackPreserveVerbatim, setFeedbackPreserveVerbatim] =
    useState(false);

  const mountedRef = useRef(false);
  const flowGenRef = useRef(0);
  const listeningGenRef = useRef(0);
  const isReadingPromptsRef = useRef(false);
  const armReminderAfterReadRef = useRef<(() => void) | null>(null);
  const playbackSeqRef = useRef(0);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const prefetchAbortRef = useRef<AbortController | null>(null);
  const remindTimerRef = useRef<number | null>(null);
  const voiceSettleTimerRef = useRef<number | null>(null);
  const restartTimerRef = useRef<number | null>(null);
  const silenceReminderCountRef = useRef(0);
  const isSubmittingRef = useRef(false);
  const solvedQuestionIdRef = useRef<string | null>(null);
  const advancingQuestionIdRef = useRef<string | null>(null);
  const wrongCountRef = useRef(0);
  const eliminatedValuesRef = useRef<Set<string>>(new Set());
  const choiceButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const feedbackRef = useRef<HTMLDivElement | null>(null);
  const voicePausedRef = useRef(false);
  const pausedByVisibilityRef = useRef(false);
  const activeQuestionRef = useRef<ComprehensionQuestionViewModelUI | null>(
    null,
  );
  const hasNextQuestionRef = useRef(false);
  const onCompleteRef = useRef(onComplete);
  const speechPlayerRef = useRef(speechPlayer);

  const clearRemindTimer = useCallback(() => {
    if (remindTimerRef.current !== null) {
      window.clearTimeout(remindTimerRef.current);
      remindTimerRef.current = null;
    }
  }, []);

  const clearVoiceSettleTimer = useCallback(() => {
    if (voiceSettleTimerRef.current !== null) {
      window.clearTimeout(voiceSettleTimerRef.current);
      voiceSettleTimerRef.current = null;
    }
    setSettlingChoiceId(null);
  }, []);

  const clearRestartTimer = useCallback(() => {
    if (restartTimerRef.current !== null) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
  }, []);

  const stopVoiceRecognition = useCallback(() => {
    isReadingPromptsRef.current = false;
    listeningGenRef.current = 0;
    armReminderAfterReadRef.current = null;
    clearRemindTimer();
    clearVoiceSettleTimer();
    clearRestartTimer();
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        if (typeof rec.abort === "function") {
          rec.abort();
        } else {
          rec.stop();
        }
      } catch {
        // Already stopped
      }
    }
  }, [clearRemindTimer, clearRestartTimer, clearVoiceSettleTimer]);

  const stopAllVoice = useCallback(() => {
    flowGenRef.current += 1;
    prefetchAbortRef.current?.abort();
    prefetchAbortRef.current = null;
    stopVoiceRecognition();
    speechPlayerRef.current.stop();
    setReadingChoiceId(null);
    setPreviewChoiceId(null);
    setSettlingChoiceId(null);
  }, [stopVoiceRecognition]);

  useEffect(() => {
    mountedRef.current = true;
    lockSessionVoice(sessionId);
    void preloadReadingVoiceEngines();
    const cleanupVoice = () => {
      flowGenRef.current += 1;
      isReadingPromptsRef.current = false;
      listeningGenRef.current = 0;
      armReminderAfterReadRef.current = null;
      prefetchAbortRef.current?.abort();
      prefetchAbortRef.current = null;
      clearRemindTimer();
      clearVoiceSettleTimer();
      clearRestartTimer();
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      if (rec) {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        try {
          if (typeof rec.abort === "function") {
            rec.abort();
          } else {
            rec.stop();
          }
        } catch {
          // ignore
        }
      }
      speechPlayerRef.current.stop();
    };
    const handlePageHide = () => {
      cleanupVoice();
    };
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("pagehide", handlePageHide);
      setActiveVoiceSession(null);
      cleanupVoice();
    };
  }, [clearRemindTimer, clearRestartTimer, clearVoiceSettleTimer, sessionId]);

  const speakGuarded = useCallback(
    async (
      text: string,
      gen: number,
      options?: { readonly adaptPersona?: boolean },
    ): Promise<boolean> => {
      if (!mountedRef.current || gen !== flowGenRef.current) return false;
      const spokenText =
        options?.adaptPersona === false
          ? text
          : adaptTextToTeacherPersona(
              text,
              getEffectiveTeacherPersona().gender,
            );
      const id = `quiz-tts-${(playbackSeqRef.current += 1)}`;
      echoGuard.playbackStarted(id, spokenText, performance.now());
      try {
        await speechPlayerRef.current.play(spokenText, { coaching: true });
        return mountedRef.current && gen === flowGenRef.current;
      } catch {
        return mountedRef.current && gen === flowGenRef.current;
      } finally {
        echoGuard.playbackEnded(id, performance.now());
      }
    },
    [echoGuard],
  );

  // Remembered across reloads so the progress bar does not jump while loading.
  const questionPosition = progress.position;
  const questionTotal = progress.total;
  const hasNextQuestion =
    questionPosition !== undefined &&
    questionTotal !== undefined &&
    questionPosition < questionTotal;

  const advanceToNextQuestion = useCallback(
    (expectedQuestionId?: string) => {
      if (
        expectedQuestionId &&
        advancingQuestionIdRef.current === expectedQuestionId
      ) {
        return;
      }
      if (expectedQuestionId) {
        advancingQuestionIdRef.current = expectedQuestionId;
      }
      stopAllVoice();
      if (!hasNextQuestionRef.current) {
        onCompleteRef.current();
        return;
      }
      solvedQuestionIdRef.current = null;
      wrongCountRef.current = 0;
      eliminatedValuesRef.current = new Set();
      silenceReminderCountRef.current = 0;
      setWrongCount(0);
      setEliminatedValues(new Set());
      setRevealedHint(null);
      setSelectedAnswer(null);
      setSettlingChoiceId(null);
      setLastHeardTranscript(null);
      setResult(null);
      setFeedbackNote(null);
      setFeedbackPreserveVerbatim(false);
      invalidateApiReadCacheByPrefix(
        `/tutor/sessions/${encodeURIComponent(sessionId)}/questions`,
      );
      setLoadState({ status: "loading" });
      setLoadKey((key) => key + 1);
    },
    [sessionId, stopAllVoice],
  );

  const startVoiceListenRef = useRef<
    (
      value: ComprehensionQuestionViewModelUI,
      gen: number,
      options?: { readonly keepReadingPhase?: boolean },
    ) => void
  >(() => undefined);
  const readQuestionAloudRef = useRef<
    (value: ComprehensionQuestionViewModelUI) => Promise<void>
  >(async () => undefined);

  const submitAnswer = useCallback(
    async (answer: string, source: "click" | "voice" = "click") => {
      const activeValue = activeQuestionRef.current;
      if (!activeValue || isSubmittingRef.current) return;
      if (
        result?.is_correct ||
        solvedQuestionIdRef.current === activeValue.question.id
      ) {
        return;
      }

      const submittedQuestionId = activeValue.question.id;
      // Lock synchronously and cancel any active settle timer, STT, and TTS
      // so simultaneous touch + STT cannot double-submit.
      isSubmittingRef.current = true;
      clearVoiceSettleTimer();
      stopAllVoice();
      const gen = flowGenRef.current;

      setSelectedAnswer(answer);
      setIsSubmitting(true);
      setResult(null);
      setFeedbackNote(null);
      setFeedbackPreserveVerbatim(false);

      let nextResult: ComprehensionAnswerResultDTO | null = null;
      try {
        nextResult = await comprehensionService.submitAnswer(
          sessionId,
          submittedQuestionId,
          answer,
        );
        if (
          mountedRef.current &&
          activeQuestionRef.current?.question.id === submittedQuestionId
        ) {
          if (nextResult.is_correct) {
            solvedQuestionIdRef.current = submittedQuestionId;
          }
          setResult(nextResult);
        }
      } catch (error) {
        if (
          mountedRef.current &&
          activeQuestionRef.current?.question.id === submittedQuestionId
        ) {
          setSelectedAnswer(null);
          setResult(null);
          setFeedbackNote(
            isServiceError(error)
              ? error.message
              : adaptTextToTeacherPersona(
                  "Cô chưa lưu được câu trả lời. Con chọn hoặc nói lại giúp cô nhé!",
                  getEffectiveTeacherPersona().gender,
                ),
          );
          if (
            hasQuizVoiceCapabilities() &&
            gen === flowGenRef.current &&
            !voicePausedRef.current
          ) {
            startVoiceListenRef.current(activeValue, gen);
          }
        }
      } finally {
        isSubmittingRef.current = false;
        if (mountedRef.current) setIsSubmitting(false);
      }

      if (
        !mountedRef.current ||
        !nextResult ||
        activeQuestionRef.current?.question.id !== submittedQuestionId
      ) {
        return;
      }

      const storyHint = nextResult.story_hint?.trim() || null;
      const canUseVoice =
        hasQuizVoiceCapabilities() &&
        gen === flowGenRef.current &&
        !voicePausedRef.current;

      if (nextResult.is_correct) {
        setFeedbackPreserveVerbatim(false);
        if (source === "voice" || canUseVoice) {
          const praise = prompts.next("quizCorrect");
          setFeedbackNote(praise);
          setFeedbackPreserveVerbatim(false);
          setVoicePhase("reading");
          const stillCurrent = await speakGuarded(praise, gen);
          if (stillCurrent && mountedRef.current && !voicePausedRef.current) {
            advanceToNextQuestion(submittedQuestionId);
          }
        }
        return;
      }

      // Wrong answer: 3-step anti-stuck ladder
      const nextWrongCount = wrongCountRef.current + 1;
      wrongCountRef.current = nextWrongCount;
      setWrongCount(nextWrongCount);
      const nextEliminated = new Set(eliminatedValuesRef.current);
      nextEliminated.add(answer);
      eliminatedValuesRef.current = nextEliminated;
      setEliminatedValues(nextEliminated);

      const remainingChoices = activeValue.choices.filter(
        (c) => !nextEliminated.has(c.value),
      );
      const activeTeacherGender = getEffectiveTeacherPersona().gender;

      if (nextWrongCount >= 3) {
        solvedQuestionIdRef.current = submittedQuestionId;
        const framingLead = adaptTextToTeacherPersona(
          "Không sao đâu con!",
          activeTeacherGender,
        );
        const explainText =
          remainingChoices.length === 1
            ? `${framingLead} Đáp án đúng là ${remainingChoices[0].id}: “${remainingChoices[0].label}”.${storyHint ? ` ${storyHint}` : ""} Mình sang câu tiếp theo nhé!`
            : storyHint
              ? `${framingLead} Gợi ý từ bài đọc: ${storyHint} Mình sang câu tiếp theo nhé!`
              : `${framingLead} Mình cùng sang câu tiếp theo nhé!`;
        setFeedbackNote(explainText);
        setFeedbackPreserveVerbatim(true);
        setRevealedHint(explainText);
        if (source === "voice" || canUseVoice) {
          setVoicePhase("reading");
          const stillCurrent = await speakGuarded(explainText, gen, {
            adaptPersona: false,
          });
          if (stillCurrent && mountedRef.current && !voicePausedRef.current) {
            advanceToNextQuestion(submittedQuestionId);
          }
        } else {
          advanceToNextQuestion(submittedQuestionId);
        }
        return;
      }

      if (nextWrongCount === 2) {
        const adaptedNarrowLead = adaptTextToTeacherPersona(
          remainingChoices.length === 1
            ? "Mình loại bớt đáp án chưa đúng nhé. Chỉ còn đáp án __VIREAD_CHOICE_ID__: “__VIREAD_CHOICE_LABEL__” thôi!"
            : `Mình loại bớt đáp án chưa đúng nhé. Con xem ${remainingChoices.length} lựa chọn còn lại nha!`,
          activeTeacherGender,
        );
        const narrowPrefix =
          remainingChoices.length === 1
            ? adaptedNarrowLead
                .replace("__VIREAD_CHOICE_ID__", remainingChoices[0].id)
                .replace("__VIREAD_CHOICE_LABEL__", remainingChoices[0].label)
            : adaptedNarrowLead;
        const step2Text = storyHint
          ? `${narrowPrefix} ${storyHint}`
          : narrowPrefix;
        setFeedbackNote(step2Text);
        setFeedbackPreserveVerbatim(true);
        setRevealedHint(step2Text);
        if (source === "voice" || canUseVoice) {
          setVoicePhase("reading");
          const stillCurrent = await speakGuarded(step2Text, gen, {
            adaptPersona: false,
          });
          if (
            stillCurrent &&
            mountedRef.current &&
            !voicePausedRef.current &&
            activeQuestionRef.current?.question.id === submittedQuestionId
          ) {
            startVoiceListenRef.current(activeValue, gen);
          }
        }
        return;
      }

      // Wrong #1 -> story_hint
      if (source !== "voice") {
        if (storyHint) {
          // Keep story_hint verbatim so book characters ("Cô Tấm", "cô tiên") are never altered.
          setFeedbackNote(storyHint);
          setRevealedHint(storyHint);
          setFeedbackPreserveVerbatim(true);
          // Read story_hint aloud even on touch mistakes so Grade-1 readers hear
          // the clue immediately; tapping any other choice barges in via stopAllVoice().
          if (canUseVoice) {
            lockSessionVoice(sessionId);
            setVoicePhase("reading");
            const stillCurrent = await speakGuarded(storyHint, gen, {
              adaptPersona: false,
            });
            if (
              stillCurrent &&
              mountedRef.current &&
              !voicePausedRef.current &&
              activeQuestionRef.current?.question.id === submittedQuestionId
            ) {
              startVoiceListenRef.current(activeValue, gen);
            }
          }
        } else if (canUseVoice) {
          startVoiceListenRef.current(activeValue, gen);
        }
        return;
      }

      if (gen !== flowGenRef.current || voicePausedRef.current) {
        return;
      }

      const chosen = activeValue.choices.find((c) => c.value === answer);
      const activeGender = getEffectiveTeacherPersona().gender;
      let encourage: string;
      let preserveVerbatim = false;
      if (storyHint) {
        setRevealedHint(storyHint);
        preserveVerbatim = true;
        if (chosen) {
          // Adapt ONLY the framing template BEFORE interpolating story text
          // so book characters ("Cô Tấm", "cô tiên") in label or storyHint are NEVER rewritten.
          const adaptedFrame = adaptTextToTeacherPersona(
            t("comprehension.chosenCorrectFeedback", {
              label: "__VIREAD_CHOICE_LABEL__",
              hint: "__VIREAD_STORY_HINT__",
            }),
            activeGender,
          );
          encourage = adaptedFrame
            .replace("__VIREAD_CHOICE_LABEL__", chosen.label)
            .replace("__VIREAD_STORY_HINT__", storyHint);
        } else {
          encourage = storyHint;
        }
      } else if (chosen) {
        preserveVerbatim = true;
        const adaptedFrame = adaptTextToTeacherPersona(
          t("comprehension.chosenWrongFeedback", {
            label: "__VIREAD_CHOICE_LABEL__",
          }),
          activeGender,
        );
        encourage = adaptedFrame.replace(
          "__VIREAD_CHOICE_LABEL__",
          chosen.label,
        );
      } else {
        encourage = prompts.next("quizTryAgain");
      }
      setFeedbackNote(encourage);
      setFeedbackPreserveVerbatim(preserveVerbatim);
      setVoicePhase("reading");
      const stillCurrent = await speakGuarded(encourage, gen, {
        adaptPersona: !preserveVerbatim,
      });
      if (
        stillCurrent &&
        mountedRef.current &&
        !voicePausedRef.current &&
        activeQuestionRef.current?.question.id === submittedQuestionId
      ) {
        if (source === "voice") {
          startVoiceListenRef.current(activeValue, gen);
        } else {
          setVoicePhase("idle");
        }
      }
    },
    [
      advanceToNextQuestion,
      clearVoiceSettleTimer,
      comprehensionService,
      prompts,
      result?.is_correct,
      sessionId,
      speakGuarded,
      stopAllVoice,
      t,
    ],
  );

  const startVoiceListen = useCallback(
    (
      value: ComprehensionQuestionViewModelUI,
      gen: number,
      listenOptions?: { readonly keepReadingPhase?: boolean },
    ) => {
      if (
        !mountedRef.current ||
        gen !== flowGenRef.current ||
        voicePausedRef.current
      ) {
        return;
      }
      listeningGenRef.current = gen;
      const rawCtor = getSpeechRecognitionCtor();
      const freshHealth =
        getVoiceEngineHealthForRouting() ?? getFreshVoiceEngineHealth();
      const localSttReady = Boolean(
        freshHealth?.local.available && freshHealth.local.stt_ready,
      );
      const needsWasmWarmup =
        !isAndroidNativeSpeechAvailable() &&
        !isInjectedTestSpeechRecognition(rawCtor) &&
        !localSttReady &&
        detectBrowserWasmSttSupport().supported &&
        !getBrowserWasmSttClient().isReady();

      const beginRecognition = () => {
        if (
          !mountedRef.current ||
          gen !== flowGenRef.current ||
          voicePausedRef.current
        ) {
          return;
        }
        const boundQuestionId = value.question.id;
        const boundPageId = `quiz:${boundQuestionId}`;
        const keyterms = buildQuestionKeyterms(value);
        lockSessionVoice(sessionId);
        const Ctor = resolveLocalFirstSpeechRecognitionConstructor(
          window as unknown as {
            SpeechRecognition?: BrowserSpeechRecognitionCtor;
            webkitSpeechRecognition?: BrowserSpeechRecognitionCtor;
            AudioContext?: typeof AudioContext;
            webkitAudioContext?: typeof AudioContext;
          },
          speechService,
          () => ({ sessionId, pageId: boundPageId, keyterms }),
          undefined,
          { silenceFlushMs: QUIZ_SILENCE_FLUSH_MS },
        ) as BrowserSpeechRecognitionCtor | undefined;
        if (!Ctor) {
          setVoicePhase("idle");
          return;
        }
        const keepReading = Boolean(listenOptions?.keepReadingPhase);
        stopVoiceRecognition();
        isReadingPromptsRef.current = keepReading;
        listeningGenRef.current = gen;

        let rec: BrowserSpeechRecognition;
        try {
          rec = new Ctor();
        } catch {
          setVoicePhase("idle");
          return;
        }

        rec.continuous = true;
        rec.interimResults = true;
        rec.lang = "vi-VN";
        rec.maxAlternatives = QUIZ_MAX_ALTERNATIVES;
        recognitionRef.current = rec;
        if (!keepReading || !isReadingPromptsRef.current) {
          setVoicePhase("listening");
        }

        let processedUpTo = -1;
        let fatalError = false;
        let insideStart = false;
        let networkErrorStreak = 0;
        let maxEpochSeen = -1;
        const seenFinalTurnIds = new Set<string>();
        const SETTLE_IGNORED_POLITE = new Set([
          "ạ",
          "nhé",
          "nha",
          "ơi",
          "à",
          "ờ",
          "ừ",
          "ừm",
          "nhỉ",
          "ha",
          "dạ",
          "vâng",
          "thưa",
        ]);

        const isItemFencedIn = (
          item: BrowserSpeechRecognitionResult,
        ): boolean => {
          if (item.sessionId != null && item.sessionId !== sessionId)
            return false;
          if (item.pageId != null && item.pageId !== boundPageId) return false;
          if (typeof item.epoch === "number") {
            if (item.epoch < maxEpochSeen) return false;
            maxEpochSeen = item.epoch;
          }
          return true;
        };

        const armReminder = () => {
          clearRemindTimer();
          if (isReadingPromptsRef.current) return;
          if (silenceReminderCountRef.current >= MAX_SILENCE_REMINDERS) return;
          const delayMs =
            silenceReminderCountRef.current === 0
              ? REMIND_SILENCE_MS
              : SECOND_REMIND_SILENCE_MS;
          remindTimerRef.current = window.setTimeout(() => {
            if (
              !mountedRef.current ||
              gen !== flowGenRef.current ||
              voicePausedRef.current ||
              isSubmittingRef.current ||
              solvedQuestionIdRef.current === boundQuestionId ||
              activeQuestionRef.current?.question.id !== boundQuestionId
            ) {
              return;
            }
            silenceReminderCountRef.current += 1;
            stopVoiceRecognition();
            setVoicePhase("reading");
            void speakGuarded(prompts.next("quizRemind"), gen).then((ok) => {
              if (
                ok &&
                mountedRef.current &&
                !voicePausedRef.current &&
                activeQuestionRef.current?.question.id === boundQuestionId
              ) {
                startVoiceListenRef.current(value, gen);
              }
            });
          }, delayMs);
        };

        armReminderAfterReadRef.current = () => {
          if (
            !mountedRef.current ||
            gen !== flowGenRef.current ||
            voicePausedRef.current ||
            recognitionRef.current !== rec
          ) {
            return;
          }
          setVoicePhase("listening");
          armReminder();
        };

        armReminder();

        rec.onresult = (event) => {
          if (
            !mountedRef.current ||
            gen !== flowGenRef.current ||
            recognitionRef.current !== rec ||
            isSubmittingRef.current ||
            solvedQuestionIdRef.current === boundQuestionId ||
            activeQuestionRef.current?.question.id !== boundQuestionId
          ) {
            return;
          }
          // Check interim provisional highlight (EchoGuard-guarded, previews only, NEVER submits!)
          for (let idx = event.results.length - 1; idx >= 0; idx -= 1) {
            const item = event.results[idx];
            if (!item || item.isFinal) continue;
            if (!isItemFencedIn(item)) continue;
            const interimText = item[0]?.transcript?.trim() ?? "";
            if (interimText) {
              const interimOnset =
                typeof item.onsetAt === "number" &&
                Number.isFinite(item.onsetAt)
                  ? item.onsetAt
                  : null;
              const interimAudioEnded =
                typeof item.audioEndedAt === "number" &&
                Number.isFinite(item.audioEndedAt)
                  ? item.audioEndedAt
                  : null;
              if (
                !echoGuard.evaluate({
                  text: interimText,
                  receivedAt: performance.now(),
                  onsetAt: interimOnset,
                  audioEndedAt: interimAudioEnded,
                }).accept
              ) {
                continue;
              }
              // Cancel any pending bare-letter settle timer as soon as the child speaks again
              clearVoiceSettleTimer();
              armReminder();
              setLastHeardTranscript(interimText);
              const interimAnalysis = analyzeComprehensionVoiceInput(
                interimText,
                value.choices,
              );
              setPreviewChoiceId(
                interimAnalysis.type === "CHOICE"
                  ? interimAnalysis.choice.id
                  : null,
              );
            } else {
              setPreviewChoiceId(null);
            }
            break;
          }

          const start = Math.max(event.resultIndex ?? 0, processedUpTo + 1);
          for (let idx = start; idx < event.results.length; idx += 1) {
            const item = event.results[idx];
            if (!item?.isFinal) continue;
            processedUpTo = idx;
            if (!isItemFencedIn(item)) continue;
            const turnKey = item.turnId ?? item.segmentId;
            if (turnKey) {
              if (seenFinalTurnIds.has(turnKey)) continue;
              seenFinalTurnIds.add(turnKey);
            }
            clearVoiceSettleTimer();
            const resolved = resolveBestSpeechAlternative(
              item,
              value.choices,
              echoGuard,
            );
            if (resolved.kind === "empty" || resolved.kind === "echo_blocked") {
              continue;
            }
            armReminder();
            networkErrorStreak = 0;
            const transcript = resolved.transcript;
            setLastHeardTranscript(transcript);

            if (resolved.kind === "skip") {
              setPreviewChoiceId(null);
              stopVoiceRecognition();
              solvedQuestionIdRef.current = boundQuestionId;
              const remainingChoices = value.choices.filter(
                (c) => !eliminatedValuesRef.current.has(c.value),
              );
              const skipExplain =
                remainingChoices.length === 1
                  ? `Được rồi con nhé! Đáp án là ${remainingChoices[0].id}: “${remainingChoices[0].label}”. Mình sang câu tiếp theo nhé!`
                  : "Được rồi con nhé! Mình cùng sang câu tiếp theo nhé!";
              setFeedbackNote(skipExplain);
              setFeedbackPreserveVerbatim(false);
              setVoicePhase("reading");
              void speakGuarded(skipExplain, gen).then((ok) => {
                if (ok && mountedRef.current && !voicePausedRef.current) {
                  advanceToNextQuestion(boundQuestionId);
                }
              });
              return;
            }

            if (resolved.kind === "none") {
              setPreviewChoiceId(null);
              continue;
            }

            const { analysis } = resolved;
            if (analysis.type === "STOP") {
              setPreviewChoiceId(null);
              setLastHeardTranscript(null);
              voicePausedRef.current = true;
              setVoicePausedByUser(true);
              setVoicePhase("paused");
              stopAllVoice();
              return;
            }
            if (analysis.type === "REPLAY") {
              setPreviewChoiceId(null);
              setLastHeardTranscript(null);
              void readQuestionAloudRef.current(value);
              return;
            }
            if (
              analysis.type === "CONFLICT" ||
              analysis.type === "AMBIGUOUS" ||
              analysis.type === "NEGATED"
            ) {
              setPreviewChoiceId(null);
              const promptMsg = adaptTextToTeacherPersona(
                analysis.clarificationPrompt,
                getEffectiveTeacherPersona().gender,
              );
              setFeedbackNote(promptMsg);
              setFeedbackPreserveVerbatim(false);
              stopVoiceRecognition();
              setVoicePhase("reading");
              void speakGuarded(promptMsg, gen).then((ok) => {
                if (
                  ok &&
                  mountedRef.current &&
                  !voicePausedRef.current &&
                  activeQuestionRef.current?.question.id === boundQuestionId
                ) {
                  startVoiceListenRef.current(value, gen);
                }
              });
              return;
            }
            if (analysis.type === "CHOICE") {
              setPreviewChoiceId(analysis.choice.id);
              const meaningfulWords = transcript
                .toLowerCase()
                .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
                .split(/\s+/u)
                .filter((w) => w && !SETTLE_IGNORED_POLITE.has(w));
              // Bare single-letter utterance ("A", "A ạ") waits 260ms so cross-segment
              // self-correction ("A" -> "à không, con chọn B") can retract cleanly.
              // Explicit prefixes ("Đáp án B", "Câu B") settle immediately at 0ms.
              const settleMs =
                analysis.matchedBy === "letter" && meaningfulWords.length <= 1
                  ? BARE_LETTER_SETTLE_MS
                  : 0;
              if (settleMs > 0) {
                const targetVal = analysis.choice.value;
                setSettlingChoiceId(analysis.choice.id);
                voiceSettleTimerRef.current = window.setTimeout(() => {
                  voiceSettleTimerRef.current = null;
                  setSettlingChoiceId(null);
                  if (
                    !mountedRef.current ||
                    gen !== flowGenRef.current ||
                    isSubmittingRef.current ||
                    solvedQuestionIdRef.current === boundQuestionId ||
                    activeQuestionRef.current?.question.id !== boundQuestionId
                  ) {
                    return;
                  }
                  void submitAnswer(targetVal, "voice");
                }, settleMs);
              } else {
                setSettlingChoiceId(null);
                void submitAnswer(analysis.choice.value, "voice");
              }
              return;
            }
            setPreviewChoiceId(null);
          }
        };

        rec.onerror = (event) => {
          if (recognitionRef.current !== rec) return;
          if (
            event.error === "not-allowed" ||
            event.error === "service-not-allowed" ||
            event.error === "stt-unavailable" ||
            event.error === "local-stt-unavailable" ||
            event.error === "audio-capture" ||
            event.error === "language-not-supported"
          ) {
            fatalError = true;
            stopVoiceRecognition();
            setVoicePhase("idle");
          } else if (event.error === "network") {
            networkErrorStreak += 1;
            if (networkErrorStreak >= 3) {
              fatalError = true;
              stopVoiceRecognition();
              setVoicePhase("idle");
            }
          }
        };

        rec.onend = () => {
          if (recognitionRef.current !== rec) return;
          if (fatalError || insideStart) {
            stopVoiceRecognition();
            setVoicePhase("idle");
            return;
          }
          if (
            mountedRef.current &&
            gen === flowGenRef.current &&
            !voicePausedRef.current &&
            !isSubmittingRef.current &&
            solvedQuestionIdRef.current !== boundQuestionId
          ) {
            // Reset index cursor for the new recognition cycle so results starting
            // at resultIndex=0 after restart are never skipped.
            processedUpTo = -1;
            const backoffMs =
              networkErrorStreak > 0
                ? Math.min(4_000, 500 * 2 ** (networkErrorStreak - 1))
                : 0;
            const restartNow = () => {
              if (
                recognitionRef.current !== rec ||
                !mountedRef.current ||
                gen !== flowGenRef.current ||
                voicePausedRef.current ||
                isSubmittingRef.current ||
                solvedQuestionIdRef.current === boundQuestionId
              ) {
                return;
              }
              insideStart = true;
              try {
                rec.start();
              } catch {
                stopVoiceRecognition();
                setVoicePhase("idle");
              } finally {
                insideStart = false;
              }
            };
            if (backoffMs > 0) {
              clearRestartTimer();
              restartTimerRef.current = window.setTimeout(() => {
                restartTimerRef.current = null;
                restartNow();
              }, backoffMs);
            } else {
              restartNow();
            }
          }
        };

        insideStart = true;
        try {
          rec.start();
        } catch {
          recognitionRef.current = null;
          setVoicePhase("idle");
        } finally {
          insideStart = false;
        }
      };

      if (needsWasmWarmup) {
        void awaitSttReadyBeforeListening(4_000)
          .catch(() => false)
          .then(() => beginRecognition());
        return;
      }
      beginRecognition();
    },
    [
      advanceToNextQuestion,
      clearRemindTimer,
      clearRestartTimer,
      clearVoiceSettleTimer,
      echoGuard,
      prompts,
      sessionId,
      speakGuarded,
      speechService,
      stopAllVoice,
      stopVoiceRecognition,
      submitAnswer,
    ],
  );

  const readQuestionAloud = useCallback(
    async (value: ComprehensionQuestionViewModelUI) => {
      if (!mountedRef.current || voicePausedRef.current) return;
      // Only auto-start voice walkthrough when the browser supports voice
      // recognition or speech synthesis (keeps non-audio unit environments calm).
      if (!hasBrowserAudioOrVoiceApi()) return;
      lockSessionVoice(sessionId);

      stopAllVoice();
      const gen = flowGenRef.current;
      silenceReminderCountRef.current = 0;
      setVoicePhase("reading");

      if (process.env.NODE_ENV !== "test") {
        const routingHealth = getVoiceEngineHealthForRouting();
        const localSttReady = Boolean(
          routingHealth?.local.available && routingHealth.local.stt_ready,
        );
        if (
          !isAndroidNativeSpeechAvailable() &&
          !localSttReady &&
          detectBrowserWasmSttSupport().supported &&
          !getBrowserWasmSttClient().isReady()
        ) {
          void getBrowserWasmSttClient()
            .init()
            .catch(() => undefined);
        }
      }

      // Start the question prompt first so it gets first priority on the local voice
      // worker (lowest TTFA), then pre-fetch all choices from index 0 in background
      // with an AbortSignal tied to stopAllVoice() / unmount.
      // Never apply teacher-persona rewrite to story questions or answer choices!
      const questionPromise = speakGuarded(value.question.prompt, gen, {
        adaptPersona: false,
      });

      if (value.choices.length > 0) {
        const prefetchChoices = value.choices.map((choice, offset) => {
          const letter = choiceLetterForSpeech(choice, offset);
          return `Đáp án ${letter}: ${choice.label}`;
        });
        const prefetchController = new AbortController();
        prefetchAbortRef.current = prefetchController;
        const player = speechPlayerRef.current;
        const waitForQuestionDispatch = () =>
          new Promise<void>((resolve) => {
            if (prefetchController.signal.aborted) {
              resolve();
              return;
            }
            const timer = window.setTimeout(() => {
              prefetchController.signal.removeEventListener("abort", onAbort);
              resolve();
            }, 50);
            const onAbort = () => {
              window.clearTimeout(timer);
              resolve();
            };
            prefetchController.signal.addEventListener("abort", onAbort, {
              once: true,
            });
          });
        if (typeof player.prefetch === "function") {
          void (async () => {
            await waitForQuestionDispatch();
            for (const phrase of prefetchChoices) {
              if (
                !mountedRef.current ||
                gen !== flowGenRef.current ||
                prefetchController.signal.aborted
              ) {
                break;
              }
              await player.prefetch!(phrase, {
                coaching: true,
                signal: prefetchController.signal,
              });
            }
          })();
        } else if (typeof speechService.synthesize === "function") {
          void (async () => {
            await waitForQuestionDispatch();
            for (const phrase of prefetchChoices) {
              if (
                !mountedRef.current ||
                gen !== flowGenRef.current ||
                prefetchController.signal.aborted
              ) {
                break;
              }
              try {
                const locked = getActiveSessionVoiceLock();
                await speechService.synthesize(phrase, {
                  sessionId,
                  voiceId: locked?.voiceId ?? getEffectiveVoiceId(),
                  speed: locked?.speed ?? getSpeechPreferences().speed,
                  signal: prefetchController.signal,
                });
              } catch {
                // Best-effort warmup only
              }
            }
          })();
        }
      }

      if (!(await questionPromise)) return;

      // Enable EchoGuard-guarded early voice capture once the question stem finishes.
      isReadingPromptsRef.current = true;
      if (!voicePausedRef.current) {
        startVoiceListenRef.current(value, gen, { keepReadingPhase: true });
      }

      for (let i = 0; i < value.choices.length; i += 1) {
        const choice = value.choices[i];
        const letter = choiceLetterForSpeech(choice, i);
        if (!mountedRef.current || gen !== flowGenRef.current) {
          isReadingPromptsRef.current = false;
          return;
        }
        setReadingChoiceId(choice.id);
        const ok = await speakGuarded(
          `Đáp án ${letter}: ${choice.label}`,
          gen,
          { adaptPersona: false },
        );
        if (!ok) {
          isReadingPromptsRef.current = false;
          if (mountedRef.current) setReadingChoiceId(null);
          return;
        }
      }

      if (!mountedRef.current || gen !== flowGenRef.current) {
        isReadingPromptsRef.current = false;
        return;
      }
      setReadingChoiceId(null);
      if (!(await speakGuarded(prompts.next("quizAskChoice"), gen))) {
        isReadingPromptsRef.current = false;
        return;
      }

      isReadingPromptsRef.current = false;
      if (mountedRef.current && gen === flowGenRef.current) {
        if (armReminderAfterReadRef.current && recognitionRef.current) {
          armReminderAfterReadRef.current();
        } else if (listeningGenRef.current !== gen) {
          startVoiceListenRef.current(value, gen);
        } else {
          setVoicePhase("listening");
        }
      }
    },
    [prompts, sessionId, speakGuarded, speechService, stopAllVoice],
  );

  useEffect(() => {
    onCompleteRef.current = onComplete;
    speechPlayerRef.current = speechPlayer;
    hasNextQuestionRef.current = hasNextQuestion;
    startVoiceListenRef.current = startVoiceListen;
    readQuestionAloudRef.current = readQuestionAloud;
  });

  useEffect(() => {
    let active = true;
    solvedQuestionIdRef.current = null;
    advancingQuestionIdRef.current = null;
    wrongCountRef.current = 0;
    eliminatedValuesRef.current = new Set();
    silenceReminderCountRef.current = 0;
    void comprehensionService
      .getQuestion(sessionId)
      .then((value) => {
        if (!active) return;
        activeQuestionRef.current = value;
        setWrongCount(0);
        setEliminatedValues(new Set());
        setRevealedHint(null);
        setProgress({ position: value.position, total: value.total });
        setLoadState({ status: "ready", value });
        if (!voicePausedRef.current) {
          void readQuestionAloudRef.current(value);
        }
      })
      .catch(() => {
        if (active) setLoadState({ status: "error" });
      });

    return () => {
      active = false;
    };
  }, [comprehensionService, loadKey, sessionId]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const handleVisibilityChange = () => {
      if (document.hidden) {
        if (!voicePausedRef.current) {
          pausedByVisibilityRef.current = true;
        }
        stopAllVoice();
        setVoicePhase(voicePausedRef.current ? "paused" : "idle");
      } else if (pausedByVisibilityRef.current) {
        pausedByVisibilityRef.current = false;
        const activeValue = activeQuestionRef.current;
        if (
          mountedRef.current &&
          !voicePausedRef.current &&
          !isSubmittingRef.current &&
          activeValue &&
          solvedQuestionIdRef.current !== activeValue.question.id &&
          hasQuizVoiceCapabilities()
        ) {
          startVoiceListenRef.current(activeValue, flowGenRef.current);
        }
      }
    };
    const handleAndroidBackground = () => {
      if (!voicePausedRef.current) {
        pausedByVisibilityRef.current = true;
      }
      stopAllVoice();
      setVoicePhase(voicePausedRef.current ? "paused" : "idle");
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    document.addEventListener(
      "viread:android-background",
      handleAndroidBackground,
    );
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      document.removeEventListener(
        "viread:android-background",
        handleAndroidBackground,
      );
    };
  }, [stopAllVoice]);

  useEffect(() => {
    if (!readingChoiceId) return;
    const node = choiceButtonRefs.current.get(readingChoiceId);
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({
        block: "nearest",
        behavior: prefersReducedMotion() ? "auto" : "smooth",
      });
    }
  }, [readingChoiceId]);

  useEffect(() => {
    if (!result || result.is_correct) return;
    const node = feedbackRef.current;
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({
        block: "nearest",
        behavior: prefersReducedMotion() ? "auto" : "smooth",
      });
    }
  }, [result, feedbackNote, revealedHint]);

  const handleToggleVoicePause = () => {
    if (voicePausedByUser) {
      voicePausedRef.current = false;
      pausedByVisibilityRef.current = false;
      setVoicePausedByUser(false);
      if (
        loadState.status === "ready" &&
        solvedQuestionIdRef.current !== loadState.value.question.id
      ) {
        startVoiceListen(loadState.value, flowGenRef.current);
      }
    } else {
      voicePausedRef.current = true;
      pausedByVisibilityRef.current = false;
      setVoicePausedByUser(true);
      setVoicePhase("paused");
      setLastHeardTranscript(null);
      stopAllVoice();
    }
  };

  const voiceStatusPill =
    voicePhase === "listening" ? (
      <span className="inline-flex shrink-0 items-center gap-2 rounded-full border border-emerald-500/35 bg-success-surface px-3 py-1 text-xs font-extrabold text-emerald-950">
        <span
          aria-hidden="true"
          className="size-2 rounded-full bg-emerald-600 motion-safe:animate-pulse"
        />
        {t("comprehension.listeningBadge")}
      </span>
    ) : voicePhase === "reading" ? (
      <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-primary/30 bg-sky px-3 py-1 text-xs font-extrabold text-primary-hover">
        <Volume2 aria-hidden="true" className="size-3.5 shrink-0" />
        {t("comprehension.readingBadge")}
      </span>
    ) : voicePhase === "paused" ? (
      <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface-subtle px-3 py-1 text-xs font-bold text-muted">
        <MicOff aria-hidden="true" className="size-3.5 shrink-0" />
        {t("comprehension.pausedBadge")}
      </span>
    ) : null;

  return (
    <section className="mx-auto flex min-h-dvh w-full max-w-[1440px] flex-col gap-3 px-3.5 pt-0 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:gap-5 sm:px-8 sm:py-6">
      <BookChildHeader
        backHref="/dashboard"
        child={child}
        mobileLabel={t("session.mobileLabel")}
      />
      <div className="mx-auto flex w-full max-w-[760px] flex-col gap-4 sm:gap-5">
        <div className="rounded-2xl border border-border/90 bg-white px-4 py-3.5 shadow-xs sm:px-6 sm:py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <Image
                alt=""
                aria-hidden="true"
                className="size-11 shrink-0 sm:size-13"
                height={52}
                src="/images/figma/owl-mascot.svg"
                width={52}
              />
              <div className="min-w-0">
                <h1 className="text-xl leading-tight font-extrabold tracking-tight text-ink sm:text-[26px]">
                  {t("comprehension.heading")}
                </h1>
              </div>
            </div>
            {voiceStatusPill}
          </div>
          <div
            aria-hidden="true"
            className="mt-3 grid w-full gap-1.5"
            style={{
              gridTemplateColumns: `repeat(${questionTotal ?? 5}, minmax(0, 1fr))`,
            }}
          >
            {Array.from({ length: questionTotal ?? 5 }, (_, step) => (
              <span
                className={cn(
                  "h-2.5 rounded-full transition-colors duration-300",
                  step < (questionPosition ?? 0)
                    ? "bg-primary shadow-2xs"
                    : "bg-border/75",
                )}
                key={step}
              />
            ))}
          </div>
        </div>

        {loadState.status === "loading" ? (
          <div
            aria-label={t("comprehension.loadingAria")}
            className="space-y-4"
          >
            <AiProgressBar
              active
              label={
                questionGenProgress.stageLabel ??
                tCommon("aiProgress.generatingQuestion")
              }
              percent={questionGenProgress.percent}
              size="sm"
              testId="comprehension-question-loading-progress"
            />
            <Skeleton className="h-44 rounded-2xl" />
            <Skeleton className="h-18 rounded-2xl" />
            <Skeleton className="h-18 rounded-2xl" />
          </div>
        ) : loadState.status === "error" ? (
          <div className="space-y-4">
            <StatusMessage
              title={t("comprehension.loadErrorTitle")}
              tone="error"
            >
              {t("comprehension.loadErrorDesc")}
            </StatusMessage>
            <div className="flex flex-wrap gap-3">
              <Button
                className="w-full sm:w-auto"
                onClick={() => {
                  invalidateApiReadCacheByPrefix(
                    `/tutor/sessions/${encodeURIComponent(sessionId)}/questions`,
                  );
                  setLoadState({ status: "loading" });
                  setLoadKey((key) => key + 1);
                }}
                variant="secondary"
              >
                <RefreshCw aria-hidden="true" className="size-5" />
                {t("comprehension.retry")}
              </Button>
              <Button
                className="w-full sm:w-auto"
                onClick={onComplete}
                variant="primary"
              >
                <ArrowRight
                  aria-hidden="true"
                  className="size-5 viread-rtl-flip"
                />
                {t("comprehension.skipToReport")}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div className="rounded-2xl border border-primary/20 bg-gradient-to-b from-cream via-cream/75 to-white p-4 shadow-sm sm:p-6">
              <div className="flex flex-col gap-3 border-b border-border/75 pb-3.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="inline-flex w-fit items-center rounded-full border border-purple-ink/15 bg-purple/85 px-3.5 py-1.5 text-sm font-extrabold text-purple-ink">
                    {loadState.value.progress_label}
                  </p>
                  <VoiceEngineBadge compact />
                </div>
                <div
                  className="flex flex-wrap items-center gap-2 sm:flex-nowrap"
                  data-testid="comprehension-audio-toolbar"
                >
                  <ReadingVoiceSettings
                    childId={child.id}
                    disabled={voicePhase === "listening"}
                    fallbackNotice={speechPlayer.fallbackNotice}
                    isPreviewing={
                      speechPlayer.isPlaying && !speechPlayer.isPaused
                    }
                    onPreview={(sample) => {
                      stopAllVoice();
                      return speechPlayer.play(sample, {
                        coaching: true,
                        cacheScope: "COACHING",
                        isPrivateBook: false,
                        bypassSessionLock: true,
                        utteranceKind: "voice_preview",
                      });
                    }}
                    onStopPreview={stopAllVoice}
                    triggerClassName="h-11 min-h-11 w-auto shrink-0 flex-row gap-1.5 rounded-full border border-border bg-white px-3 py-0 text-xs font-bold text-ink shadow-2xs hover:border-primary/40 hover:bg-sky/45 sm:px-3.5 sm:text-sm"
                    triggerFullWidth={false}
                    triggerIconClassName="size-4 shrink-0 lg:size-4"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      voicePausedRef.current = false;
                      pausedByVisibilityRef.current = false;
                      setVoicePausedByUser(false);
                      setLastHeardTranscript(null);
                      void readQuestionAloud(loadState.value);
                    }}
                    className="inline-flex h-11 min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-primary/25 bg-sky/75 px-3 text-xs font-bold text-primary-hover shadow-2xs transition-colors hover:bg-sky focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary sm:px-3.5 sm:text-sm"
                  >
                    <Volume2 aria-hidden="true" className="size-4 shrink-0" />
                    {t("comprehension.replayAudio")}
                  </button>
                  <button
                    type="button"
                    onClick={handleToggleVoicePause}
                    aria-pressed={voicePausedByUser}
                    className={cn(
                      "inline-flex h-11 min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-xs font-bold shadow-2xs transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary sm:px-3.5 sm:text-sm",
                      voicePausedByUser
                        ? "border-amber-400 bg-warning-surface text-ink hover:bg-amber-200/80"
                        : "border-primary/35 bg-white text-ink hover:bg-cream",
                    )}
                  >
                    {voicePausedByUser ? (
                      <>
                        <Mic
                          aria-hidden="true"
                          className="size-4 shrink-0 text-amber-900"
                        />
                        {t("comprehension.enableVoice")}
                      </>
                    ) : (
                      <>
                        <MicOff
                          aria-hidden="true"
                          className="size-4 shrink-0 text-primary"
                        />
                        {t("comprehension.pauseVoice")}
                      </>
                    )}
                  </button>
                </div>
              </div>
              <p
                className="viread-learning-content mt-4 text-[22px] leading-snug font-extrabold text-ink sm:mt-5 sm:text-[28px] sm:leading-[1.3]"
                dir="ltr"
                lang="vi"
              >
                {loadState.value.question.prompt}
              </p>
              <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-muted sm:text-sm">
                  <Sparkles
                    aria-hidden="true"
                    className="size-4 shrink-0 text-primary"
                  />
                  {t("comprehension.voiceHintChip")}
                </span>
                {lastHeardTranscript && voicePhase !== "paused" ? (
                  <span
                    className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-primary/25 bg-sky/55 px-3 py-1 text-xs font-bold text-ink"
                    data-testid="comprehension-heard-transcript"
                  >
                    <Mic
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-primary"
                    />
                    <span className="truncate">
                      {t("comprehension.heardTranscript", {
                        transcript: lastHeardTranscript,
                      })}
                    </span>
                  </span>
                ) : null}
              </div>
            </div>

            <div className="space-y-3">
              {loadState.value.choices.map((choice) => {
                const selected = selectedAnswer === choice.value;
                const choiceState = resolveChoiceVisualState({
                  choice,
                  selectedAnswer,
                  isSubmitting,
                  settlingChoiceId,
                  result,
                });
                const previewing =
                  choiceState === "default" &&
                  !selected &&
                  previewChoiceId === choice.id &&
                  !result;
                const beingRead =
                  choiceState === "default" && readingChoiceId === choice.id;
                const isEliminated =
                  wrongCount >= 2 && eliminatedValues.has(choice.value);
                const choiceDisabled =
                  isSubmitting || result?.is_correct === true || isEliminated;
                return (
                  <button
                    ref={(node) => {
                      if (node) choiceButtonRefs.current.set(choice.id, node);
                      else choiceButtonRefs.current.delete(choice.id);
                    }}
                    aria-pressed={selected}
                    data-choice-state={choiceState}
                    data-reading-choice={beingRead ? "true" : undefined}
                    data-preview-choice={previewing ? "true" : undefined}
                    data-eliminated-choice={isEliminated ? "true" : undefined}
                    className={cn(
                      "group flex min-h-[68px] w-full items-center gap-3.5 rounded-2xl border-2 px-4 py-3.5 text-start text-body font-semibold transition-[transform,box-shadow] duration-150 ease-out focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-primary sm:min-h-[76px] sm:gap-4 sm:px-5 sm:py-4",
                      // Hover only applies to answers that can still be chosen.
                      "enabled:cursor-pointer enabled:hover:border-primary enabled:hover:font-semibold enabled:hover:shadow-md",
                      choiceState === "default" &&
                        !beingRead &&
                        !previewing &&
                        !isEliminated &&
                        "border-border bg-white text-ink shadow-2xs enabled:hover:bg-cream",
                      choiceState === "default" &&
                        isEliminated &&
                        "border-border bg-slate-100 text-muted line-through opacity-55",
                      choiceState === "default" &&
                        beingRead &&
                        "border-primary bg-sky/55 text-ink ring-2 ring-primary/35 shadow-sm",
                      choiceState === "default" &&
                        previewing &&
                        "border-dashed border-emerald-600 bg-emerald-50 text-ink ring-2 ring-emerald-400/45",
                      choiceState === "checking" &&
                        "border-amber-500 bg-warning-surface text-ink ring-2 ring-amber-400/50 shadow-sm",
                      choiceState === "wrong" &&
                        "border-rose-500 bg-danger-surface text-rose-950 ring-2 ring-rose-400/35 shadow-sm",
                      choiceState === "correct" &&
                        "border-emerald-600 bg-success-surface font-semibold text-emerald-950 ring-2 ring-emerald-500/35 shadow-sm",
                    )}
                    disabled={choiceDisabled}
                    key={choice.id}
                    onClick={() => void submitAnswer(choice.value, "click")}
                    style={{ transitionProperty: "transform, box-shadow" }}
                    type="button"
                  >
                    <span
                      className={cn(
                        "flex size-10 shrink-0 items-center justify-center rounded-xl text-base font-extrabold sm:size-11 sm:text-lg",
                        choiceState === "checking"
                          ? "bg-amber-500 text-amber-950 shadow-2xs"
                          : choiceState === "correct"
                            ? "bg-emerald-600 text-white shadow-2xs"
                            : choiceState === "wrong"
                              ? "bg-rose-600 text-white shadow-2xs"
                              : isEliminated
                                ? "bg-slate-200 text-slate-500"
                                : beingRead
                                  ? "bg-primary text-white shadow-2xs"
                                  : "bg-purple text-purple-ink group-enabled:group-hover:bg-primary group-enabled:group-hover:text-white",
                      )}
                    >
                      {choice.id}
                    </span>
                    <span
                      className={cn(
                        "viread-learning-content min-w-0 flex-1 text-start text-[17px] leading-snug font-bold sm:text-[19px]",
                        choiceState === "correct"
                          ? "text-emerald-950"
                          : choiceState === "wrong"
                            ? "text-rose-950"
                            : isEliminated
                              ? "text-muted"
                              : "text-ink",
                      )}
                      dir="ltr"
                      lang="vi"
                    >
                      {choice.label}
                    </span>
                    {choiceState === "checking" ? (
                      <span
                        aria-hidden="true"
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-amber-300/70 px-2.5 py-1 text-xs font-extrabold text-amber-950"
                      >
                        <LoaderCircle className="size-4 animate-spin" />
                        <span className="hidden sm:inline">
                          {t("comprehension.choiceStateChecking")}
                        </span>
                      </span>
                    ) : choiceState === "correct" ? (
                      <span
                        aria-hidden="true"
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-emerald-600/15 px-2.5 py-1 text-xs font-extrabold text-emerald-950"
                      >
                        <CheckCircle2 className="size-4.5 text-emerald-700" />
                        <span className="hidden sm:inline">
                          {t("comprehension.choiceStateCorrect")}
                        </span>
                      </span>
                    ) : choiceState === "wrong" ? (
                      <span
                        aria-hidden="true"
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-rose-600/15 px-2.5 py-1 text-xs font-extrabold text-rose-950"
                      >
                        <XCircle className="size-4.5 text-rose-700" />
                        <span className="hidden sm:inline">
                          {t("comprehension.choiceStateWrong")}
                        </span>
                      </span>
                    ) : beingRead ? (
                      <Volume2
                        aria-hidden="true"
                        className="size-5 shrink-0 text-primary motion-safe:animate-pulse"
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>

            {isSubmitting ? (
              <div className="rounded-2xl border border-amber-400/50 bg-warning-surface/50 px-4 py-3">
                <AiProgressBar
                  active
                  label={
                    evalAnswerProgress.stageLabel ??
                    tCommon("aiProgress.evaluatingAnswer")
                  }
                  percent={evalAnswerProgress.percent}
                  size="compact"
                  testId="comprehension-answer-evaluating-progress"
                  tone="warning"
                />
              </div>
            ) : null}

            {result ? (
              <div ref={feedbackRef}>
                <StatusMessage
                  className={cn(
                    "rounded-2xl border shadow-2xs",
                    result.is_correct
                      ? "border-emerald-500/35"
                      : "border-amber-400/45",
                  )}
                  tone={result.is_correct ? "success" : "warning"}
                >
                  <p>
                    {feedbackNote !== null
                      ? feedbackPreserveVerbatim
                        ? feedbackNote
                        : adaptTextToTeacherPersona(
                            feedbackNote,
                            teacherPersona.gender,
                          )
                      : adaptTextToTeacherPersona(
                          result.is_correct
                            ? t("comprehension.correctPraise")
                            : t("comprehension.tryAgainHint"),
                          teacherPersona.gender,
                        )}
                  </p>
                  {result.is_correct === false && result.correct_answer ? (
                    <p className="mt-1.5 text-sm font-bold text-emerald-950">
                      {t("comprehension.tapCorrectToContinue")}
                    </p>
                  ) : null}
                </StatusMessage>
              </div>
            ) : (
              <div
                role="status"
                aria-live="polite"
                className="flex items-center justify-center gap-2 rounded-2xl border border-border/80 bg-white/90 px-4 py-3 text-center text-sm font-semibold text-muted shadow-2xs sm:text-base"
              >
                {voicePhase === "listening" ? (
                  <Mic
                    aria-hidden="true"
                    className="size-4.5 shrink-0 text-primary"
                  />
                ) : voicePhase === "reading" ? (
                  <Volume2
                    aria-hidden="true"
                    className="size-4.5 shrink-0 text-primary"
                  />
                ) : null}
                <span>
                  {feedbackNote ??
                    (voicePhase === "reading"
                      ? adaptTextToTeacherPersona(
                          t("comprehension.readingOptionsStatus"),
                          teacherPersona.gender,
                        )
                      : voicePhase === "listening"
                        ? adaptTextToTeacherPersona(
                            t("comprehension.voicePromptStatus"),
                            teacherPersona.gender,
                          )
                        : adaptTextToTeacherPersona(
                            t("comprehension.noRushHint"),
                            teacherPersona.gender,
                          ))}
                </span>
              </div>
            )}

            {result?.is_correct ? (
              <Button
                className="mx-auto max-w-[360px] rounded-2xl shadow-sm"
                onClick={() =>
                  advanceToNextQuestion(loadState.value.question.id)
                }
              >
                {questionTotal !== undefined && !hasNextQuestion
                  ? t("comprehension.finish")
                  : t("comprehension.nextQuestion")}
                <ArrowRight
                  aria-hidden="true"
                  className="viread-rtl-flip size-5"
                />
              </Button>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
