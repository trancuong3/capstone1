import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
import { setVoicePolicyPreferences } from "@/lib/reading/session-voice-lock";
import type { SpeechService } from "@/lib/api/speech-service";
import { ServiceError } from "@/lib/api/service-error";
import {
  collectActivitySpeech,
  finishActivityRecognition,
  transcribeActivitySpeech,
} from "@/lib/reading/activity-dictation";
import { BrowserTranscriptCollector } from "@/lib/reading/browser-transcript-collector";
import { getBrowserWasmSttClient } from "@/lib/reading/browser-wasm-stt";
import {
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
} from "@/lib/reading/voice-engine-status";

vi.mock("@/lib/reading/voice-capture-guard", async (original) => ({
  ...(await original<typeof import("@/lib/reading/voice-capture-guard")>()),
  refreshVoiceHealthQuietlyAfterSttFailure: vi.fn(),
}));

function hearing(text: string, isFinal: boolean, confidence = 0.95) {
  return { isFinal, 0: { transcript: text, confidence } };
}

function take(serverReady = true) {
  setCachedVoiceEngineHealth({
    default_mode: "local_only",
    default_voice_id: "Binh",
    local: {
      configured: true,
      available: serverReady,
      stt_ready: serverReady,
      tts_ready: false,
    },
    google: {
      stt_configured: false,
      tts_configured: false,
      stt_cooldown: false,
      tts_cooldown: false,
    },
  });
  const client = getBrowserWasmSttClient();
  vi.spyOn(client, "isReady").mockReturnValue(false);
  const local = vi.spyOn(client, "transcribeBlob").mockResolvedValue({
    text: "Bé thấy chiếc diều đỏ.",
    decodeMs: 10,
  });
  const transcribe = vi.fn<SpeechService["transcribe"]>().mockRejectedValue(
    new ServiceError({
      message: "temporarily unavailable",
      status: 503,
      code: "STT_TEMPORARILY_UNAVAILABLE",
      request_id: "dictation",
      retryable: true,
    }),
  );
  const controller = new AbortController();
  const audio = new Blob(["fixture"], { type: "audio/webm" });
  const options = {
    signal: controller.signal,
    keyterms: ["diều giấy"],
    liveText: "",
    finalText: "",
    service: { transcribe },
  };
  return { options, transcribe, local, audio, controller };
}

describe("Vietnamese story dictation", () => {
  beforeEach(() => {
    allowFixtureSpeechUpload();
    vi.stubGlobal("Worker", class {});
    resetVoiceEngineStatus();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetVoiceEngineStatus();
  });

  it("keeps device-only dictation private with a healthy speech server", async () => {
    setVoicePolicyPreferences({ providerMode: "local_only" });
    const { options, audio, transcribe, local } = take(true);
    await expect(
      transcribeActivitySpeech(audio, options),
    ).resolves.toMatchObject({
      text: "Bé thấy chiếc diều đỏ.",
      needsReview: false,
    });
    expect(transcribe).not.toHaveBeenCalled();
    expect(local).toHaveBeenCalledOnce();
  });

  it("replaces interim syllables, filters weak results and never repeats a finalized prefix", () => {
    const collector = new BrowserTranscriptCollector();
    const prefix = hearing("Bé thấy", true);
    const event = (tail: ReturnType<typeof hearing>) => ({
      resultIndex: 0,
      results: [prefix, tail],
    });
    expect(collectActivitySpeech(collector, event(hearing("cá", false)))).toBe(
      "Bé thấy cá",
    );
    expect(
      collectActivitySpeech(collector, event(hearing("cả đàn", false, 0))),
    ).toBe("Bé thấy cả đàn");
    expect(
      collectActivitySpeech(collector, event(hearing("cả đàn cò", true, 0.2))),
    ).toBe("Bé thấy");
    expect(collector.getTranscript()).toBe("Bé thấy");
    collector.completeRecognitionCycle();
    expect(
      collectActivitySpeech(collector, {
        resultIndex: 0,
        results: [hearing("một cánh diều.", true)],
      }),
    ).toBe("Bé thấy một cánh diều.");
  });

  it("ignores the teacher's prompt in both previews and final results", () => {
    const collector = new BrowserTranscriptCollector();
    const event = {
      resultIndex: 0,
      results: [hearing("Cùng kể nào", true), hearing("Cùng kể nào", false)],
    };
    expect(collectActivitySpeech(collector, event, () => false)).toBe("");
    expect(collector.getTranscript()).toBe("");
  });

  it.each(["abort", "timeout", "end"])(
    "detaches pending callbacks on %s",
    async (action) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const recognition = {
        stop: vi.fn(),
        abort: vi.fn(),
        onend: vi.fn() as (() => void) | null,
        onresult: vi.fn(),
        onerror: vi.fn(),
      };
      const done = finishActivityRecognition(
        recognition,
        controller.signal,
        2200,
      );
      expect(recognition.stop).toHaveBeenCalledOnce();
      expect(recognition.onresult).toBeTypeOf("function");
      if (action === "abort") controller.abort();
      if (action === "end") recognition.onend?.();
      await vi.advanceTimersByTimeAsync(2300);
      await done;
      expect(recognition.abort).toHaveBeenCalledTimes(action === "end" ? 0 : 1);
      expect(recognition.onend).toBeNull();
      expect(recognition.onresult).toBeNull();
      expect(recognition.onerror).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("reuses final device text without a second decode when the server is offline", async () => {
    const { options, audio, transcribe, local } = take(false);
    options.liveText = options.finalText = "Bé thấy cánh diều.";
    await expect(transcribeActivitySpeech(audio, options)).resolves.toEqual({
      text: "Bé thấy cánh diều.",
      fromLive: true,
      needsReview: false,
    });
    expect(transcribe).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
  });

  it("keeps an unconfirmed tail as an editable draft when there is no recording", async () => {
    const { options, local, transcribe } = take();
    options.liveText = "Bé thấy chiếc";
    options.finalText = "Bé thấy";
    await expect(transcribeActivitySpeech(null, options)).resolves.toEqual({
      text: "Bé thấy chiếc",
      fromLive: true,
      needsReview: true,
    });
    expect(transcribe).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "uses a cold decoder for an unfinished preview (server ready = %s)",
    async (ready) => {
      const { options, audio, transcribe, local } = take(ready);
      options.liveText = "Bé thấy chiếc";
      options.finalText = "Bé thấy";
      await expect(transcribeActivitySpeech(audio, options)).resolves.toEqual({
        text: "Bé thấy chiếc diều đỏ.",
        fromLive: false,
        needsReview: false,
      });
      expect(transcribe).toHaveBeenCalledTimes(ready ? 1 : 0);
      expect(local).toHaveBeenCalledOnce();
      expect(local).toHaveBeenCalledWith(
        audio,
        expect.objectContaining({
          initTimeoutMs: 20000,
          timeoutMs: 12000,
          signal: options.signal,
        }),
      );
    },
  );

  it("does not overwrite an unfinished preview with low-confidence or non-Vietnamese evidence", async () => {
    const { options, audio, transcribe, local } = take();
    options.liveText = "Bé thấy";
    transcribe.mockResolvedValue({
      language_code: "en",
      text: "you are watching",
      language_probability: null,
      words: null,
    });
    local.mockRejectedValue(new Error("WASM not ready"));
    await expect(
      transcribeActivitySpeech(audio, options),
    ).resolves.toMatchObject({ text: "Bé thấy", needsReview: true });
  });

  it("abandons late recognition without starting another decoder after cancellation", async () => {
    const { options, audio, transcribe, local, controller } = take();
    transcribe.mockImplementation(async () => {
      controller.abort();
      return {
        language_code: "vi",
        text: "Kết quả tới muộn",
        language_probability: null,
        words: null,
      };
    });
    await expect(
      transcribeActivitySpeech(audio, options),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(local).not.toHaveBeenCalled();
  });
});
