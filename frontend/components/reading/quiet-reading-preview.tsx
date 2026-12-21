"use client";

import { ArrowLeft, RefreshCw, MicOff } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/common/button";
import { ReadingComfort } from "@/components/reading/reading-comfort";
import {
  QuietReadingPage,
  type QuietStep,
} from "@/components/reading/quiet-reading-page";
import { ReadingWaitStatus } from "@/components/reading/reading-wait-status";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { getApiActorGeneration } from "@/lib/api/read-cache";
import {
  currentEdition,
  watchOpenedEdition,
} from "@/lib/offline/reviewed-edition";
import {
  createQuietPageReader,
  type QuietReadingSelection,
} from "@/lib/reading/quiet-reading";
import { watchReadingReturn } from "@/lib/reading/recheck-open-book";
import type { ReadingPageDTO } from "@/types/reading";

interface QuietReadingPreviewProps extends QuietReadingSelection {
  childId?: string;
  onExit: () => void;
  micDialogPending?: boolean;
  initialPages?: ReadonlyMap<string, ReadingPageDTO>;
  openedEdition?: string | null;
}

export function QuietReadingPreview(props: QuietReadingPreviewProps) {
  return (
    <QuietEdition
      key={JSON.stringify([
        props.ownerId,
        props.book.id,
        props.actorGeneration,
      ])}
      {...props}
    />
  );
}

function QuietEdition(props: QuietReadingPreviewProps) {
  const t = useTranslations("reading");
  const { ownerId, book, range, childId } = props;
  const [opened] = useState(() => {
    if (props.openedEdition !== undefined) return props.openedEdition;
    return ownerId ? currentEdition(ownerId, book.id) : null;
  });
  // The code chunk and the first approved page may arrive in either order.
  const [withdrawn, setWithdrawn] = useState(() =>
    Boolean(ownerId && currentEdition(ownerId, book.id) !== opened),
  );
  useEffect(() => {
    if (!ownerId || withdrawn) return;
    return watchOpenedEdition(
      ownerId,
      book.id,
      () => setWithdrawn(true),
      opened,
    );
  }, [ownerId, book.id, opened, withdrawn]);
  useEffect(() => {
    if (!ownerId || withdrawn) return;
    return watchReadingReturn(ownerId, book.id, () => range, childId);
  }, [ownerId, book.id, range, childId, withdrawn]);
  // Unmount the whole page, including its voice, camera and prepared text.
  if (withdrawn)
    return (
      <div className="flex flex-col gap-4 p-4">
        <p role="alert">{t("preparation.quietUnavailable")}</p>
        <Button size="touch" onClick={props.onExit}>
          {t("layout.back")}
        </Button>
      </div>
    );
  return <QuietReadingBody {...props} />;
}

function QuietReadingBody({
  book,
  range,
  ownerId,
  childId,
  actorGeneration,
  initialPages,
  micDialogPending = false,
  onExit,
}: QuietReadingPreviewProps) {
  const t = useTranslations("reading");
  const { formatNumber } = useI18n();
  const [index, setIndex] = useState(0);
  const [openAtEnd, setOpenAtEnd] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [size, setSize] = useState(1);
  const [failed, setFailed] = useState(false);
  const [pages, setPages] = useState<ReadonlyMap<string, ReadingPageDTO>>(
    () => initialPages ?? new Map(),
  );
  const step = useRef<QuietStep>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const paper = useRef<HTMLElement>(null);
  const comfortOutlet = useRef<HTMLDivElement>(null);
  const target = range[index];
  const page = pages.get(target.page_id);
  const reader = useMemo(
    () => createQuietPageReader({ book, range, ownerId, actorGeneration }),
    [actorGeneration, book, ownerId, range],
  );

  useEffect(() => {
    const clearWhenHidden = () => {
      if (document.hidden) reader.clear();
    };
    document.addEventListener("visibilitychange", clearWhenHidden);
    document.addEventListener("viread:android-background", reader.clear);
    window.addEventListener("pagehide", reader.clear);
    return () => {
      document.removeEventListener("visibilitychange", clearWhenHidden);
      document.removeEventListener("viread:android-background", reader.clear);
      window.removeEventListener("pagehide", reader.clear);
      reader.clear();
    };
  }, [reader]);

  useEffect(() => {
    heading.current?.focus();
  }, []);

  useEffect(() => {
    if (page) return;
    const controller = new AbortController();
    const { signal } = controller;
    const active = () =>
      !signal.aborted && getApiActorGeneration() === actorGeneration;
    // Load text only when opened. Keep the small renderer in preparation's
    // bundle so a downloaded page still opens after the connection drops.
    const load = async () => {
      const content = await reader.read(index, signal);
      if (!active()) return;
      setPages((previous) => {
        const next = new Map(previous);
        for (const [id, value] of content) next.set(id, value);
        return next;
      });
    };
    void load().catch(() => {
      if (active()) setFailed(true);
      controller.abort();
    });
    return () => controller.abort();
  }, [actorGeneration, attempt, index, page, reader]);

  function changePage(next: number, atEnd = false) {
    if (
      !Number.isInteger(next) ||
      next < 0 ||
      next >= range.length ||
      next === index
    )
      return;
    // The old arrow is about to unmount. Keep keyboard focus in this reader
    // so Escape still exits while the request is pending. Preserve select focus.
    if (paper.current?.contains(document.activeElement)) {
      paper.current.focus({ preventScroll: true });
    }
    if (next !== index + 1 || pages.has(range[next].page_id)) reader.clear();
    setOpenAtEnd(atEnd);
    setFailed(false);
    setIndex(next);
  }

  return (
    <section
      aria-labelledby="quiet-reading-title"
      className="mx-auto flex w-full min-w-0 max-w-[800px] flex-col gap-3 pb-24 sm:gap-4"
      data-quiet-reader=""
      data-testid="quiet-reading"
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing) return;
        if (event.key === "Escape") return onExit();
        if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
        if (
          event.altKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.metaKey ||
          event.repeat ||
          !(event.target instanceof Element) ||
          event.target.closest(
            "select, input, textarea, button, a, [contenteditable=true]",
          ) ||
          window.getSelection()?.type === "Range"
        )
          return;
        // A cover opens the entire reader inside a dialog. Ignore dialogs inside it only.
        const dialog = event.target.closest("dialog,[role=dialog]");
        if (dialog && event.currentTarget.contains(dialog)) return;
        const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
        const delta = event.key === (rtl ? "ArrowLeft" : "ArrowRight") ? 1 : -1;
        if (step.current?.(delta)) event.preventDefault();
      }}
    >
      <header className="flex items-center justify-between gap-2">
        <Button
          aria-label={t("layout.back")}
          title={t("layout.back")}
          className="min-h-11 w-11 shrink-0 px-0 sm:w-auto sm:px-3"
          size="touch"
          variant="outline"
          onClick={onExit}
        >
          <ArrowLeft aria-hidden="true" className="viread-rtl-flip size-5" />
          <span className="hidden sm:inline">{t("layout.back")}</span>
        </Button>
        <h1
          ref={heading}
          id="quiet-reading-title"
          tabIndex={-1}
          title={book.title}
          dir="auto"
          className="viread-learning-content line-clamp-2 min-w-0 flex-1 text-center text-base font-extrabold leading-snug text-ink outline-none [overflow-wrap:anywhere] sm:text-2xl"
        >
          {book.title}
        </h1>
        {range.length > 1 ? (
          <select
            aria-label={t("session.choosePageAction")}
            className="min-h-11 max-w-[40%] shrink-0 rounded-control border border-border bg-white px-2 text-sm font-semibold text-primary-hover focus-visible:outline-3 focus-visible:outline-primary sm:px-3"
            value={index}
            onChange={(event) => changePage(Number(event.currentTarget.value))}
          >
            {range.map((item, position) => (
              <option key={item.page_id} value={position}>
                {t("progress.pageLabel", {
                  page: formatNumber(item.page_number),
                })}
              </option>
            ))}
          </select>
        ) : (
          <span className="max-w-[40%] rounded-control bg-sky px-2 py-1.5 text-sm font-bold text-primary-hover">
            {t("progress.pageLabel", {
              page: formatNumber(target.page_number),
            })}
          </span>
        )}
      </header>
      <div className="flex min-h-14 items-center justify-between gap-1.5">
        {/* Reuse the status line. A passive hint should not push the
            phrase or its buttons away. Longer translations may still wrap. */}
        <div className="min-w-0 flex-1">
          <div
            ref={comfortOutlet}
            className="peer empty:hidden max-sm:[&>div>svg]:hidden max-sm:[&_[role=status]]:basis-24"
          />
          <p className="flex min-w-0 items-start gap-2 text-sm font-medium leading-relaxed text-primary-hover peer-[:not(:empty)]:sr-only">
            <MicOff aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            {t("preparation.quietPrivacy")}
          </p>
        </div>
        {ownerId && childId && !micDialogPending ? (
          <ReadingComfort
            scope={{ ownerId, childId }}
            outlet={comfortOutlet}
            canEnlarge={size < 2}
            enlarge={() => {
              setSize(2);
              return () => setSize(size);
            }}
          />
        ) : null}
      </div>
      {micDialogPending ? (
        <p
          role="status"
          className="rounded-xl bg-sky p-3 text-sm font-semibold text-primary-hover"
        >
          {t("preparation.quietMicPending")}
        </p>
      ) : null}
      <article
        ref={paper}
        tabIndex={-1}
        className="min-w-0 rounded-2xl border border-border bg-white p-3 shadow-xs focus-visible:outline-2 focus-visible:outline-primary sm:rounded-card sm:p-6"
      >
        <span className="sr-only" aria-live="polite" aria-atomic="true">
          {t("pageViewer.pageAria", { page: formatNumber(target.page_number) })}
        </span>
        {page ? (
          <QuietReadingPage
            stepRef={step}
            key={`${page.page_id}:${page.page_revision_id}`}
            page={page}
            size={size}
            onSize={setSize}
            onNearEnd={
              range[index + 1] && !pages.has(range[index + 1].page_id)
                ? () => reader.prepareAfter(index)
                : undefined
            }
            navigation={{
              openAtEnd,
              previous:
                index > 0 ? () => changePage(index - 1, true) : undefined,
              restart: index > 0 ? () => changePage(0) : undefined,
              next:
                index + 1 < range.length
                  ? () => changePage(index + 1)
                  : undefined,
            }}
          />
        ) : failed ? (
          <div className="flex flex-wrap items-center justify-between gap-3 py-4">
            <p role="alert" className="text-sm font-semibold text-ink">
              {t("preparation.quietUnavailable")}
            </p>
            <Button
              size="touch"
              fullWidth={false}
              variant="secondary"
              onClick={() => {
                paper.current?.focus({ preventScroll: true });
                setFailed(false);
                setAttempt((value) => value + 1);
              }}
            >
              <RefreshCw aria-hidden="true" className="size-4" />
              {t("session.retry")}
            </Button>
          </div>
        ) : (
          <ReadingWaitStatus
            testId="quiet-reading-loading"
            label={t("preparation.quietLoading")}
          />
        )}
      </article>
    </section>
  );
}
