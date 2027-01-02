"use client";

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { createSpeechService } from "@/lib/api/speech-service";
import { createVoiceStudioService } from "@/lib/api/voice-studio-service";
import type { SupportedPhonicsLessonPlan } from "@/lib/reading/phonics-lesson";
import { requiresDeviceTeacherVoice } from "@/lib/reading/device-teacher-voice";
import { subscribeVoicePolicyPreferences } from "@/lib/reading/session-voice-lock";
import { subscribeSpeechPreferences } from "@/lib/reading/speech-preferences";
import {
  TtsPlayback,
  type PhonicsPlayOptions,
  type PlaybackState,
  type SpeechPlayOptions,
  type TtsPlaybackCacheContext,
  type WordTimedPlayOptions,
} from "@/lib/reading/tts-playback";

export type {
  PhonicsPlayOptions,
  SpeechPlayOptions,
  TtsPlaybackCacheContext,
  WordTimedPlayOptions,
};

export interface SpeechPlayer {
  readonly isPlaying: boolean;
  readonly isPaused: boolean;
  readonly state: PlaybackState;
  readonly fallbackNotice: string | null;
  setCacheContext?: (context: TtsPlaybackCacheContext | null) => void;
  matchesRecentPlayback?: (
    pcm: Float32Array | null | undefined,
    coverage?: "complete",
  ) => boolean;
  /** null means the take could not be compared with a recent sample. */
  matchesRecentRecording?: (blob: Blob) => Promise<boolean | null>;
  stopForListening?(): void;
  play(text: string, options?: SpeechPlayOptions): Promise<void>;
  prefetch?(
    text: string,
    options?: {
      readonly coaching?: boolean;
      readonly wordSample?: boolean;
      readonly words?: readonly string[];
      readonly speedScale?: number;
      readonly bypassSessionLock?: boolean;
      readonly cacheScope?: SpeechPlayOptions["cacheScope"];
      readonly ephemeral?: boolean;
      readonly deviceWasmOnly?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<void>;
  playPhonicsLesson(
    lesson: SupportedPhonicsLessonPlan,
    options?: PhonicsPlayOptions,
  ): Promise<void>;
  prefetchPhonics?(
    lesson: SupportedPhonicsLessonPlan,
    options?: PhonicsPlayOptions,
  ): Promise<void>;
  playWithWordTimings(
    words: readonly string[],
    options: WordTimedPlayOptions,
    fallback?: () => Promise<void>,
  ): Promise<void>;
  pause(): void;
  resume(): Promise<void>;
  prepareSwitch?(): Promise<boolean> | undefined;
  cancelSwitch?(): void;
  /** Only for replacing one audible word action with another. */
  stopForSwitch?(): Promise<void>;
  stop(): void;
}

export function useSpeechPlayer({
  autoWarmup = true,
}: {
  /** Browsing and quiet reading defer device downloads until a voice action. */
  readonly autoWarmup?: boolean;
} = {}): SpeechPlayer {
  const mounted = useRef(false);
  const player = useMemo(
    () =>
      new TtsPlayback(
        createSpeechService(),
        createVoiceStudioService(),
        requiresDeviceTeacherVoice,
      ),
    [],
  );
  // Đọc trạng thái từ cùng bộ phát đang xử lý âm thanh để các nút nghe, dừng và thông báo dự
  // phòng không lệch nhau.
  const state = useSyncExternalStore(
    player.subscribe,
    player.getState,
    () => "idle" as PlaybackState,
  );
  const fallbackNotice = useSyncExternalStore(
    player.subscribe,
    player.getFallbackNotice,
    () => null,
  );
  const actions = useMemo(
    () => ({
      play: (text: string, options?: SpeechPlayOptions) =>
        mounted.current
          ? player.play(text, options)
          : Promise.reject(
              new DOMException("Audio player is not ready", "AbortError"),
            ),
      prefetch: (
        text: string,
        options?: {
          readonly coaching?: boolean;
          readonly wordSample?: boolean;
          readonly words?: readonly string[];
          readonly speedScale?: number;
          readonly bypassSessionLock?: boolean;
          readonly cacheScope?: SpeechPlayOptions["cacheScope"];
          readonly ephemeral?: boolean;
          readonly deviceWasmOnly?: boolean;
          readonly signal?: AbortSignal;
        },
      ) =>
        mounted.current ? player.prefetch(text, options) : Promise.resolve(),
      playPhonicsLesson: (
        lesson: SupportedPhonicsLessonPlan,
        options?: PhonicsPlayOptions,
      ) =>
        mounted.current
          ? player.playPhonicsLesson(lesson, options)
          : Promise.reject(
              new DOMException("Audio player is not ready", "AbortError"),
            ),
      prefetchPhonics: (
        lesson: SupportedPhonicsLessonPlan,
        options?: PhonicsPlayOptions,
      ) =>
        mounted.current
          ? player.prefetchPhonics(lesson, options)
          : Promise.resolve(),
      playWithWordTimings: (
        words: readonly string[],
        options: WordTimedPlayOptions,
        fallback?: () => Promise<void>,
      ) =>
        mounted.current
          ? player.playWithWordTimings(words, options, fallback)
          : Promise.reject(
              new DOMException("Audio player is not ready", "AbortError"),
            ),
      setCacheContext: player.setCacheContext,
      matchesRecentPlayback: player.matchesRecentPlayback,
      matchesRecentRecording: player.matchesRecentRecording,
      stopForListening: player.stopForListening,
    }),
    [player],
  );
  useEffect(() => {
    mounted.current = true;
    // Changing the warmup policy must not interrupt an explicit playback.
    const onAndroidBackground = () => player.stop();
    document.addEventListener("viread:android-background", onAndroidBackground);
    return () => {
      mounted.current = false;
      document.removeEventListener(
        "viread:android-background",
        onAndroidBackground,
      );
      player.dispose();
    };
  }, [player]);
  useEffect(() => {
    let active = true;
    const warmDeviceVoice = () => {
      if (!autoWarmup || typeof Worker !== "function") return;
      void import("@/lib/reading/voice-preloader")
        .then(({ warmWasmTtsIfNeeded }) => {
          if (active && mounted.current) return warmWasmTtsIfNeeded();
        })
        .catch(() => undefined);
    };
    const onPreferencesChange = () => {
      player.handlePreferencesChange();
      warmDeviceVoice();
    };
    warmDeviceVoice();
    const unsubSpeech = subscribeSpeechPreferences(onPreferencesChange);
    const unsubPolicy = subscribeVoicePolicyPreferences(onPreferencesChange);
    if (autoWarmup) window.addEventListener("online", warmDeviceVoice);
    return () => {
      active = false;
      window.removeEventListener("online", warmDeviceVoice);
      unsubSpeech();
      unsubPolicy();
    };
  }, [autoWarmup, player]);
  return useMemo(
    () => ({
      ...actions,
      state,
      fallbackNotice,
      isPlaying: ["loading", "playing", "paused", "fallback"].includes(state),
      isPaused: state === "paused",
      pause: player.pause,
      resume: player.resume,
      prepareSwitch: player.prepareSwitch,
      cancelSwitch: player.cancelSwitch,
      stopForSwitch: player.stopForSwitch,
      stop: player.stop,
    }),
    [actions, state, fallbackNotice, player],
  );
}
