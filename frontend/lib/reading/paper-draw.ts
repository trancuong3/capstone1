import type { PaperPhoto } from "./paper-photo";
import type { PaperLine } from "./paper-lines";
import { wrapPaperLine } from "./paper-lines";

/** Keep every ink column. Reflow the original pixels only across whitespace,
 * left to right, with the same scale across each part. Never reconstruct text. */
export function paintPaperLine(
  target: HTMLCanvasElement,
  photo: PaperPhoto,
  line: PaperLine,
  manual: boolean,
  large: boolean,
) {
  const { page, layout, source } = photo;
  const { scale } = source;
  const parts = manual
    ? [{ left: 0, right: page.width }]
    : wrapPaperLine(line, large ? 8 : 13);
  const naturalWidth = Math.max(
    ...parts.map((part) => (part.right - part.left) * scale),
  );
  const naturalHeight = (line.bottom - line.top) * scale;
  const factor = Math.min(
    1,
    2048 / naturalWidth,
    1600 / (parts.length * naturalHeight),
  );
  const w = Math.max(1, Math.round(naturalWidth * factor));
  const h = Math.max(1, Math.round(naturalHeight * factor));
  const gap = Math.max(2, Math.round(h * 0.055));
  target.width = w;
  target.height = h * parts.length + gap * (parts.length - 1);
  const ctx = target.getContext("2d", { alpha: false });
  if (!ctx) return;
  ctx.fillStyle = "#fffef8";
  ctx.fillRect(0, 0, target.width, target.height);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const width = (part.right - part.left) * scale;
    const dw = Math.max(1, Math.round((w * width) / naturalWidth));
    // Match the transform of the overview in its own pixel space. Clip
    // before drawing, so no other row can spill into a wrapped segment.
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, i * (h + gap), dw, h);
    ctx.clip();
    ctx.translate(0, i * (h + gap));
    ctx.scale(dw / (part.right - part.left), h / (line.bottom - line.top));
    ctx.translate(page.width / 2 - part.left, page.height / 2 - line.top);
    ctx.rotate(layout?.angle ?? 0);
    ctx.drawImage(
      source.bitmap,
      -source.width / 2,
      -source.height / 2,
      source.width,
      source.height,
    );
    ctx.restore();
  }
  // Keep short lines at a comfortable size instead of filling a whole monitor.
  target.style.maxWidth = manual
    ? "none"
    : Math.ceil(((large ? 42 : 31) * naturalWidth) / (line.inkHeight * scale)) +
      "px";
  target.style.width = manual ? (large ? "240%" : "140%") : "100%";
}

export function paintPage(target: HTMLCanvasElement, page: HTMLCanvasElement) {
  const factor = Math.min(1, 1000 / Math.max(page.width, page.height));
  target.width = Math.max(1, Math.round(page.width * factor));
  target.height = Math.max(1, Math.round(page.height * factor));
  target
    .getContext("2d", { alpha: false })
    ?.drawImage(page, 0, 0, target.width, target.height);
}
