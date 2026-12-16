import { LoaderCircle } from "lucide-react";

interface ReadingWaitStatusProps {
  label: string;
  testId: string;
}

/** The reader knows what is pending, but cannot predict when it will finish. */
export function ReadingWaitStatus({ label, testId }: ReadingWaitStatusProps) {
  return (
    <div
      className="flex items-center gap-2 py-1 text-sm font-semibold text-ink"
      data-testid={testId}
      role="status"
    >
      <LoaderCircle
        aria-hidden="true"
        className="size-4 shrink-0 text-primary motion-safe:animate-spin"
      />
      {label}
    </div>
  );
}
