"use client";

import { useContext } from "react";

import { AuthServiceContext } from "@/components/auth/auth-service-provider";

/** Lấy service xác thực từ provider; báo lỗi cấu hình nếu component nằm ngoài cây đã cấp service. */
export function useAuthService() {
  const service = useContext(AuthServiceContext);

  if (!service) {
    throw new Error("useAuthService must be used inside AuthServiceProvider.");
  }

  return service;
}
