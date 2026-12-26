import type {
  CameraPageMatchDTO,
  CameraSpotlightLineDTO,
  LocalOcrPageScanDTO,
} from "@/lib/api/page-match-service";

// Publication keeps standalone apostrophes and hyphens as tokens. Other
// standalone punctuation stays in the text but has no highlighted word.
const isWord = (token: string) => /[^\p{P}\p{S}]|['-]/u.test(token);

function sameWords(
  words: readonly { word_index: number; text: string }[] | undefined,
  expected: readonly string[],
) {
  return (
    Array.isArray(words) &&
    words.length === expected.length &&
    words.every(
      (word, i) =>
        word?.word_index === i &&
        typeof word.text === "string" &&
        word.text.normalize("NFC") === expected[i],
    )
  );
}

export function reviewedWordsMatch(
  text: string | undefined,
  words: readonly { word_index: number; text: string }[] | undefined,
) {
  if (typeof text !== "string" || !text.trim()) return false;
  const expected = text.normalize("NFC").trim().split(/\s+/u).filter(isWord);
  return expected.length > 0 && sameWords(words, expected);
}

// A completed OCR job is not a reading decision. Old, partial or contradictory
// responses must fail closed, including when opened from the parent's history.
export function scanVerdict(result: LocalOcrPageScanDTO | null | undefined) {
  if (
    !result ||
    result.status !== "SUCCEEDED" ||
    !result.scan_job_id?.trim() ||
    !result.ocr_text?.trim() ||
    result.review_hint != null ||
    result.parent_draft
  )
    return "hold";
  // Mirror the publication tokenizer. Keep all Vietnamese marks, case and
  // attached punctuation. Standalone punctuation has no highlighted word.
  const expected = result.ocr_text
    .normalize("NFC")
    .trim()
    .split(/\s+/u)
    .filter(isWord);
  if (
    !expected.length ||
    result.word_count !== expected.length ||
    !sameWords(result.words, expected)
  )
    return "hold";
  if (
    result.review_status === "VERIFIED_IMAGE" &&
    result.matched === true &&
    result.match_confidence === 1 &&
    result.matched_book_id?.trim() &&
    result.matched_page?.page_id?.trim() &&
    result.matched_page.page_revision_id?.trim() &&
    Number.isSafeInteger(result.matched_page.page_number) &&
    result.matched_page.page_number > 0 &&
    result.matched_page.confidence === 1 &&
    (result.matched_page.text == null ||
      result.matched_page.text.normalize("NFC") ===
        result.ocr_text.normalize("NFC")) &&
    sameWords(result.matched_page.words, expected)
  )
    return "library";
  if (
    result.review_status === "APPROVED" &&
    result.matched === false &&
    result.match_confidence === 0 &&
    !result.matched_book_id &&
    !result.matched_page &&
    !result.matched_book_title
  )
    return "read";
  return "hold";
}

// A visual resemblance cannot authorize a library shortcut. Build every
// line from the reviewed transcript. Geometry may be missing or incomplete
// and is never a source of words, even if the response contains line labels.
export function reviewedCameraMatch(
  result: CameraPageMatchDTO,
  requestedBook?: string,
) {
  const page = result.matched_page;
  if (
    result.review_status !== "VERIFIED_LIBRARY_PAGE" ||
    result.exact_image !== true ||
    result.scan_job != null ||
    result.status_code !== "MATCHED" ||
    !result.framing_valid ||
    !result.matched ||
    !result.book_id?.trim() ||
    (requestedBook && result.book_id !== requestedBook) ||
    !page?.page_id?.trim() ||
    !page.page_revision_id?.trim() ||
    !Number.isSafeInteger(page.page_number) ||
    page.page_number < 1 ||
    !page.text?.trim() ||
    result.confidence <= 0 ||
    page.confidence !== result.confidence
  )
    return null;

  const tokens = page.text.normalize("NFC").trim().split(/\s+/u);
  const expected = tokens.filter(isWord);
  if (!expected.length || !sameWords(page.words, expected)) return null;
  const geometry = new Map(
    result.spotlight_lines?.map((line) => [line.line_index, line.points]),
  );
  const lines: CameraSpotlightLineDTO[] = [];
  let word = 0;
  for (const token of tokens) {
    const spoken = isWord(token);
    const index = Math.min(word, page.words.length - 1);
    const lineIndex = page.words[index].line_index ?? 0;
    let line = lines.at(-1);
    if (!line || line.line_index !== lineIndex) {
      line = {
        line_index: lineIndex,
        points: geometry.get(lineIndex) ?? [],
        text: "",
        word_count: 0,
      };
      lines.push(line);
    }
    line.text += (line.text ? " " : "") + token;
    if (spoken) {
      word++;
      line.word_count++;
    }
  }
  return { bookId: result.book_id, page, lines, confidence: result.confidence };
}
