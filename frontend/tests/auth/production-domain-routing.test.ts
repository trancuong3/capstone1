// @vitest-environment node

import { unstable_getResponseFromNextConfig } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";

import nextConfig from "../../next.config";

const canonicalOrigin = "https://viread-frontend.vercel.app";

describe("ViRead production domain routing", () => {
  it.each([
    "/",
    "/books?tag=one&sort=recent",
    "/auth/callback?error=access_denied&next=%2Fbooks",
  ])("redirects the retired alias while preserving %s", async (path) => {
    const response = await unstable_getResponseFromNextConfig({
      url: `https://viread.vercel.app${path}`,
      nextConfig,
    });

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(`${canonicalOrigin}${path}`);
  });

  it.each([
    canonicalOrigin,
    "https://vireadxvercel.app",
    "https://viread.vercel.app.example.org",
  ])("does not redirect requests for %s", async (origin) => {
    const response = await unstable_getResponseFromNextConfig({
      url: `${origin}/login`,
      nextConfig,
    });

    expect(response.headers.get("location")).toBeNull();
  });
});
