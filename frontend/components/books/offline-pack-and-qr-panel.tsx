"use client";

import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CloudUpload,
  Download,
  Trash2,
  Volume2,
  WifiOff,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AiProgressBar } from "@/components/common/ai-progress-bar";
import { Button } from "@/components/common/button";
import { StatusMessage } from "@/components/common/status-message";
import { VoiceEngineBadge } from "@/components/reading/voice-engine-badge";
import { useAiProgress } from "@/hooks/use-ai-progress";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { useSpeechPlayer } from "@/hooks/use-speech-player";
import { describeOfflinePackFailure } from "@/lib/offline/offline-pack-errors";
import {
  enqueueOfflineReadingSession,
  fetchAndSaveOfflineReadingPack,
  getStoredOfflineReadingPack,
  listPendingOfflineSessions,
  removeStoredOfflineReadingPack,
  subscribeOfflinePackChanges,
  syncPendingOfflineSessions,
  type OfflineSyncPageEntry,
  type StoredOfflineReadingPack,
} from "@/lib/offline/offline-reading-pack";
import { validOfflineReview } from "@/lib/offline/reviewed-edition";
import { reviewedWordsMatch } from "@/lib/reading/scan-verdict";
import type { BookDetailDTO, BookPagePreviewDTO } from "@/types/book";
import type { ChildProfileDTO } from "@/types/child";

interface OfflinePackAndQrPanelProps {
  readonly userId: string;
  readonly book: BookDetailDTO;
  readonly pages: readonly Pick<
    BookPagePreviewDTO,
    "page_id" | "current_verified_revision_id" | "lifecycle_status"
  >[];
  readonly child: ChildProfileDTO;
  readonly startPageId: string | null;
}

export function OfflinePackAndQrPanel({
  userId,
  book,
  pages,
  child,
  startPageId,
}: OfflinePackAndQrPanelProps) {
  const t = useTranslations("books");
  const tCommon = useTranslations("common");
  const { formatNumber, t: tRoot } = useI18n();
  const speechPlayer = useSpeechPlayer({ autoWarmup: false });
  const stopSpeech = speechPlayer.stop;

  const [localCopy, setStoredPack] = useState<StoredOfflineReadingPack | null>(
    null,
  );
  // Derive permission during render, including the first frame after a
  // profile switch. An asynchronous read of the previous copy may finish late.
  const storedPack = useMemo(() => {
    if (
      !localCopy ||
      !userId ||
      child.parent_id !== userId ||
      localCopy.userId !== userId ||
      localCopy.bookId !== book.id ||
      !validOfflineReview(
        localCopy.pack.pack_version,
        localCopy.pack.review_scope,
      ) ||
      localCopy.pack.book.book_id !== book.id ||
      localCopy.pack.book.visibility_scope !==
        (book.visibility_scope ?? "CATALOG") ||
      localCopy.pack.book.title !== book.title ||
      (localCopy.pack.book.author ?? null) !== (book.author ?? null) ||
      book.lifecycle_status !== "ACTIVE" ||
      !pages.length ||
      pages.length !== localCopy.pack.pages.length
    )
      return null;
    const approved = new Map(
      pages.map((page) => [page.page_id, page.current_verified_revision_id]),
    );
    return approved.size === pages.length &&
      pages.every((page) => page.lifecycle_status === "ACTIVE") &&
      localCopy.pack.pages.every(
        (page) =>
          !!page.page_revision_id &&
          reviewedWordsMatch(page.text, page.words) &&
          approved.get(page.page_id) === page.page_revision_id &&
          approved.delete(page.page_id),
      )
      ? localCopy
      : null;
  }, [book, child.parent_id, localCopy, pages, userId]);
  const [pendingSyncCount, setPendingSyncCount] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const [downloadPct, setDownloadPct] = useState<number | null>(null);
  const [downloadRetryable, setDownloadRetryable] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [statusBanner, setStatusBanner] = useState<{
    readonly tone: "info" | "error";
    readonly text: string;
  } | null>(null);

  const [offlineReaderOpen, setOfflineReaderOpen] = useState(false);
  const [readerPageIndex, setReaderPageIndex] = useState(0);
  const [practicedByPage, setPracticedByPage] = useState<
    Record<string, Record<string, string>>
  >({});
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const saveGuard = useRef(false);
  const readerStartedAtRef = useRef<string>(new Date().toISOString());
  useEffect(
    () => () => stopSpeech(),
    [stopSpeech, readerPageIndex, offlineReaderOpen, storedPack, child.id],
  );

  const packStages = useMemo(
    () => [
      { atPct: 0, label: tCommon("aiProgress.preparing") },
      { atPct: 35, label: tRoot("offlinePack.controls.quietDownloadingText") },
      { atPct: 75, label: t("offlinePack.stageSavingDevice") },
    ],
    [t, tCommon, tRoot],
  );
  const packProgress = useAiProgress({
    active: downloading,
    realPercent: downloadPct,
    stages: packStages,
    expectedDurationMs: 3_500,
  });

  const refreshLocalState = useCallback(async () => {
    if (!userId.trim()) {
      setStoredPack(null);
      setPendingSyncCount(0);
      return;
    }
    const [pack, outbox] = await Promise.all([
      getStoredOfflineReadingPack(userId, book.id, {
        requireDurableStorage: true,
      }),
      listPendingOfflineSessions(userId),
    ]);
    setStoredPack(pack);
    setPendingSyncCount(outbox.filter((o) => o.book_id === book.id).length);
  }, [book.id, userId]);

  useEffect(() => {
    void Promise.resolve().then(() => refreshLocalState());
    return subscribeOfflinePackChanges(() => {
      void refreshLocalState();
    });
  }, [refreshLocalState]);

  const handleDownloadPack = useCallback(async () => {
    if (!userId.trim() || downloading) return;
    setDownloading(true);
    setDownloadRetryable(false);
    setDownloadPct(8);
    setStatusBanner(null);
    try {
      const saved = await fetchAndSaveOfflineReadingPack(userId, book.id, {
        onProgress: (pct) => setDownloadPct(pct),
        requireDurableStorage: true,
      });
      setStoredPack(saved);
      setStatusBanner({
        tone: "info",
        text: t("offlinePack.savedNotice", {
          count: formatNumber(saved.pack.pages.length),
        }),
      });
    } catch (error) {
      const failure = describeOfflinePackFailure(error);
      setDownloadRetryable(failure.retryable);
      setStatusBanner({ tone: "error", text: tRoot(failure.messageKey) });
    } finally {
      setDownloading(false);
      setDownloadPct(null);
    }
  }, [book.id, downloading, formatNumber, t, tRoot, userId]);

  const handleRemovePack = useCallback(async () => {
    if (!userId.trim()) return;
    await removeStoredOfflineReadingPack(userId, book.id);
    setStoredPack(null);
    setStatusBanner({
      tone: "info",
      text: t("offlinePack.removedNotice"),
    });
  }, [book.id, t, userId]);

  // Gửi lại từng phiên còn chờ của tài khoản rồi đọc lại trạng thái trên máy để người dùng
  // biết còn phiên nào chưa đồng bộ.
  const handleSyncNow = useCallback(async () => {
    if (!userId.trim() || syncing) return;
    setSyncing(true);
    setStatusBanner(null);
    try {
      const res = await syncPendingOfflineSessions(userId);
      await refreshLocalState();
      if (res.syncedCount > 0) {
        setStatusBanner({
          tone: "info",
          text: t("offlinePack.syncedNotice", {
            count: formatNumber(res.syncedCount),
          }),
        });
      } else if (res.failedCount > 0) {
        setStatusBanner({
          tone: "error",
          text: t("offlinePack.syncDeferredNotice"),
        });
      }
    } finally {
      setSyncing(false);
    }
  }, [formatNumber, refreshLocalState, syncing, t, userId]);

  const openOfflineReader = useCallback(() => {
    if (!storedPack || storedPack.pack.pages.length === 0) return;
    const targetIdx = startPageId
      ? storedPack.pack.pages.findIndex((p) => p.page_id === startPageId)
      : 0;
    if (targetIdx < 0) return;
    setReaderPageIndex(targetIdx);
    setPracticedByPage({});
    saveGuard.current = false;
    setSaveFailed(false);
    readerStartedAtRef.current = new Date().toISOString();
    setOfflineReaderOpen(true);
  }, [startPageId, storedPack]);

  // Chỉ đưa vào phiên những trang có từ được đánh dấu luyện. Một trang chỉ hoàn tất nếu đã
  // có mốc đọc cho toàn bộ từ.
  const handleFinishOfflineSession = useCallback(async () => {
    if (!storedPack || !userId.trim() || saveGuard.current) return;
    // A tap records manual page progress. It provides no speech evidence.
    const pages: OfflineSyncPageEntry[] = [];
    for (const page of storedPack.pack.pages) {
      const marked = practicedByPage[page.page_revision_id];
      if (!marked) continue;
      const timestamps = page.words
        .map((word) => marked[word.word_id])
        .filter((time): time is string => Boolean(time))
        .sort();
      if (!timestamps.length) continue;
      // Chỉ các từ có dấu thời gian mới tính là đã luyện. Có thể lưu trang đang đọc dở mà chưa
      // gắn nhãn hoàn thành.
      const completed = timestamps.length === page.words.length;
      pages.push({
        page_id: page.page_id,
        page_revision_id: page.page_revision_id,
        completed,
        started_at: timestamps[0],
        completed_at: completed ? timestamps.at(-1) : null,
      });
    }
    if (!pages.length) return;
    saveGuard.current = true;
    setSaving(true);
    setSaveFailed(false);
    stopSpeech();
    try {
      // Chờ ghi bền vững cả phiên trước khi đóng màn đọc. Nếu thiết bị không lưu được, giữ
      // nguyên bài đang mở để người dùng thử lại.
      await enqueueOfflineReadingSession(userId, {
        childId: child.id,
        bookId: book.id,
        startedAt: readerStartedAtRef.current,
        endedAt: new Date().toISOString(),
        pages,
        requireDurableStorage: true,
      });
    } catch {
      saveGuard.current = false;
      setSaveFailed(true);
      return;
    } finally {
      setSaving(false);
    }
    setOfflineReaderOpen(false);

    if (typeof navigator === "undefined" || navigator.onLine !== false) {
      const res = await syncPendingOfflineSessions(userId).catch(() => null);
      if (res && res.failedCount === 0 && res.syncedCount > 0) {
        setStatusBanner({
          tone: "info",
          text: t("offlinePack.syncedNotice", {
            count: formatNumber(res.syncedCount),
          }),
        });
      } else {
        setStatusBanner({
          tone: "info",
          text: t("offlinePack.queuedOfflineNotice"),
        });
      }
    } else {
      setStatusBanner({
        tone: "info",
        text: t("offlinePack.queuedOfflineNotice"),
      });
    }
    await refreshLocalState();
  }, [
    book.id,
    child.id,
    formatNumber,
    practicedByPage,
    refreshLocalState,
    storedPack,
    stopSpeech,
    t,
    userId,
  ]);

  const activeOfflinePage =
    storedPack?.pack.pages[
      Math.min(
        Math.max(0, readerPageIndex),
        Math.max(0, (storedPack?.pack.pages.length ?? 1) - 1),
      )
    ] ?? null;

  return (
    <section
      aria-label={tRoot("offlinePack.controls.quietHeading")}
      className="rounded-card border border-border bg-white p-4"
      data-testid="offline-pack-and-qr-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <WifiOff aria-hidden="true" className="size-4 text-primary" />
            <h2 className="text-sm font-extrabold text-ink sm:text-base">
              {tRoot("offlinePack.controls.quietHeading")}
            </h2>
            {storedPack ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-bold text-emerald-800">
                <CheckCircle2 aria-hidden="true" className="size-3.5" />
                {t("offlinePack.readyBadge", {
                  count: formatNumber(storedPack.pack.pages.length),
                })}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted sm:text-sm">
            {tRoot("offlinePack.controls.quietDescription")}
          </p>
          {storedPack?.pack.review_scope === "TEXT_ONLY" ? (
            <p className="mt-1 text-xs text-muted">
              {tRoot("offlinePack.controls.textReviewNotice")}
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!storedPack ? (
            <Button
              className="w-auto"
              data-testid="download-offline-pack-btn"
              disabled={downloading || !userId}
              fullWidth={false}
              isLoading={downloading}
              onClick={() => void handleDownloadPack()}
              size="compact"
              type="button"
              variant="secondary"
            >
              <Download aria-hidden="true" className="size-4" />
              {downloadRetryable
                ? t("catalog.retry")
                : tRoot("offlinePack.controls.quietDownload")}
            </Button>
          ) : (
            <>
              <Button
                className="w-auto"
                data-testid="open-offline-reader-btn"
                fullWidth={false}
                onClick={openOfflineReader}
                size="compact"
                type="button"
              >
                {t("offlinePack.openOfflineReader")}
              </Button>
              <Button
                aria-label={t("offlinePack.removeButton")}
                className="w-auto"
                fullWidth={false}
                onClick={() => void handleRemovePack()}
                size="compact"
                type="button"
                variant="quiet"
              >
                <Trash2 aria-hidden="true" className="size-4" />
                {t("offlinePack.removeButton")}
              </Button>
            </>
          )}

          {pendingSyncCount > 0 ? (
            <Button
              className="w-auto"
              data-testid="sync-offline-sessions-btn"
              disabled={syncing}
              fullWidth={false}
              isLoading={syncing}
              onClick={() => void handleSyncNow()}
              size="compact"
              type="button"
              variant="secondary"
            >
              <CloudUpload aria-hidden="true" className="size-4" />
              {t("offlinePack.syncPendingButton", {
                count: formatNumber(pendingSyncCount),
              })}
            </Button>
          ) : null}
        </div>
      </div>

      {downloading ? (
        <div className="mt-3">
          <AiProgressBar
            active
            label={
              packProgress.stageLabel ??
              tRoot("offlinePack.controls.quietDownloadingText")
            }
            percent={packProgress.percent}
            size="compact"
            testId="offline-pack-download-progress"
          />
        </div>
      ) : null}

      {statusBanner ? (
        <div className="mt-3">
          <StatusMessage tone={statusBanner.tone}>
            {statusBanner.text}
          </StatusMessage>
        </div>
      ) : null}

      {offlineReaderOpen && storedPack && activeOfflinePage ? (
        <div
          aria-label={storedPack.pack.book.title}
          aria-modal="true"
          className="fixed inset-0 z-50 flex flex-col bg-canvas p-4 sm:p-6"
          data-testid="offline-pack-reader-modal"
          role="dialog"
        >
          <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-4 overflow-hidden rounded-card border border-border bg-white p-4 shadow-lg sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
              <div>
                <p className="text-xs font-bold text-primary">
                  {t("offlinePack.readerHeaderBadge", {
                    page: formatNumber(activeOfflinePage.page_number),
                    total: formatNumber(storedPack.pack.pages.length),
                  })}
                </p>
                <h3
                  className="viread-learning-content text-lg font-extrabold text-ink sm:text-xl"
                  dir="ltr"
                  lang="vi"
                >
                  {storedPack.pack.book.title}
                </h3>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <VoiceEngineBadge compact />
                {activeOfflinePage.words.length > 0 ? (
                  <Button
                    className="w-auto"
                    fullWidth={false}
                    onClick={() => {
                      void speechPlayer
                        .play(
                          activeOfflinePage.text ||
                            activeOfflinePage.words
                              .map((word) => word.text)
                              .join(" "),
                          {
                            deviceOnly: true,
                            ephemeral: true,
                            utteranceKind: "page_sample",
                          },
                        )
                        .catch((error: unknown) => {
                          if (
                            error &&
                            typeof error === "object" &&
                            "name" in error &&
                            error.name === "AbortError"
                          )
                            return;
                          setStatusBanner({
                            tone: "error",
                            text:
                              error instanceof Error
                                ? error.message
                                : tCommon("states.error"),
                          });
                        });
                    }}
                    size="compact"
                    type="button"
                    variant="secondary"
                  >
                    <Volume2 aria-hidden="true" className="size-4" />
                    {t("offlinePack.listenCachedAudio")}
                  </Button>
                ) : null}
                <Button
                  className="w-auto"
                  disabled={saving}
                  fullWidth={false}
                  onClick={() => {
                    stopSpeech();
                    setOfflineReaderOpen(false);
                  }}
                  size="compact"
                  type="button"
                  variant="quiet"
                >
                  <X aria-hidden="true" className="size-4" />
                  {tCommon("actions.close")}
                </Button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto py-3">
              <p className="mb-2 text-xs font-semibold text-muted">
                {t("offlinePack.tapWordsHint")}
              </p>
              <p
                className="viread-learning-content flex flex-wrap gap-2 text-2xl font-bold leading-relaxed text-ink sm:text-3xl"
                dir="ltr"
                lang="vi"
              >
                {activeOfflinePage.words.map((word) => {
                  const revision = activeOfflinePage.page_revision_id;
                  const practiced = Boolean(
                    practicedByPage[revision]?.[word.word_id],
                  );
                  return (
                    <button
                      aria-pressed={practiced}
                      disabled={saving}
                      className={`rounded-control border-b-4 px-2.5 py-1 transition-colors ${
                        practiced
                          ? "border-emerald-600 bg-emerald-100 text-emerald-950"
                          : "border-border bg-cream/60 hover:bg-highlight/40"
                      }`}
                      key={word.word_id}
                      onClick={() => {
                        const tappedAt = new Date().toISOString();
                        setPracticedByPage((prev) => {
                          const existing = prev[revision] ?? {};
                          if (existing[word.word_id]) return prev;
                          return {
                            ...prev,
                            [revision]: {
                              ...existing,
                              [word.word_id]: tappedAt,
                            },
                          };
                        });
                      }}
                      type="button"
                    >
                      {word.text}
                    </button>
                  );
                })}
              </p>
            </div>

            {saveFailed ? (
              <StatusMessage tone="error">
                {tRoot("parent.profile.saveError")}
              </StatusMessage>
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
              <div className="flex items-center gap-2">
                <Button
                  className="w-auto"
                  disabled={readerPageIndex <= 0}
                  fullWidth={false}
                  onClick={() => setReaderPageIndex((i) => Math.max(0, i - 1))}
                  size="compact"
                  type="button"
                  variant="secondary"
                >
                  <ChevronLeft
                    aria-hidden="true"
                    className="viread-rtl-flip size-4"
                  />
                  {t("offlinePack.prevPage")}
                </Button>
                <Button
                  className="w-auto"
                  disabled={readerPageIndex >= storedPack.pack.pages.length - 1}
                  fullWidth={false}
                  onClick={() =>
                    setReaderPageIndex((i) =>
                      Math.min(storedPack.pack.pages.length - 1, i + 1),
                    )
                  }
                  size="compact"
                  type="button"
                  variant="secondary"
                >
                  {t("offlinePack.nextPage")}
                  <ChevronRight
                    aria-hidden="true"
                    className="viread-rtl-flip size-4"
                  />
                </Button>
              </div>
              <Button
                className="w-auto"
                data-testid="finish-offline-session-btn"
                disabled={saving || Object.keys(practicedByPage).length === 0}
                isLoading={saving}
                fullWidth={false}
                onClick={() => void handleFinishOfflineSession()}
                size="compact"
                type="button"
              >
                {t("offlinePack.finishAndQueueSync")}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
