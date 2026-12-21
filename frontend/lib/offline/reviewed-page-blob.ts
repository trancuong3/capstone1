import { hasCurrentEdition } from "@/lib/offline/reviewed-edition";
import type { ReadingPageDTO } from "@/types/reading";

type LocalBook = {
  readonly parentAccountId: string;
  readonly childProfileId: string;
  readonly bookId: string;
  readonly edition: string;
};

// A blob URL received from JSON or copied into a different page is not a
// receipt. Only the page object built from a digest-checked local file may use it.
const originals = new WeakMap<
  ReadingPageDTO,
  LocalBook & {
    url: string;
    pageId: string;
    revision: string;
  }
>();

export function registerOfflineOriginal(page: ReadingPageDTO, book: LocalBook) {
  if (!page.image_url?.startsWith("blob:")) return;
  const { parentAccountId, childProfileId, bookId, edition } = book;
  originals.set(page, {
    parentAccountId,
    childProfileId,
    bookId,
    edition,
    url: page.image_url,
    pageId: page.page_id,
    revision: page.page_revision_id,
  });
}

export function isCurrentOfflineOriginal(
  page: ReadingPageDTO,
  owner?: string,
  child?: string,
  book?: string,
) {
  const proof = originals.get(page);
  return (
    !!proof &&
    proof.parentAccountId === owner &&
    proof.childProfileId === child &&
    proof.bookId === book &&
    proof.pageId === page.page_id &&
    proof.revision === page.page_revision_id &&
    proof.url === page.image_url &&
    hasCurrentEdition(owner, book, proof.edition)
  );
}

export function releaseOfflineOriginal(page: ReadingPageDTO) {
  const entry = originals.get(page);
  originals.delete(page);
  if (entry) URL.revokeObjectURL?.(entry.url);
}
