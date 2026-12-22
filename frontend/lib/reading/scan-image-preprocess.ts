/**
 * Client-side mobile camera photo pre-processing for ViRead OCR & page scanning.
 *
 * Keeps the backend OCR pipeline (PaddleOCR + VietOCR + Tesseract `vie`) 100% unchanged
 * while ensuring phone camera captures (12-48 MP, EXIF-rotated portrait photos) are:
 * 1. Normalized to upright orientation (EXIF Orientation 1..8 -> upright pixels)
 * 2. Downscaled cleanly when exceeding `maxLongEdge` (default 2048px) so uploads stay well
 *    under the 12 MB limit and complete fast over mobile Wi-Fi/4G while preserving sharp
 *    Vietnamese diacritics (`ấ, ể, ữ, ặ, đ`) at high JPEG quality (0.90).
 * 3. Passed through untouched for multipage/document formats (PDF, DOCX, BMP, TIFF) or
 *    compact upright images without removable camera metadata.
 */

const DEFAULT_MAX_LONG_EDGE = 2048;
const DEFAULT_JPEG_QUALITY = 0.9;
const DEFAULT_MAX_PASSTHROUGH_BYTES = 2_200_000;
const BACKGROUND_PIXELS = 2_000_000;

const RASTER_PHOTO_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/pjpeg",
  "image/png",
  "image/x-png",
  "image/webp",
]);

export interface PreprocessScanImageOptions {
  readonly maxLongEdge?: number;
  readonly jpegQuality?: number;
  readonly maxPassThroughBytes?: number;
  readonly signal?: AbortSignal;
}

export interface PreprocessScanImageResult {
  readonly file: File;
  readonly wasTransformed: boolean;
  readonly exifOrientation: number;
  readonly width: number;
  readonly height: number;
}

export interface OcrTargetDimensions {
  readonly width: number;
  readonly height: number;
  readonly swappedAxes: boolean;
  readonly scaled: boolean;
}

function isOptimizableRasterPhoto(file: File): boolean {
  const mime = (file.type || "").toLowerCase();
  if (RASTER_PHOTO_MIMES.has(mime)) return true;
  if (mime && mime !== "application/octet-stream" && !mime.startsWith("image/"))
    return false;
  const lower = file.name.toLowerCase();
  return (
    lower.endsWith(".jpg") ||
    lower.endsWith(".jpeg") ||
    lower.endsWith(".png") ||
    lower.endsWith(".webp")
  );
}

interface JpegHeader {
  orientation: number;
  width: number;
  height: number;
  metadata: [number, number][];
  complete: boolean;
}

// IFD0 only. A malformed EXIF offset must never read the following JPEG segment.
function orientationInExif(
  view: DataView,
  start: number,
  end: number,
): number | null {
  if (start + 8 > end) return null;
  const order = view.getUint16(start);
  if (order !== 0x4949 && order !== 0x4d4d) return null;
  const little = order === 0x4949;
  if (view.getUint16(start + 2, little) !== 42) return null;
  const ifd = start + view.getUint32(start + 4, little);
  if (ifd < start + 8 || ifd + 2 > end) return null;
  const entries = view.getUint16(ifd, little);
  if (ifd + 2 + entries * 12 > end) return null;
  for (let i = 0; i < entries; i++) {
    const tag = ifd + 2 + 12 * i;
    if (view.getUint16(tag, little) !== 0x0112) continue;
    if (
      view.getUint16(tag + 2, little) !== 3 ||
      view.getUint32(tag + 4, little) !== 1
    )
      return null;
    const value = view.getUint16(tag + 8, little);
    return value >= 1 && value <= 8 ? value : null;
  }
  return 1;
}

// A screenshot can be tiny on disk but require a large canvas. This hint
// only schedules work. The decoder still determines the real dimensions,
// orientation and output, and the server checks every submitted page.
function isLargeScreenshot(buffer: ArrayBuffer): boolean {
  const view = new DataView(buffer);
  if (view.byteLength < 24) return false;
  const tag = (at: number) =>
    String.fromCharCode(...new Uint8Array(buffer, at, 4));
  if (
    view.getUint32(0) === 0x89504e47 &&
    view.getUint32(4) === 0x0d0a1a0a &&
    view.getUint32(8) === 13 &&
    tag(12) === "IHDR"
  )
    return view.getUint32(16) * view.getUint32(20) >= BACKGROUND_PIXELS;
  if (tag(0) !== "RIFF" || tag(8) !== "WEBP") return false;
  const kind = tag(12);
  if (kind === "VP8L" && view.byteLength >= 25 && view.getUint8(20) === 0x2f) {
    const bits = view.getUint32(21, true);
    return (
      ((bits & 0x3fff) + 1) * (((bits >>> 14) & 0x3fff) + 1) >=
      BACKGROUND_PIXELS
    );
  }
  if (view.byteLength < 30) return false;
  if (kind === "VP8X") {
    const dimension = (at: number) =>
      1 + view.getUint16(at, true) + (view.getUint8(at + 2) << 16);
    return dimension(24) * dimension(27) >= BACKGROUND_PIXELS;
  }
  if (kind === "VP8 " && (view.getUint32(22) & 0xffffff) === 0x9d012a)
    return (
      (view.getUint16(26, true) & 0x3fff) *
        (view.getUint16(28, true) & 0x3fff) >=
      BACKGROUND_PIXELS
    );
  return false;
}

/** Inspect only bounded JPEG metadata. Trust dimensions for the no-decode path
 * after a single supported frame header and the start of the first scan. */
function inspectJpeg(buffer: ArrayBuffer): JpegHeader | null {
  const view = new DataView(buffer);
  if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return null;
  const info: JpegHeader = {
    orientation: 1,
    width: 0,
    height: 0,
    metadata: [],
    complete: false,
  };
  let offset = 2,
    hasExif = false;
  while (offset + 2 <= view.byteLength) {
    if (view.getUint8(offset) !== 0xff) break;
    while (offset + 1 < view.byteLength && view.getUint8(offset + 1) === 0xff)
      offset++;
    if (offset + 2 > view.byteLength) break;
    const marker = view.getUint16(offset);
    const start = offset;
    offset += 2;
    if (marker === 0xffd9) {
      info.complete = true;
      info.width = info.height = 0;
      return info;
    }
    if (offset + 2 > view.byteLength) break;
    const length = view.getUint16(offset);
    const end = offset + length;
    if (length < 2 || end > view.byteLength) break;
    if (marker === 0xffda) {
      if (length >= 8 && length === 6 + 2 * view.getUint8(offset + 2))
        info.complete = true;
      return info;
    }
    if (marker === 0xffe1 || marker === 0xffed || marker === 0xfffe) {
      if (info.metadata.length >= 128) break;
      if (
        marker === 0xffe1 &&
        length >= 8 &&
        view.getUint32(offset + 2) === 0x45786966 &&
        view.getUint16(offset + 6) === 0
      ) {
        const value = orientationInExif(view, offset + 8, end);
        if (value === null || hasExif) break;
        info.orientation = value;
        hasExif = true;
      }
      // APP1 (EXIF/XMP), APP13 (IPTC), and comments may contain private data.
      // Keep ICC profiles and image coding tables intact.
      info.metadata.push([start, end]);
    }
    if (marker === 0xffc0 || marker === 0xffc1 || marker === 0xffc2) {
      if (
        info.width ||
        length < 11 ||
        length !== 8 + 3 * view.getUint8(offset + 7)
      )
        break;
      info.height = view.getUint16(offset + 3);
      info.width = view.getUint16(offset + 5);
      if (!info.height || !info.width) break;
    }
    offset = end;
  }
  return info;
}

export function readJpegExifOrientation(buffer: ArrayBuffer): number {
  return inspectJpeg(buffer)?.orientation ?? 1;
}

function withoutJpegMetadata(file: File, header: JpegHeader): File {
  if (!header.metadata.length) return file;
  const parts: Blob[] = [];
  let start = 0;
  for (const [from, to] of header.metadata) {
    if (start < from) parts.push(file.slice(start, from));
    start = to;
  }
  parts.push(file.slice(start));
  return new File(parts, file.name, {
    type: "image/jpeg",
    lastModified: file.lastModified,
  });
}

export function computeOcrOptimalDimensions(
  rawWidth: number,
  rawHeight: number,
  exifOrientation: number,
  maxLongEdge = DEFAULT_MAX_LONG_EDGE,
): OcrTargetDimensions {
  const safeW = Math.max(1, Math.round(rawWidth));
  const safeH = Math.max(1, Math.round(rawHeight));
  const swappedAxes = exifOrientation >= 5 && exifOrientation <= 8;
  const uprightW = swappedAxes ? safeH : safeW;
  const uprightH = swappedAxes ? safeW : safeH;

  const longEdge = Math.max(uprightW, uprightH);
  if (longEdge <= maxLongEdge) {
    return {
      width: uprightW,
      height: uprightH,
      swappedAxes,
      scaled: false,
    };
  }

  const ratio = maxLongEdge / longEdge;
  return {
    width: Math.max(1, Math.round(uprightW * ratio)),
    height: Math.max(1, Math.round(uprightH * ratio)),
    swappedAxes,
    scaled: true,
  };
}

function applyExifCanvasTransform(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  orientation: number,
  outWidth: number,
  outHeight: number,
): void {
  switch (orientation) {
    case 2:
      ctx.transform(-1, 0, 0, 1, outWidth, 0);
      break;
    case 3:
      ctx.transform(-1, 0, 0, -1, outWidth, outHeight);
      break;
    case 4:
      ctx.transform(1, 0, 0, -1, 0, outHeight);
      break;
    case 5:
      ctx.transform(0, 1, 1, 0, 0, 0);
      break;
    case 6:
      ctx.transform(0, 1, -1, 0, outWidth, 0);
      break;
    case 7:
      ctx.transform(0, -1, -1, 0, outWidth, outHeight);
      break;
    case 8:
      ctx.transform(0, -1, 1, 0, 0, outHeight);
      break;
    default:
      break;
  }
}

function normalizeOutputJpegName(originalName: string): string {
  const trimmed = (originalName || "page-scan").trim();
  const base = trimmed.replace(/\.(jpe?g|png|webp)$/iu, "");
  return `${base || "page-scan"}.jpg`;
}

export class ScanImagePreparationError extends Error {
  constructor() {
    super("Could not safely prepare this photo.");
    this.name = "ScanImagePreparationError";
  }
}

// Do not let an ordinary worker/decoder fallback flatten a multi-frame or
// transparent source. The server can inspect only the bytes actually sent.
export class UnsafeScanSourceError extends ScanImagePreparationError {}

async function assertStaticScreenshot(
  file: File,
  prefix: ArrayBuffer | undefined,
  signal?: AbortSignal,
) {
  if (!prefix || prefix.byteLength < 25) throw new UnsafeScanSourceError();
  const view = new DataView(prefix);
  const tag = (at: number) =>
    String.fromCharCode(...new Uint8Array(prefix, at, 4));
  const png =
    view.getUint32(0) === 0x89504e47 &&
    view.getUint32(4) === 0x0d0a1a0a &&
    view.getUint32(8) === 13 &&
    tag(12) === "IHDR";
  // Canvas can turn alpha 65534/65535 into 255/255. A color key must
  // also be compared at its original depth, before any browser conversion.
  const highDepth = png && view.getUint8(24) === 16;
  if (
    highDepth &&
    (prefix.byteLength < 26 || [4, 6].includes(view.getUint8(25)))
  )
    throw new UnsafeScanSourceError();
  if (!png) {
    if (tag(0) !== "RIFF" || tag(8) !== "WEBP")
      throw new UnsafeScanSourceError();
    const kind = tag(12);
    if (kind === "VP8 " || kind === "VP8L") return;
    if (
      kind !== "VP8X" ||
      view.getUint32(16, true) !== 10 ||
      view.getUint8(20) & 2
    )
      throw new UnsafeScanSourceError();
  }
  // APNG acTL precedes IDAT. An ICC profile can extend past the prefix.
  // Skip metadata by length and read only the next eight-byte chunk header.
  let offset = png ? 33 : 30;
  let extraReads = 0;
  for (let count = 0; count < 256 && offset + 8 <= file.size; count++) {
    let header: DataView;
    if (offset + 8 <= prefix.byteLength) {
      header = new DataView(prefix, offset, 8);
    } else {
      if (++extraReads > 32) break;
      const bytes = await file.slice(offset, offset + 8).arrayBuffer();
      checkCancelled(signal);
      if (bytes.byteLength !== 8) break;
      header = new DataView(bytes);
    }
    const chunk = String.fromCharCode(
      ...new Uint8Array(header.buffer, header.byteOffset + (png ? 4 : 0), 4),
    );
    if (png) {
      if (chunk === "IDAT") return;
      if (highDepth && chunk === "tRNS") break;
      if (chunk === "acTL" || chunk === "fcTL" || chunk === "IEND") break;
      offset += header.getUint32(0) + 12;
    } else {
      if (chunk === "VP8 " || chunk === "VP8L") return;
      if (chunk === "ANIM" || chunk === "ANMF" || chunk === "VP8X") break;
      const length = header.getUint32(4, true);
      offset += length + (length % 2) + 8;
    }
  }
  throw new UnsafeScanSourceError();
}

async function requireOpaqueSource(
  bitmap: ImageBitmap | HTMLImageElement,
  signal?: AbortSignal,
) {
  // Inspect at source resolution before scaling or painting white. Lossless
  // WebP's alpha_used bit is only a hint. Use at most 1 MiB per pixel read.
  const width = Math.min(2048, bitmap.width);
  const height = Math.min(128, bitmap.height);
  const canvas =
    typeof document === "undefined"
      ? new OffscreenCanvas(width, height)
      : document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx || !("getImageData" in ctx)) throw new UnsafeScanSourceError();
  let lastYield = performance.now();
  try {
    for (let y = 0; y < bitmap.height; y += height) {
      for (let x = 0; x < bitmap.width; x += width) {
        checkCancelled(signal);
        const w = Math.min(width, bitmap.width - x);
        const h = Math.min(height, bitmap.height - y);
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(bitmap, x, y, w, h, 0, 0, w, h);
        const { data } = ctx.getImageData(0, 0, w, h);
        if (data.length !== w * h * 4) throw new UnsafeScanSourceError();
        for (let i = 3; i < data.length; i += 4) {
          if (data[i] !== 255) throw new UnsafeScanSourceError();
        }
      }
      if (
        typeof document !== "undefined" &&
        performance.now() - lastYield > 12
      ) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
    }
  } finally {
    canvas.width = canvas.height = 0;
  }
}

function checkCancelled(signal?: AbortSignal) {
  if (signal?.aborted)
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
}

/** Older mobile WebViews can still decode a local JPEG with an image element.
 * The object URL only lives until the image loads or the attempt is cancelled. */
async function loadLocalImage(file: File, signal?: AbortSignal) {
  const image = new Image();
  const url = URL.createObjectURL(file);
  let cancel: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      cancel = () => {
        image.removeAttribute("src");
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      image.onload = () => resolve();
      image.onerror = () => reject(new ScanImagePreparationError());
      if (signal?.aborted) return cancel();
      signal?.addEventListener("abort", cancel, { once: true });
      image.src = url;
    });
    return image;
  } finally {
    if (cancel) signal?.removeEventListener("abort", cancel);
    image.onload = image.onerror = null;
    URL.revokeObjectURL(url);
  }
}

export async function preprocessScanImage(
  file: File,
  options: PreprocessScanImageOptions = {},
  renderLargePhoto?: () => Promise<PreprocessScanImageResult | null>,
): Promise<PreprocessScanImageResult> {
  checkCancelled(options.signal);

  if (!isOptimizableRasterPhoto(file)) {
    return {
      file,
      wasTransformed: false,
      exifOrientation: 1,
      width: 0,
      height: 0,
    };
  }

  const maxLongEdge = options.maxLongEdge ?? DEFAULT_MAX_LONG_EDGE;
  const jpegQuality = options.jpegQuality ?? DEFAULT_JPEG_QUALITY;
  const maxPassThroughBytes =
    options.maxPassThroughBytes ?? DEFAULT_MAX_PASSTHROUGH_BYTES;

  let header: JpegHeader | null = null;
  let prefix: ArrayBuffer | undefined;
  let headerReadFailed = false;
  let largeScreenshot = false;
  try {
    prefix = await file.slice(0, 65_536).arrayBuffer();
    header = inspectJpeg(prefix);
    if (!header && renderLargePhoto)
      largeScreenshot = isLargeScreenshot(prefix);
  } catch {
    // A broken file.slice implementation may still support Blob reads.
    // Verify the actual format before relying on native orientation.
    headerReadFailed = true;
    try {
      prefix = await Blob.prototype.slice.call(file, 0, 65_536).arrayBuffer();
    } catch {
      checkCancelled(options.signal);
      throw new UnsafeScanSourceError();
    }
  }
  checkCancelled(options.signal);

  // The default decoder in modern browsers applies EXIF even when a caller
  // requests imageOrientation "none". Only rotate a copy with the tag removed.
  const exifOrientation = header?.orientation ?? 1;
  const source = header?.complete ? withoutJpegMetadata(file, header) : file;
  const manualOrientation = header?.complete ? exifOrientation : 1;
  const jpeg =
    header !== null ||
    /^image\/(?:pjpeg|jpe?g)$/iu.test(file.type) ||
    /\.jpe?g$/iu.test(file.name);
  // A failed decode or canvas export must never restore EXIF/GPS or expose
  // sideways pixels. Only the stripped, verified upright JPEG can fall back.
  const verifiedUpright =
    header?.complete &&
    header.width > 0 &&
    header.height > 0 &&
    manualOrientation === 1;
  const mustRedraw = headerReadFailed || (jpeg && !verifiedUpright);
  if (
    header &&
    verifiedUpright &&
    Math.max(header.width, header.height) <= maxLongEdge &&
    source.size <= maxPassThroughBytes
  ) {
    return {
      file: source,
      wasTransformed: source !== file,
      exifOrientation,
      width: header.width,
      height: header.height,
    };
  }
  // Compressed book scans can be under 1 MB yet decode to millions of pixels.
  // Strip-only JPEGs have already returned. A cancelled worker must not fall
  // through to another decode, even when it delivered a result at the same time.
  if (
    renderLargePhoto &&
    (file.size >= 1024 * 1024 ||
      largeScreenshot ||
      (header?.complete && header.width * header.height >= BACKGROUND_PIXELS))
  ) {
    const rendered = await renderLargePhoto();
    checkCancelled(options.signal);
    if (rendered) return rendered;
  }
  const screenshot =
    !header && !(headerReadFailed && prefix && inspectJpeg(prefix));
  if (screenshot) {
    try {
      await assertStaticScreenshot(file, prefix, options.signal);
    } catch {
      checkCancelled(options.signal);
      throw new UnsafeScanSourceError();
    }
    checkCancelled(options.signal);
  }
  let bitmap: ImageBitmap | HTMLImageElement | undefined;
  try {
    bitmap =
      typeof createImageBitmap === "function"
        ? await createImageBitmap(source)
        : jpeg || headerReadFailed
          ? await loadLocalImage(source, options.signal)
          : undefined;
    checkCancelled(options.signal);
    if (!bitmap || !bitmap.width || !bitmap.height)
      throw new ScanImagePreparationError();
    const target = computeOcrOptimalDimensions(
      bitmap.width,
      bitmap.height,
      manualOrientation,
      maxLongEdge,
    );

    const needsTransform =
      mustRedraw || target.scaled || source.size > maxPassThroughBytes;

    if (screenshot) {
      try {
        await requireOpaqueSource(bitmap, options.signal);
      } catch {
        checkCancelled(options.signal);
        throw new UnsafeScanSourceError();
      }
      checkCancelled(options.signal);
    }

    if (!needsTransform) {
      return {
        file: source,
        wasTransformed: source !== file,
        exifOrientation,
        width: target.width,
        height: target.height,
      };
    }

    const canvas =
      typeof document === "undefined"
        ? new OffscreenCanvas(target.width, target.height)
        : document.createElement("canvas");
    if (canvas.width !== target.width) canvas.width = target.width;
    if (canvas.height !== target.height) canvas.height = target.height;
    const ctx = canvas.getContext("2d");
    if (!ctx || !("drawImage" in ctx)) {
      throw new ScanImagePreparationError();
    }

    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, target.width, target.height);
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    applyExifCanvasTransform(
      ctx,
      manualOrientation,
      target.width,
      target.height,
    );

    const drawWidth = target.swappedAxes ? target.height : target.width;
    const drawHeight = target.swappedAxes ? target.width : target.height;
    ctx.drawImage(bitmap, 0, 0, drawWidth, drawHeight);
    ctx.restore();

    const blob =
      "convertToBlob" in canvas
        ? await canvas.convertToBlob({
            type: "image/jpeg",
            quality: jpegQuality,
          })
        : await new Promise<Blob | null>((resolve) => {
            canvas.toBlob(resolve, "image/jpeg", jpegQuality);
          });
    checkCancelled(options.signal);

    if (!blob || blob.size <= 0) {
      throw new ScanImagePreparationError();
    }

    const optimizedFile = new File([blob], normalizeOutputJpegName(file.name), {
      type: "image/jpeg",
      lastModified: file.lastModified || Date.now(),
    });
    return {
      file: optimizedFile,
      wasTransformed: true,
      exifOrientation,
      width: target.width,
      height: target.height,
    };
  } catch (error) {
    checkCancelled(options.signal);
    if (error instanceof UnsafeScanSourceError) throw error;
    if (mustRedraw || typeof document === "undefined")
      throw new ScanImagePreparationError();
    return {
      file: source,
      wasTransformed: source !== file,
      exifOrientation,
      width: header?.width || bitmap?.width || 0,
      height: header?.height || bitmap?.height || 0,
    };
  } finally {
    if (bitmap && "close" in bitmap) bitmap.close?.();
  }
}
