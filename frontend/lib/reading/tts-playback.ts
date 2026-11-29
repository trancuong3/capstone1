import {
  createSpeechService,
  type PhonicsStepTiming,
  type SpeechService,
  type SynthesizedPhonicsSpeech,
} from "@/lib/api/speech-service";
import {
  createVoiceStudioService,
  type TimedSpeech,
  type VoiceStudioService,
  type WordTiming,
} from "@/lib/api/voice-studio-service";
import { withRequestDeadline } from "@/lib/api/request-deadline";
import { installAndroidAudioUnlock } from "@/lib/reading/android-audio-unlock";
import type {
  PhonicsLessonStep,
  SupportedPhonicsLessonPlan,
} from "@/lib/reading/phonics-lesson";
import {
  getActiveSessionVoiceLock,
  getVoicePolicyPreferences,
  GOOGLE_TTS_MODEL_VERSION,
  inferRegionFromVoiceId,
  recordSessionUtteranceVoice,
  resolveGlobalVoiceTarget,
  type VoiceProviderKind,
  type VoiceRegion,
} from "@/lib/reading/session-voice-lock";
import { prepareWordSampleAudio } from "@/lib/reading/short-word-audio";
import { clampSpeed } from "@/lib/reading/speech-preferences";
import {
  getSynthesizedAudioMeta,
  setSynthesizedAudioMeta,
} from "@/lib/reading/synthesized-audio-meta";
import {
  hasMatchingSpeechWords,
  SHORT_TTS_MAX_CHARACTERS,
  splitSpeechText,
  TIMED_TTS_MAX_CHARACTERS,
  type SpeechChunk,
} from "@/lib/reading/tts-text";
import { normalizeVietnameseWord } from "@/lib/reading/vietnamese-text";
import {
  getFreshVoiceEngineHealth,
  isLocalTtsWorkerKnownReady,
  mapLocalVoiceToGoogleBackup,
  recordTtsEngineUsage,
} from "@/lib/reading/voice-engine-status";
import {
  resolveVoiceGender,
  type VoiceGender,
} from "@/lib/reading/voice-persona";
import {
  findActiveWordIndex,
  HIGHLIGHT_LEAD_SECONDS,
} from "@/lib/reading/word-timeline";

export type PlaybackState =
  | "idle"
  | "loading"
  | "playing"
  | "paused"
  | "completed"
  | "fallback"
  | "error";

export interface SpeechPlayOptions {
  /** Normalize & prepare crisp single-word model in the locked voice. */
  wordSample?: boolean;
  /** Spoken coaching / guidance utterance in the locked voice. */
  coaching?: boolean;
  /** Speak mid-sentence `...` as ", chỗ trống, " ONLY for Quiz fill-in-the-blank hints. */
  redactQuizBlanks?: boolean;
  /** Relative speed for this utterance only (< 1 = slower, clearer help). */
  speedScale?: number;
  /** Utterance category for session voice-consistency auditing. */
  utteranceKind?: string;
  onPlay?: (duration: number) => void;
  onTimeUpdate?: (currentTime: number, duration: number) => void;
  onWordChange?: (index: number) => void;
  onEnded?: () => void;
}

export interface WordTimedPlayOptions {
  /** Verified page text, preserving its punctuation and paragraphs. */
  text?: string;
  /** Structured prosody text preserving `\n` across titles, poetry lines, dialogues, and paragraphs. */
  structuredText?: string;
  /** Speak mid-sentence `...` as ", chỗ trống, " ONLY for Quiz fill-in-the-blank hints. */
  redactQuizBlanks?: boolean;
  onPlay?: () => void;
  /** -1 clears the cursor if text and OCR words cannot be safely mapped. */
  onWordChange?: (index: number) => void;
  onEnded?: () => void;
}

export interface PhonicsPlayOptions {
  speedScale?: number;
  onPlay?: (duration: number) => void;
  onStepChange?: (stepIndex: number, step: PhonicsLessonStep) => void;
  onTimeUpdate?: (currentTime: number, duration: number) => void;
  onEnded?: () => void;
}

export interface SpeechPrefetchOptions {
  readonly coaching?: boolean;
  readonly wordSample?: boolean;
  readonly redactQuizBlanks?: boolean;
  readonly speedScale?: number;
  readonly signal?: AbortSignal;
}

export interface PhonicsPrefetchOptions {
  readonly speedScale?: number;
  readonly signal?: AbortSignal;
}

export interface TimedPrefetchOptions {
  readonly redactQuizBlanks?: boolean;
  readonly signal?: AbortSignal;
}

export interface PhonicsStepLike {
  readonly id: string;
  readonly spokenText: string;
  readonly pauseAfterMs?: number;
}

interface ResolvedOperationVoice {
  readonly sessionId: string | null;
  readonly provider: VoiceProviderKind;
  readonly requestedVoiceId: string | null;
  readonly cacheVoiceId: string;
  readonly region: VoiceRegion;
  readonly modelVersion: string;
  readonly speed: number;
}

interface Operation {
  readonly controller: AbortController;
  voice: ResolvedOperationVoice;
  paused: boolean;
  started: boolean;
  resumeWait?: () => void;
}

interface ActiveMedia {
  pause(): void;
  resume(): Promise<void>;
}

const NATURAL_TIMED_SENTENCE_MAX_WORDS = 28;

// Cross-screen prefetch caches (populated only by explicit `prefetch*` calls so
// `ReadingPreparationScreen` -> `ReadingScreen` or `DifficultWordsScreen` -> panel
// transitions hit prefetched audio in < 10ms even after intermediate unmount).
const sharedPrefetchShortCache = new Map<
  string,
  { readonly audio: Blob; readonly usedFallbackVoice: boolean }
>();
const sharedPrefetchTimedCache = new Map<string, TimedSpeech>();
const sharedPrefetchPhonicsCache = new Map<string, SynthesizedPhonicsSpeech>();

let activeForegroundSyntheses = 0;
let activeSpeculativePrefetches = 0;
const speculativeSlotWaiters = new Set<() => void>();

function notifySpeculativeWaiters(): void {
  if (
    activeForegroundSyntheses === 0 &&
    activeSpeculativePrefetches === 0 &&
    speculativeSlotWaiters.size > 0
  ) {
    const nextWake = speculativeSlotWaiters.values().next().value;
    if (nextWake) {
      speculativeSlotWaiters.delete(nextWake);
      nextWake();
    }
  }
}

function beginForegroundSynthesis(): () => void {
  activeForegroundSyntheses += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeForegroundSyntheses = Math.max(0, activeForegroundSyntheses - 1);
    notifySpeculativeWaiters();
  };
}

async function withForegroundSynthesisPriority<T>(
  work: () => Promise<T>,
): Promise<T> {
  const release = beginForegroundSynthesis();
  try {
    return await work();
  } finally {
    release();
  }
}

function runSerializedSpeculativePrefetch<T>(
  signal: AbortSignal | undefined,
  work: () => Promise<T | null>,
): Promise<T | null> {
  if (signal?.aborted) return Promise.resolve(null);
  // Fast synchronous path when idle so inFlight*Prefetch is populated on the exact same tick!
  if (activeForegroundSyntheses === 0 && activeSpeculativePrefetches === 0) {
    activeSpeculativePrefetches += 1;
    return work().finally(() => {
      activeSpeculativePrefetches = Math.max(
        0,
        activeSpeculativePrefetches - 1,
      );
      notifySpeculativeWaiters();
    });
  }

  return (async () => {
    while (activeForegroundSyntheses > 0 || activeSpeculativePrefetches > 0) {
      if (signal?.aborted) return null;
      await new Promise<void>((resolve) => {
        const done = () => {
          signal?.removeEventListener("abort", done);
          speculativeSlotWaiters.delete(done);
          resolve();
        };
        speculativeSlotWaiters.add(done);
        signal?.addEventListener("abort", done, { once: true });
      });
    }
    if (signal?.aborted) return null;
    activeSpeculativePrefetches += 1;
    try {
      return await work();
    } finally {
      activeSpeculativePrefetches = Math.max(
        0,
        activeSpeculativePrefetches - 1,
      );
      notifySpeculativeWaiters();
    }
  })();
}

export function resetTtsPlaybackCachesForTests(): void {
  sharedPrefetchShortCache.clear();
  sharedPrefetchTimedCache.clear();
  sharedPrefetchPhonicsCache.clear();
  activeForegroundSyntheses = 0;
  activeSpeculativePrefetches = 0;
  speculativeSlotWaiters.clear();
}

function setBoundedMapEntry<V>(
  map: Map<string, V>,
  key: string,
  value: V,
  maxEntries: number,
): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function isIsolatedPlaywrightProbe(): boolean {
  if (typeof window === "undefined") return false;
  return (
    typeof (window as unknown as { __ttsProbe?: unknown }).__ttsProbe !==
    "undefined"
  );
}

function stopped(): Error {
  return new DOMException("Audio playback was stopped.", "AbortError");
}

function unavailable(): Error {
  return new Error(
    "Giọng đọc trên máy hiện chưa sẵn sàng. Ba mẹ và bé có thể xem chữ trên màn hình và bấm Thử lại nhé.",
  );
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

const LOCKED_VOICE_UNAVAILABLE_NOTICE =
  "Giọng đọc đã khóa đang tạm bận. ViRead giữ nguyên hướng dẫn bằng chữ để không tự đổi giọng khác — bé bấm Thử lại nhé.";
const SERVER_FALLBACK_VOICE_NOTICE =
  "Giọng đã chọn hiện chưa khả dụng, hệ thống đang đọc bằng giọng dự phòng.";
const BROWSER_FALLBACK_VOICE_NOTICE =
  "Giọng đọc trên máy chưa bật — ViRead đang dùng giọng Online của trình duyệt.";

function canUseGoogleTtsFallback(): boolean {
  const policy = getVoicePolicyPreferences();
  return (
    policy.providerMode === "local_with_google_fallback" &&
    policy.allowGoogleTtsFallback
  );
}

// Unicode-aware boundaries so Vietnamese diacritic endings ("nữ", "mỹ", "sơn", "hùng") match accurately.
// Note: Windows OneCore "Microsoft An - Vietnamese" is a female voice, while "NamMinh" is male.
const MALE_BROWSER_VOICE_RE =
  /(?:^|[^\p{L}\p{N}])(nam|minh|son|sơn|hung|hùng|tuan|tuấn|male|namminh)(?=$|[^\p{L}\p{N}])/iu;
const FEMALE_BROWSER_VOICE_RE =
  /(?:^|[^\p{L}\p{N}])(hoai|hoài|my|mỹ|hoaimy|linh|lan|mai|nu|nữ|female|chi|microsoft\s+an)(?=$|[^\p{L}\p{N}])/iu;

function pickVietnameseBrowserVoice(
  synth: SpeechSynthesis,
  preferredGender?: VoiceGender,
): SpeechSynthesisVoice | null {
  try {
    const voices = synth.getVoices?.() ?? [];
    const viVoices = voices.filter((v) =>
      (v.lang ?? "").toLowerCase().startsWith("vi"),
    );
    if (!viVoices.length) return null;
    const scoreVoice = (voice: SpeechSynthesisVoice): number => {
      const name = voice.name ?? "";
      let score = 0;
      if (/google/i.test(name)) score += 4;
      if (/natural|neural|online/i.test(name)) score += 2;
      if (preferredGender === "male") {
        if (MALE_BROWSER_VOICE_RE.test(name)) score += 10;
        if (FEMALE_BROWSER_VOICE_RE.test(name)) score -= 6;
      } else if (preferredGender === "female") {
        if (FEMALE_BROWSER_VOICE_RE.test(name)) score += 10;
        if (MALE_BROWSER_VOICE_RE.test(name)) score -= 6;
      }
      return score;
    };
    return (
      [...viVoices].sort((a, b) => scoreVoice(b) - scoreVoice(a))[0] ??
      viVoices[0] ??
      null
    );
  } catch {
    return null;
  }
}

/**
 * Returns `true` ONLY when `window.speechSynthesis` is present AND exposes at least
 * one genuine `vi*` (`vi-VN`) voice. On English Windows/Linux with only `en-US` voices,
 * this returns `false` so English voices are NEVER spoken!
 */
export function hasVietnameseBrowserVoice(
  synth?: SpeechSynthesis | null,
): boolean {
  if (
    typeof window === "undefined" ||
    typeof SpeechSynthesisUtterance !== "function"
  ) {
    return false;
  }
  const target = synth ?? window.speechSynthesis;
  if (!target || typeof target.speak !== "function") return false;
  return pickVietnameseBrowserVoice(target) !== null;
}

/**
 * Checks whether browser speech synthesis is eligible as an emergency fallback.
 * If voices are already loaded (`voices.length > 0`) and NONE of them is Vietnamese
 * (`en-US` only), returns `false` immediately so English OS voices are strictly blocked.
 * If `voices.length === 0` (async load pending), `playBrowserSpeech` waits briefly for
 * `voiceschanged` and still blocks `speak()` unless a `vi*` voice is found.
 */
export function canUseBrowserSpeechSynthesis(): boolean {
  if (
    typeof window === "undefined" ||
    !("speechSynthesis" in window) ||
    typeof window.speechSynthesis?.speak !== "function" ||
    typeof SpeechSynthesisUtterance !== "function"
  ) {
    return false;
  }
  try {
    const voices = window.speechSynthesis.getVoices?.() ?? [];
    if (voices.length > 0) {
      return pickVietnameseBrowserVoice(window.speechSynthesis) !== null;
    }
    return true;
  } catch {
    return false;
  }
}

function shouldSkipBackendTtsForVoice(voice: ResolvedOperationVoice): boolean {
  if (
    !canUseGoogleTtsFallback() ||
    !canUseBrowserSpeechSynthesis() ||
    voice.provider !== "local"
  ) {
    return false;
  }
  const health = getFreshVoiceEngineHealth();
  if (!health) return false;
  return (
    (!health.local.available || !health.local.tts_ready) &&
    (!health.google.tts_configured || health.google.tts_cooldown)
  );
}

function shouldSkipBackendTtsForBrowserFallback(operation: Operation): boolean {
  return shouldSkipBackendTtsForVoice(operation.voice);
}

function shouldRetryBackendWithGoogleTts(operation: Operation): boolean {
  if (isIsolatedPlaywrightProbe()) return false;
  if (!canUseGoogleTtsFallback() || operation.voice.provider !== "local") {
    return false;
  }
  const health = getFreshVoiceEngineHealth();
  if (!health) return true;
  return health.google.tts_configured && !health.google.tts_cooldown;
}

async function waitForBrowserVoices(
  synth: SpeechSynthesis,
  signal: AbortSignal,
  timeoutMs = 350,
): Promise<void> {
  try {
    const existing = synth.getVoices?.() ?? [];
    if (existing.length > 0 || signal.aborted) return;
  } catch {
    return;
  }
  if (typeof synth.addEventListener !== "function") return;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      try {
        synth.removeEventListener("voiceschanged", onVoicesChanged);
      } catch {
        // Ignore cleanup errors
      }
      resolve();
    };
    const onVoicesChanged = () => {
      finish();
    };
    const timer = window.setTimeout(finish, timeoutMs);
    signal.addEventListener("abort", finish, { once: true });
    try {
      synth.addEventListener("voiceschanged", onVoicesChanged, { once: true });
    } catch {
      finish();
    }
  });
}

function computeWordCharOffsets(
  text: string,
  words: readonly string[],
): number[] {
  const offsets: number[] = [];
  let cursor = 0;
  for (const word of words) {
    const idx = text.indexOf(word, cursor);
    if (idx >= 0) {
      offsets.push(idx);
      cursor = idx + word.length;
    } else {
      offsets.push(cursor);
      cursor += word.length + 1;
    }
  }
  return offsets;
}

function findWordIndexForCharOffset(
  offsets: readonly number[],
  charIndex: number,
): number {
  let matched = 0;
  for (let i = 0; i < offsets.length; i += 1) {
    if (offsets[i] <= charIndex) {
      matched = i;
    } else {
      break;
    }
  }
  return matched;
}

function resolveOperationVoice(
  speedLimit = Infinity,
  speedScale = 1,
): ResolvedOperationVoice {
  const activeLock = getActiveSessionVoiceLock();
  const globalTarget = resolveGlobalVoiceTarget();

  const baseSpeed = activeLock ? activeLock.speed : globalTarget.speed;
  const limited = Math.min(baseSpeed, speedLimit);
  const scaled = speedScale === 1 ? limited : limited * speedScale;
  const effectiveSpeed = clampSpeed(scaled);

  if (activeLock) {
    return {
      sessionId: activeLock.sessionId,
      provider: activeLock.provider,
      requestedVoiceId: activeLock.voiceId,
      cacheVoiceId: activeLock.voiceId,
      region: activeLock.region,
      modelVersion: activeLock.modelVersion,
      speed: effectiveSpeed,
    };
  }

  return {
    sessionId: null,
    provider: globalTarget.provider,
    requestedVoiceId: globalTarget.voiceId,
    cacheVoiceId: globalTarget.voiceId,
    region: globalTarget.region,
    modelVersion: globalTarget.modelVersion,
    speed: effectiveSpeed,
  };
}

function findActivePhonicsStepIndex(
  timings: readonly PhonicsStepTiming[],
  currentTime: number,
): number {
  for (let i = timings.length - 1; i >= 0; i -= 1) {
    if (currentTime + 0.02 >= timings[i].start) {
      return i;
    }
  }
  return timings.length > 0 ? 0 : -1;
}

function splitTimedPageChunks(text: string): SpeechChunk[] {
  const hasSentencePunct = /[.!?…]/u.test(text);
  if (!hasSentencePunct || isIsolatedPlaywrightProbe()) {
    return splitSpeechText(text);
  }
  const hasNaturalBoundaries = /[.!?…]["”’')\]]*\s+\S|\n+\s*\S/u.test(text);
  if (!hasNaturalBoundaries) {
    return splitSpeechText(text);
  }
  const tokens = [...text.matchAll(/\S+\s*/gu)];
  if (tokens.length <= NATURAL_TIMED_SENTENCE_MAX_WORDS) {
    return splitSpeechText(text);
  }

  const chunks: SpeechChunk[] = [];
  let first = 0;
  while (first < tokens.length) {
    const start = first === 0 ? 0 : tokens[first].index!;
    let next = first;
    let boundaryEnd = -1;
    let clauseEnd = -1;
    while (
      next < tokens.length &&
      next - first < NATURAL_TIMED_SENTENCE_MAX_WORDS
    ) {
      const tokenText = tokens[next][0];
      const end = tokens[next].index! + tokenText.length;
      if (end - start > TIMED_TTS_MAX_CHARACTERS) break;
      if (
        /[.!?…]["”’')\]]*\s*$/u.test(tokenText) ||
        /\n/u.test(tokenText)
      ) {
        boundaryEnd = next + 1;
      } else if (/[,;:]["”’')\]]*\s*$/u.test(tokenText)) {
        clauseEnd = next + 1;
      }
      next += 1;
    }
    if (next === first) {
      next = first + 1;
    } else if (next < tokens.length) {
      if (boundaryEnd > first) {
        next = boundaryEnd;
      } else if (clauseEnd > first) {
        next = clauseEnd;
      }
    }
    const end = next < tokens.length ? tokens[next].index! : text.length;
    chunks.push({
      text: text.slice(start, end),
      words: tokens
        .slice(first, next)
        .map((token) => token[0].trim().normalize("NFC")),
      wordOffset: first,
    });
    first = next;
  }
  return chunks;
}

function encodeFloat32PcmToWavBlob(
  samples: Float32Array,
  sampleRate: number,
): Blob {
  const pcmBytes = samples.length * 2;
  const wav = new DataView(new ArrayBuffer(44 + pcmBytes));
  wav.setUint32(0, 0x52494646); // RIFF
  wav.setUint32(4, 36 + pcmBytes, true);
  wav.setUint32(8, 0x57415645); // WAVE
  wav.setUint32(12, 0x666d7420); // fmt
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true); // PCM
  wav.setUint16(22, 1, true); // mono
  wav.setUint32(24, sampleRate, true);
  wav.setUint32(28, sampleRate * 2, true);
  wav.setUint16(32, 2, true);
  wav.setUint16(34, 16, true);
  wav.setUint32(36, 0x64617461); // data
  wav.setUint32(40, pcmBytes, true);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    wav.setInt16(
      44 + i * 2,
      clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767),
      true,
    );
  }
  return new Blob([wav.buffer], { type: "audio/wav" });
}

/**
 * Owns one synthesis operation, ordered chunk queue and media clock.
 * Strictly enforces "Một buổi, một giọng" (never switches to English OS voice
 * or static third-party speaker recordings).
 */
export class TtsPlayback {
  private state: PlaybackState = "idle";
  private fallbackNotice: string | null = null;
  private readonly listeners = new Set<() => void>();

  getState = (): PlaybackState => this.state;
  getFallbackNotice = (): string | null => this.fallbackNotice;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private setFallbackNotice = (notice: string | null): void => {
    if (notice === this.fallbackNotice) return;
    this.fallbackNotice = notice;
    this.listeners.forEach((listener) => listener());
  };

  private onState = (state: PlaybackState): void => {
    if (state === this.state) return;
    this.state = state;
    this.listeners.forEach((listener) => listener());
  };

  private current: Operation | null = null;
  private media: ActiveMedia | null = null;
  private frame: number | null = null;
  private readonly cache = new Map<string, TimedSpeech>();
  private cacheBytes = 0;
  private readonly shortCache = new Map<
    string,
    { readonly audio: Blob; readonly usedFallbackVoice: boolean }
  >();
  private readonly inFlightShortPrefetch = new Map<
    string,
    Promise<{
      readonly audio: Blob;
      readonly usedFallbackVoice: boolean;
    } | null>
  >();
  private readonly inFlightTimedPrefetch = new Map<
    string,
    Promise<TimedSpeech | null>
  >();
  private readonly inFlightPhonicsPrefetch = new Map<
    string,
    Promise<SynthesizedPhonicsSpeech | null>
  >();
  private shortCacheBytes = 0;
  private readonly phonicsCache = new Map<string, SynthesizedPhonicsSpeech>();
  private phonicsCacheBytes = 0;
  private timedCooldownUntil = 0;
  private detachBackgroundListeners: (() => void) | null = null;

  constructor(
    private readonly speech: SpeechService,
    private readonly studio: VoiceStudioService,
  ) {
    installAndroidAudioUnlock();
    this.attachBackgroundCleanupListeners();
  }

  private attachBackgroundCleanupListeners(): void {
    if (typeof document === "undefined" || this.detachBackgroundListeners) {
      return;
    }
    const onVisibility = () => {
      if (document.hidden) {
        this.stop();
      }
    };
    const onAndroidBackground = () => {
      this.stop();
    };
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("viread:android-background", onAndroidBackground);
    if (typeof window !== "undefined") {
      window.addEventListener("viread:android-background", onAndroidBackground);
    }
    this.detachBackgroundListeners = () => {
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener(
        "viread:android-background",
        onAndroidBackground,
      );
      if (typeof window !== "undefined") {
        window.removeEventListener(
          "viread:android-background",
          onAndroidBackground,
        );
      }
    };
  }

  handlePreferencesChange = (): void => {
    this.timedCooldownUntil = 0;
    this.setFallbackNotice(null);
    this.stop();
  };

  stop = (): void => {
    const operation = this.current;
    this.current = null;
    operation?.controller.abort(stopped());
    this.cancelFrame();
    this.onState("idle");
  };

  dispose = (): void => {
    this.stop();
    this.detachBackgroundListeners?.();
    this.detachBackgroundListeners = null;
    this.cache.clear();
    this.cacheBytes = 0;
    this.shortCache.clear();
    this.inFlightShortPrefetch.clear();
    this.inFlightTimedPrefetch.clear();
    this.inFlightPhonicsPrefetch.clear();
    this.shortCacheBytes = 0;
    this.phonicsCache.clear();
    this.phonicsCacheBytes = 0;
  };

  pause = (): void => {
    if (!this.current || this.current.paused) return;
    this.current.paused = true;
    this.cancelFrame();
    try {
      this.media?.pause();
      this.onState("paused");
    } catch {
      this.stop();
    }
  };

  resume = async (): Promise<void> => {
    const operation = this.current;
    if (!operation?.paused) return;
    operation.paused = false;
    operation.resumeWait?.();
    operation.resumeWait = undefined;
    if (this.media) await this.media.resume();
    if (this.current === operation)
      this.onState(this.media ? "playing" : "loading");
  };

  private cancelFrame(): void {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
  }

  private ensure(operation: Operation): void {
    operation.controller.signal.throwIfAborted();
    if (this.current !== operation) throw stopped();
  }

  private async waitIfPaused(operation: Operation): Promise<void> {
    this.ensure(operation);
    if (!operation.paused) return;
    await this.wait(
      operation,
      new Promise<void>((resolve) => {
        operation.resumeWait = resolve;
      }),
    );
    this.ensure(operation);
  }

  private wait<T>(operation: Operation, promise: Promise<T>): Promise<T> {
    return withRequestDeadline(
      () => promise,
      operation.controller.signal,
      600_000,
    );
  }

  private async run(
    action: (operation: Operation) => Promise<void>,
    speedLimit = Infinity,
    speedScale = 1,
  ): Promise<void> {
    this.stop();
    const operation: Operation = {
      controller: new AbortController(),
      voice: resolveOperationVoice(speedLimit, speedScale),
      paused: false,
      started: false,
    };
    this.current = operation;
    this.onState("loading");
    try {
      await action(operation);
      if (this.current === operation) this.onState("completed");
    } catch (error) {
      if (this.current === operation)
        this.onState(isAbort(error) ? "idle" : "error");
      throw error;
    } finally {
      if (this.current === operation) this.current = null;
    }
  }

  private started(operation: Operation, callback: () => void): void {
    this.ensure(operation);
    if (operation.started) return;
    operation.started = true;
    callback();
  }

  private promoteOperationToGoogleVoice(
    operation: Operation,
    googleVoiceId: string,
  ): void {
    const googleRegion = inferRegionFromVoiceId(
      googleVoiceId,
      operation.voice.region,
    );
    operation.voice = {
      ...operation.voice,
      provider: "google",
      requestedVoiceId: googleVoiceId,
      cacheVoiceId: googleVoiceId,
      region: googleRegion,
      modelVersion: GOOGLE_TTS_MODEL_VERSION,
    };
    recordTtsEngineUsage({
      provider: "google",
      fallbackUsed: true,
      fallbackReason: "LOCAL_TTS_UNAVAILABLE",
      voiceId: googleVoiceId,
      voiceGender: resolveVoiceGender(googleVoiceId),
    });
  }

  private async playBrowserSpeech(
    operation: Operation,
    text: string,
    options: {
      readonly words?: readonly string[];
      readonly onStart?: (duration: number) => void;
      readonly onWord?: (index: number) => void;
      readonly onTime?: (time: number, duration: number) => void;
    } = {},
  ): Promise<number> {
    this.ensure(operation);
    if (!canUseBrowserSpeechSynthesis()) {
      this.setFallbackNotice(LOCKED_VOICE_UNAVAILABLE_NOTICE);
      throw unavailable();
    }
    await this.waitIfPaused(operation);
    this.ensure(operation);

    const synth = window.speechSynthesis;
    const preferredGender = resolveVoiceGender(
      operation.voice.requestedVoiceId,
    );

    // Chromium/Android WebView often return [] from getVoices() on the first call
    // before `voiceschanged` fires. Wait briefly when empty (0ms when already loaded).
    await waitForBrowserVoices(synth, operation.controller.signal);
    this.ensure(operation);

    // CRITICAL: NEVER call `window.speechSynthesis.speak()` unless a real `vi*` voice exists!
    const viVoice = pickVietnameseBrowserVoice(synth, preferredGender);
    if (!viVoice) {
      this.setFallbackNotice(LOCKED_VOICE_UNAVAILABLE_NOTICE);
      throw unavailable();
    }

    recordTtsEngineUsage({
      provider: "browser",
      fallbackUsed: true,
      fallbackReason: "LOCAL_TTS_UNAVAILABLE",
      voiceId: operation.voice.requestedVoiceId,
      voiceGender: preferredGender,
    });
    this.setFallbackNotice(BROWSER_FALLBACK_VOICE_NOTICE);

    const wordList =
      options.words && options.words.length > 0
        ? options.words
        : text.trim().split(/\s+/).filter(Boolean);
    const charOffsets = options.words
      ? computeWordCharOffsets(text, options.words)
      : [];
    const msPerWord = Math.max(
      140,
      Math.round(340 / Math.max(0.5, operation.voice.speed)),
    );
    const estimatedDuration = Math.max(
      0.4,
      (wordList.length * msPerWord) / 1000,
    );
    const maxWatchdogMs = Math.max(
      8_000,
      Math.round(estimatedDuration * 1000 * 2.5) + 4_000,
    );

    return new Promise<number>((resolve, reject) => {
      let settled = false;
      let startedEmitted = false;
      let speakDispatched = false;
      let sawBoundary = false;
      let lastWordIdx = -1;
      let approxTimer: number | null = null;
      let speakDelayTimer: number | null = null;
      let watchdogTimer: number | null = null;
      let activeElapsedMs = 0;
      let lastWatchdogTickAt = Date.now();
      const startedAt = Date.now();
      const signal = operation.controller.signal;

      const clearTimers = () => {
        if (approxTimer !== null) {
          window.clearInterval(approxTimer);
          approxTimer = null;
        }
        if (speakDelayTimer !== null) {
          window.clearTimeout(speakDelayTimer);
          speakDelayTimer = null;
        }
        if (watchdogTimer !== null) {
          window.clearInterval(watchdogTimer);
          watchdogTimer = null;
        }
      };

      const active = () =>
        !settled && this.current === operation && !signal.aborted;

      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimers();
        signal.removeEventListener("abort", onAbort);
        if (this.media === media) this.media = null;
        utterance.onstart = null;
        utterance.onend = null;
        utterance.onerror = null;
        utterance.onboundary = null;
        if (error) {
          reject(error);
        } else {
          const elapsedSec = Math.max(
            0.1,
            (Date.now() - startedAt) / 1000 || estimatedDuration,
          );
          resolve(elapsedSec);
        }
      };

      const emitWord = (idx: number) => {
        if (!active() || !options.onWord || !options.words?.length) return;
        const clamped = Math.max(0, Math.min(options.words.length - 1, idx));
        if (clamped !== lastWordIdx) {
          lastWordIdx = clamped;
          options.onWord(clamped);
        }
      };

      const ensureStarted = () => {
        if (startedEmitted || !active()) return;
        startedEmitted = true;
        this.onState("playing");
        options.onStart?.(estimatedDuration);
        if (options.words?.length && options.onWord) {
          emitWord(0);
          let approxIdx = 0;
          approxTimer = window.setInterval(() => {
            if (!active() || operation.paused || sawBoundary) return;
            approxIdx += 1;
            if (approxIdx < options.words!.length) {
              emitWord(approxIdx);
              const elapsedSec = (Date.now() - startedAt) / 1000;
              options.onTime?.(
                Math.min(estimatedDuration, elapsedSec),
                estimatedDuration,
              );
            } else {
              if (approxTimer !== null) {
                window.clearInterval(approxTimer);
                approxTimer = null;
              }
            }
          }, msPerWord);
        }
      };

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = "vi-VN";
      utterance.rate = operation.voice.speed;
      utterance.voice = viVoice;

      const media: ActiveMedia = {
        pause: () => {
          try {
            synth.pause?.();
          } catch {
            // Ignore browser pause error
          }
        },
        resume: async () => {
          lastWatchdogTickAt = Date.now();
          try {
            synth.resume?.();
          } catch {
            // Ignore browser resume error
          }
        },
      };
      this.media = media;

      const onAbort = () => {
        try {
          synth.cancel?.();
        } catch {
          // Ignore cancel error
        }
        finish(stopped());
      };
      signal.addEventListener("abort", onAbort, { once: true });

      utterance.onstart = () => {
        ensureStarted();
      };
      utterance.onboundary = (event) => {
        if (!active()) return;
        ensureStarted();
        if (options.words?.length && typeof event.charIndex === "number") {
          sawBoundary = true;
          if (approxTimer !== null) {
            window.clearInterval(approxTimer);
            approxTimer = null;
          }
          emitWord(findWordIndexForCharOffset(charOffsets, event.charIndex));
        }
      };
      utterance.onend = () => {
        if (!active()) return;
        ensureStarted();
        finish();
      };
      utterance.onerror = (event) => {
        if (!active()) return;
        const errName = (event as { error?: string } | undefined)?.error ?? "";
        if (
          signal.aborted ||
          errName === "canceled" ||
          errName === "interrupted"
        ) {
          finish(stopped());
        } else {
          finish(unavailable());
        }
      };

      const dispatchSpeak = () => {
        if (!active()) return;
        speakDispatched = true;
        lastWatchdogTickAt = Date.now();
        try {
          synth.speak(utterance);
          if (operation.paused) {
            synth.pause?.();
          }
        } catch {
          finish(unavailable());
          return;
        }
        watchdogTimer = window.setInterval(() => {
          if (!active()) {
            clearTimers();
            return;
          }
          const now = Date.now();
          const delta = Math.max(0, now - lastWatchdogTickAt);
          lastWatchdogTickAt = now;
          if (operation.paused) return;
          activeElapsedMs += delta;

          const synthStillBusy = Boolean(synth.speaking || synth.pending);
          if (activeElapsedMs >= maxWatchdogMs) {
            try {
              synth.cancel?.();
            } catch {
              // Ignore cancel error
            }
            ensureStarted();
            finish();
            return;
          }
          if (
            startedEmitted &&
            !synthStillBusy &&
            activeElapsedMs >=
              Math.max(2_000, Math.round(estimatedDuration * 1000) + 1_200)
          ) {
            finish();
            return;
          }
          if (
            !startedEmitted &&
            speakDispatched &&
            !synthStillBusy &&
            activeElapsedMs >= 3_500
          ) {
            ensureStarted();
            finish();
          }
        }, 250);
      };

      try {
        if (synth.speaking || synth.pending) {
          synth.cancel?.();
          speakDelayTimer = window.setTimeout(() => {
            speakDelayTimer = null;
            dispatchSpeak();
          }, 40);
        } else {
          dispatchSpeak();
        }
      } catch {
        finish(unavailable());
      }
    });
  }

  private async tryPlayColdMissPcmStream(
    operation: Operation,
    chunkText: string,
    shortKey: string,
    redactQuizBlanks: boolean,
    onStart: (duration: number) => void,
    onTime?: (time: number, duration: number) => void,
    onAudited?: () => void,
  ): Promise<number | null> {
    if (
      isIsolatedPlaywrightProbe() ||
      !isLocalTtsWorkerKnownReady() ||
      operation.voice.provider !== "local" ||
      !operation.voice.cacheVoiceId.startsWith("local_") ||
      typeof this.speech.synthesizePcmStream !== "function" ||
      typeof window === "undefined"
    ) {
      return null;
    }
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (typeof AudioCtx !== "function") return null;

    const wordCount = chunkText.trim().split(/\s+/u).filter(Boolean).length;
    if (wordCount < 3) return null;

    const releaseFg = beginForegroundSynthesis();
    let fgReleased = false;
    const finishFg = () => {
      if (fgReleased) return;
      fgReleased = true;
      releaseFg();
    };

    let pcmRes: Awaited<ReturnType<NonNullable<SpeechService["synthesizePcmStream"]>>>;
    try {
      pcmRes = await this.speech.synthesizePcmStream(chunkText, {
        voiceId: operation.voice.requestedVoiceId ?? undefined,
        speed: operation.voice.speed,
        redactQuizBlanks,
        signal: operation.controller.signal,
      });
      this.ensure(operation);
    } catch (err) {
      finishFg();
      throw err;
    }
    if (!pcmRes) {
      finishFg();
      return null;
    }

    const sampleRate = pcmRes.sampleRate;
    const reader = pcmRes.stream.getReader();
    const ctx = new AudioCtx({ sampleRate });
    if (ctx.state === "suspended") {
      await ctx.resume().catch(() => undefined);
    }

    const capturedParts: Float32Array[] = [];
    let totalSamples = 0;
    let scheduledEndTime = ctx.currentTime + 0.02;
    let firstPlaybackStartTime = 0;
    let firstStarted = false;
    const activeSources = new Set<AudioBufferSourceNode>();
    let carryBytes = new Uint8Array(0);
    let pendingSamples = new Float32Array(0);
    const minFirstChunkSamples = Math.max(1024, Math.round(sampleRate * 0.04));

    const media: ActiveMedia = {
      pause: () => {
        void ctx.suspend().catch(() => undefined);
      },
      resume: async () => {
        await ctx.resume().catch(() => undefined);
      },
    };
    this.media = media;

    const scheduleSamples = (samples: Float32Array) => {
      if (!samples.length) return;
      capturedParts.push(samples);
      totalSamples += samples.length;
      const audioBuf = ctx.createBuffer(1, samples.length, sampleRate);
      audioBuf.getChannelData(0).set(samples);
      const src = ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(ctx.destination);
      const startAt = Math.max(ctx.currentTime + 0.008, scheduledEndTime);
      scheduledEndTime = startAt + samples.length / sampleRate;
      activeSources.add(src);
      src.onended = () => {
        activeSources.delete(src);
      };
      src.start(startAt);
      if (!firstStarted) {
        firstStarted = true;
        firstPlaybackStartTime = startAt;
        onAudited?.();
        this.setFallbackNotice(
          pcmRes.usedFallbackVoice ? SERVER_FALLBACK_VOICE_NOTICE : null,
        );
        if (operation.paused) {
          void ctx.suspend().catch(() => undefined);
        } else {
          this.onState("playing");
        }
        onStart(Math.max(0.5, totalSamples / sampleRate));
      }
    };

    const signal = operation.controller.signal;
    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
      for (const src of activeSources) {
        try {
          src.stop();
        } catch {
          // Ignore
        }
      }
      activeSources.clear();
      void ctx.close().catch(() => undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      while (true) {
        const { done, value } = await reader.read();
        this.ensure(operation);
        if (done) break;
        if (!value?.byteLength) continue;

        const combined = new Uint8Array(carryBytes.byteLength + value.byteLength);
        combined.set(carryBytes, 0);
        combined.set(value, carryBytes.byteLength);
        const alignedByteLen = combined.byteLength - (combined.byteLength % 4);
        carryBytes =
          alignedByteLen < combined.byteLength
            ? combined.slice(alignedByteLen)
            : new Uint8Array(0);
        if (alignedByteLen <= 0) continue;

        const frameCount = alignedByteLen / 4;
        const view = new DataView(
          combined.buffer,
          combined.byteOffset,
          alignedByteLen,
        );
        const floats = new Float32Array(frameCount);
        for (let i = 0; i < frameCount; i += 1) {
          floats[i] = view.getFloat32(i * 4, true);
        }

        if (!firstStarted) {
          const merged = new Float32Array(pendingSamples.length + floats.length);
          merged.set(pendingSamples, 0);
          merged.set(floats, pendingSamples.length);
          if (merged.length >= minFirstChunkSamples) {
            pendingSamples = new Float32Array(0);
            scheduleSamples(merged);
          } else {
            pendingSamples = merged;
          }
        } else {
          scheduleSamples(floats);
        }
      }

      if (pendingSamples.length > 0) {
        scheduleSamples(pendingSamples);
        pendingSamples = new Float32Array(0);
      }
      // Worker stream finished -> release foreground synthesis gate while local WebAudio finishes playing
      finishFg();

      if (totalSamples === 0) {
        return null;
      }

      const totalDuration = totalSamples / sampleRate;
      // Wait until the last scheduled buffer finishes playing
      while (activeSources.size > 0 || ctx.currentTime + 0.015 < scheduledEndTime) {
        this.ensure(operation);
        await this.waitIfPaused(operation);
        onTime?.(
          Math.min(
            totalDuration,
            Math.max(0, ctx.currentTime - firstPlaybackStartTime),
          ),
          totalDuration,
        );
        await new Promise((resolve) => window.setTimeout(resolve, 30));
      }

      // Cache full synthesized WAV so replays are 0ms
      const fullPcm = new Float32Array(totalSamples);
      let off = 0;
      for (const part of capturedParts) {
        fullPcm.set(part, off);
        off += part.length;
      }
      const wavBlob = encodeFloat32PcmToWavBlob(fullPcm, sampleRate);
      setSynthesizedAudioMeta(wavBlob, {
        resolvedVoiceId: pcmRes.resolvedVoiceId,
        usedFallbackVoice: pcmRes.usedFallbackVoice,
        provider: "local",
        region: pcmRes.region,
        modelVersion: pcmRes.modelVersion,
      });
      this.cacheShort(shortKey, {
        audio: wavBlob,
        usedFallbackVoice: pcmRes.usedFallbackVoice,
      });
      return totalDuration;
    } catch (err) {
      if (isAbort(err) || signal.aborted) throw stopped();
      if (!firstStarted) {
        return null;
      }
      throw err;
    } finally {
      finishFg();
      signal.removeEventListener("abort", onAbort);
      if (this.media === media) this.media = null;
      void ctx.close().catch(() => undefined);
    }
  }

  private auditUtterance(
    operation: Operation,
    kind: string,
    textPreview: string,
  ): void {
    recordSessionUtteranceVoice(
      {
        kind,
        provider: operation.voice.provider,
        voiceId: operation.voice.cacheVoiceId,
        region: operation.voice.region,
        modelVersion: operation.voice.modelVersion,
        speed: operation.voice.speed,
        textPreview,
      },
      operation.voice.sessionId,
    );
  }

  private splitShortChunks(
    spokenText: string,
    voice: ResolvedOperationVoice,
    wordSample: boolean,
  ) {
    const shouldSentencePipeline =
      !wordSample &&
      voice.provider === "local" &&
      spokenText.length > 90 &&
      /[.!?…]\s+\S/u.test(spokenText);
    return splitSpeechText(
      spokenText,
      shouldSentencePipeline ? 95 : SHORT_TTS_MAX_CHARACTERS,
    );
  }

  prefetch = async (
    text: string,
    options: SpeechPrefetchOptions = {},
  ): Promise<void> => {
    if (isIsolatedPlaywrightProbe()) return;
    if (typeof this.speech.synthesize !== "function") return;
    if (options.signal?.aborted) return;
    const wordSample = Boolean(options.wordSample);
    const redactQuizBlanks = Boolean(options.redactQuizBlanks);
    const spokenText = wordSample
      ? normalizeVietnameseWord(text)
      : text.normalize("NFC");
    if (!spokenText.trim()) return;
    const voice = resolveOperationVoice(Infinity, options.speedScale ?? 1);
    if (shouldSkipBackendTtsForVoice(voice)) return;
    const chunks = this.splitShortChunks(spokenText, voice, wordSample);
    for (const chunk of chunks) {
      if (options.signal?.aborted) return;
      const normalized = chunk.text.normalize("NFC");
      const key = JSON.stringify([
        voice.provider,
        voice.cacheVoiceId,
        voice.modelVersion,
        voice.speed,
        normalized,
        wordSample,
        ...(redactQuizBlanks ? ["redact"] : []),
      ]);
      if (this.shortCache.has(key) || sharedPrefetchShortCache.has(key)) {
        const shared = sharedPrefetchShortCache.get(key);
        if (shared && !this.shortCache.has(key)) {
          this.cacheShort(key, shared);
        }
        continue;
      }
      const existing = this.inFlightShortPrefetch.get(key);
      if (existing) {
        await existing;
        continue;
      }
      await runSerializedSpeculativePrefetch(options.signal, async () => {
        if (options.signal?.aborted) return null;
        if (this.shortCache.has(key) || sharedPrefetchShortCache.has(key)) {
          const shared = sharedPrefetchShortCache.get(key);
          if (shared && !this.shortCache.has(key)) {
            this.cacheShort(key, shared);
          }
          return shared ?? null;
        }
        const inFlight = this.inFlightShortPrefetch.get(key);
        if (inFlight) {
          return inFlight;
        }
        const task = (async (): Promise<{
          readonly audio: Blob;
          readonly usedFallbackVoice: boolean;
        } | null> => {
          try {
            let source = await this.speech.synthesize(normalized, {
              voiceId: voice.requestedVoiceId ?? undefined,
              speed: voice.speed,
              wordSample,
              ...(redactQuizBlanks ? { redactQuizBlanks: true } : {}),
              signal: options.signal,
            });
            if (options.signal?.aborted) return null;
            if (wordSample) {
              source = await prepareWordSampleAudio(source);
              if (options.signal?.aborted) return null;
            }
            const entry = {
              audio: source,
              usedFallbackVoice: Boolean(
                getSynthesizedAudioMeta(source)?.usedFallbackVoice,
              ),
            };
            this.cacheShort(key, entry);
            if (source.size <= 4 * 1024 * 1024) {
              setBoundedMapEntry(sharedPrefetchShortCache, key, entry, 32);
            }
            return entry;
          } catch {
            return null;
          }
        })();
        this.inFlightShortPrefetch.set(key, task);
        try {
          return await task;
        } finally {
          if (this.inFlightShortPrefetch.get(key) === task) {
            this.inFlightShortPrefetch.delete(key);
          }
        }
      });
    }
  };

  prefetchTtsText = (
    text: string,
    options: SpeechPrefetchOptions = {},
  ): void => {
    void this.prefetch(text, options);
  };

  prefetchPhonics = async (
    stepsOrLesson:
      | readonly PhonicsStepLike[]
      | SupportedPhonicsLessonPlan,
    options: PhonicsPrefetchOptions = {},
  ): Promise<void> => {
    if (isIsolatedPlaywrightProbe()) return;
    if (options.signal?.aborted) return;
    const steps = Array.isArray(stepsOrLesson)
      ? stepsOrLesson
      : (stepsOrLesson as SupportedPhonicsLessonPlan).steps;
    if (!steps?.length) return;
    const voice = resolveOperationVoice(Infinity, options.speedScale ?? 1);
    if (shouldSkipBackendTtsForVoice(voice)) return;

    if (typeof this.speech.synthesizePhonics === "function") {
      const normalizedSteps = steps.map((s) => ({
        id: s.id,
        spokenText: s.spokenText.normalize("NFC"),
        pauseAfterMs: s.pauseAfterMs ?? 420,
      }));
      const key = JSON.stringify([
        voice.provider,
        voice.cacheVoiceId,
        voice.modelVersion,
        voice.speed,
        normalizedSteps.map((s) => [s.id, s.spokenText, s.pauseAfterMs]),
      ]);
      if (this.phonicsCache.has(key) || sharedPrefetchPhonicsCache.has(key)) {
        const shared = sharedPrefetchPhonicsCache.get(key);
        if (shared && !this.phonicsCache.has(key)) {
          this.cachePhonics(key, shared);
        }
        return;
      }
      const existing = this.inFlightPhonicsPrefetch.get(key);
      if (existing) {
        await existing;
        return;
      }
      await runSerializedSpeculativePrefetch(options.signal, async () => {
        if (options.signal?.aborted) return null;
        if (this.phonicsCache.has(key) || sharedPrefetchPhonicsCache.has(key)) {
          const shared = sharedPrefetchPhonicsCache.get(key);
          if (shared && !this.phonicsCache.has(key)) {
            this.cachePhonics(key, shared);
          }
          return shared ?? null;
        }
        const inFlight = this.inFlightPhonicsPrefetch.get(key);
        if (inFlight) return inFlight;
        const task = (async (): Promise<SynthesizedPhonicsSpeech | null> => {
          try {
            const synthesized = await this.speech.synthesizePhonics!(
              normalizedSteps,
              {
                voiceId: voice.requestedVoiceId ?? undefined,
                speed: voice.speed,
                signal: options.signal,
              },
            );
            if (options.signal?.aborted) return null;
            this.cachePhonics(key, synthesized);
            if (synthesized.audio.size <= 6 * 1024 * 1024) {
              setBoundedMapEntry(
                sharedPrefetchPhonicsCache,
                key,
                synthesized,
                16,
              );
            }
            return synthesized;
          } catch {
            return null;
          }
        })();
        this.inFlightPhonicsPrefetch.set(key, task);
        try {
          return await task;
        } finally {
          if (this.inFlightPhonicsPrefetch.get(key) === task) {
            this.inFlightPhonicsPrefetch.delete(key);
          }
        }
      });
      return;
    }

    // Fallback prefetch for individual phonics step utterances
    for (const step of steps) {
      if (options.signal?.aborted) return;
      await this.prefetch(step.spokenText, {
        wordSample: true,
        speedScale: options.speedScale,
        signal: options.signal,
      });
    }
  };

  prefetchTtsPhonics = (
    stepsOrLesson:
      | readonly PhonicsStepLike[]
      | SupportedPhonicsLessonPlan,
    options: PhonicsPrefetchOptions = {},
  ): void => {
    void this.prefetchPhonics(stepsOrLesson, options);
  };

  prefetchTimedChunk = (
    words: readonly string[],
    structuredText?: string,
    options: TimedPrefetchOptions = {},
  ): void => {
    if (isIsolatedPlaywrightProbe()) return;
    if (!words.length || options.signal?.aborted) return;
    if (typeof this.studio.synthesizeTimed !== "function") return;
    const voice = resolveOperationVoice();
    if (shouldSkipBackendTtsForVoice(voice)) return;

    const effectiveText = (structuredText ?? words.join(" ")).normalize("NFC");
    const chunks = splitTimedPageChunks(effectiveText);
    const firstChunk = chunks[0];
    if (!firstChunk?.words.length) return;

    const redactQuizBlanks = Boolean(options.redactQuizBlanks);
    const key = JSON.stringify([
      voice.provider,
      voice.cacheVoiceId,
      voice.modelVersion,
      voice.speed,
      firstChunk.words,
      ...(redactQuizBlanks ? ["redact"] : []),
    ]);
    if (
      this.cache.has(key) ||
      sharedPrefetchTimedCache.has(key) ||
      this.inFlightTimedPrefetch.has(key)
    ) {
      return;
    }

    const shouldPassStructured =
      structuredText !== undefined || /\n/u.test(firstChunk.text);
    void runSerializedSpeculativePrefetch(options.signal, async () => {
      if (options.signal?.aborted) return null;
      if (
        this.cache.has(key) ||
        sharedPrefetchTimedCache.has(key) ||
        this.inFlightTimedPrefetch.has(key)
      ) {
        return this.cache.get(key) ?? sharedPrefetchTimedCache.get(key) ?? null;
      }
      const task = (async (): Promise<TimedSpeech | null> => {
        try {
          const timed = await this.studio.synthesizeTimed(firstChunk.words, {
            voiceId: voice.requestedVoiceId,
            speed: voice.speed,
            ...(shouldPassStructured ? { structuredText: firstChunk.text } : {}),
            ...(redactQuizBlanks ? { redactQuizBlanks: true } : {}),
            signal: options.signal,
          });
          if (options.signal?.aborted) return null;
          this.cacheTimed(key, timed);
          if (timed.audio.size <= 8 * 1024 * 1024) {
            setBoundedMapEntry(sharedPrefetchTimedCache, key, timed, 10);
          }
          return timed;
        } catch {
          return null;
        }
      })();

      this.inFlightTimedPrefetch.set(key, task);
      try {
        return await task;
      } finally {
        if (this.inFlightTimedPrefetch.get(key) === task) {
          this.inFlightTimedPrefetch.delete(key);
        }
      }
    });
  };

  prewarmVoice = (
    voiceId?: string | null,
    speed?: number,
    texts?: readonly string[],
  ): void => {
    if (isIsolatedPlaywrightProbe()) return;
    const target = resolveGlobalVoiceTarget({
      ...(voiceId !== undefined ? { voiceId } : {}),
      ...(speed !== undefined ? { speed } : {}),
    });
    if (
      target.provider !== "local" ||
      !target.voiceId.startsWith("local_") ||
      typeof this.speech.prewarm !== "function"
    ) {
      return;
    }
    void this.speech.prewarm({
      voiceId: target.voiceId,
      speed: target.speed,
      texts,
    });
  };

  play = (text: string, options: SpeechPlayOptions = {}): Promise<void> =>
    this.run(
      async (operation) => {
        const spokenText = options.wordSample
          ? normalizeVietnameseWord(text)
          : text.normalize("NFC");
        if (!spokenText.trim()) throw unavailable();

        const redactQuizBlanks = Boolean(options.redactQuizBlanks);
        const kind =
          options.utteranceKind ??
          (options.wordSample
            ? "word_sample"
            : options.coaching
              ? "coaching"
              : "prompt");
        let audited = false;
        const ensureAudited = () => {
          if (audited) return;
          audited = true;
          this.auditUtterance(operation, kind, spokenText);
        };

        let elapsed = 0;
        const chunks = this.splitShortChunks(
          spokenText,
          operation.voice,
          Boolean(options.wordSample),
        );

        const makeShortKey = (normalized: string) =>
          JSON.stringify([
            operation.voice.provider,
            operation.voice.cacheVoiceId,
            operation.voice.modelVersion,
            operation.voice.speed,
            normalized,
            Boolean(options.wordSample),
            ...(redactQuizBlanks ? ["redact"] : []),
          ]);

        const fetchChunk = async (
          chunkText: string,
        ): Promise<{
          audio: Blob;
          usedFallbackVoice: boolean;
          key: string;
        }> => {
          const normalized = chunkText.normalize("NFC");
          const shortKey = makeShortKey(normalized);
          const cachedShort =
            this.shortCache.get(shortKey) ??
            sharedPrefetchShortCache.get(shortKey);
          if (cachedShort) {
            if (!this.shortCache.has(shortKey)) {
              this.cacheShort(shortKey, cachedShort);
            }
            return {
              audio: cachedShort.audio,
              usedFallbackVoice: cachedShort.usedFallbackVoice,
              key: shortKey,
            };
          }
          const pendingPrefetch = this.inFlightShortPrefetch.get(shortKey);
          if (pendingPrefetch) {
            const prefetched = await this.wait(operation, pendingPrefetch);
            this.ensure(operation);
            if (prefetched) {
              return {
                audio: prefetched.audio,
                usedFallbackVoice: prefetched.usedFallbackVoice,
                key: shortKey,
              };
            }
          }
          let source: Blob;
          let forcedFallbackVoice = false;
          try {
            source = await this.wait(
              operation,
              withForegroundSynthesisPriority(() =>
                this.speech.synthesize(normalized, {
                  voiceId: operation.voice.requestedVoiceId ?? undefined,
                  speed: operation.voice.speed,
                  wordSample: Boolean(options.wordSample),
                  ...(redactQuizBlanks ? { redactQuizBlanks: true } : {}),
                  signal: operation.controller.signal,
                }),
              ),
            );
          } catch (error) {
            this.ensure(operation);
            if (isAbort(error)) throw error;
            if (shouldRetryBackendWithGoogleTts(operation)) {
              const googleVoiceId = mapLocalVoiceToGoogleBackup(
                operation.voice.requestedVoiceId,
                operation.voice.region,
              );
              source = await this.wait(
                operation,
                withForegroundSynthesisPriority(() =>
                  this.speech.synthesize(normalized, {
                    voiceId: googleVoiceId,
                    speed: operation.voice.speed,
                    wordSample: Boolean(options.wordSample),
                    ...(redactQuizBlanks ? { redactQuizBlanks: true } : {}),
                    signal: operation.controller.signal,
                  }),
                ),
              );
              this.ensure(operation);
              this.promoteOperationToGoogleVoice(operation, googleVoiceId);
              forcedFallbackVoice = true;
            } else {
              throw error;
            }
          }
          this.ensure(operation);
          const resolvedKey = makeShortKey(normalized);
          const usedFallbackVoice =
            forcedFallbackVoice ||
            Boolean(getSynthesizedAudioMeta(source)?.usedFallbackVoice);
          if (options.wordSample) {
            source = await this.wait(operation, prepareWordSampleAudio(source));
          }
          this.cacheShort(resolvedKey, {
            audio: source,
            usedFallbackVoice,
          });
          return { audio: source, usedFallbackVoice, key: resolvedKey };
        };

        let nextPrefetch: Promise<{
          audio: Blob;
          usedFallbackVoice: boolean;
          key: string;
        }> | null = null;
        let useBrowserFallback =
          shouldSkipBackendTtsForBrowserFallback(operation);

        for (let idx = 0; idx < chunks.length; idx += 1) {
          const chunk = chunks[idx];
          await this.waitIfPaused(operation);
          this.ensure(operation);
          const onStart = (duration: number) =>
            this.started(operation, () => options.onPlay?.(duration));
          const onTime = (time: number, duration: number) =>
            options.onTimeUpdate?.(elapsed + time, elapsed + duration);

          if (useBrowserFallback) {
            ensureAudited();
            elapsed += await this.playBrowserSpeech(operation, chunk.text, {
              onStart,
              onTime,
            });
            continue;
          }

          // Optional Web Audio PCM stream on uncached cold-miss multi-word text
          const normalizedChunkText = chunk.text.normalize("NFC");
          const candidateKey = makeShortKey(normalizedChunkText);
          const isUncachedColdMiss =
            nextPrefetch === null &&
            !options.wordSample &&
            !this.shortCache.has(candidateKey) &&
            !sharedPrefetchShortCache.has(candidateKey) &&
            !this.inFlightShortPrefetch.has(candidateKey);

          if (isUncachedColdMiss) {
            if (idx + 1 < chunks.length) {
              nextPrefetch = fetchChunk(chunks[idx + 1].text);
              nextPrefetch.catch(() => undefined);
            }
            const streamedDuration = await this.tryPlayColdMissPcmStream(
              operation,
              normalizedChunkText,
              candidateKey,
              redactQuizBlanks,
              onStart,
              onTime,
              ensureAudited,
            );
            if (streamedDuration !== null) {
              elapsed += streamedDuration;
              continue;
            }
          }

          let fetched: {
            audio: Blob;
            usedFallbackVoice: boolean;
            key: string;
          };
          try {
            fetched = await (nextPrefetch ?? fetchChunk(chunk.text));
            nextPrefetch = null;
            this.ensure(operation);
          } catch (error) {
            nextPrefetch = null;
            this.ensure(operation);
            if (isAbort(error)) throw error;
            if (canUseGoogleTtsFallback() && canUseBrowserSpeechSynthesis()) {
              useBrowserFallback = true;
              ensureAudited();
              elapsed += await this.playBrowserSpeech(operation, chunk.text, {
                onStart,
                onTime,
              });
              continue;
            }
            this.setFallbackNotice(LOCKED_VOICE_UNAVAILABLE_NOTICE);
            throw unavailable();
          }

          // Prefetch the next sentence in parallel while the current sentence plays!
          if (idx + 1 < chunks.length) {
            nextPrefetch = fetchChunk(chunks[idx + 1].text);
            nextPrefetch.catch(() => undefined);
          }

          ensureAudited();
          this.setFallbackNotice(
            fetched.usedFallbackVoice ? SERVER_FALLBACK_VOICE_NOTICE : null,
          );
          try {
            // Speed is already applied once at generation -> playbackRate MUST stay 1.0!
            elapsed += await this.playAudio(
              operation,
              fetched.audio,
              undefined,
              0,
              onStart,
              undefined,
              onTime,
              1,
            );
          } catch (error) {
            this.ensure(operation);
            if (isAbort(error) || error instanceof PartialPlaybackError)
              throw error;
            this.shortCacheBytes -= fetched.audio.size;
            this.shortCache.delete(fetched.key);
            sharedPrefetchShortCache.delete(fetched.key);
            this.setFallbackNotice(LOCKED_VOICE_UNAVAILABLE_NOTICE);
            throw error;
          }
        }
        this.ensure(operation);
        options.onEnded?.();
      },
      Infinity,
      options.speedScale,
    );

  playPhonicsLesson = (
    lesson: SupportedPhonicsLessonPlan,
    options: PhonicsPlayOptions = {},
  ): Promise<void> =>
    this.run(
      async (operation) => {
        if (!lesson.steps.length) throw unavailable();
        const phonicsTextPreview = lesson.steps
          .map((s) => s.spokenText)
          .join(" ");
        let audited = false;
        const ensureAudited = () => {
          if (audited) return;
          audited = true;
          this.auditUtterance(operation, "phonics_lesson", phonicsTextPreview);
        };

        const playPhonicsViaBrowser = async () => {
          ensureAudited();
          let browserElapsed = 0;
          for (const step of lesson.steps) {
            await this.waitIfPaused(operation);
            this.ensure(operation);
            options.onStepChange?.(step.index, step);
            browserElapsed += await this.playBrowserSpeech(
              operation,
              step.spokenText.normalize("NFC"),
              {
                onStart: (duration) =>
                  this.started(operation, () => options.onPlay?.(duration)),
                onTime: (time, duration) =>
                  options.onTimeUpdate?.(
                    browserElapsed + time,
                    browserElapsed + duration,
                  ),
              },
            );
            await this.wait(
              operation,
              new Promise<void>((resolve) => {
                window.setTimeout(resolve, Math.min(250, step.pauseAfterMs));
              }),
            );
          }
          this.ensure(operation);
          options.onEnded?.();
        };

        if (shouldSkipBackendTtsForBrowserFallback(operation)) {
          await playPhonicsViaBrowser();
          return;
        }

        const phonicsKey = JSON.stringify([
          operation.voice.provider,
          operation.voice.cacheVoiceId,
          operation.voice.modelVersion,
          operation.voice.speed,
          lesson.steps.map((s) => [
            s.id,
            s.spokenText.normalize("NFC"),
            s.pauseAfterMs,
          ]),
        ]);

        // Preferred path: single combined step-timed WAV from `/voice/text-to-speech/phonics`
        if (this.speech.synthesizePhonics) {
          const makePhonicsKey = () =>
            JSON.stringify([
              operation.voice.provider,
              operation.voice.cacheVoiceId,
              operation.voice.modelVersion,
              operation.voice.speed,
              lesson.steps.map((s) => [
                s.id,
                s.spokenText.normalize("NFC"),
                s.pauseAfterMs,
              ]),
            ]);
          const normalizedSteps = lesson.steps.map((s) => ({
            id: s.id,
            spokenText: s.spokenText.normalize("NFC"),
            pauseAfterMs: s.pauseAfterMs,
          }));
          let synthesized =
            this.phonicsCache.get(phonicsKey) ??
            sharedPrefetchPhonicsCache.get(phonicsKey);
          if (!synthesized) {
            const pendingPhonics = this.inFlightPhonicsPrefetch.get(phonicsKey);
            if (pendingPhonics) {
              synthesized =
                (await this.wait(operation, pendingPhonics)) ?? undefined;
              this.ensure(operation);
            }
          }
          let forcedFallbackVoice = false;
          if (!synthesized) {
            try {
              synthesized = await this.wait(
                operation,
                withForegroundSynthesisPriority(() =>
                  this.speech.synthesizePhonics!(normalizedSteps, {
                    voiceId: operation.voice.requestedVoiceId ?? undefined,
                    speed: operation.voice.speed,
                    signal: operation.controller.signal,
                  }),
                ),
              );
              this.ensure(operation);
              this.cachePhonics(phonicsKey, synthesized);
            } catch (error) {
              this.ensure(operation);
              if (isAbort(error)) throw error;
              if (canUseGoogleTtsFallback()) {
                if (shouldRetryBackendWithGoogleTts(operation)) {
                  const googleVoiceId = mapLocalVoiceToGoogleBackup(
                    operation.voice.requestedVoiceId,
                    operation.voice.region,
                  );
                  try {
                    synthesized = await this.wait(
                      operation,
                      withForegroundSynthesisPriority(() =>
                        this.speech.synthesizePhonics!(normalizedSteps, {
                          voiceId: googleVoiceId,
                          speed: operation.voice.speed,
                          signal: operation.controller.signal,
                        }),
                      ),
                    );
                    this.ensure(operation);
                    this.promoteOperationToGoogleVoice(
                      operation,
                      googleVoiceId,
                    );
                    forcedFallbackVoice = true;
                    this.cachePhonics(makePhonicsKey(), synthesized);
                  } catch (googleError) {
                    this.ensure(operation);
                    if (isAbort(googleError)) throw googleError;
                  }
                }
                if (!synthesized && canUseBrowserSpeechSynthesis()) {
                  await playPhonicsViaBrowser();
                  return;
                }
              }
              if (!synthesized) {
                this.setFallbackNotice(LOCKED_VOICE_UNAVAILABLE_NOTICE);
                throw unavailable();
              }
            }
          }

          ensureAudited();
          this.setFallbackNotice(
            forcedFallbackVoice ? SERVER_FALLBACK_VOICE_NOTICE : null,
          );
          let lastEmittedStep = -1;
          const emitStepForTime = (currentTime: number) => {
            const idx = findActivePhonicsStepIndex(
              synthesized.stepTimings,
              currentTime,
            );
            if (idx >= 0 && idx !== lastEmittedStep && lesson.steps[idx]) {
              lastEmittedStep = idx;
              options.onStepChange?.(idx, lesson.steps[idx]);
            }
          };

          await this.playAudio(
            operation,
            synthesized.audio,
            undefined,
            0,
            (duration) =>
              this.started(operation, () => {
                options.onPlay?.(duration);
                emitStepForTime(0);
              }),
            undefined,
            (currentTime, duration) => {
              emitStepForTime(currentTime);
              options.onTimeUpdate?.(currentTime, duration);
            },
            1,
          );
          this.ensure(operation);
          options.onEnded?.();
          return;
        }

        // Fallback for unit-test mocks that only implement `speech.synthesize`
        let elapsed = 0;
        for (const step of lesson.steps) {
          await this.waitIfPaused(operation);
          this.ensure(operation);
          const stepKey = JSON.stringify([
            operation.voice.provider,
            operation.voice.cacheVoiceId,
            operation.voice.modelVersion,
            operation.voice.speed,
            step.spokenText.normalize("NFC"),
            true,
          ]);
          let stepBlob =
            this.shortCache.get(stepKey)?.audio ??
            sharedPrefetchShortCache.get(stepKey)?.audio ??
            null;
          if (!stepBlob) {
            try {
              stepBlob = await this.wait(
                operation,
                this.speech.synthesize(step.spokenText.normalize("NFC"), {
                  voiceId: operation.voice.requestedVoiceId ?? undefined,
                  speed: operation.voice.speed,
                  wordSample: true,
                  signal: operation.controller.signal,
                }),
              );
              this.ensure(operation);
              this.cacheShort(stepKey, {
                audio: stepBlob,
                usedFallbackVoice: false,
              });
            } catch (error) {
              this.ensure(operation);
              if (isAbort(error)) throw error;
              if (canUseGoogleTtsFallback() && canUseBrowserSpeechSynthesis()) {
                ensureAudited();
                options.onStepChange?.(step.index, step);
                elapsed += await this.playBrowserSpeech(
                  operation,
                  step.spokenText.normalize("NFC"),
                  {
                    onStart: (duration) =>
                      this.started(operation, () => options.onPlay?.(duration)),
                    onTime: (time, duration) =>
                      options.onTimeUpdate?.(
                        elapsed + time,
                        elapsed + duration,
                      ),
                  },
                );
                await this.wait(
                  operation,
                  new Promise<void>((resolve) => {
                    window.setTimeout(
                      resolve,
                      Math.min(200, step.pauseAfterMs),
                    );
                  }),
                );
                continue;
              }
              this.setFallbackNotice(LOCKED_VOICE_UNAVAILABLE_NOTICE);
              throw unavailable();
            }
          }

          ensureAudited();
          this.setFallbackNotice(null);
          options.onStepChange?.(step.index, step);
          elapsed += await this.playAudio(
            operation,
            stepBlob,
            undefined,
            0,
            (duration) =>
              this.started(operation, () => options.onPlay?.(duration)),
            undefined,
            (time, duration) =>
              options.onTimeUpdate?.(elapsed + time, elapsed + duration),
            1,
          );
          await this.wait(
            operation,
            new Promise<void>((resolve) => {
              window.setTimeout(resolve, Math.min(200, step.pauseAfterMs));
            }),
          );
        }
        this.ensure(operation);
        options.onEnded?.();
      },
      Infinity,
      options.speedScale,
    );

  playWithWordTimings = (
    words: readonly string[],
    options: WordTimedPlayOptions,
    fallback?: () => Promise<void>,
  ): Promise<void> =>
    this.run(async (operation) => {
      const effectiveText = (
        options.structuredText ??
        options.text ??
        words.join(" ")
      ).normalize("NFC");
      if (!effectiveText.trim()) throw unavailable();
      const redactQuizBlanks = Boolean(options.redactQuizBlanks);

      let audited = false;
      const ensureAudited = () => {
        if (audited) return;
        audited = true;
        this.auditUtterance(operation, "page_sample", effectiveText);
      };

      const canMap = hasMatchingSpeechWords(effectiveText, words);
      if (!canMap) options.onWordChange?.(-1);

      const makeTimedKeyForWords = (chunkWords: readonly string[]) =>
        JSON.stringify([
          operation.voice.provider,
          operation.voice.cacheVoiceId,
          operation.voice.modelVersion,
          operation.voice.speed,
          chunkWords,
          ...(redactQuizBlanks ? ["redact"] : []),
        ]);

      // If the entire page's words are already cached as a single TimedSpeech, play it directly!
      const fullPageTokens = effectiveText.match(/\S+/gu) ?? [];
      const fullPageKey = makeTimedKeyForWords(fullPageTokens);
      const fullPageCached =
        this.cache.get(fullPageKey) ?? sharedPrefetchTimedCache.get(fullPageKey);
      const isNaturalMultiSentencePage =
        !isIsolatedPlaywrightProbe() &&
        !fullPageCached &&
        fullPageTokens.length > NATURAL_TIMED_SENTENCE_MAX_WORDS &&
        /[.!?…]/u.test(effectiveText) &&
        /[.!?…]["”’')\]]*\s+\S|\n+\s*\S/u.test(effectiveText);
      const chunks: SpeechChunk[] =
        fullPageCached && fullPageTokens.length > 0
          ? [
              {
                text: effectiveText,
                words: fullPageTokens,
                wordOffset: 0,
              },
            ]
          : splitTimedPageChunks(effectiveText);

      let elapsed = 0;
      let completedChunks = 0;

      const synthesizeTimedChunk = async (
        chunk: SpeechChunk,
      ): Promise<{
        timed: TimedSpeech;
        resolvedKey: string;
        forcedFallbackVoice: boolean;
      }> => {
        const key = makeTimedKeyForWords(chunk.words);
        const existingCached =
          this.cache.get(key) ?? sharedPrefetchTimedCache.get(key);
        if (existingCached) {
          if (!this.cache.has(key)) {
            this.cacheTimed(key, existingCached);
          }
          return {
            timed: existingCached,
            resolvedKey: key,
            forcedFallbackVoice: false,
          };
        }
        const pendingTimed = this.inFlightTimedPrefetch.get(key);
        if (pendingTimed) {
          const awaited = await this.wait(operation, pendingTimed);
          this.ensure(operation);
          if (awaited) {
            return {
              timed: awaited,
              resolvedKey: key,
              forcedFallbackVoice: false,
            };
          }
        }

        const shouldSendStructured =
          !isIsolatedPlaywrightProbe() &&
          (options.structuredText !== undefined || /\n/u.test(chunk.text));
        let timed: TimedSpeech;
        let forcedFallbackVoice = false;
        try {
          timed = await this.wait(
            operation,
            withForegroundSynthesisPriority(() =>
              this.studio.synthesizeTimed(chunk.words, {
                voiceId: operation.voice.requestedVoiceId,
                speed: operation.voice.speed,
                ...(shouldSendStructured ? { structuredText: chunk.text } : {}),
                ...(redactQuizBlanks ? { redactQuizBlanks: true } : {}),
                signal: operation.controller.signal,
              }),
            ),
          );
        } catch (synthError) {
          this.ensure(operation);
          if (isAbort(synthError)) throw synthError;
          if (
            (!fallback || completedChunks > 0) &&
            shouldRetryBackendWithGoogleTts(operation)
          ) {
            const googleVoiceId = mapLocalVoiceToGoogleBackup(
              operation.voice.requestedVoiceId,
              operation.voice.region,
            );
            timed = await this.wait(
              operation,
              withForegroundSynthesisPriority(() =>
                this.studio.synthesizeTimed(chunk.words, {
                  voiceId: googleVoiceId,
                  speed: operation.voice.speed,
                  ...(shouldSendStructured ? { structuredText: chunk.text } : {}),
                  ...(redactQuizBlanks ? { redactQuizBlanks: true } : {}),
                  signal: operation.controller.signal,
                }),
              ),
            );
            this.ensure(operation);
            this.promoteOperationToGoogleVoice(operation, googleVoiceId);
            forcedFallbackVoice = true;
          } else {
            throw synthError;
          }
        }
        this.ensure(operation);
        this.timedCooldownUntil = 0;
        const resolvedKey = makeTimedKeyForWords(chunk.words);
        this.cacheTimed(resolvedKey, timed);
        return { timed, resolvedKey, forcedFallbackVoice };
      };

      let nextChunkPrefetch: Promise<{
        timed: TimedSpeech;
        resolvedKey: string;
        forcedFallbackVoice: boolean;
      }> | null = null;
      let useBrowserFallback =
        !fallback && shouldSkipBackendTtsForBrowserFallback(operation);

      for (let idx = 0; idx < chunks.length; idx += 1) {
        const chunk = chunks[idx];
        await this.waitIfPaused(operation);
        this.ensure(operation);
        const onStart = () =>
          this.started(operation, () => {
            options.onPlay?.();
            if (!canMap && options.onPlay) options.onWordChange?.(-1);
          });
        const onWord = (index: number) => {
          if (canMap) options.onWordChange?.(chunk.wordOffset + index);
        };
        if (useBrowserFallback) {
          ensureAudited();
          elapsed += await this.playBrowserSpeech(
            operation,
            chunk.words.join(" "),
            {
              words: chunk.words,
              onStart: () => onStart(),
              onWord,
            },
          );
          completedChunks += 1;
          continue;
        }

        let resolvedKey = makeTimedKeyForWords(chunk.words);
        try {
          if (
            !completedChunks &&
            fallback &&
            Date.now() < this.timedCooldownUntil &&
            !this.cache.has(resolvedKey) &&
            !sharedPrefetchTimedCache.has(resolvedKey)
          ) {
            await fallback();
            return;
          }

          const fetched = await (nextChunkPrefetch ??
            synthesizeTimedChunk(chunk));
          nextChunkPrefetch = null;
          resolvedKey = fetched.resolvedKey;

          // Synthesize sentence idx + 1 in parallel while sentence idx plays!
          if (isNaturalMultiSentencePage && idx + 1 < chunks.length) {
            nextChunkPrefetch = synthesizeTimedChunk(chunks[idx + 1]);
            nextChunkPrefetch.catch(() => undefined);
          }

          ensureAudited();
          this.setFallbackNotice(
            fetched.forcedFallbackVoice || fetched.timed.usedFallbackVoice
              ? SERVER_FALLBACK_VOICE_NOTICE
              : null,
          );
          elapsed += await this.playAudio(
            operation,
            fetched.timed.audio,
            fetched.timed.words,
            elapsed,
            onStart,
            onWord,
            undefined,
            1,
          );
        } catch (error) {
          nextChunkPrefetch = null;
          this.ensure(operation);
          if (isAbort(error) || error instanceof PartialPlaybackError)
            throw error;
          const invalid = this.cache.get(resolvedKey);
          if (invalid) {
            this.cacheBytes -= invalid.audio.size;
            this.cache.delete(resolvedKey);
          }
          sharedPrefetchTimedCache.delete(resolvedKey);
          this.timedCooldownUntil = Date.now() + 15_000;

          // CRITICAL FALLBACK FIX: When `/voice/text-to-speech/timed` fails on chunk 0
          // and `fallback` is provided, ALWAYS execute `await fallback()` (`/voice/text-to-speech`
          // in the locked voice!) BEFORE considering browser speech synthesis!
          if (!completedChunks && fallback) {
            await fallback();
            return;
          }

          if (canUseGoogleTtsFallback() && canUseBrowserSpeechSynthesis()) {
            useBrowserFallback = true;
            ensureAudited();
            elapsed += await this.playBrowserSpeech(
              operation,
              chunk.words.join(" "),
              {
                words: chunk.words,
                onStart: () => onStart(),
                onWord,
              },
            );
            completedChunks += 1;
            continue;
          }

          this.setFallbackNotice(LOCKED_VOICE_UNAVAILABLE_NOTICE);
          throw unavailable();
        }
        completedChunks += 1;
      }
      this.ensure(operation);
      options.onEnded?.();
    });

  private cacheShort(
    key: string,
    entry: { readonly audio: Blob; readonly usedFallbackVoice: boolean },
  ): void {
    if (entry.audio.size > 4 * 1024 * 1024) return;
    const prev = this.shortCache.get(key);
    if (prev) {
      this.shortCacheBytes -= prev.audio.size;
      this.shortCache.delete(key);
    }
    this.shortCache.set(key, entry);
    this.shortCacheBytes += entry.audio.size;
    while (
      this.shortCache.size > 24 ||
      this.shortCacheBytes > 12 * 1024 * 1024
    ) {
      const first = this.shortCache.keys().next().value;
      if (first === undefined) break;
      this.shortCacheBytes -= this.shortCache.get(first)?.audio.size ?? 0;
      this.shortCache.delete(first);
    }
  }

  private cacheTimed(key: string, speech: TimedSpeech): void {
    if (speech.audio.size > 8 * 1024 * 1024) return;
    const prev = this.cache.get(key);
    if (prev) {
      this.cacheBytes -= prev.audio.size;
      this.cache.delete(key);
    }
    this.cache.set(key, speech);
    this.cacheBytes += speech.audio.size;
    while (this.cache.size > 10 || this.cacheBytes > 20 * 1024 * 1024) {
      const first = this.cache.keys().next().value;
      if (first === undefined) break;
      this.cacheBytes -= this.cache.get(first)?.audio.size ?? 0;
      this.cache.delete(first);
    }
  }

  private cachePhonics(key: string, speech: SynthesizedPhonicsSpeech): void {
    if (speech.audio.size > 6 * 1024 * 1024) return;
    const prev = this.phonicsCache.get(key);
    if (prev) {
      this.phonicsCacheBytes -= prev.audio.size;
      this.phonicsCache.delete(key);
    }
    this.phonicsCache.set(key, speech);
    this.phonicsCacheBytes += speech.audio.size;
    while (
      this.phonicsCache.size > 16 ||
      this.phonicsCacheBytes > 12 * 1024 * 1024
    ) {
      const first = this.phonicsCache.keys().next().value;
      if (first === undefined) break;
      this.phonicsCacheBytes -= this.phonicsCache.get(first)?.audio.size ?? 0;
      this.phonicsCache.delete(first);
    }
  }

  private async playAudio(
    operation: Operation,
    source: Blob | string,
    timeline: readonly WordTiming[] | undefined,
    offset: number,
    onStart: (duration: number) => void,
    onWord?: (index: number) => void,
    onTime?: (time: number, duration: number) => void,
    playbackRate = 1,
  ): Promise<number> {
    this.ensure(operation);
    if (
      typeof source !== "string" &&
      (!source.size || !source.type.startsWith("audio/"))
    )
      throw unavailable();
    await this.waitIfPaused(operation);
    this.ensure(operation);
    const url =
      typeof source === "string" ? source : URL.createObjectURL(source);
    const releaseUrl = () => {
      if (typeof source !== "string") URL.revokeObjectURL(url);
    };
    let audio: HTMLAudioElement;
    try {
      audio = new Audio(url);
      audio.defaultPlaybackRate = playbackRate;
      audio.playbackRate = playbackRate;
      audio.preservesPitch = true;
      audio.volume = 1;
      this.ensure(operation);
    } catch (error) {
      releaseUrl();
      throw error;
    }
    return new Promise<number>((resolve, reject) => {
      let settled = false;
      let lastIndex = -1;
      let validated = !timeline;
      const absolute = timeline?.map((word) => ({
        ...word,
        start: word.start + offset,
        end: word.end + offset,
      }));
      const signal = operation.controller.signal;
      const active = () =>
        !settled && this.current === operation && !signal.aborted;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        const duration = Number.isFinite(audio.duration)
          ? audio.duration
          : (timeline?.at(-1)?.end ?? 0);
        signal.removeEventListener("abort", abort);
        this.cancelFrame();
        if (this.media === media) this.media = null;
        audio.onended =
          audio.onerror =
          audio.ontimeupdate =
          audio.onloadedmetadata =
            null;
        audio.pause();
        audio.src = "";
        releaseUrl();
        if (error) reject(error);
        else resolve(duration);
      };
      const fail = () =>
        finish(
          audio.currentTime > 0 ? new PartialPlaybackError() : unavailable(),
        );
      const validate = () => {
        if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
        if (
          timeline &&
          timeline.some((word) => word.end > audio.duration + 0.05)
        ) {
          fail();
          return;
        }
        validated = true;
      };
      const tick = () => {
        if (!active() || operation.paused || audio.paused || audio.ended)
          return;
        validate();
        if (!active()) return;
        if (absolute && validated) {
          const position = findActiveWordIndex(
            absolute,
            audio.currentTime + offset + HIGHLIGHT_LEAD_SECONDS,
          );
          if (position >= 0 && position !== lastIndex) {
            lastIndex = position;
            onWord?.(absolute[position].index);
          }
        }
        if (Number.isFinite(audio.duration) && audio.duration > 0)
          onTime?.(audio.currentTime, audio.duration);
        this.frame = requestAnimationFrame(tick);
      };
      const begin = async () => {
        try {
          await audio.play();
          if (!active()) {
            audio.pause();
            return;
          }
          validate();
          if (!active()) return;
          if (operation.paused) {
            audio.pause();
            return;
          }
          this.onState("playing");
          onStart(audio.duration);
          this.cancelFrame();
          this.frame = requestAnimationFrame(tick);
        } catch (error) {
          if (active()) finish(error);
        }
      };
      const media: ActiveMedia = { pause: () => audio.pause(), resume: begin };
      this.media = media;
      const abort = () => finish(stopped());
      signal.addEventListener("abort", abort, { once: true });
      audio.onloadedmetadata = () => {
        if (active()) validate();
      };
      audio.ontimeupdate = () => {
        if (active()) {
          this.cancelFrame();
          tick();
        }
      };
      audio.onended = () => {
        if (active()) finish();
      };
      audio.onerror = () => {
        if (active()) fail();
      };
      void begin();
    });
  }
}

class PartialPlaybackError extends Error {
  constructor() {
    super("Âm thanh bị gián đoạn. Bé có thể nghe lại từ đầu nhé.");
  }
}

let _defaultTtsPlayback: TtsPlayback | null = null;

function getDefaultTtsPlayback(): TtsPlayback {
  if (!_defaultTtsPlayback) {
    _defaultTtsPlayback = new TtsPlayback(
      createSpeechService(),
      createVoiceStudioService(),
    );
  }
  return _defaultTtsPlayback;
}

/** Shared singleton for cross-screen prefetching, prewarming, and background stop. */
export const ttsPlayback: TtsPlayback = new Proxy({} as TtsPlayback, {
  get(_target, prop) {
    const inst = getDefaultTtsPlayback();
    const val = Reflect.get(inst, prop, inst);
    return typeof val === "function" ? val.bind(inst) : val;
  },
});

export function prefetchTtsText(
  text: string,
  options?: SpeechPrefetchOptions,
): void {
  getDefaultTtsPlayback().prefetchTtsText(text, options);
}

export function prefetchTtsPhonics(
  stepsOrLesson: readonly PhonicsStepLike[] | SupportedPhonicsLessonPlan,
  options?: PhonicsPrefetchOptions,
): void {
  getDefaultTtsPlayback().prefetchTtsPhonics(stepsOrLesson, options);
}

export function prefetchTimedChunk(
  words: readonly string[],
  structuredText?: string,
  options?: TimedPrefetchOptions,
): void {
  getDefaultTtsPlayback().prefetchTimedChunk(words, structuredText, options);
}

export function prewarmVoice(
  voiceId?: string | null,
  speed?: number,
  texts?: readonly string[],
): void {
  getDefaultTtsPlayback().prewarmVoice(voiceId, speed, texts);
}
