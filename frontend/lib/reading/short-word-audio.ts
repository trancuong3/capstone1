import {
  isBoundedNoiseBurst16k,
  isStationaryNonSpeech16k,
} from "./stationary-non-speech";

/** Isolated beats can occupy many frames, but a syllable has adjacent energy. */
function measureSpeechFrames(levels: readonly number[]) {
  let sustained = 0;
  for (let i = 2; i < levels.length; i++) {
    sustained = Math.max(
      sustained,
      Math.min(levels[i - 2], levels[i - 1], levels[i]),
    );
  }
  const sorted = [...levels].sort((a, b) => b - a);
  const floor = sorted[Math.floor(sorted.length * 0.85)] ?? 0;
  return { sustained, floor };
}

async function decodeAudio(blob: Blob, sampleRate: number, forSpeech = false) {
  if (typeof OfflineAudioContext === "undefined") return null;
  let decoded: AudioBuffer;
  try {
    const decoder = new OfflineAudioContext(1, 1, sampleRate);
    decoded = await decoder.decodeAudioData(await blob.arrayBuffer());
  } catch {
    // MediaRecorder codecs supported by <audio> may differ from Web Audio.
    return null;
  }

  let peak = 0;
  let bestScore = -1;
  let samples = decoded.getChannelData(0);
  for (let channel = 0; channel < decoded.numberOfChannels; channel++) {
    const signal = decoded.getChannelData(channel);
    let channelPeak = 0;
    const levels: number[] = [];
    const frame = sampleRate / 50;
    let power = 0;
    for (let i = 0; i < signal.length; i++) {
      const sample = signal[i];
      channelPeak = Math.max(channelPeak, Math.abs(sample));
      if (forSpeech && decoded.numberOfChannels > 1) {
        power += sample * sample;
        if ((i + 1) % frame === 0) {
          levels.push(Math.sqrt(power / frame));
          power = 0;
        }
      }
    }
    if (!Number.isFinite(channelPeak)) continue;
    // A tap in one stereo channel can be louder than all the speech in the
    // other. Compare sustained 20 ms frames above the room noise instead.
    let score = channelPeak;
    if (levels.length >= 3) {
      const { sustained, floor } = measureSpeechFrames(levels);
      score = Math.max(0, sustained - floor);
    }
    if (score > bestScore) {
      bestScore = score;
      peak = channelPeak;
      samples = signal;
    }
  }
  return { samples, peak };
}

function encodeMonoWav(
  samples: Float32Array,
  sampleRate: number,
  gain: number,
  softLimit = false,
) {
  const pcmBytes = samples.length * 2;
  const wav = new DataView(new ArrayBuffer(44 + pcmBytes));
  wav.setUint32(0, 0x52494646); // RIFF
  wav.setUint32(4, 36 + pcmBytes, true);
  wav.setUint32(8, 0x57415645); // WAVE
  wav.setUint32(12, 0x666d7420); // fmt
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true); // PCM
  wav.setUint16(22, 1, true); // mono
  wav.setUint32(24, sampleRate, true);
  wav.setUint32(28, sampleRate * 2, true);
  wav.setUint16(32, 2, true);
  wav.setUint16(34, 16, true);
  wav.setUint32(36, 0x64617461); // data
  wav.setUint32(40, pcmBytes, true);
  for (let i = 0; i < samples.length; i++) {
    const scaled = samples[i] * gain;
    const level = softLimit
      ? 0.94 * Math.tanh(scaled / 0.94)
      : Math.max(-0.9, Math.min(0.9, scaled));
    wav.setInt16(44 + i * 2, Math.round(level * 32767), true);
  }
  return new Blob([wav.buffer], { type: "audio/wav" });
}

export type PreparedShortWordAudio = Blob & {
  readonly blob: Blob;
  readonly pcm16k: Float32Array | null;
};

function attachShortWordAudioMeta(
  blob: Blob,
  pcm16k: Float32Array | null,
): PreparedShortWordAudio {
  try {
    Object.defineProperties(blob, {
      blob: { value: blob, enumerable: true, configurable: true },
      pcm16k: { value: pcm16k, enumerable: true, configurable: true },
    });
    return blob as PreparedShortWordAudio;
  } catch {
    const copy = new Blob([blob], { type: blob.type });
    Object.defineProperties(copy, {
      blob: { value: copy, enumerable: true, configurable: true },
      pcm16k: { value: pcm16k, enumerable: true, configurable: true },
    });
    return copy as PreparedShortWordAudio;
  }
}

function encodeConditionedMonoWav(samples: Float32Array, sampleRate: number) {
  const pcmBytes = samples.length * 2;
  const wav = new DataView(new ArrayBuffer(44 + pcmBytes));
  wav.setUint32(0, 0x52494646); // RIFF
  wav.setUint32(4, 36 + pcmBytes, true);
  wav.setUint32(8, 0x57415645); // WAVE
  wav.setUint32(12, 0x666d7420); // fmt
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true); // PCM
  wav.setUint16(22, 1, true); // mono
  wav.setUint32(24, sampleRate, true);
  wav.setUint32(28, sampleRate * 2, true);
  wav.setUint16(32, 2, true);
  wav.setUint16(34, 16, true);
  wav.setUint32(36, 0x64617461); // data
  wav.setUint32(40, pcmBytes, true);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    wav.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
  }
  return new Blob([wav.buffer], { type: "audio/wav" });
}

/** Bridge only isolated, abrupt clicks before the high-pass filter spreads their energy. */
function repairShortClicks(samples: Float32Array, sampleRate: number) {
  const guard = Math.round(sampleRate * 0.002);
  let repaired: Float32Array | undefined;
  for (let i = guard; i + 2 * guard < samples.length; i++) {
    const peak = Math.abs(samples[i]);
    const quiet = peak / 8;
    if (peak < 0.1 || Math.abs(samples[i - 1]) > quiet) continue;
    let end = i + 1;
    while (end <= i + guard && Math.abs(samples[end]) > quiet) end++;
    if (end > i + guard) continue;

    // At most 2 ms, with 2 ms of much quieter audio on both sides.
    // A sustained onset or fricative must pass through unchanged.
    let isolated = true;
    for (let j = 0; j < guard; j++) {
      if (
        Math.abs(samples[i - 1 - j]) > quiet ||
        Math.abs(samples[end + j]) > quiet
      ) {
        isolated = false;
        break;
      }
    }
    if (!isolated) continue;
    repaired ??= samples.slice();
    const left = samples[i - 1];
    const slope = (samples[end] - left) / (end - i + 1);
    for (let j = i; j < end; j++) repaired[j] = left + (j - i + 1) * slope;
    i = end - 1;
  }
  return repaired ?? samples;
}

/** Condition the signal without cutting the child's initial or final consonants. */
export async function prepareShortWordAudio(
  blob: Blob,
): Promise<PreparedShortWordAudio | null> {
  const sampleRate = 16_000;
  const audio = await decodeAudio(blob, sampleRate, true);
  // Không giải mã được trên thiết bị thì giữ bản gốc để nguồn khác xử lý. Tín hiệu đã đo mà gần
  // như im lặng thì bỏ.
  if (!audio) return attachShortWordAudioMeta(blob, null);
  if (audio.peak < 0.00015) return null;

  const frameLength = sampleRate / 50; // 20ms (320 samples)
  const frameRms: number[] = [];
  const input = repairShortClicks(audio.samples, sampleRate);
  // A brief beep surrounded by silence can look like a word to the level
  // meter. Check the unamplified capture before adding synthetic padding.
  if (isBoundedNoiseBurst16k(input, true)) return null;
  // Recorder codecs ring at abrupt starts and stops. Check the original
  // signal before padding, filtering and gain change those edges further.
  // Check the full window first. Removing codec edges up front would
  // miss bursts just long enough for the sustained-noise check.
  const edge = 128;
  let start = 0;
  let end = input.length;
  while (start < end && Math.abs(input[start]) <= 0.0008) start++;
  while (end > start && Math.abs(input[end - 1]) <= 0.0008) end--;
  const active = input.subarray(start, end);
  if (
    isStationaryNonSpeech16k(active) ||
    (active.length > 2 * edge &&
      isStationaryNonSpeech16k(active.subarray(edge, active.length - edge)))
  ) {
    return null;
  }
  const filteredSamples = new Float32Array(input.length);
  // Roll off rumble and mic DC below the speech band.
  const highPass = 1 / (1 + (2 * Math.PI * 75) / sampleRate);
  let previous = 0;
  let filtered = 0;
  let power = 0;
  for (let i = 0; i < input.length; i++) {
    const sample = input[i];
    filtered = highPass * (filtered + sample - previous);
    previous = sample;
    filteredSamples[i] = filtered;
    power += filtered * filtered;
    if ((i + 1) % frameLength === 0) {
      frameRms.push(Math.sqrt(power / frameLength));
      power = 0;
    }
  }
  if (input.length % frameLength) {
    frameRms.push(Math.sqrt(power / (input.length % frameLength)));
  }

  const { sustained: refLevel, floor } = measureSpeechFrames(frameRms);
  // A steady hum can be louder than speech. Require some variation over a
  // half-second take, while allowing a short, level vowel from the first frame.
  if (
    refLevel < 0.0006 ||
    (refLevel < 0.003 && refLevel < floor * 1.8) ||
    (frameRms.length >= 25 && refLevel < floor * 1.15)
  )
    return null;

  const activeThresh = Math.max(
    0.0006,
    Math.min(0.002, floor * 1.8),
    refLevel * 0.15,
  );
  const activeIndices: number[] = [];
  const voicedLevels: number[] = [];
  for (let idx = 0; idx < frameRms.length; idx++) {
    if (frameRms[idx] >= activeThresh) {
      activeIndices.push(idx);
      voicedLevels.push(frameRms[idx]);
    }
  }

  if (voicedLevels.length < 3) return null;
  voicedLevels.sort((a, b) => a - b);
  const speechLevel =
    voicedLevels[Math.floor((voicedLevels.length - 1) * 0.9)] ?? 0;
  if (speechLevel < 0.00015) return null;

  const maxDeadSamples = Math.round(sampleRate * 0.3);
  const onsetMargin = Math.round(sampleRate * 0.16);
  const trailMargin = Math.round(sampleRate * 0.2);

  const firstActiveSample = activeIndices[0] * frameLength;
  const lastActiveSample = Math.min(
    filteredSamples.length,
    (activeIndices[activeIndices.length - 1] + 1) * frameLength,
  );
  const leadSilence = firstActiveSample;
  const trailSilence = filteredSamples.length - lastActiveSample;

  const sliceStart =
    leadSilence > maxDeadSamples
      ? Math.max(0, firstActiveSample - onsetMargin)
      : 0;
  const sliceEnd =
    trailSilence > maxDeadSamples
      ? Math.min(filteredSamples.length, lastActiveSample + trailMargin)
      : filteredSamples.length;

  const trimmed =
    sliceEnd > sliceStart
      ? filteredSamples.subarray(sliceStart, sliceEnd)
      : filteredSamples;
  const preservedLead = firstActiveSample - sliceStart;
  const preservedTrail = sliceEnd - lastActiveSample;
  const leadPad = Math.max(0, onsetMargin - preservedLead);
  const trailPad = Math.max(0, trailMargin - preservedTrail);

  const prepared = new Float32Array(leadPad + trimmed.length + trailPad);
  prepared.set(trimmed, leadPad);

  const gain =
    speechLevel >= 0.065 ? 1 : Math.max(1, Math.min(12, 0.085 / speechLevel));
  const conditioned = new Float32Array(prepared.length);
  for (let i = 0; i < prepared.length; i++) {
    const scaled = prepared[i] * gain;
    conditioned[i] = 0.94 * Math.tanh(scaled / 0.94);
  }
  const wavBlob = encodeConditionedMonoWav(conditioned, sampleRate);
  return attachShortWordAudioMeta(wavBlob, conditioned);
}

export interface PrepareWordSampleOptions {
  readonly repeat?: boolean;
}

/** Prepare a crisp, audible Vietnamese word sample (single read by default). */
export async function prepareWordSampleAudio(
  blob: Blob,
  options?: PrepareWordSampleOptions,
): Promise<Blob> {
  const sampleRate = 24_000;
  const audio = await decodeAudio(blob, sampleRate);
  if (!audio || audio.peak < 0.001) return blob;
  const gain = Math.min(4, 0.84 / audio.peak);
  if (options?.repeat !== true) {
    return encodeMonoWav(audio.samples, sampleRate, gain);
  }
  const gap = Math.round(sampleRate * 0.34);
  const samples = new Float32Array(audio.samples.length * 2 + gap);
  samples.set(audio.samples);
  samples.set(audio.samples, audio.samples.length + gap);
  return encodeMonoWav(samples, sampleRate, gain);
}
