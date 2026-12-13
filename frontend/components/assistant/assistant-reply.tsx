"use client";

import { ChevronLeft, ChevronRight, ListOrdered, Rows3 } from "lucide-react";
import { memo, useMemo, type ReactNode } from "react";

import { useI18n } from "@/hooks/use-i18n";
import { cn } from "@/lib/utils/cn";

const INLINE_MD_TOKEN_RE = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\n]+\*)/g;

function renderInlineMarkdown(text: string, keyPrefix: string): ReactNode {
  const parts = text.split(INLINE_MD_TOKEN_RE);
  if (parts.length === 1) return text;
  return parts.map((segment, index) => {
    if (!segment) return null;
    if (
      segment.length > 4 &&
      segment.startsWith("**") &&
      segment.endsWith("**")
    ) {
      return (
        <strong className="font-bold text-ink" key={`${keyPrefix}-b-${index}`}>
          {segment.slice(2, -2)}
        </strong>
      );
    }
    if (
      segment.length > 2 &&
      segment.startsWith("`") &&
      segment.endsWith("`")
    ) {
      return (
        <code
          className="rounded bg-canvas px-1 py-0.5 font-mono text-[11px] font-semibold text-primary-hover"
          key={`${keyPrefix}-c-${index}`}
        >
          {segment.slice(1, -1)}
        </code>
      );
    }
    if (
      segment.length > 2 &&
      segment.startsWith("*") &&
      segment.endsWith("*") &&
      !segment.startsWith("**")
    ) {
      return (
        <em className="italic" key={`${keyPrefix}-i-${index}`}>
          {segment.slice(1, -1)}
        </em>
      );
    }
    return segment;
  });
}

function renderFormattedReply(content: string): ReactNode {
  const lines = content.split("\n").filter((line) => line.trim().length > 0);
  return (
    <div className="space-y-1">
      {lines.map((line, idx) => {
        const trimmed = line.trim();
        const headingMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
        if (headingMatch) {
          return (
            <p className="font-bold text-ink break-words" key={idx}>
              {renderInlineMarkdown(headingMatch[1], `h-${idx}`)}
            </p>
          );
        }
        const isBullet =
          trimmed.startsWith("•") ||
          trimmed.startsWith("- ") ||
          trimmed.startsWith("* ");
        const cleanText = isBullet
          ? trimmed.replace(/^[•\-*]\s*/, "")
          : trimmed;
        if (isBullet) {
          return (
            <div className="flex items-start gap-1.5" key={idx}>
              <span
                aria-hidden="true"
                className="mt-1.5 size-1.5 shrink-0 rounded-full bg-primary/70"
              />
              <span className="min-w-0 break-words">
                {renderInlineMarkdown(cleanText, `li-${idx}`)}
              </span>
            </div>
          );
        }
        return (
          <p className="break-words" key={idx}>
            {renderInlineMarkdown(cleanText, `p-${idx}`)}
          </p>
        );
      })}
    </div>
  );
}

// Only offer paging for one complete ordered list. Preserve every other
// Markdown reply verbatim, including mixed lists, footnotes and warnings.
function readSteps(content: string) {
  const lines = content
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const first = lines.findIndex((line) => /^1[.)]\s+\S/.test(line));
  if (
    first === -1 ||
    first > 2 ||
    lines.length - first < 2 ||
    lines.length - first > 12
  )
    return null;
  const steps: string[] = [];
  for (const line of lines.slice(first)) {
    const match = /^(\d+)[.)]\s+(.+)$/.exec(line);
    if (!match || Number(match[1]) !== steps.length + 1) return null;
    steps.push(match[2]);
  }
  return { intro: lines.slice(0, first).join("\n"), steps };
}

export const AssistantReply = memo(function AssistantReply({
  content,
  stepIndex,
  onStepChange,
  messageId,
}: {
  readonly content: string;
  readonly stepIndex?: number;
  readonly messageId: string;
  readonly onStepChange: (id: string, next?: number) => void;
}) {
  const { t } = useI18n();
  const guide = useMemo(() => readSteps(content), [content]);
  if (!guide) return renderFormattedReply(content);

  const { intro, steps } = guide;
  const viewingStep =
    stepIndex !== undefined && stepIndex >= 0 && stepIndex < steps.length;
  const controlClass =
    "grid size-7 shrink-0 place-items-center rounded-full border border-primary/20 bg-white text-primary-hover transition-colors hover:bg-sky focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-default disabled:opacity-35";
  return (
    <div className="space-y-2 [overflow-wrap:anywhere]">
      {intro && <div className="font-bold">{renderFormattedReply(intro)}</div>}
      <div className="flex flex-wrap items-center justify-between gap-1">
        <button
          className="inline-flex min-h-7 items-center gap-1 rounded-full bg-sky/80 px-2.5 py-1 text-[11px] font-extrabold text-primary-hover hover:bg-sky focus-visible:outline-2 focus-visible:outline-primary"
          data-testid="viread-assistant-step-toggle"
          onClick={() => onStepChange(messageId, viewingStep ? undefined : 0)}
          type="button"
        >
          {viewingStep ? (
            <Rows3 aria-hidden="true" className="size-3.5" />
          ) : (
            <ListOrdered aria-hidden="true" className="size-3.5" />
          )}
          {t(
            viewingStep
              ? "common.assistant.allSteps"
              : "common.assistant.stepByStep",
          )}
        </button>
        {viewingStep && (
          <span className="text-[11px] font-extrabold tabular-nums text-primary-hover">
            {t("common.assistant.stepProgress", {
              current: stepIndex + 1,
              total: steps.length,
            })}
          </span>
        )}
      </div>
      {viewingStep ? (
        <div className="space-y-2">
          <div aria-hidden="true" className="flex gap-1">
            {steps.map((_, index) => (
              <span
                key={index}
                className={cn(
                  "h-1 flex-1 rounded-full",
                  index <= stepIndex ? "bg-primary" : "bg-border/65",
                )}
              />
            ))}
          </div>
          <div
            aria-live="polite"
            aria-atomic="true"
            data-testid="viread-assistant-step-content"
          >
            {renderInlineMarkdown(steps[stepIndex], "current")}
          </div>
          <div className="flex items-center justify-between gap-2">
            <button
              aria-label={t("common.assistant.previousStep")}
              className={controlClass}
              disabled={stepIndex === 0}
              onClick={() => onStepChange(messageId, stepIndex - 1)}
              title={t("common.assistant.previousStep")}
              type="button"
            >
              <ChevronLeft
                aria-hidden="true"
                className="size-4 viread-rtl-flip"
              />
            </button>
            <button
              aria-label={t("common.assistant.nextStep")}
              className={controlClass}
              disabled={stepIndex === steps.length - 1}
              onClick={() => onStepChange(messageId, stepIndex + 1)}
              title={t("common.assistant.nextStep")}
              type="button"
            >
              <ChevronRight
                aria-hidden="true"
                className="size-4 viread-rtl-flip"
              />
            </button>
          </div>
        </div>
      ) : (
        <ol className="space-y-2">
          {steps.map((step, index) => (
            <li className="flex items-start gap-2" key={index}>
              <span
                aria-hidden="true"
                className="mt-px grid size-[18px] shrink-0 place-items-center rounded-full bg-sky text-[11px] font-extrabold text-primary-hover"
              >
                {index + 1}
              </span>
              <span className="min-w-0">
                {renderInlineMarkdown(step, String(index))}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
});
