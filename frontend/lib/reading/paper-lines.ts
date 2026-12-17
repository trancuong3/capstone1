/** On-device guide for one photographed, single-column printed page.
 * All bounds are in the upright analysis bitmap, right/bottom exclusive.
 * Nothing here transcribes text or assigns a reading score.
 */
export type PaperLine = {
  top: number;
  bottom: number;
  left: number;
  right: number;
  gapCenters: number[];
  inkHeight: number;
};
export interface PaperLayout {
  angle: number;
  width: number;
  height: number;
  lines: PaperLine[];
}

interface Snapshot {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

type Band = { start: number; end: number; ink: number; peak: number };
const clamp = (n: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, n));
const median = (values: number[]) =>
  values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

// A local mean tolerates shadows across a spread. Keep the original pixels and
// Vietnamese marks for rendering. This binary image is only for finding gutters.
function inkMask({ data, width: w, height: h }: Snapshot) {
  const stride = w + 1;
  const integral = new Uint32Array((h + 1) * stride);
  const luma = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let sum = 0;
    for (let x = 0; x < w; x++) {
      const i = y * w + x,
        p = 4 * i;
      const ink = (data[p] + 2 * data[p + 1] + data[p + 2]) >> 2;
      luma[i] = 255 - Math.round(((255 - ink) * data[p + 3]) / 255);
      sum += luma[i];
      integral[(y + 1) * stride + x + 1] = integral[y * stride + x + 1] + sum;
    }
  }
  const radius = clamp(Math.round(Math.min(w, h) / 42), 7, 26);
  let count = 0;
  const mask = new Uint8Array(w * h);
  const indices = new Uint32Array(Math.ceil(w * h * 0.25));
  for (let y = 1; y < h - 1; y++) {
    const t = Math.max(0, y - radius),
      b = Math.min(h, y + radius + 1);
    const low = b * stride,
      high = t * stride;
    for (let x = 1; x < w - 1; x++) {
      const l = Math.max(0, x - radius),
        r = Math.min(w, x + radius + 1);
      const mean =
        (integral[low + r] -
          integral[low + l] -
          integral[high + r] +
          integral[high + l]) /
        ((r - l) * (b - t));
      if (mean - luma[y * w + x] >= Math.max(18, mean * 0.12))
        mask[y * w + x] = 1;
    }
  }
  // Isolated dark camera pixels should not connect neighboring lines. Apply this
  // test to the analysis mask only. Draw every original mark in the magnifier.
  for (let i = w + 1; i < mask.length - w - 1; i++) {
    if (!mask[i]) continue;
    const near =
      mask[i - 1] +
      mask[i + 1] +
      mask[i - w] +
      mask[i + w] +
      mask[i - w - 1] +
      mask[i - w + 1] +
      mask[i + w - 1] +
      mask[i + w + 1];
    if (near < 2) continue;
    if (count >= indices.length) return null;
    indices[count++] = i;
  }
  return count >= Math.max(100, w * h * 0.001)
    ? indices.subarray(0, count)
    : null;
}

// Maximize concentration in horizontal rows using a bounded sample. Decline
// strong skew instead of straightening it to a wrong limit.
function measureAngle(points: Uint32Array, w: number, h: number) {
  const step = Math.max(1, Math.ceil(points.length / 12000));
  const bins = new Uint16Array(h + 2 * w);
  let best = 0,
    bestScore = 0,
    straight = 0;
  function score(degrees: number) {
    const tangent = Math.tan((degrees * Math.PI) / 180);
    bins.fill(0);
    for (let i = 0; i < points.length; i += step) {
      const p = points[i];
      bins[Math.round(Math.floor(p / w) + w - tangent * ((p % w) - w / 2))]++;
    }
    let sum = 0;
    for (let i = 1; i < bins.length; i++)
      sum += bins[i] * (bins[i] + bins[i - 1]);
    if (degrees === 0) straight = sum;
    if (sum > bestScore) {
      bestScore = sum;
      best = degrees;
    }
  }
  for (let half = -14; half <= 14; half++) score(half / 2);
  const coarse = best;
  for (let i = -4; i <= 4; i++) score(coarse + i / 10);
  return straight >= bestScore * 0.99 ? 0 : best;
}

function bands(rows: Uint16Array, runs: Uint16Array, min: number) {
  const result: Band[] = [];
  let band: Band | undefined;
  for (let y = 0; y < rows.length; y++) {
    if (rows[y] < min) continue;
    if (!band || y > band.end + 1) {
      band = { start: y, end: y + 1, ink: 0, peak: 0 };
      result.push(band);
    }
    band.end = y + 1;
    band.ink += rows[y];
    band.peak = Math.max(band.peak, runs[y]);
  }
  return result;
}

function spaces(columns: Uint16Array, min: number) {
  const gaps: { start: number; end: number }[] = [];
  let start = -1;
  for (let i = 0; i < columns.length; i++) {
    if (!columns[i]) {
      if (start < 0) start = i;
    } else {
      if (start > 0 && i - start >= min) gaps.push({ start, end: i });
      start = -1;
    }
  }
  return gaps;
}

export function findPaperLines(source: Snapshot): PaperLayout | null {
  const { width: w, height: h, data } = source;
  if (
    !Number.isInteger(w) ||
    !Number.isInteger(h) ||
    w < 120 ||
    h < 100 ||
    w > 1600 ||
    h > 1600 ||
    w * h > 1400000 ||
    data.length !== 4 * w * h
  )
    return null;
  const points = inkMask(source);
  if (!points) return null;
  const degrees = measureAngle(points, w, h);
  if (Math.abs(degrees) > 6) return null;
  const angle = (-degrees * Math.PI) / 180;
  const c = Math.cos(angle),
    s = Math.sin(angle);
  const width = Math.ceil(w * c + h * Math.abs(s)),
    height = Math.ceil(h * c + w * Math.abs(s));
  const bitmap = new Uint8Array(width * height);
  for (const p of points) {
    const x = (p % w) + 0.5 - w / 2,
      y = Math.floor(p / w) + 0.5 - h / 2;
    const u = Math.floor(x * c - y * s + width / 2),
      v = Math.floor(x * s + y * c + height / 2);
    bitmap[v * width + u] = 1;
  }
  const rows = new Uint16Array(height),
    runs = new Uint16Array(height);
  let ink = 0;
  for (let i = 0; i < bitmap.length; i++) {
    if (!bitmap[i]) continue;
    ink++;
    const y = Math.floor(i / width);
    rows[y]++;
    if (i % width === 0 || !bitmap[i - 1]) runs[y]++;
  }
  const raw = bands(rows, runs, Math.max(3, Math.round(width / 190)));
  const text = raw.filter(
    (b) =>
      b.peak >= 5 &&
      b.ink >= Math.max(30, width * 0.075, (b.end - b.start) * width * 0.012) &&
      b.end - b.start >= Math.max(5, height * 0.004) &&
      b.end - b.start <= height * 0.2,
  );
  if (text.length < 2 || text.length > 72) return null;
  const typical = median(text.map((b) => b.end - b.start));
  // Below 12 pixels per body, losing one antialiased stroke can create a
  // false space inside a Vietnamese syllable. Keep the full page available.
  if (typical < 12) return null;
  const bodies = text.filter(
    (b) =>
      b.end - b.start >= typical * 0.48 && b.end - b.start <= typical * 1.95,
  );
  if (bodies.length < 2) return null;
  // A merged line or a thin interline gap can lose the next syllable's tone.
  // Keep the full photograph and let the reader position the guide manually.
  if (text.some((b) => b.end - b.start > typical * 1.95)) return null;
  const spacing = bodies
    .slice(1)
    .map((b, i) => (b.end + b.start - bodies[i].start - bodies[i].end) / 2);
  if (
    median(spacing) < typical * 1.23 ||
    spacing.some((d) => d < typical * 0.97)
  )
    return null;
  // Dense print can leave a narrow valley between two bodies without a
  // fully blank row. Do not mistake both lines for one tall word.
  for (const band of bodies) {
    const margin = Math.ceil((band.end - band.start) * 0.24);
    let before = 0;
    for (let y = band.start; y < band.end; y++) {
      before += rows[y];
      if (y < band.start + margin || y >= band.end - margin) continue;
      if (
        Math.min(before, band.ink - before) > band.ink * 0.21 &&
        rows[y] * (band.end - band.start) < band.ink * 0.28
      )
        return null;
    }
  }
  if (
    bodies.some(
      (b, i) =>
        i > 0 && b.start - bodies[i - 1].end < Math.max(2, typical * 0.1),
    )
  )
    return null;
  // Staggered columns can mimic long slanted rows. Cross-check the slope in
  // the left half when the page has a substantial amount of print on both sides.
  if (bodies.length > 4) {
    const leftPoints = points.filter((p) => p % w < w / 2);
    if (
      Math.min(leftPoints.length, points.length - leftPoints.length) >
        points.length * 0.22 &&
      Math.abs(degrees - measureAngle(leftPoints, w, h)) > 1.5
    )
      return null;
  }
  const lines: PaperLine[] = [];
  const allColumns = new Uint16Array(width);
  let kept = 0;
  for (let k = 0; k < bodies.length; k++) {
    const body = bodies[k],
      inkHeight = body.end - body.start;
    const previous = bodies[k - 1],
      next = bodies[k + 1];
    const low = previous ? Math.floor((previous.end + body.start) / 2) : 0;
    const high = next ? Math.floor((body.end + next.start) / 2) : height;
    const safe = Math.ceil(inkHeight * 0.55);
    const top = Math.max(low, body.start - safe),
      bottom = Math.min(high, body.end + safe);
    const columns = new Uint16Array(width);
    let left = width,
      right = 0,
      weight = 0;
    for (let y = top; y < bottom; y++) {
      for (let x = 0; x < width; x++) {
        if (!bitmap[y * width + x]) continue;
        columns[x]++;
        allColumns[x]++;
        left = Math.min(left, x);
        right = Math.max(right, x + 1);
        weight++;
      }
    }
    if (
      right - left < Math.max(width * 0.04, inkHeight * 1.5) ||
      weight / (inkHeight * (right - left)) > 0.66
    )
      return null;
    kept += weight;
    const gaps = spaces(columns, Math.max(3, inkHeight * 0.3));
    // In monospaced type the side bearings of an i and a comma can look
    // like a word break. Compare to the wider gaps on this same line.
    const samples = gaps.map((g) => g.end - g.start).sort((a, b) => a - b);
    const reference = samples[Math.floor(samples.length * 0.75)] ?? 0;
    const threshold = Math.min(inkHeight * 0.62, reference * 0.68);
    const gapCenters = gaps
      .filter((g) => g.end - g.start >= threshold)
      .map((g) => Math.round((g.start + g.end) / 2));
    // Tiny tone marks may sit outside the dense rows. Allow a narrow
    // overlap at the visual seam, never drop a mark to sharpen the crop.
    const bleed = clamp(Math.ceil(inkHeight * 0.11), 2, 4);
    lines.push({
      top: Math.max(0, top - bleed),
      bottom: Math.min(height, bottom + bleed),
      left: Math.max(0, left - 5),
      right: Math.min(width, right + 5),
      inkHeight,
      gapCenters,
    });
  }
  if (kept < ink * 0.78) return null;
  // A wide shared gutter could join two columns into a false sentence.
  const gutter = Math.max(
    width * (lines.length < 4 ? 0.06 : 0.022),
    typical * (lines.length < 4 ? 0.67 : 0.5),
  );
  let sum = 0,
    empty = 0;
  for (let x = 0; x < width; x++) {
    if (!allColumns[x]) empty++;
    else {
      if (empty >= gutter && Math.min(sum, kept - sum) > kept * 0.13)
        return null;
      empty = 0;
      sum += allColumns[x];
    }
  }
  return { angle, width, height, lines };
}

/** Wrap only in blank vertical strips. Each source column appears exactly once. */
export function wrapPaperLine(line: PaperLine, maxRatio: number) {
  const { left, right, inkHeight, gapCenters } = line;
  const limit =
    inkHeight * clamp(Number.isFinite(maxRatio) ? maxRatio : 12, 5, 35);
  const wanted = Math.min(6, Math.ceil((right - left) / limit));
  const boundaries = [left];
  for (let i = 1; i < wanted; i++) {
    const last = boundaries[boundaries.length - 1];
    const target = last + (right - last) / (wanted - i + 1);
    let selected = 0,
      best = Infinity;
    for (const x of gapCenters) {
      if (x - last < limit * 0.3 || right - x < limit * 0.3) continue;
      const distance = Math.abs(target - x);
      if (distance < best) {
        best = distance;
        selected = x;
      }
    }
    if (!selected || best > limit * 0.55) break;
    boundaries.push(selected);
  }
  return boundaries.map((x, i) => ({
    left: x,
    right: boundaries[i + 1] ?? right,
  }));
}
