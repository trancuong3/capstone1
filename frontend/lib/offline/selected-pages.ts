export interface OfflinePageRange {
  readonly startPageId?: string | null;
  readonly endPageId?: string | null;
}

/** A stale or partial download must not silently start a different page. */
export function selectOfflinePages<
  T extends { page_id: string; page_number: number },
>(
  pages: readonly T[],
  { startPageId, endPageId }: OfflinePageRange,
): readonly T[] {
  if (!startPageId && !endPageId) return pages;
  const ordered = [...pages].sort((a, b) => a.page_number - b.page_number);
  const start = startPageId
    ? ordered.findIndex((page) => page.page_id === startPageId)
    : 0;
  const end = endPageId
    ? ordered.findIndex((page) => page.page_id === endPageId)
    : ordered.length - 1;
  if (start < 0 || end < start) return [];
  const selected = ordered.slice(start, end + 1);
  return selected.every(
    (page, index) => page.page_number === selected[0].page_number + index,
  )
    ? selected
    : [];
}
