"use client";

import { Mic, Pause, Play, RotateCcw, Square, Volume2, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/common/button";
import { StatusMessage } from "@/components/common/status-message";
import { PhonicsLessonCard } from "@/components/reading/phonics-lesson-card";
import { ReadingComfort } from "@/components/reading/reading-comfort";
import { ReadingLinePicker } from "@/components/reading/reading-line-picker";
import { useScanReadAlong } from "@/hooks/use-scan-read-along";
import { useI18n } from "@/hooks/use-i18n";
import { useSpeechPlayer, type SpeechPlayer } from "@/hooks/use-speech-player";
import {
  useSpeechRecorder,
  type SpeechRecorder,
} from "@/hooks/use-speech-recorder";
import {
  createSpeechService,
  type SpeechService,
} from "@/lib/api/speech-service";
import {
  buildPhonicsLesson,
  type PhonicsLessonPlan,
} from "@/lib/reading/phonics-lesson";
import { hydrateTeacherVoiceFromChildProfile } from "@/lib/reading/session-voice-lock";
import {
  isInterruptedPlayback,
  wasPlaybackCancelled,
} from "@/lib/reading/playback-interruption";
import { normalizeVietnameseWord } from "@/lib/reading/vietnamese-text";
import { cn } from "@/lib/utils/cn";
import type { ChildProfileDTO } from "@/types/child";
import type { ReadingPageWordDTO } from "@/types/reading";

export interface ScannedReadAlongWord extends ReadingPageWordDTO {
  readonly line_index: number;
}

function scannedPage(rawText: string) {
  const words: ScannedReadAlongWord[] = [];
  // Standalone dashes, dialogue quotes and ellipses belong on screen but
  // must never become scored words or shift the speech cursor.
  const lines = rawText
    .normalize("NFC")
    .trim()
    .split(/\r\n?|\n/u)
    .map((line, line_index) =>
      line
        .trim()
        .split(/\s+/u)
        .filter(Boolean)
        .map((token) => {
          if (!normalizeVietnameseWord(token)) return token;
          const word: ScannedReadAlongWord = {
            word_id: "scan-word-" + words.length,
            word_index: words.length,
            line_index,
            text: token,
            bbox: [0.05, 0.05, 0.1, 0.05],
          };
          words.push(word);
          return word;
        }),
    );
  return { words, lines };
}

export function tokenizeScannedTextToWords(rawText: string) {
  return scannedPage(rawText).words;
}

export interface InstantScanReadAlongPanelProps {
  readonly ocrText: string;
  readonly ownerId?: string | null;
  readonly child?: ChildProfileDTO | null;
  readonly speechPlayerOverride?: SpeechPlayer;
  readonly speechRecorderOverride?: SpeechRecorder;
  readonly speechServiceOverride?: SpeechService;
  readonly onClose?: () => void;
}

export function InstantScanReadAlongPanel({
  ocrText,
  ownerId = null,
  child = null,
  speechPlayerOverride,
  speechRecorderOverride,
  speechServiceOverride,
  onClose,
}: InstantScanReadAlongPanelProps) {
  const { t, formatNumber } = useI18n();
  const defaultPlayer = useSpeechPlayer({ autoWarmup: false });
  const defaultRecorder = useSpeechRecorder();
  const defaultSpeechService = useMemo(() => createSpeechService(), []);

  const speechPlayer = speechPlayerOverride ?? defaultPlayer;
  const speechRecorder = speechRecorderOverride ?? defaultRecorder;
  const speechService = speechServiceOverride ?? defaultSpeechService;

  const comfortOutlet = useRef<HTMLDivElement>(null);
  const [large, setLarge] = useState(false);
  const [ttsWordIndex, setTtsWordIndex] = useState<number | null>(null);
  const [ttsMode, setTtsMode] = useState<
    "idle" | "passage" | "word" | "phonics"
  >("idle");
  const [ttsError, setTtsError] = useState<
    | "unavailable"
    | {
        readonly run: number;
        readonly mode: "passage" | "word" | "phonics";
      }
    | null
  >(null);
  const interrupted =
    ttsError && typeof ttsError !== "string" ? ttsError : null;

  const [selectedWordIndex, setSelectedWordIndex] = useState<number | null>(
    null,
  );
  const [phonicsStepIndex, setPhonicsStepIndex] = useState<number | null>(null);
  const [phonicsUnitIndex, setPhonicsUnitIndex] = useState<number | null>(null);
  const { words, lines: linesOfWords } = useMemo(
    () => scannedPage(ocrText),
    [ocrText],
  );
  const surface = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ node: HTMLElement; top: number } | null>(null);
  const resizePrint = useCallback((value: boolean) => {
    const page = surface.current;
    if (page) {
      const bounds = page.getBoundingClientRect();
      const node = Array.from(
        page.querySelectorAll<HTMLElement>("[data-scan-index]"),
      ).find((word) => {
        const rect = word.getBoundingClientRect();
        return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
      });
      if (node)
        anchor.current = {
          node,
          top: node.getBoundingClientRect().top - bounds.top,
        };
    }
    setLarge(value);
  }, []);
  useLayoutEffect(() => {
    const page = surface.current;
    const saved = anchor.current;
    anchor.current = null;
    if (page && saved && page.contains(saved.node)) {
      page.scrollTop +=
        saved.node.getBoundingClientRect().top -
        page.getBoundingClientRect().top -
        saved.top;
    }
  }, [large]);

  // Respect the child's configured AI teacher voice preference
  useEffect(() => {
    if (child) {
      hydrateTeacherVoiceFromChildProfile(child);
    }
  }, [child]);

  const effectiveSelectedWordIndex =
    selectedWordIndex !== null && selectedWordIndex < words.length
      ? selectedWordIndex
      : null;
  const selectedWord =
    effectiveSelectedWordIndex !== null
      ? (words[effectiveSelectedWordIndex] ?? null)
      : null;

  // Only teach spellings that the local rule set can derive from the
  // approved word. Keep an unfamiliar word intact and its context private.
  const activePhonicsLesson = useMemo<PhonicsLessonPlan | null>(() => {
    if (!selectedWord) return null;
    return buildPhonicsLesson(selectedWord.text);
  }, [selectedWord]);

  const PHONICS_AUTO_HIDE_DELAY_MS = 1800;
  const [isPhonicsAutoHiding, setIsPhonicsAutoHiding] = useState(false);
  const phonicsAutoHideTimerRef = useRef<number | null>(null);
  const playback = useRef(0);
  const invalidatePlayback = useCallback(() => {
    playback.current++;
  }, []);
  const selectedWordIndexRef = useRef(selectedWordIndex);
  useEffect(() => {
    selectedWordIndexRef.current = selectedWordIndex;
  }, [selectedWordIndex]);

  const clearPhonicsAutoHideTimer = useCallback(() => {
    if (phonicsAutoHideTimerRef.current !== null) {
      window.clearTimeout(phonicsAutoHideTimerRef.current);
      phonicsAutoHideTimerRef.current = null;
    }
    setIsPhonicsAutoHiding(false);
  }, []);

  useEffect(() => {
    return () => {
      invalidatePlayback();
      if (phonicsAutoHideTimerRef.current !== null) {
        window.clearTimeout(phonicsAutoHideTimerRef.current);
        phonicsAutoHideTimerRef.current = null;
      }
    };
  }, [invalidatePlayback]);

  const stopPlayer = speechPlayer.stop;
  const stopForListening = speechPlayer.stopForListening ?? stopPlayer;
  const stopPlayback = useCallback(
    (stop: () => void) => {
      invalidatePlayback();
      clearPhonicsAutoHideTimer();
      stop();
      setTtsError(null);
      setTtsWordIndex(null);
      setPhonicsStepIndex(null);
      setPhonicsUnitIndex(null);
      setTtsMode("idle");
    },
    [clearPhonicsAutoHideTimer, invalidatePlayback],
  );
  const handleStopAudio = useCallback(
    () => stopPlayback(stopPlayer),
    [stopPlayback, stopPlayer],
  );

  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) handleStopAudio();
    };
    window.addEventListener("pagehide", handleStopAudio);
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("viread:android-background", handleStopAudio);
    return () => {
      window.removeEventListener("pagehide", handleStopAudio);
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener(
        "viread:android-background",
        handleStopAudio,
      );
    };
  }, [handleStopAudio]);

  const {
    snapshot: alignmentSnapshot,
    chooseLine,
    micNotice,
    isRecording,
    busy: isTranscribing,
    starting,
    start: handleStartMic,
    pause: handleStopMic,
    pauseCapture,
    reset: handleResetAlignment,
    humEnabled,
    onHumChange,
  } = useScanReadAlong(
    words,
    speechRecorder,
    speechService,
    () => stopPlayback(stopForListening),
    speechPlayer,
  );

  const sourceRef = useRef({ words, ownerId, childId: child?.id });
  useLayoutEffect(() => {
    const previous = sourceRef.current;
    if (
      previous.words === words &&
      previous.ownerId === ownerId &&
      previous.childId === child?.id
    )
      return;
    sourceRef.current = { words, ownerId, childId: child?.id };
    handleStopAudio();
    pauseCapture();
    handleResetAlignment();
    setSelectedWordIndex(null);
  }, [
    child?.id,
    handleStopAudio,
    handleResetAlignment,
    ownerId,
    pauseCapture,
    words,
  ]);

  const handlePlayPassage = useCallback(async () => {
    const cleanPassage = ocrText.normalize("NFC").trim();
    if (!cleanPassage || words.length === 0) return;

    const run = ++playback.current;
    pauseCapture();
    clearPhonicsAutoHideTimer();
    setSelectedWordIndex(null);
    setTtsError(null);
    setPhonicsStepIndex(null);
    setTtsMode("passage");

    try {
      const wordStrings = words.map((w) => w.text);
      await speechPlayer.playWithWordTimings(
        wordStrings,
        {
          text: cleanPassage,
          isPrivateBook: true,
          cacheScope: "PRIVATE",
          onWordChange: (index) => {
            if (playback.current !== run) return;
            setTtsWordIndex(index >= 0 && index < words.length ? index : null);
          },
          onEnded: () => {
            if (playback.current !== run) return;
            setTtsWordIndex(null);
            setTtsMode("idle");
          },
        },
        async () => {
          if (playback.current !== run) return;
          await speechPlayer.play(cleanPassage, {
            utteranceKind: "page_sample",
            isPrivateBook: true,
            cacheScope: "PRIVATE",
            onEnded: () => {
              if (playback.current !== run) return;
              setTtsWordIndex(null);
              setTtsMode("idle");
            },
          });
        },
      );
    } catch (err) {
      if (playback.current !== run) return;
      setTtsWordIndex(null);
      setTtsMode("idle");
      if (wasPlaybackCancelled(err)) return;
      setTtsError(
        isInterruptedPlayback(err) ? { run, mode: "passage" } : "unavailable",
      );
    }
  }, [ocrText, speechPlayer, pauseCapture, clearPhonicsAutoHideTimer, words]);

  const handleSelectWord = useCallback(
    (index: number) => {
      handleStopAudio();
      setTtsError(null);
      setSelectedWordIndex(index);
    },
    [handleStopAudio],
  );

  const handlePlaySelectedWord = useCallback(async () => {
    if (!selectedWord) return;
    const run = ++playback.current;
    pauseCapture();
    clearPhonicsAutoHideTimer();
    setTtsError(null);
    setPhonicsStepIndex(null);
    setTtsMode("word");
    try {
      await speechPlayer.play(selectedWord.text, {
        wordSample: true,
        isPrivateBook: true,
        cacheScope: "PRIVATE",
        onEnded: () => {
          if (playback.current === run) setTtsMode("idle");
        },
      });
    } catch (err) {
      if (playback.current !== run) return;
      setTtsMode("idle");
      if (wasPlaybackCancelled(err)) return;
      setTtsError(
        isInterruptedPlayback(err) ? { run, mode: "word" } : "unavailable",
      );
    }
  }, [selectedWord, speechPlayer, pauseCapture, clearPhonicsAutoHideTimer]);

  const handlePlaySelectedPhonics = useCallback(async () => {
    if (!activePhonicsLesson || !activePhonicsLesson.supported) return;
    const manualRequestAt = performance.now();
    const run = ++playback.current;
    const expectedIndex = selectedWordIndex;
    clearPhonicsAutoHideTimer();
    pauseCapture();
    setTtsError(null);
    setPhonicsStepIndex(null);
    setPhonicsUnitIndex(null);
    setTtsMode("phonics");
    try {
      await speechPlayer.playPhonicsLesson(activePhonicsLesson, {
        manualRequestAt,
        isPrivateBook: true,
        cacheScope: "PRIVATE",
        onStepChange: (stepIndex) => {
          if (playback.current !== run) return;
          setPhonicsStepIndex(stepIndex);
          setPhonicsUnitIndex(null);
        },
        onUnitChange: (_stepIndex, unitIndex) => {
          if (playback.current === run) setPhonicsUnitIndex(unitIndex);
        },
        onEnded: () => {
          if (playback.current !== run) return;
          setPhonicsStepIndex(null);
          setTtsMode("idle");
        },
      });
      if (playback.current !== run) return;
      setPhonicsStepIndex(null);
      setTtsMode("idle");
      if (selectedWordIndexRef.current === expectedIndex) {
        setIsPhonicsAutoHiding(true);
        phonicsAutoHideTimerRef.current = window.setTimeout(() => {
          phonicsAutoHideTimerRef.current = null;
          setIsPhonicsAutoHiding(false);
          if (selectedWordIndexRef.current === expectedIndex) {
            setSelectedWordIndex(null);
          }
        }, PHONICS_AUTO_HIDE_DELAY_MS);
      }
    } catch (err) {
      if (playback.current !== run) return;
      setPhonicsStepIndex(null);
      setPhonicsUnitIndex(null);
      setTtsMode("idle");
      if (wasPlaybackCancelled(err)) return;
      setTtsError(
        isInterruptedPlayback(err) ? { run, mode: "phonics" } : "unavailable",
      );
    }
  }, [
    activePhonicsLesson,
    clearPhonicsAutoHideTimer,
    selectedWordIndex,
    speechPlayer,
    pauseCapture,
  ]);

  function replayInterrupted() {
    if (
      !interrupted ||
      playback.current !== interrupted.run ||
      document.hidden ||
      isRecording ||
      isTranscribing
    )
      return;
    if (interrupted.mode === "passage") void handlePlayPassage();
    else if (interrupted.mode === "word") void handlePlaySelectedWord();
    else void handlePlaySelectedPhonics();
  }

  const matchedCount = useMemo(() => {
    let count = 0;
    for (const word of words) {
      const state = alignmentSnapshot.statusByWordId.get(word.word_id);
      if (state?.status === "MATCH" || state?.status === "REPEATED") {
        count += 1;
      }
    }
    return count;
  }, [alignmentSnapshot, words]);

  const hasAlignmentActivity = alignmentSnapshot.statusByWordId.size > 0;
  const follow =
    ttsWordIndex ??
    (isRecording
      ? alignmentSnapshot.currentWordIndex
      : effectiveSelectedWordIndex);
  useLayoutEffect(() => {
    const page = surface.current;
    if (!page || follow == null || follow < 0) return;
    const node = page.querySelector<HTMLElement>(
      '[data-scan-index="' + follow + '"]',
    );
    if (!node) return;
    const { top, bottom } = page.getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    if (rect.top < top || rect.bottom > bottom) {
      page.scrollTop += rect.top - top - page.clientHeight * 0.25;
    }
  }, [follow, large, effectiveSelectedWordIndex]);
  const isPassagePlaying = ttsMode === "passage" && speechPlayer.isPlaying;
  const isPassagePaused = ttsMode === "passage" && speechPlayer.isPaused;

  return (
    <section
      aria-label={t("scanInstant.panel.regionAria")}
      className="flex max-h-[97dvh] min-w-0 flex-col gap-2.5 rounded-3xl bg-white p-3 sm:gap-3 sm:p-5"
      data-testid="instant-scan-readalong-panel"
    >
      <div className="flex shrink-0 items-center justify-between gap-2">
        <div>
          <h3 className="text-lg font-extrabold text-ink sm:text-xl">
            {t("scanInstant.panel.heading")}
          </h3>
          <p className="mt-0.5 text-sm leading-5 text-muted">
            {t("scanInstant.panel.wordTapHint")}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {ownerId && child?.id ? (
            <ReadingComfort
              scope={{ ownerId, childId: child.id }}
              outlet={comfortOutlet}
              canEnlarge={!large}
              enlarge={() => {
                resizePrint(true);
                return () => resizePrint(false);
              }}
              humEnabled={humEnabled}
              onHumChange={onHumChange}
            />
          ) : null}
          {onClose ? (
            <button
              aria-label={t("scanInstant.panel.closePanel")}
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-control border border-border bg-white px-2.5 text-xs font-semibold text-ink hover:bg-canvas focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
              onClick={() => {
                handleStopAudio();
                pauseCapture();
                onClose();
              }}
              type="button"
            >
              <X aria-hidden="true" className="size-4" />
            </button>
          ) : null}
        </div>
      </div>

      <div ref={comfortOutlet} className="empty:hidden" />
      {interrupted ? (
        <p role="status" className="shrink-0 text-sm font-semibold text-ink">
          {t("speech.playback.partialPlayback")}
        </p>
      ) : null}
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {interrupted ? (
          <Button
            className="min-h-12 w-auto flex-1 basis-32 px-2"
            onClick={replayInterrupted}
            disabled={isTranscribing}
          >
            <Volume2 aria-hidden="true" className="size-5" />
            {t("reading.comprehension.replayAudio")}
          </Button>
        ) : !isPassagePlaying ? (
          <Button
            className="min-h-12 w-auto flex-1 basis-32 px-2 text-sm sm:text-base"
            data-testid="instant-scan-listen-ai-btn"
            disabled={words.length === 0 || isTranscribing}
            onClick={() => void handlePlayPassage()}
            variant="secondary"
          >
            <Volume2 aria-hidden="true" className="size-5" />
            {t("scanInstant.panel.listenPassage")}
          </Button>
        ) : (
          <>
            <Button
              className="min-h-12 w-auto flex-1 basis-32 px-2 text-sm sm:text-base"
              onClick={() =>
                isPassagePaused
                  ? void speechPlayer.resume()
                  : speechPlayer.pause()
              }
              variant="secondary"
            >
              {isPassagePaused ? (
                <>
                  <Play aria-hidden="true" className="size-5" />
                  {t("scanInstant.panel.resumePassage")}
                </>
              ) : (
                <>
                  <Pause aria-hidden="true" className="size-5" />
                  {t("scanInstant.panel.pausePassage")}
                </>
              )}
            </Button>
            <Button
              className="min-h-12 w-auto flex-1 basis-32 px-2 text-sm sm:text-base"
              onClick={handleStopAudio}
              variant="secondary"
            >
              <Square aria-hidden="true" className="size-4" />
              {t("scanInstant.panel.stopPassage")}
            </Button>
          </>
        )}

        {!isRecording ? (
          <Button
            className="min-h-12 w-auto flex-1 basis-32 px-2 text-sm sm:text-base"
            data-testid="instant-scan-mic-start-btn"
            disabled={words.length === 0 || isTranscribing}
            onClick={() => void handleStartMic()}
            variant="primary"
          >
            <Mic aria-hidden="true" className="size-5" />
            {starting
              ? t("scanInstant.panel.starting")
              : isTranscribing
                ? t("scanInstant.panel.transcribing")
                : hasAlignmentActivity && alignmentSnapshot.currentWordId
                  ? t("scanInstant.panel.resumeMic")
                  : t("scanInstant.panel.startMic")}
          </Button>
        ) : (
          <Button
            className="min-h-12 w-auto flex-1 basis-32 bg-teal-800 px-2 text-sm text-white hover:bg-teal-900 sm:text-base"
            data-testid="instant-scan-mic-stop-btn"
            onClick={() => void handleStopMic()}
          >
            <Square aria-hidden="true" className="size-4" />
            {t("scanInstant.panel.stopMic")}
          </Button>
        )}

        {hasAlignmentActivity && !isRecording && !isTranscribing ? (
          <Button
            className="min-h-12 w-auto flex-1 basis-32 px-2 text-sm sm:text-base"
            data-testid="instant-scan-reset-alignment-btn"
            onClick={handleResetAlignment}
            variant="secondary"
          >
            <RotateCcw aria-hidden="true" className="size-4" />
            {t("scanInstant.panel.resetAlignment")}
          </Button>
        ) : null}
      </div>

      {alignmentSnapshot.lineChoice && !isTranscribing && ttsMode === "idle" ? (
        <ReadingLinePicker
          choice={alignmentSnapshot.lineChoice}
          listening={isRecording}
          getIsSpeaking={speechRecorder.getIsSpeaking}
          onChoose={(wordId) => {
            if (alignmentSnapshot.lineChoice)
              chooseLine(alignmentSnapshot.lineChoice, wordId);
          }}
        />
      ) : isRecording ? (
        <p
          aria-live="polite"
          className="flex items-center gap-2 rounded-xl border border-primary/30 bg-sky/70 px-3.5 py-2.5 text-sm font-semibold text-primary"
          data-testid="instant-scan-live-listening"
        >
          <Mic aria-hidden="true" className="size-4 shrink-0 animate-pulse" />
          {t("scanInstant.panel.liveListeningHint")}
        </p>
      ) : null}

      {/* Interactive word-by-word surface */}
      <div
        ref={surface}
        className="viread-learning-content flex min-h-36 min-w-0 flex-col gap-3 overflow-y-auto overscroll-contain rounded-2xl border border-border bg-cream/50 p-2 sm:p-4"
        data-testid="instant-scan-words-surface"
        dir="ltr"
        lang="vi"
      >
        {linesOfWords.map((lineWords, lineIdx) => (
          <div
            className="flex shrink-0 flex-wrap items-baseline gap-x-1 gap-y-2 leading-relaxed"
            key={`scan-line-${lineIdx}`}
          >
            {lineWords.map((word, position) => {
              if (typeof word === "string") {
                return (
                  <span
                    key={"literal-" + position}
                    className={cn(
                      "max-w-full font-bold text-ink [overflow-wrap:anywhere]",
                      large ? "text-2xl sm:text-3xl" : "text-lg sm:text-xl",
                    )}
                  >
                    {word}
                  </span>
                );
              }
              const wordState = alignmentSnapshot.statusByWordId.get(
                word.word_id,
              );
              const isPreviewMatch =
                alignmentSnapshot.previewMatchedWordIds.has(word.word_id);
              const isMatched = wordState?.status === "MATCH";
              const isRepeated = wordState?.status === "REPEATED";
              const isCurrentCursor =
                isRecording && alignmentSnapshot.currentWordId === word.word_id;
              const isTtsActive = ttsWordIndex === word.word_index;
              const isSelectedForPhonics =
                effectiveSelectedWordIndex === word.word_index;

              const visualStatus = isTtsActive
                ? "tts-active"
                : isMatched
                  ? "matched"
                  : isRepeated
                    ? "repeated"
                    : isPreviewMatch
                      ? "preview"
                      : isCurrentCursor
                        ? "current"
                        : "idle";

              return (
                <button
                  aria-pressed={isSelectedForPhonics}
                  className={cn(
                    "inline-flex min-h-11 min-w-10 max-w-full items-center justify-center rounded-xl border px-1 py-1.5 font-bold [overflow-wrap:anywhere] transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary",
                    large ? "text-2xl sm:text-3xl" : "text-lg sm:text-xl",
                    isTtsActive
                      ? "scale-[1.03] border-primary bg-primary text-white shadow-sm"
                      : isMatched
                        ? "border-emerald-300 bg-emerald-100 text-emerald-950"
                        : isRepeated
                          ? "border-teal-300 bg-teal-100 text-teal-950"
                          : isPreviewMatch
                            ? "border-transparent bg-sky text-ink"
                            : isCurrentCursor
                              ? "border-primary bg-sky text-primary ring-2 ring-primary/30"
                              : "border-transparent text-ink hover:border-primary/40 hover:bg-sky/50",
                    isSelectedForPhonics &&
                      !isTtsActive &&
                      "ring-2 ring-primary",
                  )}
                  data-testid={`instant-scan-word-${word.word_index}`}
                  data-scan-index={word.word_index}
                  data-word-status={visualStatus}
                  key={word.word_id}
                  onClick={() => handleSelectWord(word.word_index)}
                  type="button"
                >
                  {word.text}
                </button>
              );
            })}
          </div>
        ))}
      </div>

      {/* Alignment feedback summary */}
      {matchedCount > 0 ? (
        <div
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50/75 px-4 py-3 text-sm"
          data-testid="instant-scan-alignment-summary"
        >
          <span className="font-extrabold text-emerald-950">
            {t("scanInstant.panel.summaryProgress", {
              matched: formatNumber(matchedCount),
              total: formatNumber(words.length),
            })}
          </span>
          <span className="text-emerald-900">
            {matchedCount === words.length
              ? t("scanInstant.panel.summaryGreat")
              : t("scanInstant.panel.summaryKeepGoing")}
          </span>
        </div>
      ) : null}

      {ttsError === "unavailable" ? (
        <StatusMessage title="" tone="error">
          {t("scanInstant.panel.ttsError")}
        </StatusMessage>
      ) : null}

      {micNotice ? (
        <StatusMessage
          title=""
          tone={micNotice.tone === "error" ? "error" : "info"}
        >
          {micNotice.message}
        </StatusMessage>
      ) : null}

      {/* Vietnamese Grade-1 Phonics breakdown card when any word is tapped */}
      {activePhonicsLesson ? (
        <div className="max-h-[42dvh] shrink-0 overflow-y-auto overscroll-contain">
          <PhonicsLessonCard
            key={selectedWord?.word_id}
            activeStepIndex={phonicsStepIndex}
            activeUnitIndex={phonicsUnitIndex}
            autoHideDurationMs={PHONICS_AUTO_HIDE_DELAY_MS}
            childId={child?.id ?? null}
            childGrade={child?.grade}
            childAlias={child?.alias}
            compact
            onBeforeGlossaryPlay={pauseCapture}
            glossaryCaptureActive={isRecording || isTranscribing}
            glossarySpeechPlayer={speechPlayer}
            isAutoHiding={isPhonicsAutoHiding}
            isPlayingPhonics={ttsMode === "phonics"}
            isPreparing={
              ttsMode === "phonics" && speechPlayer.state === "loading"
            }
            isPlayingWord={ttsMode === "word" && speechPlayer.isPlaying}
            lesson={activePhonicsLesson}
            onClose={() => {
              handleStopAudio();
              setSelectedWordIndex(null);
            }}
            onPlayPhonics={() => void handlePlaySelectedPhonics()}
            onPlayWord={() => void handlePlaySelectedWord()}
            onStopAudio={handleStopAudio}
            onUserInteract={clearPhonicsAutoHideTimer}
          />
        </div>
      ) : null}
    </section>
  );
}
