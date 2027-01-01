import { afterEach, describe, expect, it, vi } from "vitest";
import {
  prepareShortWordAudio,
  hasQuietPlaybackMargins,
  separatePracticePlayback,
  prepareWordSampleAudio,
} from "@/lib/reading/short-word-audio";

afterEach(() => vi.unstubAllGlobals());

describe("short-word audio", () => {
  function decodeFixture(...channels: Float32Array[]) {
    vi.stubGlobal(
      "OfflineAudioContext",
      class {
        async decodeAudioData() {
          return {
            numberOfChannels: channels.length,
            getChannelData: (channel: number) => channels[channel],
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
    decodeFixture(samples);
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
    decodeFixture(new Float32Array(8000));
    await expect(
      prepareShortWordAudio(new Blob(["silent"])),
    ).resolves.toBeNull();
  });

  function encodedTone(hz: number, harmonic = 0) {
    // A long, steady tone with quiet lead/trail and a short codec transient
    // at either edge, like a WebM recorded in the practice dialog.
    const x = new Float32Array(41_280);
    for (let i = 0; i < 29_280; i++) {
      const phase = (2 * Math.PI * hz * i) / 16_000;
      const gain = Math.min(1, (i + 1) / 78, (29_280 - i) / 78);
      x[2048 + i] =
        0.08 * gain * (Math.sin(phase) + harmonic * Math.sin(2 * phase));
    }
    return x;
  }

  it.each([400, 640, 650])(
    "does not amplify an isolated %i ms beep or hiss before a word retry",
    async (ms) => {
      let seed = 2803;
      for (const tone of [true, false]) {
        const samples = new Float32Array(2880 + ms * 16 + 3520);
        for (let i = 0; i < ms * 16; i++) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          samples[2880 + i] = tone
            ? 0.065 * Math.sin((2 * Math.PI * 440 * i) / 16000 + 0.1)
            : 0.16 * (seed / 4294967296 - 0.5);
        }
        decodeFixture(samples);
        await expect(
          prepareShortWordAudio(new Blob(["noise"])),
        ).resolves.toBeNull();
      }
    },
  );
  it("rejects short recorder ringing but keeps a quiet syllable on either edge", async () => {
    const beep = new Float32Array(16000);
    for (let i = 0; i < 6400; i++) {
      const gain = Math.min(1, (i + 1) / 64, (6400 - i) / 64);
      beep[i + 2560] = 0.08 * gain * Math.sin((2 * Math.PI * 440 * i) / 16000);
    }
    for (let i = 0; i < 200; i += 6) {
      beep[8960 + i] = 0.001;
      beep[2559 - i] = -0.001;
    }
    decodeFixture(beep);
    await expect(prepareShortWordAudio(new Blob(["webm"]))).resolves.toBeNull();
    for (const start of [2240, 8960]) {
      const withOnset = beep.slice();
      for (let i = 0; i < 320; i++) {
        const phase = (2 * Math.PI * 170 * i) / 16000;
        withOnset[start + i] =
          0.002 * Math.sin(phase) + 0.0005 * Math.sin(phase * 2);
      }
      decodeFixture(withOnset);
      await expect(
        prepareShortWordAudio(new Blob(["onset"])),
      ).resolves.not.toBeNull();
    }
  });
  it("does not send padded recorder tones to the word evaluator", async () => {
    for (const hz of [125, 440]) {
      decodeFixture(encodedTone(hz));
      await expect(
        prepareShortWordAudio(new Blob(["recording"])),
      ).resolves.toBeNull();
    }
  });

  it("preserves a sustained harmonic or a 20 ms speech onset on either edge", async () => {
    const harmonic = encodedTone(125, 0.25);
    for (const start of [2048, 2048 + 29280 - 320]) {
      const x = encodedTone(440);
      x.set(harmonic.subarray(3000, 3320), start);
      decodeFixture(x);
      await expect(
        prepareShortWordAudio(new Blob(["edge"])),
      ).resolves.toBeInstanceOf(Blob);
    }
    decodeFixture(harmonic);
    await expect(
      prepareShortWordAudio(new Blob(["vowel"])),
    ).resolves.toBeInstanceOf(Blob);
  });

  it("isolates a previous reader only at a pause before a verified playback tail", () => {
    const match = (pcm: Float32Array) =>
      pcm.some((x) => x < -0.1) && !pcm.some((x) => x > 0.0001);
    const raw = new Float32Array(16_000);
    raw.fill(0.035, 2500, 5400);
    raw.fill(-0.14, 7300, 14400);
    const before = raw.slice();
    const evidence = separatePracticePlayback(raw, match);
    expect(evidence?.kind).toBe("reader");
    if (evidence?.kind !== "reader") throw Error("missing voice");
    expect(evidence.samples.filter((x) => x > 0)).toHaveLength(2900);
    expect(evidence.samples.some((x) => x < 0)).toBe(false);
    expect(raw).toEqual(before);
    expect(separatePracticePlayback(raw, () => false)).toBeNull();
    expect(separatePracticePlayback(raw, () => true)?.kind).toBe("playback");
  });

  it.each([
    "no gap",
    "short pause",
    "quiet reader joins in",
    "tap",
    "no second voice",
    "faint later syllable",
  ] as const)("preserves the whole recording for %s", (scenario) => {
    const raw = new Float32Array(16000);
    raw.fill(0.02, 1600, 5600);
    if (scenario !== "no second voice") raw.fill(-0.12, 7600, 13000);
    if (scenario === "no gap") raw.fill(0.01, 5600, 7600);
    if (scenario === "short pause") raw.fill(0.01, 5600, 7199);
    if (scenario === "quiet reader joins in") raw.fill(0.0008, 10200, 11100);
    if (scenario === "faint later syllable") raw.fill(0.001, 14500, 15500);
    if (scenario === "tap") raw.fill(0, 1650, 5600);
    const isPlayback = (pcm: Float32Array) =>
      pcm.some((x) => x < -0.1) && !pcm.some((x) => x > 0.0001);
    expect(separatePracticePlayback(raw, isPlayback)).toBeNull();
  });

  it.each(["first", "last"])(
    "finds complete copies around internal pauses when the reader is %s",
    (position) => {
      const prompt = new Float32Array(16000);
      prompt.fill(-0.1, 0, 4500);
      prompt.fill(-0.18, 9500, 16000);
      const raw = new Float32Array(45000);
      const offset = position === "first" ? 8000 : 1200;
      raw.set(prompt, offset);
      raw.set(prompt, offset + 17760);
      const start = position === "first" ? 800 : 37300;
      raw.fill(0.012, start, start + 5100);
      const match = (part: Float32Array) =>
        part.filter((x) => x < -0.05).length === 11000 &&
        !part.some((x) => x > 0.001);
      const selection = separatePracticePlayback(raw, match);
      expect(selection?.kind).toBe("reader");
      if (selection?.kind !== "reader") throw Error("reader missing");
      expect(selection.samples.filter((x) => x > 0)).toHaveLength(5100);
      expect(selection.samples.some((x) => x < 0)).toBe(false);
    },
  );

  it("keeps the whole mixed onset when only the last part of the cue is a copy", () => {
    const raw = new Float32Array(28000);
    raw.fill(0.03, 2200, 8400);
    raw.fill(-0.2, 11000, 24500);
    const match = (pcm: Float32Array, coverage?: "complete") =>
      coverage !== "complete" &&
      pcm.includes(Math.fround(-0.2)) &&
      !pcm.some((x) => x > 0.001);
    expect(separatePracticePlayback(raw, match)).toBeNull();
  });

  it.each(["copy", "reader"])(
    "recognizes three distinct sounds with a %s between copies",
    (middle) => {
      const raw = new Float32Array(30000);
      raw.fill(-0.1, 2400, 6900);
      raw.fill(middle === "reader" ? 0.008 : -0.17, 10400, 14900);
      raw.fill(-0.24, 18400, 22900);
      const match = (part: Float32Array) =>
        part.filter((x) => x < -0.01).length === 4500 &&
        !part.some((x) => x > 0.001);
      const choice = separatePracticePlayback(raw, match);
      expect(choice?.kind).toBe(middle === "copy" ? "playback" : "reader");
      if (choice?.kind === "reader") {
        expect(choice.samples.some((x) => x < 0)).toBe(false);
        expect(choice.samples.filter((x) => x > 0.001)).toHaveLength(4500);
      }
    },
  );

  it("recovers a soft later voice after a complete clip with an internal pause", () => {
    const raw = new Float32Array(26240);
    raw.fill(-0.1, 1500, 5600);
    raw.fill(-0.18, 6800, 12800);
    raw.fill(0.004, 18800, 23700);
    const match = (pcm: Float32Array, coverage?: "complete") =>
      !pcm.some((x) => x > 0.001) &&
      pcm.some((x) => x < -0.15) &&
      (coverage !== "complete" || pcm.includes(Math.fround(-0.1)));
    const result = separatePracticePlayback(raw, match);
    expect(result?.kind).toBe("reader");
    if (result?.kind !== "reader") throw Error("later voice missing");
    expect(result.samples.some((x) => x < 0)).toBe(false);
    expect(result.samples.filter((x) => x > 0.001)).toHaveLength(4900);
  });

  it.each(["before", "after"])(
    "keeps very quiet speech %s the loud clip when preparing a practice turn",
    async (side) => {
      const raw = new Float32Array(30_400);
      const quiet = side === "before" ? 800 : 26500;
      for (let i = 0; i < 2800; i++)
        raw[quiet + i] = 0.004 * Math.sin(i * 0.124);
      for (let i = 12500; i < 17600; i++) raw[i] = 0.23 * Math.sin(i * 0.09);
      decodeFixture(raw);
      const prepared = await prepareShortWordAudio(
        new Blob(["webm"]),
        () => {},
      );
      const values = prepared!.pcm16k!;
      const edge =
        side === "before" ? values.subarray(0, 3600) : values.subarray(-3900);
      expect(
        edge.filter((x) => Math.abs(x) > 0.0007 && Math.abs(x) < 0.007).length,
      ).toBeGreaterThan(1600);
    },
  );

  it("inspects the original recording once without clipping quiet words before or after playback", async () => {
    const samples = new Float32Array(16000);
    samples.fill(0.04, 5000, 11000);
    decodeFixture(samples);
    const inspect = vi.fn();
    await prepareShortWordAudio(new Blob(["synthetic"]), inspect);
    expect(inspect).toHaveBeenCalledOnce();
    expect(inspect.mock.calls[0][0]).toBe(samples);
    expect(hasQuietPlaybackMargins(samples, 12800)).toBe(true);
    expect(hasQuietPlaybackMargins(samples, 0)).toBe(false);
    expect(hasQuietPlaybackMargins(samples, 1600)).toBe(false);
    for (const start of [0, 1200, 13500, 15000]) {
      const withReader = samples.slice();
      withReader.fill(0.0008, start, start + 900);
      expect(hasQuietPlaybackMargins(withReader, 12800)).toBe(false);
    }
  });

  it("keeps a very soft sustained syllable above a quiet noise floor and ignores a louder click on the other channel", async () => {
    const click = new Float32Array(16000);
    click[40] = 0.8;
    const speech = new Float32Array(16000);
    for (let i = 4000; i < 8200; i++) {
      speech[i] = 0.0024 * Math.sin((2 * Math.PI * 260 * i) / 16000);
    }
    decodeFixture(click, speech);
    const result = await prepareShortWordAudio(new Blob(["stereo"]));
    expect(result?.pcm16k?.some((v) => Math.abs(v) > 0.015)).toBe(true);
  });

  function fourBeats() {
    const samples = new Float32Array(16_000);
    // Two of the taps straddle 20 ms frame boundaries.
    for (const at of [1597, 5450, 9597, 13_770])
      samples.fill(0.82, at, at + 11);
    return samples;
  }

  it("rejects four isolated pad taps without a spoken answer", async () => {
    decodeFixture(fourBeats());
    await expect(
      prepareShortWordAudio(new Blob(["beats"])),
    ).resolves.toBeNull();
  });

  it("keeps a soft syllable audible when multiple sharp clicks share its mono track", async () => {
    const mono = new Float32Array(16_000);
    for (let i = 4900; i < 9100; i++)
      mono[i] = 0.004 * Math.sin((2 * Math.PI * 260 * i) / 16_000);
    for (const [pos, width, peak] of [
      [1597, 5, -0.74],
      [5450, 11, 0.82],
      [8200, 17, -0.6],
      [13_770, 26, 0.5],
    ])
      for (let i = pos; i < pos + width; i++) mono[i] += peak;
    const original = mono.slice();
    decodeFixture(mono);
    const audio = await prepareShortWordAudio(new Blob(["mono"]));
    const pcm = audio?.pcm16k;
    expect(pcm?.filter((v) => Math.abs(v) > 0.02).length).toBeGreaterThan(1000);
    expect(pcm?.some((v) => Math.abs(v) > 0.1)).toBe(false);
    expect(mono).toEqual(original);
  });

  it("preserves a sustained consonant burst and the vowel that follows", async () => {
    const mono = new Float32Array(9600);
    for (let i = 800; i < 1120; i++) mono[i] = i % 2 ? 0.24 : -0.24;
    for (let i = 1120; i < 5100; i++)
      mono[i] = 0.035 * Math.sin((2 * Math.PI * 250 * i) / 16_000);
    decodeFixture(mono);
    const audio = await prepareShortWordAudio(new Blob(["onset"]));
    expect(
      audio?.pcm16k?.filter((value) => Math.abs(value) > 0.21).length,
    ).toBeGreaterThan(280);
  });

  it("chooses the sustained syllable over louder separate beats in either channel", async () => {
    const taps = fourBeats();
    const speech = new Float32Array(taps.length);
    for (let i = 6000; i < 8200; i++)
      speech[i] = 0.0024 * Math.sin((2 * Math.PI * 260 * i) / 16_000);
    decodeFixture(speech);
    const reference = await prepareShortWordAudio(new Blob(["word"]));
    expect(reference?.pcm16k).toBeInstanceOf(Float32Array);
    for (const channels of [
      [taps, speech],
      [speech, taps],
    ]) {
      decodeFixture(...channels);
      const result = await prepareShortWordAudio(new Blob(["stereo"]));
      expect(result?.pcm16k?.length).toBe(reference?.pcm16k?.length);
      expect(result?.pcm16k).toEqual(reference?.pcm16k);
    }
  });

  it("rejects steady audible hum but keeps a short voiced onset over it", async () => {
    const hum = Float32Array.from(
      { length: 16_000 },
      (_, i) => 0.011 * Math.sin((2 * Math.PI * 120 * i) / 16_000),
    );
    decodeFixture(hum);
    await expect(prepareShortWordAudio(new Blob(["hum"]))).resolves.toBeNull();
    for (let i = 0; i < 2400; i++)
      hum[i] += 0.02 * Math.sin((2 * Math.PI * 230 * i) / 16_000);
    await expect(
      prepareShortWordAudio(new Blob(["onset"])),
    ).resolves.toBeInstanceOf(Blob);
  });

  it("does not amplify a mic click, a stationary low hum or non-finite samples into speech", async () => {
    const click = new Float32Array(8000);
    click[200] = 0.8;
    click[400] = 0.5;
    const hum = Float32Array.from(
      { length: 8000 },
      (_, i) => 0.002 * Math.sin((2 * Math.PI * 120 * i) / 16000),
    );
    for (const data of [click, hum, new Float32Array(8000).fill(NaN)]) {
      decodeFixture(data);
      await expect(
        prepareShortWordAudio(new Blob(["noise"])),
      ).resolves.toBeNull();
    }
  });

  it("plays a single crisp sample by default and repeats only when repeat is true", async () => {
    decodeFixture(Float32Array.of(0.1, -0.25, 0.15));
    const single = await prepareWordSampleAudio(new Blob(["speech"]));
    const singlePcm = new DataView(await single.arrayBuffer());
    expect((singlePcm.byteLength - 44) / 2).toBe(3);
    expect(singlePcm.getInt16(44 + 2, true) / 32767).toBeCloseTo(-0.84);

    const repeated = await prepareWordSampleAudio(new Blob(["speech"]), {
      repeat: true,
    });
    const pcm = new DataView(await repeated.arrayBuffer());
    const read = (frame: number) => pcm.getInt16(44 + 2 * frame, true);
    const second = 3 + Math.round(24_000 * 0.34);
    expect(read(1) / 32767).toBeCloseTo(-0.84);
    expect(read(30)).toBe(0);
    expect(read(second + 1)).toBe(read(1));
    expect(read(second + 2)).toBe(read(2));
  });

  it("trims excessive dead-air >300ms preserving 160ms lead & 200ms trail and avoids double-amplifying loud clips", async () => {
    const sr = 16_000;
    const total = Math.round(sr * 2.0); // 0.8s dead lead + 0.4s speech + 0.8s dead trail
    const samples = new Float32Array(total);
    for (let i = Math.round(sr * 0.8); i < Math.round(sr * 1.2); i++) {
      samples[i] = 0.01 * Math.sin((2 * Math.PI * 250 * i) / sr);
    }
    decodeFixture(samples);
    const trimmed = await prepareShortWordAudio(new Blob(["padded"]));
    expect(trimmed).not.toBeNull();
    const pcm = new DataView(await trimmed!.arrayBuffer());
    const frames = (pcm.byteLength - 44) / 2;
    expect(frames).toBeLessThan(Math.round(sr * 0.9));
    expect(frames).toBeGreaterThan(Math.round(sr * 0.7));

    // Clip already >= 0.065 RMS should not be double-amplified
    const loud = new Float32Array(Math.round(sr * 0.4));
    for (let i = 0; i < loud.length; i++) {
      loud[i] = 0.14 * Math.sin((2 * Math.PI * 250 * i) / sr);
    }
    decodeFixture(loud);
    const notDoubleAmp = await prepareShortWordAudio(new Blob(["loud"]));
    const loudPcm = new DataView(await notDoubleAmp!.arrayBuffer());
    let maxAbs = 0;
    for (let i = 0; i < (loudPcm.byteLength - 44) / 2; i++) {
      maxAbs = Math.max(
        maxAbs,
        Math.abs(loudPcm.getInt16(44 + 2 * i, true) / 32768),
      );
    }
    expect(maxAbs).toBeLessThan(0.2);
  });
});
