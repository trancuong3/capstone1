import {
  MAX_COMFORT_EDGE,
  START_COMFORT_EDGE,
  nextComfortEdge,
  type ComfortEdge,
} from "./comfort-frame-size";
import {
  ComfortMonitor,
  MAX_INFERENCE_MS,
  type ComfortSample,
  type ComfortPreview,
  type ComfortStatus,
  type RepeatedComfortReason,
} from "./comfort-monitor";

export type CameraFailure =
  | "unsupported"
  | "slow"
  | "denied"
  | "unavailable"
  | "hidden"
  | "frozen"
  | "untracked";
export type CameraStep = "loading" | "permission" | "starting" | ComfortStatus;
type WorkerMessage =
  | { type: "ready" }
  | { type: "unavailable" }
  | { type: "sample"; sample: ComfortSample };

interface CameraCallbacks {
  update(step: CameraStep): void;
  preview?(feedback: ComfortPreview): void;
  ended(reason: CameraFailure): void;
  repeated?(reason: RepeatedComfortReason): void;
}

const INTERVAL_MS = 400;
const ACTIVE_INTERVAL_MS = 200;
const MIN_RECOVERY_MS = 80;
const FRAME_TIMEOUT_MS = 4_000;
// The reader hides tracking gaps. Do not keep capturing indefinitely if
// framing never settles or the reader walks away. Allow time in the Lab
// for an adult to adjust the angle while watching the live preview.
const READER_NO_SIGNAL_MS = 30_000;
const LAB_NO_SIGNAL_MS = 120_000;
// Even compressed, the first transfer takes tens of seconds at 1 Mbps.
// Only this background step may take longer. No camera has been requested
// and the book stays usable.
const MODEL_LOAD_TIMEOUT_MS = 65_000;
const PERMISSION_CHECK_MS = 150;
const VIDEO_START_TIMEOUT_MS = 20_000;
const PERMISSION_TIMEOUT_MS = 45_000;
// Lab and book share the same verified worker and HTTP cache. A session
// still owns its detector, camera permission, calibration and cleanup.
const MODEL_WORKER = "/reading-comfort/v1/comfort-vision-worker.mjs?v=17";

/** Called only from the two-consent start button. The returned disposer is
 * synchronous, including during model startup or a browser permission dialog.
 */
export function startComfortCamera(
  video: HTMLVideoElement,
  callbacks: CameraCallbacks,
  context: "lab" | "reader" = "lab",
) {
  let stopped = false;
  let edge: ComfortEdge = START_COMFORT_EDGE;
  let stream: MediaStream | null = null;
  let worker: Worker | null = null;
  let timer: number | undefined;
  let awaitingSignal: number | undefined;
  let frameAt = 0;
  let lastDistinctAt = 0;
  let previousInferenceMs = 0;
  let staleSamples = 0;
  let lastMediaTime = -1;
  let lastFrameCount = 0;
  let waitingForFrame: number | undefined;
  let captureDue = false;
  const monitor = new ComfortMonitor(callbacks.repeated);
  let permissionRequested = false;
  let pendingFrame = false;
  let conserveResources = false;

  function stop() {
    if (stopped) return;
    stopped = true;
    window.clearTimeout(timer);
    window.clearTimeout(awaitingSignal);
    if (waitingForFrame !== undefined) {
      video.cancelVideoFrameCallback?.(waitingForFrame);
      waitingForFrame = undefined;
    }
    document.removeEventListener("visibilitychange", onVisibility);
    document.removeEventListener("viread:android-background", onHide);
    document.removeEventListener("freeze", onHide);
    window.removeEventListener("pagehide", onHide);
    worker?.terminate();
    worker = null;
    for (const track of stream?.getTracks() ?? []) {
      track.removeEventListener("ended", onTrackEnded);
      track.removeEventListener("mute", onTrackEnded);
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

  function checkSignal(status: ComfortStatus) {
    // A stable distant reference is useful even when eyelids are unresolved.
    // A single face during calibration is insufficient to renew this limit.
    switch (status) {
      case "calibrating":
      case "framing":
      case "multiple":
      case "missing":
      case "lighting":
        awaitingSignal ??= window.setTimeout(
          () => finish("untracked"),
          context === "reader" ? READER_NO_SIGNAL_MS : LAB_NO_SIGNAL_MS,
        );
        break;
      default:
        if (awaitingSignal !== undefined) {
          window.clearTimeout(awaitingSignal);
          awaitingSignal = undefined;
        }
    }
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

  function timeout(ms: number, reason: CameraFailure = "slow") {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => finish(reason), ms);
  }

  async function capture() {
    if (stopped || !worker) return;
    if (document.hidden) return onHide();
    if (!video.videoWidth || !video.videoHeight || video.readyState < 2)
      return finish("unavailable");
    // Chromium can mark *all* frames of an invisible preview as dropped
    // even as their pixels change. Wait for one fresh frame between captures.
    // On older browsers fall back to total frames and the live media clock.
    let frameCount = 0;
    if (typeof video.requestVideoFrameCallback !== "function") {
      try {
        frameCount = video.getVideoPlaybackQuality?.()?.totalVideoFrames ?? 0;
      } catch {
        // Some embedded browsers expose an unimplemented quality API.
      }
    }
    if (
      waitingForFrame !== undefined ||
      !Number.isFinite(video.currentTime) ||
      video.currentTime <= lastMediaTime ||
      (lastFrameCount > 0 && frameCount <= lastFrameCount)
    ) {
      const remaining = FRAME_TIMEOUT_MS - (performance.now() - frameAt);
      if (remaining <= 0) return finish("slow");
      // A 5–6 fps webcam can deliver its next frame just after our timer.
      // Let that frame wake us instead of losing another 400 ms. Never
      // enqueue work while frame analysis or the recovery timer is active.
      if (waitingForFrame !== undefined) {
        captureDue = true;
        timeout(remaining);
      } else {
        timer = window.setTimeout(capture, Math.min(100, remaining));
      }
      return;
    }
    lastFrameCount = frameCount;
    lastMediaTime = video.currentTime;
    frameAt = performance.now();
    timeout(FRAME_TIMEOUT_MS);
    let frame: ImageBitmap | null = null;
    try {
      waitingForFrame = video.requestVideoFrameCallback?.(() => {
        waitingForFrame = undefined;
        if (captureDue && !stopped) {
          captureDue = false;
          window.clearTimeout(timer);
          void capture();
        }
      });
      const factor = Math.min(
        1,
        edge / Math.max(video.videoWidth, video.videoHeight),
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
    // An ignored prompt need not resolve. Free the model and stop any
    // late stream, without blocking the book or starting another request.
    timeout(PERMISSION_TIMEOUT_MS);
    callbacks.update("permission");
    try {
      const videoOptions = {
        width: { ideal: MAX_COMFORT_EDGE },
        height: { ideal: (MAX_COMFORT_EDGE * 3) / 4 },
        // Some integrated cameras only offer 15 or 30 fps. Sample at our
        // own lower cadence without excluding those cameras at startup.
        frameRate: { ideal: conserveResources ? 4 : 6 },
      };
      let acquired: MediaStream;
      try {
        acquired = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { ...videoOptions, facingMode: { exact: "user" } },
        });
      } catch (error) {
        // A laptop webcam can have no facing metadata. Only an unsatisfiable
        // direction on a desktop may retry. Never retry a permission denial.
        const desktop =
          /^(Win|Mac|Linux (x86|i686))/.test(navigator.platform) &&
          !/Android|Mobile|iPhone|iPad/i.test(navigator.userAgent) &&
          !(navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
        if (
          stopped ||
          document.hidden ||
          !desktop ||
          !(error instanceof DOMException) ||
          error.name !== "OverconstrainedError" ||
          !("constraint" in error) ||
          error.constraint !== "facingMode"
        )
          throw error;
        acquired = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { ...videoOptions, facingMode: { ideal: "user" } },
        });
      }
      if (stopped || document.hidden) {
        acquired.getTracks().forEach((track) => track.stop());
        return onHide();
      }
      stream = acquired;
      const track = stream.getVideoTracks()[0];
      const direction = track?.getSettings?.().facingMode;
      if (
        !track ||
        track.readyState !== "live" ||
        (direction && direction !== "user")
      )
        return finish("unavailable");
      track.addEventListener("ended", onTrackEnded);
      track.addEventListener("mute", onTrackEnded);
      callbacks.update("starting");
      timeout(VIDEO_START_TIMEOUT_MS);
      video.srcObject = stream;
      await video.play();
      if (!stopped) {
        checkSignal("calibrating");
        void capture();
      }
    } catch (error) {
      finish(
        error instanceof DOMException && error.name === "NotAllowedError"
          ? "denied"
          : "unavailable",
      );
    }
  }

  async function start() {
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
      (navigator.hardwareConcurrency && navigator.hardwareConcurrency < 2) ||
      (memory !== undefined && memory < 2)
    )
      return finish("slow");

    // The browser reports coarse, sometimes reduced hardware hints. Give a
    // two-thread or 2 GiB device a bounded trial after consent. Keep distant
    // detail, leave more time for the book, and stop on measured stalls.
    conserveResources = navigator.hardwareConcurrency === 2 || memory === 2;
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("viread:android-background", onHide);
    document.addEventListener("freeze", onHide);
    window.addEventListener("pagehide", onHide);
    callbacks.update("loading");
    // A blocked browser would otherwise download the whole model just to
    // reject getUserMedia. Query only after both consents and the start tap.
    // Unsupported or stalled queries leave the browser prompt in charge.
    if (stopped) return;
    // stop() clears the camera watchdog. This separate deadline must still
    // settle the await if the browser retains a never-resolving query.
    let queryTimer: number | undefined;
    try {
      if (navigator.permissions?.query) {
        const status = await Promise.race([
          navigator.permissions.query({ name: "camera" as PermissionName }),
          new Promise<undefined>((resolve) => {
            queryTimer = window.setTimeout(resolve, PERMISSION_CHECK_MS);
          }),
        ]);
        if (status?.state === "denied") return finish("denied");
      }
    } catch {
      // Some browsers support Permissions but not the camera descriptor.
    } finally {
      window.clearTimeout(queryTimer);
    }
    if (stopped || document.hidden) return onHide();
    timeout(MODEL_LOAD_TIMEOUT_MS, "unavailable");
    try {
      worker = new Worker(MODEL_WORKER, {
        type: "module",
        credentials: "omit",
      });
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
        const elapsed = performance.now() - frameAt;
        // Discard late decisions. A single long frame can be startup cost,
        // but an unusably slow device should never keep the camera on forever.
        staleSamples = elapsed > MAX_INFERENCE_MS ? staleSamples + 1 : 0;
        if (staleSamples >= 3) return finish("slow");
        if (data.sample.kind === "missing" && data.sample.unchanged) {
          // A live media clock can advance while the picture stays frozen.
          // Do not renew the deadline, count a pose, or change resolution.
          const remaining =
            FRAME_TIMEOUT_MS - (performance.now() - lastDistinctAt);
          if (remaining <= 0) return finish("frozen");
          timer = window.setTimeout(
            capture,
            Math.min(remaining, conserveResources ? 600 : INTERVAL_MS),
          );
          return;
        }
        lastDistinctAt = frameAt;
        const sample: ComfortSample = staleSamples
          ? { kind: "missing" }
          : data.sample;
        if (!staleSamples) edge = nextComfortEdge(edge, sample);
        const status = monitor.observe(sample, frameAt, previousInferenceMs);
        checkSignal(status);
        previousInferenceMs = elapsed;
        callbacks.update(status);
        if (context === "lab" && !stopped)
          callbacks.preview?.(monitor.preview(sample, status));
        if (stopped) return;
        const fast =
          context === "lab" || status === "calibrating" || status === "framing";
        // Scale smoothly instead of doubling the wait when a frame costs
        // 110 ms. Always yield after slow inference, even above 400 ms.
        const interval = conserveResources
          ? Math.min(820, Math.max(fast ? 300 : 600, Math.ceil(elapsed / 0.45)))
          : fast
            ? Math.min(
                INTERVAL_MS,
                Math.max(ACTIVE_INTERVAL_MS, Math.ceil(elapsed / 0.55)),
              )
            : INTERVAL_MS;
        timer = window.setTimeout(
          capture,
          Math.max(MIN_RECOVERY_MS, interval - elapsed),
        );
      };
    } catch {
      finish("unavailable");
    }
  }

  // The owner can store the disposer before a capability check fails.
  queueMicrotask(() => void start());
  return Object.assign(stop, {
    resetReference() {
      if (!stopped && context === "lab") monitor.resetReference();
    },
  });
}
