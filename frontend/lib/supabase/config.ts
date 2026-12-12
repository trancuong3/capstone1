export interface SupabasePublicConfig {
  url: string;
  publishableKey: string;
}

function requireEnvironmentValue(
  name: string,
  value: string | undefined,
): string {
  const normalizedValue = value?.trim();

  if (!normalizedValue) {
    throw new Error(`Missing required environment variable: ${name}.`);
  }

  return normalizedValue;
}

/** Đọc URL và khóa publishable cho client; không đưa khóa quản trị backend vào trình duyệt. */
export function getSupabasePublicConfig(): SupabasePublicConfig {
  return {
    url: requireEnvironmentValue(
      "NEXT_PUBLIC_SUPABASE_URL",
      process.env.NEXT_PUBLIC_SUPABASE_URL,
    ),
    publishableKey: requireEnvironmentValue(
      "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    ),
  };
}

/** Lấy URL API từ cấu hình công khai và chuẩn hóa dấu gạch cuối để adapter ghép endpoint nhất quán. */
export function getApiBaseUrl(): string {
  return requireEnvironmentValue(
    "NEXT_PUBLIC_API_URL",
    process.env.NEXT_PUBLIC_API_URL,
  ).replace(/\/+$/, "");
}
