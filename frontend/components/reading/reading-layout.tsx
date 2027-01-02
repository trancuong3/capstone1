"use client";

import {
  ArrowLeft,
  BookOpen,
  CircleHelp,
  LoaderCircle,
  Volume2,
} from "lucide-react";
import Link from "next/link";
import { useMemo, useState, type ReactNode, type RefObject } from "react";

import type { BookDetailDTO } from "@/types/book";
import { reviewedArtworkPath } from "@/lib/api/reviewed-page-image";
import type { ReadingViewMode } from "@/lib/reading/reading-focus";
import type { ChildProfileDTO } from "@/types/child";
import { BookCover } from "@/components/books/book-cover";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { BookPageViewer } from "@/components/reading/book-page-viewer";
import {
  ReadingCompanionBubble,
  type CompanionBubbleState,
} from "@/components/reading/reading-companion-bubble";
import { ReadingControls } from "@/components/reading/reading-controls";
import { ReadingProgress } from "@/components/reading/reading-progress";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import type { ReadingPageDTO, ReadingPageWordDTO } from "@/types/reading";
import type { ComparisonResult } from "@/lib/api/comparison-service";
import type { LucBatWordAnnotation } from "@/lib/reading/luc-bat-cadence";
import type { RealtimeAlignmentSnapshot } from "@/lib/reading/realtime-alignment";
import { cn } from "@/lib/utils/cn";

export type RetryFeedback =
  | "waiting"
  | "preparing-microphone"
  | "playing-instruction"
  | "playing-sample"
  | "listening"
  | "processing"
  | "correct"
  | "incorrect"
  | "not-recognized"
  | "awaiting-choice"
  | "completed-retry"
  | "input-quiet"
  | "input-noise"
  | "input-clipped"
  | "input-missing"
  | "microphone-unavailable"
  | "speech-unavailable"
  | "audio-unavailable"
  | "page-unavailable"
  | "save-error";

interface ReadingLayoutProps {
  selfCorrectedWordIds?: ReadonlySet<string>;
  unresolvedWordIds?: ReadonlySet<string>;
  uncertainWordIds?: ReadonlySet<string>;
  progressLabel?: string;
  audioLevel?: number;
  bookTitle: string;
  book?: BookDetailDTO;
  child?: ChildProfileDTO;
  onChoosePage?: () => void;
  children?: ReactNode;
  previewSnapshot?: RealtimeAlignmentSnapshot | null;
  controlsDisabled?: boolean;
  countdown?: number | null;
  correctWordIds?: Set<string>;
  currentWordId: string | null;
  currentWordText?: string | null;
  exitHref: string;
  onExit?: () => void;
  /** Optional voice settings control shown in the controls bar. */
  voiceSettings?: ReactNode;
  isCurrentWordMispronounced?: boolean;
  isListening: boolean;
  isMicRecording?: boolean;
  isPageTransitioning?: boolean;
  retryMode?: boolean;
  manualRetry?: boolean;
  retryFocusKey?: string | null;
  onSkipRetryWord?: () => void;
  retryWordPosition?: number;
  retryWordCount?: number;
  retryFeedback?: RetryFeedback;
  onRetryRead?: () => void;
  onRetryMicrophonePermission?: () => void;
  onRetrySave?: () => void;
  retryRecording?: ReactNode;
  retryContextPhrase?: string | null;
  isPlayingSample?: boolean;
  isSamplePaused?: boolean;
  onToggleSamplePause?: () => void;
  isReadingWord?: boolean;
  isSpeaking?: boolean;
  latestTranscript?: string | null;
  mispronouncedWordIds?: Set<string>;
  onFinish: () => void;
  onHelp: () => void;
  onPause: () => void;
  onReadSample?: () => void;
  onReadWord?: () => void;
  onSpellWord?: () => void;
  onPrefetchSpellWord?: () => void;
  phonicsPanel?: ReactNode;
  sentenceReinforcementPanel?: ReactNode;
  onToggleListening?: () => void;
  onWordClick?: (word: ReadingPageWordDTO) => void;
  onRefreshPageImage?: (pageId: string) => Promise<string | null | undefined>;
  page: ReadingPageDTO;
  comparisonResult?: ComparisonResult | null;
  spokenWords?: Set<string>;
  skippedWordIds?: Set<string>;
  repeatedWordIds?: Set<string>;
  hesitationWordIds?: Set<string>;
  assistedWordIds?: ReadonlySet<string>;
  companionBubble?: CompanionBubbleState | null;
  isCompanionSpeaking?: boolean;
  onDismissCompanion?: () => void;
  readingMode?: ReadingViewMode | null;
  onReadingModeChange?: (mode: ReadingViewMode) => void;
  lucBatAnnotations?: ReadonlyMap<string, LucBatWordAnnotation> | null;
  /** Optional compact page-range / navigation strip rendered inside the top band. */
  topBar?: ReactNode;
  comfortControl?: ReactNode;
  comfortOutlet?: RefObject<HTMLDivElement | null>;
  focusSize?: number;
  onFocusSize?: (size: number) => void;
  /** Single-row mobile (< 768px) top bar replacing desktop header + topBar. */
  mobileTopBar?: ReactNode;
  /** Non-blocking feedback banner docked cleanly above reading controls. */
  feedbackBanner?: ReactNode;
  /** Show the next action in place of scrollable hints after losing audio focus. */
  playbackRecovery?: ReactNode;
}

// Thanh tiến độ phản ánh các từ trên trang đang mở. Màn đọc quản lý việc xác nhận trang và
// lưu kết quả của cả phiên.
export function ReadingLayout({
  selfCorrectedWordIds,
  unresolvedWordIds,
  uncertainWordIds,
  progressLabel,
  audioLevel,
  bookTitle,
  book,
  child,
  onChoosePage,
  children,
  controlsDisabled = false,
  countdown = null,
  correctWordIds,
  currentWordId,
  currentWordText,
  exitHref,
  onExit,
  voiceSettings,
  isCurrentWordMispronounced = false,
  isListening,
  isMicRecording = false,
  isPageTransitioning = false,
  retryMode = false,
  manualRetry = false,
  retryFocusKey = null,
  onSkipRetryWord,
  retryWordPosition = 0,
  retryWordCount = 0,
  retryFeedback = "waiting",
  onRetryRead,
  onRetryMicrophonePermission,
  onRetrySave,
  retryRecording,
  retryContextPhrase,
  isPlayingSample = false,
  isSamplePaused = false,
  onToggleSamplePause,
  isReadingWord = false,
  latestTranscript,
  mispronouncedWordIds,
  onFinish,
  onHelp,
  onPause,
  onReadSample,
  onReadWord,
  onSpellWord,
  onPrefetchSpellWord,
  phonicsPanel,
  sentenceReinforcementPanel,
  onToggleListening,
  onWordClick,
  onRefreshPageImage,
  page,
  comparisonResult,
  spokenWords,
  skippedWordIds,
  repeatedWordIds,
  hesitationWordIds,
  assistedWordIds,
  companionBubble = null,
  isCompanionSpeaking = false,
  onDismissCompanion,
  readingMode,
  onReadingModeChange,
  lucBatAnnotations = null,
  previewSnapshot,
  topBar,
  comfortControl,
  comfortOutlet,
  focusSize,
  onFocusSize,
  mobileTopBar,
  feedbackBanner,
  playbackRecovery,
}: ReadingLayoutProps) {
  const { formatNumber } = useI18n();
  const t = useTranslations("reading");
  const tc = useTranslations("child");
  const manualChoice =
    manualRetry &&
    (retryFeedback === "awaiting-choice" ||
      retryFeedback === "microphone-unavailable" ||
      retryFeedback === "waiting");
  const inputHint =
    retryFeedback === "input-quiet"
      ? t("layout.retryInputQuiet")
      : retryFeedback === "input-noise"
        ? t("layout.retryInputNoise")
        : retryFeedback === "input-clipped"
          ? t("layout.retryInputClipped")
          : retryFeedback === "input-missing"
            ? t("layout.retryInputMissing")
            : null;
  const isMobile = useIsMobileViewport();
  // Microphone levels can change several times a second on a long page.
  const readCount = useMemo(() => {
    let count = 0;
    for (const word of page.words) {
      if (
        correctWordIds?.has(word.word_id) ||
        mispronouncedWordIds?.has(word.word_id)
      )
        count++;
    }
    return count;
  }, [page.words, correctWordIds, mispronouncedWordIds]);
  const [internalReadingMode, setInternalReadingMode] =
    useState<ReadingViewMode | null>(null);
  const activeReadingMode =
    readingMode !== undefined ? readingMode : internalReadingMode;
  const handleReadingModeChange = onReadingModeChange ?? setInternalReadingMode;
  const focused =
    activeReadingMode === "FOCUS" && page.words.length > 0 && !retryMode;
  const pageHasVerifiedIllustration =
    page.illustration_text_free === true &&
    Boolean(
      book
        ? reviewedArtworkPath(book.id, page.illustration_url, page)
        : page.illustration_url,
    );
  const resolvedInitialReadingMode: ReadingViewMode | undefined =
    activeReadingMode ??
    (pageHasVerifiedIllustration ? "ILLUSTRATED" : undefined);
  const suppressSecondaryBanners = Boolean(phonicsPanel) && !retryMode;
  const showCompanionBubble =
    !retryMode &&
    !suppressSecondaryBanners &&
    !isPlayingSample &&
    !isReadingWord &&
    !(isCompanionSpeaking && companionBubble?.mood === "celebrating") &&
    Boolean(companionBubble) &&
    !sentenceReinforcementPanel;
  const hasStatusBanner =
    retryMode ||
    countdown !== null ||
    isPlayingSample ||
    isReadingWord ||
    (!suppressSecondaryBanners &&
      !showCompanionBubble &&
      isMicRecording &&
      isCurrentWordMispronounced);
  const hasFeedbackPanel =
    hasStatusBanner ||
    Boolean(feedbackBanner) ||
    Boolean(sentenceReinforcementPanel) ||
    Boolean(phonicsPanel) ||
    showCompanionBubble;
  const isReadingFocusActive =
    isMicRecording &&
    !phonicsPanel &&
    !retryMode &&
    !sentenceReinforcementPanel;

  return (
    <section
      data-latest-transcript={latestTranscript ?? undefined}
      data-reading-focus={isReadingFocusActive ? "active" : "idle"}
      className="relative mx-auto flex min-h-0 w-full max-w-[1200px] flex-1 flex-col gap-1 px-2.5 pt-1 sm:gap-2 sm:px-5 sm:pt-2"
    >
      {isMobile ? (
        <header
          data-reading-topbar="true"
          className="@container flex min-h-12 shrink-0 flex-wrap items-center gap-0.5 border-b border-border/70 pb-1"
        >
          {mobileTopBar ?? (
            <div className="flex w-full min-w-0 flex-wrap items-center gap-0.5">
              <Link
                aria-label={t("layout.exitAria")}
                className="inline-flex size-11 shrink-0 items-center justify-center rounded-control text-ink focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-primary hover:bg-sky"
                href={exitHref}
                onClick={
                  onExit
                    ? (event) => {
                        event.preventDefault();
                        onExit();
                      }
                    : undefined
                }
              >
                <ArrowLeft
                  aria-hidden="true"
                  className="viread-rtl-flip size-5 shrink-0"
                />
              </Link>
              <div className="min-w-0 flex-1 px-1">
                {child ? (
                  <p className="truncate text-xs font-bold text-primary">
                    {child.alias} ·{" "}
                    {tc("switcher.gradeLabel", { grade: child.grade })}
                  </p>
                ) : null}
                {progressLabel ? (
                  <p className="truncate text-xs tabular-nums text-muted">
                    {progressLabel}
                  </p>
                ) : null}
              </div>
              {onSpellWord && (currentWordText || page.words.length > 0) ? (
                <button
                  type="button"
                  aria-label={t("layout.phonicsAria")}
                  onClick={onSpellWord}
                  onPointerEnter={onPrefetchSpellWord}
                  onFocus={onPrefetchSpellWord}
                  disabled={controlsDisabled}
                  className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-control border border-primary/30 bg-sky/60 px-2.5 text-xs font-semibold text-primary hover:bg-sky disabled:opacity-55"
                >
                  <Volume2 aria-hidden="true" className="size-4 shrink-0" />
                  <span>{t("layout.phonicsLabel")}</span>
                </button>
              ) : null}
              <button
                type="button"
                aria-label={t("layout.tutorAria")}
                onClick={onHelp}
                disabled={controlsDisabled || retryMode}
                className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-control px-2.5 text-xs font-semibold text-ink hover:bg-sky disabled:opacity-55"
              >
                <CircleHelp aria-hidden="true" className="size-4.5 shrink-0" />
                <span>{t("layout.tutorLabel")}</span>
              </button>
            </div>
          )}
        </header>
      ) : (
        <>
          <header className="flex h-10 shrink-0 flex-nowrap items-center gap-1.5 sm:h-auto sm:gap-2.5">
            <div className="flex shrink-0 items-center">
              <Link
                aria-label={t("layout.exitAria")}
                className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-control px-1.5 text-xs font-semibold text-ink focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-primary hover:bg-sky sm:h-11 sm:min-h-11 sm:min-w-12 sm:gap-2 sm:px-3 sm:text-label"
                href={exitHref}
                onClick={
                  onExit
                    ? (event) => {
                        event.preventDefault();
                        onExit();
                      }
                    : undefined
                }
              >
                <ArrowLeft
                  aria-hidden="true"
                  className="viread-rtl-flip size-5 shrink-0 sm:size-5"
                />
                <span className="hidden sm:inline">{t("layout.back")}</span>
              </Link>
            </div>
            <div className="me-auto min-w-0">
              {child && (
                <p className="truncate text-xs font-bold text-primary sm:text-sm">
                  {child.alias} ·{" "}
                  {tc("switcher.gradeLabel", { grade: child.grade })}
                </p>
              )}
              {!topBar && progressLabel && (
                <p className="truncate text-xs tabular-nums text-muted sm:text-sm">
                  {progressLabel}
                </p>
              )}
            </div>
            {onSpellWord && (currentWordText || page.words.length > 0) ? (
              <button
                type="button"
                aria-label={t("layout.phonicsAria")}
                onClick={onSpellWord}
                onPointerEnter={onPrefetchSpellWord}
                onFocus={onPrefetchSpellWord}
                disabled={controlsDisabled}
                className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-control border border-primary/30 bg-sky/60 px-2 text-xs font-semibold text-primary hover:bg-sky disabled:opacity-55 sm:min-h-11 sm:gap-2 sm:px-3 sm:text-sm"
              >
                <Volume2 aria-hidden="true" className="size-4 shrink-0" />
                <span>
                  <span className="hidden sm:inline">
                    {t("layout.phonicsPrefix")}
                  </span>
                  {t("layout.phonicsLabel")}
                </span>
              </button>
            ) : null}
            <button
              type="button"
              aria-label={t("layout.tutorAria")}
              onClick={onHelp}
              disabled={controlsDisabled || retryMode}
              className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-control px-2 text-xs font-semibold text-ink hover:bg-sky disabled:opacity-55 sm:min-h-11 sm:min-w-11 sm:gap-2 sm:px-3 sm:text-sm"
            >
              <CircleHelp
                aria-hidden="true"
                className="size-4.5 shrink-0 sm:size-5"
              />
              <span>{t("layout.tutorLabel")}</span>
            </button>
            {comfortControl}
          </header>

          {topBar ? (
            <div data-reading-topbar="true" className="shrink-0">
              {topBar}
            </div>
          ) : null}
        </>
      )}

      <section
        aria-label={t("layout.bookPageAria")}
        className="flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <BookPageViewer
          title={bookTitle}
          bookId={book?.id}
          ownerId={child?.parent_id}
          childId={child?.id}
          illustrationUrl={page.illustration_url ?? null}
          illustrationTextFree={pageHasVerifiedIllustration}
          initialReadingMode={resolvedInitialReadingMode}
          omitHeaderOnMobile={isMobile}
          readingMode={activeReadingMode}
          controlledFocusSize={focusSize}
          onControlledFocusSize={onFocusSize}
          focusFollowing={isMicRecording || isPlayingSample || retryMode}
          focusSettings={
            focused && (voiceSettings || (onChoosePage && !isMobile)) ? (
              <div className="flex min-w-0 flex-wrap items-center gap-1">
                {voiceSettings ? (
                  <div className="flex min-w-0">{voiceSettings}</div>
                ) : null}
                {!isMobile && onChoosePage ? (
                  <button
                    type="button"
                    onClick={onChoosePage}
                    disabled={controlsDisabled}
                    aria-label={t("controls.choosePageAria")}
                    className="inline-flex min-h-11 items-center gap-1 rounded-control px-2 text-sm font-semibold text-ink hover:bg-sky focus-visible:outline-3 focus-visible:outline-primary disabled:opacity-55"
                  >
                    <BookOpen aria-hidden="true" className="size-5" />
                    {t("controls.choosePage")}
                  </button>
                ) : null}
              </div>
            ) : null
          }
          onReadingModeChange={handleReadingModeChange}
          illustration={
            book && (
              <BookCover
                book={book}
                hero
                className="reader-cover-art shrink-0"
              />
            )
          }
          selfCorrectedWordIds={selfCorrectedWordIds}
          unresolvedWordIds={unresolvedWordIds}
          uncertainWordIds={uncertainWordIds}
          activeRetryWordId={
            retryMode && retryFeedback !== "correct" ? currentWordId : null
          }
          correctWordIds={correctWordIds}
          currentWordId={currentWordId}
          isTransitioning={isPageTransitioning}
          mispronouncedWordIds={mispronouncedWordIds}
          onRefreshImageUrl={onRefreshPageImage}
          onWordClick={onWordClick}
          page={page}
          previewSnapshot={previewSnapshot}
          retryMode={retryMode}
          retryFocusKey={retryFocusKey}
          spokenWords={spokenWords}
          skippedWordIds={skippedWordIds}
          repeatedWordIds={repeatedWordIds}
          hesitationWordIds={hesitationWordIds}
          assistedWordIds={assistedWordIds}
          comparisonResult={comparisonResult}
          lucBatAnnotations={lucBatAnnotations}
        />
      </section>

      {/* Keep the top of the page still when a camera message appears.
          The reading pane already follows its active word on resize. */}
      <div className="shrink-0 empty:hidden" ref={comfortOutlet} />
      <div
        data-reading-dock="true"
        className="reading-dock relative -mx-2.5 px-2.5 pt-1 pb-[max(0.375rem,env(safe-area-inset-bottom))] sm:-mx-5 sm:px-5 sm:pt-2 sm:pb-1.5"
      >
        {playbackRecovery ? (
          <div
            className="mx-auto mb-1 w-full max-w-[1008px]"
            data-reading-feedback="true"
          >
            {playbackRecovery}
          </div>
        ) : hasFeedbackPanel ? (
          <div
            data-reading-feedback="true"
            className={cn(
              "mx-auto mb-1 w-full max-w-[1104px] space-y-1 overflow-y-auto overscroll-contain has-[[data-reading-line-picker]]:max-h-[calc(42dvh+4rem)] sm:mb-1.5 sm:space-y-1.5",
              phonicsPanel && !retryMode
                ? "max-h-[min(42dvh,max(12rem,26dvh))] sm:max-h-[27dvh]"
                : retryMode
                  ? "max-h-[24dvh] sm:max-h-[30dvh]"
                  : sentenceReinforcementPanel
                    ? "max-h-[26dvh] sm:max-h-[27dvh]"
                    : "max-h-[14dvh] sm:max-h-[18dvh]",
            )}
          >
            {retryMode ? (
              <div
                className={cn(
                  "mx-auto w-full max-w-[1008px] items-center gap-2 rounded-card border border-border bg-white px-3 py-1.5 sm:gap-3 sm:px-4 sm:py-2",
                  inputHint
                    ? "grid grid-cols-2 sm:grid-cols-[1fr_auto_auto]"
                    : "flex flex-wrap",
                )}
                aria-live="polite"
              >
                {inputHint || manualChoice ? (
                  <div className="col-span-2 flex min-w-0 flex-1 items-center gap-2 sm:col-span-1">
                    <span
                      className="viread-learning-content max-w-[38%] rounded-control bg-warning-surface px-2 py-1 text-base font-extrabold text-ink [overflow-wrap:anywhere]"
                      lang="vi"
                      dir="ltr"
                    >
                      <span className="sr-only">
                        {t("layout.retryWordSrPrefix")}
                      </span>
                      {currentWordText}
                    </span>
                    <p className="min-w-0 flex-1 text-sm font-semibold leading-snug text-ink">
                      {manualChoice ? t("layout.retryManual") : inputHint}
                    </p>
                  </div>
                ) : (
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-primary">
                      {t("layout.retryHeader", {
                        current: formatNumber(retryWordPosition),
                        total: formatNumber(retryWordCount),
                      })}
                    </p>

                    <p className="mt-1 break-words text-base font-bold text-ink">
                      {retryFeedback === "preparing-microphone"
                        ? t("layout.retryStatusPreparingMic")
                        : retryFeedback === "playing-instruction"
                          ? t("layout.retryStatusInstructing")
                          : retryFeedback === "playing-sample"
                            ? t("layout.retryStatusSample")
                            : retryFeedback === "listening"
                              ? isMicRecording
                                ? t("layout.retryStatusListening")
                                : t("layout.retryStatusEnablingMic")
                              : retryFeedback === "processing"
                                ? t("layout.retryStatusChecking")
                                : retryFeedback === "correct"
                                  ? currentWordId &&
                                    assistedWordIds?.has(currentWordId)
                                    ? t("wordStates.assisted")
                                    : t("layout.retryStatusSelfCorrected")
                                  : retryFeedback === "completed-retry"
                                    ? t("session.continueReadingAction")
                                    : retryFeedback === "awaiting-choice"
                                      ? t("layout.retryStatusUnclear")
                                      : retryFeedback === "incorrect"
                                        ? t("layout.retryStatusIncorrect")
                                        : retryFeedback === "not-recognized"
                                          ? t("layout.retryStatusUnclear")
                                          : retryFeedback ===
                                              "microphone-unavailable"
                                            ? t("layout.retryStatusMicError")
                                            : retryFeedback ===
                                                "speech-unavailable"
                                              ? t(
                                                  "layout.retryStatusSttUnavailable",
                                                )
                                              : retryFeedback ===
                                                  "audio-unavailable"
                                                ? t(
                                                    "layout.retryStatusTtsUnavailable",
                                                  )
                                                : retryFeedback === "save-error"
                                                  ? t(
                                                      "layout.retryStatusSaveError",
                                                    )
                                                  : retryFeedback ===
                                                      "page-unavailable"
                                                    ? null
                                                    : t(
                                                        "layout.retryStatusDefault",
                                                      )}
                    </p>

                    <p
                      className="viread-learning-content mt-1 w-fit max-w-full break-words rounded-control bg-warning-surface px-2.5 py-0.5 text-lg font-extrabold text-ink sm:px-3 sm:py-1 sm:text-xl"
                      dir="ltr"
                      lang="vi"
                    >
                      <span className="sr-only">
                        {t("layout.retryWordSrPrefix")}
                      </span>
                      {currentWordText}
                    </p>

                    {retryContextPhrase ? (
                      <p
                        className="viread-learning-content mt-1 break-words text-sm font-bold text-ink sm:mt-1.5 sm:text-lg"
                        dir="ltr"
                        lang="vi"
                      >
                        {retryContextPhrase}
                      </p>
                    ) : null}
                    {latestTranscript ? (
                      <p
                        className="viread-learning-content mt-1 line-clamp-2 text-sm font-medium text-ink"
                        dir="ltr"
                        lang="vi"
                      >
                        {latestTranscript}
                      </p>
                    ) : null}
                  </div>
                )}
                {onSkipRetryWord ? (
                  <button
                    type="button"
                    disabled={controlsDisabled}
                    onClick={onSkipRetryWord}
                    className="min-h-11 shrink-0 rounded-control border border-border bg-white px-3.5 py-2 text-xs font-semibold text-ink hover:bg-canvas disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    {retryFeedback === "completed-retry" || manualRetry
                      ? t("session.continueReadingAction")
                      : t("layout.skipWord")}
                  </button>
                ) : null}
                {!manualRetry &&
                retryFeedback === "microphone-unavailable" &&
                onRetryMicrophonePermission ? (
                  <button
                    type="button"
                    disabled={controlsDisabled}
                    onClick={onRetryMicrophonePermission}
                    className="min-h-11 shrink-0 rounded-control bg-primary px-3.5 py-2 text-xs font-semibold text-white hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    {t("layout.retryMic")}
                  </button>
                ) : null}
                {!manualRetry &&
                (inputHint ||
                  retryFeedback === "incorrect" ||
                  retryFeedback === "awaiting-choice" ||
                  retryFeedback === "not-recognized" ||
                  retryFeedback === "audio-unavailable" ||
                  retryFeedback === "speech-unavailable") &&
                onRetryRead ? (
                  <button
                    type="button"
                    disabled={controlsDisabled}
                    onClick={onRetryRead}
                    className="min-h-11 shrink-0 rounded-control bg-primary px-3.5 py-2 text-xs font-semibold text-white hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    {t("layout.listenAndRetry")}
                  </button>
                ) : null}
                {retryFeedback === "save-error" && onRetrySave ? (
                  <button
                    type="button"
                    disabled={controlsDisabled}
                    onClick={onRetrySave}
                    className="min-h-11 shrink-0 rounded-control bg-primary px-3.5 py-2 text-xs font-semibold text-white hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    {t("layout.retrySave")}
                  </button>
                ) : null}
                {retryRecording}
              </div>
            ) : countdown !== null ? (
              <div
                role="status"
                className="mx-auto flex w-full max-w-[1008px] items-center justify-center gap-2 rounded-card bg-sky px-3 py-1.5"
              >
                <span
                  aria-hidden="true"
                  className="flex size-9 shrink-0 items-center justify-center rounded-control bg-white text-lg font-extrabold text-primary-hover"
                >
                  {countdown > 0 ? (
                    countdown
                  ) : (
                    <LoaderCircle className="size-5 motion-safe:animate-spin" />
                  )}
                </span>
                <span className="text-base font-bold text-primary-hover">
                  {countdown > 0
                    ? t("layout.countdownReady")
                    : t("layout.retryStatusPreparingMic")}
                </span>
              </div>
            ) : isPlayingSample ? (
              <div className="mx-auto flex w-full max-w-[1008px] items-center justify-between gap-2 rounded-card border border-border bg-white px-2.5 py-1 sm:flex-wrap sm:gap-2.5 sm:px-4 sm:py-2.5">
                <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
                  <Volume2
                    aria-hidden="true"
                    className="size-4 shrink-0 text-primary"
                  />
                  <span className="shrink-0 text-xs font-semibold text-ink sm:text-sm">
                    {t("layout.sampleBannerTitle")}
                  </span>
                  <span className="hidden min-w-0 truncate text-sm text-muted sm:inline">
                    {isSamplePaused
                      ? t("layout.samplePaused")
                      : t("layout.samplePlayingPage")}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
                  {onToggleSamplePause ? (
                    <button
                      type="button"
                      onClick={onToggleSamplePause}
                      className="min-h-11 shrink-0 rounded-control border border-border bg-white px-2.5 py-1 text-xs font-semibold text-ink hover:bg-canvas sm:px-3 sm:text-sm"
                    >
                      {isSamplePaused
                        ? t("layout.resumeSample")
                        : t("layout.pauseSample")}
                    </button>
                  ) : null}
                  {onReadSample ? (
                    <button
                      type="button"
                      onClick={onReadSample}
                      className="min-h-11 shrink-0 rounded-control border border-border bg-white px-2.5 py-1 text-xs font-semibold text-ink hover:bg-canvas sm:px-3 sm:text-sm"
                    >
                      {t("layout.stopSample")}
                    </button>
                  ) : null}
                </div>
              </div>
            ) : isReadingWord ? (
              <div className="mx-auto flex w-full max-w-[1008px] items-center gap-2.5 rounded-xl border border-purple/50 bg-purple px-3 py-1.5">
                <span className="shrink-0 text-xs font-semibold text-purple-ink sm:text-sm">
                  {t("layout.sampleWordButton")}
                </span>
                <p
                  className="viread-learning-content min-w-0 flex-1 truncate text-base font-semibold text-purple-900 sm:text-lg"
                  dir="ltr"
                  lang="vi"
                >
                  &ldquo;{currentWordText || latestTranscript}&rdquo;
                </p>
              </div>
            ) : !suppressSecondaryBanners &&
              isMicRecording &&
              isCurrentWordMispronounced ? (
              <div className="mx-auto flex w-full max-w-[1008px] items-center justify-between gap-3 rounded-xl border border-danger/30 bg-danger-surface px-3.5 py-2">
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <span className="size-2.5 shrink-0 rounded-full bg-danger" />
                  <span className="shrink-0 text-xs font-semibold text-danger sm:text-sm">
                    {t("layout.incorrectWordBannerLabel")}
                  </span>
                  <p className="min-w-0 flex-1 truncate text-sm font-semibold text-rose-950 sm:text-base">
                    {t("layout.retryWordPromptPrefix")}
                    <span
                      className="viread-learning-content underline decoration-2 underline-offset-2"
                      dir="ltr"
                      lang="vi"
                    >
                      {currentWordText}
                    </span>
                    {t("layout.retryWordPromptSuffix")}
                  </p>
                </div>
                {currentWordText && onReadWord ? (
                  <button
                    type="button"
                    onClick={onReadWord}
                    className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-control border border-danger/30 bg-white px-3 py-1 text-xs font-semibold text-danger hover:bg-danger-surface sm:text-sm"
                    title={t("layout.listenTargetWordTitle")}
                  >
                    <>
                      <Volume2 aria-hidden="true" className="size-4" />{" "}
                      {t("controls.samplePage")}
                    </>
                  </button>
                ) : null}
              </div>
            ) : null}

            {sentenceReinforcementPanel ? (
              <div className="mx-auto w-full max-w-[1008px]">
                {sentenceReinforcementPanel}
              </div>
            ) : null}

            {phonicsPanel ? (
              <div
                data-reading-phonics-stage="true"
                className="mx-auto w-full max-w-[1008px]"
              >
                {phonicsPanel}
              </div>
            ) : null}

            {showCompanionBubble && companionBubble ? (
              <ReadingCompanionBubble
                isSpeaking={isCompanionSpeaking}
                onDismiss={onDismissCompanion}
                state={companionBubble}
              />
            ) : null}

            {feedbackBanner ? (
              <div className="mx-auto w-full max-w-[1008px]">
                {feedbackBanner}
              </div>
            ) : null}
          </div>
        ) : null}

        <ReadingControls
          focused={focused}
          openingMic={countdown === 0}
          audioLevel={audioLevel}
          pauseDisabled={controlsDisabled}
          disabled={controlsDisabled}
          isListening={isMicRecording}
          isPlayingSample={isPlayingSample}
          retryMode={retryMode}
          hideListenToggle={
            retryMode &&
            (manualRetry ||
              retryFeedback === "completed-retry" ||
              (retryFeedback === "microphone-unavailable" &&
                !!onRetryMicrophonePermission))
          }
          onFinish={onFinish}
          onHelp={onHelp}
          onPause={onPause}
          onReadSample={onReadSample}
          onSpellWord={
            onSpellWord && (currentWordText || page.words.length > 0)
              ? onSpellWord
              : undefined
          }
          onToggleListening={onToggleListening}
          voiceSettings={voiceSettings}
          onChoosePage={onChoosePage}
        />

        <div
          data-reading-progress-wrap="true"
          className="mt-0.5 [&>div]:flex [&>div]:flex-wrap [&>div]:items-center [&>div]:justify-between [&>div]:gap-x-2 [&>div]:gap-y-0.5 [&>div]:pt-0.5 [&>div]:text-xs sm:mt-1 sm:[&>div]:pt-1 sm:[&>div]:text-sm"
        >
          <ReadingProgress
            isListening={isListening}
            pageNumber={page.page_number}
            wordCount={page.words.length}
            readCount={readCount}
            currentWord={currentWordText}
            latestTranscript={
              !retryMode && !suppressSecondaryBanners && !isReadingWord
                ? latestTranscript
                : null
            }
          />
        </div>
      </div>

      {children}
    </section>
  );
}
