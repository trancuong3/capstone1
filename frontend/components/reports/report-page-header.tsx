import { PageHeader } from "@/components/common/page-header";
import type { ReactNode } from "react";

interface ReportPageHeaderProps {
  readonly eyebrow?: string;
  readonly title: string;
  readonly description: string;
  readonly action?: ReactNode;
}

export function ReportPageHeader({
  action,
  description,
  eyebrow,
  title,
}: ReportPageHeaderProps) {
  return (
    <PageHeader
      action={action}
      actionClassName="sm:w-auto lg:mt-1 lg:self-start"
      className="mb-0 pb-2.5! [&>div>p]:max-w-3xl [&>div>p]:text-pretty"
      description={description}
      eyebrow={eyebrow}
      title={title}
    />
  );
}
