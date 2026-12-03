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

class Utterance {
  lang = "";
  rate = 1;
  pitch = 1;
  volume = 1;
  voice: SpeechSynthesisVoice | null = null;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onboundary: (() => void) | null = null;
  constructor(readonly text: string) {}
}
const browserVoice = {
  lang: "vi-VN",
  name: "Microsoft HoaiMy",
  voiceURI: "windows-vi-female",
  localService: true,
  default: false,
} as SpeechSynthesisVoice;
const spoken: Utterance[] = [];
const players: TtsPlayback[] = [];
let stream: ReturnType<typeof vi.fn>;
function player() {
  const p = new TtsPlayback({} as SpeechService, {} as VoiceStudioService);
  players.push(p);
  return p;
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
  spoken.length = 0;
  vi.stubGlobal("SpeechSynthesisUtterance", Utterance);
  vi.stubGlobal("speechSynthesis", {
    getVoices: () => [browserVoice],
    speak: (u: Utterance) => spoken.push(u),
    cancel: vi.fn(),
    resume: vi.fn(),
    pause: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    speaking: false,
    pending: false,
    paused: false,
  });
  vi.spyOn(wasm, "detectBrowserWasmTtsSupport").mockReturnValue({
    supported: true,
  } as never);
  stream = vi.fn(() => new Promise(() => {}));
  vi.spyOn(wasm, "getBrowserWasmTtsClient").mockReturnValue({
    isReady: () => false,
    synthesizePhonicsStream: stream,
  } as never);
});
afterEach(() => {
  players.splice(0).forEach((p) => p.dispose());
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
    vi.spyOn(speechSynthesis, "getVoices").mockReturnValue([
      {
        ...browserVoice,
        name: "Microsoft NamMinh Online",
        voiceURI: "network-vi-male",
        localService: false,
      },
      browserVoice,
    ]);
    setSpeechPreferences({ voiceId: "local_north_thien_minh" });
    lockSessionVoice("child-voice", {
      voiceId: "local_north_thien_minh",
      forceUpdate: true,
    });
    const synthesize = vi.fn();
    const synthesizeTimed = vi.fn();
    const p = new TtsPlayback(
      { synthesize } as unknown as SpeechService,
      { synthesizeTimed } as unknown as VoiceStudioService,
    );
    players.push(p);
    const done = p.playWithWordTimings(["Bé", "đọc", "sách"], {
      text: "Bé đọc sách.",
      deviceOnly: true,
    });
    void done.catch(() => {});
    await vi.advanceTimersByTimeAsync(100);
    expect(spoken).toHaveLength(1);
    expect(spoken[0].voice).toBe(browserVoice);
    spoken[0].onstart?.();
    spoken[0].onend?.();
    await done;
    expect(synthesize).not.toHaveBeenCalled();
    expect(synthesizeTimed).not.toHaveBeenCalled();
  });
  it("keeps the current voice and rate when preferences change between steps", async () => {
    const p = player();
    const plan = lesson();
    const done = p.playPhonicsLesson(plan, { isPrivateBook: true });
    void done.catch(() => {});
    await vi.advanceTimersByTimeAsync(100);
    spoken[0].onstart?.();
    setSpeechPreferences({ voiceId: "local_north_thien_minh", speed: 1.2 });
    lockSessionVoice("child-voice", {
      voiceId: "local_north_thien_minh",
      speed: 1.2,
      forceUpdate: true,
    });
    p.handlePreferencesChange();
    for (let i = 0; i < plan.steps.length; i++) {
      expect(spoken[i].voice).toBe(browserVoice);
      expect(spoken[i].rate).toBe(0.9);
      spoken[i].onstart?.();
      spoken[i].onend?.();
      await vi.advanceTimersByTimeAsync(500);
    }
    await done;
  });
  it("leaves an unresponsive cloud request within 250ms and aborts that request", async () => {
    setCachedVoiceEngineHealth({
      local: { available: true, tts_ready: true },
      google: { tts_configured: false },
    } as never);
    let requestSignal: AbortSignal | undefined;
    const p = new TtsPlayback(
      {
        synthesizePhonics: vi.fn<
          NonNullable<SpeechService["synthesizePhonics"]>
        >((_steps, options) => {
          requestSignal = options?.signal;
          return new Promise(() => {});
        }),
      } as unknown as SpeechService,
      {} as VoiceStudioService,
    );
    players.push(p);
    const done = p.playPhonicsLesson(lesson(), { cacheScope: "CATALOG" });
    void done.catch(() => {});
    await vi.advanceTimersByTimeAsync(200);
    expect(spoken).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(150);
    expect(spoken).toHaveLength(1);
    expect(requestSignal?.aborted).toBe(true);
    p.stop();
    await expect(done).rejects.toMatchObject({ name: "AbortError" });
  });

  it("starts a stalled warm-model lesson on the ready offline voice in under a second", async () => {
    const synthesizeWholeLesson = vi.fn();
    vi.mocked(wasm.getBrowserWasmTtsClient).mockReturnValue({
      isReady: () => true,
      synthesizePhonicsStream: stream,
      synthesizePhonics: synthesizeWholeLesson,
    } as never);
    const plan = lesson("thấp");
    const onPlay = vi.fn();
    const onStepChange = vi.fn();
    const p = player();
    const done = p.playPhonicsLesson(plan, { onPlay, onStepChange });
    void done.catch(() => {});

    await vi.advanceTimersByTimeAsync(800);
    expect(spoken).toHaveLength(1);
    expect(stream).toHaveBeenCalledTimes(1);
    expect(stream.mock.calls[0][1].signal.aborted).toBe(true);
    expect(synthesizeWholeLesson).not.toHaveBeenCalled();
    expect(onStepChange).not.toHaveBeenCalled();

    for (const [index, step] of plan.steps.entries()) {
      const utterance = spoken[index];
      expect(utterance.text).toBe(step.spokenText.normalize("NFC"));
      expect(utterance.voice).toBe(browserVoice);
      expect(utterance.rate).toBe(0.9);
      expect(utterance.pitch).toBe(1);
      utterance.onstart?.();
      expect(onStepChange).toHaveBeenLastCalledWith(step.index, step);
      utterance.onend?.();
      if (index < plan.steps.length - 1) {
        await vi.advanceTimersByTimeAsync(step.pauseAfterMs - 1);
        expect(spoken).toHaveLength(index + 1);
        await vi.advanceTimersByTimeAsync(1);
      } else {
        await vi.advanceTimersByTimeAsync(650);
      }
    }
    await done;
    expect(onPlay).toHaveBeenCalledTimes(1);
  });
  it.each(["bé", "sớm", "nắng", "thấp", "thập"])(
    "dispatches every real spelling step of %s without awaiting a cold model",
    async (word) => {
      const plan = lesson(word);
      const steps = vi.fn();
      const p = player();
      const done = p.playPhonicsLesson(plan, {
        isPrivateBook: true,
        onStepChange: steps,
      });
      void done.catch(() => {});
      await vi.advanceTimersByTimeAsync(100);
      expect(spoken).toHaveLength(1);
      expect(stream).not.toHaveBeenCalled();
      expect(steps).not.toHaveBeenCalled();
      for (let i = 0; i < plan.steps.length; i++) {
        const u = spoken[i];
        expect(u.text).toBe(plan.steps[i].spokenText.normalize("NFC"));
        expect(u.voice).toBe(browserVoice);
        expect(u.volume).toBe(0.65);
        u.onstart?.();
        expect(steps).toHaveBeenLastCalledWith(
          plan.steps[i].index,
          plan.steps[i],
        );
        u.onend?.();
        await vi.advanceTimersByTimeAsync(500);
      }
      await done;
      expect(getVoiceEngineStatus().tts.voiceId).toBe(browserVoice.voiceURI);
    },
  );

  it("a different guidance player aborts the old lesson and its delayed callbacks", async () => {
    const first = player().playPhonicsLesson(lesson(), { isPrivateBook: true });
    const firstResult = first.catch((e) => e);
    await vi.advanceTimersByTimeAsync(100);
    const old = spoken[0];
    const secondPlayer = player();
    const second = secondPlayer.playPhonicsLesson(lesson("nắng"), {
      isPrivateBook: true,
    });
    void second.catch(() => {});
    await vi.advanceTimersByTimeAsync(100);
    expect((await firstResult).name).toBe("AbortError");
    expect(old.onstart).toBeNull();
    expect(old.onend).toBeNull();
    expect(spoken).toHaveLength(2);
    secondPlayer.stop();
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
  });

  it("does not retry a failed later step in another engine after speech has started", async () => {
    const p = player();
    const done = p.playPhonicsLesson(lesson(), { isPrivateBook: true });
    const result = done.catch((e) => e);
    await vi.advanceTimersByTimeAsync(100);
    spoken[0].onstart?.();
    spoken[0].onend?.();
    await vi.advanceTimersByTimeAsync(500);
    spoken[1].onerror?.({ error: "synthesis-failed" });
    expect(await result).toBeInstanceOf(Error);
    expect(stream).not.toHaveBeenCalled();
    expect(spoken).toHaveLength(2);
  });
});
