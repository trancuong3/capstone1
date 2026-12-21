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
  span = 26,
  copies = 1,
  dx = 0,
  dy = 0,
  point = 1,
  eyeContrast = 60,
  eyeWidth = 0.27,
  blankRows = 0,
} = {}) {
  const frame = { width, height };
  const mark = (x: number, y: number) => ({
    x: 0.5 + (x * span) / width,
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
      "\nresolveFrame = () => [first]; detectSquare = crop; measure(frame);",
    {
      frame,
      first,
      crop: (_: unknown, ...rect: number[]) => {
        windows.push(rect);
        return Array.from({ length: copies }, () => second);
      },
      detector: { detect: () => ({ faceLandmarks: [first] }) },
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
    const classify = (gap: number, contrast: number, band = false) => {
      const faces = [eyes(480, 43, 0), eyes(480 + gap, 31, contrast)];
      const data = Uint8ClampedArray.from({ length: 24 * 18 * 4 }, (_, i) => {
        const row = Math.floor(i / (24 * 4));
        return band && row >= 8 && row <= 10
          ? 100
          : Math.floor(i / 4) % 2
            ? 140
            : 100;
      });
      return runInNewContext(
        geometry + "\nresolveFrame = () => faces; measure(frame);",
        {
          frame,
          faces,
          wideSkip: 0,
          emptyRecoveries: 0,
          detector: { detect: () => ({ faceLandmarks: faces }) },
          lightProbe: {
            drawImage() {},
            clearRect() {},
            getImageData: () => ({ data }),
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
