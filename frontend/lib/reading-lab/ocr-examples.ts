/** Only the authored, synthetic fixtures in backend/tests/fixtures/ocr. */
export const OCR_CONDITIONS = {
  blur: "Ảnh mờ",
  bold: "Chữ đậm",
  childrens_font: "Phông chữ thiếu ký tự",
  clean: "Ảnh rõ",
  compressed: "Ảnh nén",
  curved: "Trang cong",
  diacritic_matrix: "Dấu tiếng Việt, chữ hoa",
  diacritic_matrix_lowercase: "Dấu tiếng Việt, chữ thường",
  dialogue: "Hội thoại",
  italic: "Chữ nghiêng",
  low_light: "Thiếu sáng",
  mixed_background: "Nền nhiều màu",
  near_edge: "Chữ sát mép",
  noise: "Ảnh nhiễu",
  over_exposed: "Dư sáng",
  punctuation: "Dấu câu",
  rotated: "Trang bị xoay",
  serif: "Chữ có chân",
  shadow: "Bóng đổ",
  small_text: "Chữ nhỏ",
  uneven_light: "Sáng không đều",
} as const;

export type OcrExample = {
  id: string;
  condition: keyof typeof OCR_CONDITIONS;
  sha256: string;
  expected: string;
  characters: number;
  before: { text: string; errors: number };
  after: { text: string; errors: number };
};

export function fixtureCondition(id: string) {
  const match = /^vi_([a-z_]+)_0[123]$/.exec(id);
  return match && Object.hasOwn(OCR_CONDITIONS, match[1])
    ? (match[1] as keyof typeof OCR_CONDITIONS)
    : null;
}

function normalize(text: string) {
  return text.trim().replace(/\s+/gu, " ").normalize("NFC");
}

/** Same NFC, whitespace and code point edit distance as the Python report.
 * Trace one optimal alignment for display, never use an example as a grade.
 */
export function markOcrDifferences(expected: string, text: string) {
  const ref = Array.from(normalize(expected));
  const actual = Array.from(normalize(text));
  if (Math.max(ref.length, actual.length) > 512)
    throw new Error("Unexpected OCR example length");
  const rows = Array.from({ length: ref.length + 1 }, (_, i) => {
    const row = new Uint16Array(actual.length + 1);
    row[0] = i;
    return row;
  });
  for (let j = 0; j <= actual.length; j++) rows[0][j] = j;
  for (let i = 1; i <= ref.length; i++) {
    for (let j = 1; j <= actual.length; j++) {
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + Number(ref[i - 1] !== actual[j - 1]),
      );
    }
  }
  let i = ref.length,
    j = actual.length;
  const edits: { from: string; to: string }[] = [];
  while (i || j) {
    if (
      i &&
      j &&
      rows[i][j] === rows[i - 1][j - 1] + Number(ref[i - 1] !== actual[j - 1])
    ) {
      edits.push({ from: ref[--i], to: actual[--j] });
    } else if (i && rows[i][j] === rows[i - 1][j] + 1) {
      edits.push({ from: ref[--i], to: "" });
    } else {
      edits.push({ from: "", to: actual[--j] });
    }
  }
  return edits.reverse();
}
