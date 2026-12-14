"use client";

import { useContext } from "react";

import { AuthRuntimeContext } from "@/components/auth/auth-service-provider";

/** Đọc trạng thái phiên chung để các màn hình phản ứng nhất quán với khởi tạo, đăng nhập và đăng xuất. */
export function useAuthRuntime() {
  // Các màn hình cần phân biệt đang khởi tạo, đã sẵn sàng và đang khôi phục mật khẩu dùng cùng
  // trạng thái từ provider.
  return useContext(AuthRuntimeContext);
}
