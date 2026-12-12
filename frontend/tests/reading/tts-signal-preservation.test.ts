import fs from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

// Exercise the actual worker DSP on known PCM, without a model/provider mock.
const source = fs.readFileSync("public/workers/sherpa-tts-worker.js", "utf8");
const context = vm.createContext({ self: {}, console, Float32Array });
vm.runInContext(source, context);
const normalize = (samples: Float32Array) => {
  context.inputSignal = samples;
  return vm.runInContext(
    "trimAndNormalizeFloat32(inputSignal, 22050)",
    context,
  ) as Float32Array;
};
describe("TTS signal preservation", () => {
  it("retains quiet consonant onset and release instead of replacing them with silence", () => {
    const sr = 22050;
    const samples = new Float32Array(Math.round(sr * 0.3));
    for (let i = 0; i < samples.length; i++) {
      const seconds = i / sr;
      const amplitude = seconds >= 0.04 && seconds < 0.24 ? 0.2 : 0.0015;
      samples[i] = amplitude * Math.sin(2 * Math.PI * 1700 * seconds);
    }
    const result = normalize(samples);
    // The baseline cuts these 40ms/60ms regions completely at threshold=.0025.
    const quietSamples = [...result].filter(
      (v) => Math.abs(v) > 0.0002 && Math.abs(v) < 0.008,
    );
    expect(quietSamples.length).toBeGreaterThan(1000);
    expect(result.length).toBeGreaterThanOrEqual(samples.length);
    expect(Math.max(...result.map(Math.abs))).toBeLessThan(0.9);
  });
});
