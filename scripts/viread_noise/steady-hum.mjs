// A local pipe to the exact function used for final on-device recognition.
// Only the benchmark process receives waveform data. No audio is written.
import { once } from "node:events";
import { reduceSteadyHum16k } from "../../frontend/lib/reading/steady-hum.ts";

let tail = Buffer.alloc(0);
for await (const chunk of process.stdin) {
  tail = Buffer.concat([tail, chunk]);
  while (tail.length >= 4) {
    const size = tail.readUInt32LE();
    if (size % 4 || size > 4 * 16_000 * 90) throw new Error("Invalid clip");
    if (tail.length < 4 + size) break;
    const samples = new Float32Array(size / 4);
    Buffer.from(samples.buffer).set(tail.subarray(4, size + 4));
    tail = tail.subarray(size + 4);
    const start = performance.now();
    const count = reduceSteadyHum16k(samples);
    const header = Buffer.alloc(12);
    header.writeUInt32LE(count);
    header.writeDoubleLE(performance.now() - start, 4);
    if (!process.stdout.write(Buffer.concat([header, Buffer.from(samples.buffer)])))
      await once(process.stdout, "drain");
  }
}
if (tail.length) throw new Error("Truncated input");
