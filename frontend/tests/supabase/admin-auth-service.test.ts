import {
  AuthApiError,
  type Session,
  type SupabaseClient,
  type User,
} from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import * as challenge from "@/lib/supabase/auth-challenge";
import { createSupabaseAdminAuthService } from "@/lib/supabase/admin-auth-service";

const adminUser = {
  id: "88000000-0000-4000-8000-000000000001",
  email: "admin@example.com",
  user_metadata: {},
} as unknown as User;

const adminSession = { user: adminUser } as unknown as Session;

function authError(code: string) {
  return new AuthApiError("Provider error", 400, code);
}

function createHarness() {
  const maybeSingle = vi.fn().mockResolvedValue({
    data: { displayname: "Admin ReadAlong", role: "admin", active: 1 },
    error: null,
  });
  const eq = vi.fn(() => ({ maybeSingle }));
  const select = vi.fn(() => ({ eq }));
  const from = vi.fn(() => ({ select }));
  const initialize = vi.fn().mockResolvedValue({
    data: { session: null },
    error: null,
  });
  const signInWithPassword = vi.fn().mockResolvedValue({
    data: { session: adminSession, user: adminUser },
    error: null,
  });
  const signOut = vi.fn().mockResolvedValue({ error: null });
  const client = {
    auth: { initialize, signInWithPassword, signOut },
    from,
  } as unknown as SupabaseClient;

  return {
    client,
    eq,
    from,
    initialize,
    maybeSingle,
    select,
    signInWithPassword,
    signOut,
  };
}

describe("SupabaseAdminAuthService", () => {
  it("gửi bằng chứng CAPTCHA khi đăng nhập và dừng trước SDK nếu thử thách bị hủy", async () => {
    const harness = createHarness();
    const service = createSupabaseAdminAuthService(harness.client);
    const input = {
      email: "parent@example.com",
      password: "test-password-123",
    };
    const proof = vi
      .spyOn(challenge, "passwordCaptchaOptions")
      .mockResolvedValueOnce({ options: { captchaToken: "login-proof" } })
      .mockRejectedValueOnce(new Error("cancelled"));
    try {
      await service.signIn(input);
      expect(harness.signInWithPassword).toHaveBeenCalledWith({
        ...input,
        options: { captchaToken: "login-proof" },
      });
      await expect(service.signIn(input)).rejects.toThrow();
      expect(harness.signInWithPassword).toHaveBeenCalledTimes(1);
    } finally {
      proof.mockRestore();
    }
  });

  it("signs in only after reading the admin role from profiles", async () => {
    const harness = createHarness();

    await expect(
      createSupabaseAdminAuthService(harness.client).signIn({
        email: "admin@example.com",
        password: "password123",
      }),
    ).resolves.toEqual({
      actor_id: adminUser.id,
      display_name: "Admin ReadAlong",
      role: "admin",
    });

    expect(harness.initialize).toHaveBeenCalledOnce();
    expect(harness.from).toHaveBeenCalledWith("profiles");
    expect(harness.select).toHaveBeenCalledWith("role, displayname, active");
    expect(harness.eq).toHaveBeenCalledWith("id", adminUser.id);
  });

  it("fails closed and clears a parent session", async () => {
    const harness = createHarness();
    harness.maybeSingle.mockResolvedValue({
      data: { displayname: "Parent", role: "parent" },
      error: null,
    });

    await expect(
      createSupabaseAdminAuthService(harness.client).signIn({
        email: "parent@example.com",
        password: "password123",
      }),
    ).rejects.toMatchObject({ reason: "forbidden" });
    expect(harness.signOut).toHaveBeenCalledWith({ scope: "local" });
  });

  it("normalizes invalid credentials", async () => {
    const harness = createHarness();
    harness.signInWithPassword.mockResolvedValue({
      data: { session: null, user: null },
      error: authError("invalid_credentials"),
    });

    await expect(
      createSupabaseAdminAuthService(harness.client).signIn({
        email: "admin@example.com",
        password: "wrong-password",
      }),
    ).rejects.toMatchObject({ reason: "invalid-credentials" });
  });

  it("observes only verified sign-out events and unsubscribes", () => {
    const harness = createHarness();
    const unsubscribe = vi.fn();
    const onAuthStateChange = vi
      .fn<
        (notify: (event: string) => void) => {
          data: { subscription: { unsubscribe: () => void } };
        }
      >()
      .mockReturnValue({ data: { subscription: { unsubscribe } } });
    Object.assign(harness.client.auth, { onAuthStateChange });
    const listener = vi.fn();
    const stop = createSupabaseAdminAuthService(harness.client).onSignedOut?.(
      listener,
    );
    const notify = onAuthStateChange.mock.calls[0][0];
    notify("INITIAL_SESSION");
    notify("TOKEN_REFRESHED");
    expect(listener).not.toHaveBeenCalled();
    notify("SIGNED_OUT");
    expect(listener).toHaveBeenCalledOnce();
    stop?.();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("uses local sign-out scope", async () => {
    const harness = createHarness();

    await createSupabaseAdminAuthService(harness.client).signOut();

    expect(harness.signOut).toHaveBeenCalledWith({ scope: "local" });
  });
});
