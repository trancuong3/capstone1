import { createInterface } from "node:readline";
import {
  findPaperLines,
  wrapPaperLine,
} from "../../lib/reading/paper-lines.ts";
// The Python generator sends only rendered type, never user documents.
// Check both real wrap ratios against available reference boxes.
// Bounds have a 2 px tolerance for rotation, word breaks a 1 px inset.
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  const { width, height, pixels, rows, bounds } = JSON.parse(line);
  const layout = findPaperLines({
    width,
    height,
    data: new Uint8ClampedArray(Buffer.from(pixels, "base64")),
  });
  const counts = { pages: 1, rows };
  if (!layout) counts.declined = 1;
  else if (layout.lines.length !== rows) counts.wrong = 1;
  else {
    counts.matched = 1;
    if (bounds.length === rows) {
      counts.measured = 1;
      const c = Math.cos(layout.angle),
        s = Math.sin(layout.angle);
      for (const [index, region] of layout.lines.entries()) {
        const parts = [8, 13].flatMap((ratio) =>
          wrapPaperLine(region, ratio).slice(1),
        );
        for (const [l, t, r, b] of bounds[index]) {
          const rect = [l, r].flatMap((x) =>
            [t, b].map((y) => [
              (x - width / 2) * c - (y - height / 2) * s + layout.width / 2,
              (x - width / 2) * s + (y - height / 2) * c + layout.height / 2,
            ]),
          );
          counts.words = (counts.words ?? 0) + 1;
          if (
            rect.some(
              ([x, y]) =>
                x < region.left - 2 ||
                x > region.right + 2 ||
                y < region.top - 2 ||
                y > region.bottom + 2,
            )
          )
            counts.clipped = (counts.clipped ?? 0) + 1;
          const xs = rect.map(([x]) => x);
          if (
            parts.some(
              (p) =>
                p.left > Math.min(...xs) + 1 && p.left < Math.max(...xs) - 1,
            )
          )
            counts.split = (counts.split ?? 0) + 1;
        }
      }
    }
  }
  console.log(JSON.stringify(counts));
}
