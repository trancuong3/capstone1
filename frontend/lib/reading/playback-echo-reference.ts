// Only compare against audio that this player actually finished. A transcript
// match is not evidence of echo: repeating the very same word is the exercise.
const RATE = 16_000;
const MIN_EXPLAINED_POWER = 0.9;
const BLOCK = 80; // 20 ms at 4 kHz
const REFERENCE_LIFETIME_MS = 8_000;
const MAX_REFERENCE_SECONDS = 4;

async function decodePlayback(blob: Blob): Promise<Float32Array | null> {
  if (
    typeof OfflineAudioContext === "undefined" ||
    !blob.size ||
    blob.size > 800_000
  )
    return null;
  const decoder = new OfflineAudioContext(1, 1, RATE);
  const audio = await decoder.decodeAudioData(await blob.arrayBuffer());
  return audio.numberOfChannels ? audio.getChannelData(0) : null;
}

function averageFour(samples: Float32Array, j: number) {
  return (samples[j] + samples[j + 1] + samples[j + 2] + samples[j + 3]) / 4;
}

function reduce(samples: Float32Array) {
  const down = new Float32Array(Math.floor(samples.length / 4));
  let power = 0;
  let peakBlock = 0;
  let peakIndex = 0;
  let block = 0;
  for (let i = 0, j = 0; i < down.length; i++, j += 4) {
    const value = averageFour(samples, j);
    down[i] = value;
    power += value * value;
    block += value * value;
    if ((i + 1) % BLOCK === 0) {
      if (block > peakBlock) {
        peakBlock = block;
        peakIndex = i + 1 - BLOCK;
      }
      block = 0;
    }
  }
  // A click, silence, clipping artefact or invalid buffer cannot establish a copy.
  if (!Number.isFinite(power) || peakBlock < 1e-6 || power < 2 * peakBlock)
    return null;
  return { down, power, peakBlock, peakIndex };
}

type Signal = NonNullable<ReturnType<typeof reduce>>;

function isPlaybackCopy(ref: Signal, samples: Float32Array): boolean {
  const coarse = reduce(samples);
  if (!coarse) return false;
  // Align on the loudest 160 ms. Only short practice clips use this bounded
  // search. The final check below scores the whole recording, including tails.
  const width = BLOCK * 8;
  const from = Math.max(
    0,
    Math.min(ref.peakIndex - 3 * BLOCK, ref.down.length - width),
  );
  if (ref.down.length < width || coarse.down.length < width) return false;
  let best = 0;
  let shift = 0;
  let level = 0;
  for (let j = 0; j < width; j++) level += coarse.down[j] ** 2;
  for (let i = 0; i <= coarse.down.length - width; i++) {
    if (i) level += coarse.down[i + width - 1] ** 2 - coarse.down[i - 1] ** 2;
    if (level < coarse.peakBlock * 0.5) continue;
    let dot = 0;
    for (let j = 0; j < width; j++)
      dot += ref.down[from + j] * coarse.down[i + j];
    // A microphone can invert polarity without changing the sound.
    const match = (dot * dot) / level;
    if (match > best) {
      best = match;
      shift = i - from;
    }
  }
  if (!best) return false;

  // A vowel can align one pitch period away when a 16 kHz take falls
  // between 4 kHz samples. Refine just one 20 ms block around that peak.
  const start = (from + shift) * 4;
  const radius = (BLOCK * 4) / 2;
  let aligned = start;
  for (let offset = start - radius; offset <= start + radius; offset++) {
    if (offset === start || offset < 0 || offset + width * 4 > samples.length)
      continue;
    let dot = 0;
    let power = 0;
    for (let j = 0; j < width; j++) {
      const value = averageFour(samples, offset + 4 * j);
      power += value * value;
      dot += ref.down[from + j] * value;
    }
    if (power < coarse.peakBlock * 0.5) continue;
    const score = (dot * dot) / power;
    if (score > best) {
      best = score;
      aligned = offset;
    }
  }
  const phase = aligned % 4;
  const mic = phase ? reduce(samples.subarray(phase)) : coarse;
  if (!mic) return false;
  shift = Math.floor(aligned / 4) - from;
  let correlation = 0;
  let extraBlocks = 0;
  for (let i = 0; i < mic.down.length; i += BLOCK) {
    let inputPower = 0;
    let referencePower = 0;
    for (let j = i; j < Math.min(i + BLOCK, mic.down.length); j++) {
      const x = ref.down[j - shift] ?? 0;
      const y = mic.down[j];
      correlation += x * y;
      inputPower += y * y;
      referencePower += x * x;
    }
    // Keep a quiet independent syllable even if the replay dominates the take.
    if (
      inputPower > mic.peakBlock * 0.01 &&
      referencePower < ref.peakBlock * 0.001
    ) {
      if (++extraBlocks >= 3) return false;
    } else {
      extraBlocks = 0;
    }
  }
  // Compare explained power, not signed amplitude. If another voice
  // contributes appreciable energy, keep the take for assessment.
  return (
    correlation * correlation >= MIN_EXPLAINED_POWER * ref.power * mic.power
  );
}

export class PlaybackEchoReference {
  private generation = 0;
  private reference: Signal | null = null;
  private expiresAt = 0;
  private expiry?: ReturnType<typeof setTimeout>;

  clear = () => {
    this.generation++;
    clearTimeout(this.expiry);
    this.expiry = undefined;
    this.reference = null;
  };

  async remember(blob: Blob, decode = decodePlayback): Promise<void> {
    this.clear();
    const generation = this.generation;
    this.expiresAt = performance.now() + REFERENCE_LIFETIME_MS;
    this.expiry = setTimeout(this.clear, REFERENCE_LIFETIME_MS);
    try {
      const pcm = await decode(blob);
      if (
        generation !== this.generation ||
        !pcm ||
        pcm.length > RATE * MAX_REFERENCE_SECONDS
      )
        return;
      this.reference = reduce(pcm);
    } catch {
      // A codec that cannot be decoded locally is never proof of echo.
    }
  }

  matches = (pcm: Float32Array | null | undefined): boolean => {
    if (
      !this.reference ||
      !pcm?.length ||
      pcm.length > 12 * RATE ||
      performance.now() >= this.expiresAt
    )
      return false;
    return isPlaybackCopy(this.reference, pcm);
  };
}
