"use client";

import { useCallback, useSyncExternalStore } from "react";

import {
  DEFAULT_VOLUME,
  getSpeechPreferences,
  getSpeechVolume,
  setSpeechPreferences,
  setSpeechVolume,
  subscribeSpeechPreferences,
  type SpeechPreferences,
} from "@/lib/reading/speech-preferences";

const SERVER_SNAPSHOT: SpeechPreferences = { voiceId: null, speed: 0.9 };

/** Voice and speed chosen for the sample reading, shared across components. */
export function useSpeechPreferences(): {
  preferences: SpeechPreferences;
  update: (value: Parameters<typeof setSpeechPreferences>[0]) => void;
} {
  const preferences = useSyncExternalStore(
    subscribeSpeechPreferences,
    getSpeechPreferences,
    () => SERVER_SNAPSHOT,
  );
  const update = useCallback(
    (value: Parameters<typeof setSpeechPreferences>[0]) => {
      setSpeechPreferences(value);
    },
    [],
  );
  return { preferences, update };
}

/** Unified speech & playback volume (0.2–1.0) synchronized across ViRead modules. */
export function useSpeechVolume(): {
  volume: number;
  setVolume: (nextVolume: number) => void;
} {
  // Âm lượng được theo dõi riêng để điều chỉnh khi nghe mà không cần chọn lại giọng và tốc độ.
  const volume = useSyncExternalStore(
    subscribeSpeechPreferences,
    getSpeechVolume,
    () => DEFAULT_VOLUME,
  );
  const setVolume = useCallback((nextVolume: number) => {
    setSpeechVolume(nextVolume);
  }, []);
  return { volume, setVolume };
}
