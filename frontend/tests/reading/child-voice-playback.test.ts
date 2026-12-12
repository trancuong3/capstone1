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
  setSpeechVolume,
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
import {
  installDeviceTtsFixture,
  makeDeviceSpeech,
} from "./device-tts-fixture";

const players: TtsPlayback[] = [];
let device: ReturnType<typeof installDeviceTtsFixture>;

function player(
  speech: Partial<SpeechService> = {},
  studio: Partial<VoiceStudioService> = {},
) {
  const playback = new TtsPlayback(
    speech as SpeechService,
    studio as VoiceStudioService,
  );
  players.push(playback);
  return playback;
}

function lesson(word = "bé") {
  const plan = buildPhonicsLesson(word);
  if (!plan.supported) throw new Error("Expected Vietnamese lesson");
  return plan;
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
  resetSpeechPreferencesCache();
  resetVoiceLockAndPolicyForTests();
  resetVoiceEngineStatus();
  resetSharedPhonicsCachesForTests();
  setSpeechPreferences({ voiceId: "local_north_truc_ly", speed: 0.9 });
  setSpeechVolume(0.65);
  setVoicePolicyPreferences({
    providerMode: "local_only",
    allowGoogleTtsFallback: false,
  });
  lockSessionVoice("child-voice", {
    voiceId: "local_north_truc_ly",
    speed: 0.9,
  });
  setCachedVoiceEngineHealth({
    local: { available: false, tts_ready: false },
    google: { tts_configured: false },
  } as never);
  device = installDeviceTtsFixture();
});

afterEach(() => {
  players.splice(0).forEach((playback) => playback.dispose());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("child guidance playback", () => {
  it("offline readers use the selected device voice without any synthesis HTTP call", async () => {
    setCachedVoiceEngineHealth({
      local: { available: true, tts_ready: true },
      google: { tts_configured: true },
    } as never);
    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleTtsFallback: true,
    });
    setSpeechPreferences({ voiceId: "local_north_thien_minh" });
    lockSessionVoice("child-voice", {
      voiceId: "local_north_thien_minh",
      forceUpdate: true,
    });
    const synthesize = vi.fn<SpeechService["synthesize"]>();
    const synthesizeTimed = vi.fn<VoiceStudioService["synthesizeTimed"]>();
    const onPlay = vi.fn();
    const done = player(
      { synthesize },
      { synthesizeTimed },
    ).playWithWordTimings(["Bé", "đọc", "sách"], {
      text: "Bé đọc sách.",
      deviceOnly: true,
      onPlay,
    });
    void done.catch(() => {});
    await vi.advanceTimersByTimeAsync(100);
    await done;
    expect(onPlay).toHaveBeenCalledOnce();
    expect(device.synthesize).toHaveBeenCalledWith(
      "Bé đọc sách.",
      expect.objectContaining({ gender: "male", speed: 0.9 }),
    );
    expect(getVoiceEngineStatus().tts.voiceId).toBe("local_north_thien_minh");
    expect(synthesize).not.toHaveBeenCalled();
    expect(synthesizeTimed).not.toHaveBeenCalled();
    expect(device.browserSpeak).not.toHaveBeenCalled();
  });

  it("keeps the current voice and rate when preferences change between steps", async () => {
    const p = player();
    const plan = lesson();
    const onStepChange = vi.fn();
    const done = p.playPhonicsLesson(plan, {
      isPrivateBook: true,
      onStepChange,
    });
    void done.catch(() => {});
    await vi.advanceTimersByTimeAsync(10);
    expect(onStepChange).toHaveBeenCalledTimes(1);

    setSpeechPreferences({ voiceId: "local_north_thien_minh", speed: 1.2 });
    lockSessionVoice("child-voice", {
      voiceId: "local_north_thien_minh",
      speed: 1.2,
      forceUpdate: true,
    });
    p.handlePreferencesChange();
    await vi.runAllTimersAsync();
    await done;

    expect(device.stream).toHaveBeenCalledOnce();
    expect(device.stream).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ gender: "female", speed: 0.9 }),
    );
    expect(onStepChange.mock.calls).toEqual(
      plan.steps.map((step) => [step.index, step]),
    );
    expect(getVoiceEngineStatus().tts.voiceId).toBe("local_north_truc_ly");
    expect(device.browserSpeak).not.toHaveBeenCalled();
  });

  it("aborts an unresponsive server request after 250ms and starts the ready device model", async () => {
    setCachedVoiceEngineHealth({
      local: { available: true, tts_ready: true },
      google: { tts_configured: false },
    } as never);
    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleTtsFallback: false,
    });
    device.isReady.mockReturnValue(true);
    let requestSignal: AbortSignal | undefined;
    const synthesizePhonics = vi.fn<
      NonNullable<SpeechService["synthesizePhonics"]>
    >((_steps, options) => {
      requestSignal = options?.signal;
      return new Promise(() => {});
    });
    const p = player({ synthesizePhonics });
    const onPlay = vi.fn();
    const done = p.playPhonicsLesson(lesson(), {
      cacheScope: "CATALOG",
      onPlay,
    });
    void done.catch(() => {});
    await vi.advanceTimersByTimeAsync(200);
    expect(synthesizePhonics).toHaveBeenCalledOnce();
    expect(requestSignal?.aborted).toBe(false);
    expect(onPlay).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(requestSignal?.aborted).toBe(true);
    expect(onPlay).toHaveBeenCalledOnce();
    expect(device.stream).toHaveBeenCalledOnce();
    expect(device.browserSpeak).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    await done;
  });

  it("starts the same warm model in under a second if phonics streaming fails", async () => {
    device.isReady.mockReturnValue(true);
    device.stream.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error("stream failed")), 500),
        ),
    );
    const plan = lesson("thấp");
    device.synthesizePhonics.mockResolvedValue({
      ...makeDeviceSpeech(),
      stepTimings: plan.steps.map((step, i) => ({
        index: step.index,
        startSec: i * 0.04,
        endSec: (i + 1) * 0.04,
      })),
    });
    const onPlay = vi.fn();
    const done = player().playPhonicsLesson(plan, { onPlay });
    void done.catch(() => {});
    await vi.advanceTimersByTimeAsync(800);

    await done;
    expect(onPlay).toHaveBeenCalledOnce();
    expect(device.stream.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(device.synthesizePhonics).toHaveBeenCalledExactlyOnceWith(
      plan.steps.map(({ index, kind, spokenText, pauseAfterMs }) => ({
        index,
        kind,
        spokenText: spokenText.normalize("NFC"),
        pauseAfterMs,
      })),
      expect.objectContaining({ gender: "female", speed: 0.9 }),
    );
    expect(device.browserSpeak).not.toHaveBeenCalled();
  });

  it.each(["bé", "sớm", "nắng", "thấp", "thập"])(
    "plays every interactive phonics step for %s from the device model",
    async (word) => {
      const plan = lesson(word);
      const onPlay = vi.fn();
      const onStepChange = vi.fn();
      const done = player().playPhonicsLesson(plan, {
        isPrivateBook: true,
        onPlay,
        onStepChange,
      });
      void done.catch(() => {});
      await vi.advanceTimersByTimeAsync(100);
      expect(onPlay).toHaveBeenCalledOnce();
      await vi.runAllTimersAsync();
      await done;
      expect(onStepChange.mock.calls).toEqual(
        plan.steps.map((step) => [step.index, step]),
      );
      const requested = device.stream.mock.calls[0][0];
      expect(
        requested
          .filter((step) => step.index !== plan.steps[0].index)
          .map((step) => step.spokenText),
      ).toEqual(
        plan.steps.slice(1).map((step) => step.spokenText.normalize("NFC")),
      );
      expect(device.audio).toHaveLength(1);
      expect(device.audio[0].play).toHaveBeenCalledTimes(requested.length);
      expect(device.audio[0].volume).toBe(0.65);
      expect(getVoiceEngineStatus().tts.provider).toBe("wasm_tts");
      expect(device.browserSpeak).not.toHaveBeenCalled();
    },
  );

  it("a different guidance player aborts the old lesson and its delayed callbacks", async () => {
    const onStepChange = vi.fn();
    const first = player().playPhonicsLesson(lesson(), {
      isPrivateBook: true,
      onStepChange,
    });
    const firstResult = first.catch((error) => error);
    await vi.advanceTimersByTimeAsync(10);
    expect(onStepChange).toHaveBeenCalledOnce();
    const old = device.audio[0];
    const staleEnd = old.onended;
    const secondPlayer = player();
    const second = secondPlayer.playPhonicsLesson(lesson("nắng"), {
      isPrivateBook: true,
    });
    const secondResult = expect(second).rejects.toMatchObject({
      name: "AbortError",
    });
    staleEnd?.();
    await vi.advanceTimersByTimeAsync(10);

    expect((await firstResult).name).toBe("AbortError");
    expect(onStepChange).toHaveBeenCalledOnce();
    expect(old.paused).toBe(true);
    expect(old.onended).toBeNull();
    expect(device.audio).toHaveLength(2);
    secondPlayer.stop();
    await secondResult;
  });

  it("does not retry a failed later step in another engine after speech has started", async () => {
    device = installDeviceTtsFixture({ autoFinish: false });
    const done = player().playPhonicsLesson(lesson(), { isPrivateBook: true });
    const rejected = expect(done).rejects.toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(10);
    expect(device.audio).toHaveLength(1);
    const audio = device.audio[0];
    expect(audio.play).toHaveBeenCalledTimes(1);
    audio.finish();
    await vi.advanceTimersByTimeAsync(10);
    expect(device.audio).toHaveLength(1);
    expect(audio.play).toHaveBeenCalledTimes(2);
    audio.currentTime = 0.05;
    audio.onerror?.();
    await rejected;
    expect(device.stream).toHaveBeenCalledOnce();
    expect(device.synthesize).not.toHaveBeenCalled();
    expect(device.synthesizePhonics).not.toHaveBeenCalled();
    expect(device.browserSpeak).not.toHaveBeenCalled();
  });
});
