// Shared by a real browser Worker and the offline Node benchmark. The caller
// loads the verified Shiguredo module once, then resets state for each clip.
export const RATE = 48_000;
export const FRAME = 480;
export const DELAY = 2 * FRAME;

export function denoiseClip(engine, source, frameTimes) {
  if (engine.frameSize !== FRAME || !(source instanceof Float32Array)) {
    throw new TypeError(
      "Expected RNNoise 480-sample frames and mono float32 PCM",
    );
  }
  const output = new Float32Array(source.length);
  if (source.length === 0) return output;
  const state = engine.createDenoiseState();
  const block = new Float32Array(FRAME);
  try {
    // The gain estimate is applied to the preceding spectral frame. Together
    // with overlap-add this delays the current Xiph implementation by 20 ms.
    // Always drain the tail, including a final partial input frame.
    for (let start = 0; start < source.length + DELAY; start += FRAME) {
      const t0 = frameTimes ? performance.now() : 0;
      block.fill(0);
      const count = Math.min(FRAME, source.length - start);
      for (let j = 0; j < count; j++) {
        const x = source[start + j];
        if (!Number.isFinite(x)) throw new TypeError("Non-finite input");
        block[j] = x * 32768;
      }
      state.processFrame(block);
      if (frameTimes) frameTimes.push(performance.now() - t0);
      const offset = start - DELAY;
      if (offset < 0) continue;
      const remaining = Math.min(FRAME, source.length - offset);
      for (let j = 0; j < remaining; j++) {
        if (!Number.isFinite(block[j])) throw new Error("Non-finite output");
        output[offset + j] = block[j] / 32768;
      }
    }
    return output;
  } finally {
    state.destroy();
  }
}
