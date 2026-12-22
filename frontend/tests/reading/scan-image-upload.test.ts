import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareScanForUpload } from "@/lib/reading/scan-image-upload";

// One complete frame header followed by SOS. No pixel data or device input.
// A compressed book page can be light on disk and expensive to render.
function jpeg(width: number, height: number) {
  const bytes = Uint8Array.from([
    255,
    216,
    255,
    192,
    0,
    11,
    8,
    height >> 8,
    height & 255,
    width >> 8,
    width & 255,
    1,
    1,
    17,
    0,
    255,
    218,
    0,
    8,
    1,
    1,
    0,
    0,
    63,
    0,
    0,
    60,
    130,
    255,
    217,
  ]);
  const file = new File([bytes], "book.jpg", { type: "image/jpeg" });
  Object.defineProperty(file, "slice", {
    value: () => ({ arrayBuffer: async () => bytes.buffer }),
  });
  return file;
}
const large = jpeg(4080, 3060);
// Screenshots of a page of text often compress far below one megabyte.
// Only the header is used to choose a thread. It cannot authorize the image.
function screenshot(format: string, width: number, height: number) {
  const bytes = new Uint8Array(54);
  const view = new DataView(bytes.buffer);
  const label = (pos: number, value: string) =>
    bytes.set(new TextEncoder().encode(value), pos);
  if (format === "PNG") {
    bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
    view.setUint32(8, 13);
    label(12, "IHDR");
    view.setUint32(16, width);
    view.setUint32(20, height);
    bytes[24] = 8;
    bytes[25] = 2;
    label(37, "IDAT");
  } else {
    label(0, "RIFF");
    view.setUint32(4, bytes.length - 8, true);
    label(8, "WEBP" + format);
    view.setUint32(16, 10, true);
    if (format === "VP8X") {
      view.setUint32(24, width - 1, true);
      view.setUint32(27, height - 1, true);
      label(30, "VP8L");
    } else if (format === "VP8L") {
      bytes[20] = 0x2f;
      view.setUint32(21, width - 1 + (height - 1) * 16384, true);
    } else {
      bytes.set([0x9d, 0x01, 0x2a], 23);
      view.setUint16(26, width | 0x4000, true);
      view.setUint16(28, height | 0x8000, true);
    }
  }
  const ext = format === "PNG" ? "png" : "webp";
  const file = new File([bytes], "page." + ext, { type: "image/" + ext });
  Object.defineProperty(file, "slice", {
    value: () => ({ arrayBuffer: async () => bytes.buffer }),
  });
  return file;
}
const rendered = {
  file: new File(["upright"], "page.jpg", { type: "image/jpeg" }),
  wasTransformed: true,
  width: 1536,
  height: 2048,
  exifOrientation: 6,
};
function setup() {
  vi.useFakeTimers();
  const decode = vi.fn().mockRejectedValue(new Error("No second decoder"));
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("OffscreenCanvas", class {});
  vi.stubGlobal("createImageBitmap", decode);
  const terminate = vi.fn(),
    postMessage = vi.fn(),
    start = vi.fn();
  let worker!: Worker;
  vi.stubGlobal(
    "Worker",
    class {
      constructor() {
        start();
        worker = this as unknown as Worker;
      }
      terminate = terminate;
      postMessage = postMessage;
    },
  );
  return {
    start,
    decode,
    postMessage,
    terminate,
    reply: (data: unknown) =>
      worker.onmessage?.(new MessageEvent("message", { data })),
    get worker() {
      return worker;
    },
  };
}

afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("responsive preparation of book photos", () => {
  it("never decodes a withheld worker image a second time on the main thread", async () => {
    const w = setup();
    const task = prepareScanForUpload(large);
    const refused = expect(task).rejects.toMatchObject({
      name: "ScanImagePreparationError",
    });
    await vi.advanceTimersByTimeAsync(1);
    w.reply("ready");
    w.reply("unsafe-source");
    await refused;
    expect(w.terminate).toHaveBeenCalledOnce();
    expect(w.decode).not.toHaveBeenCalled();
  });
  it.each(["PNG", "VP8X", "VP8L", "VP8 "])(
    "keeps large, highly compressed %s pages off the UI thread without trusting the header for output",
    async (format) => {
      const w = setup();
      const file = screenshot(format, 1080, 2400);
      const task = prepareScanForUpload(file);
      await vi.advanceTimersByTimeAsync(1);
      expect(w.start).toHaveBeenCalledOnce();
      w.reply("ready");
      expect(w.postMessage).toHaveBeenCalledWith({ file, options: {} });
      w.reply(rendered);
      await expect(task).resolves.toEqual(rendered);
      expect(w.decode).not.toHaveBeenCalled();
      expect(w.terminate).toHaveBeenCalledOnce();
      await prepareScanForUpload(screenshot(format, 640, 480));
      expect(w.start).toHaveBeenCalledOnce();
      expect(w.decode).toHaveBeenCalledOnce();
    },
  );
  it("lets a local worker render once, without cloning the abort signal or decoding twice", async () => {
    const w = setup();
    const signal = new AbortController().signal;
    const task = prepareScanForUpload(large, { signal, maxLongEdge: 2048 });
    await vi.advanceTimersByTimeAsync(1);
    expect(w.start).toHaveBeenCalledOnce();
    expect(w.postMessage).not.toHaveBeenCalled();
    w.reply("ready");
    expect(w.postMessage).toHaveBeenCalledWith({
      file: large,
      options: { maxLongEdge: 2048 },
    });
    w.reply(rendered);
    await expect(task).resolves.toEqual(rendered);
    expect(w.decode).not.toHaveBeenCalled();
    expect(w.terminate).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["before", "starting", "drawing"])(
    "does not draw or upload a cancelled photo (%s)",
    async (when) => {
      const w = setup();
      const c = new AbortController();
      if (when === "before") c.abort();
      const task = prepareScanForUpload(large, { signal: c.signal });
      if (when !== "before") await vi.advanceTimersByTimeAsync(1);
      if (when === "drawing") w.reply("ready");
      c.abort();
      await expect(task).rejects.toMatchObject({ name: "AbortError" });
      if (when === "before") expect(w.start).not.toHaveBeenCalled();
      else expect(w.terminate).toHaveBeenCalledOnce();
      if (when !== "drawing") expect(w.postMessage).not.toHaveBeenCalled();
      expect(w.decode).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it.each(["startup", "stalled", "worker error", "image error", "invalid"])(
    "retries through the metadata-safe path once on %s",
    async (reason) => {
      const w = setup();
      const task = prepareScanForUpload(large);
      await vi.advanceTimersByTimeAsync(1);
      if (reason === "startup") vi.advanceTimersByTime(1000);
      else if (reason === "worker error") {
        const e = new ErrorEvent("error", { cancelable: true });
        w.worker.onerror?.(e);
        expect(e.defaultPrevented).toBe(true);
      } else {
        w.reply("ready");
        if (reason === "stalled") vi.advanceTimersByTime(12000);
        else w.reply(reason === "image error" ? null : { file: "unsafe" });
      }
      await expect(task).resolves.toMatchObject({
        file: large,
        wasTransformed: false,
        width: 4080,
        height: 3060,
      });
      expect(w.decode).toHaveBeenCalledOnce();
      expect(w.terminate).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it("never starts workers for documents, tiny photos, offline or unsupported browsers", async () => {
    const w = setup();
    await prepareScanForUpload(
      new File([large], "page.pdf", { type: "application/pdf" }),
    );
    await prepareScanForUpload(jpeg(1920, 1200));
    vi.stubGlobal("navigator", { onLine: false });
    await prepareScanForUpload(large);
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("OffscreenCanvas", undefined);
    await prepareScanForUpload(large);
    expect(w.start).not.toHaveBeenCalled();
    expect(w.decode).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
