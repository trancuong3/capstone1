import type { GameKey } from "@/types/adaptive-learning";

// Small, non-interactive illustrations for the four activity cards.
function StoryPicture() {
  return (
    <g transform="rotate(-7 80 77)">
      <rect
        x="28"
        y="34"
        width="105"
        height="94"
        rx="11"
        fill="#CE8542"
        opacity=".21"
      />
      <rect
        x="26"
        y="29"
        width="105"
        height="94"
        rx="11"
        fill="#FFFEF8"
        stroke="#EDB877"
        strokeWidth="2"
      />
      <rect x="34" y="37" width="89" height="71" rx="6" fill="#A0DFE4" />
      <circle cx="98" cy="56" r="12" fill="#FFCE52" />
      <path
        d="M43 56a6 6 0 0 1 6-6 9 9 0 0 1 17 0 6 6 0 0 1 6 6Z"
        fill="white"
      />
      <path
        d="M34 85 58 61q4-4 8 0l27 27 15-14q4-4 8 0l7 7v20H34Z"
        fill="#4BA998"
      />
      <path
        d="M34 90q24-10 49 0t40 2v10a6 6 0 0 1-6 6H40a6 6 0 0 1-6-6Z"
        fill="#8CC865"
      />
      <path d="M49 91V78h17v13Z" fill="#FFF6DD" />
      <path d="m45 79 12-12 13 12Z" fill="#E8624D" />
      <path d="M55 91v-8h5v8Z" fill="#96583B" />
      <path d="M89 107q-7-9-21-13 22 1 33 13Z" fill="#FFDF89" />
      <path
        d="M99 115h18"
        stroke="#F3B766"
        strokeWidth="3"
        strokeLinecap="round"
      />
    </g>
  );
}

function LetterBlocks() {
  return (
    <g strokeLinejoin="round">
      <g transform="rotate(-12 74 53)">
        <rect x="50" y="23" width="54" height="57" rx="12" fill="#DD7335" />
        <rect x="50" y="19" width="54" height="55" rx="12" fill="#FFAC48" />
        <path
          d="M65 59 76 33h2l11 26m-20-8h16"
          stroke="white"
          strokeWidth="7"
          strokeLinecap="round"
          fill="none"
        />
      </g>
      <g transform="rotate(-6 51 102)">
        <rect x="24" y="78" width="55" height="56" rx="12" fill="#4385C5" />
        <rect x="24" y="74" width="55" height="54" rx="12" fill="#6EAEED" />
        <path
          d="M42 115V87h11c11 0 11 13 0 13H42m11 0c13 0 13 15 0 15H42"
          stroke="white"
          strokeWidth="7"
          strokeLinecap="round"
          fill="none"
        />
      </g>
      <g transform="rotate(10 110 98)">
        <rect x="83" y="75" width="55" height="56" rx="12" fill="#168574" />
        <rect x="83" y="71" width="55" height="54" rx="12" fill="#32B8A2" />
        <path
          d="M120 88a14 14 0 1 0 0 20"
          stroke="white"
          strokeWidth="7"
          fill="none"
          strokeLinecap="round"
        />
      </g>
    </g>
  );
}

function SingingMic() {
  return (
    <>
      <path
        d="M92 116c0 25-38 22-43 8"
        fill="none"
        stroke="#9A6098"
        strokeWidth="4"
        strokeLinecap="round"
      />
      <g transform="rotate(24 88 80)">
        <rect x="79" y="93" width="18" height="31" rx="7" fill="#815080" />
        <path
          d="M53 64v6a35 35 0 0 0 70 0v-6"
          fill="none"
          stroke="#815080"
          strokeWidth="7"
          strokeLinecap="round"
        />
        <rect x="62" y="19" width="52" height="75" rx="26" fill="#E56481" />
        <rect x="62" y="16" width="52" height="72" rx="26" fill="#FF929E" />
        <path
          d="M63 42h17m-17 12h17m16-12h17M96 54h17"
          stroke="#C14E69"
          strokeWidth="5"
          strokeLinecap="round"
        />
        <path
          d="M74 31q6-7 15-6"
          stroke="#FFDBD9"
          strokeWidth="6"
          fill="none"
          strokeLinecap="round"
        />
      </g>
      <path
        d="M29 64V39l23-6v24M29 46l23-6"
        fill="none"
        stroke="#9B62B2"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="5"
      />
      <ellipse cx="23" cy="64" rx="8" ry="6" fill="#9B62B2" />
      <ellipse cx="46" cy="57" rx="8" ry="6" fill="#9B62B2" />
      <path
        d="M130 111V88l12 4"
        fill="none"
        stroke="#EB8541"
        strokeWidth="5"
        strokeLinecap="round"
      />
      <ellipse cx="124" cy="111" rx="8" ry="6" fill="#EB8541" />
    </>
  );
}

function MatchingCards() {
  return (
    <>
      <g transform="rotate(-16 59 74)">
        <rect x="26" y="30" width="68" height="91" rx="11" fill="#218A82" />
        <rect x="26" y="26" width="68" height="91" rx="11" fill="#46B8A5" />
        <rect
          x="32"
          y="32"
          width="56"
          height="79"
          rx="7"
          stroke="white"
          strokeWidth="2"
          strokeDasharray="4 4"
          fill="none"
        />
        <path
          d="M60 48q2 18 18 23-16 5-18 23-3-18-19-23 16-5 19-23Z"
          fill="#DDF9E8"
        />
      </g>
      <g transform="rotate(12 104 86)">
        <rect x="70" y="44" width="68" height="91" rx="11" fill="#7DAD9D" />
        <rect
          x="70"
          y="40"
          width="68"
          height="91"
          rx="11"
          fill="#FFFDF5"
          stroke="#9BD5BE"
          strokeWidth="2"
        />
        <path
          d="m82 82 2-18 14 9q6-2 12 0l13-9 2 18c9 39-53 39-43 0Z"
          fill="#F6A344"
        />
        <path
          d="m91 87 2 2m22-2-2 2m-13 8q3 4 6 0"
          stroke="#593F3E"
          strokeWidth="4"
          strokeLinecap="round"
          fill="none"
        />
        <path
          d="M99 72v6m8-6v6"
          stroke="#D36D37"
          strokeWidth="4"
          strokeLinecap="round"
        />
      </g>
    </>
  );
}

const scenes = {
  PICTURE_DESCRIPTION: StoryPicture,
  SENTENCE_SHOOTER: LetterBlocks,
  KARAOKE: SingingMic,
  MEMORY_GAME: MatchingCards,
} satisfies Record<GameKey, () => React.ReactNode>;

export function ActivityIllustration({ game }: { readonly game: GameKey }) {
  const Scene = scenes[game];
  return (
    <svg
      aria-hidden="true"
      className="w-full max-w-40"
      viewBox="0 0 160 152"
      fill="none"
    >
      <ellipse
        cx="80"
        cy="131"
        rx="50"
        ry="6"
        fill="currentColor"
        opacity=".09"
      />
      <path
        d="m121 14 3 8 8 3-8 3-3 8-3-8-8-3 8-3Z"
        fill="currentColor"
        opacity=".5"
      />
      <circle cx="21" cy="88" r="3" fill="currentColor" opacity=".35" />
      <circle cx="142" cy="65" r="4" fill="currentColor" opacity=".24" />
      <Scene />
    </svg>
  );
}
