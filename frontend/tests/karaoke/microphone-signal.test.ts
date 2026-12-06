import { describe, expect, it, vi } from "vitest";
import {
  monitorSingingTrack,
  SingingSignalClassifier,
} from "@/lib/karaoke/microphone-signal";

function frame(amplitude: number) {
  return Float32Array.from(
    { length: 1024 },
    (_, i) => amplitude * Math.sin(i / 4),
  );
}

describe("singing signal evidence", () => {
  it("reads quiet and voice from the PCM history when a mobile timer is delayed", () => {
    vi.useFakeTimers();
    let clock = 1000;
    let hasVoiceInHistory = true;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const track = { readyState: "live", enabled: true, muted: false };
    const analyser = {
      fftSize: 0,
      disconnect() {},
      getFloatTimeDomainData(samples: Float32Array) {
        samples.fill(0);
        // One audible 40 ms block halfway through this delayed callback.
        if (hasVoiceInHistory)
          samples.fill(0.04, samples.length - 4800, samples.length - 4160);
      },
    };
    const context = {
      state: "running",
      sampleRate: 16000,
      get currentTime() {
        return clock / 1000;
      },
      createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
      createAnalyser: () => analyser,
    } as unknown as AudioContext;
    const classifier = new SingingSignalClassifier();
    classifier.sample(frame(0.04), 0);
    const observe = vi.fn();
    const monitor = monitorSingingTrack(
      { getAudioTracks: () => [track] } as unknown as MediaStream,
      () => clock,
      observe,
      classifier,
      context,
    )!;
    try {
      clock += 600;
      vi.advanceTimersByTime(50);
      expect(observe.mock.calls[0]).toEqual([1000, 1040, "quiet"]);
      expect(observe.mock.calls.at(-1)).toEqual([1320, 1360, "voice"]);
      observe.mockClear();
      hasVoiceInHistory = false;
      clock += 100;
      vi.advanceTimersByTime(50);
      expect(observe.mock.calls[0]).toEqual([1360, 1400, "quiet"]);
      expect(observe.mock.calls.at(-1)).toEqual([1680, 1700, "quiet"]);
      track.muted = true;
      clock += 50;
      vi.advanceTimersByTime(50);
      expect(observe.mock.calls.at(-1)?.[2]).toBe("uncertain");
      observe.mockClear();
      clock += 3000;
      vi.advanceTimersByTime(50);
      expect(observe).not.toHaveBeenCalled();
    } finally {
      monitor.stop();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
  it("recognizes stopping after audible singing with a normal microphone noise floor", () => {
    const signal = new SingingSignalClassifier();
    for (let t = 0; t < 1000; t += 50) signal.sample(frame(0.04), t);
    expect(signal.sample(frame(0.002), 1400)).toBe("quiet");
    expect(signal.sample(frame(0.02), 1450)).toBe("voice");
  });

  it("accepts noise-suppressed zeros only after the same input has carried voice", () => {
    const signal = new SingingSignalClassifier();
    expect(signal.sample(frame(0), 0)).toBe("uncertain");
    signal.sample(frame(0.04), 100);
    expect(signal.sample(frame(0), 200)).toBe("pending-quiet");
    expect(signal.sample(frame(0), 500)).toBe("quiet");
    // A new device/session must establish its own functioning input.
    expect(new SingingSignalClassifier().sample(frame(0), 1000)).toBe(
      "uncertain",
    );
  });
  it("calibrates quiet input, detects voice and keeps soft or disconnected input uncertain", () => {
    const signal = new SingingSignalClassifier();
    expect(signal.sample(frame(0.0002), 0)).toBe("pending-quiet");
    for (let t = 50; t < 400; t += 50) signal.sample(frame(0.0002), t);
    expect(signal.sample(frame(0.0002), 400)).toBe("quiet");
    expect(signal.sample(frame(0.04), 450)).toBe("voice");
    expect(signal.sample(frame(0.0002), 500)).toBe("pending-quiet");
    expect(signal.sample(frame(0.002), 1000)).toBe("quiet");
    expect(signal.sample(frame(0), 1050)).toBe("quiet");
    expect(new SingingSignalClassifier().sample(frame(0.002), 1100)).toBe(
      "uncertain",
    );
  });

  it("never learns clipped audio or opening singing as silence", () => {
    const signal = new SingingSignalClassifier();
    for (let t = 0; t < 1000; t += 50) {
      expect(signal.sample(frame(0.1), t)).not.toBe("quiet");
    }
    expect(signal.sample(new Float32Array(1024).fill(1), 1100)).toBe(
      "uncertain",
    );
    expect(signal.sample(new Float32Array([NaN]), 1150)).toBe("uncertain");
  });

  it("includes the start of a confirmed silence without crediting an interrupted quiet run", () => {
    vi.useFakeTimers();
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const track = { readyState: "live", enabled: true, muted: false };
    let amplitude = 0.04;
    const context = {
      state: "running",
      sampleRate: 16000,
      get currentTime() {
        return clock / 1000;
      },
      createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
      createAnalyser: () => ({
        fftSize: 0,
        disconnect() {},
        getFloatTimeDomainData(samples: Float32Array) {
          samples.fill(amplitude);
        },
      }),
    } as unknown as AudioContext;
    const observe = vi.fn();
    const monitor = monitorSingingTrack(
      { getAudioTracks: () => [track] } as unknown as MediaStream,
      () => clock,
      observe,
      undefined,
      context,
    )!;
    const step = (level: number) => {
      amplitude = level;
      clock += 50;
      vi.advanceTimersByTime(50);
    };
    try {
      step(0.04);
      observe.mockClear();
      step(0);
      expect(observe).not.toHaveBeenCalled();
      step(0.04);
      expect(observe.mock.calls[0]).toEqual([50, 90, "uncertain"]);
      observe.mockClear();
      for (let i = 0; i < 6; i++) step(0);
      expect(observe.mock.calls[0]).toEqual([150, 190, "quiet"]);
      expect(observe.mock.calls.at(-1)?.[1]).toBe(450);
      expect(observe.mock.calls.every(([, , state]) => state === "quiet")).toBe(
        true,
      );
    } finally {
      monitor.stop();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});
