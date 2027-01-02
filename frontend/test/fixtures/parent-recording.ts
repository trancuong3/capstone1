import { vi } from "vitest";

/** Isolated MediaRecorder and local blob URLs. No hardware or network. */
export function parentRecordingFixture() {
  const stopTrack = vi.fn();
  const stream = {
    getTracks: () => [{ stop: stopTrack }],
  } as unknown as MediaStream;
  const open = vi.fn(async () => stream);
  const urls = { create: vi.fn(() => "blob:local-preview"), revoke: vi.fn() };
  class FakeRecorder {
    static isTypeSupported = () => true;
    state = "inactive";
    mimeType = "audio/webm";
    onstop: (() => void) | null = null;
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    start() {
      this.state = "recording";
    }
    stop() {
      if (this.state === "inactive") return;
      this.state = "inactive";
      this.ondataavailable?.({
        data: new Blob(["synthetic-only"], { type: this.mimeType }),
      });
      this.onstop?.();
    }
  }
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.stubGlobal(
    "navigator",
    new Proxy(navigator, {
      get(target, prop) {
        if (prop === "mediaDevices") return { getUserMedia: open };
        return Reflect.get(target, prop, target);
      },
    }),
  );
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = urls.create;
      static revokeObjectURL = urls.revoke;
    },
  );
  return { open, stream, stopTrack, urls };
}
