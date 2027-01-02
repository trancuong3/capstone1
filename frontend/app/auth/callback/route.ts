import { NextResponse, type NextRequest } from "next/server";

import {
  AUTH_NEXT_COOKIE,
  isSafeRelativeNextCandidate,
  sanitizeNextPath,
} from "@/lib/auth/route-policy";
import {
  canonicalizeVireadOrigin,
  vercelProductionOrigin,
} from "@/lib/auth/hosting-origins.mjs";
import { readProfileRole } from "@/lib/auth/profile-role";
import { createServerSupabaseClient } from "@/lib/supabase/server";

export const maxDuration = 30;

// Callback có thể đặt cookie phiên hoặc chứa mã dùng một lần.
function callbackRedirect(url: URL | string) {
  return NextResponse.redirect(url, {
    headers: {
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

const SAFE_HOST_HEADER_RE = /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/;

function parseConfiguredOrigin(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (
      parsed.username ||
      parsed.password ||
      (process.env.NODE_ENV === "production" && parsed.protocol !== "https:")
    ) {
      return null;
    }
    return canonicalizeVireadOrigin(parsed.origin);
  } catch {
    return null;
  }
}

function isLoopbackOrPrivateLanHost(hostHeader: string): boolean {
  const hostname = hostHeader.replace(/:\d+$/, "").toLowerCase();
  if (hostname === "localhost" || hostname === "127.0.0.1") {
    return true;
  }
  const parts = hostname.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => Number.parseInt(part, 10));
  if (
    octets.some(
      (value, idx) =>
        !Number.isInteger(value) ||
        String(value) !== parts[idx] ||
        value < 0 ||
        value > 255,
    )
  ) {
    return false;
  }
  return (
    octets[0] === 10 ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168)
  );
}

function resolveVercelPreviewOrigins(): string[] {
  if (process.env.VERCEL_ENV !== "preview") {
    return [];
  }

  const origins = new Set<string>();
  for (const rawCandidate of [
    process.env.VERCEL_URL,
    process.env.VERCEL_BRANCH_URL,
  ]) {
    const trimmed = rawCandidate?.trim();
    if (!trimmed) continue;

    if (trimmed.includes("://")) {
      if (!trimmed.toLowerCase().startsWith("https://")) continue;
      const origin = parseConfiguredOrigin(trimmed);
      if (origin && !isLoopbackOrPrivateLanHost(new URL(origin).host)) {
        origins.add(origin);
      }
      continue;
    }

    if (
      /[\s/?#@]/.test(trimmed) ||
      !SAFE_HOST_HEADER_RE.test(trimmed) ||
      isLoopbackOrPrivateLanHost(trimmed)
    ) {
      continue;
    }

    const origin = parseConfiguredOrigin(`https://${trimmed}`);
    if (origin) {
      origins.add(origin);
    }
  }

  return Array.from(origins);
}

/** Xác định domain callback từ cấu hình và danh sách cho phép khi chạy sau reverse proxy. */
function resolvePublicOrigin(request: NextRequest): string | null {
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL;
  // The local preview is started in production mode on ViRead's reserved
  // port. It is not the hosted deployment. Trust the narrowly configured
  // loopback origin only when the URL and every supplied routing header agree.
  // Do not allow LAN HTTP, aliases, alternate ports or mixed public allowlists.
  const localPreviewOrigin = "http://localhost:3000";
  if (
    process.env.NODE_ENV === "production" &&
    siteUrl?.trim() === localPreviewOrigin
  ) {
    if (
      process.env.VERCEL?.trim() ||
      process.env.VERCEL_ENV?.trim() ||
      process.env.VIREAD_ALLOWED_CALLBACK_ORIGINS?.trim() ||
      new URL(request.url).origin !== localPreviewOrigin
    ) {
      return null;
    }
    for (const name of ["host", "x-forwarded-host"]) {
      const value = request.headers.get(name);
      if (value !== null && value.trim().toLowerCase() !== "localhost:3000") {
        return null;
      }
    }
    const forwardedProtocol = request.headers.get("x-forwarded-proto");
    if (
      forwardedProtocol !== null &&
      forwardedProtocol.trim().toLowerCase() !== "http"
    ) {
      return null;
    }
    return localPreviewOrigin;
  }
  const allowedOriginEntries = (
    process.env.VIREAD_ALLOWED_CALLBACK_ORIGINS ?? ""
  ).split(",");
  // Chỉ dùng domain của project Vercel khi không có cấu hình callback riêng.
  const configuredSiteOrigin =
    parseConfiguredOrigin(siteUrl) ??
    (siteUrl?.trim() || allowedOriginEntries.some((entry) => entry.trim())
      ? null
      : vercelProductionOrigin(process.env));
  const previewOrigins = resolveVercelPreviewOrigins();
  const extraAllowedOrigins = allowedOriginEntries
    .map((entry) => parseConfiguredOrigin(entry))
    .filter((entry): entry is string => entry !== null);

  const allowedOrigins = new Set<string>([
    ...(configuredSiteOrigin ? [configuredSiteOrigin] : []),
    ...previewOrigins,
    ...extraAllowedOrigins,
  ]);
  const requestOrigin = new URL(request.url).origin;

  const rawHost =
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ??
    request.headers.get("host")?.split(",")[0]?.trim() ??
    "";
  if (rawHost && SAFE_HOST_HEADER_RE.test(rawHost)) {
    const rawProto = request.headers
      .get("x-forwarded-proto")
      ?.split(",")[0]
      ?.trim()
      .toLowerCase();
    const proto =
      rawProto === "https" || rawProto === "http"
        ? rawProto
        : request.nextUrl.protocol === "http:"
          ? "http"
          : "https";
    const candidateOrigin = `${proto}://${rawHost}`;
    if (
      allowedOrigins.has(candidateOrigin) ||
      (process.env.NODE_ENV !== "production" &&
        allowedOrigins.size === 0 &&
        (candidateOrigin === requestOrigin ||
          isLoopbackOrPrivateLanHost(rawHost)))
    ) {
      return candidateOrigin;
    }
  }

  if (allowedOrigins.has(requestOrigin)) return requestOrigin;
  return (
    configuredSiteOrigin ??
    previewOrigins[0] ??
    extraAllowedOrigins[0] ??
    (process.env.NODE_ENV === "production" ? null : requestOrigin)
  );
}

// Ưu tiên đích do luồng hiện tại gửi kèm. OAuth qua trình duyệt ngoài có thể chỉ giữ được
// cookie. Cả hai giá trị đều phải qua sanitizeNextPath sau khi biết vai trò.
function readRequestedNext(request: NextRequest): string | null {
  const queryNext = request.nextUrl.searchParams.get("next");
  // Đường dẫn đi kèm yêu cầu được xét trước cookie đã lưu khi bấm đăng nhập. Khi biết vai trò,
  // kiểm tra lại đích ở bước cuối.
  if (queryNext !== null) {
    return queryNext;
  }
  const cookieNext = request.cookies.get(AUTH_NEXT_COOKIE)?.value;
  if (!cookieNext) return null;
  try {
    return decodeURIComponent(cookieNext);
  } catch {
    return cookieNext;
  }
}

function redirectToLogin(
  origin: string,
  oauthError: "email_required" | "oauth_failed",
  requestedNext: string | null,
) {
  const url = new URL("/login", origin);
  url.searchParams.set("oauth_error", oauthError);
  const safeNext = isSafeRelativeNextCandidate(requestedNext);
  if (safeNext) {
    url.searchParams.set("next", safeNext);
  }
  const response = callbackRedirect(url);
  response.cookies.delete(AUTH_NEXT_COOKIE);
  return response;
}

async function signOutQuietly(
  supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>,
) {
  try {
    await supabase.auth.signOut({ scope: "local" });
  } catch {
    // Giữ lỗi callback an toàn kể cả khi không dọn được cookie.
  }
}

/**
 * Nhận mã OAuth, đổi mã lấy phiên, kiểm tra email và vai trò đang hoạt động.
 * Với Android, chuyển mã về WebView giữ PKCE verifier trước khi thực hiện đổi mã.
 */
export async function GET(request: NextRequest) {
  const origin = resolvePublicOrigin(request);
  // Thiếu origin tin cậy thì dừng trước khi đổi mã PKCE hoặc ghi cookie.
  if (!origin)
    return new NextResponse(null, {
      status: 503,
      headers: { "Cache-Control": "private, no-store" },
    });
  const code = request.nextUrl.searchParams.get("code");
  const providerError = request.nextUrl.searchParams.get("error");
  const appShell = request.nextUrl.searchParams.get("app_shell");
  const userAgent = request.headers.get("user-agent") ?? "";
  const requestedNext = readRequestedNext(request);

  // OAuth trên trình duyệt ngoài của Android phải chuyển nguyên mã về WebView.
  // WebView giữ PKCE code_verifier nên mới đổi được mã lấy phiên hợp lệ.
  // Nếu trình duyệt ngoài nhận kết quả thay cho ứng dụng, chuyển mã về đúng ngữ cảnh Android.
  // WebView mới giữ dữ liệu của lần bắt đầu đăng nhập.
  if (appShell === "android" && !/ViReadAndroid\//i.test(userAgent)) {
    const deepLinkParams = new URLSearchParams();
    if (providerError && /^[A-Za-z0-9._~-]{1,128}$/.test(providerError)) {
      deepLinkParams.set("error", providerError);
    } else if (code && /^[A-Za-z0-9._~-]{1,512}$/.test(code)) {
      deepLinkParams.set("code", code);
    } else {
      deepLinkParams.set("error", "oauth_failed");
    }
    const safeNext = isSafeRelativeNextCandidate(requestedNext);
    if (safeNext) {
      deepLinkParams.set("next", safeNext);
    }
    return callbackRedirect(
      `viread://auth/callback?${deepLinkParams.toString()}`,
    );
  }

  // Nhà cung cấp có thể trả lỗi thay vì mã OAuth.
  // Chỉ đưa mã lỗi an toàn ra giao diện, không phản chiếu nguyên nội dung lỗi bên ngoài.
  if (providerError || !code) {
    return redirectToLogin(origin, "oauth_failed", requestedNext);
  }

  let supabase: Awaited<ReturnType<typeof createServerSupabaseClient>> | null =
    null;

  try {
    supabase = await createServerSupabaseClient();
    const { error: exchangeError } =
      await supabase.auth.exchangeCodeForSession(code);

    if (exchangeError) {
      await signOutQuietly(supabase);
      return redirectToLogin(origin, "oauth_failed", requestedNext);
    }

    const { data: userData, error: userError } = await supabase.auth.getUser();
    // Chỉ hướng dẫn cấp quyền email khi đã xác minh được danh tính.
    // Lỗi kết nối hoặc không có người dùng chưa nói lên điều gì về quyền này.
    if (userError || !userData.user) {
      await signOutQuietly(supabase);
      return redirectToLogin(origin, "oauth_failed", requestedNext);
    }
    if (!userData.user.email?.trim()) {
      await signOutQuietly(supabase);
      return redirectToLogin(origin, "email_required", requestedNext);
    }

    // Lấy quyền từ hồ sơ đang hoạt động trong database, không dùng metadata của nhà cung cấp.
    // Có phiên của nhà cung cấp vẫn chưa đủ để vào trang được bảo vệ. Đối chiếu hồ sơ theo
    // chính ID vừa xác minh trước khi chọn đích.
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("role, active")
      .eq("id", userData.user.id)
      .maybeSingle();

    const role = readProfileRole(profile);

    if (profileError || !role) {
      await signOutQuietly(supabase);
      return redirectToLogin(origin, "oauth_failed", requestedNext);
    }

    // Đến đây đã có hồ sơ hoạt động. Dùng vai trò của chính hồ sơ để quyết định có cho quay
    // lại trang được yêu cầu hay đưa về trang chủ.
    const destination = sanitizeNextPath(requestedNext, role);
    const response = callbackRedirect(new URL(destination, origin));
    response.cookies.delete(AUTH_NEXT_COOKIE);
    return response;
  } catch {
    if (supabase) {
      await signOutQuietly(supabase);
    }
    return redirectToLogin(origin, "oauth_failed", requestedNext);
  }
}
