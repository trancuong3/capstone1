// Only compare against audio that this player actually finished. A transcript
// match is not evidence of echo: repeating the very same word is the exercise.
const RATE = 16_000;
const BLOCK = 80; // 20 ms at 4 kHz
const REFERENCE_LIFETIME_MS = 8_000;
const MAX_REFERENCE_SECONDS = 4;
// A multi-step lesson can outlast the small comparison window. Bound both
// decoding and rendered audio observation separately from the retained tail.
export const MAX_ECHO_SOURCE_SECONDS = 8;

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
  let rawPower = 0;
  let peakBlock = 0;
  let peakIndex = 0;
  let block = 0;
  for (let i = 0, j = 0; i < down.length; i++, j += 4) {
    const a = samples[j],
      b = samples[j + 1],
      c = samples[j + 2],
      d = samples[j + 3];
    const value = (a + b + c + d) / 4;
    rawPower += a * a + b * b + c * c + d * d;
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
  if (!Number.isFinite(power) || peakBlock < 1e-6) return null;
  if (power < 2 * peakBlock) {
    // A very short syllable can peak in one block. Check both sides
    // for sustained sound, so a single click still cannot be evidence.
    let active = 0;
    for (let i = 0; i + BLOCK <= down.length; i += BLOCK) {
      let energy = 0;
      for (let j = i; j < i + BLOCK; j++) energy += down[j] * down[j];
      active = energy >= peakBlock * 0.04 ? active + 1 : 0;
      if (active >= 3) break;
    }
    if (active < 3) return null;
  }
  return { down, power, rawPower, peakBlock, peakIndex };
}

type Signal = NonNullable<ReturnType<typeof reduce>>;

// Ignore playback/recording padding. A rolling recognizer may legitimately
// see just the last syllable, but that is not enough to cut a recording in
// two: the earlier part may still contain the beginning of this very clip.
function voicedSpan(signal: Signal) {
  const { down, peakBlock } = signal;
  const floor = (peakBlock / BLOCK) * 0.0001;
  let first = 0;
  let last = down.length;
  while (first < last && down[first] ** 2 < floor) first++;
  while (last > first && down[last - 1] ** 2 < floor) last--;
  return last - first;
}

function prepareReference(source: Float32Array) {
  const first = Math.max(0, source.length - RATE * MAX_REFERENCE_SECONDS);
  // reduce() copies each phase, so the full decoded lesson can be released.
  const pcm = source.subarray(first);
  const anchor = reduce(pcm);
  if (!anchor) return null;
  // The mic can start on any of four 16 kHz samples inside a 4 kHz bin.
  // Keep the alternate phases of the short, completed playback only.
  return {
    anchor,
    whole: first === 0,
    span: voicedSpan(anchor),
    phases: [1, 2, 3].map((offset) => reduce(pcm.subarray(offset))),
  };
}

type Reference = NonNullable<ReturnType<typeof prepareReference>>;

type AnchorMatch = { shift: number; score: number };

function offerMatch(
  matches: AnchorMatch[],
  shift: number,
  dot: number,
  energy: number,
  limit: number,
) {
  // Capture paths can invert polarity. The fit still has to explain the
  // full take and the short voiced intervals with one consistent sign.
  if (dot === 0 || energy <= 0) return;
  const score = (dot * dot) / energy;
  if (matches.length === limit && score <= matches[limit - 1].score) return;
  let index = matches.length;
  while (index > 0 && score > matches[index - 1].score) index--;
  matches.splice(index, 0, { shift, score });
  if (matches.length > limit) matches.pop();
}

// Adjacent delays share the same microphone samples. Each sum keeps
// its original order, including ties between repeated pitch periods.
function echoDots(
  x: Float32Array,
  y: Float32Array,
  offset: number,
  from: number,
  length: number,
  result: Float64Array,
  to: number,
): void {
  let a = 0,
    b = 0,
    c = 0,
    d = 0;
  const end = offset + length;
  for (let i = offset, j = from; i < end; i++, j++) {
    const sample = y[j];
    a += sample * x[i];
    b += sample * x[i + 1];
    c += sample * x[i + 2];
    d += sample * x[i + 3];
  }
  result[to] = a;
  result[to + 1] = b;
  result[to + 2] = c;
  result[to + 3] = d;
}

// Compute the whole anchor and both halves in the same pass. A
// single discontinuity can spoil the whole match while leaving one end
// intact. Pitch periods can give several plausible short alignments.
function findEchoOffsets(
  ref: Signal,
  mic: Signal,
  from: number,
  width: number,
) {
  const full: AnchorMatch[] = [],
    left: AnchorMatch[] = [],
    right: AnchorMatch[] = [];
  const half = width / 2;
  // A quiet suffix can be much softer than the opening of a phrase.
  const floor = ref.peakBlock * 0.0001;
  let leftPower = 0,
    rightPower = 0,
    l = 0,
    r = 0;
  for (let j = 0; j < half; j++) {
    leftPower += mic.down[from + j] ** 2;
    rightPower += mic.down[from + half + j] ** 2;
    r += ref.down[j] ** 2;
  }
  const x = ref.down,
    y = mic.down,
    dots = new Float64Array(8);
  let group = -4;
  for (let i = -half; i < ref.down.length; i++) {
    if (i > -half) {
      const middle = (ref.down[i + half - 1] ?? 0) ** 2;
      l += middle - (ref.down[i - 1] ?? 0) ** 2;
      r += (ref.down[i + width - 1] ?? 0) ** 2 - middle;
    }
    if (l + r < floor) continue;
    let a = 0,
      b = 0;
    if (i >= 0 && i + width + 3 <= x.length) {
      if (i >= group + 4) {
        group = i;
        echoDots(x, y, i, from, half, dots, 0);
        echoDots(x, y, i + half, from + half, half, dots, 4);
      }
      a = dots[i - group];
      b = dots[i - group + 4];
    } else {
      const end = Math.min(width, x.length - i);
      const mid = Math.min(half, end);
      for (let j = Math.max(0, -i); j < mid; j++) a += y[from + j] * x[i + j];
      for (let j = half; j < end; j++) b += y[from + j] * x[i + j];
    }
    const shift = from - i;
    offerMatch(full, shift, a + b, (l + r) * (leftPower + rightPower), 8);
    if (l >= floor) offerMatch(left, shift, a, l * leftPower, 4);
    if (r >= floor) offerMatch(right, shift, b, r * rightPower, 4);
  }
  return { full, left, right };
}

function isPlaybackCopy(
  { anchor: ref, phases }: Reference,
  mic: Signal,
): boolean {
  // Two very different pitches can alias to the same wave at 4 kHz.
  // Gain alone cannot explain a 12 dB difference in how much energy
  // survives the four-sample average. Preserve the possible reader.
  const micRetention = mic.power * ref.rawPower;
  const refRetention = ref.power * mic.rawPower;
  if (micRetention > 16 * refRetention || refRetention > 16 * micRetention)
    return false;
  // A rolling STT window may end before the loudest syllable of the page.
  // Use up to 160 ms, including short letters that STT finalizes at 90 ms.
  // Four equal sections let the jitter check use the same anchor.
  const width =
    4 * Math.floor(Math.min(BLOCK * 8, ref.down.length, mic.down.length) / 4);
  if (width < 90 * 4) return false;
  const from = Math.max(
    0,
    Math.min(mic.peakIndex - 3 * BLOCK, mic.down.length - width),
  );
  const {
    full: candidates,
    left,
    right,
  } = findEchoOffsets(ref, mic, from, width);
  // Repeated pitch periods can match the short anchor better than the real
  // offset. Each candidate must pass the same full-capture copy check.
  if (candidates.some(({ shift }) => isAlignedCopy(ref, mic, shift)))
    return true;

  // Refine at most two original samples either side of each coarse match.
  // A negative offset uses the previous bin. Every phase still has to
  // match the entire recording, including any independent voice at the end.
  const [one, two, three] = phases;
  if (
    candidates.some(
      ({ shift }) =>
        (one && isAlignedCopy(one, mic, shift)) ||
        (three && isAlignedCopy(three, mic, shift + 1)) ||
        (two &&
          (isAlignedCopy(two, mic, shift) ||
            isAlignedCopy(two, mic, shift + 1))),
    )
  )
    return true;
  // A capture gap may bisect the anchor itself. In that case the two
  // disjoint halves still offer one unaffected window. Filter proposals
  // cheaply before verifying the original, complete microphone signal.
  const y = mic.down;
  const minPower = (mic.peakBlock * 0.0001) / BLOCK;
  let start = 0,
    end = y.length;
  while (start < end && y[start] ** 2 < minPower) ++start;
  while (end > start && y[end - 1] ** 2 < minPower) --end;
  const best: { lag: number; jump: number; score: number }[] = [];
  const seen = new Set<number>();
  const frame = BLOCK / 2;
  for (const { shift, score } of [...candidates, ...left, ...right]) {
    if (score < 0.15) continue;
    for (const jump of [-frame, frame]) {
      for (const lag of [shift, shift - jump]) {
        const key = 2 * lag + Number(jump > 0);
        if (seen.has(key)) continue;
        seen.add(key);
        // Rank at 2 kHz. Only the best proposals need sample-phase
        // refinement. This estimate alone is never enough to reject a turn.
        const rough = locateSlip(ref.down, y, lag, jump, start, end, 2);
        if (rough.score > 0) best.push({ lag, jump, score: rough.score });
      }
    }
  }
  best.sort((a, b) => b.score - a.score);
  return (
    best.slice(0, 12).some(({ lag, jump }) => {
      const match = (signal: Signal | null, offset: number) =>
        signal &&
        matchesOneFrameSlip(signal, mic, lag + offset, jump, start, end);
      return (
        match(ref, 0) ||
        match(one, 0) ||
        match(three, 1) ||
        match(two, 0) ||
        match(two, 1)
      );
    }) ||
    matchesFrameJitter(
      ref,
      phases,
      mic,
      from,
      width,
      candidates,
      left,
      right,
      start,
      end,
    )
  );
}

// A repeated or missing capture frame can make the lag change twice.
// Estimate one phase and level from the clearest anchor in the take.
// This only proposes offsets. It never decides that speech is a copy.
function matchesFrameJitter(
  ref: Signal,
  phases: Reference["phases"],
  mic: Signal,
  from: number,
  width: number,
  full: AnchorMatch[],
  left: AnchorMatch[],
  right: AnchorMatch[],
  start: number,
  end: number,
) {
  const y = mic.down;
  // The first and last downsample bins can each contain a partial
  // capture sample. Do not spend a frame transition fitting that edge.
  // Restore the predicted edge and compare against the full original PCM.
  const loEdge = start,
    hiEdge = end;
  start += 3;
  end -= 3;
  if (end - start < 4 * BLOCK) return false;
  const waves = [ref, ...phases];
  let score = 0.65,
    lag = 0,
    gain = 0,
    wave = ref;
  const probe = (
    candidate: AnchorMatch | undefined,
    lo: number,
    hi: number,
  ) => {
    if (!candidate || candidate.score < 0.15) return;
    lo = Math.max(lo, start);
    hi = Math.min(hi, end);
    if (hi - lo < BLOCK) return;
    for (let delta = -2; delta <= 2; delta++) {
      const delay = 4 * candidate.shift + delta;
      const l = Math.ceil(delay / 4),
        signal = waves[4 * l - delay];
      if (!signal) continue;
      let xx = 0,
        xy = 0,
        yy = 0;
      for (let i = lo; i < hi; i++) {
        const v = signal.down[i - l] ?? 0;
        xx += v * v;
        xy += v * y[i];
        yy += y[i] * y[i];
      }
      if (xx < signal.peakBlock * 0.0001 || yy < mic.peakBlock * 0.08) continue;
      const value = (xy * xy) / (xx * yy);
      if (value <= score) continue;
      score = value;
      lag = l;
      gain = xy / xx;
      wave = signal;
    }
  };
  probe(full[0], from, from + width);
  probe(left[0], from, from + width / 2);
  probe(right[0], from + width / 2, from + width);
  if (score < 0.999) {
    // A gap may fall inside both halves. Try their clean 40 ms pieces
    // without changing the whole-take acceptance criteria.
    for (let i = 0; i < 4; i++) {
      const lo = from + (i * width) / 4;
      for (const c of [
        ...full.slice(0, 4),
        ...left.slice(0, 3),
        ...right.slice(0, 3),
      ])
        probe(c, lo, lo + width / 4);
    }
  }
  if (!gain) return false;
  const x = wave.down;
  // Match over a smoothed trajectory so resampling a consonant cannot
  // spend a pair of transitions on a single high-frequency sample.
  const smooth = (p: Float32Array, i: number) =>
    ((p[i - 1] ?? 0) + 2 * (p[i] ?? 0) + (p[i + 1] ?? 0)) * 0.25;
  const trajectory = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) trajectory[i] = gain * smooth(x, i);
  const frame = BLOCK / 2,
    states = 5,
    levels = 3,
    span = states * levels;
  // Five lags around the anchor, with exactly zero, one or two events.
  // A path cannot spend extra transitions fitting individual consonants.
  const trace = new Uint8Array((end - start) * span);
  const costs = new Float64Array((frame + 1) * span);
  costs.fill(Infinity, states, span);
  const penalty = mic.power * 0.00025;
  let gapEnergy = 0,
    zeros = 0;
  let prior = 0;
  for (let i = start; i < end; i++) {
    gapEnergy += y[i] * y[i];
    if (Math.abs(y[i]) < 1e-7) zeros++;
    if (i >= start + frame) {
      gapEnergy -= y[i - frame] * y[i - frame];
      if (Math.abs(y[i - frame]) < 1e-7) zeros--;
    }
    const next = (prior + span) % costs.length;
    const t = (i - start) * span;
    const canBlank = i >= start + frame - 1 && zeros >= frame - 8;
    const input = smooth(y, i);
    for (let s = 0; s < states; s++) {
      const error = input - (trajectory[i - lag - (s - 2) * frame] ?? 0);
      const energy = error * error;
      costs[next + s] = costs[prior + s] + energy;
      for (let k = s + states; k < span; k += states) {
        let via = k,
          least = costs[prior + k];
        const prev = prior + k - states;
        if (s > 0 && costs[prev - 1] + penalty < least) {
          via = k - states - 1;
          least = costs[prev - 1] + penalty;
        }
        if (s < states - 1 && costs[prev + 1] + penalty < least) {
          via = k - states + 1;
          least = costs[prev + 1] + penalty;
        }
        least += energy;
        if (canBlank) {
          const before = (next + span) % costs.length;
          for (let j = k - states - Number(s > 0); j <= k - states; j++) {
            const viaGap = costs[before + j] + penalty + Math.max(gapEnergy, 0);
            if (viaGap < least) {
              via = j + span;
              least = viaGap;
            }
          }
        }
        trace[t + k] = via;
        costs[next + k] = least;
      }
    }
    prior = next;
  }
  let state = 0;
  for (let s = 1; s < span; s++)
    if (costs[prior + s] < costs[prior + state]) state = s;
  if (costs[prior + state] > 0.18 * mic.power) return false;
  const aligned = new Float32Array(y.length);
  const predict = (i: number, s: number) =>
    x[i - lag - ((s % states) - 2) * frame] ?? 0;
  for (let i = end; i < hiEdge; i++) aligned[i] = predict(i, state);
  const boundaries: [number, number, number][] = [];
  for (let i = end - 1; i >= start;) {
    if (state < states) {
      aligned[i] = predict(i, state);
      i--;
      continue;
    }
    const prev = trace[(i - start) * span + state];
    if (prev >= span) {
      boundaries.push([i + 1, -1, state], [i + 1 - frame, prev - span, -1]);
      i -= frame;
    } else {
      if (prev !== state) boundaries.push([i, prev, state]);
      aligned[i] = predict(i, state);
      i--;
    }
    state = prev % span;
  }
  for (let i = loEdge; i < start; i++) aligned[i] = predict(i, state);
  // Downsampling averages four 16 kHz samples. A boundary can split a
  // group; only the three discrete interior shares are physically possible.
  const fitBoundary = (cut: number, oldState: number, newState: number) => {
    let best = -1,
      improvement = 0,
      value = 0;
    for (let i = cut - 1; i <= cut; i++) {
      const before = oldState < 0 ? 0 : predict(i, oldState);
      const after = newState < 0 ? 0 : predict(i, newState);
      const base = y[i] - aligned[i] * gain;
      for (let j = 1; j <= 3; j++) {
        const v = (j * before + (4 - j) * after) * 0.25;
        const delta = base * base - (y[i] - gain * v) ** 2;
        if (delta > improvement) {
          best = i;
          value = v;
          improvement = delta;
        }
      }
    }
    if (best >= 0) aligned[best] = value;
  };
  for (const [cut, oldState, newState] of boundaries)
    fitBoundary(cut, oldState, newState);
  return isAlignedCopy({ ...wave, down: aligned }, mic, 0);
}

// A browser capture can acquire a 10 ms gap or lose one frame. Locate
// one breakpoint using prefix/suffix sums for a single playback gain.
// A silent insertion predicts zero. Its energy still counts in the mic.
function locateSlip(
  x: Float32Array,
  y: Float32Array,
  earlyLag: number,
  jump: number,
  start: number,
  end: number,
  stride: number,
) {
  const gap = Math.max(jump, 0);
  const lateLag = earlyLag + jump;
  let before = 0,
    after = 0,
    beforePower = 0,
    afterPower = 0;
  for (let i = start + gap; i < end; i += stride) {
    const k = i - lateLag;
    const right = k >= 0 && k < x.length ? x[k] : 0;
    after += right * y[i];
    afterPower += right * right;
  }
  let score = 0,
    cut = -1;
  for (let i = start; i < end - gap; i += stride) {
    const j = i - earlyLag;
    const left = j >= 0 && j < x.length ? x[j] : 0;
    before += left * y[i];
    beforePower += left * left;
    const k = i + gap - lateLag;
    const right = k >= 0 && k < x.length ? x[k] : 0;
    after -= right * y[i + gap];
    afterPower -= right * right;
    if (before * after <= 0 || beforePower <= 0 || afterPower <= 0) continue;
    const fit = (before + after) ** 2 / (beforePower + afterPower);
    if (fit > score) {
      score = fit;
      cut = i + 1;
    }
  }
  return { score, cut };
}

// Correct the reference only. Never cut, overwrite or realign live speech.
function matchesOneFrameSlip(
  ref: Signal,
  mic: Signal,
  earlyLag: number,
  jump: number,
  start: number,
  end: number,
): boolean {
  const x = ref.down,
    y = mic.down;
  const gap = Math.max(jump, 0),
    lateLag = earlyLag + jump;
  if (end - start < BLOCK * 4 + gap) return false;
  const { score, cut } = locateSlip(x, y, earlyLag, jump, start, end, 1);
  if (cut < 0 || score < 0.9 * 0.9 * mic.power) return false;
  // A gap may only explain digital silence. A consonant or another reader
  // inside the gap must survive even if the global energy is very small.
  if (gap) {
    let power = 0;
    for (let i = cut + 4; i < cut + gap - 4; i++) power += y[i] ** 2;
    if (power > mic.peakBlock * 1e-8) return false;
  }
  const aligned = new Float32Array(y.length);
  for (let i = 0; i < cut; i++) aligned[i] = x[i - earlyLag] ?? 0;
  for (let i = cut + gap; i < y.length; i++) aligned[i] = x[i - lateLag] ?? 0;
  const alignedRef = { ...ref, down: aligned };
  if (isAlignedCopy(alignedRef, mic, 0)) return true;
  // A captured frame need not end on a four-sample boundary. Interpolate
  // just that boundary of the reference without discarding a mic sample.
  for (const i of [cut - 1, cut]) {
    const original = aligned[i],
      last = aligned[i + gap];
    const left = x[i - earlyLag] ?? 0;
    const right = x[i + gap - lateLag] ?? 0;
    for (const share of [0.5, 0.25, 0.75]) {
      aligned[i] = share * left;
      if (gap) aligned[i + gap] = 0;
      aligned[i + gap] += (1 - share) * right;
      if (isAlignedCopy(alignedRef, mic, 0)) return true;
      aligned[i] = original;
      aligned[i + gap] = last;
    }
  }
  return false;
}

function isAlignedCopy(ref: Signal, mic: Signal, shift: number): boolean {
  let correlation = 0;
  let alignedPower = 0;
  let gapPower = 0;
  let localPeak = 0,
    weakestRun = Infinity;
  let previous = Infinity,
    penultimate = Infinity;
  for (let i = 0; i < mic.down.length; i += BLOCK) {
    let inputPower = 0;
    let referencePower = 0;
    const end = Math.min(i + BLOCK, mic.down.length);
    for (let j = i; j < end; j++) {
      const k = j - shift;
      const x = k >= 0 && k < ref.down.length ? ref.down[k] : 0;
      const y = mic.down[j];
      correlation += x * y;
      inputPower += y * y;
      referencePower += x * x;
    }
    // The leading and trailing microphone padding is outside the captured
    // excerpt. Silence *between* syllables is evidence and must be counted.
    if (inputPower > mic.peakBlock * 0.0001) {
      localPeak = Math.max(localPeak, referencePower);
      alignedPower += gapPower + referencePower;
      gapPower = 0;
    } else if (alignedPower > 0) {
      gapPower += referencePower;
    }
    // Compare three consecutive active blocks only to the part actually
    // captured. A loud opening outside this turn should not hide a copy.
    if (inputPower > mic.peakBlock * 0.01) {
      weakestRun = Math.min(
        weakestRun,
        Math.max(penultimate, previous, referencePower),
      );
      // Later blocks can only lower the minimum or raise the peak.
      if (weakestRun < localPeak * 0.001) return false;
      penultimate = previous;
      previous = referencePower;
    } else {
      penultimate = previous = Infinity;
    }
  }
  return (
    weakestRun >= localPeak * 0.001 &&
    alignedPower > 0 &&
    Math.abs(correlation) / Math.sqrt(alignedPower * mic.power) >= 0.9 &&
    explainsVoicedInterval(ref, mic, shift)
  );
}

// Correlation alone accepts a second, quieter reader under the model voice.
// Verify that a scaled copy explains the voiced interval to within -30 dB
// of residual power. Leave an uncertain recording available to the recognizer.
function explainsVoicedInterval(ref: Signal, mic: Signal, shift: number) {
  const x = ref.down;
  const y = mic.down;
  const floor = (mic.peakBlock / BLOCK) * 0.0001;
  let start = 0;
  let end = y.length - 1;
  while (start < end && y[start] ** 2 < floor) start++;
  while (end > start && y[end] ** 2 < floor) end--;
  if (end - start < 200) return false;

  // Smooth both signals with the same five-tap binomial kernel. The first
  // derivative of the reference accounts for sub-sample capture delay.
  let xx = 0,
    yy = 0,
    xy = 0,
    dd = 0,
    dx = 0,
    dy = 0;
  // A short, soft response can be hidden by the other syllables in a long
  // phrase. Three successive 10 ms windows can catch a brief reply
  // without treating one discontinuity across a boundary as a voice.
  let x0 = 0,
    y0 = 0,
    xy0 = 0,
    d0 = 0,
    dx0 = 0,
    dy0 = 0;
  let residualRun = 0;
  const interval = BLOCK / 2;
  // Require each window to rise above the local noise floor.
  // The binomial kernel has amplitude gain 16.
  const residualFloor = floor * interval * 16 ** 2;
  for (let i = start + 6; i <= end - 6; i++) {
    const j = i - shift;
    const a = x[j - 2] ?? 0;
    const b = x[j - 1] ?? 0;
    const c = x[j] ?? 0;
    const d = x[j + 1] ?? 0;
    const e = x[j + 2] ?? 0;
    const model = a + 4 * b + 6 * c + 4 * d + e;
    const input = y[i - 2] + 4 * y[i - 1] + 6 * y[i] + 4 * y[i + 1] + y[i + 2];
    const slope = e - a + 2 * (d - b);
    xx += model * model;
    yy += input * input;
    xy += model * input;
    dd += slope * slope;
    dx += slope * model;
    dy += slope * input;
    // The last, shorter interval can contain the start of a quiet answer.
    if ((i - start - 5) % interval === 0 || i === end - 6) {
      const inputPower = yy - y0;
      const residual =
        inputPower -
        explainedPower(xx - x0, xy - xy0, dd - d0, dx - dx0, dy - dy0);
      residualRun =
        residual > Math.max(inputPower * 0.001, residualFloor)
          ? residualRun + 1
          : 0;
      if (residualRun >= 3) return false;
      x0 = xx;
      y0 = yy;
      xy0 = xy;
      d0 = dd;
      dx0 = dx;
      dy0 = dy;
    }
  }
  return yy > 0 && explainedPower(xx, xy, dd, dx, dy) >= 0.999 * yy;
}

function explainedPower(
  xx: number,
  xy: number,
  dd: number,
  dx: number,
  dy: number,
) {
  if (xx <= 0) return 0;
  // Project on the reference, then on the part of its slope independent
  // of the reference. No microphone signal or fitted gain is retained.
  const independentSlope = dd - (dx * dx) / xx;
  const correction =
    independentSlope > 0 ? (dy - (dx * xy) / xx) ** 2 / independentSlope : 0;
  return (xy * xy) / xx + correction;
}

export class PlaybackEchoReference {
  private generation = 0;
  private reference: Reference | null = null;
  private decoding: Promise<Float32Array | null> | null = null;
  private expiresAt = 0;
  private expiry?: ReturnType<typeof setTimeout>;

  // Begin decoding while a short clip plays. Only remember() at its
  // natural end may publish it as a reference for the next turn.
  static prepare(blob: Blob) {
    const prepared = decodePlayback(blob).catch(() => null);
    return () => prepared;
  }

  clear = () => {
    this.generation++;
    clearTimeout(this.expiry);
    this.expiry = undefined;
    this.reference = null;
    this.decoding = null;
  };

  async remember(blob: Blob, decode = decodePlayback): Promise<void> {
    this.clear();
    const generation = this.generation;
    this.expiresAt = performance.now() + REFERENCE_LIFETIME_MS;
    this.expiry = setTimeout(this.clear, REFERENCE_LIFETIME_MS);
    try {
      this.decoding = decode(blob);
      const pcm = await this.decoding;
      if (
        generation !== this.generation ||
        !pcm ||
        pcm.length > RATE * MAX_ECHO_SOURCE_SECONDS
      )
        return;
      this.reference = prepareReference(pcm);
    } catch {
      // A codec that cannot be decoded locally is never proof of echo.
    } finally {
      if (generation === this.generation) this.decoding = null;
    }
  }

  matches = (
    pcm: Float32Array | null | undefined,
    coverage?: "complete",
  ): boolean => {
    if (
      !this.reference ||
      !pcm?.length ||
      pcm.length > 12 * RATE ||
      performance.now() >= this.expiresAt
    )
      return false;
    const mic = reduce(pcm);
    if (!mic) return false;
    // Allow a 20 ms codec frame at either boundary, never a missing word.
    if (
      coverage === "complete" &&
      (!this.reference.whole ||
        Math.abs(voicedSpan(mic) - this.reference.span) > 2 * BLOCK)
    )
      return false;
    return isPlaybackCopy(this.reference, mic);
  };

  static async matchesRecording(
    blob: Blob,
    references: readonly PlaybackEchoReference[],
    decode = decodePlayback,
  ): Promise<boolean | null> {
    // A completed live turn may otherwise be submitted a second time as
    // a recording. Only decode once, and only for an unexpired reference.
    const current = references
      .filter(
        (ref) =>
          (ref.reference || ref.decoding) && performance.now() < ref.expiresAt,
      )
      .map((ref) => ({ ref, generation: ref.generation }));
    if (!current.length) return false;
    // A codec error while a real sample is still relevant leaves this
    // recording unverified. Neither call it an echo nor score it as speech.
    const unreadable = () =>
      current.some(
        ({ ref, generation }) =>
          ref.generation === generation &&
          (ref.reference !== null || ref.decoding !== null) &&
          performance.now() < ref.expiresAt,
      )
        ? null
        : false;
    try {
      const pcm = await decode(blob);
      if (!pcm?.length) return unreadable();
      // A stopped take may finish decoding before the model sound. Give
      // that specific generation a bounded head start, even on a slow device.
      const pending = current.flatMap(({ ref, generation }) =>
        ref.generation === generation && ref.decoding ? [ref.decoding] : [],
      );
      if (pending.length) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.allSettled(pending),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 60);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      return current.some(
        ({ ref, generation }) =>
          ref.generation === generation && ref.matches(pcm),
      );
    } catch {
      return unreadable();
    }
  }
}
