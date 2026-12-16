// @vitest-environment node
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { SPEECH_CAPTURE_WORKLET } from "@/lib/reading/speech-capture-worklet";

interface Packet {
  firstFrame: number;
  samples: Float32Array;
}

describe("Microphone worklet sample integrity", () => {
  it.each([8000, 16000, 44100, 48000, 96000])(
    "preserves all samples, timestamps and transfer ownership at %i Hz",
    (sampleRate) => {
      const packets: Packet[] = [];
      let start = 0;
      let next = 0;
      let callbacks = 0;
      type Processor = { process: (inputs: Float32Array[][]) => boolean };
      let create!: new () => Processor;
      const env = {
        currentFrame: 0,
        sampleRate,
        Float32Array,
        AudioWorkletProcessor: class {
          port = {
            postMessage(packet: Packet, transfer: ArrayBuffer[]) {
              expect(transfer).toHaveLength(1);
              expect(transfer[0]).toBe(packet.samples.buffer);
              packets.push(structuredClone(packet, { transfer }));
              expect(packet.samples.byteLength).toBe(0);
            },
          };
        },
        registerProcessor(name: string, processor: new () => Processor) {
          expect(name).toBe("viread-capture-processor");
          create = processor;
        },
      };
      runInNewContext(SPEECH_CAPTURE_WORKLET, env);
      const processor = new create();
      expect(processor.process([])).toBe(true);
      expect(processor.process([[new Float32Array(0)]])).toBe(true);
      expect(packets).toHaveLength(0);
      const target = Math.max(256, Math.round(sampleRate * 0.02));
      for (const length of [
        128, 128, 80, 4096, 172, 17, 96, 256, 300, 63, 128, 101, 1987, 130, 1,
        4096,
      ]) {
        const frame = Float32Array.from({ length }, (_, i) => next + i);
        env.currentFrame = next;
        next += length;
        expect(
          processor.process([[frame, new Float32Array(length).fill(-2)]]),
        ).toBe(true);
        // A browser may immediately recycle the audio input.
        frame.fill(-1);
        if (next - start >= target) {
          const packet = packets[callbacks++];
          expect(packet.firstFrame).toBe(start);
          expect(packet.samples.length).toBe(next - start);
          expect(packet.samples.every((x, i) => x === start + i)).toBe(true);
          start = next;
        }
        expect(packets.length).toBe(callbacks);
      }
      expect(start).toBe(next);
    },
  );
});
