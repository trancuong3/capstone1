/**
 * Eager STT + TTS Preloader for ViRead (Web, Mobile Web, and Android WebView APK).
 *
 * Warm the engines on explicit microphone or voice actions during preparation
 * and on entry to spoken activities. Browsing a book and quiet reading should
 * not trigger model downloads.
 */

import { getBrowserAccessToken } from "@/lib/api/browser-auth";
import {
  getApiActorGeneration,
  registerCacheResetListener,
} from "@/lib/api/read-cache";
import { createSpeechService } from "@/lib/api/speech-service";
import { canSendSpeech } from "@/lib/reading/device-stt-policy";
import * as androidAudioUnlock from "@/lib/reading/android-audio-unlock";
import {
  detectBrowserWasmSttSupport,
  getBrowserWasmSttClient,
  getWasmModelCacheStatus,
  type WasmSttProgressEvent,
} from "@/lib/reading/browser-wasm-stt";
import {
  DEFAULT_VIETNAMESE_PHONICS_WARMUP_UNITS,
  detectBrowserWasmTtsSupport,
  getBrowserWasmTtsClient,
  type WasmTtsProgressEvent,
} from "@/lib/reading/browser-wasm-tts";
import {
  getDeviceTeacherTransport,
  requiresDeviceTeacherVoice,
} from "@/lib/reading/device-teacher-voice";
import { isInjectedTestSpeechRecognition } from "@/lib/reading/local-segment-speech-recognition";
import {
  getAndroidSpeechCapabilities,
  isAndroidNativeSpeechAvailable,
  type AndroidSpeechCapabilities,
} from "@/lib/reading/native-speech-bridge";
import {
  getActiveSessionVoiceLock,
  getEffectiveVoiceId,
  getSelectedDeviceTeacherVoiceId,
  getVoicePolicyPreferences,
  registerVoiceCacheInvalidator,
} from "@/lib/reading/session-voice-lock";
import { buildPhonicsLesson } from "@/lib/reading/phonics-lesson";
import { getSpeechPreferences } from "@/lib/reading/speech-preferences";
import { normalizeVietnameseWord } from "@/lib/reading/vietnamese-text";
import {
  fetchVoiceEngineHealth,
  getCachedVoiceEngineHealth,
  getFreshVoiceEngineHealth,
  getVoiceEngineHealthForRouting,
  isPermanentlyHostedLocalUnconfigured,
  mapLocalVoiceToGoogleBackup,
  recordSttEngineUsage,
  recordTtsEngineUsage,
  type VoiceEngineHealthSnapshot,
} from "@/lib/reading/voice-engine-status";
import {
  resolveVoiceGender,
  type VoiceGender,
} from "@/lib/reading/voice-persona";

export type VoiceEnginePreloadStatus =
  "idle" | "loading" | "ready" | "degraded";

export interface VoicePreloadState {
  readonly sttStatus: VoiceEnginePreloadStatus;
  readonly ttsStatus: VoiceEnginePreloadStatus;
  readonly sttEngineLabel: string | null;
  readonly sttProgressStage: string | null;
  readonly ttsProgressStage: string | null;
  readonly wasmDownloadActive: boolean;
  readonly wasmDownloadPercent: number | null;
  readonly wasmDownloadFile: string | null;
  readonly startedAt: number | null;
  readonly readyAt: number | null;
}

export interface PreloadReadingVoiceOptions {
  readonly bookId?: string | null;
  readonly pageId?: string | null;
  readonly pageRevisionId?: string | null;
  readonly isPrivateBook?: boolean;
  readonly previewWords?: readonly string[];
  /** Cancel this page's sample requests without retiring the shared engines. */
  readonly ttsCueSignal?: AbortSignal;
  readonly warmWasmStt?: boolean;
  readonly warmTts?: boolean;
}

const INITIAL_STATE: VoicePreloadState = {
  sttStatus: "idle",
  ttsStatus: "idle",
  sttEngineLabel: null,
  sttProgressStage: null,
  ttsProgressStage: null,
  wasmDownloadActive: false,
  wasmDownloadPercent: null,
  wasmDownloadFile: null,
  startedAt: null,
  readyAt: null,
};

const listeners = new Set<() => void>();
let state: VoicePreloadState = INITIAL_STATE;
let activePreloadPromise: Promise<void> | null = null;
let wasmInitPromise: Promise<boolean> | null = null;
let wasmTtsInitPromise: Promise<boolean> | null = null;
let wasmTtsWarmGender: VoiceGender | null = null;
let wasmProgressUnsub: (() => void) | null = null;
let wasmTtsProgressUnsub: (() => void) | null = null;
let sttProgressFraction: number | null = null;
let ttsProgressFraction: number | null = null;
let pendingTtsWarmOptions: PreloadReadingVoiceOptions | null = null;
// undefined while probing, null if the probe finished without a server.
let activeCueHealth: VoiceEngineHealthSnapshot | null | undefined;
let activeCues: {
  key: string;
  controller: AbortController;
  pageSignal?: AbortSignal;
  done: Promise<void>;
} | null = null;
let cueActorGeneration = getApiActorGeneration();
const MAX_PREFETCHED_CUES = 96;
const prefetchedTtsKeys = new Set<string>();

function warmAudioUnlockSafely(): void {
  if (typeof window === "undefined") return;
  try {
    androidAudioUnlock.installAndroidAudioUnlock();
    const maybeGetWarmCtx = (
      androidAudioUnlock as { getWarmAudioContext?: () => AudioContext | null }
    ).getWarmAudioContext;
    const warmCtx =
      typeof maybeGetWarmCtx === "function" ? maybeGetWarmCtx() : null;
    if (warmCtx && warmCtx.state === "suspended") {
      void warmCtx.resume().catch(() => undefined);
    }
  } catch {
    // Best-effort audio unlock warmup only; never fail preload.
  }
}

function computeAggregateWasmProgress(): {
  readonly active: boolean;
  readonly percent: number | null;
} {
  const parts: number[] = [];
  if (sttProgressFraction !== null) parts.push(sttProgressFraction);
  if (ttsProgressFraction !== null) parts.push(ttsProgressFraction);
  if (parts.length === 0) {
    return { active: false, percent: null };
  }
  const active = parts.some((p) => p < 1);
  if (!active) {
    return { active: false, percent: 100 };
  }
  const avg = parts.reduce((sum, p) => sum + p, 0) / parts.length;
  return {
    active: true,
    percent: Math.min(99, Math.max(1, Math.round(avg * 100))),
  };
}

function updateState(patch: Partial<VoicePreloadState>): void {
  const next: VoicePreloadState = { ...state, ...patch };
  if (
    next.sttStatus === state.sttStatus &&
    next.ttsStatus === state.ttsStatus &&
    next.sttEngineLabel === state.sttEngineLabel &&
    next.sttProgressStage === state.sttProgressStage &&
    next.ttsProgressStage === state.ttsProgressStage &&
    next.wasmDownloadActive === state.wasmDownloadActive &&
    next.wasmDownloadPercent === state.wasmDownloadPercent &&
    next.wasmDownloadFile === state.wasmDownloadFile &&
    next.startedAt === state.startedAt &&
    next.readyAt === state.readyAt
  ) {
    return;
  }
  state = next;
  listeners.forEach((fn) => fn());
}

function recordWasmSttBadgeIfOffline(): void {
  if (!canSendSpeech()) {
    recordSttEngineUsage({
      provider: "wasm",
      fallbackUsed: false,
      fallbackReason: null,
    });
    return;
  }
  if (isAndroidNativeSpeechAvailable()) return;
  const health = getFreshVoiceEngineHealth();
  if (health?.local.available && health.local.stt_ready) return;
  const unconfigured = isPermanentlyHostedLocalUnconfigured(health);
  recordSttEngineUsage({
    provider: "wasm",
    fallbackUsed: !unconfigured && health?.local.configured !== false,
    fallbackReason:
      unconfigured || health?.local.configured === false
        ? null
        : "LOCAL_STT_UNAVAILABLE",
  });
}

function recordWasmTtsBadgeIfOffline(gender: VoiceGender): void {
  if (isAndroidNativeSpeechAvailable()) return;
  const health = getFreshVoiceEngineHealth();
  if (hasLiveServerTts(health)) return;
  const unconfigured = isPermanentlyHostedLocalUnconfigured(health);
  recordTtsEngineUsage({
    provider: "wasm_tts",
    fallbackUsed: !unconfigured && health?.local.configured !== false,
    fallbackReason:
      unconfigured || health?.local.configured === false
        ? null
        : "LOCAL_TTS_UNAVAILABLE",
    voiceId: getEffectiveVoiceId(),
    voiceGender: gender,
  });
}

export function getVoicePreloadState(): VoicePreloadState {
  return state;
}

export function subscribeVoicePreloadState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function startWasmSttWarmup(): Promise<boolean> {
  const wasmClient = getBrowserWasmSttClient();
  if (wasmClient.isReady()) {
    sttProgressFraction = 1;
    const agg = computeAggregateWasmProgress();
    updateState({
      sttStatus: "ready",
      sttEngineLabel: "Offline (WASM)",
      sttProgressStage: "ready",
      wasmDownloadActive: agg.active,
      wasmDownloadPercent: agg.percent,
      wasmDownloadFile: agg.active ? state.wasmDownloadFile : null,
    });
    recordWasmSttBadgeIfOffline();
    return Promise.resolve(true);
  }
  if (wasmInitPromise) {
    return wasmInitPromise;
  }
  sttProgressFraction = 0.05;
  const initialAgg = computeAggregateWasmProgress();
  updateState({
    sttStatus: "loading",
    sttEngineLabel: "Offline (WASM)",
    sttProgressStage: "loading",
    wasmDownloadActive: initialAgg.active,
    wasmDownloadPercent: initialAgg.percent,
  });
  wasmProgressUnsub?.();
  wasmProgressUnsub = wasmClient.subscribeProgress(
    (evt: WasmSttProgressEvent) => {
      const evRecord = evt as {
        stage: string;
        file?: string;
        index?: number;
        total?: number;
      };
      if (
        typeof evRecord.index === "number" &&
        typeof evRecord.total === "number" &&
        evRecord.total > 0
      ) {
        sttProgressFraction = Math.min(
          0.98,
          Math.max(0.05, (evRecord.index + 0.5) / evRecord.total),
        );
      } else if (evRecord.stage === "ready") {
        sttProgressFraction = 1;
      }
      const agg = computeAggregateWasmProgress();
      updateState({
        sttStatus: evt.stage === "ready" ? "ready" : "loading",
        sttEngineLabel: "Offline (WASM)",
        sttProgressStage: evt.stage,
        wasmDownloadActive: agg.active,
        wasmDownloadPercent: agg.percent,
        wasmDownloadFile: agg.active
          ? (evRecord.file ?? state.wasmDownloadFile)
          : null,
      });
    },
  );
  wasmInitPromise = wasmClient
    .init()
    .then(() => {
      sttProgressFraction = 1;
      const agg = computeAggregateWasmProgress();
      updateState({
        sttStatus: "ready",
        sttEngineLabel: "Offline (WASM)",
        sttProgressStage: "ready",
        wasmDownloadActive: agg.active,
        wasmDownloadPercent: agg.percent,
        wasmDownloadFile: agg.active ? state.wasmDownloadFile : null,
      });
      recordWasmSttBadgeIfOffline();
      return true;
    })
    .catch(() => {
      sttProgressFraction = null;
      const agg = computeAggregateWasmProgress();
      updateState({
        sttStatus: "degraded",
        sttProgressStage: "error",
        wasmDownloadActive: agg.active,
        wasmDownloadPercent: agg.percent,
        wasmDownloadFile: agg.active ? state.wasmDownloadFile : null,
      });
      return false;
    })
    .finally(() => {
      wasmProgressUnsub?.();
      wasmProgressUnsub = null;
      if (!wasmClient.isReady()) {
        wasmInitPromise = null;
      }
    });
  return wasmInitPromise;
}

function triggerWasmPhonicsUnitWarmup(
  client: ReturnType<typeof getBrowserWasmTtsClient>,
  resolvedGender: VoiceGender,
): void {
  if (typeof client.warmPhonicsUnits !== "function") {
    return;
  }
  void client
    .warmPhonicsUnits(DEFAULT_VIETNAMESE_PHONICS_WARMUP_UNITS, {
      gender: resolvedGender,
      region: getVoicePolicyPreferences().region,
      speed: getSpeechPreferences().speed,
    })
    .catch(() => undefined);
}

function startWasmTtsWarmup(gender?: VoiceGender): Promise<boolean> {
  const resolvedGender =
    gender ??
    resolveVoiceGender(
      requiresDeviceTeacherVoice()
        ? getSelectedDeviceTeacherVoiceId()
        : getEffectiveVoiceId(),
    );
  if (
    (isAndroidNativeSpeechAvailable() && !requiresDeviceTeacherVoice()) ||
    !detectBrowserWasmTtsSupport().supported
  ) {
    return Promise.resolve(false);
  }
  const client = getBrowserWasmTtsClient();
  if (client.isReady(resolvedGender)) {
    wasmTtsWarmGender = resolvedGender;
    wasmTtsInitPromise = null;
    wasmTtsProgressUnsub?.();
    wasmTtsProgressUnsub = null;
    ttsProgressFraction = 1;
    const agg = computeAggregateWasmProgress();
    updateState({
      ttsStatus: "ready",
      ttsProgressStage: "ready",
      wasmDownloadActive: agg.active,
      wasmDownloadPercent: agg.percent,
      wasmDownloadFile: agg.active ? state.wasmDownloadFile : null,
      readyAt: state.readyAt ?? Date.now(),
    });
    recordWasmTtsBadgeIfOffline(resolvedGender);
    triggerWasmPhonicsUnitWarmup(client, resolvedGender);
    return Promise.resolve(true);
  }
  if (wasmTtsInitPromise && wasmTtsWarmGender === resolvedGender) {
    return wasmTtsInitPromise;
  }
  wasmTtsWarmGender = resolvedGender;
  ttsProgressFraction = 0.05;
  const startAgg = computeAggregateWasmProgress();
  updateState({
    ttsStatus: "loading",
    ttsProgressStage: "loading-tts-model",
    wasmDownloadActive: startAgg.active,
    wasmDownloadPercent: startAgg.percent,
  });
  wasmTtsProgressUnsub?.();
  wasmTtsProgressUnsub = client.subscribeProgress(
    (evt: WasmTtsProgressEvent) => {
      if (evt.gender && evt.gender !== resolvedGender) return;
      if (
        typeof evt.index === "number" &&
        typeof evt.total === "number" &&
        evt.total > 0
      ) {
        ttsProgressFraction = Math.min(
          0.98,
          Math.max(0.05, (evt.index + 0.5) / evt.total),
        );
      }
      const agg = computeAggregateWasmProgress();
      updateState({
        ttsProgressStage: evt.stage,
        wasmDownloadActive: agg.active,
        wasmDownloadPercent: agg.percent,
        wasmDownloadFile: agg.active
          ? (evt.file ?? state.wasmDownloadFile)
          : null,
      });
    },
  );
  const req = client
    .init({ gender: resolvedGender })
    .then(() => {
      if (wasmTtsInitPromise !== req) return true;
      ttsProgressFraction = 1;
      const agg = computeAggregateWasmProgress();
      updateState({
        ttsStatus: "ready",
        ttsProgressStage: "ready",
        wasmDownloadActive: agg.active,
        wasmDownloadPercent: agg.percent,
        wasmDownloadFile: agg.active ? state.wasmDownloadFile : null,
        readyAt: Date.now(),
      });
      recordWasmTtsBadgeIfOffline(resolvedGender);
      triggerWasmPhonicsUnitWarmup(client, resolvedGender);
      return true;
    })
    .catch(() => {
      if (wasmTtsInitPromise !== req) return false;
      ttsProgressFraction = null;
      const agg = computeAggregateWasmProgress();
      updateState({
        ttsStatus: "degraded",
        ttsProgressStage: "error",
        wasmDownloadActive: agg.active,
        wasmDownloadPercent: agg.percent,
        wasmDownloadFile: agg.active ? state.wasmDownloadFile : null,
      });
      return false;
    })
    .finally(() => {
      if (wasmTtsInitPromise !== req) return;
      wasmTtsProgressUnsub?.();
      wasmTtsProgressUnsub = null;
      wasmTtsInitPromise = null;
    });
  wasmTtsInitPromise = req;
  return req;
}

export function isHostedBrowserOrigin(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(window.location?.hostname) &&
    window.location.hostname !== "localhost" &&
    window.location.hostname !== "127.0.0.1"
  );
}

function isLocalMockedSpeechHarness(): boolean {
  if (typeof window === "undefined" || isHostedBrowserOrigin()) {
    return false;
  }
  const win = window as unknown as {
    SpeechRecognition?: unknown;
    webkitSpeechRecognition?: unknown;
  };
  const ctor = win.SpeechRecognition ?? win.webkitSpeechRecognition;
  return isInjectedTestSpeechRecognition(ctor);
}

/**
 * Returns true only when browser WASM Vietnamese TTS actually needs warmup:
 * never on native Android WebView, and never on localhost/E2E when local or
 * permitted cloud server TTS is already healthy.
 */
export function shouldWarmWasmTts(
  health: VoiceEngineHealthSnapshot | null = getFreshVoiceEngineHealth() ??
    getCachedVoiceEngineHealth(),
): boolean {
  if (requiresDeviceTeacherVoice()) {
    return getDeviceTeacherTransport() === "wasm_tts";
  }
  if (
    isAndroidNativeSpeechAvailable() ||
    isLocalMockedSpeechHarness() ||
    !detectBrowserWasmTtsSupport().supported
  ) {
    return false;
  }
  const effectiveHealth = health ?? getCachedVoiceEngineHealth();
  if (effectiveHealth) {
    return !hasLiveServerTts(effectiveHealth);
  }
  if (isPermanentlyHostedLocalUnconfigured(null)) {
    return true;
  }
  return isHostedBrowserOrigin();
}

export function warmWasmTtsIfNeeded(
  gender?: VoiceGender,
  health?: VoiceEngineHealthSnapshot | null,
): Promise<boolean> {
  const resolvedHealth =
    health === undefined
      ? (getFreshVoiceEngineHealth() ?? getCachedVoiceEngineHealth())
      : health;
  if (!shouldWarmWasmTts(resolvedHealth)) {
    return Promise.resolve(false);
  }
  return startWasmTtsWarmup(gender);
}

function hasLiveServerTts(health: VoiceEngineHealthSnapshot | null): boolean {
  if (!health) return false;
  const policy = getVoicePolicyPreferences();
  const cloudTtsAllowed =
    policy.providerMode === "local_with_google_fallback" &&
    policy.allowGoogleTtsFallback;
  const localTtsReady = Boolean(
    health.local.available && health.local.tts_ready,
  );
  const effectiveGender = resolveVoiceGender(getEffectiveVoiceId());
  const elevenLabsUsable = Boolean(
    cloudTtsAllowed &&
    health.elevenlabs?.tts_configured &&
    !health.elevenlabs.tts_cooldown &&
    (effectiveGender !== "male" ||
      health.elevenlabs.male_tts_configured === true),
  );
  return Boolean(
    localTtsReady ||
    elevenLabsUsable ||
    (cloudTtsAllowed &&
      health.google.tts_configured &&
      !health.google.tts_cooldown),
  );
}

function hasBackendTtsCueWarmupTarget(
  health: VoiceEngineHealthSnapshot | null,
): boolean {
  return !requiresDeviceTeacherVoice() && hasLiveServerTts(health);
}

function clearWarmCues(): void {
  activeCues?.controller.abort();
  activeCues = null;
  prefetchedTtsKeys.clear();
}

registerVoiceCacheInvalidator(clearWarmCues);
registerCacheResetListener(() => {
  if (cueActorGeneration === getApiActorGeneration()) return;
  cueActorGeneration = getApiActorGeneration();
  // Retire page text queued by the former account, including pending probes.
  // The device's language models are independent of the account.
  activePreloadPromise = null;
  pendingTtsWarmOptions = null;
  activeCueHealth = undefined;
  clearWarmCues();
});

async function warmInitialTtsCues(
  options: PreloadReadingVoiceOptions,
  health: VoiceEngineHealthSnapshot | null = getVoiceEngineHealthForRouting(),
): Promise<void> {
  if (options.warmTts === false || options.ttsCueSignal?.aborted) return;
  const activeLock = getActiveSessionVoiceLock();
  const policy = getVoicePolicyPreferences();
  const localTtsReady = Boolean(
    health?.local.available && health.local.tts_ready,
  );
  const googleTtsActive = Boolean(
    !localTtsReady &&
    !(health?.elevenlabs?.tts_configured && !health.elevenlabs.tts_cooldown) &&
    policy.providerMode === "local_with_google_fallback" &&
    policy.allowGoogleTtsFallback &&
    health?.google.tts_configured &&
    !health.google.tts_cooldown,
  );
  const rawVoiceId = activeLock?.voiceId ?? getEffectiveVoiceId();
  const voiceId =
    googleTtsActive && !(rawVoiceId ?? "").startsWith("google_")
      ? mapLocalVoiceToGoogleBackup(
          rawVoiceId,
          activeLock?.region ?? policy.region,
        )
      : rawVoiceId;
  const speed = activeLock?.speed ?? getSpeechPreferences().speed;
  const cues: Array<{ text: string; wordSample: boolean }> = [
    { text: "Đến lượt con đọc nhé.", wordSample: false },
  ];
  // Check the original spelling before dropping case and punctuation. A
  // preview must never request a recording that a direct tap would refuse.
  const playable = new Set<string>();
  if (!options.isPrivateBook) {
    for (const raw of options.previewWords ?? []) {
      const lesson = buildPhonicsLesson(raw);
      if (!lesson.supported && !lesson.canPlayWholeWord) continue;
      const word = normalizeVietnameseWord(raw);
      if (word) playable.add(word);
      if (playable.size === 3) break;
    }
  }
  const sampleWords = Array.from(playable);
  for (const word of sampleWords) {
    cues.push({ text: word, wordSample: true });
  }
  const sampleScope = sampleWords.length
    ? [
        options.bookId,
        options.pageId,
        options.pageRevisionId,
        Boolean(options.isPrivateBook),
      ]
    : null;
  const key = JSON.stringify([voiceId, speed, sampleScope, sampleWords]);
  if (
    activeCues?.key === key &&
    activeCues.pageSignal === options.ttsCueSignal &&
    !activeCues.controller.signal.aborted
  )
    return activeCues.done;

  activeCues?.controller.abort();
  const controller = new AbortController();
  const cancelCues = () => controller.abort();
  options.ttsCueSignal?.addEventListener("abort", cancelCues, { once: true });
  window.addEventListener("pagehide", cancelCues, { once: true });
  const run = async () => {
    const speechService = createSpeechService();
    for (const cue of cues) {
      if (controller.signal.aborted) break;
      const cueKey = JSON.stringify([
        voiceId,
        speed,
        cue.wordSample ? sampleScope : null,
        cue.text,
      ]);
      if (prefetchedTtsKeys.has(cueKey)) continue;
      try {
        await speechService.synthesize(cue.text, {
          voiceId,
          speed,
          wordSample: cue.wordSample,
          bookId: cue.wordSample ? (options.bookId ?? null) : null,
          pageId: cue.wordSample ? (options.pageId ?? null) : null,
          pageRevisionId: cue.wordSample
            ? (options.pageRevisionId ?? null)
            : null,
          isPrivateBook: cue.wordSample ? options.isPrivateBook : false,
          cacheScope: cue.wordSample
            ? options.isPrivateBook
              ? "PRIVATE"
              : "CATALOG"
            : "COACHING",
          bypassSessionLock: true,
          timeoutMs: 8_000,
          signal: controller.signal,
        });
      } catch {
        // Best-effort preload only; never block reading flow.
        break;
      }
      if (controller.signal.aborted) break;
      if (prefetchedTtsKeys.size >= MAX_PREFETCHED_CUES) {
        const oldest = prefetchedTtsKeys.values().next().value;
        if (oldest !== undefined) prefetchedTtsKeys.delete(oldest);
      }
      prefetchedTtsKeys.add(cueKey);
    }
  };
  const done = run().finally(() => {
    options.ttsCueSignal?.removeEventListener("abort", cancelCues);
    window.removeEventListener("pagehide", cancelCues);
    if (activeCues?.controller === controller) activeCues = null;
  });
  activeCues = { key, pageSignal: options.ttsCueSignal, controller, done };
  return done;
}

async function warmCurrentTeacher(
  options: PreloadReadingVoiceOptions,
  health: VoiceEngineHealthSnapshot | null,
): Promise<void> {
  if (options.warmTts === false || options.ttsCueSignal?.aborted) return;
  if (hasBackendTtsCueWarmupTarget(health)) {
    return warmInitialTtsCues(options, health);
  }
  activeCues?.controller.abort();
  if (!shouldWarmWasmTts(health)) return;
  const gender = resolveVoiceGender(
    requiresDeviceTeacherVoice()
      ? getSelectedDeviceTeacherVoiceId()
      : getEffectiveVoiceId(),
  );
  if (!getBrowserWasmTtsClient().isReady(gender)) {
    await startWasmTtsWarmup(gender);
  }
}

/**
 * Idempotently preloads STT & TTS engines in parallel across Web, Mobile Web,
 * and Android WebView APK. Safe to call repeatedly on click ("Chuẩn bị đọc"),
 * on preparation mount, and on reading/practice screen mount.
 */
export function preloadReadingVoiceEngines(
  options: PreloadReadingVoiceOptions = {},
): Promise<void> {
  if (typeof window === "undefined") {
    return Promise.resolve();
  }

  warmAudioUnlockSafely();

  const now = Date.now();
  if (state.startedAt === null) {
    updateState({
      startedAt: now,
      sttStatus: state.sttStatus === "ready" ? "ready" : "loading",
      ttsStatus: state.ttsStatus === "ready" ? "ready" : "loading",
    });
  }

  // If already preloading, queue/trigger incremental TTS cue warmup for new
  // previewWords or voice/speed changes without restarting STT/health probing.
  if (activePreloadPromise) {
    if (options.warmTts !== false) {
      if (activeCueHealth !== undefined) {
        void warmCurrentTeacher(
          options,
          getVoiceEngineHealthForRouting() ?? activeCueHealth,
        );
      } else {
        pendingTtsWarmOptions = options;
      }
    }
    return activePreloadPromise;
  }

  // Incremental warmup after an earlier preload completed: if health is fresh
  // and STT is already ready, warm any new previewWords or newly selected
  // voice/speed (including opposite-gender WASM TTS) without resetting STT readiness.
  const existingFreshHealth = getFreshVoiceEngineHealth();
  if (existingFreshHealth && state.sttStatus === "ready") {
    if (
      options.warmWasmStt !== false &&
      (!canSendSpeech() || !isAndroidNativeSpeechAvailable()) &&
      !isLocalMockedSpeechHarness() &&
      detectBrowserWasmSttSupport().supported &&
      !getBrowserWasmSttClient().isReady()
    ) {
      const policy = getVoicePolicyPreferences();
      const localSttOk = Boolean(
        existingFreshHealth.local.available &&
        existingFreshHealth.local.stt_ready,
      );
      const googleSttOk = Boolean(
        policy.providerMode === "local_with_google_fallback" &&
        policy.allowGoogleSttFallback &&
        existingFreshHealth.google.stt_configured &&
        !existingFreshHealth.google.stt_cooldown,
      );
      if (!canSendSpeech() || (!localSttOk && !googleSttOk)) {
        void startWasmSttWarmup();
      }
    }
    return warmCurrentTeacher(options, existingFreshHealth);
  }

  const run = async (): Promise<void> => {
    const isAndroid = isAndroidNativeSpeechAvailable();
    const deviceOnly = !canSendSpeech();
    const useDeviceTeacher = requiresDeviceTeacherVoice();
    const isMockedLocalHarness = isLocalMockedSpeechHarness();
    const wasmSupported =
      (deviceOnly || !isAndroid) &&
      !isMockedLocalHarness &&
      options.warmWasmStt !== false &&
      detectBrowserWasmSttSupport().supported;

    // Kick off independent warmups in parallel immediately:
    // 1. Auth token cache
    // 2. Backend /voice/status health (wakes Render Free backend early!)
    // 3. Android native capabilities (warms Android TextToSpeech + SpeechRecognizer)
    // 4. IndexedDB WASM cache check to start the cached models immediately
    const tokenPromise = getBrowserAccessToken({
      onUnauthorized: () => new Error("unauthorized"),
    }).catch(() => null);
    const healthPromise = fetchVoiceEngineHealth().catch(() => null);
    const androidCapsPromise = isAndroid
      ? getAndroidSpeechCapabilities().catch(() => null)
      : Promise.resolve(null);
    const wasmTtsSupported =
      !isMockedLocalHarness &&
      options.warmTts !== false &&
      detectBrowserWasmTtsSupport().supported;
    const isHostedOrigin = isHostedBrowserOrigin();
    const initialHealth = getFreshVoiceEngineHealth();
    const initialUnconfigured =
      isPermanentlyHostedLocalUnconfigured(initialHealth);

    let earlyWasmStarted = false;
    // A fresh, healthy worker can handle STT. Keep the normal fallback below
    // if the new health probe disagrees, without loading 34 MB speculatively.
    if (
      wasmSupported &&
      (deviceOnly ||
        !(initialHealth?.local.available && initialHealth.local.stt_ready))
    ) {
      if (
        deviceOnly ||
        initialUnconfigured ||
        (initialHealth && !initialHealth.local.stt_ready) ||
        isHostedOrigin
      ) {
        earlyWasmStarted = true;
        void startWasmSttWarmup();
      } else {
        void getWasmModelCacheStatus()
          .then((cacheStatus) => {
            if (cacheStatus.ready && !earlyWasmStarted) {
              const currentHealth = getFreshVoiceEngineHealth();
              if (!currentHealth || !currentHealth.local.stt_ready) {
                earlyWasmStarted = true;
                void startWasmSttWarmup();
              }
            }
          })
          .catch(() => undefined);
      }
    }

    const warmSelectedTts = () => {
      const targetVoice = useDeviceTeacher
        ? getSelectedDeviceTeacherVoiceId()
        : getEffectiveVoiceId();
      const targetGender = resolveVoiceGender(targetVoice);
      return startWasmTtsWarmup(targetGender).then((ok) => {
        if (ok) {
          const latestHealth =
            getVoiceEngineHealthForRouting() ?? getCachedVoiceEngineHealth();
          if (useDeviceTeacher || !hasLiveServerTts(latestHealth)) {
            recordTtsEngineUsage({
              provider: "wasm_tts",
              fallbackUsed: false,
              fallbackReason: null,
              voiceId: targetVoice,
              voiceGender: targetGender,
            });
          }
        }
        return ok;
      });
    };
    if (wasmTtsSupported && shouldWarmWasmTts(initialHealth)) {
      void warmSelectedTts();
    }

    const [, fetchedHealth, androidCaps] = await Promise.all([
      tokenPromise,
      healthPromise,
      androidCapsPromise,
    ]);
    // A reset may have retired this preload while device readiness was pending.
    if (activePreloadPromise !== preload) return;
    const health = fetchedHealth ?? getFreshVoiceEngineHealth();
    const voiceGender = resolveVoiceGender(
      useDeviceTeacher
        ? getSelectedDeviceTeacherVoiceId()
        : getEffectiveVoiceId(),
    );
    const nativeTtsReady =
      androidCaps?.ttsAvailable &&
      (voiceGender === "male"
        ? androidCaps.hasMaleViVoice !== false
        : androidCaps.hasFemaleViVoice !== false);
    if (
      (!useDeviceTeacher && hasLiveServerTts(health)) ||
      (nativeTtsReady && (!useDeviceTeacher || !wasmTtsSupported))
    ) {
      updateState({ ttsStatus: "ready", readyAt: Date.now() });
    } else if (wasmTtsSupported) {
      void startWasmTtsWarmup(voiceGender);
    } else if (options.warmTts !== false) {
      updateState({ ttsStatus: "degraded" });
    }

    const policy = getVoicePolicyPreferences();
    const localSttReady = Boolean(
      health?.local.available && health.local.stt_ready,
    );
    const sttAllowsCloud =
      policy.providerMode === "local_with_google_fallback" &&
      policy.allowGoogleSttFallback;
    const googleSttReady = Boolean(
      sttAllowsCloud &&
      health?.google.stt_configured &&
      !health.google.stt_cooldown,
    );

    // Voice samples can be prepared while the recognizer is loading. Keep
    // text, revision, privacy scope and abort signal from one request together.
    const cueOptions = pendingTtsWarmOptions ?? options;
    pendingTtsWarmOptions = null;
    activeCueHealth = health;
    if (hasBackendTtsCueWarmupTarget(health) || cueOptions !== options) {
      void warmCurrentTeacher(cueOptions, health);
    }

    if ((deviceOnly || !canSendSpeech()) && !isMockedLocalHarness) {
      if (wasmSupported) {
        // The warmup may already have finished while the status request ran.
        if (!earlyWasmStarted) await startWasmSttWarmup();
        else await wasmInitPromise;
      } else if (options.warmWasmStt !== false) {
        updateState({
          sttStatus: "degraded",
          sttEngineLabel: null,
          sttProgressStage: "error",
        });
      }
    } else if (localSttReady) {
      updateState({
        sttStatus: "ready",
        sttEngineLabel: "Offline",
        sttProgressStage: "ready",
      });
    } else if (isAndroid && (androidCaps?.sttAvailable ?? true)) {
      updateState({
        sttStatus: "ready",
        sttEngineLabel: "Android Native",
        sttProgressStage: "ready",
      });
    } else if (wasmSupported) {
      earlyWasmStarted = true;
      await startWasmSttWarmup();
    } else {
      updateState({
        sttStatus: "ready",
        sttEngineLabel: googleSttReady ? "Google STT" : "Trình duyệt",
        sttProgressStage: "ready",
      });
    }
  };

  const preload: Promise<void> = run().finally(() => {
    if (activePreloadPromise === preload) {
      activePreloadPromise = null;
      activeCueHealth = undefined;
      pendingTtsWarmOptions = null;
    }
  });
  activePreloadPromise = preload;
  return preload;
}

/** Bound this listener only. The Android bridge can still populate its shared cache later. */
function probeAndroidWithin(
  maxWaitMs: number,
): Promise<AndroidSpeechCapabilities | null> {
  const probe = getAndroidSpeechCapabilities().catch(() => null);
  if (maxWaitMs <= 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(null), maxWaitMs);
    void probe.then((caps) => {
      window.clearTimeout(timer);
      resolve(caps);
    });
  });
}

/**
 * Called right before opening the microphone in ReadingScreen / PracticePanel:
 * if Browser WASM STT is the selected engine and is still finishing its preload,
 * waits briefly (bounded to <= 1_500ms) so the child's first spoken words are
 * not dropped during WASM initialization without ever stalling the mic start.
 */
export async function awaitSttReadyBeforeListening(
  maxWaitMs = 1_500,
): Promise<boolean> {
  // The browser fixture supplies the recognizer used during countdown and
  // recording. Keep the same gate as preload, including the localhost check.
  if (typeof window === "undefined" || isLocalMockedSpeechHarness())
    return true;
  // Trên Android có cầu nối giọng nói, hỏi khả năng của thiết bị rồi kết thúc bước chờ, không
  // chặn mic để nạp thêm mô hình trình duyệt.
  const deviceOnly = !canSendSpeech();
  if (!deviceOnly && isAndroidNativeSpeechAvailable()) {
    const caps = await probeAndroidWithin(maxWaitMs);
    return caps?.sttAvailable ?? false;
  }
  const startedAt = Date.now();
  let health = getVoiceEngineHealthForRouting();
  const permanentlyUnconfigured = isPermanentlyHostedLocalUnconfigured(health);
  if (
    !deviceOnly &&
    !permanentlyUnconfigured &&
    health?.local.available &&
    health.local.stt_ready
  ) {
    return true;
  }
  const wasmClient = detectBrowserWasmSttSupport().supported
    ? getBrowserWasmSttClient()
    : null;
  if (!deviceOnly && !health && !permanentlyUnconfigured && maxWaitMs > 0) {
    const probe = fetchVoiceEngineHealth();
    if (wasmClient?.isReady()) {
      void probe.catch(() => null);
      return true;
    }
    const healthBudgetMs = Math.min(1_200, maxWaitMs);
    health = await new Promise<VoiceEngineHealthSnapshot | null>((resolve) => {
      let settled = false;
      const finish = (snap: VoiceEngineHealthSnapshot | null) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve(snap);
      };
      const timer = window.setTimeout(() => finish(null), healthBudgetMs);
      probe.then(
        (snap) => finish(snap),
        () => finish(null),
      );
      // Only race an already-running download. A slow server alone is not
      // permission to start a second recognizer or to claim it is ready.
      if (wasmClient && wasmInitPromise) {
        void wasmInitPromise.then((ready) => {
          if (ready && wasmClient.isReady()) finish(null);
        });
      }
    });
  }
  if (
    !deviceOnly &&
    canSendSpeech() &&
    !permanentlyUnconfigured &&
    health?.local.available &&
    health.local.stt_ready
  ) {
    return true;
  }
  if (!wasmClient) {
    return !deviceOnly && canSendSpeech();
  }
  if (wasmClient.isReady()) {
    return true;
  }
  const pending = wasmInitPromise ?? startWasmSttWarmup();
  const remainingWaitMs = Math.min(
    1_500,
    Math.max(0, maxWaitMs - (Date.now() - startedAt)),
  );
  // Thời gian đợi đã bao gồm bước kiểm tra dịch vụ. Nếu đã hết giờ, trả trạng thái hiện tại để
  // màn đọc có thể xử lý tiếp.
  if (remainingWaitMs <= 0) return wasmClient.isReady();
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(ok);
    };
    const timer = window.setTimeout(
      () => finish(wasmClient.isReady()),
      remainingWaitMs,
    );
    pending.then(
      (ok) => finish(ok),
      () => finish(false),
    );
  });
}

export async function awaitVoiceEnginesReadyBeforeListening(
  maxWaitMs = 2_800,
): Promise<{ readonly sttReady: boolean; readonly ttsReady: boolean }> {
  if (typeof window === "undefined") {
    return { sttReady: true, ttsReady: true };
  }
  if (isAndroidNativeSpeechAvailable()) {
    const [caps, sttReady] = await Promise.all([
      probeAndroidWithin(maxWaitMs),
      awaitSttReadyBeforeListening(maxWaitMs),
    ]);
    return {
      sttReady,
      ttsReady: caps?.ttsAvailable ?? false,
    };
  }
  const health = getVoiceEngineHealthForRouting();
  const needWasmTts =
    detectBrowserWasmTtsSupport().supported &&
    (!health ||
      !hasLiveServerTts(health) ||
      isPermanentlyHostedLocalUnconfigured(health));
  const gender = resolveVoiceGender(getEffectiveVoiceId());
  const ttsPromise: Promise<boolean> = needWasmTts
    ? new Promise<boolean>((resolve) => {
        const client = getBrowserWasmTtsClient();
        if (client.isReady(gender)) {
          resolve(true);
          return;
        }
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          resolve(ok);
        };
        const timer = window.setTimeout(
          () => finish(client.isReady(gender)),
          maxWaitMs,
        );
        startWasmTtsWarmup(gender).then(
          (ok) => finish(ok),
          () => finish(false),
        );
      })
    : Promise.resolve(true);

  const [sttReady, ttsReady] = await Promise.all([
    awaitSttReadyBeforeListening(maxWaitMs),
    ttsPromise,
  ]);
  return { sttReady, ttsReady };
}

export function shouldPreferWarmWasmBatchStt(): boolean {
  if (!canSendSpeech())
    return (
      detectBrowserWasmSttSupport().supported &&
      getBrowserWasmSttClient().isReady()
    );
  if (
    isAndroidNativeSpeechAvailable() ||
    !detectBrowserWasmSttSupport().supported
  ) {
    return false;
  }
  const health = getVoiceEngineHealthForRouting();
  const permanentlyUnconfigured = isPermanentlyHostedLocalUnconfigured(health);
  const sttReady = getBrowserWasmSttClient().isReady();
  if (!sttReady && !permanentlyUnconfigured) {
    return false;
  }
  const policy = getVoicePolicyPreferences();
  const cloudAllowed =
    policy.providerMode === "local_with_google_fallback" &&
    policy.allowGoogleSttFallback;
  if (!permanentlyUnconfigured) {
    if (!health) {
      if (isHostedBrowserOrigin() && !cloudAllowed) {
        void fetchVoiceEngineHealth().catch(() => null);
        return true;
      }
      return false;
    }
    if (health.local.available && health.local.stt_ready) return false;
  }
  const liveCloudStt = Boolean(
    cloudAllowed &&
    ((health?.google.stt_configured && !health.google.stt_cooldown) ||
      (health?.elevenlabs?.stt_configured && !health.elevenlabs.stt_cooldown)),
  );
  return !liveCloudStt;
}

/**
 * Transcribes a recorded audio blob with warm on-device WASM STT before
 * hitting hosted backend STT when local worker is unavailable/unconfigured.
 */
export async function tryTranscribeWithWarmWasm(
  audioBlob: Blob,
  options: {
    readonly signal?: AbortSignal;
    /** Already conditioned 16 kHz mono samples. Skip a second codec decode. */
    readonly pcm16k?: Float32Array | null;
    readonly voicedDurationMs?: number;
    /** Longer dictation may take more time to decode than one practice word. */
    readonly timeoutMs?: number;
    readonly allowEmptyBypass?: boolean;
    /** A failed/offline server cannot be the fallback. Allow bounded cold startup. */
    readonly deviceOnly?: boolean;
    readonly onDeviceLoading?: () => void;
  } = {},
): Promise<{ readonly handled: boolean; readonly text: string }> {
  options.signal?.throwIfAborted();
  // Phân biệt thiết bị không nhận xử lý với trường hợp đã xử lý nhưng không nghe rõ. Bên gọi
  // dựa vào handled để quyết định đường nhận dạng tiếp theo.
  const deviceOnly = Boolean(options.deviceOnly) || !canSendSpeech(audioBlob);
  if (
    deviceOnly
      ? !detectBrowserWasmSttSupport().supported
      : !shouldPreferWarmWasmBatchStt()
  ) {
    return { handled: false, text: "" };
  }
  const health = getVoiceEngineHealthForRouting();
  const permanentlyUnconfigured = isPermanentlyHostedLocalUnconfigured(health);
  const policy = getVoicePolicyPreferences();
  const cloudAllowed =
    policy.providerMode === "local_with_google_fallback" &&
    policy.allowGoogleSttFallback;
  const hasLiveCloud = Boolean(
    cloudAllowed &&
    ((health?.google.stt_configured && !health.google.stt_cooldown) ||
      (health?.elevenlabs?.stt_configured && !health.elevenlabs.stt_cooldown)),
  );
  try {
    const client = getBrowserWasmSttClient();
    const coldFallback = deviceOnly && !client.isReady();
    if (coldFallback) options.onDeviceLoading?.();
    const decodeOptions = {
      signal: options.signal,
      // Cold initialization includes verification and loading of the 34 MB model.
      // Keep the short budget when another engine is still available.
      initTimeoutMs: coldFallback ? 20_000 : 4_000,
      timeoutMs: options.timeoutMs ?? 8_000,
      voicedDurationMs: options.voicedDurationMs,
    };
    const res = options.pcm16k?.length
      ? await client.transcribeSamples(options.pcm16k, decodeOptions)
      : await client.transcribeBlob(audioBlob, decodeOptions);
    options.signal?.throwIfAborted();
    if (res.noSpeech) return { handled: true, text: "" };
    const text = res.text.normalize("NFC").trim();
    if (text) {
      recordSttEngineUsage({
        provider: "wasm",
        fallbackUsed:
          !deviceOnly &&
          !permanentlyUnconfigured &&
          health?.local.configured !== false,
        fallbackReason:
          deviceOnly ||
          permanentlyUnconfigured ||
          health?.local.configured === false
            ? null
            : "LOCAL_STT_UNAVAILABLE",
      });
      return { handled: true, text };
    }
    if (
      options.allowEmptyBypass !== false &&
      (deviceOnly ||
        permanentlyUnconfigured ||
        (isHostedBrowserOrigin() && !hasLiveCloud))
    ) {
      return { handled: true, text: "" };
    }
  } catch {
    options.signal?.throwIfAborted();
    // Only an unavailable decoder can fall through to the caller's other engine.
  }
  return { handled: false, text: "" };
}

export function resetVoicePreloaderForTests(): void {
  state = INITIAL_STATE;
  activePreloadPromise = null;
  wasmInitPromise = null;
  wasmTtsInitPromise = null;
  wasmTtsWarmGender = null;
  wasmProgressUnsub?.();
  wasmProgressUnsub = null;
  wasmTtsProgressUnsub?.();
  wasmTtsProgressUnsub = null;
  sttProgressFraction = null;
  ttsProgressFraction = null;
  pendingTtsWarmOptions = null;
  activeCueHealth = undefined;
  clearWarmCues();
}
