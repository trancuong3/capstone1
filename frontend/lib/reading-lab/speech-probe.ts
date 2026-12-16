import { createPreviewActivity } from "./speech-preview-activity";
const RATE = 16000;
const PREFIX = 12800;
const THRESHOLD = 0.5;

export function describeProbe(
  values: Float32Array,
  sampleCount: number,
  frame: 256 | 512 = 512,
) {
  if (
    sampleCount <= PREFIX ||
    sampleCount > 15 * RATE ||
    !Number.isInteger(sampleCount) ||
    !(values instanceof Float32Array) ||
    values.length !== Math.ceil(sampleCount / frame) ||
    !values.every((v) => v >= 0 && v <= 1)
  )
    throw new Error("Invalid probe");
  let leadFrames = 0;
  let voiceFrames = 0;
  let start: number | null = null;
  let active = 0,
    quiet = 0;
  for (let i = 0; i < values.length; i++) {
    const offset = i * frame;
    const n = Math.min(frame, sampleCount - offset);
    if (values[i] >= THRESHOLD) {
      if (offset < PREFIX) leadFrames++;
      else voiceFrames++;
      active += n;
      quiet = 0;
      if (start === null && active >= 1440) start = (offset + n) / 16;
    } else {
      quiet += n;
      if (quiet >= 5120) active = 0;
    }
  }
  return {
    leadFrames,
    voiceFrames,
    start,
    probabilities: values,
    frameMs: frame / 16,
    prefixFrames: PREFIX / frame,
  };
}

export function checkExampleSpeech(samples: Float32Array, signal: AbortSignal) {
  return new Promise<ReturnType<typeof describeProbe>>((resolve, reject) => {
    if (
      signal.aborted ||
      samples.length <= PREFIX ||
      samples.length > 15 * RATE ||
      !samples.every((v) => Math.abs(v) <= 1)
    ) {
      reject(new Error("Invalid sample"));
      return;
    }
    const worker = new Worker("/reading-lab-assets/noise/audio-worker.mjs", {
      type: "module",
    });
    const timer = setTimeout(fail, 45000);
    function close() {
      clearTimeout(timer);
      signal.removeEventListener("abort", fail);
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    }
    function fail() {
      close();
      reject(new Error("Activity detector unavailable"));
    }
    worker.onerror = (event) => {
      event.preventDefault();
      fail();
    };
    worker.onmessage = ({ data }) => {
      if (data?.type !== "activity") {
        fail();
        return;
      }
      try {
        const summary = describeProbe(data.probabilities, samples.length);
        close();
        resolve(summary);
      } catch {
        fail();
      }
    };
    signal.addEventListener("abort", fail, { once: true });
    try {
      const copy = samples.slice();
      worker.postMessage({ engine: "silero", samples: copy }, [copy.buffer]);
    } catch {
      fail();
    }
  });
}

export async function checkEarshotExample(
  samples: Float32Array,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (
    samples.length <= PREFIX ||
    samples.length > 15 * RATE ||
    !samples.every((v) => Math.abs(v) <= 1)
  ) {
    throw new Error("Invalid sample");
  }
  const detector = await createPreviewActivity();
  signal.throwIfAborted();
  if (!detector) throw new Error("Activity detector unavailable");
  return describeProbe(detector.scores(samples, signal), samples.length, 256);
}
