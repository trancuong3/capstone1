import { describe, expect, it } from "vitest";
import {
  reviewedAllText,
  reviewedConfiguredScope,
} from "@/lib/books/private-page-review";
import type { ToolCheckScopeDTO } from "@/types/parent-private-book";

const full: ToolCheckScopeDTO = {
  modality: "TEXT_AND_FULL_PAGE_IMAGE",
  covers_all_chunks: true,
  chunks_checked: 2,
  total_chunks: 2,
  image_visual_safety_checked: true,
  image_review_required: true,
  requires_admin_visual_review: false,
  copyright_scanner_status: "NOT_CONFIGURED",
  local_ai_enforced: true,
};
const textOnly: ToolCheckScopeDTO = {
  ...full,
  modality: "TEXT_ONLY",
  image_visual_safety_checked: false,
  image_review_required: false,
};

describe("private page review scope by configured mode", () => {
  it("retains complete full image evidence and recognizes explicit text-only evidence without a visual claim", () => {
    expect(reviewedConfiguredScope(full)).toBe(true);
    expect(
      reviewedConfiguredScope({ ...full, image_review_required: false }),
    ).toBe(true);
    expect(reviewedAllText(textOnly)).toBe(true);
    expect(reviewedConfiguredScope(textOnly)).toBe(true);
  });

  it("rejects unknown or strict mode, contradictory image evidence, missing chunks, and unresolved visual holds", () => {
    for (const image_review_required of [true, undefined]) {
      expect(
        reviewedConfiguredScope({ ...textOnly, image_review_required }),
      ).toBe(false);
    }
    expect(
      reviewedConfiguredScope({
        ...textOnly,
        image_visual_safety_checked: true,
      }),
    ).toBe(false);
    expect(
      reviewedConfiguredScope({
        ...textOnly,
        requires_admin_visual_review: true,
      }),
    ).toBe(false);
    expect(reviewedAllText({ ...textOnly, chunks_checked: 1 })).toBe(false);
    expect(reviewedAllText({ ...textOnly, covers_all_chunks: false })).toBe(
      false,
    );
  });
});
