import type { LocalOcrPageScanDTO } from "@/lib/api/page-match-service";
import { normalizeVietnameseWord } from "./vietnamese-text";

type Word = LocalOcrPageScanDTO["words"][number];

export type AccentChoice = {
  index: number;
  start: number;
  current: string;
  alternative: string;
  bbox: Word["bbox"];
};

const letters =
  /^[a-zđàáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ]{1,12}$/u;
const base = (s: string) =>
  s.normalize("NFD").replace(/\p{M}/gu, "").replaceAll("đ", "d");

function alternativeFor(word: Word, printed: string) {
  const token = printed.toLowerCase();
  const other = word.accent_alternative?.normalize("NFC").toLowerCase();
  if (
    !other ||
    !letters.test(other) ||
    !letters.test(token) ||
    other === token ||
    base(other) !== base(token)
  )
    return null;
  // Keep capital letters, including all caps, from the actual selected text.
  return Array.from(other, (letter, i) =>
    printed[i] === token[i] ? letter : letter.toUpperCase(),
  ).join("");
}

/** Only map a complete, ordered sequence. Never guess the occurrence of a
 * repeated word, or move a suggestion after the adult changes the text. */
export function accentChoices(
  words: readonly Word[],
  text: string,
): AccentChoice[] {
  if (
    !words.some((w) => w.accent_alternative) ||
    text !== text.normalize("NFC")
  )
    return [];
  const choices: AccentChoice[] = [];
  let index = 0;
  let offset = 0;
  let lineIndex = 0;
  for (const line of text.split("\n")) {
    for (const item of line.matchAll(/\S+/gu)) {
      const raw = item[0];
      if (!normalizeVietnameseWord(raw)) continue;
      const word = words[index];
      if (!word || word.word_index !== index || word.line_index !== lineIndex)
        return [];
      const original = word.text.normalize("NFC");
      const match = /^([\p{P}\p{S}]*)(\p{L}+)([\p{P}\p{S}]*)$/u.exec(original);
      const other = match && alternativeFor(word, match[2]);
      if (raw !== original) {
        if (!match || !other || raw !== match[1] + other + match[3]) return [];
      } else if (match && other) {
        const [x, y, w, h] = word.bbox;
        if (
          x >= 0 &&
          y >= 0 &&
          w > 0 &&
          h > 0 &&
          x + w <= 1.000001 &&
          y + h <= 1.000001
        )
          choices.push({
            index,
            start: offset + item.index + match[1].length,
            current: match[2],
            alternative: other,
            bbox: word.bbox,
          });
      }
      index++;
    }
    offset += line.length + 1;
    lineIndex++;
  }
  return index === words.length ? choices : [];
}

export function replaceAccent(text: string, choice: AccentChoice) {
  const end = choice.start + choice.current.length;
  if (text.slice(choice.start, end) !== choice.current) return text;
  return text.slice(0, choice.start) + choice.alternative + text.slice(end);
}
