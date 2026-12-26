"use client";

import {
  Camera,
  ChevronLeft,
  ChevronRight,
  FileImage,
  Play,
  RefreshCw,
  Sparkles,
  VideoOff,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { Button, ButtonLink } from "@/components/common/button";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { useReadingSwipe } from "@/hooks/use-reading-swipe";
import { watchMatchedPage } from "@/lib/reading/recheck-open-book";
import {
  scanCameraFrameForBook,
  scanCameraFrameGlobal,
  type CameraPageMatchDTO,
  type CameraSpotlightLineDTO,
  type LocalOcrPageScanJobDTO,
} from "@/lib/api/page-match-service";
import { isServiceError } from "@/lib/api/service-error";
import { rememberCameraSubmission } from "@/lib/cache/scan-job-storage";
import { generateUuidV4 } from "@/lib/offline/offline-session-outbox";
import { deniesBookAccess } from "@/lib/offline/review-proof";
import {
  schedulePageScan,
  type PageCaptureHint,
} from "@/lib/reading/scan-page-stability";
import { reviewedCameraMatch } from "@/lib/reading/scan-verdict";
import { cn } from "@/lib/utils/cn";
import type { ReadingPageDTO } from "@/types/reading";

// Keep server notes and unverified line labels out of the child's UI state.
type ScanFeedback = Pick<
  CameraPageMatchDTO,
  "framing_valid" | "matched" | "confidence" | "page_quad"
> & {
  message: string;
  pageNumber?: number;
};

export interface CameraSpotlightOverlayProps {
  readonly spotlightLines: readonly CameraSpotlightLineDTO[];
  readonly pageQuad?: readonly (readonly [number, number])[] | null;
  readonly activeIndex: number;
  readonly onActiveIndexChange: (nextIndex: number) => void;
  readonly onProceedToReading?: () => void;
  readonly matchedPageNumber?: number | null;
}

export function CameraSpotlightOverlay({
  spotlightLines,
  pageQuad,
  activeIndex,
  onActiveIndexChange,
  onProceedToReading,
  matchedPageNumber,
}: CameraSpotlightOverlayProps) {
  const t = useTranslations("ocr");
  const { formatNumber } = useI18n();
  const guide = useRef<HTMLDivElement>(null);
  const safeIndex = Math.min(
    Math.max(0, activeIndex),
    spotlightLines.length - 1,
  );
  const canMove = spotlightLines.length > 1;
  function move(delta: -1 | 1) {
    const rtl =
      guide.current && getComputedStyle(guide.current).direction === "rtl";
    const next = safeIndex + (rtl ? -delta : delta);
    if (next < 0 || next >= spotlightLines.length) return;
    onActiveIndexChange(next);
  }
  const swipe = useReadingSwipe(move, canMove);
  if (spotlightLines.length === 0) return null;

  const activeLine = spotlightLines[safeIndex];
  const toSvgPoints = (pts: readonly (readonly [number, number])[]) =>
    pts.map(([x, y]) => `${x},${y}`).join(" ");

  const hasMap = spotlightLines.some((line) => line.points.length === 4);
  return (
    <div
      ref={guide}
      className="flex h-full min-h-0 touch-pan-y touch-pinch-zoom flex-col gap-3 bg-cream p-3 text-ink outline-offset-[-4px] focus-visible:outline-3 focus-visible:outline-primary sm:gap-5 sm:p-5"
      data-testid="camera-line-spotlight-overlay"
      role="group"
      aria-label={t("camera.spotlightModeOn")}
      tabIndex={canMove ? 0 : undefined}
      onKeyDown={(event) => {
        if (
          !canMove ||
          event.defaultPrevented ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey ||
          (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
        )
          return;
        event.preventDefault();
        // A button may become disabled when the first or last line is reached.
        event.currentTarget.focus({ preventScroll: true });
        move(event.key === "ArrowRight" ? 1 : -1);
      }}
    >
      <div className="flex shrink-0 items-center justify-between gap-2">
        <span className="rounded-full bg-teal-100 px-3 py-1.5 text-sm font-extrabold text-teal-950">
          {t("camera.spotlightLineBadge", {
            current: formatNumber(safeIndex + 1),
            total: formatNumber(spotlightLines.length),
          })}
        </span>
        {hasMap ? (
          <svg
            aria-hidden="true"
            className="h-12 w-10 shrink-0 rounded border border-teal-800/20 bg-white p-0.5 sm:h-16 sm:w-12"
            data-testid="camera-line-spotlight-svg"
            preserveAspectRatio="none"
            viewBox="0 0 1 1"
          >
            {pageQuad?.length === 4 ? (
              <polygon
                fill="#f0fdfa"
                points={toSvgPoints(pageQuad)}
                stroke="#669c97"
                strokeWidth="0.018"
              />
            ) : null}
            {spotlightLines.map((line, idx) =>
              line.points.length === 4 ? (
                <polygon
                  data-line-index={line.line_index}
                  data-spotlight-active={idx === safeIndex}
                  fill={idx === safeIndex ? "#0f766e" : "#bdd4cf"}
                  key={idx}
                  points={toSvgPoints(line.points)}
                  stroke={idx === safeIndex ? "#0f766e" : "none"}
                  strokeWidth="0.028"
                />
              ) : null,
            )}
          </svg>
        ) : null}
      </div>
      <div
        {...swipe}
        className="flex min-h-0 flex-1 flex-col"
        aria-live="polite"
        aria-atomic="true"
      >
        <p
          key={safeIndex}
          className="viread-learning-content my-auto overflow-y-auto rounded-xl border-s-4 border-teal-600 bg-white p-3 text-[1.5rem] leading-relaxed font-semibold text-ink [overflow-wrap:anywhere] sm:p-5 sm:text-3xl sm:leading-relaxed"
          dir="ltr"
          lang="vi"
        >
          {activeLine.text}
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {spotlightLines.length > 1 ? (
          <div className="grid w-full grid-cols-2 gap-2 sm:w-auto sm:flex-1">
            <Button
              className="min-h-12 w-full gap-1 px-1 text-sm"
              disabled={safeIndex <= 0}
              onClick={() => onActiveIndexChange(safeIndex - 1)}
              type="button"
              variant="secondary"
            >
              <ChevronLeft
                aria-hidden="true"
                className="viread-rtl-flip hidden size-5 min-[360px]:block"
              />
              {t("camera.spotlightPrevLine")}
            </Button>
            <Button
              className="min-h-12 w-full gap-1 px-1 text-sm"
              disabled={safeIndex >= spotlightLines.length - 1}
              onClick={() => onActiveIndexChange(safeIndex + 1)}
              type="button"
              variant="secondary"
            >
              {t("camera.spotlightNextLine")}
              <ChevronRight
                aria-hidden="true"
                className="viread-rtl-flip hidden size-5 min-[360px]:block"
              />
            </Button>
          </div>
        ) : null}
        {onProceedToReading ? (
          <Button
            className="min-h-12 w-full px-3 sm:w-auto"
            onClick={onProceedToReading}
            type="button"
          >
            {t("scanner.openMatchedPage", {
              page: formatNumber(matchedPageNumber ?? 1),
            })}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

interface CameraPreviewProps {
  children?: ReactNode;
  actorId?: string | null;
  childId?: string;
  bookId?: string;
  enableScanner?: boolean;
  manualCaptureOnly?: boolean;
  onPageDetected?: (page: ReadingPageDTO) => void;
  onBookPageDetected?: (
    bookId: string,
    page: ReadingPageDTO,
    confidence: number,
  ) => void;
  onCameraUnavailable?: () => void;
  onScanSubmitted?: (job: LocalOcrPageScanJobDTO) => void;
  onScanPending?: (pending: boolean) => void;
  pauseForReading?: boolean;
  onScanUnavailable?: (error: unknown) => void;
  onPickDeviceImage?: () => void;
}

export function CameraPreview({
  children,
  actorId,
  childId,
  bookId,
  enableScanner = false,
  manualCaptureOnly = false,
  onPageDetected,
  onBookPageDetected,
  onCameraUnavailable,
  onScanSubmitted,
  onScanPending,
  pauseForReading = false,
  onScanUnavailable,
  onPickDeviceImage,
}: CameraPreviewProps) {
  const { formatNumber } = useI18n();
  const t = useTranslations("ocr");
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const mountedRef = useRef(false);
  const scanAbortRef = useRef<AbortController | null>(null);
  const scanInFlightRef = useRef(false);
  const dispatchedReview = useRef<AbortController | null>(null);
  const readingDuringUpload = useRef(false);
  const hasCapturedRef = useRef(false);
  const autoScanPreferenceRef = useRef(!manualCaptureOnly);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const cameraRequestRef = useRef<Promise<MediaStream> | null>(null);
  const cameraEffectCountRef = useRef(0);
  const ignoreCameraEndedRef = useRef(false);
  const cameraSuspendedRef = useRef(false);

  const [cameraReady, setCameraReady] = useState(false);
  const [cameraDenied, setCameraDenied] = useState(false);
  const [cameraSuspended, setCameraSuspended] = useState(false);
  const [pageUnavailable, setPageUnavailable] = useState(false);
  const [cameraSessionNonce, setCameraSessionNonce] = useState(0);
  const [isScanning, setIsScanning] = useState(false);
  const [autoScan, setAutoScan] = useState(!manualCaptureOnly);
  const [captureHint, setCaptureHint] = useState<PageCaptureHint>(null);
  const [spotlightHoldMode, setSpotlightHoldMode] = useState(false);
  const [spotlightLineIndex, setSpotlightLineIndex] = useState(0);
  const [pendingMatchRedirect, setPendingMatchRedirect] =
    useState<ReturnType<typeof reviewedCameraMatch>>(null);
  const [scanResult, setScanResult] = useState<ScanFeedback | null>(null);
  const [ocrUnavailableBanner, setOcrUnavailableBanner] = useState<
    string | null
  >(null);
  const consecutiveErrorCountRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scanAbortRef.current?.abort();
      scanAbortRef.current = null;
      scanInFlightRef.current = false;
    };
  }, []);

  const stopCamera = useCallback(() => {
    const video = videoRef.current;
    const stream =
      cameraStreamRef.current ?? (video?.srcObject as MediaStream | null);
    ignoreCameraEndedRef.current = true;
    cameraStreamRef.current = null;
    if (video && video.srcObject === stream) {
      video.pause();
      video.srcObject = null;
    }
    stream?.getTracks().forEach((track) => track.stop());
    if (canvasRef.current) {
      canvasRef.current.width = 0;
      canvasRef.current.height = 0;
    }
    if (mountedRef.current) {
      setCameraReady(false);
      setCaptureHint(null);
    }
  }, []);

  useEffect(() => {
    if (!pauseForReading) return;
    // A captured image can still be checked without a live camera. Do not
    // restart it or take focus away if the response arrives during reading.
    readingDuringUpload.current = true;
    stopCamera();
  }, [pauseForReading, stopCamera]);

  // The server may already have accepted this photo. Losing a camera track
  // must not drop the receipt or arm another automatic capture. Account and
  // child changes still unmount this preview, aborting the request.
  const detachReview = useCallback(() => {
    const review = dispatchedReview.current;
    if (!review || review !== scanAbortRef.current || review.signal.aborted)
      return false;
    readingDuringUpload.current = true;
    stopCamera();
    return true;
  }, [stopCamera]);

  const suspendCamera = useCallback(() => {
    if (cameraSuspendedRef.current) return;
    // This must happen synchronously, including before a native file picker
    // opens. Desktop pickers do not necessarily trigger visibilitychange.
    cameraSuspendedRef.current = true;
    scanAbortRef.current?.abort();
    scanAbortRef.current = null;
    scanInFlightRef.current = false;
    onScanPending?.(false);
    setIsScanning(false);
    setAutoScan(false);
    setCameraSuspended(true);
    setPendingMatchRedirect(null);
    setScanResult(null);
    stopCamera();
  }, [onScanPending, stopCamera]);

  useEffect(() => {
    if (!actorId || !pendingMatchRedirect) return;
    return watchMatchedPage(
      actorId,
      pendingMatchRedirect.bookId,
      pendingMatchRedirect.page,
      () => {
        suspendCamera();
        setPageUnavailable(true);
      },
      childId,
    );
  }, [actorId, childId, pendingMatchRedirect, suspendCamera]);

  const resumeCamera = useCallback(() => {
    if (document.visibilityState === "hidden") return;
    readingDuringUpload.current = false;
    cameraSuspendedRef.current = false;
    setCameraSuspended(false);
    setPageUnavailable(false);
    setCameraDenied(false);
    setPendingMatchRedirect(null);
    setScanResult(null);
    setAutoScan(autoScanPreferenceRef.current);
    setCameraSessionNonce((prev) => prev + 1);
  }, []);

  useEffect(() => {
    if (!enableScanner) {
      cameraSuspendedRef.current = false;
      return;
    }
    if (cameraSuspendedRef.current) return;
    if (document.visibilityState === "hidden") {
      suspendCamera();
      return;
    }

    let active = true;
    cameraEffectCountRef.current += 1;

    let request = cameraRequestRef.current;
    if (!request) {
      if (!navigator.mediaDevices?.getUserMedia) {
        request = Promise.reject(new Error("Camera API unavailable"));
      } else {
        request = navigator.mediaDevices
          .getUserMedia({
            video: {
              facingMode: { ideal: "environment" },
              width: { ideal: 1920 },
              height: { ideal: 1440 },
            },
            audio: false,
          })
          .catch((err: unknown) => {
            if (
              err instanceof DOMException &&
              err.name === "OverconstrainedError" &&
              mountedRef.current &&
              cameraEffectCountRef.current > 0 &&
              !cameraSuspendedRef.current &&
              document.visibilityState !== "hidden"
            ) {
              return navigator.mediaDevices.getUserMedia({
                video: { facingMode: { ideal: "environment" } },
                audio: false,
              });
            }
            throw err;
          });
      }
      cameraRequestRef.current = request;
    }

    void request.then(
      (acquiredStream) => {
        // Strict Mode can share one pending request across effect lifetimes.
        // Only one listener should release a stream that nobody can use.
        const firstListener = cameraRequestRef.current === request;
        if (firstListener) cameraRequestRef.current = null;
        if (
          !mountedRef.current ||
          cameraSuspendedRef.current ||
          cameraEffectCountRef.current === 0 ||
          document.visibilityState === "hidden"
        ) {
          if (firstListener)
            acquiredStream.getTracks().forEach((track) => track.stop());
          return;
        }
        if (!active) return;
        const video = videoRef.current;
        const videoTrack = acquiredStream.getVideoTracks()[0];
        if (!video || !videoTrack || videoTrack.readyState !== "live") {
          acquiredStream.getTracks().forEach((track) => track.stop());
          setCameraReady(false);
          setCameraDenied(true);
          onCameraUnavailable?.();
          return;
        }

        cameraStreamRef.current = acquiredStream;
        hasCapturedRef.current = false;
        ignoreCameraEndedRef.current = false;
        videoTrack.addEventListener(
          "ended",
          () => {
            if (!active || ignoreCameraEndedRef.current || detachReview())
              return;
            scanAbortRef.current?.abort();
            scanAbortRef.current = null;
            scanInFlightRef.current = false;
            setIsScanning(false);
            setCameraDenied(true);
            stopCamera();
            onCameraUnavailable?.();
          },
          { once: true },
        );

        video.srcObject = acquiredStream;
        setCameraReady(true);
        setCameraDenied(false);
        setCameraSuspended(false);
      },
      () => {
        if (cameraRequestRef.current === request) {
          cameraRequestRef.current = null;
        }
        if (
          !active ||
          !mountedRef.current ||
          cameraSuspendedRef.current ||
          document.visibilityState === "hidden"
        )
          return;
        setCameraReady(false);
        setCameraDenied(true);
        onCameraUnavailable?.();
      },
    );

    return () => {
      active = false;
      cameraEffectCountRef.current = Math.max(
        0,
        cameraEffectCountRef.current - 1,
      );
      scanAbortRef.current?.abort();
      scanAbortRef.current = null;
      scanInFlightRef.current = false;
      if (cameraEffectCountRef.current === 0) stopCamera();
    };
  }, [
    cameraSessionNonce,
    detachReview,
    enableScanner,
    onCameraUnavailable,
    stopCamera,
    suspendCamera,
  ]);

  // Release camera tracks immediately when Android Activity enters background or tab hides,
  // while allowing an instant single-tap "Bật lại camera" recovery on return.
  useEffect(() => {
    if (!enableScanner) return;
    const onBackground = () => {
      if (!detachReview()) suspendCamera();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") onBackground();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("viread:android-background", onBackground);
    window.addEventListener("pagehide", onBackground);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener("viread:android-background", onBackground);
      window.removeEventListener("pagehide", onBackground);
    };
  }, [detachReview, enableScanner, suspendCamera]);

  const captureAndScan = useCallback(async () => {
    if (
      !enableScanner ||
      !videoRef.current ||
      !canvasRef.current ||
      scanInFlightRef.current ||
      isScanning ||
      !cameraReady ||
      cameraSuspendedRef.current ||
      document.visibilityState === "hidden" ||
      !mountedRef.current
    ) {
      return;
    }

    const video = videoRef.current;
    if (video.readyState < 2) return;

    scanInFlightRef.current = true;
    setCaptureHint(null);
    setIsScanning(true);
    const canvas = canvasRef.current;
    const rawW = video.videoWidth || 1200;
    const rawH = video.videoHeight || 1600;
    const maxEdge = 1800;
    const scale = Math.min(1, maxEdge / Math.max(rawW, rawH));
    canvas.width = Math.max(1, Math.round(rawW * scale));
    canvas.height = Math.max(1, Math.round(rawH * scale));

    const ctx = canvas.getContext("2d");
    if (!ctx) {
      scanInFlightRef.current = false;
      setIsScanning(false);
      return;
    }

    try {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    } catch {
      // The video can lose its current frame on suspension or camera switch.
      scanInFlightRef.current = false;
      setIsScanning(false);
      return;
    }
    hasCapturedRef.current = true;

    scanAbortRef.current?.abort();
    const controller = new AbortController();
    scanAbortRef.current = controller;
    let clearSubmission: (() => void) | undefined;

    try {
      const blob = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob(resolve, "image/jpeg", 0.88);
      });
      if (!mountedRef.current || controller.signal.aborted) return;

      // The uploaded frame locates a page. Never retain its pixels as a
      // reading surface, even if most of the picture resembles a known page.
      canvas.width = canvas.height = 0;
      if (!blob) return;
      const review =
        onScanSubmitted && actorId && childId
          ? { childId, submissionId: generateUuidV4() }
          : undefined;
      const reviewChildId = review?.childId;
      if (review && actorId) {
        dispatchedReview.current = controller;
        clearSubmission = rememberCameraSubmission(
          actorId,
          review.childId,
          bookId,
          review.submissionId,
        );
        onScanPending?.(true);
      }
      const response = bookId
        ? await scanCameraFrameForBook(bookId, blob, controller.signal, review)
        : await scanCameraFrameGlobal(blob, controller.signal, review);
      if (!mountedRef.current || controller.signal.aborted) return;
      clearSubmission?.();

      consecutiveErrorCountRef.current = 0;
      setOcrUnavailableBanner(null);

      if (response.status_code === "SCAN_SUBMITTED" || response.scan_job) {
        // Stop before handing off to the existing poller. A delayed response
        // or a new preview must never schedule a second upload of this page.
        suspendCamera();
        const job = response.scan_job;
        if (
          response.status_code === "SCAN_SUBMITTED" &&
          reviewChildId &&
          onScanSubmitted &&
          job?.job_id.trim() &&
          job.child_id === reviewChildId &&
          (job.book_id ?? null) === (bookId ?? null) &&
          response.framing_valid &&
          !response.matched &&
          !response.matched_page &&
          !response.review_status &&
          !response.exact_image &&
          !response.book_id &&
          !response.spotlight_lines?.length &&
          !response.page_quad &&
          !response.homography_matrix &&
          response.confidence === 0
        ) {
          onScanSubmitted(job);
        } else {
          setPageUnavailable(true);
          onScanUnavailable?.(null);
        }
        return;
      }
      // A hidden page may accept an owned job ID, never a reading surface.
      if (document.hidden) {
        suspendCamera();
        return;
      }
      if (response.matched) {
        const match = reviewedCameraMatch(response, bookId);
        if (!match || !actorId) {
          suspendCamera();
          setPageUnavailable(true);
          onScanUnavailable?.(null);
          return;
        }
        setScanResult({
          matched: true,
          framing_valid: true,
          confidence: match.confidence,
          pageNumber: match.page.page_number,
          page_quad: response.page_quad,
          message: t("camera.matchedOverlay", {
            page: formatNumber(match.page.page_number),
          }),
        });
        setSpotlightLineIndex(0);
        setAutoScan(false);
        stopCamera();
        if (spotlightHoldMode || readingDuringUpload.current) {
          setPendingMatchRedirect(match);
        } else {
          onPageDetected?.(match.page);
          onBookPageDetected?.(match.bookId, match.page, match.confidence);
        }
      } else if (
        response.status_code === "MATCHED" ||
        response.exact_image ||
        (reviewChildId && response.framing_valid) ||
        response.matched_page ||
        response.review_status ||
        response.spotlight_lines?.length
      ) {
        suspendCamera();
        setPageUnavailable(true);
        onScanUnavailable?.(null);
      } else {
        if (readingDuringUpload.current) {
          suspendCamera();
          onScanUnavailable?.(null);
          return;
        }
        const code = response.status_code;
        setScanResult({
          matched: false,
          framing_valid: response.framing_valid,
          confidence: 0,
          message:
            code === "TOO_DARK"
              ? t("camera.moreLight")
              : code === "TOO_BLURRY" || code === "LOW_CONFIDENCE"
                ? t("camera.holdBook")
                : code === "FRAME_OK"
                  ? t("camera.holdSteadyOverlay")
                  : t("camera.alignGuideStatus"),
        });
      }
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted) {
        return;
      }
      // A lookup can return 404 while the server is still committing the
      // upload. A later authorized restore can resolve the same receipt.
      if (
        !isServiceError(error) ||
        ![0, 404, 408, 502, 503, 504].includes(error.status)
      )
        clearSubmission?.();
      if (onScanSubmitted && onScanUnavailable) {
        // A timeout may already have created a durable job on the server.
        suspendCamera();
        onScanUnavailable(error);
        return;
      }
      if (
        isServiceError(error) &&
        (deniesBookAccess(error.status) ||
          (error.status >= 200 && error.status < 300))
      ) {
        // A retired, held or unauthorized page cannot be repaired by
        // automatically uploading more camera frames.
        suspendCamera();
        setPageUnavailable(true);
        return;
      }
      consecutiveErrorCountRef.current += 1;
      const serviceUnavailable =
        isServiceError(error) &&
        (error.status === 503 ||
          error.status === 504 ||
          error.status === 502 ||
          error.status === 429);
      if (serviceUnavailable || consecutiveErrorCountRef.current >= 3) {
        setAutoScan(false);
        setOcrUnavailableBanner(
          isServiceError(error) && error.status === 504
            ? t("scanner.workerUnreachableBannerTitle")
            : t("scanner.workerOfflineBannerTitle"),
        );
        setScanResult(null);
      } else {
        setScanResult({
          framing_valid: false,
          matched: false,
          message: t("camera.connectingMessage"),
          confidence: 0,
        });
      }
    } finally {
      if (dispatchedReview.current === controller)
        dispatchedReview.current = null;
      if (mountedRef.current && scanAbortRef.current === controller) {
        onScanPending?.(false);
        scanAbortRef.current = null;
        scanInFlightRef.current = false;
        setIsScanning(false);
      }
    }
  }, [
    actorId,
    bookId,
    cameraReady,
    childId,
    enableScanner,
    formatNumber,
    isScanning,
    onBookPageDetected,
    onPageDetected,
    onScanSubmitted,
    onScanPending,
    onScanUnavailable,
    spotlightHoldMode,
    stopCamera,
    suspendCamera,
    t,
  ]);

  // Sequential non-overlapping auto-scan loop: schedules the next capture ONLY after
  // any in-flight scan has completed and settled, eliminating overlapping frame spam.
  useEffect(() => {
    if (
      !enableScanner ||
      !autoScan ||
      !cameraReady ||
      cameraSuspended ||
      isScanning ||
      scanResult?.matched
    ) {
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    return schedulePageScan(
      video,
      !hasCapturedRef.current,
      captureAndScan,
      (hint) => {
        setCaptureHint(hint);
        if (hint === "manual") {
          // A retry after a service error must not restart automatic uploads.
          autoScanPreferenceRef.current = false;
          setAutoScan(false);
        }
      },
    );
  }, [
    autoScan,
    cameraReady,
    cameraSuspended,
    captureAndScan,
    enableScanner,
    isScanning,
    scanResult?.matched,
  ]);

  if (!enableScanner) {
    return (
      <section
        aria-label={t("camera.mockPreviewAria")}
        className="relative flex min-h-0 w-full items-center justify-center rounded-card bg-desk p-4 sm:flex-1 sm:p-8"
      >
        <div className="end-3 top-3 absolute z-20 inline-flex items-center gap-2 rounded-control bg-white/90 px-3 py-2 text-[13px] font-semibold text-muted sm:end-5 sm:top-5">
          <VideoOff aria-hidden="true" className="size-4" />
          <span className="hidden sm:inline">
            {t("camera.mockBadgeDesktop")}
          </span>
          <span className="sr-only sm:hidden">{t("camera.mockBadgeSr")}</span>
        </div>
        {children}
      </section>
    );
  }

  const isFrameValid = scanResult?.framing_valid ?? false;
  const isMatched = scanResult?.matched ?? false;
  const liveHint = captureHint === "manual" || (autoScan && captureHint);

  return (
    <section
      aria-label={t("camera.frameRegionAria")}
      className="relative flex w-full flex-col gap-4 rounded-card bg-desk p-3 sm:p-6"
    >
      {/* Thanh trạng thái hướng dẫn bé đặt sách */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-control bg-cream px-3.5 py-2.5 sm:px-4 sm:py-3">
        <p className="text-sm font-semibold text-ink sm:text-body">
          {liveHint
            ? t("camera.frameBoxLabel")
            : pageUnavailable
              ? t("camera.invalidPageInfo")
              : cameraSuspended
                ? t("camera.pausedStatus")
                : (scanResult?.message ?? t("camera.alignGuideStatus"))}
        </p>

        {scanResult &&
        !cameraSuspended &&
        !liveHint &&
        (isMatched || autoScan) ? (
          <span
            className={cn(
              "rounded-control px-3 py-1 text-xs font-semibold sm:text-[14px]",
              isMatched
                ? "bg-white text-success-ink"
                : isFrameValid
                  ? "bg-white text-primary"
                  : "bg-white text-muted",
            )}
          >
            {isMatched
              ? t("camera.matchedConfidence", {
                  page: formatNumber(scanResult.pageNumber ?? 0),
                  confidence: Math.round(scanResult.confidence * 100),
                })
              : isFrameValid
                ? t("camera.alignedFindingPage")
                : t("camera.notAligned")}
          </span>
        ) : null}
      </div>

      {isScanning && !cameraSuspended && !onScanPending ? (
        <div className="rounded-control border border-primary/20 bg-white px-3.5 py-2">
          <p role="status" data-testid="camera-scan-progress">
            {t("camera.scanningBadge")}
          </p>
        </div>
      ) : null}

      {ocrUnavailableBanner && !cameraSuspended ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-control border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-sm text-amber-950"
          data-testid="camera-ocr-unavailable-banner"
          role="status"
        >
          <p className="font-semibold">{ocrUnavailableBanner}</p>
          <Button
            className="min-h-11 w-full sm:w-auto"
            disabled={!cameraReady || isScanning}
            onClick={() => {
              consecutiveErrorCountRef.current = 0;
              setOcrUnavailableBanner(null);
              setAutoScan(autoScanPreferenceRef.current);
              void captureAndScan();
            }}
            size="compact"
            type="button"
            variant="secondary"
          >
            <RefreshCw aria-hidden="true" className="size-4" />
            {t("camera.retryScan")}
          </Button>
        </div>
      ) : null}

      {/* Portrait-first trên điện thoại (aspect-[3/4]), ngang trên màn hình rộng (sm:aspect-[16/10]) */}
      <div
        data-testid="scanner-camera-viewport"
        className={cn(
          "relative w-full overflow-hidden rounded-card bg-ink",
          pendingMatchRedirect
            ? "h-[clamp(24rem,56dvh,28rem)] sm:h-[clamp(21rem,44dvh,25rem)]"
            : "aspect-[3/4] sm:aspect-[16/10]",
        )}
      >
        {cameraSuspended ? (
          <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center text-white">
            <Camera aria-hidden="true" className="size-11 text-sky" />
            <p className="text-lg font-extrabold sm:text-[20px]">
              {pageUnavailable
                ? t("scanner.cameraOffTitle")
                : t("camera.pausedTitle")}
            </p>
            {pageUnavailable ? (
              <ButtonLink href="/books" className="min-h-12">
                {t("scanner.chooseBookFromLibrary")}
              </ButtonLink>
            ) : (
              <p className="max-w-md text-sm text-white/85 sm:text-body">
                {t("camera.pausedBody")}
              </p>
            )}
            <Button
              className="min-h-12 w-full max-w-[260px]"
              onClick={resumeCamera}
            >
              <Play aria-hidden="true" className="size-4" />
              {t("camera.resumeCamera")}
            </Button>
          </div>
        ) : cameraDenied ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-white">
            <VideoOff aria-hidden="true" className="size-10 text-muted" />
            <p className="text-lg font-semibold sm:text-[20px]">
              {t("camera.deniedTitle")}
            </p>
            <p className="max-w-md text-sm text-white/80 sm:text-body">
              {t("camera.deniedBody")}
            </p>
            <Button
              className="mt-1 min-h-12 w-full max-w-[260px]"
              onClick={resumeCamera}
              variant="secondary"
            >
              {t("camera.retryCamera")}
            </Button>
          </div>
        ) : pendingMatchRedirect ? (
          <CameraSpotlightOverlay
            activeIndex={spotlightLineIndex}
            matchedPageNumber={pendingMatchRedirect.page.page_number}
            onActiveIndexChange={setSpotlightLineIndex}
            onProceedToReading={
              onPageDetected || onBookPageDetected
                ? () => {
                    onPageDetected?.(pendingMatchRedirect.page);
                    onBookPageDetected?.(
                      pendingMatchRedirect.bookId,
                      pendingMatchRedirect.page,
                      pendingMatchRedirect.confidence,
                    );
                  }
                : undefined
            }
            pageQuad={scanResult?.page_quad}
            spotlightLines={pendingMatchRedirect.lines}
          />
        ) : (
          <>
            <video
              ref={videoRef}
              autoPlay
              muted
              playsInline
              className="h-full w-full object-cover"
            />

            {/* Khung căn chỉnh sách 4 góc (Portrait-friendly Framing Guide Overlay) */}
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4 sm:p-8">
              <div
                className={cn(
                  "relative flex h-[86%] w-[86%] flex-col justify-between rounded-card border-2 border-dashed p-3 transition-colors sm:h-[80%] sm:w-[78%] sm:p-4",
                  isMatched
                    ? "border-success-ink bg-white/10"
                    : isFrameValid
                      ? "border-primary bg-white/5"
                      : "border-white/80 bg-black/15",
                )}
              >
                {/* 4 dấu góc sắc nét định vị trang sách */}
                <span className="absolute -left-0.5 -top-0.5 size-5 rounded-tl-md border-l-4 border-t-4 border-white" />
                <span className="absolute -right-0.5 -top-0.5 size-5 rounded-tr-md border-r-4 border-t-4 border-white" />
                <span className="absolute -bottom-0.5 -left-0.5 size-5 rounded-bl-md border-b-4 border-l-4 border-white" />
                <span className="absolute -bottom-0.5 -right-0.5 size-5 rounded-br-md border-b-4 border-r-4 border-white" />

                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="rounded-control bg-white/92 px-2.5 py-1 text-xs font-bold text-ink shadow">
                    {t("camera.frameBoxLabel")}
                  </span>
                  {isScanning ? (
                    <span className="inline-flex items-center gap-1.5 rounded-control bg-primary px-2.5 py-1 text-xs font-bold text-white shadow">
                      <Sparkles
                        aria-hidden="true"
                        className="size-3.5 animate-spin"
                      />
                      {t("camera.scanningBadge")}
                    </span>
                  ) : null}
                </div>

                <div
                  className="mx-auto rounded-control bg-black/75 px-3 py-1.5 text-center text-sm font-semibold text-white sm:text-base"
                  role="status"
                  aria-atomic="true"
                  data-testid="camera-page-guidance"
                >
                  {liveHint
                    ? t(
                        captureHint === "manual"
                          ? "camera.manualOnly"
                          : captureHint === "light"
                            ? "camera.moreLight"
                            : "camera.keepStill",
                      )
                    : isMatched
                      ? t("camera.matchedOverlay", {
                          page: formatNumber(scanResult?.pageNumber ?? 0),
                        })
                      : isFrameValid
                        ? t("camera.holdSteadyOverlay")
                        : t("camera.alignCornersOverlay")}
                </div>
              </div>
            </div>
          </>
        )}
        <canvas ref={canvasRef} className="hidden" />
      </div>

      {/* Thanh nút điều khiển Camera chuẩn thao tác ngón cái trên điện thoại */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {!pendingMatchRedirect ? (
          <>
            <Button
              className="min-h-14 w-full"
              disabled={!cameraReady || cameraSuspended || isScanning}
              isLoading={isScanning}
              onClick={() => void captureAndScan()}
            >
              <Camera aria-hidden="true" className="size-5" />
              {t("camera.captureAndScan")}
            </Button>

            <Button
              className="min-h-14 w-full"
              disabled={!cameraReady || cameraSuspended}
              aria-pressed={autoScan}
              onClick={() => {
                autoScanPreferenceRef.current = !autoScan;
                setCaptureHint(null);
                setAutoScan(autoScanPreferenceRef.current);
              }}
              variant="secondary"
            >
              {autoScan ? t("camera.autoScanOn") : t("camera.autoScanOff")}
            </Button>
          </>
        ) : null}
        <Button
          aria-pressed={pendingMatchRedirect ? undefined : spotlightHoldMode}
          disabled={isScanning}
          className="min-h-12 w-full sm:col-span-2"
          data-testid="toggle-spotlight-hold-btn"
          onClick={() => {
            if (pendingMatchRedirect) resumeCamera();
            else setSpotlightHoldMode((prev) => !prev);
          }}
          type="button"
          variant="quiet"
        >
          <Sparkles aria-hidden="true" className="size-4 text-primary" />
          {pendingMatchRedirect
            ? t("camera.resumeCamera")
            : spotlightHoldMode
              ? t("camera.spotlightModeOn")
              : t("camera.spotlightModeOff")}
        </Button>

        {onPickDeviceImage ? (
          <Button
            className="min-h-12 w-full sm:col-span-2"
            disabled={isScanning && !!onScanSubmitted}
            onClick={() => {
              suspendCamera();
              onPickDeviceImage();
            }}
            variant="secondary"
          >
            <FileImage aria-hidden="true" className="size-5" />
            {t("camera.fallbackUploadAction")}
          </Button>
        ) : null}
      </div>
    </section>
  );
}
