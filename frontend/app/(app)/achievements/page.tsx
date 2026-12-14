import { redirect } from "next/navigation";

import { firstQueryValue } from "@/lib/utils/report-state";

interface AchievementsPageProps {
  readonly searchParams: Promise<{ childId?: string | string[] }>;
}

export default async function AchievementsPage({
  searchParams,
}: AchievementsPageProps) {
  // Giữ liên kết thành tích cũ hoạt động bằng cách
  // chuyển tới màn báo cáo và mang theo mã bé nếu có.
  const childId = firstQueryValue((await searchParams).childId);
  redirect(
    childId ? `/reports?childId=${encodeURIComponent(childId)}` : "/reports",
  );
}
