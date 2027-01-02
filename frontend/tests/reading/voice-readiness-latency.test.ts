import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as auth from "@/lib/api/browser-auth";
import { resetApiReadCacheForActorSwitch } from "@/lib/api/read-cache";
import * as speech from "@/lib/api/speech-service";
import * as stt from "@/lib/reading/browser-wasm-stt";
import * as tts from "@/lib/reading/browser-wasm-tts";
import * as native from "@/lib/reading/native-speech-bridge";
import {
  applyGlobalTeacherVoiceSelection,
  resetVoiceLockAndPolicyForTests,
} from "@/lib/reading/session-voice-lock";
import { resetSpeechPreferencesCache } from "@/lib/reading/speech-preferences";
import * as status from "@/lib/reading/voice-engine-status";
import {
  awaitSttReadyBeforeListening,
  awaitVoiceEnginesReadyBeforeListening,
  getVoicePreloadState,
  preloadReadingVoiceEngines,
  resetVoicePreloaderForTests,
  tryTranscribeWithWarmWasm,
} from "@/lib/reading/voice-preloader";

const healthy = {
  default_mode: "local_only",
  default_voice_id: "local_north_truc_ly",
  local: {
    configured: true,
    available: true,
    stt_ready: true,
    tts_ready: true,
  },
  google: {
    stt_configured: false,
    tts_configured: false,
    stt_cooldown: false,
    tts_cooldown: false,
  },
} satisfies status.VoiceEngineHealthSnapshot;

function hostedBrowser() {
  vi.stubGlobal(
    "window",
    new Proxy(window, {
      get(target, prop) {
        if (prop === "location") return new URL("https://viread.example/");
        if (prop === "innerWidth") return 1440;
        return Reflect.get(target, prop, target);
      },
    }),
  );
}

function delayed<T>(value: T, delay: number): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), delay));
}

describe("time from tapping the microphone to voice readiness", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.sessionStorage.clear();
    window.localStorage.clear();
    resetVoicePreloaderForTests();
    resetVoiceLockAndPolicyForTests();
    resetSpeechPreferencesCache();
    status.resetVoiceEngineStatus();
    vi.spyOn(auth, "getBrowserAccessToken").mockResolvedValue("isolated-test");
    vi.spyOn(status, "fetchVoiceEngineHealth").mockResolvedValue(healthy);
    vi.spyOn(stt, "detectBrowserWasmSttSupport").mockReturnValue({
      ...stt.detectBrowserWasmSttSupport(),
      supported: true,
    });
    vi.spyOn(tts, "detectBrowserWasmTtsSupport").mockReturnValue({
      ...tts.detectBrowserWasmTtsSupport(),
      supported: true,
    });
    vi.spyOn(stt.getBrowserWasmSttClient(), "isReady").mockReturnValue(false);
    vi.spyOn(stt.getBrowserWasmSttClient(), "init").mockResolvedValue(
      undefined,
    );
    vi.spyOn(
      tts.getBrowserWasmTtsClient(),
      "warmPhonicsUnits",
    ).mockResolvedValue(undefined);
    vi.spyOn(tts.getBrowserWasmTtsClient(), "init").mockResolvedValue(
      undefined,
    );
    vi.spyOn(native, "isAndroidNativeSpeechAvailable").mockReturnValue(false);
  });

  afterEach(() => {
    resetVoicePreloaderForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps countdown and mic readiness local to the injected browser speech fixture", async () => {
    vi.stubGlobal("SpeechRecognition", class MockSpeechRecognition {});
    status.setCachedVoiceEngineHealth(healthy);
    const client = stt.getBrowserWasmSttClient();
    await preloadReadingVoiceEngines({ warmTts: false });
    expect(client.init).not.toHaveBeenCalled();
    expect(await awaitSttReadyBeforeListening(0)).toBe(true);
    expect((await awaitVoiceEnginesReadyBeforeListening(0)).sttReady).toBe(
      true,
    );
    expect(client.init).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "device-only warms the browser decoder despite a healthy remote worker, Android %s",
    async (android) => {
      vi.mocked(native.isAndroidNativeSpeechAvailable).mockReturnValue(android);
      vi.spyOn(native, "getAndroidSpeechCapabilities").mockResolvedValue(null);
      status.setCachedVoiceEngineHealth(healthy);
      const client = stt.getBrowserWasmSttClient();
      vi.mocked(client.init).mockImplementation(async () => {
        vi.mocked(client.isReady).mockReturnValue(true);
      });
      await preloadReadingVoiceEngines({ warmTts: false });
      expect(client.init).toHaveBeenCalledOnce();
      expect(getVoicePreloadState()).toMatchObject({
        sttEngineLabel: "Offline (WASM)",
        sttStatus: "ready",
      });
      expect(await awaitSttReadyBeforeListening()).toBe(true);
      expect(status.getVoiceEngineStatus().stt).toMatchObject({
        fallbackUsed: false,
        tier: "browser_wasm",
      });
    },
  );

  it("device-only refuses to count a healthy external worker as an available microphone when WASM cannot run", async () => {
    vi.mocked(stt.detectBrowserWasmSttSupport).mockReturnValue({
      ...stt.detectBrowserWasmSttSupport(),
      supported: false,
    });
    status.setCachedVoiceEngineHealth(healthy);
    await preloadReadingVoiceEngines({ warmTts: false });
    expect(getVoicePreloadState().sttStatus).toBe("degraded");
    expect(await awaitSttReadyBeforeListening()).toBe(false);
  });

  it("device-only recognizes a short word in the WebView even if native Android could fall back to a network recognizer", async () => {
    vi.mocked(native.isAndroidNativeSpeechAvailable).mockReturnValue(true);
    status.setCachedVoiceEngineHealth(healthy);
    const client = stt.getBrowserWasmSttClient();
    const decode = vi
      .spyOn(client, "transcribeBlob")
      .mockResolvedValue({ text: "giấy" } as Awaited<
        ReturnType<typeof client.transcribeBlob>
      >);
    const take = new Blob(["synthetic"]);
    const local = await tryTranscribeWithWarmWasm(take);
    expect(local).toEqual({ text: "giấy", handled: true });
    expect(decode).toHaveBeenCalledWith(
      take,
      expect.objectContaining({ initTimeoutMs: 20000 }),
    );
    expect(status.getVoiceEngineStatus().stt.fallbackUsed).toBe(false);
  });

  it("does not hold an already ready recognizer behind a slow status response", async () => {
    vi.mocked(status.fetchVoiceEngineHealth).mockImplementation(() =>
      delayed(healthy, 3500),
    );
    vi.mocked(stt.getBrowserWasmSttClient().isReady).mockReturnValue(true);
    const start = Date.now();
    const result = awaitSttReadyBeforeListening(1500).then((ready) => ({
      ready,
      ms: Date.now() - start,
    }));
    await vi.advanceTimersByTimeAsync(3500);
    expect(await result).toEqual({ ready: true, ms: 0 });
    expect(stt.getBrowserWasmSttClient().init).not.toHaveBeenCalled();
  });

  it("unblocks on a running recognizer instead of waiting for a stalled status request", async () => {
    hostedBrowser();
    vi.mocked(status.fetchVoiceEngineHealth).mockImplementation(() =>
      delayed(healthy, 3500),
    );
    const client = stt.getBrowserWasmSttClient();
    vi.mocked(client.init).mockImplementation(async () => {
      await delayed(null, 90);
      vi.mocked(client.isReady).mockReturnValue(true);
    });
    const preload = preloadReadingVoiceEngines({ warmTts: false });
    const start = Date.now();
    const result = awaitSttReadyBeforeListening(1500).then((ready) => ({
      ready,
      ms: Date.now() - start,
    }));
    await vi.advanceTimersByTimeAsync(3500);
    await preload;
    expect(await result).toEqual({ ready: true, ms: 90 });
    expect(client.init).toHaveBeenCalledTimes(1);
  });

  it("keeps the shared Android probe alive without holding the microphone for its full 8.5 s deadline", async () => {
    allowFixtureSpeechUpload();
    vi.mocked(native.isAndroidNativeSpeechAvailable).mockReturnValue(true);
    const lateProbe = delayed(null, 8500);
    vi.spyOn(native, "getAndroidSpeechCapabilities").mockReturnValue(lateProbe);
    const start = Date.now();
    const mic = awaitSttReadyBeforeListening(1500).then(
      () => Date.now() - start,
    );
    const both = awaitVoiceEnginesReadyBeforeListening(2800).then(
      () => Date.now() - start,
    );
    await vi.advanceTimersByTimeAsync(8500);
    expect(await Promise.all([mic, both])).toEqual([1500, 2800]);
    expect(stt.getBrowserWasmSttClient().init).not.toHaveBeenCalled();
  });

  it("avoids speculative downloads when the server recognizes speech and only one teacher is selected", async () => {
    allowFixtureSpeechUpload();
    hostedBrowser();
    status.setCachedVoiceEngineHealth(healthy);
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_truc_ly",
      gender: "female",
      region: "north",
      speed: 1,
    });
    const client = tts.getBrowserWasmTtsClient();
    const ready = new Set<string>();
    vi.spyOn(client, "isReady").mockImplementation((gender) =>
      ready.has(gender ?? "female"),
    );
    vi.mocked(client.init).mockImplementation(async (options) => {
      ready.add(options?.gender ?? "female");
    });
    await preloadReadingVoiceEngines();
    await vi.advanceTimersByTimeAsync(5000);
    expect({
      recognitionLoads: vi.mocked(stt.getBrowserWasmSttClient().init).mock.calls
        .length,
      voices: [...ready],
    }).toEqual({ recognitionLoads: 0, voices: ["female"] });

    applyGlobalTeacherVoiceSelection({
      voiceId: "local_central_quang_son",
      gender: "male",
      region: "central",
      speed: 1,
    });
    await preloadReadingVoiceEngines();
    expect([...ready]).toEqual(["female", "male"]);
  });

  it("does not serialize the first spoken cue behind an independent 4 s model load", async () => {
    const mixed = { ...healthy, local: { ...healthy.local, stt_ready: false } };
    status.setCachedVoiceEngineHealth(mixed);
    vi.mocked(status.fetchVoiceEngineHealth).mockResolvedValue(mixed);
    const client = stt.getBrowserWasmSttClient();
    vi.mocked(client.init).mockImplementation(async () => {
      await delayed(null, 4000);
      vi.mocked(client.isReady).mockReturnValue(true);
    });
    const start = Date.now();
    const cues: number[] = [];
    const service = speech.createSpeechService();
    vi.spyOn(service, "synthesize").mockImplementation(async () => {
      cues.push(Date.now() - start);
      return new Blob(["voice"]);
    });
    vi.spyOn(speech, "createSpeechService").mockReturnValue(service);
    const preload = preloadReadingVoiceEngines();
    await vi.advanceTimersByTimeAsync(4000);
    await preload;
    expect(cues).toEqual([0]);
  });

  it("honors a new teacher while the recognizer is still loading", async () => {
    hostedBrowser();
    const mixed = { ...healthy, local: { ...healthy.local, stt_ready: false } };
    status.setCachedVoiceEngineHealth(mixed);
    vi.mocked(status.fetchVoiceEngineHealth).mockResolvedValue(mixed);
    vi.mocked(stt.getBrowserWasmSttClient().init).mockImplementation(() =>
      delayed(undefined, 4000),
    );
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_truc_ly",
      gender: "female",
      region: "north",
      speed: 1,
    });
    const client = tts.getBrowserWasmTtsClient();
    const ready = new Set<string>();
    vi.spyOn(client, "isReady").mockImplementation((gender) =>
      ready.has(gender ?? "female"),
    );
    vi.mocked(client.init).mockImplementation(async (options) => {
      ready.add(options?.gender ?? "female");
    });
    const opening = preloadReadingVoiceEngines();
    await vi.advanceTimersByTimeAsync(25);
    expect([...ready]).toEqual(["female"]);
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_central_quang_son",
      gender: "male",
      region: "central",
      speed: 1,
    });
    const switching = preloadReadingVoiceEngines({ warmWasmStt: false });
    await vi.advanceTimersByTimeAsync(25);
    expect([...ready]).toEqual(["female", "male"]);
    await vi.advanceTimersByTimeAsync(4000);
    await Promise.all([opening, switching]);
    expect(stt.getBrowserWasmSttClient().init).toHaveBeenCalledOnce();
  });

  it("still falls back if the refreshed worker is unavailable", async () => {
    allowFixtureSpeechUpload();
    hostedBrowser();
    status.setCachedVoiceEngineHealth(healthy);
    vi.mocked(status.fetchVoiceEngineHealth).mockResolvedValue({
      ...healthy,
      local: { ...healthy.local, available: false, stt_ready: false },
    });
    await preloadReadingVoiceEngines({ warmTts: false });
    expect(stt.getBrowserWasmSttClient().init).toHaveBeenCalledOnce();
  });

  it("keeps waiting for a healthy worker when an in-progress model fails", async () => {
    allowFixtureSpeechUpload();
    hostedBrowser();
    vi.mocked(status.fetchVoiceEngineHealth).mockImplementation(() =>
      delayed(healthy, 250),
    );
    vi.mocked(stt.getBrowserWasmSttClient().init).mockImplementation(
      async () => {
        await delayed(null, 50);
        throw new Error("Offline model unavailable");
      },
    );
    const preload = preloadReadingVoiceEngines({ warmTts: false });
    const start = Date.now();
    const result = awaitSttReadyBeforeListening(1500).then((ready) => ({
      ready,
      ms: Date.now() - start,
    }));
    await vi.advanceTimersByTimeAsync(250);
    await preload;
    expect(await result).toEqual({ ready: true, ms: 250 });
  });

  it("shares a pending introduction across repeated taps instead of aborting the only request", async () => {
    status.setCachedVoiceEngineHealth(healthy);
    const service = speech.createSpeechService();
    const synthesize = vi
      .spyOn(service, "synthesize")
      .mockImplementation(() => delayed(new Blob(["voice"]), 500));
    vi.spyOn(speech, "createSpeechService").mockReturnValue(service);
    await preloadReadingVoiceEngines();
    const opening = preloadReadingVoiceEngines({
      bookId: "book",
      pageId: "page",
    });
    const preparing = preloadReadingVoiceEngines({
      bookId: "book",
      pageId: "page",
    });
    await vi.advanceTimersByTimeAsync(500);
    await Promise.all([opening, preparing]);
    expect(synthesize).toHaveBeenCalledOnce();
    expect(synthesize.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  });

  it("warms only a neutral prompt while the current book is private", async () => {
    vi.mocked(status.fetchVoiceEngineHealth).mockResolvedValue(healthy);
    const service = speech.createSpeechService();
    const synthesize = vi
      .spyOn(service, "synthesize")
      .mockResolvedValue(new Blob(["voice"]));
    vi.spyOn(speech, "createSpeechService").mockReturnValue(service);
    const opening = preloadReadingVoiceEngines({
      bookId: "private",
      pageId: "page-a",
      pageRevisionId: "version-a",
      isPrivateBook: true,
      previewWords: ["Bé", "Mây"],
    });
    await vi.advanceTimersByTimeAsync(500);
    await opening;
    expect(synthesize.mock.calls.map(([text]) => text)).toEqual([
      "Đến lượt con đọc nhé.",
    ]);
  });

  it("never reuses private preview text after switching to a different book mid-probe", async () => {
    vi.mocked(status.fetchVoiceEngineHealth).mockImplementation(() =>
      delayed(healthy, 500),
    );
    const service = speech.createSpeechService();
    const synthesize = vi
      .spyOn(service, "synthesize")
      .mockResolvedValue(new Blob(["voice"]));
    vi.spyOn(speech, "createSpeechService").mockReturnValue(service);
    const first = preloadReadingVoiceEngines({
      bookId: "private",
      pageId: "page-a",
      isPrivateBook: true,
      previewWords: ["Bé"],
    });
    const next = preloadReadingVoiceEngines({
      bookId: "catalog",
      pageId: "page-b",
      isPrivateBook: false,
    });
    await vi.advanceTimersByTimeAsync(500);
    await Promise.all([first, next]);
    expect(synthesize.mock.calls.map(([text]) => text)).toEqual([
      "Đến lượt con đọc nhé.",
    ]);
  });

  it("drops pending samples if the account changed during the health probe", async () => {
    vi.mocked(status.fetchVoiceEngineHealth).mockImplementation(() =>
      delayed(healthy, 500),
    );
    const service = speech.createSpeechService();
    const synthesize = vi
      .spyOn(service, "synthesize")
      .mockResolvedValue(new Blob(["voice"]));
    vi.spyOn(speech, "createSpeechService").mockReturnValue(service);
    const pending = preloadReadingVoiceEngines({
      bookId: "private",
      pageId: "page-a",
      isPrivateBook: true,
      previewWords: ["Bé"],
    });
    resetApiReadCacheForActorSwitch();
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(synthesize).not.toHaveBeenCalled();
  });
});
