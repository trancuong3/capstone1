"use client";

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { ArrowLeft, AudioLines, FileMusic, Upload } from "lucide-react";
import { AssistantHeaderSlot } from "@/components/layout/assistant-header-slot";
import { useOnDeviceLyrics } from "./use-on-device-lyrics";
import { PreviewLyric } from "./preview-lyric";
import { withLocalReviewHints } from "@/lib/karaoke/local-review";
import { useRouter } from "next/navigation";
import { AdminPageHeader } from "@/components/admin/admin-ui";
import {
  KaraokeConfirmModal,
  type KaraokeConfirmRequest,
} from "@/components/admin/karaoke/karaoke-confirm-modal";
import {
  karaokeInputClass,
  karaokeTextareaClass,
} from "@/components/admin/karaoke/song-metadata-form";
import { AiProgressBar } from "@/components/common/ai-progress-bar";
import { Button, ButtonLink } from "@/components/common/button";
import { Card } from "@/components/common/card";
import { StatusMessage } from "@/components/common/status-message";
import { useAdminKaraoke } from "@/components/karaoke/karaoke-services-provider";
import { useTranslations } from "@/hooks/use-i18n";
import { karaokeErrorMessage } from "@/lib/api/admin-karaoke-service";
import {
  createKaraokeSimpleImportService,
  type FlaggedLyricLine,
  type KaraokeSimpleImportService,
  type SimpleAudioType,
  type SimpleImportResult,
  type SimplePipelineLifecycleState,
  type SimpleProcessingStatus,
} from "@/lib/api/karaoke-simple-import-service";
import { isServiceError } from "@/lib/api/service-error";
import {
  classifyAudioFile,
  type AudioClassificationResult,
} from "@/lib/karaoke/audio-type-classifier";
import { importLyrics, MAX_LYRICS_BYTES } from "@/lib/karaoke/lyrics-import";
import {
  activeLyricIndex,
  applyTapStartsToLyrics,
  formatKaraokeTime,
  formatLyricTimestamp,
  timingIssues,
} from "@/lib/karaoke/lyrics-timeline";
import {
  canonicalLyricText,
  syllableIssues,
} from "@/lib/karaoke/syllable-timing";
import {
  karaokeMetadataSchema,
  lyricsSchema,
  type AdminKaraokeDetail,
  type KaraokeLine,
  type KaraokeLyrics,
  type KaraokePreview,
} from "@/types/karaoke";

const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const CLIENT_CLASSIFICATION_TIMEOUT_MS = 8000;
const PIPELINE_POLL_INTERVAL_MS = 3000;

const ACTIVE_PIPELINE_STATES = new Set<SimplePipelineLifecycleState>([
  "QUEUED",
  "SEPARATING_AUDIO",
  "TRANSCRIBING_LYRICS",
  "ALIGNING_LYRICS",
  "ANALYZING_RHYTHM",
  "ANALYZING_MELODY",
]);

function currentUploadKey() {
  if (typeof window === "undefined") return null;
  const key = new URL(window.location.href).searchParams.get("upload");
  return key && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(key)
    ? key
    : null;
}

function parseQuickLyrics(
  raw: string,
  duration: number | null,
  requireLrc = false,
) {
  // A malformed timestamp must not silently become a line of plain text.
  const timed = requireLrc || /^\s*\[\d+\s*:/m.test(raw);
  const { lyrics } = importLyrics(raw, timed ? "lrc" : "txt", duration);
  if (timed && duration !== null && timingIssues(lyrics.lines, duration).length)
    throw new Error("LRC");
  return { lyrics, timed };
}

function mapQualityFlagsToFlaggedLines(
  status: SimpleProcessingStatus,
  lines: KaraokeLine[],
  reasonFallback: (messageKey: string) => string,
): FlaggedLyricLine[] {
  const seen = new Set<string>();
  const mapped: FlaggedLyricLine[] = [];
  for (const qFlag of status.quality_flags) {
    if (!qFlag.line_id || seen.has(qFlag.line_id)) continue;
    const idx = lines.findIndex((line) => line.id === qFlag.line_id);
    if (idx < 0) continue;
    seen.add(qFlag.line_id);
    const flagType =
      qFlag.message_key === "LYRIC_MISMATCH"
        ? "NEEDS_REVIEW"
        : "NEEDS_TIMING_CHECK";
    mapped.push({
      line_id: qFlag.line_id,
      line_index: idx,
      text: lines[idx].text,
      flag: flagType,
      reason: reasonFallback(qFlag.message_key),
    });
  }
  return mapped;
}

/**
 * Luồng nhập nhạc nhanh: chọn MP3 → tạo bản nháp → theo dõi phân tích → nghe duyệt → xuất bản.
 * Giữ receipt để có thể tiếp tục yêu cầu sau khi tải lại trang thay vì tạo bài trùng.
 */
export function KaraokeSimpleUploadScreen({
  simpleService,
  classifier = classifyAudioFile,
  onSwitchAdvanced,
  onSwitchWizard,
}: {
  simpleService?: KaraokeSimpleImportService;
  classifier?: typeof classifyAudioFile;
  onSwitchAdvanced?: (songId?: string) => void;
  onSwitchWizard?: () => void;
}) {
  const router = useRouter();
  const t = useTranslations("admin");
  const adminService = useAdminKaraoke();
  const importService = useMemo(
    () => simpleService ?? createKaraokeSimpleImportService(),
    [simpleService],
  );

  const defaultSourceNote = t("karaoke.simpleUpload.defaultSourceNote");
  const defaultUsageNote = t("karaoke.simpleUpload.defaultUsageNote");
  const unclearLyricReason = t("karaoke.review.flags.LYRIC_MISMATCH");

  // Step 1 state (MP3 selection + instant client classification)
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const replacementPicker = useRef<HTMLInputElement | null>(null);
  const replacementFile = useRef<File | null>(null);
  const localAudioUrl = useMemo(() => {
    if (
      !selectedFile ||
      typeof URL === "undefined" ||
      typeof URL.createObjectURL !== "function"
    ) {
      return null;
    }
    return URL.createObjectURL(selectedFile);
  }, [selectedFile]);
  const [dragActive, setDragActive] = useState(false);
  const [classifying, setClassifying] = useState(false);
  const [readingLyrics, setReadingLyrics] = useState(false);
  const lyricsRead = useRef<AbortController | null>(null);
  const [classification, setClassification] =
    useState<AudioClassificationResult | null>(null);
  const [audioTypeOverride, setAudioTypeOverride] = useState<
    SimpleAudioType | "AUTO"
  >("AUTO");
  const [step1Title, setStep1Title] = useState("");
  const [step1Author, setStep1Author] = useState("");
  const [step1MinGrade, setStep1MinGrade] = useState(1);
  const [step1MaxGrade, setStep1MaxGrade] = useState(5);
  const [step1LyricsText, setStep1LyricsText] = useState("");
  // Keep paired lyrics for a retry of this track only. A new selection starts with
  // the text deliberately entered in the options, never the previous sidecar.
  const [attachedLyrics, setAttachedLyrics] = useState("");
  const [autoTranscribe, setAutoTranscribe] = useState(true);
  const [enableBackgroundProcessing, setEnableBackgroundProcessing] =
    useState(true);

  // Import & Review (Steps 2–3) state
  const [importing, setImporting] = useState(false);
  const [imported, setImported] = useState<SimpleImportResult | null>(null);
  const [preview, setPreview] = useState<KaraokePreview | null>(null);
  const [previewUnavailable, setPreviewUnavailable] = useState(false);
  const [failedLocalUrl, setFailedLocalUrl] = useState<string | null>(null);
  const [waitingForPlayback, setWaitingForPlayback] = useState(false);
  const previewFailedDuringPublish = useRef(false);
  const [lyrics, setLyrics] = useState<KaraokeLyrics>({
    format_version: 1,
    lines: [],
  });
  const [flaggedLines, setFlaggedLines] = useState<FlaggedLyricLine[]>([]);
  const [inlineLyricsInput, setInlineLyricsInput] = useState("");

  // Optional background pipeline state
  const [processingStatus, setProcessingStatus] =
    useState<SimpleProcessingStatus | null>(null);
  const [processingBusy, setProcessingBusy] = useState(false);
  const [previewPlayed, setPreviewPlayed] = useState(false);
  const [previewLine, setPreviewLine] = useState(0);
  const [lastCheckedLine, setLastCheckedLine] = useState<string | null>(null);

  // Tap-to-sync mini-mode
  const [tapSyncActive, setTapSyncActive] = useState(false);
  const [tapIndex, setTapIndex] = useState(0);
  const [tapStarts, setTapStarts] = useState<number[]>([]);

  // Metadata is optional in the quick path. Publication requires a separate explicit action.
  const [title, setTitle] = useState("");
  const [author, setAuthor] = useState("");
  const [minGrade, setMinGrade] = useState(1);
  const [maxGrade, setMaxGrade] = useState(5);
  const [sourceNote, setSourceNote] = useState("");
  const [usageNote, setUsageNote] = useState("");

  // Publish & messages
  const [publishing, setPublishing] = useState(false);
  const [publishedDetail, setPublishedDetail] =
    useState<AdminKaraokeDetail | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [switchRequest, setSwitchRequest] =
    useState<KaraokeConfirmRequest | null>(null);
  const [savingForAdvanced, setSavingForAdvanced] = useState(false);
  const [draftConflict, setDraftConflict] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const referencePlayer = useRef<HTMLAudioElement | null>(null);
  const reviewClip = useRef<{
    audio: HTMLAudioElement;
    index: number;
    end: number;
    pausedAt?: number;
  } | null>(null);
  const [reference, setReference] = useState<{
    key: string;
    url: string;
  } | null>(null);
  const tapRegionRef = useRef<HTMLDivElement | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const pipelineRequestRef = useRef<AbortController | null>(null);
  const previewRequestRef = useRef<AbortController | null>(null);
  const classificationRequest = useRef<AbortController | null>(null);
  const handoffRequest = useRef<AbortController | null>(null);
  const savedDraft = imported?.song.draft;
  const draftMetadata = {
    title: title.trim(),
    author: author.trim(),
    source_note: sourceNote.trim(),
    usage_note: usageNote.trim(),
    min_grade: minGrade,
    max_grade: maxGrade,
  };
  const draftChanged = Boolean(
    savedDraft &&
    (draftMetadata.title !== savedDraft.title ||
      draftMetadata.author !== savedDraft.author ||
      draftMetadata.min_grade !== savedDraft.min_grade ||
      draftMetadata.max_grade !== savedDraft.max_grade ||
      draftMetadata.source_note !==
        (savedDraft.source_note?.trim() || defaultSourceNote) ||
      draftMetadata.usage_note !==
        (savedDraft.usage_note?.trim() || defaultUsageNote) ||
      JSON.stringify(lyrics) !== JSON.stringify(savedDraft.lyrics) ||
      inlineLyricsInput.trim() ||
      tapStarts.length),
  );
  // Yêu cầu cập nhật trạng thái có thể hoàn tất khi quản trị viên đang sửa lời. Giữ phần
  // sửa tại chỗ và báo xung đột nếu số phiên bản trên máy chủ đã tăng.
  const protectLocalDraft = useEffectEvent((serverRevision: number) => {
    if (handoffRequest.current) return true;
    if (draftChanged && serverRevision !== imported?.revision)
      setDraftConflict(true);
    return draftChanged;
  });

  useEffect(() => {
    return () => {
      previewRequestRef.current?.abort();
      lyricsRead.current?.abort();
      classificationRequest.current?.abort();
      classificationRequest.current = null;
      requestRef.current?.abort();
      pipelineRequestRef.current?.abort();
      handoffRequest.current?.abort();
    };
  }, []);

  // Pause preview / tap-sync audio when Android app or browser tab goes to background.
  useEffect(() => {
    function pauseAudioOnHide() {
      audioRef.current?.pause?.();
      referencePlayer.current?.pause?.();
    }
    function onVisibilityChange() {
      if (document.hidden) pauseAudioOnHide();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("viread:android-background", pauseAudioOnHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener(
        "viread:android-background",
        pauseAudioOnHide,
      );
    };
  }, []);

  useEffect(() => {
    if (!localAudioUrl) return;
    return () => {
      try {
        URL.revokeObjectURL(localAudioUrl);
      } catch {
        // Ignore already-revoked object URLs.
      }
    };
  }, [localAudioUrl]);

  const effectiveLifecycle: SimplePipelineLifecycleState =
    processingStatus?.lifecycle_state ??
    imported?.lifecycle_state ??
    "UPLOADED";
  const effectiveWorkerOnline =
    processingStatus?.worker_online ?? imported?.worker_online ?? false;
  const effectiveBpm = processingStatus?.bpm ?? imported?.bpm ?? null;
  const isPipelineRunning =
    Boolean(imported?.pending_analysis) ||
    ACTIVE_PIPELINE_STATES.has(effectiveLifecycle);
  const tCommon = useTranslations("common");
  const backendPipelinePct = processingStatus?.progress_pct;
  const loadDraftPreview = useCallback(
    (songId: string, revision: number, versionId: string) => {
      previewRequestRef.current?.abort();
      const controller = new AbortController();
      previewRequestRef.current = controller;
      setPreview(null);
      setPreviewUnavailable(false);
      const { signal } = controller;
      adminService
        .preview(songId, revision, versionId, signal)
        .then((loadedPreview) => {
          if (!signal?.aborted) setPreview(loadedPreview);
        })
        .catch(() => {
          if (!signal.aborted) setPreviewUnavailable(true);
        });
    },
    [adminService],
  );

  const draftFingerprint =
    imported?.song.processing_review?.current_content_fingerprint;
  const songIdForReference = imported?.song_id;
  const draftForReference = imported?.version_id;
  const revisionForReference = imported?.revision;
  const referenceKey = [
    songIdForReference,
    draftForReference,
    revisionForReference,
    draftFingerprint,
  ].join("/");
  const referenceUrl = reference?.key === referenceKey ? reference.url : null;
  useEffect(() => {
    if (
      !draftFingerprint ||
      !songIdForReference ||
      !draftForReference ||
      !revisionForReference ||
      !imported?.song.processing_review?.required ||
      !adminService.getDraftReferencePreview
    )
      return;
    const controller = new AbortController();
    const getReference = adminService.getDraftReferencePreview;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = () =>
      void getReference(
        songIdForReference,
        revisionForReference,
        draftForReference,
        draftFingerprint,
        controller.signal,
      )
        .then((ref) => {
          if (controller.signal.aborted) return;
          setReference({ key: referenceKey, url: ref.reference_audio_url });
          const lifetime =
            Date.parse(ref.reference_audio_url_expires_at) - Date.now();
          if (lifetime > 0)
            timer = setTimeout(refresh, Math.max(1000, lifetime * 0.8));
        })
        .catch(() => {
          if (!controller.signal.aborted) setReference(null);
        });
    refresh();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [
    referenceKey,
    adminService,
    draftFingerprint,
    songIdForReference,
    draftForReference,
    revisionForReference,
    imported?.song.processing_review?.required,
  ]);

  /** Nạp kết quả nhập nhạc vào màn hình duyệt, giữ đúng ID bài/bản nháp và thông tin cần kiểm tra. */
  const displayImport = useCallback(
    (result: SimpleImportResult, reviewIds?: readonly string[]) => {
      setImported(result);
      setLastCheckedLine(null);
      setDraftConflict(false);
      setError("");
      // Playback of another upload or draft is never a review of this version.
      setPreviewLine(0);
      reviewClip.current = null;
      if (result.published && result.song.published) {
        setPublishedDetail(result.song);
        setMinGrade(result.song.published.min_grade);
        setMaxGrade(result.song.published.max_grade);
        setNotice("");
        return;
      }
      setProcessingStatus(null);
      setPreviewPlayed(false);
      const draft = result.song.draft;
      setLyrics(draft?.lyrics ?? { format_version: 1, lines: [] });
      setFlaggedLines(
        withLocalReviewHints(result, unclearLyricReason, reviewIds),
      );
      setTitle(result.title);
      setAuthor(result.author);
      setMinGrade(draft?.min_grade ?? step1MinGrade);
      setMaxGrade(draft?.max_grade ?? step1MaxGrade);
      setSourceNote(draft?.source_note?.trim() || defaultSourceNote);
      setUsageNote(draft?.usage_note?.trim() || defaultUsageNote);
      setPublishedDetail(null);
      setTapSyncActive(false);
      setTapIndex(0);
      setTapStarts([]);
      setNotice("");

      loadDraftPreview(result.song_id, result.revision, result.version_id);
    },
    [
      defaultSourceNote,
      defaultUsageNote,
      unclearLyricReason,
      loadDraftPreview,
      step1MinGrade,
      step1MaxGrade,
    ],
  );

  const uploadIntent = useRef<string | null>(null);
  const [recovering, setRecovering] = useState(() =>
    Boolean(importService.resumeSimpleImport && currentUploadKey()),
  );
  const [recoveryBlocked, setRecoveryBlocked] = useState(false);
  const [recoveryAttempt, setRecoveryAttempt] = useState(0);
  const pendingAnalysis = imported?.pending_analysis;
  const hasImport = Boolean(imported);
  useEffect(() => {
    const resume = importService.resumeSimpleImport;
    if (
      !resume ||
      (hasImport && !pendingAnalysis) ||
      importing ||
      publishedDetail
    )
      return;
    const key = currentUploadKey();
    if (!key) return;
    uploadIntent.current = key;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const result = await resume!(key!, controller.signal);
        if (controller.signal.aborted) return;
        setRecoveryBlocked(false);
        if (hasImport && protectLocalDraft(result.revision)) return;
        displayImport(result);
        if (result.pending_analysis)
          timer = setTimeout(refresh, PIPELINE_POLL_INTERVAL_MS);
      } catch (err) {
        if (controller.signal.aborted) return;
        // An unresolved receipt may already own a draft. Do not offer a second
        // import until the server confirms there is no draft for this key.
        const missing = isServiceError(err) && err.status === 404;
        setRecoveryBlocked(!missing || hasImport);
        setError((previous) =>
          missing && previous ? previous : karaokeErrorMessage(err),
        );
      } finally {
        if (!controller.signal.aborted) setRecovering(false);
      }
    }
    timer = setTimeout(() => {
      setRecovering(!hasImport);
      void refresh();
    }, 0);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [
    displayImport,
    hasImport,
    recoveryAttempt,
    pendingAnalysis,
    importing,
    importService,
    publishedDetail,
  ]);

  const showAppliedDraft = useCallback(
    (applied: SimpleProcessingStatus) => {
      const updatedDraft = applied.song.draft;
      if (!updatedDraft) return;
      const updatedLyrics = updatedDraft.lyrics;
      const nextVersionId = updatedDraft.id;
      setProcessingStatus(applied);
      setDraftConflict(false);
      // Kết quả mới cần được nghe lại trước khi gửi lệnh xuất bản.
      setPreviewPlayed(false);
      setPreviewLine(0);
      reviewClip.current = null;
      setImported((prev) =>
        prev
          ? {
              ...prev,
              revision: applied.revision,
              version_id: nextVersionId,
              bpm: applied.bpm ?? prev.bpm,
              lifecycle_state: applied.lifecycle_state,
              worker_online: applied.worker_online,
              processing_queued: false,
              processing_job_id: applied.job_id ?? prev.processing_job_id,
              lyrics_line_count: updatedLyrics.lines.length,
              requires_lyrics_input: updatedLyrics.lines.length === 0,
              lyrics_source:
                prev.lyrics_source === "NONE" && updatedLyrics.lines.length
                  ? "LOCAL_TRANSCRIPTION"
                  : prev.lyrics_source,
              song: applied.song,
            }
          : prev,
      );
      setLyrics(updatedLyrics);
      setFlaggedLines(
        mapQualityFlagsToFlaggedLines(applied, updatedLyrics.lines, (key) =>
          t(`karaoke.review.flags.${key}`),
        ),
      );
      setNotice(t("karaoke.simpleUpload.pipelineAppliedNotice"));
      loadDraftPreview(applied.song_id, applied.revision, nextVersionId);
    },
    [loadDraftPreview, t],
  );

  // Poll background processing cleanly only while an asynchronous job is active.
  useEffect(() => {
    const songId = imported?.song_id;
    const getStatus = importService.getSimpleProcessingStatus;
    if (!songId || publishedDetail || typeof getStatus !== "function") return;
    const shouldPoll =
      processingStatus !== null
        ? ACTIVE_PIPELINE_STATES.has(processingStatus.lifecycle_state)
        : Boolean(imported.processing_queued);
    if (!shouldPoll) return;

    let stopped = false;
    let activeController: AbortController | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    async function pollOnce() {
      if (stopped || !songId || typeof getStatus !== "function") return;
      // Khi tab bị ẩn, hoãn lần hỏi trạng thái tiếp theo. Khi quay lại, kiểm tra lại tác vụ
      // của chính bài đang mở.
      if (typeof document !== "undefined" && document.hidden) {
        scheduleNext();
        return;
      }
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      try {
        const nextStatus = await getStatus(songId, controller.signal);
        if (stopped || controller.signal.aborted) return;
        if (
          nextStatus.job_status === "APPLIED" &&
          nextStatus.song.draft &&
          nextStatus.draft_version_id === nextStatus.song.draft.id
        ) {
          if (!protectLocalDraft(nextStatus.revision))
            showAppliedDraft(nextStatus);
          return;
        }
        // A failed job cannot authorize browser transcription by itself. Re-read
        // the upload receipt and reuse only the same untouched draft.
        const key = uploadIntent.current;
        if (
          nextStatus.job_status === "FAILED" &&
          nextStatus.song_id === songId &&
          nextStatus.draft_version_id === imported?.version_id &&
          nextStatus.revision === imported?.revision &&
          !nextStatus.can_apply &&
          !nextStatus.review_required &&
          imported?.processing_queued &&
          !imported.pending_analysis &&
          key &&
          importService.resumeSimpleImport
        ) {
          const latest = await importService
            .resumeSimpleImport(key, controller.signal)
            .catch(() => null);
          if (
            stopped ||
            controller.signal.aborted ||
            key !== uploadIntent.current
          )
            return;
          if (
            latest?.browser_transcription_allowed &&
            !latest.processing_queued &&
            !latest.pending_analysis &&
            latest.song_id === songId &&
            latest.version_id === imported.version_id &&
            latest.revision === imported.revision &&
            !protectLocalDraft(latest.revision)
          ) {
            displayImport(latest);
            return;
          }
        }
        setProcessingStatus(nextStatus);
        if (ACTIVE_PIPELINE_STATES.has(nextStatus.lifecycle_state)) {
          scheduleNext();
        }
      } catch (err) {
        if (stopped || controller.signal.aborted) return;
        if (
          isServiceError(err) &&
          (err.status === 401 || err.status === 403 || err.status === 404)
        ) {
          stopped = true;
          setError(karaokeErrorMessage(err));
          return;
        }
        scheduleNext();
      }
    }

    function scheduleNext() {
      if (stopped) return;
      if (timerId !== null) clearTimeout(timerId);
      timerId = setTimeout(() => {
        void pollOnce();
      }, PIPELINE_POLL_INTERVAL_MS);
    }

    function handleVisible() {
      if (typeof document !== "undefined" && !document.hidden && !stopped) {
        if (timerId !== null) clearTimeout(timerId);
        void pollOnce();
      }
    }

    scheduleNext();
    document.addEventListener("visibilitychange", handleVisible);
    return () => {
      stopped = true;
      if (timerId !== null) clearTimeout(timerId);
      activeController?.abort();
      document.removeEventListener("visibilitychange", handleVisible);
    };
  }, [
    importService,
    imported?.song_id,
    imported?.processing_queued,
    imported?.pending_analysis,
    imported?.version_id,
    imported?.revision,
    displayImport,
    processingStatus,
    publishedDetail,
    showAppliedDraft,
  ]);

  async function readLyricFile(file: File) {
    if (!/\.(txt|lrc)$/i.test(file.name) || !file.size)
      throw new Error(t("karaoke.simpleUpload.errors.lyricsFileUnreadable"));
    if (file.size > MAX_LYRICS_BYTES)
      throw new Error(t("karaoke.simpleUpload.errors.lyricsFileTooLarge"));
    let raw: string;
    try {
      raw = (await file.text()).trim().normalize("NFC");
    } catch {
      throw new Error(t("karaoke.simpleUpload.errors.lyricsFileUnreadable"));
    }
    if (!raw || raw.includes("\uFFFD"))
      throw new Error(t("karaoke.simpleUpload.errors.lyricsFileUnreadable"));
    return raw;
  }

  function validMp3(file: File) {
    if (!/\.mp3$/i.test(file.name))
      setError(t("karaoke.simpleUpload.errors.mp3Only"));
    else if (file.size <= 0)
      setError(t("karaoke.simpleUpload.errors.emptyFile"));
    else if (file.size > MAX_AUDIO_BYTES)
      setError(t("karaoke.simpleUpload.errors.maxAudioSize"));
    else return true;
    return false;
  }

  /** One selection can include the track and one sidecar in either order. */
  async function handleFileSelection(files: FileList | File[] | null) {
    if (
      !files?.length ||
      requestRef.current ||
      imported ||
      recovering ||
      recoveryBlocked ||
      lyricsRead.current
    )
      return;
    const batch = Array.from(files);
    const tracks = batch.filter((file) => /\.mp3$/i.test(file.name));
    const sidecars = batch.filter((file) => /\.(lrc|txt)$/i.test(file.name));
    const file = tracks[0];
    const sidecar = sidecars[0];
    classificationRequest.current?.abort();
    classificationRequest.current = null;
    setClassifying(false);
    setSelectedFile(null);
    setClassification(null);
    setAttachedLyrics("");
    setError("");
    setNotice("");
    if (
      !file ||
      tracks.length !== 1 ||
      sidecars.length > 1 ||
      batch.length !== 1 + sidecars.length
    ) {
      setError(t("karaoke.simpleUpload.errors.mp3Only"));
      return;
    }
    if (!validMp3(file)) return;
    if (step1MinGrade > step1MaxGrade) {
      setError(t("karaoke.simpleUpload.errors.invalidGradeRange"));
      return;
    }

    const controller = new AbortController();
    classificationRequest.current = controller;
    setClassifying(true);
    let raw = step1LyricsText.trim();
    try {
      if (sidecar) raw = await readLyricFile(sidecar);
      if (controller.signal.aborted) return;
      if (raw) {
        try {
          parseQuickLyrics(raw, null, /\.lrc$/i.test(sidecar?.name ?? ""));
        } catch {
          throw new Error(t("karaoke.simpleUpload.errors.lrcFormat"));
        }
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setClassifying(false);
      classificationRequest.current = null;
      setError(
        err instanceof Error
          ? err.message
          : t("karaoke.simpleUpload.errors.lyricsFileUnreadable"),
      );
      return;
    }
    if (
      selectedFile &&
      (file.name !== selectedFile.name ||
        file.size !== selectedFile.size ||
        file.lastModified !== selectedFile.lastModified)
    )
      uploadIntent.current = null;
    setSelectedFile(file);
    const ended = new Promise<null>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve(null), {
        once: true,
      });
    });
    const deadline = window.setTimeout(
      () => controller.abort(),
      CLIENT_CLASSIFICATION_TIMEOUT_MS,
    );
    let detected: AudioClassificationResult | null = null;
    try {
      detected = await Promise.race([
        ended,
        classifier(file, controller.signal),
      ]);
    } catch {
      // Server-side metadata and transcription still work without Web Audio.
    } finally {
      window.clearTimeout(deadline);
      controller.abort();
    }
    if (classificationRequest.current !== controller) return;
    classificationRequest.current = null;
    setClassifying(false);
    setClassification(detected);
    setAttachedLyrics(sidecar ? raw : "");
    await handleAutoCreate(file, detected, raw);
  }

  // Wait for the old receipt, sidecar and metadata to clear before submitting a
  // different recording. Cancelling the native picker leaves the old draft open.
  const submitReplacement = useEffectEvent((file: File) => {
    void handleFileSelection([file]);
  });
  useEffect(() => {
    if (imported || !replacementFile.current) return;
    const file = replacementFile.current;
    replacementFile.current = null;
    submitReplacement(file);
  }, [imported]);

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragActive(false);
    void handleFileSelection(event.dataTransfer.files);
  }

  /** Đọc tệp lời bổ sung để gửi cùng MP3 khi cần đối chiếu hoặc khi bản nhạc không có giọng hát. */
  async function handleOptionalLyricsFile(
    file: File | null,
    target: "step1" | "step2",
  ) {
    if (!file) return;
    lyricsRead.current?.abort();
    const controller = new AbortController();
    lyricsRead.current = controller;
    setReadingLyrics(true);
    setError("");
    try {
      const raw = await readLyricFile(file);
      if (controller.signal.aborted) return;
      if (target === "step1") {
        try {
          parseQuickLyrics(raw, null, /\.lrc$/i.test(file.name));
          setAttachedLyrics("");
          setStep1LyricsText(raw);
        } catch {
          setError(t("karaoke.simpleUpload.errors.lrcFormat"));
        }
      } else {
        setInlineLyricsInput(raw);
        handleApplyInlineLyrics(raw, /\.lrc$/i.test(file.name));
      }
    } catch (err) {
      if (!controller.signal.aborted)
        setError(
          err instanceof Error
            ? err.message
            : t("karaoke.simpleUpload.errors.lyricsFileUnreadable"),
        );
    } finally {
      if (lyricsRead.current === controller) {
        lyricsRead.current = null;
        if (!controller.signal.aborted) setReadingLyrics(false);
      }
    }
  }

  /**
   * Gửi MP3 và các thông tin đã có để server tạo bản nháp, tìm lời và lên lịch xử lý phù hợp.
   * Theo dõi request/receipt để tránh áp dụng kết quả của lần tải tệp đã bị thay thế.
   */
  async function handleAutoCreate(
    file: File,
    detected: AudioClassificationResult | null,
    raw = attachedLyrics || step1LyricsText.trim(),
  ) {
    if (
      requestRef.current ||
      importing ||
      recovering ||
      recoveryBlocked ||
      lyricsRead.current
    )
      return;
    let audioType = audioTypeOverride;
    if (audioType === "AUTO") {
      audioType = detected?.audioType ?? "UNKNOWN";
      // A long instrumental intro can fool the classifier. Only the admin's
      // explicit backing-track selection should opt out of transcription.
      if (audioType === "INSTRUMENTAL_ONLY") audioType = "UNKNOWN";
    }
    if (step1MinGrade > step1MaxGrade) {
      setError(t("karaoke.simpleUpload.errors.invalidGradeRange"));
      return;
    }
    if (raw && selectedFile === file) {
      // The administrator may have edited pasted lyrics after a rejected upload.
      try {
        parseQuickLyrics(raw, null);
      } catch {
        setError(t("karaoke.simpleUpload.errors.lrcFormat"));
        return;
      }
    }
    pipelineRequestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setImporting(true);
    setError("");
    setNotice("");

    try {
      // Gắn mã lượt nhập vào địa chỉ trước khi gửi tệp. Nếu tải lại trang sau khi máy chủ nhận
      // bài, có thể tìm lại biên nhận thay vì tạo bài mới.
      if (importService.resumeSimpleImport) {
        uploadIntent.current ??= crypto.randomUUID();
        const url = new URL(window.location.href);
        url.searchParams.set("upload", uploadIntent.current);
        window.history.replaceState(window.history.state, "", url);
      }
      const result = await importService.simpleImport(
        {
          audio: file,
          creation_request_id: uploadIntent.current ?? undefined,
          title: step1Title.trim() || undefined,
          author: step1Author.trim() || undefined,
          min_grade: step1MinGrade,
          max_grade: step1MaxGrade,
          lyrics_text: raw || undefined,
          audio_type: audioType,
          ...(audioTypeOverride === "INSTRUMENTAL_ONLY"
            ? { confirmed_instrumental: true }
            : {}),
          estimated_bpm: detected?.estimatedBpm ?? null,
          auto_transcribe:
            audioType === "INSTRUMENTAL_ONLY" ? false : autoTranscribe,
          enable_background_processing: enableBackgroundProcessing,
          source_note: sourceNote.trim() || undefined,
          usage_note: usageNote.trim() || undefined,
          rights_confirmed: false,
          child_safe_confirmed: false,
          // Lưu nháp trước; việc nghe duyệt diễn ra trên đúng phiên bản sau upload.
          auto_publish: false,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;

      displayImport(result);
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(karaokeErrorMessage(err));
        if (
          isServiceError(err) &&
          [400, 413, 415, 422, 424].includes(err.status)
        ) {
          uploadIntent.current = null;
          const url = new URL(window.location.href);
          url.searchParams.delete("upload");
          window.history.replaceState(window.history.state, "", url);
        } else if (importService.resumeSimpleImport && uploadIntent.current) {
          // Fast failures can batch importing=true and false in a single render.
          setRecovering(true);
          setRecoveryAttempt((count) => count + 1);
        }
      }
    } finally {
      if (requestRef.current === controller) requestRef.current = null;
      if (!controller.signal.aborted) setImporting(false);
    }
  }

  /** Bắt đầu job nền từ bản nháp hiện tại; theo dõi kết quả thay vì giữ request upload chờ toàn bộ pipeline. */
  async function handleStartBackgroundProcessing() {
    if (
      !imported ||
      processingBusy ||
      typeof importService.startSimpleProcessing !== "function"
    ) {
      return;
    }
    pipelineRequestRef.current?.abort();
    const controller = new AbortController();
    pipelineRequestRef.current = controller;
    setProcessingBusy(true);
    setError("");

    try {
      const draftId = imported.song.draft?.id ?? imported.version_id;
      const status = await importService.startSimpleProcessing(
        imported.song_id,
        {
          expected_revision: imported.revision,
          draft_version_id: draftId,
          idempotency_key: crypto.randomUUID(),
          audio_type: imported.audio_type,
          bpm: effectiveBpm,
          lyrics: lyrics.lines.length > 0 ? lyrics : undefined,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setProcessingStatus(status);
      setNotice(status.guidance_vi);
    } catch (err) {
      if (!controller.signal.aborted) {
        if (isServiceError(err) && err.status === 503) {
          setNotice(t("karaoke.simpleUpload.workerOfflineFallbackNotice"));
        } else {
          setError(karaokeErrorMessage(err));
        }
      }
    } finally {
      if (pipelineRequestRef.current === controller) {
        pipelineRequestRef.current = null;
      }
      if (!controller.signal.aborted) setProcessingBusy(false);
    }
  }

  /** Đưa kết quả xử lý vào đúng bản nháp rồi cập nhật phần cần admin nghe kiểm tra. */
  async function handleApplyProcessingResult() {
    if (
      !imported ||
      !processingStatus?.can_apply ||
      !processingStatus.job_id ||
      processingBusy ||
      typeof importService.applySimpleProcessing !== "function"
    ) {
      return;
    }
    pipelineRequestRef.current?.abort();
    const controller = new AbortController();
    pipelineRequestRef.current = controller;
    setProcessingBusy(true);
    setError("");

    try {
      const draftId =
        processingStatus.draft_version_id ??
        imported.song.draft?.id ??
        imported.version_id;
      const applied = await importService.applySimpleProcessing(
        imported.song_id,
        {
          expected_revision: processingStatus.revision,
          draft_version_id: draftId,
          job_id: processingStatus.job_id,
          audio_type: imported.audio_type,
          bpm: effectiveBpm,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;

      showAppliedDraft(applied);
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(karaokeErrorMessage(err));
      }
    } finally {
      if (pipelineRequestRef.current === controller) {
        pipelineRequestRef.current = null;
      }
      if (!controller.signal.aborted) setProcessingBusy(false);
    }
  }

  /**
   * Phân biệt lời LRC có mốc câu với lời thuần; giữ timing_basis phù hợp nguồn dữ liệu.
   * Thay lời sẽ hủy xác nhận duyệt vì nội dung đã khác bản được nghe trước đó.
   */
  function handleApplyInlineLyrics(
    raw = inlineLyricsInput.trim(),
    requireLrc = false,
  ) {
    if (!imported || !raw) return;
    setError("");
    try {
      const { lyrics: next, timed: looksLikeLrc } = parseQuickLyrics(
        raw,
        imported.duration_ms,
        requireLrc,
      );
      setLyrics(next);
      setImported({
        ...imported,
        lyrics_source: "ADMIN_TEXT",
        browser_transcription_allowed: false,
      });
      setInlineLyricsInput("");
      setFlaggedLines(
        looksLikeLrc
          ? []
          : next.lines.map((line, i) => ({
              line_id: line.id,
              line_index: i,
              text: line.text,
              flag: "NEEDS_TIMING_CHECK",
              reason: t("karaoke.simpleUpload.estimatedTimingReason"),
            })),
      );
      setPreviewPlayed(false);
      setNotice(
        t(
          looksLikeLrc
            ? "karaoke.simpleUpload.lrcAppliedNotice"
            : "karaoke.simpleUpload.plainLyricsAppliedNotice",
          { count: next.lines.length },
        ),
      );
    } catch {
      setError(t("karaoke.simpleUpload.errors.lrcFormat"));
    }
  }

  /**
   * Chuẩn hóa lời sửa và giữ timing của các tiếng không đổi ở đầu/cuối câu.
   * Tiếng thêm mới chưa rõ thời gian được để null; mọi sửa lời đều yêu cầu duyệt lại.
   */
  function updateLineText(lineId: string, nextTextRaw: string) {
    const cleaned = nextTextRaw.normalize("NFC").replace(/\p{Cc}/gu, "");
    setPreviewPlayed(false);
    setLyrics((current) => ({
      ...current,
      lines: current.lines.map((line): KaraokeLine => {
        if (line.id !== lineId || line.text === cleaned) return line;
        if (!line.syllables) return { ...line, text: cleaned };
        const tokens = canonicalLyricText(cleaned).split(/\s+/).filter(Boolean);
        const old = line.syllables;
        // A spelling correction should not make an admin re-time the whole song.
        if (old.length === tokens.length && old.length > 0) {
          return {
            ...line,
            text: cleaned,
            syllables: old.map((unit, i) => ({ ...unit, text: tokens[i] })),
          };
        }
        if (
          tokens.length &&
          line.start_ms !== null &&
          line.end_ms !== null &&
          line.end_ms - line.start_ms >= tokens.length
        ) {
          const start = line.start_ms;
          const span = line.end_ms - start;
          const mark = (i: number) =>
            start + Math.round((span * i) / tokens.length);
          return {
            ...line,
            text: cleaned,
            timing_basis:
              line.timing_basis === "estimated" ? "estimated" : "line",
            syllables: tokens.map((text, i) => ({
              id: crypto.randomUUID(),
              text,
              start_ms: mark(i),
              end_ms: mark(i + 1),
            })),
          };
        }
        // Preserve both sides of an insertion/deletion, including repeated words.
        let prefix = 0;
        while (prefix < tokens.length && old[prefix]?.text === tokens[prefix])
          prefix++;
        let suffix = 0;
        while (
          suffix < Math.min(tokens.length, old.length) - prefix &&
          old[old.length - 1 - suffix].text ===
            tokens[tokens.length - 1 - suffix]
        )
          suffix++;
        return {
          ...line,
          text: cleaned,
          syllables: tokens.map((text, i) => {
            if (i < prefix) return old[i];
            if (i >= tokens.length - suffix)
              return old[old.length - tokens.length + i];
            return {
              id: crypto.randomUUID(),
              text,
              start_ms: null,
              end_ms: null,
            };
          }),
        };
      }),
    }));
    setFlaggedLines((items) =>
      items.map((item) =>
        item.line_id === lineId ? { ...item, text: cleaned } : item,
      ),
    );
  }

  /** Nghe đúng khoảng câu cần duyệt, ưu tiên giọng tham chiếu nếu có để dễ đối chiếu lời với âm thanh. */
  function playReviewLine(line: KaraokeLine) {
    const audio = referenceUrl ? referencePlayer.current : audioRef.current;
    const index = lyrics.lines.findIndex((entry) => entry.id === line.id);
    const startMs =
      line.start_ms ??
      line.syllables?.find((unit) => unit.start_ms !== null)?.start_ms ??
      lyrics.lines[index - 1]?.end_ms ??
      0;
    const endMs =
      line.end_ms ?? lyrics.lines[index + 1]?.start_ms ?? imported?.duration_ms;
    if (!audio || endMs == null || endMs <= startMs) return;
    if (audio !== audioRef.current) audioRef.current?.pause();
    else referencePlayer.current?.pause();
    const clip = { audio, index, end: endMs / 1000 };
    reviewClip.current = clip;
    setPreviewLine(index);
    audio.currentTime = Math.max(0, startMs / 1000);
    void Promise.resolve(audio.play?.()).catch(() => {
      if (reviewClip.current === clip) reviewClip.current = null;
    });
  }

  function trackPreview(audio: HTMLAudioElement, playing = false) {
    const clip = reviewClip.current;
    if (clip?.audio === audio) {
      if (clip.pausedAt !== undefined) {
        // pause() can emit another timeupdate just past the next lyric's start.
        if (!playing && clip.pausedAt === audio.currentTime) return;
        reviewClip.current = null;
      } else if (audio.currentTime >= clip.end) {
        clip.pausedAt = audio.currentTime;
        const heardId = lyrics.lines[clip.index]?.id;
        if (heardId && flaggedLines.some((flag) => flag.line_id === heardId))
          setLastCheckedLine(heardId);
        setPreviewLine(clip.index);
        audio.pause();
        return;
      }
    }
    const currentMs = Math.round(audio.currentTime * 1000);
    const active = activeLyricIndex(lyrics.lines, currentMs);
    const next =
      active < 0
        ? lyrics.lines.findIndex((line) => (line.start_ms ?? -1) > currentMs)
        : active;
    setPreviewLine(next < 0 ? Math.max(0, lyrics.lines.length - 1) : next);
  }

  /** Cho admin nghe từ đầu và bấm theo lúc mỗi câu bắt đầu để sửa mốc theo câu. */
  function startTapSync() {
    reviewClip.current = null;
    referencePlayer.current?.pause();
    if (!lyrics.lines.length) return;
    setTapSyncActive(true);
    setPreviewPlayed(false);
    setTapIndex(0);
    setTapStarts([]);
    setNotice(t("karaoke.simpleUpload.tapSyncStartedNotice"));
    const audio = audioRef.current;
    if (audio) {
      audio.currentTime = 0;
      void Promise.resolve(audio.play?.()).catch(() => {});
    }
    setTimeout(() => tapRegionRef.current?.focus(), 0);
  }

  /** Lấy timestamp trực tiếp từ audio khi bấm, giữ thứ tự mốc và áp dụng khi đã đánh dấu đủ câu. */
  function recordTap() {
    if (
      handoffRequest.current ||
      !imported ||
      !tapSyncActive ||
      tapIndex >= lyrics.lines.length
    )
      return;
    const audio = audioRef.current;
    if (!audio) return;
    // Lấy mốc theo thời gian phát thực của nhạc, không theo thời gian kể từ lúc mở trang.
    // Mỗi mốc đầu câu phải tăng dần và nằm trong bài.
    const ms = Math.round(audio.currentTime * 1000);
    const previous = tapStarts.at(-1) ?? -1;
    if (!Number.isFinite(ms) || ms <= previous || ms >= imported.duration_ms) {
      setError("Hãy phát nhạc đến đầu câu tiếp theo rồi đánh dấu lại.");
      return;
    }
    setError("");
    const nextStarts = [...tapStarts, ms];
    const nextIdx = tapIndex + 1;

    if (nextIdx >= lyrics.lines.length) {
      const updated = applyTapStartsToLyrics(
        lyrics,
        nextStarts,
        imported.duration_ms,
      );
      setLyrics(updated);
      setPreviewPlayed(false);
      setFlaggedLines((items) =>
        items.filter((item) => item.flag !== "NEEDS_TIMING_CHECK"),
      );
      setTapSyncActive(false);
      setTapStarts([]);
      setTapIndex(0);
      audioRef.current?.pause?.();
      setNotice(t("karaoke.simpleUpload.tapSyncCompletedNotice"));
    } else {
      setTapStarts(nextStarts);
      setTapIndex(nextIdx);
    }
  }

  function undoTap() {
    if (tapIndex <= 0) return;
    setTapStarts((items) => items.slice(0, -1));
    setTapIndex((idx) => Math.max(0, idx - 1));
  }

  function handleTapRegionKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!tapSyncActive || event.repeat) return;
    if (
      event.target instanceof HTMLElement &&
      event.target.closest("input,textarea,select,button")
    ) {
      return;
    }
    if (event.code === "Space") {
      event.preventDefault();
      recordTap();
    }
  }

  // Remember failed local media across preview retries for this draft. A new
  // signed URL may arrive before the browser has decoded its first frame.
  const localPlaybackUrl =
    localAudioUrl === failedLocalUrl ? null : localAudioUrl;
  const playbackUrl = preview?.audio_url ?? localPlaybackUrl;

  const localTimingProblems = useMemo(() => {
    if (!imported) return [];
    const lineProblems = timingIssues(lyrics.lines, imported.duration_ms);
    if (lyrics.format_version === 2) {
      const sylProblems = syllableIssues(
        lyrics.lines,
        imported.duration_ms,
      ).map((item) => item.message);
      return [...lineProblems, ...sylProblems];
    }
    return lineProblems;
  }, [imported, lyrics]);

  const hasEmptyLineText = lyrics.lines.some((line) => !line.text.trim());
  const audioLayout = (processingStatus?.song ?? imported?.song)?.draft
    ?.audio_layout;
  const requiresPairReview = audioLayout === "PAIR";

  const activeReviewMeta =
    processingStatus?.song.processing_review ??
    imported?.song.processing_review ??
    null;
  const processedDraft = Boolean(
    processingStatus?.review_required ?? activeReviewMeta?.required,
  );
  const localAnalysis = useOnDeviceLyrics({
    result: imported,
    input:
      selectedFile ??
      (preview?.version_id === imported?.version_id
        ? (preview?.audio_url ?? null)
        : null),
    enabled: Boolean(
      autoTranscribe &&
      !isPipelineRunning &&
      !processingBusy &&
      !processingStatus?.can_apply &&
      !draftChanged &&
      !draftConflict &&
      !processedDraft &&
      !tapSyncActive &&
      !readingLyrics &&
      !publishing &&
      !publishedDetail &&
      !savingForAdvanced &&
      !recoveryBlocked,
    ),
    onSaved: displayImport,
    onSaveError: (localLyrics, err) => {
      setLyrics(localLyrics);
      setFlaggedLines([]);
      setPreviewPlayed(false);
      if (
        (isServiceError(err) && err.status === 409) ||
        (err instanceof Error && err.message === "KARAOKE_REVISION_MISMATCH")
      ) {
        setDraftConflict(true);
      } else {
        setError(t("karaoke.simpleUpload.localSaveError"));
      }
    },
  });
  const analyzing =
    isPipelineRunning || processingBusy || localAnalysis.running;
  const hasEstimatedLyrics = lyrics.lines.some(
    (line) => line.timing_basis === "estimated",
  );
  const visibleLine = lyrics.lines[previewLine] ?? lyrics.lines[0];
  // Keep the clip that was just heard editable while the same button offers
  // the next flagged line. Replaying the queue never confirms a draft.
  const checkedIndex = flaggedLines.findIndex(
    (flag) => flag.line_id === lastCheckedLine,
  );
  const nextFlag = flaggedLines[checkedIndex + 1] ?? flaggedLines[0];
  const reviewLineIndex = Math.max(
    0,
    lyrics.lines.findIndex((line) => line.id === nextFlag?.line_id),
  );

  // Chỉ mở nút xuất bản khi nội dung/timing hợp lệ, xử lý nền đã xong và có đủ xác nhận.
  // Đây là kiểm tra hỗ trợ UI; server vẫn kiểm tra độc lập khi nhận yêu cầu xuất bản.
  const canReview = Boolean(
    imported?.song.draft &&
    playbackUrl &&
    !waitingForPlayback &&
    !publishedDetail &&
    !publishing &&
    !processingBusy &&
    !draftConflict &&
    !recoveryBlocked &&
    !tapSyncActive &&
    !readingLyrics &&
    !inlineLyricsInput.trim() &&
    !requiresPairReview &&
    !analyzing &&
    !processingStatus?.can_apply &&
    lyrics.lines.length > 0 &&
    !hasEmptyLineText &&
    localTimingProblems.length === 0,
  );
  const canPublish = Boolean(
    canReview &&
    previewPlayed &&
    title.trim() &&
    sourceNote.trim() &&
    usageNote.trim() &&
    minGrade <= maxGrade,
  );

  /** Gửi nội dung đã duyệt và các xác nhận để server kiểm tra lần cuối trước khi đưa bài vào thư viện bé. */
  async function handleSimplePublish() {
    if (!imported || !canPublish || requestRef.current) return;
    // Only this explicitly labelled action accepts the three visible statements.
    const approval = {
      rights_confirmed: true,
      child_safe_confirmed: true,
      confirmed_listened: true,
    };
    const controller = new AbortController();
    requestRef.current = controller;
    previewFailedDuringPublish.current = false;
    setPublishing(true);
    setError("");
    setNotice("");

    try {
      const draft = imported.song.draft;
      let publishRevision = imported.revision;
      const draftVersionId = draft?.id ?? imported.version_id;
      const trimmedTitle = title.trim();
      const trimmedAuthor = author.trim();
      const trimmedSourceNote = sourceNote.trim();
      const trimmedUsageNote = usageNote.trim();

      // Lưu các chỉnh sửa cuối trước khi xác nhận nghe. Mỗi bước trả về số phiên bản mới,
      // bước tiếp theo phải dùng số đó để tránh xác nhận nhầm bản cũ.
      if (processedDraft && draft) {
        // Save and confirm are separate commits on the server. Keep each
        // successful response so a retry starts at the last known revision.
        const acceptStep = (song: AdminKaraokeDetail) => {
          if (
            song.song_id !== imported.song_id ||
            song.draft?.id !== draftVersionId ||
            song.revision < publishRevision
          ) {
            setDraftConflict(true);
            return false;
          }
          publishRevision = song.revision;
          const { revision, processing_review: review } = song;
          setImported((previous) =>
            previous
              ? {
                  ...previous,
                  song,
                  revision,
                }
              : previous,
          );
          setProcessingStatus((previous) =>
            previous
              ? {
                  ...previous,
                  song,
                  revision,
                  review_required: review?.required ?? previous.review_required,
                  reviewed: review?.reviewed ?? false,
                  quality_flags:
                    review?.quality_flags ?? previous.quality_flags,
                }
              : previous,
          );
          return !previewFailedDuringPublish.current;
        };
        const saveBeforeReview =
          draft.title !== trimmedTitle ||
          draft.author !== trimmedAuthor ||
          draft.min_grade !== minGrade ||
          draft.max_grade !== maxGrade ||
          draft.source_note !== trimmedSourceNote ||
          draft.usage_note !== trimmedUsageNote ||
          JSON.stringify(draft.lyrics) !== JSON.stringify(lyrics);

        let reviewedSource = imported.song;
        if (saveBeforeReview) {
          reviewedSource = await adminService.save(
            imported.song_id,
            {
              expected_revision: publishRevision,
              draft_version_id: draftVersionId,
              title: trimmedTitle,
              author: trimmedAuthor,
              min_grade: minGrade,
              max_grade: maxGrade,
              source_note: trimmedSourceNote,
              usage_note: trimmedUsageNote,
              lyrics,
            },
            controller.signal,
          );
          if (controller.signal.aborted) return;
          if (!acceptStep(reviewedSource)) return;
        }

        // Khi có chỉnh sửa, chỉ xác nhận dấu nội dung và cảnh báo từ phản hồi lưu mới nhất.
        // Dùng dữ liệu cũ sẽ duyệt nhầm bản.
        const reviewInfo = reviewedSource.processing_review;
        // Dùng dấu nhận diện nội dung do máy chủ trả sau lần lưu gần nhất. Nếu thiếu dấu
        // này thì dừng và yêu cầu tải lại phần cần duyệt.
        if (reviewInfo?.required && !reviewInfo.reviewed) {
          const fingerprint = reviewInfo.current_content_fingerprint;
          if (!fingerprint) {
            throw new Error(
              t("karaoke.simpleUpload.errors.reviewFingerprintMissing"),
            );
          }
          const confirmed = await adminService.confirmReview(
            imported.song_id,
            {
              expected_revision: publishRevision,
              draft_version_id: draftVersionId,
              content_fingerprint: fingerprint,
              confirmed_listened: true,
              acknowledged_flag_ids: reviewInfo.quality_flags.map((f) => f.id),
            },
            controller.signal,
          );
          if (controller.signal.aborted) return;
          if (!acceptStep(confirmed)) return;
        }

        // Bản sửa và xác nhận duyệt đã được lưu ở revision này.
        const published = await importService.simplePublish(
          imported.song_id,
          {
            expected_revision: publishRevision,
            draft_version_id: draftVersionId,
            ...approval,
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setPublishedDetail(published);
        setNotice(t("karaoke.simpleUpload.publishedNotice"));
        return;
      }

      const published = await importService.simplePublish(
        imported.song_id,
        {
          expected_revision: publishRevision,
          draft_version_id: draftVersionId,
          ...approval,
          title: trimmedTitle,
          author: trimmedAuthor,
          min_grade: minGrade,
          max_grade: maxGrade,
          source_note: trimmedSourceNote,
          usage_note: trimmedUsageNote,
          lyrics,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setPublishedDetail(published);
      setNotice(t("karaoke.simpleUpload.publishedNotice"));
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(karaokeErrorMessage(err));
      }
    } finally {
      if (requestRef.current === controller) requestRef.current = null;
      if (!controller.signal.aborted) setPublishing(false);
    }
  }

  function resetForAnotherSong(keepSource = false) {
    previewRequestRef.current?.abort();
    classificationRequest.current?.abort();
    classificationRequest.current = null;
    pipelineRequestRef.current?.abort();
    uploadIntent.current = null;
    setRecoveryBlocked(false);
    const url = new URL(window.location.href);
    url.searchParams.delete("upload");
    window.history.replaceState(window.history.state, "", url);
    setSelectedFile(null);
    setClassification(null);
    setAudioTypeOverride("AUTO");
    setStep1Title("");
    setStep1Author("");
    setStep1MinGrade(1);
    setStep1MaxGrade(5);
    setStep1LyricsText("");
    setAttachedLyrics("");
    setAutoTranscribe(true);
    setEnableBackgroundProcessing(true);
    setImported(null);
    setProcessingStatus(null);
    setProcessingBusy(false);
    setPreviewPlayed(false);
    setPreview(null);
    setPreviewUnavailable(false);
    setFailedLocalUrl(null);
    setWaitingForPlayback(false);
    setLyrics({ format_version: 1, lines: [] });
    setFlaggedLines([]);
    setInlineLyricsInput("");
    setTapSyncActive(false);
    setTapIndex(0);
    setTapStarts([]);
    setSourceNote(
      keepSource ? publishedDetail?.published?.source_note || sourceNote : "",
    );
    setUsageNote(
      keepSource ? publishedDetail?.published?.usage_note || usageNote : "",
    );
    setPreviewLine(0);
    setPublishedDetail(null);
    setDraftConflict(false);
    setError("");
    setNotice("");
  }

  const advancedHref = imported
    ? `/admin/karaoke/${encodeURIComponent(imported.song_id)}/edit?mode=advanced`
    : "/admin/karaoke/new?mode=advanced";
  const handoffBusy =
    importing ||
    recovering ||
    recoveryBlocked ||
    readingLyrics ||
    classifying ||
    localAnalysis.running ||
    processingBusy ||
    publishing ||
    savingForAdvanced;
  const pendingFirstStep =
    !imported &&
    Boolean(
      selectedFile ||
      step1Title.trim() ||
      step1Author.trim() ||
      step1LyricsText.trim() ||
      step1MinGrade !== 1 ||
      step1MaxGrade !== 5 ||
      sourceNote.trim() ||
      usageNote.trim(),
    );

  function openAdvanced() {
    if (onSwitchAdvanced) onSwitchAdvanced(imported?.song_id);
    else router.push(advancedHref);
  }

  async function saveAndOpenAdvanced() {
    if (!imported || !savedDraft || handoffRequest.current) return;
    setError("");
    const metadata = karaokeMetadataSchema.safeParse(draftMetadata);
    if (
      !metadata.success ||
      draftMetadata.min_grade > draftMetadata.max_grade
    ) {
      setError(
        "Hãy kiểm tra thông tin bài và phạm vi lớp trước khi lưu bản nháp.",
      );
      return;
    }
    let pendingLyrics = lyrics;
    try {
      if (inlineLyricsInput.trim()) {
        const raw = inlineLyricsInput.trim();
        pendingLyrics = parseQuickLyrics(raw, imported.duration_ms).lyrics;
      } else if (tapStarts.length) {
        // Giữ mốc bắt đầu cuối cùng để hoàn tất khoảng thời gian trong trình biên tập.
        const partial = applyTapStartsToLyrics(
          { ...lyrics, lines: lyrics.lines.slice(0, tapStarts.length) },
          tapStarts,
          imported.duration_ms,
        ).lines;
        const last = partial[partial.length - 1];
        partial[partial.length - 1] = {
          ...last,
          end_ms: null,
          ...(last.syllables && {
            syllables: last.syllables.map((unit) => ({
              ...unit,
              start_ms: null,
              end_ms: null,
            })),
          }),
        };
        pendingLyrics = {
          ...lyrics,
          lines: [...partial, ...lyrics.lines.slice(tapStarts.length)],
        };
      }
    } catch {
      setError("Hãy kiểm tra định dạng lời trước khi lưu bản nháp.");
      return;
    }
    const checkedLyrics = lyricsSchema.safeParse(pendingLyrics);
    if (!checkedLyrics.success) {
      setError("Hãy sửa lời chưa hợp lệ trước khi lưu bản nháp.");
      return;
    }
    const controller = new AbortController();
    handoffRequest.current = controller;
    setSavingForAdvanced(true);
    try {
      await adminService.save(
        imported.song_id,
        {
          ...metadata.data,
          lyrics: checkedLyrics.data,
          expected_revision: imported.revision,
          draft_version_id: savedDraft.id,
        },
        controller.signal,
      );
      if (!controller.signal.aborted) openAdvanced();
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(karaokeErrorMessage(err));
        if (isServiceError(err) && err.status === 409) setDraftConflict(true);
      }
    } finally {
      if (handoffRequest.current === controller) handoffRequest.current = null;
      if (!controller.signal.aborted) setSavingForAdvanced(false);
    }
  }

  function requestAdvanced() {
    if (handoffBusy || draftConflict || handoffRequest.current) return;
    if (draftChanged && savedDraft) {
      setSwitchRequest({
        title: "Lưu bản nháp trước khi chuyển?",
        description:
          "Lời, mốc thời gian và thông tin đang chỉnh sẽ được lưu vào bản nháp này.",
        cancelLabel: "Tiếp tục chỉnh",
        confirmLabel: "Lưu và chuyển",
        onConfirm: () => void saveAndOpenAdvanced(),
      });
    } else if (pendingFirstStep) {
      setSwitchRequest({
        title: "Chuyển khi chưa tạo bản nháp?",
        description:
          "Hãy tải MP3 ở màn này để lưu thông tin đang nhập. Bạn có thể chọn chuyển sang tạo một bản nháp mới.",
        cancelLabel: "Giữ thông tin đang nhập",
        confirmLabel: "Chuyển sang bản nháp mới",
        variant: "destructive",
        onConfirm: openAdvanced,
      });
    } else {
      openAdvanced();
    }
  }

  function advancedAction(label: string) {
    if (onSwitchAdvanced) {
      return (
        <Button
          variant="secondary"
          size="compact"
          className="sm:w-auto"
          disabled={handoffBusy || draftConflict}
          onClick={requestAdvanced}
        >
          {label}
        </Button>
      );
    }
    return (
      <ButtonLink
        href={advancedHref}
        variant="secondary"
        size="compact"
        className="sm:w-auto"
        aria-disabled={handoffBusy || draftConflict || undefined}
        onClick={(event) => {
          if (
            !handoffBusy &&
            !draftConflict &&
            !draftChanged &&
            !pendingFirstStep
          )
            return;
          event.preventDefault();
          requestAdvanced();
        }}
      >
        {label}
      </ButtonLink>
    );
  }

  return (
    <fieldset
      className="grid min-w-0 gap-2 [overflow-wrap:anywhere] sm:gap-4"
      disabled={savingForAdvanced || publishing}
    >
      <AdminPageHeader
        className={
          imported ? "mb-0 flex-row flex-wrap items-center gap-2 pb-2" : "mb-0"
        }
        eyebrow={!imported ? t("karaoke.simpleUpload.eyebrow") : undefined}
        title={t(
          imported
            ? analyzing
              ? "karaoke.simpleUpload.preparing"
              : publishedDetail
                ? "karaoke.simpleUpload.publishedTitle"
                : "karaoke.simpleUpload.step2Heading"
            : "karaoke.simpleUpload.title",
        )}
        description={
          !imported ? t("karaoke.simpleUpload.description") : undefined
        }
        actions={
          <div className="flex flex-wrap items-center gap-1">
            <AssistantHeaderSlot />
            {publishedDetail
              ? advancedAction(t("karaoke.simpleUpload.advancedEditBtn"))
              : null}
            <ButtonLink
              href="/admin/karaoke"
              variant="quiet"
              size="touch"
              fullWidth={false}
              aria-label={t("karaoke.simpleUpload.backToListBtn")}
              className="max-sm:size-11 max-sm:px-2 sm:w-auto"
            >
              <ArrowLeft aria-hidden className="size-5 rtl:rotate-180" />
              <span className="hidden sm:inline">
                {t("karaoke.simpleUpload.backToListBtn")}
              </span>
            </ButtonLink>
          </div>
        }
      />
      {error ? <StatusMessage tone="error">{error}</StatusMessage> : null}
      {notice && !publishedDetail && !analyzing ? (
        <StatusMessage tone="info">{notice}</StatusMessage>
      ) : null}

      {publishedDetail ? (
        <Card className="grid gap-4">
          <StatusMessage tone="success">
            {t("karaoke.simpleUpload.publishedDescPrefix")}{" "}
            <strong className="viread-learning-content" dir="ltr" lang="vi">
              {publishedDetail.published?.title ?? title}
            </strong>{" "}
            {t("karaoke.simpleUpload.publishedDescSuffix", {
              min: minGrade,
              max: maxGrade,
            })}
          </StatusMessage>
          <div className="flex flex-wrap gap-3">
            <Button className="sm:w-auto" onClick={() => resetForAnotherSong()}>
              {t("karaoke.simpleUpload.addAnotherBtn")}
            </Button>
            <Button
              className="sm:w-auto"
              variant="secondary"
              onClick={() => resetForAnotherSong(true)}
            >
              {t("karaoke.simpleUpload.addFromSameSourceBtn")}
            </Button>
            <ButtonLink
              href="/admin/karaoke"
              variant="secondary"
              className="sm:w-auto"
            >
              {t("karaoke.simpleUpload.goToListBtn")}
            </ButtonLink>
          </div>
        </Card>
      ) : null}

      {recoveryBlocked ? (
        <Button
          className="justify-self-start"
          size="touch"
          onClick={() => {
            setRecoveryBlocked(false);
            setRecovering(!imported);
            setError("");
            setRecoveryAttempt((count) => count + 1);
          }}
        >
          {t("karaoke.workspace.retryLoad")}
        </Button>
      ) : null}
      {recovering && !imported ? (
        <p role="status" data-testid="karaoke-simple-import-progress">
          {t("karaoke.simpleUpload.recoveringDraft")}
        </p>
      ) : null}
      {!imported && !publishedDetail && !recovering && !recoveryBlocked ? (
        <Card className="mx-auto grid max-w-3xl gap-4">
          <div
            onDragOver={(event) => {
              event.preventDefault();
              if (!importing && !readingLyrics) setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
            className={`rounded-card border-2 border-dashed transition-colors focus-within:outline-3 focus-within:outline-offset-2 focus-within:outline-primary ${
              dragActive
                ? "border-primary bg-sky"
                : "border-primary/40 bg-sky/40 hover:border-primary"
            }`}
          >
            <label className="grid min-h-52 cursor-pointer justify-items-center gap-3 px-4 py-7 text-center has-disabled:cursor-wait sm:py-10">
              <FileMusic aria-hidden className="size-10 text-primary-hover" />
              <span className="text-lg font-extrabold text-ink">
                {selectedFile
                  ? t("karaoke.simpleUpload.selectedFile", {
                      name: selectedFile.name,
                    })
                  : t("karaoke.simpleUpload.dropzonePrompt")}
              </span>
              <span className="max-w-md text-sm text-muted" id="quick-mp3-hint">
                {t("karaoke.simpleUpload.dropzoneHint")}
              </span>
              {!importing ? (
                <span className="inline-flex min-h-12 items-center justify-center gap-2 rounded-control bg-primary px-5 py-2 font-bold text-white">
                  <Upload aria-hidden className="size-5 shrink-0" />
                  {selectedFile
                    ? t("karaoke.simpleUpload.chooseOtherMp3Btn")
                    : t("karaoke.simpleUpload.chooseMp3Btn")}
                </span>
              ) : null}
              <input
                aria-label={t("karaoke.simpleUpload.chooseMp3Aria")}
                aria-describedby="quick-mp3-hint"
                type="file"
                disabled={importing || readingLyrics}
                multiple
                accept=".mp3,audio/mpeg,.lrc,.txt,text/plain"
                className="sr-only"
                onChange={(event) => {
                  void handleFileSelection(event.currentTarget.files);
                  event.currentTarget.value = "";
                }}
              />
            </label>
          </div>

          {classifying || readingLyrics ? (
            <p role="status">{t("karaoke.simpleUpload.analyzingAudio")}</p>
          ) : null}

          {selectedFile && error && !classifying && !importing ? (
            <Button
              className="sm:w-auto"
              disabled={readingLyrics}
              onClick={() =>
                void handleAutoCreate(selectedFile, classification)
              }
            >
              {t("karaoke.simpleUpload.autoCreateBtn")}
            </Button>
          ) : null}
          {importing ? (
            <p role="status" data-testid="karaoke-simple-import-progress">
              {tCommon("aiProgress.uploading")}
            </p>
          ) : null}
          <details className="rounded-control border border-border bg-white p-4">
            <summary className="min-h-11 cursor-pointer content-center font-bold text-primary-hover">
              {t("karaoke.simpleUpload.step1OptionsSummary")}
            </summary>
            <fieldset
              disabled={classifying || importing || readingLyrics}
              className="mt-4 grid min-w-0 gap-4 md:grid-cols-2"
            >
              <label className="grid min-w-0 gap-1.5 text-sm font-semibold">
                {t("karaoke.simpleUpload.audioTypeLabel")}
                <select
                  aria-label={t("karaoke.simpleUpload.audioTypeAria")}
                  className={karaokeInputClass}
                  value={audioTypeOverride}
                  onChange={(e) => {
                    const next = e.target.value as SimpleAudioType | "AUTO";
                    setAudioTypeOverride(next);
                  }}
                >
                  <option value="AUTO">
                    {t("karaoke.simpleUpload.audioTypes.AUTO")}
                  </option>
                  <option value="VOCAL_FULL">
                    {t("karaoke.simpleUpload.audioTypes.VOCAL_FULL")}
                  </option>
                  <option value="INSTRUMENTAL_ONLY">
                    {t("karaoke.simpleUpload.audioTypes.INSTRUMENTAL_ONLY")}
                  </option>
                </select>
              </label>
              <label className="grid gap-1.5 text-sm font-bold">
                {t("karaoke.simpleUpload.suggestedTitleLabel")}
                <input
                  aria-label={t("karaoke.simpleUpload.suggestedTitleAria")}
                  className={`${karaokeInputClass} viread-learning-content`}
                  dir="ltr"
                  lang="vi"
                  maxLength={200}
                  value={step1Title}
                  placeholder={t(
                    "karaoke.simpleUpload.suggestedTitlePlaceholder",
                  )}
                  onChange={(e) => {
                    setStep1Title(e.target.value.normalize("NFC"));
                  }}
                />
              </label>

              <label className="grid gap-1.5 font-bold">
                {t("karaoke.simpleUpload.step1AuthorLabel")}
                <input
                  aria-label={t("karaoke.simpleUpload.step1AuthorAria")}
                  className={`${karaokeInputClass} viread-learning-content`}
                  dir="ltr"
                  lang="vi"
                  maxLength={200}
                  value={step1Author}
                  placeholder={t("karaoke.simpleUpload.step1AuthorPlaceholder")}
                  onChange={(e) =>
                    setStep1Author(e.target.value.normalize("NFC"))
                  }
                />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="grid gap-1.5 font-bold">
                  {t("karaoke.simpleUpload.minGradeLabel")}
                  <select
                    aria-label={t("karaoke.simpleUpload.step1MinGradeAria")}
                    className={karaokeInputClass}
                    value={step1MinGrade}
                    onChange={(e) => setStep1MinGrade(Number(e.target.value))}
                  >
                    {[1, 2, 3, 4, 5].map((grade) => (
                      <option key={grade} value={grade}>
                        {t("karaoke.simpleUpload.gradeOption", { grade })}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="grid gap-1.5 font-bold">
                  {t("karaoke.simpleUpload.maxGradeLabel")}
                  <select
                    aria-label={t("karaoke.simpleUpload.step1MaxGradeAria")}
                    className={karaokeInputClass}
                    value={step1MaxGrade}
                    onChange={(e) => setStep1MaxGrade(Number(e.target.value))}
                  >
                    {[1, 2, 3, 4, 5].map((grade) => (
                      <option key={grade} value={grade}>
                        {t("karaoke.simpleUpload.gradeOption", { grade })}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="grid gap-2 md:col-span-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label htmlFor="simple-step1-lyrics" className="font-bold">
                    {t("karaoke.simpleUpload.step1LyricsLabel")}
                  </label>
                  <label className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold text-primary-hover underline focus-within:outline-2 focus-within:outline-primary">
                    {t("karaoke.simpleUpload.uploadLyricsQuickBtn")}
                    <input
                      aria-label={t("karaoke.simpleUpload.step1LyricsFileAria")}
                      type="file"
                      accept=".lrc,.txt,text/plain"
                      className="sr-only"
                      onChange={(e) => {
                        void handleOptionalLyricsFile(
                          e.currentTarget.files?.[0] ?? null,
                          "step1",
                        );
                        e.currentTarget.value = "";
                      }}
                    />
                  </label>
                </div>
                <textarea
                  id="simple-step1-lyrics"
                  aria-label={t("karaoke.simpleUpload.step1LyricsLabel")}
                  rows={4}
                  className={`${karaokeTextareaClass} viread-learning-content`}
                  dir="ltr"
                  lang="vi"
                  placeholder={t("karaoke.simpleUpload.step1LyricsPlaceholder")}
                  value={attachedLyrics || step1LyricsText}
                  onChange={(e) => {
                    setAttachedLyrics("");
                    setStep1LyricsText(e.target.value);
                  }}
                />
              </div>
              <label className="flex items-center gap-2 text-sm font-semibold md:col-span-2">
                <input
                  type="checkbox"
                  checked={
                    audioTypeOverride !== "INSTRUMENTAL_ONLY" && autoTranscribe
                  }
                  disabled={audioTypeOverride === "INSTRUMENTAL_ONLY"}
                  onChange={(e) => setAutoTranscribe(e.target.checked)}
                />
                {t("karaoke.simpleUpload.autoTranscribeLabel")}
              </label>
              <label className="flex items-center gap-2 text-sm font-semibold md:col-span-2">
                <input
                  type="checkbox"
                  checked={enableBackgroundProcessing}
                  onChange={(e) =>
                    setEnableBackgroundProcessing(e.target.checked)
                  }
                />
                {t("karaoke.simpleUpload.enableBackgroundProcessingLabel")}
              </label>
              <label className="grid gap-1.5 font-bold">
                {t("karaoke.simpleUpload.sourceNoteLabel")}
                <input
                  className={karaokeInputClass}
                  maxLength={1000}
                  value={sourceNote}
                  onChange={(e) => setSourceNote(e.target.value)}
                />
              </label>
              <label className="grid gap-1.5 font-bold">
                {t("karaoke.simpleUpload.usageNoteLabel")}
                <input
                  className={karaokeInputClass}
                  maxLength={1000}
                  value={usageNote}
                  onChange={(e) => setUsageNote(e.target.value)}
                />
              </label>
            </fieldset>
          </details>
          <div className="flex flex-wrap justify-center gap-2">
            {advancedAction(t("karaoke.simpleUpload.advancedEditBtn"))}
            {onSwitchWizard ? (
              <Button
                variant="quiet"
                size="touch"
                className="sm:w-auto"
                disabled={handoffBusy || pendingFirstStep}
                onClick={onSwitchWizard}
              >
                {t("karaoke.simpleUpload.wizardSwitchBtn")}
              </Button>
            ) : null}
          </div>
        </Card>
      ) : null}

      {savingForAdvanced && <p role="status">Đang lưu bản nháp…</p>}
      {draftConflict && (
        <StatusMessage tone="warning">
          Bản lưu đã thay đổi. Phần đang nhập vẫn ở trang này để bạn sao chép.
          <ButtonLink
            href={advancedHref}
            target="_blank"
            rel="noopener noreferrer"
            variant="outline"
            size="compact"
            fullWidth={false}
          >
            Mở bản lưu ở tab mới
          </ButtonLink>
        </StatusMessage>
      )}
      {imported && !publishedDetail ? (
        <Card
          aria-label={t("karaoke.simpleUpload.step2Aria")}
          className="mx-auto grid max-w-3xl min-w-0 gap-2 p-3 sm:gap-4 sm:p-6"
        >
          <div className="flex min-w-0 items-center gap-3">
            {preview?.cover_url ? (
              // Signed cover from the current authorised preview.
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={preview.cover_url}
                alt={t("karaoke.simpleUpload.coverAlt", { title })}
                className="size-14 shrink-0 rounded-control border border-border object-cover"
                decoding="async"
              />
            ) : (
              <div className="grid size-14 shrink-0 place-items-center rounded-control bg-sky text-primary-hover">
                <AudioLines aria-hidden className="size-7" />
              </div>
            )}
            <div className="grid min-w-0 flex-1 gap-1">
              <h2
                className="viread-learning-content text-xl font-extrabold leading-snug text-ink"
                dir="auto"
              >
                {title.trim() || imported.title}
              </h2>
              <p className="text-sm font-semibold text-muted">
                {t("karaoke.library.metaLine", {
                  author: author || t("karaoke.library.unknownAuthor"),
                  minGrade,
                  maxGrade,
                  duration: formatKaraokeTime(imported.duration_ms),
                })}
              </p>
            </div>
          </div>

          {localAnalysis.running ? (
            <div
              className="grid gap-3"
              role="status"
              data-testid="quick-device-analysis"
            >
              <AiProgressBar
                active
                label={t("karaoke.simpleUpload.deviceProgress")}
                percent={localAnalysis.percent}
                size="sm"
              />
              <p className="text-sm text-muted">
                {t("karaoke.simpleUpload.deviceHint")}
              </p>
              <Button
                variant="quiet"
                size="touch"
                className="justify-self-start"
                fullWidth={false}
                disabled={localAnalysis.saving}
                onClick={localAnalysis.cancel}
              >
                {t("karaoke.simpleUpload.stopDevice")}
              </Button>
            </div>
          ) : null}

          {!localAnalysis.running && (
            <details
              data-testid="simple-pipeline-card"
              open={
                isPipelineRunning ||
                processingBusy ||
                processingStatus?.can_apply ||
                effectiveLifecycle === "FAILED" ||
                undefined
              }
              className={
                analyzing
                  ? "grid gap-2"
                  : "order-last border-t border-border pt-1 text-sm"
              }
            >
              <summary className="min-h-11 cursor-pointer content-center font-semibold text-primary-hover">
                {t("karaoke.simpleUpload.processingDetails")}
              </summary>
              <div className="grid min-w-0 gap-2">
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {imported.audio_type !== "UNKNOWN" ? (
                    <span className="rounded-md bg-sky px-2.5 py-1 text-sm font-bold text-primary-hover">
                      {t(
                        `karaoke.simpleUpload.audioTypes.${imported.audio_type}`,
                      )}
                    </span>
                  ) : null}
                  <span className="rounded-md bg-sky px-2.5 py-1 text-sm font-semibold">
                    {lyrics.lines.length && imported.lyrics_source === "NONE"
                      ? t("karaoke.simpleUpload.draftLyrics")
                      : t(
                          `karaoke.simpleUpload.lyricsSources.${imported.lyrics_source}`,
                        )}
                  </span>
                  <span className="rounded-md border border-border px-2.5 py-1 text-sm font-semibold tabular-nums">
                    {t("karaoke.simpleUpload.durationBadge", {
                      duration: formatKaraokeTime(imported.duration_ms),
                    })}
                  </span>
                  {imported.has_cover ? (
                    <span className="rounded-md bg-success-surface px-2.5 py-1 text-sm font-semibold text-success-ink">
                      {t("karaoke.simpleUpload.extractedCoverBadge")}
                    </span>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      data-testid="simple-pipeline-lifecycle"
                      className="rounded-md bg-sky px-2.5 py-1 text-xs font-extrabold text-primary-hover"
                    >
                      {t(
                        `karaoke.simpleUpload.lifecycle.${effectiveLifecycle}`,
                      )}
                    </span>
                    {(isPipelineRunning || effectiveLifecycle === "FAILED") && (
                      <span className="rounded-md border border-border px-2.5 py-1 text-xs font-semibold text-muted">
                        {effectiveWorkerOnline
                          ? t("karaoke.simpleUpload.workerOnlineBadge")
                          : t("karaoke.simpleUpload.workerOfflineBadge")}
                      </span>
                    )}
                    {processingStatus?.has_beat_grid ? (
                      <span className="rounded-md bg-success-surface px-2.5 py-1 text-xs font-bold text-success-ink">
                        {t("karaoke.simpleUpload.beatGridReady")}
                        {effectiveBpm ? ` · ${effectiveBpm} BPM` : ""}
                      </span>
                    ) : null}
                    {processingStatus?.has_pitch_contour ? (
                      <span className="rounded-md bg-success-surface px-2.5 py-1 text-xs font-bold text-success-ink">
                        {t("karaoke.simpleUpload.pitchContourReady")}
                      </span>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {processingStatus?.can_apply && processingStatus.job_id ? (
                      <Button
                        size="compact"
                        className="sm:w-auto"
                        disabled={processingBusy}
                        isLoading={processingBusy}
                        onClick={() => void handleApplyProcessingResult()}
                      >
                        {t("karaoke.simpleUpload.applyPipelineBtn")}
                      </Button>
                    ) : typeof importService.startSimpleProcessing ===
                        "function" &&
                      !isPipelineRunning &&
                      (effectiveWorkerOnline ||
                        effectiveLifecycle === "FAILED") ? (
                      <Button
                        variant="secondary"
                        size="compact"
                        className="sm:w-auto"
                        disabled={processingBusy}
                        isLoading={processingBusy}
                        onClick={() => void handleStartBackgroundProcessing()}
                      >
                        {effectiveLifecycle === "FAILED"
                          ? t("karaoke.simpleUpload.retryPipelineBtn")
                          : t("karaoke.simpleUpload.startPipelineBtn")}
                      </Button>
                    ) : null}
                  </div>
                </div>

                {isPipelineRunning || processingBusy ? (
                  typeof backendPipelinePct === "number" ? (
                    <AiProgressBar
                      active
                      label={t(
                        `karaoke.simpleUpload.lifecycle.${effectiveLifecycle}`,
                      )}
                      percent={backendPipelinePct}
                      size="sm"
                      testId="karaoke-simple-pipeline-progress"
                    />
                  ) : (
                    <p
                      role="status"
                      data-testid="karaoke-simple-pipeline-progress"
                    >
                      {t(
                        `karaoke.simpleUpload.lifecycle.${effectiveLifecycle}`,
                      )}
                    </p>
                  )
                ) : null}

                {processingStatus?.safe_error_code ? (
                  <p className="text-sm font-semibold text-warning">
                    {t(
                      `karaoke.processing.errorHints.${processingStatus.safe_error_code}`,
                    )}
                  </p>
                ) : processingStatus?.guidance_vi ||
                  imported.processing_notice ? (
                  <p className="text-sm text-muted">
                    {processingStatus?.guidance_vi ??
                      imported.processing_notice}
                  </p>
                ) : null}
              </div>
            </details>
          )}
          {!analyzing && (
            <>
              {playbackUrl ? (
                <div className="grid gap-1 rounded-control border border-border bg-sky/40 p-2 sm:gap-2 sm:p-3">
                  {visibleLine && !tapSyncActive ? (
                    <div
                      className="grid justify-items-center gap-1 py-1 text-center"
                      data-testid="quick-lyric-preview"
                    >
                      <PreviewLyric
                        key={imported.version_id + "/" + imported.revision}
                        line={visibleLine}
                        index={previewLine}
                        disabled={
                          handoffBusy ||
                          draftConflict ||
                          Boolean(localTimingProblems.length)
                        }
                        onPause={() => {
                          audioRef.current?.pause();
                          referencePlayer.current?.pause();
                        }}
                        onReplay={(original, text) => {
                          if (!lyrics.lines.includes(original)) return;
                          if (text !== original.text)
                            updateLineText(original.id, text);
                          playReviewLine(original);
                        }}
                      />
                      {lyrics.lines[previewLine + 1] && (
                        <p
                          className="viread-learning-content max-w-full text-base font-medium text-muted [overflow-wrap:anywhere]"
                          lang="vi"
                          dir="ltr"
                        >
                          {lyrics.lines[previewLine + 1].text}
                        </p>
                      )}
                    </div>
                  ) : null}
                  <audio
                    key={playbackUrl}
                    ref={audioRef}

                    aria-label={t("karaoke.simpleUpload.audioPreviewTitle")}
                    onPlaying={(event) => {
                      referencePlayer.current?.pause();
                      trackPreview(event.currentTarget, true);
                      if (canReview) setPreviewPlayed(true);
                    }}
                    onTimeUpdate={(event) => trackPreview(event.currentTarget)}
                    onCanPlay={() => setWaitingForPlayback(false)}
                    onError={() => {
                      previewFailedDuringPublish.current = true;
                      setPreviewPlayed(false);
                      setWaitingForPlayback(true);
                      setPreviewUnavailable(true);
                      if (preview) setPreview(null);
                      else setFailedLocalUrl(playbackUrl);
                    }}
                    controls
                    src={playbackUrl}
                    className="w-full min-w-0"
                  />

                  {visibleLine &&
                    !tapSyncActive &&
                    !localTimingProblems.length && (
                      <Button
                        size="touch"
                        variant="quiet"
                        fullWidth={false}
                        className="justify-self-center"
                        onClick={() =>
                          playReviewLine(lyrics.lines[reviewLineIndex])
                        }
                      >
                        {flaggedLines.length
                          ? t("karaoke.simpleUpload.checkClip", {
                              number: reviewLineIndex + 1,
                            })
                          : t("karaoke.simpleUpload.firstClip")}
                      </Button>
                    )}
                </div>
              ) : previewUnavailable ? (
                <StatusMessage tone="warning">
                  {t("karaoke.simpleUpload.previewUnavailable")}
                  <Button
                    size="touch"
                    variant="outline"
                    className="mt-2 sm:w-auto"
                    onClick={() =>
                      loadDraftPreview(
                        imported.song_id,
                        imported.revision,
                        imported.version_id,
                      )
                    }
                  >
                    {t("karaoke.simpleUpload.retryPreview")}
                  </Button>
                </StatusMessage>
              ) : null}

              {referenceUrl && (
                <audio
                  aria-hidden="true"
                  ref={referencePlayer}
                  preload="none"
                  src={referenceUrl}
                  onPlaying={(event) => {
                    audioRef.current?.pause();
                    trackPreview(event.currentTarget, true);
                    if (canReview) setPreviewPlayed(true);
                  }}
                  onTimeUpdate={(event) => trackPreview(event.currentTarget)}
                  onError={() => {
                    setReference(null);
                    setPreviewPlayed(false);
                  }}
                />
              )}
              {!requiresPairReview && (
                <div className="order-last flex flex-wrap justify-center">
                  {advancedAction(t("karaoke.simpleUpload.advancedEditBtn"))}
                </div>
              )}
              {hasEstimatedLyrics && (
                <p role="status" className="text-sm font-semibold text-warning">
                  {t("karaoke.simpleUpload.estimatedLyrics")}
                </p>
              )}
              {lyrics.lines.length === 0 ? (
                <div className="grid gap-3 rounded-control border-2 border-warning bg-warning-surface/40 p-4">
                  <p className="font-bold">
                    {t(
                      localAnalysis.retry
                        ? "karaoke.simpleUpload.noClearVocals"
                        : "karaoke.simpleUpload.missingLyricsPrompt",
                    )}
                  </p>
                  {!draftChanged &&
                    !draftConflict &&
                    !handoffBusy &&
                    !requiresPairReview &&
                    !processingStatus?.can_apply && (
                      <div className="flex flex-wrap gap-2">
                        <Button
                          className="sm:w-auto"
                          onClick={() => replacementPicker.current?.click()}
                        >
                          <FileMusic aria-hidden className="size-5" />
                          {t("karaoke.simpleUpload.pickVocalTrack")}
                        </Button>
                        <input
                          type="file"
                          hidden
                          ref={replacementPicker}
                          accept=".mp3,audio/mpeg"
                          aria-label={t("karaoke.simpleUpload.pickVocalTrack")}
                          onChange={(event) => {
                            const file = event.currentTarget.files?.[0];
                            event.currentTarget.value = "";
                            if (
                              !file ||
                              replacementFile.current ||
                              !validMp3(file)
                            )
                              return;
                            replacementFile.current = file;
                            resetForAnotherSong();
                          }}
                        />
                        {localAnalysis.retry && (
                          <Button
                            className="sm:w-auto"
                            variant="outline"
                            onClick={localAnalysis.retry}
                          >
                            {t("karaoke.simpleUpload.retryDevice")}
                          </Button>
                        )}
                      </div>
                    )}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm text-muted">
                      {t("karaoke.simpleUpload.missingLyricsHint")}
                    </span>
                    <label className="inline-flex min-h-11 cursor-pointer items-center text-sm font-bold text-primary-hover underline focus-within:outline-2 focus-within:outline-primary">
                      {t("karaoke.simpleUpload.chooseLyricsFileBtn")}
                      <input
                        aria-label={t(
                          "karaoke.simpleUpload.chooseLyricsFileAria",
                        )}
                        type="file"
                        accept=".lrc,.txt,text/plain"
                        className="sr-only"
                        disabled={readingLyrics}
                        onChange={(e) => {
                          void handleOptionalLyricsFile(
                            e.currentTarget.files?.[0] ?? null,
                            "step2",
                          );
                          e.currentTarget.value = "";
                        }}
                      />
                    </label>
                  </div>
                  <textarea
                    aria-label={t("karaoke.simpleUpload.pasteLyricsAria")}
                    rows={5}
                    disabled={readingLyrics}
                    className={`${karaokeTextareaClass} viread-learning-content`}
                    dir="ltr"
                    lang="vi"
                    placeholder={t(
                      "karaoke.simpleUpload.pasteLyricsPlaceholder",
                    )}
                    value={inlineLyricsInput}
                    onChange={(e) => setInlineLyricsInput(e.target.value)}
                  />
                  <Button
                    className="sm:w-auto"
                    disabled={readingLyrics || !inlineLyricsInput.trim()}
                    onClick={() => handleApplyInlineLyrics()}
                  >
                    {t("karaoke.simpleUpload.applyInlineLyricsBtn")}
                  </Button>
                </div>
              ) : (
                <div className="grid gap-4 empty:hidden">
                  {flaggedLines.length > 0 ? (
                    <details
                      aria-label={t("karaoke.simpleUpload.flaggedLinesAria")}
                      className="grid gap-3 rounded-control border border-warning bg-warning-surface/40 px-3 py-1"
                    >
                      <summary className="min-h-11 cursor-pointer content-center font-bold">
                        {t("karaoke.simpleUpload.flaggedLinesTitle", {
                          count: flaggedLines.length,
                        })}
                      </summary>
                      <ul className="grid gap-3">
                        {flaggedLines.map((flag) => {
                          const line = lyrics.lines.find(
                            (item) => item.id === flag.line_id,
                          );
                          return (
                            <li
                              key={flag.line_id}
                              className="grid gap-2 rounded-control border border-border bg-white p-3"
                            >
                              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-sm">
                                <span className="font-bold">
                                  {t("karaoke.simpleUpload.flaggedLinePrefix", {
                                    number: flag.line_index + 1,
                                  })}{" "}
                                  ·{" "}
                                  <span className="text-warning">
                                    {flag.flag === "NEEDS_REVIEW"
                                      ? t(
                                          "karaoke.simpleUpload.flagNeedsReview",
                                        )
                                      : t(
                                          "karaoke.simpleUpload.flagNeedsTimingCheck",
                                        )}
                                  </span>
                                </span>
                                <div className="flex min-w-0 flex-wrap items-center gap-2">
                                  <span className="tabular-nums text-muted">
                                    {formatLyricTimestamp(
                                      line?.start_ms ?? null,
                                    )}{" "}
                                    –{" "}
                                    {formatLyricTimestamp(line?.end_ms ?? null)}
                                  </span>
                                  {line ? (
                                    <Button
                                      variant="quiet"
                                      size="compact"
                                      className="sm:w-auto"
                                      disabled={!playbackUrl && !referenceUrl}
                                      onClick={() => playReviewLine(line)}
                                    >
                                      {t("karaoke.simpleUpload.playSegmentBtn")}
                                    </Button>
                                  ) : null}
                                </div>
                              </div>
                              <input
                                aria-label={t(
                                  "karaoke.simpleUpload.quickEditLineAria",
                                  { number: flag.line_index + 1 },
                                )}
                                className={`${karaokeInputClass} viread-learning-content`}
                                dir="ltr"
                                lang="vi"
                                maxLength={300}
                                value={line?.text ?? flag.text}
                                onChange={(e) =>
                                  updateLineText(flag.line_id, e.target.value)
                                }
                              />
                              <p className="text-xs text-muted">
                                {flag.reason}
                              </p>
                            </li>
                          );
                        })}
                      </ul>
                    </details>
                  ) : null}
                </div>
              )}

              <details
                className="min-w-0 rounded-control border border-border bg-white px-3 py-1"
                open={
                  localTimingProblems.length > 0 ||
                  tapSyncActive ||
                  !title.trim() ||
                  !sourceNote.trim() ||
                  !usageNote.trim() ||
                  minGrade > maxGrade ||
                  undefined
                }
              >
                <summary className="min-h-11 cursor-pointer content-center font-bold text-primary-hover">
                  {t("karaoke.simpleUpload.editDetails")}
                </summary>
                <div className="grid min-w-0 gap-3 pb-3">
                  {lyrics.lines.length > 0 && (
                    <>
                      <details
                        open={
                          localTimingProblems.length > 0 ||
                          tapSyncActive ||
                          undefined
                        }
                        className="rounded-control border border-border bg-white px-3 py-1"
                      >
                        <summary className="min-h-11 cursor-pointer content-center font-bold">
                          {t("karaoke.simpleUpload.tapSyncTitle")}
                        </summary>
                        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <p className="text-sm text-muted">
                              {t("karaoke.simpleUpload.tapSyncHint")}
                            </p>
                          </div>
                          {!tapSyncActive ? (
                            <Button
                              variant="secondary"
                              size="compact"
                              className="sm:w-auto"
                              disabled={!playbackUrl}
                              onClick={startTapSync}
                            >
                              {t("karaoke.simpleUpload.startTapSyncBtn")}
                            </Button>
                          ) : (
                            <Button
                              variant="quiet"
                              size="compact"
                              className="sm:w-auto"
                              onClick={() => {
                                setTapSyncActive(false);
                                setTapIndex(0);
                                setTapStarts([]);
                                audioRef.current?.pause();
                              }}
                            >
                              {t("karaoke.simpleUpload.closeTapSyncBtn")}
                            </Button>
                          )}
                        </div>

                        {tapSyncActive && lyrics.lines[tapIndex] ? (
                          <div
                            ref={tapRegionRef}
                            tabIndex={0}
                            role="region"
                            aria-label={t(
                              "karaoke.simpleUpload.tapSyncRegionAria",
                            )}
                            onKeyDown={handleTapRegionKeyDown}
                            className="grid gap-3 rounded-control border-2 border-primary bg-sky p-4 focus-visible:outline-3 focus-visible:outline-primary"
                          >
                            <p className="text-sm font-bold text-primary-hover">
                              {t("karaoke.simpleUpload.tapSyncProgress", {
                                current: tapIndex + 1,
                                total: lyrics.lines.length,
                              })}
                            </p>
                            <p
                              className="viread-learning-content text-xl font-extrabold"
                              dir="ltr"
                              lang="vi"
                            >
                              “{lyrics.lines[tapIndex].text}”
                            </p>
                            <div className="flex flex-wrap gap-2">
                              <Button className="sm:w-auto" onClick={recordTap}>
                                {t("karaoke.simpleUpload.tapNextLineBtn")}
                              </Button>
                              <Button
                                variant="secondary"
                                className="sm:w-auto"
                                disabled={tapIndex === 0}
                                onClick={undoTap}
                              >
                                {t("karaoke.simpleUpload.undoTapBtn")}
                              </Button>
                            </div>
                          </div>
                        ) : null}
                      </details>

                      <details className="rounded-control border border-border bg-white px-3 py-1">
                        <summary className="min-h-11 cursor-pointer content-center text-sm font-bold text-primary-hover">
                          {t("karaoke.simpleUpload.editAllLyricsSummary", {
                            count: lyrics.lines.length,
                          })}
                        </summary>
                        <ul className="mt-3 grid gap-2">
                          {lyrics.lines.map((line, idx) => (
                            <li
                              key={line.id}
                              className="grid gap-1 sm:grid-cols-[120px_1fr] sm:items-center"
                            >
                              <span className="text-xs font-semibold tabular-nums text-muted">
                                #{idx + 1} ·{" "}
                                {formatLyricTimestamp(line.start_ms)}
                              </span>
                              <input
                                aria-label={t(
                                  "karaoke.simpleUpload.lineTextAria",
                                  {
                                    number: idx + 1,
                                  },
                                )}
                                className={`${karaokeInputClass} viread-learning-content`}
                                dir="ltr"
                                lang="vi"
                                maxLength={300}
                                value={line.text}
                                onChange={(e) =>
                                  updateLineText(line.id, e.target.value)
                                }
                              />
                            </li>
                          ))}
                        </ul>
                      </details>
                    </>
                  )}
                  <div className="grid gap-4 md:grid-cols-2">
                    <label className="grid min-w-0 gap-1.5 font-bold md:col-span-2">
                      {t("karaoke.simpleUpload.songTitleLabel")}
                      <input
                        aria-label={t("karaoke.simpleUpload.songTitleLabel")}
                        className={`${karaokeInputClass} viread-learning-content`}
                        dir="ltr"
                        lang="vi"
                        maxLength={200}
                        value={title}
                        onChange={(e) => {
                          setTitle(e.target.value.normalize("NFC"));
                          setPreviewPlayed(false);
                        }}
                      />
                    </label>
                    <label className="grid min-w-0 gap-1.5 font-bold sm:col-span-2">
                      {t("karaoke.simpleUpload.songAuthorLabel")}
                      <input
                        aria-label={t("karaoke.simpleUpload.songAuthorLabel")}
                        className={`${karaokeInputClass} viread-learning-content`}
                        dir="ltr"
                        lang="vi"
                        maxLength={200}
                        value={author}
                        onChange={(e) => {
                          setAuthor(e.target.value.normalize("NFC"));
                          setPreviewPlayed(false);
                        }}
                      />
                    </label>
                    <label className="grid gap-1.5 font-bold">
                      {t("karaoke.simpleUpload.minGradeLabel")}
                      <select
                        aria-label={t("karaoke.simpleUpload.minGradeLabel")}
                        className={karaokeInputClass}
                        value={minGrade}
                        onChange={(e) => {
                          setMinGrade(Number(e.target.value));
                          setPreviewPlayed(false);
                        }}
                      >
                        {[1, 2, 3, 4, 5].map((grade) => (
                          <option key={grade} value={grade}>
                            {t("karaoke.simpleUpload.gradeOption", { grade })}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="grid gap-1.5 font-bold">
                      {t("karaoke.simpleUpload.maxGradeLabel")}
                      <select
                        aria-label={t("karaoke.simpleUpload.maxGradeLabel")}
                        className={karaokeInputClass}
                        value={maxGrade}
                        onChange={(e) => {
                          setMaxGrade(Number(e.target.value));
                          setPreviewPlayed(false);
                        }}
                      >
                        {[1, 2, 3, 4, 5].map((grade) => (
                          <option key={grade} value={grade}>
                            {t("karaoke.simpleUpload.gradeOption", { grade })}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="grid gap-1.5 font-bold">
                      {t("karaoke.simpleUpload.sourceNoteLabel")}
                      <input
                        aria-label={t("karaoke.simpleUpload.sourceNoteLabel")}
                        className={karaokeInputClass}
                        maxLength={1000}
                        value={sourceNote}
                        onChange={(e) => {
                          setSourceNote(e.target.value.normalize("NFC"));
                          setPreviewPlayed(false);
                        }}
                      />
                    </label>
                    <label className="grid gap-1.5 font-bold">
                      {t("karaoke.simpleUpload.usageNoteLabel")}
                      <input
                        aria-label={t("karaoke.simpleUpload.usageNoteLabel")}
                        className={karaokeInputClass}
                        maxLength={1000}
                        value={usageNote}
                        onChange={(e) => {
                          setUsageNote(e.target.value.normalize("NFC"));
                          setPreviewPlayed(false);
                        }}
                      />
                    </label>
                  </div>
                </div>
              </details>
              {minGrade > maxGrade ? (
                <StatusMessage tone="error">
                  {t("karaoke.simpleUpload.errors.invalidGradeRange")}
                </StatusMessage>
              ) : null}
              {localTimingProblems.length > 0 ? (
                <StatusMessage tone="warning">
                  {t("karaoke.simpleUpload.timingProblemsPrefix")}{" "}
                  {localTimingProblems[0]}
                </StatusMessage>
              ) : null}

              {requiresPairReview ? (
                <>
                  <p className="text-sm text-muted">
                    {t("karaoke.simpleUpload.pairReviewHint")}
                  </p>
                  {advancedAction(
                    t("karaoke.simpleUpload.openAdvancedEditorBtn"),
                  )}
                </>
              ) : (
                <div
                  className="grid min-w-0 gap-2"
                  aria-label={t("karaoke.simpleUpload.step3Aria")}
                >
                  {canReview && !previewPlayed && (
                    <p
                      className="text-sm font-bold text-primary-hover"
                      role="status"
                    >
                      {t("karaoke.simpleUpload.listenFirst")}
                    </p>
                  )}
                  <p
                    id="quick-approval"
                    className="text-sm leading-snug text-ink"
                  >
                    {t("karaoke.simpleUpload.approval", {
                      min: minGrade,
                      max: maxGrade,
                    })}
                  </p>
                  <Button
                    aria-describedby="quick-approval"
                    disabled={!canPublish}
                    isLoading={publishing}
                    size="touch"
                    className="min-h-13 w-full"
                    onClick={() => void handleSimplePublish()}
                  >
                    {t("karaoke.simpleUpload.publishBtn")}
                  </Button>
                </div>
              )}
            </>
          )}
        </Card>
      ) : null}
      <KaraokeConfirmModal
        onClose={() => setSwitchRequest(null)}
        request={switchRequest}
      />
    </fieldset>
  );
}
