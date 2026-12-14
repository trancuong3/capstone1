import {
  AuthApiError,
  AuthImplicitGrantRedirectError,
  type AuthChangeEvent,
  type Session,
  type SupabaseClient,
  type User,
} from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import {
  createSupabaseAuthService,
  resolveDefaultOAuthRedirectUrl,
  VIREAD_ANDROID_UA_MARKER,
} from "@/lib/supabase/auth-service";

import * as challenge from "@/lib/supabase/auth-challenge";
const providerUser: User = {
  id: "10000000-0000-4000-8000-000000000001",
  email: "parent@example.com",
  app_metadata: { provider: "email", providers: ["email"] },
  user_metadata: { display_name: "Nguyen Minh Anh" },
  aud: "authenticated",
  created_at: "2026-10-12T00:00:00Z",
  identities: [
    {
      id: "10000000-0000-4000-8000-000000000001",
      user_id: "10000000-0000-4000-8000-000000000001",
      identity_id: "20000000-0000-4000-8000-000000000001",
      provider: "email",
    },
  ],
};

const providerSession: Session = {
  access_token: "isolated-test-access-token",
  refresh_token: "isolated-test-refresh-token",
  expires_in: 3600,
  expires_at: 1_800_000_000,
  token_type: "bearer",
  user: providerUser,
};

function authError(code: string, name?: string) {
  const error = new AuthApiError("Provider error", 400, code);
  if (name) error.name = name;
  return error;
}

function createHarness() {
  let authListener:
    ((event: AuthChangeEvent, session: Session | null) => void) | undefined;

  const unsubscribe = vi.fn();
  const maybeSingle = vi.fn().mockResolvedValue({
    data: { role: "parent", active: 1 },
    error: null,
  });
  const abortSignal = vi.fn();
  const eq = vi.fn(() => ({ abortSignal, maybeSingle }));
  const select = vi.fn(() => ({ eq }));
  const from = vi.fn(() => ({ select }));
  const signUp = vi.fn<SupabaseClient["auth"]["signUp"]>().mockResolvedValue({
    data: { session: providerSession, user: providerUser },
    error: null,
  });
  const signInWithPassword = vi.fn().mockResolvedValue({
    data: { session: providerSession, user: providerUser },
    error: null,
  });
  const signInWithOAuth = vi.fn().mockResolvedValue({
    data: { provider: "google", url: "https://provider.example.com/oauth" },
    error: null,
  });
  const resetPasswordForEmail = vi.fn().mockResolvedValue({
    data: {},
    error: null,
  });
  const updateUser = vi.fn().mockResolvedValue({
    data: { user: providerUser },
    error: null,
  });
  const getSession = vi.fn().mockResolvedValue({
    data: { session: providerSession },
    error: null,
  });
  const getUser = vi.fn().mockResolvedValue({
    data: { user: providerUser },
    error: null,
  });
  const signOut = vi.fn().mockResolvedValue({ error: null });
  const initialize = vi.fn().mockResolvedValue({
    data: { session: providerSession },
    error: null,
  });
  const onAuthStateChange = vi.fn(
    (listener: (event: AuthChangeEvent, session: Session | null) => void) => {
      authListener = listener;
      return { data: { subscription: { unsubscribe } } };
    },
  );

  const client = {
    auth: {
      getSession,
      getUser,
      initialize,
      onAuthStateChange,
      resetPasswordForEmail,
      signInWithOAuth,
      signInWithPassword,
      signOut,
      signUp,
      updateUser,
    },
    from,
  } as unknown as SupabaseClient;

  return {
    abortSignal,
    client,
    emit(event: AuthChangeEvent, session: Session | null) {
      authListener?.(event, session);
    },
    eq,
    from,
    getSession,
    getUser,
    initialize,
    maybeSingle,
    onAuthStateChange,
    resetPasswordForEmail,
    select,
    signInWithOAuth,
    signInWithPassword,
    signOut,
    signUp,
    unsubscribe,
    updateUser,
  };
}

function createService(harness: ReturnType<typeof createHarness>) {
  return createSupabaseAuthService(harness.client, {
    getEmailConfirmationRedirectUrl: () =>
      "https://app.example.com/login?auth_callback=signup",
    getOAuthRedirectUrl: () => "https://app.example.com/auth/callback",
    getPasswordResetRedirectUrl: () => "https://app.example.com/reset-password",
  });
}

describe("SupabaseAuthService", () => {
  it("gửi bằng chứng CAPTCHA khi đăng nhập và dừng trước SDK nếu thử thách bị hủy", async () => {
    const harness = createHarness();
    const service = createService(harness);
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

  it("forwards the one-use captcha token for registration and recovery", async () => {
    const token = vi
      .spyOn(challenge, "getAuthCaptchaToken")
      .mockResolvedValueOnce("signup-proof")
      .mockResolvedValueOnce("reset-proof");
    try {
      const harness = createHarness();
      const service = createService(harness);
      await service.registerParent({
        displayName: "Parent",
        email: "parent@example.com",
        password: "password123",
      });
      await service.requestPasswordReset({ email: "parent@example.com" });
      expect(harness.signUp).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({ captchaToken: "signup-proof" }),
        }),
      );
      expect(harness.resetPasswordForEmail).toHaveBeenCalledWith(
        "parent@example.com",
        expect.objectContaining({ captchaToken: "reset-proof" }),
      );
    } finally {
      token.mockRestore();
    }
  });

  it("nhận ra email recovery hết hạn từ trường details của SDK", async () => {
    const harness = createHarness();
    harness.initialize.mockResolvedValue({
      data: { session: null },
      error: new AuthImplicitGrantRedirectError("fixture", {
        error: "access_denied",
        code: "otp_expired",
      }),
    });
    await expect(createService(harness).initialize()).rejects.toMatchObject({
      reason: "expired-recovery-context",
    });
  });

  it("initializes the provider only after listeners can be registered", async () => {
    const harness = createHarness();

    await createService(harness).initialize();

    expect(harness.initialize).toHaveBeenCalledOnce();
  });

  it("registers a parent without accepting a role from the client", async () => {
    const harness = createHarness();
    const service = createService(harness);

    await expect(
      service.registerParent({
        displayName: "Nguyen Minh Anh",
        email: "parent@example.com",
        password: "password123",
      }),
    ).resolves.toEqual({
      status: "authenticated",
      session: {
        expires_at: 1_800_000_000,
        user: {
          display_name: "Nguyen Minh Anh",
          email: "parent@example.com",
          id: "10000000-0000-4000-8000-000000000001",
          providers: ["email"],
        },
      },
    });
    expect(harness.signUp).toHaveBeenCalledWith({
      email: "parent@example.com",
      password: "password123",
      options: {
        data: { display_name: "Nguyen Minh Anh" },
        emailRedirectTo: "https://app.example.com/login?auth_callback=signup",
      },
    });
  });

  it("returns the email confirmation outcome when signup has no session", async () => {
    const harness = createHarness();
    harness.signUp.mockResolvedValue({
      data: { session: null, user: providerUser },
      error: null,
    });

    await expect(
      createService(harness).registerParent({
        displayName: "Nguyen Minh Anh",
        email: "parent@example.com",
        password: "password123",
      }),
    ).resolves.toEqual({
      status: "email-confirmation-required",
      session: null,
    });
  });

  it.each(["email_exists", "user_already_exists"])(
    "gives duplicate signup %s the same public outcome as pending confirmation",
    async (code) => {
      const harness = createHarness();
      harness.signUp.mockResolvedValue({
        data: { session: null, user: null },
        error: authError(code),
      });

      await expect(
        createService(harness).registerParent({
          displayName: "Nguyen Minh Anh",
          email: "parent@example.com",
          password: "password123",
        }),
      ).resolves.toEqual({
        status: "email-confirmation-required",
        session: null,
      });
      expect(harness.signUp).toHaveBeenCalledOnce();
      expect(harness.updateUser).not.toHaveBeenCalled();
      expect(harness.from).not.toHaveBeenCalled();
      expect(harness.signOut).not.toHaveBeenCalled();
    },
  );

  it("handles an obfuscated confirmed-account response without mutating the user", async () => {
    const harness = createHarness();
    const obfuscatedUser: User = { ...providerUser, identities: [] };
    const before = structuredClone(obfuscatedUser);
    harness.signUp.mockResolvedValue({
      data: { session: null, user: obfuscatedUser },
      error: null,
    });

    await expect(
      createService(harness).registerParent({
        displayName: "Nguyen Minh Anh",
        email: "parent@example.com",
        password: "password123",
      }),
    ).resolves.toEqual({
      status: "email-confirmation-required",
      session: null,
    });
    expect(obfuscatedUser).toEqual(before);
    expect(harness.updateUser).not.toHaveBeenCalled();
    expect(harness.from).not.toHaveBeenCalled();
    expect(harness.signOut).not.toHaveBeenCalled();
  });

  it("rejects a signup response with neither user nor session", async () => {
    const harness = createHarness();
    harness.signUp.mockResolvedValue({
      data: { session: null, user: null },
      error: null,
    });

    await expect(
      createService(harness).registerParent({
        displayName: "Nguyen Minh Anh",
        email: "parent@example.com",
        password: "password123",
      }),
    ).rejects.toMatchObject({ reason: "unexpected" });
  });

  it("keeps the confirmation flow for an existing unconfirmed email identity", async () => {
    const harness = createHarness();
    harness.signUp.mockResolvedValue({
      data: {
        session: null,
        user: { ...providerUser, created_at: "2026-09-01T00:00:00Z" },
      },
      error: null,
    });

    await expect(
      createService(harness).registerParent({
        displayName: "Nguyen Minh Anh",
        email: "parent@example.com",
        password: "password123",
      }),
    ).resolves.toEqual({
      status: "email-confirmation-required",
      session: null,
    });
    expect(harness.updateUser).not.toHaveBeenCalled();
    expect(harness.from).not.toHaveBeenCalled();
  });

  it("does not classify an omitted optional identities field as a duplicate", async () => {
    const harness = createHarness();
    harness.signUp.mockResolvedValue({
      data: {
        session: null,
        user: { ...providerUser, identities: undefined },
      },
      error: null,
    });

    await expect(
      createService(harness).registerParent({
        displayName: "Nguyen Minh Anh",
        email: "parent@example.com",
        password: "password123",
      }),
    ).resolves.toMatchObject({ status: "email-confirmation-required" });
  });

  it("sanitizes a rejected signup transport request", async () => {
    const harness = createHarness();
    harness.signUp.mockRejectedValue(new Error("sensitive transport details"));

    await expect(
      createService(harness).registerParent({
        displayName: "Nguyen Minh Anh",
        email: "parent@example.com",
        password: "password123",
      }),
    ).rejects.toMatchObject({
      reason: "unexpected",
      message: "The authentication provider could not complete the request.",
    });
  });

  it("rejects a signup server error without treating it as pending confirmation", async () => {
    const harness = createHarness();
    harness.signUp.mockResolvedValue({
      data: { session: null, user: null },
      error: authError("unexpected_failure"),
    });

    await expect(
      createService(harness).registerParent({
        displayName: "Nguyen Minh Anh",
        email: "parent@example.com",
        password: "password123",
      }),
    ).rejects.toMatchObject({ reason: "unexpected" });
  });

  it.each(["email_address_invalid", "validation_failed", "weak_password"])(
    "maps registration validation code %s without exposing raw errors",
    async (code) => {
      const harness = createHarness();
      harness.signUp.mockResolvedValue({
        data: { session: null, user: null },
        error: authError(code),
      });

      await expect(
        createService(harness).registerParent({
          displayName: "Nguyen Minh Anh",
          email: "parent@example.com",
          password: "short",
        }),
      ).rejects.toMatchObject({ reason: "registration-validation" });
    },
  );

  it.each(["invalid_credentials", "email_not_confirmed", "user_not_found"])(
    "maps %s to the same safe sign-in failure",
    async (code) => {
      const harness = createHarness();
      harness.signInWithPassword.mockResolvedValue({
        data: { session: null, user: null },
        error: authError(code),
      });

      await expect(
        createService(harness).signIn({
          email: "parent@example.com",
          password: "wrong-password",
        }),
      ).rejects.toMatchObject({ reason: "invalid-credentials" });
    },
  );

  it("signs in with password and returns a safe session snapshot", async () => {
    const harness = createHarness();

    await expect(
      createService(harness).signIn({
        email: "parent@example.com",
        password: "password123",
      }),
    ).resolves.toMatchObject({ user: { id: providerUser.id } });
    expect(harness.signInWithPassword).toHaveBeenCalledWith({
      email: "parent@example.com",
      password: "password123",
    });
  });

  it("maps the current session and verified current user", async () => {
    const harness = createHarness();
    const service = createService(harness);

    await expect(service.getSession()).resolves.toMatchObject({
      user: { id: providerUser.id },
    });
    await expect(service.getCurrentUser()).resolves.toEqual({
      display_name: "Nguyen Minh Anh",
      email: "parent@example.com",
      id: providerUser.id,
      providers: ["email"],
    });
  });

  it.each(["google", "facebook"] as const)(
    "maps the %s account name but ignores provider avatar metadata",
    async (provider) => {
      const harness = createHarness();
      const oauthUser: User = {
        ...providerUser,
        app_metadata: { provider, providers: [provider] },
        user_metadata: {
          display_name: "Nguyen Minh Anh",
          full_name: "Nguyen Minh Anh",
          avatar_url: "https://provider.example/avatar.jpg",
          picture: "https://provider.example/picture.jpg",
        },
      };
      harness.getUser.mockResolvedValue({
        data: { user: oauthUser },
        error: null,
      });

      await expect(createService(harness).getCurrentUser()).resolves.toEqual({
        display_name: "Nguyen Minh Anh",
        email: "parent@example.com",
        id: providerUser.id,
        providers: [provider, "email"],
      });
    },
  );

  it("returns null when there is no current session or authenticated user", async () => {
    const harness = createHarness();
    harness.getSession.mockResolvedValue({
      data: { session: null },
      error: null,
    });
    harness.getUser.mockResolvedValue({
      data: { user: null },
      error: null,
    });
    const service = createService(harness);

    await expect(service.getSession()).resolves.toBeNull();
    await expect(service.getCurrentUser()).resolves.toBeNull();
    await expect(service.getCurrentRole()).resolves.toBeNull();
  });

  it("reads and validates the application role from the authenticated profile", async () => {
    const harness = createHarness();

    await expect(createService(harness).getCurrentRole()).resolves.toBe(
      "parent",
    );
    expect(harness.from).toHaveBeenCalledWith("profiles");
    expect(harness.select).toHaveBeenCalledWith("role, active");
    expect(harness.eq).toHaveBeenCalledWith("id", providerUser.id);
  });

  it.each([0, false])(
    "reports an explicitly disabled profile (%s) only after sign-in",
    async (active) => {
      const harness = createHarness();
      const service = createService(harness);
      harness.maybeSingle.mockResolvedValue({
        data: { role: "parent", active },
        error: null,
      });
      await service.signIn({
        email: "parent@example.com",
        password: "new-password",
      });
      await expect(service.getCurrentRole()).rejects.toMatchObject({
        reason: "inactive-profile",
      });
      expect(harness.eq).toHaveBeenCalledWith("id", providerUser.id);
      expect(harness.signOut).toHaveBeenCalledWith({ scope: "local" });
    },
  );

  it("fails closed and signs out locally when the profile role is missing", async () => {
    const harness = createHarness();
    harness.maybeSingle.mockResolvedValue({ data: null, error: null });

    await expect(createService(harness).getCurrentRole()).rejects.toMatchObject(
      { reason: "unexpected" },
    );
    expect(harness.signOut).toHaveBeenCalledWith({ scope: "local" });
  });

  it.each([
    ["google", "openid email profile"],
    ["facebook", "email"],
  ] as const)(
    "starts %s OAuth with the expected scopes and app callback",
    async (provider, scopes) => {
      const harness = createHarness();

      await expect(
        createService(harness).signInWithOAuth(provider),
      ).resolves.toBeUndefined();

      expect(harness.signInWithOAuth).toHaveBeenCalledWith({
        provider,
        options: {
          redirectTo: "https://app.example.com/auth/callback",
          scopes,
        },
      });
    },
  );

  it("uses RFC 8252 loopback callback with nonce inside ViReadAndroid WebView and web origin on browsers", () => {
    const webUrl = resolveDefaultOAuthRedirectUrl(
      "https://192.168.1.4:8443",
      "Mozilla/5.0 (Linux; Android 16) Chrome/131.0.0.0 Mobile Safari/537.36",
    );
    expect(webUrl).toBe("https://192.168.1.4:8443/auth/callback");

    const androidUrl = resolveDefaultOAuthRedirectUrl(
      "https://192.168.1.4:8443",
      `Mozilla/5.0 (Linux; Android 16; wv) Mobile Safari/537.36 ${VIREAD_ANDROID_UA_MARKER}1.0`,
    );
    const parsed = new URL(androidUrl);
    expect(parsed.origin).toBe("http://127.0.0.1:3000");
    expect(parsed.pathname).toBe("/auth/callback");
    expect(parsed.searchParams.get("viread_nonce") ?? "").toMatch(
      /^[A-Za-z0-9_-]{16,128}$/,
    );
  });

  it("sanitizes provider OAuth errors", async () => {
    const harness = createHarness();
    harness.signInWithOAuth.mockResolvedValue({
      data: { provider: "facebook", url: null },
      error: authError("provider_disabled"),
    });

    await expect(
      createService(harness).signInWithOAuth("facebook"),
    ).rejects.toMatchObject({
      reason: "unexpected",
      message: "The authentication provider could not complete the request.",
    });
  });

  it("sends a non-enumerating password recovery request to the configured URL", async () => {
    const harness = createHarness();

    await createService(harness).requestPasswordReset({
      email: "parent@example.com",
    });

    expect(harness.resetPasswordForEmail).toHaveBeenCalledWith(
      "parent@example.com",
      { redirectTo: "https://app.example.com/reset-password" },
    );
  });

  it.each([
    ["session_expired", "expired-recovery-context"],
    ["bad_code_verifier", "invalid-recovery-context"],
  ] as const)("maps %s during password reset", async (code, reason) => {
    const harness = createHarness();
    const service = createService(harness);
    service.onAuthStateChange(() => undefined);
    harness.emit("PASSWORD_RECOVERY", providerSession);
    harness.updateUser.mockResolvedValue({
      data: { user: null },
      error: authError(code),
    });

    await expect(
      service.resetPassword({ newPassword: "new-password" }),
    ).rejects.toMatchObject({ reason });
  });

  it("clears recovery authority after a failed password update", async () => {
    const harness = createHarness();
    const service = createService(harness);
    service.onAuthStateChange(() => undefined);
    harness.emit("PASSWORD_RECOVERY", providerSession);
    harness.updateUser.mockResolvedValue({
      data: { user: null },
      error: authError("bad_code_verifier"),
    });

    await expect(
      service.resetPassword({ newPassword: "new-password" }),
    ).rejects.toMatchObject({ reason: "invalid-recovery-context" });
    harness.updateUser.mockResolvedValue({
      data: { user: providerUser },
      error: null,
    });
    await expect(
      service.resetPassword({ newPassword: "another-password" }),
    ).rejects.toMatchObject({ reason: "invalid-recovery-context" });
    expect(harness.updateUser).toHaveBeenCalledOnce();
  });

  it("maps an expired recovery session while verifying the current user", async () => {
    const harness = createHarness();
    const service = createService(harness);
    service.onAuthStateChange(() => undefined);
    harness.emit("PASSWORD_RECOVERY", providerSession);
    harness.getUser.mockResolvedValue({
      data: { user: null },
      error: authError("session_expired"),
    });

    await expect(
      service.resetPassword({ newPassword: "new-password" }),
    ).rejects.toMatchObject({ reason: "expired-recovery-context" });
    expect(harness.updateUser).not.toHaveBeenCalled();
  });

  it("blocks password updates without a verified recovery event", async () => {
    const harness = createHarness();

    await expect(
      createService(harness).resetPassword({ newPassword: "new-password" }),
    ).rejects.toMatchObject({ reason: "invalid-recovery-context" });
    expect(harness.updateUser).not.toHaveBeenCalled();
  });

  it("reports a saved password without promising access to a disabled profile", async () => {
    const harness = createHarness();
    const service = createService(harness);
    service.onAuthStateChange(() => undefined);
    harness.emit("PASSWORD_RECOVERY", providerSession);
    harness.maybeSingle.mockResolvedValue({
      data: { role: "parent", active: 0 },
      error: null,
    });

    await expect(
      service.resetPassword({ newPassword: "new-password" }),
    ).resolves.toBe("updated-inactive");
    expect(harness.updateUser).toHaveBeenCalledOnce();
    expect(harness.abortSignal).toHaveBeenCalledOnce();
    expect(harness.eq).toHaveBeenCalledWith("id", providerUser.id);
    expect(harness.signOut).toHaveBeenCalledWith({ scope: "local" });
    await expect(
      service.resetPassword({ newPassword: "other-password" }),
    ).rejects.toMatchObject({ reason: "invalid-recovery-context" });
    expect(harness.updateUser).toHaveBeenCalledOnce();
  });

  it("does not sign out another account that signs in while the recovery profile loads", async () => {
    const harness = createHarness();
    const service = createService(harness);
    service.onAuthStateChange(() => undefined);
    harness.emit("PASSWORD_RECOVERY", providerSession);
    const pending = Promise.withResolvers<unknown>();
    harness.maybeSingle.mockReturnValueOnce(pending.promise);
    const reset = service.resetPassword({ newPassword: "new-password" });
    await vi.waitFor(() => expect(harness.maybeSingle).toHaveBeenCalledOnce());
    harness.emit("SIGNED_IN", {
      ...providerSession,
      user: { ...providerUser, id: "different-account" },
    });
    pending.resolve({ data: { role: "parent", active: 0 }, error: null });
    await expect(reset).resolves.toBe("updated");
    expect(harness.signOut).not.toHaveBeenCalled();
  });

  it("preserves reset success and clears the session if the profile cannot be read", async () => {
    const harness = createHarness();
    const service = createService(harness);
    service.onAuthStateChange(() => undefined);
    harness.emit("PASSWORD_RECOVERY", providerSession);
    harness.maybeSingle.mockRejectedValue(new Error("network unavailable"));
    await expect(
      service.resetPassword({ newPassword: "new-password" }),
    ).resolves.toBe("updated");
    expect(harness.signOut).toHaveBeenCalledWith({ scope: "local" });
  });

  it("binds password recovery to the user from the recovery event", async () => {
    const harness = createHarness();
    const service = createService(harness);
    service.onAuthStateChange(() => undefined);
    harness.emit("PASSWORD_RECOVERY", providerSession);

    await expect(
      service.resetPassword({ newPassword: "new-password" }),
    ).resolves.toBe("updated");
    expect(harness.getUser).toHaveBeenCalled();
    expect(harness.updateUser).toHaveBeenCalledWith({
      password: "new-password",
    });
    expect(harness.signOut).toHaveBeenCalledWith({ scope: "local" });
  });

  it("keeps reset successful when post-update local sign-out fails", async () => {
    const harness = createHarness();
    const service = createService(harness);
    service.onAuthStateChange(() => undefined);
    harness.emit("PASSWORD_RECOVERY", providerSession);
    harness.signOut.mockResolvedValue({
      error: authError("unexpected_failure"),
    });

    await expect(
      service.resetPassword({ newPassword: "new-password" }),
    ).resolves.toBe("updated");
    expect(harness.updateUser).toHaveBeenCalledWith({
      password: "new-password",
    });
  });

  it("rejects recovery when the current session belongs to another user", async () => {
    const harness = createHarness();
    const service = createService(harness);
    service.onAuthStateChange(() => undefined);
    harness.emit("PASSWORD_RECOVERY", providerSession);
    harness.getUser.mockResolvedValue({
      data: {
        user: { ...providerUser, id: "another-user-id" },
      },
      error: null,
    });

    await expect(
      service.resetPassword({ newPassword: "new-password" }),
    ).rejects.toMatchObject({ reason: "invalid-recovery-context" });
    expect(harness.updateUser).not.toHaveBeenCalled();
  });

  it("clears recovery authority after an ordinary sign-in event", async () => {
    const harness = createHarness();
    const service = createService(harness);
    service.onAuthStateChange(() => undefined);
    harness.emit("PASSWORD_RECOVERY", providerSession);
    harness.emit("SIGNED_IN", providerSession);

    await expect(
      service.resetPassword({ newPassword: "new-password" }),
    ).rejects.toMatchObject({ reason: "invalid-recovery-context" });
    expect(harness.updateUser).not.toHaveBeenCalled();
  });

  it("clears recovery authority on explicit sign-out", async () => {
    const harness = createHarness();
    const service = createService(harness);
    service.onAuthStateChange(() => undefined);
    harness.emit("PASSWORD_RECOVERY", providerSession);

    await service.signOut();

    await expect(
      service.resetPassword({ newPassword: "new-password" }),
    ).rejects.toMatchObject({ reason: "invalid-recovery-context" });
    expect(harness.updateUser).not.toHaveBeenCalled();
  });

  it("changes a password after isolated reauthentication without replacing the active session", async () => {
    const harness = createHarness();
    const isolatedSignIn = vi.fn().mockResolvedValue({
      data: { session: providerSession, user: providerUser },
      error: null,
    });
    const isolatedSignOut = vi.fn().mockResolvedValue({ error: null });
    const isolatedClient = {
      auth: {
        signInWithPassword: isolatedSignIn,
        signOut: isolatedSignOut,
      },
    } as unknown as SupabaseClient;
    const service = createSupabaseAuthService(harness.client, {
      getEmailConfirmationRedirectUrl: () =>
        "https://app.example.com/login?auth_callback=signup",
      getOAuthRedirectUrl: () => "https://app.example.com/auth/callback",
      getPasswordResetRedirectUrl: () =>
        "https://app.example.com/reset-password",
      createReauthenticationClient: () => isolatedClient,
    });

    await service.changePassword({
      currentPassword: "old-password",
      newPassword: "new-password",
    });

    expect(isolatedSignIn).toHaveBeenCalledWith({
      email: "parent@example.com",
      password: "old-password",
    });
    expect(isolatedSignOut).toHaveBeenCalledWith({ scope: "local" });
    expect(harness.updateUser).toHaveBeenCalledWith({
      password: "new-password",
    });
    expect(harness.signInWithPassword).not.toHaveBeenCalled();
    expect(harness.signOut).not.toHaveBeenCalled();
  });

  it("rejects reauthentication when its authenticated user is different", async () => {
    const harness = createHarness();
    const otherUser = { ...providerUser, id: "another-user-id" };
    const isolatedSignIn = vi.fn().mockResolvedValue({
      data: {
        session: { ...providerSession, user: otherUser },
        user: otherUser,
      },
      error: null,
    });
    const isolatedSignOut = vi.fn().mockResolvedValue({ error: null });
    const isolatedClient = {
      auth: { signInWithPassword: isolatedSignIn, signOut: isolatedSignOut },
    } as unknown as SupabaseClient;
    const service = createSupabaseAuthService(harness.client, {
      createReauthenticationClient: () => isolatedClient,
    });

    await expect(
      service.changePassword({
        currentPassword: "old-password",
        newPassword: "new-password",
      }),
    ).rejects.toMatchObject({ reason: "invalid-credentials" });

    expect(harness.updateUser).not.toHaveBeenCalled();
    expect(isolatedSignOut).toHaveBeenCalledWith({ scope: "local" });
  });

  it("does not update the password when the active user changes during reauthentication", async () => {
    const harness = createHarness();
    harness.getUser
      .mockResolvedValueOnce({ data: { user: providerUser }, error: null })
      .mockResolvedValueOnce({
        data: { user: { ...providerUser, id: "another-user-id" } },
        error: null,
      });
    const isolatedSignIn = vi.fn().mockResolvedValue({
      data: { session: providerSession, user: providerUser },
      error: null,
    });
    const isolatedSignOut = vi.fn().mockResolvedValue({ error: null });
    const isolatedClient = {
      auth: { signInWithPassword: isolatedSignIn, signOut: isolatedSignOut },
    } as unknown as SupabaseClient;
    const service = createSupabaseAuthService(harness.client, {
      createReauthenticationClient: () => isolatedClient,
    });

    await expect(
      service.changePassword({
        currentPassword: "old-password",
        newPassword: "new-password",
      }),
    ).rejects.toMatchObject({ reason: "unexpected" });

    expect(harness.updateUser).not.toHaveBeenCalled();
  });

  it("handles wrong current credentials without signing out of the active session", async () => {
    const harness = createHarness();
    const isolatedSignIn = vi.fn().mockResolvedValue({
      data: { session: null, user: null },
      error: authError("invalid_credentials"),
    });
    const isolatedSignOut = vi.fn().mockResolvedValue({ error: null });
    const isolatedClient = {
      auth: { signInWithPassword: isolatedSignIn, signOut: isolatedSignOut },
    } as unknown as SupabaseClient;
    const service = createSupabaseAuthService(harness.client, {
      createReauthenticationClient: () => isolatedClient,
    });

    await expect(
      service.changePassword({
        currentPassword: "wrong-password",
        newPassword: "new-password",
      }),
    ).rejects.toMatchObject({ reason: "invalid-credentials" });

    expect(harness.updateUser).not.toHaveBeenCalled();
    expect(harness.signOut).not.toHaveBeenCalled();
  });

  it("uses local sign-out scope", async () => {
    const harness = createHarness();

    await createService(harness).signOut();

    expect(harness.signOut).toHaveBeenCalledWith({ scope: "local" });
  });

  it("sanitizes thrown provider failures", async () => {
    const harness = createHarness();
    harness.signInWithPassword.mockRejectedValue(
      new Error("sensitive transport details"),
    );

    await expect(
      createService(harness).signIn({
        email: "parent@example.com",
        password: "password123",
      }),
    ).rejects.toMatchObject({
      reason: "unexpected",
      message: "The authentication provider could not complete the request.",
    });
  });

  it("maps auth-state sessions synchronously and exposes cleanup", () => {
    const harness = createHarness();
    const listener = vi.fn();
    const unsubscribe = createService(harness).onAuthStateChange(listener);

    harness.emit("SIGNED_IN", providerSession);
    expect(listener).toHaveBeenCalledWith(
      "SIGNED_IN",
      expect.objectContaining({
        user: expect.objectContaining({ id: providerUser.id }),
      }),
    );

    harness.emit("PASSWORD_RECOVERY", providerSession);
    expect(listener).toHaveBeenLastCalledWith(
      "PASSWORD_RECOVERY",
      expect.any(Object),
    );

    unsubscribe();
    expect(harness.unsubscribe).toHaveBeenCalledOnce();
  });
});
