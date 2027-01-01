"use client";

import { useContext, useState, type ReactNode } from "react";
import { ButtonLink } from "@/components/common/button";
import { AppStoreContext } from "@/components/providers/app-store-provider";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useTranslations } from "@/hooks/use-i18n";

/**
 * A change in the profile picker can arrive from another tab while a live
 * reader is still mounted. Retire the subtree in that render, including its
 * microphone, narration, timers and pending requests. A later return to the
 * same profile must not restart the old turn.
 */
export function ReadingProfileBoundary({
  children,
  requestedChildId,
  followSelection = false,
}: {
  readonly children: ReactNode;
  readonly requestedChildId?: string;
  readonly followSelection?: boolean;
}) {
  const auth = useAuthRuntime();
  const parentId = auth.session?.user?.id ?? auth.initialUserId ?? null;
  const childId = useContext(AppStoreContext)?.selectedChildId ?? null;
  const t = useTranslations("parent");
  const [scope, setScope] = useState({
    parentId,
    childId,
    ended: false,
    openingChildId: childId,
  });

  // The first selection may arrive before a direct session link resolves.
  // Verify it against the reader reported by that session as soon as known.
  const conflict =
    !!requestedChildId &&
    !!childId &&
    childId !== scope.openingChildId &&
    childId !== requestedChildId;
  if (
    !scope.ended &&
    (conflict || parentId !== scope.parentId || childId !== scope.childId)
  ) {
    // Initial account hydration and the verified selection of a child from a
    // direct practice link are not a change away from an established reader.
    const accountChanged = !!scope.parentId && parentId !== scope.parentId;
    const moved =
      childId !== scope.childId &&
      childId !== requestedChildId &&
      (!!scope.childId || !!requestedChildId);
    // A list without a pinned child can load a fresh list for the new reader.
    // A book or a pinned word must never be reassigned to that reader.
    const refreshList = moved && followSelection && !!childId;
    setScope({
      parentId,
      childId,
      ended: accountChanged || conflict || (moved && !refreshList),
      openingChildId: scope.openingChildId,
    });
  }
  if (scope.ended) {
    return (
      <section className="mx-auto flex w-full max-w-[720px] flex-col gap-4 p-4">
        <p role="status">{t("dashboard.invalidSelectionNotice")}</p>
        <ButtonLink href="/dashboard" variant="quiet">
          {t("dashboard.selectChildHeading")}
        </ButtonLink>
      </section>
    );
  }
  return children;
}
