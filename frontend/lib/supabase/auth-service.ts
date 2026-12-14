"use client";

import {
  createClient,
  isAuthImplicitGrantRedirectError,
} from "@supabase/supabase-js";
import type {
  AuthError,
  Session,
  SupabaseClient,
  User,
} from "@supabase/supabase-js";

import { AuthServiceError, type AuthService } from "@/lib/api/auth-service";
import { wipeOfflineAccountData } from "@/lib/offline/offline-hygiene";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { getSupabasePublicConfig } from "@/lib/supabase/config";
import type {
  AuthSessionSnapshot,
  AuthUserSnapshot,
  ParentRegistrationResult,
} from "@/types/auth";
import {
  getAuthCaptchaToken,
  passwordCaptchaOptions,
} from "@/lib/supabase/auth-challenge";
import { readProfileRole } from "@/lib/auth/profile-role";

interface SupabaseAuthServiceOptions {
  getOAuthRedirectUrl?: () => string;
  getEmailConfirmationRedirectUrl?: () => string;
  getPasswordResetRedirectUrl?: () => string;
  createReauthenticationClient?: () => SupabaseClient;
}

const registrationValidationCodes = new Set([
  "email_address_invalid",
  "validation_failed",
  "weak_password",
]);

const duplicateRegistrationCodes = new Set([
  "email_exists",
  "user_already_exists",
]);

const invalidCredentialCodes = new Set([
  "email_not_confirmed",
  "invalid_credentials",
  "user_banned",
  "user_not_found",
]);

const expiredRecoveryCodes = new Set([
  "flow_state_expired",
  "otp_expired",
  "session_expired",
]);

const invalidRecoveryCodes = new Set([
  "bad_code_verifier",
  "bad_jwt",
  "flow_state_not_found",
  "no_authorization",
  "refresh_token_already_used",
  "refresh_token_not_found",
  "session_not_found",
]);

const unauthenticatedCodes = new Set([
  "bad_jwt",
  "no_authorization",
  "session_expired",
  "session_not_found",
]);

const invalidRecoveryErrorNames = new Set([
  "AuthPKCECodeVerifierMissingError",
  "AuthPKCEGrantCodeExchangeError",
  "AuthSessionMissingError",
]);

function unexpectedAuthError() {
  return new AuthServiceError(
    "unexpected",
    "The authentication provider could not complete the request.",
  );
}

function invalidRecoveryContextError() {
  return new AuthServiceError(
    "invalid-recovery-context",
    "The password recovery context is invalid.",
  );
}

/** Quy đổi lỗi từ Supabase thành nhóm lỗi mà biểu mẫu đăng ký biết cách hiển thị. */
function mapRegistrationError(error: AuthError) {
  if (registrationValidationCodes.has(error.code ?? "")) {
    return new AuthServiceError(
      "registration-validation",
      "The registration payload was rejected.",
    );
  }

  return unexpectedAuthError();
}

/** Gom các trường hợp thông tin đăng nhập bị từ chối thành thông báo chung cho người dùng. */
function mapSignInError(error: AuthError) {
  if (invalidCredentialCodes.has(error.code ?? "")) {
    return new AuthServiceError(
      "invalid-credentials",
      "The supplied credentials were rejected.",
    );
  }

  return unexpectedAuthError();
}

function mapRecoveryError(error: AuthError) {
  // SDK đặt mã lỗi của liên kết email trong details, kể cả khi client dùng PKCE.
  const code = isAuthImplicitGrantRedirectError(error)
    ? error.details?.code
    : error.code;
  if (expiredRecoveryCodes.has(code ?? "")) {
    return new AuthServiceError(
      "expired-recovery-context",
      "The password recovery context has expired.",
    );
  }

  if (
    invalidRecoveryCodes.has(code ?? "") ||
    invalidRecoveryErrorNames.has(error.name)
  ) {
    return invalidRecoveryContextError();
  }

  return unexpectedAuthError();
}

/** Chuẩn hóa dữ liệu tài khoản của Supabase thành cấu trúc dùng chung ở giao diện. */
function mapUser(user: User): AuthUserSnapshot {
  const displayName = [
    user.user_metadata.display_name,
    user.user_metadata.full_name,
    user.user_metadata.name,
  ].find(
    (value): value is string =>
      typeof value === "string" && Boolean(value.trim()),
  );
  const metadataProviders = user.app_metadata.providers;
  const identityProviders =
    user.identities?.map((identity) => identity.provider) ?? [];
  const providers = Array.from(
    new Set(
      [
        ...(Array.isArray(metadataProviders) ? metadataProviders : []),
        ...identityProviders,
        ...(typeof user.app_metadata.provider === "string"
          ? [user.app_metadata.provider]
          : []),
      ].filter(
        (provider): provider is string =>
          typeof provider === "string" && provider.trim().length > 0,
      ),
    ),
  );
  return {
    id: user.id,
    email: user.email ?? null,
    display_name: displayName?.trim() || null,
    providers,
  };
}

/** Chỉ đưa thông tin người dùng và hạn phiên vào snapshot dùng cho trạng thái giao diện. */
function mapSession(session: Session): AuthSessionSnapshot {
  return {
    user: mapUser(session.user),
    expires_at: session.expires_at ?? null,
  };
}

export const VIREAD_ANDROID_UA_MARKER = "ViReadAndroid/";
const ANDROID_OAUTH_LOOPBACK_CALLBACK = "http://127.0.0.1:3000/auth/callback";

function generateOAuthLoopbackNonce(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (typeof randomUuid === "string" && randomUuid.length >= 16) {
    return randomUuid.replace(/-/g, "");
  }
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}00000000`;
}

/** Chọn địa chỉ nhận kết quả OAuth cho web hoặc luồng quay về ứng dụng Android. */
export function resolveDefaultOAuthRedirectUrl(
  origin: string,
  userAgent: string,
  nonce?: string,
): string {
  if (userAgent.includes(VIREAD_ANDROID_UA_MARKER)) {
    const safeNonce = (nonce ?? generateOAuthLoopbackNonce()).trim();
    const url = new URL(ANDROID_OAUTH_LOOPBACK_CALLBACK);
    url.searchParams.set("viread_nonce", safeNonce);
    return url.toString();
  }
  return new URL("/auth/callback", origin).toString();
}

function defaultOAuthRedirectUrl() {
  if (typeof window === "undefined") {
    throw unexpectedAuthError();
  }

  return resolveDefaultOAuthRedirectUrl(
    window.location.origin,
    window.navigator?.userAgent ?? "",
  );
}

function defaultPasswordResetRedirectUrl() {
  if (typeof window === "undefined") {
    throw unexpectedAuthError();
  }

  return new URL("/reset-password", window.location.origin).toString();
}

// Sau xác nhận email, LoginForm nhận lại phiên tại /login. OAuth đi qua /auth/callback để
// đổi mã, còn khôi phục mật khẩu có màn hình riêng.
function defaultEmailConfirmationRedirectUrl() {
  if (typeof window === "undefined") {
    throw unexpectedAuthError();
  }

  return new URL(
    "/login?auth_callback=signup",
    window.location.origin,
  ).toString();
}

/** Tạo client riêng để kiểm tra lại mật khẩu cũ khi người dùng muốn đổi mật khẩu. */
function createIsolatedReauthenticationClient(): SupabaseClient {
  const { url, publishableKey } = getSupabasePublicConfig();

  // Kiểm tra lại mật khẩu mà không thay phiên đang đăng nhập của trình duyệt.
  return createClient(url, publishableKey, {
    auth: {
      autoRefreshToken: false,
      detectSessionInUrl: false,
      persistSession: false,
    },
  });
}

async function runProviderOperation<T>(
  operation: () => PromiseLike<T>,
): Promise<T> {
  try {
    return await operation();
  } catch {
    throw unexpectedAuthError();
  }
}

/**
 * Cài đặt các nghiệp vụ xác thực bằng Supabase Auth.
 * Biểu mẫu gọi service này để đăng ký, đăng nhập, khôi phục mật khẩu và theo dõi phiên.
 */
export function createSupabaseAuthService(
  supabase: SupabaseClient = createBrowserSupabaseClient(),
  options: SupabaseAuthServiceOptions = {},
): AuthService {
  const getOAuthRedirectUrl =
    options.getOAuthRedirectUrl ?? defaultOAuthRedirectUrl;
  const getPasswordResetRedirectUrl =
    options.getPasswordResetRedirectUrl ?? defaultPasswordResetRedirectUrl;
  const getEmailConfirmationRedirectUrl =
    options.getEmailConfirmationRedirectUrl ??
    defaultEmailConfirmationRedirectUrl;
  const createReauthenticationClient =
    options.createReauthenticationClient ??
    createIsolatedReauthenticationClient;
  let recoveryUserId: string | null = null;

  const signOutQuietly = async (
    parentAccountId?: string | null,
    reason: "inactive_profile" | "auth_clear" = "inactive_profile",
  ) => {
    void wipeOfflineAccountData({
      parentAccountId: parentAccountId ?? null,
      reason,
    }).catch(() => undefined);
    try {
      await supabase.auth.signOut({ scope: "local" });
    } catch {
      // Nếu dọn phiên thất bại, vẫn giữ nguyên lỗi phân quyền ban đầu.
    }
  };

  return {
    async initialize() {
      const { error } = await runProviderOperation(() =>
        supabase.auth.initialize(),
      );

      if (error) throw mapRecoveryError(error);
    },

    /**
     * Đăng ký email/mật khẩu và tên hiển thị qua Supabase.
     * Kết quả phân biệt tài khoản cần xác nhận email với tài khoản đã có phiên đăng nhập.
     */
    async registerParent(input): Promise<ParentRegistrationResult> {
      let emailRedirectTo: string;

      try {
        emailRedirectTo = getEmailConfirmationRedirectUrl();
      } catch {
        throw unexpectedAuthError();
      }

      // Chỉ gửi tên hiển thị trong metadata đăng ký.
      // Vai trò truy cập sẽ được kiểm tra qua profiles sau khi có tài khoản.
      const { data, error } = await runProviderOperation(async () =>
        supabase.auth.signUp({
          email: input.email,
          password: input.password,
          options: {
            data: {
              display_name: input.displayName,
            },
            emailRedirectTo,
            captchaToken: await getAuthCaptchaToken(),
          },
        }),
      );

      if (error) {
        if (duplicateRegistrationCodes.has(error.code ?? "")) {
          // Giữ cùng phản hồi công khai cho email mới và email đã xác nhận.
          return { status: "email-confirmation-required", session: null };
        }

        throw mapRegistrationError(error);
      }

      // Provider có thể trả user ẩn danh với identities rỗng cho email trùng.
      // Chỉ dùng phiên thật khi provider trả về user nhất quán.
      if (
        !data.user ||
        (data.session &&
          (data.user.identities?.length === 0 ||
            data.session.user.id !== data.user.id))
      ) {
        throw unexpectedAuthError();
      }

      // Không có phiên để đọc profiles ở nhánh chờ email. Chỉ trả trạng thái để màn hình
      // đăng ký hướng dẫn phụ huynh kiểm tra hộp thư.
      // Phản hồi có thông tin người dùng nhưng chưa cấp phiên được đưa về cùng hướng dẫn xác
      // nhận email. Biểu mẫu chưa được mở bước tạo bé.
      if (!data.session) {
        return {
          status: "email-confirmation-required",
          session: null,
        };
      }

      return {
        status: "authenticated",
        session: mapSession(data.session),
      };
    },

    /** Xác thực email và mật khẩu, sau đó trả snapshot của phiên vừa được Supabase cấp. */
    async signIn(request) {
      const { data, error } = await runProviderOperation(async () =>
        supabase.auth.signInWithPassword({
          email: request.email,
          password: request.password,
          ...(await passwordCaptchaOptions()),
        }),
      );

      if (error) throw mapSignInError(error);
      if (!data.session) throw unexpectedAuthError();

      return mapSession(data.session);
    },

    /** Bắt đầu đăng nhập Google/Facebook với quyền truy cập email và địa chỉ callback. */
    async signInWithOAuth(provider) {
      let redirectTo: string;

      try {
        redirectTo = getOAuthRedirectUrl();
      } catch {
        throw unexpectedAuthError();
      }

      // Yêu cầu nhà cung cấp chia sẻ email để bước quay về xác định tài khoản và tra hồ sơ ứng
      // dụng.
      const scopes = provider === "facebook" ? "email" : "openid email profile";
      const { error } = await runProviderOperation(() =>
        supabase.auth.signInWithOAuth({
          provider,
          options: {
            redirectTo,
            scopes,
          },
        }),
      );

      if (error) throw unexpectedAuthError();
    },

    /** Gửi email khôi phục có liên kết đưa người dùng về trang đặt lại mật khẩu. */
    async requestPasswordReset(request) {
      let redirectTo: string;

      try {
        redirectTo = getPasswordResetRedirectUrl();
      } catch {
        throw unexpectedAuthError();
      }

      const { error } = await runProviderOperation(async () =>
        supabase.auth.resetPasswordForEmail(request.email, {
          redirectTo,
          captchaToken: await getAuthCaptchaToken(),
        }),
      );

      if (error) throw unexpectedAuthError();
    },

    /**
     * Kiểm tra mật khẩu cũ trên client riêng rồi cập nhật mật khẩu của đúng tài khoản đang mở.
     * Kiểm tra lại ID trước lúc ghi để xử lý trường hợp người dùng đổi tài khoản giữa chừng.
     */
    async changePassword(request) {
      const { data: activeUserData, error: activeUserError } =
        await runProviderOperation(() => supabase.auth.getUser());

      if (
        activeUserError ||
        !activeUserData.user?.id ||
        !activeUserData.user.email
      ) {
        throw new AuthServiceError(
          "invalid-credentials",
          "The supplied credentials were rejected.",
        );
      }

      const activeUserId = activeUserData.user.id;
      const activeEmail = activeUserData.user.email;
      let isolatedClient: SupabaseClient | null = null;

      try {
        try {
          isolatedClient = createReauthenticationClient();
        } catch {
          throw unexpectedAuthError();
        }

        const { data: reauthenticatedData, error: reauthenticationError } =
          await runProviderOperation(async () =>
            isolatedClient!.auth.signInWithPassword({
              email: activeEmail,
              password: request.currentPassword,
              ...(await passwordCaptchaOptions()),
            }),
          );

        if (reauthenticationError) {
          throw mapSignInError(reauthenticationError);
        }

        // Khóa thao tác đổi mật khẩu vào đúng người đã mở biểu mẫu, kể cả khi có một phiên
        // khác vừa đăng nhập trên thiết bị.
        if (reauthenticatedData.user?.id !== activeUserId) {
          throw new AuthServiceError(
            "invalid-credentials",
            "The supplied credentials were rejected.",
          );
        }

        // Xác nhận phiên trên trình duyệt vẫn thuộc tài khoản yêu cầu đổi mật khẩu.
        // Sau khi xác thực lại bằng client riêng, đọc lại tài khoản đang mở. Nếu người dùng đã
        // đổi phiên giữa chừng thì dừng trước khi ghi mật khẩu.
        const { data: currentUserData, error: currentUserError } =
          await runProviderOperation(() => supabase.auth.getUser());

        if (currentUserError || currentUserData.user?.id !== activeUserId) {
          throw unexpectedAuthError();
        }

        const { error: updateError } = await runProviderOperation(() =>
          supabase.auth.updateUser({ password: request.newPassword }),
        );

        if (updateError) throw unexpectedAuthError();
      } finally {
        if (isolatedClient) {
          try {
            await isolatedClient.auth.signOut({ scope: "local" });
          } catch {
            // Chỉ dọn phiên riêng dùng để kiểm tra lại mật khẩu.
          }
        }
      }
    },

    /** Chỉ đổi mật khẩu khi phiên hiện tại khớp với người dùng của sự kiện PASSWORD_RECOVERY. */
    async resetPassword(request) {
      if (!recoveryUserId) throw invalidRecoveryContextError();

      const { data: userData, error: userError } = await runProviderOperation(
        () => supabase.auth.getUser(),
      );

      if (userError) {
        recoveryUserId = null;
        throw mapRecoveryError(userError);
      }

      // ID của liên kết phục hồi phải trùng người dùng hiện tại. Mở liên kết rồi đổi sang một
      // tài khoản khác không được đặt lại mật khẩu cho tài khoản đó.
      if (userData.user?.id !== recoveryUserId) {
        recoveryUserId = null;
        throw invalidRecoveryContextError();
      }

      const { error } = await runProviderOperation(() =>
        supabase.auth.updateUser({ password: request.newPassword }),
      );

      if (error) {
        recoveryUserId = null;
        throw mapRecoveryError(error);
      }
      recoveryUserId = null;
      await signOutQuietly();
    },

    /** Đọc snapshot phiên đã được SDK lưu để giao diện phục hồi trạng thái khi tải lại trang. */
    async getSession() {
      const { data, error } = await runProviderOperation(() =>
        supabase.auth.getSession(),
      );

      if (error) throw unexpectedAuthError();
      return data.session ? mapSession(data.session) : null;
    },

    /** Hỏi Supabase để xác nhận tài khoản hiện tại, trả null khi phiên đã hết hoặc bị xóa. */
    async getCurrentUser() {
      const { data, error } = await runProviderOperation(() =>
        supabase.auth.getUser(),
      );

      if (error) {
        if (
          unauthenticatedCodes.has(error.code ?? "") ||
          error.name === "AuthSessionMissingError"
        ) {
          return null;
        }

        throw unexpectedAuthError();
      }

      return data.user ? mapUser(data.user) : null;
    },

    /**
     * Xác nhận người dùng rồi đọc role/active trong bảng profiles.
     * Nếu hồ sơ bị khóa hoặc thiếu vai trò hợp lệ, dọn phiên và trả lỗi an toàn.
     */
    async getCurrentRole() {
      const { data: userData, error: userError } = await runProviderOperation(
        () => supabase.auth.getUser(),
      );

      if (userError) {
        if (
          unauthenticatedCodes.has(userError.code ?? "") ||
          userError.name === "AuthSessionMissingError"
        ) {
          return null;
        }

        throw unexpectedAuthError();
      }

      if (!userData.user) return null;

      const { data, error } = await runProviderOperation(() =>
        supabase
          .from("profiles")
          .select("role, active")
          .eq("id", userData.user.id)
          .maybeSingle(),
      );

      if (error) throw unexpectedAuthError();

      const role = readProfileRole(data);
      if (!role) {
        await signOutQuietly(userData.user.id, "inactive_profile");
        throw unexpectedAuthError();
      }

      return role;
    },

    /** Đăng xuất cục bộ và dọn dữ liệu offline gắn với tài khoản trên thiết bị. */
    async signOut() {
      recoveryUserId = null;
      await wipeOfflineAccountData({ reason: "logout" }).catch(() => undefined);
      const { error } = await runProviderOperation(() =>
        supabase.auth.signOut({ scope: "local" }),
      );

      if (error) throw unexpectedAuthError();
    },

    /** Đồng bộ các sự kiện đăng nhập, đăng xuất, làm mới phiên và khôi phục mật khẩu với React. */
    onAuthStateChange(listener) {
      const { data } = supabase.auth.onAuthStateChange((event, session) => {
        // Ghi nhớ người nhận liên kết khôi phục để đối chiếu lại ngay trước khi cập nhật
        // mật khẩu. Một lần đăng nhập bình thường sẽ kết thúc ngữ cảnh khôi phục.
        if (event === "PASSWORD_RECOVERY" && session) {
          recoveryUserId = session.user.id;
        } else if (event === "SIGNED_IN" || event === "SIGNED_OUT") {
          recoveryUserId = null;
        }

        listener(event, session ? mapSession(session) : null);
      });

      return () => {
        data.subscription.unsubscribe();
      };
    },
  };
}
