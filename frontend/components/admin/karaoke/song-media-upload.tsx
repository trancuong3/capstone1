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

/** Chọn tệp media và chuyển thao tác upload cho màn hình quản lý bản nháp, có trạng thái khóa khi đang bận. */
export function SongMediaUpload({
  draft,
  disabled,
  onUpload,
}: {
  draft?: NonNullable<AdminKaraokeDetail["draft"]>;
  disabled: boolean;
  onUpload: (
    kind: "audio" | "cover",
    file: File,
    role?: AudioRole,
    keepExistingAsGuide?: boolean,
  ) => void;
}) {
  const t = useTranslations("admin");
  const { formatNumber } = useI18n();
  const [error, setError] = useState("");
  const [confirmRequest, setConfirmRequest] =
    useState<KaraokeConfirmRequest | null>(null);
  const audio = useRef<HTMLInputElement>(null);
  const cover = useRef<HTMLInputElement>(null);
  const [role, setRole] = useState<AudioRole>(
    draft?.audio_layout === "VOCAL_GUIDE" ? "INSTRUMENTAL" : "VOCAL_GUIDE",
  );
  const [keepExistingAsGuide, setKeepExistingAsGuide] = useState(false);
  const canKeepExistingAsGuide =
    draft?.has_audio && !draft.audio_layout && role === "INSTRUMENTAL";
  const addingGuide =
    role === "VOCAL_GUIDE" && draft?.audio_layout === "INSTRUMENTAL";
  const addingBeat =
    role === "INSTRUMENTAL" &&
    (draft?.audio_layout === "VOCAL_GUIDE" ||
      (canKeepExistingAsGuide && keepExistingAsGuide));
  const [selected, setSelected] = useState<File | null>(null);
  const localPreview = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const element = localPreview.current;
    if (!selected || !element || typeof URL.createObjectURL !== "function")
      return;
    const url = URL.createObjectURL(selected);
    element.src = url;
    // Thu hồi URL local khi đổi tệp, lưu xong hoặc rời editor.
    return () => {
      element.pause();
      element.removeAttribute("src");
      URL.revokeObjectURL(url);
    };
  }, [selected]);

  function choose(kind: "audio" | "cover", file?: File) {
    setError("");
    if (!file || disabled) return;
    const valid =
      kind === "audio"
        ? /\.mp3$/i.test(file.name)
        : /\.(jpe?g|png|webp)$/i.test(file.name);
    if (
      !valid ||
      file.size <= 0 ||
      file.size > (kind === "audio" ? 20 : 2) * 1024 * 1024
    ) {
      if (kind === "audio") setSelected(null);
      setError(
        kind === "audio"
          ? t("karaoke.upload.invalidAudio")
          : t("karaoke.upload.invalidCover"),
      );
      return;
    }
    if (kind === "audio") {
      if (
        file.type &&
        ![
          "audio/mpeg",
          "audio/mp3",
          "audio/x-mp3",
          "audio/x-mpeg",
          "application/octet-stream",
        ].includes(file.type.toLowerCase())
      ) {
        setSelected(null);
        setError(t("karaoke.upload.invalidAudio"));
        return;
      }
      setSelected(file);
      return;
    }
    onUpload(kind, file);
  }

  function submitAudio() {
    if (!selected || disabled) return;
    // Khi có nguồn chính, giải thích cả trường hợp chuyển trục timing sang nhạc nền.
    if (draft?.has_audio) {
      setConfirmRequest({
        title:
          addingBeat || addingGuide
            ? "Thêm nguồn âm thanh?"
            : t(
                "karaoke.confirm.replaceAudioTitle",
                undefined,
                "Thay file nhạc MP3?",
              ),
        description: addingBeat
          ? "Giữ bản vocal đã lưu. Cần căn lại mốc lời trên beat mới."
          : role === "INSTRUMENTAL"
            ? "Nguồn chính sẽ là bản nhạc nền này. Các mốc lời hiện tại sẽ được xóa để căn lại."
            : draft?.audio_layout === "PAIR" ||
                draft?.audio_layout === "INSTRUMENTAL"
              ? "Lưu bản hát mẫu bên cạnh nhạc nền. Hãy nghe đối chiếu trước khi dùng chung mốc lời."
              : t("karaoke.upload.replaceAudioConfirm"),
        confirmLabel:
          addingBeat || addingGuide
            ? "Thêm nguồn"
            : t("karaoke.confirm.replaceAudioAction", undefined, "Thay nhạc"),
        variant: addingBeat || addingGuide ? "primary" : "destructive",
        onConfirm: () =>
          onUpload(
            "audio",
            selected,
            role,
            Boolean(canKeepExistingAsGuide && keepExistingAsGuide),
          ),
      });
      return;
    }
    onUpload("audio", selected, role);
  }

  return (
    <div className="grid gap-4">
      <p className="text-sm text-muted">{t("karaoke.upload.instructions")}</p>
      <p className="text-sm text-muted">
        Tải hai file MP3 riêng có cùng nhịp và điểm bắt đầu để dùng chung mốc
        lời. Bé dùng vocal khi Hát theo và beat khi Hát có chấm điểm.
      </p>
      <label className="grid gap-1 font-semibold">
        Loại nguồn âm thanh
        <select
          className="rounded-lg border p-2"
          value={role}
          disabled={disabled}
          onChange={(e) => setRole(e.target.value as AudioRole)}
        >
          <option value="VOCAL_GUIDE">Vocal có lời cho Hát theo</option>
          <option value="INSTRUMENTAL">
            Beat không lời cho Hát có chấm điểm
          </option>
        </select>
      </label>
      {canKeepExistingAsGuide && (
        <label className="flex min-h-11 items-center gap-2">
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
      {draft?.audio_layout && (
        <p role="status">
          Nguồn đã lưu:{" "}
          {draft?.audio_layout === "VOCAL_GUIDE"
            ? "vocal có lời. Tải thêm beat cho chế độ chấm điểm"
            : draft.audio_layout === "INSTRUMENTAL"
              ? "beat không lời. Tải thêm vocal cho chế độ Hát theo"
              : "cả vocal và beat"}
          .
        </p>
      )}
      {selected && (
        <div className="grid gap-2">
          <span dir="auto">{selected.name}</span>
          <audio
            controls
            preload="metadata"
            ref={localPreview}
            aria-label="Nghe file đã chọn trước khi tải"
          />
          <Button disabled={disabled} onClick={submitAudio} size="admin">
            Tải nguồn đã chọn
          </Button>
        </div>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        <div className="flex flex-col justify-between gap-3 rounded-xl border border-dashed border-border bg-surface-subtle/50 p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <span className="grid size-10 shrink-0 place-items-center rounded-lg border border-primary/20 bg-sky/70 text-primary-hover">
                <Music2 aria-hidden className="size-5" />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-bold text-ink">
                  {t("karaoke.upload.audioInputAria")}
                </p>
                <p className="text-xs text-muted">
                  {draft?.has_audio
                    ? t("karaoke.upload.audioSeconds", {
                        seconds: formatNumber(
                          (draft?.duration_ms ?? 0) / 1000,
                          {
                            minimumFractionDigits: 1,
                            maximumFractionDigits: 1,
                          },
                        ),
                      })
                    : t("karaoke.upload.notUploaded")}
                </p>
              </div>
            </div>
            <AdminBadge tone={draft?.has_audio ? "success" : "neutral"}>
              {draft?.has_audio
                ? t("karaoke.upload.coverUploaded")
                : t("karaoke.upload.notUploaded")}
            </AdminBadge>
          </div>
          <Button
            disabled={disabled}
            fullWidth={false}
            onClick={() => audio.current?.click()}
            size="admin"
            variant="secondary"
          >
            <UploadCloud aria-hidden className="size-4" />
            {addingGuide || addingBeat
              ? "Đưa thêm file MP3"
              : draft?.has_audio
                ? t("karaoke.upload.replaceAudioBtn")
                : t("karaoke.upload.uploadAudioBtn")}
          </Button>
        </div>

        <div className="flex flex-col justify-between gap-3 rounded-xl border border-dashed border-border bg-surface-subtle/50 p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <span className="grid size-10 shrink-0 place-items-center rounded-lg border border-border bg-white text-muted">
                <ImageIcon aria-hidden className="size-5" />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-bold text-ink">
                  {t("karaoke.upload.coverInputAria")}
                </p>
                <p className="text-xs text-muted">
                  {draft?.has_cover
                    ? t("karaoke.upload.coverUploaded")
                    : t("karaoke.upload.coverFallback")}
                </p>
              </div>
            </div>
            <AdminBadge tone={draft?.has_cover ? "success" : "neutral"}>
              {draft?.has_cover
                ? t("karaoke.upload.coverUploaded")
                : t("karaoke.upload.notUploaded")}
            </AdminBadge>
          </div>
          <Button
            disabled={disabled}
            fullWidth={false}
            onClick={() => cover.current?.click()}
            size="admin"
            variant="outline"
          >
            <UploadCloud aria-hidden className="size-4" />
            {draft?.has_cover
              ? t("karaoke.upload.replaceCoverBtn")
              : t("karaoke.upload.uploadCoverBtn")}
          </Button>
        </div>
      </div>

      <input
        ref={audio}
        aria-label={t("karaoke.upload.audioInputAria")}
        type="file"
        accept=".mp3,audio/mpeg"
        className="sr-only"
        disabled={disabled}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          choose("audio", file);
        }}
      />
      <input
        ref={cover}
        aria-label={t("karaoke.upload.coverInputAria")}
        type="file"
        accept=".jpg,.jpeg,.png,.webp"
        className="sr-only"
        disabled={disabled}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          choose("cover", file);
        }}
      />

      <p className="text-sm text-muted">
        {t("karaoke.upload.statusSummary", {
          audioStatus: draft?.has_audio
            ? t("karaoke.upload.audioSeconds", {
                seconds: formatNumber((draft?.duration_ms ?? 0) / 1000, {
                  minimumFractionDigits: 1,
                  maximumFractionDigits: 1,
                }),
              })
            : t("karaoke.upload.notUploaded"),
          coverStatus: draft?.has_cover
            ? t("karaoke.upload.coverUploaded")
            : t("karaoke.upload.coverFallback"),
        })}
      </p>
      {error && <StatusMessage tone="error">{error}</StatusMessage>}

      <KaraokeConfirmModal
        onClose={() => setConfirmRequest(null)}
        request={confirmRequest}
      />
    </div>
  );
}
