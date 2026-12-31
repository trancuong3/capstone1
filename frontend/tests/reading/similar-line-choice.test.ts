import { describe, expect, it } from "vitest";
import {
  RealtimeAlignmentEngine,
  type RealtimeAlignmentSnapshot,
} from "@/lib/reading/realtime-alignment";
import type { ReadingPageWordDTO } from "@/types/reading";

const first = "Sáng nay trời trong và mát";
const start = "Bé Lan đi";
const middle = "Ngoài sân có nắng vàng";

function makePage(
  lines = [first, start + " chợ.", middle, start + " học."],
  legacy = false,
) {
  const words: ReadingPageWordDTO[] = [];
  for (const [line, text] of lines.entries()) {
    for (const token of text.split(" ")) {
      const i = words.length;
      words.push({
        word_id: "id-" + i,
        word_index: 100 + 2 * i,
        text: token,
        bbox: [0, line, 40, 30],
        ...(!legacy ? { line_index: line + 8 } : {}),
      });
    }
  }
  return new RealtimeAlignmentEngine(words);
}

const evidence = (state: RealtimeAlignmentSnapshot) =>
  [...state.statusByWordId.values()]
    .filter((w) => w.status !== "UNCERTAIN")
    .map((w) => [w.wordId, w.status]);
const matched = (...indices: number[]) =>
  indices.map((i) => ["id-" + i, "MATCH"]);

describe("reading similar lines without guessing a location", () => {
  it.each([true, false])(
    "waits at a new line even after a clear preceding sentence (legacy %s)",
    (legacy) => {
      const engine = makePage(
        [first + ".", start + " chợ.", middle + ".", start + " học."],
        legacy,
      );
      const prior = engine.addFinalTranscript(first, "intro");
      const preview = engine.previewAlignment(start);
      expect(preview.previewMatchedWordIds.size).toBe(0);
      expect(preview.currentWordId).toBe(prior.currentWordId);
      const here = engine.addFinalTranscript(start, "shared");
      expect(here.lineChoice?.candidates.map((c) => c.wordId)).toEqual([
        "id-6",
        "id-15",
      ]);
      expect(evidence(here)).toEqual(evidence(prior));
      expect(evidence(engine.finish())).toEqual(evidence(prior));
    },
  );
  it.each([["Bé Lan đi học"], ["Bé", "Lan đi", "học"]])(
    "follows the distinguishing word after an earlier correct line: %s",
    (...parts: string[]) => {
      const engine = makePage();
      engine.addFinalTranscript(first);
      for (const part of parts) engine.addFinalTranscript(part);
      expect(evidence(engine.finish())).toEqual(
        matched(0, 1, 2, 3, 4, 5, 15, 16, 17, 18),
      );
    },
  );
  it("keeps a unique continuation at the cursor inside a line", () => {
    const engine = makePage([
      "Sáng nay Bé Lan đi chợ.",
      start + " học.",
      start + " chơi.",
    ]);
    engine.addFinalTranscript("Sáng nay");
    const here = engine.addFinalTranscript(start);
    expect(here.lineChoice).toBeUndefined();
    expect(evidence(here)).toEqual(matched(0, 1, 2, 3, 4));
  });
  it.each([["full"], ["split"], ["syllables"]])(
    "uses distinctive words after an identical line (%s)",
    (mode) => {
      const line = start + " học";
      const engine = makePage([first, line + ".", middle + ".", line + "."]);
      const chunks =
        mode === "full"
          ? [line + " " + middle]
          : mode === "split"
            ? [line, middle]
            : [line, ...middle.split(" ")];
      for (const text of chunks) engine.addFinalTranscript(text);
      const done = engine.getSnapshot();
      expect(done.rejectedSegmentCount).toBe(0);
      expect(done.currentWordId).toBe("id-15");
      expect(done.lineChoice).toBeUndefined();
      expect(evidence(done)).toEqual(matched(6, 7, 8, 9, 10, 11, 12, 13, 14));
      expect(evidence(engine.finish())).toEqual(evidence(done));
    },
  );
  it.each([["Mưa rơi"], ["Mưa", "rơi"]])(
    "a second take of a short repeated verse cannot choose the longer one %s",
    (...again: string[]) => {
      const engine = makePage(["Mưa rơi.", "Mưa rơi, mưa rơi."]);
      const before = engine.addFinalTranscript("Mưa rơi", "initial");
      expect(before.lineChoice).toBeDefined();
      for (const [i, part] of again.entries())
        engine.addFinalTranscript(part, "again-" + i);
      const after = engine.getSnapshot();
      expect(after.currentWordId).toEqual("id-0");
      expect(evidence(after)).toEqual([]);
      expect(after.lineChoice?.candidates.map((c) => c.wordId)).toEqual([
        "id-0",
        "id-2",
      ]);
      expect(evidence(engine.chooseLine(before.lineChoice!, "id-2"))).toEqual(
        [],
      );
      expect(evidence(engine.finish())).toEqual([]);
    },
  );
  it.each([true, false])(
    "does not rely on an old cursor after a gap in the audio (split %s)",
    (split) => {
      const engine = makePage();
      engine.addFinalTranscript(first);
      engine.markUncertain();
      if (split) {
        const held = engine.addFinalTranscript(start);
        expect(held.lineChoice?.candidates.map((c) => c.wordId)).toEqual([
          "id-6",
          "id-15",
        ]);
        expect(evidence(held)).toEqual(matched(0, 1, 2, 3, 4, 5));
      }
      const resumed = engine.addFinalTranscript(split ? "học" : start + " học");
      expect(evidence(resumed)).toEqual(
        matched(0, 1, 2, 3, 4, 5, 15, 16, 17, 18),
      );
      expect(evidence(engine.finish())).toEqual(evidence(resumed));
    },
  );
  it("can resolve a repeated part of one uninterrupted final", () => {
    const engine = makePage(["Mưa rơi.", "Trời tối.", "Mưa rơi, mưa rơi."]);
    const done = engine.addFinalTranscript("Mưa rơi mưa rơi", "whole");
    expect(evidence(done)).toEqual(matched(4, 5, 6, 7));
  });
  it.each(["Sáng nay bé đang hát.", "Sáng nay có bé hát."])(
    "a single shared word earlier does not choose between two new lines after %s",
    (opening) => {
      const engine = makePage([opening, start + " chợ.", start + " học."]);
      const previous = engine.addFinalTranscript(
        opening.split(" ").slice(0, -1).join(" "),
      );
      expect(previous.currentWordId).toBe("id-4");
      const preview = engine.previewAlignment(start);
      expect(preview.currentWordId).toEqual(previous.currentWordId);
      expect(preview.previewMatchedWordIds.size).toBe(0);
      const waiting = engine.addFinalTranscript(start);
      expect(waiting.currentWordId).toEqual(previous.currentWordId);
      expect(evidence(waiting)).toEqual(evidence(previous));
      expect(waiting.lineChoice?.candidates.map((c) => c.wordId)).toEqual([
        "id-5",
        "id-9",
      ]);
      expect(evidence(engine.addFinalTranscript("học"))).toEqual(
        matched(0, 1, 2, 3, 9, 10, 11, 12),
      );
    },
  );
  it.each([true, false])(
    "a repeated final cannot complete two identical adjacent lines (both complete %s)",
    (whole) => {
      const line = start + " học";
      const engine = makePage([first, line + ".", line + "."]);
      const original = engine.addFinalTranscript(line, "one");
      expect(original.lineChoice).toBeDefined();
      const again = engine.addFinalTranscript(whole ? line : start, "two");
      expect(again.currentWordId).toBe("id-0");
      expect(again.lineChoice?.candidates.map((c) => c.wordId)).toEqual([
        "id-6",
        "id-10",
      ]);
      expect(evidence(again)).toEqual([]);
      expect(
        evidence(engine.chooseLine(original.lineChoice!, "id-10")),
      ).toEqual([]);
      const selected = engine.chooseLine(again.lineChoice!, "id-10");
      expect(evidence(selected)).toEqual(
        whole ? matched(10, 11, 12, 13) : matched(10, 11, 12),
      );
    },
  );
  it("allows a genuine reread of a known line with no competing forward position", () => {
    const engine = makePage();
    const current = engine.addFinalTranscript(first + " " + start + " chợ.");
    const back = engine.addFinalTranscript(start + " chợ.");
    expect(back.lineChoice).toBeUndefined();
    expect(back.currentWordId).toEqual(current.currentWordId);
    expect(evidence(back)).toEqual(evidence(current));
  });
  it.each([["Lan đi học"], ["Lan", "đi học"]])(
    "no penalty on the single-word title before the child's first words %s",
    (...parts: string[]) => {
      const engine = makePage(["Mưa.", "Lan đi học."]);
      for (const part of parts) engine.addFinalTranscript(part);
      expect(evidence(engine.finish())).toEqual(matched(1, 2, 3));
    },
  );
  it.each([false, true])(
    "holds two matching beginnings even on the first printed word (legacy %s)",
    (legacy) => {
      const engine = makePage([start + " chợ.", start + " học."], legacy);
      const preview = engine.previewAlignment(start);
      expect(preview.previewMatchedWordIds.size).toBe(0);
      const waiting = engine.addFinalTranscript(start);
      expect(waiting.currentWordId).toEqual("id-0");
      expect(waiting.lineChoice?.candidates.map((c) => c.wordId)).toEqual([
        "id-0",
        "id-4",
      ]);
      expect(evidence(waiting)).toEqual([]);
      const done = engine.addFinalTranscript("học");
      expect(evidence(done)).toEqual(matched(4, 5, 6, 7));
      expect(evidence(engine.finish())).toEqual(matched(4, 5, 6, 7));
    },
  );
  it("preserves a fluent sequential start which shares just a single syllable", () => {
    const engine = makePage(["Bé Lan đi học.", "Bé Na đi chợ."]);
    const current = engine.addFinalTranscript("Bé");
    expect(current.currentWordId).toBe("id-1");
    expect(evidence(current)).toEqual(matched(0));
  });
  it.each([true, false])(
    "accepts the longer matching line without confusing it for background speech (split %s)",
    (split) => {
      const sentence = start + " học cùng mẹ qua con đường nhỏ";
      const engine = makePage([first, start + " chợ.", middle, sentence + "."]);
      if (split) engine.addFinalTranscript(start);
      const done = engine.addFinalTranscript(
        split ? sentence.slice(start.length) : sentence,
      );
      expect(done.rejectedSegmentCount).toBe(0);
      expect(evidence(done)).toEqual(
        matched(15, 16, 17, 18, 19, 20, 21, 22, 23, 24),
      );
      expect(evidence(engine.finish())).toEqual(evidence(done));
    },
  );
  it.each(["Mưa.", "Nắng đầu hè."])(
    "never previews or charges a skipped title %s",
    (title) => {
      const engine = makePage([title, "Lan đi học."]);
      const preview = engine.previewAlignment("Lan đi");
      const index = title.split(" ").length;
      expect(evidence(preview)).toEqual(matched(index, index + 1));
      expect(evidence(engine.addFinalTranscript("Lan đi"))).toEqual(
        matched(index, index + 1),
      );
      expect(evidence(engine.finish())).toEqual(matched(index, index + 1));
    },
  );
  it("does not convert a real gap in a continuous sentence into a line change", () => {
    const engine = makePage(["Lan hát rất hay."]);
    engine.addFinalTranscript("Lan rất hay");
    expect(evidence(engine.finish())).toEqual([
      ...matched(0),
      ["id-1", "DELETE"],
      ...matched(2, 3),
    ]);
  });
  it.each([false, true])(
    "never charges the next untouched lines after a clean stop or reread (reread %s)",
    (reread) => {
      const engine = makePage();
      engine.addFinalTranscript(first);
      engine.addFinalTranscript(start + " chợ");
      if (reread) engine.addFinalTranscript(start + " chợ");
      const state = engine.finish();
      expect(state.currentWordIndex).toBe(-1);
      expect(
        [...state.statusByWordId.values()].filter(
          (word) => word.wordIndex >= 120 && word.status !== "UNCERTAIN",
        ),
      ).toEqual([]);
    },
  );
  it.each([[start], ["Bé", "Lan đi"], ["Bé Lan", "đi"], ["Bé", "Lan", "đi"]])(
    "holds the confirmed position through interim and split finals starting with %s",
    (...parts: string[]) => {
      const engine = makePage();
      for (const [i, part] of parts.entries()) {
        const preview = engine.previewAlignment(part);
        expect(preview.currentWordId).toBe("id-0");
        expect(preview.previewMatchedWordIds.size).toBe(0);
        const result = engine.addFinalTranscript(part, "s" + i, {
          unscored: true,
        });
        expect(result.currentWordId).toBe("id-0");
        expect(evidence(result)).toEqual([]);
        expect(engine.getTrailingMismatch()).toBeNull();
        expect(engine.addFinalTranscript(part, "s" + i)).toEqual(result);
      }
      const state = engine.getSnapshot();
      expect(
        state.lineChoice?.candidates.map((c) => [c.wordId, c.wordIndex]),
      ).toEqual([
        ["id-6", 112],
        ["id-15", 130],
      ]);
      expect(state.spokenWords).toEqual(["bé", "lan", "đi"]);
      expect(evidence(engine.finish())).toEqual([]);
      expect(engine.getSnapshot().lineChoice).toBeUndefined();
    },
  );
  it.each([
    { parts: [start + " học."], to: 15 },
    { parts: [start, "học"], to: 15 },
    { parts: ["Bé", "Lan đi học"], to: 15 },
    { parts: ["Bé Lan", "đi", "chợ"], to: 6 },
  ])(
    "resolves only the spoken run at $to even across final chunks",
    ({ parts, to }) => {
      const engine = makePage();
      for (const part of parts) engine.addFinalTranscript(part);
      const s = engine.getSnapshot();
      expect(evidence(s)).toEqual(matched(to, to + 1, to + 2, to + 3));
      expect(s.lineChoice).toBeUndefined();
      expect(s.currentWordId).toBe(to === 6 ? "id-10" : null);
      expect(s.spokenWords).toHaveLength(4);
      engine.recordPauseBefore(1, 2.4);
      expect([...engine.getSnapshot().hesitationWordIds]).toEqual([
        "id-" + (to + 1),
      ]);
    },
  );
  it("a choice is bound to a specific turn, page instance and start word", () => {
    const engine = makePage();
    const firstChoice = engine.addFinalTranscript(start).lineChoice!;
    expect(firstChoice).toBeDefined();
    expect(firstChoice.candidates.map((c) => c.text)).toEqual([
      "Bé Lan đi chợ.",
      "Bé Lan đi học.",
    ]);
    expect(firstChoice.candidates[1].before).toContain("vàng");
    const other = makePage();
    const otherChoice = other.addFinalTranscript(start).lineChoice!;
    expect(evidence(other.chooseLine(firstChoice, "id-15"))).toEqual([]);
    expect(evidence(other.chooseLine(otherChoice, "id-16"))).toEqual([]);
    engine.reset();
    const current = engine.addFinalTranscript(start).lineChoice!;
    expect(evidence(engine.chooseLine(firstChoice, "id-6"))).toEqual([]);
    const s = engine.chooseLine(current, "id-15");
    expect(evidence(s)).toEqual(matched(15, 16, 17));
    expect(s.currentWordId).toBe("id-18");
    expect(s.lineChoice).toBeUndefined();
    expect(s.spokenWords).toEqual(["bé", "lan", "đi"]);
    expect(engine.chooseLine(current, "id-6")).toEqual(s);
    expect(evidence(engine.addFinalTranscript("học"))).toEqual(
      matched(15, 16, 17, 18),
    );
  });
  it("does not charge unread words on exit, including the rest of a chosen line", () => {
    const engine = makePage();
    const choice = engine.addFinalTranscript(start).lineChoice!;
    engine.chooseLine(choice, "id-6");
    const settled = engine.finish();
    expect(evidence(settled)).toEqual(matched(6, 7, 8));
    expect(settled.currentWordId).toBeNull();
    expect(settled.currentWordIndex).toBe(-1);
  });
  it("keeps an unstarted page ungraded when a television is the only final", () => {
    const engine = makePage();
    engine.addFinalTranscript("Xin mời quảng cáo kem giặt");
    const settled = engine.finish();
    expect(evidence(settled)).toEqual([]);
    expect(settled.currentWordIndex).toBe(-1);
  });
  it("does not grade the opening of a page when recognition starts on a later, unique line", () => {
    const engine = makePage();
    engine.addFinalTranscript(middle);
    expect(evidence(engine.finish())).toEqual(matched(10, 11, 12, 13, 14));
  });
  it("does not fill in a word that was never heard between two competing prefixes", () => {
    const engine = makePage();
    engine.addFinalTranscript(start);
    const s = engine.addFinalTranscript("vườn");
    expect(s.lineChoice).toBeDefined();
    expect(evidence(s)).toEqual([]);
    const chosen = engine.chooseLine(s.lineChoice!, "id-15");
    expect(evidence(chosen)).toEqual(matched(15, 16, 17));
    expect(chosen.currentWordId).toBe("id-18");
  });
  it("keeps an identical line ambiguous with distinguishing context and drops it on return to the cursor", () => {
    const engine = makePage([first, start + " học.", middle, start + " học."]);
    const s = engine.addFinalTranscript(start + " học");
    expect(s.lineChoice?.candidates[0].before).toContain("mát");
    expect(s.lineChoice?.candidates[1].before).toContain("vàng");
    expect(evidence(s)).toEqual([]);
    const back = engine.addFinalTranscript("Sáng nay trời");
    expect(back.lineChoice).toBeUndefined();
    expect(evidence(back)).toEqual(matched(0, 1, 2));
    expect(engine.chooseLine(s.lineChoice!, "id-6")).toEqual(back);
  });
  it("only a confirmed continuation can disambiguate, never a preview or a TV segment", () => {
    const engine = makePage();
    const initial = engine.addFinalTranscript(start);
    expect(initial.lineChoice).toBeDefined();
    engine.previewAlignment("học");
    expect(engine.getSnapshot()).toEqual(initial);
    const tv = engine.addFinalTranscript("Xin mời quảng cáo kem giặt");
    expect(tv.rejectedSegmentCount).toBe(1);
    expect(tv.lineChoice).toBe(initial.lineChoice);
    expect(evidence(tv)).toEqual([]);
    const clear = engine.addFinalTranscript("học");
    expect(evidence(clear)).toEqual(matched(15, 16, 17, 18));
  });
  it("does not offer a choice for a single weak sound or confuse the correct current line", () => {
    const engine = makePage();
    expect(engine.addFinalTranscript("Bé").lineChoice).toBeUndefined();
    expect(evidence(engine.finish())).toEqual([]);
    engine.reset();
    engine.addFinalTranscript(first);
    const s = engine.addFinalTranscript(start + " chợ");
    expect(s.lineChoice).toBeUndefined();
    expect(evidence(s)).toEqual(matched(0, 1, 2, 3, 4, 5, 6, 7, 8, 9));
  });
  it("uses sentence boundaries when old revisions omit line metadata", () => {
    const engine = makePage(
      [first + ".", start + " chợ.", middle + ".", start + " học."],
      true,
    );
    expect(
      engine.addFinalTranscript(start).lineChoice?.candidates,
    ).toHaveLength(2);
    expect(evidence(engine.addFinalTranscript("học"))).toEqual(
      matched(15, 16, 17, 18),
    );
  });
  it("does not turn a changed profile, parent turn or inconclusive take into a late manual selection", () => {
    for (const action of ["parent", "unclear", "finish"]) {
      const engine = makePage();
      const choice = engine.addFinalTranscript(start).lineChoice!;
      expect(choice).toBeDefined();
      if (action === "parent") engine.advanceParentTurnWords(["id-0"]);
      if (action === "unclear") engine.markUncertain();
      if (action === "finish") engine.finish();
      const state = engine.getSnapshot();
      expect(state.lineChoice).toBeUndefined();
      expect(engine.chooseLine(choice, "id-15")).toEqual(state);
    }
  });
});
