import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ComfortLab } from "@/components/reading-lab/comfort-lab";
import { startComfortCamera } from "@/lib/reading-lab/comfort-camera";

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  postMessage = vi.fn();
  terminate = vi.fn();
  constructor(
    readonly url: string,
    readonly options: WorkerOptions,
  ) {
    FakeWorker.instances.push(this);
  }
  send(data: unknown) {
    this.onmessage?.({ data });
  }
}

function mockStream() {
  const track = Object.assign(new EventTarget(), {
    readyState: "live",
    getSettings: () => ({ facingMode: "user" }),
    stop: vi.fn(),
  });
  return {
    track,
    stream: { getTracks: () => [track], getVideoTracks: () => [track] },
  };
}

const request = vi.fn();
const bitmap = vi.fn();
let hidden = false;

function prepareVideo(width = 640, height = 480) {
  const video = document.createElement("video");
  Object.defineProperties(video, {
    videoWidth: { value: width },
    videoHeight: { value: height },
    readyState: { value: 4 },
  });
  return video;
}

async function openCamera(context: "lab" | "reader" = "lab") {
  const video = prepareVideo();
  const update = vi.fn();
  const ended = vi.fn();
  const close = startComfortCamera(video, { update, ended }, context);
  await Promise.resolve();
  const worker = FakeWorker.instances[0];
  return { video, update, ended, close, worker };
}

beforeEach(() => {
  FakeWorker.instances = [];
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.stubGlobal("navigator", {
    hardwareConcurrency: 8,
    mediaDevices: { getUserMedia: request },
  });
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("OffscreenCanvas", class {});
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("createImageBitmap", bitmap);
  bitmap.mockResolvedValue({ close: vi.fn() });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  request.mockReset();
  bitmap.mockReset();
});

describe("Mô phỏng và quyền camera", () => {
  it.each(["lab", "reader"] as const)(
    "does not load a model or open a sensor when camera access is already blocked in the %s",
    async (context) => {
      const query = vi.fn().mockResolvedValue({ state: "denied" });
      Object.assign(navigator, { permissions: { query } });
      const { ended, close } = await openCamera(context);
      try {
        await vi.waitFor(() => expect(ended).toHaveBeenCalledWith("denied"));
        expect(query).toHaveBeenCalledExactlyOnceWith({ name: "camera" });
        expect(FakeWorker.instances).toHaveLength(0);
        expect(request).not.toHaveBeenCalled();
        expect(bitmap).not.toHaveBeenCalled();
      } finally {
        close();
      }
    },
  );

  it.each(["granted", "prompt", "unsupported", "throw"] as const)(
    "keeps the normal consent and model sequence when the permission query reports %s",
    async (state) => {
      const query = vi.fn(() => {
        if (state === "throw") throw new TypeError("Not implemented");
        if (state === "unsupported") return Promise.reject(new TypeError());
        return Promise.resolve({ state });
      });
      Object.assign(navigator, { permissions: { query } });
      const { ended, close } = await openCamera();
      try {
        await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(1));
        expect(query).toHaveBeenCalledExactlyOnceWith({ name: "camera" });
        expect(request).not.toHaveBeenCalled();
        expect(ended).not.toHaveBeenCalled();
      } finally {
        close();
      }
    },
  );

  it.each(["close", "background", "timeout"])(
    "a hung permission query cannot trap or restart the camera after %s",
    async (reason) => {
      vi.useFakeTimers();
      let resolve!: (status: { state: string }) => void;
      const pending = new Promise<{ state: string }>((done) => {
        resolve = done;
      });
      const query = vi.fn(() => pending);
      Object.assign(navigator, { permissions: { query } });
      const { ended, close } = await openCamera();
      try {
        expect(query).toHaveBeenCalledExactlyOnceWith({ name: "camera" });
        expect(FakeWorker.instances).toHaveLength(0);
        if (reason === "close") close();
        if (reason === "background")
          document.dispatchEvent(new Event("viread:android-background"));
        // The short query deadline must settle the suspended start even
        // after disposal. A browser may retain a query without resolving it.
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(200);
        if (reason !== "timeout") expect(vi.getTimerCount()).toBe(0);
        expect(FakeWorker.instances).toHaveLength(reason === "timeout" ? 1 : 0);
        resolve({ state: "granted" });
        await vi.advanceTimersByTimeAsync(10);
        expect(FakeWorker.instances).toHaveLength(reason === "timeout" ? 1 : 0);
        expect(request).not.toHaveBeenCalled();
        if (reason === "background")
          expect(ended).toHaveBeenCalledExactlyOnceWith("hidden");
        else expect(ended).not.toHaveBeenCalled();
      } finally {
        close();
      }
    },
  );

  it("allows a cold model transfer on a slow connection with the camera off", async () => {
    vi.useFakeTimers();
    const { worker, update, ended, close } = await openCamera();
    try {
      await vi.advanceTimersByTimeAsync(52_000);
      expect(ended).not.toHaveBeenCalled();
      expect(update.mock.calls).toEqual([["loading"]]);
      expect(request).not.toHaveBeenCalled();
      expect(bitmap).not.toHaveBeenCalled();
      request.mockRejectedValueOnce(
        new DOMException("Denied", "NotAllowedError"),
      );
      worker.send({ type: "ready" });
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledOnce();
      expect(update).toHaveBeenLastCalledWith("permission");
      expect(ended).toHaveBeenCalledWith("denied");
    } finally {
      close();
    }
  });

  it.each(["background", "timeout"])(
    "never asks for permission after a slow download ends by %s",
    async (reason) => {
      vi.useFakeTimers();
      const { worker, ended, close } = await openCamera();
      try {
        await vi.advanceTimersByTimeAsync(28_000);
        if (reason === "background")
          document.dispatchEvent(new Event("viread:android-background"));
        else await vi.advanceTimersByTimeAsync(40_000);
        expect(ended).toHaveBeenCalledExactlyOnceWith(
          reason === "background" ? "hidden" : "unavailable",
        );
        worker.send({ type: "ready" });
        await vi.advanceTimersByTimeAsync(1);
        expect(request).not.toHaveBeenCalled();
        expect(worker.terminate).toHaveBeenCalledOnce();
      } finally {
        close();
      }
    },
  );

  it("không tải bộ phân tích hoặc mở camera khi mô phỏng, cần hai lựa chọn và một lần bấm", async () => {
    const query = vi.fn().mockResolvedValue({ state: "prompt" });
    Object.assign(navigator, { permissions: { query } });
    const { unmount } = render(<ComfortLab />);
    fireEvent.click(screen.getByRole("button", { name: "Chớp mắt" }));
    expect(screen.getByText("Không nhắc")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Lại gần" }));
    fireEvent.click(screen.getByRole("button", { name: "Lặp lại sớm" }));
    expect(screen.getByText(/Đang nghỉ giữa hai lần/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Thử với camera/ }));
    const start = screen.getByRole("button", { name: "Bật camera trước" });
    expect(start).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/Ba mẹ đồng ý/));
    expect(start).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/Con muốn thử/));
    expect(start).toBeEnabled();
    expect(query).not.toHaveBeenCalled();
    expect(FakeWorker.instances).toHaveLength(0);
    await act(async () => {
      fireEvent.click(start);
    });
    expect(query).toHaveBeenCalledExactlyOnceWith({ name: "camera" });
    expect(FakeWorker.instances).toHaveLength(1);
    const worker = FakeWorker.instances[0];
    // The Lab should exercise the same browser cache and runtime as a book.
    expect(worker.url).toBe(
      "/reading-comfort/v1/comfort-vision-worker.mjs?v=18",
    );
    expect(worker.options).toEqual({ type: "module", credentials: "omit" });
    expect(request).not.toHaveBeenCalled();
    await act(async () => {
      request.mockRejectedValueOnce(
        new DOMException("denied", "NotAllowedError"),
      );
      worker.send({ type: "ready" });
    });
    expect(screen.getByText(/đã từ chối/)).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Bật camera trước" }),
    ).toBeDisabled();
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ audio: false }),
    );
    unmount();
  });

  it("dừng ngay khi đóng bảng trong lúc đang tải, không hỏi quyền muộn", async () => {
    const { unmount } = render(<ComfortLab />);
    const panel = screen.getByRole("button", { name: /Thử với camera/ });
    fireEvent.click(panel);
    for (const label of screen.getAllByRole("checkbox")) fireEvent.click(label);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Bật camera trước" }));
    });
    const worker = FakeWorker.instances[0];
    fireEvent.click(panel);
    expect(worker.terminate).toHaveBeenCalledOnce();
    worker.send({ type: "ready" });
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(panel);
    expect(
      screen.getByRole("button", { name: "Bật camera trước" }),
    ).toBeDisabled();
    unmount();
  });

  it("dừng luồng trả muộn sau khi đóng hộp thoại", async () => {
    const { track, stream } = mockStream();
    let resolve!: (value: unknown) => void;
    request.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const { close, worker, video, ended } = await openCamera();
    worker.send({ type: "ready" });
    close();
    resolve(stream);
    await Promise.resolve();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(video.srcObject).toBeNull();
    expect(ended).not.toHaveBeenCalled();
    expect(bitmap).not.toHaveBeenCalled();
  });

  it.each([
    [1, 4],
    [4, 1],
  ])("không mở camera ở mức %i luồng, %i GB", async (cores, memory) => {
    vi.stubGlobal("navigator", {
      hardwareConcurrency: cores,
      deviceMemory: memory,
      mediaDevices: { getUserMedia: request },
    });
    const { ended } = await openCamera();
    expect(ended).toHaveBeenCalledWith("slow");
    expect(FakeWorker.instances).toHaveLength(0);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [2, 8],
    [4, 2],
    [2, 2],
  ])(
    "uses a slower cadence without losing distant detail with %i threads and %i GB",
    async (hardwareConcurrency, deviceMemory) => {
      vi.useFakeTimers();
      Object.assign(navigator, { hardwareConcurrency, deviceMemory });
      const { track, stream } = mockStream();
      request.mockResolvedValueOnce(stream);
      const video = prepareVideo(1280, 720);
      const ended = vi.fn();
      const update = vi.fn();
      const close = startComfortCamera(video, { update, ended }, "reader");
      await Promise.resolve();
      const worker = FakeWorker.instances[0];
      expect(worker).toBeDefined();
      expect(request).not.toHaveBeenCalled();
      worker.send({ type: "ready" });
      await vi.advanceTimersByTimeAsync(15);
      expect(request).toHaveBeenCalledWith({
        audio: false,
        video: expect.objectContaining({
          frameRate: { ideal: 4 },
          width: { ideal: 960 },
          facingMode: { exact: "user" },
        }),
      });
      const sample = {
        kind: "partial",
        edge: "distant",
        scale: 0.05,
        aspect: 16 / 9,
        tilt: 1,
        pitch: 0.4,
      };
      for (let index = 1; index <= 7; index++) {
        worker.send({ type: "sample", sample });
        video.currentTime += 0.3;
        await vi.advanceTimersByTimeAsync(220);
        expect(bitmap).toHaveBeenCalledTimes(index);
        await vi.advanceTimersByTimeAsync(80);
        if (index < 7) {
          expect(bitmap).toHaveBeenLastCalledWith(video, {
            resizeWidth: 960,
            resizeHeight: 540,
          });
        }
      }
      expect(update).toHaveBeenCalledWith("limited");
      expect(ended).not.toHaveBeenCalled();
      close();
      expect(track.stop).toHaveBeenCalledOnce();
    },
  );

  it.each(["NotAllowedError", "NotFoundError"] as const)(
    "releases the prepared model without retrying the desktop camera when the prompt fails with %s",
    async (errorName) => {
      Object.assign(navigator, { platform: "Win32", userAgent: "Windows NT" });
      request.mockRejectedValueOnce(new DOMException("Test", errorName));
      const { ended, worker, close, video } = await openCamera("reader");
      try {
        expect(request).not.toHaveBeenCalled();
        worker.send({ type: "ready" });
        await vi.waitFor(() =>
          expect(ended).toHaveBeenCalledExactlyOnceWith(
            errorName === "NotAllowedError" ? "denied" : "unavailable",
          ),
        );
        expect(worker.terminate).toHaveBeenCalledOnce();
        expect(video.srcObject).toBeNull();
        expect(request).toHaveBeenCalledOnce();
        expect(bitmap).not.toHaveBeenCalled();
        worker.send({ type: "ready" });
        await Promise.resolve();
        expect(request).toHaveBeenCalledOnce();
        expect(bitmap).not.toHaveBeenCalled();
      } finally {
        close();
      }
      expect(worker.terminate).toHaveBeenCalledOnce();
    },
  );

  it("thiếu khả năng xử lý tại máy thì không mở luồng camera", async () => {
    vi.stubGlobal("OffscreenCanvas", undefined);
    const { ended } = await openCamera();
    expect(ended).toHaveBeenCalledWith("unsupported");
    expect(FakeWorker.instances).toHaveLength(0);
    expect(request).not.toHaveBeenCalled();
  });

  it("dừng khi tài nguyên không tải được và dọn bộ phân tích", async () => {
    const { ended, worker } = await openCamera();
    worker.send({ type: "unavailable" });
    expect(ended).toHaveBeenCalledWith("unavailable");
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [320, 240, 320, 240],
    [1280, 720, 640, 360],
    [1080, 1920, 360, 640],
  ])(
    "keeps the field of view without upscaling %i × %i",
    async (w, h, rw, rh) => {
      const { track, stream } = mockStream();
      request.mockResolvedValueOnce(stream);
      const video = prepareVideo(w, h);
      const close = startComfortCamera(video, {
        update: vi.fn(),
        ended: vi.fn(),
      });
      await Promise.resolve();
      FakeWorker.instances[0].send({ type: "ready" });
      await vi.waitFor(() => expect(bitmap).toHaveBeenCalledOnce());
      expect(request).toHaveBeenCalledWith({
        audio: false,
        video: expect.objectContaining({
          width: { ideal: 960 },
          height: { ideal: 720 },
          frameRate: { ideal: 6 },
          facingMode: { exact: "user" },
        }),
      });
      expect(bitmap).toHaveBeenCalledWith(video, {
        resizeWidth: rw,
        resizeHeight: rh,
      });
      close();
      expect(track.stop).toHaveBeenCalledOnce();
    },
  );

  it("accepts a Windows webcam without direction metadata after an unsupported facing constraint", async () => {
    Object.assign(navigator, {
      platform: "Win32",
      userAgent: "Windows NT 10.0",
    });
    const { stream, track } = mockStream();
    track.getSettings = () => ({ facingMode: "" });
    request
      .mockRejectedValueOnce(
        Object.assign(new DOMException("camera", "OverconstrainedError"), {
          constraint: "facingMode",
        }),
      )
      .mockResolvedValueOnce(stream);
    const { worker, close, ended } = await openCamera();
    worker.send({ type: "ready" });
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith({
      audio: false,
      video: expect.objectContaining({ facingMode: { ideal: "user" } }),
    });
    expect(ended).not.toHaveBeenCalled();
    close();
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it.each([
    ["Linux armv8l", "Android", "OverconstrainedError", "facingMode"],
    ["Win32", "Windows", "NotAllowedError", "facingMode"],
    ["Win32", "Windows", "OverconstrainedError", "width"],
  ])(
    "never relaxes phone, denied or unrelated constraints (%s, %s, %s, %s)",
    async (platform, userAgent, name, constraint) => {
      Object.assign(navigator, { platform, userAgent });
      request.mockRejectedValueOnce(
        Object.assign(new DOMException("camera", name), { constraint }),
      );
      const { worker, ended } = await openCamera();
      worker.send({ type: "ready" });
      await vi.waitFor(() =>
        expect(ended).toHaveBeenCalledWith(
          name === "NotAllowedError" ? "denied" : "unavailable",
        ),
      );
      expect(request).toHaveBeenCalledOnce();
      expect(bitmap).not.toHaveBeenCalled();
    },
  );

  it.each([
    [1280, 720, 960, 540],
    [720, 1280, 540, 960],
    [640, 480, 640, 480],
  ])(
    "uses native detail on the next frame of a distant reader at %i × %i",
    async (w, h, rw, rh) => {
      vi.useFakeTimers();
      const { track, stream } = mockStream();
      request.mockResolvedValueOnce(stream);
      const video = prepareVideo(w, h);
      const close = startComfortCamera(video, {
        update: vi.fn(),
        ended: vi.fn(),
      });
      await Promise.resolve();
      const worker = FakeWorker.instances[0];
      worker.send({ type: "ready" });
      await vi.advanceTimersByTimeAsync(10);
      const aspect = w / h;
      const far = {
        kind: "partial",
        edge: "distant",
        aspect,
        scale: 0.037 / Math.min(1, aspect),
        tilt: 0,
        pitch: 0.4,
      };
      for (const sample of [{ kind: "missing", issue: "small" }, far, far]) {
        worker.send({ type: "sample", sample });
        video.currentTime += 0.4;
        await vi.advanceTimersByTimeAsync(400);
        expect(bitmap).toHaveBeenLastCalledWith(video, {
          resizeWidth: rw,
          resizeHeight: rh,
        });
      }
      worker.send({ type: "sample", sample: { kind: "multiple" } });
      video.currentTime += 0.4;
      await vi.advanceTimersByTimeAsync(400);
      const normal = Math.min(1, 640 / Math.max(w, h));
      expect(bitmap).toHaveBeenLastCalledWith(video, {
        resizeWidth: Math.round(w * normal),
        resizeHeight: Math.round(h * normal),
      });
      expect(request).toHaveBeenCalledOnce();
      close();
      expect(track.stop).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [720, 1280, 864],
    [360, 640, 640],
    [1280, 720, 640],
    [720, 960, 864],
    [960, 720, 640],
  ])(
    "holds enough detail during an approach on a narrow phone at %i × %i",
    async (width, height, intermediate) => {
      vi.useFakeTimers();
      const { track, stream } = mockStream();
      request.mockResolvedValueOnce(stream);
      const video = prepareVideo(width, height);
      const close = startComfortCamera(video, {
        update: vi.fn(),
        ended: vi.fn(),
      });
      await Promise.resolve();
      const worker = FakeWorker.instances[0];
      worker.send({ type: "ready" });
      await vi.advanceTimersByTimeAsync(10);
      const aspect = width / height;
      const distant = (span: number) => ({
        kind: "partial",
        edge: "distant",
        aspect,
        scale: span / (320 * Math.min(1, aspect)),
        tilt: 0,
        pitch: 0.4,
      });
      for (const [sample, edge] of [
        [distant(12), 960],
        [distant(22), intermediate],
        [distant(25), intermediate],
        [distant(28), 640],
        [distant(25), 640],
        [distant(22), intermediate],
        [{ kind: "multiple" }, 640],
        [{ kind: "missing", issue: "blocked" }, 640],
      ] as const) {
        worker.send({ type: "sample", sample });
        video.currentTime += 0.4;
        await vi.advanceTimersByTimeAsync(400);
        const factor = Math.min(1, edge / Math.max(width, height));
        expect(bitmap).toHaveBeenLastCalledWith(video, {
          resizeWidth: Math.round(width * factor),
          resizeHeight: Math.round(height * factor),
        });
      }
      expect(request).toHaveBeenCalledOnce();
      close();
      expect(track.stop).toHaveBeenCalledOnce();
    },
  );

  it("changes the pixel budget on the next frame without re-opening the camera", async () => {
    vi.useFakeTimers();
    const { track, stream } = mockStream();
    request.mockResolvedValueOnce(stream);
    const { video, worker, close, update } = await openCamera();
    worker.send({ type: "ready" });
    await vi.advanceTimersByTimeAsync(10);
    const face = {
      kind: "face",
      scale: 0.23,
      aspect: 4 / 3,
      tilt: 2,
      pitch: 0.45,
      left: 0.25,
      right: 0.24,
    };
    const sizes = [
      [face, 320],
      [{ ...face, scale: 0.18 }, 320],
      [{ ...face, scale: 0.16 }, 384],
      [{ ...face, scale: 0.18 }, 384],
      [{ ...face, scale: 0.26, aspect: 9 / 16 }, 384],
      [face, 320],
      [{ ...face, scale: 0.105 }, 640],
      [{ ...face, scale: 0.12 }, 640],
      [{ ...face, scale: 0.15 }, 384],
      [{ ...face, scale: 0.13 }, 384],
      [{ ...face, scale: 0.11 }, 640],
      [{ kind: "multiple" }, 640],
      [{ kind: "missing" }, 640],
    ] as const;
    for (const [sample, edge] of sizes) {
      worker.send({ type: "sample", sample });
      video.currentTime += 0.4;
      await vi.advanceTimersByTimeAsync(400);
      expect(bitmap).toHaveBeenLastCalledWith(video, {
        resizeWidth: edge,
        resizeHeight: (edge * 3) / 4,
      });
    }
    expect(update).toHaveBeenCalledWith("multiple");
    expect(request).toHaveBeenCalledOnce();
    expect(worker.postMessage).toHaveBeenCalledTimes(sizes.length + 1);
    close();
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it.each(["visibilitychange", "pagehide", "ended"] as const)(
    "dừng toàn bộ khi nhận %s và không tự bật lại",
    async (event) => {
      const { track, stream } = mockStream();
      request.mockResolvedValueOnce(stream);
      const { video, ended, worker } = await openCamera();
      worker.send({ type: "ready" });
      await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledOnce());
      expect(bitmap).toHaveBeenCalledWith(video, {
        resizeWidth: 640,
        resizeHeight: 480,
      });
      if (event === "ended") track.dispatchEvent(new Event("ended"));
      else if (event === "pagehide")
        window.dispatchEvent(new Event("pagehide"));
      else {
        hidden = true;
        document.dispatchEvent(new Event("visibilitychange"));
        hidden = false;
        document.dispatchEvent(new Event("visibilitychange"));
      }
      expect(track.stop).toHaveBeenCalledOnce();
      expect(worker.terminate).toHaveBeenCalledOnce();
      expect(video.srcObject).toBeNull();
      expect(ended).toHaveBeenCalledWith(
        event === "ended" ? "unavailable" : "hidden",
      );
      expect(request).toHaveBeenCalledOnce();
    },
  );

  it("calibrates on fresh frames even when inference needs 1100 ms on a slow device", async () => {
    vi.useFakeTimers();
    const { stream } = mockStream();
    request.mockResolvedValueOnce(stream);
    const { video, update, worker, ended, close } = await openCamera();
    worker.send({ type: "ready" });
    const face = {
      kind: "face",
      aspect: 4 / 3,
      scale: 0.19,
      tilt: 0,
      pitch: 0.45,
      left: 0.2,
      right: 0.2,
    };
    for (let i = 0; i < 7; i++) {
      await vi.advanceTimersByTimeAsync(1100);
      expect(worker.postMessage).toHaveBeenCalledTimes(i + 1);
      worker.send({ type: "sample", sample: face });
      video.currentTime += 1.18;
      await vi.advanceTimersByTimeAsync(80);
    }
    expect(update).toHaveBeenLastCalledWith("ready");
    expect(ended).not.toHaveBeenCalled();
    close();
  });

  it.each([
    ["reader", 30_000],
    ["lab", 120_000],
  ] as const)(
    "stops %s after %i ms without a reliable reference, even on changing frames",
    async (context, limit) => {
      vi.useFakeTimers();
      const { stream, track } = mockStream();
      request.mockResolvedValueOnce(stream);
      const { video, worker, ended, close } = await openCamera(context);
      try {
        // Waiting for the model and permission is not lost tracking time.
        await vi.advanceTimersByTimeAsync(25_000);
        worker.send({ type: "ready" });
        await vi.advanceTimersByTimeAsync(0);
        const gaps = [
          { kind: "lighting" },
          { kind: "missing" },
          { kind: "multiple" },
          { kind: "partial", aspect: 4 / 3, scale: 0.15 },
          {
            kind: "partial",
            aspect: 4 / 3,
            scale: 0.06,
            edge: "distant",
            tilt: 0,
            pitch: 0.46,
          },
        ];
        let answered = 0;
        for (let elapsed = 0; elapsed < limit; elapsed += 200) {
          if (worker.postMessage.mock.calls.length > answered) {
            worker.send({
              type: "sample",
              sample: gaps[answered++ % gaps.length],
            });
          }
          video.currentTime += 0.2;
          await vi.advanceTimersByTimeAsync(199);
          expect(ended).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
        }
        expect(answered).toBeGreaterThan(50);
        expect(ended).toHaveBeenCalledExactlyOnceWith("untracked");
        expect(track.stop).toHaveBeenCalledOnce();
        expect(worker.terminate).toHaveBeenCalledOnce();
        expect(video.srcObject).toBeNull();
        const calls = worker.postMessage.mock.calls.length;
        worker.send({ type: "ready" });
        await vi.advanceTimersByTimeAsync(121_000);
        expect(worker.postMessage).toHaveBeenCalledTimes(calls);
        expect(ended).toHaveBeenCalledOnce();
        expect(request).toHaveBeenCalledOnce();
      } finally {
        close();
      }
    },
  );

  it("keeps a distant reader across brief losses and starts a fresh timeout only after leaving", async () => {
    vi.useFakeTimers();
    Object.assign(navigator, { hardwareConcurrency: 2, deviceMemory: 2 });
    const { stream, track } = mockStream();
    request.mockResolvedValueOnce(stream);
    const { video, worker, update, ended, close } = await openCamera("reader");
    try {
      worker.send({ type: "ready" });
      await vi.advanceTimersByTimeAsync(0);
      const far = {
        kind: "partial",
        edge: "distant",
        aspect: 4 / 3,
        scale: 0.055,
        tilt: 0,
        pitch: 0.42,
      };
      let answered = 0;
      for (let ms = 0; ms < 90_000; ms += 300) {
        if (worker.postMessage.mock.calls.length > answered) {
          answered++;
          const visible =
            (ms >= 20_000 && ms < 27_000) || (ms >= 39_000 && ms < 60_000);
          worker.send({
            type: "sample",
            sample: visible ? far : { kind: "missing" },
          });
        }
        video.currentTime += 0.3;
        await vi.advanceTimersByTimeAsync(300);
        if (ms < 89_700) expect(track.stop).not.toHaveBeenCalled();
      }
      await vi.advanceTimersByTimeAsync(650);
      expect(update).toHaveBeenCalledWith("limited");
      expect(ended).toHaveBeenCalledExactlyOnceWith("untracked");
      expect(track.stop).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledOnce();
    } finally {
      close();
    }
  });

  it("stops a camera replaying the same picture even when its video clock advances", async () => {
    vi.useFakeTimers();
    const { stream, track } = mockStream();
    request.mockResolvedValueOnce(stream);
    const { video, worker, ended, update, close } = await openCamera();
    try {
      worker.send({ type: "ready" });
      await vi.advanceTimersByTimeAsync(1);
      worker.send({ type: "sample", sample: { kind: "missing" } });
      update.mockClear();
      for (let i = 1; i <= 12 && !ended.mock.calls.length; i++) {
        video.currentTime += 0.4;
        await vi.advanceTimersByTimeAsync(400);
        expect(worker.postMessage).toHaveBeenCalledTimes(i + 1);
        worker.send({
          type: "sample",
          sample: { kind: "missing", unchanged: true },
        });
        if (i < 10) expect(ended).not.toHaveBeenCalled();
      }
      expect(update).not.toHaveBeenCalled();
      expect(ended).toHaveBeenCalledWith("frozen");
      expect(track.stop).toHaveBeenCalledOnce();
      expect(worker.terminate).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledOnce();
    } finally {
      close();
    }
  });

  it("accepts fresh pictures again after brief duplicates without opening another stream", async () => {
    vi.useFakeTimers();
    const { stream, track } = mockStream();
    request.mockResolvedValueOnce(stream);
    const { video, worker, ended, update, close } = await openCamera();
    try {
      worker.send({ type: "ready" });
      await vi.advanceTimersByTimeAsync(1);
      update.mockClear();
      for (let i = 0; i < 19; i++) {
        if (i) {
          video.currentTime += 0.4;
          await vi.advanceTimersByTimeAsync(400);
        }
        expect(worker.postMessage).toHaveBeenCalledTimes(i + 1);
        const sample =
          i % 8 === 0
            ? { kind: "lighting" }
            : { kind: "missing", unchanged: true };
        worker.send({ type: "sample", sample });
      }
      expect(update.mock.calls).toEqual([
        ["lighting"],
        ["lighting"],
        ["lighting"],
      ]);
      expect(ended).not.toHaveBeenCalled();
      expect(track.stop).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledOnce();
    } finally {
      close();
    }
  });

  it("releases the camera instead of keeping a permanently stale stream active", async () => {
    vi.useFakeTimers();
    const { stream, track } = mockStream();
    request.mockResolvedValueOnce(stream);
    const { video, worker, ended } = await openCamera();
    worker.send({ type: "ready" });
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(2000);
      worker.send({ type: "sample", sample: { kind: "missing" } });
      video.currentTime += 2.08;
      await vi.advanceTimersByTimeAsync(80);
    }
    expect(ended).toHaveBeenCalledWith("slow");
    expect(track.stop).toHaveBeenCalledOnce();
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it("trên máy chậm chỉ chuyển một khung, hết hạn thì giải phóng camera", async () => {
    vi.useFakeTimers();
    const { track, stream } = mockStream();
    request.mockResolvedValueOnce(stream);
    const { ended, worker } = await openCamera();
    worker.send({ type: "ready" });
    await vi.advanceTimersByTimeAsync(3_800);
    expect(worker.postMessage).toHaveBeenCalledOnce();
    expect(bitmap).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(300);
    expect(ended).toHaveBeenCalledWith("slow");
    expect(track.stop).toHaveBeenCalledOnce();
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it("không lấy lặp một hình bị đứng làm bằng chứng nheo mắt liên tục", async () => {
    vi.useFakeTimers();
    const { track, stream } = mockStream();
    request.mockResolvedValueOnce(stream);
    const { ended, worker } = await openCamera();
    worker.send({ type: "ready" });
    await vi.advanceTimersByTimeAsync(20);
    worker.send({ type: "sample", sample: { kind: "missing" } });
    await vi.advanceTimersByTimeAsync(4_500);
    expect(bitmap).toHaveBeenCalledOnce();
    expect(ended).toHaveBeenCalledWith("slow");
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it("hết thời gian chờ quyền thì không phân tích luồng đến muộn", async () => {
    vi.useFakeTimers();
    const { track, stream } = mockStream();
    let resolve!: (value: unknown) => void;
    request.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const { ended, worker, video } = await openCamera();
    worker.send({ type: "ready" });
    await vi.advanceTimersByTimeAsync(46_000);
    expect(ended).toHaveBeenCalledWith("slow");
    expect(worker.terminate).toHaveBeenCalledOnce();
    resolve(stream);
    await Promise.resolve();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(ended).toHaveBeenCalledOnce();
    expect(video.srcObject).toBeNull();
    expect(bitmap).not.toHaveBeenCalled();
  });

  it("không coi đồng hồ video đang chạy là hình mới khi khung hiển thị đứng", async () => {
    vi.useFakeTimers();
    const { stream, track } = mockStream();
    request.mockResolvedValueOnce(stream);
    const { video, worker, ended } = await openCamera();
    const quality = vi.fn(() => ({ totalVideoFrames: 5 }));
    Object.defineProperty(video, "getVideoPlaybackQuality", { value: quality });
    worker.send({ type: "ready" });
    await vi.advanceTimersByTimeAsync(10);
    worker.send({ type: "sample", sample: { kind: "missing" } });
    for (let index = 1; index <= 11; index++) {
      video.currentTime = index * 0.4;
      await vi.advanceTimersByTimeAsync(400);
    }
    expect(bitmap).toHaveBeenCalledOnce();
    expect(ended).toHaveBeenCalledWith("slow");
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it("takes the first fresh frame after the timer, without duplicate work or a 400 ms penalty", async () => {
    vi.useFakeTimers();
    const { stream } = mockStream();
    request.mockResolvedValueOnce(stream);
    const { video, worker, ended, close } = await openCamera();
    let signal!: VideoFrameRequestCallback;
    Object.defineProperty(video, "requestVideoFrameCallback", {
      value: (cb: VideoFrameRequestCallback) => {
        signal = cb;
        return 1;
      },
    });
    worker.send({ type: "ready" });
    await vi.advanceTimersByTimeAsync(125);
    worker.send({
      type: "sample",
      sample: { kind: "missing", issue: "small" },
    });
    await vi.advanceTimersByTimeAsync(120);
    expect(bitmap).toHaveBeenCalledTimes(1);
    video.currentTime = 0.245;
    signal(245, { mediaTime: 0.245 } as VideoFrameCallbackMetadata);
    await vi.advanceTimersByTimeAsync(1);
    expect(bitmap).toHaveBeenCalledTimes(2);
    video.currentTime = 0.3;
    signal(300, { mediaTime: 0.3 } as VideoFrameCallbackMetadata);
    await vi.advanceTimersByTimeAsync(550);
    expect(bitmap).toHaveBeenCalledTimes(2);
    worker.send({ type: "sample", sample: { kind: "missing" } });
    await vi.advanceTimersByTimeAsync(79);
    expect(bitmap).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(bitmap).toHaveBeenCalledTimes(3);
    expect(ended).not.toHaveBeenCalled();
    close();
  });

  it("keeps a quiet interval during reading and never revives a stopped late frame", async () => {
    vi.useFakeTimers();
    const { stream, track } = mockStream();
    request.mockResolvedValueOnce(stream);
    const video = prepareVideo();
    let signal!: VideoFrameRequestCallback;
    Object.defineProperty(video, "requestVideoFrameCallback", {
      value: (cb: VideoFrameRequestCallback) => {
        signal = cb;
        return 1;
      },
    });
    const close = startComfortCamera(
      video,
      { update: vi.fn(), ended: vi.fn() },
      "reader",
    );
    await Promise.resolve();
    const worker = FakeWorker.instances[0];
    worker.send({ type: "ready" });
    await vi.advanceTimersByTimeAsync(30);
    worker.send({ type: "sample", sample: { kind: "missing" } });
    await vi.advanceTimersByTimeAsync(210);
    video.currentTime = 0.24;
    signal(240, { mediaTime: 0.24 } as VideoFrameCallbackMetadata);
    await vi.advanceTimersByTimeAsync(159);
    expect(bitmap).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(bitmap).toHaveBeenCalledTimes(2);
    worker.send({ type: "sample", sample: { kind: "missing" } });
    await vi.advanceTimersByTimeAsync(420);
    close();
    video.currentTime = 0.85;
    signal(850, { mediaTime: 0.85 } as VideoFrameCallbackMetadata);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(bitmap).toHaveBeenCalledTimes(2);
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it("không chụp lặp khi trình duyệt chưa báo có khung mới dù đồng hồ vẫn chạy", async () => {
    vi.useFakeTimers();
    const { stream, track } = mockStream();
    request.mockResolvedValueOnce(stream);
    const { video, worker, ended } = await openCamera();
    const cancel = vi.fn();
    Object.defineProperties(video, {
      requestVideoFrameCallback: { value: () => 91 },
      cancelVideoFrameCallback: { value: cancel },
    });
    let dropped = 0;
    Object.defineProperty(video, "getVideoPlaybackQuality", {
      value: () => ({
        totalVideoFrames: 4 + dropped,
        droppedVideoFrames: dropped,
      }),
    });
    worker.send({ type: "ready" });
    await vi.advanceTimersByTimeAsync(10);
    worker.send({ type: "sample", sample: { kind: "missing" } });
    for (let index = 1; index <= 11; index++) {
      dropped++;
      video.currentTime = index * 0.4;
      await vi.advanceTimersByTimeAsync(400);
    }
    expect(bitmap).toHaveBeenCalledOnce();
    expect(ended).toHaveBeenCalledWith("slow");
    expect(track.stop).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledWith(91);
  });

  it("dùng được khung mới của video ẩn dù không vẽ lên màn hình", async () => {
    vi.useFakeTimers();
    const { stream } = mockStream();
    request.mockResolvedValueOnce(stream);
    const { video, worker, ended, close } = await openCamera();
    let signal!: VideoFrameRequestCallback;
    const cancel = vi.fn();
    let total = 4;
    Object.defineProperties(video, {
      requestVideoFrameCallback: {
        value: (cb: VideoFrameRequestCallback) => {
          signal = cb;
          return total;
        },
      },
      cancelVideoFrameCallback: { value: cancel },
      getVideoPlaybackQuality: {
        value: () => ({
          totalVideoFrames: total,
          droppedVideoFrames: total - 1,
        }),
      },
    });
    worker.send({ type: "ready" });
    await vi.advanceTimersByTimeAsync(10);
    worker.send({ type: "sample", sample: { kind: "missing" } });
    total = 8;
    video.currentTime = 0.4;
    signal(180, {
      mediaTime: 0.18,
      presentedFrames: 2,
    } as VideoFrameCallbackMetadata);
    await vi.advanceTimersByTimeAsync(400);
    expect(bitmap).toHaveBeenCalledTimes(2);
    expect(ended).not.toHaveBeenCalled();
    close();
    expect(cancel).toHaveBeenCalledWith(8);
  });

  it("vẫn xử lý hình thật khi trình duyệt không trả số khung", async () => {
    vi.useFakeTimers();
    const { stream } = mockStream();
    request.mockResolvedValueOnce(stream);
    const { video, worker, ended, close } = await openCamera();
    Object.defineProperty(video, "getVideoPlaybackQuality", {
      value: () => undefined,
    });
    worker.send({ type: "ready" });
    await vi.advanceTimersByTimeAsync(10);
    worker.send({ type: "sample", sample: { kind: "missing" } });
    video.currentTime = 0.4;
    await vi.advanceTimersByTimeAsync(400);
    expect(bitmap).toHaveBeenCalledTimes(2);
    expect(ended).not.toHaveBeenCalled();
    close();
  });

  it("nguồn bị ngắt giữa chừng thì bỏ cả kết quả đang xử lý", async () => {
    const { track, stream } = mockStream();
    request.mockResolvedValueOnce(stream);
    const { ended, worker, update } = await openCamera();
    worker.send({ type: "ready" });
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledOnce());
    track.dispatchEvent(new Event("mute"));
    worker.send({ type: "sample", sample: { kind: "missing" } });
    expect(ended).toHaveBeenCalledWith("unavailable");
    expect(track.stop).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalledWith("missing");
  });

  it("không phân tích camera sau nếu thiết bị trả nhầm nguồn", async () => {
    const { track, stream } = mockStream();
    track.getSettings = () => ({ facingMode: "environment" });
    request.mockResolvedValueOnce(stream);
    const { ended, worker } = await openCamera();
    worker.send({ type: "ready" });
    await Promise.resolve();
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        audio: false,
        video: expect.objectContaining({ facingMode: { exact: "user" } }),
      }),
    );
    expect(ended).toHaveBeenCalledWith("unavailable");
    expect(bitmap).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalledOnce();
  });
});
