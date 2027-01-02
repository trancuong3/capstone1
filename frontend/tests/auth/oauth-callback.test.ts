// @vitest-environment node

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { createServerSupabaseClientMock } = vi.hoisted(() => ({
  createServerSupabaseClientMock: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: createServerSupabaseClientMock,
}));

import { GET } from "@/app/auth/callback/route";

const APP_ORIGIN = "http://localhost:3000";
const CALLBACK_PATH = "/auth/callback?code=oauth-code";

function requestFor(path: string) {
  return new NextRequest(new URL(path, APP_ORIGIN));
}

function makeSupabase({
  email = "parent@example.com",
  role = "parent",
  exchangeError = null,
  userError = null,
  profileError = null,
}: {
  email?: string | null;
  role?: string | null;
  exchangeError?: unknown;
  userError?: unknown;
  profileError?: unknown;
} = {}) {
  const user = {
    id: "10000000-0000-4000-8000-000000000001",
    email,
  };
  const maybeSingle = vi.fn().mockResolvedValue({
    data: role ? { role, active: 1 } : null,
    error: profileError,
  });
  const eq = vi.fn(() => ({ maybeSingle }));
  const select = vi.fn(() => ({ eq }));
  const from = vi.fn(() => ({ select }));
  const exchangeCodeForSession = vi.fn().mockResolvedValue({
    data: { user },
    error: exchangeError,
  });
  const getUser = vi.fn().mockResolvedValue({
    data: { user },
    error: userError,
  });
  const signOut = vi.fn().mockResolvedValue({ error: null });

  return {
    client: {
      auth: { exchangeCodeForSession, getUser, signOut },
      from,
    },
    exchangeCodeForSession,
    from,
    getUser,
    signOut,
    select,
    eq,
    maybeSingle,
  };
}

describe("OAuth callback", () => {
  beforeEach(() => {
    createServerSupabaseClientMock.mockReset();
  });

  it("accepts an explicitly configured local Next build on its own host and port", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", APP_ORIGIN);
    vi.stubEnv("VIREAD_ALLOWED_CALLBACK_ORIGINS", "");
    const harness = makeSupabase();
    createServerSupabaseClientMock.mockResolvedValue(harness.client);
    try {
      const headers = {
        host: "localhost:3000",
        "x-forwarded-host": "localhost:3000",
        "x-forwarded-proto": "http",
      };
      const response = await GET(
        new NextRequest(new URL(CALLBACK_PATH, APP_ORIGIN), { headers }),
      );
      expect(response.headers.get("location")).toBe(APP_ORIGIN + "/dashboard");
      expect(harness.exchangeCodeForSession).toHaveBeenCalledOnce();
      const denied = await GET(
        requestFor("/auth/callback?error=access_denied&next=//example.com"),
      );
      expect(denied.headers.get("location")).toBe(
        APP_ORIGIN + "/login?oauth_error=oauth_failed",
      );
      expect(harness.exchangeCodeForSession).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    [APP_ORIGIN, "localhost:3001", "", ""],
    [APP_ORIGIN, "localhost:3000", "localhost.example:3000", ""],
    [APP_ORIGIN, "localhost:3000", "", "production"],
    ["http://localhost.example:3000", "localhost.example:3000", "", ""],
    ["http://192.168.1.8:3000", "192.168.1.8:3000", "", ""],
    ["http://localhost:3001", "localhost:3001", "", ""],
  ])(
    "rejects invalid local callback origins and host mismatches (%s, %s, %s, %s)",
    async (site, host, forwarded, vercel) => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("NEXT_PUBLIC_SITE_URL", site);
      vi.stubEnv("VERCEL", "");
      vi.stubEnv("VERCEL_ENV", vercel);
      vi.stubEnv("VIREAD_ALLOWED_CALLBACK_ORIGINS", "");
      try {
        const response = await GET(
          new NextRequest(new URL(CALLBACK_PATH, APP_ORIGIN), {
            headers: {
              host,
              ...(forwarded ? { "x-forwarded-host": forwarded } : {}),
            },
          }),
        );
        expect(response.status).toBe(503);
        expect(createServerSupabaseClientMock).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    {
      url: "http://localhost:3000",
      headers: new Headers({
        host: "evil.example",
        "x-forwarded-host": "localhost:3000",
      }),
    },
    {
      url: "https://public.example",
      headers: new Headers({ host: "localhost:3000" }),
    },
    {
      url: "http://localhost:3000",
      headers: new Headers({ "x-forwarded-proto": "https" }),
    },
    {
      url: "http://localhost:3000",
      headers: new Headers({
        "x-forwarded-host": "localhost:3000, evil.example",
      }),
    },
  ])(
    "fails closed when the explicitly configured local origin is ambiguous: %j",
    async ({ url, headers }) => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("VERCEL", "");
      vi.stubEnv("VERCEL_ENV", "");
      vi.stubEnv("NEXT_PUBLIC_SITE_URL", APP_ORIGIN);
      vi.stubEnv("VIREAD_ALLOWED_CALLBACK_ORIGINS", "");
      try {
        const response = await GET(
          new NextRequest(new URL(CALLBACK_PATH, url), {
            headers,
          }),
        );
        expect(response.status).toBe(503);
        expect(response.headers.get("location")).toBeNull();
        expect(createServerSupabaseClientMock).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("stops before exchanging a code if production has no trusted callback origin", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "");
    vi.stubEnv("VIREAD_ALLOWED_CALLBACK_ORIGINS", "");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "");
    try {
      const response = await GET(requestFor(CALLBACK_PATH));
      expect(response.status).toBe(503);
      expect(response.headers.get("location")).toBeNull();
      expect(createServerSupabaseClientMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses the Vercel production domain as the fallback for the callback", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "viread-frontend.vercel.app");
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "");
    vi.stubEnv("VIREAD_ALLOWED_CALLBACK_ORIGINS", "");
    try {
      const harness = makeSupabase();
      createServerSupabaseClientMock.mockResolvedValue(harness.client);
      const request = new NextRequest(
        new URL(CALLBACK_PATH, "https://untrusted.example.org"),
        {
          headers: {
            "x-forwarded-host": "untrusted.example.org",
            "x-forwarded-proto": "https",
          },
        },
      );
      const response = await GET(request);
      const productionUrl = "https://viread-frontend.vercel.app";
      expect(response.headers.get("location")).toBe(
        `${productionUrl}/dashboard`,
      );
      expect(harness.exchangeCodeForSession).toHaveBeenCalledWith("oauth-code");

      vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://viread.example.org");
      const configuredResponse = await GET(
        new NextRequest(new URL(CALLBACK_PATH, productionUrl)),
      );
      expect(configuredResponse.headers.get("location")).toBe(
        "https://viread.example.org/dashboard",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    "VERCEL_PROJECT_PRODUCTION_URL",
    "NEXT_PUBLIC_SITE_URL",
    "VIREAD_ALLOWED_CALLBACK_ORIGINS",
  ])(
    "uses the canonical origin when %s names the retired alias",
    async (key) => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("VERCEL_ENV", "production");
      vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "");
      vi.stubEnv("NEXT_PUBLIC_SITE_URL", "");
      vi.stubEnv("VIREAD_ALLOWED_CALLBACK_ORIGINS", "");
      vi.stubEnv(
        key,
        key === "VERCEL_PROJECT_PRODUCTION_URL"
          ? "viread.vercel.app"
          : "https://viread.vercel.app",
      );
      try {
        const harness = makeSupabase();
        createServerSupabaseClientMock.mockResolvedValue(harness.client);
        const response = await GET(
          new NextRequest(
            new URL(CALLBACK_PATH, "https://viread-frontend.vercel.app"),
          ),
        );
        expect(response.headers.get("location")).toBe(
          "https://viread-frontend.vercel.app/dashboard",
        );
        expect(harness.exchangeCodeForSession).toHaveBeenCalledWith(
          "oauth-code",
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("routes a parent to the dashboard", async () => {
    const harness = makeSupabase();
    createServerSupabaseClientMock.mockResolvedValue(harness.client);

    const response = await GET(requestFor(CALLBACK_PATH));

    expect(response.headers.get("location")).toBe(`${APP_ORIGIN}/dashboard`);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(harness.exchangeCodeForSession).toHaveBeenCalledWith("oauth-code");
    expect(harness.select).toHaveBeenCalledWith("role, active");
    expect(harness.eq).toHaveBeenCalledWith(
      "id",
      "10000000-0000-4000-8000-000000000001",
    );
  });

  it("allows a verified email-change callback to return to Profile", async () => {
    const harness = makeSupabase();
    createServerSupabaseClientMock.mockResolvedValue(harness.client);

    const response = await GET(
      requestFor("/auth/callback?code=email-change-code&next=%2Fprofile"),
    );

    expect(response.headers.get("location")).toBe(`${APP_ORIGIN}/profile`);
    expect(harness.exchangeCodeForSession).toHaveBeenCalledWith(
      "email-change-code",
    );
  });

  it("does not allow an external callback redirect target", async () => {
    const harness = makeSupabase();
    createServerSupabaseClientMock.mockResolvedValue(harness.client);

    const response = await GET(
      requestFor(
        "/auth/callback?code=oauth-code&next=https%3A%2F%2Fevil.example",
      ),
    );

    expect(response.headers.get("location")).toBe(`${APP_ORIGIN}/dashboard`);
  });

  it("routes an admin to the admin area", async () => {
    const harness = makeSupabase({ role: "admin" });
    createServerSupabaseClientMock.mockResolvedValue(harness.client);

    const response = await GET(requestFor(CALLBACK_PATH));

    expect(response.headers.get("location")).toBe(`${APP_ORIGIN}/admin/books`);
  });

  it.each(["unavailable", "missing"] as const)(
    "does not diagnose an email permission issue when identity is %s",
    async (state) => {
      const harness = makeSupabase();
      harness.getUser.mockResolvedValue({
        data: {
          user: state === "missing" ? null : { email: "valid@example.com" },
        },
        error:
          state === "missing" ? null : new Error("private provider detail"),
      });
      createServerSupabaseClientMock.mockResolvedValue(harness.client);

      const result = await GET(requestFor(CALLBACK_PATH + "&next=%2Fbooks"));
      expect(result.headers.get("location")).toBe(
        APP_ORIGIN + "/login?oauth_error=oauth_failed&next=%2Fbooks",
      );
      expect(harness.signOut).toHaveBeenCalledWith({ scope: "local" });
      expect(harness.from).not.toHaveBeenCalled();
    },
  );

  it("rejects users without an email", async () => {
    const harness = makeSupabase({ email: null });
    createServerSupabaseClientMock.mockResolvedValue(harness.client);

    const response = await GET(requestFor(CALLBACK_PATH));

    expect(response.headers.get("location")).toBe(
      `${APP_ORIGIN}/login?oauth_error=email_required`,
    );
    expect(harness.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(harness.from).not.toHaveBeenCalled();
  });

  it("rejects users without a valid role", async () => {
    const harness = makeSupabase({ role: null });
    createServerSupabaseClientMock.mockResolvedValue(harness.client);

    const response = await GET(requestFor(CALLBACK_PATH));

    expect(response.headers.get("location")).toBe(
      `${APP_ORIGIN}/login?oauth_error=oauth_failed`,
    );
    expect(harness.signOut).toHaveBeenCalledWith({ scope: "local" });
  });

  it("hides provider errors", async () => {
    const response = await GET(
      requestFor(
        "/auth/callback?error=access_denied&error_description=Sensitive",
      ),
    );

    expect(response.headers.get("location")).toBe(
      `${APP_ORIGIN}/login?oauth_error=oauth_failed`,
    );
    expect(createServerSupabaseClientMock).not.toHaveBeenCalled();
  });

  it("preserves LAN HTTPS reverse-proxy origin via x-forwarded-host and rejects malformed host headers", async () => {
    const harness = makeSupabase();
    createServerSupabaseClientMock.mockResolvedValue(harness.client);

    const proxiedReq = new NextRequest(
      new URL("/auth/callback?code=lan-oauth-code", "http://127.0.0.1:3001"),
      {
        headers: {
          host: "192.168.1.4:8443",
          "x-forwarded-host": "192.168.1.4:8443",
          "x-forwarded-proto": "https",
        },
      },
    );
    const proxiedResp = await GET(proxiedReq);
    expect(proxiedResp.headers.get("location")).toBe(
      "https://192.168.1.4:8443/dashboard",
    );

    const spoofedReq = new NextRequest(
      new URL("/auth/callback?code=lan-oauth-code", "http://127.0.0.1:3001"),
      {
        headers: {
          "x-forwarded-host": "evil.example/phish",
          "x-forwarded-proto": "https",
        },
      },
    );
    const spoofedResp = await GET(spoofedReq);
    const spoofedLoc = spoofedResp.headers.get("location") ?? "";
    expect(spoofedLoc).not.toContain("evil.example");
    expect(new URL(spoofedLoc).pathname).toBe("/dashboard");

    // Valid-syntax untrusted domain in X-Forwarded-Host must also be rejected.
    const validSyntaxSpoofReq = new NextRequest(
      new URL("/auth/callback?code=lan-oauth-code", "http://127.0.0.1:3001"),
      {
        headers: {
          host: "attacker.example",
          "x-forwarded-host": "attacker.example",
          "x-forwarded-proto": "https",
        },
      },
    );
    const validSyntaxSpoofResp = await GET(validSyntaxSpoofReq);
    const validSyntaxSpoofLoc =
      validSyntaxSpoofResp.headers.get("location") ?? "";
    expect(validSyntaxSpoofLoc).not.toContain("attacker.example");
    expect(new URL(validSyntaxSpoofLoc).pathname).toBe("/dashboard");
  });

  it("enforces NEXT_PUBLIC_SITE_URL and VIREAD_ALLOWED_CALLBACK_ORIGINS allowlist against host header spoofing", async () => {
    const harness = makeSupabase();
    createServerSupabaseClientMock.mockResolvedValue(harness.client);
    const prevSiteUrl = process.env.NEXT_PUBLIC_SITE_URL;
    const prevAllowed = process.env.VIREAD_ALLOWED_CALLBACK_ORIGINS;
    process.env.NEXT_PUBLIC_SITE_URL = "https://viread.example.org";
    process.env.VIREAD_ALLOWED_CALLBACK_ORIGINS =
      "https://staging.viread.example.org";

    try {
      const spoofedReq = new NextRequest(
        new URL("/auth/callback?code=oauth-code", "http://0.0.0.0:3000"),
        {
          headers: {
            host: "evil.example.org",
            "x-forwarded-host": "evil.example.org",
            "x-forwarded-proto": "https",
          },
        },
      );
      const spoofedResp = await GET(spoofedReq);
      expect(spoofedResp.headers.get("location")).toBe(
        "https://viread.example.org/dashboard",
      );

      const allowlistedReq = new NextRequest(
        new URL("/auth/callback?code=oauth-code", "http://0.0.0.0:3000"),
        {
          headers: {
            "x-forwarded-host": "staging.viread.example.org",
            "x-forwarded-proto": "https",
          },
        },
      );
      const allowlistedResp = await GET(allowlistedReq);
      expect(allowlistedResp.headers.get("location")).toBe(
        "https://staging.viread.example.org/dashboard",
      );
    } finally {
      if (prevSiteUrl === undefined) {
        delete process.env.NEXT_PUBLIC_SITE_URL;
      } else {
        process.env.NEXT_PUBLIC_SITE_URL = prevSiteUrl;
      }
      if (prevAllowed === undefined) {
        delete process.env.VIREAD_ALLOWED_CALLBACK_ORIGINS;
      } else {
        process.env.VIREAD_ALLOWED_CALLBACK_ORIGINS = prevAllowed;
      }
    }
  });

  it("restores safe deep link from OAuth next cookie, clears the cookie, and enforces role", async () => {
    const parentHarness = makeSupabase({ role: "parent" });
    createServerSupabaseClientMock.mockResolvedValue(parentHarness.client);

    const parentReq = new NextRequest(new URL(CALLBACK_PATH, APP_ORIGIN), {
      headers: {
        cookie: "viread_auth_next=%2Fbooks%2Fb1%3Fpage%3D2",
      },
    });
    const parentResp = await GET(parentReq);
    expect(parentResp.headers.get("location")).toBe(
      `${APP_ORIGIN}/books/b1?page=2`,
    );
    expect(parentResp.cookies.get("viread_auth_next")?.value).toBe("");

    const crossRoleReq = new NextRequest(new URL(CALLBACK_PATH, APP_ORIGIN), {
      headers: {
        cookie: "viread_auth_next=%2Fadmin%2Fparents",
      },
    });
    const crossRoleResp = await GET(crossRoleReq);
    expect(crossRoleResp.headers.get("location")).toBe(
      `${APP_ORIGIN}/dashboard`,
    );

    const adminHarness = makeSupabase({ role: "admin" });
    createServerSupabaseClientMock.mockResolvedValue(adminHarness.client);
    const adminReq = new NextRequest(new URL(CALLBACK_PATH, APP_ORIGIN), {
      headers: {
        cookie: "viread_auth_next=%2Fadmin%2Fparents%3Fpage%3D3",
      },
    });
    const adminResp = await GET(adminReq);
    expect(adminResp.headers.get("location")).toBe(
      `${APP_ORIGIN}/admin/parents?page=3`,
    );
    expect(adminResp.cookies.get("viread_auth_next")?.value).toBe("");
  });

  it("redirects safely to login when createServerSupabaseClient throws", async () => {
    createServerSupabaseClientMock.mockRejectedValue(
      new Error("Supabase env missing"),
    );

    const response = await GET(
      requestFor("/auth/callback?code=oauth-code&next=%2Fbooks"),
    );

    expect(response.headers.get("location")).toBe(
      `${APP_ORIGIN}/login?oauth_error=oauth_failed&next=%2Fbooks`,
    );
  });

  it("signs out quietly and redirects safely when exchangeCodeForSession throws", async () => {
    const harness = makeSupabase();
    harness.exchangeCodeForSession.mockRejectedValue(
      new Error("Network timeout"),
    );
    createServerSupabaseClientMock.mockResolvedValue(harness.client);

    const response = await GET(requestFor(CALLBACK_PATH));

    expect(response.headers.get("location")).toBe(
      `${APP_ORIGIN}/login?oauth_error=oauth_failed`,
    );
    expect(harness.signOut).toHaveBeenCalledWith({ scope: "local" });
  });

  it("allows Vercel preview origins when VERCEL_ENV=preview without weakening production or spoofed hosts", async () => {
    const harness = makeSupabase();
    createServerSupabaseClientMock.mockResolvedValue(harness.client);

    const prevSiteUrl = process.env.NEXT_PUBLIC_SITE_URL;
    const prevVercelEnv = process.env.VERCEL_ENV;
    const prevVercelUrl = process.env.VERCEL_URL;
    const prevBranchUrl = process.env.VERCEL_BRANCH_URL;

    process.env.NEXT_PUBLIC_SITE_URL = "https://viread-frontend.vercel.app";
    process.env.VERCEL_ENV = "preview";
    process.env.VERCEL_URL = "viread-git-feat-m3.vercel.app";
    process.env.VERCEL_BRANCH_URL = "https://viread-branch-m3.vercel.app";

    try {
      const previewReq = new NextRequest(
        new URL("/auth/callback?code=oauth-code", "http://0.0.0.0:3000"),
        {
          headers: {
            "x-forwarded-host": "viread-git-feat-m3.vercel.app",
            "x-forwarded-proto": "https",
          },
        },
      );
      const previewResp = await GET(previewReq);
      expect(previewResp.headers.get("location")).toBe(
        "https://viread-git-feat-m3.vercel.app/dashboard",
      );

      const branchReq = new NextRequest(
        new URL("/auth/callback?code=oauth-code", "http://0.0.0.0:3000"),
        {
          headers: {
            "x-forwarded-host": "viread-branch-m3.vercel.app",
            "x-forwarded-proto": "https",
          },
        },
      );
      const branchResp = await GET(branchReq);
      expect(branchResp.headers.get("location")).toBe(
        "https://viread-branch-m3.vercel.app/dashboard",
      );

      // Spoofed host must still be rejected in preview
      const spoofedPreviewReq = new NextRequest(
        new URL("/auth/callback?code=oauth-code", "http://0.0.0.0:3000"),
        {
          headers: {
            "x-forwarded-host": "evil.example.org",
            "x-forwarded-proto": "https",
          },
        },
      );
      const spoofedPreviewResp = await GET(spoofedPreviewReq);
      expect(spoofedPreviewResp.headers.get("location")).toBe(
        "https://viread-frontend.vercel.app/dashboard",
      );

      // Production ignores VERCEL_URL / VERCEL_BRANCH_URL even if set
      process.env.VERCEL_ENV = "production";
      const prodResp = await GET(previewReq);
      expect(prodResp.headers.get("location")).toBe(
        "https://viread-frontend.vercel.app/dashboard",
      );
    } finally {
      if (prevSiteUrl === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
      else process.env.NEXT_PUBLIC_SITE_URL = prevSiteUrl;
      if (prevVercelEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = prevVercelEnv;
      if (prevVercelUrl === undefined) delete process.env.VERCEL_URL;
      else process.env.VERCEL_URL = prevVercelUrl;
      if (prevBranchUrl === undefined) delete process.env.VERCEL_BRANCH_URL;
      else process.env.VERCEL_BRANCH_URL = prevBranchUrl;
    }
  });
});
