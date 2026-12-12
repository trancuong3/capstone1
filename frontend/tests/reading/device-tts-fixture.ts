import { vi } from "vitest";
import * as wasm from "@/lib/reading/browser-wasm-tts";
import type { VoiceGender } from "@/lib/reading/voice-persona";

const sampleRate = 22_050;
const durationSeconds = 0.25;

export function makeDeviceSpeech(gender: VoiceGender = "female") {
  const pcmBytes = Math.round(sampleRate * durationSeconds) * 2;
  const wavBuffer = new ArrayBuffer(44 + pcmBytes);
  const header = new DataView(wavBuffer);
  const writeTag = (offset: number, tag: string) => {
    for (let index = 0; index < tag.length; index += 1) {
      header.setUint8(offset + index, tag.charCodeAt(index));
    }
  };
  writeTag(0, "RIFF");
  header.setUint32(4, 36 + pcmBytes, true);
  writeTag(8, "WAVE");
  writeTag(12, "fmt ");
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  writeTag(36, "data");
  header.setUint32(40, pcmBytes, true);
  return { wavBuffer, sampleRate, durationSeconds, gender, synthMs: 6 };
}

export function installDeviceTtsFixture({
  ready = false,
  autoFinish = true,
} = {}) {
  const audio: DeviceAudio[] = [];
  class DeviceAudio {
    private source = "";
    private finishTimer: ReturnType<typeof setTimeout> | undefined;
    duration = durationSeconds;
    currentTime = 0;
    volume = 1;
    playbackRate = 1;
    defaultPlaybackRate = 1;
    paused = true;
    ended = false;
    preservesPitch = false;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeupdate: (() => void) | null = null;
    onloadedmetadata: (() => void) | null = null;
    onpause: (() => void) | null = null;
    onwaiting: (() => void) | null = null;
    onstalled: (() => void) | null = null;

    constructor(src: string) {
      this.src = src;
      audio.push(this);
    }

    get src() {
      return this.source;
    }

    set src(source: string) {
      clearTimeout(this.finishTimer);
      this.source = source;
      this.currentTime = 0;
      this.ended = false;
      this.paused = true;
    }

    play = vi.fn(async () => {
      this.paused = false;
      if (autoFinish) {
        this.finishTimer = setTimeout(() => {
          if (!this.paused) this.finish();
        }, 25);
      }
    });

    pause = vi.fn(() => {
      clearTimeout(this.finishTimer);
      this.paused = true;
    });

    finish() {
      this.currentTime = this.duration;
      this.ended = true;
      this.paused = true;
      this.onended?.();
    }
  }

  vi.stubGlobal("Audio", DeviceAudio);
  vi.stubGlobal(
    "URL",
    class AudioFixtureURL extends URL {
      static createObjectURL = vi.fn(() => "blob:device-tts");
      static revokeObjectURL = vi.fn();
    },
  );
  vi.spyOn(wasm, "detectBrowserWasmTtsSupport").mockReturnValue({
    supported: true,
  } as ReturnType<typeof wasm.detectBrowserWasmTtsSupport>);
  const browserSpeak = vi.fn();
  vi.stubGlobal("SpeechSynthesisUtterance", class {});
  vi.stubGlobal("speechSynthesis", {
    getVoices: () => [
      { name: "Vietnamese browser voice", lang: "vi-VN", localService: true },
    ],
    speak: browserSpeak,
    cancel: vi.fn(),
  });

  const isReady = vi.fn(() => ready);
  const init = vi.fn<wasm.BrowserWasmTtsClient["init"]>(async () => {
    isReady.mockReturnValue(true);
  });
  const synthesize = vi.fn<wasm.BrowserWasmTtsClient["synthesize"]>(
    async (_text, options) => makeDeviceSpeech(options?.gender),
  );
  const synthesizePhonics =
    vi.fn<wasm.BrowserWasmTtsClient["synthesizePhonics"]>();
  const stream = vi.fn<wasm.BrowserWasmTtsClient["synthesizePhonicsStream"]>(
    async (steps, options) => {
      steps.forEach((step, sequenceIndex) => {
        options.onStepReady({
          ...makeDeviceSpeech(options.gender),
          stepIndex: step.index,
          sequenceIndex,
          totalSteps: steps.length,
          pauseAfterMs: step.pauseAfterMs,
        });
      });
    },
  );
  const client = {
    init,
    isReady,
    synthesize,
    synthesizePhonics,
    synthesizePhonicsStream: stream,
  };
  vi.spyOn(wasm, "getBrowserWasmTtsClient").mockReturnValue(
    client as unknown as wasm.BrowserWasmTtsClient,
  );
  return {
    audio,
    browserSpeak,
    init,
    isReady,
    synthesize,
    synthesizePhonics,
    stream,
  };
}
