import { isServiceError } from "@/lib/api/service-error";
import { canSendSpeech } from "@/lib/reading/device-stt-policy";
import type { SpeechService } from "@/lib/api/speech-service";
import type {
  BrowserRecognitionEventLike,
  BrowserTranscriptCollector,
} from "@/lib/reading/browser-transcript-collector";
import { detectBrowserWasmSttSupport } from "@/lib/reading/browser-wasm-stt";
import {
  hasUsableBrowserConfidence,
  hasUsableTranscript,
} from "@/lib/reading/recognition-evidence";
import { stripNonSpeechAnnotations } from "@/lib/reading/retry-word-recognition";
import {
  isServerSttConfirmedUnavailable,
  refreshVoiceHealthQuietlyAfterSttFailure,
} from "@/lib/reading/voice-capture-guard";
import {
  getVoiceEngineHealthForRouting,
  markHostedLocalUnconfigured,
} from "@/lib/reading/voice-engine-status";
import {
  shouldPreferWarmWasmBatchStt,
  tryTranscribeWithWarmWasm,
} from "@/lib/reading/voice-preloader";

interface FinishingRecognizer {
  onend: (() => void) | null;
  onresult: unknown;
  onerror: unknown;
  stop(): void;
  abort(): void;
}

/** A normal stop must allow the engine to flush its last segment. A cancellation must not. */
export function finishActivityRecognition(
  recognizer: FinishingRecognizer | null,
  signal: AbortSignal,
  waitMs: number,
): Promise<void> {
  if (!recognizer) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (cancel: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      recognizer.onend = recognizer.onresult = recognizer.onerror = null;
      if (cancel) {
        try {
          recognizer.abort();
        } catch {
          // Some engines already closed the microphone without sending onend.
        }
      }
      resolve();
    };
    const abort = () => finish(true);
    const timer = setTimeout(abort, waitMs);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    recognizer.onend = () => finish(false);
    try {
      recognizer.stop();
    } catch {
      abort();
    }
  });
}

function cleanText(text: string) {
  const words = stripNonSpeechAnnotations(text.normalize("NFC"))
    .replace(/\s+/g, " ")
    .trim();
  return /[\p{L}\p{N}]/u.test(words) ? words : "";
}

/** Preserve the finalized prefix and the current interim tail without appending rewrites twice. */
export function collectActivitySpeech(
  collector: BrowserTranscriptCollector,
  event: BrowserRecognitionEventLike,
  accept?: (text: string, onsetAt?: number | null) => boolean,
): string {
  collector.addResults(
    event,
    (text, usable, _confidence, meta) =>
      usable && !!cleanText(text) && (!accept || accept(text, meta?.onsetAt)),
  );
  const parts = [collector.getTranscript()];
  for (let i = 0; i < event.results.length; i++) {
    const item = event.results[i];
    if (
      !item ||
      item.isFinal ||
      !hasUsableBrowserConfidence(item[0]?.confidence)
    )
      continue;
    const text = cleanText(item[0]?.transcript ?? "");
    if (text && (!accept || accept(text, item.onsetAt))) parts.push(text);
  }
  return cleanText(parts.join(" "));
}

/** Full-take recognition for editable stories, shared by picture description and memory. */
export async function transcribeActivitySpeech(
  audio: Blob | null,
  options: {
    service: Pick<SpeechService, "transcribe">;
    keyterms: string[];
    liveText: string;
    /** Only segments the streaming recognizer marked final, without the preview tail. */
    finalText: string;
    signal: AbortSignal;
  },
): Promise<{ text: string; fromLive: boolean; needsReview: boolean }> {
  const { signal, service, keyterms } = options;
  signal.throwIfAborted();
  // Nếu chữ đang hiện khác bản nhận dạng cuối, coi đó là bản nháp cần xem lại. Không tự coi
  // phần nhận dạng dở dang là câu đã chốt.
  const finalText = cleanText(options.finalText);
  const text = cleanText(options.liveText) || finalText;
  const live = { text, fromLive: true, needsReview: text !== finalText };
  if (!audio?.size) return live;

  const health = getVoiceEngineHealthForRouting();
  const wasm = detectBrowserWasmSttSupport().supported;
  const useDevice =
    !canSendSpeech(audio) ||
    isServerSttConfirmedUnavailable(health) ||
    (wasm && shouldPreferWarmWasmBatchStt());
  if (!useDevice) {
    try {
      const response = await service.transcribe(audio, {
        languageCode: "vi",
        keyterms,
        signal,
        timeoutMs: 15_000,
      });
      signal.throwIfAborted();
      const text = hasUsableTranscript(response)
        ? cleanText(response.text)
        : "";
      if (text) return { text, fromLive: false, needsReview: false };
    } catch (error) {
      signal.throwIfAborted();
      if (isServiceError(error)) {
        if (error.provider_code === "LOCAL_VOICE_UNCONFIGURED") {
          markHostedLocalUnconfigured();
        }
        if (error.status === 503) refreshVoiceHealthQuietlyAfterSttFailure();
      }
    }
  }

  // Reuse completed segments. An unfinished preview is an editable draft
  // unless the full take can independently confirm what was said.
  // Ưu tiên phần lời đã chốt. Khi còn thiếu và thiết bị hỗ trợ, thử nhận dạng toàn bộ bản thu
  // tại chỗ trước khi trả bản nháp.
  if ((live.text && !live.needsReview) || !wasm) return live;
  const result = await tryTranscribeWithWarmWasm(audio, {
    deviceOnly: true,
    signal,
    timeoutMs: 12_000,
  });
  signal.throwIfAborted();
  const local = result.handled ? cleanText(result.text) : "";
  return local ? { text: local, fromLive: false, needsReview: false } : live;
}
