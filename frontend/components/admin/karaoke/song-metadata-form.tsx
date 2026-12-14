"use client";
import { useEffect, useId, useRef, useState } from "react";
import { AdminSelect } from "@/components/admin/admin-ui";
import { useTranslations } from "@/hooks/use-i18n";
import type { KaraokeMetadata } from "@/types/karaoke";

export const adminCompactInputClass =
  "h-11 min-h-11 w-full min-w-0 rounded-control border border-border bg-white px-3 text-sm font-normal text-ink placeholder:text-muted/70 transition-colors focus-visible:border-primary focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:bg-surface-subtle disabled:text-muted";

export const adminCompactTextareaClass =
  "w-full min-w-0 rounded-control border border-border bg-white px-3 py-2.5 text-sm font-normal text-ink placeholder:text-muted/70 transition-colors focus-visible:border-primary focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:bg-surface-subtle disabled:text-muted";

export const adminCompactFileInputClass =
  "block w-full min-w-0 cursor-pointer rounded-control border border-dashed border-border bg-surface-subtle/60 px-3 py-2 text-sm font-normal text-muted transition-colors hover:border-primary/50 hover:bg-sky/20 file:me-3 file:cursor-pointer file:rounded-control file:border file:border-border file:bg-white file:px-3 file:py-1.5 file:text-xs file:font-bold file:text-ink hover:file:bg-sky/40 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-60";

export const karaokeInputClass = adminCompactInputClass;
export const karaokeTextareaClass = adminCompactTextareaClass;
export const karaokeFileInputClass = adminCompactFileInputClass;

/**
 * Biên tập tên, nguồn, phạm vi lớp và thông tin bài ở dạng đầy đủ hoặc gọn.
 * Khi có lỗi, mở phần liên quan và chuyển focus tới trường cần sửa.
 */
export function SongMetadataForm({
  value,
  onChange,
  variant = "full",
  errors,
}: {
  value: KaraokeMetadata;
  onChange: (next: KaraokeMetadata) => void;
  variant?: "full" | "compact";
  errors?: Partial<Record<keyof KaraokeMetadata, string>>;
}) {
  const id = useId();
  const t = useTranslations("admin");
  const [expanded, setExpanded] = useState(false);
  const fields = useRef<
    Partial<Record<keyof KaraokeMetadata, HTMLInputElement | null>>
  >({});
  // Tìm trường đầu tiên bị từ chối để mở phần thông tin bổ sung khi cần và đưa con trỏ tới
  // đúng chỗ phải sửa trước khi lưu bài.
  const firstError = (
    Object.keys(errors ?? {}) as (keyof KaraokeMetadata)[]
  ).find((key) => !!errors?.[key]);
  const additionalError = firstError && firstError !== "title";
  useEffect(() => {
    if (firstError) {
      (
        fields.current[firstError] ??
        document.getElementById(`${id}-${firstError}`)
      )?.focus();
    }
  }, [firstError, id, variant]);
  function textField(
    key: "title" | "author" | "source_note" | "usage_note",
    label: string,
    max: number,
  ) {
    return (
      <label className="grid gap-1.5 text-sm font-semibold text-ink" key={key}>
        {label}
        <input
          aria-label={label}
          ref={(node) => {
            fields.current[key] = node;
          }}
          className={adminCompactInputClass}
          maxLength={max}
          value={value[key]}
          aria-invalid={!!errors?.[key]}
          aria-describedby={errors?.[key] ? `${id}-${key}-error` : undefined}
          onChange={(e) =>
            onChange({ ...value, [key]: e.target.value.normalize("NFC") })
          }
        />
        {errors?.[key] && (
          <span
            className="text-xs font-normal text-danger"
            id={`${id}-${key}-error`}
          >
            {errors[key]}
          </span>
        )}
      </label>
    );
  }
  const additional = (
    <>
      {textField("author", t("karaoke.metadata.authorLabel"), 200)}
      {textField("source_note", t("karaoke.metadata.sourceLabel"), 1000)}
      {textField("usage_note", t("karaoke.metadata.usageLabel"), 1000)}
      {(
        [
          ["min_grade", t("karaoke.metadata.minGradeLabel")],
          ["max_grade", t("karaoke.metadata.maxGradeLabel")],
        ] as const
      ).map(([key, label]) => (
        <div className="grid gap-1.5" key={key}>
          <AdminSelect
            aria-describedby={errors?.[key] ? `${id}-${key}-error` : undefined}
            aria-invalid={!!errors?.[key]}
            aria-label={label}
            className="h-11 min-h-11"
            id={`${id}-${key}`}
            label={label}
            onChange={(nextValue) =>
              onChange({ ...value, [key]: Number(nextValue) })
            }
            options={[1, 2, 3, 4, 5].map((grade) => ({
              value: String(grade),
              label: t("karaoke.metadata.gradeOption", { grade }),
            }))}
            value={String(value[key])}
          />
          {errors?.[key] && (
            <span
              className="text-xs font-normal text-danger"
              id={`${id}-${key}-error`}
            >
              {errors[key]}
            </span>
          )}
        </div>
      ))}
    </>
  );
  return (
    <div className="grid gap-4 md:grid-cols-2">
      {textField("title", t("karaoke.metadata.titleLabel"), 200)}
      {variant === "compact" ? (
        <details
          className="md:col-span-2"
          open={expanded || !!additionalError}
          onToggle={(e) => setExpanded(e.currentTarget.open)}
        >
          <summary className="min-h-11 cursor-pointer py-2 text-sm font-bold text-primary-hover">
            {t("karaoke.metadata.moreInfoSummary")}
          </summary>
          <div className="grid gap-4 pt-3 md:grid-cols-2">{additional}</div>
        </details>
      ) : (
        additional
      )}
      <p className="text-xs text-muted md:col-span-2">
        {t("karaoke.metadata.publishRequirementsHint")}
      </p>
    </div>
  );
}
