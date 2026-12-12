"use client";

import { Search, X } from "lucide-react";
import { useRef } from "react";

import { useTranslations } from "@/hooks/use-i18n";

export function TaskSearchField({
  value,
  onChange,
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const t = useTranslations("common");
  const inputRef = useRef<HTMLInputElement>(null);
  const label = t(
    "taskCenter.search",
    undefined,
    "Tìm tác vụ, tên sách hoặc số trang",
  );
  return (
    <div className="flex min-h-11 items-center gap-2.5 rounded-card border border-border bg-white ps-3 text-muted focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/15">
      <Search aria-hidden="true" className="size-4 shrink-0" />
      <input
        aria-label={label}
        autoComplete="off"
        className="h-11 min-w-0 flex-1 bg-transparent pe-2 text-[16px] text-ink outline-none placeholder:text-[14px] placeholder:text-muted sm:text-sm [&::-webkit-search-cancel-button]:hidden"
        maxLength={120}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (
            event.key === "Escape" &&
            value &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            event.stopPropagation();
            onChange("");
          }
        }}
        placeholder={label}
        ref={inputRef}
        spellCheck={false}
        type="search"
        value={value}
      />
      {value ? (
        <button
          aria-label={t("taskCenter.clearSearch", undefined, "Xóa từ khóa")}
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-control hover:text-primary focus-visible:outline-2 focus-visible:outline-primary"
          onClick={() => {
            onChange("");
            inputRef.current?.focus();
          }}
          type="button"
        >
          <X aria-hidden="true" className="size-4" />
        </button>
      ) : null}
    </div>
  );
}
