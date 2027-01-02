import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
import { setVoicePolicyPreferences } from "@/lib/reading/session-voice-lock";
import {
  AudioQualityMonitor,
  hasShortWordBlockingAudioIssue,
  hasUnusableAudio,
} from "@/lib/reading/audio-quality";
import { resetBrowserWasmSttForTests } from "@/lib/reading/browser-wasm-stt";
import { classifyRetryTranscript } from "@/lib/reading/retry-word-recognition";
import { prepareShortWordAudio } from "@/lib/reading/short-word-audio";
import {
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
} from "@/lib/reading/voice-engine-status";
import {
  PHRASE_CAPTURE_CONFIG,
  SHORT_WORD_CAPTURE_CONFIG,
  SHORT_WORD_CONTEXT_RETRY_THRESHOLD,
  classifyShortWordFailureLabel,
  evaluateRecordedShortWord,
  hasShortWordSpeechActivity,
  shouldAttemptShortWordKeytermPass2,
  shouldAutoStopShortWordCapture,
} from "@/lib/reading/word-practice-engine";
import type { SpeechService } from "@/lib/api/speech-service";

function createSyntheticFormantSpeechFrame(
  length: number,
  sampleRate: number,
  amplitude: number,
): Float32Array {
  const frame = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const t = i / sampleRate;
    // Synthesize Vietnamese vowel /ɔ/ harmonics (F0=260Hz child pitch, F1=550Hz, F2=900Hz)
    const raw =
      0.55 * Math.sin(2 * Math.PI * 260 * t) +
      0.3 * Math.sin(2 * Math.PI * 550 * t) +
      0.15 * Math.sin(2 * Math.PI * 900 * t);
    frame[i] = amplitude * raw;
  }
  return frame;
}

function createNoiseFrame(length: number, rmsTarget: number): Float32Array {
  const frame = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    frame[i] = (i % 2 === 0 ? 1 : -1) * rmsTarget;
  }
  return frame;
}

describe("Short-word AudioQualityMonitor preset & capture timing", () => {
  it("keeps device-only short words off the server even if decoding is unavailable", async () => {
    setVoicePolicyPreferences({ providerMode: "local_only" });
    const transcribe = vi
      .fn()
      .mockResolvedValue({ text: "có", language_code: "vi" });
    const result = await evaluateRecordedShortWord({
      expectedWord: "có",
      audioBlob: new Blob(["device-only"]),
      speechService: { transcribe },
    });
    expect(transcribe).not.toHaveBeenCalled();
    expect(result.transcript).toBeNull();
    expect(["ENGINE_ERROR", "NOT_RECOGNIZED"]).toContain(result.status);
  });
  it("does not interpret the microphone meter's lowest step as full-scale audio", () => {
    expect(
      hasShortWordSpeechActivity({
        audioLevel: 1,
        isSpeakingNow: false,
        speechObserved: true,
        previousSpeechDurationMs: 170,
        hasLiveBrowserSpeech: false,
        quality: {
          status: "SPEECH_DETECTED",
          durationMs: 900,
          speechDurationMs: 170,
          silenceDurationMs: 600,
          rms: 0.0019,
          peak: 0.003,
          noiseFloor: 0.0015,
          clipped: false,
          isSpeaking: false,
        },
      }),
    ).toBe(false);
  });
  it("detects a single 180ms Vietnamese syllable starting early at t=40ms in short-word mode", () => {
    const monitor = new AudioQualityMonitor({ mode: "short-word" });
    const quiet = createNoiseFrame(320, 0.001);
    const vowel = createSyntheticFormantSpeechFrame(320, 16000, 0.04);

    // Opening 20ms quiet room noise, then immediate speech from t=40ms to t=220ms
    monitor.addFrame(quiet, 0);
    monitor.addFrame(quiet, 20);
    for (let t = 40; t <= 220; t += 20) {
      monitor.addFrame(vowel, t);
    }
    monitor.addFrame(quiet, 240);

    const snap = monitor.getSnapshot();
    expect(snap.status).toBe("SPEECH_DETECTED");
    expect(snap.speechDurationMs).toBeGreaterThanOrEqual(60);
    expect(snap.noiseFloor).toBeLessThan(0.01);
    expect(hasShortWordBlockingAudioIssue(snap)).toBe(false);
  });

  it("does not block soft Grade-1 voices (LOW_VOLUME/BACKGROUND_NOISE) from reaching STT in short-word gate", () => {
    const lowMonitor = new AudioQualityMonitor({ mode: "short-word" });
    const soft = createSyntheticFormantSpeechFrame(320, 16000, 0.004);
    for (let t = 0; t <= 240; t += 20) {
      lowMonitor.addFrame(soft, t);
    }
    const lowSnap = lowMonitor.getSnapshot();
    expect(lowSnap.status).toBe("LOW_VOLUME");
    expect(hasUnusableAudio(lowSnap)).toBe(true);
    expect(hasShortWordBlockingAudioIssue(lowSnap)).toBe(false);

    const silenceMonitor = new AudioQualityMonitor({ mode: "short-word" });
    const zero = new Float32Array(320);
    for (let t = 0; t <= 240; t += 20) {
      silenceMonitor.addFrame(zero, t);
    }
    expect(silenceMonitor.getSnapshot().status).toBe("SILENCE");
    expect(hasShortWordBlockingAudioIssue(silenceMonitor.getSnapshot())).toBe(
      true,
    );
  });

  it("stops promptly after a full quiet tail and guards 1-poll energy spikes", () => {
    expect(SHORT_WORD_CONTEXT_RETRY_THRESHOLD).toBe(1);
    expect(SHORT_WORD_CAPTURE_CONFIG.acousticSettleMs).toBe(20);
    expect(SHORT_WORD_CAPTURE_CONFIG.minCaptureMs).toBe(480);
    expect(SHORT_WORD_CAPTURE_CONFIG.postSpeechSilenceMs).toBe(280);
    expect(SHORT_WORD_CAPTURE_CONFIG.noSpeechTimeoutMs).toBe(3_500);
    expect(SHORT_WORD_CAPTURE_CONFIG.maxCaptureMs).toBe(4_800);

    expect(
      shouldAutoStopShortWordCapture({
        elapsedMs: 420,
        speechObserved: true,
        silenceElapsedMs: 280,
      }),
    ).toBe(false);

    expect(
      shouldAutoStopShortWordCapture({
        elapsedMs: 540,
        speechObserved: true,
        silenceElapsedMs: 220,
      }),
    ).toBe(false);

    expect(
      shouldAutoStopShortWordCapture({
        elapsedMs: 540,
        speechObserved: true,
        silenceElapsedMs: 280,
      }),
    ).toBe(true);

    // Explicit caller overrides remain honored
    expect(
      shouldAutoStopShortWordCapture({
        elapsedMs: 540,
        speechObserved: true,
        silenceElapsedMs: 400,
        config: { postSpeechSilenceMs: 520 },
      }),
    ).toBe(false);

    expect(
      shouldAutoStopShortWordCapture({
        elapsedMs: SHORT_WORD_CAPTURE_CONFIG.noSpeechTimeoutMs,
        speechObserved: false,
        silenceElapsedMs: SHORT_WORD_CAPTURE_CONFIG.noSpeechTimeoutMs,
      }),
    ).toBe(true);

    // Unguarded 1-poll liveRms >= 0.015 spike must NOT trigger speechObserved
    expect(
      hasShortWordSpeechActivity({
        isSpeakingNow: false,
        audioLevel: 0.03,
        quality: {
          status: "UNKNOWN",
          durationMs: 120,
          speechDurationMs: 0,
          silenceDurationMs: 0,
          rms: 0.03,
          peak: 0.05,
          noiseFloor: 0.002,
          clipped: false,
          isSpeaking: false,
        },
        hasLiveBrowserSpeech: false,
        speechObserved: false,
        previousSpeechDurationMs: 0,
      }),
    ).toBe(false);

    // Confirmed across multiple polls above noiseFloor (1.8x) -> true
    expect(
      hasShortWordSpeechActivity({
        isSpeakingNow: false,
        audioLevel: 0.02,
        quality: {
          status: "UNKNOWN",
          durationMs: 240,
          speechDurationMs: 0,
          silenceDurationMs: 0,
          rms: 0.012,
          peak: 0.03,
          noiseFloor: 0.003,
          clipped: false,
          isSpeaking: false,
        },
        hasLiveBrowserSpeech: false,
        speechObserved: false,
        previousSpeechDurationMs: 0,
        consecutiveEnergyPolls: 2,
      }),
    ).toBe(true);

    expect(
      hasShortWordSpeechActivity({
        isSpeakingNow: true,
        audioLevel: 0.02,
        hasLiveBrowserSpeech: false,
      }),
    ).toBe(true);
  });

  it("does not ask the recognizer for an answer after speech activity without a word", async () => {
    allowFixtureSpeechUpload();
    expect(
      shouldAttemptShortWordKeytermPass2({
        status: "NOT_RECOGNIZED",
        audioQuality: {
          status: "SPEECH_DETECTED",
          durationMs: 600,
          speechDurationMs: 220,
          silenceDurationMs: 300,
          rms: 0.03,
          peak: 0.08,
          noiseFloor: 0.002,
          clipped: false,
          isSpeaking: false,
        },
      }),
    ).toBe(false);

    expect(
      shouldAttemptShortWordKeytermPass2({
        status: "NOT_RECOGNIZED",
        transcript: "[tiếng đập]",
        audioQuality: {
          status: "SPEECH_DETECTED",
          durationMs: 600,
          speechDurationMs: 220,
          silenceDurationMs: 300,
          rms: 0.03,
          peak: 0.08,
          noiseFloor: 0.002,
          clipped: false,
          isSpeaking: false,
        },
      }),
    ).toBe(false);

    const calls: Array<readonly string[] | undefined> = [];
    const speech = {
      transcribe: vi.fn(async (_blob, opts) => {
        calls.push(opts?.keyterms);
        if (!opts?.keyterms) {
          return {
            text: "",
            language_code: "vi",
            language_probability: 0.5,
            words: null,
          };
        }
        return {
          text: "có",
          language_code: "vi",
          language_probability: 0.94,
          words: [{ text: "có", start: 0.05, end: 0.3, logprob: -0.68 }],
        };
      }),
    };

    const res = await evaluateRecordedShortWord({
      expectedWord: "có",
      audioBlob: new Blob(["audio"], { type: "audio/webm" }),
      audioQuality: {
        status: "SPEECH_DETECTED",
        durationMs: 600,
        speechDurationMs: 220,
        silenceDurationMs: 300,
        rms: 0.03,
        peak: 0.08,
        noiseFloor: 0.002,
        clipped: false,
        isSpeaking: false,
      },
      speechService: speech,
    });
    expect(res.status).toBe("UNCERTAIN");
    expect(res.source).toBe("SERVER_STT");
    expect(calls).toEqual([undefined]);
  });
});

describe("uncalibrated isolated-word evidence", () => {
  it.each([
    ["giấy", "cưới ông", "UNCERTAIN"],
    ["giấy", "bản tin giấy", "UNCERTAIN"],
    ["ngọn", "ngon", "UNCERTAIN"],
    ["ngọn", "ngon ngon", "UNCERTAIN"],
    ["ngọn", "ngọn", "CORRECT"],
    ["giấy", "giấy giấy", "CORRECT"],
    ["ngọn", "ngon ngọn", "CORRECT"],
    ["giấy", "máy bay giấy", "CORRECT"],
    ["giấy", "bút", "INCORRECT"],
  ])(
    "holds only the ambiguous case for %s heard as %s",
    (word, heard, status) => {
      expect(
        classifyRetryTranscript(word, heard, {
          contextPhrase: "Bé gấp máy bay giấy",
          uncalibrated: true,
        }),
      ).toBe(status);
    },
  );
});

describe("12 mandatory recognition test cases for target word 'có'", () => {
  beforeEach(() => allowFixtureSpeechUpload());
  const dummyBlob = new Blob(["synthetic-webm-audio"], { type: "audio/webm" });
  const goodQuality = {
    status: "SPEECH_DETECTED" as const,
    durationMs: 700,
    speechDurationMs: 240,
    silenceDurationMs: 420,
    rms: 0.04,
    peak: 0.09,
    noiseFloor: 0.002,
    clipped: false,
    isSpeaking: false,
  };

  const makeMockSpeech = (
    handler: SpeechService["transcribe"],
  ): Pick<SpeechService, "transcribe"> => ({
    transcribe: vi.fn(handler),
  });

  it.each([
    ["mà", null, "UNCERTAIN"],
    ["mà", "mà", "INCORRECT"],
    ["mà", "khác", "UNCERTAIN"],
    ["nhà có má", null, "UNCERTAIN"],
    ["nhà có má", "má", "UNCERTAIN"],
    ["mà má", null, "CORRECT"],
    ["má", null, "CORRECT"],
    ["bút", null, "INCORRECT"],
  ] as const)(
    "uses only word scores aligned to the full utterance %s (%s)",
    async (heard, scored, expected) => {
      const speech = makeMockSpeech(async () => ({
        text: heard,
        language_code: "vi",
        language_probability: 0.99,
        words: scored
          ? [{ text: scored, start: 0, end: 0.3, logprob: -0.1 }]
          : [],
      }));
      const result = await evaluateRecordedShortWord({
        expectedWord: "má",
        audioBlob: dummyBlob,
        audioQuality: goodQuality,
        speechService: speech,
      });
      expect(result.status).toBe(expected);
      expect(speech.transcribe).toHaveBeenCalledOnce();
    },
  );

  it("Case 1: 'có' clear single utterance -> CORRECT in 1 pass", async () => {
    const speech = makeMockSpeech(async () => ({
      text: "có",
      language_code: "vie",
      language_probability: 0.98,
      words: [{ text: "có", start: 0, end: 0.25, logprob: -0.08 }],
    }));
    const res = await evaluateRecordedShortWord({
      expectedWord: "có",
      audioBlob: dummyBlob,
      audioQuality: goodQuality,
      speechService: speech,
    });
    expect(res.status).toBe("CORRECT");
    expect(res.source).toBe("SERVER_STT");
    expect(speech.transcribe).toHaveBeenCalledTimes(1);
  });

  it("Case 2: 'Có.' with trailing punctuation -> CORRECT", () => {
    expect(classifyRetryTranscript("có", "Có.")).toBe("CORRECT");
  });

  it("Case 3: 'từ có ạ' short natural utterance -> CORRECT", () => {
    expect(classifyRetryTranscript("có", "từ có ạ")).toBe("CORRECT");
  });

  it("Case 4: 'có có' repeated child read -> CORRECT", () => {
    expect(classifyRetryTranscript("có", "có có")).toBe("CORRECT");
  });

  it("Case 5: 'có [tiếng đập]' with background click noise -> CORRECT", () => {
    expect(classifyRetryTranscript("có", "có [tiếng đập]")).toBe("CORRECT");
  });

  it("Case 6: wrong tone 'cò' -> INCORRECT (never false positive)", () => {
    expect(classifyRetryTranscript("có", "cò")).toBe("INCORRECT");
  });

  it("Case 7: missing tone 'co' -> INCORRECT", () => {
    expect(classifyRetryTranscript("có", "co")).toBe("INCORRECT");
  });

  it("Case 8: different vowel + tone 'cô' -> INCORRECT", () => {
    expect(classifyRetryTranscript("có", "cô")).toBe("INCORRECT");
  });

  it("Case 9: '[tiếng đập]' pure noise tag -> NOT_RECOGNIZED (never INCORRECT)", async () => {
    expect(classifyRetryTranscript("có", "[tiếng đập]")).toBe("NOT_RECOGNIZED");
    const speech = makeMockSpeech(async () => ({
      text: "[tiếng đập]",
      language_code: "vie",
      language_probability: 0.9,
      words: [],
    }));
    const res = await evaluateRecordedShortWord({
      expectedWord: "có",
      audioBlob: dummyBlob,
      audioQuality: goodQuality,
      speechService: speech,
    });
    expect(res.status).toBe("NOT_RECOGNIZED");
    expect(speech.transcribe).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["SILENCE", "có"],
    ["NO_AUDIO", "bút"],
    ["AUDIO_TOO_SHORT", "có"],
    ["INVALID_AUDIO", "bút"],
  ] as const)(
    "keeps %s unscored even when only a transcript arrives",
    async (status, heard) => {
      const speech = makeMockSpeech(async () => {
        throw new Error("Cannot decode a missing clip");
      });
      for (const audioBlob of [null, new Blob([])]) {
        const result = await evaluateRecordedShortWord({
          expectedWord: "có",
          audioBlob,
          audioQuality: { ...goodQuality, status, speechDurationMs: 0 },
          browserTranscript: heard,
          browserConfidence: 0.98,
          speechService: speech,
        });
        expect(result).toMatchObject({
          status: "NOT_RECOGNIZED",
          source: "AUDIO_QUALITY_GATE",
          transcript: null,
        });
      }
      expect(speech.transcribe).not.toHaveBeenCalled();
    },
  );

  it("accepts clear browser speech when no recorder is available", async () => {
    const speech = makeMockSpeech(async () => {
      throw new Error("Cannot decode a missing clip");
    });
    const result = await evaluateRecordedShortWord({
      expectedWord: "có",
      audioBlob: null,
      browserTranscript: "có",
      browserConfidence: 0.98,
      speechService: speech,
    });
    expect(result).toMatchObject({
      status: "CORRECT",
      source: "BROWSER_SPEECH",
    });
    expect(speech.transcribe).not.toHaveBeenCalled();
  });

  it("Case 10: silence recording -> blocked cleanly as NOT_RECOGNIZED without STT call", async () => {
    const speech = makeMockSpeech(async () => {
      throw new Error("Should not call STT on silence");
    });
    const res = await evaluateRecordedShortWord({
      expectedWord: "có",
      audioBlob: dummyBlob,
      audioQuality: { ...goodQuality, status: "SILENCE", speechDurationMs: 0 },
      speechService: speech,
    });
    expect(res.status).toBe("NOT_RECOGNIZED");
    expect(res.source).toBe("AUDIO_QUALITY_GATE");
    expect(speech.transcribe).not.toHaveBeenCalled();
  });

  it("Case 11: quiet speech (LOW_VOLUME) still passes to STT and succeeds when Scribe hears 'có'", async () => {
    const speech = makeMockSpeech(async () => ({
      text: "có",
      language_code: "vie",
      language_probability: 0.92,
      words: [{ text: "có", start: 0, end: 0.2, logprob: -0.22 }],
    }));
    const res = await evaluateRecordedShortWord({
      expectedWord: "có",
      audioBlob: dummyBlob,
      audioQuality: { ...goodQuality, status: "LOW_VOLUME", rms: 0.005 },
      speechService: speech,
    });
    expect(res.status).toBe("CORRECT");
    expect(speech.transcribe).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["ngọn", "ngon"],
    ["ngon", "ngọn"],
    ["ngọn", "bút"],
  ])(
    "keeps conflicting unprompted readings %s and %s uncertain",
    async (server, browser) => {
      const speech = makeMockSpeech(async () => ({
        text: server,
        language_code: "vi",
        language_probability: 0.99,
        words: [{ text: server, start: 0, end: 0.3, logprob: -0.08 }],
      }));
      const result = await evaluateRecordedShortWord({
        expectedWord: "ngọn",
        audioBlob: dummyBlob,
        audioQuality: goodQuality,
        speechService: speech,
        browserTranscript: browser,
        browserConfidence: 0.95,
      });
      expect(result.status).toBe("UNCERTAIN");
      expect(speech.transcribe).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["ngọn", ["ngon"], "UNCERTAIN"],
    ["ngọn núi", ["ngọn"], "UNCERTAIN"],
    ["ngọn núi", ["ngọn", "núi"], "CORRECT"],
    ["ngọn núi", ["ngọn", null], "UNCERTAIN"],
  ] as const)(
    "requires the second-pass scores to cover the actual Vietnamese words %s %j",
    async (target, scored, expected) => {
      const speech = makeMockSpeech(async (_blob, opts) => ({
        text: target,
        language_code: "vi",
        language_probability: 0.99,
        words: opts?.keyterms
          ? scored.map((value, index) => ({
              text: value ?? "núi",
              start: index * 0.3,
              end: (index + 1) * 0.3,
              logprob: value === null ? null : -0.04,
            }))
          : [{ text: target, start: 0, end: 0.6, logprob: -2 }],
      }));
      const result = await evaluateRecordedShortWord({
        expectedWord: target,
        audioBlob: dummyBlob,
        audioQuality: goodQuality,
        speechService: speech,
      });
      expect(result.status).toBe(expected);
      expect(speech.transcribe).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["ngon", "ngọn"])(
    "requires independent lexical evidence before prompting for ngọn after %s",
    async (heard) => {
      const speech = makeMockSpeech(async (_blob, opts) => ({
        text: opts?.keyterms ? "ngọn" : heard,
        language_code: "vi",
        language_probability: 0.99,
        words: [
          {
            text: opts?.keyterms ? "ngọn" : heard,
            start: 0,
            end: 0.3,
            logprob: opts?.keyterms ? -0.05 : -2.0,
          },
        ],
      }));
      const result = await evaluateRecordedShortWord({
        expectedWord: "ngọn",
        audioBlob: dummyBlob,
        audioQuality: goodQuality,
        speechService: speech,
      });
      expect(result.status).toBe(heard === "ngọn" ? "CORRECT" : "UNCERTAIN");
      expect(speech.transcribe).toHaveBeenCalledTimes(heard === "ngọn" ? 2 : 1);
    },
  );

  it("Case 12: Scribe Pass 1 uncertain without browser speech stays honest UNCERTAIN even with keyterms, while keyterm + high logprob recovers cleanly", async () => {
    const lowConfSpeech = makeMockSpeech(async () => ({
      text: "có",
      language_code: "vie",
      language_probability: 0.7,
      words: [{ text: "có", start: 0, end: 0.2, logprob: -1.8 }],
    }));
    const blocked = await evaluateRecordedShortWord({
      expectedWord: "có",
      audioBlob: dummyBlob,
      audioQuality: goodQuality,
      speechService: lowConfSpeech,
    });
    expect(blocked.status).toBe("UNCERTAIN");

    let callIdx = 0;
    const recoveredSpeech = makeMockSpeech(async (_blob, opts) => {
      callIdx += 1;
      if (!opts?.keyterms) {
        return {
          text: "",
          language_code: "vie",
          language_probability: 0.4,
          words: [],
        };
      }
      return {
        text: "có",
        language_code: "vie",
        language_probability: 0.96,
        words: [{ text: "có", start: 0, end: 0.22, logprob: -0.15 }],
      };
    });
    const recovered = await evaluateRecordedShortWord({
      expectedWord: "có",
      audioBlob: dummyBlob,
      audioQuality: goodQuality,
      browserTranscript: "có",
      browserConfidence: 0.9,
      speechService: recoveredSpeech,
    });
    expect(callIdx).toBe(2);
    expect(recovered.status).toBe("CORRECT");
    expect(recovered.source).toBe("SERVER_STT_KEYTERM");
  });

  it("records deterministic pipeline latency metrics (p50/p95 < 50ms client overhead)", async () => {
    const speech = makeMockSpeech(async () => ({
      text: "có",
      language_code: "vie",
      language_probability: 0.97,
      words: [{ text: "có", start: 0, end: 0.25, logprob: -0.1 }],
    }));
    const durations: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const res = await evaluateRecordedShortWord({
        expectedWord: "có",
        audioBlob: dummyBlob,
        audioQuality: goodQuality,
        speechService: speech,
      });
      durations.push(res.sttDurationMs);
    }
    durations.sort((a, b) => a - b);
    const p50 = durations[Math.floor(durations.length * 0.5)] ?? 0;
    const p95 = durations[Math.floor(durations.length * 0.95)] ?? 0;
    expect(p50).toBeLessThan(50);
    expect(p95).toBeLessThan(50);
  });

  it("captures immediate speech onset during t=20ms<60ms, classifies TTS bleed as UNCERTAIN, and distinguishes 3 failure states", () => {
    const monitor = new AudioQualityMonitor({ mode: "short-word" });
    const sampleRate = 16_000;
    const immediateSpeech = createSyntheticFormantSpeechFrame(
      320,
      sampleRate,
      0.08,
    );
    // Immediate speech frames during first <60ms calibrationWindowMs activate early
    monitor.addFrame(immediateSpeech, 0);
    monitor.addFrame(immediateSpeech, 20);
    monitor.addFrame(immediateSpeech, 40);
    const earlySnap = monitor.addFrame(immediateSpeech, 55);
    expect(earlySnap.isSpeaking).toBe(true);

    // Assistant speaker bleed is NEVER graded CORRECT or INCORRECT
    expect(classifyRetryTranscript("một", "bé hãy đọc lại từ một nhé")).toBe(
      "UNCERTAIN",
    );
    expect(classifyRetryTranscript("có", "mình chưa nghe rõ từ có")).toBe(
      "UNCERTAIN",
    );

    // 3 explicit distinct failure labels
    expect(
      classifyShortWordFailureLabel("NO_CLEAR_AUDIO", "SILENCE", null),
    ).toBe("Chưa nghe thấy");
    expect(
      classifyShortWordFailureLabel("NO_CLEAR_AUDIO", "LOW_VOLUME", null),
    ).toBe("Nghe chưa rõ");
    expect(
      classifyShortWordFailureLabel(
        "UNCERTAIN",
        "SPEECH_DETECTED",
        "bé hãy đọc",
      ),
    ).toBe("Nghe chưa rõ");
    expect(
      classifyShortWordFailureLabel("INCORRECT", "SPEECH_DETECTED", "mốt"),
    ).toBe("Đọc sai");
  });

  describe("Latency hardening: fan-noise unlatch, tightened VAD, pcm16k, and dead-backend Pass 2 skip", () => {
    afterEach(() => {
      resetVoiceEngineStatus();
      resetBrowserWasmSttForTests();
      vi.unstubAllGlobals();
    });

    it("unlatches stationary ambient fan/AC noise in short-word mode (both initial and post-speech)", () => {
      // 1. Constant moderate fan noise (rms = 0.018) from frame 1 must unlatch instead of staying isSpeaking=true
      const fanMonitor = new AudioQualityMonitor({ mode: "short-word" });
      const fanFrame = createNoiseFrame(320, 0.018);
      for (let t = 0; t <= 900; t += 20) {
        fanMonitor.addFrame(fanFrame, t);
      }
      const fanSnap = fanMonitor.getSnapshot();
      expect(fanSnap.isSpeaking).toBe(false);
      expect(fanSnap.noiseFloor).toBeGreaterThanOrEqual(0.015);
      expect(fanSnap.status).toBe("BACKGROUND_NOISE");

      // 2. Real speech followed by constant fan hum (rms = 0.016) must drop isSpeaking cleanly
      //    while preserving the child's SPEECH_DETECTED evidence!
      const postSpeechMonitor = new AudioQualityMonitor({ mode: "short-word" });
      const quiet = createNoiseFrame(320, 0.002);
      const speech = createSyntheticFormantSpeechFrame(320, 16_000, 0.14);
      const hum = createNoiseFrame(320, 0.016);
      for (let t = 0; t <= 40; t += 20) postSpeechMonitor.addFrame(quiet, t);
      for (let t = 60; t <= 300; t += 20) postSpeechMonitor.addFrame(speech, t);
      expect(postSpeechMonitor.getSnapshot().isSpeaking).toBe(true);
      for (let t = 320; t <= 1200; t += 20) postSpeechMonitor.addFrame(hum, t);
      const postSnap = postSpeechMonitor.getSnapshot();
      expect(postSnap.isSpeaking).toBe(false);
      expect(postSnap.status).toBe("SPEECH_DETECTED");
      expect(postSnap.speechDurationMs).toBeGreaterThanOrEqual(100);
    });

    it("tightens PHRASE_CAPTURE_CONFIG and rejects mild post-speech room noise in hasShortWordSpeechActivity", () => {
      expect(PHRASE_CAPTURE_CONFIG.acousticSettleMs).toBe(20);
      expect(PHRASE_CAPTURE_CONFIG.minCaptureMs).toBe(1_000);
      expect(PHRASE_CAPTURE_CONFIG.postSpeechSilenceMs).toBe(420);
      expect(PHRASE_CAPTURE_CONFIG.maxCaptureMs).toBe(8_500);

      // Mild room noise (rms=0.010, noiseFloor=0.004) after speechObserved must NOT keep resetting silence timer
      expect(
        hasShortWordSpeechActivity({
          isSpeakingNow: false,
          audioLevel: 5,
          speechObserved: true,
          quality: {
            status: "SPEECH_DETECTED",
            durationMs: 700,
            speechDurationMs: 220,
            silenceDurationMs: 320,
            rms: 0.01,
            peak: 0.018,
            noiseFloor: 0.004,
            clipped: false,
            isSpeaking: false,
          },
          hasLiveBrowserSpeech: false,
          previousSpeechDurationMs: 220,
        }),
      ).toBe(false);
    });

    it.each([
      { leadingMs: 0, harmonics: false },
      { leadingMs: 0, harmonics: true },
      { leadingMs: 20, harmonics: false },
      { leadingMs: 20, harmonics: true },
      { leadingMs: 100, harmonics: false },
      { leadingMs: 100, harmonics: true },
    ])(
      "separates a 250 ms beep from speech at $leadingMs ms and retains WAV and PCM for speech (harmonics=$harmonics)",
      async ({ leadingMs, harmonics }) => {
        const sr = 16_000;
        const samples = new Float32Array(Math.round(sr * 0.5));
        const start = (sr * leadingMs) / 1000;
        for (let i = start; i < start + sr / 4; i += 1) {
          const phase = (2 * Math.PI * 280 * i) / sr;
          samples[i] = 0.04 * Math.sin(phase);
          if (harmonics) samples[i] += 0.012 * Math.sin(2 * phase);
        }
        vi.stubGlobal(
          "OfflineAudioContext",
          class {
            async decodeAudioData() {
              return {
                numberOfChannels: 1,
                getChannelData: () => samples,
              };
            }
          },
        );

        const prepared = await prepareShortWordAudio(
          new Blob(["webm"], { type: "audio/webm" }),
        );
        if (!harmonics) {
          expect(prepared).toBeNull();
          return;
        }
        expect(prepared).not.toBeNull();
        expect(prepared).toBeInstanceOf(Blob);
        expect(prepared!.type).toBe("audio/wav");
        expect(prepared!.blob).toBeInstanceOf(Blob);
        expect(prepared!.pcm16k).toBeInstanceOf(Float32Array);
        expect(prepared!.pcm16k!.length).toBeGreaterThan(0);
      },
    );

    it.each([
      ["beep", false],
      ["weak harmonic", true],
      ["change of pitch", true],
      ["soft second sound", true],
      ["open ending", true],
    ] as const)(
      "checks a WebM tone with codec ripples and %s",
      async (kind, keep) => {
        const length = kind === "open ending" ? 5_120 : 9_600;
        const samples = new Float32Array(length);
        for (let i = 0; i < 5_120; i++) {
          const phase = (2 * Math.PI * 240 * i) / 16_000;
          const bend =
            kind === "change of pitch" && i >= 2_560 ? (i - 2_560) * 0.0004 : 0;
          samples[i] =
            0.08 * Math.sin(phase + bend) + 0.0003 * Math.sin(3 * phase);
          if (kind === "weak harmonic")
            samples[i] += 0.002 * Math.sin(2 * phase);
        }
        for (let i = 5_120; i < Math.min(samples.length, 5_360); i++)
          samples[i] = 0.0014 * Math.sin(i * 0.14);
        if (kind === "soft second sound") {
          for (let i = 6_400; i < 7_600; i++)
            samples[i] = 0.0024 * Math.sin(i * 0.081);
        }
        vi.stubGlobal(
          "OfflineAudioContext",
          class {
            async decodeAudioData() {
              return { numberOfChannels: 1, getChannelData: () => samples };
            }
          },
        );
        const audio = await prepareShortWordAudio(
          new Blob(["recording"], { type: "audio/webm;codecs=opus" }),
        );
        if (keep) expect(audio?.pcm16k).toBeInstanceOf(Float32Array);
        else expect(audio).toBeNull();
      },
    );

    it.each([
      ["isolated", false],
      ["new faint sound", true],
    ] as const)(
      "recognizes a fading Opus tail while retaining %s",
      async (kind, keep) => {
        const samples = new Float32Array(12_800);
        for (let i = 0; i < 4_000; i++) {
          samples[i] = 0.08 * Math.sin((2 * Math.PI * 196 * i) / 16_000);
        }
        // An Opus tail decays over several frames. A later soft onset is
        // independent evidence and must never be counted as ringing.
        for (let i = 4_000; i < 4_640; i++) {
          const fading = 0.00165 - (i - 4_000) * 0.00000165;
          const level = kind === "isolated" ? fading : i >= 4_360 ? 0.001 : 0;
          samples[i] = level * Math.sin(i * 0.11);
        }
        vi.stubGlobal(
          "OfflineAudioContext",
          class {
            async decodeAudioData() {
              return { numberOfChannels: 1, getChannelData: () => samples };
            }
          },
        );
        const result = await prepareShortWordAudio(
          new Blob(["take"], { type: "audio/webm" }),
        );
        if (keep) expect(result?.pcm16k).toBeInstanceOf(Float32Array);
        else expect(result === null).toBe(true);
      },
    );

    it.each([
      ["before", 1, true],
      ["after", 1, true],
      ["before", 3, false],
      ["after", 3, false],
    ] as const)(
      "keeps a quiet syllable %s a louder sound at gain %i (abstain=%s)",
      async (position, gain, abstain) => {
        const samples = new Float32Array(22_400);
        const soft = position === "before" ? 800 : 12_800;
        const loud = position === "before" ? 12_800 : 800;
        for (let i = 0; i < 4_000; i++) {
          const phase = (2 * Math.PI * 440 * i) / 16_000;
          samples[loud + i] =
            0.08 * Math.sin(phase) + 0.012 * Math.sin(2 * phase);
          samples[soft + i] =
            gain * (0.0018 * Math.sin(phase / 2) + 0.0006 * Math.sin(phase));
        }
        vi.stubGlobal(
          "OfflineAudioContext",
          class {
            async decodeAudioData() {
              return { numberOfChannels: 1, getChannelData: () => samples };
            }
          },
        );
        const audio = await prepareShortWordAudio(
          new Blob(["retry"], { type: "audio/webm;codecs=opus" }),
        );
        expect(audio?.competingAudio).toBe(abstain);
        const pcm = audio!.pcm16k!;
        const loudIndex = pcm.findIndex((v) => Math.abs(v) > 0.04);
        expect(loudIndex).toBeGreaterThanOrEqual(0);
        // Neither sound can safely be called a beep. Verify that at least
        // 200 ms of the softer, separated syllable survive the trim.
        const offset = loudIndex + soft - loud;
        const answer = pcm.subarray(
          Math.max(0, offset),
          Math.max(0, offset + 3_200),
        );
        expect(answer.length).toBe(3_200);
        const rms = Math.sqrt(
          answer.reduce((sum, v) => sum + v * v, 0) / answer.length,
        );
        expect(rms).toBeGreaterThan(0.001);
        expect(rms).toBeLessThan(0.01);
      },
    );

    it.each([20, 300])(
      "never grades the opening beep in place of a faint %i ms retry",
      async (durationMs) => {
        const samples = new Float32Array(19_200);
        const onset = 9_600;
        for (let i = onset; i < onset + durationMs * 16; i++) {
          const phase = (2 * Math.PI * 210 * i) / 16_000;
          samples[i] = 0.0018 * Math.sin(phase) + 0.0006 * Math.sin(2 * phase);
        }
        vi.stubGlobal(
          "OfflineAudioContext",
          class {
            async decodeAudioData() {
              return { numberOfChannels: 1, getChannelData: () => samples };
            }
          },
        );
        // The retry button, unlike echo inspection, passes no callback.
        const take = () =>
          prepareShortWordAudio(
            new Blob(["retry"], { type: "audio/webm;codecs=opus" }),
          );
        const withoutBeep = await take();
        for (let i = 0; i < 4_000; i++)
          samples[i] = 0.08 * Math.sin((2 * Math.PI * 440 * i) / 16_000);
        const original = samples.slice();
        const afterBeep = await take();
        if (durationMs === 20) {
          expect(withoutBeep).toBeNull();
          expect(afterBeep).toBeNull();
        } else {
          expect(withoutBeep?.pcm16k?.some((v) => Math.abs(v) > 0.01)).toBe(
            true,
          );
          expect(withoutBeep?.competingAudio).toBe(false);
          expect(afterBeep?.competingAudio).toBe(false);
          const reference = withoutBeep!.pcm16k!;
          const actual = afterBeep?.pcm16k;
          expect(actual?.length).toBe(reference.length);
          expect(actual?.every((v, i) => v === reference[i])).toBe(true);
        }
        expect(samples.every((v, i) => v === original[i])).toBe(true);
      },
    );

    it.each([
      ["separated", true],
      ["nearly touching", false],
      ["harmonic", false],
      ["pitch glide", false],
      ["uncompressed", false],
    ] as const)(
      "preserves a soft answer after a %s sound",
      async (kind, separate) => {
        const samples = new Float32Array(16_000);
        for (let i = 0; i < 4_000; i++) {
          const phase = (2 * Math.PI * 440 * i) / 16_000;
          samples[i] =
            0.08 *
            Math.sin(phase + (kind === "pitch glide" ? i * i * 0.0000004 : 0));
          if (kind === "harmonic") samples[i] += 0.006 * Math.sin(2 * phase);
        }
        const onset = kind === "nearly touching" ? 4_240 : 5_600;
        samples.set(
          createSyntheticFormantSpeechFrame(4_800, 16_000, 0.013),
          onset,
        );
        const original = samples.slice();
        vi.stubGlobal(
          "OfflineAudioContext",
          class {
            async decodeAudioData() {
              return { numberOfChannels: 1, getChannelData: () => samples };
            }
          },
        );
        const raw = vi.fn();
        const result = await prepareShortWordAudio(
          new Blob(["take"], {
            type: kind === "uncompressed" ? "audio/wav" : "audio/webm",
          }),
          raw,
        );
        expect(raw).toHaveBeenCalledOnce();
        expect(
          raw.mock.calls[0][0].every(
            (v: number, i: number) => v === original[i],
          ),
        ).toBe(true);
        expect(samples.every((v, i) => v === original[i])).toBe(true);
        expect(result?.competingAudio).toBe(false);
        const pcm = result?.pcm16k;
        expect(pcm).toBeInstanceOf(Float32Array);
        const peak = (chunk: Float32Array) =>
          chunk.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
        if (separate) {
          // The unmodified playback reference keeps the leading margin.
          // Look past 160 ms of padding so a surviving beep cannot pass.
          expect(peak(pcm!.subarray(0, 4_000))).toBe(0);
          expect(peak(pcm!.subarray(onset, onset + 3_200))).toBeGreaterThan(
            0.05,
          );
        } else {
          expect(peak(pcm!.subarray(2_600, 4_000))).toBeGreaterThan(0.04);
          expect(
            peak(pcm!.subarray(onset + 2_650, onset + 4_200)),
          ).toBeGreaterThan(0.001);
        }
      },
    );

    it("skips Pass 2 keyterm backend STT in evaluateRecordedShortWord when local STT is confirmed unavailable", async () => {
      setCachedVoiceEngineHealth({
        default_mode: "local_only",
        default_voice_id: "local_north_truc_ly",
        local: {
          configured: true,
          available: false,
          stt_ready: false,
          tts_ready: false,
          error_code: "LOCAL_VOICE_UNAVAILABLE",
        },
        google: {
          stt_configured: false,
          tts_configured: false,
          stt_cooldown: false,
          tts_cooldown: false,
        },
      });
      // Disable Worker so WASM is unavailable and evaluateRecordedShortWord falls through to speechService
      vi.stubGlobal("Worker", undefined);

      const transcribe = vi.fn().mockResolvedValue({
        text: "",
        language_code: "vi",
        language_probability: 0.4,
        words: null,
      });

      const res = await evaluateRecordedShortWord({
        expectedWord: "có",
        audioBlob: dummyBlob,
        audioQuality: goodQuality,
        speechService: { transcribe },
      });

      expect(transcribe).toHaveBeenCalledTimes(1);
      expect(res.status).toBe("UNCERTAIN");
    });
  });
});
