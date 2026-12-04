import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";

import { getSupabasePublicConfig } from "@/lib/supabase/config";

/**
 * Tạo client theo cookie của request hiện tại để xác thực trên server.
 * Proxy đảm nhiệm làm mới phiên khi ngữ cảnh Server Component không được ghi cookie.
 */
export async function createServerSupabaseClient() {
  const cookieStore = await cookies();
  const { url, publishableKey } = getSupabasePublicConfig();

  return createServerClient(url, publishableKey, {
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          cookiesToSet.forEach(({ name, value, options }) => {
            cookieStore.set(name, value, options);
          });
        } catch {
          // Server Components cannot write cookies. Session refresh will be
          // handled by the route proxy when protected routes are introduced.
        }
      },
    },
  });
}
