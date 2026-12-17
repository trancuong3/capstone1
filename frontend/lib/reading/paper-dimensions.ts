/**
 * Accept only bounded raster files. Check dimensions before requesting any
 * browser decode, even when the picker returns an empty or misleading MIME.
 */
export function paperDimensions(
  bytes: ArrayBuffer,
): { width: number; height: number } | null {
  const v = new DataView(bytes);
  const size = v.byteLength;
  if (size < 24) return null;
  let width = 0,
    height = 0;
  if (
    v.getUint32(0) === 0x89504e47 &&
    v.getUint32(4) === 0x0d0a1a0a &&
    v.getUint32(8) === 13 &&
    v.getUint32(12) === 0x49484452
  ) {
    width = v.getUint32(16);
    height = v.getUint32(20);
  } else if (v.getUint16(0) === 0xffd8) {
    let at = 2;
    while (at + 4 < size) {
      if (v.getUint8(at++) !== 255) return null;
      while (at < size && v.getUint8(at) === 255) at++;
      if (at + 3 > size) return null;
      const type = v.getUint8(at++);
      if (type === 0xda || type === 0xd9) break;
      const length = v.getUint16(at);
      if (length < 2 || at + length > size) return null;
      if (type === 0xc0 || type === 0xc1 || type === 0xc2) {
        if (length < 11 || length !== 8 + 3 * v.getUint8(at + 7)) return null;
        height = v.getUint16(at + 3);
        width = v.getUint16(at + 5);
        break;
      }
      at += length;
    }
  } else if (
    size >= 30 &&
    v.getUint32(0) === 0x52494646 &&
    v.getUint32(8) === 0x57454250
  ) {
    const format = v.getUint32(12);
    if (format === 0x56503858 && !(v.getUint8(20) & 2)) {
      width = 1 + (v.getUint32(24, true) & 0xffffff);
      height = 1 + (v.getUint32(26, true) >>> 8);
    } else if (format === 0x56503820 && v.getUint32(22) >>> 8 === 0x9d012a) {
      width = v.getUint16(26, true) & 0x3fff;
      height = v.getUint16(28, true) & 0x3fff;
    } else if (format === 0x5650384c && v.getUint8(20) === 0x2f) {
      const packed = v.getUint32(21, true);
      width = 1 + (packed & 0x3fff);
      height = 1 + ((packed >>> 14) & 0x3fff);
    }
  }
  if (
    Math.min(width, height) < 64 ||
    Math.max(width, height) > 12000 ||
    width * height > 50_000_000
  )
    return null;
  return { width, height };
}
