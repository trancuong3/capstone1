// Optional evaluation only. Pinned 48 kHz FastEnhancer-Web C/WASM package.
// Binary pipe: uint32 LE byte count followed by that many bytes of f32 mono.
// Compensate the one-hop delay measured on ViRead's synthetic voice previews.
import { once } from "node:events";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { endianness } from "node:os";

const [library, size] = process.argv.slice(2);
if (endianness() !== "LE" || !["tiny", "base"].includes(size))
  throw Error("Expected little-endian CPU and a pinned model variant");
const { loadModel } = await import(pathToFileURL(resolve(library)));
const model = await loadModel(size, { simd: true });
const hop = 512;
if (model.hopSize !== hop || model.sampleRate !== 48000 || model.nFft !== 1024)
  throw Error("Unexpected FastEnhancer configuration");

async function processClip(input) {
  const state = await model.createDenoiser();
  const result = new Float32Array(input.length);
  const frame = new Float32Array(hop);
  try {
    for (let i = 0; i < input.length + hop; i += hop) {
      frame.fill(0);
      frame.set(input.subarray(i, i + hop));
      const y = state.processFrame(frame);
      if (i >= hop) result.set(y.subarray(0, Math.min(hop, input.length + hop - i)), i - hop);
    }
    return Buffer.from(result.buffer);
  } finally {
    state.destroy();
  }
}

let pending = Buffer.alloc(0);
for await (const data of process.stdin) {
  pending = Buffer.concat([pending, data]);
  while (pending.length >= 4) {
    const n = pending.readUInt32LE(0);
    if (n > 48000 * 4 * 30 || n % 4) throw Error("Invalid audio size");
    if (pending.length < n + 4) break;
    const x = new Float32Array(n / 4);
    Buffer.from(x.buffer).set(pending.subarray(4, n + 4));
    pending = pending.subarray(n + 4);
    const y = await processClip(x);
    if (!process.stdout.write(y)) await once(process.stdout, "drain");
  }
}
if (pending.length) throw Error("Incomplete audio");
