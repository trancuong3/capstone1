import { canSendSpeech } from "@/lib/reading/device-stt-policy";

/**
 * Core state machine and fast isolated short-word evaluation helpers shared by:
 * - In-book reading retry flow (`ReadingScreen`)
 * - Difficult-words hands-free voice practice (`DifficultWordPracticePanel`)
 *
 * Guarantees:
 * - Capture stops after a short quiet tail to keep the final consonant.
 * - Acoustic VAD onset works even when browser Web Speech API fails on 1-syllable Vietnamese words.
 * - Never fabricates "CORRECT" from keyterm hints without high confidence or browser corroboration.
 */

import {
  hasShortWordBlockingAudioIssue,
  type AudioQualitySnapshot,
  type AudioQualityStatus,
} from "@/lib/reading/audio-quality";
import {
  detectBrowserWasmSttSupport,
  getBrowserWasmSttClient,
} from "@/lib/reading/browser-wasm-stt";
import {
  getVoiceEngineHealthForRouting,
  isPermanentlyHostedLocalUnconfigured,
  markHostedLocalUnconfigured,
  recordSttEngineUsage,
} from "@/lib/reading/voice-engine-status";
import {
  isHostedBrowserOrigin,
  shouldPreferWarmWasmBatchStt,
} from "@/lib/reading/voice-preloader";
import {
  hasHighConfidenceKeytermResult,
  hasUsableBrowserConfidence,
  hasAlignedWordScores,
  hasUsableTranscript,
} from "@/lib/reading/recognition-evidence";
import {
  buildContrastiveKeyterms,
  classifyPracticePhraseTranscript,
  normalizeShortWordTranscript,
  stripNonSpeechAnnotations,
  type RetryRecognitionStatus,
} from "@/lib/reading/retry-word-recognition";
import type { SpeechService } from "@/lib/api/speech-service";

export const SHORT_WORD_CONTEXT_RETRY_THRESHOLD = 1;

export type WordPracticeState =
  | "IDLE"
  | "PREPARING"
  | "INSTRUCTING"
  | "LISTENING"
  | "EVALUATING"
  | "SAVING"
  | "SUCCESS"
  | "NEEDS_RETRY"
  | "TECHNICAL_ERROR"
  | "PAUSED";

export const SHORT_WORD_CAPTURE_CONFIG = {
  mode: "short-word" as const,
  pollIntervalMs: 60,
  acousticSettleMs: 20,
  minCaptureMs: 480,
  postSpeechSilenceMs: 280,
  noSpeechTimeoutMs: 3_500,
  maxCaptureMs: 4_800,
  softSpeechRmsThreshold: 0.015,
  maxAutoRetries: 2,
  maxSilenceStreak: 2,
  autoAdvanceCorrectMs: 1100,
  autoRetryPauseMs: 900,
} as const;

/** Timing for retrying a misread word at the end of a reading session. */
export const RETRY_WORD_CAPTURE_CONFIG = {
  ...SHORT_WORD_CAPTURE_CONFIG,
  noSpeechTimeoutMs: 3_000,
  postSpeechSilenceMs: 850,
  maxCaptureMs: 12_000,
} as const;

export const PHRASE_CAPTURE_CONFIG = {
  ...SHORT_WORD_CAPTURE_CONFIG,
  minCaptureMs: 1_000,
  postSpeechSilenceMs: 420,
  maxCaptureMs: 8_500,
};

export type ShortWordFailureLabel =
  "Chưa nghe thấy" | "Nghe chưa rõ" | "Đọc sai";

/** Distinguish missing/silent audio, unclear/noisy audio, and wrong pronunciation. */
export function classifyShortWordFailureLabel(
  status: string | null | undefined,
  audioQualityStatus: AudioQualityStatus | string | null | undefined,
  transcript: string | null | undefined,
): ShortWordFailureLabel | null {
  if (status === "INCORRECT") return "Đọc sai";
  if (status === "UNCERTAIN") return "Nghe chưa rõ";
  if (status === "NO_CLEAR_AUDIO" || status === "NOT_RECOGNIZED") {
    const hasSpokenText = Boolean(
      typeof transcript === "string" &&
      stripNonSpeechAnnotations(transcript).trim(),
    );
    if (
      hasSpokenText ||
      audioQualityStatus === "LOW_VOLUME" ||
      audioQualityStatus === "AUDIO_TOO_SHORT" ||
      audioQualityStatus === "BACKGROUND_NOISE" ||
      audioQualityStatus === "INVALID_AUDIO"
    ) {
      return "Nghe chưa rõ";
    }
    return "Chưa nghe thấy";
  }
  return null;
}

export const VOICE_PROMPTS = {
  introWord: (word: string) => `Bé hãy đọc từ ${word} nhé.`,
  correctPraise: () => "Chính xác rồi! Con giỏi lắm!",
  retryGentle: (word: string) =>
    `Mình chưa nghe rõ. Con đọc lại từ ${word} một lần nhé!`,
  incorrectGentle: (word: string) => `Con nghe lại rồi đọc theo nhé: ${word}.`,
  technicalFallback: () => "Máy đang bận một chút, con thử lại nhé!",
} as const;

export interface ShortWordAutoStopConfig {
  readonly minCaptureMs: number;
  readonly postSpeechSilenceMs: number;
  readonly noSpeechTimeoutMs: number;
  readonly maxCaptureMs: number;
}

export interface ShortWordAutoStopInput {
  readonly elapsedMs: number;
  readonly speechObserved: boolean;
  readonly silenceElapsedMs: number;
  readonly config?: Partial<ShortWordAutoStopConfig>;
}

export function shouldAutoStopShortWordCapture({
  elapsedMs,
  speechObserved,
  silenceElapsedMs,
  config,
}: ShortWordAutoStopInput): boolean {
  const minCaptureMs =
    config?.minCaptureMs ?? SHORT_WORD_CAPTURE_CONFIG.minCaptureMs;
  const postSpeechSilenceMs =
    config?.postSpeechSilenceMs ??
    SHORT_WORD_CAPTURE_CONFIG.postSpeechSilenceMs;
  const noSpeechTimeoutMs =
    config?.noSpeechTimeoutMs ?? SHORT_WORD_CAPTURE_CONFIG.noSpeechTimeoutMs;
  const maxCaptureMs =
    config?.maxCaptureMs ?? SHORT_WORD_CAPTURE_CONFIG.maxCaptureMs;
  if (elapsedMs >= maxCaptureMs) return true;
  if (!speechObserved && elapsedMs >= noSpeechTimeoutMs) return true;
  if (
    speechObserved &&
    elapsedMs >= minCaptureMs &&
    silenceElapsedMs >= postSpeechSilenceMs
  ) {
    return true;
  }
  return false;
}

export interface ShortWordSpeechActivityInput {
  readonly isSpeakingNow: boolean;
  readonly audioLevel: number;
  readonly quality?: AudioQualitySnapshot;
  readonly hasLiveBrowserSpeech: boolean;
  readonly speechObserved?: boolean;
  readonly previousSpeechDurationMs?: number;
  readonly consecutiveEnergyPolls?: number;
}

export function hasShortWordSpeechActivity(
  input: ShortWordSpeechActivityInput,
): boolean {
  const normalizedAudioLevel =
    input.audioLevel >= 1 ? input.audioLevel / 500 : input.audioLevel;
  const liveRms =
    input.speechObserved && input.audioLevel > 0
      ? normalizedAudioLevel
      : input.quality
        ? input.quality.rms
        : normalizedAudioLevel;
  const speechDurationMs = input.quality?.speechDurationMs ?? 0;
  const noiseFloor = input.quality?.noiseFloor ?? 0;
  const initialBurstOnset = !input.speechObserved && speechDurationMs >= 40;
  const speechDurationGrew =
    input.previousSpeechDurationMs !== undefined &&
    speechDurationMs > input.previousSpeechDurationMs;
  const relativeEnergyThreshold = input.speechObserved
    ? Math.max(0.012, noiseFloor * 2.2)
    : Math.max(0.0032, noiseFloor * 1.6);
  const hasRelativeEnergy =
    liveRms >= relativeEnergyThreshold &&
    (Boolean(input.speechObserved) ||
      (input.consecutiveEnergyPolls ?? 0) >= 2 ||
      speechDurationMs >= 40);
  return (
    input.hasLiveBrowserSpeech ||
    input.isSpeakingNow ||
    Boolean(input.quality?.isSpeaking) ||
    initialBurstOnset ||
    speechDurationGrew ||
    hasRelativeEnergy
  );
}

export interface ShortWordKeytermPass2Input {
  readonly status: RetryRecognitionStatus | "ENGINE_ERROR";
  readonly audioQuality?: AudioQualitySnapshot;
  readonly transcript?: string | null;
  readonly browserStatus?: RetryRecognitionStatus | null;
  readonly hasNonSpeechTagOnly?: boolean;
  readonly target?: string;
  readonly browserTranscript?: string | null;
}

export function shouldAttemptShortWordKeytermPass2({
  status,
  transcript,
  browserStatus,
  browserTranscript,
  hasNonSpeechTagOnly,
  target,
}: ShortWordKeytermPass2Input): boolean {
  if (
    !target ||
    hasNonSpeechTagOnly ||
    (status !== "NOT_RECOGNIZED" && status !== "UNCERTAIN") ||
    browserStatus === "INCORRECT"
  )
    return false;
  const word = normalizeShortWordTranscript(target);
  if (!word) return false;
  // Only disambiguate a word already heard without hints. A non-empty
  // contradiction, a noise tag or voice activity alone must never supply it.
  if (transcript?.trim())
    return normalizeShortWordTranscript(transcript) === word;
  return (
    browserStatus === "CORRECT" &&
    normalizeShortWordTranscript(browserTranscript ?? "") === word
  );
}

export type ShortWordEvaluationSource =
  | "SERVER_STT"
  | "SERVER_STT_KEYTERM"
  | "BROWSER_WASM"
  | "BROWSER_SPEECH"
  | "AUDIO_QUALITY_GATE"
  | "ENGINE_ERROR";

export interface ShortWordEvaluationParams {
  readonly expectedWord: string;
  readonly contextPhrase?: string | null;
  readonly audioBlob: Blob | null;
  readonly pcm16k?: Float32Array | null;
  readonly audioQuality?: AudioQualitySnapshot;
  readonly browserTranscript?: string | null;
  readonly browserConfidence?: number;
  readonly speechService: Pick<SpeechService, "transcribe">;
  readonly filename?: string;
  readonly signal?: AbortSignal;
}

export interface ShortWordEvaluationResult {
  readonly status: RetryRecognitionStatus | "ENGINE_ERROR";
  readonly source: ShortWordEvaluationSource;
  readonly transcript: string | null;
  readonly sttDurationMs: number;
}

/**
 * Evaluate a single isolated Vietnamese word/short phrase recording via:
 * 1) Non-blocking acoustic quality gate
 * 2) Pass 1 Server STT (`languageCode: "vi"`, no keyterms)
 * 3) Pass 2 only for corroboration from a separate reading or complete, aligned word scores
 * 4) Browser transcript fallback ONLY on STT engine failure
 */
export async function evaluateRecordedShortWord({
  expectedWord,
  contextPhrase,
  audioBlob,
  pcm16k,
  audioQuality,
  browserTranscript,
  browserConfidence,
  speechService,
  filename = "retry-word.webm",
  signal,
}: ShortWordEvaluationParams): Promise<ShortWordEvaluationResult> {
  const startedAt =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  const elapsedMs = () =>
    Math.max(
      0,
      Math.round(
        (typeof performance !== "undefined" ? performance.now() : Date.now()) -
          startedAt,
      ),
    );

  const cleanBrowser =
    typeof browserTranscript === "string" && browserTranscript.trim()
      ? browserTranscript.trim()
      : null;
  const usableBrowser = Boolean(
    cleanBrowser && hasUsableBrowserConfidence(browserConfidence),
  );
  const browserStatus: RetryRecognitionStatus | null = usableBrowser
    ? classifyPracticePhraseTranscript(expectedWord, cleanBrowser, {
        contextPhrase,
        uncalibrated: !browserConfidence,
      })
    : null;
  function reconcileBrowser(
    verdict: RetryRecognitionStatus,
  ): RetryRecognitionStatus {
    if (
      (verdict === "CORRECT" &&
        browserStatus === "INCORRECT" &&
        (browserConfidence ?? 0) >= 0.75) ||
      (verdict === "INCORRECT" && browserStatus === "CORRECT")
    ) {
      return "UNCERTAIN";
    }
    return verdict;
  }

  const noSpeechResult = (): ShortWordEvaluationResult => ({
    status: "NOT_RECOGNIZED",
    source: "AUDIO_QUALITY_GATE",
    transcript: null,
    sttDurationMs: elapsedMs(),
  });

  // A failed capture must not be scored from a stale browser transcript.
  if (hasShortWordBlockingAudioIssue(audioQuality)) {
    return noSpeechResult();
  }

  // Native recognition can supply text without a recorder or a quality failure.
  if (!audioBlob || audioBlob.size === 0) {
    if (usableBrowser && browserStatus !== null) {
      return {
        status: browserStatus,
        source: "BROWSER_SPEECH",
        transcript: cleanBrowser,
        sttDurationMs: elapsedMs(),
      };
    }
    return noSpeechResult();
  }

  const freshHealth = getVoiceEngineHealthForRouting();
  const permanentlyUnconfigured =
    isPermanentlyHostedLocalUnconfigured(freshHealth);
  const deviceOnly = !canSendSpeech(audioBlob);
  const hostedWarmBypass =
    !freshHealth && isHostedBrowserOrigin() && shouldPreferWarmWasmBatchStt();
  const localSttUnavailable =
    deviceOnly ||
    permanentlyUnconfigured ||
    (freshHealth !== null &&
      (!freshHealth.local.available || !freshHealth.local.stt_ready)) ||
    hostedWarmBypass ||
    shouldPreferWarmWasmBatchStt();
  const canUseWasm = detectBrowserWasmSttSupport().supported;
  let triedWasmFirst = false;

  const runBoundedWasmDecode = () => {
    const client = getBrowserWasmSttClient();
    if (pcm16k && pcm16k.length > 0) {
      return client.transcribeSamples(pcm16k, {
        signal,
        initTimeoutMs: 4_000,
        timeoutMs: 8_000,
        voicedDurationMs: audioQuality?.speechDurationMs,
      });
    }
    return client.transcribeBlob(audioBlob, {
      signal,
      initTimeoutMs: 4_000,
      timeoutMs: 8_000,
      voicedDurationMs: audioQuality?.speechDurationMs,
    });
  };

  // Strict Offline-First STT priority: when Local Worker STT is known unavailable,
  // try On-Device Offline Browser WASM BEFORE falling back to Cloud backend STT.
  if (localSttUnavailable && canUseWasm) {
    triedWasmFirst = true;
    try {
      const wasmResult = await runBoundedWasmDecode();
      if (wasmResult.noSpeech) return noSpeechResult();
      const wasmText = wasmResult.text.normalize("NFC").trim();
      if (wasmText) {
        recordSttEngineUsage({
          provider: "wasm",
          fallbackUsed:
            !deviceOnly &&
            !permanentlyUnconfigured &&
            freshHealth?.local.configured !== false,
          fallbackReason:
            deviceOnly ||
            permanentlyUnconfigured ||
            freshHealth?.local.configured === false
              ? null
              : "LOCAL_STT_UNAVAILABLE",
        });
        const wasmStatus = classifyPracticePhraseTranscript(
          expectedWord,
          wasmText,
          { contextPhrase, uncalibrated: true },
        );
        return {
          status: reconcileBrowser(wasmStatus),
          source: "BROWSER_WASM",
          transcript: wasmText,
          sttDurationMs: elapsedMs(),
        };
      }
      if (
        deviceOnly ||
        permanentlyUnconfigured ||
        hostedWarmBypass ||
        freshHealth?.local.configured === false
      ) {
        recordSttEngineUsage({
          provider: "wasm",
          fallbackUsed: false,
          fallbackReason: null,
        });
        return {
          status: "NOT_RECOGNIZED",
          source: "BROWSER_WASM",
          transcript: null,
          sttDurationMs: elapsedMs(),
        };
      }
    } catch {
      // Fall through cleanly to backend / browser fallback when WASM fails.
    }
  }

  if (deviceOnly || !canSendSpeech(audioBlob)) {
    return {
      status: "ENGINE_ERROR",
      source: "ENGINE_ERROR",
      transcript: null,
      sttDurationMs: elapsedMs(),
    };
  }
  try {
    const firstPass = await speechService.transcribe(audioBlob, {
      filename,
      languageCode: "vi",
      signal,
    });
    const firstText = firstPass.text.trim();
    const strippedFirst = stripNonSpeechAnnotations(firstText);
    const hasNonSpeechTagOnly = Boolean(firstText && !strippedFirst);

    const firstStatus: RetryRecognitionStatus = hasNonSpeechTagOnly
      ? "NOT_RECOGNIZED"
      : hasUsableTranscript(firstPass)
        ? classifyPracticePhraseTranscript(expectedWord, firstText, {
            contextPhrase,
            uncalibrated: !hasAlignedWordScores(firstPass),
          })
        : "UNCERTAIN";

    if (reconcileBrowser(firstStatus) !== firstStatus) {
      return {
        status: "UNCERTAIN",
        source: "SERVER_STT",
        transcript: firstText || cleanBrowser,
        sttDurationMs: elapsedMs(),
      };
    }
    if (firstStatus === "CORRECT") {
      return {
        status: "CORRECT",
        source: "SERVER_STT",
        transcript: firstText || expectedWord,
        sttDurationMs: elapsedMs(),
      };
    }

    const firstPassProvider =
      typeof (firstPass as { provider?: unknown }).provider === "string"
        ? String((firstPass as { provider?: unknown }).provider).toLowerCase()
        : "";
    const skipPass2ForUnavailableOrWasm =
      permanentlyUnconfigured ||
      localSttUnavailable ||
      triedWasmFirst ||
      firstPassProvider === "wasm" ||
      firstPassProvider === "browser_wasm";
    const shouldTryKeytermPass =
      !skipPass2ForUnavailableOrWasm &&
      shouldAttemptShortWordKeytermPass2({
        target: expectedWord,
        browserTranscript: cleanBrowser,
        status: firstStatus,
        audioQuality,
        transcript: firstText,
        browserStatus,
        hasNonSpeechTagOnly,
      });

    if (shouldTryKeytermPass) {
      try {
        const secondPass = await speechService.transcribe(audioBlob, {
          filename,
          languageCode: "vi",
          keyterms: buildContrastiveKeyterms(expectedWord, contextPhrase),
          signal,
        });
        const secondText = secondPass.text.trim();
        const corroborated = browserStatus === "CORRECT";
        const highConf = hasHighConfidenceKeytermResult(
          secondPass,
          expectedWord,
          browserStatus,
        );
        if (
          hasUsableTranscript(secondPass) &&
          (corroborated || highConf) &&
          normalizeShortWordTranscript(secondText) ===
            normalizeShortWordTranscript(expectedWord)
        ) {
          return {
            status: classifyPracticePhraseTranscript(expectedWord, secondText, {
              contextPhrase,
            }),
            source: "SERVER_STT_KEYTERM",
            transcript: secondText || firstText || null,
            sttDurationMs: elapsedMs(),
          };
        }
      } catch {
        // Ignore secondary pass failure and preserve primary STT classification.
      }
    }

    if (
      (firstStatus === "UNCERTAIN" || firstStatus === "NOT_RECOGNIZED") &&
      browserStatus === "CORRECT"
    ) {
      return {
        status: "UNCERTAIN",
        source: "SERVER_STT",
        transcript: firstText || cleanBrowser,
        sttDurationMs: elapsedMs(),
      };
    }

    return {
      status: firstStatus,
      source: "SERVER_STT",
      transcript: firstText || null,
      sttDurationMs: elapsedMs(),
    };
  } catch (err) {
    const errText =
      typeof err === "object" && err !== null
        ? `${String((err as { code?: unknown }).code ?? "")} ${String((err as { providerCode?: unknown }).providerCode ?? "")} ${err instanceof Error ? err.message : ""}`
        : "";
    if (errText.includes("LOCAL_VOICE_UNCONFIGURED")) {
      markHostedLocalUnconfigured();
    }
    if (!triedWasmFirst && canUseWasm) {
      try {
        const wasmResult = await runBoundedWasmDecode();
        if (wasmResult.noSpeech) return noSpeechResult();
        const wasmText = wasmResult.text.normalize("NFC").trim();
        const wasmStatus = classifyPracticePhraseTranscript(
          expectedWord,
          wasmText,
          { contextPhrase, uncalibrated: true },
        );
        return {
          status: reconcileBrowser(wasmStatus),
          source: "BROWSER_WASM",
          transcript: wasmText || null,
          sttDurationMs: elapsedMs(),
        };
      } catch {
        // Fall through cleanly to browser transcript / ENGINE_ERROR.
      }
    }
    if (usableBrowser && browserStatus !== null) {
      return {
        status: browserStatus,
        source: "BROWSER_SPEECH",
        transcript: cleanBrowser,
        sttDurationMs: elapsedMs(),
      };
    }
    return {
      status: "ENGINE_ERROR",
      source: "ENGINE_ERROR",
      transcript: null,
      sttDurationMs: elapsedMs(),
    };
  }
}
