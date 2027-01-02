/**
 * Dedicated Web Worker for On-Device Vietnamese STT using sherpa-onnx WASM SIMD
 * (`sherpa-onnx-zipformer-vi-30M-int8-2026-02-09`, ~33.92 MB).
 *
 * Security & correctness invariants:
 * - Self-hosted WASM runtime loaded from `/wasm/sherpa/` (no eval, Apache-2.0).
 * - Model weights fetched on-demand from verified CORS-safe Hugging Face Hub,
 *   verified with SHA-256 before caching in IndexedDB (`0` Supabase/Vercel egress).
 * - NEVER receives or injects expected book text into the recognizer.
 * - Conditionally appends 0.35s trailing silence ONLY when clip duration >= 1.2s
 *   (computed dynamically from the actual input sample rate); shorter isolated words
 *   stay unpadded to avoid OfflineRecognizer trailing collocation hallucinations.
 */

const MODEL_VERSION = "sherpa-onnx-zipformer-vi-30M-int8-2026-02-09";
const HF_BASE_URL =
  "https://huggingface.co/csukuangfj2/sherpa-onnx-zipformer-vi-30M-int8-2026-02-09/resolve/main";
const SAMPLE_RATE = 16000;
const MIN_PAD_DURATION_SECONDS = 1.2;
const LEAD_PAD_SECONDS = 0.18;
const LEAD_TRIM_SAFETY_MARGIN_SECONDS = 0.08;
const WARMUP_SILENCE_SAMPLES = Math.round(SAMPLE_RATE * 0.25); // 0.25s = 4000 samples
const SHORT_TRAIL_CAP_SECONDS = 0.2;
const TRAILING_PAD_SECONDS = 0.35;
const INTERIM_MAX_WINDOW_SECONDS = 2.6;
const IDB_NAME = "viread-wasm-models-v1";
const IDB_STORE = "files";
const FETCH_TIMEOUT_MS = 60_000;

const MODEL_FILES = [
  {
    name: "encoder.int8.onnx",
    expectedBytes: 27699063,
    sha256: "8ef5286dd427eb108055c2ddc1982aa31e544706072d5ea228729292dacade68",
  },
  {
    name: "decoder.onnx",
    expectedBytes: 5165084,
    sha256: "cf2aa385b82c9d5d40cd29c3188af52d0249b3b78f0d4b7eb84ad502d50c7e7f",
  },
  {
    name: "joiner.int8.onnx",
    expectedBytes: 1033417,
    sha256: "7311d2e17b810ecea515d79c71cc4668af8759256a06fa01d27047772320c821",
  },
  {
    name: "tokens.txt",
    expectedBytes: 23238,
    sha256: "ca8171f8bbd516c050b627582f2125c8f5f1f6ed967ab41b0fa9aae2cf61b492",
  },
];

let wasmModulePromise = null;
let recognizerPromise = null;
let recognizerInstance = null;
let greedyRecognizerInstance = null;
let loadEpoch = 0;
const activeFetchControllers = new Set();
const cancelledIds = new Set();

function freeRecognizerSafely(instance) {
  if (!instance) return;
  try {
    instance.free();
  } catch {
    // Ignore cleanup failure
  }
}

function trackCancel(id) {
  if (!id) return;
  cancelledIds.add(id);
  if (cancelledIds.size > 256) {
    const first = cancelledIds.values().next().value;
    if (first !== undefined) cancelledIds.delete(first);
  }
}

async function sha256Hex(arrayBuffer) {
  const digest = await self.crypto.subtle.digest("SHA-256", arrayBuffer);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function openModelsDb() {
  if (typeof self.indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = self.indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readCachedRecord(db, key) {
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
      tx.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writeCachedFile(db, key, buffer, verifiedSha256) {
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put({
        key,
        modelVersion: MODEL_VERSION,
        byteLength: buffer.byteLength,
        verifiedSha256: verifiedSha256 || null,
        updatedAt: Date.now(),
        buffer,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function writeVerifiedManifest(db) {
  if (!db) return;
  const files = {};
  for (const spec of MODEL_FILES) {
    files[spec.name] = {
      byteLength: spec.expectedBytes,
      sha256: spec.sha256,
      verified: true,
    };
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put({
        key: `${MODEL_VERSION}/__manifest__`,
        modelVersion: MODEL_VERSION,
        updatedAt: Date.now(),
        files,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function deleteCachedFile(db, key) {
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

function ensureWasmModule() {
  if (wasmModulePromise) return wasmModulePromise;
  wasmModulePromise = new Promise((resolve, reject) => {
    try {
      self.Module = {
        locateFile: (file) => `/wasm/sherpa/${file}`,
        onRuntimeInitialized: () => resolve(self.Module),
        onAbort: (reason) =>
          reject(new Error(String(reason || "WASM aborted"))),
      };
      importScripts(
        "/wasm/sherpa/sherpa-onnx-asr.js",
        "/wasm/sherpa/sherpa-onnx-wasm-main-vad-asr-clean.js",
      );
    } catch (err) {
      wasmModulePromise = null;
      reject(err);
    }
  });
  return wasmModulePromise;
}

async function readVerifiedCachedModelFile(db, spec, epoch) {
  if (epoch !== loadEpoch) {
    throw new Error("WASM STT init disposed");
  }
  const cacheKey = `${MODEL_VERSION}/${spec.name}`;
  const cachedRec = await readCachedRecord(db, cacheKey);
  if (epoch !== loadEpoch) {
    throw new Error("WASM STT init disposed");
  }
  const cached = cachedRec && cachedRec.buffer ? cachedRec.buffer : null;
  if (cached && cached.byteLength === spec.expectedBytes) {
    // Skip redundant 33.92 MB SHA-256 re-hashing on subsequent startups once
    // verifiedSha256 was persisted after download verification.
    if (cachedRec.verifiedSha256 === spec.sha256) {
      return new Uint8Array(cached);
    }
    const hash = await sha256Hex(cached);
    if (hash === spec.sha256) {
      await writeCachedFile(db, cacheKey, cached, spec.sha256);
      return new Uint8Array(cached);
    }
    await deleteCachedFile(db, cacheKey);
  }
  return null;
}

async function downloadAndVerifyModelFile(db, spec, epoch) {
  if (epoch !== loadEpoch) {
    throw new Error("WASM STT init disposed");
  }
  const cacheKey = `${MODEL_VERSION}/${spec.name}`;
  const controller =
    typeof AbortController === "function" ? new AbortController() : null;
  let timeoutId = null;
  let timedOut = false;
  if (controller) {
    activeFetchControllers.add(controller);
    if (typeof setTimeout === "function") {
      timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, FETCH_TIMEOUT_MS);
    }
  }
  let buffer;
  try {
    const fetchOpts = {
      mode: "cors",
      credentials: "omit",
    };
    if (controller) {
      fetchOpts.signal = controller.signal;
    }
    const resp = await fetch(`${HF_BASE_URL}/${spec.name}`, fetchOpts);
    if (!resp.ok) {
      throw new Error(`Model fetch failed (${spec.name}): HTTP ${resp.status}`);
    }
    buffer = await resp.arrayBuffer();
  } catch (err) {
    if (timedOut) {
      throw new Error(`Model fetch timed out (${spec.name})`);
    }
    throw err;
  } finally {
    if (timeoutId !== null && typeof clearTimeout === "function") {
      clearTimeout(timeoutId);
    }
    if (controller) {
      activeFetchControllers.delete(controller);
    }
  }
  if (epoch !== loadEpoch) {
    throw new Error("WASM STT init disposed");
  }
  if (buffer.byteLength !== spec.expectedBytes) {
    throw new Error(
      `Model size mismatch (${spec.name}): got ${buffer.byteLength}, expected ${spec.expectedBytes}`,
    );
  }
  const actualSha = await sha256Hex(buffer);
  if (actualSha !== spec.sha256) {
    throw new Error(`Model SHA-256 mismatch for ${spec.name}`);
  }
  await writeCachedFile(db, cacheKey, buffer, actualSha);
  return new Uint8Array(buffer);
}

async function ensureRecognizer() {
  if (recognizerInstance) return recognizerInstance;
  if (recognizerPromise) return recognizerPromise;

  const epoch = loadEpoch;
  const pending = (async () => {
    const [M, db] = await Promise.all([ensureWasmModule(), openModelsDb()]);
    try {
      // Read warm-cached model files from IndexedDB in parallel, then fetch any
      // uncached model files in parallel (4-file parallel download) while
      // reporting progress and honoring dispose() epoch cancellation cleanly.
      const loadedFiles = await Promise.all(
        MODEL_FILES.map(async (spec, index) => {
          if (epoch !== loadEpoch) {
            throw new Error("WASM STT init disposed");
          }
          self.postMessage({
            type: "progress",
            stage: "loading-model",
            file: spec.name,
            index,
            total: MODEL_FILES.length,
          });
          const cachedBytes = await readVerifiedCachedModelFile(
            db,
            spec,
            epoch,
          );
          if (cachedBytes) {
            return { spec, bytes: cachedBytes };
          }
          const downloadedBytes = await downloadAndVerifyModelFile(
            db,
            spec,
            epoch,
          );
          return { spec, bytes: downloadedBytes };
        }),
      );
      if (epoch !== loadEpoch) {
        throw new Error("WASM STT init disposed");
      }
      await writeVerifiedManifest(db);
      for (const { spec, bytes } of loadedFiles) {
        try {
          M.FS_unlink(`/${spec.name}`);
        } catch {
          // File not yet mounted
        }
        M.FS_createDataFile("/", spec.name, bytes, true, true, false);
      }
    } finally {
      if (db && typeof db.close === "function") {
        try {
          db.close();
        } catch {
          // Ignore close failure
        }
      }
    }

    if (epoch !== loadEpoch) {
      throw new Error("WASM STT init disposed");
    }

    const OfflineRecognizerCtor =
      typeof OfflineRecognizer === "function"
        ? OfflineRecognizer
        : self.OfflineRecognizer;
    if (typeof OfflineRecognizerCtor !== "function") {
      throw new Error(
        "OfflineRecognizer constructor unavailable in WASM runtime",
      );
    }

    const baseConfig = {
      featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
      modelConfig: {
        transducer: {
          encoder: "/encoder.int8.onnx",
          decoder: "/decoder.onnx",
          joiner: "/joiner.int8.onnx",
        },
        tokens: "/tokens.txt",
        numThreads: 1,
        provider: "cpu",
        modelType: "",
        debug: 0,
      },
      maxActivePaths: 4,
    };

    let recognizer = null;
    let usedModifiedBeamSearch = false;
    try {
      const beamRecognizer = new OfflineRecognizerCtor(
        {
          ...baseConfig,
          decodingMethod: "modified_beam_search",
          blankPenalty: 0,
        },
        M,
      );
      if (
        beamRecognizer &&
        (beamRecognizer.handle === undefined || beamRecognizer.handle !== 0)
      ) {
        recognizer = beamRecognizer;
        usedModifiedBeamSearch = true;
      }
    } catch {
      recognizer = null;
    }

    if (!recognizer) {
      recognizer = new OfflineRecognizerCtor(
        {
          ...baseConfig,
          decodingMethod: "greedy_search",
        },
        M,
      );
    }

    let greedyRecognizer = null;
    if (usedModifiedBeamSearch) {
      try {
        const greedyCandidate = new OfflineRecognizerCtor(
          {
            ...baseConfig,
            decodingMethod: "greedy_search",
            maxActivePaths: 1,
          },
          M,
        );
        if (
          greedyCandidate &&
          (greedyCandidate.handle === undefined || greedyCandidate.handle !== 0)
        ) {
          greedyRecognizer = greedyCandidate;
        } else {
          freeRecognizerSafely(greedyCandidate);
        }
      } catch {
        greedyRecognizer = null;
      }
    }

    // Free ~34 MB from Emscripten MEMFS immediately after ONNX runtime loaded weights.
    for (const spec of MODEL_FILES) {
      try {
        M.FS_unlink(`/${spec.name}`);
      } catch {
        // Ignore unlink errors
      }
    }

    if (epoch !== loadEpoch) {
      if (greedyRecognizer && greedyRecognizer !== recognizer) {
        freeRecognizerSafely(greedyRecognizer);
      }
      freeRecognizerSafely(recognizer);
      throw new Error("WASM STT init disposed");
    }

    // Run a 0.25s silent dummy decode warmup so ONNX Runtime JIT / arena
    // allocations finish BEFORE posting `ready` and never stall the first word.
    try {
      const warmupStream = recognizer.createStream();
      try {
        warmupStream.acceptWaveform(
          SAMPLE_RATE,
          new Float32Array(WARMUP_SILENCE_SAMPLES),
        );
        recognizer.decode(warmupStream);
      } finally {
        warmupStream.free();
      }
    } catch {
      // Best-effort warmup only; never fail recognizer initialization.
    }

    if (epoch !== loadEpoch) {
      if (greedyRecognizer && greedyRecognizer !== recognizer) {
        freeRecognizerSafely(greedyRecognizer);
      }
      freeRecognizerSafely(recognizer);
      throw new Error("WASM STT init disposed");
    }

    greedyRecognizerInstance = greedyRecognizer;
    recognizerInstance = recognizer;
    return recognizer;
  })().catch((err) => {
    if (recognizerPromise === pending) {
      recognizerPromise = null;
    }
    throw err;
  });

  recognizerPromise = pending;
  return pending;
}

/**
 * Mirror server voice_worker.py child-voice acoustic preprocessing:
 * 1) DC offset removal
 * 2) 60Hz 1st-order high-pass filter (removes table rumble & breath thumps while preserving low huyền/nặng tones)
 * 3) Active-frame AGC up to 15x gain (lifts quiet child voices RMS 0.003-0.01)
 */
function preprocessChildVoice(input, sampleRate) {
  const n = input.length;
  const out = new Float32Array(n);
  if (!n) return out;

  // 1. DC offset removal
  let mean = 0;
  for (let i = 0; i < n; i += 1) {
    mean += input[i];
  }
  mean /= n;

  // 2. 60Hz 1st-order high-pass filter
  const sr = sampleRate > 0 ? sampleRate : SAMPLE_RATE;
  const rc = 1 / (2 * Math.PI * 60);
  const dt = 1 / sr;
  const alpha = rc / (rc + dt);
  const firstCentered = input[0] - mean;
  const quietLead = Math.abs(firstCentered) < 0.005;
  let prevX = quietLead ? 0 : firstCentered;
  let prevY = quietLead ? 0 : alpha * firstCentered;
  out[0] = quietLead ? alpha * firstCentered : prevY;
  for (let i = 1; i < n; i += 1) {
    const x = input[i] - mean;
    const y = alpha * (prevY + x - prevX);
    out[i] = y;
    prevX = x;
    prevY = y;
  }

  // 3. Active-frame child-voice AGC (<= 15x gain, clipped to [-0.98, 0.98])
  let peak = 0;
  let totalSq = 0;
  for (let i = 0; i < n; i += 1) {
    const v = out[i];
    const abs = v < 0 ? -v : v;
    if (abs > peak) peak = abs;
    totalSq += v * v;
  }

  const frameLen = Math.max(1, Math.round(sr * 0.02));
  const numFrames = Math.floor(n / frameLen);
  let rms = Math.sqrt(totalSq / n);
  if (numFrames >= 2) {
    const frameRms = new Float32Array(numFrames);
    let maxFrameRms = 0;
    for (let f = 0; f < numFrames; f += 1) {
      let fSq = 0;
      const base = f * frameLen;
      for (let j = 0; j < frameLen; j += 1) {
        const v = out[base + j];
        fSq += v * v;
      }
      const r = Math.sqrt(fSq / frameLen);
      frameRms[f] = r;
      if (r > maxFrameRms) maxFrameRms = r;
    }
    const activeThresh = Math.max(0.002, maxFrameRms * 0.2);
    let activeSq = 0;
    let activeCount = 0;
    for (let f = 0; f < numFrames; f += 1) {
      if (frameRms[f] >= activeThresh) {
        activeSq += frameRms[f] * frameRms[f];
        activeCount += 1;
      }
    }
    if (activeCount > 0) {
      rms = Math.sqrt(activeSq / activeCount);
    }
  }

  if (rms > 0.0004 && peak > 0.0015) {
    const gainRms = 0.08 / rms;
    const gainPeak = 0.92 / peak;
    const gain = Math.min(15.0, gainRms, gainPeak);
    if (gain > 1.0) {
      for (let i = 0; i < n; i += 1) {
        const scaled = out[i] * gain;
        out[i] = scaled > 0.98 ? 0.98 : scaled < -0.98 ? -0.98 : scaled;
      }
    }
  }

  return out;
}

/**
 * Estimate voiced speech span, leading silence, and trailing silence in seconds
 * using 20ms frame energy so we never double-pad pre-roll silence or leave
 * excessive trailing silence on short isolated words.
 */
function analyzeSpeechWindowSeconds(samples, sampleRate) {
  const n = samples.length;
  if (!n) {
    return {
      voicedSeconds: 0,
      leadingSilenceSeconds: 0,
      trailingSilenceSeconds: 0,
    };
  }
  const sr = sampleRate > 0 ? sampleRate : SAMPLE_RATE;
  const frameLen = Math.max(1, Math.round(sr * 0.02));
  const numFrames = Math.floor(n / frameLen);
  if (numFrames <= 0) {
    return {
      voicedSeconds: n / sr,
      leadingSilenceSeconds: 0,
      trailingSilenceSeconds: 0,
    };
  }

  const frameRms = new Float32Array(numFrames);
  let maxFrameRms = 0;
  for (let f = 0; f < numFrames; f += 1) {
    let fSq = 0;
    const base = f * frameLen;
    for (let j = 0; j < frameLen; j += 1) {
      const v = samples[base + j];
      fSq += v * v;
    }
    const r = Math.sqrt(fSq / frameLen);
    frameRms[f] = r;
    if (r > maxFrameRms) maxFrameRms = r;
  }

  const thresh = Math.max(0.004, maxFrameRms * 0.14);
  if (maxFrameRms < thresh) {
    return {
      voicedSeconds: 0,
      leadingSilenceSeconds: n / sr,
      trailingSilenceSeconds: n / sr,
    };
  }

  let firstActive = -1;
  let lastActive = -1;
  for (let f = 0; f < numFrames; f += 1) {
    if (frameRms[f] >= thresh) {
      if (firstActive === -1) firstActive = f;
      lastActive = f;
    }
  }
  if (firstActive === -1) {
    return {
      voicedSeconds: 0,
      leadingSilenceSeconds: n / sr,
      trailingSilenceSeconds: n / sr,
    };
  }
  const trailingFrames = Math.max(0, numFrames - 1 - lastActive);
  return {
    voicedSeconds: ((lastActive - firstActive + 1) * frameLen) / sr,
    leadingSilenceSeconds: (firstActive * frameLen) / sr,
    trailingSilenceSeconds: (trailingFrames * frameLen) / sr,
  };
}

// Blob recordings (word retries and games) bypass the live microphone VAD.
// Inspect their original PCM before filtering or gain can smear a lone click.
// This worker also runs offline, without the application's module loader.
function isNonSpeechRecording(input, sr, peak, sumSq, interim) {
  if (peak > 0 && peak * peak >= 0.9999 * sumSq) return true;
  const frame = 640; // 40 ms at 16 kHz
  if (sr !== SAMPLE_RATE || input.length < 5 * frame) return false;
  let start = 0;
  let end = input.length;
  while (start < end && Math.abs(input[start]) <= 0.0008) start++;
  while (end > start && Math.abs(input[end - 1]) <= 0.0008) end--;

  // Only a preview can defer a steady tone before its quiet edges arrive.
  // Do not veto an unfinished short word when making a final decision.
  const bounded = start >= frame && input.length - end >= frame;
  if (end - start < (bounded || interim ? 3 : 16) * frame) return false;
  const shortBurst = end - start < 16 * frame;
  const count = Math.ceil((end - start) / frame);
  let min = Infinity,
    max = 0,
    first = 0,
    lag1 = 0,
    lag2 = 0;
  let hiss = true,
    tone = true;
  for (let f = 0; f < count; f++) {
    // Cover the last partial frame as well. A short word can start there.
    const offset = Math.min(start + f * frame, end - frame);
    let power = 0,
      cross = 0,
      sides = 0,
      apart = 0;
    for (let i = offset + 1; i < offset + frame - 1; i++) {
      const neighbors = input[i - 1] + input[i + 1];
      power += input[i] * input[i];
      cross += input[i] * neighbors;
      sides += neighbors * neighbors;
      apart += input[i - 1] * input[i + 1];
    }
    if (!Number.isFinite(power) || power <= 0) return false;
    if (shortBurst && power < (frame - 2) * 0.008 ** 2) return false;
    min = Math.min(min, power);
    max = Math.max(max, power);
    if (max > 1.6 * min) return false;
    const coefficient = cross / power;
    if (f === 0) first = coefficient;
    // A steady sinusoid has the same two-neighbor prediction in every frame.
    // A harmonic, changed pitch or a syllable mixed into it must pass through.
    if (
      Math.abs(coefficient) >= 1.9999 ||
      Math.abs(coefficient - first) > 0.0002 ||
      sides - cross * coefficient > 0.0001 * power
    )
      tone = false;
    if (tone) {
      // A low voiced harmonic may fit one sample away but not four.
      // Match the capture and native worker's double-angle check.
      const twice = coefficient * coefficient - 2;
      const fourth = twice * twice - 2;
      let error = 0;
      for (let i = offset + 4; i < offset + frame - 4; i++) {
        const residual = input[i - 4] + input[i + 4] - fourth * input[i];
        error += residual * residual;
      }
      if (error > 0.0001 * power) tone = false;
    }
    const r1 = coefficient / 2,
      r2 = apart / power;
    if (Math.abs(r1) > 0.18 || Math.abs(r2) > 0.18) hiss = false;
    lag1 += r1;
    lag2 += r2;
    if (!hiss && !tone) return false;
  }
  if (shortBurst && !bounded) return tone;
  if (shortBurst && hiss && !tone) {
    // Use each sample once per lag instead of overweighting the final frame.
    let energy = 0;
    for (let i = start; i < end; i++) energy += input[i] * input[i];
    const limit = energy * Math.max(0.035, 3 / Math.sqrt(end - start));
    for (let lag = 1; lag <= 8; lag++) {
      let cross = 0;
      for (let i = start + lag; i < end; i++)
        cross += input[i] * input[i - lag];
      if (Math.abs(cross) >= limit) return false;
    }
    return true;
  }
  return (
    tone || (hiss && Math.max(Math.abs(lag1), Math.abs(lag2)) < 0.035 * count)
  );
}

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "cancel") {
    trackCancel(msg.id);
    return;
  }

  if (msg.type === "dispose") {
    loadEpoch += 1;
    for (const controller of activeFetchControllers) {
      try {
        controller.abort();
      } catch {
        // Ignore abort failure
      }
    }
    activeFetchControllers.clear();
    if (
      greedyRecognizerInstance &&
      greedyRecognizerInstance !== recognizerInstance
    ) {
      freeRecognizerSafely(greedyRecognizerInstance);
    }
    greedyRecognizerInstance = null;
    if (recognizerInstance) {
      freeRecognizerSafely(recognizerInstance);
      recognizerInstance = null;
    }
    recognizerPromise = null;
    self.postMessage({ type: "disposed", id: msg.id });
    return;
  }

  if (msg.type === "init") {
    try {
      await ensureRecognizer();
      self.postMessage({ type: "ready", id: msg.id });
    } catch (err) {
      self.postMessage({
        type: "error",
        id: msg.id,
        message: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (msg.type === "transcribe") {
    const id = msg.id;
    if (cancelledIds.has(id)) {
      cancelledIds.delete(id);
      return;
    }
    try {
      const recognizer = await ensureRecognizer();
      if (cancelledIds.has(id)) {
        cancelledIds.delete(id);
        return;
      }
      const rawInput =
        msg.samples instanceof Float32Array
          ? msg.samples
          : new Float32Array(msg.samples || 0);
      if (!rawInput.length) {
        self.postMessage({
          type: "result",
          id,
          text: "",
          decodeMs: 0,
          noSpeech: true,
        });
        return;
      }

      const sr =
        typeof msg.sampleRate === "number" && msg.sampleRate > 0
          ? msg.sampleRate
          : SAMPLE_RATE;
      const isInterim = Boolean(msg.interim);
      let input = rawInput;
      if (isInterim) {
        const maxInterimSamples = Math.round(sr * INTERIM_MAX_WINDOW_SECONDS);
        if (maxInterimSamples > 0 && input.length > maxInterimSamples) {
          input = input.subarray(input.length - maxInterimSamples);
        }
      }

      // Early pre-decode silence guard: never feed digital silence or near-zero
      // noise into Sherpa so silence always returns "".
      let rawPeak = 0;
      let rawSumSq = 0;
      for (let i = 0; i < input.length; i += 1) {
        const v = input[i];
        const a = v < 0 ? -v : v;
        if (a > rawPeak) rawPeak = a;
        rawSumSq += v * v;
      }
      const rawRms = Math.sqrt(rawSumSq / input.length);
      if (
        rawPeak <= 0.0008 ||
        (msg.voicedDurationMs === 0 && rawRms < 0.0015) ||
        isNonSpeechRecording(input, sr, rawPeak, rawSumSq, isInterim)
      ) {
        self.postMessage({
          type: "result",
          id,
          text: "",
          decodeMs: 0,
          noSpeech: true,
        });
        return;
      }

      // Maintain ~0.18s clean lead silence (never double-stacking existing pre-roll),
      // cap excess trailing silence on isolated short words to <= 0.20s, and append
      // 0.35s trailing silence ONLY when *voiced* speech duration >= 1.2s.
      const preprocessed = preprocessChildVoice(input, sr);
      const {
        voicedSeconds: estimatedVoicedSeconds,
        leadingSilenceSeconds: existingLeadSeconds,
        trailingSilenceSeconds: existingTailSeconds,
      } = analyzeSpeechWindowSeconds(preprocessed, sr);
      // Never decode filtered silence (e.g. 20-50Hz desk rumble removed by 60Hz HPF)
      // even if unfiltered client VAD reported a non-zero voicedDurationMs.
      if (estimatedVoicedSeconds <= 0) {
        self.postMessage({
          type: "result",
          id,
          text: "",
          decodeMs: 0,
          noSpeech: true,
        });
        return;
      }
      const rawVoicedSeconds =
        typeof msg.voicedDurationMs === "number" &&
        Number.isFinite(msg.voicedDurationMs) &&
        msg.voicedDurationMs >= 0
          ? msg.voicedDurationMs / 1000
          : estimatedVoicedSeconds;
      const voicedDurationSeconds = isInterim
        ? Math.min(rawVoicedSeconds, input.length / sr)
        : rawVoicedSeconds;
      let audioForDecode = preprocessed;
      let leadPadSamples = 0;
      const maxPreservedLeadSeconds =
        LEAD_PAD_SECONDS + LEAD_TRIM_SAFETY_MARGIN_SECONDS;
      if (
        voicedDurationSeconds < MIN_PAD_DURATION_SECONDS &&
        existingLeadSeconds > maxPreservedLeadSeconds
      ) {
        // Keep an extra 80ms safety margin before `firstActive` so quiet unvoiced
        // Vietnamese initial consonants (c/k/t/ch/tr/s/x/ph/th/kh) are never clipped.
        const trimSamples = Math.round(
          (existingLeadSeconds - maxPreservedLeadSeconds) * sr,
        );
        if (trimSamples > 0 && trimSamples < preprocessed.length) {
          audioForDecode = preprocessed.subarray(trimSamples);
        }
      } else {
        const missingLeadSeconds = Math.max(
          0,
          LEAD_PAD_SECONDS - existingLeadSeconds,
        );
        leadPadSamples = Math.round(missingLeadSeconds * sr);
      }
      let trailPadSamples = 0;
      if (voicedDurationSeconds >= MIN_PAD_DURATION_SECONDS) {
        const missingTrailSeconds = Math.max(
          0,
          TRAILING_PAD_SECONDS - existingTailSeconds,
        );
        trailPadSamples = Math.round(missingTrailSeconds * sr);
      } else if (existingTailSeconds > SHORT_TRAIL_CAP_SECONDS) {
        const trimTailSamples = Math.round(
          (existingTailSeconds - SHORT_TRAIL_CAP_SECONDS) * sr,
        );
        if (trimTailSamples > 0 && trimTailSamples < audioForDecode.length) {
          audioForDecode = audioForDecode.subarray(
            0,
            audioForDecode.length - trimTailSamples,
          );
        }
      }
      const waveform = new Float32Array(
        leadPadSamples + audioForDecode.length + trailPadSamples,
      );
      waveform.set(audioForDecode, leadPadSamples);

      const activeRecognizer =
        isInterim && greedyRecognizerInstance
          ? greedyRecognizerInstance
          : recognizer;
      const t0 = self.performance ? self.performance.now() : Date.now();
      const stream = activeRecognizer.createStream();
      let rawText = "";
      let timedTokens;
      try {
        stream.acceptWaveform(sr, waveform);
        activeRecognizer.decode(stream);
        const result = activeRecognizer.getResult(stream);
        rawText = result && result.text ? String(result.text) : "";
        // Karaoke alone requests onsets. Undo the recognizer's padding or
        // trimming so the caller can seek in the original recording.
        if (
          msg.includeTokenTimings &&
          Array.isArray(result?.tokens) &&
          Array.isArray(result.timestamps) &&
          result.tokens.length === result.timestamps.length &&
          result.tokens.length <= 1000
        ) {
          const trimmed =
            (audioForDecode.byteOffset - preprocessed.byteOffset) /
            Float32Array.BYTES_PER_ELEMENT;
          const offset = (trimmed - leadPadSamples) / sr;
          timedTokens = result.tokens.map((piece, i) => ({
            text: String(piece),
            startMs: Math.max(
              0,
              Math.round((result.timestamps[i] + offset) * 1000),
            ),
            logProbability: Number.isFinite(result.ys_log_probs?.[i])
              ? result.ys_log_probs[i]
              : null,
          }));
        }
      } finally {
        stream.free();
      }
      const decodeMs = Number(
        ((self.performance ? self.performance.now() : Date.now()) - t0).toFixed(
          2,
        ),
      );
      if (cancelledIds.has(id)) {
        cancelledIds.delete(id);
        return;
      }
      const text = rawText.normalize("NFC").toLowerCase().trim();
      self.postMessage({
        type: "result",
        id,
        text,
        decodeMs,
        ...(timedTokens ? { timedTokens } : {}),
      });
    } catch (err) {
      if (cancelledIds.has(id)) {
        cancelledIds.delete(id);
        return;
      }
      self.postMessage({
        type: "error",
        id,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
};
