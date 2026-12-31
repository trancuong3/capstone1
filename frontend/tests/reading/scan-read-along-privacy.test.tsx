import { act, renderHook } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import { useScanReadAlong } from "@/hooks/use-scan-read-along";
import type { SpeechRecorder } from "@/hooks/use-speech-recorder";
import type { SpeechService } from "@/lib/api/speech-service";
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
  it.each(["local", "later-opt-in", "authorized"] as const)(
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
      const { result, unmount } = renderHook(() =>
        useScanReadAlong(words, rec, service, stop),
      );
      await act(() => result.current.start());
      await act(() => result.current.pause());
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
