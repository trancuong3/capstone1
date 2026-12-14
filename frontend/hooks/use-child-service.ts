"use client";

import { useContext } from "react";

import { AppServicesContext } from "@/components/providers/app-services-provider";
import type { ChildService } from "@/lib/api/child-service";

export function useChildService(): ChildService {
  const services = useContext(AppServicesContext);

  if (!services) {
    throw new Error("useChildService must be used inside AppServicesProvider.");
  }

  // Các màn hình tạo, chỉnh sửa và xác minh hồ sơ dùng chung dịch vụ để làm mới danh sách sau
  // thay đổi.
  return services.childService;
}
