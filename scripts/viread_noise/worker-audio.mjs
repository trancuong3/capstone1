// Reuse the shipped ViRead worker to prepare audio. Substitute only the
// recognizer, returning exactly the waveform it would receive (mono float32).
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { once } from "node:events";

const source = readFileSync(new URL("../../frontend/public/workers/sherpa-stt-worker.js", import.meta.url), "utf8");
let output;
const self = {
  performance,
  postMessage(message) {
    if (message.type === "error") throw new Error(message.message);
  },
};
const bridge = {
  createStream() {
    return {
      acceptWaveform(sampleRate, samples) {
        if (sampleRate !== 16000) throw new Error("Unexpected sample rate");
        output = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
      },
      free() {},
    };
  },
  decode() {},
  getResult() { return { text: "" }; },
};
runInNewContext(source + "\nrecognizerInstance = bridge;", {
  self, Float32Array, Uint8Array, Map, Set, bridge, performance,
});

let tail = Buffer.alloc(0);
let id = 0;
for await (const bytes of process.stdin) {
  tail = Buffer.concat([tail, bytes]);
  while (tail.length >= 4) {
    const n = tail.readUInt32LE(0);
    if (n > 16000 * 30 * 4 || n % 4 !== 0) throw new Error("Invalid audio length");
    if (tail.length < n + 4) break;
    const input = new Float32Array(n / 4);
    Buffer.from(input.buffer).set(tail.subarray(4, 4+n));
    tail = tail.subarray(4+n);
    output = Buffer.alloc(0);
    await self.onmessage({data:{type:"transcribe", id: ++id, samples:input, sampleRate:16000, interim:false}});
    const header = Buffer.alloc(4);
    header.writeUInt32LE(output.length);
    if (!process.stdout.write(Buffer.concat([header, output]))) await once(process.stdout, "drain");
  }
}
if (tail.length) throw new Error("Incomplete sample frame");
