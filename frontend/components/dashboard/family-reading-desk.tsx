"use client";

import { ArrowRight, Award, BookOpen } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState, useTransition } from "react";

import { Button, ButtonLink } from "@/components/common/button";
import { ReadingOwl } from "@/components/common/reading-owl";
import { ReadingPassportPanel } from "@/components/dashboard/reading-passport-panel";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { useTranslations } from "@/hooks/use-i18n";
import { useReportServices } from "@/hooks/use-report-services";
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
  return {
    title,
    resumable: session.resumable,
    href: session.resumable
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
  const tCommon = useTranslations("common");
  const { sessionService } = useReportServices();
  const isMobile = useIsMobileViewport();
  const [fallbackRecent, setFallbackRecent] = useState<RecentReading | null>(
    null,
  );
  const [deskTab, setDeskTab] = useState<"desk" | "passport">("desk");
  const childId = child?.id;
  const [openingShelf, startOpeningShelf] = useTransition();
  const chooseBook = () => {
    if (!childId) return onChooseBook();
    startOpeningShelf(onChooseBook);
  };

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
    summarySource === "dashboard-summary" ? summaryRecent : fallbackRecent;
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

  if (isMobile) {
    return (
      <section
        aria-label={
          isPassportTab ? tParent("passport.passportTabLabel") : undefined
        }
        aria-labelledby={isPassportTab ? undefined : "desk-title"}
        className="rounded-3xl border border-primary/15 bg-gradient-to-br from-[#dff9ee] via-[#cef4e9] to-[#e3fff0] p-4 shadow-2xs"
        data-testid="family-reading-desk"
      >
        {child ? (
          <div
            aria-label={tParent("passport.tabGroupAria")}
            className="mb-3 inline-flex max-w-full flex-wrap items-center gap-1 rounded-full border border-border bg-white/90 p-1"
            role="tablist"
          >
            <button
              aria-selected={deskTab === "desk"}
              className={`inline-flex min-h-11 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-extrabold transition-colors ${
                deskTab === "desk"
                  ? "bg-primary text-white"
                  : "text-ink hover:bg-sky/60"
              }`}
              data-testid="desk-tab-bookshelf"
              onClick={() => setDeskTab("desk")}
              role="tab"
              type="button"
            >
              <BookOpen aria-hidden="true" size={14} />
              {tParent("passport.deskTabLabel")}
            </button>
            <button
              aria-selected={deskTab === "passport"}
              className={`inline-flex min-h-11 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-extrabold transition-colors ${
                deskTab === "passport"
                  ? "bg-primary text-white"
                  : "text-ink hover:bg-sky/60"
              }`}
              data-testid="desk-tab-passport"
              onClick={() => setDeskTab("passport")}
              role="tab"
              type="button"
            >
              <Award aria-hidden="true" size={14} />
              {tParent("passport.passportTabLabel")}
            </button>
          </div>
        ) : null}

        {isPassportTab && child ? (
          <ReadingPassportPanel childAlias={child.alias} childId={child.id} />
        ) : (
          <>
            <ReadingOwl className="float-end ms-2 w-[33%] max-w-28" />
            <div className="flex items-center gap-1.5 text-xs font-bold text-primary-hover">
              <BookOpen aria-hidden="true" size={16} />
              {recent?.resumable
                ? tParent("desk.continueReadingLabel")
                : tParent("desk.familyBookshelfLabel")}
            </div>
            <h2
              id="desk-title"
              className="mt-3 text-2xl font-extrabold leading-tight text-balance text-ink break-words"
            >
              {recent?.resumable
                ? recent.title
                : tParent("desk.defaultHeading")}
            </h2>
            <p className="mt-1.5 text-body leading-relaxed text-[#2e5750]">
              {bodyCopy}
            </p>
            <div className="clear-both flex flex-col gap-2.5 pt-4">
              {recent?.resumable ? (
                <ButtonLink href={recent.href} fullWidth size="compact">
                  {tParent("desk.resumeButton")}{" "}
                  <ArrowRight
                    aria-hidden="true"
                    className="viread-rtl-flip"
                    size={18}
                  />
                </ButtonLink>
              ) : hasProfiles || isLoadingProfiles ? (
                <Button
                  onClick={chooseBook}
                  isLoading={openingShelf}
                  fullWidth
                  size="compact"
                  disabled={isLoadingProfiles && !child}
                >
                  {tParent("desk.chooseBookButton")}{" "}
                  <ArrowRight
                    aria-hidden="true"
                    className="viread-rtl-flip"
                    size={18}
                  />
                </Button>
              ) : (
                <ButtonLink href="/children/new" fullWidth size="compact">
                  {tParent("desk.createFirstChildButton")}{" "}
                  <ArrowRight
                    aria-hidden="true"
                    className="viread-rtl-flip"
                    size={18}
                  />
                </ButtonLink>
              )}
              {recent?.resumable ? (
                <Button
                  variant="outline"
                  size="touch"
                  fullWidth
                  onClick={chooseBook}
                  isLoading={openingShelf}
                >
                  {tParent("desk.chooseBookButton")}
                </Button>
              ) : null}
            </div>
            {recent && !recent.resumable ? (
              <Link
                className="mt-3 flex min-h-11 w-full items-center justify-between gap-2 rounded-control border border-border/80 bg-white/85 px-3.5 py-2 text-sm font-bold text-primary-hover transition-colors hover:bg-white"
                href={recent.href}
              >
                <span className="min-w-0 break-words">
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
      </section>
    );
  }

  return (
    <section
      className={`family-reading-desk order-2 md:order-1${
        isPassportTab ? " family-reading-desk--passport" : ""
      }`}
      data-testid="family-reading-desk"
      aria-label={
        isPassportTab ? tParent("passport.passportTabLabel") : undefined
      }
      aria-labelledby={isPassportTab ? undefined : "desk-title"}
    >
      <div className="desk-copy">
        {child ? (
          <div
            aria-label={tParent("passport.tabGroupAria")}
            className="mb-4 inline-flex max-w-full flex-wrap items-center gap-1 rounded-full border border-border bg-white/90 p-1"
            role="tablist"
          >
            <button
              aria-selected={deskTab === "desk"}
              className={`inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-extrabold transition-colors ${
                deskTab === "desk"
                  ? "bg-primary text-white"
                  : "text-ink hover:bg-sky/60"
              }`}
              data-testid="desk-tab-bookshelf"
              onClick={() => setDeskTab("desk")}
              role="tab"
              type="button"
            >
              <BookOpen aria-hidden="true" size={14} />
              {tParent("passport.deskTabLabel")}
            </button>
            <button
              aria-selected={deskTab === "passport"}
              className={`inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-extrabold transition-colors ${
                deskTab === "passport"
                  ? "bg-primary text-white"
                  : "text-ink hover:bg-sky/60"
              }`}
              data-testid="desk-tab-passport"
              onClick={() => setDeskTab("passport")}
              role="tab"
              type="button"
            >
              <Award aria-hidden="true" size={14} />
              {tParent("passport.passportTabLabel")}
            </button>
          </div>
        ) : null}
        {isPassportTab && child ? (
          <ReadingPassportPanel childAlias={child.alias} childId={child.id} />
        ) : (
          <>
            <div className="desk-label">
              <BookOpen aria-hidden="true" size={17} />
              {recent?.resumable
                ? tParent("desk.continueReadingLabel")
                : tParent("desk.familyBookshelfLabel")}
            </div>
            <h2 id="desk-title">
              {recent?.resumable
                ? recent.title
                : tParent("desk.defaultHeading")}
            </h2>
            <p>{bodyCopy}</p>
            <div className="desk-actions">
              {recent?.resumable ? (
                <ButtonLink
                  href={recent.href}
                  fullWidth={false}
                  className="desk-primary"
                >
                  {tParent("desk.resumeButton")}{" "}
                  <ArrowRight
                    aria-hidden="true"
                    className="viread-rtl-flip"
                    size={18}
                  />
                </ButtonLink>
              ) : hasProfiles || isLoadingProfiles ? (
                <Button
                  onClick={chooseBook}
                  isLoading={openingShelf}
                  fullWidth={false}
                  className="desk-primary"
                  disabled={isLoadingProfiles && !child}
                >
                  {tParent("desk.chooseBookButton")}{" "}
                  <ArrowRight
                    aria-hidden="true"
                    className="viread-rtl-flip"
                    size={18}
                  />
                </Button>
              ) : (
                <ButtonLink
                  href="/children/new"
                  fullWidth={false}
                  className="desk-primary"
                >
                  {tParent("desk.createFirstChildButton")}{" "}
                  <ArrowRight
                    aria-hidden="true"
                    className="viread-rtl-flip"
                    size={18}
                  />
                </ButtonLink>
              )}
              {recent?.resumable ? (
                <button
                  className="desk-text-link min-h-11 px-1"
                  type="button"
                  onClick={chooseBook}
                  aria-busy={openingShelf || undefined}
                  disabled={openingShelf}
                >
                  {openingShelf
                    ? tCommon("states.loading")
                    : tParent("desk.chooseBookButton")}
                </button>
              ) : null}
            </div>
            {recent && !recent.resumable ? (
              <Link
                className="desk-recent min-h-11 inline-flex items-center"
                href={recent.href}
              >
                {tParent("desk.latestReadPrefix", { title: recent.title })}
              </Link>
            ) : null}
          </>
        )}
      </div>
      {!isPassportTab ? (
        <div className="desk-illustration">
          <ReadingOwl className="w-[78%] max-w-[320px]" />
        </div>
      ) : null}
    </section>
  );
}
