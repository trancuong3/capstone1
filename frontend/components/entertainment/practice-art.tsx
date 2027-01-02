"use client";

import { lazy, Suspense, type ComponentType } from "react";

import type { WordArtworkDTO } from "@/types/memory-game";

// The only heavy drawing code is needed when a local picture is shown.
// A failed download must leave the word, voice and choices usable.
type PracticeArtProps = { object: WordArtworkDTO };

const LocalDrawing = lazy<ComponentType<PracticeArtProps>>(() =>
  import("./memory-game/memory-scene-canvas")
    .then(({ MemoryWordIllustration }) => ({ default: MemoryWordIllustration }))
    .catch(() => ({ default: () => null })),
);

export function PracticeArt({ object }: PracticeArtProps) {
  return (
    <Suspense fallback={null}>
      <LocalDrawing object={object} />
    </Suspense>
  );
}
