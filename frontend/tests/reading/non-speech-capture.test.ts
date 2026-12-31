import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
import { beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SpeechService } from "@/lib/api/speech-service";
import { isStationaryNonSpeech16k } from "@/lib/reading/stationary-non-speech";
import {
  downsampleTo16k,
  LocalSegmentSpeechRecognition,
} from "@/lib/reading/local-segment-speech-recognition";
import { SpeechBandMeter16k } from "@/lib/reading/speech-band-meter";

const tone = (hz: number) =>
  Float32Array.from(
    { length: 32000 },
    (_, i) => 0.07 * Math.sin((2 * Math.PI * hz * i) / 16000),
  );
function whiteNoise(seed = 2712) {
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed + 1) / 4294967297;
  };
  return Float32Array.from(
    { length: 32000 },
    () =>
      0.04 *
      Math.sqrt(-2 * Math.log(random())) *
      Math.cos(2 * Math.PI * random()),
  );
}
function syllable() {
  const wav = readFileSync(
    resolve(__dirname, "../../public/audio/word-samples/thuc-sac.wav"),
  );
  const pcm = wav.subarray(wav.indexOf("data") + 8);
  const rate = wav.readUInt32LE(24);
  return downsampleTo16k(
    Float32Array.from(
      { length: pcm.length / 2 },
      (_, i) => pcm.readInt16LE(2 * i) / 32768,
    ),
    rate,
  );
}
function fixture() {
  const transcribe = vi.fn().mockResolvedValue({ text: "tôi rồi", words: [] });
  const rec = new LocalSegmentSpeechRecognition(
    { transcribe } as unknown as SpeechService,
    () => ({ pageId: "page" }),
    async () => ({ wsUrl: "ws://test.invalid", token: "fixture" }),
  );
  const capture = rec as unknown as {
    active: boolean;
    consumeSamples16k: (a: Float32Array, b: SpeechBandMeter16k) => void;
    uploadChain: Promise<void>;
    openSttWebSocket: () => Promise<void>;
  };
  capture.active = true;
  rec.interimResults = false;
  const results: string[] = [];
  rec.onresult = (ev) => {
    const r = ev.results[ev.resultIndex];
    if (r.isFinal) results.push(r[0].transcript);
  };
  const rejected = vi.fn();
  rec.onBackgroundNoise = rejected;
  const meter = new SpeechBandMeter16k();
  function feed(x: Float32Array) {
    for (let i = 0; i < x.length; i += 320) {
      const frame = x.subarray(i, i + 320);
      meter.measure(frame);
      capture.consumeSamples16k(frame, meter);
    }
  }
  return {
    transcribe,
    rec,
    capture,
    results,
    rejected,
    feed,
    flush: () => feed(new Float32Array(8000)),
  };
}
afterEach(() => vi.unstubAllGlobals());
describe("Non-speech in local reading capture", () => {
  beforeEach(() => {
    allowFixtureSpeechUpload();
  });
  it.each([125, 200, 300])(
    "keeps sustained harmonics at %i Hz even when quiet",
    (hz) => {
      for (const volume of [0.005, 0.08]) {
        const pcm = Float32Array.from({ length: 32000 }, (_, i) => {
          const phase = (2 * Math.PI * hz * i) / 16000;
          return (
            Math.round(
              32767 *
                volume *
                (0.8 * Math.sin(phase) + 0.2 * Math.sin(2 * phase)),
            ) / 32768
          );
        });
        expect(isStationaryNonSpeech16k(pcm)).toBe(false);
      }
    },
  );

  it("retains an onset confined to the last 40 ms of an otherwise steady tone", () => {
    const mixed = tone(440);
    mixed.set(syllable().subarray(1000, 1640), mixed.length - 640);
    expect(isStationaryNonSpeech16k(mixed)).toBe(false);
  });

  it.each([
    ["white noise", whiteNoise()],
    ["steady tone", tone(440)],
  ] as const)(
    "does not upload or score a completed segment of %s",
    async (_, x) => {
      const f = fixture();
      f.feed(x);
      f.flush();
      await f.capture.uploadChain;
      expect(f.transcribe).not.toHaveBeenCalled();
      expect(f.results).toEqual([]);
      expect(f.rejected).toHaveBeenCalledOnce();
    },
  );
  it("does not send a short hum heard between two pauses to the scorer", async () => {
    const f = fixture();
    f.feed(new Float32Array(4800));
    f.feed(tone(440).subarray(0, 6400));
    f.flush();
    await f.capture.uploadChain;
    expect(f.transcribe).not.toHaveBeenCalled();
    expect(f.results).toEqual([]);
    expect(f.rejected).toHaveBeenCalledOnce();
  });
  it.each([3720, 4000])(
    "does not score the tail of a %i ms tone at a forced split",
    async (ms) => {
      const f = fixture();
      f.feed(tone(440));
      f.feed(tone(440).subarray(0, (ms - 2000) * 16));
      f.flush();
      await f.capture.uploadChain;
      expect(f.transcribe).not.toHaveBeenCalled();
      expect(f.results).toEqual([]);
    },
  );
  it("retains a real short word immediately after a forced noise split", async () => {
    const f = fixture();
    f.feed(tone(440));
    f.feed(tone(440).subarray(0, 1600 * 16));
    f.feed(syllable().subarray(3840, 7040));
    f.flush();
    await f.capture.uploadChain;
    expect(f.rejected).toHaveBeenCalledOnce();
    expect(f.transcribe).toHaveBeenCalledOnce();
  });
  it("drops a late OK over WebSocket and still accepts the next short word", async () => {
    const controls: { type: string; turn_id: string; next_turn_id: string }[] =
      [];
    const sockets: Socket[] = [];
    class Socket {
      static OPEN = 1;
      readyState = 1;
      onopen?: () => void;
      onmessage?: (event: { data: string }) => void;
      constructor() {
        sockets.push(this);
      }
      send(data: unknown) {
        if (typeof data === "string") controls.push(JSON.parse(data));
      }
      reply(data: object) {
        this.onmessage?.({ data: JSON.stringify(data) });
      }
    }
    vi.stubGlobal("WebSocket", Socket);
    const f = fixture();
    await f.capture.openSttWebSocket();
    const ws = sockets[0];
    ws.onopen?.();
    ws.reply({ type: "ready" });
    f.feed(whiteNoise());
    f.flush();
    const noise = controls.find((c) => c.type === "flush")!;
    expect(noise).toBeDefined();
    f.feed(syllable());
    f.flush();
    const next = controls.filter((c) => c.type === "flush")[1];
    expect(next.turn_id).toBe(noise.next_turn_id);
    for (const [turn, text] of [
      [noise, "tôi rồi"],
      [next, "thức"],
    ] as const) {
      ws.reply({
        type: "final",
        turn_id: turn.turn_id,
        text,
        audio_quality: { status: "OK", speech_duration_ms: 2112 },
      });
    }
    await f.capture.uploadChain;
    expect(f.results).toEqual(["thức"]);
    expect(f.transcribe).not.toHaveBeenCalled();
    expect(f.rejected).toHaveBeenCalledOnce();
  });
  it("keeps quiet speech, repetition and a speech burst inside long noise", async () => {
    const f = fixture();
    const word = syllable();
    const quiet = word.map((x) => x * 0.08);
    f.feed(quiet);
    f.flush();
    f.feed(quiet);
    f.flush();
    const mix = whiteNoise();
    for (let i = 0; i < word.length && i + 7000 < mix.length; i++)
      mix[i + 7000] += word[i] * 0.45;
    f.feed(mix);
    f.flush();
    await f.capture.uploadChain;
    expect(f.rejected).not.toHaveBeenCalled();
    expect(f.transcribe).toHaveBeenCalledTimes(3);
    expect(f.results).toHaveLength(3);
  });
});
