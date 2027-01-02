import { onTestFinished, vi } from "vitest";
import * as speech from "@/lib/reading/browser-wasm-stt";

/** The device model is ready. Stub model startup and decoding without changing consent. */
export function mockReadyDeviceTranscription(text: string) {
  const capabilities = speech.detectBrowserWasmSttSupport();
  const available = vi
    .spyOn(speech, "detectBrowserWasmSttSupport")
    .mockReturnValue({
      ...capabilities,
      supported: true,
      worker: true,
      wasm: true,
      subtleCrypto: true,
      reason: null,
    });
  const client = speech.getBrowserWasmSttClient();
  const init = vi.spyOn(client, "init").mockResolvedValue(undefined);
  const ready = vi.spyOn(client, "isReady").mockReturnValue(true);
  const decode = vi.spyOn(client, "transcribeBlob").mockResolvedValue({
    text,
    decodeMs: 50,
  });
  onTestFinished(() => {
    decode.mockRestore();
    ready.mockRestore();
    init.mockRestore();
    available.mockRestore();
  });
  return decode;
}

/** Let tests release a cold local recognizer independently of mic permission. */
export function delayDeviceRecognition() {
  const client = speech.getBrowserWasmSttClient();
  const ready = vi.mocked(client.isReady).mockReturnValue(false);
  let release!: () => void;
  let fail!: () => void;
  const pending = new Promise<void>((resolve, reject) => {
    release = () => {
      ready.mockReturnValue(true);
      resolve();
    };
    fail = () => reject(new Error("synthetic model unavailable"));
  });
  void pending.catch(() => undefined);
  const init = vi.mocked(client.init).mockReturnValue(pending);
  return { release, fail, init };
}
