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
import { useRouter } from "next/navigation";
import { AdminPageHeader } from "@/components/admin/admin-ui";
import {
  KaraokeConfirmModal,
  type KaraokeConfirmRequest,
} from "@/components/admin/karaoke/karaoke-confirm-modal";
import { karaokeInputClass } from "@/components/admin/karaoke/song-metadata-form";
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
import { importLyrics } from "@/lib/karaoke/lyrics-import";
import {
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
const MIN_INSTRUMENTAL_CONFIDENCE_TO_SKIP_TRANSCRIPTION = 0.85;
const PIPELINE_POLL_INTERVAL_MS = 3000;

const ACTIVE_PIPELINE_STATES = new Set<SimplePipelineLifecycleState>([
  "QUEUED",
  "SEPARATING_AUDIO",
  "TRANSCRIBING_LYRICS",
  "ALIGNING_LYRICS",
  "ANALYZING_RHYTHM",
  "ANALYZING_MELODY",
]);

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

  // Step 1 state (MP3 selection + instant client classification)
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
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
  const [autoTranscribe, setAutoTranscribe] = useState(true);
  const [enableBackgroundProcessing, setEnableBackgroundProcessing] =
    useState(true);

  // Import & Review (Steps 2–3) state
  const [importing, setImporting] = useState(false);
  const [imported, setImported] = useState<SimpleImportResult | null>(null);
  const [preview, setPreview] = useState<KaraokePreview | null>(null);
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
  const [processingReviewConfirmed, setProcessingReviewConfirmed] =
    useState(false);

  // Tap-to-sync mini-mode
  const [tapSyncActive, setTapSyncActive] = useState(false);
  const [tapIndex, setTapIndex] = useState(0);
  const [tapStarts, setTapStarts] = useState<number[]>([]);

  // Step 3 editable metadata & UNCHECKED-by-default safety compliance checkboxes
  const [title, setTitle] = useState("");
  const [author, setAuthor] = useState("");
  const [minGrade, setMinGrade] = useState(1);
  const [maxGrade, setMaxGrade] = useState(5);
  const [sourceNote, setSourceNote] = useState("");
  const [usageNote, setUsageNote] = useState("");
  const [rightsConfirmed, setRightsConfirmed] = useState(false);
  const [childSafeConfirmed, setChildSafeConfirmed] = useState(false);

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
  const stopPreviewAt = useRef<number | null>(null);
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
      const { signal } = controller;
      adminService
        .preview(songId, revision, versionId, signal)
        .then((loadedPreview) => {
          if (!signal?.aborted) setPreview(loadedPreview);
        })
        .catch(() => {
          // Local blob preview remains usable if preview fetch is unavailable.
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
    (result: SimpleImportResult) => {
      setImported(result);
      setDraftConflict(false);
      if (result.published && result.song.published) {
        setPublishedDetail(result.song);
        setMinGrade(result.song.published.min_grade);
        setMaxGrade(result.song.published.max_grade);
        setNotice("");
        return;
      }
      setProcessingStatus(null);
      setProcessingReviewConfirmed(false);
      const draft = result.song.draft;
      setLyrics(draft?.lyrics ?? { format_version: 1, lines: [] });
      setFlaggedLines(result.flagged_lines);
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
      setNotice(result.guidance_vi);

      loadDraftPreview(result.song_id, result.revision, result.version_id);
    },
    [
      defaultSourceNote,
      defaultUsageNote,
      loadDraftPreview,
      step1MinGrade,
      step1MaxGrade,
    ],
  );

  const uploadIntent = useRef<string | null>(null);
  const [recovering, setRecovering] = useState(false);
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
    const key = new URL(window.location.href).searchParams.get("upload");
    if (!key || !/^[0-9a-f-]{36}$/i.test(key)) return;
    uploadIntent.current = key;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const result = await resume!(key!, controller.signal);
        if (controller.signal.aborted) return;
        if (!hasImport) {
          setRightsConfirmed(result.rights_confirmed === true);
          setChildSafeConfirmed(result.child_safe_confirmed === true);
        }
        if (hasImport && protectLocalDraft(result.revision)) return;
        displayImport(result);
        if (result.pending_analysis)
          timer = setTimeout(refresh, PIPELINE_POLL_INTERVAL_MS);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (isServiceError(err) && [401, 403, 404, 409].includes(err.status)) {
          if (err.status !== 404) setError(karaokeErrorMessage(err));
          if (err.status === 403 || err.status === 409) {
            uploadIntent.current = null;
            const url = new URL(window.location.href);
            url.searchParams.delete("upload");
            window.history.replaceState(window.history.state, "", url);
          }
        } else {
          setError(karaokeErrorMessage(err));
          timer = setTimeout(refresh, PIPELINE_POLL_INTERVAL_MS);
        }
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
      setProcessingReviewConfirmed(false);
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
    processingStatus,
    publishedDetail,
    showAppliedDraft,
  ]);

  /** Kiểm tra tệp và tạo nguồn nghe thử cục bộ; đổi tệp sẽ xóa kết quả cùng xác nhận của tệp trước. */
  async function handleFileSelection(file: File | null) {
    if (!file || requestRef.current || imported || recovering) return;
    classificationRequest.current?.abort();
    classificationRequest.current = null;
    setClassifying(false);
    setSelectedFile(null);
    setClassification(null);
    setError("");
    setNotice("");
    if (!/\.mp3$/i.test(file.name)) {
      setError(t("karaoke.simpleUpload.errors.mp3Only"));
      return;
    }
    if (file.size <= 0) {
      setError(t("karaoke.simpleUpload.errors.emptyFile"));
      return;
    }
    if (file.size > MAX_AUDIO_BYTES) {
      setError(t("karaoke.simpleUpload.errors.maxAudioSize"));
      return;
    }

    if (
      importService.resumeSimpleImport &&
      selectedFile &&
      file !== selectedFile
    )
      uploadIntent.current = null;
    setSelectedFile(file);
    setClassifying(true);
    const controller = new AbortController();
    classificationRequest.current = controller;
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
    await handleAutoCreate(file, detected);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragActive(false);
    const file = event.dataTransfer.files?.[0] ?? null;
    void handleFileSelection(file);
  }

  /** Đọc tệp lời bổ sung để gửi cùng MP3 khi cần đối chiếu hoặc khi bản nhạc không có giọng hát. */
  async function handleOptionalLyricsFile(
    file: File | null,
    target: "step1" | "step2",
  ) {
    if (!file) return;
    setError("");
    if (file.size > 256 * 1024) {
      setError(t("karaoke.simpleUpload.errors.lyricsFileTooLarge"));
      return;
    }
    try {
      const text = await file.text();
      if (target === "step1") {
        setStep1LyricsText(text);
      } else {
        setInlineLyricsInput(text);
      }
    } catch {
      setError(t("karaoke.simpleUpload.errors.lyricsFileUnreadable"));
    }
  }

  /**
   * Gửi MP3 và các thông tin đã có để server tạo bản nháp, tìm lời và lên lịch xử lý phù hợp.
   * Theo dõi request/receipt để tránh áp dụng kết quả của lần tải tệp đã bị thay thế.
   */
  async function handleAutoCreate(
    file: File,
    detected: AudioClassificationResult | null,
  ) {
    if (requestRef.current || importing) return;
    let audioType = audioTypeOverride;
    if (audioType === "AUTO") {
      audioType = detected?.audioType ?? "UNKNOWN";
      if (
        audioType === "INSTRUMENTAL_ONLY" &&
        (detected?.confidence ?? 0) <
          MIN_INSTRUMENTAL_CONFIDENCE_TO_SKIP_TRANSCRIPTION
      ) {
        audioType = "UNKNOWN";
      }
    }
    if (step1MinGrade > step1MaxGrade) {
      setError(t("karaoke.simpleUpload.errors.invalidGradeRange"));
      return;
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
          lyrics_text: step1LyricsText.trim() || undefined,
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
          rights_confirmed: rightsConfirmed,
          child_safe_confirmed: childSafeConfirmed,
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
        if (isServiceError(err) && err.status === 409) {
          uploadIntent.current = null;
          const url = new URL(window.location.href);
          url.searchParams.delete("upload");
          window.history.replaceState(window.history.state, "", url);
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
  function handleApplyInlineLyrics() {
    if (!imported || !inlineLyricsInput.trim()) return;
    setError("");
    const raw = inlineLyricsInput.trim();
    const looksLikeLrc = /\[\d{1,3}:[0-5]\d/.test(raw);
    try {
      const { lyrics: next } = importLyrics(
        raw,
        looksLikeLrc ? "lrc" : "txt",
        imported.duration_ms,
      );
      setLyrics(next);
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
      setProcessingReviewConfirmed(false);
      setNotice(
        t(
          looksLikeLrc
            ? "karaoke.simpleUpload.lrcAppliedNotice"
            : "karaoke.simpleUpload.plainLyricsAppliedNotice",
          { count: next.lines.length },
        ),
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t("karaoke.simpleUpload.errors.lrcFormat"),
      );
    }
  }

  /**
   * Chuẩn hóa lời sửa và giữ timing của các tiếng không đổi ở đầu/cuối câu.
   * Tiếng thêm mới chưa rõ thời gian được để null; mọi sửa lời đều yêu cầu duyệt lại.
   */
  function updateLineText(lineId: string, nextTextRaw: string) {
    const cleaned = nextTextRaw.normalize("NFC").replace(/\p{Cc}/gu, "");
    setProcessingReviewConfirmed(false);
    setLyrics((current) => ({
      ...current,
      lines: current.lines.map((line): KaraokeLine => {
        if (line.id !== lineId || line.text === cleaned) return line;
        if (!line.syllables) return { ...line, text: cleaned };
        const tokens = canonicalLyricText(cleaned).split(/\s+/).filter(Boolean);
        const old = line.syllables;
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
    const audio = referencePlayer.current ?? audioRef.current;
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
    stopPreviewAt.current = endMs / 1000;
    audio.currentTime = Math.max(0, startMs / 1000);
    void Promise.resolve(audio.play?.()).catch(() => {});
  }

  function stopAtLineEnd(audio: HTMLAudioElement) {
    if (
      stopPreviewAt.current !== null &&
      audio.currentTime >= stopPreviewAt.current
    ) {
      audio.pause();
      stopPreviewAt.current = null;
    }
  }

  /** Cho admin nghe từ đầu và bấm theo lúc mỗi câu bắt đầu để sửa mốc theo câu. */
  function startTapSync() {
    stopPreviewAt.current = null;
    referencePlayer.current?.pause();
    if (!lyrics.lines.length) return;
    setTapSyncActive(true);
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
      setProcessingReviewConfirmed(false);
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

  const playbackUrl = preview?.audio_url ?? localAudioUrl;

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
  const requiresProcessingReview = Boolean(
    (processingStatus?.review_required ?? activeReviewMeta?.required) &&
    !(processingStatus?.reviewed ?? activeReviewMeta?.reviewed),
  );

  // Chỉ mở nút xuất bản khi nội dung/timing hợp lệ, xử lý nền đã xong và có đủ xác nhận.
  // Đây là kiểm tra hỗ trợ UI; server vẫn kiểm tra độc lập khi nhận yêu cầu xuất bản.
  const canPublish = Boolean(
    imported &&
    !publishedDetail &&
    !publishing &&
    !processingBusy &&
    !draftConflict &&
    !requiresPairReview &&
    !isPipelineRunning &&
    !processingStatus?.can_apply &&
    rightsConfirmed &&
    childSafeConfirmed &&
    processingReviewConfirmed &&
    title.trim() &&
    sourceNote.trim() &&
    usageNote.trim() &&
    minGrade <= maxGrade &&
    lyrics.lines.length > 0 &&
    !hasEmptyLineText &&
    localTimingProblems.length === 0,
  );

  /** Gửi nội dung đã duyệt và các xác nhận để server kiểm tra lần cuối trước khi đưa bài vào thư viện bé. */
  async function handleSimplePublish() {
    if (!imported || !canPublish) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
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
      if (requiresProcessingReview && draft) {
        const draftChanged =
          draft.title !== trimmedTitle ||
          draft.author !== trimmedAuthor ||
          draft.min_grade !== minGrade ||
          draft.max_grade !== maxGrade ||
          draft.source_note !== trimmedSourceNote ||
          draft.usage_note !== trimmedUsageNote ||
          JSON.stringify(draft.lyrics) !== JSON.stringify(lyrics);

        let reviewedSource = imported.song;
        if (draftChanged) {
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
          publishRevision = reviewedSource.revision;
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
          publishRevision = confirmed.revision;
        }

        // Bản sửa và xác nhận duyệt đã được lưu ở revision này.
        const published = await importService.simplePublish(
          imported.song_id,
          {
            expected_revision: publishRevision,
            draft_version_id: draftVersionId,
            rights_confirmed: rightsConfirmed,
            child_safe_confirmed: childSafeConfirmed,
            confirmed_listened: processingReviewConfirmed,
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
          rights_confirmed: rightsConfirmed,
          child_safe_confirmed: childSafeConfirmed,
          confirmed_listened: processingReviewConfirmed,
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
    setAutoTranscribe(true);
    setEnableBackgroundProcessing(true);
    setImported(null);
    setProcessingStatus(null);
    setProcessingBusy(false);
    setProcessingReviewConfirmed(false);
    setPreview(null);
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
    setRightsConfirmed(false);
    setChildSafeConfirmed(false);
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
    classifying ||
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
        pendingLyrics = importLyrics(
          raw,
          /\[\d{1,3}:[0-5]\d/.test(raw) ? "lrc" : "txt",
          imported.duration_ms,
        ).lyrics;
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

  const currentStep = publishedDetail ? 3 : imported ? 2 : 1;

  return (
    <fieldset className="grid min-w-0 gap-6" disabled={savingForAdvanced}>
      <AdminPageHeader
        eyebrow={t("karaoke.simpleUpload.eyebrow")}
        title={t("karaoke.simpleUpload.title")}
        description={t("karaoke.simpleUpload.description")}
        actions={
          <div className="flex flex-wrap gap-2">
            {advancedAction(t("karaoke.simpleUpload.advancedEditBtn"))}
            {onSwitchWizard ? (
              <Button
                variant="quiet"
                size="compact"
                className="sm:w-auto"
                onClick={onSwitchWizard}
              >
                {t("karaoke.simpleUpload.wizardSwitchBtn")}
              </Button>
            ) : null}
            <ButtonLink
              href="/admin/karaoke"
              variant="quiet"
              size="compact"
              className="sm:w-auto"
            >
              {t("karaoke.simpleUpload.backToListBtn")}
            </ButtonLink>
          </div>
        }
      />

      <ol
        aria-label={t("karaoke.simpleUpload.stepsAria")}
        className="grid gap-2 sm:grid-cols-3"
      >
        {[
          { step: 1, label: t("karaoke.simpleUpload.steps.step1") },
          { step: 2, label: t("karaoke.simpleUpload.steps.step2") },
          { step: 3, label: t("karaoke.simpleUpload.steps.step3") },
        ].map(({ step, label }) => {
          const active = currentStep === step;
          const completed = currentStep > step || Boolean(publishedDetail);
          return (
            <li
              key={step}
              aria-current={active ? "step" : undefined}
              className={`rounded-control border px-4 py-3 text-sm font-bold ${
                active
                  ? "border-primary bg-sky text-primary-hover"
                  : completed
                    ? "border-success-surface bg-success-surface text-success-ink"
                    : "border-border bg-white text-muted"
              }`}
            >
              {label}
            </li>
          );
        })}
      </ol>

      {error ? <StatusMessage tone="error">{error}</StatusMessage> : null}
      {notice ? <StatusMessage tone="info">{notice}</StatusMessage> : null}

      {publishedDetail ? (
        <Card className="grid gap-4">
          <StatusMessage
            tone="success"
            title={t("karaoke.simpleUpload.publishedTitle")}
          >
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

      {!imported && !publishedDetail ? (
        <Card className="grid gap-5">
          <h2 className="text-xl font-extrabold">
            {t("karaoke.simpleUpload.step1Heading")}
          </h2>

          <details className="rounded-control border border-border bg-white p-4">
            <summary className="cursor-pointer font-bold text-primary-hover">
              {t("karaoke.simpleUpload.step1OptionsSummary")}
            </summary>
            <fieldset
              disabled={classifying || importing}
              className="mt-4 grid gap-4 md:grid-cols-2"
            >
              <label className="flex items-center gap-2 text-sm font-semibold">
                {t("karaoke.simpleUpload.audioTypeLabel")}
                <select
                  aria-label={t("karaoke.simpleUpload.audioTypeAria")}
                  className="min-h-10 rounded-control border border-border bg-white px-2.5 py-1 text-sm"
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
                  <label className="cursor-pointer text-sm font-semibold text-primary-hover underline">
                    {t("karaoke.simpleUpload.uploadLyricsQuickBtn")}
                    <input
                      aria-label={t("karaoke.simpleUpload.step1LyricsFileAria")}
                      type="file"
                      accept=".lrc,.txt,text/plain"
                      className="sr-only"
                      onChange={(e) =>
                        void handleOptionalLyricsFile(
                          e.target.files?.[0] ?? null,
                          "step1",
                        )
                      }
                    />
                  </label>
                </div>
                <textarea
                  id="simple-step1-lyrics"
                  aria-label={t("karaoke.simpleUpload.step1LyricsLabel")}
                  rows={4}
                  className={`${karaokeInputClass} viread-learning-content`}
                  dir="ltr"
                  lang="vi"
                  placeholder={t("karaoke.simpleUpload.step1LyricsPlaceholder")}
                  value={step1LyricsText}
                  onChange={(e) => setStep1LyricsText(e.target.value)}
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
              <p className="text-sm font-semibold md:col-span-2">
                {t("karaoke.simpleUpload.autoPublishHint")}
              </p>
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
              <label className="flex min-h-11 items-center gap-3 text-sm font-semibold">
                <input
                  type="checkbox"
                  checked={rightsConfirmed}
                  onChange={(e) => setRightsConfirmed(e.target.checked)}
                />
                {t("karaoke.simpleUpload.rightsConfirmLabel")}
              </label>
              <label className="flex min-h-11 items-center gap-3 text-sm font-semibold">
                <input
                  type="checkbox"
                  checked={childSafeConfirmed}
                  onChange={(e) => setChildSafeConfirmed(e.target.checked)}
                />
                {t("karaoke.simpleUpload.childSafeConfirmLabel")}
              </label>
            </fieldset>
          </details>

          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
            className={`grid gap-3 rounded-card border-2 border-dashed p-6 text-center transition-colors ${
              dragActive
                ? "border-primary bg-sky"
                : "border-border bg-sky/40 hover:border-primary/60"
            }`}
          >
            <p className="text-lg font-bold">
              {selectedFile
                ? t("karaoke.simpleUpload.selectedFile", {
                    name: selectedFile.name,
                  })
                : t("karaoke.simpleUpload.dropzonePrompt")}
            </p>
            <p className="text-sm text-muted">
              {t("karaoke.simpleUpload.dropzoneHint")}
            </p>
            <div className="mx-auto">
              <label className="inline-flex min-h-12 cursor-pointer items-center justify-center rounded-control bg-white px-5 py-2.5 font-bold text-primary-hover shadow-sm ring-1 ring-border hover:bg-sky">
                <span>
                  {selectedFile
                    ? t("karaoke.simpleUpload.chooseOtherMp3Btn")
                    : t("karaoke.simpleUpload.chooseMp3Btn")}
                </span>
                <input
                  aria-label={t("karaoke.simpleUpload.chooseMp3Aria")}
                  type="file"
                  disabled={importing}
                  accept=".mp3,audio/mpeg"
                  className="sr-only"
                  onChange={(e) =>
                    void handleFileSelection(e.target.files?.[0] ?? null)
                  }
                />
              </label>
            </div>
          </div>

          {classifying ? (
            <p role="status">{t("karaoke.simpleUpload.analyzingAudio")}</p>
          ) : null}

          {selectedFile && error && !classifying && !importing ? (
            <Button
              className="sm:w-auto"
              onClick={() =>
                void handleAutoCreate(selectedFile, classification)
              }
            >
              {t("karaoke.simpleUpload.autoCreateBtn")}
            </Button>
          ) : null}
          {importing || recovering ? (
            <p role="status" data-testid="karaoke-simple-import-progress">
              {recovering
                ? tCommon("aiProgress.preparing")
                : tCommon("aiProgress.uploading")}
            </p>
          ) : null}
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
        <>
          <Card
            aria-label={t("karaoke.simpleUpload.step2Aria")}
            className="grid gap-5"
          >
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="grid gap-1">
                <h2 className="text-xl font-extrabold">
                  {t("karaoke.simpleUpload.step2Heading")}
                </h2>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <span className="rounded-md bg-sky px-2.5 py-1 text-sm font-bold text-primary-hover">
                    {t(
                      `karaoke.simpleUpload.audioTypes.${imported.audio_type}`,
                    )}
                  </span>
                  <span className="rounded-md bg-sky px-2.5 py-1 text-sm font-semibold">
                    {t(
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
              </div>
              {preview?.cover_url ? (
                // Signed/dynamic remote media URLs are rendered directly without Next image host proxying.
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={preview.cover_url}
                  alt={t("karaoke.simpleUpload.coverAlt", { title })}
                  className="size-20 rounded-control border border-border object-cover"
                  decoding="async"
                  loading="lazy"
                />
              ) : null}
            </div>

            <div
              data-testid="simple-pipeline-card"
              className="grid gap-3 rounded-control border border-border bg-white p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    data-testid="simple-pipeline-lifecycle"
                    className="rounded-md bg-sky px-2.5 py-1 text-xs font-extrabold text-primary-hover"
                  >
                    {t(`karaoke.simpleUpload.lifecycle.${effectiveLifecycle}`)}
                  </span>
                  <span className="rounded-md border border-border px-2.5 py-1 text-xs font-semibold text-muted">
                    {effectiveWorkerOnline
                      ? t("karaoke.simpleUpload.workerOnlineBadge")
                      : t("karaoke.simpleUpload.workerOfflineBadge")}
                  </span>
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
                    {t(`karaoke.simpleUpload.lifecycle.${effectiveLifecycle}`)}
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
                  {processingStatus?.guidance_vi ?? imported.processing_notice}
                </p>
              ) : null}
            </div>

            {playbackUrl ? (
              <div className="grid gap-2 rounded-control border border-border bg-sky/40 p-3">
                <p className="text-sm font-bold">
                  {t("karaoke.simpleUpload.audioPreviewTitle")}
                </p>
                <audio
                  ref={audioRef}
                  onTimeUpdate={(event) => stopAtLineEnd(event.currentTarget)}
                  controls
                  src={playbackUrl}
                  className="w-full"
                />
              </div>
            ) : null}

            {(referenceUrl ?? localAudioUrl) && (
              <audio
                aria-hidden="true"
                ref={referencePlayer}
                preload="none"
                src={referenceUrl ?? localAudioUrl ?? undefined}
                onTimeUpdate={(event) => stopAtLineEnd(event.currentTarget)}
              />
            )}
            {isPipelineRunning || processingBusy ? null : lyrics.lines
                .length === 0 ? (
              <div className="grid gap-3 rounded-control border-2 border-warning bg-warning-surface/40 p-4">
                <p className="font-bold">
                  {t("karaoke.simpleUpload.missingLyricsPrompt")}
                </p>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm text-muted">
                    {t("karaoke.simpleUpload.missingLyricsHint")}
                  </span>
                  <label className="cursor-pointer text-sm font-bold text-primary-hover underline">
                    {t("karaoke.simpleUpload.chooseLyricsFileBtn")}
                    <input
                      aria-label={t(
                        "karaoke.simpleUpload.chooseLyricsFileAria",
                      )}
                      type="file"
                      accept=".lrc,.txt,text/plain"
                      className="sr-only"
                      onChange={(e) =>
                        void handleOptionalLyricsFile(
                          e.target.files?.[0] ?? null,
                          "step2",
                        )
                      }
                    />
                  </label>
                </div>
                <textarea
                  aria-label={t("karaoke.simpleUpload.pasteLyricsAria")}
                  rows={5}
                  className={`${karaokeInputClass} viread-learning-content`}
                  dir="ltr"
                  lang="vi"
                  placeholder={t("karaoke.simpleUpload.pasteLyricsPlaceholder")}
                  value={inlineLyricsInput}
                  onChange={(e) => setInlineLyricsInput(e.target.value)}
                />
                <Button
                  className="sm:w-auto"
                  disabled={!inlineLyricsInput.trim()}
                  onClick={handleApplyInlineLyrics}
                >
                  {t("karaoke.simpleUpload.applyInlineLyricsBtn")}
                </Button>
              </div>
            ) : (
              <div className="grid gap-4">
                {flaggedLines.length > 0 ? (
                  <details
                    aria-label={t("karaoke.simpleUpload.flaggedLinesAria")}
                    className="grid gap-3 rounded-control border border-warning bg-warning-surface/40 p-4"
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
                            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                              <span className="font-bold">
                                {t("karaoke.simpleUpload.flaggedLinePrefix", {
                                  number: flag.line_index + 1,
                                })}{" "}
                                ·{" "}
                                <span className="text-warning">
                                  {flag.flag === "NEEDS_REVIEW"
                                    ? t("karaoke.simpleUpload.flagNeedsReview")
                                    : t(
                                        "karaoke.simpleUpload.flagNeedsTimingCheck",
                                      )}
                                </span>
                              </span>
                              <div className="flex items-center gap-2">
                                <span className="tabular-nums text-muted">
                                  {formatLyricTimestamp(line?.start_ms ?? null)}{" "}
                                  – {formatLyricTimestamp(line?.end_ms ?? null)}
                                </span>
                                {line ? (
                                  <Button
                                    variant="quiet"
                                    size="compact"
                                    className="sm:w-auto"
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
                            <p className="text-xs text-muted">{flag.reason}</p>
                          </li>
                        );
                      })}
                    </ul>
                  </details>
                ) : (
                  <StatusMessage tone="success">
                    {t("karaoke.simpleUpload.allLinesCleanStatus", {
                      count: lyrics.lines.length,
                    })}
                  </StatusMessage>
                )}

                <details className="rounded-control border border-border bg-white p-3">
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
                        onClick={startTapSync}
                      >
                        {t("karaoke.simpleUpload.startTapSyncBtn")}
                      </Button>
                    ) : (
                      <Button
                        variant="quiet"
                        size="compact"
                        className="sm:w-auto"
                        onClick={() => setTapSyncActive(false)}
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
                      aria-label={t("karaoke.simpleUpload.tapSyncRegionAria")}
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

                <details className="rounded-control border border-border bg-white p-3">
                  <summary className="cursor-pointer text-sm font-bold text-primary-hover">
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
                          #{idx + 1} · {formatLyricTimestamp(line.start_ms)}
                        </span>
                        <input
                          aria-label={t("karaoke.simpleUpload.lineTextAria", {
                            number: idx + 1,
                          })}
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
              </div>
            )}
          </Card>

          {!isPipelineRunning && (
            <Card
              aria-label={t("karaoke.simpleUpload.step3Aria")}
              className="grid gap-5"
            >
              <h2 className="text-xl font-extrabold">
                {t("karaoke.simpleUpload.step3Heading")}
              </h2>

              <div className="grid gap-4 md:grid-cols-2">
                <label className="grid gap-1.5 font-bold">
                  {t("karaoke.simpleUpload.songTitleLabel")}
                  <input
                    aria-label={t("karaoke.simpleUpload.songTitleLabel")}
                    className={`${karaokeInputClass} viread-learning-content`}
                    dir="ltr"
                    lang="vi"
                    maxLength={200}
                    value={title}
                    onChange={(e) => setTitle(e.target.value.normalize("NFC"))}
                  />
                </label>
                <label className="grid gap-1.5 font-bold">
                  {t("karaoke.simpleUpload.songAuthorLabel")}
                  <input
                    aria-label={t("karaoke.simpleUpload.songAuthorLabel")}
                    className={`${karaokeInputClass} viread-learning-content`}
                    dir="ltr"
                    lang="vi"
                    maxLength={200}
                    value={author}
                    onChange={(e) => setAuthor(e.target.value.normalize("NFC"))}
                  />
                </label>
                <label className="grid gap-1.5 font-bold">
                  {t("karaoke.simpleUpload.minGradeLabel")}
                  <select
                    aria-label={t("karaoke.simpleUpload.minGradeLabel")}
                    className={karaokeInputClass}
                    value={minGrade}
                    onChange={(e) => setMinGrade(Number(e.target.value))}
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
                    onChange={(e) => setMaxGrade(Number(e.target.value))}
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
                    onChange={(e) =>
                      setSourceNote(e.target.value.normalize("NFC"))
                    }
                  />
                </label>
                <label className="grid gap-1.5 font-bold">
                  {t("karaoke.simpleUpload.usageNoteLabel")}
                  <input
                    aria-label={t("karaoke.simpleUpload.usageNoteLabel")}
                    className={karaokeInputClass}
                    maxLength={1000}
                    value={usageNote}
                    onChange={(e) =>
                      setUsageNote(e.target.value.normalize("NFC"))
                    }
                  />
                </label>
              </div>

              {localTimingProblems.length > 0 ? (
                <StatusMessage tone="warning">
                  {t("karaoke.simpleUpload.timingProblemsPrefix")}{" "}
                  {localTimingProblems[0]}
                </StatusMessage>
              ) : null}

              <div className="grid gap-3 rounded-control border border-border bg-sky/40 p-4">
                <p className="text-sm font-extrabold">
                  {t("karaoke.simpleUpload.complianceHeading")}
                </p>
                <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm font-semibold">
                  <input
                    type="checkbox"
                    checked={rightsConfirmed}
                    onChange={(e) => setRightsConfirmed(e.target.checked)}
                  />
                  {t("karaoke.simpleUpload.rightsConfirmLabel")}
                </label>
                <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm font-semibold">
                  <input
                    type="checkbox"
                    checked={childSafeConfirmed}
                    onChange={(e) => setChildSafeConfirmed(e.target.checked)}
                  />
                  {t("karaoke.simpleUpload.childSafeConfirmLabel")}
                </label>
                {
                  <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm font-semibold">
                    <input
                      type="checkbox"
                      checked={processingReviewConfirmed}
                      onChange={(e) =>
                        setProcessingReviewConfirmed(e.target.checked)
                      }
                    />
                    {requiresProcessingReview
                      ? t("karaoke.simpleUpload.processingReviewConfirmLabel")
                      : "Tôi đã nghe duyệt lời và mốc thời gian của bản thu."}
                  </label>
                }
              </div>

              {requiresPairReview ? (
                <p className="text-sm text-muted">
                  Mở biên tập nâng cao để nghe đối chiếu hai bản và xuất bản.
                </p>
              ) : audioLayout !== "INSTRUMENTAL" ? (
                <p className="text-sm text-muted">
                  Có file beat riêng? Mở biên tập nâng cao để thêm beat cho chế
                  độ Hát có chấm điểm.
                </p>
              ) : null}
              <div className="flex flex-wrap gap-3">
                <Button
                  disabled={!canPublish}
                  isLoading={publishing}
                  size="compact"
                  className="sm:w-auto"
                  onClick={() => void handleSimplePublish()}
                >
                  {t("karaoke.simpleUpload.publishBtn")}
                </Button>
                {advancedAction(
                  t("karaoke.simpleUpload.openAdvancedEditorBtn"),
                )}
              </div>
            </Card>
          )}
        </>
      ) : null}
      <KaraokeConfirmModal
        onClose={() => setSwitchRequest(null)}
        request={switchRequest}
      />
    </fieldset>
  );
}
