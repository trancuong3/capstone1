"use client";

import { ArrowLeft, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AdminLoading, AdminPageHeader } from "@/components/admin/admin-ui";
import {
  KaraokeConfirmModal,
  type KaraokeConfirmRequest,
} from "@/components/admin/karaoke/karaoke-confirm-modal";
import { LyricTimingEditor } from "@/components/admin/karaoke/lyric-timing-editor";
import { SongMediaUpload } from "@/components/admin/karaoke/song-media-upload";
import { SongMetadataForm } from "@/components/admin/karaoke/song-metadata-form";
import { Button, ButtonLink } from "@/components/common/button";
import { Card } from "@/components/common/card";
import { StatusMessage } from "@/components/common/status-message";
import { KaraokePlayer } from "@/components/karaoke/karaoke-player";
import { useAdminKaraoke } from "@/components/karaoke/karaoke-services-provider";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import type { KaraokePlayerController } from "@/hooks/use-karaoke-player";
import { karaokeErrorMessage } from "@/lib/api/admin-karaoke-service";
import { isServiceError, ServiceError } from "@/lib/api/service-error";
import type { TimingFocus } from "./syllable-timing-editor";
import {
  emptyKaraokeMetadata,
  karaokeMetadataSchema,
  lyricsSchema,
  type AdminKaraokeDetail,
  type AudioRole,
  type KaraokeMetadata,
  type KaraokeLyrics,
  type KaraokePreview,
  type KaraokeValidation,
} from "@/types/karaoke";

const emptyLyrics: KaraokeLyrics = { format_version: 1, lines: [] };
const fingerprint = (metadata: KaraokeMetadata, lyrics: KaraokeLyrics) =>
  JSON.stringify({ metadata, lyrics });

function metadataFrom(value: KaraokeMetadata): KaraokeMetadata {
  return {
    title: value.title,
    author: value.author,
    min_grade: value.min_grade,
    max_grade: value.max_grade,
    source_note: value.source_note,
    usage_note: value.usage_note,
  };
}

const mediaIssueLabels: Partial<
  Record<KaraokeValidation["issues"][number]["code"], string>
> = {
  KARAOKE_DUPLICATE_AUDIO_SOURCES:
    "Hai nguồn dùng cùng một file. Hãy chọn hai bản thu riêng.",
  GUIDE_MEDIA_UNAVAILABLE:
    "Chưa đọc được bản vocal. Hãy tải lại bản nghe thử hoặc thay file.",
  GUIDE_TIMING_INVALID:
    "Mốc lời vượt khỏi bản vocal. Hãy kiểm tra dòng này hoặc chọn bản vocal khớp beat.",
};

/** Khôi phục mốc nghe khi trình phát mới đọc được metadata của nguồn vừa chọn. */
function RestorePreviewPosition({
  player,
  positionMs,
}: {
  player: KaraokePlayerController;
  positionMs: number | null;
}) {
  const restored = useRef(false);
  const ready = player?.ready;
  const seek = player?.seek;
  useEffect(() => {
    if (restored.current || positionMs === null || !ready || !seek) return;
    restored.current = true;
    seek(positionMs);
  }, [positionMs, ready, seek]);
  return null;
}

/** Biên tập đầy đủ metadata, media và timing của bản nháp; bảo vệ dữ liệu chưa lưu khi rời trang. */
export function KaraokeEditorScreen({
  songId,
  simpleHref,
}: {
  songId?: string;
  simpleHref?: string;
}) {
  const service = useAdminKaraoke();
  const t = useTranslations("admin");
  const { formatNumber } = useI18n();
  const router = useRouter();
  const [detail, setDetail] = useState<AdminKaraokeDetail | null>(null);
  const [metadata, setMetadata] =
    useState<KaraokeMetadata>(emptyKaraokeMetadata);
  const [lyrics, setLyrics] = useState<KaraokeLyrics>(emptyLyrics);
  const [saved, setSaved] = useState(
    fingerprint(emptyKaraokeMetadata, emptyLyrics),
  );
  const [loading, setLoading] = useState(!!songId);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [conflict, setConflict] = useState(false);
  const [preview, setPreview] = useState<KaraokePreview | null>(null);
  const [validation, setValidation] = useState<KaraokeValidation | null>(null);
  const [heard, setHeard] = useState(false);
  const [shared, setShared] = useState(false);
  const [heardGuide, setHeardGuide] = useState(false);
  const [guidePreview, setGuidePreview] = useState(false);
  const [previewPositionMs, setPreviewPositionMs] = useState<number | null>(
    null,
  );
  const createIntent = useRef<{
    metadata: KaraokeMetadata;
    requestId: string;
  } | null>(null);
  const [createdDraft, setCreatedDraft] = useState<AdminKaraokeDetail | null>(
    null,
  );
  const [reviewed, setReviewed] = useState(false);
  const [focusTarget, setFocusTarget] = useState<TimingFocus>();
  const [confirmRequest, setConfirmRequest] =
    useState<KaraokeConfirmRequest | null>(null);
  const action = useRef<AbortController | null>(null);
  const bypassLeaveGuard = useRef(false);
  const dirty = fingerprint(metadata, lyrics) !== saved;
  const draft = detail?.draft;

  // Một lần xác nhận nghe chỉ có giá trị với bản đang xem. Khi nhận nháp mới, bỏ cả vị trí
  // nghe, nguồn đang chọn và xác nhận hai bản khớp lời.
  const clearListening = useCallback(() => {
    setHeard(false);
    setHeardGuide(false);
    setShared(false);
    setGuidePreview(false);
    setPreviewPositionMs(null);
    setReviewed(false);
  }, []);
  const adopt = useCallback(
    (data: AdminKaraokeDetail) => {
      const version = data.draft ?? data.published;
      const next = version ? metadataFrom(version) : emptyKaraokeMetadata;
      const words = version?.lyrics ?? emptyLyrics;
      setDetail(data);
      setMetadata(next);
      setLyrics(words);
      setSaved(fingerprint(next, words));
      setPreview(null);
      setValidation(null);
      clearListening();
      setConflict(false);
      setFocusTarget(undefined);
    },
    [clearListening],
  );
  useEffect(() => {
    if (!songId) return;
    const controller = new AbortController();
    service
      .get(songId, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          adopt(data);
          setLoading(false);
        }
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) {
          setError(karaokeErrorMessage(e));
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [songId, service, adopt]);
  useEffect(() => () => action.current?.abort(), []);
  useEffect(() => {
    if (!dirty && !busy) return;
    const message = busy
      ? t("karaoke.editor.leaveBusyConfirm")
      : t("karaoke.editor.leaveDirtyConfirm");
    function unload(event: BeforeUnloadEvent) {
      if (bypassLeaveGuard.current) return;
      event.preventDefault();
      event.returnValue = "";
    }
    function navigate(event: MouseEvent) {
      if (
        bypassLeaveGuard.current ||
        event.defaultPrevented ||
        event.button !== 0 ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const target =
        event.target instanceof Element
          ? event.target.closest("a[href]")
          : null;
      if (
        !(target instanceof HTMLAnchorElement) ||
        target.target === "_blank" ||
        target.hasAttribute("download")
      )
        return;
      if (
        target.origin === location.origin &&
        target.pathname === location.pathname &&
        target.search === location.search
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      const targetHref = target.href;
      const sameOrigin = target.origin === location.origin;
      const nextPath = `${target.pathname}${target.search}${target.hash}`;
      setConfirmRequest({
        title: t(
          "karaoke.confirm.leaveTitle",
          undefined,
          "Rời khỏi trang hiện tại?",
        ),
        description: message,
        confirmLabel: t("karaoke.confirm.leaveAction", undefined, "Rời trang"),
        variant: "destructive",
        onConfirm: () => {
          bypassLeaveGuard.current = true;
          if (sameOrigin && typeof router.push === "function") {
            router.push(nextPath);
          } else {
            window.location.assign(targetHref);
          }
        },
      });
    }
    window.addEventListener("beforeunload", unload);
    document.addEventListener("click", navigate, true);
    return () => {
      window.removeEventListener("beforeunload", unload);
      document.removeEventListener("click", navigate, true);
    };
  }, [dirty, busy, router, t]);

  /**
   * Chỉ cho một thao tác ghi chạy tại một thời điểm và hủy cập nhật UI khi request hết hiệu lực.
   * Xung đột 409 làm mất hiệu lực preview/duyệt để admin tải lại revision mới.
   */
  async function run<T>(
    label: string,
    request: (signal: AbortSignal) => Promise<T>,
    success: (value: T) => void,
  ) {
    // Chỉ cho một thao tác ghi diễn ra. Nếu phiên bản trên máy chủ đã đổi, báo xung đột để
    // người sửa tải lại thay vì ghi lên nội dung của người khác.
    if (action.current) return false;
    const controller = new AbortController();
    action.current = controller;
    setBusy(label);
    setError("");
    setNotice("");
    try {
      const result = await request(controller.signal);
      if (controller.signal.aborted) return false;
      success(result);
      return true;
    } catch (e) {
      if (!controller.signal.aborted) {
        setError(karaokeErrorMessage(e));
        if (isServiceError(e) && e.status === 409) {
          setConflict(true);
          setValidation(null);
          clearListening();
          setPreview(null);
        }
      }
      return false;
    } finally {
      action.current = null;
      if (!controller.signal.aborted) setBusy("");
    }
  }
  function changed() {
    setValidation(null);
    clearListening();
    setNotice("");
  }
  const changeLyrics = useCallback(
    (value: KaraokeLyrics) => {
      setLyrics(value);
      setValidation(null);
      clearListening();
      setNotice("");
    },
    [clearListening],
  );
  async function createOnce(values: KaraokeMetadata, signal: AbortSignal) {
    // Sau khi mất response, gửi lại đúng khóa và nội dung tạo đầu tiên để lấy nháp đã lưu.
    // Các sửa đổi sau đó đi qua API lưu có kiểm revision riêng.
    let original = createdDraft;
    if (!original) {
      createIntent.current ??= {
        metadata: values,
        requestId: crypto.randomUUID(),
      };
      const { metadata: firstMetadata, requestId } = createIntent.current;
      original = await service.create(
        { ...firstMetadata, creation_request_id: requestId },
        signal,
      );
      if (!signal.aborted) setCreatedDraft(original);
      if (!original.draft || original.revision !== 1) {
        throw new ServiceError({
          code: "VALIDATION_ERROR",
          status: 409,
          request_id: "",
          retryable: false,
          message: "Bản nháp đã thay đổi. Hãy mở lại bản nháp đã tạo.",
        });
      }
      if (JSON.stringify(firstMetadata) === JSON.stringify(values))
        return original;
    }
    if (
      !original.draft ||
      JSON.stringify(metadataFrom(original.draft)) === JSON.stringify(values)
    )
      return original;
    const saved = await service.save(
      original.song_id,
      {
        ...values,
        lyrics: original.draft.lyrics,
        expected_revision: original.revision,
        draft_version_id: original.draft.id,
      },
      signal,
    );
    if (!signal.aborted) setCreatedDraft(saved);
    return saved;
  }

  async function upload(
    kind: "audio" | "cover",
    file: File,
    role?: AudioRole,
    keepExistingAsGuide = false,
  ) {
    const parsed = karaokeMetadataSchema.safeParse(metadata);
    if (!parsed.success) {
      setError(t("karaoke.editor.invalidMetadataNotice"));
      return false;
    }
    setPreview(null);
    return run(
      kind === "audio"
        ? t("karaoke.editor.uploadingAudio")
        : t("karaoke.editor.uploadingCover"),
      async (signal) => {
        const target = detail ?? (await createOnce(parsed.data, signal));
        if (!target.draft) throw new Error("Draft required");
        return service.upload(
          target.song_id,
          kind,
          file,
          target.revision,
          target.draft.id,
          signal,
          role,
          keepExistingAsGuide,
        );
      },
      (data) => {
        adopt(data);
        if (!songId)
          router.replace(`/admin/karaoke/${data.song_id}/edit?mode=advanced`);
        setNotice(
          kind === "cover"
            ? t("karaoke.editor.uploadedCoverNotice")
            : "Đã lưu nguồn âm thanh vào bản nháp. Hãy kiểm tra lời và mốc thời gian.",
        );
      },
    );
  }

  /** Chuẩn hóa metadata/lời, kiểm tra schema rồi tạo hoặc lưu bản nháp kèm expected_revision. */
  function save() {
    const normalized = Object.fromEntries(
      Object.entries(metadata).map(([key, value]) => [
        key,
        typeof value === "string" ? value.trim().normalize("NFC") : value,
      ]),
    );
    const parsed = karaokeMetadataSchema.safeParse(normalized);
    const words = lyricsSchema.safeParse({
      ...lyrics,
      lines: lyrics.lines.map((l) => ({
        ...l,
        text: l.text.trim().normalize("NFC"),
      })),
    });
    if (
      !parsed.success ||
      !words.success ||
      metadata.min_grade > metadata.max_grade ||
      Object.values(metadata).some(
        (v) => typeof v === "string" && /\p{Cc}/u.test(v),
      )
    ) {
      setError(t("karaoke.editor.invalidMetadataNotice"));
      return;
    }
    if (!songId) {
      void run(
        t("karaoke.editor.creatingDraft"),
        (signal) => createOnce(parsed.data, signal),
        (data) => {
          adopt(data);
          router.replace(`/admin/karaoke/${data.song_id}/edit?mode=advanced`);
        },
      );
    } else if (detail && draft && !conflict) {
      void run(
        t("karaoke.editor.savingDraft"),
        (signal) =>
          service.save(
            songId,
            {
              ...parsed.data,
              lyrics: words.data,
              expected_revision: detail.revision,
              draft_version_id: draft.id,
            },
            signal,
          ),
        (data) => {
          adopt(data);
          setNotice(t("karaoke.editor.savedDraftNotice"));
        },
      );
    }
  }
  function executeReload() {
    if (!songId) return;
    void run(
      t("karaoke.editor.reloading"),
      (signal) => service.get(songId, signal),
      adopt,
    );
  }
  function reload() {
    if (!songId) return;
    if (dirty) {
      setConfirmRequest({
        title: t(
          "karaoke.confirm.reloadTitle",
          undefined,
          "Tải lại bản từ máy chủ?",
        ),
        description: t("karaoke.editor.reloadConfirm"),
        confirmLabel: t(
          "karaoke.confirm.reloadAction",
          undefined,
          "Tải lại bản lưu",
        ),
        variant: "destructive",
        onConfirm: executeReload,
      });
      return;
    }
    executeReload();
  }
  /** Chỉ nghe duyệt nội dung đã lưu và không xung đột; bỏ player cũ để dừng âm thanh của bản trước. */
  function loadPreview(role?: AudioRole) {
    // Chỉ tải bản nghe thử đã lưu và không có xung đột để âm thanh khớp với lời đang chỉnh.
    if (!songId || !detail || !draft || dirty || conflict) return;
    // Removing the old player immediately stops audio and invalidates prior review.
    setPreview(null);
    clearListening();
    void run(
      t("karaoke.editor.loadingPreview"),
      (signal) => service.preview(songId, detail.revision, draft.id, signal),
      (result) => {
        setPreview(result);
        setGuidePreview(role === "VOCAL_GUIDE" && Boolean(result.guide_url));
      },
    );
  }
  const disabled = !!busy || conflict;
  // Kiểm tra và nghe thử phải cùng trỏ đến lần lưu hiện tại. Sau khi sửa lời hoặc tệp, quản trị
  // viên cần lưu và kiểm tra lại.
  const canPublish =
    !disabled &&
    !dirty &&
    validation?.valid &&
    validation.revision === detail?.revision &&
    preview?.revision === detail?.revision &&
    reviewed &&
    (draft?.audio_layout !== "PAIR" || shared);
  const publishHint = dirty
    ? "Lưu bản nháp để kiểm tra phiên bản hiện tại."
    : validation?.valid !== true
      ? "Kiểm tra các điều kiện xuất bản của bản nháp."
      : !preview || !heard || (draft?.audio_layout === "PAIR" && !heardGuide)
        ? draft?.audio_layout === "PAIR"
          ? "Nghe thử beat và giọng mẫu để xác nhận hai bản khớp lời."
          : "Nghe thử bản thu đang lưu trước khi xác nhận."
        : "Hoàn tất xác nhận nghe duyệt để xuất bản.";
  if (loading) return <AdminLoading label={t("karaoke.editor.loadingSong")} />;
  return (
    <div className="grid gap-5">
      <AdminPageHeader
        eyebrow={t("karaoke.editor.eyebrow")}
        title={
          songId
            ? t("karaoke.editor.editTitle")
            : t("karaoke.editor.createTitle")
        }
        description={t("karaoke.editor.description")}
        actions={
          <ButtonLink
            fullWidth={false}
            href="/admin/karaoke"
            size="admin"
            variant="outline"
          >
            <ArrowLeft aria-hidden className="size-4 viread-rtl-flip" />
            {t("karaoke.editor.backToSongs")}
          </ButtonLink>
        }
      />
      {error && <StatusMessage tone="error">{error}</StatusMessage>}
      {error && !songId && createdDraft && (
        <ButtonLink
          href={`/admin/karaoke/${createdDraft.song_id}/edit?mode=advanced`}
          variant="outline"
        >
          Mở lại bản nháp đã tạo
        </ButtonLink>
      )}
      {simpleHref && (
        <div>
          <ButtonLink
            fullWidth={false}
            href={detail ? `/admin/karaoke/${detail.song_id}/edit` : simpleHref}
            size="admin"
            variant="outline"
          >
            {t("karaoke.editor.backToWizard")}
          </ButtonLink>
        </div>
      )}
      {detail?.processing_review?.required &&
        !detail.processing_review.reviewed && (
          <StatusMessage tone="info">
            {t("karaoke.editor.pendingProcessingBanner")}
          </StatusMessage>
        )}
      {conflict && (
        <StatusMessage tone="warning">
          Nội dung bài hát vừa được cập nhật ở phiên làm việc khác. Vui lòng tải
          lại bản mới nhất trước khi lưu.
        </StatusMessage>
      )}
      {notice && <StatusMessage tone="success">{notice}</StatusMessage>}
      {busy && (
        <p role="status" className="text-sm font-bold text-ink">
          {busy}
          {t("karaoke.editor.busyKeepOpenSuffix")}
        </p>
      )}
      {songId && (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            disabled={!!busy}
            fullWidth={false}
            onClick={reload}
            size="admin"
            variant="outline"
          >
            <RefreshCw aria-hidden className="size-4" />
            {t("karaoke.editor.reloadFromServer")}
          </Button>
          {detail && (
            <p className="text-sm text-muted">
              {t("karaoke.editor.revisionMeta", {
                state: dirty
                  ? t("karaoke.editor.stateDirty")
                  : t("karaoke.editor.stateSynced"),
              })}
            </p>
          )}
        </div>
      )}
      {songId && !detail ? (
        <StatusMessage>{t("karaoke.editor.songNotLoaded")}</StatusMessage>
      ) : detail && !draft ? (
        <Card className="bg-white p-5">
          <h2 className="text-lg font-extrabold text-ink" dir="auto">
            {detail.published?.title}
          </h2>
          <p className="text-sm text-muted">
            {t("karaoke.editor.publishedReadonlyBanner")}
          </p>
          <div>
            <Button
              disabled={disabled}
              fullWidth={false}
              onClick={() =>
                void run(
                  t("karaoke.editor.creatingRevision"),
                  (signal) =>
                    service.createDraft(
                      detail.song_id,
                      detail.revision,
                      signal,
                    ),
                  adopt,
                )
              }
              size="admin"
            >
              {t("karaoke.editor.createDraftFromPublished")}
            </Button>
          </div>
        </Card>
      ) : (
        <>
          <Card className="bg-white p-5">
            <h2 className="text-lg font-extrabold text-ink">
              {t("karaoke.editor.section1Heading")}
            </h2>
            <fieldset disabled={disabled}>
              <legend className="sr-only">
                {t("karaoke.editor.section1Legend")}
              </legend>
              <SongMetadataForm
                value={metadata}
                onChange={(value) => {
                  setMetadata(value);
                  changed();
                }}
              />
            </fieldset>
            <div>
              <Button
                disabled={disabled}
                fullWidth={false}
                onClick={save}
                size="admin"
              >
                {songId
                  ? t("karaoke.editor.saveDraftBtn")
                  : t("karaoke.editor.createDraftBtn")}
              </Button>
            </div>
          </Card>
          <Card className="bg-white p-5">
            <h2 className="text-lg font-extrabold text-ink">
              {t("karaoke.editor.section2Heading")}
            </h2>
            <SongMediaUpload
              draft={draft ?? undefined}
              disabled={disabled || (!!detail && dirty)}
              guideDurationMs={preview?.guide_duration_ms}
              onPreview={songId ? loadPreview : undefined}
              onUpload={upload}
            />
            {(busy === t("karaoke.editor.uploadingAudio") ||
              busy === t("karaoke.editor.uploadingCover")) && (
              <progress aria-label={busy} className="w-full" />
            )}
          </Card>
          {draft && detail && (
            <>
              <Card className="bg-white p-5">
                <h2 className="text-lg font-extrabold text-ink">
                  {t("karaoke.editor.section3Heading")}
                </h2>
                <p className="text-sm text-muted">
                  {t("karaoke.editor.section3Desc")}
                </p>
                <div>
                  <Button
                    disabled={disabled || dirty || !draft.has_audio}
                    fullWidth={false}
                    onClick={() => loadPreview()}
                    size="admin"
                    variant="secondary"
                  >
                    {preview
                      ? t("karaoke.editor.reloadPreviewBtn")
                      : t("karaoke.editor.loadPreviewBtn")}
                  </Button>
                </div>
                {draft.audio_layout === "PAIR" && (
                  <p className="text-sm text-muted">
                    Căn lời trên bản beat, lưu mốc rồi nghe đối chiếu với bản
                    hát mẫu.
                  </p>
                )}
                {preview &&
                  draft.audio_layout === "PAIR" &&
                  !preview.guide_url && (
                    <StatusMessage tone="warning">
                      Chưa tải được giọng mẫu. Hãy tải lại bản nghe thử để đối
                      chiếu hai nguồn.
                    </StatusMessage>
                  )}
                {preview ? (
                  <KaraokePlayer
                    source={
                      guidePreview && preview.guide_url
                        ? {
                            ...preview,
                            audio_url: preview.guide_url,
                            duration_ms:
                              preview.guide_duration_ms ?? preview.duration_ms,
                          }
                        : preview
                    }
                    lyrics={lyrics}
                    onPlayed={() => {
                      if (!dirty) {
                        if (guidePreview) setHeardGuide(true);
                        else setHeard(true);
                      }
                    }}
                  >
                    {(player) => {
                      function chooseTrack(nextGuide: boolean) {
                        if (nextGuide === guidePreview) return;
                        // Nhớ vị trí trước khi tạm dừng để chuyển qua lại giữa nhạc nền và
                        // giọng mẫu ngay tại câu cần đối chiếu.
                        setPreviewPositionMs(player?.getCurrentMs() ?? 0);
                        player?.pause();
                        setGuidePreview(nextGuide);
                      }

                      return (
                        <>
                          <RestorePreviewPosition
                            player={player}
                            positionMs={previewPositionMs}
                          />
                          {preview.guide_url && (
                            <div
                              role="group"
                              aria-label="Đối chiếu hai nguồn"
                              className="flex flex-wrap gap-2"
                            >
                              <Button
                                size="admin"
                                aria-pressed={!guidePreview}
                                variant={guidePreview ? "outline" : "primary"}
                                onClick={() => chooseTrack(false)}
                              >
                                Nghe beat
                              </Button>
                              <Button
                                size="admin"
                                aria-pressed={guidePreview}
                                variant={guidePreview ? "primary" : "outline"}
                                onClick={() => chooseTrack(true)}
                              >
                                Nghe giọng mẫu
                              </Button>
                            </div>
                          )}
                          <LyricTimingEditor
                            lyrics={lyrics}
                            duration={draft.duration_ms}
                            disabled={disabled || guidePreview}
                            player={player}
                            onChange={changeLyrics}
                            onSave={save}
                            focusTarget={focusTarget}
                          />
                        </>
                      );
                    }}
                  </KaraokePlayer>
                ) : (
                  <LyricTimingEditor
                    lyrics={lyrics}
                    duration={draft.duration_ms}
                    disabled={disabled}
                    onChange={changeLyrics}
                    onSave={save}
                    focusTarget={focusTarget}
                  />
                )}
                <div>
                  <Button
                    disabled={disabled}
                    fullWidth={false}
                    onClick={save}
                    size="admin"
                  >
                    {t("karaoke.editor.saveLyricsTimingBtn")}
                  </Button>
                </div>
              </Card>
              <Card className="bg-white p-5">
                <h2 className="text-lg font-extrabold text-ink">
                  {t("karaoke.editor.section4Heading")}
                </h2>
                <p className="text-sm text-muted">
                  {t("karaoke.editor.section4Desc")}
                </p>
                <label className="flex min-h-11 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={reviewed}
                    disabled={!heard || dirty || disabled}
                    onChange={(e) => setReviewed(e.target.checked)}
                  />
                  Tôi đã nghe duyệt nguồn chính và kiểm tra lời theo bản thu.
                </label>
                {draft.audio_layout === "PAIR" && (
                  <label className="flex min-h-11 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={shared}
                      disabled={!heardGuide || !heard || dirty || disabled}
                      onChange={(e) => setShared(e.target.checked)}
                    />
                    Tôi đã nghe cả hai bản và xác nhận khớp lời từ đầu đến cuối.
                  </label>
                )}
                <div className="flex flex-wrap items-center gap-2.5">
                  <Button
                    disabled={disabled || dirty}
                    fullWidth={false}
                    onClick={() =>
                      void run(
                        t("karaoke.editor.validatingPublish"),
                        (signal) =>
                          service.validate(
                            detail.song_id,
                            detail.revision,
                            draft.id,
                            signal,
                          ),
                        setValidation,
                      )
                    }
                    size="admin"
                    variant="secondary"
                  >
                    {t("karaoke.editor.validatePublishBtn")}
                  </Button>
                  <Button
                    disabled={!canPublish}
                    fullWidth={false}
                    onClick={() =>
                      setConfirmRequest({
                        title: t(
                          "karaoke.confirm.publishTitle",
                          undefined,
                          "Xuất bản bài hát?",
                        ),
                        description: t("karaoke.editor.publishConfirm"),
                        confirmLabel: t(
                          "karaoke.confirm.publishAction",
                          undefined,
                          "Xác nhận xuất bản",
                        ),
                        variant: "primary",
                        onConfirm: () =>
                          void run(
                            t("karaoke.editor.publishing"),
                            (signal) =>
                              service.publish(
                                detail.song_id,
                                detail.revision,
                                draft.id,
                                signal,
                                {
                                  confirmed_listened: reviewed,
                                  confirmed_shared_timing: shared,
                                },
                              ),
                            (data) => {
                              adopt(data);
                              setNotice(t("karaoke.editor.publishedNotice"));
                            },
                          ),
                      })
                    }
                    size="admin"
                  >
                    {t("karaoke.editor.publishBtn")}
                  </Button>
                </div>
                {!canPublish && (
                  <p className="text-sm text-muted">{publishHint}</p>
                )}
                {validation && (
                  <StatusMessage
                    tone={validation.valid ? "success" : "warning"}
                    title={
                      validation.valid
                        ? t("karaoke.editor.draftValidTitle")
                        : t("karaoke.editor.draftInvalidTitle")
                    }
                  >
                    {validation.valid ? (
                      t("karaoke.editor.readyToPublishDesc")
                    ) : (
                      <ul className="list-inside list-disc">
                        {validation.issues.map((issue, i) => {
                          const index = lyrics.lines.findIndex(
                            (l) => l.id === issue.line_id,
                          );
                          const reason =
                            mediaIssueLabels[issue.code] ??
                            t(`karaoke.editor.reasons.${issue.code}`);
                          const mediaTarget =
                            issue.code === "GUIDE_MEDIA_UNAVAILABLE" ||
                            issue.code === "KARAOKE_DUPLICATE_AUDIO_SOURCES" ||
                            issue.code === "GUIDE_TIMING_INVALID"
                              ? "karaoke-vocal-slot"
                              : issue.field === "audio" ||
                                  issue.field === "media"
                                ? "karaoke-beat-slot"
                                : undefined;
                          return (
                            <li key={i}>
                              {issue.line_id ? (
                                <button
                                  type="button"
                                  className="min-h-10 text-start underline"
                                  onClick={() => {
                                    if (guidePreview) {
                                      setPreviewPositionMs(
                                        lyrics.lines[index]?.start_ms ?? 0,
                                      );
                                      setGuidePreview(false);
                                    }
                                    setFocusTarget({
                                      lineId: issue.line_id!,
                                      syllableId:
                                        issue.syllable_id ?? undefined,
                                      request: (focusTarget?.request ?? 0) + 1,
                                    });
                                  }}
                                >
                                  {reason}
                                  {index >= 0
                                    ? t("karaoke.editor.linePrefix", {
                                        num: formatNumber(index + 1),
                                      })
                                    : ""}
                                </button>
                              ) : mediaTarget ? (
                                <button
                                  type="button"
                                  className="min-h-10 text-start underline"
                                  onClick={() =>
                                    document
                                      .getElementById(mediaTarget)
                                      ?.focus()
                                  }
                                >
                                  {reason}
                                </button>
                              ) : (
                                reason
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </StatusMessage>
                )}
              </Card>
            </>
          )}
        </>
      )}

      <KaraokeConfirmModal
        onClose={() => setConfirmRequest(null)}
        request={confirmRequest}
      />
    </div>
  );
}
