"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  SpeechPlayer,
  SpeechPlayOptions,
} from "@/hooks/use-speech-player";
import { MAGIC_SAMPLE_COOLDOWN_MS } from "@/hooks/use-magic-voice-capture";
import { EchoGuard } from "@/lib/reading/echo-guard";
import type { PhonicsLessonPlan } from "@/lib/reading/phonics-lesson";

/** Treat word samples, full lines and phonics as one interruptible speaker. */
export function useMagicPlayback(
  player: SpeechPlayer,
  soundEnabled: boolean,
  setCountdown: (value: number | null) => void,
  stopBeat?: () => void,
) {
  const echoGuardRef = useRef(new EchoGuard());
  const current = useRef<string | null>(null);
  const playerRef = useRef(player);
  const serial = useRef(0);
  const endedAt = useRef(0);
  const [activePhonicsStep, setActivePhonicsStep] = useState<number | null>(
    null,
  );
  const { setCacheContext } = player;

  useEffect(() => {
    playerRef.current = player;
  }, [player]);
  useEffect(() => {
    setCacheContext?.({ ephemeral: true });
    return () => setCacheContext?.(null);
  }, [setCacheContext]);

  const finishPlayback = useCallback((id: string, failed = false) => {
    if (current.current !== id) return;
    current.current = null;
    endedAt.current = Date.now();
    if (failed) echoGuardRef.current.discardPlayback(id);
    else echoGuardRef.current.playbackEnded(id, endedAt.current);
    setActivePhonicsStep(null);
  }, []);

  const stopPlayback = useCallback(() => {
    if (current.current) finishPlayback(current.current);
    else if (playerRef.current.isPlaying) endedAt.current = Date.now();
    playerRef.current.stop();
  }, [finishPlayback]);

  const resetPlayback = useCallback(() => {
    stopPlayback();
    echoGuardRef.current = new EchoGuard();
  }, [stopPlayback]);

  useEffect(() => {
    if (!soundEnabled) stopPlayback();
  }, [soundEnabled, stopPlayback]);

  const play = useCallback(
    async (
      text: string,
      options?: Pick<
        SpeechPlayOptions,
        "coaching" | "speedScale" | "wordSample"
      >,
      lesson?: PhonicsLessonPlan,
    ) => {
      if (!soundEnabled || !text.trim()) return;
      setCountdown(null);
      stopPlayback();
      const id = `magic-sample-${++serial.current}`;
      current.current = id;
      echoGuardRef.current.playbackStarted(id, text, Date.now());
      try {
        // Bài đánh vần có từng bước riêng để tô sáng theo tiếng đọc. Tạm dừng nhịp nền trong
        // lúc phát mẫu.
        if (lesson?.supported) {
          stopBeat?.();
          setActivePhonicsStep(0);
          await playerRef.current.playPhonicsLesson(lesson, {
            ephemeral: true,
            onStepChange: (step) => {
              if (current.current === id) setActivePhonicsStep(step);
            },
          });
        } else {
          await playerRef.current.play(text, {
            ...options,
            ephemeral: true,
            utteranceKind: options?.wordSample ? "word_sample" : "game_sample",
          });
        }
        finishPlayback(id);
      } catch {
        finishPlayback(id, true);
      }
    },
    [soundEnabled, stopPlayback, setCountdown, stopBeat, finishPlayback],
  );

  const playCurrentPhonics = useCallback(
    (lesson: PhonicsLessonPlan) => {
      if (lesson.supported)
        return play(
          lesson.cleanPhrase || lesson.focusSyllable,
          undefined,
          lesson,
        );
    },
    [play],
  );

  const prepareMicrophone = useCallback(() => {
    // Dừng mẫu rồi chỉ chờ phần thời gian còn thiếu trước khi thu, tránh thu nhầm giọng mẫu
    // thành giọng bé.
    stopPlayback();
    const elapsed = Math.max(0, Date.now() - endedAt.current);
    return Math.max(0, MAGIC_SAMPLE_COOLDOWN_MS - elapsed);
  }, [stopPlayback]);

  return {
    activePhonicsStep,
    isPlayingPhonics: activePhonicsStep !== null,
    playEphemeralSpeech: play,
    playCurrentPhonics,
    stopPlayback,
    resetPlayback,
    echoGuardRef,
    prepareMicrophone,
  };
}
