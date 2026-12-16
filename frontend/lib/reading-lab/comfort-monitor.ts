/**
 * Experimental, unitless changes relative to one voluntary reference pose.
 * These thresholds are UX hypotheses, not clinical limits or risk scores.
 */
export type ComfortReason = "near" | "tilted" | "narrow";
export type NoObservation = "multiple" | "missing" | "lighting";
export type ComfortStatus =
  "calibrating" | "ready" | "rest" | ComfortReason | NoObservation;

interface FaceRatios {
  kind: "face";
  scale: number;
  tilt: number;
  left: number;
  right: number;
  aspect: number;
}
export type ComfortSample = FaceRatios | { kind: NoObservation };

const CALIBRATION_MS = 2_400;
const MIN_VISITS = 7;
const MAX_GAP_MS = 1_100;
const HOLD_MS = 4_000;
const SHOW_MS = 5_000;
const REST_MS = 90_000;

function valid(sample: FaceRatios) {
  return (
    [sample.scale, sample.tilt, sample.left, sample.right, sample.aspect].every(
      Number.isFinite,
    ) &&
    sample.scale > 0 &&
    sample.scale < 1 &&
    sample.left >= 0 &&
    sample.right >= 0 &&
    sample.aspect > 0
  );
}

function median(samples: FaceRatios[], key: Exclude<keyof FaceRatios, "kind">) {
  const sorted = samples.map((sample) => sample[key]).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function reasonFor(
  sample: FaceRatios,
  reference: FaceRatios,
): ComfortReason | null {
  if (sample.scale / reference.scale >= 1.24) return "near";
  if (Math.abs(sample.tilt - reference.tilt) >= 14) return "tilted";
  const a = sample.left / reference.left;
  const b = sample.right / reference.right;
  // Reject closed eyes. A single small eyelid gap is not enough evidence.
  if (a > 0.2 && b > 0.2 && a < 0.65 && b < 0.65) return "narrow";
  return null;
}

export class ComfortMonitor {
  private reference: FaceRatios | null = null;
  private warmup: FaceRatios[] = [];
  private startedAt = 0;
  private lastAt: number | null = null;
  private candidate: ComfortReason | null = null;
  private since = 0;
  private lastHint = -Infinity;
  private latched = false;

  private forgetReference() {
    this.reference = null;
    this.warmup = [];
    this.candidate = null;
    this.latched = false;
  }

  private calibrate(sample: FaceRatios, now: number): ComfortStatus {
    const first = this.warmup[0];
    if (
      first &&
      (Math.abs(sample.scale / first.scale - 1) > 0.1 ||
        Math.abs(sample.aspect / first.aspect - 1) > 0.03 ||
        Math.abs(sample.tilt - first.tilt) > 6)
    )
      this.warmup = [];

    if (!this.warmup.length) this.startedAt = now;
    this.warmup.push(sample);
    if (
      this.warmup.length < MIN_VISITS ||
      now - this.startedAt < CALIBRATION_MS
    )
      return "calibrating";
    const left = median(this.warmup, "left");
    const right = median(this.warmup, "right");
    if (Math.min(left, right) < 0.04) {
      this.warmup = [];
      return "missing";
    }
    this.reference = {
      kind: "face",
      scale: median(this.warmup, "scale"),
      tilt: median(this.warmup, "tilt"),
      aspect: sample.aspect,
      left,
      right,
    };
    this.warmup = [];
    return "ready";
  }

  observe(sample: ComfortSample, now: number): ComfortStatus {
    if (!Number.isFinite(now) || (this.lastAt !== null && now <= this.lastAt)) {
      this.forgetReference();
      return "missing";
    }
    if (this.lastAt !== null && now - this.lastAt > MAX_GAP_MS)
      this.forgetReference();
    this.lastAt = now;
    if (sample.kind !== "face" || !valid(sample)) {
      this.forgetReference();
      return sample.kind === "face" ? "missing" : sample.kind;
    }
    if (
      this.reference &&
      Math.abs(sample.aspect / this.reference.aspect - 1) > 0.03
    )
      this.forgetReference();
    if (!this.reference) return this.calibrate(sample, now);

    const reason = reasonFor(sample, this.reference);
    if (this.candidate !== reason) {
      this.candidate = reason;
      this.since = now;
    }
    if (!reason) {
      this.latched = false;
      return "ready";
    }
    if (
      this.latched &&
      now - this.lastHint < SHOW_MS &&
      this.since <= this.lastHint
    )
      return reason;
    if (this.latched || now - this.lastHint < REST_MS) return "rest";
    if (now - this.since < HOLD_MS) return "ready";
    this.latched = true;
    this.lastHint = now;
    return reason;
  }
}

export type Simulation = ComfortReason | "blink" | "multiple" | "lighting";
export type SimMoment = "start" | "held" | "repeat" | "later";

const neutral: FaceRatios = {
  kind: "face",
  scale: 0.29,
  tilt: 2,
  left: 0.24,
  right: 0.23,
  aspect: 4 / 3,
};

/** Replay deterministic observations through the same monitor as the live view.
 * The four instants are independent. Waiting or switching a tab cannot advance a demo.
 */
export function simulateComfort(
  mode: Simulation,
  moment: SimMoment,
): ComfortStatus {
  const monitor = new ComfortMonitor();
  let result: ComfortStatus = "calibrating";
  const end = { start: 0, held: 4_000, repeat: 12_000, later: 100_000 }[moment];
  for (let t = -3_200; t <= end; t += 400) {
    let sample: ComfortSample = neutral;
    const acting =
      (t >= 0 && t <= 4_000) || (t >= 8_000 && t <= 12_000) || t >= 96_000;
    if (acting) {
      if (mode === "near") sample = { ...neutral, scale: 0.39 };
      if (mode === "tilted") sample = { ...neutral, tilt: -17 };
      if (mode === "narrow") sample = { ...neutral, left: 0.13, right: 0.12 };
      if (mode === "blink" && [0, 8_000, 96_000].includes(t))
        sample = { ...neutral, left: 0.03, right: 0.03 };
      if (mode === "multiple" || mode === "lighting") sample = { kind: mode };
    }
    result = monitor.observe(sample, t);
  }
  return result;
}
