import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceError } from "@/lib/api/service-error";
import type { SpeechService, WordTimestamp } from "@/lib/api/speech-service";
import { extractSegmentResultMeta } from "@/lib/reading/browser-transcript-collector";
import {
  downsampleTo16k,
  isTechnicalSttUnavailabilityError,
  LocalSegmentSpeechRecognition,
  reconcileSegmentTranscriptWithInterims,
  resetLocalSttEmergencyStateForTests,
  resolveLocalFirstSpeechRecognitionConstructor,
  type SegmentSpeechEvent,
  type SegmentSpeechResultItem,
  type SegmentSpeechRecognitionLike,
} from "@/lib/reading/local-segment-speech-recognition";
import { RealtimeAlignmentEngine } from "@/lib/reading/realtime-alignment";
import {
  resetVoiceLockAndPolicyForTests,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";
import {
  getVoiceEngineStatus,
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
} from "@/lib/reading/voice-engine-status";
import type { ReadingPageWordDTO } from "@/types/reading";

const SCREENSHOT_PASSAGE =
  "Nhà em có một chú mèo tên là Miu. Bộ lông của Miu mềm mượt như nhung. Đôi mắt chú tròn xoe và sáng long lanh. Mỗi buổi sáng, Miu thường nằm sưởi nắng ở hiên nhà. Em rất yêu chú mèo của mình.";

const SCREENSHOT_KEYTERMS = SCREENSHOT_PASSAGE.split(/\s+/);

function toWords(text: string): ReadingPageWordDTO[] {
  return text.split(/\s+/).map((word, index) => ({
    word_id: `w-${index}`,
    word_index: index,
    text: word,
    bbox: [0, 0, 1, 1],
  }));
}

describe("reconcileSegmentTranscriptWithInterims", () => {
  it("rescues 'mèo' when rolling interim decoded 'chú mèo tên' and trailing-silence final flipped it to 'chú em tên'", () => {
    const reconciled = reconcileSegmentTranscriptWithInterims(
      "nhà em có một chú em tên là miu",
      ["nhà em có một", "nhà em có một chú mèo tên là miu"],
      SCREENSHOT_KEYTERMS,
    );

    expect(reconciled).toBe("nhà em có một chú mèo tên là miu");

    const engine = new RealtimeAlignmentEngine(
      toWords(SCREENSHOT_PASSAGE),
      3,
      1,
    );
    const snapshot = engine.addFinalTranscript(reconciled);
    expect(snapshot.statusByWordId.get("w-5")?.text).toBe("mèo");
    expect(snapshot.statusByWordId.get("w-5")?.status).toBe("MATCH");
    expect(snapshot.currentWordIndex).toBe(9);
  });

  it("rescues a completed middle word dropped in the final decode when bounded by exact book trigram", () => {
    const reconciled = reconcileSegmentTranscriptWithInterims(
      "nhà em có một chú tên là miu",
      ["nhà em có một chú mèo tên là miu"],
      SCREENSHOT_KEYTERMS,
    );
    expect(reconciled).toBe("nhà em có một chú mèo tên là miu");
  });

  it("rescues leading words corrupted by silence tail when right-anchored to book sequence", () => {
    const reconciled = reconcileSegmentTranscriptWithInterims(
      "kèm có một chú mèo tên là miu",
      ["nhà em có một chú mèo tên là miu"],
      SCREENSHOT_KEYTERMS,
    );
    expect(reconciled).toBe("nhà em có một chú mèo tên là miu");
  });

  it("NEVER hallucinates 'mèo' when child genuinely misread it as 'méo' or 'em' in both interim and final", () => {
    expect(
      reconcileSegmentTranscriptWithInterims(
        "nhà em có một chú méo tên là miu",
        ["nhà em có một chú méo tên là miu"],
        SCREENSHOT_KEYTERMS,
      ),
    ).toBe("nhà em có một chú méo tên là miu");

    expect(
      reconcileSegmentTranscriptWithInterims(
        "nhà em có một chú em tên là miu",
        ["nhà em có một chú em tên là miu"],
        SCREENSHOT_KEYTERMS,
      ),
    ).toBe("nhà em có một chú em tên là miu");
  });

  it("NEVER inserts a skipped word that was absent from both interim and final", () => {
    expect(
      reconcileSegmentTranscriptWithInterims(
        "nhà em có một chú tên là miu",
        ["nhà em có một chú tên là miu"],
        SCREENSHOT_KEYTERMS,
      ),
    ).toBe("nhà em có một chú tên là miu");
  });

  it("NEVER lets an unanchored trailing interim token override a completed tone error in the final", () => {
    // Interim cut off mid-syllable at the very end ("mèo" has no right anchor);
    // final completed the child's actual tone error ("méo"). Final must win!
    expect(
      reconcileSegmentTranscriptWithInterims(
        "nhà em có một chú méo",
        ["nhà em có một chú mèo"],
        SCREENSHOT_KEYTERMS,
      ),
    ).toBe("nhà em có một chú méo");
  });

  it("preserves Vietnamese tones: interim with wrong tone ('meo') never matches 'mèo'", () => {
    expect(
      reconcileSegmentTranscriptWithInterims(
        "nhà em có một chú em tên là miu",
        ["nhà em có một chú meo tên là miu"],
        SCREENSHOT_KEYTERMS,
      ),
    ).toBe("nhà em có một chú em tên là miu");
  });
});

describe("LocalSegmentSpeechRecognition live segment lifecycle", () => {
  it("trims excess 720ms trailing silence on flush and reconciles degraded final against same-segment interim", async () => {
    const uploadedSizes: Record<string, number> = {};
    const transcribe = vi.fn(
      async (blob: Blob, opts?: { filename?: string; source?: string }) => {
        const key = opts?.filename ?? "unknown";
        uploadedSizes[key] = blob.size;
        if (opts?.source === "local_live_interim") {
          return {
            text: "nhà em có một chú mèo tên là miu",
            language_code: "vi",
          };
        }
        return {
          text: "nhà em có một chú em tên là miu",
          language_code: "vi",
        };
      },
    );
    const speechService = { transcribe } as unknown as SpeechService;
    const rec = new LocalSegmentSpeechRecognition(speechService, () => ({
      sessionId: "sess-1",
      pageId: "page-1",
      keyterms: SCREENSHOT_KEYTERMS,
    }));

    const emitted: Array<{ isFinal: boolean; transcript: string }> = [];
    rec.onresult = (ev) => {
      const item = ev.results[ev.resultIndex];
      emitted.push({
        isFinal: item.isFinal,
        transcript: item[0].transcript,
      });
    };

    // Drive internal sample consumer directly (no real WebAudio hardware needed)
    const internal = rec as unknown as {
      active: boolean;
      consumeSamples16k: (chunk: Float32Array) => void;
    };
    internal.active = true;

    const frameSamples = 640; // 40ms @ 16kHz
    const voicedFrame = new Float32Array(frameSamples).fill(0.05);
    const silentFrame = new Float32Array(frameSamples).fill(0);

    // 400ms of speech -> triggers rolling interim (>= 280ms)
    for (let i = 0; i < 10; i += 1) {
      internal.consumeSamples16k(voicedFrame);
    }
    await Promise.resolve();
    await Promise.resolve();

    // 800ms of trailing silence -> triggers silence flush (>= 720ms)
    for (let i = 0; i < 20; i += 1) {
      internal.consumeSamples16k(silentFrame);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));

    // WAV header (44B) + 400ms speech (12,800B) + <=180ms trimmed tail (5,760B) << full 1200ms (38,444B)
    expect(uploadedSizes["segment.wav"]).toBeLessThan(26_000);

    const finals = emitted.filter((e) => e.isFinal);
    expect(finals).toHaveLength(1);
    expect(finals[0]?.transcript).toBe("nhà em có một chú mèo tên là miu");
  });
});

describe("LocalSegmentSpeechRecognition 503 Offline -> Online browser fallback", () => {
  let prevSpeechRecognition: PropertyDescriptor | undefined;
  let prevWebkitSpeechRecognition: PropertyDescriptor | undefined;

  class FakeNativeBrowserSpeechRecognition implements SegmentSpeechRecognitionLike {
    static instances: FakeNativeBrowserSpeechRecognition[] = [];
    continuous = true;
    interimResults = true;
    lang = "vi-VN";
    maxAlternatives = 1;
    onresult: ((event: SegmentSpeechEvent) => void) | null = null;
    onerror: ((event: { error?: string }) => void) | null = null;
    onend: (() => void) | null = null;
    started = false;
    stopped = false;

    constructor() {
      FakeNativeBrowserSpeechRecognition.instances.push(this);
    }

    start(): void {
      this.started = true;
    }

    stop(): void {
      this.stopped = true;
      this.onend?.();
    }

    abort(): void {
      this.stopped = true;
    }

    emitResult(transcript: string, isFinal = true): void {
      this.onresult?.({
        resultIndex: 0,
        results: {
          length: 1,
          0: {
            isFinal,
            length: 1,
            0: { transcript, confidence: 0.94 },
          },
        },
      });
    }
  }

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetVoiceLockAndPolicyForTests();
    resetVoiceEngineStatus();
    resetLocalSttEmergencyStateForTests();
    FakeNativeBrowserSpeechRecognition.instances = [];
    prevSpeechRecognition = Object.getOwnPropertyDescriptor(
      window,
      "SpeechRecognition",
    );
    prevWebkitSpeechRecognition = Object.getOwnPropertyDescriptor(
      window,
      "webkitSpeechRecognition",
    );
    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: FakeNativeBrowserSpeechRecognition,
    });
    Object.defineProperty(window, "webkitSpeechRecognition", {
      configurable: true,
      value: FakeNativeBrowserSpeechRecognition,
    });
  });

  afterEach(() => {
    if (prevSpeechRecognition) {
      Object.defineProperty(window, "SpeechRecognition", prevSpeechRecognition);
    } else {
      Reflect.deleteProperty(window, "SpeechRecognition");
    }
    if (prevWebkitSpeechRecognition) {
      Object.defineProperty(
        window,
        "webkitSpeechRecognition",
        prevWebkitSpeechRecognition,
      );
    } else {
      Reflect.deleteProperty(window, "webkitSpeechRecognition");
    }
  });

  function make503Error(): ServiceError {
    return new ServiceError({
      code: "STT_TEMPORARILY_UNAVAILABLE",
      message: "Local STT worker unavailable",
      status: 503,
      request_id: "req-503",
      retryable: true,
    });
  }

  it("stays 100% local in local_only mode and NEVER invokes browser SpeechRecognition on 503", async () => {
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleSttFallback: false,
    });
    const transcribe = vi.fn().mockRejectedValue(make503Error());
    const rec = new LocalSegmentSpeechRecognition(
      { transcribe } as unknown as SpeechService,
      () => ({ sessionId: "sess-local", pageId: "p-1" }),
    );

    const internal = rec as unknown as {
      active: boolean;
      consumeSamples16k: (chunk: Float32Array) => void;
    };
    internal.active = true;

    const voiced = new Float32Array(640).fill(0.05);
    const silent = new Float32Array(640).fill(0);
    for (let i = 0; i < 10; i += 1) internal.consumeSamples16k(voiced);
    for (let i = 0; i < 20; i += 1) internal.consumeSamples16k(silent);
    await new Promise((resolve) => setTimeout(resolve, 320));
    rec.stop();

    expect(FakeNativeBrowserSpeechRecognition.instances).toHaveLength(0);
    expect(getVoiceEngineStatus().stt.tier).toBe("idle");
  });

  it("seamlessly activates browser SpeechRecognition on 503 when Google STT fallback is enabled, forwards onresult, and flips badge to Online", async () => {
    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleSttFallback: true,
    });
    const transcribe = vi.fn().mockRejectedValue(make503Error());
    const rec = new LocalSegmentSpeechRecognition(
      { transcribe } as unknown as SpeechService,
      () => ({ sessionId: "sess-online", pageId: "p-1" }),
    );

    const emitted: Array<{ isFinal: boolean; transcript: string }> = [];
    rec.onresult = (ev) => {
      const item = ev.results[ev.resultIndex];
      emitted.push({
        isFinal: item.isFinal,
        transcript: item[0].transcript,
      });
    };

    const internal = rec as unknown as {
      active: boolean;
      consumeSamples16k: (chunk: Float32Array) => void;
    };
    internal.active = true;

    const voiced = new Float32Array(640).fill(0.05);
    const silent = new Float32Array(640).fill(0);
    for (let i = 0; i < 10; i += 1) internal.consumeSamples16k(voiced);
    for (let i = 0; i < 20; i += 1) internal.consumeSamples16k(silent);
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(FakeNativeBrowserSpeechRecognition.instances).toHaveLength(1);
    const nativeRec = FakeNativeBrowserSpeechRecognition.instances[0]!;
    expect(nativeRec.started).toBe(true);
    expect(nativeRec.lang).toBe("vi-VN");
    expect(nativeRec.continuous).toBe(true);
    expect(nativeRec.interimResults).toBe(true);

    // Voice engine status flipped to browser fallback
    const status = getVoiceEngineStatus();
    expect(status.stt.tier).toBe("browser_default");
    expect(status.stt.shortLabel).toBe("Trình duyệt");
    expect(status.stt.fallbackUsed).toBe(true);
    expect(status.stt.fallbackReason).toBe("LOCAL_STT_UNAVAILABLE");

    // Emitted interim & final results flow cleanly through rec.onresult
    nativeRec.emitResult("nhà em có", false);
    nativeRec.emitResult("nhà em có một chú mèo", true);
    expect(emitted).toEqual([
      { isFinal: false, transcript: "nhà em có" },
      { isFinal: true, transcript: "nhà em có một chú mèo" },
    ]);

    rec.stop();
    expect(nativeRec.stopped).toBe(true);
  });

  it("never activates Google Browser SpeechRecognition under default local_only privacy policy when WASM is unavailable", () => {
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
    const transcribe = vi.fn();
    const rec = new LocalSegmentSpeechRecognition(
      { transcribe } as unknown as SpeechService,
      () => ({ sessionId: "sess-default-private", pageId: "p-1" }),
    );

    rec.start();

    expect(FakeNativeBrowserSpeechRecognition.instances).toHaveLength(0);
    rec.abort();
  });

  it("immediately activates browser Online STT on start() with zero 503 uploads when Google fallback is opted-in and local is down", () => {
    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleSttFallback: true,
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
    const transcribe = vi.fn();
    const rec = new LocalSegmentSpeechRecognition(
      { transcribe } as unknown as SpeechService,
      () => ({ sessionId: "sess-default-auto", pageId: "p-1" }),
    );

    rec.start();

    expect(transcribe).not.toHaveBeenCalled();
    expect(FakeNativeBrowserSpeechRecognition.instances).toHaveLength(1);
    expect(FakeNativeBrowserSpeechRecognition.instances[0]?.started).toBe(true);
    expect(getVoiceEngineStatus().stt.tier).toBe("browser_default");
    rec.stop();
  });

  it("does NOT jump to Online on a single transient 503 hiccup — retries Local Offline and recovers with zero Online calls", async () => {
    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleSttFallback: true,
    });
    let callNum = 0;
    const transcribe = vi.fn(async () => {
      callNum += 1;
      if (callNum === 1) {
        throw make503Error();
      }
      return {
        text: "nhà em có một chú mèo",
        language_code: "vi",
      };
    });
    const rec = new LocalSegmentSpeechRecognition(
      { transcribe } as unknown as SpeechService,
      () => ({ sessionId: "sess-transient", pageId: "p-1" }),
    );
    rec.interimResults = false;

    const emitted: Array<{ isFinal: boolean; transcript: string }> = [];
    rec.onresult = (ev) => {
      const item = ev.results[ev.resultIndex];
      emitted.push({
        isFinal: item.isFinal,
        transcript: item[0].transcript,
      });
    };

    const internal = rec as unknown as {
      active: boolean;
      consumeSamples16k: (chunk: Float32Array) => void;
    };
    internal.active = true;

    const voiced = new Float32Array(640).fill(0.05);
    const silent = new Float32Array(640).fill(0);
    for (let i = 0; i < 10; i += 1) internal.consumeSamples16k(voiced);
    for (let i = 0; i < 20; i += 1) internal.consumeSamples16k(silent);
    await new Promise((resolve) => setTimeout(resolve, 350));

    // Stayed 100% Local Offline — never spawned Browser SpeechRecognition!
    expect(FakeNativeBrowserSpeechRecognition.instances).toHaveLength(0);
    expect(getVoiceEngineStatus().stt.tier).toBe("idle");
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(emitted).toEqual([
      { isFinal: true, transcript: "nhà em có một chú mèo" },
    ]);
  });

  it("auto-recovers back Online -> Offline when local STT health becomes ready again", () => {
    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleSttFallback: true,
    });
    // First simulate emergency Online state during a confirmed outage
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
    const transcribe = vi.fn();
    const rec1 = new LocalSegmentSpeechRecognition(
      { transcribe } as unknown as SpeechService,
      () => ({ sessionId: "sess-rec-1", pageId: "p-1" }),
    );
    rec1.start();
    expect(getVoiceEngineStatus().stt.tier).toBe("browser_default");
    expect(FakeNativeBrowserSpeechRecognition.instances).toHaveLength(1);
    rec1.stop();

    // Now local worker recovers -> fresh health reports ready!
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
    const rec2 = new LocalSegmentSpeechRecognition(
      { transcribe } as unknown as SpeechService,
      () => ({ sessionId: "sess-rec-2", pageId: "p-1" }),
    );
    rec2.start();

    // Badge restored to ViRead recognition and did NOT spawn another browser recognizer!
    expect(getVoiceEngineStatus().stt.tier).toBe("local_offline");
    expect(getVoiceEngineStatus().stt.shortLabel).toBe("ViRead");
    expect(FakeNativeBrowserSpeechRecognition.instances).toHaveLength(1);
    rec2.abort();
  });

  it("recognizes all technical 5xx/429/network/code STT unavailability error shapes", () => {
    expect(
      isTechnicalSttUnavailabilityError(
        new ServiceError({
          code: "STT_UNAVAILABLE",
          message: "down",
          status: 504,
          request_id: "r1",
          retryable: true,
        }),
      ),
    ).toBe(true);
    expect(
      isTechnicalSttUnavailabilityError({
        code: "LOCAL_STT_BUSY",
        status: 503,
      }),
    ).toBe(true);
    expect(
      isTechnicalSttUnavailabilityError({
        code: "GOOGLE_STT_UNAVAILABLE",
      }),
    ).toBe(true);
    expect(
      isTechnicalSttUnavailabilityError(new TypeError("Failed to fetch")),
    ).toBe(true);
    expect(
      isTechnicalSttUnavailabilityError(
        new DOMException("aborted", "AbortError"),
      ),
    ).toBe(false);
  });

  it("reduces rolling interim HTTP amplification via VAD voiced gating and speech-pause boundaries", async () => {
    const sources: string[] = [];
    const transcribe = vi.fn(
      async (_blob: Blob, opts?: { source?: string }) => {
        sources.push(opts?.source ?? "unknown");
        return { text: "nhà em có một", language_code: "vi" };
      },
    );
    const rec = new LocalSegmentSpeechRecognition(
      { transcribe } as unknown as SpeechService,
      () => ({
        sessionId: "sess-vad",
        pageId: "p-1",
        keyterms: SCREENSHOT_KEYTERMS,
      }),
    );

    const internal = rec as unknown as {
      active: boolean;
      consumeSamples16k: (chunk: Float32Array) => void;
    };
    internal.active = true;

    const frame = 640; // 40ms @ 16kHz
    const voiced = new Float32Array(frame).fill(0.05);
    const silent = new Float32Array(frame).fill(0);

    // 1.6s continuous speech (40 frames) -> gated to <= 4 interims (was 10+ at 160ms step)
    for (let i = 0; i < 40; i += 1) {
      internal.consumeSamples16k(voiced);
      await Promise.resolve();
    }
    const interimsAfterContinuous = sources.filter(
      (s) => s === "local_live_interim",
    ).length;
    expect(interimsAfterContinuous).toBeGreaterThanOrEqual(2);
    expect(interimsAfterContinuous).toBeLessThanOrEqual(4);

    // 600ms trailing silence -> VAD prevents redundant re-uploads over silence, then flushes once
    for (let i = 0; i < 15; i += 1) {
      internal.consumeSamples16k(silent);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));

    const totalInterims = sources.filter(
      (s) => s === "local_live_interim",
    ).length;
    const totalFinals = sources.filter(
      (s) => s === "local_live_segment",
    ).length;
    expect(totalInterims).toBeLessThanOrEqual(4);
    expect(totalFinals).toBe(1);
  });

  it("enables 220ms cadence and 100ms pause-boundary WASM interims with interim:true while keeping final flush non-interim", async () => {
    const wasmCalls: Array<{
      len: number;
      voicedDurationMs?: number;
      interim?: boolean;
    }> = [];
    const cancelledIds: string[] = [];
    class FakeReadyWasmWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: ErrorEvent) => void) | null = null;
      postMessage(msg: {
        type: string;
        id: string;
        samples?: Float32Array;
        voicedDurationMs?: number;
        interim?: boolean;
      }) {
        if (msg.type === "cancel") {
          cancelledIds.push(msg.id);
          return;
        }
        queueMicrotask(() => {
          if (msg.type === "init") {
            this.onmessage?.({
              data: { type: "ready", id: msg.id },
            } as MessageEvent);
          } else if (msg.type === "transcribe") {
            wasmCalls.push({
              len: msg.samples?.length ?? 0,
              voicedDurationMs: msg.voicedDurationMs,
              interim: msg.interim,
            });
            this.onmessage?.({
              data: {
                type: "result",
                id: msg.id,
                text: "nhà em có",
                decodeMs: 10,
              },
            } as MessageEvent);
          }
        });
      }
      terminate() {}
    }

    const { getBrowserWasmSttClient, resetBrowserWasmSttForTests } =
      await import("@/lib/reading/browser-wasm-stt");
    vi.stubGlobal("Worker", FakeReadyWasmWorker);
    if (!globalThis.crypto?.subtle) {
      vi.stubGlobal("crypto", { subtle: { digest: vi.fn() } });
    }
    resetBrowserWasmSttForTests();

    try {
      await getBrowserWasmSttClient().init();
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
      const transcribe = vi.fn();
      const rec = new LocalSegmentSpeechRecognition(
        { transcribe } as unknown as SpeechService,
        () => ({ sessionId: "sess-wasm-cadence", pageId: "p-1" }),
      );
      const interims: string[] = [];
      const finals: string[] = [];
      rec.onresult = (ev) => {
        const item = ev.results[ev.resultIndex];
        if (!item) return;
        if (item.isFinal) finals.push(item[0].transcript);
        else interims.push(item[0].transcript);
      };
      rec.start();

      const internal = rec as unknown as {
        active: boolean;
        usingWasmStt: boolean;
        consumeSamples16k: (chunk: Float32Array) => void;
      };
      expect(internal.usingWasmStt).toBe(true);
      internal.active = true;

      const voiced = new Float32Array(640).fill(0.05); // 40ms @ 16kHz
      const silent = new Float32Array(640).fill(0);

      // 160ms speech (< 180ms WASM minimum voiced gate) -> no interim yet
      for (let i = 0; i < 4; i += 1) {
        internal.consumeSamples16k(voiced);
      }
      await Promise.resolve();
      expect(wasmCalls).toHaveLength(0);

      // +40ms -> 200ms voiced (>= 180ms gate, < 220ms regular step) + 160ms quiet frames
      // (first quiet frame is ignored as a single-frame glottal dip, remaining 3 = 120ms >= 100ms pause boundary)
      internal.consumeSamples16k(voiced);
      for (let i = 0; i < 4; i += 1) {
        internal.consumeSamples16k(silent);
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(wasmCalls).toHaveLength(1);
      expect(wasmCalls[0]?.interim).toBe(true);
      expect(interims).toEqual(["nhà em có"]);

      // Continue remaining silence up to SILENCE_FLUSH_MS -> 1 final non-interim decode
      for (let i = 0; i < 11; i += 1) {
        internal.consumeSamples16k(silent);
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(wasmCalls).toHaveLength(2);
      expect(wasmCalls[1]?.interim).toBeFalsy();
      expect(finals).toEqual(["nhà em có"]);
      expect(cancelledIds).toEqual([]);
      expect(transcribe).not.toHaveBeenCalled();
      rec.abort();
    } finally {
      resetBrowserWasmSttForTests();
      vi.unstubAllGlobals();
    }
  });
});

describe("LocalSegmentSpeechRecognition quiz silenceFlushMs & short utterance handling", () => {
  function captureTimedSegments(
    ...responses: ({ text: string; words?: WordTimestamp[] } | Error)[]
  ) {
    const transcribe = vi.fn(async () => {
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    });
    const rec = new LocalSegmentSpeechRecognition({
      transcribe,
    } as unknown as SpeechService);
    const results: SegmentSpeechResultItem[] = [];
    rec.interimResults = false;
    rec.onresult = (event) => results.push(event.results[event.resultIndex]);
    const capture = rec as unknown as {
      active: boolean;
      consumeSamples16k: (chunk: Float32Array) => void;
      uploadChain: Promise<void>;
    };
    capture.active = true;
    const feedSamples = (samples: Float32Array) => {
      for (let i = 0; i < samples.length; i += 320) {
        capture.consumeSamples16k(samples.subarray(i, i + 320));
      }
    };
    return {
      results,
      feedSamples,
      settled: () => capture.uploadChain,
      feed: (durationMs: number, amplitude: number) =>
        feedSamples(new Float32Array(durationMs * 16).fill(amplitude)),
    };
  }

  const word = (text: string, start: number, end: number): WordTimestamp => ({
    text,
    start,
    end,
    logprob: null,
  });

  it.each(["", "mẹ"])(
    "keeps a later untimed repetition when the intervening forced segment contributes only %j",
    async (middle) => {
      const { results, feed, settled } = captureTimedSegments(
        { text: "gọi mẹ" },
        { text: middle },
        { text: "mẹ ơi" },
      );
      feed(7800, 0.05);
      feed(400, 0);
      await settled();
      expect(results.map((item) => item[0].transcript)).toEqual([
        "gọi mẹ",
        "mẹ ơi",
      ]);
    },
  );

  it.each([
    { pause: 0, expected: "ơi" },
    { pause: 460, expected: "mẹ ơi" },
    { pause: 820, expected: "mẹ ơi" },
  ])(
    "untimed overlap preserves speech after a $pause ms break when shared samples contain only silence",
    async ({ pause, expected }) => {
      const { results, feed, settled } = captureTimedSegments(
        { text: "gọi mẹ" },
        { text: "mẹ ơi" },
      );
      feed(3500, 0.05);
      feed(pause, 0);
      feed(600, 0.05);
      feed(400, 0);
      await settled();
      expect(results.map((item) => item[0].transcript)).toEqual([
        "gọi mẹ",
        expected,
      ]);
    },
  );

  it("does not bridge a failed decode when the next phrase starts with the same word", async () => {
    const { results, feed, settled } = captureTimedSegments(
      { text: "gọi mẹ" },
      new Error("decode failed"),
      new Error("retry failed"),
      { text: "mẹ ơi" },
    );
    feed(3600, 0.05);
    await settled();
    feed(3600, 0.05);
    await settled();
    feed(600, 0.05);
    feed(400, 0);
    await settled();
    expect(results.map((item) => item[0].transcript)).toEqual([
      "gọi mẹ",
      "mẹ ơi",
    ]);
  });

  it("keeps matching adjacent audio eligible for deduplication even at a very low level", async () => {
    const { results, feed, settled } = captureTimedSegments(
      { text: "gọi mẹ" },
      { text: "mẹ ơi" },
    );
    feed(3500, 0.05);
    feed(100, 0.0001);
    feed(360, 0);
    feed(600, 0.05);
    feed(400, 0);
    await settled();
    expect(results.map((item) => item[0].transcript)).toEqual(["gọi mẹ", "ơi"]);
  });

  it.each([1800, 2500])(
    "preserves a %d ms pause between capture-relative word timings despite queued STT",
    async (pauseMs) => {
      const { results, feed } = captureTimedSegments(
        { text: "Na", words: [word("Na", 0.25, 0.4)] },
        { text: "ra", words: [word("ra", 0.45, 0.6)] },
      );
      feed(400, 0.05);
      feed(pauseMs, 0);
      feed(400, 0.05);
      feed(400, 0);
      await vi.waitFor(() => expect(results).toHaveLength(2));

      const first = extractSegmentResultMeta(results[0]);
      const second = extractSegmentResultMeta(results[1]);
      expect(first?.wordTimingOriginAt).toEqual(expect.any(Number));
      expect(second?.wordTimingOriginAt).toEqual(expect.any(Number));
      const pause =
        (second!.wordTimingOriginAt! - first!.wordTimingOriginAt!) / 1000 +
        second!.words![0].start -
        first!.words![0].end;
      expect(pause).toBeCloseTo(pauseMs / 1000);
    },
  );

  it("preserves injected silence when segmenting PCM from the Vietnamese phonics sample", async () => {
    const wav = readFileSync(
      resolve(__dirname, "../../public/audio/word-samples/thuc-sac.wav"),
    );
    const sourceRate = wav.readUInt32LE(24);
    const pcm = wav.subarray(wav.indexOf("data") + 8);
    // Use the voiced 240–440 ms region of the checked-in 48 kHz PCM fixture.
    const voiced = Float32Array.from(
      { length: sourceRate * 0.2 },
      (_, i) => pcm.readInt16LE((sourceRate * 0.24 + i) * 2) / 32768,
    );
    const samples = downsampleTo16k(voiced, sourceRate);
    const { results, feed, feedSamples } = captureTimedSegments(
      { text: "thức", words: [word("thức", 0, 0.2)] },
      { text: "thức", words: [word("thức", 0.45, 0.65)] },
    );
    feedSamples(samples);
    feed(2500, 0);
    feedSamples(samples);
    feed(400, 0);
    await vi.waitFor(() => expect(results).toHaveLength(2));
    const [first, second] = results;
    const pauseMs =
      second.wordTimingOriginAt! +
      1000 * second.words![0].start -
      (first.wordTimingOriginAt! + 1000 * first.words![0].end);
    expect(pauseMs).toBeCloseTo(2500);
  });

  it.each([
    { start: 0.12, expected: "ra" },
    { start: 0.26, expected: "Na ra" },
    { start: 0.35, expected: "Na ra" },
  ])(
    "only strips an overlapping Na when its timing matches the previous occurrence ($start)",
    async ({ start, expected }) => {
      const { results, feed } = captureTimedSegments(
        { text: "Bé Na", words: [word("Bé", 3.1, 3.3), word("Na", 3.4, 3.58)] },
        {
          text: "Na ra",
          words: [word("Na", start, start + 0.18), word("ra", 0.65, 0.82)],
        },
      );
      feed(3600, 0.05);
      feed(600, 0.05);
      feed(400, 0);
      await vi.waitFor(() => expect(results).toHaveLength(2));
      expect(results[1][0].transcript).toBe(expected);
      expect(results[1].words?.map(({ text }) => text)).toEqual(
        expected.split(" "),
      );
    },
  );

  it.each([
    { fragmentEnd: 0.04, first: 0.02, second: 0.26, expected: "mốt" },
    {
      fragmentEnd: 0.15,
      first: 0.02,
      second: 0.26,
      expected: "ngày hai mươi mốt",
    },
    {
      fragmentEnd: 0.04,
      first: 0.14,
      second: 0.38,
      expected: "ngày hai mươi mốt",
    },
    {
      fragmentEnd: 0.04,
      first: 0.02,
      second: 0.48,
      expected: "ngày hai mươi mốt",
    },
  ])(
    "handles an overlapping decoder fragment without dropping new speech ($fragmentEnd, $first, $second)",
    async ({ fragmentEnd, first, second, expected }) => {
      const { results, feed, settled } = captureTimedSegments(
        {
          text: "bài hai mươi",
          words: [
            word("bài", 3.1, 3.34),
            word("hai", 3.37, 3.56),
            word("mươi", 3.57, 3.61),
          ],
        },
        {
          text: "ngày hai mươi mốt",
          words: [
            word("ngày", 0, fragmentEnd),
            word("hai", first, first + 0.24),
            word("mươi", second, second + 0.16),
            word("mốt", 0.65, 0.89),
          ],
        },
      );
      feed(3600, 0.05);
      feed(700, 0.05);
      feed(400, 0);
      await settled();
      expect(results[1][0].transcript).toBe(expected);
      expect(results[1].words?.map(({ text }) => text)).toEqual(
        expected.split(" "),
      );
    },
  );

  it("preserves default 300ms silenceFlushMs for reading mode", async () => {
    const finals: string[] = [];
    const transcribe = vi.fn(async () => ({
      text: "mèo con",
      language_code: "vi",
    }));
    const rec = new LocalSegmentSpeechRecognition(
      { transcribe } as unknown as SpeechService,
      () => ({ sessionId: "sess-default-vad", pageId: "p-1" }),
    );
    rec.interimResults = false;
    rec.onresult = (ev) => {
      const item = ev.results[ev.resultIndex];
      if (item?.isFinal) finals.push(item[0].transcript);
    };

    const internal = rec as unknown as {
      active: boolean;
      consumeSamples16k: (chunk: Float32Array) => void;
    };
    internal.active = true;

    const voiced = new Float32Array(640).fill(0.05); // 40ms
    const silent = new Float32Array(640).fill(0); // 40ms
    for (let i = 0; i < 10; i += 1) internal.consumeSamples16k(voiced); // 400ms speech
    for (let i = 0; i < 9; i += 1) internal.consumeSamples16k(silent); // 360ms silence (>300ms)
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(finals).toEqual(["mèo con"]);
  });

  it("keeps 'Đáp án... A' as one combined segment when silenceFlushMs is 600ms", async () => {
    const finals: string[] = [];
    const transcribe = vi.fn(async () => ({
      text: "đáp án A",
      language_code: "vi",
    }));
    const rec = new LocalSegmentSpeechRecognition(
      { transcribe } as unknown as SpeechService,
      () => ({ sessionId: "sess-quiz-vad", pageId: "p-1" }),
      undefined,
      undefined,
      { silenceFlushMs: 600 },
    );
    rec.interimResults = false;
    rec.onresult = (ev) => {
      const item = ev.results[ev.resultIndex];
      if (item?.isFinal) finals.push(item[0].transcript);
    };

    const internal = rec as unknown as {
      active: boolean;
      consumeSamples16k: (chunk: Float32Array) => void;
    };
    internal.active = true;

    const voiced = new Float32Array(640).fill(0.05); // 40ms
    const silent = new Float32Array(640).fill(0); // 40ms

    // 240ms speech ("Đáp án") + 400ms thinking pause + 180ms speech ("A")
    for (let i = 0; i < 6; i += 1) internal.consumeSamples16k(voiced);
    for (let i = 0; i < 10; i += 1) internal.consumeSamples16k(silent);
    await Promise.resolve();
    expect(transcribe).not.toHaveBeenCalled();

    for (let i = 0; i < 5; i += 1) internal.consumeSamples16k(voiced);
    for (let i = 0; i < 16; i += 1) internal.consumeSamples16k(silent); // 640ms trailing silence
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(finals).toEqual(["đáp án A"]);
  });

  it("scales clause-flush silence when silenceFlushMs is 600ms so >1.8s polite utterances are not split at 160ms", async () => {
    const transcribe = vi.fn(async () => ({
      text: "dạ thưa cô con xin chọn đáp án A",
      language_code: "vi",
    }));
    const rec = new LocalSegmentSpeechRecognition(
      { transcribe } as unknown as SpeechService,
      () => ({ sessionId: "sess-quiz-clause", pageId: "p-1" }),
      undefined,
      undefined,
      { silenceFlushMs: 600 },
    );
    rec.interimResults = false;

    const internal = rec as unknown as {
      active: boolean;
      consumeSamples16k: (chunk: Float32Array) => void;
    };
    internal.active = true;

    const voiced = new Float32Array(640).fill(0.05); // 40ms
    const silent = new Float32Array(640).fill(0); // 40ms

    // 1920ms speech (>= 1800ms CLAUSE_FLUSH_MIN_SPEECH_MS) + 240ms breath pause (< 450ms scaled clause silence)
    for (let i = 0; i < 48; i += 1) internal.consumeSamples16k(voiced);
    for (let i = 0; i < 6; i += 1) internal.consumeSamples16k(silent);
    await Promise.resolve();
    expect(transcribe).not.toHaveBeenCalled();

    for (let i = 0; i < 5; i += 1) internal.consumeSamples16k(voiced);
    for (let i = 0; i < 16; i += 1) internal.consumeSamples16k(silent); // 640ms silence
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(transcribe).toHaveBeenCalledTimes(1);
  });

  it("flushes short 160ms 'A' utterances cleanly as 1 final segment in both HTTP and WASM modes", async () => {
    // 1. HTTP mode
    const uploadedMeta: Array<{ size: number; voicedDurationMs?: number }> = [];
    const transcribe = vi.fn(
      async (blob: Blob, opts?: { voicedDurationMs?: number }) => {
        uploadedMeta.push({
          size: blob.size,
          voicedDurationMs: opts?.voicedDurationMs,
        });
        return { text: "A", language_code: "vi" };
      },
    );
    const httpRec = new LocalSegmentSpeechRecognition(
      { transcribe } as unknown as SpeechService,
      () => ({ sessionId: "sess-short-http", pageId: "p-1" }),
      undefined,
      undefined,
      { silenceFlushMs: 600 },
    );
    httpRec.interimResults = false;
    const httpFinals: string[] = [];
    httpRec.onresult = (ev) => {
      const item = ev.results[ev.resultIndex];
      if (item?.isFinal) httpFinals.push(item[0].transcript);
    };
    const httpInternal = httpRec as unknown as {
      active: boolean;
      consumeSamples16k: (chunk: Float32Array) => void;
    };
    httpInternal.active = true;

    const voiced = new Float32Array(640).fill(0.05); // 40ms
    const silent = new Float32Array(640).fill(0); // 40ms
    for (let i = 0; i < 4; i += 1) httpInternal.consumeSamples16k(voiced); // 160ms
    for (let i = 0; i < 16; i += 1) httpInternal.consumeSamples16k(silent); // 640ms
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(uploadedMeta[0]?.voicedDurationMs).toBeGreaterThanOrEqual(90);
    // 160ms speech (5120B) + <=160ms trimmed trailing silence (5120B) + 44B WAV header <= 12KB
    expect(uploadedMeta[0]?.size).toBeLessThan(14_000);
    expect(httpFinals).toEqual(["A"]);

    // 2. WASM mode (< 550ms interim guard must NOT drop short final)
    const wasmCalls: Array<{ voicedDurationMs?: number }> = [];
    class FakeWasmWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: ErrorEvent) => void) | null = null;
      postMessage(msg: {
        type: string;
        id: string;
        voicedDurationMs?: number;
      }) {
        queueMicrotask(() => {
          if (msg.type === "init") {
            this.onmessage?.({
              data: { type: "ready", id: msg.id },
            } as MessageEvent);
          } else if (msg.type === "transcribe") {
            wasmCalls.push({ voicedDurationMs: msg.voicedDurationMs });
            this.onmessage?.({
              data: { type: "result", id: msg.id, text: "A", decodeMs: 5 },
            } as MessageEvent);
          }
        });
      }
      terminate() {}
    }

    const { getBrowserWasmSttClient, resetBrowserWasmSttForTests } =
      await import("@/lib/reading/browser-wasm-stt");
    vi.stubGlobal("Worker", FakeWasmWorker);
    if (!globalThis.crypto?.subtle) {
      vi.stubGlobal("crypto", { subtle: { digest: vi.fn() } });
    }
    resetBrowserWasmSttForTests();

    try {
      await getBrowserWasmSttClient().init();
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
      const wasmRec = new LocalSegmentSpeechRecognition(
        { transcribe: vi.fn() } as unknown as SpeechService,
        () => ({ sessionId: "sess-short-wasm", pageId: "p-1" }),
        undefined,
        undefined,
        { silenceFlushMs: 600 },
      );
      const wasmFinals: string[] = [];
      wasmRec.onresult = (ev) => {
        const item = ev.results[ev.resultIndex];
        if (item?.isFinal) wasmFinals.push(item[0].transcript);
      };
      wasmRec.start();

      const wasmInternal = wasmRec as unknown as {
        active: boolean;
        usingWasmStt: boolean;
        consumeSamples16k: (chunk: Float32Array) => void;
      };
      expect(wasmInternal.usingWasmStt).toBe(true);
      wasmInternal.active = true;

      for (let i = 0; i < 4; i += 1) wasmInternal.consumeSamples16k(voiced);
      for (let i = 0; i < 16; i += 1) wasmInternal.consumeSamples16k(silent);
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(wasmCalls).toHaveLength(1);
      expect(wasmCalls[0]?.voicedDurationMs).toBe(160);
      expect(wasmFinals).toEqual(["A"]);
      wasmRec.abort();
    } finally {
      resetBrowserWasmSttForTests();
      resetVoiceEngineStatus();
      vi.unstubAllGlobals();
    }
  });

  it("forwards silenceFlushMs through resolveLocalFirstSpeechRecognitionConstructor", async () => {
    const transcribe = vi.fn(async () => ({
      text: "đáp án B",
      language_code: "vi",
    }));
    const Ctor = resolveLocalFirstSpeechRecognitionConstructor(
      { AudioContext: vi.fn() as unknown as typeof AudioContext },
      { transcribe } as unknown as SpeechService,
      () => ({ sessionId: "sess-bound", pageId: "p-1", keyterms: ["đáp án"] }),
      undefined,
      { silenceFlushMs: 600 },
    );
    expect(Ctor).toBeDefined();
    const rec = new Ctor!();
    rec.interimResults = false;

    const internal = rec as unknown as {
      active: boolean;
      consumeSamples16k: (chunk: Float32Array) => void;
    };
    internal.active = true;

    const voiced = new Float32Array(640).fill(0.05);
    const silent = new Float32Array(640).fill(0);
    for (let i = 0; i < 5; i += 1) internal.consumeSamples16k(voiced); // 200ms
    for (let i = 0; i < 10; i += 1) internal.consumeSamples16k(silent); // 400ms (< 600ms)
    await Promise.resolve();
    expect(transcribe).not.toHaveBeenCalled();

    for (let i = 0; i < 6; i += 1) internal.consumeSamples16k(silent); // +240ms -> 640ms
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(transcribe).toHaveBeenCalledWith(
      expect.any(Blob),
      expect.objectContaining({ keyterms: ["đáp án"] }),
    );
  });
});
