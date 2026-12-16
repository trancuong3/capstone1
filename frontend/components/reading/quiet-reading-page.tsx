"use client";

import { useMemo, useRef, useState } from "react";
import { ListMusic, Square, Volume2, X } from "lucide-react";
import { groupReadingFocus, spokenPhrase } from "@/lib/reading/reading-focus";
import { useQuietVoice } from "@/hooks/use-quiet-voice";
import { computeUniversalPageWordLayout } from "@/lib/reading/ocr-text-reflow";
import { ReadingOwl } from "@/components/common/reading-owl";
import { QuietPhonics } from "@/components/reading/quiet-phonics";
import { BookPageContent } from "@/components/reading/book-page-content";
import type { QuietPageNavigation } from "@/components/reading/reading-focus-tools";
import { useTranslations } from "@/hooks/use-i18n";
import {
  buildPhonicsLesson,
  type PhonicsLessonPlan,
} from "@/lib/reading/phonics-lesson";
import type { ReadingPageDTO } from "@/types/reading";

export function QuietReadingPage({
  page,
  size,
  onSize,
  onNearEnd,
  navigation,
}: {
  page: ReadingPageDTO;
  size: number;
  onSize: (value: number) => void;
  onNearEnd?: () => void;
  navigation: QuietPageNavigation;
}) {
  const t = useTranslations("reading");
  const [hint, setHint] = useState<{
    id: string;
    lesson: PhonicsLessonPlan;
  } | null>(null);
  const reflow = useMemo(() => computeUniversalPageWordLayout(page), [page]);
  const focus = useMemo(() => groupReadingFocus(reflow.entries), [reflow]);
  const { groups } = focus;
  const [group, setGroup] = useState(() =>
    navigation.openAtEnd ? Math.max(0, groups.length - 1) : 0,
  );
  const phrase = groups[group];
  const atEnd = group === groups.length - 1 && !navigation.next;
  const root = useRef<HTMLDivElement>(null);
  const player = useQuietVoice();
  const { canListen, playingPhrase, listen, wordOffset, failed, stop } = player;
  const [throughPage, setThroughPage] = useState(false);
  const readingThrough = playingPhrase && throughPage;
  const readingOne = playingPhrase && !throughPage;
  const showThrough = !hint && (readingThrough || group + 1 < groups.length);
  function browse(index: number) {
    stop();
    setHint(null);
    setGroup(index);
    if (index > group && index === groups.length - 1) onNearEnd?.();
  }
  function hearToEnd() {
    if (readingThrough) return stop();
    setThroughPage(true);
    setHint(null);
    // Only this deliberate action follows the audio. Never infer reading
    // progress or advance the page. One passage can be stopped at any word.
    listen(
      groups.slice(group).map((entries) => ({
        spokenText: spokenPhrase(entries).text,
        pauseAfterMs: 380,
      })),
      true,
      (index) => {
        setGroup(group + index);
        if (group + index === groups.length - 1) onNearEnd?.();
      },
    );
  }
  const { text, at } = useMemo(() => spokenPhrase(phrase ?? []), [phrase]);
  const lesson = hint?.lesson;
  // Only highlight boundaries actually emitted by the installed voice.
  const highlighted = at(wordOffset);

  return (
    <div ref={root}>
      <BookPageContent
        page={page}
        focusMode
        focusSize={size}
        onFocusSize={onSize}
        quietLayout={{ reflow, focus, group, onBrowse: browse }}
        quietGuideWordId={playingPhrase ? highlighted : hint?.id}
        quietNavigation={{
          ...navigation,
          restart:
            navigation.restart ??
            (groups.length > 1 ? () => browse(0) : undefined),
        }}
        wordActionLabel={(word) => t("preparation.quietWord", { word })}
        onWordClick={(word) => {
          stop();
          setHint((previous) =>
            previous?.id === word.word_id
              ? null
              : { id: word.word_id, lesson: buildPhonicsLesson(word.text) },
          );
        }}
      />
      <div className="mx-auto mt-3 max-w-[44rem] rounded-2xl bg-sky px-3 py-3 text-primary-hover sm:mt-4 sm:px-4">
        <div className="flex flex-wrap items-center gap-2">
          {lesson ? null : typeof navigator !== "undefined" &&
            navigator.onLine !== false ? (
            <ReadingOwl className="size-11 shrink-0 sm:size-14" />
          ) : null}
          {!lesson?.supported ? (
            <p
              role="status"
              className="min-w-0 flex-1 basis-32 text-sm font-semibold leading-relaxed [overflow-wrap:anywhere] sm:text-base"
            >
              {lesson
                ? t("preparation.quietNoHint", { word: lesson.rawText })
                : atEnd && (group > 0 || navigation.previous)
                  ? t("preparation.quietRetell")
                  : t("preparation.quietHint")}
            </p>
          ) : null}
          {canListen && text ? (
            <div
              className={
                showThrough
                  ? "grid w-full grid-cols-2 gap-2"
                  : "min-w-0 flex-1 basis-36"
              }
            >
              <button
                type="button"
                disabled={readingThrough}
                className="inline-flex min-h-11 w-full min-w-0 items-center justify-center gap-1.5 rounded-control bg-white px-2 py-2 text-sm font-bold leading-snug text-primary-hover [overflow-wrap:anywhere] focus-visible:outline-3 focus-visible:outline-primary disabled:opacity-60 sm:text-base"
                onClick={() => {
                  if (readingOne) return stop();
                  if (group === groups.length - 1) onNearEnd?.();
                  setThroughPage(false);
                  listen([{ spokenText: text, pauseAfterMs: 0 }], true);
                }}
              >
                {readingOne ? (
                  <Square aria-hidden="true" className="size-5 shrink-0" />
                ) : (
                  <Volume2 aria-hidden="true" className="size-5 shrink-0" />
                )}
                {readingOne
                  ? t("controls.stopSampleAria")
                  : t("preparation.quietListenPhrase")}
              </button>
              {showThrough ? (
                <button
                  type="button"
                  disabled={readingOne}
                  className="inline-flex min-h-11 min-w-0 items-center justify-center gap-1.5 rounded-control bg-primary px-2 py-2 text-sm font-bold leading-snug text-white [overflow-wrap:anywhere] hover:bg-primary-hover focus-visible:outline-3 focus-visible:outline-primary disabled:opacity-60 sm:text-base"
                  onClick={hearToEnd}
                >
                  {readingThrough ? (
                    <Square aria-hidden="true" className="size-5 shrink-0" />
                  ) : (
                    <ListMusic aria-hidden="true" className="size-5 shrink-0" />
                  )}
                  {readingThrough
                    ? t("controls.stopSampleAria")
                    : t("preparation.quietToEnd")}
                </button>
              ) : null}
            </div>
          ) : null}
          {hint ? (
            <button
              type="button"
              aria-label={t("phonics.closeAria")}
              className="ms-auto inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-white text-primary-hover focus-visible:outline-3 focus-visible:outline-primary"
              onClick={() => {
                const selected = hint.id;
                stop();
                setHint(null);
                const words =
                  root.current?.querySelectorAll<HTMLElement>("[data-word-id]");
                if (words)
                  for (const node of words)
                    if (node.dataset.wordId === selected) {
                      node.focus({ preventScroll: true });
                      break;
                    }
              }}
            >
              <X className="size-5" aria-hidden="true" />
            </button>
          ) : null}
        </div>
        {lesson?.supported ? (
          <div className="mt-2">
            <QuietPhonics key={hint?.id} lesson={lesson} player={player} />
          </div>
        ) : null}
        {failed ? (
          <p className="mt-2 text-sm" role="status">
            {t("tutor.audioUnavailable")}
          </p>
        ) : canListen === false ? (
          <p className="mt-2 text-sm leading-relaxed">
            {t("preparation.quietNoVoice")}
          </p>
        ) : null}
      </div>
    </div>
  );
}
