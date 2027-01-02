"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { deferService } from "@/components/providers/deferred-service";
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
  // The login page is also wrapped by the admin layout. Use one auth adapter
  // for both, including its in-flight initialization and sign-out listeners.
  const parentServices = useContext(AdminServicesContext);
  if (parentServices) return <>{children}</>;
  return <AdminServiceRoot>{children}</AdminServiceRoot>;
}

function AdminServiceRoot({ children }: { children: ReactNode }) {
  const services = useMemo<AdminServices>(
    () => ({
      auth: createSupabaseAdminAuthService(),
      books: deferService(
        async () =>
          (
            await import("@/lib/api/admin-book-service")
          ).createAdminBookService(),
        ["list", "get", "create", "update", "updateStatus", "delete"],
      ),
      bookContentQuality: deferService(
        async () =>
          (
            await import("@/lib/api/admin-book-content-quality-service")
          ).createAdminBookContentQualityService(),
        [
          "listReports",
          "getReport",
          "updateReportStatus",
          "listBooks",
          "getBook",
          "getBookRights",
          "upsertBookRights",
          "decideBook",
          "enqueueScan",
          "listScans",
          "getScan",
          "updateFinding",
          "retryPage",
          "listUserBooks",
          "getUserBookSubmission",
          "decideUserBookSubmission",
          "suspendUserBook",
          "listFlow2Candidates",
          "decideFlow2Candidate",
          "getOcrHardSampleRadar",
        ],
      ),
      metadataQuality: deferService(
        async () =>
          (
            await import("@/lib/api/admin-metadata-quality-service")
          ).createAdminMetadataQualityService(),
        ["get"],
      ),
      pages: deferService(
        async () =>
          (
            await import("@/lib/api/admin-page-service")
          ).createAdminPageService(),
        [
          "list",
          "listOcrJobs",
          "cancelOcrJob",
          "retryOcrJob",
          "getImage",
          "replaceImageAndReprocess",
          "upload",
          "reload",
          "updateStatus",
          "retire",
        ],
      ),
      parents: deferService(
        async () =>
          (
            await import("@/lib/api/admin-parent-service")
          ).createAdminParentService(),
        ["list", "getById", "update", "deactivate"],
      ),
      ocr: deferService(
        async () =>
          (
            await import("@/lib/api/ocr-review-service")
          ).createOcrReviewService(),
        [
          "getRevision",
          "saveDraft",
          "aiCorrectText",
          "runCombinedWorkflow",
          "getLatestWorkflow",
          "updateWorkflowCandidate",
          "decideWorkflowSafety",
          "decideWorkflowImageSafety",
          "retryWorkflow",
        ],
      ),
      revisions: deferService(
        async () =>
          (await import("@/lib/api/revision-service")).createRevisionService(),
        ["verifyBatch", "list", "createDraft", "verify", "reprocess"],
      ),
      audit: deferService(
        async () =>
          (await import("@/lib/api/audit-service")).createAuditService(),
        ["list"],
      ),
      health: deferService(
        async () =>
          (await import("@/lib/api/health-service")).createHealthService(),
        ["get", "wakeOcrWorker"],
      ),
      vireadTraining: deferService(
        async () =>
          (
            await import("@/lib/api/viread-training-service")
          ).createVireadTrainingService(),
        [
          "overview",
          "triggerFlow2",
          "driveStatus",
          "startDriveConnect",
          "completeDriveCallback",
          "connectDriveAppsScript",
          "connectDriveDesktop",
          "checkDriveHealth",
          "runDriveSelfTest",
          "disconnectDrive",
          "deleteJob",
          "requestEvaluation",
          "retry",
          "discardMismatchedCandidate",
          "closeUnbenchmarkedCandidate",
          "decide",
          "uploadFlow1ModelChunk",
          "activateFlow1Model",
        ],
      ),
    }),
    [],
  );
  return (
    <AdminServicesContext.Provider value={services}>
      {children}
    </AdminServicesContext.Provider>
  );
}
