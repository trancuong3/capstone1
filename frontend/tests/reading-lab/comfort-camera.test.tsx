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

function prepareVideo() {
  const video = document.createElement("video");
  Object.defineProperties(video, {
    videoWidth: { value: 640 },
    videoHeight: { value: 480 },
    readyState: { value: 4 },
  });
  return video;
}

async function openCamera() {
  const video = prepareVideo();
  const update = vi.fn();
  const ended = vi.fn();
  const close = startComfortCamera(video, { update, ended });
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
  it("không tải bộ phân tích hoặc mở camera khi mô phỏng, cần hai lựa chọn và một lần bấm", async () => {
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
    expect(FakeWorker.instances).toHaveLength(0);
    await act(async () => {
      fireEvent.click(start);
    });
    expect(FakeWorker.instances).toHaveLength(1);
    const worker = FakeWorker.instances[0];
    expect(worker.url).toBe("/reading-lab-assets/comfort-vision-worker.mjs");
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

  it("không tự khởi động trên máy yếu", async () => {
    vi.stubGlobal("navigator", {
      hardwareConcurrency: 2,
      mediaDevices: { getUserMedia: request },
    });
    const { ended } = await openCamera();
    expect(ended).toHaveBeenCalledWith("slow");
    expect(FakeWorker.instances).toHaveLength(0);
    expect(request).not.toHaveBeenCalled();
  });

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

  it.each(["visibilitychange", "pagehide", "ended"] as const)(
    "dừng toàn bộ khi nhận %s và không tự bật lại",
    async (event) => {
      const { track, stream } = mockStream();
      request.mockResolvedValueOnce(stream);
      const { video, ended, worker } = await openCamera();
      worker.send({ type: "ready" });
      await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledOnce());
      expect(bitmap).toHaveBeenCalledWith(video, {
        resizeWidth: 320,
        resizeHeight: 240,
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
