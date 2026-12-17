import { describe, expect, it, vi } from "vitest";

import { reduceSteadyHum16k } from "@/lib/reading/steady-hum";
import { BrowserWasmSttClient } from "@/lib/reading/browser-wasm-stt";

const rate = 16_000;
const sine = (hz: number, i: number) => Math.sin((2 * Math.PI * hz * i) / rate);
const tone = (hz: number, seconds = 2) =>
  Float32Array.from(
    { length: rate * seconds },
    (_, i) => 0.08 * sine(hz, i) + 0.025 * sine(2 * hz, i),
  );
const energy = (x: Float32Array) => x.reduce((sum, v) => sum + v * v, 0);

describe("Conservative hum cancellation", () => {
  it.each([50, 60, 49.89, 60.08])(
    "subtracts a stable %s Hz source with its phase-locked harmonic",
    (hz) => {
      const x = tone(hz);
      const before = energy(x);
      expect(reduceSteadyHum16k(x)).toBe(2);
      expect(energy(x) / before).toBeLessThan(0.001);
    },
  );
  it("keeps an unrelated changing voiced pitch, onset, length and phase", () => {
    const voice = Float32Array.from(
      { length: rate * 2 },
      (_, i) => 0.025 * sine(226 + (22 * i) / rate, i),
    );
    const combined = tone(50);
    combined.forEach((v, i) => (combined[i] = v + voice[i]));
    expect(reduceSteadyHum16k(combined)).toBe(2);
    expect(combined.length).toBe(voice.length);
    const residual = combined.map((v, i) => v - voice[i]);
    expect(energy(residual) / energy(voice)).toBeLessThan(0.005);
  });
  it("protects speech with an isolated faint low tone but still clears a dominant pure buzz", () => {
    const x = Float32Array.from(
      { length: 2 * rate },
      (_, i) => 0.025 * sine(50, i) + 0.09 * sine(213.4, i),
    );
    const original = x.slice();
    expect(reduceSteadyHum16k(x)).toBe(0);
    expect(Buffer.from(x.buffer).equals(Buffer.from(original.buffer))).toBe(
      true,
    );
    const pure = Float32Array.from(
      { length: 2 * rate },
      (_, i) => 0.02 * sine(50, i),
    );
    expect(reduceSteadyHum16k(pure)).toBe(1);
    expect(energy(pure)).toBeLessThan(1e-5);
  });
  it("bypasses short syllables, real pauses, drift, impulses, clipped and nonfinite samples exactly", () => {
    const gap = tone(50);
    gap.fill(0, 500, 920);
    const clipped = tone(60);
    clipped[3200] = 1;
    const invalid = tone(50);
    invalid[120] = NaN;
    const jump = tone(50);
    jump.set(tone(60, 1), rate);
    for (const x of [
      new Float32Array(0),
      tone(0),
      tone(50, 0.65),
      tone(52),
      tone(120),
      tone(162),
      tone(245),
      gap,
      clipped,
      invalid,
      jump,
    ]) {
      const original = x.slice();
      expect(reduceSteadyHum16k(x)).toBe(0);
      expect(Buffer.from(x.buffer).equals(Buffer.from(original.buffer))).toBe(
        true,
      );
    }
  });
  it("conditions only a requested final transfer copy, never interims or surrounding capture", async () => {
    const client = new BrowserWasmSttClient();
    vi.spyOn(client, "init").mockResolvedValue(undefined);
    const sent: Float32Array[] = [];
    const post = vi.fn(async ({ samples }: { samples: Float32Array }) => {
      sent.push(samples);
      return { text: "", decodeMs: 1 };
    });
    Object.defineProperty(client, "postRequest", { value: post });
    const source = tone(50);
    const original = source.slice();
    await client.transcribeSamples(source);
    await client.transcribeSamples(source, {
      reduceSteadyHum: true,
      interim: true,
    });
    await client.transcribeSamples(source, {
      reduceSteadyHum: true,
      sampleRate: 48000,
    });
    await client.transcribeSamples(source, {
      reduceSteadyHum: true,
      interim: false,
    });
    expect(sent.map((x) => x === source)).toEqual([false, false, false, false]);
    for (const x of [source, ...sent.slice(0, 3)])
      expect(energy(x)).toBe(energy(original));
    expect(energy(sent[3])).toBeLessThan(1e-5);
  });
});
