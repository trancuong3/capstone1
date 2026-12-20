import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PageStability,
  schedulePageScan,
  watchFirstStablePage,
} from "@/lib/reading/scan-page-stability";

function image(
  kind: "page" | "empty" | "dark" | "texture" | "one-line" = "page",
  shift = 0,
) {
  const data = new Uint8ClampedArray(192 * 144 * 4);
  for (let y = 0; y < 144; y++) {
    for (let x = 0; x < 192; x++) {
      const line =
        kind === "texture" ||
        (kind === "one-line" ? y >= 30 && y < 40 : y % 20 < 6);
      const ink = line && x > 14 && x < 170 && (x + shift) % 7 < 3;
      const v = kind === "dark" ? 40 : kind === "empty" || !ink ? 243 : 24;
      const p = 4 * (192 * y + x);
      data[p] = data[p + 1] = data[p + 2] = v;
      data[p + 3] = 255;
    }
  }
  return data;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("first scan readiness", () => {
  it("only hints after sustained low light or page movement, then quietly clears", () => {
    const meter = new PageStability();
    const dark = image("dark");
    const stable = image();
    const moved = image("page", 3);
    for (const t of [0, 0.23, 0.46]) meter.observe(dark, t);
    expect(meter.hint).toBeNull();
    meter.observe(dark, 0.69);
    expect(meter.hint).toBe("light");
    meter.observe(stable, 0.92);
    expect(meter.hint).toBeNull();
    for (let i = 1; i <= 8; i++)
      meter.observe(i % 2 ? moved : stable, 0.92 + i * 0.23);
    expect(meter.hint).toBe("steady");
    meter.observe(stable, 3.0);
    expect(meter.hint).toBeNull();
    for (let i = 1; i <= 5; i++) meter.observe(dark, 3 + i * 0.23);
    expect(meter.hint).toBe("light");
    meter.clear();
    expect(meter.hint).toBeNull();
  });

  it("does not blame a single-line page, a patterned desk or a repeated timestamp", () => {
    const meter = new PageStability();
    for (const kind of ["empty", "one-line", "texture"] as const) {
      for (let i = 0; i < 12; ++i) {
        meter.observe(image(kind, i % 2 ? 3 : 0), i * 0.25);
        expect(meter.hint).toBeNull();
      }
      meter.clear();
    }
    for (let i = 0; i < 20; ++i) meter.observe(image("dark"), 2.0);
    expect(meter.hint).toBeNull();
  });

  it("does not call a camera exposure shift hand motion", () => {
    const meter = new PageStability();
    const page = image();
    const shaded = page.map((value, index) =>
      index % 4 === 3 ? value : Math.round(value * 0.8),
    );
    for (let i = 0; i < 12; ++i) {
      meter.observe(i % 2 ? shaded : page, i * 0.24);
      expect(meter.hint).toBeNull();
    }
  });

  it("keeps the first unusable photo on the device, then scans a steady page once without a tap", async () => {
    vi.useFakeTimers();
    const video = document.createElement("video");
    Object.defineProperties(video, {
      readyState: { value: 3 },
      videoWidth: { value: 640 },
      videoHeight: { value: 480 },
    });
    let frame: VideoFrameRequestCallback | undefined;
    video.requestVideoFrameCallback = vi.fn((next) => {
      frame = next;
      return 42;
    });
    video.cancelVideoFrameCallback = vi.fn();
    let data = image("dark");
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
      getImageData: () => ({ data }),
    } as unknown as CanvasRenderingContext2D);
    const capture = vi.fn(async () => {});
    const hint = vi.fn();
    const cancel = schedulePageScan(video, true, capture, hint);
    const send = async (i: number) => {
      await vi.advanceTimersByTimeAsync(240);
      const cb = frame;
      frame = undefined;
      cb?.(i * 240, { mediaTime: i * 0.24 } as VideoFrameCallbackMetadata);
    };
    for (let i = 1; i <= 18; ++i) await send(i);
    expect(hint).toHaveBeenCalledExactlyOnceWith("light");
    expect(capture).not.toHaveBeenCalled();
    data = image();
    for (let i = 19; i <= 22; ++i) await send(i);
    expect(capture).not.toHaveBeenCalled();
    await send(23);
    expect(hint).toHaveBeenLastCalledWith(null);
    expect(capture).toHaveBeenCalledOnce();
    cancel();
    await vi.advanceTimersByTimeAsync(5000);
    expect(capture).toHaveBeenCalledOnce();
  });

  it.each(["empty", "dark", "texture", "one-line"] as const)(
    "never treats %s as stable rows of text",
    (kind) => {
      const meter = new PageStability();
      const pixels = image(kind);
      for (let i = 0; i < 14; i++)
        expect(meter.observe(pixels, i * 0.225)).toBe(false);
    },
  );

  it("needs at least five distinct frames, enough time and no recent movement", () => {
    const meter = new PageStability();
    const stable = image();
    const moved = image("page", 3);
    for (const t of [0, 0.23, 0.46, 0.69, 0.69, 0.69])
      expect(meter.observe(stable, t)).toBe(false);
    expect(meter.observe(stable, 0.92)).toBe(true);
    for (const t of [1.15, 1.38, 1.61, 1.84])
      expect(meter.observe(moved, t)).toBe(false);
    expect(meter.observe(moved, 2.07)).toBe(true);
    for (let i = 0; i < 15; i++)
      expect(meter.observe(i % 2 ? moved : stable, 2.3 + i * 0.23)).toBe(false);
  });

  it("does not add up stale, interrupted or malformed frames", () => {
    const meter = new PageStability();
    const page = image();
    for (const t of [0, 0.1, 0.2, 0.3, 0.4, 0.5, 1.5, 1.72, 1.94, 2.16])
      expect(meter.observe(page, t)).toBe(false);
    expect(meter.observe(new Uint8ClampedArray(2), 2.38)).toBe(false);
    for (const t of [
      2.6,
      2.82,
      3.04,
      3.26,
      Number.NaN,
      0,
      0.22,
      0.44,
      0.66,
      0.83,
    ])
      expect(meter.observe(page, t)).toBe(false);
    expect(meter.observe(page, 1.05)).toBe(true);
    meter.clear();
    expect(meter.observe(page, 1.27)).toBe(false);
  });

  it("cancels pending frame callbacks and ignores a late frame after stopping", async () => {
    vi.useFakeTimers();
    const video = document.createElement("video");
    const stable = vi.fn();
    let late!: VideoFrameRequestCallback;
    video.requestVideoFrameCallback = vi.fn((cb) => {
      late = cb;
      return 75;
    });
    video.cancelVideoFrameCallback = vi.fn();
    const stop = watchFirstStablePage(video, stable);
    await vi.advanceTimersByTimeAsync(221);
    stop();
    stop();
    expect(video.cancelVideoFrameCallback).toHaveBeenCalledExactlyOnceWith(75);
    late(1, { mediaTime: 1 } as VideoFrameCallbackMetadata);
    await vi.advanceTimersByTimeAsync(3000);
    expect(video.requestVideoFrameCallback).toHaveBeenCalledTimes(1);
    expect(stable).not.toHaveBeenCalled();
  });

  it("keeps a slow first frame eligible, including after the 3.5 s fallback, with only one upload", async () => {
    vi.useFakeTimers();
    const video = document.createElement("video");
    let ready = 0;
    Object.defineProperty(video, "readyState", { get: () => ready });
    let finish!: () => void;
    const capture = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const cancel = schedulePageScan(video, true, capture);
    await vi.advanceTimersByTimeAsync(4200);
    expect(capture).not.toHaveBeenCalled();
    ready = 2;
    video.dispatchEvent(new Event("loadeddata"));
    video.dispatchEvent(new Event("canplay"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(capture).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(3499);
    expect(capture).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(capture).toHaveBeenCalledTimes(2);
    cancel();
    finish();
    await vi.advanceTimersByTimeAsync(5000);
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it("does not upload when auto-scan was disabled while waiting for the camera", async () => {
    vi.useFakeTimers();
    const video = document.createElement("video");
    const capture = vi.fn(async () => {});
    const cancel = schedulePageScan(video, true, capture);
    await vi.advanceTimersByTimeAsync(3600);
    cancel();
    Object.defineProperty(video, "readyState", { value: 3 });
    video.dispatchEvent(new Event("canplay"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(capture).not.toHaveBeenCalled();
  });

  it("preserves the ordinary cooldown without sampling again after a manual shot", async () => {
    vi.useFakeTimers();
    const video = document.createElement("video");
    Object.defineProperty(video, "readyState", { value: 3 });
    video.requestVideoFrameCallback = vi.fn();
    video.cancelVideoFrameCallback = vi.fn();
    const capture = vi.fn(async () => {});
    const cancel = schedulePageScan(video, false, capture);
    await vi.advanceTimersByTimeAsync(3499);
    expect(capture).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(video.requestVideoFrameCallback).not.toHaveBeenCalled();
    cancel();
  });
});
