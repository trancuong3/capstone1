import type { SpeechTranscript } from "@/lib/api/speech-service";
import {
  hasUnusableAudio,
  type AudioQualitySnapshot,
} from "@/lib/reading/audio-quality";
import { matchPhonicsSpelling } from "@/lib/reading/phonics-spelling";
import { tokenizeVietnameseText } from "@/lib/reading/vietnamese-text";
import { normalizeShortWordTranscript } from "@/lib/reading/retry-word-recognition";

export function isConfidentExactBrowserRead(
  target: string,
  text?: string | null,
  confidence?: number | null,
): boolean {
  if (
    !text ||
    confidence == null ||
    confidence < 0.9 ||
    confidence > 1 ||
    !Number.isFinite(confidence)
  )
    return false;
  const expected = normalizeShortWordTranscript(target);
  return Boolean(expected && normalizeShortWordTranscript(text) === expected);
}

/**
 * True when the browser recognizer captured a complete Grade-1 phonics
 * spelling-out sequence ending in the exact target word (e.g. "ê tờ ê tê")
 * with usable phonics confidence (`>= 0.30` or unspecified `0`).
 */
export function isConfidentPhonicsBrowserRead(
  target: string,
  text?: string | null,
  confidence?: number | null,
): boolean {
  if (!text) return false;
  if (
    confidence != null &&
    confidence !== 0 &&
    (!Number.isFinite(confidence) || confidence < 0.3 || confidence > 1)
  ) {
    return false;
  }
  const expected = normalizeShortWordTranscript(target);
  // Nhánh xác nhận đánh vần trên trình duyệt chỉ áp dụng
  // cho một tiếng và phải dùng hết chuỗi âm nhận được.
  if (!expected || /\s/u.test(expected)) return false;
  const tokens = tokenizeVietnameseText(text);
  if (tokens.length < 2) return false;
  const match = matchPhonicsSpelling(tokens, expected);
  return Boolean(match && match.consumedCount === tokens.length);
}

/** Conservative rejection gates, not calibrated pronunciation probabilities.
 * Language probability describes language identification only. Word logprob
 * describes ASR uncertainty, not whether a child pronounced a word correctly.
 */
export function hasUsableTranscript(
  transcript: SpeechTranscript,
  quality?: AudioQualitySnapshot,
): boolean {
  if (
    hasUnusableAudio(quality) ||
    !tokenizeVietnameseText(transcript.text).length
  )
    return false;
  if (
    transcript.language_code &&
    !["vi", "vie", "vi-VN"].includes(transcript.language_code)
  )
    return false;
  const words =
    transcript.words?.filter((word) => !word.type || word.type === "word") ??
    [];
  if (transcript.words?.length && !words.length) return false;
  return !words.some(
    (word) =>
      word.logprob != null &&
      (!Number.isFinite(word.logprob) || word.logprob < -1.5),
  );
}

/**
 * Returns true when a keyterm-biased transcription has high enough word-level
 * confidence to be trusted without independent browser corroboration.
 *
 * Accepts valid contrastive Zipformer/Google logprobs (>= -0.75) when the exact
 * target matched, while still returning false if logprob is null/undefined
 * unless `browserStatus === "CORRECT"`.
 */
export function hasHighConfidenceKeytermResult(
  transcript: SpeechTranscript,
  expectedTarget?: string | null,
  browserStatus?: string | null,
): boolean {
  const words =
    transcript.words?.filter((word) => !word.type || word.type === "word") ??
    [];
  const hasScoredWord = words.some((w) => w.logprob != null);
  // Nếu máy nhận dạng không có điểm tin cậy theo từ, cần thêm kết quả đúng từ trình duyệt để
  // củng cố lần gợi từ.
  if (!hasScoredWord) {
    return browserStatus === "CORRECT";
  }
  const allLogprobsValid = words.every(
    (word) =>
      word.logprob == null ||
      (Number.isFinite(word.logprob) && word.logprob >= -0.75),
  );
  if (!allLogprobsValid) return false;
  if (expectedTarget) {
    const expectedTokens = tokenizeVietnameseText(expectedTarget);
    const actualTokens = tokenizeVietnameseText(transcript.text);
    if (expectedTokens.length > 0) {
      const span = expectedTokens.length;
      let matched = false;
      for (let i = 0; i <= actualTokens.length - span; i += 1) {
        if (expectedTokens.every((tok, j) => actualTokens[i + j] === tok)) {
          matched = true;
          break;
        }
      }
      if (!matched) return false;
    }
  }
  return true;
}

export function hasUsableBrowserConfidence(confidence?: number): boolean {
  // Some engines report zero when confidence is not supplied.
  return (
    confidence === undefined ||
    confidence === 0 ||
    (Number.isFinite(confidence) && confidence >= 0.5 && confidence <= 1)
  );
}

/** A quiet match is useful as guidance. A final also needs reported
 * confidence. Word membership elsewhere on the page is never sufficient. */
export function matchesQuietCursor(
  transcript: string,
  fromCursor: readonly string[],
  confidence: number | undefined,
  final: boolean,
): boolean {
  if (final && (!confidence || !hasUsableBrowserConfidence(confidence)))
    return false;
  if (!hasUsablePhonicsBrowserConfidence(confidence)) return false;
  const spoken = tokenizeVietnameseText(transcript);
  if (!spoken.length || spoken.length > 3) return false;
  const expected = tokenizeVietnameseText(fromCursor.slice(0, 3).join(" "));
  return spoken.every((word, index) => word === expected[index]);
}

/**
 * Controlled lower confidence floor (`>= 0.28`) used EXCLUSIVELY when the
 * spoken tokens match legal Grade-1 phonics cues for the active target word.
 * Web Speech API (`vi-VN`) frequently scores isolated vowel/consonant names
 * ("ê", "tờ", "ô") between `0.28` and `0.49`.
 */
export function hasUsablePhonicsBrowserConfidence(
  confidence?: number,
): boolean {
  return (
    confidence === undefined ||
    confidence === 0 ||
    (Number.isFinite(confidence) && confidence >= 0.28 && confidence <= 1)
  );
}

/**
 * Controlled lower confidence floor (`>= 0.28`) for children's single/short
 * Vietnamese syllables on Chrome Web Speech API when the recognized token(s)
 * match words within the child's immediate reading window (`[cursor - 1 .. cursor + 2]`).
 * Never alters `hasUsableBrowserConfidence` or injects text into STT.
 */
export function hasUsableChildWindowBrowserConfidence(
  spokenText: string,
  windowWords: readonly string[],
  confidence?: number,
): boolean {
  if (!hasUsablePhonicsBrowserConfidence(confidence)) return false;
  const spoken = tokenizeVietnameseText(spokenText);
  if (spoken.length === 0 || spoken.length > 3) return false;
  const allowed = new Set<string>();
  for (const w of windowWords) {
    for (const tok of tokenizeVietnameseText(w)) {
      allowed.add(tok);
    }
  }
  if (allowed.size === 0) return false;
  return spoken.every((tok) => allowed.has(tok));
}
