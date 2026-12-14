import { createSpeechService } from "@/lib/api/speech-service";
import { scoreLine } from "@/lib/karaoke/singing-score";
import { BrowserTranscriptCollector } from "@/lib/reading/browser-transcript-collector";
import { resolveLocalFirstSpeechRecognitionConstructor } from "@/lib/reading/local-segment-speech-recognition";
import { classifyPracticePhraseTranscript } from "@/lib/reading/retry-word-recognition";
import { tokenizeVietnameseText } from "@/lib/reading/vietnamese-text";

export type TrainVoiceResult =
  "matched" | "retry" | "unavailable" | "cancelled";

/** Require the actual Vietnamese words. A microphone permission grant is not a reading. */
function matchesReading(target: string, transcript: string) {
  const words = tokenizeVietnameseText(target);
  if (!words.length || !transcript) return false;
  // Cụm ngắn cần khớp theo bộ chấm từ. Với câu dài, dùng thang điểm lời karaoke và kiểm tra bé
  // đã đọc tới cuối câu.
  if (words.length <= 4) {
    return classifyPracticePhraseTranscript(target, transcript) === "CORRECT";
  }
  // Use the same in-order, accent-sensitive word comparison as karaoke.
  const line = scoreLine(
    0,
    { id: "train", text: target, start_ms: null, end_ms: null },
    transcript,
  );
  return (
    line.accuracy >= 75 &&
    line.wordMatches.slice(-2).some((word) => word.matched)
  );
}

export function listenToTrainReading(
  target: string,
  signal: AbortSignal,
  registerStop: (stop: () => void) => void,
): Promise<TrainVoiceResult> {
  if (signal.aborted) return Promise.resolve("cancelled");
  const Recognition = resolveLocalFirstSpeechRecognitionConstructor(
    window as unknown as Parameters<
      typeof resolveLocalFirstSpeechRecognitionConstructor
    >[0],
    createSpeechService(),
  );
  if (!Recognition) return Promise.resolve("unavailable");
  return new Promise((resolve) => {
    const recognizer = new Recognition();
    const collector = new BrowserTranscriptCollector();
    let settled = false;
    let stopping = false;
    let timer: ReturnType<typeof setTimeout>;
    const cancel = () => finish("cancelled");
    const finish = (result: TrainVoiceResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      recognizer.onresult = recognizer.onerror = recognizer.onend = null;
      try {
        if (recognizer.abort) recognizer.abort();
        else recognizer.stop();
      } catch {
        // Some engines already close on permission errors or natural end.
      }
      resolve(result);
    };
    const stop = () => {
      if (settled || stopping) return;
      stopping = true;
      clearTimeout(timer);
      // Flush final words, but never leave the microphone button stuck.
      timer = setTimeout(() => finish("retry"), 3000);
      try {
        recognizer.stop();
      } catch {
        finish("retry");
      }
    };
    signal.addEventListener("abort", cancel, { once: true });
    recognizer.lang = "vi-VN";
    recognizer.continuous = true;
    recognizer.interimResults = false;
    recognizer.maxAlternatives = 1;
    recognizer.onresult = (event) => {
      collector.addResults(event);
      if (matchesReading(target, collector.getTranscript())) finish("matched");
    };
    recognizer.onerror = ({ error }) =>
      finish(error === "no-speech" ? "retry" : "unavailable");
    recognizer.onend = () => finish("retry");
    registerStop(stop);
    timer = setTimeout(
      stop,
      tokenizeVietnameseText(target).length <= 4 ? 8500 : 60000,
    );
    try {
      recognizer.start();
    } catch {
      finish("unavailable");
    }
  });
}
