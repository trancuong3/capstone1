import { NextResponse, type NextRequest } from "next/server";

import { readPlaywrightAuthFixture } from "@/lib/auth/playwright-auth-fixture";
import {
  buildLoginRedirectPath,
  getProtectedRouteArea,
  getProtectedRouteRedirect,
  getRoleHome,
} from "@/lib/auth/route-policy";
import {
  preserveSupabaseAuthResponse,
  refreshSupabaseAuth,
} from "@/lib/supabase/proxy";

/** Giữ cookie xác thực vừa được làm mới khi tạo response chuyển hướng. */
function redirectWithAuthState(
  request: NextRequest,
  destination: string,
  authResponse: NextResponse,
  nextPath?: string,
) {
  const url = request.nextUrl.clone();
  url.pathname = destination;
  url.search = "";
  if (nextPath) {
    url.searchParams.set("next", nextPath);
  }

  return preserveSupabaseAuthResponse(authResponse, NextResponse.redirect(url));
}

/**
 * Xử lý request trước khi vào trang, làm mới phiên và đưa người chưa đăng nhập về form.
 * Các trang được bảo vệ còn kiểm tra vai trò ở server qua requireAppRole.
 */
export async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const currentPathWithQuery = `${pathname}${request.nextUrl.search}`;
  const protectedArea = getProtectedRouteArea(pathname);
  const fixtureRole = readPlaywrightAuthFixture(request.headers);

  request.headers.set("x-viread-next", currentPathWithQuery);

  if (fixtureRole) {
    const destination =
      getProtectedRouteRedirect(pathname, fixtureRole) ??
      (pathname === "/admin" && fixtureRole === "admin"
        ? "/admin/parents"
        : null);
    return destination
      ? NextResponse.redirect(
          new URL(
            destination === "/login" || destination === "/admin/login"
              ? buildLoginRedirectPath(destination, currentPathWithQuery)
              : destination,
            request.url,
          ),
        )
      : NextResponse.next({ request });
  }

  const auth = await refreshSupabaseAuth(request);

  if (pathname === "/" && auth.userId) {
    return redirectWithAuthState(
      request,
      auth.role ? getRoleHome(auth.role) : getRoleHome("parent"),
      auth.response,
    );
  }

  if (pathname === "/" && !auth.userId) {
    return redirectWithAuthState(request, "/login", auth.response);
  }

  if (pathname === "/admin" && auth.userId) {
    return redirectWithAuthState(
      request,
      auth.role === "parent" ? getRoleHome("parent") : "/admin/parents",
      auth.response,
    );
  }

  if (
    pathname === "/admin/login" &&
    auth.userId &&
    auth.role === "admin" &&
    !request.nextUrl.searchParams.has("state")
  ) {
    return redirectWithAuthState(request, getRoleHome("admin"), auth.response);
  }

  // Giữ cả đường dẫn và bộ lọc trong next để phụ huynh quay lại đúng báo cáo sau đăng nhập.
  // Layout vẫn kiểm tra quyền trên trang đích.
  if (protectedArea && !auth.userId) {
    return redirectWithAuthState(
      request,
      protectedArea === "admin" ? "/admin/login" : "/login",
      auth.response,
      currentPathWithQuery,
    );
  }

  return auth.response;
}

export const config = {
  matcher: [
    "/((?!api/cron|api/parent-email-relay|api/auth/unhydrated|_next/static|_next/image|wasm/|workers/|audio/|sounds/|favicon\\.ico|icon\\.svg|sitemap\\.xml|robots\\.txt|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|otf|wasm|onnx|mp3|wav|ogg|json|js|mjs|map)$).*)",
  ],
};
