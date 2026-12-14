import { describe, expect, it } from "vitest";
import { LiveSingingAttempt } from "@/lib/karaoke/live-singing-score";
import { CaptureWindows } from "@/lib/karaoke/recognition-capture";
import type { KaraokeLyrics } from "@/types/karaoke";

const lyrics: KaraokeLyrics = {
  format_version: 2,
  lines: [
    {
      id: "line",
      text: "bé hát vui",
      start_ms: 1000,
      end_ms: 3400,
      syllables: ["bé", "hát", "vui"].map((text, i) => ({
        id: `s${i}`,
        text,
        start_ms: 1000 + i * 800,
        end_ms: 1800 + i * 800,
      })),
    },
  ],
};
const twoLines: KaraokeLyrics = {
  format_version: 1,
  lines: [
    { id: "a", text: "bé hát vui", start_ms: 0, end_ms: 3000 },
    { id: "b", text: "đàn chim bay", start_ms: 3000, end_ms: 6000 },
  ],
};
const states = (a: LiveSingingAttempt) =>
  a.result().lineScores.flatMap((line) => line.words.map((w) => w.state));

function timedCapture() {
  let time = 1000;
  const attempt = new LiveSingingAttempt(lyrics);
  const windows = new CaptureWindows(() => time, true);
  attempt.beginCapture(windows.captureId);
  const results: { isFinal: true; 0: { transcript: string } }[] = [];
  return {
    attempt,
    sing(end: number, transcript: string) {
      windows.speechStart();
      time = end;
      windows.speechEnd();
      results.push({ isFinal: true, 0: { transcript } });
      windows.consume({ resultIndex: results.length - 1, results }, attempt);
    },
  };
}

describe("time-located lyric substitutions", () => {
  it("only counts quiet from verified time ranges, including a complete line and an early stop", () => {
    for (const basis of [undefined, "line", "estimated"] as const) {
      const attempt = new LiveSingingAttempt({
        ...lyrics,
        lines: [{ ...lyrics.lines[0], timing_basis: basis }],
      });
      for (let t = 1000; t < 1800; t += 100)
        attempt.observeAudio(t, t + 100, "quiet");
      attempt.settleThrough(1800);
      expect(states(attempt)).toEqual([
        basis ? "unknown" : "omitted",
        "unknown",
        "unknown",
      ]);
      for (let t = 1800; t < 3400; t += 100)
        attempt.observeAudio(t, t + 100, "quiet");
      attempt.settleThrough(3400);
      expect(states(attempt)).toEqual(
        Array(3).fill(basis === "estimated" ? "unknown" : "omitted"),
      );
    }
  });
  it("uses surrounding words to identify a substitution on a line with estimated timing", () => {
    const attempt = new LiveSingingAttempt({
      ...lyrics,
      lines: [{ ...lyrics.lines[0], timing_basis: "estimated" }],
    });
    attempt.accept("bé hất vui", 1050, 3350);
    expect(states(attempt)).toEqual(["matched", "different", "matched"]);
  });
  it("counts an isolated wrong word instead of letting the lag window absorb it", () => {
    const a = new LiveSingingAttempt(lyrics);
    a.accept("nói", 1850, 2550);
    expect(states(a)).toEqual(["unknown", "different", "unknown"]);
  });
  it("counts a complete wrong phrase whose speech boundaries fall just inside the lyric", () => {
    const a = new LiveSingingAttempt(lyrics);
    a.accept("mèo nói thôi", 1050, 3350);
    expect(states(a)).toEqual(["different", "different", "different"]);
  });
  it("counts substitutions on both sides of a line break in a complete final", () => {
    const a = new LiveSingingAttempt(twoLines);
    a.accept("mèo hát buồn trăng chim bay", 50, 5950);
    expect(
      a.result().lineScores.map((line) => line.words.map((w) => w.state)),
    ).toEqual([
      ["different", "matched", "different"],
      ["different", "matched", "matched"],
    ]);
    expect(a.result()).toMatchObject({
      evaluatedWords: 6,
      overallAccuracy: 50,
    });
  });
  it("counts a timed pair of substitutions between anchors despite an extra word elsewhere", () => {
    const a = new LiveSingingAttempt(twoLines);
    a.accept("ừ bé hát buồn trăng chim bay", 50, 5950);
    expect(states(a)).toEqual([
      "matched",
      "matched",
      "different",
      "different",
      "matched",
      "matched",
    ]);
  });
  it.each([
    ["ừ bé hát buồn trăng chim bay", 1000, 4500],
    ["bé hát buồn chim bay", 50, 5950],
    ["bé hát chim bay", 50, 5950],
  ] as const)(
    "leaves a clipped or unequal gap across lines unassessed for %s",
    (text, from, to) => {
      const a = new LiveSingingAttempt(twoLines);
      a.accept(text, from, to);
      expect(states(a).slice(2, 4)).toEqual(["unknown", "unknown"]);
    },
  );
  it("does not discard a whole run of incorrect lyrics across consecutive lines", () => {
    const a = new LiveSingingAttempt({
      format_version: 1,
      lines: [
        { id: "a", text: "bé hát", start_ms: 0, end_ms: 1500 },
        { id: "b", text: "thật vui", start_ms: 1500, end_ms: 3000 },
      ],
    });
    a.accept("cá bơi dưới nước", 0, 3000);
    expect(states(a)).toEqual([
      "different",
      "different",
      "different",
      "different",
    ]);
  });
  it("preserves Vietnamese tone differences", () => {
    const a = new LiveSingingAttempt(lyrics);
    a.accept("bé hất vui", 1050, 3350);
    expect(states(a)).toEqual(["matched", "different", "matched"]);
  });
  it("does not force an incomplete or inserted utterance into wrong-word labels", () => {
    for (const [text, from, to] of [
      ["mèo nói thôi", 1400, 2300],
      ["bé rất hát vui", 1050, 3350],
    ] as const) {
      const a = new LiveSingingAttempt(lyrics);
      a.accept(text, from, to);
      expect(states(a)).not.toContain("different");
    }
  });
  it("retains wrong-word evidence through real capture consumption and final revisions", () => {
    let time = 0;
    const a = new LiveSingingAttempt(lyrics);
    const windows = new CaptureWindows(() => time, true);
    a.beginCapture(windows.captureId);
    time = 1850;
    windows.speechStart();
    time = 2550;
    windows.speechEnd();
    windows.consume(
      {
        resultIndex: 0,
        results: [
          { isFinal: true, 0: { transcript: "nói", confidence: 0.95 } },
        ],
      },
      a,
    );
    a.closeCapture();
    expect(states(a)).toEqual(["unknown", "different", "unknown"]);
  });
  it("keeps previous timed mistakes when the next final covers only a fragment", () => {
    const { attempt, sing } = timedCapture();
    sing(1800, "mèo");
    sing(2600, "nói");
    expect(states(attempt)).toEqual(["different", "different", "unknown"]);
    sing(2700, "thôi");
    expect(states(attempt)).toEqual(["different", "different", "unknown"]);
  });
  it.each([0, 50])(
    "does not move later finals back onto scored notes when boundaries are %i ms early",
    (early) => {
      const { attempt, sing } = timedCapture();
      sing(1800 - early, "mèo");
      sing(2600 - early, "bé");
      sing(3400 - early, "hát");
      expect(states(attempt)).toEqual(["different", "different", "different"]);
    },
  );
  it("counts repeated spoken words at their own positions on a timed line", () => {
    const attempt = new LiveSingingAttempt({
      format_version: 1,
      lines: [
        {
          id: "a",
          text: "Bà ơi bà, cháu yêu bà lắm",
          start_ms: 0,
          end_ms: 5000,
        },
      ],
    });
    attempt.accept("bà bà bà bà bà bà bà", 50, 4950);
    expect(states(attempt)).toEqual([
      "matched",
      "different",
      "matched",
      "different",
      "different",
      "matched",
      "different",
    ]);
    expect(attempt.result()).toMatchObject({
      evaluatedWords: 7,
      overallAccuracy: 43,
    });
  });
  it("keeps shifted matches when only one final covers the entire phrase", () => {
    const attempt = new LiveSingingAttempt(lyrics);
    attempt.accept("mèo bé hát", 1000, 3400);
    expect(states(attempt)).toEqual(["matched", "matched", "unknown"]);
  });
  it("does not guess which repeated lyric was substituted without individual timing", () => {
    const attempt = new LiveSingingAttempt({
      format_version: 1,
      lines: [{ id: "a", text: "bé bé vui", start_ms: 0, end_ms: 3000 }],
    });
    attempt.accept("bé nói vui", 0, 3000);
    expect(states(attempt)).toEqual(["unknown", "unknown", "matched"]);
  });
});
