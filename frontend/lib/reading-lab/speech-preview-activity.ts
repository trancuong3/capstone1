/**
 * Research replay only. Decide how often to request *another* rolling preview. Never trim PCM,
 * change an endpoint, classify a reader or suppress a final transcription.
 * Keep the first preview, all pause boundaries and a bounded periodic retry.
 */
export const PREVIEW_MODEL = "/wasm/earshot/earshot-2.0.0.wasm";
export const PREVIEW_INTEGRITY =
  "sha256-vZ2wdkf6EOmDfOzsA6PaNtNYXI6Luhnhv380J7OAdBc=";
const FRAME = 256; // Earshot expects exactly 16 ms of 16 kHz mono PCM.
const QUIET_SAMPLES = 7680; // 480 ms consecutively below 0.5.
const RETRY_SAMPLES = 8000; // At most 500 ms between regular preview opportunities.

export function deferRollingPreview(
  quiet: boolean,
  previousActiveSamples: number,
  newActiveSamples: number,
  pauseBoundary: boolean,
) {
  return (
    quiet &&
    !pauseBoundary &&
    previousActiveSamples > 0 &&
    newActiveSamples < RETRY_SAMPLES
  );
}

interface PreviewExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  input: () => number;
  predict: () => number;
}

/** No capture state is shared between instances or copied into the module cache. */
export class PreviewActivity {
  private readonly input: Float32Array;
  private readonly predict: () => number;
  private offset = 0;
  private below = 0;
  private disabled = false;

  constructor(instance: WebAssembly.Instance) {
    const api = instance.exports as PreviewExports;
    this.input = new Float32Array(api.memory.buffer, api.input(), FRAME);
    this.predict = api.predict;
  }

  /** Evaluate a complete local demo sample using a fresh instance. */
  scores(samples: Float32Array, signal: AbortSignal): Float32Array {
    const values = new Float32Array(Math.ceil(samples.length / FRAME));
    for (let i = 0; i < values.length; i++) {
      signal.throwIfAborted();
      const start = i * FRAME;
      if (start + FRAME > samples.length) this.input.fill(0);
      this.input.set(samples.subarray(start, start + FRAME));
      values[i] = this.predict();
    }
    return values;
  }

  /** A single voiced frame immediately restores normal preview frequency. */
  quiet(samples: Float32Array): boolean {
    if (this.disabled) return false;
    try {
      for (let i = 0; i < samples.length; i++) {
        this.input[this.offset++] = samples[i];
        if (this.offset !== FRAME) continue;
        this.offset = 0;
        const score = this.predict();
        if (!(score >= 0 && score <= 1)) throw new Error("Invalid VAD score");
        this.below =
          score < 0.5 ? Math.min(this.below + FRAME, QUIET_SAMPLES) : 0;
      }
      return this.below >= QUIET_SAMPLES;
    } catch {
      this.disabled = true;
      return false;
    }
  }
}

let compiled: Promise<WebAssembly.Module> | null = null;

async function compile() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const response = await fetch(PREVIEW_MODEL, {
      mode: "same-origin",
      credentials: "omit",
      redirect: "error",
      cache: "force-cache",
      integrity: PREVIEW_INTEGRITY,
      signal: ctrl.signal,
    });
    if (!response.ok) throw new Error("No local preview helper");
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength !== 54294) throw new Error("Invalid preview helper");
    const program = await WebAssembly.compile(bytes);
    if (WebAssembly.Module.imports(program).length)
      throw new Error("Unexpected module imports");
    return program;
  } finally {
    clearTimeout(timer);
  }
}

/** Load on demand in the lab. The regular reading flow does not use this model. */
export async function createPreviewActivity(): Promise<PreviewActivity | null> {
  if (typeof WebAssembly !== "object" || typeof fetch !== "function")
    return null;
  const pending = (compiled ??= compile());
  try {
    const program = await pending;
    return new PreviewActivity(await WebAssembly.instantiate(program));
  } catch {
    if (compiled === pending) compiled = null;
    return null;
  }
}
