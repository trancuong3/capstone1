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

  // Gắn client với cookie của đúng yêu cầu đang xử lý. Khi đổi tài khoản, yêu cầu kế tiếp có
  // thể mang bộ cookie hoàn toàn khác.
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
          // Server Component chỉ đọc cookie. Proxy ghi cookie mới lên response khi làm mới phiên.
        }
      },
    },
  });
}
