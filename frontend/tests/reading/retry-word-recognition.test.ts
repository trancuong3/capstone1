import { describe, expect, it } from "vitest";

import {
  buildContrastiveKeyterms,
  classifyPracticePhraseTranscript,
  classifyRetryTranscript,
  hasConfusableNasalEnding,
  hasConfusableShortCoda,
  needsSpokenContext,
  normalizeVietnameseRetryToken,
  shortWordContext,
  retrySentenceContext,
} from "@/lib/reading/retry-word-recognition";
import { shouldAutoStopShortWordCapture } from "@/lib/reading/word-practice-engine";

describe("Vietnamese retry recognition", () => {
  it("offers one practice phrase for a tone, onset or coda contrast without accepting the alternative", () => {
    for (const [target, heard, context] of [
      ["có", "co\u0300", "Bé có một bông hoa."],
      ["nghỉ", "nghĩ", "Mình nghỉ một chút."],
      ["sương", "xương", "Làn sương mỏng."],
      ["trâu", "châu", "Đàn trâu về."],
      ["nắng", "lắng", "Nắng trên đồi."],
      ["bàn", "bàng", "Chiếc bàn nhỏ."],
      ["bàng", "bàn", "Lá bàng rơi."],
      ["mát", "mác", "Gió mát lành."],
      ["một", "mộc [tiếng ồn]", "Bé có một bông hoa."],
      ["hôm", "hôn", "Hôm nay nắng."],
    ]) {
      expect(needsSpokenContext(target, heard, context)).toBe(true);
      expect(classifyRetryTranscript(target, heard)).toBe("INCORRECT");
    }
    for (const heard of [
      "",
      "có",
      "cò ơi",
      "bò",
      "cờ",
      "9",
      "một hai",
      "có cò",
    ]) {
      expect(needsSpokenContext("có", heard, "Bé có hoa.")).toBe(false);
    }
    expect(needsSpokenContext("một", "mộc", "Một. Bông hoa.")).toBe(false);
    expect(needsSpokenContext("bàn", "băng", "Chiếc bàn nhỏ.")).toBe(false);
    expect(needsSpokenContext("mát", "mắc", "Gió mát lành.")).toBe(false);
    expect(needsSpokenContext("một", "mộc mạc", "Bé có một bông hoa.")).toBe(
      false,
    );
    expect(needsSpokenContext("có", "cò", "Có.")).toBe(false);
    expect(needsSpokenContext("có", "cò", "Bé đi học.")).toBe(false);
  });
  it("requests another take for a clipped phrase without awarding or penalizing a single matching part", () => {
    for (const fragment of ["lung", "linh", "lung [tiếng nhạc]"]) {
      expect(classifyPracticePhraseTranscript("lung linh", fragment)).toBe(
        "UNCERTAIN",
      );
    }
    expect(classifyPracticePhraseTranscript("lung linh", "lưng linh")).toBe(
      "INCORRECT",
    );
    expect(classifyPracticePhraseTranscript("lung linh", "lung linh")).toBe(
      "CORRECT",
    );
  });
  it.each([
    ["hai mươi mốt", "hai mươi một"],
    ["hai mươi mốt", "Hai mươi một!"],
    ["cỏ xanh", "có xanh"],
    ["con mèo", "con méo"],
    ["ngày mai đi học", "ngày mai đi hóc"],
  ])(
    "holds a single unscored tone mismatch in %s when the device heard %s",
    (target, heard) => {
      expect(
        classifyPracticePhraseTranscript(target, heard, { uncalibrated: true }),
      ).toBe("UNCERTAIN");
      expect(classifyPracticePhraseTranscript(target, heard)).toBe("INCORRECT");
    },
  );
  it("keeps the vowel, word and exact-match checks for unscored phrases", () => {
    const options = { uncalibrated: true };
    expect(
      classifyPracticePhraseTranscript("lung linh", "lưng linh", options),
    ).toBe("INCORRECT");
    expect(
      classifyPracticePhraseTranscript("hai mươi mốt", "hát như một", options),
    ).toBe("INCORRECT");
    expect(
      classifyPracticePhraseTranscript("hai mươi mốt", "hai mươi mốt", options),
    ).toBe("CORRECT");
  });
  it("accepts a bare digit from ASR without merging different sounds", () => {
    expect(classifyRetryTranscript("một", "1.")).toBe("CORRECT");
    expect(classifyRetryTranscript("một", "2.")).toBe("INCORRECT");
    expect(classifyRetryTranscript("một", "01")).toBe("INCORRECT");
    expect(classifyRetryTranscript("một", "mốt")).toBe("INCORRECT");
  });

  it("chooses the printed occurrence when a word repeats and never prompts across a sentence", () => {
    const page = ["Bà", "bế", "bé,", "bà", "ru", "bé.", "Bà", "đã", "về!"].map(
      (text) => ({ text }),
    );
    expect(shortWordContext("bà", retrySentenceContext(page, 3))).toBe(
      "bà ru bé",
    );
    expect(shortWordContext("bà", retrySentenceContext(page, 0))).toBe(
      "bà bế bé",
    );
    expect(shortWordContext("bé", retrySentenceContext(page, 5))).toBe(
      "bà ru bé",
    );
    expect(retrySentenceContext(page, 5)).not.toContain("đã");
    expect(retrySentenceContext(page, 6)).toBe("Bà đã về!");
    expect(retrySentenceContext(page, -1)).toBeNull();
    expect(retrySentenceContext(page, page.length)).toBeNull();
  });

  it("keeps a clipped context unscored without excusing a conflicting syllable in its place", () => {
    const options = { promptedPhrase: "Mây nghỉ chân" };
    for (const fragment of ["Mây", "chân", "Mây chân", "[tiếng ồn] Mây chân"]) {
      expect(classifyRetryTranscript("nghỉ", fragment, options)).toBe(
        "UNCERTAIN",
      );
    }
    expect(classifyRetryTranscript("nghỉ", "Mây nghĩ chân", options)).toBe(
      "INCORRECT",
    );
    expect(classifyRetryTranscript("nghỉ", "Mây nghỉ chân", options)).toBe(
      "CORRECT",
    );
    expect(classifyRetryTranscript("nghỉ", "chân")).toBe("INCORRECT");
    expect(classifyRetryTranscript("nghỉ", "bạn", options)).toBe("INCORRECT");
    expect(
      classifyRetryTranscript("nghỉ", "Mây", { promptedPhrase: "Mây đi học" }),
    ).toBe("INCORRECT");
  });

  it("keeps the last syllable with its neighbours when OCR drops a full stop", () => {
    expect(shortWordContext("cành", "Chim hót trên cành Bé An thức dậy")).toBe(
      "hót trên cành",
    );
    expect(shortWordContext("nghỉ", "Mây nghỉ Trời lại sáng")).toBe("mây nghỉ");
    expect(shortWordContext("sân trường", "Đến sân trường Cô đón em")).toBe(
      "đến sân trường",
    );
    expect(shortWordContext("bé", "Bé An thức dậy")).toBe("bé an thức");
    expect(shortWordContext("em", "EM YÊU TRƯỜNG EM")).toBe("em yêu trường");
  });

  it("offers a short book phrase and never scores the coaching sentence", () => {
    expect(shortWordContext("hôm", "Bé An thức dậy. Hôm nay nắng lên.")).toBe(
      "hôm nay nắng",
    );
    expect(shortWordContext("hôm", "Bé nói hôn.")).toBeNull();
    expect(shortWordContext("cành", "líu lo trên cành cây Bé An")).toBe(
      "cành cây",
    );
    expect(classifyRetryTranscript("hôm", "hôm nay nắng")).toBe("CORRECT");
    expect(classifyRetryTranscript("hôm", "hôn nay nắng")).toBe("INCORRECT");
    expect(
      classifyRetryTranscript("hôm", "Con thử đọc cả cụm hôm nay nắng nhé."),
    ).toBe("UNCERTAIN");
  });
  it.each([
    ["khỏe", "khỏe"],
    ["khỏe", "KHỎE"],
    ["đứa", "ĐỨA"],
    ["cá", "cá"],
    ["mẹ", "mẹ"],
  ])(
    "recognizes %s without losing Vietnamese spelling",
    (expected, transcript) => {
      expect(classifyRetryTranscript(expected, transcript)).toBe("CORRECT");
    },
  );

  it("normalizes decomposed Unicode to NFC and trims edge punctuation", () => {
    expect(normalizeVietnameseRetryToken("  ‘KHO\u0309E!’  ")).toBe("khỏe");
    expect(classifyRetryTranscript("khỏe", "  (KHO\u0309E!) ")).toBe("CORRECT");
  });

  it.each([
    ["cá", "ca"],
    ["mẹ", "me"],
    ["khỏe", "khoe"],
    ["đứa", "dứa"],
    ["cá", "cáo"],
    ["thức", "thực"],
    ["thực", "thức"],
    ["có", "cò"],
    ["có", "cỏ"],
    ["có", "cọ"],
    ["ăn", "anh"],
    ["thấp", "thập"],
  ])("keeps tone and word identity for %s / %s", (expected, transcript) => {
    expect(classifyRetryTranscript(expected, transcript)).toBe("INCORRECT");
  });

  it("accepts the exact word as a token in a short phrase", () => {
    expect(classifyRetryTranscript("khỏe", "Bé đọc khỏe nhé.")).toBe("CORRECT");
    expect(classifyRetryTranscript("mẹ", "Con gọi mẹ")).toBe("CORRECT");
  });

  it("rejects substring matches and leaves long dialogue uncertain", () => {
    expect(classifyRetryTranscript("cá", "cáo")).toBe("INCORRECT");
    expect(classifyRetryTranscript("mẹ", "bánh kem")).toBe("INCORRECT");
    expect(
      classifyRetryTranscript("khỏe", "Hôm nay con muốn kể một câu chuyện dài"),
    ).toBe("UNCERTAIN");
  });

  it("does not treat an empty transcript as an incorrect pronunciation", () => {
    expect(classifyRetryTranscript("khỏe", "   ")).toBe("NOT_RECOGNIZED");
  });

  it("distinguishes hôm, hôn and a clear reading with context", () => {
    expect(hasConfusableNasalEnding("hôm", "Hôn.")).toBe(true);
    expect(hasConfusableNasalEnding("hôm", "hồn")).toBe(false);
    expect(classifyRetryTranscript("hôm", "hôn")).toBe("INCORRECT");
    expect(classifyRetryTranscript("hôm", "Hôm nay")).toBe("CORRECT");
  });

  it("preserves the end of a short recording while speech is still settling", () => {
    expect(
      shouldAutoStopShortWordCapture({
        elapsedMs: 500,
        speechObserved: true,
        silenceElapsedMs: 220,
      }),
    ).toBe(false);
    expect(
      shouldAutoStopShortWordCapture({
        elapsedMs: 420,
        speechObserved: true,
        silenceElapsedMs: 280,
      }),
    ).toBe(false);
    expect(
      shouldAutoStopShortWordCapture({
        elapsedMs: 600,
        speechObserved: true,
        silenceElapsedMs: 280,
      }),
    ).toBe(true);
  });

  it("builds contrastive 6-tone and close-coda keyterms capped cleanly", () => {
    const co = buildContrastiveKeyterms("có", "Bé có một bông hoa.");
    expect(co.length).toBeLessThanOrEqual(14);
    expect(co).toEqual(
      expect.arrayContaining([
        "có",
        "co",
        "cò",
        "cỏ",
        "cõ",
        "cọ",
        "có một bông",
      ]),
    );

    const mot = buildContrastiveKeyterms("một");
    expect(mot.length).toBeLessThanOrEqual(14);
    expect(mot).toEqual(expect.arrayContaining(["một", "mốt", "mộc", "mộp"]));

    const dua = buildContrastiveKeyterms("đứa");
    expect(dua).toContain("dứa");
  });

  it("detects confusable nasal and stopped codas without forgiving wrong tones", () => {
    expect(hasConfusableShortCoda("hôm", "hôn")).toBe(true);
    expect(hasConfusableShortCoda("một", "mộc")).toBe(true);
    expect(hasConfusableShortCoda("một", "mốt")).toBe(false);
    expect(hasConfusableShortCoda("hôm", "hồn")).toBe(false);
  });

  it("handles hyphenated words, 10->mười, digits in phrases, phonics-in-progress, and padded/repeated phrases", () => {
    expect(classifyRetryTranscript("ô-tô", "ô tô")).toBe("CORRECT");
    expect(classifyRetryTranscript("ba-lô", "ba lô")).toBe("CORRECT");
    expect(classifyRetryTranscript("ô-tô", "ô tồ")).toBe("INCORRECT");

    expect(classifyRetryTranscript("mười", "10")).toBe("CORRECT");
    expect(classifyRetryTranscript("mười", "10 điểm")).toBe("CORRECT");
    expect(classifyRetryTranscript("bé có một", "bé có 1 bông hoa")).toBe(
      "CORRECT",
    );

    // Phonics spelling in progress returns UNCERTAIN instead of INCORRECT
    expect(classifyRetryTranscript("cá", "cờ a ca")).toBe("UNCERTAIN");
    expect(classifyRetryTranscript("cá", "cờ a ca sắc cá")).toBe("CORRECT");
    expect(classifyRetryTranscript("cá", "cờ a ca huyền cà")).toBe("INCORRECT");

    // Padded/repeated target phrase >4 tokens matches contiguously when tone is exact
    expect(classifyRetryTranscript("ba-lô", "con đọc ba lô ba lô ạ")).toBe(
      "CORRECT",
    );
    expect(classifyRetryTranscript("ba-lô", "ba lồ")).toBe("INCORRECT");

    // Wrong tones MUST continue to fail
    expect(classifyRetryTranscript("có", "cò")).toBe("INCORRECT");
    expect(classifyRetryTranscript("một", "mốt")).toBe("INCORRECT");
    expect(classifyRetryTranscript("đứa", "dứa")).toBe("INCORRECT");
  });
});
