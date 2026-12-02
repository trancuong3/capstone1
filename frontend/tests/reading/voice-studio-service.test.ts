import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createVoiceStudioService } from "@/lib/api/voice-studio-service";
import {
  resetVoiceLockAndPolicyForTests,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";

const { getSession, initialize, fetchMock } = vi.hoisted(() => ({
  getSession: vi.fn(),
  initialize: vi.fn(),
  fetchMock: vi.fn(),
}));

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({ auth: { initialize, getSession } }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

beforeEach(() => {
  localStorage.clear();
  resetVoiceLockAndPolicyForTests();
  initialize.mockReset().mockResolvedValue({ error: null });
  getSession.mockReset().mockResolvedValue({
    data: { session: { access_token: "isolated-test-token" } },
    error: null,
  });
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const timedBody = {
  audio_base64: btoa("mp3-bytes"),
  content_type: "audio/mpeg",
  duration_seconds: 1.3,
  words: [
    { index: 0, start: 0, end: 0.4 },
    { index: 1, start: 0.5, end: 0.9 },
  ],
};

describe("voice studio service", () => {
  it.each(["not base64!", "", "%%%%"])(
    "rejects malformed or empty audio: %s",
    async (audio_base64) => {
      fetchMock.mockResolvedValue(json({ ...timedBody, audio_base64 }));
      await expect(
        createVoiceStudioService().synthesizeTimed(["Bé", "Na"]),
      ).rejects.toMatchObject({ code: "TTS_UNAVAILABLE" });
    },
  );

  it("times out pending authentication and never sends a late TTS request", async () => {
    vi.useFakeTimers();
    let restore!: (value: { error: null }) => void;
    initialize.mockReturnValueOnce(
      new Promise((resolve) => {
        restore = resolve;
      }),
    );
    const result = createVoiceStudioService()
      .synthesizeTimed(["Bé"], { timeoutMs: 100 })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(101);
    expect(await result).toMatchObject({
      code: "TTS_UNAVAILABLE",
      retryable: true,
    });
    restore({ error: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("lists the voices with the user's token in privacy-first local_only default and supports Google opt-in", async () => {
    fetchMock.mockResolvedValue(
      json({
        voices: [{ voice_id: "v1", name: "Sarah", gender: "female" }],
        default_voice_id: "v1",
      }),
    );

    const list = await createVoiceStudioService().listVoices();

    expect(list.default_voice_id).toBe("v1");
    expect(list.voices[0]?.name).toBe("Sarah");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:8000/voice/voices",
      expect.objectContaining({ method: "GET", credentials: "omit" }),
    );
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<
      string,
      string
    >;
    expect(headers.Authorization).toBe("Bearer isolated-test-token");

    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleTtsFallback: true,
    });
    fetchMock.mockResolvedValueOnce(
      json({
        voices: [{ voice_id: "v1", name: "Sarah", gender: "female" }],
        default_voice_id: "v1",
      }),
    );
    await createVoiceStudioService().listVoices();
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://127.0.0.1:8000/voice/voices?provider_mode=local_with_google_fallback&allow_google_tts=true",
      expect.objectContaining({ method: "GET", credentials: "omit" }),
    );
  });

  it("requests timed speech and decodes the audio and timings", async () => {
    fetchMock.mockResolvedValue(json(timedBody));

    const speech = await createVoiceStudioService().synthesizeTimed(
      ["Bé", "Na"],
      { voiceId: "v1", speed: 0.85 },
    );

    expect(await speech.audio.text()).toBe("mp3-bytes");
    expect(speech.audio.type).toBe("audio/mpeg");
    expect(speech.durationSeconds).toBe(1.3);
    expect(speech.words).toHaveLength(2);
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({
      words: ["Bé", "Na"],
      voice_id: "v1",
      speed: 0.85,
    });

    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleTtsFallback: true,
    });
    fetchMock.mockResolvedValueOnce(json(timedBody));
    await createVoiceStudioService().synthesizeTimed(["Bé", "Na"], {
      voiceId: "v1",
      speed: 0.85,
      bookId: "book-1",
      pageId: "page-1",
      cacheScope: "CATALOG",
    });
    expect(JSON.parse(fetchMock.mock.calls[1]?.[1]?.body as string)).toEqual({
      words: ["Bé", "Na"],
      voice_id: "v1",
      speed: 0.85,
      provider_mode: "local_with_google_fallback",
      allow_google_tts: true,
      book_id: "book-1",
      page_id: "page-1",
      cache_scope: "CATALOG",
    });
  });

  it("sends the same explicit default voice used by short speech and phonics", async () => {
    fetchMock.mockResolvedValue(json(timedBody));
    await createVoiceStudioService().synthesizeTimed(["Bé", "Na"], {
      voiceId: null,
    });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({
      words: ["Bé", "Na"],
      voice_id: "local_north_truc_ly",
    });
  });

  it("rejects timings that do not describe every word", async () => {
    fetchMock.mockResolvedValue(json(timedBody));
    await expect(
      createVoiceStudioService().synthesizeTimed(["a", "b", "c"]),
    ).rejects.toBeDefined();
  });

  it.each([
    [
      { index: 1, start: 0, end: 0.4 },
      { index: 0, start: 0.5, end: 0.9 },
    ],
    [
      { index: 0, start: 0.5, end: 0.4 },
      { index: 1, start: 0.5, end: 0.9 },
    ],
    [
      { index: 0, start: 0, end: 0.6 },
      { index: 1, start: 0.5, end: 0.9 },
    ],
    [
      { index: 0, start: 0, end: 0.4 },
      { index: 1, start: 0.5, end: 2 },
    ],
  ])("rejects a complete but invalid word timeline: %j", async (...words) => {
    fetchMock.mockResolvedValue(json({ ...timedBody, words }));
    await expect(
      createVoiceStudioService().synthesizeTimed(["Bé", "Na"]),
    ).rejects.toMatchObject({ code: "TTS_UNAVAILABLE" });
  });

  it("deduplicates voice IDs without inventing missing metadata", async () => {
    fetchMock.mockResolvedValue(
      json({
        default_voice_id: "v1",
        voices: [
          { voice_id: "v1", name: "Giọng một" },
          { voice_id: "v1", name: "Bản lặp", gender: "male" },
        ],
      }),
    );
    const result = await createVoiceStudioService().listVoices();
    expect(result.voices).toHaveLength(1);
    expect(result.voices[0].gender).toBeUndefined();
  });

  it("does not fetch after cancellation during session restoration", async () => {
    let restore!: (value: { error: null }) => void;
    initialize.mockReturnValueOnce(
      new Promise((resolve) => {
        restore = resolve;
      }),
    );
    const controller = new AbortController();
    const result = createVoiceStudioService()
      .listVoices(controller.signal)
      .catch((error: unknown) => error);
    controller.abort();
    restore({ error: null });
    expect(await result).toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps backend failures to safe service errors", async () => {
    fetchMock.mockResolvedValue(
      json({ detail: { code: "SPEECH_UNAVAILABLE" } }, 503),
    );
    await expect(
      createVoiceStudioService().synthesizeTimed(["a"]),
    ).rejects.toMatchObject({ code: "TTS_UNAVAILABLE", retryable: true });

    fetchMock.mockResolvedValue(json({}, 401));
    await expect(createVoiceStudioService().listVoices()).rejects.toMatchObject(
      { code: "AUTH_REQUIRED" },
    );
  });

  it("preserves cachedSpeed from JSON body or X-TTS-Cached-Speed header on timed speech", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ...timedBody, cached_speed: 1.0 }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-tts-cache": "HIT",
          "x-tts-scope": "CATALOG",
          "x-tts-cached-speed": "1.00",
        },
      }),
    );
    const fromJson = await createVoiceStudioService().synthesizeTimed(
      ["Bé", "Na"],
      { speed: 0.9 },
    );
    expect(fromJson.cachedSpeed).toBe(1.0);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(timedBody), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-tts-cached-speed": "1.00",
        },
      }),
    );
    const fromHeader = await createVoiceStudioService().synthesizeTimed(
      ["Bé", "Na"],
      { speed: 0.85 },
    );
    expect(fromHeader.cachedSpeed).toBe(1.0);
  });

  it.each([Number.NaN, 0, -1, Number.POSITIVE_INFINITY])(
    "sanitizes invalid timeoutMs=%s in synthesizeTimed instead of timing out in 1ms",
    async (badTimeoutMs) => {
      vi.useFakeTimers();
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            setTimeout(() => resolve(json(timedBody)), 10);
          }),
      );

      const pending = createVoiceStudioService().synthesizeTimed(["Bé", "Na"], {
        timeoutMs: badTimeoutMs,
      });
      await vi.advanceTimersByTimeAsync(15);
      const speech = await pending;
      expect(speech.durationSeconds).toBe(1.3);
      expect(speech.words).toHaveLength(2);
    },
  );

  it("surfaces original 524 error immediately in listVoices when remaining budget is below retry backoff", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          setTimeout(
            () => resolve(new Response("Cloudflare 524", { status: 524 })),
            3_800,
          );
        }),
    );

    const pending = createVoiceStudioService()
      .listVoices()
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(3_800);
    const err = await pending;
    expect(err).toMatchObject({
      code: "TTS_UNAVAILABLE",
      status: 524,
      retryable: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects pre-aborted synthesizeTimed immediately without auth or fetch calls", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      createVoiceStudioService().synthesizeTimed(["Bé"], {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(initialize).not.toHaveBeenCalled();
    expect(getSession).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
