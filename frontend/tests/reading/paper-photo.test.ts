import { afterEach, describe, it, expect, vi } from "vitest";
import { openPaperPhoto, preparePaperLines } from "@/lib/reading/paper-photo";

function fakeFile(width = 1320, height = 2210) {
  const png = new ArrayBuffer(33);
  [0x89504e47, 0x0d0a1a0a, 13, 0x49484452, width, height].forEach((n, i) =>
    new DataView(png).setUint32(i * 4, n),
  );
  return {
    size: png.byteLength,
    slice: () => ({ arrayBuffer: async () => png }),
  } as unknown as File;
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
describe("Releasing a local photo", () => {
  it("does not ask for a decode after huge or cancelled selections", async () => {
    const decode = vi.fn();
    vi.stubGlobal("createImageBitmap", decode);
    const c = new AbortController();
    await expect(
      openPaperPhoto(fakeFile(8000, 8000), c.signal, vi.fn()),
    ).rejects.toThrow("Invalid dimensions");
    await expect(
      openPaperPhoto({ size: 32 * 1024 * 1024 + 1 } as File, c.signal, vi.fn()),
    ).rejects.toThrow("Cannot read");
    c.abort();
    await expect(
      openPaperPhoto(fakeFile(), c.signal, vi.fn()),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(decode).not.toHaveBeenCalled();
  });
  it.each(["abort", "stall"])(
    "closes a late bitmap after %s, before any pixels are shown",
    async (mode) => {
      vi.useFakeTimers();
      const c = new AbortController(),
        paint = vi.fn(),
        release = vi.fn();
      let finish!: (v: unknown) => void;
      const decode = vi.fn(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      vi.stubGlobal("createImageBitmap", decode);
      const file = fakeFile();
      const job = openPaperPhoto(file, c.signal, paint);
      const check = expect(job).rejects.toMatchObject({
        name: mode === "abort" ? "AbortError" : "TimeoutError",
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(decode).toHaveBeenCalledWith(
        file,
        expect.objectContaining({
          imageOrientation: "from-image",
          resizeHeight: 2048,
        }),
      );
      if (mode === "abort") c.abort();
      else await vi.advanceTimersByTimeAsync(8100);
      await check;
      finish({ close: release });
      await vi.advanceTimersByTimeAsync(1);
      expect(release).toHaveBeenCalledOnce();
      expect(paint).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it("returns control if the selected file cannot be read from its provider", async () => {
    vi.useFakeTimers();
    const file = {
      size: 1024,
      slice: () => ({ arrayBuffer: () => new Promise(() => {}) }),
    } as unknown as File;
    const decode = vi.fn();
    vi.stubGlobal("createImageBitmap", decode);
    const check = expect(
      openPaperPhoto(file, new AbortController().signal, vi.fn()),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(8100);
    await check;
    expect(decode).not.toHaveBeenCalled();
  });
});

describe("Preparing the line finder while the local chooser is open", () => {
  const setup = (online = true) => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { onLine: online });
    const post = vi.fn();
    const stop = vi.fn();
    const start = vi.fn();
    class MockWorker {
      constructor() {
        start();
      }
      onerror: ((e: Event) => void) | null = null;
      terminate = stop;
      postMessage = post;
    }
    vi.stubGlobal("Worker", MockWorker);
    return { post, stop, start };
  };

  it("hands off one idle worker exactly once, without a late termination", () => {
    const { post, stop, start } = setup();
    const preparation = preparePaperLines();
    expect(start).toHaveBeenCalledOnce();
    const ready = preparation.take();
    expect(ready).toBeDefined();
    expect(ready?.onerror).toBeNull();
    expect(preparation.take()).toBeUndefined();
    preparation.discard();
    vi.advanceTimersByTime(13000);
    expect(post).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["cancel", "timeout", "error"])(
    "cleans up unused code on %s",
    (reason) => {
      const { post, stop } = setup();
      let fail!: (e: Event) => void;
      if (reason === "error") {
        vi.stubGlobal(
          "Worker",
          class {
            set onerror(callback: (e: Event) => void) {
              if (callback) fail = callback;
            }
            terminate = stop;
            postMessage = post;
          },
        );
      }
      const preparation = preparePaperLines();
      if (reason === "cancel") preparation.discard();
      else if (reason === "timeout") vi.advanceTimersByTime(12000);
      else {
        const event = new Event("error", { cancelable: true });
        fail(event);
        expect(event.defaultPrevented).toBe(true);
      }
      expect(stop).toHaveBeenCalledOnce();
      expect(preparation.take()).toBeUndefined();
      preparation.discard();
      expect(stop).toHaveBeenCalledOnce();
      expect(post).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("keeps the picker usable offline, without worker support or when creation is blocked", () => {
    const { start } = setup(false);
    expect(preparePaperLines().take()).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("Worker", undefined);
    expect(preparePaperLines().take()).toBeUndefined();
    vi.stubGlobal(
      "Worker",
      class {
        constructor() {
          throw new Error("Worker blocked");
        }
      },
    );
    expect(preparePaperLines().take()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});
