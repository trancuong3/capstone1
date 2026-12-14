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
  // Lấy tên bé từ hồ sơ gắn với chính phiên đang xuất giấy. Có thể phụ huynh đã chọn bé
  // khác trên bảng điều khiển.
  const session = await sessionService.get(sessionId);
  if (signal.aborted || session.id !== sessionId) return null;
  const child = await childService.get(session.child_id, signal);
  if (
    signal.aborted ||
    child.id !== session.child_id ||
    (parentId && child.parent_id !== parentId)
  )
    return null;
  // Phân biệt phiên đã lưu, đã kết thúc một phần và đã
  // đọc hết phạm vi để chọn đúng lời trên giấy khen.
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

// Chỉ cộng số từ từ báo cáo chính của mỗi trang. Các lần so sánh khác vẫn có thể nâng mức
// chính xác tốt nhất.
export function sessionCertificateStats(
  groups: readonly SessionPageReportGroup[],
) {
  let words = 0;
  let best: number | null = null;
  for (const group of groups) {
    // Đếm số từ một lần theo bản chính của mỗi nhóm. Thành tích tốt nhất được xét trên cả các
    // lần so sánh bổ sung.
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
