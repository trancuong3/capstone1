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
async function finishCapture(rec: LocalSegmentSpeechRecognition) {
  const ended = new Promise<void>((resolve) => {
    rec.onend = () => resolve();
  });
  rec.stop();
  await ended;
}
async function socketFixture() {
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
  return { f, ws, controls };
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
  it("does not request a live transcript for a steady tone and resumes on speech", async () => {
    const f = fixture();
    f.rec.interimResults = true;
    f.feed(tone(440).subarray(0, 8000));
    expect(f.transcribe).not.toHaveBeenCalled();
    f.feed(syllable());
    f.flush();
    await f.capture.uploadChain;
    expect(f.transcribe).toHaveBeenCalled();
    expect(f.results).toHaveLength(1);
  });
  it.each([0, 320])(
    "does not score a pure beep starting %i samples after capture begins",
    async (leading) => {
      const f = fixture();
      if (leading) f.feed(new Float32Array(leading));
      f.feed(tone(440).subarray(0, 5120));
      f.flush();
      await f.capture.uploadChain;
      expect(f.transcribe).not.toHaveBeenCalled();
      expect(f.results).toEqual([]);
      expect(f.rejected).toHaveBeenCalledOnce();
      f.feed(syllable());
      f.flush();
      await f.capture.uploadChain;
      expect(f.results).toHaveLength(1);
    },
  );
  it.each([0, 320, 2560])(
    "does not score a beep cut off by Stop after %i quiet samples",
    async (leading) => {
      for (const hz of [100, 190, 440, 1000]) {
        for (const trailing of [0, 320]) {
          const f = fixture();
          if (leading) f.feed(new Float32Array(leading));
          f.feed(
            tone(hz)
              .subarray(0, 5120)
              .map((x) => Math.round(x * 32767) / 32768),
          );
          if (trailing) f.feed(new Float32Array(trailing));
          await finishCapture(f.rec);
          expect(f.transcribe).not.toHaveBeenCalled();
          expect(f.results).toEqual([]);
          expect(f.rejected).toHaveBeenCalledOnce();
        }
      }
    },
  );
  it("preserves a falling amplitude and a soft onset across frames on Stop", async () => {
    const signal = tone(125).subarray(0, 5120);
    const onset = signal.slice();
    const word = syllable().subarray(3840, 4160);
    for (let i = 0; i < word.length; i++) onset[1760 + i] += word[i] * 0.08;
    for (const clip of [
      signal.map((x, i) => x * (1 - (0.1 * i) / signal.length)),
      onset,
    ]) {
      const f = fixture();
      f.feed(clip);
      await finishCapture(f.rec);
      expect(f.rejected).not.toHaveBeenCalled();
      expect(f.transcribe).toHaveBeenCalledOnce();
    }
  });
  it.each([44_100, 48_000])(
    "checks the input before resampling at %i Hz on Stop without losing speech",
    async (sampleRate) => {
      const input = {
        connect: vi.fn(),
        disconnect: vi.fn(),
        onaudioprocess: null as ((e: AudioProcessingEvent) => void) | null,
      };
      vi.stubGlobal(
        "AudioContext",
        class {
          sampleRate = sampleRate;
          state = "running";
          createMediaStreamSource = () => input;
          createGain = () => ({ gain: { value: 0 }, connect: vi.fn() });
          createScriptProcessor = () => input;
          close = async () => {};
        },
      );
      vi.stubGlobal("MediaStream", class {});
      const word = syllable().subarray(3840, 7040);
      for (const withVoice of [false, true]) {
        const f = fixture();
        const state = f.rec as unknown as {
          wsDisabledForRun: boolean;
          openAudioGraph: (track: MediaStreamTrack) => Promise<boolean>;
        };
        state.wsDisabledForRun = true;
        const track = {
          readyState: "live",
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        } as unknown as MediaStreamTrack;
        expect(await state.openAudioGraph(track)).toBe(true);
        for (let pos = 0; pos + 512 <= sampleRate * 0.32; pos += 512) {
          const pcm = Float32Array.from({ length: 512 }, (_, i) => {
            const time = (pos + i) / sampleRate;
            const index = Math.floor((time - 0.08) * 16000);
            const voice = withVoice ? (word[index] ?? 0) * 0.08 : 0;
            return 0.07 * Math.sin(2 * Math.PI * 440 * time) + voice;
          });
          input.onaudioprocess!({
            inputBuffer: { getChannelData: () => pcm },
          } as unknown as AudioProcessingEvent);
        }
        await finishCapture(f.rec);
        expect(f.transcribe).toHaveBeenCalledTimes(withVoice ? 1 : 0);
        expect(f.rejected).toHaveBeenCalledTimes(withVoice ? 0 : 1);
      }
    },
  );
  it("ignores a late socket final for a beep cut off by Stop", async () => {
    const { f, ws, controls } = await socketFixture();
    f.feed(tone(440).subarray(0, 5120));
    const ending = finishCapture(f.rec);
    const turn = controls.find((c) => c.type === "flush")!;
    ws.reply({ type: "final", turn_id: turn.turn_id, text: "tôi rồi" });
    await ending;
    expect(f.rejected).toHaveBeenCalledOnce();
    expect(f.transcribe).not.toHaveBeenCalled();
    expect(f.results).toEqual([]);
  });
  it("keeps short speech, weak harmonics and pitch changes on Stop", async () => {
    const word = syllable().subarray(3840, 7040);
    const single = tone(190).subarray(0, 5120);
    const harmonic = tone(380);
    const mixed = single.slice();
    for (let i = 0; i < 640; i++) mixed[4480 + i] += word[i] * 0.08;
    const changed = single.slice();
    changed.set(tone(205).subarray(0, 2560), 2560);
    for (const signal of [
      word,
      mixed,
      changed,
      single.map((v, i) => v + 0.01 * harmonic[i]),
    ]) {
      const f = fixture();
      f.feed(signal);
      await finishCapture(f.rec);
      expect(f.rejected).not.toHaveBeenCalled();
      expect(f.transcribe).toHaveBeenCalledOnce();
      expect(f.results).toHaveLength(1);
    }
  });
  it("keeps a quiet syllable mixed into the first short tone", async () => {
    const f = fixture();
    const mixed = tone(190).slice(0, 5120);
    const word = syllable().subarray(3840, 7040);
    for (let i = 0; i < word.length; i++) mixed[i + 1600] += word[i] * 0.08;
    f.feed(mixed);
    f.flush();
    await f.capture.uploadChain;
    expect(f.rejected).not.toHaveBeenCalled();
    expect(f.results).toHaveLength(1);
  });
  it("drops a live tone over WebSocket and accepts speech in the same turn", async () => {
    const { f, ws, controls } = await socketFixture();
    f.rec.interimResults = true;
    const heard = vi.fn();
    f.rec.onresult = (ev) => {
      const item = ev.results[ev.resultIndex];
      heard(item.isFinal, item[0].transcript);
    };
    f.feed(tone(440).subarray(0, 5120));
    const turn = controls.find((c) => c.type === "start")!.turn_id;
    ws.reply({ type: "interim", turn_id: turn, text: "tôi" });
    expect(heard).not.toHaveBeenCalled();
    f.feed(syllable().subarray(3840, 7040));
    ws.reply({ type: "interim", turn_id: turn, text: "thức" });
    expect(heard).toHaveBeenCalledWith(false, "thức");
    f.flush();
    ws.reply({ type: "final", turn_id: turn, text: "thức" });
    await f.capture.uploadChain;
    expect(heard).toHaveBeenLastCalledWith(true, "thức");
    expect(f.transcribe).not.toHaveBeenCalled();
    expect(f.rejected).not.toHaveBeenCalled();
  });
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
    const { f, ws, controls } = await socketFixture();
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
