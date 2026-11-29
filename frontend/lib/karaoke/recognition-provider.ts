import { createSpeechService } from "@/lib/api/speech-service";
import type { BrowserRecognitionEventLike } from "@/lib/reading/browser-transcript-collector";
import {
  isInjectedTestSpeechRecognition,
  LocalSegmentSpeechRecognition,
} from "@/lib/reading/local-segment-speech-recognition";

export interface SingingRecognizer {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  readonly isLocalSegmentRecognition?: boolean;
  onstart: (() => void) | null;
  onspeechstart: (() => void) | null;
  onspeechend: (() => void) | null;
  onresult: ((event: BrowserRecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(track?: MediaStreamTrack): void;
  stop(): void;
  abort(): void;
}

function recognitionConstructor() {
  if (typeof window === "undefined") return null;
  const browser = window as Window & {
    SpeechRecognition?: new () => SingingRecognizer;
    webkitSpeechRecognition?: new () => SingingRecognizer;
  };
  return browser.SpeechRecognition ?? browser.webkitSpeechRecognition ?? null;
}

export function isLocalSegmentCaptureSupported(): boolean {
  if (typeof window === "undefined") return false;
  const win = window as Window & {
    SpeechRecognition?: unknown;
    webkitSpeechRecognition?: unknown;
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const explicitlyDisabled =
    Object.prototype.hasOwnProperty.call(win, "SpeechRecognition") &&
    win.SpeechRecognition === undefined &&
    Object.prototype.hasOwnProperty.call(win, "webkitSpeechRecognition") &&
    win.webkitSpeechRecognition === undefined;
  if (explicitlyDisabled) return false;

  const hasWebAudio =
    typeof win.AudioContext === "function" ||
    typeof win.webkitAudioContext === "function";
  const hasWorkletOrRecorder =
    typeof AudioWorkletNode === "function" ||
    typeof MediaRecorder === "function";
  const hasGetUserMedia =
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function";

  return hasWebAudio && hasWorkletOrRecorder && hasGetUserMedia;
}

export interface SingingRecognitionCreateOptions {
  readonly keyterms?: readonly string[];
}

export interface SingingRecognitionProvider {
  readonly id: string;
  supported(): boolean;
  create(options?: SingingRecognitionCreateOptions): SingingRecognizer | null;
}

export const browserSingingProvider: SingingRecognitionProvider = {
  id: "local-first-vi-VN",
  supported: () => {
    const Constructor = recognitionConstructor();
    if (isInjectedTestSpeechRecognition(Constructor)) return true;
    if (isLocalSegmentCaptureSupported()) return true;
    return Boolean(Constructor);
  },
  create: (options) => {
    const Constructor = recognitionConstructor();
    if (isInjectedTestSpeechRecognition(Constructor)) {
      const injected = new (Constructor as unknown as new () => SingingRecognizer)();
      injected.lang = "vi-VN";
      injected.continuous = true;
      injected.interimResults = true;
      injected.maxAlternatives = 1;
      return injected;
    }

    if (isLocalSegmentCaptureSupported()) {
      const keyterms = options?.keyterms;
      const localRec = new LocalSegmentSpeechRecognition(
        createSpeechService(),
        keyterms?.length ? () => ({ keyterms }) : undefined,
      );
      localRec.lang = "vi-VN";
      localRec.continuous = true;
      localRec.interimResults = true;
      localRec.maxAlternatives = 1;
      return localRec as unknown as SingingRecognizer;
    }

    if (!Constructor) return null;
    const recognition = new Constructor();
    recognition.lang = "vi-VN";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    return recognition;
  },
};
