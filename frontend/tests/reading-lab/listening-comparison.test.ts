import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { COMFORT_HOLD_MS } from "@/lib/reading-lab/comfort-monitor";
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
  BOOK_PHOTOS,
  CAMERA_FRAMING,
  CAMERA_VIDEO,
  PHOTO_WAIT,
  PAGE_REPAIR,
  PROMPT_READS,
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
    const ocr = read("ocr-impulses");
    expect(ocr.hybrid.confirmation.input_sha256).toBe(
      ocr.fallback.confirmation.input_sha256,
    );
    for (const row of PAGE_REPAIR) {
      const section = ocr[row.mode].confirmation;
      const data =
        row.id === "all" ? section.all : section.by_condition[row.id];
      expect(row).toMatchObject({
        pages: data.pages,
        chars: data.before.chars,
        boxes: data.before.reference_boxes,
        errors: [data.before.char_errors, data.after.char_errors],
        placed: [data.before.exact_boxes, data.after.exact_boxes],
        better: data.char_errors_pages.decreased,
        same: data.char_errors_pages.unchanged,
        worse: data.char_errors_pages.increased,
      });
      expect(row.better + row.same + row.worse).toBe(row.pages);
    }
    for (const position of ["middle", "edges"] as const) {
      const speech = read("speech-context-" + position);
      expect(speech.total).toBe(speech.promptCount * 2 * 4 * 6);
      for (const row of PROMPT_READS[position]) {
        const r = (row.id === "all" ? speech.all : speech.byNoise[row.id])
          .roles;
        expect(row).toMatchObject({
          n: r.single.n,
          matched: [r.single.matched, r.phrase.matched],
          variant: [r.other.matched, r.otherPhrase.matched],
          omitted: r.omitted.matched,
        });
        for (const key of Object.keys(r)) {
          const x = r[key];
          expect(x.n).toBe(row.n);
          expect(x.matched + x.differs + x.empty + x.unclear).toBe(row.n);
        }
      }
    }
    const photos = read("ocr-book-photos");
    expect(photos.responsiveness.identical).toBe(60);
    expect(photos.responsiveness.rejected).toBe(0);
    expect(photos.responsiveness.input).toBe(photos.hybrid.input);
    const [oldPhoto, newPhoto] = photos.responsiveness.photos;
    expect(PHOTO_WAIT).toEqual({
      views: newPhoto.views,
      gap: [oldPhoto.gap.p50, newPhoto.gap.p50],
      preparation: [oldPhoto.ms.p50, newPhoto.ms.p50],
    });
    for (const key of ["even", "odd"] as const) {
      const { pages, photos: p } = photos.lighting[key];
      expect(BOOK_PHOTOS[key]).toEqual({
        views: p.views,
        pages,
        selected: p.selected,
        matched: [p.before_matched, p.after_matched],
        total: p.total,
        marked: [p.before_matched_marked, p.after_matched_marked],
        markedTotal: p.marked,
        better: p.improved,
        same: p.unchanged,
        worse: p.worse,
        unscored: p.unscored_views,
        emitted: [p.before_emitted, p.after_emitted],
      });
      expect(p.views).toBe(p.improved + p.unchanged + p.worse);
      expect(p.views).toBe(pages * 3);
    }
    const video = read("camera-video");
    // Keep the numbers shown as current in the lab tied to the same detector,
    // thresholds and resolution policy as the reader. Match the replay's LF
    // normalization so a Windows checkout produces the same signatures.
    const signature = (name: string) =>
      createHash("sha256")
        .update(
          readFileSync(resolve("lib/reading-lab", name), "utf8").replaceAll(
            "\r\n",
            "\n",
          ),
        )
        .digest("hex");
    // Keep the short field-of-view checks out of the false-prompt rate.
    // Six samples cannot possibly satisfy a twelve-second hold.
    const currentCamera = read("camera-framing").current;
    expect(currentCamera).toMatchObject({
      detector: signature("comfort-vision-worker.mjs"),
      controller: signature("comfort-monitor.ts"),
      sizePolicy: signature("comfort-frame-size.ts"),
      holdMs: COMFORT_HOLD_MS,
      calibrated: 504,
      trials: 504,
      frames: 19856,
      early: 0,
      correct: 136,
      sustained: 136,
      longControls: 288,
      controlsWithPrompt: 0,
      framingOnly: 80,
    });
    expect(currentCamera.trials).toBe(
      currentCamera.sustained +
        currentCamera.longControls +
        currentCamera.framingOnly,
    );
    expect(currentCamera.groups).toHaveLength(7);
    for (const metric of [
      "frames",
      "trials",
      "calibrated",
      "sustained",
      "correct",
      "early",
      "longControls",
      "controlsWithPrompt",
      "framingOnly",
    ]) {
      expect(
        currentCamera.groups.reduce(
          (total: number, group: Record<string, number>) =>
            total + group[metric],
          0,
        ),
      ).toBe(currentCamera[metric]);
    }
    for (const key of ["first", "second"] as const) {
      const previous = video[key].baseline320,
        current = video[key].adaptive;
      expect(current).toMatchObject({
        split: key,
        detector: signature("comfort-vision-worker.mjs"),
        controller: signature("comfort-monitor.ts"),
        sizePolicy: signature("comfort-frame-size.ts"),
      });
      expect(previous.archive).toBe(current.archive);
      expect(previous.combined.visible).toBe(current.combined.visible);
      expect(current.unexpectedRequests).toBe(0);
      expect(current.combined).toMatchObject({
        criticalScaleError: 0,
        criticalRollError: 0,
        narrowDuringBlink: 0,
        notes: 0,
      });
      expect(current.combined.usable).toBeGreaterThanOrEqual(
        previous.combined.usable,
      );
      expect(CAMERA_VIDEO[key]).toEqual({
        visible: current.combined.visible,
        usable: [previous.combined.usable, current.combined.usable],
      });
    }
    const a = video.first.adaptive.combined,
      b = video.second.adaptive.combined;
    expect(CAMERA_VIDEO).toMatchObject({
      blinkFrames: a.blink + b.blink,
      narrowDuringBlink: a.narrowDuringBlink + b.narrowDuringBlink,
      prompts: a.prompts.narrow + b.prompts.narrow,
      notes: a.notes + b.notes,
      hidden: a.hidden + b.hidden,
      hiddenAccepted: a.hiddenAccepted + b.hiddenAccepted,
    });
    const motion = video.small_face;
    expect(motion).toMatchObject({
      detector: signature("comfort-vision-worker.mjs"),
      controller: signature("comfort-monitor.ts"),
      sizePolicy: signature("comfort-frame-size.ts"),
      source: "EyeBlink8",
      initialEyeSpanPx: 26,
      frameWidthPx: 640,
      approachMs: 5200,
      briefDurationMs: 2400,
    });
    expect(motion.segments).toHaveLength(4);
    let prompted = 0;
    let controlsWithPrompt = 0;
    for (const startMs of [0, 60_000]) {
      for (const split of ["first", "second"]) {
        const segment = motion.segments.find(
          (row: { split: string; startMs: number }) =>
            row.startMs === startMs && row.split === split,
        );
        expect(segment).toMatchObject({
          frames: 4 * 5 * 57,
          sustained: 4,
          controls: 16,
          controlsWithPrompt: 0,
          early: 0,
          familyNotes: 0,
          externalRequests: 0,
          occludedOrPairedWithLandmarks: 0,
        });
        expect(segment.occludedOrPairedFrames).toBeGreaterThan(300);
        expect(segment.correct).toBeLessThanOrEqual(segment.sustained);
        prompted += segment.correct;
        controlsWithPrompt += segment.controlsWithPrompt;
      }
    }
    expect(prompted).toBeGreaterThanOrEqual(14);
    expect(CAMERA_VIDEO.motion).toEqual({
      prompted,
      sustained: 16,
      controlsWithPrompt,
      controls: 64,
    });
    const camera = read("camera-framing");
    const { before, after } = camera;
    expect(CAMERA_FRAMING).toEqual({
      positive: after.positiveTrials,
      prompted: [before.correctPrompt, after.correctPrompt],
      control: after.controlTrials,
      unexpected: [before.unexpectedPrompt, after.unexpectedPrompt],
      frames: after.frames,
    });
    expect(before.trials).toBe(after.trials);
    expect(after.trials).toBe(after.positiveTrials + after.controlTrials);
    expect(after.by_scene.oneCovered.frames).toEqual({ missing: 120 });
    expect(after.by_scene.backlight.frames).toEqual({ lighting: 120 });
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
