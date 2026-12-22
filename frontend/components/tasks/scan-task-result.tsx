"use client";

import { useEffect, useState } from "react";

import { ButtonLink } from "@/components/common/button";
import { StatusMessage } from "@/components/common/status-message";
import { tokenizeScannedTextToWords } from "@/components/reading/instant-scan-readalong-panel";
import { useApiActorGeneration } from "@/hooks/use-api-actor-generation";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { scanVerdict } from "@/lib/reading/scan-verdict";
import { watchMatchedPage } from "@/lib/reading/recheck-open-book";
import { watchReviewedScan } from "@/lib/reading/recheck-scan";
import { getScanPageOcrJob } from "@/lib/api/page-match-service";

// Task history belongs to the parent. Viewing an old result must not start
// the child scanner, cancel a live job or replace the current upload.
export function ScanTaskResult({ scanId }: { readonly scanId: string }) {
  const auth = useAuthRuntime();
  const generation = useApiActorGeneration();
  const actorId = auth.session?.user?.id ?? auth.initialUserId ?? "";
  return (
    <ScanTaskText
      key={JSON.stringify([generation, actorId, scanId])}
      actorId={actorId}
      scanId={scanId}
    />
  );
}

function ScanTaskText({
  actorId,
  scanId,
}: {
  readonly actorId: string;
  readonly scanId: string;
}) {
  const { formatNumber, t: translate } = useI18n();
  const common = useTranslations("common");
  const t = useTranslations("ocr");
  const [view, setView] = useState<
    | { text: string }
    | {
        guidance:
          | "scanInstant.retakeMargin"
          | "scanInstant.retakeClear"
          | "scanInstant.holdHelp";
      }
    | null
  >(null);
  useEffect(() => {
    const controller = new AbortController();
    let stopWatching: (() => void) | undefined;
    const unavailable = () => {
      if (!controller.signal.aborted) setView({ text: "" });
    };
    void getScanPageOcrJob(scanId, controller.signal)
      .then((job) => {
        if (controller.signal.aborted) return;
        const result = job.result;
        const verdict = scanVerdict(result);
        if (
          !actorId ||
          job.job_id !== scanId ||
          job.status !== "SUCCEEDED" ||
          result?.scan_job_id !== scanId
        ) {
          unavailable();
          return;
        }
        if (verdict === "hold") {
          if (result.review_status !== "REVIEW_REQUIRED") return unavailable();
          // Keep only the local guidance key. A held result may carry a
          // parent draft, worker diagnostics or stale words from an old API.
          setView({
            guidance:
              result.review_hint === "RETAKE_WITH_MARGIN"
                ? "scanInstant.retakeMargin"
                : result.review_hint === "RETAKE_CLEAR_PRINT"
                  ? "scanInstant.retakeClear"
                  : "scanInstant.holdHelp",
          });
          return;
        }
        if (verdict === "read") {
          stopWatching = watchReviewedScan(
            actorId,
            scanId,
            result.ocr_text,
            job.child_id,
            job.book_id,
            unavailable,
          );
        } else if (
          verdict === "library" &&
          result.matched_book_id &&
          result.matched_page
        ) {
          stopWatching = watchMatchedPage(
            actorId,
            result.matched_book_id,
            result.matched_page,
            unavailable,
            job.child_id,
          );
        }
        setView({ text: result.ocr_text.trim() });
      })
      .catch(unavailable);
    return () => {
      controller.abort();
      stopWatching?.();
    };
  }, [actorId, scanId]);
  return (
    <section className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-6">
      <ButtonLink href="/studio/tasks" variant="quiet" className="self-start">
        {common("actions.back")}
      </ButtonLink>
      <h1 className="text-2xl font-extrabold text-ink">
        {t("scanner.resultTitle")}
      </h1>
      {view === null ? (
        <p role="status">{common("states.loading")}</p>
      ) : "guidance" in view ? (
        <StatusMessage tone="warning" title={translate("scanInstant.held")}>
          {translate(view.guidance)}
        </StatusMessage>
      ) : view.text ? (
        <>
          <p className="text-sm font-bold text-primary">
            {t("scanner.wordCountSummary", {
              count: formatNumber(tokenizeScannedTextToWords(view.text).length),
            })}
          </p>
          <div
            data-testid="scan-task-text"
            className="viread-learning-content whitespace-pre-wrap rounded-card border border-border bg-white p-5 text-lg leading-relaxed text-ink [overflow-wrap:anywhere]"
            lang="vi"
            dir="ltr"
          >
            {view.text}
          </div>
        </>
      ) : (
        <StatusMessage tone="error">
          {common("states.unavailable")}
        </StatusMessage>
      )}
    </section>
  );
}
