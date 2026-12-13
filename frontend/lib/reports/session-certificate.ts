import type { ChildService } from "@/lib/api/child-service";
import type { SessionService } from "@/lib/api/session-service";
import type { SessionPageReportGroup } from "@/lib/utils/session-report-grouping";

// Resolve the reader from the saved session, never from the dashboard selection.
export async function loadSessionCertificateReader(
  sessionId: string,
  parentId: string | null,
  sessionService: Pick<SessionService, "get">,
  childService: Pick<ChildService, "get">,
  signal: AbortSignal,
) {
  const session = await sessionService.get(sessionId);
  if (signal.aborted || session.id !== sessionId) return null;
  const child = await childService.get(session.child_id, signal);
  if (
    signal.aborted ||
    child.id !== session.child_id ||
    (parentId && child.parent_id !== parentId)
  )
    return null;
  const partial =
    session.selected_range_pages != null &&
    (session.pages_completed == null ||
      session.pages_completed < session.selected_range_pages);
  return {
    alias: child.alias.trim(),
    grade: child.grade,
    achievementKey:
      session.state !== "FINISHED"
        ? "sessions.detail.savedSessionTitle"
        : partial
          ? "sessions.detail.partialCompleteBadge"
          : "printCertificate.sessionAchievement",
  };
}

export function sessionCertificateStats(
  groups: readonly SessionPageReportGroup[],
) {
  let words = 0;
  let best: number | null = null;
  for (const group of groups) {
    for (const report of group.allReports) {
      const assessed =
        report.summary.initial_assessment?.filter(
          (word) => word.status !== "UNCERTAIN",
        ) ?? report.alignment.filter((row) => row.book_word !== null);
      // A repeated comparison can improve best accuracy, but never adds a page.
      if (report === group.primaryReport) words += assessed.length;
      if (!assessed.length) continue;
      const correct = assessed.filter(
        (item) => item.status === "CORRECT" || item.status === "MATCH",
      ).length;
      best = Math.max(best ?? 0, Math.round((correct / assessed.length) * 100));
    }
  }
  return {
    pages: groups.length,
    words,
    accuracy: best == null ? "—" : `${best}%`,
  };
}
