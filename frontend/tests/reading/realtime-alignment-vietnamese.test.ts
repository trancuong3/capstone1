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
