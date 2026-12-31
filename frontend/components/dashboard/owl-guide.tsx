"use client";

import { MessageCircle, Square, Volume2, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";

import { ReadingOwl } from "@/components/common/reading-owl";
import { useEntertainmentPreferences } from "@/hooks/use-entertainment-preferences";
import { useI18n } from "@/hooks/use-i18n";
import {
  getSpeechPreferences,
  getSpeechVolume,
  subscribeSpeechOwnerChange,
} from "@/lib/reading/speech-preferences";
import { cn } from "@/lib/utils/cn";
import styles from "./home.module.css";

interface GuideProps {
  instruction: string;
  isMobile: boolean;
}

function localVoice(locale: string) {
  try {
    if (typeof SpeechSynthesisUtterance === "undefined") return null;
    const language = locale.toLowerCase();
    const voices =
      window.speechSynthesis
        ?.getVoices()
        .filter((voice) => voice.localService === true) ?? [];
    const exact = voices.find(
      (voice) => voice.lang.toLowerCase().replaceAll("_", "-") === language,
    );
    if (exact) return exact;
    const match =
      language === "zh-hant"
        ? /^zh[-_](?:tw|hk|mo|hant)\b/i
        : language === "zh-hans"
          ? /^zh[-_](?:cn|sg|hans)\b/i
          : null;
    return (
      voices.find(({ lang }) =>
        match
          ? match.test(lang)
          : lang.toLowerCase().split(/[-_]/)[0] === language,
      ) ?? null
    );
  } catch {
    return null;
  }
}

function subscribeVoices(notify: () => void) {
  try {
    const synth = window.speechSynthesis;
    synth?.addEventListener?.("voiceschanged", notify);
    return () => synth?.removeEventListener?.("voiceschanged", notify);
  } catch {
    return () => {};
  }
}

export function OwlGuide(props: GuideProps) {
  const { calmSound, reducedMotion, autoPlayFlow } =
    useEntertainmentPreferences();
  const { metadata } = useI18n();
  const sound = useSyncExternalStore(
    subscribeVoices,
    () => calmSound && Boolean(localVoice(metadata.bcp47)),
    () => false,
  );
  return (
    <GuideControl
      key={`${metadata.bcp47}:${sound}:${props.instruction}`}
      {...props}
      sound={sound}
      showCue={autoPlayFlow && !reducedMotion}
    />
  );
}

// This is a UI hint only. Speech receives translated interface copy, never a
// child's name, a book title, or page content. Do not invoke the reading engine
// or start a voice download when the family arrives at the dashboard.
function GuideControl({
  instruction,
  isMobile,
  sound,
  showCue,
}: GuideProps & { sound: boolean; showCue: boolean }) {
  const { t, metadata } = useI18n();
  const [mode, setMode] = useState<"idle" | "speaking" | "hint">("idle");
  const [waiting, setWaiting] = useState(false);
  const active = useRef<SpeechSynthesisUtterance | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const speaking = mode === "speaking";

  const release = useCallback(() => {
    clearTimeout(timeout.current);
    const utterance = active.current;
    if (!utterance) return;
    active.current = null;
    utterance.onend = utterance.onerror = null;
    try {
      window.speechSynthesis.cancel();
    } catch {
      // The underlying speech service can disappear in a mobile WebView.
    }
  }, []);

  const close = useCallback(() => {
    release();
    setMode("idle");
  }, [release]);

  useEffect(() => {
    function onVisibility() {
      if (document.hidden) close();
    }
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("viread:android-background", close);
    window.addEventListener("pagehide", close);
    const unsubscribeOwner = subscribeSpeechOwnerChange(close);
    return () => {
      unsubscribeOwner();
      release();
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("viread:android-background", close);
      window.removeEventListener("pagehide", close);
    };
  }, [close, release]);

  useEffect(() => {
    if (!showCue || mode !== "idle") return;
    let timer: ReturnType<typeof setTimeout>;
    const reset = () => {
      clearTimeout(timer);
      setWaiting(false);
      if (!document.hidden) timer = setTimeout(() => setWaiting(true), 14000);
    };
    const events = ["pointerdown", "keydown", "scroll", "visibilitychange"];
    events.forEach((event) =>
      document.addEventListener(event, reset, { passive: true }),
    );
    timer = setTimeout(() => {
      if (!document.hidden) setWaiting(true);
    }, 14000);
    return () => {
      clearTimeout(timer);
      events.forEach((event) => document.removeEventListener(event, reset));
    };
  }, [mode, showCue]);

  function guide() {
    if (speaking) {
      close();
      return;
    }
    setMode("hint");
    if (!sound || document.hidden) return;
    try {
      const synth = window.speechSynthesis;
      if (!synth || synth.speaking || synth.pending) return;
      const voice = localVoice(metadata.bcp47);
      if (!voice) return;
      const output = new SpeechSynthesisUtterance(instruction);
      output.lang = voice.lang;
      output.voice = voice;
      output.rate = Math.min(getSpeechPreferences().speed, 1);
      output.volume = getSpeechVolume();
      active.current = output;
      output.onend = output.onerror = () => {
        if (active.current !== output) return;
        clearTimeout(timeout.current);
        active.current = null;
        setMode("hint");
      };
      timeout.current = setTimeout(() => {
        release();
        setMode("hint");
      }, 18000);
      setMode("speaking");
      synth.speak(output);
    } catch {
      release();
      setMode("hint");
    }
  }

  function dismiss() {
    close();
    button.current?.focus({ preventScroll: true });
  }
  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (mode !== "idle" && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    }
  }
  const Icon = speaking ? Square : sound ? Volume2 : MessageCircle;
  const label = speaking
    ? t("parent.desk.stopGuide")
    : sound
      ? t("parent.desk.hearGuide")
      : t("parent.desk.showGuide");
  return (
    <>
      <button
        type="button"
        ref={button}
        aria-label={label}
        aria-expanded={mode !== "idle"}
        className={cn(styles.guide, !isMobile && "desk-illustration")}
        onClick={guide}
        onKeyDown={onKeyDown}
        data-cue={showCue && waiting && mode === "idle" ? "true" : undefined}
      >
        <ReadingOwl className={styles.owl} />
        <span className={styles.bubble}>
          <Icon aria-hidden="true" className="size-5 shrink-0" />
          {label}
        </span>
      </button>
      {mode !== "idle" ? (
        <div className={styles.instruction}>
          <span role={speaking ? undefined : "status"}>{instruction}</span>
          <button
            type="button"
            aria-label={t("common.actions.close")}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-full focus-visible:outline-3"
            onClick={dismiss}
            onKeyDown={onKeyDown}
          >
            <X aria-hidden="true" className="size-5" />
          </button>
        </div>
      ) : null}
    </>
  );
}
