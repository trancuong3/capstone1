"use client";

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { translateRuntime } from "@/lib/i18n/runtime";
import {
  getSpeechVolume,
  setSpeechVolume,
  subscribeSpeechPreferences,
} from "@/lib/reading/speech-preferences";

const ALLOWED_RATES = [0.75, 0.85, 1] as const;
// Throttle React tree state updates during continuous 60fps rAF playback (~15 Hz)
// while ref-based clock subscribers still run at full 60fps for smooth lyric fill.
const REACT_CLOCK_COMMIT_INTERVAL_MS = 65;

export type ClockListener = (ms: number) => void;

/**
 * Quản lý HTMLAudioElement, tua, tốc độ, tông giọng và lặp đoạn.
 * Lấy currentTime của audio làm đồng hồ gốc; mã thao tác ngăn promise play cũ tác động nguồn mới.
 */
export function useKaraokePlayer(
  url: string,
  durationMs: number,
  expiresAt: string,
  onPlayed?: () => void,
) {
  const notifyStarted = useEffectEvent(() => onPlayed?.());
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const segmentEnd = useRef<number | null>(null);
  const segmentLoop = useRef<number | null>(null);
  const suspended = useRef(false);
  const operation = useRef<{
    audio: HTMLAudioElement;
    pending: boolean;
    started: boolean;
  } | null>(null);
  const stallHandler = useRef<(() => void) | null>(null);
  const onPlaybackStall = useCallback((handler: () => void) => {
    stallHandler.current = handler;
    return () => {
      if (stallHandler.current === handler) stallHandler.current = null;
    };
  }, []);
  const clockListeners = useRef(new Set<ClockListener>());
  const lastCommittedMs = useRef(0);
  const lastCommitWall = useRef(0);
  /** Vô hiệu hóa thao tác bất đồng bộ đang chờ khi dừng hoặc thay đổi nguồn phát. */
  const invalidate = useCallback(() => {
    operation.current = null;
  }, []);
  const blocked = useRef(false);
  const volumeRef = useRef(getSpeechVolume());
  const mutedRef = useRef(false);
  const rateRef = useRef(1);
  const [currentMs, setCurrentMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const [segmentFinished, setSegmentFinished] = useState(false);
  const [loopPass, setLoopPass] = useState(0);
  const [waiting, setWaiting] = useState(false);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [volume, setVolumeState] = useState(() => getSpeechVolume());

  useEffect(() => {
    const syncGlobalVolume = () => {
      const next = getSpeechVolume();
      if (Math.abs(next - volumeRef.current) < 0.001) return;
      volumeRef.current = next;
      if (audioRef.current) audioRef.current.volume = next;
      setVolumeState(next);
    };
    syncGlobalVolume();
    return subscribeSpeechPreferences(syncGlobalVolume);
  }, []);
  const [rate, setRateState] = useState(1);
  const [keyShift, setKeyShiftState] = useState(0);

  const emitClock = useCallback((ms: number) => {
    for (const listener of clockListeners.current) {
      listener(ms);
    }
  }, []);

  const subscribeClock = useCallback((listener: ClockListener) => {
    clockListeners.current.add(listener);
    return () => {
      clockListeners.current.delete(listener);
    };
  }, []);

  // Một lệnh play cũ chỉ được dừng audio nếu không có lượt mới đang dùng nó.
  const playNative = useCallback(
    async (audio: HTMLAudioElement, loop = false) => {
      // Changing the loop on a playing element need not fire another playing event.
      const previous = operation.current;
      suspended.current = false;
      const request = {
        audio,
        pending: true,
        started:
          previous?.audio === audio &&
          previous.started &&
          (loop || (!audio.paused && !audio.ended)),
      };
      operation.current = request;
      try {
        await audio.play();
        if (operation.current?.audio !== audio) audio.pause();
      } catch {
        if (operation.current !== request) return;
        operation.current = null;
        setPlaying(false);
        setWaiting(false);
        setError(
          translateRuntime(
            loop
              ? "entertainment.karaokeRuntime.loopPlayFailed"
              : "entertainment.karaokeRuntime.audioBrowserPlayBlocked",
          ),
        );
      } finally {
        request.pending = false;
      }
    },
    [],
  );

  // Tạo phần tử âm thanh mới khi nguồn hoặc thời lượng thay đổi. Gắn đủ sự kiện rồi mới
  // giao URL và bắt đầu tải để không bỏ lỡ thông tin bài hát.
  useEffect(() => {
    blocked.current = false;
    suspended.current = false;
    segmentEnd.current = null;
    segmentLoop.current = null;
    const audio = new Audio();
    audio.preload = "metadata";
    audio.volume = volumeRef.current;
    audio.muted = mutedRef.current;
    audio.playbackRate = rateRef.current;
    audio.preservesPitch = true;
    audioRef.current = audio;
    lastCommittedMs.current = 0;
    lastCommitWall.current = 0;
    let disposed = false;
    let loadFailed = false;
    let frame = 0;
    function sync(forceReactCommit = true) {
      if (disposed) return;
      const time = Math.round(audio.currentTime * 1000);
      let loopedOrStopped = false;
      // Khi tới cuối đoạn luyện, quay lại đầu đoạn nếu đang lặp. Nếu chỉ luyện một lượt,
      // báo hết đoạn riêng để phần chấm dừng đúng lúc.
      // At the physical end, only the native ended handler owns a loop restart.
      if (
        segmentEnd.current !== null &&
        time >= segmentEnd.current &&
        !(audio.ended && segmentLoop.current !== null)
      ) {
        loopedOrStopped = true;
        if (segmentLoop.current !== null) {
          audio.currentTime = segmentLoop.current / 1000;
          setLoopPass((previous) => previous + 1);
        } else {
          segmentEnd.current = null;
          setSegmentFinished(true);
          audio.pause();
        }
      }
      const clamped = Math.min(
        durationMs,
        Math.max(0, Math.round(audio.currentTime * 1000)),
      );
      emitClock(clamped);

      const now =
        typeof performance !== "undefined" ? performance.now() : Date.now();
      const shouldCommit =
        forceReactCommit ||
        loopedOrStopped ||
        clamped === 0 ||
        clamped >= durationMs ||
        Math.abs(clamped - lastCommittedMs.current) >=
          REACT_CLOCK_COMMIT_INTERVAL_MS ||
        now - lastCommitWall.current >= REACT_CLOCK_COMMIT_INTERVAL_MS;

      if (shouldCommit && clamped !== lastCommittedMs.current) {
        lastCommittedMs.current = clamped;
        lastCommitWall.current = now;
        setCurrentMs(clamped);
      } else if (forceReactCommit && clamped === lastCommittedMs.current) {
        setCurrentMs(clamped);
      }
    }
    function syncForced() {
      sync(true);
    }
    function tick() {
      sync(false);
      if (!disposed && !audio.paused && !audio.ended)
        frame = requestAnimationFrame(tick);
    }
    function onPlaying() {
      if (audio.paused || operation.current?.audio !== audio) return;
      operation.current.started = true;
      setPlaying(true);
      setWaiting(false);
      notifyStarted();
      cancelAnimationFrame(frame);
      sync(true);
      if (!disposed && !audio.paused && !audio.ended)
        frame = requestAnimationFrame(tick);
    }
    function onPause() {
      // A queued pause from an earlier play can arrive after a quick resume.
      if (!audio.paused && !audio.ended) return;
      const active = operation.current?.audio === audio;
      if (active && audio.ended && segmentLoop.current !== null) {
        cancelAnimationFrame(frame);
        return;
      }
      invalidate();
      // Browsers may dispatch pause before ended at the natural end of the file.
      // Publish both together so the microphone can drain the last sung words.
      if (active && audio.ended && segmentLoop.current === null) setEnded(true);
      setPlaying(false);
      setWaiting(false);
      cancelAnimationFrame(frame);
      sync(true);
    }
    function onWaiting() {
      // A queued event must not restore "loading" after pause, failure or cancellation.
      if (audio.paused || audio.ended || operation.current?.audio !== audio)
        return;
      cancelAnimationFrame(frame);
      // React may batch waiting and playing into a single render. A scored
      // performance must be held synchronously before that second event.
      if (operation.current.started && stallHandler.current) {
        stallHandler.current();
        sync(true);
        return;
      }
      setWaiting(true);
      sync(true);
    }
    function onEnded() {
      if (!audio.ended || suspended.current || blocked.current) return;
      const start = segmentLoop.current;
      if (start === null) {
        setEnded(true);
        onPause();
        return;
      }
      if (operation.current?.audio !== audio) return;
      // The loop may wait for data before playing again. During that gap
      // the previous capture must not run into the new pass.
      setPlaying(false);
      setWaiting(true);
      audio.currentTime = start / 1000;
      setLoopPass((previous) => previous + 1);
      void playNative(audio, true);
    }
    function onLoaded() {
      if (loadFailed || Number.isNaN(audio.duration)) return;
      // Encoding/container precision is tolerated; a different track is not stretched.
      if (
        !Number.isFinite(audio.duration) ||
        Math.abs(audio.duration * 1000 - durationMs) >
          Math.max(1000, durationMs * 0.02)
      ) {
        blocked.current = true;
        invalidate();
        setReady(false);
        audio.pause();
        setError(
          translateRuntime("entertainment.karaokeRuntime.durationMismatch"),
        );
        return;
      }
      if (blocked.current) {
        blocked.current = false;
        setError("");
      }
      setReady(true);
    }
    function onError() {
      loadFailed = true;
      invalidate();
      blocked.current = true;
      setReady(false);
      audio.pause();
      setPlaying(false);
      setWaiting(false);
      setError(
        translateRuntime("entertainment.karaokeRuntime.audioLoadOrExpired"),
      );
    }
    const listeners: [string, () => void][] = [
      ["loadedmetadata", onLoaded],
      ["durationchange", onLoaded],
      ["playing", onPlaying],
      ["pause", onPause],
      ["ended", onEnded],
      ["waiting", onWaiting],
      ["timeupdate", syncForced],
      ["seeking", syncForced],
      ["seeked", syncForced],
      ["error", onError],
    ];
    listeners.forEach(([event, listener]) =>
      audio.addEventListener(event, listener),
    );
    const onAndroidBackground = () => {
      suspended.current = true;
      invalidate();
      segmentLoop.current = null;
      segmentEnd.current = null;
      cancelAnimationFrame(frame);
      audio.pause();
      setPlaying(false);
      setWaiting(false);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") onAndroidBackground();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("viread:android-background", onAndroidBackground);
    audio.src = url;
    audio.load();
    // Khi đổi bản thu, hủy yêu cầu phát còn chờ, gỡ bộ nghe sự kiện và bỏ nguồn cũ. Promise
    // hoàn tất muộn không được tự phát lại bản trước.
    return () => {
      disposed = true;
      blocked.current = false;
      segmentEnd.current = null;
      segmentLoop.current = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener(
        "viread:android-background",
        onAndroidBackground,
      );
      invalidate();
      cancelAnimationFrame(frame);
      listeners.forEach(([event, listener]) =>
        audio.removeEventListener(event, listener),
      );
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      audioRef.current = null;
      setCurrentMs(0);
      setPlaying(false);
      setEnded(false);
      setSegmentFinished(false);
      setLoopPass(0);
      setWaiting(false);
      setReady(false);
      setError("");
    };
  }, [url, durationMs, invalidate, emitClock, playNative]);

  const pause = useCallback(() => {
    suspended.current = true;
    invalidate();
    segmentEnd.current = null;
    segmentLoop.current = null;
    audioRef.current?.pause();
    setPlaying(false);
    setWaiting(false);
  }, [invalidate]);
  /** Tua có giới hạn theo độ dài bài và cập nhật đồng hồ để lời cùng bộ chấm theo đúng vị trí mới. */
  const seek = useCallback(
    (ms: number) => {
      if (!Number.isFinite(ms) || !audioRef.current) return;
      segmentEnd.current = null;
      segmentLoop.current = null;
      setEnded(false);
      setSegmentFinished(false);
      const clamped = Math.max(0, Math.min(durationMs, ms));
      audioRef.current.currentTime = clamped / 1000;
      const rounded = Math.round(audioRef.current.currentTime * 1000);
      lastCommittedMs.current = rounded;
      emitClock(rounded);
      setCurrentMs(rounded);
    },
    [durationMs, emitClock],
  );
  /** Phát cả bài hoặc một khoảng; kiểm tra mã thao tác sau await để bỏ qua lệnh play đã hết hiệu lực. */
  const play = useCallback(
    async (
      start?: number,
      end?: number,
      repeat = false,
      repeatFrom = start,
    ) => {
      const audio = audioRef.current;
      if (!audio || !ready || blocked.current || operation.current?.pending)
        return;
      if (Date.parse(expiresAt) <= Date.now()) {
        pause();
        setError(
          translateRuntime("entertainment.karaokeRuntime.audioLinkExpired"),
        );
        return;
      }
      if (start !== undefined) seek(start);
      else if (audio.ended || audio.currentTime >= audio.duration) seek(0);
      segmentEnd.current = end ?? null;
      segmentLoop.current =
        repeat &&
        repeatFrom !== undefined &&
        end !== undefined &&
        end > repeatFrom
          ? repeatFrom
          : null;
      setEnded(false);
      setSegmentFinished(false);
      setError("");
      await playNative(audio);
    },
    [expiresAt, pause, playNative, ready, seek],
  );
  const setVolume = useCallback((value: number) => {
    if (!Number.isFinite(value)) return;
    const next = setSpeechVolume(value);
    volumeRef.current = next;
    if (audioRef.current) audioRef.current.volume = next;
    setVolumeState(next);
  }, []);
  const setMuted = useCallback((value: boolean) => {
    mutedRef.current = value;
    if (audioRef.current) audioRef.current.muted = value;
  }, []);
  const setRate = useCallback((value: number) => {
    if (!(ALLOWED_RATES as readonly number[]).includes(value)) return;
    rateRef.current = value;
    if (audioRef.current) {
      audioRef.current.playbackRate = value;
      audioRef.current.preservesPitch = true;
    }
    setRateState(value);
  }, []);
  const setKeyShift = useCallback((semitones: number) => {
    if (!Number.isFinite(semitones)) return;
    const clamped = Math.max(-3, Math.min(3, Math.round(semitones)));
    setKeyShiftState(clamped);
  }, []);
  /** Đọc thời gian audio trực tiếp bằng mili giây cho thu mic, thay vì dùng state React cập nhật chậm hơn. */
  const getCurrentMs = useCallback(() => {
    const value = Math.round((audioRef.current?.currentTime ?? 0) * 1000);
    return Number.isFinite(value)
      ? Math.max(0, Math.min(durationMs, value))
      : 0;
  }, [durationMs]);
  return {
    currentMs,
    playing,
    ended,
    segmentFinished,
    loopPass,
    waiting,
    ready,
    error,
    volume,
    rate,
    keyShift,
    play,
    pause,
    seek,
    setVolume,
    setMuted,
    setRate,
    setKeyShift,
    getCurrentMs,
    onPlaybackStall,
    subscribeClock,
  };
}
export type KaraokePlayerController = ReturnType<typeof useKaraokePlayer>;
