"use client";

import type { AuthError, SupabaseClient } from "@supabase/supabase-js";

import {
  AdminAuthError,
  type AdminAuthService,
} from "@/lib/api/admin-auth-service";
import { passwordCaptchaOptions } from "@/lib/supabase/auth-challenge";
import { readProfileRole } from "@/lib/auth/profile-role";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";

const invalidCredentialCodes = new Set([
  "email_not_confirmed",
  "invalid_credentials",
  "user_banned",
  "user_not_found",
]);

function mapSignInError(error: AuthError) {
  return new AdminAuthError(
    invalidCredentialCodes.has(error.code ?? "")
      ? "invalid-credentials"
      : "safe-error",
  );
}

/** Chỉ chấp nhận hồ sơ có role admin và trạng thái đang hoạt động. */
function readAdminProfile(profile: unknown) {
  if (typeof profile !== "object" || profile === null) return null;
  if (readProfileRole(profile) !== "admin") return null;
  const displayName = "displayname" in profile ? profile.displayname : null;

  return {
    displayName:
      typeof displayName === "string" && displayName.trim()
        ? displayName.trim()
        : "Quản trị viên ReadAlong",
  };
}

/**
 * Đăng nhập mật khẩu và kiểm tra hồ sơ quản trị trong profiles.
 * Phiên bị dọn nếu tài khoản không đáp ứng điều kiện vào trang admin.
 */
export function createSupabaseAdminAuthService(
  supabase: SupabaseClient = createBrowserSupabaseClient(),
): AdminAuthService {
  let initialization: Promise<void> | null = null;

  const ensureInitialized = () => {
    if (!initialization) {
      const attempt = (async () => {
        try {
          const { error } = await supabase.auth.initialize();
          if (error) throw new AdminAuthError("safe-error");
        } catch (error) {
          if (error instanceof AdminAuthError) throw error;
          throw new AdminAuthError("safe-error");
        }
      })().catch((error) => {
        // Cho phép lần đăng nhập sau khởi tạo lại khi lần trước lỗi. Chỉ bỏ tham chiếu nếu nó
        // vẫn thuộc đúng lần khởi tạo vừa thất bại.
        if (initialization === attempt) {
          initialization = null;
        }
        throw error;
      });
      initialization = attempt;
    }

    return initialization;
  };

  const signOutQuietly = async () => {
    try {
      await supabase.auth.signOut({ scope: "local" });
    } catch {
      // Giữ nguyên lỗi phân quyền kể cả khi dọn phiên gặp lỗi.
    }
  };

  return {
    /** Thực hiện xác thực trước, kiểm tra quyền quản trị sau, rồi trả danh tính dùng cho UI admin. */
    async signIn(request) {
      await ensureInitialized();

      let result: Awaited<ReturnType<typeof supabase.auth.signInWithPassword>>;
      try {
        result = await supabase.auth.signInWithPassword({
          email: request.email,
          password: request.password,
          ...(await passwordCaptchaOptions()),
        });
      } catch {
        throw new AdminAuthError("safe-error");
      }

      if (result.error) throw mapSignInError(result.error);
      if (!result.data.session) throw new AdminAuthError("safe-error");

      let profileData: unknown = null;
      let hasProfileError = false;

      try {
        // Tra cứu theo ID người vừa đăng nhập. Tài khoản phụ huynh có thông tin đăng nhập
        // hợp lệ vẫn bị từ chối ở khu vực quản trị.
        const { data, error } = await supabase
          .from("profiles")
          .select("role, displayname, active")
          .eq("id", result.data.session.user.id)
          .maybeSingle();
        profileData = data;
        hasProfileError = Boolean(error);
      } catch {
        await signOutQuietly();
        throw new AdminAuthError("safe-error");
      }

      if (hasProfileError) {
        await signOutQuietly();
        throw new AdminAuthError("safe-error");
      }

      // Có session mới chỉ chứng minh đã đăng nhập; phải có profile admin đang hoạt động mới vào khu vực quản trị.
      const profile = readAdminProfile(profileData);
      if (!profile) {
        await signOutQuietly();
        throw new AdminAuthError("forbidden");
      }

      return {
        actor_id: result.data.session.user.id,
        display_name: profile.displayName,
        role: "admin",
      };
    },

    onSignedOut(listener, expectedActorId) {
      const { data } = supabase.auth.onAuthStateChange((event, session) => {
        if (
          event === "SIGNED_OUT" ||
          (expectedActorId &&
            session?.user?.id &&
            session.user.id !== expectedActorId)
        ) {
          listener();
        }
      });
      return () => data.subscription.unsubscribe();
    },

    async signOut() {
      await ensureInitialized();

      try {
        const { error } = await supabase.auth.signOut({ scope: "local" });
        if (error) throw new AdminAuthError("safe-error");
      } catch (error) {
        if (error instanceof AdminAuthError) throw error;
        throw new AdminAuthError("safe-error");
      }
    },
  };
}
