import { createElement } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppServicesContext } from "@/components/providers/app-services-provider";
import {
  AppStoreContext,
  type AppStore,
} from "@/components/providers/app-store-provider";
import { ReadingVoiceSettings } from "@/components/reading/reading-voice-settings";
import type { SpeechService } from "@/lib/api/speech-service";
import * as voiceStudioModule from "@/lib/api/voice-studio-service";
import type {
  TimedSpeech,
  VoiceStudioService,
} from "@/lib/api/voice-studio-service";
import { buildPhonicsLesson } from "@/lib/reading/phonics-lesson";
import * as audioUnlock from "@/lib/reading/android-audio-unlock";
import {
  getBrowserWasmTtsClient,
  type BrowserWasmTtsClient,
} from "@/lib/reading/browser-wasm-tts";
import * as shortWordAudio from "@/lib/reading/short-word-audio";
import {
  clearSessionLocalVoiceUnconfiguredMisses,
  lockSessionVoice,
  resetVoiceLockAndPolicyForTests,
  setVoicePolicyPreferences,
  STATIC_LOCAL_VOICES,
} from "@/lib/reading/session-voice-lock";
import {
  getSpeechPreferences,
  resetSpeechPreferencesCache,
  setSpeechPreferences,
} from "@/lib/reading/speech-preferences";
import { setSynthesizedAudioMeta } from "@/lib/reading/synthesized-audio-meta";
import {
  doesWasmMatchRequestedVoiceTimbre,
  resetSharedPhonicsCachesForTests,
  TtsPlayback,
} from "@/lib/reading/tts-playback";
import {
  getVoiceEngineStatus,
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
  type VoiceEngineHealthSnapshot,
} from "@/lib/reading/voice-engine-status";
import type { ChildProfileDTO } from "@/types/child";

function buildFakeWavBuffer(
  sampleRate = 22_050,
  durationSec = 0.25,
): ArrayBuffer {
  const numSamples = Math.max(100, Math.round(sampleRate * durationSec));
  const dataBytes = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i += 1)
      view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);
  return buf;
}

class MockAudio {
  static instances: MockAudio[] = [];
  src: string;
  volume = 1;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  preservesPitch = false;
  duration = 1.0;
  currentTime = 0;
  readyState = 4;
  error: MediaError | null = null;
  oncanplay: (() => void) | null = null;
  onloadedmetadata: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onpause: (() => void) | null = null;
  ontimeupdate: (() => void) | null = null;
  onstalled: (() => void) | null = null;
  onwaiting: (() => void) | null = null;

  constructor(src = "") {
    this.src = src;
    MockAudio.instances.push(this);
  }

  play = vi.fn(() => {
    // Playback starts before the media element reports the last frame.
    queueMicrotask(() =>
      queueMicrotask(() => {
        this.onloadedmetadata?.();
        this.oncanplay?.();
        this.currentTime = this.duration;
        this.ontimeupdate?.();
        this.onended?.();
      }),
    );
    return Promise.resolve();
  });

  pause = vi.fn();
  load = vi.fn();
}

class StubWasmWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  postMessage() {}
  terminate() {}
}

const HOSTED_UNCONFIGURED_HEALTH: VoiceEngineHealthSnapshot = {
  default_mode: "local_only",
  default_voice_id: "local_north_truc_ly",
  local: {
    configured: false,
    available: false,
    stt_ready: false,
    tts_ready: false,
    error_code: "LOCAL_VOICE_UNCONFIGURED",
  },
  google: {
    stt_configured: false,
    tts_configured: false,
    stt_cooldown: false,
    tts_cooldown: false,
  },
};

function makeLocalUnconfiguredError(message = "LOCAL_VOICE_UNCONFIGURED") {
  return Object.assign(new Error(message), {
    status: 503,
    code: "TTS_UNAVAILABLE",
    providerCode: "LOCAL_VOICE_UNCONFIGURED",
  });
}

describe("regional voice sync & instant WASM TTS routing", () => {
  const originalOnlineDescriptor = Object.getOwnPropertyDescriptor(
    window.navigator,
    "onLine",
  );

  beforeEach(() => {
    MockAudio.instances = [];
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetSpeechPreferencesCache();
    resetVoiceLockAndPolicyForTests();
    clearSessionLocalVoiceUnconfiguredMisses();
    resetSharedPhonicsCachesForTests();
    voiceStudioModule.resetVoiceListCache();
    resetVoiceEngineStatus();
    Object.defineProperty(window.navigator, "onLine", {
      value: true,
      configurable: true,
    });
    vi.stubGlobal("Audio", MockAudio);
    if (!URL.createObjectURL) {
      vi.stubGlobal("URL", {
        ...URL,
        createObjectURL: vi.fn(() => "blob:mock-audio"),
        revokeObjectURL: vi.fn(),
      });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    clearSessionLocalVoiceUnconfiguredMisses();
    resetSharedPhonicsCachesForTests();
    setCachedVoiceEngineHealth(null);
    if (originalOnlineDescriptor) {
      Object.defineProperty(
        window.navigator,
        "onLine",
        originalOnlineDescriptor,
      );
    }
  });

  it("matches WASM timbre ONLY for local_north_truc_ly, local_north_thien_minh, and null/empty", () => {
    expect(doesWasmMatchRequestedVoiceTimbre("local_north_truc_ly")).toBe(true);
    expect(doesWasmMatchRequestedVoiceTimbre("local_north_thien_minh")).toBe(
      true,
    );
    expect(doesWasmMatchRequestedVoiceTimbre(null)).toBe(true);
    expect(doesWasmMatchRequestedVoiceTimbre(undefined)).toBe(true);
    expect(doesWasmMatchRequestedVoiceTimbre("")).toBe(true);

    expect(doesWasmMatchRequestedVoiceTimbre("local_central_quang_son")).toBe(
      false,
    );
    expect(doesWasmMatchRequestedVoiceTimbre("local_central_ngoc_tran")).toBe(
      false,
    );
    expect(doesWasmMatchRequestedVoiceTimbre("local_south_thuc_doan")).toBe(
      false,
    );
    expect(doesWasmMatchRequestedVoiceTimbre("local_south_my_duyen")).toBe(
      false,
    );
    expect(doesWasmMatchRequestedVoiceTimbre("local_south_thai_son")).toBe(
      false,
    );
    expect(doesWasmMatchRequestedVoiceTimbre("local_north_ngoc_linh")).toBe(
      false,
    );
  });

  it("uses the same on-device model for paragraph, phonics and coaching even when the browser offers a voice during warmup", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("Worker", StubWasmWorker);
    setCachedVoiceEngineHealth(HOSTED_UNCONFIGURED_HEALTH);
    setSpeechPreferences({ voiceId: "local_north_thien_minh", speed: 0.85 });
    lockSessionVoice("device-voice-session", {
      voiceId: "local_north_thien_minh",
      speed: 0.85,
    });
    const browserSpeak = vi.fn();
    vi.stubGlobal("SpeechSynthesisUtterance", class {});
    vi.stubGlobal("speechSynthesis", {
      speak: browserSpeak,
      cancel: vi.fn(),
      getVoices: () => [
        {
          name: "Microsoft NamMinh",
          voiceURI: "vi",
          lang: "vi-VN",
          localService: true,
        },
      ],
    });
    const wasm = getBrowserWasmTtsClient();
    vi.spyOn(wasm, "isReady").mockReturnValue(false);
    // The stub Worker has no message loop. Model a real first request that
    // finishes preparing the selected voice before synthesis can begin.
    const prepare = vi.spyOn(wasm, "init").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    const spoken = vi.spyOn(wasm, "synthesize").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
      return {
        wavBuffer: buildFakeWavBuffer(),
        durationSeconds: 0.25,
        sampleRate: 22_050,
        gender: "male",
        synthMs: 10,
      };
    });
    const phonics = vi
      .spyOn(wasm, "synthesizePhonicsStream")
      .mockImplementation(async (steps, opts) => {
        await new Promise((resolve) => setTimeout(resolve, 600));
        steps.forEach((step, index) =>
          opts.onStepReady?.({
            sequenceIndex: index,
            stepIndex: step.index,
            totalSteps: steps.length,
            wavBuffer: buildFakeWavBuffer(),
            sampleRate: 22_050,
            durationSeconds: 0.25,
            pauseAfterMs: step.pauseAfterMs,
            synthMs: 10,
            gender: "male",
          }),
        );
      });
    const speech: SpeechService = {
      synthesize: vi.fn().mockRejectedValue(makeLocalUnconfiguredError()),
      synthesizePhonics: vi
        .fn()
        .mockRejectedValue(makeLocalUnconfiguredError()),
      transcribe: vi.fn(),
    };
    const studio: VoiceStudioService = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn().mockRejectedValue(makeLocalUnconfiguredError()),
    };
    const reader = new TtsPlayback(speech, studio);
    const practice = new TtsPlayback(speech, studio);
    const plan = buildPhonicsLesson("mốt");
    if (!plan.supported) throw new Error("Expected a phonics lesson");
    const checkStart = async (play: (onPlay: () => void) => Promise<void>) => {
      const onPlay = vi.fn();
      const done = play(onPlay).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_950);
      expect(browserSpeak).not.toHaveBeenCalled();
      expect(onPlay).toHaveBeenCalledTimes(1);
      await vi.runAllTimersAsync();
      expect(await done).toBeUndefined();
    };
    await checkStart((onPlay) =>
      reader.playWithWordTimings(["Bé", "đọc", "một", "đoạn", "sách."], {
        onPlay,
        onWordChange: vi.fn(),
      }),
    );
    await checkStart((onPlay) => practice.playPhonicsLesson(plan, { onPlay }));
    await checkStart((onPlay) =>
      reader.play("Đến lượt con nhé.", { onPlay, coaching: true }),
    );
    await checkStart((onPlay) =>
      practice.play("mốt", { onPlay, wordSample: true }),
    );
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ gender: "male" }),
    );
    expect(spoken.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(phonics).toHaveBeenCalledTimes(1);
    for (const [, options] of [...spoken.mock.calls, ...phonics.mock.calls]) {
      expect(options).toMatchObject({ gender: "male", speed: 0.85 });
    }
    expect(studio.synthesizeTimed).not.toHaveBeenCalled();
    expect(speech.synthesizePhonics).not.toHaveBeenCalled();
    reader.dispose();
    practice.dispose();
  });

  it("returns a first-audio timeout within two seconds and discards late audio", async () => {
    vi.useFakeTimers();
    setCachedVoiceEngineHealth({
      ...HOSTED_UNCONFIGURED_HEALTH,
      local: {
        configured: true,
        available: true,
        stt_ready: true,
        tts_ready: true,
      },
    });
    let finishSynthesis: ((value: Blob) => void) | undefined;
    const speech: SpeechService = {
      synthesize: vi.fn(
        () =>
          new Promise<Blob>((resolve) => {
            finishSynthesis = resolve;
          }),
      ),
      transcribe: vi.fn(),
    };
    const player = new TtsPlayback(speech, {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn(),
    });
    const onPlay = vi.fn();
    const done = player
      .play("Mời con đọc.", { onPlay })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(player.getState()).toBe("error");
    expect(await done).toMatchObject({ name: "TimeoutError" });
    finishSynthesis?.(new Blob([buildFakeWavBuffer()], { type: "audio/wav" }));
    await vi.runAllTimersAsync();
    expect(onPlay).not.toHaveBeenCalled();
    expect(MockAudio.instances).toHaveLength(0);
    player.dispose();
  });

  it("keeps each session on the regional cache or the device model selected on its first playback", async () => {
    vi.stubGlobal("Worker", StubWasmWorker);
    const wasmClient = getBrowserWasmTtsClient();
    vi.spyOn(wasmClient, "isReady").mockReturnValue(true);
    const wasmSynthSpy = vi
      .spyOn(wasmClient, "synthesize")
      .mockImplementation(async () => ({
        wavBuffer: buildFakeWavBuffer(),
        durationSeconds: 0.25,
        sampleRate: 22_050,
        gender: "male",
        synthMs: 4,
      }));

    setVoicePolicyPreferences({
      providerMode: "local_only",
      region: "central",
      allowGoogleTtsFallback: false,
    });
    setSpeechPreferences({
      voiceId: "local_central_quang_son",
      speed: 0.9,
    });
    lockSessionVoice("regional-central-session", {
      voiceId: "local_central_quang_son",
      speed: 0.9,
      region: "central",
      forceUpdate: true,
    });

    const cachedCatalogBlob = new Blob([buildFakeWavBuffer()], {
      type: "audio/wav",
    });
    setSynthesizedAudioMeta(cachedCatalogBlob, {
      resolvedVoiceId: "local_central_quang_son",
      usedFallbackVoice: false,
      provider: "precomputed_cache",
      region: "central",
      cachedSpeed: 0.9,
    });
    const cachedCoachingBlob = new Blob([buildFakeWavBuffer()], {
      type: "audio/wav",
    });
    setSynthesizedAudioMeta(cachedCoachingBlob, {
      resolvedVoiceId: "local_central_quang_son",
      usedFallbackVoice: false,
      provider: "precomputed_cache",
      region: "central",
      cachedSpeed: 0.9,
    });

    const fetchMock = vi.fn(
      async () =>
        new Response(buildFakeWavBuffer(), {
          status: 200,
          headers: { "content-type": "audio/wav" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const synthesizeMock = vi.fn(async (text: string, opts) => {
      if (opts?.wordSample && opts?.cacheScope === "CATALOG") {
        return cachedCatalogBlob;
      }
      if (opts?.cacheScope === "COACHING") {
        return cachedCoachingBlob;
      }
      throw makeLocalUnconfiguredError(`uncached miss for ${text}`);
    });

    const speech: SpeechService = {
      synthesize: synthesizeMock,
      transcribe: vi.fn(),
    };
    const studio: VoiceStudioService = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn(),
    };
    const player = new TtsPlayback(speech, studio);

    setCachedVoiceEngineHealth(HOSTED_UNCONFIGURED_HEALTH);

    await player.play("Hoa thơm ngát.", {
      bookId: "catalog-book-1",
      pageId: "catalog-page-1",
      precomputedAudioUrl:
        "https://cdn.example.test/viread-catalog-tts/local_central_quang_son/0.9/hoa.wav",
      precomputedVoiceId: "local_central_quang_son",
      precomputedCachedSpeed: 0.9,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await player.play("mèo", {
      wordSample: true,
      cacheScope: "CATALOG",
    });
    expect(synthesizeMock).toHaveBeenCalledTimes(1);

    await player.play("Thầy đọc mẫu cho con nghe nhé.", {
      coaching: true,
      cacheScope: "COACHING",
    });
    expect(synthesizeMock).toHaveBeenCalledTimes(2);
    expect(wasmSynthSpy).not.toHaveBeenCalled();

    await expect(player.play("Một câu chưa dựng trước.")).rejects.toThrow(
      /Giọng đọc trên máy/,
    );
    expect(wasmSynthSpy).not.toHaveBeenCalled();
    synthesizeMock.mockClear();
    lockSessionVoice("regional-device-session", {
      voiceId: "local_central_quang_son",
      speed: 0.9,
      region: "central",
    });

    await player.play("Một câu mới chưa dựng trước.");
    expect(getVoiceEngineStatus().tts).toMatchObject({
      voiceId: "local_north_thien_minh",
      fallbackUsed: true,
    });
    expect(player.getFallbackNotice()).toContain("giọng dự phòng");
    const practice = new TtsPlayback(speech, studio);
    await practice.play("mèo", { wordSample: true, cacheScope: "CATALOG" });
    expect(synthesizeMock).not.toHaveBeenCalled();
    expect(wasmSynthSpy.mock.calls.map(([text]) => text)).toEqual([
      "Một câu mới chưa dựng trước.",
      "mèo",
    ]);
    practice.dispose();
    player.dispose();
  });

  it("keeps the regional voice after speech and allows one on-device phonics fallback before speech", async () => {
    vi.stubGlobal("Worker", StubWasmWorker);
    const wasmClient = getBrowserWasmTtsClient() as BrowserWasmTtsClient & {
      synthesizePhonicsStream?: (
        steps: readonly {
          readonly index: number;
          readonly kind: string;
          readonly spokenText: string;
          readonly pauseAfterMs: number;
        }[],
        options: {
          readonly onStepReady?: (evt: {
            readonly sequenceIndex: number;
            readonly stepIndex: number;
            readonly wavBuffer: ArrayBuffer;
            readonly durationSeconds: number;
            readonly pauseAfterMs: number;
          }) => void;
        },
      ) => Promise<void>;
    };
    vi.spyOn(wasmClient, "isReady").mockReturnValue(true);
    const streamSpy = vi
      .spyOn(wasmClient, "synthesizePhonicsStream")
      .mockImplementation(async (steps, opts) => {
        for (let i = 0; i < steps.length; i += 1) {
          opts?.onStepReady?.({
            sequenceIndex: i,
            stepIndex: steps[i].index,
            wavBuffer: buildFakeWavBuffer(),
            durationSeconds: 0.25,
            pauseAfterMs: steps[i].pauseAfterMs,
          });
        }
      });

    setVoicePolicyPreferences({
      providerMode: "local_only",
      region: "south",
      allowGoogleTtsFallback: false,
    });
    setSpeechPreferences({
      voiceId: "local_south_thuc_doan",
      speed: 0.9,
    });
    lockSessionVoice("no-double-503-session", {
      voiceId: "local_south_thuc_doan",
      speed: 0.9,
      region: "south",
      forceUpdate: true,
    });

    const cachedIntroBlob = new Blob([buildFakeWavBuffer()], {
      type: "audio/wav",
    });
    setSynthesizedAudioMeta(cachedIntroBlob, {
      resolvedVoiceId: "local_south_thuc_doan",
      usedFallbackVoice: false,
      provider: "precomputed_cache",
      region: "south",
      cachedSpeed: 0.9,
    });
    const synthesizeMock = vi.fn().mockResolvedValue(cachedIntroBlob);
    const synthesizePhonicsMock = vi
      .fn()
      .mockRejectedValue(makeLocalUnconfiguredError());

    const speech: SpeechService = {
      synthesize: synthesizeMock,
      synthesizePhonics: synthesizePhonicsMock,
      transcribe: vi.fn(),
    };
    const studio: VoiceStudioService = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn(),
    };
    const player = new TtsPlayback(speech, studio);
    player.setCacheContext({
      bookId: "catalog-book-south",
      pageId: "catalog-page-1",
      isPrivateBook: false,
    });

    await player.play("Cô Thục Đoan cùng con đọc nhé.", {
      coaching: true,
      cacheScope: "COACHING",
    });
    expect(synthesizeMock).toHaveBeenCalledTimes(1);
    synthesizeMock.mockClear();

    const plan = buildPhonicsLesson("mốt");
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;

    await expect(
      player.playPhonicsLesson(plan, { cacheScope: "COACHING" }),
    ).rejects.toThrow(/Giọng đọc trên máy/);
    expect(synthesizePhonicsMock).toHaveBeenCalledTimes(1);
    expect(synthesizeMock).not.toHaveBeenCalled();
    expect(streamSpy).not.toHaveBeenCalled();

    lockSessionVoice("phonics-first-device-session", {
      voiceId: "local_south_thuc_doan",
      speed: 0.9,
      region: "south",
    });
    synthesizePhonicsMock.mockClear();
    await player.playPhonicsLesson(plan, { cacheScope: "COACHING" });

    // /phonics is the only backend attempt before on-device playback starts.
    expect(synthesizePhonicsMock).toHaveBeenCalledTimes(1);
    expect(synthesizeMock).not.toHaveBeenCalled();
    expect(streamSpy).toHaveBeenCalledTimes(1);
    player.dispose();
  });

  it("slices Tier-0 word samples from buffered regional page segments across different speeds with clamped pedagogical playbackRate", async () => {
    setSpeechPreferences({ voiceId: "local_south_thuc_doan", speed: 0.9 });
    lockSessionVoice("tier0-cross-speed-south", {
      voiceId: "local_south_thuc_doan",
      speed: 0.9,
      region: "south",
      forceUpdate: true,
    });

    const pageWav = buildFakeWavBuffer(16_000, 1.0);
    const decodeAudioData = vi.fn(async () => ({
      sampleRate: 16_000,
      length: 16_000,
      duration: 1.0,
      numberOfChannels: 1,
      getChannelData: () => new Float32Array(16_000).fill(0.1),
    }));
    vi.stubGlobal(
      "AudioContext",
      class MockAudioCtx {
        decodeAudioData = decodeAudioData;
        close = vi.fn(async () => undefined);
      },
    );

    const speech: SpeechService = {
      synthesize: vi.fn(),
      transcribe: vi.fn(),
    };
    const timedResponse: TimedSpeech = {
      audio: new Blob([pageWav], { type: "audio/wav" }),
      durationSeconds: 1.0,
      words: [
        { index: 0, start: 0.05, end: 0.45 },
        { index: 1, start: 0.5, end: 0.9 },
      ],
      provider: "precomputed_cache",
      resolvedVoiceId: "local_south_thuc_doan",
      cachedSpeed: 1.0,
    };
    const studio: VoiceStudioService = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn().mockResolvedValue(timedResponse),
    };

    const player = new TtsPlayback(speech, studio);
    player.setCacheContext({ pageId: "page-cross-speed" });

    // 1. Page segment buffered at actual seg.speed = 1.0
    await player.playWithWordTimings(["Nhà", "mèo"], {
      text: "Nhà mèo",
      pageId: "page-cross-speed",
    });

    // 2. Switch locked speed to 0.75x (differs from buffered seg.speed = 1.0)
    // A pitch-preserving rate change alters the waveform. Only the output
    // of this same playback can be evidence of echo.
    const rendered = Float32Array.from(
      { length: 6_400 },
      (_, i) => 0.13 * Math.sin(i * 0.11 + i * i * 1.2e-6),
    );
    const analyser = {
      fftSize: 0,
      getFloatTimeDomainData: vi.fn((buffer: Float32Array) =>
        buffer.set(rendered, buffer.length - rendered.length),
      ),
      disconnect: vi.fn(),
    };
    const input = { connect: vi.fn(), disconnect: vi.fn() };
    const graph = {
      state: "running",
      sampleRate: 16_000,
      currentTime: 0,
      createAnalyser: () => analyser,
      createGain: () => ({
        gain: { setValueCurveAtTime: vi.fn() },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }),
      createMediaElementSource: () => ({ ...input, context: graph }),
    };
    vi.spyOn(audioUnlock, "getWarmAudioContext").mockReturnValue(
      graph as unknown as AudioContext,
    );
    lockSessionVoice("tier0-cross-speed-south", {
      voiceId: "local_south_thuc_doan",
      speed: 0.75,
      region: "south",
      forceUpdate: true,
    });
    await player.play("mèo", { wordSample: true });

    expect(speech.synthesize).not.toHaveBeenCalled();
    expect(decodeAudioData).toHaveBeenCalledTimes(1);
    const wordAudio = MockAudio.instances.at(-1)!;
    // clamp((0.75 * 0.86) / 1.0, 0.7, 1.25) => 0.7
    expect(wordAudio.playbackRate).toBeCloseTo(0.7, 5);
    expect(analyser.getFloatTimeDomainData).toHaveBeenCalledOnce();
    expect(analyser.disconnect).toHaveBeenCalledOnce();
    player.stopForListening();
    expect(player.matchesRecentPlayback(rendered)).toBe(true);
    expect(
      player.matchesRecentPlayback(
        rendered.map((v, i) => v + 0.04 * Math.sin(i * 0.22)),
      ),
    ).toBe(false);

    // 3. Matching speed 0.9x with buffered seg.speed = 1.0 without speedScale override => (0.9 * 0.86) / 1.0 = 0.774
    lockSessionVoice("tier0-cross-speed-south", {
      voiceId: "local_south_thuc_doan",
      speed: 0.9,
      region: "south",
      forceUpdate: true,
    });
    await player.play("Nhà", { wordSample: true });
    const secondWordAudio = MockAudio.instances.at(-1)!;
    expect(secondWordAudio.playbackRate).toBeCloseTo(0.774, 5);
    expect(speech.synthesize).not.toHaveBeenCalled();
    player.dispose();
  });

  it("prefetches warm WASM cues at low priority without downloading a cold model or re-encoding samples", async () => {
    vi.stubGlobal("Worker", StubWasmWorker);
    setCachedVoiceEngineHealth(HOSTED_UNCONFIGURED_HEALTH);
    setVoicePolicyPreferences({
      providerMode: "local_only",
      region: "north",
      allowGoogleTtsFallback: false,
    });
    setSpeechPreferences({ voiceId: "local_north_truc_ly", speed: 0.9 });
    lockSessionVoice("shared-clause-prefetch", {
      voiceId: "local_north_truc_ly",
      speed: 0.9,
      region: "north",
      forceUpdate: true,
    });

    const wasmClient = getBrowserWasmTtsClient();
    const isReadySpy = vi.spyOn(wasmClient, "isReady").mockReturnValue(false);
    const synthCalls: Array<{
      text: string;
      priority?: string;
      wordSample?: boolean;
    }> = [];
    vi.spyOn(wasmClient, "synthesize").mockImplementation(
      async (text, opts) => {
        synthCalls.push({
          text,
          priority: opts?.priority,
          wordSample: opts?.wordSample,
        });
        return {
          wavBuffer: buildFakeWavBuffer(),
          durationSeconds: 0.25,
          sampleRate: 22_050,
          gender: "female",
          synthMs: 5,
        };
      },
    );
    const prepareSpy = vi.spyOn(shortWordAudio, "prepareWordSampleAudio");

    const speech: SpeechService = {
      synthesize: vi.fn(),
      transcribe: vi.fn(),
    };
    const studio: VoiceStudioService = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn(),
    };

    const prefetcher = new TtsPlayback(speech, studio);
    await prefetcher.prefetch("Chào con đọc sách nhé.");
    expect(speech.synthesize).not.toHaveBeenCalled();
    expect(synthCalls).toEqual([]);

    isReadySpy.mockReturnValue(true);
    await prefetcher.prefetch("Chào con đọc sách nhé.");
    await prefetcher.prefetch("mèo", { wordSample: true });
    expect(speech.synthesize).not.toHaveBeenCalled();
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(synthCalls).toEqual([
      { text: "Chào con đọc sách nhé.", priority: "low", wordSample: false },
      { text: "mèo", priority: "low", wordSample: true },
    ]);

    // A separate controller reuses both pre-synthesized clauses from SHARED_WASM_CLAUSE_CACHE with 0 extra WASM calls
    const player = new TtsPlayback(speech, studio);
    await player.play("Chào con đọc sách nhé.");
    await player.play("mèo", { wordSample: true });
    expect(synthCalls).toHaveLength(2);
    expect(prepareSpy).not.toHaveBeenCalled();
    prefetcher.dispose();
    player.dispose();
  });

  it("splits guide speech at punctuation and advances spelling as each WAV ends", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("Worker", StubWasmWorker);
    setCachedVoiceEngineHealth(HOSTED_UNCONFIGURED_HEALTH);
    setVoicePolicyPreferences({
      providerMode: "local_only",
      region: "north",
      allowGoogleTtsFallback: false,
    });
    setSpeechPreferences({ voiceId: "local_north_truc_ly", speed: 0.9 });

    const wasmClient = getBrowserWasmTtsClient();
    vi.spyOn(wasmClient, "isReady").mockReturnValue(true);
    const clauseTexts: string[] = [];
    vi.spyOn(wasmClient, "synthesize").mockImplementation(async (text) => {
      clauseTexts.push(text);
      return {
        wavBuffer: buildFakeWavBuffer(),
        durationSeconds: 0.25,
        sampleRate: 22_050,
        gender: "female",
        synthMs: 4,
      };
    });

    const speech: SpeechService = {
      synthesize: vi.fn(),
      transcribe: vi.fn(),
    };
    const studio: VoiceStudioService = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn(),
    };
    const player = new TtsPlayback(speech, studio);

    // 26 chars (between 22 and 55) MUST split at punctuation so lead clause starts in <100ms
    const shortPunctuatedPromise = player.play("Chào con, hôm nay đọc nhé!");
    await vi.runAllTimersAsync();
    await shortPunctuatedPromise;
    expect(clauseTexts).toEqual(["Chào con,", "hôm nay đọc nhé!"]);

    // The short lead must not force 48-character cuts on the next sentence.
    clauseTexts.length = 0;
    const preview = player.play(
      "Chào con, hôm nay cô trò mình cùng đọc sách bài Hai mươi mốt bông hoa nhé.",
    );
    await vi.runAllTimersAsync();
    await preview;
    expect(clauseTexts.at(-1)).toBe(
      "hôm nay cô trò mình cùng đọc sách bài Hai mươi mốt bông hoa nhé.",
    );

    clauseTexts.length = 0;
    const sample = player.playWithWordTimings(
      "Cuối tuần, bé Na theo ông nội ra mảnh vườn nhỏ nằm bên hiên nhà. Ông xới đất tơi xốp rồi trao cho Na những hạt giống hoa hướng dương căng tròn.".split(
        " ",
      ),
      { deviceOnly: true },
    );
    await vi.runAllTimersAsync();
    await sample;
    expect(clauseTexts).toContain(
      "Ông xới đất tơi xốp rồi trao cho Na những hạt giống hoa hướng dương căng tròn.",
    );

    // The streamed WAV contains its own pedagogical gap.
    const streamSpy = vi
      .spyOn(
        wasmClient as BrowserWasmTtsClient & {
          synthesizePhonicsStream: (
            steps: readonly {
              readonly index: number;
              readonly kind: string;
              readonly spokenText: string;
              readonly pauseAfterMs: number;
            }[],
            options: {
              readonly onStepReady?: (evt: {
                readonly sequenceIndex: number;
                readonly stepIndex: number;
                readonly wavBuffer: ArrayBuffer;
                readonly durationSeconds: number;
                readonly pauseAfterMs: number;
              }) => void;
            },
          ) => Promise<void>;
        },
        "synthesizePhonicsStream",
      )
      .mockImplementation(async (steps, opts) => {
        for (let i = 0; i < steps.length; i += 1) {
          opts?.onStepReady?.({
            sequenceIndex: i,
            stepIndex: steps[i].index,
            wavBuffer: buildFakeWavBuffer(),
            durationSeconds: 0.25,
            pauseAfterMs: steps[i].pauseAfterMs,
          });
        }
      });
    void streamSpy;

    const audioCount = MockAudio.instances.length;
    const onStepChange = vi.fn();
    const onEnded = vi.fn();
    const phonicsPromise = player.playPhonicsLesson(
      {
        word: "bà",
        focusSyllable: "bà",
        syllables: ["bà"],
        steps: [
          {
            id: "s0",
            index: 0,
            kind: "initial_consonant",
            displayText: "b",
            spokenText: "bờ",
            pauseAfterMs: 550,
          },
          {
            id: "s1",
            index: 1,
            kind: "whole_syllable",
            displayText: "bà",
            spokenText: "bà",
            pauseAfterMs: 0,
          },
        ],
      } as never,
      {
        onStepChange,
        onEnded,
      },
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(onEnded).toHaveBeenCalledOnce();
    await phonicsPromise;
    expect(onStepChange.mock.calls.map(([index]) => index)).toEqual([0, 1]);
    expect(MockAudio.instances).toHaveLength(audioCount + 1);
    player.dispose();
  });

  it("includes all 8 canonical local_* IDs in voice-studio-service offline fallback", async () => {
    Object.defineProperty(window.navigator, "onLine", {
      value: false,
      configurable: true,
    });
    const list = await voiceStudioModule
      .createVoiceStudioService()
      .listVoices();
    const expectedIds = STATIC_LOCAL_VOICES.map((v) => v.voice_id);
    expect(expectedIds).toHaveLength(8);
    expect(list.cached_voice_ids).toEqual(expectedIds);
    expect(list.cached_voice_ids).toContain("local_central_quang_son");
    expect(list.cached_voice_ids).toContain("local_south_thuc_doan");
    expect(list.cached_voice_ids).toContain("local_north_ngoc_linh");
  });

  it("renders 0.75x slow preset, preserves 'Chậm' at 0.85x, and syncs AppStore.setValidatedSelectedChild on updateVoicePreferences", async () => {
    vi.spyOn(voiceStudioModule, "createVoiceStudioService").mockReturnValue({
      listVoices: vi.fn().mockResolvedValue({
        default_voice_id: "local_north_truc_ly",
        local_worker_ready: true,
        google_tts_available: false,
        voices: [...STATIC_LOCAL_VOICES],
      }),
      synthesizeTimed: vi.fn(),
    });

    const updatedChild: ChildProfileDTO = {
      id: "child-sync-1",
      parent_id: "parent-1",
      alias: "Bé An",
      grade: 1,
      avatar_url: null,
      settings: {
        preferred_tts_speed: 0.75,
        preferred_voice_id: "local_north_truc_ly",
      },
      created_at: "2026-11-29T00:00:00Z",
    };
    const updateVoicePreferences = vi.fn().mockResolvedValue(updatedChild);
    const setValidatedSelectedChild = vi.fn();

    const storeValue: AppStore = {
      selectedChildId: "child-sync-1",
      validatedSelectedChild: null,
      selectChild: vi.fn(),
      clearSelectedChild: vi.fn(),
      setValidatedSelectedChild,
    };
    const servicesValue = {
      childService: {
        updateVoicePreferences,
      },
    } as unknown as React.ContextType<typeof AppServicesContext>;

    const user = userEvent.setup();
    render(
      createElement(
        AppStoreContext.Provider,
        { value: storeValue },
        createElement(
          AppServicesContext.Provider,
          { value: servicesValue },
          createElement(ReadingVoiceSettings, {
            onPreview: vi.fn(),
            onStopPreview: vi.fn(),
          }),
        ),
      ),
    );

    await user.click(screen.getByRole("button", { name: /Giọng đọc/ }));
    await screen.findByRole("radio", { name: /Cô Trúc Ly/ });

    // Click new 0.75x preset
    const verySlowBtn = screen.getByRole("button", { name: /0[.,]75/ });
    await user.click(verySlowBtn);
    expect(getSpeechPreferences().speed).toBe(0.75);
    await waitFor(() => {
      expect(updateVoicePreferences).toHaveBeenCalledWith(
        "child-sync-1",
        expect.objectContaining({ speed: 0.75 }),
      );
      expect(setValidatedSelectedChild).toHaveBeenCalledWith(updatedChild);
    });

    // Existing 'Chậm' (0.85x) button still works uniquely
    await user.click(screen.getByRole("button", { name: "Chậm" }));
    expect(getSpeechPreferences().speed).toBe(0.85);
  });
});
