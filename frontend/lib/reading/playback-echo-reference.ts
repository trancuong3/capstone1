// Only compare against audio that this player actually finished. A transcript
// match is not evidence of echo: repeating the very same word is the exercise.
const RATE = 16_000;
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

function reduce(samples: Float32Array) {
  const down = new Float32Array(Math.floor(samples.length / 4));
  let power = 0;
  let peakBlock = 0;
  let peakIndex = 0;
  let block = 0;
  for (let i = 0, j = 0; i < down.length; i++, j += 4) {
    const value =
      (samples[j] + samples[j + 1] + samples[j + 2] + samples[j + 3]) / 4;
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

function isPlaybackCopy(ref: Signal, mic: Signal): boolean {
  // Align on the loudest 160 ms. Only short practice clips use this bounded
  // search. The final check below scores the whole recording, including tails.
  const width = BLOCK * 8;
  const from = Math.max(
    0,
    Math.min(ref.peakIndex - 3 * BLOCK, ref.down.length - width),
  );
  if (ref.down.length < width || mic.down.length < width) return false;
  let best = 0;
  let shift = 0;
  let level = 0;
  for (let j = 0; j < width; j++) level += mic.down[j] ** 2;
  for (let i = 0; i <= mic.down.length - width; i++) {
    if (i) level += mic.down[i + width - 1] ** 2 - mic.down[i - 1] ** 2;
    if (level < mic.peakBlock * 0.5) continue;
    let dot = 0;
    for (let j = 0; j < width; j++) dot += ref.down[from + j] * mic.down[i + j];
    const match = (dot * Math.abs(dot)) / level;
    if (match > best) {
      best = match;
      shift = i - from;
    }
  }
  if (!best) return false;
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
  return correlation / Math.sqrt(ref.power * mic.power) >= 0.9;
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
    const mic = reduce(pcm);
    return Boolean(mic && isPlaybackCopy(this.reference, mic));
  };
}
