// A hint for the first automatic book scan only. Full-size pixels go through
// the normal scanner. Never use these measurements for OCR, scoring or storage.
const WIDTH = 192;
const HEIGHT = 144;
const PIXELS = WIDTH * HEIGHT;
const PROBE_MS = 220;

export class PageStability {
  private readonly previous = new Uint8Array(PIXELS);
  private last = -1;
  private start = -1;
  private consecutive = 0;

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
    this.previous.fill(0);
    this.last = -1;
    this.start = -1;
    this.consecutive = 0;
  }
}

/** Only accelerates an existing automatic scan. The caller owns the ordinary
 * retry timer, the manual shutter and the camera lifetime. */
export function watchFirstStablePage(
  video: HTMLVideoElement,
  onStable: () => void,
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
  let timer: number | undefined;
  let frame: number | undefined;
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    window.clearTimeout(timer);
    if (frame !== undefined) video.cancelVideoFrameCallback(frame);
    meter.clear();
    canvas.width = canvas.height = 0;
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
        if (!ctx || typeof ctx.getImageData !== "function") return stop();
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
        if (
          meter.observe(
            ctx.getImageData(0, 0, WIDTH, HEIGHT).data,
            snapshot.mediaTime,
          )
        ) {
          stop();
          onStable();
          return;
        }
      }
    } catch {
      // The regular scan is independent of readback and still available.
      return stop();
    }
    schedule();
  }
  function schedule() {
    timer = window.setTimeout(() => {
      if (stopped || document.visibilityState === "hidden") return stop();
      try {
        frame = video.requestVideoFrameCallback(sample);
      } catch {
        stop();
      }
    }, PROBE_MS);
  }
  schedule();
  return stop;
}

const AUTO_SCAN_COOLDOWN_MS = 3500;

/** One timer per active scan. A slow camera can deliver its first frame after
 * the deadline. Do not lose this shot, or start a second one while uploading. */
export function schedulePageScan(
  video: HTMLVideoElement,
  first: boolean,
  capture: () => Promise<void>,
) {
  let stopped = false;
  let pending = false;
  let stopWatching: (() => void) | undefined;
  let timer: number;
  const clear = () => {
    window.clearTimeout(timer);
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
      if (!stopped) timer = window.setTimeout(attempt, AUTO_SCAN_COOLDOWN_MS);
    });
  }
  timer = window.setTimeout(attempt, AUTO_SCAN_COOLDOWN_MS);
  if (first) stopWatching = watchFirstStablePage(video, attempt);
  return () => {
    stopped = true;
    clear();
  };
}
