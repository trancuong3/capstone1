// Optional noise-reduction reference. Same finite-clip, 6 dB bounded
// spectral Wiener gain as scripts/viread_noise/alternatives.py. No model,
// no clean reference, no microphone and no adaptation between readers.
const SIZE = 512;
const HOP = 160;
const BINS = SIZE / 2 + 1;
const minimumGain = 10 ** (-6 / 20);
const cos = new Float64Array(SIZE);
const sin = new Float64Array(SIZE);
const window512 = new Float64Array(SIZE);
const reverse = new Uint16Array(SIZE);
for (let i = 0; i < SIZE; i++) {
  const phase = (2 * Math.PI * i) / SIZE;
  cos[i] = Math.cos(phase);
  sin[i] = Math.sin(phase);
  window512[i] = (1 - cos[i]) / 2;
  for (let b = 0; b < 9; b++) reverse[i] = (reverse[i] << 1) | ((i >> b) & 1);
}

function fft(re, im, inverse) {
  for (let i = 0; i < SIZE; i++) {
    const j = reverse[i];
    if (i >= j) continue;
    const r = re[i],
      v = im[i];
    re[i] = re[j];
    im[i] = im[j];
    re[j] = r;
    im[j] = v;
  }
  for (let size = 2; size <= SIZE; size *= 2) {
    const half = size >> 1;
    for (let base = 0; base < SIZE; base += size) {
      for (let i = base; i < base + half; i++) {
        const k = (i - base) * (SIZE / size);
        const s = inverse ? sin[k] : -sin[k];
        const j = i + half;
        const dr = cos[k] * re[j] - s * im[j];
        const di = cos[k] * im[j] + s * re[j];
        re[j] = re[i] - dr;
        im[j] = im[i] - di;
        re[i] += dr;
        im[i] += di;
      }
    }
  }
}

function reflect(index, end) {
  return index < 0 ? -1 - index : index >= end ? 2 * end - 1 - index : index;
}

export function wienerClip(input) {
  if (input.length < SIZE) return input.slice();
  const frames = 1 + Math.ceil(input.length / HOP);
  const re = new Float64Array(SIZE),
    im = new Float64Array(SIZE);
  const real = new Float32Array(frames * BINS);
  const imag = new Float32Array(frames * BINS);
  const power = new Float32Array(frames * BINS);
  for (let t = 0; t < frames; t++) {
    const start = t * HOP - SIZE / 2;
    for (let i = 0; i < SIZE; i++) {
      const j = start + i;
      re[i] = (j >= 0 && j < input.length ? input[j] : 0) * window512[i];
      im[i] = 0;
    }
    fft(re, im, false);
    for (let i = 0; i < BINS; i++) {
      const k = i * frames + t;
      real[k] = re[i];
      imag[k] = im[i];
      power[k] = re[i] ** 2 + im[i] ** 2;
    }
  }
  // Estimate noise separately per frequency. Never suppress more than 6 dB,
  // even for a sustained vowel with little evidence of background silence.
  const gain = new Float32Array(power.length);
  const q = (frames - 1) * 0.2;
  const a = Math.floor(q);
  const sorted = new Float32Array(frames);
  for (let i = 0; i < BINS; i++) {
    const offset = i * frames;
    sorted.set(power.subarray(offset, offset + frames));
    sorted.sort();
    const noise =
      (sorted[a] + (q - a) * (sorted[a + 1] - sorted[a])) / -Math.log(0.8);
    for (let t = 0; t < frames; t++) {
      let sum = 0;
      for (let d = -2; d <= 2; d++)
        sum += power[offset + reflect(t + d, frames)];
      const signal = Math.max(0, sum / 5 - noise);
      gain[offset + t] = Math.max(
        minimumGain,
        signal / Math.max(signal + noise, 1e-15),
      );
    }
  }
  const sum = new Float32Array(input.length);
  const norm = new Float32Array(input.length);
  for (let t = 0; t < frames; t++) {
    for (let i = 0; i < BINS; i++) {
      let g = 0;
      for (let f = i - 1; f <= i + 1; f++) {
        const offset = reflect(f, BINS) * frames;
        for (let k = t - 1; k <= t + 1; k++)
          g += gain[offset + reflect(k, frames)];
      }
      const k = i * frames + t;
      re[i] = (real[k] * g) / 9;
      im[i] = (imag[k] * g) / 9;
      if (i !== 0 && i !== SIZE / 2) {
        re[SIZE - i] = re[i];
        im[SIZE - i] = -im[i];
      }
    }
    fft(re, im, true);
    const start = t * HOP - SIZE / 2;
    for (let i = 0; i < SIZE; i++) {
      const p = start + i;
      if (p >= 0 && p < sum.length) {
        sum[p] += (re[i] * window512[i]) / SIZE;
        norm[p] += window512[i] ** 2;
      }
    }
  }
  for (let i = 0; i < sum.length; i++) sum[i] /= norm[i];
  return sum;
}
