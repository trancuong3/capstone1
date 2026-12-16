// @vitest-environment node
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPreviewActivity,
  deferRollingPreview,
  PREVIEW_INTEGRITY,
  PREVIEW_MODEL,
  PreviewActivity,
} from "@/lib/reading-lab/speech-preview-activity";
import { SpeechPreRoll } from "@/lib/reading/speech-pre-roll";

const bytes = Uint8Array.from(readFileSync("public" + PREVIEW_MODEL));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Experimental voice activity for preview cadence", () => {
  it("never delays the first preview, pause boundary, regular retry or speech", () => {
    expect(deferRollingPreview(true, 0, 3800, false)).toBe(false);
    expect(deferRollingPreview(true, 3800, 3800, true)).toBe(false);
    expect(deferRollingPreview(true, 3800, 8000, false)).toBe(false);
    expect(deferRollingPreview(false, 3800, 3800, false)).toBe(false);
    expect(deferRollingPreview(true, 3800, 3800, false)).toBe(true);
  });

  it("ignores failed and corrupt assets, then shares only code between captures", async () => {
    expect(PREVIEW_INTEGRITY).toBe(
      "sha256-" + createHash("sha256").update(bytes).digest("base64"),
    );
    expect(
      WebAssembly.Module.imports(await WebAssembly.compile(bytes)),
    ).toEqual([]);
    const get = vi
      .fn()
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce(new Response("oops"))
      .mockResolvedValueOnce(new Response(new Uint8Array(bytes.length)))
      .mockResolvedValueOnce(new Response(bytes));
    vi.stubGlobal("fetch", get);
    for (let i = 0; i < 3; i++)
      expect(await createPreviewActivity()).toBeNull();
    const [a, b] = await Promise.all([
      createPreviewActivity(),
      createPreviewActivity(),
    ]);
    expect(get).toHaveBeenCalledTimes(4);
    expect(get).toHaveBeenLastCalledWith(
      PREVIEW_MODEL,
      expect.objectContaining({
        integrity: PREVIEW_INTEGRITY,
        mode: "same-origin",
        credentials: "omit",
        redirect: "error",
      }),
    );
    expect(a).toBeInstanceOf(PreviewActivity);
    expect(b).not.toBe(a);
    const silence = new Float32Array(7680);
    expect(a?.quiet(silence.subarray(0, -1))).toBe(false);
    expect(a?.quiet(silence.subarray(-1))).toBe(true);
    expect(b?.quiet(silence.subarray(0, 1))).toBe(false);
    const before = silence.slice();
    for (let i = 1; i < silence.length; i += 173)
      b?.quiet(silence.subarray(i, i + 173));
    expect(b?.quiet(new Float32Array(0))).toBe(true);
    expect(silence.every((v, i) => v === before[i])).toBe(true);
  });

  it("reacts on the next voiced frame, even after variable callback sizes", () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const received: number[][] = [];
    const predict = vi.fn((): number => {
      received.push(Array.from(new Float32Array(memory.buffer, 0, 256)));
      return received.length === 31 ? 0.5 : 0.1;
    });
    const model = new PreviewActivity({
      exports: { memory, input: () => 0, predict },
    } as WebAssembly.Instance);
    const input = Float32Array.from({ length: 7936 }, (_, i) => i / 8192);
    let offset = 0;
    for (const size of [47, 1, 511, 81, 4020, 3020]) {
      expect(model.quiet(input.subarray(offset, offset + size))).toBe(
        offset + size >= 7680,
      );
      offset += size;
    }
    expect(offset).toBe(7680);
    expect(model.quiet(input.subarray(offset))).toBe(false);
    expect(received.flat()).toEqual(Array.from(input));
    expect(predict).toHaveBeenCalledTimes(31);
    predict.mockImplementationOnce(() => NaN);
    expect(model.quiet(input)).toBe(false);
    expect(model.quiet(input)).toBe(false);
    expect(predict).toHaveBeenCalledTimes(32);
  });
});

describe("Rolling pre-speech samples", () => {
  it("retains the exact tail through short, wrapped and oversized chunks", () => {
    for (const capacity of [1, 19, 7200]) {
      const queue = new SpeechPreRoll(capacity);
      let original: number[] = [];
      let offset = 0;
      let previous: Float32Array | undefined;
      let expectedPrevious: number[] = [];
      for (const length of [
        0, 1, 128, 71, 512, 7201, 513, 320, 1441, 6019, 200, 7200, 135,
      ]) {
        const frame = Float32Array.from({ length }, (_, i) => i + offset);
        offset += length;
        original = original.concat(Array.from(frame)).slice(-capacity);
        queue.append(frame);
        frame.fill(-1);
        expect(queue.length).toBe(original.length);
        if (previous) expect(Array.from(previous)).toEqual(expectedPrevious);
        if (
          length === 71 ||
          length === 7201 ||
          length === 200 ||
          length === 135
        ) {
          previous = queue.drain();
          expect(Array.from(previous)).toEqual(original);
          expectedPrevious = original;
          original = [];
          expect(queue.length).toBe(0);
        }
      }
      queue.append(Float32Array.of(1, 2, 3));
      queue.clear();
      expect(queue.drain().length).toBe(0);
    }
  });
});
