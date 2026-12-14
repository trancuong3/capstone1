"use client";

import { useContext } from "react";

import {
  AppServicesContext,
  type AppServices,
} from "@/components/providers/app-services-provider";

// Màn đọc dùng chung các dịch vụ từ lúc mở phiên đến khi gửi lượt luyện và trả lời câu hỏi.
// Chỉ readingService ghi tiến độ từng trang.
export type ReadingServices = Pick<
  AppServices,
  | "bookService"
  | "childService"
  | "comprehensionService"
  | "devicePermissionService"
  | "pageMatchService"
  | "readingPresenceService"
  | "readingService"
  | "readingSocketAdapter"
  | "tutorService"
>;

export function useReadingServices(): ReadingServices {
  const services = useContext(AppServicesContext);

  if (!services) {
    throw new Error(
      "useReadingServices must be used inside AppServicesProvider.",
    );
  }

  return services;
}
