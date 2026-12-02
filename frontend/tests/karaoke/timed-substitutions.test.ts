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
const states = (a: LiveSingingAttempt) =>
  a.result().lineScores[0].words.map((w) => w.state);

describe("time-located lyric substitutions", () => {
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
});
