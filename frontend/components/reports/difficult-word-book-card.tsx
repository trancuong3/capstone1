"use client";

import { BookOpen, Check, ChevronDown, Mic, Sparkles } from "lucide-react";
import { useCallback, useState } from "react";

import { BookCover } from "@/components/books/book-cover";
import { Button } from "@/components/common/button";
import { PaginationBar } from "@/components/common/pagination-bar";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import type {
  DifficultWordBookGroup,
  DifficultWordDTO,
  DifficultWordPracticeStatus,
} from "@/types/reports";

interface DifficultWordBookCardProps {
  readonly group: DifficultWordBookGroup;
  readonly onStartBookPractice: (word: DifficultWordDTO) => void;
  readonly onSelectWord: (word: DifficultWordDTO) => void;
}

const CHIP_STYLES: Record<
  DifficultWordPracticeStatus,
  {
    readonly className: string;
    readonly dotClass: string;
    readonly labelKey: string;
  }
> = {
  NOT_PRACTICED: {
    className:
      "border-orange-200 bg-orange-50/90 text-orange-950 hover:border-orange-300 hover:bg-orange-100/90 focus-visible:outline-primary",
    dotClass: "bg-orange-500",
    labelKey: "bookCard.badgeNotPracticed",
  },
  NEEDS_MORE_PRACTICE: {
    className:
      "border-amber-300 bg-warning-surface/90 text-warning hover:border-amber-400 hover:bg-warning-surface focus-visible:outline-primary",
    dotClass: "bg-amber-600",
    labelKey: "bookCard.badgeNeedsMore",
  },
  IN_PROGRESS: {
    className:
      "border-amber-200 bg-cream text-ink hover:border-amber-300 hover:bg-warning-surface/70 focus-visible:outline-primary",
    dotClass: "bg-amber-500",
    labelKey: "bookCard.badgeInProgress",
  },
  COMPLETED: {
    className:
      "border-emerald-300 bg-success-surface text-success-ink hover:border-emerald-400 hover:bg-emerald-100 focus-visible:outline-primary",
    dotClass: "bg-emerald-600",
    labelKey: "bookCard.badgeCompleted",
  },
};

const WORD_CHIPS_PAGE_SIZE = 12;
const DETAIL_WORDS_PAGE_SIZE = 6;

export function DifficultWordBookCard({
  group,
  onStartBookPractice,
  onSelectWord,
}: DifficultWordBookCardProps) {
  const { formatNumber, formatPercent } = useI18n();
  const isMobile = useIsMobileViewport();
  const t = useTranslations("difficultWords");
  const tr = useTranslations("reading");
  const [coverError, setCoverError] = useState(false);
  const [chipsPage, setChipsPage] = useState(1);
  const [detailsPage, setDetailsPage] = useState(1);
  const handleCoverError = useCallback(() => setCoverError(true), []);

  const totalChipPages = Math.max(
    1,
    Math.ceil(group.words.length / WORD_CHIPS_PAGE_SIZE),
  );
  const safeChipsPage = Math.min(Math.max(1, chipsPage), totalChipPages);
  const visibleChipWords = group.words.slice(
    (safeChipsPage - 1) * WORD_CHIPS_PAGE_SIZE,
    safeChipsPage * WORD_CHIPS_PAGE_SIZE,
  );

  const totalDetailPages = Math.max(
    1,
    Math.ceil(group.words.length / DETAIL_WORDS_PAGE_SIZE),
  );
  const safeDetailsPage = Math.min(Math.max(1, detailsPage), totalDetailPages);
  const visibleDetailWords = group.words.slice(
    (safeDetailsPage - 1) * DETAIL_WORDS_PAGE_SIZE,
    safeDetailsPage * DETAIL_WORDS_PAGE_SIZE,
  );

  // Bắt đầu ở từ chưa hoàn thành đầu tiên trong cuốn.
  // Khi đã luyện hết, vẫn cho bé quay lại từ đầu để ôn.
  const firstPendingWord =
    group.words.find((item) => item.practice_status !== "COMPLETED") ??
    group.words[0];
  const allCompleted =
    group.totalWords > 0 && group.completedWords === group.totalWords;
  const clampedProgress = Math.min(
    100,
    Math.max(0, Math.round(group.progressPercent)),
  );
  const progressSummaryLabel = t("bookCard.progressSummary", {
    completed: formatNumber(group.completedWords),
    total: formatNumber(group.totalWords),
  });
  const formattedProgressPercent = formatPercent(clampedProgress, {
    isRatio: false,
    maximumFractionDigits: 0,
  });
  const gradeLabel =
    group.minGrade != null
      ? group.maxGrade != null && group.maxGrade !== group.minGrade
        ? t("bookCard.gradeRange", {
            min: group.minGrade,
            max: group.maxGrade,
          })
        : t("bookCard.gradeSingle", { grade: group.minGrade })
      : null;

  return (
    <article
      className="flex h-full min-w-0 flex-col justify-between gap-4 rounded-3xl border border-border bg-white p-4 shadow-2xs transition-shadow hover:shadow-md sm:gap-5 sm:rounded-card sm:p-6"
      data-book-group={group.key}
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-start gap-3.5 sm:gap-4">
          {group.bookId ? (
            group.bookCoverUrl && !coverError ? (
              /* eslint-disable-next-line @next/next/no-img-element --
                 Remote cover URLs come from the backend without a fixed
                 hostname, so next/image remotePatterns cannot be configured
                 ahead of time.  A plain <img> with onError fallback is the
                 safest option until cover URLs are served from a known CDN. */
              <img
                alt={t("bookCard.coverAlt", { title: group.bookTitle })}
                className="h-24 w-20 shrink-0 rounded-2xl border border-border object-cover shadow-xs sm:h-28 sm:w-24 sm:rounded-control"
                loading="lazy"
                onError={handleCoverError}
                src={group.bookCoverUrl}
              />
            ) : (
              <BookCover
                book={{
                  id: group.bookId,
                  title: group.bookTitle,
                  author: group.bookAuthor,
                  min_grade: group.minGrade ?? 1,
                  max_grade: group.maxGrade ?? group.minGrade ?? 1,
                  lifecycle_status: "ACTIVE",
                }}
                className="h-24! w-20! shrink-0 rounded-2xl! border border-border p-2 shadow-xs sm:h-28! sm:w-24! sm:rounded-control!"
                hero
                size={isMobile ? "small" : "medium"}
              />
            )
          ) : (
            <div className="flex h-24 w-20 shrink-0 items-center justify-center rounded-2xl border border-border bg-surface-subtle text-primary shadow-2xs sm:h-28 sm:w-24 sm:rounded-control">
              <BookOpen aria-hidden="true" className="size-8" />
            </div>
          )}

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              {gradeLabel ? (
                <span className="inline-flex items-center rounded-full bg-sky px-2.5 py-0.5 text-xs font-bold text-primary-hover">
                  {gradeLabel}
                </span>
              ) : null}
              {allCompleted ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-success-surface px-2.5 py-0.5 text-xs font-bold text-success-ink">
                  <Sparkles aria-hidden="true" className="size-3.5" />
                  {t("bookCard.completedBadge")}
                </span>
              ) : null}
            </div>

            <h2
              className="viread-learning-content mt-1.5 line-clamp-2 break-words text-lg font-extrabold leading-snug text-ink sm:text-xl"
              dir="ltr"
              lang="vi"
            >
              {group.bookTitle}
            </h2>

            {group.bookAuthor ? (
              <p
                className="viread-learning-content mt-0.5 truncate text-sm text-muted"
                dir="ltr"
                lang="vi"
              >
                {group.bookAuthor}
              </p>
            ) : null}

            <div className="mt-3">
              <div className="mb-1.5 flex items-center justify-between gap-2 text-xs font-bold text-muted">
                <span>{progressSummaryLabel}</span>
                <span className="tabular-nums text-primary-hover">
                  {formattedProgressPercent}
                </span>
              </div>
              <div
                aria-label={`${group.bookTitle} — ${progressSummaryLabel}`}
                aria-valuemax={100}
                aria-valuemin={0}
                aria-valuenow={clampedProgress}
                aria-valuetext={formattedProgressPercent}
                className="h-2.5 w-full overflow-hidden rounded-full bg-surface-subtle"
                role="progressbar"
              >
                <div
                  className="h-full rounded-full bg-primary transition-all duration-300"
                  style={{ width: `${clampedProgress}%` }}
                />
              </div>
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-2.5">
          <ul
            className="flex flex-wrap gap-2"
            role="list"
            aria-label={t("bookCard.wordsAria", { title: group.bookTitle })}
          >
            {visibleChipWords.map((word) => {
              const status: DifficultWordPracticeStatus =
                word.practice_status ?? "NOT_PRACTICED";
              const style = CHIP_STYLES[status];
              const statusLabel = t(style.labelKey);
              return (
                <li className="min-w-0 max-w-full" key={word.normalized_word}>
                  <button
                    aria-label={t("bookCard.wordButtonAria", {
                      word: word.display_text,
                      status: statusLabel,
                    })}
                    className={`inline-flex min-h-12 max-w-full items-center gap-2 rounded-full border px-4 py-2 text-base font-extrabold transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 ${style.className}`}
                    onClick={() => onSelectWord(word)}
                    type="button"
                  >
                    {status === "COMPLETED" ? (
                      <Check
                        aria-hidden="true"
                        className="size-4 text-emerald-700"
                      />
                    ) : (
                      <span
                        aria-hidden="true"
                        className={`size-2 rounded-full ${style.dotClass}`}
                      />
                    )}
                    <span
                      className="viread-learning-content min-w-0 wrap-anywhere"
                      dir="ltr"
                      lang="vi"
                    >
                      {word.display_text}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          <PaginationBar
            ariaLabel={t("bookCard.wordsAria", { title: group.bookTitle })}
            compact
            onPageChange={setChipsPage}
            page={safeChipsPage}
            pageSize={WORD_CHIPS_PAGE_SIZE}
            total={group.words.length}
          />
        </div>

        <details className="group rounded-2xl border border-border bg-surface-subtle/80 px-4 py-2 text-sm sm:rounded-control sm:py-2.5">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 font-bold text-ink sm:min-h-9">
            <span>{t("bookCard.parentDetails")}</span>
            <ChevronDown
              aria-hidden="true"
              className="size-4 text-muted transition-transform group-open:rotate-180"
            />
          </summary>
          <ul className="mt-2.5 divide-y divide-border/70 border-t border-border pt-2 text-xs text-muted">
            {visibleDetailWords.map((word) => {
              const source = word.sources?.[0];
              const mispronounced = word.mispronunciation_count ?? 0;
              return (
                <li
                  className="flex flex-col gap-1.5 py-2 first:pt-1 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                  key={`detail-${word.normalized_word}`}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className="viread-learning-content text-sm font-extrabold text-ink"
                        dir="ltr"
                        lang="vi"
                      >
                        {word.display_text}
                      </span>
                      {source?.page_number ? (
                        <span className="inline-flex items-center rounded-full border border-border bg-white px-2 py-0.5 text-xs font-bold text-muted">
                          {tr("progress.pageLabel", {
                            page: formatNumber(source.page_number),
                          })}
                        </span>
                      ) : null}
                    </div>
                    {source?.context_phrase ? (
                      <p
                        className="viread-learning-content italic text-muted"
                        dir="ltr"
                        lang="vi"
                      >
                        “{source.context_phrase}”
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5 tabular-nums">
                    <span className="rounded-full border border-border bg-white px-2 py-0.5 text-xs font-bold text-ink">
                      {
                        t("bookCard.wordStats", {
                          score: formatNumber(word.difficulty_score),
                          mispronounced: formatNumber(mispronounced),
                          omitted: formatNumber(word.omission_count),
                          repeated: formatNumber(word.repetition_count),
                        }).split(" · ")[0]
                      }
                    </span>
                    {mispronounced > 0 ? (
                      <span className="rounded-full bg-orange-100/90 px-2 py-0.5 text-xs font-bold text-orange-900">
                        {t("bookCard.tagMispronounced", {
                          count: formatNumber(mispronounced),
                        })}
                      </span>
                    ) : null}
                    {word.omission_count > 0 ? (
                      <span className="rounded-full bg-warning-surface px-2 py-0.5 text-xs font-bold text-warning">
                        {t("bookCard.tagOmitted", {
                          count: formatNumber(word.omission_count),
                        })}
                      </span>
                    ) : null}
                    {word.repetition_count > 0 ? (
                      <span className="rounded-full bg-sky px-2 py-0.5 text-xs font-bold text-primary-hover">
                        {t("bookCard.tagRepeated", {
                          count: formatNumber(word.repetition_count),
                        })}
                      </span>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
          <PaginationBar
            ariaLabel={t("bookCard.parentDetails")}
            className="mt-2.5"
            compact
            onPageChange={setDetailsPage}
            page={safeDetailsPage}
            pageSize={DETAIL_WORDS_PAGE_SIZE}
            total={group.words.length}
          />
        </details>
      </div>

      {firstPendingWord ? (
        <Button
          className="min-h-12 w-full rounded-control text-base font-extrabold"
          onClick={() => onStartBookPractice(firstPendingWord)}
          variant={allCompleted ? "secondary" : "primary"}
        >
          <Mic aria-hidden="true" className="size-5" />
          {allCompleted
            ? t("bookCard.reviewBookAction")
            : t("bookCard.practiceBookAction")}
        </Button>
      ) : null}
    </article>
  );
}
