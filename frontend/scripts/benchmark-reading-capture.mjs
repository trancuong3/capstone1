// Node 24+. Count allocations, not resident memory or garbage-collector time.
// Process deterministic test signals only. The baseline is read at a pinned SHA.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { SPEECH_CAPTURE_WORKLET } from "../lib/reading/speech-capture-worklet.ts";
import { SpeechPreRoll } from "../lib/reading/speech-pre-roll.ts";

const baseline = "49dccf4c2d4180e4e6610c7fe978979558b0f849";
const file = "frontend/lib/reading/local-segment-speech-recognition.ts";
const previous = execFileSync("git", ["show", baseline + ":" + file], {
  cwd: fileURLToPath(new URL("../../", import.meta.url)),
});
assert.equal(
  createHash("sha256").update(previous).digest("hex"),
  "9d04a7ade9333818d796bd6caf8324f666bacd9cd2819e20f10e48bf77b55876",
);
const original = previous.toString("utf-8");
const oldWorklet = original.split("const workletCode = `")[1].split("`;")[0];
const oldAppend = original.match(
  /const merged = new Float32Array\(this\.preRoll\.length \+ chunk\.length\);[\s\S]*?: merged;/,
)?.[0];
assert(oldAppend);
const seconds = 60;
function tracker() {
  const stats = { buffers: 0, bytes: 0 };
  const Tracked = class extends Float32Array {
    constructor(...args) {
      super(...args);
      if (!(args[0] instanceof ArrayBuffer) && this.byteLength) {
        stats.buffers++;
        stats.bytes += this.byteLength;
      }
    }
  };
  return { Tracked, stats };
}
function capture(source, sampleRate, sizes) {
  const { Tracked, stats } = tracker();
  let processor,
    at = 0,
    emitted = 0,
    packets = 0;
  const checksum = createHash("sha256");
  const env = {
    Float32Array: Tracked,
    sampleRate,
    currentFrame: 0,
    AudioWorkletProcessor: class {
      port = {
        postMessage(message, transfer) {
          const { samples, firstFrame } = structuredClone(message, {
            transfer,
          });
          assert.equal(firstFrame, emitted);
          assert.equal(message.samples.byteLength, 0);
          emitted += samples.length;
          packets++;
          checksum.update(firstFrame + ":" + samples.length + "/");
          checksum.update(samples);
        },
      };
    },
    registerProcessor(name, cls) {
      assert.equal(name, "viread-capture-processor");
      processor = new cls();
    },
  };
  runInNewContext(source, env);
  for (let index = 0; at < seconds * sampleRate; index++) {
    const size = Math.min(
      sizes[index % sizes.length],
      seconds * sampleRate - at,
    );
    const chunk = new Float32Array(size);
    for (let i = 0; i < size; i++) chunk[i] = (((i + at) % 257) - 128) / 128;
    env.currentFrame = at;
    assert.equal(processor.process([[chunk]]), true);
    chunk.fill(NaN);
    at += size;
  }
  assert(at - emitted < Math.max(256, Math.round(sampleRate * 0.02)));
  return { stats, packets, emitted, sha256: checksum.digest("hex") };
}

function rolling(current) {
  const { Tracked, stats } = tracker();
  const Real = globalThis.Float32Array;
  const capacity = 7200;
  const frame = new Real(320);
  let tail;
  // Instrument only these synchronous buffer operations. Input is preallocated.
  try {
    globalThis.Float32Array = Tracked;
    const buffer = current
      ? new SpeechPreRoll(capacity)
      : runInNewContext(
          "({preRoll: new Float32Array(0), append(chunk){" + oldAppend + "}})",
          { Float32Array: Tracked, PRE_ROLL_SAMPLES: capacity },
        );
    for (let i = 0; i < seconds * 50; i++) {
      frame.fill(i);
      buffer.append(frame);
    }
    tail = current ? buffer.drain() : buffer.preRoll;
  } finally {
    globalThis.Float32Array = Real;
  }
  assert.equal(tail.length, capacity);
  return { stats, sha256: createHash("sha256").update(tail).digest("hex") };
}
function pair(before, after) {
  const { stats: a, ...x } = before;
  const { stats: b, ...y } = after;
  assert.deepEqual(x, y);
  assert(b.buffers < a.buffers);
  return { ...x, before: a, after: b };
}
const recordings = [];
for (const sampleRate of [16000, 44100, 48000]) {
  for (const sizes of [[128], [64, 128, 176, 256, 512, 128]]) {
    recordings.push({
      sampleRate,
      sizes,
      ...pair(
        capture(oldWorklet, sampleRate, sizes),
        capture(SPEECH_CAPTURE_WORKLET, sampleRate, sizes),
      ),
    });
  }
}
const result = {
  baseline,
  node: process.version,
  seconds,
  scope:
    "New Float32Array backing stores only. Not total RAM or latency. Packet hashes include sample offsets, lengths and payloads. The pending tail is not emitted until a full packet.",
  quiet_16k_frame_320: pair(rolling(false), rolling(true)),
  worklet: recordings,
};
console.log(JSON.stringify(result, null, 2));
if (process.argv[2])
  writeFileSync(
    process.argv[2],
    JSON.stringify(result, null, 2) + "\n",
    "utf8",
  );
