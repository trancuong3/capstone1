import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpeechService } from "@/lib/api/speech-service";
import type { VoiceStudioService } from "@/lib/api/voice-studio-service";
import * as wasm from "@/lib/reading/browser-wasm-tts";
import { buildPhonicsLesson } from "@/lib/reading/phonics-lesson";
import {
  lockSessionVoice,
  resetVoiceLockAndPolicyForTests,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";
import {
  resetSpeechPreferencesCache,
  setSpeechPreferences,
} from "@/lib/reading/speech-preferences";
import {
  resetSharedPhonicsCachesForTests,
  TtsPlayback,
} from "@/lib/reading/tts-playback";
import {
  getVoiceEngineStatus,
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
} from "@/lib/reading/voice-engine-status";

class Utterance {
  lang = "";
  rate = 1;
  pitch = 1;
  volume = 1;
  voice: SpeechSynthesisVoice | null = null;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onboundary: (() => void) | null = null;
  constructor(readonly text: string) {}
}

const spoken: Utterance[] = [];
const browserVoice = {
  lang: "vi-VN",
  name: "Microsoft HoaiMy",
  voiceURI: "offline-vietnamese-female",
  localService: true,
  default: false,
} as SpeechSynthesisVoice;
let player: TtsPlayback | null = null;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetSpeechPreferencesCache();
  resetVoiceLockAndPolicyForTests();
  resetVoiceEngineStatus();
  resetSharedPhonicsCachesForTests();
  setSpeechPreferences({ voiceId: "local_north_truc_ly", speed: 0.9 });
  setVoicePolicyPreferences({
    providerMode: "local_only",
    allowGoogleTtsFallback: false,
  });
  lockSessionVoice("phonics-device-recovery", {
    voiceId: "local_north_truc_ly",
    speed: 0.9,
  });
  setCachedVoiceEngineHealth({
    local: { available: false, tts_ready: false, stt_ready: false },
    google: { tts_configured: false, tts_cooldown: false },
  } as never);
  spoken.length = 0;
  vi.stubGlobal("SpeechSynthesisUtterance", Utterance);
  vi.stubGlobal("speechSynthesis", {
    getVoices: () => [browserVoice],
    speak: (utterance: Utterance) => {
      spoken.push(utterance);
      queueMicrotask(() => {
        utterance.onstart?.();
        utterance.onend?.();
      });
    },
    cancel: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    speaking: false,
    pending: false,
    paused: false,
  });
  vi.spyOn(wasm, "detectBrowserWasmTtsSupport").mockReturnValue({
    supported: true,
  } as never);
});

afterEach(() => {
  player?.dispose();
  player = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("phonics device recovery", () => {
  it.each([
    ["Mỗi", "local_north_truc_ly"],
    ["tròn", "local_north_truc_ly"],
    ["mốt", "local_north_thien_minh"],
  ])(
    "spells and replays every step of %s with %s after WASM fails",
    async (word, voiceId) => {
      setSpeechPreferences({ voiceId, speed: 0.9 });
      lockSessionVoice("phonics-device-recovery", {
        voiceId,
        forceUpdate: true,
      });
      const lesson = buildPhonicsLesson(word);
      if (!lesson.supported) throw new Error("Expected supported lesson");
      const fail = () =>
        Promise.reject(new Error("WASM model download failed"));
      const stream =
        vi.fn<
          InstanceType<
            typeof wasm.BrowserWasmTtsClient
          >["synthesizePhonicsStream"]
        >(fail);
      const singleWav = vi.fn(fail);
      const synthesize = vi.fn(fail);
      vi.spyOn(wasm, "getBrowserWasmTtsClient").mockReturnValue({
        isReady: () => false,
        synthesizePhonicsStream: stream,
        synthesizePhonics: singleWav,
        synthesize,
      } as never);
      const serverPhonics = vi.fn(fail);
      player = new TtsPlayback(
        { synthesizePhonics: serverPhonics } as unknown as SpeechService,
        {} as VoiceStudioService,
      );
      const steps: number[] = [];
      const ended = vi.fn();
      await player.playPhonicsLesson(lesson, {
        isPrivateBook: true,
        onStepChange: (index) => steps.push(index),
        onEnded: ended,
      });
      expect(spoken.map((item) => item.text)).toEqual(
        lesson.steps.map((step) => step.spokenText.normalize("NFC")),
      );
      expect(steps).toEqual(lesson.steps.map((step) => step.index));
      expect(ended).toHaveBeenCalledOnce();
      expect(serverPhonics).not.toHaveBeenCalled();
      expect(singleWav).not.toHaveBeenCalled();
      expect(synthesize).not.toHaveBeenCalled();
      expect(stream).toHaveBeenCalledOnce();
      expect(stream.mock.calls[0]?.[1]).toEqual(
        expect.objectContaining({ initTimeoutMs: 4000, stepTimeoutMs: 4000 }),
      );
      expect(spoken.every((item) => item.voice === browserVoice)).toBe(true);
      expect(getVoiceEngineStatus().tts.provider).toBe("browser");
      expect(getVoiceEngineStatus().tts.voiceGender).toBe("female");

      // Keep the working device voice on replay without starting the failed
      // model again, including when it differs from the requested gender.
      spoken.length = 0;
      await player.playPhonicsLesson(lesson, { isPrivateBook: true });
      expect(spoken.map((item) => item.text)).toEqual(
        lesson.steps.map((step) => step.spokenText.normalize("NFC")),
      );
      expect(stream).toHaveBeenCalledOnce();
      expect(synthesize).not.toHaveBeenCalled();
    },
  );
});
