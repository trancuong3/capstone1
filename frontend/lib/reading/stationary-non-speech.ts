// A 16 kHz capture can have enough energy for VAD without containing speech.
// A short burst normally needs quiet on both sides. See the first-buffer case below.
const FRAME = 640; // 40 ms

/** Only a full, isolated burst can use a shorter observation window.
 * Do not infer silence from a VAD cut or an unrecorded side of the clip.
 */
export function isBoundedNoiseBurst16k(
  samples: Float32Array,
  recorderEdges = false,
): boolean {
  if (samples.length < 5 * FRAME) return false;
  let start = 0;
  let end = samples.length;
  while (start < end && Math.abs(samples[start]) <= 0.0008) start++;
  if (start < FRAME) return false;
  while (end > start && Math.abs(samples[end - 1]) <= 0.0008) end--;
  const span = end - start;
  if (samples.length - end < FRAME || span < 3 * FRAME || span >= 16 * FRAME)
    return false;
  if (matchesStationaryFrames(samples.subarray(start, end), span, "bounded"))
    return true;
  if (!recorderEdges) return false;

  // A WebM decoder can leave a few faint ripples beyond an abrupt beep.
  // Only ignore sparse ringing. A continuous quiet onset on either side,
  // even one shorter than a frame, must still reach the recognizer.
  const rippleEnd = (left: boolean) => {
    let active = 0;
    for (let offset = 0; offset < 320; offset++) {
      const level = Math.abs(samples[left ? start + offset : end - 1 - offset]);
      if (level > 0.003) return offset;
      if (level > 0.0008 && ++active > 64) break;
    }
    return null;
  };
  const leading = rippleEnd(true);
  const trailing = rippleEnd(false);
  if (leading === null || trailing === null) return false;
  // Allow 8 ms of codec transition for analysis only. Never trim the audio.
  const middle = samples.subarray(start + leading + 128, end - trailing - 128);
  return (
    middle.length >= 3 * FRAME &&
    matchesStationaryFrames(middle, middle.length, "bounded")
  );
}

/** Conservative veto for stationary broadband hiss or a single steady sine.
 * Input excludes quiet pre-roll and the measured silence tail. Keep mixed signals:
 * any change in energy or short-lag correlation can be a real syllable.
 */
export function isStationaryNonSpeech16k(
  samples: Float32Array,
  continuesNoise = false,
): boolean {
  // A forced split carries 320 ms of previously rejected noise. Only in
  // that case can we test a short tail against that same acoustic context.
  const minFrames = continuesNoise ? 10 : 16;
  if (samples.length < minFrames * FRAME) return false;
  // VAD may leave up to one quiet frame. Skip only digital silence, never
  // a whole frame that could still contain a soft onset at a forced split.
  let end = samples.length;
  while (end > 0 && samples[end - 1] === 0) end--;
  if (end < (minFrames - 1) * FRAME) return false;
  return matchesStationaryFrames(samples, end);
}

/** Skip a live guess on a single steady pitch. Keep all audio for the final
 * decision, including short vowels and unbounded fricatives. */
export function isSteadyTonePreview16k(samples: Float32Array): boolean {
  if (samples.length < 5 * FRAME) return false;
  let start = 0;
  let end = samples.length;
  while (start < end && Math.abs(samples[start]) <= 0.0008) start++;
  while (end > start && Math.abs(samples[end - 1]) <= 0.0008) end--;
  return (
    end - start >= 3 * FRAME &&
    matchesStationaryFrames(
      samples.subarray(start, end),
      end - start,
      "preview",
    )
  );
}

/** An electronic beep can start before the first microphone frame. Only use
 * this at the start of capture, after a measured pause. Require an almost
 * exact PCM sine, with no audible onset, changes of pitch, or harmonics. */
export function isInitialToneBurst16k(samples: Float32Array): boolean {
  let start = 0;
  let end = samples.length;
  while (start < end && samples[start] === 0) start++;
  if (start >= FRAME) return false;
  while (end > start && samples[end - 1] === 0) end--;
  const span = end - start;
  if (samples.length - end < FRAME || span < 5 * FRAME || span >= 16 * FRAME)
    return false;
  return matchesStationaryFrames(samples.subarray(start, end), span, "initial");
}

/** Stop can cut off a beep before the quiet tail that normally confirms it.
 * Without that context, require a single, near-exact PCM sine throughout.
 * Keep even brief onsets, harmonics and changes at frame boundaries. */
export function isStoppedTone(
  samples: Float32Array,
  sampleRate = 16_000,
): boolean {
  let start = 0;
  let end = samples.length;
  while (start < end && samples[start] === 0) start++;
  while (end > start && samples[end - 1] === 0) end--;
  const span = end - start;
  // A zero crossing at either edge can disappear with the digital silence.
  if (span < sampleRate * 0.2 - 1 || span >= sampleRate * 0.64) return false;
  const signal = samples.subarray(start, end);
  if (!matchesStationaryFrames(signal, span, "initial")) return false;

  // Fit one coefficient across the whole clip at two different lags.
  // A weak harmonic can share the fundamental's period at one lag.
  for (const baseLag of [13, 17]) {
    const lag = Math.round((baseLag * sampleRate) / 16_000);
    let power = 0;
    let cross = 0;
    let peak = 0;
    for (let i = lag; i < span - lag; i++) {
      peak = Math.max(peak, Math.abs(signal[i]));
      power += signal[i] ** 2;
      cross += signal[i] * (signal[i - lag] + signal[i + lag]);
    }
    const coefficient = cross / power;
    let minEnergy = Infinity;
    let maxEnergy = 0;
    for (let i = lag; i < span - lag; i++) {
      const x = signal[i];
      const y = signal[i + lag];
      if (Math.abs(signal[i - lag] + y - coefficient * x) > 4 / 32768)
        return false;
      // For a fixed sine this is amplitude² × sin²(lag × frequency).
      // Allow PCM rounding, but preserve a voice swelling or fading.
      const energy = x * x + y * y - coefficient * x * y;
      minEnergy = Math.min(minEnergy, energy);
      maxEnergy = Math.max(maxEnergy, energy);
      if (maxEnergy - minEnergy > (6 * peak) / 32768) return false;
    }
  }
  return true;
}

/** Opus can turn a pure beep into a nearly periodic signal with faint
 * ripples at its edges. Limit this veto to isolated recorder takes with a
 * measured pause. A harmonic, a pitch change or a second sound must pass. */
export function isIsolatedRecorderTone16k(samples: Float32Array): boolean {
  let start = 0;
  let end = samples.length;
  while (start < end && Math.abs(samples[start]) <= 0.003) start++;
  while (end > start && Math.abs(samples[end - 1]) <= 0.003) end--;
  const span = end - start;
  if (span < 5 * FRAME || span >= 16 * FRAME || samples.length - end < FRAME)
    return false;

  // The encoder may ring for another 20 ms after a loud, low beep.
  // Only allow a fading tail. A new soft onset or anything sustained
  // beyond the first 40 ms is evidence against an isolated beep.
  const halfFrame = FRAME / 2;
  for (let i = 0; i < start - halfFrame; i++)
    if (Math.abs(samples[i]) > 0.0008) return false;
  let tailPeak = 0;
  for (let i = end; i < end + halfFrame; i++)
    tailPeak = Math.max(tailPeak, Math.abs(samples[i]));
  const fadingLimit = Math.max(0.0008, Math.min(0.0012, tailPeak * 0.8));
  for (let i = end + halfFrame; i < samples.length; i++) {
    const limit = i < end + FRAME ? fadingLimit : 0.0008;
    if (Math.abs(samples[i]) > limit) return false;
  }

  // Ignore 8 ms of codec transition for analysis only. The original word
  // still goes to recognition intact if any part is ambiguous.
  const core = samples.subarray(start + 128, end - 128);
  if (!matchesStationaryFrames(core, core.length, "preview")) return false;
  let power = 0;
  let lag = 0;
  for (let i = 1; i < core.length - 1; i++) {
    power += core[i] ** 2;
    lag += core[i] * (core[i - 1] + core[i + 1]);
  }
  // Fit ONE fixed-pitch sine across all frames. Comparing adjacent samples
  // alone can miss weak harmonics and the pitch contours of a vowel.
  const omega = Math.acos(lag / (2 * power));
  let sin2 = 0;
  let cos2 = 0;
  let cross = 0;
  let a = 0;
  let b = 0;
  for (let i = 1; i < core.length - 1; i++) {
    const sin = Math.sin(i * omega);
    const cos = Math.cos(i * omega);
    sin2 += sin * sin;
    cos2 += cos * cos;
    cross += sin * cos;
    a += sin * core[i];
    b += cos * core[i];
  }
  const fit =
    (cos2 * a * a + sin2 * b * b - 2 * cross * a * b) /
    (sin2 * cos2 - cross * cross);
  return fit >= power * 0.9998;
}

/** A recorder beep can drown out a soft answer during gain measurement.
 * Only mask a verified opening tone followed by a complete pause and a
 * second sound. Keep the original samples for the playback/echo check.
 */
export function quietLeadingRecorderTone16k(
  samples: Float32Array,
): Float32Array {
  let start = 0;
  while (start < samples.length && Math.abs(samples[start]) <= 0.003) start++;
  const limit = Math.min(samples.length, start + 18 * FRAME);
  const quietPeak = 0.0008;
  let quiet = 0;
  for (let i = start; i < limit; i++) {
    quiet = Math.abs(samples[i]) > quietPeak ? 0 : quiet + 1;
    if (quiet < FRAME) continue;

    const tail = samples.subarray(i + 1);
    // Use the pause threshold on both sides. The higher peak needed to
    // identify the beep would discard a quiet answer before measuring it.
    // The caller still requires sustained speech energy after masking.
    if (tail.length < 2 * FRAME || !tail.some((v) => Math.abs(v) > quietPeak))
      break;
    if (!isIsolatedRecorderTone16k(samples.subarray(0, i + 1))) break;

    const copy = samples.slice();
    copy.fill(0, 0, i + 1 - FRAME);
    return copy;
  }
  return samples;
}

function matchesStationaryFrames(
  samples: Float32Array,
  end: number,
  mode: "segment" | "bounded" | "preview" | "initial" = "segment",
): boolean {
  const frames = Math.ceil(end / FRAME);
  let minPower = Infinity;
  let maxPower = 0;
  let white = true;
  let tone = true;
  let firstCoefficient = 0;
  let sumLag1 = 0;
  let sumLag2 = 0;

  for (let frame = 0; frame < frames; frame++) {
    const start = Math.min(frame * FRAME, end - FRAME);
    let power = 0;
    let lag1 = 0;
    let lag2 = 0;
    let neighborPower = 0;
    for (let i = start + 1; i < start + FRAME - 1; i++) {
      const x = samples[i];
      const neighbors = samples[i - 1] + samples[i + 1];
      power += x * x;
      lag1 += x * neighbors;
      lag2 += samples[i - 1] * samples[i + 1];
      neighborPower += neighbors * neighbors;
    }
    if (!(power > 0) || !Number.isFinite(power)) return false;
    // Keep faint short vowels, even when the signal looks nearly sinusoidal.
    if (mode !== "segment" && power < (FRAME - 2) * 0.008 ** 2) return false;
    minPower = Math.min(minPower, power);
    maxPower = Math.max(maxPower, power);
    if (maxPower > minPower * 1.6) return false;

    // White noise is uncorrelated at both lags, locally and over the clip.
    const coefficient = lag1 / power;
    const r1 = coefficient / 2;
    const r2 = lag2 / power;
    sumLag1 += r1;
    sumLag2 += r2;
    if (Math.abs(r1) > 0.18 || Math.abs(r2) > 0.18) white = false;

    // A single sinusoid satisfies x[n-1] + x[n+1] = 2 cos(w) x[n].
    // Require negligible residual and a stable frequency. Harmonics, pitch
    // contours, and speech over a tone must pass through.
    if (!frame) firstCoefficient = coefficient;
    if (
      Math.abs(coefficient) >= 1.9999 ||
      Math.abs(coefficient - firstCoefficient) > 0.0002 ||
      neighborPower - coefficient * lag1 > power * 0.0001
    )
      tone = false;
    if (tone) {
      // Neighboring samples alone also fit smooth, low-pitched vowels.
      // A pure sine must still fit four samples away, by the double-angle rule.
      const twice = coefficient * coefficient - 2;
      const fourth = twice * twice - 2;
      let error = 0;
      for (let i = start + 4; i < start + FRAME - 4; i++) {
        const residual = samples[i - 4] + samples[i + 4] - fourth * samples[i];
        // With no leading silence, even a brief deviation larger than a
        // handful of 16-bit quantisation steps might be part of a word.
        if (mode === "initial" && Math.abs(residual) > 6 / 32768) return false;
        error += residual * residual;
      }
      if (error > power * 0.0001) tone = false;
    }
    if (!tone && (!white || mode === "initial")) return false;
  }
  if (mode === "preview") return tone;
  if (mode === "bounded" && white && !tone) {
    // A partially overlapping last frame must not count twice in a short
    // recording. Check more lags, with a finite-sample bound for white noise.
    let energy = 0;
    for (let i = 0; i < end; i++) energy += samples[i] * samples[i];
    const limit = energy * Math.max(0.035, 3 / Math.sqrt(end));
    for (let lag = 1; lag <= 8; lag++) {
      let cross = 0;
      for (let i = lag; i < end; i++) cross += samples[i] * samples[i - lag];
      if (Math.abs(cross) >= limit) return false;
    }
    return true;
  }
  const limit = 0.035 * frames;
  return (
    tone || (white && Math.abs(sumLag1) < limit && Math.abs(sumLag2) < limit)
  );
}
