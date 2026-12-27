import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpeechService } from "@/lib/api/speech-service";
import type { VoiceStudioService } from "@/lib/api/voice-studio-service";
import { requiresDeviceTeacherVoice } from "@/lib/reading/device-teacher-voice";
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

const server = {
  synthesize: vi.fn<SpeechService["synthesize"]>(),
  synthesizePhonics: vi.fn<NonNullable<SpeechService["synthesizePhonics"]>>(),
  synthesizeTimed: vi.fn<VoiceStudioService["synthesizeTimed"]>(),
};
const players: TtsPlayback[] = [];

function player() {
  const playback = new TtsPlayback(
    server as unknown as SpeechService,
    server as unknown as VoiceStudioService,
    requiresDeviceTeacherVoice,
  );
  players.push(playback);
  return playback;
}

function lesson() {
  const plan = buildPhonicsLesson("mốt");
  if (!plan.supported) throw new Error("Expected a supported lesson");
  return plan;
}

async function finish(promise: Promise<void>) {
  void promise.catch(() => {});
  await vi.runAllTimersAsync();
  await promise;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("NEXT_PUBLIC_API_URL", "https://speech.example.test");
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  resetVoiceLockAndPolicyForTests();
  resetSpeechPreferencesCache();
  resetVoiceEngineStatus();
  resetSharedPhonicsCachesForTests();
});

afterEach(() => {
  players.splice(0).forEach((playback) => playback.dispose());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("device teacher voice", () => {
  it("keeps a private passage out of shared device audio, including after a page switch", async () => {
    const device = installDeviceTtsFixture({ ready: true });
    setSpeechPreferences({ voiceId: "local_central_quang_son", speed: 0.9 });
    const family = player();
    const next = player();
    const line = "Bé ra vườn.";
    family.setCacheContext({
      bookId: "private-book",
      pageId: "page",
      pageRevisionId: "rev-1",
      isPrivateBook: true,
    });
    await finish(family.play(line));
    expect(device.synthesize).toHaveBeenCalledTimes(1);
    family.setCacheContext(null);
    await finish(next.play(line));
    expect(device.synthesize).toHaveBeenCalledTimes(2);
    await finish(next.play(line));
    expect(device.synthesize).toHaveBeenCalledTimes(2);
    await finish(next.play(line, { cacheScope: "PRIVATE" }));
    expect(device.synthesize).toHaveBeenCalledTimes(3);
    await finish(
      family.playWithWordTimings(line.split(" "), {
        text: line,
        isPrivateBook: true,
        onPlay: vi.fn(),
      }),
    );
    expect(device.synthesize).toHaveBeenCalledTimes(4);
    expect(server.synthesize).not.toHaveBeenCalled();
  });

  it("does not prefetch private words or reuse private spelling in a public player", async () => {
    const device = installDeviceTtsFixture({ ready: true });
    setSpeechPreferences({ voiceId: "local_central_quang_son", speed: 0.9 });
    const family = player();
    const next = player();
    family.setCacheContext({ isPrivateBook: true, pageId: "private-page" });
    await finish(family.prefetch("mốt", { wordSample: true }));
    await finish(family.prefetchPhonics(lesson()));
    expect(device.synthesize).not.toHaveBeenCalled();
    expect(device.stream).not.toHaveBeenCalled();
    await finish(family.playPhonicsLesson(lesson()));
    expect(device.stream).toHaveBeenCalledOnce();
    await finish(next.playPhonicsLesson(lesson()));
    expect(device.stream).toHaveBeenCalledTimes(2);
    expect(server.synthesizePhonics).not.toHaveBeenCalled();
  });

  it("does not reuse or publish an ephemeral story clip in a device cache", async () => {
    const device = installDeviceTtsFixture({ ready: true });
    setSpeechPreferences({ voiceId: "local_central_quang_son", speed: 0.9 });
    const first = player();
    const next = player();
    const line = "Hôm nay bé ra vườn.";
    await finish(first.play(line, { ephemeral: true }));
    await finish(first.play(line, { ephemeral: true }));
    await finish(next.play(line));
    expect(device.synthesize).toHaveBeenCalledTimes(3);
    await finish(next.play(line));
    expect(device.synthesize).toHaveBeenCalledTimes(3);
    await finish(
      first.playWithWordTimings(line.split(" "), {
        text: line,
        ephemeral: true,
        onPlay: vi.fn(),
      }),
    );
    expect(device.synthesize).toHaveBeenCalledTimes(4);
    expect(server.synthesize).not.toHaveBeenCalled();
  });

  it("uses the selected teacher for passage, phonics and practice despite a healthy server and an older session lock", async () => {
    const device = installDeviceTtsFixture({ ready: true });
    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleTtsFallback: true,
    });
    setCachedVoiceEngineHealth({
      local: { available: true, tts_ready: true },
      google: { tts_configured: true },
    } as never);
    lockSessionVoice("old-lesson", {
      voiceId: "google_vi_vn_neural2_a",
      speed: 1.4,
    });
    setSpeechPreferences({ voiceId: "local_central_quang_son", speed: 0.9 });
    const reading = player();
    const practice = player();
    const plan = lesson();
    const onPlay = vi.fn();

    const passage = reading.playWithWordTimings(["Bé", "đọc", "sách"], {
      text: "Bé đọc sách.",
      onPlay,
    });
    void passage.catch(() => {});
    await vi.advanceTimersByTimeAsync(100);
    expect(onPlay).toHaveBeenCalledOnce();
    await passage;
    const onStepChange = vi.fn();
    await finish(reading.playPhonicsLesson(plan, { onStepChange }));
    await finish(practice.play("Bây giờ đến lượt con."));

    const selectedVoice = expect.objectContaining({
      gender: "male",
      region: "central",
      speed: 0.9,
    });
    expect(device.synthesize).toHaveBeenCalledWith(
      "Bé đọc sách.",
      selectedVoice,
    );
    expect(device.synthesize).toHaveBeenCalledWith(
      "Bây giờ đến lượt con.",
      selectedVoice,
    );
    expect(device.stream).toHaveBeenCalledWith(
      expect.any(Array),
      selectedVoice,
    );
    expect(onStepChange.mock.calls).toEqual(
      plan.steps.map((step) => [step.index, step]),
    );
    expect(getVoiceEngineStatus().tts).toMatchObject({
      provider: "wasm_tts",
      voiceId: "local_central_quang_son",
      fallbackUsed: false,
    });
    expect(server.synthesize).not.toHaveBeenCalled();
    expect(server.synthesizePhonics).not.toHaveBeenCalled();
    expect(server.synthesizeTimed).not.toHaveBeenCalled();
    expect(device.browserSpeak).not.toHaveBeenCalled();
  });

  it("keeps phonics pending during first setup and plays as soon as the model is ready", async () => {
    const device = installDeviceTtsFixture();
    let ready!: () => void;
    device.init.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        ready = resolve;
      });
      device.isReady.mockReturnValue(true);
    });
    const playback = player();
    const onPlay = vi.fn();
    const pending = playback.playPhonicsLesson(lesson(), { onPlay });
    void pending.catch(() => {});

    await vi.advanceTimersByTimeAsync(2_500);
    expect(playback.getState()).toBe("loading");
    expect(onPlay).not.toHaveBeenCalled();
    expect(device.stream).not.toHaveBeenCalled();
    ready();
    await vi.advanceTimersByTimeAsync(100);
    expect(onPlay).toHaveBeenCalledOnce();
    await finish(pending);
    expect(server.synthesizePhonics).not.toHaveBeenCalled();
    expect(device.browserSpeak).not.toHaveBeenCalled();
  });

  it("does not play the old voice when its preparation finishes after a selection change", async () => {
    const device = installDeviceTtsFixture();
    let finishOldVoice!: () => void;
    device.init.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishOldVoice = resolve;
        }),
    );
    const playback = player();
    const pending = playback.play("Cô đọc trước nhé.");
    const aborted = expect(pending).rejects.toMatchObject({
      name: "AbortError",
    });
    setSpeechPreferences({ voiceId: "local_south_thai_son" });
    playback.handlePreferencesChange();
    await aborted;
    device.isReady.mockReturnValue(true);
    await finish(playback.play("Thầy đọc trước nhé."));
    finishOldVoice();
    await vi.runAllTimersAsync();

    expect(device.synthesize).toHaveBeenCalledExactlyOnceWith(
      "Thầy đọc trước nhé.",
      expect.objectContaining({ gender: "male", region: "south" }),
    );
    expect(device.audio).toHaveLength(1);
    expect(server.synthesize).not.toHaveBeenCalled();
  });
});
