import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSpeechPlayer } from "@/hooks/use-speech-player";
import * as audioUnlock from "@/lib/reading/android-audio-unlock";
import * as browserAuth from "@/lib/api/browser-auth";
import type {
  SpeechService,
  SynthesizedPhonicsSpeech,
} from "@/lib/api/speech-service";
import type {
  TimedSpeech,
  VoiceStudioService,
} from "@/lib/api/voice-studio-service";
import { buildPhonicsLesson } from "@/lib/reading/phonics-lesson";
import {
  resetAndroidNativeSpeechBridgeForTests,
  type ViReadNativeSpeechPort,
} from "@/lib/reading/native-speech-bridge";
import {
  applyGlobalTeacherVoiceSelection,
  countUnintendedVoiceSwitches,
  getActiveSessionVoiceLock,
  getSessionVoiceAudit,
  hasPendingSessionVoiceSwitch,
  lockSessionVoice,
  releaseSessionVoiceLock,
  resetTeacherVoiceForActorSwitch,
  resetVoiceLockAndPolicyForTests,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";
import {
  resetSpeechPreferencesCache,
  setSpeechPreferences,
} from "@/lib/reading/speech-preferences";
import { setSynthesizedAudioMeta } from "@/lib/reading/synthesized-audio-meta";
import {
  computeEffectivePlaybackRate,
  TtsPlayback,
} from "@/lib/reading/tts-playback";
import {
  fetchVoiceEngineHealth,
  getVoiceEngineStatus,
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
} from "@/lib/reading/voice-engine-status";

const { speech, studio } = vi.hoisted(() => ({
  speech: {
    synthesize: vi.fn(),
    synthesizePhonics: vi.fn(),
    transcribe: vi.fn(),
  },
  studio: { synthesizeTimed: vi.fn(), listVoices: vi.fn() },
}));
vi.mock("@/lib/api/speech-service", () => ({
  createSpeechService: () => speech,
}));
vi.mock("@/lib/api/voice-studio-service", () => ({
  createVoiceStudioService: () => studio,
}));

class AudioFixture {
  static instances: AudioFixture[] = [];
  static nextDuration = 2;
  duration = AudioFixture.nextDuration;
  currentTime = 0;
  defaultPlaybackRate = 1;
  playbackRate = 1;
  preservesPitch = false;
  volume = 1;
  private source = "";
  paused = true;
  ended = false;
  onended: (() => void) | null = null;
  onpause: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeupdate: (() => void) | null = null;
  onloadedmetadata: (() => void) | null = null;
  play = vi.fn(async () => {
    this.paused = false;
  });
  pause = vi.fn(() => {
    this.paused = true;
    this.onpause?.();
  });
  get src() {
    return this.source;
  }
  set src(source: string) {
    this.source = source;
    this.currentTime = 0;
    this.ended = false;
    this.paused = true;
  }
  constructor(src: string) {
    this.src = src;
    AudioFixture.instances.push(this);
  }
  finish() {
    this.ended = true;
    this.paused = true;
    this.onended?.();
  }
}

function timed(words: readonly string[]): TimedSpeech {
  const duration = Math.max(2, words.length * 0.4);
  AudioFixture.nextDuration = duration;
  return {
    audio: new Blob(["wav-fixture"], { type: "audio/wav" }),
    durationSeconds: duration,
    words: words.map((_word, index) => ({
      index,
      start: (index * duration) / words.length,
      end: ((index + 1) * duration) / words.length,
    })),
  };
}

let frames: Map<number, FrameRequestCallback>;
let frameId: number;
const synthesis = {
  getVoices: vi.fn(() => [{ lang: "vi-VN", localService: true }]),
  speak: vi.fn(),
  cancel: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
};

function frame() {
  const pending = [...frames.values()];
  frames.clear();
  pending.forEach((callback) => callback(0));
}

async function audioAt(index: number) {
  await waitFor(() =>
    expect(AudioFixture.instances[index]?.paused).toBe(false),
  );
  return AudioFixture.instances[index];
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetSpeechPreferencesCache();
  resetVoiceLockAndPolicyForTests();
  resetVoiceEngineStatus();
  AudioFixture.instances = [];
  AudioFixture.nextDuration = 2;
  frames = new Map();
  frameId = 0;
  speech.synthesize
    .mockReset()
    .mockResolvedValue(new Blob(["wav"], { type: "audio/wav" }));
  speech.synthesizePhonics.mockReset();
  studio.synthesizeTimed
    .mockReset()
    .mockImplementation(async (words: readonly string[]) => timed(words));
  Object.values(synthesis).forEach((mock) => mock.mockClear());
  synthesis.getVoices.mockReturnValue([{ lang: "vi-VN", localService: true }]);
  vi.stubGlobal("Audio", AudioFixture);
  vi.stubGlobal("speechSynthesis", synthesis);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: vi.fn(() => "blob:tts"),
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(() => vi.unstubAllGlobals());

describe("TTS lifecycle & One-Session-One-Voice guarantees", () => {
  it.each(["account", "child", "other tab"] as const)(
    "stops an audible private turn immediately on a change of %s even with the same speaker",
    async (boundary) => {
      const voiceId = "local_north_truc_ly";
      setSpeechPreferences({ childId: "first-child", voiceId });
      const { result, unmount } = renderHook(() =>
        useSpeechPlayer({ autoWarmup: false }),
      );
      const ended = vi.fn();
      const playing = result.current
        .play("giấy", { isPrivateBook: true, wordSample: true, onEnded: ended })
        .catch((error: unknown) => error);
      const first = await audioAt(0);
      const staleEnd = first.onended;
      try {
        act(() => {
          if (boundary === "account") resetTeacherVoiceForActorSwitch();
          else if (boundary === "child")
            applyGlobalTeacherVoiceSelection({
              childId: "second-child",
              voiceId,
            });
          else {
            localStorage.clear();
            window.dispatchEvent(
              new StorageEvent("storage", {
                key: null,
                storageArea: localStorage,
              }),
            );
          }
        });
        expect(first.paused).toBe(true);
        act(() => staleEnd?.());
        expect(await playing).toMatchObject({ name: "AbortError" });
        expect(ended).not.toHaveBeenCalled();
        expect(result.current.isPlaying).toBe(false);
      } finally {
        unmount();
      }
    },
  );

  it("cancels a late voice response when the approved page revision changes", async () => {
    const { result, unmount } = renderHook(() =>
      useSpeechPlayer({ autoWarmup: false }),
    );
    const source = {
      bookId: "book",
      pageId: "page",
      pageRevisionId: "revision-1",
    };
    result.current.setCacheContext?.(source);
    let release!: (audio: Blob) => void;
    speech.synthesize.mockReturnValueOnce(
      new Promise<Blob>((resolve) => {
        release = resolve;
      }),
    );
    const outcome = result.current
      .play("đèn", { wordSample: true })
      .catch((error: unknown) => error);
    await waitFor(() => expect(speech.synthesize).toHaveBeenCalledOnce());
    const request = speech.synthesize.mock.calls[0][1];
    try {
      act(() => result.current.setCacheContext?.({ ...source }));
      expect(request.signal.aborted).toBe(false);
      act(() =>
        result.current.setCacheContext?.({
          ...source,
          pageRevisionId: "revision-2",
        }),
      );
      release(new Blob(["old"], { type: "audio/wav" }));
      expect(request.signal.aborted).toBe(true);
      expect(await outcome).toMatchObject({ name: "AbortError" });
      expect(AudioFixture.instances).toHaveLength(0);
    } finally {
      unmount();
    }
  });

  it.each(["sample", "timed", "phonics"] as const)(
    "rejects a different narrator before it can be heard mid-turn in %s",
    async (kind) => {
      const expected = "local_north_truc_ly";
      const other = "local_north_ngoc_linh";
      lockSessionVoice("one-narrator", { voiceId: expected });
      const { result, unmount } = renderHook(() =>
        useSpeechPlayer({ autoWarmup: false }),
      );
      const done = vi.fn();
      const fallback = vi.fn();
      const blob = (voice: string) => {
        const audio = new Blob([voice], { type: "audio/wav" });
        setSynthesizedAudioMeta(audio, {
          resolvedVoiceId: voice,
          usedFallbackVoice: false,
        });
        return audio;
      };
      let play: Promise<void>;
      let firstIndex = 0;
      if (kind === "sample") {
        speech.synthesize
          .mockResolvedValueOnce(blob(expected))
          .mockResolvedValueOnce(blob(other));
        play = result.current.play(
          "Bé ngắm những cánh diều giấy trên cao. ".repeat(80),
          {
            coaching: true,
            onEnded: done,
          },
        );
      } else if (kind === "timed") {
        studio.synthesizeTimed
          .mockImplementationOnce(async (words: string[]) => ({
            ...timed(words),
            resolvedVoiceId: expected,
          }))
          .mockImplementationOnce(async (words: string[]) => ({
            ...timed(words),
            resolvedVoiceId: other,
          }));
        play = result.current.playWithWordTimings(
          Array.from({ length: 801 }, () => "bé"),
          { onWordChange: vi.fn(), onEnded: done },
          fallback,
        );
      } else {
        const core = buildPhonicsLesson("giấy");
        const phrase = buildPhonicsLesson("giấy trắng", {
          focusSyllableIndex: 0,
        });
        if (!core.supported || !phrase.supported)
          throw new Error("Expected a spelling lesson with context");
        expect(phrase.steps.at(-1)?.kind).toBe("context_phrase");
        speech.synthesizePhonics.mockResolvedValueOnce({
          audio: blob(expected),
          resolvedVoiceId: expected,
          durationSeconds: 2,
          stepTimings: core.steps.map((step, i) => ({
            index: i,
            id: step.id,
            start: (2 * i) / core.steps.length,
            end: (2 * (i + 1)) / core.steps.length,
          })),
        });
        const warm = result.current.playPhonicsLesson(core);
        const coreClip = await audioAt(0);
        act(() => coreClip.finish());
        await warm;
        firstIndex = 1;
        speech.synthesize.mockResolvedValueOnce(blob(other));
        play = result.current.playPhonicsLesson(phrase, { onEnded: done });
      }
      const outcome = play.catch((error: unknown) => error);
      try {
        const clip = await audioAt(firstIndex);
        act(() => clip.finish());
        await waitFor(() => {
          expect(
            result.current.state === "error" ||
              AudioFixture.instances.some((audio) => !audio.paused),
          ).toBe(true);
        });
        expect(AudioFixture.instances.every((audio) => audio.paused)).toBe(
          true,
        );
        expect(result.current.state).toBe("error");
        expect(await outcome).toBeInstanceOf(Error);
        expect(done).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
        expect(synthesis.speak).not.toHaveBeenCalled();
        if (kind === "phonics")
          expect(speech.synthesize).toHaveBeenCalledOnce();
      } finally {
        unmount();
      }
    },
  );

  it.each(["sample", "timed"] as const)(
    "never changes provider while prefetching the second %s chunk",
    async (kind) => {
      setVoicePolicyPreferences({
        providerMode: "local_with_google_fallback",
        allowGoogleTtsFallback: true,
      });
      setSpeechPreferences({ voiceId: "local_north_truc_ly" });
      const service =
        kind === "sample" ? speech.synthesize : studio.synthesizeTimed;
      service
        .mockImplementationOnce(async (words: string[]) =>
          kind === "sample"
            ? new Blob(["first"], { type: "audio/wav" })
            : timed(words),
        )
        .mockRejectedValueOnce(new Error("Delayed segment unavailable"));
      const { result, unmount } = renderHook(() =>
        useSpeechPlayer({ autoWarmup: false }),
      );
      const fallback = vi.fn();
      const done = vi.fn();
      const outcome = (
        kind === "sample"
          ? result.current.play(
              "Bé ngắm những cánh diều giấy trên cao. ".repeat(80),
              {
                coaching: true,
                onEnded: done,
              },
            )
          : result.current.playWithWordTimings(
              Array.from({ length: 801 }, () => "bé"),
              { onWordChange: vi.fn(), onEnded: done },
              fallback,
            )
      ).catch((error: unknown) => error);
      try {
        const first = await audioAt(0);
        act(() => {
          first.currentTime = 1.1;
          first.ontimeupdate?.();
          frame();
        });
        await waitFor(() =>
          expect(service.mock.calls.length).toBeGreaterThanOrEqual(2),
        );
        expect(first.paused).toBe(false);
        act(() => first.finish());
        await waitFor(() =>
          expect(
            result.current.state === "error" ||
              AudioFixture.instances.length > 1,
          ).toBe(true),
        );
        expect(
          service.mock.calls.map(([, options]) => options.voiceId),
        ).toEqual(["local_north_truc_ly", "local_north_truc_ly"]);
        expect(AudioFixture.instances).toHaveLength(1);
        expect(await outcome).toBeInstanceOf(Error);
        expect(fallback).not.toHaveBeenCalled();
        expect(done).not.toHaveBeenCalled();
      } finally {
        unmount();
      }
    },
  );

  it.each(["word", "page", "phonics"] as const)(
    "discards delayed %s audio after changing to another voice of the same gender",
    async (kind) => {
      const first = "local_north_truc_ly";
      const next = "local_north_ngoc_linh";
      setSpeechPreferences({ voiceId: first });
      lockSessionVoice("reading-voice-change", { voiceId: first });
      const { result, unmount } = renderHook(() =>
        useSpeechPlayer({ autoWarmup: false }),
      );
      const service =
        kind === "word"
          ? speech.synthesize
          : kind === "page"
            ? studio.synthesizeTimed
            : speech.synthesizePhonics;
      const words = ["Bé", "gấp", "giấy."];
      const lesson = buildPhonicsLesson("giấy");
      if (!lesson.supported) throw new Error("Expected a supported lesson");
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      service.mockImplementationOnce(async () => {
        await pending;
        if (kind === "page") return timed(words);
        if (kind === "phonics") throw new Error("Stale phonics response");
        return new Blob(["old"], { type: "audio/wav" });
      });
      const onPlay = vi.fn();
      const fallback = vi.fn();
      const old = (
        kind === "word"
          ? result.current.play("giấy", { wordSample: true, onPlay })
          : kind === "page"
            ? result.current.playWithWordTimings(
                words,
                { onWordChange: vi.fn(), onPlay },
                fallback,
              )
            : result.current.playPhonicsLesson(lesson, {
                onStepChange: vi.fn(),
                onPlay,
              })
      ).catch((error: unknown) => error);
      await waitFor(() => expect(service).toHaveBeenCalledOnce());
      const options = service.mock.calls[0][1];
      expect(options.voiceId).toBe(first);
      act(() => {
        applyGlobalTeacherVoiceSelection({ voiceId: next });
      });
      expect(getActiveSessionVoiceLock()?.voiceId).toBe(next);
      const abortedBeforeReply = options.signal?.aborted;
      release();
      try {
        await waitFor(() => expect(result.current.state).toBe("idle"));
        expect(await old).toMatchObject({ name: "AbortError" });
        expect(abortedBeforeReply).toBe(true);
        expect(onPlay).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
        expect(AudioFixture.instances).toHaveLength(0);
        const fresh = result.current.play("giấy", { wordSample: true });
        const audio = await audioAt(0);
        expect(speech.synthesize.mock.calls.at(-1)?.[1].voiceId).toBe(next);
        act(() => audio.finish());
        await fresh;
      } finally {
        unmount();
      }
    },
  );

  it("finishes a started sample and uses the newly selected speaker on the next tap", async () => {
    lockSessionVoice("playing-sample", { voiceId: "local_north_truc_ly" });
    const { result, unmount } = renderHook(() =>
      useSpeechPlayer({ autoWarmup: false }),
    );
    const first = result.current.play("giấy", { wordSample: true });
    const audible = await audioAt(0);
    act(() => {
      applyGlobalTeacherVoiceSelection({ voiceId: "local_north_ngoc_linh" });
    });
    expect(audible.paused).toBe(false);
    act(() => audible.finish());
    await first;
    const next = result.current.play("giấy", { wordSample: true });
    const second = await audioAt(1);
    expect(
      speech.synthesize.mock.calls.map(([, options]) => options.voiceId),
    ).toEqual(["local_north_truc_ly", "local_north_ngoc_linh"]);
    act(() => second.finish());
    await next;
    unmount();
  });

  it("compares the new choice against the speaker captured after the player mounted", async () => {
    const first = "local_north_truc_ly";
    const other = "local_north_ngoc_linh";
    setSpeechPreferences({ voiceId: first });
    const { result, unmount } = renderHook(() =>
      useSpeechPlayer({ autoWarmup: false }),
    );
    lockSessionVoice("later-session", { voiceId: other });
    let release!: (audio: Blob) => void;
    speech.synthesize.mockReturnValueOnce(
      new Promise<Blob>((resolve) => {
        release = resolve;
      }),
    );
    const old = result.current
      .play("giấy", { wordSample: true })
      .catch((error: unknown) => error);
    await waitFor(() => expect(speech.synthesize).toHaveBeenCalledOnce());
    const request = speech.synthesize.mock.calls[0][1];
    expect(request.voiceId).toBe(other);
    act(() => {
      applyGlobalTeacherVoiceSelection({ voiceId: first });
    });
    release(new Blob(["late"], { type: "audio/wav" }));
    try {
      expect(request.signal.aborted).toBe(true);
      expect(await old).toMatchObject({ name: "AbortError" });
      expect(AudioFixture.instances).toHaveLength(0);
    } finally {
      unmount();
    }
  });

  it("skips speculative server TTS during a known outage and resumes the selected voice after recovery", async () => {
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleTtsFallback: false,
    });
    const health = {
      default_mode: "local_only" as const,
      default_voice_id: "local_south_thai_son",
      local: { available: false, stt_ready: false, tts_ready: false },
      google: {
        stt_configured: true,
        tts_configured: true,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    };
    setCachedVoiceEngineHealth(health);
    lockSessionVoice("prefetch-outage", {
      voiceId: "local_south_thai_son",
      region: "south",
      speed: 0.85,
    });
    const { result, unmount } = renderHook(() => useSpeechPlayer());
    const prefetch = result.current.prefetch;
    if (!prefetch) throw new Error("Speech prefetch is missing");
    await prefetch("Con đọc tiếp nhé.", { coaching: true });
    expect(speech.synthesize).not.toHaveBeenCalled();
    expect(synthesis.speak).not.toHaveBeenCalled();

    setCachedVoiceEngineHealth({
      ...health,
      local: { available: true, stt_ready: true, tts_ready: true },
    });
    await prefetch("Con đọc tiếp nhé.", { coaching: true });
    expect(speech.synthesize).toHaveBeenCalledExactlyOnceWith(
      "Con đọc tiếp nhé.",
      expect.objectContaining({
        voiceId: "local_south_thai_son",
        speed: 0.85,
        cacheScope: "COACHING",
      }),
    );
    expect(AudioFixture.instances).toEqual([]);
    unmount();
  });

  it("synthesizes word samples ('thức', 'thực', 'mốt') and coaching in the locked voice with zero OS/static speaker switching", async () => {
    lockSessionVoice("session_locked_south", {
      voiceId: "local_south_thuc_doan",
      speed: 0.85,
      region: "south",
    });
    const { result } = renderHook(() => useSpeechPlayer());

    const utterancesToPlay: readonly [
      string,
      { wordSample?: boolean; coaching?: boolean },
    ][] = [
      ["Chào con, hôm nay mình cùng đọc bài mới nhé.", { coaching: true }],
      ["“THỨC!”".normalize("NFD"), { wordSample: true }],
      ["thực", { wordSample: true }],
      ["mốt", { wordSample: true }],
      ["Con giỏi lắm, mình sang trang tiếp theo nhé.", { coaching: true }],
    ];

    for (const [idx, [text, opts]] of utterancesToPlay.entries()) {
      const p = result.current.play(text, opts);
      const audio = await audioAt(idx);
      expect(audio.playbackRate).toBe(1);
      expect(audio.defaultPlaybackRate).toBe(1);
      expect(audio.preservesPitch).toBe(true);
      act(() => audio.finish());
      await p;
    }

    expect(synthesis.speak).not.toHaveBeenCalled();
    expect(speech.synthesize).toHaveBeenCalledTimes(5);
    for (const call of speech.synthesize.mock.calls) {
      expect(call[1]).toMatchObject({
        voiceId: "local_south_thuc_doan",
        speed: 0.85,
      });
    }
    expect(getSessionVoiceAudit("session_locked_south")).toHaveLength(5);
    expect(countUnintendedVoiceSwitches("session_locked_south")).toBe(0);
  });

  it("never falls back to window.speechSynthesis in local_only mode when the locked local voice fails, surfacing a clear text notice instead", async () => {
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleSttFallback: false,
      allowGoogleTtsFallback: false,
    });
    lockSessionVoice("session_no_switch", {
      voiceId: "local_central_ngoc_tran",
      speed: 1.0,
      region: "central",
    });
    speech.synthesize.mockRejectedValueOnce(new Error("worker down"));
    const { result } = renderHook(() => useSpeechPlayer());

    await expect(
      result.current.play("Con thử đọc lại tiếng mốt nhé.", { coaching: true }),
    ).rejects.toThrow();

    expect(synthesis.speak).not.toHaveBeenCalled();
    expect(result.current.fallbackNotice).toMatch(/không tự đổi giọng/i);
  });

  it("reports the known local outage without a browser fallback or failed synthesis probes", async () => {
    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleTtsFallback: true,
    });
    class FakeUtterance {
      text: string;
      lang = "";
      rate = 1;
      voice: SpeechSynthesisVoice | null = null;
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      onerror: ((ev: { error?: string }) => void) | null = null;
      onboundary: ((ev: { charIndex: number }) => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
    synthesis.speak.mockImplementation((u: FakeUtterance) => {
      queueMicrotask(() => {
        u.onstart?.();
        u.onend?.();
      });
    });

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

    const { result } = renderHook(() => useSpeechPlayer());
    await expect(
      result.current.play("Chào con, hôm nay mình đọc bài nhé."),
    ).rejects.toThrow(/Giọng đọc trên máy/);

    // Zero doomed backend 503 calls!
    expect(speech.synthesize).not.toHaveBeenCalled();
    expect(synthesis.speak).not.toHaveBeenCalled();
    expect(getVoiceEngineStatus().tts.tier).not.toBe("browser_default");
  });

  it("returns the local 503 without browser speech or an unconfigured Google request", async () => {
    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleTtsFallback: true,
    });
    class FakeUtterance {
      text: string;
      lang = "";
      rate = 1;
      voice: SpeechSynthesisVoice | null = null;
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      onerror: ((ev: { error?: string }) => void) | null = null;
      onboundary: ((ev: { charIndex: number }) => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
    synthesis.speak.mockImplementation((u: FakeUtterance) => {
      queueMicrotask(() => {
        u.onstart?.();
        u.onend?.();
      });
    });

    // Suppose local appeared ready earlier, then failed with 503, while Google key is NOT configured
    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: { available: true, stt_ready: true, tts_ready: true },
      google: {
        stt_configured: false,
        tts_configured: false,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    });
    speech.synthesize.mockRejectedValueOnce(new Error("503 local down"));

    const { result } = renderHook(() => useSpeechPlayer());
    await expect(
      result.current.play("Con đọc lại từ mốt nhé."),
    ).rejects.toThrow(/Giọng đọc trên máy/);

    // Only 1 backend call (the initial local attempt); did NOT waste a 2nd 503 calling google_vi_vn_*
    expect(speech.synthesize).toHaveBeenCalledTimes(1);
    expect(synthesis.speak).not.toHaveBeenCalled();
    expect(getVoiceEngineStatus().tts.tier).not.toBe("browser_default");
  });

  it("plays the selected local voice again once the local worker recovers", async () => {
    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleTtsFallback: true,
    });
    class FakeUtterance {
      text: string;
      lang = "";
      rate = 1;
      voice: SpeechSynthesisVoice | null = null;
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      onerror: ((ev: { error?: string }) => void) | null = null;
      onboundary: ((ev: { charIndex: number }) => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
    synthesis.speak.mockImplementation((u: FakeUtterance) => {
      queueMicrotask(() => {
        u.onstart?.();
        u.onend?.();
      });
    });

    // The known outage leaves the utterance available to retry.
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
    const { result } = renderHook(() => useSpeechPlayer());
    await expect(result.current.play("Câu một lúc mất local.")).rejects.toThrow(
      /Giọng đọc trên máy/,
    );
    expect(speech.synthesize).toHaveBeenCalledTimes(0);
    expect(synthesis.speak).not.toHaveBeenCalled();

    // 2. Local worker comes back healthy -> next utterance automatically uses Local Offline VieNeu-TTS!
    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: { available: true, stt_ready: true, tts_ready: true },
      google: {
        stt_configured: false,
        tts_configured: false,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    });
    const p2 = result.current.play("Câu hai khi local đã sẵn sàng.");
    const audio = await audioAt(0);
    act(() => audio.finish());
    await p2;

    expect(speech.synthesize).toHaveBeenCalledTimes(1);
    expect(synthesis.speak).not.toHaveBeenCalled();
  });

  it("plays step-by-step phonics for 'mốt' with sample-accurate step callbacks and supports pause/resume", async () => {
    lockSessionVoice("session_phonics", {
      voiceId: "local_north_truc_ly",
      speed: 0.85,
      region: "north",
    });
    const plan = buildPhonicsLesson("mốt");
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;

    AudioFixture.nextDuration = 2.8;
    const phonicsResp: SynthesizedPhonicsSpeech = {
      audio: new Blob(["phonics-wav"], { type: "audio/wav" }),
      durationSeconds: 2.8,
      stepTimings: [
        { id: "rhyme_build", index: 0, start: 0.08, end: 0.7 },
        { id: "onset_blend", index: 1, start: 1.12, end: 1.6 },
        { id: "tone_blend", index: 2, start: 2.02, end: 2.45 },
        { id: "whole_syllable", index: 3, start: 2.52, end: 2.8 },
      ],
      provider: "local",
      resolvedVoiceId: "local_north_truc_ly",
      region: "north",
      modelVersion: "vieneu-v3-turbo-onnx-fp32-3.8.5",
    };
    speech.synthesizePhonics.mockResolvedValueOnce(phonicsResp);

    const onStepChange = vi.fn();
    const { result } = renderHook(() => useSpeechPlayer());
    const playback = result.current.playPhonicsLesson(plan, { onStepChange });

    const audio = await audioAt(0);
    expect(onStepChange).not.toHaveBeenCalled();
    audio.currentTime = 0.08;
    act(() => audio.ontimeupdate?.());
    expect(onStepChange).toHaveBeenLastCalledWith(0, plan.steps[0]);

    audio.currentTime = 1.11;
    act(() => audio.ontimeupdate?.());
    expect(onStepChange).toHaveBeenLastCalledWith(0, plan.steps[0]);

    audio.currentTime = 1.2;
    act(() => audio.ontimeupdate?.());
    expect(onStepChange).toHaveBeenLastCalledWith(1, plan.steps[1]);

    act(() => result.current.pause());
    expect(result.current.isPaused).toBe(true);
    await act(async () => result.current.resume());

    audio.currentTime = 2.6;
    act(() => audio.ontimeupdate?.());
    expect(onStepChange).toHaveBeenLastCalledWith(3, plan.steps[3]);

    act(() => audio.finish());
    await playback;
    expect(speech.synthesizePhonics).toHaveBeenCalledOnce();
    expect(synthesis.speak).not.toHaveBeenCalled();
  });

  it.each([800, 801, 1600])(
    "plays all %s words exactly once with global word indexes",
    async (count) => {
      const words = Array.from({ length: count }, (_, index) => `w${index}`);
      const { result } = renderHook(() => useSpeechPlayer());
      const onWordChange = vi.fn();
      const onEnded = vi.fn();
      const playback = result.current.playWithWordTimings(words, {
        onWordChange,
        onEnded,
      });
      const first = await audioAt(0);
      act(() => frame());
      expect(onWordChange).toHaveBeenLastCalledWith(0);
      expect(studio.synthesizeTimed).toHaveBeenCalledTimes(1);
      act(() => first.finish());
      if (count > 800) {
        const second = await audioAt(1);
        act(() => frame());
        expect(onWordChange).toHaveBeenLastCalledWith(800);
        act(() => second.finish());
      }
      await playback;
      expect(
        studio.synthesizeTimed.mock.calls.flatMap(([chunk]) => chunk),
      ).toEqual(words);
      expect(onEnded).toHaveBeenCalledOnce();
    },
  );

  it("keeps punctuation from verified text and refuses mismatched OCR highlighting", async () => {
    const { result } = renderHook(() => useSpeechPlayer());
    const onWordChange = vi.fn();
    const playback = result.current.playWithWordTimings(["Bé", "học"], {
      text: "Bé đi học!\n",
      onWordChange,
    });
    const audio = await audioAt(0);
    act(() => frame());
    expect(studio.synthesizeTimed.mock.calls[0][0]).toEqual([
      "Bé",
      "đi",
      "học!",
    ]);
    expect(onWordChange.mock.calls).toEqual([[-1]]);
    act(() => audio.finish());
    await playback;
  });

  it("schedules the entire switch on the audio clock before a busy UI can stall the first tick", async () => {
    const automation = {
      cancelScheduledValues: vi.fn(),
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
      setValueCurveAtTime: vi.fn(),
    };
    const gain = { gain: automation, connect: vi.fn(), disconnect: vi.fn() };
    const node = { connect: vi.fn(), disconnect: vi.fn() };
    const context = {
      currentTime: 7,
      state: "running",
      destination: {},
      createGain: vi.fn(() => gain),
      createMediaElementSource: vi.fn(() => node),
    };
    const warm = vi
      .spyOn(audioUnlock, "getWarmAudioContext")
      .mockReturnValue(context as unknown as AudioContext);
    const { result } = renderHook(() => useSpeechPlayer());
    try {
      const first = result.current
        .play("giấy", { wordSample: true })
        .catch((error: unknown) => error);
      const audio = await audioAt(0);
      const originalVolume = audio.volume;
      expect(context.createMediaElementSource).toHaveBeenCalledWith(audio);
      expect(node.connect).toHaveBeenCalledWith(gain);
      expect(gain.connect).toHaveBeenCalledWith(context.destination);
      vi.useFakeTimers();
      const switching = result.current.stopForSwitch!();
      // With two JS calls the renderer can stall between points, reducing
      // the actual slope to less than half the intended duration.
      expect(automation.setValueCurveAtTime).toHaveBeenCalledExactlyOnceWith(
        new Float32Array([1, 0]),
        7,
        0.035,
      );
      expect(automation.linearRampToValueAtTime).not.toHaveBeenCalled();
      expect(audio.paused).toBe(false);
      context.currentTime = 7.15;
      await act(async () => vi.advanceTimersByTimeAsync(150));
      await switching;
      expect(audio.paused).toBe(true);
      expect(audio.volume).toBe(originalVolume);
      expect(await first).toMatchObject({ name: "AbortError" });
      expect(gain.disconnect).toHaveBeenCalled();
    } finally {
      act(() => result.current.stop());
      warm.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps direct playback when a device has not unlocked its audio clock", async () => {
    const context = {
      state: "suspended",
      createMediaElementSource: vi.fn(),
      createGain: vi.fn(),
    };
    const warm = vi
      .spyOn(audioUnlock, "getWarmAudioContext")
      .mockReturnValue(context as unknown as AudioContext);
    const { result } = renderHook(() => useSpeechPlayer());
    try {
      const playing = result.current.play("giấy", { wordSample: true });
      const audio = await audioAt(0);
      expect(context.createMediaElementSource).not.toHaveBeenCalled();
      act(() => audio.finish());
      await playing;
    } finally {
      act(() => result.current.stop());
      warm.mockRestore();
    }
  });

  it("fades a manual switch for 30–45 ms from its actual volume, then stops only that clip", async () => {
    const { result } = renderHook(() => useSpeechPlayer());
    const first = result.current
      .play("giấy", { wordSample: true })
      .catch((error: unknown) => error);
    const audio = await audioAt(0);
    audio.volume = 0.6;
    vi.useFakeTimers();
    try {
      const switching = result.current.stopForSwitch!();
      await act(async () => vi.advanceTimersByTimeAsync(15));
      expect(audio.paused).toBe(false);
      expect(audio.volume).toBeGreaterThan(0);
      expect(audio.volume).toBeLessThan(0.6);
      const middle = audio.volume;
      await act(async () => vi.advanceTimersByTimeAsync(14));
      expect(audio.volume).toBeLessThan(middle);
      expect(audio.paused).toBe(false);
      await act(async () => vi.advanceTimersByTimeAsync(16));
      await switching;
      expect(audio.volume).toBe(0);
      expect(audio.paused).toBe(true);
      expect(await first).toMatchObject({ name: "AbortError" });
    } finally {
      vi.useRealTimers();
    }
    const second = result.current.play("mực", { wordSample: true });
    const other = await audioAt(1);
    expect(other.volume).toBeGreaterThan(0);
    act(() => other.finish());
    await second;
  });
  it("stops immediately on lifecycle cancellation during a manual switch", async () => {
    const { result } = renderHook(() => useSpeechPlayer());
    const first = result.current.play("giấy").catch((error: unknown) => error);
    const audio = await audioAt(0);
    vi.useFakeTimers();
    try {
      const switching = result.current.stopForSwitch!();
      await act(async () => vi.advanceTimersByTimeAsync(10));
      act(() => result.current.stop());
      expect(audio.paused).toBe(true);
      const stoppedAt = audio.volume;
      await switching;
      expect(await first).toMatchObject({ name: "AbortError" });
      await act(async () => vi.advanceTimersByTimeAsync(100));
      expect(audio.volume).toBe(stoppedAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["pause", "missed event"] as const)(
    "releases a browser-interrupted clip on %s without a second play or a false ending",
    async (delivery) => {
      const { result } = renderHook(() => useSpeechPlayer());
      const ended = vi.fn();
      const failure = vi.fn();
      const playback = result.current
        .playWithWordTimings(["Bé", "gấp", "máy", "bay", "giấy"], {
          onEnded: ended,
        })
        .catch(failure);
      const audio = await audioAt(0);
      audio.currentTime = 0.79;
      act(() => audio.ontimeupdate?.());
      const lateEnd = audio.onended;
      await act(async () => {
        audio.paused = true;
        if (delivery === "pause") audio.onpause?.();
      });
      await waitFor(
        () =>
          expect(failure).toHaveBeenCalledWith(
            expect.objectContaining({ name: "PartialPlaybackError" }),
          ),
        { timeout: 950 },
      );
      await playback;
      expect(result.current.isPlaying).toBe(false);
      expect(audio.src).toBe("");
      act(() => lateEnd?.());
      expect(ended).not.toHaveBeenCalled();
      expect(audio.play).toHaveBeenCalledOnce();
      expect(AudioFixture.instances).toHaveLength(1);
    },
  );

  it("ignores old pause events while the current clip is playing and accepts the natural pause at the end", async () => {
    const { result } = renderHook(() => useSpeechPlayer());
    const onEnded = vi.fn();
    const playing = result.current.play("giấy", { onEnded });
    const audio = await audioAt(0);
    audio.currentTime = 0.41;
    act(() => audio.onpause?.());
    expect(audio.paused).toBe(false);
    act(() => {
      audio.currentTime = audio.duration;
      audio.paused = true;
      audio.ended = true;
      audio.onpause?.();
      audio.onended?.();
    });
    await playing;
    expect(onEnded).toHaveBeenCalledOnce();
  });

  it("pauses and resumes from the same media time without another synthesis", async () => {
    const { result } = renderHook(() => useSpeechPlayer());
    const onWordChange = vi.fn();
    const playback = result.current.playWithWordTimings(["Bé", "học"], {
      onWordChange,
    });
    const audio = await audioAt(0);
    audio.currentTime = 0.4;
    act(() => result.current.pause());
    expect(result.current.isPaused).toBe(true);
    expect(audio.paused).toBe(true);
    await act(async () => result.current.resume());
    expect(audio.currentTime).toBe(0.4);
    expect(studio.synthesizeTimed).toHaveBeenCalledOnce();
    expect(audio.play).toHaveBeenCalledTimes(2);
    act(() => audio.finish());
    await playback;
  });

  it("stops the entire queue and ignores a retained callback from the old page", async () => {
    const { result } = renderHook(() => useSpeechPlayer());
    const onEnded = vi.fn();
    const first = result.current
      .playWithWordTimings(Array(801).fill("bé"), { onEnded })
      .catch((error: unknown) => error);
    const audio = await audioAt(0);
    const staleEnd = audio.onended;
    act(() => {
      result.current.stop();
      result.current.stop();
    });
    expect(await first).toMatchObject({ name: "AbortError" });
    const second = result.current.play("mới");
    const next = await audioAt(1);
    act(() => staleEnd?.());
    expect(onEnded).not.toHaveBeenCalled();
    expect(result.current.isPlaying).toBe(true);
    act(() => next.finish());
    await second;
  });

  it("aborts a pending generation immediately and never plays a late response", async () => {
    let complete!: (speech: TimedSpeech) => void;
    studio.synthesizeTimed.mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    const { result } = renderHook(() => useSpeechPlayer());
    const playback = result.current
      .playWithWordTimings(["bé"], {})
      .catch((error: unknown) => error);
    await waitFor(() => expect(studio.synthesizeTimed).toHaveBeenCalledOnce());
    const signal = studio.synthesizeTimed.mock.calls[0][1]
      .signal as AbortSignal;
    act(() => result.current.stop());
    expect(await playback).toMatchObject({ name: "AbortError" });
    expect(signal.aborted).toBe(true);
    await act(async () => {
      complete(timed(["bé"]));
    });
    expect(AudioFixture.instances).toHaveLength(0);
    expect(synthesis.speak).not.toHaveBeenCalled();
  });

  it("prefers the locked-voice short fallback when timed synthesis fails", async () => {
    vi.stubGlobal("SpeechSynthesisUtterance", class {});
    synthesis.speak.mockImplementationOnce(() => {
      throw new Error("Unexpected browser voice switch");
    });
    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: { available: true, stt_ready: true, tts_ready: true },
      google: {
        stt_configured: false,
        tts_configured: false,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    });
    studio.synthesizeTimed.mockRejectedValueOnce(
      new Error("Timed unavailable"),
    );
    const { result } = renderHook(() => useSpeechPlayer());
    const fallback = vi.fn(async () => {});
    await result.current.playWithWordTimings(["bé"], {}, fallback);
    expect(fallback).toHaveBeenCalledOnce();
    expect(synthesis.speak).not.toHaveBeenCalled();
    synthesis.speak.mockReset();
  });

  it("does not speak with a non-Vietnamese browser voice during an outage", async () => {
    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleTtsFallback: true,
    });
    vi.stubGlobal("SpeechSynthesisUtterance", class {});
    synthesis.getVoices.mockReturnValue([
      { lang: "en-US", localService: true },
    ]);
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
    // Worker is down — synthesize must reject so play() throws instead of hanging
    speech.synthesize.mockRejectedValueOnce(
      new Error("local worker unavailable"),
    );
    const { result } = renderHook(() => useSpeechPlayer());
    await expect(result.current.play("Bé đọc sách.")).rejects.toThrow();
    expect(speech.synthesize).not.toHaveBeenCalled();
    expect(synthesis.getVoices).not.toHaveBeenCalled();
    expect(synthesis.speak).not.toHaveBeenCalled();
    expect(result.current.fallbackNotice).toMatch(/không tự đổi giọng/i);
  });

  it("does not replay a chunk automatically after an error partway through audio", async () => {
    const { result } = renderHook(() => useSpeechPlayer());
    const playback = result.current
      .playWithWordTimings(["bé"], {})
      .catch((error: unknown) => error);
    const audio = await audioAt(0);
    audio.currentTime = 0.5;
    act(() => audio.onerror?.());
    expect(await playback).toBeInstanceOf(Error);
    expect(synthesis.speak).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
  });

  it("rejects timing beyond decoded audio duration before emitting word highlights", async () => {
    studio.synthesizeTimed.mockResolvedValueOnce({
      ...timed(["bé"]),
      words: [{ index: 0, start: 0, end: 9 }],
    });
    const { result } = renderHook(() => useSpeechPlayer());
    const onWordChange = vi.fn();
    const fallback = vi.fn();
    await result.current.playWithWordTimings(
      ["bé"],
      { onWordChange },
      fallback,
    );
    expect(fallback).toHaveBeenCalledOnce();
    expect(onWordChange).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
  });

  it("isolates short & timed caches by (provider, voiceId, modelVersion, speed, NFC text) including Vietnamese tones", async () => {
    const { result } = renderHook(() => useSpeechPlayer());
    act(() =>
      setSpeechPreferences({ voiceId: "local_north_truc_ly", speed: 1.0 }),
    );

    // 1. "mốt" vs "một" vs "mót" must NEVER share cache entries!
    for (const [idx, word] of ["mốt", "một", "mót"].entries()) {
      const p = result.current.play(word, { wordSample: true });
      const a = await audioAt(idx);
      act(() => a.finish());
      await p;
    }
    expect(speech.synthesize).toHaveBeenCalledTimes(3);

    // 2. Replaying "mốt" with same voice + modelVersion + speed hits cache
    const pHit = result.current.play("mốt", { wordSample: true });
    const aHit = await audioAt(3);
    act(() => aHit.finish());
    await pHit;
    expect(speech.synthesize).toHaveBeenCalledTimes(3);

    // 3. Upgrading modelVersion invalidates cache and synthesizes fresh audio
    act(() =>
      setVoicePolicyPreferences({
        modelVersion: "vieneu-v3-turbo-onnx-fp32-3.9.0",
      }),
    );
    const pVer = result.current.play("mốt", { wordSample: true });
    const aVer = await audioAt(4);
    act(() => aVer.finish());
    await pVer;
    expect(speech.synthesize).toHaveBeenCalledTimes(4);

    // 4. Changing speed applies speed ONCE at synthesis (playbackRate remains 1)
    const fallbackBlob = new Blob(["wav-2"], { type: "audio/wav" });
    setSynthesizedAudioMeta(fallbackBlob, {
      resolvedVoiceId: "local_central_ngoc_tran",
      usedFallbackVoice: false,
    });
    speech.synthesize.mockResolvedValueOnce(fallbackBlob);
    act(() =>
      setSpeechPreferences({
        voiceId: "local_central_ngoc_tran",
        speed: 1.15,
      }),
    );
    const pSpd = result.current.play("mốt", { wordSample: true });
    const aSpd = await audioAt(5);
    expect(aSpd.playbackRate).toBe(1);
    expect(speech.synthesize.mock.calls.at(-1)?.[1]).toMatchObject({
      voiceId: "local_central_ngoc_tran",
      speed: 1.15,
    });
    act(() => aSpd.finish());
    await pSpd;
  });

  it("applies per-utterance speedScale on the same locked voice without mutating saved preferences", async () => {
    setSpeechPreferences({ voiceId: "local_north_ngoc_linh", speed: 1.0 });
    const { result } = renderHook(() => useSpeechPlayer());

    const slowWord = result.current.play("mốt", {
      wordSample: true,
      speedScale: 0.85,
    });
    const a0 = await audioAt(0);
    expect(a0.playbackRate).toBe(1);
    expect(speech.synthesize).toHaveBeenLastCalledWith(
      "mốt",
      expect.objectContaining({
        voiceId: "local_north_ngoc_linh",
        speed: 0.85,
        wordSample: true,
      }),
    );
    act(() => a0.finish());
    await slowWord;

    const normalPhrase = result.current.play("Hai mươi mốt bông hoa.");
    const a1 = await audioAt(1);
    expect(speech.synthesize).toHaveBeenLastCalledWith(
      "Hai mươi mốt bông hoa.",
      expect.objectContaining({
        voiceId: "local_north_ngoc_linh",
        speed: 1.0,
      }),
    );
    act(() => a1.finish());
    await normalPhrase;
  });

  it.each([
    ["step", "other"],
    ["step", "flag"],
    ["step", "same"],
    ["wav", "other"],
    ["wav", "flag"],
    ["wav", "same"],
  ] as const)(
    "keeps the selected speaker on manual spelling fallback %s with %s voice",
    async (route, variant) => {
      const voiceId = "local_north_truc_ly";
      const plan = buildPhonicsLesson("giấy");
      if (!plan.supported) throw new Error("Expected a spelling lesson");
      setCachedVoiceEngineHealth({
        local: { available: true, tts_ready: true },
        google: { tts_configured: false },
      } as never);
      lockSessionVoice("manual-spelling-retry", { voiceId });
      const player = new TtsPlayback(
        speech as unknown as SpeechService,
        studio as unknown as VoiceStudioService,
      );
      const decode = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
      if (route === "wav")
        decode.mockRejectedValueOnce(new Error("unsupported codec"));
      vi.stubGlobal(
        "Audio",
        class extends AudioFixture {
          constructor(src: string) {
            super(src);
            this.play.mockImplementation(async () => {
              await decode();
              this.ended = true;
            });
          }
        },
      );
      const wav = new Blob(["retry"], { type: "audio/wav" });
      const resolvedVoiceId =
        variant === "other" ? "local_north_ngoc_linh" : voiceId;
      setSynthesizedAudioMeta(wav, {
        resolvedVoiceId,
        usedFallbackVoice: variant === "flag",
      });
      if (route === "step") {
        speech.synthesizePhonics.mockRejectedValueOnce(
          new Error("worker busy"),
        );
        speech.synthesize.mockResolvedValue(wav);
      } else {
        const timing = {
          durationSeconds: 2,
          stepTimings: plan.steps.map((step, i) => ({
            id: step.id,
            index: i,
            start: (2 * i) / plan.steps.length,
            end: (2 * (i + 1)) / plan.steps.length,
          })),
        };
        speech.synthesizePhonics
          .mockResolvedValueOnce({
            ...timing,
            audio: new Blob(["broken"], { type: "audio/mpeg" }),
            resolvedVoiceId: voiceId,
          })
          .mockResolvedValueOnce({ ...timing, audio: wav, resolvedVoiceId });
      }
      const onPlay = vi.fn();
      const onStepChange = vi.fn();
      const onEnded = vi.fn();
      try {
        const outcome = await player
          .playPhonicsLesson(plan, {
            manualRequestAt: performance.now(),
            cacheScope: "PRIVATE",
            isPrivateBook: true,
            onPlay,
            onStepChange,
            onEnded,
          })
          .catch((error: unknown) => error);
        if (route === "wav")
          expect(speech.synthesizePhonics).toHaveBeenNthCalledWith(
            2,
            expect.any(Array),
            expect.objectContaining({ audioFormat: "wav", voiceId }),
          );
        else
          expect(speech.synthesize).toHaveBeenCalledWith(
            plan.steps[0].spokenText,
            expect.objectContaining({ phonicsStep: true, voiceId }),
          );
        if (variant === "same") {
          expect(outcome).toBeUndefined();
          expect(onPlay).toHaveBeenCalled();
          expect(onEnded).toHaveBeenCalledOnce();
        } else {
          expect(decode).toHaveBeenCalledTimes(route === "wav" ? 1 : 0);
          expect(outcome).toBeInstanceOf(Error);
          expect(onPlay).not.toHaveBeenCalled();
          expect(onStepChange).not.toHaveBeenCalled();
          expect(onEnded).not.toHaveBeenCalled();
        }
        expect(synthesis.speak).not.toHaveBeenCalled();
      } finally {
        player.dispose();
      }
    },
  );

  it("plays audio/mpeg directly and falls back to WAV if compressed TTS decode fails", async () => {
    const mp3Blob = new Blob(["fake-mp3"], { type: "audio/mpeg" });
    const wavBlob = new Blob(["fake-wav"], { type: "audio/wav" });
    speech.synthesize
      .mockResolvedValueOnce(mp3Blob)
      .mockResolvedValueOnce(wavBlob);

    const { result } = renderHook(() => useSpeechPlayer());
    const playPromise = result.current.play("Xin chào bé yêu.");

    // First attempt receives audio/mpeg and hits WebView decode error before start
    const mp3Audio = await audioAt(0);
    act(() => {
      mp3Audio.onerror?.();
    });

    // Player automatically re-requests explicit audioFormat: "wav" and completes cleanly
    const wavAudio = await audioAt(1);
    expect(speech.synthesize).toHaveBeenNthCalledWith(
      2,
      "Xin chào bé yêu.",
      expect.objectContaining({ audioFormat: "wav" }),
    );
    act(() => wavAudio.finish());
    await playPromise;
  });

  it("rejects unavailable TTS with zero speechSynthesis calls when browser has no Vietnamese voice", async () => {
    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: { available: true, stt_ready: true, tts_ready: true },
      google: {
        stt_configured: false,
        tts_configured: false,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    });
    synthesis.getVoices.mockReturnValueOnce([
      { lang: "en-US", localService: true } as SpeechSynthesisVoice,
    ]);
    speech.synthesize.mockRejectedValue(new Error("LOCAL_TTS_UNAVAILABLE"));
    const { result } = renderHook(() => useSpeechPlayer());

    await expect(result.current.play("Xin chào bé yêu.")).rejects.toThrow();
    expect(synthesis.speak).not.toHaveBeenCalled();
  });

  it("scales audio.playbackRate on speed-fallback cache hits and keeps timed word highlights synced", async () => {
    expect(computeEffectivePlaybackRate(0.9, 0.9)).toBe(1);
    expect(computeEffectivePlaybackRate(0.9, 1.0)).toBeCloseTo(0.9, 5);
    expect(computeEffectivePlaybackRate(0.7, 1.2)).toBeCloseTo(0.7 / 1.2, 5);
    expect(computeEffectivePlaybackRate(0.4, 1.2)).toBe(0.5);
    expect(computeEffectivePlaybackRate(2.5, 1.0)).toBe(2.0);

    setSpeechPreferences({ voiceId: "local_north_truc_ly", speed: 0.9 });
    const cachedWordBlob = new Blob(["cached-1p00-mp3"], {
      type: "audio/mpeg",
    });
    setSynthesizedAudioMeta(cachedWordBlob, {
      resolvedVoiceId: "local_north_truc_ly",
      usedFallbackVoice: false,
      provider: "precomputed_cache",
      cachedSpeed: 1.0,
    });
    speech.synthesize.mockResolvedValueOnce(cachedWordBlob);

    const { result } = renderHook(() => useSpeechPlayer());
    const wordPlay = result.current.play("mèo", { wordSample: true });
    const wordAudio = await audioAt(0);
    expect(wordAudio.playbackRate).toBeCloseTo(0.9, 5);
    expect(wordAudio.defaultPlaybackRate).toBeCloseTo(0.9, 5);
    expect(wordAudio.preservesPitch).toBe(true);
    act(() => wordAudio.finish());
    await wordPlay;

    // Timed speech at requested 0.90 hitting 1.00 cache applies 0.90 playbackRate & keeps word timings synced
    AudioFixture.nextDuration = 1.2;
    const cachedTimed: TimedSpeech = {
      audio: new Blob(["cached-page-1p00"], { type: "audio/mpeg" }),
      durationSeconds: 1.2,
      words: [
        { index: 0, start: 0.0, end: 0.5 },
        { index: 1, start: 0.5, end: 1.2 },
      ],
      provider: "precomputed_cache",
      resolvedVoiceId: "local_north_truc_ly",
      cachedSpeed: 1.0,
    };
    studio.synthesizeTimed.mockResolvedValueOnce(cachedTimed);
    const onWordChange = vi.fn();
    const timedPlay = result.current.playWithWordTimings(["Con", "mèo."], {
      text: "Con mèo.",
      onWordChange,
    });
    const timedAudio = await audioAt(1);
    expect(timedAudio.playbackRate).toBeCloseTo(0.9, 5);
    timedAudio.currentTime = 0.6;
    act(() => timedAudio.ontimeupdate?.());
    expect(onWordChange).toHaveBeenLastCalledWith(1);
    act(() => timedAudio.finish());
    await timedPlay;
  });

  it("keeps explicit family glossary audio private even with a teaching voice", async () => {
    const { result } = renderHook(() => useSpeechPlayer());
    const play = result.current.play("Mẹ cùng em đọc sách.", {
      coaching: true,
      cacheScope: "PRIVATE",
      isPrivateBook: true,
      bypassSessionLock: true,
    });
    const audio = await audioAt(0);
    const sent = speech.synthesize.mock.calls.at(-1)?.[1];
    act(() => audio.finish());
    await play;
    expect(sent).toMatchObject({
      cacheScope: "PRIVATE",
      isPrivateBook: true,
    });
  });

  it("prioritizes shared COACHING scope over isPrivateBook in resolveCacheMeta while keeping private book text isolated", async () => {
    const { result } = renderHook(() => useSpeechPlayer());
    act(() => {
      result.current.setCacheContext?.({
        bookId: "private-book-1",
        pageId: "private-page-1",
        pageRevisionId: "private-rev-1",
        isPrivateBook: true,
      });
    });

    const coachPlay = result.current.play("Cô đọc mẫu cho con nhé.", {
      coaching: true,
    });
    const coachAudio = await audioAt(0);
    const coachCallOptions = speech.synthesize.mock.calls.at(-1)?.[1];
    expect(coachCallOptions).toMatchObject({
      cacheScope: "COACHING",
      isPrivateBook: false,
    });
    expect(coachCallOptions).not.toHaveProperty("bookId");
    expect(coachCallOptions).not.toHaveProperty("pageId");
    expect(coachCallOptions).not.toHaveProperty("pageRevisionId");
    act(() => coachAudio.finish());
    await coachPlay;

    const privWordPlay = result.current.play("mèo", { wordSample: true });
    const privWordAudio = await audioAt(1);
    expect(speech.synthesize.mock.calls.at(-1)?.[1]).toMatchObject({
      cacheScope: "PRIVATE",
      bookId: "private-book-1",
      pageId: "private-page-1",
      pageRevisionId: "private-rev-1",
      isPrivateBook: true,
    });
    act(() => privWordAudio.finish());
    await privWordPlay;
  });

  it("keeps an unavailable offline phonics lesson incomplete while still allowing an explicit whole-word sample", async () => {
    setSpeechPreferences({ voiceId: "local_north_truc_ly", speed: 0.9 });
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get: () => false,
    });
    const plan = buildPhonicsLesson("mốt");
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    speech.synthesizePhonics.mockRejectedValueOnce(
      Object.assign(new Error("LOCAL_VOICE_UNCONFIGURED"), {
        status: 503,
        code: "TTS_UNAVAILABLE",
      }),
    );
    const cachedWordBlob = new Blob(["cached-mot-1p00"], {
      type: "audio/mpeg",
    });
    setSynthesizedAudioMeta(cachedWordBlob, {
      resolvedVoiceId: "local_north_truc_ly",
      usedFallbackVoice: false,
      provider: "precomputed_cache",
      cachedSpeed: 1.0,
    });
    speech.synthesize.mockResolvedValueOnce(cachedWordBlob);
    const onStepChange = vi.fn();
    const onEnded = vi.fn();
    const { result } = renderHook(() => useSpeechPlayer());
    act(() =>
      result.current.setCacheContext?.({
        bookId: "catalog-book-1",
        pageId: "catalog-page-1",
        isPrivateBook: false,
      }),
    );
    try {
      await expect(
        result.current.playPhonicsLesson(plan, {
          cacheScope: "COACHING",
          onStepChange,
          onEnded,
        }),
      ).rejects.toThrow();
      expect(speech.synthesizePhonics).toHaveBeenCalledOnce();
      expect(speech.synthesize).not.toHaveBeenCalled();
      expect(onStepChange).not.toHaveBeenCalled();
      expect(onEnded).not.toHaveBeenCalled();
      expect(AudioFixture.instances).toHaveLength(0);
      expect(result.current.fallbackNotice).toMatch(
        /chưa sẵn sàng|không tự đổi giọng/i,
      );
      // The separately labelled "Nghe từ" action is still allowed; it must not
      // masquerade as the missing spelling lesson or emit its completion event.
      const sample = result.current.play("mốt", { wordSample: true });
      const audio = await audioAt(0);
      expect(speech.synthesize).toHaveBeenCalledWith(
        "mốt",
        expect.objectContaining({
          wordSample: true,
          voiceId: "local_north_truc_ly",
        }),
      );
      expect(audio.playbackRate).toBeCloseTo(0.9, 5);
      act(() => audio.finish());
      await sample;
      expect(onEnded).not.toHaveBeenCalled();
    } finally {
      delete (navigator as unknown as { onLine?: boolean }).onLine;
    }
  });

  it("plays every step in the selected installed Android voice through a bridge that only replies to speak", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const port: ViReadNativeSpeechPort = {
      onmessage: null,
      postMessage: vi.fn((raw: string) => {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        sent.push(msg);
        if (msg.action === "speak") {
          const reqId = String(msg.requestId);
          queueMicrotask(() => {
            port.onmessage?.({
              data: JSON.stringify({ type: "tts_start", requestId: reqId }),
            });
            port.onmessage?.({
              data: JSON.stringify({ type: "tts_done", requestId: reqId }),
            });
          });
        }
      }),
    };
    const win = window as unknown as {
      ViReadNativeSpeech?: ViReadNativeSpeechPort;
    };
    win.ViReadNativeSpeech = port;
    resetAndroidNativeSpeechBridgeForTests();

    try {
      const plan = buildPhonicsLesson("mốt");
      expect(plan.supported).toBe(true);
      if (!plan.supported) return;

      setSpeechPreferences({ voiceId: "local_north_thien_minh", speed: 0.9 });
      lockSessionVoice("android-lock-test", {
        voiceId: "local_north_truc_ly",
        speed: 1.2,
        forceUpdate: true,
      });
      speech.synthesizePhonics.mockRejectedValueOnce(
        Object.assign(new Error("LOCAL_VOICE_UNCONFIGURED"), {
          status: 503,
          code: "TTS_UNAVAILABLE",
        }),
      );

      const onEnded = vi.fn();
      const { result } = renderHook(() => useSpeechPlayer());
      await result.current.playPhonicsLesson(plan, {
        cacheScope: "COACHING",
        onEnded,
      });
      const speakMsgs = sent.filter((m) => m.action === "speak");
      expect(speakMsgs.length).toBe(plan.steps.length);
      for (const msg of speakMsgs) {
        expect(msg.voiceGender).toBe("male");
        expect(msg.rate).toBe(0.9);
      }
      expect(onEnded).toHaveBeenCalledOnce();
      expect(speech.synthesizePhonics).not.toHaveBeenCalled();
      expect(speech.synthesize).not.toHaveBeenCalled();
      expect(synthesis.speak).not.toHaveBeenCalled();
    } finally {
      releaseSessionVoiceLock("android-lock-test");
      resetAndroidNativeSpeechBridgeForTests();
      delete win.ViReadNativeSpeech;
    }
  });

  it.each(["combined", "steps"] as const)(
    "never reports a late audio.play acknowledgment for manual %s spelling before the timer wakes",
    async (path) => {
      const voiceId = "local_north_truc_ly";
      setSpeechPreferences({ voiceId });
      const plan = buildPhonicsLesson("giấy");
      if (!plan.supported) throw new Error("Expected a lesson");
      const start = performance.now();
      const clock = vi.spyOn(performance, "now").mockReturnValue(start);
      vi.stubGlobal(
        "Audio",
        class extends AudioFixture {
          constructor(src: string) {
            super(src);
            this.play.mockImplementation(async () => {
              this.paused = false;
              // Media resolves after a busy main thread, before the timeout task.
              clock.mockReturnValue(start + 4001);
            });
          }
        },
      );
      const player = new TtsPlayback(
        speech as unknown as SpeechService,
        studio as unknown as VoiceStudioService,
      );
      const states: string[] = [];
      const unsubscribe = player.subscribe(() =>
        states.push(player.getState()),
      );
      const onStepChange = vi.fn();
      const onPlay = vi.fn();
      const onEnded = vi.fn();
      const clip = new Blob(["voice-" + path], { type: "audio/wav" });
      setSynthesizedAudioMeta(clip, {
        resolvedVoiceId: voiceId,
        usedFallbackVoice: false,
      });
      if (path === "combined") {
        speech.synthesizePhonics.mockResolvedValueOnce({
          audio: clip,
          resolvedVoiceId: voiceId,
          durationSeconds: 2,
          stepTimings: plan.steps.map((step, i) => ({
            id: step.id,
            index: i,
            start: (2 * i) / plan.steps.length,
            end: (2 * (i + 1)) / plan.steps.length,
          })),
        });
      } else {
        speech.synthesizePhonics.mockRejectedValueOnce(
          Object.assign(new Error("worker busy"), {
            status: 503,
            code: "TTS_UNAVAILABLE",
            providerCode: "LOCAL_TTS_BUSY",
          }),
        );
        speech.synthesize.mockResolvedValue(clip);
      }
      try {
        await expect(
          player.playPhonicsLesson(plan, {
            manualRequestAt: start,
            onStepChange,
            onPlay,
            onEnded,
            pageRevisionId: "late-start-" + path,
            cacheScope: "CATALOG",
          }),
        ).rejects.toMatchObject({ name: "TimeoutError" });
        expect(AudioFixture.instances[0]?.play).toHaveBeenCalledOnce();
        expect.soft(onStepChange).not.toHaveBeenCalled();
        expect.soft(states).not.toContain("playing");
        expect(onPlay).not.toHaveBeenCalled();
        expect(onEnded).not.toHaveBeenCalled();
        expect(AudioFixture.instances.every((a) => a.paused)).toBe(true);
      } finally {
        unsubscribe();
        player.dispose();
        clock.mockRestore();
      }
    },
  );

  it("does not replay phonics via Android native TTS if a complete-step fallback started and errored mid-playback", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const port: ViReadNativeSpeechPort = {
      onmessage: null,
      postMessage: vi.fn((raw: string) => {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        sent.push(msg);
      }),
    };
    const win = window as unknown as {
      ViReadNativeSpeech?: ViReadNativeSpeechPort;
    };
    win.ViReadNativeSpeech = port;
    resetAndroidNativeSpeechBridgeForTests();
    const player = new TtsPlayback(
      speech as unknown as SpeechService,
      studio as unknown as VoiceStudioService,
    );

    try {
      lockSessionVoice("android-partial-lock-test", {
        voiceId: "local_north_truc_ly",
        forceUpdate: true,
      });
      setVoicePolicyPreferences({
        providerMode: "local_with_google_fallback",
        allowGoogleTtsFallback: false,
      });
      const plan = buildPhonicsLesson("mốt");
      expect(plan.supported).toBe(true);
      if (!plan.supported) return;

      // A transient phonics endpoint error falls back to each actual spelling step in the same voice.
      speech.synthesizePhonics.mockRejectedValueOnce(
        Object.assign(new Error("worker busy"), {
          status: 503,
          code: "TTS_UNAVAILABLE",
          providerCode: "LOCAL_TTS_BUSY",
        }),
      );
      const cachedWordBlob = new Blob(["cached-mot-partial"], {
        type: "audio/mpeg",
      });
      speech.synthesize.mockResolvedValueOnce(cachedWordBlob);

      const playback = player.playPhonicsLesson(plan, {
        cacheScope: "COACHING",
      });
      const rejection = expect(playback).rejects.toThrow();
      const startedAudio = await audioAt(0);
      startedAudio.currentTime = 0.4;
      act(() => {
        startedAudio.onerror?.();
      });

      await rejection;
      expect(speech.synthesize).toHaveBeenCalledWith(
        plan.steps[0].spokenText,
        expect.objectContaining({
          phonicsStep: true,
          voiceId: "local_north_truc_ly",
        }),
      );
      expect(sent.filter((m) => m.action === "speak")).toHaveLength(0);
    } finally {
      player.dispose();
      releaseSessionVoiceLock("android-partial-lock-test");
      resetAndroidNativeSpeechBridgeForTests();
      delete win.ViReadNativeSpeech;
    }
  });

  it("evicts undecodable cached step audio and retries the complete phonics lesson", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const port: ViReadNativeSpeechPort = {
      onmessage: null,
      postMessage: vi.fn((raw: string) => {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        sent.push(msg);
      }),
    };
    const win = window as unknown as {
      ViReadNativeSpeech?: ViReadNativeSpeechPort;
    };
    win.ViReadNativeSpeech = port;
    resetAndroidNativeSpeechBridgeForTests();
    const player = new TtsPlayback(
      speech as unknown as SpeechService,
      studio as unknown as VoiceStudioService,
    );

    try {
      lockSessionVoice("android-evict-lock-test", {
        voiceId: "local_north_truc_ly",
        forceUpdate: true,
      });
      setVoicePolicyPreferences({
        providerMode: "local_with_google_fallback",
        allowGoogleTtsFallback: false,
      });
      const plan = buildPhonicsLesson("mốt");
      expect(plan.supported).toBe(true);
      if (!plan.supported) return;

      speech.synthesizePhonics.mockRejectedValue(
        Object.assign(new Error("worker busy"), {
          status: 503,
          code: "TTS_UNAVAILABLE",
          providerCode: "LOCAL_TTS_BUSY",
        }),
      );
      const badMp3 = new Blob(["corrupt-mp3"], { type: "audio/mpeg" });
      const goodWav = new Blob(["good-wav"], { type: "audio/wav" });
      speech.synthesize
        .mockResolvedValue(goodWav)
        .mockResolvedValueOnce(badMp3);

      const firstPlay = player.playPhonicsLesson(plan, {
        cacheScope: "COACHING",
      });
      const rejection = expect(firstPlay).rejects.toThrow();
      const failedAudio = await audioAt(0);
      failedAudio.currentTime = 0;
      act(() => {
        failedAudio.onerror?.();
      });
      await rejection;

      // Next call refetches fresh audio instead of reusing the evicted bad blob
      const steps: number[] = [];
      const secondPlay = player.playPhonicsLesson(plan, {
        cacheScope: "COACHING",
        onStepChange: (index) => steps.push(index),
      });
      const freshAudio = await audioAt(1);
      for (let index = 0; index < plan.steps.length; index++) {
        await waitFor(() => expect(steps).toHaveLength(index + 1));
        act(() => freshAudio.finish());
      }
      await secondPlay;
      expect(speech.synthesize).toHaveBeenCalledTimes(plan.steps.length + 1);
      expect(speech.synthesize.mock.calls[0][0]).toBe(plan.steps[0].spokenText);
      expect(speech.synthesize.mock.calls[1][0]).toBe(plan.steps[0].spokenText);
      expect(steps).toEqual(plan.steps.map((step) => step.index));
      expect(AudioFixture.instances).toHaveLength(2);
    } finally {
      player.dispose();
      releaseSessionVoiceLock("android-evict-lock-test");
      resetAndroidNativeSpeechBridgeForTests();
      delete win.ViReadNativeSpeech;
    }
  });

  it("applies speed-fallback playbackRate to Tier 1 precomputed catalog URLs when speed differs from URL slug", async () => {
    setSpeechPreferences({ voiceId: "local_north_truc_ly", speed: 0.85 });
    const fetchMock = vi.fn(
      async () =>
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useSpeechPlayer());
    const catalogUrl1p0 =
      "https://cdn.example.test/storage/v1/object/public/viread-catalog-tts/local_north_truc_ly/1.0/abc123.mp3";

    const playPromise = result.current.play("Hoa thơm ngát.", {
      precomputedAudioUrl: catalogUrl1p0,
    });
    const tier1PlayAudio = await audioAt(0);
    expect(tier1PlayAudio.playbackRate).toBeCloseTo(0.85, 5);
    expect(tier1PlayAudio.preservesPitch).toBe(true);
    act(() => tier1PlayAudio.finish());
    await playPromise;

    const timedPromise = result.current.playWithWordTimings(
      ["Hoa", "thơm", "ngát."],
      {
        text: "Hoa thơm ngát.",
        precomputedAudioUrl: catalogUrl1p0,
      },
    );
    const tier1TimedAudio = await audioAt(1);
    expect(tier1TimedAudio.playbackRate).toBeCloseTo(0.85, 5);
    expect(tier1TimedAudio.preservesPitch).toBe(true);
    act(() => tier1TimedAudio.finish());
    await timedPromise;

    // URL without an explicit decimal speed slug keeps playbackRate = 1
    const customUrl = "https://cdn.example.test/books/1/custom.mp3";
    const customPromise = result.current.play("Hoa thơm ngát.", {
      precomputedAudioUrl: customUrl,
    });
    const customAudio = await audioAt(2);
    expect(customAudio.playbackRate).toBe(1);
    act(() => customAudio.finish());
    await customPromise;
  });

  it("preserves elevenlabs health metadata in fetchVoiceEngineHealth", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "http://127.0.0.1:8000");
    const tokenSpy = vi
      .spyOn(browserAuth, "getBrowserAccessToken")
      .mockResolvedValue("test-access-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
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
              elevenlabs: {
                configured: true,
                stt_configured: true,
                tts_configured: true,
                stt_cooldown: false,
                tts_cooldown: false,
                error_code: null,
                model_id: "eleven_v3",
                voice_id: "el_female_1",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );

    try {
      resetVoiceEngineStatus();
      const health = await fetchVoiceEngineHealth();
      expect(health?.elevenlabs).toEqual({
        configured: true,
        stt_configured: true,
        tts_configured: true,
        stt_cooldown: false,
        tts_cooldown: false,
        error_code: null,
        model_id: "eleven_v3",
        voice_id: "el_female_1",
      });
    } finally {
      tokenSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("uses the requested regional cache and keeps unapproved cloud speech out of local mode", async () => {
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleTtsFallback: false,
      region: "central",
    });
    lockSessionVoice("hosted-offline-first-central", {
      voiceId: "local_central_quang_son",
      speed: 0.9,
      region: "central",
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

    const { result } = renderHook(() => useSpeechPlayer());

    // Coaching audio resolves from the regional cache.
    const coachPlay = result.current.play("Thầy đọc mẫu cho con nghe nhé.", {
      coaching: true,
    });
    const coachAudio = await audioAt(0);
    act(() => coachAudio.finish());
    await coachPlay;
    expect(speech.synthesize).toHaveBeenCalledTimes(1);
    expect(synthesis.speak).not.toHaveBeenCalled();

    // Book page timed audio also queries backend cache FIRST
    const pagePlay = result.current.playWithWordTimings(["Mặt", "trời"], {
      bookId: "book-central-1",
      pageId: "page-1",
    });
    const pageAudio = await audioAt(1);
    act(() => pageAudio.finish());
    await pagePlay;
    expect(studio.synthesizeTimed).toHaveBeenCalledTimes(1);
    expect(synthesis.speak).not.toHaveBeenCalled();

    // Configured cloud synthesis still needs the user's TTS opt-in.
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
      elevenlabs: {
        configured: true,
        stt_configured: true,
        tts_configured: true,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    });
    speech.synthesize.mockRejectedValueOnce(
      Object.assign(new Error("LOCAL_VOICE_UNCONFIGURED"), { status: 503 }),
    );
    await expect(
      result.current.play("Câu không nằm trong cache."),
    ).rejects.toThrow(/Giọng đọc trên máy/);
    expect(speech.synthesize).toHaveBeenCalledTimes(2);
    expect(speech.synthesize.mock.lastCall?.[1]).toMatchObject({
      voiceId: "local_central_quang_son",
    });
    expect(synthesis.speak).not.toHaveBeenCalled();
  });

  it("never switches to Browser TTS mid-utterance after chunk 1 already played via backend audio", async () => {
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleTtsFallback: false,
    });
    lockSessionVoice("no-mid-utterance-switch", {
      voiceId: "local_north_truc_ly",
      forceUpdate: true,
    });
    speech.synthesize
      .mockResolvedValueOnce(new Blob(["chunk-1"], { type: "audio/wav" }))
      .mockRejectedValueOnce(
        Object.assign(new Error("LOCAL_VOICE_UNCONFIGURED"), {
          status: 503,
          code: "TTS_UNAVAILABLE",
        }),
      );

    // Construct a long 2-chunk text (> SHORT_TTS_MAX_CHARACTERS = 2,500 chars across two sentences)
    const sentence1 = `${"Hôm nay trời rất đẹp và chim hót líu lo khắp khu vườn xanh mát. ".repeat(25)}`;
    const sentence2 = `${"Bé cùng bạn dạo chơi dưới ánh nắng dịu nhẹ buổi sáng thật vui. ".repeat(25)}`;

    const { result } = renderHook(() => useSpeechPlayer());
    const playback = result.current.play(`${sentence1}${sentence2}`, {
      coaching: true,
    });
    const firstChunkAudio = await audioAt(0);
    act(() => firstChunkAudio.finish());

    await expect(playback).rejects.toThrow();
    expect(speech.synthesize).toHaveBeenCalledTimes(2);
    expect(synthesis.speak).not.toHaveBeenCalled();
  });

  it("preserves nested reading lock on practice release, preserves male gender on local downgrade, and ignores speed-only switches", () => {
    // 1. Male Google voice downgraded under local_only stays male (Thầy Thiên Minh)
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleTtsFallback: false,
      region: "north",
    });
    setSpeechPreferences({ voiceId: "google_vi_vn_neural2_d", speed: 0.9 });
    const readingLock = lockSessionVoice("reading-main-1");
    expect(readingLock.voiceId).toBe("local_north_thien_minh");
    expect(readingLock.provider).toBe("local");

    // 2. Speed-only update does NOT flag a voice switch
    lockSessionVoice("reading-main-1", { speed: 1.0, forceUpdate: true });
    expect(hasPendingSessionVoiceSwitch("reading-main-1")).toBe(false);

    // 3. Nested practice session lock restores reading-main-1 on release
    lockSessionVoice("practice-nested-1", {
      voiceId: "local_central_quang_son",
      region: "central",
    });
    expect(getActiveSessionVoiceLock()?.sessionId).toBe("practice-nested-1");
    releaseSessionVoiceLock("practice-nested-1");
    expect(getActiveSessionVoiceLock()?.sessionId).toBe("reading-main-1");
    expect(getActiveSessionVoiceLock()?.voiceId).toBe("local_north_thien_minh");

    releaseSessionVoiceLock("reading-main-1");
    expect(getActiveSessionVoiceLock()).toBeNull();
  });
});
