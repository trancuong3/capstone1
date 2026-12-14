import type {
  AuthSessionSnapshot,
  AuthStateChangeListener,
  AuthUserSnapshot,
  CurrentUserRole,
  LoginRequest,
  ParentRegistrationInput,
  ParentRegistrationResult,
  PasswordChangeRequest,
  PasswordRecoveryRequest,
  PasswordResetRequest,
} from "@/types/auth";

export type AuthFailureReason =
  | "registration-validation"
  | "invalid-credentials"
  | "invalid-recovery-context"
  | "expired-recovery-context"
  | "unexpected";

export class AuthServiceError extends Error {
  constructor(
    public readonly reason: AuthFailureReason,
    message: string,
  ) {
    super(message);
    this.name = "AuthServiceError";
  }
}

export type OAuthProvider = "google" | "facebook";

/** Hợp đồng xác thực cho frontend, giúp biểu mẫu làm việc qua một API dùng chung. */
export interface AuthService {
  initialize(): Promise<void>;
  registerParent(
    input: ParentRegistrationInput,
  ): Promise<ParentRegistrationResult>;
  signIn(request: LoginRequest): Promise<AuthSessionSnapshot>;
  signInWithOAuth(provider: OAuthProvider): Promise<void>;
  // Xin liên kết chỉ cần email. Đặt lại qua liên kết cần phiên khôi phục, còn đổi trong cài đặt
  // phải xác minh mật khẩu hiện tại.
  requestPasswordReset(request: PasswordRecoveryRequest): Promise<void>;
  resetPassword(request: PasswordResetRequest): Promise<void>;
  changePassword(request: PasswordChangeRequest): Promise<void>;
  getSession(): Promise<AuthSessionSnapshot | null>;
  getCurrentUser(): Promise<AuthUserSnapshot | null>;
  getCurrentRole(): Promise<CurrentUserRole>;
  signOut(): Promise<void>;
  onAuthStateChange(listener: AuthStateChangeListener): () => void;
}
