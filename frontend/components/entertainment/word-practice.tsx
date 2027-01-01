import {
  ArrowRight,
  BookOpen,
  Check,
  Eye,
  Repeat2,
  Volume2,
  X,
} from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import type { WordArtworkDTO } from "@/types/memory-game";

import { useEntertainmentPreferences } from "@/hooks/use-entertainment-preferences";
import { useTranslations } from "@/hooks/use-i18n";
import type { SpeechPlayer } from "@/hooks/use-speech-player";
import { cn } from "@/lib/utils/cn";

import styles from "./play-learn.module.css";
import { PracticeArt } from "./practice-art";
import { useWordIllustration } from "./use-word-illustration";

// Decoys only. Targets come from the child queue or the labelled local sample.
const CONTRAST_WORDS = [
  "mây",
  "sách",
  "nắng",
  "cá",
  "lá",
  "bút",
  "đèn",
  "con mèo",
  "bông hoa",
  "mặt trời",
  "dòng sông",
];

export function uniqueWords(words: readonly string[]) {
  const unique = new Map<string, string>();
  for (const word of words) {
    const text = word.normalize("NFC").trim().replace(/\s+/gu, " ");
    const key = text.toLocaleLowerCase("vi");
    if (/\p{L}/u.test(text) && !unique.has(key)) unique.set(key, text);
  }
  return [...unique.values()];
}

function cue(word: string, extra: boolean) {
  // Never spell out even a one-letter Vietnamese word during recall.
  return word
    .split(" ")
    .map((part) => {
      const letters = Array.from(part);
      const shown = Math.min(extra ? 2 : 1, letters.length - 1);
      return (
        letters.slice(0, shown).join("") + "•".repeat(letters.length - shown)
      );
    })
    .join(" ");
}

function buildChoices(
  target: string,
  words: readonly string[],
  position: number,
) {
  const pattern = cue(target, false).toLocaleLowerCase("vi");
  const others = uniqueWords([...words, ...CONTRAST_WORDS])
    .filter((word) => cue(word, false).toLocaleLowerCase("vi") !== pattern)
    .slice(0, 2);
  others.splice(position, 0, target);
  return others;
}

// The device worker already retries each model file. Avoid restarting the
// whole download on every sample card while the voice is unavailable.
const SAMPLE_VOICE_RETRY_MS = 30_000;
type PlayWord = (
  word: string,
  source: "auto" | "tap",
) => Promise<"played" | "stopped" | "unavailable">;

interface PracticeProps {
  childId: string;
  words: readonly string[];
  pictures?: readonly (WordArtworkDTO & { word: string })[];
  sampleMode?: boolean;
  speech: SpeechPlayer;
  onExit: () => void;
}

export function WordPractice({
  childId,
  words,
  pictures,
  sampleMode = false,
  speech,
  onExit,
}: PracticeProps) {
  const t = useTranslations("entertainment");
  const { calmSound, autoPlayFlow } = useEntertainmentPreferences();
  const [step, setStep] = useState(0);
  const [round, setRound] = useState(words);
  // Keep support requests in this round only. Choosing a card is not speech
  // evidence and must not change the child's reading record.
  const [retry, setRetry] = useState<string[]>([]);
  const heading = useRef<HTMLHeadingElement>(null);
  const current = round[step];
  function restart(selected: readonly string[]) {
    setRound(selected);
    setRetry([]);
    setStep(0);
  }
  const next = useCallback(() => setStep(step + 1), [step]);
  const { play, stop } = speech;
  const sampleRetryAt = useRef(0);
  const playbackId = useRef(0);
  const playWord = useCallback<PlayWord>(
    async (word, source) => {
      const id = ++playbackId.current;
      if (sampleMode && source === "auto" && Date.now() < sampleRetryAt.current)
        return "unavailable";
      try {
        await play(word, {
          wordSample: true,
          bypassSessionLock: true,
          ...(sampleMode ? { deviceOnly: true, ephemeral: true } : {}),
        });
        if (id !== playbackId.current) return "stopped";
        sampleRetryAt.current = 0;
        return "played";
      } catch (error) {
        if (
          id !== playbackId.current ||
          (error instanceof DOMException && error.name === "AbortError")
        )
          return "stopped";
        if (sampleMode)
          sampleRetryAt.current = Date.now() + SAMPLE_VOICE_RETRY_MS;
        return "unavailable";
      }
    },
    [play, sampleMode],
  );

  useEffect(() => {
    if (!sampleMode) return;
    const retryOnNextWord = () => {
      sampleRetryAt.current = 0;
    };
    window.addEventListener("online", retryOnNextWord);
    return () => window.removeEventListener("online", retryOnNextWord);
  }, [sampleMode]);

  const stopWord = useCallback(() => {
    playbackId.current++;
    stop();
  }, [stop]);

  useEffect(() => {
    heading.current?.focus();
    return stopWord;
  }, [step, stopWord]);

  return (
    <section className={styles.round} data-testid="word-practice">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <button className={styles.quiet} type="button" onClick={onExit}>
          <X aria-hidden="true" className="size-5 shrink-0" />
          {t("hub.otherGames")}
        </button>
        <Link className={styles.quiet} href="/books">
          <BookOpen aria-hidden="true" className="size-5 shrink-0" />
          {t("hub.backToBooks")}
        </Link>
      </div>
      <div className={styles.roundBody}>
        {sampleMode ? (
          <p className="text-sm font-bold text-primary">
            {t("hub.samplePracticeLabel")}
          </p>
        ) : null}
        {current ? (
          <>
            <p
              className="text-base font-extrabold text-primary"
              aria-live="polite"
            >
              {t(sampleMode ? "hub.sampleProgress" : "hub.progress", {
                current: step + 1,
                total: round.length,
              })}
            </p>
            <h1 ref={heading} tabIndex={-1} className={styles.roundTitle}>
              {t(sampleMode ? "hub.sampleChoose" : "hub.chooseWord")}
            </h1>
            <WordQuestion
              key={JSON.stringify([childId, current, step])}
              target={current}
              childId={childId}
              picture={pictures?.find(
                ({ word }) =>
                  word.normalize("NFC").trim().replace(/\s+/gu, " ") ===
                  current,
              )}
              words={words}
              sampleMode={sampleMode}
              playWord={playWord}
              stop={stopWord}
              audible={calmSound}
              automatic={autoPlayFlow}
              onNext={next}
              onSupport={() =>
                setRetry((previous) =>
                  previous.includes(current)
                    ? previous
                    : [...previous, current],
                )
              }
              last={step === round.length - 1}
            />
          </>
        ) : (
          <>
            <Check
              aria-hidden="true"
              className="mx-auto size-16 rounded-full bg-emerald-100 p-3 text-primary"
            />
            <h1 ref={heading} tabIndex={-1} className={styles.roundTitle}>
              {t(sampleMode ? "hub.sampleRoundComplete" : "hub.roundComplete", {
                count: round.length,
              })}
            </h1>
            <p className="text-base font-bold">
              {t(sampleMode ? "hub.sampleTrySentence" : "hub.trySentence")}
            </p>
            <div className={styles.chips}>
              {round.map((word) => (
                <button
                  className={styles.chip}
                  type="button"
                  key={word}
                  disabled={!calmSound}
                  onClick={() => void playWord(word, "tap")}
                >
                  {calmSound ? (
                    <Volume2 className="size-5 shrink-0" aria-hidden="true" />
                  ) : null}
                  <span className="viread-learning-content" dir="ltr" lang="vi">
                    {word}
                  </span>
                </button>
              ))}
            </div>
            {retry.length > 0 && (
              <button
                type="button"
                className={styles.primary}
                onClick={() => restart(retry)}
              >
                <Repeat2 aria-hidden="true" className="size-6 shrink-0" />
                {t(sampleMode ? "hub.sampleRetryRound" : "hub.retryRound", {
                  count: retry.length,
                })}
              </button>
            )}
            <button
              className={retry.length > 0 ? styles.quiet : styles.primary}
              type="button"
              onClick={() => restart(words)}
            >
              <Repeat2 aria-hidden="true" className="size-6 shrink-0" />
              {t("hub.playAgain")}
            </button>
          </>
        )}
      </div>
    </section>
  );
}

interface QuestionProps extends Pick<SpeechPlayer, "stop"> {
  playWord: PlayWord;
  childId: string;
  target: string;
  picture?: WordArtworkDTO;
  sampleMode: boolean;
  words: readonly string[];
  audible: boolean;
  automatic: boolean;
  last: boolean;
  onSupport: () => void;
  onNext: () => void;
}

function WordQuestion({
  childId,
  target,
  picture,
  sampleMode,
  words,
  playWord,
  stop,
  audible,
  automatic,
  last,
  onSupport,
  onNext,
}: QuestionProps) {
  const t = useTranslations("entertainment");
  const [peek, setPeek] = useState(false);
  const [choice, setChoice] = useState<string | null>(null);
  const [audioError, setAudioError] = useState(false);
  const [extraLetter, setExtraLetter] = useState(false);
  const generatedImage = useWordIllustration(
    childId,
    target,
    Boolean(picture) || sampleMode,
  );
  const [options] = useState(() =>
    buildChoices(target, words, Math.floor(Math.random() * 3)),
  );
  const correct = choice === target;
  const wrong = !!choice && !correct;
  const listen = useCallback(
    (source: "auto" | "tap") => {
      if (!audible) return;
      void playWord(target, source).then((result) => {
        if (result !== "stopped") setAudioError(result === "unavailable");
      });
    },
    [audible, playWord, target],
  );

  useEffect(() => {
    if (!audible || !automatic) return;
    // Defer until the parent's speech player has mounted, including on direct entry.
    const timer = window.setTimeout(() => listen("auto"), 0);
    return () => {
      window.clearTimeout(timer);
      stop();
    };
  }, [audible, automatic, listen, stop]);

  useEffect(() => {
    if (!automatic || choice || peek || extraLetter) return;
    // A single silent hint. Never advance, count an error or reveal the
    // complete answer just because a child needs more time.
    const timer = window.setTimeout(() => setExtraLetter(true), 10_000);
    return () => window.clearTimeout(timer);
  }, [automatic, choice, peek, extraLetter]);

  useEffect(() => {
    if (!correct || !automatic) return;
    const timer = window.setTimeout(onNext, 1700);
    return () => window.clearTimeout(timer);
  }, [automatic, correct, onNext]);

  return (
    <>
      <p className={styles.cue} dir="ltr" lang="vi" data-testid="practice-cue">
        {picture ? (
          <span className={styles.cluePicture} aria-hidden="true">
            <PracticeArt object={picture} />
          </span>
        ) : generatedImage ? (
          <span className={styles.cluePicture} aria-hidden="true">
            <Image
              alt=""
              unoptimized
              width={128}
              height={128}
              className="h-full w-auto max-w-full rounded-2xl object-contain"
              src={generatedImage}
            />
          </span>
        ) : null}
        <span>
          {peek || correct ? target : cue(target, wrong || extraLetter)}
        </span>
      </p>
      <div className="flex flex-wrap justify-center gap-x-3 gap-y-1">
        {audible ? (
          <button
            className={styles.quiet}
            onClick={() => listen("tap")}
            type="button"
          >
            <Volume2 aria-hidden="true" className="size-5 shrink-0" />
            {t("hub.listen")}
          </button>
        ) : null}
        {!correct ? (
          <button
            className={styles.quiet}
            type="button"
            onClick={() => {
              if (!peek) onSupport();
              setPeek(!peek);
            }}
          >
            <Eye aria-hidden="true" className="size-5 shrink-0" />
            {peek ? t("hub.hideWord") : t("hub.showWord")}
          </button>
        ) : null}
      </div>
      {audioError && audible ? (
        <p className="text-sm text-muted">{t("hub.noAudio")}</p>
      ) : null}
      {!peek ? (
        <div className={styles.choices} data-testid="practice-choices">
          {options.map((option) => (
            <button
              className={cn(
                styles.choice,
                choice === option && (correct ? styles.right : styles.wrong),
              )}
              key={option}
              type="button"
              aria-disabled={correct}
              onClick={() => {
                if (correct) return;
                setChoice(option);
                if (option !== target) onSupport();
                if (option === target && last) onNext();
              }}
            >
              <span className="viread-learning-content" dir="ltr" lang="vi">
                {option}
              </span>
              {choice === option ? (
                correct ? (
                  <Check aria-hidden="true" className="size-5 shrink-0" />
                ) : (
                  <X aria-hidden="true" className="size-5 shrink-0" />
                )
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
      <p className="text-base font-bold" role="status">
        {peek
          ? t("hub.study")
          : correct
            ? t("hub.right")
            : wrong
              ? t("hub.retryHint")
              : t("hub.cueHint")}
      </p>
      {correct ? (
        <button className={styles.primary} type="button" onClick={onNext}>
          {t(sampleMode ? "hub.sampleNext" : "hub.nextWord")}
          <ArrowRight
            aria-hidden="true"
            className="viread-rtl-flip size-5 shrink-0"
          />
        </button>
      ) : null}
    </>
  );
}
