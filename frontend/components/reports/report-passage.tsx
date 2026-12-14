"use client";

import { BookPageContent } from "@/components/reading/book-page-content";
import { useTranslations } from "@/hooks/use-i18n";
import {
  reportFluencyClasses,
  reportWordFluencyForPage,
  wordPresentationClasses,
  wordStateForPage,
} from "@/lib/reading/word-presentation";
import { cn } from "@/lib/utils/cn";
import type {
  ComparisonResult,
  ReadingPage,
} from "@/lib/api/comparison-service";
import {
  REPORT_WORD_LEGEND,
  type ReportWordMetric,
} from "@/lib/utils/session-report-grouping";

type PageResult = Pick<
  ComparisonResult,
  "summary" | "alignment" | "page_id" | "page_revision_id"
> & {
  readonly self_corrected_word_ids?: readonly string[];
};

export function hasSavedWordPassage(result: PageResult): boolean {
  return (
    result.summary.assessment_version === 1 &&
    Boolean(result.summary.initial_assessment?.length)
  );
}

// Use the original layout only if it still represents the assessed words.
// A damaged box may cause the page API to omit just one word.
// So mã từ và nội dung với bằng chứng đã lưu trước khi tô màu để các vị trí vẫn khớp nếu
// sách có bản sửa mới.
function matchesSavedWords(page: ReadingPage, result: PageResult) {
  const saved = result.summary.initial_assessment;
  if (!hasSavedWordPassage(result) || !saved) return true;
  // Chỉ dùng bố cục trang khi số từ, vị trí, mã và nội dung đều khớp. Nếu khác, dựng lại đoạn
  // từ bản đã chấm.
  if (page.words.length !== saved.length) return false;
  const byId = new Map(page.words.map((word) => [word.word_id, word]));
  return saved.every((word) => {
    const original = byId.get(word.word_id);
    return (
      original?.word_index === word.word_index &&
      original.text.normalize("NFC") === word.text.normalize("NFC")
    );
  });
}

export function ReportPassage({
  result,
  page,
}: {
  readonly result: PageResult;
  readonly page?: ReadingPage;
}) {
  const t = useTranslations("reading");
  const tr = useTranslations("reports");
  const selfCorrectedWordIds = new Set(result.self_corrected_word_ids);
  if (page && matchesSavedWords(page, result)) {
    return (
      <BookPageContent
        comparisonResult={result}
        page={page}
        readOnly
        selfCorrectedWordIds={selfCorrectedWordIds}
      />
    );
  }
  // Nếu không lấy được đúng bản trang, dựng đoạn đọc từ các từ đã chốt trong báo cáo khi
  // chúng còn đầy đủ.
  const snapshot = result.summary.initial_assessment;
  if (!hasSavedWordPassage(result) || !snapshot) return null;
  const evidence = {
    page: result,
    comparisonResult: result,
    readOnly: true,
    selfCorrectedWordIds,
  };
  const stateFor = wordStateForPage(evidence);
  const fluencyFor = reportWordFluencyForPage(evidence);
  return (
    <div
      data-reading-panel="text"
      data-reading-report="true"
      className="rounded-2xl bg-white p-3 sm:p-4"
    >
      <p className="mb-2 text-base font-bold text-muted">
        {tr("sessions.readingReports.firstPassSavedTitle")}
      </p>
      <p
        className="viread-learning-content flex flex-wrap gap-y-2 break-words font-bold text-ink"
        lang="vi"
        dir="ltr"
      >
        {[...snapshot]
          .sort((a, b) => a.word_index - b.word_index)
          .map((word, index) => {
            const state = stateFor(word, index);
            const fluency = fluencyFor(index, word.word_id);
            return (
              <span
                className={cn(
                  "relative me-1.5 inline-block max-w-full rounded-control border-b-4 px-1.5 py-0.5",
                  wordPresentationClasses[state],
                  fluency && reportFluencyClasses,
                )}
                key={word.word_id}
                data-reading-state={state}
                data-page-revision-id={result.page_revision_id}
                data-word-id={word.word_id}
                data-report-fluency={fluency}
                title={[
                  t(`wordStates.${state}`),
                  fluency?.includes("repeated") && t("wordStates.repeated"),
                  fluency?.includes("hesitation") && t("wordStates.hesitation"),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              >
                {word.text}
                {state === "self-corrected" || state === "uncertain" ? (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute -top-2 -right-1 rounded-full bg-white/95 px-1 text-[10px] leading-tight shadow-2xs"
                  >
                    {state === "self-corrected" ? "↺" : "?"}
                  </span>
                ) : null}
              </span>
            );
          })}
      </p>
    </div>
  );
}

export function ReportLegend({
  result,
  metrics,
}: {
  readonly result: PageResult;
  readonly metrics: readonly ReportWordMetric[];
}) {
  const t = useTranslations("reports");
  const readingT = useTranslations("reading");
  const snapshot = result.summary.initial_assessment;
  const visible = REPORT_WORD_LEGEND.filter(({ key }) => {
    if (key === "self-corrected")
      return Boolean(
        result.self_corrected_word_ids?.length ||
        snapshot?.some((word) => word.self_corrected),
      );
    if (key === "uncertain")
      return snapshot?.some((word) => word.status === "UNCERTAIN");
    return metrics.some(
      (metric) =>
        metric.count > 0 &&
        (metric.key === key ||
          (key === "missing" && metric.key === "substitution")),
    );
  });
  if (!visible.length) return null;
  return (
    <ul
      aria-label={t("sessions.readingReports.legendAria")}
      className="flex flex-wrap gap-2 text-base font-bold"
    >
      {visible.map((legend) => (
        <li
          key={legend.key}
          className={`rounded-control border px-3 py-1 ${legend.swatchClassName}`}
        >
          {legend.key === "repeated" || legend.key === "hesitation"
            ? readingT(`wordStates.${legend.key}`)
            : t(`sessions.readingReports.legend.${legend.key}`)}
        </li>
      ))}
    </ul>
  );
}
