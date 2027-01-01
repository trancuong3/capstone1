import {
  durableStorageDouble,
  unavailableIdbOpen,
} from "@/test/fixtures/durable-offline-idb-fixture";
import fs from "node:fs";
import { createHash, webcrypto } from "node:crypto";
import path from "node:path";
import React from "react";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/components/i18n/i18n-provider";
import {
  OfflineOutboxStatusPill,
  OfflinePackControls,
} from "@/components/offline/offline-pack-controls";
import { BookPageViewer } from "@/components/reading/book-page-viewer";
import { ServiceError } from "@/lib/api/service-error";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "@/lib/api/cold-start-retry";
import {
  getCachedApiRead,
  resetAllApiCachesForTests,
  setApiReadCacheEnabled,
  setCachedApiRead,
} from "@/lib/api/read-cache";
import {
  clearUserCache,
  readUserCache,
  writeUserCache,
} from "@/lib/cache/user-query-cache";
import { wipeOfflineAccountData } from "@/lib/offline/offline-hygiene";
import { resolveOfflineReadingSessionFallback } from "@/lib/offline/offline-reading-bridge";
import {
  drainOfflineSessionOutbox,
  enqueueOfflineSessionEvent,
  enqueueOfflineSessionStart,
  getOfflineOutboxStatusSnapshot,
  installOfflineOutboxReconnectAutoDrain,
  listPendingOutboxEvents,
  resetOfflineOutboxForTests,
  type OfflineOutboxTransport,
} from "@/lib/offline/offline-session-outbox";
import {
  OFFLINE_CACHE_STORAGE_PREFIX,
  deleteOfflineBookPack,
  downloadAndSaveOfflineBookPack,
  downloadWeeklyReadingPlanPacks,
  getOfflineBookPack,
  getOfflinePageMediaBlob,
  listOfflineBookPacks,
  offlineReadingPackManifestSchema,
  releaseOfflineImages,
  resetOfflinePackStoreForTests,
  saveOfflineBookPack,
  saveOfflineSessionDescriptor,
  type OfflineReadingPackManifestDTO,
} from "@/lib/offline/reading-pack-store";
import { createSupabaseAuthService } from "@/lib/supabase/auth-service";
import { matchesReviewedBytes } from "@/lib/offline/review-proof";
import { viMessages } from "@/messages/vi";
import type { ReadingPlanDTO } from "@/types/reading-management";

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
  }),
}));

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: { access_token: "offline-pack-test-token" } },
        error: null,
      }),
    },
  }),
}));

vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
  getSupabasePublicConfig: () => ({
    url: "https://example.supabase.co",
    publishableKey: "sb_publishable_test",
  }),
}));

const PARENT_A = "11111111-1111-4111-8111-111111111111";
const CHILD_A1 = "aaaaaaaa-1111-4111-8111-111111111111";
const CHILD_A2 = "aaaaaaaa-2222-4222-8222-222222222222";
const PARENT_B = "22222222-2222-4222-8222-222222222222";
const CHILD_B1 = "bbbbbbbb-1111-4111-8111-111111111111";

function makeManifest(overrides: {
  parentId?: string;
  childId?: string;
  bookId?: string;
  title?: string;
  visibilityScope?: "CATALOG" | "PARENT_PRIVATE";
  inlineAudioBase64?: string | null;
}): OfflineReadingPackManifestDTO {
  const parentId = overrides.parentId ?? PARENT_A;
  const childId = overrides.childId ?? CHILD_A1;
  const bookId = overrides.bookId ?? "33333333-3333-4333-8333-333333333333";
  const pageId = "44444444-4444-4444-8444-444444444444";
  const revId = "55555555-5555-4555-8555-555555555555";
  const wordId = "66666666-6666-4666-8666-666666666666";

  return {
    manifest_version: 3,
    context_sha256: createHash("sha256")
      .update((overrides.title ?? "Chú Mèo Con Đi Học") + "\nNguyễn Nhật Ánh")
      .digest("hex"),
    parent_account_id: parentId,
    child_profile_id: childId,
    book_id: bookId,
    title: overrides.title ?? "Chú Mèo Con Đi Học",
    author: "Nguyễn Nhật Ánh",
    grade: 1,
    min_grade: 1,
    max_grade: 2,
    visibility_scope: overrides.visibilityScope ?? "CATALOG",
    cover_url: null,
    voice_id: "local_north_truc_ly",
    estimated_bytes: 180_000,
    tts_budget_bytes: 8 * 1024 * 1024,
    generated_at: "2026-11-28T07:00:00Z",
    pages: [
      {
        page_id: pageId,
        page_number: 1,
        page_revision_id: revId,
        width: 800,
        height: 1000,
        verified_text: "Mèo con đi học",
        text_sha256: createHash("sha256")
          .update("Mèo con đi học")
          .digest("hex"),
        words: ["Mèo", "con", "đi", "học"].map((text, i) => ({
          word_id: wordId.slice(0, -1) + i,
          word_index: i,
          line_index: 0,
          text,
          normalized_text: text.toLowerCase(),
          bbox: [0.1 + 0.2 * i, 0.2, 0.18, 0.06] as const,
        })),
        phonics_keyterms: ["mèo"],
        image_sha256: createHash("sha256")
          .update(Uint8Array.of(1, 2, 3))
          .digest("hex"),
        image_url: "https://cdn.example.test/p1.webp",
        tts_audio: {
          cached: Boolean(overrides.inlineAudioBase64),
          cache_scope:
            overrides.visibilityScope === "PARENT_PRIVATE"
              ? "PRIVATE"
              : "CATALOG",
          voice_id: "local_north_truc_ly",
          model_version: "vieneu-v3",
          speed: 1.0,
          audio_format: "audio/mpeg",
          byte_size: overrides.inlineAudioBase64 ? 16 : 0,
          duration_seconds: 1.4,
          audio_url: null,
          audio_sha256: overrides.inlineAudioBase64
            ? createHash("sha256")
                .update(Buffer.from(overrides.inlineAudioBase64, "base64"))
                .digest("hex")
            : null,
          inline_audio_base64: overrides.inlineAudioBase64 ?? null,
          word_timings: Array.from({ length: 4 }, (_, index) => ({
            index,
            start: index * 0.3,
            end: (index + 1) * 0.3,
          })),
        },
      },
    ],
  };
}

class MemoryCacheBucket {
  private readonly entries = new Map<string, Response>();

  async put(req: RequestInfo | URL, res: Response): Promise<void> {
    const key = typeof req === "string" ? req : req.toString();
    this.entries.set(key, res);
  }

  async keys(): Promise<readonly Request[]> {
    return Array.from(this.entries.keys()).map((u) => new Request(u));
  }

  async delete(req: RequestInfo | URL): Promise<boolean> {
    const key =
      req instanceof Request
        ? req.url
        : typeof req === "string"
          ? req
          : req.toString();
    return this.entries.delete(key);
  }
}

function installFakeCaches() {
  const buckets = new Map<string, MemoryCacheBucket>();
  const fakeCaches = {
    async open(name: string) {
      let bucket = buckets.get(name);
      if (!bucket) {
        bucket = new MemoryCacheBucket();
        buckets.set(name, bucket);
      }
      return bucket;
    },
    async keys() {
      return Array.from(buckets.keys());
    },
    async delete(name: string) {
      return buckets.delete(name);
    },
    _buckets: buckets,
  };
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    writable: true,
    value: fakeCaches,
  });
  return fakeCaches;
}

describe("Feature #8 Offline Reading Pack Store, Outbox & Logout Hygiene", () => {
  let fakeCaches: ReturnType<typeof installFakeCaches>;
  const originalOnLine = Object.getOwnPropertyDescriptor(
    window.navigator,
    "onLine",
  );

  const setNavigatorOnline = (online: boolean) => {
    Object.defineProperty(window.navigator, "onLine", {
      configurable: true,
      get: () => online,
    });
  };

  beforeEach(() => {
    vi.stubGlobal("crypto", webcrypto);
    resetOfflinePackStoreForTests();
    resetOfflineOutboxForTests();
    fakeCaches = installFakeCaches();
    setNavigatorOnline(true);
  });

  afterEach(() => {
    cleanup();
    resetAllApiCachesForTests();
    clearUserCache(PARENT_A);
    clearUserCache(PARENT_B);
    vi.unstubAllGlobals();
    resetOfflinePackStoreForTests();
    resetOfflineOutboxForTests();
    if (originalOnLine) {
      Object.defineProperty(window.navigator, "onLine", originalOnLine);
    }
  });

  it("never guesses a cached book, overrides a server response or crosses an approved range", async () => {
    const manifest = makeManifest({});
    const owner = { parentAccountId: PARENT_A, childProfileId: CHILD_A1 };
    const session = { ...owner, sessionId: "session-1" };
    const page = manifest.pages[0];
    const extra = {
      ...page,
      page_id: "p2",
      page_number: 2,
      page_revision_id: "r2",
    };
    await saveOfflineBookPack({
      ...owner,
      manifest: { ...manifest, pages: [page, extra] },
    });
    setNavigatorOnline(false);
    for (const hint of [
      {},
      { queryBookId: manifest.book_id },
      { initialPageId: page.page_id },
    ]) {
      expect(
        await resolveOfflineReadingSessionFallback({ ...session, ...hint }),
      ).toBeNull();
    }
    const binding = {
      ...session,
      clientSessionId: "88888888-8888-4888-8888-888888888888",
      bookId: manifest.book_id,
      child: {
        id: CHILD_A1,
        parent_id: PARENT_A,
        alias: "An",
        grade: 1 as const,
        settings: {},
        created_at: "2026-11-28T07:00:00Z",
      },
      startPageId: "p2",
      endPageId: "p2",
      currentPageId: "p2",
      pageRevisions: [{ page_id: "p2", page_revision_id: "r2" }],
    };
    await saveOfflineSessionDescriptor(binding);
    setNavigatorOnline(true);
    expect(await resolveOfflineReadingSessionFallback(session)).toBeNull();
    setNavigatorOnline(false);
    for (const bad of [
      { queryBookId: "another" },
      { initialPageId: page.page_id },
      { initialPageId: "missing" },
      { childProfileId: CHILD_A2 },
      { knownChild: { ...binding.child, parent_id: PARENT_B } },
    ]) {
      expect(
        await resolveOfflineReadingSessionFallback({ ...session, ...bad }),
      ).toBeNull();
    }
    const allowed = await resolveOfflineReadingSessionFallback(session);
    expect(allowed?.pageProgress.total_pages).toBe(1);
    expect(allowed?.currentPage.page_id).toBe("p2");
    await saveOfflineSessionDescriptor({
      ...binding,
      pageRevisions: [{ page_id: "p2", page_revision_id: "withdrawn" }],
    });
    expect(await resolveOfflineReadingSessionFallback(session)).toBeNull();
  });

  it("queues one unscored SESSION_START for repeated hydration of the same offline session, not another child or a genuinely new session", async () => {
    const manifest = makeManifest({});
    const owner = { parentAccountId: PARENT_A, childProfileId: CHILD_A1 };
    await saveOfflineBookPack({ ...owner, manifest });
    const child = {
      id: CHILD_A1,
      parent_id: PARENT_A,
      alias: "An",
      grade: 1 as const,
      settings: {},
      created_at: "2026-11-28T07:00:00Z",
    };
    const bind = async (clientSessionId: string) =>
      saveOfflineSessionDescriptor({
        ...owner,
        sessionId: `offline-${clientSessionId}`,
        clientSessionId,
        bookId: manifest.book_id,
        child,
        startPageId: null,
        endPageId: null,
        currentPageId: null,
      });
    const first = await bind("88888888-8888-4888-8888-888888888888");
    setNavigatorOnline(false);
    const hydrate = (sessionId: string) =>
      resolveOfflineReadingSessionFallback({ ...owner, sessionId });
    const copies = await Promise.all([
      hydrate(first.sessionId),
      hydrate(first.sessionId),
    ]);
    for (const result of copies) {
      expect(result?.context.clientSessionId).toBe(first.clientSessionId);
      expect(result?.completion.score).toBeNull();
    }
    const starts = await listPendingOutboxEvents(PARENT_A, CHILD_A1);
    // A StrictMode remount or a repeated load of the same descriptor is one
    // logical reading start. Assert the actual synthetic event/session IDs.
    expect(
      starts.map(({ payload }) => ({
        id: payload.client_event_id,
        session: payload.client_session_id,
        kind: payload.event_kind,
      })),
    ).toEqual([
      {
        id: expect.any(String),
        session: first.clientSessionId,
        kind: "SESSION_START",
      },
    ]);
    const preserved = starts[0]!.payload;
    expect(preserved).not.toHaveProperty("score");
    expect(preserved).not.toHaveProperty("initial_assessment");
    expect(preserved).not.toHaveProperty("transcript");
    await hydrate(first.sessionId);
    expect(
      (await listPendingOutboxEvents(PARENT_A, CHILD_A1)).map(
        (record) => record.payload,
      ),
    ).toEqual([preserved]);
    expect(
      await resolveOfflineReadingSessionFallback({
        ...owner,
        childProfileId: CHILD_A2,
        sessionId: first.sessionId,
      }),
    ).toBeNull();
    expect(await listPendingOutboxEvents(PARENT_A, CHILD_A2)).toEqual([]);
    const second = await bind("99999999-9999-4999-8999-999999999999");
    await hydrate(second.sessionId);
    const events = await listPendingOutboxEvents(PARENT_A, CHILD_A1);
    expect(
      events.map((record) => record.payload.client_session_id).sort(),
    ).toEqual([first.clientSessionId, second.clientSessionId].sort());
    expect(
      new Set(events.map((record) => record.payload.client_event_id)).size,
    ).toBe(2);
  });

  it("preserves an already pending legacy random SESSION_START for the same logical session", async () => {
    const manifest = makeManifest({});
    const owner = { parentAccountId: PARENT_A, childProfileId: CHILD_A1 };
    const clientSessionId = "88888888-8888-4888-8888-888888888888";
    const sessionId = `offline-${clientSessionId}`;
    await saveOfflineBookPack({ ...owner, manifest });
    await saveOfflineSessionDescriptor({
      ...owner,
      sessionId,
      clientSessionId,
      bookId: manifest.book_id,
      child: {
        id: CHILD_A1,
        parent_id: PARENT_A,
        alias: "An",
        grade: 1,
        settings: {},
        created_at: "2026-11-28T07:00:00Z",
      },
      startPageId: null,
      endPageId: null,
      currentPageId: null,
    });
    const old = await enqueueOfflineSessionEvent({
      ...owner,
      clientSessionId,
      bookId: manifest.book_id,
      pageId: manifest.pages[0]!.page_id,
      pageRevisionId: manifest.pages[0]!.page_revision_id,
      eventKind: "SESSION_START",
    });
    expect(old.payload.client_event_id).not.toBe(clientSessionId);
    setNavigatorOnline(false);
    expect(
      await resolveOfflineReadingSessionFallback({ ...owner, sessionId }),
    ).not.toBeNull();
    expect(
      (await listPendingOutboxEvents(PARENT_A, CHILD_A1)).map(
        (record) => record.payload,
      ),
    ).toEqual([old.payload]);
  });

  it("reuses a persisted start payload after memory reset and rejects a reused stable identity for another book", async () => {
    const durable = durableStorageDouble();
    vi.stubGlobal("indexedDB", {
      open: (name: string) =>
        name === "viread-offline-session-outbox-v1"
          ? durable.open()
          : unavailableIdbOpen(),
    });
    const first = {
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
      clientSessionId: "88888888-8888-4888-8888-888888888888",
      bookId: "33333333-3333-4333-8333-333333333333",
      pageId: "44444444-4444-4444-8444-444444444444",
      pageRevisionId: "55555555-5555-4555-8555-555555555555",
    };
    const saved = await enqueueOfflineSessionStart(first);
    expect(saved.payload.client_event_id).toBe(first.clientSessionId);
    resetOfflineOutboxForTests();
    const replay = await enqueueOfflineSessionStart({
      ...first,
      pageId: "44444444-4444-4444-8444-444444444445",
    });
    expect(replay.payload).toEqual(saved.payload);
    resetOfflineOutboxForTests();
    // Even the low-level enqueue cannot overwrite the same persistent ID.
    const repeated = await enqueueOfflineSessionEvent({
      ...first,
      clientEventId: first.clientSessionId,
      eventKind: "SESSION_START",
      occurredAt: "2026-12-25T00:00:00Z",
    });
    expect(repeated.payload).toEqual(saved.payload);
    await expect(
      enqueueOfflineSessionStart({ ...first, bookId: "other-book" }),
    ).rejects.toThrow("OUTBOX_EVENT_SCOPE_MISMATCH");
    expect(
      (await listPendingOutboxEvents(PARENT_A, CHILD_A1)).map(
        (record) => record.payload,
      ),
    ).toEqual([saved.payload]);
    expect(await listPendingOutboxEvents(PARENT_A, CHILD_A2)).toEqual([]);
  });

  it("blocks missing, altered and reordered words and ambiguous pages before downloading media", async () => {
    const manifest = makeManifest({});
    const page = manifest.pages[0];
    const fetchBinary = vi.fn();
    for (const pages of [
      [{ ...page, image_sha256: "" }],
      [{ ...page, image_sha256: "a".repeat(63) }],
      [{ ...page, image_sha256: "g".repeat(64) }],
      [{ ...page, text_sha256: "" }],
      [{ ...page, text_sha256: "a".repeat(64) }],
      [
        {
          ...page,
          verified_text: "Méo con đi học",
          words: page.words.map((word, i) =>
            i ? word : { ...word, text: "Méo" },
          ),
        },
      ],
      [{ ...page, words: page.words.slice(0, 3) }],
      [{ ...page, verified_text: "Méo con đi học" }],
      [{ ...page, words: [...page.words].reverse() }],
      [page, { ...page, page_number: 2, page_revision_id: "other" }],
      [page, { ...page, page_id: "other", page_number: 2 }],
      [page, { ...page, page_id: "other", page_revision_id: "other" }],
      [
        {
          ...page,
          tts_audio: { ...page.tts_audio!, cache_scope: "PRIVATE" as const },
        },
      ],
    ]) {
      await expect(
        downloadAndSaveOfflineBookPack({
          parentAccountId: PARENT_A,
          childProfileId: CHILD_A1,
          bookId: manifest.book_id,
          fetchManifest: async () => ({ ...manifest, pages }),
          fetchBinary,
        }),
      ).rejects.toThrow();
    }
    expect(fetchBinary).not.toHaveBeenCalled();
    expect(await listOfflineBookPacks(PARENT_A, CHILD_A1)).toHaveLength(0);
  });

  it.each(["CATALOG", "PARENT_PRIVATE"] as const)(
    "only shows locally verified image bytes in a %s pack, never an unchecked URL",
    async (visibilityScope) => {
      const manifest = makeManifest({ visibilityScope });
      const page = manifest.pages[0];
      const args = [PARENT_A, CHILD_A1, manifest.book_id] as const;
      const owner = { parentAccountId: PARENT_A, childProfileId: CHILD_A1 };
      await expect(
        saveOfflineBookPack({
          ...owner,
          manifest,
          pageImages: { [page.page_id]: Uint8Array.of(1, 2, 4) },
        }),
      ).rejects.toThrow();
      expect(await getOfflineBookPack(...args)).toBeNull();
      expect(await fakeCaches.keys()).toEqual([]);
      await saveOfflineBookPack({
        ...owner,
        manifest: {
          ...manifest,
          cover_url: "https://cdn.example.test/temporary",
        },
      });
      const textOnly = await getOfflineBookPack(...args);
      expect(textOnly?.pages[0].text).toBe(page.verified_text);
      expect(textOnly?.pages[0].image_url).toBeNull();
      expect(textOnly?.book.cover_url).toBeNull();
      expect(textOnly?.manifest.pages[0].image_url).toBeNull();
      await saveOfflineBookPack({
        ...owner,
        manifest,
        pageImages: { [page.page_id]: Uint8Array.of(1, 2, 3) },
      });
      vi.stubGlobal("crypto", {});
      expect(
        await getOfflinePageMediaBlob(
          ...args,
          page.page_id,
          "image",
          page.page_revision_id,
        ),
      ).toBeNull();
      // Without SHA-256 the device cannot verify either text or pixels.
      expect(await getOfflineBookPack(...args)).toBeNull();
      expect(await listOfflineBookPacks(PARENT_A, CHILD_A1)).toEqual([]);
    },
  );

  it("keeps the approved Vietnamese text isolated from later changes to the input or returned manifest", async () => {
    const manifest = makeManifest({});
    const args = [PARENT_A, CHILD_A1, manifest.book_id] as const;
    const save = saveOfflineBookPack({
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
      manifest,
    });
    const replaceText = (copy: OfflineReadingPackManifestDTO) => {
      Object.assign(copy.pages[0], { verified_text: "Méo con đi học" });
      Object.assign(copy.pages[0].words[0], { text: "Méo" });
    };
    replaceText(manifest);
    await save;
    const pack = await getOfflineBookPack(...args);
    expect(pack?.pages[0].text).toBe("Mèo con đi học");
    replaceText(pack!.manifest);
    const fresh = await getOfflineBookPack(...args);
    expect(fresh?.pages[0].words[0].text).toBe("Mèo");
    expect(fresh?.pages[0].text).toBe("Mèo con đi học");
  });

  function originalResponse(
    page: OfflineReadingPackManifestDTO["pages"][number],
  ) {
    return new Response(Uint8Array.of(1, 2, 3), {
      headers: {
        "Content-Type": "image/webp",
        "X-ViRead-Page-Revision": page.page_revision_id,
        "X-ViRead-Image-SHA256": page.image_sha256,
      },
    });
  }

  it.each(["CATALOG", "PARENT_PRIVATE"] as const)(
    "uses only the configured API and exact book, page and revision for offline images in %s",
    async (visibilityScope) => {
      const manifest = makeManifest({ visibilityScope });
      const page = manifest.pages[0];
      const route = `/books/catalog/${manifest.book_id}/pages/${page.page_id}/image?revision_id=${page.page_revision_id}`;
      const fetchMedia = vi.fn<typeof fetch>(async () =>
        originalResponse(page),
      );
      vi.stubGlobal("fetch", fetchMedia);
      const sources = [
        route,
        "https://cdn.example.test" + route,
        "http://127.0.0.1:9999" + route,
        "https://cdn.example.test/books/my-books/private/p1.webp",
        "/books/my-books/private/p1.webp",
      ];
      for (const image_url of sources) {
        await downloadAndSaveOfflineBookPack({
          parentAccountId: PARENT_A,
          childProfileId: CHILD_A1,
          bookId: manifest.book_id,
          fetchManifest: async () => ({
            ...manifest,
            pages: [{ ...page, image_url }],
          }),
        });
      }
      expect(fetchMedia).toHaveBeenCalledTimes(sources.length);
      for (const [url, options] of fetchMedia.mock.calls) {
        expect(url).toBe("http://127.0.0.1:8000" + route);
        expect(new Headers(options?.headers).has("Authorization")).toBe(true);
        expect(options).toMatchObject({
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
          referrerPolicy: "no-referrer",
        });
      }
    },
  );

  it.each([
    "denied",
    "old revision",
    "changed bytes",
    "wrong reviewed image",
  ] as const)(
    "immediately retires an offline edition after a protected image is %s",
    async (reason) => {
      const manifest = makeManifest({ visibilityScope: "PARENT_PRIVATE" });
      const page = manifest.pages[0];
      const owner = { parentAccountId: PARENT_A, childProfileId: CHILD_A1 };
      await saveOfflineBookPack({ ...owner, manifest });
      await saveOfflineBookPack({
        ...owner,
        childProfileId: CHILD_A2,
        manifest: { ...manifest, child_profile_id: CHILD_A2 },
      });
      const route = `/books/catalog/${manifest.book_id}/pages/${page.page_id}/image?revision_id=${page.page_revision_id}`;
      const fetchManifest = vi.fn(async () => ({
        ...manifest,
        pages: [{ ...page, image_url: route }],
      }));
      const fetchMedia = vi.fn(async () => {
        if (reason === "denied") return new Response(null, { status: 404 });
        const res = originalResponse(page);
        if (reason === "old revision")
          res.headers.set("X-ViRead-Page-Revision", "other");
        if (reason === "changed bytes")
          return new Response(Uint8Array.of(9, 8), { headers: res.headers });
        if (reason === "wrong reviewed image") {
          res.headers.set(
            "X-ViRead-Image-SHA256",
            createHash("sha256").update(Uint8Array.of(9, 8)).digest("hex"),
          );
          return new Response(Uint8Array.of(9, 8), { headers: res.headers });
        }
        return res;
      });
      vi.stubGlobal("fetch", fetchMedia);
      await expect(
        downloadAndSaveOfflineBookPack({
          ...owner,
          bookId: manifest.book_id,
          fetchManifest,
        }),
      ).rejects.toThrow();
      expect(fetchManifest).toHaveBeenCalledOnce();
      expect(fetchMedia).toHaveBeenCalledOnce();
      for (const id of [CHILD_A1, CHILD_A2])
        expect(
          await getOfflineBookPack(PARENT_A, id, manifest.book_id),
        ).toBeNull();
    },
  );

  it("limits concurrent downloads in a long book and stops issuing requests when it is cancelled", async () => {
    const manifest = makeManifest({});
    const pages = Array.from({ length: 16 }, (_, index) => ({
      ...manifest.pages[0],
      page_number: index + 1,
      page_id: crypto.randomUUID(),
      page_revision_id: crypto.randomUUID(),
    }));
    const controller = new AbortController();
    let active = 0,
      peak = 0,
      calls = 0;
    const options = {
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
      bookId: manifest.book_id,
      fetchManifest: async () => ({ ...manifest, pages }),
      fetchBinary: async () => {
        calls++;
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active--;
        return null;
      },
    };
    await downloadAndSaveOfflineBookPack(options);
    expect(calls).toBe(pages.length);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
    calls = 0;
    await expect(
      downloadAndSaveOfflineBookPack({
        ...options,
        signal: controller.signal,
        fetchBinary: async () => {
          calls++;
          await Promise.resolve();
          controller.abort();
          return null;
        },
      }),
    ).rejects.toThrow();
    expect(calls).toBeLessThanOrEqual(3);
  });
  it("renders only the verified local original for this family, child, book and revision", async () => {
    const manifest = makeManifest({ visibilityScope: "PARENT_PRIVATE" });
    const parent = { parentAccountId: PARENT_A, childProfileId: CHILD_A1 };
    const saved = manifest.pages[0];
    await saveOfflineBookPack({
      ...parent,
      manifest,
      pageImages: { [saved.page_id]: Uint8Array.of(1, 2, 3) },
    });
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:local-checked");
    URL.revokeObjectURL = vi.fn();
    try {
      const pack = await getOfflineBookPack(
        PARENT_A,
        CHILD_A1,
        manifest.book_id,
      );
      const page = pack!.pages[0];
      expect(page.image_url).toBe("blob:local-checked");
      const props = {
        ownerId: PARENT_A,
        childId: CHILD_A1,
        bookId: manifest.book_id,
        currentWordId: null,
        readingMode: "ORIGINAL" as const,
        page,
      };
      const { container, unmount } = render(
        React.createElement(BookPageViewer, props),
      );
      expect(
        container.querySelector("[data-page-image-probe]"),
      ).toHaveAttribute("src", "blob:local-checked");
      unmount();
      for (const extra of [
        { ownerId: PARENT_B },
        { childId: CHILD_A2 },
        { bookId: "other" },
        { page: { ...page, page_revision_id: "old" } },
        { page: { ...page, image_url: "blob:foreign" } },
      ]) {
        const view = render(
          React.createElement(BookPageViewer, { ...props, ...extra }),
        );
        expect(view.container.querySelector("img")).toBeNull();
        view.unmount();
      }
      releaseOfflineImages(pack!.pages);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:local-checked");
      const closed = render(React.createElement(BookPageViewer, props));
      expect(closed.container.querySelector("img")).toBeNull();
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });

  it("checks the exact byte window without making a second full page copy", async () => {
    const storage = Uint8Array.of(88, 1, 2, 3, 99);
    const page = storage.subarray(1, 4);
    const digest = createHash("sha256").update(page).digest("hex");
    const copy = vi.spyOn(page, "slice");
    try {
      const check = matchesReviewedBytes(page, digest);
      // Web Crypto takes a synchronous snapshot of this view. Neither the
      // prefix nor a later write may influence that in-flight decision.
      storage[1] = 7;
      expect(await check).toBe(true);
      expect(await matchesReviewedBytes(page, digest)).toBe(false);
      expect(await matchesReviewedBytes(storage, digest)).toBe(false);
      expect(copy).not.toHaveBeenCalled();
    } finally {
      copy.mockRestore();
    }
  });

  it("does not save an active document as a page even if the bytes match", async () => {
    const manifest = makeManifest({ visibilityScope: "PARENT_PRIVATE" });
    const page = manifest.pages[0];
    const photo = new Blob([Uint8Array.of(1, 2, 3)], { type: "image/svg+xml" });
    await expect(
      saveOfflineBookPack({
        parentAccountId: PARENT_A,
        childProfileId: CHILD_A1,
        manifest,
        pageImages: { [page.page_id]: photo },
      }),
    ).rejects.toThrow(/image/i);
    expect(
      await getOfflinePageMediaBlob(
        PARENT_A,
        CHILD_A1,
        manifest.book_id,
        page.page_id,
        "image",
        page.page_revision_id,
      ),
    ).toBeNull();
  });

  it("rejects a legacy version 2 download without dropping pending reading progress", async () => {
    const storage = durableStorageDouble();
    vi.stubGlobal("indexedDB", {
      open: (name: string) =>
        name === "viread-offline-session-outbox-v1"
          ? storage.open()
          : unavailableIdbOpen(),
    });
    const manifest = makeManifest({ visibilityScope: "PARENT_PRIVATE" });
    const first = manifest.pages[0];
    const owner = { parentAccountId: PARENT_A, childProfileId: CHILD_A1 };
    const pending = await enqueueOfflineSessionStart({
      ...owner,
      clientSessionId: "88888888-8888-4888-8888-888888888888",
      bookId: manifest.book_id,
      pageId: first.page_id,
      pageRevisionId: first.page_revision_id,
    });
    const legacy = { ...manifest, manifest_version: 2 };
    const fetchBinary = vi.fn();
    await expect(
      saveOfflineBookPack({ ...owner, manifest: legacy }),
    ).rejects.toThrow();
    await expect(
      downloadAndSaveOfflineBookPack({
        ...owner,
        bookId: manifest.book_id,
        fetchManifest: async () => legacy,
        fetchBinary,
      }),
    ).rejects.toThrow();
    expect(fetchBinary).not.toHaveBeenCalled();
    resetOfflineOutboxForTests();
    expect(
      (await listPendingOutboxEvents(PARENT_A, CHILD_A1)).map(
        (item) => item.payload,
      ),
    ).toEqual([pending.payload]);
  });

  it("refuses pre-review packs and never plays media from a previous revision", async () => {
    const manifest = makeManifest({ visibilityScope: "PARENT_PRIVATE" });
    const owner = { parentAccountId: PARENT_A, childProfileId: CHILD_A1 };
    const page = manifest.pages[0];
    const args = [PARENT_A, CHILD_A1, manifest.book_id, page.page_id] as const;
    expect(
      offlineReadingPackManifestSchema.safeParse({
        ...manifest,
        manifest_version: 1,
      }).success,
    ).toBe(false);
    await expect(
      saveOfflineBookPack({
        ...owner,
        manifest: { ...manifest, manifest_version: 1 },
      }),
    ).rejects.toThrow();
    expect(
      await getOfflinePageMediaBlob(...args, "image", page.page_revision_id),
    ).toBeNull();
    await saveOfflineBookPack({
      ...owner,
      manifest: {
        ...manifest,
        pages: [
          {
            ...page,
            tts_audio: {
              ...page.tts_audio!,
              cached: true,
              byte_size: 2,
              audio_sha256: createHash("sha256")
                .update(Uint8Array.of(4, 5))
                .digest("hex"),
            },
          },
        ],
      },
      pageImages: { [page.page_id]: new Uint8Array([1, 2, 3]) },
      pageTtsClips: { [page.page_id]: new Uint8Array([4, 5]) },
    });
    expect(
      (await getOfflinePageMediaBlob(...args, "image", page.page_revision_id))
        ?.size,
    ).toBe(3);
    expect(
      await getOfflinePageMediaBlob(...args, "tts", "another-revision"),
    ).toBeNull();
    expect(
      (await getOfflinePageMediaBlob(...args, "tts", page.page_revision_id))
        ?.size,
    ).toBe(2);
    await saveOfflineBookPack({
      ...owner,
      manifest: {
        ...manifest,
        pages: [{ ...page, page_revision_id: "new", tts_audio: null }],
      },
    });
    expect(await getOfflinePageMediaBlob(...args, "image", "new")).toBeNull();
    expect(await getOfflinePageMediaBlob(...args, "tts", "new")).toBeNull();
  });

  it("refuses a changed title or author even with intact reviewed page words", async () => {
    const original = makeManifest({});
    for (const patch of [
      { title: "Khác" },
      { author: "Khác" },
      { context_sha256: "" },
    ]) {
      await expect(
        saveOfflineBookPack({
          parentAccountId: PARENT_A,
          childProfileId: CHILD_A1,
          manifest: { ...original, ...patch },
        }),
      ).rejects.toThrow();
    }
  });

  it("drops unbound or altered clips and timings without losing the reviewed words", async () => {
    const owner = { parentAccountId: PARENT_A, childProfileId: CHILD_A1 };
    const manifest = makeManifest({
      inlineAudioBase64: Buffer.from("ID3-private-clip").toString("base64"),
    });
    const page = manifest.pages[0];
    const args = [PARENT_A, CHILD_A1, manifest.book_id] as const;
    for (const patch of [
      { audio_sha256: null },
      { audio_sha256: "0".repeat(64) },
      { cached: false },
      { inline_audio_base64: "not base64!" },
      { inline_audio_base64: Buffer.from("ID3-other-clip").toString("base64") },
    ]) {
      const result = await saveOfflineBookPack({
        ...owner,
        manifest: {
          ...manifest,
          pages: [{ ...page, tts_audio: { ...page.tts_audio!, ...patch } }],
        },
      });
      expect(result.hasCachedTts).toBe(false);
      const loaded = await getOfflineBookPack(...args);
      expect(loaded?.pages[0].text).toBe(page.verified_text);
      expect(loaded?.pages[0].tts_word_timings).toBeNull();
      expect(
        await getOfflinePageMediaBlob(
          ...args,
          page.page_id,
          "tts",
          page.page_revision_id,
        ),
      ).toBeNull();
    }
    const altered = await saveOfflineBookPack({
      ...owner,
      manifest,
      pageTtsClips: { [page.page_id]: Uint8Array.of(7, 8, 9) },
    });
    expect(altered.hasCachedTts).toBe(false);
  });

  it("only trusts audio bytes and revision headers from the exact authenticated page URL", async () => {
    const manifest = makeManifest({});
    const page = manifest.pages[0];
    const args = [PARENT_A, CHILD_A1, manifest.book_id] as const;
    const url = `/offline/children/${CHILD_A1}/books/${manifest.book_id}/pages/${page.page_id}/tts-audio?page_revision_id=${page.page_revision_id}`;
    const bytes = Uint8Array.of(73, 68, 51, 4, 0, 1);
    const digest = createHash("sha256").update(bytes).digest("hex");
    for (const [path, rev, sha, ok] of [
      [url, page.page_revision_id, digest, true],
      [url, "old", digest, false],
      [url, page.page_revision_id, "e".repeat(64), false],
      [url, page.page_revision_id, "", false],
      ["https://cdn.example.test" + url, page.page_revision_id, digest, false],
      [url.replace(CHILD_A1, CHILD_A2), page.page_revision_id, digest, false],
      [
        url.replace(page.page_revision_id, "obsolete"),
        page.page_revision_id,
        digest,
        false,
      ],
    ] as const) {
      const fetchAudio = vi.fn<typeof fetch>(
        async () =>
          new Response(bytes, {
            headers: {
              "Content-Type": "audio/mpeg",
              "X-ViRead-Audio-SHA256": sha,
              "X-ViRead-Page-Revision": rev,
            },
          }),
      );
      vi.stubGlobal("fetch", fetchAudio);
      const result = await downloadAndSaveOfflineBookPack({
        parentAccountId: PARENT_A,
        childProfileId: CHILD_A1,
        bookId: manifest.book_id,
        fetchManifest: async () => ({
          ...manifest,
          pages: [
            {
              ...page,
              image_url: null,
              tts_audio: { ...page.tts_audio!, cached: true, audio_url: path },
            },
          ],
        }),
      });
      expect(result.hasCachedTts).toBe(ok);
      const clip = await getOfflinePageMediaBlob(
        ...args,
        page.page_id,
        "tts",
        page.page_revision_id,
      );
      expect(clip?.size ?? 0).toBe(ok ? bytes.length : 0);
      if (path !== url) expect(fetchAudio).not.toHaveBeenCalled();
      else
        expect(
          new Headers(fetchAudio.mock.calls[0][1]?.headers).has(
            "Authorization",
          ),
        ).toBe(true);
    }
  });

  it("removes obsolete audio from the book mirror when the same revision returns text only", async () => {
    const owner = { parentAccountId: PARENT_A, childProfileId: CHILD_A1 };
    const manifest = makeManifest({
      inlineAudioBase64: Buffer.from("ID3-private-clip").toString("base64"),
    });
    const page = manifest.pages[0];
    await saveOfflineBookPack({ ...owner, manifest });
    const bucket = await fakeCaches.open((await fakeCaches.keys())[0]);
    expect((await bucket.keys())[0].url).toContain(page.page_revision_id);
    await saveOfflineBookPack({ ...owner, manifest: makeManifest({}) });
    expect(await bucket.keys()).toEqual([]);
    const loaded = await getOfflineBookPack(
      PARENT_A,
      CHILD_A1,
      manifest.book_id,
    );
    expect(loaded?.pages[0].tts_word_timings).toBeNull();
    expect(loaded?.summary.hasCachedTts).toBe(false);
  });

  it.each([401, 403, 404, 409, 410, 0, 503])(
    "handles manifest status %i for the withdrawn edition only, preserving other books",
    async (status) => {
      const manifest = makeManifest({});
      const owner = { parentAccountId: PARENT_A, childProfileId: CHILD_A1 };
      await saveOfflineBookPack({ ...owner, manifest });
      await saveOfflineBookPack({
        ...owner,
        childProfileId: CHILD_A2,
        manifest: makeManifest({ childId: CHILD_A2 }),
      });
      await saveOfflineBookPack({
        ...owner,
        childProfileId: CHILD_A2,
        manifest: makeManifest({
          childId: CHILD_A2,
          bookId: "independent-book",
        }),
      });
      const error = new ServiceError({
        status,
        code:
          status === 0
            ? "NETWORK_ERROR"
            : status === 401
              ? "AUTH_REQUIRED"
              : "CONTENT_INACTIVE",
        message: "unavailable",
        request_id: "test",
        retryable: status === 0 || status >= 500,
      });
      await expect(
        downloadAndSaveOfflineBookPack({
          ...owner,
          bookId: manifest.book_id,
          fetchManifest: async () => {
            throw error;
          },
        }),
      ).rejects.toBe(error);
      const keep = status === 0 || status >= 500;
      expect(
        Boolean(await getOfflineBookPack(PARENT_A, CHILD_A1, manifest.book_id)),
      ).toBe(keep);
      expect(await listOfflineBookPacks(PARENT_A, CHILD_A1)).toHaveLength(
        keep ? 1 : 0,
      );
      // CONTENT_INACTIVE concerns the book itself. Switching profiles must
      // not reopen it, even if a sibling previously downloaded it.
      expect(
        Boolean(await getOfflineBookPack(PARENT_A, CHILD_A2, manifest.book_id)),
      ).toBe(keep);
      expect(
        await getOfflineBookPack(PARENT_A, CHILD_A2, "independent-book"),
      ).toBeTruthy();
      expect(await listOfflineBookPacks(PARENT_A, CHILD_A2)).toHaveLength(
        keep ? 2 : 1,
      );
    },
  );

  it("deleting a local download leaves the sibling's edition available", async () => {
    const manifest = makeManifest({});
    for (const childProfileId of [CHILD_A1, CHILD_A2]) {
      await saveOfflineBookPack({
        parentAccountId: PARENT_A,
        childProfileId,
        manifest: makeManifest({ childId: childProfileId }),
      });
    }
    await deleteOfflineBookPack(PARENT_A, CHILD_A1, manifest.book_id);
    expect(
      await getOfflineBookPack(PARENT_A, CHILD_A1, manifest.book_id),
    ).toBeNull();
    expect(
      await getOfflineBookPack(PARENT_A, CHILD_A2, manifest.book_id),
    ).toBeTruthy();
  });

  it("quarantines invalid proof and superseded editions before fetching replacement images", async () => {
    const manifest = makeManifest({});
    const page = manifest.pages[0];
    const owner = { parentAccountId: PARENT_A, childProfileId: CHILD_A1 };
    for (const update of [
      { text_sha256: "e".repeat(64) },
      { page_revision_id: "replacement" },
    ]) {
      await saveOfflineBookPack({ ...owner, manifest });
      const fetchBinary = vi.fn(async () => {
        expect(
          await getOfflineBookPack(PARENT_A, CHILD_A1, manifest.book_id),
        ).toBeNull();
        return new Blob([Uint8Array.of(9, 9)], { type: "image/png" });
      });
      await expect(
        downloadAndSaveOfflineBookPack({
          ...owner,
          bookId: manifest.book_id,
          fetchManifest: async () => ({
            ...manifest,
            pages: [{ ...page, ...update }],
          }),
          fetchBinary,
        }),
      ).rejects.toThrow();
      expect(fetchBinary).toHaveBeenCalledTimes(
        "page_revision_id" in update ? 1 : 0,
      );
      expect(
        await getOfflineBookPack(PARENT_A, CHILD_A1, manifest.book_id),
      ).toBeNull();
    }
  });

  it.each([401, 404])(
    "rechecks a protected clip after HTTP %i and never writes the first manifest after revocation",
    async (status) => {
      const manifest = makeManifest({ visibilityScope: "PARENT_PRIVATE" });
      const page = manifest.pages[0];
      const owner = {
        parentAccountId: PARENT_A,
        childProfileId: CHILD_A1,
        bookId: manifest.book_id,
      };
      const initial = {
        ...manifest,
        pages: [
          {
            ...page,
            image_url: null,
            tts_audio: {
              ...page.tts_audio!,
              cached: true,
              audio_url: `/offline/children/${CHILD_A1}/books/${manifest.book_id}/pages/${page.page_id}/tts-audio?page_revision_id=${page.page_revision_id}`,
            },
          },
        ],
      };
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(null, { status })),
      );
      const immutable = vi.fn().mockResolvedValue(initial);
      const stored = await downloadAndSaveOfflineBookPack({
        ...owner,
        fetchManifest: immutable,
      });
      expect(immutable).toHaveBeenCalledTimes(2);
      expect(stored.hasCachedTts).toBe(false);
      const denied = new ServiceError({
        status: 409,
        code: "CONTENT_INACTIVE",
        message: "inactive",
        request_id: "",
        retryable: false,
      });
      const revoked = vi
        .fn()
        .mockResolvedValueOnce(initial)
        .mockRejectedValueOnce(denied);
      await expect(
        downloadAndSaveOfflineBookPack({ ...owner, fetchManifest: revoked }),
      ).rejects.toBe(denied);
      expect(
        await getOfflineBookPack(PARENT_A, CHILD_A1, manifest.book_id),
      ).toBeNull();
    },
  );

  it("never restores a revoked book when an older download finishes late", async () => {
    const manifest = makeManifest({});
    const owner = {
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
      bookId: manifest.book_id,
    };
    let finish!: (value: OfflineReadingPackManifestDTO) => void;
    const pending = new Promise<OfflineReadingPackManifestDTO>((resolve) => {
      finish = resolve;
    });
    const earlier = downloadAndSaveOfflineBookPack({
      ...owner,
      fetchManifest: () => pending,
      fetchBinary: async () => null,
    });
    await expect(
      downloadAndSaveOfflineBookPack({
        ...owner,
        fetchManifest: async () => ({ ...manifest, pages: [] }),
      }),
    ).rejects.toThrow();
    finish(manifest);
    await expect(earlier).rejects.toThrow();
    expect(await listOfflineBookPacks(PARENT_A, CHILD_A1)).toEqual([]);
  });

  it("strictly isolates packs, images, and PRIVATE TTS clips by (parent, child) partition", async () => {
    const inlineAudioB64 = Buffer.from("ID3-private-clip").toString("base64");
    const privManifest = makeManifest({
      parentId: PARENT_A,
      childId: CHILD_A1,
      bookId: "77777777-7777-4777-8777-777777777777",
      title: "Sách Riêng Của Bé An",
      visibilityScope: "PARENT_PRIVATE",
      inlineAudioBase64: inlineAudioB64,
    });

    const summary = await saveOfflineBookPack({
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
      manifest: privManifest,
      pageImages: {
        [privManifest.pages[0].page_id]: new Uint8Array([1, 2, 3]),
      },
    });

    expect(summary.visibilityScope).toBe("PARENT_PRIVATE");
    expect(summary.hasCachedTts).toBe(true);

    // PARENT_PRIVATE packs MUST NEVER enter Cache Storage
    expect(await fakeCaches.keys()).toEqual([]);

    // Owner (PARENT_A, CHILD_A1) can load pack & binary TTS/image blobs
    const loadedOwner = await getOfflineBookPack(
      PARENT_A,
      CHILD_A1,
      privManifest.book_id,
    );
    expect(loadedOwner?.book.title).toBe("Sách Riêng Của Bé An");
    expect(loadedOwner?.pages[0].text).toBe("Mèo con đi học");

    const ttsBlob = await getOfflinePageMediaBlob(
      PARENT_A,
      CHILD_A1,
      privManifest.book_id,
      privManifest.pages[0].page_id,
      "tts",
      privManifest.pages[0].page_revision_id,
    );
    expect(ttsBlob).not.toBeNull();
    expect(ttsBlob?.size).toBe(16);

    // Sibling child (PARENT_A, CHILD_A2) and another parent (PARENT_B, CHILD_B1) see ZERO data
    expect(
      await getOfflineBookPack(PARENT_A, CHILD_A2, privManifest.book_id),
    ).toBeNull();
    expect(
      await getOfflineBookPack(PARENT_B, CHILD_B1, privManifest.book_id),
    ).toBeNull();
    expect(await listOfflineBookPacks(PARENT_B, CHILD_B1)).toEqual([]);

    // Cross-parent write of PARENT_A's manifest into PARENT_B's partition is blocked
    await expect(
      saveOfflineBookPack({
        parentAccountId: PARENT_B,
        childProfileId: CHILD_B1,
        manifest: privManifest,
      }),
    ).rejects.toThrow(/Cross-parent offline pack write blocked/i);
  });

  it("saves, loads, deletes single & weekly plan packs (capped at 3 books) and hydrates offline session", async () => {
    const downloadedIds: string[] = [];
    const summaries = await downloadWeeklyReadingPlanPacks({
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
      bookIds: ["book-1", "book-2", "book-3", "book-4", "book-5"],
      fetchManifest: async (childId, bookId) => {
        downloadedIds.push(bookId);
        return makeManifest({
          parentId: PARENT_A,
          childId,
          bookId,
          title: `Sách ${bookId}`,
          visibilityScope: "CATALOG",
        });
      },
      fetchBinary: async () =>
        new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" }),
    });

    // Weekly plan download is strictly bounded to at most 3 books
    expect(downloadedIds).toEqual(["book-1", "book-2", "book-3"]);
    expect(summaries).toHaveLength(3);
    expect(await fakeCaches.keys()).toEqual([
      `${OFFLINE_CACHE_STORAGE_PREFIX}${encodeURIComponent(PARENT_A)}:${encodeURIComponent(CHILD_A1)}`,
    ]);

    // Save offline session descriptor & verify Airplane Mode bootstrap
    setNavigatorOnline(false);
    await saveOfflineSessionDescriptor({
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
      sessionId: "offline-session-abc",
      clientSessionId: "88888888-8888-4888-8888-888888888888",
      bookId: "book-2",
      child: {
        id: CHILD_A1,
        parent_id: PARENT_A,
        alias: "Bé An",
        grade: 1,
        settings: {},
        created_at: "2026-11-28T07:00:00Z",
      },
      startPageId: null,
      endPageId: null,
      currentPageId: null,
    });

    const bootstrap = await resolveOfflineReadingSessionFallback({
      sessionId: "offline-session-abc",
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
    });
    expect(bootstrap).not.toBeNull();
    expect(bootstrap?.book.title).toBe("Sách book-2");
    expect(bootstrap?.currentPage.text).toBe("Mèo con đi học");

    // Delete single pack removes only book-2
    const deleted = await deleteOfflineBookPack(PARENT_A, CHILD_A1, "book-2");
    expect(deleted).toBe(true);
    expect(await getOfflineBookPack(PARENT_A, CHILD_A1, "book-2")).toBeNull();
    expect(
      (await listOfflineBookPacks(PARENT_A, CHILD_A1))
        .map((p) => p.bookId)
        .sort(),
    ).toEqual(["book-1", "book-3"]);
  });

  it("keeps assisted evidence separate from an unanswered word in the offline outbox", async () => {
    setNavigatorOnline(false);
    const scope = {
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
      clientSessionId: "99999999-9999-4999-8999-999999999999",
      bookId: "33333333-3333-4333-8333-333333333333",
      pageId: "44444444-4444-4444-8444-444444444444",
      pageRevisionId: "55555555-5555-4555-8555-555555555555",
    };
    const evidence = [
      {
        word_id: "16000000-0000-4000-8000-000000000001",
        status: "UNCERTAIN",
        assisted: true,
      },
      { word_id: "16000000-0000-4000-8000-000000000002", status: "UNCERTAIN" },
    ] as const;
    const event = await enqueueOfflineSessionEvent({
      ...scope,
      eventKind: "PAGE_READ",
      transcript: "giấy",
      initialAssessment: evidence,
    });
    expect(event.payload.initial_assessment).toEqual(evidence);
    const queued = await listPendingOutboxEvents(PARENT_A, CHILD_A1);
    expect(queued).toHaveLength(1);
    expect(queued[0].payload.initial_assessment).toEqual(evidence);
    expect(await listPendingOutboxEvents(PARENT_B, CHILD_B1)).toHaveLength(0);
  });

  it("queues offline attempts per partition and auto-drains with Idempotency-Key on reconnect", async () => {
    setNavigatorOnline(false);
    const sessionUuid = "99999999-9999-4999-8999-999999999999";

    const evA = await enqueueOfflineSessionEvent({
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
      clientSessionId: sessionUuid,
      bookId: "33333333-3333-4333-8333-333333333333",
      pageId: "44444444-4444-4444-8444-444444444444",
      pageRevisionId: "55555555-5555-4555-8555-555555555555",
      eventKind: "WORD_ATTEMPT",
      wordText: "Mèo",
      transcript: "mèo",
      isCorrect: true,
    });
    await enqueueOfflineSessionEvent({
      parentAccountId: PARENT_B,
      childProfileId: CHILD_B1,
      clientSessionId: "abababab-abab-4bab-8bab-abababababab",
      bookId: "33333333-3333-4333-8333-333333333333",
      pageId: "44444444-4444-4444-8444-444444444444",
      pageRevisionId: "55555555-5555-4555-8555-555555555555",
      eventKind: "SESSION_FINISH",
      score: 95,
    });

    expect(evA.payload.client_event_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(await listPendingOutboxEvents(PARENT_A, CHILD_A1)).toHaveLength(1);
    expect(await listPendingOutboxEvents(PARENT_B, CHILD_B1)).toHaveLength(1);
    expect(getOfflineOutboxStatusSnapshot(PARENT_A, CHILD_A1).state).toBe(
      "pending",
    );

    const transportCalls: Array<{
      childId: string;
      count: number;
      idemKey: string;
    }> = [];
    const mockTransportImpl: OfflineOutboxTransport = async (
      childId,
      events,
      idemKey,
    ) => {
      transportCalls.push({ childId, count: events.length, idemKey });
      return {
        child_id: childId,
        batch_idempotency_key: idemKey,
        total_received: events.length,
        applied_count: events.length,
        deduplicated_count: 0,
        reconciled_stale_count: 0,
        session_ids: [sessionUuid],
        results: events.map((e) => ({
          client_event_id: e.client_event_id,
          client_session_id: e.client_session_id,
          server_session_id: sessionUuid,
          applied: true,
          deduplicated: false,
          stale_revision_reconciled: false,
        })),
      };
    };
    const mockTransport: OfflineOutboxTransport = vi.fn(mockTransportImpl);

    const cleanupAutoDrain = installOfflineOutboxReconnectAutoDrain(
      () => ({ parentAccountId: PARENT_A, childProfileId: CHILD_A1 }),
      mockTransport,
    );

    // Reconnect triggers auto-drain for active (PARENT_A, CHILD_A1)
    setNavigatorOnline(true);
    window.dispatchEvent(new Event("online"));

    await waitFor(async () => {
      expect(await listPendingOutboxEvents(PARENT_A, CHILD_A1)).toHaveLength(0);
    });
    expect(transportCalls).toHaveLength(1);
    expect(transportCalls[0].childId).toBe(CHILD_A1);
    expect(transportCalls[0].idemKey).toContain("outbox:");
    expect(getOfflineOutboxStatusSnapshot(PARENT_A, CHILD_A1).state).toBe(
      "synced",
    );
    // PARENT_B's partition remains untouched until PARENT_B drains
    expect(await listPendingOutboxEvents(PARENT_B, CHILD_B1)).toHaveLength(1);

    cleanupAutoDrain();
  });

  it("drains a finish queued while the earlier page is still uploading", async () => {
    const scope = { parentAccountId: PARENT_A, childProfileId: CHILD_A1 };
    const common = {
      ...scope,
      clientSessionId: "99999999-9999-4999-8999-999999999999",
      bookId: "33333333-3333-4333-8333-333333333333",
      pageId: "44444444-4444-4444-8444-444444444444",
      pageRevisionId: "55555555-5555-4555-8555-555555555555",
    };
    await enqueueOfflineSessionEvent({
      ...common,
      eventKind: "PAGE_READ",
      transcript: "Bé đọc",
    });
    let releaseFirst!: () => void;
    const firstResponse = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const sent: string[] = [];
    const transport: OfflineOutboxTransport = async (childId, events) => {
      sent.push(...events.map((e) => e.event_kind));
      if (sent.length === 1) await firstResponse;
      return {
        child_id: childId,
        total_received: events.length,
        applied_count: events.length,
        deduplicated_count: 0,
        reconciled_stale_count: 0,
        session_ids: [common.clientSessionId],
        results: events.map((e) => ({
          client_event_id: e.client_event_id,
          client_session_id: e.client_session_id,
          server_session_id: common.clientSessionId,
          applied: true,
          deduplicated: false,
          stale_revision_reconciled: false,
        })),
      };
    };
    const draining = drainOfflineSessionOutbox({ ...scope, transport });
    await waitFor(() => expect(sent).toEqual(["PAGE_READ"]));
    await enqueueOfflineSessionEvent({
      ...common,
      eventKind: "SESSION_FINISH",
    });
    const finishing = drainOfflineSessionOutbox({ ...scope, transport });
    releaseFirst();
    await draining;
    await finishing;
    expect(sent).toEqual(["PAGE_READ", "SESSION_FINISH"]);
    expect(await listPendingOutboxEvents(PARENT_A, CHILD_A1)).toHaveLength(0);
  });

  it.each(["headers", "body"])(
    "releases a stalled offline sync (%s) without losing its queued event",
    async (phase) => {
      const scope = { parentAccountId: PARENT_A, childProfileId: CHILD_A1 };
      const pending = await enqueueOfflineSessionEvent({
        ...scope,
        clientSessionId: "99999999-9999-4999-8999-999999999999",
        bookId: "33333333-3333-4333-8333-333333333333",
        pageId: "44444444-4444-4444-8444-444444444444",
        pageRevisionId: "55555555-5555-4555-8555-555555555555",
        eventKind: "SESSION_FINISH",
      });
      const acknowledgement = {
        child_id: CHILD_A1,
        total_received: 1,
        applied_count: 0,
        deduplicated_count: 1,
        reconciled_stale_count: 0,
        session_ids: ["server-session"],
        results: [
          {
            client_event_id: pending.payload.client_event_id,
            client_session_id: pending.payload.client_session_id,
            server_session_id: "server-session",
            applied: false,
            deduplicated: true,
            stale_revision_reconciled: false,
          },
        ],
      };
      const response = () => new Response(JSON.stringify(acknowledgement));
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const firstResponse = response();
      if (phase === "body") {
        vi.spyOn(firstResponse, "json").mockImplementation(async () => {
          await blocked;
          return acknowledgement;
        });
      }
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(async () => {
          if (phase === "headers") await blocked;
          return firstResponse;
        })
        .mockImplementationOnce(async () => response());
      vi.stubGlobal("fetch", fetchMock);
      vi.useFakeTimers();
      const first = drainOfflineSessionOutbox(scope).then(
        () => null,
        (error: unknown) => error,
      );
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(getOfflineOutboxStatusSnapshot(PARENT_A, CHILD_A1).state).toBe(
          "syncing",
        );
        render(React.createElement(OfflineOutboxStatusPill, scope));
        const pill = screen.getByTestId("offline-outbox-status-pill");
        expect(pill).toHaveAttribute("data-sync-state", "syncing");
        expect(within(pill).queryByRole("button")).not.toBeInTheDocument();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS - 1);
        });
        expect(pill).toHaveAttribute("data-sync-state", "syncing");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2);
        });
        expect(
          getOfflineOutboxStatusSnapshot(PARENT_A, CHILD_A1),
        ).toMatchObject({
          state: "error",
          pendingCount: 1,
        });
        expect(pill).toHaveAttribute("data-sync-state", "error");
        expect(within(pill).getByRole("button")).toBeInTheDocument();
        expect(await first).toMatchObject({ name: "TimeoutError" });
        expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
        expect(await listPendingOutboxEvents(PARENT_A, CHILD_A1)).toEqual([
          pending,
        ]);

        // The first request may have reached the server. Retry the identical
        // event and idempotency key and remove it only after deduplication is confirmed.
        await act(async () => {
          await expect(drainOfflineSessionOutbox(scope)).resolves.toMatchObject(
            {
              deduplicated_count: 1,
            },
          );
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[1][1]?.body).toBe(
          fetchMock.mock.calls[0][1]?.body,
        );
        const idempotencyKey = new Headers(
          fetchMock.mock.calls[0][1]?.headers,
        ).get("Idempotency-Key");
        expect(idempotencyKey).toMatch(/^outbox:/);
        expect(
          new Headers(fetchMock.mock.calls[1][1]?.headers).get(
            "Idempotency-Key",
          ),
        ).toBe(idempotencyKey);
        expect(await listPendingOutboxEvents(PARENT_A, CHILD_A1)).toHaveLength(
          0,
        );
        expect(pill).toHaveAttribute("data-sync-state", "synced");
        const finalStatus = getOfflineOutboxStatusSnapshot(PARENT_A, CHILD_A1);
        expect(finalStatus.state).toBe("synced");
        // A late response from the aborted transport must not affect the retry.
        release();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getOfflineOutboxStatusSnapshot(PARENT_A, CHILD_A1)).toEqual(
          finalStatus,
        );
      } finally {
        cleanup();
        release();
        await first;
        vi.useRealTimers();
      }
    },
  );

  it("does not confirm a durable offline save if browser storage is unavailable", async () => {
    vi.stubGlobal("indexedDB", undefined);
    try {
      await expect(
        enqueueOfflineSessionEvent({
          parentAccountId: PARENT_A,
          childProfileId: CHILD_A1,
          clientSessionId: "99999999-9999-4999-8999-999999999999",
          bookId: "33333333-3333-4333-8333-333333333333",
          pageId: "44444444-4444-4444-8444-444444444444",
          pageRevisionId: "55555555-5555-4555-8555-555555555555",
          eventKind: "SESSION_FINISH",
          requirePersistence: true,
        }),
      ).rejects.toThrow("OUTBOX_STORAGE_UNAVAILABLE");
      expect(await listPendingOutboxEvents(PARENT_A, CHILD_A1)).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["applied", "deduplicated", "partial"])(
    "refreshes history and progress only for acknowledged offline work (%s)",
    async (reply) => {
      const scope = { parentAccountId: PARENT_A, childProfileId: CHILD_A1 };
      const reading = {
        ...scope,
        clientSessionId: "99999999-9999-4999-8999-999999999999",
        bookId: "33333333-3333-4333-8333-333333333333",
        pageId: "44444444-4444-4444-8444-444444444444",
        pageRevisionId: "55555555-5555-4555-8555-555555555555",
      };
      const finish = await enqueueOfflineSessionEvent({
        ...reading,
        eventKind: "SESSION_FINISH",
      });
      const pending =
        reply === "partial"
          ? await enqueueOfflineSessionEvent({
              ...reading,
              clientSessionId: CHILD_A1,
              eventKind: "SESSION_START",
            })
          : null;
      setApiReadCacheEnabled(true);
      const historyKey = `session-history:${CHILD_A1}:p2`;
      writeUserCache(PARENT_A, historyKey, "old sessions");
      writeUserCache(PARENT_B, historyKey, "other account");
      const paths = [
        `/system/progress/${CHILD_A1}`,
        `/system/progress/${CHILD_A1}/periods`,
        `/reading/history?child_id=${CHILD_A1}`,
        "/profiles/dashboard-summary",
        `/system/difficult-words/${CHILD_A1}`,
      ];
      for (const path of [...paths, "/books"])
        setCachedApiRead(path, "test", "before");
      const drain = drainOfflineSessionOutbox({
        ...scope,
        transport: async () => ({
          child_id: CHILD_A1,
          total_received: pending ? 2 : 1,
          applied_count: reply === "deduplicated" ? 0 : 1,
          deduplicated_count: reply === "deduplicated" ? 1 : 0,
          reconciled_stale_count: 0,
          session_ids: ["server-session"],
          results: [
            {
              client_event_id: finish.payload.client_event_id,
              client_session_id: finish.payload.client_session_id,
              server_session_id: "server-session",
              applied: reply !== "deduplicated",
              deduplicated: reply === "deduplicated",
              stale_revision_reconciled: false,
            },
          ],
        }),
      });
      if (pending)
        await expect(drain).rejects.toThrow("OUTBOX_SYNC_UNCONFIRMED");
      else await drain;
      expect(await listPendingOutboxEvents(PARENT_A, CHILD_A1)).toEqual(
        pending ? [pending] : [],
      );
      for (const path of paths)
        expect(getCachedApiRead(path, "test")).toBeUndefined();
      expect(getCachedApiRead("/books", "test")).toBe("before");
      expect(readUserCache(PARENT_A, historyKey)).toBeNull();
      expect(readUserCache(PARENT_B, historyKey)).toBe("other account");
    },
  );

  it.each(["empty", "other-child", "other-session"])(
    "keeps a page until its own save is acknowledged (%s)",
    async (reply) => {
      setApiReadCacheEnabled(true);
      setCachedApiRead("/sessions", "test", "before");
      const scope = { parentAccountId: PARENT_A, childProfileId: CHILD_A1 };
      const page = await enqueueOfflineSessionEvent({
        ...scope,
        clientSessionId: "99999999-9999-4999-8999-999999999999",
        bookId: "33333333-3333-4333-8333-333333333333",
        pageId: "44444444-4444-4444-8444-444444444444",
        pageRevisionId: "55555555-5555-4555-8555-555555555555",
        eventKind: "PAGE_READ",
        transcript: "Bé đọc",
      });
      await expect(
        drainOfflineSessionOutbox({
          ...scope,
          transport: async () => ({
            child_id: reply === "other-child" ? CHILD_B1 : CHILD_A1,
            total_received: 1,
            applied_count: 0,
            deduplicated_count: 0,
            reconciled_stale_count: 0,
            session_ids: [],
            results:
              reply === "empty"
                ? []
                : [
                    {
                      client_event_id: page.payload.client_event_id,
                      client_session_id:
                        reply === "other-session"
                          ? "another-session"
                          : page.payload.client_session_id,
                      server_session_id: "server-session",
                      applied: true,
                      deduplicated: false,
                      stale_revision_reconciled: false,
                    },
                  ],
          }),
        }),
      ).rejects.toThrow("OUTBOX_SYNC_UNCONFIRMED");
      expect(await listPendingOutboxEvents(PARENT_A, CHILD_A1)).toEqual([page]);
      expect(getCachedApiRead("/sessions", "test")).toBe("before");
    },
  );

  it("completely purges offline packs, Cache Storage, and outbox on logout and inactive profile", async () => {
    await saveOfflineBookPack({
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
      manifest: makeManifest({ parentId: PARENT_A, childId: CHILD_A1 }),
      pageImages: {
        "44444444-4444-4444-8444-444444444444": new Uint8Array([1, 2, 3]),
      },
    });
    await enqueueOfflineSessionEvent({
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
      clientSessionId: "99999999-9999-4999-8999-999999999999",
      bookId: "33333333-3333-4333-8333-333333333333",
      pageId: "44444444-4444-4444-8444-444444444444",
      pageRevisionId: "55555555-5555-4555-8555-555555555555",
    });

    expect(await listOfflineBookPacks(PARENT_A, CHILD_A1)).toHaveLength(1);
    expect(await listPendingOutboxEvents(PARENT_A, CHILD_A1)).toHaveLength(1);
    expect((await fakeCaches.keys()).length).toBeGreaterThan(0);

    // Sign out through Supabase AuthService -> triggers wipeOfflineAccountData()
    const signOutSpy = vi.fn().mockResolvedValue({ error: null });
    const fakeSupabase = {
      auth: {
        signOut: signOutSpy,
        getUser: vi.fn().mockResolvedValue({
          data: { user: { id: PARENT_A } },
          error: null,
        }),
      },
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            maybeSingle: vi.fn().mockResolvedValue({
              data: { role: "parent", active: 0 }, // Inactive account!
              error: null,
            }),
          }),
        }),
      })),
    };
    const authService = createSupabaseAuthService(fakeSupabase as never);
    await authService.signOut();

    expect(signOutSpy).toHaveBeenCalled();
    expect(
      Object.keys(localStorage).some((key) =>
        key.startsWith("viread:offline-edition:"),
      ),
    ).toBe(false);
    expect(await listOfflineBookPacks(PARENT_A, CHILD_A1)).toEqual([]);
    expect(await listPendingOutboxEvents(PARENT_A, CHILD_A1)).toEqual([]);
    expect(await fakeCaches.keys()).toEqual([]);

    // Repopulate and verify inactive profile detection (`active === 0`) also purges offline data
    await saveOfflineBookPack({
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
      manifest: makeManifest({ parentId: PARENT_A, childId: CHILD_A1 }),
    });
    expect(await listOfflineBookPacks(PARENT_A, CHILD_A1)).toHaveLength(1);

    await expect(authService.getCurrentRole()).rejects.toThrow();
    await waitFor(async () => {
      expect(await listOfflineBookPacks(PARENT_A, CHILD_A1)).toEqual([]);
    });

    // Direct wipe helper verification
    const directRes = await wipeOfflineAccountData({ reason: "logout" });
    expect(directRes.reason).toBe("logout");
  });

  it("renders OfflinePackControls (single & weekly-plan), sync pill, delete button, and CSP-safe sw.js", async () => {
    const user = userEvent.setup();
    const manifest = makeManifest({
      parentId: PARENT_A,
      childId: CHILD_A1,
      bookId: "book-ui-1",
    });

    const openOffline = vi.fn();
    const plans: ReadingPlanDTO[] = [
      {
        id: "plan-1",
        child_id: CHILD_A1,
        book_id: "book-ui-1",
        book_title: "Chú Mèo Con Đi Học",
        title: "Kế hoạch tuần 1",
        target_minutes: 15,
        weekdays: [0, 2, 4],
        starts_on: "2026-11-24",
        ends_on: null,
        timezone: "Asia/Ho_Chi_Minh",
        status: "ACTIVE",
        scheduled_days_this_week: 3,
        completed_days_this_week: 1,
        progress_percent: 33,
        completed_at: null,
        created_at: "2026-11-24T00:00:00Z",
        updated_at: "2026-11-24T00:00:00Z",
      },
    ];

    await enqueueOfflineSessionEvent({
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
      clientSessionId: "99999999-9999-4999-8999-999999999999",
      bookId: "book-ui-1",
      pageId: manifest.pages[0].page_id,
      pageRevisionId: manifest.pages[0].page_revision_id,
    });

    // Interactive UI now requires durable storage; use a fixture transaction,
    // not the intentional memory-only fallback exercised by the other tests.
    const durable = durableStorageDouble();
    vi.stubGlobal("indexedDB", {
      open: (name: string) =>
        name === "viread-offline-reading-packs-v1"
          ? durable.open()
          : unavailableIdbOpen(),
    });
    vi.stubGlobal("IDBKeyRange", {
      bound: (lower: string, upper: string) => ({ lower, upper }),
    });

    const i18nProps: React.ComponentProps<typeof I18nProvider> = {
      initialLocale: "vi",
      initialMessages: viMessages,
      children: React.createElement(
        "div",
        null,
        React.createElement(OfflinePackControls, {
          bookId: "book-ui-1",
          onOpenOffline: openOffline,
          parentAccountId: PARENT_A,
          childProfileId: CHILD_A1,
          fetchManifest: async () => manifest,
          fetchBinary: async () => null,
        }),
        React.createElement(OfflinePackControls, {
          mode: "weekly-plan",
          plans,
          parentAccountId: PARENT_A,
          childProfileId: CHILD_A1,
          fetchManifest: async () => manifest,
          fetchBinary: async () => null,
        }),
      ),
    };
    render(React.createElement(I18nProvider, i18nProps));

    expect(
      screen.getByRole("button", { name: /Tải gói luyện đọc ngoại tuyến/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Tải gói đọc tuần này/i }),
    ).toBeInTheDocument();
    expect(
      screen.getAllByTestId("offline-wasm-stt-status").length,
    ).toBeGreaterThan(0);
    expect(
      screen.getAllByTestId("offline-outbox-status-pill")[0],
    ).toHaveTextContent(/Chờ mạng để đồng bộ/i);

    await user.click(
      screen.getByRole("button", { name: /Tải gói luyện đọc ngoại tuyến/i }),
    );

    await waitFor(() => {
      expect(
        screen.getAllByTestId("offline-pack-delete-btn").length,
      ).toBeGreaterThan(0);
    });

    // After losing connectivity the existing view must receive a fully
    // resolvable session, without the router requesting a new page.
    setNavigatorOnline(false);
    window.dispatchEvent(new Event("offline"));
    await user.click(await screen.findByTestId("offline-pack-open-reader-btn"));
    await waitFor(() => expect(openOffline).toHaveBeenCalledTimes(1));
    const offline = openOffline.mock.calls[0][0];
    expect(offline).toMatchObject({
      sessionId: expect.stringMatching(/^offline-/),
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
      bookId: "book-ui-1",
    });
    const bootstrap = await resolveOfflineReadingSessionFallback({
      sessionId: offline.sessionId,
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
    });
    expect(bootstrap?.currentPage.page_id).toBe(manifest.pages[0].page_id);
    setNavigatorOnline(true);
    window.dispatchEvent(new Event("online"));

    // Drain outbox -> pill updates to "Đã đồng bộ xong"
    await drainOfflineSessionOutbox({
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
      transport: async (cid, events, idemKey) => ({
        child_id: cid,
        batch_idempotency_key: idemKey,
        total_received: events.length,
        applied_count: events.length,
        deduplicated_count: 0,
        reconciled_stale_count: 0,
        session_ids: ["99999999-9999-4999-8999-999999999999"],
        results: events.map((e) => ({
          client_event_id: e.client_event_id,
          client_session_id: e.client_session_id,
          server_session_id: "99999999-9999-4999-8999-999999999999",
          applied: true,
          deduplicated: false,
          stale_revision_reconciled: false,
        })),
      }),
    });

    await waitFor(() => {
      expect(
        screen.getAllByTestId("offline-outbox-status-pill")[0],
      ).toHaveTextContent("Đã đồng bộ xong");
    });

    // Delete pack via button
    await user.click(screen.getAllByTestId("offline-pack-delete-btn")[0]);
    await waitFor(async () => {
      expect(await listOfflineBookPacks(PARENT_A, CHILD_A1)).toEqual([]);
    });

    // Verify CSP-safe Service Worker file
    const swPath = path.resolve(process.cwd(), "public", "sw.js");
    const swSource = fs.readFileSync(swPath, "utf-8");
    expect(swSource).not.toContain("eval(");
    expect(swSource).toContain("/books/my-books");
    expect(swSource).toContain("VIREAD_PURGE_ACCOUNT_CACHE");
  });

  it("validates CATALOG and PARENT_PRIVATE manifests via offlineReadingPackManifestSchema and defaultFetchManifest", async () => {
    const catalogBookId = "88888888-1111-4111-8111-222222222222";
    const catalogManifest = makeManifest({
      parentId: PARENT_A,
      childId: CHILD_A1,
      bookId: catalogBookId,
      visibilityScope: "CATALOG",
    });
    const privateManifest = makeManifest({
      parentId: PARENT_A,
      childId: CHILD_A1,
      bookId: "88888888-2222-4222-8222-333333333333",
      visibilityScope: "PARENT_PRIVATE",
    });

    expect(
      offlineReadingPackManifestSchema.parse(catalogManifest).visibility_scope,
    ).toBe("CATALOG");
    expect(
      offlineReadingPackManifestSchema.parse(privateManifest).visibility_scope,
    ).toBe("PARENT_PRIVATE");
    expect(
      offlineReadingPackManifestSchema.safeParse({
        ...catalogManifest,
        visibility_scope: "PUBLIC",
      }).success,
    ).toBe(false);

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (
        url.pathname ===
        `/offline/children/${CHILD_A1}/books/${catalogBookId}/pack-manifest`
      ) {
        return Response.json(catalogManifest);
      }
      throw new Error(`Unexpected fetch URL: ${url.toString()}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const savedSummary = await downloadAndSaveOfflineBookPack({
      parentAccountId: PARENT_A,
      childProfileId: CHILD_A1,
      bookId: catalogBookId,
      fetchBinary: async () => null,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(savedSummary.bookId).toBe(catalogBookId);
    expect(savedSummary.visibilityScope).toBe("CATALOG");
  });
});
