// Optional, one-shot comparison of existing synthetic teacher previews.
// No network-capable API receives audio. Only fixed, same-origin assets load.
import {
  at16k,
  at48k,
  dpdfClip,
  dpdfState,
  gtcrnClip,
  mixWithInput,
} from "./denoise-core.mjs";

const local = (name) => new URL(name, self.location.href).href;
const getFile = self.fetch.bind(self);
self.fetch = async () => {
  throw Error("External requests disabled");
};
Object.defineProperty(self, "XMLHttpRequest", { value: undefined });

async function bytes(name, size, expected) {
  const r = await getFile(local(name), {
    mode: "same-origin",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
  if (!r.ok) throw Error("Missing model");
  const array = await r.arrayBuffer();
  if (array.byteLength !== size) throw Error("Invalid size");
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", array));
  const actual = Array.from(hash, (n) => n.toString(16).padStart(2, "0")).join(
    "",
  );
  if (actual !== expected) throw Error("Invalid hash");
  return array;
}

async function loadEngine(name) {
  switch (name) {
    case "wiener": {
      const { wienerClip } = await import("./wiener.mjs");
      return wienerClip;
    }
    case "gtcrn": {
      const { loadGtcrnModule, GtcrnProcessor } = await import("./gtcrn.mjs");
      const gtcrn = await loadGtcrnModule({
        wasmBinary: await bytes(
          "gtcrn.wasm",
          196884,
          "01a5286ddaa1ce6d0dd5510bd9241f3bf0cc727a05d5767ae6881d85d9983719",
        ),
      });
      return (x) => {
        const filter = new GtcrnProcessor(gtcrn);
        try {
          return gtcrnClip(x, filter);
        } finally {
          filter.destroy();
        }
      };
    }
    case "rnnoise": {
      const { Rnnoise } = await import("./rnnoise.mjs");
      const { denoiseClip } = await import("./rnnoise-web-core.mjs");
      const engine = await Rnnoise.load();
      return (x) => at16k(denoiseClip(engine, at48k(x)));
    }
    case "silero":
    case "dpdfnet2": {
      const [ort, model, binary] = await Promise.all([
        import("./ort.wasm.min.mjs"),
        name === "silero"
          ? bytes(
              "silero_vad_16k_op15.onnx",
              1250932,
              "59892301a48e373121ff29ef512598b4e5ff7ebba1a461e05d490fb3c21b354b",
            )
          : bytes(
              "dpdfnet2.onnx",
              10249356,
              "ce35d6025fc71df0ef10d1540e1b7916837bbfe5f6896deb744508d2cad487a9",
            ),
        bytes(
          "ort-wasm-simd-threaded.wasm",
          14848852,
          "4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d",
        ),
      ]);
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = false;
      ort.env.wasm.wasmBinary = binary;
      ort.env.wasm.wasmPaths = { mjs: local("ort-wasm-simd-threaded.mjs") };
      const session = await ort.InferenceSession.create(new Uint8Array(model), {
        executionProviders: ["wasm"],
        graphOptimizationLevel: "all",
      });
      if (name === "silero") {
        const { probeSilero } = await import("./silero.mjs");
        return (x) => probeSilero(ort, session, x);
      }
      return async (x) => {
        let state = new ort.Tensor("float32", dpdfState(), [45424]);
        try {
          return await dpdfClip(
            x,
            async (spectrum) => {
              const spec = new ort.Tensor("float32", spectrum, [1, 1, 161, 2]);
              try {
                const { spec_e, state_out } = await session.run({
                  spec,
                  state_in: state,
                });
                state.dispose();
                state = state_out;
                const values = spec_e.data.slice();
                spec_e.dispose();
                return values;
              } finally {
                spec.dispose();
              }
            },
            (value) => self.postMessage({ type: "progress", value }),
          );
        } finally {
          state.dispose();
          await session.release();
        }
      };
    }
    default:
      throw Error("Unsupported filter");
  }
}

self.onmessage = async ({ data }) => {
  self.onmessage = null;
  try {
    const { engine, samples } = data;
    if (
      !(samples instanceof Float32Array) ||
      !samples.length ||
      samples.length > 16_000 * 15 ||
      !samples.every((n) => Number.isFinite(n) && Math.abs(n) <= 1)
    )
      throw Error("Invalid samples");
    const started = performance.now();
    const filter = await loadEngine(engine);
    const loaded = performance.now();
    if (engine === "silero") {
      const probabilities = await filter(samples);
      self.postMessage(
        {
          type: "activity",
          probabilities,
          loadMs: loaded - started,
          processMs: performance.now() - loaded,
        },
        [probabilities.buffer],
      );
      self.close();
      return;
    }
    self.postMessage({ type: "progress", value: 0 });
    const filtered = await filter(samples);
    if (filtered.length !== samples.length || !filtered.every(Number.isFinite))
      throw Error("Invalid result");
    const mixed =
      engine === "wiener"
        ? filtered.slice()
        : mixWithInput(samples, filtered, engine === "dpdfnet2" ? 0.25 : 0.5);
    const finished = performance.now();
    self.postMessage(
      {
        type: "result",
        mixed,
        filtered,
        loadMs: loaded - started,
        filterMs: finished - loaded,
      },
      [mixed.buffer, filtered.buffer],
    );
  } catch {
    self.postMessage({ type: "unavailable" });
  }
  self.close();
};
