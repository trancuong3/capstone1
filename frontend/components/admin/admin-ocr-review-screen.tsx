"use client";

import {
  ArrowLeft,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Copy,
  CircleAlert,
  FileText,
  History,
  Layers,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  X,
  ZoomIn,
} from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  AdminBadge,
  AdminLoading,
  AdminPageHeader,
  AdminStatusBadge,
} from "@/components/admin/admin-ui";
import { SmartOcrBlockReviewLoader } from "@/components/admin/smart-ocr-block-review";
import { PageIllustrationStudio } from "@/components/books/page-illustration-studio";
import { AdminOcrQueueProgress } from "@/components/admin/admin-ocr-queue-progress";
import { AiProgressBar } from "@/components/common/ai-progress-bar";
import { Button, ButtonLink } from "@/components/common/button";
import { Card } from "@/components/common/card";
import { EmptyState } from "@/components/common/empty-state";
import { Modal } from "@/components/common/modal";
import { OcrServiceStatusBanner } from "@/components/common/ocr-service-status-banner";
import { ResponsiveTable } from "@/components/common/responsive-table";
import { StatusMessage } from "@/components/common/status-message";
import { useOptionalAiTaskCenter } from "@/components/tasks/ai-task-center-provider";
import { useAdminServices } from "@/hooks/use-admin-services";
import { withRequestDeadline } from "@/lib/api/request-deadline";
import { useAdminOcrJobPolling } from "@/hooks/use-admin-ocr-job-polling";
import { useAiProgress } from "@/hooks/use-ai-progress";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { useOcrWorkerStatus } from "@/hooks/use-ocr-worker-status";
import {
  cancelAdminOcrJob,
  isActiveAdminOcrJobStatus,
  isAdminOcrJobQueuedSignal,
  type AdminOcrJobDTO,
} from "@/lib/api/admin-page-service";
import { emitStudioTasksChanged } from "@/lib/api/global-tasks-service";
import { cn } from "@/lib/utils/cn";
import { isServiceError } from "@/lib/api/service-error";
import { invalidateApiReadCacheByPrefix } from "@/lib/api/read-cache";
import { translateMessage } from "@/lib/i18n/formatter";
import { DEFAULT_LOCALE } from "@/lib/i18n/locales";
import type { TranslateFn } from "@/lib/i18n/types";
import { viMessages } from "@/messages/vi";
import viAdminMessages from "@/messages/vi/admin.json";
import {
  AiCorrectionCancelledError,
  type AdminAiWorkflowDTO,
  type AdminAiWorkflowProgress,
} from "@/lib/api/ocr-review-service";
import {
  normalizeVietnameseWord,
  removePageWord,
  syncPageTextToWords,
  syncWordsToPageText,
  tokenizePageText,
} from "@/lib/ocr/sync-page-text-words";
import {
  awaitPageApproval,
  hasApprovedPageReceipt,
  hasCurrentReviewInput,
  hasPreviousTextChecks,
  hasReviewConflict,
  incompleteReviewHint,
  isExactReviewCopy,
  needsFreshReviewCopy,
  pageReviewOutcome,
  receiptMatchesWorkflow,
} from "@/lib/ocr/await-page-approval";
import { adjudicateWord } from "@/lib/ocr/word-adjudication";
import { safeOcrRuntimeProvenance } from "@/lib/ocr/runtime-provenance";
import type {
  AdminBookDTO,
  AdminOcrReviewStatus,
  AdminPageImageUI,
  AdminPageRevisionDetailDTO,
  AdminRevisionSummaryUI,
  AdminRevisionWordDTO,
  AdminRevisionVerifyRequestDTO,
} from "@/types/admin";
import type { GlobalTaskStatus } from "@/types/global-tasks";

function mapAdminWorkflowStatusToGlobalTaskStatus(
  status: AdminAiWorkflowDTO["status"] | undefined,
): GlobalTaskStatus | undefined {
  switch (status) {
    case "READY_FOR_ADMIN_REVIEW":
      return "WAITING_FOR_REVIEW";
    case "FAILED":
      return "FAILED";
    case "QUEUED":
      return "QUEUED";
    case "PROOFREADING":
    case "CHILD_SAFETY_SCANNING":
      return "RUNNING";
    default:
      return undefined;
  }
}

type LoadError = "not-found" | "unavailable" | "safe";
type WordFilter = "all" | "review" | "risk" | "disagreement" | "red" | "green";
type WordReviewColorGroup = "green" | "yellow" | "red";
type OcrWorkbenchTab = "draft" | "words" | "safety" | "blocks" | "history";
type AiTokenChange = {
  readonly index: number;
  readonly original: string;
  readonly proposed: string;
};

const viAdminFallbackMessages = {
  ...viMessages,
  admin: viAdminMessages,
};

const defaultTranslate: TranslateFn = (key, params, fallback) =>
  translateMessage(
    viAdminFallbackMessages,
    viAdminFallbackMessages,
    DEFAULT_LOCALE,
    key.includes(".") && !key.startsWith("admin.") ? `admin.${key}` : key,
    params,
    fallback,
  );

function draftDiffers(
  source: AdminPageRevisionDetailDTO,
  text: string,
  words: readonly AdminRevisionWordDTO[],
): boolean {
  return (
    text !== (source.draft_text ?? "") ||
    source.words.length !== words.length ||
    words.some((word, index) => {
      const stored = source.words[index];
      return (
        !stored ||
        stored.text.normalize("NFC") !== word.text.normalize("NFC") ||
        stored.word_index !== word.word_index ||
        stored.line_index !== word.line_index ||
        stored.bbox.some((value, i) => value !== word.bbox[i])
      );
    })
  );
}

function hasEngineDisagreementEvidence(word?: AdminRevisionWordDTO): boolean {
  const evidence = word?.ocr_evidence;
  if (!evidence) return false;

  const outputs = evidence.engine_outputs;
  const paddle = outputs.paddleocr;
  const vietocr = outputs.vietocr;
  if (
    typeof paddle === "string" &&
    paddle.trim() &&
    typeof vietocr === "string" &&
    vietocr.trim() &&
    normalizeVietnameseWord(paddle) !== normalizeVietnameseWord(vietocr)
  ) {
    return true;
  }

  const cropEvidence = evidence.crop_evidence;
  const paddleCrop = cropEvidence?.paddleocr_candidate;
  const vietocrCrop = cropEvidence?.vietocr_candidate;
  if (
    typeof paddleCrop === "string" &&
    paddleCrop.trim() &&
    typeof vietocrCrop === "string" &&
    vietocrCrop.trim() &&
    normalizeVietnameseWord(paddleCrop) !== normalizeVietnameseWord(vietocrCrop)
  ) {
    return true;
  }

  if (["substitute", "split", "merge"].includes(evidence.alignment)) {
    return true;
  }
  if (["unmatched", "insert", "delete"].includes(evidence.alignment)) {
    const selected = evidence.selected_engine;
    const otherStatus =
      selected === "paddleocr"
        ? evidence.engine_statuses?.vietocr
        : selected === "vietocr"
          ? evidence.engine_statuses?.paddleocr
          : undefined;
    return otherStatus === "success";
  }
  return false;
}

export function getWordReviewStatus(
  word: AdminRevisionWordDTO,
  revisionStatus?: AdminPageRevisionDetailDTO["verification_status"],
): AdminOcrReviewStatus {
  // RED comes only from a trusted one-to-one reference mismatch. Neither the
  // page status nor a stale word status may relabel it.
  if (getWordReviewColorGroup("needs_review", word) === "red")
    return "confirmed_mismatch";
  if (revisionStatus === "VERIFIED") return "verified";
  const status = word.ocr_review_status;
  if (status === "matched") return "engine_agreement";
  if (status === "suspect") {
    return hasEngineDisagreementEvidence(word)
      ? "engine_disagreement"
      : "needs_review";
  }
  if (
    status === "engine_disagreement" &&
    !hasEngineDisagreementEvidence(word)
  ) {
    return "needs_review";
  }
  return status === "engine_agreement" ||
    status === "engine_disagreement" ||
    status === "reference_match" ||
    status === "confirmed_mismatch" ||
    status === "verified"
    ? status
    : "needs_review";
}

function foldVietnameseDiacritics(value: string): string {
  return normalizeVietnameseWord(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/gu, "")
    .replace(/[đĐ]/gu, "d")
    .normalize("NFC");
}

function hasDiacriticOnlyEngineDisagreement(
  word: AdminRevisionWordDTO | undefined,
): boolean {
  const outputs = word?.ocr_evidence?.engine_outputs;
  const paddle = outputs?.paddleocr;
  const vietocr = outputs?.vietocr;
  if (typeof paddle !== "string" || typeof vietocr !== "string") return false;
  const normalizedPaddle = normalizeVietnameseWord(paddle);
  const normalizedViet = normalizeVietnameseWord(vietocr);
  return (
    normalizedPaddle !== normalizedViet &&
    normalizedPaddle.length > 0 &&
    foldVietnameseDiacritics(paddle) === foldVietnameseDiacritics(vietocr)
  );
}

/**
 * Backend colors are authoritative. This fallback handles legacy payloads
 * that omit the three-color group and applies strict word-level evidence gates.
 */
export function getWordReviewColorGroup(
  status: AdminOcrReviewStatus,
  word?: AdminRevisionWordDTO,
  _paddleLineScore?: number | null,
): WordReviewColorGroup {
  void _paddleLineScore;
  const contractGroup = word?.review_color_group;
  if (
    contractGroup === "green" ||
    contractGroup === "yellow" ||
    contractGroup === "red"
  )
    return contractGroup;
  if (!word?.ocr_evidence) return status === "verified" ? "green" : "yellow";

  const evidence = word.ocr_evidence;
  const normalize = (value: string) =>
    normalizeVietnameseWord(value.normalize("NFC"));
  const source = evidence.source_text;
  const reference = evidence.reference_text;
  const hasVerifiedReferenceProvenance =
    evidence.verification_source === "admin" ||
    evidence.verification_source === "verified_revision";
  const trustedReference =
    hasVerifiedReferenceProvenance &&
    typeof reference === "string" &&
    reference.trim().length > 0 &&
    ["match", "substitute"].includes(evidence.reference_alignment ?? "");

  if (hasVerifiedReferenceProvenance && !trustedReference) return "yellow";
  if (trustedReference && typeof reference === "string") {
    if (normalize(word.text) === normalize(reference)) return "green";
    if (
      evidence.reference_alignment === "substitute" &&
      typeof source === "string" &&
      normalize(source) === normalize(word.text)
    )
      return "red";
    return "yellow";
  }
  // Word-level Admin verification is valid unless a trusted verified reference
  // above directly contradicts the OCR source token.
  if (status === "verified") return "green";
  if (
    typeof source !== "string" ||
    normalize(source) !== normalize(word.text)
  ) {
    return "yellow";
  }

  const paddle = evidence.engine_outputs.paddleocr;
  const vietocr = evidence.engine_outputs.vietocr;
  const statuses = evidence.engine_statuses ?? {};
  const selectedEngine = evidence.selected_engine;
  const selectedCandidate =
    selectedEngine === "paddleocr"
      ? paddle
      : selectedEngine === "vietocr"
        ? vietocr
        : null;
  const isTokenIndex = (value: number | null | undefined) =>
    Number.isInteger(value) && (value ?? -1) >= 0;
  const paddleRead =
    typeof paddle === "string" && statuses.paddleocr === "success"
      ? normalize(paddle)
      : "";
  const vietocrRead =
    typeof vietocr === "string" && statuses.vietocr === "success"
      ? normalize(vietocr)
      : "";
  const lineEnginesAgree =
    paddleRead.length > 0 &&
    paddleRead === vietocrRead &&
    evidence.alignment === "match";
  if (!lineEnginesAgree) {
    // PaddleOCR and VietOCR did not both return this token. It can still be
    // settled when independent engines converge on the displayed text. Split,
    // merge and unaligned tokens have no one-to-one mapping: never green.
    if (!["substitute", "unmatched", "insert"].includes(evidence.alignment))
      return "yellow";
    if (
      !isTokenIndex(evidence.paddle_token_index) &&
      !isTokenIndex(evidence.vietocr_token_index)
    )
      return "yellow";
    const adjudication = adjudicateWord(evidence);
    return adjudication.status === "resolved" &&
      adjudication.text === normalize(word.text)
      ? "green"
      : "yellow";
  }
  if (paddleRead !== normalize(word.text)) return "yellow";
  if (statuses.tesseract === "success") {
    // Tesseract ran: the two Vietnamese engines confirm the text. Box and
    // crop quality are geometry and are reported separately.
    const adjudication = adjudicateWord(evidence);
    return adjudication.status === "resolved" &&
      adjudication.text === normalize(word.text)
      ? "green"
      : "yellow";
  }
  if (
    typeof paddle !== "string" ||
    !paddle.trim() ||
    typeof vietocr !== "string" ||
    !vietocr.trim() ||
    normalize(paddle) !== normalize(vietocr) ||
    statuses.paddleocr !== "success" ||
    statuses.vietocr !== "success" ||
    evidence.alignment !== "match" ||
    typeof selectedCandidate !== "string" ||
    normalize(selectedCandidate) !== normalize(word.text) ||
    !Number.isInteger(evidence.paddle_token_index) ||
    (evidence.paddle_token_index ?? -1) < 0 ||
    !Number.isInteger(evidence.vietocr_token_index) ||
    (evidence.vietocr_token_index ?? -1) < 0 ||
    evidence.bbox_quality !== "valid" ||
    evidence.crop_quality !== "usable"
  )
    return "yellow";

  const crop = evidence.crop_evidence;
  if (crop) {
    if (
      !["not_needed", "completed"].includes(String(crop.status)) ||
      typeof crop.paddle_error === "string" ||
      typeof crop.vietocr_error === "string"
    )
      return "yellow";
    if (crop.status === "completed") {
      const candidates = [crop.paddleocr_candidate, crop.vietocr_candidate];
      if (
        !candidates.every(
          (candidate) => typeof candidate === "string" && candidate.trim(),
        ) ||
        candidates.some(
          (candidate) =>
            typeof candidate === "string" &&
            normalize(candidate) !== normalize(paddle),
        )
      )
        return "yellow";
    }
  }
  // Agreement between PaddleOCR and VietOCR still loses to a Vietnamese
  // engine that read the same letters with other marks.
  const adjudication = adjudicateWord(evidence);
  if (
    adjudication.status !== "resolved" ||
    adjudication.text !== normalize(word.text)
  )
    return "yellow";
  return "green";
}

function matchesWordFilter(
  status: AdminOcrReviewStatus,
  filter: WordFilter,
  word?: AdminRevisionWordDTO,
  paddleLineScore?: number | null,
): boolean {
  if (filter === "all") return true;
  const group = getWordReviewColorGroup(status, word, paddleLineScore);
  if (filter === "review") return group === "red" || group === "yellow";
  if (filter === "risk") return group === "yellow";
  if (filter === "red") return group === "red";
  if (filter === "green") return group === "green";
  return hasEngineDisagreementEvidence(word);
}

export function getWordReviewLabel(
  status: AdminOcrReviewStatus,
  word?: AdminRevisionWordDTO,
  _paddleLineScore?: number | null,
  t: TranslateFn = defaultTranslate,
): string {
  void _paddleLineScore;
  const group = getWordReviewColorGroup(status, word);
  if (group === "green") {
    if (status === "verified") return t("ocrReview.reviewLabels.verified");
    if (word?.ocr_evidence?.verification_source)
      return t("ocrReview.reviewLabels.referenceMatch");
    if (hasEngineDisagreementEvidence(word))
      return t("ocrReview.reviewLabels.cropAdjudicated");
    return t("ocrReview.reviewLabels.dualConsensus");
  }
  if (group === "red") return t("ocrReview.reviewLabels.red");
  if (
    hasEngineDisagreementEvidence(word) &&
    hasDiacriticOnlyEngineDisagreement(word)
  )
    return t("ocrReview.reviewLabels.diacriticDifference");
  if (hasEngineDisagreementEvidence(word)) {
    return t("ocrReview.reviewLabels.disagreement");
  }
  return (
    word?.ocr_evidence?.review_reason?.trim() ||
    t("ocrReview.reviewLabels.insufficient")
  );
}

type WordGeometryQuality = "good" | "weak" | "invalid" | "not_assessed";

/**
 * Box quality is reported next to the text color and never changes it: a
 * correct word stays green while its box may still need repair.
 */
export function getWordGeometryQuality(
  word?: AdminRevisionWordDTO,
): WordGeometryQuality {
  if (word?.geometry_quality) return word.geometry_quality;
  const evidence = word?.ocr_evidence;
  if (!evidence) return "not_assessed";
  if (evidence.bbox_quality === "rejected") return "invalid";
  if (evidence.bbox_quality !== "valid") return "not_assessed";
  return evidence.crop_quality === "usable" ? "good" : "weak";
}

export function getWordGeometryLabel(
  word?: AdminRevisionWordDTO,
  t: TranslateFn = defaultTranslate,
): string {
  return t(`ocrReview.geometryLabels.${getWordGeometryQuality(word)}`);
}

export function getWordPunctuationLabel(
  word?: AdminRevisionWordDTO,
  t: TranslateFn = defaultTranslate,
): string {
  return t(
    `ocrReview.punctuationLabels.${word?.punctuation_status ?? "not_assessed"}`,
  );
}

export function getWordReviewColor(
  status: AdminOcrReviewStatus,
  word?: AdminRevisionWordDTO,
  paddleLineScore?: number | null,
): string {
  const group = getWordReviewColorGroup(status, word, paddleLineScore);
  return {
    green: "border-green-600 bg-green-400/35 text-green-900",
    yellow: "border-amber-600 bg-amber-300/40 text-amber-950",
    red: "border-red-600 bg-red-400/35 text-red-900",
  }[group];
}

export function getWordReviewBadgeColor(
  status: AdminOcrReviewStatus,
  word?: AdminRevisionWordDTO,
  paddleLineScore?: number | null,
): string {
  const group = getWordReviewColorGroup(status, word, paddleLineScore);
  return {
    green: "bg-green-100 text-green-800 border-green-300",
    yellow: "bg-amber-100 text-amber-900 border-amber-400",
    red: "bg-red-100 text-red-900 border-red-300",
  }[group];
}

function formatWorkflowSuitability(value: string | null | undefined): string {
  const map: Record<string, string> = {
    SUITABLE: "Phù hợp",
    SUITABLE_WITH_GUIDANCE: "Phù hợp (cần lưu ý)",
    REVIEW_REQUIRED: "Cần kiểm tra",
    NOT_RECOMMENDED: "Không khuyến nghị",
  };
  if (!value) return "Chưa có kết quả";
  return map[value] ?? "Cần kiểm tra";
}

function formatSafetyStatusLabel(value: string | null | undefined): string {
  const map: Record<string, string> = {
    PROVISIONAL: "Tạm tính",
    CONFIRMED: "Đã xác nhận",
    AUTO_CONFIRMED: "Tự động xác nhận",
    STALE: "Cần quét lại",
    FAILED: "Gặp lỗi",
    PENDING: "Đang chờ",
    COMPLETED: "Hoàn tất",
  };
  if (!value) return "Đang chờ";
  return map[value] ?? "Đang xử lý";
}

function formatFindingSeverityLabel(value: unknown): string {
  const key = String(value ?? "REVIEW").toUpperCase();
  const map: Record<string, string> = {
    HIGH: "Nghiêm trọng",
    MEDIUM: "Trung bình",
    LOW: "Nhẹ",
    REVIEW: "Cần xem xét",
  };
  return map[key] ?? "Cần xem xét";
}

function formatFindingCategoryLabel(value: unknown): string {
  const key = String(value ?? "OTHER_SENSITIVE").toUpperCase();
  const map: Record<string, string> = {
    SEXUAL_CONTENT: "Nội dung nhạy cảm",
    VIOLENCE: "Bạo lực",
    HATE_SPEECH: "Ngôn từ thù ghét",
    SELF_HARM: "Tự hại",
    PROFANITY: "Ngôn từ thô tục",
    AGE_INAPPROPRIATE: "Chưa phù hợp độ tuổi",
    DANGEROUS_ACTIVITIES: "Hành vi nguy hiểm",
    SUBSTANCE_USE: "Chất kích thích",
    OTHER_SENSITIVE: "Nội dung nhạy cảm khác",
  };
  return map[key] ?? "Nội dung cần lưu ý";
}

function formatFindingContentTypeLabel(value: unknown): string {
  const key = String(value ?? "MENTION").toUpperCase();
  const map: Record<string, string> = {
    MENTION: "Đề cập",
    DEPICTION: "Mô tả",
    INSTRUCTION: "Hướng dẫn",
    EXPLICIT: "Trực tiếp",
  };
  return map[key] ?? "Nội dung";
}

export function getOcrScoreLabel(
  word: AdminRevisionWordDTO,
  t: TranslateFn = defaultTranslate,
): string {
  if (
    word.ocr_score_source === null ||
    word.ocr_score_source === undefined ||
    word.ocr_confidence === null ||
    word.ocr_confidence === undefined ||
    !Number.isFinite(word.ocr_confidence) ||
    word.ocr_confidence < 0 ||
    word.ocr_confidence > 1
  ) {
    return t("ocrReview.scoreLabels.missingWordScore");
  }
  const score = Math.round(word.ocr_confidence * 100);
  if (word.ocr_score_source === "tesseract_raw_word_score_v1") {
    return t("ocrReview.scoreLabels.tesseractRaw", { score });
  }
  if (word.ocr_score_source === "ocr_calibrated_word_accuracy_v1") {
    const probability = word.ocr_evidence?.calibrated_word_accuracy;
    return word.ocr_evidence?.contract === "ocr_calibrated_word_accuracy_v1" &&
      probability !== null &&
      probability !== undefined &&
      Number.isFinite(probability) &&
      probability >= 0 &&
      probability <= 1
      ? t("ocrReview.scoreLabels.calibratedAccuracy", {
          percent: Math.round(probability * 100),
        })
      : t("ocrReview.scoreLabels.missingCalibrated");
  }
  if (
    word.ocr_score_source === "dual_engine_consensus_v1" ||
    word.ocr_score_source === "paddle_line_score_v1"
  ) {
    return t("ocrReview.scoreLabels.uncalibratedLegacy");
  }
  return t("ocrReview.scoreLabels.missingCalibrated");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function getPaddleLineScoreLabel(
  metadata: Record<string, unknown>,
  lineIndex: number,
  t: TranslateFn = defaultTranslate,
): string {
  const lineEvidence = metadata.line_evidence;
  if (!Array.isArray(lineEvidence)) {
    return t("ocrReview.scoreLabels.paddleNotRecorded");
  }
  const line = lineEvidence
    .map(asRecord)
    .find((item) => item?.line_index === lineIndex);
  const rawScore = line?.paddle_line_confidence;
  if (
    typeof rawScore !== "number" ||
    !Number.isFinite(rawScore) ||
    rawScore < 0 ||
    rawScore > 1
  ) {
    return t("ocrReview.scoreLabels.paddleNotRecorded");
  }
  return t("ocrReview.scoreLabels.paddleRaw", {
    score: Math.round(rawScore * 100),
    vietOcrSuffix: "",
  });
}

function getPaddleLineScoreForWord(
  metadata: Record<string, unknown>,
  word: AdminRevisionWordDTO,
): number | null {
  const lineEvidence = metadata.line_evidence;
  if (!Array.isArray(lineEvidence)) return null;
  const line = lineEvidence
    .map(asRecord)
    .find((item) => item?.line_index === word.line_index);
  const score = line?.paddle_line_confidence;
  if (
    typeof score !== "number" ||
    !Number.isFinite(score) ||
    score < 0 ||
    score > 1 ||
    line?.vietocr_output_used === true
  ) {
    return null;
  }

  if (line?.vietocr_output_used !== false) {
    const paddleToken = word.ocr_evidence?.engine_outputs.paddleocr;
    if (
      typeof paddleToken !== "string" ||
      normalizeVietnameseWord(paddleToken) !==
        normalizeVietnameseWord(word.text)
    ) {
      return null;
    }
  }

  return score;
}

function getWordScoreLabel(
  word: AdminRevisionWordDTO,
  metadata: Record<string, unknown>,
  t: TranslateFn = defaultTranslate,
): string {
  return getPaddleLineScoreForWord(metadata, word) !== null
    ? getPaddleLineScoreLabel(metadata, word.line_index, t)
    : getOcrScoreLabel(word, t);
}

function OcrImageViewer({
  guided = false,
  book,
  draftTokens,
  image,
  revisionId,
  onImageRefresh,
  ocrMetadata,
  onSelectWord,
  selectedWord,
  verificationStatus,
  words,
}: {
  guided?: boolean;
  book: AdminBookDTO;
  draftTokens: readonly string[];
  image: AdminPageImageUI;
  revisionId: string;
  onImageRefresh: (updated: AdminPageImageUI) => void;
  ocrMetadata: Record<string, unknown>;
  onSelectWord: (index: number) => void;
  selectedWord: number | null;
  verificationStatus: AdminPageRevisionDetailDTO["verification_status"];
  words: readonly AdminRevisionWordDTO[];
}) {
  const t = useTranslations("admin");
  const tCommon = useTranslations("common");
  const { pages } = useAdminServices();
  const { formatNumber } = useI18n();
  const [isExpanded, setIsExpanded] = useState(false);
  const [failedImage, setFailedImage] = useState<AdminPageImageUI | null>(null);
  const [retryingImage, setRetryingImage] = useState<AdminPageImageUI | null>(
    null,
  );
  const retryRef = useRef<AbortController | null>(null);
  const [expandedZoom, setExpandedZoom] = useState(1);
  const [expandedOverlay, setExpandedOverlay] = useState(true);
  const expandButtonRef = useRef<HTMLButtonElement>(null);
  const restoreExpandFocusRef = useRef(true);

  useEffect(
    () => () => {
      retryRef.current?.abort();
      retryRef.current = null;
    },
    [image, revisionId],
  );

  async function retryImage() {
    if (retryRef.current) return;
    const controller = new AbortController();
    retryRef.current = controller;
    setRetryingImage(image);
    try {
      const refreshed = await withRequestDeadline(
        (signal) => pages.getImage(image.page_id, revisionId, signal),
        controller.signal,
        15_000,
      );
      if (
        controller.signal.aborted ||
        refreshed.page_id !== image.page_id ||
        refreshed.page_revision_id !== revisionId ||
        refreshed.page_number !== image.page_number ||
        refreshed.width !== image.width ||
        refreshed.height !== image.height
      )
        return;
      onImageRefresh({ ...refreshed });
    } catch {
      // Giữ nguyên bản nháp và nút thử lại khi chưa lấy được đúng ảnh.
    } finally {
      if (retryRef.current === controller) {
        retryRef.current = null;
        setRetryingImage(null);
      }
    }
  }

  useEffect(() => {
    if (!isExpanded) return;

    const expandButton = expandButtonRef.current;
    return () => {
      if (restoreExpandFocusRef.current) expandButton?.focus();
      restoreExpandFocusRef.current = true;
    };
  }, [isExpanded]);

  function renderImageFrame(expanded = false) {
    if (failedImage === image) {
      return (
        <div
          className="flex min-h-48 flex-col items-center justify-center gap-3 rounded-control bg-desk p-5 text-ink"
          role="alert"
        >
          <p>{tCommon("states.imageLoadFailed")}</p>
          <Button
            type="button"
            onClick={retryImage}
            disabled={retryingImage === image}
          >
            {tCommon("states.retryReload")}
          </Button>
        </div>
      );
    }
    const maxExpandedWidth = `${(image.width / image.height) * 54 * expandedZoom}dvh`;
    const expandedWidth = `min(${80 * expandedZoom}vw, ${maxExpandedWidth})`;
    const showOverlay = !guided && (!expanded || expandedOverlay);
    return (
      <div
        className={`ocr-review-image-frame relative mx-auto overflow-hidden rounded-control bg-desk ${
          expanded ? "border border-white/30 shadow-2xl" : ""
        }`}
        dir="ltr"
        style={
          {
            aspectRatio: `${image.width} / ${image.height}`,
            maxWidth: expanded
              ? "none"
              : guided
                ? `${(image.width / image.height) * 58}dvh`
                : undefined,
            width: expanded ? expandedWidth : undefined,
            "--ocr-image-frame-max-width": `${(image.width / image.height) * 50}dvh`,
          } as CSSProperties
        }
      >
        <Image
          alt={t("ocrReview.canvas.imageAlt", {
            pageNumber: formatNumber(image.page_number),
            title: book.title,
          })}
          className="object-contain"
          fill
          loading="eager"
          sizes={expanded ? "92vw" : "(max-width:1280px) 100vw, 55vw"}
          src={image.preview_url}
          onError={() => setFailedImage(image)}
          unoptimized
        />
        {showOverlay ? (
          <div
            aria-label={t("ocrReview.canvas.bboxOverlayAria", {
              count: formatNumber(words.length),
            })}
            className="absolute inset-0"
            dir="ltr"
            role="group"
          >
            {words.map((word) => {
              const currentDraftToken = draftTokens[word.word_index];
              const reviewStatus = getWordReviewStatus(
                word,
                verificationStatus,
              );
              const paddleLineScore = getPaddleLineScoreForWord(
                ocrMetadata,
                word,
              );
              const reviewLabel = getWordReviewLabel(
                reviewStatus,
                word,
                paddleLineScore,
                t,
              );
              const scoreLabel = getWordScoreLabel(word, ocrMetadata, t);
              const selectedClass =
                word.word_index === selectedWord
                  ? "z-10 border-2 ring-2 ring-white"
                  : "border";
              const geometryQuality = getWordGeometryQuality(word);
              const geometryNeedsRepair =
                geometryQuality === "weak" || geometryQuality === "invalid";
              const geometryNote = geometryNeedsRepair
                ? ` ${getWordGeometryLabel(word, t)}.`
                : "";
              const boxLabel = t("ocrReview.canvas.wordAriaLabel", {
                num: formatNumber(word.word_index + 1),
                text: word.text,
                reviewLabel,
                scoreLabel,
                geometryNote,
              });
              const boxTitle = t("ocrReview.canvas.wordTitle", {
                num: formatNumber(word.word_index + 1),
                text: word.text,
                reviewLabel,
                scoreLabel,
                draftToken:
                  currentDraftToken ?? t("ocrReview.canvas.draftMissing"),
              });

              return (
                <button
                  aria-label={boxLabel}
                  aria-pressed={word.word_index === selectedWord}
                  className={`absolute box-border cursor-pointer rounded-[2px] p-0 ${getWordReviewColor(reviewStatus, word, paddleLineScore)} ${selectedClass}${geometryNeedsRepair ? " border-dashed" : ""}`}
                  data-geometry-quality={geometryQuality}
                  key={`${word.line_index}-${word.word_index}`}
                  onClick={() => {
                    onSelectWord(word.word_index);
                    if (expanded) {
                      restoreExpandFocusRef.current = false;
                      setIsExpanded(false);
                    }
                  }}
                  style={{
                    height: `${word.bbox[3] * 100}%`,
                    left: `${word.bbox[0] * 100}%`,
                    top: `${word.bbox[1] * 100}%`,
                    width: `${word.bbox[2] * 100}%`,
                  }}
                  title={boxTitle}
                  type="button"
                />
              );
            })}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <>
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-extrabold text-ink">
          {t("ocrReview.canvas.originalImageHeading")}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          {!guided && (
            <span className="text-xs text-muted tabular-nums">
              {t("ocrReview.canvas.dimensions", {
                width: formatNumber(image.width),
                height: formatNumber(image.height),
              })}
            </span>
          )}
          <button
            className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-border bg-white px-2.5 text-xs font-bold text-ink transition-colors hover:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-primary"
            onClick={() => {
              setExpandedZoom(guided ? 1.5 : 1);
              setExpandedOverlay(true);
              setIsExpanded(true);
            }}
            ref={expandButtonRef}
            type="button"
          >
            <ZoomIn aria-hidden="true" className="size-3.5 text-primary" />
            {t("ocrReview.canvas.zoomImage")}
          </button>
        </div>
      </div>
      {renderImageFrame()}
      <Modal
        closeOnBackdropClick
        footer={
          <div className="flex justify-end">
            <Button
              fullWidth={false}
              onClick={() => setIsExpanded(false)}
              size="admin"
              type="button"
              variant="outline"
            >
              {t("ocrReview.canvas.closeImage")}
            </Button>
          </div>
        }
        isOpen={isExpanded}
        maxWidth="lg"
        onClose={() => setIsExpanded(false)}
        title={t("ocrReview.canvas.zoomModalTitle", {
          pageNumber: formatNumber(image.page_number),
          title: book.title,
        })}
        tone="paper"
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-3 text-sm text-ink">
            <label className="flex flex-wrap items-center gap-2 font-semibold">
              {t("ocrReview.canvas.zoomImage")}
              <input
                aria-label={t("ocrReview.canvas.zoomImage")}
                className="w-32 accent-primary sm:w-44"
                type="range"
                min={1}
                max={6}
                step={0.5}
                value={expandedZoom}
                onChange={(event) =>
                  setExpandedZoom(Number(event.target.value))
                }
              />
              <span className="tabular-nums">
                {formatNumber(expandedZoom * 100)}%
              </span>
            </label>
            {!guided && (
              <label className="inline-flex items-center gap-2">
                <input
                  checked={expandedOverlay}
                  className="size-4 accent-primary"
                  onChange={(event) => setExpandedOverlay(event.target.checked)}
                  type="checkbox"
                />
                {t("ocrReview.canvas.bboxOverlayAria", {
                  count: formatNumber(words.length),
                })}
              </label>
            )}
          </div>
          <div
            className="max-h-[54dvh] w-full overflow-auto rounded-control border border-border bg-canvas p-1"
            tabIndex={0}
          >
            {renderImageFrame(true)}
          </div>
        </div>
      </Modal>
    </>
  );
}

function getWordRangeInText(
  text: string,
  targetIndex: number,
): [number, number] | null {
  const matches = [...text.matchAll(/\S+/gu)];
  if (targetIndex < 0 || targetIndex >= matches.length) return null;
  const match = matches[targetIndex];
  if (match && typeof match.index === "number") {
    return [match.index, match.index + match[0].length];
  }
  return null;
}

// Mở bản sửa của trang để quản trị viên kiểm tra chữ OCR và xác minh nội dung trước khi trang đủ
// điều kiện đọc.
interface AdminOcrReviewProps {
  bookId: string;
  pageId: string;
}

export function AdminOcrReviewScreen(props: AdminOcrReviewProps) {
  const taskCenter = useOptionalAiTaskCenter();
  // Keep in-flight reads across feed refreshes, but dispose of the old
  // editor and its pending requests when the owning account changes.
  return <ScopedOcrReviewScreen key={taskCenter?.scopeKey} {...props} />;
}

function ScopedOcrReviewScreen({ bookId, pageId }: AdminOcrReviewProps) {
  const { books, pages, ocr, revisions } = useAdminServices();
  const taskCenter = useOptionalAiTaskCenter();
  const taskCenterRef = useRef(taskCenter);
  useLayoutEffect(() => {
    taskCenterRef.current = taskCenter;
  }, [taskCenter]);
  const t = useTranslations("admin");
  const tCommon = useTranslations("common");
  const { formatDateTime, formatNumber } = useI18n();
  const router = useRouter();
  const searchParams = useSearchParams();
  // Next's compatibility layer can return null outside the App Router (e.g. tests).
  const preferredRevisionId = searchParams?.get("revisionId") ?? null;
  const activeView = searchParams?.get("view") ?? "review";
  const [advancedRequested, setAdvanced] = useState(activeView === "history");
  const [repeatedReview, setRepeatedReview] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed" | null>(
    null,
  );
  const [replaceOpen, setReplaceOpen] = useState(false);
  // A second transcription is a new draft, never an approval or an AI retry.
  // Limit the recovery shortcut to one attempt per source during this visit.
  const [rereadSource, setRereadSource] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<OcrWorkbenchTab>(() =>
    activeView === "history" ? "history" : "draft",
  );
  const [book, setBook] = useState<AdminBookDTO | null>(null);
  const [image, setImage] = useState<AdminPageImageUI | null>(null);
  const [history, setHistory] = useState<
    readonly AdminRevisionSummaryUI[] | null
  >(null);
  const [detail, setDetail] = useState<AdminPageRevisionDetailDTO | null>(null);
  const [pageHold, setPageHold] = useState<{
    revisionId: string;
    kind: "warning" | "missing";
  } | null>(null);
  const [draftText, setDraftText] = useState("");
  const [words, setWords] = useState<AdminRevisionWordDTO[]>([]);
  const [wordSyncError, setWordSyncError] = useState<string | null>(null);
  const [selectedWord, setSelectedWord] = useState<number | null>(null);
  const [wordFilter, setWordFilter] = useState<WordFilter>("all");
  const [error, setError] = useState<LoadError | null>(null);
  const [noticeState, setNoticeState] = useState<{
    message: string;
    tone: "info" | "error";
  } | null>(null);
  const [pageJob, setQueuedOcrJob] = useState<AdminOcrJobDTO | null>(null);
  const queuedOcrJob =
    (pageJob?.book_id == null || pageJob.book_id === bookId) &&
    (pageJob?.page_id == null || pageJob.page_id === pageId)
      ? pageJob
      : null;
  const queueRestoreRef = useRef<AbortController | null>(null);
  const [busyQueuedJobAction, setBusyQueuedJobAction] = useState<
    "check" | "cancel" | null
  >(null);
  const notice = noticeState?.message ?? null;
  const noticeTone = noticeState?.tone ?? "info";
  const setNotice = useCallback(
    (value: string | null, tone: "info" | "error" = "info") => {
      setNoticeState(value ? { message: value, tone } : null);
    },
    [],
  );
  const [aiSuggestion, setAiSuggestion] = useState<string | null>(null);
  const [proofreadAudit, setProofreadAudit] = useState<
    AdminRevisionVerifyRequestDTO["proofread_audit"] | null
  >(null);
  const [aiAcceptedChanges, setAiAcceptedChanges] = useState<Set<number>>(
    () => new Set(),
  );
  const [aiDiffPage, setAiDiffPage] = useState(0);
  const [aiProgress, setAiProgress] = useState<AdminAiWorkflowProgress | null>(
    null,
  );
  const [aiWorkflow, setAiWorkflow] = useState<AdminAiWorkflowDTO | null>(null);
  const [recovery, setRecovery] = useState<
    "refresh" | "retry" | "changed" | "stale" | null
  >(null);
  const [safetyDecisionReason, setSafetyDecisionReason] = useState("");
  const [imageSafetyReason, setImageSafetyReason] = useState("");
  const [candidateEditPending, setCandidateEditPending] = useState(false);
  const [busy, setBusy] = useState<
    | "edit"
    | "save"
    | "verify"
    | "reprocess"
    | "reupload"
    | "ai_correct"
    | "refresh"
    | "workflow"
    | null
  >(null);
  const [replacementFile, setReplacementFile] = useState<File | null>(null);
  const [illustrationStudioOpen, setIllustrationStudioOpen] = useState(false);

  const aiCorrectRealPercent = useMemo(() => {
    if (busy !== "ai_correct") return null;
    if (
      typeof aiWorkflow?.progress_pct === "number" &&
      Number.isFinite(aiWorkflow.progress_pct)
    ) {
      return aiWorkflow.progress_pct;
    }
    const status = aiProgress?.status;
    const completed = aiProgress?.progress.completed_chunks ?? 0;
    const total = aiProgress?.progress.total_chunks ?? 0;
    const ratio = total > 0 ? Math.min(1, completed / total) : 0;
    if (status === "READY_FOR_ADMIN_REVIEW") return 100;
    if (status === "CHILD_SAFETY_SCANNING") {
      return total > 0 ? Math.round(55 + ratio * 38) : 65;
    }
    if (status === "PROOFREADING") {
      return total > 0 ? Math.round(10 + ratio * 45) : 16;
    }
    if (status === "QUEUED") return 6;
    return 10;
  }, [aiProgress, aiWorkflow?.progress_pct, busy]);

  const aiCorrectBarProgress = useAiProgress({
    active: busy === "ai_correct",
    realPercent: aiCorrectRealPercent,
    progressMode:
      aiProgress?.status === "READY_FOR_ADMIN_REVIEW" ? "measured" : "staged",
    completed: aiProgress?.status === "READY_FOR_ADMIN_REVIEW",
    failed: aiProgress?.status === "FAILED",
    expectedDurationMs: 16_000,
  });

  const reprocessStages = useMemo(
    () => [
      { atPct: 0, label: tCommon("aiProgress.uploading") },
      { atPct: 30, label: tCommon("aiProgress.ocrExtracting") },
      { atPct: 82, label: tCommon("aiProgress.finalizing") },
    ],
    [tCommon],
  );
  const reprocessBarProgress = useAiProgress({
    active: busy === "reprocess" || busy === "reupload",
    stages: reprocessStages,
    expectedDurationMs: 14_000,
  });
  const requestIdRef = useRef(0);
  const revisionChoiceRequestIdRef = useRef(0);
  const draftEditVersionRef = useRef(0);
  const mountedRef = useRef(false);
  const wordRefs = useRef(new Map<number, HTMLElement>());
  const autoScrolledRevisionRef = useRef<string | null>(null);
  const [unsupportedWorkflow, setUnsupportedWorkflow] = useState<string | null>(
    null,
  );
  const [observedApproval, setObservedApproval] = useState<string | null>(null);
  const aiCorrectionAbortRef = useRef<AbortController | null>(null);
  const candidateSyncRequestRef = useRef(0);
  const pendingCandidateWrites = useRef(
    new Map<Promise<AdminAiWorkflowDTO>, string>(),
  );

  const applyDetail = useCallback((next: AdminPageRevisionDetailDTO) => {
    setRecovery(null);
    setRepeatedReview(null);
    setCopyStatus(null);
    setReplaceOpen(false);
    draftEditVersionRef.current += 1;
    setObservedApproval(null);
    setDetail(next);
    setAiWorkflow(null);
    setCandidateEditPending(false);
    setDraftText(next.draft_text ?? "");
    setWordSyncError(null);
    setAiSuggestion(null);
    setProofreadAudit(null);
    setAiAcceptedChanges(new Set());
    setAiDiffPage(0);
    setWordFilter("all");
    setWords(
      next.words.map((word) => ({
        ...word,
        text: word.text.normalize("NFC"),
        normalized_text: normalizeVietnameseWord(word.text),
        bbox: [...word.bbox] as [number, number, number, number],
      })),
    );
    setSelectedWord(null);
  }, []);

  const restoreWorkflowReview = useCallback(
    (
      workflow: AdminAiWorkflowDTO | null,
      revision: AdminPageRevisionDetailDTO,
    ) => {
      if (
        revision.verification_status === "VERIFIED" ||
        !workflow?.candidate_text ||
        !workflow.proofread_text
      )
        return;
      const savedDraft = revision.draft_text ?? "";
      const latestCandidateEdit = [...workflow.review_history]
        .reverse()
        .find(
          (event) =>
            event.event === "CANDIDATE_UPDATED" ||
            event.event === "WORKFLOW_INVALIDATED_BY_DRAFT_EDIT",
        );
      // An explicitly saved draft invalidates the old candidate. Never restore
      // stale text over the saved document after reload, even when token counts match.
      if (
        latestCandidateEdit?.event === "WORKFLOW_INVALIDATED_BY_DRAFT_EDIT" &&
        workflow.candidate_text !== savedDraft
      )
        return;
      if (workflow.candidate_version <= 1) {
        if (workflow.candidate_text !== savedDraft) {
          setAiSuggestion(workflow.candidate_text);
        } else {
          setProofreadAudit({
            mode: "AI_CHECKED",
            checked_text: savedDraft,
            suggestions: [],
          });
        }
        return;
      }
      const synchronized = syncPageTextToWords(
        workflow.candidate_text,
        revision.words,
      );
      if (
        synchronized.status === "synchronized" &&
        synchronized.tokens.length === revision.words.length
      ) {
        setDraftText(workflow.candidate_text);
        setWords([...synchronized.words]);
        setCandidateEditPending(false);
      }
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
      revisionChoiceRequestIdRef.current += 1;
      aiCorrectionAbortRef.current?.abort();
    };
  }, []);

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    aiCorrectionAbortRef.current?.abort();
    setError(null);
    setBook(null);
    setImage(null);
    setHistory(null);
    setDetail(null);
    setNotice(null);
    revisionChoiceRequestIdRef.current += 1;
    try {
      // Logout can cancel both reads before the page membership check completes.
      const bookPromise = books.get(bookId).then(
        (value) => ({ ok: true as const, value }),
        (cause: unknown) => ({ ok: false as const, cause }),
      );
      const bookPages = await pages.list(bookId);
      const pageRow = bookPages.find(
        (item) => item.book_id === bookId && item.processing.page_id === pageId,
      );
      if (!pageRow) {
        if (requestId === requestIdRef.current) setError("not-found");
        return;
      }

      const historyPromise = revisions.list(pageId);
      const preferredCallsPromise = preferredRevisionId
        ? Promise.all([
            ocr
              .getRevision(pageId, preferredRevisionId)
              .then((value) => ({ ok: true as const, value }))
              .catch((cause: unknown) => ({ ok: false as const, cause })),
            pages
              .getImage(pageId, preferredRevisionId)
              .then((value) => ({ ok: true as const, value }))
              .catch((cause: unknown) => ({ ok: false as const, cause })),
            ocr
              .getLatestWorkflow(pageId, preferredRevisionId)
              .catch(() => undefined),
          ])
        : null;

      const [bookResult, nextHistory] = await Promise.all([
        bookPromise,
        historyPromise,
      ]);
      if (!bookResult.ok) throw bookResult.cause;
      const nextBook = bookResult.value;
      const active = nextHistory[0];
      if (!active) {
        if (requestId === requestIdRef.current) setError("unavailable");
        return;
      }
      const preferredRevision = preferredRevisionId
        ? nextHistory.find(
            (item) => item.page_revision_id === preferredRevisionId,
          )
        : undefined;
      const selectedRevision = preferredRevision ?? active;

      let nextDetail: Awaited<ReturnType<typeof ocr.getRevision>>;
      let nextImage: Awaited<ReturnType<typeof pages.getImage>>;
      let nextWorkflow:
        Awaited<ReturnType<typeof ocr.getLatestWorkflow>> | undefined;

      if (preferredRevision && preferredCallsPromise) {
        const [detailRes, imageRes, workflowRes] = await preferredCallsPromise;
        if (!detailRes.ok) throw detailRes.cause;
        if (!imageRes.ok) throw imageRes.cause;
        nextDetail = detailRes.value;
        nextImage = imageRes.value;
        nextWorkflow = workflowRes;
      } else {
        [nextDetail, nextImage, nextWorkflow] = await Promise.all([
          ocr.getRevision(pageId, selectedRevision.page_revision_id),
          pages.getImage(pageId, selectedRevision.page_revision_id),
          ocr
            .getLatestWorkflow(pageId, selectedRevision.page_revision_id)
            .catch(() => undefined),
        ]);
      }
      if (!mountedRef.current || requestId !== requestIdRef.current) return;
      if (
        nextWorkflow &&
        (nextWorkflow.book_id !== bookId ||
          nextWorkflow.page_id !== pageId ||
          nextWorkflow.page_revision_id !== nextDetail.page_revision_id)
      )
        nextWorkflow = undefined;
      const preview = pageRow.processing.ocr_preview_metadata;
      const held =
        preview.ai_review_warning === true
          ? "warning"
          : preview.ai_review_missing === true ||
              preview.ai_review_conflict === true
            ? "missing"
            : null;
      setPageHold(
        held
          ? { revisionId: pageRow.processing.page_revision_id, kind: held }
          : null,
      );
      setBook(nextBook);
      setImage(nextImage);
      setHistory(nextHistory);
      applyDetail(nextDetail);
      if (nextWorkflow === undefined) setRecovery("refresh");
      setAiWorkflow(nextWorkflow ?? null);
      restoreWorkflowReview(nextWorkflow ?? null, nextDetail);
      if (preferredRevisionId && !preferredRevision) {
        setNotice(t("ocrReview.notices.reportRevisionFallback"));
      }
    } catch (cause) {
      if (!mountedRef.current || requestId !== requestIdRef.current) return;
      setError(
        isServiceError(cause) && cause.code === "RESOURCE_NOT_FOUND"
          ? "not-found"
          : isServiceError(cause) && [501, 503].includes(cause.status)
            ? "unavailable"
            : "safe",
      );
    }
  }, [
    applyDetail,
    bookId,
    books,
    ocr,
    pageId,
    pages,
    preferredRevisionId,
    revisions,
    restoreWorkflowReview,
    setNotice,
    t,
  ]);

  useEffect(() => {
    const timeout = globalThis.setTimeout(() => void load(), 0);
    return () => {
      globalThis.clearTimeout(timeout);
      requestIdRef.current += 1;
    };
  }, [load]);

  useEffect(() => {
    if (
      !candidateEditPending ||
      busy === "save" ||
      busy === "ai_correct" ||
      wordSyncError !== null ||
      !aiWorkflow ||
      !detail ||
      detail.page_revision_id !== aiWorkflow.page_revision_id ||
      !draftText.trim()
    ) {
      return;
    }
    const requestId = ++candidateSyncRequestRef.current;
    const requestedRevision = detail.page_revision_id;
    const timer = globalThis.setTimeout(() => {
      if (candidateSyncRequestRef.current !== requestId) return;
      const write = ocr.updateWorkflowCandidate(
        pageId,
        aiWorkflow.workflow_id,
        aiWorkflow.candidate_version,
        draftText,
      );
      pendingCandidateWrites.current.set(write, requestedRevision);
      void write
        .then((updated) => {
          if (
            !mountedRef.current ||
            candidateSyncRequestRef.current !== requestId ||
            detail?.page_revision_id !== requestedRevision
          ) {
            return;
          }
          setAiWorkflow(updated);
          setCandidateEditPending(false);
          if (
            updated.status !== aiWorkflow.status ||
            updated.candidate_version !== aiWorkflow.candidate_version
          ) {
            taskCenterRef.current?.markTaskAlertSeen(updated.workflow_id);
            taskCenterRef.current?.markTargetAlertsSeen({
              bookId,
              bookPageId: pageId,
            });
            emitStudioTasksChanged({ portal: "admin" });
          }
        })
        .catch(async (cause: unknown) => {
          if (
            !mountedRef.current ||
            candidateSyncRequestRef.current !== requestId ||
            detail?.page_revision_id !== requestedRevision
          ) {
            return;
          }
          setCandidateEditPending(false);
          try {
            const latest = await ocr.getLatestWorkflow(
              pageId,
              requestedRevision,
            );
            if (
              !mountedRef.current ||
              candidateSyncRequestRef.current !== requestId ||
              detail?.page_revision_id !== requestedRevision
            ) {
              return;
            }
            if (latest) setAiWorkflow(latest);
          } catch {
            if (
              !mountedRef.current ||
              candidateSyncRequestRef.current !== requestId ||
              detail?.page_revision_id !== requestedRevision
            ) {
              return;
            }
            setNotice(
              isServiceError(cause)
                ? t("ocrReview.notices.candidateSaveErrorWithMsg", {
                    message: cause.message,
                  })
                : t("ocrReview.notices.candidateSaveError"),
              "error",
            );
          }
        })
        .finally(() => pendingCandidateWrites.current.delete(write));
    }, 600);
    return () => {
      globalThis.clearTimeout(timer);
      candidateSyncRequestRef.current += 1;
    };
  }, [
    aiWorkflow,
    bookId,
    busy,
    candidateEditPending,
    detail,
    draftText,
    ocr,
    pageId,
    setNotice,
    t,
    wordSyncError,
  ]);

  const hasLocalEdits = Boolean(
    detail &&
    detail.verification_status === "NEEDS_REVIEW" &&
    draftDiffers(detail, draftText, words),
  );
  const workflowOutcome = aiWorkflow ? pageReviewOutcome(aiWorkflow) : null;
  const currentHold =
    pageHold?.revisionId === detail?.page_revision_id ? pageHold?.kind : null;
  // A cached VERIFIED revision cannot clear a live catalog hold. Check the
  // latest page summary again after the worker has committed the receipt.
  const confirmCurrentPublication = useCallback(
    async (revisionId: string, signal: AbortSignal) => {
      const rows = await withRequestDeadline(
        (bounded) => pages.list(bookId, bounded),
        signal,
        15000,
      );
      const row = rows.find(
        (item) => item.book_id === bookId && item.processing.page_id === pageId,
      )?.processing;
      if (
        !row ||
        row.page_revision_id !== revisionId ||
        row.lifecycle_status !== "ACTIVE"
      )
        return "changed";
      if (row.ocr_preview_metadata.ai_review_warning === true) return "warning";
      if (
        row.ocr_preview_metadata.ai_review_missing === true ||
        row.ocr_preview_metadata.ai_review_conflict === true ||
        row.current_verified_revision_id !== revisionId ||
        row.verification_status !== "VERIFIED"
      )
        return "missing";
      return "approved";
    },
    [bookId, pageId, pages],
  );
  const acceptApprovedPage = useCallback(
    (approved: AdminPageRevisionDetailDTO, checked: AdminAiWorkflowDTO) => {
      applyDetail(approved);
      setAiWorkflow(checked);
      setPageHold(null);
      invalidateApiReadCacheByPrefix([
        "/books/admin/catalog",
        "/books/admin/pages/",
        "/books/catalog",
      ]);
      // Do not depend on a second, possibly stale list response to unlock this view.
      setHistory(
        (items) =>
          items?.map((item) => ({
            ...item,
            is_current_verified:
              item.page_revision_id === approved.page_revision_id,
            ...(item.page_revision_id === approved.page_revision_id
              ? {
                  verification_status: "VERIFIED" as const,
                  verified_at: approved.verified_at,
                }
              : {}),
          })) ?? null,
      );
      setNotice(null);
      setActiveTab("draft");
      emitStudioTasksChanged({ portal: "admin" });
      const version = draftEditVersionRef.current;
      void revisions
        .list(pageId)
        .then((items) => {
          if (
            mountedRef.current &&
            draftEditVersionRef.current === version &&
            items.length &&
            (items[0].revision_no > approved.revision_no ||
              (items[0].page_revision_id === approved.page_revision_id &&
                items[0].is_current_verified))
          )
            setHistory(items);
        })
        .catch(() => {
          if (mountedRef.current && draftEditVersionRef.current === version)
            setNotice(
              t("ocrReview.notices.verifiedSavedHistoryError"),
              "error",
            );
        });
    },
    [applyDetail, pageId, revisions, setNotice, t],
  );

  // A review started in the book list or before a refresh may still be committing.
  // Observing it never starts a second AI job or replaces an admin's local edits.
  // Keep the card in progress while this lookup is running. Offer a manual
  // refresh only after it fails or the server confirms a different version.
  const awaitingReceipt =
    !!detail &&
    !!aiWorkflow &&
    workflowOutcome === "clean" &&
    !busy &&
    !hasLocalEdits &&
    !candidateEditPending &&
    aiWorkflow.book_id === bookId &&
    aiWorkflow.page_id === pageId &&
    aiWorkflow.page_revision_id === detail.page_revision_id &&
    detail.page_revision_id === history?.[0]?.page_revision_id &&
    !recovery &&
    !receiptMatchesWorkflow(detail, aiWorkflow) &&
    observedApproval !== aiWorkflow.updated_at + aiWorkflow.workflow_id;
  useEffect(() => {
    if (!awaitingReceipt) return;
    const controller = new AbortController();
    const version = draftEditVersionRef.current;
    void awaitPageApproval(ocr, aiWorkflow, controller.signal)
      .then(async (approved) => {
        const live = approved
          ? await confirmCurrentPublication(
              approved.page_revision_id,
              controller.signal,
            )
          : null;
        if (
          controller.signal.aborted ||
          !mountedRef.current ||
          version !== draftEditVersionRef.current
        )
          return;
        setObservedApproval(aiWorkflow.updated_at + aiWorkflow.workflow_id);
        if (approved && live === "approved") {
          acceptApprovedPage(approved, aiWorkflow);
        } else {
          if (live === "warning")
            setPageHold({
              revisionId: detail.page_revision_id,
              kind: "warning",
            });
          setRecovery(live === "changed" ? "stale" : "refresh");
        }
      })
      .catch(() => {
        if (
          !controller.signal.aborted &&
          mountedRef.current &&
          version === draftEditVersionRef.current
        )
          setRecovery("refresh");
      });
    return () => controller.abort();
  }, [
    detail,
    aiWorkflow,
    awaitingReceipt,
    ocr,
    acceptApprovedPage,
    confirmCurrentPublication,
  ]);

  const activeWorkflowId = aiWorkflow?.workflow_id ?? null;
  const activeWorkflowStatus = aiWorkflow?.status ?? null;
  const activeWorkflowRevisionId = aiWorkflow?.page_revision_id ?? null;

  useEffect(() => {
    if (
      recovery ||
      !activeWorkflowId ||
      !activeWorkflowRevisionId ||
      !activeWorkflowStatus ||
      !["QUEUED", "PROOFREADING", "CHILD_SAFETY_SCANNING"].includes(
        activeWorkflowStatus,
      )
    ) {
      return;
    }
    let disposed = false;
    let failures = 0;
    let polls = 0;
    const pollingController = new AbortController();
    function stopTracking(reason: "changed" | "refresh") {
      if (disposed) return;
      // Keep the interrupted workflow. Dropping it would reveal a previous
      // receipt for the same revision as if this review had succeeded.
      setRecovery(reason);
    }
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    const poll = async () => {
      if (disposed) return;
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        if (!disposed) timer = globalThis.setTimeout(() => void poll(), 1800);
        return;
      }
      try {
        if (++polls > 180) {
          stopTracking("refresh");
          return;
        }
        const latest = await withRequestDeadline(
          (signal) =>
            ocr.getLatestWorkflow(pageId, activeWorkflowRevisionId, signal),
          pollingController.signal,
          15000,
        );
        if (disposed) return;
        if (
          !latest ||
          latest.workflow_id !== activeWorkflowId ||
          latest.page_id !== pageId ||
          latest.book_id !== bookId ||
          latest.page_revision_id !== activeWorkflowRevisionId
        ) {
          stopTracking("changed");
          return;
        }
        failures = 0;
        if (!disposed) {
          setAiWorkflow(latest);
          if (
            !["QUEUED", "PROOFREADING", "CHILD_SAFETY_SCANNING"].includes(
              latest.status,
            )
          ) {
            if (
              typeof document === "undefined" ||
              document.visibilityState !== "hidden"
            ) {
              taskCenterRef.current?.markTaskAlertSeen(latest.workflow_id, {
                includeNextSync: true,
                optimisticTask: {
                  source: "admin_ai_workflow",
                  status: mapAdminWorkflowStatusToGlobalTaskStatus(
                    latest.status,
                  ),
                  updated_at: latest.updated_at,
                  completed_at: latest.ocr_approved_at,
                  attempt_count: latest.attempts,
                },
              });
              taskCenterRef.current?.markTargetAlertsSeen(
                { bookId, bookPageId: pageId },
                { includeNextSync: true },
              );
            }
            emitStudioTasksChanged({ portal: "admin" });
          }
        }
      } catch {
        if (++failures >= 3) {
          stopTracking("refresh");
          return;
        }
      }
      if (!disposed) timer = globalThis.setTimeout(() => void poll(), 1800);
    };
    timer = globalThis.setTimeout(() => void poll(), 1800);
    return () => {
      disposed = true;
      pollingController.abort();
      if (timer !== undefined) globalThis.clearTimeout(timer);
    };
  }, [
    activeWorkflowId,
    activeWorkflowRevisionId,
    activeWorkflowStatus,
    recovery,
    bookId,
    ocr,
    pageId,
  ]);

  useEffect(() => {
    if (!detail || words.length === 0) return;
    if (autoScrolledRevisionRef.current === detail.page_revision_id) return;

    const firstUncertain = words.find((word) => {
      const status = getWordReviewStatus(word, detail.verification_status);
      const paddleLineScore = getPaddleLineScoreForWord(
        detail.ocr_metadata,
        word,
      );
      return getWordReviewColorGroup(status, word, paddleLineScore) !== "green";
    });
    if (firstUncertain) {
      autoScrolledRevisionRef.current = detail.page_revision_id;
      const element =
        wordRefs.current.get(firstUncertain.word_index) ||
        document.getElementById(`ocr-word-${firstUncertain.word_index}`);
      if (typeof element?.scrollIntoView === "function") {
        element.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }
  }, [detail, words]);

  async function chooseRevision(revisionId: string) {
    const requestId = ++revisionChoiceRequestIdRef.current;
    try {
      const [selected, selectedImage, selectedWorkflow] = await Promise.all([
        ocr.getRevision(pageId, revisionId),
        pages.getImage(pageId, revisionId),
        ocr.getLatestWorkflow(pageId, revisionId).catch(() => undefined),
      ]);
      if (
        !mountedRef.current ||
        requestId !== revisionChoiceRequestIdRef.current
      )
        return;
      applyDetail(selected);
      const matchingWorkflow =
        selectedWorkflow?.book_id === bookId &&
        selectedWorkflow.page_id === pageId &&
        selectedWorkflow.page_revision_id === selected.page_revision_id
          ? selectedWorkflow
          : null;
      if (selectedWorkflow !== null && !matchingWorkflow)
        setRecovery("refresh");
      setAiWorkflow(matchingWorkflow);
      restoreWorkflowReview(matchingWorkflow, selected);
      setImage(selectedImage);
      setNotice(null);
      setActiveTab((current) => (current === "history" ? "draft" : current));
    } catch {
      if (
        !mountedRef.current ||
        requestId !== revisionChoiceRequestIdRef.current
      )
        return;
      setNotice(t("ocrReview.notices.loadRevisionError"), "error");
    }
  }

  const selectWordOnImage = useCallback(
    (index: number | null) => {
      setSelectedWord(index);
      if (index === null) return;

      const selected = words.find((word) => word.word_index === index);
      const selectedStatus = selected
        ? getWordReviewStatus(selected, detail?.verification_status)
        : "needs_review";
      const paddleLineScore =
        selected && detail
          ? getPaddleLineScoreForWord(detail.ocr_metadata, selected)
          : null;
      if (
        !matchesWordFilter(
          selectedStatus,
          wordFilter,
          selected,
          paddleLineScore,
        )
      ) {
        setWordFilter(
          matchesWordFilter(selectedStatus, "review", selected, paddleLineScore)
            ? "review"
            : "all",
        );
      }

      const element =
        wordRefs.current.get(index) ||
        document.getElementById(`ocr-word-${index}`);
      if (typeof element?.scrollIntoView === "function") {
        element.scrollIntoView({ behavior: "smooth", block: "center" });
      }

      const textarea = document.getElementById(
        "ocr-text",
      ) as HTMLTextAreaElement | null;
      if (textarea) {
        const range = getWordRangeInText(draftText, index);
        if (range) {
          textarea.focus();
          textarea.setSelectionRange(range[0], range[1]);
        }
      }
    },
    [detail, draftText, wordFilter, words],
  );

  function handleDraftTextChange(value: string, preserveProofread = false) {
    setCopyStatus(null);
    draftEditVersionRef.current += 1;
    setAiSuggestion(null);
    setAiAcceptedChanges(new Set());
    if (!preserveProofread) {
      setProofreadAudit(null);
    }
    setAiDiffPage(0);
    const normalizedText = value.normalize("NFC");
    setDraftText(normalizedText);
    setCandidateEditPending(true);
    const result = syncPageTextToWords(normalizedText, words);
    if (result.status === "synchronized") {
      setWords([...result.words]);
      setWordSyncError(null);
      return;
    }
    setWordSyncError(
      t("ocrReview.notices.syncTextBlockedCount", {
        actual: formatNumber(result.actualTokenCount),
        expected: formatNumber(result.expectedWordCount),
      }),
    );
  }

  function updateWord(index: number, patch: Partial<AdminRevisionWordDTO>) {
    draftEditVersionRef.current += 1;
    setAiSuggestion(null);
    setAiAcceptedChanges(new Set());
    setProofreadAudit(null);
    const nextWords = words.map((word) => {
      if (word.word_index !== index) return word;
      const nextText =
        patch.text !== undefined ? patch.text.normalize("NFC") : word.text;
      const tokenChanged = nextText !== word.text.normalize("NFC");
      return {
        ...word,
        ...patch,
        text: nextText,
        ocr_confidence: tokenChanged
          ? null
          : patch.ocr_confidence !== undefined
            ? patch.ocr_confidence
            : word.ocr_confidence,
        ocr_score_source: tokenChanged
          ? null
          : (patch.ocr_score_source ?? word.ocr_score_source),
        // Keep the original OCR candidates for audit. source_text makes it clear
        // that this evidence belongs to the engine output, not the edited token.
        ocr_evidence: word.ocr_evidence,
        ocr_review_status: tokenChanged
          ? ("needs_review" as const)
          : (word.ocr_review_status ?? "needs_review"),
        normalized_text:
          patch.text === undefined
            ? (patch.normalized_text ?? word.normalized_text)
            : normalizeVietnameseWord(patch.text),
      };
    });
    setWords(nextWords);
    const result = syncWordsToPageText(draftText, nextWords);
    if (result.status === "synchronized") {
      setDraftText(result.text.normalize("NFC"));
      setCandidateEditPending(true);
      setWordSyncError(null);
    } else {
      setWordSyncError(
        t("ocrReview.notices.syncWordsBlockedCount", {
          expected: formatNumber(result.expectedWordCount),
          actual: formatNumber(result.actualTokenCount),
        }),
      );
    }
  }

  function removeWord(wordIndex: number) {
    if (detail?.verification_status !== "NEEDS_REVIEW" || busy !== null) return;
    const result = removePageWord(draftText, words, wordIndex);
    if (result.status !== "synchronized") {
      setWordSyncError(t("ocrReview.notices.wordDeleteSyncError"));
      return;
    }
    draftEditVersionRef.current += 1;
    setAiSuggestion(null);
    setAiAcceptedChanges(new Set());
    setProofreadAudit(null);
    setWords([...result.words]);
    setDraftText(result.text);
    setCandidateEditPending(true);
    setSelectedWord(result.words[0]?.word_index ?? null);
    setWordSyncError(null);
  }

  function updateBbox(index: number, coordinate: number, value: number) {
    const target = words.find((word) => word.word_index === index);
    if (!target || target.bbox[coordinate] === value) return;
    draftEditVersionRef.current += 1;
    setAiSuggestion(null);
    setAiAcceptedChanges(new Set());
    setProofreadAudit(null);
    setWords((current) =>
      current.map((word) => {
        if (word.word_index !== index) return word;
        const next = [...word.bbox] as [number, number, number, number];
        next[coordinate] = value;
        return { ...word, bbox: next };
      }),
    );
  }

  function syncTextFromWords() {
    draftEditVersionRef.current += 1;
    setAiSuggestion(null);
    setAiAcceptedChanges(new Set());
    setProofreadAudit(null);
    const nextText = words
      .map((word) => word.text.trim())
      .filter(Boolean)
      .join(" ")
      .normalize("NFC");
    setDraftText(nextText);
    setCandidateEditPending(true);
    const result = syncPageTextToWords(nextText, words);
    if (result.status === "synchronized") {
      setWords([...result.words]);
      setWordSyncError(null);
    } else {
      setWordSyncError(t("ocrReview.notices.syncEmptyOrMultiWord"));
    }
  }

  function reconcileAllMatchedWords() {
    const result = syncPageTextToWords(draftText, words);
    if (result.status === "synchronized") {
      // A no-op sync must not discard a receipt already on its way.
      if (
        result.words.some(
          (word, i) => word.text !== words[i]?.text.normalize("NFC"),
        )
      ) {
        draftEditVersionRef.current += 1;
        setAiSuggestion(null);
        setAiAcceptedChanges(new Set());
        setProofreadAudit(null);
      }
      setWords([...result.words]);
      setWordSyncError(null);
      setNotice(t("ocrReview.notices.syncSuccess"));
    } else {
      setWordSyncError(t("ocrReview.notices.syncCountMismatch"));
    }
  }

  async function waitForCandidateWrites(revisionId: string) {
    candidateSyncRequestRef.current += 1;
    const pending = [...pendingCandidateWrites.current]
      .filter(([, revision]) => revision === revisionId)
      .map(([write]) => write);
    if (pending.length)
      await withRequestDeadline(
        () => Promise.allSettled(pending),
        undefined,
        15_000,
      );
  }

  async function refreshReviewResult() {
    if (
      !detail ||
      busy ||
      aiCorrectionAbortRef.current ||
      hasLocalEdits ||
      candidateEditPending ||
      queuedOcrJob ||
      history?.[0]?.page_revision_id !== detail.page_revision_id
    )
      return;
    if (recovery === "changed") {
      await load();
      return;
    }
    const id = detail.page_revision_id;
    const version = draftEditVersionRef.current;
    const request = ++revisionChoiceRequestIdRef.current;
    const controller = new AbortController();
    const isCurrent = () =>
      mountedRef.current &&
      !controller.signal.aborted &&
      version === draftEditVersionRef.current &&
      request === revisionChoiceRequestIdRef.current;
    aiCorrectionAbortRef.current = controller;
    setBusy("refresh");
    setNotice(null);
    try {
      // These are reads only. After an interrupted request the worker may
      // already be running, even when the browser never received its ID.
      const [latest, snapshot] = await withRequestDeadline(
        (signal) =>
          Promise.all([
            ocr.getLatestWorkflow(pageId, id, signal),
            ocr.getRevision(pageId, id, signal),
          ]),
        controller.signal,
        15000,
      );
      if (!isCurrent()) return;
      if (
        snapshot.page_id !== pageId ||
        snapshot.page_revision_id !== id ||
        snapshot.lifecycle_status !== "ACTIVE" ||
        (latest &&
          (latest.page_id !== pageId ||
            latest.book_id !== bookId ||
            latest.page_revision_id !== id))
      ) {
        setRecovery("changed");
        return;
      }
      if (
        snapshot.verification_status === "NEEDS_REVIEW" &&
        draftDiffers(detail, snapshot.draft_text ?? "", snapshot.words)
      ) {
        setRecovery("stale");
        return;
      }
      const live = await confirmCurrentPublication(id, controller.signal);
      if (!isCurrent()) return;
      if (live === "changed") {
        setRecovery("stale");
        return;
      }
      if (live === "warning") setPageHold({ revisionId: id, kind: "warning" });
      if (!latest) {
        // No active task was found. Only a new explicit action may retry it.
        setRecovery(aiWorkflow ? "changed" : "retry");
        return;
      }
      const outcome = pageReviewOutcome(latest);
      if (
        outcome === "clean" &&
        live === "approved" &&
        receiptMatchesWorkflow(snapshot, latest)
      ) {
        acceptApprovedPage(snapshot, latest);
        return;
      }
      setAiWorkflow(latest);
      if (outcome === "warning")
        setPageHold({ revisionId: id, kind: "warning" });
      if (outcome === "clean") {
        setObservedApproval(latest.updated_at + latest.workflow_id);
        setRecovery(
          live === "warning"
            ? "refresh"
            : snapshot.verification_status === "NEEDS_REVIEW" ||
                live === "missing"
              ? "retry"
              : "changed",
        );
      } else {
        setRecovery(null);
      }
    } catch {
      if (isCurrent()) setRecovery("refresh");
    } finally {
      if (aiCorrectionAbortRef.current === controller) {
        aiCorrectionAbortRef.current = null;
        if (mountedRef.current) setBusy(null);
      }
    }
  }

  const resumeReviewWhenOnline = useEffectEvent(() => {
    if (recovery === "refresh" && document.visibilityState !== "hidden") {
      void refreshReviewResult();
    }
  });

  useEffect(() => {
    if (recovery !== "refresh") return;
    let pending = false;
    const resume = () => {
      pending = document.visibilityState === "hidden";
      if (!pending) resumeReviewWhenOnline();
    };
    const onVisible = () => {
      if (pending && document.visibilityState !== "hidden") resume();
    };
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [recovery]);

  async function correctWithAi() {
    if (
      awaitingImageReview ||
      !draftText.trim() ||
      !words.length ||
      wordSyncError ||
      busy !== null ||
      aiCorrectionAbortRef.current ||
      queuedOcrJob ||
      workflowOutcome === "pending" ||
      detail?.lifecycle_status !== "ACTIVE" ||
      detail.page_id !== pageId ||
      history?.[0]?.page_revision_id !== detail.page_revision_id ||
      (detail.verification_status !== "NEEDS_REVIEW" &&
        !currentVerifiedNeedsReview)
    )
      return;
    const initialRevisionId = detail.page_revision_id;
    const requestedText = draftText;
    let requestedVersion = draftEditVersionRef.current;
    const requestedTokens = tokenizePageText(requestedText);
    const expectedTokenCount = requestedTokens.length;
    const controller = new AbortController();
    let submitted = false;
    aiCorrectionAbortRef.current = controller;
    setRecovery(null);
    setAiWorkflow(null);
    setCandidateEditPending(false);
    setBusy("ai_correct");
    setAiProgress(null);
    setAiSuggestion(null);
    setProofreadAudit(null);
    setAiAcceptedChanges(new Set());
    setAiDiffPage(0);
    setNotice(null);
    taskCenter?.markTargetAlertsSeen({ bookId, bookPageId: pageId });
    try {
      const isCurrent = () =>
        mountedRef.current &&
        !controller.signal.aborted &&
        draftEditVersionRef.current === requestedVersion;
      // A single corrected token can reuse its original position. Keep the
      // source evidence, discard confidence on the edit, then review the saved text.
      let inputWords = syncedDraftWords ?? words;
      // A reverted edit may already have sent a PATCH even when the text
      // currently displayed equals the last saved draft.
      const mustSave =
        detail.verification_status === "NEEDS_REVIEW" &&
        (syncedDraftWords !== null ||
          hasLocalEdits ||
          candidateEditPending ||
          [...pendingCandidateWrites.current.values()].includes(
            initialRevisionId,
          ));
      await waitForCandidateWrites(initialRevisionId);
      if (!isCurrent()) return;
      if (mustSave) {
        const saved = await ocr.saveDraft(
          pageId,
          initialRevisionId,
          requestedText,
          inputWords,
        );
        if (!isCurrent()) return;
        if (
          saved.page_id !== pageId ||
          saved.page_revision_id !== initialRevisionId ||
          saved.lifecycle_status !== "ACTIVE" ||
          saved.verification_status !== "NEEDS_REVIEW" ||
          saved.draft_text?.normalize("NFC").trim() !==
            requestedText.normalize("NFC").trim() ||
          saved.words.length !== inputWords.length ||
          saved.words.some(
            (word, index) =>
              word.word_index !== inputWords[index].word_index ||
              word.text.normalize("NFC") !==
                inputWords[index].text.normalize("NFC"),
          )
        ) {
          setNotice(t("ocrReview.quick.mismatch"), "error");
          return;
        }
        setDetail(saved);
        setDraftText(saved.draft_text ?? requestedText);
        inputWords = [...saved.words];
        setWords(inputWords);
      }
      submitted = true;
      const run = (revisionId: string, reviewWords: typeof inputWords) =>
        ocr.runCombinedWorkflow(
          pageId,
          revisionId,
          requestedText,
          reviewWords,
          (progress) => {
            if (mountedRef.current) setAiProgress(progress);
          },
          controller.signal,
        );
      const initialWorkflow = await run(initialRevisionId, inputWords);
      if (!isCurrent()) return;
      const needsCopy =
        currentHold !== "warning" &&
        !mustSave &&
        requestedText === detail.draft_text &&
        (await needsFreshReviewCopy(
          ocr,
          bookId,
          detail,
          initialWorkflow,
          controller.signal,
        ));
      if (!isCurrent()) return;
      const copy = needsCopy
        ? await revisions.createDraft(pageId, initialRevisionId)
        : null;
      if (copy) {
        if (!isCurrent()) return;
        if (
          !isExactReviewCopy(detail, copy) ||
          copy.ocr_metadata.source_revision_id !== initialRevisionId
        ) {
          setRecovery("changed");
          return;
        }
        applyDetail(copy);
        requestedVersion = draftEditVersionRef.current;
        setHistory(
          (items) =>
            items && [
              {
                page_revision_id: copy.page_revision_id,
                revision_no: copy.revision_no,
                created_at: copy.created_at,
                verification_status: copy.verification_status,
                is_current_verified: false,
              },
              ...items,
            ],
        );
        setAiProgress(null);
      }
      const requestedRevisionId = copy?.page_revision_id ?? initialRevisionId;
      const workflow = copy
        ? await run(requestedRevisionId, [...copy.words])
        : initialWorkflow;
      if (!isCurrent()) return;
      if (
        workflow.page_id !== pageId ||
        workflow.book_id !== bookId ||
        workflow.page_revision_id !== requestedRevisionId
      ) {
        setRecovery("changed");
        setNotice(t("ocrReview.quick.mismatch"), "error");
        return;
      }
      setAiWorkflow(workflow);
      if (
        typeof document === "undefined" ||
        document.visibilityState !== "hidden"
      ) {
        taskCenter?.markTaskAlertSeen(workflow.workflow_id, {
          includeNextSync: true,
          optimisticTask: {
            source: "admin_ai_workflow",
            status: mapAdminWorkflowStatusToGlobalTaskStatus(workflow.status),
            updated_at: workflow.updated_at,
            completed_at: workflow.ocr_approved_at,
            attempt_count: workflow.attempts,
          },
        });
        taskCenter?.markTargetAlertsSeen(
          { bookId, bookPageId: pageId },
          { includeNextSync: true },
        );
      }
      emitStudioTasksChanged({ portal: "admin" });
      const outcome = pageReviewOutcome(workflow);
      const repeat =
        aiWorkflow &&
        !mustSave &&
        hasReviewConflict(aiWorkflow) &&
        aiWorkflow.page_id === workflow.page_id &&
        aiWorkflow.page_revision_id === workflow.page_revision_id &&
        aiWorkflow.candidate_hash === workflow.candidate_hash &&
        aiWorkflow.source_image_sha256 === workflow.source_image_sha256 &&
        aiWorkflow.safety_metadata.page_review_reason ===
          workflow.safety_metadata.page_review_reason &&
        hasReviewConflict(workflow);
      setRepeatedReview(repeat ? workflow.workflow_id : null);
      // An older API can finish the text pass without ever reviewing the image.
      // Offer one full retry, then explain the missing check rather than looping.
      if (outcome === "attention" && workflow.image_review_required === false) {
        setUnsupportedWorkflow(workflow.workflow_id);
        return;
      }
      setCopyStatus(null);
      if (outcome === "clean") {
        setObservedApproval(workflow.updated_at + workflow.workflow_id);
        const approved = await awaitPageApproval(
          ocr,
          workflow,
          controller.signal,
        );
        if (!isCurrent()) return;
        const live = approved
          ? await confirmCurrentPublication(
              requestedRevisionId,
              controller.signal,
            )
          : null;
        if (!isCurrent()) return;
        if (approved && live === "approved") {
          acceptApprovedPage(approved, workflow);
        } else {
          if (live === "warning")
            setPageHold({ revisionId: requestedRevisionId, kind: "warning" });
          setRecovery(live === "changed" ? "stale" : "refresh");
        }
        return;
      }
      if (outcome === "warning") {
        setPageHold({ revisionId: requestedRevisionId, kind: "warning" });
        invalidateApiReadCacheByPrefix([
          "/books/admin/catalog",
          "/books/admin/pages/",
          "/books/catalog",
        ]);
        return;
      }
      if (
        outcome === "failed" ||
        outcome === "pending" ||
        (copy ?? detail).verification_status === "VERIFIED"
      )
        return;
      const correctedText = workflow.proofread_text?.normalize("NFC");
      if (!correctedText) {
        setNotice(t("ocrReview.notices.proofreadInvalid"), "error");
        return;
      }
      const result = syncPageTextToWords(correctedText, inputWords);
      if (
        result.status !== "synchronized" ||
        result.tokens.length !== expectedTokenCount ||
        result.tokens.length !== words.length
      ) {
        setNotice(t("ocrReview.notices.proofreadUnaligned"), "error");
        return;
      }
      const changes = result.tokens.flatMap((token, index) =>
        token === requestedTokens[index] ? [] : [{ index, token }],
      );
      if (changes.length === 0) {
        setProofreadAudit({
          mode: "AI_CHECKED",
          checked_text: requestedText,
          suggestions: [],
        });
        setNotice(
          workflow.safety_status === "FAILED"
            ? t("ocrReview.notices.proofreadNoneSafetyFailed")
            : workflow.image_review_required === false
              ? t("ocrReview.quick.textNotice")
              : t("ocrReview.notices.proofreadNoneSafetyOk"),
        );
        return;
      }
      setAiSuggestion(correctedText);
      setAiAcceptedChanges(new Set());
      setNotice(
        workflow.safety_status === "FAILED"
          ? t("ocrReview.notices.proofreadChangesSafetyFailed", {
              count: formatNumber(changes.length),
            })
          : t("ocrReview.notices.proofreadChangesSafetyOk", {
              count: formatNumber(changes.length),
            }),
      );
    } catch (cause) {
      if (
        !mountedRef.current ||
        draftEditVersionRef.current !== requestedVersion
      ) {
        return;
      }
      if (
        controller.signal.aborted ||
        cause instanceof AiCorrectionCancelledError
      ) {
        if (submitted) setRecovery("refresh");
        setNotice(t("ocrReview.notices.stoppedTracking"));
      } else if (
        submitted &&
        (!isServiceError(cause) || cause.retryable || cause.status >= 500)
      ) {
        setRecovery("refresh");
      } else {
        const safeMessage = isServiceError(cause)
          ? cause.message
          : cause instanceof Error
            ? cause.message
            : t("ocrReview.notices.aiErrorKeepCurrent");
        setNotice(
          safeMessage.startsWith("Không thể") ||
            safeMessage.startsWith("AI OCR")
            ? safeMessage
            : t("ocrReview.notices.aiErrorPrefix", { message: safeMessage }),
          "error",
        );
      }
    } finally {
      aiCorrectionAbortRef.current = null;
      if (mountedRef.current) {
        setBusy(null);
        setAiProgress(null);
      }
    }
  }

  function cancelAiCorrection() {
    aiCorrectionAbortRef.current?.abort();
  }

  async function decideSafety(confirmed: boolean) {
    if (!aiWorkflow?.candidate_hash || !aiWorkflow.hash_match || busy !== null)
      return;
    const reason = safetyDecisionReason.trim();
    const reasonRequired =
      Boolean(aiWorkflow.findings.length) ||
      aiWorkflow.suitability !== "SUITABLE";
    if (confirmed && reasonRequired && !reason) {
      setNotice(t("ocrReview.notices.safetyReasonRequired"), "error");
      return;
    }
    setBusy("workflow");
    setNotice(null);
    try {
      const updatedWorkflow = await ocr.decideWorkflowSafety(
        pageId,
        aiWorkflow.workflow_id,
        aiWorkflow.candidate_hash,
        confirmed,
        reason || undefined,
      );
      if (!mountedRef.current) return;
      setAiWorkflow(updatedWorkflow);
      taskCenter?.markTaskAlertSeen(updatedWorkflow.workflow_id, {
        includeNextSync: true,
        optimisticTask: {
          source: "admin_ai_workflow",
          status: mapAdminWorkflowStatusToGlobalTaskStatus(
            updatedWorkflow.status,
          ),
          updated_at: updatedWorkflow.updated_at,
          completed_at: updatedWorkflow.ocr_approved_at,
          attempt_count: updatedWorkflow.attempts,
        },
      });
      taskCenter?.markTargetAlertsSeen(
        { bookId, bookPageId: pageId },
        { includeNextSync: true },
      );
      emitStudioTasksChanged({ portal: "admin" });
    } catch (cause) {
      setNotice(
        isServiceError(cause)
          ? t("ocrReview.notices.safetyDecisionErrorWithMsg", {
              message: cause.message,
            })
          : t("ocrReview.notices.safetyDecisionError"),
        "error",
      );
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function decideImageSafety(
    status: "ADMIN_CONFIRMED_SAFE" | "ADMIN_FLAGGED_UNSAFE",
  ) {
    if (!aiWorkflow || busy !== null || !ocr.decideWorkflowImageSafety) return;
    const reason = imageSafetyReason.trim();
    if (status === "ADMIN_FLAGGED_UNSAFE" && !reason) {
      setNotice(t("ocrReview.notices.imageFlagReasonRequired"), "error");
      return;
    }
    setBusy("workflow");
    setNotice(null);
    try {
      const updatedWorkflow = await ocr.decideWorkflowImageSafety(
        pageId,
        aiWorkflow.workflow_id,
        status,
        aiWorkflow.source_image_sha256 ?? undefined,
        reason || undefined,
      );
      if (!mountedRef.current) return;
      if (status === "ADMIN_FLAGGED_UNSAFE") {
        setPageHold({
          revisionId: updatedWorkflow.page_revision_id,
          kind: "warning",
        });
        invalidateApiReadCacheByPrefix([
          "/books/admin/catalog",
          "/books/admin/pages/",
          "/books/catalog",
        ]);
      }
      setAiWorkflow(updatedWorkflow);
      taskCenter?.markTaskAlertSeen(updatedWorkflow.workflow_id, {
        includeNextSync: true,
        optimisticTask: {
          source: "admin_ai_workflow",
          status: mapAdminWorkflowStatusToGlobalTaskStatus(
            updatedWorkflow.status,
          ),
          updated_at: updatedWorkflow.updated_at,
          completed_at: updatedWorkflow.ocr_approved_at,
          attempt_count: updatedWorkflow.attempts,
        },
      });
      taskCenter?.markTargetAlertsSeen(
        { bookId, bookPageId: pageId },
        { includeNextSync: true },
      );
      emitStudioTasksChanged({ portal: "admin" });
      setNotice(
        status === "ADMIN_CONFIRMED_SAFE"
          ? t("ocrReview.notices.imageMarkedSafe")
          : t("ocrReview.notices.imageFlaggedUnsafe"),
      );
    } catch (cause) {
      setNotice(
        isServiceError(cause)
          ? t("ocrReview.notices.imageSafetyErrorWithMsg", {
              message: cause.message,
            })
          : t("ocrReview.notices.imageSafetyError"),
        "error",
      );
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function retryWorkflow() {
    if (!aiWorkflow || busy !== null) return;
    const retryingSafety =
      aiWorkflow.status !== "FAILED" &&
      aiWorkflow.proofread_text !== null &&
      (aiWorkflow.safety_status === "FAILED" ||
        aiWorkflow.safety_status === "STALE");
    if (aiWorkflow.status !== "FAILED" && !retryingSafety) return;
    setBusy("workflow");
    setNotice(null);
    try {
      setAiWorkflow(await ocr.retryWorkflow(pageId, aiWorkflow.workflow_id));
      taskCenter?.markTaskAlertSeen(aiWorkflow.workflow_id);
      taskCenter?.markTargetAlertsSeen({ bookId, bookPageId: pageId });
      emitStudioTasksChanged({ portal: "admin" });
      setNotice(
        retryingSafety || aiWorkflow.stage === "CHILD_SAFETY_SCANNING"
          ? t("ocrReview.notices.retrySafetyQueued")
          : t("ocrReview.notices.retryProofreadQueued"),
      );
    } catch (cause) {
      setNotice(
        isServiceError(cause)
          ? t("ocrReview.notices.retryWorkflowErrorWithMsg", {
              message: cause.message,
            })
          : t("ocrReview.notices.retryWorkflowError"),
        "error",
      );
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  function applySelectedAiChanges() {
    if (!aiSuggestion) return;
    const checkedText = draftText;
    const suggestions = aiChanges.map((change) => ({
      word_index: change.index,
      original: change.original,
      proposed: change.proposed,
      decision: aiAcceptedChanges.has(change.index)
        ? ("ACCEPTED" as const)
        : ("REJECTED" as const),
    }));
    const sourceRanges = [...draftText.matchAll(/\S+/gu)];
    const proposedTokens = tokenizePageText(aiSuggestion);
    let nextText = draftText;
    const selected = [...aiAcceptedChanges].sort((left, right) => right - left);
    for (const index of selected) {
      const source = sourceRanges[index];
      const proposed = proposedTokens[index];
      if (!source || typeof source.index !== "number" || !proposed) continue;
      nextText =
        nextText.slice(0, source.index) +
        proposed +
        nextText.slice(source.index + source[0].length);
    }
    if (aiAcceptedChanges.size > 0) handleDraftTextChange(nextText, true);
    else {
      setAiSuggestion(null);
      setAiAcceptedChanges(new Set());
    }
    setCandidateEditPending(true);
    setProofreadAudit({
      mode: "AI_CHECKED",
      checked_text: checkedText,
      suggestions,
    });
    setNotice(
      t("ocrReview.notices.aiConfirmedCount", {
        accepted: formatNumber(selected.length),
        rejected: formatNumber(suggestions.length - selected.length),
      }),
    );
  }

  async function resumePendingDraft(
    revisionHistory: readonly AdminRevisionSummaryUI[],
    expectedSourceRevisionId: string,
    requestedPageRequestId: number,
  ): Promise<boolean> {
    const pending = revisionHistory.find(
      (revision) => revision.verification_status === "NEEDS_REVIEW",
    );
    if (!pending) return false;

    const existingDraft = await ocr.getRevision(
      pageId,
      pending.page_revision_id,
    );
    if (
      !mountedRef.current ||
      requestedPageRequestId !== requestIdRef.current
    ) {
      return true;
    }

    if (
      existingDraft.ocr_metadata.source_revision_id !== expectedSourceRevisionId
    ) {
      setNotice(t("ocrReview.notices.draftConflictOther"), "error");
      return true;
    }

    applyDetail(existingDraft);
    setNotice(t("ocrReview.notices.draftReopened"));
    return true;
  }

  async function createEditDraft() {
    if (
      !detail ||
      detail.verification_status !== "VERIFIED" ||
      busy !== null ||
      !history?.some(
        (revision) =>
          revision.page_revision_id === detail.page_revision_id &&
          revision.is_current_verified,
      )
    ) {
      return;
    }
    const expectedSourceRevisionId = detail.page_revision_id;
    const requestedPageRequestId = requestIdRef.current;
    setBusy("edit");
    setNotice(null);
    try {
      if (
        history &&
        (await resumePendingDraft(
          history,
          expectedSourceRevisionId,
          requestedPageRequestId,
        ))
      ) {
        return;
      }

      const created = await revisions.createDraft(
        pageId,
        expectedSourceRevisionId,
      );
      if (
        !mountedRef.current ||
        requestedPageRequestId !== requestIdRef.current
      ) {
        return;
      }
      applyDetail(created);
      try {
        setHistory(await revisions.list(pageId));
      } catch {
        // The new revision remains usable if history refresh fails.
      }
      setNotice(t("ocrReview.notices.draftCreatedFromVerified"));
    } catch (cause) {
      if (isServiceError(cause) && cause.status === 409) {
        try {
          const latestHistory = await revisions.list(pageId);
          if (
            !mountedRef.current ||
            requestedPageRequestId !== requestIdRef.current
          ) {
            return;
          }
          setHistory(latestHistory);
          if (
            await resumePendingDraft(
              latestHistory,
              expectedSourceRevisionId,
              requestedPageRequestId,
            )
          ) {
            return;
          }
        } catch {
          // Keep the original conflict notice if the refresh also fails.
        }
      }
      setNotice(
        isServiceError(cause)
          ? t("ocrReview.notices.draftCreateErrorWithMsg", {
              message: cause.message,
            })
          : t("ocrReview.notices.draftCreateError"),
        "error",
      );
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }
  async function saveDraft() {
    if (
      !detail ||
      detail.verification_status !== "NEEDS_REVIEW" ||
      busy !== null ||
      wordSyncError !== null
    ) {
      return;
    }
    const requestedRevisionId = detail.page_revision_id;
    const requestedVersion = draftEditVersionRef.current;
    setBusy("save");
    setNotice(null);
    try {
      await waitForCandidateWrites(requestedRevisionId);
      if (
        !mountedRef.current ||
        requestedVersion !== draftEditVersionRef.current
      )
        return;
      const saved = await ocr.saveDraft(
        pageId,
        requestedRevisionId,
        draftText,
        words,
      );
      if (
        !mountedRef.current ||
        requestedVersion !== draftEditVersionRef.current ||
        detail?.page_revision_id !== requestedRevisionId
      ) {
        return;
      }
      const latestWorkflow = aiWorkflow
        ? await ocr
            .getLatestWorkflow(pageId, requestedRevisionId)
            .catch(() => null)
        : null;
      if (
        !mountedRef.current ||
        requestedVersion !== draftEditVersionRef.current
      )
        return;
      applyDetail(saved);
      setAiWorkflow(latestWorkflow);
      // Explicit Save must display its server-confirmed text, not an older
      // text-only AI candidate that is now stale or has not been rescanned.
      if (latestWorkflow?.candidate_text === saved.draft_text) {
        restoreWorkflowReview(latestWorkflow, saved);
      } else if (latestWorkflow?.proofread_text) {
        // If the superseded preview never reached the server, schedule only the
        // just-saved candidate once the explicit save is finished.
        setCandidateEditPending(true);
      }
      if (latestWorkflow) {
        taskCenter?.markTaskAlertSeen(latestWorkflow.workflow_id, {
          includeNextSync: true,
          optimisticTask: {
            source: "admin_ai_workflow",
            status: mapAdminWorkflowStatusToGlobalTaskStatus(
              latestWorkflow.status,
            ),
            updated_at: latestWorkflow.updated_at,
            completed_at: latestWorkflow.ocr_approved_at,
            attempt_count: latestWorkflow.attempts,
          },
        });
      }
      taskCenter?.markTargetAlertsSeen(
        { bookId, bookPageId: pageId },
        { includeNextSync: true },
      );
      emitStudioTasksChanged({ portal: "admin" });
      setNotice(t("ocrReview.notices.draftSaved"));
      try {
        setHistory(await revisions.list(pageId));
      } catch {
        setNotice(t("ocrReview.notices.draftSavedHistoryError"), "error");
      }
    } catch (cause) {
      if (
        !mountedRef.current ||
        requestedVersion !== draftEditVersionRef.current ||
        detail?.page_revision_id !== requestedRevisionId
      ) {
        return;
      }
      setNotice(
        isServiceError(cause)
          ? t("ocrReview.notices.draftSaveErrorWithMsg", {
              message: cause.message,
            })
          : t("ocrReview.notices.draftSaveError"),
        "error",
      );
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function verifyRevision() {
    if (
      awaitingImageReview ||
      !detail ||
      detail.verification_status !== "NEEDS_REVIEW" ||
      busy !== null
    ) {
      return;
    }
    if (aiSuggestion !== null) {
      setNotice(t("ocrReview.notices.confirmAiBeforeVerify"), "error");
      return;
    }
    let finalProofreadAudit = proofreadAudit;
    if (finalProofreadAudit === null && aiWorkflow?.proofread_text) {
      finalProofreadAudit = {
        mode: "ADMIN_EDITED",
        checked_text: draftText,
        suggestions: [],
      };
    }
    if (finalProofreadAudit === null || !aiWorkflow?.proofread_text) {
      await correctWithAi();
      return;
    }
    if (
      workflowFinalApprovalBlocked ||
      aiWorkflow.page_revision_id !== detail.page_revision_id
    ) {
      setNotice(t("ocrReview.draft.blockedIncompleteSafety"), "error");
      return;
    }
    if (candidateEditPending && aiWorkflow?.proofread_text) {
      setNotice(t("ocrReview.notices.waitCandidateHash"));
      return;
    }
    const requestedRevisionId = detail.page_revision_id;
    const requestedVersion = draftEditVersionRef.current;
    setBusy("verify");
    setNotice(null);
    try {
      const verifiedResult = await revisions.verify(pageId, {
        page_revision_id: requestedRevisionId,
        workflow_id: aiWorkflow?.proofread_text
          ? aiWorkflow.workflow_id
          : undefined,
        corrected_text: draftText,
        words,
        proofread_audit: finalProofreadAudit,
      });
      if (
        !mountedRef.current ||
        requestedVersion !== draftEditVersionRef.current ||
        detail?.page_revision_id !== requestedRevisionId
      ) {
        return;
      }
      applyDetail(verifiedResult);
      if (aiWorkflow) {
        taskCenter?.markTaskAlertSeen(aiWorkflow.workflow_id, {
          includeNextSync: true,
        });
      }
      taskCenter?.markTargetAlertsSeen(
        { bookId, bookPageId: pageId },
        { includeNextSync: true },
      );
      emitStudioTasksChanged({ portal: "admin" });
      setNotice(t("ocrReview.notices.verifiedSaved"));
      try {
        setHistory(await revisions.list(pageId));
      } catch {
        setNotice(t("ocrReview.notices.verifiedSavedHistoryError"), "error");
      }
    } catch (cause) {
      if (
        !mountedRef.current ||
        requestedVersion !== draftEditVersionRef.current ||
        detail?.page_revision_id !== requestedRevisionId
      ) {
        return;
      }
      setNotice(
        isServiceError(cause)
          ? t("ocrReview.notices.verifyErrorWithMsg", {
              message: cause.message,
            })
          : t("ocrReview.notices.verifyError"),
        "error",
      );
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  // Restore any active queued/running OCR job for this page across reloads.
  useEffect(() => {
    if (typeof pages.listOcrJobs !== "function") return;
    const controller = new AbortController();
    queueRestoreRef.current = controller;
    void pages
      .listOcrJobs(bookId, controller.signal)
      .then((jobs) => {
        if (controller.signal.aborted) return;
        const match =
          jobs.find(
            (job) =>
              job.page_id === pageId &&
              (job.book_id == null || job.book_id === bookId) &&
              isActiveAdminOcrJobStatus(job.status),
          ) ?? null;
        setQueuedOcrJob(match);
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
      queueRestoreRef.current = null;
    };
  }, [bookId, pageId, pages]);

  const queuedOcrJobId = queuedOcrJob?.id ?? null;

  // OCR can enqueue a review before the browser receives the new draft.
  // Keep the previous screen locked until the entire new revision is ready.
  const openProcessedRevision = useCallback(
    async (
      revisionId: string,
      isCancelled: () => boolean,
      result?: AdminPageRevisionDetailDTO,
    ) => {
      const [nextDetail, nextImage, nextHistory, workflow] = await Promise.all([
        result ?? ocr.getRevision(pageId, revisionId),
        pages.getImage(pageId, revisionId),
        revisions.list(pageId),
        ocr.getLatestWorkflow(pageId, revisionId).catch(() => undefined),
      ]);
      if (!mountedRef.current || isCancelled()) return false;
      if (
        nextDetail.page_id !== pageId ||
        nextDetail.page_revision_id !== revisionId ||
        nextDetail.lifecycle_status !== "ACTIVE" ||
        nextImage.page_id !== pageId ||
        (nextImage.page_revision_id &&
          nextImage.page_revision_id !== revisionId) ||
        (workflow &&
          (workflow.page_id !== pageId ||
            workflow.book_id !== bookId ||
            workflow.page_revision_id !== revisionId))
      ) {
        setQueuedOcrJob(null);
        setNotice(t("ocrReview.quick.mismatch"), "error");
        return false;
      }
      setImage(nextImage);
      setHistory(nextHistory);
      applyDetail(nextDetail);
      if (workflow === undefined) setRecovery("refresh");
      setAiWorkflow(workflow ?? null);
      restoreWorkflowReview(workflow ?? null, nextDetail);
      setActiveTab("draft");
      // Clearing this earlier cancels the polling effect while HTTP is in flight.
      setQueuedOcrJob(null);
      return true;
    },
    [
      applyDetail,
      bookId,
      ocr,
      pageId,
      pages,
      restoreWorkflowReview,
      revisions,
      setNotice,
      t,
    ],
  );

  const applyPolledQueuedJob = useCallback(
    async (
      nextJob: AdminOcrJobDTO,
      isCancelled: () => boolean,
    ): Promise<"done" | "pending"> => {
      if (isCancelled()) return "done";
      if (nextJob.status === "SUCCEEDED") {
        const nextRevisionId =
          nextJob.revision_id ?? (await pages.reload(pageId)).page_revision_id;
        if (
          isCancelled() ||
          !(await openProcessedRevision(nextRevisionId, isCancelled))
        )
          return "done";
        if (
          typeof document === "undefined" ||
          document.visibilityState !== "hidden"
        ) {
          taskCenterRef.current?.markTaskAlertSeen(nextJob.id, {
            includeNextSync: true,
          });
          taskCenterRef.current?.markTargetAlertsSeen(
            { bookId, bookPageId: pageId },
            { includeNextSync: true },
          );
        }
        emitStudioTasksChanged({ portal: "admin" });
        setNotice(
          nextJob.job_kind === "ADMIN_PAGE_REUPLOAD"
            ? t("ocrReview.notices.reuploadCreated")
            : t("ocrReview.notices.reprocessCreated"),
        );
        return "done";
      }
      if (nextJob.status === "DEAD_LETTER" || nextJob.status === "CANCELLED") {
        setQueuedOcrJob(null);
        if (
          mountedRef.current &&
          (typeof document === "undefined" ||
            document.visibilityState !== "hidden")
        ) {
          taskCenterRef.current?.markTaskAlertSeen(nextJob.id, {
            includeNextSync: true,
          });
          taskCenterRef.current?.markTargetAlertsSeen(
            { bookId, bookPageId: pageId },
            { includeNextSync: true },
          );
        }
        emitStudioTasksChanged({ portal: "admin" });
        if (nextJob.status === "CANCELLED") {
          setNotice(t("ocrReview.notices.queuedJobCancelled"));
        } else {
          setNotice(
            nextJob.error_message || t("ocrReview.notices.reprocessError"),
            "error",
          );
        }
        return "done";
      }
      setQueuedOcrJob(nextJob);
      return "pending";
    },
    [bookId, openProcessedRevision, pageId, pages, setNotice, t],
  );

  const { check: pollQueuedOcrJob, isCurrent: isCurrentQueuedJob } =
    useAdminOcrJobPolling({
      bookId,
      pageId,
      // Finish the initial page read before a restored job can replace it.
      job:
        !error &&
        book?.id === bookId &&
        image &&
        history &&
        detail?.page_id === pageId
          ? queuedOcrJob
          : null,
      apply: applyPolledQueuedJob,
    });

  const checkQueuedOcrJobNow = useCallback(async () => {
    if (!queuedOcrJobId || busyQueuedJobAction !== null) return;
    setBusyQueuedJobAction("check");
    try {
      const outcome = await pollQueuedOcrJob();
      if (outcome === "pending" && mountedRef.current) {
        setNotice(
          t(
            "ocrReview.notices.queuedJobStillPending",
            undefined,
            "Yêu cầu OCR vẫn đang ở trạng thái chờ xử lý.",
          ),
          "info",
        );
      }
    } catch (cause) {
      if (mountedRef.current) {
        setNotice(
          isServiceError(cause)
            ? cause.message
            : t("ocrReview.notices.reprocessError"),
          "error",
        );
      }
    } finally {
      if (mountedRef.current) setBusyQueuedJobAction(null);
    }
  }, [pollQueuedOcrJob, busyQueuedJobAction, queuedOcrJobId, setNotice, t]);

  const cancelQueuedOcrJob = useCallback(async () => {
    if (!queuedOcrJobId || busyQueuedJobAction !== null) return;
    setBusyQueuedJobAction("cancel");
    try {
      const result = await (typeof pages.cancelOcrJob === "function"
        ? pages.cancelOcrJob(queuedOcrJobId)
        : cancelAdminOcrJob(queuedOcrJobId));
      if (!isCurrentQueuedJob()) return;
      if (
        result.id !== queuedOcrJobId ||
        (result.page_id != null && result.page_id !== pageId) ||
        (result.book_id != null && result.book_id !== bookId)
      )
        throw new Error("Unexpected OCR cancellation identity");
      if (result.status === "SUCCEEDED") {
        await pollQueuedOcrJob(result);
        return;
      }
      if (result.status !== "CANCELLED")
        throw new Error("OCR job not cancelled");
      await applyPolledQueuedJob(result, () => !isCurrentQueuedJob());
    } catch {
      if (isCurrentQueuedJob()) {
        setNotice(
          t(
            "ocrReview.notices.queuedJobCancelError",
            undefined,
            "Không thể hủy yêu cầu chờ OCR lúc này. Vui lòng thử lại.",
          ),
          "error",
        );
      }
    } finally {
      if (mountedRef.current) setBusyQueuedJobAction(null);
    }
  }, [
    bookId,
    pageId,
    busyQueuedJobAction,
    applyPolledQueuedJob,
    isCurrentQueuedJob,
    pages,
    pollQueuedOcrJob,
    queuedOcrJobId,
    setNotice,
    t,
  ]);

  const ocrWorkerStatus = useOcrWorkerStatus({
    onRecovered: () => {
      if (queuedOcrJobId) {
        void checkQueuedOcrJobNow();
      }
    },
  });

  async function reprocess() {
    if (!detail || detail.lifecycle_status !== "ACTIVE" || busy !== null)
      return;
    // A late snapshot from before this submission must not erase its job.
    queueRestoreRef.current?.abort();
    const generation = ++revisionChoiceRequestIdRef.current;
    setBusy("reprocess");
    setNotice(null);
    try {
      const result = await revisions.reprocess(pageId, (status) => {
        if (status.page_id !== pageId) return;
      });
      if (
        !(await openProcessedRevision(
          result.page_revision_id,
          () => generation !== revisionChoiceRequestIdRef.current,
          result,
        ))
      )
        return;
      taskCenter?.markTargetAlertsSeen(
        { bookId, bookPageId: pageId },
        { includeNextSync: true },
      );
      emitStudioTasksChanged({ portal: "admin" });
      setActiveTab("draft");
      setNotice(t("ocrReview.notices.reprocessCreated"));
    } catch (cause) {
      if (
        !mountedRef.current ||
        generation !== revisionChoiceRequestIdRef.current
      )
        return;
      if (isAdminOcrJobQueuedSignal(cause)) {
        setQueuedOcrJob(cause.job);
        taskCenter?.markTargetAlertsSeen({ bookId, bookPageId: pageId });
        emitStudioTasksChanged({ portal: "admin" });
        setNotice(cause.message, "info");
        return;
      }
      setNotice(
        [
          t("ocrReview.notices.reprocessError"),
          isServiceError(cause) && cause.message,
        ]
          .filter(Boolean)
          .join(" "),
        "error",
      );
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function replaceImageAndReprocess() {
    if (
      !replacementFile ||
      !detail ||
      detail.lifecycle_status !== "ACTIVE" ||
      busy !== null
    )
      return;
    if (
      !["image/jpeg", "image/png", "image/webp"].includes(replacementFile.type)
    ) {
      setNotice(t("ocrReview.notices.invalidImageType"), "error");
      return;
    }
    if (replacementFile.size <= 0 || replacementFile.size > 12 * 1024 * 1024) {
      setNotice(t("ocrReview.notices.invalidImageSize"), "error");
      return;
    }
    queueRestoreRef.current?.abort();
    setBusy("reupload");
    const generation = ++revisionChoiceRequestIdRef.current;
    setNotice(null);
    try {
      const result = await pages.replaceImageAndReprocess(
        pageId,
        replacementFile,
      );
      if (result.page_id !== pageId || result.lifecycle_status !== "ACTIVE") {
        throw new Error("Unexpected page OCR response");
      }
      if (
        !(await openProcessedRevision(
          result.page_revision_id,
          () => generation !== revisionChoiceRequestIdRef.current,
          result,
        ))
      )
        return;
      taskCenter?.markTargetAlertsSeen(
        { bookId, bookPageId: pageId },
        { includeNextSync: true },
      );
      emitStudioTasksChanged({ portal: "admin" });
      setReplacementFile(null);
      const input = document.getElementById(
        "replacement-page-image",
      ) as HTMLInputElement | null;
      if (input) input.value = "";
      setActiveTab("draft");
      setNotice(t("ocrReview.notices.reuploadCreated"));
    } catch (cause) {
      if (
        !mountedRef.current ||
        generation !== revisionChoiceRequestIdRef.current
      )
        return;
      if (isAdminOcrJobQueuedSignal(cause)) {
        setQueuedOcrJob(cause.job);
        taskCenter?.markTargetAlertsSeen({ bookId, bookPageId: pageId });
        emitStudioTasksChanged({ portal: "admin" });
        setReplacementFile(null);
        const input = document.getElementById(
          "replacement-page-image",
        ) as HTMLInputElement | null;
        if (input) input.value = "";
        setNotice(cause.message, "info");
        return;
      }
      setNotice(
        isServiceError(cause)
          ? cause.message
          : t("ocrReview.notices.reuploadError"),
        "error",
      );
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  const verified = detail?.verification_status === "VERIFIED";
  const isCurrentVerifiedRevision =
    detail?.verification_status === "VERIFIED" &&
    history?.some(
      (revision) =>
        revision.page_revision_id === detail?.page_revision_id &&
        revision.is_current_verified,
    ) === true;
  // A legacy VERIFIED marker only confirms the text version. Missing positive
  // review metadata is sufficient to show a hold, but even a stored receipt
  // does not imply current catalog eligibility (the backend rechecks hashes,
  // workflow decisions, all pages, and book status).
  const hasStoredApprovedReview =
    !!detail &&
    !recovery &&
    (aiWorkflow
      ? workflowOutcome === "clean" &&
        receiptMatchesWorkflow(detail, aiWorkflow)
      : hasApprovedPageReceipt(detail));
  const currentVerifiedNeedsReview =
    isCurrentVerifiedRevision &&
    detail?.lifecycle_status === "ACTIVE" &&
    (!hasStoredApprovedReview ||
      Boolean(currentHold) ||
      workflowOutcome === "warning" ||
      workflowOutcome === "attention" ||
      workflowOutcome === "failed");
  const workflowHasHighRisk = Boolean(
    aiWorkflow &&
    (aiWorkflow.suitability === "NOT_RECOMMENDED" ||
      aiWorkflow.findings.some(
        (finding) => String(finding.severity ?? "").toUpperCase() === "HIGH",
      )),
  );
  const workflowCanAutoConfirmSafety = Boolean(
    aiWorkflow?.safety_status === "PROVISIONAL" &&
    aiWorkflow.suitability === "SUITABLE" &&
    aiWorkflow.findings.length === 0 &&
    aiWorkflow.safety_input_hash === aiWorkflow.candidate_hash,
  );
  const workflowSafetyConfirmed = Boolean(
    aiWorkflow?.safety_status === "CONFIRMED" ||
    aiWorkflow?.safety_status === "AUTO_CONFIRMED",
  );
  const workflowImageSafetyStatus =
    aiWorkflow?.image_safety_status ?? "UNASSESSED_NO_VISION_MODEL";
  const workflowImageFlaggedUnsafe =
    workflowImageSafetyStatus === "ADMIN_FLAGGED_UNSAFE";
  const pageCheckIncomplete = aiWorkflow?.page_review_complete !== true;
  const imageReviewRequired =
    aiWorkflow?.image_review_required ??
    detail?.ocr_metadata.image_review_required;
  const textOnlyReview = imageReviewRequired === false;
  const awaitingImageReview =
    textOnlyReview &&
    !!aiWorkflow &&
    unsupportedWorkflow === aiWorkflow.workflow_id &&
    workflowOutcome === "attention" &&
    !hasLocalEdits &&
    !candidateEditPending &&
    currentHold !== "warning";
  const advanced = advancedRequested && !awaitingImageReview;
  const showImageChecks = !textOnlyReview;
  const fullRecheck =
    !!aiWorkflow &&
    (textOnlyReview ||
      (imageReviewRequired == null &&
        repeatedReview !== aiWorkflow.workflow_id &&
        hasReviewConflict(aiWorkflow))) &&
    workflowOutcome === "attention" &&
    !workflowImageFlaggedUnsafe &&
    !hasLocalEdits &&
    !candidateEditPending;
  const reviewHint = t("ocrReview.quick.hint");
  const contentHoldHint = textOnlyReview
    ? t("contentQuality.reportIssueTypes.CHILD_SAFETY_CONCERN") +
      ". " +
      t("ocrReview.quick.checkHelp")
    : t("ocrReview.draft.reviewContent");
  function reviewHoldMessage() {
    const metadata = aiWorkflow?.safety_metadata;
    const reason =
      aiWorkflow?.status === "READY_FOR_ADMIN_REVIEW" &&
      aiWorkflow.hash_match &&
      aiWorkflow.candidate_hash &&
      !candidateEditPending &&
      metadata?.page_review_status === "REVIEW_REQUIRED" &&
      metadata.content_hash === aiWorkflow.candidate_hash
        ? metadata.page_review_reason
        : null;
    switch (reason) {
      case "CHECK_IMAGE":
      case "IMAGE_CHANGED":
      case "MISSING_SOURCE":
      case "CHECK_SOURCE":
      case "INVALID_IMAGE":
        return t("ocrReview.draft.reviewImage");
      case "CHECK_FRAMING":
        return showImageChecks
          ? t("ocrReview.draft.reviewFraming")
          : reviewHint;
      case "READERS_DISAGREE":
        return showImageChecks ? t("ocrReview.draft.reviewPhoto") : reviewHint;
      case "CONTENT_CONFLICT":
        return t("books.aiBatch.conflictHint");
      case "PRINT_DIFFERS":
      case "CHECK_DETAIL_TEXT":
        return showImageChecks ? t("ocrReview.draft.reviewPrint") : reviewHint;
      case "CHECK_SPELLING":
        return t("ocrReview.draft.reviewSpelling");
      case "CHECK_TEXT":
      case "CHECK_CONTENT":
        return contentHoldHint;
      default:
        return !showImageChecks
          ? reviewHint
          : t("ocrReview.draft.blockedUnassessedImage");
    }
  }
  const workflowFinalApprovalBlocked = Boolean(
    aiWorkflow?.proofread_text &&
    (!(workflowSafetyConfirmed || workflowCanAutoConfirmSafety) ||
      aiWorkflow.status !== "READY_FOR_ADMIN_REVIEW" ||
      aiWorkflow.stage !== "READY_FOR_ADMIN_REVIEW" ||
      aiWorkflow.error_code ||
      !aiWorkflow.hash_match ||
      aiWorkflow.candidate_text
        ?.replace(/\r\n?/gu, "\n")
        .trim()
        .normalize("NFC") !==
        draftText.replace(/\r\n?/gu, "\n").trim().normalize("NFC") ||
      aiWorkflow.all_chunks_completed !== true ||
      aiWorkflow.suitability !== "SUITABLE" ||
      aiWorkflow.findings.length ||
      aiWorkflow.uncertain_word_indices.length ||
      workflowImageFlaggedUnsafe ||
      pageCheckIncomplete),
  );

  const draftTokens = useMemo(() => tokenizePageText(draftText), [draftText]);

  const aiSuggestionTokens =
    aiSuggestion === null ? [] : tokenizePageText(aiSuggestion);
  const aiChanges: AiTokenChange[] = (() => {
    if (
      aiSuggestion === null ||
      aiSuggestionTokens.length !== draftTokens.length
    )
      return [];
    return draftTokens.flatMap((original, index) => {
      const proposed = aiSuggestionTokens[index];
      return proposed !== undefined && proposed !== original
        ? [{ index, original, proposed }]
        : [];
    });
  })();
  const aiDiffPageSize = 40;
  const aiDiffPageCount = Math.max(
    1,
    Math.ceil(aiChanges.length / aiDiffPageSize),
  );
  const visibleAiChanges = aiChanges.slice(
    aiDiffPage * aiDiffPageSize,
    (aiDiffPage + 1) * aiDiffPageSize,
  );

  const colorCounts = useMemo(() => {
    const counts: Record<WordReviewColorGroup, number> = {
      green: 0,
      yellow: 0,
      red: 0,
    };
    for (const word of words) {
      const status = getWordReviewStatus(word, detail?.verification_status);
      const paddleLineScore = detail
        ? getPaddleLineScoreForWord(detail.ocr_metadata, word)
        : null;
      counts[getWordReviewColorGroup(status, word, paddleLineScore)] += 1;
    }
    return counts;
  }, [detail, words]);

  const filteredWords = useMemo(
    () =>
      words.filter((word) => {
        const status = getWordReviewStatus(word, detail?.verification_status);
        const paddleLineScore = detail
          ? getPaddleLineScoreForWord(detail.ocr_metadata, word)
          : null;
        return matchesWordFilter(status, wordFilter, word, paddleLineScore);
      }),
    [detail, wordFilter, words],
  );

  useEffect(() => {
    if (selectedWord === null) return;
    const element = wordRefs.current.get(selectedWord);
    if (typeof element?.scrollIntoView === "function") {
      element.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [filteredWords, selectedWord]);

  const textAlignment = useMemo(() => {
    if (wordSyncError !== null || draftTokens.length !== words.length) {
      return { canCompare: false, matched: 0, different: 0 };
    }

    let matched = 0;
    for (const word of words) {
      const draftToken = draftTokens[word.word_index];
      if (
        draftToken !== undefined &&
        normalizeVietnameseWord(draftToken) ===
          normalizeVietnameseWord(word.text)
      ) {
        matched += 1;
      }
    }
    return { canCompare: true, matched, different: words.length - matched };
  }, [draftTokens, wordSyncError, words]);

  const wordsNeedingReview = useMemo(
    () =>
      words.filter((word) => {
        const status = getWordReviewStatus(word, detail?.verification_status);
        const paddleLineScore = detail
          ? getPaddleLineScoreForWord(detail.ocr_metadata, word)
          : null;
        return (
          getWordReviewColorGroup(status, word, paddleLineScore) !== "green"
        );
      }),
    [detail, words],
  );
  const nextWordToReview = useMemo(
    () =>
      wordsNeedingReview.find(
        (word) => word.word_index > (selectedWord ?? -1),
      ) ?? wordsNeedingReview[0],
    [selectedWord, wordsNeedingReview],
  );
  const nextReviewPosition = nextWordToReview
    ? wordsNeedingReview.findIndex(
        (word) => word.word_index === nextWordToReview.word_index,
      ) + 1
    : 0;

  if (error) {
    return (
      <EmptyState
        headingLevel={1}
        title={
          error === "not-found"
            ? t("ocrReview.errors.notFoundTitle")
            : error === "unavailable"
              ? t("ocrReview.errors.unavailableTitle")
              : t("ocrReview.errors.loadErrorTitle")
        }
        description={
          error === "not-found"
            ? t("ocrReview.errors.notFoundDesc")
            : error === "unavailable"
              ? t("ocrReview.errors.unavailableDesc")
              : t("ocrReview.errors.genericDesc")
        }
        action={
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={() => void load()} variant="secondary">
              {t("common.retry")}
            </Button>
            <Link
              className="inline-flex min-h-11 items-center rounded-md px-1 font-semibold text-primary underline"
              href={`/admin/books/${bookId}`}
            >
              {t("ocrReview.errors.backToBook")}
            </Link>
          </div>
        }
      />
    );
  }
  if (!book || !image || !history || !detail)
    return <AdminLoading label={t("ocrReview.loading")} />;

  if (recovery === "stale") {
    return (
      <EmptyState
        headingLevel={1}
        title={t("ocrReview.quick.failed")}
        description={t("ocrReview.quick.mismatch")}
        action={
          <Button onClick={() => void load()} disabled={busy !== null}>
            {t("ocrReview.quick.seeLatest")}
          </Button>
        }
      />
    );
  }

  const runtimeEvidence = safeOcrRuntimeProvenance(detail.ocr_metadata);
  const pagePath = `/admin/books/${encodeURIComponent(bookId)}/pages/${encodeURIComponent(pageId)}`;
  function viewHref(view: "review" | "words" | "history") {
    const params = new URLSearchParams(searchParams?.toString() ?? "");
    if (view === "review") params.delete("view");
    else params.set("view", view);
    const query = params.toString();
    return `${pagePath}${query ? `?${query}` : ""}`;
  }

  if (activeView === "words") {
    return (
      <AdminOcrWordReviewPanel
        backHref={viewHref("review")}
        bookTitle={book.title}
        busy={busy !== null}
        onAddWord={() => {
          if (detail.verification_status !== "NEEDS_REVIEW") return;
          const rawPlaceholder = t("ocrReview.newWordPlaceholder");
          const newWordText =
            tokenizePageText(rawPlaceholder)[0] ?? rawPlaceholder;
          const nextIndex =
            words.reduce(
              (maximum, word) => Math.max(maximum, word.word_index),
              -1,
            ) + 1;
          const nextWord: AdminRevisionWordDTO = {
            word_index: nextIndex,
            line_index: words.at(-1)?.line_index ?? 0,
            text: newWordText,
            normalized_text: normalizeVietnameseWord(newWordText),
            bbox: [0.1, 0.1, 0.1, 0.05],
            ocr_confidence: null,
            ocr_review_status: "needs_review",
          };
          const nextWords = [...words, nextWord];
          const nextText = `${draftText.trim()} ${newWordText}`
            .trim()
            .normalize("NFC");
          const synced = syncPageTextToWords(nextText, nextWords);
          if (synced.status === "synchronized") {
            setWords([...synced.words]);
            setWordSyncError(null);
          } else {
            setWords(nextWords);
            setWordSyncError(t("ocrReview.notices.wordAddSyncError"));
          }
          setDraftText(nextText);
          setCandidateEditPending(true);
          setSelectedWord(nextIndex);
          draftEditVersionRef.current += 1;
        }}
        onComplete={() => router.push(viewHref("review"))}
        onRemoveWord={removeWord}
        onSelectWord={setSelectedWord}
        onUpdateBbox={updateBbox}
        onUpdateWord={updateWord}
        pageNumber={image.page_number}
        revisionNo={detail.revision_no}
        selectedWord={selectedWord}
        status={detail.verification_status}
        wordSyncError={wordSyncError}
        words={words}
      />
    );
  }

  const resolvedBookTitle = book.title.trim() || t("books.detail.missingTitle");
  const workbenchTabs: ReadonlyArray<{
    readonly id: OcrWorkbenchTab;
    readonly label: string;
    readonly badge?: number | null;
    readonly badgeTone?: "warning" | "danger" | "neutral" | "info" | "success";
  }> = [
    {
      id: "draft",
      label: t("ocrReview.workbenchTabs.draft", undefined, "Văn bản & Duyệt"),
    },
    {
      id: "words",
      label: t("ocrReview.workbenchTabs.words", undefined, "Từ & BBox"),
      badge:
        wordsNeedingReview.length > 0
          ? wordsNeedingReview.length
          : words.length,
      badgeTone: wordsNeedingReview.length > 0 ? "warning" : "neutral",
    },
    {
      id: "safety",
      label: t("ocrReview.workbenchTabs.safety", undefined, "AI Safety"),
      badge: aiWorkflow ? aiWorkflow.findings.length : null,
      badgeTone: workflowHasHighRisk
        ? "danger"
        : aiWorkflow?.findings.length
          ? "warning"
          : aiWorkflow
            ? "success"
            : "neutral",
    },
    {
      id: "blocks",
      label: t(
        "ocrReview.workbenchTabs.smartBlocks",
        undefined,
        "Khối thông minh V2",
      ),
    },
    {
      id: "history",
      label: t(
        "ocrReview.workbenchTabs.history",
        undefined,
        "Lịch sử phiên bản",
      ),
      badge: history.length,
      badgeTone: "neutral",
    },
  ];

  const isLatest = history[0]?.page_revision_id === detail.page_revision_id;
  const checking =
    busy === "ai_correct" ||
    busy === "refresh" ||
    busy === "reprocess" ||
    awaitingReceipt ||
    (workflowOutcome === "pending" && !recovery) ||
    detail.verification_status === "PROCESSING" ||
    Boolean(queuedOcrJob);
  const pageApproved =
    verified &&
    isCurrentVerifiedRevision &&
    !currentVerifiedNeedsReview &&
    isLatest &&
    !checking;
  const reviewState = hasLocalEdits ? null : workflowOutcome;
  const refreshOnly =
    isLatest &&
    !hasLocalEdits &&
    !candidateEditPending &&
    (awaitingImageReview ||
      recovery === "refresh" ||
      recovery === "changed" ||
      (reviewState === "clean" && !pageApproved && recovery !== "retry"));
  // An earlier warning still blocks publication. After an edit, guide the
  // admin through the new check instead of repeatedly opening the old alert.
  const earlierWarning =
    currentHold === "warning" &&
    !verified &&
    !workflowImageFlaggedUnsafe &&
    reviewState !== "warning" &&
    (hasLocalEdits || (!!aiWorkflow && recovery !== "refresh"));
  const showWarning =
    (currentHold === "warning" && !earlierWarning) ||
    reviewState === "warning" ||
    workflowImageFlaggedUnsafe;
  const showConflict =
    !!aiWorkflow && !hasLocalEdits && hasReviewConflict(aiWorkflow);
  const showIssue = showWarning || showConflict;
  const previousTextChecks =
    !showWarning &&
    !checking &&
    !hasLocalEdits &&
    !!aiWorkflow &&
    hasPreviousTextChecks(detail, aiWorkflow);
  const waitingForAi =
    busy === "ai_correct"
      ? aiProgress?.status === "QUEUED"
      : !busy &&
        !recovery &&
        !awaitingReceipt &&
        aiWorkflow?.status === "QUEUED";
  const quickTitle = !isLatest
    ? t("ocrReview.quick.oldVersion")
    : checking
      ? t(
          waitingForAi
            ? "ocrReview.draft.statusQueued"
            : "ocrReview.quick.running",
        )
      : showWarning
        ? t("ocrReview.quick.warning")
        : pageApproved
          ? t("ocrReview.quick.approved")
          : refreshOnly && (currentHold !== "missing" || awaitingImageReview)
            ? t(
                awaitingImageReview && recovery !== "changed"
                  ? "ocrReview.quick.failed"
                  : "ocrReview.quick.pending",
              )
            : (recovery === "retry" && !hasLocalEdits) ||
                reviewState === "failed" ||
                (reviewState === "attention" && !showConflict)
              ? t("ocrReview.quick.failed")
              : showConflict
                ? t("ocrReview.quick.hold")
                : reviewState === "clean"
                  ? t("ocrReview.quick.pending")
                  : currentVerifiedNeedsReview
                    ? t("books.detail.aiPending")
                    : t("ocrReview.quick.ready");
  const quickHint = checking
    ? waitingForAi
      ? t("books.aiBatch.queuedHint")
      : busy === "refresh" || aiProgress?.status === "READY_FOR_ADMIN_REVIEW"
        ? t("ocrReview.quick.checking")
        : !showImageChecks
          ? t("ocrReview.quick.checking")
          : t("ocrReview.quick.progress")
    : refreshOnly && !showWarning
      ? t(
          recovery === "changed"
            ? "ocrReview.quick.mismatch"
            : awaitingImageReview
              ? "ocrReview.quick.awaitTextServerHint"
              : "ocrReview.quick.refreshHelp",
        )
      : pageApproved
        ? t("ocrReview.quick.complete")
        : showWarning
          ? (workflowImageFlaggedUnsafe
              ? t("ocrReview.draft.blockedUnsafeImage") + " "
              : workflowOutcome === "warning" &&
                  (aiWorkflow?.safety_metadata.page_review_reason ===
                    "CHECK_IMAGE" ||
                    aiWorkflow?.safety_metadata.page_review_reason ===
                      "CHECK_CONTENT")
                ? reviewHoldMessage() + " "
                : "") + t("ocrReview.quick.blocked")
          : wordSyncError
            ? t("books.aiBatch.errors.wordMismatch")
            : hasLocalEdits
              ? t("ocrReview.quick.edited")
              : !verified && (!draftText.trim() || words.length === 0)
                ? t("books.aiBatch.errors.noDraft")
                : !verified &&
                    (!textAlignment.canCompare || textAlignment.different > 0)
                  ? t("books.aiBatch.errors.wordMismatch")
                  : reviewState === "failed" ||
                      reviewState === "clean" ||
                      (reviewState === "attention" && !showConflict)
                    ? previousTextChecks
                      ? t("ocrReview.quick.oldTextReview")
                      : aiWorkflow
                        ? incompleteReviewHint(aiWorkflow, t)
                        : t("ocrReview.quick.waiting")
                    : reviewState === "attention"
                      ? aiWorkflow?.uncertain_word_indices.length
                        ? t("books.aiBatch.errors.uncertain")
                        : reviewHoldMessage()
                      : currentVerifiedNeedsReview
                        ? textOnlyReview
                          ? reviewHint
                          : t("ocrReview.draft.blockedUnassessedImage")
                        : reviewHint;
  const reason =
    !hasLocalEdits &&
    aiWorkflow &&
    (reviewState === "warning" ||
      (!checking && hasCurrentReviewInput(aiWorkflow))) &&
    aiWorkflow.safety_metadata.page_review_status === "REVIEW_REQUIRED"
      ? aiWorkflow.safety_metadata.page_review_reason
      : null;
  const printConflict =
    !fullRecheck &&
    showImageChecks &&
    showConflict &&
    (reason === "READERS_DISAGREE" ||
      reason === "PRINT_DIFFERS" ||
      reason === "CHECK_DETAIL_TEXT");
  const sameResult =
    !fullRecheck &&
    !!aiWorkflow &&
    !showWarning &&
    printConflict &&
    (repeatedReview === aiWorkflow.workflow_id ||
      aiWorkflow.safety_metadata.readers_rechecked === true);
  const sourceKey =
    pageId + ":" + (aiWorkflow?.source_image_sha256 ?? detail.page_revision_id);
  const offerReread =
    sameResult &&
    !earlierWarning &&
    rereadSource !== sourceKey &&
    !candidateEditPending &&
    !workflowImageFlaggedUnsafe &&
    aiWorkflow.suitability === "SUITABLE" &&
    aiWorkflow.findings.length === 0 &&
    aiWorkflow.uncertain_word_indices.length === 0 &&
    !aiWorkflow.safety_history.some(
      (scan) =>
        (scan.suitability != null && scan.suitability !== "SUITABLE") ||
        (Array.isArray(scan.findings) && scan.findings.length > 0),
    );
  const syncedDraftWords =
    !advanced &&
    detail.verification_status === "NEEDS_REVIEW" &&
    !showWarning &&
    !hasLocalEdits &&
    textAlignment.canCompare &&
    textAlignment.different === 1 &&
    words.every((word, index) => word.word_index === index)
      ? [...syncPageTextToWords(draftText, words).words]
      : null;
  const misaligned =
    !verified &&
    !syncedDraftWords &&
    (!!wordSyncError ||
      !words.length ||
      !textAlignment.canCompare ||
      textAlignment.different > 0);
  const sourceUnavailable =
    reason === "MISSING_SOURCE" ||
    reason === "INVALID_IMAGE" ||
    reason === "IMAGE_CHANGED";
  const imageProblem =
    workflowImageFlaggedUnsafe ||
    reason === "CHECK_IMAGE" ||
    sourceUnavailable ||
    (reason === "CHECK_SOURCE" && !aiWorkflow?.uncertain_word_indices.length) ||
    (showImageChecks && reason === "CHECK_FRAMING");
  const uncertainWords =
    !checking && showConflict && !showWarning && aiWorkflow
      ? aiWorkflow.uncertain_word_indices
          .map((index) => draftTokens[index])
          .filter(Boolean)
          .slice(0, 5)
      : [];
  const bookHref = `/admin/books/${encodeURIComponent(bookId)}`;
  const expiredReview =
    !showWarning &&
    !hasLocalEdits &&
    !checking &&
    verified &&
    aiWorkflow?.safety_status === "STALE" &&
    reviewState === "attention";
  const supportInfo = [
    "ViRead / " +
      String(expiredReview ? "STALE" : (reason ?? "REVIEW_INCOMPLETE")),
    "Book " + bookId,
    "Page " + pageId,
    "Revision " + detail.page_revision_id,
    "Workflow " + (aiWorkflow?.workflow_id ?? "-"),
  ].join("\n");
  function openTools(tab: OcrWorkbenchTab) {
    setAdvanced(true);
    setActiveTab(tab);
    requestAnimationFrame(() =>
      document.getElementById(`ocr-workbench-tab-${tab}`)?.focus(),
    );
  }
  const toolsToggle = awaitingImageReview ? null : (
    <button
      type="button"
      data-testid="review-advanced-toggle"
      aria-expanded={advanced}
      className="inline-flex min-h-10 items-center gap-2 rounded-lg px-2 text-sm font-bold text-primary hover:bg-surface-subtle focus-visible:outline-2"
      onClick={() => {
        if (!advanced) return openTools("draft");
        setActiveTab("draft");
        setAdvanced(false);
      }}
    >
      <SlidersHorizontal className="size-4" aria-hidden="true" />
      {t(
        advanced ? "ocrReview.quick.closeAdvanced" : "ocrReview.quick.advanced",
      )}
    </button>
  );
  const aiWorkflowCard =
    advanced && aiWorkflow ? (
      <section
        className="rounded-xl border border-border bg-white p-4 shadow-2xs sm:p-5"
        data-testid="admin-ai-workflow"
      >
        <div className="flex flex-wrap items-start justify-between gap-2.5">
          <div>
            <h2 className="text-base font-extrabold text-ink">
              {t("ocrReview.safetyPanel.heading")}
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              {!showImageChecks
                ? reviewHint
                : t("ocrReview.safetyPanel.subtitle")}
            </p>
          </div>
          <AdminBadge
            dot
            tone={
              aiWorkflow.status === "FAILED"
                ? "danger"
                : aiWorkflow.status === "READY_FOR_ADMIN_REVIEW"
                  ? "success"
                  : "info"
            }
          >
            {aiWorkflow.status === "READY_FOR_ADMIN_REVIEW"
              ? t("ocrReview.safetyPanel.readyForReview")
              : aiWorkflow.status === "FAILED"
                ? t("ocrReview.draft.statusFailed")
                : aiWorkflow.stage === "PROOFREADING"
                  ? t("ocrReview.safetyPanel.proofreadingRunning")
                  : aiWorkflow.stage === "CHILD_SAFETY_SCANNING"
                    ? t("ocrReview.safetyPanel.safetyRunning")
                    : t("ocrReview.safetyPanel.pendingStatus")}
          </AdminBadge>
        </div>

        <div className="mt-3.5 grid gap-2.5 sm:grid-cols-2">
          <div className="min-w-0 rounded-lg border border-border bg-surface-subtle/60 p-2.5">
            <p className="text-[11px] font-semibold text-muted">
              {t("ocrReview.safetyPanel.overallSuitabilityLabel")}
            </p>
            <p className="mt-0.5 break-words text-sm font-extrabold text-ink">
              {aiWorkflow.suitability
                ? formatWorkflowSuitability(aiWorkflow.suitability)
                : t("ocrReview.safetyPanel.noResultBadge")}
            </p>
          </div>
          <div className="min-w-0 rounded-lg border border-border bg-surface-subtle/60 p-2.5">
            <p className="text-[11px] font-semibold text-muted">
              {t("ocrReview.safetyPanel.textSafetyHeading")}
            </p>
            <p className="mt-0.5 break-words text-sm font-extrabold text-ink">
              {formatSafetyStatusLabel(
                aiWorkflow.text_safety_status ?? aiWorkflow.safety_status,
              )}
            </p>
          </div>
          <div className="min-w-0 rounded-lg border border-border bg-surface-subtle/60 p-2.5 sm:col-span-2">
            <p className="text-[11px] font-semibold text-muted">
              {t("ocrReview.safetyPanel.imageSafetyHeading")}
            </p>
            <p
              className="mt-0.5 break-words text-sm font-extrabold text-ink"
              data-testid="image-safety-status"
            >
              {workflowImageFlaggedUnsafe
                ? t("ocrReview.safetyPanel.imageUnsafeLabel")
                : textOnlyReview
                  ? t("ocrReview.quick.textNotice")
                  : pageCheckIncomplete ||
                      aiWorkflow.safety_metadata.image_safety_status !==
                        "AI_CONFIRMED_SAFE"
                    ? t("ocrReview.safetyPanel.imageUnassessedLabel")
                    : t("ocrReview.safetyPanel.imageSafeLabel")}
            </p>
          </div>
          <div className="min-w-0 rounded-lg border border-border bg-surface-subtle/60 p-2.5">
            <p className="text-[11px] font-semibold text-muted">
              {t("ocrReview.safetyPanel.candidateVersionLabel")}
            </p>
            <p className="mt-0.5 break-words text-sm font-extrabold text-ink tabular-nums">
              {formatNumber(aiWorkflow.candidate_version)}
            </p>
          </div>
          <div className="min-w-0 rounded-lg border border-border bg-surface-subtle/60 p-2.5">
            <p className="text-[11px] font-semibold text-muted">
              {t("ocrReview.safetyPanel.safetyHashMatchLabel")}
            </p>
            <p className="mt-0.5 break-words text-sm font-extrabold text-ink">
              {candidateEditPending
                ? t("ocrReview.safetyPanel.savingCandidateLabel")
                : aiWorkflow.hash_match
                  ? t("ocrReview.safetyPanel.hashMatchLabel")
                  : t("ocrReview.safetyPanel.hashMismatchLabel")}
            </p>
          </div>
        </div>

        <div
          className="mt-3.5 rounded-lg border border-border bg-surface-subtle/50 p-3"
          data-testid="image-safety-review-panel"
        >
          <p className="text-xs font-extrabold text-ink">
            {t("ocrReview.safetyPanel.manualImageHeading")}
          </p>
          <p className="mt-0.5 text-xs text-muted">
            {textOnlyReview
              ? t("ocrReview.quick.textNotice")
              : t("ocrReview.safetyPanel.manualImageDesc")}
          </p>
          <div className="mt-2.5 flex flex-col gap-2.5">
            <label className="block w-full text-xs font-bold text-ink">
              {t("ocrReview.safetyPanel.imageNoteLabel")}
              <input
                className="mt-1 h-10 w-full rounded-control border border-border bg-white px-3 text-sm font-normal focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-primary"
                maxLength={500}
                onChange={(event) => setImageSafetyReason(event.target.value)}
                placeholder={t("ocrReview.safetyPanel.imageNotePlaceholder")}
                type="text"
                value={imageSafetyReason}
              />
            </label>
            <div className="flex flex-wrap gap-2">
              {!verified && showImageChecks ? (
                <Button
                  disabled={
                    busy !== null ||
                    candidateEditPending ||
                    pageCheckIncomplete ||
                    workflowImageFlaggedUnsafe
                  }
                  isLoading={busy === "workflow"}
                  onClick={() => void decideImageSafety("ADMIN_CONFIRMED_SAFE")}
                  size="admin"
                  type="button"
                  variant="secondary"
                >
                  <CheckCircle2
                    aria-hidden="true"
                    className="size-3.5 shrink-0"
                  />
                  {t("ocrReview.safetyPanel.confirmImageSafeBtn")}
                </Button>
              ) : null}
              <Button
                disabled={busy !== null || !imageSafetyReason.trim()}
                isLoading={busy === "workflow"}
                onClick={() => void decideImageSafety("ADMIN_FLAGGED_UNSAFE")}
                size="admin"
                type="button"
                variant="destructive-outline"
              >
                {t("ocrReview.safetyPanel.flagImageUnsafeBtn")}
              </Button>
            </div>
          </div>
        </div>

        {aiWorkflow.uncertain_word_indices.length > 0 ? (
          <p className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
            {t("ocrReview.safetyPanel.uncertainWordsNote", {
              count: formatNumber(aiWorkflow.uncertain_word_indices.length),
              indices: aiWorkflow.uncertain_word_indices
                .map((index) => index + 1)
                .join(", "),
            })}
          </p>
        ) : null}

        {aiWorkflow.status === "FAILED" || aiWorkflow.safety_status === "FAILED"
          ? (() => {
              const safetyFailure =
                aiWorkflow.stage === "CHILD_SAFETY_SCANNING" ||
                (aiWorkflow.proofread_text !== null &&
                  aiWorkflow.safety_status === "FAILED");
              const failedStageEvent = [...aiWorkflow.review_history]
                .reverse()
                .find(
                  (event) =>
                    event.event === "WORKFLOW_STAGE_FAILED" &&
                    event.stage ===
                      (safetyFailure
                        ? "CHILD_SAFETY_SCANNING"
                        : "PROOFREADING"),
                );
              const recordedFailureCode = failedStageEvent?.error_code;
              const failureCode =
                aiWorkflow.error_code ??
                (typeof recordedFailureCode === "string"
                  ? recordedFailureCode
                  : null);
              const failureMessage =
                failureCode === "INVALID_EVIDENCE"
                  ? t("ocrReview.safetyPanel.stageFailures.evidenceMismatch")
                  : failureCode === "INVALID_JSON"
                    ? t("ocrReview.safetyPanel.stageFailures.invalidJson")
                    : failureCode === "MISSING_REQUIRED_FIELDS"
                      ? t("ocrReview.safetyPanel.stageFailures.missingFields")
                      : failureCode === "INVALID_OUTPUT_SCHEMA"
                        ? t(
                            "ocrReview.safetyPanel.stageFailures.schemaMismatch",
                          )
                        : failureCode === "PROVIDER_TIMEOUT"
                          ? t("ocrReview.safetyPanel.stageFailures.timeout")
                          : failureCode === "PROVIDER_UNAVAILABLE"
                            ? t(
                                "ocrReview.safetyPanel.stageFailures.unavailable",
                              )
                            : safetyFailure
                              ? t(
                                  "ocrReview.safetyPanel.stageFailures.safetyIncomplete",
                                )
                              : t(
                                  "ocrReview.safetyPanel.stageFailures.proofreadIncomplete",
                                );
              return (
                <div
                  className="mt-3 rounded-lg border border-amber-400 bg-amber-50 p-3 text-xs text-amber-950"
                  role="alert"
                >
                  <p className="font-bold">
                    {safetyFailure
                      ? t("ocrReview.safetyPanel.stageFailures.safetyTitle")
                      : t("ocrReview.safetyPanel.stageFailures.proofreadTitle")}
                  </p>
                  <p className="mt-1">{failureMessage}</p>
                  <p className="mt-1">
                    {t("ocrReview.safetyPanel.attemptSuffix", {
                      attempts: formatNumber(aiWorkflow.attempts),
                    }).replace(/^ · /, "")}
                    {` · ${formatDateTime(aiWorkflow.updated_at)}`}
                  </p>
                  <p className="mt-1">
                    {safetyFailure
                      ? t("ocrReview.safetyPanel.retrySafetyHint")
                      : t("ocrReview.safetyPanel.retryProofreadHint")}
                  </p>
                </div>
              );
            })()
          : null}

        {aiWorkflow.status === "READY_FOR_ADMIN_REVIEW" &&
        aiWorkflow.safety_status === "STALE" ? (
          <p
            className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950"
            role="status"
          >
            {t("ocrReview.safetyPanel.candidateChangedWarning")}
          </p>
        ) : null}

        <div className="mt-3 flex flex-wrap gap-2">
          {aiWorkflow.status === "FAILED" ||
          (aiWorkflow.proofread_text !== null &&
            (aiWorkflow.safety_status === "FAILED" ||
              aiWorkflow.safety_status === "STALE") &&
            !["QUEUED", "PROOFREADING", "CHILD_SAFETY_SCANNING"].includes(
              aiWorkflow.status,
            )) ? (
            <Button
              disabled={busy !== null}
              isLoading={busy === "workflow"}
              onClick={() => void retryWorkflow()}
              size="admin"
              type="button"
              variant="secondary"
            >
              <RefreshCw aria-hidden="true" className="size-3.5 shrink-0" />
              {aiWorkflow.status === "FAILED" &&
              aiWorkflow.stage === "PROOFREADING"
                ? t("ocrReview.safetyPanel.retryProofreadBtn")
                : t("ocrReview.safetyPanel.retrySafetyBtn")}
            </Button>
          ) : null}
          {aiWorkflow.safety_status === "PROVISIONAL" &&
          aiWorkflow.hash_match &&
          (aiWorkflow.findings.length > 0 ||
            aiWorkflow.suitability !== "SUITABLE") ? (
            <label className="basis-full text-xs font-bold text-ink">
              {t("ocrReview.safetyPanel.reviewReasonLabel")}
              <textarea
                className="mt-1 min-h-20 w-full rounded-control border border-border bg-white p-2.5 text-sm font-normal focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-primary"
                maxLength={500}
                onChange={(event) =>
                  setSafetyDecisionReason(event.target.value)
                }
                value={safetyDecisionReason}
              />
            </label>
          ) : null}
          {!verified &&
          aiWorkflow.safety_status === "PROVISIONAL" &&
          aiWorkflow.hash_match ? (
            <Button
              disabled={
                busy !== null ||
                candidateEditPending ||
                workflowFinalApprovalBlocked
              }
              isLoading={busy === "workflow"}
              onClick={() => void decideSafety(true)}
              size="admin"
              type="button"
              variant="secondary"
            >
              <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0" />
              {t("ocrReview.safetyPanel.confirmSafetyBtn")}
            </Button>
          ) : !verified &&
            aiWorkflow.safety_status === "CONFIRMED" &&
            aiWorkflow.hash_match ? (
            <Button
              disabled={busy !== null}
              isLoading={busy === "workflow"}
              onClick={() => void decideSafety(false)}
              size="admin"
              type="button"
              variant="outline"
            >
              {t("ocrReview.safetyPanel.clearSafetyConfirmBtn")}
            </Button>
          ) : null}
        </div>

        <section className="mt-4">
          <h3 className="text-xs font-extrabold uppercase tracking-wide text-muted">
            {t("ocrReview.safetyPanel.findingsHeading")}
          </h3>
          {aiWorkflow.findings.length ? (
            <ul className="mt-2 grid gap-2.5">
              {aiWorkflow.findings.map((finding, index) => {
                const rawSeverity = String(
                  finding.severity ?? "REVIEW",
                ).toUpperCase();
                const severity = formatFindingSeverityLabel(rawSeverity);
                const category = formatFindingCategoryLabel(finding.category);
                const contentType = formatFindingContentTypeLabel(
                  finding.content_type,
                );
                const evidence = String(finding.evidence_text ?? "");
                const compactEvidence =
                  evidence.length > 240
                    ? evidence.slice(0, 240).trimEnd() + "…"
                    : evidence;
                const high = rawSeverity === "HIGH";
                return (
                  <li key={String(finding.finding_id ?? index)}>
                    <details
                      className={
                        "rounded-lg border p-3 " +
                        (high
                          ? "border-red-400 bg-red-50"
                          : "border-border bg-white")
                      }
                    >
                      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 focus-visible:outline-2 focus-visible:outline-primary">
                        <span className="text-xs font-extrabold">
                          {category}
                        </span>
                        <span className="text-xs text-muted">
                          {contentType}
                        </span>
                        <span
                          className={
                            "rounded-full px-2 py-0.5 text-xs font-extrabold " +
                            (high
                              ? "bg-red-700 text-white"
                              : "bg-surface-subtle text-ink")
                          }
                        >
                          {severity}
                        </span>
                        <span className="ms-auto text-xs font-semibold text-primary">
                          {t("ocrReview.safetyPanel.openDetail")}
                        </span>
                      </summary>
                      <div className="mt-2.5 border-t border-border pt-2.5">
                        <p className="text-[11px] font-bold uppercase tracking-wide text-muted">
                          {t("ocrReview.safetyPanel.evidenceLabel")}
                        </p>
                        <blockquote className="mt-1 border-s-2 border-primary ps-3 text-xs">
                          <span
                            className="viread-learning-content"
                            dir="ltr"
                            lang="vi"
                          >
                            “{compactEvidence}”
                          </span>
                          <span className="ms-2 font-mono text-[11px] text-muted">
                            [{String(finding.evidence_start ?? "?")}–
                            {String(finding.evidence_end ?? "?")}]
                          </span>
                        </blockquote>
                        {evidence.length > 240 ? (
                          <details className="mt-2 text-xs">
                            <summary className="cursor-pointer font-bold text-primary">
                              {t("ocrReview.safetyPanel.viewFullQuote", {
                                length: formatNumber(evidence.length),
                              })}
                            </summary>
                            <blockquote
                              className="viread-learning-content mt-1.5 border-s-2 border-primary ps-3"
                              dir="ltr"
                              lang="vi"
                            >
                              “{evidence}”
                            </blockquote>
                          </details>
                        ) : null}
                        <p className="mt-2.5 text-[11px] font-bold uppercase tracking-wide text-muted">
                          {t("ocrReview.safetyPanel.explanationLabel")}
                        </p>
                        <p className="mt-0.5 text-xs">
                          {String(finding.explanation ?? "")}
                        </p>
                        <p className="mt-2.5 text-[11px] font-bold uppercase tracking-wide text-muted">
                          {t("ocrReview.safetyPanel.recommendationLabel")}
                        </p>
                        <p className="mt-0.5 text-xs text-muted">
                          {String(finding.recommendation ?? "")}
                        </p>
                      </div>
                    </details>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-1.5 text-xs text-muted">
              {aiWorkflow.safety_status === "PROVISIONAL" ||
              aiWorkflow.safety_status === "CONFIRMED" ||
              aiWorkflow.safety_status === "AUTO_CONFIRMED"
                ? textOnlyReview
                  ? t("ocrReview.quick.textNotice")
                  : t("ocrReview.safetyPanel.noFindings")
                : t("ocrReview.safetyPanel.findingsPending")}
            </p>
          )}
        </section>

        {aiWorkflow.safety_history.length > 0 ? (
          <section className="mt-4">
            <h3 className="text-xs font-extrabold uppercase tracking-wide text-muted">
              {t("ocrReview.safetyPanel.historyHeading")}
            </h3>
            <p className="mt-0.5 text-xs text-muted">
              {t("ocrReview.safetyPanel.historyDesc")}
            </p>
            <div className="mt-2 grid gap-2">
              {aiWorkflow.safety_history.map((scan, scanIndex) => {
                const historicalFindings = Array.isArray(scan.findings)
                  ? scan.findings.filter(
                      (item): item is Record<string, unknown> =>
                        typeof item === "object" &&
                        item !== null &&
                        !Array.isArray(item),
                    )
                  : [];
                return (
                  <details
                    className="rounded-lg border border-border p-2.5"
                    key={`${String(scan.scan_id ?? scanIndex)}-${scanIndex}`}
                  >
                    <summary className="cursor-pointer text-xs font-bold">
                      {t("ocrReview.safetyPanel.scanStatusLine", {
                        status: formatSafetyStatusLabel(
                          typeof scan.status === "string" ? scan.status : null,
                        ),
                        suitability: scan.suitability
                          ? formatWorkflowSuitability(String(scan.suitability))
                          : t("ocrReview.safetyPanel.noSuitabilityFallback"),
                        count: formatNumber(historicalFindings.length),
                      })}
                    </summary>
                    {historicalFindings.length ? (
                      <ul className="mt-2 grid gap-2">
                        {historicalFindings.map((finding, findingIndex) => (
                          <li
                            className="border-s-2 border-border ps-2.5 text-xs"
                            key={`${String(finding.finding_id ?? findingIndex)}-${findingIndex}`}
                          >
                            <p className="font-bold">
                              {formatFindingCategoryLabel(finding.category)} ·{" "}
                              {formatFindingSeverityLabel(finding.severity)}
                            </p>
                            <p
                              className="viread-learning-content"
                              dir="ltr"
                              lang="vi"
                            >
                              “{String(finding.evidence_text ?? "")}”
                            </p>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="mt-1.5 text-xs text-muted">
                        {t("ocrReview.safetyPanel.noHistoricalFindings")}
                      </p>
                    )}
                  </details>
                );
              })}
            </div>
          </section>
        ) : null}

        <details className="mt-4 rounded-lg border border-border bg-surface-subtle/40 p-2.5">
          <summary className="cursor-pointer text-xs font-bold text-ink">
            {t("ocrReview.safetyPanel.provenanceHeading")}
          </summary>
          <p className="mt-1.5 text-xs text-muted">
            {t("ocrReview.safetyPanel.attemptSuffix", {
              attempts: formatNumber(aiWorkflow.attempts),
            }).replace(/^ · /, "")}
            {" · "}
            {formatDateTime(aiWorkflow.updated_at)}
          </p>
          {aiWorkflow.provider_events.length ? (
            <ul className="mt-2 grid gap-1.5 text-[11px]">
              {aiWorkflow.provider_events.map((event, index) => (
                <li
                  className="rounded-md bg-white p-2 ring-1 ring-border/70"
                  key={`ai-event-${index}`}
                >
                  <span className="font-bold">
                    {event.stage === "CHILD_SAFETY_SCANNING"
                      ? "Kiểm tra an toàn"
                      : "Kiểm tra chính tả"}
                  </span>
                  {" · "}
                  {event.availability === true
                    ? t("ocrReview.safetyPanel.providerAvailable")
                    : event.availability === false
                      ? t("ocrReview.safetyPanel.providerUnavailable")
                      : t("ocrReview.safetyPanel.providerChecking")}
                  {Number(event.retry_count ?? 0) > 0
                    ? t("ocrReview.safetyPanel.fallbackRetryPart", {
                        count: String(event.retry_count),
                      })
                    : ""}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1.5 text-xs text-muted">
              {t("ocrReview.safetyPanel.noProviderEvents")}
            </p>
          )}
        </details>

        <p className="mt-3 text-[11px] leading-relaxed text-muted">
          {t("ocrReview.safetyPanel.safetyDisclaimer")}
        </p>
      </section>
    ) : null;

  const reviewImage = (
    <OcrImageViewer
      key={detail.page_revision_id}
      guided={!advanced}
      book={book}
      draftTokens={draftTokens}
      image={image}
      revisionId={detail.page_revision_id}
      onImageRefresh={(updated) =>
        setImage((current) => (current === image ? updated : current))
      }
      ocrMetadata={detail.ocr_metadata}
      onSelectWord={selectWordOnImage}
      selectedWord={selectedWord}
      verificationStatus={detail.verification_status}
      words={words}
    />
  );
  const canCheck =
    isLatest &&
    detail.lifecycle_status === "ACTIVE" &&
    (detail.verification_status === "NEEDS_REVIEW" ||
      currentVerifiedNeedsReview);
  const canChangeImage =
    isLatest &&
    detail.lifecycle_status === "ACTIVE" &&
    !hasLocalEdits &&
    !checking;
  const guideTitle = queuedOcrJob
    ? t("ocrReview.header.processingBannerTitle")
    : busy === "reprocess"
      ? t("ocrReview.quick.rereading")
      : !isLatest || checking || showWarning || awaitingImageReview
        ? quickTitle
        : misaligned || fullRecheck
          ? t("ocrReview.quick.hold")
          : sameResult
            ? t("ocrReview.quick.sameTitle")
            : printConflict
              ? t("ocrReview.quick.compare")
              : quickTitle;
  const guideHint =
    busy === "reprocess" || queuedOcrJob
      ? t("ocrReview.header.processingBannerDesc")
      : !isLatest || checking || pageApproved || (refreshOnly && !showWarning)
        ? quickHint
        : recovery === "retry" && !hasLocalEdits && !showWarning
          ? t("ocrReview.quick.resumeHelp")
          : showWarning && !hasLocalEdits
            ? (imageProblem
                ? t("ocrReview.draft.reviewImage")
                : contentHoldHint) +
              " " +
              t("ocrReview.quick.blocked")
            : misaligned
              ? t("ocrReview.quick.mismatchHelp")
              : fullRecheck
                ? reviewHint
                : offerReread
                  ? t("ocrReview.quick.rereadHelp")
                  : sameResult
                    ? t("ocrReview.quick.sameHelp")
                    : printConflict
                      ? t("ocrReview.quick.compareHelp")
                      : hasLocalEdits || syncedDraftWords
                        ? t("ocrReview.quick.editingHelp")
                        : quickHint;
  const guideChecks = [
    {
      label: t("ocrReview.quick.spelling"),
      issue:
        !checking &&
        showConflict &&
        (reason === "CHECK_SPELLING" ||
          Boolean(aiWorkflow?.uncertain_word_indices.length)),
    },
    {
      label: t("ocrReview.quick.content"),
      issue: (showWarning && !imageProblem) || reason === "CONTENT_CONFLICT",
    },
    {
      label: t("ocrReview.quick.picture"),
      picture: true,
      issue: imageProblem || printConflict || awaitingImageReview,
    },
  ];

  return (
    <div className="space-y-4">
      <AdminPageHeader
        actions={
          advanced ? (
            <div className="flex flex-wrap items-center gap-3">
              {toolsToggle}
              <ButtonLink
                href={`/admin/books/${encodeURIComponent(bookId)}`}
                size="admin"
                variant="outline"
              >
                <ArrowLeft
                  aria-hidden="true"
                  className="size-3.5 shrink-0 rtl:rotate-180"
                />
                {t("ocrReview.header.backToDetail")}
              </ButtonLink>
            </div>
          ) : (
            toolsToggle
          )
        }
        badge={
          !advanced || (verified && currentVerifiedNeedsReview) ? undefined : (
            <OcrRevisionStatus status={detail.verification_status} />
          )
        }
        breadcrumbs={[
          { label: t("books.detail.backToBooks"), href: "/admin/books" },
          {
            label: resolvedBookTitle,
            href: `/admin/books/${encodeURIComponent(bookId)}`,
          },
          {
            label: t("books.detail.pageNumber", {
              pageNumber: formatNumber(image.page_number),
            }),
          },
        ]}
        description={
          advanced && showImageChecks
            ? t("ocrReview.header.description")
            : undefined
        }
        eyebrow={
          advanced
            ? t("ocrReview.header.eyebrow", {
                title: book.title,
                pageNumber: formatNumber(image.page_number),
              })
            : undefined
        }
        title={
          advanced
            ? t("ocrReview.header.title", {
                revisionNo: formatNumber(detail.revision_no),
              })
            : t("ocrReview.quick.simpleTitle", {
                pageNumber: formatNumber(image.page_number),
              })
        }
      />

      {!advanced ? (
        <section
          data-testid="quick-page-review"
          aria-label={t("ocrReview.quick.action")}
          className={cn(
            "rounded-2xl border px-4 py-4 sm:px-6",
            showWarning
              ? "border-red-200 bg-red-50 text-red-950"
              : showConflict ||
                  misaligned ||
                  reviewState === "failed" ||
                  reviewState === "attention"
                ? "border-amber-200 bg-amber-50 text-amber-950"
                : "border-teal-200 bg-teal-50 text-teal-950",
          )}
        >
          <div className="flex flex-wrap items-center gap-4">
            <div
              className="min-w-0 flex-1 basis-80"
              role={showWarning ? "alert" : "status"}
            >
              <h2 className="flex items-center gap-2 text-lg font-extrabold">
                {pageApproved ? (
                  <CheckCircle2 aria-hidden className="size-5" />
                ) : checking ? (
                  <Clock3 aria-hidden className="size-5" />
                ) : showIssue ||
                  misaligned ||
                  reviewState === "failed" ||
                  reviewState === "attention" ? (
                  <CircleAlert aria-hidden className="size-5 shrink-0" />
                ) : (
                  <Sparkles aria-hidden className="size-5" />
                )}
                {guideTitle}
              </h2>
              {isLatest && (
                <p className="mt-1 max-w-3xl text-sm leading-relaxed">
                  {guideHint}
                </p>
              )}
              {isLatest && earlierWarning && (
                <p className="mt-1 text-sm font-bold text-red-900">
                  {t("ocrReview.quick.blocked")}
                </p>
              )}
              {isLatest && uncertainWords.length > 0 && (
                <p
                  className="mt-1 text-sm font-bold wrap-anywhere"
                  lang="vi"
                  dir="ltr"
                >
                  {uncertainWords.map((word) => `“${word}”`).join(", ")}
                </p>
              )}
              {showWarning &&
              !hasLocalEdits &&
              aiWorkflow?.findings[0]?.evidence_text &&
              typeof aiWorkflow.findings[0].evidence_text === "string" ? (
                <p
                  className="mt-1 text-sm font-bold wrap-anywhere"
                  lang="vi"
                  dir="ltr"
                >
                  “{aiWorkflow.findings[0].evidence_text.slice(0, 180)}”
                </p>
              ) : null}
            </div>
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              {!isLatest && history[0] ? (
                <Button
                  size="admin"
                  disabled={busy !== null}
                  onClick={() =>
                    void chooseRevision(history[0].page_revision_id)
                  }
                >
                  {t("ocrReview.quick.seeLatest")}
                </Button>
              ) : checking ? null : pageApproved ? (
                <ButtonLink href={bookHref} size="admin">
                  {t("ocrReview.quick.returnToBook")}
                </ButtonLink>
              ) : awaitingImageReview ? (
                <ButtonLink href={bookHref} size="admin">
                  {t("ocrReview.quick.returnToBook")}
                </ButtonLink>
              ) : refreshOnly ? (
                <Button
                  size="admin"
                  disabled={busy !== null}
                  onClick={() => void refreshReviewResult()}
                >
                  <RefreshCw aria-hidden className="size-4" />
                  {t("ocrReview.quick.checkAgain")}
                </Button>
              ) : misaligned && canCheck && !showWarning ? (
                <Button size="admin" onClick={() => openTools("words")}>
                  {t("ocrReview.quick.fixWords")}
                </Button>
              ) : offerReread && canCheck ? (
                <Button
                  size="admin"
                  disabled={busy !== null}
                  onClick={() => {
                    if (busy !== null || hasLocalEdits || !offerReread) return;
                    setRereadSource(sourceKey);
                    void reprocess();
                  }}
                >
                  <RefreshCw aria-hidden className="size-4" />
                  {t("ocrReview.quick.reread")}
                </Button>
              ) : sameResult || expiredReview ? (
                <Button
                  size="admin"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(supportInfo);
                      setCopyStatus("copied");
                    } catch {
                      setCopyStatus("failed");
                    }
                  }}
                >
                  <Copy aria-hidden className="size-4" />
                  {t(
                    copyStatus === "copied"
                      ? "ocrReview.quick.copied"
                      : "ocrReview.quick.copyIssue",
                  )}
                </Button>
              ) : showWarning && aiWorkflow && !hasLocalEdits ? (
                <Button size="admin" onClick={() => openTools("safety")}>
                  {t("ocrReview.quick.reviewSafety")}
                </Button>
              ) : sourceUnavailable && canChangeImage ? (
                <Button
                  size="admin"
                  aria-expanded={replaceOpen}
                  onClick={() => {
                    setReplaceOpen(true);
                    requestAnimationFrame(() =>
                      document.getElementById("review-source-file")?.focus(),
                    );
                  }}
                >
                  {t("ocrReview.quick.imageAction")}
                </Button>
              ) : canCheck &&
                verified &&
                showConflict &&
                !printConflict &&
                !fullRecheck ? (
                <Button
                  size="admin"
                  disabled={busy !== null}
                  onClick={() => void createEditDraft()}
                >
                  {t("ocrReview.quick.changeDraft")}
                </Button>
              ) : canCheck && !workflowImageFlaggedUnsafe ? (
                <Button
                  size="admin"
                  className="min-h-11 w-full sm:w-auto"
                  disabled={busy !== null || !draftText.trim()}
                  onClick={() => void correctWithAi()}
                >
                  <Sparkles aria-hidden className="size-4" />
                  {t(
                    reviewState && !syncedDraftWords
                      ? "ocrReview.quick.retry"
                      : "ocrReview.quick.action",
                  )}
                </Button>
              ) : null}
            </div>
          </div>
          {(sameResult || expiredReview) && copyStatus === "failed" && (
            <div className="mt-2 text-sm" role="alert">
              {t("ocrReview.quick.copyFailed")}
              <pre className="mt-1 whitespace-pre-wrap break-all text-xs">
                {supportInfo}
              </pre>
            </div>
          )}
          {busy === "ai_correct" && !waitingForAi ? (
            <div className="mt-3">
              <AiProgressBar
                label={t("ocrReview.draft.progressAria")}
                percent={aiCorrectBarProgress.percent}
                size="sm"
                testId="ocr-review-ai-workflow-progress"
              />
            </div>
          ) : null}
          {isLatest && (
            <ul
              className="mt-3 flex flex-wrap gap-x-5 gap-y-2 border-t border-current/10 pt-3 text-xs font-bold"
              aria-label={t("ocrReview.quick.checkList")}
            >
              {guideChecks.map(({ label, issue, picture }) => (
                <li key={label} className="flex items-center gap-1.5">
                  {pageApproved || (previousTextChecks && !picture) ? (
                    <CheckCircle2 aria-hidden className="size-4" />
                  ) : issue ? (
                    <CircleAlert aria-hidden className="size-4" />
                  ) : (
                    <Clock3 aria-hidden className="size-3.5 opacity-65" />
                  )}
                  <span>{label}</span>
                  <span className="font-normal opacity-85">
                    ·{" "}
                    {t(
                      pageApproved
                        ? "ocrReview.quick.pass"
                        : previousTextChecks
                          ? picture
                            ? "ocrReview.quick.notChecked"
                            : "ocrReview.quick.previousPass"
                          : issue
                            ? "ocrReview.quick.check"
                            : "ocrReview.quick.waitingCheck",
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : (
        <section
          aria-label={t("ocrReview.quick.action")}
          data-testid="quick-page-review"
          className={cn(
            "flex flex-wrap items-center gap-3 rounded-2xl border px-4 py-3.5 sm:px-5",
            showWarning
              ? "border-red-200 bg-red-50 text-red-950"
              : showIssue
                ? "border-amber-200 bg-amber-50 text-amber-950"
                : "border-teal-200 bg-teal-50 text-teal-950",
          )}
        >
          <div
            className="min-w-0 flex-1 basis-64"
            role={showWarning ? "alert" : "status"}
            aria-live="polite"
          >
            <h2 className="flex items-center gap-2 text-base font-extrabold">
              {pageApproved ? (
                <CheckCircle2 aria-hidden="true" className="size-5" />
              ) : checking ? (
                <Clock3 aria-hidden="true" className="size-5" />
              ) : showIssue ? (
                <ShieldCheck aria-hidden="true" className="size-5" />
              ) : (
                <Sparkles aria-hidden="true" className="size-5" />
              )}
              {quickTitle}
            </h2>
            {isLatest ? (
              <p className="mt-1 text-sm leading-relaxed">{quickHint}</p>
            ) : null}
          </div>
          {!isLatest && history[0] ? (
            <Button
              variant="outline"
              size="admin"
              disabled={busy !== null}
              onClick={() => void chooseRevision(history[0].page_revision_id)}
            >
              {t("ocrReview.quick.seeLatest")}
            </Button>
          ) : refreshOnly ? (
            <Button
              size="admin"
              disabled={busy !== null}
              onClick={() => void refreshReviewResult()}
            >
              {t("ocrReview.quick.checkAgain")}
            </Button>
          ) : !pageApproved &&
            (detail.verification_status === "NEEDS_REVIEW" ||
              currentVerifiedNeedsReview) ? (
            <div className="flex flex-wrap items-center gap-2">
              {showIssue &&
              aiWorkflow &&
              activeTab !== "safety" &&
              !checking ? (
                <Button
                  size="admin"
                  variant="outline"
                  onClick={() => {
                    setActiveTab("safety");
                    document
                      .getElementById("ocr-workbench-tab-safety")
                      ?.focus();
                  }}
                >
                  {t("ocrReview.quick.inspect")}
                </Button>
              ) : null}
              <Button
                disabled={
                  busy !== null ||
                  checking ||
                  detail.lifecycle_status !== "ACTIVE" ||
                  wordSyncError !== null ||
                  !draftText.trim() ||
                  !words.length ||
                  !textAlignment.canCompare ||
                  textAlignment.different > 0
                }
                isLoading={busy === "ai_correct"}
                size="admin"
                variant="primary"
                type="button"
                onClick={() => void correctWithAi()}
              >
                <Sparkles aria-hidden="true" className="size-4 shrink-0" />
                {checking
                  ? t("ocrReview.draft.runningAiBtn")
                  : reviewState
                    ? t("ocrReview.quick.retry")
                    : t("ocrReview.quick.action")}
              </Button>
            </div>
          ) : null}
        </section>
      )}

      {!queuedOcrJob || ocrWorkerStatus.justRecovered ? (
        <OcrServiceStatusBanner
          body={
            ocrWorkerStatus.status === "unreachable"
              ? t(
                  "books.uploader.workerUnreachableBody",
                  undefined,
                  "Hệ thống đang khởi động hoặc mạng chậm. Bạn vẫn có thể bấm Kiểm tra lại hoặc tải lên để xếp hàng xử lý.",
                )
              : t(
                  "books.uploader.workerOfflineBody",
                  undefined,
                  "Bạn vẫn có thể tải ảnh hoặc PDF/DOCX ngay bây giờ: hệ thống sẽ xếp hàng an toàn và tự động chạy OCR khi dịch vụ xử lý OCR hoạt động.",
                )
          }
          className="mb-4 [&>div]:max-sm:flex-col"
          compact
          isChecking={ocrWorkerStatus.isChecking}
          justRecovered={ocrWorkerStatus.justRecovered}
          onDismissRecovered={ocrWorkerStatus.dismissRecoveredNotice}
          onRecheck={() => void ocrWorkerStatus.recheckNow()}
          queuedCount={ocrWorkerStatus.queueDepth}
          recheckLabel={t(
            "books.uploader.recheckWorkerBtn",
            undefined,
            "Kiểm tra lại kết nối OCR",
          )}
          recoveredMessage={t(
            "ocrReview.notices.ocrRecoveredNotice",
            undefined,
            "Dịch vụ xử lý OCR đã hoạt động trở lại.",
          )}
          status={ocrWorkerStatus.status}
          title={
            ocrWorkerStatus.status === "unreachable"
              ? t(
                  "books.uploader.workerUnreachableTitle",
                  undefined,
                  "Chưa kiểm tra được trạng thái dịch vụ OCR",
                )
              : t(
                  "books.uploader.workerOfflineTitle",
                  undefined,
                  "Dịch vụ xử lý OCR hiện đang ngoại tuyến",
                )
          }
          variant="admin"
        />
      ) : null}

      {queuedOcrJob ? (
        <div
          className="mb-4 flex flex-wrap items-start justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50/85 p-4 text-amber-950"
          data-testid="admin-review-ocr-queued-banner"
          role="status"
        >
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <Clock3
              aria-hidden="true"
              className="mt-0.5 size-5 shrink-0 text-amber-700"
            />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-extrabold">
                {queuedOcrJob.worker_online === false
                  ? t("books.detail.ocrQueueOfflineBanner", {
                      count: formatNumber(1),
                    })
                  : queuedOcrJob.status === "QUEUED" ||
                      queuedOcrJob.status === "FAILED_RETRYABLE"
                    ? tCommon("taskCenter.pillWaitingForWorker", {
                        count: formatNumber(1),
                      })
                    : t("books.detail.ocrQueueOnlineBanner", {
                        count: formatNumber(1),
                      })}
              </p>
              <p className="mt-1 text-xs text-amber-900">
                {queuedOcrJob.worker_online === false
                  ? t("books.detail.ocrQueueOfflineHint")
                  : t("books.detail.ocrQueueOnlineHint")}
              </p>
              <AdminOcrQueueProgress
                jobs={[queuedOcrJob]}
                className="mt-2.5"
                testId="admin-review-ocr-queued-progress"
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-testid="admin-review-check-ocr-now"
              disabled={busyQueuedJobAction !== null}
              isLoading={busyQueuedJobAction === "check"}
              onClick={() => void checkQueuedOcrJobNow()}
              size="admin"
              type="button"
              variant="secondary"
            >
              <RefreshCw aria-hidden="true" className="size-3.5 shrink-0" />
              {t(
                "ocrReview.queuedBanner.checkNowBtn",
                undefined,
                "Kiểm tra lại ngay",
              )}
            </Button>
            <Button
              data-testid="admin-review-cancel-ocr-job"
              disabled={busyQueuedJobAction !== null}
              isLoading={busyQueuedJobAction === "cancel"}
              onClick={() => void cancelQueuedOcrJob()}
              size="admin"
              type="button"
              variant="outline"
            >
              <X aria-hidden="true" className="size-3.5 shrink-0" />
              {t(
                "ocrReview.queuedBanner.cancelBtn",
                undefined,
                "Hủy yêu cầu chờ",
              )}
            </Button>
          </div>
        </div>
      ) : null}
      {notice &&
      (advanced ||
        noticeTone === "error" ||
        queuedOcrJob ||
        notice === t("ocrReview.notices.queuedJobCancelled") ||
        (!checking &&
          (notice === t("ocrReview.notices.reprocessCreated") ||
            notice === t("ocrReview.notices.reuploadCreated")))) ? (
        <StatusMessage tone={noticeTone}>{notice}</StatusMessage>
      ) : null}

      {!advanced ? (
        <div className="grid min-w-0 items-stretch gap-4 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
          <section className="min-w-0 rounded-2xl border border-border bg-white p-4 sm:p-5">
            {reviewImage}
            {canChangeImage &&
              (imageProblem || sameResult || showWarning || earlierWarning) && (
                <div className="mt-3 border-t border-border pt-2">
                  {(!sourceUnavailable || showWarning) && (
                    <button
                      type="button"
                      className="min-h-10 text-sm font-bold text-primary hover:underline"
                      aria-expanded={replaceOpen}
                      onClick={() => setReplaceOpen(!replaceOpen)}
                    >
                      {t("ocrReview.quick.imageAction")}
                    </button>
                  )}
                  {replaceOpen && (
                    <div className="grid min-w-0 gap-3">
                      <label className="grid min-w-0 gap-2 text-sm">
                        {t("ocrReview.revisionsPanel.reuploadLabel")}
                        <input
                          id="review-source-file"
                          type="file"
                          accept="image/jpeg,image/png,image/webp"
                          disabled={busy !== null}
                          className="block w-full min-w-0 text-xs file:me-2 file:rounded-lg file:bg-sky file:px-3 file:py-2 file:text-primary"
                          onChange={(event) =>
                            setReplacementFile(event.target.files?.[0] ?? null)
                          }
                        />
                      </label>
                      {replacementFile && (
                        <Button
                          type="button"
                          size="admin"
                          disabled={busy !== null}
                          isLoading={busy === "reupload"}
                          onClick={() => void replaceImageAndReprocess()}
                        >
                          {t("ocrReview.revisionsPanel.reuploadBtn")}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              )}
          </section>
          <section className="flex min-w-0 flex-col rounded-2xl border border-border bg-white p-4 sm:p-5">
            <div className="mb-3 flex min-h-9 flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="ocr-text"
                className="text-base font-extrabold text-ink"
              >
                {t("ocrReview.draft.label")}
              </label>
              {verified &&
                isCurrentVerifiedRevision &&
                isLatest &&
                !checking &&
                !(showConflict && !printConflict) && (
                  <button
                    type="button"
                    className="min-h-9 text-sm font-bold text-primary hover:underline"
                    disabled={
                      busy !== null || detail.lifecycle_status !== "ACTIVE"
                    }
                    onClick={() => void createEditDraft()}
                  >
                    {t("ocrReview.quick.changeDraft")}
                  </button>
                )}
            </div>
            <textarea
              id="ocr-text"
              dir="ltr"
              lang="vi"
              className="viread-learning-content min-h-64 w-full flex-1 resize-y rounded-xl border border-border bg-white p-4 text-base leading-8 text-ink outline-none focus:border-primary focus:outline-3 focus:outline-primary/20 disabled:bg-surface-subtle disabled:text-ink sm:text-lg sm:leading-9"
              aria-describedby={
                verified || workflowImageFlaggedUnsafe || awaitingImageReview
                  ? undefined
                  : "ocr-help"
              }
              readOnly={awaitingImageReview}
              disabled={
                verified ||
                workflowImageFlaggedUnsafe ||
                workflowOutcome === "pending" ||
                detail.lifecycle_status !== "ACTIVE" ||
                busy !== null ||
                checking
              }
              value={draftText}
              onChange={(event) => handleDraftTextChange(event.target.value)}
            />
            {!verified &&
              !workflowImageFlaggedUnsafe &&
              !awaitingImageReview && (
                <p
                  className="mt-3 text-sm leading-relaxed text-muted"
                  id="ocr-help"
                >
                  {misaligned && draftTokens.length !== words.length
                    ? t("ocrReview.notices.syncTextBlockedCount", {
                        actual: formatNumber(draftTokens.length),
                        expected: formatNumber(words.length),
                      })
                    : t("ocrReview.quick.autoSave")}
                </p>
              )}
          </section>
        </div>
      ) : (
        <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1.05fr)_minmax(440px,0.95fr)]">
          {/* Left Sticky Pane: ONLY Image + BBox Canvas + Compact Zoom & Color-Legend Bar */}
          <section className="rounded-xl border border-border bg-white p-4 shadow-2xs xl:sticky xl:top-6 xl:max-h-[calc(100dvh-7rem)] xl:overflow-auto">
            {reviewImage}

            <div
              aria-label={t("ocrReview.legend.countsAria")}
              className="mt-3 grid grid-cols-3 gap-2"
              role="group"
            >
              {(
                [
                  {
                    id: "green",
                    label: t("ocrReview.legend.green"),
                    count: colorCounts.green,
                    cardClass:
                      "border-emerald-200 bg-success-surface/70 text-success-ink",
                  },
                  {
                    id: "yellow",
                    label: t("ocrReview.legend.yellow"),
                    count: colorCounts.yellow,
                    cardClass:
                      "border-amber-200 bg-warning-surface/70 text-warning",
                  },
                  {
                    id: "red",
                    label: t("ocrReview.legend.red"),
                    count: colorCounts.red,
                    cardClass:
                      "border-danger/25 bg-danger-surface/70 text-danger",
                  },
                ] as const
              ).map((state) => (
                <div
                  className={`flex flex-col items-center justify-center rounded-lg border px-2 py-2 text-center text-[11px] font-bold leading-tight ${state.cardClass}`}
                  key={state.id}
                >
                  <strong className="text-base leading-none tabular-nums">
                    {formatNumber(state.count)}
                  </strong>
                  <span className="mt-1">{state.label}</span>
                </div>
              ))}
            </div>

            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5">
              <button
                className="inline-flex min-h-9 items-center rounded-control border border-border bg-white px-2.5 text-xs font-bold text-ink transition-colors hover:bg-surface-subtle disabled:cursor-not-allowed disabled:opacity-50"
                disabled={!nextWordToReview}
                onClick={() => {
                  if (nextWordToReview) {
                    selectWordOnImage(nextWordToReview.word_index);
                  }
                }}
                type="button"
              >
                {t("ocrReview.legend.goToReviewBtn")}
              </button>
              <span className="text-xs font-semibold text-muted tabular-nums">
                {nextWordToReview
                  ? t("ocrReview.legend.nextReviewPosition", {
                      current: formatNumber(nextReviewPosition),
                      total: formatNumber(wordsNeedingReview.length),
                    })
                  : t("ocrReview.legend.noWordsToReview")}
              </span>
            </div>

            <details className="mt-2.5 border-t border-border pt-2 text-xs text-muted">
              <summary className="cursor-pointer font-semibold text-primary hover:underline">
                {t("ocrReview.legend.detailsAria")}
              </summary>
              <p className="mt-1.5 leading-relaxed">
                {t("ocrReview.legend.description")}
              </p>
              <div
                aria-label={t("ocrReview.legend.detailsAria")}
                className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px]"
              >
                <span>
                  {t("ocrReview.legend.verifiedCount")}{" "}
                  {formatNumber(
                    words.filter((word) => {
                      const status = getWordReviewStatus(
                        word,
                        detail.verification_status,
                      );
                      return (
                        status === "verified" || status === "reference_match"
                      );
                    }).length,
                  )}
                </span>
                <span>
                  {t("ocrReview.legend.consensusCount")}{" "}
                  {formatNumber(
                    words.filter(
                      (word) =>
                        getWordReviewStatus(
                          word,
                          detail.verification_status,
                        ) === "engine_agreement",
                    ).length,
                  )}
                </span>
                <span>
                  {t("ocrReview.legend.disagreementCount")}{" "}
                  {formatNumber(
                    words.filter(
                      (word) =>
                        getWordReviewStatus(
                          word,
                          detail.verification_status,
                        ) === "engine_disagreement",
                    ).length,
                  )}
                </span>
                <span>
                  {t("ocrReview.legend.uncalibratedCount")}{" "}
                  {formatNumber(
                    words.filter(
                      (word) =>
                        word.ocr_evidence?.calibrated_word_accuracy == null,
                    ).length,
                  )}
                </span>
              </div>
            </details>
          </section>

          {/* Right Pane: Segmented Tabs + Sticky Bottom Action Bar */}
          <div className="flex min-w-0 flex-col gap-4">
            <div
              aria-label={t(
                "ocrReview.workbenchTabs.ariaLabel",
                undefined,
                "Khu vực làm việc duyệt OCR",
              )}
              className="flex flex-wrap gap-1 rounded-xl border border-border bg-surface-subtle p-1"
              role="tablist"
            >
              {workbenchTabs.map((tab) => {
                const isSelected = activeTab === tab.id;
                const TabIcon =
                  tab.id === "draft"
                    ? FileText
                    : tab.id === "words"
                      ? SlidersHorizontal
                      : tab.id === "safety"
                        ? ShieldCheck
                        : tab.id === "blocks"
                          ? Layers
                          : History;
                return (
                  <button
                    aria-controls={`ocr-workbench-panel-${tab.id}`}
                    aria-selected={isSelected}
                    className={cn(
                      "inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary",
                      isSelected
                        ? "bg-white text-primary shadow-2xs ring-1 ring-border"
                        : "text-muted hover:text-ink",
                    )}
                    id={`ocr-workbench-tab-${tab.id}`}
                    key={tab.id}
                    onClick={() => setActiveTab(tab.id)}
                    role="tab"
                    type="button"
                  >
                    <TabIcon aria-hidden="true" className="size-3.5 shrink-0" />
                    <span>{tab.label}</span>
                    {tab.badge !== undefined && tab.badge !== null ? (
                      <span
                        className={cn(
                          "rounded-full px-1.5 py-0.5 text-[11px] font-extrabold tabular-nums",
                          tab.badgeTone === "danger"
                            ? "bg-danger-surface text-danger"
                            : tab.badgeTone === "warning"
                              ? "bg-warning-surface text-warning"
                              : tab.badgeTone === "success"
                                ? "bg-success-surface text-success-ink"
                                : isSelected
                                  ? "bg-sky text-primary-hover"
                                  : "bg-white text-muted",
                        )}
                      >
                        {formatNumber(tab.badge)}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>

            {/* Tab 1: Văn bản & Duyệt */}
            <div
              aria-labelledby="ocr-workbench-tab-draft"
              className={activeTab === "draft" ? "space-y-4" : "hidden"}
              id="ocr-workbench-panel-draft"
              role="tabpanel"
            >
              <section className="rounded-xl border border-border bg-white p-4 shadow-2xs sm:p-5">
                <div className="mb-3">
                  <h2 className="text-base font-extrabold text-ink">
                    {verified
                      ? t("ocrReview.draft.label")
                      : t("ocrReview.draft.heading")}
                  </h2>
                  {!verified ? (
                    <p className="mt-0.5 text-xs text-muted">
                      {t("ocrReview.draft.subtitle")}
                    </p>
                  ) : null}
                </div>
                <label
                  className="grid gap-1.5 text-xs font-bold text-ink"
                  htmlFor="ocr-text"
                >
                  <span className={verified ? "sr-only" : undefined}>
                    {t("ocrReview.draft.label")}
                  </span>
                  <textarea
                    aria-describedby="ocr-help"
                    className="viread-learning-content min-h-56 max-h-[30rem] resize-y rounded-control border border-border bg-white p-3.5 text-base font-normal leading-7 outline-none focus:border-primary focus:outline-3 focus:outline-primary/30 disabled:bg-surface-subtle"
                    dir="ltr"
                    disabled={
                      verified ||
                      detail.lifecycle_status !== "ACTIVE" ||
                      busy !== null
                    }
                    id="ocr-text"
                    lang="vi"
                    onChange={(event) =>
                      handleDraftTextChange(event.target.value)
                    }
                    value={draftText}
                  />
                </label>
                <p
                  className="mt-2 text-xs leading-relaxed text-muted"
                  id="ocr-help"
                >
                  {verified
                    ? t("ocrReview.header.verifiedBannerDesc")
                    : !showImageChecks
                      ? reviewHint
                      : t("ocrReview.draft.aiHint")}
                </p>

                {busy === "ai_correct" ? (
                  <div
                    aria-live="polite"
                    className="mt-3 grid gap-2.5 rounded-lg border border-purple-300 bg-purple-50 p-3.5 text-xs text-purple-950"
                    role="status"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-bold">
                        {aiProgress?.status === "QUEUED"
                          ? t("ocrReview.draft.statusQueued")
                          : aiProgress?.status === "PROOFREADING"
                            ? t("ocrReview.draft.statusProofreadingChunk", {
                                completed: formatNumber(
                                  aiProgress.progress.completed_chunks,
                                ),
                                total: formatNumber(
                                  aiProgress.progress.total_chunks,
                                ),
                              })
                            : aiProgress?.status === "CHILD_SAFETY_SCANNING"
                              ? t("ocrReview.draft.statusSafetyRunning")
                              : aiProgress?.status === "FAILED"
                                ? t("ocrReview.draft.statusFailed")
                                : aiProgress?.status ===
                                    "READY_FOR_ADMIN_REVIEW"
                                  ? t("ocrReview.draft.statusCompleted")
                                  : t("ocrReview.draft.statusPreparing")}
                      </span>
                      <Button
                        onClick={cancelAiCorrection}
                        size="admin"
                        type="button"
                        variant="destructive-outline"
                      >
                        <X aria-hidden="true" className="size-3.5 shrink-0" />
                        {t("ocrReview.draft.stopTrackingBtn")}
                      </Button>
                    </div>
                    {!waitingForAi && (
                      <AiProgressBar
                        active={
                          aiProgress?.status !== "READY_FOR_ADMIN_REVIEW" &&
                          aiProgress?.status !== "FAILED"
                        }
                        detail={
                          aiProgress && aiProgress.progress.total_chunks > 0
                            ? `${formatNumber(aiProgress.progress.completed_chunks)}/${formatNumber(aiProgress.progress.total_chunks)}`
                            : undefined
                        }
                        elapsedSeconds={aiCorrectBarProgress.elapsedSeconds}
                        label={t("ocrReview.draft.progressAria")}
                        percent={aiCorrectBarProgress.percent}
                        size="sm"
                        testId="ocr-review-ai-workflow-progress"
                        tone={
                          aiProgress?.status === "FAILED"
                            ? "danger"
                            : aiProgress?.status === "READY_FOR_ADMIN_REVIEW"
                              ? "success"
                              : "primary"
                        }
                      />
                    )}
                    <span className="text-[11px] text-purple-900">
                      {t("ocrReview.draft.suggestionOnlyNote")}
                    </span>
                  </div>
                ) : null}

                {wordSyncError ? (
                  <p
                    aria-live="polite"
                    className="mt-3 rounded-lg border border-danger/35 bg-danger-surface p-3 text-xs font-semibold text-danger"
                    role="alert"
                  >
                    {wordSyncError}
                  </p>
                ) : null}

                {aiSuggestion !== null ? (
                  <section
                    aria-labelledby="ai-correction-review-title"
                    className="mt-4 grid gap-3 rounded-lg border border-purple-300 bg-purple-50 p-3.5"
                    role="region"
                  >
                    <div>
                      <h3
                        className="text-sm font-extrabold text-purple-950"
                        id="ai-correction-review-title"
                      >
                        {t("ocrReview.draft.diffHeading")}
                      </h3>
                      <p className="mt-1 text-xs text-purple-900">
                        {t("ocrReview.draft.diffSubtitle", {
                          count: formatNumber(aiChanges.length),
                        })}
                      </p>
                      <p
                        aria-live="polite"
                        className="mt-1 text-xs font-bold text-purple-950"
                      >
                        {t("ocrReview.draft.diffSelectionCount", {
                          selected: formatNumber(aiAcceptedChanges.size),
                          total: formatNumber(aiChanges.length),
                        })}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        onClick={() =>
                          setAiAcceptedChanges(
                            new Set(aiChanges.map((change) => change.index)),
                          )
                        }
                        size="admin"
                        type="button"
                        variant="secondary"
                      >
                        {t("ocrReview.draft.selectAll")}
                      </Button>
                      <Button
                        onClick={() => setAiAcceptedChanges(new Set())}
                        size="admin"
                        type="button"
                        variant="outline"
                      >
                        {t("ocrReview.draft.deselectAll")}
                      </Button>
                      <Button
                        onClick={() => {
                          setAiSuggestion(null);
                          setAiAcceptedChanges(new Set());
                          setAiDiffPage(0);
                          setNotice(t("ocrReview.notices.aiRejectedAll"));
                        }}
                        size="admin"
                        type="button"
                        variant="outline"
                      >
                        {t("ocrReview.draft.rejectSuggestions")}
                      </Button>
                    </div>
                    <div
                      aria-live="polite"
                      className="text-xs font-semibold text-muted"
                    >
                      {t("common:pagination.pageStatus", {
                        page: formatNumber(
                          Math.min(aiDiffPage + 1, aiDiffPageCount),
                        ),
                        totalPages: formatNumber(aiDiffPageCount),
                      })}
                      {aiChanges.length > aiDiffPageSize
                        ? t("ocrReview.draft.diffPageSizeSuffix", {
                            size: formatNumber(aiDiffPageSize),
                          })
                        : ""}
                    </div>
                    <ul className="grid gap-2">
                      {visibleAiChanges.map((change) => {
                        const originalWord = words[change.index];
                        const originalStatus = originalWord
                          ? getWordReviewStatus(
                              originalWord,
                              detail.verification_status,
                            )
                          : "needs_review";
                        const originalPaddleLineScore = originalWord
                          ? getPaddleLineScoreForWord(
                              detail.ocr_metadata,
                              originalWord,
                            )
                          : null;
                        const originalScoreLabel = originalWord
                          ? getWordScoreLabel(
                              originalWord,
                              detail.ocr_metadata,
                              t,
                            )
                          : t("ocrReview.scoreLabels.missingWordScore");
                        return (
                          <li
                            className="rounded-lg border border-purple-200 bg-white p-3"
                            key={change.index}
                          >
                            <label className="flex cursor-pointer items-start gap-2.5">
                              <input
                                aria-label={t(
                                  "ocrReview.draft.reviewChangeAria",
                                  {
                                    num: formatNumber(change.index + 1),
                                  },
                                )}
                                checked={aiAcceptedChanges.has(change.index)}
                                className="mt-1 size-4 accent-purple-700"
                                onChange={(event) => {
                                  setAiAcceptedChanges((current) => {
                                    const next = new Set(current);
                                    if (event.target.checked)
                                      next.add(change.index);
                                    else next.delete(change.index);
                                    return next;
                                  });
                                }}
                                type="checkbox"
                              />
                              <span className="min-w-0 text-sm">
                                <span className="block text-xs text-muted">
                                  {t("ocrReview.draft.wordNumber", {
                                    num: formatNumber(change.index + 1),
                                  })}
                                </span>
                                <span
                                  className="viread-learning-content flex flex-wrap items-center gap-2 break-words"
                                  dir="ltr"
                                  lang="vi"
                                >
                                  <del
                                    className={`rounded border px-1.5 py-0.5 ${getWordReviewBadgeColor(originalStatus, originalWord, originalPaddleLineScore)}`}
                                  >
                                    {change.original}
                                  </del>
                                  <span
                                    aria-hidden="true"
                                    className="text-muted"
                                  >
                                    →
                                  </span>
                                  <strong className="rounded border border-amber-400 bg-amber-100 px-1.5 py-0.5 text-amber-950">
                                    {change.proposed}
                                  </strong>
                                </span>
                                <span className="mt-1.5 grid gap-0.5 text-xs">
                                  <span>
                                    {t("ocrReview.draft.ocrWordPrefix")}{" "}
                                    {getWordReviewLabel(
                                      originalStatus,
                                      originalWord,
                                      originalPaddleLineScore,
                                      t,
                                    )}{" "}
                                    · {originalScoreLabel}
                                  </span>
                                  <span className="text-amber-900">
                                    {t("ocrReview.draft.whyAiSuggested")}
                                  </span>
                                </span>
                              </span>
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                    {aiDiffPageCount > 1 ? (
                      <div className="flex items-center justify-between gap-2">
                        <Button
                          disabled={aiDiffPage === 0}
                          onClick={() =>
                            setAiDiffPage((page) => Math.max(0, page - 1))
                          }
                          size="admin"
                          type="button"
                          variant="outline"
                        >
                          <ChevronLeft
                            aria-hidden="true"
                            className="size-3.5 rtl:rotate-180"
                          />
                          {t("ocrReview.draft.prevDiffPage")}
                        </Button>
                        <Button
                          disabled={aiDiffPage + 1 >= aiDiffPageCount}
                          onClick={() =>
                            setAiDiffPage((page) =>
                              Math.min(aiDiffPageCount - 1, page + 1),
                            )
                          }
                          size="admin"
                          type="button"
                          variant="outline"
                        >
                          {t("ocrReview.draft.nextDiffPage")}
                          <ChevronRight
                            aria-hidden="true"
                            className="size-3.5 rtl:rotate-180"
                          />
                        </Button>
                      </div>
                    ) : null}
                    <div className="flex flex-wrap items-center justify-end gap-2 border-t border-purple-200 pt-2.5">
                      <Button
                        onClick={applySelectedAiChanges}
                        size="admin"
                        type="button"
                        variant="primary"
                      >
                        <CheckCircle2
                          aria-hidden="true"
                          className="size-3.5 shrink-0"
                        />
                        {t("ocrReview.draft.confirmAiSelectionBtn")}
                      </Button>
                    </div>
                  </section>
                ) : null}

                <div className="mt-3 border-t border-border pt-2.5">
                  <button
                    className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary hover:underline focus-visible:outline-2 focus-visible:outline-primary"
                    onClick={() => setActiveTab("history")}
                    type="button"
                  >
                    <History aria-hidden="true" className="size-3.5 shrink-0" />
                    {t("ocrReview.tabs.ariaLabel")}
                  </button>
                </div>
              </section>
            </div>

            {/* Tab 2: Từ & BBox */}
            <div
              aria-labelledby="ocr-workbench-tab-words"
              className={activeTab === "words" ? "space-y-4" : "hidden"}
              id="ocr-workbench-panel-words"
              role="tabpanel"
            >
              <section className="rounded-xl border border-border bg-white p-4 shadow-2xs sm:p-5">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5">
                  <div>
                    <h2 className="text-base font-extrabold text-ink">
                      {t("ocrReview.wordsPanel.heading")}
                    </h2>
                    <p className="mt-0.5 text-xs text-muted">
                      {t("ocrReview.wordsPanel.prioritySummary", {
                        attention: formatNumber(
                          colorCounts.red + colorCounts.yellow,
                        ),
                        good: formatNumber(colorCounts.green),
                      })}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      disabled={verified || busy !== null || words.length === 0}
                      onClick={reconcileAllMatchedWords}
                      size="admin"
                      type="button"
                      variant="outline"
                    >
                      <CheckCircle2
                        aria-hidden="true"
                        className="size-3.5 shrink-0"
                      />
                      {t("ocrReview.wordsPanel.alignedBadge")}
                    </Button>
                    <Button
                      disabled={verified || busy !== null}
                      onClick={syncTextFromWords}
                      size="admin"
                      variant="outline"
                    >
                      {t("ocrReview.wordsPanel.syncFromWordsBtn")}
                    </Button>
                  </div>
                </div>
                <p className="mb-3 text-xs text-muted">
                  {t("ocrReview.wordsPanel.hint")}
                </p>
                <div
                  aria-live="polite"
                  className="mb-3 rounded-lg border border-border bg-surface-subtle/60 px-3 py-2 text-xs text-muted"
                  role="status"
                >
                  <span className="font-bold text-ink">
                    {t("ocrReview.wordsPanel.alignmentLabel")}{" "}
                  </span>
                  {textAlignment.canCompare ? (
                    <>
                      {t("ocrReview.wordsPanel.alignmentCount", {
                        matched: formatNumber(textAlignment.matched),
                        total: formatNumber(words.length),
                        different: formatNumber(textAlignment.different),
                      })}
                    </>
                  ) : (
                    t("ocrReview.wordsPanel.alignmentMismatch")
                  )}
                </div>
                <div
                  aria-label={t("ocrReview.wordsPanel.filterAria")}
                  className="mb-3 flex flex-wrap gap-1.5"
                  role="group"
                >
                  {(
                    [
                      {
                        id: "all",
                        label: t("ocrReview.wordsPanel.filters.all"),
                        count: words.length,
                      },
                      {
                        id: "review",
                        label: t("ocrReview.wordsPanel.filters.attention"),
                        count: colorCounts.red + colorCounts.yellow,
                      },
                      {
                        id: "risk",
                        label: t("ocrReview.wordsPanel.filters.risk"),
                        count: colorCounts.yellow,
                      },
                      {
                        id: "disagreement",
                        label: t("ocrReview.wordsPanel.filters.disagreement"),
                        count: words.filter((word) => {
                          return hasEngineDisagreementEvidence(word);
                        }).length,
                      },
                      {
                        id: "red",
                        label: t("ocrReview.wordsPanel.filters.red"),
                        count: colorCounts.red,
                      },
                      {
                        id: "green",
                        label: t("ocrReview.wordsPanel.filters.green"),
                        count: colorCounts.green,
                      },
                    ] as const satisfies readonly {
                      id: WordFilter;
                      label: string;
                      count: number;
                    }[]
                  ).map((filter) => (
                    <button
                      aria-pressed={wordFilter === filter.id}
                      className={`min-h-10 rounded-full border px-3 text-sm font-semibold ${
                        wordFilter === filter.id
                          ? filter.id === "risk" || filter.id === "disagreement"
                            ? "border-amber-700 bg-amber-100 text-amber-950 ring-2 ring-amber-700/15"
                            : filter.id === "green"
                              ? "border-green-700 bg-green-100 text-green-950 ring-2 ring-green-700/15"
                              : filter.id === "red"
                                ? "border-red-700 bg-red-100 text-red-950 ring-2 ring-red-700/15"
                                : "border-primary bg-sky text-primary-hover"
                          : "border-border bg-white text-muted hover:bg-canvas"
                      }`}
                      key={filter.id}
                      onClick={() => setWordFilter(filter.id)}
                      type="button"
                    >
                      {filter.label} ({formatNumber(filter.count)})
                    </button>
                  ))}
                  <span
                    aria-live="polite"
                    className="self-center text-xs font-semibold text-muted"
                  >
                    {wordFilter === "review"
                      ? t("ocrReview.wordsPanel.attentionRemaining", {
                          count: formatNumber(filteredWords.length),
                        })
                      : t("ocrReview.wordsPanel.showingRatio", {
                          shown: formatNumber(filteredWords.length),
                          total: formatNumber(words.length),
                        })}
                  </span>
                </div>
                <div className="grid gap-3">
                  {filteredWords.length === 0 ? (
                    <p className="rounded-control border border-border bg-canvas p-4 text-sm text-muted">
                      {wordFilter === "review"
                        ? t("ocrReview.wordsPanel.emptyAttention")
                        : t("ocrReview.wordsPanel.emptyGroup", {
                            group:
                              wordFilter === "risk"
                                ? t("ocrReview.wordsPanel.groupNames.risk")
                                : wordFilter === "red"
                                  ? t("ocrReview.wordsPanel.groupNames.red")
                                  : wordFilter === "green"
                                    ? t("ocrReview.wordsPanel.groupNames.green")
                                    : wordFilter === "disagreement"
                                      ? t(
                                          "ocrReview.wordsPanel.groupNames.disagreement",
                                        )
                                      : t(
                                          "ocrReview.wordsPanel.groupNames.default",
                                        ),
                          })}
                    </p>
                  ) : (
                    filteredWords.map((word) => {
                      const reviewStatus = getWordReviewStatus(
                        word,
                        detail.verification_status,
                      );
                      const paddleLineScore = getPaddleLineScoreForWord(
                        detail.ocr_metadata,
                        word,
                      );
                      const colorGroup = getWordReviewColorGroup(
                        reviewStatus,
                        word,
                        paddleLineScore,
                      );
                      const reviewLabel = getWordReviewLabel(
                        reviewStatus,
                        word,
                        paddleLineScore,
                        t,
                      );
                      const draftToken = draftTokens[word.word_index];
                      const canCompareToken =
                        textAlignment.canCompare && draftToken !== undefined;
                      const tokenMatches =
                        canCompareToken &&
                        normalizeVietnameseWord(draftToken) ===
                          normalizeVietnameseWord(word.text);

                      return (
                        <div
                          ref={(el) => {
                            if (el) wordRefs.current.set(word.word_index, el);
                            else wordRefs.current.delete(word.word_index);
                          }}
                          id={`ocr-word-${word.word_index}`}
                          className={`rounded-control border border-border border-s-4 p-3 transition-shadow ${
                            colorGroup === "green"
                              ? "border-s-green-600"
                              : colorGroup === "red"
                                ? "border-s-red-600"
                                : colorGroup === "yellow"
                                  ? "border-s-amber-500"
                                  : "border-s-slate-400"
                          } ${
                            word.word_index === selectedWord
                              ? "border-y-primary border-e-primary bg-sky/30 shadow-md ring-2 ring-primary/20"
                              : "bg-white hover:shadow-sm"
                          }`}
                          key={word.word_index}
                        >
                          <div className="mb-3 flex items-center justify-between gap-2">
                            <button
                              aria-pressed={word.word_index === selectedWord}
                              className="rounded-sm text-start text-sm font-semibold text-primary underline underline-offset-2"
                              onClick={() => selectWordOnImage(word.word_index)}
                              type="button"
                            >
                              {t("ocrReview.wordsPanel.wordIndexLine", {
                                index: formatNumber(word.word_index),
                                line: formatNumber(word.line_index),
                              })}
                            </button>
                            <div className="flex flex-wrap items-center justify-end gap-2">
                              <span
                                className={`rounded border px-2 py-0.5 text-xs font-semibold ${getWordReviewBadgeColor(reviewStatus, word, paddleLineScore)}`}
                              >
                                {reviewLabel}
                              </span>
                            </div>
                          </div>

                          {colorGroup === "red" ? (
                            <div className="mb-3 grid gap-1 rounded-control border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-950">
                              {reviewStatus === "confirmed_mismatch" ? (
                                <>
                                  <span className="font-semibold">
                                    {t(
                                      "ocrReview.wordsPanel.referenceMismatchHeading",
                                    )}
                                  </span>
                                  <span className="break-words">
                                    {t("ocrReview.wordsPanel.ocrReadPrefix", {
                                      text: word.text,
                                    })}
                                    {word.ocr_evidence?.reference_text
                                      ? t(
                                          "ocrReview.wordsPanel.verifiedReferenceSuffix",
                                          {
                                            text: word.ocr_evidence
                                              .reference_text,
                                          },
                                        )
                                      : ""}
                                  </span>
                                </>
                              ) : (
                                <>
                                  <span className="font-semibold">
                                    {t(
                                      "ocrReview.wordsPanel.mismatchConfirmedTitle",
                                    )}
                                  </span>
                                  <span className="break-words">
                                    {t("ocrReview.wordsPanel.ocrTokenLine", {
                                      text: word.text,
                                    })}
                                    {getWordScoreLabel(
                                      word,
                                      detail.ocr_metadata,
                                      t,
                                    )}
                                  </span>
                                  <span className="text-xs">
                                    {t("ocrReview.wordsPanel.redWarningNote")}
                                  </span>
                                </>
                              )}
                              {word.ocr_evidence?.review_reason ? (
                                <span className="text-xs">
                                  {word.ocr_evidence.review_reason}
                                </span>
                              ) : null}
                            </div>
                          ) : null}

                          <div className="mb-3 grid gap-1 rounded-control border border-border bg-canvas px-3 py-2 text-sm">
                            <span className="text-xs font-semibold text-muted">
                              {t("ocrReview.wordsPanel.textVsBoxHeading")}
                            </span>
                            <span className="break-words font-semibold">
                              {canCompareToken ? (
                                <span
                                  className="viread-learning-content"
                                  dir="ltr"
                                  lang="vi"
                                >
                                  {t("ocrReview.wordsPanel.tokenCompare", {
                                    draftToken,
                                    wordText: word.text,
                                  })}
                                </span>
                              ) : (
                                t("ocrReview.wordsPanel.cannotAlignByPosition")
                              )}
                              {canCompareToken ? (
                                <span className="ms-2 whitespace-nowrap text-xs font-semibold text-muted">
                                  {tokenMatches
                                    ? t("ocrReview.wordsPanel.matchedLabel")
                                    : t(
                                        "ocrReview.wordsPanel.needsCompareLabel",
                                      )}
                                </span>
                              ) : null}
                            </span>
                          </div>

                          <label className="grid gap-1 text-sm font-semibold">
                            {t("ocrReview.wordsPanel.editWordInputAria", {
                              num: formatNumber(word.word_index + 1),
                            })}
                            <input
                              className="viread-learning-content min-h-10 rounded-control border border-border px-3 font-normal disabled:bg-canvas"
                              dir="ltr"
                              disabled={verified || busy !== null}
                              lang="vi"
                              onChange={(event) =>
                                updateWord(word.word_index, {
                                  text: event.target.value,
                                  normalized_text: normalizeVietnameseWord(
                                    event.target.value,
                                  ),
                                })
                              }
                              value={word.text}
                            />
                          </label>
                          <Button
                            className="mt-2"
                            disabled={verified || busy !== null}
                            onClick={() => removeWord(word.word_index)}
                            size="admin"
                            type="button"
                            variant="destructive-outline"
                          >
                            {t("ocrReview.bboxView.deleteWord")}
                          </Button>
                          <details className="mt-2 rounded-control border border-border bg-white">
                            <summary className="cursor-pointer rounded-control px-3 py-2 text-sm font-semibold text-primary hover:bg-canvas focus-visible:outline-3 focus-visible:outline-primary">
                              {t("ocrReview.wordsPanel.advancedBboxSummary")}
                            </summary>
                            <div className="grid grid-cols-4 gap-2 border-t border-border p-3">
                              {(["x", "y", "w", "h"] as const).map(
                                (label, coordinate) => (
                                  <label
                                    className="grid gap-1 text-xs font-semibold"
                                    key={label}
                                  >
                                    {label}
                                    <input
                                      aria-label={t(
                                        "ocrReview.wordsPanel.bboxInputAria",
                                        {
                                          index: formatNumber(word.word_index),
                                          axis: label,
                                        },
                                      )}
                                      className="min-h-10 min-w-0 rounded-control border border-border px-2 font-normal disabled:bg-canvas"
                                      disabled={verified || busy !== null}
                                      max={1}
                                      min={0}
                                      onChange={(event) =>
                                        updateBbox(
                                          word.word_index,
                                          coordinate,
                                          Number(event.target.value),
                                        )
                                      }
                                      step="0.001"
                                      type="number"
                                      value={word.bbox[coordinate]}
                                    />
                                  </label>
                                ),
                              )}
                            </div>
                          </details>
                        </div>
                      );
                    })
                  )}
                </div>
              </section>
            </div>

            {/* Tab 3: AI Safety */}
            <div
              aria-labelledby="ocr-workbench-tab-safety"
              className={activeTab === "safety" ? "space-y-4" : "hidden"}
              id="ocr-workbench-panel-safety"
              role="tabpanel"
            >
              {activeTab === "safety"
                ? (aiWorkflowCard ?? (
                    <section className="rounded-xl border border-border bg-white p-5 text-center shadow-2xs">
                      <ShieldCheck
                        aria-hidden="true"
                        className="mx-auto mb-2 size-7 text-muted"
                      />
                      <h2 className="text-sm font-extrabold text-ink">
                        {t(
                          "ocrReview.safetyPanel.emptyTitle",
                          undefined,
                          "Chưa có kết quả kiểm tra an toàn cho bản này",
                        )}
                      </h2>
                      <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-muted">
                        {reviewHint}
                      </p>
                    </section>
                  ))
                : null}
            </div>

            {/* Tab 4: Khối thông minh V2 */}
            <div
              aria-labelledby="ocr-workbench-tab-blocks"
              className={activeTab === "blocks" ? "space-y-4" : "hidden"}
              id="ocr-workbench-panel-blocks"
              role="tabpanel"
            >
              <section className="rounded-xl border border-border bg-white p-4 shadow-2xs sm:p-5">
                <SmartOcrBlockReviewLoader
                  isRevisionVerified={detail.verification_status === "VERIFIED"}
                  onApplyToDraft={async (result) => {
                    handleDraftTextChange(result.canonical_text);
                    await load();
                  }}
                  pageId={pageId}
                  pageImageUrl={image.preview_url}
                  pageNumber={image.page_number}
                  pageRevisionId={detail.page_revision_id}
                />
              </section>
              <details
                className="rounded-xl border border-border bg-white p-4 shadow-2xs sm:p-5"
                onToggle={(event) =>
                  setIllustrationStudioOpen(event.currentTarget.open)
                }
              >
                <summary className="min-h-11 cursor-pointer py-2 font-bold text-ink">
                  Studio tranh minh họa sạch chữ (V2)
                </summary>
                <div className="mt-4">
                  <PageIllustrationStudio
                    actorRole="admin"
                    autoLoad={illustrationStudioOpen}
                    bookId={bookId}
                    canonicalText={draftText}
                    compact
                    pageId={pageId}
                    pageNumber={image.page_number}
                    wordBboxes={words.map((word) => [...word.bbox])}
                  />
                </div>
              </details>
            </div>

            {/* Tab 5: Lịch sử Revision + Diagnostics + Original OCR */}
            <div
              aria-labelledby="ocr-workbench-tab-history"
              className={activeTab === "history" ? "space-y-4" : "hidden"}
              id="ocr-workbench-panel-history"
              role="tabpanel"
            >
              <section className="space-y-4 rounded-xl border border-border bg-white p-4 shadow-2xs sm:p-5">
                <h2 className="text-base font-extrabold text-ink">
                  {t("ocrReview.revisionsPanel.heading")}
                </h2>

                <div className="grid gap-2">
                  {history.map((revision) => (
                    <button
                      className={cn(
                        "flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-start transition-colors",
                        revision.page_revision_id === detail.page_revision_id
                          ? "border-primary bg-sky/40 ring-1 ring-primary/30"
                          : "border-border bg-white hover:bg-surface-subtle/60",
                      )}
                      disabled={busy !== null}
                      key={revision.page_revision_id}
                      onClick={() =>
                        void chooseRevision(revision.page_revision_id)
                      }
                      type="button"
                    >
                      <span className="text-sm font-extrabold text-ink">
                        Bản R{formatNumber(revision.revision_no)}
                        {revision.is_current_verified ? (
                          <span className="ms-1.5 text-xs font-semibold text-primary">
                            {t("ocrReview.revisionsPanel.currentSuffix")}
                          </span>
                        ) : null}
                      </span>
                      <AdminStatusBadge status={revision.verification_status} />
                    </button>
                  ))}
                </div>

                <div className="space-y-2.5 border-t border-border pt-4">
                  <label
                    className="grid gap-1.5 text-xs font-bold text-ink"
                    htmlFor="replacement-page-image"
                  >
                    {t("ocrReview.revisionsPanel.reuploadLabel")}
                    <input
                      accept="image/jpeg,image/png,image/webp"
                      className="block w-full rounded-control border border-border bg-white px-3 py-2 text-xs file:me-2 file:rounded file:border-0 file:bg-sky file:px-2.5 file:py-1 file:text-xs file:font-bold file:text-primary-hover"
                      disabled={
                        busy !== null || detail.lifecycle_status !== "ACTIVE"
                      }
                      id="replacement-page-image"
                      onChange={(event) =>
                        setReplacementFile(event.target.files?.[0] ?? null)
                      }
                      type="file"
                    />
                  </label>
                  {replacementFile ? (
                    <p className="text-xs text-muted">
                      {t("ocrReview.revisionsPanel.selectedFile", {
                        fileName: replacementFile.name,
                      })}
                    </p>
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      disabled={
                        busy !== null ||
                        !replacementFile ||
                        detail.lifecycle_status !== "ACTIVE"
                      }
                      isLoading={busy === "reupload"}
                      onClick={() => void replaceImageAndReprocess()}
                      size="admin"
                      type="button"
                      variant="secondary"
                    >
                      <RefreshCw
                        aria-hidden="true"
                        className="size-3.5 shrink-0"
                      />
                      {t("ocrReview.revisionsPanel.reuploadBtn")}
                    </Button>
                    <Button
                      disabled={
                        busy !== null || detail.lifecycle_status !== "ACTIVE"
                      }
                      isLoading={busy === "reprocess"}
                      onClick={() => void reprocess()}
                      size="admin"
                      type="button"
                      variant="outline"
                    >
                      <RotateCcw
                        aria-hidden="true"
                        className="size-3.5 shrink-0"
                      />
                      {t("ocrReview.revisionsPanel.reprocessBtn")}
                    </Button>
                    <Button
                      disabled={busy !== null}
                      onClick={() => void load()}
                      size="admin"
                      type="button"
                      variant="outline"
                    >
                      <RefreshCw
                        aria-hidden="true"
                        className="size-3.5 shrink-0"
                      />
                      {t("ocrReview.revisionsPanel.reloadDataBtn")}
                    </Button>
                  </div>
                  {busy === "reprocess" || busy === "reupload" ? (
                    <AiProgressBar
                      active
                      elapsedSeconds={reprocessBarProgress.elapsedSeconds}
                      label={
                        reprocessBarProgress.stageLabel ??
                        tCommon("aiProgress.ocrExtracting")
                      }
                      percent={reprocessBarProgress.percent}
                      size="sm"
                      testId="ocr-review-reprocess-progress"
                    />
                  ) : null}
                </div>
              </section>

              {/* Original Immutable OCR & Runtime Diagnostics cleanly housed here */}
              <details className="rounded-xl border border-border bg-white p-4 shadow-2xs">
                <summary className="cursor-pointer text-xs font-extrabold text-ink">
                  {t("ocrReview.originalOcr.heading")}
                </summary>
                {detail.original_ocr_text ? (
                  <p
                    className="viread-learning-content mt-2 whitespace-pre-wrap text-xs leading-6 text-ink"
                    dir="ltr"
                    lang="vi"
                  >
                    {detail.original_ocr_text}
                  </p>
                ) : (
                  <p className="mt-2 whitespace-pre-wrap text-xs leading-6 text-muted">
                    {t("ocrReview.originalOcr.missingSnapshot")}
                  </p>
                )}
              </details>

              <details className="rounded-xl border border-border bg-white p-4 shadow-2xs">
                <summary className="cursor-pointer text-xs font-extrabold text-ink">
                  {t("ocrReview.diagnostics.heading")}
                </summary>
                <section
                  aria-label={t("ocrReview.diagnostics.ariaLabel")}
                  className="mt-2.5"
                >
                  <p className="text-xs font-semibold text-ink">
                    {runtimeEvidence.verified ||
                    runtimeEvidence.modelInferenceStatus === "healthy"
                      ? "Mô hình nhận diện đang hoạt động"
                      : "Cần kiểm tra mô hình"}
                  </p>
                  {!runtimeEvidence.verified ? (
                    <p className="mt-1 text-xs text-muted">
                      {t("ocrReview.diagnostics.unverifiedRuntimeWarning")}
                    </p>
                  ) : null}
                </section>
              </details>
            </div>

            {/* Manual tools remain available in the safety panel, never a step in automatic review. */}
            {verified || activeTab === "safety" || hasLocalEdits ? (
              <div className="sticky bottom-20 z-20 rounded-xl border border-border bg-white/95 p-3.5 shadow-md backdrop-blur-xs lg:bottom-3">
                <div className="flex flex-wrap items-center gap-2">
                  {verified ? (
                    <Button
                      disabled={
                        busy !== null ||
                        detail.lifecycle_status !== "ACTIVE" ||
                        !isCurrentVerifiedRevision
                      }
                      isLoading={busy === "edit"}
                      onClick={() => void createEditDraft()}
                      size="admin"
                      variant="secondary"
                    >
                      <Save aria-hidden="true" className="size-4 shrink-0" />
                      {t("ocrReview.draft.createDraftToEditBtn")}
                    </Button>
                  ) : (
                    <>
                      <Button
                        disabled={
                          busy !== null ||
                          detail.lifecycle_status !== "ACTIVE" ||
                          wordSyncError !== null
                        }
                        isLoading={busy === "save"}
                        onClick={() => void saveDraft()}
                        size="admin"
                        variant="outline"
                      >
                        <Save aria-hidden="true" className="size-4 shrink-0" />
                        {t("ocrReview.draft.saveDraftBtn")}
                      </Button>

                      {activeTab === "safety" && aiWorkflow?.proofread_text ? (
                        <Button
                          disabled={
                            busy !== null ||
                            !isLatest ||
                            Boolean(queuedOcrJob) ||
                            detail.lifecycle_status !== "ACTIVE" ||
                            words.length === 0 ||
                            wordSyncError !== null ||
                            candidateEditPending ||
                            workflowFinalApprovalBlocked ||
                            aiSuggestion !== null ||
                            (aiWorkflow !== null &&
                              [
                                "QUEUED",
                                "PROOFREADING",
                                "CHILD_SAFETY_SCANNING",
                              ].includes(aiWorkflow.status))
                          }
                          isLoading={busy === "verify" || busy === "ai_correct"}
                          onClick={() => void verifyRevision()}
                          size="admin"
                          type="button"
                          variant="primary"
                        >
                          {proofreadAudit ? (
                            <CheckCircle2
                              aria-hidden="true"
                              className="size-4 shrink-0"
                            />
                          ) : (
                            <Sparkles
                              aria-hidden="true"
                              className="size-4 shrink-0"
                            />
                          )}
                          {busy === "ai_correct"
                            ? t("ocrReview.draft.runningAiBtn")
                            : proofreadAudit || aiWorkflow?.proofread_text
                              ? t("ocrReview.draft.verifyFinalBtn")
                              : t("ocrReview.draft.confirmRunAiBtn")}
                        </Button>
                      ) : null}

                      {activeTab === "safety" &&
                      aiWorkflow?.proofread_text &&
                      workflowFinalApprovalBlocked ? (
                        <p
                          className="basis-full text-xs font-medium text-warning"
                          role="status"
                        >
                          {workflowHasHighRisk
                            ? t("ocrReview.draft.blockedHighSafety")
                            : workflowImageFlaggedUnsafe
                              ? t("ocrReview.draft.blockedUnsafeImage")
                              : pageCheckIncomplete
                                ? reviewHoldMessage()
                                : aiWorkflow.safety_status !== "CONFIRMED" &&
                                    !workflowCanAutoConfirmSafety
                                  ? t("ocrReview.draft.blockedIncompleteSafety")
                                  : t("ocrReview.draft.blockedStaleSafety")}
                        </p>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

function OcrRevisionStatus({
  status,
}: {
  status: AdminPageRevisionDetailDTO["verification_status"];
}) {
  return <AdminStatusBadge status={status} />;
}

function AdminOcrWordReviewPanel({
  backHref,
  bookTitle,
  busy,
  onAddWord,
  onComplete,
  onRemoveWord,
  onSelectWord,
  onUpdateBbox,
  onUpdateWord,
  pageNumber,
  revisionNo,
  selectedWord,
  status,
  wordSyncError,
  words,
}: {
  backHref: string;
  bookTitle: string;
  busy: boolean;
  onAddWord: () => void;
  onComplete: () => void;
  onRemoveWord: (wordIndex: number) => void;
  onSelectWord: (wordIndex: number) => void;
  onUpdateBbox: (wordIndex: number, coordinate: number, value: number) => void;
  onUpdateWord: (
    wordIndex: number,
    patch: Partial<AdminRevisionWordDTO>,
  ) => void;
  pageNumber: number;
  revisionNo: number;
  selectedWord: number | null;
  status: AdminPageRevisionDetailDTO["verification_status"];
  wordSyncError: string | null;
  words: readonly AdminRevisionWordDTO[];
}) {
  const t = useTranslations("admin");
  const { formatNumber } = useI18n();
  const selected =
    words.find((word) => word.word_index === selectedWord) ?? words[0] ?? null;
  const readOnly = status !== "NEEDS_REVIEW" || busy;

  return (
    <section className="mx-auto flex w-full max-w-[680px] flex-col gap-4">
      <AdminPageHeader
        actions={
          <ButtonLink href={backHref} size="admin" variant="outline">
            {t("ocrReview.bboxView.backBtn")}
          </ButtonLink>
        }
        badge={<OcrRevisionStatus status={status} />}
        description={t("ocrReview.bboxView.subtitle", {
          title: bookTitle,
          pageNumber: formatNumber(pageNumber),
          revisionNo: formatNumber(revisionNo),
        })}
        title={t("ocrReview.bboxView.heading")}
      />

      <Card className="gap-4 bg-white sm:p-6">
        <h2 className="text-2xl font-extrabold text-ink">
          {t("ocrReview.bboxView.sectionHeading")}
        </h2>
        <div
          aria-label={t("ocrReview.bboxView.mobileListAria")}
          className="grid max-h-[360px] gap-2.5 overflow-y-auto md:hidden"
        >
          {words.map((word) => {
            const isSelected = word.word_index === selected?.word_index;
            return (
              <div
                className={
                  isSelected
                    ? "rounded-control border border-primary bg-sky/50 p-3"
                    : "rounded-control border border-border bg-white p-3"
                }
                key={word.word_index}
              >
                <div className="mb-1.5 flex items-center justify-between gap-2 text-xs text-muted">
                  <span className="font-bold text-ink">
                    #{formatNumber(word.word_index)}
                  </span>
                  <span>
                    {t("ocrReview.bboxView.confidencePrefix")}{" "}
                    {word.ocr_confidence === null
                      ? t("common.emptyDash")
                      : getOcrScoreLabel(word, t)}
                  </span>
                </div>
                <input
                  aria-label={t("ocrReview.bboxView.mobileWordAria", {
                    num: formatNumber(word.word_index + 1),
                  })}
                  className="viread-learning-content min-h-12 w-full rounded-control border border-border bg-white px-3 text-sm font-semibold text-ink focus-visible:outline-2 focus-visible:outline-primary"
                  dir="ltr"
                  disabled={readOnly}
                  lang="vi"
                  onChange={(event) =>
                    onUpdateWord(word.word_index, {
                      text: event.target.value,
                    })
                  }
                  onFocus={() => onSelectWord(word.word_index)}
                  value={word.text}
                />
              </div>
            );
          })}
        </div>
        <div className="hidden md:block">
          <ResponsiveTable
            ariaLabel={t("ocrReview.bboxView.tableAria")}
            className="max-h-[360px] overflow-y-auto"
          >
            <table className="w-full border-collapse text-start text-sm">
              <thead className="sticky top-0 z-10 bg-sky text-primary-hover">
                <tr>
                  <th className="px-3 py-3 font-bold">
                    {t("ocrReview.bboxView.hashColumnLabel", undefined, "#")}
                  </th>
                  <th className="px-3 py-3 font-bold">
                    {t("ocrReview.bboxView.wordColumn")}
                  </th>
                  <th className="px-3 py-3 font-bold">
                    {t("ocrReview.bboxView.confidenceColumn")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {words.map((word) => {
                  const isSelected = word.word_index === selected?.word_index;
                  return (
                    <tr
                      className={
                        isSelected ? "bg-sky/50" : "border-b border-border"
                      }
                      key={word.word_index}
                    >
                      <td className="px-3 py-3">
                        {formatNumber(word.word_index)}
                      </td>
                      <td className="px-3 py-2">
                        <input
                          aria-label={t("ocrReview.bboxView.wordInputAria", {
                            num: formatNumber(word.word_index + 1),
                          })}
                          className="viread-learning-content min-h-9 w-full min-w-20 scroll-mt-12 bg-transparent text-ink outline-offset-2 focus-visible:outline-2 focus-visible:outline-primary"
                          dir="ltr"
                          disabled={readOnly}
                          lang="vi"
                          onChange={(event) =>
                            onUpdateWord(word.word_index, {
                              text: event.target.value,
                            })
                          }
                          onFocus={() => onSelectWord(word.word_index)}
                          value={word.text}
                        />
                      </td>
                      <td className="px-3 py-3">
                        {word.ocr_confidence === null
                          ? t("common.emptyDash")
                          : getOcrScoreLabel(word, t)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </ResponsiveTable>
        </div>

        {selected ? (
          <div className="grid gap-3 sm:grid-cols-2">
            {(["x", "y", "w", "h"] as const).map((label, coordinate) => (
              <label
                className="grid min-h-[72px] gap-1 rounded-control border border-border bg-white px-4 py-3 text-sm text-muted"
                key={label}
              >
                <span>{label}</span>
                <input
                  aria-label={t("ocrReview.bboxView.coordInputAria", {
                    axis: label,
                    num: formatNumber(selected.word_index + 1),
                  })}
                  className="min-h-6 w-full bg-transparent text-ink outline-offset-2 focus-visible:outline-2 focus-visible:outline-primary disabled:text-muted"
                  disabled={readOnly}
                  max="1"
                  min="0"
                  onChange={(event) =>
                    onUpdateBbox(
                      selected.word_index,
                      coordinate,
                      Number(event.target.value),
                    )
                  }
                  step="0.01"
                  type="number"
                  value={selected.bbox[coordinate].toFixed(2)}
                />
              </label>
            ))}
          </div>
        ) : (
          <p className="rounded-control bg-canvas p-4 text-sm text-muted">
            {t("ocrReview.bboxView.noWords")}
          </p>
        )}

        {wordSyncError ? (
          <StatusMessage tone="error">{wordSyncError}</StatusMessage>
        ) : null}

        <div className="flex flex-wrap gap-2">
          <Button
            disabled={readOnly}
            onClick={onAddWord}
            size="admin"
            variant="secondary"
          >
            {t("ocrReview.bboxView.addWord")}
          </Button>
          <Button
            disabled={readOnly || !selected}
            onClick={() => selected && onRemoveWord(selected.word_index)}
            size="admin"
            variant="destructive-outline"
          >
            {t("ocrReview.bboxView.deleteWord")}
          </Button>
        </div>
      </Card>

      <div>
        <Button onClick={onComplete} size="admin" variant="primary">
          {t("ocrReview.bboxView.finishReview")}
        </Button>
      </div>
    </section>
  );
}
