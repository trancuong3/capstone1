"use client";

import { createContext, useMemo, type ReactNode } from "react";
import type { AdminAuthService } from "@/lib/api/admin-auth-service";
import type { AdminBookService } from "@/lib/api/admin-book-service";
import type { AdminBookContentQualityService } from "@/lib/api/admin-book-content-quality-service";
import type { AdminMetadataQualityService } from "@/lib/api/admin-metadata-quality-service";
import type { AdminPageService } from "@/lib/api/admin-page-service";
import type { AdminParentService } from "@/lib/api/admin-parent-service";
import type { AuditService } from "@/lib/api/audit-service";
import type { HealthService } from "@/lib/api/health-service";
import type { OcrReviewService } from "@/lib/api/ocr-review-service";
import type { RevisionService } from "@/lib/api/revision-service";
import type { VireadTrainingService } from "@/lib/api/viread-training-service";
import { createAdminBookService } from "@/lib/api/admin-book-service";
import { createAdminBookContentQualityService } from "@/lib/api/admin-book-content-quality-service";
import { createAdminMetadataQualityService } from "@/lib/api/admin-metadata-quality-service";
import { createAdminPageService } from "@/lib/api/admin-page-service";
import { createAdminParentService } from "@/lib/api/admin-parent-service";
import { createAuditService } from "@/lib/api/audit-service";
import { createHealthService } from "@/lib/api/health-service";
import { createOcrReviewService } from "@/lib/api/ocr-review-service";
import { createRevisionService } from "@/lib/api/revision-service";
import { createVireadTrainingService } from "@/lib/api/viread-training-service";
import { createSupabaseAdminAuthService } from "@/lib/supabase/admin-auth-service";
import type { AdminMockScenario } from "@/types/admin";

export interface AdminServices {
  auth: AdminAuthService;
  books: AdminBookService;
  bookContentQuality: AdminBookContentQualityService;
  metadataQuality: AdminMetadataQualityService;
  pages: AdminPageService;
  parents: AdminParentService;
  ocr: OcrReviewService;
  revisions: RevisionService;
  audit: AuditService;
  health: HealthService;
  vireadTraining?: VireadTrainingService;
}

export const AdminServicesContext = createContext<AdminServices | null>(null);

/**
 * Tạo các service thật một lần cho cây giao diện admin, gồm adapter đăng nhập Supabase.
 * Props tương thích cũ không cho phép chọn mock service hay bỏ qua phân quyền.
 */
export function AdminServicesProvider({
  children,
}: {
  /** @deprecated Kept for the existing Auth page; never selects a mock service. */
  authMode?: "mock" | "supabase";
  children: ReactNode;
  /** @deprecated Kept for Auth compatibility; ignored by all real data adapters. */
  scenario?: AdminMockScenario;
}) {
  // Các trang quản trị dùng chung dịch vụ đã tạo cho lần dựng này. Tham số kịch bản của màn
  // đăng nhập không thay dịch vụ xác thực thực tế.
  const services = useMemo<AdminServices>(
    () => ({
      auth: createSupabaseAdminAuthService(),
      books: createAdminBookService(),
      bookContentQuality: createAdminBookContentQualityService(),
      metadataQuality: createAdminMetadataQualityService(),
      pages: createAdminPageService(),
      parents: createAdminParentService(),
      ocr: createOcrReviewService(),
      revisions: createRevisionService(),
      audit: createAuditService(),
      health: createHealthService(),
      vireadTraining: createVireadTrainingService(),
    }),
    [],
  );
  return (
    <AdminServicesContext.Provider value={services}>
      {children}
    </AdminServicesContext.Provider>
  );
}
