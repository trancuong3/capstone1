// Offline acoustic probe. Only local, hash-verified model bytes are available.
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { endianness as osEndianness } from "node:os";
import { createHash, webcrypto } from "node:crypto";
import { stripTypeScriptTypes } from "node:module";
import { AudioQualityMonitor, hasShortWordBlockingAudioIssue } from "../../frontend/lib/reading/audio-quality.ts";
import { prepareShortWordAudio } from "../../frontend/lib/reading/short-word-audio.ts";

const root = new URL("../../", import.meta.url);
const read = (name, coding) => readFileSync(new URL(name, root), coding);
const loadJs = (name) => read("frontend/public/" + name, "utf8");
const files = new Set(["encoder.int8.onnx", "decoder.onnx", "joiner.int8.onnx", "tokens.txt"]);
let answer;
const env = createContext({
  location: { href: "https://offline.invalid/workers/sherpa-stt-worker.js" },
  crypto: webcrypto, performance, TextEncoder, TextDecoder, URL, setTimeout, clearTimeout,
  console: { log() {}, warn() {}, error() {} },
  postMessage(reply) { if (reply.type !== "progress") answer = reply; },
  importScripts(...names) {
    for (const name of names) {
      if (!["/wasm/sherpa/sherpa-onnx-asr.js", "/wasm/sherpa/sherpa-onnx-wasm-main-vad-asr-clean.js"].includes(name))
        throw new Error("Unexpected worker dependency");
      if (name.endsWith("-clean.js")) {
        env.Module.wasmBinary = read("frontend/public/wasm/sherpa/sherpa-onnx-wasm-main-vad-asr.wasm");
      }
      runInContext(loadJs(name.slice(1)), env, { filename: name });
    }
  },
  async fetch(url) {
    const name = new URL(url).pathname.split("/").at(-1);
    if (!files.has(name)) throw new Error("Unexpected model dependency");
    const bytes = read(".cache/reading-research/" + name);
    return { ok: true, arrayBuffer: () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
  },
});
runInContext("self = globalThis;", env);
runInContext(loadJs("workers/sherpa-stt-worker.js"), env, {filename: "sherpa-stt-worker.js"});
let id = 0;
async function send(data, kind) {
  answer = null;
  await env.onmessage({ data: { ...data, id: ++id } });
  if (answer?.type !== kind || answer.id !== id)
    throw new Error("Offline worker did not return " + kind + " / " + (answer?.message || "no response"));
  return answer;
}

// Load the exact two timing constants and the detector, excluding UI imports.
// Fail closed if the source layout or the retry window changes.
const engine = read("frontend/lib/reading/word-practice-engine.ts", "utf8");
function section(begin, end) {
  const start = engine.indexOf(begin);
  const finish = engine.indexOf(end, start);
  if (start < 0 || finish <= start || engine.lastIndexOf(begin) !== start)
    throw new Error("Review the changed short-word activity code");
  return engine.slice(start, finish);
}
const source =
  section("export const SHORT_WORD_CAPTURE_CONFIG =", "export const PHRASE_CAPTURE_CONFIG =") +
  section("export function hasShortWordSpeechActivity(", "export interface ShortWordKeytermPass2Input");
const { hasShortWordSpeechActivity, RETRY_WORD_CAPTURE_CONFIG: config } =
  await import("data:text/javascript;base64," + Buffer.from(stripTypeScriptTypes(source)).toString("base64"));
const { pollIntervalMs, noSpeechTimeoutMs } = config;
if (pollIntervalMs !== 60 || noSpeechTimeoutMs !== 3000)
  throw new Error("Review the changed retry window");

function observe(input, fps) {
  const monitor = new AudioQualityMonitor({ mode: "short-word" });
  // Simulated AnalyserNode, 48 kHz, no browser speech events. At equal times
  // the animation frame is taken first. Stop at onset: the experiment only
  // changes what happens to a discarded take with no observed onset.
  const frame = new Float32Array(2048);
  let index = 1, previousSpeechDurationMs = 0, quality;
  for (let poll = pollIntervalMs; poll <= noSpeechTimeoutMs; poll += pollIntervalMs) {
    while (index * 1000 <= poll * fps) {
      const end = index * (48000 / fps);
      if (end < frame.length) frame.fill(0);
      frame.set(input.subarray(Math.max(0, end - frame.length), end), Math.max(0, frame.length - end));
      quality = monitor.addFrame(frame, (index * 1000) / fps);
      index++;
    }
    if (hasShortWordSpeechActivity({
      quality, previousSpeechDurationMs, isSpeakingNow: quality.isSpeaking,
      audioLevel: Math.min(100, Math.round(quality.rms * 500)),
      hasLiveBrowserSpeech: false, speechObserved: false,
    })) return { onset: true };
    previousSpeechDurationMs = quality.speechDurationMs;
  }
  return { onset: false, quality };
}

let ready = false;
// The simulation supplies decoded, mono 16 kHz PCM, bypassing MediaRecorder
// codecs only. It never asks for permission or opens a recording device.
async function probe(bytes) {
  const x = new Float32Array(bytes.buffer, bytes.byteOffset, 48000);
  const y = new Float32Array(bytes.buffer, bytes.byteOffset + x.byteLength, 144000);
  if (!x.every(Number.isFinite) || !y.every(Number.isFinite)) throw new Error("Invalid samples");
  const { onset, quality } = observe(y, 60);
  const record = { onset, onset30: observe(y, 30).onset, onset120: observe(y, 120).onset };
  if (onset) return record;
  record.status = quality.status;
  record.speechMs = quality.speechDurationMs;
  record.blocked = hasShortWordBlockingAudioIssue(quality);
  record.active = quality.isSpeaking;
  record.clipped = quality.clipped;
  if (record.blocked) return record;
  globalThis.OfflineAudioContext = class {
    constructor(channels, length, rate) {
      if (channels !== 1 || rate !== 16000) throw new Error("Unexpected decoder format");
    }
    async decodeAudioData() { return { numberOfChannels: 1, getChannelData: () => x }; }
  };
  let take;
  try {
    take = await prepareShortWordAudio(new Blob([]));
  } finally {
    delete globalThis.OfflineAudioContext;
  }
  record.prepared = !!take;
  if (!take) return record;
  if (!take.pcm16k?.length || !take.pcm16k.every(Number.isFinite))
    throw new Error("Invalid prepared PCM");
  if (!ready) {
    await send({ type: "init" }, "ready");
    // This second recognizer is constructed only after beam search succeeds.
    if (!runInContext("!!greedyRecognizerInstance", env))
      throw new Error("Missing confirmation of beam search initialization");
    ready = true;
  }
  const response = await send({
    type: "transcribe", samples: take.pcm16k, sampleRate: 16000,
    voicedDurationMs: quality.speechDurationMs, interim: false,
  }, "result");
  const words = response.text.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  record.tokens = words.length;
  // The expected answer never enters this process. The ephemeral digest
  // travels only over the private local pipe and is excluded from reports.
  if (words.length === 1) record.single = createHash("sha256").update(words[0]).digest("hex");
  return record;
}

if (osEndianness() !== "LE")
  throw new Error("Little-endian input required");
const packet = Buffer.alloc((48000 + 144000) * 4);
process.stdout.write(JSON.stringify({ protocol: 1, node: process.version }) + "\n");
let offset = 0;
for await (const chunk of process.stdin) {
  let index = 0;
  while (index < chunk.length) {
    const n = Math.min(packet.length - offset, chunk.length - index);
    chunk.copy(packet, offset, index, index + n);
    offset += n;
    index += n;
    if (offset === packet.length) {
      const result = await probe(packet);
      process.stdout.write(JSON.stringify(result) + "\n");
      offset = 0;
    }
  }
}
if (offset) throw new Error("Truncated input");
if (ready) await send({ type: "dispose" }, "disposed");
