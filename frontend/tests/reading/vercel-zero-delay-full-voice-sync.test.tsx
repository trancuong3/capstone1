import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import {
  getMagicChantSessionStorageKey,
  purgeMagicChantSessionStorage,
} from "@/components/karaoke/magic-rhythm-chant-panel";
import {
  getMagicQuestSessionStorageKey,
  purgeMagicQuestSessionStorage,
} from "@/components/entertainment/sentence-shooter/magic-word-quest-panel";
import { OfflinePackAndQrPanel } from "@/components/books/offline-pack-and-qr-panel";
import { I18nProvider } from "@/components/i18n/i18n-provider";
import * as speechPlayerHook from "@/hooks/use-speech-player";
import type { SpeechService } from "@/lib/api/speech-service";
import {
  createVoiceStudioService,
  resetVoiceListCache,
} from "@/lib/api/voice-studio-service";
import {
  getBrowserWasmTtsClient,
  normalizeVietnameseSpeechForWasmTts,
  resetBrowserWasmTtsForTests,
} from "@/lib/reading/browser-wasm-tts";
import {
  getBrowserWasmSttClient,
  resetBrowserWasmSttForTests,
} from "@/lib/reading/browser-wasm-stt";
import {
  applyGlobalTeacherVoiceSelection,
  approveSessionVoiceSwitch,
  flushPendingTeacherVoicePersists,
  lockSessionVoice,
  resetVoiceLockAndPolicyForTests,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";
import {
  clampVolume,
  DEFAULT_VOLUME,
  getSpeechVolume,
  resetSpeechPreferencesCache,
  setSpeechPreferences,
  setSpeechVolume,
  VOLUME_MAX,
  VOLUME_MIN,
} from "@/lib/reading/speech-preferences";
import {
  resetStaticVoicePreviewsForTests,
  setStaticVoicePreviewEnabledForTests,
} from "@/lib/reading/static-voice-previews";
import {
  resetSharedPhonicsCachesForTests,
  TtsPlayback,
} from "@/lib/reading/tts-playback";
import { buildPhonicsLesson } from "@/lib/reading/phonics-lesson";
import {
  getVoiceEngineStatus,
  isPermanentlyHostedLocalUnconfigured,
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
  type VoiceEngineHealthSnapshot,
} from "@/lib/reading/voice-engine-status";
import {
  preloadReadingVoiceEngines,
  resetVoicePreloaderForTests,
  tryTranscribeWithWarmWasm,
} from "@/lib/reading/voice-preloader";
import { getStoredOfflineReadingPack } from "@/lib/offline/offline-reading-pack";
import { viMessages } from "@/messages";

vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "https://api.example.com",
}));

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      getSession: async () => ({
        data: { session: { access_token: "test-access-token" } },
      }),
    },
  }),
}));

vi.mock("@/lib/offline/offline-reading-pack", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/offline/offline-reading-pack")>();
  return {
    ...actual,
    getStoredOfflineReadingPack: vi.fn(actual.getStoredOfflineReadingPack),
  };
});

function buildFakeWavBuffer(
  sampleRate = 22050,
  durationSec = 0.25,
): ArrayBuffer {
  const numSamples = Math.round(sampleRate * durationSec);
  const dataBytes = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeAscii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) {
      view.setUint8(off + i, s.charCodeAt(i));
    }
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  return buf;
}

const HOSTED_UNCONFIGURED_HEALTH: VoiceEngineHealthSnapshot = {
  default_mode: "local_only",
  default_voice_id: "local_north_truc_ly",
  local: {
    configured: false,
    mode: "unconfigured",
    available: false,
    stt_ready: false,
    tts_ready: false,
    error_code: "LOCAL_VOICE_UNCONFIGURED",
    stt_error_code: "LOCAL_VOICE_UNCONFIGURED",
    tts_error_code: "LOCAL_VOICE_UNCONFIGURED",
  },
  google: {
    stt_configured: false,
    tts_configured: false,
    stt_cooldown: false,
    tts_cooldown: false,
  },
};

function makeAudioMock(
  createdAudios: Array<{
    volume: number;
    playbackRate: number;
    preservesPitch?: boolean;
    src: string;
  }>,
) {
  class MockAudio {
    src = "";
    preload = "";
    playbackRate = 1;
    preservesPitch = true;
    volume = 1;
    currentTime = 0;
    duration = 0.5;
    onloadedmetadata: (() => void) | null = null;
    oncanplay: (() => void) | null = null;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeupdate: (() => void) | null = null;
    pause = vi.fn();
    load = vi.fn();
    play = vi.fn(async () => {
      createdAudios.push(this);
      setTimeout(() => {
        this.onloadedmetadata?.();
        this.onended?.();
      }, 0);
    });
  }
  vi.stubGlobal("Audio", MockAudio);
  if (typeof URL.createObjectURL !== "function") {
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:mock-audio-url"),
    });
  }
  if (typeof URL.revokeObjectURL !== "function") {
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });
  }
}

describe("Vercel zero-delay STT/TTS & full-system voice sync regressions", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetSpeechPreferencesCache();
    resetVoiceLockAndPolicyForTests();
    resetVoiceEngineStatus();
    resetBrowserWasmTtsForTests();
    resetBrowserWasmSttForTests();
    resetVoicePreloaderForTests();
    resetStaticVoicePreviewsForTests();
    resetVoiceListCache();
    setStaticVoicePreviewEnabledForTests(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("persists hosted routing latch in sessionStorage and seeds wasm_tts when WASM TTS is ready", () => {
    vi.stubGlobal("Worker", class {});
    const wasmTts = getBrowserWasmTtsClient();
    const readySpy = vi.spyOn(wasmTts, "isReady").mockReturnValue(true);

    setCachedVoiceEngineHealth(HOSTED_UNCONFIGURED_HEALTH);
    expect(isPermanentlyHostedLocalUnconfigured()).toBe(true);
    expect(getVoiceEngineStatus().tts.tier).toBe("browser_wasm");
    const persisted = window.sessionStorage.getItem(
      "viread.voice-health-routing.v1",
    );
    expect(persisted).toBeTruthy();

    resetVoiceEngineStatus();
    expect(
      window.sessionStorage.getItem("viread.voice-health-routing.v1"),
    ).toBeNull();
    readySpy.mockRestore();
  });

  it("preserves custom X-Voice-Lock-Update headers on VoiceStudioService.synthesizeTimed", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () =>
      Response.json({
        audio_base64: btoa("RIFFdata"),
        content_type: "audio/wav",
        duration_seconds: 1.0,
        words: [{ index: 0, start: 0, end: 0.4 }],
        provider: "local",
        resolved_voice_id: "local_north_thien_minh",
        region: "north",
        model_version: "vieneu-v3",
        used_fallback_voice: false,
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    lockSessionVoice("11111111-1111-4111-8111-111111111111", {
      voiceId: "local_north_truc_ly",
    });
    approveSessionVoiceSwitch("11111111-1111-4111-8111-111111111111");

    const svc = createVoiceStudioService();
    await svc.synthesizeTimed(["Xin"], {
      voiceId: "local_north_thien_minh",
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const reqInit = fetchSpy.mock.calls[0]?.[1];
    const headers = reqInit?.headers as Record<string, string> | undefined;
    expect(
      headers?.["x-voice-lock-update"] ?? headers?.["X-Voice-Lock-Update"],
    ).toBe("1");
  });

  it("isolates playWasmSpeech shortCache by region, applies unified volume, and uses warm WASM for voice_preview (Method A)", async () => {
    const createdAudios: Array<{
      volume: number;
      playbackRate: number;
      preservesPitch?: boolean;
      src: string;
    }> = [];
    makeAudioMock(createdAudios);
    vi.stubGlobal("Worker", class {});

    setCachedVoiceEngineHealth(HOSTED_UNCONFIGURED_HEALTH);
    setSpeechVolume(0.45);
    expect(getSpeechVolume()).toBe(0.45);
    expect(clampVolume(0.05)).toBe(VOLUME_MIN);
    expect(clampVolume(1.8)).toBe(VOLUME_MAX);

    const wasmTts = getBrowserWasmTtsClient();
    vi.spyOn(wasmTts, "isReady").mockReturnValue(true);
    const synthSpy = vi
      .spyOn(wasmTts, "synthesize")
      .mockImplementation(async () => ({
        wavBuffer: buildFakeWavBuffer(),
        durationSeconds: 0.25,
        sampleRate: 22050,
        gender: "male",
        synthMs: 12,
      }));

    const fetchSpy = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchSpy);

    const speechService: SpeechService = {
      transcribe: vi.fn(),
      synthesize: vi.fn(),
      synthesizePhonics: vi.fn(),
    };
    const voiceStudio = createVoiceStudioService();
    const playback = new TtsPlayback(speechService, voiceStudio);

    // 1. Voice preview when WASM is warm must bypass static MP3 and play directly via WASM!
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_thien_minh",
      gender: "male",
      region: "north",
      speed: 0.9,
    });
    await playback.play("Thầy đọc mẫu cho con nghe.", {
      bypassSessionLock: true,
      utteranceKind: "voice_preview",
    });
    expect(synthSpy).toHaveBeenCalledTimes(1);
    expect(synthSpy).toHaveBeenLastCalledWith(
      "Thầy đọc mẫu cho con nghe.",
      expect.objectContaining({ gender: "male", region: "north" }),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(createdAudios[0]?.volume).toBe(0.45);

    // 2. Switching region (north -> central) must miss shortCache and re-synthesize for new region!
    await playback.play("Xin chào con", {
      bypassSessionLock: true,
      utteranceKind: "coaching",
    });
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_central_quang_son",
      gender: "male",
      region: "central",
      speed: 0.9,
    });
    await playback.play("Xin chào con", {
      bypassSessionLock: true,
      utteranceKind: "coaching",
    });
    await playback.play("Xin chào con", {
      bypassSessionLock: true,
      utteranceKind: "coaching",
    });
    expect(synthSpy).toHaveBeenCalledTimes(3);
    expect(synthSpy).toHaveBeenLastCalledWith(
      "Xin chào con",
      expect.objectContaining({ gender: "male", region: "central" }),
    );
    playback.dispose();
  });

  it("excludes Google Tiếng Việt female OS voice when a male teacher voice is requested", async () => {
    vi.stubGlobal("Worker", class {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    setStaticVoicePreviewEnabledForTests(false);
    setCachedVoiceEngineHealth(HOSTED_UNCONFIGURED_HEALTH);
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_thien_minh",
      gender: "male",
      region: "north",
      speed: 1.0,
    });

    const wasmTts = getBrowserWasmTtsClient();
    vi.spyOn(wasmTts, "isReady").mockReturnValue(false);
    vi.spyOn(wasmTts, "init").mockRejectedValue(new Error("WASM init failed"));
    vi.spyOn(wasmTts, "synthesize").mockRejectedValue(
      new Error("WASM init failed"),
    );

    const speakSpy = vi.fn();
    vi.stubGlobal("speechSynthesis", {
      getVoices: () => [
        { name: "Google Tiếng Việt", lang: "vi-VN", localService: false },
      ],
      speak: speakSpy,
      cancel: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class MockUtterance {
        text = "";
        lang = "";
        rate = 1;
        pitch = 1;
        volume = 1;
        voice: unknown = null;
        onstart: (() => void) | null = null;
        onend: (() => void) | null = null;
        onerror: (() => void) | null = null;
      },
    );

    const speechService: SpeechService = {
      transcribe: vi.fn(),
      synthesize: vi.fn(),
      synthesizePhonics: vi.fn(),
    };
    const playback = new TtsPlayback(speechService, createVoiceStudioService());
    await expect(
      playback.play("Thầy đọc câu này", {
        bypassSessionLock: true,
        utteranceKind: "voice_preview",
      }),
    ).rejects.toThrow();
    expect(speakSpy).not.toHaveBeenCalled();
    playback.dispose();
  });

  it("isolates Magic Quest & Chant sessionStorage by teacher gender and uses warm WASM STT helper", async () => {
    expect(getMagicQuestSessionStorageKey("child-1", "female")).not.toBe(
      getMagicQuestSessionStorageKey("child-1", "male"),
    );
    expect(getMagicChantSessionStorageKey("child-1", "female")).not.toBe(
      getMagicChantSessionStorageKey("child-1", "male"),
    );

    window.sessionStorage.setItem(
      getMagicQuestSessionStorageKey("child-1", "male"),
      "{}",
    );
    purgeMagicQuestSessionStorage("child-1");
    expect(
      window.sessionStorage.getItem(
        getMagicQuestSessionStorageKey("child-1", "male"),
      ),
    ).toBeNull();

    window.sessionStorage.setItem(
      getMagicChantSessionStorageKey("child-1", "male"),
      "{}",
    );
    purgeMagicChantSessionStorage("child-1");
    expect(
      window.sessionStorage.getItem(
        getMagicChantSessionStorageKey("child-1", "male"),
      ),
    ).toBeNull();

    setCachedVoiceEngineHealth(HOSTED_UNCONFIGURED_HEALTH);
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleSttFallback: false,
    });
    const sttClient = getBrowserWasmSttClient();
    vi.spyOn(sttClient, "isReady").mockReturnValue(true);
    vi.spyOn(sttClient, "transcribeBlob").mockResolvedValue({
      text: "chú mèo",
      decodeMs: 18,
    });
    vi.stubGlobal("Worker", class {});
    vi.stubGlobal("AudioContext", class {});

    const result = await tryTranscribeWithWarmWasm(
      new Blob([new Uint8Array(32)], { type: "audio/webm" }),
    );
    expect(result).toEqual({ handled: true, text: "chú mèo" });
    const pcm16k = Float32Array.of(0.02, -0.03, 0.01);
    const decodeSamples = vi
      .spyOn(sttClient, "transcribeSamples")
      .mockResolvedValue({
        text: "đom đóm",
        decodeMs: 12,
      });
    expect(
      await tryTranscribeWithWarmWasm(new Blob(["wav"]), { pcm16k }),
    ).toEqual({
      handled: true,
      text: "đom đóm",
    });
    expect(decodeSamples).toHaveBeenCalledWith(pcm16k, expect.anything());
    expect(sttClient.transcribeBlob).toHaveBeenCalledOnce();
    decodeSamples.mockResolvedValueOnce({
      text: "",
      decodeMs: 0,
      noSpeech: true,
    });
    expect(
      await tryTranscribeWithWarmWasm(new Blob(["noise"]), {
        pcm16k,
        allowEmptyBypass: false,
      }),
    ).toEqual({
      handled: true,
      text: "",
    });
  });

  it("queues failed backend teacher voice persists and flushes them durably", async () => {
    const transientErr = Object.assign(new Error("Render sleeping"), {
      status: 503,
    });
    const persistFailOnce = vi.fn().mockRejectedValueOnce(transientErr);

    applyGlobalTeacherVoiceSelection({
      voiceId: "local_central_quang_son",
      gender: "male",
      region: "central",
      speed: 0.85,
      childId: "child-sync-1",
      persistToBackend: persistFailOnce,
    });
    await new Promise((r) => setTimeout(r, 15));

    const retryFn = vi.fn().mockResolvedValue({});
    const flushed = await flushPendingTeacherVoicePersists(retryFn);
    expect(flushed).toBe(1);
    expect(retryFn).toHaveBeenCalledWith(
      "child-sync-1",
      expect.objectContaining({
        voice_id: "local_central_quang_son",
        gender: "male",
        region: "central",
        speed: 0.85,
      }),
    );
    expect(
      window.localStorage.getItem("viread.pending-voice-persist.v1"),
    ).toBeNull();

    // Permanent 404 clears cleanly instead of looping
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_truc_ly",
      gender: "female",
      region: "north",
      speed: 1.0,
      childId: "child-deleted",
      persistToBackend: () =>
        Promise.reject(Object.assign(new Error("Gone"), { status: 404 })),
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(
      window.localStorage.getItem("viread.pending-voice-persist.v1"),
    ).toBeNull();
    expect(DEFAULT_VOLUME).toBe(1.0);
  });

  it("routes OfflinePackAndQrPanel through shared device speech instead of unlabelled saved audio", async () => {
    const play = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(speechPlayerHook, "useSpeechPlayer").mockReturnValue({
      play,
      stop: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      playPhonicsLesson: vi.fn(),
      playWithWordTimings: vi.fn(),
      isPlaying: false,
      isPaused: false,
      state: "idle",
      fallbackNotice: null,
    });
    const createdAudios: Array<{
      volume: number;
      playbackRate: number;
      preservesPitch?: boolean;
      src: string;
    }> = [];
    makeAudioMock(createdAudios);
    setSpeechPreferences({ speed: 0.8 });
    setSpeechVolume(0.65);

    vi.mocked(getStoredOfflineReadingPack).mockResolvedValue({
      bookId: "b1",
      userId: "u1",
      savedAt: "2026-11-29T00:00:00Z",
      byteSize: 1024,
      cachedImagesByPageId: {},
      cachedAudioByPageId: { p1: "data:audio/wav;base64,UklGRg==" },
      pack: {
        pack_version: 3,
        generated_at: "2026-11-29T00:00:00Z",
        book: {
          book_id: "b1",
          title: "Sách mẫu",
          author: "Tác giả",
          grade: 1,
          source_type: "CATALOG",
          visibility_scope: "CATALOG",
          total_pages: 1,
          cover_image_url: null,
        },
        pages: [
          {
            page_id: "p1",
            page_revision_id: "r1",
            page_number: 1,
            text: "Bé đọc sách",
            words: [
              { word_id: "w1", word_index: 0, text: "Bé" },
              { word_id: "w2", word_index: 1, text: "đọc" },
              { word_id: "w3", word_index: 2, text: "sách" },
            ],
            tts_audio_url: null,
            illustration_url: null,
          },
        ],
        qr_svg: "<svg></svg>",
        pack_url: "https://example.com/pack",
      },
    } as never);

    render(
      <I18nProvider loadMessages={async () => viMessages}>
        <OfflinePackAndQrPanel
          pages={[
            {
              page_id: "p1",
              current_verified_revision_id: "r1",
              lifecycle_status: "ACTIVE",
            },
          ]}
          book={{
            id: "b1",
            title: "Sách mẫu",
            author: "Tác giả",
            min_grade: 1,
            max_grade: 2,
            lifecycle_status: "ACTIVE",
          }}
          child={{
            id: "c1",
            parent_id: "u1",
            alias: "Bé An",
            grade: 1,
            avatar_url: null,
            settings: {},
            created_at: "2026-11-29T00:00:00Z",
          }}
          startPageId="p1"
          userId="u1"
        />
      </I18nProvider>,
    );

    const openBtn = await screen.findByRole("button", {
      name: /Đọc ngoại tuyến ngay/i,
    });
    openBtn.click();
    const listenBtn = await screen.findByRole("button", {
      name: /Nghe mẫu/i,
    });
    listenBtn.click();

    await new Promise((r) => setTimeout(r, 20));
    expect(play).toHaveBeenCalledWith(
      "Bé đọc sách",
      expect.objectContaining({
        deviceOnly: true,
        ephemeral: true,
        utteranceKind: "page_sample",
      }),
    );
    expect(createdAudios).toHaveLength(0);
  });

  it("normalizes ALL-CAPS Vietnamese titles, SGK/NXB, fractions, dates, and preserves line breaks for WASM prosody", () => {
    const titleAndStory = normalizeVietnameseSpeechForWasmTts(
      "KHU VƯỜN NHỎ CỦA BÉ NA\nTheo SGK Tiếng Việt Lớp 2 (NXB Giáo dục) — Câu 1/3: Đạt 98,5% vào ngày 02/09/1945…",
    );
    expect(titleAndStory).toContain("Khu vườn nhỏ của bé na\n");
    expect(titleAndStory).toContain("sách giáo khoa");
    expect(titleAndStory).toContain("nhà xuất bản");
    expect(titleAndStory).toContain("Câu một trên ba");
    expect(titleAndStory).toContain("chín mươi tám phẩy năm phần trăm");
    expect(titleAndStory).toContain(
      "ngày hai tháng chín năm một nghìn chín trăm bốn mươi lăm…",
    );
    expect(titleAndStory).not.toContain("chỗ trống");

    const quizAndAcronym = normalizeVietnameseSpeechForWasmTts(
      "Đáp án B: AI và PDF giúp đọc sách.",
    );
    expect(quizAndAcronym).toContain("Đáp án bê,");
    expect(quizAndAcronym).toContain("a i");
    expect(quizAndAcronym).toContain("pê đê ép");
  });

  it("skips uncached Render POST /voice/text-to-speech warmup (preventing HTTP 503) and warms male WASM TTS when male voice is selected", async () => {
    vi.stubGlobal("Worker", class {});
    vi.stubGlobal("AudioContext", class {});
    Object.defineProperty(globalThis, "crypto", {
      value: { subtle: { digest: async () => new ArrayBuffer(32) } },
      configurable: true,
    });

    const renderMaleUnconfiguredHealth: VoiceEngineHealthSnapshot = {
      ...HOSTED_UNCONFIGURED_HEALTH,
      elevenlabs: {
        configured: true,
        tts_configured: true,
        male_tts_configured: false,
        stt_configured: true,
        tts_cooldown: false,
        stt_cooldown: false,
      },
    };
    setCachedVoiceEngineHealth(renderMaleUnconfiguredHealth);
    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleTtsFallback: true,
    });

    const sttClient = getBrowserWasmSttClient();
    vi.spyOn(sttClient, "isReady").mockReturnValue(true);
    vi.spyOn(sttClient, "init").mockResolvedValue(undefined);

    const wasmTts = getBrowserWasmTtsClient();
    const readyGenders = new Set<string>(["female"]);
    vi.spyOn(wasmTts, "isReady").mockImplementation((gender) =>
      readyGenders.has(gender ?? "female"),
    );
    const initSpy = vi
      .spyOn(wasmTts, "init")
      .mockImplementation(async (opts) => {
        readyGenders.add(opts?.gender ?? "female");
      });
    vi.spyOn(wasmTts, "warmPhonicsUnits").mockResolvedValue(undefined);

    const fetchSpy = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 503 }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    // 1. Preload initially with female voice -> STT becomes "ready"
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_truc_ly",
      gender: "female",
      region: "north",
      speed: 1.0,
    });
    await preloadReadingVoiceEngines({ previewWords: ["Khu", "vườn"] });

    // 2. Switch to male voice (Thầy Quang Sơn) -> must warm male WASM TTS and MUST NOT POST /voice/text-to-speech!
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_central_quang_son",
      gender: "male",
      region: "central",
      speed: 1.0,
    });
    fetchSpy.mockClear();
    await preloadReadingVoiceEngines({ previewWords: ["Khu", "vườn", "nhỏ"] });
    await new Promise((r) => setTimeout(r, 30));

    expect(initSpy).toHaveBeenCalledWith(
      expect.objectContaining({ gender: "male" }),
    );
    const ttsPostCalls = fetchSpy.mock.calls.filter((call) =>
      String(call[0]).includes("/voice/text-to-speech"),
    );
    expect(ttsPostCalls).toHaveLength(0);
  });

  it("pre-synthesizes WASM Clause 0 via prefetch({ deviceWasmOnly: true }) for instant <10ms page playback", async () => {
    const createdAudios: Array<{
      volume: number;
      playbackRate: number;
      src: string;
    }> = [];
    makeAudioMock(createdAudios);
    vi.stubGlobal("Worker", class {});
    Object.defineProperty(globalThis, "crypto", {
      value: { subtle: { digest: async () => new ArrayBuffer(32) } },
      configurable: true,
    });

    setCachedVoiceEngineHealth(HOSTED_UNCONFIGURED_HEALTH);
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_central_quang_son",
      gender: "male",
      region: "central",
      speed: 1.0,
    });

    const wasmTts = getBrowserWasmTtsClient();
    vi.spyOn(wasmTts, "isReady").mockReturnValue(true);
    const synthCalls: Array<{ text: string; priority?: string }> = [];
    vi.spyOn(wasmTts, "synthesize").mockImplementation(async (text, opts) => {
      synthCalls.push({ text, priority: opts?.priority });
      return {
        wavBuffer: buildFakeWavBuffer(22050, 0.3),
        durationSeconds: 0.3,
        sampleRate: 22050,
        gender: "male",
        synthMs: 8,
      };
    });

    const speechService: SpeechService = {
      transcribe: vi.fn(),
      synthesize: vi.fn(),
      synthesizePhonics: vi.fn(),
    };
    const playback = new TtsPlayback(speechService, createVoiceStudioService());
    const pageText =
      "Sáng chủ nhật, bé Na ra khu vườn nhỏ tưới cây cùng mẹ thật vui.";
    const pageWords = pageText.split(/\s+/);

    // Passive page mount warms Clause 0 in low priority with zero backend HTTP calls
    await playback.prefetch(pageText, { deviceWasmOnly: true });
    expect(speechService.synthesize).not.toHaveBeenCalled();
    expect(synthCalls).toHaveLength(1);
    expect(synthCalls[0]).toEqual({
      text: "Sáng chủ nhật,",
      priority: "low",
    });

    // Clicking "Nghe đọc mẫu cả trang" hits Clause 0 ("Sáng chủ nhật,") from RAM shortCache immediately!
    await playback.playWithWordTimings(pageWords, { text: pageText });
    const clause0ReSynthesized = synthCalls
      .slice(1)
      .some((c) => c.text === "Sáng chủ nhật,");
    expect(clause0ReSynthesized).toBe(false);
    expect(synthCalls.length).toBeGreaterThanOrEqual(2);
    playback.dispose();
  });

  it("streams cold Step-0 lead_unit immediately on playPhonicsLesson, preempts background prefetch, and caches merged Step 0 for 0ms replay", async () => {
    resetSharedPhonicsCachesForTests();
    const createdAudios: Array<{
      volume: number;
      playbackRate: number;
      src: string;
    }> = [];
    makeAudioMock(createdAudios);
    vi.stubGlobal("Worker", class {});
    Object.defineProperty(globalThis, "crypto", {
      value: { subtle: { digest: async () => new ArrayBuffer(32) } },
      configurable: true,
    });

    setCachedVoiceEngineHealth(HOSTED_UNCONFIGURED_HEALTH);
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_thien_minh",
      gender: "male",
      region: "north",
      speed: 1.0,
    });

    const wasmTts = getBrowserWasmTtsClient();
    vi.spyOn(wasmTts, "isReady").mockReturnValue(true);

    let bgSignalAborted = false;
    const streamCalls: Array<{
      priority?: string;
      steps: ReadonlyArray<{ kind?: string; spokenText: string }>;
    }> = [];
    let audioPlayedBeforeStep0Rest = false;

    vi.spyOn(wasmTts, "synthesizePhonicsStream").mockImplementation(
      async (steps, opts) => {
        streamCalls.push({
          priority: opts.priority,
          steps: steps.map((s) => ({
            kind: s.kind,
            spokenText: s.spokenText,
          })),
        });
        if (opts.priority === "low") {
          await new Promise<void>((resolve) => {
            opts.signal?.addEventListener(
              "abort",
              () => {
                bgSignalAborted = true;
                resolve();
              },
              { once: true },
            );
          });
          return;
        }
        for (let i = 0; i < steps.length; i += 1) {
          if (i === 1) {
            // Yield so lead_unit (i === 0) starts HTMLAudioElement playback BEFORE step 0 rest arrives!
            await new Promise((r) => setTimeout(r, 15));
            audioPlayedBeforeStep0Rest = createdAudios.length >= 1;
          }
          opts.onStepReady({
            stepIndex: steps[i].index,
            sequenceIndex: i,
            totalSteps: steps.length,
            wavBuffer: buildFakeWavBuffer(22050, 0.12),
            sampleRate: 22050,
            durationSeconds: 0.12,
            pauseAfterMs: steps[i].pauseAfterMs,
            synthMs: 1,
            gender: "male",
          });
        }
      },
    );

    const speechService: SpeechService = {
      transcribe: vi.fn(),
      synthesize: vi.fn(),
      synthesizePhonics: vi.fn(),
    };
    const playback = new TtsPlayback(speechService, createVoiceStudioService());

    const otherLesson = buildPhonicsLesson("trường");
    const targetLesson = buildPhonicsLesson("vườn");
    expect(otherLesson.supported && targetLesson.supported).toBe(true);
    if (!otherLesson.supported || !targetLesson.supported) return;

    // 1. Start a low-priority background prefetch for another word
    const bgPrefetch = playback.prefetchPhonics(otherLesson, {
      deviceWasmOnly: true,
    });
    await new Promise((r) => setTimeout(r, 5));

    // 2. User clicks "Đánh vần từ" on cold word "vườn" -> immediately aborts background prefetch & plays lead_unit "ư"!
    const stepChanges: number[] = [];
    await playback.playPhonicsLesson(targetLesson, {
      onStepChange: (idx) => stepChanges.push(idx),
    });
    await bgPrefetch;

    expect(bgSignalAborted).toBe(true);
    expect(audioPlayedBeforeStep0Rest).toBe(true);
    expect(streamCalls[1]?.steps[0]).toEqual({
      kind: "lead_unit",
      spokenText: "ư",
    });
    expect(streamCalls[1]?.steps[1]?.spokenText).toBe("ơ, nờ, ươn.");
    expect(stepChanges).toEqual([0, 1, 2, 3]);

    // 3. Replaying "vườn" hits SHARED_WASM_PHONICS_STEPS_CACHE Fast Path 1 with 0 worker calls!
    const callsBeforeReplay = streamCalls.length;
    await playback.playPhonicsLesson(targetLesson);
    expect(streamCalls.length).toBe(callsBeforeReplay);

    playback.dispose();
    resetSharedPhonicsCachesForTests();
  });
});
