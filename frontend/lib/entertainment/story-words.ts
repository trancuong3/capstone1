import { normalizeVietnameseText } from "@/lib/reading/vietnamese-text";

// Vietnamese learning material stays in Vietnamese in every interface language.
export const storyStarters = [
  "Một hôm,",
  "Bỗng nhiên,",
  "Sau đó,",
  "Cuối cùng,",
];

export function endsInStoryStarter(draft: string) {
  const end = draft.trimEnd();
  if (!end.endsWith(",")) return false;
  const tail = ` ${end.normalize("NFC").toLocaleLowerCase("vi-VN").replace(/\s+/gu, " ")}`;
  return storyStarters.some((starter) =>
    tail.endsWith(` ${starter.toLocaleLowerCase("vi-VN")}`),
  );
}

/** Normalize a draft once for all word badges, keeping tones and token boundaries. */
export function storyWordMatcher(draft: string) {
  // Chuẩn hóa cả câu lẫn từ và so theo ranh giới để một phần của từ khác không được tính là bé
  // đã dùng từ gợi ý.
  const normalized = ` ${normalizeVietnameseText(draft)} `;
  return (word: string) => {
    const key = normalizeVietnameseText(word);
    return !!key && normalized.includes(` ${key} `);
  };
}

export function uniqueStoryWords(
  words: readonly string[],
  exclude: readonly string[] = [],
) {
  const used = new Set(exclude.map(normalizeVietnameseText));
  return words.filter((word) => {
    const key = normalizeVietnameseText(word);
    if (!key || used.has(key)) return false;
    used.add(key);
    return true;
  });
}
