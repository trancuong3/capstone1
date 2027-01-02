import { describe, expect, it } from "vitest";
import { EchoGuard } from "@/lib/reading/echo-guard";
import { RealtimeAlignmentEngine } from "@/lib/reading/realtime-alignment";
import {
  ReadingEvidencePipeline,
  type CaptureScope,
} from "@/lib/reading/reading-evidence-pipeline";
import { parseVoiceIntent } from "@/lib/reading/voice-intent";
import { isWordHelpRequest } from "@/lib/reading/word-help";
import {
  gradeWord,
  gradeWords,
  needsPractice,
} from "@/lib/reading/word-grading";
import type { ReadingPageWordDTO } from "@/types/reading";

function pageWords(text: string): ReadingPageWordDTO[] {
  return text.split(" ").map((word, index) => ({
    text: word,
    word_index: index,
    word_id: `w${index}`,
    bbox: [0, 0, 1, 1],
  }));
}
const engineFor = (text: string) =>
  new RealtimeAlignmentEngine(pageWords(text), 3, 1);
const status = (e: RealtimeAlignmentEngine, id: string) =>
  e.getSnapshot().statusByWordId.get(id)?.status;

describe("two unanchored syllables from a recognizer without word scores", () => {
  const unscored = { unscored: true };

  it.each(["Bé", "Bé đi"])(
    "keeps ambiguous lines after %s when a stray pair arrives",
    (opening) => {
      for (const ending of ["học", "chơi"]) {
        const engine = new RealtimeAlignmentEngine(
          pageWords("Bé đi học Bé đi chơi").map((word, index) => ({
            ...word,
            line_index: Math.floor(index / 3),
          })),
        );
        const before = engine.addFinalTranscript(opening, "opening", unscored);
        const held = engine.addFinalTranscript("cưới ông", "noise", unscored);
        expect(held.spokenWords).toEqual(before.spokenWords);
        expect(held.statusByWordId.size).toBe(0);
        expect(held.currentWordId).toBe(before.currentWordId);
        expect(held.lineChoice).toBe(before.lineChoice);
        expect(held.rejectedSegmentCount).toBe(1);
        expect(held.unclearPairCount).toBe(0);
        expect(engine.isOffTopicText("cưới ông", unscored)).toBe(true);
        expect(engine.getTrailingMismatch()).toBeNull();
        const rest = opening === "Bé" ? `đi ${ending}` : ending;
        const found = engine.addFinalTranscript(rest, "end", unscored);
        expect(found.lineChoice).toBeUndefined();
        expect(found.spokenWords).toEqual(["bé", "đi", ending]);
        const start = ending === "học" ? 0 : 3;
        for (let i = 0; i < 6; i++) {
          expect(status(engine, `w${i}`)).toBe(
            i >= start && i < start + 3 ? "MATCH" : undefined,
          );
        }
      }
    },
  );

  it("preserves the distinguishing words of a distant line after a shared opening", () => {
    const engine = new RealtimeAlignmentEngine(
      pageWords("Bé đi học cùng bà dưới nắng Bé đi chơi xa").map(
        (word, index) => ({
          ...word,
          line_index: index < 7 ? 0 : 1,
        }),
      ),
    );
    const opening = engine.addFinalTranscript("Bé đi", "start", unscored);
    expect(opening.lineChoice?.candidates).toHaveLength(2);
    expect(engine.isOffTopicText("chơi xa", unscored)).toBe(false);
    const found = engine.addFinalTranscript("chơi xa", "end", unscored);
    expect(found.rejectedSegmentCount).toBe(0);
    expect(found.lineChoice).toBeUndefined();
    expect(status(engine, "w7")).toBe("MATCH");
    expect(status(engine, "w10")).toBe("MATCH");
  });

  it("does not charge a stray pair during phonics or discard the child's valid cues", () => {
    const e = engineFor("Tôi ăn");
    e.addFinalTranscript("ô i", "a", unscored);
    const stray = e.addFinalTranscript("bàn ghế", "b", unscored);
    expect(stray.currentWordId).toBe("w0");
    expect(stray.spokenWords).toEqual([]);
    expect(stray.rejectedSegmentCount).toBe(1);
    expect(stray.unclearPairCount).toBe(0);
    expect(stray.spellingInProgress).toBe(true);
    expect(e.getBufferedSpellingTokens()).toEqual(["ô", "i"]);
    e.addFinalTranscript("ôi tờ ôi tôi", "c", unscored);
    expect(status(e, "w0")).toBe("MATCH");
  });

  it.each([false, true])(
    "requires a second anchor after unclear speech, continued=%s",
    (continued) => {
      const e = engineFor("giấy màu và bút");
      e.addFinalTranscript("cưới ông", "a", unscored);
      if (continued) e.advanceUncertainWord("w0");
      const held = e.addFinalTranscript("và", "b", unscored);
      expect(held.currentWordId).toBe(continued ? "w1" : "w0");
      expect(status(e, "w2")).toBeUndefined();
      expect(e.getTrailingMismatch()).toBeNull();
      e.addFinalTranscript("bút", "c", unscored);
      expect(status(e, "w2")).toBe("MATCH");
      expect(status(e, "w3")).toBe("MATCH");
      expect(status(e, "w0")).not.toBe("DELETE");
      expect(status(e, "w1")).not.toBe("DELETE");
    },
  );

  it("does not let the same uncertain decision skip more than one word", () => {
    const e = engineFor("giấy màu và bút");
    e.addFinalTranscript("cưới ông", "a", unscored);
    expect(e.advanceUncertainWord("w0").currentWordId).toBe("w1");
    expect(e.advanceUncertainWord("w1").currentWordId).toBe("w1");
    expect(status(e, "w1")).toBeUndefined();
  });

  it("holds giấy without accepting the machine's words or inventing a final omission", () => {
    const e = engineFor("Bé gấp giấy màu");
    e.addFinalTranscript("Bé gấp", "start", unscored);
    expect(e.isOffTopicText("cưới ông", unscored)).toBe(true);
    const result = e.addFinalTranscript("cưới ông", "ambiguous", unscored);
    expect(result.currentWordId).toBe("w2");
    expect(result.spokenWords).toEqual(["bé", "gấp"]);
    expect(result.rejectedSegmentCount).toBe(1);
    expect(result.unclearPairCount).toBe(1);
    expect(e.getTrailingMismatch()).toBeNull();
    expect(
      e.addFinalTranscript("cưới ông", "ambiguous", unscored).unclearPairCount,
    ).toBe(1);
    e.finish();
    expect(status(e, "w1")).toBe("MATCH");
    expect(status(e, "w2")).toBeUndefined();
    expect(status(e, "w3")).toBeUndefined();
  });

  it("only moves past the current word on request and keeps the word ungraded", () => {
    const e = engineFor("giấy màu");
    e.addFinalTranscript("cưới ông", "a", unscored);
    e.addFinalTranscript("cưới ông", "b", unscored);
    expect(e.advanceUncertainWord("w1").currentWordId).toBe("w0");
    expect(e.advanceUncertainWord("w0").currentWordId).toBe("w1");
    expect(e.advanceUncertainWord("w0").currentWordId).toBe("w1");
    e.addFinalTranscript("màu", "c", unscored);
    expect(e.finish().spokenWords).toEqual(["màu"]);
    expect(status(e, "w0")).toBe("UNCERTAIN");
    expect(status(e, "w1")).toBe("MATCH");
    e.reset();
    expect(e.getSnapshot().unclearPairCount).toBe(0);
    e.addFinalTranscript("cưới ông", "a", unscored);
    e.advanceUncertainWord("w0");
    e.finish();
    expect(status(e, "w1")).toBeUndefined();
  });

  it("allows a fresh correction, phonics in progress and a genuine scored attempt", () => {
    const e = engineFor("giấy màu");
    e.addFinalTranscript("cưới ông", "a", unscored);
    const fresh = e.addFinalTranscript("giấy màu", "b", unscored);
    expect(fresh.spokenWords).toEqual(["giấy", "màu"]);
    expect(fresh.correctedWordIds?.size).toBe(0);
    expect(status(e, "w0")).toBe("MATCH");
    expect(status(e, "w1")).toBe("MATCH");
    const own = engineFor("giấy");
    own.addFinalTranscript("cưới giấy", "c", unscored);
    expect(status(own, "w0")).toBe("MATCH");
    const cues = engineFor("Tôi ăn");
    expect(
      cues.addFinalTranscript("ô i", "d", unscored).spellingInProgress,
    ).toBe(true);
    cues.addFinalTranscript("ôi tờ ôi tôi", "e", unscored);
    expect(status(cues, "w0")).toBe("MATCH");
    const scored = engineFor("giấy");
    expect(
      scored.addFinalTranscript("cưới ông", "f", { unscored: false })
        .spokenWords,
    ).toHaveLength(2);
  });
});

describe("passage evidence for similar Vietnamese syllables", () => {
  it.each([
    ["ngọn", "ngon"],
    ["đang", "đan"],
    ["chân", "trân"],
  ])(
    "keeps an unscored %s / %s contrast neutral across segments and at page end",
    (printed, heard) => {
      for (const more of [false, true]) {
        const e = engineFor("Bé đọc " + printed + (more ? " rồi" : ""));
        e.addFinalTranscript("Bé đọc " + heard, "first", { unscored: true });
        expect(e.getTrailingMismatch()).toBeNull();
        if (more) e.addFinalTranscript("rồi", "second");
        const end = e.finish();
        expect(end.statusByWordId.get("w2")?.status).toBe("UNCERTAIN");
        if (more) expect(status(e, "w3")).toBe("MATCH");
        expect(end.spokenWords).toContain(heard);
      }
    },
  );
  it("holds distinct isolated tries at the same target until a reliable anchor or self-correction", () => {
    const e = engineFor("Bé mèo nhỏ đang đọc");
    e.addFinalTranscript("Bé mèo bàn", "a", { unscored: true });
    const first = e.getTrailingMismatch();
    const retry = e.addFinalTranscript("ghế", "b", { unscored: true });
    expect(first?.wordId).toBe("w2");
    expect(e.getTrailingMismatch()?.seq).toBeGreaterThan(first!.seq);
    expect(retry.currentWordId).toBe("w2");
    expect(status(e, "w2")).toBeUndefined();
    expect(
      e.addFinalTranscript("nhỏ", "c", { unscored: true }).currentWordId,
    ).toBe("w3");
    expect(status(e, "w2")).toBe("MATCH");
    expect(status(e, "w3")).toBeUndefined();
    expect(
      e.addFinalTranscript("đang đọc", "d", { unscored: true }).currentWordId,
    ).toBeNull();
  });

  it("does not turn repeated unscored tone differences into a mismatch on the following word", () => {
    const e = engineFor("Bé leo ngọn đồi");
    e.addFinalTranscript("Bé leo ngon", "a", { unscored: true });
    for (const turn of ["b", "c", "d"]) {
      const result = e.addFinalTranscript("ngon", turn, { unscored: true });
      expect(result.currentWordId).toBe("w2");
      expect(e.getTrailingMismatch()).toBeNull();
      expect(status(e, "w3")).toBeUndefined();
    }
    e.addFinalTranscript("đồi", "e", { unscored: true });
    expect(status(e, "w2")).toBe("UNCERTAIN");
    expect(status(e, "w3")).toBe("MATCH");
  });
  it("accepts the child's correction, ignores a duplicate and keeps a clear unrelated contrast", () => {
    const e = engineFor("Bé leo ngọn đồi");
    e.addFinalTranscript("Bé leo ngon", "a", { unscored: true });
    e.addFinalTranscript("Bé leo ngon", "a", { unscored: true });
    const end = e.addFinalTranscript("ngọn đồi", "b", { unscored: true });
    expect(end.statusByWordId.get("w2")?.status).toBe("MATCH");
    expect(end.spokenWords.join(" ")).toBe("bé leo ngon ngọn đồi");
    const clear = engineFor("Bé đọc sách");
    clear.addFinalTranscript("Bé đọc xe", "a", { unscored: true });
    expect(clear.finish().statusByWordId.get("w2")?.status).toBe("SUBSTITUTE");
  });
});

describe("alignment hardening: self-correction, restart, jumps", () => {
  it.each(["à", "ơ", "ưm", "ừm", "ờ", "ừ", "ờm", "hmm"])(
    "ignores the hesitation %s before normal reading without inventing a correction",
    (hesitation) => {
      const e = engineFor("Người bạn tốt");
      e.addFinalTranscript(`Người ${hesitation}`);
      expect(e.getTrailingMismatch()).toBeNull();
      const result = e.addFinalTranscript("bạn tốt");
      expect(result.currentWordId).toBeNull();
      expect(result.selfCorrectedSlipWordIds?.size).toBe(0);
      expect(result.spelledOutWordIds?.size).toBe(0);
      expect(status(e, "w1")).toBe("MATCH");
    },
  );

  it("keeps printed interjections but does not call an unrelated insertion a self-correction", () => {
    const e = engineFor("Bà ơi cháu chào bà ạ");
    const result = e.addFinalTranscript("Bà ơi cháu xin chào bà ạ");
    expect(result.currentWordId).toBeNull();
    expect(result.selfCorrectedSlipWordIds?.size).toBe(0);
    expect(status(e, "w3")).toBe("MATCH");
    const printed = engineFor("Mẹ à con đây");
    expect(printed.addFinalTranscript("Mẹ à con đây").currentWordId).toBeNull();
    expect(status(printed, "w1")).toBe("MATCH");
  });

  it("keeps the vowel cue in both preview and final when the child sounds out 'mơ'", () => {
    const e = engineFor("mơ đẹp");
    expect(e.previewAlignment("ơ").spellingInProgress).toBe(true);
    expect(e.addFinalTranscript("ơ").spellingInProgress).toBe(true);
    const result = e.addFinalTranscript("mờ ơ mơ");
    expect(result.spelledOutWordIds?.has("w0")).toBe(true);
    expect(result.selfCorrectedSlipWordIds?.size).toBe(0);
    expect(status(e, "w0")).toBe("MATCH");
  });

  it("upgrades a word the child fixes after moving on, without counting twice", () => {
    const e = engineFor("Mẹ nấu cơm cho cả nhà ăn");
    e.addFinalTranscript("Mẹ nấu cớm cho cơm cho cả nhà ăn");
    const result = e.finish();
    expect(status(e, "w2")).toBe("MATCH");
    expect([...(result.correctedWordIds ?? [])]).toEqual(["w2"]);
    expect(
      [...result.statusByWordId.values()].every((w) => w.status === "MATCH"),
    ).toBe(true);
    expect(result.repeatedItems).toHaveLength(0);
  });

  it("does not upgrade after the capture is finished (first result is kept)", () => {
    const e = engineFor("mèo");
    e.addFinalTranscript("chó");
    e.finish();
    e.addFinalTranscript("mèo");
    expect(status(e, "w0")).toBe("SUBSTITUTE");
  });

  it("replays a restarted sentence without a false substitution", () => {
    const e = engineFor("Bé Lan đi học cùng mẹ");
    e.addFinalTranscript("Bé Lan đi học Bé Lan đi học cùng mẹ");
    const result = e.finish();
    expect([...result.statusByWordId.values()].map((w) => w.status)).toEqual(
      Array(6).fill("MATCH"),
    );
  });

  it("treats a restart after a slip as self-correction, not an error", () => {
    const e = engineFor("Bé Lan đi học cùng mẹ");
    e.addFinalTranscript("Bé Lan đi hộp Bé Lan đi học cùng mẹ");
    expect(e.finish().statusByWordId.get("w3")?.status).toBe("MATCH");
  });

  it("replays a full 9-11 word Vietnamese sentence restart without falsely marking the next sentence red", () => {
    const e = engineFor(
      "Nhà em có một chú mèo tên là Miu Bộ lông của Miu mềm mượt",
    );
    e.addFinalTranscript("Nhà em có một chú em tên là Miu");
    expect(status(e, "w5")).toBe("DELETE");
    // Child notices 'mèo' was missed and restarts the entire 9-word sentence from 'Nhà'
    e.addFinalTranscript("Nhà em có một chú mèo tên là Miu");
    expect(status(e, "w5")).toBe("MATCH");
    // Next sentence start ('Bộ', w9) must remain unread/current, NEVER red!
    expect(status(e, "w9")).toBeUndefined();
    expect(e.getSnapshot().currentWordIndex).toBe(9);
  });

  it("jumps over a skipped line when two words only fit together further ahead", () => {
    const e = engineFor("Trời mưa to Mưa rơi trên mái nhà Mưa tạnh rồi");
    e.addFinalTranscript("Trời mưa to Mưa tạnh rồi");
    const snapshot = e.finish();
    expect(snapshot.statusByWordId.get("w9")?.status).toBe("MATCH");
    expect(snapshot.statusByWordId.get("w10")?.status).toBe("MATCH");
    expect(snapshot.statusByWordId.get("w4")?.status).toBe("DELETE");
  });

  it("keeps duplicate words on their own occurrence when read fluently", () => {
    const e = engineFor("Ba đi làm Ba về nhà Ba ăn cơm");
    e.addFinalTranscript("Ba đi làm Ba về nhà Ba ăn cơm");
    expect(
      [...e.finish().statusByWordId.values()].every(
        (w) => w.status === "MATCH",
      ),
    ).toBe(true);
  });

  it("matches a printed digit with its spoken word in both directions", () => {
    const spoken = engineFor("Mai có 2 quả cam");
    spoken.addFinalTranscript("Mai có hai quả cam");
    expect(spoken.finish().statusByWordId.get("w2")?.status).toBe("MATCH");
    const typed = engineFor("Lan có ba con mèo");
    typed.addFinalTranscript("Lan có 3 con mèo");
    expect(typed.finish().statusByWordId.get("w2")?.status).toBe("MATCH");
    const wrong = engineFor("Lan có 3 con mèo");
    wrong.addFinalTranscript("Lan có bốn con mèo");
    expect(wrong.finish().statusByWordId.get("w2")?.status).toBe("SUBSTITUTE");
  });

  it("composes Unicode: decomposed transcript matches composed book text", () => {
    const e = engineFor("Mẹ ơi");
    e.addFinalTranscript("Mẹ ơi".normalize("NFD"));
    expect(e.finish().statusByWordId.get("w0")?.status).toBe("MATCH");
  });

  it("ignores speech that does not follow the book and does not penalise the child", () => {
    const e = engineFor("Mẹ nấu cơm cho cả nhà ăn");
    const snapshot = e.addFinalTranscript("mẹ ơi nhà mình có khách");
    expect(snapshot.statusByWordId.size).toBe(0);
    expect(snapshot.rejectedSegmentCount).toBe(1);
    expect(snapshot.currentWordIndex).toBe(0);
  });

  it("does not move the preview cursor for off-topic interim speech", () => {
    const e = engineFor("Mẹ nấu cơm cho cả nhà ăn");
    const preview = e.previewAlignment("hôm nay trời mưa to lắm");
    expect(preview.currentWordIndex).toBe(0);
    expect(preview.previewMatchedWordIds.size).toBe(0);
  });

  it("cannot judge one- and two-word segments, so they still score", () => {
    const e = engineFor("Mẹ nấu cơm");
    e.addFinalTranscript("mẹ");
    expect(status(e, "w0")).toBe("MATCH");
  });

  it("keeps the tone distinction through the number/Unicode normalisation", () => {
    const e = engineFor("Bé Lan đi học cùng mẹ");
    e.addFinalTranscript("Bé Lan đi học cung mẹ");
    expect(e.finish().statusByWordId.get("w4")?.status).toBe("SUBSTITUTE");
  });

  it.each([
    "Bé Na ra vườn hái hoa",
    "này Bé Na ra vườn hái hoa",
    "Bé Na này ra vườn hái hoa",
    "Bé Na ừm ra vườn hái hoa",
  ])("keeps a fluent line neutral after %s", (transcript) => {
    const engine = engineFor("Bé Na ra vườn hái hoa");
    expect(engine.addFinalTranscript("").selfCorrectedSlipWordIds?.size).toBe(
      0,
    );

    const result = engine.addFinalTranscript(transcript);
    expect(result.selfCorrectedSlipWordIds?.size).toBe(0);
    expect([...result.statusByWordId.values()].map((w) => w.status)).toEqual(
      Array(6).fill("MATCH"),
    );
  });

  it("keeps phonetic self-correction distinct from repetition and a wrong word", () => {
    const engine = engineFor("Bé Na ra vườn hái hoa");
    const corrected = engine.addFinalTranscript(
      "Bé Na Na ra trường vườn hái hoa",
    );
    expect([...corrected.selfCorrectedSlipWordIds!]).toEqual(["w3"]);
    expect([...corrected.repeatedWordIds]).toEqual(["w1"]);

    engine.reset();
    const wrong = engine.addFinalTranscript("Bé Na ra trường hái hoa");
    expect(wrong.selfCorrectedSlipWordIds?.size).toBe(0);
    expect(wrong.statusByWordId.get("w3")?.status).toBe("SUBSTITUTE");
  });
});

describe("alignment hesitation evidence", () => {
  it.each([
    { page: "Bé Na ra vườn", gap: 2.5, wordId: "w2" },
    { page: "Bé Na ra vườn", gap: 1.8, wordId: null },
    { page: "Bé đọc. Na nghe.", gap: 2.5, wordId: null },
  ])("scores a $gap-second pause in $page", ({ page, gap, wordId }) => {
    const engine = new RealtimeAlignmentEngine(pageWords(page));
    const words = page.replace(/[.!?]/gu, "").split(" ");
    engine.addFinalTranscript(words.join(" "));
    const result = engine.addHesitations(
      words.map((text, index) => {
        const start = index + (index >= 2 ? gap - 0.5 : 0);
        return { text, start, end: start + 0.5 };
      }),
    );
    expect([...result.hesitationWordIds]).toEqual(wordId ? [wordId] : []);
  });
});

describe("EchoGuard", () => {
  it("rejects everything while a sample is playing", () => {
    const guard = new EchoGuard();
    guard.playbackStarted("a", "cho", 1000);
    expect(guard.isPlaying()).toBe(true);
    expect(guard.evaluate({ text: "cho", receivedAt: 1200 }).reason).toBe(
      "playing",
    );
    expect(guard.evaluate({ text: "gì đó", receivedAt: 1500 }).accept).toBe(
      false,
    );
  });

  it("rejects speech that began during playback even if it arrives after the end", () => {
    const guard = new EchoGuard();
    guard.playbackStarted("a", "cho", 1000);
    guard.playbackEnded("a", 1600);
    const verdict = guard.evaluate({
      text: "cho",
      receivedAt: 2000,
      onsetAt: 1200,
    });
    expect(verdict).toMatchObject({
      accept: false,
      reason: "onset-during-playback",
    });
  });

  it("accepts the child's own imitation after tail-overlap window while blocking early reverb overlap", () => {
    const guard = new EchoGuard();
    guard.playbackStarted("a", "cho", 1000);
    guard.playbackEnded("a", 1600);
    // Reverb echo repeating exact TTS text at +400ms (within 800ms tail-overlap window) is blocked
    expect(
      guard.evaluate({ text: "cho", receivedAt: 2200, onsetAt: 2000 }),
    ).toMatchObject({ accept: false, reason: "tail-overlap" });
    // Distinct non-overlapping child speech at +400ms is accepted immediately
    expect(
      guard.evaluate({ text: "mèo", receivedAt: 2200, onsetAt: 2000 }).accept,
    ).toBe(true);
    // Child repeating exact TTS word after 800ms tail-overlap window is accepted
    expect(
      guard.evaluate({ text: "cho", receivedAt: 2800, onsetAt: 2450 }).accept,
    ).toBe(true);
  });

  it("without onset info rejects tail echo that repeats the sample but not other words", () => {
    const guard = new EchoGuard();
    guard.playbackStarted("a", "nấu cơm cho", 1000);
    guard.playbackEnded("a", 2400);
    expect(
      guard.evaluate({ text: "nấu cơm cho", receivedAt: 3000 }).reason,
    ).toBe("tail-overlap");
    expect(guard.evaluate({ text: "cả nhà ăn", receivedAt: 3000 }).accept).toBe(
      true,
    );
    expect(
      guard.evaluate({ text: "nấu cơm cho", receivedAt: 9000 }).accept,
    ).toBe(true);
  });

  it("treats a cancelled sample as ended at the cancel time", () => {
    const guard = new EchoGuard();
    guard.playbackStarted("a", "cho", 1000);
    guard.playbackEnded("a", 1100);
    expect(guard.isPlaying()).toBe(false);
    expect(
      guard.evaluate({ text: "mèo", receivedAt: 5000, onsetAt: 4500 }).accept,
    ).toBe(true);
  });
});

describe("voice intent", () => {
  it.each([
    ["con không biết", "HELP"],
    ["Cô ơi đọc mẫu giúp con", "HELP"],
    ["đọc mẫu giúp con ạ", "HELP"],
    ["đợi con", "WAIT"],
    ["chờ con một chút", "WAIT"],
    ["dừng lại", "STOP"],
    ["con dừng đọc", "STOP"],
    ["đọc tiếp", "RESUME"],
    ["con đọc tiếp", "RESUME"],
  ])("recognises %s as %s", (spoken, type) => {
    expect(parseVoiceIntent(spoken).type).toBe(type);
  });

  it("never finds a command inside a longer sentence", () => {
    expect(
      parseVoiceIntent("hôm nay con đọc tiếp bài thơ về mùa thu").type,
    ).toBe("NONE");
  });

  it("lets the passage win when the phrase is the next book text", () => {
    const result = parseVoiceIntent("dừng lại", {
      upcomingText: "Xe buýt dừng lại ở cổng trường",
    });
    expect(result).toEqual({ type: "NONE", reason: "in-book" });
  });

  it("rejects commands below the confidence floor but accepts unknown confidence", () => {
    expect(parseVoiceIntent("dừng lại", { confidence: 0.3 }).reason).toBe(
      "low-confidence",
    );
    expect(parseVoiceIntent("dừng lại", { confidence: undefined }).type).toBe(
      "STOP",
    );
    expect(parseVoiceIntent("dừng lại", { confidence: 0 }).type).toBe("STOP");
  });
});

describe("word grading", () => {
  it("never marks helped or skipped words as correct", () => {
    expect(gradeWord("MATCH", false)).toBe("CORRECT");
    expect(gradeWord("MATCH", true)).toBe("ASSISTED");
    expect(gradeWord("DELETE", false)).toBe("SKIPPED");
    expect(gradeWord("DELETE", true)).toBe("ASSISTED");
    expect(gradeWord("SUBSTITUTE", true)).toBe("RETRY");
    expect(gradeWord(undefined, false)).toBe("NO_EVIDENCE");
    expect(gradeWord("UNCERTAIN", false)).toBe("NO_EVIDENCE");
    expect(gradeWord("UNCERTAIN", true)).toBe("NO_EVIDENCE");
    expect(needsPractice("CORRECT")).toBe(false);
    expect(needsPractice("NO_EVIDENCE")).toBe(false);
    for (const state of ["RETRY", "SKIPPED", "ASSISTED"] as const) {
      expect(needsPractice(state)).toBe(true);
    }
  });

  it("a word the app gave up on is never green even if it was later matched", () => {
    const words = pageWords("mèo chó");
    const e = engineFor("mèo chó");
    e.addFinalTranscript("mèo chó");
    const graded = gradeWords(
      e.getSnapshot(),
      words,
      new Set(),
      new Set(["w1"]),
    );
    expect(graded.get("w0")).toBe("CORRECT");
    expect(graded.get("w1")).toBe("SKIPPED");
  });
});

describe("ReadingEvidencePipeline", () => {
  const words = pageWords("Mẹ nấu cơm cho cả nhà ăn");
  const scope: CaptureScope = {
    sessionId: "s",
    pageId: "p1",
    revisionId: "r1",
    runId: 1,
  };

  it("grades echo of its own sample as assisted, never correct", () => {
    const p = new ReadingEvidencePipeline(words);
    p.ingestFinal({ text: "Mẹ nấu cơm", receivedAt: 1000 });
    p.playbackStarted("t1", "cho", 2000);
    p.playbackEnded("t1", 2600);
    expect(p.ingestFinal({ text: "cho", receivedAt: 2300 })).toMatchObject({
      kind: "rejected",
      reason: "playing",
    });
    expect(
      p.ingestFinal({ text: "cho", receivedAt: 3000, onsetAt: 2200 }),
    ).toMatchObject({
      kind: "rejected",
      reason: "onset-during-playback",
    });
    p.ingestFinal({ text: "cả nhà ăn", receivedAt: 6000, onsetAt: 5200 });
    p.finish();
    const graded = p.grade();
    expect(graded.get("w3")).toBe("ASSISTED");
    expect(graded.get("w2")).toBe("CORRECT");
    expect(graded.get("w6")).toBe("CORRECT");
  });

  it("drops duplicates, out-of-order and other-page results", () => {
    const p = new ReadingEvidencePipeline(words, { scope });
    expect(
      p.ingestFinal({
        text: "Mẹ nấu",
        receivedAt: 1,
        segmentId: "a",
        seq: 5,
        scope,
      }).kind,
    ).toBe("scored");
    expect(
      p.ingestFinal({
        text: "Mẹ nấu",
        receivedAt: 2,
        segmentId: "a",
        seq: 6,
        scope,
      }),
    ).toMatchObject({ reason: "duplicate-segment" });
    expect(
      p.ingestFinal({
        text: "cơm cho",
        receivedAt: 3,
        segmentId: "b",
        seq: 4,
        scope,
      }),
    ).toMatchObject({ reason: "out-of-order" });
    expect(
      p.ingestFinal({
        text: "cơm cho",
        receivedAt: 4,
        segmentId: "c",
        seq: 7,
        scope: { ...scope, pageId: "p2" },
      }),
    ).toMatchObject({ reason: "stale-scope" });
    expect(
      p.ingestFinal({
        text: "cơm cho",
        receivedAt: 5,
        segmentId: "d",
        seq: 8,
        scope: { ...scope, revisionId: "r2" },
      }),
    ).toMatchObject({ reason: "stale-scope" });
    expect(p.grade().get("w2")).toBe("NO_EVIDENCE");
  });

  it("refuses text that is implausibly fast for the detected speech (provider auto-fill)", () => {
    const p = new ReadingEvidencePipeline(words);
    const outcome = p.ingestFinal({
      text: "Mẹ nấu cơm cho cả nhà ăn",
      receivedAt: 1,
      speechDurationMs: 200,
    });
    expect(outcome).toMatchObject({
      kind: "rejected",
      reason: "implausible-speed",
    });
    expect(p.grade().get("w0")).toBe("NO_EVIDENCE");
  });

  it("refuses results the provider gates marked unusable", () => {
    const p = new ReadingEvidencePipeline(words);
    expect(
      p.ingestFinal({ text: "Mẹ nấu cơm", receivedAt: 1, usable: false }),
    ).toMatchObject({
      reason: "unusable",
    });
  });

  it("routes spoken commands to intents instead of scoring them", () => {
    const p = new ReadingEvidencePipeline(words);
    const outcome = p.ingestFinal({ text: "con không biết", receivedAt: 1 });
    expect(outcome).toEqual({ kind: "intent", intent: { type: "HELP" } });
    expect(p.snapshot().statusByWordId.size).toBe(0);
  });

  it("lets a book sentence win over a command phrase", () => {
    const text = pageWords("Con dừng lại ở cổng");
    const p = new ReadingEvidencePipeline(text);
    expect(
      p.ingestFinal({ text: "Con dừng lại ở cổng", receivedAt: 1 }).kind,
    ).toBe("scored");
  });

  it("resolves which book words a sample covers", () => {
    const p = new ReadingEvidencePipeline(words);
    p.ingestFinal({ text: "Mẹ nấu cơm", receivedAt: 1 });
    expect(p.resolveSampleWords("cho")).toEqual(["w3"]);
    expect(p.resolveSampleWords("cho cả nhà")).toEqual(["w3", "w4", "w5"]);
    expect(p.resolveSampleWords("Đến lượt con đọc nhé")).toEqual([]);
  });
});

describe("reading-core alignment, segmentId idempotency & child voice intents", () => {
  it("handles repeated words ('Mi gọi An. An quay lại gọi Mi') cleanly without duplicating or skipping boundaries", () => {
    const repeatedWords = pageWords("Mi gọi An. An quay lại gọi Mi");
    const engine = new RealtimeAlignmentEngine(repeatedWords);

    const snap1 = engine.addFinalTranscript("Mi gọi An", "seg-1");
    expect(snap1.statusByWordId.get("w0")?.status).toBe("MATCH");
    expect(snap1.statusByWordId.get("w1")?.status).toBe("MATCH");
    expect(snap1.statusByWordId.get("w2")?.status).toBe("MATCH");
    expect(snap1.currentWordId).toBe("w3");

    // Duplicate segmentId must be idempotent and never advance the second "An"
    const dup = engine.addFinalTranscript("Mi gọi An", "seg-1");
    expect(dup.currentWordId).toBe("w3");
    expect(dup.statusByWordId.get("w3")).toBeUndefined();

    const snap2 = engine.addFinalTranscript("An quay lại gọi Mi", "seg-2");
    expect(snap2.statusByWordId.get("w3")?.status).toBe("MATCH");
    expect(snap2.statusByWordId.get("w6")?.status).toBe("MATCH");
    expect(snap2.statusByWordId.get("w7")?.status).toBe("MATCH");
    expect(snap2.currentWordId).toBeNull();
  });

  it("tracks quick self-correction ('bàn… bạn') and keeps off-book speech neutral", () => {
    const targetWords = pageWords("Người bạn tốt");
    const engine = new RealtimeAlignmentEngine(targetWords);
    engine.addFinalTranscript("Người", "s-1");
    const slip = engine.addFinalTranscript("bàn bạn", "s-2");
    expect(slip.statusByWordId.get("w1")?.status).toBe("MATCH");
    expect(slip.selfCorrectedSlipWordIds?.has("w1")).toBe(true);

    // Off-book chatter never marks upcoming word "tốt" wrong
    const offBook = engine.addFinalTranscript(
      "hôm nay trời mưa to quá mẹ ơi",
      "s-3",
    );
    expect(offBook.statusByWordId.get("w2")).toBeUndefined();
    expect(offBook.currentWordId).toBe("w2");
  });

  it("recognizes new Vietnamese child intents and yields when phrases appear in upcoming book dialogue", () => {
    expect(parseVoiceIntent("để con tự đọc").type).toBe("WAIT");
    expect(parseVoiceIntent("cho con tự đọc").type).toBe("WAIT");
    expect(parseVoiceIntent("chờ con một chút").type).toBe("WAIT");
    expect(parseVoiceIntent("chữ này con chưa biết").type).toBe("HELP");
    expect(parseVoiceIntent("từ này con chưa biết").type).toBe("HELP");
    expect(parseVoiceIntent("nghỉ một chút").type).toBe("STOP");
    expect(parseVoiceIntent("tạm nghỉ").type).toBe("STOP");
    expect(parseVoiceIntent("cho con thử thêm").type).toBe("TRY_MORE");

    expect(isWordHelpRequest("chữ này con chưa biết", "nghiêng đầu")).toBe(
      true,
    );
    expect(isWordHelpRequest("từ này con chưa biết", "nghiêng đầu")).toBe(true);

    // Book dialogue precedence
    expect(
      parseVoiceIntent("Dừng lại!", {
        upcomingText: "Dừng lại! Bé mèo kêu to.",
      }),
    ).toEqual({ type: "NONE", reason: "in-book" });
    expect(
      parseVoiceIntent("Đọc lại", {
        upcomingText: "Đọc lại đoạn vừa rồi nhé.",
      }),
    ).toEqual({ type: "NONE", reason: "in-book" });
    expect(
      parseVoiceIntent("nghỉ một chút", {
        upcomingText: "Bạn gấu nghỉ một chút dưới gốc cây.",
      }),
    ).toEqual({ type: "NONE", reason: "in-book" });
  });
});
