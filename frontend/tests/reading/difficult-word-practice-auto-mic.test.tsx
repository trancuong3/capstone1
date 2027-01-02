import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";

import { DifficultWordPracticePanel } from "@/components/reports/difficult-word-practice-panel";
import * as glossary from "@/lib/api/vocabulary-notebook-service";
import type { AudioQualitySnapshot } from "@/lib/reading/audio-quality";
import * as browserWasmStt from "@/lib/reading/browser-wasm-stt";
import * as localRecognition from "@/lib/reading/local-segment-speech-recognition";
import { resetAndroidNativeSpeechBridgeForTests } from "@/lib/reading/native-speech-bridge";
import {
  resetVoiceLockAndPolicyForTests,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";
import * as shortWordAudio from "@/lib/reading/short-word-audio";
import {
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
} from "@/lib/reading/voice-engine-status";
import type {
  DifficultWordDTO,
  DifficultWordPracticeAttemptDTO,
} from "@/types/reports";
import {
  childFixture,
  TEST_CHILD_ID,
} from "@/test/fixtures/report-data-fixture";

const {
  speechPlayerMock,
  speechRecorderMock,
  evaluatePracticeWordMock,
  getPracticeHistoryMock,
  difficultWordServiceMock,
} = vi.hoisted(() => {
  const evaluatePracticeWord = vi.fn();
  const getPracticeHistory = vi.fn(async () => ({
    storage_ready: true,
    items: [],
  }));
  return {
    speechPlayerMock: {
      isPlaying: false,
      isPaused: false,
      state: "idle" as const,
      fallbackNotice: null,
      play: vi.fn<
        (text: string, options?: { onPlay?: () => void }) => Promise<void>
      >(async () => {}),
      prefetch: vi.fn(async () => {}),
      playWithWordTimings: vi.fn(async () => {}),
      matchesRecentPlayback: vi.fn<(pcm?: Float32Array | null) => boolean>(
        () => false,
      ),
      stopForListening: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(async () => {}),
      stop: vi.fn(),
    },
    speechRecorderMock: {
      isRecording: false,
      isSpeaking: false,
      audioLevel: 0,
      prepare: vi.fn(async () => {}),
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => new Blob(["wav-bytes"], { type: "audio/webm" })),
      cancel: vi.fn(),
      getStream: vi.fn(() => null),
      getIsSpeaking: vi.fn(() => false),
      getQuality: vi.fn<() => AudioQualitySnapshot>(),
      getSettings: vi.fn(() => ({})),
    },
    evaluatePracticeWordMock: evaluatePracticeWord,
    getPracticeHistoryMock: getPracticeHistory,
    difficultWordServiceMock: {
      getPracticeHistory,
      evaluatePracticeWord,
    },
  };
});

vi.mock("@/hooks/use-speech-player", () => ({
  useSpeechPlayer: () => speechPlayerMock,
}));
vi.mock("@/hooks/use-speech-recorder", () => ({
  useSpeechRecorder: () => speechRecorderMock,
}));
vi.mock("@/hooks/use-report-services", () => ({
  useReportServices: () => ({
    difficultWordService: difficultWordServiceMock,
  }),
}));

const wordItem: DifficultWordDTO = {
  normalized_word: "một",
  display_text: "một",
  difficulty_score: 3,
  omission_count: 0,
  repetition_count: 0,
  long_pause_count: 0,
  read_example_count: 0,
  session_count: 1,
  mispronunciation_count: 1,
  last_seen_at: "2026-11-18T00:00:00Z",
  practice_status: "NOT_PRACTICED",
  evidence_word_ids: ["33333333-3333-4333-8333-333333333333"],
};

const nextWordItem: DifficultWordDTO = {
  ...wordItem,
  normalized_word: "có",
  display_text: "có",
  evidence_word_ids: ["33333333-3333-4333-8333-333333333334"],
};

let fixtureAttemptId = 0;
function makeAttempt(
  status: DifficultWordPracticeAttemptDTO["assessment_status"],
  transcript: string | null,
): DifficultWordPracticeAttemptDTO {
  return {
    attempt_id: `44444444-4444-4444-8444-${String(++fixtureAttemptId).padStart(12, "0")}`,
    child_id: TEST_CHILD_ID,
    normalized_word: "một",
    display_text: "một",
    attempt_number: 1,
    state: "COMPLETED",
    assessment_status: status,
    recognition_source:
      status === "NO_CLEAR_AUDIO" ? "AUDIO_QUALITY_GATE" : "SERVER_STT",
    spoken_transcript: transcript,
    confidence: null,
    audio_duration_ms: 700,
    assessment_version: 1,
    evidence_word_ids: ["33333333-3333-4333-8333-333333333333"],
    evidence_count_unchanged: true,
    started_at: "2026-11-18T00:00:00Z",
    completed_at: "2026-11-18T00:00:01Z",
    feedback_message:
      status === "INCORRECT"
        ? "Con nghe lại rồi đọc theo nhé!"
        : "Máy chưa nghe rõ giọng của con.",
    next_recommended_word: null,
    word_progress: {
      normalized_word: "một",
      practice_status:
        status === "CORRECT" ? "IN_PROGRESS" : "NEEDS_MORE_PRACTICE",
      practice_attempts_count: 1,
      practice_correct_count: status === "CORRECT" ? 1 : 0,
      practice_incorrect_count: status === "INCORRECT" ? 1 : 0,
      practice_uncertain_count:
        status === "UNCERTAIN" || status === "NO_CLEAR_AUDIO" ? 1 : 0,
      consecutive_correct_count: status === "CORRECT" ? 1 : 0,
      required_consecutive_correct: 2,
      last_practiced_at: "2026-11-18T00:00:01Z",
      last_practice_status: status,
    },
  };
}

describe("DifficultWordPracticePanel hands-free pre-warm + auto-retry + loop breaker", () => {
  beforeEach(() => {
    window.localStorage.removeItem("viread.voice-policy.v2");
    speechPlayerMock.play.mockReset().mockResolvedValue(undefined);
    speechPlayerMock.stop.mockClear();
    speechPlayerMock.prefetch.mockClear();
    speechPlayerMock.matchesRecentPlayback.mockReset().mockReturnValue(false);
    speechPlayerMock.stopForListening.mockClear();
    speechRecorderMock.getStream.mockReset().mockReturnValue(null);
    speechRecorderMock.prepare.mockReset().mockResolvedValue(undefined);
    speechRecorderMock.start.mockReset().mockResolvedValue(undefined);
    speechRecorderMock.stop
      .mockReset()
      .mockResolvedValue(new Blob(["wav-bytes"], { type: "audio/webm" }));
    speechRecorderMock.cancel.mockClear();
    speechRecorderMock.getQuality.mockReset().mockReturnValue({
      status: "SPEECH_DETECTED",
      durationMs: 700,
      speechDurationMs: 180,
      silenceDurationMs: 400,
      rms: 0.02,
      peak: 0.07,
      noiseFloor: 0.001,
      clipped: false,
      isSpeaking: false,
    });
    evaluatePracticeWordMock.mockReset();
    getPracticeHistoryMock.mockReset().mockResolvedValue({
      storage_ready: true,
      items: [],
    });
    resetVoiceEngineStatus();
    resetVoiceLockAndPolicyForTests();
    // The original evaluation scenarios use a fake remote scorer and no decoder.
    allowFixtureSpeechUpload();
    browserWasmStt.resetBrowserWasmSttForTests();
    resetAndroidNativeSpeechBridgeForTests();
  });

  afterEach(() => {
    window.localStorage.removeItem("viread.voice-policy.v2");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetVoiceEngineStatus();
    resetVoiceLockAndPolicyForTests();
    browserWasmStt.resetBrowserWasmSttForTests();
    resetAndroidNativeSpeechBridgeForTests();
  });

  describe("leaving word practice", () => {
    function openPractice(
      autoStart = false,
      onAttemptCompleted = vi.fn(),
      onClose = vi.fn(),
    ) {
      const next = vi.fn();
      render(
        <DifficultWordPracticePanel
          autoStart={autoStart}
          child={childFixture}
          onAttemptCompleted={onAttemptCompleted}
          onClose={onClose}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={next}
          word={wordItem}
          words={[wordItem]}
        />,
      );
      return next;
    }

    it.each([
      "sentence",
      "skip",
      "silent",
      "empty",
      "decoder unavailable",
      "batch only",
      "sending allowed",
      "skip after silent recorder",
      "skip after empty recorder",
      "skip after undecodable recording",
      "skip after no audio",
      "live started inside a two-word prompt",
    ] as const)(
      "never acts on a live speaker copy when the rest of the capture is uncertain: %s",
      async (scenario) => {
        if (scenario !== "sending allowed")
          setVoicePolicyPreferences({ providerMode: "local_only" });
        const segment = Object.assign(
          Object.create(
            localRecognition.LocalSegmentSpeechRecognition.prototype,
          ),
          {
            start: vi.fn(),
            stop: vi.fn(() => segment.onend?.()),
            abort: vi.fn(),
            getEpoch: () => 1,
            takeShortTurnPlaybackMatch: vi.fn(() =>
              scenario.startsWith("skip after") ? 0 : 12200,
            ),
          },
        );
        vi.spyOn(
          localRecognition,
          "resolveLocalFirstSpeechRecognitionConstructor",
        ).mockReturnValue(
          class {
            constructor() {
              return segment;
            }
          } as never,
        );
        speechRecorderMock.getStream.mockReturnValue({
          getAudioTracks: () => [{}],
        } as never);
        if (
          scenario === "silent" ||
          scenario === "skip after silent recorder" ||
          scenario === "skip after no audio"
        )
          speechRecorderMock.getQuality.mockReturnValue({
            ...speechRecorderMock.getQuality(),
            status: scenario === "skip after no audio" ? "NO_AUDIO" : "SILENCE",
          });
        if (scenario === "empty" || scenario === "skip after empty recorder")
          speechRecorderMock.stop.mockResolvedValueOnce(new Blob([]));
        const raw = new Float32Array(16000);
        raw.fill(0.013, 500, 4800);
        raw.fill(-0.1, 4800, 13000);
        if (scenario === "live started inside a two-word prompt") {
          // The live input missed the first word. Compression prevents a
          // direct match on either part of the decoded recording.
          raw.fill(0);
          raw.fill(0.023, 800, 3500);
          raw.fill(-0.077, 5100, 10700);
          const frames = raw.slice(4000);
          speechPlayerMock.matchesRecentPlayback.mockImplementation(
            (pcm, coverage?: "complete") =>
              pcm?.length === frames.length &&
              pcm[1300] === frames[1300] &&
              coverage !== "complete",
          );
          Object.assign(segment, {
            active: true,
            stopping: false,
            usingBrowserFallback: false,
            shortTurnFrames: [frames],
            capturedSamples: frames.length,
            getContext: () => ({
              matchesRecentPlayback: speechPlayerMock.matchesRecentPlayback,
              checkWholeShortTurn: true,
            }),
            takeShortTurnPlaybackMatch:
              localRecognition.LocalSegmentSpeechRecognition.prototype
                .takeShortTurnPlaybackMatch,
          });
        }
        vi.spyOn(shortWordAudio, "prepareShortWordAudio").mockImplementation(
          async (blob, inspect) => {
            const unavailable =
              scenario === "decoder unavailable" ||
              scenario === "skip after undecodable recording";
            if (!unavailable) inspect?.(raw);
            return Object.assign(blob, {
              pcm16k: unavailable ? null : raw,
            }) as never;
          },
        );
        const decode = vi
          .fn()
          .mockResolvedValue({ text: "một trăm hai mươi mốt", decodeMs: 20 });
        vi.spyOn(browserWasmStt, "detectBrowserWasmSttSupport").mockReturnValue(
          {
            supported: true,
            worker: true,
            wasm: true,
            simd: true,
            indexedDb: true,
            subtleCrypto: true,
            isSecureContext: true,
            reason: null,
          },
        );
        vi.spyOn(browserWasmStt, "getBrowserWasmSttClient").mockReturnValue({
          isReady: () => true,
          transcribeSamples: decode,
          transcribeBlob: decode,
        } as unknown as browserWasmStt.BrowserWasmSttClient);
        evaluatePracticeWordMock.mockResolvedValue(
          makeAttempt("CORRECT", "một"),
        );
        const user = userEvent.setup();
        const progress = vi.fn();
        const close = vi.fn();
        const next = openPractice(false, progress, close);
        await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
        await waitFor(() => expect(segment.start).toHaveBeenCalledOnce());
        const now = performance.now() + 2100;
        vi.spyOn(performance, "now").mockReturnValue(now);
        if (scenario !== "batch only") {
          await act(async () =>
            segment.onresult({
              resultIndex: 0,
              results: [
                {
                  isFinal: true,
                  epoch: 1,
                  fromWasm: true,
                  length: 1,
                  onsetAt: now - 170,
                  0: {
                    transcript:
                      scenario === "sentence" || scenario === "sending allowed"
                        ? "một trăm hai mươi mốt"
                        : "bỏ qua",
                    confidence: 0,
                  },
                },
              ],
            }),
          );
        }
        await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
        await waitFor(() => expect(segment.stop).toHaveBeenCalled());
        expect.soft(next).not.toHaveBeenCalled();
        expect.soft(close).not.toHaveBeenCalled();
        expect.soft(screen.queryByText("Nghe chưa rõ")).toBeInTheDocument();
        expect.soft(evaluatePracticeWordMock).not.toHaveBeenCalled();
        expect.soft(progress).not.toHaveBeenCalled();
        expect.soft(speechRecorderMock.start).toHaveBeenCalledOnce();
        expect.soft(decode).not.toHaveBeenCalled();
        expect(
          screen.queryByRole("button", { name: /Nghe lại giọng bé/ }),
        ).not.toBeInTheDocument();
      },
    );

    it.each(["vâng", "đánh vần", "bỏ qua", "nghe lại"] as const)(
      "redecodes only the earlier voice before using a trailing narration transcript of %s",
      async (tail) => {
        setVoicePolicyPreferences({ providerMode: "local_only" });
        const segment = Object.assign(
          Object.create(
            localRecognition.LocalSegmentSpeechRecognition.prototype,
          ),
          {
            start: vi.fn(),
            stop: vi.fn(() => segment.onend?.()),
            abort: vi.fn(),
            getEpoch: () => 1,
          },
        );
        vi.spyOn(
          localRecognition,
          "resolveLocalFirstSpeechRecognitionConstructor",
        ).mockReturnValue(
          class {
            constructor() {
              return segment;
            }
          } as never,
        );
        speechRecorderMock.getStream.mockReturnValue({
          getAudioTracks: () => [{}],
        } as never);
        const decoded = new Float32Array(16_000);
        decoded.fill(0.045, 1600, 5700);
        decoded.fill(-0.15, 7500, 12500);
        speechPlayerMock.matchesRecentPlayback.mockImplementation(
          (pcm) => !!pcm?.some((x) => x < -0.1) && !pcm.some((x) => x > 0.01),
        );
        vi.spyOn(shortWordAudio, "prepareShortWordAudio").mockImplementation(
          async (_, inspect) => {
            inspect?.(decoded);
            return Object.assign(new Blob(["synthetic"]), {
              pcm16k: decoded,
            }) as never;
          },
        );
        vi.spyOn(browserWasmStt, "detectBrowserWasmSttSupport").mockReturnValue(
          {
            supported: true,
            worker: true,
            wasm: true,
            simd: true,
            indexedDb: true,
            subtleCrypto: true,
            isSecureContext: true,
            reason: null,
          },
        );
        const reply = tail === "nghe lại" ? "một" : "hai";
        const decode = vi
          .fn<
            (pcm: Float32Array) => Promise<{ text: string; decodeMs: number }>
          >()
          .mockResolvedValue({ text: reply, decodeMs: 20 });
        vi.spyOn(browserWasmStt, "getBrowserWasmSttClient").mockReturnValue({
          isReady: () => true,
          transcribeSamples: decode,
          transcribeBlob: vi.fn(),
        } as unknown as browserWasmStt.BrowserWasmSttClient);
        evaluatePracticeWordMock.mockResolvedValue(
          makeAttempt(reply === "một" ? "CORRECT" : "UNCERTAIN", reply),
        );
        const user = userEvent.setup();
        const next = openPractice();
        await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
        await waitFor(() => expect(segment.start).toHaveBeenCalledOnce());
        const now = performance.now() + 2100;
        vi.spyOn(performance, "now").mockReturnValue(now);
        await act(async () =>
          segment.onresult({
            resultIndex: 0,
            results: [
              {
                isFinal: true,
                epoch: 1,
                fromWasm: true,
                length: 1,
                onsetAt: now - 150,
                0: { transcript: tail, confidence: 0 },
              },
            ],
          }),
        );
        await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
        // A mismatched short word gets a second pass with silence on both sides.
        // Both passes must contain only the reader, never the narration tail.
        await waitFor(() =>
          expect(evaluatePracticeWordMock).toHaveBeenCalledOnce(),
        );
        expect(decode).toHaveBeenCalledTimes(reply === "một" ? 1 : 2);
        for (const [samples] of decode.mock.calls) {
          expect(samples.filter((x) => x > 0.01)).toHaveLength(4100);
          expect(samples.some((x) => x < -0.1)).toBe(false);
        }
        const clean = decode.mock.calls[0][0];
        expect(next).not.toHaveBeenCalled();
        expect(evaluatePracticeWordMock).toHaveBeenCalledOnce();
        expect(evaluatePracticeWordMock.mock.calls[0][1]).toMatchObject({
          audio: undefined,
          browser_transcript: reply,
          provider_mode: "local_only",
          allow_google_stt: false,
        });
        if (reply === "một") {
          const urls = vi.fn((blob: Blob) => "blob:test-" + blob.size);
          vi.stubGlobal(
            "URL",
            class extends URL {
              static createObjectURL = urls;
              static revokeObjectURL = vi.fn();
            },
          );
          vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(
            undefined,
          );
          vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(
            () => {},
          );
          const listen = await screen.findByRole("button", {
            name: /Nghe lại giọng bé/,
          });
          await waitFor(() => expect(listen).toBeEnabled());
          await user.click(listen);
          const replay = urls.mock.calls.at(-1)?.[0];
          expect(replay?.type).toBe("audio/wav");
          const wav = new DataView(await replay!.arrayBuffer());
          expect(wav.byteLength).toBe(44 + clean.length * 2);
          for (let i = 0; i < clean.length; i++) {
            if (wav.getInt16(44 + 2 * i, true) !== Math.round(clean[i] * 32767))
              throw new Error("self playback differs from the isolated voice");
          }
        }
      },
    );

    it.each([
      "live",
      "decoded",
      "conditioned",
      "earlier reader",
      "later reader",
    ] as const)(
      "checks the full recording before dropping a turn or following its command: %s",
      async (mode) => {
        const reader = mode === "earlier reader" || mode === "later reader";
        const raw = new Float32Array(16000);
        raw.fill(0.06, 5500, 10200);
        if (mode === "earlier reader") raw.fill(0.006, 400, 2300);
        if (mode === "later reader") raw.fill(0.006, 13500, 15600);
        const processed = new Float32Array(8800).fill(0.12);
        const prepare = vi
          .spyOn(shortWordAudio, "prepareShortWordAudio")
          .mockImplementation(async (_blob, inspect) => {
            inspect?.(raw);
            return Object.assign(new Blob(["synthetic"]), {
              pcm16k: processed,
            }) as never;
          });
        speechPlayerMock.matchesRecentPlayback.mockImplementation(
          (pcm) =>
            (mode === "decoded" && pcm === raw) ||
            (mode === "conditioned" && pcm === processed),
        );
        evaluatePracticeWordMock.mockResolvedValue(
          makeAttempt("CORRECT", "một"),
        );
        const user = userEvent.setup();
        const segment = Object.assign(
          Object.create(
            localRecognition.LocalSegmentSpeechRecognition.prototype,
          ),
          {
            start: vi.fn(),
            stop: vi.fn(() => segment.onend?.()),
            abort: vi.fn(),
            getEpoch: () => 1,
            takeShortTurnPlaybackMatch: vi.fn(() =>
              mode === "live" || reader ? 12800 : 0,
            ),
          },
        );
        const resolve = vi
          .spyOn(
            localRecognition,
            "resolveLocalFirstSpeechRecognitionConstructor",
          )
          .mockReturnValue(
            class {
              constructor() {
                return segment;
              }
            } as never,
          );
        speechRecorderMock.getStream.mockReturnValue({
          getAudioTracks: () => [{}],
        } as never);
        const progress = vi.fn();
        openPractice(false, progress);
        await user.click(
          screen.getByRole("button", { name: "Nghe phát âm mẫu" }),
        );
        speechPlayerMock.stop.mockClear();
        await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
        await waitFor(() => expect(segment.start).toHaveBeenCalledOnce());
        const context = resolve.mock.calls[0][2]?.();
        expect.soft(speechPlayerMock.stopForListening).toHaveBeenCalledOnce();
        expect.soft(speechPlayerMock.stop).not.toHaveBeenCalled();
        expect
          .soft(context?.matchesRecentPlayback)
          .toBe(speechPlayerMock.matchesRecentPlayback);
        expect.soft(context?.checkWholeShortTurn).toBe(true);
        expect(context?.keyterms).toBeUndefined();
        const now = performance.now() + 2100;
        vi.spyOn(performance, "now").mockReturnValue(now);
        await act(async () =>
          segment.onresult({
            resultIndex: 0,
            results: [
              {
                isFinal: true,
                length: 1,
                epoch: 1,
                onsetAt: now - 190,
                0: {
                  transcript: reader ? "một" : "đánh vần",
                  confidence: 0.99,
                },
              },
            ],
          }),
        );
        speechPlayerMock.play.mockClear();
        await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
        await waitFor(() => expect(segment.stop).toHaveBeenCalled());
        expect(segment.takeShortTurnPlaybackMatch).toHaveBeenCalledOnce();
        expect(
          segment.takeShortTurnPlaybackMatch.mock.invocationCallOrder[0],
        ).toBeLessThan(segment.stop.mock.invocationCallOrder[0]);
        expect(prepare).toHaveBeenCalledOnce();
        if (reader) {
          await waitFor(() =>
            expect(evaluatePracticeWordMock).toHaveBeenCalledOnce(),
          );
          const body = evaluatePracticeWordMock.mock.calls[0][1];
          expect(body.browser_transcript).toBeFalsy();
          const clip = body.audio as Blob;
          expect(clip.type).toBe("audio/wav");
          const wave = new DataView(await clip.arrayBuffer());
          let speech = 0;
          for (let i = 44; i < wave.byteLength; i += 2) {
            const level = Math.abs(wave.getInt16(i, true));
            if (level > 320)
              throw new Error("speaker copy in the reader's clip");
            if (level > 120) speech++;
          }
          expect(speech).toBe(mode === "earlier reader" ? 1900 : 2100);
          return;
        }
        expect(speechPlayerMock.play).not.toHaveBeenCalled();
        expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
        expect(progress).not.toHaveBeenCalled();
        expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      },
    );

    it.each([
      ["final WASM", "một"],
      ["unmatched WASM", "mốt"],
      ["uncalibrated interim", null],
      ["stale session", null],
      ["unsupported decoder", null],
      ["decoder timeout", null],
      ["empty output", null],
      ["mixed origins", null],
      ["local when capture began", "một"],
    ] as const)(
      "device-only practice keeps the recording private for %s",
      async (mode, expected) => {
        setVoicePolicyPreferences({ providerMode: "local_only" });
        setCachedVoiceEngineHealth({
          default_mode: "local_only",
          default_voice_id: "local_north_truc_ly",
          local: { available: true, stt_ready: true, tts_ready: true },
          google: {
            stt_configured: true,
            tts_configured: false,
            stt_cooldown: false,
            tts_cooldown: false,
          },
        });
        const segment = Object.assign(
          Object.create(
            localRecognition.LocalSegmentSpeechRecognition.prototype,
          ),
          {
            start: vi.fn(),
            stop: vi.fn(() => segment.onend?.()),
            abort: vi.fn(),
            getEpoch: () => 1,
          },
        );
        vi.spyOn(
          localRecognition,
          "resolveLocalFirstSpeechRecognitionConstructor",
        ).mockReturnValue(
          class {
            constructor() {
              return segment;
            }
          } as never,
        );
        speechRecorderMock.getStream.mockReturnValue({
          getAudioTracks: () => [{}],
        } as never);
        const canDecode = mode !== "unsupported decoder";
        vi.spyOn(browserWasmStt, "detectBrowserWasmSttSupport").mockReturnValue(
          {
            supported: canDecode,
            worker: canDecode,
            wasm: true,
            simd: true,
            indexedDb: true,
            subtleCrypto: true,
            isSecureContext: true,
            reason: null,
          },
        );
        const decode = vi.fn(async () => {
          if (mode === "decoder timeout")
            throw new DOMException("timeout", "TimeoutError");
          return { text: "", decodeMs: 25 };
        });
        vi.spyOn(browserWasmStt, "getBrowserWasmSttClient").mockReturnValue({
          isReady: () => true,
          transcribeSamples: decode,
          transcribeBlob: decode,
        } as unknown as browserWasmStt.BrowserWasmSttClient);
        vi.spyOn(shortWordAudio, "prepareShortWordAudio").mockResolvedValue(
          Object.assign(new Blob(["private-voice"], { type: "audio/wav" }), {
            pcm16k: new Float32Array(3200).fill(0.05),
          }) as never,
        );
        evaluatePracticeWordMock.mockResolvedValue(
          makeAttempt("CORRECT", expected ?? "một"),
        );
        const user = userEvent.setup();
        openPractice();
        await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
        await waitFor(() => expect(segment.start).toHaveBeenCalledOnce());
        if (mode === "local when capture began")
          setVoicePolicyPreferences({
            providerMode: "local_with_google_fallback",
            allowGoogleSttFallback: true,
          });
        if (
          expected ||
          ["uncalibrated interim", "stale session", "mixed origins"].includes(
            mode,
          )
        ) {
          const onset = performance.now();
          const item = {
            isFinal: mode !== "uncalibrated interim",
            fromWasm: true,
            epoch: 1,
            length: 1,
            ...(mode === "stale session"
              ? { sessionId: "session-from-another-child" }
              : {}),
            onsetAt: onset,
            0: { transcript: expected ?? "một", confidence: 0 },
          };
          await act(async () =>
            segment.onresult({
              resultIndex: 0,
              results:
                mode === "mixed origins"
                  ? [
                      item,
                      {
                        ...item,
                        fromWasm: false,
                        0: { transcript: "hai", confidence: 0.97 },
                      },
                    ]
                  : [item],
            }),
          );
        }
        await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
        if (expected) {
          await waitFor(() =>
            expect(evaluatePracticeWordMock).toHaveBeenCalledOnce(),
          );
          expect(evaluatePracticeWordMock.mock.calls[0][1]).toMatchObject({
            audio: undefined,
            audio_quality_status: "BROWSER_WASM_VERIFIED",
            browser_transcript: expected,
            browser_confidence: undefined,
            provider_mode: "local_only",
            allow_google_stt: false,
          });
          expect(decode).not.toHaveBeenCalled();
        } else {
          await waitFor(() =>
            expect(
              speechPlayerMock.play.mock.calls.some(([text]) =>
                /chưa nghe rõ/iu.test(text),
              ),
            ).toBe(true),
          );
          expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
          if (mode === "unsupported decoder")
            expect(decode).not.toHaveBeenCalled();
          if (mode === "decoder timeout" || mode === "empty output")
            expect(decode).toHaveBeenCalledOnce();
          expect(screen.queryByTestId("word-mastery-outcome")).toBeNull();
        }
      },
    );

    it.each(["finish", "pagehide"] as const)(
      "keeps the spelling trigger stable, switches to sample once and respects %s during fade",
      async (action) => {
        const user = userEvent.setup();
        const old = Promise.withResolvers<void>();
        const ramp = Promise.withResolvers<void>();
        const fade = vi.fn(() => ramp.promise);
        Object.assign(speechPlayerMock, { stopForSwitch: fade });
        try {
          speechPlayerMock.play.mockReturnValueOnce(old.promise);
          openPractice();
          const spell = await screen.findByRole("button", {
            name: "Nghe đánh vần",
          });
          await user.click(spell);
          await waitFor(() =>
            expect(speechPlayerMock.play).toHaveBeenCalledOnce(),
          );
          speechPlayerMock.stop.mockClear();
          expect(spell).toHaveAccessibleName("Nghe đánh vần");
          expect(
            screen.getByRole("button", { name: "Dừng đánh vần" }),
          ).not.toBe(spell);
          await user.click(spell);
          expect(speechPlayerMock.stop).not.toHaveBeenCalled();
          expect(speechPlayerMock.play).toHaveBeenCalledOnce();
          const sample = screen.getByRole("button", {
            name: "Nghe phát âm mẫu",
          });
          expect(sample).toBeEnabled();
          await user.click(sample);
          await user.click(sample);
          expect(fade).toHaveBeenCalledOnce();
          await act(async () => old.resolve());
          expect(speechPlayerMock.play).toHaveBeenCalledOnce();
          if (action === "pagehide") background("pagehide");
          await act(async () => ramp.resolve());
          expect(speechPlayerMock.play).toHaveBeenCalledTimes(
            action === "finish" ? 2 : 1,
          );
          expect(speechRecorderMock.start).not.toHaveBeenCalled();
          expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
        } finally {
          Reflect.deleteProperty(speechPlayerMock, "stopForSwitch");
        }
      },
    );
    it("keeps self replay out of a pending manual switch until the spelling action is released", async () => {
      const user = userEvent.setup();
      evaluatePracticeWordMock.mockResolvedValueOnce(
        makeAttempt("CORRECT", "một"),
      );
      openPractice();
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await user.click(
        await screen.findByRole("button", { name: /Dừng ghi âm/ }),
      );
      const own = await screen.findByRole("button", {
        name: /Nghe lại giọng bé/,
      });
      await waitFor(() => expect(own).toBeEnabled());
      const original = Promise.withResolvers<void>(),
        fade = Promise.withResolvers<void>();
      const stopForSwitch = vi.fn(() => fade.promise);
      Object.assign(speechPlayerMock, { stopForSwitch });
      try {
        speechPlayerMock.play.mockReturnValueOnce(original.promise);
        await user.click(
          screen.getByRole("button", { name: "Nghe phát âm mẫu" }),
        );
        await user.click(screen.getByRole("button", { name: "Nghe đánh vần" }));
        expect(stopForSwitch).toHaveBeenCalledOnce();
        expect(own).toBeDisabled();
        await user.click(screen.getByRole("button", { name: "Dừng đánh vần" }));
        await act(async () => {
          original.resolve();
          fade.resolve();
        });
        expect(own).toBeEnabled();
        expect(
          screen.queryByRole("button", { name: "Dừng đánh vần" }),
        ).toBeNull();
      } finally {
        Reflect.deleteProperty(speechPlayerMock, "stopForSwitch");
      }
    });
    it("keeps a device transcript off the legacy audio-only route and creates no empty practice attempt", async () => {
      const user = userEvent.setup();
      const legacy = {
        startPractice: vi.fn(async () => ({ attempt_id: "test" })),
        evaluateAudio: vi.fn(async () => makeAttempt("CORRECT", "một")),
      };
      Object.assign(difficultWordServiceMock, {
        evaluatePracticeWord: undefined,
        ...legacy,
      });
      setVoicePolicyPreferences({ providerMode: "local_only" });
      vi.spyOn(browserWasmStt, "detectBrowserWasmSttSupport").mockReturnValue({
        ...browserWasmStt.detectBrowserWasmSttSupport(),
        supported: true,
      });
      const decode = vi.fn(async () => ({ text: "một", decodeMs: 23 }));
      vi.spyOn(browserWasmStt, "getBrowserWasmSttClient").mockReturnValue({
        isReady: () => true,
        transcribeSamples: decode,
        transcribeBlob: decode,
      } as unknown as browserWasmStt.BrowserWasmSttClient);
      vi.spyOn(shortWordAudio, "prepareShortWordAudio").mockResolvedValue(
        Object.assign(new Blob(["private"], { type: "audio/wav" }), {
          pcm16k: new Float32Array(3200).fill(0.05),
        }) as never,
      );
      try {
        openPractice();
        await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
        await user.click(
          await screen.findByRole("button", { name: /Dừng ghi âm/ }),
        );
        await waitFor(() => expect(decode).toHaveBeenCalled());
        expect(legacy.startPractice).not.toHaveBeenCalled();
        expect(legacy.evaluateAudio).not.toHaveBeenCalled();
        expect(screen.queryByTestId("word-mastery-outcome")).toBeNull();
      } finally {
        Object.assign(difficultWordServiceMock, {
          evaluatePracticeWord: evaluatePracticeWordMock,
        });
        Reflect.deleteProperty(difficultWordServiceMock, "startPractice");
        Reflect.deleteProperty(difficultWordServiceMock, "evaluateAudio");
      }
    });
    function background(event: "pagehide" | "hidden" | "android") {
      if (event === "hidden") {
        const hidden = vi
          .spyOn(document, "hidden", "get")
          .mockReturnValue(true);
        fireEvent(document, new Event("visibilitychange"));
        hidden.mockReturnValue(false);
        fireEvent(document, new Event("visibilitychange"));
      } else if (event === "pagehide") {
        fireEvent(window, new Event("pagehide"));
        fireEvent(window, new Event("pageshow"));
      } else {
        fireEvent(document, new Event("viread:android-background"));
        fireEvent(document, new Event("viread:android-foreground"));
      }
    }

    it.each(["pagehide", "hidden", "android"] as const)(
      "stops the whole spelling sequence on %s and waits for a fresh gesture",
      async (event) => {
        const user = userEvent.setup();
        const pending = Promise.withResolvers<void>();
        speechPlayerMock.play.mockReturnValueOnce(pending.promise);
        const next = openPractice();
        await user.click(
          await screen.findByRole("button", { name: "Nghe đánh vần" }),
        );
        await waitFor(() =>
          expect(speechPlayerMock.play).toHaveBeenCalledOnce(),
        );
        speechPlayerMock.stop.mockClear();
        background(event);
        await act(async () => pending.resolve());
        expect(speechPlayerMock.play).toHaveBeenCalledOnce();
        expect(speechPlayerMock.stop).toHaveBeenCalled();
        expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
          retainStream: false,
        });
        expect(speechRecorderMock.start).not.toHaveBeenCalled();
        expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
        expect(next).not.toHaveBeenCalled();
        expect(
          screen.queryByRole("button", { name: "Dừng đánh vần" }),
        ).toBeNull();
        await user.click(
          screen.getByRole("button", { name: "Nghe phát âm mẫu" }),
        );
        expect(speechPlayerMock.play).toHaveBeenCalledTimes(2);
        expect(speechRecorderMock.start).not.toHaveBeenCalled();
      },
    );

    it("discards a late microphone permission without giving an instruction", async () => {
      const user = userEvent.setup();
      const pending = Promise.withResolvers<void>();
      speechRecorderMock.prepare.mockReturnValueOnce(pending.promise);
      openPractice();
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await waitFor(() =>
        expect(speechRecorderMock.prepare).toHaveBeenCalledOnce(),
      );
      background("pagehide");
      await act(async () => pending.resolve());
      expect(speechPlayerMock.play).not.toHaveBeenCalled();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
        retainStream: false,
      });
      expect(
        screen.getByRole("button", { name: /Tiếp tục luyện/ }),
      ).toBeEnabled();
      expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
    });

    it.each(["prepare", "start"] as const)(
      "ignores a late %s without cancelling the resumed microphone",
      async (step) => {
        const user = userEvent.setup();
        const first = Promise.withResolvers<void>();
        speechRecorderMock[step].mockReturnValueOnce(first.promise);
        openPractice();
        await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
        await waitFor(() =>
          expect(speechRecorderMock[step]).toHaveBeenCalledOnce(),
        );
        background("pagehide");
        await user.click(
          screen.getByRole("button", { name: /Tiếp tục luyện/ }),
        );
        await screen.findByRole("button", { name: /Dừng ghi âm/ });
        speechRecorderMock.cancel.mockClear();
        await act(async () => first.resolve());
        expect(speechRecorderMock.cancel).not.toHaveBeenCalled();
        expect(
          screen.getByRole("button", { name: /Dừng ghi âm/ }),
        ).toBeEnabled();
        expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
      },
    );

    it("cancels a live listening window instead of grading the absence", async () => {
      const user = userEvent.setup();
      const next = openPractice();
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await screen.findByRole("button", { name: /Dừng ghi âm/ });
      speechRecorderMock.cancel.mockClear();
      const calls = speechPlayerMock.play.mock.calls.length;
      background("hidden");
      expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
        retainStream: false,
      });
      expect(
        screen.getByRole("button", { name: /Tiếp tục luyện/ }),
      ).toBeEnabled();
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      expect(speechPlayerMock.play).toHaveBeenCalledTimes(calls);
      expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
    });

    it.each([
      ["sample", "Nghe phát âm mẫu", "CORRECT_AFTER_HINT"],
      ["lesson", "Nghe đánh vần", "CORRECT_AFTER_SPELLING"],
      ["steps", "Nghe đánh vần", "CORRECT_AFTER_SPELLING"],
    ] as const)(
      "counts only audible help if %s playback is interrupted",
      async (source, button, outcome) => {
        const user = userEvent.setup();
        const playback = Promise.withResolvers<void>();
        const started = vi.fn(
          (_input: unknown, options?: { onPlay?: () => void }) => {
            options?.onPlay?.();
            return playback.promise;
          },
        );
        if (source === "lesson")
          Object.assign(speechPlayerMock, { playPhonicsLesson: started });
        else speechPlayerMock.play.mockImplementationOnce(started);
        try {
          openPractice();
          await user.click(await screen.findByRole("button", { name: button }));
          await waitFor(() => expect(started).toHaveBeenCalledOnce());
          background("pagehide");
          await act(async () => playback.resolve());
          expect(speechRecorderMock.start).not.toHaveBeenCalled();
          await user.click(
            screen.getByRole("button", {
              name: /Bắt đầu luyện|Tiếp tục luyện/,
            }),
          );
          evaluatePracticeWordMock.mockResolvedValueOnce(
            makeAttempt("CORRECT", "một"),
          );
          await user.click(
            await screen.findByRole("button", { name: /Dừng ghi âm/ }),
          );
          await waitFor(() =>
            expect(evaluatePracticeWordMock).toHaveBeenCalledOnce(),
          );
          expect(evaluatePracticeWordMock.mock.calls[0][1].assisted).toBe(true);
          expect(screen.getByTestId("word-mastery-outcome")).toHaveAttribute(
            "data-mastery-outcome",
            outcome,
          );
        } finally {
          Reflect.deleteProperty(speechPlayerMock, "playPhonicsLesson");
        }
      },
    );

    it.each(["Nghe phát âm mẫu", "Nghe đánh vần"])(
      "offers the exact interrupted %s again without activating capture or grading",
      async (button) => {
        const user = userEvent.setup();
        const play = vi
          .fn<(input: unknown) => Promise<void>>()
          .mockResolvedValue(undefined);
        const lesson = button === "Nghe đánh vần";
        const scrolled: HTMLElement[] = [];
        const originalScroll = Object.getOwnPropertyDescriptor(
          HTMLElement.prototype,
          "scrollIntoView",
        );
        Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
          configurable: true,
          value(this: HTMLElement) {
            scrolled.push(this);
          },
        });
        const bounds = vi
          .spyOn(HTMLElement.prototype, "getBoundingClientRect")
          .mockReturnValue(new DOMRect(0, -240, 280, 48));
        if (lesson)
          Object.assign(speechPlayerMock, { playPhonicsLesson: play });
        const target = lesson ? play : speechPlayerMock.play;
        target.mockRejectedValueOnce(
          Object.assign(new Error("test only"), {
            name: "PartialPlaybackError",
          }),
        );
        try {
          openPractice();
          await user.click(await screen.findByRole("button", { name: button }));
          const replay = await screen.findByRole("button", {
            name: "Nghe lại",
          });
          const notice = screen.getByText(/Âm thanh bị gián đoạn/);
          expect(notice).toBeVisible();
          const corrections = scrolled.filter((element) =>
            element.contains(replay),
          );
          expect(corrections).toHaveLength(1);
          expect(corrections[0]).toContainElement(notice);
          expect(target).toHaveBeenCalledOnce();
          expect(speechRecorderMock.start).not.toHaveBeenCalled();
          await user.click(replay);
          await waitFor(() => expect(target).toHaveBeenCalledTimes(2));
          expect(target.mock.calls[1][0]).toEqual(target.mock.calls[0][0]);
          expect(screen.queryByText(/Âm thanh bị gián đoạn/)).toBeNull();
          expect(speechRecorderMock.start).not.toHaveBeenCalled();
          expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
        } finally {
          bounds.mockRestore();
          if (originalScroll) {
            Object.defineProperty(
              HTMLElement.prototype,
              "scrollIntoView",
              originalScroll,
            );
          } else {
            Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
          }
          Reflect.deleteProperty(speechPlayerMock, "playPhonicsLesson");
        }
      },
    );

    it("drops an interrupted replay when opening voice settings", async () => {
      const user = userEvent.setup();
      speechPlayerMock.play.mockRejectedValueOnce(
        Object.assign(new Error("interrupted"), {
          name: "PartialPlaybackError",
        }),
      );
      openPractice();
      await user.click(
        await screen.findByRole("button", { name: "Nghe phát âm mẫu" }),
      );
      expect(
        await screen.findByRole("button", { name: "Nghe lại" }),
      ).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Giọng đọc" }));
      expect(screen.queryByText(/Âm thanh bị gián đoạn/)).toBeNull();
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("button", { name: "Nghe lại" })).toBeNull();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
    });

    it.each(["Nghe phát âm mẫu", "Nghe đánh vần"])(
      "ignores late first audio for %s when the child has already resumed",
      async (button) => {
        const user = userEvent.setup();
        const playback = Promise.withResolvers<void>();
        speechPlayerMock.play.mockReturnValueOnce(playback.promise);
        openPractice();
        await user.click(await screen.findByRole("button", { name: button }));
        await waitFor(() =>
          expect(speechPlayerMock.play).toHaveBeenCalledOnce(),
        );
        const [, options] = speechPlayerMock.play.mock.calls[0];
        background("pagehide");
        await user.click(
          screen.getByRole("button", { name: /Bắt đầu luyện|Tiếp tục luyện/ }),
        );
        const stop = await screen.findByRole("button", { name: /Dừng ghi âm/ });
        await act(async () => {
          options?.onPlay?.();
          playback.resolve();
        });
        evaluatePracticeWordMock.mockResolvedValueOnce(
          makeAttempt("CORRECT", "một"),
        );
        await user.click(stop);
        await waitFor(() =>
          expect(evaluatePracticeWordMock).toHaveBeenCalledOnce(),
        );
        expect(evaluatePracticeWordMock.mock.calls[0][1].assisted).toBe(false);
        expect(screen.getByTestId("word-mastery-outcome")).toHaveAttribute(
          "data-mastery-outcome",
          "FIRST_PASS_CORRECT",
        );
      },
    );

    it.each([
      ["played", "Từ một. Một bông hoa.", true],
      ["text only", "Từ một. Một bông hoa.", false],
      ["different word", "Từ mốt. Mốt là kiểu dáng được ưa chuộng.", false],
      ["failed", "Từ một. Một bông hoa.", false],
      ["cancelled", "Từ một. Một bông hoa.", false],
      ["stopped in glossary", "Từ một. Một bông hoa.", false],
    ] as const)(
      "tracks a spoken glossary hint before an independent attempt (%s)",
      async (mode, text, assisted) => {
        const user = userEvent.setup();
        const entry = glossary.buildLocalPreviewExplanation("một", 1);
        vi.spyOn(glossary, "createVocabularyNotebookService").mockReturnValue({
          explainWord: vi
            .fn()
            .mockResolvedValue({ ...entry, spoken_tts_text: text }),
          listNotebook: vi.fn(),
          saveWord: vi.fn(),
          deleteWord: vi.fn(),
        });
        openPractice();
        await user.click(await screen.findByTestId("phonics-tab-meaning"));
        const listen = await screen.findByTestId("glossary-listen-tts-btn");
        const pending = Promise.withResolvers<void>();
        if (mode !== "text only") {
          speechPlayerMock.play.mockImplementationOnce(
            async (_phrase, options) => {
              if (mode === "failed") throw new Error("No audio available");
              if (mode === "cancelled" || mode === "stopped in glossary")
                await pending.promise;
              options?.onPlay?.();
            },
          );
          await user.click(listen);
          await waitFor(() =>
            expect(speechPlayerMock.play).toHaveBeenCalledOnce(),
          );
          if (mode === "stopped in glossary") {
            await user.click(listen);
            await act(async () => pending.resolve());
            expect(speechPlayerMock.play).toHaveBeenCalledOnce();
          }
        }
        expect(speechRecorderMock.start).not.toHaveBeenCalled();
        await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
        const stop = await screen.findByRole("button", { name: /Dừng ghi âm/ });
        if (mode === "cancelled") await act(async () => pending.resolve());
        evaluatePracticeWordMock.mockResolvedValueOnce(
          makeAttempt("CORRECT", "một"),
        );
        await user.click(stop);
        await waitFor(() =>
          expect(evaluatePracticeWordMock).toHaveBeenCalledOnce(),
        );
        expect(evaluatePracticeWordMock.mock.calls[0][1].assisted).toBe(
          assisted,
        );
        expect(screen.getByTestId("word-mastery-outcome")).toHaveAttribute(
          "data-mastery-outcome",
          assisted ? "CORRECT_AFTER_HINT" : "FIRST_PASS_CORRECT",
        );
      },
    );

    async function submitBeforeLeaving() {
      const user = userEvent.setup();
      const completed = vi.fn();
      const response = Promise.withResolvers<DifficultWordPracticeAttemptDTO>();
      evaluatePracticeWordMock.mockReturnValueOnce(response.promise);
      const next = openPractice(false, completed);
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await user.click(
        await screen.findByRole("button", { name: /Dừng ghi âm/ }),
      );
      await waitFor(() =>
        expect(evaluatePracticeWordMock).toHaveBeenCalledOnce(),
      );
      const [, request, signal] = evaluatePracticeWordMock.mock.calls[0];
      speechPlayerMock.play.mockClear();
      speechRecorderMock.cancel.mockClear();
      return { user, completed, next, response, request, signal };
    }

    it.each(["empty", "offline"])(
      "keeps a submitted attempt visible if an older history request finishes last (%s)",
      async (result) => {
        const old =
          Promise.withResolvers<
            Awaited<ReturnType<typeof getPracticeHistoryMock>>
          >();
        getPracticeHistoryMock.mockReturnValueOnce(old.promise);
        const { response, completed } = await submitBeforeLeaving();
        const saved = makeAttempt("CORRECT", "một");
        await act(async () => response.resolve(saved));
        expect(completed).toHaveBeenCalledExactlyOnceWith(saved);
        expect(screen.getByText("Lịch sử luyện từ này (1 lượt)")).toBeVisible();
        await act(async () => {
          if (result === "offline") old.reject(new Error("offline"));
          else old.resolve({ storage_ready: true, items: [] });
        });
        expect(screen.getByText("Lịch sử luyện từ này (1 lượt)")).toBeVisible();
      },
    );

    it("keeps a submitted preflight from sending audio after the app is hidden", async () => {
      const start = Promise.withResolvers<{ attempt_id: string }>();
      const startPractice = vi.fn(() => start.promise);
      const evaluateAudio = vi.fn();
      Object.assign(difficultWordServiceMock, {
        evaluatePracticeWord: undefined,
        startPractice,
        evaluateAudio,
      });
      try {
        const user = userEvent.setup();
        const completed = vi.fn();
        openPractice(false, completed);
        await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
        await user.click(
          await screen.findByRole("button", { name: /Dừng ghi âm/ }),
        );
        await waitFor(() => expect(startPractice).toHaveBeenCalledOnce());
        background("pagehide");
        await act(async () => start.resolve({ attempt_id: "fixture" }));
        expect(evaluateAudio).not.toHaveBeenCalled();
        expect(completed).not.toHaveBeenCalled();
        expect(
          screen.getByRole("button", { name: /Tiếp tục luyện/ }),
        ).toBeEnabled();
      } finally {
        difficultWordServiceMock.evaluatePracticeWord =
          evaluatePracticeWordMock;
        Reflect.deleteProperty(difficultWordServiceMock, "startPractice");
        Reflect.deleteProperty(difficultWordServiceMock, "evaluateAudio");
      }
    });

    it("preserves a retry across an interrupted save preflight without uploading in the background", async () => {
      const retry = Promise.withResolvers<{ attempt_id: string }>();
      const startPractice = vi
        .fn()
        .mockResolvedValue({ attempt_id: "fixture" })
        .mockResolvedValueOnce({ attempt_id: "fixture" })
        .mockReturnValueOnce(retry.promise);
      const saved = makeAttempt("CORRECT", "một");
      const evaluateAudio = vi
        .fn()
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce(saved);
      Object.assign(difficultWordServiceMock, {
        evaluatePracticeWord: undefined,
        startPractice,
        evaluateAudio,
      });
      try {
        const user = userEvent.setup();
        const completed = vi.fn();
        openPractice(false, completed);
        await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
        await user.click(
          await screen.findByRole("button", { name: /Dừng ghi âm/ }),
        );
        await user.click(
          await screen.findByRole("button", { name: /Lưu lại kết quả/ }),
        );
        await waitFor(() => expect(startPractice).toHaveBeenCalledTimes(2));
        expect(
          screen.queryByRole("button", { name: /Lưu lại kết quả/ }),
        ).toBeNull();
        background("pagehide");
        await act(async () => retry.resolve({ attempt_id: "fixture" }));
        expect(evaluateAudio).toHaveBeenCalledOnce();
        expect(completed).not.toHaveBeenCalled();
        await user.click(
          screen.getByRole("button", { name: /Lưu lại kết quả/ }),
        );
        await waitFor(() =>
          expect(completed).toHaveBeenCalledExactlyOnceWith(saved),
        );
        expect(startPractice).toHaveBeenCalledTimes(3);
        expect(
          new Set(
            startPractice.mock.calls.map(([, payload]) => payload.request_id),
          ).size,
        ).toBe(1);
        expect(evaluateAudio).toHaveBeenCalledTimes(2);
        const original = evaluateAudio.mock.calls[0][2];
        expect(evaluateAudio.mock.calls[1][2].completion_request_id).toBe(
          original.completion_request_id,
        );
        expect(evaluateAudio.mock.calls[1][2].audio).toBe(original.audio);
        expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      } finally {
        difficultWordServiceMock.evaluatePracticeWord =
          evaluatePracticeWordMock;
        Reflect.deleteProperty(difficultWordServiceMock, "startPractice");
        Reflect.deleteProperty(difficultWordServiceMock, "evaluateAudio");
      }
    });

    it("interrupts spelling before retrying a save and ignores late playback while saving", async () => {
      const { user, response, completed, request } =
        await submitBeforeLeaving();
      await act(async () => response.reject(new Error("offline")));
      const clip = Promise.withResolvers<void>();
      const retry = Promise.withResolvers<DifficultWordPracticeAttemptDTO>();
      speechPlayerMock.play.mockReturnValueOnce(clip.promise);
      evaluatePracticeWordMock.mockReturnValueOnce(retry.promise);
      await user.click(screen.getByRole("button", { name: "Nghe đánh vần" }));
      await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalledOnce());
      speechPlayerMock.stop.mockClear();
      await user.click(screen.getByRole("button", { name: /Lưu lại kết quả/ }));
      await waitFor(() =>
        expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(2),
      );
      expect(evaluatePracticeWordMock.mock.calls[1][1].request_id).toBe(
        request.request_id,
      );
      expect(speechPlayerMock.stop).toHaveBeenCalled();
      background("pagehide");
      await act(async () => clip.resolve());
      expect(speechPlayerMock.play).toHaveBeenCalledOnce();
      expect(
        screen.getByRole("button", { name: "Nghe đánh vần" }),
      ).toBeDisabled();
      expect(completed).not.toHaveBeenCalled();
      const saved = makeAttempt("CORRECT", "một");
      await act(async () => retry.resolve(saved));
      expect(completed).toHaveBeenCalledExactlyOnceWith(saved);
      expect(speechPlayerMock.play).toHaveBeenCalledOnce();
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
    });

    it.each(["Nghe phát âm mẫu", "Nghe đánh vần"])(
      "preserves independent reading when %s is heard only after the failed save",
      async (button) => {
        const { user, response, completed, request } =
          await submitBeforeLeaving();
        expect(request.assisted).toBe(false);
        await act(async () => response.reject(new Error("offline")));
        await user.click(screen.getByRole("button", { name: button }));
        await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalled());
        if (button === "Nghe đánh vần") {
          await screen.findByRole("button", { name: "Nghe đánh vần" });
        }
        const saved = makeAttempt("CORRECT", "một");
        evaluatePracticeWordMock.mockResolvedValueOnce(saved);
        await user.click(
          screen.getByRole("button", { name: /Lưu lại kết quả/ }),
        );
        await waitFor(() =>
          expect(completed).toHaveBeenCalledExactlyOnceWith(saved),
        );
        expect(evaluatePracticeWordMock.mock.calls[1][1]).toMatchObject({
          request_id: request.request_id,
          assisted: false,
        });
        expect(screen.getByTestId("word-mastery-outcome")).toHaveAttribute(
          "data-mastery-outcome",
          "FIRST_PASS_CORRECT",
        );
        expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      },
    );

    it("keeps the saved first-pass success when a later sample is interrupted and replayed", async () => {
      const { user, response, completed } = await submitBeforeLeaving();
      const saved = makeAttempt("CORRECT", "một");
      await act(async () => response.resolve(saved));
      expect(completed).toHaveBeenCalledExactlyOnceWith(saved);
      const outcome = screen.getByTestId("word-mastery-outcome");
      expect(outcome).toHaveAttribute(
        "data-mastery-outcome",
        "FIRST_PASS_CORRECT",
      );
      const starts = speechRecorderMock.start.mock.calls.length;
      const grades = evaluatePracticeWordMock.mock.calls.length;
      speechPlayerMock.play.mockRejectedValueOnce(
        Object.assign(new Error("interrupted"), {
          name: "PartialPlaybackError",
        }),
      );
      await user.click(
        await screen.findByRole("button", { name: "Nghe phát âm mẫu" }),
      );
      const replay = await screen.findByRole("button", { name: "Nghe lại" });
      expect(outcome).toHaveAttribute(
        "data-mastery-outcome",
        "FIRST_PASS_CORRECT",
      );
      await user.click(replay);
      expect(screen.queryByRole("button", { name: "Nghe lại" })).toBeNull();
      expect(screen.getByTestId("word-mastery-outcome")).toHaveAttribute(
        "data-mastery-outcome",
        "FIRST_PASS_CORRECT",
      );
      expect(completed).toHaveBeenCalledExactlyOnceWith(saved);
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(starts);
      expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(grades);
    });

    it("keeps a submitted attempt safe from the phonics card until the reply arrives", async () => {
      const { user, response, completed } = await submitBeforeLeaving();
      for (const name of ["Nghe từ", "Nghe đánh vần", "Đọc lại"]) {
        const action = screen.getByRole("button", { name });
        expect(action).toBeDisabled();
        await user.click(action);
      }
      const saved = makeAttempt("CORRECT", "một");
      await act(async () => response.resolve(saved));
      expect(completed).toHaveBeenCalledExactlyOnceWith(saved);
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
      expect(
        screen.getByRole("button", { name: "Nghe đánh vần" }),
      ).toBeEnabled();
    });

    it.each([
      ["INCORRECT", "mốt", "SELF_CORRECTED"],
      ["INCORRECT", "đánh vần giúp con", "FIRST_PASS_CORRECT"],
      ["INCORRECT", "từ tiếp theo", "FIRST_PASS_CORRECT"],
      ["INCORRECT", null, "FIRST_PASS_CORRECT"],
      ["UNCERTAIN", "mốt", "FIRST_PASS_CORRECT"],
    ] as const)(
      "keeps the next independent outcome after a background %s response (%s)",
      async (status, transcript, expected) => {
        const { user, response, completed, next } = await submitBeforeLeaving();
        background("pagehide");
        const first = makeAttempt(status, transcript);
        await act(async () => response.resolve(first));
        expect(completed).toHaveBeenCalledExactlyOnceWith(first);
        expect(speechPlayerMock.play).not.toHaveBeenCalled();
        expect(speechRecorderMock.start).toHaveBeenCalledOnce();
        expect(next).not.toHaveBeenCalled();
        await user.click(
          screen.getByRole("button", { name: /Tiếp tục luyện/ }),
        );
        const corrected = makeAttempt("CORRECT", "một");
        evaluatePracticeWordMock.mockResolvedValueOnce(corrected);
        await user.click(
          await screen.findByRole("button", { name: /Dừng ghi âm/ }),
        );
        await waitFor(() =>
          expect(completed).toHaveBeenLastCalledWith(corrected),
        );
        expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(2);
        expect(evaluatePracticeWordMock.mock.calls[1][1].assisted).toBe(false);
        expect(screen.getByTestId("word-mastery-outcome")).toHaveAttribute(
          "data-mastery-outcome",
          expected,
        );
      },
    );

    it("keeps a submitted attempt silent when pause arrives after sending", async () => {
      const { user, response, completed, signal } = await submitBeforeLeaving();
      await user.click(screen.getByRole("button", { name: "Tạm dừng" }));
      const saved = makeAttempt("INCORRECT", "ghế");
      await act(async () => response.resolve(saved));
      expect(completed).toHaveBeenCalledExactlyOnceWith(saved);
      expect(signal.aborted).toBe(false);
      expect(
        screen.getByRole("button", { name: /Tiếp tục luyện/ }),
      ).toBeEnabled();
      expect(speechPlayerMock.play).not.toHaveBeenCalled();
      expect(speechRecorderMock.start).toHaveBeenCalledOnce();
    });

    it.each(["CORRECT", "INCORRECT"] as const)(
      "keeps a submitted %s attempt once, silently, across background events",
      async (status) => {
        const { response, completed, next, signal } =
          await submitBeforeLeaving();
        background("hidden");
        background("pagehide");
        const saved = makeAttempt(status, status === "CORRECT" ? "một" : "ghế");
        await act(async () => response.resolve(saved));
        expect(completed).toHaveBeenCalledExactlyOnceWith(saved);
        expect(signal.aborted).toBe(false);
        expect(evaluatePracticeWordMock).toHaveBeenCalledOnce();
        expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
          retainStream: false,
        });
        expect(speechRecorderMock.start).toHaveBeenCalledOnce();
        expect(speechPlayerMock.play).not.toHaveBeenCalled();
        expect(next).not.toHaveBeenCalled();
        expect(
          screen.getByRole("button", {
            name:
              status === "CORRECT"
                ? /Đọc lại từ|Luyện lại từ/
                : /Tiếp tục luyện/,
          }),
        ).toBeEnabled();
      },
    );

    it.each(["before", "after"] as const)(
      "offers the same request when a save fails %s backgrounding and never reopens the mic on save",
      async (timing) => {
        const { user, response, completed, next, request } =
          await submitBeforeLeaving();
        if (timing === "after") background("android");
        await act(async () => response.reject(new Error("offline")));
        if (timing === "before") background("android");
        const saved = makeAttempt("INCORRECT", "ghế");
        evaluatePracticeWordMock.mockResolvedValueOnce(saved);
        await user.click(
          await screen.findByRole("button", { name: /Lưu lại kết quả/ }),
        );
        await waitFor(() =>
          expect(completed).toHaveBeenCalledExactlyOnceWith(saved),
        );
        expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(2);
        expect(evaluatePracticeWordMock.mock.calls[1][1].request_id).toBe(
          request.request_id,
        );
        expect(evaluatePracticeWordMock.mock.calls[1][1].audio).toBe(
          request.audio,
        );
        expect(speechPlayerMock.play).not.toHaveBeenCalled();
        expect(speechRecorderMock.start).toHaveBeenCalledOnce();
        expect(speechRecorderMock.prepare).toHaveBeenCalledOnce();
        expect(next).not.toHaveBeenCalled();
        await user.click(
          screen.getByRole("button", { name: /Tiếp tục luyện/ }),
        );
        await waitFor(() =>
          expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
        );
      },
    );

    it("keeps auto-start off when the panel opens in a hidden tab", async () => {
      const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      openPractice(true);
      await act(async () => {
        await new Promise((r) => window.setTimeout(r, 20));
      });
      hidden.mockReturnValue(false);
      fireEvent(document, new Event("visibilitychange"));
      expect(speechRecorderMock.prepare).not.toHaveBeenCalled();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      expect(speechPlayerMock.play).not.toHaveBeenCalled();
      expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
    });
  });

  it("keeps an interim target out of assessment and lets the child finish without answer hints", async () => {
    const user = userEvent.setup();
    const segment = Object.assign(
      Object.create(localRecognition.LocalSegmentSpeechRecognition.prototype),
      {
        start: vi.fn(),
        stop: vi.fn(() => segment.onend?.()),
        abort: vi.fn(),
        getEpoch: () => 1,
      },
    );
    const resolve = vi
      .spyOn(localRecognition, "resolveLocalFirstSpeechRecognitionConstructor")
      .mockReturnValue(
        class {
          constructor() {
            return segment;
          }
        } as never,
      );
    speechRecorderMock.getStream.mockReturnValue({
      getAudioTracks: () => [{}],
    } as never);
    evaluatePracticeWordMock.mockResolvedValue(
      makeAttempt("NO_CLEAR_AUDIO", null),
    );
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await waitFor(() => expect(segment.start).toHaveBeenCalledOnce());
    const context = resolve.mock.calls[0][2]?.();
    expect.soft(context?.keyterms).toBeUndefined();
    const now = performance.now() + 2000;
    vi.spyOn(performance, "now").mockReturnValue(now);
    await act(async () =>
      segment.onresult({
        resultIndex: 0,
        results: [
          {
            isFinal: false,
            length: 1,
            epoch: 1,
            onsetAt: now - 150,
            0: { transcript: "một", confidence: 0.96 },
          },
        ],
      }),
    );
    expect(speechRecorderMock.stop).not.toHaveBeenCalled();
    expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(evaluatePracticeWordMock).toHaveBeenCalledOnce(),
    );
    const payload = evaluatePracticeWordMock.mock.calls[0][1];
    expect(payload.browser_transcript).toBeUndefined();
    expect(payload.browser_confidence).toBeUndefined();
  });

  it("offers the next word without starting a recording on an unsupported token", async () => {
    const word = { ...wordItem, normalized_word: "trng", display_text: "trng" };
    const choose = vi.fn();
    render(
      <DifficultWordPracticePanel
        autoStart
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={choose}
        word={word}
        words={[word, nextWordItem]}
      />,
    );
    const next = await screen.findByRole("button", {
      name: /Sang từ tiếp theo/,
    });
    expect(
      screen.queryByRole("button", {
        name: /Nghe từ|Nghe phát âm mẫu|Bắt đầu luyện/,
      }),
    ).toBeNull();
    fireEvent.click(next);
    expect(choose).toHaveBeenCalledWith(nextWordItem.normalized_word, {
      autoStart: false,
    });
    expect(speechRecorderMock.prepare).not.toHaveBeenCalled();
    expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
  });

  it.each(["a+b", "A.I.", "hòá", "trng", "SGK", "Bé@Lan", "k9"])(
    "will not warm, speak or assess an ambiguous source even on auto-start: %s",
    async (text) => {
      const word = { ...wordItem, normalized_word: text, display_text: text };
      render(
        <DifficultWordPracticePanel
          autoStart
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={vi.fn()}
          word={word}
          words={[word]}
        />,
      );
      await screen.findByTestId("phonics-lesson-unsupported");
      expect(screen.queryByText(/vẫn có thể nghe đọc mẫu cả từ/i)).toBeNull();
      expect(screen.queryByTestId("phonics-tab-meaning")).toBeNull();
      await act(async () => new Promise((r) => setTimeout(r, 18)));
      for (const button of screen.queryAllByRole("button", {
        name: /Nghe phát âm mẫu|Bắt đầu luyện|Nghe từ/,
      })) {
        fireEvent.click(button);
      }
      expect(speechPlayerMock.prefetch).not.toHaveBeenCalled();
      expect(speechPlayerMock.play).not.toHaveBeenCalled();
      expect(speechRecorderMock.prepare).not.toHaveBeenCalled();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
    },
  );

  it("allows a nine-second cold sample to finish without reopening the mic", async () => {
    vi.useFakeTimers();
    try {
      speechPlayerMock.play.mockImplementationOnce(
        async (_text, options?: { onPlay?: () => void }) => {
          await new Promise((r) => setTimeout(r, 9_000));
          options?.onPlay?.();
          await new Promise((r) => setTimeout(r, 8_100));
        },
      );
      render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={vi.fn()}
          word={wordItem}
          words={[wordItem]}
        />,
      );
      const button = screen.getByRole("button", { name: "Nghe phát âm mẫu" });
      speechPlayerMock.stop.mockClear();
      fireEvent.click(button);
      await act(async () => vi.advanceTimersByTimeAsync(16_900));
      // The original button is now an explicit stop action while audio is active.
      expect(screen.getByRole("button", { name: "Dừng mẫu" })).toBe(button);
      expect(speechPlayerMock.play).toHaveBeenCalledOnce();
      expect(speechPlayerMock.stop).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(300));
      expect(screen.getByRole("button", { name: "Nghe phát âm mẫu" })).toBe(
        button,
      );
      expect(speechPlayerMock.stop).not.toHaveBeenCalled();
      fireEvent.click(button);
      expect(speechPlayerMock.play).toHaveBeenCalledTimes(2);
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a pending sample immediately and ignores its late completion during replay", async () => {
    const user = userEvent.setup();
    const releases: Array<() => void> = [];
    const pending = () =>
      new Promise<void>((resolve) => {
        releases.push(resolve);
      });
    speechPlayerMock.play
      .mockImplementationOnce(pending)
      .mockImplementationOnce(pending);
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );
    const button = screen.getByRole("button", { name: "Nghe phát âm mẫu" });
    speechPlayerMock.stop.mockClear();
    await user.click(button);
    expect(button).toHaveAccessibleName("Dừng mẫu");
    await user.click(button);
    expect(speechPlayerMock.play).toHaveBeenCalledOnce();
    expect(speechPlayerMock.stop).toHaveBeenCalledOnce();
    expect(button).toHaveAccessibleName("Nghe phát âm mẫu");
    await user.click(button);
    await act(async () => releases[0]());
    expect(button).toHaveAccessibleName("Dừng mẫu");
    await act(async () => releases[1]());
    expect(button).toHaveAccessibleName("Nghe phát âm mẫu");
    expect(speechPlayerMock.play).toHaveBeenCalledTimes(2);
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
    expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
  });

  it("asks the child to wait while the teacher loads and never records after Pause", async () => {
    let finish!: () => void;
    const user = userEvent.setup();
    speechPlayerMock.play.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const panel = (
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />
    );
    render(panel);
    try {
      Object.assign(speechPlayerMock, { state: "loading", isPlaying: true });
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalledOnce());
      expect(screen.getByText("Đang chuẩn bị giọng đọc")).toBeVisible();
      expect(screen.getByText(/Bé chờ.*Đang nghe bé/)).toBeVisible();
      expect(screen.queryByText("Con đọc từ trên màn hình nhé.")).toBeNull();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: /Tạm dừng/ }));
      await act(async () => finish());
      expect(
        screen.getByRole("button", { name: /Tiếp tục luyện/ }),
      ).toBeEnabled();
      expect(screen.queryByText("Đang chuẩn bị giọng đọc")).toBeNull();
      expect(speechRecorderMock.start).not.toHaveBeenCalled();
      expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
    } finally {
      Object.assign(speechPlayerMock, { state: "idle", isPlaying: false });
    }
  });

  it("does not listen or evaluate after an instruction fails to play", async () => {
    speechPlayerMock.play.mockRejectedValueOnce(new Error("no audio"));
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await waitFor(() => expect(speechPlayerMock.play).toHaveBeenCalledOnce());
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
    expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
    expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
      retainStream: false,
    });
    const retry = screen.getByRole("button", { name: "Thử lại từ này" });
    expect(retry).toBeEnabled();
    await userEvent.setup().click(retry);
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledOnce(),
    );
    expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
  });

  it("does not truncate a practice sample on a repeat tap and lets the child replay once it ends", async () => {
    const user = userEvent.setup();
    let finish!: () => void;
    speechPlayerMock.play.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );
    const sample = screen.getByRole("button", { name: "Nghe phát âm mẫu" });
    await user.click(sample);
    await user.click(sample);
    expect(speechPlayerMock.play).toHaveBeenCalledOnce();
    await act(async () => finish());
    await user.click(sample);
    expect(speechPlayerMock.play).toHaveBeenCalledTimes(2);
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
  });

  it("keeps an acoustic copy of the just-played sample out of word practice evaluation", async () => {
    speechPlayerMock.matchesRecentPlayback.mockReturnValue(true);
    const user = userEvent.setup();
    const progress = vi.fn(async () => {});
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={progress}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await user.click(
      await screen.findByRole("button", { name: /Dừng ghi âm/ }),
    );
    await waitFor(() =>
      expect(speechPlayerMock.matchesRecentPlayback).toHaveBeenCalled(),
    );
    expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalled();
    expect(screen.queryByText("Đọc sai")).not.toBeInTheDocument();
  });

  it("keeps a clear try separate from noise, spells only on two fresh turns and waits for an explicit choice after the phrase", async () => {
    const onSelectWord = vi.fn();
    const user = userEvent.setup();
    const lesson = vi
      .fn<(plan: { steps: readonly { kind: string }[] }) => Promise<void>>()
      .mockResolvedValue(undefined);
    Object.assign(speechPlayerMock, { playPhonicsLesson: lesson });
    try {
      let attempt = 0;
      evaluatePracticeWordMock.mockImplementation(async () => {
        attempt++;
        return {
          ...makeAttempt(
            attempt === 1 ? "UNCERTAIN" : "INCORRECT",
            attempt === 1 ? "mốt" : "ghế",
          ),
          attempt_id: "turn-" + attempt,
        };
      });
      render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={onSelectWord}
          contextPhrase="Bé cầm một bông hoa."
          word={wordItem}
          words={[wordItem, nextWordItem]}
        />,
      );
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      const submit = async (at: number) => {
        await waitFor(() =>
          expect(speechRecorderMock.start).toHaveBeenCalledTimes(at),
        );
        await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
        await waitFor(() =>
          expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(at),
        );
      };
      await submit(1);
      await submit(2);
      expect(lesson).not.toHaveBeenCalled();
      expect(screen.queryByTestId("practice-phrase-prompt")).toBeNull();
      await submit(3);
      await waitFor(() => expect(lesson).toHaveBeenCalledTimes(1));
      expect(
        lesson.mock.calls[0][0].steps.map((step) => step.kind),
      ).not.toContain("context_phrase");
      expect(
        speechPlayerMock.play.mock.calls.map(([text]) => text).join(" "),
      ).not.toMatch(/một bông|Đến lượt/i);
      await submit(4);
      expect(
        await screen.findByTestId("practice-phrase-prompt"),
      ).toHaveTextContent("một bông hoa");
      expect(
        speechPlayerMock.play.mock.calls.filter(
          ([text]) => text === "một bông hoa",
        ),
      ).toHaveLength(1);
      expect(speechPlayerMock.play).toHaveBeenCalledWith(
        "một bông hoa",
        expect.objectContaining({
          coaching: false,
          cacheScope: "PRIVATE",
          isPrivateBook: true,
        }),
      );
      expect(onSelectWord).not.toHaveBeenCalled();
      expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
        retainStream: false,
      });
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(4);
      await user.click(
        await screen.findByRole("button", { name: /Nghe phát âm mẫu/ }),
      );
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(4);
      await user.click(screen.getByRole("button", { name: /Tiếp tục thử/ }));
      await submit(5);
      expect(
        await screen.findByRole("button", { name: /Tiếp tục thử/ }),
      ).toBeEnabled();
      expect(lesson).toHaveBeenCalledTimes(1);
      expect(
        speechPlayerMock.play.mock.calls.filter(
          ([text]) => text === "một bông hoa",
        ),
      ).toHaveLength(1);
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(5);
      await user.click(screen.getByRole("button", { name: "Tạm dừng" }));
      expect(
        screen.getByRole("button", { name: /Tiếp tục luyện/ }),
      ).toBeEnabled();
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(5);
    } finally {
      Reflect.deleteProperty(speechPlayerMock, "playPhonicsLesson");
    }
  }, 20000);

  it("does not escalate a replay of the same evaluation or let it open an endless mic loop", async () => {
    const user = userEvent.setup();
    evaluatePracticeWordMock.mockResolvedValue(makeAttempt("INCORRECT", "ghế"));
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        contextPhrase="Bé cầm một bông hoa."
        word={wordItem}
        words={[wordItem, nextWordItem]}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    for (const turn of [1, 2]) {
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(turn),
      );
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    }
    expect(
      await screen.findByRole("button", { name: /Tiếp tục thử/ }),
    ).toBeEnabled();
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
    expect(
      speechPlayerMock.play.mock.calls.map(([text]) => text).join(" "),
    ).not.toMatch(/một bông|mờ|một$/i);
    expect(screen.queryByTestId("practice-phrase-prompt")).toBeNull();
  });

  it("pre-warms mic before prompt, auto-reopens mic after wrong pronunciation, and pauses with explicit buttons on repeated silence", async () => {
    const order: string[] = [];
    speechRecorderMock.prepare.mockImplementation(async () => {
      order.push("prepare");
    });
    speechPlayerMock.play.mockImplementation(async (txt: string) => {
      order.push(`tts:${txt}`);
    });
    speechRecorderMock.start.mockImplementation(async () => {
      order.push("start");
    });

    evaluatePracticeWordMock.mockResolvedValueOnce(
      makeAttempt("INCORRECT", "mốt"),
    );

    const user = userEvent.setup();
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1),
    );
    // Verify pre-warmed mic order: prepare -> TTS prompt -> warm start(short-word, retainStream)
    expect(order.slice(0, 3)).toEqual([
      "prepare",
      "tts:Con đọc từ trên màn hình nhé.",
      "start",
    ]);
    expect(speechRecorderMock.start).toHaveBeenCalledWith({
      mode: "short-word",
      retainStream: true,
    });
    expect(screen.getByText("Đang nghe bé")).toBeInTheDocument();

    // Turn 1: INCORRECT ("mốt") -> auto-reopens mic WITHOUT extra user taps
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
    );
    expect(screen.queryByText("Đọc sai")).toBeNull();

    speechRecorderMock.getQuality.mockReturnValue({
      ...speechRecorderMock.getQuality(),
      status: "SILENCE",
      speechDurationMs: 0,
      rms: 0,
      peak: 0,
    });
    // The first silent capture retries, while the second plays one model.
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(3),
    );

    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    expect(
      await screen.findByRole("button", { name: /Tiếp tục thử/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Tạm dừng" }),
    ).toBeInTheDocument();
    expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
      retainStream: false,
    });
    expect(
      speechPlayerMock.play.mock.calls
        .map(([text]) => text)
        .filter((s) => s.includes("đang nghe")),
    ).toHaveLength(1);
    expect(
      speechPlayerMock.play.mock.calls.map(([text]) => text),
    ).not.toContain("một");
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(3);
    expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(1);

    // Explicit continue button resumes fresh cycle
    await user.click(screen.getByRole("button", { name: /Tiếp tục thử/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(4),
    );
  }, 15_000);

  it("cancels TTS/recorder on exit during evaluation (discarding late responses) and advances to next word after retry-then-CORRECT", async () => {
    const onSelectWord = vi.fn();
    const onClose = vi.fn();
    let resolveLateEval:
      ((value: DifficultWordPracticeAttemptDTO) => void) | undefined;

    evaluatePracticeWordMock.mockImplementationOnce(
      () =>
        new Promise<DifficultWordPracticeAttemptDTO>((resolve) => {
          resolveLateEval = resolve;
        }),
    );

    const user = userEvent.setup();
    const { unmount } = render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={onClose}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={onSelectWord}
        word={wordItem}
        words={[wordItem, nextWordItem]}
      />,
    );

    // Scenario A: Exit while EVALUATING is in flight -> cancels mic & ignores late evaluation
    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1),
    );
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(1),
    );

    await user.click(screen.getByRole("button", { name: /Quay về danh sách/ }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(speechPlayerMock.stop).toHaveBeenCalled();
    expect(speechRecorderMock.cancel).toHaveBeenCalled();

    // Resolving late promise after close/unmount must not call onSelectWord
    resolveLateEval?.(makeAttempt("CORRECT", "một"));
    await Promise.resolve();
    expect(onSelectWord).not.toHaveBeenCalled();
    unmount();

    // Scenario B: UNCERTAIN -> auto-retry -> CORRECT resets loop and auto-advances to next word
    evaluatePracticeWordMock
      .mockResolvedValueOnce(makeAttempt("UNCERTAIN", "bé hãy đọc"))
      .mockResolvedValueOnce(makeAttempt("CORRECT", "một"));

    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={onSelectWord}
        word={wordItem}
        words={[wordItem, nextWordItem]}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
    );
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(3),
    );
    expect(screen.getByText("Nghe chưa rõ")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(
      () =>
        expect(onSelectWord).toHaveBeenCalledWith("có", {
          autoStart: true,
        }),
      { timeout: 4000 },
    );
  }, 15_000);

  it("isolates PARENT_PRIVATE book difficult words to PRIVATE TTS cache scope (never shared CATALOG)", async () => {
    const user = userEvent.setup();
    const privateWord: DifficultWordDTO = {
      ...wordItem,
      normalized_word: "bướm",
      display_text: "bướm",
      sources: [
        {
          book_id: "99999999-9999-4999-8999-999999999999",
          visibility_scope: "PARENT_PRIVATE",
          is_private_book: true,
          page_id: "88888888-8888-4888-8888-888888888888",
          page_revision_id: "77777777-7777-4777-8777-777777777777",
          context_phrase: "con bướm vàng",
          last_seen_at: "2026-11-26T00:00:00Z",
        },
      ],
    };

    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={privateWord}
        words={[privateWord]}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Nghe phát âm mẫu/i }));
    await waitFor(() =>
      expect(speechPlayerMock.play).toHaveBeenCalledWith(
        "bướm",
        expect.objectContaining({
          wordSample: true,
          bookId: "99999999-9999-4999-8999-999999999999",
          isPrivateBook: true,
          cacheScope: "PRIVATE",
        }),
      ),
    );
    await user.click(screen.getByRole("button", { name: /Nghe đánh vần/i }));
    await waitFor(() =>
      expect(speechPlayerMock.play.mock.calls.length).toBeGreaterThan(1),
    );
    for (const [, opts] of speechPlayerMock.play.mock.calls.slice(1)) {
      expect(opts).toMatchObject({
        coaching: false,
        cacheScope: "PRIVATE",
        isPrivateBook: true,
        pageRevisionId: "77777777-7777-4777-8777-777777777777",
      });
    }
  });

  it("keeps a page without a book or visibility private during practice", async () => {
    const user = userEvent.setup();
    const item: DifficultWordDTO = {
      ...wordItem,
      sources: [
        {
          page_id: "88888888-8888-4888-8888-888888888888",
          page_revision_id: "77777777-7777-4777-8777-777777777777",
          context_phrase: "Bé cầm một bông hoa.",
          last_seen_at: "2026-11-26T00:00:00Z",
        },
      ],
    };
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn()}
        onSelectWord={vi.fn()}
        word={item}
        words={[item]}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Nghe phát âm mẫu/i }));
    await waitFor(() =>
      expect(speechPlayerMock.play).toHaveBeenCalledWith(
        "một",
        expect.objectContaining({ isPrivateBook: true, cacheScope: "PRIVATE" }),
      ),
    );
  });

  it("does not reopen a server-paused mic for a manual sample", async () => {
    const user = userEvent.setup();
    evaluatePracticeWordMock.mockResolvedValueOnce(
      makeAttempt("UNCERTAIN", "dừng luyện"),
    );
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await user.click(
      await screen.findByRole("button", { name: /Dừng ghi âm/ }),
    );
    expect(
      await screen.findByRole("button", { name: /Tiếp tục luyện/ }),
    ).toBeEnabled();
    await user.click(screen.getByRole("button", { name: /Nghe phát âm mẫu/ }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 450)));
    expect(speechRecorderMock.start).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole("button", { name: /Tiếp tục luyện/ }),
    ).toBeEnabled();
  });

  it("AUTO-DW-01: hands-free ladder (first miss -> waits -> 'đánh vần giúp con' -> partial syllable SPELLING_STEP_ONLY -> full word CORRECT -> auto-advances with autoStart=true)", async () => {
    class DwRecognition {
      static instances: DwRecognition[] = [];
      onresult: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      continuous = true;
      interimResults = true;
      lang = "vi-VN";
      constructor() {
        DwRecognition.instances.push(this);
      }
      start() {}
      stop() {
        this.onend?.();
      }
      abort() {}
      say(transcript: string, confidence = 0.95) {
        this.onresult?.({
          resultIndex: 0,
          results: [
            { isFinal: true, length: 1, 0: { transcript, confidence } },
          ],
        });
      }
    }
    const prevRec = Object.getOwnPropertyDescriptor(
      window,
      "SpeechRecognition",
    );
    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: DwRecognition,
    });
    try {
      const phraseWord: DifficultWordDTO = {
        ...wordItem,
        normalized_word: "có",
        display_text: "có",
        sources: [
          {
            book_id: "33333333-3333-4333-8333-333333333333",
            visibility_scope: "PUBLIC_CATALOG",
            is_private_book: false,
            page_id: "55555555-5555-4555-8555-555555555555",
            page_revision_id: "66666666-6666-4666-8666-666666666666",
            context_phrase: "Bé có một bông hoa.",
            last_seen_at: "2026-11-26T00:00:00Z",
          },
        ],
      };
      const secondWord: DifficultWordDTO = {
        ...wordItem,
        normalized_word: "ngập ngừng",
        display_text: "ngập ngừng",
      };
      const onSelectWord = vi.fn();

      // Turn 1: INCORRECT ("cò") -> switches to context phrase
      // Turn 4 (after phonics + SPELLING_STEP_ONLY): CORRECT ("có")
      evaluatePracticeWordMock
        .mockResolvedValueOnce({
          ...makeAttempt("INCORRECT", "cò"),
          normalized_word: "có",
          display_text: "có",
        })
        .mockResolvedValueOnce({
          ...makeAttempt("CORRECT", "có"),
          normalized_word: "có",
          display_text: "có",
          next_recommended_word: "ngập ngừng",
        });

      const user = userEvent.setup();
      render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={onSelectWord}
          word={phraseWord}
          words={[phraseWord, secondWord]}
        />,
      );

      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(1),
      );
      // Wait for the child before choosing the next level of support.
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
      expect(
        speechPlayerMock.play.mock.calls.map(([text]) => text).join(" "),
      ).not.toContain("có một bông");
      expect(screen.queryByTestId("practice-phrase-prompt")).toBeNull();
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
      );

      // Attempt 2: child asks "đánh vần giúp con" -> runs phonics steps & reopens mic
      DwRecognition.instances.at(-1)!.say("đánh vần giúp con");
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(3),
      );
      expect(speechPlayerMock.play).toHaveBeenCalledWith(
        expect.stringContaining("Đến lượt con"),
        expect.any(Object),
      );

      // Attempt 3: child says partial syllable ("cờ o") -> SPELLING_STEP_ONLY (must NOT evaluate or advance!)
      const evalCallsBeforePartial = evaluatePracticeWordMock.mock.calls.length;
      DwRecognition.instances.at(-1)!.say("cờ o");
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(4),
      );
      expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(
        evalCallsBeforePartial,
      );
      expect(speechPlayerMock.play.mock.calls.at(-1)?.[0]).toMatch(
        /đọc trọn tiếng/i,
      );
      expect(speechPlayerMock.play.mock.calls.at(-1)?.[0]).not.toMatch(/“có”/i);
      expect(onSelectWord).not.toHaveBeenCalled();
      DwRecognition.instances.at(-1)!.say("cờ o");
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
      expect(
        await screen.findByRole("button", { name: /Tiếp tục thử/ }),
      ).toBeEnabled();
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(4);
      expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(
        evalCallsBeforePartial,
      );
      expect(
        speechPlayerMock.play.mock.calls.filter(([s]) =>
          s.includes("đọc trọn tiếng"),
        ),
      ).toHaveLength(1);
      await user.click(screen.getByRole("button", { name: /Tiếp tục thử/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(5),
      );

      // Attempt 4: child says full word "có" -> CORRECT_AFTER_SPELLING -> auto-advances with autoStart=true
      DwRecognition.instances.at(-1)!.say("có");
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
      await waitFor(
        () =>
          expect(onSelectWord).toHaveBeenCalledWith("ngập ngừng", {
            autoStart: true,
          }),
        { timeout: 4000 },
      );
      expect(evaluatePracticeWordMock.mock.calls[0][1].assisted).not.toBe(true);
      expect(evaluatePracticeWordMock.mock.calls.at(-1)?.[1]).toMatchObject({
        assisted: true,
      });
      expect(screen.getByTestId("word-mastery-outcome")).toHaveAttribute(
        "data-mastery-outcome",
        "CORRECT_AFTER_SPELLING",
      );
    } finally {
      if (prevRec) Object.defineProperty(window, "SpeechRecognition", prevRec);
      else Reflect.deleteProperty(window, "SpeechRecognition");
    }
  }, 15_000);

  it("AUTO-DW-02: max attempts waits for explicit next, voice 'từ tiếp theo'/'dừng luyện' work, and offline evaluate retries idempotently with same request_id", async () => {
    class DwRecognition {
      static instances: DwRecognition[] = [];
      onresult: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      continuous = true;
      interimResults = true;
      lang = "vi-VN";
      constructor() {
        DwRecognition.instances.push(this);
      }
      start() {}
      stop() {
        this.onend?.();
      }
      abort() {}
      say(transcript: string, confidence = 0.95) {
        this.onresult?.({
          resultIndex: 0,
          results: [
            { isFinal: true, length: 1, 0: { transcript, confidence } },
          ],
        });
      }
    }
    const prevRec = Object.getOwnPropertyDescriptor(
      window,
      "SpeechRecognition",
    );
    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: DwRecognition,
    });
    try {
      const onSelectWord = vi.fn();
      const user = userEvent.setup();

      // 1) Offline failure -> idempotent retry keeps exact same request_id
      evaluatePracticeWordMock
        .mockRejectedValueOnce(new Error("Network offline"))
        .mockResolvedValueOnce(makeAttempt("CORRECT", "một"));

      const { unmount } = render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={onSelectWord}
          word={wordItem}
          words={[wordItem, nextWordItem]}
        />,
      );

      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(1),
      );
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));

      const retrySaveBtn = await screen.findByRole("button", {
        name: /Lưu lại kết quả/,
      });
      const firstRequestId =
        evaluatePracticeWordMock.mock.calls[0][1].request_id;
      await user.click(retrySaveBtn);
      await waitFor(() =>
        expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(2),
      );
      expect(evaluatePracticeWordMock.mock.calls[1][1].request_id).toBe(
        firstRequestId,
      );
      unmount();

      // 2) Voice "dừng luyện" -> PAUSED, then "từ tiếp theo" -> auto-advances
      const { unmount: unmountPause } = render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={onSelectWord}
          word={wordItem}
          words={[wordItem, nextWordItem]}
        />,
      );
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
      );
      DwRecognition.instances.at(-1)!.say("dừng luyện");
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
      expect(
        await screen.findByRole("button", { name: /Tiếp tục luyện/ }),
      ).toBeInTheDocument();
      await user.click(
        screen.getByRole("button", { name: "Nghe phát âm mẫu" }),
      );
      await act(async () => new Promise((resolve) => setTimeout(resolve, 450)));
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
      expect(
        screen.getByRole("button", { name: /Tiếp tục luyện/ }),
      ).toBeEnabled();
      await user.click(screen.getByRole("button", { name: /Tiếp tục luyện/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(3),
      );
      onSelectWord.mockClear();
      DwRecognition.instances.at(-1)!.say("từ tiếp theo");
      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
      expect(onSelectWord).toHaveBeenCalledWith("có", { autoStart: true });
      unmountPause();

      let attempt = 0;
      evaluatePracticeWordMock.mockImplementation(async () => ({
        ...makeAttempt("INCORRECT", "ghế"),
        attempt_id: "try-" + ++attempt,
      }));
      onSelectWord.mockClear();
      render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={onSelectWord}
          word={wordItem}
          words={[wordItem, nextWordItem]}
        />,
      );
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      for (let i = 1; i <= 3; i += 1) {
        await waitFor(() =>
          expect(speechRecorderMock.start).toHaveBeenCalledTimes(3 + i),
        );
        await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
      }
      const next = await screen.findByRole("button", {
        name: /Sang từ tiếp theo/,
      });
      expect(onSelectWord).not.toHaveBeenCalled();
      expect(
        speechPlayerMock.play.mock.calls.map(([text]) => text).join(" "),
      ).not.toContain("từ này mình luyện thêm sau");
      await user.click(next);
      expect(onSelectWord).toHaveBeenCalledWith("có", { autoStart: true });
    } finally {
      if (prevRec) Object.defineProperty(window, "SpeechRecognition", prevRec);
      else Reflect.deleteProperty(window, "SpeechRecognition");
    }
  }, 20_000);

  it.each([
    ["LOCAL_VOICE_UNAVAILABLE", 4_000, true],
    ["LOCAL_VOICE_UNCONFIGURED", 30_000, true],
    ["LOCAL_STT_UNAVAILABLE", 30_000, false],
  ] as const)(
    "keeps Pause available while loading the recognizer for %s",
    async (errorCode, expectedInitMs, ready) => {
      setVoicePolicyPreferences({
        providerMode: "local_only",
        allowGoogleSttFallback: false,
      });
      const ttsOnly = errorCode === "LOCAL_STT_UNAVAILABLE";
      setCachedVoiceEngineHealth({
        default_mode: "local_only",
        default_voice_id: "local_north_truc_ly",
        local: {
          available: ttsOnly,
          stt_ready: false,
          tts_ready: ttsOnly,
          configured: errorCode !== "LOCAL_VOICE_UNCONFIGURED",
          error_code: errorCode,
        },
        google: {
          stt_configured: false,
          tts_configured: false,
          stt_cooldown: false,
          tts_cooldown: false,
        },
      });
      vi.spyOn(browserWasmStt, "detectBrowserWasmSttSupport").mockReturnValue({
        supported: true,
        worker: true,
        wasm: true,
        simd: true,
        indexedDb: true,
        subtleCrypto: true,
        isSecureContext: true,
        reason: null,
      });

      let capturedSignal: AbortSignal | undefined;
      let capturedOpts:
        | { initTimeoutMs?: number; timeoutMs?: number; signal?: AbortSignal }
        | undefined;
      let resolveWasm:
        | ((val: { readonly text: string; readonly decodeMs: number }) => void)
        | undefined;

      const fakeWasmClient = {
        isReady: () => ready,
        subscribeProgress: () => () => {},
        init: vi.fn(async () => {}),
        transcribeSamples: vi.fn(),
        transcribeBlob: vi.fn(
          (
            _blob: Blob,
            opts?: {
              initTimeoutMs?: number;
              timeoutMs?: number;
              signal?: AbortSignal;
            },
          ) => {
            capturedOpts = opts;
            capturedSignal = opts?.signal;
            return new Promise<{
              readonly text: string;
              readonly decodeMs: number;
            }>((resolve, reject) => {
              resolveWasm = resolve;
              opts?.signal?.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            });
          },
        ),
      };
      vi.spyOn(browserWasmStt, "getBrowserWasmSttClient").mockReturnValue(
        fakeWasmClient as unknown as browserWasmStt.BrowserWasmSttClient,
      );

      const user = userEvent.setup();
      render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={vi.fn(async () => {})}
          onSelectWord={vi.fn()}
          word={wordItem}
          words={[wordItem]}
        />,
      );

      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(1),
      );

      await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));

      // Immediately transitions to EVALUATING while WASM is still decoding
      expect(await screen.findByText("Đang kiểm tra")).toBeInTheDocument();
      const progress = screen.getByTestId("practice-evaluating-progress");
      expect(progress).toHaveAttribute("role", "progressbar");
      expect(progress).not.toHaveAttribute("aria-valuenow");
      expect(progress).not.toHaveTextContent(/\d+%/);
      await waitFor(() =>
        expect(fakeWasmClient.transcribeBlob).toHaveBeenCalledTimes(1),
      );
      expect(capturedOpts?.initTimeoutMs).toBe(expectedInitMs);
      expect(screen.getByText(/bé chưa cần đọc lại/i)).toBeVisible();
      expect(capturedOpts?.timeoutMs).toBe(8_000);
      expect(capturedSignal?.aborted).toBe(false);
      expect(evaluatePracticeWordMock).not.toHaveBeenCalled();

      // Pause aborts the WASM AbortSignal and exits EVALUATING cleanly
      await user.click(screen.getByRole("button", { name: /Tạm dừng/ }));
      expect(capturedSignal?.aborted).toBe(true);
      expect(
        await screen.findByRole("button", { name: /Tiếp tục luyện/ }),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("practice-evaluating-progress"),
      ).not.toBeInTheDocument();

      // Late WASM resolution must never trigger backend evaluation
      resolveWasm?.({ text: "một", decodeMs: 50 });
      await Promise.resolve();
      expect(evaluatePracticeWordMock).not.toHaveBeenCalled();

      // Resuming works cleanly (stopCaptureLockRef and evaluationRef were reset)
      await user.click(screen.getByRole("button", { name: /Tiếp tục luyện/ }));
      await waitFor(() =>
        expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
      );
    },
  );

  function prepareDeviceRecognition(unconfigured = false) {
    setVoicePolicyPreferences({
      providerMode: "local_only",
      allowGoogleSttFallback: false,
    });
    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: {
        available: false,
        stt_ready: false,
        tts_ready: false,
        error_code: unconfigured
          ? "LOCAL_VOICE_UNCONFIGURED"
          : "LOCAL_VOICE_UNAVAILABLE",
      },
      google: {
        stt_configured: true,
        tts_configured: true,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    });
    vi.spyOn(browserWasmStt, "detectBrowserWasmSttSupport").mockReturnValue({
      supported: true,
      worker: true,
      wasm: true,
      simd: true,
      indexedDb: true,
      subtleCrypto: true,
      isSecureContext: true,
      reason: null,
    });

    const pcm16k = new Float32Array(3200).fill(0.05);
    const wavWithPcm = Object.assign(
      new Blob(["wav-16k"], { type: "audio/wav" }),
      {
        pcm16k,
      },
    );
    vi.spyOn(shortWordAudio, "prepareShortWordAudio").mockResolvedValue(
      wavWithPcm as never,
    );
  }

  it.each([false, true])(
    "does not upload or grade missing speech and stops after one retry (cloud allowed: %s)",
    async (cloud) => {
      prepareDeviceRecognition();
      setVoicePolicyPreferences({
        providerMode: cloud ? "local_with_google_fallback" : "local_only",
        allowGoogleSttFallback: cloud,
      });
      const transcribeSamples = vi
        .fn()
        .mockResolvedValue(
          cloud
            ? { text: "", decodeMs: 0, noSpeech: true }
            : { text: "  ", decodeMs: 8 },
        );
      vi.spyOn(browserWasmStt, "getBrowserWasmSttClient").mockReturnValue({
        isReady: () => true,
        transcribeSamples,
      } as unknown as browserWasmStt.BrowserWasmSttClient);
      const saved = vi.fn(async () => {});
      const user = userEvent.setup();
      render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={saved}
          onSelectWord={vi.fn()}
          word={wordItem}
          words={[wordItem]}
        />,
      );
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      for (const attempt of [1, 2]) {
        await waitFor(() =>
          expect(speechRecorderMock.start).toHaveBeenCalledTimes(attempt),
        );
        await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
        await waitFor(() =>
          expect(transcribeSamples).toHaveBeenCalledTimes(attempt),
        );
        expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
        expect(saved).not.toHaveBeenCalled();
      }
      expect(
        await screen.findByRole("button", { name: /Tiếp tục thử/ }),
      ).toBeInTheDocument();
      expect(screen.getAllByText(/Nghe chưa rõ/)).toHaveLength(1);
      const retry = screen.getByRole("button", { name: /Tiếp tục thử/ });
      const spelling = screen.getByRole("button", { name: /^Nghe đánh vần$/ });
      expect(
        retry.compareDocumentPosition(spelling) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2);
      expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
        retainStream: false,
      });
    },
  );

  it.each(["gửi vào", "suối", ""])(
    "does not grade an unstable single-word decode when a second pass hears '%s'",
    async (second) => {
      prepareDeviceRecognition(true);
      const transcribeSamples = vi
        .fn()
        .mockResolvedValueOnce({ text: "dưới", decodeMs: 90 })
        .mockResolvedValueOnce({ text: second, decodeMs: 76 });
      vi.spyOn(browserWasmStt, "getBrowserWasmSttClient").mockReturnValue({
        isReady: () => true,
        transcribeSamples,
      } as unknown as browserWasmStt.BrowserWasmSttClient);
      const item = {
        ...wordItem,
        normalized_word: "suối",
        display_text: "suối",
      };
      const saved = vi.fn(async () => {});
      const user = userEvent.setup();
      render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={saved}
          onSelectWord={vi.fn()}
          word={item}
          words={[item]}
        />,
      );
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await user.click(
        await screen.findByRole("button", { name: /Dừng ghi âm/ }),
      );
      await waitFor(() => expect(transcribeSamples).toHaveBeenCalledTimes(2));
      expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
      expect(saved).not.toHaveBeenCalled();
      expect(transcribeSamples.mock.calls[1][0].length).toBe(3200 + 2 * 1920);
      expect(transcribeSamples.mock.calls[1][0].slice(1920, 5120)).toEqual(
        transcribeSamples.mock.calls[0][0],
      );
      expect(screen.getByText(/Nghe chưa rõ/)).toBeVisible();
    },
  );

  it.each([true, false])(
    "keeps a failed device decode private when the host has no STT, then grades only the successful retry (unconfigured: %s)",
    async (unconfigured) => {
      prepareDeviceRecognition(unconfigured);
      const transcribeSamples = vi
        .fn()
        .mockRejectedValueOnce(new Error("WASM STT request timed out"))
        .mockResolvedValueOnce({ text: "một", decodeMs: 15 });
      vi.spyOn(browserWasmStt, "getBrowserWasmSttClient").mockReturnValue({
        isReady: () => true,
        transcribeSamples,
      } as unknown as browserWasmStt.BrowserWasmSttClient);
      evaluatePracticeWordMock.mockResolvedValue(makeAttempt("CORRECT", "một"));
      const saved = vi.fn(async () => {});
      const user = userEvent.setup();
      render(
        <DifficultWordPracticePanel
          child={childFixture}
          onClose={vi.fn()}
          onProgressSaved={saved}
          onSelectWord={vi.fn()}
          word={wordItem}
          words={[wordItem]}
        />,
      );
      await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
      await user.click(
        await screen.findByRole("button", { name: /Dừng ghi âm/ }),
      );
      await waitFor(() => expect(transcribeSamples).toHaveBeenCalledTimes(1));
      expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
      expect(saved).not.toHaveBeenCalled();
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1);
      expect(speechRecorderMock.cancel).toHaveBeenCalledWith({
        retainStream: false,
      });
      expect(
        await screen.findByText(/Lượt này chưa tính điểm.*Tiếp tục thử/),
      ).toBeVisible();
      expect(screen.queryByText(/Dịch vụ nghe đọc đang tạm dừng/)).toBeNull();
      await user.click(screen.getByRole("button", { name: /Tiếp tục thử/ }));
      await user.click(
        await screen.findByRole("button", { name: /Dừng ghi âm/ }),
      );
      await waitFor(() =>
        expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(1),
      );
      expect(transcribeSamples).toHaveBeenCalledTimes(2);
      expect(evaluatePracticeWordMock.mock.calls[0][1]).toMatchObject({
        browser_transcript: "một",
        audio_quality_status: "BROWSER_WASM_VERIFIED",
        audio: undefined,
      });
      expect(screen.queryByText(/Lượt này chưa tính điểm/)).toBeNull();
    },
  );

  it("omits WAV upload and sends BROWSER_WASM_VERIFIED on WASM match/mismatch under local_only, and skips cold WASM when cloud fallback is enabled", async () => {
    prepareDeviceRecognition();

    let wasmReady = true;
    const transcribeSamples = vi
      .fn()
      .mockResolvedValueOnce({ text: "mốt", decodeMs: 18 })
      .mockResolvedValueOnce({ text: "một", decodeMs: 15 });
    const transcribeBlob = vi.fn();
    vi.spyOn(browserWasmStt, "getBrowserWasmSttClient").mockReturnValue({
      isReady: () => wasmReady,
      transcribeSamples,
      transcribeBlob,
    } as unknown as browserWasmStt.BrowserWasmSttClient);

    evaluatePracticeWordMock
      .mockResolvedValueOnce(makeAttempt("INCORRECT", "mốt"))
      .mockResolvedValueOnce(makeAttempt("CORRECT", "một"));

    const user = userEvent.setup();
    const { unmount } = render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1),
    );

    // Turn 1: WASM mismatch ("mốt") under local_only -> omits audio, uses transcribeSamples & BROWSER_WASM_VERIFIED
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(1),
    );
    expect(transcribeSamples).toHaveBeenCalledTimes(1);
    expect(transcribeBlob).not.toHaveBeenCalled();
    expect(evaluatePracticeWordMock.mock.calls[0][1]).toMatchObject({
      audio: undefined,
      audio_quality_status: "BROWSER_WASM_VERIFIED",
      browser_transcript: "mốt",
      browser_confidence: undefined,
      includeNextRecommended: false,
    });

    // An exact transcript is not a calibrated probability. Keep self-playback local.
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
    );
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(2),
    );
    expect(evaluatePracticeWordMock.mock.calls[1][1]).toMatchObject({
      audio: undefined,
      audio_quality_status: "BROWSER_WASM_VERIFIED",
      browser_transcript: "một",
      browser_confidence: undefined,
      includeNextRecommended: false,
    });
    expect(
      screen.getByRole("button", { name: /Nghe lại giọng bé/ }),
    ).toBeInTheDocument();
    unmount();

    // Scenario 2: Cloud fallback enabled + cold WASM (isReady=false) -> skips cold WASM and uploads audio directly
    wasmReady = false;
    transcribeSamples.mockClear();
    transcribeBlob.mockClear();
    evaluatePracticeWordMock
      .mockReset()
      .mockResolvedValueOnce(makeAttempt("CORRECT", "một"));
    setVoicePolicyPreferences({
      providerMode: "local_with_google_fallback",
      allowGoogleSttFallback: true,
    });

    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(3),
    );
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(1),
    );
    expect(transcribeSamples).not.toHaveBeenCalled();
    expect(transcribeBlob).not.toHaveBeenCalled();
    expect(evaluatePracticeWordMock.mock.calls[0][1].audio).toBeInstanceOf(
      Blob,
    );
    expect(evaluatePracticeWordMock.mock.calls[0][1].audio_quality_status).toBe(
      "SPEECH_DETECTED",
    );
    expect(
      evaluatePracticeWordMock.mock.calls[0][1].includeNextRecommended,
    ).toBe(false);
  }, 15_000);

  async function startNativePractice() {
    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: {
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
    const messageListeners = new Set<(ev: { data: string }) => void>();
    let activeSttRequestId: string | null = null;
    const emitNative = (payload: Record<string, unknown>) => {
      const data = JSON.stringify(payload);
      for (const listener of [...messageListeners]) {
        listener({ data });
      }
    };
    const nativePort = {
      addEventListener: (type: string, fn: (ev: { data: string }) => void) => {
        if (type === "message") messageListeners.add(fn);
      },
      removeEventListener: (
        type: string,
        fn: (ev: { data: string }) => void,
      ) => {
        if (type === "message") messageListeners.delete(fn);
      },
      postMessage: (raw: string) => {
        const msg = JSON.parse(raw) as { action?: string; requestId?: string };
        if (msg.action === "getCapabilities" && msg.requestId) {
          queueMicrotask(() =>
            emitNative({
              type: "capabilities",
              requestId: msg.requestId,
              ttsAvailable: true,
              viVoicesCount: 1,
              sttAvailable: true,
              onDeviceSttAvailable: true,
              platform: "android-webview",
            }),
          );
        } else if (msg.action === "startStt" && msg.requestId) {
          activeSttRequestId = msg.requestId;
          queueMicrotask(() =>
            emitNative({ type: "stt_ready", requestId: msg.requestId }),
          );
        } else if (
          (msg.action === "stopStt" || msg.action === "cancelStt") &&
          msg.requestId
        ) {
          const rid = activeSttRequestId ?? msg.requestId;
          queueMicrotask(() => emitNative({ type: "stt_end", requestId: rid }));
        }
      },
    };
    vi.stubGlobal("ViReadNativeSpeech", nativePort);

    evaluatePracticeWordMock.mockResolvedValueOnce(
      makeAttempt("INCORRECT", "mốt"),
    );

    const user = userEvent.setup();
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onClose={vi.fn()}
        onProgressSaved={vi.fn(async () => {})}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await screen.findByRole("button", { name: /Dừng ghi âm/ });
    await waitFor(() => expect(activeSttRequestId).not.toBeNull());
    expect(speechRecorderMock.start).not.toHaveBeenCalled();
    return { user, emitNative, currentRequest: () => activeSttRequestId };
  }

  it("does not grade Android returning the spoken sample with no independent onset after a replay", async () => {
    const { user, emitNative, currentRequest } = await startNativePractice();
    const original = currentRequest();
    act(() =>
      emitNative({
        type: "stt_final",
        requestId: original,
        transcript: "nghe lại",
      }),
    );
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(speechPlayerMock.play).toHaveBeenCalledWith(
        "một",
        expect.objectContaining({ wordSample: true }),
      ),
    );
    await waitFor(() => expect(currentRequest()).not.toBe(original));
    expect(currentRequest()).not.toBeNull();
    const received = performance.now() + 480;
    vi.spyOn(performance, "now").mockReturnValue(received);
    act(() =>
      emitNative({
        type: "stt_final",
        requestId: currentRequest(),
        transcript: "một",
      }),
    );
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    expect(evaluatePracticeWordMock).not.toHaveBeenCalled();
  });

  it("omits fabricated silent WAV and sends ANDROID_NATIVE_STT on Android native speech", async () => {
    const { user, emitNative, currentRequest } = await startNativePractice();
    const activeSttRequestId = currentRequest();
    act(() => {
      emitNative({
        type: "stt_final",
        requestId: activeSttRequestId,
        transcript: "mốt",
        alternatives: ["mốt"],
        onsetAt: performance.now() + 500,
      });
    });

    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(1),
    );
    expect(evaluatePracticeWordMock.mock.calls[0][1]).toMatchObject({
      audio: undefined,
      audio_quality_status: "ANDROID_NATIVE_STT",
      browser_transcript: "mốt",
      browser_confidence: undefined,
      includeNextRecommended: false,
    });
  }, 15_000);

  it("sends includeNextRecommended=false, skips redundant onProgressSaved on failed attempts, and updates history locally", async () => {
    const onProgressSaved = vi.fn(async () => {});
    const onAttemptCompleted = vi.fn();
    const completedAttempt: DifficultWordPracticeAttemptDTO = {
      ...makeAttempt("CORRECT", "một"),
      attempt_id: "55555555-5555-4555-8555-555555555555",
      attempt_number: 2,
      word_progress: {
        ...makeAttempt("CORRECT", "một").word_progress,
        practice_status: "COMPLETED",
        practice_attempts_count: 2,
        consecutive_correct_count: 2,
      },
    };
    evaluatePracticeWordMock
      .mockResolvedValueOnce(makeAttempt("INCORRECT", "mốt"))
      .mockResolvedValueOnce(completedAttempt);

    const user = userEvent.setup();
    render(
      <DifficultWordPracticePanel
        child={childFixture}
        onAttemptCompleted={onAttemptCompleted}
        onClose={vi.fn()}
        onProgressSaved={onProgressSaved}
        onSelectWord={vi.fn()}
        word={wordItem}
        words={[wordItem]}
      />,
    );

    await waitFor(() =>
      expect(getPracticeHistoryMock).toHaveBeenCalledTimes(1),
    );

    await user.click(screen.getByRole("button", { name: /Bắt đầu luyện/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(1),
    );

    // Turn 1: INCORRECT -> updates local state/history without calling onProgressSaved or refetching history
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() =>
      expect(speechRecorderMock.start).toHaveBeenCalledTimes(2),
    );
    expect(
      evaluatePracticeWordMock.mock.calls[0][1].includeNextRecommended,
    ).toBe(false);
    expect(onAttemptCompleted).toHaveBeenCalledTimes(1);
    expect(onProgressSaved).not.toHaveBeenCalled();
    expect(getPracticeHistoryMock).toHaveBeenCalledTimes(1);
    expect(
      screen.getByText(/Lịch sử luyện từ này \(1 lượt\)/),
    ).toBeInTheDocument();

    // Turn 2: COMPLETED -> triggers onProgressSaved once while still updating history locally
    await user.click(screen.getByRole("button", { name: /Dừng ghi âm/ }));
    await waitFor(() => expect(onProgressSaved).toHaveBeenCalledTimes(1));
    expect(
      evaluatePracticeWordMock.mock.calls[1][1].includeNextRecommended,
    ).toBe(false);
    expect(onAttemptCompleted).toHaveBeenCalledTimes(2);
    expect(getPracticeHistoryMock).toHaveBeenCalledTimes(1);
    expect(
      screen.getByText(/Lịch sử luyện từ này \(2 lượt\)/),
    ).toBeInTheDocument();
  }, 15_000);
});
