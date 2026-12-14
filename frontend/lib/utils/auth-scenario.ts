import type { AuthMockScenario, AuthServiceMode } from "@/types/auth";

const scenarios = new Set<AuthMockScenario>([
  "default",
  "loading",
  "email-used",
  "validation-error",
  "invalid-credentials",
  "safe-error",
  "submitted",
  "invalid-token",
  "expired-token",
  "success",
]);

/** Chỉ nhận tên trạng thái UI nằm trong danh sách mô phỏng, còn lại dùng trạng thái mặc định. */
export function parseAuthScenario(
  value: string | string[] | undefined,
): AuthMockScenario {
  const candidate = Array.isArray(value) ? value[0] : value;

  if (candidate && scenarios.has(candidate as AuthMockScenario)) {
    return candidate as AuthMockScenario;
  }

  return "default";
}

export interface AuthRuntimeConfig {
  mode: AuthServiceMode;
  scenario: AuthMockScenario;
}

/**
 * Chọn trạng thái trình bày khi phát triển; production luôn dùng cấu hình Supabase mặc định.
 * Scenario không phải cơ chế cấp quyền truy cập ứng dụng.
 */
export function resolveAuthRuntime(
  value: string | string[] | undefined,
  nodeEnvironment = process.env.NODE_ENV,
): AuthRuntimeConfig {
  // Trên môi trường thật, tham số trạng thái từ liên kết không được chuyển biểu mẫu sang kịch
  // bản mô phỏng.
  if (value === undefined || nodeEnvironment === "production") {
    return { mode: "supabase", scenario: "default" };
  }

  return { mode: "mock", scenario: parseAuthScenario(value) };
}
