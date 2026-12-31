/**
 * Client wrapper for On-Device Browser WASM Vietnamese Neural TTS
 * (`sherpa-onnx` + `piper-phonemize` inside `/workers/sherpa-tts-worker.js`).
 *
 * Female: csukuangfj/vits-piper-vi_VN-vais1000-medium (median F0 ~235 Hz, 6 tones preserved)
 * Male:   vnhellboy/vietnamese-piper-voices diemdam-medium (median F0 ~143 Hz, 6 tones preserved)
 */

import type { VoiceRegion } from "@/lib/reading/session-voice-lock";
import type { VoiceGender } from "@/lib/reading/voice-persona";

export const SHERPA_WASM_TTS_MODEL_IDS: Record<VoiceGender, string> = {
  female: "vits-piper-vi_VN-vais1000-medium",
  male: "vits-piper-vi_VN-diemdam-medium",
};

const MODEL_MANIFEST_KEYS: Record<VoiceGender, readonly string[]> = {
  female: [
    "vits-piper-vi_VN-vais1000-medium/model.onnx",
    "vits-piper-vi_VN-vais1000-medium/tokens.txt",
  ],
  male: [
    "vits-piper-vi_VN-diemdam-medium/model.onnx",
    "vits-piper-vi_VN-diemdam-medium/tokens.txt",
  ],
};

const EXPECTED_MODEL_BYTES: Record<VoiceGender, number> = {
  female: 63_202_346,
  male: 63_517_150,
};

const ESPEAK_EXPECTED_BYTES = 867_182;
const IDB_NAME = "viread-wasm-tts-v1";
const IDB_STORE = "files";
const WASM_IDB_TIMEOUT_MS = 4_000;

const WASM_SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8,
  0, 65, 0, 253, 15, 253, 98, 11,
]);

export interface WasmTtsProgressEvent {
  readonly stage: string;
  readonly gender?: VoiceGender;
  readonly file?: string;
  readonly index?: number;
  readonly total?: number;
}

export interface BrowserWasmTtsCapabilities {
  readonly supported: boolean;
  readonly worker: boolean;
  readonly wasm: boolean;
  readonly simd: boolean;
  readonly indexedDb: boolean;
  readonly subtleCrypto: boolean;
}

export interface WasmTtsCacheStatus {
  readonly ready: boolean;
  readonly gender: VoiceGender;
  readonly cachedBytes: number;
  readonly totalBytes: number;
}

export interface BrowserWasmSynthesizeResult {
  readonly wavBuffer: ArrayBuffer;
  readonly sampleRate: number;
  readonly durationSeconds: number;
  readonly gender: VoiceGender;
  readonly synthMs: number;
}

export interface PhonicsStepTiming {
  readonly index: number;
  readonly startSec: number;
  readonly endSec: number;
  /** Actual starts of spoken units, in seconds relative to this step. */
  readonly unitStarts?: readonly number[];
}

export interface BrowserWasmPhonicsResult extends BrowserWasmSynthesizeResult {
  readonly stepTimings: readonly PhonicsStepTiming[];
}

export interface BrowserWasmPhonicsStepEvent {
  readonly stepIndex: number;
  readonly sequenceIndex: number;
  readonly totalSteps: number;
  readonly wavBuffer: ArrayBuffer;
  readonly sampleRate: number;
  readonly durationSeconds: number;
  readonly pauseAfterMs: number;
  readonly unitStarts?: readonly number[];
  readonly synthMs: number;
  readonly gender: VoiceGender;
}

export const DEFAULT_VIETNAMESE_PHONICS_WARMUP_UNITS: readonly string[] = [
  "sắc",
  "huyền",
  "hỏi",
  "ngã",
  "nặng",
  "a",
  "ă",
  "á",
  "â",
  "ớ",
  "e",
  "ê",
  "i",
  "y",
  "o",
  "ô",
  "ơ",
  "u",
  "ư",
  "bờ",
  "cờ",
  "ca",
  "chờ",
  "dờ",
  "đờ",
  "gờ",
  "gi",
  "giờ",
  "hờ",
  "khờ",
  "lờ",
  "mờ",
  "nờ",
  "ngờ",
  "nhờ",
  "pờ",
  "phờ",
  "quờ",
  "rờ",
  "sờ",
  "tờ",
  "thờ",
  "trờ",
  "vờ",
  "xờ",
  "ương",
  "uyên",
  "oăng",
  "oanh",
  "uynh",
  "iêng",
  "uông",
  "ăng",
  "âng",
  "ông",
  "ưng",
  "anh",
  "inh",
  "ênh",
  "iên",
  "ươn",
  "uôn",
  "uôi",
  "ươi",
];

const VIET_DIACRITIC_RE =
  /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđÀÁẢÃẠĂẰẮẲẴẶÂẦẤẨẪẬÈÉẺẼẸÊỀẾỂỄỆÌÍỈĨỊÒÓỎÕỌÔỒỐỔỖỘƠỜỚỞỠỢÙÚỦŨỤƯỪỨỬỮỰỲÝỶỸỴĐ]/u;

const VIET_ONSETS = [
  "ngh",
  "ng",
  "nh",
  "ch",
  "gh",
  "gi",
  "kh",
  "ph",
  "qu",
  "th",
  "tr",
  "b",
  "c",
  "d",
  "đ",
  "g",
  "h",
  "k",
  "l",
  "m",
  "n",
  "p",
  "q",
  "r",
  "s",
  "t",
  "v",
  "x",
  "",
] as const;

const VIET_CODAS = ["nh", "ng", "ch", "c", "m", "n", "p", "t", ""] as const;
const VIET_VOWEL_SET = new Set(
  "aeiouyàáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ",
);

const LATIN_LETTER_VIET_NAMES: Record<string, string> = {
  A: "a",
  B: "bê",
  C: "xê",
  D: "đê",
  E: "e",
  F: "ép",
  G: "gờ",
  H: "hát",
  I: "i",
  J: "di",
  K: "ca",
  L: "lờ",
  M: "mờ",
  N: "nờ",
  O: "o",
  P: "pê",
  Q: "quy",
  R: "rờ",
  S: "ét",
  T: "tê",
  U: "u",
  V: "vê",
  W: "vê kép",
  X: "ích",
  Y: "i",
  Z: "dét",
};

const KNOWN_VIET_WORD_ABBREVS: Record<string, string> = {
  SGK: "sách giáo khoa",
  NXB: "nhà xuất bản",
};

const KNOWN_ACRONYMS = new Set([
  "AI",
  "TTS",
  "STT",
  "OCR",
  "API",
  "PDF",
  "USB",
  "SIM",
  "OTP",
  "QR",
  "WIFI",
  "LAN",
  "APK",
  "URL",
  "HTTP",
  "HTTPS",
  "CPU",
  "GPU",
  "RAM",
  "THCS",
  "THPT",
]);

const KNOWN_VIET_PHONETIC_TOKENS: Readonly<Record<string, string>> = {
  viread: "Vi Rít",
  readalong: "Rít Ơ Long",
  vietocr: "Việt Ô Xê Rờ",
  wifi: "oai phai",
  internet: "in tơ nét",
  email: "i meo",
  video: "vi đê ô",
  audio: "ô đi ô",
  camera: "ca mê ra",
  micro: "mi cờ rô",
  quiz: "qui",
  app: "áp",
  web: "uép",
  online: "on lai",
  offline: "ọp lai",
  flashcard: "phờ lát các",
  sticker: "xờ tích cơ",
  avatar: "a va ta",
  robot: "rô bốt",
  ok: "ô kê",
  okay: "ô kê",
  youtube: "diu túp",
  google: "gu gồ",
  android: "an roi",
  ipad: "ai pát",
  iphone: "ai phôn",
  zalo: "da lô",
  facebook: "phây búc",
  tiktok: "tích tóc",
  sherpa: "sơ pa",
  onnx: "on ích",
  wasm: "oa dầm",
  piper: "pai pơ",
  supabase: "xu pa bây",
  vercel: "vơ xeo",
  english: "tiếng anh",
  hello: "hê lô",
  bye: "bai",
};

const VIET_DIGITS = [
  "không",
  "một",
  "hai",
  "ba",
  "bốn",
  "năm",
  "sáu",
  "bảy",
  "tám",
  "chín",
] as const;

function readThreeDigitsVi(n: number, fullHundreds: boolean): string {
  const hundreds = Math.floor(n / 100);
  const tens = Math.floor((n % 100) / 10);
  const ones = n % 10;
  const parts: string[] = [];
  if (hundreds > 0 || fullHundreds) {
    parts.push(`${VIET_DIGITS[hundreds]} trăm`);
    if (tens === 0 && ones > 0) {
      parts.push("linh");
    }
  }
  if (tens === 1) {
    parts.push("mười");
    if (ones === 5) {
      parts.push("lăm");
    } else if (ones > 0) {
      parts.push(VIET_DIGITS[ones]);
    }
  } else if (tens > 1) {
    parts.push(`${VIET_DIGITS[tens]} mươi`);
    if (ones === 1) {
      parts.push("mốt");
    } else if (ones === 4) {
      parts.push("tư");
    } else if (ones === 5) {
      parts.push("lăm");
    } else if (ones > 0) {
      parts.push(VIET_DIGITS[ones]);
    }
  } else if (ones > 0) {
    parts.push(VIET_DIGITS[ones]);
  }
  return parts.join(" ");
}

export function numberToVietnameseWords(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const intVal = Math.trunc(value);
  if (intVal < 0) {
    return `âm ${numberToVietnameseWords(-intVal)}`;
  }
  if (intVal === 0) return "không";
  if (intVal < 1000) return readThreeDigitsVi(intVal, false);

  const scales = ["", "nghìn", "triệu", "tỷ"] as const;
  const groups: number[] = [];
  let rem = intVal;
  while (rem > 0) {
    groups.push(rem % 1000);
    rem = Math.floor(rem / 1000);
  }
  const parts: string[] = [];
  for (let idx = groups.length - 1; idx >= 0; idx -= 1) {
    const grp = groups[idx];
    if (grp === 0) continue;
    const isHighest = idx === groups.length - 1;
    const chunk = readThreeDigitsVi(grp, !isHighest);
    const scale = idx < scales.length ? scales[idx] : "nghìn tỷ";
    parts.push(scale ? `${chunk} ${scale}` : chunk);
  }
  return parts.join(" ");
}

function readDecimalDigitsVi(fracStr: string): string {
  if (fracStr.length <= 2 && !fracStr.startsWith("0")) {
    return numberToVietnameseWords(Number(fracStr));
  }
  return Array.from(fracStr)
    .map((ch) => VIET_DIGITS[Number(ch)] ?? ch)
    .join(" ");
}

function isLikelyVietnameseSyllable(word: string): boolean {
  const raw = word.normalize("NFC");
  const lower = raw.toLowerCase();
  if (!lower || lower.length > 8) return false;
  if (/[fjwz]/u.test(lower)) return false;
  if (VIET_DIACRITIC_RE.test(lower)) return true;
  if (
    raw === raw.toUpperCase() &&
    raw !== lower &&
    (KNOWN_ACRONYMS.has(raw) || raw in KNOWN_VIET_WORD_ABBREVS)
  ) {
    return false;
  }
  for (const onset of VIET_ONSETS) {
    if (onset && !lower.startsWith(onset)) continue;
    const rest = lower.slice(onset.length);
    if (!rest) continue;
    for (const coda of VIET_CODAS) {
      if (coda && !rest.endsWith(coda)) continue;
      const nucleus = coda ? rest.slice(0, rest.length - coda.length) : rest;
      if (!nucleus || nucleus.length > 3) continue;
      let allVowels = true;
      for (const ch of nucleus) {
        if (!VIET_VOWEL_SET.has(ch)) {
          allVowels = false;
          break;
        }
      }
      if (allVowels) return true;
    }
  }
  return false;
}

function spellAcronymVietnamese(code: string): string {
  return Array.from(code.toUpperCase())
    .map((ch) => LATIN_LETTER_VIET_NAMES[ch] ?? ch.toLowerCase())
    .join(" ");
}

function transliterateForeignLatinToken(token: string): string {
  const lower = token.toLowerCase();
  if (lower in KNOWN_VIET_PHONETIC_TOKENS) {
    return KNOWN_VIET_PHONETIC_TOKENS[lower];
  }
  let out = lower
    .replace(/tion\b/g, "sần")
    .replace(/sion\b/g, "sần")
    .replace(/ment\b/g, "mừn")
    .replace(/ing\b/g, "inh")
    .replace(/igh(t)?/g, (_m, t?: string) => (t ? "ai tờ" : "ai"))
    .replace(/wh([o])/g, "h$1")
    .replace(/wh/g, "qu")
    .replace(/sh/g, "x")
    .replace(/ck/g, "c")
    .replace(/f/g, "ph")
    .replace(/j/g, "gi")
    .replace(/z/g, "d")
    .replace(/w/g, "u")
    .replace(/([bcdfghklmnpqrstvx])\1+/g, "$1")
    .replace(/oo/g, "u")
    .replace(/ee/g, "i")
    .replace(/ea/g, "i")
    .replace(/ou/g, "ao")
    .replace(/ow/g, "ao")
    .replace(/ay\b/g, "ây")
    .replace(/([bcdfghklmnpqrstvx][aeiouy])e\b/g, "$1");

  out = out
    .replace(/^bl/, "bờ l")
    .replace(/^br/, "bờ r")
    .replace(/^cl/, "cờ l")
    .replace(/^cr/, "cờ r")
    .replace(/^dr/, "đờ r")
    .replace(/^fl/, "phờ l")
    .replace(/^fr/, "phờ r")
    .replace(/^gl/, "gờ l")
    .replace(/^gr/, "gờ r")
    .replace(/^pl/, "pờ l")
    .replace(/^pr/, "pờ r")
    .replace(/^sl/, "xờ l")
    .replace(/^sm/, "xờ m")
    .replace(/^sn/, "xờ n")
    .replace(/^sp/, "xờ p")
    .replace(/^st/, "xờ t")
    .replace(/^sc/, "xờ c")
    .replace(/^sk/, "xờ c");

  out = out
    .replace(/k\b/g, "c")
    .replace(/d\b/g, "t")
    .replace(/b\b/g, "p")
    .replace(/([^n])g\b/g, "$1c")
    .replace(/l\b/g, "ồ")
    .replace(/r\b/g, "ờ")
    .replace(/s\b/g, "t")
    .replace(/v\b/g, "vờ")
    .replace(/x\b/g, "xờ");

  if (!/[aeiouyà-ỹ]/u.test(out)) {
    return spellAcronymVietnamese(token);
  }
  return out;
}

/**
 * Normalizes general Vietnamese reading/coaching text for on-device WASM TTS:
 * - Preserves `\n` line breaks so titles, poetry lines, and dialogue turns pause naturally.
 * - Preserves `…` / `...` as natural ellipsis pause (never speaking "chỗ trống" in stories).
 * - Frames quoted target words (`“...”` / `"..."` / `'...'`) with gentle micro-pauses.
 * - Converts integers, decimals (`98,5`), percentages (`%`), dates (`12/5/2026`), and ratios
 *   (`1/3`) into natural Vietnamese words (`mốt`, `tư`, `lăm`, `linh`, `mười`/`mươi`).
 * - Converts ALL-CAPS Vietnamese titles ("KHU VƯỜN NHỎ CỦA BÉ NA") to natural case and
 *   maps common app/Latin tokens (`ViRead` -> `Vi Rít`) so eSpeak-NG never speaks English.
 */
export function normalizeVietnameseSpeechForWasmTts(rawText: string): string {
  let s = rawText.normalize("NFC").replace(/\r\n?/g, "\n");
  s = s.replace(/[^\S\n]+/g, " ");
  s = s
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!s) return "";

  const choiceMap: Record<string, string> = {
    A: "a",
    B: "bê",
    C: "xê",
    D: "đê",
  };
  s = s.replace(
    /(?:^|(?<=[^\p{L}\p{N}]))(Đáp án|đáp án|Câu|câu|Phương án|phương án)\s+([ABCD])\s*[:.\-–—]\s*/gu,
    (_m, label: string, letter: string) =>
      `${label} ${choiceMap[letter] ?? letter.toLowerCase()}, `,
  );
  s = s.replace(
    /^([ABCD])\s*[:.\-–—]\s*/gu,
    (_m, letter: string) => `${choiceMap[letter] ?? letter.toLowerCase()}, `,
  );

  // Vietnamese dates DD/MM/YYYY and DD/MM -> natural Vietnamese words
  s = s.replace(
    /(?:^|(?<=[^\p{L}\p{N}]))(ngày|mùng)\s+(\d{1,2})\s*[/\-]\s*(\d{1,2})\s*[/\-]\s*((?:19|20)\d{2})(?=$|[^\p{L}\p{N}])/giu,
    (full, prefix: string, d: string, mo: string, y: string) => {
      const day = Number(d);
      const month = Number(mo);
      const year = Number(y);
      if (day < 1 || day > 31 || month < 1 || month > 12) return full;
      return `${prefix} ${numberToVietnameseWords(day)} tháng ${numberToVietnameseWords(month)} năm ${numberToVietnameseWords(year)}`;
    },
  );
  s = s.replace(
    /(?:^|(?<=[^\p{L}\p{N}]))(\d{1,2})\s*[/\-]\s*(\d{1,2})\s*[/\-]\s*((?:19|20)\d{2})(?=$|[^\p{L}\p{N}])/gu,
    (full, d: string, mo: string, y: string) => {
      const day = Number(d);
      const month = Number(mo);
      const year = Number(y);
      if (day < 1 || day > 31 || month < 1 || month > 12) return full;
      return `ngày ${numberToVietnameseWords(day)} tháng ${numberToVietnameseWords(month)} năm ${numberToVietnameseWords(year)}`;
    },
  );
  s = s.replace(
    /(?:^|(?<=[^\p{L}\p{N}]))(ngày|mùng)\s+(\d{1,2})\s*[/\-]\s*(\d{1,2})(?=$|[^\p{L}\p{N}])/giu,
    (full, prefix: string, d: string, mo: string) => {
      const day = Number(d);
      const month = Number(mo);
      if (day < 1 || day > 31 || month < 1 || month > 12) return full;
      return `${prefix} ${numberToVietnameseWords(day)} tháng ${numberToVietnameseWords(month)}`;
    },
  );

  // Progress fractions ("Câu 1/3", "Trang 2/5") -> "... một trên ba"
  s = s.replace(
    /(?:^|(?<=[^\p{L}\p{N}]))(Câu|câu|Bài|bài|Trang|trang|Phần|phần|Màn|màn|Vòng|vòng|Bước|bước)\s+(\d{1,4})\s*\/\s*(\d{1,4})(?=$|[^\p{L}\p{N}])/gu,
    (_m, label: string, num: string, den: string) => {
      const n = Number(num);
      const d = Number(den);
      if (d === 0) return `${label} ${num}/${den}`;
      return `${label} ${numberToVietnameseWords(n)} trên ${numberToVietnameseWords(d)}`;
    },
  );

  // Percentages: consume every fractional digit before expanding the quantity.
  s = s.replace(
    /(?<!\d)(\d{1,3}(?:\.\d{3})*|\d+)(?:[.,](\d+))?\s*%/gu,
    (_m, wholeRaw: string, fracRaw?: string) => {
      const wholeWords = numberToVietnameseWords(
        Number(wholeRaw.replace(/\./g, "")),
      );
      if (fracRaw) {
        return `${wholeWords} phẩy ${readDecimalDigitsVi(fracRaw)} phần trăm`;
      }
      return `${wholeWords} phần trăm`;
    },
  );

  // Bare fractions & ratios ("1/3", "3/4") -> "một phần ba", "ba phần tư"
  s = s.replace(
    /(?<!\d)(\d{1,4})\s*\/\s*(\d{1,4})(?!\d)/gu,
    (full, num, den) => {
      const n = Number(num);
      const d = Number(den);
      if (d === 0) return full;
      const denWord = d === 4 && n < 4 ? "tư" : numberToVietnameseWords(d);
      return `${numberToVietnameseWords(n)} phần ${denWord}`;
    },
  );

  // Year ranges ("2024-2025")
  s = s.replace(
    /\b((?:19|20)\d{2})\s*[-–—]\s*((?:19|20)\d{2})\b/gu,
    (_m, y1: string, y2: string) =>
      `${numberToVietnameseWords(Number(y1))} đến ${numberToVietnameseWords(Number(y2))}`,
  );

  // A grouped decimal must be consumed before the integer part is expanded.
  // Otherwise 1.234,56 becomes two separate spoken numbers without "phẩy".
  s = s.replace(
    /(?<![\d.])(\d{1,3}(?:\.\d{3}){1,3}),(\d{1,4})(?!\d)/gu,
    (_m, whole: string, frac: string) =>
      `${numberToVietnameseWords(Number(whole.replace(/\./g, "")))} phẩy ${readDecimalDigitsVi(frac)}`,
  );

  // Formatted thousands ("1.500", "25.000")
  s = s.replace(/(?<!\d)(\d{1,3}(?:\.\d{3})+)(?!\d|\.)/gu, (_m, raw: string) =>
    numberToVietnameseWords(Number(raw.replace(/\./g, ""))),
  );

  // Decimals ("98,5", "3.14")
  s = s.replace(
    /(?<!\d)(\d{1,9}),(\d{1,4})(?!\d)/gu,
    (_m, whole: string, frac: string) =>
      `${numberToVietnameseWords(Number(whole))} phẩy ${readDecimalDigitsVi(frac)}`,
  );
  s = s.replace(
    /(?<![\d.])(\d{1,6})\.(\d{1,2})(?![\d.])/gu,
    (_m, whole: string, frac: string) =>
      `${numberToVietnameseWords(Number(whole))} phẩy ${readDecimalDigitsVi(frac)}`,
  );

  // Ordinals ("thứ 1", "thứ 4")
  s = s.replace(
    /(?:^|(?<=[^\p{L}\p{N}]))(thứ|hạng)\s+(1|4)(?=$|[^\p{L}\p{N}])/giu,
    (_m, prefix: string, digit: string) =>
      `${prefix} ${digit === "1" ? "nhất" : "tư"}`,
  );

  // Remaining standalone integers ("Lớp 2", "15", "21", "24", "105")
  s = s.replace(/(?<![\p{L}\p{N}])\d+(?![\p{L}\p{N}])/gu, (raw: string) => {
    if (raw.length > 9 || (raw.startsWith("0") && raw.length >= 3)) {
      return Array.from(raw)
        .map((ch) => VIET_DIGITS[Number(ch)] ?? ch)
        .join(" ");
    }
    return numberToVietnameseWords(Number(raw));
  });

  // Normalize ASCII 3-dots to single ellipsis character for narrative prosody pause (never "chỗ trống")
  s = s.replace(/\.{3,}/g, "…");
  s = s.replace(/\s*(?:→|=>|->|·)\s*/g, ", ");

  // Gentle micro-pause framing around quoted target words (“...”, "...", '...', ‘...’)
  const frameQuotedSegment = (_full: string, inner: string): string => {
    const trimmed = inner.trim();
    if (!trimmed) return "";
    if (/^[.…]+$/u.test(trimmed)) return trimmed;
    const isShortTarget =
      !/[.!?…]$/u.test(trimmed) && trimmed.split(/\s+/u).length <= 5;
    return isShortTarget ? `, ${trimmed}, ` : `, ${trimmed} `;
  };
  s = s.replace(/[“"]([^”"\n]+?)[”"]/gu, frameQuotedSegment);
  s = s.replace(
    /(?:^|(?<=[\s(\[—–,;:\n]))['‘]([^'’\n]+?)['’](?=$|[\s.,!?;:…)\]—–\n])/gu,
    frameQuotedSegment,
  );
  s = s
    .replace(/([.!?:;…—–\n])[^\S\n]*,/gu, "$1")
    .replace(/,[^\S\n]*([.!?:;…—–,])/gu, "$1")
    .replace(/^,\s*/g, "");

  // Convert ALL-CAPS Vietnamese words, known app tokens (ViRead -> Vi Rít), and non-Vietnamese tokens
  s = s.replace(/\p{L}{2,}/gu, (token, offset: number, full: string) => {
    const upper = token.toUpperCase();
    const lower = token.toLowerCase();
    const isAllCaps = token === upper && token !== lower;

    if (isAllCaps) {
      if (upper in KNOWN_VIET_WORD_ABBREVS) {
        return KNOWN_VIET_WORD_ABBREVS[upper];
      }
      if (KNOWN_ACRONYMS.has(upper)) {
        return spellAcronymVietnamese(upper);
      }
    }

    if (lower in KNOWN_VIET_PHONETIC_TOKENS) {
      return KNOWN_VIET_PHONETIC_TOKENS[lower];
    }

    const before = full.slice(0, offset).replace(/["“'‘(\s]+$/gu, "");
    const gap = full.slice(before.length, offset);
    const isStart =
      !before || gap.includes("\n") || /[.!?:;…\n]$/u.test(before);

    if (isAllCaps) {
      if (isLikelyVietnameseSyllable(token)) {
        return isStart ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
      }
      if (token.length <= 4 && /^[A-Z]+$/.test(token)) {
        return spellAcronymVietnamese(token);
      }
      return transliterateForeignLatinToken(token);
    }

    if (!VIET_DIACRITIC_RE.test(token) && !isLikelyVietnameseSyllable(token)) {
      if (/[a-z][A-Z]/.test(token)) {
        return token
          .replace(/([a-z])([A-Z])/g, "$1 $2")
          .split(/\s+/)
          .map((part) => {
            const partLower = part.toLowerCase();
            if (partLower in KNOWN_VIET_PHONETIC_TOKENS) {
              return KNOWN_VIET_PHONETIC_TOKENS[partLower];
            }
            if (isLikelyVietnameseSyllable(part)) return part;
            return transliterateForeignLatinToken(part);
          })
          .join(" ");
      }
      return transliterateForeignLatinToken(token);
    }

    return token;
  });

  s = s
    .replace(/[^\S\n]+,/g, ",")
    .replace(/,(?:[^\S\n]*,)+/g, ",")
    .replace(/([.!?:;…—–\n])[^\S\n]*,/gu, "$1")
    .replace(/,[^\S\n]*([.!?:;…—–])/gu, "$1")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/^,\s*/g, "")
    .replace(/,\s*$/g, "")
    .trim();
  return s || rawText.trim();
}

export function normalizePhonicsSpeechTextForTts(rawText: string): string {
  const cleaned = rawText
    .normalize("NFC")
    .replace(/\s*(?:→|=>|->|·|—|\+)\s*/g, ", ")
    .replace(/\s*[,;]+\s*[,;]+\s*/g, ", ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || rawText.trim();
}

export function detectBrowserWasmTtsSupport(): BrowserWasmTtsCapabilities {
  const hasWindow = typeof window !== "undefined";
  const worker = typeof Worker === "function";
  const wasm = typeof WebAssembly === "object" && WebAssembly !== null;
  let simd = false;
  if (wasm && typeof WebAssembly.validate === "function") {
    try {
      simd = WebAssembly.validate(WASM_SIMD_PROBE);
    } catch {
      simd = false;
    }
  }
  const indexedDb = typeof indexedDB !== "undefined";
  const subtleCrypto = Boolean(globalThis.crypto?.subtle?.digest);

  return {
    supported: Boolean(hasWindow && worker && wasm && subtleCrypto),
    worker,
    wasm,
    simd,
    indexedDb,
    subtleCrypto,
  };
}

export async function getWasmTtsCacheStatus(
  gender: VoiceGender = "female",
): Promise<WasmTtsCacheStatus> {
  const caps = detectBrowserWasmTtsSupport();
  const totalBytes = EXPECTED_MODEL_BYTES[gender] + ESPEAK_EXPECTED_BYTES;
  if (!caps.supported || !caps.indexedDb) {
    return { ready: false, gender, cachedBytes: 0, totalBytes };
  }

  return await new Promise<WasmTtsCacheStatus>((resolve) => {
    let settled = false;
    let db: IDBDatabase | null = null;
    const finish = (status: WasmTtsCacheStatus) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        db?.close();
      } catch {
        // Ignore close errors
      }
      resolve(status);
    };
    const timer = setTimeout(
      () => finish({ ready: false, gender, cachedBytes: 0, totalBytes }),
      WASM_IDB_TIMEOUT_MS,
    );

    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const database = req.result;
        if (!database.objectStoreNames.contains(IDB_STORE)) {
          database.createObjectStore(IDB_STORE, { keyPath: "key" });
        }
      };
      req.onerror = () =>
        finish({ ready: false, gender, cachedBytes: 0, totalBytes });
      req.onsuccess = () => {
        db = req.result;
        try {
          const tx = db.transaction(IDB_STORE, "readonly");
          const store = tx.objectStore(IDB_STORE);
          const modelVersion = SHERPA_WASM_TTS_MODEL_IDS[gender];
          const modelManifestReq = store.get(`${modelVersion}/__manifest__`);
          const espeakManifestReq = store.get(
            "espeak-ng-data-vi-v1/__manifest__",
          );
          let modelManifestOk = false;
          let espeakManifestOk = false;
          let remaining = 2;
          const maybeFinish = () => {
            remaining -= 1;
            if (remaining > 0) return;
            const ready = modelManifestOk && espeakManifestOk;
            if (ready) {
              finish({
                ready: true,
                gender,
                cachedBytes: totalBytes,
                totalBytes,
              });
              return;
            }
            // Fallback check for individual entries
            const checks = MODEL_MANIFEST_KEYS[gender].map(
              (k) =>
                new Promise<number>((res) => {
                  const r = store.get(k);
                  r.onsuccess = () => {
                    const val = r.result as
                      | { byteLength?: number; verifiedSha256?: string }
                      | undefined;
                    res(
                      val?.verifiedSha256 && typeof val.byteLength === "number"
                        ? val.byteLength
                        : 0,
                    );
                  };
                  r.onerror = () => res(0);
                }),
            );
            void Promise.all(checks).then((sizes) => {
              const cachedBytes = sizes.reduce((sum, n) => sum + n, 0);
              finish({
                ready: cachedBytes >= EXPECTED_MODEL_BYTES[gender],
                gender,
                cachedBytes,
                totalBytes,
              });
            });
          };
          modelManifestReq.onsuccess = () => {
            const m = modelManifestReq.result as
              { files?: Record<string, { verified?: boolean }> } | undefined;
            modelManifestOk = Boolean(
              m?.files?.["model.onnx"]?.verified &&
              m?.files?.["tokens.txt"]?.verified,
            );
            maybeFinish();
          };
          modelManifestReq.onerror = maybeFinish;
          espeakManifestReq.onsuccess = () => {
            const m = espeakManifestReq.result as
              { files?: Record<string, { verified?: boolean }> } | undefined;
            espeakManifestOk = Boolean(
              m?.files?.phontab?.verified && m?.files?.vi_dict?.verified,
            );
            maybeFinish();
          };
          espeakManifestReq.onerror = maybeFinish;
          tx.onerror = () =>
            finish({ ready: false, gender, cachedBytes: 0, totalBytes });
          tx.onabort = () =>
            finish({ ready: false, gender, cachedBytes: 0, totalBytes });
        } catch {
          finish({ ready: false, gender, cachedBytes: 0, totalBytes });
        }
      };
    } catch {
      finish({ ready: false, gender, cachedBytes: 0, totalBytes });
    }
  });
}

function raceWithSignalAndTimeout<T>(
  promise: Promise<T>,
  options: { signal?: AbortSignal; timeoutMs?: number },
): Promise<T> {
  if (options.signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  const hasTimeout =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0;
  if (!options.signal && !hasTimeout) {
    return promise;
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (hasTimeout) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("WASM TTS operation timed out"));
      }, options.timeoutMs);
    }
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

interface PendingTtsJob {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  readonly resetTimer?: () => void;
  readonly onPhonicsStep?: (step: BrowserWasmPhonicsStepEvent) => void;
  readonly cleanup?: () => void;
}

interface ActivePhonicsWarmup {
  readonly id: string;
  readonly key: string;
  readonly promise: Promise<void>;
  readonly cancel: () => void;
}

export class BrowserWasmTtsClient {
  private worker: Worker | null = null;
  private readonly readyGenders = new Set<VoiceGender>();
  private readonly pendingInits = new Map<VoiceGender, Promise<void>>();
  private reqCounter = 0;
  private readonly pending = new Map<string, PendingTtsJob>();
  private activeWarmup: ActivePhonicsWarmup | null = null;
  private readonly completedWarmupKeys = new Set<string>();
  private readonly progressListeners = new Set<
    (event: WasmTtsProgressEvent) => void
  >();

  isReady(gender?: VoiceGender): boolean {
    if (!this.worker || this.readyGenders.size === 0) return false;
    if (gender) return this.readyGenders.has(gender);
    return true;
  }

  isInitializing(gender: VoiceGender): boolean {
    return this.pendingInits.has(gender) && !this.isReady(gender);
  }

  private cancelActiveWarmup(): void {
    const active = this.activeWarmup;
    if (!active) return;
    this.activeWarmup = null;
    active.cancel();
  }

  private syncReadyGenders(
    rawReadyGenders?: readonly VoiceGender[],
    fallbackGender?: VoiceGender,
  ): void {
    if (Array.isArray(rawReadyGenders) && rawReadyGenders.length > 0) {
      this.readyGenders.clear();
      for (const g of rawReadyGenders) {
        if (g === "male" || g === "female") {
          this.readyGenders.add(g);
        }
      }
      return;
    }
    if (fallbackGender === "male" || fallbackGender === "female") {
      this.readyGenders.add(fallbackGender);
    }
  }

  subscribeProgress(
    listener: (event: WasmTtsProgressEvent) => void,
  ): () => void {
    this.progressListeners.add(listener);
    return () => {
      this.progressListeners.delete(listener);
    };
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const caps = detectBrowserWasmTtsSupport();
    if (!caps.supported) {
      throw new Error("Browser WASM TTS is not supported on this device");
    }
    const worker = new Worker("/workers/sherpa-tts-worker.js?v=5");
    worker.onmessage = (event: MessageEvent) => {
      const msg = event.data as {
        type?: string;
        id?: string;
        gender?: VoiceGender;
        readyGenders?: readonly VoiceGender[];
        stage?: string;
        file?: string;
        index?: number;
        total?: number;
        sampleRate?: number;
        durationSeconds?: number;
        unitStarts?: number[];
        synthMs?: number;
        stepTimings?: readonly PhonicsStepTiming[];
        stepIndex?: number;
        sequenceIndex?: number;
        totalSteps?: number;
        pauseAfterMs?: number;
        warmedCount?: number;
        completed?: boolean;
        wavBuffer?: ArrayBuffer;
        message?: string;
      };
      if (!msg) return;
      if (
        msg.type === "evicted" &&
        (msg.gender === "female" || msg.gender === "male")
      ) {
        this.readyGenders.delete(msg.gender);
        return;
      }
      if (msg.type === "progress") {
        const progressEvent: WasmTtsProgressEvent = {
          stage: msg.stage ?? "loading-tts-model",
          gender: msg.gender,
          file: msg.file,
          index: msg.index,
          total: msg.total,
        };
        for (const listener of this.progressListeners) {
          try {
            listener(progressEvent);
          } catch {
            // Ignore listener errors
          }
        }
        return;
      }
      if (!msg.id) return;
      const job = this.pending.get(msg.id);
      if (!job) return;
      if (msg.type === "phonics_step") {
        job.resetTimer?.();
        const resolvedGender: VoiceGender =
          msg.gender === "male" ? "male" : "female";
        this.syncReadyGenders(msg.readyGenders, resolvedGender);
        if (msg.wavBuffer && job.onPhonicsStep) {
          try {
            job.onPhonicsStep({
              stepIndex:
                typeof msg.stepIndex === "number"
                  ? msg.stepIndex
                  : (msg.sequenceIndex ?? 0),
              sequenceIndex:
                typeof msg.sequenceIndex === "number" ? msg.sequenceIndex : 0,
              totalSteps:
                typeof msg.totalSteps === "number" ? msg.totalSteps : 0,
              wavBuffer: msg.wavBuffer,
              sampleRate: msg.sampleRate ?? 22050,
              durationSeconds: msg.durationSeconds ?? 0,
              pauseAfterMs:
                typeof msg.pauseAfterMs === "number" ? msg.pauseAfterMs : 380,
              unitStarts: msg.unitStarts,
              synthMs: msg.synthMs ?? 0,
              gender: resolvedGender,
            });
          } catch {
            // Ignore consumer callback errors so worker stream stays healthy
          }
        }
        return;
      }
      this.pending.delete(msg.id);
      clearTimeout(job.timer);
      job.cleanup?.();
      if (msg.type === "error") {
        job.reject(new Error(msg.message ?? "WASM TTS failed"));
      } else if (msg.type === "phonics_stream_done") {
        this.syncReadyGenders(msg.readyGenders, msg.gender);
        job.resolve(undefined);
      } else if (msg.type === "phonics_result" && msg.wavBuffer) {
        const resolvedGender: VoiceGender =
          msg.gender === "male" ? "male" : "female";
        this.syncReadyGenders(msg.readyGenders, resolvedGender);
        job.resolve({
          wavBuffer: msg.wavBuffer,
          sampleRate: msg.sampleRate ?? 22050,
          durationSeconds: msg.durationSeconds ?? 0,
          gender: resolvedGender,
          synthMs: msg.synthMs ?? 0,
          stepTimings: Array.isArray(msg.stepTimings) ? msg.stepTimings : [],
        } satisfies BrowserWasmPhonicsResult);
      } else if (msg.type === "result" && msg.wavBuffer) {
        const resolvedGender: VoiceGender =
          msg.gender === "male" ? "male" : "female";
        this.syncReadyGenders(msg.readyGenders, resolvedGender);
        job.resolve({
          wavBuffer: msg.wavBuffer,
          sampleRate: msg.sampleRate ?? 22050,
          durationSeconds: msg.durationSeconds ?? 0,
          gender: resolvedGender,
          synthMs: msg.synthMs ?? 0,
        } satisfies BrowserWasmSynthesizeResult);
      } else {
        if (msg.type === "ready") {
          this.syncReadyGenders(msg.readyGenders, msg.gender);
        }
        job.resolve(msg);
      }
    };
    worker.onerror = (err) => {
      const failure = new Error(err.message || "WASM TTS worker crashed");
      try {
        worker.terminate();
      } catch {
        // Ignore
      }
      if (this.worker === worker) {
        this.worker = null;
      }
      this.readyGenders.clear();
      this.pendingInits.clear();
      this.activeWarmup = null;
      this.completedWarmupKeys.clear();
      this.failAllPending(failure);
    };
    this.worker = worker;
    return worker;
  }

  private failAllPending(error: unknown): void {
    for (const [id, job] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(job.timer);
      job.cleanup?.();
      job.reject(error);
    }
  }

  private postRequest<T>(
    payload: Record<string, unknown>,
    timeoutMs = 20_000,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }
    const worker = this.ensureWorker();
    const id = `wasm_tts_${++this.reqCounter}`;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        clearTimeout(timer);
        try {
          worker.postMessage({ type: "cancel", id });
        } catch {
          // Ignore
        }
        reject(new DOMException("Aborted", "AbortError"));
      };
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        try {
          worker.postMessage({ type: "cancel", id });
        } catch {
          // Ignore
        }
        reject(new Error("WASM TTS request timed out"));
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      });
      worker.postMessage({ ...payload, id });
    });
  }

  async init(
    options: {
      gender?: VoiceGender;
      signal?: AbortSignal;
      timeoutMs?: number;
      onProgress?: (event: WasmTtsProgressEvent) => void;
    } = {},
  ): Promise<void> {
    const gender: VoiceGender = options.gender === "male" ? "male" : "female";
    const unsubscribe = options.onProgress
      ? this.subscribeProgress(options.onProgress)
      : null;
    try {
      if (this.readyGenders.has(gender) && this.worker) {
        return;
      }

      let initPromise = this.pendingInits.get(gender);
      if (!initPromise) {
        const req = this.postRequest<unknown>({ type: "init", gender }, 90_000)
          .then((res) => {
            if (this.worker) {
              const readyList = (
                res as { readyGenders?: readonly VoiceGender[] } | undefined
              )?.readyGenders;
              this.syncReadyGenders(readyList, gender);
            }
          })
          .catch((err) => {
            this.readyGenders.delete(gender);
            throw err;
          })
          .finally(() => {
            if (this.pendingInits.get(gender) === req) {
              this.pendingInits.delete(gender);
            }
          });
        initPromise = req;
        this.pendingInits.set(gender, req);
      }

      await raceWithSignalAndTimeout(initPromise, {
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      });
    } finally {
      unsubscribe?.();
    }
  }

  async synthesize(
    text: string,
    options: {
      gender?: VoiceGender;
      region?: VoiceRegion;
      speed?: number;
      wordSample?: boolean;
      priority?: "high" | "low";
      signal?: AbortSignal;
      timeoutMs?: number;
      initTimeoutMs?: number;
      onProgress?: (event: WasmTtsProgressEvent) => void;
    } = {},
  ): Promise<BrowserWasmSynthesizeResult> {
    const priority = options.priority ?? "high";
    if (priority !== "low") {
      this.cancelActiveWarmup();
    }
    const gender: VoiceGender = options.gender === "male" ? "male" : "female";
    const synthTimeoutMs = options.timeoutMs ?? 20_000;
    const initTimeoutMs =
      options.initTimeoutMs ?? Math.max(synthTimeoutMs, 60_000);

    await this.init({
      gender,
      signal: options.signal,
      timeoutMs: initTimeoutMs,
      onProgress: options.onProgress,
    });
    if (priority !== "low") {
      this.cancelActiveWarmup();
    }

    const normalizedText = options.wordSample
      ? normalizePhonicsSpeechTextForTts(text)
      : normalizeVietnameseSpeechForWasmTts(text);
    return this.postRequest<BrowserWasmSynthesizeResult>(
      {
        type: "synthesize",
        text: normalizedText,
        gender,
        region: options.region ?? "north",
        speed: options.speed ?? 1.0,
        wordSample: Boolean(options.wordSample),
        priority,
      },
      synthTimeoutMs,
      options.signal,
    );
  }

  async synthesizePhonics(
    steps: readonly {
      readonly index: number;
      readonly kind?: string;
      readonly spokenText: string;
      readonly pauseAfterMs: number;
    }[],
    options: {
      unitCacheScope?: string | null;
      gender?: VoiceGender;
      region?: VoiceRegion;
      speed?: number;
      signal?: AbortSignal;
      timeoutMs?: number;
      initTimeoutMs?: number;
      onProgress?: (event: WasmTtsProgressEvent) => void;
    } = {},
  ): Promise<BrowserWasmPhonicsResult> {
    this.cancelActiveWarmup();
    const gender: VoiceGender = options.gender === "male" ? "male" : "female";
    const synthTimeoutMs = options.timeoutMs ?? 25_000;
    const initTimeoutMs =
      options.initTimeoutMs ?? Math.max(synthTimeoutMs, 60_000);

    await this.init({
      gender,
      signal: options.signal,
      timeoutMs: initTimeoutMs,
      onProgress: options.onProgress,
    });
    this.cancelActiveWarmup();

    const normalizedSteps = steps.map((step, idx) => ({
      index: typeof step.index === "number" ? step.index : idx,
      kind: step.kind ?? "step",
      spokenText: normalizePhonicsSpeechTextForTts(step.spokenText),
      pauseAfterMs: step.pauseAfterMs,
    }));

    return this.postRequest<BrowserWasmPhonicsResult>(
      {
        type: "synthesize_phonics",
        unitCacheScope: options.unitCacheScope ?? null,
        steps: normalizedSteps,
        gender,
        region: options.region ?? "north",
        speed: options.speed ?? 1.0,
      },
      synthTimeoutMs,
      options.signal,
    );
  }

  async synthesizePhonicsStream(
    steps: readonly {
      readonly index: number;
      readonly kind?: string;
      readonly spokenText: string;
      readonly pauseAfterMs: number;
    }[],
    options: {
      unitCacheScope?: string | null;
      gender?: VoiceGender;
      region?: VoiceRegion;
      speed?: number;
      signal?: AbortSignal;
      stepTimeoutMs?: number;
      initTimeoutMs?: number;
      priority?: "high" | "low";
      onStepReady: (step: BrowserWasmPhonicsStepEvent) => void;
      onProgress?: (event: WasmTtsProgressEvent) => void;
    },
  ): Promise<void> {
    if (options.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const gender: VoiceGender = options.gender === "male" ? "male" : "female";
    const priority: "high" | "low" =
      options.priority === "low" ? "low" : "high";
    const stepTimeoutMs = options.stepTimeoutMs ?? 15_000;
    const initTimeoutMs =
      options.initTimeoutMs ?? Math.max(stepTimeoutMs, 60_000);

    // Khi bé bấm nghe đánh vần, nhường tài nguyên đang
    // dùng để chuẩn bị âm thanh nền cho yêu cầu phát ngay.
    if (priority !== "low") {
      this.cancelActiveWarmup();
    }

    await this.init({
      gender,
      signal: options.signal,
      timeoutMs: initTimeoutMs,
      onProgress: options.onProgress,
    });

    if (options.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (priority !== "low") {
      this.cancelActiveWarmup();
    }

    const normalizedSteps = steps.map((step, idx) => ({
      index: typeof step.index === "number" ? step.index : idx,
      kind: step.kind ?? "step",
      spokenText: normalizePhonicsSpeechTextForTts(step.spokenText),
      pauseAfterMs: step.pauseAfterMs,
    }));

    const worker = this.ensureWorker();
    const id = `wasm_tts_${++this.reqCounter}`;
    const signal = options.signal;

    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const activeJob = this.pending.get(id);
        if (!activeJob) return;
        this.pending.delete(id);
        clearTimeout(activeJob.timer);
        try {
          worker.postMessage({ type: "cancel", id });
        } catch {
          // Ignore
        }
        reject(new DOMException("Aborted", "AbortError"));
      };

      const scheduleStepTimer = (): ReturnType<typeof setTimeout> =>
        setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          signal?.removeEventListener("abort", onAbort);
          try {
            worker.postMessage({ type: "cancel", id });
          } catch {
            // Ignore
          }
          reject(new Error("WASM TTS phonics step timed out"));
        }, stepTimeoutMs);

      const job: PendingTtsJob = {
        resolve: () => resolve(),
        reject,
        timer: scheduleStepTimer(),
        resetTimer: () => {
          clearTimeout(job.timer);
          job.timer = scheduleStepTimer();
        },
        onPhonicsStep: options.onStepReady,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, job);
      worker.postMessage({
        type: "synthesize_phonics_stream",
        unitCacheScope: options.unitCacheScope ?? null,
        id,
        steps: normalizedSteps,
        gender,
        region: options.region ?? "north",
        speed: options.speed ?? 1.0,
        priority,
      });
    });
  }

  async warmPhonicsUnits(
    units: readonly string[] = DEFAULT_VIETNAMESE_PHONICS_WARMUP_UNITS,
    options: {
      gender?: VoiceGender;
      region?: VoiceRegion;
      speed?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<void> {
    if (options.signal?.aborted) {
      return;
    }
    const gender: VoiceGender = options.gender === "male" ? "male" : "female";
    if (!this.isReady(gender) || !this.worker) {
      return;
    }
    const normalizedUnits = Array.from(
      new Set(
        units
          .map((u) =>
            String(u || "")
              .normalize("NFC")
              .trim(),
          )
          .filter(Boolean),
      ),
    );
    if (normalizedUnits.length === 0) {
      return;
    }
    const region: VoiceRegion = options.region ?? "north";
    const speedRaw = Number(options.speed);
    const speed =
      Number.isFinite(speedRaw) && speedRaw >= 0.65 && speedRaw <= 1.5
        ? speedRaw
        : 1.0;
    const key = `${gender}|${region}|${speed.toFixed(2)}|${normalizedUnits.join(",")}`;
    if (this.completedWarmupKeys.has(key)) {
      return;
    }
    if (this.activeWarmup) {
      if (this.activeWarmup.key === key) {
        return this.activeWarmup.promise;
      }
      this.cancelActiveWarmup();
    }

    const worker = this.worker;
    const id = `wasm_tts_${++this.reqCounter}`;
    const signal = options.signal;

    let cancelWarmup = () => {};
    const promise = new Promise<void>((resolve) => {
      let settled = false;
      const finish = (completed: boolean) => {
        if (settled) return;
        settled = true;
        if (this.activeWarmup?.id === id) {
          this.activeWarmup = null;
        }
        if (completed) {
          this.completedWarmupKeys.add(key);
        }
        resolve();
      };

      const cancelNow = () => {
        const activeJob = this.pending.get(id);
        if (activeJob) {
          this.pending.delete(id);
          clearTimeout(activeJob.timer);
          activeJob.cleanup?.();
        }
        try {
          worker.postMessage({ type: "cancel", id });
        } catch {
          // Ignore
        }
        finish(false);
      };
      cancelWarmup = cancelNow;

      const onAbort = () => cancelNow();
      const timer = setTimeout(() => cancelNow(), 120_000);
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        resolve: (res) => {
          const rec = res as { completed?: boolean } | undefined;
          finish(rec?.completed !== false);
        },
        reject: () => finish(false),
        timer,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      });

      try {
        worker.postMessage({
          type: "warm_phonics_units",
          id,
          units: normalizedUnits,
          gender,
          region,
          speed,
        });
      } catch {
        cancelNow();
      }
    });

    this.activeWarmup = {
      id,
      key,
      promise,
      cancel: cancelWarmup,
    };

    return promise;
  }

  dispose(): void {
    const worker = this.worker;
    this.worker = null;
    this.readyGenders.clear();
    this.pendingInits.clear();
    this.activeWarmup = null;
    this.completedWarmupKeys.clear();
    this.failAllPending(new DOMException("Disposed", "AbortError"));
    if (worker) {
      try {
        worker.postMessage({ type: "dispose", id: "dispose" });
      } catch {
        // Ignore
      }
      worker.terminate();
    }
  }
}

let sharedTtsClient: BrowserWasmTtsClient | null = null;

export function isDeviceVoiceInitializing(gender: VoiceGender): boolean {
  return sharedTtsClient?.isInitializing(gender) ?? false;
}

export function getBrowserWasmTtsClient(): BrowserWasmTtsClient {
  if (!sharedTtsClient) {
    sharedTtsClient = new BrowserWasmTtsClient();
  }
  return sharedTtsClient;
}

export function resetBrowserWasmTtsForTests(): void {
  if (sharedTtsClient) {
    sharedTtsClient.dispose();
    sharedTtsClient = null;
  }
}
