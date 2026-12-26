/**
 * Dedicated module worker. Only derived ratios leave this worker. All frames
 * are transferred in, used once, closed and never posted back to the page.
 */
const local = (name) => new URL(name, import.meta.url).href;
const model = local("face_landmarker_reader.task");
const wasm = local("wasm/vision_wasm_module_internal.wasm");
let detector;
let loading = true;
let lightProbe;
const nativeFetch = self.fetch.bind(self);

// Fetch both pinned binaries at startup, before permission is requested.
// No camera frame exists during these two same-origin requests.
async function binary(url, integrity) {
  const response = await nativeFetch(url, {
    mode: "same-origin",
    method: "GET",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    integrity,
  });
  if (!response.ok) throw new Error("Local vision resource unavailable");
  return response;
}

// The pinned SDK has a usage-log client. It can only consume the already
// requested WASM response once. No SDK fetch can initiate a new request.
let runtime;
self.fetch = async (input, options) => {
  const request = new Request(input, options);
  if (!loading || !runtime || request.method !== "GET" || request.url !== wasm)
    throw new Error("Only the local runtime is available");
  const response = runtime;
  runtime = null;
  return response;
};
// A failed WASM request must not activate the SDK's alternate XHR path.
Object.defineProperty(self, "XMLHttpRequest", { value: undefined });

async function start() {
  const [{ FaceLandmarker }, buffer, module] = await Promise.all([
    import(local("vision_bundle.mjs")),
    binary(model, "sha256-Tt8sFYzUN5Hb5E4XL8GYiLg/KAwR9thEidkqJOZsaoI=").then(
      (res) => res.arrayBuffer(),
    ),
    binary(wasm, "sha256-FAZtieYznQpZV3VK2zP5Xi6LaKEnYYPXfccSXjYM9I8="),
  ]);
  runtime = module;
  detector = await FaceLandmarker.createFromOptions(
    {
      wasmLoaderPath: local("wasm/vision_wasm_module_internal.js"),
      wasmBinaryPath: wasm,
      crossOriginStorage: false,
    },
    {
      baseOptions: {
        modelAssetBuffer: new Uint8Array(buffer),
        delegate: "CPU",
      },
      // Frames are sampled sparsely. Detect independently so a second
      // reader entering between samples cannot inherit the previous track.
      runningMode: "IMAGE",
      numFaces: 2,
      outputFacialTransformationMatrixes: false,
      outputFaceBlendshapes: false,
    },
  );
  loading = false;
  lightProbe = new OffscreenCanvas(24, 18).getContext("2d", {
    willReadFrequently: true,
    alpha: false,
  });
  if (!lightProbe) throw new Error("Cannot check image quality");
  self.postMessage({ type: "ready" });
}

// Face meshes can still produce convincing eyelid landmarks behind a
// covering or in silhouette. Check the local signal on each side, without
// using complexion, inferring identity, or sending any pixels to the UI.
const levels = new Uint16Array(256);
function eyeContrast(frame, a, b, width, offset = 0) {
  const x = ((a.x + b.x) * frame.width) / 2;
  const y = ((a.y + b.y) * frame.height) / 2 + offset;
  const w = 0.85 * width;
  const h = 0.55 * width;
  if (
    x < w / 2 ||
    y < h / 2 ||
    x + w / 2 > frame.width ||
    y + h / 2 > frame.height
  )
    return 0;
  lightProbe.drawImage(frame, x - w / 2, y - h / 2, w, h, 0, 0, 24, 18);
  const data = lightProbe.getImageData(0, 0, 24, 18).data;
  lightProbe.clearRect(0, 0, 24, 18);
  levels.fill(0);
  for (let i = 0; i < data.length; i += 4)
    levels[(data[i] + 2 * data[i + 1] + data[i + 2]) >> 2]++;
  // The straight edge of an opaque covering can have high contrast even
  // if almost the entire eye patch is the same colour. Refuse that signal.
  if (levels.some((n) => n >= 260)) return 0;
  // Trim the darkest and brightest 5% so a glint cannot rescue a flat patch.
  let count = 0,
    low = -1;
  for (let value = 0; value < levels.length; value++) {
    count += levels[value];
    if (low < 0 && count >= 22) low = value;
    if (count >= 411) return value - low;
  }
  return 0;
}

function inFrame(point) {
  return (
    point &&
    point.x >= 0.01 &&
    point.x <= 0.99 &&
    point.y >= 0.01 &&
    point.y <= 0.99
  );
}

// The short-range detector can miss an otherwise clear face when its
// edges extend far outside the view. On a miss only, shrink the entire
// field into a neutral margin. Never crop another person out of the view.
// Restore every point to the unpadded frame before validating it.
let marginProbe;
let wideSkip = 0;
let emptyRecoveries = 0;
function tryWideFrame(frame) {
  const width = frame.width,
    height = frame.height;
  if (
    !marginProbe ||
    marginProbe.canvas.width !== width ||
    marginProbe.canvas.height !== height
  )
    marginProbe = new OffscreenCanvas(width, height).getContext("2d", {
      alpha: false,
    });
  const c = marginProbe;
  if (!c) return [];
  const factor = 0.63;
  const offset = (1 - factor) / 2;
  c.fillStyle = "#888";
  c.fillRect(0, 0, width, height);
  try {
    c.drawImage(
      frame,
      width * offset,
      height * offset,
      width * factor,
      height * factor,
    );
    const found = detector.detect(c.canvas).faceLandmarks;
    if (found.length !== 1) return found;
    const points = found[0];
    for (const point of points) {
      point.x = (point.x - offset) / factor;
      point.y = (point.y - offset) / factor;
    }
    return found;
  } finally {
    c.clearRect(0, 0, width, height);
  }
}

// Run the full field first. On a small or missed face, use a smaller
// detector window in the original pixels. Never upsample a tiny eye or
// mistake a change of crop for a change in the reader's distance.
// Reuse cleared surfaces for the central, peripheral and close checks.
// Keeping all three sizes avoids a canvas allocation on each tiny face.
const squares = new Map();
const centerX = (p) => (p[33].x + p[263].x) / 2;
const centerY = (p) => (p[33].y + p[263].y) / 2;

function detectSquare(frame, size, left, top) {
  let square = squares.get(size);
  if (!square) {
    square = new OffscreenCanvas(size, size).getContext("2d", {
      alpha: false,
    });
    if (!square) return [];
    if (squares.size === 3) squares.delete(squares.keys().next().value);
    squares.set(size, square);
  }
  try {
    square.drawImage(frame, left, top, size, size, 0, 0, size, size);
    const found = detector.detect(square.canvas).faceLandmarks;
    for (const points of found) {
      for (const p of points) {
        p.x = (p.x * size + left) / frame.width;
        p.y = (p.y * size + top) / frame.height;
      }
    }
    return found;
  } finally {
    square.clearRect(0, 0, size, size);
  }
}

function distantFrame(frame, full, check = {}) {
  if (full.length > 1) return full;
  const { width, height } = frame;
  const longest = Math.max(width, height);
  const tall = height >= 1.45 * width;
  if (!tall && longest < 480) return full;
  const previous = full[0];
  const centerLimit = 0.2;
  const outerSpan = (p) => Math.abs(p[33].x - p[263].x) * width;
  const fullOffset = previous ? Math.abs(centerX(previous) - 0.5) : 0;
  if (
    previous &&
    outerSpan(previous) >= (tall ? 0.21 * width : 0.075 * longest) &&
    fullOffset < centerLimit
  )
    return full;
  // When a small face is still below the detector's short-range field,
  // use native pixels from the higher-resolution capture. The landmark
  // geometry below is always restored to the original field of view.
  const detail = longest >= 880;
  const size = Math.min(
    width,
    height,
    Math.round(longest * (detail ? 0.375 : 0.5625)),
  );
  const left = (width - size) / 2;
  const top = (height - size) / 2;
  // A portrait webcam at 3:4 puts both quarter seats on the edges of
  // a single square. Add two overlapping squares for the sides, keeping
  // the central square for faces clipped by both of their inner edges.
  const split = detail && height > width && !tall && width <= size * 2.25;
  // A zoomed crop must not turn a distant full-frame observation into
  // evidence about the eyelids. Remember conflicting estimates even if
  // another window has the same centre and becomes the selected mesh.
  const detailFloor = Math.max(40, longest * 0.075);
  let near = false,
    distant = false;
  function noteScale(p) {
    if (!p) return;
    const span = Math.hypot(outerSpan(p), (p[33].y - p[263].y) * height);
    if (span < detailFloor) distant = true;
    else near = true;
  }
  noteScale(previous);
  const firstX = split ? Math.round(width / 3 - size / 2) : left;
  let found = detectSquare(frame, size, firstX, top);
  if (found.length > 1) return found;
  noteScale(found[0]);
  // A laptop screen tilted a little up, or a phone resting on a stand,
  // can place a small face outside the middle square. A face off to one
  // side could also be a second reader. Cross-check the vertical windows
  // before rejecting it. All points refer to the original camera frame.
  const different = (a, b) => {
    // Nine percent of a wide frame can contain two distant readers. Bound
    // cross-window jitter by the smaller observed eye span in native pixels.
    const dx = Math.abs(centerX(a) - centerX(b));
    const dy = Math.abs(centerY(a) - centerY(b));
    const tolerance = Math.min(outerSpan(a), outerSpan(b)) * 0.5;
    return (
      dx > 0.09 || dy > 0.09 || Math.hypot(dx * width, dy * height) > tolerance
    );
  };
  let lateral = false;
  if (split) {
    const right = detectSquare(frame, size, width - firstX - size, top);
    if (right.length > 1) return right;
    noteScale(right[0]);
    if (right.length && found.length && different(right[0], found[0]))
      return [found[0], right[0]];
    if (!found.length) found = right;
    const middle = detectSquare(frame, size, left, top);
    if (middle.length > 1) return middle;
    noteScale(middle[0]);
    if (found.length && middle.length && different(found[0], middle[0]))
      return [found[0], middle[0]];
    // A detector can infer both eyes even when the central crop cuts
    // through one of them. Prefer a complete side view in that case.
    // A middle-only observation at its edge also needs the full perimeter
    // and an independent crop. Neither can establish eyelid detail.
    if (middle.length) {
      const x = centerX(middle[0]) * width - left;
      lateral = Math.min(x, size - x) < outerSpan(middle[0]);
      if (!lateral || !found.length) found = middle;
    } else {
      lateral = found.length === 1;
    }
  }
  // Keep the two eyes together before probing an overlapping middle window.
  // Preserve at least width / 8 of overlap between neighbouring perimeter
  // windows. On a 640px frame this leaves 40px of margin on either side.
  function middleLeft(side, current) {
    const midpoint = (width - side) / 2;
    if (!current || width <= height) return midpoint;
    const eyeX = centerX(current) * width;
    const margin = Math.min(eyeX - midpoint, midpoint + side - eyeX);
    const span = outerSpan(current);
    if (margin >= span || margin <= -span * 0.3) return midpoint;
    const overlap = side - midpoint;
    const shift = Math.max(
      0,
      Math.min(
        Math.round(span * 1.2 - margin),
        Math.round(width * 0.04),
        Math.floor(overlap - width / 8),
      ),
    );
    return midpoint + Math.sign(eyeX - width / 2) * Math.min(shift, midpoint);
  }
  let checkedVertical = false;
  if (
    longest >= 480 &&
    height > size &&
    (!found.length || Math.abs(centerX(found[0]) - 0.5) > centerLimit)
  ) {
    checkedVertical = true;
    for (const y of [0, height - size]) {
      const side = detectSquare(frame, size, middleLeft(size, found[0]), y);
      if (side.length > 1) return side;
      if (!side.length) continue;
      noteScale(side[0]);
      if (found.length && different(side[0], found[0]))
        return [found[0], side[0]];
      if (!found.length) found = side;
    }
  }
  // At 960 × 540 the middle 360 px square ends just before a reader
  // seated at the first or last third. Search both sides on a miss, in
  // native pixels. Never stop after finding the first candidate.
  if (
    !found.length &&
    !split &&
    longest >= 480 &&
    width > size &&
    (!previous || outerSpan(previous) < longest * 0.1)
  ) {
    const inset = Math.max(0, Math.round(width * 0.295 - size / 2));
    for (const x of [inset, width - size - inset]) {
      const side = detectSquare(frame, size, x, top);
      if (side.length > 1) return side;
      if (!side.length) continue;
      if (found.length && different(side[0], found[0]))
        return [found[0], side[0]];
      if (!found.length) found = side;
      lateral = true;
    }
  }
  if (!found.length) {
    if (
      !previous ||
      fullOffset <= centerLimit ||
      outerSpan(previous) >= longest * 0.1
    )
      return full;
    // An off-centre full-frame observation still needs the perimeter.
    found = full;
  }
  const current = found[0];
  if (previous && different(previous, current)) return [previous, current];
  const offset = Math.max(fullOffset, Math.abs(centerX(current) - 0.5));
  // Retain the source of this observation even if the new crop moves a
  // landmark across the centre boundary. This flag lives for one frame.
  check.lateral =
    lateral ||
    (near && distant) ||
    (offset > centerLimit &&
      (outerSpan(current) < longest * 0.1 ||
        (previous && outerSpan(previous) < longest * 0.1)));
  if (
    !check.lateral &&
    (offset > centerLimit || outerSpan(current) > size * 0.32)
  )
    return full;
  check.outside = check.lateral && offset > 0.25;
  // A second distant reader can also be invisible to the full-field pass.
  // Check both ends of the long axis before accepting a recovered face.
  if (longest >= 480 && (check.lateral || outerSpan(current) < longest * 0.1)) {
    if (check.lateral || detail || outerSpan(current) < longest * 0.075) {
      // A broad side crop can miss a second, smaller face and clip the
      // central one as it approaches, producing two meshes for one reader.
      // Use tighter perimeter windows throughout the distant range. Keep
      // rejecting every conflicting detection, even during a size change.
      const sideLength = Math.min(width, height, Math.round(longest * 0.4375));
      const middleX =
        sideLength === Math.round(width * 0.4375)
          ? middleLeft(sideLength, current)
          : (width - sideLength) / 2;
      for (const a of [0, 1, 0.5]) {
        for (const b of [0, 1]) {
          const sx =
            width > height && a === 0.5
              ? middleX
              : (width - sideLength) * (width >= height ? a : b);
          const sy = (height - sideLength) * (width >= height ? b : a);
          const side = detectSquare(frame, sideLength, sx, sy);
          if (side.length > 1) return side;
          if (side.length && different(side[0], current))
            return [current, side[0]];
          noteScale(side[0]);
        }
      }
      if (near && distant) check.lateral = true;
      return found;
    }
    // On portrait cameras these are exactly the two windows already
    // checked during recovery. Do not run the same detector twice.
    if (checkedVertical && height > width) return found;
    for (const offset of [0, longest - size]) {
      const side =
        width >= height
          ? detectSquare(frame, size, offset, top)
          : detectSquare(frame, size, left, offset);
      if (side.length > 1) return side;
      if (side.length && different(side[0], current)) return [current, side[0]];
    }
  }
  return found;
}

// The detector can return two meshes for the very same pixels near the
// edge of a wide frame. A shared bounding box is not sufficient evidence.
// Require agreement at every landmark, in original image coordinates.
function coincidentMeshes(frame, a, b, limit) {
  if (a.length < 468 || a.length !== b.length) return false;
  const gap = (p, q) =>
    Math.hypot((p.x - q.x) * frame.width, (p.y - q.y) * frame.height);
  const span = Math.min(gap(a[33], a[263]), gap(b[33], b[263]));
  return span >= 30 && a.every((point, i) => gap(point, b[i]) < span * limit);
}

function resolveFrame(frame, full, check = {}) {
  if (full.length !== 2) return distantFrame(frame, full, check);
  if (!coincidentMeshes(frame, full[0], full[1], 1 / 8)) return full;
  // Independently search the native windows, including the side checks.
  // A miss, a second person or an inconsistent point is still ambiguous.
  const other = distantFrame(frame, [], check);
  if (
    other.length !== 1 ||
    !full.every((face) => coincidentMeshes(frame, face, other[0], 1 / 12))
  )
    return full;
  return other;
}

// With an occlusion, two crops can place the eyes at different points on
// the same blank patch. Neither candidate is usable. Keep distinct people
// and any visible pair ambiguous, without guessing which one is reading.
function overlappingObstructions(frame, a, b) {
  const gap = (p, q) =>
    Math.hypot((p.x - q.x) * frame.width, (p.y - q.y) * frame.height);
  const distance = Math.hypot(
    (centerX(a) - centerX(b)) * frame.width,
    (centerY(a) - centerY(b)) * frame.height,
  );
  if (distance >= Math.min(gap(a[33], a[263]), gap(b[33], b[263])))
    return false;
  const blocked = (p) => {
    const span = gap(p[33], p[263]);
    return (
      eyeContrast(frame, p[33], p[133], gap(p[33], p[133])) < 10 ||
      eyeContrast(frame, p[362], p[263], gap(p[362], p[263])) < 10 ||
      // On a small mesh the edge of a cover can supply all the contrast.
      // Inspect a taller strip only for these already-rejected candidates.
      // A projection just below a covering can sit on a sharp edge.
      (span < 40 && obscuredEyeLine(frame, p, span, 1.5))
    );
  };
  const blockedA = blocked(a);
  const blockedB = blocked(b);
  // A very small projection at the edge of the same obstruction cannot
  // be used even if it has contrast. Neither outcome admits either mesh.
  return (
    (blockedA && (blockedB || gap(b[33], b[263]) < 22)) ||
    (blockedB && gap(a[33], a[263]) < 22)
  );
}

// On distant faces a mask edge can be sharper than the eye underneath.
// Check the strip across both eyes once. A broad blank band above or below
// a displaced landmark invalidates the observation, regardless of colour.
function obscuredEyeLine(frame, points, span, heightRatio = 0.9) {
  const w = 0.87 * span,
    h = heightRatio * span;
  const x = centerX(points) * frame.width - w / 2;
  const y = centerY(points) * frame.height - h / 2;
  if (x < 0 || y < 0 || x + w > frame.width || y + h > frame.height)
    return true;
  lightProbe.drawImage(frame, x, y, w, h, 0, 0, 24, 18);
  const data = lightProbe.getImageData(0, 0, 24, 18).data;
  lightProbe.clearRect(0, 0, 24, 18);
  let consecutive = 0;
  for (let row = 0; row < 18; row++) {
    let low = 255,
      high = 0;
    for (let col = 2; col < 22; col++) {
      const i = (row * 24 + col) * 4;
      const value = (data[i] + 2 * data[i + 1] + data[i + 2]) >> 2;
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
    consecutive = high - low < 6 ? consecutive + 1 : 0;
    if (consecutive >= 3) return true;
  }
  return false;
}

// A low-resolution webcam may not supply a sharper next frame. Before
// accepting a small eye span, locate both eyes and the nose again in a
// smaller, unscaled window. Never replace the full-field or side checks.
// A disagreement can only withhold the sample, never pick another face.
function smallFaceIssue(frame, points, span, tilt, allowDetail = false) {
  const { width, height } = frame;
  const edge = Math.max(width, height);
  const size = Math.min(
    Math.floor((2 * Math.min(width, height)) / 3),
    Math.round(edge * 0.375),
    248,
  );
  const missing = { kind: "missing", issue: "small" };
  if (edge < 480 || (edge >= 880 && !allowDetail) || size < 168) return missing;
  const left = Math.max(
    0,
    Math.min(width - size, Math.round(centerX(points) * width - size / 2)),
  );
  const top = Math.max(
    0,
    Math.min(height - size, Math.round(centerY(points) * height - size * 0.43)),
  );
  const matches = detectSquare(frame, size, left, top);
  if (matches.length > 1) return { kind: "multiple" };
  if (!matches.length) return missing;
  const other = matches[0];
  const gap = (a, b) => Math.hypot((a.x - b.x) * width, (a.y - b.y) * height);
  // The face outline can shift a few pixels more than the inner landmarks.
  const agrees = (i, limit) =>
    inFrame(other[i]) && gap(points[i], other[i]) <= span * limit;
  if (
    ![33, 133, 362, 263, 1].every((i) => agrees(i, 0.115)) ||
    ![10, 152].every((i) => agrees(i, 0.2))
  )
    return missing;
  const confirmed = gap(other[33], other[263]);
  const roll = Math.atan2(
    (other[263].y - other[33].y) * height,
    (other[263].x - other[33].x) * width,
  );
  if (Math.abs(confirmed / span - 1) > 0.09 || Math.abs(roll - tilt) > 0.085)
    return missing;
  for (const [a, b] of [
    [33, 133],
    [362, 263],
  ]) {
    const eye = gap(other[a], other[b]);
    if (
      eye < Math.max(5.5, confirmed * 0.2) ||
      eyeContrast(frame, other[a], other[b], eye) < 24
    )
      return missing;
  }
  return null;
}

// Some cameras continue delivering timestamps for one frozen picture.
// Reuse the existing light probe and keep only one local 32-bit value for
// the worker's lifetime. A match can suppress a sample, never confirm one.
let lastPicture;
function measure(frame) {
  lightProbe.drawImage(frame, 0, 0, 24, 18);
  const data = lightProbe.getImageData(0, 0, 24, 18).data;
  lightProbe.clearRect(0, 0, 24, 18);
  let total = 0;
  let picture = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i],
      g = data[i + 1],
      b = data[i + 2];
    total += (r + 2 * g + b) / 4;
    picture = Math.imul(picture ^ ((r << 16) | (g << 8) | b), 16777619);
  }
  if (picture === lastPicture) return { kind: "missing", unchanged: true };
  lastPicture = picture;
  const mean = total / (data.length / 4);
  if (mean < 35 || mean > 236) return { kind: "lighting" };

  let faces = detector.detect(frame).faceLandmarks;
  // The full view always runs. Back off both recovery passes together
  // after an empty frame, never after a successful detection.
  if (!faces.length && wideSkip > 0) {
    wideSkip--;
    return { kind: "missing" };
  }
  const check = {};
  faces = resolveFrame(frame, faces, check);
  const rescued = faces.length === 0;
  if (rescued) {
    // Do not double the load on an empty room. A previously recovered
    // close-up is retried immediately to keep a continuous time series.
    faces = tryWideFrame(frame);
    if (!faces.length) {
      // Search immediately while a person settles in. On an empty
      // background the full field still runs on every sample.
      // Limit the gap to two samples. A reader returning after a covered
      // frame can still get seven fresh readings in the next nine frames.
      emptyRecoveries = Math.min(3, emptyRecoveries + 1);
      wideSkip = emptyRecoveries - 1;
    }
  }
  if (faces.length) wideSkip = emptyRecoveries = 0;
  if (faces.length > 1) {
    if (!rescued && overlappingObstructions(frame, faces[0], faces[1]))
      return { kind: "missing", issue: "blocked" };
    return { kind: "multiple" };
  }
  if (faces.length !== 1) return { kind: "missing" };
  const points = faces[0];
  const cornerA = points[33];
  const cornerB = points[263];
  const nose = points[1];
  if (
    ![
      33, 133, 362, 263, 1, 158, 153, 159, 145, 160, 144, 385, 380, 386, 374,
      387, 373,
    ].every((index) => inFrame(points[index]))
  )
    return { kind: "missing", issue: "outside" };
  const dx = (a, b) => (points[b].x - points[a].x) * frame.width;
  const dy = (a, b) => (points[b].y - points[a].y) * frame.height;
  const distance = (a, b) => Math.hypot(dx(a, b), dy(a, b));
  const span = distance(33, 263);
  const tilt = Math.atan2(dy(33, 263), dx(33, 263));
  const u = Math.cos(tilt),
    v = Math.sin(tilt);
  const x = (nose.x - (cornerA.x + cornerB.x) / 2) * frame.width;
  const y = (nose.y - (cornerA.y + cornerB.y) / 2) * frame.height;
  // Reject strong yaw and roll. The projected nose offset is a relative
  // pose check, not gaze tracking or an estimate in degrees.
  const pitch = (y * u - x * v) / span;
  const leftWidth = distance(33, 133),
    rightWidth = distance(362, 263);
  // Do not infer eyelid position from barely resolved faces on a wide webcam.
  const distant =
    span < Math.max(40, Math.max(frame.width, frame.height) * 0.075) ||
    Math.min(leftWidth, rightWidth) < 10;
  const eyeWidth = Math.min(leftWidth, rightWidth);
  const tiny = span < 30 || eyeWidth < 7;
  if (tiny && (span < 22 || eyeWidth < Math.max(5.5, span * 0.2)))
    return { kind: "missing", issue: "small" };
  if (
    Math.abs(x * u + y * v) > 0.23 * span ||
    Math.abs(tilt) > 0.68 ||
    pitch < 0.12 ||
    pitch > 0.85
  )
    return { kind: "missing", issue: "angle" };

  const contrast = Math.min(
    eyeContrast(frame, cornerA, points[133], leftWidth),
    eyeContrast(frame, points[362], cornerB, rightWidth),
  );
  if (contrast < 10) return { kind: "missing", issue: "blocked" };
  if (contrast < (distant ? 24 : 30)) return { kind: "lighting" };

  // Only accept a rescued *large* eye span. Tiny false faces in a
  // background must not replace a missing reader.
  if (rescued && span < Math.min(frame.width, frame.height) * 0.55)
    return { kind: "missing" };
  const scale = span / frame.width;
  const aspect = frame.width / frame.height;
  // If the chin or forehead is clipped, both checked eyes and nose still
  // supply relative scale and roll. Never report eyelid openings here.
  const forehead = points[10],
    chin = points[152];
  if (distant || check.lateral) {
    // A shifted seat needs an independent close crop as well as the
    // perimeter checks. Do not use faces entering at the outer edges.
    const center = (cornerA.x + cornerB.x) / 2;
    const shifted = check.lateral || center < 0.3 || center > 0.7;
    if (
      check.outside ||
      center < 0.25 ||
      center > 0.75 ||
      (shifted && span >= 0.1 * Math.max(frame.width, frame.height))
    )
      return { kind: "missing", issue: "outside" };
    // On a tiny eye even an opaque cover can appear textured where
    // its edge meets the brow. Check detail just below the centre too.
    if (
      Math.min(
        eyeContrast(
          frame,
          cornerA,
          points[133],
          leftWidth * 0.68,
          leftWidth * 0.18,
        ),
        eyeContrast(
          frame,
          points[362],
          cornerB,
          rightWidth * 0.68,
          rightWidth * 0.18,
        ),
      ) < 9
    )
      return { kind: "missing", issue: "blocked" };
    // A small but coherent face supports scale and roll only. No eyelid
    // measurement, no projected distance in cm and no parent notification.
    if (!inFrame(forehead) || !inFrame(chin))
      return { kind: "missing", issue: "outside" };
    if (obscuredEyeLine(frame, points, span))
      return { kind: "missing", issue: "blocked" };
    if (tiny || shifted) {
      // A tiny high-resolution face still fails the original pixel floor.
      const issue = smallFaceIssue(frame, points, span, tilt, !tiny);
      if (issue) return issue;
    }
    return {
      kind: "partial",
      edge: "distant",
      scale,
      aspect,
      pitch,
      tilt: (tilt * 180) / Math.PI,
    };
  }
  if (rescued || !inFrame(forehead) || !inFrame(chin)) {
    // Inform framing, not distance. A face that fits can be off-centre.
    const edge =
      rescued ||
      !forehead ||
      !chin ||
      chin.y - forehead.y >= 0.9 ||
      (!inFrame(forehead) && !inFrame(chin))
        ? "tight"
        : !inFrame(chin)
          ? "bottom"
          : "top";
    return {
      kind: "partial",
      scale,
      aspect,
      edge,
      pitch,
      tilt: (tilt * 180) / Math.PI,
    };
  }

  const opening = (a, b) => Math.abs(dy(a, b) * u - dx(a, b) * v);
  const middle = (a, b, c) => a + b + c - Math.min(a, b, c) - Math.max(a, b, c);
  return {
    kind: "face",
    eyeLine: (cornerA.y + cornerB.y) / 2,
    scale,
    aspect,
    pitch,
    tilt: (tilt * 180) / Math.PI,
    left:
      middle(opening(158, 153), opening(159, 145), opening(160, 144)) /
      leftWidth,
    right:
      middle(opening(385, 380), opening(386, 374), opening(387, 373)) /
      rightWidth,
  };
}

self.onmessage = ({ data }) => {
  if (data.type !== "frame") return;
  try {
    self.postMessage({
      type: "sample",
      sample: measure(data.frame),
    });
  } catch {
    self.postMessage({ type: "unavailable" });
  } finally {
    data.frame.close();
  }
};

start().catch(() => {
  loading = false;
  self.postMessage({ type: "unavailable" });
});
