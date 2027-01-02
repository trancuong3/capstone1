"use client";

import { useEffect, useId, useState, type ReactNode } from "react";

import atlas from "@/lib/entertainment/memory-atlas.json";
import type { WordArtworkDTO, WordIllustrationDTO } from "@/types/memory-game";

const width = atlas.columns;
const capacity = width * width;
const parts = new Map(
  Array.from(
    atlas.glyphs,
    (glyph, index) =>
      [
        glyph,
        {
          sheet: Math.floor(index / capacity),
          col: index % width,
          row: Math.floor(index / width) % width,
        },
      ] as const,
  ),
);

type Result = "loaded" | "fallback";
interface Sheets {
  id: string;
  statuses: ReadonlyMap<number, Result>;
  showWhileLoading?: boolean;
}

/** A single SVG definition per necessary sheet, shared by every occurrence.
 * The only URL is a build-time local filename. A missing sheet uses the same
 * Unicode symbols via the system font, so it cannot turn into a different clue.
 */
export function useWordArtwork(sets: readonly WordArtworkDTO[]) {
  const id = "word-art-" + useId().replace(/:/g, "");
  const [statuses, setStatuses] = useState<ReadonlyMap<number, Result>>(
    () => new Map(),
  );
  const sheets = new Set<number>();
  for (const item of sets) {
    for (const glyph of [
      item.illustration?.subject,
      item.illustration?.companion,
    ]) {
      const part = glyph && parts.get(glyph);
      if (part) sheets.add(part.sheet);
    }
  }
  const pending = Array.from(sheets)
    .filter((index) => !statuses.has(index))
    .join(",");
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => {
      setStatuses((previous) => {
        const next = new Map(previous);
        for (const index of pending.split(",").map(Number)) {
          if (!next.has(index)) next.set(index, "fallback");
        }
        return next;
      });
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [pending]);

  function record(index: number, value: Result) {
    setStatuses((previous) =>
      previous.has(index) ? previous : new Map(previous).set(index, value),
    );
  }

  return {
    id,
    statuses,
    ready: !pending,
    definitions: sheets.size ? (
      <defs>
        {Array.from(sheets, (index) =>
          statuses.get(index) === "fallback" ? null : (
            <image
              key={index}
              id={id + "-" + index}
              href={"/images/play-learn/" + atlas.files[index]}
              width={width}
              height={width}
              preserveAspectRatio="none"
              onLoad={() => record(index, "loaded")}
              onError={() => record(index, "fallback")}
            />
          ),
        )}
      </defs>
    ) : null,
  };
}

function glyph(
  art: Sheets,
  symbol: string,
  x: number,
  y: number,
  size: number,
) {
  const source = parts.get(symbol);
  const status = source && art.statuses.get(source.sheet);
  if (!source || status === "fallback" || (art.showWhileLoading && !status)) {
    return (
      <text
        x={x + size / 2}
        y={y + size * 0.83}
        fontSize={size * 0.86}
        textAnchor="middle"
        fontFamily="Apple Color Emoji, Segoe UI Emoji, Noto Color Emoji, sans-serif"
      >
        {symbol}
      </text>
    );
  }
  return (
    <svg
      x={x}
      y={y}
      width={size}
      height={size}
      viewBox={[source.col, source.row, 1, 1].join(" ")}
      overflow="hidden"
    >
      <use href={"#" + art.id + "-" + source.sheet} />
    </svg>
  );
}

function sparkle(cx: number, cy: number, scale: number) {
  return (
    <path
      d="M0 -12 Q2 -2 10 0 Q2 2 0 12 Q-2 2 -10 0 Q-2 -2 0 -12Z"
      transform={`translate(${cx} ${cy}) scale(${scale})`}
      fill="#ffcf2e"
      stroke="#bd7100"
      strokeWidth="1.6"
    />
  );
}

function paint(art: Sheets, recipe: WordIllustrationDTO) {
  const { subject, companion, effect } = recipe;
  const main = (x: number, y: number, size: number) =>
    glyph(art, subject, x, y, size);
  if (companion) {
    const other = (x: number, y: number, size: number) =>
      glyph(art, companion, x, y, size);
    if (effect === "eat")
      return (
        <>
          {main(18, 3, 82)}
          {other(0, 45, 44)}
        </>
      );
    if (effect === "above")
      return (
        <>
          {main(25, 0, 49)}
          {other(25, 51, 49)}
        </>
      );
    if (effect === "below")
      return (
        <>
          {main(25, 51, 49)}
          {other(25, 0, 49)}
        </>
      );
    return (
      <>
        {main(0, 19, 53)}
        {other(51, 31, 49)}
      </>
    );
  }
  switch (effect) {
    case "sing":
      return (
        <>
          {main(19, 15, 81)}
          <g
            stroke="#6444b8"
            strokeWidth={4.5}
            strokeLinecap="round"
            fill="#6444b8"
          >
            <path d="M9 35V14L29 8V29" fill="none" />
            <ellipse cx="6.5" cy="36" rx="4.6" ry="3.7" />
            <ellipse cx="26" cy="30" rx="4.6" ry="3.7" />
          </g>
        </>
      );
    case "swim":
      return (
        <>
          {main(8, 0, 84)}
          <g fill="none" stroke="#0076a4" strokeWidth="5" strokeLinecap="round">
            <path d="M5 72q11 11 22 0t22 0t22 0t23 0" />
            <path d="M16 87q11 10 22 0t22 0t23 0" stroke="#24abc7" />
          </g>
        </>
      );
    case "sleep":
      return (
        <>
          <g transform="rotate(-14 50 57)">{main(5, 18, 76)}</g>
          <path
            d="M59 26h12L59 40h12 M77 5h18L77 24h18"
            strokeWidth="4.7"
            strokeLinejoin="round"
            strokeLinecap="round"
            stroke="#544da0"
            fill="none"
          />
        </>
      );
    case "fly":
      return (
        <>
          <path
            d="M70 60Q97 47 94 28M72 73Q90 69 96 60"
            fill="none"
            stroke="#087f8d"
            strokeWidth="3.4"
            strokeLinecap="round"
            strokeDasharray="6 6"
          />
          {main(0, 4, 82)}
        </>
      );
    case "sparkle":
      return (
        <>
          {main(11, 12, 78)}
          {sparkle(14, 20, 1.05)}
          {sparkle(85, 10, 0.7)}
          {sparkle(89, 76, 0.86)}
        </>
      );
    case "rain":
      return (
        <>
          {main(7, 0, 86)}
          <path
            d="M28 82l-4 9m29 -8l-4 11m26 -14l-4 9"
            stroke="#007ac0"
            strokeWidth="4.5"
            strokeLinecap="round"
          />
        </>
      );
    default:
      return main(0, 0, 100);
  }
}

export function ComposedPicture({
  art,
  recipe,
}: {
  art: Sheets;
  recipe: WordIllustrationDTO;
}) {
  return (
    <g
      aria-hidden="true"
      data-effect={recipe.effect}
      data-subject={recipe.subject}
    >
      {paint(art, recipe)}
    </g>
  );
}

export function getSubOffsets(
  count: number,
  compact = false,
): readonly { dx: number; dy: number; scale: number }[] {
  if (count <= 1) return [{ dx: 0.5, dy: 0.5, scale: 0.92 }];
  if (count === 2) {
    return [
      { dx: 0.25, dy: 0.5, scale: compact ? 0.59 : 0.79 },
      { dx: 0.75, dy: 0.5, scale: compact ? 0.59 : 0.79 },
    ];
  }
  if (compact) {
    return [
      { dx: 0.5, dy: 0.25, scale: 0.49 },
      { dx: 0.25, dy: 0.75, scale: 0.49 },
      { dx: 0.75, dy: 0.75, scale: 0.49 },
    ];
  }
  return [
    { dx: 0.18, dy: 0.58, scale: 0.53 },
    { dx: 0.5, dy: 0.36, scale: 0.53 },
    { dx: 0.82, dy: 0.58, scale: 0.53 },
  ];
}

/** Use the same composition and count while local artwork is loading.
 * The timed memory scene still waits for the complete set of sheets. */
export function WordArtworkPreview({
  object,
  children,
}: {
  object: WordArtworkDTO;
  children?: ReactNode;
}) {
  const art = useWordArtwork([object]);
  const visibleArt = { ...art, showWhileLoading: true };
  const width = object.count > 1 ? 170 : 100;
  return (
    <svg
      aria-hidden="true"
      className="size-24 shrink-0 sm:size-28"
      viewBox={`-5 -5 ${width + 10} 110`}
      data-sprite-key={object.sprite_key}
      data-art-ready={art.ready ? "true" : "false"}
    >
      {art.definitions}
      {getSubOffsets(object.count).map(({ dx, dy, scale }, index) => (
        <g
          key={index}
          transform={`translate(${dx * width - 50 * scale} ${dy * 100 - 50 * scale}) scale(${scale})`}
        >
          {object.illustration ? (
            <ComposedPicture art={visibleArt} recipe={object.illustration} />
          ) : (
            children
          )}
        </g>
      ))}
    </svg>
  );
}
