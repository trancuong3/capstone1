"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "@/hooks/use-i18n";
import type { LocalOcrPageScanDTO } from "@/lib/api/page-match-service";
import { paperDimensions } from "@/lib/reading/paper-dimensions";
import {
  accentChoices,
  replaceAccent,
  type AccentChoice,
} from "@/lib/reading/scan-accent-review";

interface Props {
  file: File;
  words: LocalOcrPageScanDTO["words"];
  text: string;
  onChange: (text: string) => void;
}

function LetterDetail({
  file,
  choice,
  onKeep,
  onUse,
}: {
  file: File;
  choice: AccentChoice;
  onKeep: () => void;
  onUse: () => void;
}) {
  const { t } = useI18n();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const el = canvas.current!;
    if (
      document.hidden ||
      typeof createImageBitmap !== "function" ||
      !file.size ||
      file.size > 12 * 1024 * 1024
    )
      return;
    let cancelled = false;
    const clear = () => {
      cancelled = true;
      el.width = el.height = 0;
      setReady(false);
    };
    const hide = () => {
      if (document.hidden) clear();
    };
    document.addEventListener("visibilitychange", hide);
    document.addEventListener("viread:android-background", clear);
    window.addEventListener("pagehide", clear);
    async function draw() {
      const size = paperDimensions(
        await file.slice(0, 512 * 1024).arrayBuffer(),
      );
      if (!size || cancelled || Math.max(size.width, size.height) > 4096)
        return;
      const bitmap = await createImageBitmap(file, {
        imageOrientation: "from-image",
      });
      try {
        if (cancelled || document.hidden) return;
        const [x, y, w, h] = choice.bbox;
        const left = Math.max(0, x - w * 0.22);
        const top = Math.max(0, y - h * 0.28);
        const width = (Math.min(1, x + w * 1.22) - left) * bitmap.width;
        const height = (Math.min(1, y + h * 1.28) - top) * bitmap.height;
        if (width < 7 || height < 7 || width > height * 10) return;
        const scale = Math.min(4, 144 / height, 480 / width);
        el.width = Math.max(1, Math.round(width * scale));
        el.height = Math.max(1, Math.round(height * scale));
        const ctx = el.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(
          bitmap,
          left * bitmap.width,
          top * bitmap.height,
          width,
          height,
          0,
          0,
          el.width,
          el.height,
        );
        setReady(true);
      } finally {
        bitmap.close();
      }
    }
    // The editor is still fully usable if a crop cannot be decoded.
    void draw().catch(() => {});
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", hide);
      document.removeEventListener("viread:android-background", clear);
      window.removeEventListener("pagehide", clear);
      el.width = el.height = 0;
    };
  }, [file, choice]);
  return (
    <div
      hidden={!ready}
      className="rounded-2xl border border-teal-200 bg-teal-50 p-3 text-teal-950"
      data-testid="scan-accent-review"
    >
      <p className="text-sm font-bold">{t("scanInstant.compareAccent")}</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <canvas
          ref={canvas}
          role="img"
          aria-label={t("scanInstant.printedWord")}
          className="max-h-20 max-w-full rounded-lg bg-white object-contain"
        />
        <div className="flex flex-1 flex-wrap gap-2" dir="ltr">
          <button
            type="button"
            onClick={onKeep}
            className="min-h-12 flex-1 rounded-xl border border-teal-700 bg-white px-2 py-1 text-sm font-semibold focus-visible:outline-3 focus-visible:outline-primary"
          >
            {t("scanInstant.keepAccent")}{" "}
            <strong className="block break-all text-xl" lang="vi">
              {choice.current}
            </strong>
          </button>
          <button
            type="button"
            onClick={onUse}
            className="min-h-12 flex-1 rounded-xl border border-teal-700 bg-white px-2 py-1 text-sm font-semibold focus-visible:outline-3 focus-visible:outline-primary"
          >
            {t("scanInstant.changeAccent")}{" "}
            <strong className="block break-all text-xl" lang="vi">
              {choice.alternative}
            </strong>
          </button>
        </div>
      </div>
    </div>
  );
}

/** Parent-initiated quick edit only. Neither spelling counts as verified. */
export function ScanAccentReview({ file, text, words, onChange }: Props) {
  const [next, setNext] = useState(0);
  const choice = useMemo(
    () => accentChoices(words, text).find((c) => c.index >= next),
    [next, text, words],
  );
  if (!choice) return null;
  return (
    <LetterDetail
      key={choice.index}
      file={file}
      choice={choice}
      onKeep={() => setNext(choice.index + 1)}
      onUse={() => {
        onChange(replaceAccent(text, choice));
        setNext(choice.index + 1);
      }}
    />
  );
}
