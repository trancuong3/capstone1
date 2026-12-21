import type {
  BrowserWasmDecodeResult,
  BrowserWasmSttClient,
} from "@/lib/reading/browser-wasm-stt";
import {
  lyricsSchema,
  type KaraokeLyrics,
  type KaraokeLine,
} from "@/types/karaoke";
import { timingIssues } from "./lyrics-timeline";
import { syllableIssues } from "./syllable-timing";

const SAMPLE_RATE = 16_000;
const FRAME = 320; // 20 ms at 16 kHz
const MAX_DURATION = 300_000;
const MAX_BYTES = 20 * 1024 * 1024;
type RecognitionOptions = {
  durationMs: number;
  signal: AbortSignal;
  supplied?: KaraokeLyrics;
  onProgress?: (percent: number) => void;
  onReviewLines?: (ids: readonly string[]) => void;
};

type HeardWord = {
  text: string;
  startMs: number;
  endMs: number;
  needsReview: boolean;
};
// A weak token is a listening hint, never a correctness score or a publishing gate.
const REVIEW_TOKEN_LOG_PROBABILITY = -1.5;
const canonical = (text: string) =>
  text.normalize("NFC").toLocaleLowerCase("vi").trim().replace(/\s+/g, " ");
const matchWord = (text: string) =>
  canonical(text).replace(/[^\p{L}\p{N}]/gu, "");
const promotion =
  /đăng k[ýí] (?:cho )?kênh|subscribe|like (?:và )?share|cảm ơn (?:các )?bạn đã (?:xem|theo dõi)|https?:|www\./iu;

// Split at sustained silence, or at a local energy minimum for continuous music.
// Keep the sample offsets: a long intro or interlude is not a line of lyrics.
function speechWindows(samples: Float32Array) {
  const energy = new Float32Array(Math.ceil(samples.length / FRAME));
  let peak = 0;
  for (let i = 0; i < energy.length; i++) {
    let total = 0;
    for (let j = i * FRAME; j < Math.min((i + 1) * FRAME, samples.length); j++)
      total += samples[j] * samples[j];
    energy[i] = Math.sqrt(total / FRAME);
    peak = Math.max(peak, energy[i]);
  }
  if (!Number.isFinite(peak) || peak < 0.002) return [];
  const threshold = Math.max(0.0015, peak * 0.028);
  const windows: { start: number; end: number }[] = [];
  let cursor = 0;
  while (cursor < energy.length) {
    while (cursor < energy.length && energy[cursor] < threshold) cursor++;
    if (cursor === energy.length) break;
    const start = Math.max(windows.at(-1)?.end ?? 0, cursor - 6);
    let last = cursor;
    while (
      cursor < energy.length &&
      cursor - last <= 22 &&
      cursor - start < 500
    ) {
      if (energy[cursor] >= threshold) last = cursor;
      cursor++;
    }
    let end = Math.min(energy.length, last + 7);
    if (cursor - start >= 500 && last >= cursor - 6 && cursor < energy.length) {
      let quietest = Infinity;
      for (let frame = start + 340; frame < cursor - 2; frame++) {
        const level = energy[frame - 1] + energy[frame] + energy[frame + 1];
        if (level < quietest) {
          end = frame;
          quietest = level;
        }
      }
      cursor = end;
    }
    // The recognizer can anchor the first word to quiet accompaniment.
    // Trim a sustained low-level lead-in only. Keep 120 ms of pre-roll and
    // never gate soft syllables inside the decoded phrase.
    let onset = start;
    const levels = energy.slice(start, end).sort();
    const strong = (levels[Math.floor(levels.length * 0.9)] ?? 0) * 0.55;
    const searchEnd = Math.min(start + 125, end - 3);
    for (let frame = start; frame < searchEnd; frame++) {
      if (energy[frame] >= strong && energy[frame + 1] >= strong) {
        if (frame - start >= 24) onset = frame - 6;
        break;
      }
    }
    if (end - onset >= 15) windows.push({ start: onset, end });
  }
  return windows.map(({ start, end }) => ({
    start: start * FRAME,
    end: Math.min(samples.length, end * FRAME),
  }));
}

// The WASM worker appends at most 350 ms of quiet audio. A final word
// emitted in this padding must not erase a whole otherwise valid passage.
const DECODE_PADDING_MS = 350;
type HeardPhrase = {
  words: HeardWord[];
  weak: boolean;
  retried: boolean;
  confirmed: boolean;
};

function heardWords(
  result: BrowserWasmDecodeResult,
  offsetMs: number,
  endMs: number,
  allowClippedTail: boolean,
): HeardPhrase | null {
  const tokens = result.timedTokens;
  const transcript = canonical(result.text);
  if (
    !tokens?.length ||
    !transcript ||
    promotion.test(transcript) ||
    tokens.length > 500
  )
    return null;
  const words: HeardWord[] = [];
  let logSum = 0;
  let clipped = false;
  let separated = false;
  let previous = -1;
  for (const token of tokens) {
    const at = offsetMs + token.startMs;
    if (
      !Number.isInteger(at) ||
      at < offsetMs ||
      at < previous ||
      at >= endMs + (allowClippedTail ? DECODE_PADDING_MS : 0) ||
      token.logProbability === null ||
      !Number.isFinite(token.logProbability) ||
      token.logProbability > 0
    )
      return null;
    previous = at;
    logSum += token.logProbability;
    const piece = token.text.replaceAll("▁", " ");
    // A word boundary may be its own token. Anchor the new word to the
    // first audible piece, not to the whitespace that separates the words.
    if (!piece.trim()) {
      separated ||= piece.length > 0;
      continue;
    }
    const last = words.at(-1);
    if (!last || separated || /^\s/u.test(piece)) {
      if (clipped || (last && at <= last.startMs)) return null;
      if (last) last.endMs = Math.min(at, last.startMs + 1000, endMs);
      words.push({
        text: piece.trim(),
        startMs: at,
        endMs: Math.min(endMs, at + 650),
        needsReview: token.logProbability < REVIEW_TOKEN_LOG_PROBABILITY,
      });
    } else {
      last.text += piece;
      last.needsReview ||= token.logProbability < REVIEW_TOKEN_LOG_PROBABILITY;
    }
    separated = false;
    if (at >= endMs) clipped = true;
  }
  // Validate the original transcript first, including any dropped tail.
  for (const word of words) word.text = canonical(word.text);
  if (
    words.map((word) => word.text).join(" ") !== transcript ||
    words.some((word) => !matchWord(word.text) || word.text.length > 40)
  )
    return null;
  if (clipped) {
    words.pop();
    const last = words.at(-1);
    if (last) last.needsReview = true;
  }
  // Isolated guesses and repeated filler are never evidence of a song.
  if (new Set(words.map((word) => word.text)).size < 2) return null;
  return {
    words,
    weak: logSum / tokens.length < -0.7,
    retried: false,
    confirmed: false,
  };
}

function sameWordsAndOnsets(
  left: HeardPhrase,
  right: HeardPhrase,
  combined: HeardPhrase | null,
) {
  if (!combined || combined.weak) return false;
  const initial = [...left.words, ...right.words];
  return (
    combined.words.length === initial.length &&
    combined.words.every(
      (word, i) =>
        word.text === initial[i].text &&
        Math.abs(word.startMs - initial[i].startMs) <= 250,
    )
  );
}

function buildLyrics(
  words: HeardWord[],
  supplied?: KaraokeLyrics,
): KaraokeLyrics | null {
  const lines: KaraokeLine[] = [];
  let cursor = 0;
  const add = (texts: string[], source?: KaraokeLine) => {
    const group = words.slice(cursor, cursor + texts.length);
    if (
      !texts.length ||
      group.length !== texts.length ||
      group.some((word, i) => matchWord(word.text) !== matchWord(texts[i]))
    )
      return false;
    if (!source)
      texts[0] =
        texts[0].slice(0, 1).toLocaleUpperCase("vi") + texts[0].slice(1);
    lines.push({
      id: source?.id ?? crypto.randomUUID(),
      text: source?.text ?? texts.join(" "),
      start_ms: group[0].startMs,
      end_ms: group.at(-1)!.endMs,
      // Model onsets are observed. Word ends are estimates, never grading evidence.
      timing_basis: "estimated",
      syllables: group.map((word, i) => ({
        id: crypto.randomUUID(),
        text: texts[i],
        start_ms: word.startMs,
        end_ms: word.endMs,
      })),
    });
    cursor += texts.length;
    return true;
  };
  if (supplied?.lines.length) {
    for (const line of supplied.lines)
      if (!add(line.text.trim().split(/\s+/u), line)) return null;
    if (cursor !== words.length) return null;
  } else {
    while (cursor < words.length) {
      let end = cursor + 1;
      while (
        end < words.length &&
        end - cursor < 8 &&
        words[end].startMs - words[end - 1].startMs < 900 &&
        words[end].startMs - words[cursor].startMs < 5600
      )
        end++;
      if (
        end - cursor >= 4 &&
        end < words.length &&
        (end === words.length - 1 ||
          words[end + 1].startMs - words[end].startMs >= 900) &&
        words[end].startMs - words[end - 1].startMs < 900
      )
        end -= 2;
      if (!add(words.slice(cursor, end).map((word) => word.text))) return null;
    }
  }
  const result = lyricsSchema.safeParse({ format_version: 2, lines });
  return result.success ? result.data : null;
}

export async function transcribeKaraokeSamples(
  samples: Float32Array,
  transcribe: BrowserWasmSttClient["transcribeSamples"],
  {
    durationMs,
    signal,
    supplied,
    onProgress,
    onReviewLines,
  }: RecognitionOptions,
): Promise<KaraokeLyrics | null> {
  signal.throwIfAborted();
  if (
    !Number.isInteger(durationMs) ||
    durationMs <= 0 ||
    durationMs > MAX_DURATION ||
    Math.abs((samples.length / SAMPLE_RATE) * 1000 - durationMs) > 750 ||
    supplied?.lines.some(
      (line) =>
        line.start_ms !== null || line.end_ms !== null || line.syllables,
    )
  )
    return null;
  const windows = speechWindows(samples);
  type Window = (typeof windows)[number];
  const decode = async (win: Window, allowClippedTail: boolean) => {
    signal.throwIfAborted();
    const result = await transcribe(samples.subarray(win.start, win.end), {
      signal,
      includeTokenTimings: true,
      initTimeoutMs: 90_000,
      timeoutMs: 25_000,
      reduceSteadyHum: false,
    });
    signal.throwIfAborted();
    const start = Math.round((win.start * 1000) / SAMPLE_RATE);
    const end = Math.min(
      durationMs,
      Math.round((win.end * 1000) / SAMPLE_RATE),
    );
    return {
      win,
      phrase: heardWords(result, start, end, allowClippedTail),
      hasSpeech: result.text.trim().split(/\s+/u).length >= 2,
    };
  };
  const segments: Awaited<ReturnType<typeof decode>>[] = [];
  for (const [index, win] of windows.entries()) {
    const current = await decode(win, !supplied?.lines.length);
    const previous = segments.at(-1);
    const left = previous?.phrase;
    const right = current.phrase;
    // At an artificial cut only, hear both sides together once (at most 20 s).
    // A weak half is usable only if the new decode passes the original cutoff
    // and independently repeats every word and onset, including the clear half.
    if (
      previous?.win.end === win.start &&
      left &&
      right &&
      left.weak !== right.weak
    ) {
      const weak = left.weak ? left : right;
      if (!weak.retried) {
        weak.retried = true;
        const joined = await decode(
          { start: previous.win.start, end: win.end },
          false,
        ).catch(() => {
          signal.throwIfAborted();
          return null; // Optional retry must not discard a successful first pass.
        });
        if (sameWordsAndOnsets(left, right, joined?.phrase ?? null)) {
          weak.confirmed = true;
          for (const word of weak.words) word.needsReview = true;
        }
      }
    }
    segments.push(current);
    onProgress?.(Math.round((100 * (index + 1)) / windows.length));
  }
  const words: HeardWord[] = [];
  let clearPhrases = 0;
  let uncertainPhrases = 0;
  for (const { phrase, hasSpeech } of segments) {
    if (phrase && (!phrase.weak || phrase.confirmed)) {
      clearPhrases++;
      words.push(...phrase.words);
    } else if (hasSpeech) {
      // Do not count a silent break or isolated instrumental noise as a missing verse.
      uncertainPhrases++;
    }
  }
  if (words.length < 2 || words.length > 10000) return null;
  // One apparent phrase among mostly unintelligible sections is unsafe to present
  // as a complete song, even when the file is a short excerpt.
  if (
    !supplied?.lines.length &&
    uncertainPhrases >= 2 &&
    uncertainPhrases > clearPhrases
  )
    return null;
  // A few confident words in an intro are not a transcript of a long song.
  // Keep short clips and exact matches to supplied lyrics eligible.
  if (
    !supplied?.lines.length &&
    durationMs >= 30_000 &&
    (words.length < Math.ceil(durationMs / 5_000) ||
      words.at(-1)!.endMs - words[0].startMs < durationMs * 0.15)
  )
    return null;
  const lyrics = buildLyrics(words, supplied);
  if (
    !lyrics ||
    timingIssues(lyrics.lines, durationMs).length ||
    syllableIssues(lyrics.lines, durationMs).length
  )
    return null;
  if (onReviewLines) {
    const weakStarts = new Set(
      words.filter((word) => word.needsReview).map((word) => word.startMs),
    );
    const ids = lyrics.lines
      .filter((line) =>
        line.syllables?.some(
          (unit) => unit.start_ms !== null && weakStarts.has(unit.start_ms),
        ),
      )
      .map((line) => line.id);
    if (ids.length) onReviewLines(ids);
  }
  return lyrics;
}

export async function transcribeKaraokeOnDevice(
  input: File | string,
  options: RecognitionOptions,
) {
  const { signal, durationMs } = options;
  signal.throwIfAborted();
  if (
    !Number.isInteger(durationMs) ||
    durationMs <= 0 ||
    durationMs > MAX_DURATION
  )
    return null;
  const stt = await import("@/lib/reading/browser-wasm-stt");
  signal.throwIfAborted();
  if (!stt.detectBrowserWasmSttSupport().supported) return null;
  let audio: Blob;
  if (typeof input === "string") {
    // Only a fresh signed URL for the same authorised draft is accepted on resume.
    const url = new URL(input, window.location.origin);
    if (url.protocol !== "https:" && url.origin !== window.location.origin)
      return null;
    const response = await fetch(url, {
      signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (
      !response.ok ||
      Number(response.headers.get("content-length")) > MAX_BYTES
    )
      return null;
    audio = await response.blob();
  } else audio = input;
  if (audio.size <= 0 || audio.size > MAX_BYTES) return null;
  signal.throwIfAborted();
  const samples = await stt.decodeAudioBlobTo16kFloat32(audio);
  signal.throwIfAborted();
  const client = stt.getBrowserWasmSttClient();
  return transcribeKaraokeSamples(
    samples,
    client.transcribeSamples.bind(client),
    options,
  );
}
