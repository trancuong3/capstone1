/**
 * Meter for voice activity at 16 kHz. Each capture graph owns one instance.
 * Only onset/hold and room calibration use the high-passed signal. Keep the
 * original PCM, sample offsets, pre-roll and clipping evidence for recognition.
 *
 * Three second-order sections form a 6th-order Butterworth high-pass. The
 * steep transition separates low electrical hum from quiet voiced syllables.
 * No buffer allocation, look-ahead, normalization or independent frame resets.
 */
class HighPassSection {
  private readonly b: number;
  private readonly a1: number;
  private readonly a2: number;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  constructor(omega: number, q: number) {
    const cos = Math.cos(omega);
    const alpha = Math.sin(omega) / (2 * q);
    this.b = (1 + cos) / (2 * (1 + alpha));
    this.a1 = (-2 * cos) / (1 + alpha);
    this.a2 = (1 - alpha) / (1 + alpha);
  }
  prime(level: number) {
    this.x1 = this.x2 = level;
  }
  step(sample: number) {
    const y =
      this.b * (sample - 2 * this.x1 + this.x2) -
      this.a1 * this.y1 -
      this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = sample;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

const OMEGA = (2 * Math.PI * 105) / 16000;
export const INITIAL_NOISE_FLOOR = 0.0018;
const MIN_SPEECH_RMS_ONSET = 0.0028;
const MIN_SPEECH_RMS_HOLD = 0.0016;
const MAX_NOISE_FLOOR = 0.0055;
const MIN_NOISE_FLOOR = 0.0009;

export class SpeechBandMeter16k {
  private readonly low = new HighPassSection(
    OMEGA,
    1 / (2 * Math.cos(Math.PI / 12)),
  );
  private readonly middle = new HighPassSection(OMEGA, Math.SQRT1_2);
  private readonly high = new HighPassSection(
    OMEGA,
    1 / (2 * Math.cos((5 * Math.PI) / 12)),
  );
  private primed = false;
  rms = 0;
  peak = 0;

  /** Leave mixed or voiced frames alone, including quiet lower-pitched voices.
   * Require over 84% of the input energy to be rejected by the high pass.
   */
  lowFrequencyDominates(rawRms: number): boolean {
    return this.rms < rawRms * 0.4;
  }

  measure(samples: Float32Array): void {
    if (!this.primed && samples.length) {
      // A device offset at microphone startup is not a speech transient.
      this.low.prime(Number.isFinite(samples[0]) ? samples[0] : 0);
      this.primed = true;
    }
    let sum = 0;
    let peak = 0;
    for (let i = 0; i < samples.length; i++) {
      const x = Number.isFinite(samples[i]) ? samples[i] : 0;
      const y = this.high.step(this.middle.step(this.low.step(x)));
      sum += y * y;
      peak = Math.max(peak, Math.abs(y));
    }
    this.rms = Math.sqrt(sum / Math.max(samples.length, 1));
    this.peak = peak;
  }
}

/** Use the same decision for both capture paths and the offline stress test.
 * Absence of a band measurement retains the broadband detector for callers
 * that only have frame-level statistics. Noise adaptation is applied by the
 * caller exclusively in standby or while waiting for an onset.
 */
export function detectSpeechActivity(
  rawRms: number,
  rawPeak: number,
  noiseFloor: number,
  meter?: SpeechBandMeter16k,
) {
  const low = meter && meter.lowFrequencyDominates(rawRms) ? meter : null;
  const rms = low ? low.rms : rawRms;
  const peak = low ? Math.min(rawPeak, low.peak) : rawPeak;
  const onset = Math.max(MIN_SPEECH_RMS_ONSET, noiseFloor * 2);
  const hold = Math.max(MIN_SPEECH_RMS_HOLD, noiseFloor * 1.4);
  return {
    rms,
    isOnsetFrame: rms >= onset || peak >= onset * 3,
    isVoicedFrame: rms >= hold || peak >= hold * 3,
    quietFloor: Math.min(
      MAX_NOISE_FLOOR,
      Math.max(MIN_NOISE_FLOOR, noiseFloor * 0.95 + rms * 0.05),
    ),
  };
}
