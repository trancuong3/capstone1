"use client";

import {
  useEffect,
  useRef,
  useState,
  useLayoutEffect,
  useMemo,
  type KeyboardEvent,
} from "react";
import {
  ChevronLeft,
  ChevronRight,
  ScanLine,
  ZoomIn,
  ZoomOut,
  Hand,
  Check,
} from "lucide-react";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { useReadingSwipe } from "@/hooks/use-reading-swipe";
import {
  openPaperPhoto,
  manualStrip,
  type PaperPhoto,
} from "@/lib/reading/paper-photo";
import { paintPage, paintPaperLine } from "@/lib/reading/paper-draw";
import { cn } from "@/lib/utils/cn";

const button =
  "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-2xl px-3 text-sm font-extrabold focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:opacity-45";
const clamp = (at: number, max: number) => Math.max(0, Math.min(max, at));

export function PaperReader({
  file,
  takeWorker,
  autoFocus = true,
}: {
  autoFocus?: boolean;
  file: File;
  takeWorker?: () => Worker | undefined;
}) {
  const t = useTranslations("reading");
  const [photo, setPhoto] = useState<PaperPhoto | null>(null);
  const [failed, setFailed] = useState(false);
  const image = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let active: PaperPhoto | undefined;
    queueMicrotask(async () => {
      if (signal.aborted) return;
      try {
        const next = await openPaperPhoto(
          file,
          signal,
          (preview) => {
            if (!signal.aborted && image.current)
              paintPage(image.current, preview);
          },
          takeWorker,
        );
        if (signal.aborted) {
          next.dispose();
          return;
        }
        active = next;
        setPhoto(next);
      } catch {
        if (!signal.aborted) setFailed(true);
      }
    });
    const preview = image.current;
    return () => {
      controller.abort();
      active?.dispose();
      if (preview) preview.width = preview.height = 0;
    };
  }, [file, takeWorker]);
  if (failed)
    return (
      <p role="alert" className="p-6 text-center font-bold leading-relaxed">
        {t("paper.badImage")}
      </p>
    );
  if (photo) return <PaperView photo={photo} autoFocus={autoFocus} />;
  return (
    <div className="flex min-h-48 flex-col items-center gap-3 p-4">
      <p role="status" className="font-bold text-primary-hover">
        {t("paper.working")}
      </p>
      <canvas
        ref={image}
        role="img"
        aria-label={t("paper.photoLabel")}
        className="h-auto max-h-[44dvh] w-auto max-w-full rounded-xl"
      />
    </div>
  );
}

function PaperView({
  photo,
  autoFocus,
}: {
  photo: PaperPhoto;
  autoFocus: boolean;
}) {
  const t = useTranslations("reading");
  const { formatNumber } = useI18n();
  const [index, setIndex] = useState(0);
  const [position, setPosition] = useState({ x: 0, y: 0.5 });
  const column = useRef(0);
  const [free, setFree] = useState(false);
  const [large, setLarge] = useState(false);
  const view = useRef<HTMLDivElement>(null);
  const overview = useRef<HTMLCanvasElement>(null);
  const strip = useRef<HTMLCanvasElement>(null);
  const { layout, page } = photo;
  const lines = layout?.lines ?? [];
  const manual = free || !layout;
  const current = useMemo(
    () =>
      manual
        ? manualStrip(position.y, page.width, page.height, photo.margins)
        : layout!.lines[index],
    [manual, position, page, photo.margins, layout, index],
  );
  const referenceHeight = manual ? page.height : layout!.height;
  const top = current.top / referenceHeight;
  const height = (current.bottom - current.top) / referenceHeight;
  const middle = top + height / 2;
  const canBack = manual ? top > 0 : index > 0;
  const canNext = manual
    ? current.bottom < page.height
    : index + 1 < lines.length;
  const progress = manual
    ? t("paper.guide")
    : t("paper.progress", {
        current: formatNumber(index + 1),
        total: formatNumber(lines.length),
      });

  function move(by: -1 | 1) {
    if (manual)
      setPosition({
        y: clamp(middle + by * height * 0.7, 1),
        x: column.current,
      });
    else setIndex(clamp(index + by, lines.length - 1));
  }
  function choose(y: number, freely = manual, x = 0) {
    if (freely) {
      column.current = clamp(x, 1);
      setPosition({ x: column.current, y: clamp(y, 1) });
      return;
    }
    if (!layout) return;
    const point = y * layout.height;
    let nearest = 0,
      distance = Infinity;
    for (let i = 0; i < lines.length; i++) {
      const d = Math.abs(point - (lines[i].top + lines[i].bottom) / 2);
      if (d < distance) {
        nearest = i;
        distance = d;
      }
    }
    setIndex(nearest);
  }
  function keys(e: KeyboardEvent) {
    if (
      e.altKey ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.repeat ||
      e.nativeEvent.isComposing
    )
      return;
    if (
      e.key !== "ArrowDown" &&
      e.key !== "ArrowUp" &&
      e.key !== "ArrowRight" &&
      e.key !== "ArrowLeft"
    )
      return;
    if (manual && (e.key === "ArrowLeft" || e.key === "ArrowRight")) return;
    e.preventDefault();
    const rtl = getComputedStyle(e.currentTarget).direction === "rtl";
    move(
      e.key === "ArrowDown" || e.key === (rtl ? "ArrowLeft" : "ArrowRight")
        ? 1
        : -1,
    );
  }
  const swipe = useReadingSwipe((delta) => {
    const rtl =
      view.current && getComputedStyle(view.current).direction === "rtl";
    move(rtl ? (delta === 1 ? -1 : 1) : delta);
  }, !manual);
  useLayoutEffect(() => {
    const guide = overview.current!;
    const line = strip.current!;
    paintPage(guide, page);
    if (autoFocus) view.current?.focus({ preventScroll: true });
    return () => {
      guide.width = guide.height = line.width = line.height = 0;
    };
  }, [autoFocus, page]);
  useLayoutEffect(() => {
    const canvas = strip.current;
    if (!canvas) return;
    paintPaperLine(canvas, photo, current, manual, large);
    if (canvas.parentElement) {
      const viewport = canvas.parentElement;
      // Pointing at a column should reveal it immediately. Keep the same
      // horizontal location on the next strip and across zoom changes.
      viewport.scrollLeft = manual
        ? Math.max(
            0,
            column.current * canvas.clientWidth - viewport.clientWidth / 2,
          )
        : 0;
      viewport.scrollTop = 0;
    }
  }, [current, photo, manual, large]);

  return (
    <div
      ref={view}
      data-testid="paper-view"
      data-mode={manual ? "manual" : "lines"}
      data-index={index}
      data-lines={lines.length}
      tabIndex={-1}
      onKeyDown={keys}
      className="p-3 outline-none sm:p-5"
    >
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center justify-between gap-1 sm:max-w-72">
          <button
            type="button"
            aria-label={t("paper.previous")}
            title={t("paper.previous")}
            disabled={!canBack}
            onClick={() => move(-1)}
            className={cn(
              button,
              "border border-border bg-white text-primary-hover hover:bg-sky",
            )}
          >
            <ChevronLeft aria-hidden="true" className="size-5 rtl:rotate-180" />
          </button>
          <p
            aria-live="polite"
            aria-atomic="true"
            className="min-w-0 text-center font-extrabold leading-5 text-primary-hover tabular-nums"
          >
            {progress}
          </p>
          <button
            type="button"
            aria-label={t(canNext ? "paper.next" : "paper.end")}
            title={t(canNext ? "paper.next" : "paper.end")}
            disabled={!canNext}
            onClick={() => move(1)}
            className={cn(button, "bg-teal-800 text-white hover:bg-teal-900")}
          >
            {canNext ? (
              <ChevronRight
                aria-hidden="true"
                className="size-5 rtl:rotate-180"
              />
            ) : (
              <Check aria-hidden="true" className="size-5" />
            )}
          </button>
        </div>
        <button
          type="button"
          className={cn(
            button,
            "ms-auto border border-border bg-white text-primary-hover hover:bg-sky",
          )}
          aria-label={t(large ? "paper.standard" : "paper.larger")}
          title={t(large ? "paper.standard" : "paper.larger")}
          aria-pressed={large}
          onClick={() => setLarge((v) => !v)}
        >
          {large ? (
            <ZoomOut aria-hidden="true" className="size-5" />
          ) : (
            <ZoomIn aria-hidden="true" className="size-5" />
          )}
          <span className="hidden sm:inline">
            {t(large ? "paper.standard" : "paper.larger")}
          </span>
        </button>
      </div>
      <div
        {...swipe}
        dir="ltr"
        data-testid="paper-window"
        onScroll={(event) => {
          const viewport = event.currentTarget;
          if (manual && strip.current?.clientWidth) {
            column.current =
              (viewport.scrollLeft + viewport.clientWidth / 2) /
              strip.current.clientWidth;
          }
        }}
        tabIndex={manual ? 0 : undefined}
        role="group"
        aria-label={t("paper.picture")}
        className={cn(
          "min-h-16 max-h-[45dvh] overflow-auto overscroll-contain rounded-2xl border-2 border-teal-700 bg-[#fffef8] p-2 shadow-sm sm:p-3",
          manual ? "" : "touch-pan-y touch-pinch-zoom",
        )}
      >
        <canvas
          role="img"
          ref={strip}
          data-testid="paper-strip"
          aria-label={t("paper.picture")}
          className="mx-auto block h-auto max-w-none"
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 py-2.5">
        <p
          id="paper-instructions"
          className="min-w-0 flex-1 basis-40 text-sm font-semibold leading-5 text-muted"
        >
          {t(!layout ? "paper.manual" : manual ? "paper.point" : "paper.help")}
        </p>
        {layout ? (
          <button
            type="button"
            className={cn(
              button,
              "border border-border bg-white text-primary-hover hover:bg-sky",
            )}
            aria-pressed={manual}
            onClick={() => {
              choose(middle, !manual);
              setFree(!manual);
            }}
          >
            {manual ? (
              <ScanLine className="size-4" aria-hidden="true" />
            ) : (
              <Hand className="size-4" aria-hidden="true" />
            )}
            {t(manual ? "paper.auto" : "paper.free")}
          </button>
        ) : null}
      </div>
      <div className="flex justify-center rounded-2xl bg-[#e4eee7] p-2">
        <button
          type="button"
          aria-label={t("paper.select")}
          aria-describedby="paper-instructions"
          className="relative flex max-w-full cursor-crosshair items-center overflow-hidden rounded-lg bg-white shadow-xs focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
          onClick={(event) => {
            if (
              event.detail === 0 &&
              event.clientX === 0 &&
              event.clientY === 0
            )
              return move(1);
            const rect = event.currentTarget.getBoundingClientRect();
            if (rect.height > 0 && rect.width > 0)
              choose(
                (event.clientY - rect.y) / rect.height,
                manual,
                (event.clientX - rect.x) / rect.width,
              );
          }}
        >
          <canvas
            ref={overview}
            aria-hidden="true"
            className="block h-auto max-h-[min(36dvh,24rem)] w-auto max-w-full"
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 border-y-2 border-teal-700 bg-amber-200/20 shadow-[0_0_0_100vmax_rgb(9_49_47/0.32)]"
            style={{ top: top * 100 + "%", height: height * 100 + "%" }}
          />
        </button>
      </div>
    </div>
  );
}
