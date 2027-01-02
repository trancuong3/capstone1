"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { translateRuntime } from "@/lib/i18n/runtime";
import type { KaraokeLyrics, KaraokeMelodyProfile } from "@/types/karaoke";
import {
  browserSingingProvider,
  type SingingRecognizer as Recognition,
  type SingingRecognitionProvider,
} from "@/lib/karaoke/recognition-provider";
import { CaptureWindows } from "@/lib/karaoke/recognition-capture";
import {
  LiveSingingAttempt,
  type LiveSingingScore,
  type LiveWordState,
  type SingingActivity,
} from "@/lib/karaoke/live-singing-score";
import {
  monitorSingingTrack,
  type SingingTrackMonitor,
} from "@/lib/karaoke/microphone-signal";
import {
  createBrowserMusicalMonitor,
  createLocalVocalRecorder,
  DEFAULT_MIC_LATENCY_MS,
  type BrowserMusicalMonitor,
  type DspFrame,
  type DspSessionSummary,
  type LiveDspTelemetry,
  type LivePitchSample,
  type LocalVocalRecorder,
  type LyricTimeSpan,
  type MusicalDspAnalyzer,
} from "@/lib/karaoke/musical-dsp";
import {
  evaluateMusicalPerformance,
  type KaraokePracticeMode,
  type MusicalEvaluationResult,
  type MusicalProfileData,
} from "@/lib/karaoke/musical-scoring";
import {
  evaluateProKaraokePerformance,
  type ProKaraokeScore,
} from "@/lib/karaoke/pro-karaoke-scoring";
import { extractLyricSpans } from "@/lib/karaoke/musical-practice";
import { traceSpeechAssessment } from "@/lib/reading/speech-assessment-trace";

export interface KaraokeScoringOptions {
  headphoneMode?: boolean;
  practiceMode?: KaraokePracticeMode;
  musicalProfile?: MusicalProfileData | null;
  melodyProfile?: KaraokeMelodyProfile | null;
  keyShift?: number;
  playbackRate?: number;
  micLatencyMs?: number;
  segmentRange?: LyricTimeSpan | null;
}

type Status =
  | "idle"
  | "arming"
  | "armed"
  | "listening"
  | "paused"
  | "finishing"
  | "scored"
  | "insufficient"
  | "unavailable";

type Snapshot = {
  status: Status;
  preparingSpeech: boolean;
  score: LiveSingingScore | null;
  liveScore: LiveSingingScore | null;
  songScore: LiveSingingScore | null;
  musicalScore: MusicalEvaluationResult | null;
  songMusicalScore: MusicalEvaluationResult | null;
  proScore: ProKaraokeScore | null;
  songProScore: ProKaraokeScore | null;
  replayAudioUrl: string | null;
  dspFrames: readonly DspFrame[];
  sttAvailable: boolean;
  liveTelemetry: LiveDspTelemetry | null;
  error: string | null;
  previewWords: ReadonlyMap<string, LiveWordState>;
  liveTranscript: string;
  signal: SingingActivity | "unavailable";
};

function microphoneError(code?: string) {
  switch (code) {
    case "not-allowed":
    case "NotAllowedError":
    case "SecurityError":
    case "service-not-allowed":
      return translateRuntime("entertainment.karaokeRuntime.micDenied");
    case "audio-capture":
    case "NotReadableError":
    case "NotFoundError":
      return translateRuntime("entertainment.karaokeRuntime.micNotFound");
    case "network":
      return translateRuntime("entertainment.karaokeRuntime.micNetwork");
    case "language-not-supported":
      return translateRuntime(
        "entertainment.karaokeRuntime.micLanguageUnsupported",
      );
    default:
      return translateRuntime("entertainment.karaokeRuntime.micFallback");
  }
}

function errorName(error: unknown) {
  if (
    typeof error === "object" &&
    error &&
    "name" in error &&
    typeof error.name === "string"
  )
    return error.name;
}

const emptyPreview: ReadonlyMap<string, LiveWordState> = new Map();
const emptyFrames: readonly DspFrame[] = [];
const emptyPitchRing: readonly LivePitchSample[] = [];
const idle: Snapshot = {
  status: "idle",
  preparingSpeech: false,
  score: null,
  liveScore: null,
  songScore: null,
  musicalScore: null,
  songMusicalScore: null,
  proScore: null,
  songProScore: null,
  replayAudioUrl: null,
  dspFrames: emptyFrames,
  sttAvailable: false,
  liveTelemetry: null,
  error: null,
  previewWords: emptyPreview,
  liveTranscript: "",
  signal: "unavailable",
};
const hasMediaMic = () =>
  typeof navigator !== "undefined" &&
  typeof navigator.mediaDevices?.getUserMedia === "function" &&
  typeof AudioContext !== "undefined";
const supported = () => browserSingingProvider.supported() || hasMediaMic();
const serverSupported = () => false;
const subscribeSupport = () => () => {};

export function useKaraokeScoringSupport(): boolean {
  return useSyncExternalStore(subscribeSupport, supported, serverSupported);
}
const startWaitMs = 15_000;
const finalWaitMs = 2_000;
const maxEmptyRestarts = 2;

/**
 * Quản lý vòng đời mic từ xin quyền, sẵn sàng, thu đến chốt điểm; hỗ trợ tạm dừng và thiếu dữ liệu.
 * Kết hợp văn bản nhận diện với tín hiệu âm thanh, giữ riêng dữ liệu chưa đủ bằng chứng.
 */
class KaraokeMicSession {
  constructor(
    private readonly provider: SingingRecognitionProvider = browserSingingProvider,
  ) {}
  private snapshot = idle;
  private listeners = new Set<() => void>();
  private recognition: Recognition | null = null;
  private modelWait: AbortController | null = null;
  private dspCapture: symbol | null = null;
  private trackInput = false;
  private waitForLiveInput = false;
  private resumingInput = false;
  private startOnPlayback: (() => void) | null = null;
  private captured = false;
  private stream: MediaStream | null = null;
  private sliceClock: ReturnType<typeof setInterval> | undefined;
  private drainingSlice = false;
  private windows: CaptureWindows | null = null;
  private lineEnds: number[] = [];
  private attempt: LiveSingingAttempt | null = null;
  private activeLyrics: KaraokeLyrics | null = null;
  private practiceLyrics: KaraokeLyrics | null = null;
  private getTime: () => number = () => 0;
  private savedSong: {
    snapshot: Snapshot;
    attempt: LiveSingingAttempt | null;
    captured: boolean;
    dspSummary: DspSessionSummary | null;
    trackInput: boolean;
    waitForLiveInput: boolean;
    activeLyrics: KaraokeLyrics | null;
    analyzer: MusicalDspAnalyzer | null;
  } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private nativeRestart: ReturnType<typeof setTimeout> | undefined;
  private resolveArm: ((started: boolean) => void) | null = null;
  private emptyRestarts = 0;
  private transientNativeErrors = 0;
  private signalMonitor: SingingTrackMonitor | null = null;
  private signalContext: AudioContext | null = null;
  private evidenceTrack: MediaStreamTrack | null = null;
  private musicalMonitor: BrowserMusicalMonitor | null = null;
  private sessionAnalyzer: MusicalDspAnalyzer | null = null;
  private companionStream: MediaStream | null = null;
  private companionRequest: Recognition | null = null;
  private vocalRecorder: LocalVocalRecorder | null = null;
  private lastDspSummary: DspSessionSummary | null = null;
  private options: KaraokeScoringOptions = {};

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getPitchRing = (): readonly LivePitchSample[] =>
    this.musicalMonitor?.getPitchRing() ??
    this.sessionAnalyzer?.getPitchRing() ??
    emptyPitchRing;

  getLatestPitchSample = (): LivePitchSample | null =>
    this.musicalMonitor?.getLatestPitchSample() ??
    this.sessionAnalyzer?.getLatestPitchSample() ??
    null;

  setOptions = (options: KaraokeScoringOptions) => {
    this.options = options;
    if (options.micLatencyMs !== undefined) {
      this.musicalMonitor?.setMicLatencyMs(options.micLatencyMs);
    }
  };

  private notify() {
    for (const listener of this.listeners) listener();
  }

  private disposeVocalRecorder() {
    if (this.vocalRecorder) {
      this.vocalRecorder.dispose();
      this.vocalRecorder = null;
    }
    if (this.snapshot.replayAudioUrl) {
      try {
        URL.revokeObjectURL(this.snapshot.replayAudioUrl);
      } catch {
        /* Safe revoke. */
      }
      this.snapshot = { ...this.snapshot, replayAudioUrl: null };
    }
  }

  private update(
    status: Status,
    error: string | null = null,
    score: LiveSingingScore | null = null,
    musicalScore: MusicalEvaluationResult | null = this.snapshot.musicalScore,
    proScore: ProKaraokeScore | null = this.snapshot.proScore,
  ) {
    this.snapshot = {
      status,
      preparingSpeech: this.modelWait !== null,
      error,
      score,
      liveScore: this.snapshot.liveScore,
      songScore: this.savedSong ? this.savedSong.snapshot.score : score,
      musicalScore,
      songMusicalScore: this.savedSong
        ? this.savedSong.snapshot.musicalScore
        : musicalScore,
      proScore,
      songProScore: this.savedSong
        ? this.savedSong.snapshot.proScore
        : proScore,
      replayAudioUrl: this.snapshot.replayAudioUrl,
      dspFrames: this.lastDspSummary?.frames ?? this.snapshot.dspFrames,
      sttAvailable: this.provider.supported(),
      liveTelemetry: this.snapshot.liveTelemetry,
      previewWords: this.snapshot.previewWords ?? emptyPreview,
      liveTranscript: this.snapshot.liveTranscript ?? "",
      signal: this.snapshot.signal,
    };
    this.notify();
  }

  private stopMusicalMonitor(captureSummary = true) {
    if (!this.musicalMonitor) return;
    if (captureSummary) {
      const summary = this.musicalMonitor.getSummary(this.options.segmentRange);
      if (summary.frameCount > 0) {
        this.lastDspSummary = summary;
      }
    }
    this.musicalMonitor.stop();
    this.musicalMonitor = null;
  }

  private ensureSignalContext(): AudioContext | undefined {
    if (typeof AudioContext === "undefined") return undefined;
    try {
      if (!this.signalContext || this.signalContext.state === "closed") {
        this.signalContext = new AudioContext();
      }
      if (this.signalContext.state !== "running") {
        void this.signalContext.resume().catch(() => {});
      }
      return this.signalContext;
    } catch {
      return undefined;
    }
  }

  // Giữ bản thu tại thiết bị để bé nghe lại. Chỉ gắn URL
  // nghe lại khi bộ ghi vẫn thuộc lượt vừa kết thúc.
  private stopVocalRecorderForReplay() {
    const recorder = this.vocalRecorder;
    if (!recorder) return;
    void recorder.stop().then((url) => {
      if (url && this.vocalRecorder === recorder) {
        this.snapshot = { ...this.snapshot, replayAudioUrl: url };
        this.notify();
      }
    });
  }

  private startVocalMonitorOnStream(stream: MediaStream) {
    if (!this.musicalMonitor && this.activeLyrics) {
      this.musicalMonitor = createBrowserMusicalMonitor({
        stream,
        getCurrentMs: this.getTime,
        lyricSpans: extractLyricSpans(
          this.activeLyrics,
          this.options.segmentRange,
        ),
        headphoneMode: Boolean(this.options.headphoneMode),
        micLatencyMs: this.options.micLatencyMs ?? DEFAULT_MIC_LATENCY_MS,
        existingAnalyzer: this.sessionAnalyzer ?? undefined,
        pollIntervalMs: 32,
        telemetryThrottleMs: 100,
        onTelemetry: (telemetry) => {
          if (this.snapshot.status !== "listening") return;
          this.snapshot = {
            ...this.snapshot,
            liveTelemetry: telemetry,
          };
          this.notify();
        },
      });
      if (this.musicalMonitor) {
        this.sessionAnalyzer = this.musicalMonitor.getAnalyzer();
      }
    }
    if (!this.vocalRecorder && !this.savedSong) {
      this.vocalRecorder = createLocalVocalRecorder(stream);
      this.vocalRecorder?.start();
    }
  }

  /**
   * Theo dõi khoảng yên lặng trên luồng mic đang dùng và gắn mẫu với đồng hồ nhạc.
   * Giữ cùng bộ theo dõi khi đổi lát nhận diện để không mất bằng chứng im lặng ở ranh giới câu.
   */
  private monitorSilence(stream: MediaStream) {
    const track = stream.getAudioTracks()[0];
    if (!track || this.evidenceTrack === track) return;
    this.stopSignalMonitoring();
    this.signalMonitor = monitorSingingTrack(
      stream,
      this.getTime,
      (from, to, activity) => {
        const { status, signal } = this.snapshot;
        if (
          this.evidenceTrack !== track ||
          (status !== "listening" && status !== "armed")
        )
          return;
        this.attempt?.observeAudio(from, to, activity);
        if (activity !== signal) {
          this.snapshot = { ...this.snapshot, signal: activity };
          this.update(status);
        }
      },
      undefined,
      this.ensureSignalContext(),
    );
    this.evidenceTrack = this.signalMonitor ? track : null;
  }

  private stopSignalMonitoring() {
    this.signalMonitor?.stop();
    this.signalMonitor = null;
    this.evidenceTrack = null;
  }

  /**
   * Mở luồng đo âm thanh bổ trợ khi bộ nhận diện không nhận track truyền vào.
   * Tránh mở mic cạnh tranh với bộ nhận diện Android tự quản lý microphone.
   */
  private ensureCompanionVocalMonitor(
    recognition: Recognition,
    windows: CaptureWindows,
  ) {
    if (
      recognition.managesOwnMicrophone ||
      this.musicalMonitor ||
      this.companionStream ||
      this.companionRequest ||
      !hasMediaMic()
    ) {
      return;
    }
    const devices = navigator.mediaDevices;
    if (!devices?.getUserMedia) return;
    this.companionRequest = recognition;
    const useRawHeadphoneAudio = Boolean(this.options.headphoneMode);
    void devices
      .getUserMedia({
        audio: useRawHeadphoneAudio
          ? {
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
            }
          : {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
      })
      .then((stream) => {
        if (
          this.companionRequest !== recognition ||
          this.recognition !== recognition ||
          this.snapshot.status !== "listening"
        ) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        this.companionRequest = null;
        this.companionStream = stream;
        this.startVocalMonitorOnStream(stream);
        this.monitorSilence(stream);
        if (this.signalMonitor) this.scheduleSlice(recognition, windows);
      })
      .catch(() => {
        // Non-fatal: some mobile WebViews lock mic exclusively to SpeechRecognition.
        // Lyrics scoring continues smoothly without failing the session.
        if (this.companionRequest === recognition) this.companionRequest = null;
      });
  }

  private closeStream() {
    this.stopSignalMonitoring();
    this.stopMusicalMonitor(true);
    this.dspCapture = null;
    if (this.companionStream) {
      for (const track of this.companionStream.getTracks()) {
        track.onended = null;
        track.stop();
      }
      this.companionStream = null;
    }
    if (this.signalContext && this.signalContext.state !== "closed") {
      void this.signalContext.close().catch(() => {});
    }
    this.signalContext = null;
    if (!this.stream) return;
    for (const track of this.stream.getTracks()) {
      track.onended = null;
      track.stop();
    }
    this.stream = null;
  }

  /**
   * Gỡ callback và dừng bộ nhận diện; có thể giữ stream khi chuyển lát thu.
   * Khi kết thúc thật sự phải giải phóng track, bộ đo và các timer để không giữ mic nền.
   */
  private release(abort: boolean, keepStream = false) {
    if (this.attempt?.flushPlayedOmissions(this.getTime())) {
      this.snapshot = {
        ...this.snapshot,
        liveScore: this.attempt.result(!!this.savedSong),
      };
    }
    this.attempt?.closeCapture();
    clearTimeout(this.timer);
    clearTimeout(this.nativeRestart);
    this.nativeRestart = undefined;
    clearInterval(this.sliceClock);
    this.windows = null;
    this.drainingSlice = false;
    this.companionRequest = null;
    const recognition = this.recognition;
    this.recognition = null;
    this.startOnPlayback = null;
    this.resumingInput = false;
    this.modelWait?.abort();
    this.modelWait = null;
    if (!keepStream) this.closeStream();
    this.snapshot = {
      ...this.snapshot,
      previewWords: emptyPreview,
      signal: keepStream ? this.snapshot.signal : "unavailable",
      liveTelemetry: keepStream ? this.snapshot.liveTelemetry : null,
    };
    if (!recognition) return;
    recognition.onresult = null;
    recognition.onend = null;
    recognition.onstart = null;
    recognition.onspeechstart = null;
    recognition.onspeechend = null;
    recognition.onerror = null;
    if (abort) {
      try {
        recognition.abort();
      } catch {
        /* Already disconnected. */
      }
    }
  }

  private acknowledge(started: boolean) {
    const resolve = this.resolveArm;
    this.resolveArm = null;
    resolve?.(started);
  }

  /** Hủy mọi công việc còn chờ, dọn mic và đưa lượt chấm về trạng thái ban đầu. */
  reset = () => {
    this.release(true);
    this.disposeVocalRecorder();
    this.acknowledge(false);
    this.attempt = null;
    this.captured = false;
    this.waitForLiveInput = false;
    this.activeLyrics = null;
    this.practiceLyrics = null;
    this.savedSong = null;
    this.sessionAnalyzer = null;
    this.lastDspSummary = null;
    this.snapshot = idle;
    this.emptyRestarts = 0;
    this.transientNativeErrors = 0;
    this.update("idle", null, null, null, null);
  };

  /**
   * Khởi tạo lời cần chấm và xin mic trước khi bắt đầu đếm ngược.
   * Chế độ luyện câu giữ kết quả cả bài riêng để không trộn hai lượt chấm.
   */
  arm = (
    lyrics: KaraokeLyrics,
    clock: () => number,
    lineId?: string,
  ): Promise<boolean> => {
    const lines = lineId
      ? lyrics.lines.filter((line) => line.id === lineId)
      : lyrics.lines;
    if (!lines.length) return Promise.resolve(false);
    this.lineEnds = lyrics.lines.flatMap((line) =>
      line.end_ms === null ? [] : [line.end_ms],
    );
    if (lineId) {
      if (!this.savedSong) {
        const status = this.snapshot.status;
        const snapshot =
          status === "listening" || status === "armed" || status === "paused"
            ? { ...this.snapshot, status: "paused" as const }
            : status === "arming"
              ? idle
              : this.snapshot;
        this.savedSong = {
          snapshot,
          attempt: this.attempt,
          captured: this.captured,
          dspSummary: this.lastDspSummary,
          trackInput: this.trackInput,
          waitForLiveInput: this.waitForLiveInput,
          activeLyrics: this.activeLyrics,
          analyzer: this.sessionAnalyzer,
        };
      }
      this.release(true);
      this.acknowledge(false);
    } else this.reset();
    this.getTime = clock;
    this.captured = false;
    this.waitForLiveInput = false;
    this.practiceLyrics = lineId ? { ...lyrics, lines } : null;
    this.activeLyrics = this.practiceLyrics ?? lyrics;
    this.sessionAnalyzer = null;
    this.lastDspSummary = null;
    this.attempt = new LiveSingingAttempt(this.activeLyrics);
    this.snapshot = { ...idle, liveScore: this.attempt.result(!!lineId) };
    this.emptyRestarts = 0;
    this.transientNativeErrors = 0;
    this.update("arming", null, null, null);
    return new Promise<boolean>((resolve) => {
      this.resolveArm = resolve;
      this.open(true);
    });
  };

  endPractice = () => {
    const saved = this.savedSong;
    if (!saved) return;
    this.release(true);
    this.acknowledge(false);
    this.savedSong = null;
    this.practiceLyrics = null;
    this.emptyRestarts = 0;
    this.transientNativeErrors = 0;
    this.attempt = saved.attempt;
    this.captured = saved.captured;
    this.trackInput = saved.trackInput;
    this.waitForLiveInput = saved.waitForLiveInput;
    this.activeLyrics = saved.activeLyrics;
    this.sessionAnalyzer = saved.analyzer;
    this.lastDspSummary = saved.dspSummary;
    this.snapshot = saved.snapshot;
    this.update(
      saved.snapshot.status,
      saved.snapshot.error,
      saved.snapshot.score,
      saved.snapshot.musicalScore,
    );
  };

  private fail(message: string) {
    const finishing = this.snapshot.status === "finishing";
    const resuming = this.resumingInput;
    this.release(true);
    this.acknowledge(false);
    if (finishing) this.complete(message);
    else this.update(resuming ? "paused" : "unavailable", message);
  }

  // Overload arity is zero on browsers that support start(audioTrack).
  // A stopped track must throw InvalidStateError synchronously. Older engines
  // ignore the argument; that native recognition becomes the permission probe.
  // The temporary stream is already closed before either branch runs.
  /** Chọn cách cấp âm thanh phù hợp thiết bị: truyền track nếu hỗ trợ, nếu không dùng mic của recognizer. */
  private async startInput(recognition: Recognition, probe: boolean) {
    if ((probe || this.resolveArm) && recognition.prepare) {
      const wait = new AbortController();
      const ready = recognition.prepare(wait.signal);
      if (ready) {
        this.modelWait = wait;
        this.update("arming");
        try {
          await ready;
        } catch {
          if (this.modelWait === wait && this.recognition === recognition) {
            this.fail(
              translateRuntime(
                "entertainment.karaokeRuntime.lyricsUnavailable",
              ),
            );
          }
          return;
        }
        if (this.modelWait !== wait || this.recognition !== recognition) return;
        this.modelWait = null;
        this.update("arming");
      }
    }
    if (this.recognition !== recognition) return;
    // Loading the shared model does not consume the mic permission window.
    this.timer = setTimeout(() => {
      if (this.recognition === recognition) this.fail(microphoneError());
    }, startWaitMs);
    const devices = navigator.mediaDevices;
    if (
      recognition.managesOwnMicrophone ||
      !devices?.getUserMedia ||
      (!probe && !this.trackInput)
    ) {
      recognition.start();
      return;
    }
    const useRawHeadphoneAudio = Boolean(this.options.headphoneMode);
    const stream =
      this.stream ??
      (await devices.getUserMedia({
        audio: useRawHeadphoneAudio
          ? {
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
            }
          : {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
      }));
    if (
      this.recognition !== recognition ||
      this.snapshot.status === "finishing"
    ) {
      for (const track of stream.getTracks()) track.stop();
      if (this.recognition === recognition) this.complete();
      return;
    }
    this.stream = stream;
    const track = stream
      .getAudioTracks()
      .find((item) => item.readyState === "live");
    if (!track)
      throw new DOMException("Microphone unavailable", "NotFoundError");
    if (probe) {
      this.closeStream();
      this.trackInput = false;
      try {
        recognition.start(track);
      } catch (error) {
        if (errorName(error) === "TypeError") {
          recognition.start();
          return;
        }
        if (errorName(error) !== "InvalidStateError") throw error;
        this.trackInput = true;
        this.waitForLiveInput = Boolean(recognition.primeTrack);
        this.release(false);
        this.ensureSignalContext();
        this.update("armed");
        this.acknowledge(true);
      }
      return;
    }
    track.onended = () => {
      if (this.stream === stream && this.recognition)
        this.fail(microphoneError("audio-capture"));
    };
    if (this.resolveArm && recognition.primeTrack) {
      // The initial HTMLMediaElement "waiting" can arrive between play() and
      // "playing". Keep one muted track and the same graph through that gap.
      // The existing start timeout still bounds a stalled player.
      const ready = await recognition.primeTrack(track, () => {
        if (this.recognition !== recognition || !this.resolveArm) return;
        // The first live sample confirms the device, never a sung word.
        // Mute the input while the backing track is buffering.
        track.enabled = false;
        this.startOnPlayback = () => {
          if (this.recognition !== recognition) return;
          try {
            track.enabled = true;
            recognition.start(track);
          } catch {
            this.fail(microphoneError("audio-capture"));
          }
        };
        this.acknowledge(true);
      });
      if (!ready && this.recognition === recognition)
        this.fail(microphoneError("audio-capture"));
      return;
    }
    recognition.start(track);
  }

  /** Chia phiên nhận diện theo mốc câu để nhận kết quả cuối kịp thời và giới hạn khoảng đối chiếu lời. */
  private scheduleSlice(recognition: Recognition, windows: CaptureWindows) {
    const start = this.getTime();
    // Ưu tiên ngắt sau một câu từ giây thứ ba đến giây thứ bảy của lượt thu. Nếu không có
    // mốc phù hợp thì chốt sau sáu giây và tiếp tục trên cùng dòng thời gian.
    const boundary =
      this.lineEnds.find((end) => end >= start + 3000 && end <= start + 7000) ??
      start + 6000;
    this.sliceClock = setInterval(() => {
      if (this.recognition !== recognition || this.getTime() < boundary) return;
      clearInterval(this.sliceClock);
      this.signalMonitor?.flush();
      windows.freeze();
      this.drainingSlice = true;
      this.timer = setTimeout(() => {
        if (this.recognition !== recognition || !this.drainingSlice) return;
        this.stopSignalMonitoring();
        this.release(true, true);
        this.update("armed");
        this.open(false);
      }, finalWaitMs);
      try {
        recognition.stop();
      } catch {
        this.fail(microphoneError());
      }
    }, 100);
  }

  /** Thu đặc trưng giọng hát khi không có dịch vụ nhận diện lời; không tự tạo điểm lời từ dữ liệu cao độ. */
  private openDspOnly(probe: boolean) {
    const devices = navigator.mediaDevices;
    if (!devices?.getUserMedia) {
      this.fail(
        translateRuntime("entertainment.karaokeRuntime.micScoringUnsupported"),
      );
      return;
    }
    // Permission prompts cannot be cancelled. A late grant or denial belongs
    // only to the exact capture which asked, even after a pause and resume.
    const capture = Symbol();
    this.dspCapture = capture;
    this.timer = setTimeout(() => {
      if (this.dspCapture === capture) this.fail(microphoneError());
    }, startWaitMs);
    const useRawHeadphoneAudio = Boolean(this.options.headphoneMode);
    void devices
      .getUserMedia({
        audio: useRawHeadphoneAudio
          ? {
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
            }
          : {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
      })
      .then((stream) => {
        if (
          this.dspCapture !== capture ||
          this.snapshot.status === "finishing"
        ) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        clearTimeout(this.timer);
        if (probe) {
          for (const track of stream.getTracks()) track.stop();
          this.dspCapture = null;
          this.update("armed");
          this.acknowledge(true);
          return;
        }
        this.stream = stream;
        const track = stream
          .getAudioTracks()
          .find((item) => item.readyState === "live");
        if (!track) {
          this.fail(microphoneError("NotFoundError"));
          return;
        }
        track.onended = () => {
          if (this.stream === stream && this.dspCapture === capture) {
            this.fail(microphoneError("audio-capture"));
          }
        };
        this.startVocalMonitorOnStream(stream);
        this.captured = true;
        this.update("listening");
        this.acknowledge(true);
      })
      .catch((error: unknown) => {
        if (this.dspCapture === capture) {
          this.fail(microphoneError(errorName(error)));
        }
      });
  }

  /**
   * Tạo recognizer tiếng Việt và xử lý sự kiện bắt đầu, văn bản, lỗi, kết thúc.
   * Callback chỉ được tác động recognizer hiện tại; lỗi thu hoặc mạng không phải bằng chứng bé bỏ hát.
   */
  private open(probe: boolean) {
    // Thiết bị có mic nhưng thiếu nhận dạng lời vẫn có thể phân tích đặc trưng âm thanh.
    // Không suy ra bé đã hát đúng chữ từ riêng cao độ.
    if (!this.provider.supported()) {
      if (hasMediaMic()) {
        this.openDspOnly(probe);
        return;
      }
      this.fail(
        translateRuntime("entertainment.karaokeRuntime.micScoringUnsupported"),
      );
      return;
    }
    try {
      const recognition = this.provider.create();
      if (!recognition) throw new Error("Recognition unavailable");
      const windows = new CaptureWindows(this.getTime, this.trackInput);
      let capturing = false;
      let noSpeech = false;
      this.windows = windows;
      this.recognition = recognition;

      recognition.onstart = () => {
        if (this.recognition !== recognition) return;
        if (this.snapshot.status === "finishing") return;
        clearTimeout(this.timer);
        if (probe) {
          // Discard this entire cycle, including speech delivered after countdown.
          this.release(true);
          this.ensureSignalContext();
          this.update("armed");
          this.acknowledge(true);
        } else {
          capturing = true;
          this.resumingInput = false;
          this.captured = true;
          windows.started();
          const stream = this.trackInput ? this.stream : this.companionStream;
          const track = stream?.getAudioTracks()[0];
          if (track && this.evidenceTrack === track) {
            this.attempt?.beginTranscriptGroup(windows.captureId);
          } else {
            this.attempt?.beginCapture(windows.captureId);
          }
          if (stream) {
            this.monitorSilence(stream);
            this.startVocalMonitorOnStream(stream);
          }
          this.update("listening");
          this.acknowledge(true);
          if (this.trackInput || this.signalMonitor)
            this.scheduleSlice(recognition, windows);
          else this.ensureCompanionVocalMonitor(recognition, windows);
        }
      };
      recognition.onresult = (event) => {
        if (this.recognition !== recognition || !capturing || !this.attempt)
          return;
        const outcome = windows.consume(event, this.attempt);
        if (outcome.changed) {
          this.emptyRestarts = 0;
          this.transientNativeErrors = 0;
        }
        this.snapshot = {
          ...this.snapshot,
          liveScore: this.attempt.result(!!this.savedSong),
          previewWords: outcome.preview,
          liveTranscript: outcome.transcript,
        };
        const finals = Array.from(event.results)
          .slice(event.resultIndex ?? 0)
          .filter((result) => result.isFinal);
        if (finals.length) {
          const range =
            "captureRange" in outcome ? outcome.captureRange : undefined;
          const relevantLines =
            this.activeLyrics?.lines.filter((line) =>
              range && line.start_ms !== null && line.end_ms !== null
                ? line.start_ms < range.end && line.end_ms > range.start
                : true,
            ) ?? [];
          const words =
            this.snapshot.liveScore?.lineScores
              .filter((line) =>
                relevantLines.some((lyric) => lyric.id === line.lineId),
              )
              .flatMap((line) => line.words) ?? [];
          traceSpeechAssessment({
            source: "karaoke",
            engine: this.provider.id,
            expected: relevantLines.map((line) => line.text).join(" "),
            heard: finals
              .map((result) => result[0]?.transcript ?? "")
              .join(" "),
            verdict: ["matched", "different", "omitted", "unknown"]
              .map(
                (state) =>
                  `${state}:${words.filter((word) => word.state === state).length}`,
              )
              .join(" "),
            reason: outcome.transcript
              ? "accepted-final"
              : "unlocated-or-rejected-final",
          });
        }
        this.update(this.snapshot.status);
      };
      if (!probe) {
        recognition.onspeechstart = windows.speechStart;
        recognition.onspeechend = windows.speechEnd;
      }
      recognition.onerror = ({ error }) => {
        if (this.recognition !== recognition) return;
        if (
          error === "no-speech" ||
          (!probe &&
            recognition.managesOwnMicrophone &&
            error === "aborted" &&
            this.transientNativeErrors < 3)
        ) {
          if (error === "aborted") {
            this.transientNativeErrors += 1;
          }
          noSpeech = true;
          return;
        }
        this.fail(microphoneError(error));
      };
      recognition.onend = () => {
        if (this.recognition !== recognition) return;
        const deliberate = this.drainingSlice;
        const finishing = this.snapshot.status === "finishing";
        if (!probe && capturing && !deliberate && !finishing)
          this.signalMonitor?.flush();
        if (
          !probe &&
          capturing &&
          this.attempt?.settleThrough(windows.freeze())
        ) {
          this.emptyRestarts = 0;
          this.snapshot = {
            ...this.snapshot,
            liveScore: this.attempt.result(!!this.savedSong),
          };
        }
        this.release(false, !probe && !finishing);
        if (finishing) this.complete();
        else if (
          probe ||
          (!deliberate && !noSpeech && ++this.emptyRestarts > maxEmptyRestarts)
        )
          this.fail(microphoneError());
        else if (recognition.managesOwnMicrophone) {
          this.nativeRestart = setTimeout(() => {
            this.nativeRestart = undefined;
            if (this.snapshot.status === "armed" && !this.recognition) {
              this.open(false);
            }
          }, 120);
          this.update("armed");
        } else {
          this.update("armed");
          this.open(false);
        }
      };
      void this.startInput(recognition, probe).catch((error: unknown) => {
        if (this.recognition === recognition)
          this.fail(microphoneError(errorName(error)));
      });
    } catch {
      this.fail(microphoneError());
    }
  }

  // The permission probe closes its track. Wait for a frame on the new track
  // before playback, so a late denial cannot lose the beginning of the song.
  startLiveInput = (): Promise<boolean> | undefined => {
    if (!this.waitForLiveInput) return;
    const { status } = this.snapshot;
    if ((status !== "armed" && status !== "paused") || this.recognition)
      return Promise.resolve(false);
    this.resumingInput = status === "paused";
    this.update("arming");
    return new Promise<boolean>((resolve) => {
      this.resolveArm = resolve;
      this.open(false);
    });
  };

  resume = () => {
    if (this.startOnPlayback) {
      const start = this.startOnPlayback;
      this.startOnPlayback = null;
      start();
      return;
    }
    if (
      this.recognition ||
      this.dspCapture ||
      !["armed", "paused"].includes(this.snapshot.status)
    )
      return;
    this.open(false);
  };

  /** Tạm dừng thu theo trạng thái phát nhạc để không chấm khoảng buffer, pause hoặc đếm ngược. */
  pause = (interrupted = false) => {
    const { status } = this.snapshot;
    if (
      status !== "listening" &&
      // A native recognizer may be between two captures with only a restart
      // timer left. The initial countdown has not captured anything yet.
      this.nativeRestart === undefined &&
      !(interrupted && (status === "arming" || status === "armed")) &&
      !(
        (this.recognition || this.dspCapture || this.signalMonitor) &&
        (status === "armed" || status === "paused")
      )
    )
      return;
    this.release(true);
    this.acknowledge(false);
    this.update("paused");
  };

  suspend = () => {
    if (this.snapshot.status === "arming") {
      if (this.resumingInput) this.pause(true);
      else if (this.savedSong) this.endPractice();
      else this.reset();
    } else if (this.snapshot.status === "finishing") {
      this.complete();
    } else {
      this.pause();
    }
  };

  /** Ngắt nhóm nhận diện ở điểm tua hoặc lặp câu để kết quả đến trễ không ghi đè đoạn khác. */
  seekBoundary = (repeatPractice = false) => {
    // The player can pause a loop before React observes its new pass. Reset
    // that line's score now, but leave mic activation to the next real play.
    const pausedLoop =
      repeatPractice &&
      this.practiceLyrics &&
      this.snapshot.status === "paused";
    if (
      (!this.recognition && !this.dspCapture && !pausedLoop) ||
      this.snapshot.status === "arming" ||
      this.snapshot.status === "finishing"
    )
      return;
    this.pause();
    if (repeatPractice && this.practiceLyrics) {
      this.attempt = new LiveSingingAttempt(this.practiceLyrics);
      this.sessionAnalyzer = null;
      this.lastDspSummary = null;
      this.snapshot = {
        ...this.snapshot,
        liveScore: this.attempt.result(true),
      };
      this.emptyRestarts = 0;
      this.update("paused");
    }
    if (!pausedLoop) this.resume();
  };

  observePlayback = (fromMs: number, toMs: number) => {
    if (
      !this.attempt ||
      this.snapshot.status !== "listening" ||
      this.drainingSlice
    )
      return;
    if (this.attempt.observePlayback(fromMs, toMs)) {
      this.snapshot = {
        ...this.snapshot,
        liveScore: this.attempt.result(!!this.savedSong),
      };
      this.update(this.snapshot.status);
    }
  };

  /**
   * Chốt kết quả lời và đặc trưng âm nhạc rồi giải phóng mic.
   * Chỉ kết luận bỏ qua từ bằng chứng đã được thu và chốt hợp lệ.
   */
  private complete(error = this.snapshot.error) {
    const sttWasActive = this.provider.supported() && !this.dspCapture;
    this.stopVocalRecorderForReplay();
    this.release(true);
    this.attempt?.flushPlayedOmissions(this.getTime());
    // Khi dừng thu, chốt một lần phần lời và tín hiệu âm thanh. Từ cùng dữ liệu này tạo báo cáo
    // lưu lịch sử và bảng phân tích chi tiết để bé xem.
    const result = this.attempt?.result(!!this.savedSong || !!error) ?? null;
    // Từ cùng dữ liệu đã thu, tạo báo cáo âm nhạc để lưu lịch sử và bảng điểm chi tiết để
    // phản hồi trên sân khấu. Kiểm tra phần nào có kết quả trước khi báo đủ dữ liệu.
    const musicalResult = this.activeLyrics
      ? evaluateMusicalPerformance({
          lyrics: this.activeLyrics,
          dspSummary: this.lastDspSummary,
          liveLyricsScore: result,
          referenceProfile: this.options.musicalProfile ?? null,
          practiceMode:
            this.options.practiceMode ??
            (this.savedSong ? "LINE_PRACTICE" : "FULL_SONG"),
          headphoneMode: Boolean(this.options.headphoneMode),
          segmentRange: this.options.segmentRange ?? null,
        })
      : null;

    const proResult = this.activeLyrics
      ? evaluateProKaraokePerformance({
          lyrics: this.activeLyrics,
          dspSummary: this.lastDspSummary,
          liveLyricsScore: result,
          sttActive: sttWasActive,
          melodyProfile: this.options.melodyProfile ?? null,
          musicalProfile: this.options.musicalProfile ?? null,
          keyShift: this.options.keyShift ?? 0,
          playbackRate: this.options.playbackRate ?? 1,
          segmentRange: this.options.segmentRange ?? null,
        })
      : null;

    this.attempt = null;
    const hasLyricsResult = result !== null && result.kind !== "insufficient";
    const hasMusicalResult =
      musicalResult !== null &&
      musicalResult.scoringMode !== "INSUFFICIENT_EVIDENCE";
    const hasProResult = proResult !== null && proResult.kind === "scored";

    if (hasLyricsResult || hasMusicalResult || hasProResult) {
      this.update(
        "scored",
        error,
        hasLyricsResult ? result : null,
        musicalResult,
        proResult,
      );
    } else {
      this.update("insufficient", error, null, musicalResult, proResult);
    }
  }

  /** Yêu cầu dừng nhận diện và chờ kết quả cuối trong thời gian giới hạn trước khi hoàn tất lượt. */
  finish = () => {
    if (!this.captured && this.snapshot.status === "unavailable") return;
    if (
      !["listening", "paused", "armed", "unavailable"].includes(
        this.snapshot.status,
      )
    )
      return;
    if (!this.recognition) {
      this.complete();
      return;
    }
    this.stopSignalMonitoring();
    this.update("finishing");
    this.windows?.freeze();
    clearInterval(this.sliceClock);
    clearTimeout(this.timer);
    const ending = this.recognition;
    this.timer = setTimeout(() => {
      if (this.recognition === ending && this.snapshot.status === "finishing")
        this.complete();
    }, finalWaitMs);
    try {
      if (!this.drainingSlice) this.recognition.stop();
      this.stopVocalRecorderForReplay();
      this.closeStream();
    } catch {
      this.complete();
    }
  };
}

/**
 * Đưa trạng thái KaraokeMicSession vào React qua useSyncExternalStore.
 * Đồng bộ đồng hồ phát và dọn phiên khi thay lời, rời trang hoặc hủy component.
 */
export function useKaraokeScoring(
  lyrics: KaraokeLyrics,
  getCurrentMs: () => number,
  options?: KaraokeScoringOptions,
) {
  const [session] = useState(() => new KaraokeMicSession());
  const headphoneMode = options?.headphoneMode;
  const practiceMode = options?.practiceMode;
  const musicalProfile = options?.musicalProfile;
  const melodyProfile = options?.melodyProfile;
  const keyShift = options?.keyShift;
  const playbackRate = options?.playbackRate;
  const micLatencyMs = options?.micLatencyMs;
  const segmentStartMs = options?.segmentRange?.startMs;
  const segmentEndMs = options?.segmentRange?.endMs;
  useEffect(() => {
    session.setOptions({
      headphoneMode,
      practiceMode,
      musicalProfile,
      melodyProfile,
      keyShift,
      playbackRate,
      micLatencyMs,
      segmentRange:
        segmentStartMs !== undefined && segmentEndMs !== undefined
          ? { startMs: segmentStartMs, endMs: segmentEndMs }
          : null,
    });
  }, [
    session,
    headphoneMode,
    practiceMode,
    musicalProfile,
    melodyProfile,
    keyShift,
    playbackRate,
    micLatencyMs,
    segmentStartMs,
    segmentEndMs,
  ]);
  const state = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );
  const available = useKaraokeScoringSupport();
  useEffect(() => session.reset, [session, lyrics]);
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") session.suspend();
    };
    const onAndroidBackground = () => session.suspend();
    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("viread:android-background", onAndroidBackground);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener(
        "viread:android-background",
        onAndroidBackground,
      );
    };
  }, [session]);
  const arm = useCallback(
    (lineId?: string) => session.arm(lyrics, getCurrentMs, lineId),
    [session, lyrics, getCurrentMs],
  );
  return {
    ...state,
    supported: available,
    listening: state.status === "listening",
    arm,
    startLiveInput: session.startLiveInput,
    getPitchRing: session.getPitchRing,
    getLatestPitchSample: session.getLatestPitchSample,
    observePlayback: session.observePlayback,
    endPractice: session.endPractice,
    seekBoundary: session.seekBoundary,
    pause: session.pause,
    resume: session.resume,
    finish: session.finish,
    reset: session.reset,
  };
}
