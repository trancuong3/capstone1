import { detectBrowserWasmTtsSupport } from "@/lib/reading/browser-wasm-tts";
import { isAndroidNativeSpeechAvailable } from "@/lib/reading/native-speech-bridge";
import type { SessionDeviceTtsTransport } from "@/lib/reading/session-voice-lock";

function isLoopback(hostname: string): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}

/** A loopback web app can use its local worker. A hosted app synthesizes on the device. */
export function requiresDeviceTeacherVoice(): boolean {
  if (typeof window === "undefined") return false;
  if (
    isAndroidNativeSpeechAvailable() ||
    !isLoopback(window.location.hostname)
  ) {
    return true;
  }
  const apiUrl = process.env.NEXT_PUBLIC_API_URL?.trim();
  if (!apiUrl) return false;
  try {
    return !isLoopback(new URL(apiUrl, window.location.origin).hostname);
  } catch {
    return true;
  }
}

/** Use the same Vietnamese model across routes, including Android WebView. */
export function getDeviceTeacherTransport(): SessionDeviceTtsTransport | null {
  // Khi cần phát giọng trên thiết bị, thử khả năng tổng hợp trong trình duyệt trước rồi mới xét
  // cầu nối Android.
  if (detectBrowserWasmTtsSupport().supported) return "wasm_tts";
  return isAndroidNativeSpeechAvailable() ? "android_native" : null;
}
