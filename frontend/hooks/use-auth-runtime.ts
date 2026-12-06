"use client";

import { useContext } from "react";

import { AuthRuntimeContext } from "@/components/auth/auth-service-provider";

/** Đọc trạng thái phiên chung để các màn hình phản ứng nhất quán với khởi tạo, đăng nhập và đăng xuất. */
export function useAuthRuntime() {
  return useContext(AuthRuntimeContext);
}
