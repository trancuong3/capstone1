import { afterEach, describe, expect, it, vi } from "vitest";
import { PlaybackEchoReference } from "@/lib/reading/playback-echo-reference";

function syllable(hz: number, samples = 8_000): Float32Array {
  let phase = 0;
  return Float32Array.from({ length: samples }, (_, i) => {
    const pos = i / samples;
    phase += (2 * Math.PI * (hz + 75 * pos ** 2)) / 16_000;
    return (
      Math.sin(Math.PI * pos) *
      (0.27 * Math.sin(phase) +
        0.08 * Math.sin(3 * phase + 0.4) +
        0.03 * Math.sin(7 * phase))
    );
  });
}

function capture(ref: Float32Array, delay = 2_117, gain = 0.09) {
  const mic = new Float32Array(delay + ref.length + 2_003);
  for (let i = 0; i < ref.length; i++) mic[delay + i] = gain * ref[i];
  return mic;
}

const blob = new Blob(["test reference"], { type: "audio/wav" });
afterEach(() => vi.useRealTimers());

describe("recent short playback copied into the microphone", () => {
  it.each([0, 301, 2_117, 8_662, 24_003])(
    "recognizes a gain-scaled copy after %i samples",
    async (delay) => {
      const word = syllable(189);
      const ref = new PlaybackEchoReference();
      await ref.remember(blob, async () => word);
      expect(ref.matches(capture(word, delay))).toBe(true);
      ref.clear();
    },
  );

  it("keeps a different reading, overlapping speech, a trailing soft word, silence and clicks", async () => {
    const word = syllable(185);
    const ref = new PlaybackEchoReference();
    await ref.remember(blob, async () => word);
    const other = syllable(191);
    const overlap = capture(word);
    const tail = new Float32Array(24_000);
    tail.set(overlap);
    tail.set(
      other.map((s) => 0.019 * s),
      14_000,
    );
    for (let i = 0; i < other.length; i++)
      overlap[2_800 + i] += 0.08 * other[i];
    expect(ref.matches(capture(other))).toBe(false);
    expect(ref.matches(overlap)).toBe(false);
    expect(ref.matches(tail)).toBe(false);
    expect(ref.matches(new Float32Array(8_000))).toBe(false);
    expect(ref.matches(null)).toBe(false);
    const click = new Float32Array(4_000);
    click[300] = 1;
    await ref.remember(blob, async () => click);
    expect(ref.matches(click)).toBe(false);
    ref.clear();
  });

  it("never carries a reference to another player, past expiry, or across a late decode", async () => {
    vi.useFakeTimers();
    const ref = new PlaybackEchoReference();
    const word = syllable(177);
    const mic = capture(word);
    await ref.remember(blob, async () => word);
    expect(new PlaybackEchoReference().matches(mic)).toBe(false);
    expect(ref.matches(mic)).toBe(true);
    vi.advanceTimersByTime(8_001);
    expect(ref.matches(mic)).toBe(false);
    let resolve!: (buffer: Float32Array) => void;
    const late = ref.remember(
      blob,
      () =>
        new Promise<Float32Array>((r) => {
          resolve = r;
        }),
    );
    ref.clear();
    resolve(word);
    await late;
    expect(ref.matches(mic)).toBe(false);
    await ref.remember(blob, async () => word);
    await ref.remember(blob, async () => {
      throw new Error("undecodable");
    });
    expect(ref.matches(mic)).toBe(false);
  });
});
