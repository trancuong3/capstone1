"use client";

import { lazy, Suspense, type ComponentType } from "react";

import type { WordArtworkDTO } from "@/types/memory-game";

import { WordArtworkPreview } from "./memory-game/word-artwork";

// Only the legacy vector sprites need the full memory-game scene.
// A failed download must leave the word, voice and choices usable.
type PracticeArtProps = { object: WordArtworkDTO };

const LocalDrawing = lazy<ComponentType<PracticeArtProps>>(() =>
  import("./memory-game/memory-scene-canvas")
    .then(({ MemoryWordIllustration }) => ({ default: MemoryWordIllustration }))
    .catch(() => ({ default: () => null })),
);

export function PracticeArt({ object }: PracticeArtProps) {
  if (object.illustration) return <WordArtworkPreview object={object} />;
  return (
    <Suspense fallback={null}>
      <LocalDrawing object={object} />
    </Suspense>
  );
}
