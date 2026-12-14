/** A new physical recording is a new idempotency unit, including after reload. */
export function createSpeechCaptureId(): string {
  // Tạo mã ở lúc thu mới. Khi chỉ gửi lại cùng bản thu, bên gọi phải giữ mã cũ để tránh ghi
  // thêm một lần luyện.
  if (typeof globalThis.crypto?.randomUUID === "function")
    return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
