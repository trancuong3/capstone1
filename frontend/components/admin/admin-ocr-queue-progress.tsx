import { AiProgressBar } from "@/components/common/ai-progress-bar";
import { useTranslations } from "@/hooks/use-i18n";
import type { AdminOcrJobDTO } from "@/lib/api/admin-page-service";

/** The API maps OCR phases to estimates, including placeholders for waiting jobs. */
export function AdminOcrQueueProgress({
  jobs,
  testId,
  className,
}: {
  jobs: readonly AdminOcrJobDTO[];
  testId: string;
  className?: string;
}) {
  const t = useTranslations("common");
  if (jobs.length === 0) return null;
  let sum = 0;
  for (const job of jobs) {
    const progress = job.progress_pct;
    if (
      job.worker_online === false ||
      job.status !== "RUNNING" ||
      typeof progress !== "number" ||
      !Number.isFinite(progress)
    )
      return null;
    sum += progress;
  }
  return (
    <AiProgressBar
      active
      estimated
      className={className}
      label={t("aiProgress.ocrExtracting")}
      percent={sum / jobs.length}
      size="sm"
      testId={testId}
    />
  );
}
