import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/api/api-client";
import {
  getApiActorGeneration,
  resetApiReadCacheForActorSwitch,
} from "@/lib/api/read-cache";
import { ServiceError } from "@/lib/api/service-error";
import * as offline from "@/lib/offline/offline-reading-pack";
import {
  createQuietPageReader,
  loadQuietBookStart,
  loadQuietReadingPages,
  type QuietReadingSelection,
} from "@/lib/reading/quiet-reading";
import {
  bookFixture,
  childFixture,
  pagePreviewFixture,
  TEST_WORD_ID,
} from "@/test/fixtures/report-data-fixture";

function selection(): QuietReadingSelection {
  return {
    book: { ...bookFixture, visibility_scope: "PARENT_PRIVATE" },
    ownerId: childFixture.parent_id,
    actorGeneration: getApiActorGeneration(),
    range: [pagePreviewFixture],
  };
}

function stored(): offline.StoredOfflineReadingPack {
  return {
    key: "test",
    userId: childFixture.parent_id,
    bookId: bookFixture.id,
    savedAt: "2026-12-01",
    cachedAudioByPageId: {
      [pagePreviewFixture.page_id]: "data:audio/mpeg;base64,AAAA",
    },
    pack: {
      pack_version: 1,
      generated_at: "2026-12-01",
      book: {
        book_id: bookFixture.id,
        title: "Vườn nhà",
        visibility_scope: "PARENT_PRIVATE",
        min_grade: 1,
        max_grade: 3,
        page_count: 1,
      },
      pages: [
        {
          page_id: pagePreviewFixture.page_id,
          page_number: pagePreviewFixture.page_number,
          page_revision_id: pagePreviewFixture.current_verified_revision_id,
          text: "Học.",
          width: 500,
          height: 800,
          confidence: null,
          image_url: "https://media.invalid/book.jpg",
          tts_audio_url: "https://media.invalid/voice.mp3",
          words: [
            {
              word_id: TEST_WORD_ID,
              text: "Học.",
              word_index: 0,
              line_index: 0,
              bbox: [0.1, 0.1, 0.3, 0.1],
            },
          ],
        },
      ],
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function catalog() {
  const item = selection();
  const page = item.range[0];
  return {
    ...item,
    book: { ...item.book, visibility_scope: "CATALOG" as const },
    range: [
      { ...page, page_id: TEST_WORD_ID, page_number: page.page_number - 1 },
      page,
    ],
  };
}

function publicPack() {
  const { pack } = stored();
  return {
    ...pack,
    book: { ...pack.book, visibility_scope: "CATALOG" as const },
  };
}

describe("opening a book from its cover", () => {
  const open = (signal = new AbortController().signal) =>
    loadQuietBookStart(selection(), signal);
  const ref = () => selection().range[0];

  it("reads the first page once, strips media and keeps the remaining page references", async () => {
    const next = {
      ...ref(),
      page_id: TEST_WORD_ID,
      page_number: ref().page_number + 1,
    };
    const request = vi.spyOn(api, "requestApi").mockResolvedValue({
      pack: stored().pack,
      page_refs: [ref(), next],
    });
    const { initialPages, range } = await open();
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][0]).toBe(
      `/reading/books/${bookFixture.id}/quiet-start`,
    );
    expect(request.mock.calls[0][3]).toMatchObject({
      bypassCache: true,
      maxRetries: 0,
    });
    expect(range).toHaveLength(2);
    expect(initialPages.size).toBe(1);
    const page = initialPages.get(ref().page_id);
    expect(page?.text).toBe("Học.");
    expect(page).not.toHaveProperty("image_url");
    expect(page).not.toHaveProperty("tts_audio_url");
  });

  it("refuses missing pages, duplicates, wrong revisions, extra text and cross-family responses", async () => {
    const request = vi.spyOn(api, "requestApi");
    const { pack } = stored();
    for (const response of [
      { pack, page_refs: [] },
      {
        pack,
        page_refs: [ref(), { ...ref(), page_number: ref().page_number + 1 }],
      },
      {
        pack,
        page_refs: [
          ref(),
          {
            ...ref(),
            page_id: TEST_WORD_ID,
            page_number: ref().page_number + 2,
          },
        ],
      },
      {
        pack,
        page_refs: [{ ...ref(), current_verified_revision_id: TEST_WORD_ID }],
      },
      {
        pack: { ...pack, pages: [...pack.pages, ...pack.pages] },
        page_refs: [ref()],
      },
      { pack: publicPack(), page_refs: [ref()] },
      {
        pack: { ...pack, book: { ...pack.book, book_id: TEST_WORD_ID } },
        page_refs: [ref()],
      },
    ]) {
      request.mockResolvedValueOnce(response);
      await expect(open()).rejects.toThrow();
    }
  });

  it("does not fetch or guess a revision from a saved book without a connection or account", async () => {
    const request = vi.spyOn(api, "requestApi");
    const saved = vi.spyOn(offline, "getStoredOfflineReadingPack");
    await expect(
      loadQuietBookStart(
        { ...selection(), ownerId: null },
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await expect(open()).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce({ pack: stored().pack, page_refs: [ref()] });
    const retry = await loadQuietBookStart(
      selection(),
      new AbortController().signal,
      true,
    );
    expect(retry.initialPages.size).toBe(1);
    expect(request).toHaveBeenCalledOnce();
    expect(saved).not.toHaveBeenCalled();
  });

  it("never reuses saved text on a denial, abort or account change", async () => {
    const copy = vi.spyOn(offline, "getStoredOfflineReadingPack");
    const request = vi
      .spyOn(api, "requestApi")
      .mockRejectedValueOnce(new Error("Denied"));
    await expect(open()).rejects.toThrow("Denied");
    for (const switchActor of [true, false]) {
      const controller = new AbortController();
      request.mockResolvedValueOnce({
        pack: stored().pack,
        page_refs: [ref()],
      });
      const pending = open(controller.signal);
      if (switchActor) resetApiReadCacheForActorSwitch();
      else controller.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    }
    expect(copy).not.toHaveBeenCalled();
  });
});

describe("limited next-page preparation", () => {
  it("waits for intent and joins exactly one verified text request, even before it finishes", async () => {
    const request = vi.spyOn(api, "requestApi").mockResolvedValue(publicPack());
    const reader = createQuietPageReader(catalog());
    expect(request).not.toHaveBeenCalled();
    reader.prepareAfter(0);
    reader.prepareAfter(0);
    expect(request).toHaveBeenCalledOnce();
    const pages = await reader.read(1, new AbortController().signal);
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][0]).toContain("text_only=true");
    expect(request.mock.calls[0][0]).toContain(
      pagePreviewFixture.current_verified_revision_id,
    );
    expect(pages.get(pagePreviewFixture.page_id)?.text).toBe("Học.");
    expect(pages.get(pagePreviewFixture.page_id)).not.toHaveProperty(
      "image_url",
    );
    expect(pages.get(pagePreviewFixture.page_id)).not.toHaveProperty(
      "tts_audio_url",
    );
    reader.prepareAfter(1);
    expect(request).toHaveBeenCalledOnce();
  });

  it("does not speculate for private, missing-scope, offline, slow, hidden, anonymous or stale readers", () => {
    const request = vi.spyOn(api, "requestApi").mockResolvedValue(publicPack());
    const copy = vi.spyOn(offline, "getStoredOfflineReadingPack");
    const allowed = catalog();
    const { book } = allowed;
    for (const visibility_scope of ["PARENT_PRIVATE", undefined] as const) {
      createQuietPageReader({
        ...allowed,
        book: { ...book, visibility_scope },
      }).prepareAfter(0);
    }
    createQuietPageReader({ ...allowed, ownerId: null }).prepareAfter(0);
    const reader = createQuietPageReader(allowed);
    reader.prepareAfter(-1);
    reader.prepareAfter(1);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    reader.prepareAfter(0);
    hidden.mockReturnValue(false);
    for (const connection of [
      { saveData: true },
      { effectiveType: "slow-2g" },
      { effectiveType: "2g" },
      { effectiveType: "3g" },
    ]) {
      vi.stubGlobal("navigator", { onLine: true, connection });
      reader.prepareAfter(0);
    }
    vi.stubGlobal("navigator", { onLine: false });
    reader.prepareAfter(0);
    vi.unstubAllGlobals();
    resetApiReadCacheForActorSwitch();
    reader.prepareAfter(0);
    expect(request).not.toHaveBeenCalled();
    expect(copy).not.toHaveBeenCalled();
  });

  it("releases an unused page on exit or expiry and never serves it to a different account", async () => {
    vi.useFakeTimers();
    const request = vi.spyOn(api, "requestApi").mockResolvedValue(publicPack());
    const reader = createQuietPageReader(catalog());
    reader.prepareAfter(0);
    reader.clear();
    expect(request.mock.calls[0][2]?.aborted).toBe(true);
    reader.prepareAfter(0);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(request.mock.calls[1][2]?.aborted).toBe(true);
    reader.prepareAfter(0);
    await vi.advanceTimersByTimeAsync(1);
    resetApiReadCacheForActorSwitch();
    await expect(
      reader.read(1, new AbortController().signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("surfaces a joined refusal without retrying it or substituting an offline copy", async () => {
    const denied = new ServiceError({
      status: 403,
      code: "FORBIDDEN",
      message: "Forbidden",
      request_id: "fixture",
      retryable: false,
    });
    const request = vi.spyOn(api, "requestApi").mockRejectedValue(denied);
    const copy = vi.spyOn(offline, "getStoredOfflineReadingPack");
    const reader = createQuietPageReader(catalog());
    reader.prepareAfter(0);
    await expect(reader.read(1, new AbortController().signal)).rejects.toBe(
      denied,
    );
    expect(request).toHaveBeenCalledOnce();
    expect(copy).not.toHaveBeenCalled();
  });
});

describe("quiet reading access and fallback", () => {
  it("reuses only the authenticated owner's verified offline text without playback or network", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const getStored = vi
      .spyOn(offline, "getStoredOfflineReadingPack")
      .mockResolvedValue(stored());
    const request = vi
      .spyOn(api, "requestApi")
      .mockRejectedValue(new Error("Offline"));
    const result = await loadQuietReadingPages(
      selection(),
      0,
      new AbortController().signal,
    );
    expect(getStored).toHaveBeenCalledExactlyOnceWith(
      childFixture.parent_id,
      bookFixture.id,
    );
    expect(result.get(pagePreviewFixture.page_id)?.words[0].text).toBe("Học.");
    expect(result.get(pagePreviewFixture.page_id)).not.toHaveProperty(
      "tts_audio_url",
    );
    expect(result.get(pagePreviewFixture.page_id)).not.toHaveProperty(
      "image_url",
    );
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses an anonymous, foreign, mismatched or outdated offline copy", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const getStored = vi.spyOn(offline, "getStoredOfflineReadingPack");
    const signal = new AbortController().signal;
    await expect(
      loadQuietReadingPages({ ...selection(), ownerId: null }, 0, signal),
    ).rejects.toThrow();
    expect(getStored).not.toHaveBeenCalled();
    const copy = stored();
    for (const invalid of [
      { ...copy, userId: "other" },
      { ...copy, bookId: "other" },
      {
        ...copy,
        pack: {
          ...copy.pack,
          book: { ...copy.pack.book, visibility_scope: "CATALOG" as const },
        },
      },
      {
        ...copy,
        pack: {
          ...copy.pack,
          pages: [{ ...copy.pack.pages[0], page_number: 99 }],
        },
      },
      {
        ...copy,
        pack: {
          ...copy.pack,
          pages: [{ ...copy.pack.pages[0], page_revision_id: TEST_WORD_ID }],
        },
      },
    ]) {
      getStored.mockResolvedValueOnce(invalid);
      await expect(
        loadQuietReadingPages(selection(), 0, signal),
      ).rejects.toThrow();
    }
  });

  it("does not fall back to an offline copy after a server refusal", async () => {
    const getStored = vi
      .spyOn(offline, "getStoredOfflineReadingPack")
      .mockResolvedValue(stored());
    vi.spyOn(api, "requestApi").mockRejectedValue(
      new ServiceError({
        status: 403,
        code: "FORBIDDEN",
        message: "Forbidden",
        request_id: "fixture",
        retryable: false,
      }),
    );
    await expect(
      loadQuietReadingPages(selection(), 0, new AbortController().signal),
    ).rejects.toMatchObject({ status: 403 });
    expect(getStored).not.toHaveBeenCalled();
  });

  it("drops a late offline read after the account changes and rejects invalid page indices before I/O", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const getStored = vi
      .spyOn(offline, "getStoredOfflineReadingPack")
      .mockResolvedValue(stored());
    const signal = new AbortController().signal;
    await expect(
      loadQuietReadingPages(selection(), 1, signal),
    ).rejects.toThrow();
    expect(getStored).not.toHaveBeenCalled();
    const pending = loadQuietReadingPages(selection(), 0, signal);
    resetApiReadCacheForActorSwitch();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});
