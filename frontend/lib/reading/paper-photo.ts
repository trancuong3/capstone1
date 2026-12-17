import type { PaperLayout, PaperLine } from "./paper-lines";
import { paperDimensions } from "./paper-dimensions";
import { readJpegExifOrientation } from "./scan-image-preprocess";

export interface PaperPhoto {
  page: HTMLCanvasElement;
  layout: PaperLayout | null;
  margins?: Uint8Array;
  source: {
    bitmap: ImageBitmap | HTMLCanvasElement;
    width: number;
    height: number;
    scale: number;
  };
  dispose: () => void;
}

const makeCanvas = (width: number, height: number) => {
  const el = document.createElement("canvas");
  el.width = width;
  el.height = height;
  return el;
};

function newProcessor() {
  return new Worker(new URL("./paper-lines.worker.ts", import.meta.url), {
    type: "module",
    name: "paper-lines",
  });
}

/** One worker per open reader. While the native chooser is open, only the
 * static processing code is loaded. No photo or device access here. */
export function preparePaperLines() {
  let prepared: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const take = () => {
    const worker = prepared;
    prepared = undefined;
    if (worker) worker.onerror = null;
    clearTimeout(timer);
    return worker;
  };
  function discard() {
    take()?.terminate();
  }
  try {
    if (typeof Worker !== "undefined" && navigator.onLine !== false) {
      prepared = newProcessor();
      prepared.onerror = (event) => {
        event.preventDefault();
        discard();
      };
      timer = setTimeout(discard, 12_000);
    }
  } catch {
    discard();
  }
  return { take, discard };
}

export type PaperPreparation = ReturnType<typeof preparePaperLines>;

function analyze(
  image: ImageData,
  signal: AbortSignal,
  takeWorker?: () => Worker | undefined,
): Promise<PaperLayout | null> {
  return new Promise((resolve) => {
    if (signal.aborted || typeof Worker === "undefined") return resolve(null);
    let worker: Worker | undefined;
    // The preview already has enough detail for the free guide. Do not hold it for a slow worker.
    const timer = setTimeout(() => finish(null), 1800);
    function abort() {
      finish(null);
    }
    function finish(value: PaperLayout | null) {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      worker?.terminate();
      resolve(value);
    }
    signal.addEventListener("abort", abort, { once: true });
    try {
      worker = takeWorker?.();
      // A page already open offline can still show the free guide right away.
      if (!worker && navigator.onLine === false) return finish(null);
      worker ??= newProcessor();
      worker.onmessage = (e: MessageEvent<{ layout: PaperLayout | null }>) =>
        finish(e.data.layout);
      worker.onmessageerror = abort;
      worker.onerror = (event) => {
        event.preventDefault();
        abort();
      };
      worker.postMessage(image, [image.data.buffer]);
    } catch {
      finish(null);
    }
  });
}

// A file provider or decoder may outlive the modal. Settle the UI even
// when the underlying browser API cannot be cancelled, then release late pixels.
function readPart<T>(
  task: Promise<T>,
  signal: AbortSignal,
  onLate?: (value: T) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let finished = false;
    const timeout = setTimeout(
      () => fail(new DOMException("Photo unavailable", "TimeoutError")),
      8000,
    );
    const abort = () => fail(signal.reason);
    const cleanup = () => {
      finished = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
    };
    function fail(error: unknown) {
      if (finished) return;
      cleanup();
      reject(error);
    }
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    task.then((value) => {
      if (finished) return onLate?.(value);
      cleanup();
      resolve(value);
    }, fail);
  });
}

/** Keep all pixels in memory in the current view. No object URL, storage or upload. */
export async function openPaperPhoto(
  file: File,
  signal: AbortSignal,
  onPreview: (preview: HTMLCanvasElement) => void,
  takeWorker?: () => Worker | undefined,
): Promise<PaperPhoto> {
  signal.throwIfAborted();
  if (
    !file.size ||
    file.size > 32 * 1024 * 1024 ||
    typeof createImageBitmap !== "function"
  )
    throw new Error("Cannot read photo");
  const bytes = await readPart(file.slice(0, 512 * 1024).arrayBuffer(), signal);
  const header = paperDimensions(bytes);
  signal.throwIfAborted();
  if (!header) throw new Error("Invalid dimensions");
  const max = Math.max(header.width, header.height);
  // Limit the raster used in the reading view. Let the decoder apply EXIF.
  const options: ImageBitmapOptions = { imageOrientation: "from-image" };
  if (max > 2048) {
    const swap = readJpegExifOrientation(bytes) >= 5;
    if (header.width >= header.height !== swap) options.resizeWidth = 2048;
    else options.resizeHeight = 2048;
    options.resizeQuality = "high";
  }
  const bitmap = await readPart(
    createImageBitmap(file, options),
    signal,
    (late) => late.close(),
  );
  let source: ImageBitmap | HTMLCanvasElement = bitmap;
  function closeSource() {
    if ("close" in source) source.close();
    else source.width = source.height = 0;
  }
  let working: HTMLCanvasElement | undefined;
  let upright: HTMLCanvasElement | undefined;
  let transferred = false;
  try {
    signal.throwIfAborted();
    const longest = Math.max(bitmap.width, bitmap.height);
    if (
      !bitmap.width ||
      !bitmap.height ||
      bitmap.width * bitmap.height > 50_000_000
    )
      throw new Error("Unexpected image");
    // Older decoders may ignore resize options. Never retain their original
    // full-size raster for the whole reading session.
    if (longest > 2048) {
      const ratio = 2048 / longest;
      const reduced = makeCanvas(
        Math.max(1, Math.round(bitmap.width * ratio)),
        Math.max(1, Math.round(bitmap.height * ratio)),
      );
      const small = reduced.getContext("2d");
      if (!small) throw new Error("Cannot scale photo");
      small.drawImage(bitmap, 0, 0, reduced.width, reduced.height);
      source = reduced;
      bitmap.close();
    }
    const { width: w, height: h } = source;
    const factor = Math.min(1, 1024 / Math.max(w, h));
    const W = Math.round(w * factor),
      H = Math.round(h * factor);
    working = makeCanvas(W, H);
    const ctx = working.getContext("2d", {
      alpha: false,
      willReadFrequently: true,
    });
    if (!ctx) throw new Error("No drawing surface");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, W, H);
    ctx.drawImage(source, 0, 0, W, H);
    onPreview(working);
    const layout = await analyze(
      ctx.getImageData(0, 0, W, H),
      signal,
      takeWorker,
    );
    signal.throwIfAborted();
    const width = layout?.width ?? W;
    const height = layout?.height ?? H;
    // Only the small page map needs a fully upright raster. For the enlarged
    // strip, keep the decoded bitmap and sample just the requested line.
    const page = layout?.angle ? makeCanvas(width, height) : working;
    if (page !== working) {
      upright = page;
      const out = page.getContext("2d", {
        alpha: false,
        willReadFrequently: true,
      });
      if (!out) throw new Error("Cannot show page");
      out.fillStyle = "#fff";
      out.fillRect(0, 0, width, height);
      out.translate(width / 2, height / 2);
      out.rotate(layout!.angle);
      out.drawImage(working, -W / 2, -H / 2);
    }
    const margins = measureMargins(page);
    if (page === working) working = undefined;
    upright = undefined;
    transferred = true;
    let disposed = false;
    return {
      page,
      layout,
      margins,
      source: {
        bitmap: source,
        width: W,
        height: H,
        scale: Math.min(2, 1 / factor),
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        closeSource();
        margins?.fill(0);
        page.width = page.height = 0;
      },
    };
  } finally {
    if (!transferred) closeSource();
    if (working) working.width = working.height = 0;
    if (upright) upright.width = upright.height = 0;
  }
}

/**
 * The freely positioned guide promises only a window, no guessed reading
 * order. Widen a cut towards a nearby quiet band when the margin crosses ink.
 * Keep only row flags, not a second copy of the page.
 */
export function paperInkRows({
  width,
  height,
  data,
}: Pick<ImageData, "width" | "height" | "data">) {
  const busy = new Uint8Array(height);
  for (let y = 0; y < height; y++) {
    let before = 0,
      edges = 0,
      prev = 0;
    for (let x = 0, i = y * width * 4; x < width; x++, i += 4) {
      const current = (data[i] + 2 * data[i + 1] + data[i + 2]) >> 2;
      if (
        x >= 2 &&
        Math.max(Math.abs(current - prev), Math.abs(current - before)) >= 32 &&
        ++edges >= 3
      ) {
        busy[y] = 1;
        break;
      }
      before = prev;
      prev = current;
    }
  }
  return busy;
}

function measureMargins(page: HTMLCanvasElement) {
  const factor = Math.min(1, 448 / page.width, 800 / page.height);
  const w = Math.max(1, Math.round(page.width * factor)),
    h = Math.max(1, Math.round(page.height * factor));
  const sample = makeCanvas(w, h);
  try {
    const ctx = sample.getContext("2d", {
      alpha: false,
      willReadFrequently: true,
    });
    if (!ctx) return;
    ctx.drawImage(page, 0, 0, w, h);
    return paperInkRows(ctx.getImageData(0, 0, w, h));
  } catch {
    // A failed optional measurement must not prevent reading.
    return;
  } finally {
    sample.width = sample.height = 0;
  }
}

function extendToGap(
  edge: number,
  direction: -1 | 1,
  h: number,
  busy: Uint8Array,
) {
  const count = busy.length,
    scale = count / h;
  const start =
    direction === 1 ? Math.ceil(edge * scale) : Math.floor(edge * scale);
  const margin = Math.max(2, Math.ceil(count * 0.005));
  const limit = Math.ceil(count * 0.053);
  let quiet = 0,
    changed = false;
  for (let d = 0; d <= limit; d++) {
    const row = start + d * direction;
    if (row < 0 || row >= count) return direction === 1 ? h : 0;
    if (busy[row]) {
      quiet = 0;
      changed = true;
    } else if (++quiet >= margin) {
      if (!changed) return edge;
      return direction === 1
        ? Math.min(h, Math.ceil((row + 1) / scale))
        : Math.max(0, Math.floor(row / scale));
    }
  }
  // A drawing or a slanted, uninterrupted block offers no reliable edge.
  return edge;
}

export function manualStrip(
  y: number,
  w: number,
  h: number,
  busy?: Uint8Array,
): PaperLine {
  const height = Math.max(1, Math.min(h, Math.round(h * 0.105)));
  const initial = Math.min(
    h - height,
    Math.max(0, Math.round(y * h - height / 2)),
  );
  const top = busy?.length ? extendToGap(initial, -1, h, busy) : initial;
  const bottom = busy?.length
    ? extendToGap(initial + height, 1, h, busy)
    : initial + height;
  return {
    left: 0,
    right: w,
    top,
    bottom,
    inkHeight: bottom - top,
    gapCenters: [],
  };
}
