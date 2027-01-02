import { downsampleTo16k } from "@/lib/reading/audio-resampler";
import { MAX_ECHO_SOURCE_SECONDS } from "@/lib/reading/playback-echo-reference";

const WINDOW = 32_768;

// Only a short, local TTS element is connected here. The browser changes
// its waveform when preserving pitch. Comparing against the original file
// at another speed would miss even a perfect digital copy.
export function observeRenderedPlayback(input: MediaElementAudioSourceNode) {
  const context = input.context;
  if (!context) return;
  const rate = context.sampleRate;
  if (!(rate >= 8_000 && rate <= 96_000) || context.state !== "running") return;

  let tap: AnalyserNode;
  try {
    tap = context.createAnalyser();
    tap.fftSize = WINDOW;
    input.connect(tap);
  } catch {
    // The independent gain path remains connected on unsupported WebViews.
    return;
  }

  const snapshot = new Float32Array(WINDOW);
  const tolerance = Math.ceil(rate * 0.015);
  const maxSamples = Math.ceil(rate * (MAX_ECHO_SOURCE_SECONDS + 0.3));
  const start = context.currentTime;
  let previous = 0;
  let length = 0;
  let samples = new Float32Array(Math.min(maxSamples + WINDOW, 2 * WINDOW));
  let done = false;

  function appendFrame() {
    if (context.state !== "running") return false;
    const now = Math.round((context.currentTime - start) * rate);
    let advance = now - previous;
    if (advance >= WINDOW - tolerance || advance < 0 || now > maxSamples)
      return false;
    if (length && !advance) return true;
    tap.getFloatTimeDomainData(snapshot);
    if (length === 0) {
      samples.set(snapshot);
      length = WINDOW;
    } else {
      // The audio clock and the analyser can be read one render quantum
      // apart. Locate a shared non-silent sample, then verify the entire
      // overlap exactly. Never guess across an overwritten time window.
      let anchor = -1;
      let peak = 0.00003;
      for (
        let i = length - WINDOW + advance + tolerance;
        i < length - tolerance;
        i++
      ) {
        if (Math.abs(samples[i]) > peak) {
          peak = Math.abs(samples[i]);
          anchor = i;
        }
      }
      if (anchor >= 0) {
        const matches = (n: number) => {
          const from = length - WINDOW + n;
          if (n < 0 || snapshot[anchor - from] !== samples[anchor])
            return false;
          for (let i = 0; i < WINDOW - n; i++)
            if (samples[from + i] !== snapshot[i]) return false;
          return true;
        };
        if (!matches(advance)) {
          let delta = 1;
          while (
            delta <= tolerance &&
            !matches(advance + delta) &&
            !matches(advance - delta)
          )
            delta++;
          if (delta > tolerance) return false;
          advance += matches(advance + delta) ? delta : -delta;
        }
      }
      if (length + advance > maxSamples + WINDOW) return false;
      if (length + advance > samples.length) {
        const next = new Float32Array(
          Math.min(samples.length * 2, maxSamples + WINDOW),
        );
        next.set(samples);
        samples = next;
      }
      samples.set(snapshot.subarray(WINDOW - advance), length);
      length += advance;
    }
    previous = now;
    return true;
  }

  function finish(completed: boolean) {
    if (done) return null;
    done = true;
    clearInterval(timer);
    try {
      if (!completed || !appendFrame()) return null;
      let begin = 0,
        end = length;
      while (begin < end && samples[begin] === 0) begin++;
      while (end > begin && samples[end - 1] === 0) end--;
      if (end <= begin || end - begin > rate * MAX_ECHO_SOURCE_SECONDS)
        return null;
      return downsampleTo16k(samples.subarray(begin, end), rate);
    } catch {
      return null;
    } finally {
      try {
        input.disconnect(tap);
        tap.disconnect();
      } catch {
        // The element may already have been released with the context.
      }
      samples = new Float32Array(0);
    }
  }

  const timer = setInterval(
    () => {
      try {
        if (appendFrame()) return;
      } catch {
        // Losing the observation must never stop the audible player.
      }
      finish(false);
    },
    Math.floor((WINDOW * 380) / rate),
  );
  return { finish };
}
