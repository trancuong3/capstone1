import { describe, expect, it } from "vitest";

import { filterSpeedInsight } from "@/components/common/production-speed-insights";

const origin = "https://viread-frontend.vercel.app";

describe("production speed measurements", () => {
  it.each(["/login", "/books", "/dashboard", "/reading-preparation"])(
    "keeps only a known screen name for %s",
    (path) => {
      expect(
        filterSpeedInsight({
          type: "vital",
          url: origin + path,
          route: "/children/private-id",
        }),
      ).toEqual({ type: "vital", route: path, url: origin + path });
    },
  );

  it.each([
    "/login?code=private",
    "/login#access_token=private",
    "/auth/callback?code=private",
    "/reset-password",
    "/children/private-id",
    "/reading/private-id",
    "/sessions/private-id/report",
    "/admin/parents",
    "/books/private-book-id",
    "/unrecognized",
  ])("drops sensitive or unknown paths such as %s", (path) => {
    expect(
      filterSpeedInsight({ type: "vital", url: origin + path }),
    ).toBeNull();
  });

  it.each([
    "not a URL",
    "https://preview.vercel.app/login",
    "https://viread-frontend.vercel.app.example.net/books",
    "http://viread-frontend.vercel.app/dashboard",
  ])("drops malformed or non-production URLs", (url) => {
    expect(filterSpeedInsight({ type: "vital", url })).toBeNull();
  });
});
