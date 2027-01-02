import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, it, expect, vi } from "vitest";
import { getBrowserWasmSttClient } from "@/lib/reading/browser-wasm-stt";
import { mockReadyDeviceTranscription } from "@/test/fixtures/on-device-transcription";
import { installSyntheticSpeechInput } from "@/test/fixtures/synthetic-speech-input";
import { useScanReadAlong } from "@/hooks/use-scan-read-along";
import type { SpeechRecorder } from "@/hooks/use-speech-recorder";
import type { SpeechService } from "@/lib/api/speech-service";
import { tryTranscribeWithWarmWasm } from "@/lib/reading/voice-preloader";
import { keepRecordingOnDevice } from "@/lib/reading/device-stt-policy";
import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
import type { ReadingPageWordDTO } from "@/types/reading";

vi.mock("@/hooks/use-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@/lib/reading/voice-preloader", () => ({
  preloadReadingVoiceEngines: vi.fn(async () => undefined),
  tryTranscribeWithWarmWasm: vi.fn(async () => ({ handled: false, text: "" })),
}));

describe("device-only paper read-along", () => {
  it.each(["local", "later-opt-in", "authorized", "unreadable"] as const)(
    "holds the current word on an unavailable decoder (%s)",
    async (mode) => {
      if (mode !== "local") allowFixtureSpeechUpload();
      const sample = new Blob(["synthetic"], { type: "audio/webm" });
      if (mode === "later-opt-in") keepRecordingOnDevice(sample);
      const words = [
        {
          word_id: "word-0",
          word_index: 0,
          text: "giấy",
          bbox: [0, 0, 20, 20],
          line_index: 0,
        },
      ] satisfies ReadingPageWordDTO[];
      const rec = {
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => sample),
        cancel: vi.fn(),
        getStream: () => null,
        getQuality: () => undefined,
      } as unknown as SpeechRecorder;
      const service = {
        transcribe: vi.fn().mockResolvedValue({ text: "", words: null }),
      } as unknown as SpeechService;
      const stop = vi.fn();
      const playback =
        mode === "unreadable"
          ? { matchesRecentRecording: vi.fn(async () => null) }
          : undefined;
      vi.mocked(tryTranscribeWithWarmWasm).mockClear();
      const { result, unmount } = renderHook(() =>
        useScanReadAlong(words, rec, service, stop, playback),
      );
      await act(() => result.current.start());
      await act(() => result.current.pause());
      if (playback) {
        expect(playback.matchesRecentRecording).toHaveBeenCalledWith(sample);
        expect(tryTranscribeWithWarmWasm).not.toHaveBeenCalled();
      }
      expect(service.transcribe).toHaveBeenCalledTimes(
        mode === "authorized" ? 1 : 0,
      );
      expect(result.current.snapshot.currentWordId).toBe("word-0");
      expect(result.current.micNotice?.tone).toBe("info");
      expect(result.current.busy).toBe(false);
      expect(result.current.isRecording).toBe(false);
      unmount();
    },
  );
});

describe("private scan capture with a delayed pause", () => {
  afterEach(() => {
    vi.mocked(tryTranscribeWithWarmWasm).mockReset();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it.each([
    "echo",
    "echo-ended",
    "silent",
    "error",
    "unintelligible",
    "clear",
    "recorder-only",
    "recorder-only-ended",
    "echo-and-clear",
  ] as const)(
    "honors a live decision after the sample expires (%s)",
    async (mode) => {
      vi.useFakeTimers();
      const { makeTrack, LocalStream, inputs, getUserMedia, feed } =
        installSyntheticSpeechInput();
      const words = [
        {
          word_id: "paper",
          word_index: 0,
          text: "giấy",
          bbox: [0, 0, 20, 20],
          line_index: 0,
        },
      ] satisfies ReadingPageWordDTO[];
      const audio = keepRecordingOnDevice(
        new Blob(["synthetic"], { type: "audio/webm" }),
      );
      const track = makeTrack();
      const rec = {
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => audio),
        cancel: vi.fn(),
        getStream: () => new LocalStream([track]),
        getQuality: () => undefined,
      } as unknown as SpeechRecorder;
      const service = { transcribe: vi.fn() } as unknown as SpeechService;
      const stop = vi.fn();
      mockReadyDeviceTranscription("giấy");
      const decoder = vi
        .spyOn(getBrowserWasmSttClient(), "transcribeSamples")
        .mockImplementation(async () => {
          if (mode === "error") throw new Error("offline-decode-failed");
          return {
            text: mode === "clear" || mode === "echo-and-clear" ? "giấy" : "",
            decodeMs: 12,
          };
        });
      const retry = vi
        .mocked(tryTranscribeWithWarmWasm)
        .mockClear()
        .mockResolvedValueOnce({ handled: true, text: "giấy" });
      let copy = mode.startsWith("echo");
      const playback = {
        matchesRecentPlayback: vi.fn(() => copy),
        matchesRecentRecording: vi.fn(async () => false),
      };
      const { result, unmount } = renderHook(() =>
        useScanReadAlong(words, rec, service, stop, playback),
      );
      await act(async () => {
        await result.current.start();
        await vi.advanceTimersByTimeAsync(5);
      });
      expect(inputs).toHaveLength(1);
      const input = inputs[0].onaudioprocess!;
      const voice = Float32Array.from(
        { length: 512 },
        (_, i) =>
          0.2 * Math.sin((i * Math.PI) / 13) +
          0.03 * Math.sin((i * Math.PI) / 9),
      );
      async function speak() {
        for (let n = 0; n < 18; n++) feed(input, voice);
        for (let n = 0; n < 26; n++) feed(input);
        await vi.advanceTimersByTimeAsync(850);
      }
      await act(async () => {
        if (mode === "silent") feed(input);
        else if (!mode.startsWith("recorder-only")) await speak();
        if (copy) expect(playback.matchesRecentPlayback).toHaveBeenCalled();
        // The reference expires. A fresh spoken segment must still be accepted.
        copy = false;
        if (mode === "echo-and-clear") await speak();
        if (mode.endsWith("-ended")) track.dispatchEvent(new Event("ended"));
        await vi.advanceTimersByTimeAsync(9000);
      });
      await act(async () => {
        const paused = result.current.pause();
        await vi.advanceTimersByTimeAsync(1800);
        await paused;
      });
      if (
        mode === "error" ||
        mode === "unintelligible" ||
        mode === "clear" ||
        mode === "echo-and-clear"
      )
        expect(decoder).toHaveBeenCalled();
      if (mode === "echo" || mode === "echo-ended")
        expect(decoder).not.toHaveBeenCalled();
      expect(retry).toHaveBeenCalledTimes(
        mode.startsWith("recorder-only") ? 1 : 0,
      );
      expect(service.transcribe).not.toHaveBeenCalled();
      expect(result.current.snapshot.currentWordId).toBe(
        mode.startsWith("recorder-only") ||
          mode === "clear" ||
          mode === "echo-and-clear"
          ? null
          : "paper",
      );
      if (
        !mode.startsWith("recorder-only") &&
        mode !== "clear" &&
        mode !== "echo-and-clear"
      )
        expect(result.current.micNotice?.tone).toBe("info");
      expect(result.current.isRecording).toBe(false);
      expect(result.current.busy).toBe(false);
      expect(getUserMedia).not.toHaveBeenCalled();
      expect(WebSocket).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      unmount();
    },
  );
});
