import type { WordArtworkDTO, WordIllustrationDTO } from "@/types/memory-game";

// A fixed, child-independent trial. Never used as a record of misreads or
// sent for illustration generation. All pictures use the bundled glyph atlas.
const sample = (
  word: string,
  subject: string,
  effect: WordIllustrationDTO["effect"],
  count = 1,
  companion: string | null = null,
): WordArtworkDTO & { word: string } => ({
  word,
  sprite_key: `art_${subject.codePointAt(0)!.toString(16)}`,
  count,
  color_hex: "#1F8A4C",
  color_stroke_hex: "#11522C",
  color_light_hex: "#73DC9D",
  illustration: { subject, effect, companion },
});

export const SAMPLE_PRACTICE_PICTURES = [
  sample("thỏ ăn cà rốt", "🐇", "eat", 1, "🥕"),
  sample("hai con voi", "🐘", "still", 2),
  sample("chim hót", "🐦", "sing"),
  sample("cá heo bơi", "🐬", "swim"),
  sample("bướm bay", "🦋", "fly"),
] as const;

export const SAMPLE_PRACTICE_WORDS = SAMPLE_PRACTICE_PICTURES.map(
  ({ word }) => word,
);
