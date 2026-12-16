// Local Silero v6.3 for the teacher sample only. Model under MIT.
// A 512-sample step matches the upstream 16 kHz streaming wrapper.
// Keep the previous 64 samples and both state tensors for each new frame.
export async function probeSilero(ort, session, samples) {
  const probabilities = new Float32Array(Math.ceil(samples.length / 512));
  const scratch = new Float32Array(576);
  const sr = new ort.Tensor("int64", BigInt64Array.of(16000n), []);
  let state = new ort.Tensor("float32", new Float32Array(256), [2, 1, 128]);
  try {
    for (let i = 0; i < probabilities.length; i++) {
      const start = i * 512;
      scratch.copyWithin(0, 512);
      scratch.fill(0, 64);
      scratch.set(samples.subarray(start, start + 512), 64);
      const input = new ort.Tensor("float32", scratch, [1, 576]);
      try {
        const { output, stateN } = await session.run({ input, state, sr });
        state.dispose();
        state = stateN;
        const value = output.data[0];
        output.dispose();
        if (!(value >= 0 && value <= 1))
          throw Error("Invalid speech probability");
        probabilities[i] = value;
      } finally {
        input.dispose();
      }
    }
    return probabilities;
  } finally {
    state.dispose();
    sr.dispose();
    await session.release();
  }
}
