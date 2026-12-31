// A 16 kHz capture can have enough energy for VAD without containing speech.
// Only consider a short burst if we also captured both quiet edges.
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
  if (matchesStationaryFrames(samples.subarray(start, end), span, true))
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
    matchesStationaryFrames(middle, middle.length, true)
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

function matchesStationaryFrames(
  samples: Float32Array,
  end: number,
  isolated = false,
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
    if (isolated && power < (FRAME - 2) * 0.008 ** 2) return false;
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
        error += residual * residual;
      }
      if (error > power * 0.0001) tone = false;
    }
    if (!white && !tone) return false;
  }
  if (isolated && white && !tone) {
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
