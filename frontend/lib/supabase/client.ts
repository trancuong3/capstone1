"use client";

import { createBrowserClient } from "@supabase/ssr";

import { getSupabasePublicConfig } from "@/lib/supabase/config";

/**
 * Tạo client Supabase dùng cấu hình công khai và cookie của trình duyệt.
 * Trì hoãn khởi tạo để provider đăng ký listener PASSWORD_RECOVERY trước khi SDK phát sự kiện.
 */
export function createBrowserSupabaseClient() {
  const { url, publishableKey } = getSupabasePublicConfig();

  return createBrowserClient(url, publishableKey, {
    auth: {
      // The AuthServiceProvider subscribes before initializing so recovery
      // callbacks cannot outrun the PASSWORD_RECOVERY listener.
      skipAutoInitialize: true,
    },
  });
}
