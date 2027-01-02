/**
 * Feature #8: Partitioned Offline Reading Pack Store (`reading-pack-store.ts`).
 *
 * Security & multi-user hygiene invariants (per `android/OFFLINE_POC_ARCHITECTURE.md`):
 * 1. Every offline book pack, page image, TTS audio clip, and active offline session
 *    descriptor is strictly partitioned by `(parentAccountId, childProfileId)`.
 * 2. `PARENT_PRIVATE` books may ONLY be stored in that owning parent's partition —
 *    cross-parent manifests are rejected on write and never placed in shared Cache Storage.
 * 3. `deleteOfflinePacksForAccount()` purges all IndexedDB + in-memory + partitioned
 *    Cache Storage entries for a signed-out or deactivated parent account.
 */

import {
  OfflinePackReviewError,
  OfflinePackStorageError,
} from "@/lib/offline/offline-pack-errors";
import { z, type ZodType } from "zod";

import { fetchReviewedPageBlob, requestApi } from "@/lib/api/api-client";
import { isReviewedImageType } from "@/lib/api/reviewed-page-image";
import {
  registerOfflineOriginal,
  releaseOfflineOriginal,
} from "@/lib/offline/reviewed-page-blob";
import { getBrowserAccessToken } from "@/lib/api/browser-auth";
import {
  deniesBookAccess,
  invalidatesOfflineCopy,
  matchesReviewedBook,
  matchesReviewedBytes,
  matchesReviewedText,
} from "@/lib/offline/review-proof";
import {
  OFFLINE_REVIEW_VERSION,
  OFFLINE_TEXT_REVIEW_VERSION,
  validOfflineReview,
  currentEdition,
  forgetEditions,
  hasCurrentEdition,
  matchesEditionContents,
  recordReviewedEdition,
  subscribeToEditionChanges,
  withholdEdition,
} from "@/lib/offline/reviewed-edition";
import { reviewedWordsMatch } from "@/lib/reading/scan-verdict";
import { normalizeVietnameseWord } from "@/lib/reading/vietnamese-text";
import { getApiBaseUrl } from "@/lib/supabase/config";
import type { BookDetailDTO, BookVisibilityScope } from "@/types/book";
import type { ChildProfileDTO } from "@/types/child";
import type {
  ReadingPageDTO,
  ReadingPageWordDTO,
  ReadingPageWordTimingDTO,
} from "@/types/reading";

export const OFFLINE_PACK_IDB_NAME = "viread-offline-reading-packs-v1";
const OFFLINE_PACK_IDB_VERSION = 1;
const PACKS_STORE = "packs";
const BLOBS_STORE = "blobs";
const SESSIONS_STORE = "sessions";
const IDB_TIMEOUT_MS = 4_000;
export const OFFLINE_CACHE_STORAGE_PREFIX = "viread-offline-pack:";
export const MAX_WEEKLY_PLAN_OFFLINE_BOOKS = 3;
export const DEFAULT_ESTIMATED_BYTES_PER_PAGE = 145 * 1024;

export interface OfflinePackWordManifestItem {
  readonly word_id: string;
  readonly word_index: number;
  readonly line_index?: number;
  readonly text: string;
  readonly normalized_text?: string;
  readonly bbox: readonly [number, number, number, number];
}

export interface OfflinePackPageTtsManifest {
  readonly cached: boolean;
  readonly cache_scope: "CATALOG" | "PRIVATE";
  readonly voice_id: string;
  readonly model_version?: string | null;
  readonly speed: number;
  readonly audio_format?: string | null;
  readonly byte_size: number;
  readonly duration_seconds?: number | null;
  readonly audio_url?: string | null;
  readonly audio_sha256?: string | null;
  readonly inline_audio_base64?: string | null;
  readonly word_timings?: readonly ReadingPageWordTimingDTO[] | null;
}

export interface OfflinePackPageManifest {
  readonly page_id: string;
  readonly page_number: number;
  readonly page_revision_id: string;
  readonly width: number;
  readonly height: number;
  readonly verified_text: string;
  readonly text_sha256: string;
  readonly words: readonly OfflinePackWordManifestItem[];
  readonly phonics_keyterms: readonly string[];
  readonly image_sha256: string;
  readonly image_url?: string | null;
  readonly tts_audio?: OfflinePackPageTtsManifest | null;
}

export interface OfflineReadingPackManifestDTO {
  readonly manifest_version: number;
  readonly review_scope?: "TEXT_ONLY" | null;
  readonly context_sha256: string;
  readonly parent_account_id: string;
  readonly child_profile_id: string;
  readonly book_id: string;
  readonly title: string;
  readonly author: string | null;
  readonly grade: number;
  readonly min_grade: number;
  readonly max_grade: number;
  readonly visibility_scope: BookVisibilityScope;
  readonly cover_url?: string | null;
  readonly voice_id: string;
  readonly estimated_bytes: number;
  readonly tts_budget_bytes: number;
  readonly generated_at: string;
  readonly pages: readonly OfflinePackPageManifest[];
}

export interface StoredOfflineBookPackSummary {
  readonly partitionKey: string;
  readonly parentAccountId: string;
  readonly childProfileId: string;
  readonly bookId: string;
  readonly title: string;
  readonly author: string | null;
  readonly grade: number;
  readonly minGrade: number;
  readonly maxGrade: number;
  readonly visibilityScope: BookVisibilityScope;
  readonly reviewScope?: "TEXT_ONLY" | null;
  readonly pageCount: number;
  readonly storedBytes: number;
  readonly hasCachedTts: boolean;
  readonly downloadedAt: number;
}

interface StoredPackRecord {
  readonly edition: string;
  readonly partitionBookKey: string;
  readonly partitionKey: string;
  readonly parentAccountId: string;
  readonly childProfileId: string;
  readonly bookId: string;
  readonly visibilityScope: BookVisibilityScope;
  readonly manifest: OfflineReadingPackManifestDTO;
  readonly storedBytes: number;
  readonly hasCachedTts: boolean;
  readonly downloadedAt: number;
}

interface StoredBlobRecord {
  readonly blobKey: string;
  readonly partitionKey: string;
  readonly parentAccountId: string;
  readonly childProfileId: string;
  readonly bookId: string;
  readonly pageId: string;
  readonly kind: "image" | "tts";
  readonly contentType: string;
  readonly byteSize: number;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

export interface OfflineSessionDescriptor {
  readonly sessionKey: string;
  readonly sessionId: string;
  readonly clientSessionId: string;
  readonly parentAccountId: string;
  readonly childProfileId: string;
  readonly bookId: string;
  readonly child: ChildProfileDTO;
  readonly startPageId: string | null;
  readonly endPageId: string | null;
  readonly currentPageId: string | null;
  /** Exact server range at the time this online session was authorized. */
  readonly pageRevisions?: readonly {
    readonly page_id: string;
    readonly page_revision_id: string;
  }[];
  readonly updatedAt: number;
}

export interface LoadedOfflineBookPack {
  readonly edition: string;
  readonly summary: StoredOfflineBookPackSummary;
  readonly manifest: OfflineReadingPackManifestDTO;
  readonly book: BookDetailDTO;
  readonly pages: readonly ReadingPageDTO[];
  readonly phonicsKeytermsByPageId: Readonly<Record<string, readonly string[]>>;
}

export interface SaveOfflineBookPackInput {
  readonly requireDurableStorage?: boolean;
  readonly parentAccountId: string;
  readonly childProfileId: string;
  readonly manifest: OfflineReadingPackManifestDTO;
  readonly pageImages?: Readonly<
    Record<string, Blob | Uint8Array | ArrayBuffer>
  >;
  readonly pageTtsClips?: Readonly<
    Record<string, Blob | Uint8Array | ArrayBuffer>
  >;
}

export interface DownloadOfflineBookPackOptions {
  readonly requireDurableStorage?: boolean;
  readonly parentAccountId: string;
  readonly childProfileId: string;
  readonly bookId: string;
  readonly signal?: AbortSignal;
  readonly fetchManifest?: (
    childId: string,
    bookId: string,
    signal?: AbortSignal,
  ) => Promise<OfflineReadingPackManifestDTO>;
  readonly fetchBinary?: (
    url: string,
    isPrivate: boolean,
    signal?: AbortSignal,
  ) => Promise<Blob | null>;
}

export interface DownloadWeeklyPlanPacksOptions {
  readonly requireDurableStorage?: boolean;
  readonly parentAccountId: string;
  readonly childProfileId: string;
  readonly bookIds: readonly string[];
  readonly signal?: AbortSignal;
  readonly onProgress?: (done: number, total: number, bookId: string) => void;
  readonly fetchManifest?: DownloadOfflineBookPackOptions["fetchManifest"];
  readonly fetchBinary?: DownloadOfflineBookPackOptions["fetchBinary"];
}

// In-memory mirror & fallback (strictly keyed by partitionBookKey / blobKey / sessionKey)
const memoryPacks = new Map<string, StoredPackRecord>();
const memoryBlobs = new Map<string, StoredBlobRecord>();
const memorySessions = new Map<string, OfflineSessionDescriptor>();
// A response started before a revocation, replacement or sign-out cannot
// restore the earlier edition after the newer operation has completed.
const bookWrites = new Map<string, symbol>();
const unavailableBooks = new Set<string>();

function beginBookWrite(key: string) {
  const ticket = Symbol();
  bookWrites.set(key, ticket);
  return ticket;
}

function requireCurrentWrite(key: string, ticket: symbol) {
  if (bookWrites.get(key) !== ticket) {
    throw new Error("This book download is no longer current.");
  }
}
const storeListeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of storeListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function subscribeOfflinePackStore(listener: () => void): () => void {
  storeListeners.add(listener);
  const unsubscribe = subscribeToEditionChanges(listener);
  return () => {
    unsubscribe();
    storeListeners.delete(listener);
  };
}

function requireValidScopeSegment(raw: string, fieldName: string): string {
  if (typeof raw !== "string") {
    throw new Error(`${fieldName} is required for offline partition isolation`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("|") || trimmed.includes("\0")) {
    throw new Error(`Invalid ${fieldName} for offline partition isolation`);
  }
  return trimmed;
}

// Tạo vùng lưu riêng cho mỗi cặp phụ huynh và bé. Mã sách, mã phiên và mã sự kiện đều được
// ghép sau phần khóa này.
export function buildOfflinePartitionKey(
  parentAccountId: string,
  childProfileId: string,
): string {
  const pid = requireValidScopeSegment(parentAccountId, "parentAccountId");
  const cid = requireValidScopeSegment(childProfileId, "childProfileId");
  return `p:${encodeURIComponent(pid)}|c:${encodeURIComponent(cid)}`;
}

function buildPartitionBookKey(partitionKey: string, bookId: string): string {
  const bid = requireValidScopeSegment(bookId, "bookId");
  return `${partitionKey}|b:${encodeURIComponent(bid)}`;
}

function buildBlobKey(
  partitionKey: string,
  bookId: string,
  pageId: string,
  kind: "image" | "tts",
  revisionId: string,
): string {
  const bid = requireValidScopeSegment(bookId, "bookId");
  const pgid = requireValidScopeSegment(pageId, "pageId");
  return `${partitionKey}|b:${encodeURIComponent(bid)}|p:${encodeURIComponent(pgid)}|r:${encodeURIComponent(revisionId)}|${kind}`;
}

function buildCacheStorageName(
  parentAccountId: string,
  childProfileId: string,
): string {
  const pid = requireValidScopeSegment(parentAccountId, "parentAccountId");
  const cid = requireValidScopeSegment(childProfileId, "childProfileId");
  return `${OFFLINE_CACHE_STORAGE_PREFIX}${encodeURIComponent(pid)}:${encodeURIComponent(cid)}`;
}

function cacheBookPrefix(parent: string, child: string, book: string) {
  return `https://offline.viread.local/${[parent, child, book].map(encodeURIComponent).join("/")}/`;
}

async function clearBookMirror(parent: string, child: string, book: string) {
  if (typeof caches === "undefined") return;
  try {
    const name = buildCacheStorageName(parent, child);
    if (!(await caches.keys()).includes(name)) return;
    const cache = await caches.open(name);
    const prefix = cacheBookPrefix(parent, child, book);
    await Promise.all(
      (await cache.keys())
        .filter((req) => req.url.startsWith(prefix))
        .map((req) => cache.delete(req)),
    );
  } catch {
    // Optional mirror. The reader only loads digest-checked IndexedDB bytes.
  }
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  if (typeof atob === "function") {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  return new Uint8Array(Buffer.from(b64, "base64"));
}

async function normalizeBinaryInput(
  raw: Blob | Uint8Array | ArrayBuffer,
  fallbackType: string,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string }> {
  // Own the bytes at the API boundary. Web Crypto, Blob and Response each
  // snapshot a supplied view, so later consumers do not need a second slice.
  if (raw instanceof Uint8Array) {
    return { bytes: new Uint8Array(raw), contentType: fallbackType };
  }
  if (raw instanceof ArrayBuffer) {
    return { bytes: new Uint8Array(raw.slice(0)), contentType: fallbackType };
  }
  const contentType = raw.type || fallbackType;
  if (typeof raw.arrayBuffer === "function") {
    const buf = await raw.arrayBuffer();
    return { bytes: new Uint8Array(buf), contentType };
  }
  const res = new Response(raw);
  const buf = await res.arrayBuffer();
  return { bytes: new Uint8Array(buf), contentType };
}

function openOfflinePackDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(db);
    };
    const timer = setTimeout(() => finish(null), IDB_TIMEOUT_MS);
    try {
      const req = indexedDB.open(
        OFFLINE_PACK_IDB_NAME,
        OFFLINE_PACK_IDB_VERSION,
      );
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(PACKS_STORE)) {
          db.createObjectStore(PACKS_STORE, { keyPath: "partitionBookKey" });
        }
        if (!db.objectStoreNames.contains(BLOBS_STORE)) {
          db.createObjectStore(BLOBS_STORE, { keyPath: "blobKey" });
        }
        if (!db.objectStoreNames.contains(SESSIONS_STORE)) {
          db.createObjectStore(SESSIONS_STORE, { keyPath: "sessionKey" });
        }
      };
      req.onerror = () => finish(null);
      req.onblocked = () => finish(null);
      req.onsuccess = () => {
        if (settled) {
          try {
            req.result.close();
          } catch {
            // Ignore
          }
          return;
        }
        finish(req.result);
      };
    } catch {
      finish(null);
    }
  });
}

function safeCloseDb(db: IDBDatabase | null): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    // Ignore close errors
  }
}

function toSummary(record: StoredPackRecord): StoredOfflineBookPackSummary {
  return {
    partitionKey: record.partitionKey,
    parentAccountId: record.parentAccountId,
    childProfileId: record.childProfileId,
    bookId: record.bookId,
    title: record.manifest.title,
    author: record.manifest.author,
    grade: record.manifest.grade,
    minGrade: record.manifest.min_grade,
    maxGrade: record.manifest.max_grade,
    visibilityScope: record.visibilityScope,
    reviewScope: record.manifest.review_scope,
    pageCount: record.manifest.pages.length,
    storedBytes: record.storedBytes,
    hasCachedTts: record.hasCachedTts,
    downloadedAt: record.downloadedAt,
  };
}

export function estimateOfflineBookPackBytes(pageCount = 4): number {
  const safePages = Math.max(1, Math.min(40, Math.round(pageCount)));
  return safePages * DEFAULT_ESTIMATED_BYTES_PER_PAGE;
}

async function reviewedManifest(
  manifest: OfflineReadingPackManifestDTO,
  parentId: string,
  childId: string,
  bookId: string,
  storedEdition?: string,
) {
  const pages = new Set<string>();
  const revisions = new Set<string>();
  const numbers = new Set<number>();
  const valid =
    validOfflineReview(manifest?.manifest_version, manifest?.review_scope) &&
    manifest.book_id === bookId &&
    manifest.parent_account_id === parentId &&
    manifest.child_profile_id === childId &&
    Array.isArray(manifest.pages) &&
    manifest.pages.length > 0 &&
    manifest.pages.length <= 40 &&
    (manifest.visibility_scope === "CATALOG" ||
      manifest.visibility_scope === "PARENT_PRIVATE") &&
    manifest.pages.every((page) => {
      if (
        typeof page?.page_revision_id !== "string" ||
        !page.page_revision_id.trim() ||
        typeof page.page_id !== "string" ||
        !page.page_id.trim() ||
        typeof page.text_sha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(page.text_sha256) ||
        typeof page.image_sha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(page.image_sha256) ||
        !Number.isInteger(page.page_number) ||
        page.page_number < 1 ||
        pages.has(page.page_id) ||
        revisions.has(page.page_revision_id) ||
        numbers.has(page.page_number) ||
        !reviewedWordsMatch(page.verified_text, page.words) ||
        !page.words.every(
          (word: OfflinePackWordManifestItem) =>
            Array.isArray(word.bbox) &&
            word.bbox.length === 4 &&
            word.bbox.every(Number.isFinite),
        ) ||
        (page.tts_audio &&
          page.tts_audio.cache_scope !==
            (manifest.visibility_scope === "PARENT_PRIVATE"
              ? "PRIVATE"
              : "CATALOG"))
      )
        return false;
      pages.add(page.page_id);
      revisions.add(page.page_revision_id);
      numbers.add(page.page_number);
      return true;
    });
  if (!valid) return false;
  // Words and text can be internally consistent yet refer to an earlier
  // edition. The digest comes from the server's completed page review.
  const checks = await Promise.all([
    storedEdition === undefined ||
      matchesEditionContents(
        storedEdition,
        manifest.context_sha256,
        manifest.visibility_scope,
        manifest.pages,
        manifest.manifest_version,
        manifest.review_scope,
      ),
    matchesReviewedBook(
      manifest.title,
      manifest.author,
      manifest.context_sha256,
    ),
    ...manifest.pages.map((page) =>
      matchesReviewedText(page.verified_text, page.text_sha256),
    ),
  ]);
  return checks.every(Boolean);
}

export async function saveOfflineBookPack(
  input: SaveOfflineBookPackInput,
): Promise<StoredOfflineBookPackSummary> {
  return writeOfflineBookPack(input);
}

async function writeOfflineBookPack(
  input: SaveOfflineBookPackInput,
  activeTicket?: symbol,
  reviewedEdition?: string,
): Promise<StoredOfflineBookPackSummary> {
  const parentId = requireValidScopeSegment(
    input.parentAccountId,
    "parentAccountId",
  );
  const childId = requireValidScopeSegment(
    input.childProfileId,
    "childProfileId",
  );
  // Protect nested words and media metadata from caller changes during I/O.
  const manifest = structuredClone(input.manifest);
  const bookId = requireValidScopeSegment(manifest.book_id, "bookId");
  const partitionKey = buildOfflinePartitionKey(parentId, childId);
  const partitionBookKey = buildPartitionBookKey(partitionKey, bookId);
  const ticket = activeTicket ?? beginBookWrite(partitionBookKey);
  const previous = currentEdition(parentId, bookId);

  // Strict household isolation guard: manifest must match the target (parent, child) partition.
  if (
    manifest.parent_account_id &&
    manifest.parent_account_id.trim() !== parentId
  ) {
    throw new Error(
      "Cross-parent offline pack write blocked: manifest owner does not match active parent account.",
    );
  }
  if (
    manifest.child_profile_id &&
    manifest.child_profile_id.trim() !== childId
  ) {
    throw new Error(
      "Cross-child offline pack write blocked: manifest child does not match active child profile.",
    );
  }

  if (!(await reviewedManifest(manifest, parentId, childId, bookId))) {
    throw new OfflinePackReviewError();
  }
  const blobRecords: StoredBlobRecord[] = [];
  let totalBytes = 0;
  const audioSizes = new Map<string, number>();
  let audioBytes = 0;

  for (const page of manifest.pages) {
    const rawImg = input.pageImages?.[page.page_id];
    if (rawImg) {
      const normalized = await normalizeBinaryInput(rawImg, "image/webp");
      if (
        !isReviewedImageType(normalized.contentType) ||
        !(await matchesReviewedBytes(normalized.bytes, page.image_sha256))
      )
        throw new Error("This page image does not match its review.");
      if (normalized.bytes.byteLength > 0) {
        totalBytes += normalized.bytes.byteLength;
        blobRecords.push({
          blobKey: buildBlobKey(
            partitionKey,
            bookId,
            page.page_id,
            "image",
            page.page_revision_id,
          ),
          partitionKey,
          parentAccountId: parentId,
          childProfileId: childId,
          bookId,
          pageId: page.page_id,
          kind: "image",
          contentType: normalized.contentType,
          byteSize: normalized.bytes.byteLength,
          bytes: normalized.bytes,
        });
      }
    }

    const audio = page.tts_audio;
    if (audio?.cached !== true || !audio.audio_sha256) continue;
    try {
      const source =
        input.pageTtsClips?.[page.page_id] ??
        (audio.inline_audio_base64
          ? decodeBase64ToBytes(audio.inline_audio_base64)
          : null);
      if (!source) continue;
      const { bytes, contentType } = await normalizeBinaryInput(
        source,
        audio.audio_format || "audio/mpeg",
      );
      if (
        !contentType.startsWith("audio/") ||
        audioBytes + bytes.byteLength >
          Math.min(manifest.tts_budget_bytes, 8 * 1024 * 1024) ||
        !(await matchesReviewedBytes(bytes, audio.audio_sha256))
      )
        continue;
      audioSizes.set(page.page_id, bytes.byteLength);
      totalBytes += bytes.byteLength;
      audioBytes += bytes.byteLength;
      blobRecords.push({
        blobKey: buildBlobKey(
          partitionKey,
          bookId,
          page.page_id,
          "tts",
          page.page_revision_id,
        ),
        partitionKey,
        parentAccountId: parentId,
        childProfileId: childId,
        bookId,
        pageId: page.page_id,
        kind: "tts",
        contentType,
        byteSize: bytes.byteLength,
        bytes,
      });
    } catch {
      // An unreadable optional recording must never replace the reviewed text.
    }
  }

  // The URLs are temporary download capabilities. Offline reading may only
  // display bytes bound to the reviewed page, never refetch an old link.
  const compactManifest: OfflineReadingPackManifestDTO = {
    ...manifest,
    parent_account_id: parentId,
    child_profile_id: childId,
    cover_url: null,
    pages: manifest.pages.map((p) => ({
      ...p,
      image_url: null,
      tts_audio:
        p.tts_audio && audioSizes.has(p.page_id)
          ? {
              ...p.tts_audio,
              byte_size: audioSizes.get(p.page_id)!,
              inline_audio_base64: null,
              audio_url: null,
            }
          : null,
    })),
  };

  totalBytes += new TextEncoder().encode(
    JSON.stringify(compactManifest),
  ).byteLength;
  const edition =
    reviewedEdition ??
    (await recordReviewedEdition(
      parentId,
      bookId,
      previous,
      manifest.context_sha256,
      manifest.visibility_scope,
      manifest.pages,
      () => bookWrites.get(partitionBookKey) === ticket,
      manifest.manifest_version,
      manifest.review_scope,
    ));
  function requireAccess() {
    requireCurrentWrite(partitionBookKey, ticket);
    if (!hasCurrentEdition(parentId, bookId, edition))
      throw new Error("This book download is no longer current.");
  }
  const packRecord: StoredPackRecord = {
    edition,
    partitionBookKey,
    partitionKey,
    parentAccountId: parentId,
    childProfileId: childId,
    bookId,
    visibilityScope: compactManifest.visibility_scope,
    manifest: compactManifest,
    storedBytes: totalBytes,
    hasCachedTts: audioSizes.size > 0,
    downloadedAt: Date.now(),
  };

  requireAccess();
  const db = await openOfflinePackDb();
  if (
    bookWrites.get(partitionBookKey) !== ticket ||
    !hasCurrentEdition(parentId, bookId, edition)
  ) {
    safeCloseDb(db);
    requireAccess();
  }
  if (!db && input.requireDurableStorage) throw new OfflinePackStorageError();
  if (db) {
    const persisted = await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (success: boolean) => {
        if (settled) return;
        settled = true;
        safeCloseDb(db);
        resolve(success);
      };
      let tx: IDBTransaction | undefined;
      try {
        tx = db.transaction([PACKS_STORE, BLOBS_STORE], "readwrite");
        tx.oncomplete = () => finish(true);
        tx.onerror = tx.onabort = () => finish(false);
        tx.objectStore(PACKS_STORE).put(packRecord);
        const blobStore = tx.objectStore(BLOBS_STORE);
        // Replace atomically; a failed update preserves the prior valid edition.
        const prefix = partitionBookKey + "|";
        blobStore.delete(IDBKeyRange.bound(prefix, prefix + "\uffff"));
        for (const blobRec of blobRecords) blobStore.put(blobRec);
      } catch {
        try {
          tx?.abort();
        } catch {
          /* Already closed. */
        }
        finish(false);
      }
    });
    if (!persisted && input.requireDurableStorage)
      throw new OfflinePackStorageError();
  }

  // Commit the IndexedDB pack and blobs before publishing memory/cache mirrors.
  requireAccess();
  unavailableBooks.delete(partitionBookKey);
  for (const key of Array.from(memoryBlobs.keys())) {
    if (key.startsWith(`${partitionBookKey}|`)) {
      memoryBlobs.delete(key);
    }
  }
  memoryPacks.set(partitionBookKey, packRecord);
  for (const blobRec of blobRecords) {
    memoryBlobs.set(blobRec.blobKey, blobRec);
  }

  await clearBookMirror(parentId, childId, bookId);
  requireAccess();
  // Mirror CATALOG media into strictly partitioned Cache Storage when available;
  // NEVER write PARENT_PRIVATE assets into Cache Storage (`no-store`IndexedDB only).
  if (
    compactManifest.visibility_scope === "CATALOG" &&
    typeof caches !== "undefined" &&
    blobRecords.length > 0
  ) {
    try {
      const cache = await caches.open(buildCacheStorageName(parentId, childId));
      for (const blobRec of blobRecords) {
        if (
          bookWrites.get(partitionBookKey) !== ticket ||
          !hasCurrentEdition(parentId, bookId, edition)
        )
          break;
        const syntheticUrl =
          cacheBookPrefix(parentId, childId, bookId) +
          encodeURIComponent(blobRec.blobKey);
        await cache.put(
          syntheticUrl,
          new Response(blobRec.bytes, {
            headers: { "Content-Type": blobRec.contentType },
          }),
        );
      }
    } catch {
      // Ignore Cache Storage errors in restricted contexts
    }
  }

  requireAccess();
  notifyListeners();
  return toSummary(packRecord);
}

async function readPackRecord(
  parentAccountId: string,
  childProfileId: string,
  bookId: string,
): Promise<StoredPackRecord | null> {
  const parentId = requireValidScopeSegment(parentAccountId, "parentAccountId");
  const childId = requireValidScopeSegment(childProfileId, "childProfileId");
  const partitionKey = buildOfflinePartitionKey(parentId, childId);
  const partitionBookKey = buildPartitionBookKey(partitionKey, bookId);

  if (unavailableBooks.has(partitionBookKey)) return null;
  const version = bookWrites.get(partitionBookKey);
  const isCurrent = (record: StoredPackRecord) =>
    hasCurrentEdition(parentId, bookId, record.edition) &&
    !unavailableBooks.has(partitionBookKey) &&
    version === bookWrites.get(partitionBookKey);
  const mem = memoryPacks.get(partitionBookKey);
  if (
    mem &&
    mem.parentAccountId === parentId &&
    mem.childProfileId === childId &&
    isCurrent(mem) &&
    (await reviewedManifest(
      mem.manifest,
      parentId,
      childId,
      bookId,
      mem.edition,
    ))
  ) {
    return isCurrent(mem) ? mem : null;
  }

  const db = await openOfflinePackDb();
  if (!db) return null;
  const stored = await new Promise<StoredPackRecord | null>((resolve) => {
    try {
      const tx = db.transaction(PACKS_STORE, "readonly");
      const req = tx.objectStore(PACKS_STORE).get(partitionBookKey);
      req.onsuccess = () => {
        const rec = req.result as StoredPackRecord | undefined;
        safeCloseDb(db);
        if (
          rec &&
          rec.parentAccountId === parentId &&
          rec.childProfileId === childId &&
          rec.bookId === bookId
        ) {
          resolve(rec);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => {
        safeCloseDb(db);
        resolve(null);
      };
    } catch {
      safeCloseDb(db);
      resolve(null);
    }
  });
  if (
    !stored ||
    !(await reviewedManifest(
      stored.manifest,
      parentId,
      childId,
      bookId,
      stored.edition,
    )) ||
    !isCurrent(stored)
  )
    return null;
  memoryPacks.set(partitionBookKey, stored);
  return stored;
}

export async function getOfflinePageMediaBlob(
  parentAccountId: string,
  childProfileId: string,
  bookId: string,
  pageId: string,
  kind: "image" | "tts",
  expectedRevision: string,
): Promise<Blob | null> {
  const parentId = requireValidScopeSegment(parentAccountId, "parentAccountId");
  const childId = requireValidScopeSegment(childProfileId, "childProfileId");
  const pack = await readPackRecord(parentId, childId, bookId);
  const page = pack?.manifest.pages.find((page) => page.page_id === pageId);
  if (!pack || !page || page.page_revision_id !== expectedRevision) return null;
  const blob = await readRevisionBlob(parentId, childId, bookId, page, kind);
  return hasCurrentEdition(parentId, bookId, pack.edition) ? blob : null;
}

// Call only for a page from the already validated manifest. Loading a book
// should not revalidate every word of every page for each image.
async function readRevisionBlob(
  parentId: string,
  childId: string,
  bookId: string,
  page: OfflinePackPageManifest,
  kind: "image" | "tts",
): Promise<Blob | null> {
  const { page_id: pageId, page_revision_id: revision } = page;
  const digest =
    kind === "image"
      ? page.image_sha256
      : page.tts_audio?.cached === true
        ? page.tts_audio.audio_sha256
        : null;
  if (!digest) return null;
  const partitionKey = buildOfflinePartitionKey(parentId, childId);
  const bookKey = buildPartitionBookKey(partitionKey, bookId);
  const version = bookWrites.get(bookKey);
  async function checkedBlob(entry: StoredBlobRecord) {
    if (
      (kind === "image"
        ? !isReviewedImageType(entry.contentType)
        : typeof entry.contentType !== "string" ||
          !entry.contentType.startsWith("audio/")) ||
      !(await matchesReviewedBytes(entry.bytes, digest!)) ||
      version !== bookWrites.get(bookKey) ||
      unavailableBooks.has(bookKey)
    )
      return null;
    return new Blob([entry.bytes], { type: entry.contentType });
  }
  const blobKey = buildBlobKey(partitionKey, bookId, pageId, kind, revision);
  const matches = (entry: StoredBlobRecord | undefined) =>
    entry?.blobKey === blobKey &&
    entry.partitionKey === partitionKey &&
    entry.bookId === bookId &&
    entry.pageId === pageId &&
    entry.kind === kind &&
    entry.parentAccountId === parentId &&
    entry.childProfileId === childId;

  const mem = memoryBlobs.get(blobKey);
  if (mem && matches(mem)) {
    return checkedBlob(mem);
  }

  const db = await openOfflinePackDb();
  if (!db) return null;
  return new Promise<Blob | null>((resolve) => {
    try {
      const tx = db.transaction(BLOBS_STORE, "readonly");
      const req = tx.objectStore(BLOBS_STORE).get(blobKey);
      req.onsuccess = () => {
        const rec = req.result as StoredBlobRecord | undefined;
        safeCloseDb(db);
        if (
          rec &&
          matches(rec) &&
          rec.bytes &&
          version === bookWrites.get(bookKey) &&
          !unavailableBooks.has(bookKey)
        ) {
          const bytes =
            rec.bytes instanceof Uint8Array
              ? rec.bytes
              : new Uint8Array(rec.bytes as ArrayBuffer);
          const normalizedRec: StoredBlobRecord = { ...rec, bytes };
          memoryBlobs.set(blobKey, normalizedRec);
          resolve(checkedBlob(normalizedRec));
        } else {
          resolve(null);
        }
      };
      req.onerror = () => {
        safeCloseDb(db);
        resolve(null);
      };
    } catch {
      safeCloseDb(db);
      resolve(null);
    }
  });
}

export function releaseOfflineImages(pages: readonly ReadingPageDTO[]) {
  for (const page of pages) releaseOfflineOriginal(page);
}

export async function getOfflineBookPack(
  parentAccountId: string,
  childProfileId: string,
  bookId: string,
): Promise<LoadedOfflineBookPack | null> {
  const record = await readPackRecord(parentAccountId, childProfileId, bookId);
  if (!record) return null;

  const manifest = structuredClone(record.manifest);
  const version = bookWrites.get(record.partitionBookKey);
  const book: BookDetailDTO = {
    id: manifest.book_id,
    title: manifest.title,
    author: manifest.author,
    min_grade: manifest.min_grade,
    max_grade: manifest.max_grade,
    lifecycle_status: "ACTIVE",
    visibility_scope: manifest.visibility_scope,
    cover_url: null,
  };

  const phonicsKeytermsByPageId: Record<string, readonly string[]> = {};
  const pages: ReadingPageDTO[] = [];

  for (const page of manifest.pages) {
    const spokenWords = new Set(
      page.words.map((word) => normalizeVietnameseWord(word.text)),
    );
    phonicsKeytermsByPageId[page.page_id] = Array.isArray(page.phonics_keyterms)
      ? page.phonics_keyterms.filter((term) => term && spokenWords.has(term))
      : [];
    const words: ReadingPageWordDTO[] = page.words.map((w) => ({
      word_id: w.word_id,
      word_index: w.word_index,
      line_index: w.line_index ?? 0,
      text: w.text,
      bbox: [w.bbox[0], w.bbox[1], w.bbox[2], w.bbox[3]],
    }));

    const cachedImageBlob = await readRevisionBlob(
      record.parentAccountId,
      record.childProfileId,
      manifest.book_id,
      page,
      "image",
    );
    let imageUrl: string | null = null;
    if (
      cachedImageBlob &&
      typeof URL !== "undefined" &&
      typeof URL.createObjectURL === "function"
    ) {
      try {
        imageUrl = URL.createObjectURL(cachedImageBlob);
      } catch {
        // The reviewed text remains usable without a picture.
      }
    }

    pages.push({
      page_id: page.page_id,
      page_revision_id: page.page_revision_id,
      page_number: page.page_number,
      confidence: null,
      width: page.width,
      height: page.height,
      image_url: imageUrl,
      tts_audio_url: null,
      tts_word_timings:
        page.tts_audio?.cached &&
        page.tts_audio.audio_sha256 &&
        page.tts_audio.word_timings
          ? [...page.tts_audio.word_timings]
          : null,
      tts_voice_id: page.tts_audio?.voice_id ?? manifest.voice_id,
      tts_cached_speed: page.tts_audio?.speed ?? 1.0,
      image_overlay_safe: false,
      illustration_url: null,
      illustration_text_free: false,
      text: page.verified_text,
      words,
      paragraph_start_line_indices: [],
      indented_line_indices: [],
    });
    if (imageUrl) registerOfflineOriginal(pages[pages.length - 1], record);
  }

  pages.sort((a, b) => a.page_number - b.page_number);

  if (
    !hasCurrentEdition(record.parentAccountId, record.bookId, record.edition) ||
    unavailableBooks.has(record.partitionBookKey) ||
    version !== bookWrites.get(record.partitionBookKey)
  ) {
    releaseOfflineImages(pages);
    return null;
  }
  return {
    edition: record.edition,
    summary: toSummary(record),
    manifest,
    book,
    pages,
    phonicsKeytermsByPageId,
  };
}

export async function listOfflineBookPacks(
  parentAccountId: string,
  childProfileId: string,
  options?: { readonly requireDurableStorage?: boolean },
): Promise<StoredOfflineBookPackSummary[]> {
  let parentId: string;
  let childId: string;
  try {
    parentId = requireValidScopeSegment(parentAccountId, "parentAccountId");
    childId = requireValidScopeSegment(childProfileId, "childProfileId");
  } catch {
    return [];
  }
  const partitionKey = buildOfflinePartitionKey(parentId, childId);
  const byBookKey = new Map<string, StoredPackRecord>();

  const readVersions = new Map(bookWrites);
  for (const [k, rec] of options?.requireDurableStorage
    ? []
    : memoryPacks.entries()) {
    if (
      rec.partitionKey === partitionKey &&
      rec.parentAccountId === parentId &&
      rec.childProfileId === childId &&
      hasCurrentEdition(parentId, rec.bookId, rec.edition)
    ) {
      byBookKey.set(k, rec);
    }
  }

  const db = await openOfflinePackDb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(PACKS_STORE, "readonly");
        const req = tx.objectStore(PACKS_STORE).getAll();
        req.onsuccess = () => {
          const rows = (req.result as StoredPackRecord[] | undefined) ?? [];
          for (const rec of rows) {
            if (
              rec &&
              rec.partitionKey === partitionKey &&
              !unavailableBooks.has(rec.partitionBookKey) &&
              !byBookKey.has(rec.partitionBookKey) &&
              (!options?.requireDurableStorage ||
                readVersions.get(rec.partitionBookKey) ===
                  bookWrites.get(rec.partitionBookKey)) &&
              rec.parentAccountId === parentId &&
              rec.childProfileId === childId &&
              hasCurrentEdition(parentId, rec.bookId, rec.edition)
            ) {
              if (!options?.requireDurableStorage)
                memoryPacks.set(rec.partitionBookKey, rec);
              byBookKey.set(rec.partitionBookKey, rec);
            }
          }
          safeCloseDb(db);
          resolve();
        };
        req.onerror = () => {
          safeCloseDb(db);
          resolve();
        };
      } catch {
        safeCloseDb(db);
        resolve();
      }
    });
  }

  const summaries = await Promise.all(
    Array.from(byBookKey.values()).map(async (r) =>
      (await reviewedManifest(
        r.manifest,
        parentId,
        childId,
        r.bookId,
        r.edition,
      )) &&
      hasCurrentEdition(parentId, r.bookId, r.edition) &&
      !unavailableBooks.has(r.partitionBookKey) &&
      (options?.requireDurableStorage
        ? readVersions.get(r.partitionBookKey) ===
          bookWrites.get(r.partitionBookKey)
        : memoryPacks.get(r.partitionBookKey) === r)
        ? toSummary(r)
        : null,
    ),
  );
  return summaries
    .filter(
      (summary): summary is StoredOfflineBookPackSummary => summary !== null,
    )
    .sort((a, b) => b.downloadedAt - a.downloadedAt);
}

export async function deleteOfflineBookPack(
  parentAccountId: string,
  childProfileId: string,
  bookId: string,
): Promise<boolean> {
  return removeBookCopy(parentAccountId, childProfileId, bookId);
}

async function removeBookCopy(
  parentAccountId: string,
  childProfileId: string,
  bookId: string,
  activeTicket?: symbol,
): Promise<boolean> {
  const parentId = requireValidScopeSegment(parentAccountId, "parentAccountId");
  const childId = requireValidScopeSegment(childProfileId, "childProfileId");
  const partitionKey = buildOfflinePartitionKey(parentId, childId);
  const partitionBookKey = buildPartitionBookKey(partitionKey, bookId);

  const ticket = activeTicket ?? beginBookWrite(partitionBookKey);
  requireCurrentWrite(partitionBookKey, ticket);
  unavailableBooks.add(partitionBookKey);
  let existed = memoryPacks.delete(partitionBookKey);
  for (const key of Array.from(memoryBlobs.keys())) {
    if (key.startsWith(`${partitionBookKey}|`)) {
      memoryBlobs.delete(key);
    }
  }

  await clearBookMirror(parentId, childId, bookId);

  const db = await openOfflinePackDb();
  if (bookWrites.get(partitionBookKey) !== ticket) {
    safeCloseDb(db);
    return existed;
  }
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction([PACKS_STORE, BLOBS_STORE], "readwrite");
        tx.oncomplete = () => {
          safeCloseDb(db);
          resolve();
        };
        tx.onerror = () => {
          safeCloseDb(db);
          resolve();
        };
        const packsStore = tx.objectStore(PACKS_STORE);
        const getReq = packsStore.get(partitionBookKey);
        getReq.onsuccess = () => {
          if (getReq.result) existed = true;
          packsStore.delete(partitionBookKey);
        };
        const blobsStore = tx.objectStore(BLOBS_STORE);
        const prefix = partitionBookKey + "|";
        blobsStore.delete(IDBKeyRange.bound(prefix, prefix + "\uffff"));
      } catch {
        safeCloseDb(db);
        resolve();
      }
    });
  }

  notifyListeners();
  return existed;
}

// Giữ liên kết giữa đường dẫn phiên, mã đồng bộ, bé và sách để màn đọc tìm lại gói đã tải
// khi mất kết nối.
export async function saveOfflineSessionDescriptor(
  input: Omit<OfflineSessionDescriptor, "sessionKey" | "updatedAt">,
): Promise<OfflineSessionDescriptor> {
  const parentId = requireValidScopeSegment(
    input.parentAccountId,
    "parentAccountId",
  );
  const childId = requireValidScopeSegment(
    input.childProfileId,
    "childProfileId",
  );
  const sid = requireValidScopeSegment(input.sessionId, "sessionId");
  const partitionKey = buildOfflinePartitionKey(parentId, childId);
  const sessionKey = `${partitionKey}|s:${encodeURIComponent(sid)}`;
  const record: OfflineSessionDescriptor = {
    ...input,
    parentAccountId: parentId,
    childProfileId: childId,
    sessionId: sid,
    sessionKey,
    updatedAt: Date.now(),
  };
  memorySessions.set(sessionKey, record);

  const db = await openOfflinePackDb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(SESSIONS_STORE, "readwrite");
        tx.oncomplete = () => {
          safeCloseDb(db);
          resolve();
        };
        tx.onerror = () => {
          safeCloseDb(db);
          resolve();
        };
        tx.objectStore(SESSIONS_STORE).put(record);
      } catch {
        safeCloseDb(db);
        resolve();
      }
    });
  }
  return record;
}

// Tra theo đúng khóa phiên trong vùng dữ liệu của
// bé và kiểm tra chủ bản ghi khi đọc từ IndexedDB.
export async function getOfflineSessionDescriptor(
  parentAccountId: string,
  childProfileId: string,
  sessionId: string,
): Promise<OfflineSessionDescriptor | null> {
  let parentId: string;
  let childId: string;
  let sid: string;
  try {
    parentId = requireValidScopeSegment(parentAccountId, "parentAccountId");
    childId = requireValidScopeSegment(childProfileId, "childProfileId");
    sid = requireValidScopeSegment(sessionId, "sessionId");
  } catch {
    return null;
  }
  const partitionKey = buildOfflinePartitionKey(parentId, childId);
  const sessionKey = `${partitionKey}|s:${encodeURIComponent(sid)}`;
  const mem = memorySessions.get(sessionKey);
  if (mem) return mem;

  const db = await openOfflinePackDb();
  if (!db) return null;
  return new Promise<OfflineSessionDescriptor | null>((resolve) => {
    try {
      const tx = db.transaction(SESSIONS_STORE, "readonly");
      const req = tx.objectStore(SESSIONS_STORE).get(sessionKey);
      req.onsuccess = () => {
        const rec = req.result as OfflineSessionDescriptor | undefined;
        safeCloseDb(db);
        if (
          rec &&
          rec.parentAccountId === parentId &&
          rec.childProfileId === childId
        ) {
          memorySessions.set(sessionKey, rec);
          resolve(rec);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => {
        safeCloseDb(db);
        resolve(null);
      };
    } catch {
      safeCloseDb(db);
      resolve(null);
    }
  });
}

export const offlineReadingPackManifestSchema = z
  .object({
    manifest_version: z.union([
      z.literal(OFFLINE_REVIEW_VERSION),
      z.literal(OFFLINE_TEXT_REVIEW_VERSION),
    ]),
    review_scope: z.literal("TEXT_ONLY").nullish(),
    context_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    parent_account_id: z.string(),
    child_profile_id: z.string(),
    book_id: z.string(),
    title: z.string(),
    author: z.string().nullable(),
    grade: z.number(),
    min_grade: z.number(),
    max_grade: z.number(),
    visibility_scope: z.enum(["CATALOG", "PARENT_PRIVATE"]),
    cover_url: z.string().nullable().optional(),
    voice_id: z.string(),
    estimated_bytes: z.number(),
    tts_budget_bytes: z.number(),
    generated_at: z.string(),
    pages: z.array(z.record(z.string(), z.unknown())),
  })
  .passthrough()
  .refine(
    (manifest) =>
      validOfflineReview(manifest.manifest_version, manifest.review_scope),
    "Invalid offline review scope",
  ) as unknown as ZodType<OfflineReadingPackManifestDTO>;

async function defaultFetchManifest(
  childId: string,
  bookId: string,
  signal?: AbortSignal,
): Promise<OfflineReadingPackManifestDTO> {
  return requestApi<OfflineReadingPackManifestDTO>(
    `/offline/children/${encodeURIComponent(childId)}/books/${encodeURIComponent(bookId)}/pack-manifest?include_inline_tts=true`,
    offlineReadingPackManifestSchema,
    signal,
    { bypassCache: true },
  );
}

async function fetchPageAudio(
  url: string,
  signal: AbortSignal | undefined,
  proof: {
    path: string;
    revision: string;
    acceptDigest: (digest: string) => void;
  },
  onDenied?: () => void,
): Promise<Blob | null> {
  try {
    const api = new URL(getApiBaseUrl(), window.location.href);
    const resolved = url.startsWith("/")
      ? new URL(`${api.href.replace(/\/+$/, "")}${url}`)
      : new URL(url);
    if (
      resolved.username ||
      resolved.password ||
      (resolved.protocol !== "https:" &&
        !(resolved.protocol === "http:" && resolved.origin === api.origin))
    )
      return null;
    const headers: Record<string, string> = {};
    const apiPath = api.pathname.replace(/\/+$/, "");
    if (
      resolved.origin !== api.origin ||
      resolved.pathname !== apiPath + proof.path ||
      resolved.searchParams.getAll("page_revision_id").length !== 1 ||
      resolved.searchParams.get("page_revision_id") !== proof.revision
    )
      return null;
    const token = await getBrowserAccessToken({
      onUnauthorized: () => new Error("AUTH_REQUIRED"),
    });
    headers.Authorization = `Bearer ${token}`;
    const res = await fetch(resolved.href, {
      method: "GET",
      headers,
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      signal,
    });
    if (!res.ok) {
      if (headers.Authorization && deniesBookAccess(res.status)) onDenied?.();
      return null;
    }
    const digest = res.headers.get("X-ViRead-Audio-SHA256");
    if (
      res.headers.get("X-ViRead-Page-Revision") !== proof.revision ||
      !digest ||
      !/^[0-9a-f]{64}$/.test(digest) ||
      !res.headers.get("Content-Type")?.startsWith("audio/")
    )
      return null;
    proof.acceptDigest(digest);
    return await res.blob();
  } catch {
    return null;
  }
}

function sameReviewedEdition(
  left: OfflineReadingPackManifestDTO,
  right: OfflineReadingPackManifestDTO,
) {
  return (
    left.manifest_version === right.manifest_version &&
    (left.review_scope ?? null) === (right.review_scope ?? null) &&
    left.visibility_scope === right.visibility_scope &&
    left.title === right.title &&
    left.author === right.author &&
    left.pages.length === right.pages.length &&
    left.pages.every((page, i) => {
      const next = right.pages[i];
      return (
        next?.page_id === page.page_id &&
        next.page_number === page.page_number &&
        next.page_revision_id === page.page_revision_id &&
        next.text_sha256 === page.text_sha256 &&
        next.image_sha256 === page.image_sha256
      );
    })
  );
}

export async function downloadAndSaveOfflineBookPack(
  options: DownloadOfflineBookPackOptions,
): Promise<StoredOfflineBookPackSummary> {
  const parentId = requireValidScopeSegment(
    options.parentAccountId,
    "parentAccountId",
  );
  const childId = requireValidScopeSegment(
    options.childProfileId,
    "childProfileId",
  );
  const bookId = requireValidScopeSegment(options.bookId, "bookId");
  const fetchManifestFn = options.fetchManifest ?? defaultFetchManifest;
  const key = buildPartitionBookKey(
    buildOfflinePartitionKey(parentId, childId),
    bookId,
  );
  const ticket = beginBookWrite(key);
  const before = currentEdition(parentId, bookId);
  const removeCurrentCopy = async (deny = false) => {
    if (bookWrites.get(key) === ticket) {
      if (deny) withholdEdition(parentId, bookId);
      await removeBookCopy(parentId, childId, bookId, ticket);
    }
  };
  const getReviewedManifest = async () => {
    let fresh: OfflineReadingPackManifestDTO;
    try {
      fresh = structuredClone(
        await fetchManifestFn(childId, bookId, options.signal),
      );
    } catch (error) {
      // A rejected or malformed server response supersedes the old grant.
      // A timeout or a network outage says nothing about it.
      if (invalidatesOfflineCopy(error)) await removeCurrentCopy(true);
      throw error;
    }
    requireCurrentWrite(key, ticket);
    if (!(await reviewedManifest(fresh, parentId, childId, bookId))) {
      await removeCurrentCopy(true);
      throw new OfflinePackReviewError();
    }
    return fresh;
  };
  const manifest = await getReviewedManifest();
  const previous = await readPackRecord(parentId, childId, bookId);
  requireCurrentWrite(key, ticket);
  if (previous && !sameReviewedEdition(previous.manifest, manifest))
    await removeCurrentCopy();
  requireCurrentWrite(key, ticket);
  options.signal?.throwIfAborted();
  const edition = await recordReviewedEdition(
    parentId,
    bookId,
    before,
    manifest.context_sha256,
    manifest.visibility_scope,
    manifest.pages,
    () => bookWrites.get(key) === ticket && !options.signal?.aborted,
    manifest.manifest_version,
    manifest.review_scope,
  );
  const isPrivate = manifest.visibility_scope === "PARENT_PRIVATE";

  const pageImages: Record<string, Blob> = {};
  const pageTtsClips: Record<string, Blob> = {};
  const audioDigests = new Map<string, string>();
  let recheckAccess = false;
  const denied = () => {
    recheckAccess = true;
  };

  // Leave capacity for the open page and its audio on a small phone.
  // Never queue the remaining originals after cancellation or withdrawal.
  let nextPage = 0;
  const transfer = new AbortController();
  const relayAbort = () => transfer.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", relayAbort, { once: true });
  const checkTransfer = () => {
    options.signal?.throwIfAborted();
    transfer.signal.throwIfAborted();
    requireCurrentWrite(key, ticket);
    if (!hasCurrentEdition(parentId, bookId, edition))
      throw new DOMException("Edition changed", "AbortError");
  };
  const downloadPages = async () => {
    while (nextPage < manifest.pages.length) {
      checkTransfer();
      const page = manifest.pages[nextPage++];
      if (page.image_url) {
        const imgBlob = options.fetchBinary
          ? await options.fetchBinary(
              page.image_url,
              isPrivate,
              transfer.signal,
            )
          : await fetchReviewedPageBlob(
              bookId,
              page.page_id,
              page.page_revision_id,
              page.image_sha256,
              transfer.signal,
            );
        checkTransfer();
        if (imgBlob && imgBlob.size > 0) {
          pageImages[page.page_id] = imgBlob;
        }
      }
      if (
        page.tts_audio?.cached &&
        !page.tts_audio.inline_audio_base64 &&
        page.tts_audio.audio_url
      ) {
        checkTransfer();
        const ttsBlob = options.fetchBinary
          ? page.tts_audio.audio_sha256
            ? await options.fetchBinary(
                page.tts_audio.audio_url,
                true,
                transfer.signal,
              )
            : null
          : await fetchPageAudio(
              page.tts_audio.audio_url,
              transfer.signal,
              {
                path: `/offline/children/${encodeURIComponent(childId)}/books/${encodeURIComponent(bookId)}/pages/${encodeURIComponent(page.page_id)}/tts-audio`,
                revision: page.page_revision_id,
                acceptDigest: (digest) =>
                  audioDigests.set(page.page_id, digest),
              },
              denied,
            );
        if (ttsBlob && ttsBlob.size > 0) {
          pageTtsClips[page.page_id] = ttsBlob;
        }
      }
    }
  };
  try {
    await Promise.all(
      Array.from({ length: Math.min(3, manifest.pages.length) }, downloadPages),
    );
    checkTransfer();
  } catch (error) {
    transfer.abort();
    if (invalidatesOfflineCopy(error)) await removeCurrentCopy(true);
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", relayAbort);
  }

  requireCurrentWrite(key, ticket);
  if (recheckAccess) {
    // A missing optional clip and a revoked page can both return 404. Only a
    // fresh, matching manifest can authorize a text-only pack in that case.
    await removeCurrentCopy();
    if (!sameReviewedEdition(manifest, await getReviewedManifest())) {
      await removeCurrentCopy(true);
      throw new OfflinePackReviewError();
    }
  }
  options.signal?.throwIfAborted();
  return writeOfflineBookPack(
    {
      parentAccountId: parentId,
      childProfileId: childId,
      requireDurableStorage: options.requireDurableStorage,
      manifest: {
        ...manifest,
        pages: manifest.pages.map((page) => {
          const digest = audioDigests.get(page.page_id);
          if (!digest || !page.tts_audio) return page;
          if (
            page.tts_audio.audio_sha256 &&
            page.tts_audio.audio_sha256 !== digest
          )
            return { ...page, tts_audio: null };
          return {
            ...page,
            tts_audio: { ...page.tts_audio, audio_sha256: digest },
          };
        }),
      },
      pageImages,
      pageTtsClips,
    },
    ticket,
    edition,
  );
}

export async function downloadWeeklyReadingPlanPacks(
  options: DownloadWeeklyPlanPacksOptions,
): Promise<StoredOfflineBookPackSummary[]> {
  const uniqueBookIds = Array.from(
    new Set(options.bookIds.map((id) => id.trim()).filter(Boolean)),
  ).slice(0, MAX_WEEKLY_PLAN_OFFLINE_BOOKS);

  const summaries: StoredOfflineBookPackSummary[] = [];
  for (let idx = 0; idx < uniqueBookIds.length; idx += 1) {
    const bookId = uniqueBookIds[idx];
    if (options.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const summary = await downloadAndSaveOfflineBookPack({
      parentAccountId: options.parentAccountId,
      childProfileId: options.childProfileId,
      bookId,
      signal: options.signal,
      fetchManifest: options.fetchManifest,
      fetchBinary: options.fetchBinary,
      requireDurableStorage: options.requireDurableStorage,
    });
    summaries.push(summary);
    options.onProgress?.(idx + 1, uniqueBookIds.length, bookId);
  }
  return summaries;
}

export async function deleteOfflinePacksForAccount(
  parentAccountId?: string | null,
  childProfileId?: string | null,
): Promise<number> {
  const targetParent = parentAccountId?.trim() || null;
  const targetChild = childProfileId?.trim() || null;
  // A single-child deletion never changes the sibling's permission.
  if (!targetChild) forgetEditions(targetParent);
  const matchesKey = (key: string): boolean => {
    if (!targetParent) return true;
    const parentPrefix = `p:${encodeURIComponent(targetParent)}|`;
    if (!key.startsWith(parentPrefix)) return false;
    if (!targetChild) return true;
    return key.startsWith(
      `${parentPrefix}c:${encodeURIComponent(targetChild)}|`,
    );
  };

  let removedPacks = 0;
  for (const key of bookWrites.keys()) {
    if (matchesKey(key)) {
      bookWrites.delete(key);
      unavailableBooks.add(key);
    }
  }
  for (const key of Array.from(memoryPacks.keys())) {
    if (matchesKey(key)) {
      memoryPacks.delete(key);
      removedPacks += 1;
    }
  }
  for (const key of Array.from(memoryBlobs.keys())) {
    if (matchesKey(key)) {
      memoryBlobs.delete(key);
    }
  }
  for (const key of Array.from(memorySessions.keys())) {
    if (matchesKey(key)) {
      memorySessions.delete(key);
    }
  }

  if (typeof caches !== "undefined") {
    try {
      const cacheNames = await caches.keys();
      const expectedCachePrefix = targetParent
        ? targetChild
          ? `${OFFLINE_CACHE_STORAGE_PREFIX}${encodeURIComponent(targetParent)}:${encodeURIComponent(targetChild)}`
          : `${OFFLINE_CACHE_STORAGE_PREFIX}${encodeURIComponent(targetParent)}:`
        : OFFLINE_CACHE_STORAGE_PREFIX;
      await Promise.all(
        cacheNames
          .filter(
            (name) =>
              name === expectedCachePrefix ||
              name.startsWith(expectedCachePrefix),
          )
          .map((name) => caches.delete(name)),
      );
    } catch {
      // Ignore Cache Storage purge errors
    }
  }

  const db = await openOfflinePackDb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(
          [PACKS_STORE, BLOBS_STORE, SESSIONS_STORE],
          "readwrite",
        );
        tx.oncomplete = () => {
          safeCloseDb(db);
          resolve();
        };
        tx.onerror = () => {
          safeCloseDb(db);
          resolve();
        };
        if (!targetParent) {
          tx.objectStore(PACKS_STORE).clear();
          tx.objectStore(BLOBS_STORE).clear();
          tx.objectStore(SESSIONS_STORE).clear();
        } else {
          for (const storeName of [
            PACKS_STORE,
            BLOBS_STORE,
            SESSIONS_STORE,
          ] as const) {
            const store = tx.objectStore(storeName);
            const keysReq = store.getAllKeys();
            keysReq.onsuccess = () => {
              const keys = (keysReq.result as IDBValidKey[] | undefined) ?? [];
              for (const k of keys) {
                if (typeof k === "string" && matchesKey(k)) {
                  if (storeName === PACKS_STORE) removedPacks += 1;
                  store.delete(k);
                }
              }
            };
          }
        }
      } catch {
        safeCloseDb(db);
        resolve();
      }
    });
  }

  notifyListeners();
  return removedPacks;
}

export function resetOfflinePackStoreForTests(): void {
  bookWrites.clear();
  unavailableBooks.clear();
  memoryPacks.clear();
  memoryBlobs.clear();
  memorySessions.clear();
  notifyListeners();
}
