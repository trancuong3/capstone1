/**
 * Cancel coherent mains hum in a completed 16 kHz mono clip. No extra
 * capture, microphone calibration period, model or persistent voice state.
 * A single vowel or a broad spectral peak is not evidence of interference.
 */
const RATE = 16_000;
const BLOCK = RATE / 5; // 200 ms contains exactly ten 50 Hz or twelve 60 Hz cycles.
const TAU = 2 * Math.PI;

type Tone = { frequency: number; x: number; y: number; amplitude: number };

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const mid = values.length >> 1;
  return (values[mid] + values[values.length - 1 - mid]) / 2;
}

// Quadrature projection of independent blocks. Rotate each estimate back to
// the start of the clip. A stationary source has one consistent phase.
function project(input: Float32Array, hz: number) {
  const n = Math.floor(input.length / BLOCK);
  const c = Math.cos((TAU * hz) / RATE);
  const s = Math.sin((TAU * hz) / RATE);
  const blocks = [];
  let re = 1,
    im = 0;
  for (let b = 0; b < n; b++) {
    let x = 0,
      y = 0;
    for (let i = b * BLOCK; i < (b + 1) * BLOCK; i++) {
      x += input[i] * re;
      y += input[i] * im;
      const next = c * re - s * im;
      im = s * re + c * im;
      re = next;
    }
    blocks.push({ x: (2 * x) / BLOCK, y: (2 * y) / BLOCK });
  }
  return blocks;
}

function estimate(
  input: Float32Array,
  hz: number,
  floor: number,
  fundamental: boolean,
): Tone | null {
  let blocks = project(input, hz);
  if (median(blocks.map((p) => Math.hypot(p.x, p.y))) < floor) return null;
  if (fundamental) {
    // Compensate only a small, consistent frequency offset. Do not follow
    // pitch contours or hunt for new peaks in the reader's voice.
    const drift = [];
    for (let i = 1; i < blocks.length; i++) {
      const a = blocks[i - 1],
        b = blocks[i];
      drift.push(
        (Math.atan2(a.y * b.x - a.x * b.y, a.x * b.x + a.y * b.y) * 5) / TAU,
      );
    }
    const offset = median(drift);
    if (Math.abs(offset) > 0.4) return null;
    hz += offset;
    blocks = project(input, hz);
  }
  const x = median(blocks.map((p) => p.x));
  const y = median(blocks.map((p) => p.y));
  const amplitude = Math.hypot(x, y);
  if (amplitude < floor) return null;
  const stable = blocks.filter(
    (p) => Math.hypot(p.x - x, p.y - y) <= amplitude * 0.36,
  );
  if (stable.length < blocks.length * (fundamental ? 0.75 : 0.7)) return null;
  return { frequency: hz, x, y, amplitude };
}

/** Mutates only the private transfer buffer. A bypass is bit-for-bit exact. */
export function reduceSteadyHum16k(input: Float32Array): number {
  if (input.length < 4 * BLOCK || input.length > 15 * RATE) return 0;
  let energy = 0,
    zeros = 0;
  for (let i = 0; i < input.length; i++) {
    const value = input[i];
    // Do not synthesise a tone in digital holes or modify clipped recordings.
    zeros = value === 0 ? zeros + 1 : 0;
    if (!Number.isFinite(value) || Math.abs(value) >= 0.99 || zeros >= 160)
      return 0;
    energy += value * value;
  }
  // Do not touch weak tones. At this floor, a sinusoid accounts for at
  // least about 3% of clip energy under the stationary-sine assumption.
  const floor = Math.max(0.0008, Math.sqrt(energy / input.length) * 0.25);
  const root =
    estimate(input, 50, floor, true) ?? estimate(input, 60, floor, true);
  if (!root) return 0;
  const tones = [root];
  // Only subtract overtones locked to the measured fundamental. A separate
  // pitch at e.g. 150 Hz is insufficient to change the signal on its own.
  for (let h = 2; h <= 6; h++) {
    const overtone = estimate(
      input,
      root.frequency * h,
      Math.max(floor / 2, root.amplitude * 0.04),
      false,
    );
    if (overtone && overtone.amplitude <= root.amplitude) tones.push(overtone);
  }
  // A weak isolated peak can occur in a short clean turn. Unless the
  // fundamental alone accounts for roughly half the energy, require both a
  // full second and corroboration from a phase-locked harmonic.
  if (
    root.amplitude ** 2 * input.length < energy &&
    (input.length < RATE || tones.length < 2)
  )
    return 0;
  const residual = input.slice();
  for (const tone of tones) {
    const c = Math.cos((TAU * tone.frequency) / RATE);
    const s = Math.sin((TAU * tone.frequency) / RATE);
    let x = tone.x,
      y = tone.y;
    for (let i = 0; i < residual.length; i++) {
      residual[i] -= x;
      const next = c * x + s * y;
      y = c * y - s * x;
      x = next;
    }
  }
  // Reject phase slips and dropouts. Cancellation must lower energy across
  // the clip and never substantially increase it in an individual block.
  let finalEnergy = 0;
  for (let start = 0; start < input.length; start += BLOCK) {
    let before = 0,
      after = 0;
    const end = Math.min(start + BLOCK, input.length);
    for (let i = start; i < end; i++) {
      if (Math.abs(residual[i]) > 0.99) return 0;
      before += input[i] ** 2;
      after += residual[i] ** 2;
    }
    if (after > before * 1.08) return 0;
    finalEnergy += after;
  }
  if (finalEnergy >= energy * 0.997) return 0;
  input.set(residual);
  return tones.length;
}
