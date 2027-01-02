import type { DifficultWordService } from "@/lib/api/difficult-word-service";
import { isServiceError } from "@/lib/api/service-error";
import type { SpeechService } from "@/lib/api/speech-service";
import {
  hasShortWordBlockingAudioIssue,
  type AudioQualitySnapshot,
} from "@/lib/reading/audio-quality";
import type { EchoGuard } from "@/lib/reading/echo-guard";
import { hasUsableTranscript } from "@/lib/reading/recognition-evidence";
import {
  classifyPracticePhraseTranscript,
  stripNonSpeechAnnotations,
} from "@/lib/reading/retry-word-recognition";
import { getVoicePolicyPreferences } from "@/lib/reading/session-voice-lock";
import { canSendSpeech } from "@/lib/reading/device-stt-policy";
import { prepareShortWordAudio } from "@/lib/reading/short-word-audio";
import {
  normalizeVietnameseWord,
  tokenizeVietnameseText,
} from "@/lib/reading/vietnamese-text";
import {
  isServerSttConfirmedUnavailable,
  refreshVoiceHealthQuietlyAfterSttFailure,
} from "@/lib/reading/voice-capture-guard";
import { markHostedLocalUnconfigured } from "@/lib/reading/voice-engine-status";
import { tryTranscribeWithWarmWasm } from "@/lib/reading/voice-preloader";

export type MagicSpeechVerdict =
  "CORRECT" | "INCORRECT" | "UNCERTAIN" | "NO_CLEAR_AUDIO" | "ENGINE_ERROR";

export interface MagicSpeechResult {
  verdict: MagicSpeechVerdict;
  heard: string;
  reason?: string;
  /** This take can advance the game, but no mastery update was confirmed. */
  practiceUnconfirmed?: boolean;
}

export interface MagicSpeechTarget {
  source: "magic_word_quest" | "magic_rhythm_chant";
  childId: string;
  target: string;
  normalizedWord: string;
  context: string;
  echoGuard: EchoGuard;
  speechService: Pick<SpeechService, "transcribe">;
  onDeviceLoading?: () => void;
  /** Only the first practice of a due word is eligible for durable progress. */
  evaluatePracticeWord?: DifficultWordService["evaluatePracticeWord"];
}

interface MagicRecording {
  audio: Blob | null;
  quality?: AudioQualitySnapshot;
  nativeFinal?: string;
  startedAt: number;
  endedAt: number;
  requestId: string;
  signal: AbortSignal;
}

function cleanSpeech(text: string) {
  const cleaned = stripNonSpeechAnnotations(text.normalize("NFC")).trim();
  return tokenizeVietnameseText(cleaned).length ? cleaned : "";
}

export function evaluateMagicTranscript(
  target: string,
  context: string,
  transcript: string,
) {
  const heard = cleanSpeech(transcript);
  if (!heard) return "NO_CLEAR_AUDIO";
  const verdict = classifyPracticePhraseTranscript(target, heard, {
    contextPhrase: context,
  });
  return verdict === "NOT_RECOGNIZED" ? "NO_CLEAR_AUDIO" : verdict;
}

function unclear(reason: string): MagicSpeechResult {
  return { verdict: "NO_CLEAR_AUDIO", heard: "", reason };
}

function engineUnavailable(): MagicSpeechResult {
  return { verdict: "ENGINE_ERROR", heard: "", reason: "engine_unavailable" };
}

function handleTemporaryOutage(error: unknown, signal: AbortSignal) {
  signal.throwIfAborted();
  if (
    !isServiceError(error) ||
    (error.status !== 0 &&
      error.status < 500 &&
      error.status !== 408 &&
      error.status !== 429)
  )
    throw error;
  if (error.provider_code === "LOCAL_VOICE_UNCONFIGURED")
    markHostedLocalUnconfigured();
  else if (error.status === 503) refreshVoiceHealthQuietlyAfterSttFailure();
}

function filenameFor(type: string, source: MagicSpeechTarget["source"]) {
  const stem =
    source === "magic_word_quest" ? "magic-quest-word" : "magic-chant-word";
  const extension = ["wav", "mp4", "ogg"].find((ext) =>
    type.toLowerCase().includes(ext),
  );
  return `${stem}.${extension ?? "webm"}`;
}

/** A single unbiased take for both games. The target is never an ASR hint. */
export async function assessMagicSpeech(
  target: MagicSpeechTarget,
  capture: MagicRecording,
): Promise<MagicSpeechResult> {
  const { signal, nativeFinal } = capture;
  // The live analyser samples animation frames. A busy UI can miss an entire
  // syllable that MediaRecorder captured. Let the decoded signal decide in
  // that case, without sending stale silence or a zero duration to either STT.
  const silentMeter = capture.quality?.status === "SILENCE";
  const quality = silentMeter ? undefined : capture.quality;
  const { source, context, evaluatePracticeWord } = target;
  signal.throwIfAborted();
  const isEcho = (text: string) =>
    !target.echoGuard.evaluate({
      text,
      receivedAt: capture.endedAt,
      onsetAt: capture.startedAt,
      audioEndedAt: capture.endedAt,
    }).accept;
  // Guard before posting an attempt, including when the server must do STT.
  // Loại tiếng phát mẫu lọt vào mic trước khi chấm. Kết quả chưa rõ cần cho bé nói lại.
  if (isEcho("")) return unclear("tts_echo");
  let recording = null;
  let deviceText = "";
  const duration = quality?.speechDurationMs;
  if (nativeFinal !== undefined) {
    deviceText = cleanSpeech(nativeFinal);
    if (!deviceText) return unclear("no_native_final");
  } else {
    if (!capture.audio?.size || hasShortWordBlockingAudioIssue(quality))
      return unclear("unusable_capture");
    recording = await prepareShortWordAudio(capture.audio);
    signal.throwIfAborted();
    if (recording?.competingAudio) return unclear("unusable_capture");
    // An unsupported codec can return the original blob without verified PCM.
    if (!recording?.size || (silentMeter && !recording.pcm16k?.length))
      return unclear("empty_capture");
    const deviceOnly =
      !canSendSpeech(recording) || isServerSttConfirmedUnavailable();
    const wasm = await tryTranscribeWithWarmWasm(recording, {
      signal,
      deviceOnly,
      onDeviceLoading: target.onDeviceLoading,
      pcm16k: recording.pcm16k,
      voicedDurationMs: duration,
    });
    signal.throwIfAborted();
    if (deviceOnly && !wasm.handled) return engineUnavailable();
    if (wasm.handled) {
      deviceText = cleanSpeech(wasm.text);
      if (!deviceText) return unclear("no_speech_transcript");
    }
  }
  if (deviceText && isEcho(deviceText)) return unclear("tts_echo");
  if (deviceText.length > 160) return unclear("excess_speech");

  const filename = recording ? filenameFor(recording.type, source) : undefined;
  let heard = deviceText;
  // Khi hoạt động nối với luyện từ khó, dùng chính
  // lượt đánh giá đó để nhận phản hồi và lưu kết quả.
  if (evaluatePracticeWord) {
    const policy = getVoicePolicyPreferences();
    const attempt = await evaluatePracticeWord(
      target.childId,
      {
        request_id: capture.requestId,
        normalized_word:
          target.normalizedWord || normalizeVietnameseWord(target.target),
        display_text: target.target,
        context_phrase: context,
        // On-device STT already produced the evidence. No audio upload is necessary.
        audio: deviceText ? null : recording,
        filename: deviceText ? undefined : filename,
        ephemeralTranscript: true,
        audio_duration_ms: duration ?? null,
        audio_quality_status:
          nativeFinal !== undefined
            ? "ANDROID_NATIVE_STT"
            : deviceText
              ? "BROWSER_WASM_VERIFIED"
              : (quality?.status ?? null),
        browser_transcript: deviceText || undefined,
        provider_mode: policy.providerMode,
        allow_google_stt:
          policy.providerMode === "local_with_google_fallback" &&
          policy.allowGoogleSttFallback,
        includeNextRecommended: false,
        book_id: undefined,
      },
      signal,
    ).catch((error: unknown) => {
      handleTemporaryOutage(error, signal);
      return null;
    });
    signal.throwIfAborted();
    if (attempt && attempt.assessment_status !== "ENGINE_ERROR") {
      heard = cleanSpeech(attempt.spoken_transcript || deviceText);
      if (heard && isEcho(heard)) return unclear("tts_echo");
      if (!heard || attempt.assessment_status === "NO_CLEAR_AUDIO")
        return unclear("no_speech_transcript");
      return { verdict: attempt.assessment_status ?? "UNCERTAIN", heard };
    }
    // A scored request may have reached the server. Never replay it or
    // upload the recording to a second endpoint to recover the game.
  } else if (!heard && recording) {
    try {
      const response = await target.speechService.transcribe(recording, {
        filename,
        languageCode: "vi",
        source,
        signal,
        voicedDurationMs: duration,
        timeoutMs: 12000,
      });
      signal.throwIfAborted();
      if (!hasUsableTranscript(response)) return unclear("weak_evidence");
      heard = cleanSpeech(response.text);
      if (!heard) return unclear("no_speech_transcript");
    } catch (error) {
      handleTemporaryOutage(error, signal);
    }
  }
  if (!heard && recording) {
    const local = await tryTranscribeWithWarmWasm(recording, {
      deviceOnly: true,
      signal,
      pcm16k: recording.pcm16k,
      voicedDurationMs: duration,
      onDeviceLoading: target.onDeviceLoading,
    });
    signal.throwIfAborted();
    if (!local.handled) return engineUnavailable();
    heard = cleanSpeech(local.text);
  }
  if (!heard || isEcho(heard))
    return unclear(heard ? "tts_echo" : "no_speech_transcript");
  if (heard.length > 160) return unclear("excess_speech");
  return {
    verdict: evaluateMagicTranscript(target.target, context, heard),
    heard,
    ...(evaluatePracticeWord && { practiceUnconfirmed: true }),
  };
}
