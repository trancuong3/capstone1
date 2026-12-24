"use client";

import { Volume2 } from "lucide-react";
import dynamic from "next/dynamic";
import { useState } from "react";

import { Skeleton } from "@/components/common/skeleton";
import type { AiTeacherVoiceSectionProps } from "@/components/dashboard/ai-teacher-voice-section";
import { useTranslations } from "@/hooks/use-i18n";

const AiTeacherVoiceSection = dynamic(
  () =>
    import("@/components/dashboard/ai-teacher-voice-section").then(
      (mod) => mod.AiTeacherVoiceSection,
    ),
  { loading: () => <Skeleton className="h-44 w-full rounded-card" /> },
);

export function ParentVoiceSettings(props: AiTeacherVoiceSectionProps) {
  const t = useTranslations("parent");
  const [isOpen, setIsOpen] = useState(false);

  return (
    <details
      className="rounded-card border border-border bg-white p-4 sm:p-5"
      onToggle={(event) => setIsOpen(event.currentTarget.open)}
    >
      <summary className="min-h-11 cursor-pointer rounded-control font-bold text-ink focus-visible:outline-3 focus-visible:outline-primary">
        <Volume2
          aria-hidden="true"
          className="me-2 inline size-5 text-primary"
        />
        {t("teacherVoice.title")}
      </summary>
      {isOpen ? (
        <AiTeacherVoiceSection
          key={props.selectedChild?.id ?? "family"}
          {...props}
        />
      ) : null}
    </details>
  );
}
