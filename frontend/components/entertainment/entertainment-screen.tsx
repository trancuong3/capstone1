"use client";

import Image from "next/image";
import Link from "next/link";
import {
  ArrowRight,
  BookOpen,
  BookHeart,
  ChevronDown,
  Coffee,
  HelpCircle,
  Loader2,
  Play,
  Volume2,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { FiveMinuteTrainCtaCard } from "@/components/adaptive/five-minute-train-cta-card";
import { ActivityArt } from "@/components/common/activity-art";
import { Button, ButtonLink } from "@/components/common/button";
import { AppServicesContext } from "@/components/providers/app-services-provider";
import { AppStoreContext } from "@/components/providers/app-store-provider";
import { useEntertainmentPreferences } from "@/hooks/use-entertainment-preferences";
import { useTranslations } from "@/hooks/use-i18n";
import { useSpeechPlayer } from "@/hooks/use-speech-player";
import { useTeacherPersona } from "@/hooks/use-teacher-persona";
import { useValidatedSelectedChild } from "@/hooks/use-validated-selected-child";
import { createAdaptiveLearningService } from "@/lib/api/adaptive-learning-service";
import {
  createVocabularyNotebookService,
  type VocabularyNotebookListDTO,
  type VocabularyNotebookService,
} from "@/lib/api/vocabulary-notebook-service";
import { appendAutoplayParam } from "@/lib/entertainment/autopilot";
import { adaptTextToTeacherPersona } from "@/lib/reading/voice-persona";
import { cn } from "@/lib/utils/cn";
import { useWordGlossaryTranslations } from "@/messages/features/word_glossary";
import type {
  CrossGameRecommendationDTO,
  EntertainmentRecommendationsDTO,
  GameKey,
} from "@/types/adaptive-learning";
import type { ChildProfileDTO } from "@/types/child";

import styles from "./play-learn.module.css";
import { uniqueWords, WordPractice } from "./word-practice";
import {
  SAMPLE_PRACTICE_PICTURES,
  SAMPLE_PRACTICE_WORDS,
} from "./sample-word-practice";

const VocabularyNotebookDrawer = lazy(async () => ({
  default: (await import("@/components/reading/vocabulary-notebook-drawer"))
    .VocabularyNotebookDrawer,
}));

interface Props {
  readonly startPractice?: boolean;
  readonly requestedChildId?: string;
  readonly initialRecommendations?: EntertainmentRecommendationsDTO | null;
  readonly vocabularyService?: VocabularyNotebookService;
}

const PRACTICE_LOAD_DEADLINE_MS = 12_000;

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

export function EntertainmentScreen(props: Props = {}) {
  const store = useContext(AppStoreContext);
  const [direct, setDirect] = useState(props.startPractice === true);
  const entry = {
    ...props,
    startPractice: direct,
    onExitDirect: () => setDirect(false),
  };
  const services = useContext(AppServicesContext);
  const childId = store
    ? store.selectedChildId
    : props.initialRecommendations?.child_id;
  const initial =
    props.initialRecommendations?.child_id === childId
      ? props.initialRecommendations
      : null;
  // A link may open in a new tab before the active profile is restored.
  // Resolve its ID through the existing ownership-checked hook, never the URL alone.
  if (
    store &&
    services &&
    (childId || (direct && props.requestedChildId)) &&
    !initial
  ) {
    return <ValidatedHub {...entry} initialRecommendations={null} />;
  }
  return (
    <PlayHub
      {...entry}
      key={childId}
      initialRecommendations={initial}
      childId={childId ?? null}
    />
  );
}

type EntryProps = Props & { onExitDirect: () => void };

function ValidatedHub(props: EntryProps) {
  const { state, retry } = useValidatedSelectedChild(PRACTICE_LOAD_DEADLINE_MS);
  const child = state.status === "ready" ? state.child : null;
  return (
    <PlayHub
      {...props}
      key={child?.id}
      childId={child?.id ?? null}
      child={child}
      checking={state.status === "loading"}
      retryProfile={state.status === "error" ? retry : undefined}
    />
  );
}

interface HubProps extends EntryProps {
  childId: string | null;
  child?: ChildProfileDTO | null;
  checking?: boolean;
  retryProfile?: () => void;
}

function withoutPracticeWords(href: string) {
  const url = new URL(href, "https://viread.invalid");
  for (const key of ["focus", "focusWords", "targetWords"])
    url.searchParams.delete(key);
  return url.pathname + url.search + url.hash;
}

function PlayHub({
  initialRecommendations = null,
  vocabularyService,
  startPractice = false,
  onExitDirect,
  childId: activeChildId,
  child,
  checking,
  retryProfile,
}: HubProps) {
  const t = useTranslations("entertainment");
  const tNavigation = useTranslations("navigation");
  const tDifficultWords = useTranslations("difficultWords");
  const tCommon = useTranslations("common");
  const tGlossary = useWordGlossaryTranslations();
  const teacherPersona = useTeacherPersona();
  const resolvedVocabService = useMemo(
    () => vocabularyService ?? createVocabularyNotebookService(),
    [vocabularyService],
  );
  const prefs = useEntertainmentPreferences();
  const { reducedMotion, calmSound, autoPlayFlow, autopilotEnabled } = prefs;
  const [practice, setPractice] = useState(startPractice);
  const [sampleAccepted, setSampleAccepted] = useState(false);
  const focusOnExit = useRef(false);
  const playButton = useRef<HTMLButtonElement>(null);
  const [notebookData, setNotebookData] =
    useState<VocabularyNotebookListDTO | null>(null);
  const [notebookDrawerOpen, setNotebookDrawerOpen] = useState(false);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [onboardingStep, setOnboardingStep] = useState(0);
  const [recommendations, setRecommendations] = useState(
    initialRecommendations,
  );
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const dueFocusWords = uniqueWords(
    recommendations?.focus_difficult_words ?? [],
  ).slice(0, 5);
  // Browsing should not download a device voice model. Warm the voice only
  // for a deliberate audible round after this child's recommendation resolves;
  // an explicit Listen action still uses the normal on-demand speech path.
  const speechPlayer = useSpeechPlayer({
    autoWarmup: Boolean(
      practice &&
      !sampleAccepted &&
      dueFocusWords.length &&
      calmSound &&
      activeChildId &&
      recommendations?.child_id === activeChildId &&
      !failed,
    ),
  });
  const { stop } = speechPlayer;

  useEffect(() => {
    if (!calmSound) stop();
    return () => stop();
  }, [calmSound, stop]);

  useEffect(() => {
    if (!practice && focusOnExit.current) {
      focusOnExit.current = false;
      playButton.current?.focus();
    }
  }, [practice]);

  useEffect(() => {
    if (!activeChildId) return;
    let pending: AbortController | null = null;
    const refresh = () => {
      pending?.abort();
      const controller = new AbortController();
      pending = controller;
      // Chặn cả thời gian chờ xác thực và các lần thử lại của API.
      // Không suy ra hàng đợi trống khi máy chủ chưa trả lời.
      const deadline = globalThis.setTimeout(() => {
        if (controller.signal.aborted) return;
        controller.abort();
        setRecommendations(null);
        setFailed(true);
      }, PRACTICE_LOAD_DEADLINE_MS);
      controller.signal.addEventListener(
        "abort",
        () => globalThis.clearTimeout(deadline),
        { once: true },
      );
      void createAdaptiveLearningService()
        .getRecommendations(activeChildId, teacherPersona.gender, {
          bypassCache: true,
          signal: controller.signal,
        })
        .then((data) => {
          if (controller.signal.aborted) return;
          if (data.child_id !== activeChildId) {
            setRecommendations(null);
            setFailed(true);
            return;
          }
          setRecommendations(data);
          setFailed(false);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setRecommendations(null);
          setFailed(true);
        })
        .finally(() => globalThis.clearTimeout(deadline));
    };
    if (!initialRecommendations || attempt) refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
      else stop();
    };
    const onRestore = (event: PageTransitionEvent) => {
      if (event.persisted) refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onRestore);
    return () => {
      pending?.abort();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onRestore);
    };
  }, [
    activeChildId,
    attempt,
    initialRecommendations,
    stop,
    teacherPersona.gender,
  ]);

  useEffect(() => {
    if (!activeChildId) return;
    const controller = new AbortController();
    void resolvedVocabService
      .listNotebook(activeChildId, 20, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted && data?.child_id === activeChildId)
          setNotebookData(data);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [activeChildId, resolvedVocabService]);

  const loading =
    !!checking || Boolean(activeChildId && !recommendations && !failed);
  const guideId = useId();
  const activeStep = ONBOARDING_STEP_KEYS[onboardingStep];
  const profileBadgeAlias = recommendations?.child_alias ?? child?.alias;
  const profileBadgeGrade = recommendations?.child_grade ?? child?.grade;
  const activeChildNotebook =
    notebookData?.child_id === activeChildId ? notebookData : null;
  const savedWords = activeChildNotebook?.storytelling_words?.length
    ? activeChildNotebook.storytelling_words
    : (activeChildNotebook?.items.map((item) => item.word) ?? []);
  const notebookBonusWords = uniqueWords([
    ...dueFocusWords,
    ...savedWords,
  ]).slice(dueFocusWords.length, dueFocusWords.length + 3);
  const recommendationByGame = new Map<GameKey, CrossGameRecommendationDTO>(
    (recommendations?.recommendations ?? []).map((item) => [
      item.game_key,
      item,
    ]),
  );
  const primaryRec = recommendations?.primary_recommendation ?? null;
  const activities = [
    {
      game: "MEMORY_GAME",
      slug: "memory-game",
      title: t("hub.memoryTitle"),
      action: t("hub.memoryCta"),
      description: t("hub.memoryDesc"),
    },
    {
      game: "PICTURE_DESCRIPTION",
      slug: "picture-description",
      title: t("hub.pictureTitle"),
      action: t("hub.pictureCta"),
      description: t("hub.pictureDesc"),
    },
    {
      game: "SENTENCE_SHOOTER",
      slug: "sentence-shooter",
      title: t("hub.shooterTitle"),
      action: t("hub.shooterCta"),
      description: t("hub.shooterDesc"),
    },
    {
      game: "KARAOKE",
      slug: "karaoke",
      title: t("hub.karaokeTitle"),
      action: t("hub.karaokeCta"),
      description: t("hub.karaokeDesc"),
    },
  ] as const;

  // Games read the validated child's own queue. Never copy practice words to
  // browser history, referrers or a link that can reopen under another profile.
  function activityHref(game: GameKey, slug: string) {
    return game === "KARAOKE" ? "/karaoke" : "/entertainment/" + slug;
  }

  function quickHref(game: GameKey, slug: string) {
    const path = activityHref(game, slug);
    if (!autopilotEnabled) return path;
    return withoutPracticeWords(
      recommendationByGame.get(game)?.quick_play_href ??
        appendAutoplayParam(path),
    );
  }

  function directActivity(path: string, mode: string) {
    const params = new URLSearchParams({ mode });
    if (autopilotEnabled) params.set("autopilot", "1");
    return path + "?" + params.toString();
  }

  const suggestedHref = (() => {
    if (!primaryRec) return null;
    const base = withoutPracticeWords(
      autopilotEnabled && primaryRec.quick_play_href
        ? primaryRec.quick_play_href
        : primaryRec.href,
    );
    return autopilotEnabled && !primaryRec.quick_play_href
      ? base + (base.includes("?") ? "&" : "?") + "autopilot=1"
      : base;
  })();

  function finishOnboarding() {
    setShowOnboarding(false);
    setOnboardingStep(0);
  }

  function renderWordButtons(words: string[], source: "practice" | "notebook") {
    return words.map((word) => (
      <button
        aria-label={calmSound ? t("hub.listenWord", { word }) : word}
        className={styles.chip}
        data-testid={
          (source === "practice" ? "hub-focus-word-" : "hub-notebook-word-") +
          word
        }
        disabled={!calmSound}
        key={word}
        onClick={() =>
          void speechPlayer
            .play(word, { wordSample: true, bypassSessionLock: true })
            .catch(() => undefined)
        }
        type="button"
      >
        {calmSound ? (
          <Volume2 aria-hidden="true" className="size-5 shrink-0" />
        ) : null}
        <span className="viread-learning-content min-w-0" dir="ltr" lang="vi">
          {word}
        </span>
      </button>
    ));
  }

  function exitPractice() {
    const page = new URL(window.location.href);
    if (page.searchParams.has("practice")) {
      page.searchParams.delete("practice");
      page.searchParams.delete("childId");
      window.history.replaceState(null, "", page);
    }
    focusOnExit.current = true;
    onExitDirect();
    setSampleAccepted(false);
    setPractice(false);
  }

  const canStartSample = Boolean(
    activeChildId &&
    recommendations?.child_id === activeChildId &&
    !loading &&
    !failed &&
    !dueFocusWords.length,
  );
  // A direct review link opens the child's due words immediately, but an empty
  // queue is not consent to switch to a different sample activity.
  const sampleMode = sampleAccepted;
  const roundWords = sampleMode ? SAMPLE_PRACTICE_WORDS : dueFocusWords;
  if (
    practice &&
    activeChildId &&
    roundWords.length &&
    (sampleMode ||
      (!loading && !failed && recommendations?.child_id === activeChildId))
  ) {
    return (
      <WordPractice
        childId={activeChildId}
        key={JSON.stringify([activeChildId, sampleMode, roundWords])}
        words={roundWords}
        sampleMode={sampleMode}
        pictures={
          sampleMode
            ? SAMPLE_PRACTICE_PICTURES
            : recommendations?.practice_pictures
        }
        speech={speechPlayer}
        onExit={exitPractice}
      />
    );
  }
  const suggestedPlay = suggestedHref ? (
    <Link
      className={
        dueFocusWords.length || canStartSample ? styles.quiet : styles.primary
      }
      href={suggestedHref}
      data-testid="hub-owl-quick-play"
    >
      <Play aria-hidden="true" className="size-5 shrink-0 fill-current" />
      {t("hub.playSuggestedCta")}
    </Link>
  ) : null;

  return (
    <section
      className={cn("activity-library pb-4", styles.hub)}
      data-auto-play-flow={String(autoPlayFlow)}
      data-autopilot={String(autopilotEnabled)}
      data-calm-sound={String(calmSound)}
      data-reduced-motion={String(reducedMotion)}
      data-sound-muted={String(!calmSound)}
    >
      <header className={styles.hero}>
        <h1 className={cn("book-title", styles.title)}>{t("hub.heading")}</h1>
        <Image
          alt=""
          className={styles.owl}
          width={480}
          height={480}
          src="/images/reading-owl.webp"
          sizes="(max-width: 639px) 46vw, 272px"
          loading="eager"
        />
      </header>
      <section className={styles.panel} aria-label={t("hub.mascotBadge")}>
        {loading ? (
          <p
            className="flex items-center gap-2 text-base font-bold text-muted"
            role="status"
            data-testid="entertainment-recommendations-progress"
          >
            <Loader2
              aria-hidden="true"
              className={cn(
                "size-5 shrink-0",
                !reducedMotion && "motion-safe:animate-spin",
              )}
            />
            {t("hub.loadingPractice")}
          </p>
        ) : retryProfile || failed ? (
          <>
            <p role="status" className="text-base font-bold">
              {retryProfile
                ? t("karaoke.boundary.childError")
                : t("hub.recommendationLoadError")}
            </p>
            <button
              className={styles.primary}
              type="button"
              onClick={() => {
                if (retryProfile) retryProfile();
                else {
                  setFailed(false);
                  setAttempt(attempt + 1);
                }
              }}
            >
              {t("hub.retry")}
            </button>
          </>
        ) : !activeChildId ? (
          <Link
            className={styles.primary}
            href="/dashboard?focus=child-selection&reason=missing"
          >
            {t("hub.selectChildLabel")}
          </Link>
        ) : dueFocusWords.length ? (
          <>
            <h2 className={styles.sectionTitle}>
              {t("hub.misreadWordsChipTitle")}
            </h2>
            <div className={styles.chips} data-testid="hub-misread-word-chips">
              {renderWordButtons(dueFocusWords, "practice")}
            </div>
            <button
              ref={playButton}
              type="button"
              className={styles.primary}
              onClick={() => {
                stop();
                setPractice(true);
              }}
              data-testid="hub-start-practice"
            >
              <Play
                aria-hidden="true"
                className="size-6 shrink-0 fill-current"
              />
              {tNavigation("parent.quickPractice")}
            </button>
          </>
        ) : (
          <>
            <h2 className={styles.sectionTitle}>
              {tNavigation("parent.quickPractice")}
            </h2>
            <p className="text-base font-semibold">{t("hub.emptyPractice")}</p>
            {canStartSample ? (
              <button
                ref={playButton}
                type="button"
                className={styles.primary}
                data-testid="hub-start-practice"
                onClick={() => {
                  stop();
                  setSampleAccepted(true);
                  setPractice(true);
                }}
              >
                <Play
                  aria-hidden="true"
                  className="size-6 shrink-0 fill-current"
                />
                {t("hub.samplePracticeStart", {
                  count: SAMPLE_PRACTICE_WORDS.length,
                })}
              </button>
            ) : null}
            {suggestedPlay}
          </>
        )}
        {activeChildId && !loading && !dueFocusWords.length ? (
          <Link className={styles.quiet} href="/books">
            <BookOpen aria-hidden="true" className="size-5 shrink-0" />
            {t("hub.backToBooks")}
          </Link>
        ) : null}
      </section>

      <section>
        <h2 className={cn(styles.sectionTitle, styles.otherHeading)}>
          {t("hub.otherGames")}
        </h2>
        <div className={styles.activities}>
          {activities.map((activity) => (
            <article key={activity.game} data-activity={activity.game}>
              <Link
                className={styles.activity}
                href={activityHref(activity.game, activity.slug)}
                aria-label={activity.title + " · " + activity.action}
                title={activity.description}
              >
                <span aria-hidden="true" className={styles.art}>
                  <ActivityArt game={activity.game} />
                </span>
                <h2>{activity.title}</h2>
              </Link>
            </article>
          ))}
        </div>
      </section>

      <div className={styles.tools}>
        {activeChildId ? (
          <button
            className={styles.quiet}
            data-testid="hub-open-vocabulary-notebook-btn"
            type="button"
            onClick={() => setNotebookDrawerOpen(true)}
          >
            <BookHeart aria-hidden="true" className="size-5 shrink-0" />
            {activeChildNotebook && activeChildNotebook.total > 0
              ? tGlossary("hubNotebookButton", {
                  count: activeChildNotebook.total,
                })
              : tGlossary("hubNotebookButtonEmpty")}
          </button>
        ) : null}
        <button
          aria-controls={showOnboarding ? guideId : undefined}
          aria-expanded={showOnboarding}
          className={styles.quiet}
          type="button"
          onClick={() => {
            setOnboardingStep(0);
            setShowOnboarding(!showOnboarding);
          }}
        >
          <HelpCircle aria-hidden="true" className="size-5 shrink-0" />
          {t("hub.onboardingGuideButton")}
        </button>
        {activeChildId && dueFocusWords.length ? (
          <Link
            className={styles.quiet}
            href={
              "/reports/difficult-words?childId=" +
              encodeURIComponent(activeChildId)
            }
          >
            <Volume2 aria-hidden="true" className="size-5 shrink-0" />
            {tDifficultWords("item.practiceAction")}
          </Link>
        ) : null}
      </div>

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

      <details className="group rounded-2xl border border-border bg-white/80">
        <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 rounded-2xl px-4 py-2 text-sm font-extrabold text-primary focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-primary [&::-webkit-details-marker]:hidden">
          <Play aria-hidden="true" className="size-4" />
          {t("hub.quickPlayCta")}
          <ChevronDown
            aria-hidden="true"
            className="ms-auto size-5 group-open:rotate-180"
          />
        </summary>
        <div className="grid min-w-0 gap-3 px-3 pb-3">
          <div className={styles.shortcuts}>
            {activities.map((activity) => (
              <ButtonLink
                aria-label={t("hub.quickPlayCardAria", {
                  title: activity.title,
                })}
                className="min-h-11 min-w-0 rounded-xl"
                data-testid={"quick-play-" + activity.slug}
                href={quickHref(activity.game, activity.slug)}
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
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm font-bold">
            <label className={styles.preference}>
              <input
                type="checkbox"
                checked={calmSound}
                onChange={prefs.toggleCalmSound}
              />
              {t("hub.calmSound")}
            </label>
            <label className={styles.preference}>
              <input
                type="checkbox"
                checked={autoPlayFlow}
                onChange={prefs.toggleAutoPlayFlow}
              />
              {t("hub.autoPlayFlowOn")}
            </label>
            <label className={styles.preference}>
              <input
                type="checkbox"
                checked={reducedMotion}
                onChange={prefs.toggleReducedMotion}
              />
              {t("hub.reduceMotion")}
            </label>
          </div>
          {dueFocusWords.length ? (
            <>
              {suggestedPlay}
              <div className={styles.shortcuts}>
                <ButtonLink
                  className="min-h-11 min-w-0 rounded-xl"
                  data-testid="hub-magic-quest-cta"
                  href={directActivity(
                    "/entertainment/sentence-shooter",
                    "magic-quest",
                  )}
                  size="touch"
                  variant="outline"
                >
                  {t("hub.magicQuestCta")}
                </ButtonLink>
                <ButtonLink
                  className="min-h-11 min-w-0 rounded-xl"
                  data-testid="hub-karaoke-magic-chant-cta"
                  href={directActivity("/karaoke", "magic-chant")}
                  size="touch"
                  variant="outline"
                >
                  {t("hub.karaokeMagicChantCta")}
                </ButtonLink>
              </div>
            </>
          ) : null}
          {notebookBonusWords.length ? (
            <section
              className="flex min-w-0 flex-wrap items-center gap-2"
              data-testid="hub-notebook-bonus-words"
            >
              <span className="me-1 text-sm font-bold text-ink">
                {tGlossary("bonusStoryWordsLabel")}
              </span>
              {renderWordButtons(notebookBonusWords, "notebook")}
            </section>
          ) : null}
          <FiveMinuteTrainCtaCard
            childAlias={profileBadgeAlias}
            childId={activeChildId}
            sourceSurface="entertainment"
            compact
          />
        </div>
      </details>
      {profileBadgeAlias && profileBadgeGrade != null ? (
        <p
          data-testid="hub-active-child-badge"
          className="text-center text-xs font-bold text-muted"
        >
          {t("hub.childProfileBadge", {
            alias: profileBadgeAlias,
            grade: profileBadgeGrade,
          })}
        </p>
      ) : null}
      {activeChildId && notebookDrawerOpen ? (
        <Suspense fallback={<p role="status">{tCommon("states.loading")}</p>}>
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
        </Suspense>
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
