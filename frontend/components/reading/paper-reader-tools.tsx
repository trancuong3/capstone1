"use client";

import {
  useState,
  useRef,
  useLayoutEffect,
  useCallback,
  type ChangeEvent,
} from "react";
import { PaperReader } from "./paper-reader";
import {
  preparePaperLines,
  type PaperPreparation,
} from "@/lib/reading/paper-photo";
import {
  Camera,
  Image as Picture,
  ScanLine,
  ShieldCheck,
  X,
} from "lucide-react";
import { useTranslations } from "@/hooks/use-i18n";
import { useApiActorGeneration } from "@/hooks/use-api-actor-generation";
import { lockBodyScroll, unlockBodyScroll } from "@/components/common/modal";
import { cn } from "@/lib/utils/cn";

const pick =
  "inline-flex min-h-12 items-center justify-center gap-1 rounded-2xl px-1.5 py-2 text-sm font-bold sm:gap-2 sm:px-3 sm:text-base focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary";
type Props = {
  file?: File | null;
  complete?: boolean;
  waiting?: boolean;
  sample?: { file: File; label: string };
};

export function PaperReaderTools(props: Props) {
  const actor = useApiActorGeneration();
  const file = props.file;
  // The existing OCR tool also accepts documents and multipage formats.
  if (
    file &&
    !(
      /^image\/(?:jpe?g|pjpeg|(?:x-)?png|webp)$/i.test(file.type) ||
      ((!file.type || file.type === "application/octet-stream") &&
        /\.(?:jpe?g|png|webp)$/i.test(file.name))
    )
  )
    return null;
  return <ScopedPaperTools key={actor} {...props} />;
}

function ScopedPaperTools({ file, complete, waiting, sample }: Props) {
  const t = useTranslations("reading");
  const common = useTranslations("common");
  const [selected, setSelected] = useState<{
    image: File;
    scan: boolean;
  } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const modal = useRef<HTMLDialogElement>(null);
  const hasFile = Boolean(file);
  const preparation = useRef<PaperPreparation | null>(null);
  const release = useCallback(() => {
    preparation.current?.discard();
    preparation.current = null;
  }, []);
  const takeWorker = useCallback(() => preparation.current?.take(), []);
  useLayoutEffect(() => {
    const hidden = () => {
      if (document.hidden) release();
    };
    const pickers = [input.current, camera.current];
    for (const picker of pickers) picker?.addEventListener("cancel", release);
    document.addEventListener("visibilitychange", hidden);
    document.addEventListener("viread:android-background", release);
    document.addEventListener("freeze", release);
    window.addEventListener("pagehide", release);
    return () => {
      release();
      for (const picker of pickers)
        picker?.removeEventListener("cancel", release);
      document.removeEventListener("visibilitychange", hidden);
      document.removeEventListener("viread:android-background", release);
      document.removeEventListener("freeze", release);
      window.removeEventListener("pagehide", release);
    };
  }, [release, hasFile]);
  const close = useCallback(() => {
    release();
    setSelected(null);
  }, [release]);
  if (selected?.scan && selected.image !== file) setSelected(null);
  const photo =
    selected && (!selected.scan || selected.image === file) ? selected : null;
  const open = Boolean(photo);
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

  function pickLocal(ref: typeof input) {
    release();
    preparation.current = preparePaperLines();
    ref.current?.click();
  }
  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const image = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (image) setSelected({ image, scan: false });
    else release();
  };
  return (
    <>
      <section
        aria-label={t("paper.name")}
        className="rounded-card border border-teal-200 bg-teal-50/70 p-3 text-teal-950 sm:p-4"
      >
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <ScanLine className="size-5 shrink-0" aria-hidden="true" />
              <h2 className="text-lg font-extrabold">
                {file
                  ? t(waiting ? "paper.pending" : "paper.fromScan")
                  : t("paper.name")}
              </h2>
              {!file ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-1 text-xs font-bold">
                  <ShieldCheck aria-hidden="true" className="size-4" />
                  {t("paper.local")}
                </span>
              ) : null}
            </div>
            <p className="mt-1 text-sm leading-relaxed">
              {t(file ? "paper.sent" : "paper.localHelp")}
            </p>
          </div>
          {file ? (
            <button
              data-testid="paper-scan-open"
              className={cn(
                pick,
                "shrink-0 bg-teal-800 text-white hover:bg-teal-900",
              )}
              type="button"
              onClick={() => setSelected({ image: file, scan: true })}
            >
              <ScanLine className="size-5 shrink-0" aria-hidden="true" />
              {t("paper.open")}
            </button>
          ) : (
            <div className="flex min-w-0 flex-wrap gap-2 sm:shrink-0">
              {sample ? (
                <button
                  type="button"
                  className={cn(
                    pick,
                    "w-full bg-teal-800 text-white hover:bg-teal-900",
                  )}
                  onClick={() =>
                    setSelected({ image: sample.file, scan: false })
                  }
                >
                  {sample.label}
                </button>
              ) : null}
              <button
                type="button"
                className={cn(
                  pick,
                  "min-w-0 flex-1 border border-teal-300 bg-white hover:bg-teal-100 sm:flex-none",
                )}
                onClick={() => pickLocal(input)}
              >
                <Picture className="size-5 shrink-0" aria-hidden="true" />
                {t("paper.choose")}
              </button>
              <button
                type="button"
                className={cn(
                  pick,
                  "min-w-0 flex-1 bg-teal-800 text-white hover:bg-teal-900 sm:flex-none",
                )}
                onClick={() => pickLocal(camera)}
              >
                <Camera className="size-5 shrink-0" aria-hidden="true" />
                {t("paper.capture")}
              </button>
              <input
                hidden
                type="file"
                ref={input}
                data-testid="paper-local-photo"
                accept="image/jpeg,image/png,image/webp"
                onChange={choose}
              />
              <input
                hidden
                type="file"
                ref={camera}
                data-testid="paper-local-camera"
                capture="environment"
                accept="image/jpeg,image/png,image/webp"
                onChange={choose}
              />
            </div>
          )}
        </div>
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
          {photo ? (
            <PaperReader file={photo.image} takeWorker={takeWorker} />
          ) : null}
          <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-white px-4 py-2 text-sm font-semibold leading-5 text-muted">
            <span
              className="inline-flex min-w-0 flex-1 items-center gap-1.5"
              role="status"
            >
              {photo?.scan ? null : (
                <ShieldCheck className="size-4 shrink-0" aria-hidden="true" />
              )}
              {t(
                photo?.scan
                  ? complete
                    ? "paper.ready"
                    : "paper.sent"
                  : "paper.localHelp",
              )}
            </span>
            {photo?.scan && complete ? (
              <button
                type="button"
                onClick={close}
                className={cn(pick, "bg-primary text-white")}
              >
                {t("paper.return")}
              </button>
            ) : null}
          </footer>
        </dialog>
      ) : null}
    </>
  );
}
