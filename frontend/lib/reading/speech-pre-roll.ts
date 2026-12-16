/**
 * Keep the samples immediately before speech, including a soft first consonant.
 * Quiet frames are frequent. Reuse one buffer and copy out once at onset so a
 * later microphone frame can never overwrite the samples being transcribed.
 */
export class SpeechPreRoll {
  private readonly data: Float32Array;
  private next = 0;
  private size = 0;

  constructor(capacity: number) {
    this.data = new Float32Array(capacity);
  }

  get length() {
    return this.size;
  }

  append(chunk: Float32Array) {
    const capacity = this.data.length;
    if (chunk.length >= capacity) {
      this.data.set(chunk.subarray(chunk.length - capacity));
      this.size = capacity;
      this.next = 0;
      return;
    }
    const space = capacity - this.next;
    if (chunk.length <= space) this.data.set(chunk, this.next);
    else {
      this.data.set(chunk.subarray(0, space), this.next);
      this.data.set(chunk.subarray(space));
    }
    this.next = (this.next + chunk.length) % capacity;
    this.size = Math.min(capacity, this.size + chunk.length);
  }

  drain() {
    const samples = new Float32Array(this.size);
    if (this.size < this.data.length || !this.next) {
      samples.set(this.data.subarray(0, this.size));
    } else {
      samples.set(this.data.subarray(this.next));
      samples.set(this.data.subarray(0, this.next), this.size - this.next);
    }
    this.clear();
    return samples;
  }

  clear() {
    this.data.fill(0, 0, this.size);
    this.size = 0;
    this.next = 0;
  }
}
