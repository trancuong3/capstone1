"use client";

import { createBrowserClient } from "@supabase/ssr";

import { getSupabasePublicConfig } from "@/lib/supabase/config";

// A reader may leave long before the SDK finishes retrying. Bound a single
// refresh exchange (including its body) without shortening unrelated uploads.
const REFRESH_HTTP_TIMEOUT_MS = 12_000;

function sessionTransport(url: string): typeof fetch {
  const endpoint =
    url.replace(/\/+$/, "") + "/auth/v1/token?grant_type=refresh_token";
  return (input, init) => {
    if (
      input !== endpoint ||
      init?.method !== "POST" ||
      typeof AbortSignal.timeout !== "function"
    )
      return fetch(input, init);
    const deadline = AbortSignal.timeout(REFRESH_HTTP_TIMEOUT_MS);
    const signal = init.signal
      ? typeof AbortSignal.any === "function"
        ? AbortSignal.any([init.signal, deadline])
        : init.signal
      : deadline;
    return fetch(input, { ...init, signal });
  };
}

/**
 * Tạo client Supabase dùng cấu hình công khai và cookie của trình duyệt.
 * Trì hoãn khởi tạo để provider đăng ký listener PASSWORD_RECOVERY trước khi SDK phát sự kiện.
 */
export function createBrowserSupabaseClient(
  mode: "shared" | "isolated-renewal" = "shared",
) {
  const { url, publishableKey } = getSupabasePublicConfig();
  const isolatedRenewal = mode === "isolated-renewal";

  return createBrowserClient(url, publishableKey, {
    ...(isolatedRenewal ? { isSingleton: false } : {}),
    global: { fetch: sessionTransport(url) },
    auth: {
      // The AuthServiceProvider subscribes before initializing so recovery
      // callbacks cannot outrun the PASSWORD_RECOVERY listener.
      skipAutoInitialize: true,
      ...(isolatedRenewal
        ? { autoRefreshToken: false, detectSessionInUrl: false }
        : {}),
    },
  });
}
