import Image from "next/image";

const positions = {
  MEMORY_GAME: [0, 0],
  PICTURE_DESCRIPTION: [-100, 0],
  SENTENCE_SHOOTER: [0, -100],
  KARAOKE: [-100, -100],
} as const;

/** All four tiles reuse one sheet. The sheet is twice the displayed tile width. */
export function ActivityArt({
  game,
  compact = false,
}: {
  game: keyof typeof positions;
  compact?: boolean;
}) {
  const [left, top] = positions[game];
  return (
    <span
      aria-hidden="true"
      className="absolute inset-0 overflow-hidden rounded-[inherit]"
    >
      <Image
        alt=""
        data-activity-art={game}
        src="/images/play-learn/activities.webp"
        width={1254}
        height={1254}
        loading="eager"
        sizes={
          compact
            ? "160px"
            : "(max-width: 719px) 94vw, (max-width: 1199px) 48vw, 560px"
        }
        className="absolute size-[200%] max-w-none"
        style={{ left: left + "%", top: top + "%" }}
      />
    </span>
  );
}
