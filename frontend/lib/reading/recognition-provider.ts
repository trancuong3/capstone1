import { createSpeechService, type SpeechService } from "@/lib/api/speech-service";
import {
  browserSingingProvider,
  isLocalSegmentCaptureSupported,
  type SingingRecognitionProvider,
  type SingingRecognizer,
} from "@/lib/karaoke/recognition-provider";
import {
  isInjectedTestSpeechRecognition,
  LocalSegmentSpeechRecognition,
  resolveLocalFirstSpeechRecognitionConstructor,
  type LocalSegmentContextSnapshot,
  type SegmentSpeechRecognitionLike,
} from "@/lib/reading/local-segment-speech-recognition";

export {
  browserSingingProvider,
  isLocalSegmentCaptureSupported,
  resolveLocalFirstSpeechRecognitionConstructor,
  type SingingRecognitionProvider,
  type SingingRecognizer,
};

export function createReadingSpeechRecognition(
  speechService: SpeechService = createSpeechService(),
  getContext?: () => LocalSegmentContextSnapshot,
): SegmentSpeechRecognitionLike | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: new () => SegmentSpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SegmentSpeechRecognitionLike;
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const candidate: unknown = win.SpeechRecognition || win.webkitSpeechRecognition;
  if (isInjectedTestSpeechRecognition(candidate)) {
    return new candidate();
  }
  if (isLocalSegmentCaptureSupported()) {
    return new LocalSegmentSpeechRecognition(speechService, getContext);
  }
  if (typeof candidate === "function") {
    return new (candidate as new () => SegmentSpeechRecognitionLike)();
  }
  return null;
}
