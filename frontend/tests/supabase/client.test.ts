import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { browserClient, createBrowserClientMock } = vi.hoisted(() => ({
  browserClient: { client: "browser" },
  createBrowserClientMock: vi.fn(),
}));

vi.mock("@supabase/ssr", () => ({
  createBrowserClient: createBrowserClientMock,
}));

import { createBrowserSupabaseClient } from "@/lib/supabase/client";

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test");
  createBrowserClientMock.mockReset();
  createBrowserClientMock.mockReturnValue(browserClient);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("browser Supabase client", () => {
  it("uses only the public project configuration", () => {
    expect(createBrowserSupabaseClient()).toBe(browserClient);
    expect(createBrowserClientMock).toHaveBeenCalledWith(
      "https://example.supabase.co",
      "sb_publishable_test",
      {
        auth: { skipAutoInitialize: true },
        global: { fetch: expect.any(Function) },
      },
    );
  });

  it("bounds refresh transport without changing login, queries or an existing cancellation", async () => {
    const send = vi.fn().mockResolvedValue(new Response(null));
    vi.stubGlobal("fetch", send);
    createBrowserSupabaseClient();
    const request = createBrowserClientMock.mock.calls[0]![2].global
      .fetch as typeof fetch;
    const endpoint = "https://example.supabase.co/auth/v1/token";
    const refresh = endpoint + "?grant_type=refresh_token";
    const login = endpoint + "?grant_type=password";
    const pending = new AbortController();
    await request(refresh, { method: "POST" });
    expect(send.mock.calls[0]?.[1].signal).toBeDefined();
    await request(login, { method: "POST" });
    expect(send).toHaveBeenLastCalledWith(login, { method: "POST" });
    await request(refresh, { method: "POST", signal: pending.signal });
    pending.abort();
    expect(send.mock.lastCall?.[1].signal.aborted).toBe(true);
    await request("https://example.supabase.co/rest/v1/profiles");
    expect(send.mock.lastCall?.[1]).toBeUndefined();
  });
});
