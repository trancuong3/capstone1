"use client";

import {
  ArrowRight,
  Award,
  BookOpen,
  Camera,
  Gamepad2,
  Play,
} from "lucide-react";
import Link from "next/link";
import { LinkPendingFeedback } from "@/components/common/route-navigation-link";
import { useEffect, useMemo, useState } from "react";

import { ActivityArt } from "@/components/common/activity-art";
import { Button, ButtonLink } from "@/components/common/button";
import { ReadingPassportPanel } from "@/components/dashboard/reading-passport-panel";
import { OwlGuide } from "@/components/dashboard/owl-guide";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { useTranslations } from "@/hooks/use-i18n";
import { useReportServices } from "@/hooks/use-report-services";
import { cn } from "@/lib/utils/cn";
import type { ChildProfileDTO } from "@/types/child";
import type { DashboardLatestSessionDTO } from "@/types/profile";
import styles from "./home.module.css";

interface ReadingDeskProps {
  child?: Pick<ChildProfileDTO, "id" | "alias">;
  hasProfiles: boolean;
  isLoadingProfiles?: boolean;
  latestSession?: DashboardLatestSessionDTO | null;
  summarySource?: "dashboard-summary" | "fallback";
  onChooseBook: () => void;
  onScan?: () => void;
  onPlay?: () => void;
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
  onScan,
  onPlay,
}: ReadingDeskProps) {
  const tParent = useTranslations("parent");
  const tNavigation = useTranslations("navigation");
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
  const isPassportTab = Boolean(child && deskTab === "passport");
  const guideInstruction = recent?.resumable
    ? tParent("desk.resumeGuide", { action: tParent("desk.resumeButton") })
    : child
      ? tParent("desk.openGuide", { action: tParent("desk.chooseBookButton") })
      : hasProfiles
        ? tParent("desk.selectGuide")
        : tParent("desk.createGuide", {
            action: tParent("desk.createFirstChildButton"),
          });
  const tabClass = (active: boolean) =>
    cn(styles.tab, active && styles.currentTab);
  const primaryClass = cn(styles.primary, "min-h-12 min-w-0");
  const nextArrow = (
    <ArrowRight
      aria-hidden="true"
      className="size-5 shrink-0 viread-rtl-flip"
    />
  );

  return (
    <section
      aria-label={
        isPassportTab ? tParent("passport.passportTabLabel") : undefined
      }
      aria-labelledby={isPassportTab ? undefined : "desk-title"}
      className={cn(
        styles.desk,
        !isMobile && "family-reading-desk",
        !isMobile && isPassportTab && "family-reading-desk--passport",
      )}
      data-testid="family-reading-desk"
    >
      <div className={cn(styles.scene, isPassportTab && styles.passport)}>
        {child ? (
          <div
            aria-label={tParent("passport.tabGroupAria")}
            className={styles.tabs}
            role="tablist"
            onKeyDown={(event) => {
              if (
                !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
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
              <BookOpen aria-hidden="true" className="size-5 shrink-0" />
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
              <Award
                aria-hidden="true"
                className="size-5 shrink-0 text-[#925004]"
              />
              {tParent("passport.passportTabLabel")}
            </button>
          </div>
        ) : null}
        <div
          className={isPassportTab ? styles.passportPanel : styles.panel}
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
              <div className={styles.intro}>
                {child ? (
                  <p className={styles.hello}>
                    {tParent("desk.greeting", { alias: child.alias })}
                  </p>
                ) : null}
                <h2 id="desk-title" className={styles.heading}>
                  {recent?.resumable ? (
                    <bdi>{recent.title}</bdi>
                  ) : (
                    tParent("desk.defaultHeading")
                  )}
                </h2>
                {!child ? (
                  <p className={styles.note}>
                    {isLoadingProfiles
                      ? tParent("desk.loadingProfiles")
                      : hasProfiles
                        ? tParent("desk.selectChildPrompt")
                        : tParent("desk.createFirstChildPrompt")}
                  </p>
                ) : null}
              </div>
              <div className={styles.controls}>
                {recent?.resumable ? (
                  <>
                    <Link
                      href={recent.href}
                      prefetch={false}
                      className={primaryClass}
                    >
                      <Play
                        aria-hidden="true"
                        fill="currentColor"
                        className="size-5 shrink-0"
                      />
                      {tParent("desk.resumeButton")}
                      {nextArrow}
                      <LinkPendingFeedback />
                    </Link>
                    <button
                      type="button"
                      className={cn(styles.alternative, "min-h-11")}
                      onClick={onChooseBook}
                    >
                      <BookOpen
                        aria-hidden="true"
                        className="size-5 shrink-0"
                      />
                      {tParent("desk.chooseBookButton")}
                    </button>
                  </>
                ) : hasProfiles || isLoadingProfiles ? (
                  <Button
                    onClick={onChooseBook}
                    fullWidth={false}
                    size="compact"
                    className={primaryClass}
                    disabled={isLoadingProfiles && !child}
                  >
                    <BookOpen aria-hidden="true" className="size-6 shrink-0" />
                    {tParent("desk.chooseBookButton")}
                    {nextArrow}
                  </Button>
                ) : (
                  <ButtonLink
                    href="/children/new"
                    className={primaryClass}
                    fullWidth={false}
                    size="compact"
                  >
                    {tParent("desk.createFirstChildButton")}
                    {nextArrow}
                  </ButtonLink>
                )}
                {recent && !recent.resumable ? (
                  <Link
                    className={cn(styles.recent, "min-h-11")}
                    href={recent.href}
                    prefetch={false}
                  >
                    <span>
                      {tParent("desk.latestReadPrefix", {
                        title: recent.title,
                      })}
                    </span>
                    {nextArrow}
                    <LinkPendingFeedback />
                  </Link>
                ) : null}
              </div>
              {!isLoadingProfiles ? (
                <OwlGuide
                  key={child?.id ?? "no-child"}
                  instruction={guideInstruction}
                  isMobile={isMobile}
                />
              ) : null}
            </>
          )}
        </div>
      </div>
      {hasProfiles && !isLoadingProfiles ? (
        <div
          className={styles.activities}
          role="group"
          aria-label={tParent("dashboard.readingActionsTitle")}
        >
          {child ? (
            <Link
              className={cn(styles.activity, styles.practice, "min-h-[68px]")}
              data-testid="quick-practice-link"
              href={`/entertainment?practice=1&childId=${encodeURIComponent(child.id)}`}
              prefetch={false}
            >
              <span className={styles.picture} aria-hidden="true">
                <ActivityArt compact game="SENTENCE_SHOOTER" />
              </span>
              <span>{tNavigation("parent.quickPractice")}</span>
              {nextArrow}
              <LinkPendingFeedback />
            </Link>
          ) : null}
          {onScan ? (
            <button
              type="button"
              onClick={onScan}
              className={cn(styles.activity, styles.scan, "min-h-[68px]")}
            >
              <span className={styles.picture} aria-hidden="true">
                <ActivityArt compact game="PICTURE_DESCRIPTION" />
                <Camera className={styles.camera} strokeWidth={2.35} />
              </span>
              <span>{tParent("dashboard.scanBookTitle")}</span>
              {nextArrow}
            </button>
          ) : null}
          {onPlay ? (
            <button
              type="button"
              onClick={onPlay}
              className={cn(styles.activity, styles.play, "min-h-[68px]")}
              aria-label={tParent("dashboard.entertainmentTitle")}
            >
              <span className={styles.picture} aria-hidden="true">
                <ActivityArt compact game="MEMORY_GAME" />
                <Gamepad2 className={styles.gamepad} />
              </span>
              <span>{tParent("dashboard.entertainmentTitle")}</span>
              {nextArrow}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
