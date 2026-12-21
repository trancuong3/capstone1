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

  it.each([
    { first: true, step: 240, darkAt: 0 },
    { first: false, step: 240, darkAt: 0 },
    { first: false, step: 500, darkAt: 0 },
    { first: false, step: 230, darkAt: 2800 },
  ])(
    "holds a dark page locally and resumes once without a tap ($first, $step ms, dark from $darkAt ms)",
    async ({ first, step, darkAt }) => {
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
      const dark = image("dark");
      let data = darkAt ? image() : dark;
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
        drawImage: vi.fn(),
        getImageData: () => ({ data }),
      } as unknown as CanvasRenderingContext2D);
      const capture = vi.fn(async () => {});
      const hint = vi.fn();
      const cancel = schedulePageScan(video, first, capture, hint);
      const send = async (i: number) => {
        await vi.advanceTimersByTimeAsync(step);
        const cb = frame;
        frame = undefined;
        cb?.(i * step, {
          mediaTime: (i * step) / 1000,
        } as VideoFrameCallbackMetadata);
      };
      for (let i = 1; i <= 18; ++i) {
        if (i * step >= darkAt) data = dark;
        await send(i);
        expect(capture).not.toHaveBeenCalled();
      }
      expect(hint).toHaveBeenCalledExactlyOnceWith("light");
      expect(capture).not.toHaveBeenCalled();
      data = image();
      for (let i = 19; i <= 21; ++i) await send(i);
      expect(capture).not.toHaveBeenCalled();
      await send(22);
      if (step < 400) expect(capture).not.toHaveBeenCalled();
      await send(23);
      expect(hint).toHaveBeenLastCalledWith(null);
      expect(capture).toHaveBeenCalledOnce();
      cancel();
      await vi.advanceTimersByTimeAsync(5000);
      expect(capture).toHaveBeenCalledOnce();
    },
  );

  it.each(["one lost frame", "lost context", "frozen", "cancelled"] as const)(
    "does not strand an automatic scan after a dark frame and %s",
    async (scenario) => {
      vi.useFakeTimers();
      const video = document.createElement("video");
      Object.defineProperties(video, {
        readyState: { value: 3 },
        videoWidth: { value: 640 },
        videoHeight: { value: 480 },
      });
      let next: VideoFrameRequestCallback | undefined;
      video.requestVideoFrameCallback = vi.fn((callback) => {
        next = callback;
        return 44;
      });
      video.cancelVideoFrameCallback = vi.fn();
      const dark = image("dark");
      const bright = image();
      let frames = 0;
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
        () => {
          frames++;
          if (frames === 2 || (frames > 2 && scenario === "lost context"))
            return null;
          return {
            drawImage: vi.fn(),
            getImageData: () => ({ data: frames < 4 ? dark : bright }),
          } as unknown as CanvasRenderingContext2D;
        },
      );
      const capture = vi.fn(async () => {});
      const hint = vi.fn();
      const cancel = schedulePageScan(video, false, capture, hint);
      for (let i = 1; i <= 16; i++) {
        await vi.advanceTimersByTimeAsync(500);
        if (scenario === "cancelled" && i === 6) cancel();
        if (scenario === "frozen" && i >= 5) continue;
        const cb = next;
        next = undefined;
        cb?.(i * 500, { mediaTime: i / 2 } as VideoFrameCallbackMetadata);
      }
      expect(capture).toHaveBeenCalledTimes(
        scenario === "one lost frame" ? 1 : 0,
      );
      if (scenario === "lost context" || scenario === "frozen")
        expect(hint).toHaveBeenCalledExactlyOnceWith("manual");
      else expect(hint).not.toHaveBeenCalledWith("manual");
      cancel();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("keeps checking for shake before the next scan without shortening the cooldown", async () => {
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
      return 43;
    });
    video.cancelVideoFrameCallback = vi.fn();
    const steady = image();
    const shifted = image("page", 3);
    let data = steady;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
      getImageData: () => ({ data }),
    } as unknown as CanvasRenderingContext2D);
    const upload = Promise.withResolvers<void>();
    const capture = vi.fn(() => upload.promise);
    const hint = vi.fn();
    const cancel = schedulePageScan(video, false, capture, hint);
    for (let i = 1; i <= 26; ++i) {
      await vi.advanceTimersByTimeAsync(230);
      data = i >= 11 && i <= 21 && i % 2 ? shifted : steady;
      const cb = frame;
      frame = undefined;
      cb?.(i * 230, { mediaTime: i * 0.23 } as VideoFrameCallbackMetadata);
      if (i < 26) expect(capture).not.toHaveBeenCalled();
    }
    expect(hint.mock.calls).toEqual([["steady"], [null]]);
    expect(capture).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5000);
    expect(capture).toHaveBeenCalledOnce();
    cancel();
    upload.resolve();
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
