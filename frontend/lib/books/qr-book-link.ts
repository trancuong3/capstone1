// After sign-in a fresh device may still need to choose a child. Carry only
// these two identifiers, never a profile, a user-provided redirect or a token.
const idPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

function validTarget(book: string | null, page: string | null): book is string {
  return (
    !!book && idPattern.test(book) && (page === null || idPattern.test(page))
  );
}

export function qrBookPath(bookId: string, pageId: string | null) {
  const params = new URLSearchParams({ qr: "1" });
  if (pageId) params.set("pageId", pageId);
  return `/books/${encodeURIComponent(bookId)}?${params}`;
}

export function qrSelectionPath(
  reason: "missing" | "invalid",
  location: Pick<Location, "pathname" | "search">,
) {
  const query = new URLSearchParams(location.search);
  const book = /^\/books\/([^/]+)\/?$/.exec(location.pathname)?.[1] ?? null;
  const page = query.get("pageId");
  const params = new URLSearchParams({ focus: "child-selection", reason });
  if (query.get("qr") === "1" && validTarget(book, page)) {
    params.set("qrBook", book);
    if (page) params.set("qrPage", page);
  }
  return `/dashboard?${params}`;
}

export function selectedQrBookPath(params: Pick<URLSearchParams, "get">) {
  const book = params.get("qrBook");
  const page = params.get("qrPage");
  return params.get("focus") === "child-selection" && validTarget(book, page)
    ? qrBookPath(book, page)
    : null;
}
