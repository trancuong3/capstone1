"use client";

import {
  ArrowDown,
  ArrowUpRight,
  ChevronRight,
  Check,
  Copy,
  EyeOff,
  Loader2,
  Mic,
  MicOff,
  Minus,
  RotateCcw,
  SendHorizontal,
  Sparkles,
  Square,
  ThumbsDown,
  ThumbsUp,
  UserCheck,
  UserPlus,
  Volume2,
  Wifi,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type FormEvent,
  type MouseEvent,
  type SetStateAction,
} from "react";

import { AssistantReply } from "@/components/assistant/assistant-reply";
import { useI18n } from "@/hooks/use-i18n";
import { useSpeechPlayer } from "@/hooks/use-speech-player";
import {
  AssistantRateLimitError,
  sendAssistantMessage,
} from "@/lib/api/assistant-service";
import {
  createSpeechService,
  type SpeechService,
} from "@/lib/api/speech-service";
import { resolveLocalFirstSpeechRecognitionConstructor } from "@/lib/reading/local-segment-speech-recognition";
import {
  getActiveSessionVoiceLock,
  hydrateTeacherVoiceFromChildProfile,
} from "@/lib/reading/session-voice-lock";
import {
  readAssistantChildContext,
  requiresSelectedChildForHref,
  selectChildFromAssistant,
  type AssistantChildContextSnapshot,
} from "@/lib/assistant/child-gate";
import {
  assistantFollowUp,
  buildAssistantHistory,
} from "@/lib/assistant/conversation";
import {
  assistantDisplayText,
  detectNetworkBandwidth,
  getNavigatorConnection,
  resolveEffectiveBandwidth,
  resolveOfflineAssistantReply,
  resolvePageGuide,
} from "@/lib/assistant/page-guides";
import {
  inferAssistantRoleScope,
  isSafeAssistantNavigationHref,
  isSafeAssistantQuickActionHref,
} from "@/lib/assistant/route-helpers";
import {
  SELECTED_CHILD_LOCAL_EVENT,
  SELECTED_CHILD_SIGNAL_KEY,
} from "@/lib/cache/selected-child-storage";
import { cn } from "@/lib/utils/cn";
import type {
  AssistantChatResponse,
  AssistantHistoryTurn,
  AssistantMessage,
  AssistantNavigationOffer,
  AssistantQuickAction,
  AssistantRoleScope,
  AssistantSourceTier,
  AssistantVisibilityState,
  BandwidthPreference,
  DetectedNetworkInfo,
} from "@/types/assistant";
import type { ChildProfileDTO } from "@/types/child";

const BANDWIDTH_STORAGE_KEY = "viread:assistant:bandwidth";
const PREFS_CHANGE_EVENT = "viread:assistant:prefs-changed";
const SELECTED_CHILD_STORAGE_PREFIX = "viread:selected-child:";
const DEFAULT_NETWORK_SNAPSHOT = "1|high||0|";

const SPEECH_LOCALE_BCP47: Readonly<Record<string, string>> = {
  vi: "vi-VN",
  en: "en-US",
  ar: "ar-SA",
  de: "de-DE",
  es: "es-ES",
  fr: "fr-FR",
  he: "he-IL",
  ja: "ja-JP",
  ko: "ko-KR",
  "zh-Hans": "zh-CN",
  "zh-Hant": "zh-TW",
};

interface AssistantSpeechRecognitionAlternative {
  readonly transcript?: string;
}

interface AssistantSpeechRecognitionResult {
  readonly isFinal?: boolean;
  readonly 0?: AssistantSpeechRecognitionAlternative;
}

interface AssistantSpeechRecognitionEvent {
  readonly results?: ArrayLike<AssistantSpeechRecognitionResult>;
}

interface AssistantSpeechRecognitionInstance {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: AssistantSpeechRecognitionEvent) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
}

type AssistantSpeechRecognitionCtor =
  new () => AssistantSpeechRecognitionInstance;

let cachedAssistantSpeechService: SpeechService | null = null;
function getDefaultAssistantSpeechService(): SpeechService {
  if (!cachedAssistantSpeechService) {
    cachedAssistantSpeechService = createSpeechService();
  }
  return cachedAssistantSpeechService;
}

function getAssistantSpeechRecognitionCtor(
  speechService: SpeechService = getDefaultAssistantSpeechService(),
  childId?: string | null,
): AssistantSpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as Parameters<
    typeof resolveLocalFirstSpeechRecognitionConstructor
  >[0];
  const resolved = resolveLocalFirstSpeechRecognitionConstructor(
    win,
    speechService,
    () => ({
      sessionId: childId ? `assistant:${childId}` : "assistant:global",
    }),
  );
  return (resolved as unknown as AssistantSpeechRecognitionCtor) ?? null;
}

function formatAssistantReplyForSpeech(content: string): string {
  return content
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*•]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

function subscribeSpeechSupportStore(): () => void {
  return () => {};
}

function readSpeechSupportedSnapshot(): boolean {
  return Boolean(getAssistantSpeechRecognitionCtor());
}

function resolveSpeechRecognitionLang(locale: string): string {
  return SPEECH_LOCALE_BCP47[locale] ?? (locale || "vi-VN");
}

function hasValidSelectedChild(
  ctx: AssistantChildContextSnapshot | null,
): ctx is AssistantChildContextSnapshot & {
  readonly selectedChildId: string;
  readonly selectedChild: ChildProfileDTO;
} {
  if (!ctx || !ctx.selectedChildId || !ctx.selectedChild) {
    return false;
  }
  return ctx.children.some((child) => child.id === ctx.selectedChildId);
}

function readStoredBandwidthSnapshot(): BandwidthPreference {
  try {
    const raw = window.localStorage.getItem(BANDWIDTH_STORAGE_KEY);
    if (raw === "auto" || raw === "low" || raw === "high") {
      return raw;
    }
    return "auto";
  } catch {
    return "auto";
  }
}

function writeStoredBandwidthPreference(pref: BandwidthPreference): void {
  try {
    window.localStorage.setItem(BANDWIDTH_STORAGE_KEY, pref);
    window.dispatchEvent(new CustomEvent(PREFS_CHANGE_EVENT));
  } catch {
    // Ignore storage errors.
  }
}

function subscribeBandwidthStore(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handleStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === BANDWIDTH_STORAGE_KEY) {
      onStoreChange();
    }
  };
  window.addEventListener("storage", handleStorage);
  window.addEventListener(PREFS_CHANGE_EVENT, onStoreChange);
  return () => {
    window.removeEventListener("storage", handleStorage);
    window.removeEventListener(PREFS_CHANGE_EVENT, onStoreChange);
  };
}

function readNetworkSnapshot(): string {
  const info = detectNetworkBandwidth();
  return `${info.online ? "1" : "0"}|${info.profile}|${info.effectiveType ?? ""}|${info.saveData ? "1" : "0"}|${info.rtt ?? ""}`;
}

function parseNetworkSnapshot(snapshot: string): DetectedNetworkInfo {
  const [onlineRaw, profileRaw, effectiveTypeRaw, saveDataRaw, rttRaw] =
    snapshot.split("|");
  const profile =
    profileRaw === "low" || profileRaw === "medium" || profileRaw === "high"
      ? profileRaw
      : "high";
  const parsedRtt = rttRaw ? Number(rttRaw) : NaN;
  return {
    online: onlineRaw !== "0",
    profile,
    effectiveType: effectiveTypeRaw || null,
    saveData: saveDataRaw === "1",
    rtt: Number.isFinite(parsedRtt) && parsedRtt > 0 ? parsedRtt : null,
  };
}

function subscribeNetworkStore(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("online", onStoreChange);
  window.addEventListener("offline", onStoreChange);
  const conn = getNavigatorConnection();
  conn?.addEventListener?.("change", onStoreChange);
  return () => {
    window.removeEventListener("online", onStoreChange);
    window.removeEventListener("offline", onStoreChange);
    conn?.removeEventListener?.("change", onStoreChange);
  };
}

function nextBandwidthPreference(
  current: BandwidthPreference,
): BandwidthPreference {
  if (current === "auto") return "low";
  if (current === "low") return "high";
  return "auto";
}

function formatLatency(latencyMs: number): string {
  if (latencyMs < 1000) {
    return `${Math.max(1, Math.round(latencyMs))}ms`;
  }
  return `${(latencyMs / 1000).toFixed(1)}s`;
}

function AssistantCircularAvatar({
  showActiveDot = false,
  testId,
}: {
  readonly showActiveDot?: boolean;
  readonly testId?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className="relative flex size-7 shrink-0 items-center justify-center rounded-full bg-sky bg-[url('/images/figma/owl-mascot.svg')] bg-cover bg-center shadow-xs ring-2 ring-white"
      data-testid={testId}
    >
      {showActiveDot ? (
        <span className="absolute -bottom-0.5 -end-0.5 size-2 rounded-full bg-emerald-400 ring-[1.5px] ring-white" />
      ) : null}
    </span>
  );
}

interface PendingQuestion {
  readonly prompt: string;
  readonly forceLlm: boolean;
  readonly history: readonly AssistantHistoryTurn[];
  readonly echoId?: string;
}

export interface ViReadAssistantPanelProps {
  readonly activeUserId?: string | null;
  readonly pathname: string;
  readonly isReadingRoute: boolean;
  readonly panelPositionClass: string;
  readonly hasBottomNav: boolean;
  readonly messages: AssistantMessage[];
  readonly inputValue: string;
  readonly setInputValue: Dispatch<SetStateAction<string>>;
  readonly onClearMessages?: () => void;
  readonly onMessagesChange: Dispatch<SetStateAction<AssistantMessage[]>>;
  readonly onUpdateVisibility: (next: AssistantVisibilityState) => void;
  readonly autoFocusTrigger: number;
}

export function ViReadAssistantPanel({
  activeUserId,
  pathname,
  isReadingRoute,
  panelPositionClass,
  hasBottomNav,
  messages,
  inputValue,
  setInputValue,
  onClearMessages,
  onMessagesChange,
  onUpdateVisibility,
  autoFocusTrigger,
}: ViReadAssistantPanelProps) {
  const { locale, t } = useI18n();
  const router = useRouter();

  const speechSupported = useSyncExternalStore(
    subscribeSpeechSupportStore,
    readSpeechSupportedSnapshot,
    () => false,
  );
  const bandwidthPref = useSyncExternalStore<BandwidthPreference>(
    subscribeBandwidthStore,
    readStoredBandwidthSnapshot,
    () => "auto",
  );
  const networkSnapshot = useSyncExternalStore(
    subscribeNetworkStore,
    readNetworkSnapshot,
    () => DEFAULT_NETWORK_SNAPSHOT,
  );
  const networkInfo = useMemo(
    () => parseNetworkSnapshot(networkSnapshot),
    [networkSnapshot],
  );

  const [isSending, setIsSending] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const [sendingElapsedSeconds, setSendingElapsedSeconds] = useState(0);
  const [sendingForceLlm, setSendingForceLlm] = useState(false);
  const [childContext, setChildContext] =
    useState<AssistantChildContextSnapshot | null>(null);
  const [checkingChildMessageId, setCheckingChildMessageId] = useState<
    string | null
  >(null);
  const [rateLimitState, setRateLimitState] = useState<{
    readonly question: PendingQuestion;
    readonly seconds: number;
  } | null>(null);

  const speechService = useMemo(() => createSpeechService(), []);
  const speechPlayer = useSpeechPlayer();
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(
    null,
  );
  const speakGenRef = useRef(0);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const latestMessageRef = useRef<HTMLDivElement>(null);
  const [showJump, setShowJump] = useState(false);
  const readingEarlierRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const recognitionRef = useRef<AssistantSpeechRecognitionInstance | null>(
    null,
  );
  const voiceBaseInputRef = useRef("");
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const pendingPromptRef = useRef<PendingQuestion | null>(null);

  const effectiveRoleScope = useMemo(
    () => inferAssistantRoleScope(pathname),
    [pathname],
  );
  const effectiveChildContext =
    effectiveRoleScope === "parent" ? childContext : null;
  const selectedChildIdForRequest =
    effectiveRoleScope === "parent"
      ? (effectiveChildContext?.selectedChildId ?? null)
      : null;
  const latestRoleScopeRef = useRef<AssistantRoleScope>(effectiveRoleScope);
  const latestUserIdRef = useRef<string | null | undefined>(activeUserId);
  const prevRoleScopeRef = useRef<AssistantRoleScope>(effectiveRoleScope);
  const prevUserIdRef = useRef<string | null | undefined>(activeUserId);

  const roleScopeBadgeLabel = useMemo(() => {
    if (effectiveRoleScope === "admin") {
      return t("common.assistant.scopeAdmin");
    }
    if (effectiveRoleScope === "parent") {
      return t("common.assistant.scopeParent");
    }
    return t("common.assistant.scopePublic");
  }, [effectiveRoleScope, t]);

  const refreshChildContext = useCallback(
    async (forceRefresh = false): Promise<AssistantChildContextSnapshot> => {
      if (effectiveRoleScope !== "parent") {
        const emptySnapshot: AssistantChildContextSnapshot = {
          userId: null,
          selectedChildId: null,
          children: [],
          selectedChild: null,
        };
        if (mountedRef.current) {
          setChildContext(null);
        }
        return emptySnapshot;
      }
      try {
        const snapshot = await readAssistantChildContext({ forceRefresh });
        if (mountedRef.current && latestRoleScopeRef.current === "parent") {
          setChildContext(snapshot);
        }
        return snapshot;
      } catch {
        const fallbackSnapshot: AssistantChildContextSnapshot = {
          userId: null,
          selectedChildId: null,
          children: [],
          selectedChild: null,
          loadFailed: true,
        };
        if (mountedRef.current && latestRoleScopeRef.current === "parent") {
          setChildContext(fallbackSnapshot);
        }
        return fallbackSnapshot;
      }
    },
    [effectiveRoleScope],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    latestRoleScopeRef.current = effectiveRoleScope;
    if (activeUserId !== undefined) {
      latestUserIdRef.current = activeUserId;
    }

    const roleChanged = prevRoleScopeRef.current !== effectiveRoleScope;
    const userChanged =
      activeUserId !== undefined &&
      prevUserIdRef.current !== undefined &&
      prevUserIdRef.current !== activeUserId;

    prevRoleScopeRef.current = effectiveRoleScope;
    if (activeUserId !== undefined) {
      prevUserIdRef.current = activeUserId;
    }

    if (!roleChanged && !userChanged) {
      return;
    }

    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    speakGenRef.current += 1;
    speechPlayer.stop();
    setSpeakingMessageId(null);
    try {
      recognitionRef.current?.stop();
    } catch {
      // Ignore stop errors from inactive recognition sessions.
    }
    recognitionRef.current = null;
    setIsListening(false);
    pendingPromptRef.current = null;
    setIsSending(false);
    setSendingElapsedSeconds(0);
    setSendingForceLlm(false);
    setRateLimitState(null);
    setCheckingChildMessageId(null);
    setChildContext(null);
  }, [effectiveRoleScope, activeUserId, speechPlayer]);

  useEffect(() => {
    if (effectiveRoleScope !== "parent") {
      return;
    }

    let cancelled = false;
    const syncChildContext = () => {
      void readAssistantChildContext({ forceRefresh: false })
        .then((snapshot) => {
          if (
            !cancelled &&
            mountedRef.current &&
            latestRoleScopeRef.current === "parent"
          ) {
            setChildContext(snapshot);
          }
        })
        .catch(() => {
          if (
            !cancelled &&
            mountedRef.current &&
            latestRoleScopeRef.current === "parent"
          ) {
            setChildContext({
              userId: null,
              selectedChildId: null,
              children: [],
              selectedChild: null,
              loadFailed: true,
            });
          }
        });
    };

    syncChildContext();

    const handleLocalChildChange = () => {
      syncChildContext();
    };
    const handleStorage = (event: StorageEvent) => {
      if (
        event.key === null ||
        event.key === SELECTED_CHILD_SIGNAL_KEY ||
        event.key.startsWith(SELECTED_CHILD_STORAGE_PREFIX)
      ) {
        syncChildContext();
      }
    };

    window.addEventListener(SELECTED_CHILD_LOCAL_EVENT, handleLocalChildChange);
    window.addEventListener("storage", handleStorage);
    return () => {
      cancelled = true;
      window.removeEventListener(
        SELECTED_CHILD_LOCAL_EVENT,
        handleLocalChildChange,
      );
      window.removeEventListener("storage", handleStorage);
    };
  }, [effectiveRoleScope, activeUserId]);

  useEffect(() => {
    if (!isSending) {
      return;
    }
    const interval = window.setInterval(() => {
      setSendingElapsedSeconds((prev) => prev + 1);
    }, 1000);
    return () => {
      window.clearInterval(interval);
    };
  }, [isSending]);

  const effectiveBandwidth = useMemo(
    () => resolveEffectiveBandwidth(bandwidthPref, networkInfo),
    [bandwidthPref, networkInfo],
  );

  const pageGuide = useMemo(
    () => resolvePageGuide(pathname, locale),
    [pathname, locale],
  );

  const handleCancelSending = useCallback(() => {
    const pending = pendingPromptRef.current;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    pendingPromptRef.current = null;
    setIsSending(false);
    setSendingElapsedSeconds(0);
    setSendingForceLlm(false);
    if (pending?.echoId) {
      onMessagesChange((prev) =>
        prev.filter((msg) => msg.id !== pending.echoId),
      );
      setInputValue((draft) => draft || pending.prompt);
    }
  }, [onMessagesChange, setInputValue]);

  const closePanel = useCallback(
    (visibility: "hidden" | "minimized") => {
      if (pendingPromptRef.current) handleCancelSending();
      onUpdateVisibility(visibility);
    },
    [handleCancelSending, onUpdateVisibility],
  );

  useEffect(() => {
    if (autoFocusTrigger <= 0) return;
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 60);
    return () => window.clearTimeout(timer);
  }, [autoFocusTrigger]);

  // Format at the display boundary as well as on the server. Old session
  // history and responses from a previous deployment can still contain URLs.
  const visibleMessages = useMemo(() => {
    const text = (value: string) =>
      assistantDisplayText(value, locale, effectiveRoleScope);
    return messages.map((message) => ({
      ...message,
      content: text(message.content),
      suggestedPrompts: message.suggestedPrompts?.map(text),
      quickActions: message.quickActions?.map((action) => ({
        ...action,
        label: text(action.label),
      })),
      navigationOffer: message.navigationOffer && {
        ...message.navigationOffer,
        label: text(message.navigationOffer.label),
        reason: message.navigationOffer.reason
          ? text(message.navigationOffer.reason)
          : null,
      },
    }));
  }, [messages, locale, effectiveRoleScope]);
  const lastMessage = visibleMessages.at(-1);
  const lastMessageId = lastMessage?.id;
  const lastMessageRole = lastMessage?.role;
  const syncScrollPosition = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const hasMore = el.scrollHeight - el.scrollTop - el.clientHeight > 40;
    readingEarlierRef.current = hasMore;
    setShowJump(hasMore);
  }, []);

  const jumpToLatest = useCallback(() => {
    const el = scrollContainerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    syncScrollPosition();
  }, [syncScrollPosition]);

  // A multiline draft, a guide step or a child picker can resize the
  // conversation without firing a scroll event.
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncScrollPosition);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [syncScrollPosition]);

  // Keep the start of a long answer visible. Feedback, copying and paging
  // through a guide must not snap the thread back to the bottom.
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (isSending || lastMessageRole === "user") {
      jumpToLatest();
    } else if (
      lastMessageId &&
      latestMessageRef.current &&
      !readingEarlierRef.current
    ) {
      const top =
        latestMessageRef.current.getBoundingClientRect().top -
        el.getBoundingClientRect().top;
      el.scrollTop = Math.max(0, el.scrollTop + top - 10);
    } else if (!lastMessageId) {
      el.scrollTop = 0;
    }
    syncScrollPosition();
  }, [
    lastMessageId,
    lastMessageRole,
    isSending,
    jumpToLatest,
    syncScrollPosition,
  ]);

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 88) + "px";
  }, [inputValue]);

  useEffect(() => {
    if (!rateLimitState?.seconds) return;
    const timer = window.setTimeout(() => {
      setRateLimitState(
        (previous) =>
          previous && {
            ...previous,
            seconds: Math.max(0, previous.seconds - 1),
          },
      );
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [rateLimitState]);

  // Allow Escape to minimize cleanly when expanded.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.isComposing &&
        !event.defaultPrevented
      ) {
        closePanel("minimized");
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [closePanel]);

  // Abort in-flight request, stop voice input, and clear copy timer on unmount.
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      try {
        if (recognitionRef.current?.abort) {
          recognitionRef.current.abort();
        } else {
          recognitionRef.current?.stop();
        }
      } catch {
        // Ignore cleanup errors.
      }
      recognitionRef.current = null;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const stopVoiceRecognition = useCallback(() => {
    const activeRecognition = recognitionRef.current;
    recognitionRef.current = null;
    if (activeRecognition) {
      try {
        activeRecognition.stop();
      } catch {
        // Ignore stop errors from inactive recognition sessions.
      }
    }
    setIsListening(false);
  }, []);

  const toggleVoiceInput = useCallback(() => {
    if (isSending) return;
    if (isListening) {
      stopVoiceRecognition();
      return;
    }

    const Ctor = getAssistantSpeechRecognitionCtor(
      speechService,
      selectedChildIdForRequest,
    );
    if (!Ctor) {
      return;
    }

    speakGenRef.current += 1;
    speechPlayer.stop();
    setSpeakingMessageId(null);

    try {
      const recognition = new Ctor();
      recognition.lang = resolveSpeechRecognitionLang(locale);
      recognition.interimResults = true;
      recognition.continuous = false;
      voiceBaseInputRef.current = inputValue.trim();

      recognition.onresult = (event) => {
        if (recognitionRef.current !== recognition || !mountedRef.current)
          return;
        const results = event.results;
        if (!results || typeof results.length !== "number") {
          return;
        }
        const parts: string[] = [];
        for (let idx = 0; idx < results.length; idx += 1) {
          const transcript = results[idx]?.[0]?.transcript?.trim();
          if (transcript) {
            parts.push(transcript);
          }
        }
        const spoken = parts.join(" ").trim();
        if (!spoken) return;
        const base = voiceBaseInputRef.current;
        const nextText = base ? `${base} ${spoken}` : spoken;
        setInputValue(nextText.slice(0, 800));
      };

      recognition.onerror = () => {
        if (recognitionRef.current !== recognition) return;
        recognitionRef.current = null;
        if (mountedRef.current) {
          setIsListening(false);
        }
      };

      recognition.onend = () => {
        if (recognitionRef.current !== recognition) return;
        recognitionRef.current = null;
        if (mountedRef.current) {
          setIsListening(false);
        }
      };

      recognitionRef.current = recognition;
      setIsListening(true);
      recognition.start();
    } catch {
      recognitionRef.current = null;
      setIsListening(false);
    }
  }, [
    inputValue,
    isListening,
    isSending,
    locale,
    selectedChildIdForRequest,
    speechPlayer,
    speechService,
    setInputValue,
    stopVoiceRecognition,
  ]);

  const activeSpeakingMessageId = speechPlayer.isPlaying
    ? speakingMessageId
    : null;

  const stopAssistantSpeech = useCallback(() => {
    speakGenRef.current += 1;
    speechPlayer.stop();
    setSpeakingMessageId(null);
  }, [speechPlayer]);

  const handleToggleSpeakMessage = useCallback(
    async (messageId: string, content: string) => {
      if (speakingMessageId === messageId && speechPlayer.isPlaying) {
        stopAssistantSpeech();
        return;
      }
      stopVoiceRecognition();
      const gen = ++speakGenRef.current;
      speechPlayer.stop();
      const spoken = formatAssistantReplyForSpeech(content);
      if (!spoken) {
        setSpeakingMessageId(null);
        return;
      }
      if (
        effectiveRoleScope === "parent" &&
        hasValidSelectedChild(effectiveChildContext) &&
        !getActiveSessionVoiceLock()
      ) {
        hydrateTeacherVoiceFromChildProfile(
          effectiveChildContext.selectedChild,
        );
      }
      setSpeakingMessageId(messageId);
      try {
        await speechPlayer.play(spoken, {
          coaching: true,
          cacheScope: "COACHING",
          isPrivateBook: false,
        });
      } catch {
        // Ignore TTS interruption / abort errors.
      } finally {
        if (mountedRef.current && speakGenRef.current === gen) {
          setSpeakingMessageId(null);
        }
      }
    },
    [
      effectiveChildContext,
      effectiveRoleScope,
      speakingMessageId,
      speechPlayer,
      stopAssistantSpeech,
      stopVoiceRecognition,
    ],
  );

  const handleCopyMessage = useCallback(
    (messageId: string, content: string) => {
      try {
        const writePromise = navigator.clipboard?.writeText(content);
        if (writePromise && typeof writePromise.catch === "function") {
          void writePromise.catch(() => {
            // Ignore clipboard permission rejections.
          });
        }
      } catch {
        // Ignore unavailable clipboard API.
      }
      setCopiedMessageId(messageId);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) {
          setCopiedMessageId((current) =>
            current === messageId ? null : current,
          );
        }
      }, 2000);
    },
    [],
  );

  const handleMessageFeedback = useCallback(
    (messageId: string, feedback: "up" | "down") => {
      onMessagesChange((prev) =>
        prev.map((item) =>
          item.id === messageId ? { ...item, feedback } : item,
        ),
      );
    },
    [onMessagesChange],
  );

  const cycleBandwidthMode = useCallback(() => {
    const next = nextBandwidthPreference(bandwidthPref);
    writeStoredBandwidthPreference(next);
  }, [bandwidthPref]);

  const tierLabel = useCallback(
    (tier?: AssistantSourceTier, providerId?: string): string => {
      switch (tier) {
        case "cache":
          return t("common.assistant.tierCache");
        case "tier_0_kb":
          return t("common.assistant.tierKb");
        case "tier_1_cloud":
          if (providerId?.startsWith("groq")) {
            return t("common.assistant.tierCloudGroq");
          }
          return t("common.assistant.tierCloudGemini");
        case "tier_2_ollama":
          return t("common.assistant.tierOllama");
        case "tier_3_fallback":
          return t("common.assistant.tierFallback");
        case "offline":
        default:
          return t("common.assistant.tierOffline");
      }
    },
    [t],
  );

  const bandwidthChipLabel = useMemo(() => {
    if (!networkInfo.online) {
      return t("common.assistant.bandwidthOffline");
    }
    if (bandwidthPref === "low") {
      return t("common.assistant.bandwidthSaver");
    }
    if (bandwidthPref === "high") {
      return t("common.assistant.bandwidthFull");
    }
    if (effectiveBandwidth === "low") {
      return t("common.assistant.bandwidthAutoLow");
    }
    if (effectiveBandwidth === "medium") {
      return t("common.assistant.bandwidthAutoMedium");
    }
    return t("common.assistant.bandwidthAutoHigh");
  }, [bandwidthPref, effectiveBandwidth, networkInfo.online, t]);

  const addReply = useCallback(
    (result: AssistantChatResponse, question: PendingQuestion) => {
      const offer = isSafeAssistantNavigationHref(
        result.navigation_offer?.href,
        pathname,
        effectiveRoleScope,
      )
        ? result.navigation_offer
        : null;
      const isGuard =
        result.provider_id === "viread_scope_guard" ||
        result.provider_id === "viread_domain_guard";
      const isKb =
        result.provider_id === "viread_kb" &&
        (result.source_tier === "tier_0_kb" || result.source_tier === "cache");
      const botMessage: AssistantMessage = {
        id: "a-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
        role: "assistant",
        content: result.reply,
        messagePath: pathname,
        sourceTier: result.source_tier,
        providerId: result.provider_id,
        modelId: result.model_id,
        latencyMs: result.latency_ms,
        cached: result.cached,
        liveGrounded: Boolean(result.live_grounded),
        roleScope: effectiveRoleScope,
        quickActions: result.quick_actions.filter((action) =>
          isSafeAssistantQuickActionHref(
            action.href,
            pathname,
            effectiveRoleScope,
          ),
        ),
        suggestedPrompts: result.suggested_prompts,
        navigationOffer: offer,
        navigationDecision: offer ? "pending" : undefined,
        canDeepenWithAi: !question.forceLlm && isKb,
        canRetryOnline:
          !isGuard &&
          (result.source_tier === "offline" ||
            result.source_tier === "tier_3_fallback" ||
            result.provider_id === "viread_live_unavailable"),
        sourcePrompt: question.prompt,
      };
      onMessagesChange((prev) => [...prev.slice(-20), botMessage]);
    },
    [effectiveRoleScope, onMessagesChange, pathname],
  );

  const showQuickGuide = useCallback(
    (question: PendingQuestion) => {
      const result = resolveOfflineAssistantReply(
        question.prompt,
        pathname,
        locale,
        effectiveBandwidth,
        question.history,
      );
      addReply(result, question);
    },
    [addReply, effectiveBandwidth, locale, pathname],
  );

  const sendPrompt = useCallback(
    async (
      rawText: string,
      options?: {
        readonly forceLlm?: boolean;
        readonly clearInput?: boolean;
        readonly retryMessageId?: string;
        readonly retry?: PendingQuestion;
      },
    ) => {
      const trimmed = rawText.trim();
      if (
        !trimmed ||
        abortControllerRef.current ||
        isSending ||
        rateLimitState?.seconds
      )
        return;
      stopVoiceRecognition();
      stopAssistantSpeech();
      const forceLlm = options?.retry?.forceLlm ?? Boolean(options?.forceLlm);
      const skipUserEcho = Boolean(options?.retryMessageId || options?.retry);
      const history =
        options?.retry?.history ??
        (forceLlm && !assistantFollowUp(trimmed)
          ? []
          : buildAssistantHistory(
              messages,
              trimmed,
              effectiveBandwidth,
              options?.retryMessageId,
            ));
      const question: PendingQuestion = {
        prompt: trimmed,
        forceLlm,
        history,
        echoId: skipUserEcho
          ? undefined
          : "u-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
      };
      setRateLimitState(null);
      if (options?.clearInput) setInputValue("");
      if (question.echoId) {
        const userMessage: AssistantMessage = {
          id: question.echoId,
          role: "user",
          content: trimmed,
          messagePath: pathname,
        };
        onMessagesChange((prev) => [...prev.slice(-20), userMessage]);
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;
      pendingPromptRef.current = question;
      readingEarlierRef.current = false;
      setSendingElapsedSeconds(0);
      setSendingForceLlm(forceLlm);
      setIsSending(true);

      const isCurrent = () =>
        !controller.signal.aborted &&
        mountedRef.current &&
        latestRoleScopeRef.current === effectiveRoleScope &&
        (activeUserId === undefined ||
          latestUserIdRef.current === activeUserId);
      try {
        const result = await sendAssistantMessage(
          {
            message: trimmed,
            current_path: pathname,
            locale,
            bandwidth_profile: effectiveBandwidth,
            history,
            force_llm: forceLlm,
            selectedChildId: selectedChildIdForRequest,
          },
          { signal: controller.signal, online: networkInfo.online },
        );
        if (isCurrent()) addReply(result, question);
      } catch (error) {
        if (!isCurrent()) return;
        if (error instanceof AssistantRateLimitError) {
          setRateLimitState({
            question,
            seconds: Math.max(0, Math.ceil(error.retryAfterSeconds ?? 3)),
          });
        } else {
          showQuickGuide(question);
        }
      } finally {
        // A cancelled request may settle after another question has started.
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
          pendingPromptRef.current = null;
          setSendingElapsedSeconds(0);
          setSendingForceLlm(false);
          setIsSending(false);
        }
      }
    },
    [
      activeUserId,
      addReply,
      effectiveBandwidth,
      effectiveRoleScope,
      isSending,
      locale,
      messages,
      networkInfo.online,
      onMessagesChange,
      pathname,
      rateLimitState?.seconds,
      selectedChildIdForRequest,
      setInputValue,
      showQuickGuide,
      stopAssistantSpeech,
      stopVoiceRecognition,
    ],
  );

  const handleUseQuickGuideNow = useCallback(() => {
    const question = pendingPromptRef.current ?? rateLimitState?.question;
    if (!question) return;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    pendingPromptRef.current = null;
    setIsSending(false);
    setRateLimitState(null);
    showQuickGuide(question);
  }, [rateLimitState, showQuickGuide]);

  const changeGuideStep = useCallback(
    (id: string, stepIndex?: number) => {
      onMessagesChange((prev) =>
        prev.map((msg) => (msg.id === id ? { ...msg, stepIndex } : msg)),
      );
    },
    [onMessagesChange],
  );

  const updateMessageNavigation = useCallback(
    (
      messageId: string,
      decision: NonNullable<AssistantMessage["navigationDecision"]>,
      overrideOffer?: AssistantNavigationOffer,
      overrideScope?: AssistantRoleScope,
    ) => {
      onMessagesChange((prev) =>
        prev.map((item) =>
          item.id === messageId
            ? {
                ...item,
                ...(overrideOffer ? { navigationOffer: overrideOffer } : {}),
                ...(overrideScope ? { roleScope: overrideScope } : {}),
                navigationDecision: decision,
              }
            : item,
        ),
      );
    },
    [onMessagesChange],
  );

  const handleNavigationDecline = useCallback(
    (messageId: string) => {
      setCheckingChildMessageId((current) =>
        current === messageId ? null : current,
      );
      updateMessageNavigation(messageId, "declined");
    },
    [updateMessageNavigation],
  );

  const runNavigationGate = useCallback(
    async (
      messageId: string,
      offer: AssistantNavigationOffer,
      msgRoleScope: AssistantRoleScope | undefined,
      options?: {
        readonly readingExitConfirmed?: boolean;
        readonly forceRefresh?: boolean;
        readonly forcePicker?: boolean;
        readonly allowSamePath?: boolean;
        readonly overrideOffer?: AssistantNavigationOffer;
        readonly overrideScope?: AssistantRoleScope;
      },
    ) => {
      const scopeForGate = effectiveRoleScope;
      if (msgRoleScope && msgRoleScope !== effectiveRoleScope) {
        return;
      }
      const isHrefAllowed = options?.allowSamePath
        ? isSafeAssistantQuickActionHref(offer.href, pathname, scopeForGate)
        : isSafeAssistantNavigationHref(offer.href, pathname, scopeForGate);
      if (!isHrefAllowed) {
        return;
      }

      // 1. Reading-session safety check before leaving /reading/*.
      if (isReadingRoute && !options?.readingExitConfirmed) {
        updateMessageNavigation(
          messageId,
          "needs_reading_exit_confirm",
          options?.overrideOffer,
          options?.overrideScope,
        );
        return;
      }

      // 2. Child-selection gate for child-scoped parent destinations.
      const needsChildGate =
        effectiveRoleScope === "parent" &&
        scopeForGate === "parent" &&
        (Boolean(offer.requires_child_selection) ||
          requiresSelectedChildForHref(offer.href));

      if (needsChildGate) {
        if (options?.forcePicker) {
          updateMessageNavigation(
            messageId,
            "needs_child",
            options?.overrideOffer,
            options?.overrideScope,
          );
          if (!effectiveChildContext || effectiveChildContext.loadFailed) {
            setCheckingChildMessageId(messageId);
            await refreshChildContext(
              Boolean(effectiveChildContext?.loadFailed),
            );
            if (mountedRef.current) {
              setCheckingChildMessageId((current) =>
                current === messageId ? null : current,
              );
            }
          }
          return;
        }

        if (
          !options?.forceRefresh &&
          hasValidSelectedChild(effectiveChildContext)
        ) {
          updateMessageNavigation(
            messageId,
            "accepted",
            options?.overrideOffer,
            options?.overrideScope,
          );
          router.push(offer.href);
          return;
        }

        updateMessageNavigation(
          messageId,
          "needs_child",
          options?.overrideOffer,
          options?.overrideScope,
        );
        setCheckingChildMessageId(messageId);
        const freshCtx = await refreshChildContext(
          Boolean(options?.forceRefresh || effectiveChildContext?.loadFailed),
        );
        if (mountedRef.current) {
          setCheckingChildMessageId((current) =>
            current === messageId ? null : current,
          );
        }
        if (hasValidSelectedChild(freshCtx)) {
          updateMessageNavigation(messageId, "accepted");
          router.push(offer.href);
        }
        return;
      }

      updateMessageNavigation(
        messageId,
        "accepted",
        options?.overrideOffer,
        options?.overrideScope,
      );
      router.push(offer.href);
    },
    [
      effectiveChildContext,
      effectiveRoleScope,
      isReadingRoute,
      pathname,
      refreshChildContext,
      router,
      updateMessageNavigation,
    ],
  );

  const handleSelectChildForOffer = useCallback(
    (
      messageId: string,
      offer: AssistantNavigationOffer,
      msgRoleScope: AssistantRoleScope | undefined,
      child: ChildProfileDTO,
    ) => {
      if (
        effectiveRoleScope !== "parent" ||
        (msgRoleScope && msgRoleScope !== "parent")
      ) {
        return;
      }
      if (
        !isSafeAssistantQuickActionHref(offer.href, pathname, "parent") ||
        offer.href === "/admin" ||
        offer.href.startsWith("/admin/")
      ) {
        return;
      }

      const targetUserId = effectiveChildContext?.userId ?? child.parent_id;
      selectChildFromAssistant(targetUserId, child);
      setChildContext((prev) => {
        const existing = prev?.children ?? [];
        const hasChild = existing.some((item) => item.id === child.id);
        return {
          userId: targetUserId,
          selectedChildId: child.id,
          children: hasChild ? existing : [...existing, child],
          selectedChild: child,
          loadFailed: false,
        };
      });
      updateMessageNavigation(messageId, "accepted");
      router.push(offer.href);
    },
    [
      effectiveChildContext?.userId,
      effectiveRoleScope,
      pathname,
      router,
      updateMessageNavigation,
    ],
  );

  const handleOpenAuxiliaryPath = useCallback(
    (messageId: string, targetHref: string) => {
      updateMessageNavigation(messageId, "accepted");
      router.push(targetHref);
    },
    [router, updateMessageNavigation],
  );

  const handleQuickActionClick = useCallback(
    (
      event: MouseEvent<HTMLAnchorElement>,
      action: AssistantQuickAction,
      msg?: AssistantMessage,
    ) => {
      if (msg?.roleScope && msg.roleScope !== effectiveRoleScope) {
        event.preventDefault();
        return;
      }
      const actionScope = effectiveRoleScope;
      if (!isSafeAssistantQuickActionHref(action.href, pathname, actionScope)) {
        event.preventDefault();
        return;
      }

      const actionNeedsChild =
        actionScope === "parent" && requiresSelectedChildForHref(action.href);
      const shouldGateReading = isReadingRoute && action.href !== pathname;
      const shouldGateChild =
        actionNeedsChild && !hasValidSelectedChild(effectiveChildContext);

      if (!shouldGateReading && !shouldGateChild) {
        return;
      }

      event.preventDefault();
      const gateOffer: AssistantNavigationOffer = {
        label: action.label,
        href: action.href,
        requires_child_selection: actionNeedsChild,
      };

      if (msg) {
        void runNavigationGate(msg.id, gateOffer, msg.roleScope, {
          allowSamePath: true,
          overrideOffer: gateOffer,
          readingExitConfirmed: false,
        });
        return;
      }

      const gateMsgId = `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      onMessagesChange((prev) => [
        ...prev.slice(-20),
        {
          id: gateMsgId,
          role: "assistant",
          content: t("common.assistant.quickActionGateIntro", {
            label: action.label,
          }),
          messagePath: pathname,
          roleScope: effectiveRoleScope,
          navigationOffer: gateOffer,
          navigationDecision: "pending",
        },
      ]);
      void runNavigationGate(gateMsgId, gateOffer, effectiveRoleScope, {
        allowSamePath: true,
        readingExitConfirmed: false,
      });
    },
    [
      effectiveChildContext,
      effectiveRoleScope,
      isReadingRoute,
      onMessagesChange,
      pathname,
      runNavigationGate,
      t,
    ],
  );

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void sendPrompt(inputValue, { clearInput: true });
  }

  const clearConversation = useCallback(() => {
    stopVoiceRecognition();
    stopAssistantSpeech();
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    pendingPromptRef.current = null;
    if (onClearMessages) {
      onClearMessages();
    } else {
      onMessagesChange([]);
    }
    setRateLimitState(null);
    setSendingElapsedSeconds(0);
    setSendingForceLlm(false);
    setIsSending(false);
  }, [
    onClearMessages,
    onMessagesChange,
    stopAssistantSpeech,
    stopVoiceRecognition,
  ]);

  const hasFollowUps =
    lastMessage &&
    lastMessage.role === "assistant" &&
    (!lastMessage.roleScope || lastMessage.roleScope === effectiveRoleScope) &&
    lastMessage.messagePath === pathname &&
    (lastMessage.suggestedPrompts?.length ?? 0) > 0;
  const dashboardChild =
    pathname === "/dashboard" &&
    networkInfo.online &&
    hasValidSelectedChild(effectiveChildContext) &&
    effectiveChildContext.userId === activeUserId
      ? effectiveChildContext.selectedChild
      : null;
  const starterPrompts = dashboardChild
    ? locale === "vi"
      ? [
          "Hôm nay bé nên đọc gì?",
          "Bé hay sai từ nào?",
          "Tuần này bé đọc mấy buổi?",
        ]
      : [
          "What should my child read today?",
          "Which words does my child find difficult?",
          "How many sessions this week?",
        ]
    : pageGuide.prompts;
  const activeSuggestions = hasFollowUps
    ? lastMessage.suggestedPrompts!
    : starterPrompts;
  const sendDisabled = isSending || Boolean(rateLimitState?.seconds);
  const thinkingStatusText = !isSending
    ? ""
    : sendingForceLlm && sendingElapsedSeconds < 3
      ? t("common.assistant.thinkingDeep")
      : sendingElapsedSeconds < 2
        ? t("common.assistant.thinking")
        : sendingElapsedSeconds < 6
          ? t("common.assistant.thinkingConnectAi")
          : sendingElapsedSeconds < 12
            ? t("common.assistant.thinkingSynthesizing")
            : t("common.assistant.thinkingSlowReassure");

  return (
    <aside
      aria-label={t("common.assistant.panelAria")}
      className={cn(
        "fixed z-[46] flex w-[min(352px,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-[20px] border border-border bg-white shadow-[0_14px_50px_-12px_rgba(21,61,57,0.32),0_3px_10px_rgba(21,61,57,0.07)]",
        isReadingRoute
          ? "h-[min(360px,calc(100dvh-8.5rem))]"
          : hasBottomNav
            ? "h-[min(420px,calc(100dvh-7.5rem))] xl:h-[min(448px,calc(100dvh-6rem))]"
            : "h-[min(448px,calc(100dvh-6rem))]",
        panelPositionClass,
      )}
      data-testid="viread-assistant-panel"
      role="complementary"
    >
      {/* Compact Header */}
      <div className="shrink-0 bg-gradient-to-br from-primary to-primary-hover px-3 py-2.5 text-white">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <AssistantCircularAvatar
              showActiveDot={networkInfo.online}
              testId="viread-assistant-header-avatar"
            />
            <p className="truncate text-[14px] font-extrabold leading-tight">
              {t("common.assistant.title")}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              aria-label={t("common.assistant.bandwidthToggleAria", {
                mode: bandwidthChipLabel,
              })}
              className="inline-flex h-6 items-center gap-1 rounded-full bg-white/15 px-2 text-[10px] font-bold text-white transition-colors hover:bg-white/25 focus-visible:outline-2 focus-visible:outline-white"
              data-testid="viread-assistant-bandwidth-btn"
              onClick={cycleBandwidthMode}
              title={`${bandwidthChipLabel} · ${t("common.assistant.bandwidthTooltip")}`}
              type="button"
            >
              {!networkInfo.online ? (
                <WifiOff aria-hidden="true" className="size-3" />
              ) : effectiveBandwidth === "low" ? (
                <Zap aria-hidden="true" className="size-3" />
              ) : (
                <Wifi aria-hidden="true" className="size-3" />
              )}
              <span
                className={
                  messages.length
                    ? "sr-only"
                    : "max-w-[78px] truncate max-[365px]:sr-only"
                }
              >
                {bandwidthChipLabel}
              </span>
            </button>

            {messages.length > 0 ? (
              <button
                aria-label={t("common.assistant.clearAria")}
                className="flex size-6 items-center justify-center rounded-full text-white/85 transition-colors hover:bg-white/15 hover:text-white focus-visible:outline-2 focus-visible:outline-white"
                data-testid="viread-assistant-clear"
                onClick={clearConversation}
                title={t("common.assistant.clearTitle")}
                type="button"
              >
                <RotateCcw aria-hidden="true" className="size-3.5" />
              </button>
            ) : null}

            <button
              aria-label={t("common.assistant.hideButtonAria")}
              className="flex size-6 items-center justify-center rounded-full text-white/85 transition-colors hover:bg-white/15 hover:text-white focus-visible:outline-2 focus-visible:outline-white"
              data-testid="viread-assistant-hide"
              onClick={() => closePanel("hidden")}
              title={t("common.assistant.hideTooltip")}
              type="button"
            >
              <EyeOff aria-hidden="true" className="size-3.5" />
            </button>

            <button
              aria-label={t("common.assistant.minimizeAria")}
              className="flex size-6 items-center justify-center rounded-full text-white/85 transition-colors hover:bg-white/15 hover:text-white focus-visible:outline-2 focus-visible:outline-white"
              data-testid="viread-assistant-minimize"
              onClick={() => closePanel("minimized")}
              title={t("common.assistant.minimizeTitle")}
              type="button"
            >
              <Minus aria-hidden="true" className="size-3.5" />
            </button>
          </div>
        </div>

        <div className="mt-1.5 flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[10px] font-bold leading-none",
              effectiveRoleScope === "admin"
                ? "bg-amber-300/25 text-amber-50 ring-1 ring-amber-200/45"
                : effectiveRoleScope === "parent"
                  ? "bg-white/20 text-white"
                  : "bg-sky-200/25 text-white",
            )}
            data-testid="viread-assistant-role-badge"
          >
            {roleScopeBadgeLabel}
          </span>
          <span aria-hidden="true" className="text-[10px] text-white/55">
            ·
          </span>
          <p className="min-w-0 truncate text-[10.5px] font-medium leading-tight text-white/85">
            {pageGuide.title}
          </p>
        </div>
      </div>

      {/* Scrollable Compact Thread */}
      <div className="relative min-h-0 flex-1">
        <div
          aria-live="polite"
          className="h-full overflow-x-hidden overflow-y-auto overscroll-contain bg-cream text-[13px] leading-5 text-ink [overflow-wrap:anywhere] [scrollbar-width:thin]"
          data-testid="viread-assistant-thread"
          onScroll={syncScrollPosition}
          ref={scrollContainerRef}
          role="log"
        >
          <div className="space-y-3 px-3 py-3">
            {/* Welcome / Page Context Bubble */}
            {messages.length === 0 && (
              <div className="px-0.5">
                {dashboardChild && (
                  <p className="mb-1 flex items-center gap-1.5 text-[12px] font-bold text-primary-hover">
                    <UserCheck
                      aria-hidden="true"
                      className="size-3.5 shrink-0"
                    />
                    <span className="truncate">
                      {t("common.assistant.activeChildBadge", {
                        name: dashboardChild.alias,
                      })}
                    </span>
                  </p>
                )}
                <p className="text-[13px] font-semibold leading-5 text-ink">
                  {pageGuide.greeting}
                </p>
                {messages.length === 0 && pageGuide.actions.length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {pageGuide.actions
                      .filter((action) =>
                        isSafeAssistantQuickActionHref(
                          action.href,
                          pathname,
                          effectiveRoleScope,
                        ),
                      )
                      .slice(0, 2)
                      .map((action) => (
                        <Link
                          className="inline-flex min-h-7 items-center gap-1 rounded-full bg-sky/70 px-2.5 py-1 text-[12px] font-bold text-primary-hover transition-colors hover:bg-sky focus-visible:outline-2 focus-visible:outline-primary"
                          href={action.href}
                          key={action.href}
                          onClick={(event) =>
                            handleQuickActionClick(event, action)
                          }
                        >
                          <span>{action.label}</span>
                          <ArrowUpRight aria-hidden="true" className="size-3" />
                        </Link>
                      ))}
                  </div>
                ) : null}
              </div>
            )}

            {/* Conversation Messages */}
            {visibleMessages.map((msg, index) => {
              const isUser = msg.role === "user";
              if (
                !isUser &&
                msg.roleScope &&
                msg.roleScope !== effectiveRoleScope
              ) {
                return null;
              }
              const safeNavigationOffer =
                !isUser &&
                (isSafeAssistantNavigationHref(
                  msg.navigationOffer?.href,
                  pathname,
                  effectiveRoleScope,
                ) ||
                  ((msg.navigationDecision === "needs_child" ||
                    msg.navigationDecision === "needs_reading_exit_confirm") &&
                    isSafeAssistantQuickActionHref(
                      msg.navigationOffer?.href,
                      pathname,
                      effectiveRoleScope,
                    )))
                  ? msg.navigationOffer!
                  : null;
              const offerRequiresChild =
                Boolean(safeNavigationOffer) &&
                effectiveRoleScope === "parent" &&
                (Boolean(safeNavigationOffer?.requires_child_selection) ||
                  requiresSelectedChildForHref(safeNavigationOffer?.href));
              const activeChild =
                effectiveRoleScope === "parent" &&
                hasValidSelectedChild(effectiveChildContext)
                  ? effectiveChildContext.selectedChild
                  : null;
              const isCheckingChild = checkingChildMessageId === msg.id;

              return (
                <div
                  className={cn(
                    "flex flex-col",
                    isUser ? "items-end" : "items-start",
                  )}
                  key={msg.id}
                  ref={
                    index === messages.length - 1 ? latestMessageRef : undefined
                  }
                >
                  <div
                    className={cn(
                      "flex w-full items-start gap-2",
                      isUser ? "justify-end" : "justify-start",
                    )}
                  >
                    {!isUser ? (
                      <AssistantCircularAvatar
                        showActiveDot={
                          index === messages.length - 1 && !isSending
                        }
                        testId="viread-assistant-message-avatar"
                      />
                    ) : null}
                    <div
                      className={cn(
                        "min-w-0 max-w-[88%] rounded-2xl px-3 py-2.5 shadow-2xs",
                        isUser
                          ? "rounded-ee-sm bg-primary text-white"
                          : "rounded-ss-sm border border-border/80 bg-white text-ink",
                      )}
                    >
                      {isUser ? (
                        <p className="whitespace-pre-wrap break-words">
                          {msg.content}
                        </p>
                      ) : (
                        <>
                          {msg.liveGrounded ? (
                            <div className="mb-1.5">
                              <span
                                className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-700"
                                data-testid="viread-assistant-live-badge"
                              >
                                <span
                                  aria-hidden="true"
                                  className="size-1.5 rounded-full bg-emerald-500"
                                />
                                {effectiveRoleScope === "admin"
                                  ? t("common.assistant.liveAdminBadge")
                                  : t("common.assistant.liveParentBadge")}
                              </span>
                            </div>
                          ) : null}
                          <AssistantReply
                            content={msg.content}
                            messageId={msg.id}
                            stepIndex={msg.stepIndex}
                            onStepChange={changeGuideStep}
                          />
                        </>
                      )}

                      {safeNavigationOffer ? (
                        <div
                          className="mt-2 rounded-control border border-primary/25 bg-sky/35 p-2 text-[11.5px]"
                          data-testid="viread-assistant-nav-card"
                        >
                          <p className="font-bold text-ink">
                            {safeNavigationOffer.label}
                          </p>
                          <p className="mt-0.5 text-[11px] leading-4 text-muted">
                            {safeNavigationOffer.reason ||
                              t("common.assistant.navConfirmPrompt")}
                          </p>

                          {offerRequiresChild &&
                          msg.navigationDecision !== "accepted" &&
                          msg.navigationDecision !== "declined" ? (
                            activeChild ? (
                              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                <span
                                  className="inline-flex items-center gap-1 rounded-full border border-primary/25 bg-white px-2 py-0.5 text-[10.5px] font-bold text-primary-hover"
                                  data-testid="viread-assistant-active-child-badge"
                                >
                                  <UserCheck
                                    aria-hidden="true"
                                    className="size-3"
                                  />
                                  <span>
                                    {t("common.assistant.activeChildBadge", {
                                      name: activeChild.alias,
                                    })}
                                  </span>
                                </span>
                                {(effectiveChildContext?.children.length ??
                                  0) >= 2 &&
                                msg.navigationDecision !== "needs_child" ? (
                                  <button
                                    className="text-[10.5px] font-bold text-primary underline-offset-2 hover:underline"
                                    data-testid="viread-assistant-switch-child-trigger"
                                    onClick={() =>
                                      void runNavigationGate(
                                        msg.id,
                                        safeNavigationOffer,
                                        msg.roleScope,
                                        {
                                          readingExitConfirmed: !isReadingRoute,
                                          forcePicker: true,
                                        },
                                      )
                                    }
                                    type="button"
                                  >
                                    {t("common.assistant.switchChildLink")}
                                  </button>
                                ) : null}
                              </div>
                            ) : msg.navigationDecision !== "needs_child" ? (
                              <p
                                className="mt-1 text-[10.5px] font-semibold text-primary-hover"
                                data-testid="viread-assistant-child-required-notice"
                              >
                                {t("common.assistant.childRequiredNotice")}
                              </p>
                            ) : null
                          ) : null}

                          {msg.navigationDecision === "accepted" ? (
                            <p
                              className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-bold text-primary-hover"
                              data-testid="viread-assistant-nav-status"
                            >
                              <Check aria-hidden="true" className="size-3" />
                              <span>
                                {t("common.assistant.navConfirmedStatus")}
                              </span>
                            </p>
                          ) : msg.navigationDecision === "declined" ? (
                            <p
                              className="mt-1.5 text-[11px] font-medium text-muted"
                              data-testid="viread-assistant-nav-status"
                            >
                              {t("common.assistant.navDeclinedStatus")}
                            </p>
                          ) : msg.navigationDecision ===
                            "needs_reading_exit_confirm" ? (
                            <div
                              className="mt-2 space-y-1.5 border-t border-primary/15 pt-1.5"
                              data-testid="viread-assistant-reading-exit-confirm"
                            >
                              <p className="text-[11px] font-semibold text-ink">
                                {t("common.assistant.readingExitConfirmTitle")}
                              </p>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                  className="inline-flex items-center gap-1 rounded-full bg-primary px-3 py-1 text-[11px] font-bold text-white transition-colors hover:bg-primary-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                                  data-testid="viread-assistant-nav-confirm-exit"
                                  onClick={() =>
                                    void runNavigationGate(
                                      msg.id,
                                      safeNavigationOffer,
                                      msg.roleScope,
                                      { readingExitConfirmed: true },
                                    )
                                  }
                                  type="button"
                                >
                                  <Check
                                    aria-hidden="true"
                                    className="size-3"
                                  />
                                  <span>
                                    {t(
                                      "common.assistant.readingExitConfirmButton",
                                    )}
                                  </span>
                                </button>
                                <button
                                  className="inline-flex items-center gap-1 rounded-full border border-border bg-white px-3 py-1 text-[11px] font-semibold text-ink transition-colors hover:bg-canvas focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                                  data-testid="viread-assistant-nav-stay-reading"
                                  onClick={() =>
                                    handleNavigationDecline(msg.id)
                                  }
                                  type="button"
                                >
                                  <X aria-hidden="true" className="size-3" />
                                  <span>
                                    {t(
                                      "common.assistant.readingExitStayButton",
                                    )}
                                  </span>
                                </button>
                              </div>
                            </div>
                          ) : msg.navigationDecision === "needs_child" ? (
                            <div className="mt-2 space-y-1.5 border-t border-primary/15 pt-1.5">
                              {isCheckingChild ? (
                                <div
                                  className="flex items-center gap-1.5 py-1 text-[11px] font-semibold text-ink"
                                  data-testid="viread-assistant-child-loading"
                                  role="status"
                                >
                                  <Loader2
                                    aria-hidden="true"
                                    className="size-3.5 shrink-0 animate-spin text-primary"
                                  />
                                  <span>
                                    {t("common.assistant.childLoadingChecking")}
                                  </span>
                                </div>
                              ) : effectiveChildContext?.loadFailed ? (
                                <div
                                  className="space-y-1.5"
                                  data-testid="viread-assistant-child-load-failed"
                                >
                                  <p className="text-[11px] leading-4 text-ink">
                                    {t("common.assistant.childLoadFailedDesc")}
                                  </p>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <button
                                      className="inline-flex items-center gap-1 rounded-full bg-primary px-2.5 py-1 text-[11px] font-bold text-white transition-colors hover:bg-primary-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                                      data-testid="viread-assistant-child-retry"
                                      onClick={() =>
                                        void runNavigationGate(
                                          msg.id,
                                          safeNavigationOffer,
                                          msg.roleScope,
                                          {
                                            readingExitConfirmed: true,
                                            forceRefresh: true,
                                          },
                                        )
                                      }
                                      type="button"
                                    >
                                      <RotateCcw
                                        aria-hidden="true"
                                        className="size-3"
                                      />
                                      <span>
                                        {t("common.assistant.childRetryBtn")}
                                      </span>
                                    </button>
                                    <button
                                      className="inline-flex items-center gap-1 rounded-full border border-border bg-white px-2.5 py-1 text-[11px] font-semibold text-ink transition-colors hover:bg-canvas focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                                      data-testid="viread-assistant-go-dashboard-select"
                                      onClick={() =>
                                        handleOpenAuxiliaryPath(
                                          msg.id,
                                          "/dashboard?focus=child-selection",
                                        )
                                      }
                                      type="button"
                                    >
                                      <span>
                                        {t(
                                          "common.assistant.childGoDashboardSelect",
                                        )}
                                      </span>
                                    </button>
                                    <button
                                      className="inline-flex items-center gap-1 rounded-full border border-border bg-white px-2.5 py-1 text-[11px] font-semibold text-muted transition-colors hover:bg-canvas hover:text-ink"
                                      data-testid="viread-assistant-child-later"
                                      onClick={() =>
                                        handleNavigationDecline(msg.id)
                                      }
                                      type="button"
                                    >
                                      <span>
                                        {t("common.assistant.laterAction")}
                                      </span>
                                    </button>
                                  </div>
                                </div>
                              ) : (effectiveChildContext?.children.length ??
                                  0) === 0 ? (
                                <div
                                  className="space-y-1.5"
                                  data-testid="viread-assistant-child-empty"
                                >
                                  <p className="text-[11px] leading-4 text-ink">
                                    {t("common.assistant.childEmptyDesc")}
                                  </p>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <button
                                      className="inline-flex items-center gap-1 rounded-full bg-primary px-3 py-1 text-[11px] font-bold text-white transition-colors hover:bg-primary-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                                      data-testid="viread-assistant-create-child-btn"
                                      onClick={() =>
                                        handleOpenAuxiliaryPath(
                                          msg.id,
                                          "/children/new",
                                        )
                                      }
                                      type="button"
                                    >
                                      <UserPlus
                                        aria-hidden="true"
                                        className="size-3"
                                      />
                                      <span>
                                        {t("common.assistant.childCreateBtn")}
                                      </span>
                                    </button>
                                    <button
                                      className="inline-flex items-center gap-1 rounded-full border border-border bg-white px-2.5 py-1 text-[11px] font-semibold text-ink transition-colors hover:bg-canvas"
                                      data-testid="viread-assistant-child-later"
                                      onClick={() =>
                                        handleNavigationDecline(msg.id)
                                      }
                                      type="button"
                                    >
                                      <span>
                                        {t("common.assistant.laterAction")}
                                      </span>
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <div
                                  className="space-y-1.5"
                                  data-testid="viread-assistant-child-picker"
                                >
                                  <p className="text-[11px] font-bold text-ink">
                                    {t("common.assistant.childPickerPrompt")}
                                  </p>
                                  <div className="flex max-h-32 flex-col gap-1 overflow-y-auto pe-0.5">
                                    {effectiveChildContext!.children.map(
                                      (child) => {
                                        const isCurrent =
                                          effectiveChildContext?.selectedChildId ===
                                          child.id;
                                        return (
                                          <button
                                            className={cn(
                                              "flex w-full items-center justify-between gap-2 rounded-control border px-2.5 py-1.5 text-start text-[11px] font-bold transition-colors focus-visible:outline-2 focus-visible:outline-primary",
                                              isCurrent
                                                ? "border-primary bg-white text-primary-hover"
                                                : "border-primary/25 bg-white text-ink hover:border-primary hover:bg-sky/50",
                                            )}
                                            data-testid={`viread-assistant-select-child-${child.id}`}
                                            key={child.id}
                                            onClick={() =>
                                              handleSelectChildForOffer(
                                                msg.id,
                                                safeNavigationOffer,
                                                msg.roleScope,
                                                child,
                                              )
                                            }
                                            type="button"
                                          >
                                            <span className="truncate">
                                              {child.alias}
                                            </span>
                                            <span className="shrink-0 rounded-full bg-canvas px-2 py-0.5 text-[10px] font-semibold text-muted">
                                              {t(
                                                "common.assistant.childGradeLabel",
                                                {
                                                  grade: child.grade,
                                                },
                                              )}
                                            </span>
                                          </button>
                                        );
                                      },
                                    )}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                                    <button
                                      className="inline-flex items-center gap-1 rounded-full border border-border bg-white px-2.5 py-1 text-[10.5px] font-semibold text-ink transition-colors hover:bg-canvas"
                                      data-testid="viread-assistant-go-dashboard-select"
                                      onClick={() =>
                                        handleOpenAuxiliaryPath(
                                          msg.id,
                                          "/dashboard?focus=child-selection",
                                        )
                                      }
                                      type="button"
                                    >
                                      <span>
                                        {t(
                                          "common.assistant.childGoDashboardSelect",
                                        )}
                                      </span>
                                    </button>
                                    <button
                                      className="inline-flex items-center gap-1 rounded-full border border-border bg-white px-2.5 py-1 text-[10.5px] font-semibold text-muted transition-colors hover:bg-canvas hover:text-ink"
                                      data-testid="viread-assistant-child-later"
                                      onClick={() =>
                                        handleNavigationDecline(msg.id)
                                      }
                                      type="button"
                                    >
                                      <span>
                                        {t("common.assistant.laterAction")}
                                      </span>
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          ) : (
                            <div className="mt-2 flex flex-wrap items-center gap-1.5">
                              <button
                                className="inline-flex items-center gap-1 rounded-full bg-primary px-3 py-1 text-[11px] font-bold text-white transition-colors hover:bg-primary-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                                data-testid="viread-assistant-nav-yes"
                                onClick={() =>
                                  void runNavigationGate(
                                    msg.id,
                                    safeNavigationOffer,
                                    msg.roleScope,
                                    { readingExitConfirmed: false },
                                  )
                                }
                                type="button"
                              >
                                <Check aria-hidden="true" className="size-3" />
                                <span>
                                  {t("common.assistant.navConfirmYes")}
                                </span>
                              </button>
                              <button
                                className="inline-flex items-center gap-1 rounded-full border border-border bg-white px-3 py-1 text-[11px] font-semibold text-ink transition-colors hover:bg-canvas focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                                data-testid="viread-assistant-nav-no"
                                onClick={() => handleNavigationDecline(msg.id)}
                                type="button"
                              >
                                <X aria-hidden="true" className="size-3" />
                                <span>
                                  {t("common.assistant.navConfirmNo")}
                                </span>
                              </button>
                            </div>
                          )}
                        </div>
                      ) : null}

                      {(() => {
                        const safeActions = !isUser
                          ? (msg.quickActions ?? []).filter(
                              (action) =>
                                action.href !== safeNavigationOffer?.href &&
                                isSafeAssistantQuickActionHref(
                                  action.href,
                                  pathname,
                                  effectiveRoleScope,
                                ),
                            )
                          : [];
                        if (safeActions.length === 0) return null;
                        return (
                          <div className="mt-2 flex flex-wrap gap-1 border-t border-border/60 pt-1.5">
                            {safeActions.map((action) => (
                              <Link
                                className="inline-flex items-center gap-1 rounded-full border border-primary/20 bg-sky/60 px-2 py-0.5 text-[11px] font-bold text-primary-hover transition-colors hover:bg-sky"
                                href={action.href}
                                key={action.href}
                                onClick={(event) =>
                                  handleQuickActionClick(event, action, msg)
                                }
                              >
                                <span>{action.label}</span>
                                <ArrowUpRight
                                  aria-hidden="true"
                                  className="size-3"
                                />
                              </Link>
                            ))}
                          </div>
                        );
                      })()}
                    </div>
                  </div>

                  {!isUser ? (
                    <div className="mt-1 flex flex-wrap items-center gap-2 ps-9 text-[10px] text-muted">
                      {msg.sourceTier ? (
                        <span data-testid="viread-assistant-source-meta">
                          {tierLabel(msg.sourceTier, msg.providerId)}
                          {typeof msg.latencyMs === "number"
                            ? ` · ${formatLatency(msg.latencyMs)}`
                            : ""}
                        </span>
                      ) : null}

                      <button
                        aria-label={
                          activeSpeakingMessageId === msg.id
                            ? t("common.assistant.stopSpeaking")
                            : t("common.assistant.speakReply")
                        }
                        aria-pressed={activeSpeakingMessageId === msg.id}
                        className={cn(
                          "inline-flex items-center gap-0.5 rounded px-1 py-0.5 font-semibold transition-colors hover:bg-white hover:text-ink focus-visible:outline-2 focus-visible:outline-primary",
                          activeSpeakingMessageId === msg.id
                            ? "bg-primary/10 text-primary"
                            : "text-muted",
                        )}
                        data-testid="viread-assistant-speak-btn"
                        onClick={() =>
                          void handleToggleSpeakMessage(msg.id, msg.content)
                        }
                        title={
                          activeSpeakingMessageId === msg.id
                            ? t("common.assistant.stopSpeaking")
                            : t("common.assistant.speakReply")
                        }
                        type="button"
                      >
                        {activeSpeakingMessageId === msg.id ? (
                          <>
                            <Square aria-hidden="true" className="size-2.5" />
                            <span>{t("common.assistant.stopSpeaking")}</span>
                          </>
                        ) : (
                          <>
                            <Volume2 aria-hidden="true" className="size-2.5" />
                            <span>{t("common.assistant.speakReply")}</span>
                          </>
                        )}
                      </button>

                      <button
                        aria-label={
                          copiedMessageId === msg.id
                            ? t("common.assistant.copiedReply")
                            : t("common.assistant.copyReply")
                        }
                        className={cn(
                          "inline-flex items-center gap-0.5 rounded px-1 py-0.5 font-semibold transition-colors hover:bg-white hover:text-ink focus-visible:outline-2 focus-visible:outline-primary",
                          copiedMessageId === msg.id
                            ? "text-emerald-700"
                            : "text-muted",
                        )}
                        data-testid="viread-assistant-copy-btn"
                        onClick={() => handleCopyMessage(msg.id, msg.content)}
                        title={
                          copiedMessageId === msg.id
                            ? t("common.assistant.copiedReply")
                            : t("common.assistant.copyReply")
                        }
                        type="button"
                      >
                        {copiedMessageId === msg.id ? (
                          <>
                            <Check aria-hidden="true" className="size-2.5" />
                            <span>{t("common.assistant.copiedReply")}</span>
                          </>
                        ) : (
                          <Copy aria-hidden="true" className="size-2.5" />
                        )}
                      </button>

                      <div className="inline-flex items-center gap-1">
                        <button
                          aria-label={t("common.assistant.feedbackHelpful")}
                          aria-pressed={msg.feedback === "up"}
                          className={cn(
                            "inline-flex items-center justify-center rounded p-0.5 transition-colors hover:bg-white hover:text-ink focus-visible:outline-2 focus-visible:outline-primary",
                            msg.feedback === "up"
                              ? "bg-emerald-50 text-emerald-700"
                              : "text-muted",
                          )}
                          data-testid="viread-assistant-feedback-up"
                          onClick={() => handleMessageFeedback(msg.id, "up")}
                          title={t("common.assistant.feedbackHelpful")}
                          type="button"
                        >
                          <ThumbsUp aria-hidden="true" className="size-2.5" />
                        </button>
                        <button
                          aria-label={t("common.assistant.feedbackNotHelpful")}
                          aria-pressed={msg.feedback === "down"}
                          className={cn(
                            "inline-flex items-center justify-center rounded p-0.5 transition-colors hover:bg-white hover:text-ink focus-visible:outline-2 focus-visible:outline-primary",
                            msg.feedback === "down"
                              ? "bg-amber-50 text-amber-700"
                              : "text-muted",
                          )}
                          data-testid="viread-assistant-feedback-down"
                          onClick={() => handleMessageFeedback(msg.id, "down")}
                          title={t("common.assistant.feedbackNotHelpful")}
                          type="button"
                        >
                          <ThumbsDown aria-hidden="true" className="size-2.5" />
                        </button>
                        {msg.feedback === "up" ? (
                          <span className="font-semibold text-emerald-700">
                            {t("common.assistant.feedbackThanks")}
                          </span>
                        ) : null}
                      </div>

                      {msg.sourcePrompt &&
                      networkInfo.online &&
                      msg.providerId !== "viread_scope_guard" &&
                      msg.providerId !== "viread_domain_guard" &&
                      msg.providerId !== "viread_live_unavailable" &&
                      msg.providerId !== "viread_page_guide" &&
                      (msg.canDeepenWithAi || msg.feedback === "down") ? (
                        <button
                          className="inline-flex items-center gap-0.5 font-bold text-primary underline-offset-2 hover:underline disabled:opacity-50"
                          disabled={sendDisabled}
                          onClick={() =>
                            void sendPrompt(msg.sourcePrompt!, {
                              forceLlm: true,
                              retryMessageId: msg.id,
                            })
                          }
                          type="button"
                        >
                          <Sparkles aria-hidden="true" className="size-2.5" />
                          {t("common.assistant.askAiDeeper")}
                        </button>
                      ) : null}
                      {networkInfo.online &&
                      msg.canRetryOnline &&
                      msg.sourcePrompt ? (
                        <button
                          className="inline-flex items-center gap-0.5 font-bold text-primary underline-offset-2 hover:underline disabled:opacity-50"
                          data-testid="viread-assistant-retry-ai"
                          disabled={sendDisabled}
                          onClick={() =>
                            void sendPrompt(msg.sourcePrompt!, {
                              retryMessageId: msg.id,
                            })
                          }
                          type="button"
                        >
                          <RotateCcw aria-hidden="true" className="size-2.5" />
                          {t("common.assistant.retryTurn")}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}

            {isSending && (
              <div
                aria-busy="true"
                aria-live="polite"
                className="viread-messenger-typing-row flex flex-col items-start gap-1"
                data-testid="viread-assistant-loading-card"
                role="status"
              >
                <div className="flex items-end gap-2">
                  <AssistantCircularAvatar
                    showActiveDot
                    testId="viread-assistant-typing-avatar"
                  />
                  <div
                    className="inline-flex min-h-[34px] items-center gap-1.5 rounded-2xl rounded-es-sm border border-border/75 bg-[#EEF2F6] px-3.5 py-2.5 shadow-2xs"
                    data-testid="viread-assistant-typing-bubble"
                  >
                    <span
                      aria-hidden="true"
                      className="viread-messenger-dot viread-messenger-dot-1"
                      data-testid="viread-assistant-typing-dot"
                    />
                    <span
                      aria-hidden="true"
                      className="viread-messenger-dot viread-messenger-dot-2"
                      data-testid="viread-assistant-typing-dot"
                    />
                    <span
                      aria-hidden="true"
                      className="viread-messenger-dot viread-messenger-dot-3"
                      data-testid="viread-assistant-typing-dot"
                    />
                    <span className="sr-only">{thinkingStatusText}</span>
                  </div>
                </div>
                <div className="flex w-full items-center justify-between gap-2 ps-9 text-[10.5px] text-muted">
                  <span className="min-w-0 truncate font-medium">
                    {thinkingStatusText}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {sendingElapsedSeconds >= 1 ? (
                      <span
                        className="rounded-full bg-canvas px-1.5 py-0.5 text-[10px] font-bold text-muted"
                        data-testid="viread-assistant-elapsed"
                      >
                        {t("common.assistant.elapsedSeconds", {
                          seconds: sendingElapsedSeconds,
                        })}
                      </span>
                    ) : null}
                    <button
                      aria-label={t("common.assistant.cancelAria")}
                      className="rounded-full border border-border bg-white px-2 py-0.5 text-[10px] font-bold text-ink transition-colors hover:bg-canvas focus-visible:outline-2 focus-visible:outline-primary"
                      data-testid="viread-assistant-cancel"
                      onClick={() => {
                        handleCancelSending();
                        inputRef.current?.focus({ preventScroll: true });
                      }}
                      type="button"
                    >
                      {t("common.assistant.cancelRequest")}
                    </button>
                  </div>
                </div>
                {sendingElapsedSeconds >= 4 && (
                  <button
                    className="ms-9 rounded-full border border-border bg-white px-2.5 py-1 text-[11px] font-bold text-primary-hover hover:bg-sky focus-visible:outline-2 focus-visible:outline-primary"
                    onClick={handleUseQuickGuideNow}
                    type="button"
                  >
                    {t("common.assistant.useQuickGuideNow")}
                  </button>
                )}
              </div>
            )}

            {rateLimitState ? (
              <div
                className={cn(
                  "space-y-1.5 rounded-control border px-2.5 py-2 text-[11px]",
                  rateLimitState.seconds
                    ? "border-danger/30 bg-danger-surface"
                    : "border-border bg-white",
                )}
                data-testid="viread-assistant-rate-limit"
                role="status"
              >
                {rateLimitState.seconds > 0 && (
                  <p className="font-semibold text-danger">
                    {t("common.assistant.rateLimitedWait", {
                      seconds: rateLimitState.seconds,
                    })}
                  </p>
                )}
                <div className="flex flex-wrap gap-1.5">
                  <button
                    className="rounded-full border border-primary/30 bg-white px-2.5 py-1 text-[11px] font-bold text-primary-hover transition-colors hover:bg-sky disabled:opacity-50"
                    disabled={sendDisabled}
                    onClick={() =>
                      void sendPrompt(rateLimitState.question.prompt, {
                        retry: rateLimitState.question,
                      })
                    }
                    type="button"
                  >
                    {t("common.assistant.retryTurn")}
                  </button>
                  <button
                    className="rounded-full border border-border bg-white px-2.5 py-0.5 text-[10px] font-bold text-ink transition-colors hover:bg-canvas"
                    onClick={handleUseQuickGuideNow}
                    type="button"
                  >
                    {t("common.assistant.useQuickGuideNow")}
                  </button>
                </div>
              </div>
            ) : null}

            {/* Contextual Quick Suggestion Chips */}
            {!isSending && !rateLimitState && activeSuggestions.length > 0 ? (
              <div className="space-y-1.5">
                <p className="flex items-center gap-1.5 px-0.5 text-[11px] font-extrabold text-muted">
                  <Sparkles
                    aria-hidden="true"
                    className="size-3.5 text-primary"
                  />
                  {t(
                    hasFollowUps
                      ? "common.assistant.followUps"
                      : "common.assistant.quickGuidesLabel",
                  )}
                </p>
                <div className="grid gap-1.5">
                  {[...new Set(activeSuggestions)].slice(0, 3).map((prompt) => (
                    <button
                      className="flex min-h-9 w-full items-center justify-between gap-2 rounded-xl border border-border/90 bg-white px-3 py-2 text-start text-[12px] font-bold leading-4 text-ink transition-colors hover:border-primary/40 hover:bg-sky/50 hover:text-primary-hover focus-visible:outline-2 focus-visible:outline-primary"
                      key={prompt}
                      onClick={() => void sendPrompt(prompt)}
                      type="button"
                    >
                      <span>{prompt}</span>
                      <ChevronRight
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-primary viread-rtl-flip"
                      />
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </div>
        {showJump && (
          <button
            aria-label={t("common.assistant.latestMessage")}
            className="absolute bottom-2 start-2.5 grid size-8 place-items-center rounded-full border border-border bg-white text-primary shadow-md hover:bg-sky focus-visible:outline-2 focus-visible:outline-primary"
            onClick={jumpToLatest}
            title={t("common.assistant.latestMessage")}
            type="button"
          >
            <ArrowDown aria-hidden="true" className="size-4" />
          </button>
        )}
      </div>

      {/* Compact Input Bar */}
      <form
        className="flex shrink-0 items-end gap-1.5 border-t border-border bg-white px-2.5 py-2.5"
        onSubmit={handleFormSubmit}
      >
        <div className="min-w-0 flex-1 rounded-[17px] border border-border bg-surface-subtle focus-within:border-primary focus-within:bg-white focus-within:ring-2 focus-within:ring-primary/25">
          <textarea
            aria-label={t("common.assistant.inputAria")}
            className="block min-h-8 w-full resize-none rounded-[inherit] bg-transparent px-3 py-1.5 text-[13px] leading-5 text-ink placeholder:text-muted/85 focus-visible:outline-none!"
            enterKeyHint="send"
            rows={1}
            maxLength={800}
            onChange={(event) => setInputValue(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing &&
                event.keyCode !== 229
              ) {
                event.preventDefault();
                if (!event.repeat && !sendDisabled)
                  event.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder={
              isSending
                ? t("common.assistant.inputWaitingPlaceholder")
                : isListening
                  ? t("common.assistant.voiceListening")
                  : t("common.assistant.inputPlaceholder")
            }
            ref={inputRef}
            value={inputValue}
          />
          {inputValue.length >= 700 && (
            <p className="px-3 pb-1 text-end text-[10px] font-semibold tabular-nums text-muted">
              {inputValue.length}/800
            </p>
          )}
        </div>
        {speechSupported ? (
          <button
            aria-label={
              isListening
                ? t("common.assistant.voiceStopAria")
                : t("common.assistant.voiceStartAria")
            }
            aria-pressed={isListening}
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-full border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-45",
              isListening
                ? "animate-pulse border-rose-300 bg-rose-50 text-rose-600"
                : "border-border bg-canvas/60 text-muted hover:border-primary/40 hover:text-ink",
            )}
            data-testid="viread-assistant-voice-btn"
            disabled={isSending}
            onClick={toggleVoiceInput}
            title={
              isListening
                ? t("common.assistant.voiceListening")
                : t("common.assistant.voiceStartAria")
            }
            type="button"
          >
            {isListening ? (
              <MicOff aria-hidden="true" className="size-3.5" />
            ) : (
              <Mic aria-hidden="true" className="size-3.5" />
            )}
          </button>
        ) : null}
        <button
          aria-label={t("common.assistant.sendAria")}
          className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-white transition-colors hover:bg-primary-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-45"
          disabled={sendDisabled || !inputValue.trim()}
          type="submit"
        >
          <SendHorizontal
            aria-hidden="true"
            className="size-3.5 viread-rtl-flip"
          />
        </button>
      </form>
    </aside>
  );
}
