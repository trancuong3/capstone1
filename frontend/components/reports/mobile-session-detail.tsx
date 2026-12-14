"use client";

import { ArrowLeft } from "lucide-react";

import { ButtonLink } from "@/components/common/button";
import { StatusMessage } from "@/components/common/status-message";
import { useTranslations } from "@/hooks/use-i18n";

interface MobileSessionDetailProps {
  readonly returnHref: string;
  readonly rangeIsPartial: boolean;
  readonly pageTitle: string;
  readonly bookTitle: string;
  readonly childAlias: string;
  readonly sessionState: string;
  readonly endedAtIsNull: boolean;
  readonly selectedRangePages: number | null | undefined;
  readonly pagesCompleted: number | null | undefined;
}

// Trình bày thông tin phiên và từng nhóm kết quả trên màn hình nhỏ với cùng dữ liệu của màn chi
// tiết.
export function MobileSessionDetail({
  returnHref,
  rangeIsPartial,
  pageTitle,
  bookTitle,
  childAlias,
  sessionState,
  endedAtIsNull,
  selectedRangePages,
  pagesCompleted,
}: MobileSessionDetailProps) {
  // Hiển thị riêng tình trạng phiên và số trang đã xong để phiên dừng sớm không bị hiểu là
  // bé đã đọc trọn phạm vi.
  const t = useTranslations("reports");

  return (
    <div className="flex w-full flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <ButtonLink
          className="rounded-full border border-border"
          fullWidth={false}
          href={returnHref}
          size="touch"
          variant="secondary"
        >
          <ArrowLeft aria-hidden="true" className="viread-rtl-flip size-4" />
          {t("sessions.detail.historyLink")}
        </ButtonLink>
      </div>

      <header className="flex flex-col gap-1.5 px-1">
        {rangeIsPartial ? (
          <span className="self-start rounded-control border border-warning/25 bg-warning-surface px-2.5 py-0.5 text-sm font-bold text-warning">
            {t("sessions.detail.partialCompleteBadge")}
          </span>
        ) : null}
        <h1 className="book-title text-2xl leading-tight text-ink">
          {pageTitle}
        </h1>
        <p className="text-base font-bold text-ink">
          <span className="viread-learning-content" dir="ltr" lang="vi">
            {bookTitle}
          </span>
          <span className="font-semibold text-muted"> · {childAlias}</span>
        </p>
      </header>

      {rangeIsPartial ? (
        <StatusMessage
          compact
          title={t("sessions.detail.partialRangeTitle")}
          tone="info"
        >
          {t("sessions.detail.partialRangeDesc", {
            total: selectedRangePages ?? 0,
            completed: pagesCompleted ?? 0,
          })}
        </StatusMessage>
      ) : null}

      {sessionState !== "FINISHED" && sessionState !== "ABORTED" ? (
        <StatusMessage
          compact
          title={t("sessions.detail.incompleteDataTitle")}
          tone="warning"
        >
          {t("sessions.detail.inProgressDesc")}
        </StatusMessage>
      ) : null}

      {sessionState === "FINISHED" && endedAtIsNull ? (
        <StatusMessage compact tone="info">
          {t("sessions.detail.missingEndTimeDesc")}
        </StatusMessage>
      ) : null}
    </div>
  );
}
