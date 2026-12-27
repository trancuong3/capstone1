import { describe, it, expect, vi } from "vitest";
import { transcribeKaraokeSamples } from "@/lib/karaoke/local-lyrics";
import { timingIssues } from "@/lib/karaoke/lyrics-timeline";
import { syllableIssues } from "@/lib/karaoke/syllable-timing";
import { importLyrics } from "@/lib/karaoke/lyrics-import";

const sr = 16_000;
const synthetic = (seconds: number) =>
  Float32Array.from(
    { length: seconds * sr },
    (_, i) => Math.sin(i * 0.09) * 0.2,
  );
const words = {
  text: "bé vui bé vui",
  decodeMs: 100,
  timedTokens: [
    { text: " B", startMs: 200, logProbability: -0.1 },
    { text: "É", startMs: 240, logProbability: -0.02 },
    { text: " VUI", startMs: 510, logProbability: -0.01 },
    { text: " BÉ", startMs: 2050, logProbability: -0.03 },
    { text: " VUI", startMs: 2400, logProbability: -0.05 },
  ],
};
function options(extra = {}) {
  return { signal: new AbortController().signal, durationMs: 3000, ...extra };
}
describe("On-device karaoke lyrics", () => {
  it.each([" ", "▁"])(
    "respects standalone word separator %j between subword pieces",
    async (separator) => {
      const raw = structuredClone(words);
      raw.timedTokens.splice(
        2,
        1,
        { text: separator, startMs: 440, logProbability: -0.01 },
        { text: "VU", startMs: 510, logProbability: -0.1 },
        { text: "I", startMs: 570, logProbability: -0.1 },
      );
      const result = await transcribeKaraokeSamples(
        synthetic(3),
        vi.fn().mockResolvedValue(raw),
        options(),
      );
      expect(result?.lines[0].text).toBe("Bé vui");
      expect(result?.lines[0].syllables?.[1].start_ms).toBe(510);
      expect(result?.lines[0].syllables?.[0].end_ms).toBe(510);
    },
  );
  it.each(["whole", "continuation"])(
    "keeps complete words before a padded %s at the cut and flags their last line",
    async (kind) => {
      const output = structuredClone(words);
      output.text += " mèo";
      if (kind === "whole")
        output.timedTokens.push({
          text: " MÈO",
          startMs: 3008,
          logProbability: -1.5,
        });
      else
        output.timedTokens.push(
          { text: " M", startMs: 2980, logProbability: -0.05 },
          { text: "ÈO", startMs: 3080, logProbability: -0.05 },
        );
      const onReviewLines = vi.fn();
      const result = await transcribeKaraokeSamples(
        synthetic(3),
        vi.fn().mockResolvedValue(output),
        options({ onReviewLines }),
      );
      expect(result?.lines.map((l) => l.text)).toEqual(["Bé vui", "Bé vui"]);
      expect(onReviewLines).toHaveBeenCalledWith([result!.lines[1].id]);
      expect(timingIssues(result!.lines, 3000)).toEqual([]);
      expect(syllableIssues(result!.lines, 3000)).toEqual([]);
    },
  );

  it("never salvages several out-of-range words or turns a clipped fragment into a supplied match", async () => {
    const output = structuredClone(words);
    output.text += " nữa";
    output.timedTokens.push({
      text: " NỮA",
      startMs: 3080,
      logProbability: -0.2,
    });
    const supplied = importLyrics("Bé vui\nBé vui", "txt", 3000).lyrics;
    expect(
      await transcribeKaraokeSamples(
        synthetic(3),
        vi.fn().mockResolvedValue(output),
        options({ supplied }),
      ),
    ).toBeNull();
    output.text += " thôi";
    output.timedTokens.push({
      text: " THÔI",
      startMs: 3100,
      logProbability: -0.2,
    });
    expect(
      await transcribeKaraokeSamples(
        synthetic(3),
        vi.fn().mockResolvedValue(output),
        options(),
      ),
    ).toBeNull();
  });

  it.each(["same", "different", "shifted", "weak", "error"])(
    "uses adjacent audio to confirm a weak phrase only when words and positions agree (%s)",
    async (outcome) => {
      const samples = synthetic(13);
      const onReviewLines = vi.fn();
      const progress = vi.fn();
      let boundary = 0;
      const part = (label: string, offset: number, score: number) =>
        label.split(" ").map((text, i) => ({
          text: " " + text,
          startMs: offset + 200 + i * 500,
          logProbability: score,
        }));
      const transcribe = vi.fn(async (buf: Float32Array) => {
        let timedTokens;
        if (buf.length === samples.length) {
          if (outcome === "error") throw Error("unavailable second pass");
          timedTokens = [
            ...part(
              outcome === "different" ? "Bé hát" : "Bé vui",
              outcome === "shifted" ? 500 : 0,
              outcome === "weak" ? -1.5 : -0.1,
            ),
            ...part("Mẹ cười", boundary, -0.1),
          ];
        } else if (!buf.byteOffset) {
          boundary = buf.length / 16;
          timedTokens = part("Bé vui", 0, -1);
        } else timedTokens = part("Mẹ cười", 0, -0.1);
        return {
          timedTokens,
          text: timedTokens
            .map((t) => t.text)
            .join("")
            .trim(),
          decodeMs: 20,
        };
      });
      const result = await transcribeKaraokeSamples(
        samples,
        transcribe,
        options({ durationMs: 13000, onReviewLines, onProgress: progress }),
      );
      expect(transcribe).toHaveBeenCalledTimes(3);
      expect(result?.lines.map((l) => l.text)).toEqual(
        outcome === "same" ? ["Bé vui", "Mẹ cười"] : ["Mẹ cười"],
      );
      expect(progress.mock.calls.flat()).toEqual([50, 100]);
      if (outcome === "same")
        expect(onReviewLines).toHaveBeenCalledWith([result!.lines[0].id]);
      expect(timingIssues(result!.lines, 13000)).toEqual([]);
    },
  );
  it("directs a reviewer to a weak word piece without exposing scores or changing the draft", async () => {
    const onReviewLines = vi.fn();
    const weak = structuredClone(words);
    weak.timedTokens[1].logProbability = -1.8;
    const result = await transcribeKaraokeSamples(
      synthetic(3),
      vi.fn().mockResolvedValue(weak),
      options({ onReviewLines }),
    );
    expect(result?.lines).toHaveLength(2);
    expect(onReviewLines).toHaveBeenCalledExactlyOnceWith([
      result!.lines[0].id,
    ]);
    expect(JSON.stringify(result)).not.toContain("logProbability");
    const malformed = { ...weak, text: "không khớp" };
    expect(
      await transcribeKaraokeSamples(
        synthetic(3),
        vi.fn().mockResolvedValue(malformed),
        options({ onReviewLines }),
      ),
    ).toBeNull();
    expect(onReviewLines).toHaveBeenCalledTimes(1);
  });
  it("joins Vietnamese word pieces, separates a pause, bounds word times, marks estimates and keeps repeated verses", async () => {
    const transcribe = vi.fn().mockResolvedValue(words);
    const result = await transcribeKaraokeSamples(
      synthetic(3),
      transcribe,
      options(),
    );
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(transcribe.mock.calls[0][1]).toMatchObject({
      includeTokenTimings: true,
    });
    expect(result?.format_version).toBe(2);
    expect(
      result?.lines.map((l) => [l.text, l.start_ms, l.timing_basis]),
    ).toEqual([
      ["Bé vui", 200, "estimated"],
      ["Bé vui", 2050, "estimated"],
    ]);
    expect(result?.lines[0].syllables?.map((u) => u.start_ms)).toEqual([
      200, 510,
    ]);
    expect(timingIssues(result!.lines, 3000)).toEqual([]);
    expect(syllableIssues(result!.lines, 3000)).toEqual([]);
  });
  it("aligns matching supplied text verbatim but never replaces differing words or LRC", async () => {
    const transcribe = vi.fn().mockResolvedValue(words);
    const supplied = importLyrics("Bé vui!\nBÉ vui.", "txt", 3000).lyrics;
    const matched = await transcribeKaraokeSamples(
      synthetic(3),
      transcribe,
      options({ supplied }),
    );
    expect(matched?.lines.map((l) => [l.id, l.text])).toEqual(
      supplied.lines.map((l) => [l.id, l.text]),
    );
    expect(matched?.lines[1].start_ms).toBe(2050);
    const mismatch = importLyrics("Be vui\nBé vui", "txt", 3000).lyrics;
    expect(
      await transcribeKaraokeSamples(
        synthetic(3),
        transcribe,
        options({ supplied: mismatch }),
      ),
    ).toBeNull();
    const timed = importLyrics("[00:00.40]Bé vui", "lrc", 3000).lyrics;
    expect(
      await transcribeKaraokeSamples(
        synthetic(3),
        transcribe,
        options({ supplied: timed }),
      ),
    ).toBeNull();
    expect(transcribe).toHaveBeenCalledTimes(2);
  });
  it("decodes bounded sections with real offsets and reports progress without sending expected words", async () => {
    const samples = new Float32Array(13 * sr);
    samples.set(synthetic(3), sr);
    samples.set(synthetic(3), 9 * sr);
    const transcribe = vi.fn().mockResolvedValue(words);
    const onProgress = vi.fn();
    const result = await transcribeKaraokeSamples(
      samples,
      transcribe,
      options({ durationMs: 13000, onProgress }),
    );
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(result?.lines[2].start_ms).toBeGreaterThanOrEqual(9000);
    expect(onProgress).toHaveBeenLastCalledWith(100);
    expect(transcribe.mock.calls[0][1]).not.toHaveProperty("text");
    expect(timingIssues(result!.lines, 13000)).toEqual([]);
    expect(syllableIssues(result!.lines, 13000)).toEqual([]);
  });
  it("declines silence, implausible durations, advertising, uncertain output and missing timing", async () => {
    const transcribe = vi.fn();
    expect(
      await transcribeKaraokeSamples(
        new Float32Array(3 * sr),
        transcribe,
        options(),
      ),
    ).toBeNull();
    expect(
      await transcribeKaraokeSamples(
        synthetic(3),
        transcribe,
        options({ durationMs: 999999 }),
      ),
    ).toBeNull();
    expect(
      await transcribeKaraokeSamples(
        synthetic(3),
        transcribe,
        options({ durationMs: 180000 }),
      ),
    ).toBeNull();
    expect(transcribe).not.toHaveBeenCalled();
    for (const output of [
      { text: "bé vui", decodeMs: 1 },
      {
        ...words,
        text: "hãy đăng ký kênh",
        timedTokens: [" HÃY", " ĐĂNG", " KÝ", " KÊNH"].map((text, i) => ({
          text,
          startMs: 200 * i,
          logProbability: -0.01,
        })),
      },
      {
        ...words,
        timedTokens: words.timedTokens.map((t) => ({
          ...t,
          logProbability: -2,
        })),
      },
      {
        ...words,
        timedTokens: words.timedTokens.map((t) => ({ ...t, startMs: 3500 })),
      },
    ]) {
      transcribe.mockResolvedValueOnce(output);
      expect(
        await transcribeKaraokeSamples(synthetic(3), transcribe, options()),
      ).toBeNull();
    }
  });
  it("keeps a quiet instrumental lead-in out of the first onset without dropping quieter words mid-phrase", async () => {
    const samples = synthetic(5);
    for (let i = 0; i < sr * 2; i++) samples[i] *= 0.08;
    for (let i = sr * 3; i < sr * 3.25; i++) samples[i] *= 0.06;
    const result = await transcribeKaraokeSamples(
      samples,
      vi.fn().mockResolvedValue(words),
      options({ durationMs: 5000 }),
    );
    expect(result?.lines[0].start_ms).toBeGreaterThanOrEqual(1900);
    expect(result?.lines[0].start_ms).toBeLessThanOrEqual(2200);
    expect(result?.lines.at(-1)?.text).toBe("Bé vui");
  });
  it("does not leave a single word on a new line at the end of an uninterrupted phrase", async () => {
    const tokens = "một hai ba bốn năm sáu bảy tám chín".split(" ");
    const transcribe = vi.fn().mockResolvedValue({
      text: tokens.join(" "),
      decodeMs: 1,
      timedTokens: tokens.map((text, i) => ({
        text: " " + text,
        startMs: i * 280,
        logProbability: -0.05,
      })),
    });
    const result = await transcribeKaraokeSamples(
      synthetic(3),
      transcribe,
      options(),
    );
    expect(
      result?.lines.flatMap((line) => line.text.toLowerCase().split(" ")),
    ).toEqual(tokens);
    expect(result?.lines.every((line) => line.syllables!.length >= 2)).toBe(
      true,
    );
  });
  it("balances both verses around a pause, including a single trailing word in the first verse", async () => {
    const body = "một hai ba bốn năm sáu bảy tám chín";
    const text = body + " " + body;
    const transcribe = vi.fn().mockResolvedValue({
      text,
      decodeMs: 1,
      timedTokens: text.split(" ").map((word, i) => ({
        text: " " + word,
        startMs: (i % 9) * 280 + (i >= 9 ? 5000 : 0),
        logProbability: -0.05,
      })),
    });
    const result = await transcribeKaraokeSamples(
      synthetic(8),
      transcribe,
      options({ durationMs: 8000 }),
    );
    expect(result?.lines.every((line) => line.syllables!.length >= 2)).toBe(
      true,
    );
    expect(
      result?.lines
        .slice(0, 2)
        .map((l) => l.text.toLowerCase())
        .join(" "),
    ).toEqual(body);
    expect(result?.lines[2].start_ms).toEqual(5000);
  });
  it("rejects isolated speech in a long track instead of treating an intro as complete lyrics", async () => {
    const samples = new Float32Array(90 * sr);
    samples.set(synthetic(3), sr);
    const transcribe = vi.fn().mockResolvedValue(words);
    const result = await transcribeKaraokeSamples(
      samples,
      transcribe,
      options({ durationMs: 90000 }),
    );
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(result).toBeNull();
  });
  it("does not auto-fill a noisy song from a single apparent phrase surrounded by rejected vocals", async () => {
    const samples = new Float32Array(26 * sr);
    for (const start of [1, 7, 13, 19]) samples.set(synthetic(3), start * sr);
    const doubtful = {
      ...words,
      timedTokens: words.timedTokens.map((token) => ({
        ...token,
        logProbability: -1.2,
      })),
    };
    const transcribe = vi
      .fn()
      .mockResolvedValueOnce(words)
      .mockResolvedValue(doubtful);
    expect(
      await transcribeKaraokeSamples(
        samples,
        transcribe,
        options({ durationMs: 26000 }),
      ),
    ).toBeNull();
    expect(transcribe).toHaveBeenCalledTimes(4);
  });
  it("drops a result returned after the admin left or canceled", async () => {
    const c = new AbortController();
    const transcribe = vi.fn(async () => {
      c.abort();
      return words;
    });
    await expect(
      transcribeKaraokeSamples(
        synthetic(3),
        transcribe,
        options({ signal: c.signal }),
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
