import { describe, it, expect } from "vitest";
import { accentChoices, replaceAccent } from "@/lib/reading/scan-accent-review";

const word = (
  text: string,
  index: number,
  other?: string | null,
  line = 0,
) => ({
  word_index: index,
  line_index: line,
  text,
  normalized_text: text.replace(/[^\p{L}]/gu, "").toLowerCase(),
  bbox: [0.2, 0.3, 0.08, 0.04] as [number, number, number, number],
  accent_alternative: other,
});
const words = [
  word("Bà", 0),
  word("bà", 1, "bá"),
  word("ơi!", 2),
  word("Đỗ.", 3, "độ", 1),
];
const page = "— Bà   bà ơi!\nĐỗ.";
describe("So dấu với chữ in", () => {
  it("targets the correct occurrence and preserves case, punctuation and spacing", () => {
    const choices = accentChoices(words, page);
    expect(choices.map((c) => [c.current, c.alternative])).toEqual([
      ["bà", "bá"],
      ["Đỗ", "Độ"],
    ]);
    const changed = replaceAccent(page, choices[1]);
    expect(changed).toBe("— Bà   bà ơi!\nĐộ.");
    expect(replaceAccent(changed, choices[0])).toBe("— Bà   bá ơi!\nĐộ.");
    expect(accentChoices(words, changed)).toEqual([choices[0]]);
    expect(replaceAccent("x" + page, choices[0])).toBe("x" + page);
  });
  it("keeps quotation marks, uppercase and a dash while ignoring normalized duplicates", () => {
    const text = "“BÀ,” – BÉ!";
    const picks = accentChoices(
      [word("“BÀ,”", 0, "bá"), word("BÉ!", 1, "be\u0301")],
      text,
    );
    expect(picks).toHaveLength(1);
    expect(replaceAccent(text, picks[0])).toBe("“BÁ,” – BÉ!");
  });
  it("hides stale matches after manual changes or bad coordinates", () => {
    for (const text of [
      "Bà bà ơi! Đỗ.",
      "— Bà ơi!\nĐỗ.",
      "— Bé   bà ơi!\nĐỗ.",
      "Bà bà bà ơi!\nĐỗ.",
    ]) {
      expect(accentChoices(words, text)).toEqual([]);
    }
    expect(
      accentChoices(
        [{ ...word("Bà", 0, "bá"), bbox: [0.98, 0.3, 0.5, 0.1] }],
        "Bà",
      ),
    ).toEqual([]);
    expect(accentChoices([word("Bà", 1, "bá")], "Bà")).toEqual([]);
  });
  it.each([
    "",
    undefined,
    null,
    "bé",
    "ba con",
    "ba!",
    "<bá>",
    "bà",
    "ba5",
    "bå",
  ])("rejects invalid or unhelpful alternatives %s", (other) => {
    expect(accentChoices([word("Bà", 0, other)], "Bà")).toEqual([]);
  });
});
