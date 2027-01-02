import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceError } from "@/lib/api/service-error";
import type { SpeechService } from "@/lib/api/speech-service";
import {
  AudioQualityMonitor,
  type AudioQualitySnapshot,
} from "@/lib/reading/audio-quality";
import { getBrowserWasmSttClient } from "@/lib/reading/browser-wasm-stt";
import { EchoGuard } from "@/lib/reading/echo-guard";
import {
  assessMagicSpeech,
  type MagicSpeechTarget,
} from "@/lib/reading/magic-speech-assessment";
import {
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
} from "@/lib/reading/voice-engine-status";
import {
  resetVoiceLockAndPolicyForTests,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";

vi.mock("@/lib/reading/short-word-audio", () => ({
  prepareShortWordAudio: (audio: Blob) => audio,
}));
vi.mock("@/lib/reading/voice-capture-guard", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/reading/voice-capture-guard")
  >()),
  refreshVoiceHealthQuietlyAfterSttFailure: vi.fn(),
}));

import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
function scenario(serverReady: boolean) {
  setCachedVoiceEngineHealth({
    default_mode: "local_only",
    default_voice_id: "Binh",
    local: {
      configured: true,
      available: serverReady,
      stt_ready: serverReady,
      tts_ready: serverReady,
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
  const decode = vi
    .spyOn(client, "transcribeSamples")
    .mockResolvedValue({ text: "thức", decodeMs: 13 });
  const transcribe = vi.fn<SpeechService["transcribe"]>().mockRejectedValue(
    new ServiceError({
      code: "STT_TEMPORARILY_UNAVAILABLE",
      status: 503,
      retryable: true,
      request_id: "fixture",
      message: "offline",
    }),
  );
  const target: MagicSpeechTarget = {
    source: "magic_word_quest",
    childId: "child",
    context: "Bé thức dậy.",
    target: "thức",
    normalizedWord: "thức",
    echoGuard: new EchoGuard(),
    speechService: { transcribe },
  };
  const controller = new AbortController();
  const pcm16k = Float32Array.of(0.03, -0.05, 0.02);
  const audio = Object.assign(new Blob(["fixture"], { type: "audio/wav" }), {
    pcm16k,
  });
  const run = (
    quality?: AudioQualitySnapshot,
    recording: Blob | null = audio,
  ) =>
    assessMagicSpeech(target, {
      audio: recording,
      quality,
      startedAt: Date.now() - 1600,
      endedAt: Date.now(),
      requestId: "one-attempt",
      signal: controller.signal,
    });
  return { run, controller, target, decode, pcm16k, transcribe };
}

function silentMeter() {
  const monitor = new AudioQualityMonitor({ mode: "short-word" });
  const silence = new Float32Array(2048);
  monitor.addFrame(silence, 0);
  return monitor.addFrame(silence, 3500);
}

describe("Magic activity recognition routing", () => {
  beforeEach(() => {
    resetVoiceEngineStatus();
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleSttFallback: false,
    });
    vi.stubGlobal("Worker", class {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetVoiceEngineStatus();
    resetVoiceLockAndPolicyForTests();
  });
  it("keeps device-only game evidence text-only even with a healthy worker", async () => {
    const { run, target, transcribe, decode } = scenario(true);
    const evaluate = vi.fn().mockResolvedValue({
      assessment_status: "CORRECT",
      spoken_transcript: "thức",
    });
    target.evaluatePracticeWord = evaluate;
    await run();
    expect(evaluate.mock.calls[0][1]).toMatchObject({
      audio: null,
      browser_transcript: "thức",
      audio_quality_status: "BROWSER_WASM_VERIFIED",
      ephemeralTranscript: true,
    });
    expect(transcribe).not.toHaveBeenCalled();
    expect(decode).toHaveBeenCalledOnce();
  });

  it("uses the conditioned recording when the live meter missed a short word", async () => {
    const { run, decode, pcm16k, transcribe } = scenario(false);
    const meter = silentMeter();
    expect(meter.status).toBe("SILENCE");
    await expect(run(meter)).resolves.toMatchObject({
      verdict: "CORRECT",
      heard: "thức",
    });
    expect(decode).toHaveBeenCalledWith(
      pcm16k,
      expect.objectContaining({ voicedDurationMs: undefined }),
    );
    expect(transcribe).not.toHaveBeenCalled();
  });
  it("does not forward a stale silence label or a zero duration to word practice", async () => {
    allowFixtureSpeechUpload();
    const { run, target, decode } = scenario(true);
    target.source = "magic_rhythm_chant";
    const evaluate = vi.fn().mockResolvedValue({
      assessment_status: "INCORRECT",
      spoken_transcript: "thực",
    });
    target.evaluatePracticeWord = evaluate;
    await expect(run(silentMeter())).resolves.toMatchObject({
      verdict: "INCORRECT",
      heard: "thực",
    });
    expect(evaluate).toHaveBeenCalledOnce();
    expect(evaluate.mock.calls[0][1]).toMatchObject({
      audio: expect.any(Blob),
      audio_quality_status: null,
      audio_duration_ms: null,
    });
    expect(decode).not.toHaveBeenCalled();
  });
  it("never sends undecodable silent audio or a failed capture for scoring", async () => {
    const { run, decode, transcribe } = scenario(true);
    const meter = silentMeter();
    const unsupported = new Blob(["unreadable"], { type: "audio/webm" });
    for (const blob of [unsupported, new Blob(), null]) {
      await expect(run(meter, blob)).resolves.toMatchObject({
        verdict: "NO_CLEAR_AUDIO",
      });
    }
    for (const status of [
      "INVALID_AUDIO",
      "NO_AUDIO",
      "AUDIO_TOO_SHORT",
    ] as const) {
      await expect(run({ ...meter, status })).resolves.toMatchObject({
        verdict: "NO_CLEAR_AUDIO",
      });
    }
    expect(decode).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
  });
  it("starts a cold on-device decoder with a deadline when server STT is down", async () => {
    const { run, decode, pcm16k, transcribe, controller } = scenario(false);
    await expect(run()).resolves.toMatchObject({
      verdict: "CORRECT",
      heard: "thức",
    });
    expect(decode).toHaveBeenCalledOnce();
    expect(decode).toHaveBeenCalledWith(
      pcm16k,
      expect.objectContaining({
        signal: controller.signal,
        initTimeoutMs: 20000,
        timeoutMs: 8000,
      }),
    );
    expect(transcribe).not.toHaveBeenCalled();
  });
  it("recovers a transient server failure with a single local decode of the same take", async () => {
    allowFixtureSpeechUpload();
    const { run, decode, transcribe, target } = scenario(true);
    const loading = vi.fn();
    target.onDeviceLoading = loading;
    await expect(run()).resolves.toMatchObject({
      verdict: "CORRECT",
      heard: "thức",
    });
    expect(loading).toHaveBeenCalledOnce();
    expect(transcribe).toHaveBeenCalledOnce();
    expect(decode).toHaveBeenCalledOnce();
  });
  it("does not resend the recording or consume a strike when both engines are down", async () => {
    const { run, decode, transcribe } = scenario(false);
    decode.mockRejectedValue(new Error("model loading timed out"));
    await expect(run()).resolves.toMatchObject({
      verdict: "ENGINE_ERROR",
      heard: "",
    });
    expect(transcribe).not.toHaveBeenCalled();
  });
  it("keeps local silence neutral without re-uploading it", async () => {
    const { run, decode, transcribe } = scenario(false);
    decode.mockResolvedValue({ text: "", decodeMs: 13 });
    await expect(run()).resolves.toMatchObject({
      verdict: "NO_CLEAR_AUDIO",
      heard: "",
    });
    expect(transcribe).not.toHaveBeenCalled();
  });
  it("does not start a fallback after cancellation", async () => {
    allowFixtureSpeechUpload();
    const { run, decode, transcribe, controller } = scenario(true);
    transcribe.mockImplementation(async () => {
      controller.abort();
      throw new Error("late failure");
    });
    await expect(run()).rejects.toMatchObject({ name: "AbortError" });
    expect(decode).not.toHaveBeenCalled();
  });
  it("does not retry a failed progress write or award credit locally", async () => {
    allowFixtureSpeechUpload();
    const { run, target, decode, transcribe } = scenario(true);
    const evaluate = vi.fn().mockRejectedValue(new Error("write timed out"));
    target.evaluatePracticeWord = evaluate;
    await expect(run()).rejects.toThrow("write timed out");
    expect(evaluate).toHaveBeenCalledOnce();
    expect(decode).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
  });
  it("recovers a weak-word engine outage from this recording without another progress write", async () => {
    allowFixtureSpeechUpload();
    const { run, target, decode, transcribe } = scenario(true);
    const evaluate = vi.fn().mockResolvedValue({
      assessment_status: "ENGINE_ERROR",
      spoken_transcript: null,
    });
    target.evaluatePracticeWord = evaluate;
    await expect(run()).resolves.toMatchObject({
      verdict: "CORRECT",
      heard: "thức",
      practiceUnconfirmed: true,
    });
    expect(evaluate).toHaveBeenCalledOnce();
    expect(decode).toHaveBeenCalledOnce();
    expect(transcribe).not.toHaveBeenCalled();
  });
  it("keeps a real device transcript for gameplay on a network outage without assuming the target was spoken", async () => {
    const { run, target, decode, transcribe } = scenario(false);
    decode.mockResolvedValue({ text: "mây", decodeMs: 8 });
    const evaluate = vi.fn().mockRejectedValue(
      new ServiceError({
        code: "NETWORK_ERROR",
        status: 0,
        request_id: "lost",
        retryable: true,
        message: "offline",
      }),
    );
    target.evaluatePracticeWord = evaluate;
    await expect(run()).resolves.toMatchObject({
      verdict: "INCORRECT",
      heard: "mây",
      practiceUnconfirmed: true,
    });
    expect(evaluate).toHaveBeenCalledOnce();
    expect(evaluate.mock.calls[0][1]).toMatchObject({
      audio: null,
      browser_transcript: "mây",
    });
    expect(decode).toHaveBeenCalledOnce();
    expect(transcribe).not.toHaveBeenCalled();
  });
  it("never overrides a real assessment, a permission error or a late cancellation", async () => {
    allowFixtureSpeechUpload();
    const { run, target, decode, controller } = scenario(true);
    const forbidden = new ServiceError({
      code: "FORBIDDEN",
      status: 403,
      request_id: "denied",
      retryable: false,
      message: "forbidden",
    });
    target.evaluatePracticeWord = vi
      .fn()
      .mockResolvedValueOnce({
        assessment_status: "INCORRECT",
        spoken_transcript: "trăng",
      })
      .mockRejectedValueOnce(forbidden)
      .mockImplementationOnce(async () => {
        controller.abort();
        return { assessment_status: "ENGINE_ERROR" };
      });
    await expect(run()).resolves.toMatchObject({
      verdict: "INCORRECT",
      heard: "trăng",
    });
    await expect(run()).rejects.toBe(forbidden);
    await expect(run()).rejects.toMatchObject({ name: "AbortError" });
    expect(decode).not.toHaveBeenCalled();
  });
});
