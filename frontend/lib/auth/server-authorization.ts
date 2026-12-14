import "server-only";

import { cache } from "react";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";

import { readProfileRole } from "@/lib/auth/profile-role";
import { readPlaywrightAuthFixture } from "@/lib/auth/playwright-auth-fixture";
import { buildLoginRedirectPath, getRoleHome } from "@/lib/auth/route-policy";
import {
  computeSupabaseAuthCookieFingerprint,
  verifySsrAuthHeader,
  VIREAD_SSR_AUTH_HEADER,
} from "@/lib/auth/ssr-auth-cache";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import type { ParentRole, UUID } from "@/types/profile";

export interface AppIdentity {
  readonly id: UUID;
  readonly role: ParentRole;
}

/**
 * Xác định danh tính trên server trong phạm vi một request.
 * Kiểm tra dữ liệu SSR đã ký, phiên Supabase và hồ sơ đang hoạt động trước khi trả ID/role.
 */
export const getAppIdentity = cache(async (): Promise<AppIdentity | null> => {
  const requestHeaders = await headers();
  const fixtureRole = readPlaywrightAuthFixture(requestHeaders);

  if (fixtureRole) {
    return {
      id:
        fixtureRole === "admin"
          ? "88000000-0000-4000-8000-000000000001"
          : "11111111-1111-4111-8111-111111111111",
      role: fixtureRole,
    };
  }

  const cookieStore = await cookies();
  const cookieHash = computeSupabaseAuthCookieFingerprint(cookieStore.getAll());
  const verifiedHeader = verifySsrAuthHeader(
    requestHeaders.get(VIREAD_SSR_AUTH_HEADER),
    cookieHash,
  );
  // Chỉ dùng ngay danh tính khi có cả vai trò đã xác minh. Nếu proxy chỉ chuyển ID, vẫn
  // phải đọc profiles để biết tài khoản còn quyền truy cập hay không.
  if (verifiedHeader?.role) {
    return {
      id: verifiedHeader.userId,
      role: verifiedHeader.role,
    };
  }

  let subject = verifiedHeader?.userId ?? null;
  let supabase: Awaited<ReturnType<typeof createServerSupabaseClient>> | null =
    null;

  if (!subject) {
    supabase = await createServerSupabaseClient();
    const { data: claimsData, error: claimsError } =
      await supabase.auth.getClaims();
    const claimsSubject = claimsData?.claims.sub;

    if (claimsError || typeof claimsSubject !== "string" || !claimsSubject) {
      return null;
    }
    subject = claimsSubject;
  }

  // Thiếu bàn giao quyền của request này thì phải đọc lại hồ sơ từ database.
  // Nếu lần chuyển tiếp chỉ xác nhận được danh tính, đọc lại hồ sơ đang hoạt động trước khi cho
  // layout dựng nội dung.
  const client = supabase ?? (await createServerSupabaseClient());
  const { data: profile, error: profileError } = await client
    .from("profiles")
    .select("role, active")
    .eq("id", subject)
    .maybeSingle();
  const role = readProfileRole(profile);

  if (profileError || !role) return null;

  return { id: subject, role };
});

/**
 * Kiểm tra quyền truy cập trang trên server bằng danh tính đã xác minh.
 * Thiếu phiên thì về đăng nhập; sai vai trò thì về khu vực được cấp quyền.
 * @param requiredRole Vai trò cần có để mở trang: parent hoặc admin.
 * @param nextPath Đường dẫn nội bộ để quay lại sau khi đăng nhập.
 * @returns Danh tính hiện tại nếu đủ quyền; các trường hợp khác được chuyển hướng.
 */
export async function requireAppRole(
  requiredRole: ParentRole,
  nextPath?: string,
) {
  const identity = await getAppIdentity();

  if (!identity) {
    const requestHeaders = await headers();
    const resolvedNext =
      nextPath ?? requestHeaders.get("x-viread-next") ?? undefined;
    const loginPath = requiredRole === "admin" ? "/admin/login" : "/login";
    redirect(buildLoginRedirectPath(loginPath, resolvedNext));
  }

  if (identity.role !== requiredRole) {
    redirect(getRoleHome(identity.role));
  }

  return identity;
}
