import type { Metadata } from "next";

import { EntertainmentScreen } from "@/components/entertainment/entertainment-screen";
import { translateMessage } from "@/lib/i18n/formatter";
import { getServerI18n } from "@/lib/i18n/server";
import { viMessages } from "@/messages/vi";

export async function generateMetadata(): Promise<Metadata> {
  const { locale, messages } = await getServerI18n();
  return {
    title: translateMessage(
      messages,
      viMessages,
      locale,
      "entertainment.hub.title",
    ),
    description: translateMessage(
      messages,
      viMessages,
      locale,
      "entertainment.hub.subtitle",
    ),
  };
}

export default async function EntertainmentPage({
  searchParams,
}: {
  searchParams: Promise<{
    practice?: string | string[];
    childId?: string | string[];
  }>;
}) {
  const { practice, childId } = await searchParams;
  const startPractice = practice === "1";
  return (
    <EntertainmentScreen
      key={String(startPractice)}
      startPractice={startPractice}
      requestedChildId={
        startPractice && typeof childId === "string"
          ? childId.trim() || undefined
          : undefined
      }
    />
  );
}
