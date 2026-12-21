"use client";

import {
  ArrowUpRight,
  BarChart3,
  Camera,
  Check,
  History,
  Music2,
  Plus,
  UsersRound,
  Volume2,
} from "lucide-react";
import Link from "next/link";
import type { RefObject } from "react";

import { FiveMinuteTrainCtaCard } from "@/components/adaptive/five-minute-train-cta-card";
import { ChildProfileCard } from "@/components/children/child-profile-card";
import { Skeleton } from "@/components/common/skeleton";
import { ParentVoiceSettings } from "@/components/dashboard/parent-voice-settings";
import { FamilyReadingDesk } from "@/components/dashboard/family-reading-desk";
import { useTranslations } from "@/hooks/use-i18n";
import { cn } from "@/lib/utils/cn";
import type { ChildProfileDTO } from "@/types/child";
import type { DashboardLatestSessionDTO } from "@/types/profile";

interface MobileDashboardProps {
  comfortNote?: React.ReactNode;
  profiles: ChildProfileDTO[];
  selectedChild?: ChildProfileDTO;
  latestSessionForSelected: DashboardLatestSessionDTO | null;
  summarySource?: "dashboard-summary" | "fallback";
  isLoading: boolean;
  selectionRequired: boolean;
  invalidSelection: boolean;
  pendingSelection?: React.ReactNode;
  showProfilePicker: boolean;
  selectionSectionRef: RefObject<HTMLElement | null>;
  onSelectChild: (child: ChildProfileDTO) => void;
  onChildSettingsUpdated?: (updatedChild: ChildProfileDTO) => void;
  onReadingAction: (
    destination: "/books" | "/book-scanner" | "/entertainment",
  ) => void;
}

// Mang mã bé đã chọn sang lịch sử, tiến bộ và danh sách từ khó để các lối tắt trên điện
// thoại cùng mở một hồ sơ.
export function MobileDashboard({
  comfortNote,
  profiles,
  selectedChild,
  latestSessionForSelected,
  summarySource,
  isLoading,
  selectionRequired,
  invalidSelection,
  pendingSelection,
  showProfilePicker,
  selectionSectionRef,
  onSelectChild,
  onChildSettingsUpdated,
  onReadingAction,
}: MobileDashboardProps) {
  const t = useTranslations();
  const desk = (
    <FamilyReadingDesk
      key={selectedChild?.id ?? "family"}
      child={selectedChild}
      hasProfiles={profiles.length > 0}
      isLoadingProfiles={isLoading}
      latestSession={latestSessionForSelected}
      summarySource={summarySource}
      onChooseBook={() => onReadingAction("/books")}
    />
  );

  return (
    <section className="flex w-full flex-col gap-4 pb-2">
      <header className="flex flex-wrap items-center justify-between gap-x-2">
        <h1 className="book-title text-xl leading-tight text-ink">
          {t("parent.dashboard.familyTitle")}
        </h1>
        <div className="flex items-center gap-1">
          <Link
            href="/children"
            aria-label={t("parent.dashboard.manageProfiles")}
            title={t("parent.dashboard.manageProfiles")}
            className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-full text-sm font-bold text-primary transition-colors hover:bg-sky focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
          >
            <UsersRound aria-hidden="true" size={19} />
            <span
              className={
                showProfilePicker ? undefined : "hidden min-[500px]:inline"
              }
            >
              {t("parent.dashboard.manageProfiles")}
            </span>
          </Link>
          {!showProfilePicker ? (
            <Link
              href="/children/new"
              aria-label={t("parent.dashboard.createChildLink")}
              title={t("parent.dashboard.createChildLink")}
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full border border-border bg-white text-primary hover:bg-sky focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
            >
              <Plus aria-hidden="true" size={20} />
            </Link>
          ) : null}
        </div>
      </header>
      {comfortNote}
      {selectedChild && !selectionRequired ? desk : null}

      {showProfilePicker ? (
        <section
          id="child-selection"
          ref={selectionSectionRef}
          tabIndex={-1}
          aria-labelledby="child-selection-title"
          aria-busy={isLoading ? "true" : undefined}
          className={cn(
            "scroll-mt-6 rounded-2xl focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary",
            selectionRequired && "family-profiles-prompt",
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2
              id="child-selection-title"
              className="text-lg font-extrabold text-ink"
            >
              {t("parent.dashboard.selectChildHeading")}
            </h2>
            {!isLoading && profiles.length > 0 ? (
              <Link
                href="/children/new"
                className="inline-flex min-h-11 items-center justify-center gap-2 rounded-2xl border border-border bg-white px-3 text-sm font-bold text-primary transition-colors hover:bg-sky focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
              >
                <Plus aria-hidden="true" size={16} />
                <span>{t("parent.dashboard.createChildLink")}</span>
              </Link>
            ) : null}
          </div>
          {selectionRequired && profiles.length > 0 ? (
            <p
              role="status"
              className="mt-2 rounded-control bg-warning-surface px-3 py-2 text-sm font-semibold leading-snug text-warning"
            >
              <span>
                {invalidSelection
                  ? t("parent.dashboard.invalidSelectionNotice")
                  : t("parent.dashboard.missingSelectionNotice")}
              </span>
              {pendingSelection}
            </p>
          ) : null}
          {isLoading ? (
            <div
              className="mt-3 flex flex-col gap-2.5"
              aria-label={t("parent.dashboard.loadingChildrenAria")}
            >
              <span className="sr-only" role="status">
                {t("common.states.loading")}
              </span>
              <Skeleton className="h-20 w-full rounded-control" />
              <Skeleton className="h-20 w-full rounded-control" />
            </div>
          ) : selectedChild && !selectionRequired ? (
            <div className="mt-2 flex flex-wrap gap-2">
              {profiles.map((child) => {
                const active = child.id === selectedChild.id;
                return (
                  <button
                    key={child.id}
                    type="button"
                    aria-label={t("parent.children.cardAria", {
                      alias: child.alias,
                      grade: child.grade,
                    })}
                    aria-pressed={active}
                    onClick={() => onSelectChild(child)}
                    className={cn(
                      "inline-flex min-h-12 min-w-0 max-w-full items-center gap-2 rounded-full border px-3.5 py-1.5 text-sm font-bold focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary",
                      active
                        ? "border-primary/35 bg-sky text-primary-hover"
                        : "border-border bg-white text-ink hover:bg-sky/50",
                    )}
                  >
                    {active ? (
                      <Check aria-hidden="true" className="size-4 shrink-0" />
                    ) : null}
                    <bdi className="[overflow-wrap:anywhere]">
                      {child.alias}
                    </bdi>
                    <span className="text-xs font-semibold text-muted">
                      {t("parent.children.gradeLabel", { grade: child.grade })}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : profiles.length ? (
            <div className="mt-2 flex flex-col gap-2.5 [&>button]:rounded-2xl">
              {profiles.map((child) => (
                <ChildProfileCard
                  key={child.id}
                  child={child}
                  selected={selectedChild?.id === child.id}
                  onSelect={() => onSelectChild(child)}
                />
              ))}
            </div>
          ) : (
            <p className="mt-2 text-body leading-relaxed text-muted">
              {t("parent.dashboard.emptyChildrenDescription")}
            </p>
          )}
        </section>
      ) : null}

      {!selectedChild || selectionRequired ? desk : null}

      {!isLoading && selectedChild ? (
        <FiveMinuteTrainCtaCard
          childAlias={selectedChild.alias}
          childId={selectedChild.id}
          sourceSurface="dashboard"
        />
      ) : null}

      {!isLoading ? (
        <ParentVoiceSettings
          selectedChild={selectedChild ?? null}
          onChildSettingsUpdated={onChildSettingsUpdated}
        />
      ) : null}

      {!isLoading && profiles.length > 0 ? (
        <section
          aria-labelledby="reading-actions-title"
          className="flex flex-col gap-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-x-3">
            <h2
              id="reading-actions-title"
              className="text-lg font-extrabold text-ink"
            >
              {t("parent.dashboard.readingActionsTitle")}
            </h2>
            <Link
              href={
                selectedChild
                  ? `/sessions?childId=${encodeURIComponent(selectedChild.id)}`
                  : "/sessions"
              }
              className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full px-2 text-sm font-bold text-primary transition-colors hover:bg-sky focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
            >
              <History aria-hidden="true" size={16} />
              <span>{t("parent.dashboard.readingHistoryLink")}</span>
            </Link>
          </div>
          <div className="flex flex-col gap-2.5">
            <button
              type="button"
              aria-label={t("parent.dashboard.scanBookTitle")}
              className="flex min-h-[68px] w-full items-center gap-3.5 rounded-2xl border border-border bg-white px-4 py-3 text-start shadow-2xs transition-colors hover:border-primary/60 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
              onClick={() => onReadingAction("/book-scanner")}
            >
              <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-book-orange text-[#964623]">
                <Camera aria-hidden="true" className="size-5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-base font-extrabold leading-snug text-ink">
                  {t("parent.dashboard.scanBookTitle")}
                </span>
                <span className="mt-0.5 block text-sm leading-snug text-muted">
                  {t("parent.dashboard.scanBookDesc")}
                </span>
              </span>
              <ArrowUpRight
                aria-hidden="true"
                className="size-4 shrink-0 text-muted viread-rtl-flip"
              />
            </button>
            <Link
              className="flex min-h-[68px] w-full items-center gap-3.5 rounded-2xl border border-border bg-white px-4 py-3 text-start shadow-2xs transition-colors hover:border-primary/60 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
              href={
                selectedChild
                  ? `/reports?childId=${encodeURIComponent(selectedChild.id)}`
                  : "/reports"
              }
            >
              <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-[#dceffd] text-[#225c84]">
                <BarChart3 aria-hidden="true" className="size-5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-base font-extrabold leading-snug text-ink">
                  {t("parent.dashboard.progressTitle")}
                </span>
                <span className="mt-0.5 block text-sm leading-snug text-muted">
                  {t("parent.dashboard.progressDesc")}
                </span>
              </span>
              <ArrowUpRight
                aria-hidden="true"
                className="size-4 shrink-0 text-muted viread-rtl-flip"
              />
            </Link>
            <Link
              className="flex min-h-[68px] w-full items-center gap-3.5 rounded-2xl border border-border bg-white px-4 py-3 text-start shadow-2xs transition-colors hover:border-primary/60 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
              href={
                selectedChild
                  ? `/reports/difficult-words?childId=${encodeURIComponent(selectedChild.id)}`
                  : "/reports/difficult-words"
              }
            >
              <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-warning-surface text-warning">
                <Volume2 aria-hidden="true" className="size-5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-base font-extrabold leading-snug text-ink">
                  {t("parent.dashboard.difficultWordsLink")}
                </span>
              </span>
              <ArrowUpRight
                aria-hidden="true"
                className="size-4 shrink-0 text-muted viread-rtl-flip"
              />
            </Link>
            <button
              type="button"
              aria-label={t("parent.dashboard.entertainmentTitle")}
              className="flex min-h-[68px] w-full items-center gap-3.5 rounded-2xl border border-border bg-white px-4 py-3 text-start shadow-2xs transition-colors hover:border-primary/60 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
              onClick={() => onReadingAction("/entertainment")}
            >
              <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-[#ffedab] text-[#835815]">
                <Music2 aria-hidden="true" className="size-5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-base font-extrabold leading-snug text-ink">
                  {t("parent.dashboard.entertainmentTitle")}
                </span>
                <span className="mt-0.5 block text-sm leading-snug text-muted">
                  {t("parent.dashboard.entertainmentDesc")}
                </span>
              </span>
              <ArrowUpRight
                aria-hidden="true"
                className="size-4 shrink-0 text-muted viread-rtl-flip"
              />
            </button>
          </div>
        </section>
      ) : null}
    </section>
  );
}
