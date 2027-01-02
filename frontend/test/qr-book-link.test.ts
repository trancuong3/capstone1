import { describe, expect, it } from "vitest";

import {
  buildLoginRedirectPath,
  sanitizeNextPath,
} from "@/lib/auth/route-policy";
import {
  qrBookPath,
  qrSelectionPath,
  bookPathAfterSelection,
} from "@/lib/books/qr-book-link";

const book = "33333333-3333-4333-8333-333333333333";
const page = "55555555-5555-4555-8555-555555555555";
const origin = "https://viread.test";

describe("return to the library after choosing a reader", () => {
  it("preserves a direct library visit through login and explicit selection", () => {
    const login = new URL(buildLoginRedirectPath("/login", "/books"), origin);
    const next = sanitizeNextPath(login.searchParams.get("next"), "parent");
    const dashboard = new URL(
      qrSelectionPath("missing", new URL(next, origin)),
      origin,
    );
    expect(dashboard.pathname).toBe("/dashboard");
    expect(dashboard.searchParams.get("focus")).toBe("child-selection");
    expect(bookPathAfterSelection(dashboard.searchParams)).toBe("/books");
  });

  it.each([
    "/books?childId=unknown",
    "/books?qr=1",
    "/books?next=external",
    "/dashboard",
  ])("never infers a plain library visit from %s", (source) => {
    const dashboard = new URL(
      qrSelectionPath("missing", new URL(source, origin)),
      origin,
    );
    expect(bookPathAfterSelection(dashboard.searchParams)).toBeNull();
  });

  it.each([
    "focus=child-selection&reason=invalid&openLibrary=1",
    "reason=missing&openLibrary=1",
    "focus=child-selection&reason=missing&openLibrary=//external",
    "focus=child-selection&reason=missing&openLibrary=1&qrBook=bad",
    "focus=child-selection&reason=missing&openLibrary=1&qrPage=bad",
  ])("ignores an invalid resume request (%s)", (query) => {
    expect(bookPathAfterSelection(new URLSearchParams(query))).toBeNull();
  });
});

describe("printed book links", () => {
  it.each([page, null])(
    "restores the target after login and profile selection (%s)",
    (pageId) => {
      const printed = qrBookPath(book, pageId);
      const login = new URL(buildLoginRedirectPath("/login", printed), origin);
      const next = sanitizeNextPath(login.searchParams.get("next"), "parent");
      expect(next).toBe(printed);
      const dashboard = new URL(
        qrSelectionPath("invalid", new URL(next, origin)),
        origin,
      );
      expect(bookPathAfterSelection(dashboard.searchParams)).toBe(printed);
    },
  );

  it.each([page, null])(
    "keeps only the book and optional page (%s) through profile selection",
    (pageId) => {
      const printed = qrBookPath(book, pageId);
      const incoming = new URL(
        printed + "&childId=private&next=untrusted",
        origin,
      );
      const dashboard = new URL(qrSelectionPath("missing", incoming), origin);
      expect(dashboard.pathname).toBe("/dashboard");
      expect(dashboard.searchParams.get("qrBook")).toBe(book);
      expect(dashboard.searchParams.get("qrPage")).toBe(pageId);
      expect(dashboard.href).not.toMatch(/private|untrusted/);
      expect(bookPathAfterSelection(dashboard.searchParams)).toBe(printed);
    },
  );

  it.each([
    `/books/${book}?pageId=${page}`,
    "/books/not-a-book?qr=1",
    `/books/${book}/edit?qr=1`,
    `/books/${book}?qr=1&pageId=bad`,
    "/dashboard?qr=1",
  ])("leaves ordinary or malformed routes alone (%s)", (path) => {
    expect(qrSelectionPath("invalid", new URL(path, origin))).toBe(
      "/dashboard?focus=child-selection&reason=invalid",
    );
  });

  it.each([
    `qrBook=${book}`,
    "focus=child-selection&qrBook=//other.example.com",
    `focus=child-selection&qrBook=${book}&qrPage=bad`,
  ])("only reconstructs local, validated book routes (%s)", (query) => {
    expect(bookPathAfterSelection(new URLSearchParams(query))).toBeNull();
  });
});
