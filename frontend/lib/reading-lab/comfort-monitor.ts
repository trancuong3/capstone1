/**
 * Experimental, unitless changes relative to one voluntary reference pose.
 * These thresholds are UX hypotheses, not clinical limits or risk scores.
 */
export type ComfortReason = "near" | "tilted" | "lowered" | "narrow";
export type RepeatedComfortReason = "near" | "narrow";
export type NoObservation = "multiple" | "missing" | "lighting";
export type ComfortStatus =
  | "calibrating"
  | "framing"
  | "limited"
  | "ready"
  | "rest"
  | ComfortReason
  | NoObservation;

interface FaceRatios {
  kind: "face";
  scale: number;
  tilt: number;
  pitch: number;
  /** Normalized vertical midpoint of the eyes, never a gaze estimate. */
  eyeLine?: number;
  left: number;
  right: number;
  aspect: number;
}
interface PartialFace {
  kind: "partial";
  scale: number;
  aspect: number;
  edge?: "top" | "bottom" | "tight" | "distant";
  // A scale-only observation can use an established distance reference
  // but cannot create one. A checked eye line and nose permit limited setup.
  tilt?: number;
  pitch?: number;
  eyeLine?: number;
}
type Pose = FaceRatios | (PartialFace & { tilt: number; pitch: number });
export type ComfortSample =
  | FaceRatios
  | PartialFace
  | {
      kind: NoObservation;
      unchanged?: true;
      issue?: "small" | "angle" | "blocked" | "outside";
    };

// Coarse, ephemeral feedback for the adult's live test. The reading screen
// only receives the quiet status returned by observe(), never this feed.
export type ComfortPreview = {
  framing?: PartialFace["edge"] | "small" | "angle" | "blocked" | "outside";
  distance?: "near" | "approaching" | "farther" | "steady";
  head?: "tilted" | "lowered" | "turn" | "steady";
  eyes?: "closed" | "narrow" | "changed" | "steady" | "angle";
  progress?: { kind: "calibrating" | ComfortReason; percent: number };
};

const CALIBRATION_MS = 1_200;
const MIN_VISITS = 7;
const MAX_GAP_MS = 1_100;
// Bound the latency allowance to measured work. A paused or hidden video
// never gets credit for time spent without a usable observation.
export const MAX_INFERENCE_MS = 1_400;
const FRESH_FRAME_ALLOWANCE_MS = 200;
// A chin can cross the frame before a gradual approach reaches 1.24x.
// Only bridge a brief crop while both eyes and the nose remain reliable.
const FRAMING_GRACE_MS = 2_400;
// At the reader's normal cadence, one closed-eye observation can interrupt
// a longer change. Never classify it as a blink or count either interval.
const EYE_SAMPLE_LIMIT_MS = 450;
// Give the reader time to check a word or shift position. This delay
// controls interruptions, not the classification of any health condition.
export const COMFORT_HOLD_MS = 12_000;
const SHOW_MS = 5_000;
const REST_MS = 90_000;
const RETURN_MS = 2_000;
const EPISODE_WINDOW_MS = 10 * 60_000;

function valid(sample: FaceRatios | PartialFace) {
  return (
    sample.scale > 0 &&
    sample.scale < 1 &&
    Number.isFinite(sample.aspect) &&
    sample.aspect > 0 &&
    (sample.eyeLine === undefined ||
      (sample.eyeLine > 0 && sample.eyeLine < 1)) &&
    (sample.kind === "partial"
      ? (sample.tilt === undefined && sample.pitch === undefined) ||
        (hasPose(sample) &&
          Math.abs(sample.tilt) <= 39 &&
          sample.pitch >= 0.12 &&
          sample.pitch <= 0.85)
      : [sample.tilt, sample.pitch, sample.left, sample.right].every(
          Number.isFinite,
        ) &&
        sample.left >= 0 &&
        sample.right >= 0)
  );
}

function hasPose(sample: FaceRatios | PartialFace): sample is Pose {
  return Number.isFinite(sample.tilt) && Number.isFinite(sample.pitch);
}

function median(values: number[]) {
  const sorted = values.sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function compareDistance(sample: FaceRatios | PartialFace, ref: Pose) {
  const relative = sample.scale / ref.scale;
  if (relative >= 1.24) return "near";
  if (relative >= 1.1) return "approaching";
  if (relative <= 0.9) return "farther";
  return "steady";
}

function compareHead(sample: Pose, ref: Pose) {
  const roll = Math.abs(sample.tilt - ref.tilt);
  if (roll >= 14) return "tilted";
  // A glance at the next line can change pitch, and moving a phone can
  // shift both eyes. Require both signals, on a fully visible face. A
  // change relative to the camera cannot tell us how the spine is aligned.
  if (
    ref.kind === "face" &&
    sample.kind === "face" &&
    ref.eyeLine !== undefined &&
    sample.eyeLine !== undefined &&
    sample.pitch - ref.pitch >= 0.1 &&
    sample.eyeLine - ref.eyeLine >= ref.scale * ref.aspect * 0.35
  )
    return "lowered";
  if (roll >= 6) return "turn";
  return "steady";
}

function compareEyes(sample: FaceRatios, ref: FaceRatios) {
  // Looking down changes apparent eyelid opening. Closed eyes, a change in
  // only one eye and a different head angle are not evidence of squinting.
  if (Math.abs(sample.pitch - ref.pitch) > 0.08) return "angle";
  const left = sample.left / ref.left,
    right = sample.right / ref.right;
  if (left <= 0.2 && right <= 0.2) return "closed";
  if (left > 0.2 && right > 0.2 && left < 0.65 && right < 0.65) return "narrow";
  if (left < 0.8 && right < 0.8) return "changed";
  return "steady";
}

function reasonFor(
  sample: FaceRatios | PartialFace,
  reference: Pose,
): ComfortReason | null {
  if (compareDistance(sample, reference) === "near") return "near";
  if (hasPose(sample)) {
    const head = compareHead(sample, reference);
    if (head === "tilted" || head === "lowered") return head;
  }
  if (
    sample.kind === "face" &&
    reference.kind === "face" &&
    compareEyes(sample, reference) === "narrow"
  )
    return "narrow";
  return null;
}

export class ComfortMonitor {
  private reference: Pose | null = null;
  private warmup: { at: number; pose: Pose }[] = [];
  private framingSince: number | null = null;
  private lastAt: number | null = null;
  private candidate: ComfortReason | null = null;
  private since = 0;
  private lastStrong = 0;
  private interrupted = false;
  private usedGap = false;
  private eyeRecoveryUntil = -Infinity;
  private lastHint = -Infinity;
  private latched = false;
  private recent: Record<RepeatedComfortReason, number[]> = {
    near: [],
    narrow: [],
  };
  private neutralSince: number | null = null;
  private canCountEpisode = true;
  private notified = false;
  private readonly onRepeated?: (reason: RepeatedComfortReason) => void;

  constructor(onRepeated?: (reason: RepeatedComfortReason) => void) {
    this.onRepeated = onRepeated;
  }

  // Count distinct prompts, not video frames. One continuous change or a
  // blink during it is not three events. Never link two calibration periods.
  private record(reason: ComfortReason, now: number) {
    if (
      !this.onRepeated ||
      this.reference?.kind !== "face" ||
      this.notified ||
      (reason !== "near" && reason !== "narrow") ||
      !this.canCountEpisode
    )
      return;
    this.canCountEpisode = false;
    const events = this.recent[reason].filter(
      (t) => now - t <= EPISODE_WINDOW_MS,
    );
    events.push(now);
    this.recent[reason] = events;
    if (events.length >= 3) {
      this.notified = true;
      this.onRepeated(reason);
    }
  }

  /** Re-seat in the lab without reopening the device or retaining prior events. */
  resetReference() {
    this.forgetReference();
    this.lastAt = null;
    this.lastHint = -Infinity;
  }

  private forgetReference() {
    this.recent = { near: [], narrow: [] };
    this.neutralSince = null;
    this.canCountEpisode = true;
    this.reference = null;
    this.framingSince = null;
    this.warmup = [];
    this.candidate = null;
    this.eyeRecoveryUntil = -Infinity;
    this.interrupted = false;
    this.usedGap = false;
    this.latched = false;
  }

  private calibrate(sample: Pose, now: number): ComfortStatus {
    // The initial low-resolution estimate can drift as the camera switches
    // to a detailed view. Retain only a consecutive run in which every
    // sample agrees with its first pose. Never count time before that run.
    this.warmup.push({ pose: sample, at: now });
    while (this.warmup.length > 1) {
      const first = this.warmup[0].pose;
      if (
        this.warmup.every(
          ({ pose }) =>
            Math.abs(pose.scale / first.scale - 1) <= 0.1 &&
            Math.abs(pose.aspect / first.aspect - 1) <= 0.03 &&
            Math.abs(pose.tilt - first.tilt) <= 6 &&
            Math.abs(pose.pitch - first.pitch) <= 0.08,
        )
      )
        break;
      this.warmup.shift();
    }
    if (
      this.warmup.length < MIN_VISITS ||
      now - this.warmup[0].at < CALIBRATION_MS
    )
      return sample.kind === "partial" && sample.edge !== "distant"
        ? "framing"
        : "calibrating";

    const series = this.warmup.map((entry) => entry.pose);
    this.warmup = [];
    const lines = series.flatMap((x) =>
      x.eyeLine === undefined ? [] : [x.eyeLine],
    );
    const pose = {
      ...(lines.length === series.length ? { eyeLine: median(lines) } : {}),
      scale: median(series.map((x) => x.scale)),
      tilt: median(series.map((x) => x.tilt)),
      pitch: median(series.map((x) => x.pitch)),
      aspect: sample.aspect,
    };
    if (series.some((x) => x.kind === "partial")) {
      // Both eyes and the nose passed the same visibility, pose and contrast
      // checks. Never extrapolate eyelids or a family note from this reference.
      this.reference = {
        kind: "partial",
        edge: series.every((x) => x.kind === "face" || x.edge === "distant")
          ? "distant"
          : undefined,
        ...pose,
      };
      return "limited";
    }
    const faces = series.filter((x): x is FaceRatios => x.kind === "face");
    const left = median(faces.map((x) => x.left));
    const right = median(faces.map((x) => x.right));
    if (Math.min(left, right) < 0.04) return "calibrating";
    const seated = this.reference;
    // A newly resolved pair of eyelids adds information. It must not move
    // the original distance or roll as a reader starts to lean forward.
    this.reference = {
      kind: "face",
      ...pose,
      left,
      right,
      scale: seated?.scale ?? pose.scale,
      tilt: seated?.tilt ?? pose.tilt,
    };
    return "ready";
  }

  /** Call immediately after observe. Do not derive a second sequence of
   * alerts, record these labels or send geometry to the component. */
  preview(sample: ComfortSample, status: ComfortStatus): ComfortPreview {
    if (sample.kind !== "face" && sample.kind !== "partial")
      return { framing: sample.issue };
    if (!valid(sample) || this.lastAt === null || status === "missing")
      return {};
    const reading: ComfortPreview = {};
    if (sample.kind === "partial") reading.framing = sample.edge ?? "tight";
    if (
      status === "calibrating" ||
      (status === "framing" && this.warmup.length)
    ) {
      const fraction = Math.min(
        this.warmup.length / MIN_VISITS,
        (this.lastAt - (this.warmup[0]?.at ?? this.lastAt)) / CALIBRATION_MS,
      );
      reading.progress = {
        kind: "calibrating",
        percent: Math.min(99, Math.floor(100 * fraction)),
      };
    }
    const ref = this.reference;
    if (!ref) return reading;
    reading.distance = compareDistance(sample, ref);
    if (hasPose(sample)) reading.head = compareHead(sample, ref);
    if (sample.kind === "face" && ref.kind === "face")
      reading.eyes = compareEyes(sample, ref);
    if (this.candidate && status === "ready" && !this.interrupted) {
      reading.progress = {
        kind: this.candidate,
        percent: Math.min(
          99,
          Math.floor((100 * (this.lastAt - this.since)) / COMFORT_HOLD_MS),
        ),
      };
    }
    return reading;
  }

  observe(
    sample: ComfortSample,
    now: number,
    previousInferenceMs = 0,
  ): ComfortStatus {
    if (!Number.isFinite(now) || (this.lastAt !== null && now <= this.lastAt)) {
      this.forgetReference();
      return "missing";
    }
    const gap = Number.isFinite(previousInferenceMs)
      ? Math.max(
          MAX_GAP_MS,
          Math.min(previousInferenceMs, MAX_INFERENCE_MS) +
            FRESH_FRAME_ALLOWANCE_MS,
        )
      : MAX_GAP_MS;
    if (this.lastAt !== null && now - this.lastAt > gap) this.forgetReference();
    this.lastAt = now;
    if (sample.kind !== "face" && sample.kind !== "partial") {
      this.forgetReference();
      return sample.kind;
    }
    if (!valid(sample)) {
      this.forgetReference();
      return "missing";
    }
    if (
      this.reference &&
      Math.abs(sample.aspect / this.reference.aspect - 1) > 0.03
    )
      this.forgetReference();
    if (this.reference?.kind === "partial") {
      if (sample.kind !== "face" || reasonFor(sample, this.reference)) {
        this.warmup = [];
      } else if (this.reference.edge === "distant") {
        // A slightly clearer frame often occurs while moving closer.
        // Upgrade only after a stable series around the original scale.
        // Retain distance feedback throughout, even across the pixel cutoff.
        if (compareDistance(sample, this.reference) === "steady") {
          this.calibrate(sample, now);
        } else this.warmup = [];
      } else this.forgetReference();
    }
    if (!this.reference) {
      if (hasPose(sample)) return this.calibrate(sample, now);
      this.forgetReference();
      return "framing";
    }
    const reason = reasonFor(sample, this.reference);
    if (
      this.reference.kind === "face" &&
      sample.kind === "partial" &&
      !reason
    ) {
      this.framingSince ??= now;
      this.neutralSince = null;
      this.candidate = null;
      this.usedGap = false;
      this.interrupted = false;
      if (hasPose(sample) && sample.edge === "distant") {
        // Do not instruct the child to lean closer just to use the camera.
        this.framingSince = null;
        this.latched = false;
        return "limited";
      }
      if (
        now - this.framingSince >= FRAMING_GRACE_MS ||
        sample.scale / this.reference.scale < 0.9
      )
        this.forgetReference();
      return "framing";
    }
    this.framingSince = null;

    // Only a full face, at the original distance and angle, can pause and
    // resume an eyelid observation. Moving, slow or one-sided signals reset it.
    const alignedEyes =
      (reason === "narrow" || this.candidate === "narrow") &&
      sample.kind === "face" &&
      this.reference.kind === "face" &&
      compareDistance(sample, this.reference) === "steady" &&
      compareHead(sample, this.reference) === "steady"
        ? compareEyes(sample, this.reference)
        : null;
    const closed =
      this.candidate === "narrow" &&
      !this.latched &&
      now <= this.eyeRecoveryUntil &&
      alignedEyes === "closed";
    // Allow one borderline distance or closed-eye sample. Neither adjacent
    // interval contributes time or counts as returning to neutral.
    if (
      !reason &&
      sample.kind === "face" &&
      !this.usedGap &&
      (closed ||
        (this.candidate === "near" &&
          sample.scale / this.reference.scale >= 1.19))
    ) {
      if (closed) this.eyeRecoveryUntil = now + EYE_SAMPLE_LIMIT_MS;
      this.interrupted = true;
      this.usedGap = true;
      this.neutralSince = null;
      return this.latched ? "rest" : "ready";
    }
    if (
      this.candidate !== reason ||
      (this.interrupted &&
        reason === "narrow" &&
        (alignedEyes !== "narrow" || now > this.eyeRecoveryUntil))
    ) {
      this.candidate = reason;
      this.usedGap = false;
      this.since = now;
    } else if (this.interrupted) {
      this.since += now - this.lastStrong;
    }
    this.interrupted = false;
    this.lastStrong = now;
    this.eyeRecoveryUntil =
      alignedEyes === "narrow" ? now + EYE_SAMPLE_LIMIT_MS : -Infinity;
    if (!reason) {
      this.latched = false;
      if (sample.kind === "partial" || this.reference.kind === "partial") {
        this.neutralSince = null;
        return "limited";
      }
      const eyesOpen =
        sample.scale / this.reference.scale < 1.19 &&
        Math.abs(sample.pitch - this.reference.pitch) <= 0.08 &&
        sample.left >= this.reference.left * 0.75 &&
        sample.right >= this.reference.right * 0.75;
      if (!eyesOpen) this.neutralSince = null;
      else {
        this.neutralSince ??= now;
        if (now - this.neutralSince >= RETURN_MS) this.canCountEpisode = true;
      }
      return "ready";
    }
    this.neutralSince = null;
    if (
      this.latched &&
      now - this.lastHint < SHOW_MS &&
      this.since <= this.lastHint
    )
      return reason;
    if (this.latched || now - this.lastHint < REST_MS) return "rest";
    if (now - this.since < COMFORT_HOLD_MS) return "ready";
    this.latched = true;
    this.lastHint = now;
    // A gentle on-screen hint may survive that pause. Parent notes still
    // require an uninterrupted eyelid change.
    if (reason !== "narrow" || !this.usedGap) this.record(reason, now);
    return reason;
  }
}

export type Simulation =
  ComfortReason | "blink" | "down" | "partial" | "multiple" | "lighting";
export type SimMoment = "start" | "held" | "repeat" | "later";

const neutral: FaceRatios = {
  kind: "face",
  scale: 0.29,
  tilt: 2,
  eyeLine: 0.42,
  pitch: 0.46,
  left: 0.24,
  right: 0.23,
  aspect: 4 / 3,
};

function demonstrationFrame(mode: Simulation, onset: boolean): ComfortSample {
  switch (mode) {
    case "near":
      return { ...neutral, scale: 0.39 };
    case "tilted":
      return { ...neutral, tilt: -17 };
    case "lowered":
      return { ...neutral, eyeLine: 0.59, pitch: 0.58 };
    case "narrow":
      return { ...neutral, left: 0.13, right: 0.12 };
    case "partial":
      return { kind: "partial", scale: 0.46, aspect: neutral.aspect };
    case "down":
      return { ...neutral, pitch: 0.58, left: 0.13, right: 0.12 };
    case "blink":
      return onset ? { ...neutral, left: 0.03, right: 0.03 } : neutral;
    default:
      return { kind: mode };
  }
}

/** A simulated timeline, compressed only for the demonstration. This does
 * not create a real parent note or consult any device's camera or clock. */
export function compareComfortEpisodes(mode: Simulation, continuous: boolean) {
  let note: RepeatedComfortReason | null = null;
  const monitor = new ComfortMonitor((reason) => {
    note = reason;
  });
  const checkpoints: { seconds: number; prompted: boolean }[] = [];
  for (let t = -3200; t <= 192000 + COMFORT_HOLD_MS; t += 400) {
    const active = t >= 0 && (continuous || t % 96000 <= COMFORT_HOLD_MS);
    const sample = active
      ? demonstrationFrame(mode, t === 0 || (!continuous && t % 96000 === 0))
      : neutral;
    const status = monitor.observe(sample, t);
    if (t % 96000 === COMFORT_HOLD_MS)
      checkpoints.push({
        seconds: t / 1000,
        prompted:
          status === "near" ||
          status === "narrow" ||
          status === "tilted" ||
          status === "lowered",
      });
  }
  return { checkpoints, note: note as RepeatedComfortReason | null };
}

/** Replay deterministic observations through the same monitor as the live view.
 * The four instants are independent. Waiting or switching a tab cannot advance a demo.
 */
export function simulateComfort(
  mode: Simulation,
  moment: SimMoment,
): ComfortStatus {
  const monitor = new ComfortMonitor();
  let result: ComfortStatus = "calibrating";
  const starts = [0, COMFORT_HOLD_MS + 4_000, 96_000];
  const end = {
    start: 0,
    held: COMFORT_HOLD_MS,
    repeat: starts[1] + COMFORT_HOLD_MS,
    later: starts[2] + COMFORT_HOLD_MS,
  }[moment];
  for (let t = -3_200; t <= end; t += 400) {
    const acting = starts.some(
      (start) => t >= start && t <= start + COMFORT_HOLD_MS,
    );
    result = monitor.observe(
      acting ? demonstrationFrame(mode, starts.includes(t)) : neutral,
      t,
    );
  }
  return result;
}
