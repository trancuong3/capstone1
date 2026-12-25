import type {
  ReadingPageDTO,
  ReadingSessionPageProgressDTO,
} from "@/types/reading";

/** Reuse a page only after the server confirms this exact session, page and revision. */
export function getConfirmedPrefetchedPage(
  sessionId: string,
  selectedPageId: string,
  progress: ReadingSessionPageProgressDTO,
  prefetchedPage: ReadingPageDTO | null | undefined,
): ReadingPageDTO | null {
  const selected = progress.pages[progress.current_index];
  return prefetchedPage &&
    progress.session_id === sessionId &&
    selected?.page_id === selectedPageId &&
    progress.current_page_id === selectedPageId &&
    prefetchedPage.page_id === selectedPageId &&
    prefetchedPage.page_revision_id === selected.page_revision_id
    ? prefetchedPage
    : null;
}
