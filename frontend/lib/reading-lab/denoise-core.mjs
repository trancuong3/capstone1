// Demonstration only. Float32 mono at 16 kHz, no strings from the book or ASR.
// The 16 kHz DPDFNet2 export needs a 320-point real transform. Use five
// 64-point radix-2 transforms, then combine the sub-sequences by frequency.
const N = 320;
const HOP = 160;
const ORDER = 64;
const bitReverse = new Uint8Array(ORDER);
const cos = new Float64Array(N);
const sin = new Float64Array(N);
const window320 = new Float64Array(N);
for (let i = 0; i < N; i++) {
  const phase = (2 * Math.PI * i) / N;
  cos[i] = Math.cos(phase);
  sin[i] = Math.sin(phase);
  window320[i] = Math.sin(
    (Math.PI / 2) * Math.sin((Math.PI * (i + 0.5)) / N) ** 2,
  );
  if (i < ORDER) {
    let value = 0;
    for (let b = 0; b < 6; b++) value = (value << 1) | ((i >> b) & 1);
    bitReverse[i] = value;
  }
}

export function realTransform320() {
  const r = new Float64Array(N);
  const im = new Float64Array(N);
  // Inversion uses the conjugate of the Hermitian spectrum and a 1/N scale.
  function transform(input, output, inverse) {
    for (let p = 0; p < 5; p++) {
      const base = p * ORDER;
      for (let i = 0; i < ORDER; i++) {
        const a = p + i * 5;
        const j = base + bitReverse[i];
        const bin = Math.min(a, N - a);
        r[j] = inverse ? input[2 * bin] : input[a];
        im[j] = inverse ? (a <= HOP ? -1 : 1) * input[2 * bin + 1] : 0;
      }
      for (let size = 2; size <= ORDER; size *= 2) {
        const half = size >> 1;
        for (let offset = base; offset < base + ORDER; offset += size) {
          for (let k = 0; k < half; k++) {
            const i = offset + k,
              j = i + half;
            const phase = k * (N / size);
            const dr = r[j] * cos[phase] + im[j] * sin[phase];
            const di = im[j] * cos[phase] - r[j] * sin[phase];
            r[j] = r[i] - dr;
            im[j] = im[i] - di;
            r[i] += dr;
            im[i] += di;
          }
        }
      }
    }
    const count = inverse ? N : HOP + 1;
    for (let k = 0; k < count; k++) {
      let real = 0,
        imaginary = 0;
      for (let p = 0; p < 5; p++) {
        const phase = (p * k) % N;
        const j = p * ORDER + (k % ORDER);
        real += r[j] * cos[phase] + im[j] * sin[phase];
        if (!inverse) imaginary += im[j] * cos[phase] - r[j] * sin[phase];
      }
      if (inverse) output[k] = real / N;
      else {
        output[2 * k] = real;
        output[2 * k + 1] = imaginary;
      }
    }
  }
  return {
    forward: (frame, spectrum) => transform(frame, spectrum, false),
    inverse: (spectrum, frame) => transform(spectrum, frame, true),
  };
}

/** Match the normalization state in the pinned Ceva 16 kHz DPDFNet2 export. */
export function dpdfState() {
  const values = new Float32Array(45424);
  for (let i = 0; i < 32; i++) values[i] = -60 - (30 * i) / 31;
  for (let i = 0; i < 96; i++) values[32 + i] = 0.001 - (0.0009 * i) / 95;
  return values;
}

export async function dpdfClip(input, runFrame, progress) {
  if (!input.length) return input.slice();
  const fft = realTransform320();
  const frame = new Float32Array(N);
  const spectrum = new Float32Array(N + 2);
  const result = new Float32Array(input.length);
  // Centered Vorbis window, reflected left margin. Flush look-ahead to
  // retain short endings. Four model hops are delayed relative to the input.
  const delay = 4 * HOP;
  const total = Math.floor((input.length + 1600) / HOP) + 1;
  for (let k = 0; k < total; k++) {
    const start = k * HOP - HOP;
    for (let i = 0; i < N; i++) {
      const j = Math.abs(start + i);
      frame[i] = (j < input.length ? input[j] : 0) * window320[i];
    }
    fft.forward(frame, spectrum);
    const enhanced = await runFrame(spectrum);
    if (enhanced.length !== N + 2) throw Error("Invalid DPDFNet2 spectrum");
    if (k >= 4) {
      fft.inverse(enhanced, frame);
      for (let i = 0; i < N; i++) {
        const j = start - delay + i;
        if (j >= 0 && j < input.length) result[j] += frame[i] * window320[i];
      }
    }
    if (k % 32 === 31) progress?.((k + 1) / total);
  }
  // A centered Vorbis pair has unity overlap-add gain. Combining the aligned
  // signals here is equivalent to mixing spectra before linear synthesis.
  const dry = 10 ** (-12 / 20);
  for (let i = 0; i < result.length; i++)
    result[i] = dry * input[i] + (1 - dry) * result[i];
  return result;
}

export function gtcrnClip(input, processor) {
  const hop = 256;
  const block = new Float32Array(hop);
  const result = new Float32Array(input.length);
  for (let i = 0; i < input.length + hop; i += hop) {
    block.fill(0);
    block.set(input.subarray(i, i + hop));
    const y = processor.process(block);
    if (i >= hop)
      result.set(y.subarray(0, Math.min(hop, input.length + hop - i)), i - hop);
  }
  return result;
}

// Symmetric low-pass polyphase filter. The windowed sinc is centered on
// each output time. No wrap-around or sample offset at the clip boundaries.
function i0(value) {
  let term = 1,
    sum = 1;
  for (let n = 1; n <= 22; n++) {
    term *= (value * value) / (4 * n * n);
    sum += term;
  }
  return sum;
}
const taps = new Float64Array(61);
let scale = 0;
for (let i = -30; i <= 30; i++) {
  const p = (Math.PI * i) / 3;
  const sinc = i === 0 ? 1 : Math.sin(p) / p;
  taps[i + 30] = sinc * i0(5 * Math.sqrt(1 - (i / 30) ** 2));
  scale += taps[i + 30];
}
for (let i = 0; i < taps.length; i++) taps[i] /= scale;

export function at48k(input) {
  const out = new Float32Array(input.length * 3);
  for (let i = 0; i < out.length; i++) {
    let sum = 0;
    for (let k = i % 3; k < taps.length; k += 3) {
      const j = (i + 30 - k) / 3;
      if (j >= 0 && j < input.length) sum += input[j] * taps[k];
    }
    out[i] = 3 * sum;
  }
  return out;
}
export function at16k(input) {
  const out = new Float32Array(Math.ceil(input.length / 3));
  for (let i = 0; i < out.length; i++) {
    let sum = 0;
    for (let k = 0; k < taps.length; k++) {
      const j = i * 3 + 30 - k;
      if (j >= 0 && j < input.length) sum += input[j] * taps[k];
    }
    out[i] = sum;
  }
  return out;
}

export function mixWithInput(input, filtered, dry) {
  if (input.length !== filtered.length || !(dry >= 0 && dry <= 1))
    throw Error("Invalid mix");
  let original = 0,
    enhanced = 0;
  for (let i = 0; i < input.length; i++) {
    original += input[i] ** 2;
    enhanced += filtered[i] ** 2;
  }
  const multiplier = Math.min(
    3,
    Math.sqrt(original / Math.max(enhanced, 1e-16 * input.length)),
  );
  const out = new Float32Array(input.length);
  let peak = 0;
  for (let i = 0; i < out.length; i++) {
    out[i] = filtered[i] * multiplier * (1 - dry) + input[i] * dry;
    peak = Math.max(peak, Math.abs(out[i]));
  }
  if (!Number.isFinite(peak)) throw Error("Invalid sample");
  if (peak > 0.98) for (let i = 0; i < out.length; i++) out[i] *= 0.98 / peak;
  return out;
}
