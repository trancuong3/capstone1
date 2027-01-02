"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "@/hooks/use-i18n";
import type { SpeechPlayer } from "@/hooks/use-speech-player";
import type { SpeechRecorder } from "@/hooks/use-speech-recorder";
import type { SpeechService } from "@/lib/api/speech-service";
import { hasUnusableAudio } from "@/lib/reading/audio-quality";
import { canSendSpeech } from "@/lib/reading/device-stt-policy";
import {
  LocalSegmentSpeechRecognition,
  resolveLocalFirstSpeechRecognitionConstructor,
  type SegmentSpeechRecognitionLike,
  type SegmentSpeechResultItem,
} from "@/lib/reading/local-segment-speech-recognition";
import { isImplausibleSpeechSpeed } from "@/lib/reading/reading-evidence-pipeline";
import {
  RealtimeAlignmentEngine,
  type ReadingLineChoice,
  type RealtimeAlignmentSnapshot,
} from "@/lib/reading/realtime-alignment";
import {
  hasUsableBrowserConfidence,
  hasUsableTranscript,
  matchesQuietCursor,
} from "@/lib/reading/recognition-evidence";
import { tokenizeVietnameseText } from "@/lib/reading/vietnamese-text";
import {
  preloadReadingVoiceEngines,
  tryTranscribeWithWarmWasm,
} from "@/lib/reading/voice-preloader";
import type { ReadingPageWordDTO } from "@/types/reading";

interface Turn {
  id: number;
  controller: AbortController;
  recorder: SpeechRecorder;
  recognition?: SegmentSpeechRecognitionLike;
  sawFinal: boolean;
  handledLive: boolean;
  ending: boolean;
}

type Notice = { tone: "info" | "error"; message: string };
type RecognitionWindow = Parameters<
  typeof resolveLocalFirstSpeechRecognitionConstructor
>[0];

// A live source can finish without producing any text, including when
// a playback copy was discarded. Preserve that decision through pause.
function releaseRecognition(turn: Turn) {
  const rec = turn.recognition;
  if (!rec) return;
  if (rec instanceof LocalSegmentSpeechRecognition)
    turn.handledLive ||= rec.hasHandledLiveAudio();
  turn.recognition = undefined;
  rec.onresult = rec.onerror = rec.onend = null;
  return rec;
}

function detach(turn: Turn) {
  const rec = releaseRecognition(turn);
  if (!rec) return;
  try {
    if (rec.abort) rec.abort();
    else rec.stop();
  } catch {
    // Some native engines have already released the microphone on pagehide.
  }
}

// A normal pause can deliver one last final *after* stop(). Only abort when
// leaving the page or if an engine never signals that it has finished.
function flushSpeech(turn: Turn) {
  const rec = turn.recognition;
  if (!rec) return Promise.resolve();
  // A browser recognizer can clear its active provider inside stop().
  if (rec instanceof LocalSegmentSpeechRecognition)
    turn.handledLive ||= rec.hasHandledLiveAudio();
  return new Promise<void>((resolve) => {
    const { signal } = turn.controller;
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      releaseRecognition(turn);
      resolve();
    };
    const timer = setTimeout(() => {
      detach(turn);
      done();
    }, 1600);
    signal.addEventListener("abort", done, { once: true });
    rec.onend = done;
    try {
      rec.stop();
    } catch {
      detach(turn);
      done();
    }
  });
}

function usablePart(
  item: SegmentSpeechResultItem,
  text: string,
  next: readonly ReadingPageWordDTO[],
) {
  const quality = item.audioQuality;
  const confidence = item[0]?.confidence;
  if (
    quality?.status === "CLIPPING" ||
    quality?.status === "AUDIO_TOO_SHORT" ||
    isImplausibleSpeechSpeed(
      tokenizeVietnameseText(text).length,
      item.speechDurationMs ?? quality?.speechDurationMs,
    )
  )
    return false;
  if (
    quality?.status === "LOW_VOLUME" ||
    !hasUsableBrowserConfidence(confidence)
  ) {
    return matchesQuietCursor(
      text,
      next.map((word) => word.text),
      confidence,
      item.isFinal && quality?.status === "LOW_VOLUME",
    );
  }
  return true;
}

export function useScanReadAlong(
  words: readonly ReadingPageWordDTO[],
  recorder: SpeechRecorder,
  service: SpeechService,
  stopAudio: () => void,
  playback?: Pick<
    SpeechPlayer,
    "matchesRecentPlayback" | "matchesRecentRecording"
  >,
) {
  const { t } = useI18n();
  const [phase, setPhase] = useState<"idle" | "starting" | "live" | "pending">(
    "idle",
  );
  const [micNotice, setMicNotice] = useState<Notice | null>(null);
  const [humEnabled, setHumEnabled] = useState(false);
  const hum = useRef(false);
  const turnRef = useRef<Turn | null>(null);
  const sequence = useRef(0);
  const engine = useMemo(() => new RealtimeAlignmentEngine(words), [words]);
  const [view, setView] = useState<{
    engine: RealtimeAlignmentEngine;
    snapshot: RealtimeAlignmentSnapshot;
  } | null>(null);
  const display = useCallback(
    (snapshot: RealtimeAlignmentSnapshot) => setView({ engine, snapshot }),
    [engine],
  );
  const snapshot =
    view?.engine === engine ? view.snapshot : engine.getSnapshot();

  const cancel = useCallback(() => {
    const turn = turnRef.current;
    if (!turn) return;
    turnRef.current = null;
    detach(turn);
    turn.controller.abort();
    turn.recorder.cancel({ retainStream: false });
  }, []);

  const pauseCapture = useCallback(() => {
    cancel();
    setPhase("idle");
    display(engine.getSnapshot());
    setMicNotice(null);
  }, [cancel, display, engine]);

  useEffect(() => {
    const hidden = () => {
      if (document.hidden) pauseCapture();
    };
    window.addEventListener("pagehide", pauseCapture);
    document.addEventListener("viread:android-background", pauseCapture);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", pauseCapture);
      document.removeEventListener("viread:android-background", pauseCapture);
      document.removeEventListener("visibilitychange", hidden);
      cancel();
    };
  }, [pauseCapture, cancel]);

  function unclear() {
    // After a gap the next words may belong to a different line. Keep an
    // already offered choice until clearer speech or a tap resolves it.
    if (!engine.getSnapshot().lineChoice) engine.markUncertain();
    display(engine.getSnapshot());
    setMicNotice({
      tone: "info",
      message: t("scanInstant.panel.sttEmptyNotice"),
    });
  }

  function accept(text: string, id: string) {
    const before = engine.getSnapshot().rejectedSegmentCount;
    const next = engine.addFinalTranscript(text, id);
    if (next.rejectedSegmentCount !== before) return unclear();
    setMicNotice(null);
    display(next);
  }

  async function start() {
    if (!words.length || turnRef.current || document.hidden) return;
    stopAudio();
    setMicNotice(null);
    setPhase("starting");
    const turn: Turn = {
      id: ++sequence.current,
      controller: new AbortController(),
      recorder,
      sawFinal: false,
      handledLive: false,
      ending: false,
    };
    turnRef.current = turn;
    const active = () =>
      turnRef.current === turn &&
      !turn.controller.signal.aborted &&
      !document.hidden;
    try {
      await recorder.start({ mode: "child-passage" });
    } catch (error) {
      if (!active()) return;
      turnRef.current = null;
      setPhase("idle");
      const denied =
        error instanceof Error &&
        /notallowed|permission|denied/i.test(error.name + error.message);
      setMicNotice({
        tone: "error",
        message: t(
          denied
            ? "scanInstant.panel.micPermissionError"
            : "scanInstant.panel.sttError",
        ),
      });
      return;
    }
    if (!active()) return;
    if (engine.getSnapshot().currentWordId === null) display(engine.reset());
    setPhase("live");
    void preloadReadingVoiceEngines({ warmTts: false }).catch(() => undefined);
    try {
      const track = () => recorder.getStream()?.getAudioTracks?.()[0];
      const Constructor = resolveLocalFirstSpeechRecognitionConstructor(
        window as unknown as RecognitionWindow,
        service,
        () => ({
          sessionId: "instant_scan_readalong",
          // Match only the sound actually played. Keep the private passage
          // out of recognition and use it solely to align what was heard.
          matchesRecentPlayback: playback?.matchesRecentPlayback,
          reduceSteadyHum: hum.current,
        }),
        track,
      );
      if (!Constructor) return;
      const rec = new Constructor();
      turn.recognition = rec;
      rec.lang = "vi-VN";
      rec.continuous = rec.interimResults = true;
      rec.onend = () => {
        if (turn.recognition === rec) releaseRecognition(turn);
      };
      rec.onresult = (event) => {
        if (!active() || turn.recognition !== rec) return;
        let pending = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const item = event.results[i];
          const text = item?.[0]?.transcript?.trim();
          if (!item || !text) continue;
          if (item.isFinal) turn.sawFinal = true;
          const cursor = engine.getSnapshot().currentWordIndex;
          if (
            !usablePart(
              item,
              text,
              cursor < 0 ? [] : words.slice(cursor, cursor + 3),
            )
          ) {
            if (item.isFinal) unclear();
            else display(engine.getSnapshot());
            continue;
          }
          if (item.isFinal) accept(text, turn.id + ":" + (item.segmentId ?? i));
          else pending += " " + text;
        }
        if (pending && !turn.ending) {
          // A preview contains speculative MATCH and DELETE records. Only
          // use its hint layer, never move the confirmed cursor or count.
          const { previewMatchedWordIds } = engine.previewAlignment(
            pending.trim(),
          );
          display({
            ...engine.getSnapshot(),
            lineChoice: undefined,
            previewMatchedWordIds,
          });
        }
      };
      rec.start(track());
    } catch {
      detach(turn);
      // The separately recorded turn can still be transcribed on pause.
    }
  }

  async function pause() {
    const turn = turnRef.current;
    if (!turn || turn.ending) return;
    turn.ending = true;
    setPhase("pending");
    const { signal } = turn.controller;
    try {
      const quality = turn.recorder.getQuality?.();
      const [, audio] = await Promise.all([
        flushSpeech(turn),
        turn.recorder.stop(),
      ]);
      signal.throwIfAborted();
      // Pause is not the end of the page. finish() would mark every unread
      // word as skipped and lose the child's place in the next turn.
      if (turn.sawFinal) return display(engine.getSnapshot());
      if (turn.handledLive) return unclear();
      if (!audio?.size || hasUnusableAudio(quality)) return unclear();
      // A live segment rejected as echo can still reach the stopped recorder.
      if (playback?.matchesRecentRecording) {
        const copy = await playback.matchesRecentRecording(audio);
        signal.throwIfAborted();
        if (copy !== false) return unclear();
      }
      const local = await tryTranscribeWithWarmWasm(audio, { signal });
      signal.throwIfAborted();
      if (!local.handled && !canSendSpeech(audio)) return unclear();
      const result = local.handled
        ? {
            text: local.text,
            language_code: "vi",
            language_probability: null,
            words: null,
          }
        : await service.transcribe(audio, {
            languageCode: "vi",
            source: "instant_scan_readalong",
            signal,
          });
      signal.throwIfAborted();
      if (
        !hasUsableTranscript(result, quality) ||
        isImplausibleSpeechSpeed(
          tokenizeVietnameseText(result.text).length,
          quality?.status === "SPEECH_DETECTED"
            ? quality.speechDurationMs
            : undefined,
        )
      )
        return unclear();
      accept(result.text, "turn-" + turn.id);
    } catch {
      if (!signal.aborted) {
        display(engine.getSnapshot());
        setMicNotice({
          tone: "error",
          message: t("scanInstant.panel.sttError"),
        });
      }
    } finally {
      if (turnRef.current === turn) {
        detach(turn);
        turnRef.current = null;
        setPhase("idle");
      }
    }
  }

  return {
    snapshot,
    chooseLine(choice: ReadingLineChoice, wordId: string) {
      if (turnRef.current?.ending || engine.getSnapshot().lineChoice !== choice)
        return;
      display(engine.chooseLine(choice, wordId));
      setMicNotice(null);
    },
    micNotice,
    humEnabled,
    onHumChange(value: boolean) {
      hum.current = value;
      setHumEnabled(value);
    },
    isRecording: phase === "live",
    busy: phase === "starting" || phase === "pending",
    starting: phase === "starting",
    start,
    pause,
    pauseCapture,
    reset() {
      if (!turnRef.current) {
        display(engine.reset());
        setMicNotice(null);
      }
    },
  };
}
