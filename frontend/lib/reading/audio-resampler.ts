const TARGET_SAMPLE_RATE = 16_000;

/** Giữ trạng thái giữa các khung khi đổi tần số lấy mẫu về 16 kHz để không đứt tín hiệu ở ranh giới. */
export class StatefulResampler16k {
  private readonly ratio: number;
  private readonly needsFilter: boolean;
  private readonly b0: number;
  private readonly b1: number;
  private readonly b2: number;
  private readonly a1: number;
  private readonly a2: number;
  private filterInitialized = false;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;
  private hasPrevFiltered = false;
  private prevFiltered = 0;
  private phase = 0;

  constructor(private readonly inputRate: number) {
    this.ratio =
      inputRate > 0 && inputRate !== TARGET_SAMPLE_RATE
        ? inputRate / TARGET_SAMPLE_RATE
        : 1;
    this.needsFilter = inputRate > TARGET_SAMPLE_RATE;
    if (this.needsFilter) {
      // 2nd-order Butterworth anti-aliasing low-pass filter (fc = 7.2 kHz)
      // before decimation from 44.1/48 kHz -> 16 kHz to preserve Vietnamese sibilants (s/x, ch/tr).
      const fc = Math.min(7_200, TARGET_SAMPLE_RATE * 0.45);
      const omega = (2 * Math.PI * fc) / inputRate;
      const sinW = Math.sin(omega);
      const cosW = Math.cos(omega);
      const alpha = sinW / (2 * Math.SQRT1_2);
      const a0 = 1 + alpha;
      this.b0 = (1 - cosW) / 2 / a0;
      this.b1 = (1 - cosW) / a0;
      this.b2 = this.b0;
      this.a1 = (-2 * cosW) / a0;
      this.a2 = (1 - alpha) / a0;
    } else {
      this.b0 = 1;
      this.b1 = 0;
      this.b2 = 0;
      this.a1 = 0;
      this.a2 = 0;
    }
  }

  reset(): void {
    this.filterInitialized = false;
    this.x1 = 0;
    this.x2 = 0;
    this.y1 = 0;
    this.y2 = 0;
    this.hasPrevFiltered = false;
    this.prevFiltered = 0;
    this.phase = 0;
  }

  process(input: Float32Array): Float32Array {
    const n = input.length;
    if (n === 0) return new Float32Array(0);
    if (this.inputRate === TARGET_SAMPLE_RATE || this.inputRate <= 0) {
      return new Float32Array(input);
    }

    let source: Float32Array;
    if (this.needsFilter) {
      source = new Float32Array(n);
      if (!this.filterInitialized) {
        const init = input[0];
        this.x1 = init;
        this.x2 = init;
        this.y1 = init;
        this.y2 = init;
        this.filterInitialized = true;
      }
      let { x1, x2, y1, y2 } = this;
      const { b0, b1, b2, a1, a2 } = this;
      for (let i = 0; i < n; i += 1) {
        const x0 = input[i];
        const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        source[i] = y0;
        x2 = x1;
        x1 = x0;
        y2 = y1;
        y1 = y0;
      }
      this.x1 = x1;
      this.x2 = x2;
      this.y1 = y1;
      this.y2 = y2;
    } else {
      source = input;
    }

    if (!this.hasPrevFiltered) {
      this.prevFiltered = source[0];
      this.hasPrevFiltered = true;
    }

    const ratio = this.ratio;
    let pos = this.phase;
    const maxPos = n - 1;
    const estimatedOut =
      pos <= maxPos ? Math.floor((maxPos - pos) / ratio) + 2 : 0;
    const out = new Float32Array(Math.max(0, estimatedOut));
    let outIdx = 0;

    while (pos <= maxPos) {
      if (pos < 0) {
        const frac = pos + 1;
        out[outIdx] =
          this.prevFiltered + (source[0] - this.prevFiltered) * frac;
      } else {
        const idx = Math.floor(pos);
        const frac = pos - idx;
        if (frac === 0 || idx >= maxPos) {
          out[outIdx] = source[idx];
        } else {
          const s0 = source[idx];
          const s1 = source[idx + 1];
          out[outIdx] = s0 + (s1 - s0) * frac;
        }
      }
      outIdx += 1;
      pos += ratio;
    }

    this.prevFiltered = source[n - 1];
    this.phase = pos - n;
    return outIdx === out.length ? out : out.subarray(0, outIdx);
  }
}

export function downsampleTo16k(
  input: Float32Array,
  inputRate: number,
): Float32Array {
  return new StatefulResampler16k(inputRate).process(input);
}
