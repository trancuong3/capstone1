// A page URL is a locator. Only a response from the configured API can
// provide the bytes, after checking the actor and current revision again.
const id = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const pageImage = new RegExp(
  `/books/catalog/(${id})/pages/(${id})/image$`,
  "i",
);
const revision = new RegExp(`^\\?revision_id=(${id})$`, "i");
const identifier = new RegExp(`^${id}$`, "i");
export function isReviewedImageType(value: unknown) {
  return (
    value === "image/png" || value === "image/jpeg" || value === "image/webp"
  );
}
const studioLocator = new RegExp(`^/studio/assets/(${id})/media$`, "i");
const catalogArtwork = new RegExp(
  `^/books/catalog/(${id})/artwork/(${id})(?:\\?page_id=(${id})&revision_id=(${id}))?$`,
  "i",
);

/** A Studio preview can belong to another book or a previous edition. In the
 * library its ID may only be resolved against the current reading context. */
export function reviewedArtworkPath(
  book: string,
  locator?: string | null,
  page?: { readonly page_id: string; readonly page_revision_id: string },
) {
  const asset = locator && studioLocator.exec(locator);
  if (!asset || !identifier.test(book)) return null;
  const base = `/books/catalog/${book}/artwork/${asset[1]}`;
  if (!page) return base;
  if (!identifier.test(page.page_id) || !identifier.test(page.page_revision_id))
    return null;
  return `${base}?page_id=${page.page_id}&revision_id=${page.page_revision_id}`;
}

export function reviewedArtwork(url: string) {
  const found = catalogArtwork.exec(url);
  return found ? { revision: found[4] ?? null } : null;
}

// These two routes already renew once and verify the returned edition
// inside the API client. A final refusal must reach the reader immediately.
export function reviewedBookMedia(url: string) {
  return reviewedPageImage(url) ?? reviewedArtwork(url);
}

/** The book, page and revision come from the authorized reading response.
 * A legacy signed URL may indicate that an original exists but is never
 * fetched. A contradictory or incomplete versioned address is unusable. */
export function reviewedPagePath(
  book: string,
  page: string,
  version: string,
  locator?: string | null,
) {
  if (![book, page, version].every((value) => identifier.test(value)))
    return null;
  if (locator) {
    if (locator.startsWith("blob:")) return null;
    const reference = reviewedPageImage(locator);
    if (reference) {
      if (
        reference.book !== book ||
        reference.page !== page ||
        reference.revision !== version
      )
        return null;
    } else if (locator.includes("/books/catalog/")) return null;
  }
  return `/books/catalog/${book}/pages/${page}/image?revision_id=${version}`;
}

export function reviewedPageImage(url: string) {
  if (!url.includes("/books/catalog/")) return null;
  try {
    const source = new URL(url, "https://viread.invalid");
    const page = pageImage.exec(source.pathname);
    const version = revision.exec(source.search);
    if (
      !page ||
      !version ||
      source.hash ||
      source.username ||
      source.password ||
      (source.protocol !== "http:" && source.protocol !== "https:")
    )
      return null;
    return {
      book: page[1],
      page: page[2],
      revision: version[1],
      path: page[0],
    };
  } catch {
    return null;
  }
}
