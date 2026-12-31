import { afterEach, describe, expect, it, vi } from "vitest";
import { observeRenderedPlayback } from "@/lib/reading/rendered-playback-reference";

function speaker(rate = 16_000, seconds = 3) {
  const data = Float32Array.from(
    { length: rate * seconds },
    (_, i) => 0.17 * Math.sin(0.15 + i * 0.16 + i * i * 1e-6),
  );
  let cursor = 0;
  const analyser = {
    fftSize: 0,
    getFloatTimeDomainData: vi.fn((target: Float32Array) => {
      target.fill(0);
      const part = data.subarray(Math.max(0, cursor - target.length), cursor);
      target.set(part, target.length - part.length);
    }),
    disconnect: vi.fn(),
  };
  const context = {
    sampleRate: rate,
    state: "running",
    currentTime: 0,
    createAnalyser: vi.fn(() => analyser),
  };
  const source = { context, connect: vi.fn(), disconnect: vi.fn() };
  const monitor = observeRenderedPlayback(
    source as unknown as MediaElementAudioSourceNode,
  );
  const step = (frames: number, drift = 0) => {
    cursor = frames;
    context.currentTime = (frames + drift) / rate;
  };
  return { source, analyser, data, context, monitor, step };
}

afterEach(() => vi.useRealTimers());

describe("local TTS output for pitch-preserving changes", () => {
  it("observes a slower lesson beyond four seconds only while playback is continuous", () => {
    vi.useFakeTimers();
    const { monitor, step, data } = speaker(16_000, 6);
    for (let frame = 12_000; frame <= 84_000; frame += 12_000) {
      step(frame);
      vi.advanceTimersByTime(790);
    }
    const rendered = monitor?.finish(true);
    expect(rendered?.length).toBe(84_000);
    expect(rendered?.every((v, i) => v === data[i])).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([-128, 0, 128])(
    "joins the actual waveform across %i samples of clock drift",
    (drift) => {
      vi.useFakeTimers();
      const { source, analyser, data, monitor, step } = speaker();
      step(12_544, drift);
      vi.advanceTimersByTime(790);
      step(23_808);
      vi.advanceTimersByTime(790);
      step(38_016, -drift);
      const out = monitor?.finish(true);
      expect(out?.length).toBe(38_016);
      expect(out?.every((v, i) => v === data[i])).toBe(true);
      expect(source.disconnect).toHaveBeenCalledExactlyOnceWith(analyser);
      expect(analyser.disconnect).toHaveBeenCalledOnce();
      expect(monitor?.finish(true)).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it("never creates evidence from a switched, stalled or suspended player", () => {
    vi.useFakeTimers();
    for (const kind of [
      "switched",
      "stalled",
      "suspended",
      "silent",
      "broken",
    ]) {
      const { monitor, source, analyser, step, context } = speaker();
      if (kind === "suspended") context.state = "suspended";
      if (kind === "broken")
        analyser.getFloatTimeDomainData.mockImplementationOnce(() => {
          throw new Error("audio unavailable");
        });
      step(kind === "stalled" ? 41000 : kind === "silent" ? 0 : 7000);
      expect(monitor?.finish(kind !== "switched")).toBeNull();
      expect(source.disconnect).toHaveBeenCalledWith(analyser);
      expect(vi.getTimerCount()).toBe(0);
    }
  });
  it("leaves the existing gain connected when the side output is unavailable", () => {
    const source = {
      context: {
        sampleRate: 48000,
        state: "running",
        createAnalyser: () => {
          throw new Error("unsupported");
        },
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    expect(
      observeRenderedPlayback(source as unknown as MediaElementAudioSourceNode),
    ).toBeUndefined();
    expect(source.disconnect).not.toHaveBeenCalled();
  });
});
