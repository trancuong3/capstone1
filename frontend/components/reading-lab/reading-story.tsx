"use client";

import Image from "next/image";
import { useMemo, useState } from "react";
import { useQuietVoice } from "@/hooks/use-quiet-voice";
import {
  ArrowLeft,
  ArrowRight,
  RotateCcw,
  Sparkles,
  Volume2,
  Square,
} from "lucide-react";
import { BookPageContent } from "@/components/reading/book-page-content";
import { buildPhonicsLesson } from "@/lib/reading/phonics-lesson";
import { groupReadingFocus, spokenPhrase } from "@/lib/reading/reading-focus";
import { computeUniversalPageWordLayout } from "@/lib/reading/ocr-text-reflow";
import type { ReadingPageDTO } from "@/types/reading";

const story =
  "Mây mang sách lên đồi. Bên suối, Mây gặp Na. Hai bạn ngồi dưới gốc cây. Từng trang sách mở ra một khu rừng.";
const page: ReadingPageDTO = {
  page_id: "local-may",
  page_revision_id: "local-may-v1",
  page_number: 1,
  confidence: 1,
  text: story,
  width: 800,
  height: 800,
  words: story.split(" ").map((text, index) => ({
    word_id: `may-${index}`,
    word_index: index,
    line_index: Math.floor(index / 8),
    text,
    bbox: [
      0.04 + (index % 8) * 0.11,
      0.05 + Math.floor(index / 8) * 0.12,
      0.1,
      0.08,
    ] as const,
  })),
};
const { groups } = groupReadingFocus(
  computeUniversalPageWordLayout(page).entries,
);

function Hills() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 490 330"
      className="absolute inset-x-0 bottom-0 h-full w-full"
      preserveAspectRatio="xMidYMax slice"
      fill="none"
    >
      <circle cx="363" cy="83" r="42" fill="#ffe195" />
      <g fill="#fffcf2">
        <path d="M44 66a16 16 0 0 1 21-15 28 28 0 0 1 53 4 15 15 0 0 1 17 18H44Z" />
        <path d="M380 132a14 14 0 0 1 18-13 23 23 0 0 1 44 4 11 11 0 0 1 14 14h-76Z" />
      </g>
      <path
        d="M0 195 98 109 147 151 257 61 412 199 490 139V330H0Z"
        fill="#92cbb1"
      />
      <path
        d="m202 106 55-45 58 52-34-16-15 6-16-11-13 13-11-7Z"
        fill="#f9f5df"
      />
      <path d="M0 210Q100 118 249 192Q373 132 490 176V330H0Z" fill="#589f80" />
      <path d="M0 192Q154 188 270 238T490 228V330H0Z" fill="#327964" />
      <path d="M0 258Q166 208 270 237T490 182V330H0Z" fill="#afd07d" />
      <path
        d="M330 214Q204 230 314 268Q345 292 221 330H113Q315 284 265 266Q176 224 330 214"
        fill="#ffe5ab"
      />
      <path
        d="M0 265Q98 252 178 330H0ZM357 330Q414 261 490 257V330Z"
        fill="#4a916e"
      />
      {[26, 52, 446, 465, 379].map((x, i) => (
        <g
          key={x}
          transform={`translate(${x} ${i === 4 ? 184 : 217 + (i % 2) * 18})`}
        >
          <path
            d="M0 0V36"
            stroke="#605238"
            strokeWidth="5"
            strokeLinecap="round"
          />
          <path
            d="M0 -30-14 0H-7L-20 20H20L7 0H14Z"
            fill={i % 2 ? "#225e4e" : "#34775a"}
          />
        </g>
      ))}
      <g transform="translate(316 166)">
        <path d="M0 13H42V46H0Z" fill="#fff3ce" />
        <path d="M42 13 55 4V36L42 46Z" fill="#d4b87e" />
        <path d="M-7 14 21-5 49 14Z" fill="#b55c3a" />
        <path d="M21-5 37-10 61 5 49 14Z" fill="#e58248" />
        <path
          d="M16 46V27H27V46M5 23H12V30H5ZM31 23H38V30H31Z"
          fill="#276a62"
        />
      </g>
      <g stroke="#285e54" strokeWidth="2.5" strokeLinecap="round">
        <path d="M167 54q8 0 12 7 3-7 12-7M201 34q6 0 9 5 3-5 9-5" />
      </g>
    </svg>
  );
}

const storyWordLabel = (text: string) => `Ghép âm cho tiếng ${text}`;

export function ReadingStory({
  group,
  onGroup,
}: {
  group: number;
  onGroup: (group: number) => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const {
    canListen,
    playingPhrase: speaking,
    failed: unavailable,
    stop,
    listen,
    wordOffset,
  } = useQuietVoice();
  const words = groups[group];
  const first = words[0].word;
  const current = words.find((w) => w.word.word_id === selected)?.word ?? first;
  const lesson = useMemo(
    () => buildPhonicsLesson(current.text),
    [current.text],
  );
  const phrase = useMemo(() => spokenPhrase(words), [words]);
  const spokenText = selected ? current.text : phrase.text;
  const guideId = selected || phrase.at(wordOffset) || first.word_id;
  function hear() {
    if (selected || group === groups.length - 1) {
      listen([{ spokenText, pauseAfterMs: 0 }], true);
      return;
    }
    listen(
      groups.slice(group).map((entries) => ({
        spokenText: spokenPhrase(entries).text,
        pauseAfterMs: 380,
      })),
      true,
      (part) => onGroup(group + part),
    );
  }
  function move(to: number) {
    stop();
    setSelected(null);
    onGroup(to);
  }
  const last = group === groups.length - 1;
  return (
    <section
      className="overflow-hidden rounded-[28px] border border-[#d4e2d6] bg-white shadow-[0_9px_36px_-15px_#295a471c]"
      aria-labelledby="story-name"
    >
      <div className="grid sm:grid-cols-[minmax(0,1fr)_minmax(240px,36%)]">
        <div className="relative order-first flex min-h-[96px] items-center justify-end overflow-hidden bg-[#d6eee5] py-2 pe-3 sm:order-last sm:min-h-[clamp(386px,61dvh,515px)] sm:justify-center sm:p-0">
          <div className="absolute inset-0 bg-linear-to-b from-[#c9e9e6] to-[#e6f2d0]" />
          <div className="absolute inset-0 sm:top-[22%]">
            <Hills />
          </div>
          <Image
            src="/images/reading-owl.webp"
            alt=""
            width={480}
            height={480}
            unoptimized
            loading="eager"
            className="absolute bottom-1.5 left-[5%] w-[min(29%,88px)] drop-shadow-[0_8px_8px_#25493824] sm:bottom-[6%] sm:left-[8%] sm:w-[min(77%,39dvh)]"
          />
          <div
            role="status"
            className="relative w-[62%] rounded-[18px] rounded-bl-md bg-white px-3 py-2 text-sm font-extrabold text-primary-hover shadow-xs sm:absolute sm:inset-x-[8%] sm:top-[8%] sm:w-auto sm:rounded-[22px] sm:rounded-bl-md sm:px-5 sm:py-4 sm:text-lg"
          >
            {last
              ? "Con thử kể lại câu chuyện cho người bên cạnh nhé."
              : selected
                ? "Mình cùng ghép âm tiếng này nhé!"
                : "Con chạm vào một tiếng để cùng Cú đánh vần nhé."}
          </div>
        </div>
        <div className="flex min-w-0 flex-col p-3 min-[360px]:p-4 sm:p-7 lg:p-10 [@media(max-height:720px)_and_(min-width:640px)]:py-4">
          <div className="mb-2 hidden items-center gap-2 text-xs font-black tracking-widest text-primary uppercase sm:flex">
            <span className="h-0.5 w-7 bg-primary" />
            Truyện ngắn
          </div>
          <h2
            id="story-name"
            className="text-[26px] leading-tight font-black tracking-tight text-[#183f39] sm:text-[32px]"
          >
            Cuốn sách trên đồi
          </h2>
          <div
            className="my-2 flex gap-2 [@media(min-height:721px)_and_(min-width:640px)]:my-4"
            aria-hidden="true"
          >
            {groups.map((phrase, i) => (
              <span
                key={phrase[0].word.word_id}
                className={`h-1.5 flex-1 rounded-full ${i <= group ? "bg-[#218575]" : "bg-[#e6ede5]"}`}
              />
            ))}
          </div>
          <div data-lab-phrase="" className="mb-1 min-w-0 sm:mb-3">
            <BookPageContent
              page={page}
              currentWordId={guideId}
              focusMode
              focusFollowing
              wordActionLabel={storyWordLabel}
              onWordClick={(word) => {
                stop();
                setSelected((previous) =>
                  previous === word.word_id ? null : word.word_id,
                );
              }}
            />
          </div>
          <div
            className="mt-auto rounded-[18px] border border-[#eddfbb] bg-[#fff9e9] px-2.5 py-2 text-[16px] sm:px-4 sm:py-3"
            aria-live="polite"
          >
            <div className="mb-1 flex items-center gap-1.5 text-[13px] font-bold text-[#775c26] max-sm:sr-only">
              <Sparkles className="size-4" aria-hidden="true" />
              Ghép âm cùng Cú
            </div>
            {lesson.supported ? (
              <p className="flex flex-wrap items-baseline gap-x-1.5 text-lg font-bold sm:gap-x-2 sm:text-[19px]">
                {lesson.onset && (
                  <>
                    <span>{lesson.onset.spoken}</span>
                    <span className="text-[#817750]">+</span>
                  </>
                )}
                <span>{lesson.rhyme.untoned}</span>
                {lesson.tone.spoken ? (
                  <>
                    <span className="text-[#817750]">+</span>
                    <span>{lesson.tone.spoken}</span>
                  </>
                ) : null}
                <span aria-hidden="true">→</span>
                <strong className="text-[23px] font-black text-primary-hover">
                  {lesson.focusSyllable}
                </strong>
              </p>
            ) : (
              <p>Con thử chạm vào một tiếng khác nhé.</p>
            )}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2 sm:mt-5">
            <button
              type="button"
              className="grid size-12 place-items-center rounded-2xl border border-border bg-white text-primary-hover enabled:hover:bg-sky disabled:opacity-40"
              aria-label="Cụm trước"
              disabled={group === 0}
              onClick={(event) => {
                if (event.detail <= 1) move(group - 1);
              }}
            >
              <ArrowLeft className="size-5" aria-hidden="true" />
            </button>
            {canListen ? (
              <button
                type="button"
                className="inline-flex min-h-12 min-w-12 items-center justify-center gap-1.5 rounded-2xl bg-sky px-2 text-[15px] font-extrabold text-primary-hover sm:gap-2 sm:px-3 sm:text-base"
                onClick={hear}
              >
                {speaking ? (
                  <Square className="size-4" aria-hidden="true" />
                ) : (
                  <Volume2 className="size-5" aria-hidden="true" />
                )}
                <span className="max-[380px]:sr-only">
                  {speaking
                    ? "Dừng"
                    : selected
                      ? "Nghe tiếng"
                      : last
                        ? "Nghe mẫu"
                        : "Nghe truyện"}
                </span>
              </button>
            ) : null}
            <button
              type="button"
              className="ms-auto inline-flex min-h-12 items-center gap-1.5 rounded-2xl bg-primary px-3.5 text-base font-black text-white hover:bg-primary-hover sm:gap-2 sm:px-5 sm:text-lg"
              onClick={(event) => {
                if (event.detail <= 1) move(last ? 0 : group + 1);
              }}
            >
              {last ? "Đọc lại" : "Đọc tiếp"}
              {last ? (
                <RotateCcw className="size-5" aria-hidden="true" />
              ) : (
                <ArrowRight className="size-5" aria-hidden="true" />
              )}
            </button>
          </div>
          {unavailable ? (
            <p className="mt-2 text-sm text-muted" role="status">
              Máy chưa đọc mẫu được. Con vẫn có thể ghép âm.
            </p>
          ) : null}
        </div>
      </div>
    </section>
  );
}
