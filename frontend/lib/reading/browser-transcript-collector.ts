import type { WordTimestamp } from "@/lib/api/speech-service";
import { hasUsableBrowserConfidence } from "@/lib/reading/recognition-evidence";

export interface SegmentAudioQualityMeta {
  readonly status: "OK" | "LOW_VOLUME" | "CLIPPING" | "AUDIO_TOO_SHORT";
  readonly rms: number;
  readonly peak: number;
  readonly speechDurationMs: number;
}

export interface SegmentWordTimingMeta {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly type?: string;
}

export interface SegmentResultMeta {
  readonly fromWasm?: boolean;
  readonly epoch?: number;
  readonly sessionId?: string | null;
  readonly pageId?: string | null;
  readonly turnId?: string;
  readonly segmentId?: string;
  readonly onsetAt?: number | null;
  readonly audioEndedAt?: number | null;
  readonly wordTimingOriginAt?: number;
  readonly speechDurationMs?: number | null;
  readonly audioQuality?: SegmentAudioQualityMeta;
  readonly words?: readonly WordTimestamp[] | null;
}

export interface BrowserRecognitionResultLike {
  readonly isFinal: boolean;
  readonly fromWasm?: boolean;
  readonly 0?: { readonly transcript?: string; readonly confidence?: number };
  readonly epoch?: number;
  readonly sessionId?: string | null;
  readonly pageId?: string | null;
  readonly turnId?: string;
  readonly segmentId?: string;
  readonly onsetAt?: number | null;
  readonly audioEndedAt?: number | null;
  readonly wordTimingOriginAt?: number;
  readonly speechDurationMs?: number | null;
  readonly audioQuality?: SegmentAudioQualityMeta;
  readonly words?: readonly WordTimestamp[] | null;
}

export interface BrowserRecognitionEventLike {
  readonly resultIndex: number;
  readonly results: ArrayLike<BrowserRecognitionResultLike>;
}

export function extractSegmentResultMeta(
  result: BrowserRecognitionResultLike | undefined,
): SegmentResultMeta | undefined {
  if (!result) return undefined;
  const hasMeta =
    result.fromWasm !== undefined ||
    result.epoch !== undefined ||
    result.sessionId !== undefined ||
    result.pageId !== undefined ||
    result.turnId !== undefined ||
    result.segmentId !== undefined ||
    result.onsetAt !== undefined ||
    result.audioEndedAt !== undefined ||
    result.wordTimingOriginAt !== undefined ||
    result.speechDurationMs !== undefined ||
    result.audioQuality !== undefined ||
    result.words !== undefined;
  if (!hasMeta) return undefined;
  return {
    fromWasm: result.fromWasm,
    epoch: result.epoch,
    sessionId: result.sessionId,
    pageId: result.pageId,
    turnId: result.turnId,
    segmentId: result.segmentId,
    onsetAt: result.onsetAt,
    audioEndedAt: result.audioEndedAt,
    wordTimingOriginAt: result.wordTimingOriginAt,
    speechDurationMs: result.speechDurationMs,
    audioQuality: result.audioQuality,
    words: result.words,
  };
}

/** Thu kết quả ASR theo lượt, chống lặp kết quả final và kiểm tra metadata trước khi đưa transcript đi chấm. */
export class BrowserTranscriptCollector {
  private readonly currentCycle = new Map<number, string>();
  private readonly completedCycles: string[] = [];

  addResults(
    event: BrowserRecognitionEventLike,
    acceptFinal?: (
      text: string,
      usable: boolean,
      confidence?: number,
      meta?: SegmentResultMeta,
    ) => boolean,
  ): string[] {
    const newFinals: string[] = [];
    const start = Math.max(
      0,
      Number.isSafeInteger(event.resultIndex) ? event.resultIndex : 0,
    );

    for (let index = start; index < event.results.length; index += 1) {
      const result = event.results[index];
      // Mỗi chỉ số kết quả cuối chỉ được nhận một lần trong cùng chu kỳ. Bỏ bản tạm và các đoạn
      // trình duyệt gửi lại.
      if (!result?.isFinal || this.currentCycle.has(index)) continue;
      const text = result[0]?.transcript?.normalize("NFC").trim();
      if (text) {
        const confidence = result[0]?.confidence;
        const usable = hasUsableBrowserConfidence(confidence);
        const meta = extractSegmentResultMeta(result);
        const accept = acceptFinal
          ? acceptFinal(text, usable, confidence, meta)
          : usable;
        if (!accept) {
          // A discarded command or uncertain final still occupies its slot.
          this.currentCycle.set(index, "");
          continue;
        }
        newFinals.push(text);
        this.currentCycle.set(index, text);
      }
    }

    return newFinals;
  }

  completeRecognitionCycle(): void {
    // Chốt chữ theo thứ tự của từng chu kỳ trước khi
    // nhận dạng khởi động lại với chỉ số bắt đầu từ đầu.
    const text = [...this.currentCycle.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, value]) => value)
      .join(" ")
      .trim();

    if (text) this.completedCycles.push(text);
    this.currentCycle.clear();
  }

  getTranscript(): string {
    const pending = [...this.currentCycle.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, value]) => value)
      .join(" ");

    return [...this.completedCycles, pending]
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  }

  reset(): void {
    this.currentCycle.clear();
    this.completedCycles.length = 0;
  }
}

/** Chọn transcript hợp lệ của đoạn thu, kết hợp dữ liệu final/interim theo khả năng đã nhận được. */
export function resolveTranscriptForSegment(
  providerText: string | null | undefined,
  browserFinalText: string | null | undefined,
): string | null {
  const preferred = browserFinalText?.normalize("NFC").trim();
  if (preferred) return preferred;
  const fallback = providerText?.normalize("NFC").trim();
  return fallback || null;
}
