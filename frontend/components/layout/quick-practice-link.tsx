import { Gamepad2 } from "lucide-react";

import { ButtonLink } from "@/components/common/button";
import { LinkPendingFeedback } from "@/components/common/route-navigation-link";
import { useTranslations } from "@/hooks/use-i18n";

// The hub resolves the selected profile and its current, authorized practice queue.
export function QuickPracticeLink({
  primary = false,
  childId,
}: {
  primary?: boolean;
  childId: string;
}) {
  const t = useTranslations("navigation");
  return (
    <ButtonLink
      className="min-h-12 min-w-0 px-3 py-2 [overflow-wrap:anywhere]"
      data-testid="quick-practice-link"
      href={`/entertainment?practice=1&childId=${encodeURIComponent(childId)}`}
      size="compact"
      variant={primary ? "primary" : "outline"}
    >
      <Gamepad2 aria-hidden="true" className="size-5 shrink-0" />
      <span>{t("parent.quickPractice")}</span>
      <LinkPendingFeedback />
    </ButtonLink>
  );
}
