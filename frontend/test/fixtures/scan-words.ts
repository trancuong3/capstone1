// Short, generated sentences. Keep the OCR and the reader word tables complete
// so a successful fixture never relies on a partial or stale word list.
export function scanWords(value: string) {
  const tokens = value
    .normalize("NFC")
    .trim()
    .split(/\s+/u)
    .filter((token) => /[^\p{P}\p{S}]|['-]/u.test(token));
  const lineHeight = 0.8 / Math.max(8, Math.ceil(tokens.length / 6));
  return tokens.map((text, word_index) => ({
    word_index,
    word_id: `99999999-9999-4999-8999-${String(word_index + 1).padStart(12, "0")}`,
    line_index: Math.floor(word_index / 6),
    text,
    normalized_text: text.toLowerCase().replace(/[.,!?]+$/u, ""),
    bbox: [
      0.1 + 0.13 * (word_index % 6),
      0.1 + lineHeight * Math.floor(word_index / 6),
      0.1,
      lineHeight / 2,
    ] as [number, number, number, number],
    ocr_confidence: 0.99,
  }));
}
