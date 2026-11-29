"use client";

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { createSpeechService } from "@/lib/api/speech-service";
import { createVoiceStudioService } from "@/lib/api/voice-studio-service";
import type { SupportedPhonicsLessonPlan } from "@/lib/reading/phonics-lesson";
import { subscribeVoicePolicy } from "@/lib/reading/session-voice-lock";
import { subscribeSpeechPreferences } from "@/lib/reading/speech-preferences";
import {
  fetchVoiceEngineHealth,
  getFreshVoiceEngineHealth,
} from "@/lib/reading/voice-engine-status";
import {
  TtsPlayback,
  type PhonicsPlayOptions,
  type PhonicsPrefetchOptions,
  type PhonicsStepLike,
  type PlaybackState,
  type SpeechPlayOptions,
  type SpeechPrefetchOptions,
  type TimedPrefetchOptions,
  type WordTimedPlayOptions,
} from "@/lib/reading/tts-playback";

export type {
  PhonicsPlayOptions,
  PhonicsPrefetchOptions,
  PhonicsStepLike,
  SpeechPlayOptions,
  SpeechPrefetchOptions,
  TimedPrefetchOptions,
  WordTimedPlayOptions,
};

export interface SpeechPlayer {
  readonly isPlaying: boolean;
  readonly isPaused: boolean;
  readonly state: PlaybackState;
  readonly fallbackNotice: string | null;
  play(text: string, options?: SpeechPlayOptions): Promise<void>;
  prefetch?(text: string, options?: SpeechPrefetchOptions): Promise<void>;
  prefetchTtsText?(text: string, options?: SpeechPrefetchOptions): void;
  prefetchPhonics?(
    stepsOrLesson: readonly PhonicsStepLike[] | SupportedPhonicsLessonPlan,
    options?: PhonicsPrefetchOptions,
  ): Promise<void>;
  prefetchTtsPhonics?(
    stepsOrLesson: readonly PhonicsStepLike[] | SupportedPhonicsLessonPlan,
    options?: PhonicsPrefetchOptions,
  ): void;
  prefetchTimedChunk?(
    words: readonly string[],
    structuredText?: string,
    options?: TimedPrefetchOptions,
  ): void;
  prewarmVoice?(
    voiceId?: string | null,
    speed?: number,
    texts?: readonly string[],
  ): void;
  playPhonicsLesson(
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
  stop(): void;
}

export function useSpeechPlayer(): SpeechPlayer {
  const mounted = useRef(false);
  const player = useMemo(
    () => new TtsPlayback(createSpeechService(), createVoiceStudioService()),
    [],
  );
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
      prefetch: (text: string, options?: SpeechPrefetchOptions) =>
        mounted.current ? player.prefetch(text, options) : Promise.resolve(),
      prefetchTtsText: (text: string, options?: SpeechPrefetchOptions) => {
        if (mounted.current) player.prefetchTtsText(text, options);
      },
      prefetchPhonics: (
        stepsOrLesson: readonly PhonicsStepLike[] | SupportedPhonicsLessonPlan,
        options?: PhonicsPrefetchOptions,
      ) =>
        mounted.current
          ? player.prefetchPhonics(stepsOrLesson, options)
          : Promise.resolve(),
      prefetchTtsPhonics: (
        stepsOrLesson: readonly PhonicsStepLike[] | SupportedPhonicsLessonPlan,
        options?: PhonicsPrefetchOptions,
      ) => {
        if (mounted.current) player.prefetchTtsPhonics(stepsOrLesson, options);
      },
      prefetchTimedChunk: (
        words: readonly string[],
        structuredText?: string,
        options?: TimedPrefetchOptions,
      ) => {
        if (mounted.current) {
          player.prefetchTimedChunk(words, structuredText, options);
        }
      },
      prewarmVoice: (
        voiceId?: string | null,
        speed?: number,
        texts?: readonly string[],
      ) => {
        if (mounted.current) player.prewarmVoice(voiceId, speed, texts);
      },
      playPhonicsLesson: (
        lesson: SupportedPhonicsLessonPlan,
        options?: PhonicsPlayOptions,
      ) =>
        mounted.current
          ? player.playPhonicsLesson(lesson, options)
          : Promise.reject(
              new DOMException("Audio player is not ready", "AbortError"),
            ),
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
    }),
    [player],
  );
  useEffect(() => {
    mounted.current = true;
    if (
      typeof window !== "undefined" &&
      typeof window.AudioContext === "function" &&
      !/jsdom/i.test(window.navigator?.userAgent ?? "") &&
      getFreshVoiceEngineHealth() === null
    ) {
      void fetchVoiceEngineHealth();
    }
    const unsubSpeech = subscribeSpeechPreferences(
      player.handlePreferencesChange,
    );
    const unsubPolicy = subscribeVoicePolicy(player.handlePreferencesChange);
    return () => {
      mounted.current = false;
      unsubSpeech();
      unsubPolicy();
      player.dispose();
    };
  }, [player]);
  return {
    ...actions,
    state,
    fallbackNotice,
    isPlaying: ["loading", "playing", "paused", "fallback"].includes(state),
    isPaused: state === "paused",
    pause: player.pause,
    resume: player.resume,
    stop: player.stop,
  };
}
