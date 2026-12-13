"use client";

import { useEffect, useState } from "react";

import { ButtonLink } from "@/components/common/button";
import { StatusMessage } from "@/components/common/status-message";
import { tokenizeScannedTextToWords } from "@/components/reading/instant-scan-readalong-panel";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { getScanPageOcrJob } from "@/lib/api/page-match-service";

// Task history belongs to the parent. Viewing an old result must not start
// the child scanner, cancel a live job or replace the current upload.
export function ScanTaskResult({ scanId }: { readonly scanId: string }) {
  const auth = useAuthRuntime();
  const actorId = auth.session?.user?.id ?? auth.initialUserId ?? "";
  return <ScanTaskText key={actorId + ":" + scanId} scanId={scanId} />;
}

function ScanTaskText({ scanId }: { readonly scanId: string }) {
  const { formatNumber } = useI18n();
  const common = useTranslations("common");
  const t = useTranslations("ocr");
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void getScanPageOcrJob(scanId, controller.signal)
      .then((job) => {
        if (!controller.signal.aborted)
          setText(
            job.job_id === scanId && job.status === "SUCCEEDED"
              ? job.result?.ocr_text?.trim() || ""
              : "",
          );
      })
      .catch(() => {
        if (!controller.signal.aborted) setText("");
      });
    return () => controller.abort();
  }, [scanId]);
  return (
    <section className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-6">
      <ButtonLink href="/studio/tasks" variant="quiet" className="self-start">
        {common("actions.back")}
      </ButtonLink>
      <h1 className="text-2xl font-extrabold text-ink">
        {t("scanner.resultTitle")}
      </h1>
      {text === null ? (
        <p role="status">{common("states.loading")}</p>
      ) : text ? (
        <>
          <p className="text-sm font-bold text-primary">
            {t("scanner.wordCountSummary", {
              count: formatNumber(tokenizeScannedTextToWords(text).length),
            })}
          </p>
          <div
            data-testid="scan-task-text"
            className="viread-learning-content whitespace-pre-wrap rounded-card border border-border bg-white p-5 text-lg leading-relaxed text-ink [overflow-wrap:anywhere]"
            lang="vi"
            dir="ltr"
          >
            {text}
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
