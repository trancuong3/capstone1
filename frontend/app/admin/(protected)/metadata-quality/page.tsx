import type { Metadata } from "next";
import { z } from "zod";

import { AdminQualityHubScreen } from "@/components/admin/admin-quality-hub-screen";
import { translateMessage } from "@/lib/i18n/formatter";
import { getServerAdminI18n } from "@/lib/i18n/server";
import { parseQualityHubTab } from "@/lib/utils/quality-hub-tab";

export async function generateMetadata(): Promise<Metadata> {
  const { locale, messages, fallbackMessages } = await getServerAdminI18n();
  return {
    title: translateMessage(
      messages,
      fallbackMessages,
      locale,
      "admin.routes.metadataQualityTitle",
    ),
  };
}

// Chuyển bộ lọc chất lượng metadata từ URL vào danh sách sách cần rà soát.
export default async function MetadataQualityPage({
  searchParams,
}: {
  searchParams: Promise<{
    tab?: string | string[];
    bookId?: string | string[];
  }>;
}) {
  const query = await searchParams;
  const initialTab = parseQualityHubTab(
    typeof query.tab === "string" ? query.tab : undefined,
  );
  const target = z.guid().safeParse(query.bookId);
  const initialBookId =
    initialTab === "approval" && target.success
      ? target.data.toLowerCase()
      : undefined;
  return (
    <AdminQualityHubScreen
      key={initialBookId}
      initialTab={initialTab}
      initialBookId={initialBookId}
    />
  );
}
