"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  getSpeechVolume,
  subscribeSpeechOwnerChange,
} from "@/lib/reading/speech-preferences";

function availableVoice(selected?: SpeechSynthesisVoice) {
  try {
    if (typeof SpeechSynthesisUtterance === "undefined") return null;
    return (
      window.speechSynthesis
        ?.getVoices()
        .find(
          (voice) =>
            voice.localService === true &&
            /^vi(?:[-_]|$)/i.test(voice.lang) &&
            (!selected ||
              voice === selected ||
              (Boolean(selected.voiceURI) &&
                voice.voiceURI === selected.voiceURI &&
                voice.lang === selected.lang &&
                voice.name === selected.name)),
        ) ?? null
    );
  } catch {
    return null;
  }
}

// A stable primitive snapshot lets the UI follow delayed voiceschanged and
// changes between two eligible voices, not just presence/absence. Voice names
// are device metadata and are displayed locally, never sent to a provider.
function displayVoiceName(voice: SpeechSynthesisVoice): string {
  return typeof voice.name === "string" ? voice.name.trim().slice(0, 100) : "";
}

function availableVoiceName(): string | false {
  const voice = availableVoice();
  return voice ? displayVoiceName(voice) : false;
}

export interface QuietVoicePart {
  readonly spokenText: string;
  readonly pauseAfterMs: number;
}

// The entry point is a deliberate tap. Never request a remote or default
// voice, and never advance the page in response to playback events.
export function useQuietVoice() {
  const [wordOffset, setWordOffset] = useState<number | null>(null);
  const [playingPhrase, setPlayingPhrase] = useState(false);
  const [step, setStep] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [playingVoiceName, setPlayingVoiceName] = useState<string | null>(null);
  const active = useRef<SpeechSynthesisUtterance | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const generation = useRef(0);

  const release = useCallback(() => {
    ++generation.current;
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    const current = active.current;
    active.current = null;
    if (current) {
      current.onend = current.onerror = current.onboundary = null;
      try {
        window.speechSynthesis.cancel();
      } catch {
        /* device disconnected */
      }
    }
  }, []);
  const stop = useCallback(() => {
    release();
    setStep(null);
    setPlayingPhrase(false);
    setWordOffset(null);
    setFailed(false);
    setPlayingVoiceName(null);
  }, [release]);

  const subscribe = useCallback(
    (notify: () => void) => {
      let synth: SpeechSynthesis | undefined;
      try {
        synth = window.speechSynthesis;
      } catch {
        // A restricted WebView can throw even before a voice is requested.
      }
      if (!synth) return () => {};
      function refresh() {
        if (availableVoiceName() === false) stop();
        notify();
      }
      synth.addEventListener?.("voiceschanged", refresh);
      return () => synth.removeEventListener?.("voiceschanged", refresh);
    },
    [stop],
  );
  const availableName = useSyncExternalStore<string | false | null>(
    subscribe,
    availableVoiceName,
    () => null,
  );
  const canListen = availableName === null ? null : availableName !== false;
  // Preserve the actual utterance name during playback even if the browser
  // updates the preferred eligible voice. Later parts keep the same narrator.
  const voiceName = canListen ? (playingVoiceName ?? availableName) : null;

  useEffect(() => {
    function onVisibility() {
      if (document.hidden) stop();
    }
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("viread:android-background", stop);
    window.addEventListener("pagehide", stop);
    const unsubscribeOwner = subscribeSpeechOwnerChange(stop);
    return () => {
      unsubscribeOwner();
      release();
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("viread:android-background", stop);
      window.removeEventListener("pagehide", stop);
    };
  }, [release, stop]);

  function listen(
    parts: readonly QuietVoicePart[],
    phrase = false,
    onPart?: (index: number) => void,
  ) {
    if (step !== null && phrase === playingPhrase) {
      stop();
      return;
    }
    if (document.hidden) return;
    release();
    setWordOffset(null);
    setFailed(false);
    setPlayingVoiceName(null);
    const id = generation.current;
    // A browser may reorder or replace voice objects while a lesson is
    // playing. Do not switch speakers between syllables or page fragments.
    const narrator = availableVoice();
    function fail() {
      if (id !== generation.current) return;
      stop();
      setFailed(true);
    }
    function say(index: number) {
      if (id !== generation.current) return;
      const part = parts[index];
      if (!part || document.hidden) {
        stop();
        return;
      }
      const voice =
        narrator && (index === 0 ? narrator : availableVoice(narrator));
      if (!voice) {
        fail();
        return;
      }
      try {
        const output = new SpeechSynthesisUtterance(part.spokenText);
        output.voice = voice;
        output.lang = voice.lang;
        output.rate = 0.8;
        output.volume = getSpeechVolume();
        setPlayingVoiceName(displayVoiceName(voice));
        active.current = output;
        setWordOffset(null);
        onPart?.(index);
        setStep(index);
        setPlayingPhrase(phrase);
        if (phrase) {
          output.onboundary = (event) => {
            if (
              active.current !== output ||
              generation.current !== id ||
              event.name !== "word" ||
              !Number.isInteger(event.charIndex) ||
              event.charIndex < 0 ||
              event.charIndex >= part.spokenText.length
            )
              return;
            setWordOffset(event.charIndex);
          };
        }
        output.onend = () => {
          if (active.current !== output || generation.current !== id) return;
          if (timer.current !== null) clearTimeout(timer.current);
          active.current = null;
          if (index + 1 >= parts.length) {
            stop();
            return;
          }
          timer.current = setTimeout(() => say(index + 1), part.pauseAfterMs);
        };
        output.onerror = () => {
          if (active.current === output) fail();
        };
        timer.current = setTimeout(fail, phrase ? 15000 : 8000);
        window.speechSynthesis.speak(output);
      } catch {
        fail();
      }
    }
    say(0);
  }

  return {
    canListen,
    voiceName: typeof voiceName === "string" ? voiceName : null,
    step: playingPhrase ? null : step,
    playingPhrase,
    wordOffset,
    failed,
    listen,
    stop,
  };
}
