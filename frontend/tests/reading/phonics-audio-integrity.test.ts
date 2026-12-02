import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpeechService } from "@/lib/api/speech-service";
import type { VoiceStudioService } from "@/lib/api/voice-studio-service";
import * as wasm from "@/lib/reading/browser-wasm-tts";
import { buildPhonicsLesson } from "@/lib/reading/phonics-lesson";
import { resetVoiceLockAndPolicyForTests } from "@/lib/reading/session-voice-lock";
import {
  resetSpeechPreferencesCache,
  setSpeechPreferences,
} from "@/lib/reading/speech-preferences";
import {
  resetSharedPhonicsCachesForTests,
  TtsPlayback,
} from "@/lib/reading/tts-playback";
import {
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
} from "@/lib/reading/voice-engine-status";

const southernVoice = "local_south_thuc_doan";
const lesson = buildPhonicsLesson("tròn");

beforeEach(() => {
  localStorage.clear();
  resetSpeechPreferencesCache();
  resetVoiceLockAndPolicyForTests();
  resetVoiceEngineStatus();
  resetSharedPhonicsCachesForTests();
  setSpeechPreferences({ voiceId: southernVoice });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("phonics audio integrity", () => {
  it("does not silently substitute a Northern WASM lesson while warming a selected Southern catalog voice", async () => {
    if (!lesson.supported)
      throw new Error("Expected supported Vietnamese lesson");
    setCachedVoiceEngineHealth({
      local: { available: false, tts_ready: false },
      google: { tts_configured: false },
    } as never);
    vi.spyOn(wasm, "detectBrowserWasmTtsSupport").mockReturnValue({
      supported: true,
    } as never);
    const stream = vi.fn(async () => {});
    vi.spyOn(wasm, "getBrowserWasmTtsClient").mockReturnValue({
      isReady: () => true,
      synthesizePhonicsStream: stream,
    } as never);
    const synthesizePhonics = vi.fn(async () => ({
      audio: new Blob(["wav"], { type: "audio/wav" }),
      durationSeconds: 1,
      stepTimings: [],
    }));
    const player = new TtsPlayback(
      { synthesizePhonics } as unknown as SpeechService,
      {} as VoiceStudioService,
    );
    await player.prefetchPhonics(lesson, { cacheScope: "CATALOG" });
    expect(stream).not.toHaveBeenCalled();
    expect(synthesizePhonics).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ voiceId: southernVoice }),
    );
    player.dispose();
  });

  it("never reports a complete spelling lesson after only a whole-word fallback could be synthesized", async () => {
    if (!lesson.supported)
      throw new Error("Expected supported Vietnamese lesson");
    setCachedVoiceEngineHealth({
      local: { available: true, tts_ready: true },
      google: { tts_configured: false },
    } as never);
    vi.spyOn(wasm, "detectBrowserWasmTtsSupport").mockReturnValue({
      supported: false,
    } as never);
    const synthesize = vi.fn(async (text: string) => {
      if (text !== lesson.focusSyllable)
        throw new Error("Step audio unavailable");
      return new Blob(["word-only"], { type: "audio/wav" });
    });
    const player = new TtsPlayback(
      {
        synthesizePhonics: vi.fn(async () => {
          throw new Error("Phonics endpoint unavailable");
        }),
        synthesize,
      } as unknown as SpeechService,
      {} as VoiceStudioService,
    );
    vi.spyOn(
      player as unknown as { playAudio: () => Promise<number> },
      "playAudio",
    ).mockResolvedValue(1);
    const ended = vi.fn();
    await expect(
      player.playPhonicsLesson(lesson, { onEnded: ended }),
    ).rejects.toBeDefined();
    expect(ended).not.toHaveBeenCalled();
    expect(
      synthesize.mock.calls.every(([text]) => text !== lesson.focusSyllable),
    ).toBe(true);
    player.dispose();
  });
});
