import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ServiceError } from "@/lib/api/service-error";
import type { SpeechService } from "@/lib/api/speech-service";
import type { VoiceStudioService } from "@/lib/api/voice-studio-service";
import {
  acquireUnlockedAudioElement,
  getWarmAudioContext,
  resetAndroidAudioUnlockForTest,
  unlockAudioNow,
} from "@/lib/reading/android-audio-unlock";
import {
  isTechnicalSttUnavailabilityError,
  LocalSegmentSpeechRecognition,
  resetLocalSttEmergencyStateForTests,
  shouldPreferAndroidNativeStt,
} from "@/lib/reading/local-segment-speech-recognition";
import {
  AndroidNativeSpeechRecognition,
  getAndroidSpeechCapabilities,
  isAndroidNativeSpeechAvailable,
  openAndroidTtsInstallSettings,
  resetAndroidNativeSpeechBridgeForTests,
  speakWithAndroidNativeTts,
  stopAndroidNativeTts,
  type ViReadNativeSpeechPort,
} from "@/lib/reading/native-speech-bridge";
import {
  resetVoiceLockAndPolicyForTests,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";
import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
import { resetSpeechPreferencesCache } from "@/lib/reading/speech-preferences";
import { TtsPlayback } from "@/lib/reading/tts-playback";
import {
  getVoiceEngineStatus,
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
} from "@/lib/reading/voice-engine-status";

class FakeAndroidSpeechPort implements ViReadNativeSpeechPort {
  sent: Array<Record<string, unknown>> = [];
  onmessage: ((event: { data?: unknown }) => void) | null = null;
  postMessage = vi.fn((raw: string) => {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  });
  emit(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

function installAndroidPort(port: FakeAndroidSpeechPort | undefined) {
  const win = window as unknown as {
    ViReadNativeSpeech?: ViReadNativeSpeechPort;
  };
  if (port) {
    win.ViReadNativeSpeech = port;
  } else {
    delete win.ViReadNativeSpeech;
  }
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetAndroidNativeSpeechBridgeForTests();
  resetAndroidAudioUnlockForTest();
  resetVoiceLockAndPolicyForTests();
  resetSpeechPreferencesCache();
  resetVoiceEngineStatus();
  resetLocalSttEmergencyStateForTests();
  installAndroidPort(undefined);
});

afterEach(() => {
  resetAndroidNativeSpeechBridgeForTests();
  resetAndroidAudioUnlockForTest();
  installAndroidPort(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Android Native Speech Bridge Client (window.ViReadNativeSpeech)", () => {
  it.each([true, false])(
    "device-only never starts a native recognizer that can downgrade on Android, on-device flag %s",
    async (onDeviceSttAvailable) => {
      const port = new FakeAndroidSpeechPort();
      installAndroidPort(port);
      const ready = getAndroidSpeechCapabilities();
      port.emit({
        type: "capabilities",
        requestId: port.sent[0].requestId,
        sttAvailable: true,
        onDeviceSttAvailable,
        ttsAvailable: true,
        viVoicesCount: 2,
        platform: "android-webview",
      });
      await ready;
      const recognition = new AndroidNativeSpeechRecognition();
      const error = vi.fn();
      recognition.onerror = error;
      recognition.start();
      await Promise.resolve();
      expect.soft(shouldPreferAndroidNativeStt()).toBe(false);
      expect(port.sent.some((m) => m.action === "startStt")).toBe(false);
      expect(error).toHaveBeenCalledWith({ error: "stt-unavailable" });
    },
  );

  it("device-only cancels the running Android STT session and ignores late transcripts", () => {
    allowFixtureSpeechUpload();
    const port = new FakeAndroidSpeechPort();
    installAndroidPort(port);
    const rec = new AndroidNativeSpeechRecognition();
    rec.onresult = vi.fn();
    rec.start();
    const requestId = port.sent.find((x) => x.action === "startStt")?.requestId;
    expect(requestId).toBeTruthy();
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleSttFallback: false,
    });
    expect(port.sent.at(-1)).toMatchObject({ action: "cancelStt", requestId });
    port.emit({ type: "stt_final", requestId, transcript: "giấy" });
    expect(rec.onresult).not.toHaveBeenCalled();
  });

  it("reports availability and resolves capabilities & install settings", async () => {
    expect(isAndroidNativeSpeechAvailable()).toBe(false);
    const port = new FakeAndroidSpeechPort();
    installAndroidPort(port);
    expect(isAndroidNativeSpeechAvailable()).toBe(true);

    const capPromise = getAndroidSpeechCapabilities();
    expect(port.sent[0]).toMatchObject({ action: "getCapabilities" });
    const reqId = String(port.sent[0].requestId);
    port.emit({
      type: "capabilities",
      requestId: reqId,
      ttsAvailable: true,
      viVoicesCount: 2,
      sttAvailable: true,
      onDeviceSttAvailable: true,
      platform: "android-webview",
    });

    await expect(capPromise).resolves.toEqual({
      ttsAvailable: true,
      viVoicesCount: 2,
      sttAvailable: true,
      onDeviceSttAvailable: true,
      platform: "android-webview",
    });

    const settingsPromise = openAndroidTtsInstallSettings();
    const settingsReqId = String(port.sent[1].requestId);
    expect(port.sent[1]).toMatchObject({ action: "openTtsInstallSettings" });
    port.emit({ type: "tts_settings_opened", requestId: settingsReqId });
    await expect(settingsPromise).resolves.toBe(true);
  });

  it("bridges Android native TTS with clamped rate, tts_range word sync, and abort stopSpeak", async () => {
    const port = new FakeAndroidSpeechPort();
    installAndroidPort(port);

    const onStart = vi.fn();
    const ranges: Array<[number, number]> = [];
    const speakPromise = speakWithAndroidNativeTts("Mèo con đi học", {
      rate: 2.0,
      pitch: 1.0,
      volume: 0.65,
      onStart,
      onRangeStart: (s, e) => ranges.push([s, e]),
    });

    expect(port.sent[0]).toMatchObject({
      action: "speak",
      text: "Mèo con đi học",
      rate: 1.4,
      pitch: 1.0,
      volume: 0.65,
    });
    const reqId = String(port.sent[0].requestId);
    port.emit({ type: "tts_start", requestId: reqId });
    port.emit({ type: "tts_range", requestId: reqId, start: 0, end: 3 });
    port.emit({ type: "tts_range", requestId: reqId, start: 4, end: 7 });
    port.emit({ type: "tts_done", requestId: reqId });

    await speakPromise;
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(ranges).toEqual([
      [0, 3],
      [4, 7],
    ]);

    const controller = new AbortController();
    const abortedSpeak = speakWithAndroidNativeTts("Xin chào", {
      signal: controller.signal,
    });
    controller.abort();
    await expect(abortedSpeak).rejects.toMatchObject({ name: "AbortError" });
    expect(port.sent.some((m) => m.action === "stopSpeak")).toBe(true);
    stopAndroidNativeTts();
    expect(port.sent.at(-1)?.action).toBe("stopSpeak");
  });

  it("bridges AndroidNativeSpeechRecognition with onsetAt normalization, rmsDb, partial & final alternatives", () => {
    allowFixtureSpeechUpload();
    const port = new FakeAndroidSpeechPort();
    installAndroidPort(port);

    const rec = new AndroidNativeSpeechRecognition();
    const partials: string[] = [];
    const finals: Array<{
      transcript: string;
      alternatives: string[];
      onsetAt: number | null | undefined;
    }> = [];
    const errors: string[] = [];
    const onEnd = vi.fn();

    rec.onresult = (event) => {
      const item = event.results[event.resultIndex];
      if (!item.isFinal) {
        partials.push(item[0].transcript);
      } else {
        const alts: string[] = [];
        for (let i = 0; i < item.length; i += 1) {
          alts.push(item[i].transcript);
        }
        finals.push({
          transcript: item[0].transcript,
          alternatives: alts,
          onsetAt: item.onsetAt,
        });
      }
    };
    rec.onerror = (e) => errors.push(String(e.error));
    rec.onend = onEnd;

    rec.start();
    const startReq = port.sent[0];
    expect(startReq).toMatchObject({
      action: "startStt",
      lang: "vi-VN",
      partialResults: true,
    });
    const reqId = String(startReq.requestId);

    port.emit({ type: "stt_ready", requestId: reqId });
    const epochOnset = Date.now() - 120;
    port.emit({ type: "stt_onset", requestId: reqId, onsetAt: epochOnset });
    port.emit({ type: "stt_rms", requestId: reqId, rmsDb: 7.5 });
    port.emit({ type: "stt_partial", requestId: reqId, transcript: "hoa" });
    port.emit({
      type: "stt_final",
      requestId: reqId,
      transcript: "hoa thơm",
      alternatives: ["hoa thơm", "hoa thôm"],
      onsetAt: epochOnset,
    });
    port.emit({ type: "stt_end", requestId: reqId });

    expect(rec.rmsDb).toBe(7.5);
    expect(typeof rec.onsetAt).toBe("number");
    // Epoch timestamp must be converted to monotonic performance.now() scale (<< 1e12).
    expect(rec.onsetAt!).toBeLessThan(1_000_000_000_000);
    expect(partials).toEqual(["hoa"]);
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({
      transcript: "hoa thơm",
      alternatives: ["hoa thơm", "hoa thôm"],
    });
    expect(finals[0].onsetAt).toBe(rec.onsetAt);
    expect(errors).toEqual([]);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("parses hasMaleViVoice/hasFemaleViVoice in capabilities and invokes onready on stt_ready", async () => {
    allowFixtureSpeechUpload();
    const port = new FakeAndroidSpeechPort();
    installAndroidPort(port);

    const capPromise = getAndroidSpeechCapabilities();
    const reqId = String(port.sent[0].requestId);
    port.emit({
      type: "capabilities",
      requestId: reqId,
      ttsAvailable: true,
      viVoicesCount: 2,
      hasMaleViVoice: true,
      hasFemaleViVoice: true,
      sttAvailable: true,
      onDeviceSttAvailable: true,
      platform: "android-webview",
    });

    await expect(capPromise).resolves.toEqual({
      ttsAvailable: true,
      viVoicesCount: 2,
      hasMaleViVoice: true,
      hasFemaleViVoice: true,
      sttAvailable: true,
      onDeviceSttAvailable: true,
      platform: "android-webview",
    });

    const rec = new AndroidNativeSpeechRecognition();
    const onReady = vi.fn();
    rec.onready = onReady;
    expect(rec.ready).toBe(false);

    rec.start();
    const sttReqId = String(port.sent[1].requestId);
    port.emit({ type: "stt_ready", requestId: sttReqId });
    expect(rec.ready).toBe(true);
    expect(onReady).toHaveBeenCalledTimes(1);

    rec.abort();
    expect(rec.ready).toBe(false);
  });

  it("keeps a persistent warm AudioContext and prevents silent unlock probe cleanup from interrupting active playback", async () => {
    const closeSpy = vi.fn(async () => undefined);
    const resumeSpy = vi.fn(async function (this: { state: string }) {
      this.state = "running";
    });
    class FakeAudioContext {
      state = "suspended";
      resume = resumeSpy;
      close = closeSpy;
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);

    let resolveProbePlay!: () => void;
    const pauseSpy = vi.fn();
    const origCreateElement = document.createElement.bind(document);
    let createdAudio: HTMLAudioElement | null = null;
    vi.spyOn(document, "createElement").mockImplementation(((
      tagName: string,
    ) => {
      const el = origCreateElement(tagName);
      if (tagName.toLowerCase() === "audio") {
        const audioEl = el as HTMLAudioElement;
        createdAudio = audioEl;
        audioEl.pause = pauseSpy;
        audioEl.play = vi.fn(
          () =>
            new Promise<void>((resolve) => {
              resolveProbePlay = resolve;
            }),
        );
      }
      return el;
    }) as typeof document.createElement);

    unlockAudioNow();

    const warmCtx = getWarmAudioContext();
    expect(warmCtx).toBeInstanceOf(FakeAudioContext);
    expect(resumeSpy).toHaveBeenCalled();
    expect(closeSpy).not.toHaveBeenCalled();

    // Acquire sharedAudioElement BEFORE silent probe resolves (simulating immediate tap -> TTS)
    const borrowed = acquireUnlockedAudioElement();
    expect(borrowed).not.toBeNull();
    borrowed!.audio.src = "blob:real-tts-audio";
    borrowed!.audio.muted = false;

    // Resolving the earlier silent probe must NOT pause or blank the active playback!
    resolveProbePlay();
    await new Promise((r) => setTimeout(r, 0));
    expect(pauseSpy).not.toHaveBeenCalled();
    expect(createdAudio).not.toBeNull();
    expect(borrowed!.audio.src).toContain("blob:real-tts-audio");

    borrowed!.release();
  });
});

describe("Deterministic 0-VND TTS & STT Routing", () => {
  it("routes TTS Tier 1 (precomputed verified-catalog MP3 in Cache Storage) with 0 backend calls and 0 repeat fetches", async () => {
    const cacheStore = new Map<string, Response>();
    vi.stubGlobal("caches", {
      open: vi.fn(async () => ({
        match: vi.fn(async (url: string) => cacheStore.get(url)?.clone()),
        put: vi.fn(async (url: string, res: Response) => {
          cacheStore.set(url, res);
        }),
      })),
    });

    const fetchMock = vi.fn(
      async () =>
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    class InstantAudio {
      duration = 1.2;
      currentTime = 0;
      defaultPlaybackRate = 1;
      playbackRate = 1;
      preservesPitch = true;
      volume = 1;
      paused = false;
      ended = false;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      ontimeupdate: (() => void) | null = null;
      onloadedmetadata: (() => void) | null = null;
      play = vi.fn(async () => {
        queueMicrotask(() => {
          this.ended = true;
          this.onended?.();
        });
      });
      pause = vi.fn();
    }
    vi.stubGlobal("Audio", InstantAudio);
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:catalog-mp3"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });

    const speech = {
      synthesize: vi.fn(),
      transcribe: vi.fn(),
    } as unknown as SpeechService;
    const studio = {
      synthesizeTimed: vi.fn(),
      listVoices: vi.fn(),
    } as unknown as VoiceStudioService;

    const player = new TtsPlayback(speech, studio);
    const publicCatalogUrl =
      "https://cdn.example.test/storage/v1/object/public/viread-catalog-tts/truc_ly/1.0/abc123.mp3";

    await player.play("Hoa thơm ngát.", {
      precomputedAudioUrl: publicCatalogUrl,
    });
    await player.play("Hoa thơm ngát.", {
      precomputedAudioUrl: publicCatalogUrl,
    });

    expect(speech.synthesize).not.toHaveBeenCalled();
    // Second play served strictly from Cache Storage (0 bytes egress).
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getVoiceEngineStatus().tts.tier).toBe("catalog_cache");
  });

  it("routes TTS Tier 3 (Android Native TTS with tts_range highlighting) immediately when cached /voice/status reports local & Google down", async () => {
    const port = new FakeAndroidSpeechPort();
    installAndroidPort(port);

    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: { available: false, stt_ready: false, tts_ready: false },
      google: {
        stt_configured: false,
        tts_configured: false,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    });

    const speech = {
      synthesize: vi.fn(),
      transcribe: vi.fn(),
    } as unknown as SpeechService;
    const studio = {
      synthesizeTimed: vi.fn(),
      listVoices: vi.fn(),
    } as unknown as VoiceStudioService;

    const player = new TtsPlayback(speech, studio);
    const highlighted: number[] = [];

    const playPromise = player.playWithWordTimings(["Hoa", "thơm", "ngát"], {
      text: "Hoa thơm ngát",
      onWordChange: (idx) => highlighted.push(idx),
    });

    // Wait for async waitIfPaused microtasks before speak command dispatch
    await new Promise((r) => setTimeout(r, 0));
    expect(port.sent[0]).toMatchObject({
      action: "speak",
      text: "Hoa thơm ngát",
    });
    const reqId = String(port.sent[0].requestId);
    port.emit({ type: "tts_start", requestId: reqId });
    port.emit({ type: "tts_range", requestId: reqId, start: 4, end: 8 });
    port.emit({ type: "tts_range", requestId: reqId, start: 9, end: 13 });
    port.emit({ type: "tts_done", requestId: reqId });

    await playPromise;

    expect(studio.synthesizeTimed).not.toHaveBeenCalled();
    expect(speech.synthesize).not.toHaveBeenCalled();
    expect(highlighted).toEqual([0, 1, 2]);
    expect(getVoiceEngineStatus().tts.tier).toBe("android_native");
  });

  it("handles LOCAL_VOICE_UNCONFIGURED by releasing WebView mic and failing over immediately to Android Native STT", async () => {
    allowFixtureSpeechUpload();
    const port = new FakeAndroidSpeechPort();
    installAndroidPort(port);

    expect(
      isTechnicalSttUnavailabilityError(
        new ServiceError({
          code: "STT_TEMPORARILY_UNAVAILABLE",
          status: 503,
          request_id: "test-req-1",
          retryable: true,
          message: "LOCAL_VOICE_UNCONFIGURED",
        }),
      ),
    ).toBe(true);

    const onBeforeExternalMicStart = vi.fn();
    const transcribe = vi.fn().mockRejectedValue(
      new ServiceError({
        code: "STT_TEMPORARILY_UNAVAILABLE",
        status: 503,
        request_id: "test-req-2",
        message: "LOCAL_VOICE_UNCONFIGURED",
        retryable: true,
      }),
    );

    const rec = new LocalSegmentSpeechRecognition(
      { transcribe } as unknown as SpeechService,
      undefined,
      undefined,
      onBeforeExternalMicStart,
    );
    const results: string[] = [];
    rec.onresult = (ev) => {
      const item = ev.results[ev.resultIndex];
      if (item.isFinal) results.push(item[0].transcript);
    };

    const internal = rec as unknown as {
      active: boolean;
      consumeSamples16k: (chunk: Float32Array) => void;
    };
    internal.active = true;

    const voiced = new Float32Array(640).fill(0.05);
    const silent = new Float32Array(640).fill(0);
    for (let i = 0; i < 8; i += 1) internal.consumeSamples16k(voiced);
    for (let i = 0; i < 18; i += 1) internal.consumeSamples16k(silent);

    await new Promise((r) => setTimeout(r, 30));

    // Must release parallel MediaRecorder BEFORE Android native SpeechRecognizer starts!
    expect(onBeforeExternalMicStart).toHaveBeenCalledTimes(1);
    const startSttCmd = port.sent.find((m) => m.action === "startStt");
    expect(startSttCmd).toBeTruthy();

    port.emit({
      type: "stt_final",
      requestId: String(startSttCmd?.requestId),
      transcript: "hoa thơm",
      onsetAt: Date.now() - 50,
    });
    expect(results).toEqual(["hoa thơm"]);
    expect(getVoiceEngineStatus().stt.tier).toBe("android_native");
    expect(shouldPreferAndroidNativeStt()).toBe(true);

    rec.abort();
  });
});
