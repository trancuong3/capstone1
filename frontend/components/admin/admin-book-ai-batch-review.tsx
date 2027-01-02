"use client";

import { LoaderCircle, Sparkles, X } from "lucide-react";
import Link from "next/link";
import {
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { BatchPageLink } from "@/components/admin/admin-batch-safety-confirmation";
import { AdminBadge } from "@/components/admin/admin-ui";
import { AiProgressBar } from "@/components/common/ai-progress-bar";
import { Button } from "@/components/common/button";
import { Modal } from "@/components/common/modal";
import { LinkPendingFeedback } from "@/components/common/route-navigation-link";
import { StatusMessage } from "@/components/common/status-message";
import { useOptionalAiTaskCenter } from "@/components/tasks/ai-task-center-provider";
import { useAdminServices } from "@/hooks/use-admin-services";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import type { AdminBookService } from "@/lib/api/admin-book-service";
import {
  invalidateApiReadCacheByPrefix,
  registerCacheResetListener,
} from "@/lib/api/read-cache";
import { withRequestDeadline } from "@/lib/api/request-deadline";
import type { TranslateFn } from "@/lib/i18n/types";
import {
  awaitPageApproval,
  hasReviewConflict,
  hasApprovedPageReceipt,
  incompleteReviewHint,
  isExactReviewCopy,
  needsFreshReviewCopy,
  pageReviewOutcome,
  receiptMatchesWorkflow,
} from "@/lib/ocr/await-page-approval";
import {
  BatchTextConflict,
  hasUnknownReview,
  needsBatchReview,
  readBatchDraft,
} from "@/lib/ocr/prepare-batch-review";
import type {
  AdminPageListItemUI,
  AdminPageRevisionDetailDTO,
} from "@/types/admin";

type BatchProgress = {
  readonly queued?: boolean;
  readonly current: number;
  readonly total: number;
  readonly pageNumber: number;
  readonly completedChunks: number;
  readonly totalChunks: number;
};

export type PageReviewIssue =
  "warning" | "conflict" | "spelling" | "comparison" | "words";

export function reviewIssueForReason(reason: unknown): PageReviewIssue {
  switch (reason) {
    case "CHECK_SPELLING":
      return "spelling";
    case "READERS_DISAGREE":
    case "PRINT_DIFFERS":
    case "CHECK_DETAIL_TEXT":
    case "CHECK_FRAMING":
    case "CHECK_SOURCE":
    case "MISSING_SOURCE":
    case "INVALID_IMAGE":
    case "IMAGE_CHANGED":
      return "comparison";
    default:
      return "conflict";
  }
}

export function reviewIssueLabel(
  kind: PageReviewIssue | "pending",
  t: TranslateFn,
) {
  switch (kind) {
    case "spelling":
      return t("ocrReview.quick.spelling") + " · " + t("ocrReview.quick.check");
    case "comparison":
      return t("ocrReview.quick.compare");
    case "words":
      return t("ocrReview.tabs.words");
    case "warning":
      return t("books.aiBatch.warningTitle");
    case "pending":
      return t("books.aiBatch.waitingTitle");
    case "conflict":
      return t("books.aiBatch.conflictTitle");
  }
}

function reviewIssueHint(reason: unknown, t: TranslateFn) {
  switch (reason) {
    case "CHECK_SPELLING":
      return t("ocrReview.draft.reviewSpelling");
    case "CHECK_SOURCE":
    case "MISSING_SOURCE":
    case "INVALID_IMAGE":
    case "IMAGE_CHANGED":
      return t("ocrReview.draft.reviewImage");
    case "CHECK_FRAMING":
      return t("ocrReview.draft.reviewFraming");
    case "READERS_DISAGREE":
      return t("ocrReview.draft.reviewPhoto");
    case "PRINT_DIFFERS":
    case "CHECK_DETAIL_TEXT":
      return t("ocrReview.draft.reviewPrint");
    default:
      return t("books.aiBatch.conflictHint");
  }
}

type BatchIssue = {
  pageId: string;
  revisionId: string;
  pageNumber: number;
  kind: PageReviewIssue | "pending";
  message: string;
  startedWith: WeakSet<AdminPageListItemUI>;
};

// Saving a draft can keep the same revision ID. Only a *new* list response
// may replace advice from the last scan. Never retain page content here.
export function currentBatchIssue(
  issue: BatchIssue,
  item: AdminPageListItemUI,
  t: TranslateFn,
): BatchIssue | undefined {
  const page = item.processing;
  if (page.page_id !== issue.pageId) return undefined;
  // A batch may create a review copy before the list refreshes. Keep its
  // result on the original row only until a new list establishes the revision.
  if (page.page_revision_id !== issue.revisionId)
    return issue.startedWith.has(item) ? issue : undefined;
  const meta = page.ocr_preview_metadata;
  if (meta.ai_review_warning === true) return { ...issue, kind: "warning" };
  if (
    // Word boxes are checked before starting the workflow. A refresh can
    // still describe a previous AI run on this same revision.
    issue.kind === "words" ||
    issue.startedWith.has(item) ||
    issue.kind === "pending" ||
    issue.kind === "warning"
  )
    return issue;
  if (
    meta.ai_review_conflict === true &&
    typeof meta.ai_review_reason === "string"
  ) {
    return {
      ...issue,
      kind: reviewIssueForReason(meta.ai_review_reason),
      message: reviewIssueHint(meta.ai_review_reason, t),
    };
  }
  return meta.ai_review_recheck === true ? undefined : issue;
}

interface BatchSession {
  readonly phase:
    "idle" | "scanning" | "stopped" | "blocked" | "approving" | "approved";
  readonly total: number;
  readonly issues: readonly BatchIssue[];
  readonly progress: BatchProgress | null;
  readonly completedRunId: number;
  readonly published?: boolean;
  readonly verifiedCount?: number;
  readonly reviewed?: ReadonlyMap<string, string>;
}

const emptyBatchSession: BatchSession = {
  phase: "idle",
  total: 0,
  issues: [],
  progress: null,
  completedRunId: 0,
};

// Keep scans alive across navigation in this tab, never across account changes.
const batchSessions = new Map<string, BatchSession>();
const batchListeners = new Map<string, Set<() => void>>();
const batchControllers = new Map<string, AbortController>();

export function clearAdminBookAiBatchSessions(): void {
  for (const controller of batchControllers.values()) controller.abort();
  batchControllers.clear();
  batchSessions.clear();
  for (const listeners of batchListeners.values()) {
    listeners.forEach((listener) => listener());
  }
}

registerCacheResetListener(clearAdminBookAiBatchSessions);

function getBatchSession(key: string) {
  return batchSessions.get(key) ?? emptyBatchSession;
}

function subscribeBatchSession(key: string, onChange: () => void) {
  const listeners = batchListeners.get(key) ?? new Set<() => void>();
  listeners.add(onChange);
  batchListeners.set(key, listeners);
  return () => {
    listeners.delete(onChange);
    if (listeners.size === 0) batchListeners.delete(key);
  };
}

function updateBatchSession(key: string, patch: Partial<BatchSession>) {
  batchSessions.set(key, { ...getBatchSession(key), ...patch });
  batchListeners.get(key)?.forEach((listener) => listener());
}

export function useBookReviewResult(bookId: string) {
  const actor = useOptionalAiTaskCenter()?.actorId?.trim() || "anon";
  const key = `${actor}:${bookId}`;
  return useSyncExternalStore(
    (listener) => subscribeBatchSession(key, listener),
    () => getBatchSession(key),
    () => emptyBatchSession,
  );
}

interface BatchReviewProps {
  bookId: string;
  bookTitle?: string;
  disabled?: boolean;
  items: readonly AdminPageListItemUI[];
  onCompleted: () => void;
  onReloadPages?: () => void;
  reloadAction?: ReactNode;
}

async function readPublication(
  books: AdminBookService,
  bookId: string,
  bookTitle: string | undefined,
  pageCount: number,
  signal: AbortSignal,
) {
  const catalog = await withRequestDeadline(
    () => books.list(bookTitle ? { search: bookTitle } : undefined),
    signal,
    15_000,
  );
  const match = catalog.find((item) => item.book.id === bookId);
  if (
    match &&
    match.page_count === pageCount &&
    match.verified_count === pageCount &&
    !match.needs_review_count &&
    !match.processing_count
  )
    return (
      match.parent_catalog_eligible && match.book.lifecycle_status === "ACTIVE"
    );
  return undefined;
}

function BookAssessmentLink({ bookId }: { bookId: string }) {
  const t = useTranslations("admin");
  return (
    <Link
      href={`/admin/metadata-quality?tab=approval&bookId=${encodeURIComponent(bookId)}`}
      className="inline-block whitespace-nowrap font-bold text-primary underline underline-offset-4"
    >
      {t("ocrReview.quick.inspect")}
      <LinkPendingFeedback />
    </Link>
  );
}

// A receipt proves a page was checked, not that the catalog grants access.
// Reopening the book reads the current grant without resubmitting any page.
function LibraryStatus({
  bookId,
  bookTitle,
  pageCount,
  reloadAction,
  onReloadPages,
}: Pick<
  BatchReviewProps,
  "bookId" | "bookTitle" | "reloadAction" | "onReloadPages"
> & {
  pageCount: number;
}) {
  const { books } = useAdminServices();
  const t = useTranslations("admin");
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    attempt: number;
    published?: boolean;
  }>();
  const checking = result?.attempt !== attempt;
  useEffect(() => {
    const controller = new AbortController();
    void readPublication(books, bookId, bookTitle, pageCount, controller.signal)
      .catch(() => undefined)
      .then((published) => {
        if (!controller.signal.aborted) setResult({ attempt, published });
      });
    return () => controller.abort();
  }, [attempt, books, bookId, bookTitle, pageCount]);
  return (
    <div
      role="status"
      className="order-last flex min-w-0 basis-full flex-wrap items-center gap-2 text-sm text-ink"
    >
      <span className="min-w-0 flex-1 basis-56">
        {t(
          checking
            ? "books.aiBatch.approving"
            : result?.published === undefined
              ? "books.aiBatch.catalogUnknown"
              : result.published
                ? "books.aiBatch.published"
                : "books.aiBatch.notPublished",
        )}{" "}
        {!checking && result?.published === false && (
          <BookAssessmentLink bookId={bookId} />
        )}
      </span>
      {checking ? null : result?.published ? (
        reloadAction
      ) : (
        <Button
          variant="outline"
          size="admin"
          type="button"
          onClick={() => {
            // A changed page count cannot be reconciled using the old list.
            if (result?.published === undefined) onReloadPages?.();
            setAttempt((value) => value + 1);
          }}
        >
          {t("ocrReview.quick.checkAgain")}
        </Button>
      )}
    </div>
  );
}

export function AdminBookAiBatchReview(props: BatchReviewProps) {
  const actor = useOptionalAiTaskCenter()?.actorId?.trim() || "anon";
  const sessionKey = `${actor}:${props.bookId}`;
  return <BatchReview key={sessionKey} sessionKey={sessionKey} {...props} />;
}

function BatchReview({
  bookId,
  bookTitle,
  items,
  disabled,
  onCompleted,
  onReloadPages,
  reloadAction,
  sessionKey,
}: BatchReviewProps & { sessionKey: string }) {
  const { ocr, books, revisions } = useAdminServices();
  const t = useTranslations("admin");
  const { formatNumber } = useI18n();
  const [open, setOpen] = useState(false);
  const session = useSyncExternalStore(
    (onChange) => subscribeBatchSession(sessionKey, onChange),
    () => getBatchSession(sessionKey),
    () => emptyBatchSession,
  );
  const { phase, issues, progress, completedRunId } = session;
  const lastCompleted = useRef(completedRunId);
  useEffect(() => {
    if (completedRunId !== lastCompleted.current) {
      lastCompleted.current = completedRunId;
      if (completedRunId > 0) onCompleted();
    }
  }, [completedRunId, onCompleted]);

  const active = items.filter(
    (item) =>
      item.book_id === bookId && item.processing.lifecycle_status === "ACTIVE",
  );
  const pending = active
    .filter(needsBatchReview)
    .sort((left, right) => left.page_number - right.page_number);
  // This count is for presentation only. A new click always re-reads legacy
  // server evidence, even if the last run in this tab was successful.
  const remaining = pending.filter(
    ({ processing }) =>
      session.reviewed?.get(processing.page_id) !== processing.page_revision_id,
  ).length;
  const busy = phase === "scanning" || phase === "approving";
  const canRun =
    !disabled &&
    pending.length > 0 &&
    !active.some(
      (item) => item.processing.verification_status === "PROCESSING",
    );
  const outstanding = new Map(
    pending.map((item) => [item.processing.page_id, item]),
  );
  const currentIssues = issues.flatMap((issue) => {
    const item = outstanding.get(issue.pageId);
    const result = item && currentBatchIssue(issue, item, t);
    return result ? [result] : [];
  });
  const manual = currentIssues.filter((issue) => issue.kind !== "pending");
  const waiting = currentIssues.length - manual.length;
  const hasWarning = manual.some((issue) => issue.kind === "warning");
  const showResults = !open && phase === "blocked" && currentIssues.length > 0;
  const checkLibrary =
    !open &&
    !busy &&
    !disabled &&
    active.length > 0 &&
    active.every(
      ({ processing: p }) =>
        p.verification_status === "VERIFIED" &&
        p.current_verified_revision_id === p.page_revision_id &&
        (p.ocr_preview_metadata.ai_review_missing === false ||
          (p.ocr_preview_metadata.ai_review_missing === undefined &&
            session.reviewed?.get(p.page_id) === p.page_revision_id)) &&
        p.ocr_preview_metadata.ai_review_warning !== true &&
        p.ocr_preview_metadata.ai_review_conflict !== true,
    );

  async function scan() {
    if (!canRun || batchControllers.has(sessionKey)) return;
    const controller = new AbortController();
    const isCurrent = () => batchControllers.get(sessionKey) === controller;
    const nextRunId = getBatchSession(sessionKey).completedRunId + 1;
    const startedWith = new WeakSet(pending);
    batchControllers.set(sessionKey, controller);
    updateBatchSession(sessionKey, {
      ...emptyBatchSession,
      phase: "scanning",
      total: pending.length,
      completedRunId: nextRunId - 1,
    });
    let verifiedCount = 0;
    const reviewed = new Map<string, string>();
    const problems: BatchIssue[] = [];

    for (const [index, item] of pending.entries()) {
      if (!isCurrent() || controller.signal.aborted) break;
      const { page_id: pageId } = item.processing;
      let revisionId = item.processing.page_revision_id;
      const current = {
        current: index + 1,
        total: pending.length,
        pageNumber: item.page_number,
      };
      updateBatchSession(sessionKey, {
        progress: { ...current, completedChunks: 0, totalChunks: 0 },
      });
      const hold = (message: string, kind: BatchIssue["kind"] = "pending") =>
        problems.push({
          startedWith,
          pageId,
          revisionId,
          pageNumber: item.page_number,
          kind,
          message,
        });
      try {
        const detail = await ocr.getRevision(
          pageId,
          revisionId,
          controller.signal,
        );
        if (!isCurrent() || controller.signal.aborted) break;
        // Another worker may finish this exact page while earlier pages run.
        if (
          (item.processing.verification_status === "NEEDS_REVIEW" ||
            hasUnknownReview(item)) &&
          detail.page_id === pageId &&
          detail.page_revision_id === revisionId &&
          hasApprovedPageReceipt(detail)
        ) {
          let reusable = true;
          if (hasUnknownReview(item)) {
            const latest = await ocr.getLatestWorkflow(
              pageId,
              revisionId,
              controller.signal,
            );
            if (!isCurrent() || controller.signal.aborted) break;
            if (
              latest &&
              (latest.page_id !== pageId ||
                latest.book_id !== bookId ||
                latest.page_revision_id !== revisionId)
            ) {
              hold(t("books.aiBatch.errors.revisionChanged"));
              continue;
            }
            if (latest && pageReviewOutcome(latest) === "warning") {
              hold(t("books.aiBatch.errors.safety"), "warning");
              continue;
            }
            reusable =
              !latest ||
              (pageReviewOutcome(latest) === "clean" &&
                receiptMatchesWorkflow(detail, latest));
          }
          if (reusable) {
            reviewed.set(pageId, revisionId);
            verifiedCount += 1;
            continue;
          }
        }
        let draft: string;
        try {
          draft = readBatchDraft(item, detail, t).draft;
        } catch (cause) {
          hold(
            cause instanceof Error
              ? cause.message
              : t("books.aiBatch.errors.genericPage"),
            cause instanceof BatchTextConflict ? "words" : "pending",
          );
          continue;
        }
        const runReview = (source: AdminPageRevisionDetailDTO) =>
          ocr.runCombinedWorkflow(
            pageId,
            source.page_revision_id,
            draft,
            source.words,
            ({ status, progress }) => {
              if (!isCurrent() || controller.signal.aborted) return;
              updateBatchSession(sessionKey, {
                progress: {
                  ...current,
                  queued: status === "QUEUED",
                  completedChunks: progress.completed_chunks,
                  totalChunks: progress.total_chunks,
                },
              });
            },
            controller.signal,
          );
        let workflow = await runReview(detail);
        if (!isCurrent() || controller.signal.aborted) break;
        // A verified edition stays immutable. A legacy server may reply with
        // the obsolete comparison instead of starting the requested review.
        const recover =
          item.processing.ocr_preview_metadata.ai_review_warning !== true &&
          (await needsFreshReviewCopy(
            ocr,
            bookId,
            detail,
            workflow,
            controller.signal,
          ));
        if (!isCurrent() || controller.signal.aborted) break;
        if (
          recover ||
          (detail.verification_status === "VERIFIED" &&
            workflow.book_id === bookId &&
            workflow.page_id === pageId &&
            workflow.page_revision_id === revisionId &&
            !workflow.ocr_approved_at &&
            pageReviewOutcome(workflow) === "clean" &&
            workflow.candidate_text?.normalize("NFC").trim() !== draft)
        ) {
          const next = await revisions.createDraft(pageId, revisionId);
          if (!isCurrent() || controller.signal.aborted) break;
          if (
            !isExactReviewCopy(detail, next) ||
            (recover && next.ocr_metadata.source_revision_id !== revisionId)
          ) {
            hold(t("books.aiBatch.errors.revisionChanged"));
            continue;
          }
          revisionId = next.page_revision_id;
          workflow = await runReview(next);
        }
        if (!isCurrent() || controller.signal.aborted) break;
        if (
          workflow.book_id !== bookId ||
          workflow.page_id !== pageId ||
          workflow.page_revision_id !== revisionId
        ) {
          hold(t("books.aiBatch.errors.revisionChanged"));
          continue;
        }
        // Only the server may approve a page. Never submit a human attestation
        // on behalf of the administrator or infer approval from AI readiness.
        const outcome = pageReviewOutcome(workflow);
        if (outcome === "warning") {
          hold(t("books.aiBatch.errors.safety"), "warning");
          continue;
        }
        if (outcome !== "clean") {
          if (hasReviewConflict(workflow)) {
            const reason =
              workflow.safety_metadata.page_review_status === "REVIEW_REQUIRED"
                ? workflow.safety_metadata.page_review_reason
                : null;
            hold(reviewIssueHint(reason, t), reviewIssueForReason(reason));
          } else hold(incompleteReviewHint(workflow, t));
          continue;
        }
        const approved = await awaitPageApproval(
          ocr,
          workflow,
          controller.signal,
        );
        if (!isCurrent() || controller.signal.aborted) break;
        if (approved) {
          reviewed.set(pageId, revisionId);
          verifiedCount += 1;
        } else hold(t("books.aiBatch.errors.workflowIncomplete"));
      } catch {
        if (!isCurrent() || controller.signal.aborted) break;
        hold(t("books.aiBatch.errors.genericPage"));
      }
    }

    if (!isCurrent()) return;
    const stopped = controller.signal.aborted;
    const ready =
      !stopped && verifiedCount === pending.length && !problems.length;
    // The worker writes approvals asynchronously. A successful page review
    // alone does not prove the book is eligible for the child's catalog.
    invalidateApiReadCacheByPrefix([
      "/books/admin/catalog",
      "/books/admin/pages/",
      "/books/catalog",
    ]);
    let published: boolean | undefined;
    if (ready) {
      updateBatchSession(sessionKey, { phase: "approving", progress: null });
      try {
        published = await readPublication(
          books,
          bookId,
          bookTitle,
          active.length,
          controller.signal,
        );
        if (!isCurrent()) return;
      } catch {
        // Keep a lost catalog response distinct from a rejected book.
        if (!isCurrent()) return;
      }
    }
    batchControllers.delete(sessionKey);
    updateBatchSession(sessionKey, {
      phase: stopped ? "stopped" : ready ? "approved" : "blocked",
      verifiedCount,
      reviewed,
      published,
      issues: problems,
      progress: null,
      completedRunId: nextRunId,
    });
  }

  const retrySummary = t("books.aiBatch.pendingSummary", {
    count: formatNumber(waiting),
  });
  const summary = t("books.aiBatch.summary", {
    approved: formatNumber(session.verifiedCount ?? 0),
    total: formatNumber(session.total),
  });
  return (
    <>
      <Button
        aria-haspopup="dialog"
        disabled={!busy && !canRun}
        onClick={() => {
          setOpen(true);
          if (!busy) void scan();
        }}
        size="admin"
        type="button"
        variant="primary"
      >
        {busy ? (
          <LoaderCircle
            aria-hidden="true"
            className="size-4 shrink-0 animate-spin"
          />
        ) : (
          <Sparkles aria-hidden="true" className="size-4 shrink-0" />
        )}
        {t("books.detail.toggleAiBatchBtn")}
        {remaining > 0 ? (
          <span className="rounded-full bg-white/20 px-1.5 py-0.5 text-xs font-bold tabular-nums">
            {formatNumber(remaining)}
          </span>
        ) : null}
      </Button>
      {showResults ? (
        <Button
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
          type="button"
          size="admin"
          variant="outline"
        >
          {hasWarning
            ? reviewIssueLabel("warning", t)
            : manual.some((issue) => issue.kind !== manual[0]?.kind)
              ? t("ocrReview.quick.hold")
              : reviewIssueLabel(manual[0]?.kind ?? "pending", t)}
        </Button>
      ) : null}
      {checkLibrary ? (
        <LibraryStatus
          key={JSON.stringify([
            bookTitle,
            ...active.map(({ processing }) => processing.page_revision_id),
          ])}
          bookId={bookId}
          bookTitle={bookTitle}
          pageCount={active.length}
          onReloadPages={onReloadPages}
          reloadAction={reloadAction}
        />
      ) : (
        reloadAction
      )}
      <Modal
        isOpen={open && phase !== "idle"}
        maxWidth="lg"
        onClose={() => setOpen(false)}
        title={t("books.aiBatch.heading")}
        tone="paper"
      >
        <div className="space-y-4">
          {phase === "scanning" && progress ? (
            <div className="space-y-4" role="status">
              <p className="text-sm text-muted">
                {t("books.aiBatch.description")}
              </p>
              {progress.queued ? (
                <div className="space-y-1 text-sm">
                  <p className="font-bold text-ink">
                    {t("books.aiBatch.pageLabel", {
                      pageNumber: formatNumber(progress.pageNumber),
                    })}
                  </p>
                  <p>{t("books.aiBatch.queuedHint")}</p>
                </div>
              ) : (
                <AiProgressBar
                  active
                  label={t("books.aiBatch.progressLine", {
                    pageNumber: formatNumber(progress.pageNumber),
                    current: formatNumber(progress.current),
                    total: formatNumber(progress.total),
                  })}
                  percent={Math.min(
                    99,
                    Math.floor(
                      (100 *
                        (progress.current -
                          1 +
                          progress.completedChunks /
                            Math.max(1, progress.totalChunks))) /
                        progress.total,
                    ),
                  )}
                  size="sm"
                  testId="ai-batch-review-progress"
                />
              )}
              <Button
                onClick={() => batchControllers.get(sessionKey)?.abort()}
                size="admin"
                type="button"
                variant="outline"
              >
                <X aria-hidden="true" className="size-4" />
                {t("books.aiBatch.stopButton")}
              </Button>
            </div>
          ) : null}
          {phase === "approving" ? (
            <p
              className="flex items-center gap-2 font-bold text-primary"
              role="status"
            >
              <LoaderCircle
                aria-hidden="true"
                className="size-5 animate-spin"
              />
              {t("books.aiBatch.approving")}
            </p>
          ) : null}
          {phase === "approved" ? (
            <StatusMessage
              title={summary}
              tone={session.published ? "success" : "info"}
            >
              {t(
                session.published === undefined
                  ? "books.aiBatch.catalogUnknown"
                  : session.published
                    ? "books.aiBatch.published"
                    : "books.aiBatch.notPublished",
              )}{" "}
              {session.published === false && (
                <BookAssessmentLink bookId={bookId} />
              )}
            </StatusMessage>
          ) : null}
          {phase === "blocked" || phase === "stopped" ? (
            <>
              <StatusMessage
                title={
                  phase === "stopped"
                    ? t("books.aiBatch.stoppedTitle")
                    : issues.length === currentIssues.length
                      ? summary
                      : t("books.aiBatch.blockedTitle")
                }
                tone={manual.length ? "warning" : "info"}
              >
                {phase === "stopped"
                  ? t("books.aiBatch.stoppedMessage")
                  : !currentIssues.length
                    ? t("books.aiBatch.errors.revisionChanged")
                    : manual.length
                      ? t("books.aiBatch.blockedMessage", {
                          count: formatNumber(manual.length),
                        })
                      : retrySummary}
                {manual.length && waiting ? (
                  <p className="mt-1">{retrySummary}</p>
                ) : null}
              </StatusMessage>
              {currentIssues.length ? (
                <ul
                  aria-label={t("books.aiBatch.resultsAria")}
                  className="divide-y divide-border rounded-xl border border-border px-4"
                >
                  {currentIssues.map((issue) => (
                    <li className="space-y-1.5 py-3 text-sm" key={issue.pageId}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <strong>
                          {t("books.aiBatch.pageLabel", {
                            pageNumber: formatNumber(issue.pageNumber),
                          })}
                        </strong>
                        {issue.kind === "pending" ? (
                          <Link
                            className="text-sm font-bold text-primary underline underline-offset-2"
                            href={`/admin/books/${encodeURIComponent(bookId)}/pages/${encodeURIComponent(issue.pageId)}`}
                          >
                            {t("books.detail.viewPage")}
                          </Link>
                        ) : (
                          <BatchPageLink
                            bookId={bookId}
                            pageId={issue.pageId}
                          />
                        )}
                      </div>
                      <AdminBadge
                        tone={issue.kind === "warning" ? "danger" : "warning"}
                        className="sm:whitespace-normal"
                      >
                        {reviewIssueLabel(issue.kind, t)}
                      </AdminBadge>
                      <p className="wrap-anywhere text-muted">
                        {issue.kind === "warning"
                          ? t("books.aiBatch.helpSafety", {
                              action: t("books.aiBatch.openPageForVerify"),
                            })
                          : issue.message}
                      </p>
                    </li>
                  ))}
                </ul>
              ) : null}
              {remaining > 0 ? (
                <Button
                  disabled={!canRun}
                  onClick={() => void scan()}
                  size="admin"
                  type="button"
                  variant="outline"
                >
                  {t("books.aiBatch.runButtonContinue", {
                    count: formatNumber(remaining),
                  })}
                </Button>
              ) : null}
            </>
          ) : null}
        </div>
      </Modal>
    </>
  );
}
