import {
  ComfortMonitor,
  type ComfortSample,
  type ComfortStatus,
  type RepeatedComfortReason,
} from "./comfort-monitor";

export type CameraFailure =
  "unsupported" | "slow" | "denied" | "unavailable" | "hidden";
export type CameraStep = "loading" | "permission" | "starting" | ComfortStatus;
type WorkerMessage =
  | { type: "ready" }
  | { type: "unavailable" }
  | { type: "sample"; sample: ComfortSample };

interface CameraCallbacks {
  update(step: CameraStep): void;
  ended(reason: CameraFailure): void;
  repeated?(reason: RepeatedComfortReason): void;
}

const INTERVAL_MS = 400;
const FRAME_TIMEOUT_MS = 4_000;
const START_TIMEOUT_MS = 20_000;
const MODEL_WORKER = "/reading-lab-assets/comfort-vision-worker.mjs";

/** Called only from the two-consent start button. The returned disposer is
 * synchronous, including during model startup or a browser permission dialog.
 */
export function startComfortCamera(
  video: HTMLVideoElement,
  callbacks: CameraCallbacks,
  context: "lab" | "reader" = "lab",
) {
  let stopped = false;
  let stream: MediaStream | null = null;
  let worker: Worker | null = null;
  let timer: number | undefined;
  let frameAt = 0;
  let lastMediaTime = -1;
  const monitor = new ComfortMonitor(callbacks.repeated);
  let permissionRequested = false;
  let pendingFrame = false;

  function stop() {
    if (stopped) return;
    stopped = true;
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisibility);
    document.removeEventListener("viread:android-background", onHide);
    document.removeEventListener("freeze", onHide);
    window.removeEventListener("pagehide", onHide);
    worker?.terminate();
    worker = null;
    for (const track of stream?.getTracks() ?? []) {
      track.removeEventListener("ended", onTrackEnded);
      track.stop();
    }
    stream = null;
    video.pause();
    video.srcObject = null;
  }

  function finish(reason: CameraFailure) {
    if (stopped) return;
    stop();
    callbacks.ended(reason);
  }
  function onVisibility() {
    if (document.hidden) onHide();
  }
  function onHide() {
    finish("hidden");
  }
  function onTrackEnded() {
    finish("unavailable");
  }

  function timeout(ms: number) {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => finish("slow"), ms);
  }

  async function capture() {
    if (stopped || !worker) return;
    if (document.hidden) return onHide();
    if (!video.videoWidth || !video.videoHeight || video.readyState < 2)
      return finish("unavailable");
    // A frozen preview is not fresh evidence of a sustained change.
    if (video.currentTime === lastMediaTime) {
      if (performance.now() - frameAt >= FRAME_TIMEOUT_MS)
        return finish("slow");
      timer = window.setTimeout(capture, INTERVAL_MS);
      return;
    }
    lastMediaTime = video.currentTime;
    frameAt = performance.now();
    timeout(FRAME_TIMEOUT_MS);
    let frame: ImageBitmap | null = null;
    try {
      const factor = Math.min(
        1,
        320 / Math.max(video.videoWidth, video.videoHeight),
      );
      frame = await createImageBitmap(video, {
        resizeWidth: Math.max(1, Math.round(video.videoWidth * factor)),
        resizeHeight: Math.max(1, Math.round(video.videoHeight * factor)),
      });
      if (stopped || !worker) return;
      if (document.hidden) return onHide();
      pendingFrame = true;
      worker.postMessage({ type: "frame", frame, time: frameAt }, [frame]);
      frame = null; // Ownership transferred, closed in the dedicated worker.
    } catch {
      finish("unavailable");
    } finally {
      frame?.close();
    }
  }

  async function askPermission() {
    if (stopped || document.hidden) return onHide();
    window.clearTimeout(timer);
    callbacks.update("permission");
    try {
      const acquired = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { exact: "user" },
          width: { ideal: 320 },
          height: { ideal: 240 },
          frameRate: { ideal: 6, max: 12 },
        },
      });
      if (stopped || document.hidden) {
        acquired.getTracks().forEach((track) => track.stop());
        return onHide();
      }
      stream = acquired;
      const track = stream.getVideoTracks()[0];
      if (
        !track ||
        track.readyState !== "live" ||
        track.getSettings?.().facingMode === "environment"
      )
        return finish("unavailable");
      track.addEventListener("ended", onTrackEnded);
      callbacks.update("starting");
      timeout(START_TIMEOUT_MS);
      video.srcObject = stream;
      await video.play();
      if (!stopped) void capture();
    } catch (error) {
      finish(
        error instanceof DOMException && error.name === "NotAllowedError"
          ? "denied"
          : "unavailable",
      );
    }
  }

  function start() {
    if (stopped || document.hidden) return onHide();
    const memory = (navigator as Navigator & { deviceMemory?: number })
      .deviceMemory;
    if (
      !window.isSecureContext ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof createImageBitmap !== "function" ||
      typeof Worker !== "function" ||
      typeof OffscreenCanvas !== "function"
    )
      return finish("unsupported");
    if (
      (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 2) ||
      (memory !== undefined && memory <= 2)
    )
      return finish("slow");

    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("viread:android-background", onHide);
    document.addEventListener("freeze", onHide);
    window.addEventListener("pagehide", onHide);
    callbacks.update("loading");
    timeout(START_TIMEOUT_MS);
    try {
      worker = new Worker(
        context === "reader"
          ? "/reading-comfort/v1/comfort-vision-worker.mjs"
          : MODEL_WORKER,
        {
          type: "module",
          credentials: "omit",
        },
      );
      worker.onerror = (event) => {
        event.preventDefault();
        finish("unavailable");
      };
      worker.onmessageerror = () => finish("unavailable");
      worker.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
        if (stopped) return;
        if (document.hidden) return onHide();
        if (data.type === "ready" && !permissionRequested) {
          permissionRequested = true;
          return void askPermission();
        }
        if (data.type !== "sample" || !pendingFrame || !stream)
          return finish("unavailable");
        pendingFrame = false;
        window.clearTimeout(timer);
        callbacks.update(monitor.observe(data.sample, frameAt));
        if (stopped) return;
        timer = window.setTimeout(
          capture,
          Math.max(0, INTERVAL_MS - (performance.now() - frameAt)),
        );
      };
    } catch {
      finish("unavailable");
    }
  }

  // The owner can store the disposer before a capability check fails.
  queueMicrotask(start);
  return stop;
}
