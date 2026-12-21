// A local shutter hint only. Full-size pixels go through the normal scanner.
// Never use these measurements for OCR, scoring or storage.
const WIDTH = 192;
const HEIGHT = 144;
const PIXELS = WIDTH * HEIGHT;
const PROBE_MS = 220;
const HELD_FRAME_TIMEOUT_MS = 4_000;

export type PageCaptureHint = "light" | "steady" | "manual" | null;

export class PageStability {
  private readonly previous = new Uint8Array(PIXELS);
  private last = -1;
  private start = -1;
  private consecutive = 0;
  private issue: PageCaptureHint = null;
  private issueSince = 0;
  private issueFrames = 0;
  // Withhold a clearly bad frame immediately. Advice is deliberately
  // slower so one brief camera adjustment never interrupts the child.
  get blocked() {
    return this.issue !== null;
  }

  get hint(): PageCaptureHint {
    return this.issueFrames >= 4 && this.last - this.issueSince >= 0.6
      ? this.issue
      : null;
  }

  observe(pixels: Uint8ClampedArray, time: number): boolean {
    if (!Number.isFinite(time) || pixels.length !== PIXELS * 4 || time < 0) {
      this.clear();
      return false;
    }
    if (time === this.last) return false;
    if (time < this.last || time - this.last > 0.55) this.clear();
    this.last = time;
    let light = 0,
      dark = 0,
      unlit = 0,
      brighter = 0,
      changed = 0,
      lines = 0,
      detailedRows = 0,
      gap = 2;
    for (let row = 0; row < HEIGHT; row++) {
      let left = 0,
        edges = 0;
      for (let col = 0; col < WIDTH; col++) {
        const i = row * WIDTH + col;
        const p = 4 * i;
        const value = (pixels[p] + 2 * pixels[p + 1] + pixels[p + 2]) >> 2;
        if (value >= 166) light++;
        if (value < 125) dark++;
        if (value < 72) unlit++;
        if (value - this.previous[i] > 24) brighter++;
        if (col && Math.abs(value - left) >= 32) edges++;
        if (Math.abs(value - this.previous[i]) > 24) changed++;
        this.previous[i] = value;
        left = value;
      }
      if (edges >= 10) {
        if (gap >= 2) lines++;
        gap = 0;
        detailedRows++;
      } else gap++;
    }
    // A light page containing several separated high-contrast rows. A blank
    // wall, continuous texture or low light must not speed up the first shot.
    const plausible =
      light >= PIXELS * 0.45 &&
      dark >= PIXELS * 0.004 &&
      lines >= 2 &&
      detailedRows >= 5;
    // A patterned desk or an illustrated page is not evidence of motion.
    // Only give advice after several distinct observations. An isolated
    // exposure change while the camera focuses should stay quiet.
    const issue =
      unlit > PIXELS * 0.97 && light < PIXELS * 0.004
        ? "light"
        : light >= PIXELS * 0.2 &&
            dark >= PIXELS * 0.004 &&
            detailedRows >= 5 &&
            lines >= 2 &&
            changed > PIXELS * 0.055 &&
            Math.min(brighter, changed - brighter) > PIXELS * 0.018
          ? "steady"
          : null;
    if (issue !== this.issue) {
      this.issue = issue;
      this.issueSince = time;
      this.issueFrames = 0;
    }
    this.issueFrames++;
    if (!plausible || changed > PIXELS * 0.014) {
      this.consecutive = 0;
      this.start = -1;
    }
    if (!plausible) return false;
    if (this.start < 0) this.start = time;
    this.consecutive++;
    return this.consecutive >= 5 && time - this.start >= 0.84;
  }

  clear() {
    this.issue = null;
    this.issueFrames = 0;
    this.issueSince = 0;
    this.previous.fill(0);
    this.last = -1;
    this.start = -1;
    this.consecutive = 0;
  }
}

/** Suggest an earlier first shot for settled text, or a temporary pause for
 * poor light or motion. The caller owns the shutter and the camera lifetime. */
export function watchFirstStablePage(
  video: HTMLVideoElement,
  onStable: () => void,
  onHint?: (hint: PageCaptureHint) => void,
  options?: { notBefore: number; onHold: (held: boolean) => void },
) {
  if (
    typeof video.requestVideoFrameCallback !== "function" ||
    typeof video.cancelVideoFrameCallback !== "function"
  )
    return () => {};
  const canvas = document.createElement("canvas");
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const meter = new PageStability();
  let previousHint: PageCaptureHint = null;
  let held = false;
  function report(hint: PageCaptureHint) {
    if (hint === previousHint) return;
    previousHint = hint;
    onHint?.(hint);
  }
  let timer: number | undefined;
  let heldTimeout: number | undefined;
  let lastMediaTime = -1;
  let frame: number | undefined;
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    window.clearTimeout(timer);
    window.clearTimeout(heldTimeout);
    if (frame !== undefined) video.cancelVideoFrameCallback(frame);
    meter.clear();
    canvas.width = canvas.height = 0;
  }
  function failedProbe() {
    // Once a bad frame has paused the shutter, a readback error says
    // nothing about the new picture. Keep sampling locally until a fresh
    // frame arrives or the watchdog hands control to the reader.
    if (held) return schedule();
    report(null);
    stop();
  }
  function manualFallback() {
    if (stopped || document.visibilityState === "hidden") return stop();
    stop();
    report("manual");
  }
  function sample(_: number, snapshot: VideoFrameCallbackMetadata) {
    frame = undefined;
    if (stopped || document.visibilityState === "hidden") return stop();
    try {
      if (
        video.readyState >= 2 &&
        video.videoWidth > 0 &&
        video.videoHeight > 0
      ) {
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx || typeof ctx.getImageData !== "function")
          return failedProbe();
        // Ignore the outer edge of the camera preview, often the desk.
        const w = video.videoWidth,
          h = video.videoHeight;
        ctx.drawImage(
          video,
          w * 0.1,
          h * 0.1,
          w * 0.8,
          h * 0.8,
          0,
          0,
          WIDTH,
          HEIGHT,
        );
        const data = ctx.getImageData(0, 0, WIDTH, HEIGHT).data;
        const time = snapshot.mediaTime;
        if (data.length !== PIXELS * 4 || !Number.isFinite(time) || time < 0)
          return failedProbe();
        if (lastMediaTime === time) return schedule();
        lastMediaTime = time;
        const stable = meter.observe(data, time);
        if (held !== meter.blocked) {
          held = meter.blocked;
          options?.onHold(held);
        }
        window.clearTimeout(heldTimeout);
        if (held)
          heldTimeout = window.setTimeout(
            manualFallback,
            HELD_FRAME_TIMEOUT_MS,
          );
        report(meter.hint);
        // Keep looking during the cooldown. A page that settled briefly
        // could still move or go dark before the next scheduled scan.
        if (stable && !held && performance.now() >= (options?.notBefore ?? 0)) {
          stop();
          onStable();
          return;
        }
      }
    } catch {
      return failedProbe();
    }
    schedule();
  }
  function schedule() {
    timer = window.setTimeout(() => {
      if (stopped || document.visibilityState === "hidden") return stop();
      try {
        frame = video.requestVideoFrameCallback(sample);
      } catch {
        failedProbe();
      }
    }, PROBE_MS);
  }
  schedule();
  return stop;
}

const AUTO_SCAN_COOLDOWN_MS = 3500;
const RECHECK_WINDOW_MS = 2_000;

/** One timer per active scan. A slow camera can deliver its first frame after
 * the deadline. Do not lose this shot, or start a second one while uploading. */
export function schedulePageScan(
  video: HTMLVideoElement,
  first: boolean,
  capture: () => Promise<void>,
  onHint?: (hint: PageCaptureHint) => void,
) {
  let stopped = false;
  let pending = false;
  let stopWatching: (() => void) | undefined;
  let watchTimer: number | undefined;
  let timer: number;
  const clear = () => {
    window.clearTimeout(timer);
    window.clearTimeout(watchTimer);
    stopWatching?.();
    stopWatching = undefined;
    video.removeEventListener("loadeddata", attempt);
    video.removeEventListener("canplay", attempt);
  };
  function attempt() {
    if (stopped || pending) return;
    clear();
    if (document.visibilityState === "hidden") return;
    if (video.readyState < 2) {
      video.addEventListener("loadeddata", attempt);
      video.addEventListener("canplay", attempt);
      return;
    }
    pending = true;
    void capture().finally(() => {
      pending = false;
      // React cancels this schedule when scanning state changes. A transient
      // canvas failure can instead finish before React commits that change.
      if (!stopped) arm(false);
    });
  }
  function arm(early: boolean) {
    const notBefore = early ? 0 : performance.now() + AUTO_SCAN_COOLDOWN_MS;
    timer = window.setTimeout(attempt, AUTO_SCAN_COOLDOWN_MS);
    const watch = () => {
      if (stopped || pending || document.visibilityState === "hidden") return;
      stopWatching = watchFirstStablePage(video, attempt, onHint, {
        notBefore,
        onHold(held) {
          if (stopped || pending) return;
          window.clearTimeout(timer);
          // Manual captures stay available. An illustrated page without text
          // rows can also resume once the observed problem clears.
          if (!held)
            timer = window.setTimeout(
              attempt,
              Math.max(1_600, notBefore - performance.now()),
            );
        },
      });
    };
    if (early) watch();
    else if (video.videoWidth && video.videoHeight)
      watchTimer = window.setTimeout(
        watch,
        AUTO_SCAN_COOLDOWN_MS - RECHECK_WINDOW_MS,
      );
  }
  arm(first);
  return () => {
    stopped = true;
    clear();
  };
}
