// @vitest-environment node

import type {
  AuthChangeEvent,
  Session,
  SupabaseClient,
} from "@supabase/supabase-js";
import type { Page, Route } from "@playwright/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createPlaywrightAuthFixtureHeaders,
  readPlaywrightAuthFixture,
} from "@/lib/auth/playwright-auth-fixture";
import { createSupabaseAdminAuthService } from "@/lib/supabase/admin-auth-service";
import {
  createFixtureSession,
  ids,
  installApiFixture,
  setRole,
} from "@/test/browser/real-data-fixture";

// Matches the distinct identity returned by getAppIdentity() for the guarded SSR fixture.
const adminId = "88000000-0000-4000-8000-000000000001";
const fixtureToken = "a".repeat(64);

type FixtureCookie = { name: string; value: string };

function harness() {
  vi.stubEnv("PLAYWRIGHT_AUTH_FIXTURE_TOKEN", fixtureToken);
  let cookies: FixtureCookie[] = [];
  let headers: Record<string, string> = {};
  let handleRoute: ((route: Route) => Promise<unknown>) | undefined;
  const context = {
    cookies: vi.fn(async () => cookies),
    addCookies: vi.fn(async (next: FixtureCookie[]) => {
      cookies = next;
    }),
    route: vi.fn(async (_pattern: string, handler: typeof handleRoute) => {
      handleRoute = handler;
    }),
  };
  const page = {
    context: () => context,
    setExtraHTTPHeaders: vi.fn(async (next: Record<string, string>) => {
      headers = next;
    }),
  } as unknown as Page;
  function session(): ReturnType<typeof createFixtureSession> {
    const cookie = cookies.find(({ name }) => name === "sb-example-auth-token");
    if (!cookie) throw new Error("Missing isolated browser session");
    return JSON.parse(
      Buffer.from(cookie.value.slice("base64-".length), "base64url").toString(
        "utf8",
      ),
    );
  }
  function serverRole() {
    return readPlaywrightAuthFixture(new Headers(headers), {
      enabled: "1",
      nodeEnvironment: "test",
      token: fixtureToken,
    });
  }
  async function response(url: string) {
    const fulfill = vi.fn();
    if (!handleRoute) throw new Error("Missing intercepted fixture route");
    await handleRoute({
      request: () => ({
        url: () => url,
        method: () => "GET",
        headers: () => ({
          ...headers,
          authorization: `Bearer ${session().access_token}`,
        }),
      }),
      fulfill,
    } as unknown as Route);
    expect(fulfill).toHaveBeenCalledOnce();
    return fulfill.mock.calls[0][0];
  }
  async function request(url: string) {
    const result = await response(url);
    expect(result.status).toBe(200);
    return JSON.parse(result.body);
  }
  return { page, context, session, serverRole, request, response };
}

function checkAdminSession(current: ReturnType<typeof createFixtureSession>) {
  const invalidate = vi.fn();
  const auth = createSupabaseAdminAuthService({
    auth: {
      onAuthStateChange: (
        listener: (event: AuthChangeEvent, session: Session | null) => void,
      ) => {
        listener("INITIAL_SESSION", current as unknown as Session);
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      },
    },
  } as unknown as SupabaseClient);
  auth.onSignedOut?.(invalidate, adminId);
  return invalidate;
}

afterEach(() => vi.unstubAllEnvs());

describe("browser fixture actor consistency", () => {
  it("aligns SSR, SDK cookie/JWT, mocked auth user and task feed after a role switch", async () => {
    const fixture = harness();
    await installApiFixture(fixture.page);
    expect(fixture.session().user.id).toBe(ids.parent);
    await setRole(fixture.page, "admin");
    expect(fixture.serverRole()).toBe("admin");
    const session = fixture.session();
    expect(session.user.id).toBe(adminId);
    expect(
      JSON.parse(
        Buffer.from(session.access_token.split(".")[1], "base64url").toString(),
      ).sub,
    ).toBe(adminId);
    expect(
      (await fixture.request("https://example.supabase.co/auth/v1/user")).id,
    ).toBe(adminId);
    expect(
      (await fixture.request("http://127.0.0.1:8000/studio/admin/tasks"))
        .actor_id,
    ).toBe(adminId);
    expect(checkAdminSession(session)).not.toHaveBeenCalled();
    expect(
      await fixture.request("http://127.0.0.1:8000/profiles/me"),
    ).toMatchObject({
      id: ids.admin,
      role: "admin",
    });
    await setRole(fixture.page, "parent");
    expect(fixture.serverRole()).toBe("parent");
    expect(fixture.session().user.id).toBe(ids.parent);
    expect(
      (await fixture.request("https://example.supabase.co/auth/v1/user")).id,
    ).toBe(ids.parent);
    expect(
      (await fixture.request("http://127.0.0.1:8000/studio/parent/tasks"))
        .actor_id,
    ).toBe(ids.parent);
  });

  it("does not authenticate a fixture deliberately installed without a session", async () => {
    const fixture = harness();
    await installApiFixture(fixture.page, { signedIn: false });
    await setRole(fixture.page, "admin");
    expect(fixture.serverRole()).toBe("admin");
    expect(fixture.context.addCookies).not.toHaveBeenCalled();
  });

  it("still invalidates a deliberately mismatched parent SDK session behind an admin SSR header", async () => {
    const fixture = harness();
    await installApiFixture(fixture.page);
    await fixture.page.setExtraHTTPHeaders(
      createPlaywrightAuthFixtureHeaders("admin", fixtureToken),
    );
    expect(fixture.serverRole()).toBe("admin");
    expect(fixture.session().user.id).toBe(ids.parent);
    expect(
      (await fixture.request("https://example.supabase.co/auth/v1/user")).id,
    ).toBe(ids.parent);
    expect(checkAdminSession(fixture.session())).toHaveBeenCalledOnce();
    for (const path of [
      "/studio/admin/tasks",
      "/studio/tasks?portal=admin",
      `/books/admin/pages/${ids.page}/revisions`,
    ]) {
      expect(
        (await fixture.response(`http://127.0.0.1:8000${path}`)).status,
      ).toBe(403);
    }
  });
});
