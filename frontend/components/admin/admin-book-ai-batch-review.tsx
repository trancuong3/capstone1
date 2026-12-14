"use client";

import { LoaderCircle, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import {
  AdminBatchSafetyConfirmation,
  BatchPageLink,
} from "@/components/admin/admin-batch-safety-confirmation";
import { AiProgressBar } from "@/components/common/ai-progress-bar";
import { Button } from "@/components/common/button";
import { Modal } from "@/components/common/modal";
import { StatusMessage } from "@/components/common/status-message";
import { useOptionalAiTaskCenter } from "@/components/tasks/ai-task-center-provider";
import { useAdminServices } from "@/hooks/use-admin-services";
import { useAiProgress } from "@/hooks/use-ai-progress";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import {
  invalidateApiReadCache,
  registerCacheResetListener,
} from "@/lib/api/read-cache";
import { isServiceError } from "@/lib/api/service-error";
import {
  prepareBatchPage,
  readBatchDraft,
  type PreparedBatchPage,
} from "@/lib/ocr/prepare-batch-review";
import type { AdminPageListItemUI } from "@/types/admin";

type BatchProgress = {
  readonly current: number;
  readonly total: number;
  readonly pageNumber: number;
  readonly completedChunks: number;
  readonly totalChunks: number;
};

type BatchIssue = { pageId: string; pageNumber: number; message: string };

interface BatchSession {
  readonly phase:
    | "idle"
    | "scanning"
    | "stopped"
    | "blocked"
    | "ready"
    | "approving"
    | "approved";
  readonly results: readonly PreparedBatchPage[];
  readonly issues: readonly BatchIssue[];
  readonly progress: BatchProgress | null;
  readonly completedRunId: number;
  readonly error?: string;
  readonly published?: boolean;
  readonly verifiedCount?: number;
}

const emptyBatchSession: BatchSession = {
  phase: "idle",
  results: [],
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

interface BatchReviewProps {
  bookId: string;
  disabled?: boolean;
  items: readonly AdminPageListItemUI[];
  onCompleted: () => void;
}

export function AdminBookAiBatchReview(props: BatchReviewProps) {
  const actor = useOptionalAiTaskCenter()?.actorId?.trim() || "anon";
  const sessionKey = `${actor}:${props.bookId}`;
  return <BatchReview key={sessionKey} sessionKey={sessionKey} {...props} />;
}

function BatchReview({
  bookId,
  items,
  disabled,
  onCompleted,
  sessionKey,
}: BatchReviewProps & { sessionKey: string }) {
  const { ocr, revisions } = useAdminServices();
  const t = useTranslations("admin");
  const tCommon = useTranslations("common");
  const { formatNumber } = useI18n();
  const [open, setOpen] = useState(false);
  const session = useSyncExternalStore(
    (onChange) => subscribeBatchSession(sessionKey, onChange),
    () => getBatchSession(sessionKey),
    () => emptyBatchSession,
  );
  const { phase, results, issues, progress, completedRunId } = session;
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
    .filter((item) => item.processing.verification_status === "NEEDS_REVIEW")
    .sort((left, right) => left.page_number - right.page_number);
  const busy = phase === "scanning" || phase === "approving";
  const canRun =
    !disabled &&
    pending.length > 0 &&
    !active.some(
      (item) => item.processing.verification_status === "PROCESSING",
    );
  const matchesReview =
    canRun &&
    pending.length === results.length &&
    results.every(
      (result, index) =>
        result.snapshot.page_id === pending[index].processing.page_id &&
        result.snapshot.page_revision_id ===
          pending[index].processing.page_revision_id &&
        result.pageNumber === pending[index].page_number,
    );

  const aiProgress = useAiProgress({
    active: phase === "scanning",
    realPercent: progress
      ? Math.max(
          4,
          Math.round(
            (100 *
              (progress.current -
                1 +
                progress.completedChunks / Math.max(1, progress.totalChunks))) /
              progress.total,
          ),
        )
      : null,
    progressMode: "staged",
    expectedDurationMs: 12_000,
  });

  async function scan() {
    if (!canRun || batchControllers.has(sessionKey)) return;
    const controller = new AbortController();
    const isCurrent = () => batchControllers.get(sessionKey) === controller;
    const nextRunId = getBatchSession(sessionKey).completedRunId + 1;
    batchControllers.set(sessionKey, controller);
    updateBatchSession(sessionKey, {
      ...emptyBatchSession,
      phase: "scanning",
      completedRunId: nextRunId - 1,
    });
    const prepared: PreparedBatchPage[] = [];
    const problems: BatchIssue[] = [];

    for (const [index, item] of pending.entries()) {
      if (!isCurrent() || controller.signal.aborted) break;
      const { page_id: pageId, page_revision_id: revisionId } = item.processing;
      const current = {
        current: index + 1,
        total: pending.length,
        pageNumber: item.page_number,
      };
      updateBatchSession(sessionKey, {
        progress: { ...current, completedChunks: 0, totalChunks: 0 },
      });
      try {
        const detail = await ocr.getRevision(
          pageId,
          revisionId,
          controller.signal,
        );
        if (!isCurrent() || controller.signal.aborted) break;
        const { draft, tokens } = readBatchDraft(item, detail, t);
        const workflow = await ocr.runCombinedWorkflow(
          pageId,
          revisionId,
          draft,
          detail.words,
          ({ progress }) => {
            if (!isCurrent() || controller.signal.aborted) return;
            updateBatchSession(sessionKey, {
              progress: {
                ...current,
                completedChunks: progress.completed_chunks,
                totalChunks: progress.total_chunks,
              },
            });
          },
          controller.signal,
        );
        if (!isCurrent() || controller.signal.aborted) break;
        prepared.push(prepareBatchPage(item, tokens, workflow, t));
      } catch (cause) {
        if (!isCurrent() || controller.signal.aborted) break;
        problems.push({
          pageId,
          pageNumber: item.page_number,
          message:
            isServiceError(cause) || cause instanceof Error
              ? cause.message
              : t("books.aiBatch.errors.genericPage"),
        });
      }
    }

    if (!isCurrent()) return;
    batchControllers.delete(sessionKey);
    const stopped = controller.signal.aborted;
    const ready =
      !stopped && prepared.length === pending.length && !problems.length;
    updateBatchSession(sessionKey, {
      phase: stopped ? "stopped" : ready ? "ready" : "blocked",
      results: ready ? prepared : [],
      issues: problems,
      progress: null,
      completedRunId: nextRunId,
    });
  }

  async function approve() {
    if (
      !matchesReview ||
      phase !== "ready" ||
      getBatchSession(sessionKey) !== session ||
      batchControllers.has(sessionKey)
    )
      return;
    const controller = new AbortController();
    batchControllers.set(sessionKey, controller);
    updateBatchSession(sessionKey, { phase: "approving" });
    try {
      const receipt = await revisions.verifyBatch(
        bookId,
        {
          safety_confirmed: true,
          pages: results.map((result) => result.snapshot),
        },
        controller.signal,
      );
      if (batchControllers.get(sessionKey) !== controller) return;
      updateBatchSession(sessionKey, {
        phase: "approved",
        results: [],
        published: receipt.parent_catalog_eligible,
        verifiedCount: receipt.verified_count,
        completedRunId: completedRunId + 1,
      });
    } catch (cause) {
      if (batchControllers.get(sessionKey) !== controller) return;
      // A lost response may follow a successful commit. Re-read before another run.
      invalidateApiReadCache();
      updateBatchSession(sessionKey, {
        phase: "blocked",
        results: [],
        completedRunId: completedRunId + 1,
        error: isServiceError(cause)
          ? cause.message
          : t("books.aiBatch.errors.revisionChanged"),
      });
    } finally {
      if (batchControllers.get(sessionKey) === controller)
        batchControllers.delete(sessionKey);
    }
  }

  const reviewing = phase === "ready" && matchesReview;
  const blocked = phase === "blocked" || (phase === "ready" && !matchesReview);
  return (
    <>
      <Button
        aria-haspopup="dialog"
        disabled={!busy && !canRun}
        onClick={() => {
          setOpen(true);
          if (!busy && !reviewing) void scan();
        }}
        size="admin"
        type="button"
        variant={reviewing || busy ? "primary" : "outline"}
      >
        {busy ? (
          <LoaderCircle
            aria-hidden="true"
            className="size-4 shrink-0 animate-spin"
          />
        ) : (
          <Sparkles aria-hidden="true" className="size-4 shrink-0" />
        )}
        {reviewing
          ? t("books.aiBatch.safetyTitle")
          : t("books.detail.toggleAiBatchBtn")}
        {pending.length > 0 ? (
          <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[11px] font-extrabold text-warning tabular-nums">
            {formatNumber(pending.length)}
          </span>
        ) : null}
      </Button>
      <Modal
        isOpen={open && phase !== "idle"}
        maxWidth="lg"
        onClose={() => setOpen(false)}
        title={
          reviewing
            ? t("books.aiBatch.safetyTitle")
            : t("books.aiBatch.heading")
        }
        tone="paper"
      >
        <div className="space-y-4">
          {phase === "scanning" && progress ? (
            <div className="space-y-4" role="status">
              <p className="text-sm text-muted">
                {t("books.aiBatch.description")}
              </p>
              <p className="text-sm font-bold text-ink">
                {t("books.aiBatch.progressLine", {
                  pageNumber: formatNumber(progress.pageNumber),
                  current: formatNumber(progress.current),
                  total: formatNumber(progress.total),
                })}
              </p>
              <AiProgressBar
                active
                detail={
                  progress.totalChunks > 0
                    ? t("books.aiBatch.progressChunkLine", {
                        completed: formatNumber(progress.completedChunks),
                        total: formatNumber(progress.totalChunks),
                      })
                    : t("books.aiBatch.progressPreparingLine")
                }
                elapsedSeconds={aiProgress.elapsedSeconds}
                label={tCommon("aiProgress.proofreading")}
                percent={aiProgress.percent}
                size="sm"
                testId="ai-batch-review-progress"
              />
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
          {reviewing ? (
            <AdminBatchSafetyConfirmation
              bookId={bookId}
              key={completedRunId}
              onConfirm={() => void approve()}
              results={results}
            />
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
              title={t("books.aiBatch.doneTitle", {
                count: formatNumber(session.verifiedCount ?? 0),
              })}
              tone={session.published ? "success" : "warning"}
            >
              {session.published
                ? t("books.aiBatch.published")
                : t("books.aiBatch.notPublished")}
            </StatusMessage>
          ) : null}
          {blocked || phase === "stopped" ? (
            <>
              <StatusMessage
                title={
                  phase === "stopped"
                    ? t("books.aiBatch.stoppedTitle")
                    : t("books.aiBatch.blockedTitle")
                }
                tone="warning"
              >
                {phase === "stopped"
                  ? t("books.aiBatch.stoppedMessage")
                  : (session.error ??
                    (issues.length
                      ? t("books.aiBatch.blockedMessage", {
                          count: formatNumber(issues.length),
                        })
                      : t("books.aiBatch.errors.revisionChanged")))}
              </StatusMessage>
              {issues.length ? (
                <ul className="divide-y divide-border rounded-xl border border-border px-4">
                  {issues.map((issue) => (
                    <li className="space-y-1.5 py-3 text-sm" key={issue.pageId}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <strong>
                          {t("books.aiBatch.pageLabel", {
                            pageNumber: formatNumber(issue.pageNumber),
                          })}
                        </strong>
                        <BatchPageLink bookId={bookId} pageId={issue.pageId} />
                      </div>
                      <p className="wrap-anywhere text-muted">
                        {issue.message}
                      </p>
                    </li>
                  ))}
                </ul>
              ) : null}
              <Button
                disabled={!canRun}
                onClick={() => void scan()}
                size="admin"
                type="button"
                variant="outline"
              >
                {t("books.aiBatch.runButtonContinue", {
                  count: formatNumber(pending.length),
                })}
              </Button>
            </>
          ) : null}
        </div>
      </Modal>
    </>
  );
}
