import type { ParentRole, UUID } from "@/types/profile";

/** Dữ liệu đăng nhập gửi cho AuthService; mật khẩu không nằm trong snapshot phiên dùng cho UI. */
export interface LoginRequest {
  email: string;
  password: string;
}

/** Dữ liệu tạo tài khoản phụ huynh; client không được tự gửi role admin qua hợp đồng này. */
export interface ParentRegistrationInput {
  displayName: string;
  email: string;
  password: string;
}

export interface PasswordRecoveryRequest {
  email: string;
}

export interface PasswordResetRequest {
  newPassword: string;
}

export interface PasswordChangeRequest {
  currentPassword: string;
  newPassword: string;
}

export interface AuthUserSnapshot {
  readonly id: UUID;
  readonly email: string | null;
  readonly display_name: string | null;
  readonly providers?: readonly string[];
}

/** Trạng thái phiên tối thiểu cho giao diện, không chứa access token để dùng như dữ liệu hiển thị. */
export interface AuthSessionSnapshot {
  readonly user: AuthUserSnapshot;
  readonly expires_at: number | null;
}

/** Tách tài khoản cần xác nhận email khỏi trường hợp đã nhận được phiên hợp lệ sau đăng ký. */
export type ParentRegistrationResult =
  | {
      readonly status: "authenticated";
      readonly session: AuthSessionSnapshot;
    }
  | {
      readonly status: "email-confirmation-required";
      readonly session: null;
    };

/** Sự kiện phiên dùng chung để đồng bộ giao diện và dọn dữ liệu khi người dùng đổi tài khoản. */
export type AuthStateEvent =
  | "INITIAL_SESSION"
  | "PASSWORD_RECOVERY"
  | "SIGNED_IN"
  | "SIGNED_OUT"
  | "TOKEN_REFRESHED"
  | "USER_UPDATED"
  | "MFA_CHALLENGE_VERIFIED";

// Sự kiện có thể tới trước khi lời gọi khởi tạo hoàn tất.
// Người nhận cần xét cả loại sự kiện và phiên đi kèm.
export type AuthStateChangeListener = (
  event: AuthStateEvent,
  session: AuthSessionSnapshot | null,
) => void;

export type CurrentUserRole = ParentRole | null;

export type AuthServiceMode = "mock" | "supabase";

export type AuthMockScenario =
  | "default"
  | "loading"
  | "email-used"
  | "validation-error"
  | "invalid-credentials"
  | "safe-error"
  | "submitted"
  | "invalid-token"
  | "expired-token"
  | "success";
