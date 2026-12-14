/**
 * Voice answer & command resolver for hands-free comprehension questions.
 *
 * STRICT ANSWER-KEY ISOLATION:
 * Only ever receives `(transcript, visibleChoices)`. It NEVER knows which choice
 * is the correct answer; grading happens purely on the server after selection.
 */

import { tokenizeVietnameseText } from "@/lib/reading/vietnamese-text";
import type { ComprehensionChoiceUI } from "@/types/reading";

export type ComprehensionVoiceMatch =
  | {
      readonly type: "CHOICE";
      readonly choice: ComprehensionChoiceUI;
      readonly matchedBy:
        "letter" | "ordinal" | "content" | "letter_and_content";
    }
  | { readonly type: "REPLAY" }
  | { readonly type: "STOP" }
  | { readonly type: "NONE" };

export type ComprehensionVoiceAnalysis =
  | ComprehensionVoiceMatch
  | {
      readonly type: "CONFLICT";
      readonly letterChoice: ComprehensionChoiceUI;
      readonly contentChoice: ComprehensionChoiceUI;
      readonly clarificationPrompt: string;
    }
  | {
      readonly type: "AMBIGUOUS";
      readonly candidates: readonly ComprehensionChoiceUI[];
      readonly clarificationPrompt: string;
    }
  | {
      readonly type: "NEGATED";
      readonly clarificationPrompt: string;
    };

const PRIMARY_LETTER_ALIASES: readonly (readonly string[])[] = [
  // Index 0 -> A (IMPORTANT: NEVER include Vietnamese particles "à/á/ả/ã/ạ" here!)
  ["a", "ây"],
  // Index 1 -> B
  ["b", "bê", "bề"],
  // Index 2 -> C
  ["c", "xê", "cê", "sê"],
  // Index 3 -> D
  ["d", "đê", "dờ", "đờ"],
];

// GDPT 2018 letter-sound pronunciations and common English-like ASR spellings
// that resolve both bare and marked ONLY when absent from all visible options.
const CONTEXTUAL_PHONICS_LETTER_ALIASES: readonly (readonly string[])[] = [
  [],
  ["bờ", "bi", "pê"],
  ["cờ", "xi", "si", "xì", "sì", "see"],
  [],
];

// Common Vietnamese homophones / particles that must never match as a choice letter
// unless preceded by an explicit choice marker and absent from all visible options.
const HOMOPHONE_LETTER_ALIASES: readonly (readonly string[])[] = [
  ["à", "á", "ả", "ã", "ạ"],
  ["be"],
  ["xe", "se"],
  ["dê", "đề", "de"],
];

const SINGLE_TOKEN_EXPLICIT_MARKERS = new Set(["chọn", "câu", "chữ", "ý"]);

const CONTENT_CLASSIFIER_WORDS = new Set([
  "chiếc",
  "cái",
  "con",
  "quả",
  "trái",
  "quyển",
  "cuốn",
  "bông",
  "đóa",
  "cành",
  "lá",
  "cây",
  "viên",
  "ngôi",
  "bức",
  "tấm",
  "chú",
  "cô",
  "bác",
  "ông",
  "bà",
  "bạn",
  "người",
  "một",
  "các",
  "những",
]);

const ORDINAL_ALIASES: readonly (readonly string[])[] = [
  ["một", "1", "nhất", "đầu"],
  ["hai", "2", "nhì"],
  ["ba", "3"],
  ["bốn", "4", "tư"],
];

const CHOICE_MARKER_TOKENS = new Set([
  "đáp",
  "án",
  "câu",
  "chọn",
  "lựa",
  "phương",
  "chữ",
  "số",
  "thứ",
  "ý",
  "là",
]);

const FILLER_OR_POLITE_WORDS = new Set([
  "dạ",
  "vâng",
  "thưa",
  "ạ",
  "nhé",
  "nha",
  "ơi",
  "à",
  "ờ",
  "ừ",
  "ừm",
  "nhỉ",
  "ha",
  "hử",
  "cô",
  "thầy",
  "con",
  "bé",
  "em",
  "mình",
  "tớ",
  "cái",
  "cho",
  "với",
  "thôi",
  "của",
]);

const CHOICE_PREFIX_WORDS = new Set([
  ...CHOICE_MARKER_TOKENS,
  ...FILLER_OR_POLITE_WORDS,
]);

const REPLAY_PHRASES = [
  "đọc lại giúp con",
  "đọc lại giúp bé",
  "đọc lại giúp em",
  "đọc lại cho con",
  "đọc lại cho bé",
  "đọc lại cho em",
  "cô đọc lại giúp con",
  "thầy đọc lại giúp con",
  "cô đọc lại",
  "thầy đọc lại",
  "đọc lại",
  "nghe lại",
  "nhắc lại",
  "nói lại",
];

const STOP_PHRASES = [
  "dừng lại",
  "tạm dừng",
  "nghỉ một chút",
  "thôi không nghe",
  "tạm nghỉ",
];

const CORRECTION_PIVOTS: readonly string[] = [
  "à không",
  "ơ không",
  "ồ không",
  "à nhầm",
  "a nham",
  "nhầm rồi",
  "ý con là",
  "ý bé là",
  "ý em là",
  "đổi sang",
  "doi sang",
  "đổi lại",
  "doi lai",
  "sửa lại",
  "sua lai",
  "chọn lại",
  "mà là",
];

const INTERJECTION_CORRECTION_PIVOTS = new Set([
  "à không",
  "ơ không",
  "ồ không",
]);

const INTERJECTION_NEG_CONTINUATIONS = new Set([
  "phải",
  "chọn",
  "lấy",
  "đúng",
  "muốn",
  "thích",
  "cần",
  "định",
  "tính",
  "nghĩ",
  "bảo",
  "nói",
  "bấm",
  "tích",
  "nhấn",
  "gõ",
  "chắc",
  "biết",
  "hề",
  "hẳn",
  "đâu",
  "còn",
  "cho",
  "của",
  "thôi",
  "được",
  "nên",
  "thể",
  "thấy",
  "là",
]);

const PURE_FILLER_OR_PRONOUN_TOKENS = new Set([
  "con",
  "bé",
  "em",
  "mình",
  "tớ",
  "dạ",
  "vâng",
  "thưa",
  "ạ",
  "à",
  "ờ",
  "ừ",
  "ừm",
  "cô",
  "thầy",
  "ơi",
  "nhé",
  "nha",
]);

const SUBJECT_PRONOUN_TOKENS = new Set(["con", "bé", "em", "mình", "tớ"]);

const RETRACTED_PREVERBAL_AUXILIARIES = new Set([
  "có",
  "cũng",
  "vẫn",
  "lại",
  "chỉ",
  "cứ",
  "sẽ",
  "đang",
  "đã",
  "vừa",
  "mới",
  "thử",
  "sắp",
  "từng",
  "phải",
  "được",
  "bị",
  "nên",
  "rồi",
  "nữa",
  "hẳn",
  "hề",
  "muốn",
  "thích",
  "cần",
  "định",
  "tính",
  "co",
  "cung",
  "van",
  "lai",
  "chi",
  "cu",
  "se",
  "dang",
  "da",
  "vua",
  "moi",
  "thu",
  "sap",
  "tung",
  "phai",
  "duoc",
  "bi",
  "nen",
  "roi",
  "nua",
  "han",
  "he",
  "muon",
  "thich",
  "can",
  "dinh",
  "tinh",
]);

const RETRACTED_NEGATION_TOKENS = new Set([
  "không",
  "chẳng",
  "đừng",
  "chớ",
  "bỏ",
  "chưa",
  "đâu",
  "khong",
  "chang",
  "dung",
  "chua",
  "dau",
]);

const SAFE_FOLDED_NON_TARGET_TOKENS = new Set([
  "cau",
  "chon",
  "thu",
  "so",
  "y",
  "la",
  "ma",
  "con",
  "be",
  "em",
  "minh",
  "to",
  "co",
  "thay",
  "oi",
  "da",
  "vang",
  "thua",
  "nhe",
  "nha",
  "cua",
  "cho",
  "voi",
  "thoi",
  "cai",
  "a",
  "o",
  "u",
  "um",
  "nhi",
  "ha",
  "hu",
  "lua",
  "dap",
  "phuong",
]);

const ORDINAL_PHRASE_PAIRS: readonly (readonly string[])[] = [
  ["đầu", "tiên"],
  ["cuối", "cùng"],
  ["câu", "đầu"],
  ["câu", "cuối"],
  ["đáp", "án", "đầu"],
  ["đáp", "án", "cuối"],
  ["phương", "án", "đầu"],
  ["phương", "án", "cuối"],
  ["lựa", "chọn", "đầu"],
  ["lựa", "chọn", "cuối"],
  ["cái", "đầu"],
  ["cái", "cuối"],
  ["dau", "tien"],
  ["cuoi", "cung"],
  ["cau", "dau"],
  ["cau", "cuoi"],
  ["dap", "an", "dau"],
  ["dap", "an", "cuoi"],
  ["phuong", "an", "dau"],
  ["phuong", "an", "cuoi"],
  ["lua", "chon", "dau"],
  ["lua", "chon", "cuoi"],
  ["cai", "dau"],
  ["cai", "cuoi"],
];

const ORDINAL_MARKER_TOKENS = new Set([
  "câu",
  "chữ",
  "số",
  "thứ",
  "án",
  "ý",
  "chọn",
  "cái",
  "cau",
  "chu",
  "so",
  "thu",
  "y",
  "chon",
  "cai",
]);

const FOLDED_ORDINAL_ALIASES: readonly (readonly string[])[] =
  ORDINAL_ALIASES.map((group) => group.map(stripVietnameseDiacritics));

const CORRECTNESS_CLAIM_MARKERS: readonly (readonly string[])[] = [
  ["câu", "trả", "lời"],
  ["câu", "tra", "loi"],
  ["câu", "trả", "loi"],
  ["câu", "tra", "lời"],
  ["cau", "trả", "lời"],
  ["cau", "tra", "loi"],
  ["cau", "trả", "loi"],
  ["cau", "tra", "lời"],
  ["đáp", "án"],
  ["đáp", "an"],
  ["dap", "án"],
  ["dap", "an"],
  ["phương", "án"],
  ["phương", "an"],
  ["phuong", "án"],
  ["phuong", "an"],
  ["lựa", "chọn"],
  ["lựa", "chon"],
  ["lua", "chọn"],
  ["lua", "chon"],
  ["câu"],
  ["cau"],
  ["ý"],
  ["y"],
  ["chữ"],
  ["chu"],
  ["số"],
  ["so"],
  ["thứ"],
  ["thu"],
  ["bài"],
  ["bai"],
  ["mục"],
  ["muc"],
  ["phần"],
  ["phan"],
  ["ô"],
  ["o"],
  ["dòng"],
  ["dong"],
  ["hàng"],
  ["hang"],
  ["lời"],
  ["loi"],
];

const UNABSORBED_NEGATION_TOKEN_RE =
  /(?:^|\s)(?:không|khong|chẳng|chang|đừng|chưa|chớ|bỏ(?!\s+qua(?:\s|$)))(?:\s|$)/u;

const META_QUESTION_FRAGMENT_RE =
  /^(?:(?:cái|trong|ở|của|với)\s+)*(?:(?:câu|bài)\s+hỏi(?:\s+(?:này|đó|kia))?|ý\s+(?:con|bé|em)\s+hỏi(?:\s+(?:này|đó|kia))?)(?:\s+(?:cô|thầy|ạ|nhé|nha|ơi))*$/u;

const META_QUESTION_FOLDED_FRAGMENT_RE =
  /^(?:(?:cai|trong|o|cua|voi)\s+)*(?:(?:cau|bai)\s+hoi(?:\s+(?:nay|do|kia))?|y\s+(?:con|be|em)\s+hoi(?:\s+(?:nay|do|kia))?)(?:\s+(?:co|thay|a|nhe|nha|oi))*$/u;

const PURE_POLITE_PARTICLES = new Set(["ạ", "nhé", "nha", "ơi", "nhe", "oi"]);

const CORRECTNESS_CLAIM_TRAILING_PARTICLES = new Set([
  "ạ",
  "nhé",
  "nha",
  "ơi",
  "nhe",
  "oi",
  "rồi",
  "đấy",
  "đó",
  "cơ",
  "mà",
  "roi",
  "day",
  "do",
  "co",
  "ma",
]);

const TRAILING_CLAIM_FILLER_TOKENS = new Set([
  ...FILLER_OR_POLITE_WORDS,
  ...PURE_FILLER_OR_PRONOUN_TOKENS,
  ...CORRECTNESS_CLAIM_TRAILING_PARTICLES,
  "thôi",
  "thoi",
  "nữa",
  "nua",
  "đâu",
  "dau",
  "nhỉ",
  "nhi",
  "ha",
  "hử",
  "hu",
  "thay",
  "cai",
  "voi",
  "cua",
]);

function stripTrailingClaimParticles(
  tokens: readonly string[],
): readonly string[] {
  let coreLen = tokens.length;
  while (coreLen > 0 && TRAILING_CLAIM_FILLER_TOKENS.has(tokens[coreLen - 1])) {
    coreLen -= 1;
  }
  return tokens.slice(0, coreLen);
}

const INTERMEDIATE_CLAIM_MODIFIER_TOKENS = new Set([
  "này",
  "đó",
  "kia",
  "nay",
  "do",
  "đây",
  "day",
  "đấy",
  "da",
  "vang",
  "thua",
  "be",
  "minh",
  "to",
  "um",
  "con",
  "bé",
  "em",
  "mình",
  "tớ",
  "của",
  "cua",
  "cô",
  "co",
  "thầy",
  "thay",
  "dạ",
  "vâng",
  "thưa",
  "ạ",
  "à",
  "ờ",
  "ừ",
  "ừm",
  "cái",
  "cai",
  "cho",
  "với",
  "voi",
  "thôi",
  "thoi",
  "nhé",
  "nha",
  "ơi",
  "nhe",
  "oi",
  "rồi",
  "roi",
  "nhỉ",
  "nhi",
  "ha",
  "hử",
  "hu",
  "nữa",
  "nua",
  "đâu",
  "dau",
]);

function endsWithChoiceMarkerCorrectnessClaim(
  tokens: readonly string[],
  includeSai = false,
): number {
  const coreTokens = stripTrailingClaimParticles(tokens);
  const effectiveLen = coreTokens.length;
  if (effectiveLen < 2) return 0;
  const last = coreTokens[effectiveLen - 1];
  const isDung = last === "đúng" || last === "dung";
  const isSai = includeSai && last === "sai";
  if (!isDung && !isSai) return 0;
  let markerEnd = effectiveLen - 1;
  while (
    markerEnd > 0 &&
    INTERMEDIATE_CLAIM_MODIFIER_TOKENS.has(coreTokens[markerEnd - 1])
  ) {
    markerEnd -= 1;
  }
  for (
    let candidateEnd = effectiveLen - 1;
    candidateEnd >= markerEnd;
    candidateEnd -= 1
  ) {
    for (const marker of CORRECTNESS_CLAIM_MARKERS) {
      if (candidateEnd >= marker.length) {
        const start = candidateEnd - marker.length;
        const matches = marker.every((m, idx) => coreTokens[start + idx] === m);
        if (matches) {
          return tokens.length - start;
        }
      }
    }
  }
  return 0;
}

const TRUE_FALSE_CHOICE_MARKER_TOKENS = new Set([
  "đáp",
  "án",
  "câu",
  "lựa",
  "phương",
  "chữ",
  "số",
  "thứ",
  "ý",
  "bài",
  "mục",
  "phần",
  "ô",
  "dòng",
  "hàng",
  "lời",
  "dap",
  "cau",
  "chu",
  "so",
  "thu",
  "y",
  "bai",
  "muc",
  "phan",
  "o",
  "dong",
  "hang",
  "loi",
]);

const SINGLE_TRUE_FALSE_CHOICE_MARKERS = new Set([
  "câu",
  "chữ",
  "ý",
  "số",
  "thứ",
  "lựa",
  "bài",
  "mục",
  "phần",
  "ô",
  "dòng",
  "hàng",
  "lời",
  "cau",
  "chu",
  "y",
  "so",
  "thu",
  "lua",
  "bai",
  "muc",
  "phan",
  "o",
  "dong",
  "hang",
  "loi",
]);

const OPTIONAL_SUBJECT_PRONOUN_AFTER_MARKER = new Set([
  "con",
  "bé",
  "em",
  "be",
]);

function matchTrueFalseChoiceMarkerLengthAt(
  tokens: readonly string[],
  index: number,
): number {
  const t0 = tokens[index];
  const t1 = tokens[index + 1];
  const t2 = tokens[index + 2];
  if (
    (t0 === "câu" || t0 === "cau") &&
    (t1 === "trả" || t1 === "tra") &&
    (t2 === "lời" || t2 === "loi")
  ) {
    return 3;
  }
  if (
    (t0 === "đáp" || t0 === "dap" || t0 === "phương" || t0 === "phuong") &&
    (t1 === "án" || t1 === "an")
  ) {
    return 2;
  }
  if ((t0 === "lựa" || t0 === "lua") && (t1 === "chọn" || t1 === "chon")) {
    return 2;
  }
  if (t0 && SINGLE_TRUE_FALSE_CHOICE_MARKERS.has(t0)) {
    return 1;
  }
  return 0;
}

function findLastRetractedChoiceTargetIndex(
  retractedTokens: readonly string[],
  choices: readonly ComprehensionChoiceUI[],
  visibleChoiceTokens: ReadonlySet<string>,
): number {
  const preserveNumericOne = visibleChoiceTokens.has("1");
  const hasDigitsInChoices = [...visibleChoiceTokens].some((t) =>
    /^\d+$/u.test(t),
  );
  const distinctiveTokens = new Set<string>();
  const foldedDistinctiveTokens = new Set<string>();

  for (const choice of choices) {
    const rawLabelTokens = tokenizeVietnameseText(choice.label);
    if (!rawLabelTokens.length) continue;
    const rawMeaningful = rawLabelTokens.filter(
      (t) => !FILLER_OR_POLITE_WORDS.has(t),
    );
    const rawStripped = rawMeaningful.length ? rawMeaningful : rawLabelTokens;
    const filteredDistinctive = rawStripped.filter(
      (t) =>
        !CONTENT_CLASSIFIER_WORDS.has(t) || (preserveNumericOne && t === "một"),
    );
    const distinctiveRaw = filteredDistinctive.length
      ? filteredDistinctive
      : rawStripped;
    for (const tok of distinctiveRaw) {
      const normTok = hasDigitsInChoices ? normalizeContentToken(tok) : tok;
      distinctiveTokens.add(normTok);
      foldedDistinctiveTokens.add(stripVietnameseDiacritics(normTok));
    }
  }

  const hasOrdinalMarker =
    retractedTokens.some((t) => ORDINAL_MARKER_TOKENS.has(t)) ||
    containsTokenSubsequence(retractedTokens, ["dap", "an"]) ||
    containsTokenSubsequence(retractedTokens, ["phuong", "an"]) ||
    containsTokenSubsequence(retractedTokens, ["lua", "chon"]);

  let lastIdx = -1;
  for (let i = 0; i < retractedTokens.length; i += 1) {
    let matchedOrdinalPairLen = 0;
    for (const pair of ORDINAL_PHRASE_PAIRS) {
      if (
        i + pair.length <= retractedTokens.length &&
        pair.every((tok, offset) => retractedTokens[i + offset] === tok) &&
        pair.length > matchedOrdinalPairLen
      ) {
        matchedOrdinalPairLen = pair.length;
      }
    }
    if (matchedOrdinalPairLen > 0) {
      lastIdx = i + matchedOrdinalPairLen - 1;
      i += matchedOrdinalPairLen - 1;
      continue;
    }

    const markerLen = matchTrueFalseChoiceMarkerLengthAt(retractedTokens, i);
    if (markerLen > 0) {
      i += markerLen - 1;
      continue;
    }
    const token = retractedTokens[i];
    const isUnaccented = token === stripVietnameseDiacritics(token);
    const normToken = hasDigitsInChoices
      ? isUnaccented
        ? normalizeFoldedContentToken(token)
        : normalizeContentToken(token)
      : token;

    if (
      distinctiveTokens.has(normToken) ||
      (isUnaccented &&
        (normToken.length >= 2 || /^\d+$/u.test(normToken)) &&
        foldedDistinctiveTokens.has(normToken)) ||
      resolveLetterIndexAt(
        retractedTokens,
        i,
        choices.length,
        visibleChoiceTokens,
      ) >= 0 ||
      isNumericZeroFragment([token], visibleChoiceTokens, true)
    ) {
      lastIdx = i;
      continue;
    }

    if (hasOrdinalMarker) {
      for (
        let idx = 0;
        idx < Math.min(choices.length, ORDINAL_ALIASES.length);
        idx += 1
      ) {
        if (
          ORDINAL_ALIASES[idx].includes(token) ||
          (isUnaccented && FOLDED_ORDINAL_ALIASES[idx].includes(token))
        ) {
          lastIdx = i;
          break;
        }
      }
    }
  }

  return lastIdx;
}

function retractedCrossesTrueFalseChoiceMarker(
  rawTranscript: string,
  retracted: string,
  pivotRaw: string,
  tail: string,
  choices: readonly ComprehensionChoiceUI[],
  visibleChoiceTokens: ReadonlySet<string>,
): boolean {
  const retractedTokens = tokenizeVietnameseText(retracted);
  if (retractedTokens.length === 0) return false;

  const afterFragment = `${pivotRaw} ${tail}`.trim();
  const candidateEndIndices = [retractedTokens.length];
  if (
    retractedTokens.length >= 2 &&
    OPTIONAL_SUBJECT_PRONOUN_AFTER_MARKER.has(
      retractedTokens[retractedTokens.length - 1],
    )
  ) {
    candidateEndIndices.push(retractedTokens.length - 1);
  }

  for (const endIdx of candidateEndIndices) {
    for (const markerLen of [3, 2, 1] as const) {
      if (endIdx < markerLen) continue;
      const markerStart = endIdx - markerLen;
      if (
        matchTrueFalseChoiceMarkerLengthAt(retractedTokens, markerStart) ===
        markerLen
      ) {
        const markerPhrase = retractedTokens
          .slice(markerStart, endIdx)
          .join(" ");
        const trailingPronoun =
          endIdx < retractedTokens.length ? retractedTokens[endIdx] : "";
        const hasPauseAfterMarker = trailingPronoun
          ? hasPauseBetweenTokens(
              rawTranscript,
              markerPhrase,
              `${trailingPronoun} ${afterFragment}`,
            ) ||
            hasPauseBetweenTokens(rawTranscript, trailingPronoun, afterFragment)
          : hasPauseBetweenTokens(rawTranscript, markerPhrase, afterFragment);
        if (!hasPauseAfterMarker) {
          return true;
        }
      }
    }
  }

  let targetSearchTokens = retractedTokens;
  while (
    targetSearchTokens.length > 0 &&
    !matchesVisibleMarkerChoiceLabel(targetSearchTokens, choices)
  ) {
    const claimLen = endsWithChoiceMarkerCorrectnessClaim(
      targetSearchTokens,
      true,
    );
    if (claimLen > 0 && claimLen < targetSearchTokens.length) {
      targetSearchTokens = targetSearchTokens.slice(
        0,
        targetSearchTokens.length - claimLen,
      );
    } else {
      break;
    }
  }

  const lastChoiceTargetIdx = findLastRetractedChoiceTargetIndex(
    targetSearchTokens,
    choices,
    visibleChoiceTokens,
  );
  if (lastChoiceTargetIdx >= 0) {
    for (let i = lastChoiceTargetIdx + 1; i < retractedTokens.length; i += 1) {
      const token = retractedTokens[i];
      if (token === "mà" || token === "ma") {
        return true;
      }
      if (matchTrueFalseChoiceMarkerLengthAt(retractedTokens, i) > 0) {
        return true;
      }
    }
  }

  return false;
}

const TRUE_FALSE_FILLER_TOKENS = new Set([
  ...TRAILING_CLAIM_FILLER_TOKENS,
  "da",
  "vang",
  "thua",
  "be",
  "minh",
  "to",
  "um",
]);

const TRUE_FALSE_DEMONSTRATIVE_FILLERS = new Set(["này", "nay", "kia"]);

function matchesVisibleMarkerChoiceLabel(
  tokens: readonly string[],
  choices: readonly ComprehensionChoiceUI[],
): boolean {
  if (tokens.length === 0 || choices.length === 0) return false;
  let coreLen = tokens.length;
  while (coreLen > 0 && TRUE_FALSE_FILLER_TOKENS.has(tokens[coreLen - 1])) {
    coreLen -= 1;
  }
  const coreTokens = tokens.slice(0, coreLen);
  if (coreTokens.length === 0) return false;

  const candidateList: (readonly string[])[] = [tokens];
  if (coreTokens.length !== tokens.length) {
    candidateList.push(coreTokens);
  }
  let leadIdx = 0;
  while (leadIdx < coreTokens.length) {
    const tok = coreTokens[leadIdx];
    if (
      TRUE_FALSE_FILLER_TOKENS.has(tok) ||
      tok === "chọn" ||
      tok === "chon" ||
      tok === "là" ||
      tok === "la"
    ) {
      leadIdx += 1;
      continue;
    }
    break;
  }
  if (leadIdx > 0 && leadIdx < coreTokens.length) {
    candidateList.push(coreTokens.slice(leadIdx));
  }

  const hasMarkerInTokens = (toks: readonly string[]): boolean => {
    for (let i = 0; i < toks.length; i += 1) {
      if (matchTrueFalseChoiceMarkerLengthAt(toks, i) > 0) return true;
      if (TRUE_FALSE_CHOICE_MARKER_TOKENS.has(toks[i])) return true;
    }
    return false;
  };

  for (const candidate of candidateList) {
    const joined = candidate.join(" ");
    const exactMatch = choices.some((choice) => {
      const labelTokens = tokenizeVietnameseText(choice.label);
      return (
        labelTokens.length > 0 &&
        labelTokens.join(" ") === joined &&
        hasMarkerInTokens(labelTokens)
      );
    });
    if (exactMatch) {
      return true;
    }

    const isUnaccentedCandidate = candidate.every(
      (t) => t === stripVietnameseDiacritics(t),
    );
    if (isUnaccentedCandidate) {
      const foldedMatches = choices.filter((choice) => {
        const labelTokens = tokenizeVietnameseText(choice.label);
        return (
          labelTokens.length > 0 &&
          labelTokens.map(stripVietnameseDiacritics).join(" ") === joined &&
          hasMarkerInTokens(labelTokens)
        );
      });
      if (foldedMatches.length === 1) {
        return true;
      }
    }
  }

  return false;
}

function endsWithVisibleMarkerChoiceLabel(
  tokens: readonly string[],
  choices: readonly ComprehensionChoiceUI[],
): boolean {
  if (tokens.length === 0 || choices.length === 0) return false;
  for (let start = 0; start < tokens.length; start += 1) {
    if (matchesVisibleMarkerChoiceLabel(tokens.slice(start), choices)) {
      return true;
    }
  }
  return false;
}

type TrueFalsePredicateTailInfo = {
  readonly polarity: "dung" | "sai";
  readonly hasLeadingLa: boolean;
  readonly hasChoiceMarker: boolean;
};

function parseTrueFalsePredicateTail(
  tokens: readonly string[],
  visibleChoiceTokens?: ReadonlySet<string>,
  choices?: readonly ComprehensionChoiceUI[],
): TrueFalsePredicateTailInfo | null {
  if (tokens.length === 0) return null;
  if (choices && matchesVisibleMarkerChoiceLabel(tokens, choices)) {
    return null;
  }

  const foldedVisibleChoiceTokens = new Set<string>();
  if (visibleChoiceTokens) {
    for (const tok of visibleChoiceTokens) {
      foldedVisibleChoiceTokens.add(stripVietnameseDiacritics(tok));
    }
  }

  let polarity: "dung" | "sai" | null = null;
  let hasMixedPolarity = false;
  let hasChoiceMarker = false;
  let firstNonFillerToken: string | null = null;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === "đúng" || token === "dung") {
      if (polarity === "sai") {
        hasMixedPolarity = true;
      } else {
        polarity = "dung";
      }
      if (firstNonFillerToken === null) {
        firstNonFillerToken = token;
      }
      continue;
    }
    if (token === "sai") {
      if (polarity === "dung") {
        hasMixedPolarity = true;
      } else {
        polarity = "sai";
      }
      if (firstNonFillerToken === null) {
        firstNonFillerToken = token;
      }
      continue;
    }

    const next = tokens[i + 1] ?? "";
    const prev = i > 0 ? tokens[i - 1] : "";

    if (
      (token === "trả" || token === "tra") &&
      (next === "lời" || next === "loi")
    ) {
      hasChoiceMarker = true;
      if (firstNonFillerToken === null) {
        firstNonFillerToken = token;
      }
      i += 1;
      continue;
    }
    if (
      (token === "phương" || token === "phuong") &&
      (next === "an" || next === "án")
    ) {
      hasChoiceMarker = true;
      if (firstNonFillerToken === null) {
        firstNonFillerToken = token;
      }
      continue;
    }
    if (
      token === "an" &&
      (prev === "dap" ||
        prev === "đáp" ||
        prev === "phuong" ||
        prev === "phương")
    ) {
      hasChoiceMarker = true;
      if (firstNonFillerToken === null) {
        firstNonFillerToken = token;
      }
      continue;
    }
    if (
      token === "lua" &&
      (next === "chon" || next === "chọn" || prev === "chon" || prev === "chọn")
    ) {
      hasChoiceMarker = true;
      if (firstNonFillerToken === null) {
        firstNonFillerToken = token;
      }
      continue;
    }
    if (token === "phương" && visibleChoiceTokens?.has("phương")) {
      return null;
    }
    if (TRUE_FALSE_CHOICE_MARKER_TOKENS.has(token)) {
      hasChoiceMarker = true;
      if (firstNonFillerToken === null) {
        firstNonFillerToken = token;
      }
      continue;
    }
    if (
      token === "chọn" ||
      token === "chon" ||
      token === "là" ||
      token === "la"
    ) {
      if (firstNonFillerToken === null) {
        firstNonFillerToken = token;
      }
      continue;
    }
    if (
      TRUE_FALSE_FILLER_TOKENS.has(token) ||
      (TRUE_FALSE_DEMONSTRATIVE_FILLERS.has(token) &&
        !visibleChoiceTokens?.has(token) &&
        !(token === "nay" && foldedVisibleChoiceTokens.has("nay"))) ||
      (CONTENT_CLASSIFIER_WORDS.has(token) &&
        !(token === "một" && visibleChoiceTokens?.has("1"))) ||
      (SAFE_FOLDED_CLASSIFIER_WORDS.has(token) &&
        !(token === "mot" && visibleChoiceTokens?.has("1")))
    ) {
      continue;
    }

    return null;
  }

  if (polarity === null) return null;
  if (hasMixedPolarity && !hasChoiceMarker) return null;

  return {
    polarity,
    hasLeadingLa: firstNonFillerToken === "là" || firstNonFillerToken === "la",
    hasChoiceMarker,
  };
}

function hasCorrectnessClaimInRetractedPrefix(
  tokens: readonly string[],
  choices: readonly ComprehensionChoiceUI[],
  hasPauseAfterRetracted: boolean,
  hasRetractedChoiceAfterNeg = false,
): boolean {
  const hasDung = tokens.some((t) => t === "đúng" || t === "dung");
  const hasSai = tokens.some((t) => t === "sai");
  if (!hasDung && !hasSai) {
    return false;
  }
  const visibleChoiceTokens = collectVisibleChoiceTokens(choices);
  // If "đúng"/"sai" is not a visible choice token, its presence in the
  // retracted prefix is a correctness claim rather than a retracted option.
  if (
    (hasDung && !visibleChoiceTokens.has("đúng")) ||
    (hasSai && !visibleChoiceTokens.has("sai"))
  ) {
    return true;
  }
  let coreLen = tokens.length;
  while (coreLen > 0 && FILLER_OR_POLITE_WORDS.has(tokens[coreLen - 1])) {
    coreLen -= 1;
  }
  const coreTokens = tokens.slice(0, coreLen);
  const joinedTokens = tokens.join(" ");
  const joinedCoreTokens = coreTokens.join(" ");
  if (
    (tokens.length >= 2 &&
      choices.some(
        (choice) =>
          tokenizeVietnameseText(choice.label).join(" ") === joinedTokens,
      )) ||
    (coreTokens.length >= 2 &&
      choices.some(
        (choice) =>
          tokenizeVietnameseText(choice.label).join(" ") === joinedCoreTokens,
      ))
  ) {
    return false;
  }
  // "đúng là ..." / "sai là ..." is always a correctness claim.
  if (
    (hasDung &&
      (containsTokenSubsequence(tokens, ["đúng", "là"]) ||
        containsTokenSubsequence(tokens, ["dung", "la"]) ||
        containsTokenSubsequence(tokens, ["đúng", "la"]) ||
        containsTokenSubsequence(tokens, ["dung", "là"]))) ||
    (hasSai &&
      (containsTokenSubsequence(tokens, ["sai", "là"]) ||
        containsTokenSubsequence(tokens, ["sai", "la"])))
  ) {
    return true;
  }
  // Without a pause/comma before "không", any "đúng"/"sai" in the retracted
  // prefix belongs to a correctness claim (e.g. "đáp án B đúng không phải là A").
  if (!hasPauseAfterRetracted) {
    return true;
  }
  // If the negation already names an explicit retracted choice after "không"
  // (e.g. "đúng ạ, không phải A, mà là đúng"), a preceding "đúng"/"sai"
  // phrase is an affirmative/negative claim rather than the retracted option.
  if (hasRetractedChoiceAfterNeg) {
    return true;
  }
  // Even with a pause, if any non-marker/non-filler token besides "đúng"/"sai"
  // is present (e.g. "B đúng, không phải là A", "A sai, không phải B"), reject
  // as a correctness claim.
  const residual = tokens.filter((t, idx) => {
    if (
      t === "đúng" ||
      t === "dung" ||
      t === "sai" ||
      CHOICE_PREFIX_WORDS.has(t) ||
      PURE_POLITE_PARTICLES.has(t) ||
      TRUE_FALSE_CHOICE_MARKER_TOKENS.has(t)
    ) {
      return false;
    }
    if (
      t === "an" &&
      idx > 0 &&
      (tokens[idx - 1] === "đáp" ||
        tokens[idx - 1] === "dap" ||
        tokens[idx - 1] === "phương" ||
        tokens[idx - 1] === "phuong")
    ) {
      return false;
    }
    return ![
      "lựa",
      "lua",
      "trả",
      "tra",
      "lời",
      "loi",
      "dap",
      "phuong",
      "cau",
      "chon",
      "la",
      "y",
      "chu",
      "so",
      "thu",
      "bai",
      "muc",
      "phan",
      "o",
      "dong",
      "hang",
    ].includes(t);
  });
  return residual.length > 0;
}

function isFoldedMarkerPairAt(
  tokens: readonly string[],
  index: number,
): boolean {
  const curr = tokens[index];
  const next = tokens[index + 1];
  const prev = index > 0 ? tokens[index - 1] : "";
  if ((curr === "dap" || curr === "phuong") && next === "an") {
    return true;
  }
  if ((prev === "dap" || prev === "phuong") && curr === "an") {
    return true;
  }
  if (curr === "lua" && next === "chon") return true;
  if (prev === "lua" && curr === "chon") return true;
  return false;
}

function matchesLookalikeChoiceFragment(
  tokens: readonly string[],
  choices: readonly ComprehensionChoiceUI[],
): boolean {
  if (tokens.length === 0) return false;
  const foldedTokens = tokens.map(stripVietnameseDiacritics);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!RETRACTED_NEGATION_TOKENS.has(token)) continue;
    const isAccented = token !== stripVietnameseDiacritics(token);
    if (
      isBenignLookalikeNegationMatch(
        tokens,
        foldedTokens,
        [token],
        isAccented,
        choices,
      )
    ) {
      return true;
    }
  }
  return false;
}

function isNumericZeroFragment(
  tokens: readonly string[],
  visibleChoiceTokens: ReadonlySet<string>,
  allowUnaccentedKhong = false,
): boolean {
  if (!visibleChoiceTokens.has("0") || tokens.length === 0) return false;
  const hasKhong =
    tokens.includes("không") ||
    (allowUnaccentedKhong && tokens.includes("khong"));
  if (!hasKhong) return false;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === "không" || tok === "khong") {
      const next = tokens[i + 1] ?? "";
      if (
        next === "chọn" ||
        next === "chon" ||
        next === "phải" ||
        next === "phai" ||
        next === "là" ||
        next === "la" ||
        next === "đâu" ||
        next === "dau"
      ) {
        return false;
      }
    }
  }
  return tokens.every(
    (t) =>
      t === "không" ||
      (allowUnaccentedKhong && t === "khong") ||
      CHOICE_MARKER_TOKENS.has(t) ||
      PURE_FILLER_OR_PRONOUN_TOKENS.has(t),
  );
}

function isRetractedLookalikeWithOptionalTrailingDau(
  tokens: readonly string[],
  choices: readonly ComprehensionChoiceUI[],
  allowTrailingDau = true,
): boolean {
  if (matchesLookalikeChoiceFragment(tokens, choices)) {
    return true;
  }
  if (
    allowTrailingDau &&
    tokens.length >= 2 &&
    (tokens[tokens.length - 1] === "đâu" || tokens[tokens.length - 1] === "dau")
  ) {
    return matchesLookalikeChoiceFragment(tokens.slice(0, -1), choices);
  }
  return false;
}

function hasEmbeddedNegationInRetracted(
  fragment: string,
  pivotTailVerb: string,
  choices: readonly ComprehensionChoiceUI[],
  allowTrailingDau = true,
): boolean {
  if (!fragment.trim()) return false;
  const tokens = tokenizeVietnameseText(fragment);
  if (
    pivotTailVerb &&
    /(?:^|\s)(?:không|khong)$/u.test(tokens.join(" ")) &&
    hasNegationIntent(`${fragment} ${pivotTailVerb}`, choices)
  ) {
    return true;
  }
  const visibleChoiceTokens = collectVisibleChoiceTokens(choices);
  if (isNumericZeroFragment(tokens, visibleChoiceTokens, true)) {
    return false;
  }
  const isLookalikeFragment = isRetractedLookalikeWithOptionalTrailingDau(
    tokens,
    choices,
    allowTrailingDau,
  );
  if (isLookalikeFragment) {
    return false;
  }
  if (hasNegationIntent(fragment, choices)) return true;
  if (
    pivotTailVerb &&
    hasNegationIntent(`${fragment} ${pivotTailVerb}`, choices)
  ) {
    return true;
  }
  const normalized = tokens.join(" ");
  if (!UNABSORBED_NEGATION_TOKEN_RE.test(normalized)) {
    return false;
  }
  return true;
}

function hasRetractedChoiceTarget(
  fragment: string,
  choices: readonly ComprehensionChoiceUI[],
): boolean {
  const tokens = tokenizeVietnameseText(fragment);
  if (tokens.length === 0) return false;

  const normalizedFragment = tokens.join(" ");
  const foldedFragment = tokens.map(stripVietnameseDiacritics).join(" ");
  const coreTokens = stripTrailingClaimParticles(tokens);
  const coreNormalized = coreTokens.join(" ");
  const matchesExactChoice = choices.some((choice) => {
    const labelJoined = tokenizeVietnameseText(choice.label).join(" ");
    return (
      labelJoined === normalizedFragment ||
      (coreNormalized.length > 0 && labelJoined === coreNormalized)
    );
  });

  // Correctness-claim guard: block "đáp án đúng là A" / "đáp án đúng không phải là A"
  // / "đáp án đúng không phải đáp án A" / "không phải đáp án đúng chọn A"
  // even when "Đúng" is a visible choice, unless the retracted fragment is a
  // visible marker-choice label or another retracted target precedes it.
  if (
    !matchesExactChoice &&
    !matchesVisibleMarkerChoiceLabel(tokens, choices)
  ) {
    const claimLen = endsWithChoiceMarkerCorrectnessClaim(tokens, true);
    if (claimLen > 0) {
      const prefix = tokens.slice(0, tokens.length - claimLen);
      if (prefix.length === 0) return false;
      return hasRetractedChoiceTarget(prefix.join(" "), choices);
    }
  }

  // Meta-question guard: "câu hỏi này" / "bài hỏi đó" / "ý con hỏi" refer to the
  // question itself, never a choice option, even if a choice shares "này" or "hỏi".
  if (
    !matchesExactChoice &&
    (META_QUESTION_FRAGMENT_RE.test(normalizedFragment) ||
      META_QUESTION_FOLDED_FRAGMENT_RE.test(foldedFragment))
  ) {
    return false;
  }

  const visibleChoiceTokens = collectVisibleChoiceTokens(choices);

  // Category A: Valid letter alias within 0..choices.length - 1
  for (let i = 0; i < tokens.length; i += 1) {
    if (
      resolveLetterIndexAt(tokens, i, choices.length, visibleChoiceTokens) >= 0
    ) {
      return true;
    }
  }

  // Category B: Valid ordinal within 0..choices.length - 1
  if (
    ORDINAL_PHRASE_PAIRS.some((pair) => containsTokenSubsequence(tokens, pair))
  ) {
    return true;
  }
  const hasOrdinalMarker =
    tokens.some((t) => ORDINAL_MARKER_TOKENS.has(t)) ||
    containsTokenSubsequence(tokens, ["dap", "an"]) ||
    containsTokenSubsequence(tokens, ["phuong", "an"]) ||
    containsTokenSubsequence(tokens, ["lua", "chon"]);
  if (hasOrdinalMarker) {
    for (const token of tokens) {
      const isUnaccented = token === stripVietnameseDiacritics(token);
      for (
        let idx = 0;
        idx < Math.min(choices.length, ORDINAL_ALIASES.length);
        idx += 1
      ) {
        if (
          ORDINAL_ALIASES[idx].includes(token) ||
          (isUnaccented && FOLDED_ORDINAL_ALIASES[idx].includes(token))
        ) {
          return true;
        }
      }
    }
  }

  // Category C: Meaningful visible choice content token (or benign lookalike label)
  if (isRetractedLookalikeWithOptionalTrailingDau(tokens, choices)) {
    return true;
  }

  const preserveNumericOne = visibleChoiceTokens.has("1");
  const hasDigitsInChoices = [...visibleChoiceTokens].some((t) =>
    /^\d+$/u.test(t),
  );
  if (isNumericZeroFragment(tokens, visibleChoiceTokens, true)) {
    return true;
  }

  const analyzedChoices = choices
    .map((choice) => {
      const rawLabelTokens = tokenizeVietnameseText(choice.label);
      if (!rawLabelTokens.length) return null;
      const rawMeaningful = rawLabelTokens.filter(
        (t) => !FILLER_OR_POLITE_WORDS.has(t),
      );
      const rawStripped = rawMeaningful.length ? rawMeaningful : rawLabelTokens;
      const filteredDistinctive = rawStripped.filter(
        (t) =>
          !CONTENT_CLASSIFIER_WORDS.has(t) ||
          (preserveNumericOne && t === "một"),
      );
      const distinctiveRaw = filteredDistinctive.length
        ? filteredDistinctive
        : rawStripped;
      const strippedNorm = rawStripped.map((t) =>
        hasDigitsInChoices ? normalizeContentToken(t) : t,
      );
      const distinctiveNorm = distinctiveRaw.map((t) =>
        hasDigitsInChoices ? normalizeContentToken(t) : t,
      );
      return {
        strippedJoined: strippedNorm.join(" "),
        strippedFoldedJoined: strippedNorm
          .map(stripVietnameseDiacritics)
          .join(" "),
        distinctiveSet: new Set(distinctiveNorm),
        foldedDistinctiveSet: new Set(
          distinctiveNorm.map(stripVietnameseDiacritics),
        ),
        usedClassifierFallback: filteredDistinctive.length === 0,
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  // Full stripped single-label match (e.g. "Đúng" in ["Đúng", "Sai"], "Có" in ["Có", "Không"])
  // Rejects subject pronoun + auxiliary ("con có") so "không phải con có chọn..." stays NEGATED.
  const hasSubjectPronounBefore = tokens.some((t) =>
    SUBJECT_PRONOUN_TOKENS.has(t),
  );
  const hasCoChoice = analyzedChoices.some(
    (entry) => entry.strippedFoldedJoined === "co",
  );
  const matchesSingleStrippedTarget = (
    candidateTokens: readonly string[],
  ): boolean => {
    const strippedFragmentTokens: string[] = [];
    for (let i = 0; i < candidateTokens.length; i += 1) {
      const token = candidateTokens[i];
      const keepUnaccentedCo =
        token === "co" && hasCoChoice && !hasSubjectPronounBefore;
      if (
        CHOICE_PREFIX_WORDS.has(token) ||
        PURE_FILLER_OR_PRONOUN_TOKENS.has(token) ||
        (!keepUnaccentedCo &&
          token === stripVietnameseDiacritics(token) &&
          (SAFE_FOLDED_NON_TARGET_TOKENS.has(token) ||
            isFoldedMarkerPairAt(candidateTokens, i)))
      ) {
        continue;
      }
      strippedFragmentTokens.push(
        hasDigitsInChoices
          ? token === stripVietnameseDiacritics(token)
            ? normalizeFoldedContentToken(token)
            : normalizeContentToken(token)
          : token,
      );
    }
    if (strippedFragmentTokens.length === 1) {
      const single = strippedFragmentTokens[0];
      if (!RETRACTED_NEGATION_TOKENS.has(single)) {
        const singleIsAux = RETRACTED_PREVERBAL_AUXILIARIES.has(single);
        const singleIsUnaccented = single === stripVietnameseDiacritics(single);
        if (!(singleIsAux && hasSubjectPronounBefore)) {
          for (const entry of analyzedChoices) {
            if (entry.strippedJoined === single) return true;
            if (
              singleIsUnaccented &&
              (!singleIsAux || (single === "co" && !hasSubjectPronounBefore)) &&
              entry.strippedFoldedJoined === single
            ) {
              return true;
            }
          }
        }
      }
    }
    return false;
  };
  if (
    matchesSingleStrippedTarget(tokens) ||
    (tokens.length >= 2 &&
      (tokens[tokens.length - 1] === "đâu" ||
        tokens[tokens.length - 1] === "dau") &&
      matchesSingleStrippedTarget(tokens.slice(0, -1)))
  ) {
    return true;
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const isUnaccented = token === stripVietnameseDiacritics(token);
    if (
      CHOICE_PREFIX_WORDS.has(token) ||
      PURE_FILLER_OR_PRONOUN_TOKENS.has(token) ||
      RETRACTED_PREVERBAL_AUXILIARIES.has(token) ||
      RETRACTED_NEGATION_TOKENS.has(token)
    ) {
      continue;
    }
    if (
      isUnaccented &&
      (SAFE_FOLDED_NON_TARGET_TOKENS.has(token) ||
        isFoldedMarkerPairAt(tokens, i))
    ) {
      continue;
    }
    const normToken = hasDigitsInChoices
      ? isUnaccented
        ? normalizeFoldedContentToken(token)
        : normalizeContentToken(token)
      : token;
    const isClassifier =
      CONTENT_CLASSIFIER_WORDS.has(token) &&
      !(preserveNumericOne && token === "một");

    for (const entry of analyzedChoices) {
      if (isClassifier && !entry.usedClassifierFallback) {
        continue;
      }
      if (entry.distinctiveSet.has(normToken)) {
        return true;
      }
      if (
        isUnaccented &&
        (normToken.length >= 2 || /^\d+$/u.test(normToken)) &&
        entry.foldedDistinctiveSet.has(normToken)
      ) {
        return true;
      }
    }
  }

  return false;
}

function hasCorrectedTailContent(
  tail: string,
  choices: readonly ComprehensionChoiceUI[],
): boolean {
  const parts = tokenizeVietnameseText(tail);
  if (parts.length === 0) return false;
  const joined = parts.join(" ");
  if (
    choices.some(
      (choice) => tokenizeVietnameseText(choice.label).join(" ") === joined,
    )
  ) {
    return true;
  }

  const visibleChoiceTokens = collectVisibleChoiceTokens(choices);
  const foldedVisibleTokens = new Set<string>();
  for (const tok of visibleChoiceTokens) {
    foldedVisibleTokens.add(stripVietnameseDiacritics(tok));
  }
  const isPreservedVisibleChoiceToken = (token: string): boolean =>
    visibleChoiceTokens.has(token) ||
    (token === stripVietnameseDiacritics(token) &&
      foldedVisibleTokens.has(token));

  const nonFillerParts = parts.filter(
    (part) =>
      !TRAILING_CLAIM_FILLER_TOKENS.has(part) ||
      isPreservedVisibleChoiceToken(part),
  );
  if (nonFillerParts.length === 0) return false;

  const predicateTail = parseTrueFalsePredicateTail(
    parts,
    visibleChoiceTokens,
    choices,
  );
  if (predicateTail) {
    if (predicateTail.hasChoiceMarker) {
      return false;
    }
    if (predicateTail.polarity === "dung" && !visibleChoiceTokens.has("đúng")) {
      return false;
    }
    if (predicateTail.polarity === "sai" && !visibleChoiceTokens.has("sai")) {
      return false;
    }
  }

  let corePartsLen = parts.length;
  while (
    corePartsLen > 0 &&
    (TRUE_FALSE_FILLER_TOKENS.has(parts[corePartsLen - 1]) ||
      (TRUE_FALSE_DEMONSTRATIVE_FILLERS.has(parts[corePartsLen - 1]) &&
        !visibleChoiceTokens.has(parts[corePartsLen - 1])))
  ) {
    corePartsLen -= 1;
  }
  const coreParts = parts.slice(0, corePartsLen);
  if (
    coreParts.length >= 3 &&
    matchTrueFalseChoiceMarkerLengthAt(coreParts, 0) > 0 &&
    (coreParts[coreParts.length - 2] === "là" ||
      coreParts[coreParts.length - 2] === "la") &&
    (coreParts[coreParts.length - 1] === "đúng" ||
      coreParts[coreParts.length - 1] === "dung" ||
      coreParts[coreParts.length - 1] === "sai") &&
    !choices.some((choice) => {
      const labelTokens = tokenizeVietnameseText(choice.label);
      return (
        labelTokens.length >= 2 &&
        (labelTokens[labelTokens.length - 2] === "là" ||
          labelTokens[labelTokens.length - 2] === "la") &&
        (labelTokens[labelTokens.length - 1] === "đúng" ||
          labelTokens[labelTokens.length - 1] === "dung" ||
          labelTokens[labelTokens.length - 1] === "sai")
      );
    })
  ) {
    return false;
  }

  return nonFillerParts.some((part) => !CHOICE_MARKER_TOKENS.has(part));
}

function isAnyHomophoneLetterAlias(token: string): boolean {
  return HOMOPHONE_LETTER_ALIASES.some((group) => group.includes(token));
}

const VIETNAMESE_DIGIT_MAP: Readonly<Record<string, string>> = {
  không: "0",
  "0": "0",
  một: "1",
  mốt: "1",
  "1": "1",
  hai: "2",
  "2": "2",
  ba: "3",
  "3": "3",
  bốn: "4",
  tư: "4",
  "4": "4",
  năm: "5",
  lăm: "5",
  "5": "5",
  sáu: "6",
  "6": "6",
  bảy: "7",
  bẩy: "7",
  "7": "7",
  tám: "8",
  "8": "8",
  chín: "9",
  "9": "9",
  mười: "10",
  "10": "10",
};

const FOLDED_VIETNAMESE_DIGIT_MAP: Readonly<Record<string, string>> = {
  khong: "0",
  mot: "1",
  hai: "2",
  ba: "3",
  bon: "4",
  tu: "4",
  nam: "5",
  lam: "5",
  sau: "6",
  bay: "7",
  tam: "8",
  chin: "9",
  muoi: "10",
};

function normalizeContentToken(token: string): string {
  return VIETNAMESE_DIGIT_MAP[token] ?? token;
}

function normalizeFoldedContentToken(token: string): string {
  return FOLDED_VIETNAMESE_DIGIT_MAP[token] ?? token;
}

function containsTokenSubsequence(
  haystack: readonly string[],
  needle: readonly string[],
): boolean {
  return findContiguousSubsequenceIndex(haystack, needle) !== -1;
}

function findContiguousSubsequenceIndex(
  haystack: readonly string[],
  needle: readonly string[],
): number {
  if (needle.length === 0 || needle.length > haystack.length) return -1;
  outer: for (let i = 0; i <= haystack.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function subtractLabelTokens(
  tokens: readonly string[],
  labelTokens: readonly string[],
): string[] {
  const contiguousIdx = findContiguousSubsequenceIndex(tokens, labelTokens);
  if (contiguousIdx !== -1) {
    return tokens.map((token, idx) =>
      idx >= contiguousIdx && idx < contiguousIdx + labelTokens.length
        ? ""
        : token,
    );
  }

  const counts = new Map<string, number>();
  for (const token of labelTokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  const remaining: string[] = [];
  for (const token of tokens) {
    const left = counts.get(token) ?? 0;
    if (left > 0) {
      counts.set(token, left - 1);
      // Preserve positional gap so an explicit marker before the consumed label
      // (e.g. "chọn [Bạn An] ạ") never becomes falsely adjacent to trailing "ạ".
      remaining.push("");
    } else {
      remaining.push(token);
    }
  }
  return remaining;
}

const NEGATION_RE =
  /(?:^|\s)(?:(?:không|chẳng)\s+(?:(?:con|bé|em)\s+)?(?:chọn|phải(?:\s+là)?|là|lấy|đúng|muốn|thích|cần|định|tính|bấm|tích|nhấn|gõ|hẳn|chắc|biết|nghĩ|bảo|nói|còn|hề|đâu|có|cho|của|thôi|được|nên|thể|thấy)|đừng(?:\s+(?:(?:con|bé|em)\s+)?(?:chọn|lấy|là|bấm|tích|nhấn|có|được|nên|thể|thấy))?|chớ(?:\s+(?:(?:con|bé|em)\s+)?(?:chọn|lấy|phải(?:\s+là)?|là|bấm|tích|nhấn|có|được|nên|thể|thấy))?|đâu\s+(?:phải(?:\s+là)?|là|có|đúng|câu|đáp\s+án|phương\s+án|lựa\s+chọn|ý|(?:(?:con|bé|em)\s+)?(?:chọn|lấy))|chưa(?:\s+(?:(?:con|bé|em)\s+)?(?:chọn|phải(?:\s+là)?|là|đúng|lấy|có|chắc|được|nên|thể|thấy))?|bỏ(?!\s+qua(?:\s|$)))(?:\s|$)/u;

const CHOICE_LETTER_SPOKEN: readonly string[] = ["A", "B", "C", "D"];

export function choiceLetterForSpeech(
  choice: ComprehensionChoiceUI,
  index: number,
): string {
  const id = choice.id.trim().toUpperCase();
  if (/^[A-D]$/u.test(id)) return id;
  return CHOICE_LETTER_SPOKEN[index] ?? String(index + 1);
}

/**
 * When the child self-corrects mid-turn (e.g. "A… à không, con chọn B" or
 * "không phải Lan, mà là bạn An"), discard the retracted clause before the pivot
 * and keep only the final committed clause.
 */
function tokenizeWithPauseMarkers(value: string): string[] {
  const parts =
    value.normalize("NFC").match(/[\p{L}\p{M}\p{N}]+|[,;.!?…—–-]+/gu) ?? [];
  const result: string[] = [];
  for (const part of parts) {
    if (/^[,;.!?…—–-]+$/u.test(part)) {
      if (result.length > 0 && result[result.length - 1] !== ",") {
        result.push(",");
      }
    } else {
      const sub = tokenizeVietnameseText(part);
      result.push(...sub);
    }
  }
  return result;
}

function hasPauseBeforeTokenIndex(
  rawTranscript: string,
  targetWordIndex: number,
): boolean {
  const tokensWithPauses = tokenizeWithPauseMarkers(rawTranscript);
  let wordIdx = 0;
  for (let i = 0; i < tokensWithPauses.length; i += 1) {
    if (tokensWithPauses[i] === ",") continue;
    if (wordIdx === targetWordIndex) {
      return i > 0 && tokensWithPauses[i - 1] === ",";
    }
    wordIdx += 1;
  }
  return false;
}

function hasPauseBetweenTokens(
  rawTranscript: string,
  beforeFragment: string,
  afterFragment: string,
): boolean {
  const tokensWithPauses = tokenizeWithPauseMarkers(rawTranscript);
  const beforeTokens = tokenizeVietnameseText(beforeFragment);
  const afterTokens = tokenizeVietnameseText(afterFragment);
  if (beforeTokens.length === 0 || afterTokens.length === 0) return false;
  return containsTokenSubsequence(tokensWithPauses, [
    ...beforeTokens,
    ",",
    ...afterTokens,
  ]);
}

function hasPauseBetweenTrailingTokenAndPivot(
  rawTranscript: string,
  retracted: string,
  pivotRaw: string,
  allowedTrailingTokens: readonly string[],
): boolean {
  const retractedTokens = tokenizeVietnameseText(retracted);
  if (retractedTokens.length === 0) return false;
  const lastRetracted = retractedTokens[retractedTokens.length - 1];
  if (!allowedTrailingTokens.includes(lastRetracted)) return false;
  return hasPauseBetweenTokens(rawTranscript, retracted, pivotRaw);
}

function findRightmostCorrectionPivot(normalized: string): {
  readonly idx: number;
  readonly end: number;
} | null {
  let rightmostIdx = -1;
  let rightmostEnd = -1;
  for (const pivot of CORRECTION_PIVOTS) {
    let searchFrom = normalized.length;
    while (searchFrom >= 0) {
      const idx = normalized.lastIndexOf(pivot, searchFrom);
      if (idx === -1) break;
      const end = idx + pivot.length;
      const hasLeftBoundary = idx === 0 || normalized[idx - 1] === " ";
      const hasRightBoundary =
        end === normalized.length || normalized[end] === " ";
      if (hasLeftBoundary && hasRightBoundary) {
        if (
          end > rightmostEnd ||
          (end === rightmostEnd && idx < rightmostIdx)
        ) {
          rightmostIdx = idx;
          rightmostEnd = end;
        }
        break;
      }
      searchFrom = idx - 1;
    }
  }
  return rightmostIdx !== -1 ? { idx: rightmostIdx, end: rightmostEnd } : null;
}

function stripTrailingSafeNham(
  tokens: readonly string[],
  rawTranscript: string,
  visibleChoiceTokens: ReadonlySet<string>,
): readonly string[] {
  if (tokens.length < 2 || visibleChoiceTokens.has("nhầm")) {
    return tokens;
  }
  let current = tokens;
  while (current.length >= 2 && current[current.length - 1] === "nhầm") {
    const beforeTokens = current.slice(0, -1);
    const prevToken = beforeTokens[beforeTokens.length - 1];
    const hasPauseBeforeNham = hasPauseBetweenTokens(
      rawTranscript,
      beforeTokens.join(" "),
      "nhầm",
    );
    if (hasPauseBeforeNham || TRUE_FALSE_FILLER_TOKENS.has(prevToken)) {
      current = beforeTokens;
      continue;
    }
    break;
  }
  return current;
}

function resolvePrefixTrueFalsePolarity(
  prefixBeforePivot: string,
  choices: readonly ComprehensionChoiceUI[],
  visibleChoiceTokens: ReadonlySet<string>,
  rawTranscript = prefixBeforePivot,
): "dung" | "sai" | null {
  const tokens = tokenizeVietnameseText(prefixBeforePivot);
  if (tokens.length === 0) return null;

  const hasTrueOrFalseChoice =
    visibleChoiceTokens.has("đúng") || visibleChoiceTokens.has("sai");
  if (!hasTrueOrFalseChoice) return null;

  const normalizedPrefix = tokens.join(" ");
  const rightmostPivot = findRightmostCorrectionPivot(normalizedPrefix);
  if (rightmostPivot) {
    const tailAfterEarlierPivot = normalizedPrefix
      .slice(rightmostPivot.end)
      .trim();
    const tailCoreAfterPivot = stripTrailingClaimParticles(
      tokenizeVietnameseText(tailAfterEarlierPivot),
    );
    if (tailCoreAfterPivot.length > 0) {
      return resolvePrefixTrueFalsePolarity(
        tailAfterEarlierPivot,
        choices,
        visibleChoiceTokens,
        rawTranscript,
      );
    }
    const beforeEarlierPivot = normalizedPrefix
      .slice(0, rightmostPivot.idx)
      .trim();
    return beforeEarlierPivot
      ? resolvePrefixTrueFalsePolarity(
          beforeEarlierPivot,
          choices,
          visibleChoiceTokens,
          rawTranscript,
        )
      : null;
  }

  const coreTokens = stripTrailingClaimParticles(
    stripTrailingSafeNham(
      stripTrailingClaimParticles(tokens),
      rawTranscript,
      visibleChoiceTokens,
    ),
  );
  if (coreTokens.length === 0) return null;

  const lastCore = coreTokens[coreTokens.length - 1];
  if (
    matchesVisibleMarkerChoiceLabel(coreTokens, choices) ||
    endsWithVisibleMarkerChoiceLabel(coreTokens, choices)
  ) {
    if (lastCore === "đúng" || lastCore === "dung") return "dung";
    if (lastCore === "sai") return "sai";
  }

  const hasStandaloneTrueFalseChoice = choices.some((choice) => {
    const labelTokens = tokenizeVietnameseText(choice.label);
    return (
      labelTokens.length === 1 &&
      (labelTokens[0] === "đúng" || labelTokens[0] === "sai")
    );
  });

  let leadIdx = 0;
  while (
    leadIdx < coreTokens.length &&
    (TRUE_FALSE_FILLER_TOKENS.has(coreTokens[leadIdx]) ||
      coreTokens[leadIdx] === "chọn" ||
      coreTokens[leadIdx] === "chon" ||
      coreTokens[leadIdx] === "là" ||
      coreTokens[leadIdx] === "la")
  ) {
    leadIdx += 1;
  }
  const strippedLead = coreTokens.slice(leadIdx);
  if (hasStandaloneTrueFalseChoice && strippedLead.length === 1) {
    if (strippedLead[0] === "đúng" || strippedLead[0] === "dung") {
      return "dung";
    }
    if (strippedLead[0] === "sai") {
      return "sai";
    }
  }
  const isStandaloneMultiClauseToken = (tok: string): boolean =>
    tok === "đúng" ||
    tok === "dung" ||
    tok === "sai" ||
    tok === "chọn" ||
    tok === "chon" ||
    tok === "là" ||
    tok === "la" ||
    TRUE_FALSE_FILLER_TOKENS.has(tok);
  if (
    hasStandaloneTrueFalseChoice &&
    strippedLead.length >= 2 &&
    (lastCore === "đúng" || lastCore === "dung" || lastCore === "sai") &&
    strippedLead.slice(0, -1).every(isStandaloneMultiClauseToken) &&
    !isUnnegatedCorrectnessClaim(coreTokens, choices, visibleChoiceTokens)
  ) {
    return lastCore === "sai" ? "sai" : "dung";
  }

  const coreWithoutTrailingLa =
    coreTokens.length >= 3 &&
    (coreTokens[coreTokens.length - 2] === "là" ||
      coreTokens[coreTokens.length - 2] === "la") &&
    (lastCore === "đúng" || lastCore === "dung" || lastCore === "sai")
      ? [...coreTokens.slice(0, -2), lastCore]
      : null;
  if (
    endsWithChoiceMarkerCorrectnessClaim(coreTokens, true) > 0 ||
    (coreWithoutTrailingLa !== null &&
      endsWithChoiceMarkerCorrectnessClaim(coreWithoutTrailingLa, true) > 0)
  ) {
    if (lastCore === "đúng" || lastCore === "dung") return "dung";
    if (lastCore === "sai") return "sai";
  }

  const letterMatch = matchLetterIndex(
    coreTokens,
    choices,
    visibleChoiceTokens,
  );
  if (
    typeof letterMatch.index === "number" &&
    letterMatch.index >= 0 &&
    letterMatch.index < choices.length
  ) {
    const matchedLabelTokens = stripTrailingClaimParticles(
      tokenizeVietnameseText(choices[letterMatch.index].label),
    );
    const matchedLast = matchedLabelTokens[matchedLabelTokens.length - 1];
    if (
      (matchedLabelTokens.length === 1 &&
        (matchedLast === "đúng" || matchedLast === "sai")) ||
      matchesVisibleMarkerChoiceLabel(matchedLabelTokens, choices)
    ) {
      if (matchedLast === "đúng" || matchedLast === "dung") return "dung";
      if (matchedLast === "sai") return "sai";
    }
  }

  return null;
}

function extractAfterNegationFragment(
  prefixTokens: readonly string[],
  minNegIdx: number,
): string {
  let afterNegStart = minNegIdx + 1;
  if (
    afterNegStart < prefixTokens.length &&
    (prefixTokens[afterNegStart] === "phải" ||
      prefixTokens[afterNegStart] === "phai" ||
      prefixTokens[afterNegStart] === "là" ||
      prefixTokens[afterNegStart] === "la" ||
      prefixTokens[afterNegStart] === "chọn" ||
      prefixTokens[afterNegStart] === "chon" ||
      prefixTokens[afterNegStart] === "lấy" ||
      prefixTokens[afterNegStart] === "lay")
  ) {
    afterNegStart += 1;
    if (
      afterNegStart < prefixTokens.length &&
      (prefixTokens[afterNegStart] === "là" ||
        prefixTokens[afterNegStart] === "la")
    ) {
      afterNegStart += 1;
    }
  }
  return prefixTokens.slice(afterNegStart).join(" ");
}

function resolveTailTrueFalsePolarity(
  tail: string,
  predicatePolarity: "dung" | "sai" | null,
  visibleMarkerPolarity: "dung" | "sai" | null,
  choices: readonly ComprehensionChoiceUI[],
  visibleChoiceTokens: ReadonlySet<string>,
  rawTranscript: string,
): "dung" | "sai" | null {
  if (predicatePolarity !== null) return predicatePolarity;
  if (visibleMarkerPolarity !== null) return visibleMarkerPolarity;
  if (!tail.trim()) return null;
  const normalizedTail = tokenizeVietnameseText(tail).join(" ");
  if (!normalizedTail || findRightmostCorrectionPivot(normalizedTail)) {
    return null;
  }
  return resolvePrefixTrueFalsePolarity(
    normalizedTail,
    choices,
    visibleChoiceTokens,
    rawTranscript,
  );
}

function resolveFragmentSingleChoiceId(
  fragment: string,
  choices: readonly ComprehensionChoiceUI[],
  rawTranscript: string,
  visibleChoiceTokens: ReadonlySet<string>,
): string | null {
  let candidateTokens: readonly string[] = tokenizeVietnameseText(fragment);
  if (candidateTokens.length === 0) return null;

  while (candidateTokens.length > 0) {
    const normalizedCandidate = candidateTokens.join(" ");
    const pivotMatch = findRightmostCorrectionPivot(normalizedCandidate);
    if (!pivotMatch) break;
    const tailAfterPivot = normalizedCandidate.slice(pivotMatch.end).trim();
    const tailCore = stripTrailingClaimParticles(
      tokenizeVietnameseText(tailAfterPivot),
    );
    if (tailCore.length > 0) {
      candidateTokens = tokenizeVietnameseText(tailAfterPivot);
    } else {
      const beforePivot = normalizedCandidate.slice(0, pivotMatch.idx).trim();
      candidateTokens = beforePivot ? tokenizeVietnameseText(beforePivot) : [];
    }
  }

  candidateTokens = stripTrailingSafeNham(
    candidateTokens,
    rawTranscript,
    visibleChoiceTokens,
  );
  if (candidateTokens.length === 0) return null;

  const candidateClause = candidateTokens.join(" ");
  if (hasNegationIntent(candidateClause, choices)) {
    return null;
  }

  const analysis = analyzeResolvedClause(candidateClause, true, choices);
  return analysis.type === "CHOICE" ? analysis.choice.id : null;
}

function areSameSingleChoiceFragments(
  leftFragment: string,
  rightFragment: string,
  choices: readonly ComprehensionChoiceUI[],
  rawTranscript: string,
  visibleChoiceTokens: ReadonlySet<string>,
): boolean {
  if (!leftFragment.trim() || !rightFragment.trim()) return false;
  const leftChoiceId = resolveFragmentSingleChoiceId(
    leftFragment,
    choices,
    rawTranscript,
    visibleChoiceTokens,
  );
  if (!leftChoiceId) return false;
  const rightChoiceId = resolveFragmentSingleChoiceId(
    rightFragment,
    choices,
    rawTranscript,
    visibleChoiceTokens,
  );
  return rightChoiceId !== null && leftChoiceId === rightChoiceId;
}

function extractSelfCorrectedTail(
  normalized: string,
  choices: readonly ComprehensionChoiceUI[],
  rawTranscript = normalized,
): {
  readonly clause: string;
  readonly hadRevision: boolean;
} {
  const visibleChoiceTokens = collectVisibleChoiceTokens(choices);
  let latestEnd = -1;
  let latestGuardedEnd = -1;
  let latestGuardedSamePolarityEnd = -1;
  let sawGuardedBareTrueFalseLa = false;
  let sawGuardedSamePolarityPivot = false;
  for (const pivot of CORRECTION_PIVOTS) {
    let searchFrom = normalized.length;
    while (searchFrom >= 0) {
      const idx = normalized.lastIndexOf(pivot, searchFrom);
      if (idx === -1) break;
      const end = idx + pivot.length;
      const hasLeftBoundary = idx === 0 || normalized[idx - 1] === " ";
      const hasRightBoundary =
        end === normalized.length || normalized[end] === " ";
      if (hasLeftBoundary && hasRightBoundary) {
        const tail = normalized.slice(end).trim();
        const tailTokens = tail.split(/\s+/u).filter(Boolean);
        const firstTailToken = tailTokens[0] ?? "";
        const isNegatedCo =
          firstTailToken === "có" &&
          (tailTokens.length > 1 || !visibleChoiceTokens.has("có"));
        const isNegatedInterjection =
          INTERJECTION_CORRECTION_PIVOTS.has(pivot) &&
          (INTERJECTION_NEG_CONTINUATIONS.has(firstTailToken) || isNegatedCo);

        let isGuardedTrueFalseMaLa = false;
        let isGuardedSamePolarityPivot = false;
        const prefixBeforePivot = normalized.slice(0, idx).trim();
        let retractedTargetForBareLa = prefixBeforePivot;
        if (prefixBeforePivot) {
          const prefixTokensForBareLa =
            tokenizeVietnameseText(prefixBeforePivot);
          const negIndicesForBareLa = findNegationMatchTokenIndices(
            prefixBeforePivot,
            choices,
          );
          if (negIndicesForBareLa.length > 0) {
            const minNegIdxForBareLa = Math.min(...negIndicesForBareLa);
            const afterNegForBareLa = extractAfterNegationFragment(
              prefixTokensForBareLa,
              minNegIdxForBareLa,
            );
            retractedTargetForBareLa = afterNegForBareLa
              ? afterNegForBareLa
              : prefixTokensForBareLa.slice(0, minNegIdxForBareLa).join(" ");
          }
        }
        const tailTokensForPivot = tokenizeVietnameseText(tail);
        const pivotPredicateTail = parseTrueFalsePredicateTail(
          tailTokensForPivot,
          visibleChoiceTokens,
          choices,
        );
        const tailCoreForPivot =
          stripTrailingClaimParticles(tailTokensForPivot);
        const tailLastForPivot =
          tailCoreForPivot[tailCoreForPivot.length - 1] ?? "";
        const tailVisibleMarkerPolarity: "dung" | "sai" | null =
          matchesVisibleMarkerChoiceLabel(tailTokensForPivot, choices) &&
          (visibleChoiceTokens.has("đúng") || visibleChoiceTokens.has("sai"))
            ? tailLastForPivot === "đúng" || tailLastForPivot === "dung"
              ? "dung"
              : tailLastForPivot === "sai"
                ? "sai"
                : null
            : null;
        const tailHasVisibleMarkerLa =
          (tailTokensForPivot[0] === "là" || tailTokensForPivot[0] === "la") &&
          tailVisibleMarkerPolarity !== null;
        const targetPolarity = resolveTailTrueFalsePolarity(
          tail,
          pivotPredicateTail?.polarity ?? null,
          tailVisibleMarkerPolarity,
          choices,
          visibleChoiceTokens,
          rawTranscript,
        );
        if (pivot === "mà là") {
          if (targetPolarity !== null) {
            const prefixTokens = prefixBeforePivot
              ? tokenizeVietnameseText(prefixBeforePivot)
              : [];
            const hasPauseBeforePivot =
              prefixTokens.length > 0 &&
              hasPauseBeforeTokenIndex(rawTranscript, prefixTokens.length);
            const negIndices = prefixBeforePivot
              ? findNegationMatchTokenIndices(prefixBeforePivot, choices)
              : [];
            const hasNegBeforePivot = negIndices.length > 0;
            const minNegIdx = hasNegBeforePivot ? Math.min(...negIndices) : -1;
            const beforeNegTokens = hasNegBeforePivot
              ? prefixTokens.slice(0, minNegIdx)
              : prefixTokens;
            let afterNegFragment = "";
            let hasRetractedChoiceAfterNeg = false;
            if (hasNegBeforePivot) {
              afterNegFragment = extractAfterNegationFragment(
                prefixTokens,
                minNegIdx,
              );
              hasRetractedChoiceAfterNeg = Boolean(
                afterNegFragment &&
                hasRetractedChoiceTarget(afterNegFragment, choices),
              );
            }
            const hasPauseBeforeNeg =
              hasNegBeforePivot &&
              beforeNegTokens.length > 0 &&
              hasPauseBeforeTokenIndex(rawTranscript, beforeNegTokens.length);
            const beforeNegHasCorrectnessClaim =
              beforeNegTokens.length > 0 &&
              hasCorrectnessClaimInRetractedPrefix(
                beforeNegTokens,
                choices,
                hasNegBeforePivot ? hasPauseBeforeNeg : hasPauseBeforePivot,
                hasRetractedChoiceAfterNeg,
              );
            const maLaPolaritySource = hasNegBeforePivot
              ? afterNegFragment || beforeNegTokens.join(" ")
              : prefixBeforePivot;
            const samePolarityMaLa =
              targetPolarity !== null &&
              Boolean(maLaPolaritySource) &&
              resolvePrefixTrueFalsePolarity(
                maLaPolaritySource,
                choices,
                visibleChoiceTokens,
                rawTranscript,
              ) === targetPolarity;
            const sameChoiceNegatedMaLa =
              hasNegBeforePivot &&
              Boolean(maLaPolaritySource) &&
              areSameSingleChoiceFragments(
                maLaPolaritySource,
                tail,
                choices,
                rawTranscript,
                visibleChoiceTokens,
              );
            if (samePolarityMaLa || sameChoiceNegatedMaLa) {
              isGuardedSamePolarityPivot = true;
              sawGuardedSamePolarityPivot = true;
              if (end > latestGuardedSamePolarityEnd) {
                latestGuardedSamePolarityEnd = end;
              }
            }
            if (pivotPredicateTail !== null) {
              isGuardedTrueFalseMaLa =
                beforeNegHasCorrectnessClaim ||
                pivotPredicateTail.hasChoiceMarker ||
                (hasNegBeforePivot && !hasPauseBeforePivot) ||
                samePolarityMaLa;
            } else if (tailVisibleMarkerPolarity !== null) {
              const afterNegTokens = afterNegFragment
                ? tokenizeVietnameseText(afterNegFragment)
                : [];
              const afterNegCoreTokens = stripTrailingClaimParticles(
                stripTrailingSafeNham(
                  afterNegTokens,
                  rawTranscript,
                  visibleChoiceTokens,
                ),
              );
              const afterNegHasCorrectnessClaim =
                afterNegTokens.length > 0 &&
                !matchesVisibleMarkerChoiceLabel(afterNegTokens, choices) &&
                endsWithChoiceMarkerCorrectnessClaim(afterNegTokens, true) > 0;
              const afterNegCrossesMarker = Boolean(
                afterNegFragment &&
                retractedCrossesTrueFalseChoiceMarker(
                  rawTranscript,
                  afterNegFragment,
                  pivot,
                  tail,
                  choices,
                  visibleChoiceTokens,
                ),
              );
              const afterNegIsSamePolarity =
                afterNegCoreTokens.length > 0 &&
                matchesVisibleMarkerChoiceLabel(afterNegCoreTokens, choices) &&
                ((tailVisibleMarkerPolarity === "dung" &&
                  (afterNegCoreTokens[afterNegCoreTokens.length - 1] ===
                    "đúng" ||
                    afterNegCoreTokens[afterNegCoreTokens.length - 1] ===
                      "dung")) ||
                  (tailVisibleMarkerPolarity === "sai" &&
                    afterNegCoreTokens[afterNegCoreTokens.length - 1] ===
                      "sai"));
              isGuardedTrueFalseMaLa =
                beforeNegHasCorrectnessClaim ||
                afterNegHasCorrectnessClaim ||
                afterNegCrossesMarker ||
                afterNegIsSamePolarity ||
                samePolarityMaLa;
            } else {
              isGuardedTrueFalseMaLa =
                beforeNegHasCorrectnessClaim || samePolarityMaLa;
            }
          } else if (prefixBeforePivot) {
            const prefixTokens = tokenizeVietnameseText(prefixBeforePivot);
            const negIndices = findNegationMatchTokenIndices(
              prefixBeforePivot,
              choices,
            );
            if (negIndices.length > 0) {
              const minNegIdx = Math.min(...negIndices);
              const afterNeg = extractAfterNegationFragment(
                prefixTokens,
                minNegIdx,
              );
              const polaritySource = afterNeg
                ? afterNeg
                : prefixTokens.slice(0, minNegIdx).join(" ");
              if (
                polaritySource &&
                areSameSingleChoiceFragments(
                  polaritySource,
                  tail,
                  choices,
                  rawTranscript,
                  visibleChoiceTokens,
                )
              ) {
                isGuardedSamePolarityPivot = true;
                sawGuardedSamePolarityPivot = true;
                if (end > latestGuardedSamePolarityEnd) {
                  latestGuardedSamePolarityEnd = end;
                }
              }
            }
          }
        } else if (prefixBeforePivot) {
          const prefixTokens = tokenizeVietnameseText(prefixBeforePivot);
          const negIndices = findNegationMatchTokenIndices(
            prefixBeforePivot,
            choices,
          );
          let polaritySource = prefixBeforePivot;
          if (negIndices.length > 0) {
            const minNegIdx = Math.min(...negIndices);
            const afterNeg = extractAfterNegationFragment(
              prefixTokens,
              minNegIdx,
            );
            polaritySource = afterNeg
              ? afterNeg
              : prefixTokens.slice(0, minNegIdx).join(" ");
            retractedTargetForBareLa = polaritySource;
          }
          const prefixPolarity =
            targetPolarity !== null && polaritySource
              ? resolvePrefixTrueFalsePolarity(
                  polaritySource,
                  choices,
                  visibleChoiceTokens,
                  rawTranscript,
                )
              : null;
          const isSameChoiceNegatedPivot =
            negIndices.length > 0 &&
            Boolean(polaritySource) &&
            areSameSingleChoiceFragments(
              polaritySource,
              tail,
              choices,
              rawTranscript,
              visibleChoiceTokens,
            );
          if (
            (prefixPolarity !== null && prefixPolarity === targetPolarity) ||
            isSameChoiceNegatedPivot
          ) {
            isGuardedSamePolarityPivot = true;
            sawGuardedSamePolarityPivot = true;
            if (end > latestGuardedSamePolarityEnd) {
              latestGuardedSamePolarityEnd = end;
            }
          }
        }
        const isGuardedTrueFalseClaimPivot =
          (pivot === "ý con là" ||
            pivot === "ý bé là" ||
            pivot === "ý em là") &&
          isUnnegatedCorrectnessClaim(
            tokenizeVietnameseText(`${pivot} ${tail}`),
            choices,
            visibleChoiceTokens,
          );
        if (isGuardedTrueFalseClaimPivot) {
          sawGuardedSamePolarityPivot = true;
        }
        const isGuardedBareTrueFalseLa =
          pivot !== "mà là" &&
          (Boolean(pivotPredicateTail?.hasLeadingLa) ||
            tailHasVisibleMarkerLa) &&
          (!retractedTargetForBareLa ||
            !hasRetractedChoiceTarget(retractedTargetForBareLa, choices));
        if (isGuardedBareTrueFalseLa) {
          sawGuardedBareTrueFalseLa = true;
        }
        if (
          isGuardedTrueFalseMaLa ||
          isGuardedBareTrueFalseLa ||
          isGuardedSamePolarityPivot ||
          isGuardedTrueFalseClaimPivot
        ) {
          if (end > latestGuardedEnd) {
            latestGuardedEnd = end;
          }
        }

        if (
          !isNegatedInterjection &&
          !isGuardedTrueFalseMaLa &&
          !isGuardedBareTrueFalseLa &&
          !isGuardedSamePolarityPivot &&
          !isGuardedTrueFalseClaimPivot &&
          end > latestEnd
        ) {
          latestEnd = end;
          break;
        }
      }
      searchFrom = idx - 1;
    }
  }
  if (latestEnd !== -1 && latestEnd > latestGuardedEnd) {
    const tail = normalized.slice(latestEnd).trim();
    if (tail && hasCorrectedTailContent(tail, choices)) {
      return { clause: tail, hadRevision: true };
    }
  }

  // Unanchored negation + positive correction:
  // "không phải A, chọn C", "không phải A, đáp án C", "đừng chọn A, chọn C", "bỏ A chọn C",
  // "con chọn A, không phải A mà C", "không phải A mà C".
  // Scan all negation prefixes & positive pivots so earlier linking/marker tokens
  // (e.g. "không phải là đáp án A, chọn C" or pure negations like "không phải là đáp án A")
  // never prematurely split and hijack the negated choice.
  const negPrefixRe =
    /(?:^|\s)(?:(?:không|chẳng)\s+(?:(?:con|bé|em)\s+)?(?:chọn|phải|lấy|đúng)|đừng\s+(?:(?:con|bé|em)\s+)?(?:chọn|lấy)|chớ\s+(?:(?:con|bé|em)\s+)?(?:chọn|lấy|phải)|đâu\s+phải|chưa\s+(?:(?:con|bé|em)\s+)?(?:chọn|phải|lấy)|bỏ(?!\s+qua(?:\s|$))|(?:khong|chang)\s+(?:(?:con|be|em)\s+)?(?:chon|phai|lay)|dung\s+(?:(?:con|be|em)\s+)?(?:chon|lay)|dau\s+phai|chua\s+(?:(?:con|be|em)\s+)?(?:chon|phai|lay))\s+/gu;
  const positivePivotRe =
    /(?<=^|\s)(?:(?:mà\s+)?(?:(?:con|bé|em)\s+)?(?:(?:chọn(?:\s+lại)?|là)\s+|(?=(?:đáp\s+án|phương\s+án|lựa\s+chọn|câu)\s+))|mà\s+|(?:ma\s+)?(?:(?:con|be|em)\s+)?(?:(?:chon(?:\s+lai)?|la)\s+|(?=(?:dap\s+an|phuong\s+an|lua\s+chon|cau)\s+)))/gu;

  let negMatch: RegExpExecArray | null;
  while ((negMatch = negPrefixRe.exec(normalized)) !== null) {
    const prefixBeforeNeg = normalized.slice(0, negMatch.index).trim();
    const prefixTokens = prefixBeforeNeg
      ? tokenizeVietnameseText(prefixBeforeNeg)
      : [];
    const hasPauseBeforeNeg =
      prefixTokens.length > 0 &&
      hasPauseBeforeTokenIndex(rawTranscript, prefixTokens.length);
    const rest = normalized.slice(negPrefixRe.lastIndex);
    positivePivotRe.lastIndex = 0;
    let pivotMatch: RegExpExecArray | null;
    while ((pivotMatch = positivePivotRe.exec(rest)) !== null) {
      const retracted = rest.slice(0, pivotMatch.index).trim();
      const tail = rest.slice(positivePivotRe.lastIndex).trim();
      const tailStartOffset = negPrefixRe.lastIndex + positivePivotRe.lastIndex;
      const tailSpansGuardedSamePolarityPivot =
        latestGuardedSamePolarityEnd > tailStartOffset;
      const retractedHasChoiceTarget = Boolean(
        retracted && hasRetractedChoiceTarget(retracted, choices),
      );
      const prefixHasCorrectnessClaim =
        prefixTokens.length > 0 &&
        hasCorrectnessClaimInRetractedPrefix(
          prefixTokens,
          choices,
          hasPauseBeforeNeg,
          retractedHasChoiceTarget,
        );
      const pivotRaw = pivotMatch[0].trim();
      const pivotTokens = pivotRaw ? pivotRaw.split(/\s+/u) : [];
      const rawLastPivotToken = pivotTokens[pivotTokens.length - 1] ?? "";
      const lastPivotToken =
        (rawLastPivotToken === "lại" || rawLastPivotToken === "lai") &&
        pivotTokens.length >= 2
          ? pivotTokens[pivotTokens.length - 2]
          : rawLastPivotToken;
      const pivotHasSubjectPrefix = pivotTokens
        .slice(0, -1)
        .some((token) => SUBJECT_PRONOUN_TOKENS.has(token));
      const retractedEndsWithDau = /(?:^|\s)(?:đâu|dau)$/u.test(retracted);
      const hasPauseAfterDau =
        retractedEndsWithDau &&
        hasPauseBetweenTrailingTokenAndPivot(
          rawTranscript,
          retracted,
          pivotRaw,
          ["đâu", "dau"],
        );
      const retractedEndsWithKhong = /(?:^|\s)(?:không|khong)$/u.test(
        retracted,
      );
      const hasPauseAfterKhong =
        retractedEndsWithKhong &&
        hasPauseBetweenTrailingTokenAndPivot(
          rawTranscript,
          retracted,
          pivotRaw,
          ["không", "khong"],
        );
      const tailTokens = tokenizeVietnameseText(tail);
      const predicateTail = parseTrueFalsePredicateTail(
        tailTokens,
        visibleChoiceTokens,
        choices,
      );
      const tailCoreTokens = stripTrailingClaimParticles(tailTokens);
      const tailLastToken = tailCoreTokens[tailCoreTokens.length - 1] ?? "";
      const tailVisibleMarkerPolarity: "dung" | "sai" | null =
        matchesVisibleMarkerChoiceLabel(tailTokens, choices) &&
        (visibleChoiceTokens.has("đúng") || visibleChoiceTokens.has("sai"))
          ? tailLastToken === "đúng" || tailLastToken === "dung"
            ? "dung"
            : tailLastToken === "sai"
              ? "sai"
              : null
          : null;
      const isTrueFalseTail =
        predicateTail !== null || tailVisibleMarkerPolarity !== null;
      const beforePivotTokens = tokenizeVietnameseText(
        normalized.slice(0, negPrefixRe.lastIndex + pivotMatch.index),
      );
      const hasPauseBeforePivotTail =
        hasPauseBetweenTokens(
          rawTranscript,
          retracted,
          `${pivotRaw} ${tail}`,
        ) ||
        (beforePivotTokens.length > 0 &&
          hasPauseBeforeTokenIndex(rawTranscript, beforePivotTokens.length));
      const isSplitLuaChon =
        pivotTokens.length === 1 &&
        (lastPivotToken === "chọn" || lastPivotToken === "chon") &&
        /(?:^|\s)(?:lựa|lua)$/u.test(retracted);
      const retractedCrossedMaLa = /(?:^|\s)(?:mà\s+là|ma\s+la)(?:\s|$)/u.test(
        retracted,
      );
      const isExplicitPausedChon =
        (lastPivotToken === "chọn" || lastPivotToken === "chon") &&
        !predicateTail?.hasLeadingLa &&
        !predicateTail?.hasChoiceMarker &&
        hasPauseBeforePivotTail;
      const retractedCrossedChoiceMarker =
        isTrueFalseTail &&
        !isExplicitPausedChon &&
        retractedCrossesTrueFalseChoiceMarker(
          rawTranscript,
          retracted,
          pivotRaw,
          tail,
          choices,
          visibleChoiceTokens,
        );
      const retractedCoreTokens = stripTrailingClaimParticles(
        stripTrailingSafeNham(
          tokenizeVietnameseText(retracted),
          rawTranscript,
          visibleChoiceTokens,
        ),
      );
      const targetPolarity = resolveTailTrueFalsePolarity(
        tail,
        predicateTail?.polarity ?? null,
        tailVisibleMarkerPolarity,
        choices,
        visibleChoiceTokens,
        rawTranscript,
      );
      const isOppositeTrueFalseRetraction =
        targetPolarity !== null &&
        ((retractedCoreTokens.length === 1 &&
          ((targetPolarity === "dung" && retractedCoreTokens[0] === "sai") ||
            (targetPolarity === "sai" &&
              (retractedCoreTokens[0] === "đúng" ||
                retractedCoreTokens[0] === "dung")))) ||
          (tailVisibleMarkerPolarity !== null &&
            matchesVisibleMarkerChoiceLabel(retractedCoreTokens, choices) &&
            ((tailVisibleMarkerPolarity === "dung" &&
              retractedCoreTokens[retractedCoreTokens.length - 1] === "sai") ||
              (tailVisibleMarkerPolarity === "sai" &&
                (retractedCoreTokens[retractedCoreTokens.length - 1] ===
                  "đúng" ||
                  retractedCoreTokens[retractedCoreTokens.length - 1] ===
                    "dung")))));
      const retractedTrueFalsePolarity =
        targetPolarity !== null && retracted
          ? resolvePrefixTrueFalsePolarity(
              retracted,
              choices,
              visibleChoiceTokens,
              rawTranscript,
            )
          : null;
      const isSamePolarityVisibleMarkerRetraction =
        (targetPolarity !== null &&
          retractedTrueFalsePolarity !== null &&
          retractedTrueFalsePolarity === targetPolarity) ||
        (tailVisibleMarkerPolarity !== null &&
          matchesVisibleMarkerChoiceLabel(retractedCoreTokens, choices) &&
          ((tailVisibleMarkerPolarity === "dung" &&
            (retractedCoreTokens[retractedCoreTokens.length - 1] === "đúng" ||
              retractedCoreTokens[retractedCoreTokens.length - 1] ===
                "dung")) ||
            (tailVisibleMarkerPolarity === "sai" &&
              retractedCoreTokens[retractedCoreTokens.length - 1] === "sai")));
      const isSameChoiceNegPrefixRetraction = areSameSingleChoiceFragments(
        retracted,
        tail,
        choices,
        rawTranscript,
        visibleChoiceTokens,
      );
      const isTrueFalsePredicateTarget =
        isTrueFalseTail &&
        !isExplicitPausedChon &&
        (prefixHasCorrectnessClaim ||
          Boolean(predicateTail?.hasChoiceMarker) ||
          Boolean(predicateTail?.hasLeadingLa) ||
          retractedCrossedMaLa ||
          retractedCrossedChoiceMarker ||
          ((lastPivotToken === "là" || lastPivotToken === "la") &&
            (!hasPauseBeforePivotTail || !isOppositeTrueFalseRetraction)));
      const hasExactSaiChoice = choices.some(
        (c) => tokenizeVietnameseText(c.label).join(" ") === "sai",
      );
      const pureMarkerStart =
        retractedCoreTokens[0] === "là" || retractedCoreTokens[0] === "la"
          ? 1
          : 0;
      const isPureMarkerSaiOppositeChon =
        isExplicitPausedChon &&
        predicateTail !== null &&
        predicateTail.polarity === "dung" &&
        hasExactSaiChoice &&
        retractedCoreTokens.length - pureMarkerStart >= 2 &&
        retractedCoreTokens[retractedCoreTokens.length - 1] === "sai" &&
        matchTrueFalseChoiceMarkerLengthAt(
          retractedCoreTokens,
          pureMarkerStart,
        ) ===
          retractedCoreTokens.length - 1 - pureMarkerStart;
      const effectiveRetractedHasChoiceTarget =
        retractedHasChoiceTarget || isPureMarkerSaiOppositeChon;
      const hasMaLaInTail =
        containsTokenSubsequence(tailTokens, ["mà", "là"]) ||
        containsTokenSubsequence(tailTokens, ["ma", "la"]);
      const isZeroWidthLookaheadBlockedTail =
        pivotRaw === "" &&
        (/(?:^|\s)(?:chọn|chon|là|la|mà|ma)$/u.test(retracted) ||
          hasMaLaInTail ||
          isUnnegatedCorrectnessClaim(
            tailTokens,
            choices,
            visibleChoiceTokens,
          ));
      const pivotTailVerb =
        !(
          ((pivotHasSubjectPrefix || hasPauseAfterDau) &&
            retractedEndsWithDau) ||
          (hasPauseAfterKhong && retractedEndsWithKhong)
        ) &&
        (lastPivotToken === "chọn" ||
          lastPivotToken === "chon" ||
          lastPivotToken === "là" ||
          lastPivotToken === "la")
          ? lastPivotToken
          : "";
      if (
        retracted &&
        tail &&
        !tailSpansGuardedSamePolarityPivot &&
        !isSplitLuaChon &&
        !(retractedEndsWithDau && !hasPauseAfterDau) &&
        !isTrueFalsePredicateTarget &&
        !isSamePolarityVisibleMarkerRetraction &&
        !isSameChoiceNegPrefixRetraction &&
        !isZeroWidthLookaheadBlockedTail &&
        !hasEmbeddedNegationInRetracted(retracted, pivotTailVerb, choices) &&
        !hasNegationIntent(tail, choices) &&
        !hasEmbeddedNegationInRetracted(tail, "", choices, false) &&
        effectiveRetractedHasChoiceTarget &&
        hasCorrectedTailContent(tail, choices)
      ) {
        return { clause: tail, hadRevision: true };
      }
      if (pivotMatch[0].length === 0) {
        positivePivotRe.lastIndex += 1;
      }
    }
  }

  // Retracted-prefix correction: "A, không, con chọn B" or "A, không phải, chọn B".
  // Requires real retracted choice target BEFORE "không" plus an explicit pause
  // after the negation ("không" / "không phải"), plus either explicit "phải"/"phai"
  // or a pause after the retracted prefix, while blocking unpunctuated leading
  // "a khong ..." interjections & correctness claims.
  const prefixRetractMatch =
    /^(.+?)\s+(?:không|khong)(?:\s+(phải|phai))?\s+(?:(?:con|bé|em|be)\s+)?(?:(chọn(?:\s+lại)?|chon(?:\s+lai)?|là|la)\s+|(?=(?:đáp\s+án|phương\s+án|lựa\s+chọn|câu|dap\s+an|phuong\s+an|lua\s+chon|cau)\s+))(.+)$/u.exec(
      normalized,
    );
  if (prefixRetractMatch?.[1] && prefixRetractMatch?.[4]) {
    const retractedPrefix = prefixRetractMatch[1];
    const hasExplicitPhai = Boolean(prefixRetractMatch[2]);
    const pivotVerb = prefixRetractMatch[3] ?? "";
    const tail = prefixRetractMatch[4].trim();
    const retractedTokens = tokenizeVietnameseText(retractedPrefix);
    const hasPauseAfterRetracted = hasPauseBeforeTokenIndex(
      rawTranscript,
      retractedTokens.length,
    );
    const hasPauseAfterNegation = hasPauseBeforeTokenIndex(
      rawTranscript,
      retractedTokens.length + (hasExplicitPhai ? 2 : 1),
    );
    const nonFillerRetracted = retractedTokens.filter(
      (t) => !FILLER_OR_POLITE_WORDS.has(t),
    );
    const isUnpunctuatedBareA =
      nonFillerRetracted.length === 1 &&
      nonFillerRetracted[0] === "a" &&
      !hasPauseAfterRetracted;
    const tailTokensForPrefixRetract = tokenizeVietnameseText(tail);
    const tailPredicate = parseTrueFalsePredicateTail(
      tailTokensForPrefixRetract,
      visibleChoiceTokens,
      choices,
    );
    const tailCoreForPrefixRetract = stripTrailingClaimParticles(
      tailTokensForPrefixRetract,
    );
    const tailLastForPrefixRetract =
      tailCoreForPrefixRetract[tailCoreForPrefixRetract.length - 1] ?? "";
    const tailVisibleMarkerPolarityForPrefixRetract: "dung" | "sai" | null =
      matchesVisibleMarkerChoiceLabel(tailTokensForPrefixRetract, choices) &&
      (visibleChoiceTokens.has("đúng") || visibleChoiceTokens.has("sai"))
        ? tailLastForPrefixRetract === "đúng" ||
          tailLastForPrefixRetract === "dung"
          ? "dung"
          : tailLastForPrefixRetract === "sai"
            ? "sai"
            : null
        : null;
    const prefixRetractTailPolarity = resolveTailTrueFalsePolarity(
      tail,
      tailPredicate?.polarity ?? null,
      tailVisibleMarkerPolarityForPrefixRetract,
      choices,
      visibleChoiceTokens,
      rawTranscript,
    );
    const prefixRetractSourcePolarity =
      prefixRetractTailPolarity !== null
        ? resolvePrefixTrueFalsePolarity(
            retractedPrefix,
            choices,
            visibleChoiceTokens,
            rawTranscript,
          )
        : null;
    const isSamePolarityPrefixRetract =
      prefixRetractTailPolarity !== null &&
      prefixRetractSourcePolarity !== null &&
      prefixRetractSourcePolarity === prefixRetractTailPolarity;
    const isSameChoicePrefixRetract = areSameSingleChoiceFragments(
      retractedPrefix,
      tail,
      choices,
      rawTranscript,
      visibleChoiceTokens,
    );
    const isTrueFalseInversion =
      tailPredicate !== null &&
      (tailPredicate.hasLeadingLa ||
        tailPredicate.hasChoiceMarker ||
        pivotVerb === "là" ||
        pivotVerb === "la");
    if (
      hasPauseAfterNegation &&
      (hasExplicitPhai || hasPauseAfterRetracted) &&
      !isUnpunctuatedBareA &&
      !isTrueFalseInversion &&
      !isSamePolarityPrefixRetract &&
      !isSameChoicePrefixRetract &&
      !hasCorrectnessClaimInRetractedPrefix(
        retractedTokens,
        choices,
        hasPauseAfterRetracted,
      ) &&
      !hasEmbeddedNegationInRetracted(retractedPrefix, "", choices) &&
      !hasNegationIntent(tail, choices) &&
      !hasEmbeddedNegationInRetracted(tail, "", choices, false) &&
      hasRetractedChoiceTarget(retractedPrefix, choices) &&
      hasCorrectedTailContent(tail, choices)
    ) {
      return { clause: tail, hadRevision: true };
    }
  }

  if (
    (sawGuardedBareTrueFalseLa || sawGuardedSamePolarityPivot) &&
    !hasNegationIntent(normalized, choices)
  ) {
    return { clause: "", hadRevision: false };
  }

  return { clause: normalized, hadRevision: false };
}

function collectVisibleChoiceTokens(
  choices: readonly ComprehensionChoiceUI[],
): Set<string> {
  const tokens = new Set<string>();
  for (const choice of choices) {
    for (const token of tokenizeVietnameseText(choice.label)) {
      tokens.add(token);
    }
  }
  return tokens;
}

function hasExplicitChoiceMarkerBefore(
  tokens: readonly string[],
  index: number,
): boolean {
  let cursor = index - 1;
  if (cursor >= 0 && tokens[cursor] === "là") {
    cursor -= 1;
  }
  if (cursor < 0) return false;
  if (SINGLE_TOKEN_EXPLICIT_MARKERS.has(tokens[cursor])) {
    return true;
  }
  return (
    cursor >= 1 &&
    tokens[cursor] === "án" &&
    (tokens[cursor - 1] === "đáp" || tokens[cursor - 1] === "phương")
  );
}

function hasAnyExplicitChoiceMarker(tokens: readonly string[]): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (
      SINGLE_TOKEN_EXPLICIT_MARKERS.has(token) ||
      token === "số" ||
      token === "thứ"
    ) {
      return true;
    }
    if (
      i + 1 < tokens.length &&
      (token === "đáp" || token === "phương") &&
      tokens[i + 1] === "án"
    ) {
      return true;
    }
  }
  return false;
}

function resolveLetterIndexAt(
  tokens: readonly string[],
  tokenIndex: number,
  choicesLength: number,
  visibleChoiceTokens: ReadonlySet<string>,
): number {
  const token = tokens[tokenIndex];
  if (!token) return -1;
  const hasExplicitMarker = hasExplicitChoiceMarkerBefore(tokens, tokenIndex);
  const inVisibleChoice = visibleChoiceTokens.has(token);
  const limit = Math.min(choicesLength, PRIMARY_LETTER_ALIASES.length);
  for (let idx = 0; idx < limit; idx += 1) {
    if (PRIMARY_LETTER_ALIASES[idx].includes(token)) {
      const isSingleAsciiLetter = /^[a-d]$/u.test(token);
      // Multi-character Vietnamese letter aliases ("bê", "ây", "xê", "đê", ...)
      // must never hijack as letters when that word appears in visible options.
      // Single ASCII letters ("a"/"b"/"c"/"d") still resolve when explicitly marked.
      if (!inVisibleChoice || (isSingleAsciiLetter && hasExplicitMarker)) {
        return idx;
      }
      return -1;
    }
  }
  // Contextual GDPT 2018 phonics ("bờ"/"cờ"/"bi"/"xi"/...) match bare OR marked
  // ONLY when absent from visible choice labels ("Lá cờ", "Bờ sông", "Viên bi").
  const contextualLimit = Math.min(
    choicesLength,
    CONTEXTUAL_PHONICS_LETTER_ALIASES.length,
  );
  for (let idx = 0; idx < contextualLimit; idx += 1) {
    if (CONTEXTUAL_PHONICS_LETTER_ALIASES[idx].includes(token)) {
      return !inVisibleChoice ? idx : -1;
    }
  }
  // Homophone nouns/particles ("à/á/ả/ã/ạ", "dê", "xe", "se", "be") require
  // an explicit marker AND absence from visible options.
  if (hasExplicitMarker && !inVisibleChoice) {
    const homophoneLimit = Math.min(
      choicesLength,
      HOMOPHONE_LETTER_ALIASES.length,
    );
    for (let idx = 0; idx < homophoneLimit; idx += 1) {
      if (HOMOPHONE_LETTER_ALIASES[idx].includes(token)) {
        return idx;
      }
    }
  }
  return -1;
}

function matchLetterIndex(
  tokens: readonly string[],
  choices: readonly ComprehensionChoiceUI[],
  visibleChoiceTokens: ReadonlySet<string>,
): {
  index: number | "ambiguous" | -1;
  hasExplicitMarker: boolean;
  matchedTokensInVisibleChoices: boolean;
} {
  const maxTokens = hasAnyExplicitChoiceMarker(tokens) ? 16 : 8;
  if (!tokens.length || tokens.length > maxTokens) {
    return {
      index: -1,
      hasExplicitMarker: false,
      matchedTokensInVisibleChoices: false,
    };
  }
  if (tokens.includes("hay") || tokens.includes("hoặc")) {
    return {
      index: "ambiguous",
      hasExplicitMarker: false,
      matchedTokensInVisibleChoices: false,
    };
  }

  const matchedIndexes = new Set<number>();
  let hasExplicitMarker = false;
  let matchedTokensInVisibleChoices = false;
  let unknownNonPrefix = 0;

  const foldedVisibleChoiceTokens = new Set<string>();
  for (const tok of visibleChoiceTokens) {
    foldedVisibleChoiceTokens.add(stripVietnameseDiacritics(tok));
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (CHOICE_MARKER_TOKENS.has(token)) hasExplicitMarker = true;
    const found = resolveLetterIndexAt(
      tokens,
      i,
      choices.length,
      visibleChoiceTokens,
    );
    if (found >= 0) {
      matchedIndexes.add(found);
      if (visibleChoiceTokens.has(token)) {
        matchedTokensInVisibleChoices = true;
      }
    } else if (!CHOICE_PREFIX_WORDS.has(token)) {
      const isFoldedMarkerOrPrefix =
        (token === "chon" ||
          token === "cau" ||
          token === "la" ||
          (token === "lua" && tokens[i + 1] === "chon") ||
          isFoldedMarkerPairAt(tokens, i)) &&
        !foldedVisibleChoiceTokens.has(token);
      if (!isFoldedMarkerOrPrefix) {
        unknownNonPrefix += 1;
      }
    }
  }

  if (matchedIndexes.size > 1) {
    return {
      index: "ambiguous",
      hasExplicitMarker,
      matchedTokensInVisibleChoices,
    };
  }
  if (matchedIndexes.size === 1 && unknownNonPrefix === 0) {
    return {
      index: [...matchedIndexes][0],
      hasExplicitMarker,
      matchedTokensInVisibleChoices,
    };
  }
  return {
    index: -1,
    hasExplicitMarker,
    matchedTokensInVisibleChoices,
  };
}

function matchOrdinalIndex(
  tokens: readonly string[],
  choices: readonly ComprehensionChoiceUI[],
): number | "ambiguous" | -1 {
  const maxTokens = hasAnyExplicitChoiceMarker(tokens) ? 16 : 8;
  if (!tokens.length || tokens.length > maxTokens) return -1;
  if (tokens.includes("hay") || tokens.includes("hoặc")) return "ambiguous";

  // Require an explicit marker ("câu", "đáp án", "số", "chọn", "thứ") so
  // numeric option labels ("1", "2", "3") are matched as content when bare.
  const hasMarker = tokens.some((t) =>
    ["câu", "số", "thứ", "chọn", "án"].includes(t),
  );
  if (!hasMarker) return -1;

  const matchedIndexes = new Set<number>();
  let unknownNonPrefix = 0;
  for (const token of tokens) {
    let found = -1;
    for (let idx = 0; idx < ORDINAL_ALIASES.length; idx += 1) {
      if (idx < choices.length && ORDINAL_ALIASES[idx].includes(token)) {
        found = idx;
        break;
      }
    }
    if (found >= 0) {
      matchedIndexes.add(found);
    } else if (!CHOICE_PREFIX_WORDS.has(token)) {
      unknownNonPrefix += 1;
    }
  }

  if (matchedIndexes.size > 1) return "ambiguous";
  if (matchedIndexes.size === 1 && unknownNonPrefix === 0) {
    return [...matchedIndexes][0];
  }
  return -1;
}

function matchContentChoice(
  tokens: readonly string[],
  choices: readonly ComprehensionChoiceUI[],
):
  | { kind: "unique"; choice: ComprehensionChoiceUI }
  | { kind: "ambiguous"; candidates: readonly ComprehensionChoiceUI[] }
  | { kind: "none" } {
  if (!tokens.length) return { kind: "none" };
  const rawVisibleTokens = collectVisibleChoiceTokens(choices);
  const preserveNumericOne = rawVisibleTokens.has("1");
  const useDigitNormalization = [...rawVisibleTokens].some((t) =>
    /^\d+$/u.test(t),
  );
  const normalizeChoiceToken = useDigitNormalization
    ? normalizeContentToken
    : (t: string) => t;

  const strippedTokens = tokens.filter((t) => !CHOICE_PREFIX_WORDS.has(t));
  const rawSpokenAfterPrefix = strippedTokens.length ? strippedTokens : tokens;
  const evalTokens = rawSpokenAfterPrefix.map(normalizeChoiceToken);
  // Filter Vietnamese classifiers BEFORE numeric ("một" -> "1") normalization
  // (unless "1" is literally present in a visible choice label, preserving NUMERIC_CHOICES)
  // so utterances like "một chú chim" strip both "một" and "chú" to ["chim"],
  // while bare classifiers like "bạn" / "con" / "ông" remain blocked.
  const distinctiveSpokenTokens = rawSpokenAfterPrefix
    .filter(
      (t) =>
        !CONTENT_CLASSIFIER_WORDS.has(t) || (preserveNumericOne && t === "một"),
    )
    .map(normalizeChoiceToken);
  const fullTokens = tokens.map(normalizeChoiceToken);
  const evalSet = new Set(evalTokens);
  const distinctiveSpokenSet = new Set(distinctiveSpokenTokens);
  const fullJoined = fullTokens.join(" ");
  const strippedJoined = evalTokens.join(" ");
  const distinctiveSpokenJoined = distinctiveSpokenTokens.join(" ");

  const findWrappedExactLabelMatch = (
    haystack: readonly string[],
    needle: readonly string[],
  ): boolean => {
    if (needle.length === 0 || needle.length > haystack.length) return false;
    for (let start = 0; start <= haystack.length - needle.length; start += 1) {
      let matchesAll = true;
      for (let j = 0; j < needle.length; j += 1) {
        if (haystack[start + j] !== needle[j]) {
          matchesAll = false;
          break;
        }
      }
      if (!matchesAll) continue;
      const beforeValid = haystack
        .slice(0, start)
        .every((t) => CHOICE_PREFIX_WORDS.has(t));
      const afterValid = haystack
        .slice(start + needle.length)
        .every((t) => FILLER_OR_POLITE_WORDS.has(t));
      if (beforeValid && afterValid) {
        return true;
      }
    }
    return false;
  };

  const fullExactMatches: Array<{
    choice: ComprehensionChoiceUI;
    labelTokens: readonly string[];
    isUnstrippedExact: boolean;
    isWrappedOrFullExact: boolean;
    matchedViaDistinctiveOnly: boolean;
  }> = [];
  const analyzedChoices: Array<{
    choice: ComprehensionChoiceUI;
    meaningfulLabelSet: ReadonlySet<string>;
    distinctiveSet: ReadonlySet<string>;
  }> = [];
  const contiguousMatches: Array<{
    choice: ComprehensionChoiceUI;
    labelTokens: readonly string[];
    score: number;
  }> = [];
  let best: { choice: ComprehensionChoiceUI; score: number } | null = null;
  let secondScore = 0;
  const candidatesSharingToken: ComprehensionChoiceUI[] = [];

  for (const choice of choices) {
    const rawLabelTokens = tokenizeVietnameseText(choice.label);
    if (!rawLabelTokens.length) continue;
    const labelTokens = rawLabelTokens.map(normalizeChoiceToken);

    // Strip filler/polite words first so `candidatesSharingToken` keeps shared
    // classifier tokens like "Bạn" ambiguous across choices ("Bạn Lan" / "Bạn An").
    const rawMeaningfulLabelTokens = rawLabelTokens.filter(
      (t) => !FILLER_OR_POLITE_WORDS.has(t),
    );
    const meaningfulLabelTokens =
      rawMeaningfulLabelTokens.map(normalizeChoiceToken);
    const rawStrippedLabelTokens = rawMeaningfulLabelTokens.length
      ? rawMeaningfulLabelTokens
      : rawLabelTokens;
    const strippedLabelTokens =
      rawStrippedLabelTokens.map(normalizeChoiceToken);
    const filteredDistinctiveLabelTokens = rawStrippedLabelTokens
      .filter(
        (t) =>
          !CONTENT_CLASSIFIER_WORDS.has(t) ||
          (preserveNumericOne && t === "một"),
      )
      .map(normalizeChoiceToken);
    const distinctiveLabelTokens = filteredDistinctiveLabelTokens.length
      ? filteredDistinctiveLabelTokens
      : strippedLabelTokens;

    analyzedChoices.push({
      choice,
      meaningfulLabelSet: new Set(meaningfulLabelTokens),
      distinctiveSet: new Set(distinctiveLabelTokens),
    });

    if (
      meaningfulLabelTokens.some((t) => evalSet.has(t)) &&
      evalTokens.some((t) => meaningfulLabelTokens.includes(t))
    ) {
      candidatesSharingToken.push(choice);
    }

    const labelJoined = labelTokens.join(" ");
    const strippedLabelJoined = strippedLabelTokens.join(" ");
    const distinctiveLabelJoined = distinctiveLabelTokens.join(" ");
    const isBareHomophoneSingleToken =
      tokens.length === 1 && isAnyHomophoneLetterAlias(tokens[0]);
    const isWrappedExact = findWrappedExactLabelMatch(fullTokens, labelTokens);
    const isDirectUnstrippedExact =
      fullJoined === labelJoined ||
      strippedJoined === labelJoined ||
      isWrappedExact;
    const isStrippedLabelExact =
      !isBareHomophoneSingleToken &&
      strippedLabelTokens.length < labelTokens.length &&
      strippedJoined === strippedLabelJoined;
    const isDistinctiveLabelExact =
      !isBareHomophoneSingleToken &&
      distinctiveSpokenTokens.length >= 2 &&
      distinctiveLabelTokens.length < labelTokens.length &&
      distinctiveSpokenJoined === distinctiveLabelJoined;
    const isFullExact =
      isDirectUnstrippedExact ||
      isStrippedLabelExact ||
      isDistinctiveLabelExact;
    const isUnstrippedExact =
      isDirectUnstrippedExact ||
      (isFullExact && containsTokenSubsequence(fullTokens, labelTokens));

    if (isFullExact) {
      fullExactMatches.push({
        choice,
        labelTokens,
        isUnstrippedExact,
        isWrappedOrFullExact: fullJoined === labelJoined || isWrappedExact,
        matchedViaDistinctiveOnly:
          !isDirectUnstrippedExact &&
          !isStrippedLabelExact &&
          isDistinctiveLabelExact,
      });
    }

    const isContiguous =
      isFullExact ||
      (labelTokens.length >= 2 &&
        (containsTokenSubsequence(evalTokens, labelTokens) ||
          containsTokenSubsequence(fullTokens, labelTokens))) ||
      (!isBareHomophoneSingleToken &&
        strippedLabelTokens.length >= 2 &&
        containsTokenSubsequence(evalTokens, strippedLabelTokens)) ||
      (!isBareHomophoneSingleToken &&
        distinctiveSpokenTokens.length >= 2 &&
        distinctiveLabelTokens.length >= 2 &&
        containsTokenSubsequence(
          distinctiveSpokenTokens,
          distinctiveLabelTokens,
        ));

    if (isContiguous) {
      const matchedLen = containsTokenSubsequence(evalTokens, labelTokens)
        ? labelTokens.length
        : containsTokenSubsequence(evalTokens, strippedLabelTokens)
          ? strippedLabelTokens.length
          : distinctiveLabelTokens.length;
      const ratio = Math.min(1, matchedLen / Math.max(evalTokens.length, 1));
      const score = isFullExact ? 1 : Math.min(0.95, 0.75 + 0.2 * ratio);
      if (!isFullExact) {
        contiguousMatches.push({ choice, labelTokens, score });
      }
      if (!best || score > best.score) {
        secondScore = best ? best.score : 0;
        best = { choice, score };
      } else if (score > secondScore) {
        secondScore = score;
      }
      continue;
    }

    const computePartialScore = (
      candidateLabel: readonly string[],
      spokenTokens: readonly string[],
      spokenSet: ReadonlySet<string>,
    ): number => {
      if (candidateLabel.length < 2 || spokenTokens.length === 0) return 0;
      let overlap = 0;
      for (const word of candidateLabel) {
        if (spokenSet.has(word)) overlap += 1;
      }
      const recall = overlap / candidateLabel.length;
      const precision = overlap / spokenTokens.length;
      return recall >= 0.6 && precision >= 0.5
        ? Math.min(1, ((recall + precision) / 2) * 0.65)
        : 0;
    };

    const score =
      distinctiveSpokenTokens.length >= 2
        ? Math.max(
            computePartialScore(labelTokens, evalTokens, evalSet),
            computePartialScore(strippedLabelTokens, evalTokens, evalSet),
            computePartialScore(
              distinctiveLabelTokens,
              distinctiveSpokenTokens,
              distinctiveSpokenSet,
            ),
          )
        : 0;
    if (score > 0) {
      if (!best || score > best.score) {
        secondScore = best ? best.score : 0;
        best = { choice, score };
      } else if (score > secondScore) {
        secondScore = score;
      }
    }
  }

  const wrappedExactCandidates = fullExactMatches.filter(
    (entry) => entry.isWrappedOrFullExact,
  );
  const effectiveExactMatches =
    wrappedExactCandidates.length > 0
      ? wrappedExactCandidates
      : fullExactMatches;

  if (effectiveExactMatches.length === 1) {
    const {
      choice: matchedChoice,
      isUnstrippedExact,
      matchedViaDistinctiveOnly,
    } = effectiveExactMatches[0];
    if (isUnstrippedExact) {
      return { kind: "unique", choice: matchedChoice };
    }
    const requiredTokens = matchedViaDistinctiveOnly
      ? distinctiveSpokenTokens
      : evalTokens;
    const overlappingChoices = analyzedChoices
      .filter((entry) =>
        requiredTokens.every((t) => entry.meaningfulLabelSet.has(t)),
      )
      .map((entry) => entry.choice);
    if (overlappingChoices.length >= 2) {
      return { kind: "ambiguous", candidates: overlappingChoices };
    }
    return { kind: "unique", choice: matchedChoice };
  }
  if (effectiveExactMatches.length >= 2) {
    const sorted = [...effectiveExactMatches].sort(
      (a, b) => b.labelTokens.length - a.labelTokens.length,
    );
    const longest = sorted[0];
    const allShorterSubsumed =
      wrappedExactCandidates.length >= 2 &&
      sorted
        .slice(1)
        .every(
          (other) =>
            other.labelTokens.length < longest.labelTokens.length &&
            containsTokenSubsequence(longest.labelTokens, other.labelTokens),
        );
    if (allShorterSubsumed) {
      return { kind: "unique", choice: longest.choice };
    }
    return {
      kind: "ambiguous",
      candidates: effectiveExactMatches.map((entry) => entry.choice),
    };
  }

  // If one contiguous phrase strictly subsumes shorter prefix matches
  // (e.g. "B, bạn An nhỏ ạ" vs "Bạn An"), prefer the longest contiguous match.
  if (contiguousMatches.length >= 2) {
    const sorted = [...contiguousMatches].sort(
      (a, b) => b.labelTokens.length - a.labelTokens.length,
    );
    const longest = sorted[0];
    const allShorterSubsumed = sorted
      .slice(1)
      .every(
        (other) =>
          other.labelTokens.length < longest.labelTokens.length &&
          containsTokenSubsequence(longest.labelTokens, other.labelTokens),
      );
    if (allShorterSubsumed) {
      return { kind: "unique", choice: longest.choice };
    }
  }

  if (best && best.score - secondScore >= 0.2) {
    return { kind: "unique", choice: best.choice };
  }

  // Grade-1 short distinctive content answer (e.g. "ô" for "Chiếc ô", "chú chim" /
  // "chim nhỏ" for "Một chú chim nhỏ", "mặt trời" for "Ông mặt trời to tròn",
  // "bông hoa" / "hoa hồng" for "Những bông hoa hồng"): match uniquely when 1-2
  // non-classifier distinctive tokens belong to exactly ONE visible choice label
  // (never hijacking active ordinals like "ba" when >= 3 choices exist).
  if (
    distinctiveSpokenTokens.length >= 1 &&
    distinctiveSpokenTokens.length <= 2
  ) {
    const singleToken =
      distinctiveSpokenTokens.length === 1 ? distinctiveSpokenTokens[0] : null;
    const matchesActiveOrdinal = Boolean(
      singleToken &&
      ORDINAL_ALIASES.some(
        (aliases, idx) => idx < choices.length && aliases.includes(singleToken),
      ),
    );
    const singleTokenBlocked =
      singleToken !== null &&
      (matchesActiveOrdinal ||
        CONTENT_CLASSIFIER_WORDS.has(singleToken) ||
        FILLER_OR_POLITE_WORDS.has(singleToken) ||
        CHOICE_MARKER_TOKENS.has(singleToken));

    if (!singleTokenBlocked) {
      const uniqueContentMatches: ComprehensionChoiceUI[] = [];
      for (const entry of analyzedChoices) {
        if (distinctiveSpokenTokens.every((t) => entry.distinctiveSet.has(t))) {
          uniqueContentMatches.push(entry.choice);
        }
      }
      if (uniqueContentMatches.length === 1) {
        return { kind: "unique", choice: uniqueContentMatches[0] };
      }
      if (uniqueContentMatches.length >= 2) {
        return { kind: "ambiguous", candidates: uniqueContentMatches };
      }
    }
  }

  if (candidatesSharingToken.length >= 2) {
    return { kind: "ambiguous", candidates: candidatesSharingToken };
  }
  return { kind: "none" };
}

function findInlineLetterIndex(
  tokens: readonly string[],
  choices: readonly ComprehensionChoiceUI[],
  visibleChoiceTokens: ReadonlySet<string>,
): number | "ambiguous" | -1 {
  const matched = new Set<number>();
  for (let i = 0; i < tokens.length; i += 1) {
    const found = resolveLetterIndexAt(
      tokens,
      i,
      choices.length,
      visibleChoiceTokens,
    );
    if (found >= 0) {
      matched.add(found);
    }
  }
  if (matched.size > 1) return "ambiguous";
  if (matched.size === 1) return [...matched][0];
  return -1;
}

const FOLDED_NEGATION_RE =
  /(?:^|\s)(?:(?:khong|chang)\s+(?:(?:con|be|em)\s+)?(?:chon|phai(?:\s+la)?|la|lay|dung|muon|thich|can|dinh|tinh|bam|tich|nhan|go|han|chac|biet|nghi|bao|noi|con|he|dau|co|cho|cua|thoi|duoc|nen|the|thay)|dung(?:\s+(?:(?:con|be|em)\s+)?(?:chon|phai(?:\s+la)?|la|lay|bam|tich|nhan|co|duoc|nen|the|thay))?|dau\s+(?:phai(?:\s+la)?|la|co|dung|cau|dap\s+an|phuong\s+an|lua\s+chon|y|(?:(?:con|be|em)\s+)?(?:chon|lay))|chua(?:\s+(?:(?:con|be|em)\s+)?(?:chon|phai(?:\s+la)?|la|dung|lay|co|chac|duoc|nen|the|thay))?)(?:\s|$)/u;

const SAFE_FOLDED_PREFIX_WORDS = new Set([
  "chon",
  "cau",
  "thu",
  "so",
  "la",
  "da",
  "vang",
  "thua",
  "nhe",
  "nha",
  "oi",
]);

function stripFoldedPrefixTokens(
  tokens: readonly string[],
  preservedTokens?: ReadonlySet<string>,
  rawTokens?: readonly string[],
  preserveChonWhenPrecededByLuaOnly = false,
): string[] {
  const result: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const prevToken = i > 0 ? tokens[i - 1] : "";
    const rawToken = rawTokens?.[i];
    if (
      i + 1 < tokens.length &&
      (token === "dap" || token === "phuong") &&
      tokens[i + 1] === "an" &&
      !(preservedTokens?.has(token) && preservedTokens?.has("an"))
    ) {
      i += 1;
      continue;
    }
    if (
      i + 1 < tokens.length &&
      token === "lua" &&
      tokens[i + 1] === "chon" &&
      !preservedTokens?.has("lua") &&
      !preservedTokens?.has("chon")
    ) {
      i += 1;
      continue;
    }
    const isCopulaLa =
      token !== "la" ||
      rawToken === undefined ||
      rawToken === "là" ||
      rawToken === "la";
    const isPreserved =
      preservedTokens?.has(token) &&
      (!preserveChonWhenPrecededByLuaOnly ||
        token !== "chon" ||
        prevToken === "lua");
    if (!SAFE_FOLDED_PREFIX_WORDS.has(token) || !isCopulaLa || isPreserved) {
      result.push(token);
    }
  }
  return result;
}

const SAFE_FOLDED_CLASSIFIER_WORDS = new Set([
  "chiec",
  "cai",
  "quyen",
  "cuon",
  "bong",
  "doa",
  "canh",
  "vien",
  "ngoi",
  "buc",
  "tam",
  "chu",
  "ong",
  "nguoi",
  "mot",
  "cac",
  "nhung",
]);

function stripVietnameseDiacritics(token: string): string {
  return token
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/đ/gu, "d")
    .replace(/Đ/gu, "D")
    .toLowerCase();
}

function isBenignLookalikeNegationMatch(
  rawClauseTokens: readonly string[],
  foldedClauseTokens: readonly string[],
  matchedTokens: readonly string[],
  isAccentedMatch: boolean,
  choices: readonly ComprehensionChoiceUI[],
): boolean {
  const visibleChoiceTokens = collectVisibleChoiceTokens(choices);
  const useDigitNormalization = [...visibleChoiceTokens].some((t) =>
    /^\d+$/u.test(t),
  );
  const normRawMatched = useDigitNormalization
    ? matchedTokens.map(normalizeContentToken)
    : matchedTokens;
  const normFoldedMatched = useDigitNormalization
    ? matchedTokens
        .map(stripVietnameseDiacritics)
        .map(normalizeFoldedContentToken)
    : matchedTokens;
  const normRawClause = useDigitNormalization
    ? rawClauseTokens.map(normalizeContentToken)
    : rawClauseTokens;
  const normFoldedClause = useDigitNormalization
    ? foldedClauseTokens.map(normalizeFoldedContentToken)
    : foldedClauseTokens;

  for (const choice of choices) {
    const choiceRawTokens = tokenizeVietnameseText(choice.label);
    if (!choiceRawTokens.length) continue;
    const normChoiceRawTokens = useDigitNormalization
      ? choiceRawTokens.map(normalizeContentToken)
      : choiceRawTokens;
    const choiceFoldedTokens = normChoiceRawTokens.map(
      stripVietnameseDiacritics,
    );

    const choiceContainsMatched = isAccentedMatch
      ? containsTokenSubsequence(normChoiceRawTokens, normRawMatched)
      : containsTokenSubsequence(choiceFoldedTokens, normFoldedMatched);
    if (!choiceContainsMatched) continue;

    const hasTokensBeyondMatched =
      choiceFoldedTokens.length > matchedTokens.length;
    let matchIdx = -1;
    let matchLen = 0;

    if (hasTokensBeyondMatched) {
      const fullIdx = findContiguousSubsequenceIndex(
        normFoldedClause,
        choiceFoldedTokens,
      );
      if (fullIdx !== -1) {
        matchIdx = fullIdx;
        matchLen = choiceFoldedTokens.length;
      } else {
        const distinctiveChoiceFolded = choiceRawTokens
          .filter((t) => !CONTENT_CLASSIFIER_WORDS.has(t))
          .map((t) => (useDigitNormalization ? normalizeContentToken(t) : t))
          .map(stripVietnameseDiacritics);
        if (
          distinctiveChoiceFolded.length > matchedTokens.length &&
          containsTokenSubsequence(distinctiveChoiceFolded, normFoldedMatched)
        ) {
          const distIdx = findContiguousSubsequenceIndex(
            normFoldedClause,
            distinctiveChoiceFolded,
          );
          if (distIdx !== -1) {
            matchIdx = distIdx;
            matchLen = distinctiveChoiceFolded.length;
          }
        }
      }
    } else if (isAccentedMatch) {
      const rawIdx = findContiguousSubsequenceIndex(
        normRawClause,
        normChoiceRawTokens,
      );
      if (rawIdx !== -1) {
        matchIdx = rawIdx;
        matchLen = normChoiceRawTokens.length;
      }
    } else {
      const foldedIdx = findContiguousSubsequenceIndex(
        normFoldedClause,
        choiceFoldedTokens,
      );
      if (foldedIdx !== -1) {
        matchIdx = foldedIdx;
        matchLen = choiceFoldedTokens.length;
      }
    }

    if (matchIdx === -1) continue;

    const remainingRawTokens = rawClauseTokens.map((token, idx) =>
      idx >= matchIdx && idx < matchIdx + matchLen ? "" : token,
    );
    const hasNonEmptyRemaining = remainingRawTokens.some(Boolean);
    const unaccentedRemainingTokens = remainingRawTokens.map((token) =>
      token && token === stripVietnameseDiacritics(token) ? token : "",
    );
    const isSingleKhongChoiceMatch =
      choiceRawTokens.length === 1 &&
      (choiceRawTokens[0] === "0" ||
        choiceRawTokens[0] === "không" ||
        choiceRawTokens[0] === "khong") &&
      matchedTokens.length === 1 &&
      (matchedTokens[0] === "không" || matchedTokens[0] === "khong");
    if (isSingleKhongChoiceMatch) {
      const nextRawToken = rawClauseTokens[matchIdx + 1] ?? "";
      if (
        nextRawToken === "chọn" ||
        nextRawToken === "chon" ||
        nextRawToken === "phải" ||
        nextRawToken === "phai" ||
        nextRawToken === "là" ||
        nextRawToken === "la" ||
        nextRawToken === "đâu" ||
        nextRawToken === "dau"
      ) {
        continue;
      }
    }
    const markerSearchRawTokens = isSingleKhongChoiceMatch
      ? remainingRawTokens.slice(0, matchIdx)
      : remainingRawTokens;
    const markerSearchUnaccentedTokens = isSingleKhongChoiceMatch
      ? unaccentedRemainingTokens.slice(0, matchIdx)
      : unaccentedRemainingTokens;
    const hasExplicitOrCopula =
      hasAnyExplicitChoiceMarker(markerSearchRawTokens) ||
      (!isAccentedMatch &&
        hasFoldedExplicitMarker(markerSearchUnaccentedTokens)) ||
      markerSearchRawTokens.some(
        (token) => token === "là" || (!isAccentedMatch && token === "la"),
      );
    if (
      !hasTokensBeyondMatched &&
      hasNonEmptyRemaining &&
      !hasExplicitOrCopula
    ) {
      continue;
    }

    const allRemainingAreHarmless = remainingRawTokens.every((token, idx) => {
      if (!token) return true;
      if (!isAccentedMatch && token === "la") return true;
      if (
        !isAccentedMatch &&
        !/^[a-d]$/u.test(token) &&
        token === stripVietnameseDiacritics(token) &&
        (SAFE_FOLDED_NON_TARGET_TOKENS.has(token) ||
          isFoldedMarkerPairAt(remainingRawTokens, idx))
      ) {
        if (
          isAnyHomophoneLetterAlias(token) &&
          (hasExplicitChoiceMarkerBefore(remainingRawTokens, idx) ||
            hasFoldedExplicitMarkerBefore(unaccentedRemainingTokens, idx))
        ) {
          return false;
        }
        return true;
      }
      if (!CHOICE_PREFIX_WORDS.has(token)) return false;
      if (
        isAnyHomophoneLetterAlias(token) &&
        hasExplicitChoiceMarkerBefore(remainingRawTokens, idx)
      ) {
        return false;
      }
      return true;
    });
    if (allRemainingAreHarmless) {
      return true;
    }
  }
  return false;
}

const ALLOWED_ACCENTED_FOLDED_NEG_HEAD: Readonly<Record<string, string>> = {
  khong: "không",
  chang: "chẳng",
  dung: "đừng",
  dau: "đâu",
  chua: "chưa",
};

function findNegationMatchTokenIndices(
  clause: string,
  choices: readonly ComprehensionChoiceUI[],
): number[] {
  const rawClauseTokens = tokenizeVietnameseText(clause);
  if (!rawClauseTokens.length) return [];
  const normalizedClause = rawClauseTokens.join(" ");
  const foldedClauseTokens = rawClauseTokens.map(stripVietnameseDiacritics);
  const foldedClause = foldedClauseTokens.join(" ");
  const indices: number[] = [];

  const accentedNegationGlobal = new RegExp(
    NEGATION_RE.source.replace(/\(\?:\\s\|\$\)$/u, "(?=\\s|$)"),
    "gu",
  );
  for (const match of normalizedClause.matchAll(accentedNegationGlobal)) {
    const matchedTokens = match[0].trim().split(/\s+/u).filter(Boolean);
    if (
      !isBenignLookalikeNegationMatch(
        rawClauseTokens,
        foldedClauseTokens,
        matchedTokens,
        true,
        choices,
      )
    ) {
      const leadingSpace = match[0].startsWith(" ") ? 1 : 0;
      const prefix = normalizedClause.slice(
        0,
        (match.index ?? 0) + leadingSpace,
      );
      const startTokenIdx = prefix.trim()
        ? prefix.trim().split(/\s+/u).length
        : 0;
      indices.push(startTokenIdx);
    }
  }

  const foldedNegationGlobal = new RegExp(
    FOLDED_NEGATION_RE.source.replace(/\(\?:\\s\|\$\)$/u, "(?=\\s|$)"),
    "gu",
  );
  for (const match of foldedClause.matchAll(foldedNegationGlobal)) {
    const leadingSpace = match[0].startsWith(" ") ? 1 : 0;
    const prefix = foldedClause.slice(0, (match.index ?? 0) + leadingSpace);
    const startTokenIdx = prefix.trim()
      ? prefix.trim().split(/\s+/u).length
      : 0;
    const rawHead = rawClauseTokens[startTokenIdx] ?? "";
    const foldedHead = foldedClauseTokens[startTokenIdx] ?? "";
    if (
      rawHead !== foldedHead &&
      rawHead !== ALLOWED_ACCENTED_FOLDED_NEG_HEAD[foldedHead]
    ) {
      continue;
    }
    const matchedTokens = match[0].trim().split(/\s+/u).filter(Boolean);
    if (
      matchedTokens.length === 1 &&
      (foldedHead === "dung" || foldedHead === "chua") &&
      rawHead !== foldedHead
    ) {
      continue;
    }
    if (
      !isBenignLookalikeNegationMatch(
        rawClauseTokens,
        foldedClauseTokens,
        matchedTokens,
        false,
        choices,
      )
    ) {
      indices.push(startTokenIdx);
    }
  }

  return indices;
}

function hasNegationIntent(
  clause: string,
  choices: readonly ComprehensionChoiceUI[],
): boolean {
  return findNegationMatchTokenIndices(clause, choices).length > 0;
}

function countMultisetOverlap(
  a: readonly string[],
  b: readonly string[],
): number {
  const counts = new Map<string, number>();
  for (const token of b) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  let overlap = 0;
  for (const token of a) {
    const left = counts.get(token) ?? 0;
    if (left > 0) {
      overlap += 1;
      counts.set(token, left - 1);
    }
  }
  return overlap;
}

function hasFoldedExplicitMarkerBefore(
  tokens: readonly string[],
  index: number,
): boolean {
  let cursor = index - 1;
  if (cursor >= 0 && tokens[cursor] === "la") {
    cursor -= 1;
  }
  if (cursor < 0) return false;
  const token = tokens[cursor];
  if (token === "chon" || token === "cau" || token === "chu" || token === "y") {
    return true;
  }
  return (
    cursor >= 1 &&
    tokens[cursor] === "an" &&
    (tokens[cursor - 1] === "dap" || tokens[cursor - 1] === "phuong")
  );
}

function hasFoldedExplicitMarker(foldedTokens: readonly string[]): boolean {
  for (let i = 0; i < foldedTokens.length; i += 1) {
    const token = foldedTokens[i];
    if (
      token === "chon" ||
      token === "cau" ||
      token === "chu" ||
      token === "y" ||
      token === "so" ||
      token === "thu"
    ) {
      return true;
    }
    if (
      i + 1 < foldedTokens.length &&
      (token === "dap" || token === "phuong") &&
      foldedTokens[i + 1] === "an"
    ) {
      return true;
    }
    if (
      i + 1 < foldedTokens.length &&
      token === "lua" &&
      foldedTokens[i + 1] === "chon"
    ) {
      return true;
    }
  }
  return false;
}

function matchDiacriticTolerantPhrase(
  tokens: readonly string[],
  choices: readonly ComprehensionChoiceUI[],
  allowSingleTokenExact = false,
): ComprehensionVoiceMatch {
  const foldedRaw = tokens.map(stripVietnameseDiacritics);
  if (
    hasNegationIntent(tokens.join(" "), choices) ||
    foldedRaw.includes("hay") ||
    foldedRaw.includes("hoac")
  ) {
    return { type: "NONE" };
  }

  const rawVisibleTokens = collectVisibleChoiceTokens(choices);
  const foldedVisibleTokens = new Set<string>();
  for (const tok of rawVisibleTokens) {
    foldedVisibleTokens.add(stripVietnameseDiacritics(tok));
  }
  const preserveNumericOne = rawVisibleTokens.has("1");
  const useDigitNormalization = [...rawVisibleTokens].some((t) =>
    /^\d+$/u.test(t),
  );
  const normalizeChoiceToken = useDigitNormalization
    ? normalizeContentToken
    : (t: string) => t;
  const normalizeFoldedChoiceToken = useDigitNormalization
    ? normalizeFoldedContentToken
    : (t: string) => t;

  const strippedTokens = tokens.filter((t) => !CHOICE_PREFIX_WORDS.has(t));
  const hasStandaloneChonInVisibleChoices = choices.some((choice) => {
    const foldedLabel = tokenizeVietnameseText(choice.label).map(
      stripVietnameseDiacritics,
    );
    return foldedLabel.some(
      (tok, idx) => tok === "chon" && foldedLabel[idx - 1] !== "lua",
    );
  });
  const nonChoicePrefixEntries: Array<{
    readonly folded: string;
    readonly rawIndex: number;
  }> = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (
      CHOICE_PREFIX_WORDS.has(t) &&
      !(hasStandaloneChonInVisibleChoices && t === "chọn")
    ) {
      continue;
    }
    nonChoicePrefixEntries.push({
      folded: stripVietnameseDiacritics(normalizeChoiceToken(t)),
      rawIndex: i,
    });
  }
  const allFoldedNonPrefix = nonChoicePrefixEntries.map((e) =>
    normalizeFoldedChoiceToken(e.folded),
  );
  const foldedChoiceLabelJoinedSet = new Set(
    choices
      .map((choice) =>
        tokenizeVietnameseText(choice.label)
          .map(normalizeChoiceToken)
          .map(stripVietnameseDiacritics)
          .join(" "),
      )
      .filter(Boolean),
  );
  const keptEntries: Array<{
    readonly token: string;
    readonly rawIndex: number;
  }> = [];
  for (let i = 0; i < nonChoicePrefixEntries.length; i += 1) {
    const { folded, rawIndex } = nonChoicePrefixEntries[i];
    const prevRawFolded =
      rawIndex > 0 ? stripVietnameseDiacritics(tokens[rawIndex - 1]) : "";
    const rawToken = tokens[rawIndex];
    const nextFolded = nonChoicePrefixEntries[i + 1]?.folded;
    if (
      (folded === "dap" || folded === "phuong") &&
      nextFolded === "an" &&
      !(foldedVisibleTokens.has(folded) && foldedVisibleTokens.has("an"))
    ) {
      i += 1;
      continue;
    }
    if (
      folded === "lua" &&
      nextFolded === "chon" &&
      !foldedVisibleTokens.has("lua") &&
      !foldedVisibleTokens.has("chon")
    ) {
      i += 1;
      continue;
    }
    const remainingAfterLeadingChon =
      keptEntries.length === 0 && folded === "chon"
        ? allFoldedNonPrefix.slice(i + 1)
        : null;
    const stripLeadingChonBeforeLuaChonOrOtherChoice =
      remainingAfterLeadingChon !== null &&
      !foldedChoiceLabelJoinedSet.has(allFoldedNonPrefix.slice(i).join(" ")) &&
      ((remainingAfterLeadingChon[0] === "lua" &&
        remainingAfterLeadingChon[1] === "chon") ||
        foldedChoiceLabelJoinedSet.has(remainingAfterLeadingChon.join(" ")));
    const isPreservedFoldedToken =
      !stripLeadingChonBeforeLuaChonOrOtherChoice &&
      foldedVisibleTokens.has(folded) &&
      (folded !== "chon" ||
        prevRawFolded === "lua" ||
        hasStandaloneChonInVisibleChoices);
    const isSafeFoldedPrefix =
      SAFE_FOLDED_PREFIX_WORDS.has(folded) &&
      (folded !== "la" || rawToken === "là" || rawToken === "la");
    if (!isSafeFoldedPrefix || isPreservedFoldedToken) {
      keptEntries.push({
        token: normalizeFoldedChoiceToken(folded),
        rawIndex,
      });
    }
  }
  const foldedEval = keptEntries.map((entry) => entry.token);
  if (foldedEval.length === 0) {
    return { type: "NONE" };
  }
  if (foldedEval.length === 1) {
    const singleFolded = foldedEval[0];
    const singleRawIndex = keptEntries[0].rawIndex;
    const firstLaIdx = tokens.findIndex((t) => t === "là" || t === "la");
    const hasFoldedCopulaLa =
      tokens.length >= 2 &&
      firstLaIdx !== -1 &&
      firstLaIdx < singleRawIndex &&
      !foldedVisibleTokens.has("la");
    const allowSingle =
      (allowSingleTokenExact ||
        hasFoldedExplicitMarker(foldedRaw) ||
        hasFoldedCopulaLa) &&
      (singleFolded.length >= 2 || /^\d+$/u.test(singleFolded));
    if (!allowSingle) {
      return { type: "NONE" };
    }
  }

  const nonClassifierRaw = strippedTokens.filter(
    (t) =>
      !CONTENT_CLASSIFIER_WORDS.has(t) || (preserveNumericOne && t === "một"),
  );
  const foldedDistinctiveSpoken = stripFoldedPrefixTokens(
    nonClassifierRaw.map(normalizeChoiceToken).map(stripVietnameseDiacritics),
    foldedVisibleTokens,
    nonClassifierRaw,
    !hasStandaloneChonInVisibleChoices,
  )
    .map(normalizeFoldedChoiceToken)
    .filter((t) => !SAFE_FOLDED_CLASSIFIER_WORDS.has(t));

  const fullExactMatches: Array<{
    choice: ComprehensionChoiceUI;
    isDirectFoldedExact: boolean;
    matchedViaDistinctiveOnly: boolean;
  }> = [];
  const contiguousMatches: ComprehensionChoiceUI[] = [];
  const partialQualifiers: ComprehensionChoiceUI[] = [];
  const analyzedFoldedChoices: Array<{
    choice: ComprehensionChoiceUI;
    foldedMeaningfulSet: ReadonlySet<string>;
  }> = [];
  const choiceStats: Array<{
    choice: ComprehensionChoiceUI;
    isExact: boolean;
    qualifiesPartial: boolean;
    maxOverlapRatio: number;
  }> = [];

  const foldedEvalJoined = foldedEval.join(" ");
  const foldedDistinctiveSpokenJoined = foldedDistinctiveSpoken.join(" ");

  for (const choice of choices) {
    const rawLabelTokens = tokenizeVietnameseText(choice.label);
    if (!rawLabelTokens.length) continue;
    const labelTokens = rawLabelTokens.map(normalizeChoiceToken);
    const rawMeaningfulLabelTokens = rawLabelTokens.filter(
      (t) => !FILLER_OR_POLITE_WORDS.has(t),
    );
    const rawStrippedLabelTokens = rawMeaningfulLabelTokens.length
      ? rawMeaningfulLabelTokens
      : rawLabelTokens;
    const strippedLabelTokens =
      rawStrippedLabelTokens.map(normalizeChoiceToken);
    const filteredDistinctive = rawStrippedLabelTokens
      .filter(
        (t) =>
          !CONTENT_CLASSIFIER_WORDS.has(t) ||
          (preserveNumericOne && t === "một"),
      )
      .map(normalizeChoiceToken);
    const distinctiveLabelTokens = filteredDistinctive.length
      ? filteredDistinctive
      : strippedLabelTokens;

    const foldedLabel = labelTokens.map(stripVietnameseDiacritics);
    const foldedStrippedLabel = strippedLabelTokens.map(
      stripVietnameseDiacritics,
    );
    const foldedDistinctiveLabel = distinctiveLabelTokens.map(
      stripVietnameseDiacritics,
    );

    analyzedFoldedChoices.push({
      choice,
      foldedMeaningfulSet: new Set(foldedStrippedLabel),
    });

    const isDirectLabelExact = foldedEvalJoined === foldedLabel.join(" ");
    const isStrippedFoldedExact =
      foldedEvalJoined === foldedStrippedLabel.join(" ");
    const isDistinctiveFoldedExact =
      foldedDistinctiveSpoken.length >= 2 &&
      foldedDistinctiveSpokenJoined === foldedDistinctiveLabel.join(" ");
    const isExact =
      isDirectLabelExact || isStrippedFoldedExact || isDistinctiveFoldedExact;

    const isContiguousPhrase =
      isExact ||
      (foldedEval.length >= 2 &&
        (containsTokenSubsequence(foldedLabel, foldedEval) ||
          containsTokenSubsequence(foldedStrippedLabel, foldedEval))) ||
      (foldedDistinctiveSpoken.length >= 2 &&
        containsTokenSubsequence(
          foldedDistinctiveLabel,
          foldedDistinctiveSpoken,
        ));

    const pairs: Array<[readonly string[], readonly string[]]> = [
      [foldedLabel, foldedEval],
      [foldedStrippedLabel, foldedEval],
    ];
    if (foldedDistinctiveSpoken.length >= 2) {
      pairs.push([foldedDistinctiveLabel, foldedDistinctiveSpoken]);
    }

    let qualifiesPartial = false;
    let maxOverlapRatio = 0;
    for (const [candidateLabel, candidateSpoken] of pairs) {
      if (candidateLabel.length < 2 || candidateSpoken.length < 2) continue;
      const overlap = countMultisetOverlap(candidateLabel, candidateSpoken);
      const recall = overlap / candidateLabel.length;
      const precision = overlap / candidateSpoken.length;
      const minRatio = Math.min(recall, precision);
      if (minRatio > maxOverlapRatio) {
        maxOverlapRatio = minRatio;
      }
      if (overlap >= 2 && recall >= 0.75 && precision >= 0.75) {
        qualifiesPartial = true;
      }
    }

    if (isExact) {
      fullExactMatches.push({
        choice,
        isDirectFoldedExact: isDirectLabelExact,
        matchedViaDistinctiveOnly:
          !isDirectLabelExact &&
          !isStrippedFoldedExact &&
          isDistinctiveFoldedExact,
      });
    } else if (isContiguousPhrase) {
      contiguousMatches.push(choice);
    }
    if (qualifiesPartial) partialQualifiers.push(choice);
    choiceStats.push({
      choice,
      isExact: isExact || isContiguousPhrase,
      qualifiesPartial,
      maxOverlapRatio,
    });
  }

  const directExactMatches = fullExactMatches.filter(
    (entry) => entry.isDirectFoldedExact,
  );
  const effectiveExactMatches =
    directExactMatches.length > 0 ? directExactMatches : fullExactMatches;

  if (effectiveExactMatches.length === 1) {
    const {
      choice: winner,
      isDirectFoldedExact,
      matchedViaDistinctiveOnly,
    } = effectiveExactMatches[0];
    if (isDirectFoldedExact) {
      const hasNonMarkerCompetitor = choiceStats.some((stat) => {
        if (
          stat.choice === winner ||
          (!stat.isExact && !stat.qualifiesPartial)
        ) {
          return false;
        }
        const rawCompetitorTokens = tokenizeVietnameseText(stat.choice.label);
        const remainingRawTokens = subtractLabelTokens(
          rawCompetitorTokens,
          tokenizeVietnameseText(winner.label),
        ).filter(Boolean);
        return remainingRawTokens.some((tok) => !CHOICE_MARKER_TOKENS.has(tok));
      });
      if (!hasNonMarkerCompetitor) {
        return { type: "CHOICE", choice: winner, matchedBy: "content" };
      }
      return { type: "NONE" };
    }
    const requiredTokens = matchedViaDistinctiveOnly
      ? foldedDistinctiveSpoken
      : foldedEval;
    const overlappingChoices = analyzedFoldedChoices.filter((entry) =>
      requiredTokens.every((t) => entry.foldedMeaningfulSet.has(t)),
    );
    if (overlappingChoices.length >= 2) {
      return { type: "NONE" };
    }
    return { type: "CHOICE", choice: winner, matchedBy: "content" };
  }

  if (fullExactMatches.length === 0 && contiguousMatches.length === 1) {
    const winner = contiguousMatches[0];
    const hasCloseCompetitor = choiceStats.some(
      (stat) =>
        stat.choice !== winner && (stat.isExact || stat.qualifiesPartial),
    );
    if (!hasCloseCompetitor) {
      return { type: "CHOICE", choice: winner, matchedBy: "content" };
    }
    return { type: "NONE" };
  }

  if (
    fullExactMatches.length === 0 &&
    contiguousMatches.length === 0 &&
    partialQualifiers.length === 1
  ) {
    const winner = partialQualifiers[0];
    const hasRunnerUp = choiceStats.some(
      (stat) => stat.choice !== winner && stat.maxOverlapRatio >= 0.5,
    );
    if (!hasRunnerUp) {
      return { type: "CHOICE", choice: winner, matchedBy: "content" };
    }
  }

  return { type: "NONE" };
}

function isUnnegatedCorrectnessClaim(
  tokens: readonly string[],
  choices: readonly ComprehensionChoiceUI[],
  visibleChoiceTokens: ReadonlySet<string>,
): boolean {
  if (!visibleChoiceTokens.has("đúng") && !visibleChoiceTokens.has("sai")) {
    return false;
  }
  if (matchesVisibleMarkerChoiceLabel(tokens, choices)) {
    return false;
  }
  for (let i = 1; i < tokens.length - 1; i += 1) {
    const sep = tokens[i];
    if (sep !== "chọn" && sep !== "chon" && sep !== "là" && sep !== "la") {
      continue;
    }
    const prefix = tokens.slice(0, i);
    const after = tokens.slice(i + 1);
    const prefixCore = stripTrailingClaimParticles(prefix);
    const prefixWithoutTrailingLa =
      prefixCore.length >= 3 &&
      (prefixCore[prefixCore.length - 2] === "là" ||
        prefixCore[prefixCore.length - 2] === "la") &&
      (prefixCore[prefixCore.length - 1] === "đúng" ||
        prefixCore[prefixCore.length - 1] === "dung" ||
        prefixCore[prefixCore.length - 1] === "sai")
        ? [...prefixCore.slice(0, -2), prefixCore[prefixCore.length - 1]]
        : null;
    const hasPrefixCorrectnessClaim =
      endsWithChoiceMarkerCorrectnessClaim(prefix, true) > 0 ||
      (prefixWithoutTrailingLa !== null &&
        !matchesVisibleMarkerChoiceLabel(prefixWithoutTrailingLa, choices) &&
        endsWithChoiceMarkerCorrectnessClaim(prefixWithoutTrailingLa, true) >
          0);
    if (
      !matchesVisibleMarkerChoiceLabel(prefix, choices) &&
      hasPrefixCorrectnessClaim &&
      (parseTrueFalsePredicateTail(after, visibleChoiceTokens, choices) !==
        null ||
        (matchesVisibleMarkerChoiceLabel(after, choices) &&
          after.some((t) => t === "đúng" || t === "dung" || t === "sai")))
    ) {
      return true;
    }
  }
  return false;
}

function analyzeResolvedClause(
  clause: string,
  hadRevision: boolean,
  choices: readonly ComprehensionChoiceUI[],
): ComprehensionVoiceAnalysis {
  const tokens = tokenizeVietnameseText(clause);
  if (!tokens.length) return { type: "NONE" };

  // Reject pure polite fillers / hesitation sounds ("ạ", "à...", "dạ", "ờ")
  if (tokens.every((t) => FILLER_OR_POLITE_WORDS.has(t))) {
    return { type: "NONE" };
  }

  // Explicitly detect hesitations ("A hay B nhỉ?", "A hoặc B")
  if (tokens.includes("hay") || tokens.includes("hoặc")) {
    return {
      type: "AMBIGUOUS",
      candidates: choices.slice(0, 2),
      clarificationPrompt:
        "Con đang phân vân phải không? Mình nghĩ thêm rồi nói một đáp án con chọn nhé.",
    };
  }

  // Negation without positive correction ("con không chọn bạn An", or
  // mixed-diacritic "khong chon bạn an") must never submit
  if (hasNegationIntent(clause, choices)) {
    return {
      type: "NEGATED",
      clarificationPrompt: "Vậy con muốn chọn đáp án nào nhé?",
    };
  }

  const visibleChoiceTokens = collectVisibleChoiceTokens(choices);
  if (isUnnegatedCorrectnessClaim(tokens, choices, visibleChoiceTokens)) {
    return { type: "NONE" };
  }

  const contentRes = matchContentChoice(tokens, choices);
  const ordinalIdx = matchOrdinalIndex(tokens, choices);
  const hasPositionalMarker = tokens.includes("câu") || tokens.includes("thứ");
  if (
    hasPositionalMarker &&
    typeof ordinalIdx === "number" &&
    ordinalIdx >= 0 &&
    ordinalIdx < choices.length
  ) {
    return {
      type: "CHOICE",
      choice: choices[ordinalIdx],
      matchedBy: "ordinal",
    };
  }

  const inlineLetter =
    contentRes.kind === "unique"
      ? findInlineLetterIndex(
          subtractLabelTokens(
            tokens,
            tokenizeVietnameseText(contentRes.choice.label),
          ),
          choices,
          visibleChoiceTokens,
        )
      : findInlineLetterIndex(tokens, choices, visibleChoiceTokens);
  const pureLetter = matchLetterIndex(tokens, choices, visibleChoiceTokens);

  // Conflict check: spoken both a letter ("A") and a DIFFERENT option's text ("bạn An")
  if (
    contentRes.kind === "unique" &&
    typeof inlineLetter === "number" &&
    inlineLetter >= 0 &&
    inlineLetter < choices.length
  ) {
    const letterChoice = choices[inlineLetter];
    // Nếu bé nói chữ cái của một đáp án nhưng đọc nội dung đáp án khác, hỏi lại trước khi gửi
    // lựa chọn.
    if (letterChoice.id !== contentRes.choice.id) {
      return {
        type: "CONFLICT",
        letterChoice,
        contentChoice: contentRes.choice,
        clarificationPrompt: `Con chọn ${letterChoice.label} hay ${contentRes.choice.label}?`,
      };
    }
    return {
      type: "CHOICE",
      choice: contentRes.choice,
      matchedBy: "letter_and_content",
    };
  }

  if (contentRes.kind === "unique") {
    // Also verify no extra unconsumed choice content words create hidden conflict
    return { type: "CHOICE", choice: contentRes.choice, matchedBy: "content" };
  }

  if (
    contentRes.kind === "ambiguous" &&
    pureLetter.matchedTokensInVisibleChoices
  ) {
    const names = contentRes.candidates
      .slice(0, 2)
      .map((c) => c.label)
      .join(" hay ");
    return {
      type: "AMBIGUOUS",
      candidates: contentRes.candidates,
      clarificationPrompt: `Con chọn ${names}?`,
    };
  }

  if (pureLetter.index === "ambiguous") {
    return {
      type: "AMBIGUOUS",
      candidates: choices.slice(0, 2),
      clarificationPrompt: "Con nhắc lại một chữ cái đáp án rõ hơn nhé.",
    };
  }
  if (pureLetter.index >= 0 && pureLetter.index < choices.length) {
    return {
      type: "CHOICE",
      choice: choices[pureLetter.index],
      matchedBy: "letter",
    };
  }

  if (ordinalIdx === "ambiguous") {
    return {
      type: "AMBIGUOUS",
      candidates: choices.slice(0, 2),
      clarificationPrompt: "Con nói rõ số đáp án mình chọn nhé.",
    };
  }
  if (ordinalIdx >= 0 && ordinalIdx < choices.length) {
    // Disambiguate non-positional ordinal (e.g. "chọn ba") when the ordinal token
    // also appears inside another option's label (e.g. Choice A = "Ba con bò").
    if (!hasPositionalMarker) {
      const ordinalTokens = ORDINAL_ALIASES[ordinalIdx] ?? [];
      const spokenOrdinalTokens = tokens.filter((t) =>
        ordinalTokens.includes(t),
      );
      const conflictingLabelChoice = choices.find(
        (choice, idx) =>
          idx !== ordinalIdx &&
          tokenizeVietnameseText(choice.label).some((tok) =>
            spokenOrdinalTokens.includes(tok),
          ),
      );
      if (conflictingLabelChoice) {
        const ordinalChoice = choices[ordinalIdx];
        return {
          type: "AMBIGUOUS",
          candidates: [conflictingLabelChoice, ordinalChoice],
          clarificationPrompt: `Con chọn ${conflictingLabelChoice.label} hay ${ordinalChoice.label}?`,
        };
      }
    }
    return {
      type: "CHOICE",
      choice: choices[ordinalIdx],
      matchedBy: "ordinal",
    };
  }

  if (contentRes.kind === "ambiguous") {
    const diacriticDisambiguated = matchDiacriticTolerantPhrase(
      tokens,
      choices,
      hadRevision,
    );
    if (diacriticDisambiguated.type === "CHOICE") {
      return diacriticDisambiguated;
    }
    const names = contentRes.candidates
      .slice(0, 2)
      .map((c) => c.label)
      .join(" hay ");
    return {
      type: "AMBIGUOUS",
      candidates: contentRes.candidates,
      clarificationPrompt: `Con chọn ${names}?`,
    };
  }

  return matchDiacriticTolerantPhrase(tokens, choices, hadRevision);
}

/**
 * Full diagnostic resolver separating fillers, commands, negations,
 * self-corrections, ambiguous partial words, letter+content conflicts, and clear picks.
 */
export function analyzeComprehensionVoiceInput(
  transcript: string,
  choices: readonly ComprehensionChoiceUI[],
): ComprehensionVoiceAnalysis {
  const rawTokens = tokenizeVietnameseText(transcript);
  if (!rawTokens.length) return { type: "NONE" };
  const rawNormalized = rawTokens.join(" ");

  if (
    REPLAY_PHRASES.some(
      (phrase) => rawNormalized === phrase || rawNormalized.includes(phrase),
    )
  ) {
    return { type: "REPLAY" };
  }
  if (
    STOP_PHRASES.some(
      (phrase) => rawNormalized === phrase || rawNormalized.includes(phrase),
    )
  ) {
    return { type: "STOP" };
  }

  // Xử lý lệnh nghe lại hoặc dừng trước. Khi bé đổi ý, chỉ dùng phần đã sửa để đối chiếu các
  // lựa chọn hiện tại.
  const { clause, hadRevision } = extractSelfCorrectedTail(
    rawNormalized,
    choices,
    transcript,
  );
  return analyzeResolvedClause(clause, hadRevision, choices);
}

/**
 * Resolve a child's spoken utterance against the active question's choices.
 * Returns simple discriminated union (`CHOICE | REPLAY | STOP | NONE`) compatible with
 * existing unit test contracts.
 */
export function matchComprehensionVoiceInput(
  transcript: string,
  choices: readonly ComprehensionChoiceUI[],
): ComprehensionVoiceMatch {
  const analysis = analyzeComprehensionVoiceInput(transcript, choices);
  if (
    analysis.type === "CHOICE" ||
    analysis.type === "REPLAY" ||
    analysis.type === "STOP"
  ) {
    return analysis;
  }
  return { type: "NONE" };
}
