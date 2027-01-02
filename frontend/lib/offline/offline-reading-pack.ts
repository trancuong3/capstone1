import { z } from "zod";

import { requestApi } from "@/lib/api/api-client";
import { readingPageDtoSchema } from "@/lib/api/reading-service";
import {
  OfflinePackReviewError,
  OfflinePackStorageError,
} from "@/lib/offline/offline-pack-errors";
import {
  invalidatesOfflineCopy,
  matchesReviewedBook,
  matchesReviewedText,
} from "@/lib/offline/review-proof";
import {
  OFFLINE_REVIEW_VERSION,
  OFFLINE_TEXT_REVIEW_VERSION,
  validOfflineReview,
  currentEdition,
  hasCurrentEdition,
  matchesEditionContents,
  recordReviewedEdition,
  ReviewedEditionStorageError,
  subscribeToEditionChanges,
  withholdEdition,
} from "@/lib/offline/reviewed-edition";
import { reviewedWordsMatch } from "@/lib/reading/scan-verdict";
import {
  clearAndroidOfflinePacks,
  syncAndroidOfflinePackMeta,
} from "@/lib/reading/native-offline-bridge";

const DB_NAME = "viread-offline-packs-v1";
const DB_VERSION = 1;
const STORE_PACKS = "packs";
const STORE_OUTBOX = "outbox";
const OFFLINE_CHANGE_EVENT = "viread:offline-packs-changed";

export const offlinePackBookSchema = z.object({
  book_id: z.string(),
  title: z.string(),
  author: z.string().nullable().optional(),
  min_grade: z.number().int().min(1).max(5),
  max_grade: z.number().int().min(1).max(5),
  // A missing scope cannot establish that this book belongs to the catalog.
  visibility_scope: z.enum(["CATALOG", "PARENT_PRIVATE"]),
  page_count: z.number().int().min(1),
});

export const offlineReadingPackResponseSchema = z
  .object({
    pack_version: z.union([
      z.literal(OFFLINE_REVIEW_VERSION),
      z.literal(OFFLINE_TEXT_REVIEW_VERSION),
    ]),
    review_scope: z.literal("TEXT_ONLY").nullish(),
    parent_account_id: z.string().nullish(),
    context_sha256: z.string().nullish(),
    reviewed_text_sha256: z.record(z.string(), z.string()).nullish(),
    reviewed_image_sha256: z.record(z.string(), z.string()).nullish(),
    generated_at: z.string(),
    book: offlinePackBookSchema,
    pages: z.array(readingPageDtoSchema).min(1),
  })
  .refine(
    (pack) => validOfflineReview(pack.pack_version, pack.review_scope),
    "Invalid offline review scope",
  );

export const offlineReadingSyncResponseSchema = z.object({
  session_id: z.string(),
  idempotent_replay: z.boolean().default(false),
  synced_pages_count: z.number().int().nonnegative(),
  synced_reports_count: z.number().int().nonnegative().default(0),
  synced_events_count: z.number().int().nonnegative(),
  skipped_page_ids: z.array(z.string()).default([]),
});

export type OfflineReadingPackDTO = z.infer<
  typeof offlineReadingPackResponseSchema
>;

export interface StoredOfflineReadingPack {
  readonly key: string;
  readonly edition?: string;
  readonly userId: string;
  readonly bookId: string;
  readonly savedAt: string;
  readonly cachedAudioByPageId: Readonly<Record<string, string>>;
  readonly pack: OfflineReadingPackDTO;
}

export interface OfflineSyncPageEntry {
  readonly page_id: string;
  readonly page_revision_id: string;
  readonly completed: boolean;
  readonly transcript?: string | null;
  readonly started_at?: string | null;
  readonly completed_at?: string | null;
}

export interface OfflineSyncEventEntry {
  readonly page_id: string;
  readonly page_revision_id: string;
  readonly word_id?: string | null;
  readonly type:
    | "OMISSION"
    | "REPETITION"
    | "LONG_PAUSE"
    | "MISPRONUNCIATION"
    | "SUBSTITUTION"
    | "SELF_CORRECTION"
    | "READ_EXAMPLE"
    | "WORD_RETRY";
  readonly status:
    | "DETECTED"
    | "IGNORED_BY_GATE"
    | "FEEDBACK_GIVEN"
    | "CANDIDATE"
    | "CONFIRMED"
    | "FAILED"
    | "UNCERTAIN"
    | "DISMISSED";
  readonly start_ms: number;
  readonly end_ms?: number | null;
  readonly confidence?: number | null;
  readonly metadata?: Record<string, unknown>;
}

export interface OfflineOutboxRecord {
  readonly client_sync_id: string;
  readonly userId: string;
  readonly child_id: string;
  readonly book_id: string;
  readonly started_at: string;
  readonly ended_at: string;
  readonly pages: readonly OfflineSyncPageEntry[];
  readonly events: readonly OfflineSyncEventEntry[];
  readonly created_at: string;
}

// Deterministic fallback map for environments without IndexedDB (e.g. JSDOM tests)
const memoryPacks = new Map<string, StoredOfflineReadingPack>();
const memoryOutbox = new Map<string, OfflineOutboxRecord>();
const pendingCopies = new Map<string, symbol>();
const blockedCopies = new Set<string>();

function emitOfflineChange(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(OFFLINE_CHANGE_EVENT));
  }
}

export function subscribeOfflinePackChanges(listener: () => void): () => void {
  if (typeof window === "undefined") {
    return () => undefined;
  }
  window.addEventListener(OFFLINE_CHANGE_EVENT, listener);
  const unsubscribe = subscribeToEditionChanges(listener);
  return () => {
    unsubscribe();
    window.removeEventListener(OFFLINE_CHANGE_EVENT, listener);
  };
}

function makePackKey(userId: string, bookId: string): string {
  return `${userId.trim()}:${bookId.trim()}`;
}

function createSyncId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `offline-${crypto.randomUUID()}`;
  }
  return `offline-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function openOfflineDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_PACKS)) {
          db.createObjectStore(STORE_PACKS, { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
          db.createObjectStore(STORE_OUTBOX, { keyPath: "client_sync_id" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function putPackRecord(
  record: StoredOfflineReadingPack,
  ticket: symbol,
  requireDurableStorage = false,
): Promise<void> {
  const db = await openOfflineDb();
  const isCurrent = () =>
    pendingCopies.get(record.key) === ticket &&
    hasCurrentEdition(record.userId, record.bookId, record.edition);
  if (!isCurrent()) {
    db?.close();
    throw new Error("This download is no longer current.");
  }
  if (!db && requireDurableStorage) throw new OfflinePackStorageError();

  if (db) {
    const persisted = await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (success: boolean) => {
        if (settled) return;
        settled = true;
        db.close();
        resolve(success);
      };
      let tx: IDBTransaction | undefined;
      try {
        tx = db.transaction(STORE_PACKS, "readwrite");
        tx.objectStore(STORE_PACKS).put(record);
        tx.oncomplete = () => finish(true);
        tx.onabort = tx.onerror = () => finish(false);
      } catch {
        try {
          tx?.abort();
        } catch {
          /* Already closed. */
        }
        finish(false);
      }
    });
    if (!persisted && requireDurableStorage)
      throw new OfflinePackStorageError();
  }
  // Publish only after the durable transaction has completed, and never
  // revive a local copy withdrawn during the write.
  if (!isCurrent()) throw new Error("This download is no longer current.");
  memoryPacks.set(record.key, record);
  blockedCopies.delete(record.key);
}

function editionPages(pack: OfflineReadingPackDTO) {
  return pack.pages.map(({ page_id, page_number, page_revision_id }) => ({
    page_id,
    page_number,
    page_revision_id,
    text_sha256: pack.reviewed_text_sha256?.[page_revision_id],
    image_sha256: pack.reviewed_image_sha256?.[page_revision_id],
  }));
}

// Older copies could be saved before the page image was inspected. Keep the
// progress outbox, but never list or open those books as reviewed copies.
async function completeOfflineBook(
  pack: OfflineReadingPackDTO,
  userId: string,
) {
  const proof = pack?.reviewed_text_sha256;
  const images = pack?.reviewed_image_sha256;
  const complete =
    validOfflineReview(pack?.pack_version, pack?.review_scope) &&
    pack.parent_account_id === userId &&
    !!proof &&
    !!images &&
    Array.isArray(pack.pages) &&
    pack.pages.length <= 120 &&
    pack.pages.length === Object.keys(proof).length &&
    pack.pages.length === Object.keys(images).length &&
    pack.pages.length > 0 &&
    pack.pages.length === pack.book?.page_count &&
    new Set(pack.pages.map((page) => page?.page_id)).size ===
      pack.pages.length &&
    new Set(pack.pages.map((page) => page?.page_revision_id)).size ===
      pack.pages.length &&
    new Set(pack.pages.map((page) => page?.page_number)).size ===
      pack.pages.length &&
    pack.pages.every(
      (page) =>
        !!page?.page_id &&
        !!page.page_revision_id &&
        /^[0-9a-f]{64}$/.test(images[page.page_revision_id] ?? "") &&
        Number.isInteger(page.page_number) &&
        page.page_number > 0 &&
        reviewedWordsMatch(page.text, page.words),
    );
  if (!complete || !proof) return false;
  return (
    await Promise.all([
      matchesReviewedBook(
        pack.book.title,
        pack.book.author,
        pack.context_sha256,
      ),
      ...pack.pages.map((page) =>
        matchesReviewedText(page.text, proof[page.page_revision_id]),
      ),
    ])
  ).every(Boolean);
}

async function reviewedCopy(
  record: StoredOfflineReadingPack | null | undefined,
  userId: string,
  bookId?: string,
  fresh = false,
): Promise<StoredOfflineReadingPack | null> {
  if (
    !record ||
    record.userId !== userId ||
    typeof record.bookId !== "string" ||
    record.key !== makePackKey(userId, record.bookId) ||
    (bookId !== undefined && record.bookId !== bookId) ||
    (!fresh &&
      (blockedCopies.has(record.key) ||
        !hasCurrentEdition(userId, record.bookId, record.edition)))
  )
    return null;
  const parsed = offlineReadingPackResponseSchema.safeParse(record.pack);
  if (
    !parsed.success ||
    parsed.data.book.book_id !== record.bookId ||
    !(await completeOfflineBook(parsed.data, userId)) ||
    (!fresh &&
      !(await matchesEditionContents(
        record.edition,
        parsed.data.context_sha256,
        parsed.data.book.visibility_scope,
        editionPages(parsed.data),
        parsed.data.pack_version,
        parsed.data.review_scope,
      ))) ||
    (!fresh &&
      (blockedCopies.has(record.key) ||
        !hasCurrentEdition(userId, record.bookId, record.edition)))
  )
    return null;
  // Quiet mode speaks the approved text on-device. Discard all signed links
  // and precomputed recordings, including any stored by an older app version.
  return {
    ...record,
    cachedAudioByPageId: {},
    pack: {
      ...parsed.data,
      pages: parsed.data.pages.map((page) => ({
        page_id: page.page_id,
        page_revision_id: page.page_revision_id,
        page_number: page.page_number,
        text: page.text,
        words: page.words,
        width: page.width,
        height: page.height,
        confidence: null,
        paragraph_start_line_indices: page.paragraph_start_line_indices,
        indented_line_indices: page.indented_line_indices,
      })),
    },
  };
}
export async function getStoredOfflineReadingPack(
  userId: string,
  bookId: string,
  options?: { readonly requireDurableStorage?: boolean },
): Promise<StoredOfflineReadingPack | null> {
  const cleanUser = userId.trim();
  const cleanBook = bookId.trim();
  if (!cleanUser || !cleanBook) return null;
  const key = makePackKey(cleanUser, cleanBook);

  if (blockedCopies.has(key)) return null;
  const version = pendingCopies.get(key);
  const db = await openOfflineDb();
  if (db) {
    const found = await new Promise<StoredOfflineReadingPack | null>(
      (resolve) => {
        try {
          const tx = db.transaction(STORE_PACKS, "readonly");
          const req = tx.objectStore(STORE_PACKS).get(key);
          req.onsuccess = () => {
            db.close();
            const val = req.result as StoredOfflineReadingPack | undefined;
            resolve(reviewedCopy(val, cleanUser, cleanBook));
          };
          req.onerror = () => {
            db.close();
            resolve(null);
          };
        } catch {
          db.close();
          resolve(null);
        }
      },
    );
    if (version !== pendingCopies.get(key) || blockedCopies.has(key))
      return null;
    if (found) memoryPacks.set(key, structuredClone(found));
    else memoryPacks.delete(key);
    return found;
  }

  if (options?.requireDurableStorage) return null;
  return reviewedCopy(memoryPacks.get(key), cleanUser, cleanBook);
}
export async function listStoredOfflinePacksForUser(
  userId: string,
): Promise<StoredOfflineReadingPack[]> {
  const cleanUser = userId.trim();
  if (!cleanUser) return [];

  const validCopies = async (rows: StoredOfflineReadingPack[]) =>
    (await Promise.all(rows.map((row) => reviewedCopy(row, cleanUser)))).filter(
      (row): row is StoredOfflineReadingPack => row !== null,
    );
  const db = await openOfflineDb();
  if (db) {
    const all = await new Promise<StoredOfflineReadingPack[]>((resolve) => {
      try {
        const tx = db.transaction(STORE_PACKS, "readonly");
        const req = tx.objectStore(STORE_PACKS).getAll();
        req.onsuccess = () => {
          db.close();
          const rows = Array.isArray(req.result)
            ? (req.result as StoredOfflineReadingPack[])
            : [];
          resolve(rows);
        };
        req.onerror = () => {
          db.close();
          resolve([]);
        };
      } catch {
        db.close();
        resolve([]);
      }
    });
    return validCopies(all);
  }
  return validCopies(Array.from(memoryPacks.values()));
}
async function syncNativeMetaForUser(userId: string): Promise<void> {
  const packs = await listStoredOfflinePacksForUser(userId);
  await syncAndroidOfflinePackMeta(
    userId,
    packs.map((p) => ({
      bookId: p.bookId,
      title: p.pack.book.title,
      pageCount: p.pack.pages.length,
      savedAt: p.savedAt,
    })),
  );
}

export async function fetchAndSaveOfflineReadingPack(
  userId: string,
  bookId: string,
  options?: {
    readonly signal?: AbortSignal;
    readonly onProgress?: (percent: number) => void;
    readonly requireDurableStorage?: boolean;
  },
): Promise<StoredOfflineReadingPack> {
  const cleanUser = userId.trim();
  const cleanBook = bookId.trim();
  if (!cleanUser || !cleanBook) {
    throw new Error("Missing userId or bookId for offline reading pack.");
  }

  const key = makePackKey(cleanUser, cleanBook);
  const ticket = Symbol();
  pendingCopies.set(key, ticket);
  const previous = currentEdition(cleanUser, cleanBook);
  const stillActive = () =>
    pendingCopies.get(key) === ticket && !options?.signal?.aborted;
  async function deny() {
    if (pendingCopies.get(key) === ticket) {
      withholdEdition(cleanUser, cleanBook);
      await removeStoredOfflineReadingPack(cleanUser, cleanBook);
    }
  }
  options?.onProgress?.(12);
  let pack: OfflineReadingPackDTO;
  try {
    pack = await requestApi(
      `/reading/books/${encodeURIComponent(cleanBook)}/offline-pack?include_media=false`,
      offlineReadingPackResponseSchema,
      options?.signal,
      { method: "GET", bypassCache: true },
    );
  } catch (error) {
    if (invalidatesOfflineCopy(error)) await deny();
    throw error;
  }
  options?.onProgress?.(75);
  const stored = await reviewedCopy(
    {
      key,
      userId: cleanUser,
      bookId: cleanBook,
      savedAt: new Date().toISOString(),
      cachedAudioByPageId: {},
      pack,
    },
    cleanUser,
    cleanBook,
    true,
  );
  if (!stored) {
    await deny();
    throw new OfflinePackReviewError();
  }
  options?.signal?.throwIfAborted();
  let edition: string;
  try {
    edition = await recordReviewedEdition(
      cleanUser,
      cleanBook,
      previous,
      stored.pack.context_sha256,
      stored.pack.book.visibility_scope,
      editionPages(stored.pack),
      stillActive,
      stored.pack.pack_version,
      stored.pack.review_scope,
    );
  } catch (error) {
    if (error instanceof ReviewedEditionStorageError)
      throw new OfflinePackStorageError();
    throw error;
  }
  const checked = { ...stored, edition };
  await putPackRecord(checked, ticket, options?.requireDurableStorage);
  await syncNativeMetaForUser(cleanUser);
  if (!stillActive() || !hasCurrentEdition(cleanUser, cleanBook, edition))
    throw new Error("This download is no longer current.");
  options?.onProgress?.(100);
  emitOfflineChange();
  return structuredClone(checked);
}
export async function removeStoredOfflineReadingPack(
  userId: string,
  bookId: string,
): Promise<void> {
  const cleanUser = userId.trim();
  const cleanBook = bookId.trim();
  if (!cleanUser || !cleanBook) return;
  const key = makePackKey(cleanUser, cleanBook);
  pendingCopies.delete(key);
  blockedCopies.add(key);
  memoryPacks.delete(key);

  const db = await openOfflineDb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_PACKS, "readwrite");
        tx.objectStore(STORE_PACKS).delete(key);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          resolve();
        };
      } catch {
        db.close();
        resolve();
      }
    });
  }
  await syncNativeMetaForUser(cleanUser);
  emitOfflineChange();
}

// Luồng này lưu cả phiên với một mã đồng bộ cố định. Các trang, sự kiện và thời điểm gốc
// được gửi lại cùng nhau.
export async function enqueueOfflineReadingSession(
  userId: string,
  input: {
    readonly clientSyncId?: string;
    readonly requireDurableStorage?: boolean;
    readonly childId: string;
    readonly bookId: string;
    readonly startedAt: string;
    readonly endedAt: string;
    readonly pages: readonly OfflineSyncPageEntry[];
    readonly events?: readonly OfflineSyncEventEntry[];
  },
): Promise<OfflineOutboxRecord> {
  const cleanUser = userId.trim();
  const record: OfflineOutboxRecord = {
    client_sync_id: input.clientSyncId?.trim() || createSyncId(),
    userId: cleanUser,
    child_id: input.childId,
    book_id: input.bookId,
    started_at: input.startedAt,
    ended_at: input.endedAt,
    pages: input.pages,
    events: input.events ?? [],
    created_at: new Date().toISOString(),
  };
  const db = await openOfflineDb();
  // Nếu màn đọc yêu cầu lưu bền vững, báo lỗi khi thiếu IndexedDB vì phần dữ liệu trong bộ
  // nhớ sẽ mất khi đóng trang.
  if (!db && input.requireDurableStorage) {
    throw new Error("Offline session storage unavailable");
  }
  if (db) {
    await new Promise<void>((resolve, reject) => {
      try {
        const tx = db.transaction(STORE_OUTBOX, "readwrite");
        tx.objectStore(STORE_OUTBOX).put(record);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onabort = tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error("Offline session storage failed"));
        };
      } catch (error) {
        db.close();
        reject(error);
      }
    });
  }
  memoryOutbox.set(record.client_sync_id, record);
  emitOfflineChange();
  return record;
}

export async function listPendingOfflineSessions(
  userId: string,
): Promise<OfflineOutboxRecord[]> {
  const cleanUser = userId.trim();
  if (!cleanUser) return [];

  const db = await openOfflineDb();
  if (db) {
    const rows = await new Promise<OfflineOutboxRecord[]>((resolve) => {
      try {
        const tx = db.transaction(STORE_OUTBOX, "readonly");
        const req = tx.objectStore(STORE_OUTBOX).getAll();
        req.onsuccess = () => {
          db.close();
          const all = Array.isArray(req.result)
            ? (req.result as OfflineOutboxRecord[])
            : [];
          resolve(all.filter((r) => r && r.userId === cleanUser));
        };
        req.onerror = () => {
          db.close();
          resolve([]);
        };
      } catch {
        db.close();
        resolve([]);
      }
    });
    if (rows.length > 0) return rows;
  }

  return Array.from(memoryOutbox.values()).filter(
    (item) => item.userId === cleanUser,
  );
}

async function deleteOutboxItem(clientSyncId: string): Promise<void> {
  memoryOutbox.delete(clientSyncId);
  const db = await openOfflineDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_OUTBOX, "readwrite");
      tx.objectStore(STORE_OUTBOX).delete(clientSyncId);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

// Gửi lần lượt các phiên của tài khoản, giữ nguyên client_sync_id khi thử lại và chỉ gỡ
// phiên sau khi máy chủ trả kết quả hợp lệ.
export async function syncPendingOfflineSessions(
  userId: string,
): Promise<{ syncedCount: number; failedCount: number }> {
  const pending = await listPendingOfflineSessions(userId);
  if (pending.length === 0) {
    return { syncedCount: 0, failedCount: 0 };
  }

  let syncedCount = 0;
  let failedCount = 0;
  for (const entry of pending) {
    try {
      await requestApi(
        "/reading/offline-sync",
        offlineReadingSyncResponseSchema,
        undefined,
        {
          method: "POST",
          body: {
            client_sync_id: entry.client_sync_id,
            child_id: entry.child_id,
            book_id: entry.book_id,
            started_at: entry.started_at,
            ended_at: entry.ended_at,
            pages: entry.pages,
            events: entry.events,
          },
        },
      );
      // Phản hồi thành công xác nhận toàn bộ yêu cầu, kể cả khi máy chủ báo bỏ qua một số
      // trang. Lỗi gửi giữ lại mục và mã cũ.
      await deleteOutboxItem(entry.client_sync_id);
      syncedCount += 1;
    } catch {
      failedCount += 1;
    }
  }
  emitOfflineChange();
  return { syncedCount, failedCount };
}

export async function clearOfflineReadingPacksForUser(
  userId?: string | null,
): Promise<void> {
  if (!userId || !userId.trim()) {
    await clearAllOfflineReadingPacks();
    return;
  }
  const cleanUser = userId.trim();
  for (const key of pendingCopies.keys()) {
    if (key.startsWith(cleanUser + ":")) pendingCopies.delete(key);
  }
  for (const [k, v] of memoryPacks.entries()) {
    if (v.userId === cleanUser) memoryPacks.delete(k);
  }
  for (const [k, v] of memoryOutbox.entries()) {
    if (v.userId === cleanUser) memoryOutbox.delete(k);
  }

  const db = await openOfflineDb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction([STORE_PACKS, STORE_OUTBOX], "readwrite");
        const pStore = tx.objectStore(STORE_PACKS);
        const oStore = tx.objectStore(STORE_OUTBOX);
        const pReq = pStore.getAll();
        pReq.onsuccess = () => {
          const rows = Array.isArray(pReq.result)
            ? (pReq.result as StoredOfflineReadingPack[])
            : [];
          for (const row of rows) {
            if (row?.userId === cleanUser) pStore.delete(row.key);
          }
        };
        const oReq = oStore.getAll();
        oReq.onsuccess = () => {
          const rows = Array.isArray(oReq.result)
            ? (oReq.result as OfflineOutboxRecord[])
            : [];
          for (const row of rows) {
            if (row?.userId === cleanUser) oStore.delete(row.client_sync_id);
          }
        };
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          resolve();
        };
      } catch {
        db.close();
        resolve();
      }
    });
  }
  await clearAndroidOfflinePacks();
  emitOfflineChange();
}

export async function clearAllOfflineReadingPacks(): Promise<void> {
  pendingCopies.clear();
  blockedCopies.clear();
  memoryPacks.clear();
  memoryOutbox.clear();
  const db = await openOfflineDb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction([STORE_PACKS, STORE_OUTBOX], "readwrite");
        tx.objectStore(STORE_PACKS).clear();
        tx.objectStore(STORE_OUTBOX).clear();
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          resolve();
        };
      } catch {
        db.close();
        resolve();
      }
    });
  }
  await clearAndroidOfflinePacks();
  emitOfflineChange();
}
