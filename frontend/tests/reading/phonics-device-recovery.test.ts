import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpeechService } from "@/lib/api/speech-service";
import type { VoiceStudioService } from "@/lib/api/voice-studio-service";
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
import { installDeviceTtsFixture } from "./device-tts-fixture";

let player: TtsPlayback | null = null;
let device: ReturnType<typeof installDeviceTtsFixture>;
const serverPhonics = vi.fn<NonNullable<SpeechService["synthesizePhonics"]>>();

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
  resetSpeechPreferencesCache();
  resetVoiceLockAndPolicyForTests();
  resetVoiceEngineStatus();
  resetSharedPhonicsCachesForTests();
  setVoicePolicyPreferences({
    providerMode: "local_only",
    allowGoogleTtsFallback: false,
  });
  setCachedVoiceEngineHealth({
    local: { available: false, tts_ready: false, stt_ready: false },
    google: { tts_configured: false, tts_cooldown: false },
  } as never);
  device = installDeviceTtsFixture();
  serverPhonics.mockReset();
  player = new TtsPlayback(
    { synthesizePhonics: serverPhonics } as unknown as SpeechService,
    {} as VoiceStudioService,
  );
});

afterEach(() => {
  player?.dispose();
  player = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("phonics device recovery", () => {
  it.each([
    ["Mỗi", "local_north_truc_ly", "female"],
    ["tròn", "local_north_truc_ly", "female"],
    ["mốt", "local_north_thien_minh", "male"],
  ])(
    "spells and replays every step of %s with device voice %s",
    async (word, voiceId, gender) => {
      setSpeechPreferences({ voiceId, speed: 0.9 });
      lockSessionVoice("phonics-device-recovery", { voiceId, speed: 0.9 });
      const plan = buildPhonicsLesson(word);
      if (!plan.supported || !player)
        throw new Error("Expected supported lesson");

      const onStepChange = vi.fn();
      const onEnded = vi.fn();
      const options = { isPrivateBook: true, onStepChange, onEnded };
      const expectedSteps = plan.steps.map((step) => [step.index, step]);
      const first = player.playPhonicsLesson(plan, options);
      void first.catch(() => {});
      await vi.runAllTimersAsync();
      await first;
      expect(onStepChange.mock.calls).toEqual(expectedSteps);
      expect(onEnded).toHaveBeenCalledOnce();
      expect(device.stream).toHaveBeenCalledExactlyOnceWith(
        expect.any(Array),
        expect.objectContaining({ gender, speed: 0.9 }),
      );
      expect(getVoiceEngineStatus().tts).toMatchObject({
        provider: "wasm_tts",
        voiceId,
        voiceGender: gender,
      });

      onStepChange.mockClear();
      const replay = player.playPhonicsLesson(plan, options);
      void replay.catch(() => {});
      await vi.runAllTimersAsync();
      await replay;
      expect(onStepChange.mock.calls).toEqual(expectedSteps);
      expect(onEnded).toHaveBeenCalledTimes(2);
      // Private lessons never use the shared stream cache, even on replay.
      expect(device.stream).toHaveBeenCalledTimes(2);
      expect(device.stream).toHaveBeenLastCalledWith(
        expect.any(Array),
        expect.objectContaining({ gender, speed: 0.9 }),
      );
      expect(device.synthesizePhonics).not.toHaveBeenCalled();
      expect(device.synthesize).not.toHaveBeenCalled();
      expect(serverPhonics).not.toHaveBeenCalled();
      expect(device.browserSpeak).not.toHaveBeenCalled();
    },
  );

  it("surfaces a cold-model error without changing the selected voice or sending private text", async () => {
    setSpeechPreferences({ voiceId: "local_north_thien_minh", speed: 0.9 });
    lockSessionVoice("phonics-device-recovery", {
      voiceId: "local_north_thien_minh",
      speed: 0.9,
    });
    const plan = buildPhonicsLesson("mốt");
    if (!plan.supported || !player)
      throw new Error("Expected supported lesson");
    device.init.mockRejectedValueOnce(new Error("Model download failed"));
    const onPlay = vi.fn();

    await expect(
      player.playPhonicsLesson(plan, { isPrivateBook: true, onPlay }),
    ).rejects.toThrow();
    expect(player.getState()).toBe("error");
    expect(device.init).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ gender: "male" }),
    );
    expect(device.stream).not.toHaveBeenCalled();
    expect(device.synthesizePhonics).not.toHaveBeenCalled();
    expect(device.synthesize).not.toHaveBeenCalled();
    expect(onPlay).not.toHaveBeenCalled();
    expect(serverPhonics).not.toHaveBeenCalled();
    expect(device.browserSpeak).not.toHaveBeenCalled();
  });
});
