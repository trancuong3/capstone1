import { afterEach, describe, expect, it, vi } from "vitest";
import type { SpeechService } from "@/lib/api/speech-service";
import { LocalSegmentSpeechRecognition } from "@/lib/reading/local-segment-speech-recognition";
import {
  detectSpeechActivity,
  INITIAL_NOISE_FLOOR,
  SpeechBandMeter16k,
} from "@/lib/reading/speech-band-meter";

function tone(
  hz: number,
  amplitude: number,
  length = 320,
  offset = 0,
  sampleRate = 16000,
) {
  return Float32Array.from(
    { length },
    (_, i) =>
      amplitude * Math.sin((2 * Math.PI * hz * (i + offset)) / sampleRate),
  );
}
function levels(samples: Float32Array) {
  let peak = 0;
  let sum = 0;
  for (const x of samples) {
    peak = Math.max(peak, Math.abs(x));
    sum += x * x;
  }
  return [Math.sqrt(sum / samples.length), peak] as const;
}

describe("Meter for capture activity only", () => {
  it.each([0, 30, 50, 60])(
    "rejects sustained %i Hz background sound without changing the samples",
    (hz) => {
      const meter = new SpeechBandMeter16k();
      for (let i = 0; i < 38; i++) {
        const input = hz
          ? tone(hz, 0.024, 320, i * 320)
          : new Float32Array(320).fill(0.024);
        const copy = input.slice();
        meter.measure(input);
        const [rms, peak] = levels(input);
        expect(input.every((sample, j) => sample === copy[j])).toBe(true);
        expect(
          detectSpeechActivity(rms, peak, INITIAL_NOISE_FLOOR).isOnsetFrame,
        ).toBe(true);
        const decision = detectSpeechActivity(
          rms,
          peak,
          INITIAL_NOISE_FLOOR,
          meter,
        );
        if (i >= 2) expect(decision.isVoicedFrame).toBe(false);
        expect(decision.isOnsetFrame).toBe(false);
      }
    },
  );
  it.each([100, 110, 135, 180, 260, 370, 650, 3200, 6900])(
    "keeps a quiet %i Hz test signal",
    (hz) => {
      const meter = new SpeechBandMeter16k();
      const input = tone(hz, 0.0065);
      meter.measure(input);
      const [rms, peak] = levels(input);
      const decision = detectSpeechActivity(
        rms,
        peak,
        INITIAL_NOISE_FLOOR,
        meter,
      );
      expect(decision.isOnsetFrame).toBe(true);
      expect(decision.rms).toBe(rms);
    },
  );
  it("separates very short voiced bursts over an unbroken hum", () => {
    const meter = new SpeechBandMeter16k();
    let floor = INITIAL_NOISE_FLOOR;
    for (let i = 0; i < 66; i++) {
      const mix = tone(50, 0.02, 320, i * 320);
      const voice = i >= 25 && i < 30;
      if (voice) {
        const phrase = tone(195, 0.008, 320, i * 320);
        for (let j = 0; j < mix.length; j++) mix[j] += phrase[j];
      }
      meter.measure(mix);
      const [rms, peak] = levels(mix);
      const d = detectSpeechActivity(rms, peak, floor, meter);
      if (i < 25 || i >= 32) expect(d.isOnsetFrame).toBe(false);
      if (voice) expect(d.isOnsetFrame).toBe(true);
      if (!d.isOnsetFrame) floor = d.quietFloor;
    }
  });
  it("is independent of chunk boundaries and does not ring into an empty frame", () => {
    const whole = new SpeechBandMeter16k();
    const split = new SpeechBandMeter16k();
    const x = tone(69, 0.1, 832);
    whole.measure(x);
    const expected = whole.rms ** 2 * x.length;
    let energy = 0;
    for (const [start, end] of [
      [0, 1],
      [1, 3],
      [3, 230],
      [230, 432],
      [432, 832],
    ]) {
      split.measure(x.subarray(start, end));
      energy += split.rms ** 2 * (end - start);
    }
    expect(energy).toBeCloseTo(expected, 11);
    split.measure(new Float32Array(320));
    expect(detectSpeechActivity(0, 0, 0.0009, split).isVoicedFrame).toBe(false);
    split.measure(new Float32Array([NaN, Infinity, -Infinity]));
    split.measure(tone(200, 0.1));
    expect(Number.isFinite(split.rms)).toBe(true);
  });
});

interface TestCapture {
  oncapturechange: ((ready: boolean) => void) | null;
  active: boolean;
  wsDisabledForRun: boolean;
  inSpeech: boolean;
  speechChunks: Float32Array[];
  capturedSamples: number;
  segmentClippedSamples: number;
  openAudioGraph: () => Promise<boolean>;
  teardownAudioGraph: () => void;
  detachLifecycleListeners: () => void;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Both live browser capture paths", () => {
  it.each([
    [true, 48000],
    [false, 44100],
    [true, 16000],
    [false, 16000],
  ] as const)(
    "rejects hum but retains raw clips, original duration and pre-roll (worklet=%s, rate=%i)",
    async (worklet, rate) => {
      let deliver: (samples: Float32Array, offset: number) => void = () => {
        throw Error("Missing capture callback");
      };
      const noop = () => {};
      const graphNode = { connect: noop, disconnect: noop };
      const fakeTrack = {
        stop: vi.fn(),
        addEventListener: noop,
        removeEventListener: noop,
      };
      const old = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
      const getUserMedia = vi.fn(async () => ({
        getAudioTracks: () => [fakeTrack],
        getTracks: () => [fakeTrack],
      }));
      Object.defineProperty(navigator, "mediaDevices", {
        value: { getUserMedia },
        configurable: true,
      });
      const addModule = vi.fn(async () => {});
      class StubAudioContext {
        sampleRate = rate;
        state = "running";
        audioWorklet = { addModule };
        createMediaStreamSource = () => graphNode;
        createGain = () => ({ ...graphNode, gain: { value: 0 } });
        createScriptProcessor = () => {
          const node = {
            ...graphNode,
            onaudioprocess: null as null | ((event: unknown) => void),
          };
          deliver = (samples) =>
            node.onaudioprocess?.({
              inputBuffer: { getChannelData: () => samples },
            });
          return node;
        };
        close = async () => {};
      }
      class StubWorklet {
        port = { onmessage: null as null | ((event: unknown) => void) };
        constructor() {
          deliver = (samples, firstFrame) =>
            this.port.onmessage?.({ data: { samples, firstFrame } });
        }
        connect = noop;
        disconnect = noop;
      }
      vi.stubGlobal(
        "URL",
        class extends URL {
          static createObjectURL = () => "blob:fake";
          static revokeObjectURL = noop;
        },
      );
      vi.stubGlobal("AudioContext", StubAudioContext);
      vi.stubGlobal("AudioWorkletNode", worklet ? StubWorklet : undefined);
      const capture = new LocalSegmentSpeechRecognition(
        {} as SpeechService,
      ) as unknown as TestCapture;
      capture.active = true;
      capture.wsDisabledForRun = true;
      const captureChanged = vi.fn();
      capture.oncapturechange = captureChanged;
      try {
        expect(await capture.openAudioGraph()).toBe(true);
        expect(captureChanged).not.toHaveBeenCalled();
        expect(addModule).toHaveBeenCalledTimes(worklet ? 1 : 0);
        expect(getUserMedia).toHaveBeenCalledWith({
          audio: {
            noiseSuppression: true,
            echoCancellation: true,
            autoGainControl: true,
          },
        });
        const length = worklet ? rate / 50 : 512;
        let offset = 0;
        for (let i = 0; i < 50; i++) {
          deliver(tone(50, 0.018, length, offset, rate), offset);
          offset += length;
        }
        expect(capture.inSpeech).toBe(false);
        expect(captureChanged).toHaveBeenCalledExactlyOnceWith(true);
        const loud = tone(240, 0.09, length, offset, rate);
        deliver(loud, offset);
        offset += length;
        expect(capture.inSpeech).toBe(true);
        expect(capture.speechChunks.length).toBeGreaterThanOrEqual(2);
        const preRoll = capture.speechChunks[0];
        expect(preRoll.length).toBeLessThanOrEqual(7200);
        expect(levels(preRoll)[0]).toBeGreaterThan(0.009);
        if (rate === 16000) expect(capture.speechChunks.at(-1)).toEqual(loud);
        expect(
          Math.abs(capture.capturedSamples - (16000 * offset) / rate),
        ).toBeLessThan(3);
        deliver(tone(240, 1.12, length, offset, rate), offset);
        expect(capture.segmentClippedSamples).toBeGreaterThan(0);
      } finally {
        capture.teardownAudioGraph();
        capture.detachLifecycleListeners();
        if (old) Object.defineProperty(navigator, "mediaDevices", old);
        else Reflect.deleteProperty(navigator, "mediaDevices");
      }
      expect(fakeTrack.stop).toHaveBeenCalledOnce();
    },
  );
});
