"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type { SpeechPlayer } from "@/hooks/use-speech-player";
import { createSpeechService } from "@/lib/api/speech-service";
import { createVoiceStudioService } from "@/lib/api/voice-studio-service";
import { requiresDeviceTeacherVoice } from "@/lib/reading/device-teacher-voice";
import { isInterruptedPlayback } from "@/lib/reading/playback-interruption";
import { TtsPlayback } from "@/lib/reading/tts-playback";

interface GlossaryClip {
  readonly id: string;
  readonly phase: "playing" | "interrupted";
}

/** The card and notebook can share a player with the reader. Stop only
 * the clip this control owns, and drop late results when ownership changes. */
export function useGlossaryPlayback(
  scope: string,
  player?: Pick<SpeechPlayer, "play" | "stop">,
  onBeforePlay?: () => void,
  captureActive = false,
) {
  const [clip, setClip] = useState<GlossaryClip | null>(null);
  const local = useRef<TtsPlayback | null>(null);
  const owner = useRef<{ id: string; stop: () => void } | null>(null);
  const stop = useCallback(() => {
    const active = owner.current;
    owner.current = null;
    setClip(null);
    active?.stop();
  }, []);

  useLayoutEffect(() => {
    // Release the outgoing speaker before capture takes ownership. The
    // reverse transition can already belong to a newly requested clip.
    if (!captureActive) return stop;
  }, [captureActive, stop]);

  useLayoutEffect(() => {
    const onHidden = () => {
      if (document.hidden) stop();
    };
    window.addEventListener("pagehide", stop);
    document.addEventListener("visibilitychange", onHidden);
    document.addEventListener("viread:android-background", stop);
    return () => {
      window.removeEventListener("pagehide", stop);
      document.removeEventListener("visibilitychange", onHidden);
      document.removeEventListener("viread:android-background", stop);
      stop();
    };
  }, [scope, stop]);

  useEffect(
    () => () => {
      local.current?.dispose();
      local.current = null;
    },
    [],
  );

  const toggle = async (id: string, text: string) => {
    if (document.hidden || captureActive || !text.trim()) return;
    const same = owner.current?.id === id;
    stop();
    if (same) return;
    onBeforePlay?.();
    const speaker =
      player ??
      (local.current ??= new TtsPlayback(
        createSpeechService(),
        createVoiceStudioService(),
        requiresDeviceTeacherVoice,
      ));
    const current = { id, stop: () => speaker.stop() };
    owner.current = current;
    setClip({ id, phase: "playing" });
    let interrupted = false;
    try {
      // Definitions and examples can quote a private book or the child's words.
      await speaker.play(text, {
        coaching: true,
        isPrivateBook: true,
        cacheScope: "PRIVATE",
        ephemeral: true,
      });
    } catch (error) {
      interrupted = isInterruptedPlayback(error);
    } finally {
      if (owner.current === current) {
        owner.current = null;
        setClip(
          interrupted && !document.hidden ? { id, phase: "interrupted" } : null,
        );
      }
    }
  };

  return {
    toggle,
    stop,
    playingId: clip?.phase === "playing" ? clip.id : null,
    interruptedId: clip?.phase === "interrupted" ? clip.id : null,
  };
}
