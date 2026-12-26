import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

// Exercise the worker's actual window selection with generated eye coordinates.
// Replace only the detector, without loading the SDK, a camera or a model.
const source = readFileSync(
  "lib/reading-lab/comfort-vision-worker.mjs",
  "utf8",
);
function countFaces(x: number, y: number, span: number) {
  const frame = { width: 960, height: 720 };
  function eyes(cx: number, cy: number, width: number) {
    return {
      33: { x: cx - width / (2 * frame.width), y: cy },
      263: { x: cx + width / (2 * frame.width), y: cy },
    };
  }
  const first = eyes(0.46, 0.5, 32);
  const second = eyes(x, y, span);
  const geometry = source.slice(
    source.indexOf("const centerX ="),
    source.indexOf("function measure("),
  );
  return runInNewContext(
    geometry +
      "\ndetectSquare = () => [second]; distantFrame(frame, [first]).length;",
    { frame, first, second },
  );
}

// Model output in the original frame, after the full field and side windows.
// Only the additional close crop is stubbed. The real measurement must decide
// how much of this low-resolution observation is safe to use.
function measureSmall({
  width = 640,
  height = 480,
  center = 0.5,
  span = 26,
  copies = 1,
  dx = 0,
  dy = 0,
  point = 1,
  eyeContrast = 60,
  eyeWidth = 0.27,
  blankRows = 0,
  resolveSeat = false,
  fullCenter = 0,
  fullSpan = 0,
  middleSpan = 0,
  sideVisible = true,
  otherCorner = false,
} = {}) {
  const frame = { width, height };
  const mark = (x: number, y: number) => ({
    x: center + (x * span) / width,
    y: 0.5 + (y * span) / height,
    contrast: 60,
  });
  const first = Array.from({ length: 468 }, () => mark(0, 0));
  first[33] = mark(-0.5, 0);
  first[133] = mark(-0.5 + eyeWidth, 0);
  first[263] = mark(0.5, 0);
  first[362] = mark(0.5 - eyeWidth, 0);
  first[1] = mark(0, 0.4);
  first[10] = mark(0, -0.65);
  first[152] = mark(0, 1.15);
  const second = first.map((p) => ({ ...p, contrast: eyeContrast }));
  second[point].x += dx / width;
  second[point].y += dy / height;
  const windows: number[][] = [];
  const at = (x: number) => first.map((p) => ({ ...p, x: p.x + x - center }));
  const scaled = (cx: number, nextSpan: number) =>
    at(cx).map((p) => ({
      ...p,
      x: cx + ((p.x - cx) * nextSpan) / span,
      y: 0.5 + ((p.y - 0.5) * nextSpan) / span,
    }));
  const full = fullCenter ? [scaled(fullCenter, fullSpan || span)] : [];
  // At the distorted edge of an obstruction individual patches still
  // appear detailed. Only the strip across both eyes reveals the cover.
  const pixels = new Uint8ClampedArray(24 * 18 * 4);
  for (let i = 0; i < 24 * 18; i++) {
    const row = Math.floor(i / 24);
    const value = row >= 6 && row < 6 + blankRows ? 110 : 80 + (i % 24) * 4;
    pixels.set([value, value, value, 255], 4 * i);
  }
  const geometry = source.slice(
    source.indexOf("function inFrame("),
    source.indexOf("self.onmessage ="),
  );
  const result = runInNewContext(
    geometry +
      (resolveSeat ? "" : "\nresolveFrame = () => [first];") +
      "\ndetectSquare = crop; tryWideFrame = () => []; measure(frame);",
    {
      frame,
      first,
      wideSkip: 0,
      emptyRecoveries: 0,
      crop: (_: unknown, ...rect: number[]) => {
        windows.push(rect);
        if (resolveSeat) {
          const [size, left, top] = rect;
          if (height === 960 && size === 360 && top === 300 && left === 60)
            return sideVisible ? [first] : [];
          if (height === 960 && size === 360 && top === 300 && left === 180)
            return middleSpan ? [scaled(center, middleSpan)] : [];
          if (size === 360 && top === 90 && left < 240) return [first];
          if (size === 420 && left > 0 && top === 0 && otherCorner)
            return [at(0.81)];
          if (size !== 248) return [];
        }
        return Array.from({ length: copies }, () => second);
      },
      detector: {
        detect: () => ({ faceLandmarks: resolveSeat ? full : [first] }),
      },
      lightProbe: {
        drawImage() {},
        clearRect() {},
        getImageData: () => ({ data: pixels }),
      },
      eyeContrast: (_: unknown, a: { contrast: number }) => a.contrast,
    },
  );
  return { result, windows };
}

describe("cross-checking distant readers in the original camera coordinates", () => {
  it.each([
    { span: 77, middleSpan: 67, fullSpan: 67 },
    { span: 77, middleSpan: 77, fullSpan: 67, sideVisible: false },
    { span: 67, middleSpan: 77, fullSpan: 67 },
    { span: 100, middleSpan: 67, fullSpan: 67 },
    { span: 100, middleSpan: 100, fullSpan: 67, sideVisible: false },
  ])(
    "keeps conflicting portrait estimates out of eyelid measurements ($span/$middleSpan/$fullSpan)",
    (estimates) => {
      const seat = {
        width: 720,
        height: 960,
        center: 0.4,
        fullCenter: 0.4,
        resolveSeat: true,
        ...estimates,
      };
      const { result, windows } = measureSmall(seat);
      expect(["missing", "partial"]).toContain(result.kind);
      expect(result).not.toHaveProperty("left");
      expect(result).not.toHaveProperty("eyeLine");
      expect(windows.filter(([size]) => size === 420)).toHaveLength(6);
      expect(measureSmall({ ...seat, otherCorner: true }).result.kind).toBe(
        "multiple",
      );
    },
  );

  it("checks the whole portrait before using a face found only in a split window", () => {
    const seat = { width: 720, height: 960, center: 0.31, resolveSeat: true };
    const conflict = measureSmall({ ...seat, span: 100, otherCorner: true });
    expect(conflict.result.kind).toBe("multiple");
    const uncertain = measureSmall({
      ...seat,
      span: 77,
      fullSpan: 67,
      fullCenter: 0.31,
      copies: 0,
    });
    expect(uncertain.result.kind).toBe("missing");
    const accepted = measureSmall({ ...seat, span: 77 });
    expect(accepted.result).toMatchObject({ kind: "partial", edge: "distant" });
    expect(accepted.result).not.toHaveProperty("left");
    expect(accepted.windows.filter(([size]) => size === 420)).toHaveLength(6);
  });

  it("does not infer eyelids when only a clipped middle window detects a reader", () => {
    const seat = {
      width: 720,
      height: 960,
      center: 0.31,
      span: 100,
      middleSpan: 100,
      sideVisible: false,
      resolveSeat: true,
    };
    const { result, windows } = measureSmall(seat);
    expect(result.kind).toBe("missing");
    expect(result).not.toHaveProperty("left");
    expect(windows.filter(([size]) => size === 420)).toHaveLength(6);
    expect(measureSmall({ ...seat, otherCorner: true }).result.kind).toBe(
      "multiple",
    );
  });

  it.each([
    [640, 480, 0.31, 0.48, 40, 397, 86, 40],
    [640, 480, 0.69, 0.48, 40, 243, 86, 40],
    [720, 960, 0.26, 0.5, 34, 360, 480, 67],
    [720, 960, 0.74, 0.5, 34, 360, 480, 67],
  ])(
    "keeps two readers distinct with a face at %i × %i, x = %f and a second face close to a crop boundary",
    (width, height, x, y, span, x2, y2, span2) => {
      const frame = { width, height };
      const geometry = source.slice(
        source.indexOf("const centerX ="),
        source.indexOf("function measure("),
      );
      const seats = [
        [x * width, y * height, span],
        [x2, y2, span2],
      ];
      const face = ([cx, cy, eyeSpan]: number[]) => ({
        33: { x: (cx - eyeSpan / 2) / width, y: cy / height },
        263: { x: (cx + eyeSpan / 2) / width, y: cy / height },
      });
      for (const present of [seats, seats.slice(1)]) {
        const detect = (_: unknown, side: number, left: number, top: number) =>
          present
            .filter(
              ([cx, cy, pad]) =>
                Math.min(
                  cx - left,
                  cy - top,
                  left + side - cx,
                  top + side - cy,
                ) >= pad,
            )
            .map(face);
        const full = width > height ? [face(present[0])] : [];
        const seen = runInNewContext(
          geometry + "\ndetectSquare = detect; distantFrame(frame, full);",
          { frame, full, detect },
        );
        expect(seen).toHaveLength(present.length);
      }
    },
  );

  it("checks both overlapping portrait windows before accepting either side", () => {
    const frame = { width: 720, height: 960 };
    const geometry = source.slice(
      source.indexOf("const centerX ="),
      source.indexOf("function measure("),
    );
    const face = (x: number) => ({
      33: { x: x - 17 / frame.width, y: 0.49 },
      263: { x: x + 17 / frame.width, y: 0.49 },
    });
    const seats = [face(0.26), face(0.74)];
    for (const present of [[0], [1], [0, 1]]) {
      const windows: number[] = [];
      const detect = (_: unknown, size: number, left: number, top: number) => {
        if (size !== 360 || top !== 300) return [];
        windows.push(left);
        if (left === 180) return [];
        const index = left < 180 ? 0 : 1;
        const eye = seats[index][33].x * frame.width + 17;
        return present.includes(index) &&
          Math.min(eye - left, left + size - eye) >= 40
          ? [seats[index]]
          : [];
      };
      const seen = runInNewContext(
        geometry + "\ndetectSquare = detect; distantFrame(frame, []);",
        { frame, detect },
      );
      expect(seen).toEqual(present.map((i) => seats[i]));
      expect(windows).toEqual(
        present.length === 2 ? [60, 300] : [60, 300, 180],
      );
    }
  });

  it.each([0.26, 0.74])(
    "keeps the complete side view when a portrait middle crop cuts the eyes at x = %f",
    (center) => {
      const frame = { width: 720, height: 960 };
      const geometry = source.slice(
        source.indexOf("const centerX ="),
        source.indexOf("function measure("),
      );
      const eyes = (radius: number) => ({
        33: { x: center - radius / frame.width, y: 0.49 },
        263: { x: center + radius / frame.width, y: 0.49 },
      });
      const whole = eyes(19);
      const clipped = eyes(16);
      const detect = (_: unknown, size: number, left: number, top: number) => {
        if (size !== 360 || top !== 300) return [];
        if (left === 180) return [clipped];
        return left < 180 === center < 0.5 ? [whole] : [];
      };
      const check = {};
      const seen = runInNewContext(
        geometry + "\ndetectSquare = detect; distantFrame(frame, [], check);",
        { frame, detect, check },
      );
      expect(seen).toEqual([whole]);
      expect(check).toMatchObject({ lateral: true });
    },
  );

  it("avoids splitting an off-centre face on vertical checks and still rejects conflicts", () => {
    const frame = { width: 640, height: 480 };
    const geometry = source.slice(
      source.indexOf("const centerX ="),
      source.indexOf("function measure("),
    );
    const first = { 33: { x: 0.705, y: 0.48 }, 263: { x: 0.775, y: 0.48 } };
    const second = { 33: { x: 0.43, y: 0.21 }, 263: { x: 0.48, y: 0.21 } };
    for (const other of [false, true]) {
      const windows: number[] = [];
      const detect = (_: unknown, size: number, x: number, y: number) => {
        if (size !== 360) return [];
        if (y === 60) return [first];
        windows.push(y);
        if (x + size - 0.74 * frame.width < 44) return [first, first];
        return y === 120 && other ? [second] : [first];
      };
      const seen = runInNewContext(
        geometry + "\ndetectSquare = detect; distantFrame(frame, []);",
        { frame, detect },
      );
      expect(seen).toEqual(other ? [first, second] : [first]);
      expect(windows).toEqual([0, 120]);
    }
  });

  it.each([0.31, 0.69])(
    "keeps the eyes at x = %f inside both middle windows without losing a second reader",
    (center) => {
      const frame = { width: 640, height: 360 };
      const face = (x: number, y: number) => ({
        33: { x: x - 17 / frame.width, y },
        263: { x: x + 17 / frame.width, y },
      });
      const first = face(center, 0.48);
      const geometry = source.slice(
        source.indexOf("const centerX ="),
        source.indexOf("function measure("),
      );
      const inspect = (second?: number) => {
        const perimeter: number[][] = [];
        const detect = (_: unknown, size: number, x: number, y: number) => {
          if (size !== 280) return [first];
          perimeter.push([x, y]);
          if (
            second !== undefined &&
            second - x >= 34 &&
            x + size - second >= 34
          )
            return [face(second / frame.width, 0.19)];
          return [];
        };
        const faces = runInNewContext(
          geometry + "\ndetectSquare = detect; distantFrame(frame, [first]);",
          { frame, first, detect },
        );
        return { faces, perimeter };
      };
      const { faces, perimeter } = inspect();
      expect(faces).toHaveLength(1);
      expect(perimeter).toHaveLength(6);
      for (const y of [0, 80]) {
        const xs = perimeter
          .filter((r) => r[1] === y)
          .map((r) => r[0])
          .sort((a, b) => a - b);
        expect(xs).toHaveLength(3);
        expect([xs[0], xs[2]]).toEqual([0, 360]);
        const offset = center * frame.width - xs[1];
        expect(Math.min(offset, 280 - offset)).toBeGreaterThanOrEqual(34);
        expect(Math.abs(xs[1] - 180)).toBeLessThanOrEqual(26);
      }
      for (const x of [34, 245, 247, 320, 393, 395, 606])
        expect(inspect(x).faces).toHaveLength(2);
    },
  );

  it("retains the lateral check through both window selection and measurement", () => {
    const seat = { width: 960, height: 540, center: 0.26, resolveSeat: true };
    for (const span of [34, 80]) {
      const { windows, result } = measureSmall({ ...seat, span });
      expect(result).toMatchObject({ kind: "partial", edge: "distant" });
      expect(result).not.toHaveProperty("left");
      expect(result).not.toHaveProperty("eyeLine");
      expect(windows.filter(([size]) => size === 420)).toHaveLength(6);
      expect(windows.filter(([size]) => size === 248)).toHaveLength(1);
      expect(measureSmall({ ...seat, span, copies: 0 }).result.kind).toBe(
        "missing",
      );
      expect(
        measureSmall({ ...seat, span, otherCorner: true }).result.kind,
      ).toBe("multiple");
    }
    expect(
      measureSmall({ ...seat, span: 105, otherCorner: true }).result.kind,
    ).toBe("multiple");
    for (const options of [
      { span: 105 },
      { span: 34, fullCenter: 0.26, center: 0.244, otherCorner: true },
      { span: 34, fullCenter: 0.26, center: 0.244 },
      { span: 34, fullCenter: 0.29, center: 0.301, copies: 0 },
      { span: 80, blankRows: 4 },
    ])
      expect(["missing", "multiple"]).toContain(
        measureSmall({ ...seat, ...options }).result.kind,
      );
  });

  it.each([
    [640, 360, 0.26],
    [360, 640, 0.74],
    [960, 540, 0.29],
    [540, 960, 0.71],
  ])(
    "verifies both eyes and the nose again for a distant reader at %i × %i, x = %f",
    (width, height, center) => {
      const seat = { width, height, center, span: 34 };
      const { result, windows } = measureSmall(seat);
      expect(result).toMatchObject({ kind: "partial", edge: "distant" });
      expect(result.scale).toBeCloseTo(seat.span / width);
      expect(result).not.toHaveProperty("left");
      expect(result).not.toHaveProperty("right");
      expect(result).not.toHaveProperty("eyeLine");
      expect(windows).toHaveLength(1);
      const [size, x, y] = windows[0];
      expect(
        Math.min(x, y, width - x - size, height - y - size),
      ).toBeGreaterThanOrEqual(0);
      for (const failure of [
        { copies: 0 },
        { dx: 8 },
        { point: 133, dy: 5 },
        { point: 362, dx: 5 },
        { blankRows: 4 },
        { eyeContrast: 18 },
        { center: 0.22 },
        { center: 0.78 },
      ])
        expect(measureSmall({ ...seat, ...failure }).result.kind).toBe(
          "missing",
        );
      expect(measureSmall({ ...seat, copies: 2 }).result.kind).toBe("multiple");
    },
  );

  it("recovers a missed side seat without choosing between two readers", () => {
    const frame = { width: 960, height: 540 };
    const geometry = source.slice(
      source.indexOf("const centerX ="),
      source.indexOf("function measure("),
    );
    const face = (x: number, y = 0.49) => ({
      33: { x: x - 17 / frame.width, y },
      263: { x: x + 17 / frame.width, y },
    });
    const seats = [face(0.26), face(0.74)];
    const inspect = (which: number, other?: "lateral" | "corner" | "full") => {
      const detect = (_: unknown, size: number, left: number, top: number) => {
        if (size === 420 && top === 0 && other === "corner")
          return [face(left === 0 ? 0.19 : 0.81, 0.19)];
        if (size === 360 && top === 90 && left !== 300) {
          const side = left < 300 ? 0 : 1;
          if (which === side || other === "lateral") return [seats[side]];
        }
        return [];
      };
      const full = other === "full" ? [face(0.51)] : [];
      return runInNewContext(
        geometry + "\ndetectSquare = detect; distantFrame(frame, full);",
        { frame, detect, full },
      );
    };
    for (const side of [0, 1]) {
      expect(inspect(side)).toEqual([seats[side]]);
      for (const other of ["lateral", "corner", "full"] as const)
        expect(inspect(side, other)).toHaveLength(2);
    }
  });

  it.each([
    [640, 480, 26],
    [480, 640, 26],
    [640, 360, 26],
    [360, 640, 26],
    [640, 480, 40],
    [480, 640, 40],
    [640, 360, 40],
    [360, 640, 40],
  ])(
    "checks the perimeter for another tiny face at %i × %i with a %i px reader",
    (width, height, readerSpan) => {
      const frame = { width, height };
      const span = 26;
      const eyes = (x: number, y: number, size = span) => ({
        33: { x: (x - size / 2) / width, y: y / height },
        263: { x: (x + size / 2) / width, y: y / height },
      });
      const first = eyes(width / 2, height / 2, readerSpan);
      const geometry = source.slice(
        source.indexOf("const centerX ="),
        source.indexOf("function measure("),
      );
      for (const x of [0.18, 0.5, 0.82]) {
        for (const y of [0.18, 0.5, 0.82]) {
          if (x === 0.5 && y === 0.5) continue;
          const second = eyes(x * width, y * height);
          // The full view and wide central window only resolve the reader.
          // The off-axis face needs a tighter window with its outline intact.
          const detect = (
            _: unknown,
            size: number,
            left: number,
            top: number,
          ) => {
            const fits = (cx: number, cy: number) =>
              Math.min(
                cx - left,
                cy - top,
                left + size - cx,
                top + size - cy,
              ) >= span;
            const found = [];
            if (fits(width / 2, height / 2)) found.push(first);
            if (size < 12 * span && fits(x * width, y * height))
              found.push(second);
            return found;
          };
          const faces = runInNewContext(
            geometry + "\ndetectSquare = detect; distantFrame(frame, [first]);",
            { frame, first, detect },
          );
          expect(faces, `second reader at ${x}, ${y}`).toHaveLength(2);
        }
      }
    },
  );

  it.each([
    [640, 480],
    [360, 640],
  ])(
    "confirms a tiny face twice at %i × %i and never measures eyelids",
    (width, height) => {
      const { result, windows } = measureSmall({
        width,
        height,
        point: 152,
        dy: 4,
      });
      expect(result).toMatchObject({ kind: "partial", edge: "distant" });
      expect(result.scale).toBeCloseTo(26 / width);
      expect(result).not.toHaveProperty("left");
      expect(result).not.toHaveProperty("right");
      expect(result).not.toHaveProperty("eyeLine");
      expect(windows).toHaveLength(1);
      const [size, x, y] = windows[0];
      expect(size).toBeLessThan(Math.min(width, height, 360));
      expect(
        Math.min(x, y, width - x - size, height - y - size),
      ).toBeGreaterThanOrEqual(0);
    },
  );

  it("rejects disagreement, covers and multiple faces even at very small scales", () => {
    expect(measureSmall({ copies: 2 }).result).toEqual({ kind: "multiple" });
    for (const invalid of [
      { copies: 0 },
      { dx: 3.5 },
      { point: 10, dy: 6 },
      { point: 33, dx: 2.6 },
      { point: 263, dy: 2.5 },
      { point: 133, dx: -2 },
      { eyeContrast: 18 },
      { eyeWidth: 0.19 },
      { span: 21 },
      { span: 36, eyeWidth: 0.17 },
      { width: 384, height: 288 },
      { width: 960, height: 720 },
    ])
      expect(measureSmall(invalid).result.kind).toBe("missing");
  });

  it("uses no extra crop when the original measurement is already sufficient", () => {
    const { result, windows } = measureSmall({ span: 34 });
    expect(result).toMatchObject({ kind: "partial", edge: "distant" });
    expect(windows).toHaveLength(0);
  });

  it.each([26, 34, 44])(
    "withholds a covered eye line even when the two eye patches have sharp edges (%i px)",
    (span) => {
      expect(measureSmall({ span, blankRows: 3 }).result).toEqual({
        kind: "missing",
        issue: "blocked",
      });
      expect(measureSmall({ span, blankRows: 2 }).result.kind).toBe("partial");
    },
  );

  it("never treats a replayed picture with a new timestamp as another observation", () => {
    const geometry = source.slice(
      source.indexOf("// Run the full field first."),
      source.indexOf("self.onmessage ="),
    );
    const pixels = (a: number, b: number) =>
      new Uint8ClampedArray([a, 128, 128, 255, b, 128, 128, 255]);
    // Different layout and colour, including a change at equal brightness.
    const frames = [
      pixels(120, 136),
      pixels(120, 136),
      pixels(136, 120),
      pixels(136, 121),
    ];
    let detections = 0;
    const results = runInNewContext(
      geometry +
        "\nresolveFrame = () => [{}, {}]; overlappingObstructions = () => false;" +
        "\n[0,400,800,1200].map(time => measure({time}));",
      {
        wideSkip: 0,
        emptyRecoveries: 0,
        detector: {
          detect: () => {
            detections++;
            return { faceLandmarks: [] };
          },
        },
        lightProbe: {
          drawImage() {},
          clearRect() {},
          getImageData: () => ({ data: frames.shift() }),
        },
      },
    );
    expect(results).toEqual([
      { kind: "multiple" },
      { kind: "missing", unchanged: true },
      { kind: "multiple" },
      { kind: "multiple" },
    ]);
    expect(detections).toBe(3);
  });

  it("reports unreadable overlapping candidates as blocked, never as a usable face", () => {
    const geometry = source.slice(
      source.indexOf("// Run the full field first."),
      source.indexOf("self.onmessage ="),
    );
    const frame = { width: 960, height: 540 };
    function eyes(cx: number, span: number, contrast: number) {
      const point = (offset: number) => ({
        x: (cx + span * offset) / frame.width,
        y: 0.5,
        contrast,
      });
      return {
        33: point(-0.5),
        133: point(-0.2),
        362: point(0.2),
        263: point(0.5),
      };
    }
    const classify = (
      gap: number,
      contrast: number,
      band: boolean | "above" = false,
      span = 31,
    ) => {
      const faces = [eyes(480, 43, 0), eyes(480 + gap, span, contrast)];
      const data = Uint8ClampedArray.from({ length: 24 * 18 * 4 }, (_, i) => {
        const row = Math.floor(i / (24 * 4));
        return (band === true && row >= 8 && row <= 10) ||
          (band === "above" && row < 4)
          ? 100
          : Math.floor(i / 4) % 2
            ? 140
            : 100;
      });
      let probeHeight = 0;
      return runInNewContext(
        geometry + "\nresolveFrame = () => faces; measure(frame);",
        {
          frame,
          faces,
          wideSkip: 0,
          emptyRecoveries: 0,
          detector: { detect: () => ({ faceLandmarks: faces }) },
          lightProbe: {
            drawImage(_: unknown, x: number, y: number, w: number, h: number) {
              probeHeight = h;
            },
            clearRect() {},
            getImageData: () => ({
              data:
                band === "above" && probeHeight <= span
                  ? Uint8ClampedArray.from(data, (_, i) =>
                      Math.floor(i / 4) % 2 ? 140 : 100,
                    )
                  : data,
            }),
          },
          eyeContrast: (_: unknown, a: { contrast: number }) => a.contrast,
        },
      );
    };
    expect(classify(15, 0)).toEqual({ kind: "missing", issue: "blocked" });
    expect(classify(15, 90)).toEqual({ kind: "multiple" });
    expect(classify(70, 0)).toEqual({ kind: "multiple" });
    // A second mesh on the sharp boundary of the same covering can
    // appear to have excellent contrast. Both sets of eyes are obscured.
    expect(classify(15, 90, true)).toEqual({
      kind: "missing",
      issue: "blocked",
    });
    expect(classify(70, 90, true)).toEqual({ kind: "multiple" });
    expect(classify(22, 90, "above")).toEqual({
      kind: "missing",
      issue: "blocked",
    });
    expect(classify(70, 90, "above")).toEqual({ kind: "multiple" });
    // A tiny, unreadable mesh can appear at the edge of an obstruction.
    expect(classify(18, 90, false, 21.9)).toEqual({
      kind: "missing",
      issue: "blocked",
    });
    expect(classify(18, 90, false, 23)).toEqual({ kind: "multiple" });
    expect(classify(30, 90, false, 21.9)).toEqual({ kind: "multiple" });
  });

  it("reuses three crop sizes while erasing every frame including detector failures", () => {
    let allocated = 0;
    let erased = 0;
    class Canvas {
      constructor(readonly width: number) {
        allocated++;
      }
      getContext() {
        return {
          canvas: this,
          drawImage() {},
          clearRect() {
            erased++;
          },
        };
      }
    }
    const geometry = source.slice(
      source.indexOf("// Run the full field first."),
      source.indexOf("function measure("),
    );
    let calls = 0;
    const detector = {
      detect() {
        if (++calls === 6) throw new Error("interrupted");
        return { faceLandmarks: [] };
      },
    };
    expect(() =>
      runInNewContext(
        geometry +
          "\nfor (const size of [360, 280, 240, 360, 280, 240]) detectSquare({}, size, 0, 0);",
        { detector, OffscreenCanvas: Canvas },
      ),
    ).toThrow("interrupted");
    expect(erased).toBe(6);
    expect(allocated).toBe(3);
  });
  it("does not combine different small faces inside nine percent of the frame", () => {
    expect(countFaces(0.54, 0.5, 32)).toBe(2);
    expect(countFaces(0.46, 0.58, 32)).toBe(2);
  });
  it("accepts ordinary landmark jitter for the same face", () => {
    expect(countFaces(0.462, 0.505, 35)).toBe(1);
  });
});
