"use client";

import { ExternalLink, Printer, QrCode, Scissors } from "lucide-react";
import { useMemo, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "@/components/common/button";
import { Modal } from "@/components/common/modal";
import { StatusMessage } from "@/components/common/status-message";
import { ViReadMark } from "@/components/common/viread-logo";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import {
  canonicalizeVireadOrigin,
  publicHttpsOrigin,
} from "@/lib/auth/hosting-origins.mjs";
import { qrBookPath } from "@/lib/books/qr-book-link";
import { renderQrCodeSvg } from "@/lib/books/qr-code-svg";
import type { BookDetailDTO, BookPagePreviewDTO } from "@/types/book";

import styles from "./printable-book-qr.module.css";

interface PrintableBookQrProps {
  readonly book: BookDetailDTO;
  readonly startPageId: string | null;
  readonly pages: readonly BookPagePreviewDTO[];
}

function bookLink(bookId: string, pageId: string | null) {
  let origin = window.location.origin;
  const configured = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (configured) {
    try {
      origin = publicHttpsOrigin("NEXT_PUBLIC_SITE_URL", configured);
    } catch {
      // Only use a validated, public site override. Local builds can still preview.
    }
  }
  return new URL(qrBookPath(bookId, pageId), canonicalizeVireadOrigin(origin));
}

export function PrintableBookQr({
  open,
  onOpenChange,
  ...props
}: PrintableBookQrProps & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("books");
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0 flex-1 basis-52">
        <h2 className="flex items-center gap-2 text-sm font-extrabold text-ink sm:text-base">
          <QrCode aria-hidden="true" className="size-4 shrink-0 text-primary" />
          {t("qrCard.eyebrow")}
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-muted sm:text-sm">
          {t(
            props.pages.length
              ? "qrCard.description"
              : "qrCard.bookOnlyInstruction",
          )}
        </p>
      </div>
      <Button
        aria-haspopup="dialog"
        className="min-h-11 w-full"
        data-testid="open-printable-qr-card-btn"
        onClick={() => onOpenChange(true)}
        size="compact"
        type="button"
        variant="secondary"
      >
        <Printer aria-hidden="true" className="size-4" />
        {t("qrCard.openButton")}
      </Button>
      {open ? (
        <QrDialog
          {...props}
          key={props.book.id}
          onClose={() => onOpenChange(false)}
        />
      ) : null}
    </div>
  );
}

function QrDialog({
  book,
  startPageId,
  pages,
  onClose,
}: PrintableBookQrProps & { onClose: () => void }) {
  const t = useTranslations("books");
  const { formatNumber } = useI18n();
  const [includePage, setIncludePage] = useState(Boolean(startPageId));
  const [chosenId, setChosenId] = useState(startPageId);
  const [printFailed, setPrintFailed] = useState(false);
  const chosen = pages.find((page) => page.page_id === chosenId) ?? pages[0];
  const pageId = includePage && chosen ? chosen.page_id : null;
  const pageLabel = chosen
    ? t("detail.pageNumberOption", { page: formatNumber(chosen.page_number) })
    : t("qrCard.wholeBook");
  const card = useMemo(() => {
    try {
      const url = bookLink(book.id, pageId);
      const svg = renderQrCodeSvg(url.href, {
        size: 228,
        margin: 4,
        darkColor: "#000000",
        title: book.title,
      });
      return { url, svg };
    } catch {
      return null;
    }
  }, [book.id, book.title, pageId]);

  function printCard() {
    if (!card) return;
    try {
      setPrintFailed(false);
      window.print();
    } catch {
      setPrintFailed(true);
    }
  }

  return createPortal(
    <div className={styles.portal} data-testid="printable-qr-card-modal">
      <Modal
        isOpen
        onClose={onClose}
        title={t("qrCard.modalTitle")}
        tone="paper"
        footer={
          <div className="flex flex-wrap items-center justify-between gap-2">
            {printFailed ? (
              <div className="w-full">
                <StatusMessage tone="error">
                  {t("qrCard.printError")}
                </StatusMessage>
              </div>
            ) : null}
            {card ? (
              <a
                className="inline-flex min-h-11 items-center gap-1.5 text-sm font-bold text-primary underline-offset-4 hover:underline"
                href={card.url.href}
                rel="noopener noreferrer"
                target="_blank"
              >
                <ExternalLink className="size-4" aria-hidden="true" />
                {t("qrCard.testLink")}
              </a>
            ) : null}
            <Button
              className="min-h-11"
              data-testid="print-qr-card-btn"
              disabled={!card}
              fullWidth={false}
              onClick={printCard}
              size="compact"
              type="button"
            >
              <Printer aria-hidden="true" className="size-4" />
              {t("qrCard.printButton")}
            </Button>
          </div>
        }
      >
        {chosen ? (
          <fieldset className="mb-4">
            <legend className="mb-2 text-sm font-extrabold text-ink">
              {t("qrCard.destination")}
            </legend>
            <div className="flex flex-wrap gap-2">
              {[false, true].map((isPage) => (
                <div
                  className="flex min-h-11 flex-1 basis-32 items-center rounded-control border border-border text-sm font-bold text-ink has-checked:border-primary has-checked:bg-sky"
                  key={String(isPage)}
                >
                  <label className="flex min-h-11 flex-1 cursor-pointer items-center gap-2 px-3">
                    <input
                      checked={includePage === isPage}
                      className="size-4 shrink-0 accent-primary"
                      name="qr-destination"
                      onChange={() => setIncludePage(isPage)}
                      type="radio"
                    />
                    {isPage && includePage && pages.length > 1 ? (
                      <span className="sr-only">{pageLabel}</span>
                    ) : isPage ? (
                      pageLabel
                    ) : (
                      t("qrCard.wholeBook")
                    )}
                  </label>
                  {isPage && includePage && pages.length > 1 ? (
                    <select
                      aria-label={t("detail.startPageLabel")}
                      className="me-2 min-h-11 w-full min-w-0 cursor-pointer bg-transparent font-bold"
                      onChange={(event) => setChosenId(event.target.value)}
                      value={chosen.page_id}
                    >
                      {pages.map((page) => (
                        <option key={page.page_id} value={page.page_id}>
                          {t("detail.pageNumberOption", {
                            page: formatNumber(page.page_number),
                          })}
                        </option>
                      ))}
                    </select>
                  ) : null}
                </div>
              ))}
            </div>
          </fieldset>
        ) : null}

        {card ? (
          <>
            {/^(?:localhost|127\.[\d.]+|0\.0\.0\.0|\[::1\])$/.test(
              card.url.hostname,
            ) ? (
              <p
                className="mb-3 rounded-control bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900"
                role="status"
              >
                {t("qrCard.localWarning")}
              </p>
            ) : null}
            <article
              className={styles.ticket}
              data-testid="printable-qr-ticket"
            >
              <header>
                <ViReadMark className="size-8" />
                <strong>ViRead</strong>
                <span>{t("qrCard.eyebrow")}</span>
              </header>
              <div className={styles.content}>
                <div className={styles.caption}>
                  <h3 dir="auto">{book.title}</h3>
                  <p className={styles.destination}>
                    {pageId
                      ? `${t("detail.startPageLabel")} · ${pageLabel}`
                      : t("qrCard.wholeBook")}
                  </p>
                  <p>
                    {pages.length
                      ? t("qrCard.scanInstruction", {
                          action: t("detail.prepareButton"),
                        })
                      : t("qrCard.bookOnlyInstruction")}
                  </p>
                </div>
                <div
                  className={styles.code}
                  data-testid="printable-qr-svg-container"
                  dangerouslySetInnerHTML={{ __html: card.svg }}
                />
              </div>
              <footer>
                {book.visibility_scope === "PARENT_PRIVATE" ? (
                  <p className="mb-1">{t("detail.privateFamilyNote")}</p>
                ) : null}
                <bdi dir="ltr">{card.url.host}</bdi>
              </footer>
            </article>
            <p className="mt-3 flex items-start gap-2 text-sm leading-relaxed text-muted">
              <Scissors aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              {t("qrCard.printHelp")}
            </p>
          </>
        ) : (
          <StatusMessage tone="error">
            {t("qrCard.generationError")}
          </StatusMessage>
        )}
      </Modal>
    </div>,
    document.body,
  );
}
