"use client";

import {
  CheckCircle2,
  LoaderCircle,
  Mic,
  MicOff,
  RefreshCw,
  SkipForward,
  Sparkles,
  Square,
  Volume2,
  XCircle,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { BookChildHeader } from "@/components/books/book-child-header";
import styles from "./comprehension-question.module.css";
import { ReadingWaitStatus } from "@/components/reading/reading-wait-status";
import { Button } from "@/components/common/button";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { ReadingReviewOwl } from "@/components/reading/reading-review-transition";
import { ReadingVoiceSettings } from "@/components/reading/reading-voice-settings";
import { VoiceEngineBadge } from "@/components/reading/voice-engine-badge";
import { useTranslations } from "@/hooks/use-i18n";
import { useReadingServices } from "@/hooks/use-reading-services";
import { useSpeechPlayer } from "@/hooks/use-speech-player";
import { requiresDeviceTeacherVoice } from "@/lib/reading/device-teacher-voice";
import { wasPlaybackCancelled } from "@/lib/reading/playback-interruption";
import { useTeacherPersona } from "@/hooks/use-teacher-persona";
import { delayWithSignal } from "@/lib/api/cold-start-retry";
import { invalidateApiReadCacheByPrefix } from "@/lib/api/read-cache";
import { ComprehensionCompletedError } from "@/lib/api/comprehension-service";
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
import { canSendSpeech } from "@/lib/reading/device-stt-policy";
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
import type { ChildProfileDTO } from "@/types/child";
import type {
  ComprehensionAnswerResultDTO,
  ComprehensionChoiceUI,
  ComprehensionQuestionViewModelUI,
} from "@/types/reading";

interface ComprehensionQuestionProps {
  child: ChildProfileDTO;
  initialLoading?: ReactNode;
  onComplete: () => void;
  onQuestionReady?: () => void;
  sessionId: string;
}

type QuestionLoadState =
  | { status: "loading" }
  | { status: "ready"; value: ComprehensionQuestionViewModelUI }
  | { status: "error" };

type VoicePhase = "idle" | "reading" | "listening" | "paused";
// In quiet mode, replay is speaker-only until listening is explicitly enabled.
type MicPause = "manual" | "quiet" | "interrupted" | null;

interface InterruptedQuizClip {
  readonly question: ComprehensionQuestionViewModelUI;
  readonly text: string;
  readonly choiceId?: string;
  readonly generation: number;
}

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
  oncapturechange?: ((ready: boolean) => void) | null;
  hasPendingUploads?: () => boolean;
  hasPendingSpeech?: () => boolean;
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
  | { readonly kind: "clue"; readonly transcript: string }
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
  const now = performance.now();

  if (
    !echoGuard.evaluate({
      text: alts[0].transcript,
      receivedAt: now,
      onsetAt,
    }).accept
  ) {
    return { kind: "echo_blocked" };
  }

  let recognizedChoice: Extract<
    ComprehensionVoiceAnalysis,
    { type: "CHOICE" }
  > | null = null;
  let chosenTranscript = "";
  let clarification: ResolvedSpeechAlternative | undefined;

  for (let i = 0; i < alts.length; i += 1) {
    const { transcript } = alts[i];
    if (
      i > 0 &&
      !echoGuard.evaluate({ text: transcript, receivedAt: now, onsetAt }).accept
    )
      continue;
    if (i === 0 && asksForReadingClue(transcript))
      return { kind: "clue", transcript };
    if (isSkipQuestionVoiceCommand(transcript)) {
      if (i === 0) return { kind: "skip", transcript };
      continue;
    }
    const analysis = analyzeComprehensionVoiceInput(transcript, choices);
    if (analysis.type === "NONE") continue;
    if (analysis.type === "STOP" || analysis.type === "REPLAY") {
      if (i === 0) return { kind: "analysis", transcript, analysis };
      continue;
    }
    if (analysis.type !== "CHOICE") {
      if (i === 0) return { kind: "analysis", transcript, analysis };
      clarification ??= { kind: "analysis", transcript, analysis };
      continue;
    }
    if (recognizedChoice && recognizedChoice.choice.id !== analysis.choice.id) {
      return {
        kind: "analysis",
        transcript: alts[0].transcript,
        analysis: {
          type: "AMBIGUOUS",
          candidates: [recognizedChoice.choice, analysis.choice],
          clarificationPrompt:
            "Mình chưa nghe rõ. Con nói lại hoặc chạm vào đáp án nhé.",
        },
      };
    }
    if (!recognizedChoice) {
      recognizedChoice = analysis;
      chosenTranscript = transcript;
    }
  }
  if (recognizedChoice)
    return {
      kind: "analysis",
      transcript: chosenTranscript,
      analysis: recognizedChoice,
    };
  return clarification ?? { kind: "none", transcript: alts[0].transcript };
}

type HeardReply = Extract<ResolvedSpeechAlternative, { transcript: string }>;

function resolveSpeechBatch(
  replies: readonly HeardReply[],
  choices: readonly ComprehensionChoiceUI[],
  stillSpeaking: boolean,
): HeardReply | null {
  // Some recognizers report "A" and "à không, con chọn B" in a single
  // callback. Only interpret a complete utterance. Stop always wins.
  const stop = replies.find(
    (reply) => reply.kind === "analysis" && reply.analysis.type === "STOP",
  );
  if (stop) return stop;
  if (stillSpeaking || !replies.length) return null;
  if (replies.length === 1) return replies[0];
  const conflict = replies.find(
    (reply) =>
      reply.kind === "analysis" &&
      (reply.analysis.type === "AMBIGUOUS" ||
        reply.analysis.type === "CONFLICT"),
  );
  if (conflict) return conflict;
  const transcript = replies.map((reply) => reply.transcript).join(" ");
  if (asksForReadingClue(transcript)) return { kind: "clue", transcript };
  if (isSkipQuestionVoiceCommand(transcript))
    return { kind: "skip", transcript };
  const analysis = analyzeComprehensionVoiceInput(transcript, choices);
  return analysis.type === "NONE"
    ? { kind: "none", transcript }
    : { kind: "analysis", transcript, analysis };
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
    typeof win.webkitAudioContext === "function"
  );
}

const REMIND_SILENCE_MS = 10_000;
const PAUSE_AFTER_REMINDER_MS = 12_000;
const BARE_LETTER_SETTLE_MS = 850;
const REVEAL_MS = 2_000;
const MAX_REVEAL_MS = 6_000;

function hasQuizVoiceCapabilities(): boolean {
  if (typeof window === "undefined") return false;
  if (
    !canSendSpeech() &&
    !isInjectedTestSpeechRecognition(getSpeechRecognitionCtor())
  ) {
    return detectBrowserWasmSttSupport().supported;
  }
  return (
    Boolean(getSpeechRecognitionCtor()) ||
    isAndroidNativeSpeechAvailable() ||
    typeof window.AudioContext === "function"
  );
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
  );
}

function asksForReadingClue(transcript: string): boolean {
  const normalized = transcript
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  // A literal choice can itself contain words such as "không biết".
  // Keep the request anchored to the child, not an arbitrary story fragment.
  const request = normalized.replace(/^(?:cô|thầy)(?: ơi)? /u, "");
  return (
    /^(?:(?:con|em|bé) )?(?:(?:không|chưa|chẳng) (?:biết|nhớ|hiểu|chắc)|bí rồi|bí quá|chịu rồi)(?: |$)/u.test(
      request,
    ) ||
    /^(?:(?:cho|giúp) (?:(?:con|em|bé) )?)?(?:một |xin )?(?:gợi ý|manh mối)(?: |$)/u.test(
      request,
    ) ||
    /^(?:con|em|bé) (?:cần|muốn|xin) (?:một )?(?:gợi ý|manh mối)(?: |$)/u.test(
      request,
    )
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

export function ComprehensionQuestion(props: ComprehensionQuestionProps) {
  // Never carry a pending clip, answer or microphone into another child's turn.
  return (
    <QuizTurn
      key={JSON.stringify([props.child.id, props.sessionId])}
      {...props}
    />
  );
}

function QuizTurn({
  child,
  initialLoading,
  onComplete,
  onQuestionReady,
  sessionId,
}: ComprehensionQuestionProps) {
  const t = useTranslations("reading");
  const tCommon = useTranslations("common");
  const tSpeech = useTranslations("speech");
  const replayDescriptionId = useId();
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
  const [micPaused, setMicPaused] = useState(false);
  const [interruptedClip, setInterruptedClip] =
    useState<InterruptedQuizClip | null>(null);
  const [showInterruption, setShowInterruption] = useState(false);
  const [speakingFeedback, setSpeakingFeedback] = useState(false);
  const replayingClipRef = useRef<InterruptedQuizClip | null>(null);
  const activeClipRef = useRef<InterruptedQuizClip | null>(null);
  const [feedbackNote, setFeedbackNote] = useState<string | null>(null);
  const [cluePending, setCluePending] = useState(false);
  const [skipping, setSkipping] = useState(false);
  const turnLocked = isSubmitting || result !== null || skipping;

  const mountedRef = useRef(false);
  const flowGenRef = useRef(0);
  const playbackSeqRef = useRef(0);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const prefetchAbortRef = useRef<AbortController | null>(null);
  const clueAbortRef = useRef<AbortController | null>(null);
  const remindTimerRef = useRef<number | null>(null);
  const voiceSettleTimerRef = useRef<number | null>(null);
  const restartTimerRef = useRef<number | null>(null);
  const silenceReminderCountRef = useRef(0);
  const turnLockedRef = useRef(false);
  const [skipFailed, setSkipFailed] = useState(false);
  // This preference belongs to this quiz only. A ref lets a tap cancel a
  // running reveal without restarting the explanation or activating the mic.
  const [autoNext, setAutoNext] = useState(true);
  const autoNextRef = useRef(true);
  const revealRef = useRef<{
    question: ComprehensionQuestionViewModelUI;
    feedback: string;
    timer?: AbortController;
  } | null>(null);
  const choiceButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const voicePausedRef = useRef<MicPause>(null);
  const setMicPause = useCallback((reason: MicPause) => {
    voicePausedRef.current = reason;
    setMicPaused(reason !== null);
  }, []);
  const warmedFallbackRef = useRef(false);
  // Android can stop audio before WebView reports a visibility change.
  const suspendedRef = useRef<VoicePhase | null>(null);
  const voicePhaseRef = useRef<VoicePhase>("idle");
  const pageHiddenRef = useRef(false);
  const isAway = useCallback(
    () => document.hidden || suspendedRef.current !== null,
    [],
  );
  const activeQuestionRef = useRef<ComprehensionQuestionViewModelUI | null>(
    null,
  );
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
    clearRemindTimer();
    clearVoiceSettleTimer();
    clearRestartTimer();
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      if ("oncapturechange" in rec) rec.oncapturechange = null;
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

  const stopAllVoice = useCallback(
    (reason?: "suspend" | "keepReplay") => {
      const previous = flowGenRef.current;
      const generation = previous + 1;
      flowGenRef.current = generation;
      replayingClipRef.current = null;
      const active = activeClipRef.current;
      const question = activeQuestionRef.current;
      activeClipRef.current = null;
      if (
        reason === "suspend" &&
        active?.question === question &&
        active.generation === previous &&
        !turnLockedRef.current
      ) {
        // Page lifecycle events can beat the media error. Capture the current
        // utterance before stopping it, even while its audio is still loading.
        setMicPause("interrupted");
        setInterruptedClip({ ...active, generation });
        setShowInterruption(true);
        setLastHeardTranscript(null);
        setVoicePhase("paused");
      } else if (reason && voicePausedRef.current === "interrupted") {
        // Repeated lifecycle events, silent hints and voice settings must not
        // discard replay or carry it past a change of question.
        setInterruptedClip((clip) =>
          clip?.question === question && clip.generation === previous
            ? { ...clip, generation }
            : null,
        );
      } else {
        if (voicePausedRef.current === "interrupted") setMicPause("quiet");
        setInterruptedClip(null);
        setShowInterruption(false);
      }
      setSpeakingFeedback(false);
      clueAbortRef.current?.abort();
      clueAbortRef.current = null;
      setCluePending(false);
      prefetchAbortRef.current?.abort();
      prefetchAbortRef.current = null;
      stopVoiceRecognition();
      speechPlayerRef.current.stop();
      setReadingChoiceId(null);
      setPreviewChoiceId(null);
      setSettlingChoiceId(null);
    },
    [setMicPause, stopVoiceRecognition],
  );

  useEffect(() => {
    mountedRef.current = true;
    lockSessionVoice(sessionId);
    void preloadReadingVoiceEngines({ warmWasmStt: false });
    const cleanupVoice = () => {
      flowGenRef.current += 1;
      activeClipRef.current = null;
      clueAbortRef.current?.abort();
      clueAbortRef.current = null;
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
        if ("oncapturechange" in rec) rec.oncapturechange = null;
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
    return () => {
      mountedRef.current = false;
      setActiveVoiceSession(null);
      cleanupVoice();
    };
  }, [clearRemindTimer, clearRestartTimer, clearVoiceSettleTimer, sessionId]);

  const speakGuarded = useCallback(
    async (
      text: string,
      gen: number,
      options?: { readonly adaptPersona?: boolean; readonly choiceId?: string },
    ): Promise<boolean> => {
      if (!mountedRef.current || gen !== flowGenRef.current || isAway())
        return false;
      const spokenText =
        options?.adaptPersona === false
          ? text
          : adaptTextToTeacherPersona(
              text,
              getEffectiveTeacherPersona().gender,
            );
      const id = `quiz-tts-${(playbackSeqRef.current += 1)}`;
      const question = activeQuestionRef.current;
      if (!question) return false;
      const clip = {
        question,
        text: spokenText,
        choiceId: options?.choiceId,
        generation: gen,
      };
      activeClipRef.current = clip;
      echoGuard.playbackStarted(id, spokenText, performance.now());
      try {
        // Prompts, clues and feedback can quote family books. They must stay
        // out of persistent coaching storage and shared device caches.
        await speechPlayerRef.current.play(spokenText, {
          coaching: true,
          ephemeral: true,
        });
        return mountedRef.current && gen === flowGenRef.current;
      } catch (error) {
        if (
          !mountedRef.current ||
          gen !== flowGenRef.current ||
          isAway() ||
          activeQuestionRef.current !== question
        )
          return false;
        // An unavailable clip (including a timeout before its first sound)
        // must not count as delivered or let the next turn arm the mic.
        const stopped = wasPlaybackCancelled(error);
        revealRef.current?.timer?.abort();
        stopAllVoice();
        setMicPause(stopped ? "manual" : "interrupted");
        setVoicePhase("paused");
        setLastHeardTranscript(null);
        if (!stopped) {
          setInterruptedClip({ ...clip, generation: flowGenRef.current });
          setShowInterruption(true);
        }
        return false;
      } finally {
        if (activeClipRef.current === clip) activeClipRef.current = null;
        echoGuard.playbackEnded(id, performance.now());
      }
    },
    [echoGuard, isAway, setMicPause, stopAllVoice],
  );

  const replayInterruptedClip = async (clip: InterruptedQuizClip) => {
    if (
      !mountedRef.current ||
      isAway() ||
      activeQuestionRef.current !== clip.question ||
      clip.generation !== flowGenRef.current ||
      replayingClipRef.current
    )
      return;
    replayingClipRef.current = clip;
    setShowInterruption(false);
    setVoicePhase("reading");
    setReadingChoiceId(clip.choiceId ?? null);
    try {
      await speakGuarded(clip.text, clip.generation, {
        adaptPersona: false,
        choiceId: clip.choiceId,
      });
    } finally {
      if (
        replayingClipRef.current === clip &&
        clip.generation === flowGenRef.current &&
        mountedRef.current
      ) {
        replayingClipRef.current = null;
        setReadingChoiceId(null);
        setVoicePhase("paused");
      }
    }
  };

  // Remembered across reloads so the progress bar does not jump while loading.
  const questionPosition = progress.position;
  const questionTotal = progress.total;
  const advanceToNextQuestion = useCallback(
    (questionId: string) => {
      const active = activeQuestionRef.current;
      if (!active || active.question.id !== questionId) return;
      activeQuestionRef.current = null;
      stopAllVoice();
      if (
        active.position === undefined ||
        active.total === undefined ||
        active.position >= active.total
      ) {
        onCompleteRef.current();
        return;
      }
      silenceReminderCountRef.current = 0;
      setSelectedAnswer(null);
      setLastHeardTranscript(null);
      setResult(null);
      setFeedbackNote(null);
      setSkipping(false);
      setVoicePhase(voicePausedRef.current ? "paused" : "idle");
      invalidateApiReadCacheByPrefix(
        `/tutor/sessions/${encodeURIComponent(sessionId)}/questions`,
      );
      setLoadState({ status: "loading" });
      setLoadKey((key) => key + 1);
    },
    [sessionId, stopAllVoice],
  );

  const startVoiceListenRef = useRef<
    (value: ComprehensionQuestionViewModelUI, gen: number) => void
  >(() => undefined);
  const readQuestionAloudRef = useRef<
    (value: ComprehensionQuestionViewModelUI) => Promise<void>
  >(async () => undefined);

  const showClue = useCallback(async () => {
    const active = activeQuestionRef.current;
    if (!active || turnLockedRef.current || isAway() || clueAbortRef.current)
      return;
    stopAllVoice("keepReplay");
    const gen = flowGenRef.current;
    const controller = new AbortController();
    clueAbortRef.current = controller;
    const stillCurrent = () =>
      !controller.signal.aborted &&
      mountedRef.current &&
      gen === flowGenRef.current &&
      !turnLockedRef.current &&
      !isAway() &&
      activeQuestionRef.current === active;
    setVoicePhase(voicePausedRef.current ? "paused" : "reading");
    setLastHeardTranscript(null);
    setFeedbackNote(null);
    setCluePending(true);
    let excerpt: string | null | undefined;
    try {
      excerpt = await comprehensionService.getClue?.(
        sessionId,
        active.question.id,
        active.question.page_revision_id,
        controller.signal,
      );
    } catch (error) {
      if (!stillCurrent()) return;
      if (
        isServiceError(error) &&
        [401, 403, 404, 409, 410].includes(error.status)
      ) {
        activeQuestionRef.current = null;
        stopAllVoice();
        setLoadState({ status: "error" });
        return;
      }
      // A brief network problem must never become a wrong answer.
    } finally {
      if (clueAbortRef.current === controller) {
        clueAbortRef.current = null;
        setCluePending(false);
      }
    }
    if (!stillCurrent()) return;
    const message = excerpt ?? t("comprehension.findClue");
    setFeedbackNote(message);
    if (voicePausedRef.current || !hasQuizVoiceCapabilities()) {
      setVoicePhase(voicePausedRef.current ? "paused" : "idle");
      return;
    }
    const spokenClue =
      excerpt ?? "Con tìm một từ trong câu hỏi ở bài vừa đọc rồi thử chọn nhé.";
    const heard = await speakGuarded(spokenClue, gen, { adaptPersona: false });
    if (heard && stillCurrent() && !voicePausedRef.current)
      startVoiceListenRef.current(active, gen);
  }, [comprehensionService, isAway, sessionId, speakGuarded, stopAllVoice, t]);

  // The answer is already saved. Only the explanation and its clock may
  // restart on return. Neither can trigger another submission or recording.
  const continueAfterFeedback = useCallback(() => {
    const reveal = revealRef.current;
    if (!reveal || reveal.question !== activeQuestionRef.current || isAway())
      return;
    revealRef.current = null;
    reveal.timer?.abort();
    advanceToNextQuestion(reveal.question.question.id);
  }, [advanceToNextQuestion, isAway]);

  const showFeedback = useCallback(
    async (withAudio = true) => {
      const reveal = revealRef.current;
      if (
        !reveal ||
        reveal.timer ||
        reveal.question !== activeQuestionRef.current ||
        isAway()
      )
        return;
      const timer = new AbortController();
      reveal.timer = timer;
      const { signal } = timer;
      const gen = flowGenRef.current;
      const speakExplanation = async () => {
        setSpeakingFeedback(true);
        try {
          return await speakGuarded(reveal.feedback, gen, {
            adaptPersona: false,
          });
        } finally {
          if (mountedRef.current && gen === flowGenRef.current)
            setSpeakingFeedback(false);
        }
      };
      const speech =
        withAudio && hasQuizVoiceCapabilities() && !voicePausedRef.current
          ? speakExplanation()
          : undefined;
      try {
        await Promise.race([
          Promise.all([delayWithSignal(REVEAL_MS, signal), speech]),
          delayWithSignal(MAX_REVEAL_MS, signal),
        ]);
        if (
          !signal.aborted &&
          autoNextRef.current &&
          revealRef.current === reveal
        ) {
          continueAfterFeedback();
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        timer.abort();
        if (reveal.timer === timer) reveal.timer = undefined;
      }
    },
    [continueAfterFeedback, isAway, speakGuarded],
  );

  const changePace = (automatic: boolean) => {
    if (isAway()) return;
    autoNextRef.current = automatic;
    setAutoNext(automatic);
    const reveal = revealRef.current;
    if (!reveal) return;
    if (!automatic) {
      reveal.timer?.abort();
      reveal.timer = undefined;
    } else if (!reveal.timer) {
      // Give a fresh reading interval when resuming, without speaking twice.
      void showFeedback(false);
    }
  };

  // Ghi dấu bỏ qua cho câu hiện tại hoặc cả phần còn lại trước khi chuyển tiếp. Nếu lưu
  // lỗi, giữ nguyên câu để bé có thể thử lại.
  const skipQuestions = useCallback(
    async (scope: "current" | "remaining") => {
      const active = activeQuestionRef.current;
      if (!active || turnLockedRef.current || isAway()) return;
      turnLockedRef.current = true;
      stopAllVoice();
      setVoicePhase(voicePausedRef.current ? "paused" : "idle");
      setSkipping(true);
      setSkipFailed(false);
      setFeedbackNote(null);
      try {
        if (scope === "current") {
          await comprehensionService.skipQuestion(
            sessionId,
            active.question.id,
          );
        } else {
          await comprehensionService.skipRemaining?.(sessionId);
        }
      } catch {
        if (!mountedRef.current || activeQuestionRef.current !== active) return;
        turnLockedRef.current = false;
        setSkipping(false);
        setSkipFailed(true);
        if (
          !voicePausedRef.current &&
          !isAway() &&
          hasQuizVoiceCapabilities()
        ) {
          startVoiceListenRef.current(active, flowGenRef.current);
        }
        return;
      }
      if (!mountedRef.current || activeQuestionRef.current !== active) return;
      if (scope === "current") advanceToNextQuestion(active.question.id);
      else onCompleteRef.current();
    },
    [
      advanceToNextQuestion,
      comprehensionService,
      isAway,
      sessionId,
      stopAllVoice,
    ],
  );

  // Khóa lượt trả lời để thao tác chạm và nhận dạng giọng nói đến cùng lúc không gửi hai
  // đáp án cho một câu.
  const submitAnswer = useCallback(
    async (answer: string) => {
      const active = activeQuestionRef.current;
      if (!active || turnLockedRef.current || isAway()) return;
      // One synchronous lock covers touch, speech, grading and the entire reveal.
      turnLockedRef.current = true;
      stopAllVoice();
      setVoicePhase(voicePausedRef.current ? "paused" : "idle");
      setSelectedAnswer(answer);
      setIsSubmitting(true);
      setSkipFailed(false);
      setFeedbackNote(null);

      let graded: ComprehensionAnswerResultDTO;
      try {
        // Show the saved result as soon as it arrives. The separate reveal
        // timer below still leaves time to read or hear the explanation.
        graded = await comprehensionService.submitAnswer(
          sessionId,
          active.question.id,
          answer,
        );
      } catch (error) {
        if (!mountedRef.current || activeQuestionRef.current !== active) return;
        turnLockedRef.current = false;
        setIsSubmitting(false);
        setSelectedAnswer(null);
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
          !voicePausedRef.current &&
          !isAway()
        ) {
          startVoiceListenRef.current(active, flowGenRef.current);
        }
        return;
      }
      if (!mountedRef.current || activeQuestionRef.current !== active) return;

      // The server can replay the original choice after a lost response.
      // Nếu phản hồi lần đầu bị mất, máy chủ có thể trả lại đáp án bé đã nộp trước đó. Đánh
      // dấu lựa chọn theo bản ghi đó.
      const recorded = active.choices.find(
        (choice) => choice.value === graded.submitted_answer,
      );
      setSelectedAnswer(recorded?.value ?? answer);
      setIsSubmitting(false);
      setResult(graded);
      const correct = active.choices.find((choice) =>
        matchesCorrectChoice(choice, graded.correct_answer),
      );
      const correctLabel = correct?.label ?? graded.correct_answer?.trim();
      const canSpeak = hasQuizVoiceCapabilities() && !voicePausedRef.current;
      const feedback = graded.is_correct
        ? canSpeak
          ? prompts.next("quizCorrect")
          : t("comprehension.correctPraise")
        : correctLabel
          ? t("comprehension.correctAnswerFeedback", { answer: correctLabel })
          : t("comprehension.choiceStateWrong");
      setFeedbackNote(feedback);
      revealRef.current = { question: active, feedback };
      await showFeedback();
    },
    [
      comprehensionService,
      isAway,
      prompts,
      sessionId,
      showFeedback,
      stopAllVoice,
      t,
    ],
  );

  const startVoiceListen = useCallback(
    (value: ComprehensionQuestionViewModelUI, gen: number) => {
      if (
        !mountedRef.current ||
        gen !== flowGenRef.current ||
        isAway() ||
        voicePausedRef.current
      ) {
        return;
      }
      setVoicePhase("idle");
      const rawCtor = getSpeechRecognitionCtor();
      const freshHealth =
        getVoiceEngineHealthForRouting() ?? getFreshVoiceEngineHealth();
      const localSttReady = Boolean(
        canSendSpeech() &&
        freshHealth?.local.available &&
        freshHealth.local.stt_ready,
      );
      const needsWasmWarmup =
        (!canSendSpeech() || !isAndroidNativeSpeechAvailable()) &&
        !isInjectedTestSpeechRecognition(rawCtor) &&
        !localSttReady &&
        detectBrowserWasmSttSupport().supported &&
        !getBrowserWasmSttClient().isReady();

      const beginRecognition = () => {
        if (
          !mountedRef.current ||
          gen !== flowGenRef.current ||
          isAway() ||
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
        stopVoiceRecognition();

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

        let capturing = false;
        let deadline = 0;
        let remainingMs: number | undefined;
        const armReminder = (remaining?: number) => {
          clearRemindTimer();
          remainingMs = undefined;
          if (!capturing) return;
          const delayMs =
            remaining ??
            (silenceReminderCountRef.current === 0
              ? REMIND_SILENCE_MS
              : PAUSE_AFTER_REMINDER_MS);
          deadline = Date.now() + delayMs;
          remindTimerRef.current = window.setTimeout(() => {
            if (
              !mountedRef.current ||
              gen !== flowGenRef.current ||
              recognitionRef.current !== rec ||
              !capturing ||
              isAway() ||
              voicePausedRef.current ||
              turnLockedRef.current ||
              activeQuestionRef.current?.question.id !== boundQuestionId
            ) {
              return;
            }
            // A real word can start just before the deadline. Give both
            // speech capture and the in-flight recognition time to finish.
            if (
              rec.hasPendingSpeech?.() ||
              rec.hasPendingUploads?.() ||
              voiceSettleTimerRef.current !== null
            ) {
              armReminder(500);
              return;
            }
            if (silenceReminderCountRef.current > 0) {
              setMicPause("quiet");
              setVoicePhase("paused");
              setLastHeardTranscript(null);
              stopAllVoice();
              return;
            }
            silenceReminderCountRef.current = 1;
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

        const captureChanged = (ready: boolean) => {
          if (
            !mountedRef.current ||
            recognitionRef.current !== rec ||
            gen !== flowGenRef.current ||
            voicePausedRef.current ||
            isAway() ||
            turnLockedRef.current ||
            activeQuestionRef.current?.question.id !== boundQuestionId ||
            capturing === ready
          )
            return;
          capturing = ready;
          if (ready) {
            setVoicePhase("listening");
            armReminder(remainingMs);
          } else {
            remainingMs = Math.max(0, deadline - Date.now());
            clearRemindTimer();
            setVoicePhase("idle");
          }
        };

        const signalsCapture = "oncapturechange" in rec;
        if (signalsCapture) rec.oncapturechange = captureChanged;
        const startCapture = () => {
          insideStart = true;
          try {
            rec.start();
            // Synchronous recognition adapters have no separate ready event.
            if (!signalsCapture) captureChanged(true);
          } catch {
            stopVoiceRecognition();
            setVoicePhase("idle");
          } finally {
            insideStart = false;
          }
        };

        rec.onresult = (event) => {
          if (
            !mountedRef.current ||
            gen !== flowGenRef.current ||
            recognitionRef.current !== rec ||
            isAway() ||
            turnLockedRef.current ||
            activeQuestionRef.current?.question.id !== boundQuestionId
          ) {
            return;
          }
          let stillSpeaking = false;
          // Check interim provisional highlight (only previews, NEVER submits!)
          for (let idx = event.results.length - 1; idx >= 0; idx -= 1) {
            const item = event.results[idx];
            if (!item || item.isFinal) continue;
            if (!isItemFencedIn(item)) continue;
            const interimText = item[0]?.transcript?.trim() ?? "";
            if (interimText) {
              stillSpeaking = true;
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

          const replies: HeardReply[] = [];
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
            const reply = resolveBestSpeechAlternative(
              item,
              value.choices,
              echoGuard,
            );
            if ("transcript" in reply) replies.push(reply);
          }

          const resolved = resolveSpeechBatch(
            replies,
            value.choices,
            stillSpeaking,
          );
          if (!resolved) return;
          clearVoiceSettleTimer();
          armReminder();
          networkErrorStreak = 0;
          const transcript = resolved.transcript;
          setLastHeardTranscript(transcript);

          if (resolved.kind === "clue") {
            void showClue();
            return;
          }
          if (resolved.kind === "skip") {
            void skipQuestions("current");
            return;
          }

          if (resolved.kind === "none") {
            setPreviewChoiceId(null);
            return;
          }

          const { analysis } = resolved;
          if (analysis.type === "STOP") {
            setPreviewChoiceId(null);
            setLastHeardTranscript(null);
            setMicPause("manual");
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
            // Bare single-letter utterance ("A", "A ạ") waits 850ms so cross-segment
            // self-correction ("A" -> "à không, con chọn B") can retract cleanly.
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
                  turnLockedRef.current ||
                  activeQuestionRef.current?.question.id !== boundQuestionId
                ) {
                  return;
                }
                // The child can start correcting a letter before the
                // recognizer has produced even its first partial result.
                if (rec.hasPendingSpeech?.() || rec.hasPendingUploads?.()) {
                  setPreviewChoiceId(null);
                  return;
                }
                void submitAnswer(targetVal);
              }, settleMs);
            } else {
              setSettlingChoiceId(null);
              void submitAnswer(analysis.choice.value);
            }
            return;
          }
          setPreviewChoiceId(null);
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
            captureChanged(false);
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
          captureChanged(false);
          if (fatalError || insideStart) {
            stopVoiceRecognition();
            setVoicePhase("idle");
            return;
          }
          if (
            mountedRef.current &&
            gen === flowGenRef.current &&
            !voicePausedRef.current &&
            !turnLockedRef.current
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
                isAway() ||
                turnLockedRef.current
              ) {
                return;
              }
              startCapture();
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

        startCapture();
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
      skipQuestions,
      clearRemindTimer,
      clearRestartTimer,
      clearVoiceSettleTimer,
      echoGuard,
      isAway,
      prompts,
      sessionId,
      setMicPause,
      showClue,
      speakGuarded,
      speechService,
      stopAllVoice,
      stopVoiceRecognition,
      submitAnswer,
    ],
  );

  const readQuestionAloud = useCallback(
    async (value: ComprehensionQuestionViewModelUI, replayOnly = false) => {
      if (!mountedRef.current || (voicePausedRef.current && !replayOnly))
        return;
      if (isAway()) {
        suspendedRef.current = "reading";
        return;
      }
      // Only auto-start voice walkthrough when the browser supports voice
      // recognition or speech synthesis (keeps non-audio unit environments calm).
      if (!hasBrowserAudioOrVoiceApi()) return;
      lockSessionVoice(sessionId);

      stopAllVoice();
      const gen = flowGenRef.current;
      setVoicePhase("reading");

      if (
        !replayOnly &&
        (!canSendSpeech() || !isAndroidNativeSpeechAvailable()) &&
        !isInjectedTestSpeechRecognition(getSpeechRecognitionCtor()) &&
        detectBrowserWasmSttSupport().supported &&
        !getBrowserWasmSttClient().isReady()
      ) {
        const routingHealth = getVoiceEngineHealthForRouting();
        if (!canSendSpeech()) {
          if (!warmedFallbackRef.current) {
            warmedFallbackRef.current = true;
            void getBrowserWasmSttClient()
              .init()
              .catch(() => undefined);
          }
        } else if (!routingHealth) {
          // A long quiz can outlive the health cache. Refresh it while the
          // question plays. The listening phase still handles real outages.
          void fetchVoiceEngineHealth().catch(() => null);
        } else if (
          routingHealth.local.available &&
          routingHealth.local.stt_ready
        ) {
          warmedFallbackRef.current = false;
        } else if (!warmedFallbackRef.current) {
          warmedFallbackRef.current = true;
          void getBrowserWasmSttClient()
            .init()
            .catch(() => undefined);
        }
      }

      // Start the question prompt first so it gets first priority on the local voice
      // worker (lowest TTFA), then pre-fetch choices B/C/D in background with an
      // AbortSignal tied to stopAllVoice() / unmount.
      // Never apply teacher-persona rewrite to story questions or answer choices!
      const questionPromise = speakGuarded(value.question.prompt, gen, {
        adaptPersona: false,
      });

      if (value.choices.length > 1) {
        const prefetchChoices = value.choices.slice(1).map((choice, offset) => {
          const letter = choiceLetterForSpeech(choice, offset + 1);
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
                ephemeral: true,
                signal: prefetchController.signal,
              });
            }
          })();
        } else if (
          !requiresDeviceTeacherVoice() &&
          typeof speechService.synthesize === "function"
        ) {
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
                  ephemeral: true,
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

      for (let i = 0; i < value.choices.length; i += 1) {
        const choice = value.choices[i];
        const letter = choiceLetterForSpeech(choice, i);
        if (!mountedRef.current || gen !== flowGenRef.current) return;
        setReadingChoiceId(choice.id);
        const ok = await speakGuarded(
          `Đáp án ${letter}: ${choice.label}`,
          gen,
          { adaptPersona: false, choiceId: choice.id },
        );
        if (!ok) {
          if (mountedRef.current && gen === flowGenRef.current)
            setReadingChoiceId(null);
          return;
        }
      }

      if (!mountedRef.current || gen !== flowGenRef.current) return;
      setReadingChoiceId(null);
      // Replaying a question after an idle break is a speaker-only action.
      if (replayOnly) {
        setVoicePhase("paused");
        return;
      }
      if (!(await speakGuarded(prompts.next("quizAskChoice"), gen))) return;

      if (mountedRef.current && gen === flowGenRef.current) {
        startVoiceListenRef.current(value, gen);
      }
    },
    [isAway, prompts, sessionId, speakGuarded, speechService, stopAllVoice],
  );

  useEffect(() => {
    onCompleteRef.current = onComplete;
    voicePhaseRef.current = voicePhase;
    speechPlayerRef.current = speechPlayer;
    startVoiceListenRef.current = startVoiceListen;
    readQuestionAloudRef.current = readQuestionAloud;
  });

  useEffect(() => {
    let active = true;
    activeQuestionRef.current = null;
    silenceReminderCountRef.current = 0;
    void comprehensionService
      .getQuestion(sessionId)
      .then((value) => {
        if (!active) return;
        activeQuestionRef.current = value;
        turnLockedRef.current = false;
        setProgress({ position: value.position, total: value.total });
        setLoadState({ status: "ready", value });
        if (!voicePausedRef.current) {
          void readQuestionAloudRef.current(value);
        }
      })
      .catch((error: unknown) => {
        if (!active) return;
        // Máy chủ đã có đủ câu trả lời hoặc dấu bỏ qua thì tới thẳng báo cáo, kể cả khi bé
        // vừa tải lại trang.
        if (error instanceof ComprehensionCompletedError) {
          onCompleteRef.current();
        } else {
          setLoadState({ status: "error" });
        }
      });

    return () => {
      active = false;
      activeQuestionRef.current = null;
      revealRef.current?.timer?.abort();
      revealRef.current = null;
    };
  }, [comprehensionService, loadKey, sessionId]);

  useEffect(() => {
    if (loadState.status === "ready") onQuestionReady?.();
  }, [loadState.status, onQuestionReady]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const suspend = () => {
      // Preserve the first interruption. A tab can fire visibilitychange,
      // pagehide and the Android event for the same trip to the background.
      suspendedRef.current ??=
        recognitionRef.current || turnLockedRef.current
          ? "listening"
          : voicePhaseRef.current;
      const reveal = revealRef.current;
      if (reveal) {
        reveal.timer?.abort();
        reveal.timer = undefined;
      }
      stopAllVoice("suspend");
      setVoicePhase(voicePausedRef.current ? "paused" : "idle");
    };
    const resume = () => {
      const from = suspendedRef.current;
      if (
        !from ||
        document.hidden ||
        pageHiddenRef.current ||
        !mountedRef.current
      )
        return;
      suspendedRef.current = null;
      if (voicePausedRef.current === "interrupted") return;
      if (revealRef.current) {
        void showFeedback();
        return;
      }
      const active = activeQuestionRef.current;
      if (!active || voicePausedRef.current || turnLockedRef.current) return;
      if (from === "reading") {
        void readQuestionAloudRef.current(active);
      } else if (from === "listening" && hasQuizVoiceCapabilities()) {
        startVoiceListenRef.current(active, flowGenRef.current);
      }
    };
    const handleVisibilityChange = () =>
      document.hidden ? suspend() : resume();
    const handlePageHide = () => {
      pageHiddenRef.current = true;
      suspend();
    };
    const handlePageShow = () => {
      pageHiddenRef.current = false;
      resume();
    };
    // Unplugging a headset can send the Android background event while
    // WebView stays visible and focused. Let the next real interaction
    // continue silently even if there is no corresponding resume event.
    const resumeSilently = (event: Event) => {
      if (
        !suspendedRef.current ||
        !event.isTrusted ||
        document.hidden ||
        pageHiddenRef.current ||
        !document.hasFocus()
      )
        return;
      setMicPause(voicePausedRef.current ?? "manual");
      setVoicePhase("paused");
      resume();
    };
    if (document.hidden) suspend();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    document.addEventListener("viread:android-background", suspend);
    document.addEventListener("viread:android-resume", resume);
    window.addEventListener("viread:android-resume", resume);
    window.addEventListener("focus", resume);
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("pageshow", handlePageShow);
    window.addEventListener("pointerdown", resumeSilently, true);
    window.addEventListener("keydown", resumeSilently, true);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      document.removeEventListener("viread:android-background", suspend);
      document.removeEventListener("viread:android-resume", resume);
      window.removeEventListener("viread:android-resume", resume);
      window.removeEventListener("focus", resume);
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("pageshow", handlePageShow);
      window.removeEventListener("pointerdown", resumeSilently, true);
      window.removeEventListener("keydown", resumeSilently, true);
    };
  }, [setMicPause, showFeedback, stopAllVoice]);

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
    if (!result || loadState.status !== "ready") return;
    const correct = loadState.value.choices.find((choice) =>
      result.is_correct
        ? choice.value === selectedAnswer
        : matchesCorrectChoice(choice, result.correct_answer),
    );
    if (correct) {
      choiceButtonRefs.current.get(correct.id)?.scrollIntoView?.({
        block: "nearest",
        behavior: prefersReducedMotion() ? "auto" : "smooth",
      });
    }
  }, [loadState, result, selectedAnswer]);

  if (loadKey === 0 && loadState.status === "loading" && initialLoading) {
    return initialLoading;
  }

  const playingHeldAudio = Boolean(
    speakingFeedback || (interruptedClip && voicePhase === "reading"),
  );
  const handleToggleVoicePause = () => {
    const reveal = revealRef.current;
    const currentClip =
      replayingClipRef.current ??
      (speakingFeedback && reveal
        ? { question: reveal.question, text: reveal.feedback }
        : null);
    if (currentClip && currentClip.question === activeQuestionRef.current) {
      reveal?.timer?.abort();
      stopAllVoice();
      setMicPause("interrupted");
      setVoicePhase("paused");
      setInterruptedClip({ ...currentClip, generation: flowGenRef.current });
      return;
    }
    if (micPaused) {
      if (voicePhaseRef.current === "reading" || interruptedClip)
        stopAllVoice();
      setMicPause(null);
      if (loadState.status === "ready" && !turnLockedRef.current) {
        startVoiceListen(loadState.value, flowGenRef.current);
      }
    } else {
      setMicPause("manual");
      setVoicePhase("paused");
      setLastHeardTranscript(null);
      stopAllVoice();
    }
  };

  const replayIndex = interruptedClip?.choiceId
    ? interruptedClip.question.choices.findIndex(
        (choice) => choice.id === interruptedClip.choiceId,
      )
    : -1;
  const replayLetter =
    interruptedClip && replayIndex >= 0
      ? choiceLetterForSpeech(
          interruptedClip.question.choices[replayIndex]!,
          replayIndex,
        )
      : null;
  const voiceStatusPill =
    voicePhase === "listening" ? (
      <span className="inline-flex max-w-full min-w-0 items-center gap-2 rounded-full border border-emerald-500/35 bg-success-surface px-3 py-1 text-xs font-extrabold text-emerald-950">
        <span
          aria-hidden="true"
          className="size-2 rounded-full bg-emerald-600 motion-safe:animate-pulse"
        />
        {t("comprehension.listeningBadge")}
      </span>
    ) : voicePhase === "reading" ? (
      <span className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full border border-primary/30 bg-sky px-3 py-1 text-xs font-extrabold text-primary-hover">
        <Volume2 aria-hidden="true" className="size-3.5 shrink-0" />
        {interruptedClip
          ? t("comprehension.replayAudio")
          : t("comprehension.readingBadge")}
      </span>
    ) : voicePhase === "paused" ? (
      <span className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full border border-border bg-surface-subtle px-3 py-1 text-xs font-bold text-muted">
        <MicOff aria-hidden="true" className="size-3.5 shrink-0" />
        {t("comprehension.pausedBadge")}
      </span>
    ) : null;

  return (
    <section
      className={cn(
        styles.screen,
        "mx-auto flex min-h-dvh w-full max-w-[1440px] flex-col gap-3 px-3.5 pt-0 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:gap-5 sm:px-8 sm:py-6",
      )}
    >
      <BookChildHeader
        backHref="/dashboard"
        child={child}
        mobileLabel={t("session.mobileLabel")}
      />
      <div
        className={cn(
          styles.body,
          "mx-auto flex w-full max-w-[760px] flex-col gap-2.5 sm:gap-4",
        )}
      >
        <div
          className={cn(
            styles.summary,
            "rounded-2xl border border-primary/20 bg-linear-to-br from-sky via-cream to-[#fff1bf] px-3 py-2 shadow-xs sm:px-6 sm:py-4",
          )}
        >
          <div className="flex min-w-0 items-center gap-2 sm:gap-4">
            <ReadingReviewOwl
              className={cn(styles.owl, "h-auto w-12 shrink-0 sm:w-20")}
            />
            <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-2 gap-y-1">
              <h1 className="min-w-0 basis-full text-base leading-tight font-extrabold tracking-tight text-balance wrap-anywhere text-primary-hover sm:basis-auto sm:text-[1.5rem] sm:leading-snug">
                {t("comprehension.heading")}
              </h1>
              {loadState.status === "ready" && (
                <p className="rounded-full bg-purple/85 px-2 py-1 text-xs font-extrabold text-purple-ink sm:px-3 sm:text-sm">
                  {loadState.value.progress_label}
                </p>
              )}
              {voiceStatusPill}
            </div>
          </div>
          <div
            aria-hidden="true"
            className={cn(styles.progress, "mt-2 grid w-full gap-1.5 sm:mt-3")}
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
            <ReadingWaitStatus
              label={t("comprehension.loadingAria")}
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
              <Button className="w-full sm:w-auto" onClick={onComplete}>
                {t("comprehension.skipToReport")}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div
              className={cn(
                styles.prompt,
                "rounded-2xl border border-primary/20 bg-gradient-to-b from-cream via-cream/75 to-white px-2.5 py-3 shadow-sm min-[360px]:px-3 sm:p-5",
              )}
            >
              <p
                className="viread-learning-content text-[1.375rem] leading-snug font-extrabold wrap-anywhere text-ink sm:text-[1.75rem] sm:leading-[1.3]"
                dir="ltr"
                lang="vi"
              >
                {loadState.value.question.prompt}
              </p>
              <div
                className={cn(
                  styles.toolbar,
                  "mt-3 flex flex-wrap items-center gap-1 min-[360px]:gap-1.5 sm:gap-2",
                )}
                data-testid="comprehension-audio-toolbar"
              >
                <button
                  type="button"
                  aria-describedby={
                    replayLetter ? replayDescriptionId : undefined
                  }
                  disabled={
                    playingHeldAudio || (turnLocked && !interruptedClip)
                  }
                  onClick={() => {
                    if (isAway()) return;
                    if (interruptedClip) {
                      void replayInterruptedClip(interruptedClip);
                      return;
                    }
                    const replayOnly =
                      voicePausedRef.current === "quiet" ||
                      voicePausedRef.current === "interrupted";
                    if (!replayOnly) setMicPause(null);
                    setLastHeardTranscript(null);
                    void readQuestionAloud(loadState.value, replayOnly);
                  }}
                  className="inline-flex min-h-11 min-w-[72px] max-w-full cursor-pointer items-center justify-center gap-1.5 rounded-full border border-primary/25 bg-sky/75 px-2 text-xs min-[375px]:px-3 font-bold text-primary-hover shadow-2xs transition-colors hover:bg-sky focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary sm:px-3.5 sm:text-sm"
                >
                  {replayLetter ? (
                    <bdi
                      aria-hidden="true"
                      className="inline-flex size-[1.25rem] shrink-0 items-center justify-center rounded-full bg-primary text-xs leading-none font-extrabold text-white"
                    >
                      {replayLetter}
                    </bdi>
                  ) : (
                    <Volume2
                      aria-hidden="true"
                      className="hidden size-4 shrink-0 min-[360px]:block"
                    />
                  )}
                  {t("comprehension.replayAudio")}
                </button>
                <button
                  type="button"
                  disabled={turnLocked && !playingHeldAudio}
                  onClick={handleToggleVoicePause}
                  aria-pressed={playingHeldAudio ? undefined : micPaused}
                  className={cn(
                    "inline-flex min-h-11 min-w-[72px] max-w-full cursor-pointer items-center justify-center gap-1.5 rounded-full border px-1.5 text-xs font-bold shadow-2xs min-[360px]:px-2 min-[375px]:px-3 transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary sm:px-3.5 sm:text-sm",
                    micPaused
                      ? "border-amber-400 bg-warning-surface text-ink hover:bg-amber-200/80"
                      : "border-primary/35 bg-white text-ink hover:bg-cream",
                  )}
                >
                  {playingHeldAudio ? (
                    <>
                      <Square aria-hidden="true" className="size-4" />
                      {t("session.stopSelfRecording")}
                    </>
                  ) : micPaused ? (
                    <>
                      <Mic
                        aria-hidden="true"
                        className="hidden size-4 shrink-0 min-[360px]:block text-amber-900"
                      />
                      {t("comprehension.enableVoice")}
                    </>
                  ) : (
                    <>
                      <MicOff
                        aria-hidden="true"
                        className="hidden size-4 shrink-0 min-[360px]:block text-primary"
                      />
                      {t("comprehension.pauseVoice")}
                    </>
                  )}
                </button>
                {!result && comprehensionService.getClue ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="compact"
                    fullWidth={false}
                    className="min-h-11 min-w-[72px] rounded-full px-2.5 text-sm min-[375px]:px-4"
                    disabled={turnLocked || cluePending}
                    onClick={() => void showClue()}
                    aria-busy={cluePending}
                  >
                    {t("comprehension.askClue")}
                  </Button>
                ) : null}
              </div>
              <div
                className={cn(
                  styles.guidance,
                  "mt-2 flex flex-wrap items-center justify-between gap-2 sm:mt-3",
                )}
              >
                <span
                  className={cn(
                    "inline-flex min-w-0 grow basis-full items-center gap-1.5 text-sm font-semibold sm:basis-56",
                    result ? "text-emerald-950" : "text-muted",
                  )}
                  role="status"
                >
                  <Sparkles
                    aria-hidden="true"
                    className="size-4 shrink-0 text-primary"
                  />
                  {replayLetter && (
                    <span
                      id={replayDescriptionId}
                      className={
                        voicePhase === "reading" ? undefined : "sr-only"
                      }
                    >
                      {t("comprehension.replayChoiceOnly", {
                        letter: replayLetter,
                      })}
                    </span>
                  )}
                  {replayLetter && voicePhase === "reading"
                    ? null
                    : showInterruption
                      ? replayLetter
                        ? t("comprehension.interruptedChoice", {
                            letter: replayLetter,
                          })
                        : tSpeech("playback.partialPlayback")
                      : isSubmitting
                        ? t("comprehension.choiceStateChecking")
                        : result
                          ? feedbackNote
                          : voicePhase === "listening"
                            ? t("comprehension.voiceHintChip", {
                                letters: loadState.value.choices
                                  .map(choiceLetterForSpeech)
                                  .join(", "),
                              })
                            : t("comprehension.touchHintChip")}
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

            <div
              className={cn(
                styles.choices,
                "grid gap-2 sm:gap-3",
                loadState.value.choices.length === 4 &&
                  loadState.value.choices.every(
                    ({ label }) => label.length <= 6 && !/\s/u.test(label),
                  ) &&
                  styles.shortChoices,
              )}
            >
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
                    className={cn(
                      "group flex min-h-14 w-full items-center gap-2 rounded-2xl border-2 px-2.5 py-2 text-start text-body font-semibold transition-[transform,box-shadow] duration-150 ease-out focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-primary sm:min-h-[76px] sm:gap-4 sm:px-5 sm:py-4",
                      // Hover only applies to answers that can still be chosen.
                      "enabled:cursor-pointer enabled:hover:border-primary enabled:hover:font-semibold enabled:hover:shadow-md",
                      choiceState === "default" &&
                        !beingRead &&
                        !previewing &&
                        "border-border bg-white text-ink shadow-2xs enabled:hover:bg-cream",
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
                    disabled={turnLocked}
                    key={choice.id}
                    onClick={() => void submitAnswer(choice.value)}
                    style={{ transitionProperty: "transform, box-shadow" }}
                    type="button"
                  >
                    <span
                      className={cn(
                        "flex min-h-8 min-w-8 shrink-0 items-center justify-center rounded-xl text-base leading-snug font-extrabold sm:min-h-11 sm:min-w-11 sm:text-lg",
                        choiceState === "checking"
                          ? "bg-amber-500 text-amber-950 shadow-2xs"
                          : choiceState === "correct"
                            ? "bg-emerald-600 text-white shadow-2xs"
                            : choiceState === "wrong"
                              ? "bg-rose-600 text-white shadow-2xs"
                              : beingRead
                                ? "bg-primary text-white shadow-2xs"
                                : "bg-purple text-purple-ink group-enabled:group-hover:bg-primary group-enabled:group-hover:text-white",
                      )}
                    >
                      {choice.id}
                    </span>
                    <span
                      className={cn(
                        "viread-learning-content min-w-0 wrap-anywhere flex-1 text-start text-[1.0625rem] leading-snug font-bold sm:text-[1.1875rem]",
                        choiceState === "correct"
                          ? "text-emerald-950"
                          : choiceState === "wrong"
                            ? "text-rose-950"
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
                <ReadingWaitStatus
                  label={t("pageViewer.answerChecking")}
                  testId="comprehension-answer-evaluating-progress"
                />
              </div>
            ) : null}

            {!turnLocked ? (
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
                    (voicePhase === "reading" && !interruptedClip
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
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-full px-2 text-sm font-bold text-primary-hover focus-within:outline-2 focus-within:outline-primary">
                <input
                  type="checkbox"
                  checked={autoNext}
                  className="size-5 shrink-0 accent-primary"
                  onChange={(event) => changePace(event.currentTarget.checked)}
                />
                {t("comprehension.autoNext")}
              </label>
              <Button
                type="button"
                variant={result ? "primary" : "outline"}
                size="compact"
                fullWidth={false}
                className="min-h-11 max-w-full rounded-full px-4 text-sm leading-snug"
                disabled={!result && turnLocked}
                onClick={
                  result
                    ? continueAfterFeedback
                    : () => void skipQuestions("current")
                }
              >
                {result
                  ? questionPosition !== undefined &&
                    questionTotal !== undefined &&
                    questionPosition < questionTotal
                    ? t("comprehension.nextQuestion")
                    : t("comprehension.finish")
                  : t("comprehension.skipQuestion")}
                <SkipForward
                  aria-hidden="true"
                  className="viread-rtl-flip size-4"
                />
              </Button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
              <ReadingVoiceSettings
                childId={child.id}
                disabled={turnLocked || voicePhase === "listening"}
                fallbackNotice={speechPlayer.fallbackNotice}
                isPreviewing={speechPlayer.isPlaying && !speechPlayer.isPaused}
                onOpen={() => {
                  if (activeClipRef.current) stopAllVoice("suspend");
                }}
                onPreview={(sample) => {
                  if (isAway()) return;
                  stopAllVoice("keepReplay");
                  return speechPlayer.play(sample, {
                    coaching: true,
                    cacheScope: "COACHING",
                    isPrivateBook: false,
                    bypassSessionLock: true,
                    utteranceKind: "voice_preview",
                  });
                }}
                onStopPreview={() => stopAllVoice("keepReplay")}
                triggerClassName="min-h-11 w-auto max-w-full flex-row gap-1.5 rounded-full border border-border bg-white px-3 py-0 text-xs font-bold text-ink shadow-2xs hover:border-primary/40 hover:bg-sky/45 sm:px-3.5 sm:text-sm"
                triggerFullWidth={false}
                triggerIconClassName="size-4 shrink-0 lg:size-4"
              />
              <Button
                type="button"
                variant="secondary"
                fullWidth={false}
                size="touch"
                className="max-w-full rounded-full text-label leading-snug"
                disabled={turnLocked}
                onClick={() => void skipQuestions("remaining")}
              >
                {t("comprehension.skipToReport")}
              </Button>
              {skipFailed && (
                <StatusMessage tone="error">
                  {tCommon("states.error")}
                </StatusMessage>
              )}
              <div className="basis-full">
                <VoiceEngineBadge compact />
              </div>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
