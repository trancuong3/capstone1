"use client";

import { ArrowLeft, RefreshCw } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { Button, ButtonLink } from "@/components/common/button";
import { lockBodyScroll, unlockBodyScroll } from "@/components/common/modal";
import { ReadingWaitStatus } from "@/components/reading/reading-wait-status";
import { useTranslations } from "@/hooks/use-i18n";
import { getApiActorGeneration } from "@/lib/api/read-cache";
import { isServiceError } from "@/lib/api/service-error";
import { watchCatalogAccess } from "@/lib/offline/reviewed-edition";
import {
  loadQuietBookStart,
  type QuietBookStart,
} from "@/lib/reading/quiet-reading";

type Ready = Awaited<ReturnType<typeof loadQuietBookStart>> & {
  Reader: typeof import("@/components/reading/quiet-reading-preview").QuietReadingPreview;
};

/** Keep the shelf or scanner in place while the child reads. */
export function QuietBookDialog({
  context,
  childId,
  onExit,
}: {
  context: QuietBookStart;
  childId: string;
  onExit: () => void;
}) {
  const t = useTranslations("reading");
  const books = useTranslations("books");
  const dialog = useRef<HTMLDialogElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [retired, setRetired] = useState(false);
  const [result, setResult] = useState<Ready | "failed" | "offline" | null>(
    null,
  );
  // The scanner opens a position, not a named shelf item. It may resolve to
  // a different approved book. Only the mounted reader may speak that title.
  const title = retired || context.singlePage ? null : context.book.title;

  useLayoutEffect(() => {
    const element = dialog.current!;
    const opener = document.activeElement;
    element.showModal();
    lockBodyScroll();
    return () => {
      // Close before React detaches the modal. The scanner or book shelf
      // can stay open, but a withdrawn page may have lost its opener.
      element.close();
      unlockBodyScroll();
      if (
        !document.hidden &&
        opener instanceof HTMLElement &&
        opener.isConnected
      )
        opener.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const active = () =>
      !signal.aborted && getApiActorGeneration() === context.actorGeneration;
    // The scanner already checks the edition at both fetch and reader mount.
    // A 409 there can legitimately lead to one new child-specific lookup.
    const stopWatching = context.singlePage
      ? undefined
      : watchCatalogAccess(context.ownerId, context.book.id, () => {
          // Keep the way back available without the old cover, spoken label
          // or title. A retry must obtain its title from a fresh response.
          controller.abort();
          setRetired(true);
          setResult("failed");
        });
    function dismiss() {
      controller.abort();
      onExit();
    }
    function onVisibility() {
      if (document.hidden) dismiss();
    }
    function waitForConnection() {
      setResult("offline");
      // A connection hint may be wrong. Retry stays available even when the
      // browser still reports offline. Never resume a dismissed selection.
      window.addEventListener(
        "online",
        () => {
          if (!active() || document.hidden) return;
          setResult(null);
          setAttempt((value) => value + 1);
        },
        { once: true, signal },
      );
    }
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("viread:android-background", dismiss);
    window.addEventListener("pagehide", dismiss);
    // Let a discarded Strict Mode mount abort before starting a request.
    queueMicrotask(async () => {
      if (!active()) return;
      if (document.hidden) return dismiss();
      if (!attempt && navigator.onLine === false) return waitForConnection();
      try {
        const [start, { QuietReadingPreview }] = await Promise.all([
          loadQuietBookStart(context, signal, attempt > 0),
          import("@/components/reading/quiet-reading-preview"),
        ]);
        if (active()) setResult({ ...start, Reader: QuietReadingPreview });
      } catch (error) {
        if (!active()) return;
        if (
          navigator.onLine === false &&
          isServiceError(error) &&
          error.status === 0 &&
          error.code === "NETWORK_ERROR"
        ) {
          return waitForConnection();
        }
        setResult("failed");
        controller.abort();
      }
    });
    return () => {
      stopWatching?.();
      controller.abort();
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("viread:android-background", dismiss);
      window.removeEventListener("pagehide", dismiss);
    };
  }, [context, attempt, onExit]);

  return (
    <dialog
      ref={dialog}
      aria-label={
        title
          ? `${t("preparation.quietOpen")} · ${title}`
          : t("preparation.quietOpen")
      }
      className="m-auto max-h-dvh w-full max-w-[850px] overflow-y-auto overscroll-contain bg-canvas p-3 text-ink backdrop:bg-ink/40 max-sm:h-dvh sm:mt-[3dvh] sm:max-h-[94dvh] sm:rounded-card sm:p-6"
      onCancel={(event) => {
        event.preventDefault();
        onExit();
      }}
    >
      {result && typeof result !== "string" ? (
        <result.Reader
          book={result.book}
          ownerId={context.ownerId}
          childId={childId}
          actorGeneration={context.actorGeneration}
          range={result.range}
          initialPages={result.initialPages}
          openedEdition={result.openedEdition}
          onExit={onExit}
        />
      ) : (
        <div className="flex flex-col gap-4 p-1">
          <header className="flex items-center gap-3">
            <Button
              variant="outline"
              size="touch"
              fullWidth={false}
              onClick={onExit}
              aria-label={t("layout.back")}
            >
              <ArrowLeft
                aria-hidden="true"
                className="viread-rtl-flip size-5"
              />
            </Button>
            <h1
              className="min-w-0 break-words text-xl font-bold"
              lang="vi"
              dir="ltr"
            >
              {retired
                ? t("preparation.bookUnavailableTitle")
                : context.book.title}
            </h1>
          </header>
          {result === "failed" || result === "offline" ? (
            <>
              {result === "offline" ? (
                <p role="status">{t("preparation.quietOffline")}</p>
              ) : (
                <p role="alert">{t("preparation.quietUnavailable")}</p>
              )}
              <div className="flex flex-wrap gap-3">
                <Button
                  size="touch"
                  fullWidth={false}
                  onClick={() => {
                    setResult(null);
                    setAttempt((value) => value + 1);
                  }}
                >
                  <RefreshCw aria-hidden="true" className="size-4" />
                  {t("session.retry")}
                </Button>
                <ButtonLink
                  size="touch"
                  variant="outline"
                  fullWidth={false}
                  href={`/books/${encodeURIComponent(context.book.id)}`}
                >
                  {books("card.viewBook")}
                </ButtonLink>
              </div>
            </>
          ) : (
            <ReadingWaitStatus
              testId="cover-quiet-loading"
              label={t("preparation.quietLoading")}
            />
          )}
        </div>
      )}
    </dialog>
  );
}
