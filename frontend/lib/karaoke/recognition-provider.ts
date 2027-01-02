import {
  createSpeechService,
  type SpeechService,
} from "@/lib/api/speech-service";
import type { BrowserRecognitionEventLike } from "@/lib/reading/browser-transcript-collector";
import { canSendSpeech } from "@/lib/reading/device-stt-policy";
import {
  detectBrowserWasmSttSupport,
  getBrowserWasmSttClient,
} from "@/lib/reading/browser-wasm-stt";
import {
  LocalSegmentSpeechRecognition,
  requiresDeviceSttPreparation,
  resolveLocalFirstSpeechRecognitionConstructor,
} from "@/lib/reading/local-segment-speech-recognition";
import {
  AndroidNativeSpeechRecognition,
  getCachedAndroidSpeechCapabilities,
  isAndroidNativeSpeechAvailable,
} from "@/lib/reading/native-speech-bridge";

export interface SingingRecognizer {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  readonly managesOwnMicrophone?: boolean;
  /** A cold recognizer must be ready before the permission probe or music. */
  prepare?(signal: AbortSignal): Promise<void> | undefined;
  /** Verify the audio path before playback, without submitting or grading samples. */
  primeTrack?(track: MediaStreamTrack, ready: () => void): Promise<boolean>;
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

type SingingRecognizerConstructor = new () => SingingRecognizer;

function canUseAndroidNativeSingingRecognizer(): boolean {
  if (!canSendSpeech() || !isAndroidNativeSpeechAvailable()) return false;
  const caps = getCachedAndroidSpeechCapabilities();
  return caps ? caps.sttAvailable : true;
}

class AndroidNativeSingingRecognizer implements SingingRecognizer {
  continuous = true;
  interimResults = true;
  lang = "vi-VN";
  maxAlternatives = 3;
  readonly managesOwnMicrophone = true;

  onstart: (() => void) | null = null;
  onspeechstart: (() => void) | null = null;
  onspeechend: (() => void) | null = null;
  onresult: ((event: BrowserRecognitionEventLike) => void) | null = null;
  onerror: ((event: { error?: string }) => void) | null = null;
  onend: (() => void) | null = null;

  private readonly inner = new AndroidNativeSpeechRecognition();
  private startedEmitted = false;
  private speechStarted = false;

  start(): void {
    this.startedEmitted = false;
    this.speechStarted = false;
    this.inner.lang = this.lang;
    this.inner.continuous = this.continuous;
    this.inner.interimResults = this.interimResults;
    this.inner.maxAlternatives = Math.max(1, this.maxAlternatives);

    const emitStart = () => {
      if (this.startedEmitted) return;
      this.startedEmitted = true;
      this.onstart?.();
    };

    this.inner.onready = () => {
      emitStart();
    };
    this.inner.ononset = () => {
      emitStart();
      if (!this.speechStarted) {
        this.speechStarted = true;
        this.onspeechstart?.();
      }
    };
    this.inner.onresult = (event) => {
      emitStart();
      if (!this.speechStarted) {
        this.speechStarted = true;
        this.onspeechstart?.();
      }
      this.onresult?.(event as unknown as BrowserRecognitionEventLike);
    };
    this.inner.onerror = (event) => {
      this.onerror?.({ error: event.error });
    };
    this.inner.onend = () => {
      if (this.speechStarted) {
        this.speechStarted = false;
        this.onspeechend?.();
      }
      this.onend?.();
    };
    this.inner.start();
  }

  stop(): void {
    this.inner.stop();
  }

  abort(): void {
    this.inner.abort();
  }
}

let cachedKaraokeSpeechService: SpeechService | null = null;
function getKaraokeSpeechService(): SpeechService {
  if (!cachedKaraokeSpeechService) {
    cachedKaraokeSpeechService = createSpeechService();
  }
  return cachedKaraokeSpeechService;
}

/** Translate the local capture lifecycle into events expected by the singing
 * session. A permission grant alone is not evidence that frames are flowing. */
class SegmentSingingRecognizer implements SingingRecognizer {
  continuous = true;
  interimResults = true;
  lang = "vi-VN";
  maxAlternatives = 1;
  onstart: (() => void) | null = null;
  onspeechstart: (() => void) | null = null;
  onspeechend: (() => void) | null = null;
  onresult: SingingRecognizer["onresult"] = null;
  onerror: SingingRecognizer["onerror"] = null;
  onend: SingingRecognizer["onend"] = null;

  constructor(private readonly inner: LocalSegmentSpeechRecognition) {}

  primeTrack(track: MediaStreamTrack, ready: () => void) {
    return this.inner.armStandby(track, ready);
  }

  prepare(signal: AbortSignal) {
    if (!requiresDeviceSttPreparation()) return;
    const client = getBrowserWasmSttClient();
    if (client.isReady()) return;
    // Cancelling one song must leave the worker available to other readers.
    return client.init(signal).then(() => {
      if (!client.isReady()) throw new Error("Device recognizer unavailable");
    });
  }

  start(track?: MediaStreamTrack): void {
    // startInput intentionally passes its closed probe track to detect support.
    // A stale track must never cause the local recorder to acquire a new mic.
    if (track && track.readyState !== "live")
      throw new DOMException("Inactive microphone track", "InvalidStateError");
    this.inner.lang = this.lang;
    this.inner.continuous = this.continuous;
    this.inner.interimResults = this.interimResults;
    this.inner.maxAlternatives = this.maxAlternatives;
    let started = false;
    this.inner.oncapturechange = (ready) => {
      if (!ready || started) return;
      started = true;
      this.onstart?.();
    };
    this.inner.onresult = (event) => this.onresult?.(event);
    this.inner.onerror = (event) => this.onerror?.(event);
    this.inner.onend = () => this.onend?.();
    this.inner.start(track);
  }

  stop(): void {
    this.inner.stop();
  }

  abort(): void {
    this.inner.cancelStandby();
    this.inner.abort();
  }
}

/** Use the same consent-aware session and cancellation paths as read-along. */
function recognitionConstructor(): SingingRecognizerConstructor | null {
  if (typeof window === "undefined") return null;
  if (!canSendSpeech() && !detectBrowserWasmSttSupport().supported) return null;
  const fallbackCtor = resolveLocalFirstSpeechRecognitionConstructor(
    window as unknown as Parameters<
      typeof resolveLocalFirstSpeechRecognitionConstructor
    >[0],
    getKaraokeSpeechService(),
    () => ({ sessionId: "karaoke" }),
  ) as SingingRecognizerConstructor | undefined;
  return fallbackCtor ?? null;
}

export interface SingingRecognitionProvider {
  readonly id: string;
  supported(): boolean;
  create(): SingingRecognizer | null;
}

/** Cấp recognizer tiếng Việt qua Android native hoặc trình duyệt/fallback cùng một giao diện sự kiện. */
export const browserSingingProvider: SingingRecognitionProvider = {
  id: "browser-vi-VN",
  supported: () =>
    canUseAndroidNativeSingingRecognizer() || Boolean(recognitionConstructor()),
  create: () => {
    // Ưu tiên bộ nhận dạng tích hợp của Android khi thiết bị có hỗ trợ. Trên web, chọn bộ
    // nhận dạng khả dụng rồi chuyển kết quả về cùng giao diện chấm lời.
    if (canUseAndroidNativeSingingRecognizer()) {
      const recognition = new AndroidNativeSingingRecognizer();
      recognition.lang = "vi-VN";
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.maxAlternatives = 3;
      return recognition;
    }
    const Constructor = recognitionConstructor();
    if (!Constructor) return null;
    const recognition = new Constructor();
    if (recognition instanceof LocalSegmentSpeechRecognition) {
      return new SegmentSingingRecognizer(recognition);
    }
    recognition.lang = "vi-VN";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    return recognition;
  },
};
