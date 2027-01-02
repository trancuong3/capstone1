import { vi } from "vitest";

type CaptureInput = (event: {
  inputBuffer: { getChannelData: () => Float32Array };
}) => void;

/** Feed only synthetic PCM into the production recognizer. Keep track ownership
 * observable without requesting permission from a real microphone. */
export function installSyntheticSpeechInput() {
  const inputs: Array<{ onaudioprocess: CaptureInput | null }> = [];
  const tracks: Array<ReturnType<typeof makeTrack>> = [];
  function makeTrack() {
    const track = Object.assign(new EventTarget(), {
      readyState: "live",
      onended: null,
      stop: vi.fn(() => {
        track.readyState = "ended";
      }),
    });
    return track;
  }
  class LocalStream {
    constructor(private readonly tracks: ReturnType<typeof makeTrack>[]) {}
    getTracks() {
      return this.tracks;
    }
    getAudioTracks() {
      return this.tracks;
    }
  }
  const getUserMedia = vi.fn(async () => {
    const track = makeTrack();
    tracks.push(track);
    return new LocalStream([track]);
  });
  class CaptureAudioContext {
    sampleRate = 16000;
    state = "running";
    destination = {};
    createMediaStreamSource() {
      return { connect: vi.fn(), disconnect: vi.fn() };
    }
    createGain() {
      return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
    }
    createScriptProcessor() {
      const processor = {
        connect: vi.fn(),
        disconnect: vi.fn(),
        onaudioprocess: null,
      };
      inputs.push(processor);
      return processor;
    }
    async close() {
      this.state = "closed";
    }
    async resume() {
      this.state = "running";
    }
  }

  function feed(input: CaptureInput, samples = new Float32Array(512)) {
    input({ inputBuffer: { getChannelData: () => samples } });
  }

  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia },
    onLine: true,
    userAgent: "web",
  });
  vi.stubGlobal("AudioContext", CaptureAudioContext);
  vi.stubGlobal("MediaStream", LocalStream);
  vi.stubGlobal("WebSocket", vi.fn());
  vi.stubGlobal("fetch", vi.fn());
  return { inputs, tracks, makeTrack, LocalStream, getUserMedia, feed };
}
