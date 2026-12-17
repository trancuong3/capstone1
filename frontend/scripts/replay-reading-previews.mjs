// Local research harness. No web server or audio device. Pipe protocol with
// scripts/viread_noise/replay_previews.py. Never write speech to disk.
import { createServer } from "vite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { boundaryTrials, tryBoundary } from "./reading-boundary-trials.mjs";

const studyBoundaries = process.argv.includes("--boundaries");
const root = fileURLToPath(new URL("../", import.meta.url))
  .replaceAll("\\", "/")
  .replace(/\/$/, "");
const vite = await createServer({
  root,
  plugins: studyBoundaries ? [boundaryTrials] : [],
  configFile: false,
  logLevel: "silent",
  resolve: { alias: { "@": root } },
  server: { middlewareMode: true, watch: null, hmr: false },
  optimizeDeps: { noDiscovery: true },
});
const load = (name) => vite.ssrLoadModule("/lib/reading/" + name + ".ts");
const { LocalSegmentSpeechRecognition } = await load(
  "local-segment-speech-recognition",
);
const { getBrowserWasmSttClient, copyLocalSpeechSamples } =
  await load("browser-wasm-stt");
const {
  PreviewActivity,
  PREVIEW_MODEL,
  PREVIEW_INTEGRITY,
  deferRollingPreview,
} = await vite.ssrLoadModule("/lib/reading-lab/speech-preview-activity.ts");
const { SpeechBandMeter16k } = await load("speech-band-meter");
const wasm = readFileSync(root + "/public" + PREVIEW_MODEL);
if (
  "sha256-" + createHash("sha256").update(wasm).digest("base64") !==
  PREVIEW_INTEGRITY
)
  throw new Error("Changed activity model");
const compiled = await WebAssembly.compile(wasm);
globalThis.fetch = () => {
  throw new Error("Unexpected network access");
};
const channel = createInterface({ input: process.stdin, crlfDelay: Infinity });
const lines = channel[Symbol.asyncIterator]();
async function read() {
  const result = await lines.next();
  if (result.done) throw new Error("Incomplete experiment");
  return JSON.parse(result.value);
}
async function send(value) {
  if (!process.stdout.write(JSON.stringify(value) + "\n"))
    await once(process.stdout, "drain");
}

// Substitute just the native inference call. The actual ViRead worker prepares
// its own audio, windows, lead and tail. Transfer those bytes to the CPU decoder.
let prepared = null;
const bridge = {
  createStream() {
    return {
      acceptWaveform(sr, x) {
        if (sr !== 16000) throw new Error("Unexpected rate");
        prepared = Buffer.from(x.buffer, x.byteOffset, x.byteLength);
      },
      free() {},
    };
  },
  decode() {},
  getResult() {
    return { text: "" };
  },
};
const self = {
  performance,
  postMessage(message) {
    if (message.type === "error") throw new Error(message.message);
  },
};
const source = readFileSync(
  root + "/public/workers/sherpa-stt-worker.js",
  "utf8",
);
runInNewContext(
  source + "\nrecognizerInstance = bridge; greedyRecognizerInstance = bridge;",
  {
    self,
    Float32Array,
    Uint8Array,
    Map,
    Set,
    bridge,
    performance,
  },
);
const digest = (x) => createHash("sha256").update(x).digest("hex");
const client = getBrowserWasmSttClient();
client.isReady = () => true;
let serial = 0;

async function simulate(input, reference, useModel, cache, trial) {
  const model = useModel
    ? new PreviewActivity(new WebAssembly.Instance(compiled))
    : null;
  const meter = new SpeechBandMeter16k();
  const recognizer = new LocalSegmentSpeechRecognition(
    {
      transcribe() {
        throw new Error("Unexpected HTTP path");
      },
    },
    () => ({ keyterms: reference, reduceSteadyHum: trial?.hum }),
  );
  recognizer.active = true;
  recognizer.usingWasmStt = true;
  recognizer.wsDisabledForRun = true;
  recognizer.tryActivateBrowserFallback = () => {
    throw new Error("Unexpected fallback");
  };
  // Install the candidate in the experiment only. A dispatch has already met
  // the voice and duration conditions. The first eligible pause is at 100 ms.
  let quiet = false;
  if (model) {
    const dispatch = recognizer.dispatchRollingInterim.bind(recognizer);
    recognizer.dispatchRollingInterim = () => {
      const previous = recognizer.lastInterimActiveSamples;
      const delta =
        Math.max(
          0,
          recognizer.speechSamples - recognizer.segmentPreRollSamples,
        ) - previous;
      const pause = recognizer.silenceSamples >= 1600 && delta >= 1280;
      if (
        !deferRollingPreview(
          quiet && recognizer.segmentInterims.length === 0,
          previous,
          delta,
          pause,
        )
      )
        dispatch();
    };
  }
  let at = 0,
    pending,
    failure;
  const stats = {
    calls: 0,
    samples: 0,
    first: [],
    partial: [],
    final: [],
    decoded: [],
    output: [],
    filtered: 0,
    copyMs: [],
  };
  if (trial) tryBoundary(recognizer, trial.name, trial.interims, stats);
  let start = true;
  recognizer.onresult = (event) => {
    const item = event.results[event.resultIndex];
    if (item.isFinal) stats.output.push(item[0].transcript);
    else stats.partial.push(at);
  };
  client.transcribeSamples = (samples, options) => {
    const task = (async () => {
      const interim = !!options.interim;
      if (interim) {
        stats.calls++;
        stats.samples += samples.length;
        if (start) stats.first.push(at);
        start = false;
      } else {
        start = true;
        stats.final.push([at, options.voicedDurationMs, digest(samples)]);
        if (trial) {
          stats.peak_window = Math.max(stats.peak_window, samples.length);
          stats.decode_samples += samples.length;
        }
      }
      if (trial?.hum) {
        if (!!options.reduceSteadyHum === interim)
          throw new Error("Invalid final-only filter option");
        const begin = performance.now();
        const transfer = copyLocalSpeechSamples(samples, options);
        if (!interim) stats.copyMs.push(performance.now() - begin);
        if (digest(transfer) !== digest(samples)) {
          if (interim) throw new Error("Filtered a preview");
          stats.filtered++;
        }
        samples = transfer;
      }
      prepared = null;
      await self.onmessage({
        data: {
          type: "transcribe",
          id: ++serial,
          samples,
          sampleRate: 16000,
          interim,
          voicedDurationMs: options.voicedDurationMs,
        },
      });
      let text = "";
      if (prepared?.length) {
        const key = (interim ? "g" : "b") + digest(prepared);
        if (!cache.has(key)) {
          await send({
            kind: "decode",
            interim,
            pcm: prepared.toString("base64"),
          });
          const reply = await read();
          if (typeof reply.text !== "string") throw new Error("No transcript");
          cache.set(key, reply.text);
        }
        text = cache.get(key);
      }
      if (!interim) stats.decoded.push(text);
      return { text };
    })();
    pending = task.catch((e) => {
      failure = e;
    });
    return task;
  };
  async function settle() {
    if (!pending) return;
    await pending;
    pending = null;
    if (failure) throw failure;
    await recognizer.uploadChain;
    await new Promise((resolve) => setImmediate(resolve));
  }
  for (let i = 0; i < input.length; i += 320) {
    const frame = input.subarray(i, i + 320);
    at = i + frame.length;
    meter.measure(frame);
    quiet = !!model?.quiet(frame);
    recognizer.consumeSamples16k(frame, meter);
    if (pending) await settle();
  }
  if (recognizer.inSpeech && recognizer.voicedSamples >= 1440) {
    recognizer.flushCurrentSegment(false);
    await settle();
  }
  if (recognizer.pendingUploads.size || recognizer.interimInFlight)
    throw new Error("Unfinished decode");
  return stats;
}

try {
  await send({ kind: "ready", worker: digest(source) });
  for (;;) {
    const item = await read();
    if (item.kind === "done") break;
    if (item.kind !== "clip") throw new Error("Expected clip");
    const pcm = Buffer.from(item.audio, "base64");
    const input = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
    const cache = new Map();
    if (studyBoundaries) {
      if (
        !Array.isArray(item.trials) ||
        !item.trials.length ||
        typeof item.interims !== "boolean" ||
        !Array.isArray(item.ref)
      )
        throw new Error("Expected a set of segmentation policies");
      const result = {};
      for (const name of item.trials) {
        const s = await simulate(input, item.ref, false, cache, {
          name: name === "hum" ? "original" : name,
          hum: name === "hum",
          interims: item.interims,
        });
        result[name] = {
          calls: s.calls,
          preview_samples: s.samples,
          finals: s.final.length,
          first_final: s.final[0]?.[0] ?? null,
          first_preview: s.partial[0] ?? null,
          forced: s.forced,
          at_dip: s.at_dip,
          decode_samples: s.decode_samples,
          peak_window: s.peak_window,
          transcript: s.output.join(" "),
          before_join: s.decoded.join(" "),
          ...(name === "hum"
            ? { filtered: s.filtered, copy_ms: s.copyMs }
            : {}),
        };
      }
      await send({ kind: "segments", result });
      continue;
    }
    const before = await simulate(input, item.ref, false, cache);
    const after = await simulate(input, item.ref, true, cache);
    if (
      JSON.stringify(before.final) !== JSON.stringify(after.final) ||
      JSON.stringify(before.decoded) !== JSON.stringify(after.decoded)
    )
      throw new Error("Changed final audio, timing or raw decoding");
    const firstEqual =
      JSON.stringify(before.first) === JSON.stringify(after.first);
    const result = [before, after].map((s) => ({
      calls: s.calls,
      samples: s.samples,
      finals: s.final.length,
      transcript: s.output.join(" "),
      first_nonempty: s.partial[0] ?? null,
    }));
    await send({ kind: "result", firstEqual, result });
  }
} finally {
  channel.close();
  await vite.close();
}
