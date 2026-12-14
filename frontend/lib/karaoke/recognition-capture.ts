import {
  BrowserTranscriptCollector,
  type BrowserRecognitionEventLike,
} from "@/lib/reading/browser-transcript-collector";
import { LiveSingingAttempt, type LiveWordState } from "./live-singing-score";
const emptyPreview: ReadonlyMap<string, LiveWordState> = new Map();

type SpeechWindow = { start: number; end: number };

// SpeechRecognition provides final text without word timestamps. Prefer speech
// activity measured on the native music clock; a result-only interval is usable
// only while short enough to locate its utterance. Never invent earlier times.
let captureSequence = 0;

/**
 * Gắn văn bản ASR với cửa sổ thu theo đồng hồ nhạc vì Web Speech không trả timestamp từng từ.
 * Theo dõi nhóm kết quả và revision để tránh ghi trùng final hoặc gán lời sang đoạn chưa thu.
 */
export class CaptureWindows {
  captureId = `browser-${++captureSequence}`;
  private revision = 0;
  private parts: { text: string; range: SpeechWindow }[] = [];
  private breakGroup(attempt: LiveSingingAttempt) {
    this.parts = [];
    this.captureId = `browser-${++captureSequence}`;
    this.revision = 0;
    attempt.beginTranscriptGroup(this.captureId);
  }
  private readonly collector = new BrowserTranscriptCollector();
  private windows: SpeechWindow[] = [];
  private speakingFrom: number | null = null;
  private interimFrom: number | null = null;
  private hasSpeechEvents = false;
  private startedAt: number;
  private lastFinalMs: number;
  private overflow = false;
  private stoppedAt: number | null = null;

  constructor(
    private readonly clock: () => number,
    private readonly sliced: boolean,
  ) {
    this.lastFinalMs = clock();
    this.startedAt = this.lastFinalMs;
  }

  freeze = () => {
    this.stoppedAt ??= this.clock();
    return this.stoppedAt;
  };
  started = () => {
    this.startedAt = this.now();
    this.lastFinalMs = this.startedAt;
  };
  private now() {
    return this.stoppedAt ?? this.clock();
  }

  speechStart = () => {
    this.hasSpeechEvents = true;
    this.speakingFrom = this.now();
  };
  speechEnd = () => {
    if (this.speakingFrom === null) return;
    const end = this.now();
    if (end > this.speakingFrom) {
      if (this.windows.length === 8) this.overflow = true;
      if (!this.overflow) this.windows.push({ start: this.speakingFrom, end });
    }
    this.speakingFrom = null;
  };

  /**
   * Tách kết quả interim/final, chống lặp và chọn khoảng thời gian có bằng chứng nói.
   * Interim chỉ cập nhật preview; final hợp lệ mới được gửi vào lượt chấm.
   */
  consume(event: BrowserRecognitionEventLike, attempt: LiveSingingAttempt) {
    let interimText = "";
    const startIdx = Math.max(0, event.resultIndex ?? 0);
    for (let i = startIdx; i < event.results.length; i++) {
      const res = event.results[i];
      if (res && !res.isFinal) {
        const part = res[0]?.transcript?.trim() ?? "";
        if (part) interimText += (interimText ? " " : "") + part;
      }
    }
    const now = this.now();
    if (interimText && this.interimFrom === null) {
      this.interimFrom =
        this.speakingFrom ?? Math.max(this.startedAt, now - 400);
    }

    const finals: { text: string; usable: boolean }[] = [];
    this.collector.addResults(event, (text, usable) => {
      finals.push({ text, usable });
      return usable;
    });
    // Only new speech can contradict quiet evidence. Native results include
    // old final slots, and a later utterance must not poison every earlier
    // silent line. Use native speech intervals even for rejected transcripts.
    if (finals.length || interimText) {
      if (this.overflow) {
        attempt.noteSpeech(this.startedAt, now);
      } else if (this.windows.length || this.speakingFrom !== null) {
        for (const range of this.windows)
          attempt.noteSpeech(range.start, range.end);
        if (this.speakingFrom !== null)
          attempt.noteSpeech(this.speakingFrom, now);
      } else {
        // Without native speech boundaries, keep the whole new result interval
        // uncertain; do not infer silence from missing or low-confidence text.
        attempt.noteSpeech(this.lastFinalMs, now);
      }
    }
    if (!finals.length) {
      if (!interimText)
        return { changed: false, preview: emptyPreview, transcript: "" };
      const from = Math.max(this.interimFrom ?? this.startedAt, this.startedAt);
      const preview = attempt.preview(
        interimText,
        from,
        Math.max(now, from + 200),
        this.startedAt,
      );
      return {
        changed: true,
        preview,
        transcript: interimText,
      };
    }
    const interimStart = this.interimFrom;
    this.interimFrom = null;
    const end = now;
    const previous = this.lastFinalMs;
    this.lastFinalMs = end;
    if (this.overflow) {
      this.overflow = false;
      this.windows = [];
      this.speakingFrom = null;
      this.breakGroup(attempt);
      return { changed: false, preview: emptyPreview, transcript: "" };
    }
    const ranges = this.windows;
    this.windows = [];
    if (this.speakingFrom !== null && finals.length > ranges.length) {
      ranges.push({ start: this.speakingFrom, end });
      this.speakingFrom = end;
    } else if (
      !ranges.length &&
      !this.hasSpeechEvents &&
      end - previous <= (this.sliced ? 8000 : 4000)
    ) {
      ranges.push({ start: previous, end });
    } else if (!ranges.length && interimStart !== null && end > interimStart) {
      ranges.push({ start: interimStart, end });
    }
    const assign = (text: string, range: SpeechWindow) => {
      if (range.end <= range.start || range.end - range.start > 12000)
        return false;
      const last = this.parts.at(-1);
      // Nối các mảnh còn thiếu ngữ cảnh, nhưng không để đoạn sau căn lại
      // những tiếng đã chấm trọn trong một khoảng thu riêng.
      if (
        last &&
        (range.start < last.range.end ||
          range.start - last.range.end > 350 ||
          range.end - this.parts[0].range.start > 12000 ||
          attempt.hasScoredRange(
            Math.max(this.parts[0].range.start, this.startedAt),
            last.range.end,
          ))
      ) {
        this.breakGroup(attempt);
      }
      this.parts.push({ text, range });
      return attempt.acceptCapture(
        this.captureId,
        ++this.revision,
        this.parts.map((part) => part.text).join(" "),
        Math.max(this.parts[0].range.start, this.startedAt),
        range.end,
        this.startedAt,
      );
    };
    const finalTranscript = finals
      .filter((slot) => slot.usable)
      .map((slot) => slot.text.trim())
      .filter(Boolean)
      .join(" ");
    if (ranges.length === 1 && finals.every((slot) => slot.usable)) {
      const ok = assign(finals.map((slot) => slot.text).join(" "), ranges[0]);
      return {
        changed: ok,
        preview: emptyPreview,
        transcript: ok ? finalTranscript : "",
        captureRange: ranges[0],
      };
    }
    if (finals.length === 1 && finals[0].usable && ranges.length > 1) {
      const merged: SpeechWindow = {
        start: ranges[0].start,
        end: Math.max(ranges.at(-1)!.end, end),
      };
      const ok = assign(finals[0].text, merged);
      return {
        changed: ok,
        preview: emptyPreview,
        transcript: ok ? finalTranscript : "",
        captureRange: merged,
      };
    }
    // Khi số đoạn thu và số kết quả không tương ứng,
    // dừng ghép thay vì tự gán lời cho câu gần nhất.
    if (ranges.length !== finals.length) {
      this.breakGroup(attempt);
      return { changed: false, preview: emptyPreview, transcript: "" };
    }
    let changed = false;
    finals.forEach((slot, index) => {
      if (slot.usable && assign(slot.text, ranges[index])) changed = true;
      if (!slot.usable) this.breakGroup(attempt);
    });
    return {
      changed,
      preview: emptyPreview,
      transcript: changed ? finalTranscript : "",
      captureRange: ranges.length
        ? { start: ranges[0].start, end: ranges.at(-1)!.end }
        : undefined,
    };
  }
}
