import type { ParentRole } from "@/types/profile";

export type ProtectedRouteArea = "admin" | "parent";

export const AUTH_NEXT_COOKIE = "viread_auth_next";

const parentRoutePrefixes = [
  "/dashboard",
  "/profile",
  "/children",
  "/books",
  "/my-books",
  "/book-reports",
  "/book-scanner",
  "/device-permissions",
  "/entertainment",
  "/learning-train",
  "/help-support",
  "/reading",
  "/reading-management",
  "/reading-preparation",
  "/sessions",
  "/reports",
  "/achievements",
  "/karaoke",
  "/settings",
  "/studio",
] as const;

const authRoutePrefixes = [
  "/login",
  "/admin/login",
  "/register",
  "/forgot-password",
  "/reset-password",
  "/auth/callback",
] as const;

const CONTROL_OR_BACKSLASH_RE = /[\x00-\x1f\x7f\\]/;

function matchesRoutePrefix(pathname: string, prefix: string) {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function isAuthRoute(pathname: string): boolean {
  return authRoutePrefixes.some((prefix) =>
    matchesRoutePrefix(pathname, prefix),
  );
}

/** Kiểm tra đường dẫn quay lại sau đăng nhập, chặn URL ngoài hệ thống và vòng lặp trang xác thực. */
function parseSafeRelativeUrl(raw: string | null | undefined): URL | null {
  if (typeof raw !== "string") return null;
  const candidate = raw.trim();
  if (!candidate) return null;
  if (CONTROL_OR_BACKSLASH_RE.test(candidate)) return null;
  if (!candidate.startsWith("/") || candidate.startsWith("//")) return null;

  let parsed: URL;
  try {
    parsed = new URL(candidate, "https://viread.local");
  } catch {
    return null;
  }

  if (parsed.origin !== "https://viread.local") return null;
  if (parsed.pathname.startsWith("//")) return null;

  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }

  if (
    CONTROL_OR_BACKSLASH_RE.test(decodedPathname) ||
    decodedPathname.startsWith("//")
  ) {
    return null;
  }

  if (isAuthRoute(parsed.pathname)) return null;

  return parsed;
}

/** Xác định trang thuộc khu vực phụ huynh, quản trị hoặc khu vực công khai. */
export function getProtectedRouteArea(
  pathname: string,
): ProtectedRouteArea | null {
  if (matchesRoutePrefix(pathname, "/admin") && pathname !== "/admin/login") {
    return "admin";
  }

  return parentRoutePrefixes.some((prefix) =>
    matchesRoutePrefix(pathname, prefix),
  )
    ? "parent"
    : null;
}

export function getRoleHome(role: ParentRole) {
  return role === "admin" ? "/admin/books" : "/dashboard";
}

/** Chọn chuyển hướng phù hợp khi thiếu phiên hoặc vào sai khu vực của vai trò hiện tại. */
export function getProtectedRouteRedirect(
  pathname: string,
  role: ParentRole | null,
): string | null {
  const area = getProtectedRouteArea(pathname);
  if (!area) return null;

  if (!role) {
    return area === "admin" ? "/admin/login" : "/login";
  }

  return role === area ? null : getRoleHome(role);
}

// Trước khi biết vai trò, chỉ giữ đường dẫn nội bộ thuộc vùng được bảo vệ. Sau đăng nhập,
// sanitizeNextPath kiểm tra thêm vùng đó có khớp với vai trò hay không.
export function isSafeRelativeNextCandidate(
  raw: string | null | undefined,
): string | null {
  const parsed = parseSafeRelativeUrl(raw);
  if (!parsed) return null;
  if (!getProtectedRouteArea(parsed.pathname)) return null;
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** Chỉ cho phép quay lại trang thuộc đúng vai trò, còn lại dùng trang chủ của vai trò đó. */
export function sanitizeNextPath(
  raw: string | null | undefined,
  role: ParentRole,
): string {
  const parsed = parseSafeRelativeUrl(raw);
  if (!parsed) return getRoleHome(role);

  // Kể cả một đường dẫn nội bộ cũng có thể thuộc khu vực của vai trò khác. Chỉ khôi phục trang
  // và bộ lọc khi đúng khu vực.
  const area = getProtectedRouteArea(parsed.pathname);
  if (area !== role) {
    return getRoleHome(role);
  }

  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

export function buildLoginRedirectPath(
  loginPath: "/login" | "/admin/login",
  nextPath: string | null | undefined,
): string {
  const safeNext = isSafeRelativeNextCandidate(nextPath);
  if (!safeNext) return loginPath;
  return `${loginPath}?next=${encodeURIComponent(safeNext)}`;
}
