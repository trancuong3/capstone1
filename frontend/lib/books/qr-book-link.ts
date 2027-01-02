// After sign-in a fresh device may still need to choose a child. Carry only
// validated book/page IDs or a fixed library flag, never a redirect or token.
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
  } else if (
    reason === "missing" &&
    /^\/books\/?$/.test(location.pathname) &&
    !location.search
  ) {
    params.set("openLibrary", "1");
  }
  return `/dashboard?${params}`;
}

export function bookPathAfterSelection(params: Pick<URLSearchParams, "get">) {
  if (params.get("focus") !== "child-selection") return null;
  const book = params.get("qrBook");
  const page = params.get("qrPage");
  if (book !== null || page !== null)
    return validTarget(book, page) ? qrBookPath(book, page) : null;
  return params.get("reason") === "missing" && params.get("openLibrary") === "1"
    ? "/books"
    : null;
}
