/**
 * Chặn bằng chứng STT do chính giọng đọc mẫu (TTS) tạo ra, kể cả tiếng vọng
 * sau khi mẫu kết thúc.
 *
 * Quy tắc (đã đo trên corpus echo trong `tests/reading/benchmark`):
 * 1. Đang phát mẫu            → loại bỏ mọi kết quả STT.
 * 2. Biết thời điểm bắt đầu nói (VAD `onsetAt`):
 *    - bắt đầu nói trước `endedAt + onsetGraceMs`  → loại (tiếng vọng, hoặc
 *      bé nói chen; chưa đo được khả năng phân biệt nên không dùng làm bằng
 *      chứng, theo yêu cầu "chỉ ngắt lời bằng giọng nói khi đã đo").
 *    - bắt đầu nói sau mốc đó                       → là giọng bé, giữ lại.
 * 3. Không biết `onsetAt`: trong `tailMs` sau khi mẫu kết thúc, loại kết quả
 *    nếu phần lớn từ trùng với văn bản mẫu.
 *
 * Mọi mốc thời gian là mili-giây của cùng một đồng hồ đơn điệu.
 */

import { isAndroidNativeSpeechAvailable } from "@/lib/reading/native-speech-bridge";
import { tokenizeVietnameseText } from "@/lib/reading/vietnamese-text";

export interface EchoGuardOptions {
  /** Echo can outlive the player's `ended` event (room reverb, speaker delay). */
  readonly onsetGraceMs?: number;
  /** Keep text-overlap check active after `endedAt` even when `onsetAt` is present. */
  readonly onsetTailOverlapMs?: number;
  /** Fallback window when the recorder cannot tell when speech started. */
  readonly tailMs?: number;
  /** Share of segment words that must come from the sample to call it echo. */
  readonly overlapThreshold?: number;
  /** Forget playbacks older than this. */
  readonly retainMs?: number;
}

function defaultOnsetGraceMs(): number {
  if (isAndroidNativeSpeechAvailable()) {
    return 250;
  }
  if (
    typeof navigator !== "undefined" &&
    /android/i.test(navigator.userAgent ?? "")
  ) {
    return 400;
  }
  return 150;
}

export type EchoVerdictReason =
  "ok" | "playing" | "onset-during-playback" | "tail-overlap";

export interface EchoVerdict {
  readonly accept: boolean;
  readonly reason: EchoVerdictReason;
  readonly playbackId?: string;
}

export interface EchoSegment {
  readonly text: string;
  readonly receivedAt: number;
  readonly onsetAt?: number | null;
  readonly audioEndedAt?: number | null;
}

interface PlaybackRecord {
  readonly id: string;
  readonly tokens: readonly string[];
  readonly startedAt: number;
  endedAt: number | null;
}

export class EchoGuard {
  private readonly records: PlaybackRecord[] = [];
  private readonly onsetGraceMs: number;
  private readonly onsetTailOverlapMs: number;
  private readonly tailMs: number;
  private readonly overlapThreshold: number;
  private readonly retainMs: number;

  constructor(options: EchoGuardOptions = {}) {
    this.onsetGraceMs = options.onsetGraceMs ?? defaultOnsetGraceMs();
    this.onsetTailOverlapMs = options.onsetTailOverlapMs ?? 800;
    this.tailMs = options.tailMs ?? 1500;
    this.overlapThreshold = options.overlapThreshold ?? 0.6;
    this.retainMs = options.retainMs ?? 30_000;
  }

  playbackStarted(id: string, text: string, now: number): void {
    this.prune(now);
    this.records.push({
      id,
      tokens: tokenizeVietnameseText(text),
      startedAt: now,
      endedAt: null,
    });
  }

  /** Ended, cancelled or failed: the sample stopped being audible at `now`. */
  playbackEnded(id: string, now: number): void {
    const record = this.records.find((entry) => entry.id === id);
    if (record && record.endedAt === null) record.endedAt = now;
  }

  /** Remove a playback record that failed before any audio ever played. */
  discardPlayback(id: string): void {
    const index = this.records.findIndex((entry) => entry.id === id);
    if (index >= 0) this.records.splice(index, 1);
  }

  isPlaying(): boolean {
    return this.records.some((record) => record.endedAt === null);
  }

  evaluate(segment: EchoSegment): EchoVerdict {
    const active = this.records.find((record) => {
      // When VAD timestamps show the child finished speaking BEFORE TTS even
      // started, never drop the utterance merely because STT delivery was late.
      if (
        segment.audioEndedAt != null &&
        segment.audioEndedAt < record.startedAt
      ) {
        return false;
      }
      return (
        record.startedAt <= segment.receivedAt &&
        (record.endedAt === null || segment.receivedAt < record.endedAt)
      );
    });
    // Trong lúc phát mẫu, không lấy chữ vừa nhận làm lời bé. Sau đó còn phải kiểm tra thời điểm
    // âm thanh thực sự bắt đầu.
    if (active)
      return { accept: false, reason: "playing", playbackId: active.id };

    const tokens = tokenizeVietnameseText(segment.text);
    for (let index = this.records.length - 1; index >= 0; index -= 1) {
      const record = this.records[index];
      if (record.endedAt === null) {
        continue;
      }
      if (
        segment.audioEndedAt != null &&
        segment.audioEndedAt < record.startedAt
      ) {
        continue;
      }
      if (segment.receivedAt < record.startedAt) {
        continue;
      }
      const sinceEnd = segment.receivedAt - record.endedAt;
      if (sinceEnd > this.retainMs) continue;

      if (segment.onsetAt != null) {
        if (
          segment.onsetAt >= record.startedAt &&
          segment.onsetAt <= record.endedAt
        ) {
          return {
            accept: false,
            reason: "onset-during-playback",
            playbackId: record.id,
          };
        }
        if (
          segment.onsetAt > record.endedAt &&
          segment.onsetAt < record.endedAt + this.onsetGraceMs
        ) {
          // After playback finished, only reject in the short grace window when
          // the transcript overlaps non-trivially with the prompt text — never
          // blindly drop the child's first book word that has 0% overlap with
          // "Đến lượt con đọc nhé.".
          if (tokens.length === 0 || this.overlap(tokens, record.tokens) > 0) {
            return {
              accept: false,
              reason: "onset-during-playback",
              playbackId: record.id,
            };
          }
        }
        // Câu đến sát cuối bản mẫu và lặp nhiều tiếng trong mẫu có thể là tiếng vọng. Xét cả độ
        // trễ lẫn nội dung trước khi nhận.
        const onsetSinceEnd = segment.onsetAt - record.endedAt;
        if (
          onsetSinceEnd >= 0 &&
          onsetSinceEnd <= this.onsetTailOverlapMs &&
          tokens.length > 0 &&
          this.overlap(tokens, record.tokens) >= this.overlapThreshold
        ) {
          return {
            accept: false,
            reason: "tail-overlap",
            playbackId: record.id,
          };
        }
        continue;
      }
      if (
        segment.audioEndedAt != null &&
        segment.audioEndedAt >= record.startedAt &&
        segment.audioEndedAt < record.endedAt + this.onsetGraceMs
      ) {
        return {
          accept: false,
          reason: "onset-during-playback",
          playbackId: record.id,
        };
      }
      if (
        sinceEnd <= this.tailMs &&
        tokens.length > 0 &&
        this.overlap(tokens, record.tokens) >= this.overlapThreshold
      ) {
        return {
          accept: false,
          reason: "tail-overlap",
          playbackId: record.id,
        };
      }
    }
    return { accept: true, reason: "ok" };
  }

  private overlap(
    spoken: readonly string[],
    sample: readonly string[],
  ): number {
    if (!spoken.length) return 0;
    const pool = new Map<string, number>();
    for (const token of sample) pool.set(token, (pool.get(token) ?? 0) + 1);
    let shared = 0;
    for (const token of spoken) {
      const remaining = pool.get(token) ?? 0;
      if (remaining > 0) {
        shared += 1;
        pool.set(token, remaining - 1);
      }
    }
    return shared / spoken.length;
  }

  private prune(now: number): void {
    for (let index = this.records.length - 1; index >= 0; index -= 1) {
      const record = this.records[index];
      if (record.endedAt !== null && now - record.endedAt > this.retainMs) {
        this.records.splice(index, 1);
      }
    }
  }
}
