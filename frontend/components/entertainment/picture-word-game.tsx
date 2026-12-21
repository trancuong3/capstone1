"use client";

import {
  Check,
  ChevronDown,
  ChevronRight,
  Lightbulb,
  Plus,
  RotateCcw,
  Sparkles,
  Volume2,
} from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";
import { useTranslations } from "@/hooks/use-i18n";
import {
  endsInStoryStarter,
  storyStarters,
  storyWordMatcher,
} from "@/lib/entertainment/story-words";
import { normalizeVietnameseText } from "@/lib/reading/vietnamese-text";
import { cn } from "@/lib/utils/cn";

interface WordCard {
  word: string;
  hint: string;
  illustration?: ReactNode;
  priority?: boolean | number;
}

interface WordGameProps {
  cards: readonly WordCard[];
  disabled?: boolean;
  onStart: () => void;
  onListen?: (word: string) => void;
  onMatch?: (word: string) => void;
  onInsert?: (word: string) => void;
  draft?: string;
}

function shuffle<T>(list: readonly T[]) {
  const result = [...list];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function uniqueCards(cards: readonly WordCard[]) {
  const words = new Set<string>();
  const hints = new Set<string>();
  // Loại từ trùng, che đáp án trong gợi ý và bỏ thẻ không có đủ manh mối để bé phân biệt.
  return cards.flatMap(({ word, hint, illustration, priority }) => {
    const key = normalizeVietnameseText(word);
    if (!key || words.has(key)) return [];
    // A generated definition can repeat the answer verbatim. Mask it both
    // on the card and in the text sent to the read-aloud button.
    const masked = hint
      .normalize("NFC")
      .replace(
        new RegExp(
          `(?<![\\p{L}\\p{M}\\p{N}])${key.split(" ").join("[^\\p{L}\\p{M}\\p{N}]+")}(?![\\p{L}\\p{M}\\p{N}])`,
          "giu",
        ),
        "…",
      );
    const clue = normalizeVietnameseText(masked);
    if (!illustration && (!clue || hints.has(clue))) return [];
    words.add(key);
    hints.add(clue);
    return [{ word, hint: clue ? masked : "", illustration, priority }];
  });
}

// Deal on a deliberate click. A live transcript or timer re-render never moves the answers.
function deal(cards: readonly WordCard[]) {
  const questions = shuffle(cards).sort(
    (a, b) => Number(b.priority ?? 0) - Number(a.priority ?? 0),
  );
  // Mỗi lượt có tối đa năm câu. Một câu ghép đáp án với
  // tối đa hai thẻ khác rồi xáo vị trí để bé tự chọn.
  return questions.slice(0, 5).map((answer) => {
    const others = shuffle(cards.filter((card) => card !== answer)).slice(0, 2);
    return { answer, choices: shuffle([answer, ...others]) };
  });
}

/** Optional practice. No attempt, score or draft is written when picking a card. */
export function PictureWordGame({
  cards,
  disabled,
  draft = "",
  onStart,
  onListen,
  onMatch,
  onInsert,
}: WordGameProps) {
  const t = useTranslations("games");
  const picture = useTranslations("entertainment");
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [deck, setDeck] = useState<ReturnType<typeof deal>>([]);
  const [index, setIndex] = useState(0);
  const [picked, setPicked] = useState("");
  const eligible = useMemo(() => uniqueCards(cards), [cards]);
  if (eligible.length < 2) return null;
  const current = deck[index];
  const matched = !!current && picked === current.answer.word;
  const done = matched && index === deck.length - 1;
  const total = deck.length || Math.min(5, eligible.length);
  const completed = index + Number(matched);
  const isPicture = !!eligible[0].illustration;
  const start = () => {
    setDeck(deal(eligible));
    setPicked("");
    setIndex(0);
  };
  const answer = current?.answer;
  return (
    <section
      className="overflow-hidden rounded-2xl border border-teal-200 bg-teal-50/70 text-ink"
      data-testid="picture-word-game"
    >
      <button
        type="button"
        data-testid="word-game-open"
        aria-expanded={open}
        aria-controls={panelId}
        disabled={disabled && !open}
        onClick={() => {
          if (!open) {
            onStart();
            if (!deck.length) start();
          }
          setOpen(!open);
        }}
        className="flex min-h-14 w-full items-center gap-2.5 px-3 py-2.5 text-start font-extrabold hover:bg-teal-100/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary disabled:opacity-60 sm:px-4"
      >
        <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-teal-700 text-white">
          {done ? (
            <Check aria-hidden className="size-5" />
          ) : (
            <Sparkles aria-hidden className="size-5" />
          )}
        </span>
        <span className="flex-1 text-sm text-teal-950 sm:text-base">
          {t(isPicture ? "wordPlay.picture" : "wordPlay.clue")}
        </span>
        <span
          className="rounded-full bg-white px-2.5 py-1 text-xs font-extrabold text-teal-800 tabular-nums"
          data-testid="word-game-progress"
        >
          {completed}/{total}
        </span>
        <ChevronDown
          aria-hidden
          className={cn("size-5 text-teal-800", open && "rotate-180")}
        />
      </button>
      <div id={panelId} hidden={!open}>
        {open && current && answer ? (
          <div className="space-y-3 px-3 pb-3 sm:px-4 sm:pb-4">
            <div className="flex gap-1" aria-hidden>
              {deck.map((card, i) => (
                <span
                  key={card.answer.word}
                  className={cn(
                    "h-1.5 flex-1 rounded-full",
                    i < completed ? "bg-teal-600" : "bg-teal-100",
                  )}
                />
              ))}
            </div>
            <div className="flex items-center justify-center gap-3 rounded-xl bg-white px-3 py-3">
              {answer.illustration ?? (
                <Lightbulb
                  aria-hidden
                  className="size-6 shrink-0 text-amber-600"
                />
              )}
              {answer.hint && (
                <p
                  className="viread-learning-content text-base font-bold wrap-anywhere"
                  dir="ltr"
                  lang="vi"
                >
                  {answer.hint}
                </p>
              )}
              {onListen && !isPicture && !matched && (
                <button
                  type="button"
                  className="grid size-11 shrink-0 place-items-center rounded-full bg-sky text-primary"
                  aria-label={picture("pictureDescription.listenGuide")}
                  disabled={disabled}
                  onClick={() => onListen(answer.hint)}
                >
                  <Volume2 aria-hidden className="size-5" />
                </button>
              )}
            </div>
            <div
              className={cn(
                "grid gap-2",
                current.choices.length === 2 ? "grid-cols-2" : "sm:grid-cols-3",
              )}
            >
              {current.choices.map((card) => (
                <button
                  type="button"
                  key={card.word}
                  disabled={disabled || matched}
                  aria-pressed={picked === card.word}
                  lang="vi"
                  dir="ltr"
                  className={cn(
                    "viread-learning-content flex min-h-12 items-center justify-center gap-1 rounded-xl border-2 px-2 py-2 text-base font-extrabold wrap-anywhere focus-visible:outline-2 focus-visible:outline-primary",
                    picked !== card.word
                      ? "border-slate-200 bg-white enabled:hover:border-teal-500"
                      : matched
                        ? "border-teal-700 bg-teal-700 text-white"
                        : "border-amber-400 bg-amber-50 text-amber-950",
                  )}
                  onClick={() => {
                    setPicked(card.word);
                    if (card.word === answer.word) onMatch?.(card.word);
                  }}
                >
                  {matched && card.word === picked && (
                    <Check aria-hidden className="size-4 shrink-0" />
                  )}
                  {card.word}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p role="status" className="text-sm font-bold text-teal-950">
                {matched
                  ? t(done ? "wordPlay.done" : "wordPlay.correct")
                  : picked
                    ? t("wordPlay.retry")
                    : t("wordPlay.choose")}
              </p>
              {matched && (
                <div className="flex flex-wrap gap-2">
                  {onListen && (
                    <button
                      type="button"
                      disabled={disabled}
                      aria-label={t("wordPlay.hear", { word: answer.word })}
                      onClick={() => onListen(answer.word)}
                      className="grid size-11 place-items-center rounded-full border border-teal-300 bg-white text-teal-900"
                    >
                      <Volume2 aria-hidden className="size-5" />
                    </button>
                  )}
                  {onInsert && !storyWordMatcher(draft)(answer.word) && (
                    <button
                      type="button"
                      data-testid="word-game-insert"
                      disabled={
                        disabled ||
                        draft.trimEnd().length + 1 + answer.word.length > 2000
                      }
                      onClick={() => onInsert(answer.word)}
                      className="inline-flex min-h-11 items-center gap-1 rounded-xl border border-teal-300 bg-white px-3 text-sm font-extrabold text-teal-900"
                    >
                      <Plus aria-hidden className="size-4" />
                      {picture("pictureDescription.insertIntoDraft")}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={disabled}
                    data-testid={done ? "word-game-replay" : "word-game-next"}
                    onClick={() => {
                      onStart();
                      if (done) start();
                      else {
                        setPicked("");
                        setIndex(index + 1);
                      }
                    }}
                    className="inline-flex min-h-11 items-center gap-1 rounded-xl bg-teal-700 px-3 text-sm font-extrabold text-white hover:bg-teal-800"
                  >
                    {done ? (
                      <RotateCcw aria-hidden className="size-4" />
                    ) : (
                      <ChevronRight aria-hidden className="size-4" />
                    )}
                    {t(done ? "wordPlay.replay" : "wordPlay.next")}
                  </button>
                </div>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}

export function StoryStarters({
  draft,
  disabled,
  onChange,
}: {
  draft: string;
  disabled: boolean;
  onChange: (text: string) => void;
}) {
  const t = useTranslations("games");
  const unfinished = endsInStoryStarter(draft);
  const before = draft
    .trimEnd()
    .replace(/[,;:]+$/u, "")
    .trimEnd();
  const separator = before ? (/[.!?…][”’"]?$/u.test(before) ? " " : ". ") : "";
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-sm font-bold text-muted">
        {t("wordPlay.story")}
      </span>
      {storyStarters.map((text) => {
        const next = before + separator + text + " ";
        return (
          <button
            key={text}
            type="button"
            dir="ltr"
            lang="vi"
            disabled={disabled || next.length > 2000 || unfinished}
            className="viread-learning-content inline-flex min-h-11 items-center gap-1 rounded-full border border-indigo-200 bg-indigo-50 px-3 text-sm font-bold text-indigo-900 hover:bg-indigo-100 disabled:opacity-50"
            onClick={() => onChange(next)}
          >
            <Plus aria-hidden className="size-3.5" />
            {text}
          </button>
        );
      })}
    </div>
  );
}
