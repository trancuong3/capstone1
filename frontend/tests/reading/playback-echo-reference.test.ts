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
  it("matches the end of a long spelling lesson without calling the tail a whole turn", async () => {
    const ref = new PlaybackEchoReference();
    // A long first step falls outside the four seconds retained for matching.
    const lesson = new Float32Array(86_401);
    const first = syllable(158);
    const last = syllable(259, 12_000);
    lesson.set(first);
    lesson.set(last, lesson.length - last.length);
    try {
      await ref.remember(blob, async () => lesson);
      const tail = capture(last);
      expect(ref.matches(tail)).toBe(true);
      expect(ref.matches(tail, "complete")).toBe(false);
      expect(ref.matches(capture(first))).toBe(false);
      const child = syllable(207, 12_000);
      expect(ref.matches(capture(child))).toBe(false);
      for (let i = 0; i < child.length; i++) {
        tail[i + 2_117] += 0.12 * child[i];
      }
      expect(ref.matches(tail)).toBe(false);
      // Replacing it with a complete word resets the coverage requirement.
      await ref.remember(blob, async () => last);
      expect(ref.matches(capture(last), "complete")).toBe(true);
      const tooLong = new Float32Array(8 * 16_000 + 1);
      tooLong.set(last, tooLong.length - last.length);
      await ref.remember(blob, async () => tooLong);
      expect(ref.matches(capture(last))).toBe(false);
    } finally {
      ref.clear();
    }
  });

  it("requires the complete spoken clip to remove it next to a word", async () => {
    const first = syllable(207, 5200);
    const last = syllable(280, 8900);
    const phrase = new Float32Array(first.length + 1840 + last.length);
    phrase.set(first);
    phrase.set(last, first.length + 1840);
    const ref = new PlaybackEchoReference();
    await ref.remember(blob, async () => phrase);
    try {
      expect(ref.matches(capture(phrase), "complete")).toBe(true);
      for (const part of [first, last]) {
        const recording = capture(part, 5403, 0.25);
        expect(ref.matches(recording)).toBe(true);
        expect(ref.matches(recording, "complete")).toBe(false);
      }
    } finally {
      ref.clear();
    }
  });

  it.each([
    ["repeat", "keep"],
    ["mute", "keep"],
    ["loss", "loss"],
    ["loss", "silence"],
    ["silence", "loss"],
    ["repeat", "repeat"],
    ["silence", "silence"],
  ])(
    "matches a digital copy with %s and %s but never discards the reader",
    async (first, last) => {
      const frame = 160;
      const source = syllable(212, 18321);
      function changed(audio: Float32Array, index: number, how: string) {
        if (how === "keep") return audio;
        const delta = how === "mute" ? 0 : how === "loss" ? -frame : frame;
        const next = new Float32Array(audio.length + delta);
        next.set(audio.subarray(0, index));
        if (how === "repeat")
          next.set(audio.subarray(index - frame, index), index);
        next.set(
          audio.subarray(index + (delta > 0 ? 0 : frame)),
          index + (delta < 0 ? 0 : frame),
        );
        return next;
      }
      const apply = (x: Float32Array) =>
        changed(changed(x, 12647, last), 5212, first);
      const ref = new PlaybackEchoReference();
      await ref.remember(blob, async () => source);
      try {
        const copy = capture(apply(source), 2037, 0.14);
        const original = copy.slice();
        const second = syllable(268, source.length);
        expect(ref.matches(capture(apply(second), 2037, 0.14))).toBe(false);
        for (const level of [0.08, 0.15, 1]) {
          const spoken = source.map((v, i) => v + level * second[i]);
          expect(ref.matches(capture(apply(spoken), 2037, 0.14))).toBe(false);
        }
        expect(ref.matches(copy)).toBe(true);
        expect(copy).toEqual(original);
      } finally {
        ref.clear();
      }
    },
  );
  it.each([0, 317, 2117])(
    "recognizes an inverted replay, but never a second reader under it, delay %i",
    async (delay) => {
      const ref = new PlaybackEchoReference();
      const word = syllable(204);
      await ref.remember(blob, async () => word);
      const mic = capture(word, delay, -0.17);
      expect(ref.matches(mic)).toBe(true);
      const independent = syllable(267);
      for (let i = 0; i < independent.length; i++)
        mic[delay + i] += independent[i] * 0.17 * 0.08;
      expect(ref.matches(mic)).toBe(false);
      ref.clear();
    },
  );

  it("checks a stopped recording once, keeps a separate voice and discards stale matches", async () => {
    const word = syllable(208);
    const other = syllable(149);
    const ref = new PlaybackEchoReference();
    const cue = new PlaybackEchoReference();
    const decode = vi.fn(async () => capture(word));
    const match = () =>
      PlaybackEchoReference.matchesRecording(blob, [cue, ref], decode);
    expect(await match()).toBe(false);
    expect(decode).not.toHaveBeenCalled();
    await cue.remember(blob, async () => other);
    await ref.remember(blob, async () => word);
    expect(await match()).toBe(true);
    expect(decode).toHaveBeenCalledOnce();
    decode.mockResolvedValueOnce(capture(syllable(320)));
    expect(await match()).toBe(false);
    const pending = match();
    ref.clear();
    expect(await pending).toBe(false);
    cue.clear();
  });

  it.each(["empty", "missing", "exception"] as const)(
    "distinguishes an unreadable take from a clean recording while a playback reference exists (%s)",
    async (mode) => {
      const ref = new PlaybackEchoReference();
      const decode = vi.fn(async () => {
        if (mode === "exception")
          throw new DOMException("Invalid recording", "EncodingError");
        return mode === "empty" ? new Float32Array(0) : null;
      });
      const compare = () =>
        PlaybackEchoReference.matchesRecording(blob, [ref], decode);
      expect(await compare()).toBe(false);
      expect(decode).not.toHaveBeenCalled();
      await ref.remember(blob, async () => syllable(208));
      expect(await compare()).toBeNull();
      expect(decode).toHaveBeenCalledOnce();
      const stale = compare();
      ref.clear();
      expect(await stale).toBe(false);
    },
  );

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

  it("detects a polarity-inverted replay without suppressing a new voice", async () => {
    const word = syllable(199);
    // A second, non-harmonic component rules out a half-period time shift.
    for (let i = 0; i < word.length; i++) {
      word[i] +=
        0.18 *
        Math.sin(i * (0.27 + i / 45_000)) *
        Math.sin((Math.PI * i) / word.length);
    }
    const ref = new PlaybackEchoReference();
    await ref.remember(blob, async () => word);
    expect(ref.matches(capture(word, 2_117, -0.12))).toBe(true);
    expect(ref.matches(capture(syllable(215), 2_117, -0.12))).toBe(false);
    ref.clear();
  });

  it("aligns a delayed copy between two 4 kHz samples", async () => {
    const word = syllable(205);
    for (let i = 0; i < word.length; i++) {
      // A changing high harmonic makes a half-sample offset significant.
      const phase = (2 * Math.PI * (1_290 + i / 25) * i) / 16_000;
      word[i] += 0.21 * Math.sin(phase) * Math.sin((Math.PI * i) / word.length);
    }
    const ref = new PlaybackEchoReference();
    await ref.remember(blob, async () => word);
    expect(ref.matches(capture(word, 8_662, 0.12))).toBe(true);
    ref.clear();
  });

  it.each([1, -1])(
    "keeps quieter overlapping speech when the playback polarity is %i",
    async (sign) => {
      const word = syllable(188);
      const other = syllable(247);
      const ref = new PlaybackEchoReference();
      await ref.remember(blob, async () => word);
      const mic = capture(word, 2_116, sign * 0.12);
      for (let i = 0; i < other.length; i++) mic[2_116 + i] += 0.047 * other[i];
      expect(ref.matches(mic)).toBe(false);
      ref.clear();
    },
  );

  it.each([
    { peak: 0, delay: 1600 },
    { peak: 0.03, delay: 2117 },
    { peak: 0.05, delay: 4820 },
    { peak: 1.152, delay: 3199 },
  ])(
    "checks the complete capture when a peak touches a reference edge or repeats a nearby pitch period ($peak s)",
    async ({ peak, delay }) => {
      const source = Float32Array.from(
        { length: 19100 },
        (_, i) =>
          Math.sin(i * 0.106 + 0.000011 * i * i) *
          Math.exp(-Math.abs(i - 16000 * peak) / 2688),
      );
      const other = Float32Array.from(
        { length: source.length },
        (_, i) =>
          Math.sin(i * 0.131 + 0.000013 * i * i) *
          Math.exp(-Math.abs(i - 16000 * peak) / 2688),
      );
      const ref = new PlaybackEchoReference();
      await ref.remember(blob, async () => source);
      const replay = capture(source, delay);
      const live = capture(other, delay + 412);
      const mix = replay.map((x, i) => x + live[i] * 0.82);
      expect(ref.matches(live)).toBe(false);
      expect(ref.matches(mix)).toBe(false);
      expect(ref.matches(replay)).toBe(true);
      ref.clear();
    },
  );

  it.each([0, 1, 2, 3])(
    "aligns a bright syllable at each microphone sample phase %i without muting a second voice",
    async (offset) => {
      const bright = (base: number) =>
        Float32Array.from({ length: 10_000 }, (_, i) => {
          const t = i / 16_000;
          const phase = 2 * Math.PI * (base * t + 85 * t * t);
          return (
            Math.sin((Math.PI * i) / 10_000) *
            (0.15 * Math.sin(phase) +
              0.26 * Math.sin(4 * phase) +
              0.21 * Math.sin(6 * phase + 0.5))
          );
        });
      const source = bright(194);
      const ref = new PlaybackEchoReference();
      await ref.remember(blob, async () => source);
      const replay = capture(source, 1_472 + offset);
      const live = capture(bright(217), 1_724 + offset);
      expect(ref.matches(live)).toBe(false);
      expect(ref.matches(replay.map((x, i) => x + live[i]))).toBe(false);
      expect(ref.matches(replay)).toBe(true);
      ref.clear();
    },
  );

  it.each([
    [160, 1_531, 3_840],
    [-160, 1_531, 3_840],
    [160, 303, 8_647],
    [-160, 303, 8_647],
    [160, 616, 12_319],
    [-160, 616, 12_319],
  ])(
    "checks a single %i-sample capture slip after %i leading samples at offset %i without dropping a quieter reader",
    async (jump, lead, at) => {
      const word = syllable(201, 16_300);
      const ref = new PlaybackEchoReference();
      await ref.remember(blob, async () => word);
      const slipped = new Float32Array(word.length + jump);
      slipped.set(word.subarray(0, at));
      slipped.set(
        word.subarray(at + Math.max(0, -jump)),
        at + Math.max(0, jump),
      );
      const replay = capture(slipped, lead, 0.11);
      const reader = capture(syllable(247, slipped.length), lead + 68, 0.11);
      const before = replay.slice();
      expect(ref.matches(replay)).toBe(true);
      expect(replay).toEqual(before);
      expect(ref.matches(reader)).toBe(false);
      for (const amount of [0.08, 0.15, 1]) {
        const mixed = replay.map((sample, i) => sample + amount * reader[i]);
        expect(ref.matches(mixed)).toBe(false);
      }
      const tail = replay.slice();
      const quietWord = syllable(286, 1600);
      for (let i = 0; i < quietWord.length; i++)
        tail[lead + slipped.length + 16 + i] += 0.021 * quietWord[i];
      expect(ref.matches(tail)).toBe(false);
      ref.clear();
    },
  );

  it("keeps a second sound inside a missing frame instead of deleting microphone samples", async () => {
    const word = syllable(199, 15360);
    const at = 5620;
    const ref = new PlaybackEchoReference();
    await ref.remember(blob, async () => word);
    const mic = new Float32Array(word.length + 160);
    mic.set(word.subarray(0, at));
    mic.set(word.subarray(at), at + 160);
    const consonant = syllable(349, 160);
    for (let i = 0; i < consonant.length; i++)
      mic[at + i] = 0.12 * consonant[i];
    expect(ref.matches(capture(mic, 1031))).toBe(false);
    ref.clear();
  });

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

  it("recognizes a captured fragment of a longer page, without suppressing a second speaker", async () => {
    const page = new Float32Array(34_000);
    page.set(syllable(213), 0);
    page.set(
      syllable(173).map((x) => x * 1.8),
      10500,
    );
    page.set(syllable(198), 22400);
    const ref = new PlaybackEchoReference();
    await ref.remember(blob, async () => page);
    // The first rolling hypothesis can end long before the loudest syllable.
    const prefix = capture(page.subarray(0, 5440), 1907, 0.13);
    const tail = capture(page.subarray(22837), 621, 0.22);
    expect(ref.matches(prefix)).toBe(true);
    expect(ref.matches(tail)).toBe(true);
    const other = syllable(258);
    for (let i = 0; i < other.length; i++) prefix[i + 514] += 0.17 * other[i];
    expect(ref.matches(prefix)).toBe(false);
    expect(ref.matches(capture(syllable(173, 16600)))).toBe(false);
    ref.clear();
  });

  it.each([0.3, 0.15, 0.08])(
    "keeps a softer voice entirely inside the loud sample (relative amplitude %f)",
    async (ratio) => {
      const word = syllable(213);
      const page = new Float32Array(34_000);
      page.set(word);
      page.set(
        syllable(173).map((x) => x * 1.8),
        10_500,
      );
      const ref = new PlaybackEchoReference();
      await ref.remember(blob, async () => page);
      const other = syllable(258);
      for (const delay of [0, 2_117, 2_118]) {
        const replay = capture(word, delay);
        const mixed = capture(
          word.map((s, i) => s + ratio * other[i]),
          delay,
        );
        expect(ref.matches(replay)).toBe(true);
        expect(ref.matches(mixed)).toBe(false);
      }
      ref.clear();
    },
  );

  it.each([0, 2, 4])(
    "keeps one softly repeated syllable at position %i under a much louder full phrase",
    async (position) => {
      const phrase = new Float32Array(40_000);
      [173, 185, 198, 220, 245].forEach((hz, index) => {
        phrase.set(
          index === position ? syllable(213) : syllable(hz).map((x) => x * 1.8),
          index * 8_000,
        );
      });
      const ref = new PlaybackEchoReference();
      await ref.remember(blob, async () => phrase);
      const other = syllable(258);
      for (const delay of [0, 2117]) {
        const mixed = capture(phrase, delay);
        expect(ref.matches(mixed)).toBe(true);
        for (let i = 0; i < other.length; i++)
          mixed[delay + position * 8_000 + i] += 0.09 * 0.08 * other[i];
        expect(ref.matches(mixed)).toBe(false);
      }
      ref.clear();
    },
  );

  it.each([
    { delay: 0, tail: 0 },
    { delay: 317, tail: 0 },
    { delay: 2117, tail: 0 },
    { delay: 2121, tail: 4 },
    { delay: 2125, tail: 8 },
    { delay: 2129, tail: 12 },
  ])(
    "keeps a quiet answer in the final partial window at delay $delay and tail $tail",
    async ({ delay, tail }) => {
      // Cover the last one, two or three downsampled positions that cannot
      // be evaluated together with three more neighboring delays.
      const phrase = new Float32Array(40_000 + tail);
      [213, 185, 198, 220, 245].forEach((hz, index) => {
        phrase.set(
          syllable(hz).map((x) => (index === 0 ? x : x * 1.8)),
          index * 8000,
        );
      });
      const ref = new PlaybackEchoReference();
      await ref.remember(blob, async () => phrase);
      const reply = syllable(274, 2240);
      const mic = new Float32Array(delay + phrase.length + reply.length + 800);
      mic.set(capture(phrase, delay));
      expect(ref.matches(mic)).toBe(true);
      for (let i = 0; i < reply.length; i++)
        mic[delay + phrase.length + i] += reply[i] * 0.09 * 0.08;
      expect(ref.matches(mic)).toBe(false);
      ref.clear();
    },
  );

  it.each([90, 100, 120, 140, 159])(
    "checks copies as short as %i ms without discarding a second sound",
    async (durationMs) => {
      const ref = new PlaybackEchoReference();
      const word = syllable(188, durationMs * 16);
      const other = syllable(278, word.length);
      await ref.remember(blob, async () => word);
      for (const delay of [0, 2_117]) {
        const replay = capture(word, delay);
        expect(ref.matches(replay)).toBe(true);
        expect(ref.matches(capture(other, delay))).toBe(false);
        for (let i = 0; i < word.length; i++)
          replay[i + delay] += other[i] * 0.09 * 0.15;
        expect(ref.matches(replay)).toBe(false);
      }
      ref.clear();
    },
  );

  it("does not treat two distinct frequencies as the same downsampled tone", async () => {
    const tone = (hz: number) =>
      Float32Array.from(
        { length: 8000 },
        (_, i) =>
          0.2 *
          Math.sin((Math.PI * Math.floor(i / 4)) / 2000) *
          Math.cos((2 * Math.PI * hz * (i - 1.5)) / 16000),
      );
    const ref = new PlaybackEchoReference();
    for (const hz of [250, 3750]) {
      const original = tone(hz);
      await ref.remember(blob, async () => original);
      expect(ref.matches(original)).toBe(true);
      expect(ref.matches(tone(4000 - hz))).toBe(false);
    }
    ref.clear();
  });

  it.each([90, 120, 180])(
    "retains a quiet %i ms answer within a much longer sample",
    async (ms) => {
      const ref = new PlaybackEchoReference();
      const phrase = Float32Array.from({ length: 64_000 }, (_, i) => {
        const t = i / 16_000;
        return (
          0.18 *
          (i < 8000 ? 1.8 : 1) *
          Math.cos(2 * Math.PI * (190 * t + 10 * t * t))
        );
      });
      await ref.remember(blob, async () => phrase);
      const replay = phrase.map((v) => v * 0.1);
      expect(ref.matches(replay)).toBe(true);
      for (const position of [14_608, 15_064, 15_568]) {
        const combined = replay.slice();
        for (let i = 0; i < ms * 16; i++) {
          combined[position + i] +=
            0.1 *
            0.18 *
            0.08 *
            Math.sin((Math.PI * i) / (ms * 16)) ** 2 *
            Math.sin((2 * Math.PI * 297 * i) / 16000);
        }
        expect(ref.matches(combined)).toBe(false);
      }
      ref.clear();
    },
  );

  it.each(["empty", "exception", "cleared", "replaced"] as const)(
    "keeps an unreadable recording unscored while its sample is pending (%s)",
    async (mode) => {
      const reference = new PlaybackEchoReference();
      let finish!: (data: Float32Array) => void;
      const pending = reference.remember(
        blob,
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const result = PlaybackEchoReference.matchesRecording(
        blob,
        [reference],
        async () => {
          if (mode === "exception")
            throw new DOMException("Recording failed", "EncodingError");
          return null;
        },
      );
      if (mode === "cleared") reference.clear();
      if (mode === "replaced")
        await reference.remember(blob, async () => syllable(331));
      expect(await result).toBe(
        mode === "cleared" || mode === "replaced" ? false : null,
      );
      finish(syllable(208));
      await pending;
      reference.clear();
    },
  );

  it("checks a stopped recording against a decoding sample without reusing a replaced reference", async () => {
    const sample = syllable(196);
    for (const cancel of [false, true]) {
      const ref = new PlaybackEchoReference();
      let complete!: (audio: Float32Array) => void;
      const pending = ref.remember(
        blob,
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      );
      const match = PlaybackEchoReference.matchesRecording(
        blob,
        [ref],
        async () => capture(sample),
      );
      if (cancel) ref.clear();
      complete(sample);
      await pending;
      expect(await match).toBe(!cancel);
      ref.clear();
    }
  });

  it("does not stall a child's turn if decoding the sample stalls", async () => {
    vi.useFakeTimers();
    const ref = new PlaybackEchoReference();
    void ref.remember(blob, () => new Promise(() => {}));
    const pending = PlaybackEchoReference.matchesRecording(
      blob,
      [ref],
      async () => capture(syllable(214)),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toBe(false);
    ref.clear();
  });

  it("recognizes a short peaked syllable across block offsets without accepting a click", async () => {
    const source = new Float32Array(20000);
    const voice = syllable(228, 1880);
    for (let i = 0; i < voice.length; i++) {
      const t = i / voice.length;
      source[9000 + i] =
        voice[i] * (0.1 + Math.exp(-((t - 0.52) ** 2) / 0.042));
    }
    const ref = new PlaybackEchoReference();
    await ref.remember(blob, async () => source);
    for (const shift of [0, 120, 233, 400, 518]) {
      const mic = capture(source, shift);
      expect(ref.matches(mic)).toBe(true);
    }
    const click = new Float32Array(4_000);
    click[250] = 0.8;
    await ref.remember(blob, async () => click);
    expect(ref.matches(click)).toBe(false);
    ref.clear();
  });

  it("uses the level of the captured phrase when a louder opening has already finished", async () => {
    const source = new Float32Array(36_000);
    source.set(syllable(188, 9600));
    const reply = syllable(223, 8_000).map((x) => x * 0.028);
    source.set(reply, 18_400);
    const ref = new PlaybackEchoReference();
    await ref.remember(blob, async () => source);
    expect(ref.matches(capture(reply, 615))).toBe(true);
    const mixed = capture(reply, 615);
    const independent = syllable(304);
    for (let i = 0; i < independent.length; i++)
      mixed[i + 615] += independent[i] * 0.028 * 0.09 * 0.08;
    expect(ref.matches(mixed)).toBe(false);
    ref.clear();
  });

  it("keeps a weak response spoken in the pause between two loud syllables", async () => {
    const phrase = new Float32Array(22_400);
    phrase.set(syllable(187));
    phrase.set(syllable(194), 14_400);
    const ref = new PlaybackEchoReference();
    await ref.remember(blob, async () => phrase);
    const mic = capture(phrase, 0);
    expect(ref.matches(mic)).toBe(true);
    const answer = syllable(274, 5_600);
    for (let i = 0; i < answer.length; ++i)
      mic[i + 8400] += answer[i] * 0.09 * 0.025;
    expect(ref.matches(mic)).toBe(false);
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
