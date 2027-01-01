type Clip = Pick<
  HTMLMediaElement,
  "currentTime" | "volume" | "paused" | "muted" | "ended"
>;

// Only explicit switches between two reading cues wait for the old clip.
// Stops, changes of profile, microphone handoff and unmount remain immediate.
export function createManualVoiceSwitch(audio: Clip) {
  let timer: number | undefined;
  let complete: ((proceed: boolean) => void) | undefined;
  let level = 0;

  function finish(proceed: boolean) {
    if (timer !== undefined) window.clearTimeout(timer);
    timer = undefined;
    complete?.(proceed);
    complete = undefined;
  }

  function cancel() {
    if (!complete) return;
    finish(false);
    try {
      audio.volume = level;
    } catch {
      // Some devices control media volume in the OS.
    }
  }

  function prepare(): Promise<boolean> | undefined {
    if (complete) {
      // A second tap replaces the destination, never restarts the ramp.
      complete(false);
      return new Promise((resolve) => {
        complete = resolve;
      });
    }
    if (
      audio.paused ||
      audio.ended ||
      audio.muted ||
      !(audio.currentTime > 0) ||
      !Number.isFinite(audio.volume) ||
      audio.volume <= 0
    )
      return;

    level = audio.volume;
    const start = performance.now();
    return new Promise<boolean>((resolve) => {
      complete = resolve;
      const step = () => {
        const elapsed = performance.now() - start;
        if (elapsed >= 32) {
          finish(true);
          return;
        }
        // Follow elapsed time so a busy main thread cannot queue stale steps.
        const fraction = Math.min(1, (elapsed + 4) / 32);
        const target = (level * (1 + Math.cos(Math.PI * fraction))) / 2;
        try {
          audio.volume = target;
          if (Math.abs(audio.volume - target) > 0.001) {
            finish(true);
            return;
          }
        } catch {
          finish(true);
          return;
        }
        timer = window.setTimeout(step, 4);
      };
      step();
    });
  }

  return { prepare, cancel, finish };
}
