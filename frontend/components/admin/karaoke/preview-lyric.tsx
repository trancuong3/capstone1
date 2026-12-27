"use client";

import { Pencil, Play } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/common/button";
import { Modal } from "@/components/common/modal";
import { useTranslations } from "@/hooks/use-i18n";
import { canonicalLyricText } from "@/lib/karaoke/syllable-timing";
import type { KaraokeLine } from "@/types/karaoke";
import { karaokeTextareaClass } from "./song-metadata-form";

/** Edit the line that was heard, even if the media emits one last time update on pause. */
export function PreviewLyric({
  line,
  index,
  disabled,
  onPause,
  onReplay,
}: {
  line: KaraokeLine;
  index: number;
  disabled: boolean;
  onPause: () => void;
  onReplay: (original: KaraokeLine, text: string) => void;
}) {
  const t = useTranslations("admin");
  const [edit, setEdit] = useState<{
    original: KaraokeLine;
    number: number;
    text: string;
  } | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const open = Boolean(edit);
  useEffect(() => {
    if (open) field.current?.focus();
  }, [open]);
  const text = canonicalLyricText(edit?.text ?? "");
  const title = t("karaoke.simpleUpload.quickEditLineAria", {
    number: edit?.number ?? index + 1,
  });
  return (
    <>
      <button
        type="button"
        aria-label={t("karaoke.simpleUpload.editPlayingLine", {
          line: line.text,
        })}
        disabled={disabled}
        className="inline-flex min-h-11 min-w-0 max-w-full cursor-pointer items-center justify-center gap-2 rounded-control px-1 font-extrabold text-primary-hover hover:bg-white focus-visible:outline-3 focus-visible:outline-primary disabled:cursor-default"
        onClick={() => {
          onPause();
          setEdit({ original: line, number: index + 1, text: line.text });
        }}
      >
        <span
          lang="vi"
          dir="ltr"
          className="viread-learning-content min-w-0 text-xl leading-snug [overflow-wrap:anywhere]"
        >
          {line.text}
        </span>
        <Pencil className="size-4 shrink-0" aria-hidden />
      </button>
      <Modal
        isOpen={open}
        maxWidth="sm"
        title={title}
        onClose={() => setEdit(null)}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="quiet"
              fullWidth={false}
              onClick={() => setEdit(null)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              fullWidth={false}
              disabled={!text || disabled || text.split(" ").length > 150}
              onClick={() => {
                if (!edit || !text || disabled) return;
                setEdit(null);
                onReplay(edit.original, text);
              }}
            >
              <Play className="size-4 shrink-0" aria-hidden />
              {t("karaoke.simpleUpload.applyAndListen")}
            </Button>
          </div>
        }
      >
        <textarea
          aria-label={title}
          className={`${karaokeTextareaClass} viread-learning-content`}
          dir="ltr"
          lang="vi"
          ref={field}
          maxLength={300}
          rows={3}
          value={edit?.text ?? ""}
          onChange={(event) => {
            const value = event.currentTarget.value;
            setEdit((current) => current && { ...current, text: value });
          }}
        />
      </Modal>
    </>
  );
}
