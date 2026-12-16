/** Single-channel microphone capture. Loaded as an AudioWorklet via a local
 * Blob URL. Its exact source also runs in the offline sample integrity test. */
export const SPEECH_CAPTURE_WORKLET = `
class ViReadCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buf = null;
    this._len = 0;
    this._firstFrame = 0;
    this._targetChunk = Math.max(256, Math.round(sampleRate * 0.02));
  }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input || !input.length) return true;
    if (this._len === 0) this._firstFrame = currentFrame;
    // Copy each render quantum once. The output buffer is transferred
    // to the page, so the following block gets a new backing store.
    if (!this._buf || this._len + input.length > this._buf.length) {
      const room = Math.ceil((this._targetChunk - this._len) / input.length);
      const next = new Float32Array(this._len + room * input.length);
      if (this._len) next.set(this._buf.subarray(0, this._len));
      this._buf = next;
    }
    this._buf.set(input, this._len);
    this._len += input.length;
    if (this._len >= this._targetChunk) {
      const out = this._buf.length === this._len ? this._buf : this._buf.subarray(0, this._len);
      this._buf = null;
      this._len = 0;
      this.port.postMessage({ samples: out, firstFrame: this._firstFrame }, [out.buffer]);
    }
    return true;
  }
}
registerProcessor("viread-capture-processor", ViReadCaptureProcessor);
`;
