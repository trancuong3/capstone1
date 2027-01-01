import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpeechService } from "@/lib/api/speech-service";
import type { VoiceStudioService } from "@/lib/api/voice-studio-service";
import * as wasm from "@/lib/reading/browser-wasm-tts";
import { buildTtsBrowserCacheKey } from "@/lib/reading/tts-audio-cache";
import { buildPhonicsLesson } from "@/lib/reading/phonics-lesson";
import { resetVoiceLockAndPolicyForTests } from "@/lib/reading/session-voice-lock";
import {
  resetSpeechPreferencesCache,
  setSpeechPreferences,
} from "@/lib/reading/speech-preferences";
import {
  resetSharedPhonicsCachesForTests,
  TtsPlayback,
} from "@/lib/reading/tts-playback";
import {
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
} from "@/lib/reading/voice-engine-status";

const southernVoice = "local_south_thuc_doan";
const lesson = buildPhonicsLesson("tròn");

beforeEach(() => {
  localStorage.clear();
  resetSpeechPreferencesCache();
  resetVoiceLockAndPolicyForTests();
  resetVoiceEngineStatus();
  resetSharedPhonicsCachesForTests();
  setSpeechPreferences({ voiceId: southernVoice });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function delayedSpelling() {
  vi.useFakeTimers();
  setCachedVoiceEngineHealth({
    local: { available: true, tts_ready: true },
    google: { tts_configured: false },
  } as never);
  vi.spyOn(wasm, "detectBrowserWasmTtsSupport").mockReturnValue({
    supported: false,
  } as never);
  let deliver!: (voice?: string) => void;
  const speech = vi.fn<NonNullable<SpeechService["synthesizePhonics"]>>(
    (steps) =>
      new Promise((resolve) => {
        // Deliberately ignore cancellation. A late response must be harmless.
        deliver = (voice = southernVoice) =>
          resolve({
            audio: new Blob(["voice"], { type: "audio/wav" }),
            durationSeconds: 5,
            stepTimings: steps.map((s, i) => ({
              id: s.id,
              index: i,
              start: i,
              end: i + 1,
            })),
            resolvedVoiceId: voice,
            region: "south",
            provider: "local",
            modelVersion: "v1",
          });
      }),
  );
  const player = new TtsPlayback(
    { synthesizePhonics: speech, synthesize: vi.fn(), transcribe: vi.fn() },
    { listVoices: vi.fn(), synthesizeTimed: vi.fn() },
  );
  player.setCacheContext({ pageRevisionId: "first" });
  const media = vi
    .spyOn(
      player as unknown as {
        playAudio: (...args: unknown[]) => Promise<number>;
      },
      "playAudio",
    )
    .mockResolvedValue(5);
  return {
    player,
    media,
    speech,
    deliver: (voice?: string) => deliver(voice),
    stop: () => {
      player.dispose();
      vi.useRealTimers();
    },
  };
}

describe("phonics audio integrity", () => {
  it.each([
    { elapsed: 0, limit: 4000, manual: true },
    { elapsed: 320, limit: 3680, manual: true },
    { elapsed: 0, limit: 1800, manual: false },
  ])(
    "waits at most $limit ms for the first spelling clip after a $elapsed ms handoff (tap=$manual)",
    async ({ elapsed, limit, manual }) => {
      const { player, speech, stop } = delayedSpelling();
      if (!lesson.supported) throw new Error("Expected a spelling lesson");
      try {
        const request = player
          .playPhonicsLesson(lesson, {
            ...(manual ? { manualRequestAt: performance.now() - elapsed } : {}),
          })
          .catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(limit - 1);
        const signal = speech.mock.calls[0]?.[1]?.signal;
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(signal?.aborted).toBe(true);
        expect(await request).toMatchObject({ name: "TimeoutError" });
        expect(player.getState()).toBe("error");
      } finally {
        stop();
      }
    },
  );

  it.each(["finish", "stop", "page", "cancel before tap"] as const)(
    "transfers a pending public spelling to the active tap until %s",
    async (action) => {
      if (!lesson.supported) throw new Error("Expected a spelling lesson");
      const { player, media, speech, deliver, stop } = delayedSpelling();
      const preload = new AbortController();
      try {
        const page = {
          bookId: "book",
          pageId: "page",
          pageRevisionId: "first",
        };
        player.setCacheContext(page);
        const prefetch = player.prefetchPhonics(lesson, {
          ...page,
          signal: preload.signal,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(speech).toHaveBeenCalledOnce();
        const requestSignal = speech.mock.calls[0]?.[1]?.signal;
        expect(requestSignal?.aborted).toBe(false);
        if (action === "cancel before tap") {
          preload.abort();
          expect(requestSignal?.aborted).toBe(true);
          deliver();
          await prefetch;
          expect(media).not.toHaveBeenCalled();
          return;
        }
        const playback = player
          .playPhonicsLesson(lesson, { manualRequestAt: performance.now() })
          .catch((error: unknown) => error);
        // Loading in ReadingScreen ends the speculative effect. Only the
        // foreground turn now owns this particular revision and speaker.
        preload.abort();
        expect(requestSignal?.aborted).toBe(false);
        if (action === "stop") player.stop();
        if (action === "page")
          player.setCacheContext({ ...page, pageRevisionId: "second" });
        expect(requestSignal?.aborted).toBe(action !== "finish");
        deliver();
        await prefetch;
        await vi.advanceTimersByTimeAsync(1);
        expect(speech).toHaveBeenCalledOnce();
        if (action === "finish") {
          expect(await playback).toBeUndefined();
          expect(media).toHaveBeenCalledOnce();
        } else {
          expect(await playback).toMatchObject({ name: "AbortError" });
          expect(media).not.toHaveBeenCalled();
        }
      } finally {
        stop();
      }
    },
  );

  it("starts a tapped spelling after 2.71 s and lets the child hear all steps past 4 s", async () => {
    const { player, deliver, stop, media } = delayedSpelling();
    if (!lesson.supported) throw new Error("Expected a spelling lesson");
    const started = vi.fn();
    const ended = vi.fn();
    try {
      media.mockImplementation(async (...args) => {
        (args[4] as (duration: number) => void)(5);
        await new Promise((resolve) => setTimeout(resolve, 5000));
        return 5;
      });
      const request = player
        .playPhonicsLesson(lesson, {
          manualRequestAt: performance.now(),
          onPlay: started,
          onEnded: ended,
        })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(2710);
      deliver();
      await vi.advanceTimersByTimeAsync(0);
      expect(started).toHaveBeenCalledOnce();
      expect(ended).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5000);
      expect(await request).toBeUndefined();
      expect(ended).toHaveBeenCalledOnce();
      expect(media).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });

  it.each(["stop", "revision", "late", "voice"])(
    "does not play or highlight a stale manual spelling response after %s",
    async (reason) => {
      const { player, deliver, stop, media } = delayedSpelling();
      if (!lesson.supported) throw new Error("Expected a spelling lesson");
      const started = vi.fn();
      const ended = vi.fn();
      const highlighted = vi.fn();
      try {
        const request = player
          .playPhonicsLesson(lesson, {
            manualRequestAt: performance.now(),
            onPlay: started,
            onEnded: ended,
            onStepChange: highlighted,
          })
          .catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(reason === "late" ? 4100 : 2200);
        if (reason === "revision")
          player.setCacheContext({ pageRevisionId: "new" });
        if (reason === "stop") player.stop();
        deliver(reason === "voice" ? "local_north_truc_ly" : southernVoice);
        await vi.advanceTimersByTimeAsync(1);
        expect(await request).toBeDefined();
        expect(media).not.toHaveBeenCalled();
        expect(started).not.toHaveBeenCalled();
        expect(ended).not.toHaveBeenCalled();
        expect(highlighted).not.toHaveBeenCalled();
      } finally {
        stop();
      }
    },
  );

  it("does not silently substitute a Northern WASM lesson while warming a selected Southern catalog voice", async () => {
    if (!lesson.supported)
      throw new Error("Expected supported Vietnamese lesson");
    setCachedVoiceEngineHealth({
      local: { available: false, tts_ready: false },
      google: { tts_configured: false },
    } as never);
    vi.spyOn(wasm, "detectBrowserWasmTtsSupport").mockReturnValue({
      supported: true,
    } as never);
    const stream = vi.fn(async () => {});
    vi.spyOn(wasm, "getBrowserWasmTtsClient").mockReturnValue({
      isReady: () => true,
      synthesizePhonicsStream: stream,
    } as never);
    const synthesizePhonics = vi.fn(async () => ({
      audio: new Blob(["wav"], { type: "audio/wav" }),
      durationSeconds: 1,
      stepTimings: [],
    }));
    const player = new TtsPlayback(
      { synthesizePhonics } as unknown as SpeechService,
      {} as VoiceStudioService,
    );
    await player.prefetchPhonics(lesson, { cacheScope: "CATALOG" });
    expect(stream).not.toHaveBeenCalled();
    expect(synthesizePhonics).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ voiceId: southernVoice }),
    );
    player.dispose();
  });

  it("keeps previously unscoped spelling clips out of the browser cache lookup", () => {
    const key = buildTtsBrowserCacheKey({
      kind: "phonics",
      textOrTokens: "giấy",
      voiceId: southernVoice,
      modelVersion: "v1",
      speed: 1,
      scope: "COACHING",
      source: { cacheScope: "COACHING" },
    });
    expect(JSON.parse(key)[0]).not.toBe("voice-v2");
  });

  it("only requests private spelling audio when a scanned page has no book id", async () => {
    if (!lesson.supported) throw new Error("Expected a spelling lesson");
    setCachedVoiceEngineHealth({
      local: { available: true, tts_ready: true },
      google: { tts_configured: false },
    } as never);
    const synthesizePhonics = vi.fn(async () => {
      throw new Error("Request captured");
    });
    const player = new TtsPlayback(
      { synthesizePhonics } as unknown as SpeechService,
      {} as VoiceStudioService,
    );
    try {
      const options = { isPrivateBook: true, cacheScope: "PRIVATE" as const };
      await player.prefetchPhonics(lesson, options);
      expect(synthesizePhonics).not.toHaveBeenCalled();
      await expect(
        player.playPhonicsLesson(lesson, options),
      ).rejects.toBeDefined();
      expect(synthesizePhonics).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining(options),
      );
    } finally {
      player.dispose();
    }
  });

  it.each([
    { source: "catalog", scope: "CATALOG", isPrivateBook: false },
    { source: "family", scope: "PRIVATE", isPrivateBook: true },
  ] as const)(
    "keeps the $source page revision when spelling a single word without its context phrase",
    async ({ scope, isPrivateBook }) => {
      if (!lesson.supported) throw new Error("Expected a spelling lesson");
      setCachedVoiceEngineHealth({
        local: { available: true, tts_ready: true },
        google: { tts_configured: false },
      } as never);
      const synthesizePhonics = vi.fn<
        NonNullable<SpeechService["synthesizePhonics"]>
      >(async (steps) => ({
        audio: new Blob(["audio"], { type: "audio/wav" }),
        durationSeconds: 1,
        stepTimings: steps.map((s, index) => ({
          id: s.id,
          index,
          start: index / steps.length,
          end: (index + 1) / steps.length,
        })),
        provider: "local",
        resolvedVoiceId: southernVoice,
        region: "south",
        modelVersion: "v1",
      }));
      const player = new TtsPlayback(
        { synthesizePhonics, synthesize: vi.fn(), transcribe: vi.fn() },
        { listVoices: vi.fn(), synthesizeTimed: vi.fn() },
      );
      vi.spyOn(
        player as unknown as { playAudio: () => Promise<number> },
        "playAudio",
      ).mockResolvedValue(1);
      const page = {
        bookId: "book-1",
        pageId: "page-1",
        pageRevisionId: "revision-1",
        isPrivateBook,
      };
      try {
        player.setCacheContext(page);
        await player.prefetchPhonics(lesson, { ...page, cacheScope: scope });
        expect(synthesizePhonics).toHaveBeenCalledTimes(isPrivateBook ? 0 : 1);
        await player.playPhonicsLesson(lesson);
        await player.playPhonicsLesson(lesson, { ...page, cacheScope: scope });
        expect(synthesizePhonics).toHaveBeenCalledTimes(isPrivateBook ? 2 : 1);
        for (const [, options] of synthesizePhonics.mock.calls) {
          expect(options).toMatchObject({ ...page, cacheScope: scope });
        }
        const next = { ...page, pageRevisionId: "revision-2" };
        player.setCacheContext(next);
        await player.playPhonicsLesson(lesson);
        expect(synthesizePhonics.mock.calls.at(-1)?.[1]).toMatchObject({
          ...next,
          cacheScope: scope,
        });
      } finally {
        player.dispose();
      }
    },
  );

  it("never reports a complete spelling lesson after only a whole-word fallback could be synthesized", async () => {
    if (!lesson.supported)
      throw new Error("Expected supported Vietnamese lesson");
    setCachedVoiceEngineHealth({
      local: { available: true, tts_ready: true },
      google: { tts_configured: false },
    } as never);
    vi.spyOn(wasm, "detectBrowserWasmTtsSupport").mockReturnValue({
      supported: false,
    } as never);
    const synthesize = vi.fn(async (text: string) => {
      if (text !== lesson.focusSyllable)
        throw new Error("Step audio unavailable");
      return new Blob(["word-only"], { type: "audio/wav" });
    });
    const player = new TtsPlayback(
      {
        synthesizePhonics: vi.fn(async () => {
          throw new Error("Phonics endpoint unavailable");
        }),
        synthesize,
      } as unknown as SpeechService,
      {} as VoiceStudioService,
    );
    vi.spyOn(
      player as unknown as { playAudio: () => Promise<number> },
      "playAudio",
    ).mockResolvedValue(1);
    const ended = vi.fn();
    await expect(
      player.playPhonicsLesson(lesson, { onEnded: ended }),
    ).rejects.toBeDefined();
    expect(ended).not.toHaveBeenCalled();
    expect(
      synthesize.mock.calls.every(([text]) => text !== lesson.focusSyllable),
    ).toBe(true);
    player.dispose();
  });
});
