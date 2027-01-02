import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useSpeechPlayer } from "@/hooks/use-speech-player";
import * as browserAuth from "@/lib/api/browser-auth";
import { buildSpeechServiceError } from "@/lib/api/speech-error";
import type { SpeechService } from "@/lib/api/speech-service";
import type { VoiceStudioService } from "@/lib/api/voice-studio-service";
import {
  buildPhonicsLesson,
  normalizeAiPhonicsResponse,
} from "@/lib/reading/phonics-lesson";
import {
  lockSessionVoice,
  releaseSessionVoiceLock,
  resetVoiceLockAndPolicyForTests,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";
import {
  resetSpeechPreferencesCache,
  setSpeechPreferences,
} from "@/lib/reading/speech-preferences";
import { TtsPlayback } from "@/lib/reading/tts-playback";
import {
  fetchVoiceEngineHealth,
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
} from "@/lib/reading/voice-engine-status";
import {
  getVoicePreloadState,
  preloadReadingVoiceEngines,
  resetVoicePreloaderForTests,
} from "@/lib/reading/voice-preloader";

describe("Grade-1 phonics ALL-CAPS Vietnamese, expanded rhymes, and AI normalization", () => {
  it("supports ALL-CAPS Vietnamese words like TRƯỜNG, HỌC, TỰ, TOÁN, PHAN, QUÝ while still rejecting real acronyms", () => {
    for (const word of ["TRƯỜNG", "HỌC", "TỰ", "TOÁN", "PHAN", "QUÝ", "MỐT"]) {
      const plan = buildPhonicsLesson(word);
      expect(plan.supported, `Expected ${word} to have Grade-1 phonics`).toBe(
        true,
      );
      if (plan.supported) {
        expect(plan.steps.length).toBeGreaterThanOrEqual(2);
        expect(plan.focusSyllable).toBe(word.toLowerCase());
      }
    }

    for (const acronym of ["SGK", "UBND", "TV"]) {
      const plan = buildPhonicsLesson(acronym);
      expect(plan.supported).toBe(false);
      if (!plan.supported) {
        expect(plan.reason).toBe("ACRONYM");
      }
    }
  });

  it("supports expanded valid Vietnamese rhymes (oam, oong, ooc, qu+yu, uyp, uêt)", () => {
    for (const word of ["ngoạm", "xoong", "soóc", "quỵu", "tuýp", "khuệt"]) {
      const plan = buildPhonicsLesson(word);
      expect(plan.supported, `Expected ${word} to be supported`).toBe(true);
    }
  });

  it("uses the selected syllable but never reproduces generated text or instructions", () => {
    const plan = normalizeAiPhonicsResponse(
      {
        supported: true,
        source: "ai",
        raw_text: "sô-cô-la",
        clean_phrase: "sô-cô-la",
        syllables: ["sô", "cô", "la"],
        focus_syllable_index: 0,
        focus_syllable: "sô",
        focus_range_start: 0,
        focus_range_end: 2,
        onset: { written: "s", spoken: "sờ" },
        rhyme: {
          written: "ô",
          untoned: "ô",
          nucleus: "ô",
          coda: "",
          spoken: "ô",
        },
        tone: { key: "ngang", label: "thanh ngang", spoken: null },
        steps: [
          {
            id: "onset_blend",
            index: 0,
            kind: "onset_blend",
            display_text: "Bấm để nhận quà!",
            spoken_text: "Bấm để nhận quà!",
            highlight_part: "onset_and_rhyme",
            highlight_start: 0,
            highlight_end: 2,
            pause_after_ms: 420,
          },
          {
            id: "whole_syllable",
            index: 1,
            kind: "whole_syllable",
            display_text: "sô",
            spoken_text: "sô.",
            highlight_part: "whole_syllable",
            highlight_start: 0,
            highlight_end: 2,
            pause_after_ms: 480,
          },
        ],
      },
      "sô-cô-la",
    );
    expect(plan).not.toBeNull();
    expect(plan?.source).toBe("ai");
    expect(plan?.steps[0].spokenText).not.toContain("+");
    expect(plan?.steps[0].spokenText).not.toContain("→");
    expect(JSON.stringify(plan)).not.toContain("nhận quà");
    expect(plan?.steps).toEqual(
      expect.arrayContaining([expect.objectContaining({ displayText: "sô" })]),
    );
    expect(plan?.focusSyllable).toBe("sô");
  });
});

describe("Unified voice & speed sync across guidance, reading, phonics, comprehension, and difficult words", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetSpeechPreferencesCache();
    resetVoiceLockAndPolicyForTests();
    resetVoiceEngineStatus();
    resetVoicePreloaderForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("leaves browser speech unused for every playback entry point if the local engine is missing", async () => {
    const speak = vi.fn();
    vi.stubGlobal("SpeechSynthesisUtterance", class {});
    vi.stubGlobal("speechSynthesis", {
      speak,
      cancel: vi.fn(),
      getVoices: () => [
        { lang: "vi-VN", localService: true, name: "Microsoft NamMinh" },
      ],
    });
    setVoicePolicyPreferences({ providerMode: "local_only" });
    lockSessionVoice("sess-hosted-male-sync", {
      voiceId: "local_north_thien_minh",
      speed: 0.85,
    });
    const unavailable = buildSpeechServiceError({
      capability: "TTS_UNAVAILABLE",
      status: 503,
      providerCode: "LOCAL_VOICE_UNCONFIGURED",
    });
    const player = new TtsPlayback(
      {
        synthesize: vi.fn().mockRejectedValue(unavailable),
        synthesizePhonics: vi.fn().mockRejectedValue(unavailable),
        transcribe: vi.fn(),
      },
      {
        listVoices: vi.fn(),
        synthesizeTimed: vi.fn().mockRejectedValue(unavailable),
      },
    );
    const lesson = buildPhonicsLesson("tròn");
    if (!lesson.supported) throw new Error("Expected a phonics lesson");

    await expect(
      player.play("Mời con đọc.", { coaching: true }),
    ).rejects.toThrow();
    await expect(
      player.playWithWordTimings(["Bé", "đọc"], {}),
    ).rejects.toThrow();
    await expect(player.playPhonicsLesson(lesson)).rejects.toThrow();
    await expect(player.play("tròn", { wordSample: true })).rejects.toThrow();
    expect(speak).not.toHaveBeenCalled();

    releaseSessionVoiceLock("sess-hosted-male-sync");
    player.dispose();
  });

  it("spells every phonics step sequentially via speech.synthesize in the exact locked voice when /phonics transiently fails on a live server", async () => {
    class FakeAudio {
      src = "";
      preload = "";
      playbackRate = 1;
      defaultPlaybackRate = 1;
      preservesPitch = true;
      currentTime = 0;
      duration = 0.25;
      paused = true;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onloadedmetadata: (() => void) | null = null;
      play = vi.fn(async () => {
        this.paused = false;
        setTimeout(() => {
          this.onloadedmetadata?.();
          this.onended?.();
        }, 0);
      });
      pause = vi.fn();
      removeAttribute = vi.fn();
      load = vi.fn();
    }
    vi.stubGlobal("Audio", FakeAudio);
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => "blob:step-audio"),
      revokeObjectURL: vi.fn(),
    });

    setSpeechPreferences({ voiceId: "local_south_thuc_doan", speed: 0.95 });
    lockSessionVoice("sess-live-phonics-fallback", {
      voiceId: "local_south_thuc_doan",
      speed: 0.95,
      forceUpdate: true,
    });

    const speech: SpeechService = {
      synthesizePhonics: vi
        .fn()
        .mockRejectedValueOnce(new Error("phonics endpoint 500")),
      synthesize: vi
        .fn()
        .mockResolvedValue(new Blob(["wav"], { type: "audio/wav" })),
      transcribe: vi.fn(),
    };
    const studio = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn(),
    } as unknown as VoiceStudioService;

    const plan = buildPhonicsLesson("tròn");
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;

    const stepIndices: number[] = [];
    const player = new TtsPlayback(speech, studio);
    await player.playPhonicsLesson(plan, {
      onStepChange: (idx) => stepIndices.push(idx),
    });

    expect(speech.synthesize).toHaveBeenCalledTimes(plan.steps.length);
    for (const call of vi.mocked(speech.synthesize).mock.calls) {
      expect(call[1]).toMatchObject({
        voiceId: "local_south_thuc_doan",
        speed: 0.95,
        wordSample: true,
      });
    }
    expect(stepIndices).toEqual(plan.steps.map((s) => s.index));

    releaseSessionVoiceLock("sess-live-phonics-fallback");
    player.dispose();
  });

  it("preloads voice engines cleanly and updates reactive preload state", async () => {
    allowFixtureSpeechUpload();
    setCachedVoiceEngineHealth({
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
    } as never);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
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
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    await preloadReadingVoiceEngines({ warmTts: false });
    const snap = getVoicePreloadState();
    expect(snap.sttStatus).toBe("ready");
    expect(snap.ttsStatus).toBe("ready");
    expect(snap.startedAt).not.toBeNull();
  });

  it("does not synthesize a cue from a previous preload after the voice state is reset", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "http://127.0.0.1:8000");
    let releaseToken!: (token: string) => void;
    const firstToken = new Promise<string>((resolve) => {
      releaseToken = resolve;
    });
    vi.spyOn(browserAuth, "getBrowserAccessToken")
      .mockResolvedValue("test-token")
      .mockReturnValueOnce(firstToken);
    const posts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "POST") {
          posts.push(new URL(String(input)).pathname);
          return new Response(new Uint8Array([1]), {
            headers: { "content-type": "audio/mpeg" },
          });
        }
        return Response.json({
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
      }),
    );

    const oldPreload = preloadReadingVoiceEngines();
    await fetchVoiceEngineHealth();
    resetVoiceEngineStatus();
    resetVoicePreloaderForTests();
    releaseToken("test-token");
    await oldPreload;
    expect(posts).toEqual([]);
    expect(getVoicePreloadState().ttsStatus).toBe("idle");
  });

  it("stops queued page samples on pause and can warm them again on resume", async () => {
    allowFixtureSpeechUpload();
    vi.stubEnv("NEXT_PUBLIC_API_URL", "http://127.0.0.1:8000");
    vi.spyOn(browserAuth, "getBrowserAccessToken").mockResolvedValue(
      "test-token",
    );
    const requests: string[] = [];
    let releaseSample!: () => void;
    const pending = new Promise<void>((resolve) => {
      releaseSample = resolve;
    });
    let sampleSignal: AbortSignal | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith("/voice/status")) {
          return Response.json({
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
        }
        const { text } = JSON.parse(String(init?.body));
        requests.push(text);
        if (text === "an" && !sampleSignal) {
          sampleSignal = init?.signal ?? null;
          await pending;
          init?.signal?.throwIfAborted();
        }
        return new Response(new Uint8Array([1]), {
          headers: { "content-type": "audio/mpeg" },
        });
      }),
    );

    await preloadReadingVoiceEngines({ warmTts: false });
    const previewWords = ["An", "vui", "vẻ"];
    const page = new AbortController();
    const warming = preloadReadingVoiceEngines({
      previewWords,
      ttsCueSignal: page.signal,
    });
    await vi.waitFor(() => expect(requests).toContain("an"));
    page.abort();
    releaseSample();
    await warming;
    expect(sampleSignal).toMatchObject({ aborted: true });
    expect(requests).toEqual(["Đến lượt con đọc nhé.", "an"]);
    expect(getVoicePreloadState().sttStatus).toBe("ready");

    await preloadReadingVoiceEngines({
      previewWords,
      ttsCueSignal: page.signal,
    });
    expect(requests).toHaveLength(2);
    await preloadReadingVoiceEngines({
      previewWords,
      ttsCueSignal: new AbortController().signal,
    });
    expect(requests.slice(2)).toEqual(["an", "vui", "vẻ"]);
  });

  it("does not probe /voice/text-to-speech when local TTS is unavailable during initial or concurrent preload", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "http://127.0.0.1:8000");
    vi.spyOn(browserAuth, "getBrowserAccessToken").mockResolvedValue(
      "test-access-token",
    );

    let releaseStatus!: () => void;
    const pendingStatus = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });

    const ttsBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/voice/status")) {
          await pendingStatus;
          return new Response(
            JSON.stringify({
              default_mode: "local_only",
              default_voice_id: "local_north_truc_ly",
              local: {
                available: false,
                stt_ready: false,
                tts_ready: false,
              },
              google: {
                stt_configured: false,
                tts_configured: false,
                stt_cooldown: false,
                tts_cooldown: false,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/voice/text-to-speech")) {
          ttsBodies.push(JSON.parse(String(init?.body ?? "{}")));
          return new Response(
            JSON.stringify({ detail: { code: "LOCAL_TTS_UNAVAILABLE" } }),
            { status: 503, headers: { "Content-Type": "application/json" } },
          );
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }),
    );

    const firstPreload = preloadReadingVoiceEngines();
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    // Second call arrives while the first preload is still waiting for health.
    const secondPreload = preloadReadingVoiceEngines({
      previewWords: ["Bé", "mèo"],
    });
    releaseStatus();
    await Promise.all([firstPreload, secondPreload]);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(ttsBodies).toEqual([]);
  });

  it.each([
    { kind: "repeated words", previewWords: ["Bé", "mẹ.", "mèo", "Bé"] },
    {
      kind: "unpronounceable OCR fragments",
      previewWords: ["SGK", "trng", "k9", "hòá", "Bé", "mẹ.", "mèo", "Bé"],
    },
  ])("only warms playable previews ($kind)", async ({ previewWords }) => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "http://127.0.0.1:8000");
    vi.spyOn(browserAuth, "getBrowserAccessToken").mockResolvedValue(
      "test-access-token",
    );

    setSpeechPreferences({
      voiceId: "local_north_truc_ly",
      speed: 1.0,
    });
    lockSessionVoice("sess-preload-norm", {
      voiceId: "local_north_truc_ly",
      speed: 0.75,
      forceUpdate: true,
    });

    const ttsPayloads: Array<{
      text: string;
      speed?: number;
      voice_id?: string;
      word_sample?: boolean;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/voice/status")) {
          return new Response(
            JSON.stringify({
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
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/voice/text-to-speech")) {
          ttsPayloads.push(JSON.parse(String(init?.body ?? "{}")));
          // Use bytes across the Node Response and jsdom Blob boundary.
          return new Response(new Uint8Array([82, 73, 70, 70, 119, 97, 118]), {
            status: 200,
            headers: { "Content-Type": "audio/wav" },
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }),
    );

    await preloadReadingVoiceEngines({ previewWords });
    await vi.waitFor(() => {
      expect(ttsPayloads).toHaveLength(4);
    });

    expect(ttsPayloads[0]).toMatchObject({
      text: "Đến lượt con đọc nhé.",
      voice_id: "local_north_truc_ly",
      speed: 0.75,
    });
    expect(ttsPayloads[0]?.word_sample).toBeUndefined();
    expect(
      ttsPayloads.slice(1).map((payload) => ({
        text: payload.text,
        voice_id: payload.voice_id,
        speed: payload.speed,
        word_sample: payload.word_sample,
      })),
    ).toEqual([
      {
        text: "bé",
        voice_id: "local_north_truc_ly",
        speed: 0.75,
        word_sample: true,
      },
      {
        text: "mẹ",
        voice_id: "local_north_truc_ly",
        speed: 0.75,
        word_sample: true,
      },
      {
        text: "mèo",
        voice_id: "local_north_truc_ly",
        speed: 0.75,
        word_sample: true,
      },
    ]);

    releaseSessionVoiceLock("sess-preload-norm");
  });

  it("exposes useSpeechPlayer cleanly without crashing", () => {
    const { result } = renderHook(() => useSpeechPlayer());
    expect(result.current.state).toBe("idle");
    act(() => result.current.stop());
  });
});
