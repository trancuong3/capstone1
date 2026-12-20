"use client";

import { useSyncExternalStore } from "react";
import { Glasses, X } from "lucide-react";
import { useTranslations } from "@/hooks/use-i18n";
import {
  watchComfortNotes,
  getComfortNote,
  dismissComfortNote,
  type ReaderScope,
} from "@/lib/reading/comfort-note";

export function ReadingComfortNote(props: ReaderScope) {
  const t = useTranslations("reading");
  const common = useTranslations("common");
  const reason = useSyncExternalStore(
    watchComfortNotes,
    () => getComfortNote(props),
    () => null,
  );
  if (!reason) return null;
  return (
    <aside
      aria-label={t("comfort.parent")}
      className="mb-4 rounded-2xl border border-teal-200 bg-teal-50 p-3 text-teal-950 sm:p-4"
    >
      <div className="flex items-center gap-2">
        <Glasses aria-hidden="true" className="size-6 shrink-0" />
        <h2 className="min-w-0 flex-1 font-bold [overflow-wrap:anywhere]">
          {t("comfort.parent")}
        </h2>
        <button
          type="button"
          aria-label={common("actions.close")}
          onClick={() => dismissComfortNote(props)}
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-2xl hover:bg-white focus-visible:outline-3 focus-visible:outline-teal-800"
        >
          <X aria-hidden="true" className="size-5" />
        </button>
      </div>
      <p className="mt-1 max-w-prose text-sm leading-relaxed [overflow-wrap:anywhere]">
        {t(reason === "near" ? "comfort.parentNear" : "comfort.parentNarrow")}{" "}
        {t("comfort.parentHelp")}
      </p>
    </aside>
  );
}
