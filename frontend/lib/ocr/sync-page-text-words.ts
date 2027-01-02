import type { AdminRevisionWordDTO } from "@/types/admin";

export type PageTextWordSyncResult =
  | {
      readonly status: "synchronized";
      readonly tokens: readonly string[];
      readonly words: readonly AdminRevisionWordDTO[];
    }
  | {
      readonly status: "token-count-mismatch";
      readonly tokens: readonly string[];
      readonly expectedWordCount: number;
      readonly actualTokenCount: number;
      readonly words: readonly AdminRevisionWordDTO[];
    };

/**
 * Chuẩn hóa canonical tiếng Việt dùng chung cho so khớp OCR và văn bản nháp.
 * Đảm bảo 100% xử lý trên Unicode NFC để triệt tiêu lệch mã ký tự.
 */
export function normalizeVietnameseWord(value: string): string {
  const characters = Array.from(
    value.normalize("NFC").trim().toLocaleLowerCase("vi"),
  );
  const shouldTrim = (character: string) =>
    /[\p{P}\p{S}]/u.test(character) && character !== "'" && character !== "-";

  while (characters.length > 0 && shouldTrim(characters[0])) {
    characters.shift();
  }
  while (
    characters.length > 0 &&
    shouldTrim(characters[characters.length - 1])
  ) {
    characters.pop();
  }

  // An apostrophe or hyphen is part of the word only between letters; at the
  // edge it is a quote or a dash. A token made only of them is left as is.
  // Mirrors backend `normalize_word`.
  const joined = characters.join("");
  const edgeTrimmed = joined.replace(/^['-]+|['-]+$/gu, "");
  return (edgeTrimmed || joined).replace(/\s+/gu, " ").trim().normalize("NFC");
}

/**
 * Phân tách chuỗi thành mảng token từ chuẩn hóa Unicode NFC.
 */
export function tokenizePageText(value: string): string[] {
  const normalized = value.normalize("NFC").trim();
  if (!normalized) return [];
  return normalized
    .split(/\s+/u)
    .filter((token) => normalizeVietnameseWord(token).length > 0)
    .map((token) => token.normalize("NFC"));
}

/**
 * Đồng bộ văn bản trang với danh sách bounding box từ OCR khi số lượng token
 * khớp 1:1, giữ bbox và evidence nhận dạng gốc. Token đã sửa mất điểm OCR
 * áp dụng trực tiếp cho token hiện tại và cần được Admin xem lại trước khi xác minh;
 * evidence gốc vẫn được giữ để truy vết đúng candidate mà engine từng trả về.
 */
export function syncPageTextToWords(
  draftText: string,
  existingWords: readonly AdminRevisionWordDTO[],
): PageTextWordSyncResult {
  const tokens = tokenizePageText(draftText);

  if (tokens.length !== existingWords.length) {
    return {
      status: "token-count-mismatch",
      tokens,
      expectedWordCount: existingWords.length,
      actualTokenCount: tokens.length,
      words: existingWords,
    };
  }

  const words = existingWords.map((word, index) => {
    const token = tokens[index];
    const tokenChanged = token !== word.text.normalize("NFC");
    return {
      ...word,
      text: token,
      normalized_text: normalizeVietnameseWord(token),
      ocr_confidence: tokenChanged ? null : word.ocr_confidence,
      ocr_score_source: tokenChanged ? null : word.ocr_score_source,
      // Keep immutable OCR outputs as provenance; source_text identifies the
      // original token, so they are never mistaken for evidence about the edit.
      ocr_evidence: word.ocr_evidence,
      // The server color was computed for the previous token. Drop it for an
      // edited token so the client classifier re-evaluates the current text
      // against the same evidence instead of showing a stale color.
      review_color_group: tokenChanged ? undefined : word.review_color_group,
      // The punctuation verdict described the previous surface as well.
      punctuation_status: tokenChanged ? undefined : word.punctuation_status,
      ocr_review_status: tokenChanged
        ? ("needs_review" as const)
        : (word.ocr_review_status ?? "needs_review"),
      bbox: [...word.bbox] as [number, number, number, number],
    };
  });

  return { status: "synchronized", tokens, words };
}

export type WordsToPageTextSyncResult =
  | { readonly status: "synchronized"; readonly text: string }
  | {
      readonly status: "token-count-mismatch";
      readonly text: string;
      readonly expectedWordCount: number;
      readonly actualTokenCount: number;
    };

/**
 * Đồng bộ danh sách từ đơn trở lại khung văn bản mà không làm vỡ cấu trúc
 * ngắt dòng.
 */
export function syncWordsToPageText(
  currentPageText: string,
  words: readonly AdminRevisionWordDTO[],
): WordsToPageTextSyncResult {
  const normalizedPageText = currentPageText.normalize("NFC");
  const segments = normalizedPageText.match(/\s+|\S+/gu) ?? [];
  const pageTokenCount = segments.filter(
    (segment) => !/^\s+$/u.test(segment),
  ).length;

  const hasInvalidWord = words.some(
    (word) => tokenizePageText(word.text).length !== 1,
  );
  if (pageTokenCount !== words.length || hasInvalidWord) {
    return {
      status: "token-count-mismatch",
      text: normalizedPageText,
      expectedWordCount: words.length,
      actualTokenCount: pageTokenCount,
    };
  }

  let wordIndex = 0;
  const text = segments
    .map((segment) => {
      if (/^\s+$/u.test(segment)) return segment;
      const nextWord = words[wordIndex++];
      return nextWord.text.trim().normalize("NFC");
    })
    .join("")
    .normalize("NFC");

  return { status: "synchronized", text };
}

export type PageWordRemovalResult =
  | {
      readonly status: "synchronized";
      readonly text: string;
      readonly words: readonly AdminRevisionWordDTO[];
    }
  | { readonly status: "alignment-mismatch" };

/**
 * Explicitly remove one OCR region selected by the reviewer. If they already
 * deleted the token in the draft, preserve that draft. Only when the remaining
 * text matches every surviving region may those regions be reindexed. Never
 * shift a legitimate word into another bbox merely because counts match.
 */
export function removePageWord(
  draftText: string,
  words: readonly AdminRevisionWordDTO[],
  wordIndex: number,
): PageWordRemovalResult {
  const removedOrdinal = words.findIndex(
    (word) => word.word_index === wordIndex,
  );
  if (removedOrdinal < 0) return { status: "alignment-mismatch" };
  const nextWords = words
    .filter((_, index) => index !== removedOrdinal)
    .map((word, index) => ({ ...word, word_index: index }));
  const text = draftText.normalize("NFC");
  const matches = [...text.matchAll(/\S+/gu)].filter(
    (match) => normalizeVietnameseWord(match[0]).length > 0,
  );
  function matchesSurvivors(tokens: readonly string[]) {
    return (
      tokens.length === nextWords.length &&
      tokens.every(
        (token, index) =>
          token === nextWords[index]?.text.trim().normalize("NFC"),
      )
    );
  }

  let nextText = text;
  if (!matchesSurvivors(matches.map((match) => match[0]))) {
    const removed = matches[removedOrdinal];
    if (
      matches.length !== words.length ||
      !removed ||
      !matchesSurvivors(
        matches
          .filter((_, index) => index !== removedOrdinal)
          .map((match) => match[0]),
      )
    ) {
      return { status: "alignment-mismatch" };
    }
    let start = removed.index;
    let end = start + removed[0].length;
    // Remove at most one horizontal separator. Preserve line breaks so that
    // deleting a region never joins two unrelated lines of the source page.
    if (/[^\S\r\n]/u.test(text[end] ?? "")) end += 1;
    else if (start > 0 && /[^\S\r\n]/u.test(text[start - 1] ?? "")) start -= 1;
    nextText = text.slice(0, start) + text.slice(end);
  }
  return { status: "synchronized", text: nextText, words: nextWords };
}
