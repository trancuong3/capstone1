import { describe, it, expect } from "vitest";
import { paperDimensions } from "@/lib/reading/paper-dimensions";
import { findPaperLines, wrapPaperLine } from "@/lib/reading/paper-lines";
import { manualStrip, paperInkRows } from "@/lib/reading/paper-photo";

function png(width = 1200, height = 1800) {
  const bytes = new ArrayBuffer(33),
    v = new DataView(bytes);
  [0x89504e47, 0x0d0a1a0a, 13, 0x49484452, width, height].forEach((n, i) =>
    v.setUint32(i * 4, n),
  );
  return bytes;
}

function jpeg(marker = 0xc0) {
  // APP metadata before an 8-bit RGB frame.
  return Uint8Array.from([
    255,
    216,
    255,
    224,
    0,
    4,
    1,
    2,
    255,
    255,
    marker,
    0,
    17,
    8,
    7,
    8,
    4,
    176,
    3,
    1,
    17,
    0,
    2,
    17,
    0,
    3,
    17,
    0,
    255,
    218,
  ]).buffer;
}
function webp(format: "VP8X" | "VP8 " | "VP8L") {
  const bytes = new ArrayBuffer(30);
  const v = new DataView(bytes);
  Array.from("RIFF    WEBP" + format).forEach((c, i) =>
    v.setUint8(i, c.charCodeAt(0)),
  );
  v.setUint32(4, 22, true);
  v.setUint32(16, 10, true);
  switch (format) {
    case "VP8X":
      v.setUint32(24, 1199, true);
      v.setUint16(27, 1799, true);
      break;
    case "VP8 ":
      v.setUint32(22, 0x9d012a00);
      v.setUint16(26, 1200, true);
      v.setUint16(28, 1800, true);
      break;
    case "VP8L":
      v.setUint8(20, 0x2f);
      v.setUint32(21, 1199 | (1799 << 14), true);
  }
  return bytes;
}
describe("Bounded paper photo headers", () => {
  it("accepts supported raster formats without trusting a file name or MIME", () => {
    for (const file of [
      png(),
      jpeg(),
      jpeg(0xc1),
      jpeg(0xc2),
      webp("VP8 "),
      webp("VP8L"),
      webp("VP8X"),
    ]) {
      expect(paperDimensions(file)).toEqual({ width: 1200, height: 1800 });
      for (let i = 0; i < file.byteLength; i++)
        expect(() => paperDimensions(file.slice(0, i))).not.toThrow();
    }
  });
  it("declines impossible sizes and incomplete or animated data before decode", () => {
    const animated = webp("VP8X");
    new DataView(animated).setUint8(20, 2);
    const wrong = jpeg();
    new DataView(wrong).setUint16(4, 65535);
    const frame = jpeg();
    new DataView(frame).setUint8(18, 9);
    const signature = webp("VP8 ");
    new DataView(signature).setUint8(23, 0);
    for (const file of [
      png(0),
      png(10001, 5000),
      png(110, 12001),
      png(63),
      png(0xffffffff),
      jpeg(0xda),
      new ArrayBuffer(0),
      new ArrayBuffer(200),
      wrong,
      frame,
      signature,
      animated,
    ]) {
      expect(paperDimensions(file)).toBeNull();
    }
    expect(paperDimensions(png(10000, 5000))).toEqual({
      width: 10000,
      height: 5000,
    });
  });
});

describe("Reading from the original pixels", () => {
  it("does not propose a reading order with no usable text", () => {
    for (const [width, height, length] of [
      [-1, 100, 0],
      [NaN, 580, 0],
      [1700, 400, 0],
      [200, 200, 1],
      [500, 500, 1000000],
    ]) {
      expect(
        findPaperLines({ width, height, data: new Uint8ClampedArray(length) }),
      ).toBeNull();
    }
  });
  it("never loses or duplicates a horizontal pixel when zooming or reflowing", () => {
    for (const ratio of [8, 13, Number.NaN, Infinity, -1, 99]) {
      for (const gaps of [
        [],
        [60],
        [90, 220, 345, 485],
        [100, 101, 160, 259, 345, 480, 510],
      ]) {
        const parts = wrapPaperLine(
          {
            top: 11,
            bottom: 52,
            left: 12,
            right: 530,
            inkHeight: 25,
            gapCenters: gaps,
          },
          ratio,
        );
        expect(parts.length).toBeLessThanOrEqual(6);
        let edge = 12;
        for (const part of parts) {
          expect(part.left).toBe(edge);
          expect(part.right).toBeGreaterThan(part.left);
          if (edge !== 12) expect(gaps).toContain(edge);
          edge = part.right;
        }
        expect(edge).toBe(530);
      }
    }
  });
  it("keeps the first and last marks reachable through overlapping manual strips", () => {
    for (const height of [65, 220, 877, 1346, 2048]) {
      const first = manualStrip(-0.1, 500, height);
      expect(first.top).toBe(0);
      expect(manualStrip(1.1, 500, height).bottom).toBe(height);
      let strip = first;
      for (let i = 0; i < 25 && strip.bottom < height; i++) {
        const next = manualStrip(
          ((strip.top + strip.bottom) / 2 + strip.inkHeight * 0.7) / height,
          500,
          height,
        );
        expect(next.top).toBeLessThan(strip.bottom);
        expect(next.bottom).toBeGreaterThan(strip.bottom);
        strip = next;
      }
      expect(strip.bottom).toBe(height);
    }
  });
});

describe("Context around a manually selected column", () => {
  it("adds enough room for accents and descenders at both boundaries", () => {
    const data = new Uint8ClampedArray(200 * 500 * 4).fill(255);
    for (const y of [
      221, 222, 223, 224, 225, 226, 274, 275, 276, 277, 278, 279, 280,
    ]) {
      for (const x of [30, 40, 50, 154, 155, 156, 165, 166, 167, 172, 175])
        data.fill(10, 4 * (200 * y + x), 4 * (200 * y + x) + 3);
    }
    const ink = paperInkRows({ width: 200, height: 500, data });
    const strip = manualStrip(0.5, 200, 500, ink);
    expect(strip.top).toBeLessThan(221);
    expect(strip.bottom).toBeGreaterThan(281);
    expect(strip).toMatchObject({ left: 0, right: 200 });
  });
  it("does not chase texture and never loses the chosen point, even on small photos", () => {
    for (const height of [64, 293, 800, 2012]) {
      const rows = new Uint8Array(Math.min(height, 800));
      for (let i = 0; i < rows.length; i++) rows[i] = Number(i % 57 < 21);
      const rough = new Uint8Array(rows.length).fill(1);
      expect(manualStrip(0.5, 500, height, rough)).toEqual(
        manualStrip(0.5, 500, height),
      );
      for (let i = 0; i <= 100; i++) {
        const initial = manualStrip(i / 100, 500, height);
        const expanded = manualStrip(i / 100, 500, height, rows);
        expect(expanded.top).toBeLessThanOrEqual(initial.top);
        expect(expanded.bottom).toBeGreaterThanOrEqual(initial.bottom);
        expect(expanded.top).toBeGreaterThanOrEqual(0);
        expect(expanded.bottom).toBeLessThanOrEqual(height);
      }
      for (const direction of [1, -1]) {
        let y = direction > 0 ? 0 : 1;
        for (let step = 0; step < 25; step++) {
          const s = manualStrip(y, 500, height, rows);
          if (direction === 1 ? s.bottom === height : s.top === 0) break;
          const next =
            ((s.top + s.bottom) / 2 + direction * s.inkHeight * 0.7) / height;
          const after = manualStrip(next, 500, height, rows);
          expect(
            direction === 1 ? after.top < s.bottom : after.bottom > s.top,
          ).toBe(true);
          expect(
            direction === 1 ? after.bottom > s.bottom : after.top < s.top,
          ).toBe(true);
          y = next;
        }
        const end = manualStrip(y, 500, height, rows);
        expect(direction > 0 ? end.bottom : end.top).toBe(
          direction > 0 ? height : 0,
        );
      }
    }
  });
});
