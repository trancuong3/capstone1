import {
  AUTH_NEXT_COOKIE,
  isSafeRelativeNextCandidate,
} from "@/lib/auth/route-policy";

/** Ghi đường dẫn nội bộ hợp lệ để tiếp tục trang đang mở sau vòng chuyển hướng OAuth. */
export function setOAuthNextCookie(nextPath: string | null | undefined) {
  if (typeof document === "undefined") return;
  const safeNext = isSafeRelativeNextCandidate(nextPath);
  const secure =
    typeof window !== "undefined" && window.location.protocol === "https:"
      ? "; Secure"
      : "";
  if (!safeNext) {
    document.cookie = `${AUTH_NEXT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
    return;
  }
  document.cookie = `${AUTH_NEXT_COOKIE}=${encodeURIComponent(safeNext)}; Path=/; Max-Age=600; SameSite=Lax${secure}`;
}

export function clearOAuthNextCookie() {
  if (typeof document === "undefined") return;
  const secure =
    typeof window !== "undefined" && window.location.protocol === "https:"
      ? "; Secure"
      : "";
  document.cookie = `${AUTH_NEXT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
}
