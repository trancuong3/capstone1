import type { ParentRole } from "@/types/profile";

/** Chỉ hồ sơ có trạng thái hoạt động rõ ràng mới cấp quyền cho trình duyệt và SSR. */
export function readProfileRole(profile: unknown): ParentRole | null {
  if (
    typeof profile !== "object" ||
    profile === null ||
    !("active" in profile) ||
    (profile.active !== 1 && profile.active !== true) ||
    !("role" in profile)
  )
    return null;
  return profile.role === "parent" || profile.role === "admin"
    ? profile.role
    : null;
}
