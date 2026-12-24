"use client";

import { ArrowRight, Award, BookOpen } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";

import { Button, ButtonLink } from "@/components/common/button";
import { ReadingOwl } from "@/components/common/reading-owl";
import { ReadingPassportPanel } from "@/components/dashboard/reading-passport-panel";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { QuickPracticeLink } from "@/components/layout/quick-practice-link";
import { useTranslations } from "@/hooks/use-i18n";
import { useReportServices } from "@/hooks/use-report-services";
import { cn } from "@/lib/utils/cn";
import type { ChildProfileDTO } from "@/types/child";
import type { DashboardLatestSessionDTO } from "@/types/profile";

interface ReadingDeskProps {
  child?: Pick<ChildProfileDTO, "id" | "alias">;
  hasProfiles: boolean;
  isLoadingProfiles?: boolean;
  latestSession?: DashboardLatestSessionDTO | null;
  summarySource?: "dashboard-summary" | "fallback";
  onChooseBook: () => void;
}

interface RecentReading {
  childId: string;
  title: string;
  href: string;
  resumable: boolean;
}

const MAX_RESUMABLE_SESSION_AGE_MS = 12 * 60 * 60 * 1000;

function isSessionFreshForResume(
  startedAt: string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!startedAt) return true;
  const parsed = Date.parse(startedAt);
  if (!Number.isFinite(parsed)) return true;
  return nowMs - parsed <= MAX_RESUMABLE_SESSION_AGE_MS;
}

// Phiên phải thuộc đúng bé trên bàn đọc. Dùng trạng thái máy chủ để mở tiếp phiên còn đọc
// được hoặc xem lại chi tiết phiên cũ.
function mapSummarySessionToRecent(
  childId: string,
  session: DashboardLatestSessionDTO | null | undefined,
): RecentReading | null {
  if (!session || session.child_id !== childId) return null;
  const title = session.book_title?.trim();
  if (!title) return null;
  const resumable =
    session.resumable &&
    !session.ended_at &&
    !["FINISHED", "ABORTED"].includes(session.state);
  return {
    childId,
    title,
    resumable,
    href: resumable
      ? `/reading/${encodeURIComponent(session.id)}`
      : `/sessions/${encodeURIComponent(session.id)}?childId=${encodeURIComponent(childId)}`,
  };
}

export function FamilyReadingDesk({
  child,
  hasProfiles,
  isLoadingProfiles = false,
  latestSession,
  summarySource,
  onChooseBook,
}: ReadingDeskProps) {
  const tParent = useTranslations("parent");
  const { sessionService } = useReportServices();
  const isMobile = useIsMobileViewport();
  const [fallbackRecent, setFallbackRecent] = useState<RecentReading | null>(
    null,
  );
  const [deskTab, setDeskTab] = useState<"desk" | "passport">("desk");
  const childId = child?.id;

  const summaryRecent = useMemo(
    () =>
      childId && summarySource === "dashboard-summary"
        ? mapSummarySessionToRecent(childId, latestSession)
        : null,
    [childId, latestSession, summarySource],
  );

  useEffect(() => {
    // Chỉ truy vấn lịch sử riêng khi bảng điều khiển chưa có dữ liệu tổng hợp. Luồng dự
    // phòng cũng kiểm tra tuổi phiên trước khi cho đọc tiếp.
    if (!childId || summarySource === "dashboard-summary") return;
    let current = true;
    async function load(id: string) {
      const { sessions } = await sessionService.list(id, { limit: 1 });
      const session = sessions[0];
      if (!current || !session || session.child_id !== id) return;
      const book = await sessionService.getBook(session.id);
      if (!current || book.id !== session.book_id) return;
      const resumable =
        !session.ended_at &&
        !["FINISHED", "ABORTED"].includes(session.state) &&
        isSessionFreshForResume(session.started_at);
      setFallbackRecent({
        childId: id,
        title: book.title,
        resumable,
        href: resumable
          ? `/reading/${encodeURIComponent(session.id)}`
          : `/sessions/${encodeURIComponent(session.id)}?childId=${encodeURIComponent(id)}`,
      });
    }
    // History enriches this desk. Opening the library works even when history is unavailable.
    void load(childId).catch(() => undefined);
    return () => {
      current = false;
    };
  }, [childId, sessionService, summarySource]);

  const recent =
    summarySource === "dashboard-summary"
      ? summaryRecent
      : fallbackRecent?.childId === childId
        ? fallbackRecent
        : null;
  const bodyCopy = recent?.resumable
    ? tParent("desk.resumePrompt", { alias: child?.alias ?? "" })
    : child
      ? tParent("desk.chooseForChild", { alias: child.alias })
      : isLoadingProfiles
        ? tParent("desk.loadingProfiles")
        : hasProfiles
          ? tParent("desk.selectChildPrompt")
          : tParent("desk.createFirstChildPrompt");
  const isPassportTab = Boolean(child && deskTab === "passport");

  const tabClass = (active: boolean) =>
    cn(
      "inline-flex min-h-11 min-w-0 items-center justify-center gap-1.5 rounded-full px-3 py-1 text-xs font-extrabold transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary [overflow-wrap:anywhere]",
      active ? "bg-primary text-white" : "text-ink hover:bg-sky/60",
    );

  return (
    <section
      aria-label={
        isPassportTab ? tParent("passport.passportTabLabel") : undefined
      }
      aria-labelledby={isPassportTab ? undefined : "desk-title"}
      className={cn(
        "min-w-0 rounded-3xl border border-primary/15 bg-linear-to-br from-[#e4f9ef] via-[#d5f4e9] to-[#f4fbdf] text-ink",
        !isMobile && "family-reading-desk order-2 md:order-1",
        !isMobile && isPassportTab && "family-reading-desk--passport",
      )}
      data-testid="family-reading-desk"
    >
      <div className="min-w-0 self-center p-4 sm:p-6 lg:p-7">
        {child ? (
          <div
            aria-label={tParent("passport.tabGroupAria")}
            className="mb-3 inline-flex max-w-full flex-wrap items-center gap-1 rounded-3xl border border-border/60 bg-white/90 p-1"
            role="tablist"
            onKeyDown={(event) => {
              if (
                event.key !== "ArrowLeft" &&
                event.key !== "ArrowRight" &&
                event.key !== "Home" &&
                event.key !== "End"
              )
                return;
              event.preventDefault();
              const showPassport =
                event.key === "End" || (event.key !== "Home" && !isPassportTab);
              setDeskTab(showPassport ? "passport" : "desk");
              event.currentTarget
                .querySelectorAll<HTMLButtonElement>('[role="tab"]')
                [showPassport ? 1 : 0]?.focus();
            }}
          >
            <button
              aria-selected={!isPassportTab}
              aria-controls="desk-panel"
              className={tabClass(!isPassportTab)}
              data-testid="desk-tab-bookshelf"
              id="desk-bookshelf"
              onClick={() => setDeskTab("desk")}
              role="tab"
              tabIndex={isPassportTab ? -1 : 0}
              type="button"
            >
              <BookOpen aria-hidden="true" className="size-4 shrink-0" />
              {tParent("passport.deskTabLabel")}
            </button>
            <button
              aria-selected={isPassportTab}
              aria-controls="desk-panel"
              className={tabClass(isPassportTab)}
              data-testid="desk-tab-passport"
              id="desk-passport"
              onClick={() => setDeskTab("passport")}
              role="tab"
              tabIndex={isPassportTab ? 0 : -1}
              type="button"
            >
              <Award aria-hidden="true" className="size-4 shrink-0" />
              {tParent("passport.passportTabLabel")}
            </button>
          </div>
        ) : null}
        <div
          id="desk-panel"
          role={child ? "tabpanel" : undefined}
          aria-labelledby={
            child
              ? isPassportTab
                ? "desk-passport"
                : "desk-bookshelf"
              : undefined
          }
        >
          {isPassportTab && child ? (
            <ReadingPassportPanel childAlias={child.alias} childId={child.id} />
          ) : (
            <>
              {isMobile ? (
                <ReadingOwl className="float-end ms-2 w-[31%] max-w-28" />
              ) : null}
              {recent?.resumable ? (
                <div className="flex items-center gap-1.5 text-xs font-bold text-primary-hover">
                  <BookOpen aria-hidden="true" className="size-4 shrink-0" />
                  {tParent("desk.continueReadingLabel")}
                </div>
              ) : null}
              <h2
                id="desk-title"
                className="mt-2 text-2xl font-extrabold leading-tight text-balance text-ink [overflow-wrap:anywhere] md:text-[clamp(1.875rem,2.8vw,2.5rem)]"
              >
                {recent?.resumable ? (
                  <bdi>{recent.title}</bdi>
                ) : (
                  tParent("desk.defaultHeading")
                )}
              </h2>
              <p className="mt-1.5 text-body leading-snug text-[#2e5750] [overflow-wrap:anywhere]">
                {bodyCopy}
              </p>
              <div className="clear-both grid grid-cols-[repeat(auto-fit,minmax(min(100%,8.5rem),1fr))] gap-2 pt-4">
                {recent?.resumable ? (
                  <ButtonLink
                    href={recent.href}
                    className="desk-primary min-w-0 px-3 py-2 [overflow-wrap:anywhere]"
                    fullWidth
                    size="compact"
                  >
                    {tParent("desk.resumeButton")}
                    <ArrowRight
                      aria-hidden="true"
                      className="size-4 shrink-0 viread-rtl-flip"
                    />
                  </ButtonLink>
                ) : hasProfiles || isLoadingProfiles ? (
                  <Button
                    onClick={onChooseBook}
                    fullWidth
                    size="compact"
                    className="desk-primary min-w-0 px-3 py-2 [overflow-wrap:anywhere]"
                    disabled={isLoadingProfiles && !child}
                  >
                    {tParent("desk.chooseBookButton")}
                    <ArrowRight
                      aria-hidden="true"
                      className="size-4 shrink-0 viread-rtl-flip"
                    />
                  </Button>
                ) : (
                  <ButtonLink href="/children/new" fullWidth size="compact">
                    {tParent("desk.createFirstChildButton")}
                    <ArrowRight
                      aria-hidden="true"
                      className="size-4 shrink-0 viread-rtl-flip"
                    />
                  </ButtonLink>
                )}
                {child ? <QuickPracticeLink childId={child.id} /> : null}
              </div>
              {recent?.resumable ? (
                <button
                  type="button"
                  className="mt-1 inline-flex min-h-11 items-center gap-2 rounded-control px-1 text-sm font-bold text-primary-hover underline decoration-primary/40 underline-offset-4 hover:decoration-primary focus-visible:outline-3 focus-visible:outline-primary"
                  onClick={onChooseBook}
                >
                  <BookOpen aria-hidden="true" className="size-4 shrink-0" />
                  {tParent("desk.chooseBookButton")}
                </button>
              ) : recent ? (
                <Link
                  className="mt-2 flex min-h-11 w-full items-center justify-between gap-2 rounded-control border border-border/80 bg-white/80 px-3 py-2 text-sm font-bold text-primary-hover transition-colors hover:bg-white focus-visible:outline-3 focus-visible:outline-primary"
                  href={recent.href}
                >
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {tParent("desk.latestReadPrefix", { title: recent.title })}
                  </span>
                  <ArrowRight
                    aria-hidden="true"
                    className="size-4 shrink-0 viread-rtl-flip"
                  />
                </Link>
              ) : null}
            </>
          )}
        </div>
      </div>
      {!isMobile && !isPassportTab ? (
        <div className="desk-illustration">
          <ReadingOwl className="w-[78%] max-w-[320px]" />
        </div>
      ) : null}
    </section>
  );
}
