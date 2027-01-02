"use client";

import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  CheckCircle2,
  Clock3,
  FileSearch,
  FileUp,
  Image as ImageIcon,
  Lock,
  Pencil,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";

import { SmartOcrBlockReviewLoader } from "@/components/admin/smart-ocr-block-review";
import { BookCover } from "@/components/books/book-cover";
import {
  approvedStoryweaverCover,
  isStoryweaverSourceDeclaration,
} from "@/lib/books/storyweaver-cover";
import { createBookAssetsService } from "@/lib/api/book-assets-service";
import { BookCoverStudio } from "@/components/books/book-cover-studio";
import { PageIllustrationStudio } from "@/components/books/page-illustration-studio";
import { ParentOcrContributionCard } from "@/components/books/parent-ocr-contribution-card";
import { AiProgressBar } from "@/components/common/ai-progress-bar";
import { AuthenticatedImage } from "@/components/common/authenticated-image";
import { Button, ButtonLink } from "@/components/common/button";
import { EmptyState } from "@/components/common/empty-state";
import { Modal } from "@/components/common/modal";
import { OcrServiceStatusBanner } from "@/components/common/ocr-service-status-banner";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { useOptionalAiTaskCenter } from "@/components/tasks/ai-task-center-provider";
import { useAiProgress } from "@/hooks/use-ai-progress";
import { useApiActorGeneration } from "@/hooks/use-api-actor-generation";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { useOcrWorkerStatus } from "@/hooks/use-ocr-worker-status";
import { useParentPrivateBookService } from "@/hooks/use-parent-private-book-service";
import { clearPrivateMediaMemoryCache } from "@/lib/api/api-client";
import {
  canAddPrivatePage,
  completePrivatePageChecks,
  currentPrivateReview,
  requiresParentEdit,
  reviewedAllText,
  reviewedFullImage,
} from "@/lib/books/private-page-review";
import {
  emitStudioTasksChanged,
  STUDIO_TASKS_CHANGED_EVENT,
} from "@/lib/api/global-tasks-service";
import { getApiActorSignal } from "@/lib/api/read-cache";
import {
  forgetPendingParentUpload,
  readPendingParentUpload,
  rememberPendingParentUpload,
} from "@/lib/cache/parent-upload-receipt-storage";
import { isServiceError } from "@/lib/api/service-error";
import { UnsafeScanSourceError } from "@/lib/reading/scan-image-preprocess";
import {
  assertPrivateUploadMetadata,
  preparePrivateBookUpload,
  PrivateUploadFileError,
} from "@/lib/books/private-upload-file";
import { CHILD_GRADES } from "@/types/child";
import type { BookPresentationAssetDTO } from "@/types/book-assets";
import type {
  GlobalTaskStatus,
  StudioTasksChangedDetail,
} from "@/types/global-tasks";
import {
  SOURCE_USAGE_OPTIONS,
  type ParentPageSubmissionDTO,
  type ParentPrivateBookDetailDTO,
  type ParentPrivatePageDTO,
  type SourceUsageType,
  type SubmissionWorkflowStatus,
  type ToolCheckScopeDTO,
} from "@/types/parent-private-book";

const ACCEPTED_UPLOAD_EXTENSIONS =
  ".jpg,.jpeg,.png,.webp,.bmp,.tif,.tiff,.pdf,.docx,image/jpeg,image/png,image/webp,image/bmp,image/tiff,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const WORKFLOW_BADGE_STYLES: Record<SubmissionWorkflowStatus, string> = {
  CHECKING: "border-primary/30 bg-sky text-primary-hover",
  PASSED_READY_TO_ADD: "border-emerald-300 bg-emerald-100 text-emerald-950",
  NEEDS_ADMIN_REVIEW: "border-amber-300 bg-amber-100 text-amber-950",
  CHECK_FAILED: "border-rose-300 bg-rose-100 text-rose-900",
  PENDING_ADMIN: "border-indigo-300 bg-indigo-100 text-indigo-950",
  APPROVED_READY_TO_ADD: "border-emerald-400 bg-emerald-100 text-emerald-950",
  REJECTED: "border-rose-300 bg-rose-100 text-rose-900",
  NEEDS_RECHECK: "border-orange-300 bg-orange-100 text-orange-950",
  ADDED_TO_BOOK: "border-teal-300 bg-teal-100 text-teal-950",
  CANCELLED: "border-slate-300 bg-slate-100 text-slate-700",
};

const STAGE_LABEL_KEYS: Record<string, string> = {
  PENDING: "privateManager.statusLabels.PENDING",
  PENDING_POST_OCR: "privateManager.statusLabels.PENDING_POST_OCR",
  RUNNING: "privateManager.statusLabels.RUNNING",
  COMPLETED: "privateManager.statusLabels.COMPLETED",
  PASSED: "privateManager.statusLabels.PASSED",
  FLAGGED: "privateManager.statusLabels.FLAGGED",
  NO_TEXT_DETECTED: "privateManager.statusLabels.NO_TEXT_DETECTED",
  SKIPPED: "privateManager.statusLabels.SKIPPED",
  FAILED: "privateManager.statusLabels.FAILED",
};

function mapSubmissionStatusToGlobalTaskStatus(
  status: SubmissionWorkflowStatus | undefined,
): GlobalTaskStatus | undefined {
  switch (status) {
    case "PASSED_READY_TO_ADD":
    case "APPROVED_READY_TO_ADD":
    case "ADDED_TO_BOOK":
      return "SUCCEEDED";
    case "NEEDS_ADMIN_REVIEW":
    case "PENDING_ADMIN":
    case "NEEDS_RECHECK":
      return "WAITING_FOR_REVIEW";
    case "CHECK_FAILED":
    case "REJECTED":
      return "FAILED";
    case "CANCELLED":
      return "CANCELLED";
    case "CHECKING":
      return "RUNNING";
    default:
      return undefined;
  }
}

function generateClientKey(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `upload-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function errorText(error: unknown, fallback: string): string {
  if (isServiceError(error) && error.message) {
    return error.message;
  }
  return fallback;
}

function isOcrQueueFullError(error: unknown): boolean {
  if (!isServiceError(error)) return false;
  return error.status === 429 || error.provider_code === "OCR_QUEUE_FULL";
}

function extractRetryAfterSeconds(error: unknown): number {
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    for (const key of ["retry_after_seconds", "retryAfterSeconds"]) {
      const val = record[key];
      if (typeof val === "number" && Number.isFinite(val) && val > 0) {
        return Math.ceil(val);
      }
    }
  }
  if (isServiceError(error) && error.message) {
    const match = error.message.match(/(\d+)\s*(?:s|sec|giây)/i);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return 30;
}

function formatActionError(
  error: unknown,
  fallback: string,
  t: BooksTranslateFn,
): string {
  if (isOcrQueueFullError(error)) {
    return t("privateManager.queueFullNotice", {
      seconds: extractRetryAfterSeconds(error),
    });
  }
  return errorText(error, fallback);
}

const VALID_SOURCE_TYPES = new Set<string>(
  SOURCE_USAGE_OPTIONS.map((opt) => opt.value),
);

function parseBookSourceDeclaration(raw: string | null): {
  sourceType: SourceUsageType;
  sourceNote: string;
} {
  const cleaned = (raw ?? "").trim();
  if (!cleaned) {
    return { sourceType: "OWNED_PHYSICAL_BOOK", sourceNote: "" };
  }
  if (cleaned.startsWith("[") && cleaned.includes("]")) {
    const closeIdx = cleaned.indexOf("]");
    const tag = cleaned.slice(1, closeIdx).trim();
    const rest = cleaned.slice(closeIdx + 1).trim();
    if (VALID_SOURCE_TYPES.has(tag)) {
      return { sourceType: tag as SourceUsageType, sourceNote: rest };
    }
  }
  return { sourceType: "OWNED_PHYSICAL_BOOK", sourceNote: cleaned };
}

type BooksTranslateFn = ReturnType<typeof useTranslations>;

function stageStatusLabel(
  status: string,
  stage: "ocr" | "proofread" | "safety",
  previousDone: boolean,
  t: BooksTranslateFn,
  tCommon: BooksTranslateFn,
): string {
  if (stage !== "ocr" && status === "PENDING") {
    return previousDone
      ? tCommon("states.pending")
      : t("privateManager.statusLabels.PENDING_POST_OCR");
  }
  if (status === "RUNNING") {
    if (stage === "proofread") return tCommon("aiProgress.proofreading");
    if (stage === "safety") return tCommon("aiProgress.safetyChecking");
  }
  return STAGE_LABEL_KEYS[status] ? t(STAGE_LABEL_KEYS[status]) : status;
}

function parentNoticeMeta(
  sub: ParentPageSubmissionDTO,
  t: BooksTranslateFn,
): { className: string; title: string } {
  if (sub.workflow_status === "CHECK_FAILED") {
    return {
      className: "border-rose-300 bg-rose-50 text-rose-950",
      title: t("privateManager.toolCheckFailedNotice"),
    };
  }
  if (sub.workflow_status === "REJECTED") {
    return {
      className: "border-rose-300 bg-rose-50 text-rose-950",
      title: t("privateManager.toolCheckRejectedNotice"),
    };
  }
  if (
    currentPrivateReview(sub) ||
    (sub.workflow_status === "ADDED_TO_BOOK" && completePrivatePageChecks(sub))
  ) {
    return {
      className: "border-emerald-300 bg-emerald-50 text-emerald-950",
      title: t("privateManager.toolCheckPassedNotice"),
    };
  }
  if (sub.workflow_status === "CHECKING") {
    return {
      className: "border-primary/30 bg-sky text-primary-hover",
      title: t("privateManager.toolCheckCheckingNotice"),
    };
  }
  if (sub.workflow_status === "NEEDS_RECHECK") {
    return {
      className: "border-orange-300 bg-orange-50 text-orange-950",
      title: t("privateManager.toolCheckRecheckNotice"),
    };
  }
  if (sub.tool_check_findings_count > 0) {
    return {
      className: "border-amber-300 bg-amber-50 text-amber-950",
      title: t("privateManager.toolCheckFlaggedNotice", {
        count: sub.tool_check_findings_count,
      }),
    };
  }
  return {
    className: "border-amber-300 bg-amber-50 text-amber-950",
    title: t("privateManager.toolCheckAdminNotice"),
  };
}

function describeToolCheckScope(
  scope: ToolCheckScopeDTO,
  t: BooksTranslateFn,
): string {
  const parts: string[] = [];
  if (scope.modality !== "TEXT_AND_FULL_PAGE_IMAGE") {
    parts.push(t("privateManager.toolScopeBase"));
  } else {
    parts.push(t("privateManager.toolScopeModality"));
  }
  if (scope.local_ai_enforced) {
    parts.push(t("privateManager.toolScopeLocalModel"));
  } else {
    parts.push(t("privateManager.toolScopeCloudAi"));
  }
  if (!reviewedFullImage(scope)) {
    parts.push(t("privateManager.toolScopeNoImage"));
  }
  if (scope.copyright_scanner_status === "NOT_CONFIGURED") {
    parts.push(t("privateManager.toolScopeNoCopyright"));
  }
  return `${parts.join("; ")}.`;
}

// The source page number belongs to the uploaded file, not to the book.
// Never expose an absolute path or control characters in a source label.
function safeSubmissionSourceName(sub: ParentPageSubmissionDTO): string {
  const basename =
    sub.source_file_name.split(/[\\/]/u).filter(Boolean).pop() ?? "";
  const visible = Array.from(basename)
    .filter((character) => {
      const point = character.codePointAt(0) ?? 0;
      return (
        point >= 32 &&
        !(point >= 127 && point <= 159) &&
        !(point >= 0x202a && point <= 0x202e) &&
        !(point >= 0x2066 && point <= 0x2069)
      );
    })
    .join("")
    .trim();
  return visible || sub.source_format;
}

function lockReasonForSubmission(
  sub: ParentPageSubmissionDTO,
  t: BooksTranslateFn,
  ocrWorkerOffline = false,
): string | null {
  if (sub.duplicate_warning) return t("privateManager.duplicateWarning");
  if (canAddPrivatePage(sub)) return null;
  if (sub.workflow_status === "ADDED_TO_BOOK") {
    return t("privateManager.reasonAdded");
  }
  if (requiresParentEdit(sub)) return t("privateManager.reasonRejected");
  if (sub.tool_check_policy_blocked) {
    return t("privateManager.reasonBlocked");
  }
  if (sub.workflow_status === "CHECKING") {
    if (ocrWorkerOffline && sub.ocr_status === "PENDING") {
      return t("privateManager.reasonQueuedOffline");
    }
    return t("privateManager.reasonChecking");
  }
  if (sub.workflow_status === "NEEDS_ADMIN_REVIEW") {
    return t("privateManager.reasonNeedsAdminReview");
  }
  if (sub.workflow_status === "PENDING_ADMIN") {
    return t("privateManager.reasonPendingAdmin");
  }
  if (sub.workflow_status === "REJECTED") {
    return t("privateManager.reasonRejected");
  }
  if (sub.workflow_status === "CHECK_FAILED") {
    return t("privateManager.reasonCheckFailed");
  }
  if (sub.workflow_status === "NEEDS_RECHECK") {
    if (
      sub.tool_check_status === "FLAGGED" ||
      sub.tool_check_findings_count > 0
    ) {
      return t("privateManager.reasonBlocked");
    }
    if (sub.tool_check_status === "PASSED") {
      const action = sub.can_retry
        ? t("privateManager.retryCheckAction")
        : t("privateManager.refreshStatus");
      if (!reviewedFullImage(sub.tool_check_scope))
        return t("privateManager.reasonImageIncomplete", { action });
      if (!reviewedAllText(sub.tool_check_scope))
        return t("privateManager.reasonTextIncomplete", { action });
      return t("privateManager.reasonReviewIncomplete", { action });
    }
    return t("privateManager.reasonNeedsRecheck");
  }
  if (sub.proofread_suggestions.length > 0 && !sub.spelling_accepted) {
    return t("privateManager.reasonNeedProofreadAccept");
  }
  return t("privateManager.reasonFallback");
}

type SubmissionFilterGroup =
  "ALL" | "CHECKING" | "READY" | "ADMIN" | "DUPLICATE" | "FAILED" | "ADDED";

function submissionFilterGroup(
  sub: ParentPageSubmissionDTO,
): Exclude<SubmissionFilterGroup, "ALL"> {
  if (sub.duplicate_warning) return "DUPLICATE";
  if (sub.workflow_status === "ADDED_TO_BOOK") return "ADDED";
  if (sub.workflow_status === "CHECKING") return "CHECKING";
  if (
    sub.workflow_status === "CHECK_FAILED" ||
    sub.workflow_status === "REJECTED" ||
    sub.workflow_status === "NEEDS_RECHECK"
  ) {
    return "FAILED";
  }
  if (
    sub.workflow_status === "NEEDS_ADMIN_REVIEW" ||
    sub.workflow_status === "PENDING_ADMIN"
  ) {
    return "ADMIN";
  }
  if (currentPrivateReview(sub)) {
    return "READY";
  }
  return "CHECKING";
}

function describeStageErrorHint(
  code: string | null | undefined,
  t: BooksTranslateFn,
): string | null {
  if (!code) return null;
  const upper = code.toUpperCase();
  if (upper.includes("TIMEOUT")) {
    return t("privateManager.workerErrorTimeout");
  }
  if (
    upper.includes("UNAVAILABLE") ||
    upper.includes("OFFLINE") ||
    upper.includes("CONNECT") ||
    upper.includes("WORKER")
  ) {
    return t("privateManager.workerErrorPaused");
  }
  if (
    upper.includes("BUSY") ||
    upper.includes("RATE") ||
    upper.includes("429") ||
    upper.includes("QUOTA") ||
    upper.includes("ALL_PROVIDERS_SKIPPED")
  ) {
    return t("privateManager.workerErrorOverloaded");
  }
  if (upper.includes("OCR")) {
    return t("privateManager.workerErrorNoText");
  }
  return null;
}

const OVERVIEW_CHIPS_PAGE_SIZE = 16;
const SUBMISSIONS_PAGE_SIZE = 10;
const COMMITTED_PAGES_PAGE_SIZE = 12;

interface AccountScopeState {
  boundUserId: string;
  epoch: number;
}

function resolveNextAccountScope(
  prev: AccountScopeState,
  currentUserId: string,
): AccountScopeState | null {
  if (!currentUserId) {
    if (prev.boundUserId) {
      return { boundUserId: "", epoch: prev.epoch + 1 };
    }
    return null;
  }
  if (!prev.boundUserId) {
    return { boundUserId: currentUserId, epoch: prev.epoch };
  }
  if (prev.boundUserId !== currentUserId) {
    return { boundUserId: currentUserId, epoch: prev.epoch + 1 };
  }
  return null;
}

function isStageDone(status: string): boolean {
  return (
    status === "COMPLETED" ||
    status === "PASSED" ||
    status === "FLAGGED" ||
    status === "NO_TEXT_DETECTED" ||
    status === "SKIPPED"
  );
}

function SubmissionCheckingProgressBar({
  submission,
}: {
  submission: ParentPageSubmissionDTO;
}) {
  const tCommon = useTranslations("common");
  const t = useTranslations("books");
  const isChecking = submission.workflow_status === "CHECKING";

  const derivedPercent = useMemo(() => {
    if (!isChecking) return null;
    if (
      typeof submission.progress_pct === "number" &&
      Number.isFinite(submission.progress_pct)
    ) {
      return submission.progress_pct;
    }
    if (!isStageDone(submission.ocr_status)) {
      return submission.ocr_status === "RUNNING" ? 22 : 10;
    }
    if (!isStageDone(submission.proofread_status)) {
      return submission.proofread_status === "RUNNING" ? 54 : 38;
    }
    if (!isStageDone(submission.tool_check_status)) {
      return submission.tool_check_status === "RUNNING" ? 82 : 70;
    }
    return 94;
  }, [
    isChecking,
    submission.ocr_status,
    submission.progress_pct,
    submission.proofread_status,
    submission.tool_check_status,
  ]);

  const currentStage = !isStageDone(submission.ocr_status)
    ? {
        status: submission.ocr_status,
        kind: "ocr" as const,
        title: t("privateManager.stepOcrTitle"),
        activeLabel: tCommon("aiProgress.ocrExtracting"),
      }
    : !isStageDone(submission.proofread_status)
      ? {
          status: submission.proofread_status,
          kind: "proofread" as const,
          title: t("privateManager.stepProofreadTitle"),
          activeLabel: tCommon("aiProgress.proofreading"),
        }
      : !isStageDone(submission.tool_check_status)
        ? {
            status: submission.tool_check_status,
            kind: "safety" as const,
            title: t("privateManager.stepSafetyTitle"),
            activeLabel: tCommon("aiProgress.safetyChecking"),
          }
        : null;
  const stageRunning = currentStage?.status === "RUNNING";
  const stageLabel = currentStage
    ? stageRunning
      ? currentStage.activeLabel
      : `${stageStatusLabel(currentStage.status, currentStage.kind, true, t, tCommon)} · ${currentStage.title}`
    : tCommon("aiProgress.finalizing");

  const receivedAt = Date.parse(submission.created_at);
  const progress = useAiProgress({
    active: isChecking,
    realPercent: derivedPercent,
    // A durable backend milestone is still an estimate, but elapsed browser
    // time must not invent a second percentage or reset it on navigation.
    progressMode: "measured",
    elapsedFromMs: Number.isFinite(receivedAt) ? receivedAt : null,
    resetKey: submission.id,
  });

  if (!isChecking) return null;

  return (
    <AiProgressBar
      active={stageRunning}
      estimated
      elapsedSeconds={
        Number.isFinite(receivedAt) ? progress.elapsedSeconds : undefined
      }
      label={stageLabel}
      percent={progress.percent}
      size="sm"
      testId={`submission-progress-${submission.id}`}
    />
  );
}

interface ParentPrivateBookManagerProps {
  bookId: string;
  returnPage?: number;
  taskTarget?: string;
}

// Mở màn quản lý cho tài khoản đang đăng nhập và đặt lại trạng thái riêng khi thay đổi phiên người
// dùng.
export function ParentPrivateBookManager({
  bookId,
  returnPage = 1,
  taskTarget,
}: ParentPrivateBookManagerProps) {
  const authRuntime = useAuthRuntime();
  const loginGeneration = useApiActorGeneration();
  const currentUserId = authRuntime.session?.user?.id ?? "";
  const [accountScope, setAccountScope] = useState<AccountScopeState>(() => ({
    boundUserId: currentUserId,
    epoch: 0,
  }));
  const nextAccountScope = resolveNextAccountScope(accountScope, currentUserId);
  if (nextAccountScope) {
    setAccountScope(nextAccountScope);
  }
  return (
    <ParentPrivateBookManagerContent
      key={`account-${accountScope.epoch}:${loginGeneration}:${bookId}`}
      bookId={bookId}
      currentUserId={currentUserId}
      returnPage={returnPage}
      taskTarget={taskTarget}
    />
  );
}

function ParentPrivateBookManagerContent({
  bookId,
  currentUserId,
  returnPage = 1,
  taskTarget,
}: ParentPrivateBookManagerProps & { currentUserId: string }) {
  const { formatNumber } = useI18n();
  const t = useTranslations("books");
  const tErrors = useTranslations("errors");
  const ocr = useTranslations("ocr");
  const tCommon = useTranslations("common");
  const isMobile = useIsMobileViewport();
  const service = useParentPrivateBookService();
  const taskCenter = useOptionalAiTaskCenter();
  const router = useRouter();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const detailRequestIdRef = useRef(0);
  const backHref =
    returnPage > 1 ? `/my-books?page=${Math.floor(returnPage)}` : "/my-books";

  const [detail, setDetail] = useState<ParentPrivateBookDetailDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [retryingAllFailed, setRetryingAllFailed] = useState(false);
  const retryAllProgress = useAiProgress({
    active: retryingAllFailed,
    expectedDurationMs: 6_000,
  });
  const [statusFilter, setStatusFilter] =
    useState<SubmissionFilterGroup>("ALL");
  const [overviewPage, setOverviewPage] = useState(1);
  const [submissionsPage, setSubmissionsPage] = useState(1);
  const [committedPage, setCommittedPage] = useState(1);
  const taskTargetRef = useRef<HTMLElement>(null);
  const lastFocusedTask = useRef<string | null>(null);

  // Jump once per task link, after the private book has loaded and its target is mounted.
  // Background refreshes and manual pagination must never take the user back to that card.
  useEffect(() => {
    if (!taskTarget) {
      lastFocusedTask.current = null;
      return;
    }
    if (
      loading ||
      !detail ||
      loadError ||
      lastFocusedTask.current === taskTarget
    )
      return;
    const submission = taskTarget.startsWith("submission-");
    const index = submission
      ? detail.submissions
          .filter((item) => item.workflow_status !== "CANCELLED")
          .findIndex((item) => `submission-${item.id}` === taskTarget)
      : detail.pages.findIndex((page) => `page-${page.page_id}` === taskTarget);
    if (index < 0) return;

    const frame = requestAnimationFrame(() => {
      const target = taskTargetRef.current;
      if (target) {
        lastFocusedTask.current = taskTarget;
        target.focus({ preventScroll: true });
        target.scrollIntoView?.({ block: "start" });
      } else if (submission) {
        setStatusFilter("ALL");
        setSubmissionsPage(Math.floor(index / SUBMISSIONS_PAGE_SIZE) + 1);
      } else {
        setCommittedPage(Math.floor(index / COMMITTED_PAGES_PAGE_SIZE) + 1);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [
    committedPage,
    detail,
    loadError,
    loading,
    statusFilter,
    submissionsPage,
    taskTarget,
  ]);

  // Upload form state
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploadIdempotencyKey, setUploadIdempotencyKey] = useState<string>(() =>
    generateClientKey(),
  );
  // Follow the book declaration until the parent overrides a field for this upload.
  const bookSource = parseBookSourceDeclaration(
    detail?.book.source_declaration ?? null,
  );
  const [sourceTypeOverride, setUploadSourceType] =
    useState<SourceUsageType | null>(null);
  const [sourceNoteOverride, setUploadSourceNote] = useState<string | null>(
    null,
  );
  const uploadSourceType = sourceTypeOverride ?? bookSource.sourceType;
  const uploadSourceNote =
    sourceNoteOverride ??
    (uploadSourceType === bookSource.sourceType ? bookSource.sourceNote : "");
  const [uploading, setUploading] = useState(false);
  const [uploadRefreshPending, setUploadRefreshPending] = useState(false);
  const uploadLockRef = useRef(false);
  const [pendingUploadKey, setPendingUploadKey] = useState<string | null>(() =>
    readPendingParentUpload(currentUserId, bookId),
  );
  const [checkingUploadReceipt, setCheckingUploadReceipt] = useState(false);
  const [receiptCheckNonce, setReceiptCheckNonce] = useState(0);
  const uploadLocked =
    !currentUserId ||
    uploading ||
    uploadRefreshPending ||
    pendingUploadKey !== null;
  const uploadProgressStages = useMemo(
    () => [
      { atPct: 0, label: tCommon("aiProgress.preparing") },
      { atPct: 24, label: tCommon("aiProgress.uploading") },
      { atPct: 62, label: tCommon("aiProgress.ocrExtracting") },
      { atPct: 86, label: tCommon("aiProgress.finalizing") },
    ],
    [tCommon],
  );
  const uploadProgress = useAiProgress({
    active: uploading,
    stages: uploadProgressStages,
    expectedDurationMs: 12_000,
  });

  // Per-submission UI state
  const [editingSubId, setEditingSubId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [editSourceType, setEditSourceType] = useState<SourceUsageType>(
    "OWNED_PHYSICAL_BOOK",
  );
  const [editSourceNote, setEditSourceNote] = useState("");

  const [reviewFormSubId, setReviewFormSubId] = useState<string | null>(null);
  const [reviewSourceType, setReviewSourceType] = useState<SourceUsageType>(
    "OWNED_PHYSICAL_BOOK",
  );
  const [reviewSourceNote, setReviewSourceNote] = useState("");
  const [reviewRequestNote, setReviewRequestNote] = useState("");

  // Book Edit, Cover Studio & Delete state
  const [showCoverStudio, setShowCoverStudio] = useState(false);
  const [activeCoverAsset, setActiveCoverAsset] =
    useState<BookPresentationAssetDTO | null>(null);
  const coverUpdateRef = useRef(0);
  const hasStoryweaverSource = isStoryweaverSourceDeclaration(
    detail?.book.source_declaration,
  );
  const lookupStoryCover = Boolean(
    hasStoryweaverSource &&
    detail?.book.id === bookId &&
    detail.book.lifecycle_status === "ACTIVE" &&
    detail.book.moderation_status === "ACTIVE",
  );
  useEffect(() => {
    if (!lookupStoryCover || !currentUserId) return;
    const controller = new AbortController();
    const updateAtStart = coverUpdateRef.current;
    void createBookAssetsService()
      .getBookAssets(bookId, controller.signal)
      .then((summary) => {
        if (
          !controller.signal.aborted &&
          coverUpdateRef.current === updateAtStart
        ) {
          setActiveCoverAsset(approvedStoryweaverCover(bookId, summary));
        }
      })
      .catch(() => {
        if (
          !controller.signal.aborted &&
          coverUpdateRef.current === updateAtStart
        ) {
          setActiveCoverAsset(null);
        }
      });
    return () => controller.abort();
  }, [bookId, currentUserId, lookupStoryCover]);
  const [showEditBookForm, setShowEditBookForm] = useState(false);
  const [editBookTitle, setEditBookTitle] = useState("");
  const [editBookAuthor, setEditBookAuthor] = useState("");
  const [editBookMinGrade, setEditBookMinGrade] = useState<number>(1);
  const [editBookMaxGrade, setEditBookMaxGrade] = useState<number>(3);
  const [editBookSourceType, setEditBookSourceType] = useState<SourceUsageType>(
    "OWNED_PHYSICAL_BOOK",
  );
  const [editBookSourceNote, setEditBookSourceNote] = useState("");
  const [confirmDeleteBook, setConfirmDeleteBook] = useState(false);

  // Committed Page Edit & Delete state
  const [editingPageId, setEditingPageId] = useState<string | null>(null);
  const [editPageText, setEditPageText] = useState("");
  const [editPageNumber, setEditPageNumber] = useState<number>(1);
  const [editPageSourceType, setEditPageSourceType] = useState<SourceUsageType>(
    "OWNED_PHYSICAL_BOOK",
  );
  const [editPageSourceNote, setEditPageSourceNote] = useState("");
  const [confirmDeletePageId, setConfirmDeletePageId] = useState<string | null>(
    null,
  );
  const [illustrationStudioPageId, setIllustrationStudioPageId] = useState<
    string | null
  >(null);
  const [smartOcrPageId, setSmartOcrPageId] = useState<string | null>(null);

  // Lấy metadata, trang đã thêm và các bài gửi đang xử lý của cuốn. Yêu cầu nhẹ dùng trong các lần
  // thăm dò.
  const loadDetail = useCallback(
    async (silent = false, options?: { readonly summaryOnly?: boolean }) => {
      const requestId = ++detailRequestIdRef.current;
      if (!silent) {
        setLoading(true);
      }
      setLoadError(null);
      setNotFound(false);
      try {
        const useSummaryOnly = Boolean(options?.summaryOnly);
        const data = await service.get(
          bookId,
          undefined,
          useSummaryOnly ? { summaryOnly: true } : undefined,
        );
        if (requestId !== detailRequestIdRef.current) return;
        // Summary polls still contain every current workflow field and an
        // authorized media URL. Do not re-request the same detail after each
        // transition or retain an old signed link from a superseded version.
        setDetail(data);
      } catch (error) {
        if (requestId !== detailRequestIdRef.current) return;
        if (isServiceError(error) && error.status === 404) {
          setDetail(null);
          setNotFound(true);
        } else {
          setLoadError(errorText(error, t("privateManager.loadErrorFallback")));
        }
      } finally {
        // A silent refresh can supersede a visible refresh. Only the newest
        // request owns loading state, regardless of how it was started.
        if (requestId === detailRequestIdRef.current) {
          setLoading(false);
        }
      }
    },
    [bookId, service, t],
  );

  useEffect(() => {
    return () => {
      clearPrivateMediaMemoryCache();
    };
  }, []);

  useEffect(() => {
    const requestId = ++detailRequestIdRef.current;
    const controller = new AbortController();
    void service
      .get(bookId, controller.signal)
      .then((data) => {
        if (requestId !== detailRequestIdRef.current) return;
        setDetail(data);
        setNotFound(false);
        setLoadError(null);
      })
      .catch((error: unknown) => {
        if (
          controller.signal.aborted ||
          requestId !== detailRequestIdRef.current
        ) {
          return;
        }
        if (isServiceError(error) && error.status === 404) {
          setDetail(null);
          setNotFound(true);
        } else {
          setLoadError(errorText(error, t("privateManager.loadErrorFallback")));
        }
      })
      .finally(() => {
        if (requestId === detailRequestIdRef.current) setLoading(false);
      });
    return () => {
      detailRequestIdRef.current += 1;
      controller.abort();
    };
  }, [bookId, currentUserId, service, t]);

  // On initial auth hydration the account may arrive after the first render.
  // Restore the opaque marker only for this parent and this book.
  useEffect(() => {
    let active = true;
    const stored = readPendingParentUpload(currentUserId, bookId);
    if (stored)
      void Promise.resolve().then(() => {
        if (active) setPendingUploadKey(stored);
      });
    return () => {
      active = false;
    };
  }, [bookId, currentUserId]);

  useEffect(() => {
    if (!pendingUploadKey || uploading || !currentUserId) return;
    const requestKey = pendingUploadKey;
    const controller = new AbortController();
    const actorSignal = getApiActorSignal();
    let running = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    const stopped = () => controller.signal.aborted || actorSignal.aborted;
    const lookup = async () => {
      if (stopped() || running) return;
      running = true;
      attempts += 1;
      setCheckingUploadReceipt(true);
      try {
        const receipt = await service.getUploadReceipt(
          bookId,
          requestKey,
          controller.signal,
        );
        if (stopped()) return;
        if (receipt.book_id !== bookId || receipt.request_key !== requestKey)
          throw new Error("Unexpected upload receipt");
        // Only a matching committed receipt resolves an interrupted upload.
        forgetPendingParentUpload(currentUserId, bookId, requestKey);
        setPendingUploadKey(null);
        setActionError(null);
        setActionNotice(
          t("privateManager.uploadAcceptedNotice", {
            total: receipt.total_pages,
            format: receipt.source_format,
          }),
        );
        setSelectedFile(null);
        if (fileInputRef.current) fileInputRef.current.value = "";
        setUploadIdempotencyKey(generateClientKey());
        emitStudioTasksChanged({ portal: "parent", actorId: currentUserId });
        setUploadRefreshPending(true);
        void loadDetail(true, { summaryOnly: true }).finally(() => {
          if (!actorSignal.aborted) setUploadRefreshPending(false);
        });
      } catch (error) {
        if (stopped()) return;
        // One bounded second GET can catch a transaction still committing.
        // A missing receipt is never interpreted as a failed upload or an
        // instruction to resend it; the parent can check again explicitly.
        if (
          attempts < 2 &&
          isServiceError(error) &&
          (error.status === 404 || error.retryable)
        ) {
          timer = setTimeout(() => {
            timer = null;
            void lookup();
          }, 2_500);
        }
      } finally {
        running = false;
        if (!stopped() && timer === null) setCheckingUploadReceipt(false);
      }
    };
    // A route remount can occur before the old upload receives its acknowledgement.
    // React to that meaningful event, without a continuous extra polling loop.
    const onTasksChanged = (event: Event) => {
      const metadata = (event as CustomEvent<StudioTasksChangedDetail>).detail;
      if (metadata?.portal && metadata.portal !== "parent") return;
      if (metadata?.actorId && metadata.actorId !== currentUserId) return;
      if (!stopped() && !running && timer === null) {
        attempts = 0;
        void lookup();
      }
    };
    window.addEventListener(STUDIO_TASKS_CHANGED_EVENT, onTasksChanged);
    void Promise.resolve().then(lookup);
    return () => {
      controller.abort();
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener(STUDIO_TASKS_CHANGED_EVENT, onTasksChanged);
    };
  }, [
    bookId,
    currentUserId,
    loadDetail,
    pendingUploadKey,
    receiptCheckNonce,
    service,
    t,
    uploading,
  ]);

  const ocrWorker = useOcrWorkerStatus({
    onRecovered: () => {
      void loadDetail(true);
    },
  });
  const ocrWorkerOffline = ocrWorker.isUnavailable;

  // Auto-poll while any submission is CHECKING with exponential backoff (3s -> 15s),
  // in-flight overlap guard, tab-visibility pause, and gentle >=12s cadence when OCR is offline.
  const hasCheckingSubmission = Boolean(
    detail?.submissions.some((sub) => sub.workflow_status === "CHECKING"),
  );
  const pollInFlightRef = useRef(false);
  const workerOfflineRef = useRef<boolean>(ocrWorkerOffline);
  useEffect(() => {
    workerOfflineRef.current = ocrWorkerOffline;
  }, [ocrWorkerOffline]);

  useEffect(() => {
    if (!hasCheckingSubmission || ocrWorker.isChecking) return;
    let active = true;
    let timerId: number | null = null;
    let idleTicks = 0;
    const ONLINE_BASE_POLL_MS = 3_000;
    const ONLINE_MAX_POLL_MS = 6_000;
    const OFFLINE_MIN_POLL_MS = 12_000;
    const OFFLINE_MAX_POLL_MS = 15_000;

    const clearTimer = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    const nextDelayMs = () => {
      if (workerOfflineRef.current) {
        // Gentle 12-15s cadence while laptop OCR worker is offline to protect Render DB.
        return idleTicks <= 1 ? OFFLINE_MIN_POLL_MS : OFFLINE_MAX_POLL_MS;
      }
      const step = Math.min(2, idleTicks);
      return Math.min(
        ONLINE_MAX_POLL_MS,
        Math.round(ONLINE_BASE_POLL_MS * Math.pow(1.35, step)),
      );
    };

    const scheduleNext = (delayMs: number) => {
      clearTimer();
      if (!active) return;
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      timerId = window.setTimeout(() => {
        void runTick();
      }, delayMs);
    };

    const runTick = async () => {
      if (!active) return;
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      if (pollInFlightRef.current) {
        scheduleNext(nextDelayMs());
        return;
      }
      pollInFlightRef.current = true;
      try {
        await loadDetail(true, { summaryOnly: true });
        idleTicks += 1;
      } finally {
        pollInFlightRef.current = false;
      }
      scheduleNext(nextDelayMs());
    };

    const onVisibilityChange = () => {
      if (!active) return;
      if (document.visibilityState === "hidden") {
        clearTimer();
      } else {
        idleTicks = 0;
        scheduleNext(300);
      }
    };

    scheduleNext(
      workerOfflineRef.current ? OFFLINE_MIN_POLL_MS : ONLINE_BASE_POLL_MS,
    );
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    return () => {
      active = false;
      clearTimer();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [hasCheckingSubmission, loadDetail, ocrWorker.isChecking]);

  // Gửi tệp vào hàng đợi kiểm tra và gắn khóa yêu cầu để lần thử lại có thể được nhận diện.
  async function handleUpload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (uploadLockRef.current || pendingUploadKey || !currentUserId) return;
    const storedPending = readPendingParentUpload(currentUserId, bookId);
    if (storedPending) {
      setPendingUploadKey(storedPending);
      return;
    }
    setActionError(null);
    setActionNotice(null);
    if (!selectedFile) {
      setActionError(t("privateManager.selectFileRequired"));
      return;
    }
    try {
      assertPrivateUploadMetadata(selectedFile);
    } catch (error) {
      setActionError(
        error instanceof PrivateUploadFileError
          ? tErrors(`backend.${error.key}`)
          : t("privateManager.uploadFailedFallback"),
      );
      return;
    }

    uploadLockRef.current = true;
    const requestKey = uploadIdempotencyKey;
    const actorSignal = getApiActorSignal();
    let postAttempted = false;
    rememberPendingParentUpload(currentUserId, bookId, requestKey);
    setPendingUploadKey(requestKey);
    setUploading(true);
    try {
      const prepared = await preparePrivateBookUpload(selectedFile, {
        signal: actorSignal,
      });
      if (actorSignal.aborted) return;
      postAttempted = true;
      const response = await service.submitPages(bookId, {
        file: prepared,
        idempotency_key: requestKey,
        source_type: uploadSourceType,
        source_note: uploadSourceNote.trim() || null,
      });
      if (actorSignal.aborted) return;
      if (
        response.book_id !== bookId ||
        response.submissions.length > response.total_pages ||
        response.submissions.some(
          (sub) => sub.book_id !== bookId || sub.batch_id !== response.batch_id,
        )
      ) {
        throw new Error("Unexpected upload acknowledgement");
      }
      forgetPendingParentUpload(currentUserId, bookId, requestKey);
      setPendingUploadKey(null);
      setSelectedFile(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
      setUploadIdempotencyKey(generateClientKey());
      setActionNotice(
        ocrWorkerOffline
          ? t("privateManager.uploadQueuedOfflineNotice", {
              total: response.total_pages,
              format: response.source_format,
            })
          : t("privateManager.uploadAcceptedNotice", {
              total: response.total_pages,
              format: response.source_format,
            }),
      );
      // The acknowledgement already contains committed staging rows. Display
      // genuinely new rows at once; an idempotency replay must not overwrite
      // any newer version already in view. The normal GET reconciles all fields.
      if (response.book_id === bookId) {
        setDetail((current) => {
          if (!current || current.book.id !== bookId) return current;
          const seen = new Set(current.submissions.map((item) => item.id));
          const received = response.submissions.filter((item) => {
            if (
              item.book_id !== bookId ||
              item.batch_id !== response.batch_id ||
              seen.has(item.id)
            ) {
              return false;
            }
            seen.add(item.id);
            return true;
          });
          if (received.length === 0) return current;
          return {
            ...current,
            submissions: [...current.submissions, ...received],
          };
        });
      }
      // The upload is acknowledged, not necessarily verified. Keep the form
      // locked until revalidation ends, but don't present upload progress.
      setUploadRefreshPending(true);
      setUploading(false);
      setLoading(false);
      emitStudioTasksChanged({ portal: "parent" });
      await loadDetail(true);
    } catch (error) {
      if (actorSignal.aborted) return;
      const rejectedBeforeCommit =
        isServiceError(error) &&
        [400, 401, 403, 404, 413, 415, 422, 429].includes(error.status);
      if (!postAttempted || rejectedBeforeCommit) {
        forgetPendingParentUpload(currentUserId, bookId, requestKey);
        setPendingUploadKey(null);
        setUploadIdempotencyKey(generateClientKey());
      }
      // A transport error after POST leaves the receipt pending; the read-only
      // lookup resolves it on this route or after F5. Never resend the file here.
      setActionError(
        error instanceof PrivateUploadFileError
          ? tErrors(`backend.${error.key}`)
          : error instanceof UnsafeScanSourceError
            ? ocr("scanner.errorStaticPage")
            : formatActionError(
                error,
                t("privateManager.uploadFailedFallback"),
                t,
              ),
      );
    } finally {
      uploadLockRef.current = false;
      setUploadRefreshPending(false);
      setUploading(false);
    }
  }

  async function handleAcceptSpelling(sub: ParentPageSubmissionDTO) {
    if (!sub.candidate_hash) return;
    setBusyKey(`spell:${sub.id}`);
    setActionError(null);
    setActionNotice(null);
    try {
      const updated = await service.acceptSpelling(
        bookId,
        sub.id,
        sub.submission_version,
        sub.candidate_hash,
      );
      setActionNotice(
        t("privateManager.proofreadAcceptedNotice", {
          page: sub.source_page_number,
        }),
      );
      taskCenter?.markTaskAlertSeen(sub.id, {
        includeNextSync: true,
        optimisticTask: updated?.updated_at
          ? {
              source: "parent_submission",
              status: mapSubmissionStatusToGlobalTaskStatus(
                updated.workflow_status,
              ),
              updated_at: updated.updated_at,
            }
          : undefined,
      });
      emitStudioTasksChanged({ portal: "parent" });
      await loadDetail(true);
    } catch (error) {
      setActionError(
        errorText(error, t("privateManager.proofreadAcceptErrorFallback")),
      );
    } finally {
      setBusyKey(null);
    }
  }

  // Chỉ thêm bản trang đã được phụ huynh xác nhận. Dùng dữ liệu API trả về để cập nhật cuốn đang
  // mở.
  async function handleAddPage(sub: ParentPageSubmissionDTO) {
    if (!canAddPrivatePage(sub) || !sub.candidate_hash || isSuspended) return;
    setBusyKey(`add:${sub.id}`);
    setActionError(null);
    setActionNotice(null);
    try {
      const result = await service.addPage(bookId, sub.id, {
        expected_submission_version: sub.submission_version,
        expected_candidate_hash: sub.candidate_hash,
        accept_spelling: true,
      });
      setActionNotice(
        result.book_readable_for_children
          ? t("privateManager.committedReadableNotice", {
              page: result.page_number,
            })
          : t("privateManager.committedHoldNotice", {
              page: result.page_number,
            }),
      );
      taskCenter?.markTaskAlertSeen(sub.id, {
        includeNextSync: true,
        optimisticTask: result.submission?.updated_at
          ? {
              source: "parent_submission",
              status:
                mapSubmissionStatusToGlobalTaskStatus(
                  result.submission.workflow_status,
                ) ?? "SUCCEEDED",
              updated_at: result.submission.updated_at,
              completed_at: result.submission.updated_at,
            }
          : undefined,
      });
      emitStudioTasksChanged({ portal: "parent" });
      await loadDetail(true);
    } catch (error) {
      setActionError(errorText(error, t("privateManager.commitErrorFallback")));
      await loadDetail(true);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRequestAdminReview(sub: ParentPageSubmissionDTO) {
    if (!sub.candidate_hash) return;
    setBusyKey(`review:${sub.id}`);
    setActionError(null);
    setActionNotice(null);
    try {
      const updated = await service.requestAdminReview(bookId, sub.id, {
        expected_submission_version: sub.submission_version,
        expected_candidate_hash: sub.candidate_hash,
        source_type: reviewSourceType,
        source_note: reviewSourceNote.trim() || null,
        request_note: reviewRequestNote.trim() || null,
      });
      setReviewFormSubId(null);
      setReviewRequestNote("");
      setActionNotice(
        t("privateManager.submittedAdminNotice", {
          version: sub.submission_version,
        }),
      );
      taskCenter?.markTaskAlertSeen(sub.id, {
        includeNextSync: true,
        optimisticTask: updated?.updated_at
          ? {
              source: "parent_submission",
              status:
                mapSubmissionStatusToGlobalTaskStatus(
                  updated.workflow_status,
                ) ?? "WAITING_FOR_REVIEW",
              updated_at: updated.updated_at,
            }
          : undefined,
      });
      emitStudioTasksChanged({ portal: "parent" });
      await loadDetail(true);
    } catch (error) {
      setActionError(
        errorText(error, t("privateManager.submitAdminErrorFallback")),
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleConfirmDuplicate(sub: ParentPageSubmissionDTO) {
    if (
      !sub.duplicate_warning ||
      !service.confirmDuplicate ||
      isSuspended ||
      busyKey
    )
      return;
    setBusyKey(`duplicate:${sub.id}`);
    setActionError(null);
    setActionNotice(null);
    try {
      const updated = await service.confirmDuplicate(
        bookId,
        sub.id,
        sub.submission_version,
        sub.duplicate_warning.warning_id,
      );
      setDetail((current) =>
        current
          ? {
              ...current,
              submissions: current.submissions.map((item) =>
                item.id === sub.id ? updated : item,
              ),
            }
          : current,
      );
      setActionNotice(t("privateManager.duplicateConfirmed"));
      setStatusFilter((current) => (current === "DUPLICATE" ? "ALL" : current));
      taskCenter?.markTaskAlertSeen(sub.id);
      emitStudioTasksChanged({ portal: "parent" });
      await loadDetail(true);
    } catch (error) {
      setActionError(
        formatActionError(error, t("privateManager.retryErrorFallback"), t),
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRetry(sub: ParentPageSubmissionDTO) {
    if (!sub.can_retry || requiresParentEdit(sub) || isSuspended) return;
    setBusyKey(`retry:${sub.id}`);
    setActionError(null);
    setActionNotice(null);
    try {
      await service.retrySubmission(bookId, sub.id, "AUTO");
      setActionNotice(
        ocrWorkerOffline
          ? t("privateManager.retriedQueuedOfflineNotice")
          : t("privateManager.retriedNotice"),
      );
      taskCenter?.markTaskAlertSeen(sub.id);
      emitStudioTasksChanged({ portal: "parent" });
      await loadDetail(true);
    } catch (error) {
      setActionError(
        formatActionError(error, t("privateManager.retryErrorFallback"), t),
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRetryAllFailed(
    retryableSubs: readonly ParentPageSubmissionDTO[],
  ) {
    if (retryableSubs.length === 0) return;
    setRetryingAllFailed(true);
    setBusyKey("retry:all");
    setActionError(null);
    setActionNotice(null);
    try {
      let result: {
        readonly retried_count: number;
        readonly skipped_count: number;
        readonly failed_count: number;
        readonly queue_full_retry_after_seconds: number | null;
      };
      if (service.retryAllFailedSubmissions) {
        result = await service.retryAllFailedSubmissions(bookId);
      } else {
        let retried = 0;
        let failed = 0;
        for (const sub of retryableSubs) {
          try {
            await service.retrySubmission(bookId, sub.id, "AUTO");
            retried += 1;
          } catch {
            failed += 1;
          }
        }
        result = {
          retried_count: retried,
          skipped_count: 0,
          failed_count: failed,
          queue_full_retry_after_seconds: null,
        };
      }

      if (result.retried_count > 0) {
        for (const sub of retryableSubs) {
          taskCenter?.markTaskAlertSeen(sub.id);
        }
        emitStudioTasksChanged({ portal: "parent" });
      }

      if (result.queue_full_retry_after_seconds !== null) {
        if (result.retried_count > 0) {
          setActionNotice(
            t("privateManager.retryAllPartialQueueFullNotice", {
              retried: result.retried_count,
              skipped: result.skipped_count,
              seconds: result.queue_full_retry_after_seconds,
            }),
          );
        } else {
          setActionError(
            t("privateManager.queueFullNotice", {
              seconds: result.queue_full_retry_after_seconds,
            }),
          );
        }
      } else if (result.failed_count > 0) {
        setActionNotice(
          t("privateManager.retryAllPartialFailedNotice", {
            retried: result.retried_count,
            failed: result.failed_count,
          }),
        );
      } else if (result.retried_count > 0) {
        setActionNotice(
          ocrWorkerOffline
            ? t("privateManager.retryAllQueuedOfflineNotice", {
                count: result.retried_count,
              })
            : t("privateManager.retryAllSuccessNotice", {
                count: result.retried_count,
              }),
        );
      } else {
        setActionNotice(t("privateManager.retryAllNoneNotice"));
      }
      await loadDetail(true);
    } catch (error) {
      setActionError(
        formatActionError(error, t("privateManager.retryErrorFallback"), t),
      );
    } finally {
      setRetryingAllFailed(false);
      setBusyKey(null);
    }
  }

  async function handleSaveEdit(sub: ParentPageSubmissionDTO) {
    setBusyKey(`edit:${sub.id}`);
    setActionError(null);
    setActionNotice(null);
    try {
      const updated = await service.editSubmission(bookId, sub.id, {
        candidate_text: editText,
        source_type: editSourceType,
        source_note: editSourceNote.trim() || null,
        expected_lock_version: sub.optimistic_lock_version,
        auto_recheck: true,
      });
      setEditingSubId(null);
      setActionNotice(t("privateManager.editedSubmissionNotice"));
      taskCenter?.markTaskAlertSeen(
        sub.id,
        updated?.workflow_status === "CHECKING"
          ? undefined
          : {
              includeNextSync: true,
              optimisticTask: updated?.updated_at
                ? {
                    source: "parent_submission",
                    status: mapSubmissionStatusToGlobalTaskStatus(
                      updated.workflow_status,
                    ),
                    updated_at: updated.updated_at,
                  }
                : undefined,
            },
      );
      emitStudioTasksChanged({ portal: "parent" });
      await loadDetail(true);
    } catch (error) {
      setActionError(
        errorText(error, t("privateManager.editSubmissionErrorFallback")),
      );
    } finally {
      setBusyKey(null);
    }
  }

  function openEditBookForm() {
    if (!detail) return;
    const parsed = parseBookSourceDeclaration(detail.book.source_declaration);
    setConfirmDeleteBook(false);
    setEditBookTitle(detail.book.title);
    setEditBookAuthor(detail.book.author ?? "");
    setEditBookMinGrade(detail.book.min_grade);
    setEditBookMaxGrade(detail.book.max_grade);
    setEditBookSourceType(parsed.sourceType);
    setEditBookSourceNote(parsed.sourceNote);
    setShowEditBookForm(true);
    setActionError(null);
    setActionNotice(null);
  }

  // Ghi thông tin sách riêng cùng khai báo nguồn rồi tải lại những phần phụ thuộc metadata.
  async function handleSaveBookEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setActionError(null);
    setActionNotice(null);
    const trimmedTitle = editBookTitle.trim();
    if (!trimmedTitle) {
      setActionError(t("myBooks.validationTitleEmpty"));
      return;
    }
    if (editBookMinGrade > editBookMaxGrade) {
      setActionError(t("myBooks.validationGradeOrder"));
      return;
    }
    setBusyKey("book:edit");
    try {
      const updated = await service.update(bookId, {
        title: trimmedTitle,
        author: editBookAuthor.trim() || null,
        min_grade: editBookMinGrade,
        max_grade: editBookMaxGrade,
        source_type: editBookSourceType,
        source_note: editBookSourceNote.trim() || null,
      });
      setShowEditBookForm(false);
      setActionNotice(
        updated.pending_submission_count > 0
          ? t("myBooks.updatedRecheckNotice", {
              title: updated.title,
              count: updated.pending_submission_count,
            })
          : t("myBooks.updatedNotice", { title: updated.title }),
      );
      if (updated.pending_submission_count > 0) {
        taskCenter?.markTargetAlertsSeen({ bookId });
        emitStudioTasksChanged({ portal: "parent" });
      }
      await loadDetail(true);
    } catch (error) {
      setActionError(errorText(error, t("myBooks.updateErrorFallback")));
    } finally {
      setBusyKey(null);
    }
  }

  // Thoát khỏi màn chi tiết sau khi đã gỡ sách riêng và giữ đường dẫn quay lại danh sách.
  async function handleDeleteBook() {
    setBusyKey("book:delete");
    setActionError(null);
    setActionNotice(null);
    try {
      await service.delete(bookId);
      taskCenter?.markTargetAlertsSeen({ bookId });
      emitStudioTasksChanged({ portal: "parent" });
      router.push(backHref);
    } catch (error) {
      setActionError(errorText(error, t("myBooks.deleteErrorFallback")));
    } finally {
      setBusyKey(null);
    }
  }

  function startEditCommittedPage(page: ParentPrivatePageDTO) {
    const parsed = parseBookSourceDeclaration(
      detail?.book.source_declaration ?? null,
    );
    setConfirmDeletePageId(null);
    setEditingPageId(page.page_id);
    setEditPageText(page.verified_text || page.verified_text_preview);
    setEditPageNumber(page.page_number);
    setEditPageSourceType(parsed.sourceType);
    setEditPageSourceNote(parsed.sourceNote);
    setActionError(null);
    setActionNotice(null);
  }

  // Lưu nội dung trang đã thêm qua API riêng rồi lấy lại trạng thái kiểm tra của bản sửa.
  async function handleSaveCommittedPageEdit(page: ParentPrivatePageDTO) {
    setBusyKey(`page-edit:${page.page_id}`);
    setActionError(null);
    setActionNotice(null);
    try {
      const updated = await service.editCommittedPage(bookId, page.page_id, {
        candidate_text: editPageText,
        page_number: editPageNumber,
        source_type: editPageSourceType,
        source_note: editPageSourceNote.trim() || null,
        auto_recheck: true,
      });
      setEditingPageId(null);
      setActionNotice(
        t("privateManager.editedPageNotice", { page: page.page_number }),
      );
      taskCenter?.markTargetAlertsSeen({ bookId, bookPageId: page.page_id });
      if (updated?.id) {
        taskCenter?.markTaskAlertSeen(
          updated.id,
          updated.workflow_status === "CHECKING"
            ? undefined
            : {
                includeNextSync: true,
                optimisticTask: updated.updated_at
                  ? {
                      source: "parent_submission",
                      status: mapSubmissionStatusToGlobalTaskStatus(
                        updated.workflow_status,
                      ),
                      updated_at: updated.updated_at,
                    }
                  : undefined,
              },
        );
      }
      emitStudioTasksChanged({ portal: "parent" });
      await loadDetail(true);
    } catch (error) {
      setActionError(
        errorText(error, t("privateManager.editPageErrorFallback")),
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleReplaceCommittedPageFile(
    page: ParentPrivatePageDTO,
    file: File,
  ) {
    setBusyKey(`page-replace:${page.page_id}`);
    setActionError(null);
    setActionNotice(null);
    try {
      const actorSignal = getApiActorSignal();
      const prepared = await preparePrivateBookUpload(file, {
        optimizePhotos: false,
        signal: actorSignal,
      });
      if (actorSignal.aborted) return;
      const updated = await service.replaceCommittedPageFile(
        bookId,
        page.page_id,
        prepared,
      );
      setEditingPageId(null);
      setActionNotice(
        ocrWorkerOffline
          ? t("privateManager.replacedPageImageQueuedOfflineNotice", {
              page: page.page_number,
            })
          : t("privateManager.replacedPageImageNotice", {
              page: page.page_number,
            }),
      );
      taskCenter?.markTargetAlertsSeen({ bookId, bookPageId: page.page_id });
      if (updated?.id) {
        taskCenter?.markTaskAlertSeen(updated.id);
      }
      emitStudioTasksChanged({ portal: "parent" });
      await loadDetail(true);
    } catch (error) {
      setActionError(
        error instanceof PrivateUploadFileError
          ? tErrors(`backend.${error.key}`)
          : formatActionError(
              error,
              t("privateManager.replaceImageErrorFallback"),
              t,
            ),
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDeleteCommittedPage(page: ParentPrivatePageDTO) {
    setBusyKey(`page-delete:${page.page_id}`);
    setActionError(null);
    setActionNotice(null);
    try {
      await service.deleteCommittedPage(bookId, page.page_id);
      setConfirmDeletePageId(null);
      if (editingPageId === page.page_id) {
        setEditingPageId(null);
      }
      setActionNotice(
        t("privateManager.deletedPageNotice", { page: page.page_number }),
      );
      taskCenter?.markTargetAlertsSeen({ bookId, bookPageId: page.page_id });
      emitStudioTasksChanged({ portal: "parent" });
      await loadDetail(true);
    } catch (error) {
      setActionError(
        errorText(error, t("privateManager.deletePageErrorFallback")),
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleReplaceFile(sub: ParentPageSubmissionDTO, file: File) {
    setBusyKey(`replace:${sub.id}`);
    setActionError(null);
    setActionNotice(null);
    try {
      const actorSignal = getApiActorSignal();
      const prepared = await preparePrivateBookUpload(file, {
        signal: actorSignal,
      });
      if (actorSignal.aborted) return;
      await service.replaceSubmissionFile(
        bookId,
        sub.id,
        prepared,
        sub.source_type,
        sub.source_note,
      );
      setActionNotice(
        ocrWorkerOffline
          ? t("privateManager.replacedSubmissionImageQueuedOfflineNotice")
          : t("privateManager.replacedSubmissionImageNotice"),
      );
      taskCenter?.markTaskAlertSeen(sub.id);
      emitStudioTasksChanged({ portal: "parent" });
      await loadDetail(true);
    } catch (error) {
      setActionError(
        error instanceof PrivateUploadFileError
          ? tErrors(`backend.${error.key}`)
          : error instanceof UnsafeScanSourceError
            ? ocr("scanner.errorStaticPage")
            : formatActionError(
                error,
                t("privateManager.replaceSubmissionImageErrorFallback"),
                t,
              ),
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCancelSubmission(sub: ParentPageSubmissionDTO) {
    setBusyKey(`cancel:${sub.id}`);
    setActionError(null);
    setActionNotice(null);
    try {
      await service.cancelSubmission(bookId, sub.id);
      setActionNotice(t("privateManager.cancelledSubmissionNotice"));
      taskCenter?.markTaskAlertSeen(sub.id);
      emitStudioTasksChanged({ portal: "parent" });
      await loadDetail(true);
    } catch (error) {
      setActionError(
        errorText(error, t("privateManager.cancelSubmissionErrorFallback")),
      );
    } finally {
      setBusyKey(null);
    }
  }

  if (loading) {
    return (
      <section
        aria-busy="true"
        className="mx-auto flex w-full max-w-[1200px] flex-col gap-4 pb-6 sm:gap-5 sm:px-8 sm:py-8"
      >
        <Skeleton className="h-12 w-72 rounded-card" />
        <Skeleton className="h-44 w-full rounded-card" />
        <Skeleton className="h-64 w-full rounded-card" />
      </section>
    );
  }

  if (notFound) {
    return (
      <section className="mx-auto flex w-full max-w-[760px] flex-col gap-4 py-2 pb-6 sm:px-8 sm:py-10">
        <EmptyState
          action={
            <ButtonLink
              href={backHref}
              variant="secondary"
              className="max-w-64"
            >
              <ArrowLeft
                aria-hidden="true"
                className="viread-rtl-flip size-4"
              />
              {t("privateManager.backToMyBooks")}
            </ButtonLink>
          }
          description={t("privateManager.notFoundDescription")}
          title={t("privateManager.notFoundTitle")}
        />
      </section>
    );
  }

  if (loadError || !detail) {
    return (
      <section className="mx-auto flex w-full max-w-[760px] flex-col gap-4 py-2 pb-6 sm:px-8 sm:py-10">
        <StatusMessage title={t("privateManager.loadErrorTitle")} tone="error">
          {loadError ?? t("privateManager.loadDataFallback")}
        </StatusMessage>
        <Button
          className="w-full sm:w-auto sm:self-start"
          onClick={() => void loadDetail(false)}
          variant="secondary"
        >
          <RefreshCw aria-hidden="true" className="size-4" />
          {t("catalog.retry")}
        </Button>
      </section>
    );
  }

  const { book, pages: committedPages, submissions } = detail;
  const storyCoverFallbackLabel = hasStoryweaverSource
    ? t("myBooks.storyweaver.defaultCover")
    : undefined;
  const coverAssetForDisplay =
    !hasStoryweaverSource || lookupStoryCover ? activeCoverAsset : null;
  const isSuspended = book.moderation_status === "SUSPENDED";
  // Keep the authoritative row intact. Display inconsistent older responses
  // as held across the overview, filters and add action, including on refresh.
  const activeSubmissions = submissions
    .filter((item) => item.workflow_status !== "CANCELLED")
    .map((item): ParentPageSubmissionDTO => {
      if (
        (item.workflow_status === "PASSED_READY_TO_ADD" ||
          item.workflow_status === "APPROVED_READY_TO_ADD") &&
        !currentPrivateReview(item)
      ) {
        return {
          ...item,
          workflow_status: "NEEDS_RECHECK",
          workflow_status_label: t("privateManager.toolCheckRecheckNotice"),
          can_add_to_book: false,
          can_retry: item.can_retry && !requiresParentEdit(item),
        };
      }
      if (requiresParentEdit(item) && item.can_retry) {
        return { ...item, can_retry: false };
      }
      return item;
    });
  const submissionCounts = activeSubmissions.reduce(
    (acc, item) => {
      const group = submissionFilterGroup(item);
      acc[group] += 1;
      return acc;
    },
    { CHECKING: 0, READY: 0, ADMIN: 0, DUPLICATE: 0, FAILED: 0, ADDED: 0 },
  );
  const pendingOcrCount = activeSubmissions.filter(
    (item) =>
      item.workflow_status === "CHECKING" && item.ocr_status === "PENDING",
  ).length;
  const runningOcrCount = activeSubmissions.filter(
    (item) =>
      item.workflow_status === "CHECKING" && item.ocr_status === "RUNNING",
  ).length;
  const workerFailureCount = activeSubmissions.filter(
    (item) =>
      Boolean(item.ocr_error_code) ||
      Boolean(item.proofread_error_code) ||
      Boolean(item.tool_check_error_code) ||
      item.workflow_status === "CHECK_FAILED",
  ).length;
  const retryableFailedSubmissions = activeSubmissions.filter(
    (item) => item.workflow_status === "CHECK_FAILED" && item.can_retry,
  );
  const filteredSubmissions =
    statusFilter === "ALL"
      ? activeSubmissions
      : activeSubmissions.filter(
          (item) => submissionFilterGroup(item) === statusFilter,
        );
  const overviewTotalPages = Math.max(
    1,
    Math.ceil(activeSubmissions.length / OVERVIEW_CHIPS_PAGE_SIZE),
  );
  const safeOverviewPage = Math.min(
    Math.max(1, overviewPage),
    overviewTotalPages,
  );
  const overviewStartIndex = (safeOverviewPage - 1) * OVERVIEW_CHIPS_PAGE_SIZE;
  const visibleOverviewSubmissions = activeSubmissions.slice(
    overviewStartIndex,
    overviewStartIndex + OVERVIEW_CHIPS_PAGE_SIZE,
  );
  const submissionsTotalPages = Math.max(
    1,
    Math.ceil(filteredSubmissions.length / SUBMISSIONS_PAGE_SIZE),
  );
  const safeSubmissionsPage = Math.min(
    Math.max(1, submissionsPage),
    submissionsTotalPages,
  );
  const visibleSubmissions = filteredSubmissions.slice(
    (safeSubmissionsPage - 1) * SUBMISSIONS_PAGE_SIZE,
    safeSubmissionsPage * SUBMISSIONS_PAGE_SIZE,
  );
  const committedTotalPages = Math.max(
    1,
    Math.ceil(committedPages.length / COMMITTED_PAGES_PAGE_SIZE),
  );
  const safeCommittedPage = Math.min(
    Math.max(1, committedPage),
    committedTotalPages,
  );
  const visibleCommittedPages = committedPages.slice(
    (safeCommittedPage - 1) * COMMITTED_PAGES_PAGE_SIZE,
    safeCommittedPage * COMMITTED_PAGES_PAGE_SIZE,
  );

  const editingCommittedPage =
    committedPages.find((page) => page.page_id === editingPageId) ?? null;
  const confirmDeleteCommittedPage =
    committedPages.find((page) => page.page_id === confirmDeletePageId) ?? null;
  const illustrationStudioPage =
    committedPages.find((page) => page.page_id === illustrationStudioPageId) ??
    null;

  const editBookFormElement = (
    <form
      aria-label={t("privateManager.editInfoAria")}
      className={
        isMobile
          ? "flex flex-col gap-3 text-xs"
          : "flex flex-col gap-3 rounded-control border border-amber-300 bg-amber-50/60 p-4 text-xs"
      }
      onSubmit={(event) => void handleSaveBookEdit(event)}
    >
      <p className="rounded-control border border-amber-200 bg-amber-50 p-3 font-bold text-amber-950">
        {t("privateManager.editInfoRecheckNotice")}
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 font-semibold text-ink">
          {t("myBooks.titleLabel")}
          <input
            aria-label={t("myBooks.editTitleAria")}
            className="viread-learning-content min-h-11 rounded-control border border-border bg-white px-3 text-base text-ink sm:text-sm"
            dir="ltr"
            lang="vi"
            onChange={(event) => setEditBookTitle(event.target.value)}
            required
            type="text"
            value={editBookTitle}
          />
        </label>
        <label className="flex flex-col gap-1 font-semibold text-ink">
          {t("myBooks.editAuthorLabel")}
          <input
            aria-label={t("myBooks.editAuthorAria")}
            className="viread-learning-content min-h-11 rounded-control border border-border bg-white px-3 text-base text-ink sm:text-sm"
            dir="ltr"
            lang="vi"
            onChange={(event) => setEditBookAuthor(event.target.value)}
            type="text"
            value={editBookAuthor}
          />
        </label>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <label className="flex flex-col gap-1 font-semibold text-ink">
          {t("myBooks.editMinGradeLabel")}
          <select
            aria-label={t("myBooks.editMinGradeAria")}
            className="min-h-11 rounded-control border border-border bg-white px-2.5 text-base text-ink sm:text-sm"
            onChange={(event) =>
              setEditBookMinGrade(Number(event.target.value))
            }
            value={editBookMinGrade}
          >
            {CHILD_GRADES.map((grade) => (
              <option key={grade} value={grade}>
                {t("card.gradeSingle", { grade })}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 font-semibold text-ink">
          {t("myBooks.editMaxGradeLabel")}
          <select
            aria-label={t("myBooks.editMaxGradeAria")}
            className="min-h-11 rounded-control border border-border bg-white px-2.5 text-base text-ink sm:text-sm"
            onChange={(event) =>
              setEditBookMaxGrade(Number(event.target.value))
            }
            value={editBookMaxGrade}
          >
            {CHILD_GRADES.map((grade) => (
              <option key={grade} value={grade}>
                {t("card.gradeSingle", { grade })}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 font-semibold text-ink">
          {t("privateManager.editSourceLabel")}
          <select
            aria-label={t("privateManager.editSourceAria")}
            className="min-h-11 rounded-control border border-border bg-white px-2.5 text-base text-ink sm:text-xs"
            onChange={(event) =>
              setEditBookSourceType(event.target.value as SourceUsageType)
            }
            value={editBookSourceType}
          >
            {SOURCE_USAGE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {t(`sourceUsage.${opt.value}`)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 font-semibold text-ink">
          {t("myBooks.editSourceNoteLabel")}
          <input
            aria-label={t("privateManager.editSourceNoteAria")}
            className="min-h-11 rounded-control border border-border bg-white px-3 text-base text-ink sm:text-xs"
            onChange={(event) => setEditBookSourceNote(event.target.value)}
            type="text"
            value={editBookSourceNote}
          />
        </label>
      </div>
      <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:flex-wrap">
        <Button
          className="min-h-11 w-full px-3 py-2 text-xs sm:min-h-10 sm:w-auto"
          onClick={() => setShowEditBookForm(false)}
          type="button"
          variant="secondary"
        >
          {t("reportDialog.cancel")}
        </Button>
        <Button
          className="min-h-11 w-full px-4 py-2 text-xs sm:min-h-10 sm:w-auto"
          isLoading={busyKey === "book:edit"}
          type="submit"
        >
          {t("myBooks.saveAndRecheckAll")}
        </Button>
      </div>
    </form>
  );

  function renderCommittedPageEditForm(page: ParentPrivatePageDTO) {
    return (
      <div
        className={
          isMobile
            ? "flex flex-col gap-3 text-xs"
            : "flex flex-col gap-2.5 rounded-control border border-amber-300 bg-amber-50/70 p-3 text-xs"
        }
      >
        <p className="rounded-control border border-amber-200 bg-amber-50 p-2.5 font-bold text-amber-950">
          {t("privateManager.editCommittedRecheckNote")}
        </p>
        <label className="flex flex-col gap-1 font-semibold text-ink">
          {t("privateManager.committedPageNumberLabel")}
          <input
            aria-label={t("privateManager.committedPageNumberAria", {
              page: page.page_number,
            })}
            className="min-h-11 w-32 rounded-control border border-border bg-white px-2.5 text-base text-ink sm:min-h-9 sm:w-28 sm:text-xs"
            min={1}
            onChange={(event) =>
              setEditPageNumber(Math.max(1, Number(event.target.value) || 1))
            }
            type="number"
            value={editPageNumber}
          />
        </label>
        <label className="flex flex-col gap-1 font-semibold text-ink">
          {t("privateManager.committedPageTextLabel")}
          <textarea
            aria-label={t("privateManager.committedPageTextAria", {
              page: page.page_number,
            })}
            className="viread-learning-content min-h-24 w-full rounded-control border border-border bg-white p-2.5 text-base text-ink sm:p-2 sm:text-xs"
            dir="ltr"
            lang="vi"
            onChange={(event) => setEditPageText(event.target.value)}
            value={editPageText}
          />
        </label>
        <select
          aria-label={t("privateManager.committedSourceAria", {
            page: page.page_number,
          })}
          className="min-h-11 rounded-control border border-border bg-white px-2.5 text-base text-ink sm:min-h-9 sm:px-2 sm:text-xs"
          onChange={(event) =>
            setEditPageSourceType(event.target.value as SourceUsageType)
          }
          value={editPageSourceType}
        >
          {SOURCE_USAGE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {t(`sourceUsage.${opt.value}`)}
            </option>
          ))}
        </select>
        <input
          aria-label={t("privateManager.committedSourceNoteAria", {
            page: page.page_number,
          })}
          className="min-h-11 rounded-control border border-border bg-white px-2.5 text-base text-ink sm:min-h-9 sm:text-xs"
          onChange={(event) => setEditPageSourceNote(event.target.value)}
          placeholder={t("privateManager.sourceNoteShortPlaceholder")}
          type="text"
          value={editPageSourceNote}
        />
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:flex-wrap">
          <Button
            className="min-h-11 w-full px-3 py-2 text-xs sm:min-h-9 sm:w-auto"
            onClick={() => setEditingPageId(null)}
            type="button"
            variant="secondary"
          >
            {t("reportDialog.cancel")}
          </Button>
          <Button
            className="min-h-11 w-full px-3 py-2 text-xs sm:min-h-9 sm:w-auto"
            isLoading={busyKey === `page-edit:${page.page_id}`}
            onClick={() => void handleSaveCommittedPageEdit(page)}
            type="button"
          >
            {t("privateManager.saveAndRecheckAction")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <section className="mx-auto flex w-full max-w-[1200px] flex-col gap-4 pb-6 sm:gap-6 sm:px-8 sm:py-8">
      <div className="flex flex-wrap items-center justify-between gap-2 sm:gap-3">
        <Link
          href={backHref}
          className="inline-flex min-h-11 items-center gap-1.5 text-sm font-bold text-primary hover:underline"
        >
          <ArrowLeft aria-hidden="true" className="viread-rtl-flip size-4" />
          {t("privateManager.backLink")}
        </Link>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            className="min-h-11 w-auto px-3.5 py-2 text-xs sm:min-h-12 sm:px-4 sm:py-2 sm:text-button"
            fullWidth={false}
            onClick={() => void loadDetail(false)}
            variant="secondary"
          >
            <RefreshCw aria-hidden="true" className="size-4" />
            {t("privateManager.refreshStatus")}
          </Button>
          {book.readable_for_children &&
          !isSuspended &&
          !uploadRefreshPending ? (
            <ButtonLink
              href={`/books/${encodeURIComponent(book.id)}`}
              className="min-h-11 w-auto px-3.5 py-2 text-xs sm:min-h-12 sm:px-4 sm:py-2 sm:text-button"
              fullWidth={false}
            >
              <BookOpen aria-hidden="true" className="size-4" />
              {t("myBooks.openReadWithChild")}
            </ButtonLink>
          ) : (
            <Button
              className="min-h-11 w-auto px-3.5 py-2 text-xs sm:min-h-12 sm:px-4 sm:py-2 sm:text-button"
              disabled
              fullWidth={false}
              type="button"
            >
              <BookOpen aria-hidden="true" className="size-4" />
              {uploadRefreshPending
                ? tCommon("states.loading")
                : t("myBooks.notOpenReadYet")}
            </Button>
          )}
        </div>
      </div>

      <header className="flex flex-col gap-3 rounded-card border border-border bg-white p-4 shadow-sm sm:gap-4 sm:p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between sm:gap-4">
          <div className="flex min-w-0 flex-1 items-start gap-3 sm:gap-4">
            <BookCover
              author={book.author}
              book={{
                id: book.id,
                title: book.title,
                author: book.author,
                min_grade: book.min_grade,
                max_grade: book.max_grade,
                lifecycle_status: book.lifecycle_status,
                visibility_scope: book.visibility_scope,
              }}
              coverSourceType={coverAssetForDisplay?.source_type ?? null}
              coverUrl={coverAssetForDisplay?.media_url ?? null}
              neutralFallbackLabel={storyCoverFallbackLabel}
              showTitle={false}
              size="small"
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-bold text-emerald-800 sm:px-3">
                  <Lock aria-hidden="true" className="size-3" />
                  {t("card.privateFamilyBadge")}
                </span>
                <span className="text-xs font-semibold text-muted">
                  {book.min_grade === book.max_grade
                    ? t("card.gradeSingle", { grade: book.min_grade })
                    : t("card.gradeRange", {
                        min: book.min_grade,
                        max: book.max_grade,
                      })}
                </span>
                <span className="text-xs text-muted">·</span>
                <span className="text-xs font-semibold text-ink">
                  {t("privateManager.committedPagesSummary", {
                    count: formatNumber(book.committed_page_count),
                  })}
                </span>
              </div>
              <h1
                className="book-title viread-learning-content mt-1.5 break-words text-xl text-ink sm:mt-2 sm:text-4xl"
                dir="ltr"
                lang="vi"
              >
                {book.title}
              </h1>
              {book.author ? (
                <p className="mt-0.5 break-words text-xs text-muted sm:mt-1 sm:text-sm">
                  {t("privateManager.authorPrefix", { author: book.author })}
                </p>
              ) : null}
              <p className="mt-1.5 text-xs text-muted sm:mt-2">
                {book.privacy_notice}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center sm:gap-2">
            <Link
              className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-control border border-border bg-white px-3 py-2 text-xs font-bold text-primary hover:bg-sky/50 focus-visible:outline-3 focus-visible:outline-primary"
              href="/studio/tasks"
            >
              <Sparkles aria-hidden="true" className="size-3.5" />
              {t("privateManager.taskCenterLink")}
            </Link>
            <Button
              className="min-h-11 w-full px-3 py-2 text-xs sm:w-auto"
              disabled={isSuspended || busyKey !== null}
              onClick={() => {
                setShowEditBookForm(false);
                setConfirmDeleteBook(false);
                setShowCoverStudio((open) => !open);
              }}
              type="button"
              variant="secondary"
            >
              <ImageIcon aria-hidden="true" className="size-3.5" />
              {showCoverStudio
                ? t("privateManager.closeCoverStudio")
                : t("privateManager.changeCoverAction")}
            </Button>
            <Button
              className="min-h-11 w-full px-3 py-2 text-xs sm:w-auto"
              disabled={isSuspended || busyKey !== null}
              onClick={() => {
                setShowCoverStudio(false);
                if (showEditBookForm) {
                  setShowEditBookForm(false);
                } else {
                  openEditBookForm();
                }
              }}
              type="button"
              variant="secondary"
            >
              <Pencil aria-hidden="true" className="size-3.5" />
              {t("myBooks.editBook")}
            </Button>
            <button
              aria-label={t("myBooks.deleteBookAria", { title: book.title })}
              className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-control border border-rose-200 bg-white px-3 py-2 text-xs font-bold text-rose-700 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={busyKey !== null}
              onClick={() => {
                setShowCoverStudio(false);
                setShowEditBookForm(false);
                setConfirmDeleteBook((open) => !open);
              }}
              type="button"
            >
              <Trash2 aria-hidden="true" className="size-3.5" />
              {t("myBooks.deleteBook")}
            </button>
          </div>
        </div>

        {showCoverStudio ? (
          isMobile ? (
            <Modal
              isOpen
              maxWidth="lg"
              mobilePresentation="sheet"
              onClose={() => setShowCoverStudio(false)}
              title="Đổi ảnh bìa"
              tone="paper"
            >
              <BookCoverStudio
                actorRole="parent"
                author={book.author}
                autoLoad
                bookId={book.id}
                bookTitle={book.title}
                initialCoverSourceType={
                  coverAssetForDisplay?.source_type ?? null
                }
                initialCoverUrl={coverAssetForDisplay?.media_url ?? null}
                neutralFallbackLabel={storyCoverFallbackLabel}
                maxGrade={book.max_grade}
                minGrade={book.min_grade}
                onCoverUpdated={(asset) => {
                  coverUpdateRef.current += 1;
                  setActiveCoverAsset(asset);
                }}
              />
            </Modal>
          ) : (
            <BookCoverStudio
              actorRole="parent"
              author={book.author}
              autoLoad
              bookId={book.id}
              bookTitle={book.title}
              initialCoverSourceType={coverAssetForDisplay?.source_type ?? null}
              initialCoverUrl={coverAssetForDisplay?.media_url ?? null}
              neutralFallbackLabel={storyCoverFallbackLabel}
              maxGrade={book.max_grade}
              minGrade={book.min_grade}
              onCoverUpdated={(asset) => {
                coverUpdateRef.current += 1;
                setActiveCoverAsset(asset);
              }}
            />
          )
        ) : null}

        {showEditBookForm ? (
          isMobile ? (
            <Modal
              isOpen
              mobilePresentation="sheet"
              onClose={() => setShowEditBookForm(false)}
              title={t("privateManager.editInfoAria")}
              tone="paper"
            >
              {editBookFormElement}
            </Modal>
          ) : (
            editBookFormElement
          )
        ) : null}

        {confirmDeleteBook ? (
          isMobile ? (
            <Modal
              footer={
                <div className="flex flex-col-reverse gap-2 sm:flex-row">
                  <Button
                    className="w-full sm:w-auto"
                    onClick={() => setConfirmDeleteBook(false)}
                    size="touch"
                    type="button"
                    variant="secondary"
                  >
                    {t("reportDialog.cancel")}
                  </Button>
                  <Button
                    className="w-full sm:w-auto"
                    isLoading={busyKey === "book:delete"}
                    onClick={() => void handleDeleteBook()}
                    size="touch"
                    type="button"
                    variant="destructive"
                  >
                    {t("privateManager.confirmDeleteBook")}
                  </Button>
                </div>
              }
              isOpen
              mobilePresentation="sheet"
              onClose={() => setConfirmDeleteBook(false)}
              role="alertdialog"
              title={t("myBooks.deleteDialogTitle", { title: book.title })}
              tone="paper"
            >
              <p className="text-sm text-ink">
                {t("privateManager.deleteBookConfirmBody")}
              </p>
            </Modal>
          ) : (
            <div
              role="alertdialog"
              aria-label={t("myBooks.deleteDialogAria", { title: book.title })}
              className="flex flex-col gap-2.5 rounded-control border border-rose-300 bg-rose-50 p-4 text-xs text-rose-950"
            >
              <p className="font-bold">
                {t("myBooks.deleteDialogTitle", { title: book.title })}
              </p>
              <p>{t("privateManager.deleteBookConfirmBody")}</p>
              <div className="flex flex-wrap gap-2">
                <Button
                  className="px-4 text-xs"
                  fullWidth={false}
                  isLoading={busyKey === "book:delete"}
                  onClick={() => void handleDeleteBook()}
                  size="touch"
                  type="button"
                  variant="destructive"
                >
                  {t("privateManager.confirmDeleteBook")}
                </Button>
                <Button
                  className="px-3 text-xs"
                  fullWidth={false}
                  onClick={() => setConfirmDeleteBook(false)}
                  size="touch"
                  type="button"
                  variant="secondary"
                >
                  {t("reportDialog.cancel")}
                </Button>
              </div>
            </div>
          )
        ) : null}
      </header>

      {book.ocr_contribution && service.updateOcrContribution ? (
        <ParentOcrContributionCard
          bookTitle={book.title}
          disabled={isSuspended || busyKey !== null}
          onUpdate={async (input) => {
            if (!service.updateOcrContribution) return;
            await service.updateOcrContribution(book.id, input);
            await loadDetail(true);
          }}
          state={book.ocr_contribution}
        />
      ) : null}

      {isSuspended ? (
        <StatusMessage
          title={t("privateManager.suspendedAlertTitle")}
          tone="error"
        >
          {book.suspended_reason
            ? t("privateManager.suspendedAdminReason", {
                reason: book.suspended_reason,
              })
            : ""}
          {t("privateManager.suspendedDefaultNotice")}
        </StatusMessage>
      ) : null}

      {book.has_held_multipage_batch ? (
        <StatusMessage
          title={t("privateManager.holdingAlertTitle")}
          tone="warning"
        >
          {t("privateManager.holdingAlertBody")}
        </StatusMessage>
      ) : null}

      {actionError ? (
        <StatusMessage
          title={t("privateManager.actionErrorTitle")}
          tone="error"
        >
          {actionError}
        </StatusMessage>
      ) : null}

      {actionNotice ? (
        <StatusMessage
          title={t("privateManager.actionSuccessTitle")}
          tone="success"
        >
          {actionNotice}
        </StatusMessage>
      ) : null}

      {/* Upload Section */}
      <form
        aria-label={t("privateManager.uploadSectionAria")}
        className="flex flex-col gap-3 rounded-card border border-border bg-white p-3.5 shadow-sm sm:gap-4 sm:p-5"
        onSubmit={(event) => void handleUpload(event)}
      >
        <div>
          <h2 className="text-lg font-extrabold text-ink sm:text-xl">
            {t("privateManager.uploadTitle")}
          </h2>
          <p className="mt-1 text-sm text-muted">
            {t("privateManager.uploadSubtitle")}
          </p>
          <p className="mt-1 text-xs text-muted">
            {t("privateManager.uploadPrivacyTransparency")}
          </p>
        </div>

        <OcrServiceStatusBanner
          isChecking={ocrWorker.isChecking}
          justRecovered={ocrWorker.justRecovered}
          onDismissRecovered={ocrWorker.dismissRecoveredNotice}
          onRecheck={() => void ocrWorker.recheckNow()}
          queuedCount={
            pendingOcrCount > 0 ? pendingOcrCount : ocrWorker.queueDepth
          }
          status={ocrWorker.status}
          testId="private-book-worker-offline-notice"
          variant="parent"
        />

        {pendingUploadKey && !uploading ? (
          <StatusMessage
            tone={checkingUploadReceipt ? "info" : "warning"}
            data-testid="private-upload-receipt"
          >
            {checkingUploadReceipt
              ? t("privateManager.uploadReceiptChecking")
              : t("privateManager.uploadReceiptUnknown")}
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                type="button"
                size="compact"
                variant="secondary"
                disabled={checkingUploadReceipt}
                onClick={() => setReceiptCheckNonce((value) => value + 1)}
              >
                {tCommon("actions.retry")}
              </Button>
              <Button
                type="button"
                size="compact"
                variant="outline"
                disabled={checkingUploadReceipt}
                onClick={() => {
                  forgetPendingParentUpload(
                    currentUserId,
                    bookId,
                    pendingUploadKey,
                  );
                  setPendingUploadKey(null);
                  setSelectedFile(null);
                  if (fileInputRef.current) fileInputRef.current.value = "";
                  setUploadIdempotencyKey(generateClientKey());
                }}
              >
                {t("privateManager.uploadReceiptDismiss")}
              </Button>
            </div>
          </StatusMessage>
        ) : null}
        <div className="grid min-w-0 gap-4 md:grid-cols-2">
          <label className="flex min-w-0 flex-col gap-1.5 text-label font-semibold text-ink">
            {t("privateManager.chooseFileLabel")}
            <input
              ref={fileInputRef}
              accept={ACCEPTED_UPLOAD_EXTENSIONS}
              aria-label={t("privateManager.chooseFileAria")}
              className="block w-full min-w-0 max-w-full cursor-pointer rounded-control border border-dashed border-primary/50 bg-canvas p-3 text-sm text-ink file:me-3 file:rounded-control file:border-0 file:bg-primary file:px-3 file:py-1.5 file:text-xs file:font-bold file:text-white hover:file:bg-primary-hover"
              disabled={uploadLocked || isSuspended}
              onChange={(event) => {
                const file = event.target.files?.[0] ?? null;
                setSelectedFile(file);
                setUploadIdempotencyKey(generateClientKey());
              }}
              type="file"
            />
            {selectedFile ? (
              <span className="text-xs font-medium text-emerald-800">
                {t("privateManager.selectedFileSummary", {
                  name: selectedFile.name,
                  sizeMb: (selectedFile.size / (1024 * 1024)).toFixed(2),
                })}
              </span>
            ) : null}
          </label>

          <label className="flex min-w-0 flex-col gap-1.5 text-label font-semibold text-ink">
            {t("privateManager.uploadSourceLabel")}
            <select
              aria-label={t("privateManager.uploadSourceAria")}
              className="min-h-12 w-full min-w-0 max-w-full truncate rounded-control border border-border bg-white px-3 text-sm text-ink focus-visible:outline-3 focus-visible:outline-primary"
              disabled={uploadLocked || isSuspended}
              onChange={(event) =>
                setUploadSourceType(event.target.value as SourceUsageType)
              }
              value={uploadSourceType}
            >
              {SOURCE_USAGE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(`sourceUsage.${opt.value}`)}
                </option>
              ))}
            </select>
          </label>
        </div>

        <label className="flex flex-col gap-1.5 text-label font-semibold text-ink">
          {t("privateManager.uploadSourceNoteLabel")}
          <input
            aria-label={t("privateManager.uploadSourceNoteAria")}
            className="min-h-11 rounded-control border border-border bg-white px-3 text-sm text-ink focus-visible:outline-3 focus-visible:outline-primary"
            disabled={uploadLocked || isSuspended}
            onChange={(event) => setUploadSourceNote(event.target.value)}
            placeholder={t("privateManager.uploadSourceNotePlaceholder")}
            type="text"
            value={uploadSourceNote}
          />
        </label>

        <div className="flex flex-wrap items-center gap-3">
          <Button
            className="w-full sm:w-auto"
            disabled={!selectedFile || isSuspended || uploadLocked}
            isLoading={uploading}
            type="submit"
          >
            <FileUp aria-hidden="true" className="size-4" />
            {uploading
              ? t("privateManager.uploadingButton")
              : ocrWorker.status === "unavailable"
                ? t("privateManager.uploadOfflineQueueButton")
                : t("privateManager.uploadButton")}
          </Button>
          {hasCheckingSubmission ? (
            ocrWorkerOffline && pendingOcrCount > 0 ? (
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-900">
                <Clock3 aria-hidden="true" className="size-4" />
                {t("privateManager.queuedWaitingWorkerShort")}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary">
                <Clock3 aria-hidden="true" className="size-4 animate-spin" />
                {t("privateManager.autoPollingHint")}
              </span>
            )
          ) : null}
        </div>
        {uploading ? (
          <AiProgressBar
            active
            elapsedSeconds={uploadProgress.elapsedSeconds}
            label={uploadProgress.stageLabel ?? tCommon("aiProgress.uploading")}
            percent={uploadProgress.percent}
            size="sm"
            testId="private-book-upload-progress"
          />
        ) : null}
      </form>

      {/* Staged Submissions Queue */}
      <section
        aria-labelledby="submissions-heading"
        className="flex flex-col gap-4"
      >
        <h2
          id="submissions-heading"
          className="text-xl font-extrabold text-ink"
        >
          {t("privateManager.submissionsHeading", {
            count: activeSubmissions.length,
          })}
        </h2>

        {activeSubmissions.length === 0 ? (
          <div className="rounded-card border border-dashed border-border bg-white p-6 text-center text-sm text-muted">
            {t("privateManager.noSubmissionsHint")}
          </div>
        ) : (
          <>
            <div
              aria-label={t("privateManager.filterAria")}
              className="flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:flex-wrap sm:gap-2 sm:overflow-visible sm:pb-0"
              role="group"
            >
              {(
                [
                  {
                    key: "ALL",
                    label: t("privateManager.filterAll", {
                      count: activeSubmissions.length,
                    }),
                  },
                  {
                    key: "CHECKING",
                    label: t("privateManager.filterChecking", {
                      count: submissionCounts.CHECKING,
                    }),
                  },
                  {
                    key: "READY",
                    label: t("privateManager.filterReady", {
                      count: submissionCounts.READY,
                    }),
                  },
                  {
                    key: "ADMIN",
                    label: t("privateManager.filterAdmin", {
                      count: submissionCounts.ADMIN,
                    }),
                  },
                  ...(submissionCounts.DUPLICATE > 0
                    ? [
                        {
                          key: "DUPLICATE" as const,
                          label: `${t("privateManager.duplicateWarning")} (${submissionCounts.DUPLICATE})`,
                        },
                      ]
                    : []),
                  {
                    key: "FAILED",
                    label: t("privateManager.filterFailed", {
                      count: submissionCounts.FAILED,
                    }),
                  },
                  {
                    key: "ADDED",
                    label: t("privateManager.filterAdded", {
                      count: submissionCounts.ADDED,
                    }),
                  },
                ] as const
              ).map((pill) => {
                const isSelected = statusFilter === pill.key;
                return (
                  <button
                    key={pill.key}
                    aria-pressed={isSelected}
                    className={`min-h-11 shrink-0 whitespace-nowrap rounded-full border px-3.5 py-2 text-xs font-bold transition-colors sm:min-h-9 sm:px-3 sm:py-1 ${
                      isSelected
                        ? "border-primary bg-primary text-white"
                        : "border-border bg-canvas text-ink hover:bg-sky/50"
                    }`}
                    onClick={() => {
                      setStatusFilter(pill.key);
                      setSubmissionsPage(1);
                    }}
                    type="button"
                  >
                    {pill.label}
                  </button>
                );
              })}
            </div>
            {activeSubmissions.length > 1 ? (
              isMobile ? (
                <details className="border-t border-border pt-2">
                  <summary className="flex min-h-11 cursor-pointer items-center justify-between text-xs font-bold text-ink">
                    <span>{t("privateManager.overviewAria")}</span>
                    <span className="rounded-full bg-canvas px-2 py-0.5 text-xs font-semibold text-muted">
                      {activeSubmissions.length}
                    </span>
                  </summary>
                  <div
                    aria-label={t("privateManager.overviewAria")}
                    className="flex flex-wrap gap-1.5 pt-2"
                  >
                    {activeSubmissions.map((sub, index) => {
                      const isChipQueuedOffline =
                        ocrWorkerOffline &&
                        sub.workflow_status === "CHECKING" &&
                        sub.ocr_status === "PENDING";
                      const chipStyle = isChipQueuedOffline
                        ? "border-amber-300 bg-amber-50 text-amber-950"
                        : (WORKFLOW_BADGE_STYLES[sub.workflow_status] ??
                          "border-border bg-canvas text-ink");
                      const chipLabel = sub.duplicate_warning
                        ? t("privateManager.duplicateWarning")
                        : isChipQueuedOffline
                          ? t("privateManager.queuedWaitingWorkerBadge")
                          : sub.workflow_status_label;
                      return (
                        <button
                          key={`map-${sub.id}`}
                          className={`inline-flex min-h-11 items-center gap-1 rounded-control border px-3 py-1.5 text-xs font-bold ${chipStyle}`}
                          onClick={() => {
                            setStatusFilter("ALL");
                            setSubmissionsPage(
                              Math.floor(index / SUBMISSIONS_PAGE_SIZE) + 1,
                            );
                            requestAnimationFrame(() => {
                              const target = document.querySelector(
                                `[data-submission-id="${sub.id}"]`,
                              );
                              target?.scrollIntoView?.({
                                behavior: "smooth",
                                block: "nearest",
                              });
                            });
                          }}
                          title={`#${formatNumber(index + 1)} · ${safeSubmissionSourceName(sub)} · ${t(
                            "privateManager.overviewChipTitle",
                            {
                              page: sub.source_page_number,
                              status: chipLabel,
                            },
                          )}`}
                          type="button"
                        >
                          <span>#{formatNumber(index + 1)}</span>
                          <span className="max-w-[112px] truncate sm:max-w-32">
                            {safeSubmissionSourceName(sub)}
                          </span>
                          <span>· Tr.{sub.source_page_number}</span>
                          <span className="font-normal">· {chipLabel}</span>
                        </button>
                      );
                    })}
                  </div>
                </details>
              ) : (
                <div className="flex flex-col gap-2 border-t border-border pt-3">
                  <div
                    aria-label={t("privateManager.overviewAria")}
                    className="flex flex-wrap gap-1.5"
                  >
                    {visibleOverviewSubmissions.map((sub, offsetIndex) => {
                      const index = overviewStartIndex + offsetIndex;
                      const isChipQueuedOffline =
                        ocrWorkerOffline &&
                        sub.workflow_status === "CHECKING" &&
                        sub.ocr_status === "PENDING";
                      const chipStyle = isChipQueuedOffline
                        ? "border-amber-300 bg-amber-50 text-amber-950"
                        : (WORKFLOW_BADGE_STYLES[sub.workflow_status] ??
                          "border-border bg-canvas text-ink");
                      const chipLabel = sub.duplicate_warning
                        ? t("privateManager.duplicateWarning")
                        : isChipQueuedOffline
                          ? t("privateManager.queuedWaitingWorkerBadge")
                          : sub.workflow_status_label;
                      return (
                        <button
                          key={`map-${sub.id}`}
                          className={`inline-flex min-h-11 items-center gap-1 rounded-control border px-2.5 py-1.5 text-xs font-bold sm:px-2 sm:py-1 ${chipStyle}`}
                          onClick={() => {
                            setStatusFilter("ALL");
                            setSubmissionsPage(
                              Math.floor(index / SUBMISSIONS_PAGE_SIZE) + 1,
                            );
                            requestAnimationFrame(() => {
                              const target = document.querySelector(
                                `[data-submission-id="${sub.id}"]`,
                              );
                              target?.scrollIntoView?.({
                                behavior: "smooth",
                                block: "nearest",
                              });
                            });
                          }}
                          title={`#${formatNumber(index + 1)} · ${safeSubmissionSourceName(sub)} · ${t(
                            "privateManager.overviewChipTitle",
                            {
                              page: sub.source_page_number,
                              status: chipLabel,
                            },
                          )}`}
                          type="button"
                        >
                          <span>#{formatNumber(index + 1)}</span>
                          <span className="max-w-[112px] truncate sm:max-w-32">
                            {safeSubmissionSourceName(sub)}
                          </span>
                          <span>· Tr.{sub.source_page_number}</span>
                          <span className="font-normal">· {chipLabel}</span>
                        </button>
                      );
                    })}
                  </div>
                  <PaginationBar
                    ariaLabel={t("privateManager.overviewAria")}
                    compact
                    itemLabel={t("privateManager.pageItemLabel")}
                    onPageChange={setOverviewPage}
                    page={safeOverviewPage}
                    pageSize={OVERVIEW_CHIPS_PAGE_SIZE}
                    total={activeSubmissions.length}
                  />
                </div>
              )
            ) : null}

            {workerFailureCount > 0 || submissionCounts.CHECKING > 0 ? (
              <div
                className="rounded-control border border-amber-300 bg-amber-50/80 px-3 py-2 text-xs text-amber-950"
                data-testid="private-book-ocr-queue-banner"
              >
                {workerFailureCount > 0 ? (
                  <div className="flex flex-col gap-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="font-semibold">
                        {t("privateManager.workerFailuresSummary", {
                          count: workerFailureCount,
                        })}
                      </p>
                      {retryableFailedSubmissions.length >= 1 &&
                      !isSuspended ? (
                        <Button
                          className="min-h-9 w-auto px-3 text-xs"
                          data-testid="retry-all-failed-submissions"
                          disabled={busyKey !== null || retryingAllFailed}
                          isLoading={retryingAllFailed}
                          onClick={() =>
                            void handleRetryAllFailed(
                              retryableFailedSubmissions,
                            )
                          }
                          type="button"
                          variant="secondary"
                        >
                          <RotateCcw aria-hidden="true" className="size-3.5" />
                          {retryingAllFailed
                            ? t("privateManager.retryingAllFailedButton")
                            : t("privateManager.retryAllFailedAction", {
                                count: retryableFailedSubmissions.length,
                              })}
                        </Button>
                      ) : null}
                    </div>
                    {retryingAllFailed ? (
                      <AiProgressBar
                        active
                        elapsedSeconds={retryAllProgress.elapsedSeconds}
                        label={t("privateManager.retryingAllFailedButton")}
                        percent={retryAllProgress.percent}
                        size="sm"
                        testId="private-book-retry-all-progress"
                      />
                    ) : null}
                  </div>
                ) : ocrWorkerOffline && pendingOcrCount > 0 ? (
                  <p className="font-semibold">
                    {t("privateManager.windowsOcrQueueWaiting", {
                      count: pendingOcrCount,
                    })}
                  </p>
                ) : runningOcrCount > 0 ? (
                  <p className="font-semibold">
                    {t("privateManager.ocrRunningStatus", {
                      running: runningOcrCount,
                    })}
                    {pendingOcrCount > 0
                      ? t("privateManager.ocrQueuedSuffix", {
                          count: pendingOcrCount,
                        })
                      : ""}
                    {t("privateManager.ocrOtherPagesStillVisible")}
                  </p>
                ) : (
                  <p className="font-semibold">
                    {pendingOcrCount > 0
                      ? t("privateManager.ocrQueuedOnlyStatus", {
                          count: pendingOcrCount,
                        })
                      : t("privateManager.backgroundProcessingStatus", {
                          count: submissionCounts.CHECKING,
                        })}
                    {t("privateManager.ocrOtherPagesStillVisible")}
                  </p>
                )}
              </div>
            ) : null}
            {visibleSubmissions.length === 0 ? (
              <div className="rounded-card border border-dashed border-border bg-white p-6 text-center text-sm text-muted">
                {t("privateManager.noFilterMatches")}
              </div>
            ) : null}
            <div className="flex flex-col gap-4">
              {visibleSubmissions.map((sub) => {
                const isQueuedOffline =
                  ocrWorkerOffline &&
                  sub.workflow_status === "CHECKING" &&
                  sub.ocr_status === "PENDING";
                const badgeStyle = isQueuedOffline
                  ? "border-amber-300 bg-amber-50 text-amber-950"
                  : (WORKFLOW_BADGE_STYLES[sub.workflow_status] ??
                    "border-border bg-canvas text-ink");
                const badgeLabel = sub.duplicate_warning
                  ? t("privateManager.duplicateWarning")
                  : isQueuedOffline
                    ? t("privateManager.queuedWaitingWorkerBadge")
                    : sub.workflow_status_label;
                const lockReason = lockReasonForSubmission(
                  sub,
                  t,
                  ocrWorkerOffline,
                );
                const isEditing = editingSubId === sub.id;
                const isReviewFormOpen = reviewFormSubId === sub.id;
                const isSubBusy =
                  busyKey !== null && busyKey.endsWith(`:${sub.id}`);
                const ocrHint = describeStageErrorHint(sub.ocr_error_code, t);
                const proofreadHint = describeStageErrorHint(
                  sub.proofread_error_code,
                  t,
                );
                const toolCheckHint = describeStageErrorHint(
                  sub.tool_check_error_code,
                  t,
                );
                const reviewGap =
                  sub.workflow_status === "NEEDS_RECHECK" &&
                  sub.tool_check_status === "PASSED" &&
                  !!lockReason;
                const parentNotice =
                  !sub.duplicate_warning &&
                  (reviewGap ||
                    sub.tool_check_parent_notice ||
                    sub.tool_check_findings_count > 0)
                    ? parentNoticeMeta(sub, t)
                    : null;
                const retryInNotice =
                  sub.can_retry &&
                  !!parentNotice &&
                  (sub.workflow_status === "CHECK_FAILED" || reviewGap);

                return (
                  <article
                    key={sub.id}
                    ref={
                      taskTarget === `submission-${sub.id}`
                        ? taskTargetRef
                        : undefined
                    }
                    tabIndex={-1}
                    data-submission-id={sub.id}
                    data-workflow-status={sub.workflow_status}
                    className="flex scroll-mt-24 flex-col gap-4 rounded-card border border-border bg-white p-5 shadow-sm focus:outline-2 focus:outline-offset-2 focus:outline-primary"
                  >
                    <div className="flex flex-col gap-4 lg:flex-row">
                      {/* Private Authenticated Page Preview */}
                      <div className="w-full shrink-0 lg:w-48">
                        <div className="relative h-56 w-full overflow-hidden rounded-control border border-border bg-cream">
                          <AuthenticatedImage
                            alt={t("privateManager.sourceImageAlt", {
                              page: sub.source_page_number,
                              file: safeSubmissionSourceName(sub),
                            })}
                            className="h-full w-full object-contain p-2"
                            src={sub.image_url}
                          />
                        </div>
                        <p className="mt-1.5 truncate text-xs text-muted">
                          {t("privateManager.sourcePageMeta", {
                            file: safeSubmissionSourceName(sub),
                            page: `${sub.source_page_number}/${sub.batch_total_pages}`,
                          })}
                        </p>
                      </div>

                      {/* Details & Pipeline Stages */}
                      <div className="flex min-w-0 flex-1 flex-col gap-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-bold ${badgeStyle}`}
                              data-testid={
                                isQueuedOffline
                                  ? "submission-queued-offline-badge"
                                  : undefined
                              }
                            >
                              {badgeLabel}
                            </span>
                            {sub.is_image_only ? (
                              <span className="inline-flex items-center rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-950">
                                {t("privateManager.imageOnlyBadge")}
                              </span>
                            ) : null}
                            {sub.tool_check_policy_blocked ? (
                              <span className="inline-flex items-center gap-1 rounded-full border border-rose-400 bg-rose-100 px-2.5 py-0.5 text-xs font-bold text-rose-900">
                                <ShieldAlert
                                  aria-hidden="true"
                                  className="size-3.5"
                                />
                                {t("privateManager.blockedPolicyBadge")}
                              </span>
                            ) : null}
                          </div>

                          {sub.workflow_status !== "ADDED_TO_BOOK" ? (
                            <button
                              aria-label={t("privateManager.cancelPageAria", {
                                page: sub.source_page_number,
                              })}
                              className="inline-flex min-h-11 items-center gap-1 rounded-control border border-border px-3 text-xs font-semibold text-muted hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 sm:min-h-9 sm:px-2.5"
                              disabled={isSubBusy}
                              onClick={() => void handleCancelSubmission(sub)}
                              type="button"
                            >
                              <Trash2 aria-hidden="true" className="size-3.5" />
                              {t("privateManager.cancelPage")}
                            </button>
                          ) : null}
                        </div>

                        {sub.ocr_status !== "PENDING" ? (
                          <SubmissionCheckingProgressBar submission={sub} />
                        ) : null}

                        <details>
                          <summary className="min-h-11 cursor-pointer rounded-control text-sm font-semibold text-primary focus-visible:outline-3 focus-visible:outline-primary">
                            {t("privateManager.pipelineAria")}
                          </summary>
                          <div
                            aria-label={t("privateManager.pipelineAria")}
                            className="grid gap-2 sm:grid-cols-3"
                          >
                            <div className="rounded-control border border-border bg-canvas px-3 py-2 text-xs">
                              <p className="font-bold text-ink">
                                {t("privateManager.stepOcrTitle")}
                              </p>
                              <p className="mt-0.5 text-muted">
                                {sub.ocr_status === "PENDING" &&
                                ocrWorkerOffline
                                  ? t("privateManager.waitingWindowsOcrShort")
                                  : stageStatusLabel(
                                      sub.ocr_status,
                                      "ocr",
                                      true,
                                      t,
                                      tCommon,
                                    )}
                              </p>
                              {ocrHint ? (
                                <p className="mt-1 text-xs font-medium text-rose-800">
                                  {ocrHint}
                                </p>
                              ) : null}
                            </div>
                            <div className="rounded-control border border-border bg-canvas px-3 py-2 text-xs">
                              <p className="font-bold text-ink">
                                {t("privateManager.stepProofreadTitle")}
                              </p>
                              <p className="mt-0.5 text-muted">
                                {stageStatusLabel(
                                  sub.proofread_status,
                                  "proofread",
                                  isStageDone(sub.ocr_status),
                                  t,
                                  tCommon,
                                )}
                                {sub.proofread_suggestions.length > 0
                                  ? t(
                                      "privateManager.proofreadSuggestionsSuffix",
                                      {
                                        count: sub.proofread_suggestions.length,
                                      },
                                    )
                                  : ""}
                              </p>
                              {proofreadHint ? (
                                <p className="mt-1 text-xs font-medium text-rose-800">
                                  {proofreadHint}
                                </p>
                              ) : null}
                            </div>
                            <div className="rounded-control border border-border bg-canvas px-3 py-2 text-xs">
                              <p className="font-bold text-ink">
                                {t("privateManager.stepSafetyTitle")}
                              </p>
                              <p className="mt-0.5 text-muted">
                                {stageStatusLabel(
                                  sub.workflow_status === "NEEDS_RECHECK" &&
                                    sub.tool_check_status === "PASSED"
                                    ? "PENDING"
                                    : sub.tool_check_status,
                                  "safety",
                                  isStageDone(sub.ocr_status) &&
                                    isStageDone(sub.proofread_status),
                                  t,
                                  tCommon,
                                )}
                                {sub.tool_check_findings_count > 0
                                  ? t("privateManager.safetyFindingsSuffix", {
                                      count: sub.tool_check_findings_count,
                                    })
                                  : ""}
                              </p>
                              {toolCheckHint ? (
                                <p className="mt-1 text-xs font-medium text-rose-800">
                                  {toolCheckHint}
                                </p>
                              ) : null}
                            </div>
                          </div>

                          {/* Tool Check Scope Disclosure */}
                          <p className="rounded-control border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
                            <strong>
                              {t("privateManager.toolCheckScopeLabel")}
                            </strong>{" "}
                            {describeToolCheckScope(sub.tool_check_scope, t)}
                          </p>
                        </details>

                        {/* Parent Notice from Tool Check (non-sensitive summary) */}
                        {parentNotice ? (
                          <div
                            className={`rounded-control border p-3 text-xs ${parentNotice.className}`}
                          >
                            <p className="flex items-center gap-1.5 font-bold">
                              {currentPrivateReview(sub) ||
                              (sub.workflow_status === "ADDED_TO_BOOK" &&
                                completePrivatePageChecks(sub)) ? (
                                <ShieldCheck
                                  aria-hidden="true"
                                  className="size-4 shrink-0"
                                />
                              ) : (
                                <AlertTriangle
                                  aria-hidden="true"
                                  className="size-4 shrink-0"
                                />
                              )}
                              {reviewGap ? lockReason : parentNotice.title}
                            </p>
                            {(sub.workflow_status === "NEEDS_ADMIN_REVIEW" ||
                              sub.workflow_status === "PENDING_ADMIN") &&
                            sub.tool_check_review_reasons?.length ? (
                              <ul className="mt-2 list-disc space-y-1 pl-4">
                                {sub.tool_check_review_reasons.map((reason) => (
                                  <li key={reason}>
                                    {t(
                                      `privateManager.reviewReasons.${reason}`,
                                    )}
                                  </li>
                                ))}
                              </ul>
                            ) : null}
                            {retryInNotice ? (
                              <div className="mt-2.5">
                                <Button
                                  className="min-h-10 w-auto px-3.5 text-xs"
                                  disabled={isSubBusy || isSuspended}
                                  isLoading={busyKey === `retry:${sub.id}`}
                                  onClick={() => void handleRetry(sub)}
                                  type="button"
                                  variant="secondary"
                                >
                                  <RotateCcw
                                    aria-hidden="true"
                                    className="size-3.5"
                                  />
                                  {t("privateManager.retryCheckAction")}
                                </Button>
                              </div>
                            ) : null}
                          </div>
                        ) : null}

                        {sub.duplicate_warning ? (
                          <div
                            role="alert"
                            className="rounded-control border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950"
                          >
                            <p className="font-bold">
                              {t("privateManager.duplicateWarning")}
                            </p>
                            {sub.duplicate_warning.matched_page_number ? (
                              <p className="mt-1">
                                {t("privateManager.duplicateMatchedPage", {
                                  page: sub.duplicate_warning
                                    .matched_page_number,
                                })}
                              </p>
                            ) : null}
                            <p className="mt-1">
                              {t("privateManager.duplicateExplanation")}
                            </p>
                            <Button
                              className="mt-3 min-h-11"
                              disabled={
                                isSubBusy ||
                                isSuspended ||
                                !service.confirmDuplicate
                              }
                              isLoading={busyKey === `duplicate:${sub.id}`}
                              onClick={() => void handleConfirmDuplicate(sub)}
                              type="button"
                              variant="secondary"
                            >
                              {t("privateManager.confirmDuplicateAction")}
                            </Button>
                          </div>
                        ) : null}

                        {/* Candidate Text Preview */}
                        {sub.candidate_text ? (
                          <div className="rounded-control border border-border bg-canvas/70 p-3">
                            <p className="text-xs font-bold text-ink">
                              {t("privateManager.previewTextLabel")}
                            </p>
                            <p
                              className="viread-learning-content mt-1 whitespace-pre-wrap text-sm leading-relaxed text-ink"
                              dir="ltr"
                              lang="vi"
                            >
                              {sub.candidate_text}
                            </p>
                          </div>
                        ) : null}

                        {/* Spelling Suggestions */}
                        {sub.proofread_suggestions.length > 0 ? (
                          <div className="rounded-control border border-sky-200 bg-sky/40 p-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <p className="text-xs font-bold text-primary-hover">
                                {t("privateManager.proofreadSectionTitle", {
                                  count: sub.proofread_suggestions.length,
                                })}
                                {sub.uncertain_word_indices.length > 0
                                  ? t("privateManager.uncertainWordsSuffix", {
                                      count: sub.uncertain_word_indices.length,
                                    })
                                  : ""}
                              </p>
                              {sub.spelling_accepted ? (
                                <span className="inline-flex items-center gap-1 text-xs font-bold text-emerald-800">
                                  <CheckCircle2
                                    aria-hidden="true"
                                    className="size-3.5"
                                  />
                                  {t("privateManager.proofreadAcceptedBadge")}
                                </span>
                              ) : (
                                <Button
                                  className="min-h-11 w-full px-3.5 py-2 text-xs sm:min-h-9 sm:w-auto sm:px-3"
                                  disabled={isSubBusy}
                                  onClick={() => void handleAcceptSpelling(sub)}
                                  type="button"
                                  variant="secondary"
                                >
                                  {t("privateManager.proofreadAcceptAction")}
                                </Button>
                              )}
                            </div>
                            <ul className="mt-2 space-y-1 text-xs text-ink">
                              {sub.proofread_suggestions
                                .slice(0, 6)
                                .map((s, idx) => (
                                  <li key={idx}>
                                    <span
                                      className="viread-learning-content line-through text-rose-700"
                                      dir="ltr"
                                      lang="vi"
                                    >
                                      {s.original}
                                    </span>{" "}
                                    →{" "}
                                    <span
                                      className="viread-learning-content font-bold text-emerald-800"
                                      dir="ltr"
                                      lang="vi"
                                    >
                                      {s.suggested}
                                    </span>
                                    {s.uncertain ? (
                                      <span className="ms-1 rounded bg-amber-100 px-1 text-xs font-semibold text-amber-900">
                                        {t("privateManager.needsCheckWordNote")}
                                      </span>
                                    ) : null}
                                  </li>
                                ))}
                            </ul>
                          </div>
                        ) : null}

                        {/* Admin Decision Feedback */}
                        {sub.admin_decision &&
                        (sub.admin_decision !== "APPROVE" ||
                          (sub.workflow_status === "APPROVED_READY_TO_ADD" &&
                            currentPrivateReview(sub)) ||
                          (sub.workflow_status === "ADDED_TO_BOOK" &&
                            !!sub.candidate_hash &&
                            sub.approved_snapshot_hash === sub.candidate_hash &&
                            sub.approved_submission_version ===
                              sub.submission_version &&
                            completePrivatePageChecks(sub))) ? (
                          <div
                            className={`rounded-control border p-3 text-xs ${
                              sub.admin_decision === "APPROVE"
                                ? "border-emerald-300 bg-emerald-50 text-emerald-950"
                                : "border-rose-300 bg-rose-50 text-rose-950"
                            }`}
                          >
                            <p className="font-bold">
                              {t("privateManager.adminDecisionPrefix")}{" "}
                              {sub.admin_decision === "APPROVE"
                                ? t("privateManager.adminDecisionApproved")
                                : sub.admin_decision === "REQUEST_CHANGES"
                                  ? t(
                                      "privateManager.adminDecisionRequestChanges",
                                    )
                                  : t("privateManager.adminDecisionRejected")}
                            </p>
                            {sub.admin_decision_reason ? (
                              <p className="mt-1">
                                {t("privateManager.adminReasonPrefix", {
                                  reason: sub.admin_decision_reason,
                                })}
                              </p>
                            ) : null}
                          </div>
                        ) : null}

                        {/* Inline Edit Text / Source Drawer */}
                        {isEditing ? (
                          <div className="rounded-control border border-primary/40 bg-canvas p-3">
                            <p className="text-xs font-bold text-ink">
                              {t("privateManager.editSubmissionTitle")}
                            </p>
                            <p className="mt-0.5 text-xs text-amber-900">
                              {t("privateManager.editSubmissionNote")}
                            </p>
                            <textarea
                              aria-label={t(
                                "privateManager.editSubmissionTextAria",
                              )}
                              className="viread-learning-content mt-2 min-h-24 w-full rounded-control border border-border bg-white p-2.5 text-base text-ink focus-visible:outline-3 focus-visible:outline-primary sm:text-sm"
                              dir="ltr"
                              lang="vi"
                              onChange={(event) =>
                                setEditText(event.target.value)
                              }
                              value={editText}
                            />
                            <div className="mt-2 grid gap-2 sm:grid-cols-2">
                              <select
                                aria-label={t(
                                  "privateManager.editSubmissionSourceAria",
                                )}
                                className="min-h-11 rounded-control border border-border bg-white px-2.5 text-base text-ink sm:min-h-10 sm:text-xs"
                                onChange={(event) =>
                                  setEditSourceType(
                                    event.target.value as SourceUsageType,
                                  )
                                }
                                value={editSourceType}
                              >
                                {SOURCE_USAGE_OPTIONS.map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {t(`sourceUsage.${opt.value}`)}
                                  </option>
                                ))}
                              </select>
                              <input
                                aria-label={t(
                                  "privateManager.editSubmissionSourceNoteAria",
                                )}
                                className="min-h-11 rounded-control border border-border bg-white px-2.5 text-base text-ink sm:min-h-10 sm:text-xs"
                                onChange={(event) =>
                                  setEditSourceNote(event.target.value)
                                }
                                placeholder={t(
                                  "privateManager.sourceNoteShortPlaceholder",
                                )}
                                value={editSourceNote}
                              />
                            </div>
                            <div className="mt-3 flex flex-col-reverse gap-2 sm:flex-row sm:flex-wrap">
                              <Button
                                className="min-h-11 w-full px-3 py-2 text-xs sm:min-h-10 sm:w-auto"
                                onClick={() => setEditingSubId(null)}
                                type="button"
                                variant="secondary"
                              >
                                {t("privateManager.closeAction")}
                              </Button>
                              <Button
                                className="min-h-11 w-full px-4 py-2 text-xs sm:min-h-10 sm:w-auto"
                                isLoading={busyKey === `edit:${sub.id}`}
                                onClick={() => void handleSaveEdit(sub)}
                                type="button"
                              >
                                {t("privateManager.saveNewVersionAction")}
                              </Button>
                            </div>
                          </div>
                        ) : null}

                        {/* Inline Request Admin Review Drawer */}
                        {isReviewFormOpen ? (
                          <div className="rounded-control border border-amber-400 bg-amber-50/70 p-3">
                            <p className="text-xs font-bold text-amber-950">
                              {t("privateManager.submitAdminTitle")}
                            </p>
                            <div className="mt-2 grid gap-2 sm:grid-cols-2">
                              <label className="flex flex-col gap-1 text-xs font-semibold text-ink">
                                {t("privateManager.submitAdminSourceLabel")}
                                <select
                                  aria-label={t(
                                    "privateManager.submitAdminSourceAria",
                                  )}
                                  className="min-h-11 rounded-control border border-border bg-white px-2.5 text-base text-ink sm:min-h-10 sm:text-xs"
                                  onChange={(event) =>
                                    setReviewSourceType(
                                      event.target.value as SourceUsageType,
                                    )
                                  }
                                  value={reviewSourceType}
                                >
                                  {SOURCE_USAGE_OPTIONS.map((opt) => (
                                    <option key={opt.value} value={opt.value}>
                                      {t(`sourceUsage.${opt.value}`)}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              <label className="flex flex-col gap-1 text-xs font-semibold text-ink">
                                {t("privateManager.submitAdminSourceNoteLabel")}
                                <input
                                  aria-label={t(
                                    "privateManager.submitAdminSourceNoteAria",
                                  )}
                                  className="min-h-11 rounded-control border border-border bg-white px-2.5 text-base text-ink sm:min-h-10 sm:text-xs"
                                  onChange={(event) =>
                                    setReviewSourceNote(event.target.value)
                                  }
                                  placeholder={t(
                                    "privateManager.submitAdminSourceNotePlaceholder",
                                  )}
                                  value={reviewSourceNote}
                                />
                              </label>
                            </div>
                            <label className="mt-2 flex flex-col gap-1 text-xs font-semibold text-ink">
                              {t("privateManager.submitAdminMessageLabel")}
                              <textarea
                                aria-label={t(
                                  "privateManager.submitAdminMessageAria",
                                )}
                                className="min-h-20 rounded-control border border-border bg-white p-2.5 text-base text-ink sm:p-2 sm:text-xs"
                                onChange={(event) =>
                                  setReviewRequestNote(event.target.value)
                                }
                                placeholder={t(
                                  "privateManager.submitAdminMessagePlaceholder",
                                )}
                                value={reviewRequestNote}
                              />
                            </label>
                            <div className="mt-3 flex flex-col-reverse gap-2 sm:flex-row sm:flex-wrap">
                              <Button
                                className="min-h-11 w-full px-3 py-2 text-xs sm:min-h-10 sm:w-auto"
                                onClick={() => setReviewFormSubId(null)}
                                type="button"
                                variant="secondary"
                              >
                                {t("reportDialog.cancel")}
                              </Button>
                              <Button
                                className="min-h-11 w-full px-4 py-2 text-xs sm:min-h-10 sm:w-auto"
                                isLoading={busyKey === `review:${sub.id}`}
                                onClick={() =>
                                  void handleRequestAdminReview(sub)
                                }
                                type="button"
                              >
                                <Send aria-hidden="true" className="size-3.5" />
                                {t("privateManager.confirmSendAdmin")}
                              </Button>
                            </div>
                          </div>
                        ) : null}

                        {/* Primary Action Bar */}
                        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
                          {/* Add Page to Book — STRICTLY LOCKED unless can_add_to_book */}
                          {sub.workflow_status !== "ADDED_TO_BOOK" ? (
                            <Button
                              className="min-h-11 w-full px-4 py-2 text-sm sm:w-auto"
                              disabled={
                                !canAddPrivatePage(sub) ||
                                isSubBusy ||
                                isSuspended
                              }
                              isLoading={busyKey === `add:${sub.id}`}
                              onClick={() => void handleAddPage(sub)}
                              type="button"
                            >
                              <ShieldCheck
                                aria-hidden="true"
                                className="size-4"
                              />
                              {t("privateManager.commitPageAction")}
                            </Button>
                          ) : (
                            <span className="inline-flex min-h-11 items-center gap-1.5 rounded-control bg-teal-50 px-3 text-xs font-bold text-teal-900">
                              <CheckCircle2
                                aria-hidden="true"
                                className="size-4"
                              />
                              {t("privateManager.committedPageBadge")}
                            </span>
                          )}

                          {/* Escalate to Admin */}
                          {sub.can_request_admin_review && !isReviewFormOpen ? (
                            <Button
                              className="min-h-11 w-full px-4 py-2 text-sm sm:w-auto"
                              disabled={isSubBusy || isSuspended}
                              onClick={() => {
                                setReviewFormSubId(sub.id);
                                setReviewSourceType(sub.source_type);
                                setReviewSourceNote(sub.source_note ?? "");
                                setReviewRequestNote("");
                              }}
                              type="button"
                              variant="secondary"
                            >
                              <Send aria-hidden="true" className="size-4" />
                              {t("privateManager.sendAdminAction")}
                            </Button>
                          ) : null}

                          {/* Stage-preserving Retry (avoid duplicating when already shown in the top error notice) */}
                          {sub.can_retry && !retryInNotice ? (
                            <Button
                              className="min-h-11 w-full px-4 py-2 text-sm sm:w-auto"
                              disabled={isSubBusy || isSuspended}
                              isLoading={busyKey === `retry:${sub.id}`}
                              onClick={() => void handleRetry(sub)}
                              type="button"
                              variant="secondary"
                            >
                              <RotateCcw
                                aria-hidden="true"
                                className="size-4"
                              />
                              {t("privateManager.retryCheckAction")}
                            </Button>
                          ) : null}

                          {/* Edit text / Replace image */}
                          {sub.workflow_status !== "ADDED_TO_BOOK" &&
                          !isSuspended ? (
                            <>
                              <Button
                                className="min-h-11 w-full px-3 py-2 text-xs sm:w-auto"
                                disabled={isSubBusy || !!sub.duplicate_warning}
                                onClick={() => {
                                  setEditingSubId(sub.id);
                                  setEditText(sub.candidate_text ?? "");
                                  setEditSourceType(sub.source_type);
                                  setEditSourceNote(sub.source_note ?? "");
                                }}
                                type="button"
                                variant="quiet"
                              >
                                <Pencil
                                  aria-hidden="true"
                                  className="size-3.5"
                                />
                                {t("privateManager.editContentAction")}
                              </Button>

                              <label className="inline-flex min-h-11 w-full cursor-pointer items-center justify-center gap-1.5 rounded-control border border-border bg-white px-3 text-xs font-semibold text-ink hover:bg-canvas sm:w-auto">
                                <Upload
                                  aria-hidden="true"
                                  className="size-3.5"
                                />
                                {t("privateManager.replaceImageAction")}
                                <input
                                  accept={ACCEPTED_UPLOAD_EXTENSIONS}
                                  aria-label={t(
                                    "privateManager.replaceSubmissionImageAria",
                                    { page: sub.source_page_number },
                                  )}
                                  className="sr-only"
                                  disabled={isSubBusy}
                                  onChange={(event) => {
                                    const nextFile = event.target.files?.[0];
                                    if (nextFile) {
                                      void handleReplaceFile(sub, nextFile);
                                    }
                                    event.target.value = "";
                                  }}
                                  type="file"
                                />
                              </label>
                            </>
                          ) : null}
                        </div>

                        {lockReason &&
                        !reviewGap &&
                        !sub.duplicate_warning &&
                        sub.workflow_status !== "ADDED_TO_BOOK" ? (
                          <p className="text-xs font-medium text-amber-900">
                            <Lock
                              aria-hidden="true"
                              className="me-1 inline size-3.5 align-text-bottom"
                            />
                            {lockReason}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
            <PaginationBar
              ariaLabel={t("privateManager.submissionsPaginationAria")}
              compact
              itemLabel={t("privateManager.pageItemLabel")}
              onPageChange={setSubmissionsPage}
              page={safeSubmissionsPage}
              pageSize={SUBMISSIONS_PAGE_SIZE}
              total={filteredSubmissions.length}
            />
          </>
        )}
      </section>

      {/* Committed Pages List */}
      <section
        aria-labelledby="committed-pages-heading"
        className="flex flex-col gap-3"
      >
        <h2
          id="committed-pages-heading"
          className="text-xl font-extrabold text-ink"
        >
          {t("privateManager.committedHeading", {
            count: committedPages.length,
          })}
        </h2>
        {committedPages.length === 0 ? (
          <p className="rounded-card border border-border bg-white p-4 text-sm text-muted">
            {t("privateManager.committedEmpty")}
          </p>
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3">
              {visibleCommittedPages.map((page) => {
                const isEditingPage = editingPageId === page.page_id;
                const isConfirmingDelete = confirmDeletePageId === page.page_id;
                const isIllustrationStudioOpen =
                  illustrationStudioPageId === page.page_id;
                const isSmartOcrOpen = smartOcrPageId === page.page_id;
                const isPageBusy =
                  busyKey !== null && busyKey.endsWith(`:${page.page_id}`);
                return (
                  <article
                    key={page.page_id}
                    ref={
                      taskTarget === `page-${page.page_id}`
                        ? taskTargetRef
                        : undefined
                    }
                    tabIndex={-1}
                    data-committed-page-id={page.page_id}
                    className="flex scroll-mt-24 flex-col gap-2.5 rounded-card border border-border bg-white p-3.5 shadow-sm focus:outline-2 focus:outline-offset-2 focus:outline-primary sm:gap-3 sm:p-4"
                  >
                    <div className="h-32 w-full overflow-hidden rounded-control bg-cream sm:h-40">
                      <AuthenticatedImage
                        alt={t("privateManager.pageNumberHeading", {
                          page: page.page_number,
                        })}
                        className="h-full w-full object-contain p-2"
                        src={page.image_url}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-sm font-bold text-ink">
                        {t("privateManager.pageNumberHeading", {
                          page: page.page_number,
                        })}
                      </p>
                      <span className="rounded-full bg-teal-50 px-2 py-0.5 text-xs font-bold text-teal-800">
                        {t("privateManager.readingActiveBadge")}
                      </span>
                    </div>
                    {page.verified_text_preview ? (
                      <p
                        className="viread-learning-content line-clamp-3 text-xs text-muted"
                        dir="ltr"
                        lang="vi"
                      >
                        {page.verified_text_preview}
                      </p>
                    ) : null}

                    <div className="mt-auto grid grid-cols-2 gap-2 border-t border-border pt-3 sm:flex sm:flex-wrap sm:items-center sm:gap-2 sm:pt-2.5">
                      {!isSuspended ? (
                        <>
                          <button
                            aria-label={t(
                              "privateManager.editCommittedPageAria",
                              { page: page.page_number },
                            )}
                            className="inline-flex min-h-11 items-center justify-center gap-1 rounded-control border border-border bg-white px-2.5 text-xs font-semibold text-ink hover:bg-canvas disabled:opacity-50 sm:min-h-9"
                            disabled={isPageBusy || busyKey !== null}
                            onClick={() =>
                              isEditingPage
                                ? setEditingPageId(null)
                                : startEditCommittedPage(page)
                            }
                            type="button"
                          >
                            <Pencil aria-hidden="true" className="size-3.5" />
                            {t("privateManager.editPageAction")}
                          </button>
                          <label className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-1 rounded-control border border-border bg-white px-2.5 text-xs font-semibold text-ink hover:bg-canvas sm:min-h-9">
                            <Upload aria-hidden="true" className="size-3.5" />
                            {t("privateManager.replaceImageAction")}
                            <input
                              accept={ACCEPTED_UPLOAD_EXTENSIONS}
                              aria-label={t(
                                "privateManager.replaceCommittedImageAria",
                                { page: page.page_number },
                              )}
                              className="sr-only"
                              disabled={isPageBusy || busyKey !== null}
                              onChange={(event) => {
                                const nextFile = event.target.files?.[0];
                                if (nextFile) {
                                  void handleReplaceCommittedPageFile(
                                    page,
                                    nextFile,
                                  );
                                }
                                event.target.value = "";
                              }}
                              type="file"
                            />
                          </label>
                        </>
                      ) : null}
                      <button
                        aria-expanded={isIllustrationStudioOpen}
                        aria-label={t(
                          isIllustrationStudioOpen
                            ? "privateManager.closePageIllustrationAria"
                            : "privateManager.openPageIllustrationAria",
                          { page: page.page_number },
                        )}
                        className="inline-flex min-h-11 items-center justify-center gap-1 rounded-control border border-primary/30 bg-sky/50 px-2.5 text-xs font-semibold text-primary-hover hover:bg-sky disabled:opacity-50"
                        disabled={isSuspended || isPageBusy || busyKey !== null}
                        onClick={() => {
                          setSmartOcrPageId(null);
                          setIllustrationStudioPageId((prev) =>
                            prev === page.page_id ? null : page.page_id,
                          );
                        }}
                        type="button"
                      >
                        <ImageIcon aria-hidden="true" className="size-3.5" />
                        {isIllustrationStudioOpen
                          ? t("privateManager.closePageIllustrationAction")
                          : t("privateManager.pageIllustrationAction")}
                      </button>
                      <button
                        aria-expanded={isSmartOcrOpen}
                        aria-label={t(
                          isSmartOcrOpen
                            ? "privateManager.closePageOcrBlocksAria"
                            : "privateManager.openPageOcrBlocksAria",
                          { page: page.page_number },
                        )}
                        className="inline-flex min-h-11 items-center gap-1 rounded-control border border-border bg-white px-2.5 text-xs font-semibold text-ink hover:bg-canvas disabled:opacity-50"
                        disabled={isPageBusy || busyKey !== null}
                        onClick={() => {
                          setIllustrationStudioPageId(null);
                          setSmartOcrPageId((prev) =>
                            prev === page.page_id ? null : page.page_id,
                          );
                        }}
                        type="button"
                      >
                        <FileSearch aria-hidden="true" className="size-3.5" />
                        {isSmartOcrOpen
                          ? t("privateManager.closePageOcrBlocksAction")
                          : t("privateManager.openPageOcrBlocksAction")}
                      </button>
                      <button
                        aria-label={t(
                          "privateManager.deleteCommittedPageAria",
                          { page: page.page_number },
                        )}
                        className="inline-flex min-h-11 items-center justify-center gap-1 rounded-control border border-rose-200 bg-white px-2.5 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50 sm:min-h-9"
                        disabled={isPageBusy || busyKey !== null}
                        onClick={() => {
                          setEditingPageId(null);
                          setConfirmDeletePageId((prev) =>
                            prev === page.page_id ? null : page.page_id,
                          );
                        }}
                        type="button"
                      >
                        <Trash2 aria-hidden="true" className="size-3.5" />
                        {t("privateManager.deletePageAction")}
                      </button>
                    </div>

                    {!isMobile && isIllustrationStudioOpen ? (
                      <div className="pt-1">
                        <PageIllustrationStudio
                          actorRole="parent"
                          autoLoad
                          bookId={book.id}
                          canonicalText={
                            page.verified_text || page.verified_text_preview
                          }
                          compact
                          pageId={page.page_id}
                          pageNumber={page.page_number}
                        />
                      </div>
                    ) : null}

                    {isSmartOcrOpen ? (
                      <div className="rounded-control border border-border bg-canvas/50 p-3">
                        <SmartOcrBlockReviewLoader
                          canApplyToDraft={false}
                          isRevisionVerified
                          pageId={page.page_id}
                          pageImageUrl={page.image_url}
                          pageNumber={page.page_number}
                        />
                      </div>
                    ) : null}

                    {!isMobile && isEditingPage
                      ? renderCommittedPageEditForm(page)
                      : null}

                    {!isMobile && isConfirmingDelete ? (
                      <div
                        role="alertdialog"
                        aria-label={t(
                          "privateManager.deleteCommittedDialogAria",
                          { page: page.page_number },
                        )}
                        className="flex flex-col gap-2 rounded-control border border-rose-300 bg-rose-50 p-3 text-xs text-rose-950"
                      >
                        <p className="font-bold">
                          {t("privateManager.deleteCommittedDialogTitle", {
                            page: page.page_number,
                          })}
                        </p>
                        <p>{t("privateManager.deleteCommittedDialogBody")}</p>
                        <div className="flex flex-wrap gap-2">
                          <Button
                            className="px-3 text-xs"
                            fullWidth={false}
                            isLoading={
                              busyKey === `page-delete:${page.page_id}`
                            }
                            onClick={() => void handleDeleteCommittedPage(page)}
                            size="touch"
                            type="button"
                            variant="destructive"
                          >
                            {t("myBooks.confirmDelete")}
                          </Button>
                          <Button
                            className="px-3 text-xs"
                            fullWidth={false}
                            onClick={() => setConfirmDeletePageId(null)}
                            size="touch"
                            type="button"
                            variant="secondary"
                          >
                            {t("reportDialog.cancel")}
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
            {isMobile && illustrationStudioPage ? (
              <Modal
                isOpen
                maxWidth="lg"
                mobilePresentation="sheet"
                onClose={() => setIllustrationStudioPageId(null)}
                title={`Tranh minh họa · ${t("privateManager.pageNumberHeading", { page: illustrationStudioPage.page_number })}`}
                tone="paper"
              >
                <PageIllustrationStudio
                  actorRole="parent"
                  autoLoad
                  bookId={book.id}
                  canonicalText={
                    illustrationStudioPage.verified_text ||
                    illustrationStudioPage.verified_text_preview
                  }
                  compact
                  pageId={illustrationStudioPage.page_id}
                  pageNumber={illustrationStudioPage.page_number}
                />
              </Modal>
            ) : null}
            {isMobile && editingCommittedPage ? (
              <Modal
                isOpen
                mobilePresentation="sheet"
                onClose={() => setEditingPageId(null)}
                title={t("privateManager.editCommittedPageAria", {
                  page: editingCommittedPage.page_number,
                })}
                tone="paper"
              >
                {renderCommittedPageEditForm(editingCommittedPage)}
              </Modal>
            ) : null}
            {isMobile && confirmDeleteCommittedPage ? (
              <Modal
                footer={
                  <div className="flex flex-col-reverse gap-2 sm:flex-row">
                    <Button
                      className="w-full sm:w-auto"
                      onClick={() => setConfirmDeletePageId(null)}
                      size="touch"
                      type="button"
                      variant="secondary"
                    >
                      {t("reportDialog.cancel")}
                    </Button>
                    <Button
                      className="w-full sm:w-auto"
                      isLoading={
                        busyKey ===
                        `page-delete:${confirmDeleteCommittedPage.page_id}`
                      }
                      onClick={() =>
                        void handleDeleteCommittedPage(
                          confirmDeleteCommittedPage,
                        )
                      }
                      size="touch"
                      type="button"
                      variant="destructive"
                    >
                      {t("myBooks.confirmDelete")}
                    </Button>
                  </div>
                }
                isOpen
                mobilePresentation="sheet"
                onClose={() => setConfirmDeletePageId(null)}
                role="alertdialog"
                title={t("privateManager.deleteCommittedDialogTitle", {
                  page: confirmDeleteCommittedPage.page_number,
                })}
                tone="paper"
              >
                <p className="text-sm text-ink">
                  {t("privateManager.deleteCommittedDialogBody")}
                </p>
              </Modal>
            ) : null}
            <PaginationBar
              ariaLabel={t("privateManager.committedPaginationAria")}
              compact
              itemLabel={t("privateManager.pageItemLabel")}
              onPageChange={setCommittedPage}
              page={safeCommittedPage}
              pageSize={COMMITTED_PAGES_PAGE_SIZE}
              total={committedPages.length}
            />
          </>
        )}
      </section>
    </section>
  );
}
