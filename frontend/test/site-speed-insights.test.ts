import { describe, expect, it } from "vitest";
import { sectionMetric } from "@/components/common/site-speed-insights";

describe("speed metrics", () => {
  it("sends only the top-level section for a private route", () => {
    const event = {
      url: "https://example.test/reading/child-123?book=abc#page",
      route: "/reading/child-123",
    };
    expect(sectionMetric(event)).toEqual({
      url: "https://example.test/reading",
      route: "/reading",
    });
  });

  it("measures public entry pages without tracking callbacks or redirects", () => {
    for (const route of ["/login", "/register"]) {
      const url = "https://example.test" + route;
      expect(sectionMetric({ url })).toEqual({ url, route });
      expect(sectionMetric({ url: url + "?next=/books" })).toBeNull();
      expect(sectionMetric({ url: url + "#callback" })).toBeNull();
      expect(sectionMetric({ url: url + "/callback" })).toBeNull();
    }
  });

  it("drops authentication, unknown and malformed paths", () => {
    const auth = { url: "https://example.test/auth/callback" };
    const unknown = { url: "https://example.test/private-name" };
    expect(sectionMetric(auth)).toBeNull();
    expect(sectionMetric(unknown)).toBeNull();
    expect(sectionMetric({ url: "?" })).toBeNull();
  });
});
