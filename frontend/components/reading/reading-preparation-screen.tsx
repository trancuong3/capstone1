"use client";

import { ArrowLeft, BookOpenText, Mic, RefreshCw, Volume2 } from "lucide-react";
import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";

import { BookCover } from "@/components/books/book-cover";
import { ReadingOwl } from "@/components/common/reading-owl";
import styles from "./preparation.module.css";
import { Button, ButtonLink } from "@/components/common/button";
import { Skeleton } from "@/components/common/skeleton";
import { StatusMessage } from "@/components/common/status-message";
import { useAppStore } from "@/components/providers/app-store-provider";
import { QuietReadingPreview } from "@/components/reading/quiet-reading-preview";
import { ReadingVoiceSettings } from "@/components/reading/reading-voice-settings";
import { ReadingWaitStatus } from "@/components/reading/reading-wait-status";
import { VoiceEngineBadge } from "@/components/reading/voice-engine-badge";
import { useI18n, useTranslations } from "@/hooks/use-i18n";
import { useApiActorGeneration } from "@/hooks/use-api-actor-generation";
import { useAuthRuntime } from "@/hooks/use-auth-runtime";
import { useBookService } from "@/hooks/use-book-service";
import { useChildService } from "@/hooks/use-child-service";
import { useReadingServices } from "@/hooks/use-reading-services";
import { useSpeechPlayer } from "@/hooks/use-speech-player";
import { useValidatedSelectedChild } from "@/hooks/use-validated-selected-child";
import { isServiceError } from "@/lib/api/service-error";
import { invalidatesOfflineCopy } from "@/lib/offline/review-proof";
import {
  watchCatalogAccess,
  withholdEdition,
} from "@/lib/offline/reviewed-edition";
import {
  beginReadingStart,
  cancelReadingStart,
} from "@/lib/reading/reading-start-intent";
import {
  verifiedReadingRange,
  type QuietPageReference,
} from "@/lib/reading/quiet-reading";
import { hydrateTeacherVoiceFromChildProfile } from "@/lib/reading/session-voice-lock";
import { subscribeSpeechPreferences } from "@/lib/reading/speech-preferences";
import {
  getVoicePreloadState,
  preloadReadingVoiceEngines,
  subscribeVoicePreloadState,
} from "@/lib/reading/voice-preloader";
import type { BookDetailDTO, BookPagePreviewDTO } from "@/types/book";
import type { MicrophonePermissionUiState } from "@/types/reading";

interface ReadingPreparationScreenProps {
  bookId?: string;
  pageId?: string;
  endPageId?: string;
  confidence?: string;
}

type PreparationData = {
  book: BookDetailDTO;
  startPage: BookPagePreviewDTO | null;
  endPage: BookPagePreviewDTO | null;
  rangeValid: boolean;
  verifiedPages: readonly QuietPageReference[];
  explicitPageInvalid: boolean;
  confidence: number | null;
};

type PreparationState =
  | { status: "loading"; contextKey: string }
  | { status: "ready"; contextKey: string; data: PreparationData }
  | { status: "not-found"; contextKey: string }
  | { status: "unavailable"; contextKey: string }
  | { status: "error"; contextKey: string };

type ReadingTranslateFn = ReturnType<typeof useTranslations>;

// File-level download updates must not redraw the book, permission controls
// and voice picker when their visible status has not changed.
function getPreparationVoiceStatus() {
  const { sttStatus, ttsStatus } = getVoicePreloadState();
  if (sttStatus === "idle" && ttsStatus === "idle") return "idle";
  if (sttStatus === "degraded") return "recognition-unavailable";
  if (ttsStatus === "degraded") return "voice-unavailable";
  if (ttsStatus === "ready" && sttStatus === "ready") return "ready";
  return ttsStatus === "loading" ? "preparing-voice" : "preparing-session";
}

function microphoneDescription(
  status: MicrophonePermissionUiState,
  verified: boolean,
  t: ReadingTranslateFn,
): string {
  if (verified) {
    return t("preparation.statusHints.granted");
  }
  switch (status) {
    case "checking":
    case "granted":
    case "prompt":
      return t("preparation.statusHints.prompt");
    case "denied":
    case "unsupported":
    case "no_device":
    case "device_busy":
    case "error":
      return t(`preparation.statusHints.${status}`);
  }
}

export function ReadingPreparationScreen({
  bookId,
  pageId,
  endPageId,
  confidence,
}: ReadingPreparationScreenProps) {
  const { formatNumber } = useI18n();
  const t = useTranslations("reading");
  const tSpeech = useTranslations("speech");
  const tc = useTranslations("child");
  const router = useRouter();
  const userId = useAuthRuntime().session?.user.id ?? null;
  const actorGeneration = useApiActorGeneration();
  const bookService = useBookService();
  const childService = useChildService();
  const { devicePermissionService, readingService } = useReadingServices();
  const speechPlayer = useSpeechPlayer({ autoWarmup: false });
  const voiceStatus = useSyncExternalStore(
    subscribeVoicePreloadState,
    getPreparationVoiceStatus,
    getPreparationVoiceStatus,
  );
  const { state: childState, retry: retryChild } = useValidatedSelectedChild();
  const selectedChildKey =
    childState.status === "ready" ? childState.child.id : "";
  const { selectedChildId, clearSelectedChild } = useAppStore();
  const selectedChildIdRef = useRef(selectedChildId);
  const mountedRef = useRef(false);
  const verificationInFlightRef = useRef(false);
  const verificationRequestIdRef = useRef(0);
  const permissionRequest = useRef<ReturnType<
    typeof devicePermissionService.requestAccess
  > | null>(null);
  const contextKeyRef = useRef("");
  const permissionStateRef = useRef<MicrophonePermissionUiState>("checking");
  const startInFlightRef = useRef<symbol | null>(null);
  const permissionCleanupRef = useRef<(() => void) | null>(null);
  const contextKey = `${actorGeneration}|${userId ?? ""}|${selectedChildId ?? ""}|${bookId ?? ""}|${pageId ?? ""}|${endPageId ?? ""}`;
  const [requestKey, setRequestKey] = useState(0);
  const loadContextKey = `${contextKey}|${requestKey}`;
  const [quietKey, setQuietKey] = useState<string | null>(null);
  const quiet = quietKey === loadContextKey;
  const [micDialogPending, setMicDialogPending] = useState(false);
  const [requestedVoice, setRequestedVoice] = useState(false);
  const quietButton = useRef<HTMLButtonElement>(null);
  const [storedState, setStoredState] = useState<PreparationState>({
    status: "loading",
    contextKey: "",
  });
  const state = useMemo<PreparationState>(
    () =>
      storedState.contextKey === loadContextKey
        ? storedState
        : { status: "loading", contextKey: loadContextKey },
    [loadContextKey, storedState],
  );
  const [permissionState, setPermissionState] =
    useState<MicrophonePermissionUiState>("checking");
  const [microphoneVerified, setMicrophoneVerified] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [isNavigating, startNavigation] = useTransition();
  const isStarting = isCreating || isNavigating;
  const [permissionMessage, setPermissionMessage] = useState<string | null>(
    null,
  );
  const [startError, setStartError] = useState<string | null>(null);

  useEffect(() => {
    selectedChildIdRef.current = selectedChildId;
  }, [selectedChildId]);

  useEffect(() => {
    if (!contextKeyRef.current) {
      contextKeyRef.current = contextKey;
      return;
    }
    if (contextKeyRef.current === contextKey) return;
    contextKeyRef.current = contextKey;
    setQuietKey(null);
    startInFlightRef.current = null;
    setIsCreating(false);
    setRequestedVoice(false);
    verificationRequestIdRef.current += 1;
    permissionRequest.current = null;
    setMicDialogPending(false);
    verificationInFlightRef.current = false;
    setIsVerifying(false);
    setMicrophoneVerified(false);
    setPermissionMessage(null);
    setStartError(null);
    setPermissionState("checking");
    permissionStateRef.current = "checking";
  }, [contextKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      permissionCleanupRef.current?.();
      permissionCleanupRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (
      !requestedVoice ||
      quiet ||
      state.status !== "ready" ||
      !state.data.startPage
    )
      return;
    const controller = new AbortController();
    const isPrivateBook = state.data.book.visibility_scope === "PARENT_PRIVATE";
    const preloadArgs = {
      bookId: state.data.book.id,
      pageId: state.data.startPage.page_id,
      pageRevisionId: state.data.startPage.current_verified_revision_id,
      isPrivateBook,
      ttsCueSignal: controller.signal,
    };
    void preloadReadingVoiceEngines(preloadArgs);
    const unsubscribe = subscribeSpeechPreferences(() => {
      void preloadReadingVoiceEngines({
        ...preloadArgs,
        warmWasmStt: false,
        warmTts: true,
      });
    });
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [state, quiet, requestedVoice]);

  useEffect(() => {
    if (!selectedChildKey) return;
    let active = true;
    const stopWatching = bookId
      ? watchCatalogAccess(userId, bookId, () => {
          if (!active) return;
          active = false;
          cancelReadingStart();
          startInFlightRef.current = null;
          verificationRequestIdRef.current += 1;
          verificationInFlightRef.current = false;
          setIsVerifying(false);
          setIsCreating(false);
          setQuietKey(null);
          setRequestedVoice(false);
          setMicrophoneVerified(false);
          setStoredState({ status: "unavailable", contextKey: loadContextKey });
        })
      : undefined;

    async function loadPreparation() {
      if (!bookId) {
        setStoredState({ status: "not-found", contextKey: loadContextKey });
        return;
      }
      try {
        const [book, previews] = await Promise.all([
          bookService.get(bookId),
          bookService.listPages(bookId),
        ]);
        if (!active) return;
        const pages = [...previews].sort(
          (left, right) => left.page_number - right.page_number,
        );
        const startPage = pageId
          ? (pages.find((page) => page.page_id === pageId) ?? null)
          : (pages[0] ?? null);
        const explicitPageInvalid = Boolean(pageId) && !startPage;
        const endPage = endPageId
          ? (pages.find((page) => page.page_id === endPageId) ?? null)
          : (pages[pages.length - 1] ?? null);
        const verifiedPages = verifiedReadingRange(pages, startPage, endPage);
        const parsedConfidence =
          confidence === undefined ? NaN : Number(confidence);
        const validConfidence =
          Number.isFinite(parsedConfidence) &&
          parsedConfidence >= 0 &&
          parsedConfidence <= 1
            ? parsedConfidence
            : null;
        setStoredState({
          status: "ready",
          contextKey: loadContextKey,
          data: {
            book,
            startPage,
            endPage,
            rangeValid: verifiedPages.length > 0,
            verifiedPages,
            explicitPageInvalid,
            confidence: validConfidence,
          },
        });
      } catch (error) {
        if (!active) return;
        if (userId && invalidatesOfflineCopy(error)) {
          withholdEdition(userId, bookId);
          if (isServiceError(error) && error.code === "RESOURCE_NOT_FOUND")
            setStoredState({ status: "not-found", contextKey: loadContextKey });
          return;
        }
        if (isServiceError(error) && error.code === "RESOURCE_NOT_FOUND") {
          setStoredState({ status: "not-found", contextKey: loadContextKey });
        } else if (isServiceError(error) && error.code === "CONTENT_INACTIVE") {
          setStoredState({ status: "unavailable", contextKey: loadContextKey });
        } else {
          setStoredState({ status: "error", contextKey: loadContextKey });
        }
      }
    }

    void loadPreparation();
    return () => {
      active = false;
      stopWatching?.();
    };
  }, [
    bookId,
    bookService,
    userId,
    selectedChildKey,
    confidence,
    endPageId,
    loadContextKey,
    pageId,
  ]);

  const accessLost =
    state.status === "unavailable" || state.status === "not-found";
  useEffect(() => {
    if (childState.status !== "ready" || quiet || accessLost) return;
    let active = true;
    permissionCleanupRef.current?.();
    permissionCleanupRef.current = null;
    void devicePermissionService
      .watchMicrophonePermissionState((nextState) => {
        if (!active || !mountedRef.current) return;
        const previousState = permissionStateRef.current;
        permissionStateRef.current = nextState;
        setPermissionState(nextState);
        if (nextState === "granted") {
          setMicrophoneVerified(true);
          setPermissionMessage(null);
        } else if (previousState === "granted") {
          cancelReadingStart();
          setMicrophoneVerified(false);
          setPermissionMessage(t("preparation.permChangedError"));
        } else if (nextState === "denied") {
          cancelReadingStart();
          setMicrophoneVerified(false);
          setPermissionMessage(t("preparation.permDeniedAlert"));
        }
      })
      .then((cleanup) => {
        if (!active) {
          cleanup();
          return;
        }
        permissionCleanupRef.current = cleanup;
      })
      .catch(() => {
        if (active && mountedRef.current) {
          setPermissionState("error");
          permissionStateRef.current = "error";
        }
      });
    return () => {
      active = false;
      permissionCleanupRef.current?.();
      permissionCleanupRef.current = null;
    };
  }, [
    childState.status,
    selectedChildKey,
    devicePermissionService,
    accessLost,
    quiet,
    contextKey,
    t,
  ]);

  const handleVerifyMicrophone = useCallback(async () => {
    if (
      verificationInFlightRef.current ||
      childState.status !== "ready" ||
      state.status !== "ready" ||
      !state.data.rangeValid ||
      state.data.explicitPageInvalid ||
      startInFlightRef.current ||
      quiet
    )
      return;
    verificationInFlightRef.current = true;
    const requestId = ++verificationRequestIdRef.current;
    const requestContextKey = contextKey;
    setIsVerifying(true);
    setPermissionMessage(null);
    setMicrophoneVerified(false);
    try {
      // Permission dialogs belong to the browser and may stay open indefinitely.
      // A fresh explicit check after returning can join the same pending dialog.
      const request = (permissionRequest.current ??=
        devicePermissionService.requestAccess("microphone"));
      setMicDialogPending(true);
      const result = await request.finally(() => {
        if (permissionRequest.current === request) {
          permissionRequest.current = null;
          if (mountedRef.current) setMicDialogPending(false);
        }
      });
      if (
        !mountedRef.current ||
        requestId !== verificationRequestIdRef.current ||
        requestContextKey !== contextKeyRef.current
      )
        return;
      setPermissionState(result.status as MicrophonePermissionUiState);
      permissionStateRef.current = result.status as MicrophonePermissionUiState;
      setPermissionMessage(result.verified ? null : result.message);
      setMicrophoneVerified(result.verified);
      const actualPermissionState =
        await devicePermissionService.getMicrophonePermissionState();
      if (
        mountedRef.current &&
        requestId === verificationRequestIdRef.current &&
        requestContextKey === contextKeyRef.current
      ) {
        setPermissionState(actualPermissionState);
        permissionStateRef.current = actualPermissionState;
        if (actualPermissionState === "denied") setMicrophoneVerified(false);
        else if (result.verified) setRequestedVoice(true);
      }
    } catch {
      if (
        mountedRef.current &&
        requestId === verificationRequestIdRef.current &&
        requestContextKey === contextKeyRef.current
      ) {
        setPermissionState("error");
        permissionStateRef.current = "error";
        setMicrophoneVerified(false);
        setPermissionMessage(t("preparation.permCheckFailed"));
      }
    } finally {
      if (requestId === verificationRequestIdRef.current) {
        verificationInFlightRef.current = false;
        if (mountedRef.current) setIsVerifying(false);
      }
    }
  }, [childState.status, contextKey, devicePermissionService, quiet, state, t]);

  const handleStartReading = useCallback(async () => {
    if (
      document.hidden ||
      state.status !== "ready" ||
      childState.status !== "ready" ||
      quiet ||
      !microphoneVerified ||
      isVerifying ||
      isNavigating ||
      startInFlightRef.current ||
      !state.data.startPage ||
      !state.data.endPage ||
      !state.data.rangeValid ||
      state.data.explicitPageInvalid
    ) {
      return;
    }
    // Khóa thao tác bắt đầu trong lúc xác minh lại bé đang chọn. Nếu hồ sơ vừa đổi thì dừng
    // trước khi tạo phiên.
    const start = Symbol();
    startInFlightRef.current = start;
    const stillCurrent = () =>
      mountedRef.current &&
      startInFlightRef.current === start &&
      contextKeyRef.current === contextKey;
    const intent =
      userId && state.data.startPage.current_verified_revision_id
        ? beginReadingStart({
            parentId: userId,
            childId: childState.child.id,
            bookId: state.data.book.id,
            pageId: state.data.startPage.page_id,
            revisionId: state.data.startPage.current_verified_revision_id,
          })
        : undefined;
    let navigatingToSession = false;
    let creatingSession = false;
    setRequestedVoice(true);
    setIsCreating(true);
    setStartError(null);
    try {
      const currentChild = await childService.get(childState.child.id);
      if (!stillCurrent()) return;
      if (currentChild.id !== childState.child.id) {
        clearSelectedChild();
        router.replace("/dashboard?focus=child-selection&reason=invalid");
        return;
      }
      if (selectedChildIdRef.current !== childState.child.id) {
        router.replace("/dashboard?focus=child-selection&reason=change");
        return;
      }
      hydrateTeacherVoiceFromChildProfile(currentChild);
      // Gắn mã bé đã xác minh, sách và bản nội dung trang đầu với phạm vi đọc. Trang đọc
      // tiếp nhận mã phiên mới từ phản hồi này.
      creatingSession = true;
      const session = await readingService.create({
        book_id: state.data.book.id,
        child_id: currentChild.id,
        mode: "realtime",
        selected_page_id: state.data.startPage.page_id,
        selected_page_revision_id:
          state.data.startPage.current_verified_revision_id,
        end_page_id: state.data.endPage.page_id,
      });
      if (!stillCurrent()) return;
      const href = `/reading/${encodeURIComponent(session.session_id)}?state=ready&pageId=${encodeURIComponent(state.data.startPage.page_id)}`;
      intent?.bind(session);
      // The session exists already. Keep the button busy until the new
      // route commits, even when the connection is slow.
      startNavigation(() => router.push(href));
      navigatingToSession = true;
    } catch (error) {
      if (stillCurrent()) {
        if (creatingSession && userId && invalidatesOfflineCopy(error)) {
          withholdEdition(userId, state.data.book.id);
          return;
        }
        setStartError(t("preparation.createSessionFailed"));
      }
    } finally {
      if (!navigatingToSession) intent?.clear();
      if (startInFlightRef.current === start) {
        startInFlightRef.current = null;
        if (mountedRef.current) setIsCreating(false);
      }
    }
  }, [
    childService,
    childState,
    clearSelectedChild,
    contextKey,
    isNavigating,
    isVerifying,
    microphoneVerified,
    quiet,
    readingService,
    router,
    startNavigation,
    state,
    t,
    userId,
  ]);

  if (childState.status === "loading" || childState.status === "redirecting") {
    return (
      <section
        aria-busy="true"
        className="mx-auto w-full max-w-[980px] px-4 py-8"
      >
        <ReadingWaitStatus
          label={tc("verification.loading")}
          testId="preparation-loading-child"
        />
        <Skeleton className="h-14 w-full max-w-sm rounded-card" />
      </section>
    );
  }

  if (childState.status === "error") {
    return (
      <section className="mx-auto flex w-full max-w-[720px] flex-col gap-4 px-4 py-8">
        <StatusMessage title={tc("verification.errorTitle")} tone="error">
          {tc("verification.errorBody")}
        </StatusMessage>
        <Button
          className="w-full sm:w-auto"
          onClick={retryChild}
          variant="secondary"
        >
          <RefreshCw aria-hidden="true" className="size-5" />
          {tc("verification.retry")}
        </Button>
      </section>
    );
  }

  if (state.status === "loading") {
    return (
      <section
        aria-busy="true"
        className="mx-auto w-full max-w-[980px] px-4 py-8"
      >
        <ReadingWaitStatus
          label={t("preparation.loadingBook")}
          testId="preparation-loading-book"
        />
        <Skeleton className="h-14 w-full max-w-sm rounded-card" />
        <Skeleton className="mt-6 h-64 w-full rounded-card" />
      </section>
    );
  }

  if (state.status === "not-found" || state.status === "unavailable") {
    const unavailable = state.status === "unavailable";
    return (
      <section className="mx-auto flex w-full max-w-[720px] flex-col gap-5 px-4 py-8">
        <StatusMessage
          title={
            unavailable
              ? t("preparation.bookUnavailableTitle")
              : t("preparation.bookNotFoundTitle")
          }
          tone="error"
        >
          {unavailable
            ? t("preparation.bookUnavailableDesc")
            : t("preparation.bookNotFoundDesc")}
        </StatusMessage>
        <ButtonLink
          className="w-full sm:max-w-72"
          href="/books"
          variant="secondary"
        >
          <ArrowLeft aria-hidden="true" className="viread-rtl-flip size-5" />
          {t("preparation.backToLibrary")}
        </ButtonLink>
      </section>
    );
  }

  if (state.status === "error") {
    return (
      <section className="mx-auto flex w-full max-w-[720px] flex-col gap-4 px-4 py-8">
        <StatusMessage title={t("preparation.loadErrorTitle")} tone="error">
          {t("preparation.loadErrorBody")}
        </StatusMessage>
        <Button
          className="w-full sm:w-auto"
          onClick={() => setRequestKey((key) => key + 1)}
          variant="secondary"
        >
          <RefreshCw aria-hidden="true" className="size-5" />
          {t("session.retry")}
        </Button>
      </section>
    );
  }

  const data = state.data;
  const canReadQuietly =
    data.rangeValid &&
    data.verifiedPages.length > 0 &&
    data.book.id === bookId &&
    data.book.lifecycle_status === "ACTIVE" &&
    (!userId || childState.child.parent_id === userId);
  if (quiet && canReadQuietly) {
    return (
      <QuietReadingPreview
        key={loadContextKey}
        book={data.book}
        range={data.verifiedPages}
        ownerId={userId}
        childId={childState.child.id}
        micDialogPending={micDialogPending}
        actorGeneration={actorGeneration}
        onExit={() => {
          setQuietKey(null);
          requestAnimationFrame(() => quietButton.current?.focus());
        }}
      />
    );
  }
  const detailHref = `/books/${encodeURIComponent(data.book.id)}${pageId ? `?pageId=${encodeURIComponent(pageId)}` : ""}`;
  const statusText = microphoneVerified
    ? t("preparation.micReady")
    : permissionState === "granted"
      ? t("preparation.micGranted")
      : t(`preparation.statusLabels.${permissionState}`);
  const validSelection =
    Boolean(data.startPage && data.endPage && data.rangeValid) &&
    !data.explicitPageInvalid;
  const verifyFirst = validSelection && !microphoneVerified && !isStarting;

  return (
    <section
      className={
        styles.prepare +
        " mx-auto flex w-full max-w-[800px] flex-col gap-4 sm:gap-5"
      }
    >
      <header className={styles.guide}>
        <div aria-hidden="true" className={styles.mascot}>
          <ReadingOwl />
        </div>
        <div>
          <h1 className="text-xl font-extrabold leading-tight text-ink sm:text-heading">
            {t("preparation.heading")}
          </h1>
          <p className="max-w-[760px] text-sm leading-relaxed text-muted sm:text-body sm:leading-7">
            {canReadQuietly
              ? t("preparation.quietChoice")
              : t("preparation.subtitle")}
          </p>
        </div>
      </header>

      <article className="flex flex-wrap items-start gap-3 rounded-2xl border border-border bg-white p-3.5 shadow-xs sm:items-center sm:gap-4 sm:rounded-card sm:p-4 sm:shadow-none">
        <BookCover book={data.book} size="small" showTitle={false} />
        <div className="flex min-w-0 flex-1 flex-col gap-1 sm:gap-1.5">
          <div>
            <h2
              className="viread-learning-content break-words text-base font-extrabold text-ink sm:text-xl"
              dir="ltr"
              lang="vi"
            >
              {data.book.title}
            </h2>
            <p className="mt-0.5 text-xs text-muted sm:mt-1 sm:text-sm">
              {[
                data.book.author,
                childState.child.alias,
                tc("switcher.gradeLabel", { grade: childState.child.grade }),
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
          {data.startPage && data.endPage && data.rangeValid ? (
            <p className="w-fit rounded-control bg-sky px-2 py-0.5 text-xs font-semibold text-primary-hover sm:py-1 sm:text-sm">
              {t("preparation.rangeSummary", {
                start: formatNumber(data.startPage.page_number),
                end: formatNumber(data.endPage.page_number),
              })}
            </p>
          ) : null}
          {data.startPage && data.confidence !== null ? (
            <p className="text-xs text-primary sm:text-sm">
              {t("preparation.ocrMatchSummary", {
                page: formatNumber(data.startPage.page_number),
                percent: Math.round(data.confidence * 100),
              })}
            </p>
          ) : null}
          {data.explicitPageInvalid ? (
            <StatusMessage
              title={t("preparation.matchedPageMissingTitle")}
              tone="warning"
            >
              {t("preparation.matchedPageMissingDesc")}
            </StatusMessage>
          ) : null}
          {!data.rangeValid && !data.explicitPageInvalid ? (
            <StatusMessage
              title={t("preparation.invalidRangeTitle")}
              tone="error"
            >
              {t("preparation.invalidRangeDesc")}
            </StatusMessage>
          ) : null}
        </div>
        {canReadQuietly ? (
          <button
            type="button"
            ref={quietButton}
            disabled={isStarting}
            className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-control border border-primary/30 bg-sky px-3 py-2 text-sm font-bold text-primary-hover hover:bg-border focus-visible:outline-3 focus-visible:outline-primary disabled:opacity-50 sm:w-auto sm:max-w-[45%] sm:text-base"
            onClick={() => {
              if (startInFlightRef.current || isStarting) return;
              // The permission service stops any late stream in its finally
              // block. Its stale result must not start a warmup or a session.
              verificationRequestIdRef.current += 1;
              verificationInFlightRef.current = false;
              setIsVerifying(false);
              setMicrophoneVerified(false);
              setPermissionMessage(null);
              speechPlayer.stop();
              setRequestedVoice(false);
              setQuietKey(loadContextKey);
            }}
          >
            <BookOpenText aria-hidden="true" className="size-5 shrink-0" />
            {t("preparation.quietOpen")}
          </button>
        ) : null}
      </article>

      {validSelection ? (
        <section
          aria-labelledby="microphone-check-title"
          data-verified={microphoneVerified}
          className="rounded-2xl border border-border bg-white p-4 shadow-xs sm:rounded-card sm:p-5 sm:shadow-none"
        >
          <h2
            className="flex items-center gap-2 text-base font-extrabold text-ink sm:text-lg"
            id="microphone-check-title"
          >
            <span className={styles.mic}>
              <Mic aria-hidden="true" className="size-5" />
            </span>{" "}
            {t("preparation.micCheckSectionTitle")}
          </h2>
          <p className="mt-2 text-xs leading-relaxed text-muted sm:mt-3 sm:text-body">
            {t("preparation.micPrivacyNote")}
          </p>
          <div
            role="status"
            className={`mt-2.5 rounded-control p-3 sm:mt-3 ${microphoneVerified ? "bg-sky" : "bg-cream"}`}
          >
            <p className="text-sm font-bold text-ink sm:text-base">
              {isVerifying ? t("preparation.checking") : statusText}
            </p>
            <p className="mt-1 text-xs text-muted sm:mt-2 sm:text-body">
              {permissionMessage ??
                microphoneDescription(permissionState, microphoneVerified, t)}
            </p>
          </div>
          <div
            aria-live="polite"
            className="mt-3 flex flex-wrap items-center justify-between gap-3"
            data-testid="preparation-voice-preload-status"
          >
            {voiceStatus !== "idle" ? (
              <div className="flex items-center gap-2 text-sm text-ink">
                <Volume2
                  aria-hidden="true"
                  className="size-4 shrink-0 text-primary"
                />
                <span className="font-semibold">
                  {voiceStatus === "ready"
                    ? tSpeech("status.ttsReady")
                    : voiceStatus === "recognition-unavailable"
                      ? t("layout.retryStatusSttUnavailable")
                      : voiceStatus === "voice-unavailable"
                        ? t("tutor.audioUnavailable")
                        : voiceStatus === "preparing-voice"
                          ? tSpeech("playback.preparingDevice")
                          : t("session.loadingText")}
                </span>
              </div>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              {microphoneVerified && !isVerifying ? (
                <Button
                  className="min-h-11 w-auto px-3 text-sm"
                  disabled={isStarting}
                  onClick={() => void handleVerifyMicrophone()}
                  variant="quiet"
                >
                  {t("preparation.recheckMic")}
                </Button>
              ) : null}
              {voiceStatus !== "idle" ? <VoiceEngineBadge compact /> : null}
              <ReadingVoiceSettings
                childId={childState.child.id}
                onOpen={() => setRequestedVoice(true)}
                disabled={isStarting}
                fallbackNotice={speechPlayer.fallbackNotice}
                isPreviewing={speechPlayer.isPlaying && !speechPlayer.isPaused}
                onPreview={(sample) =>
                  speechPlayer.play(sample, {
                    coaching: true,
                    cacheScope: "COACHING",
                    isPrivateBook: false,
                    bypassSessionLock: true,
                    utteranceKind: "voice_preview",
                  })
                }
                onStopPreview={speechPlayer.stop}
              />
            </div>
          </div>
        </section>
      ) : null}

      {startError ? (
        <StatusMessage title={t("preparation.startFailedTitle")} tone="error">
          {startError}
        </StatusMessage>
      ) : null}

      {/* The mobile assistant and its hide control sit at the inline end.
          Keep the primary button clear even when its progress label wraps. */}
      <div className="fixed inset-x-0 bottom-0 z-[45] flex flex-row-reverse items-center gap-2 border-t border-border bg-white/95 ps-3.5 pe-24 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-[0_-4px_16px_rgba(35,62,64,0.08)] backdrop-blur-sm sm:static sm:z-auto sm:flex-row sm:justify-end sm:border-0 sm:bg-transparent sm:p-0 sm:shadow-none sm:backdrop-blur-none">
        <Button
          className="min-h-12 w-full min-w-0 flex-1 px-2.5 py-2 leading-tight disabled:aria-busy:opacity-100 sm:w-auto sm:flex-none sm:px-4"
          disabled={!validSelection || isStarting || isVerifying}
          isLoading={isStarting || isVerifying}
          aria-label={
            verifyFirst && !isVerifying
              ? t("preparation.checkAndAllowMic")
              : undefined
          }
          onClick={(event) => {
            // A double click on the permission action must never start a session.
            if (event.detail > 1) return;
            if (verifyFirst) void handleVerifyMicrophone();
            else void handleStartReading();
          }}
        >
          {isVerifying ? (
            t("preparation.checking")
          ) : verifyFirst ? (
            <>
              <Mic aria-hidden="true" className="size-5 shrink-0" />
              {t("preparation.checkMic")}
            </>
          ) : isNavigating ? (
            t("session.loadingText")
          ) : isCreating ? (
            t("preparation.starting")
          ) : (
            t("preparation.startReading")
          )}
        </Button>
        <ButtonLink
          className="min-h-12 min-w-12 shrink-0 border border-border px-3 text-center text-sm leading-tight sm:order-first sm:border-0 sm:px-4 sm:text-button"
          fullWidth={false}
          href={detailHref}
          variant="quiet"
        >
          <ArrowLeft
            aria-hidden="true"
            className="viread-rtl-flip size-5 sm:hidden"
          />
          <span className="sr-only sm:not-sr-only">
            {t("preparation.backToBookDetail")}
          </span>
        </ButtonLink>
      </div>
    </section>
  );
}
