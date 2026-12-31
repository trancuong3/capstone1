import type { BrowserWasmSttClient } from "@/lib/reading/browser-wasm-stt";
import {
  classifyRetryTranscript,
  normalizeShortWordTranscript,
} from "@/lib/reading/retry-word-recognition";

// Changing only the silence around a very short word can change the decoder's
// answer. The second pass may veto a penalty, never supply the desired answer.
const PADDING_SAMPLES = 1_920; // 120 ms at 16 kHz

export async function isUnstablePracticeWord({
  client,
  samples,
  target,
  heard,
  signal,
  voicedDurationMs,
}: {
  client: Pick<BrowserWasmSttClient, "transcribeSamples">;
  samples: Float32Array;
  target: string;
  heard: string;
  signal: AbortSignal;
  voicedDurationMs?: number;
}): Promise<boolean> {
  const word = normalizeShortWordTranscript(target);
  const first = normalizeShortWordTranscript(heard);
  if (
    !samples.length ||
    !word ||
    !first ||
    word.includes(" ") ||
    first.includes(" ") ||
    word === first ||
    classifyRetryTranscript(word, first, { uncalibrated: true }) !== "INCORRECT"
  ) {
    return false;
  }
  if (signal.aborted) return true;
  const padded = new Float32Array(samples.length + 2 * PADDING_SAMPLES);
  padded.set(samples, PADDING_SAMPLES);
  try {
    const second = await client.transcribeSamples(padded, {
      signal,
      voicedDurationMs,
      timeoutMs: 1_500,
      initTimeoutMs: 1_500,
    });
    return Boolean(
      signal.aborted ||
      second.noSpeech ||
      normalizeShortWordTranscript(second.text) !== first,
    );
  } catch {
    // A failed local check is not a reason to grade or send the recording away.
    return true;
  }
}
