import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useSpeechPlayer } from "@/hooks/use-speech-player";
import { ServiceError } from "@/lib/api/service-error";
import * as wasm from "@/lib/reading/browser-wasm-tts";
import * as voice from "@/lib/reading/voice-preloader";
import { setSpeechPreferences } from "@/lib/reading/speech-preferences";
import {
  lockSessionVoice,
  resetVoiceLockAndPolicyForTests,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";
import { resetVoiceEngineStatus } from "@/lib/reading/voice-engine-status";

import { makeDeviceSpeech } from "./device-tts-fixture";

const { speechServiceMock } = vi.hoisted(() => ({
  speechServiceMock: {
    synthesize: vi.fn(),
    transcribe: vi.fn(),
  },
}));

vi.mock("@/lib/api/speech-service", () => ({
  createSpeechService: () => speechServiceMock,
}));

class FakeAudio {
  static instances: FakeAudio[] = [];
  static rejectNextPlay: Error | null = null;
  currentTime = 0;
  duration = 1;
  paused = true;
  ended = false;
  src = "";
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeupdate: (() => void) | null = null;
  onloadedmetadata: (() => void) | null = null;
  play = vi.fn<() => Promise<void>>().mockImplementation(async () => {
    const rejection = FakeAudio.rejectNextPlay;
    FakeAudio.rejectNextPlay = null;
    if (rejection) throw rejection;
    this.paused = false;
  });
  pause = vi.fn(() => {
    this.paused = true;
  });

  constructor(src: string) {
    this.src = src;
    FakeAudio.instances.push(this);
  }

  finish(): void {
    this.ended = true;
    this.paused = true;
    this.onended?.();
  }

  fail(): void {
    this.onerror?.();
  }
}

class FakeSpeechSynthesisUtterance {
  lang = "";
  rate = 1;
  pitch = 1;
  voice: SpeechSynthesisVoice | null = null;
  onstart: ((event: SpeechSynthesisEvent) => void) | null = null;
  onboundary: ((event: SpeechSynthesisEvent) => void) | null = null;
  onend: ((event: SpeechSynthesisEvent) => void) | null = null;
  onerror: ((event: SpeechSynthesisErrorEvent) => void) | null = null;

  constructor(readonly text: string) {}
}

let previousAudio: PropertyDescriptor | undefined;
let previousCreateObjectURL: PropertyDescriptor | undefined;
let previousRevokeObjectURL: PropertyDescriptor | undefined;
let previousSpeechSynthesis: PropertyDescriptor | undefined;
let previousSpeechSynthesisUtterance: PropertyDescriptor | undefined;
const createObjectURL = vi.fn(() => "blob:reading-audio");
const revokeObjectURL = vi.fn();
const speechSynthesisMock = {
  getVoices: vi.fn(() => [{ lang: "vi-VN" } as SpeechSynthesisVoice]),
  speak: vi.fn(),
  cancel: vi.fn(),
};

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetVoiceLockAndPolicyForTests();
  resetVoiceEngineStatus();
  FakeAudio.instances = [];
  FakeAudio.rejectNextPlay = null;
  speechServiceMock.synthesize
    .mockReset()
    .mockResolvedValue(new Blob(["encoded audio"], { type: "audio/mpeg" }));
  previousAudio = Object.getOwnPropertyDescriptor(globalThis, "Audio");
  previousCreateObjectURL = Object.getOwnPropertyDescriptor(
    URL,
    "createObjectURL",
  );
  previousRevokeObjectURL = Object.getOwnPropertyDescriptor(
    URL,
    "revokeObjectURL",
  );
  previousSpeechSynthesis = Object.getOwnPropertyDescriptor(
    window,
    "speechSynthesis",
  );
  previousSpeechSynthesisUtterance = Object.getOwnPropertyDescriptor(
    globalThis,
    "SpeechSynthesisUtterance",
  );
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("SpeechSynthesisUtterance", FakeSpeechSynthesisUtterance);
  Object.defineProperty(window, "speechSynthesis", {
    configurable: true,
    value: speechSynthesisMock,
  });
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: createObjectURL,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: revokeObjectURL,
  });
  createObjectURL.mockClear();
  revokeObjectURL.mockClear();
  speechSynthesisMock.getVoices.mockClear();
  speechSynthesisMock.speak.mockReset();
  speechSynthesisMock.cancel.mockReset();
});

afterEach(() => {
  if (previousAudio) Object.defineProperty(globalThis, "Audio", previousAudio);
  else Reflect.deleteProperty(globalThis, "Audio");
  if (previousCreateObjectURL) {
    Object.defineProperty(URL, "createObjectURL", previousCreateObjectURL);
  } else {
    Reflect.deleteProperty(URL, "createObjectURL");
  }
  if (previousRevokeObjectURL) {
    Object.defineProperty(URL, "revokeObjectURL", previousRevokeObjectURL);
  } else {
    Reflect.deleteProperty(URL, "revokeObjectURL");
  }
  if (previousSpeechSynthesis) {
    Object.defineProperty(window, "speechSynthesis", previousSpeechSynthesis);
  } else {
    Reflect.deleteProperty(window, "speechSynthesis");
  }
  if (previousSpeechSynthesisUtterance) {
    Object.defineProperty(
      globalThis,
      "SpeechSynthesisUtterance",
      previousSpeechSynthesisUtterance,
    );
  } else {
    Reflect.deleteProperty(globalThis, "SpeechSynthesisUtterance");
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useSpeechPlayer", () => {
  it("defers every automatic warmup while keeping explicit playback available", async () => {
    vi.stubGlobal("Worker", class {});
    const warm = vi.spyOn(voice, "warmWasmTtsIfNeeded").mockResolvedValue(true);
    const { result } = renderHook(() => useSpeechPlayer({ autoWarmup: false }));
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      setSpeechPreferences({ speed: 0.85 });
      setVoicePolicyPreferences({ region: "south" });
      await vi.dynamicImportSettled();
    });
    expect(warm).not.toHaveBeenCalled();
    expect(speechServiceMock.synthesize).not.toHaveBeenCalled();
    let playing!: Promise<void>;
    act(() => {
      playing = result.current.play("Con đọc nhé.");
    });
    await waitFor(() => expect(FakeAudio.instances).toHaveLength(1));
    await act(async () => {
      FakeAudio.instances[0].finish();
      await playing;
    });
    expect(speechServiceMock.synthesize).toHaveBeenCalledOnce();
  });

  it("keeps warmup for spoken activities and retires stale preference and online callbacks", async () => {
    vi.stubGlobal("Worker", class {});
    const warm = vi.spyOn(voice, "warmWasmTtsIfNeeded").mockResolvedValue(true);
    const { rerender, unmount } = renderHook(
      (autoWarmup: boolean | undefined) => useSpeechPlayer({ autoWarmup }),
      { initialProps: undefined as boolean | undefined },
    );
    await vi.dynamicImportSettled();
    expect(warm).toHaveBeenCalledOnce();
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await vi.dynamicImportSettled();
    });
    expect(warm).toHaveBeenCalledTimes(2);
    await act(async () => {
      setSpeechPreferences({ speed: 0.9 });
      await vi.dynamicImportSettled();
    });
    expect(warm).toHaveBeenCalledTimes(3);
    await act(async () => {
      setVoicePolicyPreferences({ region: "south" });
      await vi.dynamicImportSettled();
    });
    expect(warm).toHaveBeenCalledTimes(4);
    warm.mockClear();
    // A change of mode before the lazy import resolves must retire that warmup.
    window.dispatchEvent(new Event("online"));
    rerender(false);
    window.dispatchEvent(new Event("online"));
    await vi.dynamicImportSettled();
    expect(warm).not.toHaveBeenCalled();
    unmount();
    window.dispatchEvent(new Event("online"));
    await vi.dynamicImportSettled();
    expect(warm).not.toHaveBeenCalled();
  });

  it("waits for playback to end and releases the temporary audio URL", async () => {
    const { result } = renderHook(() => useSpeechPlayer());
    let resolved = false;
    let playback!: Promise<void>;

    act(() => {
      playback = result.current.play("Bé hãy đọc từ khỏe nhé.").then(() => {
        resolved = true;
      });
    });
    await waitFor(() => expect(FakeAudio.instances).toHaveLength(1));
    await Promise.resolve();
    expect(result.current.isPlaying).toBe(true);
    expect(resolved).toBe(false);

    await act(async () => {
      FakeAudio.instances[0].finish();
      await playback;
    });

    expect(resolved).toBe(true);
    expect(result.current.isPlaying).toBe(false);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:reading-audio");
  });

  it("rejects decode and play failures without switching to OS speechSynthesis", async () => {
    const { result } = renderHook(() => useSpeechPlayer());
    let playback!: Promise<void>;

    act(() => {
      playback = result.current.play("khỏe");
    });
    await waitFor(() => expect(FakeAudio.instances).toHaveLength(1));
    act(() => FakeAudio.instances[0].fail());
    await expect(playback).rejects.toThrow(
      /Giọng đọc trên máy hiện chưa sẵn sàng/,
    );
    expect(revokeObjectURL).toHaveBeenCalledOnce();
    expect(speechSynthesisMock.speak).not.toHaveBeenCalled();

    FakeAudio.instances = [];
    const playFailure = new Error("Autoplay was denied");
    FakeAudio.rejectNextPlay = playFailure;
    act(() => {
      playback = result.current.play("mèo");
    });
    await expect(playback).rejects.toThrow("Autoplay was denied");
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);
    expect(speechSynthesisMock.speak).not.toHaveBeenCalled();
  });

  it("never falls back to OS speechSynthesis in local_only mode when server TTS is unavailable and surfaces fallbackNotice", async () => {
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleSttFallback: false,
      allowGoogleTtsFallback: false,
    });
    speechServiceMock.synthesize.mockRejectedValueOnce(
      new Error("503 LOCAL_TTS_UNAVAILABLE"),
    );
    const { result } = renderHook(() => useSpeechPlayer());
    let caught: Error | null = null;

    await act(async () => {
      try {
        await result.current.play("Bé đọc chữ khỏe nhé.");
      } catch (err) {
        caught = err as Error;
      }
    });

    expect(caught).toBeInstanceOf(Error);
    expect(speechSynthesisMock.speak).not.toHaveBeenCalled();
    expect(result.current.fallbackNotice).toMatch(
      /Giọng đọc đã khóa đang tạm bận/,
    );
    expect(result.current.isPlaying).toBe(false);
  });

  it("retries server TTS on the next play call in local_only mode instead of locking onto OS voice", async () => {
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleSttFallback: false,
      allowGoogleTtsFallback: false,
    });
    speechServiceMock.synthesize
      .mockRejectedValueOnce(new Error("502 TTS unavailable"))
      .mockResolvedValueOnce(
        new Blob(["encoded audio"], { type: "audio/wav" }),
      );
    const { result } = renderHook(() => useSpeechPlayer());

    await act(async () => {
      await expect(result.current.play("mèo")).rejects.toThrow();
    });
    expect(speechSynthesisMock.speak).not.toHaveBeenCalled();

    let second!: Promise<void>;
    act(() => {
      second = result.current.play("khỏe");
    });
    await waitFor(() => expect(FakeAudio.instances).toHaveLength(1));
    await act(async () => {
      FakeAudio.instances[0].finish();
      await second;
    });

    expect(speechServiceMock.synthesize).toHaveBeenCalledTimes(2);
    expect(result.current.fallbackNotice).toBeNull();
  });

  it("aborts in-flight synthesis or playback cleanly when stopped", async () => {
    let resolveSynth!: (blob: Blob) => void;
    speechServiceMock.synthesize.mockReturnValueOnce(
      new Promise<Blob>((resolve) => {
        resolveSynth = resolve;
      }),
    );
    const { result } = renderHook(() => useSpeechPlayer());
    let playback!: Promise<unknown>;
    act(() => {
      playback = result.current.play("khỏe").catch((error: Error) => error);
    });
    act(() => result.current.stop());
    resolveSynth(new Blob(["encoded audio"], { type: "audio/wav" }));

    expect(await playback).toMatchObject({ name: "AbortError" });
    expect(speechSynthesisMock.speak).not.toHaveBeenCalled();
    expect(result.current.isPlaying).toBe(false);
  });

  it("stops a previous word before the next word starts", async () => {
    const { result } = renderHook(() => useSpeechPlayer());
    const first = result.current.play("mèo").catch((error: Error) => error);
    await waitFor(() => expect(FakeAudio.instances).toHaveLength(1));

    let second!: Promise<void>;
    act(() => {
      second = result.current.play("khỏe");
    });
    await waitFor(() => expect(FakeAudio.instances).toHaveLength(2));

    expect(await first).toMatchObject({ name: "AbortError" });
    expect(FakeAudio.instances[0].pause).toHaveBeenCalledOnce();
    expect(FakeAudio.instances[1].paused).toBe(false);
    await act(async () => {
      FakeAudio.instances[1].finish();
      await second;
    });
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      status: 503,
      provider_code: "LOCAL_TTS_UNAVAILABLE",
      phrase: "Mời con nghe câu đọc mẫu của cô.",
    },
    {
      status: 0,
      provider_code: undefined,
      phrase: "Con hãy nghe cô đọc câu này.",
    },
    {
      status: 503,
      provider_code: "LOCAL_TTS_BUSY",
      phrase: "Cô sẽ đọc mẫu một câu nhé.",
    },
  ])(
    "uses the device model for previews when local synthesis fails with $status $provider_code",
    async ({ status, provider_code, phrase }) => {
      setVoicePolicyPreferences({
        providerMode: "local_only",
        allowGoogleSttFallback: false,
        allowGoogleTtsFallback: false,
      });
      vi.spyOn(wasm, "detectBrowserWasmTtsSupport").mockReturnValue({
        supported: true,
        worker: true,
        wasm: true,
        simd: true,
        indexedDb: true,
        subtleCrypto: true,
      });
      const synthesize = vi.fn<wasm.BrowserWasmTtsClient["synthesize"]>(
        async () => makeDeviceSpeech(),
      );
      vi.spyOn(wasm, "getBrowserWasmTtsClient").mockReturnValue({
        isReady: () => false,
        synthesize,
      } as unknown as wasm.BrowserWasmTtsClient);
      speechServiceMock.synthesize.mockRejectedValueOnce(
        new ServiceError({
          code: "TTS_UNAVAILABLE",
          provider_code,
          message: "Máy trạm giọng đọc tạm nghỉ",
          status,
          request_id: "req-preview",
          retryable: true,
        }),
      );
      const { result } = renderHook(() => useSpeechPlayer());

      let playback!: Promise<void>;
      act(() => {
        playback = result.current.play(phrase, {
          coaching: true,
          cacheScope: "COACHING",
          bypassSessionLock: true,
          utteranceKind: "voice_preview",
        });
      });
      void playback.catch(() => {});

      await waitFor(() =>
        expect(FakeAudio.instances[0]?.play).toHaveBeenCalledOnce(),
      );
      await act(async () => {
        FakeAudio.instances[0].finish();
        await playback;
      });
      expect(speechServiceMock.synthesize).toHaveBeenCalledOnce();
      expect(synthesize).toHaveBeenCalledWith(phrase, expect.any(Object));
      expect(speechSynthesisMock.speak).not.toHaveBeenCalled();
    },
  );

  it("surfaces preview errors without browser speech when the device model is unavailable", async () => {
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleSttFallback: false,
      allowGoogleTtsFallback: false,
    });
    const { result } = renderHook(() => useSpeechPlayer());
    speechServiceMock.synthesize.mockRejectedValueOnce(
      new ServiceError({
        code: "AUTH_REQUIRED",
        message: "Unauthorized",
        status: 401,
        request_id: "req-401",
        retryable: false,
      }),
    );
    await act(async () => {
      await expect(
        result.current.play("Mời con nghe giọng cô.", {
          coaching: true,
          cacheScope: "COACHING",
          bypassSessionLock: true,
          utteranceKind: "voice_preview",
        }),
      ).rejects.toThrow();
    });
    lockSessionVoice("active-reading-session-1");
    speechServiceMock.synthesize.mockRejectedValueOnce(
      new Error("503 LOCAL_TTS_UNAVAILABLE"),
    );
    await act(async () => {
      await expect(
        result.current.play("Mời con nghe câu mẫu này.", {
          utteranceKind: "voice_preview",
        }),
      ).rejects.toThrow();
    });
    expect(speechSynthesisMock.speak).not.toHaveBeenCalled();
  });
});
