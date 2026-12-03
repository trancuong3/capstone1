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
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const track = { readyState: "live", enabled: true, muted: false };
    const analyser = {
      fftSize: 0,
      disconnect() {},
      getFloatTimeDomainData(samples: Float32Array) {
        samples.fill(0);
        // One audible 40 ms block halfway through this delayed callback.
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
    const stop = monitorSingingTrack(
      { getAudioTracks: () => [track] } as unknown as MediaStream,
      () => clock,
      observe,
      classifier,
      context,
    );
    try {
      clock += 600;
      vi.advanceTimersByTime(50);
      expect(observe.mock.calls[0]).toEqual([1000, 1040, "quiet"]);
      expect(observe.mock.calls.at(-1)?.[1]).toBe(1600);
      expect(
        observe.mock.calls.some(([, , activity]) => activity === "voice"),
      ).toBe(true);
      track.muted = true;
      clock += 50;
      vi.advanceTimersByTime(50);
      expect(observe.mock.calls.at(-1)?.[2]).toBe("uncertain");
      observe.mockClear();
      clock += 3000;
      vi.advanceTimersByTime(50);
      expect(observe).not.toHaveBeenCalled();
    } finally {
      stop();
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
    expect(signal.sample(frame(0), 200)).toBe("uncertain");
    expect(signal.sample(frame(0), 500)).toBe("quiet");
    // A new device/session must establish its own functioning input.
    expect(new SingingSignalClassifier().sample(frame(0), 1000)).toBe(
      "uncertain",
    );
  });
  it("calibrates quiet input, detects voice and keeps soft or disconnected input uncertain", () => {
    const signal = new SingingSignalClassifier();
    expect(signal.sample(frame(0.0002), 0)).toBe("uncertain");
    for (let t = 50; t < 400; t += 50) signal.sample(frame(0.0002), t);
    expect(signal.sample(frame(0.0002), 400)).toBe("quiet");
    expect(signal.sample(frame(0.04), 450)).toBe("voice");
    expect(signal.sample(frame(0.0002), 500)).toBe("uncertain");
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
});
