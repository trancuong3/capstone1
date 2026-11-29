import { afterEach, describe, expect, it, vi } from "vitest";
import {
  prepareShortWordAudio,
  prepareWordSampleAudio,
} from "@/lib/reading/short-word-audio";

afterEach(() => vi.unstubAllGlobals());

describe("short-word audio", () => {
  function decodeFixture(samples: Float32Array, sampleRate = 48_000) {
    vi.stubGlobal(
      "OfflineAudioContext",
      class {
        async decodeAudioData() {
          return {
            sampleRate,
            numberOfChannels: 1,
            getChannelData: () => samples,
          };
        }
      },
    );
  }

  it("keeps quiet speech audible when a brief click peaks above it", async () => {
    const samples = new Float32Array(8000);
    samples[100] = 0.6;
    for (let i = 1000; i < 4200; i++) {
      samples[i] = 0.009 * Math.sin((2 * Math.PI * 240 * i) / 16_000);
    }
    decodeFixture(samples, 16_000);
    const audio = await prepareShortWordAudio(
      new Blob(["webm"], { type: "audio/webm" }),
    );
    expect(audio?.type).toBe("audio/wav");
    const pcm = new DataView(await audio!.arrayBuffer());
    const frames = Array.from(
      { length: (pcm.byteLength - 44) / 2 },
      (_, i) => pcm.getInt16(44 + 2 * i, true) / 32768,
    );
    expect(frames.length).toBeGreaterThan(samples.length);
    expect(
      frames.filter((sample) => Math.abs(sample) > 0.035).length,
    ).toBeGreaterThan(500);
    expect(Math.max(...frames.map(Math.abs))).toBeLessThan(0.95);
  });

  it("does not turn a silent recording into speech", async () => {
    decodeFixture(new Float32Array(8000), 16_000);
    await expect(
      prepareShortWordAudio(new Blob(["silent"])),
    ).resolves.toBeNull();
  });

  it("returns normalized 48 kHz word sample untouched with zero downsampling or double repeat", async () => {
    decodeFixture(Float32Array.of(0.1, -0.25, 0.15), 48_000);
    const original = new Blob(["pristine-48k-wav"], { type: "audio/wav" });
    const sample = await prepareWordSampleAudio(original);
    expect(sample).toBe(original);
  });

  it("gently boosts ultra-quiet word samples at native 48 kHz as a single utterance without repeating", async () => {
    decodeFixture(Float32Array.of(0.02, -0.05, 0.03), 48_000);
    const quiet = new Blob(["quiet-48k"], { type: "audio/wav" });
    const boosted = await prepareWordSampleAudio(quiet);
    const pcm = new DataView(await boosted.arrayBuffer());
    const wavSampleRate = pcm.getUint32(24, true);
    const frameCount = (pcm.byteLength - 44) / 2;
    expect(wavSampleRate).toBe(48_000);
    expect(frameCount).toBe(3);
    expect(Math.abs(pcm.getInt16(44 + 2, true) / 32767)).toBeCloseTo(0.2, 2);
  });
});
