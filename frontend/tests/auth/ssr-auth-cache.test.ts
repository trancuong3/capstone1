// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const createServerClientMock = vi.fn();

vi.mock("server-only", () => ({}));

vi.mock("@supabase/ssr", () => ({
  createServerClient: (...args: unknown[]) => createServerClientMock(...args),
}));

vi.mock("next/headers", () => ({
  headers: vi.fn(),
  cookies: vi.fn(),
}));

import { cookies, headers } from "next/headers";

import { readProfileRole } from "@/lib/auth/profile-role";
import { getAppIdentity } from "@/lib/auth/server-authorization";
import {
  computeSupabaseAuthCookieFingerprint,
  signSsrAuthHeader,
  stripUntrustedSsrAuthHeaders,
  verifySsrAuthHeader,
  VIREAD_ROLE_CACHE_COOKIE,
  VIREAD_SSR_AUTH_HEADER,
} from "@/lib/auth/ssr-auth-cache";
import { refreshSupabaseAuth } from "@/lib/supabase/proxy";

describe("SSR auth cache and proxy handoff", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_test";
  });

  // Chỉ hồ sơ có trạng thái hoạt động rõ ràng mới được dùng để phân quyền.
  it.each([undefined, null, 0, false, 2, "1"])(
    "rejects profile status %s",
    (active) => {
      expect(readProfileRole({ role: "admin", active })).toBeNull();
    },
  );

  it("strips unsigned or client-forged x-viread headers before downstream verification", () => {
    const incoming = new Headers({
      "x-viread-ssr-auth": "forged.payload",
      "x-viread-role": "admin",
      "x-email-relay-timestamp": "1795753436",
      "x-email-relay-signature": "email-hmac-signature",
      accept: "text/html",
    });

    const cleaned = stripUntrustedSsrAuthHeaders(incoming);
    expect(cleaned.get("x-viread-ssr-auth")).toBeNull();
    expect(cleaned.get("x-viread-role")).toBeNull();
    expect(cleaned.get("x-email-relay-timestamp")).toBe("1795753436");
    expect(cleaned.get("x-email-relay-signature")).toBe("email-hmac-signature");
    expect(cleaned.get("accept")).toBe("text/html");
  });

  it("binds SSR handoff to the cookie and its short expiry", () => {
    const fingerprint = computeSupabaseAuthCookieFingerprint([
      { name: "sb-proj-auth-token", value: "session-a" },
    ]);
    const header = signSsrAuthHeader({
      userId: "user-1",
      role: "parent",
      cookieHash: fingerprint,
      now: 1000,
    });
    expect(verifySsrAuthHeader(header, fingerprint, 1001)).toEqual({
      userId: "user-1",
      role: "parent",
    });
    expect(verifySsrAuthHeader(header + "x", fingerprint, 1001)).toBeNull();
    expect(verifySsrAuthHeader(header, "other-session", 1001)).toBeNull();
    expect(verifySsrAuthHeader(header, "", 1001)).toBeNull();
    expect(verifySsrAuthHeader(header, fingerprint, 11000)).toBeNull();
  });

  it("reads current role once per protected request, then reuses only the signed request header", async () => {
    const profileQuery = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: { role: "admin", active: true },
        error: null,
      }),
    };
    const supabaseClient = {
      auth: {
        getClaims: vi.fn().mockResolvedValue({
          data: { claims: { sub: "admin-1" } },
          error: null,
        }),
      },
      from: vi.fn().mockReturnValue(profileQuery),
    };
    createServerClientMock.mockReturnValue(supabaseClient);

    const request = new NextRequest("https://app.example.com/admin/books", {
      headers: {
        cookie: "sb-proj-auth-token=session-123",
        "x-viread-ssr-auth": "spoofed-by-client",
      },
    });

    const result = await refreshSupabaseAuth(request);
    expect(result.userId).toBe("admin-1");
    expect(profileQuery.maybeSingle).toHaveBeenCalledOnce();

    expect(
      result.response.cookies.get(VIREAD_ROLE_CACHE_COOKIE),
    ).toBeUndefined();

    const forwardedSignedHeader = result.response.headers.get(
      `x-middleware-request-${VIREAD_SSR_AUTH_HEADER}`,
    );
    expect(forwardedSignedHeader).toBeTruthy();
    expect(forwardedSignedHeader).not.toBe("spoofed-by-client");

    vi.mocked(headers).mockResolvedValue(
      new Headers({ [VIREAD_SSR_AUTH_HEADER]: forwardedSignedHeader! }),
    );
    vi.mocked(cookies).mockResolvedValue({
      getAll: () => request.cookies.getAll(),
    } as never);

    createServerClientMock.mockClear();
    const identity = await getAppIdentity();
    expect(identity).toEqual({ id: "admin-1", role: "admin" });
    expect(createServerClientMock).not.toHaveBeenCalled();

    // Cùng phiên nhưng hồ sơ vừa bị khóa: lần điều hướng tiếp theo phải mất quyền.
    createServerClientMock.mockReturnValue(supabaseClient);
    profileQuery.maybeSingle.mockResolvedValue({
      data: { role: "admin", active: false },
      error: null,
    });
    const next = await refreshSupabaseAuth(request);
    expect(next.role).toBeNull();
    expect(profileQuery.maybeSingle).toHaveBeenCalledTimes(2);
  });

  it("clears cached role cookie immediately when session is logged out / unauthenticated", async () => {
    createServerClientMock.mockReturnValue({
      auth: {
        getClaims: vi.fn().mockResolvedValue({
          data: { claims: {} },
          error: null,
        }),
      },
    });

    const staleCookie = "legacy-role-cookie";
    const request = new NextRequest("https://app.example.com/dashboard", {
      headers: {
        cookie: `${VIREAD_ROLE_CACHE_COOKIE}=${staleCookie}`,
      },
    });

    const result = await refreshSupabaseAuth(request);
    expect(result.userId).toBeNull();
    const cleared = result.response.cookies.get(VIREAD_ROLE_CACHE_COOKIE);
    expect(cleared?.value).toBe("");
    expect(cleared?.maxAge).toBe(0);

    // Header thuộc phiên cũ không thể làm căn cứ xác thực cho request mới.
    const validHeaderForDifferentCookie = signSsrAuthHeader({
      userId: "admin-1",
      role: "admin",
      cookieHash: "stale-hash",
    });
    expect(verifySsrAuthHeader(validHeaderForDifferentCookie, "")).toBeNull();
  });
});
