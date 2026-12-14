"use client";

import { LoaderCircle, ShieldCheck, ZoomIn, ZoomOut } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/common/button";
import { PaginationBar } from "@/components/common/pagination-bar";
import { useAdminServices } from "@/hooks/use-admin-services";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import type { PreparedBatchPage } from "@/lib/ocr/prepare-batch-review";
import type { AdminPageImageUI } from "@/types/admin";

const GROUP_SIZE = 4;

export function BatchPageLink({
  bookId,
  pageId,
}: {
  bookId: string;
  pageId: string;
}) {
  const t = useTranslations("admin");
  return (
    <Link
      className="text-xs font-bold text-primary underline underline-offset-2 focus-visible:outline-2"
      href={`/admin/books/${encodeURIComponent(bookId)}/pages/${encodeURIComponent(pageId)}`}
    >
      {t("books.aiBatch.openPageForVerify")}
    </Link>
  );
}

function ReviewCard({
  bookId,
  result,
  onImageStatus,
}: {
  bookId: string;
  result: PreparedBatchPage;
  onImageStatus: (id: string, loaded: boolean) => void;
}) {
  const { pages } = useAdminServices();
  const t = useTranslations("admin");
  const { formatNumber } = useI18n();
  const { page_id: pageId, page_revision_id: revisionId } = result.snapshot;
  const [image, setImage] = useState<AdminPageImageUI | "error" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const pageNumber = formatNumber(result.pageNumber);

  useEffect(() => {
    let active = true;
    void pages.getImage(pageId, revisionId).then(
      (preview) => {
        if (!active) return;
        if (
          preview.page_id === pageId &&
          preview.page_revision_id === revisionId &&
          preview.page_number === result.pageNumber
        ) {
          setImage(preview);
        } else {
          setImage("error");
          onImageStatus(pageId, false);
        }
      },
      () => {
        if (!active) return;
        setImage("error");
        onImageStatus(pageId, false);
      },
    );
    return () => {
      active = false;
    };
  }, [attempt, pageId, pages, result.pageNumber, revisionId, onImageStatus]);

  return (
    <li className="min-w-0 space-y-3 rounded-xl border border-border p-3 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-extrabold text-ink">
          {t("books.aiBatch.pageLabel", { pageNumber })}
        </h3>
        <BatchPageLink bookId={bookId} pageId={pageId} />
      </div>
      <div
        className={
          expanded
            ? "space-y-3"
            : "grid gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]"
        }
      >
        {image === "error" ? (
          <div className="flex min-h-32 items-center justify-center rounded-lg bg-surface-subtle">
            <Button
              onClick={() => {
                setImage(null);
                setAttempt((value) => value + 1);
              }}
              size="admin"
              type="button"
              variant="outline"
            >
              {t("books.aiBatch.retryImage")}
            </Button>
          </div>
        ) : image ? (
          <button
            aria-pressed={expanded}
            className="relative flex w-full cursor-zoom-in items-center justify-center self-start overflow-hidden rounded-lg border border-border bg-surface-subtle focus-visible:outline-2 focus-visible:outline-primary aria-pressed:cursor-zoom-out"
            onClick={() => setExpanded(!expanded)}
            type="button"
          >
            <Image
              alt={t("books.aiBatch.imageAlt", { pageNumber })}
              className={
                expanded ? "h-auto w-full" : "max-h-72 w-full object-contain"
              }
              height={image.height}
              key={attempt}
              loading="eager"
              onError={() => {
                setImage("error");
                onImageStatus(pageId, false);
              }}
              onLoad={(event) => {
                const loaded =
                  event.currentTarget.naturalWidth > 0 &&
                  event.currentTarget.naturalHeight > 0;
                if (!loaded) setImage("error");
                onImageStatus(pageId, loaded);
              }}
              src={image.preview_url}
              unoptimized
              width={image.width}
            />
            <span
              aria-hidden="true"
              className="absolute end-2 bottom-2 rounded-lg bg-white p-1.5 text-primary shadow-sm"
            >
              {expanded ? (
                <ZoomOut className="size-4" />
              ) : (
                <ZoomIn className="size-4" />
              )}
            </span>
          </button>
        ) : (
          <div
            aria-busy="true"
            className="grid min-h-32 place-items-center rounded-lg bg-surface-subtle"
          >
            <LoaderCircle
              aria-hidden="true"
              className="size-5 animate-spin text-primary"
            />
          </div>
        )}
        <div className="min-w-0 space-y-3">
          <p
            className="viread-learning-content text-base leading-relaxed wrap-anywhere whitespace-pre-wrap text-ink"
            dir="ltr"
            lang="vi"
          >
            {result.text}
          </p>
          {result.changes.length ? (
            <details className="rounded-lg bg-surface-subtle p-2.5 text-sm">
              <summary className="cursor-pointer font-bold text-primary">
                {t("books.aiBatch.viewChanges", {
                  changes: formatNumber(result.changes.length),
                  pageNumber,
                })}
              </summary>
              <ul className="mt-2 space-y-1">
                {result.changes.map(({ index, original, proposed }) => (
                  <li className="wrap-anywhere" key={index}>
                    {t("books.aiBatch.wordChangeLabel", {
                      wordIndex: formatNumber(index + 1),
                    })}{" "}
                    <span dir="ltr" lang="vi">
                      “{original}” → “{proposed}”
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      </div>
    </li>
  );
}

export function AdminBatchSafetyConfirmation({
  bookId,
  results,
  onConfirm,
}: {
  bookId: string;
  results: readonly PreparedBatchPage[];
  onConfirm: () => void;
}) {
  const t = useTranslations("admin");
  const { formatNumber } = useI18n();
  const [group, setGroup] = useState(1);
  const [checked, setChecked] = useState(false);
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(new Set());
  const headingRef = useRef<HTMLParagraphElement>(null);
  const allLoaded = results.length > 0 && loaded.size === results.length;
  const visible = results.slice((group - 1) * GROUP_SIZE, group * GROUP_SIZE);
  const onImageStatus = useCallback((id: string, success: boolean) => {
    if (!success) setChecked(false);
    setLoaded((current) => {
      if (current.has(id) === success) return current;
      const next = new Set(current);
      if (success) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  return (
    <div className="space-y-4">
      <p
        className="rounded-xl bg-sky/50 p-3 text-sm leading-relaxed text-ink"
        ref={headingRef}
        tabIndex={-1}
      >
        {t("books.aiBatch.reviewHint")}
      </p>
      <ul aria-label={t("books.aiBatch.resultsAria")} className="space-y-3">
        {visible.map((result, index) =>
          index === 0 || loaded.has(visible[index - 1].snapshot.page_id) ? (
            <ReviewCard
              bookId={bookId}
              key={result.snapshot.page_revision_id}
              onImageStatus={onImageStatus}
              result={result}
            />
          ) : null,
        )}
      </ul>
      {results.length > GROUP_SIZE ? (
        <PaginationBar
          compact
          onPageChange={(next) => {
            setGroup(next);
            headingRef.current?.focus();
            headingRef.current?.scrollIntoView?.({ block: "start" });
          }}
          page={group}
          pageSize={GROUP_SIZE}
          total={results.length}
        />
      ) : null}
      <div className="space-y-3 rounded-xl border border-primary/20 bg-sky/25 p-4">
        <p aria-live="polite" className="text-xs font-bold text-primary">
          {t("books.aiBatch.loadedImages", {
            count: formatNumber(loaded.size),
            total: formatNumber(results.length),
          })}
        </p>
        <label className="flex cursor-pointer items-start gap-3 text-sm leading-relaxed font-semibold text-ink">
          <input
            checked={checked}
            className="mt-0.5 size-5 shrink-0 accent-primary"
            disabled={!allLoaded}
            onChange={(event) => setChecked(event.target.checked)}
            type="checkbox"
          />
          {t("books.aiBatch.confirmSafety")}
        </label>
        <Button
          className="w-full"
          disabled={!allLoaded || !checked}
          onClick={() => {
            if (checked && allLoaded) onConfirm();
          }}
          size="admin"
          type="button"
          variant="primary"
        >
          <ShieldCheck aria-hidden="true" className="size-5 shrink-0" />
          {t("books.aiBatch.approve", { count: formatNumber(results.length) })}
        </Button>
      </div>
    </div>
  );
}
