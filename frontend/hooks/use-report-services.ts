"use client";

import { useContext } from "react";

import {
  AppServicesContext,
  type AppServices,
} from "@/components/providers/app-services-provider";

// Báo cáo kỳ, lịch sử từng phiên và lịch sử luyện từ đi qua ba dịch vụ riêng, cùng nhận hồ
// sơ đã được chọn trong tài khoản.
export type ReportServices = Pick<
  AppServices,
  | "bookService"
  | "childService"
  | "difficultWordService"
  | "reportService"
  | "sessionService"
>;

// Giữ tham chiếu ổn định cho các service mà màn lịch sử và tiến độ dùng trong hook tải dữ liệu.
export function useReportServices(): ReportServices {
  const services = useContext(AppServicesContext);

  if (!services) {
    throw new Error(
      "useReportServices must be used inside AppServicesProvider.",
    );
  }

  return services;
}
