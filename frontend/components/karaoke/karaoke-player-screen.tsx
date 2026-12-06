"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { KaraokeChildBoundary } from "@/components/karaoke/karaoke-child-boundary";
import {
  KaraokeStage,
  type KaraokePracticeHistorySummary,
} from "@/components/karaoke/karaoke-stage";
import { useKaraokeService } from "@/components/karaoke/karaoke-services-provider";
import { SelectedChildIdentity } from "@/components/children/selected-child-identity";
import { Button, ButtonLink } from "@/components/common/button";
import { StatusMessage } from "@/components/common/status-message";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { useKaraokePlayer } from "@/hooks/use-karaoke-player";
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
  const resolvedAutoScored =
    autoScored ??
    (scoredParam === "1" || (resolvedAutoPlay && scoredParam !== "0"));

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

/** Tải phiên bản bài hát được chọn, hủy request cũ khi đổi bài để tránh hiển thị nhầm kết quả. */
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
  const [request, setRequest] = useState({
    version: expectedVersionId,
    attempt: 0,
  });
  return (
    <section
      className={
        isMobile
          ? "mx-auto grid w-full max-w-[960px] gap-3.5"
          : "mx-auto grid w-full max-w-[960px] gap-6"
      }
    >
      {isMobile ? (
        <div className="flex min-h-12 items-center justify-between gap-2">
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
            className="inline-flex min-h-11 max-w-[152px] shrink-0 items-center truncate rounded-full border border-border bg-sky/80 px-3 text-xs font-bold text-primary-hover focus-visible:outline-3 focus-visible:outline-primary"
            href="/dashboard?focus=child-selection"
          >
            <span className="truncate">
              {t("hub.childOptionLabel", {
                alias: child.alias,
                grade: child.grade,
              })}
            </span>
          </Link>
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
        onRefresh={(version) =>
          setRequest({ version, attempt: request.attempt + 1 })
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
  onUseScoredBacking,
}: {
  source: KaraokePlayback;
  child: ChildProfileDTO;
  autoPlay: boolean;
  autoScored: boolean;
  onReload: () => void;
  onUseScoredBacking?: () => void;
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
  const initialAutopilot = useMemo(() => {
    if (typeof window === "undefined") return false;
    const params = new URLSearchParams(window.location.search);
    return (
      params.get("autopilot") === "1" || params.get("autopilot") === "true"
    );
  }, []);

  useEffect(() => {
    if (focusWords.length > 0) return;
    let active = true;
    void adaptiveService
      .getRecommendations(child.id)
      .then((rec) => {
        if (active && rec.focus_difficult_words?.length) {
          setFocusWords(rec.focus_difficult_words.slice(0, 6));
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [adaptiveService, child.id, focusWords.length]);

  const player = useKaraokePlayer(
    source.audio_url,
    source.duration_ms,
    source.audio_url_expires_at,
  );

  const onLoadMusicalProfile = useCallback(async () => {
    try {
      return await practiceService.getMusicalProfile(source.song_id);
    } catch {
      return null;
    }
  }, [practiceService, source.song_id]);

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
    async (
      evaluation: MusicalEvaluationResult,
      meta: {
        playbackRate: number;
        headphoneMode: boolean;
        segmentStartMs: number | null;
        segmentEndMs: number | null;
        matchedDifficultWords?: string[];
      },
    ) => {
      await practiceService.savePracticeSession({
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
      });
    },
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
      onUseScoredBacking={onUseScoredBacking}
    />
  );
}

function Playback({
  child,
  songId,
  expectedVersionId,
  autoPlay,
  autoScored,
  onRefresh,
}: {
  child: ChildProfileDTO;
  songId: string;
  expectedVersionId?: string;
  autoPlay: boolean;
  autoScored: boolean;
  onRefresh: (version?: string) => void;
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
            onRefresh(state.conflict ? undefined : expectedVersionId)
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
      onReload={() => onRefresh(source.version_id)}
    />
  );
}

function PlaybackModes({
  source,
  child,
  autoPlay,
  autoScored,
  onReload,
}: Parameters<typeof ChildKaraokeSession>[0]) {
  const [selection, setSelection] = useState<
    "initial" | "backing" | "guide" | "scored"
  >("initial");
  const guide = selection === "guide" && !!source.guide_url;
  const active: KaraokePlayback =
    guide && source.guide_url
      ? {
          ...source,
          audio_role: "VOCAL_GUIDE",
          audio_url: source.guide_url,
          duration_ms: source.guide_duration_ms ?? source.duration_ms,
        }
      : source;
  // Đổi nguồn sẽ unmount phiên cũ để dừng audio, microphone và vòng tô lời cùng lúc.
  return (
    <>
      {source.audio_role && (
        <div
          className="flex flex-wrap items-center gap-3"
          aria-label="Chế độ hát"
        >
          {source.guide_url ? (
            <>
              <Button
                variant="outline"
                aria-pressed={!guide}
                onClick={() => setSelection("backing")}
              >
                Bé tự hát
              </Button>
              <Button
                variant="outline"
                aria-pressed={guide}
                onClick={() => setSelection("guide")}
              >
                Nghe hát mẫu
              </Button>
            </>
          ) : (
            <p className="font-bold">
              {source.audio_role === "VOCAL_GUIDE"
                ? "Nghe hát mẫu"
                : "Bé tự hát"}
            </p>
          )}
        </div>
      )}
      <ChildKaraokeSession
        key={`${active.version_id}:${active.audio_url}`}
        source={active}
        child={child}
        autoPlay={selection === "initial" && autoPlay}
        autoScored={
          selection === "scored" ||
          (selection === "initial" && !source.audio_role && autoScored)
        }
        onReload={onReload}
        onUseScoredBacking={
          guide && source.audio_role === "INSTRUMENTAL"
            ? () => setSelection("scored")
            : undefined
        }
      />
    </>
  );
}
