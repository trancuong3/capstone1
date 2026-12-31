import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";

import {
  createSpeechService,
  getSynthesizedAudioMeta,
} from "@/lib/api/speech-service";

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
  initialize.mockReset().mockResolvedValue({ error: null });
  getSession.mockReset();
  getSession.mockResolvedValue({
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

function optedInSpeechService() {
  allowFixtureSpeechUpload();
  return createSpeechService();
}

function headersFromCall(): Headers {
  return fetchMock.mock.calls[0]?.[1]?.headers as Headers;
}

describe("speech service", () => {
  it("bounds TTS authentication and discards a late session restoration", async () => {
    vi.useFakeTimers();
    let restore!: (value: { error: null }) => void;
    initialize.mockReturnValueOnce(
      new Promise((resolve) => {
        restore = resolve;
      }),
    );
    const result = createSpeechService()
      .synthesize("Bé đọc.", { timeoutMs: 100 })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(101);
    expect(await result).toMatchObject({ name: "TimeoutError" });
    restore({ error: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each([0.7, 0.75, 0.8, 0.9, 1, 1.1, 1.2])(
    "passes speed %s through short TTS",
    async (speed) => {
      fetchMock.mockResolvedValue(
        new Response("audio", { headers: { "content-type": "audio/mpeg" } }),
      );
      await createSpeechService().synthesize("Bé đi học.", { speed });
      expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).speed).toBe(
        speed,
      );
    },
  );
  it("aborts a stalled STT request and reports a recoverable timeout", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason),
            { once: true },
          );
        }),
    );
    const outcome = optedInSpeechService()
      .transcribe(new Blob(["audio"]), { timeoutMs: 100 })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(101);
    expect(await outcome).toMatchObject({
      code: "STT_TIMEOUT",
      retryable: true,
    });
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(
      true,
    );
  });

  it("times out session restoration and never uploads when it later resolves", async () => {
    vi.useFakeTimers();
    let restore: (value: { error: null }) => void = () => undefined;
    initialize.mockReturnValueOnce(
      new Promise<{ error: null }>((resolve) => {
        restore = resolve;
      }),
    );
    const outcome = optedInSpeechService()
      .transcribe(new Blob(["audio"]), { timeoutMs: 100 })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(101);
    expect(await outcome).toMatchObject({ code: "STT_TIMEOUT" });
    restore({ error: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not upload after capture cancellation", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      optedInSpeechService().transcribe(new Blob(["audio"]), {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([401, 403, 429, 500, 502, 503])(
    "preserves safe failure for HTTP %s without automatic retry",
    async (status) => {
      fetchMock.mockResolvedValue(new Response("unavailable", { status }));
      await expect(
        optedInSpeechService().transcribe(new Blob(["audio"])),
      ).rejects.toMatchObject({
        status,
        retryable: status === 429 || status >= 500,
      });
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it("rejects empty audio before authentication or upload", async () => {
    await expect(
      optedInSpeechService().transcribe(new Blob([])),
    ).rejects.toMatchObject({ code: "STT_INVALID_AUDIO" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(initialize).not.toHaveBeenCalled();
  });

  it("uses an mp4 filename for Safari recordings", async () => {
    fetchMock.mockResolvedValue(Response.json({ text: "Bé" }));
    await optedInSpeechService().transcribe(
      new Blob(["audio"], { type: "audio/mp4" }),
    );
    const body = fetchMock.mock.calls[0][1].body as FormData;
    expect((body.get("file") as File).name).toBe("recording.mp4");
  });

  it("keeps ElevenLabs credentials server-side while requesting binary TTS audio", async () => {
    fetchMock.mockResolvedValue(
      new Response("audio-bytes", {
        headers: { "content-type": "audio/mpeg" },
      }),
    );

    const audio = await createSpeechService().synthesize(
      "  Bé đọc cùng mình nhé.  ",
    );

    expect(await audio.text()).toBe("audio-bytes");
    expect(initialize).toHaveBeenCalledOnce();
    expect(getSession).toHaveBeenCalledOnce();
    expect(initialize.mock.invocationCallOrder[0]).toBeLessThan(
      getSession.mock.invocationCallOrder[0],
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:8000/voice/text-to-speech",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          text: "Bé đọc cùng mình nhé.",
          voice_id: "local_north_truc_ly",
        }),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
      }),
    );
    expect(headersFromCall().get("authorization")).toBe(
      "Bearer isolated-test-token",
    );
    expect(headersFromCall().get("content-type")).toBe("application/json");
    expect(headersFromCall().get("accept")).toContain("audio/mpeg");
    expect(headersFromCall().get("accept")).toContain("audio/wav");
    expect(JSON.stringify(fetchMock.mock.calls[0])).not.toContain("ELEVENLABS");
  });

  it("supports explicit audioFormat WAV fallback negotiation for TTS", async () => {
    fetchMock.mockResolvedValue(
      new Response("wav-bytes", { headers: { "content-type": "audio/wav" } }),
    );
    const blob = await createSpeechService().synthesize("Xin chào.", {
      audioFormat: "wav",
    });
    expect(blob.type).toBe("audio/wav");
    expect(headersFromCall().get("accept")).toBe("audio/wav");
    expect(
      JSON.parse(fetchMock.mock.calls[0][1].body as string).audio_format,
    ).toBe("wav");
  });

  it("uploads a recorded Blob as FormData and validates the STT response", async () => {
    fetchMock.mockResolvedValue(
      Response.json({
        text: "Con mèo đang ngủ.",
        language_code: "vi",
        language_probability: 0.99,
      }),
    );
    const recording = new Blob(["recorded-audio"], { type: "audio/webm" });

    await expect(
      optedInSpeechService().transcribe(recording, {
        filename: "reading.webm",
        languageCode: "vi",
      }),
    ).resolves.toEqual({
      text: "Con mèo đang ngủ.",
      language_code: "vi",
      language_probability: 0.99,
      words: null,
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:8000/voice/speech-to-text",
      expect.objectContaining({ method: "POST" }),
    );
    const body = fetchMock.mock.calls[0]?.[1]?.body as FormData;
    expect(body).toBeInstanceOf(FormData);
    expect(body.get("language_code")).toBe("vi");
    expect(body.get("file")).toBeTruthy();
    expect(headersFromCall().has("content-type")).toBe(false);
  });

  it("preserves provider word timestamps for reading alignment", async () => {
    const words = [
      { text: "Con", start: 0.1, end: 0.2 },
      { text: "mèo", start: 0.21, end: 0.4 },
    ];
    fetchMock.mockResolvedValue(
      Response.json({
        text: "Con mèo",
        language_code: "vi",
        language_probability: 0.99,
        words,
      }),
    );

    await expect(
      optedInSpeechService().transcribe(new Blob(["recorded-audio"])),
    ).resolves.toMatchObject({ words });
  });

  it("maps ElevenLabs quota exhaustion to a safe non-retryable STT code", async () => {
    fetchMock.mockResolvedValue(
      Response.json(
        {
          detail: {
            code: "STT_QUOTA_EXCEEDED",
            provider_message: "0 credits remaining; 22 credits required",
          },
        },
        { status: 503, headers: { "x-request-id": "quota-request" } },
      ),
    );

    const request = optedInSpeechService().transcribe(
      new Blob(["recorded-audio"], { type: "audio/webm" }),
    );
    await expect(request).rejects.toMatchObject({
      code: "STT_QUOTA_EXCEEDED",
      status: 503,
      request_id: "quota-request",
      retryable: false,
    });
    await request.catch((error: unknown) => {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain("0 credits");
      expect((error as Error).message).not.toContain("22 credits");
    });
  });

  it.each([
    ["STT_AUTH_FAILED", false],
    ["STT_PERMISSION_DENIED", false],
    ["STT_TERMS_NOT_ACCEPTED", false],
    ["STT_CONCURRENCY_LIMITED", true],
    ["STT_TEMPORARILY_UNAVAILABLE", true],
    ["STT_TIMEOUT", true],
    ["STT_NETWORK_ERROR", true],
  ] as const)(
    "preserves STT provider code %s with retryable=%s",
    async (providerCode, retryable) => {
      fetchMock.mockResolvedValue(
        Response.json(
          { detail: { code: providerCode } },
          {
            status: 503,
            headers: { "x-request-id": "provider-diagnostic-request" },
          },
        ),
      );

      await expect(
        optedInSpeechService().transcribe(
          new Blob(["recorded-audio"], { type: "audio/webm" }),
        ),
      ).rejects.toMatchObject({
        code: providerCode,
        status: 503,
        request_id: "provider-diagnostic-request",
        retryable,
      });
    },
  );

  it("does not call the API before a failed Supabase session initialization", async () => {
    initialize.mockResolvedValue({
      error: new Error("private initialization error"),
    });
    await expect(
      createSpeechService().synthesize("Xin chào"),
    ).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      status: 401,
    });
    expect(getSession).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not call the API without a browser session", async () => {
    getSession.mockResolvedValue({ data: { session: null }, error: null });
    await expect(
      createSpeechService().synthesize("Xin chào"),
    ).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      status: 401,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports safe STT and TTS errors without reflecting provider responses", async () => {
    fetchMock.mockResolvedValue(
      Response.json(
        { detail: "private ElevenLabs quota diagnostic" },
        { status: 503, headers: { "x-request-id": "voice-request" } },
      ),
    );
    await expect(
      createSpeechService().synthesize("Xin chào"),
    ).rejects.toMatchObject({
      code: "TTS_UNAVAILABLE",
      status: 503,
      request_id: "voice-request",
      retryable: true,
    });

    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ text: 42 }), {
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(
      optedInSpeechService().transcribe(new Blob(["audio"])),
    ).rejects.toMatchObject({ code: "STT_UNAVAILABLE" });
  });

  it("maps LOCAL_VOICE_UNCONFIGURED to retryable STT_TEMPORARILY_UNAVAILABLE and TTS_UNAVAILABLE", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json(
        { detail: { code: "LOCAL_VOICE_UNCONFIGURED" } },
        { status: 503, headers: { "x-request-id": "req-unconf-stt" } },
      ),
    );
    await expect(
      optedInSpeechService().transcribe(new Blob(["audio"])),
    ).rejects.toMatchObject({
      code: "STT_TEMPORARILY_UNAVAILABLE",
      status: 503,
      retryable: true,
    });

    fetchMock.mockResolvedValueOnce(
      Response.json(
        { detail: { code: "LOCAL_VOICE_UNCONFIGURED" } },
        { status: 503, headers: { "x-request-id": "req-unconf-tts" } },
      ),
    );
    await expect(
      createSpeechService().synthesize("Xin chào"),
    ).rejects.toMatchObject({
      code: "TTS_UNAVAILABLE",
      status: 503,
      retryable: true,
    });
  });

  it("extracts X-TTS-Cached-Speed and X-TTS-Scope headers into synthesized audio metadata", async () => {
    fetchMock.mockResolvedValue(
      new Response("mp3-bytes", {
        headers: {
          "content-type": "audio/mpeg",
          "x-tts-cache": "HIT",
          "x-tts-provider": "precomputed_cache",
          "x-tts-scope": "CATALOG",
          "x-tts-cached-speed": "1.00",
          "x-resolved-voice-id": "local_north_truc_ly",
        },
      }),
    );

    const blob = await createSpeechService().synthesize("mèo", {
      speed: 0.9,
      bookId: "book-1",
      pageId: "page-1",
    });

    const meta = getSynthesizedAudioMeta(blob);
    expect(meta).toMatchObject({
      provider: "precomputed_cache",
      resolvedVoiceId: "local_north_truc_ly",
      cachedSpeed: 1.0,
    });
  });
});
