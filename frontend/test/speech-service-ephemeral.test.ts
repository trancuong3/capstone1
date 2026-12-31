import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createSpeechService,
  type SpeechService,
} from "@/lib/api/speech-service";
import {
  createVoiceStudioService,
  type VoiceStudioService,
} from "@/lib/api/voice-studio-service";
import { buildPhonicsLesson } from "@/lib/reading/phonics-lesson";
import * as ttsAudioCache from "@/lib/reading/tts-audio-cache";
import {
  getSynthesizedAudioMeta,
  setSynthesizedAudioMeta,
} from "@/lib/reading/synthesized-audio-meta";
import { TtsPlayback } from "@/lib/reading/tts-playback";

vi.mock("@/lib/api/browser-auth", () => ({
  getBrowserAccessToken: vi.fn(async () => "ephemeral-test-token"),
  invalidateBrowserTokenCache: vi.fn(),
}));

vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

function makeTinyWavBase64(): string {
  // Minimal 44-byte RIFF WAV header + 4 PCM bytes
  const bytes = new Uint8Array(48);
  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      bytes[offset + i] = str.charCodeAt(i);
    }
  };
  writeAscii(0, "RIFF");
  new DataView(bytes.buffer).setUint32(4, 40, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  new DataView(bytes.buffer).setUint32(16, 16, true);
  new DataView(bytes.buffer).setUint16(20, 1, true);
  new DataView(bytes.buffer).setUint16(22, 1, true);
  new DataView(bytes.buffer).setUint32(24, 16000, true);
  new DataView(bytes.buffer).setUint32(28, 32000, true);
  new DataView(bytes.buffer).setUint16(32, 2, true);
  new DataView(bytes.buffer).setUint16(34, 16, true);
  writeAscii(36, "data");
  new DataView(bytes.buffer).setUint32(40, 4, true);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

describe("Ephemeral TTS Cache Isolation ('chơi xong rồi xóa')", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.restoreAllMocks();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    if (typeof globalThis.indexedDB === "undefined") {
      vi.stubGlobal("indexedDB", {});
    }
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const requested = "local_north_truc_ly";
  const other = "local_south_thao_nguyen";
  const bookVoice = { voiceId: requested, cacheScope: "CATALOG" as const };
  const steps = [{ id: "giay", spokenText: "giấy", pauseAfterMs: 160 }];
  function responseFor(voice: string) {
    return new Response(
      JSON.stringify({
        audio_base64: makeTinyWavBase64(),
        content_type: "audio/wav",
        duration_seconds: 0.5,
        words: [{ index: 0, start: 0, end: 0.5 }],
        step_timings: [{ id: "giay", index: 0, start: 0, end: 0.5 }],
        resolved_voice_id: voice,
        provider: "local",
        region: "north",
        model_version: "v1",
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "X-TTS-Scope": "CATALOG",
        },
      },
    );
  }

  it("uses different browser entries for the same word in a spelling step and a reading sample", async () => {
    const lookup = vi
      .spyOn(ttsAudioCache, "getCachedTtsAudio")
      .mockResolvedValue(null);
    vi.spyOn(ttsAudioCache, "putCachedTtsAudio").mockResolvedValue(true);
    const service = createSpeechService();
    for (const phonicsStep of [false, true, true, false]) {
      fetchMock.mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3]), {
          headers: {
            "Content-Type": "audio/wav",
            "X-Resolved-Voice-Id": requested,
          },
        }),
      );
      await service.synthesize("giấy", {
        ...bookVoice,
        wordSample: true,
        phonicsStep,
      });
    }
    const keys = lookup.mock.calls.map(([key]) => key);
    expect(keys).toHaveLength(4);
    expect(keys[0]).not.toEqual(keys[1]);
    expect(keys[0]).toEqual(keys[3]);
    expect(keys[1]).toEqual(keys[2]);
    expect(JSON.parse(keys[0])[0]).not.toBe("voice-v2");
  });

  it.each([true, false])(
    "does not reuse a reading sample for a fallback spelling step (combined endpoint present=%s)",
    async (combined) => {
      const lesson = buildPhonicsLesson("giấy");
      if (!lesson.supported) throw new Error("Expected a supported lesson");
      const step = { ...lesson.steps.at(-1)!, index: 0, spokenText: "giấy" };
      const synthesize = vi.fn<SpeechService["synthesize"]>(
        async () => new Blob(["one clip"], { type: "audio/wav" }),
      );
      const player = new TtsPlayback(
        {
          synthesize,
          transcribe: vi.fn(),
          ...(combined
            ? {
                synthesizePhonics: vi.fn(async () => {
                  throw new Error("Combined clip unavailable");
                }),
              }
            : {}),
        },
        { listVoices: vi.fn(), synthesizeTimed: vi.fn() },
      );
      vi.spyOn(
        player as unknown as { playAudio: () => Promise<number> },
        "playAudio",
      ).mockResolvedValue(1);
      try {
        player.setCacheContext({
          pageId: "page",
          pageRevisionId: "r1",
          bookId: "one",
        });
        await player.play("giấy", { wordSample: true });
        await player.playPhonicsLesson(
          { ...lesson, steps: [step] },
          { cacheScope: "CATALOG" },
        );
        await player.play("giấy", { wordSample: true });
        expect(
          synthesize.mock.calls.map(([text, o]) => [text, !!o?.phonicsStep]),
        ).toEqual([
          ["giấy", false],
          ["giấy", true],
        ]);
      } finally {
        player.dispose();
      }
    },
  );

  it("ignores legacy narrator keys and binds each cached sample to the requested page revision", async () => {
    const short = vi
      .spyOn(ttsAudioCache, "getCachedTtsAudio")
      .mockResolvedValue(null);
    const timed = vi
      .spyOn(ttsAudioCache, "getCachedTimedTts")
      .mockResolvedValue(null);
    const phonics = vi
      .spyOn(ttsAudioCache, "getCachedPhonicsTts")
      .mockResolvedValue(null);
    vi.spyOn(ttsAudioCache, "putCachedTtsAudio").mockResolvedValue(true);
    vi.spyOn(ttsAudioCache, "putCachedTimedTts").mockResolvedValue(true);
    vi.spyOn(ttsAudioCache, "putCachedPhonicsTts").mockResolvedValue(true);
    const service = createSpeechService();
    const studio = createVoiceStudioService();
    for (const pageRevisionId of ["rev-a", "rev-a", "rev-b"]) {
      fetchMock
        .mockResolvedValueOnce(
          new Response(new Uint8Array([1, 2, 3]), {
            headers: {
              "Content-Type": "audio/wav",
              "X-Resolved-Voice-Id": requested,
            },
          }),
        )
        .mockResolvedValueOnce(responseFor(requested))
        .mockResolvedValueOnce(responseFor(requested));
      const request = {
        ...bookVoice,
        bookId: "book",
        pageId: "page",
        pageRevisionId,
      };
      await service.synthesize("Giấy", { ...request, wordSample: true });
      await studio.synthesizeTimed(["Giấy"], request);
      await service.synthesizePhonics!(steps, request);
    }
    for (const loader of [short, timed, phonics]) {
      const [first, repeat, revised] = loader.mock.calls.map(([key]) => key);
      expect.soft(repeat).toBe(first);
      expect.soft(revised).not.toBe(first);
    }

    // An older release could label bytes from another speaker as the requested
    // one without retaining the actual ID. Its key cannot be trusted on reload.
    for (const kind of ["short", "wordSample"] as const) {
      const legacy = JSON.stringify([
        kind,
        "CATALOG",
        requested,
        "v1",
        1,
        "auto",
        "Giấy",
      ]);
      expect
        .soft(
          ttsAudioCache.buildTtsBrowserCacheKey({
            kind,
            voiceId: requested,
            textOrTokens: "Giấy",
            modelVersion: "v1",
            speed: 1,
          }),
        )
        .not.toBe(legacy);
    }
  });

  it("does not share a live word, page or spelling sample across revised public text", async () => {
    const audio = () => new Blob(["voice"], { type: "audio/wav" });
    const synthesize = vi.fn<SpeechService["synthesize"]>(async () => audio());
    const synthesizeTimed = vi.fn<VoiceStudioService["synthesizeTimed"]>(
      async () => ({
        audio: audio(),
        durationSeconds: 1,
        words: [{ index: 0, start: 0, end: 1 }],
        cachedSpeed: 1,
      }),
    );
    const synthesizePhonics = vi.fn<
      NonNullable<SpeechService["synthesizePhonics"]>
    >(async (parts) => ({
      audio: audio(),
      durationSeconds: 1,
      stepTimings: parts.map((s, i) => ({
        id: s.id,
        index: i,
        start: i / parts.length,
        end: (i + 1) / parts.length,
      })),
      provider: "local",
      resolvedVoiceId: requested,
      region: "north",
      modelVersion: "v1",
    }));
    const player = new TtsPlayback(
      { synthesize, synthesizePhonics, transcribe: vi.fn() },
      { listVoices: vi.fn(), synthesizeTimed },
    );
    vi.spyOn(
      player as unknown as { playAudio: () => Promise<number> },
      "playAudio",
    ).mockResolvedValue(1);
    const lesson = buildPhonicsLesson("giấy trắng");
    if (!lesson.supported) throw new Error("Expected a supported lesson");
    try {
      for (const pageRevisionId of ["rev-a", "rev-a", "rev-b"]) {
        player.setCacheContext({
          bookId: "book",
          pageId: "page",
          pageRevisionId,
        });
        await player.play("giấy", { wordSample: true });
        await player.playWithWordTimings(["Giấy"], { cacheScope: "CATALOG" });
        await player.playPhonicsLesson(lesson, { cacheScope: "CATALOG" });
      }
      for (const service of [synthesize, synthesizeTimed, synthesizePhonics]) {
        expect
          .soft(
            service.mock.calls.map(([, options]) => options?.pageRevisionId),
          )
          .toEqual(["rev-a", "rev-b"]);
      }
    } finally {
      player.dispose();
    }
  });

  it("does not file another narrator under the selected voice when the server omitted its fallback flag", async () => {
    vi.spyOn(ttsAudioCache, "getCachedTtsAudio").mockResolvedValue(null);
    vi.spyOn(ttsAudioCache, "getCachedTimedTts").mockResolvedValue(null);
    vi.spyOn(ttsAudioCache, "getCachedPhonicsTts").mockResolvedValue(null);
    const put = vi
      .spyOn(ttsAudioCache, "putCachedTtsAudio")
      .mockResolvedValue(true);
    const timed = vi
      .spyOn(ttsAudioCache, "putCachedTimedTts")
      .mockResolvedValue(true);
    const phonics = vi
      .spyOn(ttsAudioCache, "putCachedPhonicsTts")
      .mockResolvedValue(true);
    for (const voice of [other, requested]) {
      fetchMock
        .mockResolvedValueOnce(
          new Response(new Uint8Array([1, 3, 9]), {
            status: 200,
            headers: {
              "Content-Type": "audio/wav",
              "X-Resolved-Voice-Id": voice,
            },
          }),
        )
        .mockResolvedValueOnce(responseFor(voice))
        .mockResolvedValueOnce(responseFor(voice));
      const service = createSpeechService();
      const short = await service.synthesize("Giấy", bookVoice);
      const page = await createVoiceStudioService().synthesizeTimed(
        ["Giấy"],
        bookVoice,
      );
      const lesson = await service.synthesizePhonics!(steps, bookVoice);
      const isOther = voice !== requested;
      expect
        .soft(getSynthesizedAudioMeta(short)?.usedFallbackVoice)
        .toBe(isOther);
      expect.soft(page.usedFallbackVoice).toBe(isOther);
      expect
        .soft(getSynthesizedAudioMeta(lesson.audio)?.usedFallbackVoice)
        .toBe(isOther);
      for (const writer of [put, timed, phonics])
        expect.soft(writer).toHaveBeenCalledTimes(isOther ? 0 : 1);
    }
    expect(put.mock.calls[0][0]).toMatchObject({ resolvedVoiceId: requested });
  });

  it("ignores old cached responses belonging to another narrator across word, page and spelling", async () => {
    const audio = new Blob(["old"], { type: "audio/wav" });
    const meta = {
      resolvedVoiceId: other,
      usedFallbackVoice: false,
      provider: "local",
      region: "south",
      modelVersion: "v1",
      cachedSpeed: 1,
    };
    setSynthesizedAudioMeta(audio, meta);
    vi.spyOn(ttsAudioCache, "getCachedTtsAudio").mockResolvedValue(audio);
    vi.spyOn(ttsAudioCache, "getCachedTimedTts").mockResolvedValue({
      ...meta,
      audio,
      durationSeconds: 0.5,
      words: [{ index: 0, start: 0, end: 0.5 }],
    });
    vi.spyOn(ttsAudioCache, "getCachedPhonicsTts").mockResolvedValue({
      ...meta,
      audio,
      durationSeconds: 0.5,
      stepTimings: [{ id: "giay", index: 0, start: 0, end: 0.5 }],
    });
    vi.spyOn(ttsAudioCache, "putCachedTtsAudio").mockResolvedValue(true);
    vi.spyOn(ttsAudioCache, "putCachedTimedTts").mockResolvedValue(true);
    vi.spyOn(ttsAudioCache, "putCachedPhonicsTts").mockResolvedValue(true);
    fetchMock
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 3, 9]), {
          status: 200,
          headers: {
            "Content-Type": "audio/wav",
            "X-Resolved-Voice-Id": requested,
          },
        }),
      )
      .mockResolvedValueOnce(responseFor(requested))
      .mockResolvedValueOnce(responseFor(requested));
    const service = createSpeechService();
    const short = await service.synthesize("Giấy", bookVoice);
    const page = await createVoiceStudioService().synthesizeTimed(
      ["Giấy"],
      bookVoice,
    );
    const lesson = await service.synthesizePhonics!(steps, bookVoice);
    expect.soft(short).not.toBe(audio);
    expect.soft(page.resolvedVoiceId).toBe(requested);
    expect.soft(lesson.resolvedVoiceId).toBe(requested);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not replay an unflagged different narrator from memory or another player", async () => {
    const sample = () => new Blob(["speaker"], { type: "audio/wav" });
    const synthesize = vi.fn<SpeechService["synthesize"]>(async () => {
      const a = sample();
      setSynthesizedAudioMeta(a, {
        resolvedVoiceId: other,
        usedFallbackVoice: false,
        provider: "local",
      });
      return a;
    });
    const synthesizeTimed = vi.fn<VoiceStudioService["synthesizeTimed"]>(
      async (words) => ({
        audio: sample(),
        durationSeconds: 1,
        words: words.map((_, i) => ({
          index: i,
          start: i / words.length,
          end: (i + 1) / words.length,
        })),
        resolvedVoiceId: other,
        usedFallbackVoice: false,
        provider: "local",
      }),
    );
    const synthesizePhonics = vi.fn<
      NonNullable<SpeechService["synthesizePhonics"]>
    >(async (parts) => ({
      audio: sample(),
      durationSeconds: 1,
      stepTimings: parts.map((s, i) => ({
        id: s.id,
        index: i,
        start: i / parts.length,
        end: (i + 1) / parts.length,
      })),
      resolvedVoiceId: other,
      region: "south",
      modelVersion: "v1",
      provider: "local",
    }));
    const makePlayer = () => {
      const p = new TtsPlayback(
        { synthesize, synthesizePhonics, transcribe: vi.fn() },
        { listVoices: vi.fn(), synthesizeTimed },
      );
      vi.spyOn(
        p as unknown as { playAudio: () => Promise<number> },
        "playAudio",
      ).mockResolvedValue(1);
      return p;
    };
    const player = makePlayer();
    const next = makePlayer();
    try {
      const lesson = buildPhonicsLesson("mực");
      if (!lesson.supported) throw Error("Expected a supported spelling");
      for (let i = 0; i < 2; i++) {
        await player.play("Cô đọc chậm nhé.", { coaching: true });
        await player.playWithWordTimings(["Đèn", "giấy."], {});
        await player.playPhonicsLesson(lesson, { cacheScope: "COACHING" });
      }
      await next.playPhonicsLesson(lesson, { cacheScope: "COACHING" });
      expect.soft(synthesize.mock.calls[0]?.[1]?.voiceId).not.toBe(other);
      expect.soft(synthesize).toHaveBeenCalledTimes(2);
      expect.soft(synthesizeTimed).toHaveBeenCalledTimes(2);
      expect(synthesizePhonics).toHaveBeenCalledTimes(3);
    } finally {
      player.dispose();
      next.dispose();
    }
  });

  it("speechService.synthesize with ephemeral: true skips IndexedDB read/write and omits cache_scope & book refs", async () => {
    const getCacheSpy = vi
      .spyOn(ttsAudioCache, "getCachedTtsAudio")
      .mockResolvedValue(new Blob(["cached"], { type: "audio/mpeg" }));
    const putCacheSpy = vi
      .spyOn(ttsAudioCache, "putCachedTtsAudio")
      .mockResolvedValue(false);

    fetchMock.mockResolvedValue(
      new Response(Uint8Array.from([1, 2, 3, 4]), {
        status: 200,
        headers: {
          "Content-Type": "audio/mpeg",
          "Cache-Control": "public, max-age=86400",
          "X-TTS-Scope": "CATALOG",
        },
      }),
    );

    const service = createSpeechService();
    const blob = await service.synthesize(
      "Đèn ông sao tỏa sáng lung linh trên bầu trời đêm.",
      {
        ephemeral: true,
        bookId: "11000000-0000-4000-8000-000000000001",
        pageId: "11000000-0000-4000-8000-000000000002",
        pageRevisionId: "11000000-0000-4000-8000-000000000003",
        cacheScope: "CATALOG",
      },
    );

    expect(blob.size).toBeGreaterThan(0);
    expect(getCacheSpy).not.toHaveBeenCalled();
    expect(putCacheSpy).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [, init] = fetchMock.mock.calls[0]!;
    const sentBody = JSON.parse(String(init?.body));
    expect(sentBody.text).toBe(
      "Đèn ông sao tỏa sáng lung linh trên bầu trời đêm.",
    );
    expect(sentBody.cache_scope).toBeUndefined();
    expect(sentBody.book_id).toBeUndefined();
    expect(sentBody.page_id).toBeUndefined();
    expect(sentBody.page_revision_id).toBeUndefined();
  });

  it("speechService.synthesizePhonics with ephemeral: true skips IndexedDB phonics cache and omits cache_scope & book refs", async () => {
    const getPhonicsSpy = vi
      .spyOn(ttsAudioCache, "getCachedPhonicsTts")
      .mockResolvedValue(null);
    const putPhonicsSpy = vi
      .spyOn(ttsAudioCache, "putCachedPhonicsTts")
      .mockResolvedValue(false);

    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          audio_base64: makeTinyWavBase64(),
          content_type: "audio/wav",
          duration_seconds: 0.5,
          step_timings: [{ id: "step-1", index: 0, start: 0, end: 0.5 }],
          provider: "local",
          resolved_voice_id: "vi_female_north",
          region: "north",
          model_version: "v1",
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=86400",
          },
        },
      ),
    );

    const service = createSpeechService();
    const res = await service.synthesizePhonics!(
      [{ id: "step-1", spokenText: "lung", pauseAfterMs: 300 }],
      {
        ephemeral: true,
        bookId: "11000000-0000-4000-8000-000000000001",
        cacheScope: "COACHING",
      },
    );

    expect(res.audio.size).toBeGreaterThan(0);
    expect(getPhonicsSpy).not.toHaveBeenCalled();
    expect(putPhonicsSpy).not.toHaveBeenCalled();

    const [, init] = fetchMock.mock.calls[0]!;
    const sentBody = JSON.parse(String(init?.body));
    expect(sentBody.cache_scope).toBeUndefined();
    expect(sentBody.book_id).toBeUndefined();
  });

  it("voiceStudioService.synthesizeTimed with ephemeral: true skips IndexedDB timed cache and omits cache_scope & book refs", async () => {
    const getTimedSpy = vi
      .spyOn(ttsAudioCache, "getCachedTimedTts")
      .mockResolvedValue(null);
    const putTimedSpy = vi
      .spyOn(ttsAudioCache, "putCachedTimedTts")
      .mockResolvedValue(false);

    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          audio_base64: makeTinyWavBase64(),
          content_type: "audio/wav",
          duration_seconds: 0.6,
          words: [
            { index: 0, start: 0, end: 0.3 },
            { index: 1, start: 0.3, end: 0.6 },
          ],
          provider: "local",
          resolved_voice_id: "vi_female_north",
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=86400",
          },
        },
      ),
    );

    const studio = createVoiceStudioService();
    const res = await studio.synthesizeTimed(["lung", "linh"], {
      ephemeral: true,
      bookId: "11000000-0000-4000-8000-000000000001",
      cacheScope: "CATALOG",
    });

    expect(res.words).toHaveLength(2);
    expect(getTimedSpy).not.toHaveBeenCalled();
    expect(putTimedSpy).not.toHaveBeenCalled();

    const [, init] = fetchMock.mock.calls[0]!;
    const sentBody = JSON.parse(String(init?.body));
    expect(sentBody.cache_scope).toBeUndefined();
    expect(sentBody.book_id).toBeUndefined();
  });

  it("TtsPlayback propagates ephemeral: true, skips prefetch, and avoids retaining shortCache / phonicsCache entries", async () => {
    const synthesizeSpy = vi.fn<SpeechService["synthesize"]>(
      async () =>
        new Blob([Uint8Array.from([1, 2, 3, 4])], { type: "audio/wav" }),
    );
    const synthesizePhonicsSpy = vi.fn<
      NonNullable<SpeechService["synthesizePhonics"]>
    >(async (steps) => ({
      audio: new Blob([Uint8Array.from([1, 2, 3, 4])], { type: "audio/wav" }),
      durationSeconds: 0.4,
      stepTimings: steps.map((s, idx) => ({
        id: s.id,
        index: idx,
        start: idx * 0.1,
        end: (idx + 1) * 0.1,
      })),
      provider: "local",
      resolvedVoiceId: "vi_female_north",
      region: "north",
      modelVersion: "v1",
    }));

    const mockSpeech: SpeechService = {
      synthesize: synthesizeSpy,
      synthesizePhonics: synthesizePhonicsSpy,
      transcribe: vi.fn(),
    };
    const mockStudio: VoiceStudioService = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn(),
    };

    const playback = new TtsPlayback(mockSpeech, mockStudio);
    // Stub internal audio playback element so TtsPlayback resolves deterministically in jsdom
    vi.spyOn(
      playback as unknown as {
        playAudio: () => Promise<number>;
      },
      "playAudio",
    ).mockResolvedValue(0.25);

    // 1. Ephemeral prefetch is a strict no-op
    await playback.prefetch("Câu chuyện phép thuật tạm thời.", {
      ephemeral: true,
      coaching: true,
    });
    expect(synthesizeSpy).not.toHaveBeenCalled();

    // 2. Ephemeral play forwards { ephemeral: true } with zero cacheScope/bookId, and does not cache in shortCache
    await playback.play("Câu chuyện phép thuật tạm thời.", {
      ephemeral: true,
      coaching: true,
      bookId: "book-should-be-omitted",
      cacheScope: "COACHING",
    });
    await playback.play("Câu chuyện phép thuật tạm thời.", {
      ephemeral: true,
      coaching: true,
      bookId: "book-should-be-omitted",
      cacheScope: "COACHING",
    });
    expect(synthesizeSpy).toHaveBeenCalledTimes(2);
    expect(synthesizeSpy.mock.calls[0]?.[1]).toMatchObject({
      ephemeral: true,
    });
    expect(synthesizeSpy.mock.calls[0]?.[1]?.cacheScope).toBeUndefined();
    expect(synthesizeSpy.mock.calls[0]?.[1]?.bookId).toBeUndefined();

    // 3. Ephemeral playPhonicsLesson forwards { ephemeral: true } and does not retain phonicsCache
    const lesson = buildPhonicsLesson("lung linh");
    expect(lesson.supported).toBe(true);
    if (lesson.supported) {
      await playback.playPhonicsLesson(lesson, {
        ephemeral: true,
        bookId: "book-should-be-omitted",
        cacheScope: "COACHING",
      });
      await playback.playPhonicsLesson(lesson, {
        ephemeral: true,
        bookId: "book-should-be-omitted",
        cacheScope: "COACHING",
      });
      expect(synthesizePhonicsSpy).toHaveBeenCalledTimes(2);
      expect(synthesizePhonicsSpy.mock.calls[0]?.[1]).toMatchObject({
        ephemeral: true,
      });
      expect(
        synthesizePhonicsSpy.mock.calls[0]?.[1]?.cacheScope,
      ).toBeUndefined();
      expect(synthesizePhonicsSpy.mock.calls[0]?.[1]?.bookId).toBeUndefined();
    }

    playback.dispose();
  });
});
