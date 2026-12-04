"use client";

import { useContext } from "react";
import { AdminServicesContext } from "@/components/providers/admin-services-provider";

/** Lấy adapter quản trị từ context; quyền admin vẫn được các API kiểm tra độc lập ở server. */
export function useAdminServices() {
  const services = useContext(AdminServicesContext);
  if (!services)
    throw new Error("useAdminServices requires AdminServicesProvider");
  return services;
}
