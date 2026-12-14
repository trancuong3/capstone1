"use client";

import { Image as ImageIcon, Music2, UploadCloud } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AdminBadge } from "@/components/admin/admin-ui";
import {
  KaraokeConfirmModal,
  type KaraokeConfirmRequest,
} from "@/components/admin/karaoke/karaoke-confirm-modal";
import { StatusMessage } from "@/components/common/status-message";
import { Button } from "@/components/common/button";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import type { AdminKaraokeDetail, AudioRole } from "@/types/karaoke";

type Draft = NonNullable<AdminKaraokeDetail["draft"]>;
type Upload = (
  kind: "audio" | "cover",
  file: File,
  role?: AudioRole,
  keepExistingAsGuide?: boolean,
) => Promise<boolean>;

const AUDIO_ROLES: readonly AudioRole[] = ["VOCAL_GUIDE", "INSTRUMENTAL"];
const AUDIO_SLOTS = {
  VOCAL_GUIDE: {
    id: "karaoke-vocal-slot",
    title: "Vocal có lời",
    label: "giọng mẫu",
    hint: "Bé nghe bản thu này khi Hát theo.",
  },
  INSTRUMENTAL: {
    id: "karaoke-beat-slot",
    title: "Beat không lời",
    label: "beat không lời",
    hint: "Chấm điểm dùng beat và các mốc lời được căn trên beat.",
  },
} as const;

const MP3_MIME_TYPES = new Set([
  "audio/mpeg",
  "audio/mp3",
  "audio/x-mp3",
  "audio/x-mpeg",
  "application/octet-stream",
]);

/** Gắn file với vai trò ngay tại ô chọn để thao tác tải lên luôn dùng đúng nguồn. */
function AudioSlot({
  role,
  disabled,
  saved,
  durationMs,
  legacyAudio,
  addsSource,
  preservesTiming,
  hasAudio,
  selected,
  onSelect,
  onPreview,
  onUpload,
}: {
  role: AudioRole;
  disabled: boolean;
  saved: boolean;
  durationMs?: number | null;
  legacyAudio: boolean;
  addsSource: boolean;
  preservesTiming: boolean;
  hasAudio: boolean;
  selected: File | null;
  onSelect: (file: File | null) => void;
  onPreview?: () => void;
  onUpload: Upload;
}) {
  const t = useTranslations("admin");
  const { formatNumber } = useI18n();
  const slot = AUDIO_SLOTS[role];
  const input = useRef<HTMLInputElement>(null);
  const localPreview = useRef<HTMLAudioElement>(null);
  const [fileError, setFileError] = useState("");
  const [failed, setFailed] = useState(false);
  const [keepExistingAsGuide, setKeepExistingAsGuide] = useState(false);
  const [confirmRequest, setConfirmRequest] =
    useState<KaraokeConfirmRequest | null>(null);

  useEffect(() => {
    const audio = localPreview.current;
    if (!selected || !audio || typeof URL.createObjectURL !== "function")
      return;
    const url = URL.createObjectURL(selected);
    audio.src = url;
    return () => {
      audio.pause();
      audio.removeAttribute("src");
      URL.revokeObjectURL(url);
    };
  }, [selected]);

  function choose(file: File | undefined) {
    if (!file || disabled) return;
    setFileError("");
    setFailed(false);
    localPreview.current?.pause();
    if (
      !/\.mp3$/i.test(file.name) ||
      file.size <= 0 ||
      file.size > 20 * 1024 * 1024 ||
      (file.type && !MP3_MIME_TYPES.has(file.type.toLowerCase()))
    ) {
      onSelect(null);
      setFileError(t("karaoke.upload.invalidAudio"));
      return;
    }
    onSelect(file);
  }

  function submit() {
    if (!selected || disabled) return;
    // Phân biệt thêm nguồn với thay bản thu. Khi thêm nhạc nền cho bài cũ, quản trị viên có
    // thể giữ bản đang có làm giọng mẫu để bé hát theo.
    const keep = role === "INSTRUMENTAL" && legacyAudio && keepExistingAsGuide;
    const adding = addsSource || keep;
    async function send(file: File) {
      localPreview.current?.pause();
      const uploaded = await onUpload("audio", file, role, keep);
      if (uploaded) {
        onSelect(null);
        setKeepExistingAsGuide(false);
      }
      setFailed(!uploaded);
    }
    if (!hasAudio) {
      void send(selected);
      return;
    }
    const warning =
      role === "INSTRUMENTAL"
        ? adding
          ? "Bản vocal đã lưu sẽ được giữ. Hãy căn mốc lời trên beat mới."
          : "Beat mới sẽ đưa các mốc thời gian hiện tại về trạng thái cần căn lại."
        : preservesTiming
          ? "Các mốc lời của beat được giữ. Hãy nghe đối chiếu lại sau khi lưu giọng mẫu."
          : "Hãy căn lại các mốc lời sau khi thay bản thu chính.";
    setConfirmRequest({
      title: adding ? "Thêm nguồn âm thanh?" : "Thay file MP3 của nguồn này?",
      description: warning,
      confirmLabel: adding ? "Thêm nguồn" : "Thay nhạc",
      variant: adding ? "primary" : "destructive",
      onConfirm: () => void send(selected),
    });
  }

  return (
    <section
      id={slot.id}
      tabIndex={-1}
      aria-labelledby={slot.id + "-heading"}
      className="grid content-start gap-3 rounded-xl border border-border bg-surface-subtle/50 p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3
          id={slot.id + "-heading"}
          className="flex items-center gap-2 font-bold text-ink"
        >
          <Music2 aria-hidden className="size-4 shrink-0" />
          {slot.title}
        </h3>
        <AdminBadge tone={saved ? "success" : "neutral"}>
          {saved
            ? t("karaoke.upload.coverUploaded")
            : t("karaoke.upload.notUploaded")}
        </AdminBadge>
      </div>
      <p className="text-sm text-muted">{slot.hint}</p>
      {saved && durationMs != null && (
        <p className="text-sm text-muted">
          {t("karaoke.upload.audioSeconds", {
            seconds: formatNumber(durationMs / 1000, {
              minimumFractionDigits: 1,
              maximumFractionDigits: 1,
            }),
          })}
        </p>
      )}
      {role === "INSTRUMENTAL" && legacyAudio && (
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={keepExistingAsGuide}
            disabled={disabled}
            onChange={(event) =>
              setKeepExistingAsGuide(event.currentTarget.checked)
            }
          />
          Giữ bản đã lưu làm bản hát theo
        </label>
      )}
      <input
        ref={input}
        aria-label={`File MP3 ${slot.label}`}
        type="file"
        accept=".mp3,audio/mpeg"
        className="sr-only"
        disabled={disabled}
        onChange={(event) => {
          choose(event.currentTarget.files?.[0]);
          event.currentTarget.value = "";
        }}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          size="admin"
          variant="secondary"
          fullWidth={false}
          disabled={disabled}
          onClick={() => input.current?.click()}
        >
          <UploadCloud aria-hidden className="size-4" />
          {saved ? "Chọn file thay thế" : "Chọn file"}
        </Button>
        {saved && onPreview && (
          <Button
            size="admin"
            variant="outline"
            fullWidth={false}
            disabled={disabled}
            onClick={onPreview}
          >
            {role === "VOCAL_GUIDE"
              ? "Nghe giọng mẫu đã lưu"
              : "Nghe beat đã lưu"}
          </Button>
        )}
      </div>
      {selected && (
        <div className="grid min-w-0 gap-2">
          <span dir="auto" className="break-all text-sm">
            {selected.name}
          </span>
          <audio
            className="w-full"
            controls
            preload="metadata"
            ref={localPreview}
            aria-label={`Nghe file ${slot.label} đã chọn`}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={disabled}
              onClick={submit}
              size="admin"
              fullWidth={false}
            >
              {failed ? `Thử tải lại ${slot.label}` : `Tải lên ${slot.label}`}
            </Button>
            <Button
              disabled={disabled}
              onClick={() => {
                onSelect(null);
                setFailed(false);
              }}
              size="admin"
              variant="quiet"
              fullWidth={false}
            >
              Bỏ file đã chọn
            </Button>
          </div>
          {failed && (
            <p className="text-sm text-muted">
              Hãy kiểm tra định dạng, dung lượng và chọn bản thu khác với nguồn
              còn lại nếu hai file trùng nhau.
            </p>
          )}
        </div>
      )}
      {fileError && <StatusMessage tone="error">{fileError}</StatusMessage>}
      <KaraokeConfirmModal
        onClose={() => setConfirmRequest(null)}
        request={confirmRequest}
      />
    </section>
  );
}

/** Hiển thị riêng hai bản thu và ảnh bìa của đúng bản nháp đang biên tập. */
export function SongMediaUpload({
  draft,
  disabled,
  guideDurationMs,
  onPreview,
  onUpload,
}: {
  draft?: Draft;
  disabled: boolean;
  guideDurationMs?: number | null;
  onPreview?: (role: AudioRole) => void;
  onUpload: Upload;
}) {
  const t = useTranslations("admin");
  const cover = useRef<HTMLInputElement>(null);
  const [coverError, setCoverError] = useState("");
  const [selected, setSelected] = useState<Record<AudioRole, File | null>>({
    VOCAL_GUIDE: null,
    INSTRUMENTAL: null,
  });
  const audioLayout = draft?.audio_layout;
  const paired = audioLayout === "PAIR" || audioLayout === "PAIR_REVIEWED";
  const legacyAudio = Boolean(draft?.has_audio && !audioLayout);
  const coverDisabled =
    disabled ||
    (!draft && Boolean(selected.VOCAL_GUIDE || selected.INSTRUMENTAL));

  return (
    <div className="grid gap-4">
      <p className="text-sm text-muted">{t("karaoke.upload.instructions")}</p>
      <p className="text-sm text-muted">
        Chọn hai file MP3 riêng có cùng nhịp và điểm bắt đầu để dùng chung mốc
        lời.
      </p>
      {legacyAudio && (
        <StatusMessage tone="info">
          <p>
            Bài này có một bản thu cũ chưa rõ vai trò. Nghe lại trước khi chọn
            giữ bản đó làm giọng mẫu.
          </p>
          {onPreview && (
            <Button
              size="admin"
              variant="outline"
              fullWidth={false}
              disabled={disabled}
              onClick={() => onPreview("VOCAL_GUIDE")}
            >
              Nghe bản đã lưu
            </Button>
          )}
        </StatusMessage>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        {AUDIO_ROLES.map((role) => {
          const vocal = role === "VOCAL_GUIDE";
          const otherRole = vocal ? "INSTRUMENTAL" : "VOCAL_GUIDE";
          return (
            <AudioSlot
              key={role}
              role={role}
              disabled={disabled || (!draft && selected[otherRole] !== null)}
              saved={Boolean(
                draft?.has_audio && (paired || audioLayout === role),
              )}
              durationMs={
                vocal && paired ? guideDurationMs : draft?.duration_ms
              }
              hasAudio={Boolean(draft?.has_audio)}
              legacyAudio={legacyAudio}
              addsSource={audioLayout === otherRole}
              preservesTiming={
                vocal && (paired || audioLayout === "INSTRUMENTAL")
              }
              selected={selected[role]}
              onSelect={(file) =>
                setSelected((current) => ({ ...current, [role]: file }))
              }
              onPreview={onPreview ? () => onPreview(role) : undefined}
              onUpload={onUpload}
            />
          );
        })}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-border bg-surface-subtle/50 p-4">
        <div className="flex items-center gap-2">
          <ImageIcon aria-hidden className="size-5 shrink-0" />
          <p className="text-sm font-bold text-ink">
            {t("karaoke.upload.coverInputAria")}
          </p>
          <AdminBadge tone={draft?.has_cover ? "success" : "neutral"}>
            {t(
              draft?.has_cover
                ? "karaoke.upload.coverUploaded"
                : "karaoke.upload.coverFallback",
            )}
          </AdminBadge>
        </div>
        <Button
          disabled={coverDisabled}
          fullWidth={false}
          onClick={() => cover.current?.click()}
          size="admin"
          variant="outline"
        >
          <UploadCloud aria-hidden className="size-4" />
          {t(
            draft?.has_cover
              ? "karaoke.upload.replaceCoverBtn"
              : "karaoke.upload.uploadCoverBtn",
          )}
        </Button>
      </div>
      <input
        ref={cover}
        aria-label={t("karaoke.upload.coverInputAria")}
        type="file"
        accept=".jpg,.jpeg,.png,.webp"
        className="sr-only"
        disabled={coverDisabled}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (!file || coverDisabled) return;
          setCoverError("");
          if (
            !/\.(jpe?g|png|webp)$/i.test(file.name) ||
            file.size <= 0 ||
            file.size > 2 * 1024 * 1024
          ) {
            setCoverError(t("karaoke.upload.invalidCover"));
            return;
          }
          void onUpload("cover", file);
        }}
      />
      {coverError && <StatusMessage tone="error">{coverError}</StatusMessage>}
    </div>
  );
}
