"use client";

import { Award, Flame, Heart, Play, Square, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ParentRecording } from "@/components/common/parent-recording";
import { Button } from "@/components/common/button";
import { useApiActorGeneration } from "@/hooks/use-api-actor-generation";
import { useTranslations } from "@/hooks/use-i18n";
import {
  createFamilyPedagogyService,
  type ParentEncouragementNoteDTO,
  type ReadingPassportDTO,
} from "@/lib/api/family-pedagogy-service";

interface ReadingPassportPanelProps {
  readonly childId: string;
  readonly childAlias: string;
  readonly allowParentRecording?: boolean;
  readonly collapsible?: boolean;
  readonly defaultExpanded?: boolean;
}

export function ReadingPassportPanel(props: ReadingPassportPanelProps) {
  const actor = useApiActorGeneration();
  return (
    <PassportForChild key={JSON.stringify([actor, props.childId])} {...props} />
  );
}
function PassportForChild({
  childId,
  childAlias,
  allowParentRecording = true,
  collapsible = false,
  defaultExpanded = true,
}: ReadingPassportPanelProps) {
  const t = useTranslations("parent");
  const tCommon = useTranslations("common");
  const service = useMemo(() => createFamilyPedagogyService(), []);
  const [isExpanded, setIsExpanded] = useState(
    collapsible ? defaultExpanded : true,
  );

  const [passportResult, setPassportResult] = useState<{
    readonly childId: string;
    readonly value: ReadingPassportDTO | null;
  } | null>(null);
  const [noteResult, setNoteResult] = useState<{
    readonly childId: string;
    readonly value: ParentEncouragementNoteDTO | null;
    readonly failed: boolean;
  } | null>(null);
  const [noteOverride, setNoteOverride] = useState<{
    readonly childId: string;
    readonly value: ParentEncouragementNoteDTO | null;
  } | null>(null);
  // Trong lúc đổi hồ sơ, ẩn hộ chiếu đọc và lời nhắn của bé trước cho tới khi có dữ liệu
  // khớp với bé mới.
  const isLoading = passportResult?.childId !== childId;
  const passport =
    passportResult?.childId === childId ? passportResult.value : null;
  const isNoteLoading = noteResult?.childId !== childId;
  const noteReady = !isNoteLoading && noteResult?.failed === false;
  const note = noteReady
    ? noteOverride?.childId === childId
      ? noteOverride.value
      : (noteResult?.value ?? null)
    : null;
  const [isPlayingNote, setIsPlayingNote] = useState(false);
  const [hasLocalRecording, setHasLocalRecording] = useState(false);
  const [recordError, setRecordError] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const playRequest = useRef(0);
  const objectUrlRef = useRef<string | null>(null);

  const cleanupAudio = useCallback(() => {
    playRequest.current++;
    if (audioRef.current) {
      audioRef.current.onended = audioRef.current.onerror = null;
      audioRef.current.pause();
      audioRef.current = null;
    }
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    setIsPlayingNote(false);
  }, []);

  useEffect(() => {
    const hide = () => {
      if (document.hidden) cleanupAudio();
    };
    document.addEventListener("visibilitychange", hide);
    document.addEventListener("viread:android-background", cleanupAudio);
    window.addEventListener("pagehide", cleanupAudio);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      document.removeEventListener("viread:android-background", cleanupAudio);
      window.removeEventListener("pagehide", cleanupAudio);
    };
  }, [cleanupAudio]);

  useEffect(() => {
    // Hộ chiếu và lời động viên là hai kết quả độc lập. Không chờ lời nhắn
    // riêng tư để hiển thị con dấu đã xác nhận; mỗi phản hồi phải đúng hồ sơ.
    if (!isExpanded) return;
    let active = true;
    void service
      .getReadingPassport(childId)
      .then((value) => {
        if (active)
          setPassportResult({
            childId,
            value: value.child_id === childId ? value : null,
          });
      })
      .catch(() => {
        if (active) setPassportResult({ childId, value: null });
      });
    void service
      .getEncouragementNote(childId)
      .then((value) => {
        if (!active) return;
        const failed = value !== null && value.child_id !== childId;
        setNoteResult({ childId, value: failed ? null : value, failed });
      })
      .catch(() => {
        if (active) setNoteResult({ childId, value: null, failed: true });
      });
    return () => {
      active = false;
      cleanupAudio();
    };
  }, [childId, cleanupAudio, isExpanded, service]);

  const handlePlayNote = useCallback(async () => {
    if (!note || document.hidden || hasLocalRecording) return;
    if (isPlayingNote) {
      cleanupAudio();
      return;
    }
    setRecordError(null);
    const request = ++playRequest.current;
    setIsPlayingNote(true);
    try {
      const blob = await service.fetchEncouragementAudioBlob(note);
      if (request !== playRequest.current || document.hidden) return;
      const url = URL.createObjectURL(blob);
      objectUrlRef.current = url;
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.onended = audio.onerror = () => {
        if (playRequest.current === request) cleanupAudio();
      };
      await audio.play();
    } catch {
      if (request !== playRequest.current) return;
      cleanupAudio();
      setRecordError(t("passport.encouragementPlayError"));
    }
  }, [cleanupAudio, isPlayingNote, hasLocalRecording, note, service, t]);

  const handleDeleteNote = useCallback(async () => {
    if (!note) return;
    cleanupAudio();
    try {
      await service.deleteEncouragementNote(childId, note.id);
      setNoteOverride({ childId, value: null });
    } catch {
      setRecordError(t("passport.uploadFailed"));
    }
  }, [childId, cleanupAudio, note, service, t]);

  if (collapsible && !isExpanded) {
    return (
      <div className="flex justify-center">
        <Button
          data-testid="open-reading-passport-btn"
          onClick={() => setIsExpanded(true)}
          size="compact"
          type="button"
          variant="secondary"
        >
          <Award aria-hidden="true" className="size-4 text-primary" />
          {t("passport.passportTabLabel")}
        </Button>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="mt-3 rounded-control border border-border bg-white/90 p-4">
        <p
          role="status"
          className="text-sm font-semibold text-muted"
          data-testid="reading-passport-loading-progress"
        >
          {tCommon("states.loading")}
        </p>
      </div>
    );
  }

  return (
    <div
      className="@container mt-3 space-y-3 rounded-control border border-primary/20 bg-white/95 p-4"
      data-testid="reading-passport-panel"
    >
      {passport ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-2 text-sm font-extrabold text-ink">
              <Award aria-hidden="true" className="size-4 text-primary" />
              <span>
                {t("passport.stampsSummary", {
                  unlocked: passport.unlocked_stamps_count,
                  total: passport.total_stamps_count,
                })}
              </span>
            </div>
            <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-0.5 text-xs font-extrabold text-amber-800">
              <Flame aria-hidden="true" className="size-3.5 text-amber-600" />
              {t("passport.streakBadge", { days: passport.streak_days })}
            </span>
          </div>

          <p
            className="viread-learning-content text-xs leading-relaxed text-muted"
            dir="ltr"
            lang="vi"
          >
            {passport.gentle_message_vi}
          </p>

          <div className="grid grid-cols-1 gap-2 @[460px]:grid-cols-2">
            {passport.stamps.map((stamp) => (
              <div
                className={`rounded-control border p-2.5 text-xs ${
                  stamp.unlocked
                    ? "border-emerald-300 bg-emerald-50/60 text-ink"
                    : "border-border bg-canvas/60 text-muted"
                }`}
                key={stamp.stamp_key}
              >
                <div className="flex items-center justify-between gap-2">
                  <strong
                    className="viread-learning-content font-extrabold text-ink"
                    dir="ltr"
                    lang="vi"
                  >
                    {stamp.unlocked ? "★ " : "○ "}
                    {stamp.title_vi}
                  </strong>
                  <span className="font-bold tabular-nums">
                    {stamp.progress_current}/{stamp.progress_target}
                  </span>
                </div>
                <p
                  className="viread-learning-content mt-0.5 text-xs leading-snug"
                  dir="ltr"
                  lang="vi"
                >
                  {stamp.description_vi}
                </p>
              </div>
            ))}
          </div>
        </>
      ) : (
        <p role="status" className="text-sm text-muted">
          {tCommon("states.unavailable")}
        </p>
      )}

      <div className="space-y-2 border-t border-border/70 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-extrabold text-ink">
            <Heart aria-hidden="true" className="size-3.5 text-rose-500" />
            {t("passport.encouragementTitle")}
          </span>

          <div className="flex flex-wrap items-center gap-1.5">
            {note && !hasLocalRecording ? (
              <>
                <Button
                  data-testid="play-parent-encouragement-btn"
                  onClick={() => void handlePlayNote()}
                  size="compact"
                  type="button"
                  variant="secondary"
                >
                  {isPlayingNote ? (
                    <>
                      <Square aria-hidden="true" className="size-3.5" />
                      {t("passport.stopEncouragement")}
                    </>
                  ) : (
                    <>
                      <Play aria-hidden="true" className="size-3.5" />
                      {t("passport.playEncouragement")}
                    </>
                  )}
                </Button>
                {allowParentRecording ? (
                  <Button
                    aria-label={t("passport.deleteEncouragement")}
                    onClick={() => void handleDeleteNote()}
                    size="compact"
                    type="button"
                    variant="quiet"
                  >
                    <Trash2 aria-hidden="true" className="size-3.5" />
                  </Button>
                ) : null}
              </>
            ) : null}

            {allowParentRecording && noteReady ? (
              <ParentRecording
                kind="encouragement"
                onActiveChange={setHasLocalRecording}
                scope={childId}
                alias={childAlias}
                beforeRecord={() => {
                  cleanupAudio();
                  setRecordError(null);
                }}
                onConfirm={async ({ blob, durationMs }, signal) => {
                  const saved = await service.uploadEncouragementNote(
                    childId,
                    {
                      blob,
                      durationMs,
                      title: t("passport.defaultEncouragementTitle", {
                        alias: childAlias,
                      }),
                    },
                    signal,
                  );
                  signal.throwIfAborted();
                  if (saved.child_id !== childId)
                    throw new Error("Unexpected child");
                  setNoteOverride({ childId, value: saved });
                }}
              />
            ) : null}
          </div>
        </div>

        {!noteReady ? (
          <p
            role="status"
            className="text-xs text-muted"
            data-testid="encouragement-note-state"
          >
            {tCommon(isNoteLoading ? "states.loading" : "states.unavailable")}
          </p>
        ) : null}
        <p className="text-xs text-muted">
          {t("passport.encouragementPrivacyHint")}
        </p>

        {recordError ? (
          <p className="text-xs font-semibold text-danger" role="alert">
            {recordError}
          </p>
        ) : null}
      </div>
    </div>
  );
}
