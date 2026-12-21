"use client";
import { useState, useCallback, useLayoutEffect, useRef } from "react";
import { ScanLine, ShieldCheck, X } from "lucide-react";
import { PaperReader } from "./paper-reader";
import { useTranslations } from "@/hooks/use-i18n";
import { useApiActorGeneration } from "@/hooks/use-api-actor-generation";
import { lockBodyScroll, unlockBodyScroll } from "@/components/common/modal";
import type { LocalOcrPageScanDTO } from "@/lib/api/page-match-service";
import { scanVerdict } from "@/lib/reading/scan-verdict";

type Props =
  | { sample: { file: File; label: string }; verified?: never }
  | { sample?: never; verified: { file: File; result: LocalOcrPageScanDTO } };

// The lab supplies bundled examples. Only an exactly matched, already reviewed
// scan may open the original photo. There is no local upload bypass.
export function PaperReaderTools({ sample, verified }: Props) {
  const actor = useApiActorGeneration();
  const t = useTranslations("reading");
  if (verified && scanVerdict(verified.result) !== "library") return null;
  const file = verified?.file ?? sample?.file;
  if (!file || !/^image\/(?:jpe?g|pjpeg|(?:x-)?png|webp)$/i.test(file.type))
    return null;
  return (
    <PaperView
      key={JSON.stringify([actor, verified?.result.scan_job_id])}
      file={file}
      local={!!sample}
      label={sample?.label ?? t("paper.open")}
    />
  );
}

function PaperView({
  file,
  label,
  local,
}: {
  file: File;
  label: string;
  local: boolean;
}) {
  const t = useTranslations("reading");
  const common = useTranslations("common");
  const modal = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState<File | null>(null);
  const open = selected === file;
  const close = useCallback(() => setSelected(null), []);
  useLayoutEffect(() => {
    if (!open) return;
    const dialog = modal.current!;
    const previous = document.activeElement;
    if (!dialog.open) dialog.showModal();
    lockBodyScroll();
    const hide = () => {
      if (document.hidden) close();
    };
    document.addEventListener("visibilitychange", hide);
    document.addEventListener("viread:android-background", close);
    document.addEventListener("freeze", close);
    window.addEventListener("pagehide", close);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      document.removeEventListener("viread:android-background", close);
      document.removeEventListener("freeze", close);
      window.removeEventListener("pagehide", close);
      dialog.close();
      unlockBodyScroll();
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus({ preventScroll: true });
    };
  }, [open, close]);

  return (
    <>
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-teal-200 bg-teal-50/70 p-3 text-teal-950">
        <div>
          <h2 className="flex items-center gap-1.5 text-lg font-extrabold">
            <ScanLine className="size-5" aria-hidden="true" />
            {t("paper.name")}
          </h2>
          <p className="text-sm">
            {t(local ? "paper.localHelp" : "paper.ready")}
          </p>
        </div>
        <button
          type="button"
          data-testid="paper-scan-open"
          className="min-h-12 rounded-2xl bg-teal-800 px-4 py-2 font-bold text-white hover:bg-teal-900 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
          onClick={() => setSelected(file)}
        >
          {label}
        </button>
      </section>
      {open ? (
        <dialog
          ref={modal}
          data-testid="paper-dialog"
          aria-label={t("paper.name")}
          onKeyDown={(e) => e.stopPropagation()}
          onCancel={(e) => {
            e.preventDefault();
            close();
          }}
          className="m-auto max-h-[98dvh] w-[min(97vw,50rem)] max-w-full overscroll-contain overflow-x-hidden overflow-y-auto rounded-3xl border border-border bg-cream text-ink shadow-xl backdrop:bg-ink/50"
        >
          <div className="sticky top-0 z-10 flex min-h-14 flex-wrap items-center justify-between gap-2 border-b border-border bg-white px-3 py-1 sm:px-5">
            <h2 className="flex min-w-0 flex-1 items-center gap-1.5 text-base font-extrabold sm:text-xl">
              <ScanLine
                aria-hidden="true"
                className="size-5 shrink-0 text-primary"
              />
              {t("paper.name")}
            </h2>
            <button
              className="inline-grid size-11 place-items-center rounded-xl hover:bg-sky focus-visible:outline-3 focus-visible:outline-primary"
              type="button"
              onClick={close}
              aria-label={common("actions.close")}
            >
              <X className="size-5" aria-hidden="true" />
            </button>
          </div>
          <PaperReader file={file} />
          <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-white px-4 py-2 text-sm font-semibold leading-5 text-muted">
            <span
              className="inline-flex min-w-0 flex-1 items-center gap-1.5"
              role="status"
            >
              <ShieldCheck className="size-4 shrink-0" aria-hidden="true" />
              {t(local ? "paper.localHelp" : "paper.sent")}
            </span>
          </footer>
        </dialog>
      ) : null}
    </>
  );
}
