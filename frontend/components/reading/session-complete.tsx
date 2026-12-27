"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock3,
  FileText,
  Gamepad2,
  Home,
  Mic,
  Sparkles,
  Star,
  Users,
  XCircle,
} from "lucide-react";

import { BookChildHeader } from "@/components/books/book-child-header";
import { ButtonLink } from "@/components/common/button";
import { PaginationBar } from "@/components/common/pagination-bar";
import { ReadingOwl } from "@/components/common/reading-owl";
import { ReadingPassportPanel } from "@/components/dashboard/reading-passport-panel";
import { AssistantHeaderSlot } from "@/components/layout/assistant-header-slot";
import { QuickPracticeLink } from "@/components/layout/quick-practice-link";
import { ProsodyAssessmentCard } from "@/components/reading/prosody-assessment-card";
import { ProsodyBreathingCuesBar } from "@/components/reading/prosody-breathing-cues-bar";
import { SessionReadingReports } from "@/components/reports/session-reading-reports";
import { ReadingAssessmentSummary } from "@/components/reports/reading-assessment-summary";
import { StatusMessage } from "@/components/common/status-message";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { useSpeechPlayer } from "@/hooks/use-speech-player";
import type { ProsodyAnalysisResponse } from "@/lib/api/fluency-prosody-service";
import { isAndroidNativeSpeechAvailable } from "@/lib/reading/native-speech-bridge";
import { getEffectiveTeacherPersona } from "@/lib/reading/session-voice-lock";
import { adaptTextToTeacherPersona } from "@/lib/reading/voice-persona";
import { cn } from "@/lib/utils/cn";
import { useProsodyCoachTranslations } from "@/messages/features/prosody_coach";
import type { ChildProfileDTO } from "@/types/child";
import type { ReadingCompletionSummaryUI } from "@/types/reading";

interface SessionCompleteProps {
  booksHref: string;
  bookId: string;
  startPageId?: string;
  endPageId?: string;
  lastPageId?: string;
  child: ChildProfileDTO;
  sessionId: string;
  summary: ReadingCompletionSummaryUI;
  prosodyResult?: ProsodyAnalysisResponse | null;
  referenceText?: string | null;

  reportState?: "saved" | "no-speech";
}

export function SessionComplete({
  booksHref,
  bookId,
  startPageId,
  endPageId,
  lastPageId,
  child,
  sessionId,
  summary,
  prosodyResult = null,
  referenceText = null,
  reportState = "saved",
}: SessionCompleteProps) {
  const { formatNumber } = useI18n();
  const t = useTranslations("reading");
  const tb = useTranslations("books");
  const tr = useTranslations("reports");
  const tw = useTranslations("difficultWords");
  const tp = useProsodyCoachTranslations();
  const speechPlayer = useSpeechPlayer();
  const speechPlayerRef = useRef(speechPlayer);
  const offeredVoiceRef = useRef(false);
  useEffect(() => {
    speechPlayerRef.current = speechPlayer;
  }, [speechPlayer]);
  useEffect(() => {
    return () => {
      speechPlayerRef.current.stop();
    };
  }, []);
  const [showWordList, setShowWordList] = useState(false);
  const [unassessedPage, setUnassessedPage] = useState(1);
  const [correctWordsPage, setCorrectWordsPage] = useState(1);
  const [mispronouncedWordsPage, setMispronouncedWordsPage] = useState(1);
  const [skippedWordsPage, setSkippedWordsPage] = useState(1);
  const [transcriptsPage, setTranscriptsPage] = useState(1);
  // A transcript alone cannot measure pauses or pitch. Never submit an
  // estimated timeline to the endpoint that persists a child's assessment.
  // Chỉ hiển thị phân tích ngữ điệu đã đo từ âm thanh cho đúng bé và phiên. Lời nhận dạng
  // đơn thuần chưa đủ để kết luận về ngắt nghỉ.
  const prosodyData =
    reportState === "saved" &&
    prosodyResult?.child_id === child.id &&
    prosodyResult.session_id === sessionId &&
    prosodyResult.audio_analyzed &&
    prosodyResult.clauses.some((c) => c.intonation_score !== null) &&
    prosodyResult.clauses.some(
      (c) => c.observed_pause_ms !== null && c.punctuation_kind !== "NONE",
    )
      ? prosodyResult
      : null;

  const WORDS_PAGE_SIZE = 24;
  const ISSUE_WORDS_PAGE_SIZE = 18;
  const TRANSCRIPTS_PAGE_SIZE = 5;
  // So sánh số trang đã khám phá với phạm vi đã chọn
  // để diễn đạt đúng trường hợp bé dừng giữa chừng.
  const rangeWasPartial =
    summary.selected_range_pages !== undefined &&
    summary.selected_range_pages !== null &&
    (summary.pages_explored === null ||
      summary.pages_explored < summary.selected_range_pages);
  const spokenWords = summary.spoken_words ?? [];
  const rereadHref =
    startPageId && endPageId
      ? `/reading-preparation?${new URLSearchParams({ bookId, pageId: startPageId, endPageId })}`
      : `/books/${encodeURIComponent(bookId)}`;
  const transcripts = summary.transcripts ?? [];
  const correctWords = summary.correct_words ?? [];
  const mispronouncedWords = summary.mispronounced_words ?? [];
  const skippedWords = summary.skipped_words ?? [];
  const difficultWordsHref = `/reports/difficult-words?childId=${encodeURIComponent(child.id)}`;
  const prosodySourceText = referenceText?.trim();
  // Khi có đánh giá đã chốt, dùng số từ chưa sửa
  // được và số từ đã hết lượt để đề nghị luyện tiếp.
  const hasDifficultWords = summary.assessment
    ? summary.assessment.unresolved_words > 0 ||
      summary.assessment.skipped_after_retry_limit > 0
    : mispronouncedWords.length > 0 || skippedWords.length > 0;

  useEffect(() => {
    if (
      reportState !== "saved" ||
      !hasDifficultWords ||
      offeredVoiceRef.current
    )
      return;
    if (typeof window === "undefined") return;
    const hasVoiceApi =
      typeof window.AudioContext === "function" ||
      typeof (window as unknown as { webkitAudioContext?: unknown })
        .webkitAudioContext === "function" ||
      isAndroidNativeSpeechAvailable();
    if (!hasVoiceApi) return;
    offeredVoiceRef.current = true;
    const offerText = adaptTextToTeacherPersona(
      "Cô khen con chăm chỉ! Mình ôn lại từng từ một nào!",
      getEffectiveTeacherPersona().gender,
    );
    void speechPlayerRef.current
      .play(offerText, {
        coaching: true,
        cacheScope: "COACHING",
      })
      .catch(() => undefined);
  }, [hasDifficultWords, reportState]);
  const scoredWordCount =
    correctWords.length + mispronouncedWords.length + skippedWords.length;
  const hasWordAssessment =
    summary.correct_words != null ||
    summary.mispronounced_words != null ||
    summary.skipped_words != null;
  const score =
    hasWordAssessment && scoredWordCount > 0
      ? Math.round((correctWords.length / scoredWordCount) * 100)
      : (summary.score ?? null);
  const canPlay = !rangeWasPartial && reportState === "saved";
  const gameHref = `/entertainment/sentence-shooter?${new URLSearchParams({
    book_id: bookId,
    source: "reading-completion",
    reading_session_id: sessionId,
  }).toString()}`;

  return (
    <section className="mx-auto flex min-h-dvh w-full max-w-[1440px] flex-col gap-4 px-4 py-3.5 sm:px-6 sm:py-4">
      <div className="sticky top-0 z-20 flex items-center gap-3 bg-white sm:static sm:rounded-card">
        <div className="min-w-0 flex-1">
          <BookChildHeader
            child={child}
            mobileLabel={t("session.mobileLabel")}
          />
        </div>
        <AssistantHeaderSlot />
      </div>
      <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-4">
        <div className="flex flex-col justify-between gap-4 rounded-card border border-border bg-cream p-4 sm:flex-row sm:items-center sm:p-5">
          <div className="flex min-w-0 items-center gap-3.5">
            <ReadingOwl className="size-16 shrink-0 sm:size-20" />
            <div className="min-w-0">
              <h1 className="book-title text-heading text-ink">
                {rangeWasPartial
                  ? t("complete.savedTitle")
                  : t("complete.completedTitle")}
              </h1>
              {rangeWasPartial ? (
                <p className="mt-1 text-base text-muted">
                  {t("complete.partialSubtitle")}
                </p>
              ) : null}
              {scoredWordCount > 0 ? (
                <p className="mt-1 text-lg font-bold text-pretty text-ink">
                  {t("complete.accuracyDetail", {
                    correct: formatNumber(correctWords.length),
                    total: formatNumber(scoredWordCount),
                  })}
                  {mispronouncedWords.length > 0
                    ? t("complete.attentionSuffix", {
                        count: formatNumber(mispronouncedWords.length),
                      })
                    : ""}
                  {skippedWords.length > 0
                    ? t("complete.skippedSuffix", {
                        count: formatNumber(skippedWords.length),
                      })
                    : ""}
                </p>
              ) : null}
            </div>
          </div>

          {score !== null ? (
            <div className="flex min-w-0 items-center gap-3 rounded-control border border-primary/25 bg-white px-3.5 py-2.5 shadow-2xs">
              <div className="flex size-[4.75rem] shrink-0 items-center justify-center rounded-full bg-primary text-2xl font-extrabold tabular-nums text-white shadow-sm">
                {score}%
              </div>
              <div className="min-w-0">
                <p className="text-sm font-bold text-primary">
                  {t("complete.firstPassAccuracy")}
                </p>
                <p className="text-base font-extrabold text-ink">
                  {score >= 90
                    ? t("complete.ratingHigh")
                    : score >= 70
                      ? t("complete.ratingMedium")
                      : t("complete.ratingLow")}
                </p>
                <div
                  className="mt-0.5 flex items-center gap-1"
                  aria-label={t("complete.starsAria", {
                    stars: score >= 90 ? 3 : score >= 70 ? 2 : 1,
                  })}
                >
                  <Star className="size-3.5 fill-amber-400 text-amber-500" />
                  <Star
                    className={cn(
                      "size-3.5",
                      score >= 70
                        ? "fill-amber-400 text-amber-500"
                        : "fill-amber-100 text-amber-200",
                    )}
                  />
                  <Star
                    className={cn(
                      "size-3.5",
                      score >= 90
                        ? "fill-amber-400 text-amber-500"
                        : "fill-amber-100 text-amber-200",
                    )}
                  />
                </div>
              </div>
            </div>
          ) : null}
        </div>

        <div
          className={cn(
            "grid min-w-0 grid-cols-1 gap-2",
            canPlay ? "sm:grid-cols-3" : "sm:grid-cols-2",
          )}
          data-testid="reading-next-actions"
        >
          {canPlay ? <QuickPracticeLink primary childId={child.id} /> : null}
          <ButtonLink
            className="min-h-12 min-w-0 px-3 py-2 [overflow-wrap:anywhere]"
            href={rereadHref}
            size="compact"
            variant={canPlay ? "outline" : "primary"}
          >
            <BookOpen aria-hidden="true" className="size-4 shrink-0" />
            {t("complete.rereadAction")}
          </ButtonLink>
          <ButtonLink
            className="min-h-12 min-w-0 px-3 py-2 [overflow-wrap:anywhere]"
            href={booksHref}
            size="compact"
            variant="outline"
          >
            {t("complete.readAnotherAction")}
            <ArrowRight
              aria-hidden="true"
              className="viread-rtl-flip size-4 shrink-0"
            />
          </ButtonLink>
        </div>

        <div
          className={cn(
            "grid grid-cols-2 items-stretch gap-3",
            summary.selected_range_pages !== undefined &&
              summary.selected_range_pages !== null
              ? "sm:grid-cols-4"
              : "sm:grid-cols-3",
          )}
        >
          <div className="flex flex-col items-center justify-start rounded-card border border-border bg-white px-3 py-2.5 text-center">
            <Clock3 aria-hidden="true" className="size-4.5 text-purple-ink" />
            <p className="mt-1 text-xl font-extrabold tabular-nums text-ink">
              {summary.duration_minutes === null
                ? t("complete.notRecorded")
                : t("complete.durationMinutes", {
                    minutes: formatNumber(summary.duration_minutes),
                  })}
            </p>
            <p className="mt-0.5 text-sm font-semibold text-muted">
              {t("complete.durationLabel")}
            </p>
          </div>
          {summary.selected_range_pages !== undefined &&
          summary.selected_range_pages !== null ? (
            <div className="flex flex-col items-center justify-start rounded-card border border-border bg-white px-3 py-2.5 text-center">
              <BookOpen
                aria-hidden="true"
                className="size-4.5 text-purple-ink"
              />
              <p className="mt-1 text-xl font-extrabold tabular-nums text-ink">
                {tb("catalog.pagesCount", {
                  count: summary.selected_range_pages,
                })}
              </p>
              <p className="mt-0.5 text-sm font-semibold text-muted">
                {t("complete.pagesInRangeLabel")}
              </p>
            </div>
          ) : null}
          <div className="flex flex-col items-center justify-start rounded-card border border-border bg-white px-3 py-2.5 text-center">
            <CheckCircle2
              aria-hidden="true"
              className="size-4.5 text-purple-ink"
            />
            <p className="mt-1 text-xl font-extrabold tabular-nums text-ink">
              {summary.pages_explored === null
                ? t("complete.notRecorded")
                : tb("catalog.pagesCount", { count: summary.pages_explored })}
            </p>
            <p className="mt-0.5 text-sm font-semibold text-muted">
              {t("complete.pagesCompletedLabel")}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowWordList((prev) => !prev)}
            aria-expanded={showWordList}
            className="group flex cursor-pointer flex-col items-center justify-start rounded-card border border-primary/30 bg-white px-3 py-2.5 text-center transition-colors hover:bg-sky/30 focus:outline-none focus:ring-2 focus:ring-primary"
          >
            <Star
              aria-hidden="true"
              className="size-4.5 text-purple-ink transition-transform group-hover:scale-110"
            />
            <span className="mt-1 text-xl font-extrabold tabular-nums text-ink">
              {summary.practiced_words === null
                ? t("complete.notRecorded")
                : t("complete.practicedWords", {
                    count: formatNumber(summary.practiced_words),
                  })}
            </span>
            <span className="mt-0.5 inline-flex items-center gap-1 text-sm font-bold text-purple-ink group-hover:underline">
              {showWordList ? (
                <>
                  {t("complete.collapseDetails")}{" "}
                  <ChevronUp aria-hidden="true" className="size-4 shrink-0" />
                </>
              ) : (
                <>
                  {t("complete.viewSpokenWords")}{" "}
                  <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
                </>
              )}
            </span>
          </button>
        </div>

        {hasDifficultWords ? (
          <div
            className="flex flex-col items-center justify-between gap-2.5 rounded-card border border-primary/35 bg-sky/40 px-4 py-2.5 text-center sm:flex-row sm:text-start"
            data-testid="practice-difficult-words-banner"
          >
            <p className="text-base font-bold text-ink">{tw("title")}</p>
            <ButtonLink
              className="min-h-11 px-4 py-2 shadow-sm sm:w-auto"
              data-testid="practice-difficult-words-cta"
              href={difficultWordsHref}
              size="compact"
              variant="outline"
            >
              <Sparkles aria-hidden="true" className="size-4 shrink-0" />
              {tw("item.practiceAction")}
              <ArrowRight
                aria-hidden="true"
                className="viread-rtl-flip size-4 shrink-0"
              />
            </ButtonLink>
          </div>
        ) : null}

        {/* Loading the detailed report must not move the practice link under a child's finger. */}
        {reportState === "saved" ? (
          <SessionReadingReports
            allowDelete={false}
            collapseTranscript
            sessionId={sessionId}
            showAssessment={!summary.assessment}
          />
        ) : (
          <StatusMessage tone="info">
            {tr("sessions.readingReports.emptySavedNote")}
          </StatusMessage>
        )}

        <ReadingAssessmentSummary assessment={summary.assessment} collapsible />

        {showWordList && (
          <section
            className="rounded-card border border-border bg-white p-4 sm:p-5"
            data-testid="spoken-words-container"
          >
            <header className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
              <div className="flex items-center gap-2">
                <Mic aria-hidden="true" className="size-5 text-purple-ink" />
                <h2 className="text-base font-extrabold text-ink sm:text-lg">
                  {t("complete.sttResultsTitle")}
                </h2>
              </div>
              <span className="rounded-full border border-purple/50 bg-purple px-3 py-0.5 text-xs font-semibold text-purple-ink">
                {t("complete.recognizedWordsBadge", {
                  count: formatNumber(spokenWords.length),
                })}
              </span>
            </header>

            {spokenWords.length > 0 ||
            correctWords.length > 0 ||
            mispronouncedWords.length > 0 ||
            skippedWords.length > 0 ? (
              <div className="space-y-3.5">
                {!hasWordAssessment && spokenWords.length > 0
                  ? (() => {
                      const totalUnassessedPages = Math.max(
                        1,
                        Math.ceil(spokenWords.length / WORDS_PAGE_SIZE),
                      );
                      const safeUnassessedPage = Math.min(
                        Math.max(1, unassessedPage),
                        totalUnassessedPages,
                      );
                      const unassessedStart =
                        (safeUnassessedPage - 1) * WORDS_PAGE_SIZE;
                      const visibleSpoken = spokenWords.slice(
                        unassessedStart,
                        unassessedStart + WORDS_PAGE_SIZE,
                      );
                      return (
                        <div>
                          <p className="mb-2 text-sm text-muted">
                            {t("complete.unassessedOnlyLabel")}
                          </p>
                          <div
                            className="viread-learning-content flex flex-wrap gap-2"
                            dir="ltr"
                            lang="vi"
                          >
                            {visibleSpoken.map((word, index) => (
                              <span
                                key={`${word}-${unassessedStart + index}`}
                                className="rounded-full border border-border bg-white px-3 py-1 text-sm text-ink"
                              >
                                {word}
                              </span>
                            ))}
                          </div>
                          <PaginationBar
                            ariaLabel={t("complete.sttResultsTitle")}
                            className="mt-2.5"
                            compact
                            onPageChange={setUnassessedPage}
                            page={safeUnassessedPage}
                            pageSize={WORDS_PAGE_SIZE}
                            total={spokenWords.length}
                          />
                        </div>
                      );
                    })()
                  : null}
                {correctWords.length > 0 &&
                  (() => {
                    const totalCorrectPages = Math.max(
                      1,
                      Math.ceil(correctWords.length / WORDS_PAGE_SIZE),
                    );
                    const safeCorrectPage = Math.min(
                      Math.max(1, correctWordsPage),
                      totalCorrectPages,
                    );
                    const correctStart =
                      (safeCorrectPage - 1) * WORDS_PAGE_SIZE;
                    const visibleCorrect = correctWords.slice(
                      correctStart,
                      correctStart + WORDS_PAGE_SIZE,
                    );
                    return (
                      <div>
                        <p className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-muted">
                          <CheckCircle2 className="size-4 text-emerald-600" />
                          <span>
                            {t("complete.correctWordsTitle", {
                              count: formatNumber(correctWords.length),
                            })}
                          </span>
                        </p>
                        <div
                          className="viread-learning-content flex flex-wrap gap-1.5"
                          dir="ltr"
                          lang="vi"
                        >
                          {visibleCorrect.map((word, idx) => (
                            <span
                              key={`${word}-${correctStart + idx}`}
                              className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-white px-3 py-1 text-lg font-bold text-ink shadow-2xs transition-colors hover:bg-emerald-50/50"
                            >
                              <CheckCircle2
                                aria-hidden="true"
                                className="size-3.5 shrink-0 text-success-ink"
                              />
                              {word}
                            </span>
                          ))}
                        </div>
                        <PaginationBar
                          ariaLabel={t("complete.correctWordsTitle", {
                            count: formatNumber(correctWords.length),
                          })}
                          className="mt-2.5"
                          compact
                          onPageChange={setCorrectWordsPage}
                          page={safeCorrectPage}
                          pageSize={WORDS_PAGE_SIZE}
                          total={correctWords.length}
                        />
                      </div>
                    );
                  })()}

                {mispronouncedWords.length > 0 &&
                  (() => {
                    const totalMispronouncedPages = Math.max(
                      1,
                      Math.ceil(
                        mispronouncedWords.length / ISSUE_WORDS_PAGE_SIZE,
                      ),
                    );
                    const safeMispronouncedPage = Math.min(
                      Math.max(1, mispronouncedWordsPage),
                      totalMispronouncedPages,
                    );
                    const mispronouncedStart =
                      (safeMispronouncedPage - 1) * ISSUE_WORDS_PAGE_SIZE;
                    const visibleMispronounced = mispronouncedWords.slice(
                      mispronouncedStart,
                      mispronouncedStart + ISSUE_WORDS_PAGE_SIZE,
                    );
                    return (
                      <div className="rounded-control border border-rose-200 bg-rose-50/60 p-3.5">
                        <p className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-danger">
                          <AlertCircle className="size-4 text-rose-600" />
                          <span>
                            {t("complete.mispronouncedWordsTitle", {
                              count: formatNumber(mispronouncedWords.length),
                            })}
                          </span>
                        </p>
                        <div
                          className="viread-learning-content flex flex-wrap gap-1.5"
                          dir="ltr"
                          lang="vi"
                        >
                          {visibleMispronounced.map((word, idx) => (
                            <span
                              key={`${word}-${mispronouncedStart + idx}`}
                              className="inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-white px-3 py-1 text-lg font-bold text-rose-800 shadow-2xs"
                            >
                              <XCircle
                                aria-hidden="true"
                                className="size-3.5 shrink-0 text-rose-600"
                              />
                              {word}
                            </span>
                          ))}
                        </div>
                        <PaginationBar
                          ariaLabel={t("complete.mispronouncedWordsTitle", {
                            count: formatNumber(mispronouncedWords.length),
                          })}
                          className="mt-2.5"
                          compact
                          onPageChange={setMispronouncedWordsPage}
                          page={safeMispronouncedPage}
                          pageSize={ISSUE_WORDS_PAGE_SIZE}
                          total={mispronouncedWords.length}
                        />
                      </div>
                    );
                  })()}

                {skippedWords.length > 0 &&
                  (() => {
                    const totalSkippedPages = Math.max(
                      1,
                      Math.ceil(skippedWords.length / ISSUE_WORDS_PAGE_SIZE),
                    );
                    const safeSkippedPage = Math.min(
                      Math.max(1, skippedWordsPage),
                      totalSkippedPages,
                    );
                    const skippedStart =
                      (safeSkippedPage - 1) * ISSUE_WORDS_PAGE_SIZE;
                    const visibleSkipped = skippedWords.slice(
                      skippedStart,
                      skippedStart + ISSUE_WORDS_PAGE_SIZE,
                    );
                    return (
                      <div className="rounded-control border border-amber-200 bg-amber-50/60 p-3.5">
                        <p className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-warning">
                          <AlertCircle className="size-4 text-amber-700" />
                          <span>
                            {t("complete.skippedWordsTitle", {
                              count: formatNumber(skippedWords.length),
                            })}
                          </span>
                        </p>
                        <div
                          className="viread-learning-content flex flex-wrap gap-1.5"
                          dir="ltr"
                          lang="vi"
                        >
                          {visibleSkipped.map((word, idx) => (
                            <span
                              key={`${word}-${skippedStart + idx}`}
                              className="inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-white px-3 py-1 text-lg font-bold text-amber-900 shadow-2xs"
                            >
                              <AlertCircle
                                aria-hidden="true"
                                className="size-3.5 shrink-0 text-amber-700"
                              />
                              {word}
                            </span>
                          ))}
                        </div>
                        <PaginationBar
                          ariaLabel={t("complete.skippedWordsTitle", {
                            count: formatNumber(skippedWords.length),
                          })}
                          className="mt-2.5"
                          compact
                          onPageChange={setSkippedWordsPage}
                          page={safeSkippedPage}
                          pageSize={ISSUE_WORDS_PAGE_SIZE}
                          total={skippedWords.length}
                        />
                      </div>
                    );
                  })()}

                {transcripts.length > 0 &&
                  (() => {
                    const totalTranscriptPages = Math.max(
                      1,
                      Math.ceil(transcripts.length / TRANSCRIPTS_PAGE_SIZE),
                    );
                    const safeTranscriptsPage = Math.min(
                      Math.max(1, transcriptsPage),
                      totalTranscriptPages,
                    );
                    const transcriptsStart =
                      (safeTranscriptsPage - 1) * TRANSCRIPTS_PAGE_SIZE;
                    const visibleTranscripts = transcripts.slice(
                      transcriptsStart,
                      transcriptsStart + TRANSCRIPTS_PAGE_SIZE,
                    );
                    return (
                      <div>
                        <p className="mb-1.5 text-sm font-semibold text-muted">
                          {t("complete.micSentencesTitle")}
                        </p>
                        <div className="space-y-1.5">
                          {visibleTranscripts.map((transcriptItem, idx) => (
                            <div
                              key={transcriptsStart + idx}
                              className="viread-learning-content rounded-lg border border-border bg-white/80 px-3 py-1.5 text-lg leading-relaxed text-ink"
                              dir="ltr"
                              lang="vi"
                            >
                              &ldquo;{transcriptItem}&rdquo;
                            </div>
                          ))}
                        </div>
                        <PaginationBar
                          ariaLabel={t("complete.micSentencesTitle")}
                          className="mt-2.5"
                          compact
                          onPageChange={setTranscriptsPage}
                          page={safeTranscriptsPage}
                          pageSize={TRANSCRIPTS_PAGE_SIZE}
                          total={transcripts.length}
                        />
                      </div>
                    );
                  })()}
              </div>
            ) : (
              <div className="py-4 text-center">
                <p className="text-body font-medium text-ink">
                  {t("complete.emptyTitle")}
                </p>
                <p className="mt-1 text-xs text-muted">
                  {t("complete.emptyBody")}
                </p>
              </div>
            )}
          </section>
        )}

        {prosodyData ? (
          <ProsodyAssessmentCard result={prosodyData} />
        ) : prosodySourceText ? (
          <div data-testid="session-prosody-guide" className="space-y-2">
            <p className="text-sm text-muted">{tp("insufficientAudio")}</p>
            <ProsodyBreathingCuesBar text={prosodySourceText} />
          </div>
        ) : null}

        <ReadingPassportPanel
          allowParentRecording={false}
          childAlias={child.alias}
          childId={child.id}
          collapsible
          defaultExpanded={false}
        />

        {lastPageId || startPageId ? (
          <div
            className="mx-auto w-full max-w-[440px] rounded-card border border-primary/25 bg-sky/40 p-4 text-center"
            data-testid="multimodal-bridge-panel"
          >
            <p className="text-lg font-extrabold text-primary-hover">
              {t("multimodalBridge.title")}
            </p>
            <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
              <ButtonLink
                className="w-auto"
                href={`/entertainment/picture-description?${new URLSearchParams(
                  {
                    childId: child.id,
                    bookId,
                    pageId: (lastPageId ?? startPageId)!,
                  },
                ).toString()}`}
                size="compact"
                variant="secondary"
              >
                {t("multimodalBridge.pictureCta")}
              </ButtonLink>
              <ButtonLink
                className="w-auto"
                href={`/entertainment/sentence-shooter?${new URLSearchParams({
                  childId: child.id,
                  bookId,
                  pageId: (lastPageId ?? startPageId)!,
                }).toString()}`}
                size="compact"
                variant="secondary"
              >
                {t("multimodalBridge.shooterCta")}
              </ButtonLink>
            </div>
          </div>
        ) : null}

        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-2 pt-0.5">
          {!rangeWasPartial ? (
            <ButtonLink
              className="min-h-11 px-3 py-2"
              href={gameHref}
              size="compact"
              variant="secondary"
            >
              <Gamepad2 aria-hidden="true" className="size-4 shrink-0" />
              {t("complete.playGameAction")}
            </ButtonLink>
          ) : null}
          <ButtonLink
            className="min-h-11 px-3 py-2"
            href={`/sessions/${sessionId}`}
            size="compact"
            variant="outline"
          >
            <Users aria-hidden="true" className="size-4 shrink-0" />
            {t("complete.viewWithParentAction")}
          </ButtonLink>
          {reportState === "saved" ? (
            <ButtonLink
              className="min-h-11 px-3 py-2"
              href={`/sessions/${sessionId}/report`}
              size="compact"
              variant="outline"
            >
              <FileText aria-hidden="true" className="size-4 shrink-0" />
              {t("complete.viewReportAction")}
            </ButtonLink>
          ) : null}
          <ButtonLink
            className="min-h-11 px-3 py-2"
            href="/dashboard"
            size="compact"
            variant="quiet"
          >
            <Home aria-hidden="true" className="size-4 shrink-0" />
            {t("complete.goHomeAction")}
          </ButtonLink>
        </div>
      </div>
    </section>
  );
}
