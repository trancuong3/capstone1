// @vitest-environment node

import { NextRequest, NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { createServerClientMock, getClaimsMock } = vi.hoisted(() => ({
  createServerClientMock: vi.fn(),
  getClaimsMock: vi.fn(),
}));

vi.mock("@supabase/ssr", () => ({
  createServerClient: createServerClientMock,
}));

import {
  preserveSupabaseAuthResponse,
  refreshSupabaseAuth,
} from "@/lib/supabase/proxy";
import { proxy } from "@/proxy";

interface TestedCookieAdapter {
  setAll(
    cookies: Array<{
      name: string;
      options: { httpOnly: boolean; path: string };
      value: string;
    }>,
    headers: Record<string, string>,
  ): void;
}

let cookieAdapter: TestedCookieAdapter;

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test");
  createServerClientMock.mockReset();
  getClaimsMock.mockReset();

  createServerClientMock.mockImplementation(
    (_url: string, _key: string, options: { cookies: TestedCookieAdapter }) => {
      cookieAdapter = options.cookies;
      return { auth: { getClaims: getClaimsMock } };
    },
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Supabase proxy auth refresh", () => {
  it("forwards refreshed cookies to the request and response with cache headers", async () => {
    getClaimsMock.mockImplementation(async () => {
      cookieAdapter.setAll(
        [
          {
            name: "sb-session",
            options: { httpOnly: true, path: "/" },
            value: "refreshed",
          },
        ],
        {
          "Cache-Control": "private, no-store",
          Expires: "0",
          Pragma: "no-cache",
        },
      );

      return { data: { claims: { sub: "user-id" } }, error: null };
    });

    const request = new NextRequest("https://app.example.com/dashboard");
    const result = await refreshSupabaseAuth(request);

    expect(result.userId).toBe("user-id");
    expect(request.cookies.get("sb-session")?.value).toBe("refreshed");
    expect(result.response.cookies.get("sb-session")?.value).toBe("refreshed");
    expect(result.response.headers.get("cache-control")).toBe(
      "private, no-store",
    );
    expect(result.response.headers.get("expires")).toBe("0");
    expect(result.response.headers.get("pragma")).toBe("no-cache");
  });

  it("preserves refresh state when the final response is a redirect", () => {
    const source = NextResponse.next();
    source.cookies.set("sb-session", "refreshed", {
      httpOnly: true,
      path: "/",
    });
    source.headers.set("Cache-Control", "private, no-store");
    source.headers.set("Expires", "0");
    source.headers.set("Pragma", "no-cache");

    const response = preserveSupabaseAuthResponse(
      source,
      NextResponse.redirect("https://app.example.com/login"),
    );

    expect(response.status).toBe(307);
    expect(response.cookies.get("sb-session")?.value).toBe("refreshed");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("expires")).toBe("0");
    expect(response.headers.get("pragma")).toBe("no-cache");
  });

  it("fails closed when verified claims are unavailable", async () => {
    getClaimsMock.mockResolvedValue({
      data: null,
      error: new Error("invalid token"),
    });

    await expect(
      refreshSupabaseAuth(new NextRequest("https://app.example.com/dashboard")),
    ).resolves.toMatchObject({ userId: null });
  });

  it("redirects authenticated root / requests directly to /dashboard so app relaunches keep session", async () => {
    getClaimsMock.mockResolvedValue({
      data: { claims: { sub: "parent-user-1" } },
      error: null,
    });

    const response = await proxy(new NextRequest("https://app.example.com/"));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://app.example.com/dashboard",
    );
  });

  it("redirects unauthenticated root / requests directly to /login while preserving cleared role cache cookies", async () => {
    getClaimsMock.mockImplementation(async () => {
      return { data: null, error: null };
    });

    for (const userAgent of ["Mozilla/5.0", "Mozilla/5.0 ViReadAndroid/1.0"]) {
      const response = await proxy(
        new NextRequest("https://app.example.com/?utm=app", {
          headers: {
            "user-agent": userAgent,
            cookie: "viread_role_cache=stale-role-cookie",
          },
        }),
      );
      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "https://app.example.com/login",
      );
      expect(response.cookies.get("viread_role_cache")?.value).toBe("");
      expect(response.cookies.get("viread_role_cache")?.maxAge).toBe(0);
    }
  });

  it("keeps the selected child when a legacy achievements link needs sign-in", async () => {
    getClaimsMock.mockResolvedValue({ data: null, error: null });
    const link = "/achievements?childId=child-9";
    const response = await proxy(
      new NextRequest(new URL(link, "https://app.example.com")),
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `https://app.example.com/login?next=${encodeURIComponent(link)}`,
    );
  });

  it("redirects authenticated /admin requests immediately to /admin/parents", async () => {
    getClaimsMock.mockResolvedValue({
      data: { claims: { sub: "admin-user-1" } },
      error: null,
    });

    const response = await proxy(
      new NextRequest("https://app.example.com/admin"),
    );
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://app.example.com/admin/parents",
    );
  });
});
