"use client";

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { useSpeechRecorder } from "@/hooks/use-speech-recorder";
import { delayWithSignal } from "@/lib/api/cold-start-retry";
import { shouldPreferAndroidNativeStt } from "@/lib/reading/local-segment-speech-recognition";
import {
  assessMagicSpeech,
  type MagicSpeechResult,
  type MagicSpeechTarget,
} from "@/lib/reading/magic-speech-assessment";
import { AndroidNativeSpeechRecognition } from "@/lib/reading/native-speech-bridge";
import { createSpeechCaptureId } from "@/lib/reading/speech-capture-id";
import { traceSpeechAssessment } from "@/lib/reading/speech-assessment-trace";
import { tokenizeVietnameseText } from "@/lib/reading/vietnamese-text";
import {
  hasShortWordSpeechActivity,
  PHRASE_CAPTURE_CONFIG,
  RETRY_WORD_CAPTURE_CONFIG,
  SHORT_WORD_CAPTURE_CONFIG,
  shouldAutoStopShortWordCapture,
} from "@/lib/reading/word-practice-engine";

interface CaptureOptions extends MagicSpeechTarget {
  cooldownMs: number;
  spelling: boolean;
  onListening: () => void;
  onEvaluating: () => void;
  onUnavailable: () => void;
  onResult: (result: MagicSpeechResult) => void;
}

interface ActiveCapture {
  controller: AbortController;
  stop: () => void;
  interrupted: () => void;
}

// EchoGuard's overlap window ends 800 ms after the last audible sample.
export const MAGIC_SAMPLE_COOLDOWN_MS = 900;

/** Run only after an explicit choice or the final beat. Read current scores at zero. */
export function useMagicMicCountdown(
  armed: boolean,
  setSeconds: (value: number | null) => void,
  start: () => void,
) {
  const open = useEffectEvent(() => {
    if (armed && !document.hidden) start();
  });
  useEffect(() => {
    if (!armed) {
      setSeconds(null);
      return;
    }
    let seconds = 3;
    const timer = setInterval(() => {
      seconds -= 1;
      if (seconds > 0) {
        setSeconds(seconds);
        return;
      }
      clearInterval(timer);
      open();
      setSeconds(null);
    }, 1000);
    return () => clearInterval(timer);
  }, [armed, setSeconds]);
}

export function useMagicVoiceCapture() {
  const active = useRef<ActiveCapture | null>(null);
  const recorder = useSpeechRecorder(() => active.current?.interrupted());
  const recorderRef = useRef(recorder);
  useEffect(() => {
    recorderRef.current = recorder;
  }, [recorder]);
  const [heard, setHeard] = useState("");
  const [nativeLevel, setNativeLevel] = useState<number | null>(null);

  const cancelCapture = useCallback(() => {
    const turn = active.current;
    active.current = null;
    turn?.controller.abort();
    recorderRef.current.cancel({ retainStream: false });
    setHeard("");
    setNativeLevel(null);
  }, []);

  useEffect(
    () => () => {
      active.current?.controller.abort();
      active.current = null;
    },
    [],
  );

  const stopAndEvaluateRecording = useCallback(
    () => active.current?.stop(),
    [],
  );

  const beginCapture = useCallback(
    async (options: CaptureOptions) => {
      if (active.current) return;
      const controller = new AbortController();
      const { signal } = controller;
      const turn: ActiveCapture = {
        controller,
        stop: () => {},
        interrupted: () => {
          if (signal.aborted) return;
          cancelCapture();
          options.onResult({
            verdict: "NO_CLEAR_AUDIO",
            heard: "",
            reason: "mic_interrupted",
          });
        },
      };
      active.current = turn;
      setHeard("");
      let startedAt = 0;
      let evaluating = false;
      let poll: ReturnType<typeof setInterval> | undefined;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let native: AndroidNativeSpeechRecognition | undefined;
      let requestId: string;
      const phrase = tokenizeVietnameseText(options.target).length > 1;
      const timing = options.spelling
        ? RETRY_WORD_CAPTURE_CONFIG
        : phrase
          ? { ...PHRASE_CAPTURE_CONFIG, postSpeechSilenceMs: 700 }
          : SHORT_WORD_CAPTURE_CONFIG;

      const release = () => {
        clearInterval(poll);
        clearTimeout(deadline);
        if (native) {
          native.onresult = native.onerror = native.onend = null;
          native.onready = native.onrms = null;
          native.abort();
        }
      };
      signal.addEventListener("abort", release, { once: true });

      const finish = (result: MagicSpeechResult) => {
        if (signal.aborted) return;
        active.current = null;
        controller.abort();
        setNativeLevel(null);
        setHeard(result.heard);
        options.onResult(result);
      };
      const unavailable = () => {
        if (signal.aborted) return;
        cancelCapture();
        options.onUnavailable();
      };
      const setEvaluating = () => {
        if (evaluating) return;
        evaluating = true;
        clearInterval(poll);
        clearTimeout(deadline);
        options.onEvaluating();
      };
      let submitted = false;
      const submit = async (nativeFinal?: string) => {
        // Bộ đếm giờ và tín hiệu nhận dạng có thể cùng kết thúc lượt thu. Chỉ cho một đường gửi
        // kết quả đi chấm.
        if (signal.aborted || submitted) return;
        submitted = true;
        setEvaluating();
        const endedAt = Date.now();
        release();
        let audio: Blob | null = null;
        try {
          if (nativeFinal === undefined)
            audio = await recorderRef.current.stop();
          if (signal.aborted) return;
          const quality =
            nativeFinal === undefined
              ? recorderRef.current.getQuality?.()
              : undefined;
          const result = await assessMagicSpeech(options, {
            signal,
            audio,
            quality,
            nativeFinal,
            startedAt,
            endedAt,
            requestId,
          });
          // Nếu bé đã đổi từ hoặc đóng bài trong lúc chấm, bỏ kết quả cũ để không làm tăng số
          // lỗi của từ tiếp theo.
          if (signal.aborted) return;
          traceSpeechAssessment({
            source: options.source,
            expected: options.target,
            ...result,
            audioBytes: audio?.size ?? 0,
            quality: quality?.status,
          });
          finish(result);
        } catch {
          if (!signal.aborted) {
            finish({
              verdict: "ENGINE_ERROR",
              heard: "",
              reason: "recognition_failed",
            });
          }
        }
      };

      try {
        requestId = createSpeechCaptureId();
        if (options.cooldownMs > 0)
          await delayWithSignal(options.cooldownMs, signal);
        if (signal.aborted) return;

        // Android's recognizer owns the microphone. A second WebView recorder
        // competes for the same input and can produce a silent recording.
        // Ưu tiên bộ nhận dạng Android khi thiết bị hỗ trợ. Các đường thu cùng chuyển về bước
        // chấm và kiểm tra lượt còn hiệu lực.
        if (shouldPreferAndroidNativeStt()) {
          native = new AndroidNativeSpeechRecognition();
          native.continuous = false;
          native.maxAlternatives = 1;
          startedAt = Date.now();
          setNativeLevel(0);
          turn.stop = () => {
            if (signal.aborted || evaluating) return;
            setEvaluating();
            // The Android bridge emits final results *after* stopStt.
            deadline = setTimeout(() => void submit(""), 2500);
            native?.stop();
          };
          native.onready = () => {
            if (startedAt && !evaluating) {
              clearTimeout(deadline);
              options.onListening();
              deadline = setTimeout(turn.stop, timing.maxCaptureMs);
            }
          };
          native.onrms = (db) => {
            if (!evaluating)
              setNativeLevel(
                Math.max(0, Math.min(100, Math.round((db + 2) * 7))),
              );
          };
          native.onresult = ({ results, resultIndex }) => {
            const result = results[resultIndex];
            if (result?.isFinal) void submit(result[0]?.transcript ?? "");
          };
          native.onerror = ({ error }) => {
            if (
              error === "not-allowed" ||
              error === "audio-capture" ||
              error === "service-not-allowed"
            ) {
              unavailable();
            } else if (error === "no-speech") {
              void submit("");
            } else {
              finish({
                verdict: "ENGINE_ERROR",
                heard: "",
                reason: "native_unavailable",
              });
            }
          };
          native.onend = () => void submit("");
          deadline = setTimeout(unavailable, 15000);
          native.start();
          return;
        }

        deadline = setTimeout(unavailable, 15_000);
        await recorderRef.current.start({
          retainStream: false,
          mode: "short-word",
        });
        clearTimeout(deadline);
        if (signal.aborted) return;
        startedAt = Date.now();
        options.onListening();
        turn.stop = () => void submit();
        let speechObserved = false;
        let lastSpeechAt = startedAt;
        let previousSpeechDurationMs = 0;
        let consecutiveEnergyPolls = 0;
        poll = setInterval(() => {
          if (signal.aborted || evaluating) return;
          const now = Date.now();
          const elapsedMs = now - startedAt;
          const mic = recorderRef.current;
          const quality = mic.getQuality?.();
          const audioLevel = mic.getAudioLevel?.() ?? 0;
          // Count energy independently from the VAD verdict. Requiring an onset
          // before incrementing the counter loses soft voices that need 2 polls.
          const rms = quality?.rms ?? audioLevel / 500;
          consecutiveEnergyPolls =
            rms >= Math.max(0.0032, (quality?.noiseFloor ?? 0) * 1.6)
              ? consecutiveEnergyPolls + 1
              : 0;
          if (
            hasShortWordSpeechActivity({
              isSpeakingNow: mic.getIsSpeaking(),
              audioLevel,
              quality,
              hasLiveBrowserSpeech: false,
              speechObserved,
              previousSpeechDurationMs,
              consecutiveEnergyPolls,
            })
          ) {
            speechObserved = true;
            lastSpeechAt = now;
          }
          previousSpeechDurationMs =
            quality?.speechDurationMs ?? previousSpeechDurationMs;
          if (
            shouldAutoStopShortWordCapture({
              elapsedMs,
              speechObserved,
              silenceElapsedMs: now - lastSpeechAt,
              config: timing,
            })
          )
            turn.stop();
        }, timing.pollIntervalMs);
      } catch {
        unavailable();
      }
    },
    [cancelCapture],
  );

  return {
    beginCapture,
    cancelCapture,
    stopAndEvaluateRecording,
    heard,
    audioLevel: nativeLevel ?? recorder.audioLevel,
    isSpeaking: nativeLevel === null ? recorder.isSpeaking : nativeLevel > 25,
  };
}
