// Node evaluation of the exact browser binary, not another VAD version.
// Input consists of a little-endian length in bytes followed by mono f32 PCM.
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
const wasm = new WebAssembly.Module(readFileSync(process.argv[2]));
if (WebAssembly.Module.imports(wasm).length)
  throw new Error("The voice activity model must not have imports");
const { memory, input, reset, predict } = new WebAssembly.Instance(wasm).exports;
const block = new Float32Array(memory.buffer, input(), 256);

function probe(samples) {
  reset();
  const scores = [];
  const start = performance.now();
  for (let i = 0; i < samples.length; i += block.length) {
    const frame = samples.subarray(i, i + block.length);
    if (frame.length < block.length) block.fill(0);
    block.set(frame);
    const p = predict();
    if (!(p >= 0 && p <= 1)) throw new Error("Invalid Earshot score");
    scores.push(p);
  }
  const elapsed = performance.now() - start;
  return { scores, elapsed };
}
const bytes = readFileSync(0);
const results = [];
for (let i = 0; i < bytes.length; ) {
  const size = bytes.readUInt32LE(i);
  i += 4;
  if (!size || size % 4 || size > 30 * 16000 * 4 || i + size > bytes.length)
    throw new Error("Invalid PCM packet");
  const data = bytes.buffer.slice(bytes.byteOffset + i, bytes.byteOffset + i + size);
  const samples = new Float32Array(data);
  const result = probe(samples);
  if (!results.length) {
    probe(new Float32Array(4096).fill(0.25));
    const again = probe(samples);
    if (again.scores.some((p, i) => p !== result.scores[i]))
      throw new Error("State leaked across inputs");
  }
  results.push(result);
  i += size;
}
process.stdout.write(JSON.stringify({ node: process.version, results }));
