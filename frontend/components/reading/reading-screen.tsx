"use client";

import {
  ArrowLeft,
  BookOpen,
  Bot,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Eye,
  Image as ImageIcon,
  RefreshCw,
  SlidersHorizontal,
  TextSelect,
  Users,
  Volume2,
} from "lucide-react";
import dynamic, { type DynamicOptionsLoadingProps } from "next/dynamic";
import Link from "next/link";
import {
  Component,
  Fragment,
  Suspense,
  createContext,
  lazy,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import type { PhonicsLessonCardProps } from "@/components/reading/phonics-lesson-card";
import { PhonicsUnavailableNotice } from "@/components/reading/phonics-unavailable-notice";
import { ReadingWaitStatus } from "@/components/reading/reading-wait-status";
import { ReadingProfileBoundary } from "@/components/reading/reading-profile-boundary";
import { openViReadAssistant } from "@/components/assistant/viread-assistant-widget";
import { Button, ButtonLink } from "@/components/common/button";
import { Modal } from "@/components/common/modal";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { useIsMobileViewport } from "@/components/dashboard/use-is-mobile-viewport";
import { CoReadingRolePlayModal } from "@/components/reading/co-reading-roleplay-modal";
import { ProsodyBreathingCuesBar } from "@/components/reading/prosody-breathing-cues-bar";
import { READING_DOCK_BUTTON_CLASS } from "@/components/reading/reading-controls";
import {
  buildDuetTurnsForPage,
  resolveActiveDuetTurn,
} from "@/lib/reading/duet-reading";
import { analyzeLucBatPage } from "@/lib/reading/luc-bat-cadence";
import {
  hasPendingReadingReview,
  resolvePostFinishUiState,
  setPendingReadingReview,
} from "@/lib/reading/post-finish-questions";
import {
  ReadingLayout,
  type RetryFeedback,
} from "@/components/reading/reading-layout";
import { ReadingReady } from "@/components/reading/reading-ready";
import { takeReadingStart } from "@/lib/reading/reading-start-intent";
import { ReadingReviewTransition } from "@/components/reading/reading-review-transition";
import { VoiceEngineBadge } from "@/components/reading/voice-engine-badge";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { useTeacherPersona } from "@/hooks/use-teacher-persona";
import { cn } from "@/lib/utils/cn";
import {
  coReadingEn,
  coReadingVi,
} from "@/messages/features/co_reading_messages";
import {
  detectBrowserWasmSttSupport,
  getBrowserWasmSttClient,
} from "@/lib/reading/browser-wasm-stt";
import {
  isInjectedTestSpeechRecognition,
  LocalSegmentSpeechRecognition,
  resolveLocalFirstSpeechRecognitionConstructor,
  shouldPreferAndroidNativeStt,
} from "@/lib/reading/local-segment-speech-recognition";
import {
  getAndroidSpeechCapabilities,
  isAndroidNativeSpeechAvailable,
  AndroidNativeSpeechRecognition,
} from "@/lib/reading/native-speech-bridge";
import {
  buildPhonicsLesson,
  type PhonicsLessonPlan,
  type SupportedPhonicsLessonPlan,
} from "@/lib/reading/phonics-lesson";
import { requiresDeviceTeacherVoice } from "@/lib/reading/device-teacher-voice";
import {
  getActiveSessionVoiceLock,
  getEffectiveTeacherPersona,
  getEffectiveVoiceId,
  getSelectedDeviceTeacherVoiceId,
  getSessionVoiceAudit,
  getVoicePolicyPreferences,
  hasPendingSessionVoiceSwitch,
  hydrateTeacherVoiceFromChildProfile,
  lockSessionVoice,
  setActiveVoiceSession,
  subscribeVoicePolicy,
} from "@/lib/reading/session-voice-lock";
import {
  awaitSttReadyBeforeListening,
  awaitVoiceEnginesReadyBeforeListening,
  getVoicePreloadState,
  preloadReadingVoiceEngines,
  shouldPreferWarmWasmBatchStt,
  subscribeVoicePreloadState,
  warmWasmTtsIfNeeded,
} from "@/lib/reading/voice-preloader";
import {
  fetchVoiceEngineHealth,
  getVoiceEngineHealthForRouting,
  getVoiceEngineStatus,
  isPermanentlyHostedLocalUnconfigured,
  mapLocalVoiceToGoogleBackup,
  markHostedLocalUnconfigured,
  recordSttEngineUsage,
  recordTtsEngineUsage,
} from "@/lib/reading/voice-engine-status";
import {
  createVoiceStudioService,
  type WordTiming,
} from "@/lib/api/voice-studio-service";
import {
  adaptTextToTeacherPersona,
  resolveVoiceGender,
} from "@/lib/reading/voice-persona";
import {
  buildContrastiveKeyterms,
  classifyRetryTranscript,
  classifyYesNoVoiceIntent,
  hasConfusableShortCoda,
  heardOnlyNeighbours,
  isAssistantPromptBleed,
  needsSpokenContext,
  normalizeShortWordTranscript,
  shortWordContext,
  retrySentenceContext,
  stripNonSpeechAnnotations,
} from "@/lib/reading/retry-word-recognition";
import { playWithFirstAudioDeadline } from "@/lib/reading/first-audio-deadline";
import {
  normalizeVietnameseText,
  tokenizeVietnameseText,
} from "@/lib/reading/vietnamese-text";
import {
  isSpellingHelpRequest,
  isWordHelpRequest,
  planWordSupport,
} from "@/lib/reading/word-help";
import {
  hasShortWordBlockingAudioIssue,
  hasUnusableAudio,
  type AudioQualitySnapshot,
} from "@/lib/reading/audio-quality";
import {
  PHRASE_CAPTURE_CONFIG,
  RETRY_WORD_CAPTURE_CONFIG,
  SHORT_WORD_CAPTURE_CONFIG,
  hasShortWordSpeechActivity,
  shouldAttemptShortWordKeytermPass2,
  shouldAutoStopShortWordCapture,
} from "@/lib/reading/word-practice-engine";
import {
  hasAlignedWordScores,
  hasUsableTranscript,
  hasUsableBrowserConfidence,
  hasUsableChildWindowBrowserConfidence,
  matchesQuietCursor,
  hasUsablePhonicsBrowserConfidence,
  isConfidentExactBrowserRead,
  isConfidentPhonicsBrowserRead,
  hasHighConfidenceKeytermResult,
} from "@/lib/reading/recognition-evidence";
import { isLikelyPhonicsCueForWord } from "@/lib/reading/phonics-spelling";
import type { CompanionBubbleState } from "@/components/reading/reading-companion-bubble";
import type { WordTimestamp } from "@/lib/api/speech-service";
import {
  AUTO_HELP_LADDER_CONFIG,
  ReadingAutomationRuntime,
  type AutomationClock,
  type AutomationEffect,
  type ModelSkip,
  type AutomationMessage,
  type AutomationState,
  type ReadingChoice,
} from "@/lib/reading/reading-automation";
import {
  BrowserTranscriptCollector,
  extractSegmentResultMeta,
  resolveTranscriptForSegment,
  type SegmentResultMeta,
} from "@/lib/reading/browser-transcript-collector";
import { ReadingStatusDialog } from "@/components/reading/reading-status-dialog";
import { StatusBanner } from "@/components/reading/status-banner";
import { OfflineOutboxStatusPill } from "@/components/offline/offline-pack-controls";
import { AppStoreContext } from "@/components/providers/app-store-provider";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { watchReadingReturn } from "@/lib/reading/recheck-open-book";
import { withCurrentAccess } from "@/lib/reading/with-current-access";
import { getConfirmedPrefetchedPage } from "@/lib/reading/prefetched-session-page";
import {
  hasCurrentEdition,
  watchOpenedEdition,
} from "@/lib/offline/reviewed-edition";
import { invalidateSessionHistoryCache } from "@/lib/cache/user-query-cache";
import {
  buildOfflineCompletedCurrentPageProgress,
  buildOfflineNavigatedProgress,
  isUuidString,
  resolveOfflineReadingSessionFallback,
  type OfflineReadingSessionContext,
} from "@/lib/offline/offline-reading-bridge";
import {
  drainOfflineSessionOutbox,
  enqueueOfflineSessionEvent,
  generateUuidV4,
  getOfflineOutboxStatusSnapshot,
  installOfflineOutboxReconnectAutoDrain,
  subscribeOfflineSessionOutbox,
} from "@/lib/offline/offline-session-outbox";
import {
  releaseOfflineImages,
  saveOfflineSessionDescriptor,
} from "@/lib/offline/reading-pack-store";
import { useReadingServices } from "@/hooks/use-reading-services";
import { useSpeechPlayer } from "@/hooks/use-speech-player";
import { isInterruptedPlayback } from "@/lib/reading/playback-interruption";
import { useRecordingPlayback } from "@/hooks/use-recording-playback";
import { useSpeechRecorder } from "@/hooks/use-speech-recorder";
import { ReadingLinePicker } from "@/components/reading/reading-line-picker";
import { prepareShortWordAudio } from "@/lib/reading/short-word-audio";
import {
  RealtimeAlignmentEngine,
  timingsForTranscript,
  tokenizeRealtimeText,
  type RealtimeAlignmentSnapshot,
  type ReadingLineChoice,
  type RealtimeWordMismatch,
} from "@/lib/reading/realtime-alignment";
import {
  isImplausibleSpeechSpeed,
  sameCaptureScope,
  type CaptureScope,
} from "@/lib/reading/reading-evidence-pipeline";
import {
  sortRetryWordRecords,
  type RetryWordRecord,
} from "@/lib/reading/retry-recognition";
import { isServiceError } from "@/lib/api/service-error";
import { reviewedArtworkPath } from "@/lib/api/reviewed-page-image";
import { isSttFallbackEligibleError } from "@/lib/api/speech-error";
import { createSpeechService } from "@/lib/api/speech-service";
import { useAutomationPreferences } from "@/hooks/use-automation-preferences";
import { ReadingComfort } from "@/components/reading/reading-comfort";
import { useReadingPresence } from "@/hooks/use-reading-presence";
import type {
  SpeechPlayOptions,
  WordTimedPlayOptions,
} from "@/hooks/use-speech-player";
import { EchoGuard } from "@/lib/reading/echo-guard";
import { canSendSpeech } from "@/lib/reading/device-stt-policy";
import {
  isChildModeLockedForUser,
  subscribeChildModeLock,
} from "@/lib/security/child-mode-lock";
import { InteractivePromptSelector } from "@/lib/reading/interactive-prompts";
import {
  isVoiceExitSentenceReinforcement,
  SentenceReinforcementTracker,
  shouldEscapeToUpcomingWords,
  type ActiveSentenceReinforcement,
} from "@/lib/reading/sentence-reinforcement";
import { parseVoiceIntent } from "@/lib/reading/voice-intent";
import type { SessionPhase } from "@/lib/reading/presence-monitor";
import type { BookDetailDTO } from "@/types/book";
import type { ReadingViewMode } from "@/lib/reading/reading-focus";
import type { ChildProfileDTO } from "@/types/child";
import type {
  ReadingCompletionSummaryUI,
  ReadingConnectionState,
  ReadingPageDTO,
  ReadingPageWordDTO,
  ReadingReconnectDemoMode,
  ReadingSessionState,
  ReadingSessionPageProgressDTO,
  ReadingUiState,
  TutorAction,
} from "@/types/reading";
import {
  compareTranscript,
  type ComparisonResult,
} from "@/lib/api/comparison-service";

type ReadingDynamicPanelKey = "phonics" | "picker";

interface ReadingDynamicFallbackContextValue {
  readonly onSkipReview: () => void;
  readonly booksHref: string;
  readonly onClosePhonics: () => void;
  readonly onClosePicker: () => void;
  readonly consumeRetryOnRemount: (panel: ReadingDynamicPanelKey) => boolean;
  readonly markRetryOnRemount: (panel: ReadingDynamicPanelKey) => void;
}

const ReadingDynamicFallbackContext =
  createContext<ReadingDynamicFallbackContextValue | null>(null);

interface ReadingSubpanelErrorBoundaryProps {
  readonly children: ReactNode;
  readonly fallback: (error: Error, reset: () => void) => ReactNode;
}

interface ReadingSubpanelErrorBoundaryState {
  readonly error: Error | null;
}

class ReadingSubpanelErrorBoundary extends Component<
  ReadingSubpanelErrorBoundaryProps,
  ReadingSubpanelErrorBoundaryState
> {
  state: ReadingSubpanelErrorBoundaryState = { error: null };

  static getDerivedStateFromError(
    error: Error,
  ): ReadingSubpanelErrorBoundaryState {
    return { error };
  }

  render() {
    if (this.state.error) {
      return this.props.fallback(this.state.error, () =>
        this.setState({ error: null }),
      );
    }
    return this.props.children;
  }
}

// This view must be available without fetching the separate online results bundle.
// Khi kết quả còn nằm trên thiết bị, cho bé xem trạng thái chờ đồng bộ mà không cần tải báo
// cáo trực tuyến.
function QueuedReadingCompletion({
  parentId,
  childId,
  booksHref,
  bookTitle,
}: {
  readonly parentId: string | null;
  readonly childId: string;
  readonly booksHref: string;
  readonly bookTitle: string;
}) {
  const t = useTranslations("reading");
  const books = useTranslations("books");
  const reports = useTranslations("reports");
  const syncState = useSyncExternalStore(
    subscribeOfflineSessionOutbox,
    () => getOfflineOutboxStatusSnapshot(parentId, childId).state,
    () => "pending" as const,
  );
  return (
    <section className="mx-auto flex min-h-dvh w-full max-w-[640px] flex-col justify-center gap-5 p-5">
      <header className="space-y-2">
        <h1 className="book-title text-heading text-ink">
          {t("complete.savedTitle")}
        </h1>
        <p className="text-xl font-bold text-ink">{bookTitle}</p>
      </header>
      {syncState === "synced" ? (
        <>
          <p role="status" className="text-lg font-bold text-success-ink">
            {books("offlinePack.syncedNotice", { count: 1 })}
          </p>
          <ButtonLink href={`/sessions?childId=${encodeURIComponent(childId)}`}>
            {reports("sessions.title")}
          </ButtonLink>
        </>
      ) : (
        <div className="space-y-3 rounded-card border border-border bg-white p-5">
          <p
            role="status"
            className="text-lg leading-relaxed font-semibold text-ink"
          >
            {books(
              syncState === "error"
                ? "offlinePack.syncDeferredNotice"
                : "offlinePack.queuedOfflineNotice",
            )}
          </p>
          {syncState === "error" || syncState === "syncing" ? (
            <OfflineOutboxStatusPill
              parentAccountId={parentId}
              childProfileId={childId}
            />
          ) : null}
        </div>
      )}
      <ButtonLink href={booksHref} variant="secondary">
        {t("session.backToLibrary")}
      </ButtonLink>
    </section>
  );
}

function ReadingSubpanelSkeleton() {
  const t = useTranslations("reading");
  return (
    <section
      data-testid="reading-complete-loading"
      aria-busy="true"
      aria-label={t("session.loadingAria")}
      className="mx-auto flex min-h-dvh w-full max-w-[1440px] flex-col gap-4 p-4"
    >
      <Skeleton className="h-12 w-full rounded-control" />
      <Skeleton className="min-h-[420px] w-full rounded-card" />
    </section>
  );
}

function ReadingSubpanelFallback({
  onResetBoundary,
  panel,
}: {
  readonly panel: "question" | "complete";
  readonly onResetBoundary: () => void;
}) {
  const t = useTranslations("reading");
  const tCommon = useTranslations("common");
  const ctx = useContext(ReadingDynamicFallbackContext);

  return (
    <section
      className="mx-auto flex min-h-dvh w-full max-w-[720px] flex-col justify-center gap-4 p-4"
      data-testid={
        panel === "question"
          ? "reading-question-load-error"
          : "reading-complete-load-error"
      }
    >
      <h1 className="text-heading font-extrabold text-ink">
        {panel === "question"
          ? t("comprehension.loadErrorTitle")
          : tCommon("states.unavailable")}
      </h1>
      <StatusMessage tone="error">
        {panel === "question"
          ? t("comprehension.loadErrorDesc")
          : t("session.openFailedDescription")}
      </StatusMessage>
      <Button onClick={onResetBoundary} variant="secondary">
        <RefreshCw aria-hidden="true" className="size-5" />
        {t("session.retry")}
      </Button>
      {panel === "question" && ctx ? (
        <Button onClick={ctx.onSkipReview}>
          {t("comprehension.skipToReport")}
        </Button>
      ) : null}
      <ButtonLink href={ctx?.booksHref ?? "/books"} variant="quiet">
        <ArrowLeft aria-hidden="true" className="viread-rtl-flip size-5" />
        {t("session.backToLibrary")}
      </ButtonLink>
    </section>
  );
}

function ReadingPhonicsFallback({
  error,
  onResetBoundary,
  retry,
}: DynamicOptionsLoadingProps & { readonly onResetBoundary?: () => void }) {
  const t = useTranslations("reading");
  const tCommon = useTranslations("common");
  const ctx = useContext(ReadingDynamicFallbackContext);
  const hasError = Boolean(error);

  useEffect(() => {
    if (hasError && retry && ctx?.consumeRetryOnRemount("phonics")) {
      retry();
    }
  }, [ctx, hasError, retry]);

  if (!hasError) {
    return <Skeleton className="h-32 w-full rounded-2xl" />;
  }

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-white p-3 text-sm text-ink"
      data-testid="reading-phonics-load-error"
      role="status"
    >
      <span>{tCommon("states.unavailable")}</span>
      <div className="flex items-center gap-2">
        {typeof retry === "function" || onResetBoundary ? (
          <Button
            className="h-9! min-h-9! w-auto! px-3! py-1! text-xs!"
            onClick={() => {
              onResetBoundary?.();
              retry?.();
            }}
            variant="secondary"
          >
            {t("session.retry")}
          </Button>
        ) : null}
        {ctx ? (
          <Button
            className="h-9! min-h-9! w-auto! px-3! py-1! text-xs!"
            onClick={() => {
              ctx.markRetryOnRemount("phonics");
              ctx.onClosePhonics();
            }}
            variant="quiet"
          >
            {t("phonics.closeSr")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function ReadingPagePickerFallback({
  error,
  onResetBoundary,
  retry,
}: DynamicOptionsLoadingProps & { readonly onResetBoundary?: () => void }) {
  const t = useTranslations("reading");
  const ctx = useContext(ReadingDynamicFallbackContext);
  const hasError = Boolean(error);

  useEffect(() => {
    if (hasError && retry && ctx?.consumeRetryOnRemount("picker")) {
      retry();
    }
  }, [ctx, hasError, retry]);

  if (!hasError) {
    return null;
  }

  const handleClose = () => {
    if (ctx) {
      ctx.markRetryOnRemount("picker");
      ctx.onClosePicker();
    }
  };

  return (
    <ReadingStatusDialog
      body={t("session.pageLoadFailed")}
      closeOnEscape
      onClose={handleClose}
      primaryAction={{
        label: t("session.retry"),
        onClick: () => {
          onResetBoundary?.();
          retry?.();
        },
      }}
      secondaryAction={{
        label: t("session.cancel"),
        onClick: handleClose,
      }}
      title={t("session.pagePickerTitle")}
    />
  );
}

function canWarmReadingPanel() {
  const connection = (
    navigator as Navigator & {
      connection?: { saveData?: boolean; effectiveType?: string };
    }
  ).connection;
  return (
    navigator.onLine &&
    !document.hidden &&
    !connection?.saveData &&
    !["slow-2g", "2g", "3g"].includes(connection?.effectiveType ?? "")
  );
}

// React.lazy remembers rejected imports. Keep the loader inside the error
// boundary so a deliberate retry gets a fresh attempt, while ordinary renders
// preserve the current question, microphone and completed session.
function ComprehensionQuestion(
  props: ComponentProps<
    typeof import("@/components/reading/comprehension-question").ComprehensionQuestion
  >,
) {
  const [Question] = useState(() =>
    lazy(async () => ({
      default: (await import("@/components/reading/comprehension-question"))
        .ComprehensionQuestion,
    })),
  );
  return (
    <Suspense fallback={props.initialLoading}>
      <Question {...props} />
    </Suspense>
  );
}

function SessionComplete(
  props: ComponentProps<
    typeof import("@/components/reading/session-complete").SessionComplete
  >,
) {
  const [Report] = useState(() =>
    lazy(async () => ({
      default: (await import("@/components/reading/session-complete"))
        .SessionComplete,
    })),
  );
  return (
    <Suspense fallback={<ReadingSubpanelSkeleton />}>
      <Report {...props} />
    </Suspense>
  );
}

const LazyPhonicsLessonCard = dynamic(
  () =>
    import("@/components/reading/phonics-lesson-card").then(
      (mod) => mod.PhonicsLessonCard,
    ),
  {
    ssr: false,
    loading: (loadingProps) => <ReadingPhonicsFallback {...loadingProps} />,
  },
);

function PhonicsLessonCard(props: PhonicsLessonCardProps) {
  const { lesson, compact, onClose } = props;
  if (
    !lesson.supported &&
    (!lesson.canPlayWholeWord || !props.glossaryWord?.trim()) &&
    !props.isAnalyzingAi
  ) {
    // A whole-word sample can already be playing while the full phonics
    // chunk is cold. Its stop/toggle and countdown must be available now.
    return (
      <PhonicsUnavailableNotice
        lesson={lesson}
        compact={compact}
        onClose={onClose}
        isPlayingWord={props.isPlayingWord}
        isPlayingPhonics={props.isPlayingPhonics}
        isListeningRetry={props.isListeningRetry}
        practicePending={props.practicePending}
        isAutoHiding={props.isAutoHiding}
        autoHideDurationMs={props.autoHideDurationMs}
        onAutoHideReady={props.onAutoHideReady}
        onUserInteract={props.onUserInteract}
        onPlayWord={props.onPlayWord}
        onStopAudio={props.onStopAudio}
      />
    );
  }
  return <LazyPhonicsLessonCard {...props} />;
}

const ReadingPagePickerModal = dynamic(
  () =>
    import("@/components/reading/reading-page-picker-modal").then(
      (mod) => mod.ReadingPagePickerModal,
    ),
  {
    ssr: false,
    loading: (loadingProps) => <ReadingPagePickerFallback {...loadingProps} />,
  },
);

const VoiceSettingsDialog = dynamic(
  () =>
    import("@/components/reading/reading-voice-settings").then(
      (mod) => mod.ReadingVoiceSettings,
    ),
  { ssr: false, loading: () => null },
);

// The trigger must keep its DOM identity from the first paint until the
// modal restores focus. Never substitute a disabled button while importing.
function ReadingVoiceSettings({
  disabled,
  onOpen,
  buttonClassName,
  ...props
}: ComponentProps<typeof VoiceSettingsDialog>) {
  const t = useTranslations("speech");
  const [requested, setRequested] = useState(false);
  const [ready, setReady] = useState(false);
  const loading = requested && !ready;
  const opened = useCallback(() => setReady(true), []);
  return (
    <>
      <Button
        aria-haspopup="dialog"
        aria-expanded={requested}
        aria-busy={loading}
        aria-label={t("settings.buttonLabel")}
        disabled={disabled}
        className={buttonClassName}
        size="compact"
        variant="quiet"
        onClick={() => {
          if (!requested) onOpen?.();
          setReady(false);
          setRequested(!requested);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") setRequested(false);
        }}
        onBlur={(event) => {
          // A different control won the race with a slow chunk.
          if (
            loading &&
            event.relatedTarget instanceof Element &&
            !event.relatedTarget.closest('[role="dialog"]')
          ) {
            setRequested(false);
          }
        }}
      >
        {loading ? (
          <RefreshCw
            aria-hidden="true"
            className="size-4.5 shrink-0 motion-safe:animate-spin sm:size-5 @4xl:size-6"
          />
        ) : (
          <SlidersHorizontal
            aria-hidden="true"
            className="size-4.5 shrink-0 sm:size-5 @4xl:size-6"
          />
        )}
        <span className="max-w-full text-center whitespace-normal [overflow-wrap:anywhere]">
          {t("settings.buttonLabel")}
        </span>
      </Button>
      {requested ? (
        <VoiceSettingsDialog
          {...props}
          onDialogReady={opened}
          onDialogClose={() => setRequested(false)}
        />
      ) : null}
    </>
  );
}

const TutorMessage = dynamic(
  () =>
    import("@/components/reading/tutor-message").then(
      (mod) => mod.TutorMessage,
    ),
  {
    ssr: false,
    loading: () => null,
  },
);

interface DynamicPanelErrorBoundaryProps {
  backHref?: string;
  backLabel?: string;
  children: ReactNode;
  closeLabel: string;
  description: string;
  onClose?: () => void;
  resetKey?: string | number | boolean | null;
  retryLabel: string;
  title: string;
  variant: "compact" | "inline" | "floating" | "fullscreen";
}

interface DynamicPanelErrorBoundaryState {
  hasError: boolean;
  retryKey: number;
}

class DynamicPanelErrorBoundary extends Component<
  DynamicPanelErrorBoundaryProps,
  DynamicPanelErrorBoundaryState
> {
  state: DynamicPanelErrorBoundaryState = {
    hasError: false,
    retryKey: 0,
  };

  static getDerivedStateFromError(): Partial<DynamicPanelErrorBoundaryState> {
    return { hasError: true };
  }

  componentDidUpdate(prevProps: DynamicPanelErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  private handleRetry = (): void => {
    this.setState((prev) => ({
      hasError: false,
      retryKey: prev.retryKey + 1,
    }));
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return (
        <Fragment key={this.state.retryKey}>{this.props.children}</Fragment>
      );
    }

    const {
      backHref,
      backLabel,
      closeLabel,
      description,
      onClose,
      retryLabel,
      title,
      variant,
    } = this.props;

    if (variant === "compact") {
      return (
        <div
          className="inline-flex min-h-11 items-center gap-2 rounded-control border border-amber-300 bg-amber-50/90 px-3 py-1.5 text-xs font-semibold text-amber-950 lg:min-h-14"
          data-testid="dynamic-panel-fallback-compact"
          role="status"
        >
          <span className="truncate">{title}</span>
          <button
            className="inline-flex min-h-9 shrink-0 items-center rounded-control border border-amber-300 bg-white px-2.5 text-xs font-bold text-amber-950 hover:bg-amber-100"
            onClick={this.handleRetry}
            type="button"
          >
            {retryLabel}
          </button>
        </div>
      );
    }

    if (variant === "floating") {
      return (
        <div
          aria-live="polite"
          className="pointer-events-none fixed inset-x-3 bottom-32 z-40 flex justify-center sm:inset-x-auto sm:right-6 sm:bottom-28 sm:max-w-md"
          data-testid="dynamic-panel-fallback-floating"
          role="status"
        >
          <div className="pointer-events-auto w-full rounded-card border border-amber-300 bg-paper/98 p-4 shadow-lg backdrop-blur-xs">
            <StatusMessage title={title} tone="warning">
              {description}
            </StatusMessage>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                className="w-auto!"
                onClick={this.handleRetry}
                size="compact"
                variant="secondary"
              >
                {retryLabel}
              </Button>
              {onClose ? (
                <Button
                  className="w-auto!"
                  onClick={onClose}
                  size="compact"
                  variant="quiet"
                >
                  {closeLabel}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      );
    }

    if (variant === "fullscreen") {
      return (
        <section
          className="mx-auto flex min-h-dvh w-full max-w-[960px] flex-col justify-center gap-4 p-6"
          data-testid="dynamic-panel-fallback-fullscreen"
        >
          <StatusMessage title={title} tone="warning">
            {description}
          </StatusMessage>
          <div className="flex flex-wrap gap-3">
            <Button
              className="w-auto!"
              onClick={this.handleRetry}
              variant="primary"
            >
              {retryLabel}
            </Button>
            {onClose ? (
              <Button className="w-auto!" onClick={onClose} variant="secondary">
                {closeLabel}
              </Button>
            ) : null}
            {backHref && backLabel ? (
              <ButtonLink href={backHref} variant="secondary">
                {backLabel}
              </ButtonLink>
            ) : null}
          </div>
        </section>
      );
    }

    return (
      <div
        className="rounded-2xl border border-amber-300 bg-amber-50/90 p-3"
        data-testid="dynamic-panel-fallback-inline"
        role="status"
      >
        <StatusMessage title={title} tone="warning">
          {description}
        </StatusMessage>
        <div className="mt-2.5 flex flex-wrap gap-2">
          <Button
            className="w-auto!"
            onClick={this.handleRetry}
            size="compact"
            variant="secondary"
          >
            {retryLabel}
          </Button>
          {onClose ? (
            <Button
              className="w-auto!"
              onClick={onClose}
              size="compact"
              variant="quiet"
            >
              {closeLabel}
            </Button>
          ) : null}
        </div>
      </div>
    );
  }
}

interface ReadingScreenProps {
  initialPageId?: string;
  initialUiState: ReadingUiState;
  reconnectMode: ReadingReconnectDemoMode;
  sessionId: string;
}

const EMPTY_COMPLETION_SUMMARY: ReadingCompletionSummaryUI = {
  duration_minutes: null,
  pages_explored: null,
  practiced_words: null,
};

interface ReadingScreenData {
  book: BookDetailDTO;
  child: ChildProfileDTO;
  completion: ReadingCompletionSummaryUI;
}

type LoadState =
  | { status: "loading" }
  | { status: "ready"; data: ReadingScreenData }
  | { status: "not-found" }
  | { status: "error" };
interface BrowserSpeechEvent {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: {
      isFinal: boolean;
      length: number;
      [index: number]: {
        transcript: string;
        confidence?: number;
      };
    };
  };
}

interface BrowserSpeechErrorEvent {
  error?: string;
}

interface BrowserSpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  onresult: ((event: BrowserSpeechEvent) => void) | null;
  onerror: ((event: BrowserSpeechErrorEvent) => void) | null;
  onend: (() => void) | null;
  onstart?: (() => void) | null;
  onaudiostart?: (() => void) | null;
  onspeechstart?: (() => void) | null;
  onspeechend?: (() => void) | null;
  start: (audioTrack?: MediaStreamTrack) => void;
  stop: () => void;
  abort?: () => void;
}

interface WindowWithSpeech {
  SpeechRecognition?: new () => BrowserSpeechRecognition;
  webkitSpeechRecognition?: new () => BrowserSpeechRecognition;
}
type RetryCue = "sample" | "spell" | "phrase" | "remind" | "listen" | "guided";

type SpokenCue = {
  kind: "cue";
  text: string;
  options?: Pick<SpeechPlayOptions, "coaching" | "wordSample"> & {
    preserveBookText?: boolean;
  };
  modeledWordId?: string;
};

type InterruptedTarget =
  | { kind: "page_sample" }
  | { kind: "word" | "phonics"; wordId: string | null }
  | SpokenCue
  | { kind: "retry"; candidateKey: string; cue: Exclude<RetryCue, "listen"> };

type InterruptedSample = InterruptedTarget & {
  pageId: string;
  revision: string | null;
};

interface RetryWordCandidate {
  wordId: string;
  text: string;
  contextPhrase: string;
  pageId: string;
  pageRevisionId: string;
  pageNumber: number;
  wordIndex: number;
  originalStatus: "OMISSION" | "MISPRONUNCIATION";
}
interface PendingRetryEvent {
  readonly candidate: RetryWordCandidate;
  readonly status: "CONFIRMED" | "FAILED" | "UNCERTAIN";
  readonly transcript: string;
  readonly attempt: number;
  readonly assisted?: boolean;
}
interface PageTranscriptBucket {
  readonly page_id: string;
  readonly page_revision_id: string;
  readonly page_number: number;
  readonly segments: string[];
  readonly words: WordTimestamp[];
}
interface FrozenPageAssessment extends PageTranscriptBucket {
  readonly initial_assessment: readonly {
    readonly word_id: string;
    readonly status: "CORRECT" | "MISPRONUNCIATION" | "OMISSION" | "UNCERTAIN";
    readonly assisted?: true;
    readonly self_corrected?: true;
    readonly repeated?: boolean;
    readonly hesitated?: boolean;
  }[];
}
type RetryWordItem = RetryWordRecord;

const RETRY_CAPTURE_POLL_MS = SHORT_WORD_CAPTURE_CONFIG.pollIntervalMs;
const PLAYBACK_CAPTURE_RELEASE_MS = 120;
const READING_SAMPLE_START_BUDGET_MS = 1_950;

interface ListeningStopOptions {
  readonly finishAlignment?: boolean;
  readonly preserveAlignment?: boolean;
  readonly forPassageHelp?: boolean;
  readonly skipBlockingUpload?: boolean;
  readonly nonBlockingDrain?: boolean;
  readonly releaseRecognitionImmediately?: boolean;
  readonly confirmedTranscriptOnly?: boolean;
}

const sessionStandbyRecognizers = new Map<
  string,
  LocalSegmentSpeechRecognition
>();

function setSessionStandbyRecognizer(
  sid: string,
  rec: LocalSegmentSpeechRecognition,
): void {
  const prev = sessionStandbyRecognizers.get(sid);
  if (prev && prev !== rec) {
    try {
      prev.cancelStandby();
    } catch {
      // Ignore cleanup error
    }
  }
  sessionStandbyRecognizers.set(sid, rec);
}

function getSessionStandbyRecognizer(
  sid: string,
): LocalSegmentSpeechRecognition | null {
  return sessionStandbyRecognizers.get(sid) ?? null;
}

function takeSessionStandbyRecognizer(
  sid: string,
): LocalSegmentSpeechRecognition | null {
  const rec = sessionStandbyRecognizers.get(sid) ?? null;
  sessionStandbyRecognizers.delete(sid);
  return rec;
}

function cancelSessionStandbyRecognizer(sid: string): void {
  const rec = sessionStandbyRecognizers.get(sid);
  sessionStandbyRecognizers.delete(sid);
  if (rec) {
    try {
      rec.cancelStandby();
    } catch {
      // Ignore standby cancel error
    }
  }
}

// A short retry needs recorded audio for the device recognizer. Never request
// permission for a capture that this browser cannot use under the active policy.
function needsManualRetry(): boolean {
  return (
    !canSendSpeech() &&
    (typeof MediaRecorder !== "function" ||
      typeof navigator.mediaDevices?.getUserMedia !== "function" ||
      !detectBrowserWasmSttSupport().supported)
  );
}

// Measure recorder duration with a monotonic clock from capture callbacks.
function getRetryCaptureTimeMs(): number {
  return performance.now();
}

async function playRetryReadyCue(): Promise<void> {
  if (typeof window === "undefined") return;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (typeof AudioCtx !== "function") return;
  try {
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    gain.gain.setValueAtTime(0.06, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.08);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.085);
    await new Promise<void>((resolve) => window.setTimeout(resolve, 150));
    await ctx.close().catch(() => undefined);
  } catch {
    // Visual cue remains active even if WebAudio chime is blocked.
  }
}

function resolveWordArrayIndex(
  words: readonly { readonly word_id: string }[],
  snapshot: { readonly currentWordId: string | null } | null | undefined,
  fallbackWhenNull = 0,
): number {
  if (!snapshot?.currentWordId) return fallbackWhenNull;
  const idx = words.findIndex((w) => w.word_id === snapshot.currentWordId);
  return idx >= 0 ? idx : fallbackWhenNull;
}

// The session boundary is keyed by sessionId. Refetches within that session
// can return new objects for exactly the same ordered reading targets.
function sameReadingPassage(
  a: ReadingPageDTO | null,
  b: ReadingPageDTO | null,
): boolean {
  return (
    a === b ||
    Boolean(
      a &&
      b &&
      a.page_id === b.page_id &&
      a.page_revision_id === b.page_revision_id &&
      a.words.length === b.words.length &&
      a.words.every((word, i) => {
        const other = b.words[i];
        return (
          other &&
          word.word_id === other.word_id &&
          word.word_index === other.word_index &&
          word.text === other.text
        );
      }),
    )
  );
}

export function ReadingScreen(props: ReadingScreenProps) {
  return <ReadingSessionBoundary key={props.sessionId} {...props} />;
}

function ReadingSessionBoundary(props: ReadingScreenProps) {
  const t = useTranslations("reading");
  const [readerId, bindReader] = useState<string>();
  const [withdrawn, setWithdrawn] = useState(false);
  const closeEdition = useCallback(() => setWithdrawn(true), []);
  // Unmount the session to use the same speech, timer and camera cleanup
  // as leaving the reader. A later grant must not revive a stale session.
  if (withdrawn) {
    return (
      <section className="mx-auto flex w-full max-w-[720px] flex-col gap-4 p-4">
        <p role="alert">{t("preparation.quietUnavailable")}</p>
        <ButtonLink href="/books" variant="quiet">
          {t("session.backToLibrary")}
        </ButtonLink>
      </section>
    );
  }
  return (
    <ReadingProfileBoundary requestedChildId={readerId}>
      <ReadingSessionScreen
        {...props}
        bindReader={bindReader}
        closeEdition={closeEdition}
      />
    </ReadingProfileBoundary>
  );
}

function ReadingSessionScreen({
  bindReader,
  closeEdition,
  initialPageId,
  initialUiState,
  reconnectMode,
  sessionId,
}: ReadingScreenProps & {
  bindReader: (childId: string) => void;
  closeEdition: () => void;
}) {
  const { formatNumber, locale } = useI18n();
  const coReadingCopy = locale === "vi" ? coReadingVi : coReadingEn;
  const t = useTranslations("reading");
  const tc = useTranslations("child");
  const tSpeech = useTranslations("speech");
  const tCommon = useTranslations("common");
  const isMobile = useIsMobileViewport();
  const authRuntime = useAuthRuntime();
  const appStore = useContext(AppStoreContext);
  const activeParentAccountId =
    authRuntime.session?.user?.id ?? authRuntime.initialUserId ?? null;
  const canRecordParentNarration = useSyncExternalStore(
    subscribeChildModeLock,
    () =>
      Boolean(activeParentAccountId) &&
      !isChildModeLockedForUser(activeParentAccountId),
    () => false,
  );
  const activeChildProfileId = appStore?.selectedChildId ?? null;
  const offlineSessionCtxRef = useRef<OfflineReadingSessionContext | null>(
    null,
  );
  const [isOfflinePackMode, setIsOfflinePackMode] = useState(false);
  const [outboxSessionId] = useState(() =>
    isUuidString(sessionId) ? sessionId : generateUuidV4(),
  );
  const queuedReportsRef = useRef(false);
  const sessionStartedAtRef = useRef<number | null>(null);
  const services = useReadingServices();
  const speechService = useMemo(() => createSpeechService(), []);
  const speechPlayer = useSpeechPlayer();
  const recorderFailureHandlerRef = useRef<() => void>(() => {});
  const speechRecorder = useSpeechRecorder(() =>
    recorderFailureHandlerRef.current(),
  );
  const cancelRecording = speechRecorder.cancel;
  const [loadKey, setLoadKey] = useState(0);
  const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const [uiState, setUiState] = useState<ReadingUiState>(initialUiState);
  const [canonicalState, setCanonicalState] =
    useState<ReadingSessionState>("CREATED");
  const [page, setPage] = useState<ReadingPageDTO | null>(null);
  const [pageProgress, setPageProgress] =
    useState<ReadingSessionPageProgressDTO | null>(null);
  const [pageNavigationError, setPageNavigationError] = useState<string | null>(
    null,
  );
  const [currentWordId, setCurrentWordId] = useState<string | null>(null);
  const manualSelectedWordRef = useRef<{
    readonly pageId: string | null;
    readonly wordId: string;
  } | null>(null);
  const [isActionBusy, setIsBusy] = useState(false);
  const [pageSample, setPageSample] = useState<{
    wordId: string | null;
  } | null>(null);
  const [tutorPlayback, setTutorPlayback] = useState<
    "pending" | "playing" | null
  >(null);
  const isPlayingPageSample = pageSample !== null;
  const isPlayingTutorAudio = tutorPlayback === "playing";
  // A late audio completion must never release a newer page action.
  const isBusy = isActionBusy || isPlayingPageSample || tutorPlayback !== null;
  const [connectionState, setConnectionState] =
    useState<ReadingConnectionState>(() =>
      initialUiState === "reconnecting" || initialUiState === "stt-error"
        ? "reconnecting"
        : "connected",
    );
  const [confirmFinish, setConfirmFinish] = useState(false);
  const [pageOptionsOpen, setPageOptionsOpen] = useState(false);
  const [prevMobileExclusiveModalOpen, setPrevMobileExclusiveModalOpen] =
    useState(false);
  const pageOptionsRef = useRef<HTMLDivElement>(null);
  const pageOptionsButtonRef = useRef<HTMLButtonElement>(null);
  const [coReadingOpen, setCoReadingOpen] = useState(false);
  const [duetModeEnabled, setDuetModeEnabled] = useState(false);
  const pickerShouldReturnToReading = useRef(false);
  const [pickerIndex, setPickerIndex] = useState<number | null>(null);
  const retryOnRemountRef = useRef({
    phonics: false,
    picker: false,
  });
  const fallbackActionsRef = useRef({
    onClosePhonics: () => {},
    onClosePicker: () => {},
  });

  useEffect(() => {
    fallbackActionsRef.current = {
      onClosePhonics: () => {
        stopAssistantAudio();
        dismissPhonicsCard();
      },
      onClosePicker: closePagePicker,
    };
  });

  const consumeRetryOnRemount = useCallback((panel: ReadingDynamicPanelKey) => {
    if (!retryOnRemountRef.current[panel]) return false;
    retryOnRemountRef.current[panel] = false;
    return true;
  }, []);

  const markRetryOnRemount = useCallback((panel: ReadingDynamicPanelKey) => {
    retryOnRemountRef.current[panel] = true;
  }, []);

  const automationRuntimeRef = useRef<ReadingAutomationRuntime | null>(null);
  // Đóng phần đọc hiểu sẽ xóa dấu chờ ôn tập của
  // đúng phiên để lần mở sau đi thẳng tới kết quả.
  const completeReview = useCallback(() => {
    automationRuntimeRef.current?.dispatch({ type: "QUIZ_END" });
    setPendingReadingReview(sessionId, false);
    setUiState("complete");
  }, [sessionId]);

  const dynamicFallbackContextValue =
    useMemo<ReadingDynamicFallbackContextValue>(
      () => ({
        booksHref: "/books",
        onSkipReview: completeReview,
        onClosePhonics: () => fallbackActionsRef.current.onClosePhonics(),
        onClosePicker: () => fallbackActionsRef.current.onClosePicker(),
        consumeRetryOnRemount,
        markRetryOnRemount,
      }),
      [completeReview, consumeRetryOnRemount, markRetryOnRemount],
    );
  const [tutorOpen, setTutorOpen] = useState(false);
  const [tutorAction, setTutorAction] = useState<TutorAction | null>(null);
  const tutorResumeListeningRef = useRef(false);
  const tutorResumeMicAfterPlaybackRef = useRef(false);
  const tutorPlaybackGenerationRef = useRef(0);
  const [latestTranscript, setLatestTranscript] = useState<string | null>(null);
  const [comparisonResult, setComparisonResult] =
    useState<ComparisonResult | null>(null);
  const [comparisonError, setComparisonError] = useState<string | null>(null);
  const [reportState, setReportState] = useState<
    "saved" | "no-speech" | "queued"
  >("saved");
  const [isSavingReports, setIsSavingReports] = useState(false);
  const ttsStatus = useSyncExternalStore(
    subscribeVoicePreloadState,
    () => getVoicePreloadState().ttsStatus,
    () => getVoicePreloadState().ttsStatus,
  );
  const [lucBatModeEnabled, setLucBatModeEnabled] = useState(false);

  const isWasmDownloading = useSyncExternalStore(
    subscribeVoicePreloadState,
    () => getVoicePreloadState().wasmDownloadActive,
    () => false,
  );

  const isTtsSynthesizing = speechPlayer.state === "loading";
  const rawReadingAiWait =
    (isBusy && !speechPlayer.isPlaying) || isSavingReports || isTtsSynthesizing;
  const [aiWaitLongRunning, setAiWaitLongRunning] = useState(false);
  useEffect(() => {
    if (!rawReadingAiWait) {
      const resetTimer = window.setTimeout(() => {
        setAiWaitLongRunning(false);
      }, 0);
      return () => {
        window.clearTimeout(resetTimer);
      };
    }
    const showTimer = window.setTimeout(() => {
      setAiWaitLongRunning(true);
    }, 550);
    return () => {
      window.clearTimeout(showTimer);
    };
  }, [rawReadingAiWait]);
  const isReadingAiWait =
    rawReadingAiWait && (isSavingReports || aiWaitLongRunning);
  const [isMicRecording, setIsMicRecording] = useState(false);
  const [scheduledCapture, setCountdown] = useState<{
    page: ReadingPageDTO;
    seconds: number;
  } | null>(null);
  const countdown = scheduledCapture?.seconds ?? null;
  // A child's explicit mic action supersedes a scheduled start immediately,
  // including the task queued at zero before React runs effect cleanup.
  const micIntent = useRef(0);
  const [isReadingWord, setIsReadingWord] = useState(false);
  const [readingMode, setReadingMode] = useState<ReadingViewMode | null>(null);
  const [focusSize, setFocusSize] = useState(1);
  const comfortOutlet = useRef<HTMLDivElement>(null);
  // Keep the choice for this keyed reading session across the pause and help dialogs.
  const hum = useRef(false);
  const [humEnabled, setHumEnabled] = useState(false);
  const changeHum = useCallback((enabled: boolean) => {
    hum.current = enabled;
    setHumEnabled(enabled);
  }, []);
  const [previewSnapshot, setPreviewSnapshot] =
    useState<RealtimeAlignmentSnapshot | null>(null);
  const [linePrompt, setLinePrompt] = useState<{
    page: ReadingPageDTO;
    engine: RealtimeAlignmentEngine;
    choice: ReadingLineChoice;
  } | null>(null);
  const [spokenWords, setSpokenWords] = useState<Set<string>>(() => new Set());
  const [correctWordIds, setCorrectWordIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [mispronouncedWordIds, setMispronouncedWordIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [skippedWordIds, setSkippedWordIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [repeatedWordIds, setRepeatedWordIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [hesitationWordIds, setHesitationWordIds] = useState<Set<string>>(
    () => new Set(),
  );

  const [sessionSummary, setSessionSummary] =
    useState<ReadingCompletionSummaryUI | null>(null);
  const spokenWordsSetRef = useRef<Set<string>>(new Set());
  const correctWordIdsRef = useRef<Set<string>>(new Set());
  const mispronouncedWordIdsRef = useRef<Set<string>>(new Set());
  const failedWordsSetRef = useRef<Set<string>>(new Set());
  const transcriptsListRef = useRef<string[]>([]);
  const alignmentEngineRef = useRef<RealtimeAlignmentEngine | null>(null);
  const autoCompletePageAfterFinalWordRef = useRef<
    (snapshot: RealtimeAlignmentSnapshot) => Promise<void>
  >(async () => undefined);
  const lastPreviewWordIndexRef = useRef(-1);
  const skippedWordIdsRef = useRef<Set<string>>(new Set());
  const repeatedWordIdsRef = useRef<Set<string>>(new Set());
  const hesitationWordIdsRef = useRef<Set<string>>(new Set());
  const [retryPrompt, setRetryPrompt] = useState(false);
  const [questionAudio, setQuestionAudio] = useState<{
    readonly state: "speaking" | "interrupted" | "stopped";
    readonly action: () => void;
  } | null>(null);
  const [retryMode, setRetryMode] = useState(false);
  const [manualRetry, setManualRetry] = useState(false);
  const [retryCandidates, setRetryCandidates] = useState<RetryWordCandidate[]>(
    [],
  );
  const retryCandidatesRef = useRef<RetryWordCandidate[]>([]);
  // The ref is the authoritative queue for asynchronous retry handlers.
  // Update it synchronously alongside render state at each queue mutation.
  const [retryConfirmedWordIds, setRetryConfirmedWordIds] = useState<
    Set<string>
  >(() => new Set());
  const [hasAssistedRetry, setHasAssistedRetry] = useState(false);
  const [retryWordPosition, setRetryWordPosition] = useState(0);
  const [retryFeedback, setRetryFeedback] = useState<RetryFeedback>("waiting");
  const [unresolvedRetryWordIds, setUnresolvedRetryWordIds] = useState<
    Set<string>
  >(() => new Set());
  const retryPausedRef = useRef(false);
  const transitioningToRetryRef = useRef(false);
  const retrySaveInFlightRef = useRef<Promise<boolean> | null>(null);
  const retryResolvedKeysRef = useRef(new Set<string>());
  const retryModeRef = useRef(false);
  const retryProcessingRef = useRef(false);
  const retryListeningWantedRef = useRef(false);
  const retryMayUseExternalMicRef = useRef(false);
  const retryPositionRef = useRef(0);
  const retryShouldRestartRef = useRef(false);

  const retryAttemptIdRef = useRef(0);
  const restoredRetryCueRef = useRef<{
    page: ReadingPageDTO;
    candidate: RetryWordCandidate;
    generation: number;
    permissionRequest?: Promise<void>;
  } | null>(null);
  const retryAbortControllerRef = useRef<AbortController | null>(null);
  const retryUnclearStreakRef = useRef(0);
  const contrastPendingRef = useRef(false);
  const retryPhraseRef = useRef<string | null>(null);
  // A phrase after a confusable isolated sound is guided practice.
  // Keep it separate from a normal retry after a known error.
  const guidedContrastRef = useRef(false);
  const [retryPhrase, setRetryPhrase] = useState<string | null>(null);
  const retrySupportByKeyRef = useRef(new Map<string, number>());
  const modeledRetryKeysRef = useRef(new Set<string>());
  const retryBrowserFinalRef = useRef("");
  const retryBrowserConfidenceRef = useRef<number | null>(null);
  const retryPlayback = useRecordingPlayback();
  const [retryRecording, setRetryRecording] = useState<Blob | null>(null);
  const pageHelpWordRef = useRef<{
    wordId: string;
    awaitingAttempt: boolean;
  } | null>(null);
  const passageContainsHelpRef = useRef(false);
  const retryResumeAfterAssistantAudioRef = useRef<RetryWordCandidate | null>(
    null,
  );
  const isVoicePreviewPlayingRef = useRef(false);
  const retryCaptureStartedAtRef = useRef(0);
  const retrySpeechOnsetRef = useRef<number | null>(null);
  const retrySpeechObservedRef = useRef(false);
  const retryBrowserPulseRef = useRef(false);
  const retrySilenceStartedAtRef = useRef<number | null>(null);
  const pendingRetryEventRef = useRef<PendingRetryEvent | null>(null);
  const retryEvaluatedCountsRef = useRef(new Map<string, number>());
  const retryIncorrectCountsRef = useRef(new Map<string, number>());

  // Automatic reading flow: parent switches, echo protection, help ladder.
  useTeacherPersona();
  const { preferences: automationPreferences, coachingStyle } =
    useAutomationPreferences();
  const automationRef = useRef(automationPreferences);
  const coachingStyleRef = useRef(coachingStyle);
  const echoGuard = useMemo(() => new EchoGuard(), []);
  const assistantPlaybackSeqRef = useRef(0);
  /** Words the app read aloud for the child: practised, never plain green. */
  const helpedWordIdsRef = useRef<Set<string>>(new Set());
  // A played example alone is not evidence that the child read the word.
  const assistedMatchesRef = useRef(new Set<string>());
  const parentTurnWordIdsRef = useRef(new Set<string>());
  /** Words the app encouraged the child past after the allowed attempts. */
  const gaveUpWordIdsRef = useRef<Set<string>>(new Set());
  const quizModuleWarmRef = useRef(false);
  const reportModuleWarmRef = useRef(false);
  const warmReportModule = useCallback(() => {
    if (
      reportModuleWarmRef.current ||
      isOfflinePackMode ||
      !canWarmReadingPanel()
    )
      return;
    // Warm only the view after the question is visible. The final answer still
    // controls when the report mounts and its data becomes visible.
    reportModuleWarmRef.current = true;
    void import("@/components/reading/session-complete").catch(() => undefined);
  }, [isOfflinePackMode]);
  useEffect(() => {
    if (
      quizModuleWarmRef.current ||
      isOfflinePackMode ||
      !services.comprehensionService?.prepareQuestions ||
      (!retryPrompt &&
        !retryMode &&
        uiState !== "finishing" &&
        uiState !== "preparing-questions") ||
      !canWarmReadingPanel()
    )
      return;

    // Warm only the code for the next scene while the child finishes reading
    // or the server prepares the quiz. Its deferred tutor service must also
    // load before the first request can start; import both chunks concurrently.
    // Do not instantiate the service, mount the quiz, fetch a question or open
    // the microphone before the verified review transition.
    // After a network error, let the quiz retry on demand instead of warming
    // the same code again on every change of reading state.
    quizModuleWarmRef.current = true;
    void Promise.all([
      import("@/components/reading/comprehension-question"),
      import("@/lib/api/tutor-question-service"),
    ]).catch(() => undefined);
  }, [
    isOfflinePackMode,
    retryMode,
    retryPrompt,
    services.comprehensionService,
    uiState,
  ]);
  useEffect(() => {
    if (uiState !== "preparing-questions") return;

    const controller = new AbortController();
    void resolvePostFinishUiState(
      services.comprehensionService,
      sessionId,
      controller.signal,
    ).then((nextState) => {
      if (controller.signal.aborted) return;
      if (nextState === "question") {
        automationRuntimeRef.current?.dispatch({ type: "QUIZ_START" });
      } else if (nextState === "complete") {
        automationRuntimeRef.current?.dispatch({ type: "SESSION_END" });
      }
      setUiState(nextState);
    });

    return () => controller.abort();
  }, [services.comprehensionService, sessionId, uiState]);
  const automationStateRef = useRef<AutomationState | null>(null);
  const lastTrailingMismatchRef = useRef<RealtimeWordMismatch | null>(null);
  const lastGivenUpWordForEncourageRef = useRef<string | null>(null);
  const selfCorrectedPraiseNotedRef = useRef<Set<string>>(new Set());
  const inlineSelfCorrectedWordIdsRef = useRef<Set<string>>(new Set());
  const [inlineSelfCorrectedWordIds, setInlineSelfCorrectedWordIds] = useState<
    ReadonlySet<string>
  >(new Set());
  const disambiguationPendingRef = useRef<{
    readonly candidates: readonly [ReadingPageWordDTO, ReadingPageWordDTO];
  } | null>(null);
  const activeListeningEpochRef = useRef(0);
  const lastCoachedMismatchSeqRef = useRef(0);
  const [readingChoice, setReadingChoice] = useState<ReadingChoice | null>(
    null,
  );
  const retryBrowserCollectorRef = useRef<string[]>([]);
  const pauseReadingRef = useRef<(reason?: "background") => Promise<void>>(
    async () => undefined,
  );
  const [assistedWordIds, setAssistedWordIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [companionBubble, setCompanionBubble] =
    useState<CompanionBubbleState | null>(null);
  const [presencePaused, setPresencePaused] = useState(false);
  const isExclusiveModalOpen =
    pickerIndex !== null ||
    Boolean(retryPrompt) ||
    confirmFinish ||
    coReadingOpen ||
    uiState === "paused" ||
    uiState === "microphone-denied" ||
    uiState === "page-confidence-low" ||
    uiState === "reconnecting" ||
    uiState === "stt-error" ||
    tutorOpen;
  const isMobileExclusiveModalOpen = isMobile && isExclusiveModalOpen;
  if (isMobileExclusiveModalOpen !== prevMobileExclusiveModalOpen) {
    setPrevMobileExclusiveModalOpen(isMobileExclusiveModalOpen);
    if (isMobileExclusiveModalOpen && pageOptionsOpen) {
      setPageOptionsOpen(false);
    }
  }
  const duetTurns = useMemo(
    () => (page ? buildDuetTurnsForPage(page) : []),
    [page],
  );
  // A partial transcript can be withdrawn. In focus mode it should never move
  // the text, a parent/child turn or the target shown in an assistance prompt.
  const displayWordId = pageSample
    ? pageSample.wordId
    : readingMode === "FOCUS" || retryMode
      ? currentWordId
      : (previewSnapshot?.currentWordId ?? currentWordId);
  const activeDuetTurn = useMemo(
    () =>
      duetModeEnabled && duetTurns.length >= 2
        ? resolveActiveDuetTurn(duetTurns, displayWordId, correctWordIds)
        : null,
    [correctWordIds, displayWordId, duetModeEnabled, duetTurns],
  );
  const handleCompleteParentDuetTurn = useCallback(() => {
    if (!activeDuetTurn || activeDuetTurn.role !== "PARENT") return;
    for (const wId of activeDuetTurn.wordIds) {
      parentTurnWordIdsRef.current.add(wId);
      correctWordIdsRef.current.add(wId);
    }
    setAssistedWordIds(
      new Set([...assistedMatchesRef.current, ...parentTurnWordIdsRef.current]),
    );
    setCorrectWordIds(new Set(correctWordIdsRef.current));
    const snap = alignmentEngineRef.current?.advanceParentTurnWords(
      activeDuetTurn.wordIds,
    );
    if (snap) {
      setCurrentWordId(snap.currentWordId);
      setPreviewSnapshot(snap);
      if (snap.currentWordId === null) {
        void autoCompletePageAfterFinalWordRef.current(snap);
      }
    }
  }, [activeDuetTurn]);
  useEffect(() => {
    automationRef.current = automationPreferences;
    coachingStyleRef.current = coachingStyle;
  });
  const presenceSessionPhase: SessionPhase =
    uiState === "complete"
      ? "ended"
      : uiState === "paused"
        ? presencePaused
          ? "paused-by-presence"
          : "paused-other"
        : uiState === "reading" &&
            (isMicRecording || canonicalState === "LISTENING")
          ? "reading"
          : "paused-other";
  // Opt-in only: does nothing unless a parent turned the email reminder on and
  // the camera is already allowed. Never prompts, never stores or sends images.
  const presence = useReadingPresence({
    sessionId,
    sessionPhase: presenceSessionPhase,
    service: services.readingPresenceService,
    onPauseRequested: () => {
      setPresencePaused(true);
      void pauseReadingRef.current();
    },
    onNotice: () => setLatestTranscript(t("session.presencePausedNotice")),
  });

  const [uncertainWordIds, setUncertainWordIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const pageTranscriptsRef = useRef<Map<string, PageTranscriptBucket>>(
    new Map(),
  );
  const browserTranscriptCollectorRef = useRef(
    new BrowserTranscriptCollector(),
  );
  const sentenceReinforcementRef = useRef(new SentenceReinforcementTracker());
  const promptSelectorRef = useRef(new InteractivePromptSelector());
  const [activeSentenceReinforcement, setActiveSentenceReinforcement] =
    useState<ActiveSentenceReinforcement | null>(null);
  const lastPreviewTranscriptRef = useRef<string | null>(null);
  const browserStopResolveRef = useRef<(() => void) | null>(null);
  const wordTextByIdRef = useRef<Map<string, string>>(new Map());
  const retryWordsByIdRef = useRef<Map<string, RetryWordItem>>(new Map());
  const pageWordsByRevisionRef = useRef(
    new Map<string, readonly ReadingPageWordDTO[]>(),
  );
  const PHONICS_AUTO_HIDE_DELAY_MS = 1800;
  const [activePhonicsLesson, setActivePhonicsLesson] = useState<{
    readonly wordId: string | null;
    readonly plan: PhonicsLessonPlan;
  } | null>(null);
  const [activePhonicsStepIndex, setActivePhonicsStepIndex] = useState<
    number | null
  >(null);
  const [activePhonicsUnitIndex, setActivePhonicsUnitIndex] = useState<
    number | null
  >(null);
  const phonicsAudioGenerationRef = useRef<number | null>(null);
  // A manual request owns this word until focus moves. Returning to idle
  // after Stop, switching to the word sample or timing out is not a retry.
  const manualPhonicsFocusRef = useRef<{
    readonly pageId: string | null;
    readonly revision: string | null;
    readonly wordId: string | null;
  } | null>(null);
  const manualPlaybackRef = useRef<{
    readonly generation: number;
    readonly kind: "word" | "spelling" | "page";
    readonly wordId: string | null;
    readonly revision: string | null;
  } | null>(null);
  const [isPlayingPhonicsLesson, setIsPlayingPhonicsLesson] = useState(false);
  const [phonicsStatusHint, setPhonicsStatusHint] = useState<string | null>(
    null,
  );
  const [isPhonicsAutoHiding, setIsPhonicsAutoHiding] = useState(false);
  const phonicsAutoHideTimerRef = useRef<number | null>(null);
  const pendingPhonicsAutoHideRef = useRef<{
    readonly wordId: string | null;
    readonly plan: PhonicsLessonPlan;
  } | null>(null);
  const phonicsSpelledWordIdsRef = useRef(new Set<string>());
  const passageContainsSpellRef = useRef(false);

  const clearPhonicsAutoHideTimer = useCallback(() => {
    pendingPhonicsAutoHideRef.current = null;
    if (phonicsAutoHideTimerRef.current !== null) {
      window.clearTimeout(phonicsAutoHideTimerRef.current);
      phonicsAutoHideTimerRef.current = null;
    }
    setIsPhonicsAutoHiding(false);
  }, []);

  const dismissPhonicsCard = useCallback(() => {
    clearPhonicsAutoHideTimer();
    setActivePhonicsLesson(null);
    setActivePhonicsStepIndex(null);
    setActivePhonicsUnitIndex(null);
    setPhonicsStatusHint(null);
  }, [clearPhonicsAutoHideTimer]);

  useEffect(() => {
    return () => {
      if (phonicsAutoHideTimerRef.current !== null) {
        window.clearTimeout(phonicsAutoHideTimerRef.current);
        phonicsAutoHideTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    // On mobile the options live in a portalled Modal. A document pointerdown
    // outside the desktop ref used to unmount every option before its click.
    if (!pageOptionsOpen || isMobile) return;
    function handlePointerDown(event: PointerEvent) {
      if (
        event.target instanceof Node &&
        !pageOptionsRef.current?.contains(event.target)
      ) {
        setPageOptionsOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        if (
          event.target instanceof Node &&
          pageOptionsRef.current?.contains(event.target)
        ) {
          pageOptionsButtonRef.current?.focus({ preventScroll: true });
        }
        setPageOptionsOpen(false);
      }
    }
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [pageOptionsOpen, isMobile]);

  const isCompanionSpeaking =
    speechPlayer.isPlaying &&
    !isPlayingPageSample &&
    !isPlayingPhonicsLesson &&
    !isReadingWord &&
    !isPlayingTutorAudio;

  useEffect(() => {
    if (!companionBubble || isCompanionSpeaking) {
      return;
    }
    const timer = window.setTimeout(() => {
      setCompanionBubble(null);
    }, 4_500);
    return () => {
      window.clearTimeout(timer);
    };
  }, [companionBubble, isCompanionSpeaking]);

  useEffect(() => {
    if (!latestTranscript || isMicRecording) {
      return;
    }
    const timer = window.setTimeout(() => {
      setLatestTranscript(null);
    }, 4_500);
    return () => {
      window.clearTimeout(timer);
    };
  }, [isMicRecording, latestTranscript]);

  const finishStartedRef = useRef(false);
  const lastFailedTtsActionRef = useRef<
    "page_sample" | "word" | "phonics" | "tutor" | null
  >(null);
  const [interruptedSample, setInterruptedSample] =
    useState<InterruptedSample | null>(null);
  const interruptedSampleRef = useRef<InterruptedSample | null>(null);
  const mountedRef = useRef(false);
  const transcriptionAbortRef = useRef<AbortController | null>(null);
  const lastSttTechnicalErrorCodeRef = useRef<string | null>(null);
  const sttNetworkErrorStreakRef = useRef(0);
  const sttRestartTimerRef = useRef<number | null>(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const onBeforeExternalMicStartRef = useRef<(() => void) | null>(null);
  const isListeningActiveRef = useRef(false);
  const isStartingListeningRef = useRef(false);
  const recordingStartedAtRef = useRef<number | null>(null);
  const listeningStartRef = useRef<Promise<boolean> | null>(null);
  const listeningStopRef = useRef<Promise<string> | null>(null);
  const listeningGenerationRef = useRef(0);
  // Returning to the tab alone must never re-enable a delayed microphone request.
  const captureInterruptedRef = useRef(false);
  const cancelRetryPromptVoiceRef = useRef<(() => void) | null>(null);
  const retryRecorderActiveRef = useRef(false);
  const retryCaptureTimeoutRef = useRef<number | null>(null);
  const retryRecognitionRestartRef = useRef<number | null>(null);
  const cancelRetryRecognitionStopRef = useRef<(() => void) | null>(null);
  const assistantAudioPendingRef = useRef(false);
  const assistantAudioPlayingRef = useRef(false);
  const assistantAudioGenerationRef = useRef(0);
  const assistantTurnSpokenRef = useRef<string[]>([]);
  const assistantAudioResumeRequestedRef = useRef(false);
  const pageCompletionStartedRef = useRef<string | null>(null);
  const lastPageAutoCompleteKeyRef = useRef<string | null>(null);
  const savedPageProgressKeysRef = useRef<Set<string>>(new Set());
  const failedPageProgressKeyRef = useRef<string | null>(null);
  const inFlightPageSaveRef = useRef<{
    readonly key: string;
    readonly promise: Promise<ReadingSessionPageProgressDTO>;
  } | null>(null);
  const pageCompletionPromiseRef = useRef<{
    readonly key: string;
    readonly promise: Promise<boolean>;
  } | null>(null);
  const resumeCaptureAfterPageTurnRef = useRef(false);
  const nextPagePrefetchRef = useRef<{
    sessionId: string;
    page: ReadingPageDTO | null;
  } | null>(null);
  const pageRef = useRef<ReadingPageDTO | null>(page);
  const pageProgressRef = useRef<ReadingSessionPageProgressDTO | null>(
    pageProgress,
  );
  const uiStateRef = useRef<ReadingUiState>(uiState);
  useEffect(() => {
    uiStateRef.current = uiState;
  }, [uiState]);
  const activePhonicsLessonRef = useRef(activePhonicsLesson);
  useEffect(() => {
    activePhonicsLessonRef.current = activePhonicsLesson;
  }, [activePhonicsLesson]);

  const startPhonicsAutoHideAfterRender = useCallback(
    (plan: PhonicsLessonPlan) => {
      const pending = pendingPhonicsAutoHideRef.current;
      if (
        !pending ||
        pending.plan !== plan ||
        phonicsAutoHideTimerRef.current !== null
      ) {
        return;
      }
      // Cached audio may finish before the lazy lesson component mounts.
      // Start the countdown only after the real card is available to the child.
      phonicsAutoHideTimerRef.current = window.setTimeout(() => {
        phonicsAutoHideTimerRef.current = null;
        if (
          !mountedRef.current ||
          pendingPhonicsAutoHideRef.current !== pending
        )
          return;
        const active = activePhonicsLessonRef.current;
        if (active?.wordId === pending.wordId && active.plan === pending.plan) {
          dismissPhonicsCard();
        } else {
          clearPhonicsAutoHideTimer();
        }
      }, PHONICS_AUTO_HIDE_DELAY_MS);
    },
    [clearPhonicsAutoHideTimer, dismissPhonicsCard],
  );
  const liveWordTimingsRef = useRef<WordTimestamp[] | null>([]);
  const liveWsTranscriptReceivedRef = useRef(false);
  const captureContainsNoiseOnlySegmentRef = useRef(false);
  const captureScopeRef = useRef<CaptureScope | null>(null);
  const pendingSentenceReinforcementRef = useRef<{
    readonly active: ActiveSentenceReinforcement;
    readonly engine: RealtimeAlignmentEngine;
  } | null>(null);

  const startListeningRef = useRef<() => Promise<boolean>>(() =>
    Promise.resolve(false),
  );
  const isUsingRecorderRef = useRef(false);
  const handledBeforeRestartRef = useRef(false);
  const prepareFinishStartedRef = useRef(false);
  const initialAssessmentPreparedRef = useRef(false);
  const frozenPageAssessmentsRef = useRef<
    readonly FrozenPageAssessment[] | null
  >(null);
  const completedPageAssessmentsRef = useRef(
    new Map<string, FrozenPageAssessment>(),
  );
  const savedInitialPagesRef = useRef(new Set<string>());

  const pageWordContextRef = useRef(
    new Map<
      string,
      {
        pageId: string;
        pageRevisionId: string;
        pageNumber: number;
        wordIndex: number;
        text: string;
      }
    >(),
  );
  // Gom lời bé đã đọc theo cặp trang và phiên bản. Bỏ qua tiếng trợ lý và lời luyện ở trang
  // đã chốt để giữ nguyên kết quả lần đầu.
  const recordSpokenText = useCallback(
    (
      text: string,
      pageSnapshot: Pick<
        ReadingPageDTO,
        "page_id" | "page_revision_id" | "page_number"
      >,
      words: readonly WordTimestamp[] | null = null,
    ) => {
      const trimmed = text.trim();
      if (!trimmed || assistantAudioPlayingRef.current) return;
      const bucketKey = `${pageSnapshot.page_id}:${pageSnapshot.page_revision_id}`;
      // Revisiting a completed page is practice, not another first pass.
      if (completedPageAssessmentsRef.current.has(bucketKey)) return;

      transcriptsListRef.current.push(trimmed);

      let bucket = pageTranscriptsRef.current.get(bucketKey);
      if (!bucket) {
        bucket = {
          page_id: pageSnapshot.page_id,
          page_revision_id: pageSnapshot.page_revision_id,
          page_number: pageSnapshot.page_number,
          segments: [],
          words: [],
        };
        pageTranscriptsRef.current.set(bucketKey, bucket);
      }
      const isFirstSegmentForPage = bucket.segments.length === 0;
      bucket.segments.push(trimmed);

      // ElevenLabs word timestamps are relative to the uploaded audio segment.
      // Once a page uses more than one capture segment, their clocks cannot be
      // safely merged without real inter-segment timing evidence.
      // Mốc thời gian của từng đoạn ghi âm đều tính từ đầu đoạn. Khi trang có nhiều đoạn,
      // chỉ ghép lời đọc để tránh tạo dòng thời gian sai.
      if (isFirstSegmentForPage && words?.length) {
        bucket.words.push(...words);
      } else if (!isFirstSegmentForPage) {
        bucket.words.length = 0;
      }

      const spokenTokens = trimmed
        .replace(/[.,/#!$%^&*;:{}=\-_`~()?'\"“”—]/g, "")
        .split(/\s+/)
        .map((word) => word.trim())
        .filter((word) => word.length > 0);

      for (const word of spokenTokens) {
        spokenWordsSetRef.current.add(word);
      }
      setSpokenWords(new Set(spokenWordsSetRef.current));
    },
    [],
  );

  function rememberWordExample(wordId: string) {
    if (retryModeRef.current) {
      const active = retryCandidatesRef.current[retryPositionRef.current];
      if (active?.wordId === wordId && isActiveRetryCandidate(active)) {
        modeledRetryKeysRef.current.add(retryCandidateKey(active));
      }
    } else if (!correctWordIdsRef.current.has(wordId)) {
      helpedWordIdsRef.current.add(wordId);
    }
  }

  // Reserve the incoming action before fading. A repeat, an old clip ending
  // or a navigation during those milliseconds cannot reopen the microphone.
  async function switchReadingPlayback(
    kind: "word" | "spelling" | "page",
    wordId: string | null,
    revision: string | null,
  ): Promise<boolean> {
    // A cancellable player must keep the original action active until it
    // accepts the switch. Returning to that action cancels the pending fade.
    if (!speechPlayer.stopForSwitch) {
      const previous = assistantAudioGenerationRef.current;
      const ready = speechPlayer.prepareSwitch?.();
      if (ready && !(await ready)) return false;
      if (
        !mountedRef.current ||
        assistantAudioGenerationRef.current !== previous
      )
        return false;
    }
    preventAssistantAudioResume();
    const generation = assistantAudioGenerationRef.current;
    manualPlaybackRef.current = { kind, wordId, generation, revision };
    assistantAudioPendingRef.current = true;
    setIsPlayingPhonicsLesson(kind === "spelling");
    setIsReadingWord(kind === "word");
    if (speechPlayer.stopForSwitch) await speechPlayer.stopForSwitch();
    else speechPlayer.stop();
    if (
      !mountedRef.current ||
      manualPlaybackRef.current?.generation !== generation ||
      assistantAudioGenerationRef.current !== generation
    )
      return false;
    assistantAudioPendingRef.current = false;
    clearWordPlayback();
    return (
      !document.hidden &&
      (pageRef.current?.page_revision_id ?? null) === revision
    );
  }

  async function handleWordClick(
    word: Pick<ReadingPageWordDTO, "word_id" | "text">,
    keepPhonicsCard = false,
  ): Promise<void> {
    const active = manualPlaybackRef.current;
    const revision = (pageRef.current ?? page)?.page_revision_id ?? null;
    if (
      active?.kind === "word" &&
      active.generation === assistantAudioGenerationRef.current &&
      active.wordId === word.word_id &&
      active.revision === revision
    ) {
      speechPlayer.cancelSwitch?.();
      return;
    }
    if (
      (isPlayingPageSample ||
        (active &&
          active.generation === assistantAudioGenerationRef.current)) &&
      !(await switchReadingPlayback("word", word.word_id, revision))
    )
      return;
    if (uiStateRef.current === "tts-error") {
      setUiState("reading");
    }
    if (
      activePhonicsLessonRef.current ||
      phonicsAudioGenerationRef.current !== null
    ) {
      stopAssistantAudio();
      if (keepPhonicsCard) {
        clearPhonicsAutoHideTimer();
        setActivePhonicsStepIndex(null);
        setActivePhonicsUnitIndex(null);
      } else {
        dismissPhonicsCard();
      }
    }
    setCompanionBubble(null);
    setPreviewSnapshot(null);
    manualSelectedWordRef.current = {
      pageId: (pageRef.current ?? page)?.page_id ?? null,
      wordId: word.word_id,
    };
    setCurrentWordId(word.word_id);

    const clickedPlan = buildPhonicsLesson(word.text);
    if (!clickedPlan.supported && !clickedPlan.canPlayWholeWord) {
      if (assistantAudioPendingRef.current || speechPlayer.isPlaying)
        stopAssistantAudio();
      clearPhonicsAutoHideTimer();
      setActivePhonicsLesson({ wordId: word.word_id, plan: clickedPlan });
      setActivePhonicsStepIndex(null);
      setActivePhonicsUnitIndex(null);
      setPhonicsStatusHint(null);
      setIsReadingWord(false);
      return;
    }
    if (isPlayingPageSample) stopAssistantAudio();
    else if (speechPlayer.isPlaying) speechPlayer.stop();

    // Fire word-sample TTS cache lookup / synthesis immediately in parallel
    // with microphone teardown so the audio is ready as soon as mic releases.
    const warmup = pageCueController.current?.signal;
    if (
      !keepPhonicsCard &&
      warmup &&
      !warmup.aborted &&
      clickedPlan.supported &&
      !hasManualPhonicsFocus(pageRef.current ?? page, word.word_id)
    ) {
      void speechPlayer.prefetchPhonics?.(clickedPlan, {
        signal: warmup,
        bookId: activeCacheBookId,
        pageId: activeCachePageId,
        pageRevisionId: activeCachePageRevisionId,
        isPrivateBook: activeCacheIsPrivate,
      });
    }
    void speechPlayer.prefetch?.(word.text, { wordSample: true });

    setIsReadingWord(true);
    const playbackGeneration = assistantAudioGenerationRef.current + 1;
    manualPlaybackRef.current = {
      generation: playbackGeneration,
      kind: "word",
      wordId: word.word_id,
      revision,
    };
    if (keepPhonicsCard) phonicsAudioGenerationRef.current = playbackGeneration;
    try {
      await playAssistantAudio(
        async () => {
          if (
            keepPhonicsCard &&
            phonicsAudioGenerationRef.current !== playbackGeneration
          )
            return;
          await speakGuarded(word.text, { wordSample: true });
          if (
            mountedRef.current &&
            assistantAudioGenerationRef.current === playbackGeneration &&
            revision === (pageRef.current ?? page)?.page_revision_id
          ) {
            rememberWordExample(word.word_id);
          }
        },
        false,
        true,
        "fast-playback",
      );
      if (assistantAudioGenerationRef.current === playbackGeneration)
        lastFailedTtsActionRef.current = null;
    } catch (err) {
      const isAbortError =
        typeof err === "object" &&
        err !== null &&
        "name" in err &&
        (err as { name?: unknown }).name === "AbortError";
      if (
        !isAbortError &&
        assistantAudioGenerationRef.current === playbackGeneration
      ) {
        lastFailedTtsActionRef.current = "word";
        if (isInterruptedPlayback(err)) {
          offerInterruptedSample({ kind: "word", wordId: word.word_id });
          return;
        }
        console.warn("Lỗi phát âm 1 từ:", err);
      }
    } finally {
      if (manualPlaybackRef.current?.generation === playbackGeneration)
        manualPlaybackRef.current = null;
      if (phonicsAudioGenerationRef.current === playbackGeneration) {
        phonicsAudioGenerationRef.current = null;
      }
      if (
        mountedRef.current &&
        playbackGeneration === assistantAudioGenerationRef.current
      ) {
        setIsReadingWord(false);
        if (manualSelectedWordRef.current?.wordId === word.word_id) {
          setCurrentWordId(word.word_id);
        }
      }
    }
  }

  function handleReadCurrentWord(): void {
    const activePage = pageRef.current ?? page;
    const activeWordId =
      alignmentEngineRef.current?.getSnapshot().currentWordId ?? currentWordId;
    if (!activePage || !activeWordId) return;
    const word = activePage.words.find((w) => w.word_id === activeWordId);
    if (word) {
      void handleWordClick(word);
    }
  }

  function handleReadPhonicsWord(): void {
    const wordId = activePhonicsLessonRef.current?.wordId;
    if (!wordId) return;
    const candidate = retryCandidatesRef.current[retryPositionRef.current];
    if (retryModeRef.current && candidate?.wordId === wordId) {
      void handleWordClick({ word_id: wordId, text: candidate.text }, true);
      return;
    }
    const word = (pageRef.current ?? page)?.words.find(
      (item) => item.word_id === wordId,
    );
    if (word) void handleWordClick(word, true);
  }

  const voiceStudio = useMemo(() => createVoiceStudioService(), []);
  const setSpeechCacheContext = speechPlayer.setCacheContext;
  const activeCacheBookId =
    loadState.status === "ready" ? loadState.data.book.id : null;
  // Older responses can omit the scope even for family books. Only a
  // confirmed catalog book may reuse audio outside this reading session.
  const activeCacheIsPrivate =
    loadState.status !== "ready" ||
    loadState.data.book.visibility_scope !== "CATALOG";
  const activeCachePageId = page?.page_id ?? null;
  const activeCachePageRevisionId = page?.page_revision_id ?? null;
  const pageCueController = useRef<AbortController | null>(null);
  const readingPaused = uiState === "paused";

  const bindSpeechPage = useCallback(
    (pageId: string | null, pageRevisionId: string | null) => {
      setSpeechCacheContext?.({
        bookId: activeCacheBookId,
        pageId,
        pageRevisionId,
        isPrivateBook: activeCacheIsPrivate,
      });
    },
    [setSpeechCacheContext, activeCacheBookId, activeCacheIsPrivate],
  );

  // Focus and pointer events can reach the spelling button before passive
  // effects run. Bind the verified page and its cancellation signal before paint.
  useLayoutEffect(() => {
    bindSpeechPage(activeCachePageId, activeCachePageRevisionId);
  }, [bindSpeechPage, activeCachePageId, activeCachePageRevisionId]);

  // A page change replaces the context directly. Clearing it in between
  // would also cancel the new page's first retry prompt.
  useLayoutEffect(() => {
    return () => setSpeechCacheContext?.(null);
  }, [setSpeechCacheContext]);

  useLayoutEffect(() => {
    if (readingPaused || !activeCachePageId || !page?.words?.length) return;
    const controller = new AbortController();
    pageCueController.current = controller;
    return () => {
      controller.abort();
      pageCueController.current = null;
    };
  }, [
    activeCacheBookId,
    activeCacheIsPrivate,
    activeCachePageId,
    activeCachePageRevisionId,
    readingPaused,
    page?.words,
  ]);

  // Changing the player's page releases audio from the previous revision.
  // Start the retry only after that cleanup and the new scope are committed.
  const playRestoredRetryCue = useEffectEvent(() => {
    const cue = restoredRetryCueRef.current;
    if (!cue || cue.page !== page) return;
    restoredRetryCueRef.current = null;
    if (
      cue.generation !== retryAttemptIdRef.current ||
      !isActiveRetryCandidate(cue.candidate)
    )
      return;
    void playRetryInstructionAndListen(cue.candidate, cue.permissionRequest);
  });
  useEffect(() => {
    playRestoredRetryCue();
  }, [page]);

  useEffect(() => {
    const signal = pageCueController.current?.signal;
    if (!signal || signal.aborted || readingPaused || !page?.words?.length)
      return;
    void preloadReadingVoiceEngines({
      bookId: activeCacheBookId,
      pageId: activeCachePageId,
      pageRevisionId: activeCachePageRevisionId,
      isPrivateBook: activeCacheIsPrivate,
      previewWords: page.words.slice(0, 3).map((w) => w.text),
      ttsCueSignal: signal,
    });
  }, [
    activeCacheBookId,
    activeCacheIsPrivate,
    activeCachePageId,
    activeCachePageRevisionId,
    readingPaused,
    page?.words,
  ]);

  const prefetchPhonics = speechPlayer.prefetchPhonics;
  function hasManualPhonicsFocus(
    activePage: ReadingPageDTO | null,
    wordId: string | null,
  ) {
    const focus = manualPhonicsFocusRef.current;
    return (
      focus !== null &&
      focus.pageId === (activePage?.page_id ?? null) &&
      focus.revision === (activePage?.page_revision_id ?? null) &&
      focus.wordId === wordId
    );
  }
  const prefetchSpeech = speechPlayer.prefetch;
  const speechPlayerIsPlaying = speechPlayer.isPlaying;
  const speechPlayerState = speechPlayer.state;
  useEffect(() => {
    if (
      readingPaused ||
      typeof prefetchSpeech !== "function" ||
      !page?.words?.length ||
      speechPlayerIsPlaying ||
      speechPlayerState === "loading"
    ) {
      return;
    }
    const pageSampleText =
      page.text?.trim() || page.words.map((w) => w.text).join(" ");
    if (!pageSampleText) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      if (controller.signal.aborted) return;
      void prefetchSpeech(pageSampleText, {
        deviceWasmOnly: true,
        words: page.words.map((word) => word.text),
        signal: controller.signal,
      });
    }, 120);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    page?.page_id,
    page?.text,
    page?.words,
    prefetchSpeech,
    readingPaused,
    ttsStatus,
    speechPlayerIsPlaying,
    speechPlayerState,
  ]);

  useEffect(() => {
    if (
      readingPaused ||
      typeof prefetchPhonics !== "function" ||
      !page?.words?.length ||
      speechPlayerIsPlaying ||
      speechPlayerState === "loading"
    ) {
      return;
    }
    const focusedWord =
      (currentWordId
        ? page.words.find((w) => w.word_id === currentWordId)
        : null) ?? page.words[0];
    if (!focusedWord?.text) return;
    if (hasManualPhonicsFocus(page, focusedWord.word_id)) return;
    manualPhonicsFocusRef.current = null;
    const plan = buildPhonicsLesson(focusedWord.text);
    if (!plan.supported) return;

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      if (
        controller.signal.aborted ||
        hasManualPhonicsFocus(page, focusedWord.word_id)
      )
        return;
      void prefetchPhonics(plan, {
        bookId: activeCacheBookId,
        pageId: page.page_id ?? activeCachePageId,
        pageRevisionId: page.page_revision_id ?? activeCachePageRevisionId,
        isPrivateBook: activeCacheIsPrivate,
        signal: controller.signal,
      }).then(() => {
        if (controller.signal.aborted || currentWordId) return;
        for (const extra of page.words.slice(1, 3)) {
          if (controller.signal.aborted || !extra?.text) break;
          const extraPlan = buildPhonicsLesson(extra.text);
          if (extraPlan.supported) {
            void prefetchPhonics(extraPlan, {
              bookId: activeCacheBookId,
              pageId: page.page_id ?? activeCachePageId,
              pageRevisionId:
                page.page_revision_id ?? activeCachePageRevisionId,
              isPrivateBook: activeCacheIsPrivate,
              signal: controller.signal,
            });
          }
        }
      });
    }, 45);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    activeCacheBookId,
    activeCacheIsPrivate,
    activeCachePageId,
    activeCachePageRevisionId,
    currentWordId,
    page,
    prefetchPhonics,
    readingPaused,
    speechPlayerIsPlaying,
    speechPlayerState,
  ]);

  const retryPendingRetryEventRef = useRef<() => Promise<void>>(async () => {});

  const releaseMicrophone = useCallback(() => {
    listeningGenerationRef.current += 1;
    isListeningActiveRef.current = false;
    if (!mountedRef.current) retryModeRef.current = false;
    retryAttemptIdRef.current += 1;
    retryAbortControllerRef.current?.abort();
    cancelRecording({ retainStream: false });
    transcriptionAbortRef.current?.abort();
    if (sttRestartTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(sttRestartTimerRef.current);
      sttRestartTimerRef.current = null;
    }
    if (
      typeof window !== "undefined" &&
      retryCaptureTimeoutRef.current !== null
    ) {
      window.clearTimeout(retryCaptureTimeoutRef.current);
      retryCaptureTimeoutRef.current = null;
    }
    if (retryRecorderActiveRef.current) {
      retryRecorderActiveRef.current = false;
    }
    if (retryRecognitionRestartRef.current !== null) {
      window.clearTimeout(retryRecognitionRestartRef.current);
      retryRecognitionRestartRef.current = null;
    }
    cancelRetryRecognitionStopRef.current?.();
    cancelSessionStandbyRecognizer(sessionId);
    const recognition = recognitionRef.current;
    recognitionRef.current = null;
    if (recognition) {
      recognition.onend = null;
      recognition.onerror = null;
      recognition.onresult = null;
      try {
        if (recognition.abort) recognition.abort();
        else recognition.stop();
      } catch {
        // A device may have already released the capture.
      }
    }
    browserStopResolveRef.current?.();
  }, [cancelRecording, sessionId]);

  const retirePageCapture = useEffectEvent(() => {
    // A saved page can be replaced without changing its route. A late
    // recognizer or recorder must never grade the replacement.
    micIntent.current++;
    transcriptionAbortRef.current?.abort();
    const staleCountdown =
      scheduledCapture !== null &&
      !sameReadingPassage(scheduledCapture.page, page);
    if (staleCountdown) setCountdown(null);
    if (
      retryModeRef.current ||
      (!staleCountdown &&
        !isListeningActiveRef.current &&
        !isStartingListeningRef.current &&
        !isUsingRecorderRef.current)
    )
      return;
    releaseMicrophone();
    isUsingRecorderRef.current = false;
    recordingStartedAtRef.current = null;
    setIsMicRecording(false);
    setPreviewSnapshot(null);
  });

  useLayoutEffect(() => {
    const previous = pageRef.current;
    pageRef.current = page;
    pageProgressRef.current = pageProgress;
    if (sameReadingPassage(previous, page)) return;
    if (previous) retirePageCapture();
    // An open recognizer owns this engine until its passage is replaced.
    lastTrailingMismatchRef.current = null;
    lastCoachedMismatchSeqRef.current = 0;
    lastPreviewWordIndexRef.current = -1;
    alignmentEngineRef.current = page?.words.length
      ? new RealtimeAlignmentEngine(page.words)
      : null;
  }, [page, pageProgress]);

  useEffect(() => {
    mountedRef.current = true;
    // Wait for /voice/status before locking session when health is not cached yet;
    // if routing health is already available, lock immediately with the right voice.
    const cachedHealth = getVoiceEngineHealthForRouting();
    if (requiresDeviceTeacherVoice()) {
      lockSessionVoice(sessionId, {
        voiceId: getSelectedDeviceTeacherVoiceId(),
        forceUpdate: true,
      });
    } else if (cachedHealth) {
      const policy = getVoicePolicyPreferences();
      const ttsAllowsFallback =
        policy.providerMode === "local_with_google_fallback" &&
        policy.allowGoogleTtsFallback;
      const localTtsDown =
        !cachedHealth.local.available || !cachedHealth.local.tts_ready;
      const useGoogleTts =
        cachedHealth.google.tts_configured && !cachedHealth.google.tts_cooldown;
      if (ttsAllowsFallback && localTtsDown && useGoogleTts) {
        lockSessionVoice(sessionId, {
          voiceId: mapLocalVoiceToGoogleBackup(
            getEffectiveVoiceId(),
            policy.region,
          ),
        });
      } else {
        lockSessionVoice(sessionId);
      }
    }
    if (isAndroidNativeSpeechAvailable()) {
      void getAndroidSpeechCapabilities().catch(() => null);
    }
    // Warm STT (WASM/Android) & TTS immediately upon entering ReadingScreen
    // (covers direct URL navigation, refresh, or resume without prep screen).
    void preloadReadingVoiceEngines();
    const handlePageHide = () => {
      void pauseReadingRef.current("background");
      releaseMicrophone();
    };
    const handleVisibility = () => {
      if (document.hidden) void pauseReadingRef.current("background");
    };
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pagehide", handlePageHide);
    document.addEventListener("viread:android-background", handlePageHide);
    const handleOnline = () => {
      automationRuntimeRef.current?.dispatch({ type: "NETWORK", online: true });
      void warmWasmTtsIfNeeded(resolveVoiceGender(getEffectiveVoiceId()));
      if (
        pendingRetryEventRef.current &&
        !retryProcessingRef.current &&
        retryModeRef.current
      ) {
        void retryPendingRetryEventRef.current();
      }
    };
    const handleOffline = () => {
      automationRuntimeRef.current?.dispatch({
        type: "NETWORK",
        online: false,
      });
    };
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      mountedRef.current = false;
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("pagehide", handlePageHide);
      document.removeEventListener("viread:android-background", handlePageHide);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      setActiveVoiceSession(null);
      automationRuntimeRef.current?.dispatch({ type: "SESSION_END" });
      automationRuntimeRef.current?.dispose();
      automationRuntimeRef.current = null;
      releaseMicrophone();
    };
  }, [releaseMicrophone, sessionId]);

  useEffect(() => {
    let cancelled = false;
    let controller: AbortController | null = null;
    let hostedLocalUnconfigured = false;

    const probeVoiceStatus = () => {
      controller?.abort();
      controller = new AbortController();
      const signal = controller.signal;
      void fetchVoiceEngineHealth(signal).then((health) => {
        if (cancelled || signal.aborted) return;
        if (!health) {
          if (getActiveSessionVoiceLock()?.sessionId !== sessionId) {
            lockSessionVoice(sessionId);
          }
          return;
        }
        hostedLocalUnconfigured = isPermanentlyHostedLocalUnconfigured(health);
        const policy = getVoicePolicyPreferences();
        const sttAllowsFallback =
          policy.providerMode === "local_with_google_fallback" &&
          policy.allowGoogleSttFallback;
        const ttsAllowsFallback =
          policy.providerMode === "local_with_google_fallback" &&
          policy.allowGoogleTtsFallback;
        const localSttDown = !health.local.available || !health.local.stt_ready;
        const localTtsDown = !health.local.available || !health.local.tts_ready;

        const currentStatus = getVoiceEngineStatus();
        const currentSttTier = currentStatus.stt.tier;
        const currentTtsSnap = currentStatus.tts;
        const wasmSupported = detectBrowserWasmSttSupport().supported;
        if (!sttAllowsFallback) {
          if (wasmSupported && getBrowserWasmSttClient().isReady()) {
            recordSttEngineUsage({
              provider: "wasm",
              fallbackUsed: false,
              fallbackReason: null,
            });
          }
        } else if (localSttDown) {
          if (currentSttTier === "browser_wasm" && wasmSupported) {
            // Preserve active Tier-2 on-device Browser WASM STT; never clobber it back to local/browser.
          } else if (wasmSupported && !isAndroidNativeSpeechAvailable()) {
            // Strict Offline-First STT priority: prefer On-Device WASM BEFORE
            // Cloud Google / Browser Web Speech. Under `local_only` before reading
            // begins, keep the mount badge honestly at `"idle"` while Browser WASM
            // pre-initializes silently in the background and switches to
            // `browser_wasm` as soon as the child actually begins reading.
            if (sttAllowsFallback) {
              recordSttEngineUsage({
                provider: "wasm",
                fallbackUsed: true,
                fallbackReason: "LOCAL_STT_UNAVAILABLE",
              });
            }
          } else if (sttAllowsFallback) {
            const useGoogleStt =
              health.google.stt_configured && !health.google.stt_cooldown;
            const useElevenLabsStt = Boolean(
              health.elevenlabs?.stt_configured &&
              !health.elevenlabs?.stt_cooldown,
            );
            const hasNativeWebSpeech =
              typeof window !== "undefined" &&
              Boolean(
                (window as unknown as { SpeechRecognition?: unknown })
                  .SpeechRecognition ||
                (window as unknown as { webkitSpeechRecognition?: unknown })
                  .webkitSpeechRecognition,
              );
            recordSttEngineUsage({
              provider: isAndroidNativeSpeechAvailable()
                ? "android_native"
                : useGoogleStt
                  ? "google"
                  : useElevenLabsStt
                    ? "elevenlabs"
                    : hasNativeWebSpeech
                      ? "browser"
                      : wasmSupported
                        ? "wasm"
                        : "browser",
              fallbackUsed: true,
              fallbackReason: "LOCAL_STT_UNAVAILABLE",
            });
          }
          if (wasmSupported && !isAndroidNativeSpeechAvailable()) {
            void getBrowserWasmSttClient()
              .init()
              .catch(() => undefined);
          }
        } else {
          recordSttEngineUsage({
            provider: "local",
            fallbackUsed: false,
            fallbackReason: null,
          });
        }

        if (requiresDeviceTeacherVoice()) {
          void warmWasmTtsIfNeeded(undefined, health);
          return;
        }
        if (localTtsDown) {
          void warmWasmTtsIfNeeded(
            resolveVoiceGender(getEffectiveVoiceId()),
            health,
          );
        }

        const ttsUsingCachedAudio =
          currentTtsSnap.tier === "catalog_cache" ||
          currentTtsSnap.tier === "browser_wasm" ||
          currentTtsSnap.provider === "precomputed_cache";

        if (ttsAllowsFallback && localTtsDown) {
          const useGoogleTts =
            health.google.tts_configured && !health.google.tts_cooldown;
          const useElevenLabsTts = Boolean(
            health.elevenlabs?.tts_configured &&
            !health.elevenlabs?.tts_cooldown,
          );
          const activeLock = getActiveSessionVoiceLock();
          if (useGoogleTts) {
            const googleVoiceId = mapLocalVoiceToGoogleBackup(
              activeLock?.voiceId ?? getEffectiveVoiceId(),
              activeLock?.region ?? policy.region,
            );
            // Lock directly to the configured Google voice (or resync server-side
            // lock when transitioning from local -> Google before any utterance)
            // so every turn stays consistent ("Một buổi, một giọng") with zero 409.
            if (!activeLock || activeLock.sessionId !== sessionId) {
              lockSessionVoice(sessionId, {
                voiceId: googleVoiceId,
              });
            } else if (
              activeLock.provider === "local" &&
              (getSessionVoiceAudit(sessionId).length === 0 ||
                hasPendingSessionVoiceSwitch(sessionId))
            ) {
              lockSessionVoice(sessionId, {
                voiceId: googleVoiceId,
                forceUpdate: true,
              });
              if (typeof voiceStudio.updateSessionVoiceLock === "function") {
                void voiceStudio
                  .updateSessionVoiceLock({
                    sessionId,
                    voiceId: googleVoiceId,
                  })
                  .catch(() => undefined);
              }
            }
            if (!ttsUsingCachedAudio) {
              recordTtsEngineUsage({
                provider: "google",
                fallbackUsed: true,
                fallbackReason: "LOCAL_TTS_UNAVAILABLE",
                voiceId: googleVoiceId,
                voiceGender: resolveVoiceGender(googleVoiceId),
              });
            }
          } else if (useElevenLabsTts) {
            if (!activeLock || activeLock.sessionId !== sessionId) {
              lockSessionVoice(sessionId);
            }
            const resolvedLock = getActiveSessionVoiceLock();
            if (!ttsUsingCachedAudio) {
              recordTtsEngineUsage({
                provider: "elevenlabs",
                fallbackUsed: true,
                fallbackReason: "LOCAL_TTS_UNAVAILABLE",
                voiceId: resolvedLock?.voiceId ?? null,
                voiceGender: resolveVoiceGender(resolvedLock?.voiceId),
              });
            }
          } else {
            if (!activeLock || activeLock.sessionId !== sessionId) {
              lockSessionVoice(sessionId);
            }
          }
        } else {
          if (getActiveSessionVoiceLock()?.sessionId !== sessionId) {
            lockSessionVoice(sessionId);
          }
          if (!ttsUsingCachedAudio && !localTtsDown) {
            const activeLock = getActiveSessionVoiceLock();
            const resolvedVoiceId =
              activeLock?.voiceId ?? getEffectiveVoiceId();
            recordTtsEngineUsage({
              provider: "local",
              fallbackUsed: false,
              fallbackReason: null,
              voiceId: resolvedVoiceId,
              voiceGender: resolveVoiceGender(resolvedVoiceId),
            });
          }
        }
      });
    };

    probeVoiceStatus();
    const unsubscribe = subscribeVoicePolicy(() => {
      if (retryModeRef.current) setManualRetry(needsManualRetry());
      if (!canSendSpeech()) cancelExternalRetryOnPolicyChange();
      probeVoiceStatus();
    });
    const recoveryTimer =
      typeof window !== "undefined"
        ? window.setInterval(() => {
            if (hostedLocalUnconfigured) {
              // On hosted Vercel (`LOCAL_VOICE_UNCONFIGURED`), local worker will
              // never spontaneously appear — never poll/clobber badges every 45s.
              return;
            }
            const status = getVoiceEngineStatus();
            const routingHealth = getVoiceEngineHealthForRouting();
            const localDegraded = Boolean(
              routingHealth &&
              (!routingHealth.local.available ||
                !routingHealth.local.stt_ready ||
                !routingHealth.local.tts_ready),
            );
            if (
              status.stt.fallbackUsed ||
              status.tts.fallbackUsed ||
              localDegraded
            ) {
              probeVoiceStatus();
            }
          }, 45_000)
        : null;

    return () => {
      cancelled = true;
      controller?.abort();
      unsubscribe();
      if (recoveryTimer !== null && typeof window !== "undefined") {
        window.clearInterval(recoveryTimer);
      }
    };
  }, [sessionId, voiceStudio]);

  useEffect(() => {
    if (
      !scheduledCapture ||
      !sameReadingPassage(scheduledCapture.page, pageRef.current)
    )
      return;
    const intent = micIntent.current;
    if (scheduledCapture.seconds > 0) {
      const timer = setTimeout(() => {
        if (mountedRef.current && intent === micIntent.current) {
          setCountdown((c) =>
            c === scheduledCapture ? { ...c, seconds: c.seconds - 1 } : c,
          );
        }
      }, 1000);
      return () => clearTimeout(timer);
    }
    let cancelled = false;
    const settleCountdown = (ok: boolean) => {
      if (cancelled || !mountedRef.current || intent !== micIntent.current)
        return;
      setCountdown(null);
      setIsMicRecording(ok && isListeningActiveRef.current);
    };
    const startTimer = window.setTimeout(() => {
      if (cancelled || !mountedRef.current || intent !== micIntent.current)
        return;
      void startListeningRef
        .current()
        .then(settleCountdown, () => settleCountdown(false));
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(startTimer);
    };
  }, [scheduledCapture, sessionId]);

  useEffect(() => {
    if (!page) return;

    pageWordsByRevisionRef.current.set(
      `${page.page_id}:${page.page_revision_id}`,
      page.words,
    );

    page.words.forEach((word, index) => {
      wordTextByIdRef.current.set(word.word_id, word.text);

      pageWordContextRef.current.set(word.word_id, {
        pageId: page.page_id,
        pageRevisionId: page.page_revision_id,
        pageNumber: page.page_number,
        wordIndex: word.word_index ?? index,
        text: word.text,
      });
    });

    // Keep URL ?pageId= synchronized when turning pages so reload/resume stays on the active page.
    if (typeof window !== "undefined" && window.history?.replaceState) {
      try {
        const url = new URL(window.location.href);
        if (url.searchParams.get("pageId") !== page.page_id) {
          url.searchParams.set("pageId", page.page_id);
          window.history.replaceState(
            window.history.state,
            "",
            `${url.pathname}${url.search}${url.hash}`,
          );
        }
      } catch {
        // Ignore history restrictions in non-standard test environments
      }
    }
  }, [page]);

  const offlineIdentityRef = useRef({
    parentAccountId: activeParentAccountId,
    childProfileId: activeChildProfileId,
    knownChild: appStore?.validatedSelectedChild ?? null,
  });
  useEffect(() => {
    offlineIdentityRef.current = {
      parentAccountId: activeParentAccountId,
      childProfileId: activeChildProfileId,
      knownChild: appStore?.validatedSelectedChild ?? null,
    };
  }, [
    activeChildProfileId,
    activeParentAccountId,
    appStore?.validatedSelectedChild,
  ]);

  const readingChildId =
    loadState.status === "ready"
      ? loadState.data.child.id
      : activeChildProfileId;
  useEffect(() => {
    if (!activeParentAccountId || !activeCacheBookId) return;
    return watchReadingReturn(
      activeParentAccountId,
      activeCacheBookId,
      () => {
        const selected = pageProgressRef.current?.pages;
        if (selected?.length) return selected;
        const displayed = pageRef.current;
        return displayed ? [displayed] : [];
      },
      readingChildId,
    );
  }, [activeParentAccountId, activeCacheBookId, readingChildId]);
  useEffect(() => {
    // Khi kết nối trở lại, đọc tài khoản và hồ sơ đang hoạt động tại thời điểm gửi để chỉ
    // đồng bộ hàng đợi của đúng bé.
    return installOfflineOutboxReconnectAutoDrain(() => ({
      parentAccountId:
        offlineSessionCtxRef.current?.parentAccountId ?? activeParentAccountId,
      childProfileId:
        offlineSessionCtxRef.current?.childProfileId ?? readingChildId,
    }));
  }, [readingChildId, activeParentAccountId]);

  useEffect(() => {
    let active = true;
    let releaseEdition: (() => void) | undefined;
    // Dùng gói đã tải và thông tin phiên lưu trên thiết bị để dựng lại trang, phạm vi đọc
    // và dữ liệu bé khi không lấy được phiên trực tuyến.
    async function tryHydrateFromOfflinePack(): Promise<boolean> {
      const queryBookId =
        typeof window !== "undefined"
          ? new URLSearchParams(window.location.search).get("bookId")
          : null;
      const identity = offlineIdentityRef.current;
      const offlineBootstrap = await resolveOfflineReadingSessionFallback({
        sessionId,
        initialPageId,
        queryBookId,
        parentAccountId: identity.parentAccountId,
        childProfileId: identity.childProfileId,
        knownChild: identity.knownChild,
      });
      if (!offlineBootstrap) return false;
      const { parentAccountId, loadedPack } = offlineBootstrap.context;
      if (
        !active ||
        navigator.onLine !== false ||
        identity.parentAccountId !==
          offlineIdentityRef.current.parentAccountId ||
        identity.childProfileId !== offlineIdentityRef.current.childProfileId ||
        !hasCurrentEdition(
          parentAccountId,
          loadedPack.book.id,
          loadedPack.edition,
        )
      ) {
        releaseOfflineImages(loadedPack.pages);
        return false;
      }
      const detach = watchOpenedEdition(
        parentAccountId,
        loadedPack.book.id,
        closeEdition,
        loadedPack.edition,
      );
      releaseEdition?.();
      releaseEdition = () => {
        detach();
        releaseOfflineImages(loadedPack.pages);
      };
      offlineSessionCtxRef.current = offlineBootstrap.context;
      sessionStartedAtRef.current = Date.now();
      setIsOfflinePackMode(true);
      bindReader(offlineBootstrap.child.id);
      hydrateTeacherVoiceFromChildProfile(offlineBootstrap.child, {
        readingSessionId: sessionId,
      });
      setPage(offlineBootstrap.currentPage);
      setPageProgress(offlineBootstrap.pageProgress);
      setPageNavigationError(null);
      if (!sameReadingPassage(pageRef.current, offlineBootstrap.currentPage))
        setCurrentWordId(
          offlineBootstrap.currentPage.words[0]?.word_id ?? null,
        );
      setCanonicalState("PAGE_READY");
      setLoadState({
        status: "ready",
        data: {
          book: offlineBootstrap.book,
          child: offlineBootstrap.child,
          completion: offlineBootstrap.completion,
        },
      });
      return true;
    }

    async function load() {
      try {
        if (typeof navigator !== "undefined" && navigator.onLine === false) {
          const loadedOffline = await tryHydrateFromOfflinePack();
          if (loadedOffline) return;
          if (active) setLoadState({ status: "error" });
          return;
        }
        // Check session access first (Wave 1) so rejected/404 sessions never
        // fetch page contents, then run all 6 session-dependent lookups in parallel (Wave 2).
        // Lấy phiên trước để xác định quyền truy cập, sách và hồ sơ bé. Sau đó mới có thể
        // tải trang, vị trí và lịch sử luyện của cùng phiên.
        const openingChildId = offlineIdentityRef.current.childProfileId;
        const session = await services.readingService.get(sessionId);
        if (!active) return;
        bindReader(session.child_id);
        const currentChildId = offlineIdentityRef.current.childProfileId;
        if (
          currentChildId &&
          currentChildId !== openingChildId &&
          currentChildId !== session.child_id
        )
          return;
        const openingOwner = offlineIdentityRef.current.parentAccountId;
        if (openingOwner) {
          // A second tab can receive a refusal while the current page,
          // book and progress requests are still in flight.
          releaseEdition = watchOpenedEdition(
            openingOwner,
            session.book_id,
            () => {
              active = false;
              closeEdition();
            },
          );
        }
        sessionStartedAtRef.current = Date.parse(session.started_at);
        const needsInitialCompletion =
          initialUiState === "complete" ||
          session.state === "FINISHED" ||
          session.state === "ABORTED";
        const [
          currentPage,
          initialProgress,
          practice,
          book,
          child,
          completion,
        ] = await Promise.all([
          withCurrentAccess(
            openingOwner,
            session.book_id,
            services.readingService.getCurrentPage(sessionId),
          ),
          services.readingService.getPageProgress(sessionId),
          (
            services.readingService.getPracticeState?.(sessionId) ??
            Promise.resolve(null)
          ).catch(() => null),
          withCurrentAccess(
            openingOwner,
            session.book_id,
            services.bookService.get(session.book_id),
          ),
          services.childService.get(session.child_id),
          needsInitialCompletion
            ? services.readingService.getCompletionSummary(sessionId)
            : Promise.resolve(null),
        ]);

        // Server-side progress is authoritative on reload. A stale pageId query
        // must not reset a session that was already advanced to another page.
        const requestedPageIsOutsideRange =
          Boolean(initialPageId) &&
          !initialProgress.pages.some((item) => item.page_id === initialPageId);

        if (!active) return;

        if (
          (openingOwner &&
            openingOwner !== offlineIdentityRef.current.parentAccountId) ||
          book.id !== session.book_id ||
          child.id !== session.child_id
        ) {
          closeEdition();
          return;
        }
        const hydratedChildVoice = hydrateTeacherVoiceFromChildProfile(child, {
          readingSessionId: sessionId,
          syncActiveServerSessionLock:
            typeof voiceStudio.updateSessionVoiceLock === "function"
              ? (lockInput) => voiceStudio.updateSessionVoiceLock!(lockInput)
              : undefined,
        });
        if (
          hydratedChildVoice &&
          getSessionVoiceAudit(sessionId).length === 0
        ) {
          lockSessionVoice(sessionId, {
            voiceId: hydratedChildVoice.voiceId,
            speed: hydratedChildVoice.speed,
            forceUpdate: true,
          });
        }

        // Khôi phục điểm lần đầu từ từng trang đã chốt. Lưu lại mã các trang này để thao
        // tác kết thúc sau khi tải lại không chấm lần nữa.
        if (
          practice &&
          (practice.pages.length > 0 || practice.legacy_evidence_present)
        ) {
          correctWordIdsRef.current.clear();
          mispronouncedWordIdsRef.current.clear();
          skippedWordIdsRef.current.clear();
          retryWordsByIdRef.current.clear();
          retryResolvedKeysRef.current.clear();
          assistedMatchesRef.current.clear();
          parentTurnWordIdsRef.current.clear();
          modeledRetryKeysRef.current.clear();
          retrySupportByKeyRef.current.clear();
          repeatedWordIdsRef.current.clear();
          hesitationWordIdsRef.current.clear();
          const inlineCorrections = new Set<string>();
          const selfCorrected = new Set<string>();
          const unresolved = new Set<string>();
          for (const savedPage of practice.pages) {
            savedInitialPagesRef.current.add(
              `${savedPage.page_id}:${savedPage.page_revision_id}`,
            );
            for (const word of savedPage.initial_assessment) {
              wordTextByIdRef.current.set(word.word_id, word.text);
              if (word.assisted) assistedMatchesRef.current.add(word.word_id);
              if (word.repeated) repeatedWordIdsRef.current.add(word.word_id);
              if (word.hesitated)
                hesitationWordIdsRef.current.add(word.word_id);
              if (word.status === "CORRECT") {
                correctWordIdsRef.current.add(word.word_id);
                if (word.self_corrected) inlineCorrections.add(word.word_id);
              }
              if (word.status === "MISPRONUNCIATION")
                mispronouncedWordIdsRef.current.add(word.word_id);
              if (word.status === "OMISSION")
                skippedWordIdsRef.current.add(word.word_id);
              if (
                word.status === "MISPRONUNCIATION" ||
                word.status === "OMISSION"
              )
                retryWordsByIdRef.current.set(word.word_id, {
                  word_id: word.word_id,
                  page_id: savedPage.page_id,
                  page_revision_id: savedPage.page_revision_id,
                  page_number: savedPage.page_number,
                  word_index: word.word_index,
                  text: word.text,
                  original_status: word.status,
                });
            }
          }
          // Khôi phục số lượt đã chấm, số lần sai và tình trạng tự sửa riêng cho từng từ
          // trước khi tạo danh sách cần luyện tiếp.
          for (const word of practice.words) {
            const key = `${sessionId}:${word.page_id}:${word.page_revision_id}:${word.word_id}`;
            retryIncorrectCountsRef.current.set(
              key,
              word.incorrect_retry_count,
            );
            retryEvaluatedCountsRef.current.set(key, word.retry_attempt_count);
            if (word.resolution_status !== "RETRYING")
              retryResolvedKeysRef.current.add(key);
            if (word.resolution_status === "SELF_CORRECTED")
              selfCorrected.add(word.word_id);
            if (word.resolution_status === "ASSISTED")
              assistedMatchesRef.current.add(word.word_id);
            if (word.resolution_status === "UNRESOLVED")
              unresolved.add(word.word_id);
          }
          frozenPageAssessmentsRef.current = practice.pages.map((saved) => ({
            ...saved,
            segments: [saved.transcript],
            words: [],
            initial_assessment: saved.initial_assessment.map((word) => ({
              word_id: word.word_id,
              status: word.status,
              ...(word.assisted ? { assisted: true as const } : {}),
              ...(word.self_corrected ? { self_corrected: true as const } : {}),
              ...(word.repeated && { repeated: true }),
              ...(word.hesitated && { hesitated: true }),
            })),
          }));
          transcriptsListRef.current = practice.pages.map(
            (saved) => saved.transcript,
          );
          initialAssessmentPreparedRef.current = true;
          setCorrectWordIds(new Set(correctWordIdsRef.current));
          setMispronouncedWordIds(new Set(mispronouncedWordIdsRef.current));
          setSkippedWordIds(new Set(skippedWordIdsRef.current));
          setRetryConfirmedWordIds(selfCorrected);
          setHasAssistedRetry(
            practice.words.some(
              (word) => word.resolution_status === "ASSISTED",
            ),
          );
          setAssistedWordIds(new Set(assistedMatchesRef.current));
          inlineSelfCorrectedWordIdsRef.current = inlineCorrections;
          setInlineSelfCorrectedWordIds(inlineCorrections);
          setRepeatedWordIds(new Set(repeatedWordIdsRef.current));
          setHesitationWordIds(new Set(hesitationWordIdsRef.current));
          setUnresolvedRetryWordIds(unresolved);
          // Stored UNCERTAIN includes every unassessed word. Only a live
          // capture with a known cursor can place a word-specific marker.
          setUncertainWordIds(new Set());
          const candidates = sortRetryWordRecords(
            retryWordsByIdRef.current.values(),
          )
            .filter(
              (word) =>
                !retryResolvedKeysRef.current.has(
                  `${sessionId}:${word.page_id}:${word.page_revision_id}:${word.word_id}`,
                ),
            )
            .map((word): RetryWordCandidate => ({
              wordId: word.word_id,
              pageId: word.page_id,
              pageRevisionId: word.page_revision_id,
              pageNumber: word.page_number,
              wordIndex: word.word_index,
              text: word.text,
              contextPhrase: word.text,
              originalStatus: word.original_status,
            }));
          retryCandidatesRef.current = candidates;
          setRetryCandidates(candidates);
          if (session.state !== "FINISHED" && session.state !== "ABORTED") {
            setUiState("reading");
            setRetryPrompt(candidates.length > 0);
            setConfirmFinish(candidates.length === 0);
            setLatestTranscript(t("session.restoredSessionNotice"));
          }
        }
        if (session.state === "FINISHED" || session.state === "ABORTED") {
          setSessionSummary(completion);
          setUiState(
            session.state === "FINISHED" &&
              initialUiState !== "complete" &&
              hasPendingReadingReview(sessionId)
              ? "preparing-questions"
              : "complete",
          );
        }

        // Ưu tiên vị trí trên máy chủ khi mở lại phiên. Đường dẫn cũ có thể còn trỏ tới
        // trang mà bé đã đọc qua trên thiết bị khác.
        setPage(currentPage);
        setPageProgress(initialProgress);
        setPageNavigationError(
          requestedPageIsOutsideRange
            ? t("session.outOfRangePageRestored")
            : null,
        );
        if (!sameReadingPassage(pageRef.current, currentPage))
          setCurrentWordId(currentPage.words[0]?.word_id ?? null);
        setCanonicalState(session.state);
        offlineSessionCtxRef.current = null;
        setIsOfflinePackMode(false);
        const currentParentAccountId =
          offlineIdentityRef.current.parentAccountId;
        if (currentParentAccountId) {
          releaseEdition ??= watchOpenedEdition(
            currentParentAccountId,
            book.id,
            closeEdition,
          );
          // Lưu liên kết giữa mã phiên, tài khoản, bé và gói sách. Nếu bị mất mạng, thiết
          // bị còn biết các trang thuộc phạm vi đã chọn.
          void saveOfflineSessionDescriptor({
            parentAccountId: currentParentAccountId,
            childProfileId: child.id,
            sessionId,
            clientSessionId: outboxSessionId,
            bookId: book.id,
            child,
            startPageId: initialProgress.start_page_id,
            endPageId: initialProgress.end_page_id,
            currentPageId: currentPage.page_id,
            pageRevisions: initialProgress.pages.map(
              ({ page_id, page_revision_id }) => ({
                page_id,
                page_revision_id,
              }),
            ),
          }).catch(() => undefined);
        }
        setLoadState({
          status: "ready",
          data: {
            book,
            child,
            completion: completion ?? EMPTY_COMPLETION_SUMMARY,
          },
        });
      } catch (error) {
        const isExplicitNotFound =
          isServiceError(error) && error.code === "RESOURCE_NOT_FOUND";
        // Never bypass a server decision with a downloaded copy. Only a
        // connection lost during this request may resume the same session.
        if (
          active &&
          isServiceError(error) &&
          error.status === 0 &&
          error.code === "NETWORK_ERROR" &&
          navigator.onLine === false
        ) {
          const recoveredOffline = await tryHydrateFromOfflinePack().catch(
            () => false,
          );
          if (recoveredOffline) return;
        }
        if (active) {
          setLoadState({
            status: isExplicitNotFound ? "not-found" : "error",
          });
        }
      }
    }

    void load();
    return () => {
      active = false;
      releaseEdition?.();
    };
  }, [
    bindReader,
    closeEdition,
    initialPageId,
    initialUiState,
    loadKey,
    outboxSessionId,
    services,
    sessionId,
    t,
    voiceStudio,
  ]);

  useEffect(() => {
    if (loadState.status !== "ready") return;
    return services.readingSocketAdapter.subscribe(
      sessionId,
      setCanonicalState,
    );
  }, [loadState.status, services.readingSocketAdapter, sessionId]);

  const upcomingPage =
    pageProgress?.persisted && pageProgress.current_page_id === page?.page_id
      ? pageProgress.pages[pageProgress.current_index + 1]
      : undefined;
  const upcomingPageId = upcomingPage?.page_id;
  const upcomingRevisionId = upcomingPage?.page_revision_id;
  useEffect(() => {
    if (
      loadState.status !== "ready" ||
      !upcomingPageId ||
      !upcomingRevisionId ||
      offlineSessionCtxRef.current ||
      !services.pageMatchService.prefetchPage
    ) {
      return;
    }
    const controller = new AbortController();
    const entry = { sessionId, page: null as ReadingPageDTO | null };
    nextPagePrefetchRef.current = entry;
    void services.pageMatchService
      .prefetchPage(
        sessionId,
        upcomingPageId,
        upcomingRevisionId,
        controller.signal,
      )
      .then((result) => {
        if (!controller.signal.aborted) entry.page = result;
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
      if (nextPagePrefetchRef.current === entry)
        nextPagePrefetchRef.current = null;
    };
  }, [
    loadState.status,
    services.pageMatchService,
    sessionId,
    upcomingPageId,
    upcomingRevisionId,
  ]);

  useEffect(() => {
    if (
      loadState.status !== "ready" ||
      uiState !== "page-turn" ||
      !page ||
      !pageProgress
    ) {
      return;
    }

    const nextPage = pageProgress.pages[pageProgress.current_index + 1];
    // The final-page message and disabled Next button are rendered from
    // pageProgress; do not set state synchronously inside this effect.
    if (!nextPage) return;

    let active = true;
    const loadNextPage = async () => {
      const offline = offlineSessionCtxRef.current;
      if (offline) {
        const navigation = buildOfflineNavigatedProgress(
          pageProgress,
          offline.loadedPack,
          nextPage.page_id,
        );
        if (!navigation) throw new Error("Offline page missing from pack");
        return { page: navigation.nextPage, progress: navigation.nextProgress };
      }
      const prepared = nextPagePrefetchRef.current;
      if (services.pageMatchService.selectPageWithProgress) {
        return services.pageMatchService.selectPageWithProgress(
          sessionId,
          nextPage.page_id,
          prepared?.sessionId === sessionId ? prepared : undefined,
        );
      }
      const matched = await services.pageMatchService.selectPage(
        sessionId,
        nextPage.page_id,
      );
      return {
        page: matched,
        progress: await services.readingService.getPageProgress(sessionId),
      };
    };
    void loadNextPage()
      .then(({ page: matchedPage, progress }) => {
        if (!active) return;
        setPreviewSnapshot(null);
        setLatestTranscript(null);
        setComparisonResult(null);
        setPage(matchedPage);
        setPageProgress(progress);
        setPageNavigationError(null);
        // Continue an existing reading capture, never start one merely because
        // an idle page was marked complete. Wait for the new alignment effect.
        if (resumeCaptureAfterPageTurnRef.current)
          setCountdown({ page: matchedPage, seconds: 0 });
        resumeCaptureAfterPageTurnRef.current = false;
        setCurrentWordId(matchedPage.words[0]?.word_id ?? null);
        setCanonicalState("LISTENING");
        setUiState("reading");
      })
      .catch(() => {
        if (!active) return;
        setPageNavigationError(t("session.nextPageFailed"));
        setUiState("reading");
      });

    return () => {
      active = false;
    };
  }, [
    loadState,
    page,
    pageProgress,
    services.pageMatchService,
    services.readingService,
    sessionId,
    t,
    uiState,
  ]);

  function syncLineLocation(
    activePage: ReadingPageDTO,
    snapshot: RealtimeAlignmentSnapshot,
  ) {
    const runtime = automationRuntimeRef.current;
    if (
      !runtime ||
      runtime.getState().choosingLine === Boolean(snapshot.lineChoice)
    )
      return;
    runtime.dispatch({
      type: "LINE_LOCATION",
      pageId: activePage.page_id,
      revisionId: activePage.page_revision_id,
      runId: runtime.getState().runId,
      currentWordId: snapshot.currentWordId,
      waiting: Boolean(snapshot.lineChoice),
    });
  }

  function applyRealtimeSnapshot(
    engine: RealtimeAlignmentEngine,
    snapshot: RealtimeAlignmentSnapshot,
  ) {
    // Tutor callbacks live across page turns. Only the current engine can
    // update the active revision, even when a previous capture drains late.
    const activePage = pageRef.current;
    if (
      !activePage ||
      engine !== alignmentEngineRef.current ||
      completedPageAssessmentsRef.current.has(
        `${activePage.page_id}:${activePage.page_revision_id}`,
      )
    )
      return;
    // Đây là kết quả đã xác nhận, không phải preview.
    syncLineLocation(activePage, snapshot);
    setLinePrompt(
      snapshot.lineChoice
        ? { page: activePage, engine, choice: snapshot.lineChoice }
        : null,
    );
    const nextCorrectIds = new Set(correctWordIdsRef.current);
    const nextMispronouncedIds = new Set(mispronouncedWordIdsRef.current);
    const nextSkippedIds = new Set(skippedWordIdsRef.current);
    const nextRepeatedIds = new Set(repeatedWordIdsRef.current);
    const nextHesitationIds = new Set(hesitationWordIdsRef.current);

    for (const word of snapshot.statusByWordId.values()) {
      const retryItem = retryWordsByIdRef.current.get(word.wordId);
      const retryContext = pageWordContextRef.current.get(word.wordId);

      switch (word.status) {
        case "MATCH":
          if (parentTurnWordIdsRef.current.has(word.wordId)) break;
          if (helpedWordIdsRef.current.has(word.wordId)) {
            // Preserve a real earlier error. A match after help is neither
            // an independent success nor evidence of an omitted word.
            assistedMatchesRef.current.add(word.wordId);
            nextCorrectIds.delete(word.wordId);
            break;
          }
          nextCorrectIds.add(word.wordId);
          nextMispronouncedIds.delete(word.wordId);
          nextSkippedIds.delete(word.wordId);

          // Đọc đúng trong lượt đầu thì không cần retry.
          retryWordsByIdRef.current.delete(word.wordId);
          break;

        case "UNCERTAIN":
          // Leave a weak contrast ungraded. Do not overwrite earlier,
          // independent evidence or create a persistent difficult word.
          break;

        case "SUBSTITUTE":
          assistedMatchesRef.current.delete(word.wordId);
          nextMispronouncedIds.add(word.wordId);
          nextCorrectIds.delete(word.wordId);
          nextSkippedIds.delete(word.wordId);

          if (retryContext) {
            retryWordsByIdRef.current.set(word.wordId, {
              word_id: word.wordId,
              page_id: retryContext.pageId,
              page_revision_id: retryContext.pageRevisionId,
              page_number: retryContext.pageNumber,
              word_index: retryContext.wordIndex,
              text: retryContext.text,
              original_status: "MISPRONUNCIATION",
            });
          } else if (retryItem) {
            retryWordsByIdRef.current.set(word.wordId, {
              ...retryItem,
              original_status: "MISPRONUNCIATION",
            });
          }
          break;

        case "DELETE":
          assistedMatchesRef.current.delete(word.wordId);
          nextSkippedIds.add(word.wordId);
          nextCorrectIds.delete(word.wordId);
          nextMispronouncedIds.delete(word.wordId);

          if (retryContext) {
            retryWordsByIdRef.current.set(word.wordId, {
              word_id: word.wordId,
              page_id: retryContext.pageId,
              page_revision_id: retryContext.pageRevisionId,
              page_number: retryContext.pageNumber,
              word_index: retryContext.wordIndex,
              text: retryContext.text,
              original_status: "OMISSION",
            });
          } else if (retryItem) {
            retryWordsByIdRef.current.set(word.wordId, {
              ...retryItem,
              original_status: "OMISSION",
            });
          }
          break;

        case "REPEATED":
          nextRepeatedIds.add(word.wordId);
          break;
      }
    }

    for (const id of snapshot.repeatedWordIds) {
      nextRepeatedIds.add(id);
    }

    for (const id of snapshot.hesitationWordIds) {
      nextHesitationIds.add(id);
    }
    const corrections = [
      ...(snapshot.selfCorrectedSlipWordIds ?? []),
      ...(snapshot.correctedWordIds ?? []),
    ].filter(
      (id) =>
        nextCorrectIds.has(id) &&
        !inlineSelfCorrectedWordIdsRef.current.has(id),
    );
    if (corrections.length > 0) {
      const nextCorrections = new Set([
        ...inlineSelfCorrectedWordIdsRef.current,
        ...corrections,
      ]);
      inlineSelfCorrectedWordIdsRef.current = nextCorrections;
      setInlineSelfCorrectedWordIds(nextCorrections);
    }

    correctWordIdsRef.current = nextCorrectIds;
    mispronouncedWordIdsRef.current = nextMispronouncedIds;
    skippedWordIdsRef.current = nextSkippedIds;
    repeatedWordIdsRef.current = nextRepeatedIds;
    hesitationWordIdsRef.current = nextHesitationIds;

    setAssistedWordIds(
      new Set([...assistedMatchesRef.current, ...parentTurnWordIdsRef.current]),
    );
    const nextFailedWords = new Set<string>();

    for (const id of nextMispronouncedIds) {
      const word = wordTextByIdRef.current.get(id);
      if (word) nextFailedWords.add(word);
    }

    failedWordsSetRef.current = nextFailedWords;

    setUncertainWordIds((previous) => {
      let next: Set<string> | undefined;
      for (const { wordId, status } of snapshot.statusByWordId.values()) {
        const unclear =
          status === "UNCERTAIN" &&
          !nextCorrectIds.has(wordId) &&
          !nextMispronouncedIds.has(wordId) &&
          !nextSkippedIds.has(wordId);
        if (unclear === previous.has(wordId)) continue;
        next ??= new Set(previous);
        if (unclear) next.add(wordId);
        else next.delete(wordId);
      }
      return next ?? previous;
    });
    setCorrectWordIds(nextCorrectIds);
    setMispronouncedWordIds(nextMispronouncedIds);
    setSkippedWordIds(nextSkippedIds);
    setRepeatedWordIds(nextRepeatedIds);
    setHesitationWordIds(nextHesitationIds);

    manualSelectedWordRef.current = null;
    setCurrentWordId(snapshot.currentWordId);

    const nextSpokenWords = new Set(spokenWordsSetRef.current);

    for (const word of snapshot.spokenWords) {
      nextSpokenWords.add(word);
    }

    spokenWordsSetRef.current = nextSpokenWords;
    setSpokenWords(nextSpokenWords);
  }

  function selectReadingLine(wordId: string) {
    if (
      !linePrompt ||
      linePrompt.page !== pageRef.current ||
      linePrompt.engine !== alignmentEngineRef.current ||
      retryModeRef.current ||
      !mountedRef.current ||
      uiStateRef.current !== "reading" ||
      completedPageAssessmentsRef.current.has(
        `${linePrompt.page.page_id}:${linePrompt.page.page_revision_id}`,
      )
    )
      return;
    const { engine, choice, page: activePage } = linePrompt;
    const before = engine.getSnapshot();
    if (before.lineChoice !== choice) return;
    const scored = engine.chooseLine(choice, wordId);
    if (scored.lineChoice) return;
    applyRealtimeSnapshot(engine, scored);
    const runtime = automationRuntimeRef.current;
    if (runtime)
      publishPassageProgress(
        runtime,
        activePage,
        before,
        scored,
        runtime.getState().runId,
      );
    // Choosing a line must never restart a mic that the child paused.
    if (isListeningActiveRef.current)
      void autoCompletePageAfterFinalWordRef.current(scored);
  }

  function applyPreviewSnapshot(snapshot: RealtimeAlignmentSnapshot) {
    // Không ghi preview vào các ref hoặc cursor chính thức.
    setPreviewSnapshot(snapshot);
  }

  function markCaptureUncertain(
    engine: RealtimeAlignmentEngine | null,
    targetPage: ReadingPageDTO | null,
  ) {
    if (
      !engine ||
      !targetPage ||
      completedPageAssessmentsRef.current.has(
        `${targetPage.page_id}:${targetPage.page_revision_id}`,
      )
    )
      return;
    engine.markUncertain();
    const cursor = engine.getSnapshot().currentWordId;
    if (cursor)
      setUncertainWordIds((previous) =>
        previous.has(cursor) ? previous : new Set([...previous, cursor]),
      );
    if (engine === alignmentEngineRef.current) {
      setPreviewSnapshot(null);
      setLinePrompt(null);
      syncLineLocation(targetPage, engine.getSnapshot());
    }
  }

  function resetPagePresentation() {
    setLinePrompt(null);
    automationRuntimeRef.current?.dispatch({ type: "PAUSE", by: "background" });
    pageHelpWordRef.current = null;
    disambiguationPendingRef.current = null;
    setReadingChoice(null);
    setCompanionBubble(null);
    sentenceReinforcementRef.current.reset();
    setActiveSentenceReinforcement(null);
    dismissPhonicsCard();
    setPageOptionsOpen(false);
    lastPreviewTranscriptRef.current = null;
    setPreviewSnapshot(null);
    lastPreviewWordIndexRef.current = -1;
    // Word IDs are revision-scoped. Keep earlier pages' first-pass evidence
    // for the session summary and retry queue; only reset page-local previews.
    setLatestTranscript(null);
    setComparisonResult(null);
    manualSelectedWordRef.current = null;
    setCurrentWordId(null);
  }

  // Chụp kết quả từng từ của đúng bản trang, giữ lỗi gốc của từ cần luyện lại và đánh dấu
  // chưa chắc chắn nếu chưa đủ bằng chứng.
  function capturePageAssessment(
    bucket: PageTranscriptBucket,
  ): FrozenPageAssessment {
    return {
      ...bucket,
      segments: [...bucket.segments],
      words: [...bucket.words],
      initial_assessment: (
        pageWordsByRevisionRef.current.get(
          `${bucket.page_id}:${bucket.page_revision_id}`,
        ) ?? []
      ).map((word) => ({
        word_id: word.word_id,
        ...(assistedMatchesRef.current.has(word.word_id) && {
          assisted: true as const,
        }),
        ...(repeatedWordIdsRef.current.has(word.word_id) && { repeated: true }),
        ...(hesitationWordIdsRef.current.has(word.word_id) && {
          hesitated: true,
        }),
        status:
          retryWordsByIdRef.current.get(word.word_id)?.original_status ??
          (mispronouncedWordIdsRef.current.has(word.word_id)
            ? "MISPRONUNCIATION"
            : skippedWordIdsRef.current.has(word.word_id)
              ? "OMISSION"
              : correctWordIdsRef.current.has(word.word_id) &&
                  !parentTurnWordIdsRef.current.has(word.word_id)
                ? "CORRECT"
                : "UNCERTAIN"),
        ...(correctWordIdsRef.current.has(word.word_id) &&
        !parentTurnWordIdsRef.current.has(word.word_id) &&
        inlineSelfCorrectedWordIdsRef.current.has(word.word_id)
          ? { self_corrected: true as const }
          : {}),
      })),
    };
  }

  // Chỉ cố định lần đọc đầu khi trang có lời đọc. Quay lại một trang đã chốt sẽ không thay
  // thế bằng chứng trước đó.
  function freezeCompletedPageAssessment(completedPage: ReadingPageDTO): void {
    const key = `${completedPage.page_id}:${completedPage.page_revision_id}`;
    const bucket = pageTranscriptsRef.current.get(key);
    if (!bucket?.segments.some((segment) => segment.trim())) return;
    if (!completedPageAssessmentsRef.current.has(key)) {
      completedPageAssessmentsRef.current.set(
        key,
        capturePageAssessment(bucket),
      );
    }
  }

  async function startListening(): Promise<boolean> {
    if (document.hidden || captureInterruptedRef.current) return false;
    if (frozenPageAssessmentsRef.current && !retryModeRef.current) {
      setConfirmFinish(true);
      return false;
    }
    if (assistantAudioPendingRef.current || !mountedRef.current) return false;
    if (listeningStartRef.current) return listeningStartRef.current;
    if (isStartingListeningRef.current) return true;
    if (listeningStopRef.current) return false;
    if (isListeningActiveRef.current) return true;

    let resolvePending!: (value: boolean) => void;
    let rejectPending!: (reason?: unknown) => void;
    const pending = new Promise<boolean>((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    // Prevent unhandled rejection if beginListening rejects while no secondary
    // caller has awaited `listeningStartRef.current`.
    void pending.catch(() => undefined);
    isStartingListeningRef.current = true;
    listeningStartRef.current = pending;
    try {
      const ok = await beginListening();
      resolvePending(ok);
      return ok;
    } catch (error) {
      rejectPending(error);
      throw error;
    } finally {
      isStartingListeningRef.current = false;
      if (listeningStartRef.current === pending)
        listeningStartRef.current = null;
    }
  }

  function finishPassageAlignment(
    engine: RealtimeAlignmentEngine,
  ): RealtimeAlignmentSnapshot {
    if (
      pageHelpWordRef.current?.awaitingAttempt &&
      engine.getSnapshot().currentWordId === pageHelpWordRef.current.wordId
    ) {
      engine.markUncertain();
    }
    return engine.finish();
  }

  function publishPassageProgress(
    rt: ReadingAutomationRuntime,
    capturePage: ReadingPageDTO,
    prevSnapshot: RealtimeAlignmentSnapshot,
    scored: RealtimeAlignmentSnapshot,
    activeRunId: number,
  ): void {
    const before = resolveWordArrayIndex(
      capturePage.words,
      prevSnapshot,
      capturePage.words.length,
    );
    const after = resolveWordArrayIndex(
      capturePage.words,
      scored,
      capturePage.words.length,
    );
    const drainingModelGen =
      assistantAudioPendingRef.current && !assistantAudioPlayingRef.current
        ? rt.getState().modeling?.gen
        : undefined;
    for (let i = before; i < Math.min(after, capturePage.words.length); i++) {
      const wordId = capturePage.words[i].word_id;
      const status = scored.statusByWordId.get(wordId)?.status;
      if (status !== "MATCH" && status !== "DELETE") continue;
      rt.dispatch({
        type: "WORD_EVIDENCE",
        runId: activeRunId,
        pageId: capturePage.page_id,
        revisionId: capturePage.page_revision_id,
        wordId,
        outcome: status === "MATCH" ? "correct" : "skipped",
        ...(drainingModelGen !== undefined ? { drainingModelGen } : {}),
      });
    }
  }

  function extractMeaningfulPhrase(
    words: readonly ReadingPageWordDTO[],
    targetIndex: number,
  ): readonly ReadingPageWordDTO[] {
    if (!words.length) return [];
    const idx = Math.max(0, Math.min(words.length - 1, targetIndex));
    const isStopPunct = (txt: string) => /[.!?…,;:]$/u.test(txt.trim());
    let start = idx;
    let end = idx;
    while (end + 1 < words.length && end - start + 1 < 3) {
      if (isStopPunct(words[end].text)) break;
      end += 1;
    }
    while (start > 0 && end - start + 1 < 2) {
      if (isStopPunct(words[start - 1].text)) break;
      start -= 1;
    }
    return words.slice(start, end + 1);
  }

  function adaptPersona(text: string): string {
    return adaptTextToTeacherPersona(text, getEffectiveTeacherPersona().gender);
  }

  function findAmbiguousHelpTargets(
    text: string,
    engine: RealtimeAlignmentEngine,
    capturePage: ReadingPageDTO,
  ): readonly [ReadingPageWordDTO, ReadingPageWordDTO] | null {
    const normalized = normalizeVietnameseText(text);
    const isDeicticHelp =
      /(?:chữ này|từ này|chỗ này)/u.test(normalized) &&
      /(?:không|chưa) biết/u.test(normalized);
    if (!isDeicticHelp) return null;
    const snap = engine.getSnapshot();
    const curIdx = capturePage.words.findIndex(
      (w) => w.word_id === snap.currentWordId,
    );
    // Two different one-word attempts may refer to adjacent targets. Ask
    // only when the child points verbally, without advancing the reader.
    const pending = engine.getTrailingMismatch();
    if (
      curIdx >= 0 &&
      pending?.competingAttempt &&
      pending.wordId === snap.currentWordId &&
      capturePage.words[curIdx + 1] &&
      !/[.!?…]$/u.test(capturePage.words[curIdx].text.trim())
    ) {
      return [capturePage.words[curIdx], capturePage.words[curIdx + 1]];
    }
    if (curIdx <= 0) return null;
    const curWord = capturePage.words[curIdx];
    const prevWord = capturePage.words[curIdx - 1];
    if (!curWord || !prevWord) return null;
    const prevStatus = snap.statusByWordId.get(prevWord.word_id)?.status;
    if (
      prevStatus === "SUBSTITUTE" ||
      prevStatus === "DELETE" ||
      lastTrailingMismatchRef.current?.wordId === prevWord.word_id
    ) {
      return [prevWord, curWord];
    }
    return null;
  }

  function ensureAutomationRuntime(): ReadingAutomationRuntime {
    if (automationRuntimeRef.current) {
      automationRuntimeRef.current.dispatch({
        type: "SET_SETTINGS",
        settings: automationRef.current,
      });
      return automationRuntimeRef.current;
    }
    const clock: AutomationClock = {
      now: () =>
        typeof performance !== "undefined" ? performance.now() : Date.now(),
      setTimeout: (cb, ms) => window.setTimeout(cb, ms),
      clearTimeout: (handle) => {
        if (typeof handle === "number") window.clearTimeout(handle);
      },
    };
    const runtime = new ReadingAutomationRuntime(
      clock,
      {
        startListening: async () => {
          if (!mountedRef.current || retryModeRef.current) {
            return { ok: false, reason: "unavailable" };
          }
          if (
            isListeningActiveRef.current ||
            isStartingListeningRef.current ||
            listeningStartRef.current
          ) {
            return { ok: true };
          }
          const ok = await startListeningRef.current();
          if (mountedRef.current) setIsMicRecording(ok);
          return ok ? { ok: true } : { ok: false, reason: "unavailable" };
        },
        isSpeakingNow: () => Boolean(speechRecorder.getIsSpeaking?.()),
        stopListening: (reason) => {
          if (reason !== "choice" || !mountedRef.current) return;
          // A choice is a real stop. Keep the alignment in RAM and invalidate
          // pending ASR callbacks without saving an incomplete reading.
          listeningGenerationRef.current += 1;
          isListeningActiveRef.current = false;
          isUsingRecorderRef.current = false;
          void stopBrowserRecognition({ releaseImmediately: true });
          speechRecorder.cancel({ retainStream: false });
          setIsMicRecording(false);
          setPreviewSnapshot(null);
        },
        playModel: async (effect) => {
          const engine = alignmentEngineRef.current;
          const activePage = pageRef.current;
          if (
            !engine ||
            !activePage ||
            !mountedRef.current ||
            retryModeRef.current
          ) {
            return "inactive";
          }
          if (
            effect.kind !== "encourage" &&
            effect.kind !== "clarify" &&
            (engine.getSnapshot().spellingInProgress ||
              sentenceReinforcementRef.current.getActive() !== null)
          ) {
            return isListeningActiveRef.current ? "listening" : "inactive";
          }
          if (effect.kind === "prompt") {
            const track = speechRecorder.getStream?.()?.getAudioTracks()?.[0];
            const hasInjectedRec =
              typeof window !== "undefined" &&
              isInjectedTestSpeechRecognition(
                (window as unknown as WindowWithSpeech).SpeechRecognition ||
                  (window as unknown as WindowWithSpeech)
                    .webkitSpeechRecognition,
              );
            if (
              (!track || track.readyState !== "live") &&
              !(
                isListeningActiveRef.current &&
                recognitionRef.current &&
                (hasInjectedRec || shouldPreferAndroidNativeStt())
              )
            ) {
              return "inactive";
            }
          }
          return runAutomationModelEffect(effect, engine, activePage);
        },
        stopAudio: (micHandoff) => {
          preventAssistantAudioResume();
          if (micHandoff && speechPlayer.stopForListening)
            speechPlayer.stopForListening();
          else speechPlayer.stop();
        },
        savePage: async (key, attempt) => {
          if (!automationRef.current.autoAdvance) return true;
          if (savedPageProgressKeysRef.current.has(key)) return true;
          const parts = key.split(":");
          const targetPageId = parts[1];
          const targetRevisionId = parts[2];
          if (!targetPageId || !targetRevisionId) return true;
          if (
            attempt === 1 &&
            !pageCompletionPromiseRef.current &&
            !inFlightPageSaveRef.current &&
            failedPageProgressKeyRef.current !== key
          ) {
            await Promise.resolve();
          }
          if (savedPageProgressKeysRef.current.has(key)) return true;
          if (inFlightPageSaveRef.current?.key === key) {
            try {
              await inFlightPageSaveRef.current.promise;
              return true;
            } catch {
              return false;
            }
          }
          if (pageCompletionPromiseRef.current?.key === key) {
            return await pageCompletionPromiseRef.current.promise;
          }
          const progress = pageProgressRef.current;
          if (!progress?.persisted) return true;
          const activePage = pageRef.current;
          const activeEngine = alignmentEngineRef.current;
          if (
            !activePage ||
            activePage.page_id !== targetPageId ||
            activePage.page_revision_id !== targetRevisionId
          ) {
            return false;
          }
          try {
            // A final result can arrive during microphone startup, when the
            // screen's direct completion handler is still busy. In that case
            // the automation runtime owns the first save. Drain the confirmed
            // transcript before marking the page complete, just as the direct
            // path does. A reconnect retry must not decode it a second time.
            if (attempt === 1) {
              if (
                !(await finalizeCompletedPageCapture(activePage, activeEngine))
              )
                return false;
              if (mountedRef.current) setIsMicRecording(false);
            }
            if (savedPageProgressKeysRef.current.has(key)) return true;
            await persistPageProgress(targetPageId, targetRevisionId);
            return true;
          } catch {
            if (
              mountedRef.current &&
              pageRef.current?.page_id === targetPageId &&
              pageRef.current?.page_revision_id === targetRevisionId
            ) {
              setPageNavigationError(t("session.savePageRetryHint"));
            }
            return false;
          }
        },
        turnPage: () => {
          if (
            !mountedRef.current ||
            retryModeRef.current ||
            uiStateRef.current !== "reading"
          ) {
            return;
          }
          const progress = pageProgressRef.current;
          if (
            progress?.persisted &&
            progress.current_index + 1 < progress.total_pages
          ) {
            resumeCaptureAfterPageTurnRef.current = true;
            setUiState("page-turn");
          }
        },
        finishSession: () => {
          if (!mountedRef.current || retryModeRef.current) return;
          const progress = pageProgressRef.current;
          if (
            automationRef.current.autoAdvance &&
            progress?.persisted &&
            progress.current_index + 1 >= progress.total_pages
          ) {
            void handleLastPageAutoComplete();
          }
        },
        giveUpWord: (wordId) => {
          gaveUpWordIdsRef.current.add(wordId);
          lastGivenUpWordForEncourageRef.current = wordId;
          const engine = alignmentEngineRef.current;
          if (engine) {
            applyRealtimeSnapshot(engine, engine.giveUpWord(wordId));
          }
        },
        advanceUncertainWord: (wordId) => {
          const engine = alignmentEngineRef.current;
          if (engine)
            applyRealtimeSnapshot(engine, engine.advanceUncertainWord(wordId));
        },
        // A child who skips a word has not necessarily heard a model.
        // applyRealtimeSnapshot records actual omissions in the retry queue.
        needsPractice: () => {},
        show: (message: AutomationMessage) => {
          if (!mountedRef.current) return;
          if (
            message === "offer-pause" ||
            message === "offer-unclear" ||
            message === "offer-retry" ||
            message === "offer-after-help"
          ) {
            const choice =
              message === "offer-unclear"
                ? "unclear"
                : message === "offer-pause"
                  ? "silence"
                  : message === "offer-retry"
                    ? "audio"
                    : "limit";
            dismissPhonicsCard();
            setCompanionBubble(null);
            setLatestTranscript(null);
            setReadingChoice(choice);
          } else if (message === "wait-extended") {
            setCompanionBubble({
              mood: "listening",
              title: adaptPersona(t("companion.waitingTitle")),
              message: adaptPersona(
                "Con cứ thong thả tự đọc nhé, cô vẫn nghe đây.",
              ),
            });
          }
        },
      },
      automationRef.current,
      {
        ...AUTO_HELP_LADDER_CONFIG,
        autoAdvanceDelayMs: 0,
        hesitationMinMs: 4_000,
        hesitationMaxMs: 9_000,
        initialPaceMs: 3_600,
        selfCorrectWindowMs: 1_500,
      },
    );
    automationRuntimeRef.current = runtime;
    return runtime;
  }

  function chooseReading(action: "retry" | "continue") {
    const runtime = automationRuntimeRef.current;
    const active = pageRef.current;
    const state = runtime?.getState();
    if (
      !runtime ||
      !state?.choice ||
      state.choice !== readingChoice ||
      !active ||
      state.userStopped ||
      state.offline ||
      state.permissionMissing ||
      state.page?.pageId !== active.page_id ||
      state.page.revisionId !== active.page_revision_id ||
      (action === "continue" &&
        state.choice !== "limit" &&
        state.choice !== "unclear")
    )
      return;
    if (assistantAudioPendingRef.current || speechPlayer.isPlaying)
      stopAssistantAudio();
    setReadingChoice(null);
    pageHelpWordRef.current = null;
    lastTrailingMismatchRef.current = null;
    runtime.dispatch({ type: "CHOOSE_READING", action });
  }

  async function runAutomationModelEffect(
    effect: Extract<AutomationEffect, { type: "PLAY_MODEL" }>,
    engine: RealtimeAlignmentEngine,
    capturePage: ReadingPageDTO,
  ): Promise<void | ModelSkip> {
    if (
      !isListeningActiveRef.current ||
      assistantAudioPendingRef.current ||
      listeningStopRef.current ||
      retryModeRef.current
    ) {
      return "inactive";
    }
    const generation = assistantAudioGenerationRef.current + 1;
    const isCurrent = () =>
      mountedRef.current &&
      !retryModeRef.current &&
      generation === assistantAudioGenerationRef.current &&
      alignmentEngineRef.current === engine &&
      pageRef.current?.page_id === capturePage.page_id &&
      pageRef.current.page_revision_id === capturePage.page_revision_id &&
      automationRuntimeRef.current?.getState().modeling?.gen === effect.gen;

    const targetWordId = effect.wordId ?? engine.getSnapshot().currentWordId;
    const index = targetWordId
      ? capturePage.words.findIndex((entry) => entry.word_id === targetWordId)
      : -1;
    const word = index >= 0 ? capturePage.words[index] : undefined;
    // Stop the automation before offering the exact segment. A rejected
    // model would otherwise trigger a different, generic next-word action.
    const holdInterruptedModel = (target: InterruptedTarget) => {
      automationRuntimeRef.current?.dispatch({ type: "PAUSE", by: "child" });
      setReadingChoice(null);
      setCompanionBubble(null);
      setLatestTranscript(null);
      offerInterruptedSample(target);
    };
    const playCue = async (
      text: string,
      options?: SpokenCue["options"],
      modeledWordId?: string,
    ) => {
      try {
        await speakGuarded(text, options);
      } catch (error) {
        if (isCurrent() && isInterruptedPlayback(error)) {
          holdInterruptedModel({ kind: "cue", text, options, modeledWordId });
        }
        throw error;
      }
    };
    const mismatch =
      lastTrailingMismatchRef.current?.wordId === word?.word_id
        ? lastTrailingMismatchRef.current
        : null;

    if (effect.kind === "clarify" && effect.wordIds.length >= 2) {
      const w1 =
        capturePage.words.find((w) => w.word_id === effect.wordIds[0])?.text ??
        effect.wordIds[0];
      const w2 =
        capturePage.words.find((w) => w.word_id === effect.wordIds[1])?.text ??
        effect.wordIds[1];
      const clarifyText = `Con hỏi chữ “${w1}” hay chữ “${w2}”?`;
      await playAssistantAudio(
        async () => {
          if (!isCurrent()) return;
          setCompanionBubble({
            mood: "listening",
            title: t("companion.clarifyTitle"),
            message: clarifyText,
          });
          setLatestTranscript(clarifyText);
          await playCue(clarifyText);
        },
        true,
        false,
        "align-passage",
      );
      if (isCurrent()) {
        const started = await startListeningRef.current();
        if (isCurrent()) setIsMicRecording(started);
      }
      return;
    }

    if (effect.kind === "encourage") {
      const givenUpId = lastGivenUpWordForEncourageRef.current;
      lastGivenUpWordForEncourageRef.current = null;
      const encourageWord = givenUpId
        ? capturePage.words.find((entry) => entry.word_id === givenUpId)
        : word;
      const encourageMismatch =
        encourageWord &&
        lastTrailingMismatchRef.current?.wordId === encourageWord.word_id
          ? lastTrailingMismatchRef.current
          : mismatch;
      await playAssistantAudio(
        async () => {
          if (!isCurrent()) return;
          const style = coachingStyleRef.current;
          const text =
            encourageMismatch && encourageWord
              ? style === "gentle"
                ? promptSelectorRef.current.next("comfortGiveUpEffort", {
                    word: encourageWord.text,
                  })
                : promptSelectorRef.current.next("encourageMoveOn")
              : "Con đã cố gắng rất tốt rồi. Mình đọc tiếp nhé!";
          if (encourageMismatch && encourageWord) {
            setCompanionBubble({
              mood: "comforting",
              title: t("companion.effortTitle"),
              message: text,
            });
          }
          setLatestTranscript(text);
          await playCue(text);
          if (!isCurrent() || !encourageWord) return;
          gaveUpWordIdsRef.current.add(encourageWord.word_id);
          pageHelpWordRef.current = null;
          applyRealtimeSnapshot(
            engine,
            engine.giveUpWord(encourageWord.word_id),
          );
          const reinforced = maybeArmSentenceReinforcement(
            capturePage,
            encourageWord.word_id,
            "helped",
          );
          if (reinforced && isCurrent()) {
            const promptText = promptSelectorRef.current.next(
              "sentenceReinforceAfterHelp",
              { sentence: reinforced.span.text },
            );
            setCompanionBubble({
              mood: "teaching",
              title: t("companion.reinforceTitle"),
              message: promptText,
            });
            setLatestTranscript(promptText);
            await playCue(promptText, { preserveBookText: true });
          }
        },
        true,
        false,
        "align-passage",
      );
      if (!isCurrent()) return;
      if (engine.getSnapshot().currentWordId !== null) {
        const started = await startListeningRef.current();
        if (isCurrent()) setIsMicRecording(started);
      } else {
        await autoCompletePageAfterFinalWordRef.current(engine.getSnapshot());
      }
      return;
    }

    if (!word) throw new Error("Missing reading target");
    // The recognizer may deliver its last words during stop(). Decide whether
    // the cue is still useful only after that final result has been applied.
    const beforeDrain = engine.getSnapshot();
    const stillWaiting = () => {
      if (!isCurrent() || sentenceReinforcementRef.current.getActive())
        return false;
      const now = engine.getSnapshot();
      if (
        now.spellingInProgress ||
        now.spokenWords.length !== beforeDrain.spokenWords.length
      )
        return false;
      if (mismatch) {
        const remaining = engine.getTrailingMismatch();
        return (
          remaining?.wordId === word.word_id && remaining.seq === mismatch.seq
        );
      }
      return (
        now.currentWordId === word.word_id ||
        (effect.kind === "word" &&
          now.currentWordId === beforeDrain.currentWordId)
      );
    };
    let played = false;
    if (effect.kind === "prompt") {
      const reminder = adaptPersona(
        effect.unclear
          ? "Cô chưa nghe rõ. Con đọc lại tiếng này nhé."
          : "Con cứ thong thả. Khi sẵn sàng, con đọc tiếp nhé.",
      );
      await playAssistantAudio(
        async () => {
          if (!stillWaiting()) return;
          if (passageContainsHelpRef.current) {
            const lesson = buildPhonicsLesson(word.text);
            if (!lesson.supported && !lesson.canPlayWholeWord)
              throw new Error("No reliable pronunciation");
            const runtime = automationRuntimeRef.current;
            runtime?.dispatch({
              type: "DRAINED_HELP_REQUEST",
              gen: effect.gen,
              wordId: word.word_id,
            });
            if (runtime?.getState().modeling?.wordId !== word.word_id) return;
            setLatestTranscript(word.text);
            await playCue(word.text, { wordSample: true }, word.word_id);
            if (!isCurrent()) return;
            rememberWordExample(word.word_id);
            pageHelpWordRef.current = {
              wordId: word.word_id,
              awaitingAttempt: true,
            };
            played = true;
            return;
          }
          setLatestTranscript(reminder);
          setCompanionBubble({
            mood: "listening",
            title: t("companion.waitingTitle"),
            message: reminder,
          });
          await playCue(reminder, { coaching: true });
          played = true;
        },
        true,
        false,
        "align-passage",
      );
      if (!played || !isCurrent()) return isCurrent() ? "progress" : "inactive";
      return;
    }
    const spelling = effect.kind === "spell";
    const lesson = buildPhonicsLesson(word.text);
    if (!lesson.supported && !lesson.canPlayWholeWord)
      throw new Error("No reliable pronunciation");
    const phraseWords =
      effect.kind === "phrase"
        ? extractMeaningfulPhrase(capturePage.words, index)
        : [word];
    const phrase = phraseWords.map((entry) => entry.text).join(" ");
    try {
      await playAssistantAudio(
        async () => {
          if (!stillWaiting()) return;
          if (mismatch) {
            const held = engine.holdAtTrailingMismatchForCoaching();
            if (!held) return;
            applyRealtimeSnapshot(engine, held.snapshot);
          }
          if (spelling && lesson.supported) {
            const plan = {
              ...lesson,
              steps: lesson.steps.filter(
                (step) => step.kind !== "context_phrase",
              ),
            };
            clearPhonicsAutoHideTimer();
            setActivePhonicsLesson({ wordId: word.word_id, plan });
            setActivePhonicsStepIndex(null);
            setActivePhonicsUnitIndex(null);
            setPhonicsStatusHint(null);
            await speakPhonicsLessonGuarded(
              plan,
              (step) => {
                if (isCurrent()) {
                  setActivePhonicsStepIndex(step);
                  setActivePhonicsUnitIndex(null);
                }
              },
              (_step, unit) => {
                if (isCurrent()) setActivePhonicsUnitIndex(unit);
              },
            );
            if (isCurrent())
              setPhonicsStatusHint(t("session.readWordOnScreenPrompt"));
          } else if (effect.kind === "phrase" && phraseWords.length > 1) {
            dismissPhonicsCard();
            setLatestTranscript(phrase);
            await playCue(phrase, { preserveBookText: true }, word.word_id);
          } else {
            setLatestTranscript(word.text);
            await playCue(word.text, { wordSample: true }, word.word_id);
          }
          played = true;
        },
        true,
        false,
        "align-passage",
      );
      if (!isCurrent()) return "inactive";
      if (!played) return "progress";
      rememberWordExample(word.word_id);
      if (spelling && lesson.supported)
        phonicsSpelledWordIdsRef.current.add(word.word_id);
      if (engine.getSnapshot().currentWordId === word.word_id) {
        pageHelpWordRef.current = {
          wordId: word.word_id,
          awaitingAttempt: true,
        };
      }
    } catch (error) {
      if (isCurrent()) {
        if (spelling && lesson.supported && isInterruptedPlayback(error)) {
          holdInterruptedModel({ kind: "phonics", wordId: word.word_id });
          return "inactive";
        }
        dismissPhonicsCard();
        setLatestTranscript(t("tutor.audioUnavailable"));
      }
      throw error;
    }
  }

  function isPassageHelpRequest(
    text: string,
    engine: RealtimeAlignmentEngine,
    capturePage: ReadingPageDTO,
  ): boolean {
    const nextId = engine.getSnapshot().currentWordId;
    const next = capturePage.words.findIndex((word) => word.word_id === nextId);
    const upcoming =
      next < 0
        ? ""
        : capturePage.words
            .slice(next, next + 12)
            .map((word) => word.text)
            .join(" ");
    // "đọc mẫu giúp con", "cô ơi đọc giúp con"… (the passage wins when the
    // phrase is the next book text).
    if (parseVoiceIntent(text, { upcomingText: upcoming }).type === "HELP") {
      return true;
    }
    if (!isWordHelpRequest(text, "")) return false;
    return (
      next < 0 ||
      isWordHelpRequest(
        text,
        capturePage.words
          .slice(next)
          .map((word) => word.text)
          .join(" "),
      )
    );
  }

  function currentAudioFallback(
    play: () => Promise<void>,
  ): () => Promise<void> {
    const generation = assistantAudioGenerationRef.current;
    return async () => {
      if (
        !mountedRef.current ||
        document.hidden ||
        generation !== assistantAudioGenerationRef.current
      )
        return;
      await play();
    };
  }

  /** Whole-page sample, registered with the echo guard while it plays. */
  function playPageSampleGuarded(
    words: readonly string[],
    options: WordTimedPlayOptions,
  ): Promise<void> {
    const sampleText = options.text ?? words.join(" ");
    const pageAudioMeta = page as
      | (ReadingPageDTO & {
          readonly tts_audio_url?: string | null;
          readonly tts_word_timings?: readonly WordTiming[] | null;
          readonly tts_voice_id?: string | null;
          readonly tts_cached_speed?: number | null;
        })
      | null;
    const isPrivateBook = Boolean(
      options.isPrivateBook ?? activeCacheIsPrivate,
    );
    const precomputedUrl = isPrivateBook
      ? undefined
      : (options.precomputedAudioUrl ??
        pageAudioMeta?.tts_audio_url ??
        undefined);
    const precomputedTimings = isPrivateBook
      ? undefined
      : (options.precomputedWordTimings ??
        pageAudioMeta?.tts_word_timings ??
        undefined);
    const precomputedVoiceId = isPrivateBook
      ? undefined
      : (options.precomputedVoiceId ??
        pageAudioMeta?.tts_voice_id ??
        undefined);
    const precomputedCachedSpeed = isPrivateBook
      ? undefined
      : (options.precomputedCachedSpeed ??
        pageAudioMeta?.tts_cached_speed ??
        undefined);
    const resolvedFallbackScope = isPrivateBook
      ? "PRIVATE"
      : (options.cacheScope ?? "CATALOG");
    const id = `assistant-${(assistantPlaybackSeqRef.current += 1)}`;
    echoGuard.playbackStarted(id, sampleText, performance.now());
    let audioPlayed = false;
    let playbackFailed = false;
    let fallbackLastWordIndex = -1;
    const offlineCtx = offlineSessionCtxRef.current;
    if (
      offlineCtx &&
      page &&
      (isOfflinePackMode ||
        (typeof navigator !== "undefined" && navigator.onLine === false))
    ) {
      return speechPlayer
        .playWithWordTimings(words, {
          text: sampleText,
          deviceOnly: true,
          ephemeral: true,
          startBy: options.startBy,
          onPlay: () => {
            audioPlayed = true;
            options.onPlay?.();
          },
          onWordChange: options.onWordChange,
          onEnded: options.onEnded,
        })
        .catch((error: unknown) => {
          playbackFailed = true;
          throw error;
        })
        .finally(() => {
          if (playbackFailed && !audioPlayed) {
            echoGuard.discardPlayback(id);
          } else {
            echoGuard.playbackEnded(id, performance.now());
          }
        });
    }
    const mergedOptions: WordTimedPlayOptions = {
      ...options,
      isPrivateBook,
      cacheScope: resolvedFallbackScope,
      ...(precomputedUrl ? { precomputedAudioUrl: precomputedUrl } : {}),
      ...(precomputedTimings
        ? { precomputedWordTimings: precomputedTimings }
        : {}),
      ...(precomputedVoiceId ? { precomputedVoiceId } : {}),
      ...(precomputedCachedSpeed !== undefined &&
      precomputedCachedSpeed !== null
        ? { precomputedCachedSpeed }
        : {}),
      onPlay: () => {
        audioPlayed = true;
        options.onPlay?.();
      },
    };
    return speechPlayer
      .playWithWordTimings(
        words,
        mergedOptions,
        currentAudioFallback(() =>
          speechPlayer.play(sampleText, {
            utteranceKind: "page_sample",
            ...(precomputedUrl ? { precomputedAudioUrl: precomputedUrl } : {}),
            ...(precomputedVoiceId ? { precomputedVoiceId } : {}),
            ...(precomputedCachedSpeed !== undefined &&
            precomputedCachedSpeed !== null
              ? { precomputedCachedSpeed }
              : {}),
            bookId: options.bookId,
            pageId: options.pageId,
            pageRevisionId: options.pageRevisionId,
            isPrivateBook,
            cacheScope: resolvedFallbackScope,
            startBy: options.startBy,
            onPlay: () => {
              audioPlayed = true;
              fallbackLastWordIndex = 0;
              options.onPlay?.();
            },
            onTimeUpdate: options.onWordChange
              ? (currentTime, duration) => {
                  if (
                    !words.length ||
                    !Number.isFinite(duration) ||
                    duration <= 0
                  ) {
                    return;
                  }
                  const ratio = Math.max(
                    0,
                    Math.min(0.9999, currentTime / duration),
                  );
                  const idx = Math.min(
                    words.length - 1,
                    Math.floor(ratio * words.length),
                  );
                  if (idx !== fallbackLastWordIndex) {
                    fallbackLastWordIndex = idx;
                    options.onWordChange?.(idx);
                  }
                }
              : undefined,
            onEnded: options.onEnded,
          }),
        ),
      )
      .catch((error: unknown) => {
        playbackFailed = true;
        throw error;
      })
      .finally(() => {
        if (playbackFailed && !audioPlayed) {
          echoGuard.discardPlayback(id);
        } else {
          echoGuard.playbackEnded(id, performance.now());
        }
      });
  }

  function isPassageSpellRequest(
    text: string,
    engine: RealtimeAlignmentEngine,
    capturePage: ReadingPageDTO,
  ): boolean {
    const nextId = engine.getSnapshot().currentWordId;
    const next = capturePage.words.findIndex((word) => word.word_id === nextId);
    const upcoming =
      next < 0
        ? ""
        : capturePage.words
            .slice(next, next + 12)
            .map((word) => word.text)
            .join(" ");
    if (parseVoiceIntent(text, { upcomingText: upcoming }).type === "SPELL") {
      return true;
    }
    return isSpellingHelpRequest(text, upcoming);
  }

  /** Speak step-by-step phonics lesson and register all steps with EchoGuard. */
  async function speakPhonicsLessonGuarded(
    lesson: SupportedPhonicsLessonPlan,
    onStep?: (stepIdx: number) => void,
    onUnit?: (stepIdx: number, unitIdx: number) => void,
    onPlay?: () => void,
    manualRequestAt?: number,
  ): Promise<void> {
    const generation = assistantAudioGenerationRef.current;
    const id = `assistant-${(assistantPlaybackSeqRef.current += 1)}`;
    const fullSpoken = lesson.steps.map((s) => s.spokenText).join(" ");
    echoGuard.playbackStarted(id, fullSpoken, performance.now());
    let playbackFailed = false;
    setIsPlayingPhonicsLesson(true);
    try {
      if (typeof speechPlayer.playPhonicsLesson === "function") {
        await speechPlayer.playPhonicsLesson(lesson, {
          ...(manualRequestAt !== undefined ? { manualRequestAt } : {}),
          ...(onPlay ? { onPlay } : {}),
          onStepChange: (idx) => onStep?.(idx),
          onUnitChange: onUnit,
        });
      } else {
        for (const step of lesson.steps) {
          if (
            !mountedRef.current ||
            generation !== assistantAudioGenerationRef.current
          )
            throw new DOMException("Superseded", "AbortError");
          onStep?.(step.index);
          if (onPlay) await speechPlayer.play(step.spokenText, { onPlay });
          else await speechPlayer.play(step.spokenText);
        }
      }
    } catch (err) {
      playbackFailed = true;
      throw err;
    } finally {
      if (generation === assistantAudioGenerationRef.current) {
        setIsPlayingPhonicsLesson(false);
      }
      if (playbackFailed) {
        echoGuard.discardPlayback(id);
      } else {
        echoGuard.playbackEnded(id, performance.now());
      }
    }
  }

  /** Speak one assistant utterance and register it individually with the echo guard. */
  async function speakGuarded(
    text: string,
    options?: SpeechPlayOptions & { readonly preserveBookText?: boolean },
  ): Promise<void> {
    const { preserveBookText, ...playOptions } = options ?? {};
    const shouldPreserveVerbatim = Boolean(
      playOptions.wordSample || preserveBookText,
    );
    const spokenText = shouldPreserveVerbatim
      ? text
      : adaptTextToTeacherPersona(text, getEffectiveTeacherPersona().gender);
    if (spokenText.trim()) {
      assistantTurnSpokenRef.current.push(spokenText.trim());
    }
    // Register ONLY this utterance's text with EchoGuard (never concatenate earlier
    // modeled book words into "Đến lượt con đọc nhé.", which would falsely reject
    // the child's immediate first spoken word as `tail-overlap`).
    const id = `assistant-${(assistantPlaybackSeqRef.current += 1)}`;
    echoGuard.playbackStarted(id, spokenText, performance.now());
    let playbackFailed = false;
    try {
      if (Object.keys(playOptions).length === 0) {
        await speechPlayer.play(spokenText);
      } else {
        await speechPlayer.play(spokenText, playOptions);
      }
    } catch (err) {
      playbackFailed = true;
      throw err;
    } finally {
      if (playbackFailed) {
        echoGuard.discardPlayback(id);
      } else {
        echoGuard.playbackEnded(id, performance.now());
      }
    }
  }

  function maybeArmSentenceReinforcement(
    capturePage: ReadingPageDTO,
    wordId: string,
    outcome: "fixed" | "helped",
  ): ActiveSentenceReinforcement | null {
    // Do not force the child to re-read the entire sentence after a single hard
    // word; let them keep reading forward naturally without interruption.
    void capturePage;
    void wordId;
    void outcome;
    return null;
  }

  async function announceSentenceReinforcement(
    active: ActiveSentenceReinforcement,
    engine: RealtimeAlignmentEngine,
  ): Promise<void> {
    if (!mountedRef.current) return;
    if (assistantAudioPendingRef.current) {
      pendingSentenceReinforcementRef.current = { active, engine };
      return;
    }
    pendingSentenceReinforcementRef.current = null;
    const generation = assistantAudioGenerationRef.current + 1;
    const isCurrent = () =>
      mountedRef.current &&
      !retryModeRef.current &&
      generation === assistantAudioGenerationRef.current &&
      alignmentEngineRef.current === engine;
    const promptText = promptSelectorRef.current.next(
      active.outcome === "fixed"
        ? "sentenceReinforceAfterSuccess"
        : "sentenceReinforceAfterHelp",
      { sentence: active.span.text },
    );
    try {
      await playAssistantAudio(
        async () => {
          if (!isCurrent()) return;
          setLatestTranscript(promptText);
          await speakGuarded(promptText, { preserveBookText: true });
        },
        true,
        false,
      );
      if (!isCurrent()) return;
      const started = await startListeningRef.current();
      if (isCurrent()) setIsMicRecording(started);
    } catch {
      // Keep reading flow moving cleanly if TTS fails.
    }
  }

  async function finishSentenceReinforcement(
    engine: RealtimeAlignmentEngine | null,
    praise: boolean,
  ): Promise<void> {
    sentenceReinforcementRef.current.finishCurrent();
    setActiveSentenceReinforcement(null);
    if (!mountedRef.current) return;
    if (praise && engine) {
      const doneText = promptSelectorRef.current.next("sentenceReinforceDone");
      const generation = assistantAudioGenerationRef.current + 1;
      const isCurrent = () =>
        mountedRef.current &&
        !retryModeRef.current &&
        generation === assistantAudioGenerationRef.current &&
        alignmentEngineRef.current === engine;
      try {
        await playAssistantAudio(
          async () => {
            if (!isCurrent()) return;
            setLatestTranscript(doneText);
            await speakGuarded(doneText, { coaching: true });
          },
          true,
          false,
        );
        if (!isCurrent()) return;
        if (!engine.getSnapshot().currentWordId) {
          await autoCompletePageAfterFinalWordRef.current(engine.getSnapshot());
          return;
        }
        const started = await startListeningRef.current();
        if (isCurrent()) setIsMicRecording(started);
      } catch {
        // Keep reading usable
      }
      return;
    }
    if (engine && !engine.getSnapshot().currentWordId) {
      await autoCompletePageAfterFinalWordRef.current(engine.getSnapshot());
    }
  }

  async function offerPassageHelp(
    engine: RealtimeAlignmentEngine,
    capturePage: ReadingPageDTO,
  ): Promise<void> {
    const rt = ensureAutomationRuntime();
    rt.dispatch({
      type: "HELP_REQUEST",
      scope: "word",
      source: "voice",
    });
    void engine;
    void capturePage;
  }

  function currentPhonicsTarget(
    engine: RealtimeAlignmentEngine | null,
    capturePage: ReadingPageDTO | null,
  ) {
    if (retryModeRef.current) {
      const candidate = retryCandidatesRef.current[retryPositionRef.current];
      return candidate
        ? { word_id: candidate.wordId, text: candidate.text }
        : null;
    }
    const selected = manualSelectedWordRef.current;
    const manualId =
      selected?.pageId === (capturePage?.page_id ?? null)
        ? selected.wordId
        : null;
    const wordId =
      manualId ??
      (isListeningActiveRef.current
        ? (engine?.getSnapshot().currentWordId ?? currentWordId)
        : (currentWordId ?? engine?.getSnapshot().currentWordId));
    return (
      (wordId
        ? capturePage?.words.find((word) => word.word_id === wordId)
        : null) ??
      capturePage?.words[0] ??
      null
    );
  }

  /**
   * Explicit step-by-step Vietnamese phonics (`Đánh vần từng bước`) right in-place
   * on the current book page (triggered by voice "Đánh vần giúp con" / "Nghe đánh vần"
   * or button `Nghe đánh vần`), sharing `phonics-lesson.ts` with Difficult Words Practice.
   */
  async function offerExplicitPhonicsHelp(
    engine: RealtimeAlignmentEngine | null,
    capturePage: ReadingPageDTO | null,
    explicitWord?: { readonly word_id: string | null; readonly text: string },
    allowInterrupt = false,
    options?: {
      readonly resumeRetryAfter?: boolean;
      readonly manualRequestAt?: number;
    },
  ): Promise<void> {
    const resumeRetryAfter = Boolean(options?.resumeRetryAfter);
    if (
      !allowInterrupt &&
      (listeningStopRef.current || assistantAudioPendingRef.current)
    ) {
      if (resumeRetryAfter && retryModeRef.current && mountedRef.current) {
        retryProcessingRef.current = false;
        setRetryFeedback("waiting");
      }
      return;
    }

    const target = explicitWord ?? currentPhonicsTarget(engine, capturePage);
    if (!target) {
      if (resumeRetryAfter && retryModeRef.current && mountedRef.current) {
        retryProcessingRef.current = false;
        setRetryFeedback("waiting");
      }
      return;
    }

    const revision = capturePage?.page_revision_id ?? null;
    const plan = buildPhonicsLesson(target.text);
    const playbackKind = plan.supported ? "spelling" : "word";
    if (allowInterrupt) {
      if (plan.supported && options?.manualRequestAt !== undefined) {
        manualPhonicsFocusRef.current = {
          pageId: capturePage?.page_id ?? null,
          revision,
          wordId: target.word_id,
        };
      }
      const active = manualPlaybackRef.current;
      if (
        active?.kind === playbackKind &&
        active.generation === assistantAudioGenerationRef.current &&
        active.wordId === target.word_id &&
        active.revision === revision
      ) {
        speechPlayer.cancelSwitch?.();
        return;
      }
      if (
        (isPlayingPageSample ||
          (active &&
            active.generation === assistantAudioGenerationRef.current)) &&
        !(await switchReadingPlayback(playbackKind, target.word_id, revision))
      )
        return;
      stopAssistantAudio();
      setIsReadingWord(false);
    }

    clearPhonicsAutoHideTimer();
    setCompanionBubble(null);
    setActivePhonicsLesson({ wordId: target.word_id, plan });
    setActivePhonicsStepIndex(null);
    setActivePhonicsUnitIndex(null);
    setPhonicsStatusHint(null);
    if (!plan.supported && !plan.canPlayWholeWord) {
      const active = retryCandidatesRef.current[retryPositionRef.current];
      if (active && retryModeRef.current) showRetryChoice(active);
      return;
    }
    if (resumeRetryAfter && retryModeRef.current) {
      setRetryFeedback("playing-sample");
    }

    const generation = assistantAudioGenerationRef.current + 1;
    if (allowInterrupt)
      manualPlaybackRef.current = {
        generation,
        kind: playbackKind,
        wordId: target.word_id,
        revision,
      };
    phonicsAudioGenerationRef.current = generation;
    const isCurrent = () =>
      mountedRef.current &&
      generation === assistantAudioGenerationRef.current &&
      generation === phonicsAudioGenerationRef.current;
    const wasListening = isListeningActiveRef.current || isMicRecording;
    const shouldResumeRetry = resumeRetryAfter || wasListening;

    try {
      await playAssistantAudio(
        async () => {
          if (!isCurrent()) return;
          // If we cannot derive a spelling from the approved word, offer
          // the word itself. Never submit a private page for a generated hint.
          if (!plan.supported) {
            setPhonicsStatusHint(plan.message);
            if (plan.canPlayWholeWord) {
              setIsReadingWord(true);
              try {
                await speakGuarded(target.text, { wordSample: true });
              } finally {
                if (isCurrent()) setIsReadingWord(false);
              }
            }
            return;
          }
          await speakPhonicsLessonGuarded(
            plan,
            (stepIdx) => {
              if (isCurrent()) {
                setActivePhonicsStepIndex(stepIdx);
                setActivePhonicsUnitIndex(null);
              }
            },
            (_stepIdx, unitIdx) => {
              if (isCurrent()) setActivePhonicsUnitIndex(unitIdx);
            },
            undefined,
            options?.manualRequestAt,
          );
          if (!isCurrent()) return;
          const invite = `Giờ con đọc trọn tiếng “${plan.focusSyllable}” nhé.`;
          setPhonicsStatusHint(invite);
        },
        // A launch tap only requests audio. The active reading or retry
        // session below owns microphone resumption.
        false,
        false,
        allowInterrupt
          ? "fast-playback"
          : wasListening
            ? "align-passage"
            : "standard",
      );
      if (!isCurrent()) return;
      if (target.word_id) rememberWordExample(target.word_id);
      if (target.word_id && !retryModeRef.current) {
        if (plan.supported)
          phonicsSpelledWordIdsRef.current.add(target.word_id);
        pageHelpWordRef.current = {
          wordId: target.word_id,
          awaitingAttempt: true,
        };
      }
      lastFailedTtsActionRef.current = null;
      clearPhonicsAutoHideTimer();
      pendingPhonicsAutoHideRef.current = { wordId: target.word_id, plan };
      setIsPhonicsAutoHiding(true);
      if (wasListening && !retryModeRef.current) {
        const started = await startListeningRef.current();
        if (isCurrent()) setIsMicRecording(started);
      } else if (shouldResumeRetry && retryModeRef.current) {
        const cand = retryCandidatesRef.current[retryPositionRef.current];
        if (cand) {
          retryProcessingRef.current = false;
          const restarted = await startRetryRecognition(cand);
          if (!restarted && isCurrent()) {
            setRetryFeedback("waiting");
          }
        } else if (isCurrent()) {
          setRetryFeedback("waiting");
        }
      }
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "name" in error &&
        error.name === "AbortError"
      )
        return;
      if (isCurrent()) {
        lastFailedTtsActionRef.current = "phonics";
        if (isInterruptedPlayback(error)) {
          offerInterruptedSample({ kind: "phonics", wordId: target.word_id });
          return;
        }
        setPhonicsStatusHint(t("session.phonicsLockedVoiceBusy"));
        if (wasListening && !retryModeRef.current) {
          const resumed = await startListeningRef.current();
          if (isCurrent()) setIsMicRecording(resumed);
        } else if (shouldResumeRetry && retryModeRef.current) {
          retryProcessingRef.current = false;
          setRetryFeedback("not-recognized");
          const candidate =
            retryCandidatesRef.current[retryPositionRef.current];
          if (candidate && isCurrent()) await startRetryRecognition(candidate);
        }
      }
    } finally {
      if (manualPlaybackRef.current?.generation === generation)
        manualPlaybackRef.current = null;
      if (phonicsAudioGenerationRef.current === generation) {
        phonicsAudioGenerationRef.current = null;
      }
    }
  }

  function handlePrefetchSpellCurrentWord(): void {
    const warmup = pageCueController.current?.signal;
    if (
      !warmup ||
      warmup.aborted ||
      speechPlayer.isPlaying ||
      speechPlayer.state === "loading" ||
      typeof speechPlayer.prefetchPhonics !== "function"
    ) {
      return;
    }
    // Use the page rendered with this button, even on the first frame of a turn.
    if (!page?.words?.length) return;
    const target = currentPhonicsTarget(alignmentEngineRef.current, page);
    if (!target?.text || hasManualPhonicsFocus(page, target.word_id)) return;
    const plan = buildPhonicsLesson(target.text);
    if (!plan.supported) return;
    void speechPlayer.prefetchPhonics(plan, {
      signal: warmup,
      bookId: activeCacheBookId,
      pageId: activeCachePageId,
      pageRevisionId: activeCachePageRevisionId,
      isPrivateBook: activeCacheIsPrivate,
    });
  }

  function handleSpellCurrentWord(): void {
    if (uiStateRef.current === "tts-error") {
      setUiState("reading");
    }
    void offerExplicitPhonicsHelp(
      alignmentEngineRef.current,
      page,
      undefined,
      true,
      { manualRequestAt: performance.now() },
    );
  }

  async function beginListening(): Promise<boolean> {
    const generation = listeningGenerationRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      !document.hidden &&
      !captureInterruptedRef.current &&
      generation === listeningGenerationRef.current &&
      !assistantAudioPendingRef.current;
    setLatestTranscript(null);
    setComparisonResult(null);
    setComparisonError(null);
    setCompanionBubble((bubble) =>
      bubble?.title === t("companion.quickFixTitle") ? null : bubble,
    );
    browserTranscriptCollectorRef.current.reset();
    liveWordTimingsRef.current = [];
    liveWsTranscriptReceivedRef.current = false;
    captureContainsNoiseOnlySegmentRef.current = false;
    passageContainsHelpRef.current = false;
    passageContainsSpellRef.current = false;
    const captureEngine = alignmentEngineRef.current;
    const capturePage = page;
    const runtime = ensureAutomationRuntime();
    if (capturePage) {
      const currentRtPage = runtime.getState().page;
      const isLastPage = pageProgress
        ? pageProgress.current_index >= pageProgress.total_pages - 1
        : false;
      const startIndex = resolveWordArrayIndex(
        capturePage.words,
        captureEngine?.getSnapshot(),
        0,
      );
      if (
        !currentRtPage ||
        currentRtPage.pageId !== capturePage.page_id ||
        currentRtPage.revisionId !== capturePage.page_revision_id
      ) {
        runtime.dispatch({
          type: "START_PAGE",
          micHandoff: true,
          page: {
            sessionId,
            pageId: capturePage.page_id,
            revisionId: capturePage.page_revision_id,
            isLastPage,
          },
          words: capturePage.words.map((w) => ({
            id: w.word_id,
            punctAfter: /[.!?…,;:]$/u.test(w.text),
          })),
          startIndex,
        });
      } else if (
        runtime.getState().phase === "paused" ||
        runtime.getState().userStopped
      ) {
        runtime.dispatch({ type: "RESUME", autoListen: false });
      }
      automationStateRef.current = runtime.getState();
    }

    const preferAndroidNativeStt = shouldPreferAndroidNativeStt();
    if (
      !preferAndroidNativeStt &&
      detectBrowserWasmSttSupport().supported &&
      !getBrowserWasmSttClient().isReady()
    ) {
      const freshHealth = getVoiceEngineHealthForRouting();
      const localSttReady = Boolean(
        canSendSpeech() &&
        !isPermanentlyHostedLocalUnconfigured(freshHealth) &&
        freshHealth?.local.available &&
        freshHealth.local.stt_ready,
      );
      if (!localSttReady) {
        setLatestTranscript("Đang khởi động nhận diện giọng nói...");
        await awaitSttReadyBeforeListening(1_500);
        if (!isCurrent()) return false;
        setLatestTranscript(null);
      }
    }
    let recorderStarted = false;
    if (preferAndroidNativeStt) {
      // Skip parallel WebView getUserMedia/MediaRecorder when Android native
      // SpeechRecognizer is active to eliminate Android HAL mic contention.
      isUsingRecorderRef.current = false;
      recorderStarted = false;
    } else {
      try {
        await speechRecorder.start({ mode: "child-passage" });
        if (!isCurrent()) {
          speechRecorder.cancel();
          return false;
        }
        isUsingRecorderRef.current = true;
        recorderStarted = true;
      } catch (error) {
        if (!isCurrent()) return false;
        const message = error instanceof Error ? error.message : "";
        const errorName = error instanceof Error ? error.name : "";
        const isPermissionDenied =
          errorName === "NotAllowedError" ||
          errorName === "PermissionDeniedError" ||
          /permission|denied|từ chối|quyền micro/i.test(message);
        if (!message.toLowerCase().includes("not supported")) {
          if (mountedRef.current) {
            setConnectionState("reconnecting");
            setUiState(isPermissionDenied ? "microphone-denied" : "stt-error");
          }
          return false;
        }
        // Web Speech can still provide final transcript results without MediaRecorder.
        isUsingRecorderRef.current = false;
      }
    }

    isListeningActiveRef.current = true;
    recordingStartedAtRef.current = getRetryCaptureTimeMs();
    handledBeforeRestartRef.current = false;
    let browserRecognitionStarted = false;

    if (typeof window !== "undefined") {
      try {
        const win = window as unknown as WindowWithSpeech & {
          AudioContext?: typeof AudioContext;
          webkitAudioContext?: typeof AudioContext;
        };
        onBeforeExternalMicStartRef.current = () => {
          if (isUsingRecorderRef.current || speechRecorder.isRecording) {
            isUsingRecorderRef.current = false;
            recorderStarted = false;
            speechRecorder.cancel({ retainStream: false });
          }
        };
        const standbyRec = takeSessionStandbyRecognizer(sessionId);
        const SpeechRec = standbyRec
          ? null
          : (resolveLocalFirstSpeechRecognitionConstructor(
              win,
              speechService,
              // Recognize before aligning. Printed words are not evidence of
              // what the child said, even when the recognizer supports hotwords.
              () => ({
                sessionId,
                reduceSteadyHum: hum.current,
                matchesRecentPlayback: speechPlayer.matchesRecentPlayback,
                pageId: pageRef.current?.page_id ?? null,
              }),
              () => speechRecorder.getStream?.()?.getAudioTracks()?.[0],
              {
                onBeforeExternalMicStart: () =>
                  onBeforeExternalMicStartRef.current?.(),
              },
            ) as (new () => BrowserSpeechRecognition) | undefined);
        if (standbyRec || SpeechRec) {
          const rec = standbyRec ?? new SpeechRec!();
          const isLocalSegmentRec =
            rec instanceof LocalSegmentSpeechRecognition;
          if (!isLocalSegmentRec) {
            recordSttEngineUsage({
              provider: "browser",
              fallbackUsed: true,
              fallbackReason: "BROWSER_SPEECH_RECOGNITION",
            });
          }
          rec.continuous = true;
          rec.interimResults = true;
          rec.lang = "vi-VN";
          rec.maxAlternatives = 1;
          const recEpoch = isLocalSegmentRec
            ? rec.getEpoch() + 1
            : ++activeListeningEpochRef.current;
          const activeScope: CaptureScope | null = capturePage
            ? {
                sessionId,
                pageId: capturePage.page_id,
                revisionId: capturePage.page_revision_id,
                runId: runtime.getState().runId,
              }
            : null;
          captureScopeRef.current = activeScope;
          let lastAcceptedSeq = -1;
          let captureTimingOriginAt: number | undefined;
          let previousTimedWord: {
            word: WordTimestamp;
            spokenIndex: number;
            hasSharedClock: boolean;
          } | null = null;
          let previousAudioEnd: { at: number | null; playback: number } | null =
            null;
          const isFencedResult = (meta?: SegmentResultMeta): boolean => {
            if (
              activeScope &&
              captureScopeRef.current &&
              !sameCaptureScope(activeScope, captureScopeRef.current)
            ) {
              return false;
            }
            if (!meta) return true;
            if (
              isLocalSegmentRec &&
              meta.epoch !== undefined &&
              meta.epoch !== rec.getEpoch()
            ) {
              return false;
            }
            if (
              !isLocalSegmentRec &&
              meta.epoch !== undefined &&
              meta.epoch !== recEpoch
            ) {
              return false;
            }
            if (
              meta.sessionId !== undefined &&
              meta.sessionId !== null &&
              meta.sessionId !== sessionId
            ) {
              return false;
            }
            if (
              meta.pageId !== undefined &&
              meta.pageId !== null &&
              capturePage &&
              meta.pageId !== capturePage.page_id
            ) {
              return false;
            }
            return true;
          };

          if (isLocalSegmentRec) {
            rec.onBackgroundNoise = () => {
              if (
                !mountedRef.current ||
                alignmentEngineRef.current !== captureEngine ||
                captureScopeRef.current !== activeScope ||
                rec.getEpoch() !== recEpoch
              )
                return;
              // Stop advances the listening generation before it drains the
              // final PCM. Block a second decode even while the UI is closing.
              captureContainsNoiseOnlySegmentRef.current = true;
              if (!isCurrent()) return;
              markCaptureUncertain(captureEngine, capturePage);
              setLatestTranscript(
                adaptPersona(
                  "Cô chưa nghe rõ tiếng vừa rồi, con đọc lại rõ hơn một chút nhé.",
                ),
              );
            };
          }
          rec.onresult = (event: BrowserSpeechEvent) => {
            if (
              assistantAudioPlayingRef.current ||
              passageContainsHelpRef.current ||
              !mountedRef.current ||
              alignmentEngineRef.current !== captureEngine ||
              recognitionRef.current !== rec ||
              retryModeRef.current ||
              uiStateRef.current !== "reading"
            ) {
              return;
            }
            const audioQuality = speechRecorder.getQuality?.();
            if (
              audioQuality &&
              audioQuality.durationMs >= 300 &&
              audioQuality.status === "INVALID_AUDIO"
            ) {
              markCaptureUncertain(captureEngine, capturePage);
              setLatestTranscript(
                adaptPersona(
                  "Cô chưa nghe rõ tiếng vừa rồi, con đọc lại rõ hơn một chút nhé.",
                ),
              );
              return;
            }
            const engine = alignmentEngineRef.current;
            if (!engine || !mountedRef.current) return;
            const rt = ensureAutomationRuntime();
            const activeRunId = rt.getState().runId;
            rt.dispatch({ type: "SPEECH_ACTIVITY", runId: activeRunId });
            const isPhonicsCueUsable = (
              rawText: string,
              confidence?: number,
            ): boolean => {
              if (!hasUsablePhonicsBrowserConfidence(confidence)) return false;
              const activeReinforce =
                sentenceReinforcementRef.current.getActive();
              if (activeReinforce) {
                let nextIdx = 0;
                while (
                  nextIdx < activeReinforce.span.words.length &&
                  activeReinforce.matchedIndices.has(nextIdx)
                ) {
                  nextIdx += 1;
                }
                const reinforceTarget =
                  activeReinforce.span.words[nextIdx]?.text;
                return Boolean(
                  reinforceTarget &&
                  isLikelyPhonicsCueForWord(
                    rawText,
                    reinforceTarget,
                    sentenceReinforcementRef.current.getBufferedSpellingTokens(),
                  ),
                );
              }
              const targetId = engine.getSnapshot().currentWordId;
              const targetWord = (pageRef.current ?? capturePage)?.words.find(
                (w) => w.word_id === targetId,
              )?.text;
              return Boolean(
                targetWord &&
                isLikelyPhonicsCueForWord(
                  rawText,
                  targetWord,
                  engine.getBufferedSpellingTokens(),
                ),
              );
            };
            const quietCursorMatch = (
              text: string,
              confidence: number | undefined,
              final: boolean,
            ) => {
              const active = pageRef.current ?? capturePage;
              const cursor = engine.getSnapshot().currentWordId;
              if (!active || !cursor) return false;
              const at = active.words.findIndex(
                (word) => word.word_id === cursor,
              );
              return (
                at >= 0 &&
                matchesQuietCursor(
                  text,
                  active.words.slice(at, at + 3).map((word) => word.text),
                  confidence,
                  final,
                )
              );
            };
            let clearFinal = false;
            const newFinals = browserTranscriptCollectorRef.current.addResults(
              event,
              (part, usable, confidence, meta) => {
                if (!isFencedResult(meta)) {
                  return false;
                }
                const immediateWindowWords = (() => {
                  const activePage = pageRef.current ?? capturePage;
                  if (!activePage) return [] as string[];
                  const curId = engine.getSnapshot().currentWordId;
                  const curIdx = activePage.words.findIndex(
                    (w) => w.word_id === curId,
                  );
                  const startIdx = Math.max(0, curIdx >= 0 ? curIdx - 1 : 0);
                  return activePage.words
                    .slice(startIdx, startIdx + 6)
                    .map((w) => w.text);
                })();
                const quality = meta?.audioQuality?.status;
                if (
                  quality === "CLIPPING" ||
                  quality === "AUDIO_TOO_SHORT" ||
                  (quality === "LOW_VOLUME" &&
                    !quietCursorMatch(part, confidence, true))
                ) {
                  markCaptureUncertain(engine, capturePage);
                  rt.dispatch({ type: "UNSURE_POSITION", runId: activeRunId });
                  setLatestTranscript(
                    adaptPersona(
                      "Cô chưa nghe rõ tiếng vừa rồi, con đọc lại rõ hơn một chút nhé.",
                    ),
                  );
                  return false;
                }
                if (
                  passageContainsHelpRef.current ||
                  passageContainsSpellRef.current
                ) {
                  return false;
                }
                if (
                  !usable &&
                  !isPhonicsCueUsable(part, confidence) &&
                  !hasUsableChildWindowBrowserConfidence(
                    part,
                    immediateWindowWords,
                    confidence,
                  )
                ) {
                  markCaptureUncertain(engine, capturePage);
                  rt.dispatch({ type: "UNSURE_POSITION", runId: activeRunId });
                  return false;
                }
                // Benchmark/Production parity (ReadingEvidencePipeline):
                // drop implausibly fast STT bursts and out-of-order segment indices.
                const spokenTokenCount = tokenizeRealtimeText(part).length;
                if (
                  isImplausibleSpeechSpeed(
                    spokenTokenCount,
                    meta?.speechDurationMs,
                  )
                ) {
                  markCaptureUncertain(engine, capturePage);
                  rt.dispatch({ type: "UNSURE_POSITION", runId: activeRunId });
                  return false;
                }
                const segSeqMatch = meta?.segmentId?.match(/_(\d+)$/);
                const seqNum = segSeqMatch
                  ? Number.parseInt(segSeqMatch[1], 10)
                  : undefined;
                if (
                  seqNum !== undefined &&
                  Number.isFinite(seqNum) &&
                  seqNum < lastAcceptedSeq
                ) {
                  return false;
                }
                // Our own voice (including the echo after a sample ended) is
                // never the child's reading, nor a command. Forward `onsetAt`
                // so a child repeating right after TTS is never dropped as echo.
                if (
                  !echoGuard.evaluate({
                    text: part,
                    receivedAt: performance.now(),
                    onsetAt: meta?.onsetAt ?? null,
                    audioEndedAt: meta?.audioEndedAt ?? null,
                  }).accept
                ) {
                  return false;
                }
                if (seqNum !== undefined && Number.isFinite(seqNum)) {
                  lastAcceptedSeq = seqNum;
                }
                if (disambiguationPendingRef.current && capturePage) {
                  const [candA, candB] =
                    disambiguationPendingRef.current.candidates;
                  const answer = tokenizeVietnameseText(part)
                    .join(" ")
                    .replace(/^(?:con hỏi )?(?:chữ|tiếng|từ) /u, "");
                  const matches = [candA, candB].filter(
                    (candidate) =>
                      tokenizeVietnameseText(candidate.text).join(" ") ===
                      answer,
                  );
                  const chosen = matches.length === 1 ? matches[0] : null;
                  if (chosen) {
                    disambiguationPendingRef.current = null;
                    rt.dispatch({
                      type: "DISAMBIGUATION_RESOLVED",
                      wordId: chosen.word_id,
                    });
                    return false;
                  }
                  if (
                    tokenizeVietnameseText(part).length === 1 &&
                    parseVoiceIntent(part).type === "NONE"
                  )
                    return false;
                }
                if (
                  capturePage &&
                  isPassageSpellRequest(part, engine, capturePage)
                ) {
                  passageContainsSpellRef.current = true;
                  if (!isListeningActiveRef.current) engine.markUncertain();
                  return false;
                }
                if (
                  capturePage &&
                  isPassageHelpRequest(part, engine, capturePage)
                ) {
                  const ambiguous = findAmbiguousHelpTargets(
                    part,
                    engine,
                    capturePage,
                  );
                  if (ambiguous) {
                    disambiguationPendingRef.current = {
                      candidates: ambiguous,
                    };
                    rt.dispatch({
                      type: "DISAMBIGUATION_NEEDED",
                      candidates: [ambiguous[0].word_id, ambiguous[1].word_id],
                    });
                    return false;
                  }
                  passageContainsHelpRef.current = true;
                  if (!isListeningActiveRef.current) engine.markUncertain();
                  return false;
                }
                const upcomingStartIdx = capturePage
                  ? resolveWordArrayIndex(
                      capturePage.words,
                      engine.getSnapshot(),
                      capturePage.words.length,
                    )
                  : 0;
                const command = parseVoiceIntent(part, {
                  upcomingText: capturePage
                    ? capturePage.words
                        .slice(upcomingStartIdx, upcomingStartIdx + 12)
                        .map((word) => word.text)
                        .join(" ")
                    : "",
                });
                if (command.type === "STOP") {
                  rt.dispatch({ type: "PAUSE", by: "voice" });
                  void pauseReadingRef.current();
                  return false;
                }
                if (command.type === "WAIT") {
                  rt.dispatch({ type: "WAIT_REQUESTED" });
                  return false;
                }
                if (command.type === "TRY_MORE") {
                  rt.dispatch({ type: "TRY_MORE_REQUESTED" });
                  return false;
                }
                if (command.type === "REPLAY") {
                  void handleReadCurrentWord();
                  return false;
                }
                if (command.type === "RESUME") {
                  if (sentenceReinforcementRef.current.getActive()) {
                    void finishSentenceReinforcement(engine, false);
                  }
                  rt.dispatch({ type: "RESUME" });
                  return false;
                }
                if (command.type === "NEXT_PAGE") {
                  if (!automationRef.current.autoAdvance) {
                    void confirmCurrentPageCompleted();
                  }
                  return false;
                }
                // Sentence-level fluency reinforcement (G20): speech read back
                // for the full sentence (e.g. "Tôi ăn cơm") is evaluated strictly inside
                // SentenceReinforcementTracker — NEVER call engine.addFinalTranscript(part)
                // here so first-pass scores remain immutable and backend compare transcripts
                // stay 100% aligned with first-pass reading!
                if (sentenceReinforcementRef.current.getActive()) {
                  const activeSpan =
                    sentenceReinforcementRef.current.getActive()?.span ?? null;
                  if (isVoiceExitSentenceReinforcement(part)) {
                    void finishSentenceReinforcement(engine, false);
                    return false;
                  }
                  const outcome =
                    sentenceReinforcementRef.current.consumeSpeech(part);
                  setActiveSentenceReinforcement(
                    sentenceReinforcementRef.current.getActive(),
                  );
                  if (outcome === "completed") {
                    void finishSentenceReinforcement(engine, true);
                    return false;
                  }
                  if (
                    outcome === "ignored" &&
                    activeSpan &&
                    pageRef.current &&
                    shouldEscapeToUpcomingWords(
                      part,
                      pageRef.current.words.slice(activeSpan.endIndex + 1),
                    )
                  ) {
                    // Child clearly continued reading the next sentence -> auto-escape & score!
                    sentenceReinforcementRef.current.finishCurrent();
                    setActiveSentenceReinforcement(null);
                    // Fall through to normal alignment below so the child's next sentence is scored immediately
                  } else {
                    return false;
                  }
                }
                if (isLocalSegmentRec) {
                  liveWsTranscriptReceivedRef.current = true;
                }
                const helpedWordBefore =
                  pageHelpWordRef.current?.wordId ?? null;
                const prevSnapshot = engine.getSnapshot();
                const rejectedBefore = prevSnapshot.rejectedSegmentCount ?? 0;
                const correctedBeforeSize =
                  prevSnapshot.correctedWordIds?.size ?? 0;
                const slipBeforeSize =
                  prevSnapshot.selfCorrectedSlipWordIds?.size ?? 0;
                const spelledBeforeSize =
                  prevSnapshot.spelledOutWordIds?.size ?? 0;
                let scored = engine.addFinalTranscript(part, meta?.segmentId, {
                  unscored: !hasAlignedWordScores({
                    text: part,
                    words: meta?.words ?? null,
                  }),
                });
                if (
                  (scored.unclearPairCount ?? 0) >
                  (prevSnapshot.unclearPairCount ?? 0)
                ) {
                  setPreviewSnapshot(null);
                  if (
                    prevSnapshot.currentWordId &&
                    capturePage &&
                    isCurrent() &&
                    isListeningActiveRef.current &&
                    !echoGuard.isPlaying()
                  ) {
                    rt.dispatch({
                      type: "WORD_EVIDENCE",
                      runId: activeRunId,
                      pageId: capturePage.page_id,
                      revisionId: capturePage.page_revision_id,
                      wordId: prevSnapshot.currentWordId,
                      outcome: "unclear",
                      turnId: scored.unclearPairCount,
                    });
                  }
                  return false;
                }
                if ((scored.rejectedSegmentCount ?? 0) === rejectedBefore) {
                  if (
                    pageHelpWordRef.current &&
                    scored.spokenWords.length > prevSnapshot.spokenWords.length
                  )
                    pageHelpWordRef.current.awaitingAttempt = false;
                  // Confidence supplied by the browser, or local speech activity,
                  // must be independent of the text printed on this page.
                  clearFinal =
                    scored.spokenWords.length >
                      prevSnapshot.spokenWords.length &&
                    usable &&
                    (quality === undefined || quality === "OK") &&
                    (Boolean(
                      confidence && hasUsableBrowserConfidence(confidence),
                    ) ||
                      Boolean(
                        meta?.audioQuality?.status === "OK" &&
                        (meta.speechDurationMs ??
                          meta.audioQuality.speechDurationMs) > 0,
                      ) ||
                      hasAlignedWordScores({
                        text: part,
                        words: meta?.words ?? null,
                      }));
                  const spokenIndex = prevSnapshot.spokenWords.length;
                  const newSpoken = scored.spokenWords.slice(spokenIndex);
                  const segmentTimings = timingsForTranscript(
                    newSpoken.join(" "),
                    meta?.words,
                  );
                  const samePlayback =
                    previousAudioEnd?.playback ===
                    assistantPlaybackSeqRef.current;
                  let sharedWordBoundary = false;
                  if (segmentTimings.length > 0) {
                    const origin = meta?.wordTimingOriginAt;
                    const hasSharedClock =
                      origin !== undefined && Number.isFinite(origin);
                    if (hasSharedClock) captureTimingOriginAt ??= origin;
                    const offset = hasSharedClock
                      ? (origin - (captureTimingOriginAt ?? origin)) / 1000
                      : 0;
                    const timedWords = segmentTimings.map((word) => ({
                      ...word,
                      start: word.start + offset,
                      end: word.end + offset,
                    }));
                    sharedWordBoundary = Boolean(
                      samePlayback &&
                      hasSharedClock &&
                      previousTimedWord?.hasSharedClock &&
                      previousTimedWord.spokenIndex === spokenIndex - 1 &&
                      timedWords[0].start >= previousTimedWord.word.start,
                    );
                    if (sharedWordBoundary && previousTimedWord) {
                      scored = engine.addHesitations(
                        [previousTimedWord.word, ...timedWords],
                        previousTimedWord.spokenIndex,
                      );
                    } else {
                      scored = engine.addHesitations(timedWords, spokenIndex);
                      if (liveWordTimingsRef.current?.length)
                        liveWordTimingsRef.current = null;
                    }
                    liveWordTimingsRef.current?.push(...timedWords);
                    previousTimedWord = {
                      word: timedWords[timedWords.length - 1],
                      spokenIndex: spokenIndex + timedWords.length - 1,
                      hasSharedClock,
                    };
                  } else if (newSpoken.length > 0) {
                    liveWordTimingsRef.current = null;
                    previousTimedWord = null;
                  }
                  if (newSpoken.length > 0) {
                    // Prefer aligned word times. Fall back to measured capture
                    // boundaries when the provider has no shared word clock.
                    if (
                      !sharedWordBoundary &&
                      samePlayback &&
                      previousAudioEnd?.at != null &&
                      meta?.audioQuality &&
                      meta.onsetAt != null
                    ) {
                      engine.recordPauseBefore(
                        spokenIndex,
                        (meta.onsetAt - previousAudioEnd.at) / 1000,
                      );
                      scored = engine.getSnapshot();
                    }
                    previousAudioEnd = {
                      at: meta?.audioQuality
                        ? (meta.audioEndedAt ?? null)
                        : null,
                      playback: assistantPlaybackSeqRef.current,
                    };
                  }
                }
                applyRealtimeSnapshot(engine, scored);
                if (scored.spellingInProgress) {
                  rt.dispatch({
                    type: "SPEECH_ACTIVITY",
                    runId: activeRunId,
                    holdMs: 15_000,
                  });
                }
                if (capturePage)
                  publishPassageProgress(
                    rt,
                    capturePage,
                    prevSnapshot,
                    scored,
                    activeRunId,
                  );
                if (
                  scored.statusByWordId.get(helpedWordBefore ?? "")?.status ===
                    "MATCH" ||
                  (helpedWordBefore &&
                    scored.currentWordId !== helpedWordBefore)
                ) {
                  pageHelpWordRef.current = null;
                  if (
                    lastTrailingMismatchRef.current?.wordId === helpedWordBefore
                  ) {
                    lastTrailingMismatchRef.current = null;
                  }
                }
                const currentPhonicsLesson = activePhonicsLessonRef.current;
                if (
                  currentPhonicsLesson?.wordId &&
                  scored.statusByWordId.get(currentPhonicsLesson.wordId)
                    ?.status === "MATCH"
                ) {
                  dismissPhonicsCard();
                } else if (
                  currentPhonicsLesson?.plan.supported &&
                  scored.spellingInProgress &&
                  scored.currentWordId === currentPhonicsLesson.wordId
                ) {
                  setPhonicsStatusHint(
                    `Con đánh vần đúng nhịp rồi! Giờ con đọc trọn tiếng “${currentPhonicsLesson.plan.focusSyllable}” nhé!`,
                  );
                }

                // A final may arrive while the microphone drains. Keep its score,
                // but never let feedback from that turn replace the teacher's cue.
                if (
                  !isCurrent() ||
                  !isListeningActiveRef.current ||
                  echoGuard.isPlaying()
                ) {
                  return (scored.rejectedSegmentCount ?? 0) === rejectedBefore;
                }

                // Once reading moves on, retire praise for the preceding word.
                // A new correction in this same result can still earn its own cue.
                if (scored.currentWordId !== prevSnapshot.currentWordId) {
                  setCompanionBubble((previous) =>
                    previous?.mood === "celebrating" ? null : previous,
                  );
                }

                // Visual companion celebration for quick self-correction or phonics spelling
                if (
                  (scored.selfCorrectedSlipWordIds?.size ?? 0) > slipBeforeSize
                ) {
                  const slipId = [
                    ...(scored.selfCorrectedSlipWordIds ?? []),
                  ].at(-1);
                  const slipWord =
                    capturePage?.words.find((w) => w.word_id === slipId)
                      ?.text ?? "";
                  if (
                    slipWord &&
                    slipId &&
                    !helpedWordIdsRef.current.has(slipId) &&
                    !selfCorrectedPraiseNotedRef.current.has(slipId)
                  ) {
                    selfCorrectedPraiseNotedRef.current.add(slipId);
                    setCompanionBubble({
                      mood: "celebrating",
                      title: t("companion.quickFixTitle"),
                      message: promptSelectorRef.current.next(
                        "celebrateQuickSelfFix",
                        { word: slipWord },
                      ),
                    });
                  }
                } else if (
                  (scored.spelledOutWordIds?.size ?? 0) > spelledBeforeSize
                ) {
                  const spelledId = [...(scored.spelledOutWordIds ?? [])].at(
                    -1,
                  );
                  const spelledWord =
                    capturePage?.words.find((w) => w.word_id === spelledId)
                      ?.text ?? "";
                  if (spelledWord) {
                    setCompanionBubble({
                      mood: "celebrating",
                      title: t("companion.phonicsWinTitle"),
                      message: promptSelectorRef.current.next(
                        "spelledOutPraise",
                        { word: spelledWord },
                      ),
                    });
                  }
                }

                // After fixing a helped word, invite full-sentence reinforcement (G20).
                // On self-correction ("bàn… bạn") without needing help, NEVER stop mic
                // or interrupt with announceSentenceReinforcement — praise concisely!
                const resolvedWordId =
                  helpedWordBefore &&
                  scored.statusByWordId.get(helpedWordBefore)?.status ===
                    "MATCH"
                    ? helpedWordBefore
                    : (scored.correctedWordIds?.size ?? 0) > correctedBeforeSize
                      ? ([...(scored.correctedWordIds ?? [])].at(-1) ?? null)
                      : null;
                if (resolvedWordId && capturePage) {
                  const fixedWordText =
                    capturePage.words.find((w) => w.word_id === resolvedWordId)
                      ?.text ?? "";
                  const wasHelpedWord =
                    helpedWordIdsRef.current.has(resolvedWordId);
                  if (wasHelpedWord) {
                    const overcomeMessage = fixedWordText
                      ? promptSelectorRef.current.next(
                          "celebrateOvercameWord",
                          { word: fixedWordText },
                        )
                      : null;
                    if (overcomeMessage) {
                      setCompanionBubble({
                        mood: "celebrating",
                        title: t("companion.overcameWordTitle"),
                        message: overcomeMessage,
                      });
                    }
                    const reinforced = maybeArmSentenceReinforcement(
                      capturePage,
                      resolvedWordId,
                      "fixed",
                    );
                    if (reinforced && isCurrent()) {
                      void announceSentenceReinforcement(reinforced, engine);
                    }
                  } else if (
                    fixedWordText &&
                    isCurrent() &&
                    isListeningActiveRef.current &&
                    !selfCorrectedPraiseNotedRef.current.has(resolvedWordId)
                  ) {
                    selfCorrectedPraiseNotedRef.current.add(resolvedWordId);
                    setCompanionBubble({
                      mood: "celebrating",
                      title: t("companion.quickFixTitle"),
                      message: promptSelectorRef.current.next(
                        "celebrateQuickSelfFix",
                        { word: fixedWordText },
                      ),
                    });
                  }
                }
                // Speech that does not follow the book (TV, another speaker)
                // is neither scored nor kept in the page transcript.
                return (scored.rejectedSegmentCount ?? 0) === rejectedBefore;
              },
            );
            if (passageContainsSpellRef.current) {
              const activePage = pageRef.current ?? capturePage;
              if (activePage && isCurrent())
                void offerExplicitPhonicsHelp(engine, activePage);
              return;
            }
            if (passageContainsHelpRef.current) {
              const activePage = pageRef.current ?? capturePage;
              if (activePage && isCurrent())
                void offerPassageHelp(engine, activePage);
              return;
            }
            let interimText = "";
            const latestFinalText = newFinals.join(" ");
            if (latestFinalText.trim()) {
              sttNetworkErrorStreakRef.current = 0;
              lastSttTechnicalErrorCodeRef.current = null;
            }

            // 2. Lấy toàn bộ INTERIM hiện tại (kiểm tra fence, chất lượng âm & EchoGuard trước khi preview).
            for (let index = 0; index < event.results.length; index += 1) {
              const result = event.results[index] as
                | (BrowserSpeechEvent["results"][number] & SegmentResultMeta)
                | undefined;

              if (!result || result.isFinal) continue;
              if (!isFencedResult(result)) continue;
              const rawInterim = result[0]?.transcript?.trim() || "";
              const quality = result.audioQuality?.status;
              if (
                quality === "CLIPPING" ||
                quality === "AUDIO_TOO_SHORT" ||
                (quality === "LOW_VOLUME" &&
                  !quietCursorMatch(rawInterim, result[0]?.confidence, false))
              )
                continue;
              if (
                rawInterim &&
                !echoGuard.evaluate({
                  text: rawInterim,
                  receivedAt: performance.now(),
                  onsetAt: result.onsetAt ?? null,
                  audioEndedAt: result.audioEndedAt ?? null,
                }).accept
              ) {
                continue;
              }
              const conf = result[0]?.confidence;
              const part =
                rawInterim &&
                (hasUsableBrowserConfidence(conf) ||
                  isPhonicsCueUsable(rawInterim, conf) ||
                  hasUsableChildWindowBrowserConfidence(
                    rawInterim,
                    (() => {
                      const activePage = pageRef.current ?? capturePage;
                      if (!activePage) return [];
                      const curId = engine.getSnapshot().currentWordId;
                      const curIdx = activePage.words.findIndex(
                        (w) => w.word_id === curId,
                      );
                      const startIdx = Math.max(
                        0,
                        curIdx >= 0 ? curIdx - 1 : 0,
                      );
                      return activePage.words
                        .slice(startIdx, startIdx + 6)
                        .map((w) => w.text);
                    })(),
                    conf,
                  ))
                  ? rawInterim
                  : "";

              if (part) {
                sttNetworkErrorStreakRef.current = 0;
                interimText += (interimText ? " " : "") + part;
              }
            }

            if (interimText.trim()) {
              const preview = engine.previewAlignment(interimText);

              applyPreviewSnapshot(preview);
            } else {
              setPreviewSnapshot(null);
              if (alignmentEngineRef.current === engine) {
                setCurrentWordId(engine.getSnapshot().currentWordId);
              }
            }

            // 3b. Giao cho ReadingAutomationRuntime theo dõi lỗi chưa tự sửa (G27):
            const trailingMismatch = engine.getTrailingMismatch();
            lastTrailingMismatchRef.current = trailingMismatch;
            const trimmedInterim = interimText.trim();
            if (
              trailingMismatch &&
              clearFinal &&
              !trimmedInterim &&
              !engine.getSnapshot().spellingInProgress &&
              sentenceReinforcementRef.current.getActive() === null &&
              capturePage &&
              automationRef.current.assist &&
              trailingMismatch.seq > lastCoachedMismatchSeqRef.current
            ) {
              lastCoachedMismatchSeqRef.current = trailingMismatch.seq;
              rt.dispatch({
                type: "WORD_EVIDENCE",
                runId: activeRunId,
                pageId: capturePage.page_id,
                revisionId: capturePage.page_revision_id,
                wordId: trailingMismatch.wordId,
                outcome: "retry",
                turnId: trailingMismatch.seq,
              });
            }

            // 4. Cập nhật nội dung transcript (tránh setState lặp khi interim giống hệt,
            // và không bao giờ nối final đè sau interim chưa chốt của cùng một câu).
            if (!mountedRef.current) return;

            const committedTranscript = browserTranscriptCollectorRef.current
              .getTranscript()
              .trim();
            if (trimmedInterim) {
              const liveDisplay = [committedTranscript, trimmedInterim]
                .filter(Boolean)
                .join(" ");
              if (lastPreviewTranscriptRef.current !== liveDisplay) {
                lastPreviewTranscriptRef.current = liveDisplay;
                setLatestTranscript(liveDisplay);
              }
            } else if (latestFinalText.trim()) {
              lastPreviewTranscriptRef.current = null;
              setLatestTranscript(
                committedTranscript || latestFinalText.trim(),
              );
            }

            if (
              latestFinalText.trim() &&
              !trimmedInterim &&
              !sentenceReinforcementRef.current.getActive()
            ) {
              void autoCompletePageAfterFinalWordRef.current(
                engine.getSnapshot(),
              );
            }
          };

          rec.onerror = (event: BrowserSpeechErrorEvent) => {
            if (!mountedRef.current || recognitionRef.current !== rec) return;
            // Chrome often emits `aborted` when stopping recognition to play
            // an assistant sample. This is an expected handoff, not an STT
            // failure, and must not trigger a restart/error state.
            if (
              event.error === "aborted" ||
              event.error === "no-speech" ||
              assistantAudioPendingRef.current ||
              assistantAudioPlayingRef.current
            ) {
              return;
            }

            console.error(
              `[REALTIME STT ERROR] error=${String(event.error ?? "unknown")} recorderStarted=${String(recorderStarted)} browserRecognitionStarted=${String(browserRecognitionStarted)} isListeningActive=${String(isListeningActiveRef.current)}`,
            );

            if (event.error === "local-stt-unavailable") {
              lastSttTechnicalErrorCodeRef.current = "LOCAL_STT_UNAVAILABLE";
              recognitionRef.current = null;
              isListeningActiveRef.current = false;
              isUsingRecorderRef.current = false;
              speechRecorder.cancel();
              setIsMicRecording(false);
              setUiState("stt-error");
              setComparisonError(
                "Hệ thống nghe giọng đọc đang khởi động hoặc tạm chưa sẵn sàng. Ba mẹ vui lòng đợi ít giây rồi thử lại nhé.",
              );
              setLatestTranscript(
                "Hệ thống nghe giọng đọc tạm thời chưa sẵn sàng. Bé chờ một lát rồi đọc lại nhé.",
              );
              return;
            }

            if (event.error === "network") {
              sttNetworkErrorStreakRef.current += 1;
              lastSttTechnicalErrorCodeRef.current = "STT_NETWORK_ERROR";
              if (sttNetworkErrorStreakRef.current >= 3) {
                recognitionRef.current = null;
                setComparisonError(
                  "Mất kết nối tới hệ thống nghe giọng đọc. Bé kiểm tra lại mạng rồi bấm Thử lại nhé.",
                );
                isListeningActiveRef.current = false;
                isUsingRecorderRef.current = false;
                speechRecorder.cancel();
                setIsMicRecording(false);
                setUiState("stt-error");
              }
              return;
            }

            if (event.error === "stt-unavailable") {
              isListeningActiveRef.current = false;
              isUsingRecorderRef.current = false;
              recognitionRef.current = null;
              speechRecorder.cancel();
              setIsMicRecording(false);
              setUiState("stt-error");
              setLatestTranscript(
                adaptPersona(
                  "Nhận diện giọng nói đang tạm bận. Bé bấm Thử lại để tiếp tục nhé.",
                ),
              );
            } else if (
              event.error === "not-allowed" ||
              (!recorderStarted &&
                (event.error === "service-not-allowed" ||
                  event.error === "language-not-supported"))
            ) {
              automationRuntimeRef.current?.dispatch({
                type: "PERMISSION",
                granted: false,
              });
              isListeningActiveRef.current = false;
              isUsingRecorderRef.current = false;
              speechRecorder.cancel();
              setIsMicRecording(false);
              setUiState(
                event.error === "language-not-supported"
                  ? "stt-error"
                  : "microphone-denied",
              );
            } else if (
              event.error === "service-not-allowed" ||
              event.error === "language-not-supported"
            ) {
              // Keep MediaRecorder available without restarting a denied recognizer.
              recognitionRef.current = null;
            }
          };

          rec.onend = () => {
            if (recognitionRef.current !== rec) return;
            // A restarted recognizer still shares one MediaRecorder take.
            if (isLocalSegmentRec)
              handledBeforeRestartRef.current ||= rec.hasHandledLiveAudio();
            browserTranscriptCollectorRef.current.completeRecognitionCycle();

            if (
              mountedRef.current &&
              isListeningActiveRef.current &&
              sttNetworkErrorStreakRef.current < 6
            ) {
              const baseDelayMs = isAndroidNativeSpeechAvailable() ? 250 : 80;
              const restartDelayMs =
                sttNetworkErrorStreakRef.current > 0
                  ? Math.min(
                      3_000,
                      400 * 2 ** (sttNetworkErrorStreakRef.current - 1),
                    )
                  : baseDelayMs;
              if (sttRestartTimerRef.current !== null) {
                window.clearTimeout(sttRestartTimerRef.current);
              }
              sttRestartTimerRef.current = window.setTimeout(() => {
                sttRestartTimerRef.current = null;
                if (
                  isCurrent() &&
                  isListeningActiveRef.current &&
                  recognitionRef.current === rec &&
                  sttNetworkErrorStreakRef.current < 6
                ) {
                  try {
                    rec.start();
                  } catch {
                    // Previously collected final speech remains available.
                  }
                }
              }, restartDelayMs);
              return;
            }

            const resolveStop = browserStopResolveRef.current;
            if (resolveStop) resolveStop();
          };

          sttNetworkErrorStreakRef.current = 0;
          lastSttTechnicalErrorCodeRef.current = null;
          try {
            recognitionRef.current = rec;
            rec.start();
            browserRecognitionStarted = true;
            if (isLocalSegmentRec) {
              await rec.whenAudioGraphReady(800);
              if (!isCurrent()) {
                if (recognitionRef.current === rec) {
                  recognitionRef.current = null;
                }
                try {
                  rec.abort();
                } catch {
                  // Ignore cleanup error
                }
                return false;
              }
            }
          } catch {
            if (recognitionRef.current === rec) recognitionRef.current = null;
            // MediaRecorder remains the primary source when available.
          }
        }
      } catch (error) {
        console.warn("SpeechRecognition initialization skipped:", error);
      }
    }

    if (!recorderStarted && !browserRecognitionStarted) {
      isListeningActiveRef.current = false;
      if (mountedRef.current) {
        automationRuntimeRef.current?.dispatch({
          type: "RECOVER_START",
        });
        setConnectionState("reconnecting");
        setUiState("stt-error");
      }
      return false;
    }

    runtime.dispatch({
      type: "LISTEN_RESULT",
      runId: runtime.getState().runId,
      ok: true,
    });
    return true;
  }

  async function stopBrowserRecognition(
    options: { nonBlockingDrain?: boolean; releaseImmediately?: boolean } = {},
  ): Promise<void> {
    if (sttRestartTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(sttRestartTimerRef.current);
      sttRestartTimerRef.current = null;
    }
    try {
      cancelSessionStandbyRecognizer(sessionId);
    } catch {
      // Ignore standby cancel errors
    }
    const recognition = recognitionRef.current;
    if (!recognition) {
      browserTranscriptCollectorRef.current.completeRecognitionCycle();
      if (options.releaseImmediately) browserStopResolveRef.current?.();
      return;
    }

    isListeningActiveRef.current = false;
    // During interactive TTS handoff (tap word / read sample / preview),
    // LocalSegmentSpeechRecognition.stop() synchronously releases mic hardware
    // while draining in-flight network/WASM uploads asynchronously — never
    // stall TTS start up to 4.5s waiting for STT uploads to finish.
    if (
      options.releaseImmediately ||
      (options.nonBlockingDrain &&
        recognition instanceof LocalSegmentSpeechRecognition)
    ) {
      if (recognitionRef.current === recognition) {
        recognitionRef.current = null;
      }
      try {
        recognition.stop();
      } catch {
        // Ignore stop errors
      }
      browserTranscriptCollectorRef.current.completeRecognitionCycle();
      if (options.releaseImmediately) browserStopResolveRef.current?.();
      return;
    }
    // Allow LocalSegmentSpeechRecognition full WS flush/drain budget (3500-4000ms)
    // instead of prematurely cutting off the trailing sentence at 1500ms.
    const stopTimeoutMs =
      recognition instanceof LocalSegmentSpeechRecognition ? 4_500 : 1_500;

    await new Promise<void>((resolve) => {
      let settled = false;
      let fallbackTimer: number | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (fallbackTimer !== null) {
          window.clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        browserStopResolveRef.current = null;
        resolve();
      };

      browserStopResolveRef.current = finish;
      try {
        recognition.stop();
      } catch {
        browserTranscriptCollectorRef.current.completeRecognitionCycle();
        finish();
      }

      // Do not block session completion if a browser fails to dispatch onend.
      fallbackTimer = window.setTimeout(() => {
        if (settled) return;
        browserTranscriptCollectorRef.current.completeRecognitionCycle();
        finish();
      }, stopTimeoutMs);
    });

    if (recognitionRef.current === recognition) {
      recognitionRef.current = null;
    }
  }

  useEffect(() => {
    startListeningRef.current = startListening;
  });

  async function transcribeRecording(
    recording: Blob,
    timeoutMs: number,
    serverUnavailable: boolean,
  ): Promise<{ text: string; words: readonly WordTimestamp[] | null } | null> {
    transcriptionAbortRef.current?.abort();

    const controller = new AbortController();
    transcriptionAbortRef.current = controller;

    // The echo comparison is asynchronous. A new grant cannot authorize
    // a take that was private when the recorder stopped.
    const localAtStop = !canSendSpeech(recording);
    let requestedServerTranscript = false;
    try {
      if (
        speechPlayer.matchesRecentRecording &&
        (await speechPlayer.matchesRecentRecording(recording)) !== false
      )
        return null;
      if (!mountedRef.current || controller.signal.aborted) return null;
      // This transcript is assessed against the page after decoding. Keep
      // the expected answer out of the audio recognizer on this path too.
      const deviceOnly = localAtStop || !canSendSpeech(recording);
      const offline =
        serverUnavailable ||
        offlineSessionCtxRef.current !== null ||
        (typeof navigator !== "undefined" && navigator.onLine === false);
      if (
        (deviceOnly ||
          offline ||
          (isPermanentlyHostedLocalUnconfigured(
            getVoiceEngineHealthForRouting(),
          ) &&
            shouldPreferWarmWasmBatchStt())) &&
        detectBrowserWasmSttSupport().supported
      ) {
        const wasmDecoded = await getBrowserWasmSttClient().transcribeBlob(
          recording,
          {
            signal: controller.signal,
            timeoutMs,
          },
        );
        if (!mountedRef.current || controller.signal.aborted) return null;
        const wasmText = wasmDecoded.text?.normalize("NFC").trim() ?? "";
        if (wasmText) {
          const fallbackUsed =
            !deviceOnly && !isPermanentlyHostedLocalUnconfigured();
          recordSttEngineUsage({
            provider: "wasm",
            fallbackUsed,
            fallbackReason: fallbackUsed ? "LOCAL_STT_UNAVAILABLE" : null,
          });
        }
        return wasmText ? { text: wasmText, words: null } : null;
      }

      if (deviceOnly || offline) return null;
      requestedServerTranscript = true;
      const transcript = await speechService.transcribe(recording, {
        languageCode: "vi",
        signal: controller.signal,
        timeoutMs,
      });

      if (!mountedRef.current || controller.signal.aborted) return null;

      const text = transcript.text?.trim() ?? "";
      if (
        !text ||
        !hasUsableTranscript(transcript, speechRecorder.getQuality?.())
      )
        return null;

      return {
        text,
        words: transcript.words?.length ? transcript.words : null,
      };
    } catch (error) {
      // A failed echo check isn't permission to score this take. A failed
      // device decode isn't a second attempt by the child, either.
      if (
        requestedServerTranscript &&
        !controller.signal.aborted &&
        detectBrowserWasmSttSupport().supported
      ) {
        try {
          const wasmRes = await getBrowserWasmSttClient().transcribeBlob(
            recording,
            {
              signal: controller.signal,
              timeoutMs: 12_000,
              voicedDurationMs: speechRecorder.getQuality?.()?.speechDurationMs,
            },
          );
          const wasmText = wasmRes.text.normalize("NFC").trim();
          if (wasmText && mountedRef.current && !controller.signal.aborted) {
            recordSttEngineUsage({
              provider: "wasm",
              fallbackUsed: !isPermanentlyHostedLocalUnconfigured(),
              fallbackReason: isPermanentlyHostedLocalUnconfigured()
                ? null
                : "LOCAL_STT_UNAVAILABLE",
            });
            return { text: wasmText, words: null };
          }
        } catch {
          // Fall through cleanly to STT diagnostic handling below.
        }
      }
      if (!controller.signal.aborted) {
        if (isServiceError(error)) {
          if (isSttFallbackEligibleError(error)) {
            lastSttTechnicalErrorCodeRef.current = error.code;
          }
          console.warn("[STT SERVICE DIAGNOSTIC]", {
            code: error.code,
            status: error.status,
            request_id: error.request_id,
            retryable: error.retryable,
          });
        } else {
          console.error("Lỗi chuyển ghi âm thành văn bản:", error);
        }
      }
      return null;
    } finally {
      if (transcriptionAbortRef.current === controller) {
        transcriptionAbortRef.current = null;
      }
    }
  }

  async function stopListeningAndTranscribe(
    options: ListeningStopOptions = {},
  ): Promise<string> {
    if (listeningStopRef.current) return listeningStopRef.current;
    const pending = finishListening(options);
    listeningStopRef.current = pending;
    try {
      return await pending;
    } finally {
      if (listeningStopRef.current === pending) listeningStopRef.current = null;
    }
  }

  async function finishListening(
    options: ListeningStopOptions,
  ): Promise<string> {
    // Snapshot the page before waiting for asynchronous recorder/provider work.
    const targetPage = pageRef.current ?? page;
    const targetEngine = alignmentEngineRef.current;
    const captureGeneration = listeningGenerationRef.current;
    const drainGeneration = options.forPassageHelp
      ? assistantAudioGenerationRef.current
      : null;
    isListeningActiveRef.current = false;
    setPreviewSnapshot(null);

    // Route by this capture, never by the last engine badge. Preloading
    // and another panel may both change that badge while the mic is open.
    const liveTurn = recognitionRef.current;
    const segment =
      liveTurn instanceof LocalSegmentSpeechRecognition ? liveTurn : null;
    const alreadyHandled =
      handledBeforeRestartRef.current || segment?.hasHandledLiveAudio();
    const stopRecognitionPromise = stopBrowserRecognition({
      nonBlockingDrain: Boolean(
        options.nonBlockingDrain ?? options.skipBlockingUpload,
      ),
      releaseImmediately:
        options.releaseRecognitionImmediately ||
        options.confirmedTranscriptOnly,
    });

    // stop() synchronously flushes the last partial segment. It can be
    // the first point at which there is enough audio to identify a copy.
    const handledLive = alreadyHandled || segment?.hasHandledLiveAudio();
    if (options.confirmedTranscriptOnly) {
      // Final speech is already in the collector. Release the mic without
      // waiting for a second recording of the same confirmed words.
      isUsingRecorderRef.current = false;
      speechRecorder.cancel({ retainStream: false });
    }
    const stopRecorderPromise =
      !options.confirmedTranscriptOnly &&
      (isUsingRecorderRef.current || speechRecorder.isRecording)
        ? (async (): Promise<Blob | null> => {
            try {
              return await speechRecorder.stop();
            } catch (error) {
              speechRecorder.cancel();
              console.error("Lỗi khi dừng ghi âm:", error);
              return null;
            } finally {
              isUsingRecorderRef.current = false;
            }
          })()
        : Promise.resolve(null);

    const isCurrentCapture = () =>
      mountedRef.current &&
      (!targetPage ||
        (pageRef.current?.page_id === targetPage.page_id &&
          pageRef.current.page_revision_id === targetPage.page_revision_id)) &&
      targetEngine === alignmentEngineRef.current &&
      (!options.skipBlockingUpload ||
        captureGeneration === listeningGenerationRef.current) &&
      (drainGeneration === null ||
        drainGeneration === assistantAudioGenerationRef.current);

    const [, recording] = await Promise.all([
      stopRecognitionPromise,
      stopRecorderPromise,
    ]);
    // A delayed stop can outlive its revision before a transcription
    // controller exists. Do not start any recognition on the stale take.
    if (!isCurrentCapture()) return "";

    // This text already passed the browser evidence checks and was aligned
    // live. A subsequent recorder failure cannot invalidate it.
    const browserText = browserTranscriptCollectorRef.current
      .getTranscript()
      .trim();
    const handoff = options.preserveAlignment || options.forPassageHelp;

    const freshSttHealth = getVoiceEngineHealthForRouting();
    const sttPolicy = getVoicePolicyPreferences();
    const cloudSttAllowedByPolicy =
      sttPolicy.providerMode === "local_with_google_fallback" &&
      sttPolicy.allowGoogleSttFallback;
    const elevenLabsSttUsable = Boolean(
      cloudSttAllowedByPolicy &&
      freshSttHealth?.elevenlabs?.stt_configured &&
      !freshSttHealth?.elevenlabs?.stt_cooldown,
    );
    const googleSttUsable = Boolean(
      cloudSttAllowedByPolicy &&
      freshSttHealth?.google.stt_configured &&
      !freshSttHealth.google.stt_cooldown,
    );
    const cloudSttUsable =
      (cloudSttAllowedByPolicy && elevenLabsSttUsable) || googleSttUsable;
    const backendSttUnavailable =
      (isPermanentlyHostedLocalUnconfigured(freshSttHealth) &&
        !cloudSttUsable) ||
      (freshSttHealth !== null &&
        (!freshSttHealth.local.available || !freshSttHealth.local.stt_ready) &&
        !cloudSttUsable);
    const collectedLiveWords = liveWordTimingsRef.current?.length
      ? [...liveWordTimingsRef.current]
      : null;
    const hasSufficientLiveWsData =
      Boolean(browserText) &&
      (liveWsTranscriptReceivedRef.current || Boolean(collectedLiveWords));
    const captureStartedAt = recordingStartedAtRef.current;
    recordingStartedAtRef.current = null;

    const shouldTranscribeRecording = Boolean(
      // Silence/noise and a previously handled live take are not new evidence.
      !captureContainsNoiseOnlySegmentRef.current &&
      !passageContainsHelpRef.current &&
      !(handoff && browserText) &&
      !handledLive &&
      !hasSufficientLiveWsData &&
      recording &&
      recording.size > 0 &&
      !hasUnusableAudio(speechRecorder.getQuality?.()),
    );

    const applyFinishedResult = (
      elevenLabsResult: {
        text: string;
        words: readonly WordTimestamp[] | null;
      } | null,
    ): string => {
      if (!isCurrentCapture()) return "";
      let filteredResult = elevenLabsResult;
      if (
        !browserText &&
        filteredResult &&
        !echoGuard.evaluate({
          text: filteredResult.text,
          receivedAt: captureStartedAt ?? getRetryCaptureTimeMs(),
        }).accept
      ) {
        filteredResult = null;
      }
      if (
        !browserText &&
        filteredResult &&
        targetPage &&
        targetEngine &&
        isPassageHelpRequest(filteredResult.text, targetEngine, targetPage)
      ) {
        passageContainsHelpRef.current = true;
        if (!options.forPassageHelp) targetEngine.markUncertain();
        filteredResult = null;
      }

      // Preserve the final source already consumed by live alignment. A later
      // provider result must not give reports a different first-pass assessment.
      const resolvedText = resolveTranscriptForSegment(
        filteredResult?.text,
        browserText,
      );
      if (!mountedRef.current) return "";
      if (
        !resolvedText &&
        !passageContainsHelpRef.current &&
        !options.forPassageHelp
      ) {
        markCaptureUncertain(targetEngine, targetPage);
        const sttErrCode = lastSttTechnicalErrorCodeRef.current;
        if (sttErrCode) {
          setComparisonError(
            "Bộ nhận diện giọng nói trên máy hiện chưa sẵn sàng. Ba mẹ bật Local Voice Worker (hoặc bật Dự phòng Online trong Cài đặt giọng) rồi thử lại nhé; kết quả của bé không bị tính sai.",
          );
        } else {
          setComparisonError(t("session.uncertainSpeechRetained"));
        }
      }
      if (
        resolvedText &&
        !browserText &&
        targetEngine &&
        targetEngine.isOffTopicText(resolvedText, {
          unscored: !hasAlignedWordScores({
            text: resolvedText,
            words: filteredResult?.words ?? null,
          }),
        })
      ) {
        // Provider text that does not follow the book is not the child reading.
        markCaptureUncertain(targetEngine, targetPage);
        if (!options.preserveAlignment) {
          setLatestTranscript(resolvedText);
          setComparisonError(null);
        }
      } else if (resolvedText && targetPage) {
        const timings = timingsForTranscript(
          resolvedText,
          filteredResult?.words ?? collectedLiveWords,
        );
        liveWordTimingsRef.current = [];
        liveWsTranscriptReceivedRef.current = false;
        recordSpokenText(resolvedText, targetPage, timings);

        if (targetEngine && alignmentEngineRef.current === targetEngine) {
          let snapshot = targetEngine.getSnapshot();
          if (!browserText) {
            const beforeBatch = snapshot;
            snapshot = targetEngine.addFinalTranscript(
              resolvedText,
              undefined,
              {
                unscored: !hasAlignedWordScores({
                  text: resolvedText,
                  words: filteredResult?.words ?? null,
                }),
              },
            );
            if (
              pageHelpWordRef.current &&
              snapshot.spokenWords.length > beforeBatch.spokenWords.length
            )
              pageHelpWordRef.current.awaitingAttempt = false;
            const runtime = automationRuntimeRef.current;
            if (
              options.forPassageHelp &&
              runtime &&
              assistantAudioPendingRef.current &&
              !assistantAudioPlayingRef.current
            ) {
              publishPassageProgress(
                runtime,
                targetPage,
                beforeBatch,
                snapshot,
                runtime.getState().runId,
              );
            }
          }
          if (!options.preserveAlignment && options.finishAlignment !== false) {
            snapshot = finishPassageAlignment(targetEngine);
          }
          if (timings.length && !browserText) {
            snapshot = targetEngine.addHesitations(
              timings,
              snapshot.spokenWords.length - timings.length,
            );
          }
          if (
            !options.preserveAlignment ||
            !browserText ||
            timings.length > 0
          ) {
            applyRealtimeSnapshot(targetEngine, snapshot);
          }
          if (!options.preserveAlignment) {
            setLatestTranscript(resolvedText);
            setComparisonError(null);
          }
        }
      }

      return resolvedText ?? "";
    };

    if (options.skipBlockingUpload) {
      // Interactive TTS handoff (tap word / read sample / preview): mic &
      // recorder are already stopped immediately above; run any pending STT
      // reconciliation in the background (page-fenced) so TTS playback starts
      // right away instead of blocking 4-10s on STT HTTP upload.
      if (shouldTranscribeRecording && recording) {
        void transcribeRecording(recording, 4_000, backendSttUnavailable).then(
          (res) => {
            applyFinishedResult(res);
          },
        );
        return browserText;
      }
      return applyFinishedResult(null);
    }

    let elevenLabsResult: {
      text: string;
      words: readonly WordTimestamp[] | null;
    } | null = null;
    if (shouldTranscribeRecording && recording) {
      elevenLabsResult = await transcribeRecording(
        recording,
        handoff ? 4_000 : 10_000,
        backendSttUnavailable,
      );
    }
    return applyFinishedResult(elevenLabsResult);
  }

  async function playAssistantAudio(
    play: () => Promise<void>,
    resumeForPractice = false,
    resumeAfterPlayback = true,
    captureMode: "standard" | "align-passage" | "fast-playback" = "standard",
  ): Promise<void> {
    clearInterruptedSample();
    const alignBeforePassageHelp = captureMode === "align-passage";
    const fastPlaybackStart = captureMode === "fast-playback";
    retryPlayback.stop();
    const wasListening =
      isMicRecording ||
      isListeningActiveRef.current ||
      isUsingRecorderRef.current ||
      speechRecorder.isRecording ||
      retryRecorderActiveRef.current ||
      countdown !== null;
    assistantAudioResumeRequestedRef.current ||=
      wasListening || resumeForPractice;
    assistantAudioPendingRef.current = true;
    // End the child's feedback turn before releasing the mic. The new cue
    // can install its own teaching/comfort bubble once playback starts.
    setCompanionBubble(null);
    assistantTurnSpokenRef.current = [];
    listeningGenerationRef.current += 1;
    const generation = ++assistantAudioGenerationRef.current;
    setCountdown(null);
    cancelSessionStandbyRecognizer(sessionId);
    setPreviewSnapshot(null);
    let playbackFailed = false;
    let playAborted = false;
    try {
      if (retryModeRef.current) {
        // Retry mode has its own capture lifecycle. Cancel that capture without
        // transcribing it, and release MediaStream tracks before TTS playback so
        // Android restores loudspeaker USAGE_MEDIA instead of MODE_IN_COMMUNICATION.
        retryListeningWantedRef.current = false;
        retryShouldRestartRef.current = false;
        isListeningActiveRef.current = false;
        clearRetryCaptureTimeout();
        retryRecorderActiveRef.current = false;
        isUsingRecorderRef.current = false;
        speechRecorder.cancel({ retainStream: false });
        await stopBrowserRecognition({ releaseImmediately: fastPlaybackStart });
        if (mountedRef.current) setIsMicRecording(false);
      } else if (
        isMicRecording ||
        isListeningActiveRef.current ||
        isUsingRecorderRef.current ||
        speechRecorder.isRecording
      ) {
        let stopTimedOut = false;
        let stopTimeoutId: number | null = null;
        try {
          setPreviewSnapshot(null);
          await Promise.race([
            stopListeningAndTranscribe({
              finishAlignment: false,
              preserveAlignment: !alignBeforePassageHelp,
              forPassageHelp: alignBeforePassageHelp,
              nonBlockingDrain: !alignBeforePassageHelp,
              skipBlockingUpload: !alignBeforePassageHelp,
              releaseRecognitionImmediately: fastPlaybackStart,
              confirmedTranscriptOnly:
                fastPlaybackStart &&
                Boolean(
                  browserTranscriptCollectorRef.current.getTranscript().trim(),
                ),
            }),
            new Promise<void>((resolve) => {
              stopTimeoutId = window.setTimeout(
                () => {
                  stopTimedOut = true;
                  resolve();
                },
                fastPlaybackStart
                  ? PLAYBACK_CAPTURE_RELEASE_MS
                  : alignBeforePassageHelp
                    ? 4_500
                    : 1_500,
              );
            }),
          ]);
        } catch {
          speechRecorder.cancel({ retainStream: false });
        } finally {
          if (stopTimeoutId !== null) {
            window.clearTimeout(stopTimeoutId);
          }
          if (stopTimedOut) {
            isListeningActiveRef.current = false;
            isUsingRecorderRef.current = false;
            if (alignBeforePassageHelp) transcriptionAbortRef.current?.abort();
            if (fastPlaybackStart) {
              void stopBrowserRecognition({ releaseImmediately: true });
            }
            speechRecorder.cancel({ retainStream: false });
          }
          if (mountedRef.current) setIsMicRecording(false);
        }
      } else {
        // A recognition instance can outlive a stale UI/ref state. Always
        // stop it and release any permission-preflight stream before playback,
        // even when the recorder looks idle.
        speechRecorder.cancel({ retainStream: false });
        isUsingRecorderRef.current = false;
        await stopBrowserRecognition({
          nonBlockingDrain: !alignBeforePassageHelp,
          releaseImmediately: fastPlaybackStart,
        });
      }

      if (
        !mountedRef.current ||
        generation !== assistantAudioGenerationRef.current
      ) {
        return;
      }

      // Ensure session lock exists if playback starts before mount /voice/status finishes.
      if (getActiveSessionVoiceLock()?.sessionId !== sessionId) {
        lockSessionVoice(sessionId);
      }

      assistantAudioPlayingRef.current = true;
      await play();
    } catch (error) {
      const aborted =
        typeof error === "object" &&
        error !== null &&
        "name" in error &&
        (error as { name?: unknown }).name === "AbortError";
      playAborted = aborted;
      playbackFailed = !aborted;
      throw error;
    } finally {
      if (generation === assistantAudioGenerationRef.current) {
        assistantAudioPlayingRef.current = false;
        assistantAudioPendingRef.current = false;

        if (playbackFailed) {
          assistantAudioResumeRequestedRef.current = false;
          retryResumeAfterAssistantAudioRef.current = null;
          pendingSentenceReinforcementRef.current = null;
          tutorResumeMicAfterPlaybackRef.current = false;
        } else {
          if (!playAborted) {
            const queuedReinforce = pendingSentenceReinforcementRef.current;
            pendingSentenceReinforcementRef.current = null;
            if (
              queuedReinforce &&
              mountedRef.current &&
              !retryModeRef.current &&
              sentenceReinforcementRef.current.getActive()
            ) {
              void announceSentenceReinforcement(
                queuedReinforce.active,
                queuedReinforce.engine,
              );
              return;
            }
          } else {
            pendingSentenceReinforcementRef.current = null;
          }

          const retryCandidate = retryResumeAfterAssistantAudioRef.current;
          retryResumeAfterAssistantAudioRef.current = null;
          if (
            retryCandidate &&
            retryModeRef.current &&
            isActiveRetryCandidate(retryCandidate)
          ) {
            // If a child stops a retry sample early (for example from voice
            // settings), restore capture after the TTS promise has settled.
            await startRetryRecognition(retryCandidate);
            return;
          }

          const shouldResume = assistantAudioResumeRequestedRef.current;
          assistantAudioResumeRequestedRef.current = false;
          // A synthesis failure must reach the caller before any new capture.
          // Starting STT here can replace the recoverable TTS error with a mic
          // error or invalidate the sample generation before its catch runs.
          if (
            !playAborted &&
            resumeAfterPlayback &&
            shouldResume &&
            mountedRef.current &&
            uiStateRef.current === "reading" &&
            !retryModeRef.current
          ) {
            const resumed = await startListening();
            if (mountedRef.current) setIsMicRecording(resumed);
          }

          if (
            tutorResumeMicAfterPlaybackRef.current &&
            !playAborted &&
            mountedRef.current &&
            !retryModeRef.current
          ) {
            tutorResumeMicAfterPlaybackRef.current = false;
            const resumed = await startListening();
            if (mountedRef.current) setIsMicRecording(resumed);
          }
        }
      }
    }
  }

  function clearWordPlayback(): void {
    manualPlaybackRef.current = null;
    phonicsAudioGenerationRef.current = null;
    setActivePhonicsStepIndex(null);
    setActivePhonicsUnitIndex(null);
    setIsPlayingPhonicsLesson(false);
    setIsReadingWord(false);
  }

  function clearInterruptedSample(): void {
    if (!interruptedSampleRef.current) return;
    interruptedSampleRef.current = null;
    setInterruptedSample(null);
    lastFailedTtsActionRef.current = null;
  }

  function preventAssistantAudioResume(): void {
    clearInterruptedSample();
    assistantAudioGenerationRef.current += 1;
    // An invalidated turn cannot clear its controls in its own finally block.
    // Keep the selected word and lesson, but release playback immediately.
    clearWordPlayback();
    setPageSample(null);
    tutorPlaybackGenerationRef.current += 1;
    tutorResumeMicAfterPlaybackRef.current = false;
    tutorResumeListeningRef.current = false;
    setTutorPlayback(null);
    assistantAudioResumeRequestedRef.current = false;
    retryResumeAfterAssistantAudioRef.current = null;
    assistantAudioPendingRef.current = false;
    assistantAudioPlayingRef.current = false;
    isVoicePreviewPlayingRef.current = false;
  }

  function handleVoicePreview(sample: string): Promise<void> {
    if (assistantAudioPendingRef.current || assistantAudioPlayingRef.current) {
      stopAssistantAudio();
    }
    if (retryModeRef.current) {
      cancelRetryRecognition();
    }
    isVoicePreviewPlayingRef.current = true;
    const generation = assistantAudioGenerationRef.current + 1;
    return playAssistantAudio(
      async () => {
        const id = `voice-preview-${(assistantPlaybackSeqRef.current += 1)}`;
        echoGuard.playbackStarted(id, sample, performance.now());
        let audioPlayed = false;
        let playbackFailed = false;
        try {
          await speechPlayer.playWithWordTimings(
            sample.split(" "),
            {
              text: sample,
              bookId: null,
              pageId: null,
              pageRevisionId: null,
              isPrivateBook: false,
              cacheScope: "COACHING",
              bypassSessionLock: true,
              utteranceKind: "voice_preview",
              onPlay: () => {
                audioPlayed = true;
              },
            },
            currentAudioFallback(() =>
              speechPlayer.play(sample, {
                coaching: true,
                cacheScope: "COACHING",
                isPrivateBook: false,
                bypassSessionLock: true,
                utteranceKind: "voice_preview",
                onPlay: () => {
                  audioPlayed = true;
                },
              }),
            ),
          );
        } catch (error) {
          playbackFailed = true;
          throw error;
        } finally {
          if (playbackFailed && !audioPlayed) {
            echoGuard.discardPlayback(id);
          } else {
            echoGuard.playbackEnded(id, performance.now());
          }
        }
      },
      false,
      false,
    ).finally(() => {
      if (generation === assistantAudioGenerationRef.current)
        isVoicePreviewPlayingRef.current = false;
    });
  }

  function clearRetryCaptureTimeout(): void {
    if (retryCaptureTimeoutRef.current !== null) {
      window.clearTimeout(retryCaptureTimeoutRef.current);
      retryCaptureTimeoutRef.current = null;
    }
  }

  const cancelExternalRetryOnPolicyChange = useEffectEvent(() => {
    if (!retryMayUseExternalMicRef.current) return;
    retryMayUseExternalMicRef.current = false;
    if (!retryListeningWantedRef.current || !recognitionRef.current) return;
    cancelRetryRecognition({ retainStream: false });
    setRetryFeedback("microphone-unavailable");
    setLatestTranscript(t("session.recUnsupportedBrowser"));
  });

  function cancelRetryRecognition({
    preserveProcessing = false,
    retainStream = true,
  } = {}): void {
    // Vô hiệu hóa callback và request thuộc lượt retry cũ.
    retryAttemptIdRef.current += 1;
    restoredRetryCueRef.current = null;
    retryResumeAfterAssistantAudioRef.current = null;

    retryAbortControllerRef.current?.abort();
    retryAbortControllerRef.current = null;

    retryListeningWantedRef.current = false;
    retryShouldRestartRef.current = false;
    isListeningActiveRef.current = false;

    if (!preserveProcessing) {
      retryProcessingRef.current = false;
    }

    clearRetryCaptureTimeout();
    if (retryRecognitionRestartRef.current !== null) {
      window.clearTimeout(retryRecognitionRestartRef.current);
      retryRecognitionRestartRef.current = null;
    }

    const recognition = recognitionRef.current;
    recognitionRef.current = null;

    if (cancelRetryRecognitionStopRef.current) {
      cancelRetryRecognitionStopRef.current();
    } else if (recognition) {
      try {
        if (!retainStream && recognition.abort) recognition.abort();
        else recognition.stop();
      } catch {
        // Recognition có thể đã kết thúc.
      }
    }

    if (retryRecorderActiveRef.current || !retainStream) {
      retryRecorderActiveRef.current = false;
      speechRecorder.cancel({ retainStream });
    }

    if (mountedRef.current) {
      setIsMicRecording(false);
    }
  }

  function stopAssistantAudio(): void {
    const preview = isVoicePreviewPlayingRef.current;
    const interruptedRetry =
      !preview &&
      retryModeRef.current &&
      (assistantAudioPlayingRef.current || assistantAudioPendingRef.current)
        ? retryCandidatesRef.current[retryPositionRef.current]
        : null;
    if (preview && retryModeRef.current) retryAttemptIdRef.current += 1;
    // A stopped clip may still resolve successfully. Invalidate its remaining
    // steps and microphone callbacks before asking the player to stop.
    preventAssistantAudioResume();
    if (interruptedRetry) showRetryChoice(interruptedRetry);
    speechPlayer.stop();
  }

  function offerInterruptedSample(target: InterruptedTarget) {
    const active = pageRef.current ?? page;
    preventAssistantAudioResume();
    if (!mountedRef.current || !active || document.hidden) return;
    if (retryModeRef.current) {
      cancelRetryRecognition({ retainStream: false });
      setRetryFeedback("waiting");
    } else {
      speechRecorder.cancel({ retainStream: false });
      setIsMicRecording(false);
    }
    const pending: InterruptedSample = {
      ...target,
      pageId: active.page_id,
      revision: active.page_revision_id ?? null,
    };
    interruptedSampleRef.current = pending;
    setInterruptedSample(pending);
    setUiState("tts-error");
  }

  async function handleReadSample() {
    if (retryModeRef.current) {
      const candidate = retryCandidatesRef.current[retryPositionRef.current];
      if (!candidate) return;
      if (speechPlayer.isPlaying) {
        stopAssistantAudio();
        setIsReadingWord(false);
        return;
      }
      const waitForChoice =
        needsManualRetry() ||
        retryFeedback === "awaiting-choice" ||
        retryFeedback === "completed-retry" ||
        retryResolvedKeysRef.current.has(retryCandidateKey(candidate));
      cancelRetryRecognition({ retainStream: !waitForChoice });
      void playRetryInstructionAndListen(
        candidate,
        waitForChoice ? undefined : prepareRetryMicrophone(),
        "sample",
        !waitForChoice,
      );
      return;
    }
    if (isBusy && !speechPlayer.isPlaying) return;
    const active = manualPlaybackRef.current;
    if (active && active.generation === assistantAudioGenerationRef.current) {
      if (
        active.kind === "page" ||
        !page ||
        !(await switchReadingPlayback("page", null, page.page_revision_id))
      )
        return;
    } else if (speechPlayer.isPlaying) {
      stopAssistantAudio();
      return;
    }
    if (!page) return;

    const rawText = page.text || page.words.map((w) => w.text).join(" ") || "";
    const fullText = rawText.trim();
    if (!fullText) return;

    const words = page.words;
    if (!words.length) return;

    if (assistantAudioPendingRef.current || assistantAudioPlayingRef.current)
      stopAssistantAudio();
    if (uiStateRef.current === "tts-error") {
      setUiState("reading");
    }
    setPreviewSnapshot(null);
    setIsReadingWord(false);
    // Only the sample highlight moves. Keep the child's reading position intact.
    setPageSample({ wordId: words[0].word_id });
    const sampleGeneration = assistantAudioGenerationRef.current + 1;
    const startBy = performance.now() + READING_SAMPLE_START_BUDGET_MS;
    const isCurrentSample = () =>
      mountedRef.current &&
      sampleGeneration === assistantAudioGenerationRef.current;

    try {
      await playAssistantAudio(
        () =>
          playPageSampleGuarded(
            words.map((word) => word.text),
            {
              text: fullText,
              startBy,
              onPlay: () => {
                if (!isCurrentSample()) return;
                lastFailedTtsActionRef.current = null;
                setPageSample({ wordId: words[0].word_id });
              },
              onWordChange: (index) => {
                if (!isCurrentSample()) return;
                if (index < 0) setPageSample({ wordId: null });
                else if (words[index])
                  setPageSample({ wordId: words[index].word_id });
              },
              onEnded: () => {
                if (isCurrentSample()) setPageSample(null);
              },
            },
          ),
        false,
        true,
        "fast-playback",
      );
      if (isCurrentSample()) lastFailedTtsActionRef.current = null;
    } catch (error) {
      if (!isCurrentSample()) return;
      if (error instanceof Error && error.name === "AbortError") return;
      // Do NOT auto-resume the microphone when TTS sample playback failed.
      lastFailedTtsActionRef.current = "page_sample";
      if (isInterruptedPlayback(error)) {
        offerInterruptedSample({ kind: "page_sample" });
        return;
      }
      preventAssistantAudioResume();
      setUiState("tts-error");
    } finally {
      if (isCurrentSample()) setPageSample(null);
    }
  }

  async function handleToggleListening() {
    if (document.hidden) return;
    if (readingChoice && !retryModeRef.current) {
      chooseReading("retry");
      return;
    }
    if (uiStateRef.current === "tts-error") {
      clearInterruptedSample();
      setUiState("reading");
    }
    if (retryModeRef.current) {
      const candidate = retryCandidatesRef.current[retryPositionRef.current];
      if (!candidate || isBusy || retryProcessingRef.current) return;

      if (isMicRecording) {
        await stopRetryListeningAndTranscribe(candidate);
      } else {
        retryCurrentWord(false);
      }
      return;
    }
    if (isBusy && !speechPlayer.isPlaying) return;
    micIntent.current++;
    setCountdown(null);
    if (speechPlayer.isPlaying) {
      preventAssistantAudioResume();
      speechPlayer.stop();
    }
    if (isMicRecording) {
      automationRuntimeRef.current?.dispatch({
        type: "PAUSE",
        by: "child",
        micHandoff: true,
      });
      setIsBusy(true);
      try {
        await stopListeningAndTranscribe({ finishAlignment: false });
        if (mountedRef.current) setIsMicRecording(false);
        const snapshot = alignmentEngineRef.current?.getSnapshot();
        if (snapshot) {
          await autoCompletePageAfterFinalWordRef.current(snapshot);
        }
      } finally {
        if (mountedRef.current) {
          setIsMicRecording(false);
          setIsBusy(false);
        }
      }
    } else {
      setIsBusy(true);
      try {
        captureInterruptedRef.current = false;
        const ok = await startListening();
        if (mountedRef.current && ok) {
          setIsMicRecording(true);
        }
      } finally {
        if (mountedRef.current) {
          setIsBusy(false);
        }
      }
    }
  }

  async function startReading() {
    if (frozenPageAssessmentsRef.current) {
      setConfirmFinish(true);
      return;
    }
    if (isBusy || document.hidden || !page) return;

    const intent = micIntent.current;
    captureInterruptedRef.current = false;
    setIsBusy(true);

    try {
      const nextState = await services.readingSocketAdapter.sendControl(
        sessionId,
        "start",
      );

      if (!mountedRef.current || intent !== micIntent.current) return;

      setCanonicalState(nextState);
      setConnectionState("connected");
      setUiState("reading");
      setIsMicRecording(false);

      // Xóa dữ liệu transcript của buổi đọc mới.
      transcriptsListRef.current = [];
      pageTranscriptsRef.current.clear();
      completedPageAssessmentsRef.current.clear();
      setUncertainWordIds(new Set());
      setReportState("saved");
      browserTranscriptCollectorRef.current.reset();
      retryWordsByIdRef.current.clear();
      retryCandidatesRef.current = [];
      retryModeRef.current = false;
      retryListeningWantedRef.current = false;
      retryProcessingRef.current = false;
      setRetryMode(false);
      setRetryCandidates([]);
      setRetryConfirmedWordIds(new Set());
      setHasAssistedRetry(false);
      setRetryWordPosition(0);
      setRetryFeedback("waiting");

      // Reset toàn bộ trạng thái nhận diện.
      helpedWordIdsRef.current.clear();
      assistedMatchesRef.current.clear();
      parentTurnWordIdsRef.current.clear();
      modeledRetryKeysRef.current.clear();
      retrySupportByKeyRef.current.clear();
      gaveUpWordIdsRef.current.clear();
      selfCorrectedPraiseNotedRef.current.clear();
      inlineSelfCorrectedWordIdsRef.current = new Set();
      setInlineSelfCorrectedWordIds(inlineSelfCorrectedWordIdsRef.current);
      pageHelpWordRef.current = null;
      setCompanionBubble(null);
      disambiguationPendingRef.current = null;
      lastTrailingMismatchRef.current = null;
      setAssistedWordIds(new Set());
      setPresencePaused(false);
      correctWordIdsRef.current.clear();
      mispronouncedWordIdsRef.current.clear();
      skippedWordIdsRef.current.clear();
      repeatedWordIdsRef.current.clear();
      hesitationWordIdsRef.current.clear();

      failedWordsSetRef.current.clear();
      spokenWordsSetRef.current.clear();

      setCorrectWordIds(new Set());
      setMispronouncedWordIds(new Set());
      setSkippedWordIds(new Set());
      setRepeatedWordIds(new Set());
      setHesitationWordIds(new Set());
      setSpokenWords(new Set());

      // Reset alignment engine cho trang hiện tại.
      lastPreviewWordIndexRef.current = -1;
      const initialSnapshot = alignmentEngineRef.current?.reset();
      setLinePrompt(null);

      if (initialSnapshot) {
        if (page) syncLineLocation(page, initialSnapshot);
        setCurrentWordId(initialSnapshot.currentWordId);
      } else if (page?.words.length) {
        setCurrentWordId(page.words[0].word_id);
      }

      setLatestTranscript("");
      setComparisonResult(null);
      setComparisonError(null);

      // The session can finish opening after the child has left and returned.
      if (document.hidden || captureInterruptedRef.current) {
        setCanonicalState("PAUSED");
        setUiState("paused");
        return;
      }

      // Pre-warm the microphone stream, standby AudioContext/AudioWorklet,
      // and WASM STT + TTS engines during the 3s countdown on Web (never on
      // Android APK where native SpeechRecognizer owns HAL mic) so the first
      // letter/word is captured & recognized immediately when countdown hits 0.
      void awaitVoiceEnginesReadyBeforeListening(2_800).catch(() => undefined);
      if (!shouldPreferAndroidNativeStt()) {
        cancelSessionStandbyRecognizer(sessionId);
        // start() joins this request. Bound the permission wait from the
        // initial gesture, even if the browser keeps the prompt open.
        const prepPromise = speechRecorder.prepare("child-passage").then(
          () => speechRecorder.getStream?.()?.getAudioTracks()?.[0],
          () => undefined,
        );
        if (typeof window !== "undefined") {
          const win = window as unknown as WindowWithSpeech;
          const StandbyCtor = resolveLocalFirstSpeechRecognitionConstructor(
            win,
            speechService,
            () => ({
              sessionId,
              reduceSteadyHum: hum.current,
              matchesRecentPlayback: speechPlayer.matchesRecentPlayback,
              pageId: pageRef.current?.page_id ?? null,
            }),
            () => speechRecorder.getStream?.()?.getAudioTracks()?.[0],
            {
              onBeforeExternalMicStart: () =>
                onBeforeExternalMicStartRef.current?.(),
            },
          );
          if (
            StandbyCtor &&
            StandbyCtor.prototype instanceof LocalSegmentSpeechRecognition
          ) {
            const candidate =
              new StandbyCtor() as LocalSegmentSpeechRecognition;
            setSessionStandbyRecognizer(sessionId, candidate);
            void prepPromise.then((track) => {
              // A missing track would cause a second permission request.
              if (
                track?.readyState === "live" &&
                intent === micIntent.current &&
                mountedRef.current &&
                !document.hidden &&
                !captureInterruptedRef.current &&
                getSessionStandbyRecognizer(sessionId) === candidate
              ) {
                void candidate.armStandby(track).catch(() => undefined);
              }
            });
          }
        }
      }

      setCountdown({ page, seconds: 3 });
    } catch (error) {
      console.error("Không thể bắt đầu buổi đọc:", error);

      if (mountedRef.current && intent === micIntent.current) {
        setConnectionState("reconnecting");
      }
    } finally {
      if (mountedRef.current) {
        setIsBusy(false);
      }
    }
  }

  const continueExplicitStart = useEffectEvent(() => {
    if (loadState.status !== "ready" || !page) return;
    const { book, child } = loadState.data;
    const requested = takeReadingStart(sessionId, {
      parentId: activeParentAccountId ?? "",
      childId: activeChildProfileId ?? "",
      bookId: book.id,
      pageId: page.page_id,
      revisionId: page.page_revision_id,
    });
    if (
      requested &&
      child.id === activeChildProfileId &&
      child.parent_id === activeParentAccountId &&
      initialPageId === page.page_id &&
      initialUiState === "ready" &&
      uiState === "ready" &&
      canonicalState === "PAGE_READY" &&
      !isOfflinePackMode &&
      !frozenPageAssessmentsRef.current &&
      !captureInterruptedRef.current &&
      !document.hidden
    )
      void startReading();
  });
  useEffect(() => {
    if (loadState.status === "ready" && page) continueExplicitStart();
  }, [loadState.status, page, sessionId]);

  async function resumeReading() {
    if (document.hidden) return;
    setPresencePaused(false);
    if (frozenPageAssessmentsRef.current && !retryModeRef.current) {
      setConfirmFinish(true);
      return;
    }
    if (isBusy) return;
    if (retryModeRef.current && retryPausedRef.current) {
      captureInterruptedRef.current = false;
      retryPausedRef.current = false;
      setUiState("reading");
      setCanonicalState("LISTENING");
      if (pendingRetryEventRef.current) await retryPendingRetryEvent();
      else {
        const candidate = retryCandidatesRef.current[retryPositionRef.current];
        if (
          candidate &&
          (retryResolvedKeysRef.current.has(retryCandidateKey(candidate)) ||
            retryFeedback === "awaiting-choice")
        )
          showRetryChoice(candidate);
        else
          await beginRetryWord(
            retryPositionRef.current,
            prepareRetryMicrophone(),
          );
      }
      return;
    }
    if (retryModeRef.current) {
      return;
    }
    automationRuntimeRef.current?.dispatch({
      type: "RESUME",
      autoListen: false,
    });
    setIsBusy(true);
    try {
      const nextState = await services.readingSocketAdapter.sendControl(
        sessionId,
        "resume",
      );
      if (!mountedRef.current) return;
      setCanonicalState(nextState);
      setConnectionState("connected");
      setUiState("reading");
      setIsMicRecording(false);
    } catch {
      if (mountedRef.current) {
        setConnectionState("reconnecting");
      }
    } finally {
      if (mountedRef.current) setIsBusy(false);
    }
  }

  async function pauseReading(reason?: "background") {
    const background = reason === "background";
    if (background) {
      if (!mountedRef.current) return;
      captureInterruptedRef.current = true;
      cancelRetryPromptVoiceRef.current?.();
      // The player and mic may already be idle by the time we leave.
      if (interruptedSampleRef.current) {
        clearInterruptedSample();
        if (uiStateRef.current === "tts-error") setUiState("reading");
      }
      resumeCaptureAfterPageTurnRef.current = false;
      tutorResumeMicAfterPlaybackRef.current = false;
      tutorResumeListeningRef.current = false;
      setCountdown(null);
      if (
        countdown === null &&
        !getSessionStandbyRecognizer(sessionId) &&
        !isStartingListeningRef.current &&
        !isListeningActiveRef.current &&
        !isUsingRecorderRef.current &&
        !speechRecorder.isRecording &&
        !retryModeRef.current &&
        !assistantAudioPendingRef.current &&
        !assistantAudioPlayingRef.current &&
        !speechPlayer.isPlaying
      ) {
        return;
      }
    }
    automationRuntimeRef.current?.dispatch({ type: "PAUSE", by: "child" });
    setReadingChoice(null);
    if (
      !retryModeRef.current &&
      isBusy &&
      !speechPlayer.isPlaying &&
      !(
        background &&
        (isStartingListeningRef.current || assistantAudioPendingRef.current)
      )
    )
      return;
    // Cancel the queue before awaiting microphone shutdown, even on a fast page turn.
    pageCueController.current?.abort();
    if (retryModeRef.current) {
      retryPausedRef.current = true;
      cancelRetryRecognition({ retainStream: false });
      preventAssistantAudioResume();
      speechPlayer.stop();
      speechRecorder.cancel();
      setIsMicRecording(false);
      setCountdown(null);
      setCanonicalState("PAUSED");
      setUiState("paused");
      setIsBusy(false);
      return;
    }
    setIsBusy(true);
    setCountdown(null);
    cancelSessionStandbyRecognizer(sessionId);
    setPreviewSnapshot(null);
    listeningGenerationRef.current += 1;
    preventAssistantAudioResume();
    setTutorOpen(false);
    setTutorAction(null);
    speechPlayer.stop();
    if (
      listeningStopRef.current ||
      isMicRecording ||
      isListeningActiveRef.current ||
      isUsingRecorderRef.current ||
      speechRecorder.isRecording
    ) {
      try {
        await stopListeningAndTranscribe({ finishAlignment: false });
      } catch {
        speechRecorder.cancel();
      }
      if (mountedRef.current) {
        setIsMicRecording(false);
      }
    } else {
      // Also invalidate permission requests that have not opened a recorder yet.
      speechRecorder.cancel();
      await stopBrowserRecognition();
    }
    if (!mountedRef.current) return;
    speechRecorder.cancel();
    setCanonicalState("PAUSED");
    setUiState("paused");
    setIsBusy(false);
  }

  useEffect(() => {
    pauseReadingRef.current = pauseReading;
  });

  async function retryMicrophonePermission() {
    if (isBusy || document.hidden) return;
    const intent = micIntent.current;
    captureInterruptedRef.current = false;
    setIsBusy(true);
    try {
      await services.devicePermissionService.retry("microphone");
      if (
        !mountedRef.current ||
        intent !== micIntent.current ||
        document.hidden ||
        captureInterruptedRef.current
      )
        return;
      if (!(await startListening())) {
        return;
      }
      if (!mountedRef.current || intent !== micIntent.current) return;
      setConnectionState("connected");
      setUiState("reading");
      setCanonicalState("LISTENING");
      setIsMicRecording(true);
    } catch {
      if (mountedRef.current && intent === micIntent.current) {
        setConnectionState("reconnecting");
        setUiState("microphone-denied");
      }
    } finally {
      if (mountedRef.current) setIsBusy(false);
    }
  }

  function prepareRetryMicrophone(): Promise<void> | undefined {
    if (
      document.hidden ||
      captureInterruptedRef.current ||
      needsManualRetry() ||
      shouldPreferAndroidNativeStt()
    )
      return undefined;
    const permissionRequest = speechRecorder.prepare();
    void permissionRequest.catch(() => undefined);
    return permissionRequest;
  }

  function retryRetryMicrophonePermission(): void {
    const candidate = retryCandidatesRef.current[retryPositionRef.current];
    if (!candidate || isBusy) return;
    void playRetryInstructionAndListen(candidate, prepareRetryMicrophone());
  }

  function retryCurrentWord(withSample = true): void {
    const candidate = retryCandidatesRef.current[retryPositionRef.current];
    if (!candidate || isBusy || retryProcessingRef.current) return;
    if (retryResolvedKeysRef.current.has(retryCandidateKey(candidate))) return;
    cancelRetryRecognition();
    retryUnclearStreakRef.current = 0;
    const guided = withSample && contrastPendingRef.current;
    guidedContrastRef.current = false;
    if (!guided) {
      retryPhraseRef.current = null;
      setRetryPhrase(null);
    }
    void playRetryInstructionAndListen(
      candidate,
      prepareRetryMicrophone(),
      guided ? "guided" : withSample ? "sample" : "listen",
    );
  }

  async function openPagePicker() {
    if (!pageProgress || retryMode || isBusy) return;
    pickerShouldReturnToReading.current =
      uiState === "reading" &&
      !isMicRecording &&
      !isListeningActiveRef.current &&
      countdown === null;
    if (uiState === "reading") await pauseReading();
    if (mountedRef.current) {
      setPageNavigationError(null);
      setPickerIndex(pageProgress.current_index);
    }
  }

  function closePagePicker() {
    if (isBusy) return;
    setPickerIndex(null);
    setPageNavigationError(null);
    if (pickerShouldReturnToReading.current && uiState === "paused") {
      setUiState("reading");
      setCanonicalState("PAGE_READY");
    }
  }

  async function navigateWithinRange(
    targetIndex: number,
    confirmSelection = false,
  ) {
    if (
      !pageProgress ||
      (isBusy && !speechPlayer.isPlaying) ||
      targetIndex < 0 ||
      targetIndex >= pageProgress.pages.length
    ) {
      return;
    }
    const target = pageProgress.pages[targetIndex];
    if (!target) return;
    if (target.page_id === page?.page_id) {
      if (confirmSelection) {
        setPickerIndex(null);
        setPageNavigationError(null);
        setUiState("reading");
        setCanonicalState("PAGE_READY");
      }
      return;
    }

    automationRuntimeRef.current?.dispatch({ type: "PAUSE", by: "child" });
    setIsBusy(true);
    setPageNavigationError(null);
    setCountdown(null);
    listeningGenerationRef.current += 1;
    if (!listeningStopRef.current) {
      transcriptionAbortRef.current?.abort();
    }
    preventAssistantAudioResume();
    speechPlayer.stop();
    try {
      if (
        listeningStopRef.current ||
        isMicRecording ||
        isListeningActiveRef.current ||
        isUsingRecorderRef.current
      ) {
        await stopListeningAndTranscribe();
        if (mountedRef.current) setIsMicRecording(false);
      } else {
        speechRecorder.cancel();
        await stopBrowserRecognition();
      }

      // Finalize this page before its live alignment state is reset. Keep only
      // pages where the child actually produced final speech; opening a page
      // without reading it must not turn every word into an omission.
      // Chốt kết quả trang trước khi thay bộ so khớp bằng trang mới. Trang chỉ được mở xem
      // không tự sinh lỗi bỏ sót cho mọi từ.
      const currentEngine = alignmentEngineRef.current;
      if (currentEngine) {
        const currentSnapshot = currentEngine.getSnapshot();
        if (
          currentSnapshot.spokenWords.length > 0 ||
          currentSnapshot.statusByWordId.size > 0
        ) {
          applyRealtimeSnapshot(currentEngine, currentEngine.finish());
        }
      }

      if (page) freezeCompletedPageAssessment(page);
      const offlineCtx = offlineSessionCtxRef.current;
      let nextProgress: ReadingSessionPageProgressDTO;
      let nextPage: ReadingPageDTO;
      // Gói ngoại tuyến chuyển trang tại chỗ và xếp sự kiện vào hàng đợi. Với phiên trực
      // tuyến, chờ máy chủ trả vị trí và nội dung mới.
      if (offlineCtx && pageProgress) {
        const offlineNav = buildOfflineNavigatedProgress(
          pageProgress,
          offlineCtx.loadedPack,
          target.page_id,
        );
        if (!offlineNav) {
          throw new Error("Offline page missing from pack");
        }
        nextProgress = offlineNav.nextProgress;
        nextPage = offlineNav.nextPage;
        if (page) {
          void enqueueOfflineSessionEvent({
            parentAccountId: offlineCtx.parentAccountId,
            childProfileId: offlineCtx.childProfileId,
            clientSessionId: offlineCtx.clientSessionId,
            bookId: offlineCtx.loadedPack.book.id,
            pageId: page.page_id,
            pageRevisionId: page.page_revision_id,
            eventKind: "PAGE_READ",
            transcript:
              transcriptsListRef.current.join(" ").trim() || undefined,
          }).catch(() => undefined);
        }
      } else {
        nextProgress = await services.readingService.navigateToPage(
          sessionId,
          target.page_id,
        );
        if (loadState.status !== "ready") return;
        // Manual page turns share the same verified next-page warmup as automatic
        // turns. The navigation write above still confirms the exact edition.
        // If its revision differs, keep the authoritative current-page request.
        const prepared = nextPagePrefetchRef.current;
        const prefetched = getConfirmedPrefetchedPage(
          sessionId,
          target.page_id,
          nextProgress,
          prepared?.sessionId === sessionId ? prepared.page : null,
        );
        nextPage = await withCurrentAccess(
          activeParentAccountId,
          loadState.data.book.id,
          prefetched
            ? Promise.resolve(prefetched)
            : services.readingService.getCurrentPage(sessionId),
        );
      }
      if (!mountedRef.current) return;
      setPageProgress(nextProgress);
      resetPagePresentation();
      setPage(nextPage);
      setCurrentWordId(nextPage.words[0]?.word_id ?? null);
      if (confirmSelection) {
        setPickerIndex(null);
        setCanonicalState("PAGE_READY");
      }
      setCountdown(null);
      setUiState("reading");
    } catch {
      if (mountedRef.current) {
        setPageNavigationError(t("session.pageLoadFailed"));
      }
    } finally {
      if (mountedRef.current) setIsBusy(false);
    }
  }

  // Khi bé chủ động xác nhận xong trang, đợi lượt ghi âm cuối rồi cập nhật trạng thái trang
  // trước khi mời chuyển tiếp.
  async function confirmCurrentPageCompleted() {
    if (!pageProgress?.persisted || !page || isBusy) return;
    resumeCaptureAfterPageTurnRef.current =
      isMicRecording ||
      isListeningActiveRef.current ||
      isUsingRecorderRef.current;
    setIsBusy(true);
    setPageNavigationError(null);
    setCountdown(null);
    listeningGenerationRef.current += 1;
    if (!listeningStopRef.current) {
      transcriptionAbortRef.current?.abort();
    }
    preventAssistantAudioResume();
    speechPlayer.stop();
    try {
      if (
        listeningStopRef.current ||
        isMicRecording ||
        isListeningActiveRef.current ||
        isUsingRecorderRef.current ||
        speechRecorder.isRecording
      ) {
        await stopListeningAndTranscribe({ finishAlignment: false });
      } else {
        isListeningActiveRef.current = false;
        isUsingRecorderRef.current = false;
        speechRecorder.cancel();
        await stopBrowserRecognition();
      }
      if (mountedRef.current) setIsMicRecording(false);

      const engine = alignmentEngineRef.current;
      if (engine && engine.getSnapshot().spokenWords.length > 0) {
        applyRealtimeSnapshot(engine, finishPassageAlignment(engine));
      }

      freezeCompletedPageAssessment(page);
      const offlineCtx = offlineSessionCtxRef.current;
      const progress = offlineCtx
        ? buildOfflineCompletedCurrentPageProgress(pageProgress, page.page_id)
        : await services.readingService.completeCurrentPage(
            sessionId,
            page.page_id,
          );
      if (offlineCtx) {
        void enqueueOfflineSessionEvent({
          parentAccountId: offlineCtx.parentAccountId,
          childProfileId: offlineCtx.childProfileId,
          clientSessionId: offlineCtx.clientSessionId,
          bookId: offlineCtx.loadedPack.book.id,
          pageId: page.page_id,
          pageRevisionId: page.page_revision_id,
          eventKind: "PAGE_READ",
          transcript: transcriptsListRef.current.join(" ").trim() || undefined,
        }).catch(() => undefined);
      }
      if (!mountedRef.current) return;
      setPageProgress(progress);
      if (progress.current_index + 1 < progress.total_pages) {
        setUiState("page-turn");
      }
    } catch {
      if (mountedRef.current) {
        setPageNavigationError(t("session.completePageFailed"));
      }
    } finally {
      if (mountedRef.current) setIsBusy(false);
    }
  }

  function persistPageProgress(
    targetPageId: string,
    targetRevisionId: string,
  ): Promise<ReadingSessionPageProgressDTO> {
    // Các thao tác tự động có thể cùng yêu cầu lưu một trang. Dùng chung yêu cầu đang chạy
    // nếu phiên, trang và phiên bản đều khớp.
    const key = `${sessionId}:${targetPageId}:${targetRevisionId}`;
    if (inFlightPageSaveRef.current?.key === key) {
      return inFlightPageSaveRef.current.promise;
    }
    const offline = offlineSessionCtxRef.current;
    const progress = pageProgressRef.current;
    const save =
      offline && progress?.current_page_id === targetPageId
        ? (async () => {
            void enqueueOfflineSessionEvent({
              parentAccountId: offline.parentAccountId,
              childProfileId: offline.childProfileId,
              clientSessionId: offline.clientSessionId,
              bookId: offline.loadedPack.book.id,
              pageId: targetPageId,
              pageRevisionId: targetRevisionId,
              eventKind: "PAGE_READ",
              transcript:
                transcriptsListRef.current.join(" ").trim() || undefined,
            }).catch(() => undefined);
            return buildOfflineCompletedCurrentPageProgress(
              progress,
              targetPageId,
            );
          })()
        : services.readingService.completeCurrentPage(sessionId, targetPageId);
    const promise = save
      .then((nextProgress) => {
        // Ghi nhớ trang đã lưu để tránh gửi lại. Nếu lần lưu thất bại, giữ khóa trang lỗi
        // để luồng đọc có thể thử lại.
        savedPageProgressKeysRef.current.add(key);
        if (failedPageProgressKeyRef.current === key) {
          failedPageProgressKeyRef.current = null;
        }
        if (mountedRef.current) {
          pageProgressRef.current = nextProgress;
          setPageProgress(nextProgress);
          setPageNavigationError(null);
        }
        return nextProgress;
      })
      .catch((error) => {
        failedPageProgressKeyRef.current = key;
        throw error;
      })
      .finally(() => {
        if (inFlightPageSaveRef.current?.key === key) {
          inFlightPageSaveRef.current = null;
        }
      });
    inFlightPageSaveRef.current = { key, promise };
    return promise;
  }

  async function handleLastPageAutoComplete(): Promise<void> {
    const lastPage = pageRef.current;
    if (!lastPage || document.hidden || captureInterruptedRef.current) return;
    const key = `${sessionId}:${lastPage.page_id}:${lastPage.page_revision_id}`;
    if (
      lastPageAutoCompleteKeyRef.current === key ||
      initialAssessmentPreparedRef.current ||
      prepareFinishStartedRef.current ||
      finishStartedRef.current ||
      !mountedRef.current
    ) {
      return;
    }
    // Both page persistence and the reading runtime can signal completion.
    // Once speech is interrupted neither may advance until an explicit finish.
    lastPageAutoCompleteKeyRef.current = key;
    let allowAutomaticRetry = false;
    setCompanionBubble(null);
    try {
      if (automationRef.current.assist) {
        const praise = promptSelectorRef.current.next("pageFluentPraise");
        setLatestTranscript(praise);
        const generation = assistantAudioGenerationRef.current;
        const stillHere = () =>
          mountedRef.current &&
          !document.hidden &&
          !captureInterruptedRef.current &&
          generation === assistantAudioGenerationRef.current &&
          pageRef.current?.page_id === lastPage?.page_id &&
          pageRef.current?.page_revision_id === lastPage?.page_revision_id;
        try {
          await speakGuarded(praise, { coaching: true });
        } catch (error) {
          if (
            !stillHere() ||
            (error instanceof Error && error.name === "AbortError")
          )
            return;
          if (isInterruptedPlayback(error)) {
            offerInterruptedSample({
              kind: "cue",
              text: praise,
              options: { coaching: true },
            });
            return;
          }
          // If no sound was available the normal visual finish stays usable.
        }
        if (!stillHere()) return;
      }
      if (!mountedRef.current) return;
      allowAutomaticRetry = true;
      await prepareInitialReading();
    } finally {
      if (
        allowAutomaticRetry &&
        !initialAssessmentPreparedRef.current &&
        lastPageAutoCompleteKeyRef.current === key
      ) {
        lastPageAutoCompleteKeyRef.current = null;
      }
    }
  }

  async function finalizeCompletedPageCapture(
    completedPage: ReadingPageDTO,
    completedEngine: RealtimeAlignmentEngine | null,
  ): Promise<boolean> {
    if (
      !mountedRef.current ||
      pageRef.current?.page_id !== completedPage.page_id ||
      pageRef.current?.page_revision_id !== completedPage.page_revision_id ||
      alignmentEngineRef.current !== completedEngine
    ) {
      return false;
    }
    // Stop capture and save the child's final utterance without replaying
    // that already-aligned transcript through scoring a second time.
    await stopListeningAndTranscribe({
      finishAlignment: false,
      preserveAlignment: true,
      confirmedTranscriptOnly: Boolean(
        browserTranscriptCollectorRef.current.getTranscript().trim(),
      ),
    });
    if (
      !mountedRef.current ||
      pageRef.current?.page_id !== completedPage.page_id ||
      pageRef.current?.page_revision_id !== completedPage.page_revision_id ||
      alignmentEngineRef.current !== completedEngine
    ) {
      return false;
    }
    if (completedEngine)
      applyRealtimeSnapshot(
        completedEngine,
        finishPassageAlignment(completedEngine),
      );
    freezeCompletedPageAssessment(completedPage);
    return true;
  }

  async function autoCompletePageAfterFinalWord(
    snapshot: RealtimeAlignmentSnapshot,
  ): Promise<void> {
    // Parent turned automatic page turning off: the child ends the page with
    // the explicit "page finished" button instead.
    if (!automationRef.current.autoAdvance) return;
    const completedPage = page;
    const progress = pageProgress;
    const finalWord = completedPage?.words.at(-1);
    const finalStatus = finalWord
      ? snapshot.statusByWordId.get(finalWord.word_id)?.status
      : undefined;
    if (
      !completedPage ||
      !progress?.persisted ||
      progress.current_page_id !== completedPage.page_id ||
      !finalWord ||
      snapshot.currentWordId !== null ||
      // Read correctly, or encouraged past after the allowed attempts. A word
      // that was merely skipped never completes a page by itself.
      !(
        finalStatus === "MATCH" ||
        (finalStatus === "DELETE" &&
          gaveUpWordIdsRef.current.has(finalWord.word_id))
      ) ||
      retryModeRef.current ||
      assistantAudioPendingRef.current ||
      assistantAudioPlayingRef.current ||
      tutorOpen ||
      uiState !== "reading" ||
      isBusy ||
      progress.pages[progress.current_index]?.status === "COMPLETED" ||
      pageCompletionStartedRef.current === completedPage.page_id
    ) {
      return;
    }

    const completedPageId = completedPage.page_id;
    const completedRevisionId = completedPage.page_revision_id;
    const completedEngine = alignmentEngineRef.current;
    const completionKey = `${sessionId}:${completedPageId}:${completedRevisionId}`;
    let resolveCompletion!: (ok: boolean) => void;
    const completionPromise = new Promise<boolean>((resolve) => {
      resolveCompletion = resolve;
    });
    pageCompletionPromiseRef.current = {
      key: completionKey,
      promise: completionPromise,
    };
    let completionSucceeded = false;
    resumeCaptureAfterPageTurnRef.current = true;
    pageCompletionStartedRef.current = completedPageId;
    setIsBusy(true);
    setCountdown(null);
    setPageNavigationError(null);

    try {
      if (!(await finalizeCompletedPageCapture(completedPage, completedEngine)))
        return;
      const nextProgress = await persistPageProgress(
        completedPageId,
        completedRevisionId,
      );
      completionSucceeded = true;
      resolveCompletion(true);
      if (!mountedRef.current) return;

      setIsMicRecording(false);
      if (nextProgress.current_index + 1 < nextProgress.total_pages) {
        setUiState("page-turn");
      } else {
        resumeCaptureAfterPageTurnRef.current = false;
        setIsBusy(false);
        await handleLastPageAutoComplete();
      }
    } catch {
      resumeCaptureAfterPageTurnRef.current = false;
      if (mountedRef.current) {
        setIsMicRecording(false);
        setPageNavigationError(t("session.savePageRetryHint"));
      }
    } finally {
      if (!completionSucceeded) {
        resolveCompletion(false);
      }
      if (pageCompletionPromiseRef.current?.promise === completionPromise) {
        pageCompletionPromiseRef.current = null;
      }
      if (pageCompletionStartedRef.current === completedPageId) {
        pageCompletionStartedRef.current = null;
      }
      if (mountedRef.current) setIsBusy(false);
    }
  }

  useEffect(() => {
    autoCompletePageAfterFinalWordRef.current = autoCompletePageAfterFinalWord;
  });

  async function retryPageMatch() {
    if (isBusy) return;
    setIsBusy(true);
    try {
      const matchedPage =
        await services.pageMatchService.retryCurrentPage(sessionId);
      if (!mountedRef.current) return;
      const nextProgress =
        await services.readingService.getPageProgress(sessionId);
      if (!mountedRef.current) return;
      setPage(matchedPage);
      setCurrentWordId(matchedPage.words[0]?.word_id ?? null);
      setPageProgress(nextProgress);
      setPageNavigationError(null);
      setCanonicalState("LISTENING");
      setConnectionState("connected");
      setUiState("reading");
    } catch {
      if (mountedRef.current) {
        setPageNavigationError(
          "Chưa tìm khớp lại được trang sách. Bé vui lòng thử lại nhé.",
        );
      }
    } finally {
      if (mountedRef.current) setIsBusy(false);
    }
  }

  async function reconnect(mode: ReadingReconnectDemoMode) {
    if (isBusy || document.hidden) return;
    const resumeMicrophone = uiState === "stt-error";
    if (resumeMicrophone) captureInterruptedRef.current = false;
    setIsBusy(true);
    ensureAutomationRuntime().dispatch({
      type: "RECOVER_START",
    });
    setConnectionState("reconnecting");
    try {
      const nextConnection = await services.readingSocketAdapter.reconnect(
        sessionId,
        mode,
      );
      if (!mountedRef.current) return;
      setConnectionState(nextConnection);
      if (nextConnection === "recovered") {
        automationRuntimeRef.current?.dispatch({ type: "RECOVER_END" });
        if (resumeMicrophone && !(await startListening())) {
          return;
        }
        if (!mountedRef.current) return;
        setCanonicalState("LISTENING");
        setUiState("reading");
      }
    } catch {
      if (mountedRef.current) {
        setConnectionState("reconnecting");
      }
    } finally {
      if (mountedRef.current) setIsBusy(false);
    }
  }

  async function requestTutor() {
    if (!page || !currentWordId || isBusy) return;
    const word = page.words.find(
      (item) => item.word_id === currentWordId,
    )?.text;
    if (!word) return;
    if (assistantAudioPendingRef.current || assistantAudioPlayingRef.current) {
      stopAssistantAudio();
    }
    tutorPlaybackGenerationRef.current += 1;
    tutorResumeListeningRef.current =
      isMicRecording ||
      isListeningActiveRef.current ||
      isUsingRecorderRef.current ||
      speechRecorder.isRecording ||
      countdown !== null;
    setTutorAction(null);
    setTutorOpen(true);
    setTutorPlayback("pending");
    const playbackGeneration = tutorPlaybackGenerationRef.current;
    try {
      await playAssistantAudio(
        async () => {
          let action: TutorAction | null = null;
          try {
            action = await services.tutorService.requestReadExample(
              sessionId,
              currentWordId,
            );
          } catch {
            // Audio assistance remains available while the separate tutor-event API
            // is being connected by the reading-session owner.
          }
          if (
            !mountedRef.current ||
            playbackGeneration !== tutorPlaybackGenerationRef.current
          ) {
            return;
          }
          // Tie the retry to this revision's word before playback can fail.
          // A delayed or unscoped action must never supply another word.
          if (action?.page_revision_word_id !== currentWordId) action = null;
          setTutorAction(action);
          const isVerbatimTutorWord =
            !action || !action.tts_text || action.tts_text === word;
          const tutorText = isVerbatimTutorWord
            ? word
            : adaptPersona(action?.tts_text ?? word);
          const tutorPlaybackId = `tutor-read-${(assistantPlaybackSeqRef.current += 1)}`;
          echoGuard.playbackStarted(
            tutorPlaybackId,
            tutorText,
            performance.now(),
          );
          let tutorPlaybackFailed = false;
          setTutorPlayback("playing");
          try {
            await speechPlayer.play(tutorText, {
              wordSample: isVerbatimTutorWord,
              ...(!isVerbatimTutorWord
                ? { coaching: true, cacheScope: "COACHING" as const }
                : {}),
            });
          } catch (err) {
            tutorPlaybackFailed = true;
            throw err;
          } finally {
            if (tutorPlaybackFailed) {
              echoGuard.discardPlayback(tutorPlaybackId);
            } else {
              echoGuard.playbackEnded(tutorPlaybackId, performance.now());
            }
          }
        },
        false,
        false,
      );
    } catch (error) {
      const isAbortErr =
        typeof error === "object" &&
        error !== null &&
        "name" in error &&
        (error as { name?: unknown }).name === "AbortError";
      if (
        mountedRef.current &&
        playbackGeneration === tutorPlaybackGenerationRef.current &&
        !isAbortErr
      ) {
        lastFailedTtsActionRef.current = "tutor";
        setUiState("tts-error");
      }
    } finally {
      if (
        mountedRef.current &&
        playbackGeneration === tutorPlaybackGenerationRef.current
      )
        setTutorPlayback(null);
    }
  }

  async function retryTutor() {
    if (!tutorOpen && interruptedSample) {
      if (
        !mountedRef.current ||
        interruptedSampleRef.current !== interruptedSample
      )
        return;
      // Resolve by the original ID against the still-open revision. The
      // alignment cursor may point to a different word when help is tapped.
      const active = pageRef.current ?? page;
      clearInterruptedSample();
      setUiState("reading");
      if (
        document.hidden ||
        !active ||
        active.page_id !== interruptedSample.pageId ||
        (active.page_revision_id ?? null) !== interruptedSample.revision
      )
        return;
      if (interruptedSample.kind === "page_sample") {
        await handleReadSample();
        return;
      }
      if (interruptedSample.kind === "cue") {
        const cue = interruptedSample;
        const generation = assistantAudioGenerationRef.current + 1;
        const current = () =>
          mountedRef.current &&
          !document.hidden &&
          generation === assistantAudioGenerationRef.current &&
          pageRef.current?.page_id === cue.pageId &&
          (pageRef.current.page_revision_id ?? null) === cue.revision;
        try {
          await playAssistantAudio(
            async () => {
              if (!current()) return;
              await speakGuarded(cue.text, cue.options);
              if (current() && cue.modeledWordId)
                rememberWordExample(cue.modeledWordId);
            },
            false,
            false,
          );
        } catch (error) {
          if (
            !current() ||
            (error instanceof Error && error.name === "AbortError")
          )
            return;
          if (isInterruptedPlayback(error)) offerInterruptedSample(cue);
          else setLatestTranscript(t("tutor.audioUnavailable"));
        }
        return;
      }
      const candidate = retryModeRef.current
        ? retryCandidatesRef.current[retryPositionRef.current]
        : null;
      if (interruptedSample.kind === "retry") {
        if (
          candidate &&
          retryCandidateKey(candidate) === interruptedSample.candidateKey
        ) {
          await playRetryInstructionAndListen(
            candidate,
            undefined,
            interruptedSample.cue,
            false,
          );
        }
        return;
      }
      const target = candidate
        ? candidate.wordId === interruptedSample.wordId
          ? { word_id: candidate.wordId, text: candidate.text }
          : null
        : active.words.find(
            (word) => word.word_id === interruptedSample.wordId,
          );
      if (!target) return;
      if (interruptedSample.kind === "word") await handleWordClick(target);
      else
        await offerExplicitPhonicsHelp(
          alignmentEngineRef.current,
          active,
          target,
          true,
          {
            manualRequestAt: performance.now(),
          },
        );
      return;
    }
    if (!tutorOpen && lastFailedTtsActionRef.current === "page_sample") {
      lastFailedTtsActionRef.current = null;
      await handleReadSample();
      return;
    }
    if (!tutorOpen && lastFailedTtsActionRef.current === "phonics") {
      lastFailedTtsActionRef.current = null;
      setUiState("reading");
      handleSpellCurrentWord();
      return;
    }
    if (!tutorOpen && lastFailedTtsActionRef.current === "word") {
      lastFailedTtsActionRef.current = null;
      setUiState("reading");
      handleReadCurrentWord();
      return;
    }
    if (!page || !currentWordId || isBusy) return;
    const word = page.words.find(
      (item) => item.word_id === currentWordId,
    )?.text;
    if (!word) return;
    tutorResumeListeningRef.current ||=
      isMicRecording ||
      isListeningActiveRef.current ||
      isUsingRecorderRef.current ||
      speechRecorder.isRecording ||
      countdown !== null;
    setTutorPlayback("pending");
    const playbackGeneration = ++tutorPlaybackGenerationRef.current;
    try {
      let nextAction =
        tutorAction?.page_revision_word_id === currentWordId
          ? tutorAction
          : null;
      await playAssistantAudio(
        async () => {
          try {
            nextAction = nextAction
              ? await services.tutorService.retryReadExample(nextAction)
              : await services.tutorService.requestReadExample(
                  sessionId,
                  currentWordId,
                );
          } catch {
            // A retry must still replay the word even if tutor-event persistence is unavailable.
          }
          if (
            !mountedRef.current ||
            playbackGeneration !== tutorPlaybackGenerationRef.current
          ) {
            return;
          }
          if (nextAction?.page_revision_word_id !== currentWordId)
            nextAction = null;
          setTutorAction(nextAction);
          const isVerbatimRetryTutorWord =
            !nextAction || !nextAction.tts_text || nextAction.tts_text === word;
          const retryTutorText = isVerbatimRetryTutorWord
            ? word
            : adaptPersona(nextAction?.tts_text ?? word);
          const retryTutorPlaybackId = `tutor-retry-${(assistantPlaybackSeqRef.current += 1)}`;
          echoGuard.playbackStarted(
            retryTutorPlaybackId,
            retryTutorText,
            performance.now(),
          );
          let retryTutorPlaybackFailed = false;
          setTutorPlayback("playing");
          try {
            await speechPlayer.play(retryTutorText, {
              wordSample: isVerbatimRetryTutorWord,
              ...(!isVerbatimRetryTutorWord
                ? { coaching: true, cacheScope: "COACHING" as const }
                : {}),
            });
          } catch (err) {
            retryTutorPlaybackFailed = true;
            throw err;
          } finally {
            if (retryTutorPlaybackFailed) {
              echoGuard.discardPlayback(retryTutorPlaybackId);
            } else {
              echoGuard.playbackEnded(retryTutorPlaybackId, performance.now());
            }
          }
        },
        false,
        false,
      );
      if (
        mountedRef.current &&
        playbackGeneration === tutorPlaybackGenerationRef.current
      ) {
        setUiState("reading");
      }
    } catch (error) {
      const isAbortErr =
        typeof error === "object" &&
        error !== null &&
        "name" in error &&
        (error as { name?: unknown }).name === "AbortError";
      if (
        mountedRef.current &&
        playbackGeneration === tutorPlaybackGenerationRef.current &&
        !isAbortErr
      ) {
        lastFailedTtsActionRef.current = "tutor";
        setUiState("tts-error");
      }
    } finally {
      if (
        mountedRef.current &&
        playbackGeneration === tutorPlaybackGenerationRef.current
      )
        setTutorPlayback(null);
    }
  }

  function closeTutor(): void {
    clearInterruptedSample();
    const shouldResumeListening = tutorResumeListeningRef.current;
    tutorResumeListeningRef.current = false;
    tutorPlaybackGenerationRef.current += 1;
    setTutorPlayback(null);
    speechPlayer.stop();
    setTutorOpen(false);
    setTutorAction(null);
    setUiState("reading");

    if (shouldResumeListening) {
      if (
        assistantAudioPendingRef.current ||
        assistantAudioPlayingRef.current
      ) {
        tutorResumeMicAfterPlaybackRef.current = true;
      } else {
        void startListening().then((resumed) => {
          if (mountedRef.current) setIsMicRecording(resumed);
        });
      }
    }
  }
  function buildRetryContextPhrase(
    words: readonly ReadingPageWordDTO[],
    targetIndex: number,
  ): string {
    const target = words[targetIndex];
    if (!target) return "";

    const targetLine = target.line_index;

    let start = targetIndex;
    let end = targetIndex;

    // Lấy tối đa 2 từ trước và 2 từ sau.
    for (let i = targetIndex - 1; i >= Math.max(0, targetIndex - 2); i--) {
      const word = words[i];

      if (
        targetLine !== undefined &&
        word.line_index !== undefined &&
        word.line_index !== targetLine
      ) {
        break;
      }

      // Không lấy qua ranh giới câu.
      if (/[.!?…]["”']?$/.test(words[i].text)) break;

      start = i;
    }

    for (
      let i = targetIndex + 1;
      i <= Math.min(words.length - 1, targetIndex + 2);
      i++
    ) {
      const word = words[i];

      if (
        targetLine !== undefined &&
        word.line_index !== undefined &&
        word.line_index !== targetLine
      ) {
        break;
      }

      end = i;

      // Không lấy tiếp sang câu kế tiếp.
      if (/[.!?…]["”']?$/.test(word.text)) break;
    }

    return words
      .slice(start, end + 1)
      .map((word) => word.text)
      .join(" ");
  }
  function resolveRetrySentenceContext(candidate: RetryWordCandidate): string {
    const pageWords = pageWordsByRevisionRef.current.get(
      `${candidate.pageId}:${candidate.pageRevisionId}`,
    );
    if (!pageWords || pageWords.length === 0) {
      return candidate.contextPhrase;
    }
    const targetIdx = pageWords.findIndex(
      (item) => item.word_id === candidate.wordId,
    );
    return (
      retrySentenceContext(pageWords, targetIdx) ?? candidate.contextPhrase
    );
  }
  function buildRetryCandidates(): RetryWordCandidate[] {
    return sortRetryWordRecords(retryWordsByIdRef.current.values())
      .filter(
        (item) =>
          !retryResolvedKeysRef.current.has(
            `${sessionId}:${item.page_id}:${item.page_revision_id}:${item.word_id}`,
          ) &&
          savedInitialPagesRef.current.has(
            `${item.page_id}:${item.page_revision_id}`,
          ),
      )
      .map((item) => {
        const pageWords = pageWordsByRevisionRef.current.get(
          `${item.page_id}:${item.page_revision_id}`,
        );

        const targetIndex = pageWords?.findIndex(
          (word) => word.word_id === item.word_id,
        );

        const contextPhrase =
          pageWords && targetIndex !== undefined && targetIndex >= 0
            ? buildRetryContextPhrase(pageWords, targetIndex)
            : item.text;

        return {
          wordId: item.word_id,
          text: item.text,
          contextPhrase,
          pageId: item.page_id,
          pageRevisionId: item.page_revision_id,
          pageNumber: item.page_number,
          wordIndex: item.word_index,
          originalStatus: item.original_status,
        };
      });
  }
  // Dừng nhận diện và hủy bản ghi đang hoạt động.
  // Không dùng hàm này để xử lý STT khi người dùng chủ động tắt mic.
  function stopRetryRecognition(): void {
    cancelRetryRecognition();
  }

  function handleRecorderFailure(): void {
    if (
      !mountedRef.current ||
      (!isUsingRecorderRef.current && !retryRecorderActiveRef.current)
    )
      return;
    listeningGenerationRef.current += 1;
    transcriptionAbortRef.current?.abort();
    if (!retryModeRef.current)
      markCaptureUncertain(alignmentEngineRef.current, page);
    isUsingRecorderRef.current = false;
    cancelRetryRecognition();
    speechRecorder.cancel();
    setIsMicRecording(false);
    setIsBusy(false);
    if (retryModeRef.current) {
      setRetryFeedback("microphone-unavailable");
      setLatestTranscript(t("session.micInterruptedNotice"));
    } else {
      setConnectionState("reconnecting");
      setUiState("microphone-denied");
    }
  }

  useEffect(() => {
    recorderFailureHandlerRef.current = handleRecorderFailure;
  });

  function scheduleRetryCaptureStop(
    candidate: RetryWordCandidate,
    attemptId: number,
    recognizerIsSpeaking?: () => boolean,
  ): void {
    const config = retryPhraseRef.current
      ? PHRASE_CAPTURE_CONFIG
      : RETRY_WORD_CAPTURE_CONFIG;
    retryCaptureStartedAtRef.current = getRetryCaptureTimeMs();
    retrySpeechOnsetRef.current = null;
    retrySpeechObservedRef.current = false;
    retryBrowserPulseRef.current = false;
    retrySilenceStartedAtRef.current = null;
    let prevSpeechDurationMs = 0;
    let confirmingBurst: number | null = null;
    const deadline =
      retryCaptureStartedAtRef.current + config.noSpeechTimeoutMs;

    const checkCapture = () => {
      retryCaptureTimeoutRef.current = null;
      if (
        !mountedRef.current ||
        attemptId !== retryAttemptIdRef.current ||
        !retryModeRef.current ||
        !retryListeningWantedRef.current
      ) {
        return;
      }

      const now = getRetryCaptureTimeMs();
      const elapsed = now - retryCaptureStartedAtRef.current;
      const quality = speechRecorder.getQuality?.();
      const browserPulse = retryBrowserPulseRef.current;
      retryBrowserPulseRef.current = false;
      const candidateStart = retryRecorderActiveRef.current
        ? (speechRecorder.getSpeechCandidateStart?.() ?? null)
        : null;
      const sameBurst =
        candidateStart !== null &&
        candidateStart >= retryCaptureStartedAtRef.current &&
        candidateStart <= deadline &&
        (confirmingBurst === null || confirmingBurst === candidateStart);
      const acousticActive =
        retryRecorderActiveRef.current &&
        (retrySpeechObservedRef.current ||
          config !== RETRY_WORD_CAPTURE_CONFIG ||
          sameBurst ||
          (now <= deadline &&
            candidateStart === null &&
            confirmingBurst === null)) &&
        hasShortWordSpeechActivity({
          isSpeakingNow: speechRecorder.getIsSpeaking(),
          audioLevel:
            speechRecorder.getAudioLevel?.() ?? speechRecorder.audioLevel,
          quality,
          hasLiveBrowserSpeech: false,
          speechObserved: retrySpeechObservedRef.current,
          previousSpeechDurationMs: prevSpeechDurationMs,
        });
      prevSpeechDurationMs = quality?.speechDurationMs ?? prevSpeechDurationMs;
      if (
        acousticActive ||
        browserPulse ||
        (!retryRecorderActiveRef.current && recognizerIsSpeaking?.())
      ) {
        retrySpeechOnsetRef.current ??= sameBurst ? candidateStart : now;
        retrySpeechObservedRef.current = true;
        retrySilenceStartedAtRef.current = null;
      } else if (
        retrySpeechObservedRef.current &&
        retrySilenceStartedAtRef.current === null
      ) {
        retrySilenceStartedAtRef.current = now;
      }

      const silenceElapsed =
        retrySilenceStartedAtRef.current === null
          ? 0
          : now - retrySilenceStartedAtRef.current;
      if (
        !retrySpeechObservedRef.current &&
        elapsed >= config.noSpeechTimeoutMs
      ) {
        // A short word can cross the deadline while VAD is still confirming
        // its first frames. Only finish checking that same pre-deadline burst.
        // Do not open a second start window for a click, silence or later word.
        const confirmationLeft = deadline + 2 * RETRY_CAPTURE_POLL_MS - now;
        if (
          config === RETRY_WORD_CAPTURE_CONFIG &&
          sameBurst &&
          confirmationLeft > 0
        ) {
          confirmingBurst = candidateStart;
          retryCaptureTimeoutRef.current = window.setTimeout(
            checkCapture,
            Math.min(RETRY_CAPTURE_POLL_MS, confirmationLeft),
          );
          return;
        }
        // A native recognizer can leave the WebAudio snapshot from an older take.
        const activeQuality = retryRecorderActiveRef.current
          ? quality
          : undefined;
        cancelRetryRecognition({ retainStream: false });
        if (!pauseForUnusableRetryInput(activeQuality)) {
          retryUnclearCapture(candidate, "");
        }
        return;
      }

      if (
        shouldAutoStopShortWordCapture({
          elapsedMs: elapsed,
          speechObserved: retrySpeechObservedRef.current,
          silenceElapsedMs: silenceElapsed,
          config,
        })
      ) {
        void stopRetryListeningAndTranscribe(candidate);
        return;
      }

      retryCaptureTimeoutRef.current = window.setTimeout(
        checkCapture,
        Math.min(
          RETRY_CAPTURE_POLL_MS,
          (retrySpeechObservedRef.current
            ? config.maxCaptureMs
            : config.noSpeechTimeoutMs) - elapsed,
        ),
      );
    };

    retryCaptureTimeoutRef.current = window.setTimeout(
      checkCapture,
      RETRY_CAPTURE_POLL_MS,
    );
  }

  function retryCandidateKey(candidate: RetryWordCandidate): string {
    return `${sessionId}:${candidate.pageId}:${candidate.pageRevisionId}:${candidate.wordId}`;
  }

  function isActiveRetryCandidate(candidate: RetryWordCandidate): boolean {
    const active = retryCandidatesRef.current[retryPositionRef.current];
    return (
      mountedRef.current &&
      retryModeRef.current &&
      !retryPausedRef.current &&
      active !== undefined &&
      retryCandidateKey(active) === retryCandidateKey(candidate)
    );
  }

  function nextRetryAttempt(candidate: RetryWordCandidate): number {
    return (
      (retryEvaluatedCountsRef.current.get(retryCandidateKey(candidate)) ?? 0) +
      1
    );
  }

  function advanceRetryWord(candidate: RetryWordCandidate): void {
    if (!isActiveRetryCandidate(candidate) || pendingRetryEventRef.current)
      return;
    const nextPosition = retryPositionRef.current + 1;
    retryPlayback.stop();
    retryPhraseRef.current = null;
    guidedContrastRef.current = false;
    contrastPendingRef.current = false;
    setRetryPhrase(null);
    setRetryRecording(null);
    cancelRetryRecognition();
    if (nextPosition >= retryCandidatesRef.current.length) {
      retryCandidatesRef.current = [];
      setRetryCandidates([]);
      retryModeRef.current = false;
      setRetryMode(false);
      speechRecorder.cancel();
      void completeReadingSession();
      return;
    }
    void beginRetryWord(nextPosition);
  }

  function confirmRetryWord(
    candidate: RetryWordCandidate,
    transcript: string,
    fromTranscription = false,
  ): Promise<boolean> {
    // Chặn callback trùng, nhưng cho phép luồng STT đang xử lý
    // tự xác nhận kết quả của chính nó.
    if (
      !isActiveRetryCandidate(candidate) ||
      (retryProcessingRef.current && !fromTranscription)
    ) {
      return Promise.resolve(false);
    }

    retryProcessingRef.current = true;
    retryListeningWantedRef.current = false;
    retryShouldRestartRef.current = false;
    isListeningActiveRef.current = false;

    // Giữ khóa retry cho đến khi chuyển sang từ tiếp theo.
    cancelRetryRecognition({ preserveProcessing: true });
    const pending: PendingRetryEvent = {
      candidate,
      status: "CONFIRMED",
      transcript,
      attempt: nextRetryAttempt(candidate),
    };
    return persistRetryOutcome(pending);
  }

  function handleRetryVoiceCommand(
    text: string,
    candidate: RetryWordCandidate,
    isLiveMic: boolean,
  ): boolean {
    const intent = parseVoiceIntent(text, { upcomingText: candidate.text });
    if (
      intent.type === "SPELL" ||
      isSpellingHelpRequest(text, candidate.text)
    ) {
      if (!isLiveMic) {
        setRetryFeedback("playing-sample");
      }
      void offerExplicitPhonicsHelp(
        null,
        page,
        { word_id: candidate.wordId, text: candidate.text },
        true,
        !isLiveMic ? { resumeRetryAfter: true } : undefined,
      );
      return true;
    }
    if (intent.type === "REPLAY") {
      void handleReadSample();
      return true;
    }
    if (intent.type === "SKIP") {
      skipRetryWord(!isLiveMic);
      return true;
    }
    if (intent.type === "STOP") {
      if (!isLiveMic) {
        setRetryFeedback("waiting");
      }
      void pauseReading();
      return true;
    }
    if (intent.type === "HELP" || isWordHelpRequest(text, candidate.text)) {
      void offerRetryHelp(candidate);
      return true;
    }
    return false;
  }

  // Only after the existing no-speech deadline or recording quality gate.
  // Let the child choose when to resume, without scoring or reopening the mic.
  function pauseForUnusableRetryInput(quality?: AudioQualitySnapshot): boolean {
    if (
      (quality?.status === "BACKGROUND_NOISE" ||
        quality?.status === "LOW_VOLUME") &&
      quality.durationMs > 0 &&
      quality.speechDurationMs === 0 &&
      !quality.isSpeaking
    ) {
      // Quiet audio with detected speech still follows the regular short-word
      // path. Never decode a timed-out take just because its level was low.
      setRetryFeedback(
        quality.status === "LOW_VOLUME" ? "input-quiet" : "input-noise",
      );
    } else if (quality?.status === "INVALID_AUDIO" && quality.clipped) {
      setRetryFeedback("input-clipped");
    } else if (
      quality?.status === "NO_AUDIO" ||
      quality?.status === "INVALID_AUDIO"
    ) {
      setRetryFeedback("input-missing");
    } else {
      return false;
    }
    setLatestTranscript(null);
    return true;
  }

  function showRetryChoice(candidate: RetryWordCandidate): void {
    if (!isActiveRetryCandidate(candidate)) return;
    cancelRetryRecognition({ retainStream: false });
    setIsReadingWord(false);
    setIsMicRecording(false);
    const terminal = retryResolvedKeysRef.current.has(
      retryCandidateKey(candidate),
    );
    const manual = needsManualRetry();
    setManualRetry(manual);
    setRetryFeedback(terminal ? "completed-retry" : "awaiting-choice");
    setLatestTranscript(
      terminal || manual ? null : t("session.retryPausedOptions"),
    );
  }

  function retryUnclearCapture(
    candidate: RetryWordCandidate,
    transcript: string,
    tooShort = false,
  ): void {
    if (!isActiveRetryCandidate(candidate)) return;
    const spoken = tokenizeVietnameseText(
      stripNonSpeechAnnotations(transcript),
    );
    const meaningfulSpeech =
      spoken.length > 0 &&
      !isAssistantPromptBleed(spoken, tokenizeVietnameseText(candidate.text));
    retryListeningWantedRef.current = false;
    retryShouldRestartRef.current = false;
    isListeningActiveRef.current = false;
    retryProcessingRef.current = false;
    if (meaningfulSpeech && guidedContrastRef.current) {
      retryProcessingRef.current = true;
      void persistRetryOutcome({
        candidate,
        status: "UNCERTAIN",
        transcript,
        attempt: nextRetryAttempt(candidate),
      });
      return;
    }
    const reason = transcript || tooShort ? "unclear" : "silence";
    const action = planWordSupport(
      reason,
      0,
      ++retryUnclearStreakRef.current,
      retrySupportByKeyRef.current.get(retryCandidateKey(candidate)) ?? 0,
      false,
    );
    if (action === "choose") {
      showRetryChoice(candidate);
      return;
    }
    void playRetryInstructionAndListen(candidate, undefined, "remind");
  }

  // Cho phép một lần lưu kết quả luyện chạy tại một thời điểm để thao tác lặp không làm
  // tăng số lần thử của bé.
  async function persistRetryOutcome(
    pending: PendingRetryEvent,
  ): Promise<boolean> {
    if (retrySaveInFlightRef.current) return retrySaveInFlightRef.current;
    // Language context can make a recognizer produce the printed word even
    // for a different sound. Apply this once at the common boundary for
    // native, recorded, offline and retried saves. Never add a strike or
    // award independent self-correction for this assisted turn.
    const status = guidedContrastRef.current ? "UNCERTAIN" : pending.status;
    const request = persistRetryOutcomeOnce({
      ...pending,
      status,
      // Freeze the evidence before saving, including retries after a lost response.
      assisted:
        pending.assisted ??
        (status === "CONFIRMED" &&
          modeledRetryKeysRef.current.has(
            retryCandidateKey(pending.candidate),
          )),
    });
    retrySaveInFlightRef.current = request;
    try {
      return await request;
    } finally {
      if (retrySaveInFlightRef.current === request)
        retrySaveInFlightRef.current = null;
    }
  }

  function shouldQueueReadingReport(): boolean {
    // Keep all pages, retries and the finish event in the same session if connectivity changes.
    if (offlineSessionCtxRef.current || queuedReportsRef.current) return true;
    return typeof navigator !== "undefined" && navigator.onLine === false;
  }

  // Một phiên đang đọc trực tuyến cũng có thể bị mất mạng. Chỉ xếp hàng nếu xác định được
  // tài khoản, hồ sơ bé và sách nguồn.
  function offlineReportScope() {
    const offline = offlineSessionCtxRef.current;
    const data = loadState.status === "ready" ? loadState.data : null;
    const parentAccountId = offline?.parentAccountId ?? activeParentAccountId;
    const childProfileId = offline?.childProfileId ?? data?.child.id;
    const bookId = offline?.loadedPack.book.id ?? data?.book.id;
    if (!parentAccountId || !childProfileId || !bookId) {
      throw new Error("Missing offline reading context");
    }
    return {
      parentAccountId,
      childProfileId,
      bookId,
      clientSessionId: offline?.clientSessionId ?? outboxSessionId,
      requirePersistence: true,
    };
  }

  async function persistRetryOutcomeOnce(
    pending: PendingRetryEvent,
  ): Promise<boolean> {
    if (!isActiveRetryCandidate(pending.candidate)) return false;
    const candidateKey = retryCandidateKey(pending.candidate);
    const incorrectCount =
      (retryIncorrectCountsRef.current.get(candidateKey) ?? 0) +
      (pending.status === "FAILED" ? 1 : 0);
    const terminal = incorrectCount >= 3;
    pendingRetryEventRef.current = pending;
    setRetryFeedback("processing");
    setLatestTranscript(t("session.retrySavingResult"));
    setIsBusy(true);

    try {
      const retryMeta = {
        retry_attempt: pending.attempt,
        incorrect_retry_count: incorrectCount,
        resolution_status:
          pending.status === "CONFIRMED"
            ? pending.assisted
              ? ("ASSISTED" as const)
              : ("SELF_CORRECTED" as const)
            : pending.status === "UNCERTAIN" || terminal
              ? ("UNRESOLVED" as const)
              : ("RETRYING" as const),
        ...(pending.assisted ? { assisted: true as const } : {}),
        ...(pending.status === "UNCERTAIN" && !pending.transcript
          ? { skip_reason: "TECHNICAL_OR_MANUAL" as const }
          : {}),
        original_status: pending.candidate.originalStatus,
        target_word: pending.candidate.text.slice(0, 100),
        ...(pending.transcript
          ? { recognized_text: pending.transcript.slice(0, 200) }
          : {}),
      };
      // Gửi sự kiện đọc lại kèm số lần thử và bản trang. Nếu đã chuyển sang hàng đợi, giữ
      // các kết quả sau cùng luồng để bảo toàn thứ tự.
      if (shouldQueueReadingReport()) {
        await enqueueOfflineSessionEvent({
          ...offlineReportScope(),
          pageId: pending.candidate.pageId,
          pageRevisionId: pending.candidate.pageRevisionId,
          eventKind: "WORD_ATTEMPT",
          wordId: pending.candidate.wordId,
          wordText: pending.candidate.text,
          transcript: pending.transcript || undefined,
          readingEventType: "WORD_RETRY",
          readingEventStatus: pending.status,
          isCorrect: pending.status === "CONFIRMED",
          metadata: retryMeta,
        });
        queuedReportsRef.current = true;
      } else {
        await services.readingService.createRetryEvent({
          sessionId,
          pageId: pending.candidate.pageId,
          pageRevisionId: pending.candidate.pageRevisionId,
          wordId: pending.candidate.wordId,
          status: pending.status,
          startMs: 0,
          endMs: null,
          metadata: retryMeta,
        });
      }
      // Trong lúc lưu, bé có thể đã chuyển từ. Kiểm tra lại từ đang luyện trước khi tăng bộ
      // đếm hay cập nhật phản hồi trên màn hình.
      if (!isActiveRetryCandidate(pending.candidate)) return false;
      pendingRetryEventRef.current = null;
      retryUnclearStreakRef.current = 0;
      retryEvaluatedCountsRef.current.set(candidateKey, pending.attempt);
      if (pending.status === "CONFIRMED") {
        retryResolvedKeysRef.current.add(candidateKey);
        finishConfirmedRetryWord(
          pending.candidate,
          pending.transcript,
          pending.assisted ?? false,
        );
      } else if (pending.status === "UNCERTAIN") {
        retryResolvedKeysRef.current.add(candidateKey);
        setUnresolvedRetryWordIds(
          (previous) => new Set([...previous, pending.candidate.wordId]),
        );
        if (guidedContrastRef.current && pending.transcript)
          showRetryChoice(pending.candidate);
        else advanceRetryWord(pending.candidate);
      } else {
        const stored = retrySupportByKeyRef.current.get(candidateKey) ?? 0;
        const phrase = shortWordContext(
          pending.candidate.text,
          resolveRetrySentenceContext(pending.candidate),
        );
        const action = planWordSupport(
          "incorrect",
          incorrectCount,
          0,
          stored,
          Boolean(phrase),
        );
        if (terminal) {
          retryResolvedKeysRef.current.add(candidateKey);
          setUnresolvedRetryWordIds(
            (previous) => new Set([...previous, pending.candidate.wordId]),
          );
        }
        retryIncorrectCountsRef.current.set(candidateKey, incorrectCount);
        retryProcessingRef.current = false;
        if (action === "choose" || (terminal && action !== "phrase")) {
          showRetryChoice(pending.candidate);
        } else if (action === "spell" || action === "phrase") {
          void playRetryInstructionAndListen(
            pending.candidate,
            undefined,
            action,
            !terminal,
          );
        } else {
          // Let the child self-correct without a fresh sample or spoken lead-in.
          setRetryFeedback("listening");
          setLatestTranscript(t("session.readWordOnScreenPrompt"));
          void startRetryRecognition(pending.candidate);
        }
      }
      return true;
    } catch (error) {
      console.error("[RETRY EVENT PERSISTENCE]", error);
      // Giữ nguyên kết quả và số lần thử khi lưu lỗi. Nút thử lại sẽ gửi chính lượt đó thay
      // vì bắt bé đọc lại.
      pendingRetryEventRef.current = pending;
      retryProcessingRef.current = false;
      setRetryFeedback("save-error");
      setLatestTranscript(t("session.retrySaveFailed"));
      return false;
    } finally {
      if (mountedRef.current) setIsBusy(false);
    }
  }

  function finishConfirmedRetryWord(
    candidate: RetryWordCandidate,
    transcript: string,
    assisted: boolean,
  ): void {
    retryProcessingRef.current = true;
    setLatestTranscript(transcript);
    setRetryFeedback("correct");

    if (assisted) {
      setHasAssistedRetry(true);
      assistedMatchesRef.current.add(candidate.wordId);
      setAssistedWordIds(
        new Set([
          ...assistedMatchesRef.current,
          ...parentTurnWordIdsRef.current,
        ]),
      );
    } else {
      setRetryConfirmedWordIds(
        (previous) => new Set([...previous, candidate.wordId]),
      );
    }

    // The confirmed set controls green presentation only. First-pass word
    // sets and the original error record remain unchanged for assessment.

    const generation = retryAttemptIdRef.current;
    window.setTimeout(() => {
      if (generation === retryAttemptIdRef.current) advanceRetryWord(candidate);
    }, 450);
  }

  async function retryPendingRetryEvent(): Promise<void> {
    const pending = pendingRetryEventRef.current;
    if (!pending || retryProcessingRef.current) return;
    retryProcessingRef.current = true;
    await persistRetryOutcome(pending);
  }

  useEffect(() => {
    retryPendingRetryEventRef.current = retryPendingRetryEvent;
  });

  async function stopRetryListeningAndTranscribe(
    candidate: RetryWordCandidate,
    browserTranscript?: string,
  ): Promise<void> {
    if (!retryModeRef.current || retryProcessingRef.current) {
      return;
    }

    retryListeningWantedRef.current = false;
    retryShouldRestartRef.current = false;
    isListeningActiveRef.current = false;
    retryProcessingRef.current = true;

    clearRetryCaptureTimeout();

    const attemptId = retryAttemptIdRef.current;
    const recognition = recognitionRef.current;
    // The recognizer may emit its final result after stop().
    const browserFinalResult = recognition
      ? new Promise<void>((resolve) => {
          let settled = false;
          const finish = (timedOut = false) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            recognition.onend = null;
            cancelRetryRecognitionStopRef.current = null;
            if (timedOut) {
              try {
                recognition.abort?.();
              } catch {
                // Safe ignore abort failure on timed-out recognizer
              }
            }
            if (recognitionRef.current === recognition)
              recognitionRef.current = null;
            resolve();
          };
          const timer = window.setTimeout(() => finish(true), 300);
          cancelRetryRecognitionStopRef.current = () => finish(true);
          recognition.onend = () => finish(false);
          try {
            recognition.stop();
          } catch {
            finish(false);
          }
        })
      : Promise.resolve();

    if (mountedRef.current) {
      setIsMicRecording(false);
    }

    const retryContextPhrase = resolveRetrySentenceContext(candidate);
    const classifyOptions = {
      contextPhrase: retryContextPhrase,
      promptedPhrase: retryPhraseRef.current,
      uncalibrated: !retryBrowserConfidenceRef.current,
    };
    // A real second reading provides new evidence. A second decoder pass
    // over the same isolated syllable does not. Only the child can request context.
    const offerPrintedContext = (heard: string) => {
      if (
        retryPhraseRef.current ||
        !needsSpokenContext(candidate.text, heard, retryContextPhrase)
      )
        return false;
      contrastPendingRef.current = true;
      retryUnclearCapture(candidate, heard);
      return true;
    };

    if (!retryRecorderActiveRef.current) {
      try {
        await browserFinalResult;
        if (
          attemptId !== retryAttemptIdRef.current ||
          !isActiveRetryCandidate(candidate)
        ) {
          return;
        }
        browserTranscript ??= retryBrowserFinalRef.current;
        if (
          browserTranscript &&
          classifyRetryTranscript(
            candidate.text,
            browserTranscript,
            classifyOptions,
          ) === "CORRECT"
        ) {
          await confirmRetryWord(candidate, browserTranscript, true);
        } else {
          retryUnclearCapture(candidate, browserTranscript ?? "");
        }
      } finally {
        if (attemptId === retryAttemptIdRef.current)
          retryProcessingRef.current = false;
      }
      return;
    }

    // Khóa để không xử lý cùng một bản ghi nhiều lần.
    const hadRecorder = retryRecorderActiveRef.current;
    retryRecorderActiveRef.current = false;

    retryAbortControllerRef.current?.abort();

    const controller = new AbortController();
    retryAbortControllerRef.current = controller;

    let advancePending = false;

    setIsBusy(true);
    setRetryFeedback("processing");
    const captureEndedAt = getRetryCaptureTimeMs();

    try {
      const [rawRecording] = await Promise.all([
        hadRecorder ? speechRecorder.stop() : Promise.resolve(null),
        browserFinalResult,
      ]);

      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        attemptId !== retryAttemptIdRef.current ||
        !retryModeRef.current
      ) {
        return;
      }

      browserTranscript ??= retryBrowserFinalRef.current;
      if (
        browserTranscript &&
        handleRetryVoiceCommand(browserTranscript, candidate, false)
      ) {
        return;
      }
      const captureQuality = hadRecorder
        ? speechRecorder.getQuality?.()
        : undefined;
      const exactBrowserRead =
        isConfidentExactBrowserRead(
          candidate.text,
          browserTranscript,
          retryBrowserConfidenceRef.current,
        ) ||
        isConfidentPhonicsBrowserRead(
          candidate.text,
          browserTranscript,
          retryBrowserConfidenceRef.current,
        );
      if (
        hadRecorder &&
        hasShortWordBlockingAudioIssue(captureQuality) &&
        !(exactBrowserRead && captureQuality?.status === "AUDIO_TOO_SHORT")
      ) {
        if (!pauseForUnusableRetryInput(captureQuality)) {
          retryUnclearCapture(
            candidate,
            "",
            captureQuality?.status === "AUDIO_TOO_SHORT",
          );
        }
        return;
      }

      const recording = rawRecording?.size
        ? await prepareShortWordAudio(rawRecording)
        : null;
      if (controller.signal.aborted || attemptId !== retryAttemptIdRef.current)
        return;
      if (
        (rawRecording?.size && !recording) ||
        (recording && speechPlayer.matchesRecentPlayback?.(recording.pcm16k))
      ) {
        // Decoded silence, noise or our own sample cannot support a grade,
        // even with a confident browser guess. If decoding was unavailable,
        // prepareShortWordAudio kept the original blob for another recognizer.
        setRetryRecording(null);
        setLatestTranscript(null);
        setRetryFeedback("input-noise");
        return;
      }
      if (!recording) {
        if (browserTranscript) {
          const nativeStatus = classifyRetryTranscript(
            candidate.text,
            browserTranscript,
            classifyOptions,
          );
          setLatestTranscript(browserTranscript);
          if (nativeStatus === "CORRECT") {
            advancePending = await confirmRetryWord(
              candidate,
              browserTranscript,
              true,
            );
            return;
          }
          if (nativeStatus === "INCORRECT") {
            if (offerPrintedContext(browserTranscript)) return;
            advancePending = await persistRetryOutcome({
              candidate,
              status: "FAILED",
              transcript: browserTranscript,
              attempt: nextRetryAttempt(candidate),
            });
            return;
          }
          retryUnclearCapture(candidate, browserTranscript);
          return;
        }
        retryUnclearCapture(candidate, "");
        return;
      }
      setRetryRecording(recording);

      if (exactBrowserRead && browserTranscript) {
        advancePending = await confirmRetryWord(
          candidate,
          browserTranscript,
          true,
        );
        return;
      }

      // Lần 1: STT bình thường, không dùng keyterms (tự chuyển sang Browser WASM khi Voice Worker offline).
      const submittedAt = getRetryCaptureTimeMs();
      const freshHealth = getVoiceEngineHealthForRouting();
      const permanentlyUnconfigured =
        isPermanentlyHostedLocalUnconfigured(freshHealth);
      const localSttConfirmedDown =
        permanentlyUnconfigured ||
        (freshHealth !== null &&
          (!freshHealth.local.available || !freshHealth.local.stt_ready));
      const cloudSttFallbackAllowed = canSendSpeech(recording);
      const wasmClient = getBrowserWasmSttClient();
      const preparedPcm16k = recording.pcm16k ?? null;
      const tryWasmRetryTranscribe = async () => {
        const wasmOptions = {
          signal: controller.signal,
          initTimeoutMs: cloudSttFallbackAllowed ? 4_000 : 20_000,
          timeoutMs: 8_000,
          voicedDurationMs: speechRecorder.getQuality?.()?.speechDurationMs,
        };
        const wasmRes = preparedPcm16k
          ? await wasmClient.transcribeSamples(preparedPcm16k, wasmOptions)
          : await wasmClient.transcribeBlob(recording, wasmOptions);
        recordSttEngineUsage({
          provider: "wasm",
          fallbackUsed: cloudSttFallbackAllowed && !permanentlyUnconfigured,
          fallbackReason:
            !cloudSttFallbackAllowed || permanentlyUnconfigured
              ? null
              : "LOCAL_STT_UNAVAILABLE",
        });
        return {
          text: wasmRes.text.normalize("NFC"),
          language_code: "vi",
          language_probability: null,
          words: null,
          provider: "wasm",
          fallback_used: cloudSttFallbackAllowed && !permanentlyUnconfigured,
        };
      };

      const skipColdWasmForCloudFallback =
        cloudSttFallbackAllowed && !wasmClient.isReady();

      let transcription;
      if (
        !cloudSttFallbackAllowed &&
        !detectBrowserWasmSttSupport().supported
      ) {
        retryUnclearCapture(candidate, "");
        return;
      }
      if (
        (!cloudSttFallbackAllowed ||
          localSttConfirmedDown ||
          shouldPreferWarmWasmBatchStt()) &&
        detectBrowserWasmSttSupport().supported &&
        !skipColdWasmForCloudFallback
      ) {
        try {
          transcription = await tryWasmRetryTranscribe();
        } catch (wasmErr) {
          if (controller.signal.aborted) return;
          if (!cloudSttFallbackAllowed || !canSendSpeech(recording)) {
            if (
              mountedRef.current &&
              attemptId === retryAttemptIdRef.current &&
              retryModeRef.current
            ) {
              retryUnclearCapture(candidate, "");
            }
            return;
          }
          if (permanentlyUnconfigured) {
            throw wasmErr;
          }
          console.warn("[RETRY WASM STT FALLBACK -> SERVER]", wasmErr);
          transcription = await speechService.transcribe(recording, {
            languageCode: "vi",
            signal: controller.signal,
            timeoutMs: 7_000,
          });
        }
      } else {
        try {
          transcription = await speechService.transcribe(recording, {
            languageCode: "vi",
            signal: controller.signal,
            timeoutMs: 7_000,
          });
        } catch (serverErr) {
          if (controller.signal.aborted) return;
          const serverErrText =
            typeof serverErr === "object" && serverErr !== null
              ? `${String((serverErr as { code?: unknown }).code ?? "")} ${String((serverErr as { providerCode?: unknown }).providerCode ?? "")} ${serverErr instanceof Error ? serverErr.message : ""}`
              : "";
          if (serverErrText.includes("LOCAL_VOICE_UNCONFIGURED")) {
            markHostedLocalUnconfigured();
          }
          const isWasmEligibleNetworkOrServerErr =
            serverErr instanceof TypeError ||
            (serverErr instanceof Error && serverErr.name === "TimeoutError") ||
            (isServiceError(serverErr) &&
              (serverErr.status >= 500 ||
                serverErr.status === 0 ||
                serverErr.status === 408 ||
                serverErr.status === 429));
          if (
            detectBrowserWasmSttSupport().supported &&
            isWasmEligibleNetworkOrServerErr
          ) {
            try {
              transcription = await tryWasmRetryTranscribe();
            } catch {
              throw serverErr;
            }
          } else {
            throw serverErr;
          }
        }
      }

      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        attemptId !== retryAttemptIdRef.current ||
        !retryModeRef.current
      ) {
        return;
      }

      let transcript = transcription.text?.trim() ?? "";

      if (
        hasUsableTranscript(transcription) &&
        handleRetryVoiceCommand(transcript, candidate, false)
      ) {
        return;
      }
      const usedWasmProvider =
        "provider" in transcription &&
        (transcription.provider === "wasm" ||
          transcription.provider === "browser_wasm");
      let status = hasUsableTranscript(transcription)
        ? classifyRetryTranscript(candidate.text, transcript, {
            ...classifyOptions,
            uncalibrated:
              usedWasmProvider || !hasAlignedWordScores(transcription),
          })
        : "UNCERTAIN";
      const browserStatus = classifyRetryTranscript(
        candidate.text,
        browserTranscript,
        classifyOptions,
      );
      const browserDisagrees =
        browserStatus === "INCORRECT" &&
        (retryBrowserConfidenceRef.current ?? 0) >= 0.75;
      if (guidedContrastRef.current) {
        // No second decoding with the answer as a keyterm, and no third
        // recording just because a neighbour or a competing tone was heard.
        retryUnclearCapture(
          candidate,
          hasUsableTranscript(transcription) ? transcript : "",
        );
        return;
      }
      if (status === "CORRECT" && browserDisagrees) {
        retryUnclearCapture(candidate, transcript);
        return;
      }

      if (
        status === "UNCERTAIN" &&
        heardOnlyNeighbours(
          candidate.text,
          transcript,
          classifyOptions.promptedPhrase,
        )
      ) {
        retryUnclearCapture(candidate, transcript);
        return;
      }

      // Lần 2: chỉ chạy khi kết quả lần đầu không rõ hoặc mâu thuẫn với trình duyệt.
      // Quan trọng: sử dụng lại chính recording cũ.
      const nonViLanguage =
        Boolean(transcription.language_code) &&
        !["vi", "vie", "vi-VN"].includes(transcription.language_code!);
      // A faint but speech-like contrast is useful for choosing a prompt,
      // not for scoring. Do not decode that same clip again with the answer
      // as a keyterm, even if the browser guessed the printed syllable.
      if (
        !nonViLanguage &&
        (status === "INCORRECT" ||
          (status === "UNCERTAIN" &&
            captureQuality?.status === "SPEECH_DETECTED")) &&
        (!transcription.words?.length ||
          transcription.words.some(
            (word) => !word.type || word.type === "word",
          )) &&
        offerPrintedContext(transcript)
      )
        return;
      const unpromptedExact =
        Boolean(normalizeShortWordTranscript(transcript)) &&
        normalizeShortWordTranscript(transcript) ===
          normalizeShortWordTranscript(candidate.text) &&
        !nonViLanguage &&
        (!transcription.words?.length ||
          transcription.words.some(
            (word) => !word.type || word.type === "word",
          )) &&
        !browserDisagrees;
      if (
        status === "UNCERTAIN" &&
        unpromptedExact &&
        normalizeShortWordTranscript(browserTranscript ?? "") ===
          normalizeShortWordTranscript(candidate.text)
      ) {
        status = "CORRECT";
      }
      if (
        cloudSttFallbackAllowed &&
        canSendSpeech(recording) &&
        !localSttConfirmedDown &&
        !isPermanentlyHostedLocalUnconfigured() &&
        !usedWasmProvider &&
        (!nonViLanguage || browserStatus === "CORRECT") &&
        shouldAttemptShortWordKeytermPass2({
          target: candidate.text,
          browserTranscript,
          status,
          audioQuality: captureQuality,
          transcript,
          browserStatus,
        })
      ) {
        try {
          transcription = await speechService.transcribe(recording, {
            languageCode: "vi",
            keyterms: buildContrastiveKeyterms(
              candidate.text,
              retryContextPhrase,
            ),
            signal: controller.signal,
            timeoutMs: 3_500,
          });

          if (
            !mountedRef.current ||
            controller.signal.aborted ||
            attemptId !== retryAttemptIdRef.current ||
            !retryModeRef.current
          ) {
            return;
          }

          transcript = transcription.text?.trim() ?? "";
          status =
            hasUsableTranscript(transcription) &&
            normalizeShortWordTranscript(transcript) ===
              normalizeShortWordTranscript(candidate.text) &&
            (browserStatus === "CORRECT" ||
              hasHighConfidenceKeytermResult(
                transcription,
                candidate.text,
                browserStatus,
              )) &&
            classifyRetryTranscript(
              candidate.text,
              transcript,
              classifyOptions,
            ) === "CORRECT"
              ? "CORRECT"
              : "UNCERTAIN";
        } catch (fallbackError) {
          if (controller.signal.aborted) return;
          // Keep the first real transcript if the keyterm-biased request is
          // unavailable. It remains uncertain and is never forced to correct.
          console.warn("[RETRY STT KEYTERM FALLBACK]", fallbackError);
        }
      }

      setLatestTranscript(transcript);

      if (process.env.NODE_ENV === "development") {
        console.debug("[ViRead] thời gian đọc lại (ms)", {
          onset:
            retrySpeechOnsetRef.current === null
              ? null
              : Math.round(
                  retrySpeechOnsetRef.current -
                    retryCaptureStartedAtRef.current,
                ),
          capture: Math.round(
            captureEndedAt - retryCaptureStartedAtRef.current,
          ),
          prepareUpload: Math.round(submittedAt - captureEndedAt),
          recognition: Math.round(getRetryCaptureTimeMs() - submittedAt),
          status,
        });
      }

      if (status === "CORRECT") {
        advancePending = await confirmRetryWord(candidate, transcript, true);
        return;
      }

      if (
        browserTranscript &&
        classifyRetryTranscript(
          candidate.text,
          browserTranscript,
          classifyOptions,
        ) === "CORRECT"
      ) {
        // The live recognizer and the recorded-audio recognizer disagree.
        // Keep the word unscored and let the child try again instead of
        // accepting a result that the saved recording did not confirm.
        retryUnclearCapture(candidate, transcript);
        return;
      }

      if (status === "INCORRECT") {
        const evaluatedCount =
          retryEvaluatedCountsRef.current.get(retryCandidateKey(candidate)) ??
          0;
        if (
          hasConfusableShortCoda(candidate.text, transcript) &&
          (evaluatedCount === 0 ||
            !browserDisagrees ||
            normalizeVietnameseText(browserTranscript ?? "") !==
              normalizeVietnameseText(transcript))
        ) {
          retryUnclearCapture(candidate, transcript);
          return;
        }
        advancePending = await persistRetryOutcome({
          candidate,
          status: "FAILED",
          transcript,
          attempt: nextRetryAttempt(candidate),
        });
      } else {
        retryUnclearCapture(candidate, transcript);
      }
    } catch (error) {
      if (
        mountedRef.current &&
        !controller.signal.aborted &&
        attemptId === retryAttemptIdRef.current
      ) {
        if (
          retryBrowserFinalRef.current &&
          classifyRetryTranscript(
            candidate.text,
            retryBrowserFinalRef.current,
            classifyOptions,
          ) === "CORRECT" &&
          isSttFallbackEligibleError(error)
        ) {
          advancePending = await confirmRetryWord(
            candidate,
            retryBrowserFinalRef.current,
            true,
          );
          return;
        }
        if (isServiceError(error)) {
          console.warn("[RETRY STT SERVICE DIAGNOSTIC]", {
            code: error.code,
            status: error.status,
            request_id: error.request_id,
            retryable: error.retryable,
          });
        } else {
          console.error("Lỗi nhận diện từ retry:", error);
        }

        setRetryFeedback("speech-unavailable");

        setLatestTranscript(t("session.retrySttOffline"));
      }
    } finally {
      if (attemptId === retryAttemptIdRef.current) {
        retryAbortControllerRef.current = null;

        // Khi thành công, confirmRetryWord giữ khóa
        // trong lúc chờ chuyển sang từ tiếp theo.
        if (!advancePending && !retrySaveInFlightRef.current) {
          retryProcessingRef.current = false;
        }
      }

      if (mountedRef.current) {
        setIsBusy(false);
      }
    }
  }

  async function startRetryRecognition(
    candidate: RetryWordCandidate,
    prompt?: string,
    allowNative = true,
  ): Promise<boolean> {
    if (
      typeof window === "undefined" ||
      document.hidden ||
      captureInterruptedRef.current ||
      assistantAudioPendingRef.current ||
      assistantAudioPlayingRef.current ||
      !isActiveRetryCandidate(candidate) ||
      retryResolvedKeysRef.current.has(retryCandidateKey(candidate)) ||
      retryListeningWantedRef.current ||
      retryProcessingRef.current
    ) {
      return false;
    }

    if (needsManualRetry()) {
      showRetryChoice(candidate);
      return false;
    }
    retryPlayback.stop();
    cancelSessionStandbyRecognizer(sessionId);
    const attemptId = ++retryAttemptIdRef.current;

    retryAbortControllerRef.current?.abort();
    retryAbortControllerRef.current = null;

    retryListeningWantedRef.current = true;
    retryShouldRestartRef.current = true;
    retryMayUseExternalMicRef.current = canSendSpeech();
    setRetryRecording(null);
    retryBrowserFinalRef.current = "";
    retryBrowserConfidenceRef.current = null;
    retryBrowserCollectorRef.current = [];
    setRetryFeedback("preparing-microphone");
    setLatestTranscript(t("session.preparingMicShort"));

    const isCurrent = () =>
      !document.hidden &&
      !captureInterruptedRef.current &&
      isActiveRetryCandidate(candidate) &&
      attemptId === retryAttemptIdRef.current;
    let captureReady = false;
    let recognizerSpeaking = false;
    const captureStarted = () => {
      if (captureReady || !isCurrent() || !retryListeningWantedRef.current)
        return;
      captureReady = true;
      clearRetryCaptureTimeout();
      isListeningActiveRef.current = true;
      setIsMicRecording(true);
      setRetryFeedback("listening");
      setLatestTranscript(
        prompt ??
          (retryRecorderActiveRef.current
            ? "Bíp! Bé đọc từ trên màn hình nhé."
            : t("session.listeningProgressNote")),
      );
      scheduleRetryCaptureStop(candidate, attemptId, () => recognizerSpeaking);
    };

    // Bắt đầu ghi âm dự phòng nếu chưa có bản ghi đang chạy
    // (bỏ qua MediaRecorder khi Android Native STT đang hoạt động để tránh tranh chấp micro HAL).
    const nativeRecognition =
      allowNative && shouldPreferAndroidNativeStt()
        ? new AndroidNativeSpeechRecognition()
        : null;
    if (nativeRecognition) {
      speechRecorder.cancel();
    } else {
      retryRecorderActiveRef.current = true;
      try {
        await playRetryReadyCue();
        if (!isCurrent()) return false;
        await speechRecorder.start({ retainStream: false, mode: "short-word" });
      } catch (error) {
        if (!isCurrent()) return false;
        console.warn("[RETRY RECORDER ERROR]", error);
        retryRecorderActiveRef.current = false;
        speechRecorder.cancel();
      }
    }

    // Kiểm tra lại sau thao tác bất đồng bộ xin microphone.
    if (!isCurrent()) return false;
    if (assistantAudioPendingRef.current || assistantAudioPlayingRef.current) {
      cancelRetryRecognition({ retainStream: false });
      return false;
    }

    if (retryRecorderActiveRef.current) {
      captureStarted();
    }

    const win = window as unknown as WindowWithSpeech;
    const BrowserRecognition =
      win.SpeechRecognition ?? win.webkitSpeechRecognition;
    // An external recognizer can open its own mic. Use it as a fallback when
    // there is no independent recording, or when a test supplies a track-safe recognizer.
    const recognition: BrowserSpeechRecognition | null =
      nativeRecognition ??
      (retryMayUseExternalMicRef.current &&
      canSendSpeech() &&
      BrowserRecognition &&
      (!retryRecorderActiveRef.current ||
        isInjectedTestSpeechRecognition(BrowserRecognition))
        ? new BrowserRecognition()
        : null);

    // Không có Browser SpeechRecognition:
    // vẫn có thể sử dụng MediaRecorder + STT backend.
    if (!recognition) {
      if (retryRecorderActiveRef.current) {
        retryShouldRestartRef.current = false;
        return true;
      }

      retryListeningWantedRef.current = false;
      retryShouldRestartRef.current = false;
      isListeningActiveRef.current = false;

      setIsMicRecording(false);
      setRetryFeedback("microphone-unavailable");
      setLatestTranscript(t("session.micPermissionBlocked"));

      return false;
    }

    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = "vi-VN";
    // Alternatives are competing guesses for the same audio, not separate
    // words. Only use the recognizer's best hypothesis for this single word.
    recognition.maxAlternatives = 1;
    // Timer callbacks can run late on a busy phone. Use the native onset
    // when available, otherwise the first observation in this capture.
    const mayBegin = (onset: number) =>
      Boolean(retryPhraseRef.current) ||
      retrySpeechObservedRef.current ||
      (onset >= retryCaptureStartedAtRef.current &&
        onset <=
          retryCaptureStartedAtRef.current +
            RETRY_WORD_CAPTURE_CONFIG.noSpeechTimeoutMs);
    const onSpeechStart = (onset = getRetryCaptureTimeMs()) => {
      if (
        !isCurrent() ||
        !retryListeningWantedRef.current ||
        recognitionRef.current !== recognition
      )
        return;
      captureStarted();
      if (!mayBegin(onset)) return;
      recognizerSpeaking = true;
      retrySpeechObservedRef.current = true;
      retrySpeechOnsetRef.current ??= onset;
      retryBrowserPulseRef.current = true;
    };
    const awaitsAudioReady =
      Boolean(nativeRecognition) ||
      "onaudiostart" in recognition ||
      "onstart" in recognition;
    if (nativeRecognition) {
      nativeRecognition.onready = captureStarted;
      nativeRecognition.ononset = onSpeechStart;
    } else {
      if ("onaudiostart" in recognition)
        recognition.onaudiostart = captureStarted;
      else recognition.onstart = captureStarted;
      recognition.onspeechstart = () => onSpeechStart();
      recognition.onspeechend = () => {
        recognizerSpeaking = false;
      };
    }

    recognition.onresult = (event: BrowserSpeechEvent) => {
      if (
        !mountedRef.current ||
        assistantAudioPendingRef.current ||
        assistantAudioPlayingRef.current ||
        attemptId !== retryAttemptIdRef.current ||
        !retryModeRef.current ||
        recognitionRef.current !== recognition ||
        (!retryListeningWantedRef.current && !retryProcessingRef.current)
      ) {
        return;
      }

      let interim = "";
      const finalTranscripts: string[] = [];
      let finalConfidence = 1;

      // Only consume newly updated results. Each result[0] is the best
      // hypothesis; alternatives are not additional words in the recording.
      for (
        let index = event.resultIndex;
        index < event.results.length;
        index += 1
      ) {
        const result = event.results[index];
        if (!result) continue;
        const text = result[0]?.transcript?.trim() ?? "";
        const conf = result[0]?.confidence;
        const usableNormal = hasUsableBrowserConfidence(conf);
        const usableChildWord =
          !usableNormal &&
          hasUsableChildWindowBrowserConfidence(text, [candidate.text], conf);
        const usablePhonics =
          !usableNormal &&
          !usableChildWord &&
          hasUsablePhonicsBrowserConfidence(conf) &&
          isLikelyPhonicsCueForWord(
            text,
            candidate.text,
            retryBrowserCollectorRef.current,
          );

        if (!text || (!usableNormal && !usableChildWord && !usablePhonics)) {
          continue;
        }

        const rawOnsetAt = (result as { readonly onsetAt?: number | null })
          .onsetAt;
        const rawAudioEndedAt = (
          result as { readonly audioEndedAt?: number | null }
        ).audioEndedAt;
        const normalizedOnsetAt =
          typeof rawOnsetAt === "number" && Number.isFinite(rawOnsetAt)
            ? rawOnsetAt
            : null;
        const normalizedAudioEndedAt =
          typeof rawAudioEndedAt === "number" &&
          Number.isFinite(rawAudioEndedAt)
            ? rawAudioEndedAt
            : null;
        const receivedAt = getRetryCaptureTimeMs();
        if (!retryProcessingRef.current) captureStarted();
        const onset = normalizedOnsetAt ?? receivedAt;
        if (!mayBegin(onset)) continue;
        const echoVerdict = echoGuard.evaluate({
          text,
          receivedAt,
          onsetAt: normalizedOnsetAt,
          audioEndedAt: normalizedAudioEndedAt,
        });
        // A matching word just after a sample cannot authenticate itself.
        // Keep explicit commands usable. Independent recorded audio, when
        // available, is still checked after the child has finished speaking.
        const allowCommand =
          echoVerdict.reason === "tail-overlap" &&
          normalizeShortWordTranscript(text) !==
            normalizeShortWordTranscript(candidate.text) &&
          (isWordHelpRequest(text, candidate.text) ||
            parseVoiceIntent(text, { upcomingText: candidate.text }).type !==
              "NONE");
        if (!echoVerdict.accept && !allowCommand) {
          if (result.isFinal) recognizerSpeaking = false;
          continue;
        }

        // Browser recognition is a better speech-onset signal than raw
        // microphone volume, which can be triggered by room noise.
        retrySpeechOnsetRef.current ??= onset;
        retrySpeechObservedRef.current = true;
        retryBrowserPulseRef.current = true;
        recognizerSpeaking = !result.isFinal;

        if (result.isFinal) {
          finalTranscripts.push(text);
          finalConfidence = Math.min(finalConfidence, conf ?? 0);
        } else {
          interim = [interim, text].filter(Boolean).join(" ");
        }
      }

      if (interim) {
        setLatestTranscript(
          [...retryBrowserCollectorRef.current, interim]
            .filter(Boolean)
            .join(" "),
        );
      }

      if (finalTranscripts.length === 0) {
        return;
      }

      retryBrowserCollectorRef.current = [
        ...retryBrowserCollectorRef.current,
        ...finalTranscripts,
      ];
      const finalText = retryBrowserCollectorRef.current.join(" ");
      retryBrowserConfidenceRef.current =
        retryBrowserConfidenceRef.current === null
          ? finalConfidence
          : Math.min(retryBrowserConfidenceRef.current, finalConfidence);
      retryBrowserFinalRef.current = finalText;

      if (retryProcessingRef.current) return;

      setLatestTranscript(finalText);

      if (handleRetryVoiceCommand(finalText, candidate, true)) {
        return;
      }
      // Keep the recorded tail even when speech recognition finalizes early.
      if (
        !retryRecorderActiveRef.current &&
        classifyRetryTranscript(candidate.text, finalText, {
          contextPhrase: resolveRetrySentenceContext(candidate),
          uncalibrated: !retryBrowserConfidenceRef.current,
        }) === "CORRECT"
      ) {
        void stopRetryListeningAndTranscribe(candidate, finalText);
        return;
      }

      // Keep listening; a non-matching browser interim result is not proof
      // that the child pronounced the target incorrectly.
      setRetryFeedback("listening");
      retryShouldRestartRef.current = true;
    };

    recognition.onerror = (event: BrowserSpeechErrorEvent) => {
      if (
        attemptId !== retryAttemptIdRef.current ||
        !retryListeningWantedRef.current
      )
        return;
      if (event.error === "aborted") {
        return;
      }

      if (event.error === "no-speech") {
        return;
      }

      console.warn("[RETRY SPEECH RECOGNITION ERROR]", event.error);

      if (
        event.error === "not-allowed" ||
        event.error === "service-not-allowed" ||
        event.error === "language-not-supported" ||
        event.error === "audio-capture" ||
        event.error === "network" ||
        event.error === "stt-unavailable"
      ) {
        retryShouldRestartRef.current = false;

        if (retryRecorderActiveRef.current) {
          // Keep VAD and the independent recording running if live ASR fails.
          return;
        }

        cancelRetryRecognition({ retainStream: false });
        if (
          nativeRecognition &&
          event.error !== "not-allowed" &&
          event.error !== "service-not-allowed"
        ) {
          void startRetryRecognition(candidate, prompt, false);
          return;
        }

        setIsMicRecording(false);
        setRetryFeedback(
          event.error === "not-allowed" ||
            event.error === "service-not-allowed" ||
            event.error === "audio-capture"
            ? "microphone-unavailable"
            : "speech-unavailable",
        );

        const message =
          event.error === "not-allowed" || event.error === "service-not-allowed"
            ? t("session.recPermissionDenied")
            : event.error === "audio-capture"
              ? t("session.recNotFound")
              : event.error === "network"
                ? t("session.recNetworkInterrupted")
                : t("session.recUnsupportedBrowser");

        setLatestTranscript(message);
      }
    };

    recognition.onend = () => {
      recognizerSpeaking = false;
      if (
        !isCurrent() ||
        recognitionRef.current !== recognition ||
        !retryListeningWantedRef.current ||
        !retryShouldRestartRef.current ||
        retryRecognitionRestartRef.current !== null
      ) {
        return;
      }

      // Platform endpointing can end recognition early. Keep the original
      // recording and deadline while restarting the same recognizer.
      retryRecognitionRestartRef.current = window.setTimeout(() => {
        retryRecognitionRestartRef.current = null;
        if (
          !isCurrent() ||
          recognitionRef.current !== recognition ||
          !retryListeningWantedRef.current ||
          !retryShouldRestartRef.current
        )
          return;
        try {
          startRecognizer();
        } catch {
          recognition.onerror?.({ error: "audio-capture" });
        }
      }, 250);
    };

    const startRecognizer = () => {
      if (!retryMayUseExternalMicRef.current || !canSendSpeech()) {
        throw new DOMException("Device-only speech", "NotAllowedError");
      }
      const track = speechRecorder.getStream()?.getAudioTracks()[0];
      if (track) recognition.start(track);
      else recognition.start();
    };
    try {
      recognitionRef.current = recognition;
      if (!captureReady && awaitsAudioReady) {
        retryCaptureTimeoutRef.current = window.setTimeout(() => {
          recognition.onerror?.({ error: "stt-unavailable" });
        }, 8_000);
      }
      startRecognizer();
      if (!awaitsAudioReady) captureStarted();

      return true;
    } catch (error) {
      if (attemptId !== retryAttemptIdRef.current || !mountedRef.current) {
        return false;
      }

      if (recognitionRef.current === recognition) {
        recognitionRef.current = null;
      }

      console.warn("Không thể bắt đầu Browser SpeechRecognition:", error);

      // Browser recognition lỗi nhưng MediaRecorder vẫn chạy:
      // tiếp tục thu âm để backend nhận diện.
      if (retryRecorderActiveRef.current) {
        retryShouldRestartRef.current = false;
        return true;
      }

      cancelRetryRecognition({ retainStream: false });

      setIsMicRecording(false);
      setRetryFeedback("microphone-unavailable");
      setLatestTranscript(t("session.recStartFailed"));

      return false;
    }
  }

  async function offerRetryHelp(candidate: RetryWordCandidate): Promise<void> {
    if (!isActiveRetryCandidate(candidate)) return;
    cancelRetryRecognition({ retainStream: false });
    setIsBusy(false);
    await playRetryInstructionAndListen(candidate, undefined, "sample");
  }

  async function playRetryInstructionAndListen(
    candidate: RetryWordCandidate,
    permissionRequest?: Promise<void>,
    cue: RetryCue = "sample",
    listenAfter = true,
  ): Promise<void> {
    if (
      document.hidden ||
      captureInterruptedRef.current ||
      !isActiveRetryCandidate(candidate)
    )
      return;
    const generation = retryAttemptIdRef.current;
    const key = retryCandidateKey(candidate);
    const isCurrent = () =>
      isActiveRetryCandidate(candidate) &&
      generation === retryAttemptIdRef.current &&
      !document.hidden &&
      !captureInterruptedRef.current;
    const plan = buildPhonicsLesson(candidate.text);
    const phrase =
      cue === "phrase" || cue === "guided"
        ? shortWordContext(
            candidate.text,
            resolveRetrySentenceContext(candidate),
          )
        : null;
    const terminal = retryResolvedKeysRef.current.has(key);
    if (listenAfter && (needsManualRetry() || (terminal && cue !== "phrase"))) {
      showRetryChoice(candidate);
      return;
    }
    if (
      cue !== "listen" &&
      cue !== "remind" &&
      ((!plan.supported && !plan.canPlayWholeWord) ||
        ((cue === "phrase" || cue === "guided") && !phrase))
    ) {
      showRetryChoice(candidate);
      return;
    }
    if (listenAfter && !terminal && !shouldPreferAndroidNativeStt()) {
      setRetryFeedback("preparing-microphone");
      setLatestTranscript(t("session.preparingMicShort"));
      try {
        await (permissionRequest ?? speechRecorder.prepare());
      } catch {
        if (isCurrent()) {
          setIsMicRecording(false);
          setRetryFeedback("microphone-unavailable");
          setLatestTranscript(t("session.allowMicRetryHint"));
        }
        return;
      }
    }
    if (!isCurrent()) return;
    if (cue === "listen") {
      await startRetryRecognition(candidate);
      return;
    }
    if (phrase) {
      retryPhraseRef.current = phrase;
      setRetryPhrase(phrase);
    }
    if (cue === "guided") guidedContrastRef.current = true;
    const playbackGeneration = assistantAudioGenerationRef.current + 1;
    const ownsPlayback = () =>
      isCurrent() && playbackGeneration === assistantAudioGenerationRef.current;
    let heard = false;
    try {
      await playAssistantAudio(
        async () => {
          if (!ownsPlayback()) return;
          setRetryFeedback("playing-sample");
          setIsReadingWord(true);
          setLatestTranscript(
            phrase ??
              (cue === "remind"
                ? t("session.readWordOnScreenPrompt")
                : t("session.playingWordSampleStatus", {
                    word: candidate.text,
                  })),
          );
          await playWithFirstAudioDeadline(
            async (onPlay) => {
              if (cue === "spell" && plan.supported) {
                const core = {
                  ...plan,
                  steps: plan.steps.filter(
                    (step) => step.kind !== "context_phrase",
                  ),
                };
                setActivePhonicsLesson({
                  wordId: candidate.wordId,
                  plan: core,
                });
                setActivePhonicsStepIndex(null);
                setActivePhonicsUnitIndex(null);
                await speakPhonicsLessonGuarded(
                  core,
                  (step) => {
                    if (ownsPlayback()) {
                      setActivePhonicsStepIndex(step);
                      setActivePhonicsUnitIndex(null);
                    }
                  },
                  (_step, unit) => {
                    if (ownsPlayback()) setActivePhonicsUnitIndex(unit);
                  },
                  onPlay,
                );
              } else if (cue === "remind") {
                await speakGuarded("Cô đang nghe. Con cứ thong thả nhé.", {
                  coaching: true,
                  onPlay,
                });
              } else if (phrase) {
                dismissPhonicsCard();
                await speakGuarded(phrase, {
                  preserveBookText: true,
                  coaching: true,
                  onPlay,
                });
              } else {
                await speakGuarded(candidate.text, {
                  wordSample: true,
                  onPlay,
                });
              }
            },
            () => {
              if (ownsPlayback()) speechPlayer.stop();
            },
          );
          heard = true;
        },
        false,
        false,
      );
      if (!ownsPlayback() || !heard) return;
      setIsReadingWord(false);
      if (cue !== "remind") modeledRetryKeysRef.current.add(key);
      if (cue === "spell" || cue === "phrase") {
        retrySupportByKeyRef.current.set(
          key,
          (retrySupportByKeyRef.current.get(key) ?? 0) + 1,
        );
      }
      if (!listenAfter || terminal || cue === "phrase") {
        showRetryChoice(candidate);
        return;
      }
      await new Promise<void>((resolve) =>
        window.setTimeout(
          resolve,
          cue === "remind" ? 500 : SHORT_WORD_CAPTURE_CONFIG.acousticSettleMs,
        ),
      );
      if (ownsPlayback())
        await startRetryRecognition(
          candidate,
          phrase ? t("session.readWholePhrasePrompt") : undefined,
        );
    } catch (error) {
      if (!ownsPlayback()) return;
      dismissPhonicsCard();
      setIsReadingWord(false);
      if (isInterruptedPlayback(error)) {
        offerInterruptedSample({ kind: "retry", candidateKey: key, cue });
        setLatestTranscript(null);
        return;
      }
      cancelRetryRecognition({ retainStream: false });
      setRetryFeedback(terminal ? "completed-retry" : "audio-unavailable");
      setLatestTranscript(t("tutor.audioUnavailable"));
    } finally {
      if (generation === retryAttemptIdRef.current && mountedRef.current)
        setIsReadingWord(false);
    }
  }

  async function beginRetryWord(
    position: number,
    permissionRequest?: Promise<void>,
  ): Promise<void> {
    if (!mountedRef.current) return;
    const candidate = retryCandidatesRef.current[position];
    if (!candidate) {
      setRetryFeedback("incorrect");
      setPageNavigationError(t("session.retryQueueInvalid"));
      return;
    }

    cancelRetryRecognition();
    setPreviewSnapshot(null);
    retryPositionRef.current = position;
    const generation = retryAttemptIdRef.current;
    const isCurrent = () =>
      isActiveRetryCandidate(candidate) &&
      generation === retryAttemptIdRef.current;
    retryUnclearStreakRef.current = 0;
    guidedContrastRef.current = false;
    contrastPendingRef.current = false;
    retryPhraseRef.current = null;
    setRetryPhrase(null);
    setRetryWordPosition(position);
    setRetryFeedback("waiting");
    setLatestTranscript("");
    setIsReadingWord(false);
    setPageNavigationError(null);

    // Retry candidates can belong to pages visited earlier in a multi-page
    // session. Re-open the candidate's verified page before highlighting it.
    const displayedPage = pageRef.current;
    if (
      !displayedPage ||
      displayedPage.page_id !== candidate.pageId ||
      displayedPage.page_revision_id !== candidate.pageRevisionId
    ) {
      setIsBusy(true);
      try {
        const progress = await services.readingService.navigateToPage(
          sessionId,
          candidate.pageId,
        );
        if (loadState.status !== "ready") return;
        const retryPage = await withCurrentAccess(
          activeParentAccountId,
          loadState.data.book.id,
          services.readingService.getCurrentPage(sessionId),
        );
        if (!isCurrent()) return;
        if (
          retryPage.page_id !== candidate.pageId ||
          retryPage.page_revision_id !== candidate.pageRevisionId
        ) {
          throw new Error(
            "The retry page revision no longer matches the session.",
          );
        }
        // The prompt below can start before React commits the page update.
        // Bind it to the verified revision now, never to the previous page.
        bindSpeechPage(retryPage.page_id, retryPage.page_revision_id);
        restoredRetryCueRef.current = {
          page: retryPage,
          candidate,
          generation,
          permissionRequest,
        };
        setPageProgress(progress);
        setCurrentWordId(candidate.wordId);
        setPage(retryPage);
        return;
      } catch {
        if (isCurrent()) {
          setRetryFeedback("incorrect");
          setPageNavigationError(
            t("session.reopenRetryPageFailed", { page: candidate.pageNumber }),
          );
          speechRecorder.cancel();
        }
        return;
      } finally {
        if (mountedRef.current) setIsBusy(false);
      }
    }

    if (!isCurrent()) return;
    setCurrentWordId(candidate.wordId);
    await playRetryInstructionAndListen(candidate, permissionRequest);
  }

  function skipRetryWord(bypassProcessingGuard = false): void {
    if (
      !retryModeRef.current ||
      (!bypassProcessingGuard && retryProcessingRef.current) ||
      pendingRetryEventRef.current
    ) {
      return;
    }

    const candidate = retryCandidatesRef.current[retryPositionRef.current];
    if (!candidate) return;
    if (retryResolvedKeysRef.current.has(retryCandidateKey(candidate))) {
      preventAssistantAudioResume();
      speechPlayer.stop();
      advanceRetryWord(candidate);
      return;
    }
    stopRetryRecognition();
    // A technical/manual skip is durable, but never a scored incorrect retry.
    retryProcessingRef.current = true;
    void persistRetryOutcome({
      candidate,
      status: "UNCERTAIN",
      transcript: "",
      attempt: nextRetryAttempt(candidate),
    });
  }

  function startRetrySession(candidates: RetryWordCandidate[]): boolean {
    if (document.hidden) return false;
    captureInterruptedRef.current = false;
    retryPausedRef.current = false;
    // Prefer the exact queue shown in the consent dialog. If an older render
    // supplied an empty array, rebuild from the durable word-id map rather
    // than silently completing the reading session.
    const activeCandidates =
      candidates.length > 0 ? candidates : buildRetryCandidates();

    if (activeCandidates.length === 0) {
      setRetryFeedback("incorrect");
      setLatestTranscript(t("session.retryQueueUnavailable"));
      setRetryPrompt(true);
      return false;
    }

    // Request microphone permission synchronously from the retry button's
    // gesture, before page navigation or any unrelated asynchronous work.
    const manual = needsManualRetry();
    const permissionRequest = manual ? undefined : prepareRetryMicrophone();
    setManualRetry(manual);
    // Only a spoken retry replaces the invitation with new audio. In manual
    // mode the dialog must stop its own playback, including a pending load.
    transitioningToRetryRef.current = !manual;
    setPreviewSnapshot(null);
    setCountdown(null);
    retryCandidatesRef.current = [...activeCandidates];
    setRetryCandidates(activeCandidates);
    retryModeRef.current = true;
    retryProcessingRef.current = false;
    pendingRetryEventRef.current = null;
    retryPositionRef.current = 0;
    setRetryWordPosition(0);
    setRetryFeedback("waiting");
    setRetryMode(true);
    void beginRetryWord(0, permissionRequest);
    return true;
  }

  async function completeReadingSession() {
    if (finishStartedRef.current) return;

    // Chưa được đóng phiên khi một kết quả luyện vẫn chờ lưu. Đóng sớm sẽ khiến máy chủ từ
    // chối lượt mới trong phiên này.
    if (pendingRetryEventRef.current) {
      retryModeRef.current = true;
      setRetryMode(true);
      setRetryFeedback("save-error");
      setLatestTranscript(t("session.retryPendingBeforeFinish"));
      return;
    }

    finishStartedRef.current = true;
    const previousUiState = uiStateRef.current;
    setUiState("finishing");
    setIsBusy(true);
    speechPlayer.stop();
    cancelRetryRecognition({ retainStream: false });

    try {
      const isOfflineFinish = shouldQueueReadingReport();
      let durationMs: number | null;
      if (isOfflineFinish) {
        const startedAt = sessionStartedAtRef.current;
        durationMs =
          startedAt !== null && Number.isFinite(startedAt)
            ? Math.min(86_400_000, Math.max(0, Date.now() - startedAt))
            : null;
      } else {
        // Sau khi máy chủ xác nhận kết thúc, làm mới lịch sử của đúng bé. Phần câu hỏi có
        // thể tiếp tục chuẩn bị sau khi phiên đã được lưu.
        const finished = await services.readingService.finish(sessionId);
        invalidateSessionHistoryCache(activeParentAccountId, finished.child_id);
        durationMs = finished.duration_ms;
        if (services.comprehensionService.prepareQuestions) {
          setPendingReadingReview(sessionId, true);
        }
        // WebSocket chỉ là thông báo phụ, không ảnh hưởng kết quả REST.
        void services.readingSocketAdapter
          .sendControl(sessionId, "finish")
          .catch((error: unknown) => {
            console.warn("Không gửi được tín hiệu kết thúc buổi đọc:", error);
          });
      }

      if (!mountedRef.current) return;

      const wordsList = transcriptsListRef.current
        .flatMap((transcript) => transcript.trim().split(/\s+/u))
        .filter(Boolean);
      const durationMinutes = getDurationMinutes(durationMs);

      const correctWordIds = Array.from(correctWordIdsRef.current).filter(
        (wordId) =>
          !mispronouncedWordIdsRef.current.has(wordId) &&
          !parentTurnWordIdsRef.current.has(wordId) &&
          !skippedWordIdsRef.current.has(wordId),
      );
      const correctWordsList = correctWordIds
        .map((wordId) => wordTextByIdRef.current.get(wordId))
        .filter((word): word is string => Boolean(word));

      const mispronouncedWordsList = Array.from(mispronouncedWordIdsRef.current)
        .map((wordId) => wordTextByIdRef.current.get(wordId))
        .filter((word): word is string => Boolean(word));
      const skippedWordsList = Array.from(skippedWordIdsRef.current)
        .map((wordId) => wordTextByIdRef.current.get(wordId))
        .filter((word): word is string => Boolean(word));

      const totalTracked = new Set([
        ...correctWordIds,
        ...mispronouncedWordIdsRef.current,
        ...skippedWordIdsRef.current,
      ]).size;

      const score =
        totalTracked > 0
          ? Math.round((correctWordsList.length / totalTracked) * 100)
          : null;

      // The tutor can finish from a callback created on the first page.
      // Use the last confirmed save even before React has rendered it.
      const finalProgress = pageProgressRef.current;
      const updatedSummary: ReadingCompletionSummaryUI = {
        correct_words: correctWordsList,
        duration_minutes: durationMinutes,
        mispronounced_words: mispronouncedWordsList,
        skipped_words: skippedWordsList,
        pages_explored: finalProgress?.persisted
          ? finalProgress.completed_pages
          : null,
        selected_range_pages: finalProgress?.persisted
          ? finalProgress.total_pages
          : null,
        practiced_words: wordsList.length,
        score,
        spoken_words: wordsList,
        transcripts: [...transcriptsListRef.current],
      };

      // Hiển thị ngay bản tóm tắt tại máy. Nếu máy chủ trả đủ bằng chứng, dùng các chỉ số
      // đã lưu để khớp với màn xem lại lịch sử.
      setSessionSummary(updatedSummary);
      if (!isOfflineFinish) {
        void services.readingService
          .getCompletionSummary(sessionId)
          .then((summary) => {
            if (!mountedRef.current) return;
            setSessionSummary({
              ...updatedSummary,
              pages_explored:
                summary.pages_explored ?? updatedSummary.pages_explored,
              selected_range_pages:
                summary.selected_range_pages ??
                updatedSummary.selected_range_pages,
              ...(summary.assessment
                ? {
                    assessment: summary.assessment,
                    correct_words: summary.correct_words,
                    mispronounced_words: summary.mispronounced_words,
                    skipped_words: summary.skipped_words,
                    score: summary.score,
                    practiced_words: summary.practiced_words,
                  }
                : {}),
            });
          })
          .catch(() => undefined);
      }
      // Xếp sự kiện kết thúc sau các trang và lượt đọc lại. Chỉ thông báo đang chờ đồng bộ
      // khi đã đưa được sự kiện vào hàng đợi.
      if (isOfflineFinish) {
        const scope = offlineReportScope();
        const pg = pageRef.current;
        if (!pg) throw new Error("Missing offline reading page");
        await enqueueOfflineSessionEvent({
          ...scope,
          pageId: pg.page_id,
          pageRevisionId: pg.page_revision_id,
          eventKind: "SESSION_FINISH",
          score: score ?? undefined,
          durationMs: durationMs ?? undefined,
        });
        setReportState("queued");
        if (typeof navigator !== "undefined" && navigator.onLine) {
          // Connectivity may have returned before the last event was queued.
          void drainOfflineSessionOutbox(scope).catch(() => undefined);
        }
      }
      setCanonicalState("FINISHED");
      setConfirmFinish(false);
      setRetryPrompt(false);
      retryModeRef.current = false;
      setRetryMode(false);
      speechRecorder.cancel();
      if (isOfflineFinish) {
        automationRuntimeRef.current?.dispatch({ type: "SESSION_END" });
      }
      setUiState(isOfflineFinish ? "complete" : "preparing-questions");
    } catch (error) {
      console.error("Lỗi khi kết thúc buổi đọc:", error);
      finishStartedRef.current = false;
      if (mountedRef.current) {
        setUiState(previousUiState);
        setComparisonError(t("session.saveSessionReportFailed"));
        setConfirmFinish(true);
      }
    } finally {
      if (mountedRef.current) {
        setIsBusy(false);
      }
    }
  }
  // Cố định danh sách kết quả theo trang cho toàn bộ lần gửi, kể cả khi cần thử lại vì chỉ
  // một số trang được lưu thành công.
  async function persistPageComparisonReports(): Promise<boolean> {
    const pageBuckets =
      frozenPageAssessmentsRef.current ??
      [...pageTranscriptsRef.current.values()]
        .filter((bucket) => bucket.segments.some((segment) => segment.trim()))
        .sort((left, right) => left.page_number - right.page_number)
        .map(
          (bucket) =>
            completedPageAssessmentsRef.current.get(
              `${bucket.page_id}:${bucket.page_revision_id}`,
            ) ?? capturePageAssessment(bucket),
        );
    frozenPageAssessmentsRef.current = pageBuckets;

    setComparisonResult(null);
    if (pageBuckets.length === 0) {
      setComparisonError(null);
      setReportState("no-speech");
      return true;
    }

    setComparisonError(null);
    let latestResult: ComparisonResult | null = null;
    let allSaved = true;
    // Unclear words belong to the assessment. Only a failed write blocks finishing.
    setReportState("saved");

    const queueOffline = shouldQueueReadingReport();
    // Gửi lần lượt theo thứ tự trang và bỏ qua trang đã xác nhận. Từ chưa nghe rõ vẫn có
    // thể lưu, lỗi ghi mới ngăn chốt phiên.
    for (const bucket of pageBuckets) {
      const pageKey = `${bucket.page_id}:${bucket.page_revision_id}`;
      const transcript = bucket.segments.join(" ").trim();
      // Preserve page order and retry only missing snapshots after a partial write.
      if (!transcript || savedInitialPagesRef.current.has(pageKey)) continue;
      try {
        if (queueOffline) {
          await enqueueOfflineSessionEvent({
            ...offlineReportScope(),
            pageId: bucket.page_id,
            pageRevisionId: bucket.page_revision_id,
            eventKind: "PAGE_READ",
            transcript,
            initialAssessment: bucket.initial_assessment,
          });
          queuedReportsRef.current = true;
        } else {
          latestResult = await compareTranscript(
            sessionId,
            transcript,
            bucket.words,
            {
              page_id: bucket.page_id,
              page_revision_id: bucket.page_revision_id,
              initial_assessment: bucket.initial_assessment,
            },
          );
        }
        savedInitialPagesRef.current.add(pageKey);
      } catch (error) {
        allSaved = false;
        console.error("Lỗi khi lưu kết quả trang đọc:", error);
      }
    }

    if (!mountedRef.current) return false;
    setComparisonResult(latestResult);
    if (!allSaved) {
      setComparisonError(t("session.saveSessionReportFailed"));
      setConfirmFinish(true);
    }
    return allSaved;
  }

  async function prepareInitialReading() {
    if (initialAssessmentPreparedRef.current) return;
    if (prepareFinishStartedRef.current) return;
    if (finishStartedRef.current) return;

    prepareFinishStartedRef.current = true;
    setCompanionBubble(null);
    // Cancel the initial reading countdown before finalizing; its expiry must
    // never restart the original microphone while retry mode owns capture.
    setCountdown(null);
    listeningGenerationRef.current += 1;
    setIsBusy(true);
    preventAssistantAudioResume();
    const drainingMic = Boolean(
      listeningStopRef.current ||
      isMicRecording ||
      isListeningActiveRef.current ||
      isUsingRecorderRef.current ||
      speechRecorder.isRecording,
    );
    if (drainingMic && speechPlayer.stopForListening)
      speechPlayer.stopForListening();
    else speechPlayer.stop();
    automationRuntimeRef.current?.dispatch({
      type: "PAUSE",
      by: "child",
      ...(drainingMic ? { micHandoff: true } : {}),
    });

    let isCompletingSession = false;

    try {
      // 1. Dừng microphone và chờ chuyển ghi âm thành văn bản.
      if (drainingMic) {
        try {
          await stopListeningAndTranscribe();
        } catch (error) {
          console.error("Lỗi khi dừng ghi âm:", error);
          speechRecorder.cancel();
        }

        if (mountedRef.current) {
          setIsMicRecording(false);
        }
      } else {
        speechRecorder.cancel();
        await stopBrowserRecognition();
      }

      if (!mountedRef.current) return;

      // 2. Hoàn tất alignment của lượt đọc đầu tiên.
      const engine = alignmentEngineRef.current;

      if (engine) {
        const currentSnapshot = engine.getSnapshot();
        if (
          currentSnapshot.spokenWords.length > 0 ||
          currentSnapshot.statusByWordId.size > 0
        ) {
          applyRealtimeSnapshot(engine, finishPassageAlignment(engine));
        }
      }
      // Persist a comparison for every page with an actual transcript.
      setIsSavingReports(true);
      try {
        // Lưu lần đọc đầu trước khi chọn từ cần đọc lại. Nếu còn trang lỗi, dừng tại đây để
        // có thể gửi lại đúng phần còn thiếu.
        if (!(await persistPageComparisonReports())) return;
      } finally {
        if (mountedRef.current) setIsSavingReports(false);
      }

      if (!mountedRef.current) return;

      // 6. Đánh dấu lượt đánh giá đầu tiên đã hoàn tất.
      initialAssessmentPreparedRef.current = true;

      // 7. Tạo danh sách từ cần đọc lại.
      const candidates = buildRetryCandidates();
      retryCandidatesRef.current = candidates;

      setRetryCandidates(candidates);
      setConfirmFinish(false);

      // 8. Nếu có từ sai hoặc bị bỏ qua, hỏi bé có muốn đọc lại không.
      if (candidates.length > 0) {
        setRetryPrompt(true);
        return;
      }

      // 9. Không có từ cần retry thì kết thúc session.
      isCompletingSession = true;
      await completeReadingSession();
    } catch (error) {
      console.error("Lỗi khi chuẩn bị kết thúc lượt đọc:", error);

      // Chỉ cho phép chuẩn bị lại nếu quá trình chuẩn bị thất bại.
      initialAssessmentPreparedRef.current = false;
    } finally {
      prepareFinishStartedRef.current = false;

      if (mountedRef.current) {
        // Không ghi đè trạng thái busy của completeReadingSession().
        if (!isCompletingSession) {
          setIsBusy(false);
        }
      }
    }
  }
  // Voice-first post-reading wrap-up: when the book finishes with wrong/difficult words,
  // speak the warm question in the locked voice & listen for the child's "Có" / "Không" reply.
  useEffect(() => {
    if (!retryPrompt || retryCandidatesRef.current.length === 0) return;
    if (document.hidden || captureInterruptedRef.current) return;
    if (!automationRef.current.assist) return;
    const hasRealAudioApi =
      typeof window !== "undefined" &&
      (typeof window.AudioContext === "function" ||
        typeof (window as unknown as { webkitAudioContext?: unknown })
          .webkitAudioContext === "function");
    const hasInjectedRec =
      typeof window !== "undefined" &&
      isInjectedTestSpeechRecognition(
        (window as unknown as WindowWithSpeech).SpeechRecognition ||
          (window as unknown as WindowWithSpeech).webkitSpeechRecognition,
      );
    // In real browsers / Android WebView (AudioContext exists), always run the voice
    // wrap-up even after speechRecorder.stop() ended the reading track. In headless
    // JSDOM tests without AudioContext, skip unless a test explicitly stubs AudioContext.
    if (!hasRealAudioApi) return;
    let cancelled = false;
    let activeRec: BrowserSpeechRecognition | null = null;
    let restartTimer: number | null = null;
    let noSpeechRetries = 0;
    let shouldRestartAfterNoSpeech = false;
    const promptText = promptSelectorRef.current.next(
      "postReadingWrongWordsAsk",
    );

    const stopRec = () => {
      if (restartTimer !== null && typeof window !== "undefined") {
        window.clearTimeout(restartTimer);
        restartTimer = null;
      }
      shouldRestartAfterNoSpeech = false;
      if (!activeRec) return;
      const target = activeRec;
      activeRec = null;
      try {
        target.onresult = null;
        target.onerror = null;
        target.onend = null;
        target.abort?.();
        target.stop();
      } catch {
        // Ignore cleanup errors
      }
    };

    let voiceTurn = 0;
    let replayReady = false;
    const runVoiceWrapUp = async (listenAfter: boolean) => {
      if (
        cancelled ||
        !mountedRef.current ||
        document.hidden ||
        captureInterruptedRef.current ||
        (!listenAfter && !replayReady)
      )
        return;
      replayReady = false;
      const turn = ++voiceTurn;
      const current = () =>
        !cancelled &&
        turn === voiceTurn &&
        mountedRef.current &&
        !document.hidden &&
        !captureInterruptedRef.current;
      const offerReplay = (state: "interrupted" | "stopped") => {
        replayReady = true;
        setQuestionAudio({ state, action: () => void runVoiceWrapUp(false) });
      };
      setQuestionAudio({
        state: "speaking",
        action: () => {
          if (!current()) return;
          voiceTurn++;
          speechPlayer.stop();
          offerReplay("stopped");
        },
      });
      try {
        await speakGuarded(promptText, {
          coaching: true,
          preserveBookText: true,
        });
      } catch (error) {
        if (current()) {
          if (isInterruptedPlayback(error)) offerReplay("interrupted");
          else setQuestionAudio(null);
        }
        return;
      }
      if (!current()) return;
      setQuestionAudio(null);
      if (!listenAfter) return;
      // Acoustic settle delay after speaker stops so room echo never trips "Có"/"Không"
      await new Promise<void>((resolve) =>
        window.setTimeout(
          resolve,
          hasInjectedRec ? 0 : SHORT_WORD_CAPTURE_CONFIG.acousticSettleMs,
        ),
      );
      if (cancelled || !mountedRef.current) {
        return;
      }
      try {
        const win = window as unknown as WindowWithSpeech & {
          AudioContext?: typeof AudioContext;
          webkitAudioContext?: typeof AudioContext;
        };
        const SpeechRec = resolveLocalFirstSpeechRecognitionConstructor(
          win,
          speechService,
          () => ({
            sessionId,
            pageId: pageRef.current?.page_id ?? null,
            keyterms: ["có", "không", "đọc lại", "bỏ qua", "thôi", "muốn"],
          }),
          () => {
            const track = speechRecorder.getStream?.()?.getAudioTracks()?.[0];
            return track && track.readyState === "live" ? track : undefined;
          },
        ) as (new () => BrowserSpeechRecognition) | undefined;
        if (!SpeechRec || cancelled) return;
        const rec = new SpeechRec();
        activeRec = rec;
        // Keep listening across ignored echo / hesitation segments until a clear "yes" or "no"
        // is received (stopRec() terminates immediately once decided or on unmount/background).
        rec.continuous = true;
        rec.interimResults = false;
        rec.lang = "vi-VN";
        rec.maxAlternatives = 1;
        rec.onresult = (event: BrowserSpeechEvent) => {
          if (cancelled || !mountedRef.current) return;
          noSpeechRetries = 0;
          for (let i = event.resultIndex; i < event.results.length; i += 1) {
            const item = event.results[i];
            if (!item?.isFinal) continue;
            const spoken = item[0]?.transcript ?? "";
            const meta = extractSegmentResultMeta(item);
            if (
              !echoGuard.evaluate({
                text: spoken,
                receivedAt: performance.now(),
                onsetAt: meta?.onsetAt ?? null,
                audioEndedAt: meta?.audioEndedAt ?? null,
              }).accept
            ) {
              continue;
            }
            const intent = classifyYesNoVoiceIntent(spoken);
            if (intent === "yes") {
              stopRec();
              if (startRetrySession(retryCandidatesRef.current)) {
                setRetryPrompt(false);
              }
              return;
            }
            if (intent === "no") {
              stopRec();
              retryModeRef.current = false;
              setRetryPrompt(false);
              void completeReadingSession();
              return;
            }
          }
        };
        rec.onerror = (event: BrowserSpeechErrorEvent) => {
          if (cancelled || !mountedRef.current || activeRec !== rec) return;
          if (event.error === "aborted") return;
          if (event.error === "no-speech" && noSpeechRetries < 2) {
            noSpeechRetries += 1;
            shouldRestartAfterNoSpeech = true;
            return;
          }
          stopRec();
        };
        rec.onend = () => {
          if (
            cancelled ||
            !mountedRef.current ||
            activeRec !== rec ||
            !shouldRestartAfterNoSpeech
          ) {
            return;
          }
          shouldRestartAfterNoSpeech = false;
          if (restartTimer !== null && typeof window !== "undefined") {
            window.clearTimeout(restartTimer);
          }
          restartTimer = window.setTimeout(() => {
            restartTimer = null;
            if (cancelled || !mountedRef.current || activeRec !== rec) return;
            try {
              rec.start();
            } catch {
              stopRec();
            }
          }, 200);
        };
        rec.start();
      } catch {
        // Keep manual buttons usable if mic cannot open
      }
    };

    const cancelPromptVoice = () => {
      cancelled = true;
      voiceTurn++;
      replayReady = false;
      if (mountedRef.current) setQuestionAudio(null);
      stopRec();
    };
    cancelRetryPromptVoiceRef.current = cancelPromptVoice;
    void runVoiceWrapUp(true);
    return () => {
      cancelRetryPromptVoiceRef.current = null;
      cancelPromptVoice();
      if (transitioningToRetryRef.current) {
        transitioningToRetryRef.current = false;
      } else {
        speechPlayer.stop();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retryPrompt]);

  async function finishReading() {
    if (finishStartedRef.current) return;

    // Nếu đang ở chế độ đọc lại:
    // Dừng nhận diện và kết thúc session ngay.
    if (retryModeRef.current || retryMode) {
      cancelRetryRecognition();
      speechRecorder.cancel();

      await completeReadingSession();
      return;
    }

    // Nếu lượt đọc đầu tiên đã được đánh giá,
    // không chạy alignment và compare lần nữa.
    if (initialAssessmentPreparedRef.current) {
      if (retryCandidatesRef.current.length === 0) {
        setConfirmFinish(false);
        await completeReadingSession();
        return;
      }
      setConfirmFinish(false);
      setRetryPrompt(true);
      return;
    }

    await prepareInitialReading();
  }
  if (loadState.status === "error" || loadState.status === "not-found") {
    const notFound = loadState.status === "not-found";
    const title = notFound
      ? t("session.notFoundTitle")
      : t("session.openFailedTitle");

    return (
      <section className="mx-auto flex min-h-dvh w-full max-w-[720px] flex-col justify-center gap-4 p-4">
        <h1 className="text-heading font-extrabold text-ink">{title}</h1>
        <StatusMessage tone="error">
          {notFound
            ? t("session.notFoundDescription")
            : t("session.openFailedDescription")}
        </StatusMessage>
        {!notFound ? (
          <Button
            onClick={() => {
              setLoadState({ status: "loading" });
              setLoadKey((key) => key + 1);
            }}
            variant="secondary"
          >
            <RefreshCw aria-hidden="true" className="size-5" />
            {t("session.retry")}
          </Button>
        ) : null}
        <ButtonLink href="/books" variant="quiet">
          <ArrowLeft aria-hidden="true" className="viread-rtl-flip size-5" />
          {t("session.backToLibrary")}
        </ButtonLink>
      </section>
    );
  }

  if (loadState.status === "loading" || !page) {
    return (
      <section
        aria-busy="true"
        aria-label={t("session.loadingAria")}
        className="mx-auto flex min-h-dvh w-full max-w-[1440px] flex-col gap-4 p-4"
      >
        <ReadingWaitStatus
          label={t("session.loadingText")}
          testId="reading-session-loading-progress"
        />
        <Skeleton className="h-12 w-full rounded-control" />
        <Skeleton className="min-h-[680px] w-full rounded-card" />
        <Skeleton className="h-20 w-full rounded-card" />
      </section>
    );
  }

  const { book, child, completion } = loadState.data;
  const detailHref = `/books/${encodeURIComponent(book.id)}`;
  const booksHref = "/books";
  const safety = services.readingSocketAdapter.getSafetySnapshot(uiState);
  const currentWord =
    page.words.find((word) => word.word_id === currentWordId)?.text ?? "đang";

  if (uiState === "ready") {
    return (
      <ReadingReady
        book={book}
        child={child}
        isStarting={isBusy}
        onStart={() => void startReading()}
      />
    );
  }

  if (
    uiState === "finishing" ||
    uiState === "preparing-questions" ||
    uiState === "question-empty" ||
    uiState === "question-error" ||
    uiState === "question"
  ) {
    const transition = (
      <ReadingReviewTransition
        stage={uiState === "question" ? "opening" : uiState}
        bookTitle={book.title}
        correctedCount={retryConfirmedWordIds.size}
        hasPractice={
          hasAssistedRetry ||
          retryConfirmedWordIds.size > 0 ||
          unresolvedRetryWordIds.size > 0
        }
        savingOnly={
          uiState === "finishing" &&
          (isOfflinePackMode ||
            !services.comprehensionService?.prepareQuestions ||
            (typeof navigator !== "undefined" && !navigator.onLine))
        }
        onRetry={() => setUiState("preparing-questions")}
        onSkip={completeReview}
      />
    );

    if (uiState !== "question") return transition;
    // Keep the same scene through the lazy import and first /next request.
    return (
      <ReadingDynamicFallbackContext.Provider
        value={dynamicFallbackContextValue}
      >
        <ReadingSubpanelErrorBoundary
          key="question"
          fallback={(_, reset) => (
            <ReadingSubpanelFallback onResetBoundary={reset} panel="question" />
          )}
        >
          <ComprehensionQuestion
            child={child}
            initialLoading={transition}
            onComplete={completeReview}
            onQuestionReady={warmReportModule}
            sessionId={sessionId}
          />
        </ReadingSubpanelErrorBoundary>
      </ReadingDynamicFallbackContext.Provider>
    );
  }

  if (uiState === "complete") {
    if (reportState === "queued") {
      return (
        <QueuedReadingCompletion
          bookTitle={book.title}
          booksHref={booksHref}
          childId={child.id}
          parentId={
            offlineSessionCtxRef.current?.parentAccountId ??
            activeParentAccountId
          }
        />
      );
    }
    return (
      <ReadingDynamicFallbackContext.Provider
        value={dynamicFallbackContextValue}
      >
        <ReadingSubpanelErrorBoundary
          key="complete"
          fallback={(_, reset) => (
            <ReadingSubpanelFallback onResetBoundary={reset} panel="complete" />
          )}
        >
          <SessionComplete
            booksHref={booksHref}
            bookId={book.id}
            startPageId={pageProgress?.start_page_id}
            endPageId={pageProgress?.end_page_id}
            lastPageId={page.page_id}
            child={child}
            sessionId={sessionId}
            summary={sessionSummary ?? completion}
            referenceText={page.text || page.words.map((w) => w.text).join(" ")}
            reportState={reportState}
          />
        </ReadingSubpanelErrorBoundary>
      </ReadingDynamicFallbackContext.Provider>
    );
  }

  const controlsDisabled =
    (uiState !== "reading" && uiState !== "tts-error") ||
    (isBusy && !speechPlayer.isPlaying) ||
    (retryMode && pageNavigationError !== null) ||
    (retryMode &&
      [
        "preparing-microphone",
        "playing-instruction",
        "playing-sample",
      ].includes(retryFeedback));
  const currentWordText = retryMode
    ? (retryCandidates[retryWordPosition]?.text ?? null)
    : (page.words.find((w) => w.word_id === displayWordId)?.text ?? null);
  const pageHasVerifiedIllustration =
    page.illustration_text_free === true &&
    Boolean(reviewedArtworkPath(book.id, page.illustration_url, page));
  const activeMobileReadingMode: ReadingViewMode =
    (readingMode === "FOCUS" && !page.words.length ? "TEXT" : readingMode) ??
    (pageHasVerifiedIllustration
      ? "ILLUSTRATED"
      : page.image_url
        ? "ORIGINAL"
        : "TEXT");
  const isMobileSheetOpen =
    isMobile && pageOptionsOpen && !isExclusiveModalOpen;
  const isNonBlockingTtsError =
    isMobile &&
    uiState === "tts-error" &&
    !tutorOpen &&
    pickerIndex === null &&
    !retryPrompt &&
    !confirmFinish;

  const singlePage = pageProgress?.total_pages === 1;
  // A consent belongs to this reader, this session and this foreground view.
  // Never start a second camera if the separate presence feature is active.
  const comfortControl =
    activeParentAccountId &&
    child.parent_id === activeParentAccountId &&
    !isExclusiveModalOpen &&
    !retryMode ? (
      <ReadingComfort
        key={sessionId}
        scope={{ ownerId: activeParentAccountId, childId: child.id }}
        outlet={comfortOutlet}
        cameraBusy={Boolean(presence?.optedIn)}
        cameraChecking={presence?.checking}
        humEnabled={humEnabled}
        onHumChange={changeHum}
        canEnlarge={
          Boolean(page.words.length) &&
          (readingMode !== "FOCUS" || focusSize < 2)
        }
        enlarge={() => {
          setFocusSize(2);
          setReadingMode("FOCUS");
          return () => {
            setFocusSize(focusSize);
            setReadingMode(readingMode);
          };
        }}
      />
    ) : null;
  const mobileTopBar = (
    <div className="flex w-full min-w-0 flex-wrap items-center gap-0.5">
      <Link
        aria-label={t("layout.exitAria")}
        className="inline-flex size-11 shrink-0 items-center justify-center rounded-control text-ink focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-primary hover:bg-sky"
        href={detailHref}
        onClick={(event) => {
          event.preventDefault();
          setConfirmFinish(true);
        }}
      >
        <ArrowLeft
          aria-hidden="true"
          className="viread-rtl-flip size-5 shrink-0"
        />
      </Link>
      {pageProgress && !singlePage ? (
        <div className="flex min-w-0 flex-wrap items-center gap-0.5">
          <Button
            aria-label={t("session.previousPage")}
            className="shrink-0"
            disabled={
              (isBusy && !speechPlayer.isPlaying) ||
              (uiState !== "reading" && uiState !== "tts-error") ||
              pageProgress.current_index <= 0
            }
            onClick={() =>
              void navigateWithinRange(pageProgress.current_index - 1)
            }
            size="icon"
            variant="secondary"
          >
            <ChevronLeft
              aria-hidden="true"
              className="viread-rtl-flip size-4 shrink-0"
            />
          </Button>
          <button
            type="button"
            data-reading-page-pill="true"
            aria-label={`${t("session.pageProgress", {
              current: formatNumber(pageProgress.current_index + 1),
              total: formatNumber(pageProgress.total_pages),
            })} (${t("controls.choosePageAria")})`}
            disabled={
              isBusy ||
              retryMode ||
              (uiState !== "reading" &&
                uiState !== "paused" &&
                uiState !== "tts-error")
            }
            onClick={() => void openPagePicker()}
            className="inline-flex min-h-11 min-w-11 max-w-full shrink-0 items-center justify-center rounded-full border border-border bg-sky/50 px-2 text-[11px] font-bold text-ink transition hover:bg-sky focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:opacity-50"
          >
            {t("session.pageProgress", {
              current: formatNumber(pageProgress.current_index + 1),
              total: formatNumber(pageProgress.total_pages),
            })}
          </button>
          <Button
            aria-label={t("session.nextPage")}
            className="shrink-0"
            disabled={
              (isBusy && !speechPlayer.isPlaying) ||
              (uiState !== "reading" && uiState !== "tts-error") ||
              pageProgress.current_index >= pageProgress.total_pages - 1
            }
            onClick={() =>
              void navigateWithinRange(pageProgress.current_index + 1)
            }
            size="icon"
            variant="secondary"
          >
            <ChevronRight
              aria-hidden="true"
              className="viread-rtl-flip size-4 shrink-0"
            />
          </Button>
        </div>
      ) : (
        <div className="min-w-0 flex-1 px-1">
          <p className="truncate text-xs font-bold text-primary">
            {child.alias} · {tc("switcher.gradeLabel", { grade: child.grade })}
          </p>
        </div>
      )}
      <div className="ms-auto flex shrink-0 flex-wrap items-center gap-0.5">
        {comfortControl}
        {currentWordText || page.words.length > 0 ? (
          <button
            type="button"
            aria-label={t("layout.phonicsAria")}
            title={t("layout.phonicsAria")}
            onClick={handleSpellCurrentWord}
            onPointerEnter={handlePrefetchSpellCurrentWord}
            onFocus={handlePrefetchSpellCurrentWord}
            disabled={controlsDisabled}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-control border border-primary/30 bg-sky/60 text-primary hover:bg-sky disabled:opacity-55"
          >
            <Volume2 aria-hidden="true" className="size-4.5 shrink-0" />
          </button>
        ) : null}
        <button
          type="button"
          aria-label={t("layout.tutorAria")}
          title={t("layout.tutorAria")}
          onClick={() => void requestTutor()}
          disabled={controlsDisabled || retryMode}
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-control text-ink hover:bg-sky disabled:opacity-55"
        >
          <CircleHelp aria-hidden="true" className="size-5 shrink-0" />
        </button>
        <button
          type="button"
          aria-label={t("session.pageOptionsAria")}
          aria-expanded={isMobileSheetOpen}
          title={t("session.pageOptionsAria")}
          onClick={() => setPageOptionsOpen((open) => !open)}
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-control border border-border bg-white text-ink hover:bg-sky focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
        >
          <SlidersHorizontal aria-hidden="true" className="size-4.5 shrink-0" />
        </button>
      </div>
    </div>
  );

  const readingFeedbackBanner =
    isNonBlockingTtsError ||
    uiState === "page-turn" ||
    (isMobile && pageNavigationError && pickerIndex === null) ? (
      <div className="space-y-1.5">
        {uiState === "page-turn" ? (
          <StatusBanner>{t("session.navigatingAndAligning")}</StatusBanner>
        ) : null}
        {isMobile && pageNavigationError && pickerIndex === null ? (
          <div
            data-topbar-notice-overlay="true"
            className="flex flex-wrap items-center gap-2 rounded-control border border-border bg-white px-3 py-2"
          >
            <StatusMessage tone="info">{pageNavigationError}</StatusMessage>
            {pageProgress?.persisted &&
            pageProgress.pages[pageProgress.current_index]?.status !==
              "COMPLETED" ? (
              <Button
                disabled={isBusy}
                fullWidth={false}
                onClick={() => void confirmCurrentPageCompleted()}
                size="touch"
                variant="quiet"
              >
                {t("session.markPageDone")}
              </Button>
            ) : null}
            {retryMode ? (
              <Button
                disabled={isBusy}
                fullWidth={false}
                onClick={() => void beginRetryWord(retryPositionRef.current)}
                size="touch"
                variant="secondary"
              >
                {t("session.retryOpenPage")}
              </Button>
            ) : null}
          </div>
        ) : null}
        {isNonBlockingTtsError ? (
          <DynamicPanelErrorBoundary
            closeLabel={tCommon("actions.close")}
            description={t("session.openFailedDescription")}
            onClose={closeTutor}
            resetKey={`inline-tts:${uiState}:${tutorAction?.action_id ?? ""}`}
            retryLabel={tCommon("actions.retry")}
            title={tCommon("states.unavailable")}
            variant="floating"
          >
            <TutorMessage
              action={tutorAction}
              interrupted={Boolean(interruptedSample)}
              isPlaying={speechPlayer.isPlaying}
              isRetrying={isBusy}
              nonBlocking
              onClose={closeTutor}
              onRetry={() => void retryTutor()}
              ttsFailed
              word={currentWord}
            />
          </DynamicPanelErrorBoundary>
        ) : null}
      </div>
    ) : undefined;

  const prosodyCueSourceText = (
    page.text || page.words.map((w) => w.text).join(" ")
  ).trim();
  const showProsodyCuesBar = prosodyCueSourceText.length > 0 && !retryMode;
  const showCoReadingTrigger =
    !isOfflinePackMode && prosodyCueSourceText.length > 0 && !retryMode;
  const canUseDuetMode = !retryMode && duetTurns.length >= 2;
  const lucBatGuide = analyzeLucBatPage(page);
  const canUseLucBatGuide = !retryMode && lucBatGuide.isLucBat;
  const hasUtilityTools = Boolean(
    showProsodyCuesBar || showCoReadingTrigger || canUseDuetMode,
  );
  const rangeLabel =
    pageProgress && !singlePage
      ? t("preparation.rangeSummary", {
          start: formatNumber(pageProgress.start_page_number),
          end: formatNumber(pageProgress.end_page_number),
        })
      : null;
  const pagesRead = pageProgress
    ? t("session.rangeCompletedSummary", {
        completed: formatNumber(pageProgress.completed_pages),
        total: formatNumber(pageProgress.total_pages),
      })
    : undefined;
  const pageDetails =
    pageOptionsOpen && pageProgress ? (
      <div className="space-y-1.5 border-b border-border/70 pb-2 text-sm">
        {rangeLabel ? (
          <p className="font-semibold text-ink">{rangeLabel}</p>
        ) : null}
        <p data-reading-page-summary="true" className="text-muted">
          {t("session.pageProgressDetail", {
            page: formatNumber(pageProgress.current_page_number),
            index: formatNumber(pageProgress.current_index + 1),
            total: formatNumber(pageProgress.total_pages),
            completed: formatNumber(pageProgress.completed_pages),
          })}
        </p>
        {!singlePage &&
        pageProgress.current_index === pageProgress.total_pages - 1 ? (
          <p
            data-reading-end-hint="true"
            className="font-semibold text-primary"
          >
            {t("session.lastPageHint")}
          </p>
        ) : null}
      </div>
    ) : null;

  const assistantAction = (
    <button
      type="button"
      aria-label={tCommon("assistant.openAria")}
      className="inline-flex min-h-11 items-center gap-2 rounded-control border border-border bg-white px-3 text-sm font-bold text-primary hover:bg-sky focus-visible:outline-3 focus-visible:outline-primary"
      onClick={() => {
        setPageOptionsOpen(false);
        openViReadAssistant();
      }}
    >
      <Bot aria-hidden="true" className="size-4 shrink-0" />
      {tCommon("assistant.launcherLabel")}
    </button>
  );
  const readingTopBar = (
    <div className="relative flex flex-col gap-1 border-b border-border/70 pb-1">
      {isOfflinePackMode ? (
        <div
          data-testid="reading-offline-pack-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-amber-200 bg-amber-50/90 px-3 py-1 text-xs text-amber-950"
        >
          <span className="font-bold">
            Gói đọc ngoại tuyến ({child.alias}) — lượt đọc sẽ tự đồng bộ khi có
            mạng.
          </span>
          <OfflineOutboxStatusPill
            parentAccountId={
              offlineSessionCtxRef.current?.parentAccountId ??
              activeParentAccountId
            }
            childProfileId={
              offlineSessionCtxRef.current?.childProfileId ??
              activeChildProfileId
            }
          />
        </div>
      ) : null}

      {pageProgress || hasUtilityTools ? (
        <div className="flex flex-wrap items-center gap-1 sm:gap-2">
          {pageProgress ? (
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {!singlePage ? (
                <>
                  <Button
                    aria-label={t("session.previousPage")}
                    className="min-h-11! w-auto! min-w-11 gap-1.5! px-2.5! py-1! text-sm!"
                    disabled={
                      (isBusy && !speechPlayer.isPlaying) ||
                      (uiState !== "reading" && uiState !== "tts-error") ||
                      pageProgress.current_index <= 0
                    }
                    onClick={() =>
                      void navigateWithinRange(pageProgress.current_index - 1)
                    }
                    variant="secondary"
                  >
                    <ChevronLeft
                      aria-hidden="true"
                      className="viread-rtl-flip size-4 shrink-0"
                    />
                    <span className="hidden xl:inline">
                      {t("session.previousPage")}
                    </span>
                    <span className="xl:hidden">
                      {t("session.prevPageShort")}
                    </span>
                  </Button>
                  <Button
                    aria-label={t("session.nextPage")}
                    className="min-h-11! w-auto! min-w-11 gap-1.5! px-2.5! py-1! text-sm!"
                    disabled={
                      (isBusy && !speechPlayer.isPlaying) ||
                      (uiState !== "reading" && uiState !== "tts-error") ||
                      pageProgress.current_index >= pageProgress.total_pages - 1
                    }
                    onClick={() =>
                      void navigateWithinRange(pageProgress.current_index + 1)
                    }
                    variant="secondary"
                  >
                    <span className="hidden xl:inline">
                      {t("session.nextPage")}
                    </span>
                    <span className="xl:hidden">
                      {t("session.nextPageShort")}
                    </span>
                    <ChevronRight
                      aria-hidden="true"
                      className="viread-rtl-flip size-4 shrink-0"
                    />
                  </Button>
                </>
              ) : null}
              {pageProgress.persisted &&
              pageProgress.pages[pageProgress.current_index]?.status !==
                "COMPLETED" ? (
                <Button
                  aria-label={t("session.markPageDoneAria")}
                  className="min-h-11! w-auto! min-w-11 px-2.5! py-1! text-sm!"
                  disabled={isBusy || uiState !== "reading"}
                  onClick={() => void confirmCurrentPageCompleted()}
                  variant="quiet"
                >
                  {t("session.markPageDoneShort")}
                </Button>
              ) : null}
            </div>
          ) : null}

          {rangeLabel ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <span
                data-reading-range-label="true"
                className="hidden font-semibold text-ink lg:inline"
              >
                {rangeLabel}
              </span>
              <span
                data-reading-count="true"
                className="tabular-nums text-muted"
                aria-live="polite"
              >
                {pagesRead}
              </span>
            </div>
          ) : null}

          <div className="ms-auto flex min-w-0 items-center justify-end gap-2">
            {readingMode !== "FOCUS" ? (
              <VoiceEngineBadge
                className="justify-end max-lg:flex-col max-lg:gap-0.5!"
                compact
              />
            ) : null}
            <div
              ref={pageOptionsRef}
              data-reading-utility-chips="true"
              className="relative shrink-0"
            >
              <button
                ref={pageOptionsButtonRef}
                type="button"
                aria-label={t("session.pageOptionsAria")}
                aria-expanded={pageOptionsOpen}
                aria-controls="reading-page-options"
                data-testid="reading-tools-toggle"
                onClick={() => setPageOptionsOpen((open) => !open)}
                className={cn(
                  "inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-control border px-2.5 text-xs font-semibold transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary sm:px-3",
                  pageOptionsOpen || duetModeEnabled
                    ? "border-primary/40 bg-sky/70 text-primary"
                    : "border-border bg-white text-ink hover:bg-sky/50",
                )}
              >
                <SlidersHorizontal
                  aria-hidden="true"
                  className="size-3.5 shrink-0"
                />
                <span>{t("session.pageOptions")}</span>
                {duetModeEnabled ? (
                  <span
                    aria-hidden="true"
                    className="size-2 rounded-full bg-primary"
                  />
                ) : null}
                <ChevronDown
                  aria-hidden="true"
                  className={cn(
                    "size-3.5 transition-transform",
                    pageOptionsOpen && "rotate-180",
                  )}
                />
              </button>

              {pageOptionsOpen ? (
                <div
                  id="reading-page-options"
                  data-testid="reading-tools-popover"
                  className="absolute end-0 top-full z-30 mt-1.5 max-h-[min(62dvh,28rem)] w-[min(92vw,360px)] space-y-2.5 overflow-y-auto overscroll-contain rounded-2xl border border-border bg-white/98 p-3 shadow-lg"
                >
                  {pageDetails}

                  {showProsodyCuesBar ? (
                    <ProsodyBreathingCuesBar
                      fetchRemoteOnExpand={!isOfflinePackMode}
                      text={prosodyCueSourceText}
                    />
                  ) : null}

                  {showCoReadingTrigger || canUseDuetMode ? (
                    <div className="flex flex-wrap items-center gap-2">
                      {showCoReadingTrigger ? (
                        <button
                          type="button"
                          data-testid="reading-open-co-reading-btn"
                          onClick={() => {
                            setPageOptionsOpen(false);
                            stopAssistantAudio();
                            setCoReadingOpen(true);
                          }}
                          className="inline-flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border border-sky-200 bg-sky-50/85 px-3 py-1.5 text-xs font-bold text-sky-900 transition-colors hover:bg-sky-100 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
                        >
                          <Users
                            aria-hidden="true"
                            className="size-3.5 shrink-0 text-sky-700"
                          />
                          <span>{coReadingCopy.panelTitle}</span>
                        </button>
                      ) : null}
                      {canUseDuetMode ? (
                        <button
                          aria-pressed={duetModeEnabled}
                          className={cn(
                            "inline-flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-extrabold transition-colors focus-visible:outline-3 focus-visible:outline-primary",
                            duetModeEnabled
                              ? "border-primary bg-primary text-white shadow-2xs"
                              : "border-border bg-white text-ink hover:bg-sky",
                          )}
                          data-testid="duet-mode-toggle"
                          onClick={() => {
                            setDuetModeEnabled((prev) => !prev);
                            setPageOptionsOpen(false);
                          }}
                          type="button"
                        >
                          <Users
                            aria-hidden="true"
                            className="size-3.5 shrink-0"
                          />
                          {duetModeEnabled
                            ? t("duet.toggleActive")
                            : t("duet.toggleLabel")}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  {assistantAction}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <VoiceEngineBadge className="ms-auto shrink-0" compact />
          {assistantAction}
        </div>
      )}
      {canUseLucBatGuide ? (
        <div className="flex flex-col gap-1.5 pt-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <button
              aria-pressed={lucBatModeEnabled}
              className={`inline-flex min-h-9 items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-extrabold transition-colors focus-visible:outline-3 focus-visible:outline-primary ${
                lucBatModeEnabled
                  ? "border-amber-600 bg-amber-500 text-white shadow-2xs"
                  : "border-border bg-white text-ink hover:bg-sky"
              }`}
              data-testid="luc-bat-mode-toggle"
              onClick={() => setLucBatModeEnabled((prev) => !prev)}
              type="button"
            >
              {lucBatModeEnabled
                ? t("lucBat.toggleActive")
                : t("lucBat.toggleLabel")}
            </button>
            <span className="text-xs font-semibold text-muted">
              {t("lucBat.coupletBadge", {
                count: formatNumber(lucBatGuide.couplets.length),
              })}
            </span>
          </div>
          {lucBatModeEnabled && lucBatGuide.couplets[0] ? (
            <div
              className="rounded-card border border-amber-300 bg-amber-50/85 px-3.5 py-2 text-xs text-ink"
              data-testid="luc-bat-cadence-banner"
            >
              <p className="font-extrabold text-amber-950">
                {t("lucBat.beatGuide")}
              </p>
              <p
                className="viread-learning-content mt-0.5 font-semibold text-amber-900"
                dir="ltr"
                lang="vi"
              >
                {t("lucBat.rhymePairLabel", {
                  sixthLuc: lucBatGuide.couplets[0].lucSixthWord,
                  sixthBat: lucBatGuide.couplets[0].batSixthWord,
                })}
              </p>
            </div>
          ) : null}
        </div>
      ) : null}

      {canUseDuetMode && duetModeEnabled && activeDuetTurn ? (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-1.5 ${
            activeDuetTurn.role === "PARENT"
              ? "border-amber-300 bg-amber-50/90"
              : "border-emerald-300 bg-emerald-50/90"
          }`}
          data-duet-role={activeDuetTurn.role}
          data-testid="duet-turn-banner"
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`rounded-full px-2 py-0.5 text-[11px] font-extrabold ${
                  activeDuetTurn.role === "PARENT"
                    ? "bg-amber-200/80 text-amber-950"
                    : "bg-emerald-200/80 text-emerald-950"
                }`}
              >
                {activeDuetTurn.role === "PARENT"
                  ? t("duet.parentTurnBadge")
                  : t("duet.childTurnBadge")}
              </span>
              <span className="text-xs font-semibold text-muted">
                {t("duet.turnCounter", {
                  current: formatNumber(activeDuetTurn.turnIndex + 1),
                  total: formatNumber(duetTurns.length),
                })}
              </span>
              <p
                className="viread-learning-content min-w-0 flex-1 truncate text-xs font-bold text-ink sm:text-sm"
                dir="ltr"
                lang="vi"
              >
                {activeDuetTurn.text}
              </p>
            </div>
          </div>
          {activeDuetTurn.role === "PARENT" ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                className="w-auto"
                fullWidth={false}
                onClick={() => {
                  speechPlayer.stop();
                  void speechPlayer
                    .play(activeDuetTurn.text, {
                      utteranceKind: "page_sample",
                    })
                    .catch(() => undefined);
                }}
                size="compact"
                type="button"
                variant="secondary"
              >
                <Volume2 aria-hidden="true" className="size-3.5" />
                {t("duet.listenParentSample")}
              </Button>
              <Button
                className="w-auto"
                data-testid="duet-complete-parent-turn"
                fullWidth={false}
                onClick={handleCompleteParentDuetTurn}
                size="compact"
                type="button"
              >
                {t("duet.completeParentTurn")}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {pageNavigationError && pickerIndex === null ? (
        <div
          data-topbar-notice-overlay="true"
          className="mt-1 flex flex-wrap items-center gap-2 rounded-control bg-white/95"
        >
          <StatusMessage tone="info">{pageNavigationError}</StatusMessage>
          {retryMode ? (
            <Button
              className="h-10! w-auto! px-3! py-1! text-sm!"
              disabled={isBusy}
              onClick={() => void beginRetryWord(retryPositionRef.current)}
              variant="secondary"
            >
              {t("session.retryOpenPage")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {isReadingAiWait ? (
        <ReadingWaitStatus
          label={
            isSavingReports
              ? t("session.finishing")
              : isTtsSynthesizing
                ? t("pageViewer.samplePreparing")
                : t("pageViewer.waitReading")
          }
          testId="reading-ai-busy-progress"
        />
      ) : isWasmDownloading ? (
        <ReadingWaitStatus
          label={t("pageViewer.voicePreparing")}
          testId="reading-wasm-model-progress"
        />
      ) : null}
    </div>
  );

  return (
    <ReadingDynamicFallbackContext.Provider value={dynamicFallbackContextValue}>
      <div
        className="reading-shell"
        data-reading-shell="true"
        data-canonical-state={canonicalState}
        data-child-error-count={safety.child_error_events.length}
        data-evidence-valid={safety.evidence_valid}
        data-scoring-active={safety.scoring_active}
      >
        <ReadingLayout
          topBar={readingTopBar}
          comfortControl={comfortControl}
          comfortOutlet={comfortOutlet}
          focusSize={focusSize}
          onFocusSize={setFocusSize}
          mobileTopBar={mobileTopBar}
          feedbackBanner={
            interruptedSample && isNonBlockingTtsError
              ? undefined
              : readingFeedbackBanner
          }
          playbackRecovery={
            interruptedSample && isNonBlockingTtsError
              ? readingFeedbackBanner
              : undefined
          }
          audioLevel={speechRecorder.audioLevel}
          book={book}
          child={child}
          onChoosePage={singlePage ? undefined : () => void openPagePicker()}
          bookTitle={book.title}
          previewSnapshot={previewSnapshot}
          controlsDisabled={controlsDisabled}
          selfCorrectedWordIds={
            inlineSelfCorrectedWordIds.size > 0
              ? new Set([
                  ...retryConfirmedWordIds,
                  ...inlineSelfCorrectedWordIds,
                ])
              : retryConfirmedWordIds
          }
          unresolvedWordIds={unresolvedRetryWordIds}
          uncertainWordIds={uncertainWordIds}
          progressLabel={pagesRead}
          correctWordIds={
            retryConfirmedWordIds.size > 0
              ? new Set([...correctWordIds, ...retryConfirmedWordIds])
              : correctWordIds
          }
          countdown={countdown}
          currentWordId={displayWordId}
          currentWordText={linePrompt?.page === page ? null : currentWordText}
          exitHref={detailHref}
          onExit={() => setConfirmFinish(true)}
          voiceSettings={
            <DynamicPanelErrorBoundary
              closeLabel={tCommon("actions.close")}
              description={t("session.openFailedDescription")}
              resetKey={sessionId}
              retryLabel={tCommon("actions.retry")}
              title={tCommon("states.unavailable")}
              variant="compact"
            >
              <ReadingVoiceSettings
                buttonClassName={READING_DOCK_BUTTON_CLASS}
                childId={
                  loadState.status === "ready" ? loadState.data.child.id : null
                }
                disabled={isBusy || countdown === 0}
                fallbackNotice={speechPlayer.fallbackNotice}
                isPreviewing={speechPlayer.isPlaying && !speechPlayer.isPaused}
                onOpen={() => {
                  if (retryModeRef.current) {
                    cancelRetryRecognition();
                    return;
                  }
                  if (isMicRecording) {
                    void handleToggleListening();
                  } else if (countdown !== null) {
                    micIntent.current++;
                    setCountdown(null);
                    cancelSessionStandbyRecognizer(sessionId);
                    speechRecorder.cancel({ retainStream: false });
                  }
                }}
                onPreview={handleVoicePreview}
                onStopPreview={stopAssistantAudio}
              />
            </DynamicPanelErrorBoundary>
          }
          isCurrentWordMispronounced={Boolean(
            currentWordId && mispronouncedWordIds.has(currentWordId),
          )}
          isListening={isMicRecording}
          isMicRecording={isMicRecording}
          retryContextPhrase={retryMode ? retryPhrase : null}
          retryMode={retryMode}
          manualRetry={retryMode && manualRetry}
          retryFocusKey={
            retryMode
              ? `${retryWordPosition}:${currentWordId ?? ""}:${Boolean(retryPhrase)}:${Boolean(activePhonicsLesson)}:${Boolean(retryRecording)}`
              : null
          }
          retryWordPosition={retryWordPosition + 1}
          retryWordCount={retryCandidates.length}
          retryFeedback={retryFeedback}
          isPageTransitioning={uiState === "page-turn"}
          isPlayingSample={
            speechPlayer.isPlaying &&
            (retryMode ? !isPlayingTutorAudio : isPlayingPageSample)
          }
          isSamplePaused={speechPlayer.isPaused}
          readingMode={readingMode}
          onReadingModeChange={setReadingMode}
          lucBatAnnotations={
            lucBatModeEnabled && canUseLucBatGuide
              ? lucBatGuide.wordAnnotations
              : null
          }
          onToggleSamplePause={() => {
            if (!speechPlayer.isPaused) {
              speechPlayer.pause();
              return;
            }
            const generation = assistantAudioGenerationRef.current;
            void speechPlayer.resume().catch((error: unknown) => {
              if (
                !mountedRef.current ||
                generation !== assistantAudioGenerationRef.current ||
                (error instanceof Error && error.name === "AbortError")
              )
                return;
              stopAssistantAudio();
              lastFailedTtsActionRef.current = "page_sample";
              setUiState("tts-error");
            });
          }}
          isReadingWord={isReadingWord}
          isSpeaking={speechRecorder.isSpeaking}
          latestTranscript={latestTranscript}
          mispronouncedWordIds={
            retryConfirmedWordIds.size > 0
              ? new Set(
                  [...mispronouncedWordIds].filter(
                    (wordId) => !retryConfirmedWordIds.has(wordId),
                  ),
                )
              : mispronouncedWordIds
          }
          onFinish={() => setConfirmFinish(true)}
          onHelp={() => void requestTutor()}
          onPause={() => void pauseReading()}
          onRetryMicrophonePermission={retryRetryMicrophonePermission}
          onRetryRead={() => retryCurrentWord(true)}
          onRetrySave={() => void retryPendingRetryEvent()}
          retryRecording={
            retryMode &&
            retryRecording &&
            !isMicRecording &&
            !isBusy &&
            !speechPlayer.isPlaying ? (
              <>
                <Button
                  onClick={() => void retryPlayback.toggle(retryRecording)}
                  variant="quiet"
                >
                  <Volume2 aria-hidden="true" className="size-4" />
                  {retryPlayback.playing
                    ? t("session.stopSelfRecording")
                    : t("session.playSelfRecording")}
                </Button>
                {retryPlayback.error ? (
                  <StatusMessage tone="warning">
                    {retryPlayback.error}
                  </StatusMessage>
                ) : null}
              </>
            ) : undefined
          }
          onReadSample={() => void handleReadSample()}
          onReadWord={
            retryMode ? () => void handleReadSample() : handleReadCurrentWord
          }
          onSpellWord={handleSpellCurrentWord}
          onPrefetchSpellWord={handlePrefetchSpellCurrentWord}
          phonicsPanel={
            activePhonicsLesson ? (
              <DynamicPanelErrorBoundary
                closeLabel={tCommon("actions.close")}
                description={t("session.openFailedDescription")}
                onClose={() => {
                  stopAssistantAudio();
                  setActivePhonicsLesson(null);
                  setActivePhonicsStepIndex(null);
                  setPhonicsStatusHint(null);
                }}
                resetKey={activePhonicsLesson.wordId}
                retryLabel={tCommon("actions.retry")}
                title={tCommon("states.unavailable")}
                variant="inline"
              >
                <PhonicsLessonCard
                  privateSource={book.visibility_scope !== "CATALOG"}
                  activeStepIndex={activePhonicsStepIndex}
                  activeUnitIndex={activePhonicsUnitIndex}
                  autoHideDurationMs={PHONICS_AUTO_HIDE_DELAY_MS}
                  bookId={book.id}
                  childGrade={child.grade}
                  childId={child.id}
                  compact
                  glossarySpeechPlayer={speechPlayer}
                  isAutoHiding={isPhonicsAutoHiding}
                  isListeningRetry={isMicRecording}
                  isPlayingPhonics={isPlayingPhonicsLesson}
                  isPlayingWord={isReadingWord}
                  isPreparing={
                    isPlayingPhonicsLesson && speechPlayer.state === "loading"
                  }
                  lesson={activePhonicsLesson.plan}
                  onAutoHideReady={startPhonicsAutoHideAfterRender}
                  onPlayPhonics={handleSpellCurrentWord}
                  onPlayWord={handleReadPhonicsWord}
                  onStopAudio={stopAssistantAudio}
                  onUserInteract={clearPhonicsAutoHideTimer}
                  onClose={() => {
                    stopAssistantAudio();
                    dismissPhonicsCard();
                  }}
                  pageId={page.page_id}
                  statusHint={phonicsStatusHint}
                />
              </DynamicPanelErrorBoundary>
            ) : null
          }
          onSkipRetryWord={() => skipRetryWord()}
          onToggleListening={() => void handleToggleListening()}
          onWordClick={handleWordClick}
          page={page}
          spokenWords={spokenWords}
          skippedWordIds={
            retryConfirmedWordIds.size > 0
              ? new Set(
                  [...skippedWordIds].filter(
                    (wordId) => !retryConfirmedWordIds.has(wordId),
                  ),
                )
              : skippedWordIds
          }
          repeatedWordIds={repeatedWordIds}
          hesitationWordIds={hesitationWordIds}
          assistedWordIds={assistedWordIds}
          companionBubble={companionBubble}
          onDismissCompanion={() => setCompanionBubble(null)}
          isCompanionSpeaking={isCompanionSpeaking}
          comparisonResult={comparisonResult}
          sentenceReinforcementPanel={
            linePrompt &&
            linePrompt.page === page &&
            uiState === "reading" &&
            !retryMode &&
            !previewSnapshot &&
            !isBusy &&
            !isReadingWord &&
            !speechPlayer.isPlaying ? (
              <ReadingLinePicker
                choice={linePrompt.choice}
                listening={isMicRecording}
                getIsSpeaking={speechRecorder.getIsSpeaking}
                onChoose={selectReadingLine}
              />
            ) : readingChoice && uiState === "reading" && !retryMode ? (
              <div
                data-testid="reading-tutor-choices"
                role="group"
                aria-labelledby="reading-tutor-heading"
                className="flex flex-wrap items-center justify-center gap-2 rounded-card border border-border bg-cream p-3 text-ink"
              >
                <p
                  id="reading-tutor-heading"
                  className="w-full text-center text-base font-bold"
                  role="status"
                >
                  {readingChoice === "unclear"
                    ? t("session.sttBannerFallback")
                    : readingChoice === "silence"
                      ? t("companion.pauseTitle")
                      : readingChoice === "audio"
                        ? t("tutor.audioUnavailable")
                        : t("session.retryPausedOptions")}
                </p>
                <Button
                  size="touch"
                  fullWidth={false}
                  variant="secondary"
                  onClick={() => {
                    if (speechPlayer.isPlaying || isReadingWord)
                      stopAssistantAudio();
                    else handleReadCurrentWord();
                  }}
                >
                  {speechPlayer.isPlaying || isReadingWord
                    ? t("controls.stopSample")
                    : t("tutor.listenAction")}
                </Button>
                {readingChoice !== "silence" && readingChoice !== "unclear" ? (
                  <Button
                    size="touch"
                    fullWidth={false}
                    onClick={() => chooseReading("retry")}
                  >
                    {t("session.retry")}
                  </Button>
                ) : null}
                {readingChoice === "limit" || readingChoice === "unclear" ? (
                  <Button
                    size="touch"
                    variant="secondary"
                    fullWidth={false}
                    onClick={() => chooseReading("continue")}
                  >
                    {t("session.continueReadingAction")}
                  </Button>
                ) : null}
                <Button
                  size="touch"
                  variant="quiet"
                  fullWidth={false}
                  onClick={() => void pauseReading()}
                >
                  {t("session.pause")}
                </Button>
              </div>
            ) : activeSentenceReinforcement ? (
              <div
                role="status"
                aria-live="polite"
                data-testid="sentence-reinforcement-banner"
                className="flex flex-wrap items-center justify-between gap-3 rounded-card border-2 border-primary bg-cream px-4 py-3 shadow-xs"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <p className="text-xs font-extrabold uppercase tracking-wide text-primary">
                    {t("session.reinforceSentence")}
                  </p>
                  <span className="sr-only">
                    {t("session.reinforceSentencePrompt", {
                      sentence: activeSentenceReinforcement.span.text,
                    })}
                  </span>
                  <p
                    aria-hidden="true"
                    className="viread-learning-content flex flex-wrap items-center gap-1.5 text-base font-bold text-ink sm:text-lg"
                    dir="ltr"
                    lang="vi"
                  >
                    {activeSentenceReinforcement.span.words.map((w, idx) => {
                      const matched =
                        activeSentenceReinforcement.matchedIndices.has(idx);
                      return (
                        <span
                          key={`${w.word_id}-${idx}`}
                          data-reinforce-matched={matched ? "true" : "false"}
                          className={
                            matched
                              ? "rounded-control bg-emerald-100 px-1.5 py-0.5 text-emerald-900 transition-colors duration-200"
                              : "rounded-control px-1.5 py-0.5 text-ink transition-colors duration-200"
                          }
                        >
                          {w.text}
                        </span>
                      );
                    })}
                  </p>
                </div>
                <Button
                  variant="secondary"
                  size="touch"
                  fullWidth={false}
                  className="shrink-0"
                  onClick={() =>
                    void finishSentenceReinforcement(
                      alignmentEngineRef.current,
                      false,
                    )
                  }
                >
                  {t("session.skipSentenceReinforce")}
                </Button>
              </div>
            ) : null
          }
        >
          {uiState === "page-turn" ? (
            <StatusBanner className="fixed left-1/2 top-20 z-40 w-[calc(100%-32px)] max-w-[520px] -translate-x-1/2">
              {t("session.navigatingAndAligning")}
            </StatusBanner>
          ) : null}
        </ReadingLayout>
        {isMobile && !isMobileSheetOpen ? (
          <div className="sr-only">
            <VoiceEngineBadge compact />
          </div>
        ) : null}
        <Modal
          closeOnBackdropClick
          isOpen={isMobileSheetOpen}
          mobilePresentation="sheet"
          onClose={() => setPageOptionsOpen(false)}
          title={t("session.pageOptionsAria")}
        >
          <div className="space-y-4">
            <div className="space-y-2 rounded-card border border-border bg-white p-3.5">
              <p
                className="viread-learning-content text-base font-extrabold text-ink"
                dir="ltr"
                lang="vi"
              >
                {book.title}
              </p>
              <p className="text-xs font-bold text-primary">
                {child.alias} ·{" "}
                {tc("switcher.gradeLabel", { grade: child.grade })}
              </p>
              <VoiceEngineBadge />
            </div>

            <div className="space-y-2">
              <div
                aria-label={t("pageViewer.readingModeSwitcherAria")}
                className="grid grid-cols-1 gap-2"
                data-testid="reading-mode-switcher"
                role="tablist"
              >
                {pageHasVerifiedIllustration ? (
                  <button
                    aria-selected={activeMobileReadingMode === "ILLUSTRATED"}
                    className={cn(
                      "flex min-h-11 items-center gap-2 rounded-control border px-3.5 py-2 text-sm font-bold transition-colors focus-visible:outline-3 focus-visible:outline-primary",
                      activeMobileReadingMode === "ILLUSTRATED"
                        ? "border-primary bg-primary text-white shadow-xs"
                        : "border-border bg-white text-ink hover:bg-canvas",
                    )}
                    onClick={() => {
                      setReadingMode("ILLUSTRATED");
                      setPageOptionsOpen(false);
                    }}
                    role="tab"
                    title={t("pageViewer.readingModeIllustratedTitle")}
                    type="button"
                  >
                    <ImageIcon aria-hidden="true" className="size-4 shrink-0" />
                    {t("pageViewer.readingModeIllustrated")}
                  </button>
                ) : null}
                <button
                  aria-selected={activeMobileReadingMode === "TEXT"}
                  className={cn(
                    "flex min-h-11 items-center gap-2 rounded-control border px-3.5 py-2 text-sm font-bold transition-colors focus-visible:outline-3 focus-visible:outline-primary",
                    activeMobileReadingMode === "TEXT"
                      ? "border-primary bg-primary text-white shadow-xs"
                      : "border-border bg-white text-ink hover:bg-canvas",
                  )}
                  onClick={() => {
                    setReadingMode("TEXT");
                    setPageOptionsOpen(false);
                  }}
                  role="tab"
                  title={t("pageViewer.readingModeTextTitle")}
                  type="button"
                >
                  <BookOpen aria-hidden="true" className="size-4 shrink-0" />
                  {t("pageViewer.readingModeText")}
                </button>
                {page.words.length > 0 ? (
                  <button
                    aria-selected={activeMobileReadingMode === "FOCUS"}
                    className={cn(
                      "flex min-h-11 items-center gap-2 rounded-control border px-3.5 py-2 text-sm font-bold focus-visible:outline-3 focus-visible:outline-primary",
                      activeMobileReadingMode === "FOCUS"
                        ? "border-primary bg-primary text-white shadow-xs"
                        : "border-border bg-white text-ink hover:bg-canvas",
                    )}
                    onClick={() => {
                      setReadingMode("FOCUS");
                      setPageOptionsOpen(false);
                    }}
                    role="tab"
                    type="button"
                  >
                    <TextSelect
                      aria-hidden="true"
                      className="size-4 shrink-0"
                    />
                    {t("pageViewer.readingModeFocus")}
                  </button>
                ) : null}
                {page.image_url ? (
                  <button
                    aria-selected={activeMobileReadingMode === "ORIGINAL"}
                    className={cn(
                      "flex min-h-11 items-center gap-2 rounded-control border px-3.5 py-2 text-sm font-bold transition-colors focus-visible:outline-3 focus-visible:outline-primary",
                      activeMobileReadingMode === "ORIGINAL"
                        ? "border-primary bg-primary text-white shadow-xs"
                        : "border-border bg-white text-ink hover:bg-canvas",
                    )}
                    onClick={() => {
                      setReadingMode("ORIGINAL");
                      setPageOptionsOpen(false);
                    }}
                    role="tab"
                    title={t("pageViewer.readingModeOriginalTitle")}
                    type="button"
                  >
                    <Eye aria-hidden="true" className="size-4 shrink-0" />
                    {t("pageViewer.readingModeOriginal")}
                  </button>
                ) : null}
              </div>
            </div>

            {pageDetails}

            {showProsodyCuesBar ? (
              <ProsodyBreathingCuesBar
                fetchRemoteOnExpand={!isOfflinePackMode}
                text={prosodyCueSourceText}
              />
            ) : null}

            {showCoReadingTrigger || canUseDuetMode || canUseLucBatGuide ? (
              <div className="flex flex-col gap-2">
                {showCoReadingTrigger ? (
                  <Button
                    data-testid="reading-open-co-reading-btn"
                    onClick={() => {
                      setPageOptionsOpen(false);
                      stopAssistantAudio();
                      setCoReadingOpen(true);
                    }}
                    size="touch"
                    type="button"
                    variant="secondary"
                  >
                    <Users aria-hidden="true" className="size-4 shrink-0" />
                    {coReadingCopy.panelTitle}
                  </Button>
                ) : null}
                {canUseDuetMode ? (
                  <Button
                    aria-pressed={duetModeEnabled}
                    data-testid="duet-mode-toggle"
                    onClick={() => {
                      setDuetModeEnabled((prev) => !prev);
                      setPageOptionsOpen(false);
                    }}
                    size="touch"
                    type="button"
                    variant={duetModeEnabled ? "primary" : "secondary"}
                  >
                    <Users aria-hidden="true" className="size-4 shrink-0" />
                    {duetModeEnabled
                      ? t("duet.toggleActive")
                      : t("duet.toggleLabel")}
                  </Button>
                ) : null}
                {canUseLucBatGuide ? (
                  <Button
                    aria-pressed={lucBatModeEnabled}
                    data-testid="luc-bat-mode-toggle"
                    onClick={() => {
                      setLucBatModeEnabled((prev) => !prev);
                      setPageOptionsOpen(false);
                    }}
                    size="touch"
                    type="button"
                    variant={lucBatModeEnabled ? "primary" : "secondary"}
                  >
                    {lucBatModeEnabled
                      ? t("lucBat.toggleActive")
                      : t("lucBat.toggleLabel")}
                  </Button>
                ) : null}
              </div>
            ) : null}

            <div className="space-y-2">
              {assistantAction}
              {!retryMode && !singlePage ? (
                <Button
                  disabled={
                    isBusy ||
                    (uiState !== "reading" &&
                      uiState !== "paused" &&
                      uiState !== "tts-error")
                  }
                  onClick={() => {
                    setPageOptionsOpen(false);
                    void openPagePicker();
                  }}
                  size="touch"
                  variant="secondary"
                >
                  <BookOpen aria-hidden="true" className="size-4 shrink-0" />
                  {t("controls.choosePage")}
                </Button>
              ) : null}
              {pageProgress?.persisted &&
              pageProgress.pages[pageProgress.current_index]?.status !==
                "COMPLETED" ? (
                <Button
                  disabled={isBusy || uiState !== "reading"}
                  onClick={() => {
                    setPageOptionsOpen(false);
                    void confirmCurrentPageCompleted();
                  }}
                  size="touch"
                  variant="quiet"
                >
                  {t("session.markPageDone")}
                </Button>
              ) : null}
            </div>
          </div>
        </Modal>
        {pickerIndex !== null && pageProgress ? (
          <ReadingSubpanelErrorBoundary
            fallback={(err, reset) => (
              <ReadingPagePickerFallback error={err} onResetBoundary={reset} />
            )}
          >
            <ReadingPagePickerModal
              isBusy={isBusy}
              onClose={closePagePicker}
              onConfirm={(index) => void navigateWithinRange(index, true)}
              onSelectIndex={setPickerIndex}
              pageNavigationError={pageNavigationError}
              pages={pageProgress.pages}
              pickerIndex={pickerIndex}
            />
          </ReadingSubpanelErrorBoundary>
        ) : retryPrompt ? (
          <ReadingStatusDialog
            body={
              <>
                {adaptTextToTeacherPersona(
                  t("session.retryPromptQuestion", {
                    count: formatNumber(retryCandidates.length),
                  }),
                  getEffectiveTeacherPersona().gender,
                )}
                {questionAudio?.state === "interrupted" ? (
                  <p role="status" className="mt-2">
                    {tSpeech("playback.partialPlayback")}
                  </p>
                ) : null}
              </>
            }
            onClose={() => undefined}
            primaryAction={{
              isLoading: isBusy,
              label: t("session.retryAcceptAction"),
              onClick: () => {
                if (startRetrySession(retryCandidatesRef.current)) {
                  setRetryPrompt(false);
                }
              },
            }}
            secondaryAction={{
              label: t("session.retrySkipAction"),
              onClick: () => {
                retryModeRef.current = false;
                setRetryPrompt(false);
                void completeReadingSession();
              },
            }}
            tertiaryAction={
              questionAudio
                ? {
                    label:
                      questionAudio.state === "speaking"
                        ? t("session.stopSelfRecording")
                        : t("comprehension.replayAudio"),
                    onClick: questionAudio.action,
                    variant: "secondary",
                  }
                : undefined
            }
            title={t("session.retryModalTitle")}
          />
        ) : confirmFinish ? (
          <ReadingStatusDialog
            body={comparisonError ?? t("session.pauseModalBody")}
            closeOnEscape
            onClose={() => setConfirmFinish(false)}
            primaryAction={{
              isLoading: isBusy,
              label: t("session.saveAndStopAction"),
              onClick: () => void finishReading(),
            }}
            secondaryAction={{
              label: t("session.continueReadingAction"),
              onClick: () => setConfirmFinish(false),
            }}
            title={t("session.exitConfirmTitle")}
          />
        ) : uiState === "paused" ? (
          <ReadingStatusDialog
            body={t("session.exitConfirmBody")}
            closeOnEscape
            onClose={() => void resumeReading()}
            primaryAction={{
              isLoading: isBusy,
              label: t("session.continueReadingAction"),
              onClick: () => void resumeReading(),
            }}
            secondaryAction={{
              label: t("session.stopSessionAction"),
              onClick: () => setConfirmFinish(true),
            }}
            title={t("session.micPermissionTitle")}
          />
        ) : uiState === "microphone-denied" ? (
          <ReadingStatusDialog
            body={t("session.micPermissionBody")}
            onClose={() => undefined}
            primaryAction={{
              isLoading: isBusy,
              label: t("session.retry"),
              onClick: () => void retryMicrophonePermission(),
            }}
            secondaryAction={{
              label: t("session.safeFinishAction"),
              onClick: () => setConfirmFinish(true),
            }}
            title={t("session.noSpeechTitle")}
          />
        ) : uiState === "page-confidence-low" ? (
          <ReadingStatusDialog
            body={
              <div className="space-y-2">
                <p>{t("session.alignBookBody")}</p>
                <p>{t("session.pausedNoPageErrorBody")}</p>
              </div>
            }
            onClose={() => undefined}
            primaryAction={{
              isLoading: isBusy,
              label: t("session.retry"),
              onClick: () => void retryPageMatch(),
            }}
            secondaryAction={{
              label: t("session.choosePageAction"),
              disabled: !pageProgress || isBusy,
              onClick: () => void openPagePicker(),
            }}
            tertiaryAction={{
              label: t("session.safeFinishAction"),
              variant: "quiet",
              onClick: () => setConfirmFinish(true),
            }}
            title={t("session.cameraUnclearTitle")}
          />
        ) : uiState === "reconnecting" || uiState === "stt-error" ? (
          <ReadingStatusDialog
            body={
              <div className="space-y-2">
                <p>
                  {uiState === "stt-error"
                    ? t("session.sttErrorTitle")
                    : t("session.reconnectingTitle")}
                </p>
                <p>{t("session.disconnectedNote")}</p>
                {connectionState === "timed-out" ? (
                  <StatusMessage
                    title={t("session.reconnectFailedTitle")}
                    tone="error"
                  >
                    {t("session.reconnectFailedBody")}
                  </StatusMessage>
                ) : null}
              </div>
            }
            onClose={() => undefined}
            primaryAction={{
              isLoading: isBusy,
              label:
                uiState === "stt-error"
                  ? t("session.retryListenAction")
                  : t("session.reconnectAction"),
              onClick: () =>
                void reconnect(
                  uiState === "stt-error" ? "recover" : reconnectMode,
                ),
            }}
            secondaryAction={{
              label: t("session.safeFinishAction"),
              onClick: () => setConfirmFinish(true),
            }}
            title={
              uiState === "stt-error"
                ? t("session.sttBannerFallback")
                : t("session.reconnectingBannerFallback")
            }
          />
        ) : (!isMobile && uiState === "tts-error") || tutorOpen ? (
          <DynamicPanelErrorBoundary
            closeLabel={tCommon("actions.close")}
            description={t("session.openFailedDescription")}
            onClose={closeTutor}
            resetKey={`${uiState}:${tutorOpen}:${tutorAction?.action_id ?? ""}`}
            retryLabel={tCommon("actions.retry")}
            title={tCommon("states.unavailable")}
            variant="floating"
          >
            <TutorMessage
              action={tutorAction}
              interrupted={!tutorOpen && Boolean(interruptedSample)}
              isPlaying={speechPlayer.isPlaying}
              isRetrying={isBusy}
              nonBlocking={uiState === "tts-error" && !tutorOpen}
              onClose={closeTutor}
              onRetry={() => void retryTutor()}
              ttsFailed={uiState === "tts-error"}
              word={currentWord}
            />
          </DynamicPanelErrorBoundary>
        ) : null}

        {coReadingOpen ? (
          <CoReadingRolePlayModal
            allowParentRecording={canRecordParentNarration}
            bookId={book.id}
            childId={child.id}
            onClose={() => setCoReadingOpen(false)}
            pageId={page.page_id}
            pageText={prosodyCueSourceText}
            teacherVoiceId={getEffectiveVoiceId()}
          />
        ) : null}

        <span className="sr-only" aria-live="polite">
          {t("session.connectionStatusSummary", {
            state: t(`session.connectionStates.${connectionState}`),
          })}
        </span>
      </div>
    </ReadingDynamicFallbackContext.Provider>
  );
}

function getDurationMinutes(durationMs: number | null): number | null {
  if (durationMs === null) return null;
  return Math.ceil(Math.max(0, durationMs) / 60000);
}
