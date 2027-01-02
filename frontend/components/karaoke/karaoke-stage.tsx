"use client";

import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  Drum,
  Headphones,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Music2,
  Pause,
  Play,
  Repeat2,
  RotateCcw,
  Sparkles,
  Star,
  Volume2,
} from "lucide-react";
import { Button, ButtonLink } from "@/components/common/button";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { KaraokeScoreCard } from "@/components/karaoke/karaoke-score-card";
import { PitchHighwayCanvas } from "@/components/karaoke/pitch-highway-canvas";
import { StatusMessage } from "@/components/common/status-message";
import { SyllableLyrics } from "@/components/karaoke/syllable-lyrics";
import { useEntertainmentPreferences } from "@/hooks/use-entertainment-preferences";
import { useTranslations } from "@/hooks/use-i18n";
import { useKaraokeScoring } from "@/hooks/use-karaoke-scoring";
import type { KaraokePlayerController } from "@/hooks/use-karaoke-player";
import { isServiceError } from "@/lib/api/service-error";
import { translateRuntime } from "@/lib/i18n/runtime";
import {
  activeLyricIndex,
  formatKaraokeTime,
} from "@/lib/karaoke/lyrics-timeline";
import {
  DEFAULT_MIC_LATENCY_MS,
  MIC_LATENCY_MAX_MS,
  MIC_LATENCY_MIN_MS,
} from "@/lib/karaoke/musical-dsp";
import {
  evaluateMusicalPerformance,
  type KaraokePracticeMode,
  type MusicalEvaluationResult,
  type MusicalProfileData,
  type MusicalSegmentReport,
} from "@/lib/karaoke/musical-scoring";
import {
  buildSegmentSelection,
  mergeBestFullSongScore,
  PRACTICE_MODES,
  resolveMusicalProfile,
  RhythmTapTracker,
  SEGMENT_PRACTICE_DEFAULT_RATE,
  type RhythmTapFeedback,
} from "@/lib/karaoke/musical-practice";
import { resolveTargetNotes } from "@/lib/karaoke/pro-karaoke-scoring";
import {
  createReferenceMelodySynth,
  type ReferenceMelodySynth,
} from "@/lib/karaoke/reference-melody-synth";
import type { KaraokeLine, KaraokePreview } from "@/types/karaoke";
import { createCountdownSound } from "@/lib/karaoke/countdown-sound";
import { createSpeechCaptureId as createPracticeAttemptId } from "@/lib/reading/speech-capture-id";
import styles from "./karaoke-stage.module.css";

const MIC_LATENCY_STORAGE_KEY = "viread.karaoke-mic-latency.v1";

function readStoredMicLatencyMs(): number {
  if (typeof window === "undefined") return DEFAULT_MIC_LATENCY_MS;
  try {
    const raw = window.localStorage.getItem(MIC_LATENCY_STORAGE_KEY);
    if (!raw) return DEFAULT_MIC_LATENCY_MS;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_MIC_LATENCY_MS;
    return Math.max(
      MIC_LATENCY_MIN_MS,
      Math.min(MIC_LATENCY_MAX_MS, Math.round(parsed)),
    );
  } catch {
    return DEFAULT_MIC_LATENCY_MS;
  }
}

export interface KaraokePracticeHistorySummary {
  bestFullSongScore: number | null;
  bestFullSongStars: number;
  totalSessions: number;
}

export interface KaraokePracticeSaveMeta {
  attemptId: string;
  playbackRate: number;
  headphoneMode: boolean;
  segmentStartMs: number | null;
  segmentEndMs: number | null;
  matchedDifficultWords?: string[];
}

type PracticeAttempt = {
  evaluation: MusicalEvaluationResult;
  meta: KaraokePracticeSaveMeta;
};

type PracticeSaveStatus = {
  attempt: PracticeAttempt;
  status: "saving" | "saved" | "unsaved" | "retryable";
};

const LyricPickerList = memo(function LyricPickerList({
  lines,
  ready,
  practiceId,
  onSelectLine,
}: {
  lines: KaraokeLine[];
  ready: boolean;
  practiceId: string | null;
  onSelectLine: (line: KaraokeLine) => void;
}) {
  const t = useTranslations("entertainment");
  return (
    <div className="mt-3 grid max-h-72 gap-2 overflow-y-auto">
      {lines.map((line, i) => (
        <button
          type="button"
          key={line.id}
          disabled={!ready}
          aria-label={t("karaoke.stage.pickLineAria", {
            number: i + 1,
            text: line.text,
          })}
          aria-pressed={practiceId === line.id}
          className="min-h-14 rounded-control border border-border bg-white px-4 py-3 text-start break-words focus-visible:outline-3 focus-visible:outline-primary disabled:opacity-50"
          onClick={() => onSelectLine(line)}
        >
          <span className="me-2 font-bold text-primary">{i + 1}.</span>
          <span className="viread-learning-content" dir="ltr" lang="vi">
            {line.text}
          </span>
        </button>
      ))}
    </div>
  );
});

const MusicalSummaryPanel = memo(function MusicalSummaryPanel({
  evaluation,
  bestFullSongScore,
  onPracticeSegment,
  hideWeakestCallout = false,
}: {
  evaluation: MusicalEvaluationResult;
  bestFullSongScore: number | null;
  onPracticeSegment: (segment: MusicalSegmentReport) => void;
  hideWeakestCallout?: boolean;
}) {
  const t = useTranslations("entertainment");
  const isInsufficient = evaluation.scoringMode === "INSUFFICIENT_EVIDENCE";
  const formatSubScore = (value: number | null) =>
    value === null
      ? t("karaoke.stage.musicalSummary.unmeasured")
      : t("karaoke.stage.musicalSummary.points", { score: value });
  const statusBadge = (status: MusicalSegmentReport["status"]) => {
    if (status === "GREAT")
      return "border-green-400 bg-green-100 text-green-900";
    if (status === "GOOD")
      return "border-amber-400 bg-amber-100 text-amber-900";
    return "border-orange-400 bg-orange-100 text-orange-900";
  };
  const statusLabel = (status: MusicalSegmentReport["status"]) => {
    if (status === "GREAT")
      return t("karaoke.stage.musicalSummary.statusGreat");
    if (status === "GOOD") return t("karaoke.stage.musicalSummary.statusGood");
    return t("karaoke.stage.musicalSummary.statusPractice");
  };

  return (
    <section
      aria-label={t("karaoke.stage.musicalSummary.ariaLabel")}
      data-testid="karaoke-musical-summary"
      className="mx-auto grid w-full max-w-2xl gap-4 rounded-card border border-border bg-white p-5 text-start shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span
          data-testid="karaoke-scoring-mode-badge"
          className="rounded-full border border-primary/30 bg-sky px-3 py-1 text-xs font-extrabold text-primary"
        >
          {evaluation.scoringModeLabelVi}
        </span>
        {bestFullSongScore !== null && (
          <span className="rounded-full border border-amber-300 bg-amber-50 px-3 py-1 text-xs font-bold text-amber-900">
            {t("karaoke.stage.musicalSummary.bestFullSong", {
              score: bestFullSongScore,
            })}
          </span>
        )}
      </div>

      {!isInsufficient ? (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="rounded-control border border-border bg-sky/40 p-3 text-center">
              <span className="block text-xs font-bold text-muted">
                {t("karaoke.stage.musicalSummary.rhythmLabel")}
              </span>
              <span className="text-lg font-extrabold text-primary">
                {formatSubScore(evaluation.rhythmScore)}
              </span>
            </div>
            <div className="rounded-control border border-border bg-sky/40 p-3 text-center">
              <span className="block text-xs font-bold text-muted">
                {t("karaoke.stage.musicalSummary.pitchLabel")}
              </span>
              <span className="text-lg font-extrabold text-primary">
                {formatSubScore(evaluation.pitchScore)}
              </span>
            </div>
            <div className="rounded-control border border-border bg-sky/40 p-3 text-center">
              <span className="block text-xs font-bold text-muted">
                {t("karaoke.stage.musicalSummary.lyricsLabel")}
              </span>
              <span className="text-lg font-extrabold text-primary">
                {formatSubScore(evaluation.lyricsScore)}
              </span>
            </div>
            <div className="rounded-control border border-border bg-sky/40 p-3 text-center">
              <span className="block text-xs font-bold text-muted">
                {t("karaoke.stage.musicalSummary.fluencyLabel")}
              </span>
              <span className="text-lg font-extrabold text-primary">
                {formatSubScore(evaluation.fluencyScore)}
              </span>
            </div>
          </div>

          <p className="text-xs text-muted">
            {t("karaoke.stage.musicalSummary.pitchBasisPrefix")}{" "}
            <strong>{evaluation.pitchBasisLabelVi}</strong>
            {evaluation.vocalSteadinessScore != null && (
              <span>
                {" "}
                ·{" "}
                {t(
                  "karaoke.musicalScoring.pitchBasis.VOCAL_STEADINESS_AND_CONTOUR",
                )}{" "}
                {evaluation.vocalSteadinessScore}/100
              </span>
            )}
            {evaluation.speakerBleedSuspected
              ? ` · ${t("karaoke.stage.musicalSummary.speakerBleedNote")}`
              : ""}
          </p>
        </>
      ) : (
        <p className="text-sm font-semibold text-amber-900">
          {evaluation.practiceMode === "RHYTHM_TAP"
            ? evaluation.guidanceVi
            : t("karaoke.stage.musicalSummary.insufficientHint")}
        </p>
      )}

      {!hideWeakestCallout && evaluation.weakestSegment && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-control border border-orange-300 bg-orange-50 p-3">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-extrabold text-orange-900">
              {t("karaoke.stage.musicalSummary.weakestSegmentTitle", {
                number: evaluation.weakestSegment.lineIndex + 1,
              })}
            </p>
            <p
              className="viread-learning-content truncate text-sm font-bold text-slate-900"
              dir="ltr"
              lang="vi"
            >
              {evaluation.weakestSegment.text}
            </p>
            <p className="text-xs text-orange-900">
              {evaluation.weakestSegment.tipVi}
            </p>
          </div>
          <Button
            variant="secondary"
            fullWidth={false}
            onClick={() => onPracticeSegment(evaluation.weakestSegment!)}
          >
            {t("karaoke.stage.musicalSummary.retrySegmentSlow")}
          </Button>
        </div>
      )}

      {evaluation.segments.length > 0 && !isInsufficient && (
        <details className="rounded-control border border-border bg-slate-50/70 p-3">
          <summary className="flex min-h-11 cursor-pointer items-center text-sm font-bold text-primary">
            {t("karaoke.stage.musicalSummary.segmentReportSummary", {
              count: evaluation.segments.length,
            })}
          </summary>
          <ol className="mt-3 grid max-h-64 gap-2 overflow-y-auto">
            {evaluation.segments.map((seg) => (
              <li
                key={seg.lineId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border bg-white p-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-extrabold text-primary">
                      {t("karaoke.stage.musicalSummary.segmentLineHeader", {
                        number: seg.lineIndex + 1,
                        start: formatKaraokeTime(seg.startMs),
                        end: formatKaraokeTime(seg.endMs),
                      })}
                    </span>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-xs font-bold ${statusBadge(seg.status)}`}
                    >
                      {statusLabel(seg.status)}
                    </span>
                  </div>
                  <p
                    className="viread-learning-content text-sm font-semibold"
                    dir="ltr"
                    lang="vi"
                  >
                    {seg.text}
                  </p>
                  <p className="text-xs text-muted">{seg.tipVi}</p>
                </div>
                {seg.status === "PRACTICE" && (
                  <button
                    type="button"
                    className="min-h-11 rounded-control border border-primary bg-sky px-3 py-2 text-xs font-bold text-primary"
                    onClick={() => onPracticeSegment(seg)}
                  >
                    {t("karaoke.stage.musicalSummary.retrySegmentSlow")}
                  </button>
                )}
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
});

const KaraokeAutoplayEffects = memo(function KaraokeAutoplayEffects({
  autoPlay,
  autoPlayFlow,
  autoScored,
  scoringSupported,
  playerReady,
  playerError,
  onStartAutoScored,
  onStartAutoplay,
}: {
  autoPlay: boolean;
  autoPlayFlow: boolean;
  autoScored: boolean;
  scoringSupported: boolean;
  playerReady: boolean;
  playerError: string;
  onStartAutoScored: () => void;
  onStartAutoplay: (useScored: boolean) => void;
}) {
  const initialAutoScoredRef = useRef(false);
  const autoplayAttemptedRef = useRef(false);
  const handleAutoScored = useEffectEvent(onStartAutoScored);
  const handleAutoplay = useEffectEvent(onStartAutoplay);

  useEffect(() => {
    if (!autoScored || !scoringSupported || initialAutoScoredRef.current) {
      return;
    }
    initialAutoScoredRef.current = true;
    handleAutoScored();
  }, [autoScored, scoringSupported]);

  useEffect(() => {
    if (!autoPlay || !autoPlayFlow) return;
    if (!playerReady || playerError) return;
    if (autoplayAttemptedRef.current || (autoScored && !scoringSupported))
      return;
    autoplayAttemptedRef.current = true;
    handleAutoplay(autoScored);
  }, [
    autoPlay,
    autoPlayFlow,
    autoScored,
    playerReady,
    playerError,
    scoringSupported,
  ]);

  return null;
});

/**
 * Điều phối màn hình hát: chuẩn bị mic, đếm ngược, phát nhạc, tô lời và chấm điểm.
 * Đồng hồ audio là mốc chung cho lời, cao độ và các đoạn thu khi bé luyện từng câu.
 */
export function KaraokeStage({
  source,
  player,
  childAlias,
  label,
  focusWords = [],
  initialAutopilot = false,
  onReload,
  onLoadMusicalProfile,
  onLoadPracticeHistory,
  onSavePracticeSession,
  autoPlay = false,
  autoScored = false,
  onSwitchSingingTrack,
}: {
  source: Omit<KaraokePreview, "revision">;
  player: KaraokePlayerController;
  childAlias: string;
  label: string;
  focusWords?: readonly string[];
  initialAutopilot?: boolean;
  onReload?: (positionMs: number, autopilot: boolean) => void;
  onLoadMusicalProfile?: () => Promise<MusicalProfileData | null>;
  onLoadPracticeHistory?: () => Promise<KaraokePracticeHistorySummary | null>;
  onSavePracticeSession?: (
    evaluation: MusicalEvaluationResult,
    meta: KaraokePracticeSaveMeta,
  ) => Promise<{ persisted: boolean }>;
  autoPlay?: boolean;
  autoScored?: boolean;
  onSwitchSingingTrack?: (scored: boolean, autopilot: boolean) => void;
}) {
  // Stabilize lyric & song references even if parent wrapper clones `source` per frame.
  const lyrics = source.lyrics;
  const t = useTranslations("entertainment");
  const isMobile = useIsMobileViewport();
  const { reducedMotion, calmSound, autoPlayFlow } =
    useEntertainmentPreferences();
  const root = useRef<HTMLElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const countdownSound = useRef<ReturnType<typeof createCountdownSound> | null>(
    null,
  );
  const generation = useRef(0);
  const preparingMic = useRef<{
    phase: "input" | "backing";
    resume: boolean;
  } | null>(null);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [started, setStarted] = useState(false);
  const [autoplayDismissed, setAutoplayDismissed] = useState(false);
  const [micBlockedOnAutoplay, setMicBlockedOnAutoplay] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [showAudioSettings, setShowAudioSettings] = useState(false);
  const [practiceId, setPracticeId] = useState<string | null>(null);
  const [listeningToWord, setListeningToWord] = useState(false);
  const [practiceMode, setPracticeMode] =
    useState<KaraokePracticeMode>("FULL_SONG");
  const [repeat, setRepeat] = useState(false);
  const [scoredMode, setScoredMode] = useState(
    Boolean(onSwitchSingingTrack && autoScored),
  );
  const [headphones, setHeadphones] = useState(false);
  const hasBackingTrack = source.audio_role === "INSTRUMENTAL";
  const [speakerBacking, setSpeakerBacking] = useState(
    scoredMode && hasBackingTrack,
  );
  const microphoneScoring = scoredMode && practiceMode !== "RHYTHM_TAP";
  const [melodyGuideEnabled, setMelodyGuideEnabled] = useState(false);
  const [warmupStepLabel, setWarmupStepLabel] = useState<string | null>(null);
  const [autopilotActive, setAutopilotActive] = useState(initialAutopilot);
  const [autopilotSlowCountdown, setAutopilotSlowCountdown] = useState<
    number | null
  >(null);
  const [autopilotKeyShiftApplied, setAutopilotKeyShiftApplied] = useState<
    number | null
  >(null);
  const melodySynthRef = useRef<ReferenceMelodySynth | null>(null);
  const autopilotAppliedRef = useRef(false);
  const autopilotHandledRunRef = useRef(false);
  const autopilotCoachTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const userToggledMelodyGuideRef = useRef(false);
  const [practiceReturn, setPracticeReturn] = useState({ ms: 0, ended: false });
  const [manualEnded, setManualEnded] = useState(false);
  const [remoteProfile, setRemoteProfile] = useState<MusicalProfileData | null>(
    null,
  );
  const [bestFullSongScore, setBestFullSongScore] = useState<number | null>(
    null,
  );
  const [rhythmTapFeedback, setRhythmTapFeedback] =
    useState<RhythmTapFeedback | null>(null);
  const [rhythmTapResult, setRhythmTapResult] =
    useState<MusicalEvaluationResult | null>(null);
  const [micLatencyMs, setMicLatencyMsState] = useState<number>(() =>
    readStoredMicLatencyMs(),
  );
  const setMicLatencyMs = useCallback((value: number) => {
    const clamped = Math.max(
      MIC_LATENCY_MIN_MS,
      Math.min(MIC_LATENCY_MAX_MS, Math.round(value)),
    );
    setMicLatencyMsState(clamped);
    try {
      window.localStorage.setItem(MIC_LATENCY_STORAGE_KEY, String(clamped));
    } catch {
      /* Ignore blocked storage. */
    }
  }, []);

  const profileLoadedRef = useRef(false);
  const lastSubmittedScoreRef = useRef<MusicalEvaluationResult | null>(null);
  const pendingAttemptIds = useRef(new Set<string>());
  const [practiceSave, setPracticeSave] = useState<PracticeSaveStatus | null>(
    null,
  );
  const lastPlaybackMs = useRef<number | null>(null);
  const playheadBarRef = useRef<HTMLDivElement | null>(null);

  const effectiveMelodyProfile =
    source.melody_profile ?? remoteProfile?.melodyProfile ?? null;

  const resolvedProfile = useMemo(() => {
    const base = resolveMusicalProfile(lyrics, remoteProfile);
    if (
      effectiveMelodyProfile &&
      !base.hasPitchContour &&
      effectiveMelodyProfile.pitch_contour?.length
    ) {
      return {
        ...base,
        bpm: effectiveMelodyProfile.bpm ?? base.bpm,
        hasPitchContour: true,
        sourceMethod: "AUDIO_DSP" as const,
        pitchContour: effectiveMelodyProfile.pitch_contour.map((pt) => ({
          timeMs: pt.time_ms,
          hz: pt.hz,
          midi: pt.midi,
        })),
        melodyProfile: effectiveMelodyProfile,
      };
    }
    return {
      ...base,
      melodyProfile: effectiveMelodyProfile,
    };
  }, [lyrics, remoteProfile, effectiveMelodyProfile]);

  const targetNotes = useMemo(
    () => resolveTargetNotes(effectiveMelodyProfile, resolvedProfile, lyrics),
    [effectiveMelodyProfile, resolvedProfile, lyrics],
  );
  const phraseStartsMs = useMemo(
    () =>
      lyrics.lines
        .map((line) => line.start_ms)
        .filter((t): t is number => t !== null && Number.isFinite(t)),
    [lyrics.lines],
  );
  const tapTrackerRef = useRef<RhythmTapTracker>(
    new RhythmTapTracker(resolvedProfile.beatGridMs),
  );
  useEffect(() => {
    tapTrackerRef.current = new RhythmTapTracker(resolvedProfile.beatGridMs);
  }, [resolvedProfile]);

  const lines = lyrics.lines;
  const practiceLine = useMemo(
    () => lines.find((line) => line.id === practiceId) ?? null,
    [lines, practiceId],
  );
  const segmentRange = useMemo(
    () =>
      practiceLine &&
      practiceLine.start_ms !== null &&
      practiceLine.end_ms !== null
        ? { startMs: practiceLine.start_ms, endMs: practiceLine.end_ms }
        : null,
    [practiceLine],
  );

  const scoring = useKaraokeScoring(lyrics, player.getCurrentMs, {
    headphoneMode: headphones,
    practiceMode,
    musicalProfile: resolvedProfile,
    melodyProfile: effectiveMelodyProfile,
    keyShift: player.keyShift,
    playbackRate: player.rate,
    micLatencyMs,
    segmentRange,
  });
  const {
    resume: resumeMic,
    pause: pauseMic,
    finish: finishMic,
    seekBoundary,
    observePlayback,
  } = scoring;

  // Ref-driven 60fps progress bar update with zero React re-renders.
  const { subscribeClock } = player;
  useEffect(() => {
    if (!subscribeClock) return;
    return subscribeClock((ms) => {
      const bar = playheadBarRef.current;
      if (!bar || source.duration_ms <= 0) return;
      const pct = Math.max(0, Math.min(100, (ms / source.duration_ms) * 100));
      bar.style.width = `${pct}%`;
    });
  }, [subscribeClock, source.duration_ms]);

  // Lazily fetch musical profile & practice history only when entering scored/rhythm-tap modes.
  // Chỉ tải dữ liệu giai điệu và thành tích khi cần. Nếu một phần tải lỗi, bé vẫn có thể
  // hát với những dữ liệu đã có.
  const ensureMusicalMetadataLoaded = useCallback(() => {
    if (profileLoadedRef.current) return;
    profileLoadedRef.current = true;
    if (onLoadMusicalProfile) {
      void onLoadMusicalProfile()
        .then((prof) => {
          if (prof) setRemoteProfile(prof);
        })
        .catch(() => {});
    }
    if (onLoadPracticeHistory) {
      void onLoadPracticeHistory()
        .then((hist) => {
          if (hist && hist.bestFullSongScore !== null) {
            setBestFullSongScore((prev) =>
              prev === null
                ? hist.bestFullSongScore
                : Math.max(prev, hist.bestFullSongScore!),
            );
          }
        })
        .catch(() => {});
    }
  }, [onLoadMusicalProfile, onLoadPracticeHistory]);

  const cancelAutopilotCoach = useCallback(() => {
    if (autopilotCoachTimerRef.current !== null) {
      clearTimeout(autopilotCoachTimerRef.current);
      autopilotCoachTimerRef.current = null;
    }
    setAutopilotSlowCountdown(null);
  }, []);

  // Auto-configure scored mode + reference melody guide when Hands-Free Autopilot is active.
  useEffect(() => {
    if (!autopilotActive) return;
    let cancelled = false;
    if (!autopilotAppliedRef.current) {
      autopilotAppliedRef.current = true;
      ensureMusicalMetadataLoaded();
      queueMicrotask(() => {
        if (cancelled) return;
        if (scoring.supported) {
          setScoredMode(true);
          setSpeakerBacking(hasBackingTrack);
        }
      });
    }
    if (targetNotes.length > 0 && !userToggledMelodyGuideRef.current) {
      queueMicrotask(() => {
        if (!cancelled && !userToggledMelodyGuideRef.current) {
          setMelodyGuideEnabled(true);
        }
      });
    }
    return () => {
      cancelled = true;
    };
  }, [
    autopilotActive,
    ensureMusicalMetadataLoaded,
    hasBackingTrack,
    scoring.supported,
    targetNotes.length,
  ]);

  // Sync Web Audio reference melody synth ("Âm quãng mẫu") with live playback clock.
  useEffect(() => {
    if (
      !melodyGuideEnabled ||
      !calmSound ||
      !player.playing ||
      countdown !== null
    ) {
      melodySynthRef.current?.stop();
      return;
    }
    if (!melodySynthRef.current) {
      melodySynthRef.current = createReferenceMelodySynth();
    }
    const synth = melodySynthRef.current;
    synth.syncPlayback({
      currentMs: player.getCurrentMs(),
      targetNotes,
      keyShift: player.keyShift,
      micListening: scoring.listening,
      headphoneMode: headphones,
      enabled: true,
    });
    if (subscribeClock) {
      return subscribeClock((ms) => {
        synth.syncPlayback({
          currentMs: ms,
          targetNotes,
          keyShift: player.keyShift,
          micListening: scoring.listening,
          headphoneMode: headphones,
          enabled: true,
        });
      });
    }
    return undefined;
  }, [
    calmSound,
    countdown,
    headphones,
    melodyGuideEnabled,
    player,
    player.keyShift,
    player.playing,
    scoring.listening,
    subscribeClock,
    targetNotes,
  ]);

  const focusLines = useMemo(() => {
    const normalize = (text: string) =>
      text
        .normalize("NFC")
        .toLocaleLowerCase("vi")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
    const indexed = lines.map((line) => ({
      line,
      text: " " + normalize(line.text) + " ",
    }));
    const seen = new Set<string>();
    const matches: { word: string; line: KaraokeLine }[] = [];
    for (const value of focusWords) {
      const word = value.trim().normalize("NFC");
      const normalized = normalize(word);
      if (!normalized || seen.has(normalized)) continue;
      const hit = indexed.find((candidate) =>
        candidate.text.includes(" " + normalized + " "),
      );
      if (!hit) continue;
      seen.add(normalized);
      matches.push({ word, line: hit.line });
    }
    return matches;
  }, [focusWords, lines]);
  const songMatchedFocusWords = useMemo(
    () => focusLines.map((match) => match.word),
    [focusLines],
  );
  const canListenToFocus =
    !scoredMode &&
    !hasBackingTrack &&
    practiceMode !== "RHYTHM_TAP" &&
    !scoring.listening &&
    !source.guide_unavailable &&
    scoring.status !== "finishing" &&
    source.audio_role === "VOCAL_GUIDE";
  const hasFocusTiming = (line: KaraokeLine) =>
    line.start_ms !== null &&
    line.end_ms !== null &&
    line.start_ms >= 0 &&
    line.end_ms > line.start_ms &&
    line.end_ms <= source.duration_ms;

  const wordPreview = Boolean(
    listeningToWord &&
    practiceLine &&
    canListenToFocus &&
    practiceMode === "LINE_PRACTICE",
  );
  const activeIndex = activeLyricIndex(lines, player.currentMs);
  const activeLine = lines[activeIndex];
  // At the end marker, keep the practiced words readable without animating a new line.
  const finishedPhrase =
    practiceLine &&
    !player.playing &&
    player.currentMs >= (practiceLine.end_ms ?? Infinity)
      ? practiceLine
      : null;
  const next = lines.find(
    (line) => line.start_ms !== null && line.start_ms > player.currentMs,
  );
  const recentIndex = lines.findLastIndex(
    (line) => line.start_ms !== null && line.start_ms <= player.currentMs,
  );
  const targetLine =
    practiceLine ?? activeLine ?? lines[Math.max(0, recentIndex)];
  const ended =
    countdown === null &&
    !practiceLine &&
    (manualEnded || (player.ended && !player.playing));
  const secondsToNext =
    next?.start_ms === null || next?.start_ms === undefined
      ? null
      : Math.ceil((next.start_ms - player.currentMs) / 1000);

  // Persist compact musical evaluation when a scored or Rhythm Tap session finishes.
  const completedMusicalEval =
    practiceMode === "RHYTHM_TAP"
      ? rhythmTapResult
      : scoring.status === "scored" || scoring.status === "insufficient"
        ? scoring.musicalScore
        : null;

  // Only credit focus words whose lyric tokens were actually recognized as "matched" by STT!
  // Từ cần ôn trên thẻ chỉ là gợi ý. Muốn đưa vào kết quả nhận diện, mọi tiếng của từ phải khớp
  // liền nhau trong cùng một câu hát.
  const sungMatchedFocusWords = useMemo(() => {
    if (!songMatchedFocusWords.length) return [];
    const lineScores =
      scoring.score?.lineScores ?? scoring.liveScore?.lineScores ?? [];
    if (!lineScores.length) return [];

    const normalizeTok = (raw: string) =>
      raw
        .normalize("NFC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]/gu, "");

    const matched: string[] = [];
    for (const phrase of songMatchedFocusWords) {
      const targetToks = phrase
        .normalize("NFC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .split(/\s+/)
        .filter((tok) => tok.length > 0);
      if (!targetToks.length) continue;

      let sungOk = false;
      for (const ls of lineScores) {
        if (ls.words.length < targetToks.length) continue;
        for (let i = 0; i <= ls.words.length - targetToks.length; i++) {
          let windowMatched = true;
          for (let k = 0; k < targetToks.length; k++) {
            const w = ls.words[i + k];
            if (
              w.state !== "matched" ||
              normalizeTok(w.text) !== targetToks[k]
            ) {
              windowMatched = false;
              break;
            }
          }
          if (windowMatched) {
            sungOk = true;
            break;
          }
        }
        if (sungOk) break;
      }
      if (sungOk) {
        matched.push(phrase);
      }
    }
    return matched;
  }, [
    scoring.liveScore?.lineScores,
    scoring.score?.lineScores,
    songMatchedFocusWords,
  ]);

  // Mỗi lượt hát có một mã riêng. Dùng lại cùng mã khi bé bấm lưu lần nữa, chặn yêu cầu
  // đang chạy trùng và chỉ hiển thị đã lưu khi máy chủ xác nhận.
  const savePractice = useCallback(
    async (attempt: PracticeAttempt) => {
      const { attemptId } = attempt.meta;
      if (!onSavePracticeSession || pendingAttemptIds.current.has(attemptId))
        return;
      pendingAttemptIds.current.add(attemptId);
      setPracticeSave({ attempt, status: "saving" });
      let status: PracticeSaveStatus["status"];
      try {
        const result = await onSavePracticeSession(
          attempt.evaluation,
          attempt.meta,
        );
        status = result.persisted ? "saved" : "retryable";
      } catch (error) {
        // Giữ kết quả tại chỗ, kể cả khi phiên bản bài hát không còn nhận lượt mới.
        status =
          isServiceError(error) && !error.retryable ? "unsaved" : "retryable";
      } finally {
        pendingAttemptIds.current.delete(attemptId);
      }
      // Kết quả của lượt trước có thể đến sau khi bé đã hát lại. Chỉ thay trạng thái lưu
      // nếu thẻ điểm còn hiển thị đúng lượt đó.
      setPracticeSave((current) =>
        current?.attempt === attempt ? { attempt, status } : current,
      );
    },
    [onSavePracticeSession],
  );

  useEffect(() => {
    if (
      !completedMusicalEval ||
      lastSubmittedScoreRef.current === completedMusicalEval
    )
      return;
    // Chốt một lần cho mỗi kết quả đã tính xong. Lưu cả tốc độ, phạm vi luyện và chế độ tai
    // nghe để lần gửi lại giữ nguyên dữ liệu ban đầu.
    // Chặn gửi hai lần khi React dựng lại cùng kết quả. Khi cần thử lưu lại, dùng nguyên lượt
    // đã tạo cùng mã và phạm vi luyện.
    lastSubmittedScoreRef.current = completedMusicalEval;
    setBestFullSongScore((prev) =>
      mergeBestFullSongScore(prev, completedMusicalEval),
    );
    if (onSavePracticeSession) {
      void savePractice({
        evaluation: completedMusicalEval,
        meta: {
          attemptId: createPracticeAttemptId(),
          playbackRate: player.rate,
          headphoneMode: headphones,
          segmentStartMs: segmentRange?.startMs ?? null,
          segmentEndMs: segmentRange?.endMs ?? null,
          matchedDifficultWords:
            completedMusicalEval.scoringMode !== "INSUFFICIENT_EVIDENCE" &&
            practiceMode !== "RHYTHM_TAP"
              ? sungMatchedFocusWords
              : [],
        },
      });
    }
  }, [
    completedMusicalEval,
    headphones,
    onSavePracticeSession,
    player.rate,
    practiceMode,
    savePractice,
    segmentRange?.endMs,
    segmentRange?.startMs,
    sungMatchedFocusWords,
  ]);

  // Finalize Rhythm Tap score automatically when playback reaches the end.
  useEffect(() => {
    if (practiceMode !== "RHYTHM_TAP" || !ended || rhythmTapResult !== null) {
      return;
    }
    const evaluated = evaluateMusicalPerformance({
      lyrics,
      referenceProfile: resolvedProfile,
      rhythmTapsMs: tapTrackerRef.current.getTaps(),
      practiceMode: "RHYTHM_TAP",
      headphoneMode: headphones,
    });
    setRhythmTapResult(evaluated);
  }, [
    ended,
    headphones,
    lyrics,
    practiceMode,
    resolvedProfile,
    rhythmTapResult,
  ]);

  useEffect(
    () => () => {
      generation.current++;
      if (timer.current !== null) clearTimeout(timer.current);
      if (autopilotCoachTimerRef.current !== null) {
        clearTimeout(autopilotCoachTimerRef.current);
      }
      countdownSound.current?.stop();
      melodySynthRef.current?.dispose();
      melodySynthRef.current = null;
    },
    [],
  );
  useEffect(() => {
    function changed() {
      setExpanded(document.fullscreenElement === root.current);
      if (!document.fullscreenElement) expandButton.current?.focus();
    }
    document.addEventListener("fullscreenchange", changed);
    return () => document.removeEventListener("fullscreenchange", changed);
  }, []);
  /** Hủy lượt chuẩn bị và tăng mã phiên để callback xin mic hoặc đếm ngược cũ không tự phát nhạc. */
  function cancelPreparation() {
    generation.current++;
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    countdownSound.current?.stop();
    countdownSound.current = null;
    setCountdown(null);
    const pending = preparingMic.current;
    if (pending) {
      if (pending.phase === "backing") player.pause();
      preparingMic.current = null;
      if (pending.resume) pauseMic(true);
      else if (practiceId) scoring.endPractice();
      else scoring.reset();
    }
  }
  const suspendStage = useEffectEvent(() => {
    if (practiceId && preparingMic.current && !preparingMic.current.resume)
      leavePractice();
    else cancelPreparation();
    cancelAutopilotCoach();
    setAutoplayDismissed(true);
    setMicBlockedOnAutoplay(false);
    melodySynthRef.current?.stop();
  });

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") suspendStage();
    };
    const onAndroidBackground = () => suspendStage();
    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("viread:android-background", onAndroidBackground);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener(
        "viread:android-background",
        onAndroidBackground,
      );
    };
  }, []);

  // Wait for a new gesture after a real stall. A fresh play can also emit
  // waiting before the first playing event, which keeps its muted standby.
  const holdAfterStall = useEffectEvent(() => {
    generation.current++;
    preparingMic.current = null;
    player.pause();
    pauseMic(true);
    setAutoplayDismissed(true);
    cancelAutopilotCoach();
    melodySynthRef.current?.stop();
  });
  const { onPlaybackStall } = player;
  useEffect(() => {
    if (!microphoneScoring) return;
    return onPlaybackStall(() => holdAfterStall());
  }, [microphoneScoring, onPlaybackStall]);

  function playWhenInputReady(
    play: () => void,
    requestMic: boolean,
    resume: boolean,
    onMicDenied?: () => void,
  ) {
    const ticket = generation.current;
    const live = requestMic ? scoring.startLiveInput() : undefined;
    const begin = (ready: boolean) => {
      if (ticket !== generation.current) return;
      preparingMic.current =
        ready && live ? { phase: "backing", resume } : null;
      if (!ready) {
        countdownSound.current?.stop();
        onMicDenied?.();
        return;
      }
      setStarted(true);
      play();
    };
    if (live) {
      preparingMic.current = { phase: "input", resume };
      void live.then(begin);
    } else begin(true);
  }

  function reloadSource() {
    cancelPreparation();
    player.pause();
    onReload?.(player.getCurrentMs(), autopilotActive);
  }

  /**
   * Xin quyền mic từ thao tác người dùng trước khi đếm 3–2–1.
   * Chỉ phát nhạc khi mic sẵn sàng và lượt chuẩn bị vẫn còn hiệu lực.
   */
  function prepare(
    start: number,
    end?: number,
    loop = false,
    requestMic = false,
    practiceLineId?: string,
    onMicDenied?: () => void,
  ) {
    cancelPreparation();
    player.pause();
    player.seek(start);
    // Mỗi lần chuẩn bị có một mã. Khi đổi bài, dừng hoặc bắt đầu lại, bỏ nhịp đếm và phản
    // hồi cấp mic còn sót từ lần trước.
    const ticket = generation.current;
    countdownSound.current = createCountdownSound();
    function tick(value: number) {
      if (ticket !== generation.current) return;
      if (calmSound) countdownSound.current?.play(value);
      if (value === 0) {
        timer.current = null;
        setCountdown(null);
        playWhenInputReady(
          () => void player.play(start, end, loop),
          requestMic,
          false,
          onMicDenied,
        );
      } else {
        setCountdown(value);
        timer.current = setTimeout(() => tick(value - 1), 1000);
      }
    }
    if (requestMic) {
      // Xin quyền mic từ thao tác bắt đầu/hát lại, trước khi đếm ngược.
      preparingMic.current = { phase: "input", resume: false };
      void scoring.arm(practiceLineId).then((granted) => {
        if (ticket !== generation.current) return;
        if (granted) tick(3);
        else {
          preparingMic.current = null;
          countdownSound.current?.stop();
          onMicDenied?.();
        }
      });
    } else tick(3);
  }

  const autoplayEnabled = autoPlay && autoPlayFlow;
  let isAutoplayBlocked = false;
  if (
    autoplayEnabled &&
    !autoplayDismissed &&
    !player.playing &&
    !player.ended &&
    player.currentMs === 0
  ) {
    if (micBlockedOnAutoplay && !scoring.error) {
      isAutoplayBlocked = true;
    } else {
      if (player.error) {
        isAutoplayBlocked =
          player.error ===
          translateRuntime(
            "entertainment.karaokeRuntime.audioBrowserPlayBlocked",
          );
      }
      if (!isAutoplayBlocked && scoring.error) {
        isAutoplayBlocked =
          scoring.error ===
          translateRuntime("entertainment.karaokeRuntime.micDenied");
      }
    }
  }

  // Nếu trình duyệt yêu cầu thao tác của người dùng, lần chạm tiếp theo chỉ mở phần bị
  // chặn. Chế độ hát theo không cần khởi tạo mic.
  function handleAutoplayTapUnlock() {
    setMicBlockedOnAutoplay(false);
    const useScored = scoredMode && practiceMode !== "RHYTHM_TAP";
    if (
      useScored &&
      !["armed", "paused", "listening"].includes(scoring.status)
    ) {
      setAutoplayDismissed(true);
      prepare(0, undefined, false, true);
      return;
    }
    setStarted(true);
    void player.play(0, undefined, false);
  }
  /** Xóa kết quả của lượt trước, đặt lại đoạn luyện và bắt đầu một lượt hát mới từ đầu bài. */
  function restartSong() {
    setAutoplayDismissed(true);
    cancelAutopilotCoach();
    autopilotHandledRunRef.current = false;
    setAutopilotKeyShiftApplied(null);
    scoring.reset();
    tapTrackerRef.current.reset();
    setRhythmTapFeedback(null);
    setRhythmTapResult(null);
    setManualEnded(false);
    setPracticeId(null);
    setRepeat(false);
    setStarted(false);
    const useMic = scoredMode && practiceMode !== "RHYTHM_TAP";
    prepare(0, undefined, false, useMic);
  }
  /** Dừng phát và chốt lượt hát; chế độ gõ nhịp dùng dữ liệu tap, chế độ hát chờ mic trả kết quả cuối. */
  function finishAndScoreSong() {
    cancelAutopilotCoach();
    cancelPreparation();
    player.pause();
    setManualEnded(true);
    if (practiceMode === "RHYTHM_TAP") {
      setRhythmTapResult(
        evaluateMusicalPerformance({
          lyrics,
          referenceProfile: resolvedProfile,
          rhythmTapsMs: tapTrackerRef.current.getTaps(),
          practiceMode: "RHYTHM_TAP",
          headphoneMode: headphones,
        }),
      );
      return;
    }
    finishMic();
  }

  // A blocked play or expired mic wait must cancel both sides of this start.
  // A late "playing" event must never resume scoring after cancellation.
  const settleBackingStart = useEffectEvent(() => {
    const pending = preparingMic.current;
    if (pending?.phase !== "backing") return;
    if (
      player.error ||
      scoring.status === "unavailable" ||
      (pending.resume && scoring.status === "paused")
    ) {
      preparingMic.current = null;
      player.pause();
      if (scoring.status === "arming") {
        if (pending.resume) pauseMic(true);
        else if (practiceId) scoring.endPractice();
        else scoring.reset();
      }
    } else if (
      player.playing &&
      !player.waiting &&
      scoring.status === "listening"
    ) {
      preparingMic.current = null;
    }
  });
  useEffect(() => {
    settleBackingStart();
  }, [player.error, player.playing, player.waiting, scoring.status]);

  // Trạng thái audio thực tế, gồm lúc buffer, quyết định thời gian mic được thu/chấm.
  useEffect(() => {
    if (!scoredMode || practiceMode === "RHYTHM_TAP") return;
    if (
      ((player.ended || manualEnded) && !practiceId) ||
      (practiceId && (player.segmentFinished || player.ended))
    )
      finishMic();
    else if (player.playing && !player.waiting && !player.error) resumeMic();
    else pauseMic();
  }, [
    scoredMode,
    practiceMode,
    practiceId,
    manualEnded,
    player.ended,
    player.segmentFinished,
    player.playing,
    player.waiting,
    player.error,
    finishMic,
    resumeMic,
    pauseMic,
  ]);
  useEffect(() => {
    if (
      !scoredMode ||
      practiceMode === "RHYTHM_TAP" ||
      !player.playing ||
      player.waiting ||
      Boolean(player.error) ||
      countdown !== null ||
      !["listening", "armed"].includes(scoring.status)
    ) {
      lastPlaybackMs.current = null;
      return;
    }
    const current = player.currentMs;
    const previous = lastPlaybackMs.current;
    lastPlaybackMs.current = current;
    if (previous !== null && current > previous && current - previous <= 650) {
      observePlayback(previous, current);
    }
  }, [
    scoredMode,
    practiceMode,
    player.playing,
    player.waiting,
    player.error,
    player.currentMs,
    countdown,
    scoring.status,
    observePlayback,
  ]);
  const previousPass = useRef(player.loopPass);
  useEffect(() => {
    if (previousPass.current !== player.loopPass && practiceId)
      seekBoundary(true);
    previousPass.current = player.loopPass;
  }, [practiceId, player.loopPass, seekBoundary]);
  const { setMuted } = player;
  // Khi chấm bằng mic, chỉ phát nguồn đã xác định là nhạc nền. Đồng hồ vẫn chạy để tô lời.
  const muteTrack =
    microphoneScoring && (!hasBackingTrack || !(headphones || speakerBacking));
  useLayoutEffect(() => {
    setMuted(muteTrack);
  }, [muteTrack, setMuted]);

  useEffect(() => {
    // Khi thiết bị âm thanh thay đổi, tai nghe có thể đã bị rút. Tắt tiếng trước để nhạc từ
    // loa không bị thu thành giọng của bé.
    if (!microphoneScoring || !headphones) return;
    const devices = navigator.mediaDevices;
    function recheckOutput() {
      setMuted(true);
      setHeadphones(false);
      setSpeakerBacking(false);
    }
    devices?.addEventListener?.("devicechange", recheckOutput);
    return () => devices?.removeEventListener?.("devicechange", recheckOutput);
  }, [microphoneScoring, headphones, setMuted]);

  function selectMode(scored: boolean, autopilot = autopilotActive) {
    if (scored === scoredMode) return;
    if (onSwitchSingingTrack) {
      cancelPreparation();
      cancelAutopilotCoach();
      player.pause();
      scoring.reset();
      onSwitchSingingTrack(scored, scored && autopilot);
      return;
    }
    setAutoplayDismissed(true);
    cancelAutopilotCoach();
    autopilotHandledRunRef.current = false;
    setAutopilotKeyShiftApplied(null);
    cancelPreparation();
    player.pause();
    scoring.reset();
    setManualEnded(false);
    setStarted(false);
    setHeadphones(false);
    setSpeakerBacking(scored && hasBackingTrack);
    setRhythmTapResult(null);
    if (scored) {
      ensureMusicalMetadataLoaded();
      if (practiceMode === "RHYTHM_TAP") setPracticeMode("FULL_SONG");
    }
    setScoredMode(scored);
  }

  function selectPracticeMode(nextMode: KaraokePracticeMode) {
    if (nextMode === practiceMode) return;
    setAutoplayDismissed(true);
    cancelAutopilotCoach();
    cancelPreparation();
    player.pause();
    setManualEnded(false);
    setRhythmTapResult(null);
    setRhythmTapFeedback(null);
    tapTrackerRef.current.reset();
    ensureMusicalMetadataLoaded();

    if (nextMode === "RHYTHM_TAP") {
      scoring.reset();
      setPracticeId(null);
      setRepeat(false);
      setPracticeMode("RHYTHM_TAP");
      return;
    }

    setPracticeMode(nextMode);
    if (nextMode === "FULL_SONG") {
      if (practiceId) {
        scoring.endPractice();
        setPracticeId(null);
      }
      setRepeat(false);
      player.setRate(1);
    } else if (nextMode === "SEGMENT" && targetLine) {
      const idx = Math.max(0, lines.indexOf(targetLine));
      const selection = buildSegmentSelection({
        lineIndex: idx,
        lineId: targetLine.id,
        startMs: targetLine.start_ms ?? 0,
        endMs: targetLine.end_ms ?? source.duration_ms,
        text: targetLine.text,
      });
      player.setRate(selection.playbackRate);
      setRepeat(selection.loop);
      setPracticeId(targetLine.id);
    }
  }

  function handleRhythmTap() {
    if (!player.playing) return;
    const feedback = tapTrackerRef.current.recordTap(player.getCurrentMs());
    if (feedback) setRhythmTapFeedback(feedback);
  }

  function togglePlay() {
    if (countdown !== null || scoring.status === "arming") {
      setAutoplayDismissed(true);
      const wasResuming = preparingMic.current?.resume;
      cancelPreparation();
      if (practiceId && scoredMode && !wasResuming) leavePractice();
      return;
    }
    if (isAutoplayBlocked) {
      handleAutoplayTapUnlock();
      return;
    }
    if (player.playing) {
      setAutoplayDismissed(true);
      pauseMic();
      player.pause();
      return;
    }
    setAutoplayDismissed(true);
    if (ended) {
      restartSong();
      return;
    }
    const useMic = scoredMode && practiceMode !== "RHYTHM_TAP";
    if (
      !practiceLine &&
      (!started ||
        (useMic &&
          ["idle", "scored", "insufficient", "unavailable"].includes(
            scoring.status,
          )))
    ) {
      prepare(player.getCurrentMs(), undefined, false, useMic);
      return;
    }
    if (
      practiceLine &&
      useMic &&
      ["idle", "scored", "insufficient", "unavailable"].includes(scoring.status)
    ) {
      practice(practiceLine);
      return;
    }
    playWhenInputReady(
      () => {
        const start = practiceLine?.start_ms;
        const end = practiceLine?.end_ms;
        if (start == null || end == null) {
          void player.play();
          return;
        }
        const current = player.getCurrentMs();
        void player.play(
          current >= start && current < end ? current : start,
          end,
          repeat,
          start,
        );
      },
      useMic && scoring.status === "paused",
      true,
    );
  }

  const practice = useCallback(
    (
      line: KaraokeLine | undefined = targetLine,
      options?: {
        mode?: "SEGMENT" | "LINE_PRACTICE";
        listenOnly?: boolean;
        rate?: number;
        loop?: boolean;
      },
    ) => {
      if (
        !line ||
        line.start_ms === null ||
        line.end_ms === null ||
        scoring.status === "finishing"
      )
        return;
      if (
        options?.listenOnly &&
        (!canListenToFocus ||
          !player.ready ||
          line.start_ms < 0 ||
          line.end_ms <= line.start_ms ||
          line.end_ms > source.duration_ms)
      )
        return;
      cancelAutopilotCoach();
      if (!practiceId)
        setPracticeReturn({
          ms: ended ? source.duration_ms : player.getCurrentMs(),
          ended,
        });
      setManualEnded(false);
      pauseMic();
      const nextMode = options?.mode ?? "LINE_PRACTICE";
      const nextLoop = options?.loop ?? repeat;
      // Replaying a tap-only result must not arm the singing microphone.
      if (practiceMode === "RHYTHM_TAP") setScoredMode(false);
      if (options?.rate) player.setRate(options.rate);
      if (options?.loop !== undefined) setRepeat(options.loop);
      setPracticeMode(nextMode);
      setPracticeId(line.id);
      setListeningToWord(Boolean(options?.listenOnly));
      if (options?.listenOnly) {
        // A reading hint plays immediately in the tap gesture. It never
        // opens the microphone, starts scoring or contributes practice evidence.
        cancelPreparation();
        setAutoplayDismissed(true);
        setMicBlockedOnAutoplay(false);
        setStarted(true);
        player.pause();
        player.seek(line.start_ms);
        void player.play(line.start_ms, line.end_ms, false);
        return;
      }
      prepare(line.start_ms, line.end_ms, nextLoop, microphoneScoring, line.id);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      targetLine,
      canListenToFocus,
      scoring.status,
      practiceId,
      ended,
      source.duration_ms,
      player,
      pauseMic,
      repeat,
      practiceMode,
      microphoneScoring,
    ],
  );

  function practiceSegmentSlow(segment: MusicalSegmentReport) {
    cancelAutopilotCoach();
    const line = lines.find((item) => item.id === segment.lineId);
    if (!line) return;
    practice(line, {
      mode: "SEGMENT",
      rate: SEGMENT_PRACTICE_DEFAULT_RATE,
      loop: true,
    });
  }

  const autopilotRefs = useRef({
    player,
    practice,
    lines,
    musicalScore: scoring.musicalScore,
    proScore: scoring.proScore,
  });
  useEffect(() => {
    autopilotRefs.current = {
      player,
      practice,
      lines,
      musicalScore: scoring.musicalScore,
      proScore: scoring.proScore,
    };
  });

  // Hands-free post-song coaching: auto-apply comfortable key shift & count down 5s into 0.85x slow segment practice.
  // Uses `autopilotRefs` for `player`/`practice` so `setKeyShift` or audio re-renders never cancel the 5s countdown!
  useEffect(() => {
    if (!ended) {
      autopilotHandledRunRef.current = false;
      return;
    }
    if (
      !autopilotActive ||
      !scoredMode ||
      practiceMode !== "FULL_SONG" ||
      scoring.status !== "scored" ||
      autopilotHandledRunRef.current
    ) {
      return;
    }
    // Sau khi hát trọn bài, chế độ tự hướng dẫn chỉ xử lý mỗi kết quả một lần. Nếu có đoạn
    // cần luyện, báo trước rồi phát lặp chậm đúng đoạn đó.
    autopilotHandledRunRef.current = true;

    const {
      player: currentPlayer,
      musicalScore: currentMusicalScore,
      proScore: currentProScore,
    } = autopilotRefs.current;
    const suggestedShift = currentProScore?.suggestedKeyShift ?? 0;
    if (suggestedShift !== 0 && currentPlayer.keyShift === 0) {
      queueMicrotask(() => {
        autopilotRefs.current.player.setKeyShift(suggestedShift);
        setAutopilotKeyShiftApplied(suggestedShift);
      });
    }

    // Sau khi hát cả bài, chỉ tự đưa bé về câu ở mức PRACTICE. Đếm ngược năm giây để bé có thể
    // hủy trước khi luyện chậm và lặp.
    const weakest = currentMusicalScore?.weakestSegment ?? null;
    if (!weakest || weakest.status !== "PRACTICE") {
      return;
    }

    let cancelled = false;
    const stepCoach = (remaining: number) => {
      if (cancelled) return;
      if (remaining <= 0) {
        autopilotCoachTimerRef.current = null;
        setAutopilotSlowCountdown(null);
        const target = autopilotRefs.current.lines.find(
          (item) => item.id === weakest.lineId,
        );
        if (target) {
          autopilotRefs.current.practice(target, {
            mode: "SEGMENT",
            rate: SEGMENT_PRACTICE_DEFAULT_RATE,
            loop: true,
          });
        }
        return;
      }
      setAutopilotSlowCountdown(remaining);
      autopilotCoachTimerRef.current = setTimeout(
        () => stepCoach(remaining - 1),
        1000,
      );
    };
    queueMicrotask(() => stepCoach(5));

    return () => {
      cancelled = true;
      if (autopilotCoachTimerRef.current !== null) {
        clearTimeout(autopilotCoachTimerRef.current);
        autopilotCoachTimerRef.current = null;
      }
      queueMicrotask(() => {
        setAutopilotSlowCountdown(null);
      });
    };
  }, [autopilotActive, ended, practiceMode, scoredMode, scoring.status]);

  function leavePractice() {
    cancelAutopilotCoach();
    cancelPreparation();
    player.pause();
    scoring.endPractice();
    player.seek(practiceReturn.ms);
    setManualEnded(practiceReturn.ended);
    player.setRate(1);
    setPracticeId(null);
    setPracticeMode(rhythmTapResult ? "RHYTHM_TAP" : "FULL_SONG");
    setRepeat(false);
  }
  async function toggleExpanded() {
    if (document.fullscreenElement === root.current) {
      await document.exitFullscreen().catch(() => {});
      return;
    }
    if (expanded) {
      setExpanded(false);
      return;
    }
    if (root.current?.requestFullscreen) {
      try {
        await root.current.requestFullscreen();
        return;
      } catch {
        /* Inline enlarged view is available on unsupported devices. */
      }
    }
    if (!root.current) return;
    setExpanded(true);
    root.current.scrollIntoView?.({ block: "start" });
  }
  function keyboard(event: KeyboardEvent) {
    if (event.key === "Escape" && expanded && !document.fullscreenElement) {
      setExpanded(false);
      expandButton.current?.focus();
    }
    if (
      event.code !== "Space" ||
      event.repeat ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      (event.target instanceof HTMLElement &&
        event.target.closest(
          "input,select,textarea,button,a,summary,[contenteditable=true]",
        ))
    )
      return;
    event.preventDefault();
    if (practiceMode === "RHYTHM_TAP" && player.playing) {
      handleRhythmTap();
      return;
    }
    if (player.ready) togglePlay();
  }
  const status =
    countdown !== null || scoring.status === "arming"
      ? t("karaoke.stage.status.preparing")
      : microphoneScoring &&
          started &&
          scoring.status === "paused" &&
          !player.playing
        ? t("karaoke.stage.status.pressResume")
        : player.waiting
          ? t("karaoke.stage.status.loading")
          : autoplayEnabled &&
              !autoplayDismissed &&
              !player.ready &&
              !player.error
            ? t("karaoke.stage.autoplayPreparing")
            : (!started || isAutoplayBlocked) &&
                !practiceLine &&
                player.currentMs === 0
              ? t("karaoke.stage.status.pressStart")
              : activeLine
                ? player.playing
                  ? t("karaoke.stage.status.activePlaying")
                  : t("karaoke.stage.status.activeReady")
                : !player.playing
                  ? t("karaoke.stage.status.pressResume")
                  : next
                    ? secondsToNext !== null && secondsToNext <= 3
                      ? t("karaoke.stage.status.countdownNext", {
                          seconds: secondsToNext,
                        })
                      : t("karaoke.stage.status.interludeNext")
                    : t("karaoke.stage.status.outro");
  const finalScore =
    scoring.score ??
    (scoring.status === "insufficient" ? scoring.liveScore : null);
  const showMusicalPanel =
    ended &&
    !practiceLine &&
    ((practiceMode === "RHYTHM_TAP" && rhythmTapResult !== null) ||
      (scoredMode &&
        scoring.status === "scored" &&
        scoring.musicalScore !== null &&
        scoring.proScore === null));
  const panelEvaluation =
    practiceMode === "RHYTHM_TAP" ? rhythmTapResult : scoring.musicalScore;
  const weakestSegmentToPractice =
    ended && !practiceLine ? (panelEvaluation?.weakestSegment ?? null) : null;

  const liveWords = scoring.liveScore?.lineScores.flatMap((l) => l.words) ?? [];
  const liveMatched = liveWords.filter((w) => w.state === "matched").length;
  const liveWrong = liveWords.filter((w) => w.state === "different").length;
  const liveOmitted = liveWords.filter((w) => w.state === "omitted").length;
  const pendingWords = liveWords.filter(
    (w) =>
      w.state === "unknown" &&
      (w.phase === "processing" || scoring.previewWords.has(w.id)),
  ).length;
  const liveEvaluated = liveMatched + liveWrong + liveOmitted;
  const livePercent =
    liveEvaluated > 0 ? Math.round((100 * liveMatched) / liveEvaluated) : null;
  const progressPct =
    source.duration_ms > 0
      ? Math.max(
          0,
          Math.min(100, (player.currentMs / source.duration_ms) * 100),
        )
      : 0;

  return (
    <section
      ref={root}
      tabIndex={0}
      aria-label={label}
      data-reduced-motion={reducedMotion ? "true" : undefined}
      onKeyDown={keyboard}
      className={`${styles.stage} ${expanded ? styles.expanded : ""} grid gap-3.5 focus-visible:outline-3 focus-visible:outline-primary sm:gap-5`}
    >
      {(autoPlay || autoScored) && (
        <KaraokeAutoplayEffects
          autoPlay={autoPlay && !autoplayDismissed}
          autoPlayFlow={autoPlayFlow}
          autoScored={autoScored}
          scoringSupported={scoring.supported}
          playerReady={player.ready}
          playerError={player.error}
          onStartAutoScored={() => {
            ensureMusicalMetadataLoaded();
            setScoredMode(true);
            setSpeakerBacking(hasBackingTrack);
          }}
          onStartAutoplay={(useScored) => {
            if (useScored) {
              ensureMusicalMetadataLoaded();
              setScoredMode(true);
              setSpeakerBacking(hasBackingTrack);
            }
            prepare(0, undefined, false, useScored, undefined, () => {
              setMicBlockedOnAutoplay(true);
            });
          }}
        />
      )}
      {isMobile ? (
        <div className="flex items-start justify-between gap-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <div className="grid size-10 shrink-0 place-items-center rounded-full bg-sky text-primary">
              <Music2 aria-hidden className="size-5" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-bold text-primary">
                {t("karaoke.stage.eyebrow", { alias: childAlias })}
              </p>
              <h1
                className="viread-learning-content break-words text-xl leading-snug font-extrabold text-ink"
                dir="ltr"
                lang="vi"
              >
                {source.title}
              </h1>
            </div>
          </div>
          <button
            ref={expandButton}
            type="button"
            className="inline-flex min-h-11 shrink-0 items-center justify-center gap-1.5 rounded-control bg-sky px-3 py-2 text-xs font-bold text-primary focus-visible:outline-3 focus-visible:outline-primary"
            aria-pressed={expanded}
            onClick={() => void toggleExpanded()}
          >
            {expanded ? (
              <Minimize2 aria-hidden className="size-4" />
            ) : (
              <Maximize2 aria-hidden className="size-4" />
            )}
            <span className="max-sm:sr-only">
              {expanded
                ? t("karaoke.stage.collapse")
                : t("karaoke.stage.expand")}
            </span>
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="grid size-12 shrink-0 place-items-center rounded-full bg-sky text-primary">
              <Music2 aria-hidden className="size-6" />
            </div>
            <div className="min-w-0">
              <p className="text-label font-bold text-primary">
                {t("karaoke.stage.eyebrow", { alias: childAlias })}
              </p>
              <h1
                className="viread-learning-content break-words text-heading font-extrabold"
                dir="ltr"
                lang="vi"
              >
                {source.title}
              </h1>
            </div>
          </div>
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
            <button
              ref={expandButton}
              type="button"
              className="inline-flex min-h-14 w-full items-center justify-center gap-2 rounded-control bg-sky px-4 py-3 font-bold text-primary focus-visible:outline-3 focus-visible:outline-primary sm:w-auto"
              aria-pressed={expanded}
              onClick={() => void toggleExpanded()}
            >
              {expanded ? (
                <Minimize2 aria-hidden className="size-5" />
              ) : (
                <Maximize2 aria-hidden className="size-5" />
              )}
              {expanded
                ? t("karaoke.stage.collapse")
                : t("karaoke.stage.expand")}
            </button>
          </div>
        </div>
      )}

      <div
        role="group"
        aria-label={t("karaoke.stage.modeGroupAria")}
        className={isMobile ? "grid grid-cols-2 gap-2" : "flex flex-wrap gap-2"}
      >
        <Button
          fullWidth={false}
          size={isMobile ? "touch" : "compact"}
          variant={scoredMode ? "secondary" : "primary"}
          aria-pressed={!scoredMode}
          onClick={() => selectMode(false)}
        >
          <MicOff aria-hidden className={isMobile ? "size-4" : "size-5"} />
          {t(
            scoring.status !== "arming" &&
              !scoring.error &&
              (source.guide_url || source.audio_role === "VOCAL_GUIDE")
              ? "karaoke.stage.singAlongMode"
              : "karaoke.stage.freeMode",
          )}
        </Button>
        <Button
          fullWidth={false}
          size={isMobile ? "touch" : "compact"}
          variant={scoredMode ? "primary" : "secondary"}
          aria-pressed={scoredMode}
          disabled={!scoring.supported}
          onClick={() => selectMode(true)}
        >
          <Mic aria-hidden className={isMobile ? "size-4" : "size-5"} />
          {t("karaoke.stage.scoredMode")}
        </Button>
      </div>
      {songMatchedFocusWords.length > 0 && (
        <div
          data-testid="karaoke-focus-words-banner"
          className="flex flex-wrap items-center gap-2 rounded-control border border-amber-300 bg-amber-50/90 px-3.5 py-2 text-xs font-bold text-amber-950"
        >
          <span>
            {t(
              canListenToFocus &&
                focusLines.some(({ line }) => hasFocusTiming(line))
                ? "karaoke.stage.listenFocus"
                : "karaoke.stage.readingWords",
            )}
          </span>
          {focusLines.map(({ word, line }) =>
            canListenToFocus && hasFocusTiming(line) ? (
              <button
                key={word}
                type="button"
                lang="vi"
                dir="ltr"
                aria-label={t("karaoke.stage.listenFocusWord", { word })}
                disabled={!player.ready}
                onClick={() =>
                  practice(line, {
                    listenOnly: true,
                    rate: SEGMENT_PRACTICE_DEFAULT_RATE,
                    loop: false,
                  })
                }
                className="viread-learning-content inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-full border border-amber-500 bg-white px-3 text-base font-extrabold text-amber-950 hover:bg-amber-100 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:opacity-60"
              >
                <Volume2 aria-hidden className="size-4 shrink-0" />
                {word}
              </button>
            ) : (
              <span
                key={word}
                className="viread-learning-content rounded-full border border-amber-400 bg-white px-2.5 py-1 font-extrabold text-amber-900"
                lang="vi"
                dir="ltr"
              >
                {word}
              </span>
            ),
          )}
        </div>
      )}

      {!scoredMode && source.guide_unavailable && (
        <StatusMessage tone="warning">
          {t("karaoke.stage.guideUnavailable")}
          {onReload && (
            <Button
              variant="secondary"
              fullWidth={false}
              onClick={reloadSource}
            >
              {t("karaoke.stage.reloadAudioRetry")}
            </Button>
          )}
        </StatusMessage>
      )}
      {microphoneScoring && !hasBackingTrack && (
        <p role="status" className="text-sm text-muted">
          {t("karaoke.stage.scoringWithoutBacking")}
        </p>
      )}

      {scoring.preparingSpeech ? (
        <p role="status" className="text-sm font-semibold text-primary">
          {t("karaoke.stage.preparingLyrics")}
        </p>
      ) : !scoring.supported && practiceMode !== "RHYTHM_TAP" ? (
        <p className="text-sm text-muted">
          {t("karaoke.stage.unsupportedScoringWithRhythmHint")}
        </p>
      ) : scoring.error &&
        practiceMode !== "RHYTHM_TAP" &&
        !isAutoplayBlocked ? (
        <StatusMessage tone="warning">{scoring.error}</StatusMessage>
      ) : scoredMode &&
        practiceMode !== "RHYTHM_TAP" &&
        !started &&
        countdown === null &&
        !isAutoplayBlocked ? (
        <p role="status" className="text-sm text-muted">
          {scoring.status === "arming"
            ? t("karaoke.stage.micArmingStatus")
            : t("karaoke.stage.micReadyNoticeDsp")}
        </p>
      ) : null}

      {ended ? (
        <div className={`${styles.lyrics} rounded-card bg-white/80 px-4`}>
          {weakestSegmentToPractice && (
            <div
              data-testid="karaoke-weakest-segment-cta"
              className="mx-auto flex w-full max-w-2xl flex-wrap items-center justify-between gap-3 rounded-card border-2 border-orange-300 bg-orange-50 p-4 text-start shadow-xs"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <p className="text-xs font-extrabold text-orange-900">
                  {t("karaoke.stage.musicalSummary.weakestSegmentTitle", {
                    number: weakestSegmentToPractice.lineIndex + 1,
                  })}
                </p>
                <p
                  className="viread-learning-content truncate text-sm font-bold text-slate-900"
                  dir="ltr"
                  lang="vi"
                >
                  {weakestSegmentToPractice.text}
                </p>
                <p className="text-xs text-orange-900">
                  {weakestSegmentToPractice.tipVi}
                </p>
              </div>
              <Button
                data-testid="karaoke-practice-weakest-btn"
                className="min-h-14 sm:w-auto"
                onClick={() => practiceSegmentSlow(weakestSegmentToPractice)}
              >
                <RotateCcw aria-hidden className="size-5 shrink-0" />
                {t("karaoke.stage.musicalSummary.practiceWeakestNow")}
              </Button>
            </div>
          )}
          {finalScore ||
          (scoredMode &&
            practiceMode !== "RHYTHM_TAP" &&
            scoring.proScore !== null) ? (
            <KaraokeScoreCard
              score={finalScore}
              proScore={scoring.proScore}
              targetNotes={targetNotes}
              dspFrames={scoring.dspFrames}
              durationMs={source.duration_ms}
              replayAudioUrl={scoring.replayAudioUrl}
              onApplySuggestedKeyShift={(nextShift) => {
                player.setKeyShift(nextShift);
              }}
              onPractice={(id) =>
                practice(lines.find((line) => line.id === id))
              }
            />
          ) : !showMusicalPanel ? (
            <Star
              aria-hidden
              className="mx-auto size-16 fill-amber-100 text-amber-700"
            />
          ) : null}
          {showMusicalPanel && panelEvaluation && (
            <MusicalSummaryPanel
              evaluation={panelEvaluation}
              bestFullSongScore={bestFullSongScore}
              onPracticeSegment={practiceSegmentSlow}
              hideWeakestCallout
            />
          )}
          {autopilotKeyShiftApplied !== null && (
            <p
              role="status"
              data-testid="karaoke-autopilot-keyshift-note"
              className="mx-auto max-w-xl rounded-control border border-emerald-300 bg-emerald-50 px-3.5 py-2 text-xs font-bold text-emerald-950"
            >
              🤖 Đã tự động chỉnh tông (
              {autopilotKeyShiftApplied > 0
                ? `+${autopilotKeyShiftApplied}`
                : autopilotKeyShiftApplied}{" "}
              bán cung) vừa với tầm giọng của bé cho lượt hát tiếp theo!
            </p>
          )}
          {autopilotSlowCountdown !== null &&
            scoring.musicalScore?.weakestSegment && (
              <div
                role="status"
                data-testid="karaoke-autopilot-coach"
                className="mx-auto flex w-full max-w-xl flex-wrap items-center justify-between gap-3 rounded-control border border-emerald-400 bg-emerald-50 px-4 py-3 text-start shadow-xs"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-extrabold text-emerald-950">
                    🤖 Tự động dẫn dắt: Mở tập chậm câu khó (0.85x) sau{" "}
                    <span data-testid="karaoke-autopilot-countdown">
                      {autopilotSlowCountdown}
                    </span>
                    s…
                  </p>
                  <p
                    className="viread-learning-content truncate text-sm font-bold text-slate-900"
                    dir="ltr"
                    lang="vi"
                  >
                    {scoring.musicalScore.weakestSegment.text}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="compact"
                    className="sm:w-auto"
                    onClick={() =>
                      practiceSegmentSlow(scoring.musicalScore!.weakestSegment!)
                    }
                  >
                    Tập ngay
                  </Button>
                  <Button
                    size="compact"
                    variant="secondary"
                    className="sm:w-auto"
                    onClick={cancelAutopilotCoach}
                  >
                    Dừng tự động
                  </Button>
                </div>
              </div>
            )}
          <h2 className="text-heading font-extrabold">
            {t("karaoke.stage.finishedHeading", { alias: childAlias })}
          </h2>
          {!finalScore && !showMusicalPanel && !scoring.proScore && (
            <p role="status" className="text-muted">
              {scoring.status === "finishing"
                ? t("karaoke.stage.finishingLastLine")
                : t("karaoke.stage.thanksSinging")}
            </p>
          )}
          <div className="flex flex-wrap justify-center gap-2.5 px-2 sm:gap-3 sm:px-4">
            <Button
              className={styles.action}
              fullWidth={false}
              onClick={restartSong}
            >
              <RotateCcw aria-hidden className="size-5" />
              {t("karaoke.stage.singAgain")}
            </Button>
            {scoring.musicalScore?.weakestSegment && !showMusicalPanel && (
              <Button
                variant="secondary"
                className={`${styles.action} sm:w-auto`}
                onClick={() =>
                  practiceSegmentSlow(scoring.musicalScore!.weakestSegment!)
                }
              >
                <Repeat2 aria-hidden className="size-5" />
                {t("karaoke.stage.musicalSummary.retrySegmentSlow")}
              </Button>
            )}
            <ButtonLink
              variant="secondary"
              className={styles.action}
              fullWidth={false}
              href="/karaoke"
            >
              {t("karaoke.stage.chooseAnother")}
            </ButtonLink>
          </div>
        </div>
      ) : (
        <>
          <div
            className={`${styles.lyrics} rounded-card bg-white/80 px-4`}
            aria-label={t("karaoke.lyrics.regionAria")}
          >
            {isAutoplayBlocked ? (
              <div
                data-testid="karaoke-autoplay-blocked"
                className="mx-auto flex w-full max-w-md flex-col items-center justify-center gap-3 py-6 text-center"
              >
                <Button
                  data-testid="karaoke-autoplay-tap-btn"
                  className="min-h-16 w-full px-6 text-lg font-extrabold shadow-sm sm:w-auto sm:min-w-72"
                  onClick={handleAutoplayTapUnlock}
                >
                  <Play aria-hidden className="size-6 shrink-0" />
                  {t("karaoke.stage.autoplayTapToStart")}
                </Button>
                <p className="text-sm font-medium text-muted">
                  {t(
                    scoredMode
                      ? "karaoke.stage.autoplayTapHint"
                      : "karaoke.stage.autoplayAudioTapHint",
                  )}
                </p>
              </div>
            ) : (
              <>
                <p
                  role="status"
                  className={
                    countdown === null
                      ? "flex items-center justify-center gap-2 font-bold text-primary"
                      : styles.countIn
                  }
                  data-testid="karaoke-cue"
                >
                  {scoring.listening && (
                    <Mic
                      aria-label={t("karaoke.stage.listeningAria")}
                      className={
                        reducedMotion
                          ? "size-4 text-primary"
                          : "size-4 animate-pulse text-primary"
                      }
                    />
                  )}
                  {wordPreview && finishedPhrase
                    ? t("karaoke.stage.readThisLine")
                    : status}
                  {countdown !== null && (
                    <span
                      className={styles.countdown}
                      data-testid="karaoke-countdown"
                    >
                      {countdown}
                    </span>
                  )}
                </p>
                {countdown === null && (
                  <>
                    <p
                      className={styles.line}
                      data-testid="karaoke-active-line"
                    >
                      {finishedPhrase ? (
                        <span
                          className="viread-learning-content"
                          dir="ltr"
                          lang="vi"
                        >
                          {finishedPhrase.text}
                        </span>
                      ) : activeLine ? (
                        <SyllableLyrics
                          line={activeLine}
                          currentMs={player.currentMs}
                          highlightActive
                          reducedMotion={reducedMotion}
                          subscribeClock={player.subscribeClock}
                          evidence={
                            scoredMode
                              ? scoring.liveScore?.lineScores.find(
                                  (l) => l.lineId === activeLine.id,
                                )
                              : undefined
                          }
                          previewWords={
                            scoredMode ? scoring.previewWords : undefined
                          }
                        />
                      ) : next?.text ? (
                        <span
                          className="viread-learning-content"
                          dir="ltr"
                          lang="vi"
                        >
                          {next.text}
                        </span>
                      ) : (
                        t("karaoke.stage.listenMusicDefault")
                      )}
                    </p>

                    {practiceMode === "RHYTHM_TAP" && (
                      <div className="mx-auto grid max-w-md gap-2">
                        <Button
                          className="min-h-16 text-lg font-extrabold"
                          disabled={!player.playing}
                          onClick={handleRhythmTap}
                        >
                          <Drum aria-hidden className="size-6" />
                          {t("karaoke.stage.rhythmTapButton")}
                        </Button>
                        {rhythmTapFeedback && (
                          <p
                            role="status"
                            data-testid="karaoke-rhythm-tap-feedback"
                            className="text-sm font-bold text-primary"
                          >
                            {t("karaoke.stage.rhythmTapFeedback", {
                              feedback: rhythmTapFeedback.labelVi,
                              streak: rhythmTapFeedback.streak,
                            })}
                          </p>
                        )}
                      </div>
                    )}

                    {scoredMode && practiceMode !== "RHYTHM_TAP" && (
                      <div
                        data-testid="karaoke-live-feedback"
                        className="mx-auto flex flex-wrap items-center justify-center gap-2 text-xs font-bold sm:text-sm"
                      >
                        <span className="rounded-full border border-green-500 bg-green-100 px-3 py-1 text-green-900">
                          {t("karaoke.stage.liveMatched", {
                            count: liveMatched,
                          })}
                        </span>
                        <span className="rounded-full border border-red-500 bg-red-100 px-3 py-1 text-red-900">
                          {t("karaoke.stage.liveWrong", { count: liveWrong })}
                        </span>
                        <span className="rounded-full border border-orange-400 bg-orange-100 px-3 py-1 text-orange-900">
                          {t("karaoke.stage.liveOmitted", {
                            count: liveOmitted,
                          })}
                        </span>
                        {pendingWords > 0 && (
                          <span className="rounded-full border border-slate-300 bg-slate-50 px-3 py-1 text-slate-700">
                            {t("karaoke.stage.liveProcessing", {
                              count: pendingWords,
                            })}
                          </span>
                        )}
                        {livePercent !== null && (
                          <span className="rounded-full border border-primary bg-sky px-3 py-1 text-primary">
                            {t("karaoke.stage.livePercent", {
                              percent: livePercent,
                            })}
                          </span>
                        )}
                        {scoring.liveTelemetry?.voiced &&
                          scoring.liveTelemetry.frequencyHz && (
                            <span className="rounded-full border border-indigo-300 bg-indigo-50 px-3 py-1 text-indigo-900">
                              {t("karaoke.stage.livePitchHz", {
                                hz: Math.round(
                                  scoring.liveTelemetry.frequencyHz,
                                ),
                              })}
                            </span>
                          )}
                      </div>
                    )}
                    {scoredMode &&
                      practiceMode !== "RHYTHM_TAP" &&
                      scoring.listening && (
                        <p className="text-xs text-muted">
                          {scoring.signal === "uncertain" &&
                          liveEvaluated === 0 &&
                          pendingWords === 0
                            ? t("karaoke.stage.uncertainMicHint")
                            : t("karaoke.stage.dottedMatchingHint")}
                        </p>
                      )}
                    {activeLine && next && !practiceLine && (
                      <p className={styles.next}>
                        {t("karaoke.lyrics.nextPrefix")}
                        <span
                          className="viread-learning-content"
                          dir="ltr"
                          lang="vi"
                        >
                          {next.text}
                        </span>
                      </p>
                    )}
                    <p className="text-sm text-muted">
                      {practiceLine ? (
                        <>
                          <span>
                            {practiceMode === "SEGMENT"
                              ? t("karaoke.stage.practicingSegment", {
                                  number: lines.indexOf(practiceLine) + 1,
                                })
                              : t("karaoke.stage.practicingLine", {
                                  number: lines.indexOf(practiceLine) + 1,
                                })}
                          </span>
                          {player.rate < 1 ? (
                            <span>
                              {" "}
                              {t("karaoke.stage.practicingRateSuffix", {
                                rate: player.rate,
                              })}
                            </span>
                          ) : null}
                        </>
                      ) : activeLine ? (
                        t("karaoke.stage.lineProgress", {
                          current: activeIndex + 1,
                          total: lines.length,
                        })
                      ) : (
                        t("karaoke.stage.readyToSing")
                      )}
                    </p>
                  </>
                )}
              </>
            )}
          </div>
          {practiceLine && scoring.status === "finishing" && (
            <p role="status">{t("karaoke.stage.finishingLastLine")}</p>
          )}
          {practiceLine && scoring.score && (
            <KaraokeScoreCard score={scoring.score} practice />
          )}
          {practiceLine && scoring.status === "insufficient" && (
            <p role="status">{t("karaoke.stage.notClearRetry")}</p>
          )}
          {practiceLine && (
            <Button fullWidth={false} variant="quiet" onClick={leavePractice}>
              {scoring.songScore || practiceReturn.ended
                ? t("karaoke.stage.backToSongScore")
                : t(
                    scoredMode || practiceMode === "SEGMENT"
                      ? "karaoke.stage.backToFullSong"
                      : "karaoke.stage.backToWholeSong",
                  )}
            </Button>
          )}
          <div className="flex flex-wrap justify-center gap-2.5 sm:gap-3">
            {!isAutoplayBlocked && (
              <Button
                className={`${styles.action} sm:min-w-56`}
                disabled={!player.ready}
                fullWidth={isMobile}
                onClick={togglePlay}
              >
                {player.playing || countdown !== null ? (
                  <Pause aria-hidden className="size-6" />
                ) : (
                  <Play aria-hidden className="size-6" />
                )}
                {countdown !== null || scoring.status === "arming"
                  ? t("karaoke.stage.cancelPrep")
                  : player.playing
                    ? t("karaoke.stage.pause")
                    : player.error && !isAutoplayBlocked
                      ? t("karaoke.stage.retryPlay")
                      : (!started || isAutoplayBlocked) &&
                          player.currentMs === 0
                        ? t("karaoke.stage.startSinging")
                        : wordPreview
                          ? t(
                              finishedPhrase
                                ? "karaoke.stage.hearAgain"
                                : "karaoke.stage.keepListening",
                            )
                          : t("karaoke.stage.resumeSinging")}
              </Button>
            )}
            {!wordPreview && (
              <Button
                variant="secondary"
                className={styles.action}
                disabled={!player.ready || !targetLine}
                fullWidth={false}
                onClick={() => practice()}
              >
                <RotateCcw aria-hidden className="size-5" />
                {t("karaoke.stage.practiceThisLine")}
              </Button>
            )}
            {(scoredMode || practiceMode === "RHYTHM_TAP") &&
              started &&
              !practiceLine &&
              countdown === null && (
                <Button
                  variant="secondary"
                  className={styles.action}
                  fullWidth={false}
                  onClick={finishAndScoreSong}
                >
                  <Star aria-hidden className="size-5" />
                  {t("karaoke.stage.finishAndScore")}
                </Button>
              )}
            {practiceLine && !wordPreview && (
              <Button
                variant="secondary"
                className={styles.action}
                fullWidth={false}
                aria-pressed={repeat}
                disabled={
                  scoredMode &&
                  (countdown !== null ||
                    scoring.status === "arming" ||
                    scoring.status === "finishing")
                }
                onClick={() => {
                  cancelPreparation();
                  const enabled = !repeat;
                  setRepeat(enabled);
                  if (
                    player.playing &&
                    practiceLine.start_ms !== null &&
                    practiceLine.end_ms !== null
                  )
                    void player.play(
                      player.getCurrentMs(),
                      practiceLine.end_ms,
                      enabled,
                      practiceLine.start_ms,
                    );
                }}
              >
                <Repeat2 aria-hidden className="size-5" />
                {repeat
                  ? t("karaoke.stage.repeatingLine")
                  : t("karaoke.stage.repeatLine")}
              </Button>
            )}
          </div>
        </>
      )}
      {practiceSave &&
        practiceSave.attempt.evaluation === completedMusicalEval && (
          <StatusMessage
            tone={
              practiceSave.status === "unsaved" ||
              practiceSave.status === "retryable"
                ? "warning"
                : "info"
            }
          >
            {t(
              practiceSave.status === "saving"
                ? "karaoke.stage.practiceSaving"
                : practiceSave.status === "saved"
                  ? "karaoke.stage.practiceSaved"
                  : "karaoke.stage.practiceUnsaved",
            )}
            {practiceSave.status === "retryable" && (
              <Button
                variant="secondary"
                fullWidth={false}
                onClick={() => void savePractice(practiceSave.attempt)}
              >
                {t("karaoke.stage.retryPracticeSave")}
              </Button>
            )}
          </StatusMessage>
        )}
      {player.error && !isAutoplayBlocked && (
        <StatusMessage tone="error" title={t("karaoke.stage.audioErrorTitle")}>
          {t("karaoke.stage.audioErrorDesc")}
        </StatusMessage>
      )}
      <div className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted">
          <label htmlFor={`karaoke-position-${source.version_id}`}>
            {t("karaoke.controls.positionLabel")}
          </label>
          <span className="tabular-nums">
            {formatKaraokeTime(player.currentMs)} /{" "}
            {formatKaraokeTime(source.duration_ms)}
          </span>
        </div>
        <div
          aria-hidden="true"
          className="h-1.5 w-full overflow-hidden rounded-full bg-sky"
        >
          <div
            ref={playheadBarRef}
            className="h-full bg-primary transition-none"
            style={{ width: `${progressPct}%` }}
          />
        </div>
        <input
          id={`karaoke-position-${source.version_id}`}
          aria-label={t("karaoke.controls.positionLabel")}
          type="range"
          min={0}
          max={source.duration_ms}
          step={1}
          value={player.currentMs}
          disabled={!player.ready}
          onChange={(event) => {
            cancelAutopilotCoach();
            cancelPreparation();
            if (practiceId && scoredMode) {
              player.pause();
              scoring.endPractice();
            }
            setManualEnded(false);
            setPracticeId(null);
            setRepeat(false);
            player.seek(Number(event.target.value));
            scoring.seekBoundary();
          }}
          className="min-h-12 w-full accent-primary"
        />
      </div>
      <details className="min-w-0 rounded-2xl border border-border bg-white/85 px-3.5 py-2 sm:rounded-control sm:bg-white/70 sm:p-4">
        <summary className="flex min-h-11 cursor-pointer items-center font-bold text-primary">
          {t("karaoke.stage.practiceMore")}
        </summary>
        <div className="mt-3 grid gap-3">
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="karaoke-autopilot-toggle"
              aria-pressed={autopilotActive}
              onClick={() => {
                const next = !autopilotActive;
                if (
                  next &&
                  scoring.supported &&
                  onSwitchSingingTrack &&
                  !scoredMode
                ) {
                  selectMode(true, true);
                  return;
                }
                setAutopilotActive(next);
                if (next) {
                  autopilotAppliedRef.current = false;
                  ensureMusicalMetadataLoaded();
                  if (scoring.supported && !scoredMode) {
                    setScoredMode(true);
                    setSpeakerBacking(hasBackingTrack);
                  }
                  if (
                    targetNotes.length > 0 &&
                    !userToggledMelodyGuideRef.current
                  ) {
                    setMelodyGuideEnabled(true);
                  }
                } else {
                  cancelAutopilotCoach();
                }
              }}
              className={`inline-flex min-h-14 items-center gap-2 rounded-control border px-4 py-2.5 text-sm font-extrabold ${
                autopilotActive
                  ? "border-emerald-400 bg-emerald-50 text-emerald-950 shadow-xs"
                  : "border-border bg-white text-slate-800 hover:bg-sky/50"
              }`}
            >
              <Sparkles aria-hidden className="size-4 text-emerald-600" />
              {autopilotActive ? "Tự động dẫn dắt: Bật" : "Tự động dẫn dắt"}
            </button>
            {targetNotes.length > 0 && (
              <>
                <button
                  type="button"
                  data-testid="karaoke-melody-guide-toggle"
                  aria-pressed={melodyGuideEnabled}
                  onClick={() => {
                    userToggledMelodyGuideRef.current = true;
                    const nextEnabled = !melodyGuideEnabled;
                    setMelodyGuideEnabled(nextEnabled);
                    if (!nextEnabled) {
                      melodySynthRef.current?.stop();
                    }
                  }}
                  className={`inline-flex min-h-14 items-center gap-2 rounded-control border px-4 py-2.5 text-sm font-extrabold ${
                    melodyGuideEnabled
                      ? "border-amber-400 bg-amber-50 text-amber-950 shadow-xs"
                      : "border-border bg-white text-slate-800 hover:bg-sky/50"
                  }`}
                >
                  <Music2 aria-hidden className="size-4 text-amber-600" />
                  {melodyGuideEnabled
                    ? "Đàn dẫn âm mẫu: Bật"
                    : "Đàn dẫn âm mẫu"}
                </button>
                <button
                  type="button"
                  data-testid="karaoke-vocal-warmup-button"
                  disabled={player.playing || countdown !== null}
                  onClick={() => {
                    if (!melodySynthRef.current) {
                      melodySynthRef.current = createReferenceMelodySynth();
                    }
                    void melodySynthRef.current.playWarmupSequence(
                      player.keyShift,
                      (_step, stepLabel) => {
                        setWarmupStepLabel(stepLabel);
                      },
                    );
                  }}
                  className="inline-flex min-h-14 items-center gap-2 rounded-control border border-indigo-200 bg-indigo-50/80 px-4 py-2.5 text-sm font-extrabold text-indigo-900 hover:bg-indigo-100 disabled:opacity-50"
                >
                  <Sparkles aria-hidden className="size-4 text-indigo-600" />
                  {warmupStepLabel
                    ? `Thử giọng: ${warmupStepLabel}`
                    : "Thử giọng 3 nốt (Thấp–Vừa–Cao)"}
                </button>
              </>
            )}
          </div>
          <div
            role="group"
            aria-label={t("karaoke.stage.practiceModeGroupAria")}
            className={
              isMobile ? "grid grid-cols-2 gap-2" : "flex flex-wrap gap-2"
            }
          >
            {PRACTICE_MODES.map((item) => {
              const active = practiceMode === item.mode;
              return (
                <button
                  key={item.mode}
                  type="button"
                  aria-pressed={active}
                  onClick={() => selectPracticeMode(item.mode)}
                  className={`min-h-11 rounded-control border px-3 py-2 text-xs font-bold ${reducedMotion ? "" : "transition "}sm:text-sm ${
                    active
                      ? "border-primary bg-primary text-white"
                      : "border-border bg-white text-slate-800 hover:bg-sky/50"
                  }`}
                >
                  {item.labelVi}
                </button>
              );
            })}
          </div>

          {microphoneScoring && hasBackingTrack && (
            <div className="grid gap-2 rounded-control bg-sky p-3">
              <div className="flex flex-wrap items-center gap-2 text-xs font-bold text-primary">
                <Headphones aria-hidden className="size-4 shrink-0" />
                <span>{t("karaoke.stage.headphoneRecommendation")}</span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <label className="flex min-h-12 items-center gap-3">
                  <input
                    type="checkbox"
                    checked={headphones}
                    onChange={(event) => {
                      const checked = event.currentTarget.checked;
                      setHeadphones(checked);
                      if (checked) setSpeakerBacking(false);
                    }}
                  />
                  <span>
                    {t("karaoke.stage.headphonesLabel")}
                    <small className="block text-muted">
                      {t("karaoke.stage.speakerFilterHint")}
                    </small>
                  </span>
                </label>
                <button
                  type="button"
                  aria-pressed={speakerBacking}
                  className={`inline-flex min-h-11 items-center gap-2 rounded-control border px-3 py-2 text-xs font-bold ${
                    speakerBacking
                      ? "border-primary bg-white text-primary"
                      : "border-border bg-white/70 text-slate-700"
                  }`}
                  onClick={() => {
                    const nextSpeaker = !speakerBacking;
                    setSpeakerBacking(nextSpeaker);
                    if (nextSpeaker) setHeadphones(false);
                  }}
                >
                  <Volume2 aria-hidden className="size-4" />
                  {speakerBacking
                    ? t("karaoke.stage.speakerBackingOn")
                    : t("karaoke.stage.speakerBackingOff")}
                </button>
              </div>
            </div>
          )}
          <div
            role="group"
            aria-label={t("karaoke.stage.soundControls")}
            className="flex flex-wrap items-center justify-center gap-4"
          >
            <label className="flex flex-wrap items-center justify-center gap-3 font-bold">
              {t("karaoke.stage.tempoLabel")}
              <select
                aria-label={t("karaoke.stage.tempoLabel")}
                className="min-h-11 rounded-control border border-border bg-white px-3.5 sm:min-h-14 sm:px-4"
                value={player.rate}
                onChange={(event) => player.setRate(Number(event.target.value))}
              >
                <option value={0.75}>{t("karaoke.stage.tempoSlow")}</option>
                <option value={0.85}>{t("karaoke.stage.tempoSegment")}</option>
                <option value={1}>{t("karaoke.stage.tempoNormal")}</option>
              </select>
            </label>
            <div
              role="group"
              aria-label="Chỉnh tông mục tiêu"
              data-testid="karaoke-key-shift-controls"
              className="flex items-center gap-1.5 rounded-control border border-border bg-white px-2.5 py-1.5"
            >
              <span className="text-xs font-extrabold text-muted">Tông:</span>
              <button
                type="button"
                aria-label="Hạ tông 1 bán âm"
                disabled={player.keyShift <= -3}
                onClick={() => player.setKeyShift(player.keyShift - 1)}
                className="grid min-h-12 min-w-12 place-items-center rounded-control border border-border bg-sky/50 text-lg font-black text-primary hover:bg-sky disabled:opacity-40"
              >
                −
              </button>
              <button
                type="button"
                aria-label="Đặt lại tông chuẩn 0 bán âm"
                onClick={() => player.setKeyShift(0)}
                className="min-h-12 min-w-16 rounded-control px-2 text-sm font-extrabold text-ink tabular-nums hover:bg-cream"
              >
                {player.keyShift > 0
                  ? `+${player.keyShift}`
                  : `${player.keyShift}`}
              </button>
              <button
                type="button"
                aria-label="Tăng tông 1 bán âm"
                disabled={player.keyShift >= 3}
                onClick={() => player.setKeyShift(player.keyShift + 1)}
                className="grid min-h-12 min-w-12 place-items-center rounded-control border border-border bg-sky/50 text-lg font-black text-primary hover:bg-sky disabled:opacity-40"
              >
                +
              </button>
            </div>
          </div>
          <details className="min-w-0 rounded-2xl border border-border bg-white/85 px-3.5 py-2 sm:rounded-control sm:bg-white/70 sm:p-4">
            <summary className="flex min-h-11 cursor-pointer items-center font-bold text-primary">
              {t("karaoke.stage.pickLineSummary")}
            </summary>
            <LyricPickerList
              lines={lines}
              ready={player.ready}
              practiceId={practiceId}
              onSelectLine={practice}
            />
          </details>
          <details
            className="min-w-0 rounded-2xl border border-border bg-white/85 px-3.5 py-2 sm:rounded-control sm:bg-white/70 sm:p-4"
            onToggle={(event) => setShowAudioSettings(event.currentTarget.open)}
          >
            <summary className="flex min-h-11 cursor-pointer items-center font-bold text-primary">
              {t("karaoke.stage.volumeAndInfoSummary")}
            </summary>
            <div className="mt-3 grid min-w-0 gap-4">
              {showAudioSettings && (
                <PitchHighwayCanvas
                  targetNotes={targetNotes}
                  keyShift={player.keyShift}
                  getCurrentMs={player.getCurrentMs}
                  subscribeClock={player.subscribeClock}
                  getPitchRing={scoring.getPitchRing}
                  getLatestPitchSample={scoring.getLatestPitchSample}
                  playing={player.playing}
                  listening={scoring.listening}
                  scoredMode={scoredMode && practiceMode !== "RHYTHM_TAP"}
                  sttAvailable={scoring.sttAvailable}
                  beatGridMs={resolvedProfile.beatGridMs}
                  phraseStartsMs={phraseStartsMs}
                  reducedMotion={reducedMotion}
                  focusWords={focusWords}
                />
              )}
              <label className="grid gap-2 font-bold">
                {t("karaoke.controls.volumeLabel")}
                <input
                  aria-label={t("karaoke.controls.volumeLabel")}
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={player.volume}
                  onChange={(event) =>
                    player.setVolume(Number(event.target.value))
                  }
                  className="min-h-12 w-full accent-primary"
                />
              </label>
              <label className="grid gap-1.5 font-bold">
                <span className="flex items-center justify-between gap-2 text-sm">
                  <span>
                    Hiệu chỉnh độ trễ micro (tai nghe Bluetooth / loa)
                  </span>
                  <span
                    data-testid="karaoke-mic-latency-value"
                    className="tabular-nums text-primary"
                  >
                    {micLatencyMs > 0 ? `+${micLatencyMs}` : micLatencyMs} ms
                  </span>
                </span>
                <input
                  aria-label="Hiệu chỉnh độ trễ micro"
                  type="range"
                  min={MIC_LATENCY_MIN_MS}
                  max={MIC_LATENCY_MAX_MS}
                  step={10}
                  value={micLatencyMs}
                  onChange={(event) =>
                    setMicLatencyMs(Number(event.target.value))
                  }
                  className="min-h-12 w-full accent-primary"
                />
              </label>
              {source.author && (
                <div className="min-w-0">
                  <h2 className="font-bold">
                    {t("karaoke.stage.songInfoHeading")}
                  </h2>
                  <p
                    className="viread-learning-content mt-2 break-words text-sm text-muted"
                    dir="ltr"
                    lang="vi"
                  >
                    {source.author}
                  </p>
                </div>
              )}
              <div className="flex flex-wrap gap-3">
                <Button
                  variant="secondary"
                  fullWidth={false}
                  disabled={!player.ready}
                  onClick={restartSong}
                >
                  {t("karaoke.stage.restartFromBeginning")}
                </Button>
                {onReload && (
                  <Button
                    variant="quiet"
                    fullWidth={false}
                    onClick={reloadSource}
                  >
                    {t("karaoke.stage.reloadAudio")}
                  </Button>
                )}
              </div>
              <p className="text-sm text-muted">
                {scoredMode
                  ? t("karaoke.stage.spaceHintScored")
                  : practiceMode === "RHYTHM_TAP"
                    ? t("karaoke.stage.spaceHintRhythmTap")
                    : t("karaoke.stage.spaceHintFree")}
              </p>
            </div>
          </details>
        </div>
      </details>
      {player.error && onReload && (
        <Button variant="secondary" fullWidth={false} onClick={reloadSource}>
          {t("karaoke.stage.reloadAudioRetry")}
        </Button>
      )}
    </section>
  );
}
