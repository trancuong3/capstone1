import type { SingingActivity } from "./live-singing-score";

type ClassifiedActivity = SingingActivity | "pending-quiet";
const quietConfirmationMs = 300;

/**
 * Phân loại năng lượng PCM thành voice, quiet hoặc uncertain; đây không phải nhận diện danh tính.
 * Mẫu vỡ tiếng, không hữu hạn hoặc chưa đủ hiệu chuẩn không được dùng để kết luận im lặng.
 */
export class SingingSignalClassifier {
  private started: number | null = null;
  private noise = 0.0002;
  private lastVoice = -Infinity;
  private voiceLevel = 0;

  /**
   * Tính RMS và đỉnh biên độ để theo dõi mức nền; cần khoảng yên liên tục 300 ms để xác nhận.
   * Digital zero chỉ được chấp nhận sau khi cùng track đã có tín hiệu nghe được.
   */
  sample(samples: Float32Array, nowMs: number): ClassifiedActivity {
    if (!samples.length || !Number.isFinite(nowMs)) return "uncertain";
    this.started ??= nowMs;
    let energy = 0;
    let peak = 0;
    for (const sample of samples) {
      if (!Number.isFinite(sample) || Math.abs(sample) >= 0.99)
        return "uncertain";
      energy += sample * sample;
      peak = Math.max(peak, Math.abs(sample));
    }
    const rms = Math.sqrt(energy / samples.length);
    // Noise suppression can output exact zero when a working microphone falls
    // silent. Require prior audible input on this same live, unmuted track.
    // Mẫu toàn số 0 có thể do thiết bị chưa gửi tín hiệu. Chỉ cân nhắc khoảng lặng khi
    // trước đó đã từng đo được mức giọng.
    if (rms < 0.00001) {
      if (this.voiceLevel === 0) return "uncertain";
      return nowMs - this.lastVoice >= quietConfirmationMs
        ? "quiet"
        : "pending-quiet";
    }
    if (rms >= Math.max(0.003, this.noise * 3)) {
      this.lastVoice = nowMs;
      this.voiceLevel = Math.max(this.voiceLevel, Math.min(rms, 0.03));
      return "voice";
    }
    if (rms <= 0.0008) this.noise += (rms - this.noise) * 0.05;
    const quietLimit = Math.max(
      Math.min(0.0008, this.noise * 1.8),
      Math.min(0.002, this.voiceLevel * 0.08),
    );
    if (rms > quietLimit || peak >= 0.005) return "uncertain";
    return nowMs - Math.max(this.started, this.lastVoice) >= quietConfirmationMs
      ? "quiet"
      : "pending-quiet";
  }
}

export type SignalObserver = (
  fromMs: number,
  toMs: number,
  activity: SingingActivity,
) => void;

export interface SingingTrackMonitor {
  flush(): void;
  stop(): void;
}

/**
 * Đọc PCM từ stream đã cấp quyền và ánh xạ khoảng mẫu sang thời gian audio.
 * Gom các đoạn quiet chờ xác nhận; mất track, seek hoặc khoảng thời gian không tin cậy sẽ thành uncertain.
 */
export function monitorSingingTrack(
  stream: MediaStream,
  clock: () => number,
  observe: SignalObserver,
  classifier = new SingingSignalClassifier(),
  sharedContext?: AudioContext,
): SingingTrackMonitor | null {
  const ownsContext = !sharedContext || sharedContext.state === "closed";
  if (ownsContext && typeof AudioContext === "undefined") return null;
  let context: AudioContext | undefined = ownsContext
    ? undefined
    : sharedContext;
  let source: MediaStreamAudioSourceNode | undefined;
  let analyser: AnalyserNode | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let sampleNow = () => {};
  const pendingQuiet: Array<{ from: number; to: number }> = [];
  const clearPendingQuiet = (activity: "quiet" | "uncertain") => {
    for (const { from, to } of pendingQuiet) observe(from, to, activity);
    pendingQuiet.length = 0;
  };
  const flush = () => {
    if (closed) return;
    try {
      sampleNow();
    } catch {
      clearPendingQuiet("uncertain");
    }
  };
  const stop = () => {
    if (closed) return;
    flush();
    clearPendingQuiet("uncertain");
    closed = true;
    clearInterval(timer);
    source?.disconnect();
    analyser?.disconnect();
    if (ownsContext && context && context.state !== "closed")
      void context.close().catch(() => {});
  };
  try {
    context ??= new AudioContext();
    source = context.createMediaStreamSource(stream);
    analyser = context.createAnalyser();
    // Keep enough recent PCM to measure the interval when a mobile UI tick is late.
    analyser.fftSize = 32768;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    let previousMedia = clock();
    let previousWall = performance.now();
    const rate = context.sampleRate;
    let previousAudio = context.currentTime * 1000;
    sampleNow = () => {
      const now = performance.now();
      const media = clock();
      const from = previousMedia;
      const wallDelta = now - previousWall;
      const audioTime = (context?.currentTime ?? 0) * 1000;
      const audioDelta = audioTime - previousAudio;
      previousAudio = audioTime;
      previousMedia = media;
      previousWall = now;
      const mediaDelta = media - from;
      if (wallDelta <= 0) return;
      // So mức tiến của đồng hồ nhạc với thời gian đo mic để nhận ra tua bài hoặc nhạc bị
      // kẹt. Không biến khoảng không quan sát được thành bằng chứng bé im lặng.
      if (mediaDelta < 0 || mediaDelta > 2 * wallDelta + 60) {
        clearPendingQuiet("uncertain");
        return;
      }
      // A stalled player can advance a few milliseconds while the mic continues
      // to fill its buffer. That audio cannot be assigned to that lyric span.
      if (mediaDelta > 0 && mediaDelta + 100 < audioDelta * 0.5) {
        clearPendingQuiet("uncertain");
        return;
      }
      const sampleCount = Math.round((audioDelta * rate) / 1000);
      if (
        !(sampleCount > 0 && sampleCount <= samples.length) ||
        Math.abs(audioDelta - wallDelta) > 100
      ) {
        clearPendingQuiet("uncertain");
        return;
      }
      const track = stream.getAudioTracks()[0];
      const live =
        context?.state === "running" &&
        track?.readyState === "live" &&
        track.enabled &&
        !track.muted;
      if (live) analyser!.getFloatTimeDomainData(samples);
      const block = Math.max(1, Math.round(rate * 0.04));
      const first = samples.length - sampleCount;
      for (let i = 0; i < sampleCount; i += block) {
        const after = Math.min(i + block, sampleCount);
        const start = from + (i / sampleCount) * mediaDelta;
        const end = from + (after / sampleCount) * mediaDelta;
        const activity = live
          ? classifier.sample(
              samples.subarray(first + i, first + after),
              now - audioDelta * (1 - after / sampleCount),
            )
          : "uncertain";
        // Keep measured low-energy blocks while waiting out the short silence
        // hold. Once confirmed, credit the beginning of the same quiet run.
        if (activity === "pending-quiet") {
          if (mediaDelta > 0) pendingQuiet.push({ from: start, to: end });
        } else {
          clearPendingQuiet(activity === "quiet" ? "quiet" : "uncertain");
          if (mediaDelta > 0) observe(start, end, activity);
        }
      }
    };
    if (context.state !== "running") {
      void context.resume().catch(() => {});
    }
    timer = setInterval(flush, 50);
    return { flush, stop };
  } catch {
    stop();
    return null;
  }
}
