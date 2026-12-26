"use client";

import { Star } from "lucide-react";
import Image from "next/image";
import { useEffect, useMemo, useState } from "react";

import { createAdaptiveLearningService } from "@/lib/api/adaptive-learning-service";
import { uniqueStoryWords } from "@/lib/entertainment/story-words";
import { normalizeVietnameseText } from "@/lib/reading/vietnamese-text";
import type { EntertainmentRecommendationsDTO } from "@/types/adaptive-learning";
import type { WordArtworkDTO } from "@/types/memory-game";

import { PracticeArt } from "./practice-art";
import { useWordIllustration } from "./use-word-illustration";

type StoryPractice = {
  words: string[];
  child: string | null;
  missing: string | undefined;
  local?: ReadonlyMap<string, WordArtworkDTO>;
};

// Both storytelling activities use the same authenticated reading suggestions.
// Keep link hints and the child's free-form story out of illustration requests.
export function useStoryPractice(
  childId: string | null,
  gender: "female" | "male",
  linkWords: string[],
): StoryPractice {
  const [recommendations, setRecommendations] =
    useState<EntertainmentRecommendationsDTO | null>(null);
  useEffect(() => {
    if (!childId || linkWords.length) return;
    const controller = new AbortController();
    void createAdaptiveLearningService()
      .getRecommendations(childId, gender, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted && data.child_id === childId) {
          setRecommendations(data);
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [childId, gender, linkWords.length]);

  return useMemo(() => {
    if (linkWords.length)
      return {
        words: uniqueStoryWords(linkWords).slice(0, 5),
        child: null,
        missing: undefined,
      };
    const active =
      recommendations?.child_id === childId ? recommendations : null;
    const words = uniqueStoryWords(active?.focus_difficult_words ?? []).slice(
      0,
      5,
    );
    const local = new Map(
      active?.practice_pictures?.map(
        (art) => [normalizeVietnameseText(art.word), art] as const,
      ),
    );
    const missing = words.find(
      (word) => !local.has(normalizeVietnameseText(word)),
    );
    return { words, child: active?.child_id ?? null, missing, local };
  }, [childId, recommendations, linkWords]);
}

// Only mounted during creative free play. No clue can change the observation
// scene, the grading rubric or the timing of a recall question.
export function StoryWordIcon({
  practice,
  word,
}: {
  practice: StoryPractice;
  word: string;
}) {
  const child = practice.missing === word ? practice.child : null;
  const local = practice.local?.get(normalizeVietnameseText(word));
  if (!local && !child) return null;
  return (
    <span
      className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-xl bg-amber-50 [&>svg[data-sprite-key]]:size-10"
      aria-hidden="true"
    >
      {local ? (
        <PracticeArt object={local} />
      ) : child ? (
        <ReviewedStoryPicture
          key={JSON.stringify([child, word])}
          child={child}
          word={word}
        />
      ) : null}
    </span>
  );
}

// Unmount the previous result as soon as its trusted reading hint disappears.
// The same spelling can also occur in an untrusted link or a different profile.
function ReviewedStoryPicture({
  child,
  word,
}: {
  child: string;
  word: string;
}) {
  const picture = useWordIllustration(child, word, false);
  return picture ? (
    <Image
      alt=""
      unoptimized
      width={40}
      height={40}
      src={picture}
      className="size-full object-contain"
    />
  ) : (
    <Star className="size-5 fill-amber-300 text-amber-700" />
  );
}
