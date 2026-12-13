import type { Request } from "@playwright/test";
import type {
  ComparisonPageReference,
  ComparisonResult,
} from "../../lib/api/comparison-service";
import { ids } from "./real-data-fixture";

// The reader saves every page at the end, while the last page is still open.
export function compareReadingPage(
  request: Request,
  pages: readonly ComparisonPageReference[],
  missingByPage: Readonly<Record<string, string[]>> = {},
): ComparisonResult | null {
  const body =
    request.postDataJSON() as Partial<ComparisonPageReference> | null;
  const page = pages.find(
    (candidate) =>
      candidate.page_id === body?.page_id &&
      candidate.page_revision_id === body.page_revision_id,
  );
  if (!page) return null;

  const missing = missingByPage[page.page_id] ?? [];
  return {
    session_id: ids.session,
    page_id: page.page_id,
    page_revision_id: page.page_revision_id,
    distance: missing.length,
    alignment: [],
    summary: {
      missing_words: missing,
      extra_words: [],
      substitutions: [],
      repeated_count: 0,
      repeated_words: [],
      hesitations: [],
      hesitation_seconds: null,
    },
  };
}
