import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getBrowserWasmTtsClient,
  normalizePhonicsSpeechTextForTts,
  resetBrowserWasmTtsForTests,
} from "@/lib/reading/browser-wasm-tts";
import { LocalSegmentSpeechRecognition } from "@/lib/reading/local-segment-speech-recognition";
import { buildPhonicsLesson } from "@/lib/reading/phonics-lesson";
import {
  clearSessionDeviceTransports,
  getSessionDeviceTransport,
  inferRegionFromVoiceId,
  lockSessionVoice,
  resetVoiceLockAndPolicyForTests,
  setSpeechUploadParent,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";
import {
  resetSpeechPreferencesCache,
  setSpeechPreferences,
} from "@/lib/reading/speech-preferences";
import { TtsPlayback } from "@/lib/reading/tts-playback";
import {
  getVoiceEngineStatus,
  isPermanentlyHostedLocalUnconfigured,
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
  type VoiceEngineHealthSnapshot,
} from "@/lib/reading/voice-engine-status";
import {
  resetVoicePreloaderForTests,
  shouldWarmWasmTts,
  warmWasmTtsIfNeeded,
} from "@/lib/reading/voice-preloader";
import type { SpeechService } from "@/lib/api/speech-service";
import type { VoiceStudioService } from "@/lib/api/voice-studio-service";

function buildFakeWavBuffer(
  sampleRate = 22050,
  durationSec = 0.4,
): ArrayBuffer {
  const numSamples = Math.round(sampleRate * durationSec);
  const dataBytes = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const w = (off: number, s: string) => {
    for (let i = 0; i < s.length; i += 1)
      view.setUint8(off + i, s.charCodeAt(i));
  };
  w(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  w(8, "WAVE");
  w(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  w(36, "data");
  view.setUint32(40, dataBytes, true);
  return buf;
}

class MockWasmTtsWorker {
  static instances: MockWasmTtsWorker[] = [];
  static synthesizedPayloads: Array<{
    text: string;
    gender: string;
    speed: number;
  }> = [];
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  activeGender = "female";
  readyGenders = new Set<string>();

  constructor() {
    MockWasmTtsWorker.instances.push(this);
  }

  postMessage(msg: {
    type: string;
    id: string;
    gender?: string;
    text?: string;
    speed?: number;
    steps?: Array<{
      index: number;
      kind: string;
      spokenText: string;
      pauseAfterMs: number;
    }>;
  }) {
    queueMicrotask(() => {
      if (msg.type === "init") {
        this.activeGender = msg.gender ?? "female";
        this.readyGenders.add(this.activeGender);
        this.onmessage?.({
          data: {
            type: "ready",
            id: msg.id,
            gender: this.activeGender,
            readyGenders: Array.from(this.readyGenders),
            modelVersion: "test-wasm-v1",
          },
        } as MessageEvent);
      } else if (msg.type === "synthesize") {
        const text = msg.text ?? "";
        const gender = msg.gender ?? this.activeGender;
        this.readyGenders.add(gender);
        MockWasmTtsWorker.synthesizedPayloads.push({
          text,
          gender,
          speed: msg.speed ?? 1,
        });
        const wav = buildFakeWavBuffer(22050, 0.4);
        this.onmessage?.({
          data: {
            type: "result",
            id: msg.id,
            wavBuffer: wav,
            sampleRate: 22050,
            durationSeconds: 0.4,
            gender,
            readyGenders: Array.from(this.readyGenders),
            synthMs: 18,
          },
        } as MessageEvent);
      } else if (msg.type === "synthesize_phonics_stream") {
        const gender = msg.gender ?? this.activeGender;
        const steps = msg.steps ?? [];
        steps.forEach((step, index) => {
          MockWasmTtsWorker.synthesizedPayloads.push({
            text: step.spokenText,
            gender,
            speed: msg.speed ?? 1,
          });
          this.onmessage?.({
            data: {
              type: "phonics_step",
              id: msg.id,
              gender,
              stepIndex: step.index,
              sequenceIndex: index,
              wavBuffer: buildFakeWavBuffer(22050, 0.2),
              durationSeconds: 0.2,
              pauseAfterMs: step.pauseAfterMs,
            },
          } as MessageEvent);
        });
        this.onmessage?.({
          data: { type: "phonics_stream_done", id: msg.id, gender },
        } as MessageEvent);
      } else if (msg.type === "synthesize_phonics") {
        const gender = msg.gender ?? this.activeGender;
        this.readyGenders.add(gender);
        const steps = msg.steps ?? [];
        const perStep = steps.length > 0 ? 0.8 / steps.length : 0.8;
        const stepTimings = steps.map((_, index) => ({
          index,
          start: Number((index * perStep).toFixed(3)),
          end: Number(((index + 1) * perStep).toFixed(3)),
        }));
        MockWasmTtsWorker.synthesizedPayloads.push({
          text: steps.map((s) => s.spokenText).join(" | "),
          gender,
          speed: msg.speed ?? 1,
        });
        const wav = buildFakeWavBuffer(22050, 0.8);
        this.onmessage?.({
          data: {
            type: "phonics_result",
            id: msg.id,
            wavBuffer: wav,
            sampleRate: 22050,
            durationSeconds: 0.8,
            gender,
            readyGenders: Array.from(this.readyGenders),
            synthMs: 22,
            stepTimings,
          },
        } as MessageEvent);
      }
    });
  }

  terminate() {}
}

class MockAudioElement {
  static instances: MockAudioElement[] = [];
  duration = 0.4;
  currentTime = 0;
  defaultPlaybackRate = 1;
  playbackRate = 1;
  preservesPitch = true;
  volume = 1;
  src = "";
  paused = true;
  ended = false;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeupdate: (() => void) | null = null;
  onloadedmetadata: (() => void) | null = null;
  onstalled: (() => void) | null = null;
  onwaiting: (() => void) | null = null;

  constructor(src = "") {
    this.src = src;
    MockAudioElement.instances.push(this);
  }

  play = vi.fn(async () => {
    this.paused = false;
    window.setTimeout(() => {
      if (this.paused || this.ended) return;
      this.onloadedmetadata?.();
      this.currentTime = 0.02;
      this.ontimeupdate?.();
    }, 5);
    window.setTimeout(() => {
      if (this.paused || this.ended) return;
      this.currentTime = 0.16;
      this.ontimeupdate?.();
    }, 15);
    window.setTimeout(() => {
      if (this.paused || this.ended) return;
      this.currentTime = 0.3;
      this.ontimeupdate?.();
    }, 25);
    window.setTimeout(() => {
      if (this.paused || this.ended) return;
      this.currentTime = this.duration;
      this.ended = true;
      this.paused = true;
      this.onended?.();
    }, 35);
  });

  pause = vi.fn(() => {
    this.paused = true;
  });
}

describe("Offline WASM Vietnamese TTS, sticky unconfigured latch & countdown standby", () => {
  const realCreateObjectURL = URL.createObjectURL;
  const realRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    vi.restoreAllMocks();
    resetVoiceEngineStatus();
    resetVoiceLockAndPolicyForTests();
    resetSpeechPreferencesCache();
    resetBrowserWasmTtsForTests();
    clearSessionDeviceTransports();
    MockWasmTtsWorker.instances = [];
    MockWasmTtsWorker.synthesizedPayloads = [];
    MockAudioElement.instances = [];
    vi.stubGlobal("Worker", MockWasmTtsWorker);
    vi.stubGlobal("Audio", MockAudioElement);
    URL.createObjectURL = vi.fn(() => "blob:mock-wasm-wav");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    URL.createObjectURL = realCreateObjectURL;
    URL.revokeObjectURL = realRevokeObjectURL;
  });

  it("normalizes phonics symbols cleanly for natural Vietnamese WASM synthesis", () => {
    expect(normalizePhonicsSpeechTextForTts("bờ + ô → bô")).toBe("bờ, ô, bô");
    expect(normalizePhonicsSpeechTextForTts("nặng — bộ")).toBe("nặng, bộ");
  });

  it("handles Hosted LOCAL_VOICE_UNCONFIGURED + elevenlabs=true + local_only even past 30s health TTL using gender-locked WASM TTS", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleTtsFallback: false,
      allowGoogleSttFallback: false,
    });
    setSpeechPreferences({ voiceId: "local_north_thien_minh", speed: 1.0 });
    lockSessionVoice("hosted-male-wasm", {
      voiceId: "local_north_thien_minh",
      forceUpdate: true,
    });

    // Browser OS speechSynthesis only offers a female voice whose label contains "Miền Nam"
    const synthSpeak = vi.fn();
    vi.stubGlobal("speechSynthesis", {
      getVoices: () => [
        {
          name: "Microsoft An - Vietnamese (Miền Nam)",
          voiceURI: "ms-an-vi",
          lang: "vi-VN",
          localService: true,
        },
      ],
      speak: synthSpeak,
      cancel: vi.fn(),
    });

    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: {
        configured: false,
        available: false,
        stt_ready: false,
        tts_ready: false,
        error_code: "LOCAL_VOICE_UNCONFIGURED",
        tts_error_code: "LOCAL_VOICE_UNCONFIGURED",
      },
      google: {
        stt_configured: false,
        tts_configured: false,
        stt_cooldown: false,
        tts_cooldown: false,
      },
      elevenlabs: {
        configured: true,
        stt_configured: false,
        tts_configured: true,
        tts_cooldown: false,
      },
    });

    const speechMock: SpeechService = {
      synthesize: vi.fn().mockRejectedValue(
        Object.assign(new Error("LOCAL_VOICE_UNCONFIGURED"), {
          status: 503,
          providerCode: "LOCAL_VOICE_UNCONFIGURED",
        }),
      ),
      transcribe: vi.fn(),
    };
    const studioMock: VoiceStudioService = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn().mockRejectedValue(
        Object.assign(new Error("LOCAL_VOICE_UNCONFIGURED"), {
          status: 503,
          providerCode: "LOCAL_VOICE_UNCONFIGURED",
        }),
      ),
    };

    const player = new TtsPlayback(speechMock, studioMock);

    // 1. Word sample plays via Male WASM TTS immediately and NEVER touches female Microsoft An
    const p1 = player.play("Xin chào", { wordSample: true });
    await vi.runAllTimersAsync();
    await p1;

    expect(MockWasmTtsWorker.synthesizedPayloads).toHaveLength(1);
    expect(MockWasmTtsWorker.synthesizedPayloads[0].gender).toBe("male");
    expect(synthSpeak).not.toHaveBeenCalled();
    expect(getVoiceEngineStatus().tts.tier).toBe("browser_wasm");
    expect(
      getSessionDeviceTransport("hosted-male-wasm::local_north_thien_minh"),
    ).toBe("wasm_tts");

    // 2. Advance past 30_000ms VOICE_HEALTH_FRESHNESS_MS -> permanently latched as hosted unconfigured
    vi.advanceTimersByTime(45_000);
    expect(isPermanentlyHostedLocalUnconfigured()).toBe(true);

    const synthCallsBeforeTimed = (
      speechMock.synthesize as ReturnType<typeof vi.fn>
    ).mock.calls.length;
    const stepChanges: number[] = [];
    const lesson = buildPhonicsLesson("bộ");
    expect(lesson.supported).toBe(true);
    if (lesson.supported) {
      const pPhonics = player.playPhonicsLesson(lesson, {
        onStepChange: (idx) => stepChanges.push(idx),
      });
      await vi.runAllTimersAsync();
      await pPhonics;
      expect(stepChanges.length).toBeGreaterThan(0);
    }

    const wordHighlights: number[] = [];
    const pTimed = player.playWithWordTimings(["Bé", "đọc", "bài"], {
      onWordChange: (idx) => wordHighlights.push(idx),
    });
    await vi.runAllTimersAsync();
    await pTimed;
    // Skipped broken backend timed+short retry after sticky latch engaged
    expect(
      (speechMock.synthesize as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBe(synthCallsBeforeTimed);
    expect(wordHighlights.length).toBeGreaterThan(0);
    expect(
      MockWasmTtsWorker.synthesizedPayloads.every((p) => p.gender === "male"),
    ).toBe(true);
  });

  it("slices single words at 0ms from cached page AudioBuffer (Tier 0) without calling backend or WASM", async () => {
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleTtsFallback: false,
    });
    setSpeechPreferences({ voiceId: "local_north_truc_ly", speed: 1.0 });
    lockSessionVoice("tier0-page-slice", {
      voiceId: "local_north_truc_ly",
      forceUpdate: true,
    });

    const pageWav = buildFakeWavBuffer(16000, 1.0);
    const decodeAudioData = vi.fn(async () => ({
      sampleRate: 16000,
      length: 16000,
      duration: 1.0,
      numberOfChannels: 1,
      getChannelData: () => new Float32Array(16000).fill(0.1),
    }));
    vi.stubGlobal(
      "AudioContext",
      class MockAudioCtx {
        decodeAudioData = decodeAudioData;
        close = vi.fn(async () => undefined);
      },
    );

    const speechMock: SpeechService = {
      synthesize: vi.fn(),
      transcribe: vi.fn(),
    };
    const studioMock: VoiceStudioService = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn().mockResolvedValue({
        audio: new Blob([pageWav], { type: "audio/wav" }),
        durationSeconds: 1.0,
        words: [
          { index: 0, start: 0.05, end: 0.45 },
          { index: 1, start: 0.5, end: 0.9 },
        ],
        provider: "local",
        resolvedVoiceId: "local_north_truc_ly",
      }),
    };

    const player = new TtsPlayback(speechMock, studioMock);
    player.setCacheContext({ pageId: "page-tier0" });

    await player.playWithWordTimings(["Nhà", "mèo"], {});
    await player.play("mèo", { wordSample: true });

    expect(decodeAudioData).toHaveBeenCalledTimes(1);
    expect(speechMock.synthesize).not.toHaveBeenCalled();
    expect(MockWasmTtsWorker.synthesizedPayloads).toHaveLength(0);
  });

  it("never misclassifies North male voice IDs containing 'nam' as southern dialect", () => {
    expect(inferRegionFromVoiceId("local_north_hoang_nam")).toBe("north");
    expect(inferRegionFromVoiceId("local_north_nam_minh")).toBe("north");
    expect(inferRegionFromVoiceId("local_south_thai_son")).toBe("south");
    expect(inferRegionFromVoiceId("custom_mien_nam_female")).toBe("south");
  });

  it.each([true, false])(
    "arms standby calibration during 3s countdown, promotes at 0ms, and latches WS LOCAL_VOICE_UNCONFIGURED only with network permission (%s)",
    async (permitted) => {
      setSpeechUploadParent("fixture-parent");
      setVoicePolicyPreferences({
        providerMode: permitted ? "local_with_google_fallback" : "local_only",
        allowGoogleSttFallback: permitted,
        allowGoogleTtsFallback: false,
      });
      vi.stubGlobal(
        "MediaStream",
        class MockMediaStream {
          constructor(public tracks: MediaStreamTrack[]) {}
          getAudioTracks() {
            return this.tracks;
          }
          getTracks() {
            return this.tracks;
          }
        },
      );
      const mockTrack = {
        readyState: "live",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as MediaStreamTrack;
      const mockGain = { gain: { value: 0 }, connect: vi.fn() };
      const mockProcessor = {
        onaudioprocess: null as ((e: unknown) => void) | null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      vi.stubGlobal(
        "AudioContext",
        class StandbyAudioCtx {
          state = "running";
          sampleRate = 16_000;
          destination = {};
          createMediaStreamSource = () => ({
            connect: vi.fn(),
            disconnect: vi.fn(),
          });
          createGain = () => mockGain;
          createScriptProcessor = () => mockProcessor;
          resume = vi.fn(async () => undefined);
          close = vi.fn(async () => undefined);
        },
      );

      const sockets: Array<{
        onmessage: ((e: { data: string }) => void) | null;
        onopen: (() => void) | null;
      }> = [];
      vi.stubGlobal(
        "WebSocket",
        class StandbyWs {
          static OPEN = 1;
          static CONNECTING = 0;
          readyState = 1;
          onopen: (() => void) | null = null;
          onmessage: ((e: { data: string }) => void) | null = null;
          onerror: (() => void) | null = null;
          onclose: (() => void) | null = null;
          constructor() {
            sockets.push(this);
          }
          send() {}
          close() {}
        },
      );

      const resolveSocket = vi.fn(async () => ({
        wsUrl: "wss://api.test/voice/stt-stream",
        token: "tok",
      }));
      const rec = new LocalSegmentSpeechRecognition(
        { transcribe: vi.fn() } as unknown as SpeechService,
        () => ({ sessionId: "s-standby", pageId: "p-1" }),
        resolveSocket,
      );
      const onResult = vi.fn();
      rec.onresult = onResult;

      const ok = await rec.armStandby(mockTrack);
      expect(ok).toBe(true);
      // Simulate ambient room noise while countdown runs -> must NOT trigger speech or onresult
      const internal = rec as unknown as {
        consumeSamples16k: (chunk: Float32Array) => void;
        preRoll: Float32Array;
        inSpeech: boolean;
      };
      internal.consumeSamples16k(new Float32Array(320).fill(0.08));
      expect(internal.inSpeech).toBe(false);
      expect(internal.preRoll.length).toBe(0);
      expect(onResult).not.toHaveBeenCalled();

      // Countdown hits 0 -> promotes instantaneously
      rec.start(mockTrack);
      expect(await rec.whenAudioGraphReady(0)).toBe(true);
      expect(internal.preRoll.length).toBe(0);

      if (!permitted) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(resolveSocket).not.toHaveBeenCalled();
        expect(sockets).toHaveLength(0);
        expect(isPermanentlyHostedLocalUnconfigured()).toBe(false);
        rec.abort();
        return;
      }
      await vi.waitFor(() => {
        expect(sockets.length).toBeGreaterThan(0);
      });
      sockets[0].onmessage?.({
        data: JSON.stringify({
          type: "error",
          code: "LOCAL_VOICE_UNCONFIGURED",
        }),
      });
      expect(isPermanentlyHostedLocalUnconfigured()).toBe(true);
      rec.abort();
    },
  );

  it("gates background WASM TTS warmup behind healthy server TTS vs offline/unconfigured", async () => {
    resetVoicePreloaderForTests();
    const healthyLocalSnapshot: VoiceEngineHealthSnapshot = {
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: {
        configured: true,
        available: true,
        stt_ready: true,
        tts_ready: true,
        error_code: null,
      },
      google: {
        stt_configured: false,
        tts_configured: false,
        stt_cooldown: false,
        tts_cooldown: false,
      },
      elevenlabs: {
        configured: false,
        stt_configured: false,
        tts_configured: false,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    };
    const unconfiguredLocalSnapshot: VoiceEngineHealthSnapshot = {
      ...healthyLocalSnapshot,
      local: {
        configured: false,
        available: false,
        stt_ready: false,
        tts_ready: false,
        error_code: "LOCAL_VOICE_UNCONFIGURED",
      },
    };

    expect(shouldWarmWasmTts(healthyLocalSnapshot)).toBe(false);
    await expect(
      warmWasmTtsIfNeeded("male", healthyLocalSnapshot),
    ).resolves.toBe(false);
    expect(MockWasmTtsWorker.instances).toHaveLength(0);

    expect(shouldWarmWasmTts(unconfiguredLocalSnapshot)).toBe(true);
    await expect(
      warmWasmTtsIfNeeded("male", unconfiguredLocalSnapshot),
    ).resolves.toBe(true);
    expect(MockWasmTtsWorker.instances.length).toBeGreaterThanOrEqual(1);
    resetVoicePreloaderForTests();
  });

  it("produces expressive non-robotic compound onset blend for 'chuyện' while preserving checked codas like 'mốt'", () => {
    const chuyenLesson = buildPhonicsLesson("chuyện");
    expect(chuyenLesson.supported).toBe(true);
    if (!chuyenLesson.supported) return;
    expect(chuyenLesson.steps[1]).toMatchObject({
      kind: "onset_blend",
      displayText: "chờ + uyên → chuyên",
      spokenText: "chờ, uyên, chuyên.",
    });

    const motLesson = buildPhonicsLesson("mốt");
    expect(motLesson.supported).toBe(true);
    if (!motLesson.supported) return;
    expect(motLesson.steps.map((s) => s.spokenText)).toEqual([
      "ô, tờ, ốt.",
      "mờ, ốt.",
      "sắc, mốt.",
      "mốt.",
    ]);
  });

  it("skips backend HTTP completely when warm WASM TTS is already ready for the locked gender", async () => {
    vi.useFakeTimers({ now: 2_000_000 });
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleTtsFallback: false,
      allowGoogleSttFallback: false,
    });
    setSpeechPreferences({ voiceId: "local_north_truc_ly", speed: 1.0 });
    lockSessionVoice("warm-wasm-bypass", {
      voiceId: "local_north_truc_ly",
      forceUpdate: true,
    });
    setCachedVoiceEngineHealth({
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
    });

    const backendWav = new Blob([buildFakeWavBuffer(22050, 0.2)], {
      type: "audio/wav",
    });
    const speechMock: SpeechService = {
      synthesize: vi.fn().mockResolvedValue(backendWav),
      transcribe: vi.fn(),
    };
    const studioMock: VoiceStudioService = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn().mockRejectedValue(new Error("offline")),
    };

    const player = new TtsPlayback(speechMock, studioMock);
    player.setCacheContext({ bookId: "book-warm", pageId: "page-warm" });

    // The known outage routes matching voices to the device while it initializes.
    const coldPlay = player.play("Xin chào", { wordSample: true });
    await vi.runAllTimersAsync();
    await coldPlay;
    expect(speechMock.synthesize).not.toHaveBeenCalled();

    // Warm up WASM female voice -> subsequent play must skip backend HTTP completely
    await getBrowserWasmTtsClient().init({ gender: "female" });
    (speechMock.synthesize as ReturnType<typeof vi.fn>).mockClear();
    MockWasmTtsWorker.synthesizedPayloads = [];

    const warmPlay = player.play("Bông hoa", { wordSample: true });
    await vi.runAllTimersAsync();
    await warmPlay;

    expect(speechMock.synthesize).not.toHaveBeenCalled();
    expect(MockWasmTtsWorker.synthesizedPayloads).toHaveLength(1);
    expect(MockWasmTtsWorker.synthesizedPayloads[0].gender).toBe("female");
  });

  it("streams 365-word playWithWordTimings across clauses with monotonic global indices", async () => {
    vi.useFakeTimers({ now: 3_000_000 });
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleTtsFallback: false,
      allowGoogleSttFallback: false,
    });
    setSpeechPreferences({ voiceId: "local_north_thien_minh", speed: 1.0 });
    lockSessionVoice("stream-365-words", {
      voiceId: "local_north_thien_minh",
      forceUpdate: true,
    });
    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_thien_minh",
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
    });
    await getBrowserWasmTtsClient().init({ gender: "male" });

    const words: string[] = [];
    for (let i = 0; i < 365; i += 1) {
      words.push(i % 10 === 9 ? "nhé." : `từ${i + 1}`);
    }

    const speechMock: SpeechService = {
      synthesize: vi.fn(),
      transcribe: vi.fn(),
    };
    const studioMock: VoiceStudioService = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn(),
    };
    const player = new TtsPlayback(speechMock, studioMock);

    const emittedIndices: number[] = [];
    const p = player.playWithWordTimings(words, {
      onWordChange: (idx) => emittedIndices.push(idx),
    });
    await vi.runAllTimersAsync();
    await p;

    expect(speechMock.synthesize).not.toHaveBeenCalled();
    expect(studioMock.synthesizeTimed).not.toHaveBeenCalled();
    expect(MockWasmTtsWorker.synthesizedPayloads.length).toBeGreaterThan(20);
    expect(
      MockWasmTtsWorker.synthesizedPayloads.every(
        (payload) => payload.text.trim().split(/\s+/u).length <= 20,
      ),
    ).toBe(true);
    expect(emittedIndices.length).toBeGreaterThan(30);
    expect(emittedIndices[0]).toBeGreaterThanOrEqual(0);
    expect(emittedIndices[0]).toBeLessThanOrEqual(1);
    expect(emittedIndices[emittedIndices.length - 1]).toBeGreaterThanOrEqual(
      355,
    );
    expect(emittedIndices[emittedIndices.length - 1]).toBeLessThan(365);
    for (let i = 1; i < emittedIndices.length; i += 1) {
      expect(emittedIndices[i]).toBeGreaterThanOrEqual(emittedIndices[i - 1]);
    }
  });

  it("retains the first post-zero samples and trims queued pre-zero worklet PCM", async () => {
    vi.stubGlobal(
      "MediaStream",
      class MockMediaStream2 {
        constructor(public tracks: MediaStreamTrack[]) {}
        getAudioTracks() {
          return this.tracks;
        }
        getTracks() {
          return this.tracks;
        }
      },
    );
    const mockTrack = {
      readyState: "live",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaStreamTrack;
    const mockGain = { gain: { value: 0 }, connect: vi.fn() };
    const port = {
      onmessage: null as
        | ((event: {
            data: { samples: Float32Array; firstFrame: number };
          }) => void)
        | null,
    };
    vi.stubGlobal(
      "AudioWorkletNode",
      class FakeStandbyWorklet {
        port = port;
        connect = vi.fn();
        disconnect = vi.fn();
      },
    );
    vi.stubGlobal(
      "URL",
      class StandbyURL extends URL {
        static createObjectURL = () => "blob:standby";
        static revokeObjectURL = () => undefined;
      },
    );
    vi.stubGlobal(
      "AudioContext",
      class StandbyAudioCtx2 {
        state = "running";
        sampleRate = 16_000;
        currentTime = 1;
        audioWorklet = { addModule: vi.fn(async () => undefined) };
        destination = {};
        createMediaStreamSource = () => ({
          connect: vi.fn(),
          disconnect: vi.fn(),
        });
        createGain = () => mockGain;
        resume = vi.fn(async () => undefined);
        close = vi.fn(async () => undefined);
      },
    );
    vi.stubGlobal(
      "WebSocket",
      class StandbyWs2 {
        static OPEN = 1;
        static CONNECTING = 0;
        readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: ((e: { data: string }) => void) | null = null;
        onerror: (() => void) | null = null;
        onclose: (() => void) | null = null;
        send() {}
        close() {}
      },
    );

    const rec = new LocalSegmentSpeechRecognition(
      { transcribe: vi.fn() } as unknown as SpeechService,
      () => ({ sessionId: "s-preroll", pageId: "p-preroll" }),
      async () => ({ wsUrl: "wss://api.test/voice/stt-stream", token: "tok" }),
    );
    await rec.armStandby(mockTrack);

    const internal = rec as unknown as {
      noiseFloor: number;
      inSpeech: boolean;
      speechChunks: Float32Array[];
      speechSamples: number;
    };
    const feed = (firstFrame: number, samples: Float32Array) =>
      port.onmessage?.({ data: { firstFrame, samples } });

    // Quiet baseline (~0.002) establishes low noiseFloor
    feed(14_000, new Float32Array(320).fill(0.002));
    const quietFloor = internal.noiseFloor;
    expect(quietFloor).toBeLessThan(0.006);

    // 4 voiced 20ms frames at 0.08 RMS during countdown end must NOT inflate noiseFloor
    for (let frame = 14_320; frame < 15_600; frame += 320) {
      feed(frame, new Float32Array(320).fill(0.08));
    }
    expect(internal.noiseFloor).toBe(quietFloor);
    expect(internal.inSpeech).toBe(false);

    // Pre-zero room or teacher audio is never scored. Capture the first frame at zero.
    rec.start(mockTrack);
    expect(await rec.whenAudioGraphReady(0)).toBe(true);
    expect(internal.inSpeech).toBe(false);
    expect(internal.speechSamples).toBe(0);
    feed(15_520, new Float32Array(320).fill(0.08));
    expect(internal.inSpeech).toBe(false);
    const crossingZero = new Float32Array(320).fill(0.08);
    crossingZero.fill(0.04, 160);
    feed(15_840, crossingZero);
    expect(internal.inSpeech).toBe(true);
    expect(internal.speechChunks).toHaveLength(1);
    expect(internal.speechSamples).toBe(160);
    expect(internal.speechChunks[0]).toEqual(new Float32Array(160).fill(0.04));
    rec.abort();
  });
});
