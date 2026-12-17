import { z } from "zod";

import { apiQuery, requestApi } from "@/lib/api/api-client";
import { getApiActorGeneration } from "@/lib/api/read-cache";
import { isServiceError } from "@/lib/api/service-error";
import {
  getStoredOfflineReadingPack,
  offlineReadingPackResponseSchema,
  type OfflineReadingPackDTO,
} from "@/lib/offline/offline-reading-pack";
import type { BookDetailDTO, BookPagePreviewDTO } from "@/types/book";
import type { ReadingPageDTO } from "@/types/reading";

export type QuietPageReference = Pick<
  BookPagePreviewDTO,
  "page_id" | "page_number" | "current_verified_revision_id"
>;

export interface QuietReadingSelection {
  readonly book: Pick<BookDetailDTO, "id" | "title" | "visibility_scope">;
  readonly range: readonly QuietPageReference[];
  readonly ownerId: string | null;
  readonly actorGeneration: number;
}

// Phạm vi đọc phải liền mạch để dữ liệu trang ghi
// vào phiên phản ánh đúng đoạn phụ huynh đã chọn.
export function verifiedReadingRange(
  pages: readonly BookPagePreviewDTO[],
  start: BookPagePreviewDTO | null,
  end: BookPagePreviewDTO | null,
): readonly QuietPageReference[] {
  if (!start || !end || end.page_number < start.page_number) return [];
  const range = pages.filter(
    (page) =>
      page.page_number >= start.page_number &&
      page.page_number <= end.page_number,
  );
  if (
    range[0]?.page_id !== start.page_id ||
    range.at(-1)?.page_id !== end.page_id ||
    range.length !== end.page_number - start.page_number + 1 ||
    new Set(range.map((page) => page.page_id)).size !== range.length ||
    range.some(
      (page, index) =>
        page.page_number !== start.page_number + index ||
        page.lifecycle_status !== "ACTIVE" ||
        !page.current_verified_revision_id,
    )
  ) {
    return [];
  }
  return range.map(
    ({ page_id, page_number, current_verified_revision_id }) => ({
      page_id,
      page_number,
      current_verified_revision_id,
    }),
  );
}

const MAX_PACK_PAGES = 120;
const MAX_PAGE_WORDS = 4096;

// Older deployments send the complete pack. Keep only verified, in-range text
// in this open reader. Never retain signed media URLs, audio or duet metadata.
function visiblePages(
  pack: OfflineReadingPackDTO,
  selection: QuietReadingSelection,
  requested: QuietPageReference,
): ReadonlyMap<string, ReadingPageDTO> {
  if (
    pack.book.book_id !== selection.book.id ||
    pack.book.visibility_scope !==
      (selection.book.visibility_scope ?? "CATALOG") ||
    pack.pages.length > MAX_PACK_PAGES
  )
    throw new Error("Unexpected reading pack");

  const allowed = new Map(selection.range.map((page) => [page.page_id, page]));
  const pages = new Map<string, ReadingPageDTO>();
  for (const page of pack.pages) {
    const expected = allowed.get(page.page_id);
    if (!expected) continue;
    if (
      expected.page_number !== page.page_number ||
      expected.current_verified_revision_id !== page.page_revision_id ||
      !page.words.length ||
      page.words.length > MAX_PAGE_WORDS ||
      page.words.some((word) => !word.text.trim()) ||
      new Set(page.words.map((word) => word.word_id)).size !== page.words.length
    )
      continue;
    if (pages.has(page.page_id)) throw new Error("Ambiguous page");
    pages.set(page.page_id, {
      page_id: page.page_id,
      page_revision_id: page.page_revision_id,
      page_number: page.page_number,
      confidence: null,
      width: page.width,
      height: page.height,
      text: page.text,
      words: page.words,
      paragraph_start_line_indices: page.paragraph_start_line_indices,
      indented_line_indices: page.indented_line_indices,
    });
  }
  if (!pages.has(requested.page_id))
    throw new Error("Verified page unavailable");
  return pages;
}

const quietStartSchema = z.object({
  pack: offlineReadingPackResponseSchema,
  page_refs: z
    .array(
      z.object({
        page_id: z.guid(),
        page_number: z.number().int().positive(),
        current_verified_revision_id: z.guid(),
      }),
    )
    .min(1),
});

function ensureActiveReader(signal: AbortSignal, actorGeneration: number) {
  signal.throwIfAborted();
  if (getApiActorGeneration() !== actorGeneration)
    throw new DOMException("Account changed", "AbortError");
}

/** Only an explicit cover tap can choose an initial page without a revision.
 * All other navigation stays pinned to the exact revisions returned here. */
export async function loadQuietBookStart(
  context: Omit<QuietReadingSelection, "range">,
  signal: AbortSignal,
  tryConnection = false,
) {
  ensureActiveReader(signal, context.actorGeneration);
  // The shelf has no pinned page revisions. A previously saved copy cannot
  // establish whether the current book is still available to this reader.
  if (!context.ownerId || (!tryConnection && navigator.onLine === false))
    throw new Error("Cannot verify the current edition");
  const { pack, page_refs: range } = await requestApi(
    `/reading/books/${encodeURIComponent(context.book.id)}/quiet-start`,
    quietStartSchema,
    signal,
    { method: "GET", bypassCache: true, timeoutMs: 12_000, maxRetries: 0 },
  );
  ensureActiveReader(signal, context.actorGeneration);
  if (
    pack.pages.length !== 1 ||
    !range.length ||
    new Set(range.map((ref) => ref.page_id)).size !== range.length ||
    range.some((ref, index) => ref.page_number !== range[0].page_number + index)
  )
    throw new Error("Unexpected first page or broken page range");
  return {
    range,
    initialPages: visiblePages(pack, { ...context, range }, range[0]),
  };
}

export async function loadQuietReadingPages(
  selection: QuietReadingSelection,
  pageIndex: number,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, ReadingPageDTO>> {
  const { book, range, ownerId, actorGeneration } = selection;
  const requested = range[pageIndex];
  if (!requested) throw new Error("Page outside the selected range");
  const ensureActive = () => ensureActiveReader(signal, actorGeneration);
  async function fromDevice() {
    if (!ownerId) throw new Error("No authenticated offline owner");
    const stored = await getStoredOfflineReadingPack(ownerId, book.id);
    ensureActive();
    if (stored?.userId !== ownerId || stored.bookId !== book.id) {
      throw new Error("No matching offline copy");
    }
    return visiblePages(
      offlineReadingPackResponseSchema.parse(stored.pack),
      selection,
      requested,
    );
  }
  ensureActive();
  if (navigator.onLine === false) return fromDevice();
  try {
    const query = apiQuery({
      text_only: "true",
      page_id: requested.page_id,
      page_revision_id: requested.current_verified_revision_id,
    });
    const pack = await requestApi(
      `/reading/books/${encodeURIComponent(book.id)}/offline-pack${query}`,
      offlineReadingPackResponseSchema,
      signal,
      { method: "GET", bypassCache: true, timeoutMs: 12_000, maxRetries: 0 },
    );
    ensureActive();
    return visiblePages(pack, selection, requested);
  } catch (error) {
    ensureActive();
    // Never mask an authorization failure, revoked access or changed revision.
    if (
      isServiceError(error) &&
      error.status === 0 &&
      error.code === "NETWORK_ERROR"
    ) {
      return fromDevice();
    }
    throw error;
  }
}

type NetworkHints = { saveData?: boolean; effectiveType?: string };

/** One short-lived text request, scoped to the open selection. Opening a book
 * never triggers it. The reader must reach or listen to the last phrase, or request word help on a one-phrase page. */
export function createQuietPageReader(selection: QuietReadingSelection) {
  let next: {
    index: number;
    controller: AbortController;
    pages: ReturnType<typeof loadQuietReadingPages>;
    expiry: number;
  } | null = null;

  function clear() {
    if (!next) return;
    window.clearTimeout(next.expiry);
    next.controller.abort();
    next = null;
  }

  function prepareAfter(index: number) {
    const { book, range, actorGeneration, ownerId } = selection;
    const connection = (navigator as Navigator & { connection?: NetworkHints })
      .connection;
    if (
      book.visibility_scope !== "CATALOG" ||
      !ownerId ||
      !Number.isInteger(index) ||
      !range[index] ||
      !range[index + 1]?.current_verified_revision_id ||
      document.hidden ||
      navigator.onLine === false ||
      connection?.saveData ||
      ["slow-2g", "2g", "3g"].includes(connection?.effectiveType ?? "") ||
      getApiActorGeneration() !== actorGeneration
    )
      return;
    if (next?.index === index + 1) return;
    clear();
    const controller = new AbortController();
    const pages = loadQuietReadingPages(
      selection,
      index + 1,
      controller.signal,
    );
    next = {
      index: index + 1,
      controller,
      pages,
      expiry: window.setTimeout(clear, 30_000),
    };
    // A speculative failure must not interrupt reading the current page.
    // A joined request still rejects, including on a 403 or changed revision.
    void pages.catch(() => {
      if (next?.controller === controller) clear();
    });
  }

  async function read(index: number, signal: AbortSignal) {
    signal.throwIfAborted();
    if (
      next?.index !== index ||
      getApiActorGeneration() !== selection.actorGeneration
    ) {
      clear();
      return loadQuietReadingPages(selection, index, signal);
    }
    const prepared = next;
    next = null;
    window.clearTimeout(prepared.expiry);
    const abort = () => prepared.controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    try {
      const pages = await prepared.pages;
      signal.throwIfAborted();
      if (getApiActorGeneration() !== selection.actorGeneration) {
        throw new DOMException("Account changed", "AbortError");
      }
      return pages;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  return { clear, prepareAfter, read };
}
