"use client";

import { useContext } from "react";

import { AppServicesContext } from "@/components/providers/app-services-provider";
import {
  createParentPrivateBookService,
  type ParentPrivateBookService,
} from "@/lib/api/parent-private-book-service";

const fallbackService = createParentPrivateBookService();

// Giữ cùng instance service cho danh sách và trình chỉnh sửa sách riêng trong khi component cập
// nhật.
export function useParentPrivateBookService(): ParentPrivateBookService {
  const context = useContext(AppServicesContext);
  return context?.parentPrivateBookService ?? fallbackService;
}
