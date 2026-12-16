// Offline onset probe only. Do not use its result to gate the acoustic comparison.
import { readFileSync } from "node:fs";
import {
  detectSpeechActivity,
  INITIAL_NOISE_FLOOR,
  SpeechBandMeter16k,
} from "../../frontend/lib/reading/speech-band-meter.ts";

// Use the first 20 ms onset decision, independently of the recognizer.
// The 90 ms counter mirrors the minimum active duration in the local segmenter.
// It does not model later segment merging, text matching or score updates.
function probe(samples) {
  const meter = new SpeechBandMeter16k();
  let floor = INITIAL_NOISE_FLOOR;
  let started = false;
  let onset = false;
  let active = 0;
  let quietFrames = 0;
  for (let i = 0; i < samples.length; i += 320) {
    const frame = samples.subarray(i, i + 320);
    let energy = 0;
    let peak = 0;
    for (const x of frame) {
      energy += x * x;
      peak = Math.max(peak, Math.abs(x));
    }
    meter.measure(frame);
    const verdict = detectSpeechActivity(
      Math.sqrt(energy / frame.length),
      peak,
      floor,
      meter,
    );
    if (!started && !verdict.isOnsetFrame) {
      floor = verdict.quietFloor;
      continue;
    }
    if (!started || verdict.isVoicedFrame) {
      started = onset = true;
      active += frame.length;
      quietFrames = 0;
      if (active >= 1440) return { onset, active90: true };
    } else if (++quietFrames >= 16) {
      // The first quiet frame is ignored. A further 300 ms ends the segment.
      started = false;
      active = quietFrames = 0;
    }
  }
  return { onset, active90: false };
}

const bytes = readFileSync(0);
const results = [];
for (let i = 0; i < bytes.length; ) {
  const size = bytes.readUInt32LE(i);
  i += 4;
  if (!size || size % 4 || size > 30 * 16000 * 4 || i + size > bytes.length)
    throw new Error("Invalid PCM packet");
  const data = bytes.buffer.slice(bytes.byteOffset + i, bytes.byteOffset + i + size);
  results.push(probe(new Float32Array(data)));
  i += size;
}
process.stdout.write(JSON.stringify({ node: process.version, results }));
