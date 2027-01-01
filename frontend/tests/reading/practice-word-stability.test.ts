import { describe, expect, it, vi } from "vitest";
import { isUnstablePracticeWord } from "@/lib/reading/practice-word-stability";

function sample(target = "nghiêng", heard = "nhưng") {
  const transcribeSamples = vi.fn(async () => ({
    text: "nhưng",
    decodeMs: 80,
  }));
  const controller = new AbortController();
  const samples = new Float32Array(8000).fill(0.125);
  const options = {
    client: { transcribeSamples },
    samples,
    target,
    heard,
    signal: controller.signal,
    voicedDurationMs: 270,
  };
  return { transcribeSamples, controller, options };
}

describe("local single-word stability", () => {
  it.each([
    ["mẹ", "Mẹ!"],
    ["mốt", "một"],
    ["thức", "thách thức"],
    ["hai mươi mốt", "hát như một"],
    ["thức", ""],
    ["mốt", "một mốt"],
  ])(
    "does not repeat an ineligible decode for %s / %s",
    async (target, heard) => {
      const { options, transcribeSamples } = sample(target, heard);
      expect(await isUnstablePracticeWord(options)).toBe(false);
      expect(transcribeSamples).not.toHaveBeenCalled();
    },
  );

  it("keeps a consistent mismatch and preserves the original samples and VAD duration", async () => {
    const { options, transcribeSamples } = sample();
    transcribeSamples.mockResolvedValueOnce({ text: "NHƯNG.", decodeMs: 80 });
    expect(await isUnstablePracticeWord(options)).toBe(false);
    expect(transcribeSamples).toHaveBeenCalledTimes(1);
    expect(transcribeSamples).toHaveBeenCalledWith(expect.any(Float32Array), {
      signal: options.signal,
      voicedDurationMs: 270,
      timeoutMs: 1500,
      initTimeoutMs: 1500,
    });
    expect(options.samples).toEqual(new Float32Array(8000).fill(0.125));
  });

  it("does not convert a conflicting second result to a pass even if it matches the target", async () => {
    const { options, transcribeSamples } = sample();
    transcribeSamples.mockResolvedValueOnce({ text: "nghiêng", decodeMs: 50 });
    expect(await isUnstablePracticeWord(options)).toBe(true);
    expect(transcribeSamples).toHaveBeenCalledTimes(1);
  });

  it("withholds an unconfirmed penalty after a timeout or cancellation", async () => {
    const { options, transcribeSamples, controller } = sample();
    transcribeSamples.mockRejectedValueOnce(
      new DOMException("timeout", "TimeoutError"),
    );
    expect(await isUnstablePracticeWord(options)).toBe(true);
    controller.abort();
    expect(await isUnstablePracticeWord(options)).toBe(true);
    expect(transcribeSamples).toHaveBeenCalledTimes(1);
  });

  it("drops a result that arrives after the child has left", async () => {
    const { options, transcribeSamples, controller } = sample();
    transcribeSamples.mockImplementationOnce(async () => {
      controller.abort();
      return { text: "nhưng", decodeMs: 70 };
    });
    expect(await isUnstablePracticeWord(options)).toBe(true);
  });
});
