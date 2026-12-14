"use client";

import Image from "next/image";
import Link from "next/link";
import {
  ArrowRight,
  BookHeart,
  ChevronDown,
  Coffee,
  HelpCircle,
  Play,
  Volume2,
} from "lucide-react";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { FiveMinuteTrainCtaCard } from "@/components/adaptive/five-minute-train-cta-card";
import { AiProgressBar } from "@/components/common/ai-progress-bar";
import { Button, ButtonLink } from "@/components/common/button";
import { ActivityIllustration } from "@/components/entertainment/activity-illustration";
import { AppServicesContext } from "@/components/providers/app-services-provider";
import {
  AppStoreContext,
  areEquivalentChildProfiles,
} from "@/components/providers/app-store-provider";
import { VocabularyNotebookDrawer } from "@/components/reading/vocabulary-notebook-drawer";
import { useAiProgress } from "@/hooks/use-ai-progress";
import { useEntertainmentPreferences } from "@/hooks/use-entertainment-preferences";
import { useTranslations } from "@/hooks/use-i18n";
import { useSpeechPlayer } from "@/hooks/use-speech-player";
import { useTeacherPersona } from "@/hooks/use-teacher-persona";
import { useValidatedSelectedChild } from "@/hooks/use-validated-selected-child";
import { createAdaptiveLearningService } from "@/lib/api/adaptive-learning-service";
import { createChildService } from "@/lib/api/child-service";
import {
  createVocabularyNotebookService,
  type VocabularyNotebookListDTO,
  type VocabularyNotebookService,
} from "@/lib/api/vocabulary-notebook-service";
import { appendAutoplayParam } from "@/lib/entertainment/autopilot";
import { hydrateTeacherVoiceFromChildProfile } from "@/lib/reading/session-voice-lock";
import { adaptTextToTeacherPersona } from "@/lib/reading/voice-persona";
import { preloadReadingVoiceEngines } from "@/lib/reading/voice-preloader";
import { cn } from "@/lib/utils/cn";
import { useWordGlossaryTranslations } from "@/messages/features/word_glossary";
import type {
  CrossGameRecommendationDTO,
  EntertainmentRecommendationsDTO,
  GameKey,
} from "@/types/adaptive-learning";
import type { ChildProfileDTO } from "@/types/child";

interface Props {
  readonly initialRecommendations?: EntertainmentRecommendationsDTO | null;
  readonly vocabularyService?: VocabularyNotebookService;
}

const ONBOARDING_STEP_KEYS = [
  {
    titleKey: "hub.onboardingStep1Title",
    bodyKey: "hub.onboardingStep1Body",
  },
  {
    titleKey: "hub.onboardingStep2Title",
    bodyKey: "hub.onboardingStep2Body",
  },
  {
    titleKey: "hub.onboardingStep3Title",
    bodyKey: "hub.onboardingStep3Body",
  },
] as const;

function HubSelectedChildSync({
  onChildReady,
}: {
  readonly onChildReady: (child: ChildProfileDTO) => void;
}) {
  const { state } = useValidatedSelectedChild();
  const readyChild = state.status === "ready" ? state.child : null;

  useEffect(() => {
    if (readyChild) {
      onChildReady(readyChild);
    }
  }, [onChildReady, readyChild]);

  return null;
}

export function EntertainmentScreen({
  initialRecommendations = null,
  vocabularyService,
}: Props = {}) {
  const tRaw = useTranslations("entertainment");
  const tDifficultWords = useTranslations("difficultWords");
  const tGlossary = useWordGlossaryTranslations();
  const resolvedVocabService = useMemo(
    () => vocabularyService ?? createVocabularyNotebookService(),
    [vocabularyService],
  );
  const teacherPersona = useTeacherPersona();
  const t = useCallback(
    (
      key: string,
      params?: Record<string, string | number>,
      defaultValue?: string,
    ) =>
      adaptTextToTeacherPersona(
        tRaw(key, params, defaultValue),
        teacherPersona.gender,
      ),
    [tRaw, teacherPersona.gender],
  );
  const tCommon = useTranslations("common");
  const childSelectId = useId();
  const appStore = useContext(AppStoreContext);
  const appStoreRef = useRef(appStore);
  const hasAppStore = appStore !== null;
  const appServices = useContext(AppServicesContext);

  useEffect(() => {
    appStoreRef.current = appStore;
  }, [appStore]);
  const speechPlayer = useSpeechPlayer();
  const speechPlayerRef = useRef(speechPlayer);
  const { reducedMotion, calmSound, autoPlayFlow, autopilotEnabled } =
    useEntertainmentPreferences();

  useEffect(() => {
    speechPlayerRef.current = speechPlayer;
  }, [speechPlayer]);

  useEffect(() => {
    preloadReadingVoiceEngines();
    return () => {
      speechPlayerRef.current.stop();
    };
  }, []);

  function handleSpeakFocusWord(word: string) {
    const cleaned = word.trim();
    if (!cleaned || !calmSound) return;
    void speechPlayer
      .play(cleaned, {
        wordSample: true,
        bypassSessionLock: true,
      })
      .catch(() => undefined);
  }

  const [childrenList, setChildrenList] = useState<readonly ChildProfileDTO[]>(
    [],
  );
  const [validatedChild, setValidatedChild] = useState<ChildProfileDTO | null>(
    null,
  );
  const [fallbackChildId, setFallbackChildId] = useState<string | null>(null);
  const [fetchedRecommendations, setFetchedRecommendations] =
    useState<EntertainmentRecommendationsDTO | null>(null);
  const [loadingRecsForChildId, setLoadingRecsForChildId] = useState<
    string | null
  >(null);
  const [notebookData, setNotebookData] =
    useState<VocabularyNotebookListDTO | null>(null);
  const [notebookDrawerOpen, setNotebookDrawerOpen] = useState(false);

  const [showOnboarding, setShowOnboarding] = useState(false);
  const [onboardingStep, setOnboardingStep] = useState(0);
  const activeChildId =
    appStore?.selectedChildId ??
    validatedChild?.id ??
    fallbackChildId ??
    initialRecommendations?.child_id ??
    null;

  const handleValidatedChildReady = useCallback((child: ChildProfileDTO) => {
    setValidatedChild((current) =>
      areEquivalentChildProfiles(current, child) ? current : child,
    );
  }, []);

  const hasInitialRecommendations = initialRecommendations !== null;

  useEffect(() => {
    let active = true;
    const childService = appServices?.childService ?? createChildService();

    async function loadChildren() {
      try {
        const children = await childService.list();
        if (!active) return;
        setChildrenList(children);
        if (!children.length) return;
        const store = appStoreRef.current;
        const currentSelected = store?.selectedChildId ?? null;
        if (currentSelected) {
          const matchedSelected =
            children.find((item) => item.id === currentSelected) ?? null;
          if (matchedSelected) {
            store?.setValidatedSelectedChild(matchedSelected);
            hydrateTeacherVoiceFromChildProfile(matchedSelected);
          }
          return;
        }
        if (store) {
          store.selectChild(children[0].id);
          store.setValidatedSelectedChild(children[0]);
          hydrateTeacherVoiceFromChildProfile(children[0]);
        } else if (!hasInitialRecommendations) {
          setFallbackChildId(children[0].id);
          hydrateTeacherVoiceFromChildProfile(children[0]);
        }
      } catch {
        // Gracefully remain in calm static child-first hub when unauthenticated or offline.
      }
    }

    void loadChildren();
    return () => {
      active = false;
    };
  }, [appServices?.childService, hasAppStore, hasInitialRecommendations]);

  useEffect(() => {
    const targetChildId = appStore?.selectedChildId ?? fallbackChildId;
    if (!targetChildId) return;
    if (
      initialRecommendations &&
      initialRecommendations.child_id === targetChildId
    ) {
      return;
    }

    let active = true;
    async function loadAdaptiveRecommendations(childId: string) {
      setLoadingRecsForChildId(childId);
      try {
        const recs = await createAdaptiveLearningService().getRecommendations(
          childId,
          teacherPersona.gender,
        );
        if (active) {
          setFetchedRecommendations(recs);
        }
      } catch {
        // Gracefully keep static child-first hub if adaptive recommendations are unavailable.
      } finally {
        if (active) {
          setLoadingRecsForChildId((current) =>
            current === childId ? null : current,
          );
        }
      }
    }

    void loadAdaptiveRecommendations(targetChildId);
    return () => {
      active = false;
    };
  }, [
    appStore?.selectedChildId,
    fallbackChildId,
    initialRecommendations,
    teacherPersona.gender,
  ]);

  useEffect(() => {
    if (!activeChildId) return;
    const childId = activeChildId;
    let active = true;
    let controller: AbortController | null = null;

    const refreshOnReturn = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      controller?.abort();
      const nextController = new AbortController();
      controller = nextController;
      void createAdaptiveLearningService()
        .getRecommendations(childId, teacherPersona.gender, {
          bypassCache: true,
          signal: nextController.signal,
        })
        .then((recs) => {
          if (active && !nextController.signal.aborted) {
            setFetchedRecommendations(recs);
          }
        })
        .catch(() => undefined);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refreshOnReturn();
      }
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        refreshOnReturn();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      active = false;
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [activeChildId, teacherPersona.gender]);

  useEffect(() => {
    if (!activeChildId) return;
    const controller = new AbortController();
    void resolvedVocabService
      .listNotebook(activeChildId, 20, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setNotebookData(data);
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [activeChildId, resolvedVocabService]);

  const recommendations =
    fetchedRecommendations &&
    (!activeChildId || fetchedRecommendations.child_id === activeChildId)
      ? fetchedRecommendations
      : initialRecommendations &&
          (!activeChildId || initialRecommendations.child_id === activeChildId)
        ? initialRecommendations
        : null;
  const isLoadingRecommendations =
    Boolean(activeChildId) &&
    loadingRecsForChildId === activeChildId &&
    !recommendations;
  const recommendationsProgress = useAiProgress({
    active: isLoadingRecommendations,
    expectedDurationMs: 5_000,
    stages: [
      { atPct: 0, label: tCommon("aiProgress.analyzing") },
      { atPct: 45, label: tCommon("aiProgress.loadingRecommendations") },
      { atPct: 85, label: tCommon("aiProgress.finalizing") },
    ],
  });

  function handleSelectChild(nextChildId: string) {
    if (!nextChildId) return;
    const matched =
      childrenList.find((item) => item.id === nextChildId) ?? null;
    if (appStore) {
      appStore.selectChild(nextChildId);
      if (matched) {
        appStore.setValidatedSelectedChild(matched);
      }
    } else {
      setFallbackChildId(nextChildId);
    }
    if (matched) {
      setValidatedChild(matched);
      hydrateTeacherVoiceFromChildProfile(matched, { force: true });
    }
  }

  function finishOnboarding() {
    setShowOnboarding(false);
    setOnboardingStep(0);
  }

  const recommendationByGame = new Map<GameKey, CrossGameRecommendationDTO>(
    (recommendations?.recommendations ?? []).map((item) => [
      item.game_key,
      item,
    ]),
  );
  const activeChildNotebook =
    notebookData && (!activeChildId || notebookData.child_id === activeChildId)
      ? notebookData
      : null;
  const notebookBonusWords = useMemo(() => {
    if (!activeChildNotebook) return [];
    const difficultNormSet = new Set(
      (recommendations?.focus_difficult_words ?? []).map((w) =>
        w.trim().toLowerCase(),
      ),
    );
    const candidates = activeChildNotebook.storytelling_words?.length
      ? activeChildNotebook.storytelling_words
      : activeChildNotebook.items.map((item) => item.word);
    return candidates
      .filter(
        (w) =>
          Boolean(w.trim()) && !difficultNormSet.has(w.trim().toLowerCase()),
      )
      .slice(0, 3);
  }, [activeChildNotebook, recommendations?.focus_difficult_words]);

  const primaryRec = recommendations?.primary_recommendation ?? null;
  const dueFocusWords = Array.from(
    new Set(
      (recommendations?.focus_difficult_words ?? [])
        .map((word) => word.trim())
        .filter(Boolean),
    ),
  ).slice(0, 5);
  const pictureFocusWords = Array.from(
    new Set([
      ...(recommendationByGame.get("PICTURE_DESCRIPTION")?.target_words ?? []),
      ...dueFocusWords,
      ...notebookBonusWords,
    ]),
  ).slice(0, 5);
  const pictureCardHref = pictureFocusWords.length
    ? `/entertainment/picture-description?focus=${encodeURIComponent(
        pictureFocusWords.join(","),
      )}`
    : "/entertainment/picture-description";
  const shooterFocusWords = Array.from(
    new Set([
      ...(recommendationByGame.get("SENTENCE_SHOOTER")?.target_words ?? []),
      ...dueFocusWords,
    ]),
  ).slice(0, 5);
  const shooterCardHref = shooterFocusWords.length
    ? `/entertainment/sentence-shooter?focus=${encodeURIComponent(
        shooterFocusWords.join(","),
      )}`
    : "/entertainment/sentence-shooter";
  // Gộp từ được đề xuất với từ đến hạn ôn và bỏ trùng. Liên kết mở thư viện mang tối đa năm
  // từ gợi ý, còn bài vè có đường vào và trình tự luyện riêng.
  const karaokeFocusWords = Array.from(
    new Set([
      ...(recommendationByGame.get("KARAOKE")?.target_words ?? []),
      ...dueFocusWords,
    ]),
  ).slice(0, 5);
  const karaokeCardHref = karaokeFocusWords.length
    ? `/karaoke?focus=${encodeURIComponent(karaokeFocusWords.join(","))}`
    : "/karaoke";
  const karaokeMagicChantHref = (() => {
    const params = new URLSearchParams();
    params.set("mode", "magic-chant");
    if (dueFocusWords.length > 0) {
      params.set("focus", dueFocusWords.slice(0, 5).join(","));
    }
    if (autopilotEnabled) {
      params.set("autopilot", "1");
    }
    return `/karaoke?${params.toString()}`;
  })();
  const memoryFocusWords = Array.from(
    new Set([
      ...(recommendationByGame.get("MEMORY_GAME")?.target_words ?? []),
      ...dueFocusWords,
      ...notebookBonusWords,
    ]),
  ).slice(0, 5);
  const memoryCardHref = memoryFocusWords.length
    ? `/entertainment/memory-game?focus=${encodeURIComponent(
        memoryFocusWords.join(","),
      )}`
    : "/entertainment/memory-game";
  const magicQuestHref = (() => {
    const params = new URLSearchParams();
    params.set("mode", "magic-quest");
    if (dueFocusWords.length > 0) {
      params.set("focus", dueFocusWords.slice(0, 5).join(","));
    }
    if (autopilotEnabled) {
      params.set("autopilot", "1");
    }
    return `/entertainment/sentence-shooter?${params.toString()}`;
  })();
  const suggestedHref = (() => {
    if (!primaryRec) return null;
    const baseHref = primaryRec.quick_play_href ?? primaryRec.href;
    const useAutopilot = !primaryRec.quick_play_href && autopilotEnabled;
    const params = useAutopilot ? ["autopilot=1"] : [];
    const words = useAutopilot
      ? Array.from(
          new Set([
            ...dueFocusWords,
            ...primaryRec.target_words,
            ...notebookBonusWords,
          ]),
        ).slice(0, 5)
      : dueFocusWords;
    if (words.length && !/[?&]focus=/.test(baseHref)) {
      params.push(`focus=${encodeURIComponent(words.join(","))}`);
    }
    if (!params.length) return baseHref;
    const sep = baseHref.includes("?") ? "&" : "?";
    return `${baseHref}${sep}${params.join("&")}`;
  })();
  const activities = [
    {
      game: "PICTURE_DESCRIPTION",
      slug: "picture-description",
      title: t("hub.pictureTitle"),
      description: t("hub.pictureDesc"),
      action: t("hub.pictureCta"),
      href: pictureCardHref,
      art: "bg-[#fff0d1] text-[#db8123]",
    },
    {
      game: "SENTENCE_SHOOTER",
      slug: "sentence-shooter",
      title: t("hub.shooterTitle"),
      description: t("hub.shooterDesc"),
      action: t("hub.shooterCta"),
      href: shooterCardHref,
      art: "bg-[#e4f1ff] text-[#397ac1]",
    },
    {
      game: "KARAOKE",
      slug: "karaoke",
      title: t("hub.karaokeTitle"),
      description: t("hub.karaokeDesc"),
      action: t("hub.karaokeCta"),
      href: karaokeCardHref,
      art: "bg-[#ffe7ed] text-[#d96687]",
    },
    {
      game: "MEMORY_GAME",
      slug: "memory-game",
      title: t("hub.memoryTitle"),
      description: t("hub.memoryDesc"),
      action: t("hub.memoryCta"),
      href: memoryCardHref,
      art: "bg-[#dcf5e8] text-[#22967f]",
    },
  ] as const;
  function renderWordButtons(
    words: readonly string[],
    source: "practice" | "notebook",
  ) {
    const practice = source === "practice";
    const listenLabel = practice ? "Nghe mẫu từ " : "Nghe từ yêu thích ";
    const prefix = practice ? "hub-focus-word-" : "hub-notebook-word-";
    return Array.from(new Set(words)).map((word) => (
      <button
        aria-label={calmSound ? listenLabel + word : word}
        className={cn(
          "inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-full px-3.5 py-1 text-sm font-bold enabled:cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary",
          practice
            ? "border border-amber-300 bg-[#fff0d1] text-amber-950 enabled:hover:bg-amber-200"
            : "bg-sky text-primary-hover enabled:hover:bg-emerald-100",
        )}
        data-testid={prefix + word}
        disabled={!calmSound}
        key={word}
        onClick={() => handleSpeakFocusWord(word)}
        type="button"
      >
        {calmSound ? (
          <Volume2 aria-hidden="true" className="size-4 shrink-0" />
        ) : null}
        <span
          className="viread-learning-content min-w-0 [overflow-wrap:anywhere]"
          dir="ltr"
          lang="vi"
        >
          {word}
        </span>
      </button>
    ));
  }
  const guideId = useId();
  const cardsId = useId();
  const activeStep = ONBOARDING_STEP_KEYS[onboardingStep];
  const displayChild =
    childrenList.find((item) => item.id === activeChildId) ??
    (validatedChild?.id === activeChildId ? validatedChild : null);
  const profileBadgeAlias =
    recommendations?.child_alias ?? displayChild?.alias ?? null;
  const profileBadgeGrade =
    recommendations?.child_grade ?? displayChild?.grade ?? null;

  return (
    <section
      className={cn(
        "activity-library @container mx-auto flex w-full min-w-0 max-w-[1140px] flex-col gap-3.5 pb-4 sm:gap-4 sm:pb-8",
        reducedMotion && "motion-reduce",
      )}
      data-auto-play-flow={autoPlayFlow ? "true" : "false"}
      data-autopilot={autopilotEnabled ? "true" : "false"}
      data-calm-sound={calmSound ? "true" : "false"}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      data-sound-muted={calmSound ? "false" : "true"}
    >
      {appStore && appServices && appStore.selectedChildId ? (
        <HubSelectedChildSync onChildReady={handleValidatedChildReady} />
      ) : null}

      <header className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h1 className="book-title text-heading text-ink">{t("hub.heading")}</h1>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {childrenList.length > 1 ? (
            <div className="min-w-0 w-full @[570px]:w-auto @[570px]:max-w-60">
              <label className="sr-only" htmlFor={childSelectId}>
                {t("hub.selectChildLabel")}
              </label>
              <select
                aria-label={t("hub.selectChildAria")}
                className="min-h-12 w-full cursor-pointer truncate rounded-xl border border-border bg-white px-3.5 text-sm font-bold text-ink outline-none focus-visible:border-primary focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
                data-testid="hub-child-selector"
                id={childSelectId}
                onChange={(event) => handleSelectChild(event.target.value)}
                value={activeChildId ?? ""}
              >
                {childrenList.map((child) => (
                  <option key={child.id} value={child.id}>
                    {t("hub.childOptionLabel", {
                      alias: child.alias,
                      grade: child.grade,
                    })}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {activeChildId ? (
            <Button
              className="min-h-11 min-w-0 rounded-xl px-3 py-2"
              data-testid="hub-open-vocabulary-notebook-btn"
              fullWidth={false}
              onClick={() => setNotebookDrawerOpen(true)}
              size="touch"
              type="button"
              variant="outline"
            >
              <BookHeart
                aria-hidden="true"
                className="size-[18px] shrink-0 text-primary"
              />
              {activeChildNotebook && activeChildNotebook.total > 0
                ? tGlossary("hubNotebookButton", {
                    count: activeChildNotebook.total,
                  })
                : tGlossary("hubNotebookButtonEmpty")}
            </Button>
          ) : null}
          <button
            aria-controls={showOnboarding ? guideId : undefined}
            aria-expanded={showOnboarding}
            className="inline-flex min-h-11 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-xl px-2 py-2 text-sm font-bold text-primary hover:bg-sky focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary"
            onClick={() => {
              setOnboardingStep(0);
              setShowOnboarding(!showOnboarding);
            }}
            type="button"
          >
            <HelpCircle aria-hidden="true" className="size-[18px] shrink-0" />
            {t("hub.onboardingGuideButton")}
          </button>
        </div>
      </header>

      {showOnboarding ? (
        <aside
          id={guideId}
          aria-label={t("hub.onboardingRegionAria")}
          className="rounded-card border border-primary/25 bg-white px-4 py-3.5 shadow-xs sm:px-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-[1_1_18rem]">
              <p className="text-xs font-extrabold tracking-wide text-primary uppercase">
                {t("hub.onboardingCounter", {
                  current: onboardingStep + 1,
                  total: ONBOARDING_STEP_KEYS.length,
                })}
              </p>
              <h2 className="mt-0.5 text-lg font-extrabold text-ink">
                {t(activeStep.titleKey)}
              </h2>
              <p className="mt-0.5 text-sm text-muted">
                {adaptTextToTeacherPersona(
                  t(activeStep.bodyKey),
                  teacherPersona.gender,
                )}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {onboardingStep < ONBOARDING_STEP_KEYS.length - 1 ? (
                <Button
                  className="min-h-11"
                  fullWidth={false}
                  onClick={() => setOnboardingStep((s) => s + 1)}
                  size="compact"
                  type="button"
                >
                  {t("hub.onboardingNext")}
                </Button>
              ) : (
                <Button
                  className="min-h-11"
                  fullWidth={false}
                  onClick={finishOnboarding}
                  size="compact"
                  type="button"
                >
                  {t("hub.onboardingDone")}
                </Button>
              )}
              <Button
                className="min-h-11"
                fullWidth={false}
                onClick={finishOnboarding}
                size="compact"
                type="button"
                variant="quiet"
              >
                {t("hub.onboardingClose")}
              </Button>
            </div>
          </div>
        </aside>
      ) : null}

      <section
        aria-label={t("hub.mascotBadge")}
        className="flex min-w-0 flex-wrap items-center gap-3 rounded-2xl border border-[#badfd7] bg-[#e7f7ef] px-4 py-3.5 @[680px]:gap-4 @[680px]:px-5 @[680px]:py-4"
      >
        <div className="grid min-w-0 flex-[1_1_23rem] grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 @[680px]:gap-x-4">
          <div className="grid size-14 shrink-0 place-items-center rounded-full bg-white/85 @[680px]:size-[72px]">
            <Image
              alt=""
              className="size-full p-1"
              height={72}
              src="/images/figma/owl-mascot.svg"
              width={72}
            />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="text-xs font-extrabold text-primary">
                {t("hub.mascotBadge")}
              </span>
              {profileBadgeAlias && profileBadgeGrade !== null ? (
                <span
                  data-testid="hub-active-child-badge"
                  className="text-xs font-semibold text-muted [overflow-wrap:anywhere]"
                >
                  {t("hub.childProfileBadge", {
                    alias: profileBadgeAlias,
                    grade: profileBadgeGrade,
                  })}
                </span>
              ) : null}
            </div>
            <p className="text-sm font-bold leading-snug text-ink [overflow-wrap:anywhere] @[680px]:text-base">
              {recommendations?.mascot_greeting_vi ? (
                <span className="viread-learning-content" dir="ltr" lang="vi">
                  {adaptTextToTeacherPersona(
                    recommendations.mascot_greeting_vi,
                    teacherPersona.gender,
                  )}
                </span>
              ) : (
                t("hub.defaultGreeting")
              )}
            </p>
            {isLoadingRecommendations ? (
              <AiProgressBar
                active
                label={
                  recommendationsProgress.stageLabel ??
                  tCommon("aiProgress.loadingRecommendations")
                }
                percent={recommendationsProgress.percent}
                size="compact"
                testId="entertainment-recommendations-progress"
              />
            ) : null}
          </div>
          {dueFocusWords.length > 0 && activeChildId ? (
            <div
              className="col-span-full flex min-w-0 flex-wrap items-center gap-2 @[680px]:col-start-2"
              data-testid="hub-misread-word-chips"
            >
              <span className="text-sm font-bold text-ink">
                {t("hub.misreadWordsChipTitle")}
              </span>
              {renderWordButtons(dueFocusWords, "practice")}
              <Link
                className="inline-flex min-h-11 items-center gap-1 rounded-lg px-1.5 text-sm font-extrabold text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                href={`/reports/difficult-words?childId=${encodeURIComponent(activeChildId)}`}
              >
                {tDifficultWords("item.practiceAction")}
                <ArrowRight
                  aria-hidden="true"
                  className="viread-rtl-flip size-4"
                />
              </Link>
            </div>
          ) : null}
        </div>
        {suggestedHref ? (
          <ButtonLink
            className="min-h-12 w-full rounded-xl px-4 py-2.5 @[610px]:w-auto"
            data-testid="hub-owl-quick-play"
            href={suggestedHref}
            size="compact"
          >
            <Play aria-hidden="true" className="size-4 shrink-0 fill-current" />
            {t("hub.playSuggestedCta")}
          </ButtonLink>
        ) : null}
      </section>

      <div className="grid min-w-0 grid-cols-1 gap-3 @[670px]:grid-cols-2 @[670px]:gap-4">
        {activities.map((activity) => (
          <article
            className={cn(
              "group relative grid min-w-0 grid-cols-[30%_minmax(0,1fr)] items-stretch gap-3 rounded-[20px] border border-border bg-white p-3 shadow-[0_3px_0_#1e554009] hover:border-primary/60 focus-within:border-primary @[420px]:gap-4 @[900px]:p-4",
              !reducedMotion && "motion-safe:transition-colors",
            )}
            data-activity={activity.game}
            key={activity.game}
          >
            <div
              className={cn(
                "grid min-w-0 place-items-center rounded-2xl",
                activity.art,
              )}
            >
              <ActivityIllustration game={activity.game} />
            </div>
            <div className="flex min-w-0 flex-col items-start pt-1 [overflow-wrap:anywhere]">
              <h2
                id={cardsId + activity.slug}
                className="text-[1.125rem] font-extrabold leading-tight tracking-[-0.015em] text-ink @[820px]:text-[1.375rem]"
              >
                {activity.title}
              </h2>
              <p className="mt-1.5 mb-2 text-[0.9375rem] leading-snug text-muted @[900px]:text-sm">
                {activity.description}
              </p>
              <Link
                aria-describedby={cardsId + activity.slug}
                className="mt-auto inline-flex min-h-11 items-center gap-2 rounded-lg py-1 text-[0.9375rem] font-extrabold text-primary after:absolute after:inset-0 after:rounded-[20px] group-hover:text-primary-hover focus-visible:outline-none focus-visible:after:outline-3 focus-visible:after:outline-offset-2 focus-visible:after:outline-primary @[900px]:text-sm"
                href={activity.href}
              >
                {activity.action}
                <ArrowRight
                  aria-hidden="true"
                  className="viread-rtl-flip size-[18px] shrink-0"
                />
              </Link>
            </div>
          </article>
        ))}
      </div>

      {notebookBonusWords.length > 0 ? (
        <section
          className="flex min-w-0 flex-wrap items-center gap-2 rounded-2xl border border-border bg-white/80 px-4 py-3"
          data-testid="hub-notebook-bonus-words"
        >
          <span className="me-1 text-sm font-bold text-ink">
            {tGlossary("bonusStoryWordsLabel")}
          </span>
          {renderWordButtons(notebookBonusWords, "notebook")}
        </section>
      ) : null}

      <details className="group rounded-2xl border border-border bg-white/80">
        <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 rounded-2xl px-4 py-2 text-sm font-extrabold text-primary focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary [&::-webkit-details-marker]:hidden">
          <Play aria-hidden="true" className="size-4" />
          {t("hub.quickPlayCta")}
          <ChevronDown
            aria-hidden="true"
            className="ms-auto size-5 group-open:rotate-180"
          />
        </summary>
        <div className="grid gap-2 px-3 pb-3 @[550px]:grid-cols-2">
          {activities.map((activity) => (
            <ButtonLink
              aria-label={t("hub.quickPlayCardAria", { title: activity.title })}
              className="min-h-11 min-w-0 rounded-xl"
              data-testid={"quick-play-" + activity.slug}
              href={
                recommendationByGame.get(activity.game)?.quick_play_href ??
                appendAutoplayParam(activity.href.split("?")[0])
              }
              key={activity.game}
              size="touch"
              variant="secondary"
            >
              {activity.title}
              <ArrowRight
                aria-hidden="true"
                className="viread-rtl-flip size-4 shrink-0"
              />
            </ButtonLink>
          ))}
          {dueFocusWords.length > 0 ? (
            <>
              <ButtonLink
                className="min-h-11 min-w-0 rounded-xl"
                data-testid="hub-magic-quest-cta"
                href={magicQuestHref}
                size="touch"
                variant="outline"
              >
                {t("hub.magicQuestCta")}
              </ButtonLink>
              <ButtonLink
                className="min-h-11 min-w-0 rounded-xl"
                data-testid="hub-karaoke-magic-chant-cta"
                href={karaokeMagicChantHref}
                size="touch"
                variant="outline"
              >
                {t("hub.karaokeMagicChantCta")}
              </ButtonLink>
            </>
          ) : null}
        </div>
      </details>

      <FiveMinuteTrainCtaCard
        childAlias={profileBadgeAlias}
        childId={activeChildId}
        sourceSurface="entertainment"
        compact
      />

      {activeChildId ? (
        <VocabularyNotebookDrawer
          childAlias={profileBadgeAlias}
          childId={activeChildId}
          initialNotebook={activeChildNotebook}
          onClose={() => setNotebookDrawerOpen(false)}
          onNotebookChange={setNotebookData}
          open={notebookDrawerOpen}
          service={resolvedVocabService}
          speechPlayer={speechPlayer}
        />
      ) : null}

      {/* Healthy Natural Break Cue (Anti-Addiction, Zero Dark Patterns) */}
      <footer className="flex items-center justify-center gap-2 px-1 py-1 text-xs text-muted">
        <Coffee aria-hidden="true" className="size-5 shrink-0 text-primary" />
        <p>
          <strong className="font-bold text-ink">
            {t("hub.breakReminderTitle")}
          </strong>{" "}
          {recommendations?.natural_break_reminder_vi ? (
            <span className="viread-learning-content" dir="ltr" lang="vi">
              {recommendations.natural_break_reminder_vi}
            </span>
          ) : (
            t("hub.defaultBreakReminder")
          )}
        </p>
      </footer>
    </section>
  );
}
