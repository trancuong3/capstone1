import { describe, expect, it } from "vitest";
import {
  normalizeRealtimeWord,
  RealtimeAlignmentEngine,
} from "@/lib/reading/realtime-alignment";
import type { ReadingPageWordDTO } from "@/types/reading";

function words(...tokens: string[]): ReadingPageWordDTO[] {
  return tokens.map((text, index) => ({
    word_id: `word-${index + 1}`,
    word_index: index,
    text,
    bbox: [0.1 + index * 0.1, 0.2, 0.08, 0.04] as [
      number,
      number,
      number,
      number,
    ],
    line_index: 0,
  }));
}

describe("RealtimeAlignmentEngine Vietnamese token identity", () => {
  it.each(["Ở lớp Một, cô giáo Hươu Sao", "Bà ân cần hỏi", "Gió êm đềm thổi"])(
    "keeps printed words that also sound like spelling cues in %s",
    (text) => {
      const printed = text.split(" ");
      const engine = new RealtimeAlignmentEngine(words(...printed));
      engine.addFinalTranscript(text);
      const snapshot = engine.finish();
      expect(
        printed.map(
          (_, i) => snapshot.statusByWordId.get(`word-${i + 1}`)?.status,
        ),
      ).toEqual(printed.map(() => "MATCH"));
      expect(snapshot.spelledOutWordIds?.size).toBe(0);
    },
  );

  it("does not award credit for an omitted phrase before a fluent match", () => {
    const engine = new RealtimeAlignmentEngine(
      words("Ở", "lớp", "Một,", "cô", "giáo", "Hươu", "Sao"),
    );
    engine.addFinalTranscript("Một, cô giáo Hươu Sao");
    const snapshot = engine.finish();
    expect(snapshot.statusByWordId.get("word-1")?.status).not.toBe("MATCH");
    expect(snapshot.statusByWordId.get("word-2")?.status).not.toBe("MATCH");
    expect(snapshot.statusByWordId.get("word-3")?.status).toBe("MATCH");
  });

  it("preserves all six tones and distinguishes d from đ", () => {
    const tones = ["ma", "má", "mà", "mả", "mã", "mạ"];
    expect(new Set(tones.map(normalizeRealtimeWord)).size).toBe(tones.length);
    expect(normalizeRealtimeWord("đi")).not.toBe(normalizeRealtimeWord("di"));
    expect(normalizeRealtimeWord("cá")).not.toBe(normalizeRealtimeWord("ca"));
  });

  it("matches decomposed Vietnamese text without losing accents", () => {
    const engine = new RealtimeAlignmentEngine(words("chú", "mèo"));
    const snapshot = engine.addFinalTranscript("CHÚ MÈO!".normalize("NFD"));
    expect(snapshot.statusByWordId.get("word-1")?.status).toBe("MATCH");
    expect(snapshot.statusByWordId.get("word-2")?.status).toBe("MATCH");
  });
});
