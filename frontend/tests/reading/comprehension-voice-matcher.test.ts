import { describe, expect, it } from "vitest";

import {
  analyzeComprehensionVoiceInput,
  choiceLetterForSpeech,
  matchComprehensionVoiceInput,
} from "@/lib/reading/comprehension-voice-matcher";
import type { ComprehensionChoiceUI } from "@/types/reading";

const NEAR_IDENTICAL_CHOICES: readonly ComprehensionChoiceUI[] = [
  { id: "A", label: "Bạn Lan", value: "Bạn Lan" },
  { id: "B", label: "Bạn An", value: "Bạn An" },
  { id: "C", label: "Bạn An nhỏ", value: "Bạn An nhỏ" },
];

const SHUFFLED_CHOICES: readonly ComprehensionChoiceUI[] = [
  { id: "A", label: "Cô giáo", value: "Cô giáo" },
  { id: "B", label: "Bạn Lan", value: "Bạn Lan" },
  { id: "C", label: "Bạn An", value: "Bạn An" },
];

const NUMERIC_CHOICES: readonly ComprehensionChoiceUI[] = [
  { id: "A", label: "2", value: "2" },
  { id: "B", label: "3", value: "3" },
  { id: "C", label: "0", value: "0" },
  { id: "D", label: "10", value: "10" },
];

const ANIMAL_CHOICES: readonly ComprehensionChoiceUI[] = [
  { id: "A", label: "Con dê", value: "Con dê" },
  { id: "B", label: "Xe đạp", value: "Xe đạp" },
  { id: "C", label: "Lá cờ", value: "Lá cờ" },
  { id: "D", label: "Con mèo", value: "Con mèo" },
];

describe("comprehension-voice-matcher", () => {
  it("keeps strict answer-key isolation (only accepts transcript + visibleChoices)", () => {
    expect(analyzeComprehensionVoiceInput.length).toBe(2);
    expect(matchComprehensionVoiceInput.length).toBe(2);
  });

  it.each([
    ["B", "B", "letter"],
    ["bê", "B", "letter"],
    ["câu B", "B", "letter"],
    ["dạ, con chọn bê ạ", "B", "letter"],
    ["đáp án b", "B", "letter"],
    ["chữ xê", "C", "letter"],
    ["Bạn An", "B", "content"],
    ["cho bạn An", "B", "content"],
    ["B, bạn An ạ", "B", "letter_and_content"],
    ["Bạn Lan", "A", "content"],
    ["Bạn An nhỏ", "C", "content"],
    ["cho bạn An nhỏ", "C", "content"],
    ["câu C bạn An nhỏ", "C", "letter_and_content"],
    ["A… à không, con chọn B", "B", "letter"],
    ["A, không, con chọn B", "B", "letter"],
    ["không phải Bạn Lan, ý con là Bạn An", "B", "content"],
    ["đổi sang đáp án C", "C", "letter"],
    ["bê bê", "B", "letter"],
    ["câu thứ nhất", "A", "ordinal"],
    ["chọn câu hai", "B", "ordinal"],
  ] as const)(
    "resolves clear choice '%s' -> %s (%s)",
    (spoken, expectedId, matchedBy) => {
      const res = analyzeComprehensionVoiceInput(
        spoken,
        NEAR_IDENTICAL_CHOICES,
      );
      expect(res).toMatchObject({
        type: "CHOICE",
        choice: { id: expectedId },
        matchedBy,
      });
    },
  );

  it.each([
    ["Ạ", "NONE"],
    ["à…", "NONE"],
    ["dạ", "NONE"],
    ["ờ ừm nhé", "NONE"],
    ["A hay B nhỉ?", "AMBIGUOUS"],
    ["A hoặc B", "AMBIGUOUS"],
    ["con không chọn bạn An", "NEGATED"],
    ["không phải bạn Lan", "NEGATED"],
    ["hôm nay trời đẹp quá", "NONE"],
    ["cháu thích đọc truyện tranh", "NONE"],
    ["Bạn", "AMBIGUOUS"],
  ] as const)(
    "keeps quiz open for filler/hesitation/negation/off-book '%s' -> %s",
    (spoken, expectedType) => {
      const res = analyzeComprehensionVoiceInput(
        spoken,
        NEAR_IDENTICAL_CHOICES,
      );
      expect(res.type).toBe(expectedType);
      expect(
        matchComprehensionVoiceInput(spoken, NEAR_IDENTICAL_CHOICES),
      ).toEqual({
        type: "NONE",
      });
    },
  );

  it("formats clarification prompt for conflict 'A, bạn An' and ambiguous 'Bạn'", () => {
    const conflict = analyzeComprehensionVoiceInput(
      "A, bạn An",
      NEAR_IDENTICAL_CHOICES,
    );
    expect(conflict).toMatchObject({
      type: "CONFLICT",
      letterChoice: { id: "A", label: "Bạn Lan" },
      contentChoice: { id: "B", label: "Bạn An" },
      clarificationPrompt: "Con chọn Bạn Lan hay Bạn An?",
    });

    const ambiguous = analyzeComprehensionVoiceInput(
      "Bạn",
      NEAR_IDENTICAL_CHOICES,
    );
    expect(ambiguous).toMatchObject({
      type: "AMBIGUOUS",
      clarificationPrompt: "Con chọn Bạn Lan hay Bạn An?",
    });
  });

  it("recognizes replay & stop commands for both Cô and Thầy", () => {
    expect(
      analyzeComprehensionVoiceInput(
        "Cô đọc lại giúp con",
        NEAR_IDENTICAL_CHOICES,
      ),
    ).toEqual({ type: "REPLAY" });
    expect(
      analyzeComprehensionVoiceInput(
        "Thầy đọc lại giúp con",
        NEAR_IDENTICAL_CHOICES,
      ),
    ).toEqual({ type: "REPLAY" });
    expect(
      analyzeComprehensionVoiceInput("Dừng lại", NEAR_IDENTICAL_CHOICES),
    ).toEqual({ type: "STOP" });
    expect(
      analyzeComprehensionVoiceInput("nghỉ một chút", NEAR_IDENTICAL_CHOICES),
    ).toEqual({ type: "STOP" });
  });

  it.each([
    ["hai", "A"],
    ["số hai", "A"],
    ["con chọn số 2", "A"],
    ["ba", "B"],
    ["số ba", "B"],
    ["không", "C"],
    ["số không", "C"],
    ["mười", "D"],
  ] as const)(
    "matches Vietnamese spoken digits '%s' -> numeric choice %s",
    (spoken, expectedId) => {
      const res = analyzeComprehensionVoiceInput(spoken, NUMERIC_CHOICES);
      expect(res).toMatchObject({
        type: "CHOICE",
        choice: { id: expectedId },
        matchedBy: "content",
      });
    },
  );

  it("treats explicit positional 'câu hai' as ordinal B even when options are numbers", () => {
    const res = analyzeComprehensionVoiceInput("câu hai", NUMERIC_CHOICES);
    expect(res).toMatchObject({
      type: "CHOICE",
      choice: { id: "B", label: "3" },
      matchedBy: "ordinal",
    });
  });

  it("handles NFC and NFD Unicode identically for transcripts and choices", () => {
    const nfdChoices = NEAR_IDENTICAL_CHOICES.map((c) => ({
      ...c,
      label: c.label.normalize("NFD"),
      value: c.value.normalize("NFD"),
    }));
    const nfdSpoken = "dạ, con chọn Bạn An ạ".normalize("NFD");
    const nfcSpoken = "dạ, con chọn Bạn An ạ".normalize("NFC");

    const fromNfd = analyzeComprehensionVoiceInput(nfdSpoken, nfdChoices);
    const fromNfc = analyzeComprehensionVoiceInput(nfcSpoken, nfdChoices);

    expect(fromNfd).toMatchObject({
      type: "CHOICE",
      choice: { id: "B" },
      matchedBy: "content",
    });
    expect(fromNfc).toMatchObject({
      type: "CHOICE",
      choice: { id: "B" },
      matchedBy: "content",
    });
  });

  it("works with shuffled choice order and avoids false inline letter conflicts on words like dê/xe/cờ", () => {
    expect(
      analyzeComprehensionVoiceInput("Bạn An", SHUFFLED_CHOICES),
    ).toMatchObject({
      type: "CHOICE",
      choice: { id: "C", label: "Bạn An" },
    });
    expect(analyzeComprehensionVoiceInput("C", SHUFFLED_CHOICES)).toMatchObject(
      {
        type: "CHOICE",
        choice: { id: "C", label: "Bạn An" },
      },
    );
    expect(
      analyzeComprehensionVoiceInput("Con dê", ANIMAL_CHOICES),
    ).toMatchObject({
      type: "CHOICE",
      choice: { id: "A", label: "Con dê" },
      matchedBy: "content",
    });
    expect(
      analyzeComprehensionVoiceInput("Xe đạp", ANIMAL_CHOICES),
    ).toMatchObject({
      type: "CHOICE",
      choice: { id: "B", label: "Xe đạp" },
      matchedBy: "content",
    });
    expect(
      analyzeComprehensionVoiceInput("Lá cờ", ANIMAL_CHOICES),
    ).toMatchObject({
      type: "CHOICE",
      choice: { id: "C", label: "Lá cờ" },
      matchedBy: "content",
    });
  });

  it("blocks Vietnamese homophone nouns as bare letters and resolves content without false conflicts", () => {
    // Bare homophones must never hijack Choice C/D when spoken without an explicit marker;
    // when they match a visible choice's distinctive noun, resolve content cleanly instead.
    const deRes = analyzeComprehensionVoiceInput("dê", ANIMAL_CHOICES);
    expect(deRes).toMatchObject({
      type: "CHOICE",
      choice: { id: "A", label: "Con dê" },
      matchedBy: "content",
    });
    expect(deRes).not.toMatchObject({ type: "CHOICE", choice: { id: "D" } });

    const xeRes = analyzeComprehensionVoiceInput("xe", ANIMAL_CHOICES);
    expect(xeRes).toMatchObject({
      type: "CHOICE",
      choice: { id: "B", label: "Xe đạp" },
      matchedBy: "content",
    });
    expect(xeRes).not.toMatchObject({ type: "CHOICE", choice: { id: "C" } });

    // "đề" in "đề bài nói xe đạp" must not trigger a CONFLICT with Choice D
    expect(
      analyzeComprehensionVoiceInput("đề bài nói xe đạp", ANIMAL_CHOICES),
    ).toMatchObject({
      type: "CHOICE",
      choice: { id: "B", label: "Xe đạp" },
      matchedBy: "content",
    });

    // When Choice A contains "dê", "Con dê trắng" picks A (never CONFLICT or D)
    const goatChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Con dê trắng", value: "Con dê trắng" },
      { id: "B", label: "Con mèo", value: "Con mèo" },
      { id: "C", label: "Con gà", value: "Con gà" },
      { id: "D", label: "Con vịt", value: "Con vịt" },
    ];
    expect(
      analyzeComprehensionVoiceInput("Con dê trắng", goatChoices),
    ).toMatchObject({
      type: "CHOICE",
      choice: { id: "A", label: "Con dê trắng" },
      matchedBy: "content",
    });
    expect(
      analyzeComprehensionVoiceInput("đáp án dê", ANIMAL_CHOICES),
    ).not.toMatchObject({ type: "CHOICE", choice: { id: "D" } });

    // Explicit marker + homophone absent from all visible choice labels matches letter
    const nonHomophoneChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Con mèo", value: "Con mèo" },
      { id: "B", label: "Con cá", value: "Con cá" },
      { id: "C", label: "Con gà", value: "Con gà" },
      { id: "D", label: "Con vịt", value: "Con vịt" },
    ];
    expect(
      analyzeComprehensionVoiceInput("chọn xe", nonHomophoneChoices),
    ).toMatchObject({
      type: "CHOICE",
      choice: { id: "C" },
      matchedBy: "letter",
    });
    expect(
      analyzeComprehensionVoiceInput("đáp án dê", nonHomophoneChoices),
    ).toMatchObject({
      type: "CHOICE",
      choice: { id: "D" },
      matchedBy: "letter",
    });
  });

  it("maps choice letters for speech", () => {
    expect(choiceLetterForSpeech(SHUFFLED_CHOICES[0], 0)).toBe("A");
    expect(choiceLetterForSpeech({ id: "", label: "X", value: "X" }, 2)).toBe(
      "C",
    );
  });

  describe("R1 hardening: GDPT 2018 phonics, polite tone variants, long marker phrases, classifier stripping & diacritic fallback", () => {
    const STORY_CHOICES: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Một chú chim nhỏ", value: "Một chú chim nhỏ" },
      { id: "B", label: "Ông mặt trời to tròn", value: "Ông mặt trời to tròn" },
      { id: "C", label: "Những bông hoa hồng", value: "Những bông hoa hồng" },
      { id: "D", label: "Cái cây", value: "Cái cây" },
    ];

    it("accepts 'ây' and explicit-marker tone variants for A while keeping bare fillers/particles rejected", () => {
      for (const spoken of [
        "ây",
        "đáp án á",
        "chọn à",
        "câu ạ",
        "đáp án á ạ",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(spoken, STORY_CHOICES),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A" },
          matchedBy: "letter",
        });
      }
      for (const filler of ["à", "ạ", "á", "dạ ạ", "cô ơi á"]) {
        expect(analyzeComprehensionVoiceInput(filler, STORY_CHOICES).type).toBe(
          "NONE",
        );
      }
      expect(
        analyzeComprehensionVoiceInput("đáp án B ạ", STORY_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B" },
        matchedBy: "letter",
      });
    });

    it("resolves GDPT 2018 phonics aliases when absent from visible choices and guards against visible-label collisions", () => {
      for (const spokenB of ["bờ", "bi", "pê", "đáp án bi", "chọn bờ"]) {
        expect(
          analyzeComprehensionVoiceInput(spokenB, STORY_CHOICES),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "B" },
          matchedBy: "letter",
        });
      }
      for (const spokenC of [
        "cờ",
        "xi",
        "si",
        "xì",
        "sì",
        "see",
        "đáp án xi",
        "chọn cờ",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(spokenC, STORY_CHOICES),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "C" },
          matchedBy: "letter",
        });
      }

      // Homophones stay strictly explicit-marker-only
      for (const bareHomophone of ["xe", "se", "be", "de", "dê", "đề"]) {
        expect(
          analyzeComprehensionVoiceInput(bareHomophone, STORY_CHOICES).type,
        ).toBe("NONE");
      }
      expect(
        analyzeComprehensionVoiceInput("chọn xe", STORY_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "C" },
        matchedBy: "letter",
      });

      // Visible-label collision guard: "Lá cờ", "Bờ sông", "Viên bi" must never hijack as letters
      const collisionChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Viên bi", value: "Viên bi" },
        { id: "B", label: "Lá cờ", value: "Lá cờ" },
        { id: "C", label: "Bờ sông", value: "Bờ sông" },
      ];
      expect(
        analyzeComprehensionVoiceInput("bi", collisionChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Viên bi" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("đáp án bi", collisionChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Viên bi" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("cờ", collisionChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Lá cờ" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("bờ sông", collisionChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "C", label: "Bờ sông" },
        matchedBy: "content",
      });
    });

    it("relaxes token cap to 16 only when an explicit choice marker is present", () => {
      expect(
        analyzeComprehensionVoiceInput(
          "cô ơi cho con chọn đáp án A nha cô",
          STORY_CHOICES,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A" },
        matchedBy: "letter",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "dạ thưa cô cho con chọn câu thứ nhất ạ",
          STORY_CHOICES,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A" },
        matchedBy: "ordinal",
      });

      // Long unmarked sentence without an explicit choice marker remains rejected
      expect(
        analyzeComprehensionVoiceInput(
          "hôm nay bạn nhỏ đi học ở trường rất vui a",
          STORY_CHOICES,
        ).type,
      ).toBe("NONE");
    });

    it("matches natural partial answer phrases via symmetric classifier stripping and 1-2 distinctive tokens", () => {
      expect(
        analyzeComprehensionVoiceInput("chim nhỏ", STORY_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Một chú chim nhỏ" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("chú chim", STORY_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Một chú chim nhỏ" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("mặt trời", STORY_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Ông mặt trời to tròn" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("hoa hồng", STORY_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "C", label: "Những bông hoa hồng" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("bông hoa", STORY_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "C", label: "Những bông hoa hồng" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("cái cây", STORY_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "D", label: "Cái cây" },
        matchedBy: "content",
      });

      // Bare classifiers stay blocked
      for (const bareClassifier of ["bạn", "con", "ông"]) {
        expect(
          analyzeComprehensionVoiceInput(bareClassifier, STORY_CHOICES).type,
        ).toBe("NONE");
      }

      // Shared distinctive words remain AMBIGUOUS when >= 2 choices share them
      const flowerChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Những bông hoa hồng", value: "Những bông hoa hồng" },
        { id: "B", label: "Bông hoa cúc", value: "Bông hoa cúc" },
      ];
      expect(
        analyzeComprehensionVoiceInput("bông hoa", flowerChoices).type,
      ).toBe("AMBIGUOUS");
    });

    it("supports careful diacritic-tolerant fallback only when unambiguous and non-negated", () => {
      expect(
        analyzeComprehensionVoiceInput("ban an", SHUFFLED_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "C", label: "Bạn An" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("mat troi", STORY_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Ông mặt trời to tròn" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("hoa hong", STORY_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "C", label: "Những bông hoa hồng" },
        matchedBy: "content",
      });

      // Reject folded negation/hesitation, single folded tokens, and ambiguous ties
      expect(
        analyzeComprehensionVoiceInput(
          "con khong chon ban an",
          SHUFFLED_CHOICES,
        ).type,
      ).toBe("NEGATED");
      expect(
        matchComprehensionVoiceInput("con khong chon ban an", SHUFFLED_CHOICES),
      ).toEqual({ type: "NONE" });
      expect(
        analyzeComprehensionVoiceInput("ban an hay ban lan", SHUFFLED_CHOICES)
          .type,
      ).toBe("AMBIGUOUS");
      expect(
        analyzeComprehensionVoiceInput("ban an hoac ban lan", SHUFFLED_CHOICES)
          .type,
      ).toBe("AMBIGUOUS");
      expect(
        analyzeComprehensionVoiceInput("mat troi hoac hoa hong", STORY_CHOICES)
          .type,
      ).toBe("NONE");
      expect(analyzeComprehensionVoiceInput("ma", STORY_CHOICES).type).toBe(
        "NONE",
      );

      const tieChoices: readonly ComprehensionChoiceUI[] = [
        {
          id: "A",
          label: "Mặt trời đỏ",
          value: "Mặt trời đỏ",
        },
        {
          id: "B",
          label: "Mặt trời vàng",
          value: "Mặt trời vàng",
        },
      ];
      expect(analyzeComprehensionVoiceInput("mat troi", tieChoices).type).toBe(
        "NONE",
      );

      const sharedTokenTieChoices: readonly ComprehensionChoiceUI[] = [
        {
          id: "A",
          label: "Chú chim nhỏ màu vàng",
          value: "Chú chim nhỏ màu vàng",
        },
        {
          id: "B",
          label: "Chú chim nhỏ màu xanh",
          value: "Chú chim nhỏ màu xanh",
        },
      ];
      expect(
        analyzeComprehensionVoiceInput("chim nho vang", sharedTokenTieChoices)
          .type,
      ).toBe("AMBIGUOUS");
    });
  });

  describe("Iteration 2 challenger regressions (label collisions, mixed-diacritic negation, filler-prefix ambiguity, pre-norm 'một')", () => {
    it("Bug 1: returns AMBIGUOUS instead of letter hijacking when multi-char letter aliases collide with >= 2 visible options, while keeping single ASCII letters and single-choice visible labels working", () => {
      const beCollisionChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Con mèo", value: "Con mèo" },
        { id: "B", label: "Con chó", value: "Con chó" },
        { id: "C", label: "Bê vàng", value: "Bê vàng" },
        { id: "D", label: "Bê đen", value: "Bê đen" },
      ];
      expect(
        analyzeComprehensionVoiceInput("đáp án bê", beCollisionChoices),
      ).toMatchObject({
        type: "AMBIGUOUS",
        candidates: [
          { id: "C", label: "Bê vàng" },
          { id: "D", label: "Bê đen" },
        ],
      });
      // Single ASCII letter "B" is not in visible labels and still resolves to Choice B
      expect(
        analyzeComprehensionVoiceInput("đáp án B", beCollisionChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Con chó" },
        matchedBy: "letter",
      });

      const ayCollisionChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Con mèo", value: "Con mèo" },
        { id: "B", label: "Cái ây lớn", value: "Cái ây lớn" },
        { id: "C", label: "Cái ây nhỏ", value: "Cái ây nhỏ" },
      ];
      expect(
        analyzeComprehensionVoiceInput("đáp án ây", ayCollisionChoices),
      ).toMatchObject({
        type: "AMBIGUOUS",
        candidates: [
          { id: "B", label: "Cái ây lớn" },
          { id: "C", label: "Cái ây nhỏ" },
        ],
      });

      const xeCollisionChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Xê dịch", value: "Xê dịch" },
        { id: "B", label: "Xê ra", value: "Xê ra" },
        { id: "C", label: "Con mèo", value: "Con mèo" },
      ];
      expect(
        analyzeComprehensionVoiceInput("chọn xê", xeCollisionChoices),
      ).toMatchObject({
        type: "AMBIGUOUS",
        candidates: [
          { id: "A", label: "Xê dịch" },
          { id: "B", label: "Xê ra" },
        ],
      });

      const deCollisionChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Con mèo", value: "Con mèo" },
        { id: "B", label: "Con chó", value: "Con chó" },
        { id: "C", label: "Đê điều", value: "Đê điều" },
        { id: "D", label: "Đê sông", value: "Đê sông" },
      ];
      expect(
        analyzeComprehensionVoiceInput("đáp án đê", deCollisionChoices),
      ).toMatchObject({
        type: "AMBIGUOUS",
        candidates: [
          { id: "C", label: "Đê điều" },
          { id: "D", label: "Đê sông" },
        ],
      });

      // Single-choice visible-label match remains intact
      const singleBeChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Con mèo", value: "Con mèo" },
        { id: "B", label: "Con chó", value: "Con chó" },
        { id: "C", label: "Con bê", value: "Con bê" },
        { id: "D", label: "Con gà", value: "Con gà" },
      ];
      expect(
        analyzeComprehensionVoiceInput("đáp án bê", singleBeChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "C", label: "Con bê" },
        matchedBy: "content",
      });

      // Shared single ASCII letter content word also stays AMBIGUOUS
      const sharedBChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Nhóm B", value: "Nhóm B" },
        { id: "B", label: "Con chó", value: "Con chó" },
        { id: "C", label: "Nhóm B nhỏ", value: "Nhóm B nhỏ" },
      ];
      expect(
        analyzeComprehensionVoiceInput("đáp án B", sharedBChoices),
      ).toMatchObject({
        type: "AMBIGUOUS",
        candidates: [
          { id: "A", label: "Nhóm B" },
          { id: "C", label: "Nhóm B nhỏ" },
        ],
      });
    });

    it("Bug 2: blocks mixed-diacritic negations and inverted negations as NEGATED without false positives on legitimate Vietnamese choice phrases", () => {
      for (const negatedSpoken of [
        "khong chon bạn an",
        "khong phai bạn an",
        "dung chon bạn an",
        "chang chon bạn an",
        "khong phai con chon bạn an",
        "con khong chon ban an",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES)
            .type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES),
        ).toEqual({ type: "NONE" });
      }

      // Zero false positives when a legitimate visible choice phrase folds to the same ASCII tokens
      const lookalikeChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Không dùng túi nhựa", value: "Không dùng túi nhựa" },
        { id: "B", label: "Đứng chôn chân", value: "Đứng chôn chân" },
        { id: "C", label: "Chàng phải đi", value: "Chàng phải đi" },
      ];
      expect(
        analyzeComprehensionVoiceInput("Không dùng túi nhựa", lookalikeChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Không dùng túi nhựa" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("Đứng chôn chân", lookalikeChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Đứng chôn chân" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("Chàng phải đi", lookalikeChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "C", label: "Chàng phải đi" },
        matchedBy: "content",
      });
    });

    it("Bug 3: treats filler/classifier-stripped single words ('bàn', 'mèo') as AMBIGUOUS across overlapping choices while preserving exact unstripped matches", () => {
      const tableChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Cái bàn", value: "Cái bàn" },
        { id: "B", label: "Bàn học", value: "Bàn học" },
        { id: "C", label: "Cái ghế", value: "Cái ghế" },
      ];
      expect(analyzeComprehensionVoiceInput("bàn", tableChoices)).toMatchObject(
        {
          type: "AMBIGUOUS",
          candidates: [
            { id: "A", label: "Cái bàn" },
            { id: "B", label: "Bàn học" },
          ],
        },
      );
      expect(
        analyzeComprehensionVoiceInput("Cái bàn", tableChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Cái bàn" },
        matchedBy: "content",
      });

      const catChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Con mèo", value: "Con mèo" },
        { id: "B", label: "Mèo tam thể", value: "Mèo tam thể" },
        { id: "C", label: "Con chó", value: "Con chó" },
      ];
      expect(analyzeComprehensionVoiceInput("mèo", catChoices)).toMatchObject({
        type: "AMBIGUOUS",
        candidates: [
          { id: "A", label: "Con mèo" },
          { id: "B", label: "Mèo tam thể" },
        ],
      });
      expect(
        analyzeComprehensionVoiceInput("Con mèo", catChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Con mèo" },
        matchedBy: "content",
      });

      // Exact unstripped full-label match ("Bạn An") still resolves uniquely
      expect(
        analyzeComprehensionVoiceInput("Bạn An", NEAR_IDENTICAL_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Bạn An" },
        matchedBy: "content",
      });
    });

    it("Bug 4: strips 'một' as a classifier before numeric normalization ('một chú chim' -> 'Con chim nhỏ') while preserving literal '1' numeric choices", () => {
      const birdChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Con chim nhỏ", value: "Con chim nhỏ" },
        {
          id: "B",
          label: "Ông mặt trời to tròn",
          value: "Ông mặt trời to tròn",
        },
        {
          id: "C",
          label: "Những bông hoa hồng",
          value: "Những bông hoa hồng",
        },
      ];
      expect(
        analyzeComprehensionVoiceInput("một chú chim", birdChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Con chim nhỏ" },
        matchedBy: "content",
      });

      const oneNumericChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "1", value: "1" },
        { id: "B", label: "2", value: "2" },
        { id: "C", label: "3", value: "3" },
        { id: "D", label: "10", value: "10" },
      ];
      expect(
        analyzeComprehensionVoiceInput("một", oneNumericChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "1" },
        matchedBy: "content",
      });
    });
  });

  describe("Iteration 3 challenger regressions (accented negation hijacking & scoped lookalike suppression)", () => {
    it("Challenge 1: keeps natural accented negations NEGATED while preserving legitimate self-corrections", () => {
      for (const negatedSpoken of [
        "không phải lựa chọn A",
        "không phải là đáp án A",
        "không phải là câu A",
        "không phải chọn câu A",
        "không phải đáp án là A",
        "không phải lựa chọn bạn An",
        "không phải con muốn đáp án B",
        "à không phải đáp án A",
        "à không chọn bạn An",
        "con muốn không phải đáp án A",
        "không phải bạn An là đáp án",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES)
            .type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES),
        ).toEqual({ type: "NONE" });
      }

      for (const [correctionSpoken, expectedId, expectedBy] of [
        ["à không, con chọn B", "B", "letter"],
        ["không phải A, chọn C", "C", "letter"],
        ["không phải Bạn Lan, ý con là Bạn An", "B", "content"],
        ["bỏ A chọn C", "C", "letter"],
        ["không chọn A mà chọn B", "B", "letter"],
        ["không phải con chọn A đâu, con chọn B", "B", "letter"],
        ["không phải là đáp án A, chọn C", "C", "letter"],
        ["không phải lựa chọn Bạn Lan, chọn Bạn An", "B", "content"],
      ] as const) {
        expect(
          analyzeComprehensionVoiceInput(
            correctionSpoken,
            NEAR_IDENTICAL_CHOICES,
          ),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: expectedId },
          matchedBy: expectedBy,
        });
      }
    });

    it("Challenge 2: prevents global lookalike suppression from bypassing negations while keeping lookalike choices selectable", () => {
      const noSelectLookalikeChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Không chọn", value: "Không chọn" },
        { id: "B", label: "Bạn An", value: "Bạn An" },
        { id: "C", label: "Bạn Lan", value: "Bạn Lan" },
      ];
      for (const negatedSpoken of [
        "khong chon câu A",
        "khong chon bạn an",
        "con không chọn",
        "không chọn đâu",
        "không chọn bạn an",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(
            negatedSpoken,
            noSelectLookalikeChoices,
          ).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, noSelectLookalikeChoices),
        ).toEqual({ type: "NONE" });
      }
      for (const positiveSpoken of ["Không chọn", "con chọn Không chọn ạ"]) {
        expect(
          analyzeComprehensionVoiceInput(
            positiveSpoken,
            noSelectLookalikeChoices,
          ),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "Không chọn" },
          matchedBy: "content",
        });
      }
      // Also verify "Không chọn" at index B avoids false "chọn ạ" -> A conflict
      const choiceBLookalike: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Bạn An", value: "Bạn An" },
        { id: "B", label: "Không chọn", value: "Không chọn" },
        { id: "C", label: "Bạn Lan", value: "Bạn Lan" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "con chọn Không chọn ạ",
          choiceBLookalike,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Không chọn" },
        matchedBy: "content",
      });

      const plasticBagLookalikeChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Không dùng túi nhựa", value: "Không dùng túi nhựa" },
        { id: "B", label: "Bạn An", value: "Bạn An" },
        { id: "C", label: "Bạn Lan", value: "Bạn Lan" },
      ];
      for (const negatedSpoken of ["khong dung bạn an", "khong dung câu B"]) {
        expect(
          analyzeComprehensionVoiceInput(
            negatedSpoken,
            plasticBagLookalikeChoices,
          ).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(
            negatedSpoken,
            plasticBagLookalikeChoices,
          ),
        ).toEqual({ type: "NONE" });
      }
      for (const positiveSpoken of [
        "Không dùng túi nhựa",
        "chọn Không dùng túi nhựa ạ",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(
            positiveSpoken,
            plasticBagLookalikeChoices,
          ),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "Không dùng túi nhựa" },
          matchedBy: "content",
        });
      }
    });
  });

  describe("Iteration 4 challenger regressions (compound/chained negations & temporal/progressive auxiliaries)", () => {
    it("keeps compound/chained negations and temporal-auxiliary negations NEGATED while preserving 3rd-clause positive corrections", () => {
      for (const compoundNegation of [
        "không phải A, không phải là B",
        "không phải câu A, không phải là câu B",
        "không phải A, chẳng phải là B",
        "không phải A, không phải đáp án B",
        "không phải A, không chọn câu B",
        "không chọn câu A, không chọn câu B",
        "bỏ A, không phải là B",
        "bỏ A, không chọn câu B",
        "không phải A, cũng không phải là B",
        "không phải A, không phải con chọn B",
        "không phải Bạn Lan, không phải là Bạn An",
        "không phải A, đừng chọn câu B",
        "không phải A, không đúng là B",
        "không phải A mà không chọn B",
        "A, không phải B, không phải là C",
        "không phải con sẽ chọn đáp án A",
        "không phải con đang chọn đáp án A",
        "không phải con đã chọn đáp án A",
        "không phải con vừa chọn đáp án A",
        "không phải con mới chọn đáp án A",
        "con sẽ không chọn đáp án A",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(
            compoundNegation,
            NEAR_IDENTICAL_CHOICES,
          ).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(
            compoundNegation,
            NEAR_IDENTICAL_CHOICES,
          ),
        ).toEqual({ type: "NONE" });
      }

      for (const [correctionSpoken, expectedId, expectedBy] of [
        ["không phải A, không phải B, chọn C", "C", "letter"],
        ["không phải A, không phải là B, chọn C", "C", "letter"],
        ["không phải A, cũng không phải là B, chọn C", "C", "letter"],
        ["không phải A, mà không chọn B, chọn C", "C", "letter"],
        ["không phải Bạn Lan, con sẽ chọn Bạn An", "B", "content"],
      ] as const) {
        expect(
          analyzeComprehensionVoiceInput(
            correctionSpoken,
            NEAR_IDENTICAL_CHOICES,
          ),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: expectedId },
          matchedBy: expectedBy,
        });
      }
    });
  });

  describe("Iteration 5 positive-target self-correction & negation regressions", () => {
    it("blocks all 11 Challenger Iteration 4 negation traps and new negation forms as NEGATED", () => {
      for (const negatedSpoken of [
        "không phải đáp án đúng là A",
        "đáp án đúng không phải là A",
        "không phải con có chọn đáp án A",
        "không phải con lại chọn đáp án A",
        "không phải con vẫn chọn đáp án A",
        "không phải con chỉ chọn đáp án A",
        "không phải con cũng chọn đáp án A",
        "không phải con cứ chọn đáp án A",
        "không phải A, đâu phải là B",
        "không phải A, chưa phải là B",
        "không phải A, chớ chọn câu B",
        "đâu phải là B",
        "đâu phải bạn An",
        "chưa phải bạn An",
        "chớ chọn bạn An",
        "bỏ B",
        "bỏ A, bỏ B",
        "không phải A, mà bỏ B",
        "không phải A, mà bỏ bạn An",
        "à không muốn đáp án A",
        "à không thích đáp án A",
        "à không muốn bạn An",
        "à không thích bạn An",
        "khong phai dap an dung la a",
        "không phải lúc đầu con chọn A",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES)
            .type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES),
        ).toEqual({ type: "NONE" });
      }
    });

    it("preserves positive self-corrections, lookalike choices, phonics, and non-negated fillers", () => {
      const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đúng", value: "Đúng" },
        { id: "B", label: "Sai", value: "Sai" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Đúng, chọn Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải đáp án đúng là A",
          trueFalseChoices,
        ).type,
      ).toBe("NEGATED");
      expect(
        analyzeComprehensionVoiceInput(
          "đáp án đúng không phải là A",
          trueFalseChoices,
        ).type,
      ).toBe("NEGATED");

      const yesNoChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Có", value: "Có" },
        { id: "B", label: "Không", value: "Không" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Có, chọn Không",
          yesNoChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Không" },
      });
      expect(
        analyzeComprehensionVoiceInput("à không, Có", yesNoChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Có" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải con có chọn đáp án A",
          yesNoChoices,
        ).type,
      ).toBe("NEGATED");

      const leaveStayChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Bỏ đi", value: "Bỏ đi" },
        { id: "B", label: "Ở lại", value: "Ở lại" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Ở lại, chọn Bỏ đi",
          leaveStayChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Bỏ đi" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Bỏ đi, chọn Ở lại",
          leaveStayChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Ở lại" },
        matchedBy: "content",
      });

      const dauCoChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đâu có", value: "Đâu có" },
        { id: "B", label: "Có chứ", value: "Có chứ" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Có chứ, chọn Đâu có",
          dauCoChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đâu có" },
        matchedBy: "content",
      });

      const chuaXongChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Chưa xong", value: "Chưa xong" },
        { id: "B", label: "Đã xong", value: "Đã xong" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Đã xong, chọn Chưa xong",
          chuaXongChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Chưa xong" },
        matchedBy: "content",
      });

      const noSelectLookalikeChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Không chọn", value: "Không chọn" },
        { id: "B", label: "Bạn An", value: "Bạn An" },
        { id: "C", label: "Bạn Lan", value: "Bạn Lan" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Bạn An, chọn Không chọn",
          noSelectLookalikeChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Không chọn" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải không chọn bạn An",
          noSelectLookalikeChoices,
        ).type,
      ).toBe("NEGATED");

      expect(
        analyzeComprehensionVoiceInput(
          "khong phai ban lan, chon ban an",
          SHUFFLED_CHOICES,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "C", label: "Bạn An" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải con chọn A đâu, con chọn B",
          NEAR_IDENTICAL_CHOICES,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Bạn An" },
        matchedBy: "letter",
      });
      expect(
        analyzeComprehensionVoiceInput("bờ", NEAR_IDENTICAL_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Bạn An" },
        matchedBy: "letter",
      });
      expect(
        analyzeComprehensionVoiceInput("chọn bờ", NEAR_IDENTICAL_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Bạn An" },
        matchedBy: "letter",
      });
      expect(
        analyzeComprehensionVoiceInput("cho bạn An", NEAR_IDENTICAL_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Bạn An" },
        matchedBy: "content",
      });
      const dogChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Con mèo", value: "Con mèo" },
        { id: "B", label: "Con chó", value: "Con chó" },
      ];
      expect(
        analyzeComprehensionVoiceInput("Con chó", dogChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Con chó" },
        matchedBy: "content",
      });
    });
  });

  describe("Iteration 6 Challenger & Reviewer regressions (True/False claims, interjection/modal negations, meta-question phrases, reverse Yes/No, desiderative verbs)", () => {
    it("blocks all 4 True/False correctness-claim hijacks unconditionally while preserving 'không phải Đúng, chọn Sai'", () => {
      const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đúng", value: "Đúng" },
        { id: "B", label: "Sai", value: "Sai" },
      ];
      for (const negatedSpoken of [
        "đáp án đúng không phải đáp án A",
        "đáp án đúng không phải câu A",
        "câu đúng không phải đáp án B",
        "không phải đáp án đúng chọn A",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Đúng, chọn Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
    });

    it("blocks all 15 interjection continuation negations, all 8 standalone modal/existential negations, and compound 'đâu chọn'", () => {
      for (const negatedSpoken of [
        "à không đâu bạn An",
        "à không chắc bạn An",
        "à không chắc là bạn An",
        "à không hẳn bạn An",
        "à không hẳn là bạn An",
        "à không biết bạn An",
        "à không nghĩ là bạn An",
        "à không bảo bạn An",
        "à không nói bạn An",
        "à không còn bạn An",
        "à không hề bạn An",
        "à không cho chọn A",
        "à không cho bạn An",
        "à không của bạn An",
        "à không thôi bạn An",
        "không hẳn bạn An",
        "không chắc bạn An",
        "chưa chắc bạn An",
        "chưa chắc là A",
        "không hẳn là A",
        "đừng có bạn An",
        "chớ có bạn An",
        "chưa có bạn An",
        "không có bạn An",
        "chẳng có bạn An",
        "không phải A, đâu chọn B",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES)
            .type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES),
        ).toEqual({ type: "NONE" });
      }

      // Controls: trailing "đâu", polite "cho bạn An", "Con chó", and phonics "bờ" remain CHOICE
      expect(
        analyzeComprehensionVoiceInput(
          "không phải con chọn A đâu, con chọn B",
          NEAR_IDENTICAL_CHOICES,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Bạn An" },
        matchedBy: "letter",
      });
      expect(
        analyzeComprehensionVoiceInput("cho bạn An", NEAR_IDENTICAL_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Bạn An" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("bờ", NEAR_IDENTICAL_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Bạn An" },
        matchedBy: "letter",
      });
      expect(
        analyzeComprehensionVoiceInput("chọn bờ", NEAR_IDENTICAL_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Bạn An" },
        matchedBy: "letter",
      });
      const dogChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Con mèo", value: "Con mèo" },
        { id: "B", label: "Con chó", value: "Con chó" },
      ];
      expect(
        analyzeComprehensionVoiceInput("Con chó", dogChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Con chó" },
        matchedBy: "content",
      });
    });

    it("resolves reverse Yes/No lookalike 'không phải Không, chọn Có' and positive 'Không có' / 'Đâu có' lookalikes", () => {
      const yesNoChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Có", value: "Có" },
        { id: "B", label: "Không", value: "Không" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Không, chọn Có",
          yesNoChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Có" },
        matchedBy: "content",
      });

      const khongCoChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Không có", value: "Không có" },
        { id: "B", label: "Bạn An", value: "Bạn An" },
      ];
      expect(
        analyzeComprehensionVoiceInput("Không có", khongCoChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Không có" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("chọn Không có", khongCoChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Không có" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("không có bạn An", khongCoChoices).type,
      ).toBe("NEGATED");

      const dauCoChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đâu có", value: "Đâu có" },
        { id: "B", label: "Có chứ", value: "Có chứ" },
      ];
      expect(
        analyzeComprehensionVoiceInput("Đâu có", dauCoChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đâu có" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Có chứ, chọn Đâu có",
          dauCoChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đâu có" },
        matchedBy: "content",
      });
    });

    it("rejects meta-question phrases and desiderative-verb preambles even when choices share tokens", () => {
      const thisChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Con gà này", value: "Con gà này" },
        { id: "B", label: "Con mèo kia", value: "Con mèo kia" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải câu hỏi này là B",
          thisChoices,
        ).type,
      ).toBe("NEGATED");

      const askChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Hỏi cô giáo", value: "Hỏi cô giáo" },
        { id: "B", label: "Đọc sách", value: "Đọc sách" },
      ];
      expect(
        analyzeComprehensionVoiceInput("không phải ý con hỏi là B", askChoices)
          .type,
      ).toBe("NEGATED");

      const desiderativeChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Con muốn đi học", value: "Con muốn đi học" },
        { id: "B", label: "Con thích đọc sách", value: "Con thích đọc sách" },
        { id: "C", label: "Con cần nghỉ ngơi", value: "Con cần nghỉ ngơi" },
      ];
      for (const negatedSpoken of [
        "không phải con muốn chọn đáp án A",
        "không phải con thích chọn đáp án B",
        "không phải con cần chọn đáp án C",
        "không phải con định chọn đáp án A",
        "không phải con tính chọn đáp án A",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, desiderativeChoices)
            .type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, desiderativeChoices),
        ).toEqual({ type: "NONE" });
      }
    });
  });

  describe("Iteration 7 Challenger & Reviewer regressions (standalone prohibitives, reverse Yes/No wrappers, extended meta-questions & polite correctness claims)", () => {
    it("blocks standalone prohibitives and negative verb phrases as NEGATED while keeping lookalike choices selectable", () => {
      for (const negatedSpoken of [
        "đừng bạn An",
        "chớ bạn An",
        "chưa bạn An",
        "không được bạn An",
        "à không được bạn An",
        "à không thấy bạn An",
        "không nên bạn An",
        "không thể bạn An",
        "à không nên bạn An",
        "à không thể bạn An",
        "khong duoc ban an",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES)
            .type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES),
        ).toEqual({ type: "NONE" });
      }

      const chuaXongChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Chưa xong", value: "Chưa xong" },
        { id: "B", label: "Đã xong", value: "Đã xong" },
      ];
      expect(
        analyzeComprehensionVoiceInput("Chưa xong", chuaXongChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Chưa xong" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Đã xong, chọn Chưa xong",
          chuaXongChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Chưa xong" },
        matchedBy: "content",
      });

      const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đúng", value: "Đúng" },
        { id: "B", label: "Sai", value: "Sai" },
      ];
      expect(
        analyzeComprehensionVoiceInput("Đúng", trueFalseChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("cho bạn An", NEAR_IDENTICAL_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Bạn An" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("bờ", NEAR_IDENTICAL_CHOICES),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Bạn An" },
        matchedBy: "letter",
      });
      const dogChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Con mèo", value: "Con mèo" },
        { id: "B", label: "Con chó", value: "Con chó" },
      ];
      expect(
        analyzeComprehensionVoiceInput("Con chó", dogChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Con chó" },
        matchedBy: "content",
      });
    });

    it("resolves reverse Yes/No lookalikes with 'là', trailing 'đâu', and unaccented ASR while keeping standalone negations NEGATED", () => {
      const yesNoChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Có", value: "Có" },
        { id: "B", label: "Không", value: "Không" },
      ];
      for (const correctionSpoken of [
        "không phải là Không, chọn Có",
        "không phải Không đâu, chọn Có",
        "khong phai khong, chon co",
        "khong phai khong dau, chon co",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(correctionSpoken, yesNoChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "Có" },
          matchedBy: "content",
        });
      }

      // Standalone negative phrases remain NEGATED
      expect(
        analyzeComprehensionVoiceInput("không đâu", yesNoChoices).type,
      ).toBe("NEGATED");
      const noSelectLookalikeChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Không chọn", value: "Không chọn" },
        { id: "B", label: "Bạn An", value: "Bạn An" },
        { id: "C", label: "Bạn Lan", value: "Bạn Lan" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "con không chọn",
          noSelectLookalikeChoices,
        ).type,
      ).toBe("NEGATED");
      expect(
        analyzeComprehensionVoiceInput(
          "không chọn đâu",
          noSelectLookalikeChoices,
        ).type,
      ).toBe("NEGATED");
    });

    it("rejects extended meta-question phrases and correctness claims with trailing polite particles", () => {
      const thisChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Con gà này", value: "Con gà này" },
        { id: "B", label: "Con mèo kia", value: "Con mèo kia" },
      ];
      for (const negatedSpoken of [
        "không phải cái câu hỏi này là B",
        "không phải trong câu hỏi này là B",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, thisChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, thisChoices),
        ).toEqual({ type: "NONE" });
      }

      const askChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Hỏi cô giáo", value: "Hỏi cô giáo" },
        { id: "B", label: "Đọc sách", value: "Đọc sách" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải ý con hỏi cô là B",
          askChoices,
        ).type,
      ).toBe("NEGATED");

      const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đúng", value: "Đúng" },
        { id: "B", label: "Sai", value: "Sai" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "đáp án đúng ạ không phải là A",
          trueFalseChoices,
        ).type,
      ).toBe("NEGATED");
      expect(
        analyzeComprehensionVoiceInput(
          "đáp án đúng nhé không phải là A",
          trueFalseChoices,
        ).type,
      ).toBe("NEGATED");
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Đúng ạ, chọn Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
    });
  });

  describe("Iteration 8 Challenger & Reviewer regressions ('không là', symmetric unaccented Yes/No, correctness-claim particles/inversions, unaccented prohibitives)", () => {
    it("blocks 'không là ...' and polite lead-ins as NEGATED while keeping positive 'Không' selections working", () => {
      for (const negatedSpoken of [
        "không là bạn An",
        "dạ không là bạn An",
        "à không là bạn An",
        "không là đáp án A",
        "chẳng là bạn An",
        "khong la ban an",
        "da khong la ban an",
        "khong la dap an a",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES)
            .type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES),
        ).toEqual({ type: "NONE" });
      }

      const yesNoChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Có", value: "Có" },
        { id: "B", label: "Không", value: "Không" },
      ];
      expect(
        analyzeComprehensionVoiceInput("dạ không là", yesNoChoices).type,
      ).toBe("NEGATED");
      expect(
        analyzeComprehensionVoiceInput("da khong la", yesNoChoices).type,
      ).toBe("NEGATED");
      expect(
        analyzeComprehensionVoiceInput("không là đáp án A", yesNoChoices).type,
      ).toBe("NEGATED");

      for (const positiveSpoken of [
        "Không",
        "chọn Không",
        "đáp án Không",
        "không phải Không, chọn Có",
      ]) {
        const res = analyzeComprehensionVoiceInput(
          positiveSpoken,
          yesNoChoices,
        );
        expect(res.type).toBe("CHOICE");
      }
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Không, chọn Có",
          yesNoChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Có" },
        matchedBy: "content",
      });
    });

    it("resolves symmetric unaccented Yes/No self-corrections while keeping subject-auxiliary and standalone negations NEGATED", () => {
      const yesNoChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Có", value: "Có" },
        { id: "B", label: "Không", value: "Không" },
      ];

      for (const pickKhong of [
        "khong phai co, chon khong",
        "khong phai la co, chon khong",
        "khong phai co dau, chon khong",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(pickKhong, yesNoChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "B", label: "Không" },
          matchedBy: "content",
        });
      }

      for (const pickCo of [
        "khong phai chon khong, chon co",
        "khong phai dap an khong, chon co",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(pickCo, yesNoChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "Có" },
          matchedBy: "content",
        });
      }

      // Subject + auxiliary "con có" / "con co" and standalone negations must stay NEGATED
      for (const negatedSpoken of [
        "không phải con có chọn đáp án A",
        "khong phai con co chon dap an A",
        "khong dau",
        "con khong chon",
        "khong chon dau",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, yesNoChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, yesNoChoices),
        ).toEqual({ type: "NONE" });
      }
      expect(
        analyzeComprehensionVoiceInput(
          "khong phai con co chon dap an A",
          NEAR_IDENTICAL_CHOICES,
        ).type,
      ).toBe("NEGATED");
      expect(matchComprehensionVoiceInput("khong", yesNoChoices)).toEqual({
        type: "NONE",
      });
    });

    it("blocks correctness claims with trailing particles and 'đáp án đúng là B không phải là A' without inverting to A", () => {
      const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đúng", value: "Đúng" },
        { id: "B", label: "Sai", value: "Sai" },
      ];

      for (const negatedClaim of [
        "đáp án đúng rồi không phải là A",
        "đáp án đúng đấy không phải là A",
        "đáp án đúng đó không phải là A",
        "đáp án đúng cơ không phải là A",
        "đáp án đúng mà không phải là A",
        "đáp án đúng là B không phải là A",
        "câu đúng là B không phải là A",
        "dap an dung roi khong phai la a",
        "dap an dung la b khong phai la a",
      ]) {
        const res = analyzeComprehensionVoiceInput(
          negatedClaim,
          trueFalseChoices,
        );
        expect(res.type).toBe("NEGATED");
        expect(res).not.toMatchObject({ type: "CHOICE", choice: { id: "A" } });
        expect(
          matchComprehensionVoiceInput(negatedClaim, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      expect(
        analyzeComprehensionVoiceInput(
          "đáp án đúng là B không phải là A",
          NEAR_IDENTICAL_CHOICES,
        ).type,
      ).toBe("NEGATED");
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Đúng ạ, chọn Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "Đúng, không phải, chọn Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
    });

    it("blocks unaccented standalone prohibitives 'dung' / 'chua' as NEGATED while keeping accented choices selectable", () => {
      const twoChoices = NEAR_IDENTICAL_CHOICES.slice(0, 2);
      for (const negatedSpoken of ["dung ban an", "chua ban an"]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES)
            .type,
        ).toBe("NEGATED");
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, twoChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES),
        ).toEqual({ type: "NONE" });
      }

      const postureChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đứng", value: "Đứng" },
        { id: "B", label: "Ngồi", value: "Ngồi" },
      ];
      expect(
        analyzeComprehensionVoiceInput("Đứng", postureChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đứng" },
        matchedBy: "content",
      });
      const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đúng", value: "Đúng" },
        { id: "B", label: "Sai", value: "Sai" },
      ];
      expect(
        analyzeComprehensionVoiceInput("Đúng", trueFalseChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "content",
      });
      const chuaXongChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Chưa xong", value: "Chưa xong" },
        { id: "B", label: "Đã xong", value: "Đã xong" },
      ];
      expect(
        analyzeComprehensionVoiceInput("Chưa xong", chuaXongChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Chưa xong" },
        matchedBy: "content",
      });
    });
  });

  describe("Iteration 9 Challenger regressions (prefixRetractMatch unaccented/không-là, correctness claims, unaccented positive pivots, digit choices & diacritic disambiguation)", () => {
    const STORY_CHOICES: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Một chú chim nhỏ", value: "Một chú chim nhỏ" },
      { id: "B", label: "Ông mặt trời to tròn", value: "Ông mặt trời to tròn" },
      { id: "C", label: "Những bông hoa hồng", value: "Những bông hoa hồng" },
      { id: "D", label: "Cái cây", value: "Cái cây" },
    ];

    it("Challenge 1: blocks unaccented leading 'a khong ...' and '<X> không là <Y>' while keeping pause/comma self-corrections working", () => {
      for (const negatedSpoken of [
        "a khong la ban an",
        "a khong phai la ban an",
        "a khong chon ban an",
        "dạ a khong phai la ban an",
        "A không là bạn An",
        "Bạn Lan không là câu B",
        "Đáp án A không là bạn An",
        "A không phải là bạn An",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES)
            .type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES),
        ).toEqual({ type: "NONE" });
      }

      for (const [correctionSpoken, expectedId] of [
        ["A, không, con chọn B", "B"],
        ["A, không phải, chọn B", "B"],
        ["A, không phải là B, chọn C", "C"],
        ["a, khong phai, chon b", "B"],
        ["A, không phải, lựa chọn B", "B"],
      ] as const) {
        expect(
          analyzeComprehensionVoiceInput(
            correctionSpoken,
            NEAR_IDENTICAL_CHOICES,
          ),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: expectedId },
          matchedBy: "letter",
        });
      }

      const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đúng", value: "Đúng" },
        { id: "B", label: "Sai", value: "Sai" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "Đúng, không phải, chọn Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
    });

    it("Challenge 2: blocks all correctness-claim variants containing 'đúng'/'dung' followed by 'không phải (là) <choice>' without inverting to A", () => {
      const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đúng", value: "Đúng" },
        { id: "B", label: "Sai", value: "Sai" },
      ];

      for (const negatedClaim of [
        "đúng là B không phải là A",
        "con nghĩ đáp án đúng là B không phải là A",
        "theo con đáp án đúng là B không phải là A",
        "đáp án B đúng không phải là A",
        "câu B là đúng không phải là A",
        "dung la b khong phai la a",
        "con nghi dap an dung la b khong phai la a",
        "theo con dap an dung la b khong phai la a",
        "dap an b dung khong phai la a",
        "cau b la dung khong phai la a",
        "B đúng, không phải là A",
      ]) {
        const res = analyzeComprehensionVoiceInput(
          negatedClaim,
          trueFalseChoices,
        );
        expect(res.type).toBe("NEGATED");
        expect(res).not.toMatchObject({ type: "CHOICE", choice: { id: "A" } });
        expect(
          matchComprehensionVoiceInput(negatedClaim, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      expect(
        analyzeComprehensionVoiceInput(
          "con nghĩ đáp án đúng là B không phải là A",
          NEAR_IDENTICAL_CHOICES,
        ).type,
      ).toBe("NEGATED");

      // Subsequent positive correction pivot and retracted 'Đúng' controls still select Sai
      for (const correctionToSai of [
        "Đúng, không phải, chọn Sai",
        "không phải Đúng ạ, chọn Sai",
        "đáp án đúng là B không phải là A, chọn Sai",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(correctionToSai, trueFalseChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "B", label: "Sai" },
          matchedBy: "content",
        });
      }
      expect(
        analyzeComprehensionVoiceInput("Đúng", trueFalseChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "content",
      });
    });

    it("Challenge 3: supports unaccented 'la' / 'cau' / 'lua chon' in positivePivotRe while keeping 'khong phai la b' and 'dau la b' NEGATED", () => {
      const yesNoChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Có", value: "Có" },
        { id: "B", label: "Không", value: "Không" },
      ];
      for (const pickKhong of [
        "khong phai co, la khong",
        "khong phai co dau, la khong",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(pickKhong, yesNoChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "B", label: "Không" },
          matchedBy: "content",
        });
      }

      for (const pickB of [
        "khong phai a, cau b",
        "khong phai a, lua chon b",
        "cau b",
        "lua chon b",
        "lựa chọn B",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(pickB, STORY_CHOICES),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "B" },
          matchedBy: "letter",
        });
        expect(
          analyzeComprehensionVoiceInput(pickB, NEAR_IDENTICAL_CHOICES),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "B" },
          matchedBy: "letter",
        });
      }

      for (const negatedSpoken of [
        "khong phai la b",
        "khong phai a, dau la b",
        "không phải A, đâu là B",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, STORY_CHOICES).type,
        ).toBe("NEGATED");
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES)
            .type,
        ).toBe("NEGATED");
      }
    });

    it("Challenge 4: handles numeric ['0', '1', '2'] self-corrections and unaccented 'dap an khong' while gating digit normalization away from ['Có', 'Không']", () => {
      const digitChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "0", value: "0" },
        { id: "B", label: "1", value: "1" },
        { id: "C", label: "2", value: "2" },
      ];

      for (const pickOne of [
        "không phải không, chọn một",
        "khong phai khong, chon mot",
        "không phải số không, chọn số một",
        "số 1",
        "dap an mot",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(pickOne, digitChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "B", label: "1" },
          matchedBy: "content",
        });
      }

      for (const pickZero of [
        "dap an khong",
        "chon khong",
        "không",
        "chọn không",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(pickZero, digitChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "0" },
          matchedBy: "content",
        });
      }

      expect(analyzeComprehensionVoiceInput("khong", digitChoices).type).toBe(
        "NONE",
      );
      for (const negatedDigit of [
        "khong chon",
        "không chọn",
        "không phải không chọn, chọn một",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedDigit, digitChoices).type,
        ).toBe("NEGATED");
      }

      const yesNoChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Có", value: "Có" },
        { id: "B", label: "Không", value: "Không" },
      ];
      expect(analyzeComprehensionVoiceInput("0", yesNoChoices).type).toBe(
        "NONE",
      );
      expect(
        analyzeComprehensionVoiceInput("đáp án 0", yesNoChoices).type,
      ).toBe("NONE");
      expect(
        analyzeComprehensionVoiceInput("Không", yesNoChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Không" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Không, chọn Có",
          yesNoChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Có" },
        matchedBy: "content",
      });
    });

    it("Challenge 5: disambiguates unaccented 'chua xong' on ['Chưa xong', 'Đã xong'] while keeping true ties AMBIGUOUS", () => {
      const chuaXongChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Chưa xong", value: "Chưa xong" },
        { id: "B", label: "Đã xong", value: "Đã xong" },
      ];
      expect(
        analyzeComprehensionVoiceInput("chua xong", chuaXongChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Chưa xong" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("dap an chua xong", chuaXongChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Chưa xong" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("da xong", chuaXongChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Đã xong" },
        matchedBy: "content",
      });
      expect(analyzeComprehensionVoiceInput("xong", chuaXongChoices).type).toBe(
        "AMBIGUOUS",
      );

      const prefixTieChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Bạn An", value: "Bạn An" },
        { id: "B", label: "Bạn An nhỏ", value: "Bạn An nhỏ" },
      ];
      expect(
        analyzeComprehensionVoiceInput("ban an", prefixTieChoices).type,
      ).toBe("AMBIGUOUS");
    });
  });

  describe("Iteration 10 remediation regressions (post-negation pause, discourse-particle claims, trailing 'là đúng' predicates, 'đâu' + choice markers & folded zero prefixes)", () => {
    const STORY_CHOICES: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Một chú chim nhỏ", value: "Một chú chim nhỏ" },
      { id: "B", label: "Ông mặt trời to tròn", value: "Ông mặt trời to tròn" },
      { id: "C", label: "Những bông hoa hồng", value: "Những bông hoa hồng" },
      { id: "D", label: "Cái cây", value: "Cái cây" },
    ];

    it("blocks declarative '<X> không phải là/chọn <Y>' without post-negation pause and unpunctuated 'a nhỉ/thôi không phải...' while keeping punctuated retractions working", () => {
      for (const negatedSpoken of [
        "Đáp án A không phải là bạn An",
        "Đáp án A không phải là câu B",
        "Bạn Lan không phải là bạn An",
        "Câu A không phải là bạn An",
        "B không phải là câu C",
        "Đáp án A không phải chọn B",
        "con nghĩ A không phải là bạn An",
        "B, không phải là A",
        "đáp án A không phải là đáp án B",
        "a nhỉ không phải là bạn An",
        "a thôi không phải, chọn B",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES)
            .type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES),
        ).toEqual({ type: "NONE" });
      }

      for (const [correctionSpoken, expectedId] of [
        ["A, không, con chọn B", "B"],
        ["A, không phải, chọn B", "B"],
        ["A, không phải là B, chọn C", "C"],
        ["a, khong phai, chon b", "B"],
        ["A, không phải, lựa chọn B", "B"],
      ] as const) {
        expect(
          analyzeComprehensionVoiceInput(
            correctionSpoken,
            NEAR_IDENTICAL_CHOICES,
          ),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: expectedId },
          matchedBy: "letter",
        });
      }
    });

    it("treats 'Đúng rồi/đấy/đó/cơ/mà, không phải ...' and trailing 'là đúng' predicates as NEGATED while keeping genuine True/False self-corrections working", () => {
      const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đúng", value: "Đúng" },
        { id: "B", label: "Sai", value: "Sai" },
      ];

      for (const negatedSpoken of [
        "Đúng, không phải là Sai",
        "Đúng rồi, không phải là Sai",
        "Đúng rồi, không phải là A",
        "đúng rồi, không phải là B",
        "đúng đấy, không phải là B",
        "đúng mà, không phải là B",
        "đúng rồi, không phải, chọn B",
        "đúng đấy, không phải, chọn B",
        "đúng cơ, không phải, chọn B",
        "đúng là B không phải đáp án A là đúng",
        "B đúng không phải A là đúng",
        "không phải đáp án A là đúng",
        "đúng là B không phải đáp án A, là đúng",
      ]) {
        const res = analyzeComprehensionVoiceInput(
          negatedSpoken,
          trueFalseChoices,
        );
        expect(res.type).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      expect(
        analyzeComprehensionVoiceInput(
          "Đúng, không phải, chọn Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Đúng ạ, chọn Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "đúng ạ, không phải, chọn Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Sai, chọn Đúng",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Sai, là Đúng",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "content",
      });
    });

    it("blocks 'đâu'/'dau' followed by explicit choice markers without a post-'đâu' pause as NEGATED", () => {
      for (const negatedSpoken of [
        "không phải A, đâu đáp án B",
        "khong phai a, dau cau b",
        "khong phai a, dau lua chon b",
        "không phải A, đâu phương án B",
        "không phải A, đâu ý B",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, STORY_CHOICES).type,
        ).toBe("NEGATED");
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, NEAR_IDENTICAL_CHOICES)
            .type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, STORY_CHOICES),
        ).toEqual({ type: "NONE" });
      }

      for (const pickB of ["khong phai a, cau b", "khong phai a, lua chon b"]) {
        expect(
          analyzeComprehensionVoiceInput(pickB, STORY_CHOICES),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "B" },
          matchedBy: "letter",
        });
      }
    });

    it("resolves unaccented 'so khong', 'lua chon khong', and 'la khong' on ['0', '1', '2'] while protecting bare 'khong' and visible 'lua'", () => {
      const digitChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "0", value: "0" },
        { id: "B", label: "1", value: "1" },
        { id: "C", label: "2", value: "2" },
      ];

      for (const pickZero of ["so khong", "lua chon khong", "la khong"]) {
        expect(
          analyzeComprehensionVoiceInput(pickZero, digitChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "0" },
          matchedBy: "content",
        });
      }
      expect(analyzeComprehensionVoiceInput("khong", digitChoices).type).toBe(
        "NONE",
      );

      const luaChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Lúa vàng", value: "Lúa vàng" },
        { id: "B", label: "Ngô xanh", value: "Ngô xanh" },
      ];
      expect(
        analyzeComprehensionVoiceInput("lua chon b", luaChoices).type,
      ).toBe("NONE");
      expect(
        analyzeComprehensionVoiceInput("lua vang", luaChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Lúa vàng" },
        matchedBy: "content",
      });
    });
  });

  describe("Iteration 11 remediation regressions ('mà là' True/False predicate guard, symmetric 'là sai' predicates, and positional copula 'la')", () => {
    it("guards 'mà là' against True/False correctness-predicate inversions while preserving paused True/False self-corrections", () => {
      const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đúng", value: "Đúng" },
        { id: "B", label: "Sai", value: "Sai" },
      ];

      for (const negatedSpoken of [
        "đúng là B không phải A mà là đúng",
        "B đúng không phải A mà là đúng",
        "đúng rồi, không phải A, mà là đúng",
        "đúng đấy, không phải A, mà là đúng",
        "đúng là A không phải A mà là sai",
        "B đúng không phải A mà là sai",
        "đúng rồi, không phải A, mà là sai",
        "không phải đáp án A mà là đúng",
        "không phải đáp án A mà là sai",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      expect(
        analyzeComprehensionVoiceInput(
          "không phải Sai, mà là Đúng",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Đúng, mà là Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Đúng ạ, mà là Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
    });

    it("blocks symmetric 'là sai' predicate inversions as NEGATED while preserving paused 'không phải Đúng, là Sai' and ', chọn Sai'", () => {
      const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đúng", value: "Đúng" },
        { id: "B", label: "Sai", value: "Sai" },
      ];

      for (const negatedSpoken of [
        "đáp án A đúng không phải A là sai",
        "đúng là A không phải A là sai",
        "không phải đáp án A là sai",
        "đúng là A không phải đáp án A, là sai",
        "dap an A dung khong phai A la sai",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      expect(
        analyzeComprehensionVoiceInput(
          "không phải đáp án A là sai",
          NEAR_IDENTICAL_CHOICES,
        ).type,
      ).toBe("NEGATED");

      for (const pickSai of [
        "không phải Đúng, là Sai",
        "không phải Đúng, chọn Sai",
        "đáp án đúng là B không phải là A, chọn Sai",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(pickSai, trueFalseChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "B", label: "Sai" },
          matchedBy: "content",
        });
      }
    });

    it("requires copula 'la' in folded single-token fallback to precede a kept evaluated token", () => {
      const yesNoChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Có", value: "Có" },
        { id: "B", label: "Không", value: "Không" },
      ];
      const petChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Chó", value: "Chó" },
        { id: "B", label: "Mèo", value: "Mèo" },
      ];
      const digitChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "0", value: "0" },
        { id: "B", label: "1", value: "1" },
        { id: "C", label: "2", value: "2" },
      ];

      for (const [trailingUtterance, choices] of [
        ["co la", yesNoChoices],
        ["meo la", petChoices],
        ["meo la nhe", petChoices],
        ["co la a", yesNoChoices],
      ] as const) {
        expect(
          analyzeComprehensionVoiceInput(trailingUtterance, choices).type,
        ).toBe("NONE");
      }

      expect(
        analyzeComprehensionVoiceInput("la khong", digitChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "0" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("dap an la khong", digitChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "0" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("la khong", yesNoChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Không" },
        matchedBy: "content",
      });
    });
  });

  describe("Iteration 12 remediation regressions (unified trailing filler/marker stripping, 'sai'/polite retracted-prefix claims, and raw 'là'/'la' copula guard)", () => {
    const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Đúng", value: "Đúng" },
      { id: "B", label: "Sai", value: "Sai" },
    ];

    it("strips trailing pronouns, fillers, discourse particles, and 'lựa chọn' markers symmetrically across True/False predicate guards", () => {
      for (const negatedSpoken of [
        "đúng là B không phải A mà là đúng ạ cô",
        "đúng là B không phải A mà là đúng nhé cô",
        "đúng là B không phải A mà là đúng thôi",
        "đúng là B không phải A mà là đúng nữa",
        "đúng là B không phải A mà là đúng đâu",
        "đúng là B không phải A mà là đúng ạ thầy",
        "đúng là B không phải A mà là sai thôi",
        "đúng là B không phải A mà là sai ạ cô",
        "đáp án A đúng không phải A là sai cô ạ",
        "đáp án A đúng không phải A là sai thôi",
        "đúng là A không phải A là sai nhé con",
        "đúng là B không phải A mà là lựa chọn đúng",
        "đáp án A đúng không phải A là lựa chọn sai",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      for (const [pickSpoken, expectedId, expectedLabel] of [
        ["không phải Đúng, chọn Sai", "B", "Sai"],
        ["không phải Đúng, là Sai", "B", "Sai"],
        ["không phải Sai, mà là Đúng", "A", "Đúng"],
        ["đáp án đúng là B không phải là A, chọn Sai", "B", "Sai"],
        ["không phải Sai, mà là Đúng ạ cô", "A", "Đúng"],
        ["không phải Đúng, chọn Sai thôi", "B", "Sai"],
      ] as const) {
        expect(
          analyzeComprehensionVoiceInput(pickSpoken, trueFalseChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: expectedId, label: expectedLabel },
          matchedBy: "content",
        });
      }

      expect(
        analyzeComprehensionVoiceInput(
          "A, không phải, lựa chọn B",
          NEAR_IDENTICAL_CHOICES,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B" },
        matchedBy: "letter",
      });
    });

    it("detects option-attached 'sai' claims and polite 'đúng ạ/nhé/nha/ơi' claims followed by a retracted option as NEGATED while preserving retracted-choice controls", () => {
      for (const negatedSpoken of [
        "A sai, không phải B, mà là đúng",
        "đáp án A sai, không phải B, là đúng",
        "câu A sai không phải B là đúng",
        "đúng ạ, không phải A, mà là đúng",
        "đúng nhé, không phải A, mà là đúng",
        "đúng nha, không phải A, mà là đúng",
        "đúng ơi, không phải A, mà là đúng",
        "đúng ạ, không phải A, là đúng",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      for (const [pickSpoken, expectedId, expectedLabel] of [
        ["không phải Đúng ạ, mà là Sai", "B", "Sai"],
        ["Đúng, không phải, chọn Sai", "B", "Sai"],
        ["đúng ạ, không phải, chọn Sai", "B", "Sai"],
        ["A sai, không phải B, chọn Đúng", "A", "Đúng"],
      ] as const) {
        expect(
          analyzeComprehensionVoiceInput(pickSpoken, trueFalseChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: expectedId, label: expectedLabel },
          matchedBy: "content",
        });
      }
    });

    it("requires raw 'là' or unaccented 'la' for copula matching and prefix stripping so accented 'lá'/'lạ'/'lả'/'lã' never match as copula", () => {
      const petChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Chó", value: "Chó" },
        { id: "B", label: "Mèo", value: "Mèo" },
      ];
      const digitChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "0", value: "0" },
        { id: "B", label: "1", value: "1" },
        { id: "C", label: "2", value: "2" },
      ];
      const leafChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Lá cờ", value: "Lá cờ" },
        { id: "B", label: "Bông hoa", value: "Bông hoa" },
      ];

      for (const nonCopula of ["lá meo", "lạ meo", "lả meo", "lã meo"]) {
        expect(analyzeComprehensionVoiceInput(nonCopula, petChoices).type).toBe(
          "NONE",
        );
      }

      for (const validCopula of ["la meo", "là meo"]) {
        expect(
          analyzeComprehensionVoiceInput(validCopula, petChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "B", label: "Mèo" },
          matchedBy: "content",
        });
      }

      for (const validZero of ["la khong", "là không"]) {
        expect(
          analyzeComprehensionVoiceInput(validZero, digitChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "0" },
          matchedBy: "content",
        });
      }

      for (const validLeaf of ["lá cờ", "la co"]) {
        expect(
          analyzeComprehensionVoiceInput(validLeaf, leafChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "Lá cờ" },
          matchedBy: "content",
        });
      }
    });
  });

  describe("Iteration 13 remediation regressions (unified FILLER_OR_POLITE_WORDS alignment and single-token 'chọn' predicate tail)", () => {
    const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Đúng", value: "Đúng" },
      { id: "B", label: "Sai", value: "Sai" },
    ];

    it("aligns TRAILING_CLAIM_FILLER_TOKENS with FILLER_OR_POLITE_WORDS ('cái', 'cho', 'với', 'của') to block True/False inversions while preserving visible choice labels", () => {
      for (const negatedSpoken of [
        "đúng là B không phải A mà là cái đúng",
        "đáp án A đúng không phải A là cái sai",
        "đúng là B không phải A mà là đúng cho cô",
        "đúng là B không phải A mà là đúng với ạ",
        "đúng là B không phải A mà là của đúng",
        "đáp án A đúng không phải A là đúng cho cô",
        "đáp án A đúng không phải A là đúng với ạ",
        "đúng là B không phải A mà là cai dung",
        "đúng là B không phải A mà là cua dung",
        "đúng là B không phải A mà là dung voi co",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      expect(
        analyzeComprehensionVoiceInput(
          "không phải Sai, mà là cái Đúng",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "content",
      });

      const hatChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Cái ô", value: "Cái ô" },
        { id: "B", label: "Cái mũ", value: "Cái mũ" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải cái mũ, mà là cái ô",
          hatChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Cái ô" },
        matchedBy: "content",
      });

      const crabChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Con cua", value: "Con cua" },
        { id: "B", label: "Con cá", value: "Con cá" },
      ];
      expect(
        analyzeComprehensionVoiceInput("khong phai ca, chon cua", crabChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Con cua" },
        matchedBy: "content",
      });

      const prefixedTrueFalseChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Cái đúng", value: "Cái đúng" },
        { id: "B", label: "Cái sai", value: "Cái sai" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải cái sai, mà là cái đúng",
          prefixedTrueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Cái đúng" },
        matchedBy: "content",
      });
    });

    it("recognizes single-token 'chọn'/'chon' in parseTrueFalsePredicateTail while preserving paused explicit choice self-corrections", () => {
      for (const negatedSpoken of [
        "đúng là B không phải A mà là chọn đúng",
        "đúng là B không phải A mà là chọn sai",
        "đáp án A đúng không phải A là chọn sai",
        "đúng là B không phải A là chọn sai",
        "đúng là B không phải A mà là chọn cái đúng",
        "đúng là B không phải A mà là chọn đúng cho cô",
        "đáp án A đúng không phải A là chọn đúng với ạ",
        "dung la B khong phai A ma la chon dung",
        "dap an A dung khong phai A la chon sai",
        "đúng là B không phải A mà chọn đúng",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      for (const [pickSpoken, expectedId, expectedLabel] of [
        ["không phải Sai, mà là chọn Đúng", "A", "Đúng"],
        ["không phải Đúng, chọn Sai", "B", "Sai"],
        ["A sai, không phải B, chọn Đúng", "A", "Đúng"],
        ["A sai, không phải B, mà chọn Đúng", "A", "Đúng"],
        ["không phải Đúng, chọn cái Sai", "B", "Sai"],
        ["không phải Sai, mà là chọn cái Đúng", "A", "Đúng"],
        ["không phải Sai, mà là chọn Đúng cho cô", "A", "Đúng"],
        ["không phải Đúng ạ, mà là Sai", "B", "Sai"],
      ] as const) {
        expect(
          analyzeComprehensionVoiceInput(pickSpoken, trueFalseChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: expectedId, label: expectedLabel },
          matchedBy: "content",
        });
      }
    });
  });

  describe("Iteration 14 remediation regressions (symmetric parseTrueFalsePredicateTail across interleaved 'là', full CHOICE_MARKER_TOKENS, and folded markers)", () => {
    const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Đúng", value: "Đúng" },
      { id: "B", label: "Sai", value: "Sai" },
    ];

    it("blocks all 15 Challenger 13 retracted-claim inversions on ['Đúng', 'Sai'] as NEGATED while preserving positive controls and non-True/False visible names", () => {
      for (const negatedSpoken of [
        "đúng là B không phải A mà là chọn là đúng",
        "đúng là B không phải A mà là chọn là sai",
        "đáp án A đúng không phải A là chọn là sai",
        "đúng là B không phải A mà là đáp án là đúng",
        "đúng là B không phải A mà là câu là sai",
        "đúng là B không phải A mà là lựa chọn là đúng",
        "đúng là B không phải A mà là ý là sai",
        "đúng là B không phải A mà là số đúng",
        "đúng là B không phải A mà là chữ đúng",
        "đúng là B không phải A mà là thứ sai",
        "đúng là B không phải A mà là đúng là",
        "đúng là B không phải A mà là đáp án cái đúng",
        "đúng là B không phải A mà là câu cho cô sai",
        "dung la B khong phai A ma la chon la dung",
        "dung la B khong phai A ma la dap an la dung",
        "đúng là B không phải A mà là câu trả lời là đúng",
        "đúng là B không phải A mà là phương án là sai",
        "đúng là B không phải A, chọn là đúng",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      for (const [pickSpoken, expectedId, expectedLabel] of [
        ["không phải Sai, mà là chọn Đúng", "A", "Đúng"],
        ["không phải Đúng, chọn Sai", "B", "Sai"],
        ["A sai, không phải B, chọn Đúng", "A", "Đúng"],
        ["A sai, không phải B, mà chọn Đúng", "A", "Đúng"],
        ["không phải Sai, mà là cái Đúng", "A", "Đúng"],
        ["không phải Sai, mà là Đúng cho cô", "A", "Đúng"],
        ["không phải Đúng ạ, mà là Sai", "B", "Sai"],
      ] as const) {
        expect(
          analyzeComprehensionVoiceInput(pickSpoken, trueFalseChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: expectedId, label: expectedLabel },
          matchedBy: "content",
        });
      }

      const timeChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đúng giờ", value: "Đúng giờ" },
        { id: "B", label: "Muộn giờ", value: "Muộn giờ" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Muộn giờ, mà là Đúng giờ",
          timeChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng giờ" },
        matchedBy: "content",
      });

      const nameChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Bạn An", value: "Bạn An" },
        { id: "B", label: "Bạn Bình", value: "Bạn Bình" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Bình, mà là An",
          nameChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Bạn An" },
        matchedBy: "content",
      });

      const anTrueFalseChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "An đúng", value: "An đúng" },
        { id: "B", label: "An sai", value: "An sai" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải An sai, mà là An đúng",
          anTrueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "An đúng" },
        matchedBy: "content",
      });
    });
  });

  describe("Iteration 15 remediation regressions (CONTENT_CLASSIFIER_WORDS & SAFE_FOLDED_CLASSIFIER_WORDS parity in parseTrueFalsePredicateTail + 'phương' pair guard)", () => {
    const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Đúng", value: "Đúng" },
      { id: "B", label: "Sai", value: "Sai" },
    ];

    it("blocks all 12 Challenger 14 classifier-prefixed True/False inversions and additional classifier variants as NEGATED while preserving positive classifier controls", () => {
      for (const negatedSpoken of [
        "đúng là B không phải A mà là một câu đúng",
        "đúng là B không phải A mà là một đáp án đúng",
        "đúng là B không phải A mà là một phương án sai",
        "đúng là B không phải A mà là một lựa chọn đúng",
        "đúng là B không phải A mà là những câu đúng",
        "đúng là B không phải A mà là các câu sai",
        "đúng là B không phải A mà là các đáp án đúng",
        "đúng là B không phải A mà là những phương án sai",
        "đúng là B không phải A mà là một đúng",
        "đúng là B không phải A mà là bạn đúng",
        "không phải Sai, mà là một câu đúng",
        "không phải Sai, mà là một đáp án đúng",
        "đúng là B không phải A mà là chú đúng",
        "đúng là B không phải A mà là chiếc đúng",
        "đúng là B không phải A mà là người đúng",
        "đúng là B không phải A mà là những lựa chọn đúng",
        "không phải Sai, mà là một lựa chọn đúng",
        "không phải Sai, mà là lựa chọn đúng",
        "không phải Sai, mà là câu chọn đúng",
        "đúng là B không phải A, chọn là một đúng",
        "đúng là B không phải A, chọn một là đúng",
        "dung la B khong phai A ma la mot cau dung",
        "khong phai Sai, ma la mot cau dung",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      for (const [pickSpoken, expectedId, expectedLabel] of [
        ["không phải Sai, mà là chọn Đúng", "A", "Đúng"],
        ["không phải Đúng, chọn Sai", "B", "Sai"],
        ["A sai, không phải B, chọn Đúng", "A", "Đúng"],
        ["A sai, không phải B, mà chọn Đúng", "A", "Đúng"],
        ["không phải Sai, mà là cái Đúng", "A", "Đúng"],
        ["không phải Sai, mà là Đúng cho cô", "A", "Đúng"],
        ["không phải Đúng ạ, mà là Sai", "B", "Sai"],
      ] as const) {
        expect(
          analyzeComprehensionVoiceInput(pickSpoken, trueFalseChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: expectedId, label: expectedLabel },
          matchedBy: "content",
        });
      }

      const friendTrueFalseChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Bạn đúng", value: "Bạn đúng" },
        { id: "B", label: "Bạn sai", value: "Bạn sai" },
      ];
      for (const pickFriendRight of [
        "không phải Bạn sai, mà là Bạn đúng",
        "không phải Bạn sai, mà là Bạn đúng ạ",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(
            pickFriendRight,
            friendTrueFalseChoices,
          ),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "Bạn đúng" },
          matchedBy: "content",
        });
      }
      expect(
        analyzeComprehensionVoiceInput(
          "đúng là B không phải A mà là bạn đúng",
          friendTrueFalseChoices,
        ).type,
      ).toBe("NEGATED");

      const classifierTrueFalseChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Cái đúng", value: "Cái đúng" },
        { id: "B", label: "Cái sai", value: "Cái sai" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải cái sai, mà là cái đúng",
          classifierTrueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Cái đúng" },
        matchedBy: "content",
      });

      const animalChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Một con mèo", value: "Một con mèo" },
        { id: "B", label: "Hai con chó", value: "Hai con chó" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải hai con chó, mà là một con mèo",
          animalChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Một con mèo" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải một con mèo, mà là hai con chó",
          animalChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Hai con chó" },
        matchedBy: "content",
      });

      const phuongChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Phương đúng", value: "Phương đúng" },
        { id: "B", label: "Phương sai", value: "Phương sai" },
      ];
      for (const pickPhuong of [
        "không phải Phương sai, mà là Phương đúng",
        "không phải Phương sai mà là Phương đúng",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(pickPhuong, phuongChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "Phương đúng" },
          matchedBy: "content",
        });
      }
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Phương sai, mà là phương án đúng",
          phuongChoices,
        ).type,
      ).toBe("NEGATED");

      const timeChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đúng giờ", value: "Đúng giờ" },
        { id: "B", label: "Muộn giờ", value: "Muộn giờ" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Muộn giờ, mà là Đúng giờ",
          timeChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng giờ" },
        matchedBy: "content",
      });

      const nameChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Bạn An", value: "Bạn An" },
        { id: "B", label: "Bạn Bình", value: "Bạn Bình" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Bình, mà là An",
          nameChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Bạn An" },
        matchedBy: "content",
      });

      const anTrueFalseChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "An đúng", value: "An đúng" },
        { id: "B", label: "An sai", value: "An sai" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải An sai, mà là An đúng",
          anTrueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "An đúng" },
        matchedBy: "content",
      });
    });
  });

  describe("Iteration 16 remediation regressions (non-'mà là' True/False choice-marker + 'chọn' boundary in extractSelfCorrectedTail)", () => {
    const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Đúng", value: "Đúng" },
      { id: "B", label: "Sai", value: "Sai" },
    ];

    it("blocks all 16 Challenger 15 non-'mà là' choice-marker + 'chọn' True/False inversions and additional boundary variants as NEGATED", () => {
      for (const negatedSpoken of [
        "không phải Sai, câu chọn đúng",
        "không phải Sai, đáp án chọn đúng",
        "không phải Sai, phương án chọn đúng",
        "không phải Sai, câu trả lời chọn đúng",
        "không phải Sai, chữ chọn đúng",
        "không phải Sai, ý chọn đúng",
        "không phải Sai, câu con chọn đúng",
        "không phải Sai, đáp án con chọn đúng",
        "không phải Sai, phương án con chọn đúng",
        "không phải Sai, mà câu chọn đúng",
        "không phải Sai, mà đáp án chọn đúng",
        "không phải Sai, mà phương án chọn đúng",
        "không phải Sai, đáp án chọn một đúng",
        "khong phai Sai, cau chon dung",
        "khong phai Sai, dap an chon dung",
        "khong phai Sai, phuong an chon dung",
        "không phải Sai, số chọn đúng",
        "không phải Sai, thứ chọn đúng",
        "không phải Sai, lựa con chọn đúng",
        "không phải Sai, đáp án của con chọn đúng",
        "không phải Sai, đáp án be chọn đúng",
        "khong phai Sai, cau tra loi chon dung",
        "khong phai Sai, chu chon dung",
        "khong phai Sai, y chon dung",
        "khong phai Sai, so chon dung",
        "khong phai Sai, thu chon dung",
        "khong phai Sai, lua con chon dung",
        "không phải B, đáp án chọn đúng",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }
    });

    it("preserves paused retracted choice-marker wrappers, Phương visible-choice controls, and non-True/False choice-marker picks", () => {
      for (const [pickSpoken, expectedId, expectedLabel] of [
        ["không phải đáp án Sai, chọn Đúng", "A", "Đúng"],
        ["không phải câu Sai, chọn Đúng", "A", "Đúng"],
        ["không phải phương án Sai, chọn Đúng", "A", "Đúng"],
        ["không phải đáp án Sai, mà chọn Đúng", "A", "Đúng"],
        ["không phải B, chọn Đúng", "A", "Đúng"],
      ] as const) {
        expect(
          analyzeComprehensionVoiceInput(pickSpoken, trueFalseChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: expectedId, label: expectedLabel },
          matchedBy: "content",
        });
      }
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Sai, chọn câu A",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "letter",
      });

      const animalChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Con mèo", value: "Con mèo" },
        { id: "B", label: "Con chó", value: "Con chó" },
      ];
      for (const pickAnimal of [
        "không phải Con chó, đáp án chọn Con mèo",
        "không phải Con chó, câu chọn Con mèo",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(pickAnimal, animalChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "Con mèo" },
          matchedBy: "content",
        });
      }

      const phuongChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Phương đúng", value: "Phương đúng" },
        { id: "B", label: "Phương sai", value: "Phương sai" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Phương sai, chọn Phương đúng",
          phuongChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Phương đúng" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Phương sai, phương án chọn đúng",
          phuongChoices,
        ).type,
      ).toBe("NEGATED");
    });
  });

  describe("Iteration 17 remediation regressions (visible-choice marker collision, prefixRetract & paused 'chọn là' inversions, ordinal-phrase/trailing-claim alignment, 7 item markers, demonstratives & numeric claims)", () => {
    const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Đúng", value: "Đúng" },
      { id: "B", label: "Sai", value: "Sai" },
    ];

    it("resolves self-corrections across all 9+7 marker-word visible-choice True/False pairs while keeping non-matching marker phrases NEGATED", () => {
      const markerChoicePairs: readonly (readonly [string, string])[] = [
        ["Ý đúng", "Ý sai"],
        ["Số đúng", "Số sai"],
        ["Câu đúng", "Câu sai"],
        ["Chữ đúng", "Chữ sai"],
        ["Thứ đúng", "Thứ sai"],
        ["Đáp án đúng", "Đáp án sai"],
        ["Phương án đúng", "Phương án sai"],
        ["Lựa chọn đúng", "Lựa chọn sai"],
        ["Câu trả lời đúng", "Câu trả lời sai"],
        ["Bài đúng", "Bài sai"],
        ["Mục đúng", "Mục sai"],
        ["Phần đúng", "Phần sai"],
        ["Ô đúng", "Ô sai"],
        ["Dòng đúng", "Dòng sai"],
        ["Hàng đúng", "Hàng sai"],
        ["Lời đúng", "Lời sai"],
      ];

      for (const [labelA, labelB] of markerChoicePairs) {
        const pairChoices: readonly ComprehensionChoiceUI[] = [
          { id: "A", label: labelA, value: labelA },
          { id: "B", label: labelB, value: labelB },
        ];
        for (const utterance of [
          `không phải ${labelB}, chọn ${labelA}`,
          `không phải ${labelB}, chọn ${labelA} ạ`,
          `không phải ${labelB}, mà là ${labelA}`,
          `không phải ${labelB} mà là ${labelA}`,
        ]) {
          expect(
            analyzeComprehensionVoiceInput(utterance, pairChoices),
          ).toMatchObject({
            type: "CHOICE",
            choice: { id: "A", label: labelA },
            matchedBy: "content",
          });
        }
      }

      expect(
        analyzeComprehensionVoiceInput("khong phai Y sai, chon Y dung", [
          { id: "A", label: "Ý đúng", value: "Ý đúng" },
          { id: "B", label: "Ý sai", value: "Ý sai" },
        ]),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Ý đúng" },
        matchedBy: "content",
      });

      expect(
        analyzeComprehensionVoiceInput(
          "không phải Ý sai, phương án chọn đúng",
          [
            { id: "A", label: "Ý đúng", value: "Ý đúng" },
            { id: "B", label: "Ý sai", value: "Ý sai" },
          ],
        ).type,
      ).toBe("NEGATED");

      expect(
        analyzeComprehensionVoiceInput(
          "không phải Phương sai, phương án chọn đúng",
          [
            { id: "A", label: "Phương đúng", value: "Phương đúng" },
            { id: "B", label: "Phương sai", value: "Phương sai" },
          ],
        ).type,
      ).toBe("NEGATED");

      expect(
        analyzeComprehensionVoiceInput(
          "đúng là B không phải A mà là bạn đúng",
          [
            { id: "A", label: "Bạn đúng", value: "Bạn đúng" },
            { id: "B", label: "Bạn sai", value: "Bạn sai" },
          ],
        ).type,
      ).toBe("NEGATED");
    });

    it("blocks all prefixRetractMatch & paused 'chọn là' True/False inversions as NEGATED while preserving positive controls", () => {
      for (const negatedSpoken of [
        "Sai, không phải, là đúng",
        "B, không phải, là đúng",
        "Sai, không, là đúng",
        "B, không, là đúng",
        "Sai, không, chọn là đúng",
        "Sai, không phải, chọn là đúng",
        "B, không, chọn là đúng",
        "B, không phải, chọn là đúng",
        "Sai, không phải, chọn là một đúng",
        "không phải Sai, chọn là đúng",
        "không phải Sai, chọn là một đúng",
        "không phải Sai, mà chọn là đúng",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      const animalChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Con mèo", value: "Con mèo" },
        { id: "B", label: "Con chó", value: "Con chó" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "Con chó, không phải, chọn Con mèo",
          animalChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Con mèo" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "Đúng, không phải, chọn Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
    });

    it("blocks ordinal-phrase retractions + 'chữ này/đó', trailing 'đáp án đúng', and all 7 added Vietnamese item/option markers as NEGATED", () => {
      for (const negatedSpoken of [
        "không phải cái cuối, chữ này chọn đúng",
        "không phải câu cuối, chữ đó chọn đúng",
        "không phải đầu tiên, chữ này chọn đúng",
        "không phải Sai, đáp án đúng chọn đúng",
        "không phải Sai, bài chọn đúng",
        "không phải Sai, mục chọn đúng",
        "không phải Sai, phần chọn đúng",
        "không phải Sai, ô chọn đúng",
        "không phải Sai, dòng chọn đúng",
        "không phải Sai, hàng chọn đúng",
        "không phải Sai, lời chọn đúng",
        "khong phai Sai, bai chon dung",
        "khong phai Sai, muc chon dung",
        "khong phai Sai, phan chon dung",
        "khong phai Sai, o chon dung",
        "khong phai Sai, dong chon dung",
        "khong phai Sai, hang chon dung",
        "khong phai Sai, loi chon dung",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }
    });

    it("handles demonstrative 'này'/'kia' markers and numeric 'đáp án một là đúng' as NEGATED while preserving 'một' picks and visible 'này'/'kia' choices", () => {
      for (const negatedSpoken of [
        "không phải Sai, đáp án này chọn đúng",
        "không phải Sai, câu này chọn đúng",
        "không phải Sai, câu kia chọn đúng",
        "không phải Sai, đáp án này là đúng",
        "không phải Sai, câu kia là đúng",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      expect(
        analyzeComprehensionVoiceInput(
          "không phải Phương sai, phương án này chọn đúng",
          [
            { id: "A", label: "Phương đúng", value: "Phương đúng" },
            { id: "B", label: "Phương sai", value: "Phương sai" },
          ],
        ).type,
      ).toBe("NEGATED");

      const oneTwoChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "1", value: "1" },
        { id: "B", label: "2", value: "2" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải 2, đáp án một là đúng",
          oneTwoChoices,
        ).type,
      ).toBe("NEGATED");
      expect(
        analyzeComprehensionVoiceInput(
          "không phải 2, mà là một",
          oneTwoChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "1" },
        matchedBy: "content",
      });

      const demonstrativeChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Con gà này", value: "Con gà này" },
        { id: "B", label: "Con mèo kia", value: "Con mèo kia" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Con gà này, chọn Con mèo kia",
          demonstrativeChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Con mèo kia" },
        matchedBy: "content",
      });
    });
  });

  describe("Iteration 18 remediation regressions (canonical 16-marker parity, reverse marker-choice self-corrections, mixed-polarity & paused-'là' guards, filler/pronoun/'là' stripping, sticky 'chọn là', polite item-marker retractions, and unaccented 'chon Lua chon dung')", () => {
    const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Đúng", value: "Đúng" },
      { id: "B", label: "Sai", value: "Sai" },
    ];

    const all16MarkerPairs: readonly (readonly [string, string])[] = [
      ["Ý đúng", "Ý sai"],
      ["Số đúng", "Số sai"],
      ["Câu đúng", "Câu sai"],
      ["Chữ đúng", "Chữ sai"],
      ["Thứ đúng", "Thứ sai"],
      ["Đáp án đúng", "Đáp án sai"],
      ["Phương án đúng", "Phương án sai"],
      ["Lựa chọn đúng", "Lựa chọn sai"],
      ["Câu trả lời đúng", "Câu trả lời sai"],
      ["Bài đúng", "Bài sai"],
      ["Mục đúng", "Mục sai"],
      ["Phần đúng", "Phần sai"],
      ["Ô đúng", "Ô sai"],
      ["Dòng đúng", "Dòng sai"],
      ["Hàng đúng", "Hàng sai"],
      ["Lời đúng", "Lời sai"],
    ];

    it("resolves reverse 'không phải <A>, chọn <B>' and 'mà là <B>' across all 16 marker-choice pairs while keeping 'không phải đáp án đúng chọn A' NEGATED", () => {
      for (const [labelA, labelB] of all16MarkerPairs) {
        const pairChoices: readonly ComprehensionChoiceUI[] = [
          { id: "A", label: labelA, value: labelA },
          { id: "B", label: labelB, value: labelB },
        ];
        for (const utterance of [
          `không phải ${labelA}, chọn ${labelB}`,
          `không phải ${labelA} ạ, chọn ${labelB}`,
          `không phải ${labelA}, mà là ${labelB}`,
          `không phải ${labelA} mà là ${labelB}`,
        ]) {
          expect(
            analyzeComprehensionVoiceInput(utterance, pairChoices),
          ).toMatchObject({
            type: "CHOICE",
            choice: { id: "B", label: labelB },
            matchedBy: "content",
          });
        }
      }

      const abChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "A", value: "A" },
        { id: "B", label: "B", value: "B" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải đáp án đúng chọn A",
          abChoices,
        ).type,
      ).toBe("NEGATED");
    });

    it("blocks all 52+ '<marker> <đúng|sai> chọn <đúng|sai>' inversions and all 5 Challenger 17 claim_* cases on ['Đúng', 'Sai'] as NEGATED while preserving opposite paused 'là'", () => {
      const all16MarkerWords = [
        "đáp án",
        "phương án",
        "lựa chọn",
        "câu trả lời",
        "câu",
        "ý",
        "chữ",
        "số",
        "thứ",
        "bài",
        "mục",
        "phần",
        "ô",
        "dòng",
        "hàng",
        "lời",
      ];

      for (const marker of all16MarkerWords) {
        for (const negatedSpoken of [
          `không phải Sai, ${marker} đúng chọn đúng`,
          `không phải Đúng, ${marker} sai chọn đúng`,
          `không phải Sai, ${marker} sai chọn đúng`,
          `không phải Đúng, ${marker} đúng chọn sai`,
          `không phải Sai, ${marker} đúng chọn sai`,
          `không phải Đúng, ${marker} sai chọn sai`,
        ]) {
          expect(
            analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices)
              .type,
          ).toBe("NEGATED");
          expect(
            matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
          ).toEqual({ type: "NONE" });
        }
      }

      for (const claimCase of [
        "không phải B, là đúng",
        "không phải A, là sai",
        "không phải Đúng, đáp án sai chọn sai",
        "không phải Đúng, câu sai chọn sai",
        "không phải A, đáp án sai chọn đúng",
        "không phải A, phương án sai chọn đúng",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(claimCase, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(claimCase, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      expect(
        analyzeComprehensionVoiceInput(
          "không phải Sai, là Đúng",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Đúng, là Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
    });

    it("strips leading filler/pronoun/'là' on visible marker-choice tails, scans 'chọn là' past sticky overlap, and accepts polite item-marker prefix retractions", () => {
      for (const [labelA, labelB] of all16MarkerPairs) {
        const pairChoices: readonly ComprehensionChoiceUI[] = [
          { id: "A", label: labelA, value: labelA },
          { id: "B", label: labelB, value: labelB },
        ];
        for (const utterance of [
          `${labelB}, à nhầm, con chọn ${labelA}`,
          `${labelB}, mà là con chọn ${labelA}`,
          `${labelB}, sửa lại là ${labelA}`,
          `${labelB}, đổi sang dạ ${labelA}`,
          `không phải ${labelB}, chọn là ${labelA}`,
          `${labelB} ạ, không phải, chọn ${labelA}`,
        ]) {
          expect(
            analyzeComprehensionVoiceInput(utterance, pairChoices),
          ).toMatchObject({
            type: "CHOICE",
            choice: { id: "A", label: labelA },
            matchedBy: "content",
          });
        }
      }

      expect(
        analyzeComprehensionVoiceInput(
          "không phải Sai, chọn là đúng",
          trueFalseChoices,
        ).type,
      ).toBe("NEGATED");
    });

    it("resolves unaccented leading verb 'chon' before 'Lua chon dung' while preserving standalone 'Chọn ...' choices", () => {
      const luaChonChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Lựa chọn đúng", value: "Lựa chọn đúng" },
        { id: "B", label: "Lựa chọn sai", value: "Lựa chọn sai" },
      ];
      for (const utterance of [
        "chon Lua chon dung",
        "khong phai Lua chon sai, ma la chon Lua chon dung",
        "da chon Lua chon dung",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(utterance, luaChonChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "Lựa chọn đúng" },
          matchedBy: "content",
        });
      }

      const standaloneChonChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Chọn màu xanh", value: "Chọn màu xanh" },
        { id: "B", label: "Màu xanh", value: "Màu xanh" },
      ];
      expect(
        analyzeComprehensionVoiceInput("chon mau xanh", standaloneChonChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Chọn màu xanh" },
        matchedBy: "content",
      });
    });
  });

  describe("Iteration 19 remediation regressions (intermediate claim modifiers, 'không chọn' lookalike guard, marker-choice 'là' guards & bare 'sửa lại/đổi lại là sai', folded prefix disambiguation, same-polarity 'đáp án sai, chọn sai', and unaccented pivots)", () => {
    const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Đúng", value: "Đúng" },
      { id: "B", label: "Sai", value: "Sai" },
    ];

    it("blocks all 10 Challenger 18 intermediate demonstrative/possessive/filler correctness claims on ['Đúng', 'Sai'] while protecting visible marker-choice labels", () => {
      for (const negatedSpoken of [
        "không phải A, đáp án này sai chọn đúng",
        "không phải Đúng, câu này sai chọn sai",
        "không phải Sai, đáp án này đúng chọn đúng",
        "không phải A, đáp án của bé sai chọn đúng",
        "không phải A, đáp án đó đúng chọn đúng",
        "không phải Đúng, ý này sai chọn sai",
        "không phải A, lựa chọn này sai chọn đúng",
        "không phải A, phương án kia đúng chọn đúng",
        "khong phai A, dap an nay sai chon dung",
        "không phải Đúng, câu này đúng chọn đúng",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      const dapAnChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đáp án đúng", value: "Đáp án đúng" },
        { id: "B", label: "Đáp án sai", value: "Đáp án sai" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Đáp án sai, chọn Đáp án đúng",
          dapAnChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đáp án đúng" },
        matchedBy: "content",
      });
    });

    it("blocks 'không chọn' continuation lookalikes on ['0', '1', '2'] and ['Không', 'Có'] as NEGATED while keeping genuine '0' / 'Không' controls intact", () => {
      const zeroOneTwoChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "0", value: "0" },
        { id: "B", label: "1", value: "1" },
        { id: "C", label: "2", value: "2" },
      ];
      for (const negatedSpoken of [
        "không phải là không chọn, chọn một",
        "không phải đáp án không chọn, chọn một",
        "không phải câu không chọn, chọn một",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, zeroOneTwoChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, zeroOneTwoChoices),
        ).toEqual({ type: "NONE" });
      }
      for (const pickZero of ["chọn không", "đáp án không", "là không"]) {
        expect(
          analyzeComprehensionVoiceInput(pickZero, zeroOneTwoChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "0" },
          matchedBy: "content",
        });
      }
      expect(
        analyzeComprehensionVoiceInput(
          "không phải là không, chọn một",
          zeroOneTwoChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "1" },
        matchedBy: "content",
      });

      const khongCoChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Không", value: "Không" },
        { id: "B", label: "Có", value: "Có" },
      ];
      for (const negatedSpoken of [
        "không phải không chọn, chọn có",
        "không phải là không chọn, chọn có",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, khongCoChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, khongCoChoices),
        ).toEqual({ type: "NONE" });
      }
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Không, chọn Có",
          khongCoChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Có" },
        matchedBy: "content",
      });
    });

    it("enforces retracted-clause guards on ['Ý đúng', 'Ý sai'], blocks bare 'sửa lại/đổi lại là sai', and blocks same-polarity 'đáp án sai, chọn sai'", () => {
      const yChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Ý đúng", value: "Ý đúng" },
        { id: "B", label: "Ý sai", value: "Ý sai" },
      ];
      for (const negatedSpoken of [
        "không phải Ý sai, đáp án này là Ý đúng",
        "không phải A, đáp án sai là Ý đúng",
        "không phải B, câu sai là Ý đúng",
        "không phải B, đúng là Ý đúng",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, yChoices).type,
        ).toBe("NEGATED");
        expect(matchComprehensionVoiceInput(negatedSpoken, yChoices)).toEqual({
          type: "NONE",
        });
      }
      for (const pickA of [
        "không phải Ý sai, là Ý đúng",
        "không phải Ý sai, chọn Ý đúng",
      ]) {
        expect(analyzeComprehensionVoiceInput(pickA, yChoices)).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "Ý đúng" },
          matchedBy: "content",
        });
      }

      for (const barePivot of [
        "sửa lại là sai",
        "đổi lại là sai",
        "sua lai la sai",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(barePivot, trueFalseChoices).type,
        ).not.toBe("CHOICE");
        expect(
          matchComprehensionVoiceInput(barePivot, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }
      expect(
        analyzeComprehensionVoiceInput(
          "Đúng, sửa lại là Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("Ý sai, sửa lại là Ý đúng", yChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Ý đúng" },
        matchedBy: "content",
      });

      expect(
        analyzeComprehensionVoiceInput(
          "không phải đáp án sai, chọn sai",
          trueFalseChoices,
        ).type,
      ).toBe("NEGATED");
      expect(
        analyzeComprehensionVoiceInput(
          "không phải đáp án Sai, chọn Đúng",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "content",
      });
    });

    it("resolves unaccented prefix collisions ('mau xanh', 'chon Lua chon dung') and unaccented correction pivots ('sua lai')", () => {
      const standaloneChonChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Chọn màu xanh", value: "Chọn màu xanh" },
        { id: "B", label: "Màu xanh", value: "Màu xanh" },
      ];
      expect(
        analyzeComprehensionVoiceInput("mau xanh", standaloneChonChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Màu xanh" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "khong phai Chon mau xanh, chon Mau xanh",
          standaloneChonChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Màu xanh" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("chon mau xanh", standaloneChonChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Chọn màu xanh" },
        matchedBy: "content",
      });

      const luaChonVsChonChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Lựa chọn đúng", value: "Lựa chọn đúng" },
        { id: "B", label: "Chọn đúng", value: "Chọn đúng" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "chon Lua chon dung",
          luaChonVsChonChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Lựa chọn đúng" },
        matchedBy: "content",
      });

      const luaChonChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Lựa chọn đúng", value: "Lựa chọn đúng" },
        { id: "B", label: "Lựa chọn sai", value: "Lựa chọn sai" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "Lua chon sai, sua lai la Lua chon dung",
          luaChonChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Lựa chọn đúng" },
        matchedBy: "content",
      });
    });
  });

  describe("Iteration 20 remediation regressions (accented 'Chọn màu xanh' vs 'Màu xanh', prefixed 'chon Lua chon dung', visible-marker CORRECTION_PIVOTS/'mà là'/same-polarity 'chọn', un-negated correctness claims, and 'là đáp án Sai, chọn Đúng')", () => {
    const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Đúng", value: "Đúng" },
      { id: "B", label: "Sai", value: "Sai" },
    ];

    it("prefers unstripped 'Chọn màu xanh' when 'chọn' is preserved and resolves prefixed 'chon Lua chon dung' to 'Lựa chọn đúng' while preserving 'Màu xanh' and 'Chọn đúng' controls", () => {
      const chonMauXanhChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Chọn màu xanh", value: "Chọn màu xanh" },
        { id: "B", label: "Màu xanh", value: "Màu xanh" },
      ];
      for (const pickA of [
        "chọn màu xanh",
        "dạ chọn màu xanh",
        "con chọn màu xanh",
        "không phải Màu xanh, chọn Chọn màu xanh",
        "chọn mau xanh",
        "dạ chọn mau xanh",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(pickA, chonMauXanhChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "Chọn màu xanh" },
          matchedBy: "content",
        });
      }
      for (const pickB of [
        "màu xanh",
        "dạ màu xanh",
        "mau xanh",
        "da mau xanh",
        "khong phai Chon mau xanh, chon Mau xanh",
        "không phải Chọn màu xanh, chọn Màu xanh",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(pickB, chonMauXanhChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "B", label: "Màu xanh" },
          matchedBy: "content",
        });
      }

      const luaChonVsChonChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Lựa chọn đúng", value: "Lựa chọn đúng" },
        { id: "B", label: "Chọn đúng", value: "Chọn đúng" },
      ];
      for (const pickLuaChon of [
        "Dạ chon Lua chon dung",
        "Con chon Lua chon dung",
        "Bé chon Lua chon dung",
        "Em chon Lua chon dung",
        "Đáp án chon Lua chon dung",
        "da chon Lua chon dung",
        "chon Lua chon dung",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(pickLuaChon, luaChonVsChonChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "Lựa chọn đúng" },
          matchedBy: "content",
        });
      }
      for (const pickChonDung of [
        "Chọn đúng",
        "dạ Chọn đúng",
        "da chon Chon dung",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(pickChonDung, luaChonVsChonChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "B", label: "Chọn đúng" },
          matchedBy: "content",
        });
      }
    });

    it("blocks bare CORRECTION_PIVOTS, 'mà là' claims, and same-polarity 'chọn' on visible marker-choice pairs while keeping genuine opposite retractions working", () => {
      const yChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Ý đúng", value: "Ý đúng" },
        { id: "B", label: "Ý sai", value: "Ý sai" },
      ];
      const cauChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Câu đúng", value: "Câu đúng" },
        { id: "B", label: "Câu sai", value: "Câu sai" },
      ];

      for (const bareSpoken of [
        "sửa lại là Ý sai",
        "đổi lại là Ý sai",
        "đổi sang là Ý sai",
        "à nhầm, là Ý sai",
        "sửa lại là Ý đúng",
        "sua lai la Y sai",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(bareSpoken, yChoices).type,
        ).not.toBe("CHOICE");
        expect(matchComprehensionVoiceInput(bareSpoken, yChoices)).toEqual({
          type: "NONE",
        });
      }
      expect(
        analyzeComprehensionVoiceInput("sửa lại là Câu sai", cauChoices).type,
      ).not.toBe("CHOICE");
      expect(
        matchComprehensionVoiceInput("sửa lại là Câu sai", cauChoices),
      ).toEqual({ type: "NONE" });

      for (const negatedSpoken of [
        "đáp án đúng không phải Ý sai, mà là Ý đúng",
        "không phải Ý đúng, đáp án sai mà là Ý đúng",
        "không phải Ý sai, chọn Ý sai",
        "không phải Ý đúng, chọn Ý đúng",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, yChoices).type,
        ).toBe("NEGATED");
        expect(matchComprehensionVoiceInput(negatedSpoken, yChoices)).toEqual({
          type: "NONE",
        });
      }
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Câu sai, chọn Câu sai",
          cauChoices,
        ).type,
      ).toBe("NEGATED");

      expect(
        analyzeComprehensionVoiceInput("Ý sai, sửa lại là Ý đúng", yChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Ý đúng" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Ý sai mà là Ý đúng",
          yChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Ý đúng" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "Đúng, sửa lại là Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
    });

    it("rejects un-negated correctness claims on ['Đúng', 'Sai'] and resolves 'không phải là đáp án Sai, chọn Đúng'", () => {
      for (const claimSpoken of [
        "đáp án đúng của bé chọn đúng",
        "đáp án của bé đúng chọn đúng",
        "đáp án đúng là chọn đúng",
        "dap an dung cua be chon dung",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(claimSpoken, trueFalseChoices).type,
        ).not.toBe("CHOICE");
        expect(
          matchComprehensionVoiceInput(claimSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      for (const pickDung of [
        "không phải là đáp án Sai, chọn Đúng",
        "khong phai la dap an Sai, chon Dung",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(pickDung, trueFalseChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "Đúng" },
          matchedBy: "content",
        });
      }
      expect(
        analyzeComprehensionVoiceInput(
          "không phải là đáp án sai, chọn sai",
          trueFalseChoices,
        ).type,
      ).toBe("NEGATED");
    });
  });

  describe("Iteration 21 remediation regressions (same-polarity CORRECTION_PIVOTS, distinctive-only allShorterSubsumed ambiguity, and un-negated correctness claims with 'là')", () => {
    const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Đúng", value: "Đúng" },
      { id: "B", label: "Sai", value: "Sai" },
    ];

    it("blocks all 16 same-polarity CORRECTION_PIVOTS and same-polarity 'mà là' cases while keeping opposite-polarity pivots and bare 'ý con là Ý sai' selectable", () => {
      const yChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Ý đúng", value: "Ý đúng" },
        { id: "B", label: "Ý sai", value: "Ý sai" },
      ];
      const cauChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Câu đúng", value: "Câu đúng" },
        { id: "B", label: "Câu sai", value: "Câu sai" },
      ];
      const dapAnChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Đáp án đúng", value: "Đáp án đúng" },
        { id: "B", label: "Đáp án sai", value: "Đáp án sai" },
      ];

      for (const spoken of [
        "Sai, sửa lại là Sai",
        "Đúng, sửa lại là Đúng",
        "Sai, chọn lại Sai",
        "Đúng, đổi sang Đúng",
        "Sai, à nhầm Sai",
        "Sai, mà là Sai",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(spoken, trueFalseChoices).type,
        ).toBe("NONE");
        expect(matchComprehensionVoiceInput(spoken, trueFalseChoices)).toEqual({
          type: "NONE",
        });
      }

      for (const spoken of [
        "Ý sai, sửa lại là Ý sai",
        "Ý đúng, sửa lại là Ý đúng",
        "Ý sai, chọn lại Ý sai",
        "Ý sai, đổi sang Ý sai",
        "Ý sai, đổi lại Ý sai",
        "Ý sai, à nhầm Ý sai",
        "Ý sai, ý con là Ý sai",
        "Y sai, sua lai la Y sai",
        "Ý sai, mà là Ý sai",
      ]) {
        expect(analyzeComprehensionVoiceInput(spoken, yChoices).type).toBe(
          "NONE",
        );
        expect(matchComprehensionVoiceInput(spoken, yChoices)).toEqual({
          type: "NONE",
        });
      }

      for (const spoken of [
        "Câu đúng, sửa lại là Câu đúng",
        "Câu sai ạ, sửa lại là Câu sai",
      ]) {
        expect(analyzeComprehensionVoiceInput(spoken, cauChoices).type).toBe(
          "NONE",
        );
        expect(matchComprehensionVoiceInput(spoken, cauChoices)).toEqual({
          type: "NONE",
        });
      }

      expect(
        analyzeComprehensionVoiceInput(
          "Đáp án sai, đổi sang Đáp án sai",
          dapAnChoices,
        ).type,
      ).toBe("NONE");
      expect(
        matchComprehensionVoiceInput(
          "Đáp án sai, đổi sang Đáp án sai",
          dapAnChoices,
        ),
      ).toEqual({ type: "NONE" });

      expect(
        analyzeComprehensionVoiceInput(
          "không phải Sai, mà là Sai",
          trueFalseChoices,
        ).type,
      ).toBe("NEGATED");

      // Controls: opposite-polarity pivots and bare "ý con là Ý sai" still resolve
      expect(
        analyzeComprehensionVoiceInput("Ý sai, sửa lại là Ý đúng", yChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Ý đúng" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "Sai, sửa lại là Đúng",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "Đúng, sửa lại là Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("ý con là Ý sai", yChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Ý sai" },
        matchedBy: "content",
      });
    });

    it("keeps classifier-stripped distinctive matches AMBIGUOUS when two options share the spoken distinctive phrase while preserving wrapped/full subsumption", () => {
      const birdChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Một chú chim nhỏ", value: "Một chú chim nhỏ" },
        { id: "B", label: "Chú chim nhỏ", value: "Chú chim nhỏ" },
        { id: "C", label: "Con cá vàng", value: "Con cá vàng" },
      ];
      const birdAnalysis = analyzeComprehensionVoiceInput(
        "chim nhỏ",
        birdChoices,
      );
      expect(birdAnalysis.type).toBe("AMBIGUOUS");
      if (birdAnalysis.type === "AMBIGUOUS") {
        expect(birdAnalysis.candidates.map((c) => c.id)).toEqual(["A", "B"]);
      }
      expect(matchComprehensionVoiceInput("chim nhỏ", birdChoices)).toEqual({
        type: "NONE",
      });

      const flowerChoices: readonly ComprehensionChoiceUI[] = [
        {
          id: "A",
          label: "Một bông hoa hồng đỏ",
          value: "Một bông hoa hồng đỏ",
        },
        { id: "B", label: "Bông hoa hồng đỏ", value: "Bông hoa hồng đỏ" },
        { id: "C", label: "Bông hoa cúc vàng", value: "Bông hoa cúc vàng" },
      ];
      const flowerAnalysis = analyzeComprehensionVoiceInput(
        "hoa hồng đỏ",
        flowerChoices,
      );
      expect(flowerAnalysis.type).toBe("AMBIGUOUS");
      if (flowerAnalysis.type === "AMBIGUOUS") {
        expect(flowerAnalysis.candidates.map((c) => c.id)).toEqual(["A", "B"]);
      }
      expect(
        matchComprehensionVoiceInput("hoa hồng đỏ", flowerChoices),
      ).toEqual({ type: "NONE" });

      // Controls: wrapped/full exact subsumption still resolves uniquely
      const chonMauXanhChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Chọn màu xanh", value: "Chọn màu xanh" },
        { id: "B", label: "Màu xanh", value: "Màu xanh" },
      ];
      expect(
        analyzeComprehensionVoiceInput("chọn màu xanh", chonMauXanhChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Chọn màu xanh" },
        matchedBy: "content",
      });

      const catChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Một con mèo", value: "Một con mèo" },
        { id: "B", label: "Con mèo", value: "Con mèo" },
      ];
      expect(
        analyzeComprehensionVoiceInput("một con mèo", catChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Một con mèo" },
        matchedBy: "content",
      });
    });

    it("rejects un-negated correctness claims with 'là' before 'đúng'/'sai' on ['Đúng', 'Sai'] while preserving positive 'đáp án là Đúng' picks", () => {
      for (const claimSpoken of [
        "đáp án của bé là đúng chọn đúng",
        "đáp án là đúng chọn đúng",
        "đáp án là đúng, chọn đúng",
        "đáp án là đúng là đúng",
        "câu của con là sai chọn sai",
        "đáp án của bé là sai chọn sai",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(claimSpoken, trueFalseChoices).type,
        ).toBe("NONE");
        expect(
          matchComprehensionVoiceInput(claimSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      for (const positiveSpoken of [
        "đáp án là Đúng",
        "dạ đáp án của bé là Đúng ạ",
        "chọn là Đúng",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(positiveSpoken, trueFalseChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: "A", label: "Đúng" },
          matchedBy: "content",
        });
      }
    });
  });

  describe("Iteration 22 remediation regressions (Challenger 21 negated opposite-polarity pivots, 'là' before đúng/sai, chained same-polarity pivots, 'ý con/bé/em là' claims, and Reviewer 21 same-polarity negPrefixRe/prefixRetractMatch)", () => {
    const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Đúng", value: "Đúng" },
      { id: "B", label: "Sai", value: "Sai" },
    ];
    const yChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Ý đúng", value: "Ý đúng" },
      { id: "B", label: "Ý sai", value: "Ý sai" },
    ];
    const cauChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Câu đúng", value: "Câu đúng" },
      { id: "B", label: "Câu sai", value: "Câu sai" },
    ];
    const dapAnChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Đáp án đúng", value: "Đáp án đúng" },
      { id: "B", label: "Đáp án sai", value: "Đáp án sai" },
    ];

    it("resolves opposite-polarity 'không phải (là) <marker sai/đúng>, sửa lại là <marker đúng/sai>' while keeping bare pivots NONE and same-polarity NEGATED", () => {
      for (const [spoken, targetChoices, expectedId, expectedLabel] of [
        ["không phải Ý sai, sửa lại là Ý đúng", yChoices, "A", "Ý đúng"],
        ["không phải là Ý sai, sửa lại là Ý đúng", yChoices, "A", "Ý đúng"],
        [
          "không phải Câu sai, sửa lại là Câu đúng",
          cauChoices,
          "A",
          "Câu đúng",
        ],
        [
          "không phải Đáp án sai, sửa lại là Đáp án đúng",
          dapAnChoices,
          "A",
          "Đáp án đúng",
        ],
        ["không phải Ý đúng, sửa lại là Ý sai", yChoices, "B", "Ý sai"],
      ] as const) {
        expect(
          analyzeComprehensionVoiceInput(spoken, targetChoices),
        ).toMatchObject({
          type: "CHOICE",
          choice: { id: expectedId, label: expectedLabel },
          matchedBy: "content",
        });
      }

      expect(
        analyzeComprehensionVoiceInput("sửa lại là Ý đúng", yChoices).type,
      ).toBe("NONE");
      expect(
        matchComprehensionVoiceInput("sửa lại là Ý đúng", yChoices),
      ).toEqual({ type: "NONE" });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Ý sai, sửa lại là Ý sai",
          yChoices,
        ).type,
      ).toBe("NEGATED");
    });

    it("blocks same-polarity CORRECTION_PIVOTS and 'mà là' with 'là' before đúng/sai on ['Đúng', 'Sai'] while preserving opposite-polarity corrections", () => {
      for (const spoken of [
        "đáp án là Sai, sửa lại là Sai",
        "đáp án là Đúng, sửa lại là Đúng",
        "đáp án của bé là Sai, sửa lại là Sai",
        "câu là Sai, đổi sang Sai",
        "con chọn đáp án là Sai, sửa lại là Sai",
        "đáp án là Sai, mà là Sai",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(spoken, trueFalseChoices).type,
        ).toBe("NONE");
        expect(matchComprehensionVoiceInput(spoken, trueFalseChoices)).toEqual({
          type: "NONE",
        });
      }

      expect(
        analyzeComprehensionVoiceInput(
          "đáp án là Sai, sửa lại là Đúng",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "content",
      });
    });

    it("blocks chained multi-clause same-polarity CORRECTION_PIVOTS while preserving opposite-polarity chained revisions", () => {
      for (const spoken of [
        "Ý đúng, sửa lại là Ý sai, sửa lại là Ý sai",
        "Ý đúng, sửa lại là Ý sai, à nhầm Ý sai",
        "Ý đúng, đổi sang Ý sai, đổi lại Ý sai",
        "Ý sai, chọn Ý sai, sửa lại là Ý sai",
      ]) {
        expect(analyzeComprehensionVoiceInput(spoken, yChoices).type).toBe(
          "NONE",
        );
        expect(matchComprehensionVoiceInput(spoken, yChoices)).toEqual({
          type: "NONE",
        });
      }

      expect(
        analyzeComprehensionVoiceInput(
          "Sai, à nhầm, sửa lại là Sai",
          trueFalseChoices,
        ).type,
      ).toBe("NONE");
      expect(
        matchComprehensionVoiceInput(
          "Sai, à nhầm, sửa lại là Sai",
          trueFalseChoices,
        ),
      ).toEqual({ type: "NONE" });

      expect(
        analyzeComprehensionVoiceInput(
          "Ý đúng, sửa lại là Ý sai, sửa lại là Ý đúng",
          yChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Ý đúng" },
        matchedBy: "content",
      });
    });

    it("blocks un-negated 'ý con/bé/em là <đúng|sai> chọn <đúng|sai>' claims on ['Đúng', 'Sai'] while preserving direct 'ý con là Đúng/Ý sai' picks", () => {
      for (const claimSpoken of [
        "ý con là đúng chọn đúng",
        "ý bé là đúng chọn đúng",
        "ý em là sai chọn sai",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(claimSpoken, trueFalseChoices).type,
        ).toBe("NONE");
        expect(
          matchComprehensionVoiceInput(claimSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      expect(
        analyzeComprehensionVoiceInput("ý con là Đúng", trueFalseChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput("ý con là Ý sai", yChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Ý sai" },
        matchedBy: "content",
      });
    });

    it("blocks same-polarity negPrefixRe and prefixRetractMatch retractions (including CORRECTION_PIVOTS + chọn) as NEGATED while preserving opposite-polarity controls", () => {
      for (const negatedSpoken of [
        "Không phải Ý sai, sửa lại chọn Ý sai",
        "Không phải Ý sai, sửa lại, chọn Ý sai",
        "Không phải Ý sai, đổi lại chọn Ý sai",
        "Không phải Ý sai, đổi sang chọn Ý sai",
        "Không phải Ý sai, à nhầm chọn Ý sai",
        "Không phải Ý sai, chọn lại Ý sai",
        "không phải Ý sai, sửa lại là Ý đúng, sửa lại là Ý đúng",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, yChoices).type,
        ).toBe("NEGATED");
        expect(matchComprehensionVoiceInput(negatedSpoken, yChoices)).toEqual({
          type: "NONE",
        });
      }

      for (const negatedSpoken of [
        "Không phải Sai, chọn Sai",
        "Không phải Đúng, chọn Đúng",
        "Sai, không phải, chọn Sai",
        "Đúng, không phải, chọn Đúng",
        "Không phải Sai, sửa lại chọn Sai",
        "Không phải Đúng, sửa lại chọn Đúng",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      expect(
        analyzeComprehensionVoiceInput(
          "Không phải Ý sai, sửa lại chọn Ý đúng",
          yChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Ý đúng" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Ý sai, sửa lại là Ý sai, sửa lại là Ý đúng",
          yChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Ý đúng" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "Không phải Sai, sửa lại chọn Đúng",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "Không phải Đúng, chọn Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "Đúng, không phải, chọn Sai",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Sai" },
        matchedBy: "content",
      });
    });
  });

  describe("Iteration 23 remediation regressions (standalone ['Đúng', 'Sai'] multi-clause CORRECTION_PIVOTS, mixed letter+T/F same-polarity, unified same-choice negated contradictions, and trailing bare 'nhầm')", () => {
    const trueFalseChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Đúng", value: "Đúng" },
      { id: "B", label: "Sai", value: "Sai" },
    ];
    const yChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Ý đúng", value: "Ý đúng" },
      { id: "B", label: "Ý sai", value: "Ý sai" },
    ];
    const animalChoices: readonly ComprehensionChoiceUI[] = [
      { id: "A", label: "Con mèo", value: "Con mèo" },
      { id: "B", label: "Con chó", value: "Con chó" },
    ];

    it("preserves strict 2-arg isolation invariant", () => {
      expect(analyzeComprehensionVoiceInput.length).toBe(2);
      expect(matchComprehensionVoiceInput.length).toBe(2);
    });

    it("blocks standalone ['Đúng', 'Sai'] multi-clause same-polarity CORRECTION_PIVOTS (Challenger 22 #1 & Reviewer 22 Minor #3) while keeping opposite trailing polarity selectable", () => {
      for (const spoken of [
        "Sai, chọn Sai, sửa lại là Sai",
        "Đúng, chọn Đúng, sửa lại là Đúng",
        "Sai, là Sai, sửa lại là Sai",
        "Đúng, là Đúng, sửa lại là Đúng",
        "Đúng là Đúng, sửa lại là Đúng",
        "Đúng chọn Đúng, sửa lại là Đúng",
        "Sai chọn Sai, đổi sang Sai",
        "Đúng chọn Đúng, à nhầm Đúng",
        "Đúng, chọn Sai, sửa lại là Sai",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(spoken, trueFalseChoices).type,
        ).toBe("NONE");
        expect(matchComprehensionVoiceInput(spoken, trueFalseChoices)).toEqual({
          type: "NONE",
        });
      }

      for (const negatedSpoken of [
        "Không phải Sai, chọn Sai, sửa lại là Sai",
        "Không phải Đúng, chọn Đúng, sửa lại là Đúng",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      expect(
        analyzeComprehensionVoiceInput(
          "Đúng, chọn Sai, sửa lại là Đúng",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "content",
      });
    });

    it("blocks mixed letter + True/False same-polarity retractions across CORRECTION_PIVOTS, negPrefixRe, and prefixRetractMatch (Challenger 22 #2) while preserving opposite-polarity controls", () => {
      for (const negatedSpoken of [
        "Không phải B, sửa lại chọn B",
        "Không phải B, chọn lại B",
        "Không phải B, chọn B",
        "B, không phải, chọn B",
        "Không phải Sai, chọn B",
        "Không phải Sai, sửa lại chọn B",
        "Không phải Sai, mà là B",
        "Không phải B, mà là B",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, trueFalseChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      for (const noneSpoken of [
        "Sai, sửa lại là B",
        "Đúng, sửa lại là A",
        "Sai, mà là B",
        "Đáp án là B, sửa lại là B",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(noneSpoken, trueFalseChoices).type,
        ).toBe("NONE");
        expect(
          matchComprehensionVoiceInput(noneSpoken, trueFalseChoices),
        ).toEqual({ type: "NONE" });
      }

      for (const negatedYSpoken of [
        "Không phải Ý sai, sửa lại chọn B",
        "Không phải Ý sai, chọn B",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedYSpoken, yChoices).type,
        ).toBe("NEGATED");
        expect(matchComprehensionVoiceInput(negatedYSpoken, yChoices)).toEqual({
          type: "NONE",
        });
      }

      expect(
        analyzeComprehensionVoiceInput("Ý sai, sửa lại là B", yChoices).type,
      ).toBe("NONE");
      expect(
        matchComprehensionVoiceInput("Ý sai, sửa lại là B", yChoices),
      ).toEqual({ type: "NONE" });

      expect(
        analyzeComprehensionVoiceInput(
          "Không phải Sai, chọn A",
          trueFalseChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "letter",
      });
      expect(
        analyzeComprehensionVoiceInput("Sai, sửa lại là A", trueFalseChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Đúng" },
        matchedBy: "letter",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "Không phải Ý sai, sửa lại chọn A",
          yChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Ý đúng" },
        matchedBy: "letter",
      });
      expect(
        analyzeComprehensionVoiceInput("Ý sai, sửa lại là A", yChoices),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Ý đúng" },
        matchedBy: "letter",
      });
    });

    it("blocks negated same-choice self-contradictions symmetrically on regular non-T/F choices (Challenger 22 #3 & Reviewer 22 Minor #1) while keeping non-negated repetitions and opposite-choice corrections intact", () => {
      for (const negatedSpoken of [
        "không phải Con chó, chọn lại Con chó",
        "không phải Con chó, chọn Con chó",
        "Con chó, không phải, chọn lại Con chó",
        "Con chó, không phải, chọn Con chó",
        "không phải B, chọn lại B",
        "không phải B, chọn B",
        "Không phải A, chọn A",
        "Không phải B, sửa lại chọn B",
        "B, không phải, chọn B",
        "không phải Con chó, sửa lại là Con chó",
        "không phải Con chó, mà là Con chó",
        "không phải Con chó, chọn lại B",
        "không phải B, chọn lại Con chó",
      ]) {
        expect(
          analyzeComprehensionVoiceInput(negatedSpoken, animalChoices).type,
        ).toBe("NEGATED");
        expect(
          matchComprehensionVoiceInput(negatedSpoken, animalChoices),
        ).toEqual({ type: "NONE" });
      }

      // Non-negated repetition control stays selectable
      expect(
        analyzeComprehensionVoiceInput(
          "Con chó, chọn lại Con chó",
          animalChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Con chó" },
        matchedBy: "content",
      });

      // Opposite-choice controls stay selectable
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Con chó, chọn lại Con mèo",
          animalChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Con mèo" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "Con chó, không phải, chọn lại Con mèo",
          animalChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Con mèo" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải B, chọn lại A",
          animalChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Con mèo" },
        matchedBy: "letter",
      });
    });

    it("handles trailing bare 'nhầm' when preceded by pause or filler (Reviewer 22 Minor #2) while remaining safe when 'nhầm' appears in visible choices", () => {
      expect(
        analyzeComprehensionVoiceInput(
          "Không phải Ý sai, nhầm, chọn Ý sai",
          yChoices,
        ).type,
      ).toBe("NEGATED");
      expect(
        analyzeComprehensionVoiceInput(
          "Không phải Ý sai, nhầm, là Ý sai",
          yChoices,
        ).type,
      ).toBe("NEGATED");
      expect(
        analyzeComprehensionVoiceInput(
          "Ý sai, nhầm, sửa lại là Ý sai",
          yChoices,
        ).type,
      ).toBe("NONE");
      expect(
        analyzeComprehensionVoiceInput(
          "Không phải Con chó, nhầm, chọn Con chó",
          animalChoices,
        ).type,
      ).toBe("NEGATED");
      expect(
        analyzeComprehensionVoiceInput(
          "Không phải A, nhầm, chọn A",
          animalChoices,
        ).type,
      ).toBe("NEGATED");

      // Opposite-polarity with bare "nhầm" resolves cleanly
      expect(
        analyzeComprehensionVoiceInput(
          "Không phải Ý sai, nhầm, chọn Ý đúng",
          yChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Ý đúng" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "Không phải Ý sai, nhầm, là Ý đúng",
          yChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "A", label: "Ý đúng" },
        matchedBy: "content",
      });

      // Safe when "nhầm" appears in visible choices
      const nhamChoices: readonly ComprehensionChoiceUI[] = [
        { id: "A", label: "Nhầm lẫn", value: "Nhầm lẫn" },
        { id: "B", label: "Chính xác", value: "Chính xác" },
      ];
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Nhầm lẫn, chọn Chính xác",
          nhamChoices,
        ),
      ).toMatchObject({
        type: "CHOICE",
        choice: { id: "B", label: "Chính xác" },
        matchedBy: "content",
      });
      expect(
        analyzeComprehensionVoiceInput(
          "không phải Nhầm lẫn, nhầm, chọn Nhầm lẫn",
          nhamChoices,
        ).type,
      ).toBe("NEGATED");
    });
  });
});
