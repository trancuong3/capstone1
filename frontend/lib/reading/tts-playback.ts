import { translateMessage } from "@/lib/i18n/formatter";
import {
  MAX_ECHO_SOURCE_SECONDS,
  PlaybackEchoReference,
} from "@/lib/reading/playback-echo-reference";
import { INTERRUPTED_PLAYBACK } from "@/lib/reading/playback-interruption";
import {
  attachSpeechGain,
  canReuseSpeechElement,
} from "@/lib/reading/speech-output-gain";
import {
  DEFAULT_LOCALE,
  normalizeLocale,
  type SupportedLocale,
} from "@/lib/i18n/locales";
import { readLocaleCookie } from "@/lib/i18n/persistence";
import type { MessagesDictionary } from "@/lib/i18n/types";
import { getCachedLocaleMessages } from "@/messages/loader";
import { viMessages } from "@/messages/vi";
import type {
  PhonicsStepTiming,
  SpeechService,
  SynthesizedPhonicsSpeech,
} from "@/lib/api/speech-service";
import type {
  TimedSpeech,
  VoiceStudioService,
  WordTiming,
} from "@/lib/api/voice-studio-service";
import { withRequestDeadline } from "@/lib/api/request-deadline";
import {
  acquireUnlockedAudioElement,
  installAndroidAudioUnlock,
} from "@/lib/reading/android-audio-unlock";
import {
  getCachedAndroidSpeechCapabilities,
  isAndroidNativeSpeechAvailable,
  speakWithAndroidNativeTts,
  stopAndroidNativeTts,
} from "@/lib/reading/native-speech-bridge";
import {
  detectBrowserWasmTtsSupport,
  getBrowserWasmTtsClient,
  normalizePhonicsSpeechTextForTts,
  normalizeVietnameseSpeechForWasmTts,
  SHERPA_WASM_TTS_MODEL_IDS,
  type BrowserWasmPhonicsStepEvent,
  type PhonicsStepTiming as WasmPhonicsStepTiming,
} from "@/lib/reading/browser-wasm-tts";
import { getDeviceTeacherTransport } from "@/lib/reading/device-teacher-voice";
import type {
  PhonicsLessonStep,
  SupportedPhonicsLessonPlan,
} from "@/lib/reading/phonics-lesson";
import {
  approveSessionVoiceSwitch,
  DEFAULT_LOCAL_VOICE_ID,
  getActiveSessionVoiceLock,
  getDefaultVoiceIdForRegionAndGender,
  getEffectiveVoiceId,
  getSelectedDeviceTeacherVoiceId,
  getSessionDeviceTransport,
  getVoicePolicyPreferences,
  GOOGLE_TTS_MODEL_VERSION,
  hasSessionLocalVoiceUnconfiguredMiss,
  hasSessionServerAudioServedKey,
  inferModelVersionForVoiceId,
  inferProviderFromVoiceId,
  inferRegionFromVoiceId,
  markSessionLocalVoiceUnconfiguredMiss,
  markSessionServerAudioServedKey,
  pinSessionDeviceTransport,
  recordSessionUtteranceVoice,
  REGION_DEFAULT_VOICE_ID,
  registerVoiceCacheInvalidator,
  type SessionDeviceTtsTransport,
  type SessionLocalUnconfiguredTargetKind,
  type VoiceProviderKind,
  type VoiceRegion,
} from "@/lib/reading/session-voice-lock";
import { prepareWordSampleAudio } from "@/lib/reading/short-word-audio";
import { createManualVoiceSwitch } from "@/lib/reading/manual-voice-switch";
import {
  clampSpeed,
  getGlobalVoiceSelectionUpdatedAt,
  getSpeechPreferences,
  getSpeechPreferencesMeta,
  subscribeSpeechOwnerChange,
  getSpeechVolume,
} from "@/lib/reading/speech-preferences";
import {
  getSynthesizedAudioMeta,
  matchesRequestedVoice,
  setSynthesizedAudioMeta,
} from "@/lib/reading/synthesized-audio-meta";
import {
  fetchStaticVoicePreviewBlob,
  isStaticVoicePreviewEnabled,
  resolveStaticVoicePreview,
  STATIC_VOICE_PREVIEW_RACE_MS,
  type StaticVoicePreviewEntry,
} from "@/lib/reading/static-voice-previews";
import {
  getCachedPhonicsTts,
  putCachedPhonicsTts,
  type TtsCacheScope,
  ttsContentKey,
} from "@/lib/reading/tts-audio-cache";
import {
  isWavAudioBlob,
  type TtsAudioFormat,
} from "@/lib/reading/tts-audio-format";
import {
  hasMatchingSpeechWords,
  SHORT_TTS_MAX_CHARACTERS,
  splitSpeechText,
} from "@/lib/reading/tts-text";
import { normalizeVietnameseWord } from "@/lib/reading/vietnamese-text";
import {
  fetchVoiceEngineHealth,
  getBrowserOnlineStatus,
  getCachedVoiceEngineHealth,
  getVoiceEngineHealthForRouting,
  isLocalVoiceConfirmedUnavailable,
  isPermanentlyHostedLocalUnconfigured,
  mapLocalVoiceToGoogleBackup,
  markHostedLocalUnconfigured,
  recordTtsEngineUsage,
  type VoiceEngineHealthSnapshot,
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
  /** Offline reader: synthesize on-device; never call a TTS service. */
  deviceOnly?: boolean;
  /** Normalize & prepare crisp single-word model in the locked voice. */
  wordSample?: boolean;
  /** Spoken coaching / guidance utterance in the locked voice. */
  coaching?: boolean;
  /** Relative speed for this utterance only (< 1 = slower, clearer help). */
  speedScale?: number;
  /** Utterance category for session voice-consistency auditing. */
  utteranceKind?: string;
  /** Verified public-catalog precomputed MP3 URL (never used for private books). */
  precomputedAudioUrl?: string | null;
  precomputedVoiceId?: string | null;
  precomputedCachedSpeed?: number | null;
  /** Preview mode: omit active session lock so voice preview never triggers 409. */
  bypassSessionLock?: boolean;
  bookId?: string | null;
  pageId?: string | null;
  pageRevisionId?: string | null;
  cacheScope?: TtsCacheScope | null;
  isPrivateBook?: boolean;
  /** Ephemeral mode: skip all client/IndexedDB/server TTS caches ("chơi xong rồi xóa"). */
  ephemeral?: boolean;
  /** Absolute performance.now() deadline shared with timed playback fallback. */
  startBy?: number;
  onPlay?: (duration: number) => void;
  onTimeUpdate?: (currentTime: number, duration: number) => void;
  onWordChange?: (index: number) => void;
  onEnded?: () => void;
}

export interface WordTimedPlayOptions {
  deviceOnly?: boolean;
  /** Verified page text, preserving its punctuation and paragraphs. */
  text?: string;
  /** Verified public-catalog precomputed MP3 URL (cached in Cache Storage). */
  precomputedAudioUrl?: string | null;
  /** Optional word timings sidecar for precomputed verified-catalog audio. */
  precomputedWordTimings?: readonly WordTiming[] | null;
  precomputedVoiceId?: string | null;
  precomputedCachedSpeed?: number | null;
  /** Preview mode: omit active session lock so voice preview never triggers 409. */
  bypassSessionLock?: boolean;
  /** Utterance category for session voice-consistency auditing & preview fallback. */
  utteranceKind?: string;
  bookId?: string | null;
  pageId?: string | null;
  pageRevisionId?: string | null;
  cacheScope?: TtsCacheScope | null;
  isPrivateBook?: boolean;
  ephemeral?: boolean;
  startBy?: number;
  onPlay?: () => void;
  /** -1 clears the cursor if text and OCR words cannot be safely mapped. */
  onWordChange?: (index: number) => void;
  onEnded?: () => void;
}

export interface PhonicsPlayOptions {
  /** performance.now() at the child's tap, before any audio or mic handoff. */
  manualRequestAt?: number;
  speedScale?: number;
  bypassSessionLock?: boolean;
  bookId?: string | null;
  pageId?: string | null;
  pageRevisionId?: string | null;
  cacheScope?: TtsCacheScope | null;
  isPrivateBook?: boolean;
  ephemeral?: boolean;
  /** Restrict proactive prefetch to on-device WASM warmup (no unsolicited server POSTs on passive page load). */
  deviceWasmOnly?: boolean;
  signal?: AbortSignal;
  onPlay?: (duration: number) => void;
  onStepChange?: (stepIndex: number, step: PhonicsLessonStep) => void;
  onUnitChange?: (stepIndex: number, unitIndex: number) => void;
  onTimeUpdate?: (currentTime: number, duration: number) => void;
  onEnded?: () => void;
}

export interface TtsPlaybackCacheContext {
  readonly bookId?: string | null;
  readonly pageId?: string | null;
  readonly pageRevisionId?: string | null;
  readonly isPrivateBook?: boolean;
  readonly ephemeral?: boolean;
  readonly bypassSessionLock?: boolean;
}

interface ResolvedOperationVoice {
  readonly sessionId: string | null;
  readonly bypassSessionLock?: boolean;
  readonly utteranceKind?: string;
  readonly provider: VoiceProviderKind;
  readonly requestedVoiceId: string | null;
  readonly cacheVoiceId: string;
  readonly contentKey: string;
  readonly region: VoiceRegion;
  readonly modelVersion: string;
  readonly speed: number;
}

interface Operation {
  readonly controller: AbortController;
  readonly ephemeral: boolean;
  voice: ResolvedOperationVoice;
  /** Actual narrator of the first audible clip, including a declared fallback. */
  audibleVoiceId?: string;
  paused: boolean;
  started: boolean;
  preparingDeviceVoice?: boolean;
  readonly startBy?: number;
  readonly manualPhonicsDeadline?: number;
  attemptedFallbackSetup?: boolean;
  echoReference?: PlaybackEchoReference;
  readonly deviceTeacherTransport?: SessionDeviceTtsTransport | null;
  /** null until the first clip of a spelling lesson needs a media element. */
  phonicsAudio?: HTMLAudioElement | null;
  startTimer?: ReturnType<typeof setTimeout>;
  /** Frozen after the first device audio starts; never change engine mid-turn. */
  deviceTransport?: SessionDeviceTtsTransport;
  resumeWait?: () => void;
}

function resolveDeviceTeacherProfile(
  voice: ResolvedOperationVoice,
): ResolvedOperationVoice {
  const gender = resolveVoiceGender(
    voice.requestedVoiceId ?? voice.cacheVoiceId,
  );
  const voiceId = getDefaultVoiceIdForRegionAndGender(voice.region, gender);
  return {
    ...voice,
    provider: "local",
    requestedVoiceId: voiceId,
    cacheVoiceId: voiceId,
    modelVersion: SHERPA_WASM_TTS_MODEL_IDS[gender],
  };
}

function resolveDeviceVoice(
  voice: ResolvedOperationVoice,
  transport: SessionDeviceTtsTransport,
) {
  const gender = resolveVoiceGender(
    voice.requestedVoiceId ?? voice.cacheVoiceId,
  );
  return {
    provider: transport,
    voiceId:
      transport === "wasm_tts"
        ? voice.modelVersion === SHERPA_WASM_TTS_MODEL_IDS[gender]
          ? voice.cacheVoiceId
          : getDefaultVoiceIdForRegionAndGender("north", gender)
        : "android_vi_vn",
    region: voice.region,
    modelVersion:
      transport === "wasm_tts" ? SHERPA_WASM_TTS_MODEL_IDS[gender] : undefined,
  };
}

// Guidance shares one lane across books, practice, tutor and games. Karaoke
// backing tracks use their own player and are not part of this lane.
let activeGuidancePlayback: { owner: TtsPlayback; stop: () => void } | null =
  null;

interface ActiveMedia {
  pause(): void;
  resume(): Promise<void>;
  prepareSwitch?(): Promise<boolean> | undefined;
  cancelSwitch?(): void;
  fadeAndStop?(): Promise<void>;
}

const WORD_SWITCH_FADE_MS = 35;

function resolveRuntimeLocale(): SupportedLocale {
  const cookieLocale = readLocaleCookie();
  if (cookieLocale) return cookieLocale;
  if (typeof document !== "undefined") {
    return normalizeLocale(document.documentElement?.lang) ?? DEFAULT_LOCALE;
  }
  return DEFAULT_LOCALE;
}

function tSpeechPlayback(key: string): string {
  const locale = resolveRuntimeLocale();
  const activeMessages: MessagesDictionary =
    getCachedLocaleMessages(locale) ?? viMessages;
  return translateMessage(activeMessages, viMessages, locale, key);
}

function stopped(): Error {
  return new DOMException("Audio playback was stopped.", "AbortError");
}

function unavailable(): Error {
  return new Error(tSpeechPlayback("speech.playback.unavailable"));
}

function isAbort(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

function getLockedVoiceUnavailableNotice(): string {
  return tSpeechPlayback("speech.playback.lockedVoiceUnavailableNotice");
}

function getServerFallbackVoiceNotice(): string {
  return tSpeechPlayback("speech.playback.serverFallbackNotice");
}

function getAndroidNativeFallbackVoiceNotice(): string {
  return tSpeechPlayback("speech.playback.androidNativeFallbackNotice");
}

function isNotAllowedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "NotAllowedError"
  );
}

function canReuseUnlockedMobileAudio(): boolean {
  if (typeof window === "undefined") return false;
  const isMobileRuntime =
    isAndroidNativeSpeechAvailable() ||
    (typeof navigator !== "undefined" &&
      /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent ?? ""));
  if (!isMobileRuntime) return false;
  if (typeof Audio !== "function") return false;
  try {
    return Function.prototype.toString.call(Audio).includes("[native code]");
  } catch {
    return false;
  }
}

const AUTOPLAY_BLOCKED_NOTICE =
  "Trình duyệt đang chờ bé chạm nút Nghe lại để bật âm thanh.";
const CATALOG_TTS_CACHE_NAME = "viread-catalog-tts-v1";
const FIRST_AUDIO_TIMEOUT_MS = 1_800;
const MANUAL_PHONICS_TIMEOUT_MS = 4_000;
const FALLBACK_VOICE_SETUP_MS = 12_000;

function canUseGoogleTtsFallback(): boolean {
  const policy = getVoicePolicyPreferences();
  return (
    policy.providerMode === "local_with_google_fallback" &&
    policy.allowGoogleTtsFallback
  );
}

function isAuthOrValidationError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: unknown }).status;
  return status === 401 || status === 403 || status === 422;
}

function isLocalVoiceUnconfiguredError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as {
    code?: unknown;
    providerCode?: unknown;
    provider_code?: unknown;
    message?: unknown;
  };
  const combined = `${String(rec.code ?? "")} ${String(rec.providerCode ?? "")} ${String(rec.provider_code ?? "")} ${String(rec.message ?? "")}`;
  return combined.includes("LOCAL_VOICE_UNCONFIGURED");
}

function isLocalVoiceOutageError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (isLocalVoiceUnconfiguredError(error)) return true;
  const rec = error as {
    code?: unknown;
    providerCode?: unknown;
    provider_code?: unknown;
    message?: unknown;
  };
  const combined = `${String(rec.code ?? "")} ${String(rec.providerCode ?? "")} ${String(rec.provider_code ?? "")} ${error instanceof Error ? error.message : String(rec.message ?? "")}`;
  return /LOCAL_VOICE_UNCONFIGURED|LOCAL_VOICE_UNAVAILABLE|LOCAL_TTS_UNAVAILABLE|LOCAL_TTS_TIMEOUT|LOCAL_VOICE_TIMEOUT/i.test(
    combined,
  );
}

function recordIfLocalUnconfiguredError(error: unknown): boolean {
  if (!isLocalVoiceUnconfiguredError(error)) return false;
  markHostedLocalUnconfigured();
  return true;
}

function isLocalVoiceUnconfiguredHealth(): boolean {
  const health = getVoiceEngineHealthForRouting();
  return (
    isPermanentlyHostedLocalUnconfigured(health) ||
    health?.local.tts_error_code === "LOCAL_VOICE_UNCONFIGURED"
  );
}

function isLocalVoiceUnavailableHealth(): boolean {
  const health = getVoiceEngineHealthForRouting();
  if (!health) return false;
  return (
    isLocalVoiceConfirmedUnavailable(health) ||
    health.local.tts_error_code === "LOCAL_VOICE_UNAVAILABLE" ||
    health.local.tts_error_code === "LOCAL_VOICE_TIMEOUT" ||
    health.local.tts_error_code === "LOCAL_TTS_UNAVAILABLE" ||
    (!health.local.available && !health.local.tts_ready)
  );
}

function resolveVoicePreviewTimeoutMs(): number {
  return isLocalVoiceUnconfiguredHealth() || isLocalVoiceUnavailableHealth()
    ? 4_500
    : 12_000;
}

/**
 * Dynamic/uncached practice prompts (e.g. interpolated per-word prompts, private
 * book cues, or plain non-catalog prompts without explicit cache targets) are
 * never served from backend precomputed catalog/coaching cache and can fast-skip
 * dead backend TTS when device fallback is allowed by policy.
 */
function isDynamicUncachedPrompt(
  spokenText: string,
  options: SpeechPlayOptions,
): boolean {
  if (options.precomputedAudioUrl) return false;
  if (options.cacheScope === "PRIVATE" || options.isPrivateBook === true) {
    return true;
  }
  if (
    !options.wordSample &&
    !options.bookId &&
    !options.pageId &&
    !options.pageRevisionId &&
    !options.coaching &&
    options.cacheScope !== "CATALOG" &&
    options.cacheScope !== "COACHING"
  ) {
    return true;
  }
  if (
    options.coaching &&
    !options.wordSample &&
    /(?:hãy đọc từ|đọc lại từ|đọc theo nhé:|đọc thử từ|luyện từ)/i.test(
      spokenText,
    )
  ) {
    return true;
  }
  return false;
}

function hasWasmVietnameseTts(): boolean {
  return detectBrowserWasmTtsSupport().supported;
}

function isElevenLabsLiveTtsUsable(
  health: VoiceEngineHealthSnapshot | null,
  voice?: ResolvedOperationVoice,
): boolean {
  if (!health?.elevenlabs?.tts_configured || health.elevenlabs.tts_cooldown) {
    return false;
  }
  // Enforce strict offline `local_only` policy across BOTH Web & Android APK:
  // only route to ElevenLabs when cloud fallback is explicitly permitted.
  if (!canUseGoogleTtsFallback()) {
    return false;
  }
  if (voice) {
    const gender = resolveVoiceGender(
      voice.requestedVoiceId ?? voice.cacheVoiceId,
    );
    if (gender === "male" && health.elevenlabs.male_tts_configured !== true) {
      return false;
    }
  }
  return true;
}

function hasPermittedCloudServerTts(
  health: VoiceEngineHealthSnapshot | null,
  voice?: ResolvedOperationVoice,
): boolean {
  if (isElevenLabsLiveTtsUsable(health, voice)) {
    return true;
  }
  if (
    canUseGoogleTtsFallback() &&
    health?.google.tts_configured &&
    !health.google.tts_cooldown
  ) {
    return true;
  }
  return false;
}

function isHostedNoLiveServerTts(
  error?: unknown,
  voice?: ResolvedOperationVoice,
): boolean {
  const errUnconfigured = recordIfLocalUnconfiguredError(error);
  const unconfigured = errUnconfigured || isLocalVoiceUnconfiguredHealth();
  if (!unconfigured) return false;
  const health =
    getVoiceEngineHealthForRouting() ?? getCachedVoiceEngineHealth();
  return !hasPermittedCloudServerTts(health, voice);
}

function isNoLiveServerTtsAvailable(
  error?: unknown,
  voice?: ResolvedOperationVoice,
): boolean {
  recordIfLocalUnconfiguredError(error);
  const localOutage =
    isLocalVoiceUnconfiguredHealth() ||
    isLocalVoiceUnavailableHealth() ||
    isLocalVoiceOutageError(error);
  if (!localOutage) return false;
  const health =
    getVoiceEngineHealthForRouting() ?? getCachedVoiceEngineHealth();
  return !hasPermittedCloudServerTts(health, voice);
}

function isNoLiveServerTtsKnown(voice?: ResolvedOperationVoice): boolean {
  const health = getVoiceEngineHealthForRouting();
  if (!health) return isPermanentlyHostedLocalUnconfigured(null);
  if (health.local.available && health.local.tts_ready) {
    return false;
  }
  if (isElevenLabsLiveTtsUsable(health, voice)) {
    return false;
  }
  if (
    canUseGoogleTtsFallback() &&
    health.google.tts_configured &&
    !health.google.tts_cooldown
  ) {
    return false;
  }
  return true;
}

function isTransientBusyTtsError(err: unknown): boolean {
  if (!err) return false;
  const rec = typeof err === "object" ? (err as Record<string, unknown>) : {};
  const status = typeof rec.status === "number" ? rec.status : NaN;
  const combined = `${String(rec.code ?? "")} ${String(rec.providerCode ?? "")} ${String(rec.provider_code ?? "")} ${err instanceof Error ? err.message : String(err)}`;
  if (status === 409 && !/SESSION_VOICE_LOCKED/i.test(combined)) {
    return true;
  }
  return /VOICE_WORKER_BUSY|LOCAL_VOICE_BUSY|LOCAL_TTS_BUSY|LOCAL_STT_BUSY/i.test(
    combined,
  );
}

function isTechnicalServerOutage(err: unknown): boolean {
  if (!err || isAbort(err) || isTransientBusyTtsError(err)) return false;
  if (isLocalVoiceUnconfiguredError(err)) return true;
  if (err instanceof TypeError) return true;
  if (
    typeof err === "object" &&
    "name" in err &&
    (err as { name?: unknown }).name === "TimeoutError"
  ) {
    return true;
  }
  const rec = typeof err === "object" ? (err as Record<string, unknown>) : {};
  const hasNumericStatus = typeof rec.status === "number";
  const status = hasNumericStatus ? (rec.status as number) : NaN;
  if (status === 401 || status === 403 || status === 422) {
    return false;
  }
  if ((hasNumericStatus && status === 0) || status === 429 || status >= 500) {
    return true;
  }
  const code = typeof rec.code === "string" ? rec.code : "";
  const providerCode =
    typeof rec.provider_code === "string"
      ? rec.provider_code
      : typeof rec.providerCode === "string"
        ? rec.providerCode
        : "";
  if (
    code === "TTS_UNAVAILABLE" ||
    code === "NETWORK_ERROR" ||
    /LOCAL_TTS_UNAVAILABLE|LOCAL_TTS_TIMEOUT|TTS_TIMEOUT|GOOGLE_TTS_UNAVAILABLE|GOOGLE_TTS_TIMEOUT|TTS_QUOTA_EXCEEDED/i.test(
      providerCode,
    )
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /500|502|503|504|429|timeout|network|failed to fetch|unavailable|offline|econnrefused/i.test(
    msg,
  );
}

const BUNDLED_PREVIEW_GREETING_RE =
  /^chào con,\s*hôm nay (?:cô|thầy) trò mình cùng đọc sách bài hai mươi mốt bông hoa nhé\.?$/iu;

function hasPlayedServerVoice(voice?: ResolvedOperationVoice): boolean {
  return Boolean(
    voice?.sessionId &&
    !voice.bypassSessionLock &&
    hasSessionServerAudioServedKey(`${voice.sessionId}::${voice.cacheVoiceId}`),
  );
}

function canUseAllowedDeviceFallbackTts(
  voiceOrOp?: Operation | ResolvedOperationVoice,
  error?: unknown,
): boolean {
  recordIfLocalUnconfiguredError(error);
  // Scanned pages can have no session ID. The current turn still owns its voice.
  if (
    voiceOrOp &&
    "started" in voiceOrOp &&
    voiceOrOp.started &&
    !voiceOrOp.deviceTransport
  )
    return false;
  // A session that has played a recorded voice stays on that voice.
  // A device engine can claim the session before the first playback.
  const voice = voiceOrOp && "voice" in voiceOrOp ? voiceOrOp.voice : voiceOrOp;
  if (voice?.provider === "google" || hasPlayedServerVoice(voice)) return false;
  if (
    getVoicePolicyPreferences().providerMode === "local_only" &&
    (isAndroidNativeSpeechAvailable() ||
      (hasWasmVietnameseTts() &&
        getBrowserWasmTtsClient().isReady(
          resolveVoiceGender(voice?.requestedVoiceId),
        )))
  ) {
    return true;
  }
  const isSessionLocked = voice?.bypassSessionLock
    ? false
    : Boolean(voice?.sessionId ?? getActiveSessionVoiceLock());
  const optedInUnconfiguredFallback =
    canUseGoogleTtsFallback() &&
    (isTechnicalServerOutage(error) ||
      isLocalVoiceUnconfiguredHealth() ||
      isLocalVoiceUnavailableHealth());

  const wasmAvailable = hasWasmVietnameseTts();
  const androidAvailable = isAndroidNativeSpeechAvailable();
  if (!wasmAvailable && !androidAvailable) return false;
  const sessionKey =
    voice && !voice.bypassSessionLock && voice.sessionId
      ? `${voice.sessionId}::${voice.cacheVoiceId}`
      : null;
  const alreadyPinnedDevice = sessionKey
    ? getSessionDeviceTransport(sessionKey)
    : null;
  const hostedOnDeviceFallback = isHostedNoLiveServerTts(error, voice);
  const wasmBusyFallback =
    wasmAvailable && !androidAvailable && isTransientBusyTtsError(error);
  const offlineWasmOutageFallback =
    isNoLiveServerTtsAvailable(error, voice) ||
    isTechnicalServerOutage(error) ||
    wasmBusyFallback ||
    alreadyPinnedDevice === "wasm_tts" ||
    isNoLiveServerTtsKnown(voice);

  if (
    isSessionLocked &&
    !optedInUnconfiguredFallback &&
    !hostedOnDeviceFallback &&
    !offlineWasmOutageFallback
  ) {
    return false;
  }
  if (androidAvailable) {
    return true;
  }
  if (offlineWasmOutageFallback) {
    return true;
  }
  if (hostedOnDeviceFallback) return wasmAvailable;
  const policy = getVoicePolicyPreferences();
  if (policy.providerMode === "local_only") {
    return false;
  }
  return canUseGoogleTtsFallback() && wasmAvailable;
}

function isHostedOriginNow(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(window.location?.hostname) &&
    window.location.hostname !== "localhost" &&
    window.location.hostname !== "127.0.0.1"
  );
}

const WASM_TIMBRE_MATCHED_VOICE_IDS = new Set<string>([
  "local_north_truc_ly",
  "local_north_thien_minh",
]);

/**
 * Browser WASM Sherpa models currently only ship Northern female (`truc_ly`)
 * and Northern male (`thien_minh`) timbres. Central, Southern, and Ngoc Linh
 * voices must stay eligible for Tier-1 precomputed and backend VieNeu cache hits
 * whenever online.
 */
export function doesWasmMatchRequestedVoiceTimbre(
  voiceId: string | null | undefined,
): boolean {
  const clean = voiceId?.trim();
  if (!clean) return true;
  return WASM_TIMBRE_MATCHED_VOICE_IDS.has(clean);
}

function shouldSkipBackendTtsForVoice(
  voice: ResolvedOperationVoice,
  hasBackendCacheTarget = false,
  routingOptions?: {
    readonly isPrivateBook?: boolean;
    readonly isPhonics?: boolean;
    readonly targetKind?: SessionLocalUnconfiguredTargetKind;
  },
): boolean {
  if (voice.provider !== "local" || hasPlayedServerVoice(voice)) return false;
  const health =
    getVoiceEngineHealthForRouting() ?? getCachedVoiceEngineHealth();
  const permanentlyUnconfigured = isPermanentlyHostedLocalUnconfigured();
  const localTtsReady = health?.local.available && health.local.tts_ready;
  if (
    !hasBackendCacheTarget &&
    (permanentlyUnconfigured || (health && !localTtsReady)) &&
    !hasPermittedCloudServerTts(health, voice)
  ) {
    return true;
  }
  // Offline policy prefers a ready, compatible on-device model. Regional
  // voices without a matching bundled model can still use the local worker;
  // this does not enable any Google/paid cloud fallback.
  if (
    getVoicePolicyPreferences().providerMode === "local_only" &&
    (isAndroidNativeSpeechAvailable() ||
      (doesWasmMatchRequestedVoiceTimbre(voice.requestedVoiceId) &&
        hasWasmVietnameseTts() &&
        getBrowserWasmTtsClient().isReady(
          resolveVoiceGender(voice.requestedVoiceId),
        )))
  ) {
    return true;
  }
  if (!canUseAllowedDeviceFallbackTts(voice)) {
    return false;
  }
  const requestedVoiceId = voice.requestedVoiceId ?? voice.cacheVoiceId;
  const requestedGender = resolveVoiceGender(requestedVoiceId);
  const wasmTimbreMatches = doesWasmMatchRequestedVoiceTimbre(requestedVoiceId);
  const online = getBrowserOnlineStatus();
  const canWasmSkipForTimbre = wasmTimbreMatches || !online;
  const wasmReadyForGender =
    !isAndroidNativeSpeechAvailable() &&
    hasWasmVietnameseTts() &&
    getBrowserWasmTtsClient().isReady(requestedGender);
  const recordedUncachedMiss =
    Boolean(routingOptions?.targetKind) &&
    !hasBackendCacheTarget &&
    !canUseGoogleTtsFallback() &&
    !(health?.local.available && health.local.tts_ready) &&
    hasSessionLocalVoiceUnconfiguredMiss(
      requestedVoiceId,
      routingOptions!.targetKind!,
    );
  if (!health && !permanentlyUnconfigured) {
    if (recordedUncachedMiss) {
      return true;
    }
    if (
      isHostedOriginNow() &&
      wasmReadyForGender &&
      canWasmSkipForTimbre &&
      !canUseGoogleTtsFallback()
    ) {
      void fetchVoiceEngineHealth().catch(() => null);
      return true;
    }
    return false;
  }
  if (isElevenLabsLiveTtsUsable(health, voice)) {
    return false;
  }
  const googleUsable =
    canUseGoogleTtsFallback() &&
    Boolean(health?.google.tts_configured) &&
    !Boolean(health?.google.tts_cooldown);
  const noLiveServerTts =
    (!health?.local.available || !health?.local.tts_ready) && !googleUsable;
  if (!noLiveServerTts) return false;
  if (hasBackendCacheTarget) {
    // Once on-device WASM TTS is already warm for the exact matching Northern
    // timbre (or offline) and no live server engine exists, skip Render HTTP
    // completely. For Central/Southern/Ngoc Linh voices online, preserve Tier-1
    // precomputed and CATALOG/COACHING backend VieNeu cache hits.
    if (!isAndroidNativeSpeechAvailable() && hasWasmVietnameseTts()) {
      if (
        ((wasmReadyForGender || permanentlyUnconfigured) &&
          canWasmSkipForTimbre) ||
        routingOptions?.isPrivateBook
      ) {
        return true;
      }
      if (
        routingOptions?.isPhonics &&
        (routingOptions.isPrivateBook ||
          (permanentlyUnconfigured && canWasmSkipForTimbre))
      ) {
        return true;
      }
    }
    return false;
  }
  return true;
}

function shouldRouteOperationToDeviceTts(
  operation: Operation,
  hasBackendCacheTarget = false,
  routingOptions?: {
    readonly isPrivateBook?: boolean;
    readonly isPhonics?: boolean;
    readonly targetKind?: SessionLocalUnconfiguredTargetKind;
  },
): boolean {
  return shouldSkipBackendTtsForVoice(
    operation.voice,
    hasBackendCacheTarget,
    routingOptions,
  );
}

function isCacheablePublicCatalogTtsUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(
      trimmed,
      typeof window !== "undefined"
        ? window.location.origin
        : "https://viread.local",
    );
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    // Strict privacy boundary: NEVER cache signed/private URLs carrying tokens.
    if (
      parsed.searchParams.has("token") ||
      parsed.searchParams.has("sig") ||
      parsed.pathname.includes("viread-private-books")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function fetchPrecomputedCatalogAudio(
  url: string,
  signal: AbortSignal,
): Promise<Blob | null> {
  if (!isCacheablePublicCatalogTtsUrl(url) || typeof fetch !== "function") {
    return null;
  }
  const cacheStorage =
    typeof caches !== "undefined" && typeof caches.open === "function"
      ? caches
      : null;

  let cache: Cache | null = null;
  if (cacheStorage) {
    try {
      cache = await cacheStorage.open(CATALOG_TTS_CACHE_NAME);
      const cached = await cache.match(url);
      if (cached && cached.ok) {
        const cachedBlob = await cached.blob();
        if (cachedBlob.size > 0) {
          return cachedBlob;
        }
      }
    } catch {
      cache = null;
    }
  }

  try {
    const response = await fetch(url, {
      method: "GET",
      credentials: "omit",
      signal,
    });
    if (!response.ok) return null;
    const contentType = (
      response.headers.get("content-type") ?? ""
    ).toLowerCase();
    const looksAudio =
      contentType.startsWith("audio/") ||
      /\.(mp3|ogg|wav|m4a)(\?|$)/i.test(url);
    if (!looksAudio) return null;
    if (cache) {
      try {
        await cache.put(url, response.clone());
      } catch {
        // Ignore Cache Storage quota errors
      }
    }
    const blob = await response.blob();
    if (!blob.size) return null;
    if (!blob.type) {
      return new Blob([blob], { type: "audio/mpeg" });
    }
    return blob;
  } catch (error) {
    if (isAbort(error)) throw error;
    return null;
  }
}

function shouldRetryBackendWithGoogleTts(
  operation: Operation,
  error?: unknown,
): boolean {
  if (operation.started) return false;
  // Block explicit mid-session google_* retry on locked local worker outages
  // unless parent opted in and the local worker is unconfigured.
  const isSessionLocked = Boolean(
    operation.voice.sessionId ?? getActiveSessionVoiceLock(),
  );
  if (
    isSessionLocked &&
    !(isLocalVoiceUnconfiguredError(error) || isLocalVoiceUnconfiguredHealth())
  ) {
    return false;
  }
  if (!canUseGoogleTtsFallback() || operation.voice.provider !== "local") {
    return false;
  }
  const health = getVoiceEngineHealthForRouting();
  if (!health) return true;
  return health.google.tts_configured && !health.google.tts_cooldown;
}

const MAX_SHARED_WASM_PHONICS_LESSONS = 48;
const MAX_SHARED_BACKEND_PHONICS_LESSONS = 32;

interface SharedWasmPhonicsStepBlob {
  readonly stepIndex: number;
  readonly blob: Blob;
  readonly durationSeconds: number;
  readonly unitStarts?: readonly number[];
}

interface SharedWasmPhonicsStepsEntry {
  readonly steps: Array<SharedWasmPhonicsStepBlob | undefined>;
  complete: boolean;
}

interface WasmPhonicsStreamClientLike {
  synthesizePhonicsStream?(
    steps: readonly {
      readonly index: number;
      readonly kind?: string;
      readonly spokenText: string;
      readonly pauseAfterMs: number;
    }[],
    options: {
      readonly unitCacheScope?: string | null;
      readonly gender?: VoiceGender;
      readonly region?: VoiceRegion;
      readonly speed?: number;
      readonly signal?: AbortSignal;
      readonly stepTimeoutMs?: number;
      readonly initTimeoutMs?: number;
      readonly priority?: "high" | "low";
      readonly onStepReady: (step: BrowserWasmPhonicsStepEvent) => void;
    },
  ): Promise<void>;
}

const SHARED_WASM_PHONICS_STEPS_CACHE = new Map<
  string,
  SharedWasmPhonicsStepsEntry
>();
const SHARED_BACKEND_PHONICS_CACHE = new Map<
  string,
  SynthesizedPhonicsSpeech
>();
const SHARED_IN_FLIGHT_PHONICS_PREFETCH = new Map<string, Promise<void>>();
const SHARED_IN_FLIGHT_PHONICS_CONTROLLERS = new Map<string, AbortController>();
const pendingBackendPhonics = new Map<
  string,
  {
    task: Promise<void>;
    transferTo: (signal: AbortSignal) => void;
    cancel: () => void;
  }
>();

function abortAllInFlightWasmPhonicsPrefetches(): void {
  for (const [key, ctrl] of SHARED_IN_FLIGHT_PHONICS_CONTROLLERS.entries()) {
    ctrl.abort();
    SHARED_IN_FLIGHT_PHONICS_CONTROLLERS.delete(key);
  }
}

function mergeMono16BitWavBuffers(
  bufA: ArrayBuffer,
  bufB: ArrayBuffer,
  sampleRate = 22050,
): { readonly wavBuffer: ArrayBuffer; readonly durationSeconds: number } {
  if (bufA.byteLength < 44 || bufB.byteLength < 44) {
    const fallback = bufB.byteLength >= 44 ? bufB : bufA;
    return {
      wavBuffer: fallback,
      durationSeconds: Math.max(0.1, (fallback.byteLength - 44) / 44100),
    };
  }
  const sr = sampleRate > 0 ? sampleRate : 22050;
  const pcmA = new Uint8Array(bufA, 44);
  const pcmB = new Uint8Array(bufB, 44);
  const dataBytes = pcmA.byteLength + pcmB.byteLength;
  const out = new ArrayBuffer(44 + dataBytes);
  const outBytes = new Uint8Array(out);
  outBytes.set(new Uint8Array(bufA, 0, 44), 0);
  const view = new DataView(out);
  view.setUint32(4, 36 + dataBytes, true);
  view.setUint32(40, dataBytes, true);
  outBytes.set(pcmA, 44);
  outBytes.set(pcmB, 44 + pcmA.byteLength);
  return {
    wavBuffer: out,
    durationSeconds: Number((dataBytes / (sr * 2)).toFixed(3)),
  };
}
const MAX_SHARED_WASM_CLAUSES = 48;
const SHARED_WASM_CLAUSE_CACHE = new Map<
  string,
  {
    readonly audio: Blob;
    readonly durationSeconds: number;
  }
>();

const MAX_PHONICS_STEP_PAUSE_MS = 130;

function clampPhonicsStepPauseMs(pauseAfterMs: number): number {
  if (!Number.isFinite(pauseAfterMs)) return 0;
  return Math.min(MAX_PHONICS_STEP_PAUSE_MS, Math.max(0, pauseAfterMs));
}

function trackPhonicsUnit(
  options: PhonicsPlayOptions,
  step: PhonicsLessonStep,
  unitStarts?: readonly number[],
  unitOffset = 0,
): (time: number) => void {
  let emitted = -1;
  return (time) => {
    if (!unitStarts || !options.onUnitChange) return;
    const unit = unitStarts.findLastIndex((start) => time >= start);
    if (unit >= 0 && unit !== emitted) {
      emitted = unit;
      options.onUnitChange(step.index, unit + unitOffset);
    }
  };
}

function getSharedWasmClause(key: string): {
  readonly audio: Blob;
  readonly durationSeconds: number;
} | null {
  const entry = SHARED_WASM_CLAUSE_CACHE.get(key);
  if (!entry) return null;
  SHARED_WASM_CLAUSE_CACHE.delete(key);
  SHARED_WASM_CLAUSE_CACHE.set(key, entry);
  return entry;
}

function setSharedWasmClause(
  key: string,
  entry: { readonly audio: Blob; readonly durationSeconds: number },
): void {
  if (entry.audio.size > 2 * 1024 * 1024) return;
  SHARED_WASM_CLAUSE_CACHE.delete(key);
  SHARED_WASM_CLAUSE_CACHE.set(key, entry);
  while (SHARED_WASM_CLAUSE_CACHE.size > MAX_SHARED_WASM_CLAUSES) {
    const oldestKey = SHARED_WASM_CLAUSE_CACHE.keys().next().value;
    if (oldestKey === undefined) break;
    SHARED_WASM_CLAUSE_CACHE.delete(oldestKey);
  }
}

function shortAudioKey(
  voice: ResolvedOperationVoice,
  text: string,
  wordSample: boolean | "phonicsStep",
): string {
  return JSON.stringify([
    voice.provider,
    voice.cacheVoiceId,
    voice.modelVersion,
    voice.speed,
    text,
    wordSample,
    voice.contentKey,
  ]);
}

function timedAudioKey(
  voice: ResolvedOperationVoice,
  words: readonly string[],
): string {
  return JSON.stringify([
    voice.provider,
    voice.cacheVoiceId,
    voice.modelVersion,
    voice.speed,
    words,
    voice.contentKey,
  ]);
}

function wasmAudioKey(
  voice: ResolvedOperationVoice,
  gender: VoiceGender,
  text: string,
  mode: boolean | "phonicsStep",
): string {
  return JSON.stringify([
    "wasm_tts",
    gender,
    voice.region,
    voice.speed,
    text,
    mode,
    voice.contentKey,
    voice.cacheVoiceId,
    SHERPA_WASM_TTS_MODEL_IDS[gender],
  ]);
}

function phonicsUnitScope(voice: ResolvedOperationVoice): string {
  return JSON.stringify([
    voice.contentKey,
    voice.cacheVoiceId,
    voice.modelVersion,
  ]);
}

function buildWasmPhonicsStepsCacheKey(
  gender: VoiceGender,
  voice: ResolvedOperationVoice,
  steps: readonly PhonicsLessonStep[],
): string {
  return JSON.stringify([
    "wasm_phonics_steps_v5",
    gender,
    voice.region,
    voice.speed,
    voice.contentKey,
    voice.cacheVoiceId,
    SHERPA_WASM_TTS_MODEL_IDS[gender],
    steps.map((s) => [
      s.id,
      s.kind,
      s.spokenText.normalize("NFC"),
      s.pauseAfterMs,
    ]),
  ]);
}

function buildBackendPhonicsCacheKey(
  voice: ResolvedOperationVoice,
  steps: readonly PhonicsLessonStep[],
): string {
  return JSON.stringify([
    voice.provider,
    voice.cacheVoiceId,
    voice.modelVersion,
    voice.speed,
    voice.contentKey,
    steps.map((s) => [
      s.id,
      s.spokenText.normalize("NFC"),
      backendPhonicsPauseMs(s),
    ]),
  ]);
}

function backendPhonicsPauseMs(step: PhonicsLessonStep): number {
  return Math.max(80, clampPhonicsStepPauseMs(step.pauseAfterMs));
}

function getSharedWasmPhonicsEntry(
  key: string,
): SharedWasmPhonicsStepsEntry | null {
  const entry = SHARED_WASM_PHONICS_STEPS_CACHE.get(key);
  if (!entry) return null;
  SHARED_WASM_PHONICS_STEPS_CACHE.delete(key);
  SHARED_WASM_PHONICS_STEPS_CACHE.set(key, entry);
  return entry;
}

function hasEveryPhonicsStep(
  steps: readonly (SharedWasmPhonicsStepBlob | undefined)[],
  total: number,
): steps is readonly SharedWasmPhonicsStepBlob[] {
  if (!total || steps.length !== total) return false;
  // Array.every skips sparse slots after an interrupted prefetch.
  for (let i = 0; i < total; i++) {
    if (!steps[i]) return false;
  }
  return true;
}

function upsertSharedWasmPhonicsStep(
  key: string,
  totalSteps: number,
  sequenceIndex: number,
  step: SharedWasmPhonicsStepBlob,
): SharedWasmPhonicsStepsEntry {
  let entry = SHARED_WASM_PHONICS_STEPS_CACHE.get(key);
  if (!entry || entry.steps.length !== totalSteps) {
    entry = {
      steps: new Array<SharedWasmPhonicsStepBlob | undefined>(totalSteps).fill(
        undefined,
      ),
      complete: false,
    };
  } else {
    SHARED_WASM_PHONICS_STEPS_CACHE.delete(key);
  }
  if (sequenceIndex >= 0 && sequenceIndex < totalSteps) {
    entry.steps[sequenceIndex] = step;
  }
  entry.complete = hasEveryPhonicsStep(entry.steps, totalSteps);
  SHARED_WASM_PHONICS_STEPS_CACHE.set(key, entry);
  while (
    SHARED_WASM_PHONICS_STEPS_CACHE.size > MAX_SHARED_WASM_PHONICS_LESSONS
  ) {
    const oldestKey = SHARED_WASM_PHONICS_STEPS_CACHE.keys().next().value;
    if (oldestKey === undefined) break;
    SHARED_WASM_PHONICS_STEPS_CACHE.delete(oldestKey);
  }
  return entry;
}

function getSharedBackendPhonics(
  key: string,
): SynthesizedPhonicsSpeech | undefined {
  const entry = SHARED_BACKEND_PHONICS_CACHE.get(key);
  if (!entry) return undefined;
  SHARED_BACKEND_PHONICS_CACHE.delete(key);
  SHARED_BACKEND_PHONICS_CACHE.set(key, entry);
  return entry;
}

function setSharedBackendPhonics(
  key: string,
  speech: SynthesizedPhonicsSpeech,
): void {
  if (speech.audio.size > 6 * 1024 * 1024) return;
  SHARED_BACKEND_PHONICS_CACHE.delete(key);
  SHARED_BACKEND_PHONICS_CACHE.set(key, speech);
  while (
    SHARED_BACKEND_PHONICS_CACHE.size > MAX_SHARED_BACKEND_PHONICS_LESSONS
  ) {
    const oldestKey = SHARED_BACKEND_PHONICS_CACHE.keys().next().value;
    if (oldestKey === undefined) break;
    SHARED_BACKEND_PHONICS_CACHE.delete(oldestKey);
  }
}

function deleteSharedBackendPhonics(key: string): void {
  SHARED_BACKEND_PHONICS_CACHE.delete(key);
}

export function resetSharedPhonicsCachesForTests(): void {
  abortAllInFlightWasmPhonicsPrefetches();
  for (const pending of pendingBackendPhonics.values()) pending.cancel();
  pendingBackendPhonics.clear();
  SHARED_WASM_PHONICS_STEPS_CACHE.clear();
  SHARED_BACKEND_PHONICS_CACHE.clear();
  SHARED_IN_FLIGHT_PHONICS_PREFETCH.clear();
  SHARED_WASM_CLAUSE_CACHE.clear();
}

registerVoiceCacheInvalidator(resetSharedPhonicsCachesForTests);
subscribeSpeechOwnerChange(() => activeGuidancePlayback?.stop());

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
  contentKey: string,
  speedLimit = Infinity,
  speedScale = 1,
  bypassSessionLock = false,
  utteranceKind?: string,
  deviceTeacher = false,
): ResolvedOperationVoice {
  const rawActiveLock = bypassSessionLock ? null : getActiveSessionVoiceLock();
  const prefs = getSpeechPreferences();
  const prefsUpdatedAt = getGlobalVoiceSelectionUpdatedAt();
  const policy = getVoicePolicyPreferences();
  const lockTimestampMs = rawActiveLock
    ? Date.parse(rawActiveLock.lockedAt)
    : 0;
  const prefsNewerThanLock =
    Boolean(rawActiveLock) &&
    prefsUpdatedAt > 0 &&
    Number.isFinite(lockTimestampMs) &&
    prefsUpdatedAt > lockTimestampMs;
  const activeLock = deviceTeacher || prefsNewerThanLock ? null : rawActiveLock;

  const baseSpeed = activeLock ? activeLock.speed : prefs.speed;
  const limited = Math.min(baseSpeed, speedLimit);
  const scaled = speedScale === 1 ? limited : limited * speedScale;
  const effectiveSpeed = clampSpeed(scaled);

  if (activeLock) {
    return {
      contentKey,
      sessionId: activeLock.sessionId,
      bypassSessionLock: false,
      utteranceKind,
      provider: activeLock.provider,
      requestedVoiceId: activeLock.voiceId,
      cacheVoiceId: activeLock.voiceId,
      region: activeLock.region,
      modelVersion: activeLock.modelVersion,
      speed: effectiveSpeed,
    };
  }

  const requestedVoiceId =
    prefs.voiceId ??
    getDefaultVoiceIdForRegionAndGender(
      policy.region,
      getSpeechPreferencesMeta().gender,
    ) ??
    REGION_DEFAULT_VOICE_ID[policy.region] ??
    DEFAULT_LOCAL_VOICE_ID;
  const cacheVoiceId = requestedVoiceId;
  const provider = inferProviderFromVoiceId(cacheVoiceId);
  const region = inferRegionFromVoiceId(cacheVoiceId, policy.region);
  const modelVersion = inferModelVersionForVoiceId(
    cacheVoiceId,
    policy.modelVersion,
  );

  const voice = {
    contentKey,
    sessionId:
      rawActiveLock && !bypassSessionLock ? rawActiveLock.sessionId : null,
    bypassSessionLock,
    utteranceKind,
    provider,
    requestedVoiceId,
    cacheVoiceId,
    region,
    modelVersion,
    speed: effectiveSpeed,
  };
  return deviceTeacher ? resolveDeviceTeacherProfile(voice) : voice;
}

export function computeEffectivePlaybackRate(
  requestedSpeed: number,
  cachedSpeed: number | null | undefined,
): number {
  if (
    typeof cachedSpeed !== "number" ||
    !Number.isFinite(cachedSpeed) ||
    cachedSpeed <= 0
  ) {
    return 1;
  }
  if (Math.abs(requestedSpeed - cachedSpeed) <= 0.01) {
    return 1;
  }
  return Math.min(2.0, Math.max(0.5, requestedSpeed / cachedSpeed));
}

export function inferPrecomputedCatalogUrlSpeed(
  rawUrl: string | null | undefined,
): number | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(
      rawUrl.trim(),
      typeof window !== "undefined"
        ? window.location.origin
        : "https://viread.local",
    );
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length < 2) return null;
    const speedSegment = segments[segments.length - 2];
    if (!/^\d\.\d{1,2}$/.test(speedSegment)) return null;
    const parsedSpeed = Number(speedSegment);
    if (
      !Number.isFinite(parsedSpeed) ||
      parsedSpeed < 0.5 ||
      parsedSpeed > 2.0
    ) {
      return null;
    }
    return parsedSpeed;
  } catch {
    return null;
  }
}

function findActivePhonicsStepIndex(
  timings: readonly PhonicsStepTiming[],
  currentTime: number,
): number {
  for (let i = timings.length - 1; i >= 0; i -= 1) {
    if (currentTime >= timings[i].start) {
      return timings[i].index;
    }
  }
  return -1;
}

function buildProportionalWordTimings(
  words: readonly string[],
  durationSeconds: number,
  wordOffset = 0,
): WordTiming[] {
  if (!words.length) return [];
  const totalSec = Math.max(0.25, durationSeconds);
  const weights = words.map(
    (w) => Math.max(2, w.replace(/[^\p{L}\p{N}]/gu, "").length) + 1,
  );
  const sumWeights = weights.reduce((acc, n) => acc + n, 0) || words.length;
  let cursor = 0;
  return words.map((word, idx) => {
    const share = (weights[idx] / sumWeights) * totalSec;
    const start = cursor;
    const end =
      idx === words.length - 1 ? totalSec : Math.min(totalSec, start + share);
    cursor = end;
    return {
      start: Number(start.toFixed(3)),
      end: Number(end.toFixed(3)),
      index: wordOffset + idx,
    };
  });
}

interface WasmStreamingClause {
  readonly text: string;
  readonly words?: readonly string[];
  readonly wordStartIndex: number;
  readonly pauseAfterMs?: number;
}

function inferInterClausePauseMs(clauseText: string): number {
  const trimmed = clauseText.trim();
  if (!trimmed) return 0;
  if (/(?:\.{3,}|…)["”'’)\]]*$/u.test(trimmed)) return 380;
  if (/[.?!]["”'’)\]]*$/u.test(trimmed)) return 460;
  if (/[,;:–—]["”'’)\]]*$/u.test(trimmed)) return 260;
  return 140;
}

function splitSpokenIntoStreamingClauses(
  text: string,
  words?: readonly string[],
): WasmStreamingClause[] {
  const CLAUSE_END_RE = /(?:[.!?;:,…]|\.{2,})["”'’)\]]*$/u;
  if (words && words.length > 6) {
    const clauses: WasmStreamingClause[] = [];
    let cursor = 0;
    while (cursor < words.length) {
      const isFirst = clauses.length === 0;
      // Prefer a nearby breath over cutting a Vietnamese compound (e.g.
      // "hướng dương") or leaving the last few words in their own clip.
      const limit = isFirst ? 6 : 14;
      const lookahead = Math.min(words.length, cursor + limit + 4);
      let end = words.length <= lookahead ? words.length : cursor + limit;
      for (let probe = cursor + 1; probe < lookahead; probe += 1) {
        if (CLAUSE_END_RE.test(words[probe].trim())) {
          end = probe + 1;
          break;
        }
      }
      const slice = words.slice(cursor, end);
      const sliceText = slice.join(" ").trim();
      clauses.push({
        text: sliceText,
        words: slice,
        wordStartIndex: cursor,
        pauseAfterMs:
          end < words.length ? inferInterClausePauseMs(sliceText) : 0,
      });
      cursor = end;
    }
    return clauses.filter((c) => c.text.length > 0);
  }

  if (text.length > 22 || text.includes("\n")) {
    const sentences = text
      .split(/(?<=[.!?;:,…])\s+|\n+/u)
      .map((s) => s.trim())
      .filter(Boolean);
    const clauses: WasmStreamingClause[] = [];
    let buffer = "";
    const pushBuffer = (isLineBreak = false) => {
      if (buffer.trim()) {
        const clean = buffer.trim();
        clauses.push({
          text: clean,
          wordStartIndex: 0,
          pauseAfterMs: isLineBreak
            ? Math.max(580, inferInterClausePauseMs(clean))
            : inferInterClausePauseMs(clean),
        });
      }
      buffer = "";
    };
    const pushOversized = (segment: string, maxChars: number) => {
      const tokens = segment.split(/\s+/).filter(Boolean);
      let part = "";
      for (const [index, tok] of tokens.entries()) {
        const limit = clauses.length === 0 ? maxChars : 115;
        const remaining = tokens.length - index;
        if (
          part &&
          part.length + 1 + tok.length > limit &&
          (remaining > 3 || part.length + 1 + tok.length > limit + 28)
        ) {
          clauses.push({
            text: part,
            wordStartIndex: 0,
            pauseAfterMs: inferInterClausePauseMs(part),
          });
          part = tok;
        } else {
          part = part ? `${part} ${tok}` : tok;
        }
      }
      if (part) {
        clauses.push({
          text: part,
          wordStartIndex: 0,
          pauseAfterMs: inferInterClausePauseMs(part),
        });
      }
    };
    for (const seg of sentences) {
      // A buffered greeting already supplies a fast first clip. Give the
      // next sentence its normal budget, including multi-word numbers.
      const maxChars = clauses.length === 0 && !buffer ? 48 : 115;
      const mergeMaxChars = clauses.length === 0 ? 22 : 115;
      if (seg.length > maxChars) {
        pushBuffer();
        pushOversized(seg, maxChars);
      } else if (buffer && buffer.length + 1 + seg.length > mergeMaxChars) {
        pushBuffer();
        buffer = seg;
      } else {
        buffer = buffer ? `${buffer} ${seg}` : seg;
      }
    }
    pushBuffer();
    if (clauses.length > 0) return clauses;
  }

  return [{ text, words, wordStartIndex: 0, pauseAfterMs: 0 }];
}

function encodeAudioBufferSliceToWavBlob(
  buffer: AudioBuffer,
  startSec: number,
  endSec: number,
): Blob | null {
  const sampleRate = buffer.sampleRate;
  if (!sampleRate || buffer.length <= 0) return null;
  const clampedStart = Math.max(0, startSec - 0.03);
  const clampedEnd = Math.min(buffer.duration, endSec + 0.05);
  const startSample = Math.max(0, Math.floor(clampedStart * sampleRate));
  const endSample = Math.min(buffer.length, Math.ceil(clampedEnd * sampleRate));
  const frameCount = endSample - startSample;
  if (frameCount < Math.round(sampleRate * 0.05)) return null;

  const numChannels = Math.min(2, Math.max(1, buffer.numberOfChannels));
  const fadeSamples = Math.min(
    Math.round(sampleRate * 0.008),
    Math.floor(frameCount / 4),
  );
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataBytes = frameCount * blockAlign;
  const wav = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(wav);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) {
      view.setUint8(offset + i, s.charCodeAt(i));
    }
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);

  let pos = 44;
  const channels = Array.from({ length: numChannels }, (_, c) =>
    buffer.getChannelData(c),
  );
  for (let i = 0; i < frameCount; i += 1) {
    let gain = 1;
    if (fadeSamples > 0) {
      if (i < fadeSamples) {
        gain = i / fadeSamples;
      } else if (i >= frameCount - fadeSamples) {
        gain = Math.max(0, (frameCount - 1 - i) / fadeSamples);
      }
    }
    for (let c = 0; c < numChannels; c += 1) {
      const sample = Math.max(
        -1,
        Math.min(1, channels[c][startSample + i] * gain),
      );
      view.setInt16(
        pos,
        sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767),
        true,
      );
      pos += 2;
    }
  }
  return new Blob([wav], { type: "audio/wav" });
}

interface PageSampleAudioSegment {
  readonly contentKey: string;
  readonly modelVersion: string;
  readonly voiceId: string;
  readonly transport?: SessionDeviceTtsTransport;
  readonly speed: number;
  readonly blob: Blob;
  readonly timings: readonly WordTiming[];
  readonly normalizedWords: readonly string[];
  decodedBuffer: AudioBuffer | null;
}

/**
 * Owns one synthesis operation, ordered chunk queue and media clock.
 * Strictly enforces "Một buổi, một giọng" (never switches to browser OS voice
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
    {
      readonly audio: Blob;
      readonly usedFallbackVoice: boolean;
      readonly cachedSpeed: number | null;
    }
  >();
  private readonly inFlightShortPrefetch = new Map<
    string,
    Promise<{
      readonly audio: Blob;
      readonly usedFallbackVoice: boolean;
      readonly cachedSpeed: number | null;
    } | null>
  >();
  private shortCacheBytes = 0;
  private readonly phonicsCache = new Map<string, SynthesizedPhonicsSpeech>();
  private readonly wasmPhonicsCache = new Map<
    string,
    {
      readonly blob: Blob;
      readonly durationSeconds: number;
      readonly stepTimings: readonly WasmPhonicsStepTiming[];
    }
  >();
  private phonicsCacheBytes = 0;
  private timedCooldownUntil = 0;
  private readonly sampleEcho = new PlaybackEchoReference();
  private readonly cueEcho = new PlaybackEchoReference();
  matchesRecentPlayback = (
    pcm: Float32Array | null | undefined,
    coverage?: "complete",
  ) =>
    this.cueEcho.matches(pcm, coverage) ||
    this.sampleEcho.matches(pcm, coverage);
  matchesRecentRecording = (blob: Blob) =>
    PlaybackEchoReference.matchesRecording(blob, [
      this.sampleEcho,
      this.cueEcho,
    ]);
  private defaultCacheContext: TtsPlaybackCacheContext | null = null;
  private readonly sessionDeviceTransport = new Map<
    string,
    SessionDeviceTtsTransport
  >();
  private pageSampleSegments: PageSampleAudioSegment[] = [];
  private lastPreferencesVoiceKey: string | null = null;

  private computePreferencesVoiceKey(): string {
    if (this.useDeviceTeacher()) {
      return `${getSelectedDeviceTeacherVoiceId()}::${getSpeechPreferences().speed}`;
    }
    const policy = getVoicePolicyPreferences();
    const effectiveGender = getSpeechPreferencesMeta().gender ?? "";
    const effectiveVoice =
      getActiveSessionVoiceLock()?.voiceId ?? getEffectiveVoiceId();
    return `${policy.providerMode}::${policy.allowGoogleTtsFallback}::${effectiveVoice}::${effectiveGender}`;
  }

  private sessionTransportKey(operation: Operation): string | null {
    if (operation.voice.bypassSessionLock) return null;
    const sid =
      operation.voice.sessionId ??
      getActiveSessionVoiceLock()?.sessionId ??
      null;
    if (!sid) return null;
    return `${sid}::${operation.voice.cacheVoiceId}`;
  }

  private isSessionPinnedToDeviceTts(operation: Operation): boolean {
    const key = this.sessionTransportKey(operation);
    if (!key) return false;
    const pinned =
      getSessionDeviceTransport(key) ?? this.sessionDeviceTransport.get(key);
    return pinned === "wasm_tts" || pinned === "android_native";
  }

  private findShortCacheEntry(
    voice: ResolvedOperationVoice,
    normalizedText: string,
    wordSample: boolean,
  ): {
    readonly audio: Blob;
    readonly usedFallbackVoice: boolean;
    readonly cachedSpeed: number | null;
    readonly key: string;
  } | null {
    const exactKey = shortAudioKey(voice, normalizedText, wordSample);
    const exact = this.shortCache.get(exactKey);
    if (exact) {
      return {
        audio: exact.audio,
        usedFallbackVoice: exact.usedFallbackVoice,
        cachedSpeed: exact.cachedSpeed,
        key: exactKey,
      };
    }
    for (const [candidateKey, candidate] of this.shortCache.entries()) {
      const resolvedSpeed =
        candidate.cachedSpeed ??
        getSynthesizedAudioMeta(candidate.audio)?.cachedSpeed ??
        null;
      if (
        typeof resolvedSpeed !== "number" ||
        !Number.isFinite(resolvedSpeed) ||
        resolvedSpeed <= 0
      ) {
        continue;
      }
      try {
        const parsed = JSON.parse(candidateKey) as unknown[];
        if (
          Array.isArray(parsed) &&
          parsed.length === 7 &&
          parsed[6] === voice.contentKey &&
          parsed[0] === voice.provider &&
          parsed[1] === voice.cacheVoiceId &&
          parsed[2] === voice.modelVersion &&
          parsed[4] === normalizedText &&
          parsed[5] === wordSample
        ) {
          return {
            audio: candidate.audio,
            usedFallbackVoice: candidate.usedFallbackVoice,
            cachedSpeed: resolvedSpeed,
            key: candidateKey,
          };
        }
      } catch {
        // Ignore malformed cache key
      }
    }
    return null;
  }

  private findTimedCacheEntry(
    voice: ResolvedOperationVoice,
    chunkWords: readonly string[],
  ): {
    readonly speech: TimedSpeech;
    readonly key: string;
  } | null {
    const exactKey = timedAudioKey(voice, chunkWords);
    const exact = this.cache.get(exactKey);
    if (exact) {
      return { speech: exact, key: exactKey };
    }
    for (const [candidateKey, candidate] of this.cache.entries()) {
      const resolvedSpeed =
        candidate.cachedSpeed ??
        getSynthesizedAudioMeta(candidate.audio)?.cachedSpeed ??
        null;
      if (
        typeof resolvedSpeed !== "number" ||
        !Number.isFinite(resolvedSpeed) ||
        resolvedSpeed <= 0
      ) {
        continue;
      }
      try {
        const parsed = JSON.parse(candidateKey) as unknown[];
        if (
          Array.isArray(parsed) &&
          parsed.length === 6 &&
          parsed[5] === voice.contentKey &&
          parsed[0] === voice.provider &&
          parsed[1] === voice.cacheVoiceId &&
          parsed[2] === voice.modelVersion &&
          Array.isArray(parsed[4]) &&
          parsed[4].length === chunkWords.length &&
          parsed[4].every((word, idx) => word === chunkWords[idx])
        ) {
          return {
            speech:
              candidate.cachedSpeed === resolvedSpeed
                ? candidate
                : { ...candidate, cachedSpeed: resolvedSpeed },
            key: candidateKey,
          };
        }
      } catch {
        // Ignore malformed cache key
      }
    }
    return null;
  }

  private shouldUseImmediateOfflineStaticPreview(
    voice: ResolvedOperationVoice,
  ): boolean {
    if (isLocalVoiceUnconfiguredHealth()) {
      return true;
    }
    if (!isLocalVoiceUnavailableHealth()) {
      return false;
    }
    const routingHealth =
      getVoiceEngineHealthForRouting() ?? getCachedVoiceEngineHealth();
    const requestedGender = resolveVoiceGender(
      voice.requestedVoiceId ?? voice.cacheVoiceId,
    );
    const hasElevenLabsPreviewRoute = Boolean(
      routingHealth?.elevenlabs?.tts_configured &&
      !routingHealth.elevenlabs.tts_cooldown &&
      (requestedGender !== "male" ||
        routingHealth.elevenlabs.male_tts_configured === true),
    );
    return !hasElevenLabsPreviewRoute;
  }

  private raceBackendWithStaticPreview<T>(
    backendPromise: Promise<T>,
    signal: AbortSignal,
  ): Promise<
    | { readonly kind: "backend"; readonly value: T }
    | { readonly kind: "backend_error"; readonly error: unknown }
    | { readonly kind: "timeout" }
  > {
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (
        outcome:
          | { readonly kind: "backend"; readonly value: T }
          | { readonly kind: "backend_error"; readonly error: unknown }
          | { readonly kind: "timeout" },
      ) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        signal.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      const onAbort = () => {
        finish({ kind: "backend_error", error: stopped() });
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        timer = null;
        finish({ kind: "timeout" });
      }, STATIC_VOICE_PREVIEW_RACE_MS);
      void backendPromise.then(
        (value) => finish({ kind: "backend", value }),
        (error: unknown) => finish({ kind: "backend_error", error }),
      );
    });
  }

  private pinSessionToDeviceTts(
    operation: Operation,
    transport: SessionDeviceTtsTransport,
  ): void {
    const key = this.sessionTransportKey(operation);
    if (!key) return;
    this.sessionDeviceTransport.set(key, transport);
    pinSessionDeviceTransport(key, transport);
    this.lastPreferencesVoiceKey = this.computePreferencesVoiceKey();
  }

  private markSessionServerAudioServed(operation: Operation): void {
    const key = this.sessionTransportKey(operation);
    if (!key) return;
    markSessionServerAudioServedKey(key);
    this.lastPreferencesVoiceKey = this.computePreferencesVoiceKey();
  }

  private recordPageSampleSegment(
    operation: Operation,
    blob: Blob,
    words: readonly string[],
    timings: readonly WordTiming[] | undefined,
    recordedSpeed?: number | null,
    transport?: SessionDeviceTtsTransport,
  ): void {
    if (
      operation.ephemeral ||
      operation.voice.bypassSessionLock ||
      !timings?.length ||
      !words.length
    ) {
      return;
    }
    const normalizedWords = words.map((w) => normalizeVietnameseWord(w));
    const effectiveSegSpeed =
      typeof recordedSpeed === "number" &&
      Number.isFinite(recordedSpeed) &&
      recordedSpeed > 0
        ? recordedSpeed
        : operation.voice.speed;
    const entry: PageSampleAudioSegment = {
      contentKey: operation.voice.contentKey,
      modelVersion: operation.voice.modelVersion,
      voiceId: operation.voice.cacheVoiceId,
      transport,
      speed: effectiveSegSpeed,
      blob,
      timings,
      normalizedWords,
      decodedBuffer: null,
    };
    this.pageSampleSegments = [
      entry,
      ...this.pageSampleSegments.filter(
        (seg) =>
          seg.contentKey === entry.contentKey &&
          seg.modelVersion === entry.modelVersion &&
          seg.voiceId === entry.voiceId &&
          seg.blob !== blob,
      ),
    ].slice(0, 4);
  }

  private async tryPlayTier0WordSlice(
    operation: Operation,
    wordText: string,
    options: SpeechPlayOptions,
  ): Promise<boolean> {
    if (!options.wordSample || operation.voice.bypassSessionLock) return false;
    const normalizedTarget = normalizeVietnameseWord(wordText);
    if (!normalizedTarget || normalizedTarget.includes(" ")) return false;
    const AudioCtxCtor =
      typeof window !== "undefined"
        ? (window.AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext })
            .webkitAudioContext)
        : undefined;
    if (typeof AudioCtxCtor !== "function") return false;

    const sessionKey = this.sessionTransportKey(operation);
    const pinned = sessionKey ? getSessionDeviceTransport(sessionKey) : null;
    const candidate = this.pageSampleSegments.find(
      (seg) =>
        seg.contentKey === operation.voice.contentKey &&
        seg.modelVersion === operation.voice.modelVersion &&
        seg.voiceId === operation.voice.cacheVoiceId &&
        (!pinned || seg.transport === pinned) &&
        seg.normalizedWords.includes(normalizedTarget),
    );
    if (!candidate) return false;

    const wordIdx = candidate.normalizedWords.findIndex(
      (w) => w === normalizedTarget,
    );
    if (wordIdx < 0) return false;
    const timing =
      candidate.timings.find((t) => t.index === wordIdx) ??
      candidate.timings[wordIdx];
    if (!timing || timing.end <= timing.start) return false;

    try {
      if (!candidate.decodedBuffer) {
        const ctx = new AudioCtxCtor();
        try {
          const arr = await this.wait(operation, candidate.blob.arrayBuffer());
          this.ensure(operation);
          candidate.decodedBuffer = await this.wait(
            operation,
            ctx.decodeAudioData(arr),
          );
          this.ensure(operation);
        } finally {
          void ctx.close().catch(() => undefined);
        }
      }
      const slicedBlob = encodeAudioBufferSliceToWavBlob(
        candidate.decodedBuffer,
        timing.start,
        timing.end,
      );
      if (!slicedBlob) return false;
      const targetPlaybackSpeed =
        options.speedScale !== undefined
          ? operation.voice.speed
          : operation.voice.speed * 0.86;
      const sourceSpeed =
        Number.isFinite(candidate.speed) && candidate.speed > 0
          ? candidate.speed
          : 1;
      const tier0PlaybackRate = Math.min(
        1.25,
        Math.max(0.7, targetPlaybackSpeed / sourceSpeed),
      );
      this.setFallbackNotice(null);
      await this.playAudio(
        operation,
        slicedBlob,
        undefined,
        0,
        (duration) => {
          operation.deviceTransport = candidate.transport;
          this.started(operation, () => options.onPlay?.(duration));
        },
        undefined,
        (time, duration) => options.onTimeUpdate?.(time, duration),
        tier0PlaybackRate,
      );
      this.ensure(operation);
      options.onEnded?.();
      return true;
    } catch (error) {
      this.ensure(operation);
      if (isAbort(error) || isNotAllowedError(error)) {
        throw error;
      }
      return false;
    }
  }

  constructor(
    private readonly speech: SpeechService,
    private readonly studio: VoiceStudioService,
    private readonly useDeviceTeacher: () => boolean = () => false,
  ) {
    installAndroidAudioUnlock();
    this.lastPreferencesVoiceKey = this.computePreferencesVoiceKey();
  }

  setCacheContext = (context: TtsPlaybackCacheContext | null): void => {
    const previous = this.defaultCacheContext;
    if (
      !context ||
      !previous ||
      previous.pageId !== context.pageId ||
      previous.pageRevisionId !== context.pageRevisionId ||
      previous.bookId !== context.bookId ||
      previous.isPrivateBook !== context.isPrivateBook ||
      previous.ephemeral !== context.ephemeral ||
      previous.bypassSessionLock !== context.bypassSessionLock
    ) {
      if (previous && this.current) this.stop();
      this.sampleEcho.clear();
      this.cueEcho.clear();
      this.pageSampleSegments = [];
    }
    this.defaultCacheContext = context;
  };

  // A device cache is shared by players. Private book text must never enter
  // that cache, even when a later player asks for exactly the same words.
  // Keep the authorization metadata on foreground requests to the service.
  private skipAudioReuse(options: {
    readonly ephemeral?: boolean;
    readonly isPrivateBook?: boolean;
    readonly cacheScope?: TtsCacheScope | null;
    readonly coaching?: boolean;
  }): boolean {
    return Boolean(
      options.ephemeral ||
      this.defaultCacheContext?.ephemeral ||
      options.cacheScope === "PRIVATE" ||
      options.isPrivateBook ||
      (this.defaultCacheContext?.isPrivateBook &&
        !options.coaching &&
        options.cacheScope !== "COACHING"),
    );
  }

  private resolveCacheMeta(
    options: {
      readonly bookId?: string | null;
      readonly pageId?: string | null;
      readonly pageRevisionId?: string | null;
      readonly cacheScope?: TtsCacheScope | null;
      readonly isPrivateBook?: boolean;
      readonly ephemeral?: boolean;
      readonly wordSample?: boolean;
      readonly coaching?: boolean;
    },
    defaultPublicScope: TtsCacheScope | undefined,
    includeIsPrivate: true,
  ): {
    readonly bookId?: string;
    readonly pageId?: string;
    readonly pageRevisionId?: string;
    readonly cacheScope?: TtsCacheScope;
    readonly isPrivateBook?: boolean;
    readonly ephemeral?: boolean;
  };
  private resolveCacheMeta(
    options: {
      readonly bookId?: string | null;
      readonly pageId?: string | null;
      readonly pageRevisionId?: string | null;
      readonly cacheScope?: TtsCacheScope | null;
      readonly isPrivateBook?: boolean;
      readonly ephemeral?: boolean;
      readonly wordSample?: boolean;
      readonly coaching?: boolean;
    },
    defaultPublicScope: TtsCacheScope | undefined,
    includeIsPrivate: false,
  ): {
    readonly bookId?: string;
    readonly pageId?: string;
    readonly pageRevisionId?: string;
    readonly cacheScope?: TtsCacheScope;
    readonly ephemeral?: boolean;
  };
  private resolveCacheMeta(
    options: {
      readonly bookId?: string | null;
      readonly pageId?: string | null;
      readonly pageRevisionId?: string | null;
      readonly cacheScope?: TtsCacheScope | null;
      readonly isPrivateBook?: boolean;
      readonly ephemeral?: boolean;
      readonly wordSample?: boolean;
      readonly coaching?: boolean;
    },
    defaultPublicScope: TtsCacheScope | undefined,
    includeIsPrivate: boolean,
  ): {
    readonly bookId?: string;
    readonly pageId?: string;
    readonly pageRevisionId?: string;
    readonly cacheScope?: TtsCacheScope;
    readonly isPrivateBook?: boolean;
    readonly ephemeral?: boolean;
  } {
    if (options.ephemeral || this.defaultCacheContext?.ephemeral) {
      return { ephemeral: true };
    }
    const bookId = options.bookId ?? this.defaultCacheContext?.bookId ?? null;
    const pageId = options.pageId ?? this.defaultCacheContext?.pageId ?? null;
    const pageRevisionId =
      options.pageRevisionId ??
      this.defaultCacheContext?.pageRevisionId ??
      null;
    // A generic prompt may play over a private book. A caller that marks
    // the utterance itself private (e.g. a child's notebook) always wins.
    const privateUtterance =
      options.cacheScope === "PRIVATE" || options.isPrivateBook === true;
    const isPrivateBook =
      privateUtterance ||
      (options.isPrivateBook ?? this.defaultCacheContext?.isPrivateBook);
    const cacheScope: TtsCacheScope | undefined =
      options.coaching && !privateUtterance
        ? "COACHING"
        : isPrivateBook
          ? "PRIVATE"
          : (options.cacheScope ??
            (this.defaultCacheContext ? defaultPublicScope : undefined));
    const attachBookRefs = cacheScope !== "COACHING";
    const resolvedIsPrivateBook =
      cacheScope === "COACHING" ? false : isPrivateBook;
    return {
      ...(attachBookRefs && bookId ? { bookId } : {}),
      ...(attachBookRefs && pageId ? { pageId } : {}),
      ...(attachBookRefs && pageRevisionId ? { pageRevisionId } : {}),
      ...(cacheScope ? { cacheScope } : {}),
      ...(includeIsPrivate && isPrivateBook !== undefined
        ? { isPrivateBook: resolvedIsPrivateBook }
        : {}),
    };
  }

  handlePreferencesChange = (): void => {
    const nextVoiceKey = this.computePreferencesVoiceKey();
    const voiceOrPolicyChanged =
      this.lastPreferencesVoiceKey !== null &&
      nextVoiceKey !== this.lastPreferencesVoiceKey;
    this.lastPreferencesVoiceKey = nextVoiceKey;
    this.timedCooldownUntil = 0;
    // Cancel pending synthesis on every transport. Once a sentence or spelling
    // sequence is audible it owns its speaker until the end of that turn.
    if (voiceOrPolicyChanged) {
      this.sessionDeviceTransport.clear();
      if (this.current && !this.current.started) this.stop();
    }
    this.pageSampleSegments = [];
    if (!this.current?.preparingDeviceVoice) this.setFallbackNotice(null);
  };

  prepareSwitch = (): Promise<boolean> | undefined =>
    this.media?.prepareSwitch?.();

  cancelSwitch = (): void => this.media?.cancelSwitch?.();

  stop = (): void => this.stopCurrent(false);

  // A microphone hand-off must silence playback, but a sample heard just
  // before the mic opened can still be present in this same page's capture.
  stopForListening = (): void => this.stopCurrent(true, true);

  // A deliberate switch may soften an audible edge. Stop, page changes,
  // revoked access and microphone hand-off always bypass this path.
  stopForSwitch = (): Promise<void> => {
    if (this.media?.fadeAndStop) return this.media.fadeAndStop();
    this.stop();
    return Promise.resolve();
  };

  private stopCurrent(keepSample: boolean, keepCue = false): void {
    if (!keepSample) this.sampleEcho.clear();
    if (!keepCue) this.cueEcho.clear();
    if (activeGuidancePlayback?.owner === this) activeGuidancePlayback = null;
    // Tách lượt hiện tại trước khi hủy tải và ngừng tô chữ. Phản hồi cũ không được tiếp tục
    // phát sau khi bé chuyển từ.
    const operation = this.current;
    this.current = null;
    if (operation) clearTimeout(operation.startTimer);
    if (operation?.preparingDeviceVoice) this.setFallbackNotice(null);
    operation?.controller.abort(stopped());
    this.cancelFrame();
    this.onState("idle");
  }

  dispose = (): void => {
    this.stop();
    this.cache.clear();
    this.cacheBytes = 0;
    this.shortCache.clear();
    this.inFlightShortPrefetch.clear();
    this.shortCacheBytes = 0;
    this.phonicsCache.clear();
    this.wasmPhonicsCache.clear();
    this.phonicsCacheBytes = 0;
    this.sessionDeviceTransport.clear();
    this.pageSampleSegments = [];
  };

  pause = (): void => {
    if (!this.current || this.current.paused) return;
    this.current.paused = true;
    clearTimeout(this.current.startTimer);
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
    if (!operation.started && !operation.preparingDeviceVoice) {
      this.startFirstAudioTimer(operation, operation.startBy);
    }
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
    // Sau mỗi lần chờ, kiểm tra cả tín hiệu hủy lẫn danh tính lượt phát để không cập nhật nhầm
    // thẻ đánh vần mới.
    operation.controller.signal.throwIfAborted();
    if (this.current !== operation) throw stopped();
    // A busy event loop can deliver a late clip before its timer callback.
    if (
      !operation.started &&
      operation.manualPhonicsDeadline !== undefined &&
      performance.now() >= operation.manualPhonicsDeadline
    ) {
      this.expireFirstAudio(operation);
      operation.controller.signal.throwIfAborted();
    }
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

  private expireFirstAudio(operation: Operation): void {
    if (this.current !== operation || operation.started) return;
    const message = tSpeechPlayback("speech.playback.unavailable");
    this.setFallbackNotice(message);
    operation.controller.abort(new DOMException(message, "TimeoutError"));
  }

  private startFirstAudioTimer(operation: Operation, startBy?: number): void {
    clearTimeout(operation.startTimer);
    const timeoutMs =
      operation.manualPhonicsDeadline !== undefined
        ? Math.max(0, operation.manualPhonicsDeadline - performance.now())
        : Math.min(
            FIRST_AUDIO_TIMEOUT_MS,
            startBy === undefined
              ? FIRST_AUDIO_TIMEOUT_MS
              : Math.max(0, startBy - performance.now()),
          );
    operation.startTimer = setTimeout(
      () => this.expireFirstAudio(operation),
      timeoutMs,
    );
  }

  private async prepareColdFallback(operation: Operation): Promise<void> {
    this.ensure(operation);
    if (
      operation.started ||
      operation.deviceTeacherTransport ||
      operation.attemptedFallbackSetup
    )
      return;
    const gender = resolveVoiceGender(operation.voice.requestedVoiceId);
    const client = getBrowserWasmTtsClient();
    if (client.isReady(gender) || typeof client.init !== "function") return;
    // Only a foreground cache miss on the selected device route can enter
    // setup. Server synthesis, cached clips and warm voices keep their budget.
    operation.attemptedFallbackSetup = true;
    operation.preparingDeviceVoice = true;
    if (operation.manualPhonicsDeadline === undefined)
      clearTimeout(operation.startTimer);
    this.setFallbackNotice(tSpeechPlayback("speech.playback.preparingDevice"));
    const budget = Math.min(
      FALLBACK_VOICE_SETUP_MS,
      operation.startBy === undefined
        ? Infinity
        : operation.startBy - performance.now(),
    );
    try {
      if (budget <= 0)
        throw new DOMException("Voice deadline expired", "TimeoutError");
      await withRequestDeadline(
        (signal) => client.init({ gender, signal, timeoutMs: budget }),
        operation.controller.signal,
        budget,
      );
      await this.waitIfPaused(operation);
      this.ensure(operation);
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "name" in error &&
        error.name === "TimeoutError" &&
        !operation.controller.signal.aborted
      ) {
        operation.controller.abort(error);
      }
      throw error;
    } finally {
      operation.preparingDeviceVoice = false;
      if (this.current === operation) {
        this.setFallbackNotice(null);
        if (!operation.controller.signal.aborted)
          this.startFirstAudioTimer(operation, operation.startBy);
      }
    }
  }

  private async prepareDevicePlayback(operation: Operation): Promise<boolean> {
    const gender = resolveVoiceGender(operation.voice.requestedVoiceId);
    if (operation.deviceTeacherTransport === "wasm_tts") {
      const client = getBrowserWasmTtsClient();
      if (client.isReady(gender)) return false;
      operation.preparingDeviceVoice = true;
      this.setFallbackNotice(
        tSpeechPlayback("speech.playback.preparingDevice"),
      );
      await this.wait(
        operation,
        client.init({ gender, signal: operation.controller.signal }),
      );
      this.ensure(operation);
      this.setFallbackNotice(null);
      return true;
    }
    if (operation.deviceTeacherTransport === "android_native") {
      // Native speech initializes its installed voice in the speak command.
      // Older bridges can play locally before reporting capabilities.
      const capabilities = getCachedAndroidSpeechCapabilities();
      const hasVoice =
        gender === "male"
          ? capabilities?.hasMaleViVoice
          : capabilities?.hasFemaleViVoice;
      if (!capabilities?.ttsAvailable || hasVoice !== false) return false;
    }
    throw unavailable();
  }

  private async run(
    policy: SpeechPlayOptions | PhonicsPlayOptions | WordTimedPlayOptions,
    action: (operation: Operation) => Promise<void>,
    speedLimit = Infinity,
    speedScale = 1,
    bypassSessionLock = false,
    utteranceKind?: string,
    startBy?: number,
    keepSample = false,
  ): Promise<void> {
    if (activeGuidancePlayback && activeGuidancePlayback.owner !== this) {
      activeGuidancePlayback.stop();
    }
    // A short invitation can immediately follow a word sample. Keep that
    // completed reference for its original lifetime, never across a stop.
    this.stopCurrent(keepSample);
    activeGuidancePlayback = { owner: this, stop: this.stop };
    const useDeviceTeacher = this.useDeviceTeacher();
    const voice = resolveOperationVoice(
      ttsContentKey(policy, this.defaultCacheContext),
      speedLimit,
      speedScale,
      bypassSessionLock,
      utteranceKind,
      useDeviceTeacher,
    );
    // A session lock can be acquired after this player was mounted.
    this.lastPreferencesVoiceKey = this.computePreferencesVoiceKey();
    const operation: Operation = {
      controller: new AbortController(),
      ephemeral: this.skipAudioReuse(policy),
      voice,
      startBy,
      manualPhonicsDeadline:
        "manualRequestAt" in policy &&
        policy.manualRequestAt !== undefined &&
        Number.isFinite(policy.manualRequestAt)
          ? Math.min(policy.manualRequestAt, performance.now()) +
            MANUAL_PHONICS_TIMEOUT_MS
          : undefined,
      deviceTeacherTransport: useDeviceTeacher
        ? getDeviceTeacherTransport()
        : undefined,
      phonicsAudio: utteranceKind === "phonics_lesson" ? null : undefined,
      paused: false,
      started: false,
    };
    this.current = operation;
    this.onState("loading");
    try {
      if (operation.manualPhonicsDeadline !== undefined) {
        this.ensure(operation);
        this.startFirstAudioTimer(operation);
      }
      let preparationNeeded = false;
      if (useDeviceTeacher) {
        preparationNeeded = await this.prepareDevicePlayback(operation);
        await this.waitIfPaused(operation);
        operation.preparingDeviceVoice = false;
      }
      // A manual spelling tap has a single budget, including device setup.
      if (operation.manualPhonicsDeadline === undefined)
        this.startFirstAudioTimer(
          operation,
          preparationNeeded ? undefined : startBy,
        );
      await action(operation);
      if (this.current === operation) this.onState("completed");
    } catch (error) {
      const abortReason = operation.controller.signal.reason;
      const cause = abortReason?.name === "TimeoutError" ? abortReason : error;
      if (this.current === operation) {
        if (operation.preparingDeviceVoice) this.setFallbackNotice(null);
        this.onState(isAbort(cause) ? "idle" : "error");
      }
      throw cause;
    } finally {
      clearTimeout(operation.startTimer);
      if (this.current === operation) this.current = null;
      if (activeGuidancePlayback?.owner === this && !this.current) {
        activeGuidancePlayback = null;
      }
    }
  }

  private started(operation: Operation, callback: () => void): void {
    this.ensure(operation);
    if (operation.started) return;
    operation.started = true;
    clearTimeout(operation.startTimer);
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
    // Do NOT permanently overwrite SessionVoiceLock to Google during a temporary
    // local outage so subsequent utterances automatically return to Local Offline
    // VieNeu-TTS as soon as the local worker recovers.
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

  private async playAndroidNativeSpeech(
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
    if (!isAndroidNativeSpeechAvailable()) throw unavailable();
    await this.waitIfPaused(operation);
    this.ensure(operation);

    this.setFallbackNotice(getAndroidNativeFallbackVoiceNotice());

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

    let sawRange = false;
    let lastWordIdx = -1;
    let approxTimer: number | null = null;
    let emittedStart = false;
    let pauseRequested = false;
    let nextCharOffset = 0;
    let sliceBaseOffset = 0;
    let totalElapsedSec = 0;
    const startedAt = Date.now();

    const clearTimers = () => {
      if (approxTimer !== null) {
        window.clearInterval(approxTimer);
        approxTimer = null;
      }
    };

    const emitWord = (idx: number) => {
      if (
        this.current !== operation ||
        operation.controller.signal.aborted ||
        !options.onWord ||
        !options.words?.length
      ) {
        return;
      }
      const clamped = Math.max(0, Math.min(options.words.length - 1, idx));
      if (clamped !== lastWordIdx) {
        lastWordIdx = clamped;
        options.onWord(clamped);
      }
    };

    const media: ActiveMedia = {
      pause: () => {
        pauseRequested = true;
        stopAndroidNativeTts();
      },
      resume: async () => undefined,
    };
    this.media = media;

    try {
      while (
        !operation.controller.signal.aborted &&
        this.current === operation
      ) {
        await this.waitIfPaused(operation);
        this.ensure(operation);
        const remainingRaw = text.slice(nextCharOffset);
        const remainingSlice = remainingRaw.trimStart();
        if (!remainingSlice) break;
        sliceBaseOffset = text.length - remainingSlice.length;
        pauseRequested = false;
        const startWordIdx = Math.max(0, lastWordIdx);
        let approxIdx = startWordIdx;

        try {
          const targetVoiceId =
            operation.voice.requestedVoiceId ?? operation.voice.cacheVoiceId;
          const elapsedSec = await speakWithAndroidNativeTts(remainingSlice, {
            rate: operation.voice.speed,
            pitch: 1.0,
            volume: getSpeechVolume(),
            voiceId: targetVoiceId,
            voiceGender: resolveVoiceGender(targetVoiceId),
            voiceRegion: operation.voice.region,
            signal: operation.controller.signal,
            onStart: (meta) => {
              if (
                this.current !== operation ||
                operation.controller.signal.aborted
              )
                return;
              const usedFallback =
                !operation.deviceTeacherTransport ||
                Boolean(meta?.voiceGenderMismatch);
              recordTtsEngineUsage({
                provider: "android_native",
                fallbackUsed: usedFallback,
                fallbackReason: meta?.voiceGenderMismatch
                  ? "BROWSER_VOICE_GENDER_MISMATCH"
                  : usedFallback
                    ? "LOCAL_TTS_UNAVAILABLE"
                    : null,
                voiceId: meta?.resolvedVoiceName ?? "android_vi_vn",
                voiceGender:
                  meta?.actualVoiceGender === "male" ||
                  meta?.actualVoiceGender === "female"
                    ? meta.actualVoiceGender
                    : null,
              });
              if (meta?.voiceGenderMismatch) {
                this.setFallbackNotice(
                  tSpeechPlayback(
                    "speech.playback.deviceVoiceGenderMismatchNotice",
                  ),
                );
              }
              this.onState("playing");
              if (!emittedStart) {
                emittedStart = true;
                options.onStart?.(estimatedDuration);
              }
              if (
                options.words?.length &&
                options.onWord &&
                approxTimer === null
              ) {
                emitWord(approxIdx);
                approxTimer = window.setInterval(() => {
                  if (
                    this.current !== operation ||
                    operation.controller.signal.aborted ||
                    operation.paused ||
                    sawRange
                  ) {
                    return;
                  }
                  approxIdx += 1;
                  if (approxIdx < options.words!.length) {
                    emitWord(approxIdx);
                    const approxOffset = charOffsets[approxIdx];
                    if (typeof approxOffset === "number") {
                      nextCharOffset = Math.max(nextCharOffset, approxOffset);
                    }
                    const elapsedNow = (Date.now() - startedAt) / 1000;
                    options.onTime?.(
                      Math.min(estimatedDuration, elapsedNow),
                      estimatedDuration,
                    );
                  } else {
                    clearTimers();
                  }
                }, msPerWord);
              }
            },
            onRangeStart: (start) => {
              if (
                this.current !== operation ||
                operation.controller.signal.aborted
              )
                return;
              const globalOffset = sliceBaseOffset + Math.max(0, start);
              nextCharOffset = Math.max(nextCharOffset, globalOffset);
              if (options.words?.length) {
                sawRange = true;
                clearTimers();
                emitWord(findWordIndexForCharOffset(charOffsets, globalOffset));
              }
            },
          });
          totalElapsedSec += elapsedSec;
          break;
        } catch (err) {
          clearTimers();
          if (
            pauseRequested &&
            !operation.controller.signal.aborted &&
            this.current === operation &&
            isAbort(err)
          ) {
            continue;
          }
          throw err;
        }
      }
      return totalElapsedSec;
    } finally {
      clearTimers();
      if (this.media === media) this.media = null;
    }
  }

  private async playWasmSpeech(
    operation: Operation,
    text: string,
    options: {
      readonly wordSample?: boolean;
      readonly words?: readonly string[];
      readonly onStart?: (duration: number) => void;
      readonly onWord?: (index: number) => void;
      readonly onTime?: (time: number, duration: number) => void;
    } = {},
  ): Promise<number> {
    this.ensure(operation);
    if (!hasWasmVietnameseTts()) throw unavailable();
    await this.waitIfPaused(operation);
    this.ensure(operation);

    const preferredGender = resolveVoiceGender(
      operation.voice.requestedVoiceId,
    );
    const normalizedSpoken = options.wordSample
      ? normalizePhonicsSpeechTextForTts(text)
      : normalizeVietnameseSpeechForWasmTts(text);
    if (!normalizedSpoken.trim()) throw unavailable();

    const isUnconfiguredHosted = isPermanentlyHostedLocalUnconfigured();
    const markWasmUsage = () => {
      const voiceMismatch =
        !operation.deviceTeacherTransport &&
        !doesWasmMatchRequestedVoiceTimbre(operation.voice.requestedVoiceId);
      const usedFallback =
        !operation.deviceTeacherTransport &&
        (voiceMismatch || !isUnconfiguredHosted);
      recordTtsEngineUsage({
        provider: "wasm_tts",
        fallbackUsed: usedFallback,
        fallbackReason: usedFallback ? "LOCAL_TTS_UNAVAILABLE" : null,
        voiceId: resolveDeviceVoice(operation.voice, "wasm_tts").voiceId,
        voiceGender: preferredGender,
      });
      this.setFallbackNotice(
        voiceMismatch
          ? "Giọng đã chọn chưa sẵn sàng. Đang dùng giọng dự phòng trên máy."
          : null,
      );
    };

    const clauses = options.wordSample
      ? [
          {
            text: normalizedSpoken,
            words: options.words,
            wordStartIndex: 0,
          },
        ]
      : splitSpokenIntoStreamingClauses(normalizedSpoken, options.words);

    const synthesizeClause = async (clause: WasmStreamingClause) => {
      const clauseText = clause.text.trim();
      const clauseKey = wasmAudioKey(
        operation.voice,
        preferredGender,
        clauseText,
        operation.phonicsAudio !== undefined
          ? "phonicsStep"
          : Boolean(options.wordSample),
      );
      const cached = operation.ephemeral
        ? null
        : this.shortCache.get(clauseKey)?.audio;
      if (cached) {
        return {
          blob: cached,
          durationSeconds: Math.max(0.25, (cached.size - 44) / (22_050 * 2)),
        };
      }
      const sharedCached = operation.ephemeral
        ? null
        : getSharedWasmClause(clauseKey);
      if (sharedCached) {
        return {
          blob: sharedCached.audio,
          durationSeconds:
            sharedCached.durationSeconds > 0
              ? sharedCached.durationSeconds
              : Math.max(0.25, (sharedCached.audio.size - 44) / (22_050 * 2)),
        };
      }
      const inFlightWasm = operation.ephemeral
        ? null
        : this.inFlightShortPrefetch.get(clauseKey);
      if (inFlightWasm && !operation.deviceTeacherTransport) {
        const readyEntry = await this.wait(operation, inFlightWasm);
        this.ensure(operation);
        if (readyEntry?.audio) {
          return {
            blob: readyEntry.audio,
            durationSeconds: Math.max(
              0.25,
              (readyEntry.audio.size - 44) / (22_050 * 2),
            ),
          };
        }
      }
      await this.prepareColdFallback(operation);
      const synthesized = await this.wait(
        operation,
        getBrowserWasmTtsClient().synthesize(clauseText, {
          gender: preferredGender,
          region: operation.voice.region,
          speed: operation.voice.speed,
          wordSample: Boolean(options.wordSample),
          signal: operation.controller.signal,
        }),
      );
      this.ensure(operation);
      // BrowserWasmTtsClient / sherpa-tts-worker already returns RMS-normalized
      // PCM WAV audio; avoid slow OfflineAudioContext re-encoding on taps.
      const wavBlob = new Blob([synthesized.wavBuffer], { type: "audio/wav" });
      const resolvedDurationSec =
        synthesized.durationSeconds > 0
          ? synthesized.durationSeconds
          : Math.max(0.25, (wavBlob.size - 44) / (22_050 * 2));
      if (!operation.ephemeral) {
        this.cacheShort(clauseKey, {
          audio: wavBlob,
          usedFallbackVoice: false,
          cachedSpeed: operation.voice.speed,
        });
        setSharedWasmClause(clauseKey, {
          audio: wavBlob,
          durationSeconds: resolvedDurationSec,
        });
      }
      return {
        blob: wavBlob,
        durationSeconds: resolvedDurationSec,
      };
    };

    if (clauses.length <= 1) {
      const single = clauses[0] ?? {
        text: normalizedSpoken,
        words: options.words,
        wordStartIndex: 0,
      };
      const wav = await synthesizeClause(single);
      const timings = options.words?.length
        ? buildProportionalWordTimings(options.words, wav.durationSeconds)
        : undefined;
      if (options.words?.length && timings?.length) {
        this.recordPageSampleSegment(
          operation,
          wav.blob,
          options.words,
          timings,
          operation.voice.speed,
          "wasm_tts",
        );
      }
      markWasmUsage();

      return this.playAudio(
        operation,
        wav.blob,
        timings,
        0,
        (duration) => options.onStart?.(duration),
        options.onWord,
        options.onTime,
        1,
      );
    }

    markWasmUsage();

    let totalElapsedSec = 0;
    let nextClausePromise: ReturnType<typeof synthesizeClause> | null =
      synthesizeClause(clauses[0]);
    nextClausePromise.catch(() => undefined);

    for (let cIdx = 0; cIdx < clauses.length; cIdx += 1) {
      const clause = clauses[cIdx];
      const currentWav = await this.wait(operation, nextClausePromise!);
      this.ensure(operation);
      if (cIdx + 1 < clauses.length) {
        nextClausePromise = synthesizeClause(clauses[cIdx + 1]);
        nextClausePromise.catch(() => undefined);
      } else {
        nextClausePromise = null;
      }

      await this.waitIfPaused(operation);
      this.ensure(operation);

      const clauseTimings = clause.words?.length
        ? buildProportionalWordTimings(clause.words, currentWav.durationSeconds)
        : undefined;
      if (clause.words?.length && clauseTimings?.length) {
        this.recordPageSampleSegment(
          operation,
          currentWav.blob,
          clause.words,
          clauseTimings,
          operation.voice.speed,
          "wasm_tts",
        );
      }

      const elapsedBeforeChunk = totalElapsedSec;
      const chunkElapsed = await this.playAudio(
        operation,
        currentWav.blob,
        clauseTimings,
        0,
        (duration) => {
          if (cIdx === 0) {
            options.onStart?.(duration);
          }
        },
        clause.words?.length && options.onWord
          ? (localIdx) => options.onWord?.(clause.wordStartIndex + localIdx)
          : undefined,
        options.onTime
          ? (t, d) =>
              options.onTime?.(elapsedBeforeChunk + t, elapsedBeforeChunk + d)
          : undefined,
        1,
      );
      totalElapsedSec += chunkElapsed;
      if (cIdx + 1 < clauses.length && (clause.pauseAfterMs ?? 0) > 0) {
        const scaledPauseMs = Math.round(
          (clause.pauseAfterMs ?? 0) /
            Math.max(0.78, Math.sqrt(operation.voice.speed)),
        );
        await this.wait(
          operation,
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, scaledPauseMs);
            operation.controller.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          }),
        );
        this.ensure(operation);
        totalElapsedSec += scaledPauseMs / 1000;
      }
    }

    return totalElapsedSec;
  }

  private async playDeviceFallbackSpeech(
    operation: Operation,
    text: string,
    options: {
      readonly skipWasm?: boolean;
      readonly wordSample?: boolean;
      readonly words?: readonly string[];
      readonly onStart?: (duration: number) => void;
      readonly onWord?: (index: number) => void;
      readonly onTime?: (time: number, duration: number) => void;
      readonly onTransportChosen?: (
        transport: SessionDeviceTtsTransport,
      ) => void;
    } = {},
  ): Promise<number> {
    const transportKey = this.sessionTransportKey(operation);
    const pinnedTransport = transportKey
      ? (getSessionDeviceTransport(transportKey) ??
        this.sessionDeviceTransport.get(transportKey) ??
        null)
      : null;
    const preferredGender = resolveVoiceGender(
      operation.voice.requestedVoiceId,
    );
    const isAndroid = isAndroidNativeSpeechAvailable();
    const androidCaps = isAndroid ? getCachedAndroidSpeechCapabilities() : null;
    const wasmSupported = !options.skipWasm && hasWasmVietnameseTts();
    const androidCapsUnresolvedMale = Boolean(
      isAndroid && !androidCaps && preferredGender === "male" && wasmSupported,
    );
    const androidGenderMismatch = Boolean(
      androidCaps &&
      ((preferredGender === "male" && androidCaps.hasMaleViVoice === false) ||
        (preferredGender === "female" &&
          androidCaps.hasFemaleViVoice === false)),
    );
    const pinned =
      operation.deviceTeacherTransport ??
      operation.deviceTransport ??
      pinnedTransport;
    const tryOrder: SessionDeviceTtsTransport[] = pinned
      ? [pinned]
      : isAndroid && !androidGenderMismatch && !androidCapsUnresolvedMale
        ? ["android_native", "wasm_tts"]
        : ["wasm_tts", "android_native"];

    let lastError: unknown = null;
    for (const candidate of tryOrder) {
      this.ensure(operation);
      const transportOptions = {
        ...options,
        onStart: (duration: number) => {
          operation.deviceTransport = candidate;
          this.pinSessionToDeviceTts(operation, candidate);
          options.onStart?.(duration);
        },
      };
      if (candidate === "wasm_tts") {
        if (!wasmSupported) continue;
        try {
          const elapsedSec = await this.playWasmSpeech(
            operation,
            text,
            transportOptions,
          );
          options.onTransportChosen?.("wasm_tts");
          return elapsedSec;
        } catch (error) {
          this.ensure(operation);
          if (
            isAbort(error) ||
            isNotAllowedError(error) ||
            error instanceof PartialPlaybackError
          ) {
            if (isNotAllowedError(error)) {
              this.setFallbackNotice(AUTOPLAY_BLOCKED_NOTICE);
            }
            throw error;
          }
          lastError = error;
          if (operation.deviceTransport) throw new PartialPlaybackError();
        }
        continue;
      }
      if (candidate === "android_native") {
        if (!isAndroid) continue;
        try {
          const elapsedSec = await this.playAndroidNativeSpeech(
            operation,
            text,
            transportOptions,
          );
          options.onTransportChosen?.("android_native");
          return elapsedSec;
        } catch (error) {
          this.ensure(operation);
          if (isAbort(error)) throw error;
          lastError = error;
          if (operation.deviceTransport) throw new PartialPlaybackError();
        }
        continue;
      }
    }
    if (lastError && isNotAllowedError(lastError)) throw lastError;
    this.setFallbackNotice(getLockedVoiceUnavailableNotice());
    throw unavailable();
  }

  private canUsePrecomputedCatalogUrl(
    operation: Operation,
    options: {
      readonly precomputedAudioUrl?: string | null;
      readonly precomputedVoiceId?: string | null;
      readonly isPrivateBook?: boolean;
    },
    requireWordTimings = false,
  ): boolean {
    if (operation.ephemeral || !options.precomputedAudioUrl) return false;
    if (options.isPrivateBook || this.defaultCacheContext?.isPrivateBook) {
      return false;
    }
    const expectedVoiceId =
      options.precomputedVoiceId?.trim() || DEFAULT_LOCAL_VOICE_ID;
    const expectedGender = resolveVoiceGender(expectedVoiceId);
    const activeGender = resolveVoiceGender(operation.voice.cacheVoiceId);
    if (
      operation.voice.provider !== "local" ||
      operation.voice.cacheVoiceId !== expectedVoiceId ||
      expectedGender !== activeGender
    ) {
      return false;
    }
    if (requireWordTimings) return false;
    return true;
  }

  private auditUtterance(
    operation: Operation,
    kind: string,
    textPreview: string,
    served?: {
      readonly provider?: string | null;
      readonly voiceId?: string | null;
      readonly region?: string | null;
      readonly modelVersion?: string | null;
    },
  ): void {
    // Voice previews explicitly bypass SessionVoiceLock and MUST NOT pollute
    // the active reading session's voice consistency audit.
    if (operation.voice.bypassSessionLock) {
      return;
    }
    const resolvedVoiceId =
      served?.voiceId?.trim() || operation.voice.cacheVoiceId;
    const rawProvider = served?.provider?.trim().toLowerCase();
    const resolvedProvider: VoiceProviderKind =
      rawProvider === "google" ||
      rawProvider === "google_cloud" ||
      inferProviderFromVoiceId(resolvedVoiceId) === "google"
        ? "google"
        : rawProvider === "wasm_tts" || rawProvider === "android_native"
          ? "local"
          : operation.voice.provider;
    const resolvedRegion: VoiceRegion =
      served?.region === "north" ||
      served?.region === "central" ||
      served?.region === "south"
        ? served.region
        : inferRegionFromVoiceId(resolvedVoiceId, operation.voice.region);
    const resolvedModelVersion =
      served?.modelVersion?.trim() ||
      inferModelVersionForVoiceId(
        resolvedVoiceId,
        resolvedProvider === operation.voice.provider
          ? operation.voice.modelVersion
          : undefined,
      );
    recordSessionUtteranceVoice(
      {
        kind,
        provider: resolvedProvider,
        voiceId: resolvedVoiceId,
        region: resolvedRegion,
        modelVersion: resolvedModelVersion,
        speed: operation.voice.speed,
        textPreview: operation.ephemeral ? "" : textPreview,
      },
      operation.voice.sessionId,
    );
  }

  private splitShortChunks(
    spokenText: string,
    voice: ResolvedOperationVoice,
    wordSample: boolean,
    hasCacheTarget = false,
  ) {
    // Avoid splintering into 95-char chunks when a precomputed/cacheable
    // full-page or coaching cache entry is targeted.
    const shouldSentencePipeline =
      !wordSample &&
      !hasCacheTarget &&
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
    options: {
      readonly coaching?: boolean;
      readonly wordSample?: boolean;
      readonly words?: readonly string[];
      readonly speedScale?: number;
      readonly bypassSessionLock?: boolean;
      readonly cacheScope?: TtsCacheScope | null;
      readonly ephemeral?: boolean;
      readonly deviceWasmOnly?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<void> => {
    if (options.signal?.aborted) return;
    if (this.skipAudioReuse(options)) return;
    const wordSample = Boolean(options.wordSample);
    const spokenText = wordSample
      ? normalizeVietnameseWord(text)
      : text.normalize("NFC");
    if (!spokenText.trim()) return;
    const deviceTeacher = this.useDeviceTeacher();
    const voice = resolveOperationVoice(
      ttsContentKey(options, this.defaultCacheContext),
      Infinity,
      options.speedScale ?? 1,
      Boolean(
        options.bypassSessionLock ||
        this.defaultCacheContext?.bypassSessionLock,
      ),
      undefined,
      deviceTeacher,
    );
    const isPrivateBook = Boolean(
      options.cacheScope === "PRIVATE" ||
      (this.defaultCacheContext?.isPrivateBook &&
        !options.coaching &&
        options.cacheScope !== "COACHING"),
    );
    const hasCacheTarget =
      !isPrivateBook &&
      Boolean(
        options.coaching ||
        options.wordSample ||
        options.cacheScope === "CATALOG" ||
        options.cacheScope === "COACHING" ||
        this.defaultCacheContext?.bookId ||
        this.defaultCacheContext?.pageId ||
        this.defaultCacheContext?.pageRevisionId,
      );
    const transport = deviceTeacher
      ? getDeviceTeacherTransport()
      : voice.sessionId
        ? getSessionDeviceTransport(`${voice.sessionId}::${voice.cacheVoiceId}`)
        : null;
    if (deviceTeacher && transport !== "wasm_tts") return;
    if (transport === "android_native") return;
    const skipBackendForWasm =
      Boolean(options.deviceWasmOnly) ||
      transport === "wasm_tts" ||
      shouldSkipBackendTtsForVoice(voice, hasCacheTarget, {
        isPrivateBook,
        targetKind: hasCacheTarget ? undefined : "short_uncached",
      });
    if (skipBackendForWasm) {
      if (
        (transport === "wasm_tts" || !isAndroidNativeSpeechAvailable()) &&
        hasWasmVietnameseTts()
      ) {
        const preferredGender = resolveVoiceGender(
          voice.requestedVoiceId ?? voice.cacheVoiceId,
        );
        const wasmClient = getBrowserWasmTtsClient();
        // Foreground playback or the engine preloader owns model initialization.
        // A speculative cue must not start downloading a speech model.
        if (!wasmClient.isReady(preferredGender) || this.current) return;
        const normalizedSpoken = wordSample
          ? normalizePhonicsSpeechTextForTts(spokenText)
          : normalizeVietnameseSpeechForWasmTts(spokenText);
        if (normalizedSpoken.trim()) {
          const clauses = wordSample
            ? [{ text: normalizedSpoken, wordStartIndex: 0 }]
            : splitSpokenIntoStreamingClauses(normalizedSpoken, options.words);
          const firstClauseText = clauses[0]?.text.trim() ?? "";
          if (firstClauseText) {
            const clauseKey = wasmAudioKey(
              voice,
              preferredGender,
              firstClauseText,
              wordSample,
            );
            if (
              !this.shortCache.has(clauseKey) &&
              !getSharedWasmClause(clauseKey)
            ) {
              const existingWasm = this.inFlightShortPrefetch.get(clauseKey);
              if (existingWasm) {
                await existingWasm;
                return;
              }
              const wasmTask = (async (): Promise<{
                readonly audio: Blob;
                readonly usedFallbackVoice: boolean;
                readonly cachedSpeed: number | null;
              } | null> => {
                try {
                  const synthesized = await wasmClient.synthesize(
                    firstClauseText,
                    {
                      gender: preferredGender,
                      region: voice.region,
                      speed: voice.speed,
                      wordSample,
                      priority: "low",
                      signal: options.signal,
                    },
                  );
                  if (options.signal?.aborted) return null;
                  const wavBlob = new Blob([synthesized.wavBuffer], {
                    type: "audio/wav",
                  });
                  const entry = {
                    audio: wavBlob,
                    usedFallbackVoice: false,
                    cachedSpeed: voice.speed,
                  };
                  this.cacheShort(clauseKey, entry);
                  setSharedWasmClause(clauseKey, {
                    audio: wavBlob,
                    durationSeconds:
                      synthesized.durationSeconds > 0
                        ? synthesized.durationSeconds
                        : Math.max(0.25, (wavBlob.size - 44) / (22_050 * 2)),
                  });
                  return entry;
                } catch {
                  return null;
                }
              })();
              this.inFlightShortPrefetch.set(clauseKey, wasmTask);
              try {
                await wasmTask;
              } finally {
                if (this.inFlightShortPrefetch.get(clauseKey) === wasmTask) {
                  this.inFlightShortPrefetch.delete(clauseKey);
                }
              }
            }
          }
        }
      }
      return;
    }
    if (
      options.deviceWasmOnly ||
      isNoLiveServerTtsKnown(voice) ||
      typeof this.speech.synthesize !== "function"
    ) {
      return;
    }
    const cacheMeta = this.resolveCacheMeta(
      options,
      wordSample ? "CATALOG" : "COACHING",
      true,
    );
    const chunks = this.splitShortChunks(
      spokenText,
      voice,
      wordSample,
      hasCacheTarget,
    );
    for (const chunk of chunks) {
      if (options.signal?.aborted) return;
      const normalized = chunk.text.normalize("NFC");
      const key = shortAudioKey(voice, normalized, wordSample);
      if (this.shortCache.has(key)) continue;
      const existing = this.inFlightShortPrefetch.get(key);
      if (existing) {
        await existing;
        continue;
      }
      const task = (async (): Promise<{
        readonly audio: Blob;
        readonly usedFallbackVoice: boolean;
        readonly cachedSpeed: number | null;
      } | null> => {
        try {
          let source = await this.speech.synthesize(normalized, {
            voiceId: voice.requestedVoiceId ?? undefined,
            speed: voice.speed,
            wordSample,
            ...(voice.bypassSessionLock ? { bypassSessionLock: true } : {}),
            ...cacheMeta,
            signal: options.signal,
          });
          if (options.signal?.aborted) return null;
          const sourceMeta = getSynthesizedAudioMeta(source);
          if (!matchesRequestedVoice(voice.cacheVoiceId, sourceMeta))
            return null;
          const cachedSpeed = sourceMeta?.cachedSpeed ?? null;
          if (wordSample) {
            source = await prepareWordSampleAudio(source);
            if (options.signal?.aborted) return null;
            if (sourceMeta) {
              setSynthesizedAudioMeta(source, sourceMeta);
            }
          }
          const entry = {
            audio: source,
            usedFallbackVoice: Boolean(sourceMeta?.usedFallbackVoice),
            cachedSpeed,
          };
          this.cacheShort(key, entry);
          return entry;
        } catch {
          // Best-effort warmup only; never disturb active playback.
          return null;
        }
      })();
      this.inFlightShortPrefetch.set(key, task);
      try {
        await task;
      } finally {
        if (this.inFlightShortPrefetch.get(key) === task) {
          this.inFlightShortPrefetch.delete(key);
        }
      }
    }
  };

  // A one-word lesson still belongs to the page it came from. Resolve it
  // once for in-flight work, the player caches and the speech request.
  private phonicsSource(options: PhonicsPlayOptions): PhonicsPlayOptions {
    const context = this.defaultCacheContext;
    if (
      options.cacheScope === "PRIVATE" ||
      options.isPrivateBook ||
      context?.isPrivateBook
    )
      return { ...options, cacheScope: "PRIVATE", isPrivateBook: true };
    if (
      options.bookId ||
      options.pageId ||
      options.pageRevisionId ||
      context?.bookId ||
      context?.pageId ||
      context?.pageRevisionId
    )
      return { ...options, cacheScope: "CATALOG" };
    return options;
  }

  prefetchPhonics = async (
    lesson: SupportedPhonicsLessonPlan,
    source: PhonicsPlayOptions = {},
  ): Promise<void> => {
    const options = this.phonicsSource(source);
    if (!lesson.steps.length) return;
    if (options.signal?.aborted) return;
    if (this.skipAudioReuse(options)) return;

    const deviceTeacher = this.useDeviceTeacher();
    const voice = resolveOperationVoice(
      ttsContentKey(options, this.defaultCacheContext),
      Infinity,
      options.speedScale ?? 1,
      Boolean(
        options.bypassSessionLock ||
        this.defaultCacheContext?.bypassSessionLock,
      ),
      "phonics_lesson",
      deviceTeacher,
    );
    const preferredGender = resolveVoiceGender(
      voice.requestedVoiceId ?? voice.cacheVoiceId,
    );
    const isPrivateBook = Boolean(
      options.isPrivateBook ?? this.defaultCacheContext?.isPrivateBook,
    );
    const hasPhonicsCacheTarget =
      !isPrivateBook &&
      Boolean(
        options.bookId ||
        options.pageId ||
        options.pageRevisionId ||
        options.cacheScope === "CATALOG" ||
        options.cacheScope === "COACHING" ||
        this.defaultCacheContext?.bookId ||
        this.defaultCacheContext?.pageId ||
        this.defaultCacheContext?.pageRevisionId,
      );

    const activeSid = !voice.bypassSessionLock
      ? (voice.sessionId ?? getActiveSessionVoiceLock()?.sessionId ?? null)
      : null;
    const transportKey = activeSid
      ? `${activeSid}::${voice.cacheVoiceId}`
      : null;
    const pinnedTransport = deviceTeacher
      ? getDeviceTeacherTransport()
      : transportKey
        ? (getSessionDeviceTransport(transportKey) ??
          this.sessionDeviceTransport.get(transportKey) ??
          null)
        : null;
    if (deviceTeacher && pinnedTransport !== "wasm_tts") return;
    if (pinnedTransport === "android_native") return;

    const health =
      getVoiceEngineHealthForRouting() ?? getCachedVoiceEngineHealth();
    const hasLiveServerTts = Boolean(
      (health?.local.available && health?.local.tts_ready) ||
      hasPermittedCloudServerTts(health, voice),
    );

    const wasmAvailable =
      hasWasmVietnameseTts() &&
      (pinnedTransport === "wasm_tts" ||
        (!pinnedTransport && !isAndroidNativeSpeechAvailable()));
    const wasmClient = wasmAvailable ? getBrowserWasmTtsClient() : null;
    const wasmReady = Boolean(wasmClient?.isReady(preferredGender));

    const useDeviceWasmPath =
      pinnedTransport === "wasm_tts" ||
      (!hasPlayedServerVoice(voice) &&
        (doesWasmMatchRequestedVoiceTimbre(voice.requestedVoiceId) ||
          !getBrowserOnlineStatus()) &&
        (shouldSkipBackendTtsForVoice(voice, hasPhonicsCacheTarget, {
          isPrivateBook,
          isPhonics: true,
          targetKind:
            hasPhonicsCacheTarget && !isPrivateBook
              ? undefined
              : "phonics_uncached",
        }) ||
          (!hasLiveServerTts && wasmReady)));

    if (useDeviceWasmPath) {
      // Streaming shares model initialization with interactive playback, so the
      // lesson can warm up even when the device voice has not loaded yet.
      if (!wasmClient) return;
      const streamClient = wasmClient as unknown as WasmPhonicsStreamClientLike;
      if (typeof streamClient.synthesizePhonicsStream !== "function") return;
      const wasmStepsKey = buildWasmPhonicsStepsCacheKey(
        preferredGender,
        voice,
        lesson.steps,
      );
      const existingCached = getSharedWasmPhonicsEntry(wasmStepsKey);
      if (existingCached?.complete) return;

      const inFlightKey = `wasm::${wasmStepsKey}`;
      const existingTask = SHARED_IN_FLIGHT_PHONICS_PREFETCH.get(inFlightKey);
      if (existingTask) {
        await existingTask;
        return;
      }

      const prefetchController = new AbortController();
      const onOuterAbort = () => prefetchController.abort();
      if (options.signal) {
        if (options.signal.aborted) return;
        options.signal.addEventListener("abort", onOuterAbort, { once: true });
      }
      SHARED_IN_FLIGHT_PHONICS_CONTROLLERS.set(inFlightKey, prefetchController);

      const task = (async () => {
        try {
          const cachedPartial = getSharedWasmPhonicsEntry(wasmStepsKey);
          let resumeFromIdx = 0;
          while (
            resumeFromIdx < lesson.steps.length &&
            cachedPartial?.steps[resumeFromIdx] !== undefined
          ) {
            resumeFromIdx += 1;
          }
          if (resumeFromIdx >= lesson.steps.length) return;
          const pendingSteps = lesson.steps.slice(resumeFromIdx);
          await streamClient.synthesizePhonicsStream!(
            pendingSteps.map((s) => ({
              index: s.index,
              kind: s.kind,
              spokenText: s.spokenText.normalize("NFC"),
              pauseAfterMs: s.pauseAfterMs,
            })),
            {
              gender: preferredGender,
              region: voice.region,
              speed: voice.speed,
              unitCacheScope: phonicsUnitScope(voice),
              priority: "low",
              signal: prefetchController.signal,
              onStepReady: (evt) => {
                if (prefetchController.signal.aborted) return;
                upsertSharedWasmPhonicsStep(
                  wasmStepsKey,
                  lesson.steps.length,
                  resumeFromIdx + evt.sequenceIndex,
                  {
                    stepIndex: evt.stepIndex,
                    blob: new Blob([evt.wavBuffer], { type: "audio/wav" }),
                    durationSeconds: evt.durationSeconds,
                    unitStarts: evt.unitStarts,
                  },
                );
              },
            },
          );
        } catch {
          // Best-effort warmup only; never disturb active playback.
        }
      })();
      SHARED_IN_FLIGHT_PHONICS_PREFETCH.set(inFlightKey, task);
      try {
        await task;
      } finally {
        options.signal?.removeEventListener("abort", onOuterAbort);
        if (
          SHARED_IN_FLIGHT_PHONICS_CONTROLLERS.get(inFlightKey) ===
          prefetchController
        ) {
          SHARED_IN_FLIGHT_PHONICS_CONTROLLERS.delete(inFlightKey);
        }
        if (SHARED_IN_FLIGHT_PHONICS_PREFETCH.get(inFlightKey) === task) {
          SHARED_IN_FLIGHT_PHONICS_PREFETCH.delete(inFlightKey);
        }
      }
      return;
    }

    if (options.deviceWasmOnly) return;
    if (typeof this.speech.synthesizePhonics !== "function") return;
    // An unavailable live worker can still serve the selected voice from its
    // catalog cache. Do not replace that timbre with another WASM model.
    if (!hasLiveServerTts && !hasPhonicsCacheTarget) return;

    const phonicsKey = buildBackendPhonicsCacheKey(voice, lesson.steps);
    if (
      this.phonicsCache.has(phonicsKey) ||
      getSharedBackendPhonics(phonicsKey)
    ) {
      return;
    }

    const existing = pendingBackendPhonics.get(phonicsKey);
    if (existing) {
      await existing.task;
      return;
    }

    const normalizedSteps = lesson.steps.map((s) => ({
      id: s.id,
      spokenText: s.spokenText.normalize("NFC"),
      pauseAfterMs: backendPhonicsPauseMs(s),
    }));
    const phonicsCacheMeta = this.resolveCacheMeta(
      options,
      options.cacheScope ?? "COACHING",
      true,
    );

    // A tap on this exact lesson can take over the warmup before React
    // cleans up the idle effect. Stop, expiry and navigation must still
    // cancel the request through the foreground turn's signal.
    const controller = new AbortController();
    let owner = options.signal;
    const cancel = () => {
      if (pendingBackendPhonics.get(phonicsKey)?.cancel === cancel)
        pendingBackendPhonics.delete(phonicsKey);
      controller.abort();
    };
    const transferTo = (signal: AbortSignal) => {
      owner?.removeEventListener("abort", cancel);
      owner = signal;
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
    };
    owner?.addEventListener("abort", cancel, { once: true });
    const task = (async () => {
      try {
        const synthesized = await this.speech.synthesizePhonics!(
          normalizedSteps,
          {
            voiceId: voice.requestedVoiceId ?? undefined,
            speed: voice.speed,
            ...(voice.bypassSessionLock ? { bypassSessionLock: true } : {}),
            ...phonicsCacheMeta,
            signal: controller.signal,
          },
        );
        if (controller.signal.aborted) return;
        this.cachePhonics(phonicsKey, synthesized, voice.cacheVoiceId);
      } catch {
        // Best-effort warmup only; never disturb active playback.
      }
    })();
    pendingBackendPhonics.set(phonicsKey, { task, transferTo, cancel });
    try {
      await task;
    } finally {
      owner?.removeEventListener("abort", cancel);
      if (pendingBackendPhonics.get(phonicsKey)?.task === task)
        pendingBackendPhonics.delete(phonicsKey);
    }
  };

  private async tryPlayBundledStaticVoicePreview(
    operation: Operation,
    options: {
      readonly utteranceKind?: string;
      readonly bypassSessionLock?: boolean;
      readonly onPlay?: (duration: number) => void;
      readonly onTimeUpdate?: (currentTime: number, duration: number) => void;
      readonly onWordChange?: (index: number) => void;
      readonly onEnded?: () => void;
    },
    words?: readonly string[],
    canMapWords = false,
  ): Promise<boolean> {
    if (this.isSessionPinnedToDeviceTts(operation)) return false;
    const preferWarmWasmPreview =
      shouldSkipBackendTtsForVoice(operation.voice, false) &&
      hasWasmVietnameseTts() &&
      getBrowserWasmTtsClient().isReady(
        resolveVoiceGender(
          operation.voice.requestedVoiceId ?? operation.voice.cacheVoiceId,
        ),
      );
    if (
      preferWarmWasmPreview ||
      options.utteranceKind !== "voice_preview" ||
      !operation.voice.bypassSessionLock ||
      operation.voice.provider !== "local" ||
      !/^local_(?:north|central|south)_[a-z_]+$/.test(
        operation.voice.cacheVoiceId,
      ) ||
      typeof window === "undefined" ||
      typeof fetch !== "function" ||
      (process.env.NODE_ENV === "test" &&
        typeof (fetch as { mock?: unknown }).mock === "undefined")
    ) {
      return false;
    }
    try {
      const origin = window.location?.origin ?? "";
      if (!origin.startsWith("http://") && !origin.startsWith("https://")) {
        return false;
      }
      const previewUrl = `${origin}/audio/voice-previews/${operation.voice.cacheVoiceId}.mp3`;
      const blob = await fetchPrecomputedCatalogAudio(
        previewUrl,
        operation.controller.signal,
      );
      this.ensure(operation);
      if (!blob) return false;
      recordTtsEngineUsage({
        provider: "catalog_cache",
        fallbackUsed: false,
        fallbackReason: null,
        voiceId: operation.voice.requestedVoiceId,
        voiceGender: resolveVoiceGender(operation.voice.requestedVoiceId),
      });
      this.setFallbackNotice(null);
      const rate = computeEffectivePlaybackRate(operation.voice.speed, 1.0);
      const timings =
        words && words.length > 0
          ? buildProportionalWordTimings(
              words,
              Math.max(1.2, (blob.size * 8) / 64_000),
            )
          : undefined;
      await this.playAudio(
        operation,
        blob,
        timings,
        0,
        (duration) => this.started(operation, () => options.onPlay?.(duration)),
        timings
          ? (index) => {
              if (canMapWords) options.onWordChange?.(index);
            }
          : undefined,
        options.onTimeUpdate
          ? (time, duration) => options.onTimeUpdate?.(time, duration)
          : undefined,
        rate,
      );
      this.ensure(operation);
      options.onEnded?.();
      return true;
    } catch (err) {
      this.ensure(operation);
      if (isAbort(err) || isNotAllowedError(err)) {
        throw err;
      }
      return false;
    }
  }

  play = (text: string, options: SpeechPlayOptions = {}): Promise<void> =>
    this.run(
      options,
      async (operation) => {
        operation.echoReference =
          options.wordSample || options.utteranceKind === "page_sample"
            ? this.sampleEcho
            : options.coaching
              ? this.cueEcho
              : undefined;
        const spokenText = options.wordSample
          ? normalizeVietnameseWord(text)
          : text.normalize("NFC");
        if (!spokenText.trim()) throw unavailable();
        const kind =
          options.utteranceKind ??
          (options.wordSample
            ? "word_sample"
            : options.coaching
              ? "coaching"
              : "prompt");
        if (options.deviceOnly || operation.deviceTeacherTransport) {
          await this.playDeviceFallbackSpeech(operation, spokenText, {
            wordSample: options.wordSample,
            onStart: (duration) =>
              this.started(operation, () => options.onPlay?.(duration)),
            onTime: options.onTimeUpdate,
            onTransportChosen: (transport) =>
              this.auditUtterance(
                operation,
                kind,
                spokenText,
                resolveDeviceVoice(operation.voice, transport),
              ),
          });
          this.ensure(operation);
          options.onEnded?.();
          return;
        }

        let utteranceAudited = false;
        const recordActualUtterance = (served?: {
          readonly provider?: string | null;
          readonly voiceId?: string | null;
          readonly region?: string | null;
          readonly modelVersion?: string | null;
        }) => {
          if (utteranceAudited) return;
          utteranceAudited = true;
          this.auditUtterance(operation, kind, spokenText, served);
        };

        const isEphemeral = operation.ephemeral;
        if (
          !isEphemeral &&
          options.wordSample &&
          (await this.tryPlayTier0WordSlice(operation, spokenText, options))
        ) {
          recordActualUtterance({
            provider: operation.voice.provider,
            voiceId: operation.voice.cacheVoiceId,
          });
          return;
        }

        if (
          !isStaticVoicePreviewEnabled() &&
          (!getBrowserOnlineStatus() ||
            isPermanentlyHostedLocalUnconfigured()) &&
          BUNDLED_PREVIEW_GREETING_RE.test(spokenText.trim()) &&
          (await this.tryPlayBundledStaticVoicePreview(operation, options))
        ) {
          recordActualUtterance({
            provider: "local",
            voiceId: operation.voice.cacheVoiceId,
          });
          return;
        }

        const dynamicUncached = isDynamicUncachedPrompt(spokenText, options);
        const isPrivateBook = Boolean(
          options.cacheScope === "PRIVATE" ||
          ((options.isPrivateBook ?? this.defaultCacheContext?.isPrivateBook) &&
            !options.precomputedAudioUrl &&
            !options.coaching &&
            options.cacheScope !== "COACHING"),
        );
        const hasCacheTarget =
          !isEphemeral &&
          !dynamicUncached &&
          !isPrivateBook &&
          Boolean(
            options.precomputedAudioUrl ||
            options.bookId ||
            options.pageId ||
            options.pageRevisionId ||
            options.coaching ||
            options.wordSample ||
            options.cacheScope === "CATALOG" ||
            options.cacheScope === "COACHING" ||
            this.defaultCacheContext?.bookId ||
            this.defaultCacheContext?.pageId ||
            this.defaultCacheContext?.pageRevisionId,
          );
        let useDeviceTts =
          this.isSessionPinnedToDeviceTts(operation) ||
          shouldRouteOperationToDeviceTts(operation, hasCacheTarget, {
            isPrivateBook,
            targetKind: hasCacheTarget ? undefined : "short_uncached",
          });

        // Tier 1: Precomputed verified-catalog MP3 URL (gated strictly to matching locked voice & public books
        // and skipped when the session is pinned to on-device TTS so voice never mismatches phonics/guidance).
        if (
          !useDeviceTts &&
          this.canUsePrecomputedCatalogUrl(operation, options, false)
        ) {
          const precomputedBlob = await fetchPrecomputedCatalogAudio(
            options.precomputedAudioUrl!,
            operation.controller.signal,
          );
          this.ensure(operation);
          if (precomputedBlob) {
            recordTtsEngineUsage({
              provider: "catalog_cache",
              fallbackUsed: false,
              fallbackReason: null,
              voiceId: operation.voice.requestedVoiceId,
              voiceGender: resolveVoiceGender(operation.voice.requestedVoiceId),
            });
            recordActualUtterance({
              provider: "local",
              voiceId:
                options.precomputedVoiceId?.trim() || DEFAULT_LOCAL_VOICE_ID,
            });
            this.setFallbackNotice(null);
            try {
              const precomputedPlaybackRate = computeEffectivePlaybackRate(
                operation.voice.speed,
                options.precomputedCachedSpeed ??
                  inferPrecomputedCatalogUrlSpeed(options.precomputedAudioUrl),
              );
              await this.playAudio(
                operation,
                precomputedBlob,
                undefined,
                0,
                (duration) =>
                  this.started(operation, () => options.onPlay?.(duration)),
                undefined,
                (time, duration) => options.onTimeUpdate?.(time, duration),
                precomputedPlaybackRate,
              );
              this.ensure(operation);
              options.onEnded?.();
              return;
            } catch (precomputedError) {
              this.ensure(operation);
              if (
                isAbort(precomputedError) ||
                isNotAllowedError(precomputedError) ||
                precomputedError instanceof PartialPlaybackError
              ) {
                if (isNotAllowedError(precomputedError)) {
                  this.setFallbackNotice(AUTOPLAY_BLOCKED_NOTICE);
                }
                throw precomputedError;
              }
              // Fall through cleanly to backend / Android native / browser TTS.
            }
          }
        }

        let elapsed = 0;
        let completedChunks = 0;
        const chunks = this.splitShortChunks(
          spokenText,
          operation.voice,
          Boolean(options.wordSample),
          hasCacheTarget,
        );

        const fetchChunk = async (
          chunkText: string,
          chunkIndex: number,
          audioFormat?: TtsAudioFormat,
        ): Promise<{
          audio: Blob;
          usedFallbackVoice: boolean;
          cachedSpeed: number | null;
          key: string;
        }> => {
          const normalized = chunkText.normalize("NFC");
          const makeKey = () =>
            shortAudioKey(
              operation.voice,
              normalized,
              Boolean(options.wordSample),
            );
          const shortKey = makeKey();
          const cachedShort =
            !isEphemeral && audioFormat === undefined
              ? this.findShortCacheEntry(
                  operation.voice,
                  normalized,
                  Boolean(options.wordSample),
                )
              : null;
          if (cachedShort) {
            return {
              audio: cachedShort.audio,
              usedFallbackVoice: cachedShort.usedFallbackVoice,
              cachedSpeed: cachedShort.cachedSpeed,
              key: cachedShort.key,
            };
          }
          const pendingPrefetch =
            !isEphemeral && audioFormat === undefined
              ? this.inFlightShortPrefetch.get(shortKey)
              : undefined;
          if (pendingPrefetch) {
            const prefetched = await this.wait(operation, pendingPrefetch);
            this.ensure(operation);
            if (prefetched) {
              return {
                audio: prefetched.audio,
                usedFallbackVoice: prefetched.usedFallbackVoice,
                cachedSpeed: prefetched.cachedSpeed,
                key: shortKey,
              };
            }
          }
          const cacheMeta = this.resolveCacheMeta(
            options,
            options.wordSample ? "CATALOG" : "COACHING",
            true,
          );
          const sharedInFlightResolver: {
            resolve:
              | ((
                  val: {
                    readonly audio: Blob;
                    readonly usedFallbackVoice: boolean;
                    readonly cachedSpeed: number | null;
                  } | null,
                ) => void)
              | null;
          } = { resolve: null };
          let sharedInFlightPromise: Promise<{
            readonly audio: Blob;
            readonly usedFallbackVoice: boolean;
            readonly cachedSpeed: number | null;
          } | null> | null = null;
          if (!isEphemeral && audioFormat === undefined) {
            sharedInFlightPromise = new Promise((resolve) => {
              sharedInFlightResolver.resolve = resolve;
            });
            this.inFlightShortPrefetch.set(shortKey, sharedInFlightPromise);
          }
          let source: Blob;
          let forcedFallbackVoice = false;
          try {
            try {
              source = await this.wait(
                operation,
                this.speech.synthesize(normalized, {
                  voiceId: operation.voice.requestedVoiceId ?? undefined,
                  speed: operation.voice.speed,
                  wordSample: Boolean(options.wordSample),
                  ...(audioFormat ? { audioFormat } : {}),
                  ...(operation.voice.bypassSessionLock
                    ? { bypassSessionLock: true }
                    : {}),
                  ...(operation.voice.utteranceKind === "voice_preview"
                    ? { timeoutMs: resolveVoicePreviewTimeoutMs() }
                    : {}),
                  ...cacheMeta,
                  signal: operation.controller.signal,
                }),
              );
            } catch (error) {
              this.ensure(operation);
              if (isAbort(error)) throw error;
              if (
                chunkIndex === 0 &&
                shouldRetryBackendWithGoogleTts(operation, error)
              ) {
                if (operation.voice.sessionId) {
                  approveSessionVoiceSwitch(operation.voice.sessionId);
                }
                const googleVoiceId = mapLocalVoiceToGoogleBackup(
                  operation.voice.requestedVoiceId,
                  operation.voice.region,
                );
                source = await this.wait(
                  operation,
                  this.speech.synthesize(normalized, {
                    voiceId: googleVoiceId,
                    speed: operation.voice.speed,
                    wordSample: Boolean(options.wordSample),
                    ...(audioFormat ? { audioFormat } : {}),
                    ...(operation.voice.bypassSessionLock
                      ? { bypassSessionLock: true }
                      : {}),
                    ...cacheMeta,
                    signal: operation.controller.signal,
                  }),
                );
                this.ensure(operation);
                this.promoteOperationToGoogleVoice(operation, googleVoiceId);
                forcedFallbackVoice = true;
              } else {
                throw error;
              }
            }
            this.ensure(operation);
            const resolvedKey = makeKey();
            const sourceMeta = getSynthesizedAudioMeta(source);
            const cachedSpeed = sourceMeta?.cachedSpeed ?? null;
            const usedFallbackVoice =
              forcedFallbackVoice ||
              !matchesRequestedVoice(operation.voice.cacheVoiceId, sourceMeta);
            if (options.wordSample && sourceMeta?.provider !== "wasm_tts") {
              source = await this.wait(
                operation,
                prepareWordSampleAudio(source),
              );
              if (sourceMeta) {
                setSynthesizedAudioMeta(source, sourceMeta);
              }
            }
            const cachedEntry = {
              audio: source,
              usedFallbackVoice,
              cachedSpeed,
            };
            if (!isEphemeral && !usedFallbackVoice) {
              this.cacheShort(resolvedKey, cachedEntry);
            }
            sharedInFlightResolver.resolve?.(
              !isEphemeral && !usedFallbackVoice && resolvedKey === shortKey
                ? cachedEntry
                : null,
            );
            sharedInFlightResolver.resolve = null;
            return {
              audio: source,
              usedFallbackVoice,
              cachedSpeed,
              key: resolvedKey,
            };
          } finally {
            sharedInFlightResolver.resolve?.(null);
            if (
              sharedInFlightPromise &&
              this.inFlightShortPrefetch.get(shortKey) === sharedInFlightPromise
            ) {
              this.inFlightShortPrefetch.delete(shortKey);
            }
          }
        };

        let nextPrefetch: Promise<{
          audio: Blob;
          usedFallbackVoice: boolean;
          cachedSpeed: number | null;
          key: string;
        }> | null = null;

        const preferWarmWasmPreview =
          operation.voice.utteranceKind === "voice_preview" &&
          shouldSkipBackendTtsForVoice(operation.voice, false) &&
          hasWasmVietnameseTts() &&
          getBrowserWasmTtsClient().isReady(
            resolveVoiceGender(
              operation.voice.requestedVoiceId ?? operation.voice.cacheVoiceId,
            ),
          );
        const staticPreview: StaticVoicePreviewEntry | null =
          !isEphemeral &&
          !options.wordSample &&
          !preferWarmWasmPreview &&
          operation.voice.provider === "local" &&
          isStaticVoicePreviewEnabled()
            ? resolveStaticVoicePreview(
                operation.voice.requestedVoiceId ??
                  operation.voice.cacheVoiceId,
                spokenText,
              )
            : null;
        if (
          staticPreview &&
          !this.findShortCacheEntry(
            operation.voice,
            spokenText.normalize("NFC"),
            false,
          )
        ) {
          const playStaticPreviewBlob = async (blob: Blob): Promise<void> => {
            recordTtsEngineUsage({
              provider: "local",
              fallbackUsed: false,
              fallbackReason: null,
              voiceId: staticPreview.voiceId,
              voiceGender: resolveVoiceGender(staticPreview.voiceId),
            });
            recordActualUtterance({
              provider: "local",
              voiceId: staticPreview.voiceId,
              region: staticPreview.region,
              modelVersion: staticPreview.modelVersion,
            });
            this.setFallbackNotice(null);
            const playbackRate = computeEffectivePlaybackRate(
              operation.voice.speed,
              staticPreview.cachedSpeed,
            );
            await this.playAudio(
              operation,
              blob,
              undefined,
              0,
              (duration) =>
                this.started(operation, () => options.onPlay?.(duration)),
              undefined,
              (time, duration) => options.onTimeUpdate?.(time, duration),
              playbackRate,
            );
            this.ensure(operation);
            options.onEnded?.();
          };

          if (this.shouldUseImmediateOfflineStaticPreview(operation.voice)) {
            const staticBlob = await this.wait(
              operation,
              fetchStaticVoicePreviewBlob(
                staticPreview,
                operation.controller.signal,
              ),
            );
            this.ensure(operation);
            if (staticBlob) {
              await playStaticPreviewBlob(staticBlob);
              return;
            }
          } else {
            const staticBlobPromise =
              fetchStaticVoicePreviewBlob(staticPreview);
            const backendPreviewPromise = fetchChunk(spokenText, 0);
            backendPreviewPromise.catch(() => undefined);
            const raceOutcome = await this.raceBackendWithStaticPreview(
              backendPreviewPromise,
              operation.controller.signal,
            );
            this.ensure(operation);
            if (raceOutcome.kind === "backend") {
              const servedMeta = getSynthesizedAudioMeta(
                raceOutcome.value.audio,
              );
              if (!servedMeta) {
                recordTtsEngineUsage({
                  provider: "local",
                  fallbackUsed: raceOutcome.value.usedFallbackVoice,
                  fallbackReason: null,
                  voiceId: staticPreview.voiceId,
                  voiceGender: resolveVoiceGender(staticPreview.voiceId),
                });
              }
              useDeviceTts = false;
              nextPrefetch = Promise.resolve(raceOutcome.value);
            } else if (raceOutcome.kind === "backend_error") {
              if (
                isAbort(raceOutcome.error) ||
                isAuthOrValidationError(raceOutcome.error)
              ) {
                throw raceOutcome.error;
              }
              recordIfLocalUnconfiguredError(raceOutcome.error);
              const staticBlob = await this.wait(operation, staticBlobPromise);
              this.ensure(operation);
              if (staticBlob) {
                await playStaticPreviewBlob(staticBlob);
                return;
              }
              nextPrefetch = Promise.reject(raceOutcome.error);
              nextPrefetch.catch(() => undefined);
            } else {
              const staticBlob = await this.wait(operation, staticBlobPromise);
              this.ensure(operation);
              if (staticBlob) {
                await playStaticPreviewBlob(staticBlob);
                return;
              }
              nextPrefetch = backendPreviewPromise;
              useDeviceTts = false;
            }
          }
        }

        for (let idx = 0; idx < chunks.length; idx += 1) {
          const chunk = chunks[idx];
          await this.waitIfPaused(operation);
          this.ensure(operation);
          const onStart = (duration: number) =>
            this.started(operation, () => options.onPlay?.(duration));
          const onTime = (time: number, duration: number) =>
            options.onTimeUpdate?.(elapsed + time, elapsed + duration);

          if (useDeviceTts) {
            if (
              completedChunks === 0 &&
              (await this.tryPlayBundledStaticVoicePreview(operation, options))
            ) {
              return;
            }
            elapsed += await this.playDeviceFallbackSpeech(
              operation,
              chunk.text,
              {
                wordSample: Boolean(options.wordSample),
                onStart,
                onTime,
                onTransportChosen: (transport) =>
                  recordActualUtterance(
                    resolveDeviceVoice(operation.voice, transport),
                  ),
              },
            );
            completedChunks += 1;
            continue;
          }

          let fetched: {
            audio: Blob;
            usedFallbackVoice: boolean;
            cachedSpeed: number | null;
            key: string;
          };
          try {
            fetched = await (nextPrefetch ?? fetchChunk(chunk.text, idx));
            nextPrefetch = null;
            this.ensure(operation);
          } catch (error) {
            nextPrefetch = null;
            this.ensure(operation);
            if (isAbort(error)) throw error;
            recordIfLocalUnconfiguredError(error);
            if (
              !hasCacheTarget &&
              (isLocalVoiceUnconfiguredError(error) ||
                isHostedNoLiveServerTts(error, operation.voice))
            ) {
              markSessionLocalVoiceUnconfiguredMiss(
                operation.voice.requestedVoiceId ??
                  operation.voice.cacheVoiceId,
                "short_uncached",
              );
            }
            if (
              completedChunks === 0 &&
              Boolean(options.bypassSessionLock) &&
              BUNDLED_PREVIEW_GREETING_RE.test(spokenText.trim()) &&
              isTechnicalServerOutage(error) &&
              (await this.tryPlayBundledStaticVoicePreview(operation, options))
            ) {
              recordActualUtterance({
                provider: "local",
                voiceId: operation.voice.cacheVoiceId,
              });
              return;
            }
            if (
              !operation.started &&
              canUseAllowedDeviceFallbackTts(operation, error)
            ) {
              useDeviceTts = true;
              elapsed += await this.playDeviceFallbackSpeech(
                operation,
                chunk.text,
                {
                  wordSample: Boolean(options.wordSample),
                  onStart,
                  onTime,
                  onTransportChosen: (transport) =>
                    recordActualUtterance(
                      resolveDeviceVoice(operation.voice, transport),
                    ),
                },
              );
              completedChunks += 1;
              continue;
            }
            this.setFallbackNotice(getLockedVoiceUnavailableNotice());
            throw unavailable();
          }

          const servedMeta = getSynthesizedAudioMeta(fetched.audio);
          recordActualUtterance({
            provider: servedMeta?.provider ?? operation.voice.provider,
            voiceId:
              servedMeta?.resolvedVoiceId ?? operation.voice.cacheVoiceId,
            region: servedMeta?.region ?? operation.voice.region,
            modelVersion:
              servedMeta?.modelVersion ?? operation.voice.modelVersion,
          });

          // Prefetch the next sentence in parallel while the current sentence plays!
          if (idx + 1 < chunks.length) {
            nextPrefetch = fetchChunk(chunks[idx + 1].text, idx + 1);
            // Suppress unhandled rejection if playback aborts before nextPrefetch is awaited
            nextPrefetch.catch(() => undefined);
          }

          this.setFallbackNotice(
            fetched.usedFallbackVoice ? getServerFallbackVoiceNotice() : null,
          );
          try {
            const playbackRate = computeEffectivePlaybackRate(
              operation.voice.speed,
              fetched.cachedSpeed,
            );
            elapsed += await this.playAudio(
              operation,
              fetched.audio,
              undefined,
              0,
              onStart,
              undefined,
              onTime,
              playbackRate,
            );
            completedChunks += 1;
          } catch (error) {
            this.ensure(operation);
            if (isAbort(error) || error instanceof PartialPlaybackError)
              throw error;
            if (isNotAllowedError(error)) {
              // Autoplay gesture blocked: keep valid cached audio intact and prompt tap-to-play.
              this.setFallbackNotice(AUTOPLAY_BLOCKED_NOTICE);
              throw error;
            }
            const existingShort = this.shortCache.get(fetched.key);
            if (existingShort) {
              this.shortCacheBytes = Math.max(
                0,
                this.shortCacheBytes - existingShort.audio.size,
              );
              this.shortCache.delete(fetched.key);
            }
            if (error instanceof CompressedAudioDecodeError) {
              try {
                const wavRetry = await fetchChunk(chunk.text, idx, "wav");
                if (
                  wavRetry.audio.type.trim().length > 0 &&
                  !isWavAudioBlob(wavRetry.audio)
                ) {
                  this.setFallbackNotice(getLockedVoiceUnavailableNotice());
                  throw unavailable();
                }
                this.setFallbackNotice(
                  wavRetry.usedFallbackVoice
                    ? getServerFallbackVoiceNotice()
                    : null,
                );
                const wavPlaybackRate = computeEffectivePlaybackRate(
                  operation.voice.speed,
                  wavRetry.cachedSpeed,
                );
                elapsed += await this.playAudio(
                  operation,
                  wavRetry.audio,
                  undefined,
                  0,
                  onStart,
                  undefined,
                  onTime,
                  wavPlaybackRate,
                );
                completedChunks += 1;
                continue;
              } catch (wavError) {
                this.ensure(operation);
                if (
                  isAbort(wavError) ||
                  isNotAllowedError(wavError) ||
                  wavError instanceof PartialPlaybackError
                ) {
                  if (isNotAllowedError(wavError)) {
                    this.setFallbackNotice(AUTOPLAY_BLOCKED_NOTICE);
                  }
                  throw wavError;
                }
                this.setFallbackNotice(getLockedVoiceUnavailableNotice());
                throw unavailable();
              }
            }
            this.setFallbackNotice(getLockedVoiceUnavailableNotice());
            throw error;
          }
        }
        this.ensure(operation);
        options.onEnded?.();
      },
      Infinity,
      options.speedScale,
      Boolean(
        options.bypassSessionLock ||
        this.defaultCacheContext?.bypassSessionLock,
      ),
      options.utteranceKind,
      options.startBy,
      Boolean(options.coaching && !options.wordSample),
    );

  playPhonicsLesson = (
    lesson: SupportedPhonicsLessonPlan,
    source: PhonicsPlayOptions = {},
  ): Promise<void> => {
    const options = this.phonicsSource(source);
    return this.run(
      options,
      async (operation) => {
        if (!lesson.steps.length) throw unavailable();
        // The final audible spelling step can be the word the child is
        // asked to read next. Preserve only naturally ended short clips.
        operation.echoReference = this.sampleEcho;
        // Khoảng nghỉ thuộc bước vừa phát. Bước cuối kết thúc ngay để giao diện có thể chuyển
        // sang nghe bé hoặc mở lời giải.
        const waitAfterStep = async (step: PhonicsLessonStep) => {
          if (step === lesson.steps.at(-1)) return;
          const gap = clampPhonicsStepPauseMs(step.pauseAfterMs);
          if (!gap) return;
          await this.wait(
            operation,
            new Promise<void>((resolve) => window.setTimeout(resolve, gap)),
          );
        };
        const phonicsPreview = lesson.steps.map((s) => s.spokenText).join(" ");
        let phonicsAudited = false;
        const recordPhonicsUtterance = (served?: {
          readonly provider?: string | null;
          readonly voiceId?: string | null;
          readonly region?: string | null;
          readonly modelVersion?: string | null;
        }) => {
          if (phonicsAudited) return;
          phonicsAudited = true;
          this.auditUtterance(
            operation,
            "phonics_lesson",
            phonicsPreview,
            served,
          );
        };

        const isEphemeral = operation.ephemeral;
        const checkManualVoice = (
          audio: Blob,
          lessonAudio?: SynthesizedPhonicsSpeech,
        ) => {
          if (operation.manualPhonicsDeadline === undefined) return;
          const expected = operation.voice.cacheVoiceId;
          if (
            !matchesRequestedVoice(expected, lessonAudio) ||
            !matchesRequestedVoice(expected, getSynthesizedAudioMeta(audio))
          ) {
            this.setFallbackNotice(getLockedVoiceUnavailableNotice());
            throw unavailable();
          }
        };
        const playPhonicsOnDevice = async () => {
          const preferredGender = resolveVoiceGender(
            operation.voice.requestedVoiceId,
          );
          let wasmFailed = false;
          const transportKey = this.sessionTransportKey(operation);
          const pinnedTransport =
            operation.deviceTeacherTransport ??
            (transportKey
              ? (getSessionDeviceTransport(transportKey) ??
                this.sessionDeviceTransport.get(transportKey) ??
                null)
              : null);
          const canTrySingleWavWasm =
            hasWasmVietnameseTts() &&
            (pinnedTransport === "wasm_tts" ||
              (!pinnedTransport && !isAndroidNativeSpeechAvailable()));

          if (canTrySingleWavWasm) {
            const wasmClient = getBrowserWasmTtsClient();
            const streamClient =
              wasmClient as unknown as WasmPhonicsStreamClientLike;
            const wasmStepsKey = buildWasmPhonicsStepsCacheKey(
              preferredGender,
              operation.voice,
              lesson.steps,
            );
            // Tách phần đánh vần của chính từ khỏi cụm ví dụ cuối. Hai bài cùng từ có thể dùng
            // lại âm vần mà vẫn phát đúng ngữ cảnh riêng.
            const coreWasmSteps = lesson.steps.filter(
              (s) => s.kind !== "context_phrase",
            );
            const hasTrailingContextStep =
              coreWasmSteps.length > 0 &&
              coreWasmSteps.length < lesson.steps.length &&
              lesson.steps
                .slice(coreWasmSteps.length)
                .every((s) => s.kind === "context_phrase");
            const coreWasmStepsKey = hasTrailingContextStep
              ? buildWasmPhonicsStepsCacheKey(
                  preferredGender,
                  operation.voice,
                  coreWasmSteps,
                )
              : null;
            const recordWasmPhonicsUsage = () => {
              if (operation.deviceTransport === "wasm_tts") return;
              operation.deviceTransport = "wasm_tts";
              const isUnconfiguredHosted =
                isPermanentlyHostedLocalUnconfigured();
              const timbreMatches =
                Boolean(operation.deviceTeacherTransport) ||
                doesWasmMatchRequestedVoiceTimbre(
                  operation.voice.requestedVoiceId ??
                    operation.voice.cacheVoiceId,
                );
              const usedFallback =
                !operation.deviceTeacherTransport &&
                (!timbreMatches || !isUnconfiguredHosted);
              const actualVoice = resolveDeviceVoice(
                operation.voice,
                "wasm_tts",
              );
              this.pinSessionToDeviceTts(operation, "wasm_tts");
              recordTtsEngineUsage({
                provider: "wasm_tts",
                fallbackUsed: usedFallback,
                fallbackReason: usedFallback ? "LOCAL_TTS_UNAVAILABLE" : null,
                voiceId: actualVoice.voiceId,
                voiceGender: preferredGender,
              });
              recordPhonicsUtterance(actualVoice);
              this.setFallbackNotice(
                timbreMatches
                  ? null
                  : "Giọng đã chọn chưa sẵn sàng. Đang dùng giọng dự phòng trên máy.",
              );
            };
            // Preempt any low-priority background phonics prefetch immediately so
            // the single-threaded WASM worker serves the user's click with 0 queue lag.
            abortAllInFlightWasmPhonicsPrefetches();

            const cachedStepsEntry = isEphemeral
              ? null
              : getSharedWasmPhonicsEntry(wasmStepsKey);

            // Fast path 1: Complete lesson already in SHARED_WASM_PHONICS_STEPS_CACHE (<20ms start)
            if (
              cachedStepsEntry &&
              cachedStepsEntry.complete &&
              hasEveryPhonicsStep(cachedStepsEntry.steps, lesson.steps.length)
            ) {
              let playNotified = false;
              try {
                const totalEstimatedDuration = cachedStepsEntry.steps.reduce(
                  (sum, item) => sum + (item?.durationSeconds ?? 0),
                  0,
                );
                let cachedElapsed = 0;
                for (let sIdx = 0; sIdx < lesson.steps.length; sIdx += 1) {
                  await this.waitIfPaused(operation);
                  this.ensure(operation);
                  const step = lesson.steps[sIdx];
                  const stepAudio = cachedStepsEntry.steps[sIdx];
                  const trackUnit = trackPhonicsUnit(
                    options,
                    step,
                    stepAudio.unitStarts,
                  );
                  const playedDur = await this.playAudio(
                    operation,
                    stepAudio.blob,
                    undefined,
                    0,
                    (duration) => {
                      recordWasmPhonicsUsage();
                      options.onStepChange?.(step.index, step);
                      this.started(operation, () => {
                        if (!playNotified) {
                          playNotified = true;
                          options.onPlay?.(
                            totalEstimatedDuration > 0
                              ? totalEstimatedDuration
                              : duration,
                          );
                        }
                      });
                    },
                    undefined,
                    (currentTime, duration) => {
                      trackUnit(currentTime);
                      options.onTimeUpdate?.(
                        cachedElapsed + currentTime,
                        Math.max(
                          totalEstimatedDuration,
                          cachedElapsed + duration,
                        ),
                      );
                    },
                    1,
                  );
                  cachedElapsed +=
                    playedDur > 0 ? playedDur : stepAudio.durationSeconds;
                }
                this.ensure(operation);
                options.onEnded?.();
                return;
              } catch (cachedWasmErr) {
                this.ensure(operation);
                if (
                  isAbort(cachedWasmErr) ||
                  isNotAllowedError(cachedWasmErr) ||
                  cachedWasmErr instanceof PartialPlaybackError
                ) {
                  throw cachedWasmErr;
                }
                // Evict corrupted cached entry and fall through to live synthesis.
                SHARED_WASM_PHONICS_STEPS_CACHE.delete(wasmStepsKey);
                if (playNotified) throw new PartialPlaybackError();
              }
            }

            // Fast path 2: Streaming step-by-step WASM synthesis (with <20ms lead-phoneme
            // micro-split on cold Step 0 so the first phoneme speaks immediately!)
            // Nếu bộ đọc tại chỗ trả âm thanh từng bước, có thể phát bước đầu trong khi các
            // bước sau đang được tạo. Hủy bài cũng hủy luồng này.
            if (typeof streamClient.synthesizePhonicsStream === "function") {
              let anyAudioPlayed = false;
              const streamController = new AbortController();
              const abortStream = () => streamController.abort();
              operation.controller.signal.addEventListener(
                "abort",
                abortStream,
                { once: true },
              );
              try {
                interface StepDeferred {
                  readonly promise: Promise<SharedWasmPhonicsStepBlob>;
                  resolve: (value: SharedWasmPhonicsStepBlob) => void;
                  reject: (reason: unknown) => void;
                  settled: boolean;
                }
                const makeDeferred = (): StepDeferred => {
                  let resolveFn!: (value: SharedWasmPhonicsStepBlob) => void;
                  let rejectFn!: (reason: unknown) => void;
                  const promise = new Promise<SharedWasmPhonicsStepBlob>(
                    (res, rej) => {
                      resolveFn = res;
                      rejectFn = rej;
                    },
                  );
                  promise.catch(() => undefined);
                  return {
                    promise,
                    resolve: resolveFn,
                    reject: rejectFn,
                    settled: false,
                  };
                };

                // Pre-seed any already-cached contiguous prefix steps (from full-lesson
                // cache OR from core-steps cache warmed by prefetchPhonics / ReadingScreen).
                const cachedCoreStepsEntry =
                  !isEphemeral && coreWasmStepsKey
                    ? getSharedWasmPhonicsEntry(coreWasmStepsKey)
                    : null;
                const preSeededSteps: SharedWasmPhonicsStepBlob[] = [];
                if (!isEphemeral) {
                  while (preSeededSteps.length < lesson.steps.length) {
                    const idx = preSeededSteps.length;
                    const preSeeded =
                      cachedStepsEntry?.steps[idx] ??
                      (idx < coreWasmSteps.length
                        ? cachedCoreStepsEntry?.steps[idx]
                        : undefined);
                    if (!preSeeded) break;
                    preSeededSteps.push(preSeeded);
                  }
                }
                const cachedPrefixCount = preSeededSteps.length;
                if (cachedPrefixCount === 0)
                  await this.prepareColdFallback(operation);

                // When Step 0 is cold and contains 2+ comma-separated units (e.g. "ư, ơ, nờ, ươn."),
                // split Unit 0 ("ư") into an instant lead_unit micro-step (<20ms from PHONICS_UNIT_CACHE!)
                // so spelling starts immediately while the remaining units synthesize in the background.
                const rawStep0 = lesson.steps[0];
                const step0Units =
                  cachedPrefixCount === 0 &&
                  rawStep0.kind !== "whole_syllable" &&
                  rawStep0.kind !== "context_phrase"
                    ? normalizePhonicsSpeechTextForTts(rawStep0.spokenText)
                        .replace(/[.!?…]+$/u, "")
                        .split(",")
                        .map((part) => part.trim())
                        .filter(Boolean)
                    : [];
                const splitColdStep0 =
                  cachedPrefixCount === 0 && step0Units.length >= 2;
                const LEAD_UNIT_PAUSE_MS = 75;

                interface PlaybackSlot {
                  readonly step: PhonicsLessonStep;
                  readonly unitOffset: number;
                  readonly deferred: StepDeferred;
                }

                const playbackSlots: PlaybackSlot[] = [];
                for (let sIdx = 0; sIdx < lesson.steps.length; sIdx += 1) {
                  const step = lesson.steps[sIdx];
                  if (sIdx === 0 && splitColdStep0) {
                    playbackSlots.push({
                      step,
                      unitOffset: 0,
                      deferred: makeDeferred(),
                    });
                    playbackSlots.push({
                      step,
                      unitOffset: 1,
                      deferred: makeDeferred(),
                    });
                  } else {
                    const slotDeferred = makeDeferred();
                    if (sIdx < cachedPrefixCount) {
                      slotDeferred.settled = true;
                      slotDeferred.resolve(preSeededSteps[sIdx]);
                    }
                    playbackSlots.push({
                      step,
                      unitOffset: 0,
                      deferred: slotDeferred,
                    });
                  }
                }

                const workerRequestSteps = splitColdStep0
                  ? [
                      {
                        index: rawStep0.index,
                        kind: "lead_unit",
                        spokenText: step0Units[0],
                        pauseAfterMs: LEAD_UNIT_PAUSE_MS,
                      },
                      {
                        index: rawStep0.index,
                        kind: rawStep0.kind,
                        spokenText: `${step0Units.slice(1).join(", ")}.`,
                        pauseAfterMs: rawStep0.pauseAfterMs,
                      },
                      ...lesson.steps.slice(1).map((s) => ({
                        index: s.index,
                        kind: s.kind,
                        spokenText: s.spokenText.normalize("NFC"),
                        pauseAfterMs: s.pauseAfterMs,
                      })),
                    ]
                  : lesson.steps.slice(cachedPrefixCount).map((s) => ({
                      index: s.index,
                      kind: s.kind,
                      spokenText: s.spokenText.normalize("NFC"),
                      pauseAfterMs: s.pauseAfterMs,
                    }));

                let leadStep0Buffer: {
                  readonly wavBuffer: ArrayBuffer;
                  readonly sampleRate: number;
                  readonly durationSeconds: number;
                  readonly unitStarts?: readonly number[];
                } | null = null;

                const streamPromise = workerRequestSteps.length
                  ? streamClient.synthesizePhonicsStream(workerRequestSteps, {
                      unitCacheScope: isEphemeral
                        ? null
                        : phonicsUnitScope(operation.voice),
                      gender: preferredGender,
                      region: operation.voice.region,
                      speed: operation.voice.speed,
                      priority: "high",
                      signal: streamController.signal,
                      onStepReady: (evt) => {
                        if (streamController.signal.aborted) return;
                        const slotIdx = splitColdStep0
                          ? evt.sequenceIndex
                          : cachedPrefixCount + evt.sequenceIndex;
                        if (slotIdx < 0 || slotIdx >= playbackSlots.length) {
                          return;
                        }
                        const stepBlob: SharedWasmPhonicsStepBlob = {
                          stepIndex: evt.stepIndex,
                          blob: new Blob([evt.wavBuffer], {
                            type: "audio/wav",
                          }),
                          durationSeconds: evt.durationSeconds,
                          unitStarts: evt.unitStarts,
                        };

                        if (!isEphemeral) {
                          if (splitColdStep0 && evt.sequenceIndex === 0) {
                            leadStep0Buffer = {
                              wavBuffer: evt.wavBuffer.slice(0),
                              sampleRate: evt.sampleRate || 22050,
                              durationSeconds: evt.durationSeconds,
                              unitStarts: evt.unitStarts,
                            };
                          } else if (
                            splitColdStep0 &&
                            evt.sequenceIndex === 1 &&
                            leadStep0Buffer
                          ) {
                            const merged = mergeMono16BitWavBuffers(
                              leadStep0Buffer.wavBuffer,
                              evt.wavBuffer,
                              leadStep0Buffer.sampleRate,
                            );
                            const leadDuration =
                              leadStep0Buffer.durationSeconds;
                            const unitStarts =
                              leadStep0Buffer.unitStarts && evt.unitStarts
                                ? [
                                    ...leadStep0Buffer.unitStarts,
                                    ...evt.unitStarts.map(
                                      (start) => leadDuration + start,
                                    ),
                                  ]
                                : undefined;
                            const mergedStep0Blob: SharedWasmPhonicsStepBlob = {
                              stepIndex: rawStep0.index,
                              blob: new Blob([merged.wavBuffer], {
                                type: "audio/wav",
                              }),
                              durationSeconds: merged.durationSeconds,
                              unitStarts,
                            };
                            upsertSharedWasmPhonicsStep(
                              wasmStepsKey,
                              lesson.steps.length,
                              0,
                              mergedStep0Blob,
                            );
                            if (coreWasmStepsKey && coreWasmSteps.length > 0) {
                              upsertSharedWasmPhonicsStep(
                                coreWasmStepsKey,
                                coreWasmSteps.length,
                                0,
                                mergedStep0Blob,
                              );
                            }
                          } else {
                            const targetLessonIdx = splitColdStep0
                              ? evt.sequenceIndex - 1
                              : cachedPrefixCount + evt.sequenceIndex;
                            if (
                              targetLessonIdx >= 0 &&
                              targetLessonIdx < lesson.steps.length
                            ) {
                              upsertSharedWasmPhonicsStep(
                                wasmStepsKey,
                                lesson.steps.length,
                                targetLessonIdx,
                                stepBlob,
                              );
                              if (
                                coreWasmStepsKey &&
                                targetLessonIdx < coreWasmSteps.length
                              ) {
                                upsertSharedWasmPhonicsStep(
                                  coreWasmStepsKey,
                                  coreWasmSteps.length,
                                  targetLessonIdx,
                                  stepBlob,
                                );
                              }
                            }
                          }
                        }

                        const slot = playbackSlots[slotIdx];
                        if (slot && !slot.deferred.settled) {
                          slot.deferred.settled = true;
                          slot.deferred.resolve(stepBlob);
                        }
                      },
                    })
                  : Promise.resolve();

                const guardedStreamPromise = streamPromise.then(
                  () => {
                    for (const slot of playbackSlots) {
                      if (!slot.deferred.settled) {
                        slot.deferred.settled = true;
                        slot.deferred.reject(
                          new Error("WASM phonics stream ended early"),
                        );
                      }
                    }
                  },
                  (err) => {
                    for (const slot of playbackSlots) {
                      if (!slot.deferred.settled) {
                        slot.deferred.settled = true;
                        slot.deferred.reject(err);
                      }
                    }
                    throw err;
                  },
                );
                guardedStreamPromise.catch(() => undefined);

                let streamElapsed = 0;
                let playNotified = false;
                for (
                  let slotIdx = 0;
                  slotIdx < playbackSlots.length;
                  slotIdx += 1
                ) {
                  await this.waitIfPaused(operation);
                  this.ensure(operation);
                  const slot = playbackSlots[slotIdx];
                  const stepAudio = await this.wait(
                    operation,
                    slot.deferred.promise,
                  );
                  this.ensure(operation);
                  const trackUnit = trackPhonicsUnit(
                    options,
                    slot.step,
                    stepAudio.unitStarts,
                    slot.unitOffset,
                  );
                  const playedDur = await this.playAudio(
                    operation,
                    stepAudio.blob,
                    undefined,
                    0,
                    (duration) => {
                      anyAudioPlayed = true;
                      recordWasmPhonicsUsage();
                      if (slot.unitOffset === 0)
                        options.onStepChange?.(slot.step.index, slot.step);
                      this.started(operation, () => {
                        if (!playNotified) {
                          playNotified = true;
                          options.onPlay?.(duration);
                        }
                      });
                    },
                    undefined,
                    (currentTime, duration) => {
                      trackUnit(currentTime);
                      options.onTimeUpdate?.(
                        streamElapsed + currentTime,
                        streamElapsed + duration,
                      );
                    },
                    1,
                  );
                  streamElapsed +=
                    playedDur > 0 ? playedDur : stepAudio.durationSeconds;
                }
                await this.wait(operation, guardedStreamPromise).catch(
                  (err) => {
                    if (isAbort(err)) throw err;
                  },
                );
                this.ensure(operation);
                options.onEnded?.();
                return;
              } catch (streamError) {
                this.ensure(operation);
                if (
                  isAbort(streamError) ||
                  isNotAllowedError(streamError) ||
                  streamError instanceof PartialPlaybackError
                ) {
                  throw streamError;
                }
                if (anyAudioPlayed) {
                  throw new PartialPlaybackError();
                }
                // A failed model load affects every WASM synthesis API. A warm
                // worker can still serve single-WAV if only streaming failed.
                wasmFailed = !wasmClient.isReady(preferredGender);
              } finally {
                operation.controller.signal.removeEventListener(
                  "abort",
                  abortStream,
                );
                abortStream();
              }
            }

            const wasmPhonicsKey =
              "combined:" +
              buildWasmPhonicsStepsCacheKey(
                preferredGender,
                operation.voice,
                lesson.steps,
              );
            if (
              !wasmFailed &&
              typeof wasmClient.synthesizePhonics === "function"
            ) {
              try {
                // Với bài đặt chế độ tạm thời, bỏ qua bộ đệm bản âm thanh ghép ở đây để không
                // đọc lại nội dung từ lần lưu trước.
                let cachedWasmPhonics = isEphemeral
                  ? null
                  : (this.wasmPhonicsCache.get(wasmPhonicsKey) ?? null);
                if (!cachedWasmPhonics && !isEphemeral) {
                  const persistedWasmPhonics = await this.wait(
                    operation,
                    getCachedPhonicsTts(wasmPhonicsKey).catch(() => null),
                  );
                  this.ensure(operation);
                  if (persistedWasmPhonics) {
                    cachedWasmPhonics = {
                      blob: persistedWasmPhonics.audio,
                      durationSeconds: persistedWasmPhonics.durationSeconds,
                      stepTimings: persistedWasmPhonics.stepTimings.map(
                        (t) => ({
                          index: t.index,
                          startSec: t.start,
                          endSec: t.end,
                          unitStarts: t.unitStarts,
                        }),
                      ),
                    };
                    this.wasmPhonicsCache.set(
                      wasmPhonicsKey,
                      cachedWasmPhonics,
                    );
                  }
                }
                if (!cachedWasmPhonics) {
                  await this.prepareColdFallback(operation);
                  const synthesized = await this.wait(
                    operation,
                    wasmClient.synthesizePhonics(
                      lesson.steps.map((s) => ({
                        index: s.index,
                        kind: s.kind,
                        spokenText: s.spokenText.normalize("NFC"),
                        pauseAfterMs: s.pauseAfterMs,
                      })),
                      {
                        unitCacheScope: isEphemeral
                          ? null
                          : phonicsUnitScope(operation.voice),
                        gender: preferredGender,
                        region: operation.voice.region,
                        speed: operation.voice.speed,
                        signal: operation.controller.signal,
                      },
                    ),
                  );
                  this.ensure(operation);
                  cachedWasmPhonics = {
                    blob: new Blob([synthesized.wavBuffer], {
                      type: "audio/wav",
                    }),
                    durationSeconds: synthesized.durationSeconds,
                    stepTimings: synthesized.stepTimings,
                  };
                  if (!isEphemeral) {
                    if (this.wasmPhonicsCache.size >= 32) {
                      const oldestKey = this.wasmPhonicsCache
                        .keys()
                        .next().value;
                      if (oldestKey !== undefined) {
                        this.wasmPhonicsCache.delete(oldestKey);
                      }
                    }
                    this.wasmPhonicsCache.set(
                      wasmPhonicsKey,
                      cachedWasmPhonics,
                    );
                    void putCachedPhonicsTts({
                      key: wasmPhonicsKey,
                      audio: cachedWasmPhonics.blob,
                      durationSeconds: synthesized.durationSeconds,
                      stepTimings: synthesized.stepTimings.map((t) => ({
                        id: `step-${t.index}`,
                        index: t.index,
                        start: t.startSec,
                        end: t.endSec,
                        unitStarts: t.unitStarts,
                      })),
                      scope: "COACHING",
                      resolvedVoiceId: operation.voice.cacheVoiceId,
                      region: operation.voice.region,
                      provider: "wasm_tts",
                      cachedSpeed: operation.voice.speed,
                    }).catch(() => false);
                  }
                }

                const stepTimings = cachedWasmPhonics.stepTimings;
                let lastEmittedStep = -1;
                let trackUnit: ((time: number) => void) | undefined;
                const emitWasmStepAt = (tSec: number) => {
                  const timing = stepTimings.findLast(
                    (t) => tSec >= t.startSec,
                  );
                  if (!timing) return;
                  if (timing.index !== lastEmittedStep) {
                    const step = lesson.steps.find(
                      (s) => s.index === timing.index,
                    );
                    if (!step) return;
                    lastEmittedStep = timing.index;
                    options.onStepChange?.(step.index, step);
                    trackUnit = trackPhonicsUnit(
                      options,
                      step,
                      timing.unitStarts,
                    );
                  }
                  trackUnit?.(tSec - timing.startSec);
                };

                await this.playAudio(
                  operation,
                  cachedWasmPhonics.blob,
                  undefined,
                  0,
                  (duration) => {
                    recordWasmPhonicsUsage();
                    this.started(operation, () => {
                      emitWasmStepAt(0);
                      options.onPlay?.(duration);
                    });
                  },
                  undefined,
                  (currentTime, duration) => {
                    emitWasmStepAt(currentTime);
                    options.onTimeUpdate?.(currentTime, duration);
                  },
                  1,
                );
                this.ensure(operation);
                options.onEnded?.();
                return;
              } catch (wasmPhonicsError) {
                this.ensure(operation);
                if (
                  isAbort(wasmPhonicsError) ||
                  isNotAllowedError(wasmPhonicsError) ||
                  wasmPhonicsError instanceof PartialPlaybackError
                ) {
                  throw wasmPhonicsError;
                }
                wasmFailed = !wasmClient.isReady(preferredGender);
              }
            }
          }

          const warmupNextPhonicsStepViaWasm = (nextIdx: number) => {
            if (
              isEphemeral ||
              !canTrySingleWavWasm ||
              wasmFailed ||
              !hasWasmVietnameseTts() ||
              nextIdx >= lesson.steps.length
            ) {
              return;
            }
            const nextStep = lesson.steps[nextIdx];
            const nextSpoken = normalizePhonicsSpeechTextForTts(
              nextStep.spokenText,
            );
            if (!nextSpoken.trim()) return;
            const nextKey = wasmAudioKey(
              operation.voice,
              preferredGender,
              nextSpoken,
              "phonicsStep",
            );
            if (this.shortCache.has(nextKey)) return;
            void getBrowserWasmTtsClient()
              .synthesize(nextSpoken, {
                gender: preferredGender,
                region: operation.voice.region,
                speed: operation.voice.speed,
                signal: operation.controller.signal,
              })
              .then((res) => {
                if (operation.controller.signal.aborted) return;
                this.cacheShort(nextKey, {
                  audio: new Blob([res.wavBuffer], { type: "audio/wav" }),
                  usedFallbackVoice: false,
                  cachedSpeed: operation.voice.speed,
                });
              })
              .catch(() => undefined);
          };

          let deviceElapsed = 0;
          for (let sIdx = 0; sIdx < lesson.steps.length; sIdx += 1) {
            const step = lesson.steps[sIdx];
            await this.waitIfPaused(operation);
            this.ensure(operation);
            warmupNextPhonicsStepViaWasm(sIdx + 1);
            deviceElapsed += await this.playDeviceFallbackSpeech(
              operation,
              step.spokenText.normalize("NFC"),
              {
                skipWasm: wasmFailed,
                onStart: (duration) => {
                  options.onStepChange?.(step.index, step);
                  this.started(operation, () => options.onPlay?.(duration));
                },
                onTime: (time, duration) =>
                  options.onTimeUpdate?.(
                    deviceElapsed + time,
                    deviceElapsed + duration,
                  ),
                onTransportChosen: (transport) =>
                  recordPhonicsUtterance(
                    resolveDeviceVoice(operation.voice, transport),
                  ),
              },
            );
            await waitAfterStep(step);
          }
          this.ensure(operation);
          options.onEnded?.();
        };

        const isPrivateBook = Boolean(
          options.isPrivateBook ?? this.defaultCacheContext?.isPrivateBook,
        );
        const hasPhonicsCacheTarget =
          !isEphemeral &&
          !isPrivateBook &&
          Boolean(
            options.bookId ||
            options.pageId ||
            options.pageRevisionId ||
            options.cacheScope === "CATALOG" ||
            options.cacheScope === "COACHING" ||
            this.defaultCacheContext?.bookId ||
            this.defaultCacheContext?.pageId ||
            this.defaultCacheContext?.pageRevisionId,
          );
        if (
          operation.deviceTeacherTransport ||
          this.isSessionPinnedToDeviceTts(operation) ||
          shouldRouteOperationToDeviceTts(operation, hasPhonicsCacheTarget, {
            isPrivateBook,
            isPhonics: true,
            targetKind:
              hasPhonicsCacheTarget && !isPrivateBook
                ? undefined
                : "phonics_uncached",
          })
        ) {
          await playPhonicsOnDevice();
          return;
        }

        // Preferred path: single combined step-timed WAV from `/voice/text-to-speech/phonics`
        // Ở đường máy chủ, yêu cầu bản đọc có mốc cho từng bước. Phần cụm ngữ cảnh cuối được
        // tách khỏi phần đánh vần dùng chung.
        if (this.speech.synthesizePhonics) {
          const coreSteps = lesson.steps.filter(
            (s) => s.kind !== "context_phrase",
          );
          const trailingContextSteps =
            coreSteps.length > 0 &&
            coreSteps.length < lesson.steps.length &&
            lesson.steps
              .slice(coreSteps.length)
              .every((s) => s.kind === "context_phrase")
              ? lesson.steps.slice(coreSteps.length)
              : [];
          const corePhonicsKey =
            trailingContextSteps.length > 0
              ? buildBackendPhonicsCacheKey(operation.voice, coreSteps)
              : "";
          const hasCachedCorePhonics = Boolean(
            corePhonicsKey &&
            (this.phonicsCache.has(corePhonicsKey) ||
              getSharedBackendPhonics(corePhonicsKey) ||
              pendingBackendPhonics.has(corePhonicsKey)),
          );
          const decoupleTrailingContext =
            !isEphemeral &&
            trailingContextSteps.length > 0 &&
            hasCachedCorePhonics &&
            typeof this.speech.synthesize === "function";
          const phonicsStepsForEndpoint = decoupleTrailingContext
            ? coreSteps
            : lesson.steps;
          const makePhonicsKey = () =>
            buildBackendPhonicsCacheKey(
              operation.voice,
              phonicsStepsForEndpoint,
            );
          const effectivePhonicsKey = makePhonicsKey();
          const normalizedSteps = phonicsStepsForEndpoint.map((s) => ({
            id: s.id,
            spokenText: s.spokenText.normalize("NFC"),
            pauseAfterMs: backendPhonicsPauseMs(s),
          }));
          const phonicsCacheMeta = this.resolveCacheMeta(
            options,
            options.cacheScope ?? "COACHING",
            true,
          );
          let synthesized = isEphemeral
            ? undefined
            : (this.phonicsCache.get(effectivePhonicsKey) ??
              getSharedBackendPhonics(effectivePhonicsKey));
          const deviceReady =
            operation.manualPhonicsDeadline === undefined &&
            !hasPlayedServerVoice(operation.voice) &&
            (Boolean(getCachedAndroidSpeechCapabilities()?.ttsAvailable) ||
              (hasWasmVietnameseTts() &&
                getBrowserWasmTtsClient().isReady(
                  resolveVoiceGender(operation.voice.requestedVoiceId),
                )));
          const sourceDeadline = performance.now() + 250;
          const waitForSource = <T>(
            request: (signal: AbortSignal) => Promise<T>,
          ) =>
            deviceReady
              ? withRequestDeadline(
                  request,
                  operation.controller.signal,
                  Math.max(1, sourceDeadline - performance.now()),
                )
              : this.wait(operation, request(operation.controller.signal));
          if (!synthesized && !isEphemeral) {
            const pendingPrefetch =
              pendingBackendPhonics.get(effectivePhonicsKey);
            if (pendingPrefetch) {
              try {
                await waitForSource((signal) => {
                  if (operation.manualPhonicsDeadline !== undefined)
                    pendingPrefetch.transferTo(signal);
                  return pendingPrefetch.task;
                });
              } catch (error) {
                this.ensure(operation);
                if (!deviceReady || isAbort(error)) throw error;
                await playPhonicsOnDevice();
                return;
              }
              this.ensure(operation);
              synthesized =
                this.phonicsCache.get(effectivePhonicsKey) ??
                getSharedBackendPhonics(effectivePhonicsKey);
            }
          }
          if (!synthesized) {
            try {
              synthesized = await waitForSource((signal) =>
                this.speech.synthesizePhonics!(normalizedSteps, {
                  voiceId: operation.voice.requestedVoiceId ?? undefined,
                  speed: operation.voice.speed,
                  ...(operation.voice.bypassSessionLock
                    ? { bypassSessionLock: true }
                    : {}),
                  ...phonicsCacheMeta,
                  signal,
                }),
              );
              this.ensure(operation);
              if (!isEphemeral) {
                this.cachePhonics(
                  effectivePhonicsKey,
                  synthesized,
                  operation.voice.cacheVoiceId,
                );
              }
            } catch (error) {
              this.ensure(operation);
              if (isAbort(error)) throw error;
              if (
                deviceReady &&
                error instanceof DOMException &&
                error.name === "TimeoutError"
              ) {
                await playPhonicsOnDevice();
                return;
              }
              if (
                operation.manualPhonicsDeadline === undefined &&
                canUseGoogleTtsFallback()
              ) {
                if (shouldRetryBackendWithGoogleTts(operation, error)) {
                  if (operation.voice.sessionId) {
                    approveSessionVoiceSwitch(operation.voice.sessionId);
                  }
                  const googleVoiceId = mapLocalVoiceToGoogleBackup(
                    operation.voice.requestedVoiceId,
                    operation.voice.region,
                  );
                  try {
                    synthesized = await this.wait(
                      operation,
                      this.speech.synthesizePhonics(normalizedSteps, {
                        voiceId: googleVoiceId,
                        speed: operation.voice.speed,
                        ...(operation.voice.bypassSessionLock
                          ? { bypassSessionLock: true }
                          : {}),
                        ...phonicsCacheMeta,
                        signal: operation.controller.signal,
                      }),
                    );
                    this.ensure(operation);
                    this.promoteOperationToGoogleVoice(
                      operation,
                      googleVoiceId,
                    );
                    if (!isEphemeral) {
                      const googleKey = makePhonicsKey();
                      this.cachePhonics(
                        googleKey,
                        synthesized,
                        operation.voice.cacheVoiceId,
                      );
                    }
                  } catch (googleError) {
                    this.ensure(operation);
                    if (isAbort(googleError)) throw googleError;
                  }
                }
              }
              if (!synthesized) {
                const healthForPhonics =
                  getVoiceEngineHealthForRouting() ??
                  getCachedVoiceEngineHealth();
                const isLocalOutageNoCloud =
                  (isLocalVoiceOutageError(error) ||
                    isLocalVoiceUnconfiguredHealth() ||
                    isLocalVoiceUnavailableHealth()) &&
                  !hasPermittedCloudServerTts(
                    healthForPhonics,
                    operation.voice,
                  );
                const isLocalWorkerUnconfiguredOrUnavailable =
                  isLocalVoiceUnconfiguredError(error) ||
                  isHostedNoLiveServerTts(error, operation.voice) ||
                  isLocalOutageNoCloud;
                if (
                  isLocalWorkerUnconfiguredOrUnavailable &&
                  (!hasPhonicsCacheTarget || isPrivateBook)
                ) {
                  markSessionLocalVoiceUnconfiguredMiss(
                    operation.voice.requestedVoiceId ??
                      operation.voice.cacheVoiceId,
                    "phonics_uncached",
                  );
                }
                // If live server TTS is configured (not a local worker outage
                // without permitted cloud TTS) and only `/text-to-speech/phonics`
                // failed transiently, spell every step sequentially through
                // `speech.synthesize` in the EXACT same locked voice & speed!
                if (
                  !isLocalVoiceUnconfiguredError(error) &&
                  !isLocalOutageNoCloud
                ) {
                  let stepSeqStarted = false;
                  let stepSeqElapsed = 0;
                  let stepSeqFailed = false;
                  const stepCacheMeta = this.resolveCacheMeta(
                    options,
                    options.cacheScope ?? "COACHING",
                    true,
                  );
                  for (const step of lesson.steps) {
                    await this.waitIfPaused(operation);
                    this.ensure(operation);
                    const stepText = step.spokenText.normalize("NFC");
                    const stepKey = shortAudioKey(
                      operation.voice,
                      stepText,
                      "phonicsStep",
                    );
                    const cachedStep = isEphemeral
                      ? undefined
                      : this.shortCache.get(stepKey);
                    let stepBlob = cachedStep?.audio ?? null;
                    let stepCachedSpeed = cachedStep?.cachedSpeed ?? null;
                    if (!stepBlob) {
                      try {
                        stepBlob = await this.wait(
                          operation,
                          this.speech.synthesize(stepText, {
                            voiceId:
                              operation.voice.requestedVoiceId ?? undefined,
                            speed: operation.voice.speed,
                            wordSample: true,
                            phonicsStep: true,
                            ...(operation.voice.bypassSessionLock
                              ? { bypassSessionLock: true }
                              : {}),
                            ...stepCacheMeta,
                            signal: operation.controller.signal,
                          }),
                        );
                        this.ensure(operation);
                        stepCachedSpeed =
                          getSynthesizedAudioMeta(stepBlob)?.cachedSpeed ??
                          null;
                        if (
                          !isEphemeral &&
                          matchesRequestedVoice(
                            operation.voice.cacheVoiceId,
                            getSynthesizedAudioMeta(stepBlob),
                          )
                        ) {
                          this.cacheShort(stepKey, {
                            audio: stepBlob,
                            usedFallbackVoice: false,
                            cachedSpeed: stepCachedSpeed,
                          });
                        }
                      } catch (stepErr) {
                        this.ensure(operation);
                        if (isAbort(stepErr)) throw stepErr;
                        stepSeqFailed = true;
                        break;
                      }
                    }
                    checkManualVoice(stepBlob);
                    stepSeqStarted = true;
                    this.setFallbackNotice(null);
                    recordPhonicsUtterance({
                      provider: operation.voice.provider,
                      voiceId: operation.voice.cacheVoiceId,
                      region: operation.voice.region,
                      modelVersion: operation.voice.modelVersion,
                    });
                    try {
                      stepSeqElapsed += await this.playAudio(
                        operation,
                        stepBlob,
                        undefined,
                        0,
                        (duration) => {
                          options.onStepChange?.(step.index, step);
                          this.started(operation, () =>
                            options.onPlay?.(duration),
                          );
                        },
                        undefined,
                        (time, duration) =>
                          options.onTimeUpdate?.(
                            stepSeqElapsed + time,
                            stepSeqElapsed + duration,
                          ),
                        computeEffectivePlaybackRate(
                          operation.voice.speed,
                          stepCachedSpeed,
                        ),
                      );
                    } catch (playError) {
                      // A failed step must be fetched again on retry. Keep
                      // autoplay/cancellation separate from corrupt audio and
                      // never restart a partially heard lesson in another voice.
                      if (
                        !isAbort(playError) &&
                        !isNotAllowedError(playError)
                      ) {
                        const cached = this.shortCache.get(stepKey);
                        if (cached?.audio === stepBlob) {
                          this.shortCacheBytes = Math.max(
                            0,
                            this.shortCacheBytes - cached.audio.size,
                          );
                          this.shortCache.delete(stepKey);
                        }
                      }
                      throw playError;
                    }
                    await waitAfterStep(step);
                  }
                  if (!stepSeqFailed && stepSeqStarted) {
                    this.ensure(operation);
                    options.onEnded?.();
                    return;
                  }
                  if (stepSeqStarted) {
                    throw unavailable();
                  }
                }
                if (
                  operation.manualPhonicsDeadline === undefined &&
                  canUseAllowedDeviceFallbackTts(operation, error)
                ) {
                  await playPhonicsOnDevice();
                  return;
                }
                this.setFallbackNotice(getLockedVoiceUnavailableNotice());
                throw unavailable();
              }
            }
          }

          const activePhonics = synthesized;
          checkManualVoice(activePhonics.audio, activePhonics);
          recordPhonicsUtterance({
            provider: activePhonics.provider,
            voiceId: activePhonics.resolvedVoiceId,
            region: activePhonics.region,
            modelVersion: activePhonics.modelVersion,
          });
          this.setFallbackNotice(null);
          let lastEmittedStep = -1;
          const emitStepForTime = (
            phonics: SynthesizedPhonicsSpeech,
            currentTime: number,
          ) => {
            // Đối chiếu thời gian phát thực với các mốc rồi báo khi đổi bước. Vẫn giữ cùng chỉ
            // số thì không tô lại thẻ mỗi khung hình.
            const idx = findActivePhonicsStepIndex(
              phonics.stepTimings,
              currentTime,
            );
            if (idx >= 0 && idx !== lastEmittedStep && lesson.steps[idx]) {
              lastEmittedStep = idx;
              options.onStepChange?.(idx, lesson.steps[idx]);
            }
          };

          const phonicsPlaybackRate = computeEffectivePlaybackRate(
            operation.voice.speed,
            activePhonics.cachedSpeed ??
              getSynthesizedAudioMeta(activePhonics.audio)?.cachedSpeed,
          );
          try {
            await this.playAudio(
              operation,
              activePhonics.audio,
              undefined,
              0,
              (duration) =>
                this.started(operation, () => {
                  options.onPlay?.(duration);
                  emitStepForTime(activePhonics, 0);
                }),
              undefined,
              (currentTime, duration) => {
                emitStepForTime(activePhonics, currentTime);
                options.onTimeUpdate?.(currentTime, duration);
              },
              phonicsPlaybackRate,
              activePhonics.resolvedVoiceId,
            );
          } catch (playErr) {
            this.ensure(operation);
            if (isNotAllowedError(playErr)) {
              this.setFallbackNotice(AUTOPLAY_BLOCKED_NOTICE);
              throw playErr;
            }
            if (
              playErr instanceof CompressedAudioDecodeError &&
              this.speech.synthesizePhonics
            ) {
              const stale = this.phonicsCache.get(effectivePhonicsKey);
              if (stale) {
                this.phonicsCacheBytes = Math.max(
                  0,
                  this.phonicsCacheBytes - stale.audio.size,
                );
                this.phonicsCache.delete(effectivePhonicsKey);
              }
              deleteSharedBackendPhonics(effectivePhonicsKey);
              const wavPhonics = await this.wait(
                operation,
                this.speech.synthesizePhonics(normalizedSteps, {
                  voiceId: operation.voice.requestedVoiceId ?? undefined,
                  speed: operation.voice.speed,
                  audioFormat: "wav",
                  ...(operation.voice.bypassSessionLock
                    ? { bypassSessionLock: true }
                    : {}),
                  ...phonicsCacheMeta,
                  signal: operation.controller.signal,
                }),
              );
              this.ensure(operation);
              if (
                wavPhonics.audio.type.trim().length > 0 &&
                !isWavAudioBlob(wavPhonics.audio)
              ) {
                throw unavailable();
              }
              checkManualVoice(wavPhonics.audio, wavPhonics);
              if (!isEphemeral) {
                const wavKey = makePhonicsKey();
                this.cachePhonics(
                  wavKey,
                  wavPhonics,
                  operation.voice.cacheVoiceId,
                );
              }
              const wavPhonicsPlaybackRate = computeEffectivePlaybackRate(
                operation.voice.speed,
                wavPhonics.cachedSpeed ??
                  getSynthesizedAudioMeta(wavPhonics.audio)?.cachedSpeed,
              );
              await this.playAudio(
                operation,
                wavPhonics.audio,
                undefined,
                0,
                (duration) =>
                  this.started(operation, () => {
                    options.onPlay?.(duration);
                    emitStepForTime(wavPhonics, 0);
                  }),
                undefined,
                (currentTime, duration) => {
                  emitStepForTime(wavPhonics, currentTime);
                  options.onTimeUpdate?.(currentTime, duration);
                },
                wavPhonicsPlaybackRate,
                wavPhonics.resolvedVoiceId,
              );
            } else {
              throw playErr;
            }
          }
          if (decoupleTrailingContext) {
            const contextCacheMeta = this.resolveCacheMeta(
              options,
              options.cacheScope ?? "CATALOG",
              true,
            );
            let ctxElapsed = activePhonics.durationSeconds;
            for (const contextStep of trailingContextSteps) {
              await this.waitIfPaused(operation);
              this.ensure(operation);
              const ctxText = contextStep.spokenText.normalize("NFC");
              const ctxKey = shortAudioKey(operation.voice, ctxText, false);
              const cachedCtx = this.shortCache.get(ctxKey);
              let ctxBlob = cachedCtx?.audio ?? null;
              let ctxCachedSpeed = cachedCtx?.cachedSpeed ?? null;
              if (!ctxBlob) {
                try {
                  ctxBlob = await this.wait(
                    operation,
                    this.speech.synthesize(ctxText, {
                      voiceId: operation.voice.requestedVoiceId ?? undefined,
                      speed: operation.voice.speed,
                      ...(operation.voice.bypassSessionLock
                        ? { bypassSessionLock: true }
                        : {}),
                      ...contextCacheMeta,
                      signal: operation.controller.signal,
                    }),
                  );
                  this.ensure(operation);
                  ctxCachedSpeed =
                    getSynthesizedAudioMeta(ctxBlob)?.cachedSpeed ?? null;
                  if (
                    !isEphemeral &&
                    matchesRequestedVoice(
                      operation.voice.cacheVoiceId,
                      getSynthesizedAudioMeta(ctxBlob),
                    )
                  )
                    this.cacheShort(ctxKey, {
                      audio: ctxBlob,
                      usedFallbackVoice: false,
                      cachedSpeed: ctxCachedSpeed,
                    });
                } catch (ctxErr) {
                  this.ensure(operation);
                  if (isAbort(ctxErr)) throw ctxErr;
                  break;
                }
              }
              checkManualVoice(ctxBlob);
              ctxElapsed += await this.playAudio(
                operation,
                ctxBlob,
                undefined,
                0,
                () => options.onStepChange?.(contextStep.index, contextStep),
                undefined,
                (time, duration) =>
                  options.onTimeUpdate?.(
                    ctxElapsed + time,
                    ctxElapsed + duration,
                  ),
                computeEffectivePlaybackRate(
                  operation.voice.speed,
                  ctxCachedSpeed,
                ),
              );
            }
          }
          this.ensure(operation);
          options.onEnded?.();
          return;
        }

        // Fallback for unit-test mocks that only implement `speech.synthesize`:
        // plays each step sequentially in the exact same locked voice with deterministic pauses.
        let elapsed = 0;
        for (const step of lesson.steps) {
          await this.waitIfPaused(operation);
          this.ensure(operation);
          const stepKey = shortAudioKey(
            operation.voice,
            step.spokenText.normalize("NFC"),
            "phonicsStep",
          );
          const cachedStep = isEphemeral
            ? undefined
            : this.shortCache.get(stepKey);
          let stepBlob = cachedStep?.audio ?? null;
          let stepCachedSpeed = cachedStep?.cachedSpeed ?? null;
          if (!stepBlob) {
            try {
              const stepCacheMeta = this.resolveCacheMeta(
                options,
                options.cacheScope ?? "COACHING",
                true,
              );
              stepBlob = await this.wait(
                operation,
                this.speech.synthesize(step.spokenText.normalize("NFC"), {
                  voiceId: operation.voice.requestedVoiceId ?? undefined,
                  speed: operation.voice.speed,
                  wordSample: true,
                  phonicsStep: true,
                  ...(operation.voice.bypassSessionLock
                    ? { bypassSessionLock: true }
                    : {}),
                  ...stepCacheMeta,
                  signal: operation.controller.signal,
                }),
              );
              this.ensure(operation);
              stepCachedSpeed =
                getSynthesizedAudioMeta(stepBlob)?.cachedSpeed ?? null;
              if (
                !isEphemeral &&
                matchesRequestedVoice(
                  operation.voice.cacheVoiceId,
                  getSynthesizedAudioMeta(stepBlob),
                )
              ) {
                this.cacheShort(stepKey, {
                  audio: stepBlob,
                  usedFallbackVoice: false,
                  cachedSpeed: stepCachedSpeed,
                });
              }
            } catch (error) {
              this.ensure(operation);
              if (isAbort(error)) throw error;
              if (
                operation.manualPhonicsDeadline === undefined &&
                canUseAllowedDeviceFallbackTts(operation, error)
              ) {
                elapsed += await this.playDeviceFallbackSpeech(
                  operation,
                  step.spokenText.normalize("NFC"),
                  {
                    onStart: (duration) => {
                      options.onStepChange?.(step.index, step);
                      this.started(operation, () => options.onPlay?.(duration));
                    },
                    onTime: (time, duration) =>
                      options.onTimeUpdate?.(
                        elapsed + time,
                        elapsed + duration,
                      ),
                  },
                );
                await waitAfterStep(step);
                continue;
              }
              this.setFallbackNotice(getLockedVoiceUnavailableNotice());
              throw unavailable();
            }
          }

          checkManualVoice(stepBlob);
          this.setFallbackNotice(null);
          elapsed += await this.playAudio(
            operation,
            stepBlob,
            undefined,
            0,
            (duration) => {
              options.onStepChange?.(step.index, step);
              this.started(operation, () => options.onPlay?.(duration));
            },
            undefined,
            (time, duration) =>
              options.onTimeUpdate?.(elapsed + time, elapsed + duration),
            computeEffectivePlaybackRate(
              operation.voice.speed,
              stepCachedSpeed,
            ),
          );
          await waitAfterStep(step);
        }
        this.ensure(operation);
        options.onEnded?.();
      },
      Infinity,
      options.speedScale,
      Boolean(
        options.bypassSessionLock ||
        this.defaultCacheContext?.bypassSessionLock,
      ),
      "phonics_lesson",
    );
  };

  playWithWordTimings = (
    words: readonly string[],
    options: WordTimedPlayOptions,
    fallback?: () => Promise<void>,
  ): Promise<void> =>
    this.run(
      options,
      async (operation) => {
        const text = (options.text ?? words.join(" ")).normalize("NFC");
        if (!text.trim()) throw unavailable();
        // As with a word, retain only the last short clip that actually
        // finished. Never use printed text as a reference for the microphone.
        operation.echoReference = this.sampleEcho;
        let timedAudited = false;
        const recordTimedUtterance = (served?: {
          readonly provider?: string | null;
          readonly voiceId?: string | null;
          readonly region?: string | null;
          readonly modelVersion?: string | null;
        }) => {
          if (timedAudited) return;
          timedAudited = true;
          this.auditUtterance(operation, "page_sample", text, served);
        };

        const canMap = hasMatchingSpeechWords(text, words);
        if (!canMap) options.onWordChange?.(-1);
        if (options.deviceOnly || operation.deviceTeacherTransport) {
          await this.playDeviceFallbackSpeech(operation, text, {
            words,
            onStart: () => this.started(operation, () => options.onPlay?.()),
            onWord: canMap ? options.onWordChange : undefined,
            onTransportChosen: (transport) =>
              recordTimedUtterance(
                resolveDeviceVoice(operation.voice, transport),
              ),
          });
          this.ensure(operation);
          options.onEnded?.();
          return;
        }

        if (
          (!getBrowserOnlineStatus() ||
            isPermanentlyHostedLocalUnconfigured()) &&
          BUNDLED_PREVIEW_GREETING_RE.test(text.trim()) &&
          (await this.tryPlayBundledStaticVoicePreview(
            operation,
            options,
            words,
            canMap,
          ))
        ) {
          recordTimedUtterance({
            provider: "local",
            voiceId: operation.voice.cacheVoiceId,
          });
          return;
        }

        const requireWordTimings =
          Boolean(options.onWordChange) &&
          !options.precomputedWordTimings?.length;

        const isEphemeral = operation.ephemeral;
        const isPrivateBook = Boolean(
          options.cacheScope === "PRIVATE" ||
          ((options.isPrivateBook ?? this.defaultCacheContext?.isPrivateBook) &&
            !options.precomputedAudioUrl &&
            options.cacheScope !== "COACHING"),
        );
        const hasTimedCacheTarget =
          !isEphemeral &&
          !isPrivateBook &&
          Boolean(
            options.precomputedAudioUrl ||
            options.bookId ||
            options.pageId ||
            options.pageRevisionId ||
            options.cacheScope === "CATALOG" ||
            options.cacheScope === "COACHING" ||
            this.defaultCacheContext?.bookId ||
            this.defaultCacheContext?.pageId ||
            this.defaultCacheContext?.pageRevisionId,
          );
        let useDeviceTts =
          this.isSessionPinnedToDeviceTts(operation) ||
          shouldRouteOperationToDeviceTts(operation, hasTimedCacheTarget, {
            isPrivateBook,
            targetKind: hasTimedCacheTarget ? undefined : "timed_uncached",
          });

        // Tier 1: Precomputed verified-catalog MP3 URL — strictly gated on
        // matching locked voice, public catalog book, !requireWordTimings,
        // and skipped when the session is pinned to on-device TTS so reading voice
        // never mismatches phonics or guidance.
        if (
          !useDeviceTts &&
          this.canUsePrecomputedCatalogUrl(
            operation,
            options,
            requireWordTimings,
          )
        ) {
          const precomputedBlob = await fetchPrecomputedCatalogAudio(
            options.precomputedAudioUrl!,
            operation.controller.signal,
          );
          this.ensure(operation);
          if (precomputedBlob) {
            recordTtsEngineUsage({
              provider: "catalog_cache",
              fallbackUsed: false,
              fallbackReason: null,
              voiceId: operation.voice.requestedVoiceId,
              voiceGender: resolveVoiceGender(operation.voice.requestedVoiceId),
            });
            recordTimedUtterance({
              provider: "local",
              voiceId:
                options.precomputedVoiceId?.trim() || DEFAULT_LOCAL_VOICE_ID,
            });
            this.setFallbackNotice(null);
            try {
              const precomputedCachedSpeed =
                options.precomputedCachedSpeed ??
                inferPrecomputedCatalogUrlSpeed(options.precomputedAudioUrl);
              const precomputedPlaybackRate = computeEffectivePlaybackRate(
                operation.voice.speed,
                precomputedCachedSpeed,
              );
              if (options.precomputedWordTimings?.length) {
                this.recordPageSampleSegment(
                  operation,
                  precomputedBlob,
                  words,
                  options.precomputedWordTimings,
                  precomputedCachedSpeed,
                );
              }
              await this.playAudio(
                operation,
                precomputedBlob,
                options.precomputedWordTimings ?? undefined,
                0,
                () =>
                  this.started(operation, () => {
                    options.onPlay?.();
                    if (
                      (!canMap || !options.precomputedWordTimings?.length) &&
                      options.onPlay
                    ) {
                      options.onWordChange?.(-1);
                    }
                  }),
                (index) => {
                  if (canMap) options.onWordChange?.(index);
                },
                undefined,
                precomputedPlaybackRate,
              );
              this.ensure(operation);
              options.onEnded?.();
              return;
            } catch (precomputedError) {
              this.ensure(operation);
              if (
                isAbort(precomputedError) ||
                isNotAllowedError(precomputedError) ||
                precomputedError instanceof PartialPlaybackError
              ) {
                if (isNotAllowedError(precomputedError)) {
                  this.setFallbackNotice(AUTOPLAY_BLOCKED_NOTICE);
                }
                throw precomputedError;
              }
              // Fall through cleanly to Tier 2/3/4.
            }
          }
        }

        let elapsed = 0;
        let completedChunks = 0;
        const chunks = splitSpeechText(text);
        const timedCacheMeta = this.resolveCacheMeta(options, "CATALOG", true);
        const makeTimedKeyForWords = (chunkWords: readonly string[]) =>
          timedAudioKey(operation.voice, chunkWords);
        const fetchTimedChunk = async (
          chunkWords: readonly string[],
          chunkIndex: number,
          audioFormat?: TtsAudioFormat,
        ): Promise<TimedSpeech> => {
          if (!isEphemeral && audioFormat === undefined) {
            const cachedHit = this.findTimedCacheEntry(
              operation.voice,
              chunkWords,
            );
            if (cachedHit) return cachedHit.speech;
          }
          let timed: TimedSpeech;
          try {
            timed = await this.wait(
              operation,
              this.studio.synthesizeTimed(chunkWords, {
                voiceId: operation.voice.requestedVoiceId,
                speed: operation.voice.speed,
                ...(audioFormat ? { audioFormat } : {}),
                ...(operation.voice.bypassSessionLock
                  ? { bypassSessionLock: true }
                  : {}),
                ...(operation.voice.utteranceKind === "voice_preview"
                  ? { timeoutMs: resolveVoicePreviewTimeoutMs() }
                  : {}),
                ...timedCacheMeta,
                signal: operation.controller.signal,
              }),
            );
          } catch (synthError) {
            this.ensure(operation);
            if (isAbort(synthError)) throw synthError;
            if (
              chunkIndex === 0 &&
              shouldRetryBackendWithGoogleTts(operation, synthError)
            ) {
              if (operation.voice.sessionId) {
                approveSessionVoiceSwitch(operation.voice.sessionId);
              }
              const googleVoiceId = mapLocalVoiceToGoogleBackup(
                operation.voice.requestedVoiceId,
                operation.voice.region,
              );
              timed = await this.wait(
                operation,
                this.studio.synthesizeTimed(chunkWords, {
                  voiceId: googleVoiceId,
                  speed: operation.voice.speed,
                  ...(audioFormat ? { audioFormat } : {}),
                  ...(operation.voice.bypassSessionLock
                    ? { bypassSessionLock: true }
                    : {}),
                  ...timedCacheMeta,
                  signal: operation.controller.signal,
                }),
              );
              this.ensure(operation);
              this.promoteOperationToGoogleVoice(operation, googleVoiceId);
            } else {
              throw synthError;
            }
          }
          this.ensure(operation);
          this.timedCooldownUntil = 0;
          if (
            !isEphemeral &&
            matchesRequestedVoice(operation.voice.cacheVoiceId, timed) &&
            matchesRequestedVoice(
              operation.voice.cacheVoiceId,
              getSynthesizedAudioMeta(timed.audio),
            )
          ) {
            this.cacheTimed(makeTimedKeyForWords(chunkWords), timed);
          }
          return timed;
        };

        let nextTimedPrefetch: Promise<TimedSpeech> | null = null;

        const preferWarmWasmTimedPreview =
          operation.voice.utteranceKind === "voice_preview" &&
          shouldSkipBackendTtsForVoice(operation.voice, false) &&
          hasWasmVietnameseTts() &&
          getBrowserWasmTtsClient().isReady(
            resolveVoiceGender(
              operation.voice.requestedVoiceId ?? operation.voice.cacheVoiceId,
            ),
          );
        const staticTimedPreview: StaticVoicePreviewEntry | null =
          !isEphemeral &&
          !preferWarmWasmTimedPreview &&
          operation.voice.provider === "local" &&
          isStaticVoicePreviewEnabled()
            ? resolveStaticVoicePreview(
                operation.voice.requestedVoiceId ??
                  operation.voice.cacheVoiceId,
                text,
              )
            : null;
        if (
          staticTimedPreview &&
          chunks.length === 1 &&
          !this.findTimedCacheEntry(operation.voice, chunks[0].words)
        ) {
          const playStaticTimedPreviewBlob = async (
            blob: Blob,
          ): Promise<void> => {
            recordTtsEngineUsage({
              provider: "local",
              fallbackUsed: false,
              fallbackReason: null,
              voiceId: staticTimedPreview.voiceId,
              voiceGender: resolveVoiceGender(staticTimedPreview.voiceId),
            });
            recordTimedUtterance({
              provider: "local",
              voiceId: staticTimedPreview.voiceId,
              region: staticTimedPreview.region,
              modelVersion: staticTimedPreview.modelVersion,
            });
            this.setFallbackNotice(null);
            const playbackRate = computeEffectivePlaybackRate(
              operation.voice.speed,
              staticTimedPreview.cachedSpeed,
            );
            await this.playAudio(
              operation,
              blob,
              staticTimedPreview.words,
              0,
              () =>
                this.started(operation, () => {
                  options.onPlay?.();
                  if (!canMap && options.onPlay) {
                    options.onWordChange?.(-1);
                  }
                }),
              (index) => {
                if (canMap) options.onWordChange?.(index);
              },
              undefined,
              playbackRate,
            );
            this.ensure(operation);
            options.onEnded?.();
          };

          if (this.shouldUseImmediateOfflineStaticPreview(operation.voice)) {
            const staticBlob = await this.wait(
              operation,
              fetchStaticVoicePreviewBlob(
                staticTimedPreview,
                operation.controller.signal,
              ),
            );
            this.ensure(operation);
            if (staticBlob) {
              await playStaticTimedPreviewBlob(staticBlob);
              return;
            }
          } else {
            const staticBlobPromise =
              fetchStaticVoicePreviewBlob(staticTimedPreview);
            const backendTimedPromise = fetchTimedChunk(chunks[0].words, 0);
            backendTimedPromise.catch(() => undefined);
            const raceOutcome = await this.raceBackendWithStaticPreview(
              backendTimedPromise,
              operation.controller.signal,
            );
            this.ensure(operation);
            if (raceOutcome.kind === "backend") {
              const timedMeta = getSynthesizedAudioMeta(
                raceOutcome.value.audio,
              );
              if (!timedMeta && !raceOutcome.value.provider) {
                recordTtsEngineUsage({
                  provider: "local",
                  fallbackUsed: Boolean(raceOutcome.value.usedFallbackVoice),
                  fallbackReason: null,
                  voiceId: staticTimedPreview.voiceId,
                  voiceGender: resolveVoiceGender(staticTimedPreview.voiceId),
                });
              }
              useDeviceTts = false;
              nextTimedPrefetch = Promise.resolve(raceOutcome.value);
            } else if (raceOutcome.kind === "backend_error") {
              if (
                isAbort(raceOutcome.error) ||
                isAuthOrValidationError(raceOutcome.error)
              ) {
                throw raceOutcome.error;
              }
              recordIfLocalUnconfiguredError(raceOutcome.error);
              const staticBlob = await this.wait(operation, staticBlobPromise);
              this.ensure(operation);
              if (staticBlob) {
                await playStaticTimedPreviewBlob(staticBlob);
                return;
              }
              nextTimedPrefetch = Promise.reject(raceOutcome.error);
              nextTimedPrefetch.catch(() => undefined);
            } else {
              const staticBlob = await this.wait(operation, staticBlobPromise);
              this.ensure(operation);
              if (staticBlob) {
                await playStaticTimedPreviewBlob(staticBlob);
                return;
              }
              nextTimedPrefetch = backendTimedPromise;
              useDeviceTts = false;
            }
          }
        }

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
          if (useDeviceTts) {
            nextTimedPrefetch = null;
            if (
              completedChunks === 0 &&
              !preferWarmWasmTimedPreview &&
              (await this.tryPlayBundledStaticVoicePreview(
                operation,
                options,
                words,
                canMap,
              ))
            ) {
              recordTimedUtterance({
                provider: "local",
                voiceId: operation.voice.cacheVoiceId,
              });
              return;
            }
            elapsed += await this.playDeviceFallbackSpeech(
              operation,
              chunks.length === 1 && options.text?.trim()
                ? options.text
                : chunk.words.join(" "),
              {
                words: chunk.words,
                onStart: () => onStart(),
                onWord,
                onTransportChosen: (transport) =>
                  recordTimedUtterance(
                    resolveDeviceVoice(operation.voice, transport),
                  ),
              },
            );
            completedChunks += 1;
            continue;
          }
          const key = makeTimedKeyForWords(chunk.words);
          let matchedCacheKey = key;
          let synthesizedTimedOk = false;
          let callingPlainSample = false;
          try {
            const cachedHit = !isEphemeral
              ? this.findTimedCacheEntry(operation.voice, chunk.words)
              : null;
            let timed = cachedHit?.speech;
            if (cachedHit) {
              matchedCacheKey = cachedHit.key;
            }
            if (!timed) {
              if (
                !nextTimedPrefetch &&
                fallback &&
                !canUseGoogleTtsFallback() &&
                Date.now() < this.timedCooldownUntil
              ) {
                callingPlainSample = true;
                await fallback();
                return;
              }
              timed = await (nextTimedPrefetch ??
                fetchTimedChunk(chunk.words, idx));
            }
            nextTimedPrefetch = null;
            this.ensure(operation);
            synthesizedTimedOk = true;
            // Giữ âm thanh và mốc theo từng đoạn của trang để khi bé chọn một từ có thể phát
            // lại đúng phần đã nghe.
            if (
              timed.words?.length &&
              matchesRequestedVoice(operation.voice.cacheVoiceId, timed) &&
              matchesRequestedVoice(
                operation.voice.cacheVoiceId,
                getSynthesizedAudioMeta(timed.audio),
              )
            ) {
              this.recordPageSampleSegment(
                operation,
                timed.audio,
                chunk.words,
                timed.words,
                timed.cachedSpeed,
              );
            }
            const timedMeta = getSynthesizedAudioMeta(timed.audio);
            recordTimedUtterance({
              provider: timedMeta?.provider ?? operation.voice.provider,
              voiceId:
                timed.resolvedVoiceId ??
                timedMeta?.resolvedVoiceId ??
                operation.voice.cacheVoiceId,
              region: timedMeta?.region ?? operation.voice.region,
              modelVersion:
                timedMeta?.modelVersion ?? operation.voice.modelVersion,
            });
            this.setFallbackNotice(
              timed.usedFallbackVoice ? getServerFallbackVoiceNotice() : null,
            );
            // Prefetch the next timed chunk in parallel once playback of the
            // current chunk is underway so multi-chunk pages have zero
            // inter-chunk synthesis stalls without wasting synthesis if stopped
            // immediately or failing autoplay.
            let prefetchedNextChunk = false;
            const maybePrefetchNextChunk =
              idx + 1 < chunks.length
                ? (currentTime: number, duration: number) => {
                    if (
                      prefetchedNextChunk ||
                      operation.controller.signal.aborted
                    ) {
                      return;
                    }
                    if (
                      currentTime > 0 &&
                      (currentTime >= 1.0 ||
                        (Number.isFinite(duration) &&
                          duration > 0 &&
                          currentTime / duration >= 0.25))
                    ) {
                      prefetchedNextChunk = true;
                      nextTimedPrefetch = fetchTimedChunk(
                        chunks[idx + 1].words,
                        idx + 1,
                      );
                      nextTimedPrefetch.catch(() => undefined);
                    }
                  }
                : undefined;
            try {
              const timedPlaybackRate = computeEffectivePlaybackRate(
                operation.voice.speed,
                timed.cachedSpeed,
              );
              elapsed += await this.playAudio(
                operation,
                timed.audio,
                timed.words,
                elapsed,
                onStart,
                onWord,
                maybePrefetchNextChunk,
                timedPlaybackRate,
                timed.resolvedVoiceId,
              );
            } catch (playErr) {
              this.ensure(operation);
              if (isNotAllowedError(playErr)) {
                this.setFallbackNotice(AUTOPLAY_BLOCKED_NOTICE);
                throw playErr;
              }
              if (playErr instanceof CompressedAudioDecodeError) {
                const stale = this.cache.get(matchedCacheKey);
                if (stale) {
                  this.cacheBytes = Math.max(
                    0,
                    this.cacheBytes - stale.audio.size,
                  );
                  this.cache.delete(matchedCacheKey);
                }
                const wavTimed = await fetchTimedChunk(chunk.words, idx, "wav");
                this.ensure(operation);
                if (
                  wavTimed.audio.type.trim().length > 0 &&
                  !isWavAudioBlob(wavTimed.audio)
                ) {
                  throw unavailable();
                }
                const wavTimedPlaybackRate = computeEffectivePlaybackRate(
                  operation.voice.speed,
                  wavTimed.cachedSpeed,
                );
                elapsed += await this.playAudio(
                  operation,
                  wavTimed.audio,
                  wavTimed.words,
                  elapsed,
                  onStart,
                  onWord,
                  undefined,
                  wavTimedPlaybackRate,
                  wavTimed.resolvedVoiceId,
                );
              } else {
                throw playErr;
              }
            }
          } catch (error) {
            nextTimedPrefetch = null;
            if (callingPlainSample) throw error;
            this.ensure(operation);
            if (isAbort(error) || error instanceof PartialPlaybackError)
              throw error;
            if (isNotAllowedError(error)) {
              // Autoplay blocked: NEVER evict valid cached audio or trigger timedCooldownUntil!
              this.setFallbackNotice(AUTOPLAY_BLOCKED_NOTICE);
              throw error;
            }
            const invalid = this.cache.get(matchedCacheKey);
            if (invalid) {
              this.cacheBytes = Math.max(
                0,
                this.cacheBytes - invalid.audio.size,
              );
              this.cache.delete(matchedCacheKey);
            }
            const errProviderCode =
              typeof error === "object" && error !== null
                ? ((
                    error as {
                      provider_code?: unknown;
                      providerCode?: unknown;
                    }
                  ).provider_code ??
                  (error as { providerCode?: unknown }).providerCode)
                : undefined;
            const isUnconfiguredLocalErr =
              recordIfLocalUnconfiguredError(error) ||
              errProviderCode === "LOCAL_VOICE_UNCONFIGURED";
            if (
              (!hasTimedCacheTarget || isPrivateBook) &&
              (isUnconfiguredLocalErr ||
                isHostedNoLiveServerTts(error, operation.voice))
            ) {
              markSessionLocalVoiceUnconfiguredMiss(
                operation.voice.requestedVoiceId ??
                  operation.voice.cacheVoiceId,
                "timed_uncached",
              );
            }
            const healthForFallback =
              getVoiceEngineHealthForRouting() ?? getCachedVoiceEngineHealth();
            const isDeadLocalWorkerNoCloud =
              isUnconfiguredLocalErr ||
              isPermanentlyHostedLocalUnconfigured() ||
              ((isLocalVoiceOutageError(error) ||
                isLocalVoiceUnavailableHealth()) &&
                !hasPermittedCloudServerTts(healthForFallback));
            // Prefer the same locked voice via the short endpoint before
            // switching providers, unless local worker is unconfigured or dead
            // with no permitted cloud TTS (avoiding a duplicate 503/timeout
            // roundtrip and preserving word timings via WASM/device TTS).
            if (
              completedChunks === 0 &&
              Boolean(options.bypassSessionLock) &&
              isTechnicalServerOutage(error) &&
              (await this.tryPlayBundledStaticVoicePreview(
                operation,
                options,
                words,
                canMap,
              ))
            ) {
              recordTimedUtterance({
                provider: "local",
                voiceId: operation.voice.cacheVoiceId,
              });
              return;
            }
            // Chỉ khởi động lại toàn bài theo đường dự phòng này khi chưa phát xong đoạn nào,
            // tránh lặp phần bé vừa nghe.
            if (!completedChunks && fallback && !isDeadLocalWorkerNoCloud) {
              this.timedCooldownUntil = Date.now() + 15_000;
              await fallback();
              return;
            }
            if (
              (!synthesizedTimedOk || !fallback || isDeadLocalWorkerNoCloud) &&
              canUseAllowedDeviceFallbackTts(operation, error)
            ) {
              useDeviceTts = true;
              elapsed += await this.playDeviceFallbackSpeech(
                operation,
                chunk.words.join(" "),
                {
                  words: chunk.words,
                  onStart: () => onStart(),
                  onWord,
                  onTransportChosen: (transport) =>
                    recordTimedUtterance(
                      resolveDeviceVoice(operation.voice, transport),
                    ),
                },
              );
              completedChunks += 1;
              continue;
            }
            this.timedCooldownUntil = Date.now() + 15_000;
            this.setFallbackNotice(getLockedVoiceUnavailableNotice());
            throw unavailable();
          }
          completedChunks += 1;
        }
        this.ensure(operation);
        options.onEnded?.();
      },
      Infinity,
      1,
      Boolean(
        options.bypassSessionLock ||
        this.defaultCacheContext?.bypassSessionLock,
      ),
      options.utteranceKind,
      options.startBy,
    );

  private cacheShort(
    key: string,
    entry: {
      readonly audio: Blob;
      readonly usedFallbackVoice: boolean;
      readonly cachedSpeed: number | null;
    },
  ): void {
    if (entry.audio.size > 4 * 1024 * 1024) return;
    const prev = this.shortCache.get(key);
    if (prev) {
      this.shortCacheBytes = Math.max(
        0,
        this.shortCacheBytes - prev.audio.size,
      );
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
      this.shortCacheBytes = Math.max(
        0,
        this.shortCacheBytes - (this.shortCache.get(first)?.audio.size ?? 0),
      );
      this.shortCache.delete(first);
    }
  }

  private cacheTimed(key: string, speech: TimedSpeech): void {
    if (speech.audio.size > 8 * 1024 * 1024) return;
    const prev = this.cache.get(key);
    if (prev) {
      this.cacheBytes = Math.max(0, this.cacheBytes - prev.audio.size);
      this.cache.delete(key);
    }
    this.cache.set(key, speech);
    this.cacheBytes += speech.audio.size;
    while (this.cache.size > 6 || this.cacheBytes > 16 * 1024 * 1024) {
      const first = this.cache.keys().next().value;
      if (first === undefined) break;
      this.cacheBytes = Math.max(
        0,
        this.cacheBytes - (this.cache.get(first)?.audio.size ?? 0),
      );
      this.cache.delete(first);
    }
  }

  private cachePhonics(
    key: string,
    speech: SynthesizedPhonicsSpeech,
    voiceId: string,
  ): void {
    if (
      !matchesRequestedVoice(voiceId, speech) ||
      !matchesRequestedVoice(voiceId, getSynthesizedAudioMeta(speech.audio))
    )
      return;
    if (speech.audio.size > 6 * 1024 * 1024) return;
    setSharedBackendPhonics(key, speech);
    const prev = this.phonicsCache.get(key);
    if (prev) {
      this.phonicsCacheBytes = Math.max(
        0,
        this.phonicsCacheBytes - prev.audio.size,
      );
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
      this.phonicsCacheBytes = Math.max(
        0,
        this.phonicsCacheBytes -
          (this.phonicsCache.get(first)?.audio.size ?? 0),
      );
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
    resolvedVoiceId?: string | null,
  ): Promise<number> {
    this.ensure(operation);
    const clipVoiceId =
      (typeof source === "string"
        ? undefined
        : getSynthesizedAudioMeta(source)?.resolvedVoiceId?.trim()) ||
      resolvedVoiceId?.trim() ||
      operation.voice.cacheVoiceId;
    if (operation.audibleVoiceId && operation.audibleVoiceId !== clipVoiceId) {
      this.setFallbackNotice(getLockedVoiceUnavailableNotice());
      throw new PartialPlaybackError();
    }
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
    const borrowedAudio = canReuseUnlockedMobileAudio()
      ? acquireUnlockedAudioElement()
      : null;
    const reusePhonicsAudio = operation.phonicsAudio !== undefined;
    let audio: HTMLAudioElement;
    const applyPlaybackRate = (el: HTMLAudioElement) => {
      // Exact speed matches use playbackRate=1; speed-fallback cache hits scale
      // cleanly to requestedSpeed / cachedSpeed while preserving pitch and word timings.
      el.defaultPlaybackRate = playbackRate;
      el.playbackRate = playbackRate;
      el.preservesPitch = true;
    };
    try {
      if (borrowedAudio && canReuseSpeechElement(borrowedAudio.audio, source)) {
        audio = borrowedAudio.audio;
        audio.muted = false;
        audio.src = url;
      } else if (
        operation.phonicsAudio &&
        canReuseSpeechElement(operation.phonicsAudio, source)
      ) {
        audio = operation.phonicsAudio;
        audio.src = url;
      } else {
        audio = new Audio(url);
        if (reusePhonicsAudio) operation.phonicsAudio = audio;
      }
      applyPlaybackRate(audio);
      audio.volume = getSpeechVolume();
      this.ensure(operation);
    } catch (error) {
      borrowedAudio?.release();
      releaseUrl();
      throw error;
    }
    return new Promise<number>((resolve, reject) => {
      const output = attachSpeechGain(audio, source);
      // The original blob only represents the sound at its original rate.
      // Observe this player's local output, never the microphone or a URL.
      const renderedEcho =
        operation.echoReference &&
        typeof source !== "string" &&
        playbackRate !== 1
          ? output?.observeRendered?.()
          : undefined;
      let preparedEcho:
        ReturnType<typeof PlaybackEchoReference.prepare> | undefined;
      let settled = false;
      let notifiedStart = false;
      let lastIndex = -1;
      let validated = !timeline;
      let lastObservedAudioTime = audio.currentTime;
      let lastProgressAt = Date.now();
      let stallWatchdogTimer: number | null = null;
      let fade: Promise<void> | undefined;
      let finishFade: (() => void) | undefined;
      let fadeTimer: number | undefined;
      const absolute = timeline?.map((word) => ({
        ...word,
        start: word.start + offset,
        end: word.end + offset,
      }));
      const signal = operation.controller.signal;
      const voiceSwitch = createManualVoiceSwitch(audio);
      const active = () =>
        !settled && this.current === operation && !signal.aborted;
      const finish = (error?: unknown) => {
        if (settled) return;
        voiceSwitch.finish(!error && !operation.paused && active());
        settled = true;
        if (finishFade) {
          window.clearTimeout(fadeTimer);
          // Even if the clip reached its natural end during a switch, never
          // start the next syllable or mark this sequence as completed.
          error = stopped();
          finishFade();
        }
        if (stallWatchdogTimer !== null) {
          window.clearInterval(stallWatchdogTimer);
          stallWatchdogTimer = null;
        }
        const duration = Number.isFinite(audio.duration)
          ? audio.duration
          : (timeline?.at(-1)?.end ?? 0);
        signal.removeEventListener("abort", abort);
        this.cancelFrame();
        if (this.media === media) this.media = null;
        audio.onended =
          audio.onerror =
          audio.onpause =
          audio.ontimeupdate =
          audio.onloadedmetadata =
          audio.onstalled =
          audio.onwaiting =
            null;
        audio.pause();
        const rendered = renderedEcho?.finish(
          !error &&
            notifiedStart &&
            !signal.aborted &&
            this.current === operation,
        );
        output?.release();
        audio.src = "";
        borrowedAudio?.release();
        releaseUrl();
        if (error) reject(error);
        else {
          if (
            operation.echoReference &&
            this.current === operation &&
            !signal.aborted &&
            notifiedStart &&
            duration > 0 &&
            duration <= MAX_ECHO_SOURCE_SECONDS &&
            (playbackRate === 1 || rendered) &&
            typeof source !== "string"
          ) {
            void operation.echoReference.remember(
              source,
              rendered ? async () => rendered : preparedEcho,
            );
          }
          resolve(duration);
        }
      };
      const hasReachedNaturalAudioEnd = () =>
        audio.ended ||
        (!operation.paused &&
          audio.paused &&
          lastObservedAudioTime > 0 &&
          Number.isFinite(audio.duration) &&
          audio.duration > 0 &&
          audio.currentTime >= Math.max(0, audio.duration - 0.08));
      // Media focus can be revoked by the OS without an error or ended
      // event. A user pause is resumable, but a browser interruption must
      // release the clip and never advance the lesson or try another voice.
      const settlePausedMedia = () => {
        if (!active() || operation.paused) return false;
        if (hasReachedNaturalAudioEnd()) {
          finish();
          return true;
        }
        if (!notifiedStart || !audio.paused) return false;
        finish(document.hidden ? stopped() : new PartialPlaybackError());
        return true;
      };
      const fail = () => {
        if (
          audio.currentTime <= 0 &&
          typeof source !== "string" &&
          !isWavAudioBlob(source)
        ) {
          finish(new CompressedAudioDecodeError());
          return;
        }
        finish(
          audio.currentTime > 0 ? new PartialPlaybackError() : unavailable(),
        );
      };
      const validate = () => {
        if (validated) return;
        if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
        if (timeline && absolute && timeline.length > 0) {
          const maxEnd = timeline.reduce(
            (max, word) =>
              Number.isFinite(word.end) ? Math.max(max, word.end) : max,
            0,
          );
          if (maxEnd <= 0) {
            fail();
            return;
          }
          // Proportionally rescale & clamp timings to actual decoded audio.duration
          // for realistic MP3 encoder framing/padding deltas (up to +25% or +0.5s),
          // while still rejecting wildly mismatched corrupt sidecar timelines.
          const maxRescalableEnd = Math.max(
            audio.duration * 1.25,
            audio.duration + 0.5,
          );
          if (maxEnd > maxRescalableEnd) {
            fail();
            return;
          }
          if (maxEnd > audio.duration + 0.01) {
            const scale = audio.duration / maxEnd;
            let prevEnd = offset;
            for (let i = 0; i < absolute.length; i += 1) {
              const src = timeline[i];
              const scaledStart = Math.max(
                prevEnd,
                Math.min(offset + audio.duration, offset + src.start * scale),
              );
              const scaledEnd = Math.max(
                scaledStart,
                Math.min(offset + audio.duration, offset + src.end * scale),
              );
              absolute[i] = {
                ...src,
                start: scaledStart,
                end: scaledEnd,
              };
              prevEnd = scaledEnd;
            }
          }
        }
        validated = true;
      };
      const recordAudioProgress = () => {
        if (audio.currentTime > lastObservedAudioTime + 0.005) {
          lastObservedAudioTime = audio.currentTime;
          lastProgressAt = Date.now();
        }
      };
      const tick = () => {
        if (!active() || operation.paused) return;
        recordAudioProgress();
        if (settlePausedMedia() || audio.paused) return;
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
          lastProgressAt = Date.now();
          applyPlaybackRate(audio);
          await audio.play();
          if (!active()) return;
          // A late media promise can run before the deadline timer. Reject
          // it before displaying a step, reporting a voice or saying playing.
          this.ensure(operation);
          lastProgressAt = Date.now();
          applyPlaybackRate(audio);
          validate();
          if (!active()) return;
          if (operation.paused) {
            audio.pause();
            return;
          }
          this.onState("playing");
          if (!reusePhonicsAudio || !notifiedStart) {
            notifiedStart = true;
            if (
              operation.echoReference &&
              typeof source !== "string" &&
              playbackRate === 1 &&
              audio.duration > 0 &&
              audio.duration <= MAX_ECHO_SOURCE_SECONDS
            )
              preparedEcho ??= PlaybackEchoReference.prepare(source);
            operation.audibleVoiceId ??= clipVoiceId;
            onStart(audio.duration);
            if (!operation.deviceTransport) {
              this.markSessionServerAudioServed(operation);
            }
          }
          if (audio.ended) {
            finish();
            return;
          }
          if (stallWatchdogTimer === null) {
            stallWatchdogTimer = window.setInterval(() => {
              if (!active()) return;
              if (operation.paused) {
                lastProgressAt = Date.now();
                return;
              }
              recordAudioProgress();
              if (settlePausedMedia()) return;
              if (Date.now() - lastProgressAt >= 12_000) {
                fail();
              }
            }, 500);
          }
          this.cancelFrame();
          this.frame = requestAnimationFrame(tick);
        } catch (error) {
          if (active()) {
            if (error instanceof Error && error.name === "NotAllowedError") {
              const blocked = new Error(
                tSpeechPlayback("speech.playback.autoplayBlocked"),
              );
              blocked.name = "NotAllowedError";
              finish(blocked);
              return;
            }
            const isDecodeReject =
              error instanceof Error &&
              (error.name === "NotSupportedError" ||
                error.name === "EncodingError" ||
                /decode|codec|format|unsupported/i.test(error.message));
            if (
              isDecodeReject &&
              audio.currentTime <= 0 &&
              typeof source !== "string" &&
              !isWavAudioBlob(source) &&
              !isAbort(error)
            ) {
              finish(new CompressedAudioDecodeError());
              return;
            }
            finish(error);
          }
        }
      };
      const fadeAndStop = (): Promise<void> => {
        if (fade) return fade;
        if (!active() || !notifiedStart || audio.paused || !audio.volume) {
          if (active()) this.stop();
          return Promise.resolve();
        }
        const startedAt = performance.now();
        const initialVolume = audio.volume;
        fade = new Promise<void>((resolve) => {
          finishFade = resolve;
          const remainingOnClock = output?.fade?.(WORD_SWITCH_FADE_MS);
          if (remainingOnClock) {
            const endSwitch = () => {
              if (!active()) return;
              const remaining = remainingOnClock();
              // A backdrop transition can suspend the audio clock. Never
              // strand the switch waiting on a clock that stopped moving.
              if (
                remaining > 0 &&
                performance.now() - startedAt < 2 * WORD_SWITCH_FADE_MS
              ) {
                fadeTimer = window.setTimeout(endSwitch, Math.ceil(remaining));
              } else this.stop();
            };
            fadeTimer = window.setTimeout(endSwitch, WORD_SWITCH_FADE_MS);
            return;
          }
          const updateVolume = () => {
            if (!active()) return;
            const remaining = Math.max(
              0,
              WORD_SWITCH_FADE_MS - (performance.now() - startedAt),
            );
            try {
              audio.volume = initialVolume * (remaining / WORD_SWITCH_FADE_MS);
            } catch {
              // Some native media controls do not allow programmatic gain.
              this.stop();
              return;
            }
            if (!remaining || audio.paused) this.stop();
            else
              fadeTimer = window.setTimeout(
                updateVolume,
                Math.min(5, remaining),
              );
          };
          fadeTimer = window.setTimeout(updateVolume, 5);
        });
        return fade;
      };
      const media: ActiveMedia = {
        pause: () => {
          audio.pause();
          voiceSwitch.cancel();
        },
        resume: begin,
        prepareSwitch: voiceSwitch.prepare,
        cancelSwitch: voiceSwitch.cancel,
        fadeAndStop,
      };
      this.media = media;
      const abort = () => finish(stopped());
      signal.addEventListener("abort", abort, { once: true });
      audio.onloadedmetadata = () => {
        if (active()) {
          applyPlaybackRate(audio);
          validate();
        }
      };
      audio.ontimeupdate = () => {
        if (active()) {
          recordAudioProgress();
          this.cancelFrame();
          tick();
        }
      };
      audio.onstalled = () => {
        if (active()) {
          recordAudioProgress();
        }
      };
      audio.onwaiting = () => {
        if (active()) {
          recordAudioProgress();
        }
      };
      audio.onended = () => {
        if (active() && (!reusePhonicsAudio || audio.ended !== false)) finish();
      };
      audio.onpause = () => {
        if (active()) {
          recordAudioProgress();
          settlePausedMedia();
        }
      };
      audio.onerror = () => {
        if (active()) fail();
      };
      void begin();
    });
  }
}

class PartialPlaybackError extends Error {
  override readonly name = INTERRUPTED_PLAYBACK;

  constructor() {
    super(tSpeechPlayback("speech.playback.partialPlayback"));
  }
}

class CompressedAudioDecodeError extends Error {
  constructor() {
    super("Compressed TTS audio failed to decode; retrying with WAV fallback.");
    this.name = "CompressedAudioDecodeError";
  }
}
