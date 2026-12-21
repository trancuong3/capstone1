/**
 * Feature #8: Clean bridge between `reading-screen.tsx`, `reading-pack-store.ts`,
 * and `offline-session-outbox.ts` for True Offline / Airplane Mode reading.
 */

import {
  enqueueOfflineSessionEvent,
  generateUuidV4,
} from "@/lib/offline/offline-session-outbox";
import {
  getOfflineBookPack,
  getOfflinePageMediaBlob,
  getOfflineSessionDescriptor,
  releaseOfflineImages,
  type LoadedOfflineBookPack,
} from "@/lib/offline/reading-pack-store";
import { hasCurrentEdition } from "@/lib/offline/reviewed-edition";
import type { BookDetailDTO } from "@/types/book";
import { reviewedWordsMatch } from "@/lib/reading/scan-verdict";
import type { ChildProfileDTO } from "@/types/child";
import type {
  ReadingCompletionSummaryUI,
  ReadingPageDTO,
  ReadingSessionPageProgressDTO,
  ReadingSessionPageProgressItemDTO,
} from "@/types/reading";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuidString(value: string | null | undefined): boolean {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

export interface OfflineReadingSessionContext {
  readonly parentAccountId: string;
  readonly childProfileId: string;
  readonly clientSessionId: string;
  readonly loadedPack: LoadedOfflineBookPack;
}

export interface OfflineReadingBootstrapResult {
  readonly context: OfflineReadingSessionContext;
  readonly book: BookDetailDTO;
  readonly child: ChildProfileDTO;
  readonly currentPage: ReadingPageDTO;
  readonly pageProgress: ReadingSessionPageProgressDTO;
  readonly completion: ReadingCompletionSummaryUI;
}

// Chỉ tìm gói đã tải trong phạm vi phụ huynh và bé đang dùng. Không có đủ hai mã thì dừng
// để tránh lấy nhầm dữ liệu trên máy dùng chung.
export async function resolveOfflineReadingSessionFallback(options: {
  readonly sessionId: string;
  readonly initialPageId?: string;
  readonly queryBookId?: string | null;
  readonly parentAccountId: string | null | undefined;
  readonly childProfileId: string | null | undefined;
  readonly knownChild?: ChildProfileDTO | null;
}): Promise<OfflineReadingBootstrapResult | null> {
  const parentId = options.parentAccountId?.trim() || "";
  const childId =
    options.childProfileId?.trim() || options.knownChild?.id?.trim() || "";
  if (
    typeof navigator === "undefined" ||
    navigator.onLine !== false ||
    !parentId ||
    !childId ||
    (options.knownChild &&
      (options.knownChild.id !== childId ||
        options.knownChild.parent_id !== parentId))
  ) {
    return null;
  }

  const descriptor = await getOfflineSessionDescriptor(
    parentId,
    childId,
    options.sessionId,
  );
  // A route, an initial page or a single cached book cannot establish access.
  if (
    !descriptor ||
    descriptor.sessionId !== options.sessionId ||
    descriptor.parentAccountId !== parentId ||
    descriptor.childProfileId !== childId ||
    descriptor.child?.id !== childId ||
    descriptor.child.parent_id !== parentId ||
    !descriptor.bookId ||
    (options.queryBookId && options.queryBookId.trim() !== descriptor.bookId)
  ) {
    return null;
  }

  const pack = await getOfflineBookPack(parentId, childId, descriptor.bookId);
  if (!pack) return null;
  const discard = () => {
    releaseOfflineImages(pack.pages);
    return null;
  };
  if (!pack.pages.length || navigator.onLine !== false) return discard();
  const start = descriptor.startPageId
    ? pack.pages.findIndex((p) => p.page_id === descriptor.startPageId)
    : 0;
  const end = descriptor.endPageId
    ? pack.pages.findIndex((p) => p.page_id === descriptor.endPageId)
    : pack.pages.length - 1;
  if (start < 0 || end < start) return discard();
  const pages = pack.pages.slice(start, end + 1);
  const revisions = descriptor.pageRevisions;
  if (
    (!options.sessionId.startsWith("offline-") && !revisions) ||
    (revisions &&
      (revisions.length !== pages.length ||
        pages.some(
          (page, index) =>
            page.page_id !== revisions[index]?.page_id ||
            page.page_revision_id !== revisions[index]?.page_revision_id,
        )))
  ) {
    return discard();
  }
  const loadedPack = { ...pack, pages };

  // Ưu tiên mã phiên trong bản lưu trên máy, sau đó tới mã phiên trực tuyến hợp lệ. Chỉ tạo
  // mã mới nếu không có mã nào dùng lại được.
  const clientSessionId =
    descriptor?.clientSessionId && isUuidString(descriptor.clientSessionId)
      ? descriptor.clientSessionId
      : isUuidString(options.sessionId)
        ? options.sessionId
        : generateUuidV4();

  const preferredPageId =
    options.initialPageId ||
    descriptor?.currentPageId ||
    descriptor?.startPageId ||
    loadedPack.pages[0].page_id;

  const currentIdx = pages.findIndex((p) => p.page_id === preferredPageId);
  if (currentIdx < 0) return discard();
  const currentPage = pages[currentIdx];
  const nowIso = new Date().toISOString();

  // Dựng trạng thái ban đầu từ các trang của gói. Vị trí mở lại không chứng minh các trang
  // trước đó đã được đọc xong.
  const progressItems: ReadingSessionPageProgressItemDTO[] =
    loadedPack.pages.map((p, idx) => ({
      page_id: p.page_id,
      page_revision_id: p.page_revision_id,
      page_number: p.page_number,
      page_order: idx,
      status: idx === currentIdx ? "IN_PROGRESS" : "PENDING",
      started_at: idx === currentIdx ? nowIso : null,
      completed_at: null,
    }));

  const pageProgress: ReadingSessionPageProgressDTO = {
    session_id: clientSessionId,
    persisted: true,
    start_page_id: loadedPack.pages[0].page_id,
    end_page_id: loadedPack.pages[loadedPack.pages.length - 1].page_id,
    current_page_id: currentPage.page_id,
    start_page_number: loadedPack.pages[0].page_number,
    end_page_number: loadedPack.pages[loadedPack.pages.length - 1].page_number,
    current_page_number: currentPage.page_number,
    current_index: currentIdx,
    total_pages: loadedPack.pages.length,
    completed_pages: 0,
    pages: progressItems,
  };

  const child = descriptor.child;

  const completion: ReadingCompletionSummaryUI = {
    duration_minutes: 0,
    pages_explored: 0,
    selected_range_pages: loadedPack.pages.length,
    practiced_words: 0,
    spoken_words: [],
    transcripts: [],
    correct_words: [],
    mispronounced_words: [],
    skipped_words: [],
    score: null,
  };

  // Xếp sự kiện bắt đầu kèm bản trang đang mở để các
  // lượt sau có thể cùng gắn vào một phiên khi đồng bộ.
  await enqueueOfflineSessionEvent({
    parentAccountId: parentId,
    childProfileId: childId,
    clientSessionId,
    bookId: loadedPack.book.id,
    pageId: currentPage.page_id,
    pageRevisionId: currentPage.page_revision_id,
    eventKind: "SESSION_START",
  }).catch(() => undefined);

  if (
    navigator.onLine !== false ||
    !hasCurrentEdition(parentId, descriptor.bookId, pack.edition)
  )
    return discard();
  releaseOfflineImages(pack.pages.slice(0, start));
  releaseOfflineImages(pack.pages.slice(end + 1));
  return {
    context: {
      parentAccountId: parentId,
      childProfileId: childId,
      clientSessionId,
      loadedPack,
    },
    book: loadedPack.book,
    child,
    currentPage,
    pageProgress,
    completion,
  };
}

// Cập nhật vị trí ngay trên thiết bị. Giống luồng trực tuyến, chỉ tự hoàn tất trang cũ khi
// bé đi tới đúng trang kế tiếp.
export function buildOfflineNavigatedProgress(
  currentProgress: ReadingSessionPageProgressDTO,
  loadedPack: LoadedOfflineBookPack,
  targetPageId: string,
): {
  readonly nextPage: ReadingPageDTO;
  readonly nextProgress: ReadingSessionPageProgressDTO;
} | null {
  const targetIdx = loadedPack.pages.findIndex(
    (p) => p.page_id === targetPageId,
  );
  if (targetIdx < 0) return null;
  const nextPage = loadedPack.pages[targetIdx];
  const nowIso = new Date().toISOString();
  const prevIdx = currentProgress.current_index;

  const updatedPages: ReadingSessionPageProgressItemDTO[] =
    currentProgress.pages.map((item, idx) => {
      if (idx === prevIdx && targetIdx === prevIdx + 1) {
        return {
          ...item,
          status: "COMPLETED",
          completed_at: item.completed_at ?? nowIso,
        };
      }
      if (idx === targetIdx && item.status === "PENDING") {
        return {
          ...item,
          status: "IN_PROGRESS",
          started_at: item.started_at ?? nowIso,
        };
      }
      return item;
    });

  const completedPages = updatedPages.filter(
    (item) => item.status === "COMPLETED",
  ).length;

  return {
    nextPage,
    nextProgress: {
      ...currentProgress,
      current_page_id: nextPage.page_id,
      current_page_number: nextPage.page_number,
      current_index: targetIdx,
      completed_pages: completedPages,
      pages: updatedPages,
    },
  };
}

export function buildOfflineCompletedCurrentPageProgress(
  currentProgress: ReadingSessionPageProgressDTO,
  pageId: string,
): ReadingSessionPageProgressDTO {
  const nowIso = new Date().toISOString();
  const updatedPages: ReadingSessionPageProgressItemDTO[] =
    currentProgress.pages.map((item) =>
      item.page_id === pageId
        ? {
            ...item,
            status: "COMPLETED",
            completed_at: item.completed_at ?? nowIso,
          }
        : item,
    );
  return {
    ...currentProgress,
    completed_pages: updatedPages.filter((p) => p.status === "COMPLETED")
      .length,
    pages: updatedPages,
  };
}

export async function playOfflineCachedPageAudio(options: {
  readonly parentAccountId: string;
  readonly childProfileId: string;
  readonly bookId: string;
  readonly page: ReadingPageDTO;
  readonly onPlay?: () => void;
  readonly onWordChange?: (index: number) => void;
  readonly onEnded?: () => void;
}): Promise<boolean> {
  if (
    !options.page.page_revision_id ||
    !reviewedWordsMatch(options.page.text, options.page.words)
  )
    return false;
  const blob = await getOfflinePageMediaBlob(
    options.parentAccountId,
    options.childProfileId,
    options.bookId,
    options.page.page_id,
    "tts",
    options.page.page_revision_id,
  );
  if (
    !blob ||
    typeof Audio !== "function" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return false;
  }

  const objectUrl = URL.createObjectURL(blob);
  const timings = options.page.tts_word_timings ?? null;
  const wordCount = options.page.words.length;

  return new Promise<boolean>((resolve) => {
    const audio = new Audio(objectUrl);
    let lastWordIdx = -1;
    let settled = false;

    const cleanup = () => {
      audio.ontimeupdate = null;
      audio.onended = null;
      audio.onerror = null;
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // Ignore revoke errors
      }
    };

    audio.ontimeupdate = () => {
      if (!options.onWordChange || wordCount === 0) return;
      const t = audio.currentTime;
      let idx = -1;
      if (timings && timings.length === wordCount) {
        for (let i = 0; i < timings.length; i += 1) {
          if (t >= timings[i].start && t <= timings[i].end + 0.08) {
            idx = i;
            break;
          }
        }
      } else if (Number.isFinite(audio.duration) && audio.duration > 0) {
        const ratio = Math.max(0, Math.min(0.9999, t / audio.duration));
        idx = Math.min(wordCount - 1, Math.floor(ratio * wordCount));
      }
      if (idx >= 0 && idx !== lastWordIdx) {
        lastWordIdx = idx;
        options.onWordChange(idx);
      }
    };

    audio.onended = () => {
      if (settled) return;
      settled = true;
      cleanup();
      options.onEnded?.();
      resolve(true);
    };

    audio.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(false);
    };

    options.onPlay?.();
    void audio.play().catch(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(false);
    });
  });
}
