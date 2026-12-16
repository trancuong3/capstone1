import type { WordLayoutEntry } from "@/lib/reading/ocr-text-reflow";
import type { ReadingDisplayMode } from "@/types/book-assets";

// Presentation only. FOCUS is never submitted as a book asset or a new assessment.
export type ReadingViewMode = ReadingDisplayMode | "FOCUS";

const SENTENCE_END = /[.!?…]["”’')\]]*$/u;
const CLAUSE_END = /[,;:–—]["”’')\]]*$/u;
const MAX_WORDS = 12;

export interface ReadingFocus {
  readonly groups: readonly (readonly WordLayoutEntry[])[];
  readonly groupByWord: ReadonlyMap<string, number>;
}

/** Keep the engine's original word references and indices, including punctuation.
 * Respect line breaks already established by the poetry/dialogue reflow. For a
 * long run, prefer a clause boundary, then balanced windows over a lone tail.
 */
export function groupReadingFocus(
  entries: readonly WordLayoutEntry[],
): ReadingFocus {
  const groups: WordLayoutEntry[][] = [];
  const groupByWord = new Map<string, number>();
  let start = 0;
  function add(end: number) {
    const group = entries.slice(start, end);
    for (const { word } of group) groupByWord.set(word.word_id, groups.length);
    groups.push(group);
    start = end;
  }
  function finish(end: number) {
    while (end - start > MAX_WORDS) {
      const length = end - start;
      const window = Math.ceil(length / Math.ceil(length / MAX_WORDS));
      let cut = start + window;
      let nearest = Infinity;
      for (let i = start + 2; i <= Math.min(end - 2, start + MAX_WORDS); i++) {
        if (!CLAUSE_END.test(entries[i - 1].word.text.trim())) continue;
        const distance = Math.abs(i - start - window);
        if (distance < nearest) {
          nearest = distance;
          cut = i;
        }
      }
      add(cut);
    }
    if (start < end) add(end);
  }
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].breakCount > 0) finish(i);
    if (SENTENCE_END.test(entries[i].word.text.trim())) finish(i + 1);
  }
  finish(entries.length);
  return { groups, groupByWord };
}

/** SpeechSynthesisEvent.charIndex indexes the same UTF-16 string we speak.
 * Keep the original page word ids, including repeated words and punctuation. */
export function spokenPhrase(entries: readonly WordLayoutEntry[]) {
  let text = "";
  const spans: { start: number; end: number; id: string }[] = [];
  for (const { word } of entries) {
    if (text) text += " ";
    const start = text.length;
    text += word.text.trim();
    spans.push({ start, end: text.length, id: word.word_id });
  }
  return {
    text,
    at(offset: number | null) {
      if (offset === null) return undefined;
      return spans.find(({ start, end }) => start <= offset && offset < end)
        ?.id;
    },
  };
}
