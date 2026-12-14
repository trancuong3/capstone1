"use client";

import { useTranslations } from "@/hooks/use-i18n";
import type { ReadingPageDTO } from "@/types/reading";
import type { RealtimeAlignmentSnapshot } from "@/lib/reading/realtime-alignment";

interface WordHighlightOverlayProps {
  currentWordId: string | null;
  page: ReadingPageDTO;
  correctWordIds?: Set<string>;
  selfCorrectedWordIds?: ReadonlySet<string>;
  mispronouncedWordIds?: Set<string>;
  skippedWordIds?: Set<string>;
  repeatedWordIds?: Set<string>;
  hesitationWordIds?: Set<string>;
  previewSnapshot?: RealtimeAlignmentSnapshot | null;
}

function getWordStatus(
  wordId: string,
  currentWordId: string | null,
  correctWordIds?: Set<string>,
  mispronouncedWordIds?: Set<string>,
  skippedWordIds?: Set<string>,
  repeatedWordIds?: Set<string>,
  hesitationWordIds?: Set<string>,
  previewSnapshot?: RealtimeAlignmentSnapshot | null,
  selfCorrectedWordIds?: ReadonlySet<string>,
): string {
  const previewStatus = previewSnapshot?.statusByWordId.get(wordId);

  // Ưu tiên từ đã đúng hoặc tự sửa trước các dấu lỗi và vị trí đang đọc. Màu xem trước có thể
  // đổi, điểm lần đầu được chốt riêng.
  if (
    selfCorrectedWordIds?.has(wordId) ||
    correctWordIds?.has(wordId) ||
    previewStatus?.status === "MATCH" ||
    previewSnapshot?.previewMatchedWordIds.has(wordId)
  ) {
    return "correct";
  }

  if (skippedWordIds?.has(wordId) || previewStatus?.status === "DELETE") {
    return "missing";
  }

  if (
    mispronouncedWordIds?.has(wordId) ||
    previewStatus?.status === "SUBSTITUTE"
  ) {
    return "wrong";
  }

  if (
    repeatedWordIds?.has(wordId) ||
    previewSnapshot?.repeatedWordIds.has(wordId)
  ) {
    return "repeated";
  }

  if (
    hesitationWordIds?.has(wordId) ||
    previewSnapshot?.hesitationWordIds.has(wordId)
  ) {
    return "hesitation";
  }

  if (wordId === currentWordId) {
    return "current";
  }

  return "";
}

function getWordColor(status: string): string {
  switch (status) {
    case "current":
      return "border-yellow-500 bg-yellow-300 scale-105 font-semibold text-primary shadow-sm ring-2 ring-primary";

    case "correct":
      return "border-green-500 bg-green-100";

    case "missing":
      return "border-red-500 bg-red-100";

    case "wrong":
      return "border-orange-500 bg-orange-100";

    case "hesitation":
      return "border-blue-500 bg-blue-100";

    case "repeated":
      return "border-purple-500 bg-purple-100";

    default:
      return "";
  }
}

export function WordHighlightOverlay({
  currentWordId,
  page,
  correctWordIds,
  selfCorrectedWordIds,
  mispronouncedWordIds,
  skippedWordIds,
  repeatedWordIds,
  hesitationWordIds,
  previewSnapshot,
}: WordHighlightOverlayProps) {
  const t = useTranslations("reading");
  const word = page.words.find((item) => item.word_id === currentWordId);

  return (
    <span className="viread-learning-content contents" dir="ltr" lang="vi">
      {page.words.map((item) => {
        const status = getWordStatus(
          item.word_id,
          currentWordId,
          correctWordIds,
          mispronouncedWordIds,
          skippedWordIds,
          repeatedWordIds,
          hesitationWordIds,
          previewSnapshot,
          selfCorrectedWordIds,
        );

        return (
          <span
            key={item.word_id}
            className="sr-only"
            data-bbox={item.bbox.join(",")}
            data-page-revision-id={page.page_revision_id}
            data-overlay-word-id={item.word_id}
            data-comparison-status={status}
            data-comparison-class={getWordColor(status)}
          >
            {item.text}
          </span>
        );
      })}

      {word && (
        <span
          className="sr-only"
          data-bbox={word.bbox.join(",")}
          data-page-revision-id={page.page_revision_id}
          data-overlay-word-id={word.word_id}
          data-current-word="true"
        >
          {t("pageViewer.overlayAria")}
        </span>
      )}
    </span>
  );
}
