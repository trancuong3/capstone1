import type {
  FlaggedLyricLine,
  SimpleImportResult,
} from "@/lib/api/karaoke-simple-import-service";

const REVIEW_KEY = "viread.karaoke.review.v1";

/**
 * One tab may recover its last set of listening hints. Only random identifiers
 * are kept. The authorized draft owns all displayed content and permissions.
 */
export function withLocalReviewHints(
  result: SimpleImportResult,
  reason: string,
  suggestions?: readonly string[],
): FlaggedLyricLine[] {
  const { song, flagged_lines: flags } = result;
  const draft = song.draft;
  if (
    !draft ||
    draft.state !== "DRAFT" ||
    result.published ||
    draft.id !== result.version_id ||
    song.song_id !== result.song_id ||
    song.revision !== result.revision
  )
    return flags;
  const eligible = draft.lyrics.lines.filter(
    (line) => line.timing_basis === "estimated",
  );
  if (!eligible.length) return flags;

  const key = [song.song_id, draft.id, song.revision].join("/");
  const ids = new Set(suggestions);
  try {
    if (suggestions) {
      const lines = eligible
        .filter((line) => ids.has(line.id))
        .map((line) => line.id);
      sessionStorage.setItem(REVIEW_KEY, JSON.stringify({ key, lines }));
    } else {
      const cached = JSON.parse(sessionStorage.getItem(REVIEW_KEY) ?? "null");
      if (
        cached?.key === key &&
        Array.isArray(cached.lines) &&
        cached.lines.length <= 300
      )
        for (const id of cached.lines) if (typeof id === "string") ids.add(id);
    }
  } catch {
    // A blocked or malformed cache must not block listening or discard live hints.
  }
  if (!ids.size) return flags;
  for (const flag of flags) ids.delete(flag.line_id);
  const extra: FlaggedLyricLine[] = [];
  draft.lyrics.lines.forEach((line, index) => {
    if (line.timing_basis !== "estimated" || !ids.has(line.id)) return;
    extra.push({
      line_id: line.id,
      line_index: index,
      text: line.text,
      flag: "NEEDS_REVIEW",
      reason,
    });
  });
  return [...flags, ...extra];
}
