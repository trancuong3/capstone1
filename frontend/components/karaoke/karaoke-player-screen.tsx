"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { KaraokeChildBoundary } from "@/components/karaoke/karaoke-child-boundary";
import {
  KaraokeStage,
  type KaraokePracticeHistorySummary,
  type KaraokePracticeSaveMeta,
} from "@/components/karaoke/karaoke-stage";
import { useKaraokeService } from "@/components/karaoke/karaoke-services-provider";
import { SelectedChildIdentity } from "@/components/children/selected-child-identity";
import { AssistantHeaderSlot } from "@/components/layout/assistant-header-slot";
import { Button, ButtonLink } from "@/components/common/button";
import { StatusMessage } from "@/components/common/status-message";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { useKaraokePlayer } from "@/hooks/use-karaoke-player";
import { useKaraokeScoringSupport } from "@/hooks/use-karaoke-scoring";
import { useTranslations } from "@/hooks/use-i18n";
import {
  karaokeParentErrorMessage,
  type KaraokePlayback,
} from "@/lib/api/karaoke-service";
import { createKaraokePracticeService } from "@/lib/api/karaoke-practice-service";
import { createAdaptiveLearningService } from "@/lib/api/adaptive-learning-service";
import { isServiceError } from "@/lib/api/service-error";
import type { MusicalEvaluationResult } from "@/lib/karaoke/musical-scoring";
import type { ChildProfileDTO } from "@/types/child";

/** Mở bài hát cho hồ sơ trẻ đã được xác nhận; tách bước kiểm tra trẻ và bước tải phiên phát. */
export function KaraokePlayerScreen({
  songId,
  expectedVersionId,
  autoPlay,
  autoScored,
}: {
  songId: string;
  expectedVersionId?: string;
  autoPlay?: boolean;
  autoScored?: boolean;
}) {
  const isMobile = useIsMobileViewport();
  const searchParams = useSearchParams();
  const resolvedAutoPlay = autoPlay ?? searchParams?.get("autoplay") === "1";
  const scoredParam = searchParams?.get("scored");
  const resolvedAutoScored = autoScored ?? scoredParam === "1";

  useEffect(() => {
    if (typeof window === "undefined") return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      window.dispatchEvent(
        new CustomEvent("viread:immersive-mode", {
          detail: { active: isMobile },
        }),
      );
    });
    return () => {
      cancelled = true;
      window.dispatchEvent(
        new CustomEvent("viread:immersive-mode", {
          detail: { active: false },
        }),
      );
    };
  }, [isMobile]);

  return (
    <KaraokeChildBoundary>
      {(child) => (
        <Song
          key={`${child.id}:${child.grade}:${songId}:${expectedVersionId ?? "latest"}`}
          child={child}
          isMobile={isMobile}
          songId={songId}
          expectedVersionId={expectedVersionId}
          autoPlay={resolvedAutoPlay}
          autoScored={resolvedAutoScored}
        />
      )}
    </KaraokeChildBoundary>
  );
}

type PlaybackResume = {
  positionMs?: number;
  scored: boolean;
  autopilot: boolean;
};

/** Tải phiên bản bài hát được chọn và giữ vị trí khi gia hạn nguồn của chính phiên bản đó. */
function Song({
  child,
  isMobile,
  songId,
  expectedVersionId,
  autoPlay,
  autoScored,
}: {
  child: ChildProfileDTO;
  isMobile: boolean;
  songId: string;
  expectedVersionId?: string;
  autoPlay: boolean;
  autoScored: boolean;
}) {
  const t = useTranslations("entertainment");
  const [request, setRequest] = useState<{
    version: string | undefined;
    attempt: number;
    resume?: PlaybackResume;
  }>({ version: expectedVersionId, attempt: 0 });
  return (
    <section
      className={
        isMobile
          ? "mx-auto grid w-full max-w-[960px] gap-3.5"
          : "mx-auto grid w-full max-w-[960px] gap-6"
      }
    >
      {isMobile ? (
        <div className="flex min-h-12 min-w-0 items-center justify-between gap-2">
          <ButtonLink
            className="border border-border shadow-xs"
            fullWidth={false}
            href="/karaoke"
            size="touch"
            variant="quiet"
          >
            <ArrowLeft
              aria-hidden="true"
              className="viread-rtl-flip size-4 shrink-0"
            />
            {t("karaoke.playerScreen.backToLibrary")}
          </ButtonLink>
          <Link
            className="ms-auto inline-flex min-h-11 min-w-0 max-w-[152px] items-center truncate rounded-full border border-border bg-sky/80 px-3 text-xs font-bold text-primary-hover focus-visible:outline-3 focus-visible:outline-primary"
            href="/dashboard?focus=child-selection"
            aria-label={t("hub.childOptionLabel", {
              alias: child.alias,
              grade: child.grade,
            })}
          >
            <bdi className="truncate">{child.alias}</bdi>
          </Link>
          <AssistantHeaderSlot />
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-4">
          <SelectedChildIdentity child={child} />
          <ButtonLink fullWidth={false} href="/karaoke" variant="secondary">
            {t("karaoke.playerScreen.backToLibrary")}
          </ButtonLink>
        </div>
      )}
      <Playback
        key={`${request.version ?? "latest"}:${request.attempt}`}
        child={child}
        songId={songId}
        expectedVersionId={request.version}
        autoPlay={autoPlay}
        autoScored={autoScored}
        resume={request.resume}
        onRefresh={(version, resume) =>
          setRequest((previous) => ({
            version,
            attempt: previous.attempt + 1,
            resume,
          }))
        }
      />
    </section>
  );
}

/** Ghép trình phát, bài luyện và hồ sơ âm nhạc của trẻ trong một phiên karaoke. */
function ChildKaraokeSession({
  source,
  child,
  autoPlay,
  autoScored,
  onReload,
  initialAutopilot,
  resumeAtMs,
  onSwitchSingingTrack,
}: {
  source: KaraokePlayback;
  child: ChildProfileDTO;
  autoPlay: boolean;
  autoScored: boolean;
  onReload: (positionMs: number, autopilot: boolean) => void;
  initialAutopilot: boolean;
  resumeAtMs?: number;
  onSwitchSingingTrack: (scored: boolean, autopilot: boolean) => void;
}) {
  const t = useTranslations("entertainment");
  const practiceService = useMemo(() => createKaraokePracticeService(), []);
  const adaptiveService = useMemo(() => createAdaptiveLearningService(), []);
  const [focusWords, setFocusWords] = useState<string[]>(() => {
    if (typeof window === "undefined") return [];
    const params = new URLSearchParams(window.location.search);
    const raw =
      params.get("focus") ??
      params.get("focusWords") ??
      params.get("targetWords") ??
      "";
    return raw
      .split(",")
      .map((w) => w.trim())
      .filter(Boolean)
      .slice(0, 8);
  });
  useEffect(() => {
    if (focusWords.length > 0) return;
    const controller = new AbortController();
    void adaptiveService
      .getRecommendations(child.id, undefined, { signal: controller.signal })
      .then((rec) => {
        if (
          !controller.signal.aborted &&
          rec.child_id === child.id &&
          rec.focus_difficult_words?.length
        ) {
          setFocusWords(rec.focus_difficult_words.slice(0, 6));
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [adaptiveService, child.id, focusWords.length]);

  const player = useKaraokePlayer(
    source.audio_url,
    source.duration_ms,
    source.audio_url_expires_at,
  );

  const pendingResume = useRef(resumeAtMs);
  const { ready, seek } = player;
  useEffect(() => {
    if (!ready || pendingResume.current === undefined) return;
    seek(pendingResume.current);
    pendingResume.current = undefined;
  }, [ready, seek]);

  // Lấy mốc nhịp và giai điệu đúng phiên bản đang hát.
  // Nếu chưa có, sân khấu có thể lấy nhịp từ mốc lời.
  const onLoadMusicalProfile = useCallback(async () => {
    try {
      return await practiceService.getMusicalProfile(
        source.song_id,
        undefined,
        source.version_id,
      );
    } catch {
      return null;
    }
  }, [practiceService, source.song_id, source.version_id]);

  // Đọc thành tích trọn bài của đúng bé và bài hát. Thiếu lịch sử vẫn cho bé hát, không tự
  // đặt một kỷ lục bằng 0.
  // Tải tối đa mười lượt gần nhất. Kỷ lục và tổng lượt do máy chủ tổng hợp trên toàn bộ lịch sử
  // phù hợp của bé trong bài này.
  const onLoadPracticeHistory =
    useCallback(async (): Promise<KaraokePracticeHistorySummary | null> => {
      try {
        const res = await practiceService.listPracticeSessions(
          child.id,
          source.song_id,
          10,
        );
        return {
          bestFullSongScore: res.best_full_song_score,
          bestFullSongStars: res.best_full_song_stars,
          totalSessions: res.total_sessions,
        };
      } catch {
        return null;
      }
    }, [child.id, practiceService, source.song_id]);

  /** Lưu báo cáo của lượt luyện theo đúng trẻ và phiên bản bài; xử lý lỗi lưu mà vẫn giữ kết quả để bé xem. */
  const onSavePracticeSession = useCallback(
    (evaluation: MusicalEvaluationResult, meta: KaraokePracticeSaveMeta) =>
      practiceService.savePracticeSession({
        attemptId: meta.attemptId,
        childId: child.id,
        songId: source.song_id,
        songVersionId: source.version_id,
        practiceMode: evaluation.practiceMode,
        playbackRate: meta.playbackRate,
        headphoneMode: meta.headphoneMode,
        segmentStartMs: meta.segmentStartMs,
        segmentEndMs: meta.segmentEndMs,
        evaluation,
        matchedDifficultWords: meta.matchedDifficultWords,
      }),
    [child.id, practiceService, source.song_id, source.version_id],
  );

  return (
    <KaraokeStage
      source={source}
      player={player}
      childAlias={child.alias}
      label={t("karaoke.playerScreen.childStageLabel")}
      focusWords={focusWords}
      initialAutopilot={initialAutopilot}
      onReload={onReload}
      onLoadMusicalProfile={onLoadMusicalProfile}
      onLoadPracticeHistory={onLoadPracticeHistory}
      onSavePracticeSession={onSavePracticeSession}
      autoPlay={autoPlay}
      autoScored={autoScored}
      onSwitchSingingTrack={onSwitchSingingTrack}
    />
  );
}

function Playback({
  child,
  songId,
  expectedVersionId,
  autoPlay,
  autoScored,
  resume,
  onRefresh,
}: {
  child: ChildProfileDTO;
  songId: string;
  expectedVersionId?: string;
  autoPlay: boolean;
  autoScored: boolean;
  resume?: PlaybackResume;
  onRefresh: (version?: string, resume?: PlaybackResume) => void;
}) {
  const t = useTranslations("entertainment");
  const service = useKaraokeService();
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "ready"; data: KaraokePlayback }
    | { status: "error"; message: string; conflict: boolean }
  >({ status: "loading" });
  useEffect(() => {
    const controller = new AbortController();
    // Yêu cầu đúng phiên bản mà bé vừa chọn. Khi máy chủ báo phiên bản đã thay đổi, thao
    // tác tải lại sẽ lấy bản mới và bỏ vị trí cũ.
    service
      .playback(songId, child.id, expectedVersionId, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setState({ status: "ready", data });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setState({
            status: "error",
            message: karaokeParentErrorMessage(error),
            conflict: isServiceError(error) && error.status === 409,
          });
      });
    return () => controller.abort();
  }, [child.id, expectedVersionId, service, songId]);
  if (state.status === "loading")
    return (
      <p role="status" className="rounded-card bg-sky p-6">
        {t("karaoke.playerScreen.loading")}
      </p>
    );
  if (state.status === "error")
    return (
      <StatusMessage
        tone="error"
        title={t("karaoke.playerScreen.openErrorTitle")}
      >
        {state.message}
        <Button
          className="mt-3"
          fullWidth={false}
          variant="secondary"
          onClick={() =>
            state.conflict ? onRefresh() : onRefresh(expectedVersionId, resume)
          }
        >
          {state.conflict
            ? t("karaoke.playerScreen.reloadNewVersion")
            : t("karaoke.playerScreen.retrySong")}
        </Button>
      </StatusMessage>
    );
  const source = state.data;
  return (
    <PlaybackModes
      key={source.version_id}
      source={source}
      child={child}
      autoPlay={autoPlay}
      autoScored={autoScored}
      resume={source.version_id === expectedVersionId ? resume : undefined}
      onReload={(snapshot) => onRefresh(source.version_id, snapshot)}
    />
  );
}

function PlaybackModes({
  source,
  child,
  autoPlay,
  autoScored,
  resume,
  onReload,
}: {
  source: KaraokePlayback;
  child: ChildProfileDTO;
  autoPlay: boolean;
  autoScored: boolean;
  resume?: PlaybackResume;
  onReload: (resume: PlaybackResume) => void;
}) {
  const [selection, setSelection] = useState<PlaybackResume | null>(
    resume ?? null,
  );
  const [requestedAutopilot] = useState(() => {
    if (typeof window === "undefined") return false;
    const requested = new URLSearchParams(window.location.search).get(
      "autopilot",
    );
    return requested === "1" || requested === "true";
  });
  const scoringSupported = useKaraokeScoringSupport();
  const scored = scoringSupported && (selection?.scored ?? autoScored);
  // Hát theo ưu tiên bản có giọng mẫu. Hát có chấm điểm dùng bản gốc của phản hồi phát nhạc
  // để sân khấu quyết định khi nào được phát nhạc nền cùng mic.
  const guideUrl = source.guide_url;
  const guideTrack =
    source.audio_role === "INSTRUMENTAL" &&
    guideUrl &&
    guideUrl !== source.audio_url
      ? guideUrl
      : null;
  const active: KaraokePlayback =
    !scored && guideTrack
      ? {
          ...source,
          audio_role: "VOCAL_GUIDE",
          audio_url: guideTrack,
          duration_ms: source.guide_duration_ms ?? source.duration_ms,
        }
      : source;

  // Đổi chế độ kết thúc lượt cũ để audio, đồng hồ lời và mic luôn thuộc cùng một lượt.
  return (
    <ChildKaraokeSession
      key={`${active.audio_url}:${scored}`}
      source={active}
      child={child}
      autoPlay={
        selection === null && autoPlay && (scored || !source.guide_unavailable)
      }
      autoScored={scored}
      initialAutopilot={scored && (selection?.autopilot ?? requestedAutopilot)}
      resumeAtMs={selection?.positionMs}
      onReload={(positionMs, autopilot) =>
        onReload({ scored, autopilot, positionMs })
      }
      onSwitchSingingTrack={(nextScored, autopilot) =>
        setSelection({ scored: nextScored, autopilot })
      }
    />
  );
}
