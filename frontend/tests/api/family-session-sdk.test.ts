import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { requestApi } from "@/lib/api/api-client";
import { invalidatesOfflineCopy } from "@/lib/offline/review-proof";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";

// Exercise the installed Supabase client and its cookie store. Only HTTP
// responses are simulated. No credential or request leaves this process.
const identity = "https://shared-device.supabase.co";
const api = "https://api.example.test";
function session(family: string, fresh = false) {
  return {
    access_token: `fixture-${family}${fresh ? "-new" : ""}`,
    refresh_token: `renew-${family}${fresh ? "-new" : ""}`,
    expires_in: 3600,
    token_type: "bearer",
    user: {
      id: family,
      aud: "authenticated",
      app_metadata: {},
      user_metadata: {},
      created_at: "2026-01-01T00:00:00Z",
    },
  };
}
const preview = (book: string) =>
  requestApi(
    `/books/catalog/${book}/preview`,
    z.object({ ready: z.boolean() }),
    undefined,
    {
      timeoutMs: 500,
      maxRetries: 0,
    },
  ).catch((error: unknown) => error);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(["pending", "late success", "late refusal"] as const)(
  "independently renews a new family when the SDK has an older refresh (%s)",
  async (previous) => {
    vi.useFakeTimers();
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", identity);
    vi.stubEnv(
      "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
      "sb_publishable_fixture",
    );
    vi.stubEnv("NEXT_PUBLIC_API_URL", api);
    const late = Promise.withResolvers<Response>();
    const current = Promise.withResolvers<Response>();
    const renewals: string[] = [];
    const reads: string[] = [];
    let unexpected = 0;
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.origin === identity && url.pathname === "/auth/v1/token") {
          const body = await request.json();
          if (url.searchParams.get("grant_type") === "password") {
            return Response.json(
              session(body.email === "a@example.test" ? "a" : "b"),
            );
          }
          if (url.searchParams.get("grant_type") === "refresh_token") {
            if (body.refresh_token === "renew-a") {
              renewals.push("a");
              return late.promise;
            }
            if (body.refresh_token === "renew-b") {
              renewals.push("b");
              return current.promise;
            }
          }
        }
        if (
          url.origin === api &&
          request.method === "GET" &&
          url.pathname.endsWith("/preview")
        ) {
          const bearer = request.headers.get("authorization");
          if (bearer === "Bearer fixture-a") reads.push("a");
          else if (bearer === "Bearer fixture-b") reads.push("b");
          else if (bearer === "Bearer fixture-b-new") {
            reads.push("renewed b");
            return Response.json({ ready: true });
          } else unexpected++;
          return new Response(null, { status: 401 });
        }
        unexpected++;
        return new Response(null, { status: 400 });
      },
    );
    const { auth } = createBrowserSupabaseClient();
    const login = async (family: string) => {
      const result = await auth.signInWithPassword({
        email: family + "@example.test",
        password: "local-fixture",
      });
      expect(result.data.user?.id).toBe(family);
    };
    try {
      await login("a");
      const a = preview("one");
      await vi.advanceTimersByTimeAsync(501);
      expect(renewals).toEqual(["a"]);
      expect(invalidatesOfflineCopy(await a)).toBe(true);
      await login("b");
      const b = preview("two");
      await vi.advanceTimersByTimeAsync(10);
      if (previous === "late success")
        late.resolve(Response.json(session("a", true)));
      if (previous === "late refusal")
        late.resolve(
          Response.json({ message: "Expired session" }, { status: 400 }),
        );
      await vi.advanceTimersByTimeAsync(10);
      current.resolve(Response.json(session("b", true)));
      await vi.advanceTimersByTimeAsync(501);
      expect(renewals).toEqual(["a", "b"]);
      expect(await b).toEqual({ ready: true });
      late.resolve(Response.json(session("a", true)));
      await vi.advanceTimersByTimeAsync(5);
      const stored = (await auth.getSession()).data.session;
      expect(stored?.user.id).toBe("b");
      expect(stored?.access_token === session("b", true).access_token).toBe(
        true,
      );
      expect(await preview("three")).toEqual({ ready: true });
      expect(reads).toEqual(["a", "b", "renewed b", "renewed b"]);
      expect(unexpected).toBe(0);
    } finally {
      late.resolve(Response.json(session("a", true)));
      current.resolve(Response.json(session("b", true)));
      await vi.advanceTimersByTimeAsync(5);
      await auth.dispose();
    }
  },
);
