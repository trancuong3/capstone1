import type { Metadata } from "next";

import { ScanTaskResult } from "@/components/tasks/scan-task-result";
import { StudioTasksPageScreen } from "@/components/tasks/studio-tasks-page-screen";

export const metadata: Metadata = {
  title: "Trung tâm tác vụ AI — ViRead Studio",
};

export default async function StudioTasksPage({
  searchParams,
}: {
  readonly searchParams: Promise<{ scanId?: string | string[] }>;
}) {
  const { scanId } = await searchParams;
  if (typeof scanId === "string" && scanId)
    return <ScanTaskResult key={scanId} scanId={scanId} />;
  return <StudioTasksPageScreen viewMode="parent" />;
}
