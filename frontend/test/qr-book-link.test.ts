import { describe, expect, it } from "vitest";

import {
  buildLoginRedirectPath,
  sanitizeNextPath,
} from "@/lib/auth/route-policy";
import {
  qrBookPath,
  qrSelectionPath,
  selectedQrBookPath,
} from "@/lib/books/qr-book-link";

const book = "33333333-3333-4333-8333-333333333333";
const page = "55555555-5555-4555-8555-555555555555";
const origin = "https://viread.test";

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
      expect(selectedQrBookPath(dashboard.searchParams)).toBe(printed);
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
      expect(selectedQrBookPath(dashboard.searchParams)).toBe(printed);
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
    expect(selectedQrBookPath(new URLSearchParams(query))).toBeNull();
  });
});
