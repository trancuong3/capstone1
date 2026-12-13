import { describe, expect, it } from "vitest";

import { filterSpeedInsight } from "@/components/common/site-speed-insights";

const origin = "https://viread-frontend.vercel.app";

describe("production speed measurements", () => {
  it.each(["/login", "/books", "/dashboard", "/reading-preparation"])(
    "keeps only a known screen name for %s",
    (path) => {
      expect(
        filterSpeedInsight({
          type: "vital",
          url: origin + path,
          route: path,
        }),
      ).toEqual({ type: "vital", route: path, url: origin + path });
    },
  );

  it("drops mismatched route metadata during navigation", () => {
    expect(
      filterSpeedInsight({
        type: "vital",
        url: origin + "/books",
        route: "/children/private-id",
      }),
    ).toBeNull();
  });

  it("handles a known URL without optional route metadata", () => {
    expect(
      filterSpeedInsight({ type: "vital", url: origin + "/login" }),
    ).toEqual({
      type: "vital",
      route: "/login",
      url: origin + "/login",
    });
  });

  it.each([
    "/login?code=private",
    "/login#access_token=private",
    "/books?childId=private",
    "/dashboard#private",
    "/admin",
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
