import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  addHiss,
  compareOnDevice,
  noiseReductionDb,
} from "@/lib/reading-lab/listening-comparison";
import {
  editCount,
  PREVIEW_TEXT,
  transcribeTracks,
} from "@/lib/reading-lab/transcribe-comparison";
import {
  ACTIVITY_ROWS,
  REGIONAL_TRIALS,
  AGREEMENT,
  PHONE_ORIENTATION,
  NOISE_GROUPS,
  NOISE_TRIALS,
} from "@/lib/reading-lab/noise-results";
import {
  checkExampleSpeech,
  describeProbe,
} from "@/lib/reading-lab/speech-probe";

class LocalWorker {
  onmessage: ((m: { data: unknown }) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  terminate = vi.fn();
  postMessage = vi.fn();
  constructor() {
    instances.push(this);
  }
}
const instances: LocalWorker[] = [];
afterEach(() => {
  instances.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("A/B test of local teacher audio", () => {
  it("counts real samples on the last frame, without rounding a short event up to 90 ms", () => {
    const values = new Float32Array(28);
    values.fill(0.5, 25);
    expect(describeProbe(values, 12800 + 1439).start).toBeNull();
    expect(describeProbe(values, 12800 + 1440)).toMatchObject({
      start: 890,
      leadFrames: 0,
      voiceFrames: 3,
    });
    values[0] = NaN;
    expect(() => describeProbe(values, 12800 + 1440)).toThrow();
    expect(() => describeProbe(new Float32Array(32), 12800 + 1440)).toThrow();
  });
  it("compares both detectors on the same 800 ms of noise, including a partial last frame", () => {
    const frames = new Float32Array(56);
    frames.fill(0.5, 50);
    expect(describeProbe(frames, 12800 + 1439, 256).start).toBeNull();
    expect(describeProbe(frames, 12800 + 1440, 256)).toMatchObject({
      start: 890,
      leadFrames: 0,
      voiceFrames: 6,
      prefixFrames: 50,
      frameMs: 16,
    });
  });
  it("resets the activity threshold after a quiet interval", () => {
    const values = new Float32Array(30);
    values.fill(0.8, 0, 2);
    values[12] = 0.9;
    expect(describeProbe(values, 30 * 512).start).toBeNull();
    values[11] = 0.9;
    expect(describeProbe(values, 30 * 512).start).toBe(384);
  });
  it("isolates local speech checks and cancels a late result", async () => {
    vi.stubGlobal("Worker", LocalWorker);
    const input = new Float32Array(16000);
    const abort = new AbortController();
    const response = checkExampleSpeech(input, abort.signal);
    const task = instances[0];
    expect(task.postMessage.mock.calls[0][0].samples).not.toBe(input);
    abort.abort();
    await expect(response).rejects.toThrow();
    expect(task.terminate).toHaveBeenCalledOnce();
    expect(task.onmessage).toBeNull();
    const failed = checkExampleSpeech(input, new AbortController().signal);
    instances[1].onmessage?.({
      data: { type: "activity", probabilities: Float32Array.of(Infinity) },
    });
    await expect(failed).rejects.toThrow();
    expect(instances[1].terminate).toHaveBeenCalledOnce();
  });
  it("keeps regional, agreement and camera summaries aligned with the paired reports", () => {
    const read = (name: string) =>
      JSON.parse(
        readFileSync(
          resolve(
            process.cwd(),
            "../docs/research/viread-reading-lab",
            name + ".json",
          ),
          "utf8",
        ),
      );
    const regions = read("speech-regions");
    expect(regions.protocol.child_data_verified).toBe(false);
    for (const row of REGIONAL_TRIALS) {
      const group = regions.groups[row.id];
      expect(group.speakers_and_clips).toBe(row.clips);
      expect(group.original.tokens).toBe(row.units);
      expect(group.original.errors).toBe(row.original);
      expect(group.dpdfnet2_mix25.errors).toBe(row.filtered);
      expect(group.filter_minus_original.token_error_ci95_pp).toEqual(
        row.interval,
      );
    }
    const agreement = read("speech-agreement");
    expect(agreement.protocol.revision).toBe(regions.protocol.revision);
    expect(agreement.groups.all.counts).toMatchObject(AGREEMENT);
    const orientation = read("ocr-scan-input");
    const hybrid = read("ocr-scan-hybrid").groups;
    expect(PHONE_ORIENTATION).toEqual({
      count: orientation.count,
      before_correct: orientation.before_correct,
      after_correct: orientation.after_correct,
      pages: hybrid.all.after.pages,
      chars: hybrid.all.after.chars,
      before_errors: hybrid.all.before.errors,
      after_errors: hybrid.all.after.errors,
    });
    expect(hybrid.upright.before).toEqual(hybrid.upright.after);
  });
  it("ties measured activity counts to the offline controls", () => {
    const data = JSON.parse(
      readFileSync(
        resolve(
          process.cwd(),
          "../docs/research/viread-reading-lab/speech-vad.json",
        ),
        "utf8",
      ),
    );
    const names = ["extra_ambient", "fleurs", "short", "other_voice_only"];
    expect(names.map((k) => data.counts[k].clips)).toEqual([200, 360, 16, 16]);
    const earshot = JSON.parse(
      readFileSync(
        resolve(
          process.cwd(),
          "../docs/research/viread-reading-lab/speech-earshot.json",
        ),
        "utf8",
      ),
    );
    expect(names.map((k) => earshot.counts[k].clips)).toEqual([
      200, 360, 16, 16,
    ]);
    for (const [id, , ...counts] of ACTIVITY_ROWS) {
      const report = id.startsWith("earshot") ? earshot : data;
      expect(names.map((k) => report.counts[k][id])).toEqual(counts);
    }
  });
  it("counts Vietnamese tones and repeats after Unicode normalization", () => {
    expect(editCount(PREVIEW_TEXT.normalize("NFD").toUpperCase())).toEqual({
      errors: 0,
      count: 17,
    });
    expect(editCount("Mây nghĩ chân", "Mây nghỉ chân.")).toEqual({
      errors: 1,
      count: 3,
    });
    expect(editCount("đọc đọc bài", "đọc bài")).toEqual({
      errors: 1,
      count: 2,
    });
    expect(editCount("")).toEqual({ errors: 17, count: 17 });
  });
  it("measures the unvoiced prefix only and never reports a reduction on silence", () => {
    const dry = new Float32Array(16000).fill(0.02);
    const wet = new Float32Array(16000).fill(0.01);
    wet.fill(0.8, 12800);
    expect(noiseReductionDb(dry, wet)).toBeCloseTo(6.0206, 3);
    expect(noiseReductionDb(wet, dry)).toBeCloseTo(-6.0206, 3);
    expect(noiseReductionDb(dry, new Float32Array(600))).toBeNull();
    expect(noiseReductionDb(new Float32Array(16000), wet)).toBeNull();
    expect(addHiss(dry).every((n, i) => Math.abs(n - dry[i]) <= 0.035001)).toBe(
      true,
    );
    expect(addHiss(dry).subarray(0, 128)).toEqual(
      addHiss(dry).subarray(0, 128),
    );
    expect(dry[0]).toBeCloseTo(0.02);
  });
  it("starts only on demand, transfers a copy, stops on abort, rejects invalid buffers", async () => {
    vi.stubGlobal("Worker", LocalWorker);
    const input = Float32Array.of(0.2, 0.4);
    const controller = new AbortController();
    const progress = vi.fn();
    const result = compareOnDevice("gtcrn", input, controller.signal, progress);
    const worker = instances[0];
    expect(worker.postMessage.mock.calls[0][0].samples).not.toBe(input);
    worker.onmessage?.({ data: { type: "progress", value: 0.3 } });
    expect(progress).toHaveBeenCalledWith(0.3);
    controller.abort();
    await expect(result).rejects.toThrow();
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(worker.onmessage).toBeNull();
    const wrong = compareOnDevice(
      "rnnoise",
      input,
      new AbortController().signal,
      progress,
    );
    instances[1].onmessage?.({
      data: {
        type: "result",
        mixed: input,
        filtered: Float32Array.of(NaN, 0),
        loadMs: 3,
        filterMs: 3,
      },
    });
    await expect(wrong).rejects.toThrow();
    expect(instances[1].terminate).toHaveBeenCalledOnce();
  });
  it("stops a stalled worker and never launches one for an already cancelled test", async () => {
    vi.stubGlobal("Worker", LocalWorker);
    vi.useFakeTimers();
    const input = Float32Array.of(0.5);
    const ctrl = new AbortController();
    const result = compareOnDevice("dpdfnet2", input, ctrl.signal, vi.fn());
    vi.advanceTimersByTime(45001);
    await expect(result).rejects.toThrow();
    expect(instances[0].terminate).toHaveBeenCalledOnce();
    ctrl.abort();
    await expect(
      compareOnDevice("gtcrn", input, ctrl.signal, vi.fn()),
    ).rejects.toThrow();
    expect(instances).toHaveLength(1);
  });
  it("sends no text or reference to the recognizer and never attributes a stale reply", async () => {
    vi.stubGlobal("Worker", LocalWorker);
    const labels = ["Gốc", "Bản lọc"];
    const tracks = labels.map((title) => ({
      title,
      samples: Float32Array.of(0.3, 0.1),
    }));
    const observe = vi.fn();
    const result = transcribeTracks(
      tracks,
      new AbortController().signal,
      observe,
    );
    const worker = instances[0];
    expect(worker.postMessage.mock.calls[0][0]).toEqual({
      id: 1,
      type: "transcribe",
      interim: false,
      sampleRate: 16000,
      samples: tracks[0].samples,
    });
    worker.onmessage?.({ data: { type: "result", id: 2, text: "late" } });
    expect(observe).not.toHaveBeenCalled();
    worker.onmessage?.({ data: { type: "result", id: 1, text: PREVIEW_TEXT } });
    worker.onmessage?.({ data: { type: "result", id: 1, text: "duplicate" } });
    worker.onmessage?.({ data: { type: "result", id: 2, text: "" } });
    expect((await result).map((x) => [x.title, x.errors])).toEqual([
      ["Gốc", 0],
      ["Bản lọc", 17],
    ]);
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenCalledTimes(2);
  });
  it("keeps all published filter and environment counts tied to the offline report", () => {
    const report = JSON.parse(
      readFileSync(
        resolve(
          process.cwd(),
          "../docs/research/viread-reading-lab/noise-comparison.json",
        ),
        "utf8",
      ),
    );
    const extra = JSON.parse(
      readFileSync(
        resolve(
          process.cwd(),
          "../docs/research/viread-reading-lab/gigaedge-comparison.json",
        ),
        "utf8",
      ),
    );
    expect(extra.exploratory_only).toBe(true);
    expect(extra.baseline.errors).toEqual(report.held_out.base.overall.errors);
    expect(extra.baseline.tokens).toEqual(report.held_out.base.overall.tokens);
    for (const row of NOISE_TRIALS) {
      const measured =
        row.id === "quality48" ? extra.quality48 : report.held_out[row.id];
      NOISE_GROUPS.forEach(([name, , tokens], index) => {
        if (name !== "all" && row.id === "quality48") {
          expect(extra.baseline_groups[name].errors).toBe(
            report.held_out.base.groups[name].errors,
          );
        }
        const values =
          name === "all" ? measured.overall : measured.groups[name];
        expect(values.tokens).toBe(tokens);
        expect(row.errors[index]).toBe(values.errors);
      });
    }
  });
});
