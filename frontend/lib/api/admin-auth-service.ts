import type { AdminLoginRequest, AdminSessionUI } from "@/types/admin";

export type AdminAuthFailureReason =
  "invalid-credentials" | "forbidden" | "safe-error";

/** Lỗi đăng nhập quản trị, phân biệt sai thông tin, thiếu quyền và lỗi an toàn. */
export class AdminAuthError extends Error {
  constructor(readonly reason: AdminAuthFailureReason) {
    super("Admin authentication failed");
    this.name = "AdminAuthError";
  }
}

export function isAdminAuthError(error: unknown): error is AdminAuthError {
  return error instanceof AdminAuthError;
}

/** Hợp đồng đăng nhập/đăng xuất quản trị, tách UI khỏi cách triển khai Supabase. */
export interface AdminAuthService {
  signIn(request: AdminLoginRequest): Promise<AdminSessionUI>;
  signOut(): Promise<void>;
  // Đăng xuất hoặc thay thế danh tính đã được server xác minh cũng kết thúc phiên
  // quản trị hiện tại. Hàm trả về dùng để hủy theo dõi khi rời trang.
  onSignedOut?(
    listener: () => void,
    expectedActorId?: string | null,
  ): () => void;
}
