import type { BookAssetsSummaryDTO } from "@/types/book-assets";

/** The source declaration emitted by FamilyStoryweaverService, not a title heuristic. */
export function isStoryweaverSourceDeclaration(
  source: string | null | undefined,
): boolean {
  return /^\[SELF_AUTHORED\] Trạm Sáng Tạo Sách Mỏng Gia Đình \((?:PROSE|DUET_DIALOGUE|POEM)\)$/u.test(
    source?.normalize("NFC").trim() ?? "",
  );
}

/** Only an exact active approved cover from the existing protected Studio read can replace the fallback. */
export function approvedStoryweaverCover(
  bookId: string,
  summary: BookAssetsSummaryDTO,
) {
  const cover = summary.active_cover;
  if (
    summary.book_id !== bookId ||
    summary.visibility_scope !== "PARENT_PRIVATE" ||
    summary.effective_cover_source === "METADATA_RENDER" ||
    !cover ||
    cover.book_id !== bookId ||
    cover.asset_role !== "COVER" ||
    !cover.is_active ||
    cover.moderation_status !== "APPROVED" ||
    cover.source_type === "METADATA_RENDER" ||
    (cover.source_type === "AI_GENERATED"
      ? summary.effective_cover_source !== "AI_GENERATED" ||
        !cover.text_free_verified
      : summary.effective_cover_source !== "USER_UPLOAD") ||
    cover.media_url !== "/studio/assets/" + cover.id + "/media"
  )
    return null;
  return cover;
}
