/** Development-only listening test. No access to recordings or permissions. */
export const COMPARISON_FILTERS = {
  wiener: {
    title: "Wiener · không tải mô hình",
    detail: "Ước lượng nền theo từng dải âm, giảm tối đa 6 dB.",
  },
  gtcrn: {
    title: "GTCRN · 0,21 MB",
    detail: "Bản pha giữ 50% tín hiệu đầu vào sau khi cân bằng mức âm.",
  },
  rnnoise: {
    title: "RNNoise · 4,83 MB",
    detail: "Xử lý ở 48 kHz rồi chuyển về 16 kHz. Bản pha giữ 50% âm đầu vào.",
  },
  dpdfnet2: {
    title: "DPDFNet2 · 25,18 MB",
    detail:
      "Giới hạn giảm 12 dB đã giữ một phần âm gốc. Bản pha thêm 25% đầu vào sau khi cân bằng mức âm.",
  },
} as const;
export type DemoFilter = keyof typeof COMPARISON_FILTERS;
export type SampleName = "example" | "noisy" | "filtered" | "mixed";
export type ComparisonResult = {
  type: "result";
  mixed: Float32Array;
  filtered: Float32Array;
  loadMs: number;
  filterMs: number;
};

export function addHiss(source: Float32Array) {
  // Reproducible broadband noise. The same clip is used for every filter.
  let seed = 873103;
  return Float32Array.from(source, (v) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return Math.max(-1, Math.min(1, v + 0.035 * (2 * (seed / 4294967296) - 1)));
  });
}

/** Positive numbers mean attenuation. Measure only the known 0.8s quiet lead. */
export function noiseReductionDb(dry: Float32Array, wet: Float32Array) {
  if (dry.length !== wet.length || dry.length < 12800) return null;
  let before = 0,
    after = 0;
  for (let i = 0; i < 12800; i++) {
    before += dry[i] ** 2;
    after += wet[i] ** 2;
  }
  if (before < 1e-9 || !Number.isFinite(before + after)) return null;
  return 10 * Math.log10(before / Math.max(after, 1e-12));
}

export function compareOnDevice(
  engine: DemoFilter,
  samples: Float32Array,
  signal: AbortSignal,
  progress: (value: number) => void,
) {
  return new Promise<ComparisonResult>((resolve, reject) => {
    if (
      signal.aborted ||
      !Object.hasOwn(COMPARISON_FILTERS, engine) ||
      !samples.length ||
      samples.length > 240000
    ) {
      reject(new Error("Invalid comparison request"));
      return;
    }
    const worker = new Worker("/reading-lab-assets/noise/audio-worker.mjs", {
      type: "module",
    });
    const timeout = setTimeout(fail, 45000);
    function close() {
      clearTimeout(timeout);
      signal.removeEventListener("abort", fail);
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    }
    function fail() {
      close();
      reject(new Error("Local filter unavailable"));
    }
    worker.onerror = (event) => {
      event.preventDefault();
      fail();
    };
    worker.onmessage = ({ data }) => {
      if (data?.type === "progress" && Number.isFinite(data.value)) {
        progress(Math.max(0, Math.min(1, data.value)));
        return;
      }
      if (
        data?.type !== "result" ||
        !Number.isFinite(data.loadMs) ||
        !Number.isFinite(data.filterMs) ||
        ![data.filtered, data.mixed].every(
          (x) =>
            x instanceof Float32Array &&
            x.length === samples.length &&
            x.every(Number.isFinite),
        )
      ) {
        fail();
        return;
      }
      close();
      resolve(data);
    };
    signal.addEventListener("abort", fail, { once: true });
    try {
      const copy = samples.slice();
      worker.postMessage({ samples: copy, engine }, [copy.buffer]);
    } catch {
      fail();
    }
  });
}
