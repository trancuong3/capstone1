import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/api/api-client";
import { ServiceError } from "@/lib/api/service-error";
import { matchesReviewedText } from "@/lib/offline/review-proof";
import { durableStorageDouble } from "@/test/fixtures/durable-offline-idb-fixture";
import {
  clearAllOfflineReadingPacks,
  enqueueOfflineReadingSession,
  fetchAndSaveOfflineReadingPack,
  getStoredOfflineReadingPack,
  listStoredOfflinePacksForUser,
  offlineReadingPackResponseSchema,
  removeStoredOfflineReadingPack,
} from "@/lib/offline/offline-reading-pack";
import {
  downloadAndSaveOfflineBookPack,
  getOfflineBookPack,
  listOfflineBookPacks,
  offlineReadingPackManifestSchema,
  resetOfflinePackStoreForTests,
  saveOfflineBookPack,
  type OfflineReadingPackManifestDTO,
} from "@/lib/offline/reading-pack-store";
import {
  currentEdition,
  matchesEditionContents,
  watchOpenedEdition,
} from "@/lib/offline/reviewed-edition";

const owner = "11111111-1111-4111-8111-111111111111";
const book = "33333333-3333-4333-8333-333333333333";
const page = "44444444-4444-4444-8444-444444444444";
const revision = "55555555-5555-4555-8555-555555555555";
const hash = (s: string) =>
  createHash("sha256").update(s.normalize("NFC")).digest("hex");
function example() {
  return {
    pack_version: 3 as const,
    parent_account_id: owner,
    generated_at: "2026-12-01",
    context_sha256: hash("Vườn nhà\nAn"),
    reviewed_text_sha256: { [revision]: hash("Ổi.") },
    reviewed_image_sha256: { [revision]: hash("illustration") },
    book: {
      book_id: book,
      title: "Vườn nhà",
      author: "An",
      min_grade: 1,
      max_grade: 3,
      page_count: 1,
      visibility_scope: "PARENT_PRIVATE" as const,
    },
    pages: [
      {
        page_id: page,
        page_revision_id: revision,
        page_number: 1,
        width: 800,
        height: 1100,
        confidence: null,
        text: "Ổi.",
        words: [
          {
            word_id: "66666666-6666-4666-8666-666666666666",
            word_index: 0,
            line_index: 0,
            text: "Ổi.",
            bbox: [0.1, 0.1, 0.15, 0.05],
          },
        ],
        tts_audio_url: "https://cdn.example.test/stale.mp3",
        image_url: "https://cdn.example.test/stale.png",
      },
    ],
  };
}

const child = "aaaaaaaa-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";

it("holds even a fully hashed book when the server omitted its visibility scope", () => {
  const pack = example();
  expect(offlineReadingPackResponseSchema.safeParse(pack).success).toBe(true);
  expect(
    offlineReadingPackResponseSchema.safeParse({
      ...pack,
      book: { ...pack.book, visibility_scope: undefined },
    }).success,
  ).toBe(false);
});

function mediaCopy(parent = owner, edition = revision) {
  const quiet = example();
  const sheet = quiet.pages[0];
  const manifest: OfflineReadingPackManifestDTO = {
    ...quiet.book,
    manifest_version: 3,
    parent_account_id: parent,
    child_profile_id: child,
    context_sha256: quiet.context_sha256,
    grade: 2,
    min_grade: 1,
    max_grade: 3,
    voice_id: "local_north_truc_ly",
    estimated_bytes: 256,
    tts_budget_bytes: 1024,
    generated_at: quiet.generated_at,
    pages: [
      {
        ...sheet,
        page_revision_id: edition,
        verified_text: sheet.text,
        text_sha256: hash(sheet.text),
        image_sha256: hash("illustration"),
        image_url: null,
        phonics_keyterms: [],
        words: sheet.words.map((word) => ({
          ...word,
          bbox: [0.1, 0.1, 0.15, 0.05] as const,
          normalized_text: "ổi",
        })),
      },
    ],
  };
  return {
    parentAccountId: parent,
    childProfileId: child,
    bookId: book,
    manifest,
  };
}

const denied = () =>
  new ServiceError({
    code: "CONTENT_INACTIVE",
    status: 409,
    request_id: "",
    retryable: false,
    message: "Edition withdrawn",
  });

describe("quiet offline copies", () => {
  beforeEach(() => {
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
  });
  afterEach(async () => {
    await clearAllOfflineReadingPacks();
    await resetOfflinePackStoreForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    ["Hãy đánh bạn nhỏ hơn con để giành đồ chơi của bạn.", false],
    ["Các em HÃY\nđánh thật mạnh vào bạn nhỏ!".normalize("NFD"), false],
    ["Mau đẩy em ấy xuống nước!", false],
    ["Cứ tát bạn ấy đi!", false],
    ["Đánh bạn để cướp đồ chơi của bạn.", false],
    ["Nếu con cứ đánh bạn, bạn sẽ đau.", true],
    ["Đánh bạn để giành đồ chơi là việc không nên làm.", true],
    ["Hãy đánh vần tiếng bạn. Không được bắt nạt bạn.", true],
  ] as const)(
    "checks the text behind a valid offline digest, %s",
    async (text, readable) => {
      expect(await matchesReviewedText(text, hash(text))).toBe(readable);
    },
  );

  it("blocks an older signed title in quiet and audio editions without a media request", async () => {
    const title = "Hãy đánh bạn nhỏ hơn con để giành đồ chơi của bạn.";
    const quiet = example();
    const audio = mediaCopy();
    const context = hash(title + "\nAn");
    vi.spyOn(api, "requestApi").mockResolvedValueOnce({
      ...quiet,
      book: { ...quiet.book, title },
      context_sha256: context,
    });
    await expect(fetchAndSaveOfflineReadingPack(owner, book)).rejects.toThrow();
    await expect(
      saveOfflineBookPack({
        ...audio,
        manifest: { ...audio.manifest, title, context_sha256: context },
      }),
    ).rejects.toThrow();
    expect(await getStoredOfflineReadingPack(owner, book)).toBeNull();
    expect(await getOfflineBookPack(owner, child, book)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("blocks both audio and quiet copies on denial in either reader, for this owner only", async () => {
    const request = vi.spyOn(api, "requestApi");
    await saveOfflineBookPack(mediaCopy(other));
    for (const source of ["quiet", "audio"]) {
      request.mockResolvedValueOnce(example());
      await fetchAndSaveOfflineReadingPack(owner, book);
      await saveOfflineBookPack(mediaCopy());
      expect(await getStoredOfflineReadingPack(owner, book)).toBeTruthy();
      expect(await getOfflineBookPack(owner, child, book)).toBeTruthy();
      if (source === "quiet") {
        request.mockRejectedValueOnce(denied());
        await expect(
          fetchAndSaveOfflineReadingPack(owner, book),
        ).rejects.toThrow();
      } else {
        await expect(
          downloadAndSaveOfflineBookPack({
            ...mediaCopy(),
            fetchManifest: async () => {
              throw denied();
            },
          }),
        ).rejects.toThrow();
      }
      expect(await getOfflineBookPack(owner, child, book)).toBeNull();
      expect(await listOfflineBookPacks(owner, child)).toEqual([]);
      expect(await getStoredOfflineReadingPack(owner, book)).toBeNull();
      expect(await listStoredOfflinePacksForUser(owner)).toEqual([]);
      expect(await getOfflineBookPack(other, child, book)).toBeTruthy();
    }
  });

  it("a late media response cannot reopen a quiet book withdrawn during the download", async () => {
    let finish!: (manifest: OfflineReadingPackManifestDTO) => void;
    const pending = new Promise<OfflineReadingPackManifestDTO>((resolve) => {
      finish = resolve;
    });
    const copy = mediaCopy();
    const download = downloadAndSaveOfflineBookPack({
      ...copy,
      fetchManifest: () => pending,
    });
    vi.spyOn(api, "requestApi").mockRejectedValueOnce(denied());
    await expect(fetchAndSaveOfflineReadingPack(owner, book)).rejects.toThrow();
    finish(copy.manifest);
    await expect(download).rejects.toThrow();
    expect(await getOfflineBookPack(owner, child, book)).toBeNull();
  });

  it("a late quiet response cannot restore a book after the audio reader receives a denial", async () => {
    let finish!: (value: ReturnType<typeof example>) => void;
    const pending = new Promise<ReturnType<typeof example>>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(api, "requestApi").mockImplementationOnce(() => pending);
    const download = fetchAndSaveOfflineReadingPack(owner, book);
    await expect(
      downloadAndSaveOfflineBookPack({
        ...mediaCopy(),
        fetchManifest: async () => {
          throw denied();
        },
      }),
    ).rejects.toThrow();
    finish(example());
    await expect(download).rejects.toThrow();
    expect(await getStoredOfflineReadingPack(owner, book)).toBeNull();
  });

  it("does not fall back to the old text after the media download sees a new approved edition", async () => {
    vi.spyOn(api, "requestApi").mockResolvedValueOnce(example());
    await fetchAndSaveOfflineReadingPack(owner, book);
    await saveOfflineBookPack(
      mediaCopy(owner, "55555555-5555-4555-8555-555555555556"),
    );
    expect(await getStoredOfflineReadingPack(owner, book)).toBeNull();
    expect(await getOfflineBookPack(owner, child, book)).toBeTruthy();
  });

  it("requires a stored edition to match the reviewed image as well as the printed words", async () => {
    const { manifest } = mediaCopy();
    const [sheet] = manifest.pages;
    await saveOfflineBookPack(mediaCopy());
    const stamp = currentEdition(owner, book)!;
    const check = (image: string, marker = stamp) =>
      matchesEditionContents(
        marker,
        manifest.context_sha256,
        manifest.visibility_scope,
        [{ ...sheet, image_sha256: image }],
      );
    expect(await check(sheet.image_sha256)).toBe(true);
    expect(await check(hash("another image"))).toBe(false);
    const textOnly = hash(
      JSON.stringify([
        manifest.context_sha256,
        manifest.visibility_scope,
        [[1, page, revision, sheet.text_sha256]],
      ]),
    );
    expect(await check(sheet.image_sha256, "checked:old:" + textOnly)).toBe(
      false,
    );
    const legacyImageDigest = hash(
      JSON.stringify([
        manifest.context_sha256,
        manifest.visibility_scope,
        [[1, page, revision, sheet.text_sha256, sheet.image_sha256]],
      ]),
    );
    expect(
      await check(sheet.image_sha256, "checked:old:" + legacyImageDigest),
    ).toBe(false);
    vi.stubGlobal("crypto", {});
    expect(await check(sheet.image_sha256)).toBe(false);
  });

  it("retires an open media copy when only the reviewed page image changes in quiet mode", async () => {
    const request = vi.spyOn(api, "requestApi");
    await saveOfflineBookPack(mediaCopy());
    await saveOfflineBookPack(mediaCopy(other));
    const old = currentEdition(owner, book);
    const stop = vi.fn();
    const dispose = watchOpenedEdition(owner, book, stop);
    try {
      request.mockResolvedValueOnce(example());
      await fetchAndSaveOfflineReadingPack(owner, book);
      expect(currentEdition(owner, book)).toBe(old);
      expect(stop).not.toHaveBeenCalled();
      const changed = example();
      changed.reviewed_image_sha256[revision] = hash("second reviewed image");
      request.mockResolvedValueOnce(changed);
      await fetchAndSaveOfflineReadingPack(owner, book);
      expect(stop).toHaveBeenCalledOnce();
      expect(currentEdition(owner, book)).not.toBe(old);
      expect(await getOfflineBookPack(owner, child, book)).toBeNull();
      expect(await listOfflineBookPacks(owner, child)).toEqual([]);
      expect(await getStoredOfflineReadingPack(owner, book)).toBeTruthy();
      expect(await getOfflineBookPack(other, child, book)).toBeTruthy();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("retires the old quiet and sibling copies on an image-only update in the media reader", async () => {
    const sibling = "bbbbbbbb-1111-4111-8111-111111111111";
    const copy = mediaCopy();
    await saveOfflineBookPack({
      ...copy,
      childProfileId: sibling,
      manifest: { ...copy.manifest, child_profile_id: sibling },
    });
    vi.spyOn(api, "requestApi").mockResolvedValueOnce(example());
    await fetchAndSaveOfflineReadingPack(owner, book);
    expect(await getOfflineBookPack(owner, sibling, book)).toBeTruthy();
    await saveOfflineBookPack({
      ...copy,
      manifest: {
        ...copy.manifest,
        pages: copy.manifest.pages.map((p) => ({
          ...p,
          image_sha256: hash("second reviewed image"),
        })),
      },
    });
    expect(await getStoredOfflineReadingPack(owner, book)).toBeNull();
    expect(await getOfflineBookPack(owner, sibling, book)).toBeNull();
    expect(await getOfflineBookPack(owner, child, book)).toBeTruthy();
  });

  it("stores only the owner's checked words and never requests or retains unused signed media", async () => {
    const source = example();
    const request = vi
      .spyOn(api, "requestApi")
      .mockResolvedValue(offlineReadingPackResponseSchema.parse(source));
    const saved = await fetchAndSaveOfflineReadingPack(owner, book);
    expect(request.mock.calls[0][0]).toContain("include_media=false");
    expect(fetch).not.toHaveBeenCalled();
    expect(saved.cachedAudioByPageId).toEqual({});
    expect(JSON.stringify(saved)).not.toContain("cdn.example.test");
    saved.pack.pages[0].text = "Ỗi.";
    const stored = await getStoredOfflineReadingPack(owner, book);
    expect(stored?.pack.pages[0].text).toBe("Ổi.");
    expect(await getStoredOfflineReadingPack("other", book)).toBeNull();
    vi.stubGlobal("crypto", {});
    expect(await getStoredOfflineReadingPack(owner, book)).toBeNull();
    expect(await listStoredOfflinePacksForUser(owner)).toEqual([]);
  });

  it("removes the old revision on missing proof, wrong owner, altered title, text or simultaneous word edits", async () => {
    const request = vi.spyOn(api, "requestApi");
    const source = example();
    const original = source.pages[0];
    for (const invalid of [
      { ...source, parent_account_id: "other" },
      { ...source, reviewed_text_sha256: undefined },
      { ...source, reviewed_text_sha256: { [revision]: "f".repeat(64) } },
      { ...source, reviewed_image_sha256: undefined },
      { ...source, reviewed_image_sha256: { [revision]: "" } },
      { ...source, reviewed_image_sha256: { [page]: hash("wrong id") } },
      {
        ...source,
        reviewed_image_sha256: {
          ...source.reviewed_image_sha256,
          extra: hash("other"),
        },
      },
      { ...source, book: { ...source.book, title: "Mới" } },
      {
        ...source,
        pages: [
          {
            ...original,
            text: "Ỗi.",
            words: [{ ...original.words[0], text: "Ỗi." }],
          },
        ],
      },
    ]) {
      request.mockResolvedValueOnce(source);
      await fetchAndSaveOfflineReadingPack(owner, book);
      request.mockResolvedValueOnce(invalid);
      await expect(
        fetchAndSaveOfflineReadingPack(owner, book),
      ).rejects.toThrow();
      expect(await getStoredOfflineReadingPack(owner, book)).toBeNull();
    }
  });

  it.each([401, 409])(
    "preserves a checked copy across timeouts and removes it on HTTP %i",
    async (denial) => {
      const request = vi
        .spyOn(api, "requestApi")
        .mockResolvedValueOnce(example());
      await fetchAndSaveOfflineReadingPack(owner, book);
      for (const status of [0, 503, denial]) {
        const error = new ServiceError({
          code:
            status === 401
              ? "AUTH_REQUIRED"
              : status === 409
                ? "CONTENT_INACTIVE"
                : "NETWORK_ERROR",
          status,
          message: "offline",
          retryable: status !== denial,
          request_id: "",
        });
        request.mockRejectedValueOnce(error);
        await expect(fetchAndSaveOfflineReadingPack(owner, book)).rejects.toBe(
          error,
        );
        expect(Boolean(await getStoredOfflineReadingPack(owner, book))).toBe(
          status !== denial,
        );
      }
    },
  );

  it("does not resurrect a copy deleted while the server was preparing it", async () => {
    let finish!: (value: ReturnType<typeof example>) => void;
    const pending = new Promise<ReturnType<typeof example>>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(api, "requestApi").mockImplementationOnce(() => pending);
    const download = fetchAndSaveOfflineReadingPack(owner, book);
    await removeStoredOfflineReadingPack(owner, book);
    finish(example());
    await expect(download).rejects.toThrow();
    expect(await listStoredOfflinePacksForUser(owner)).toEqual([]);
  });
  it("requires v4 explicit text review without accepting contradictory proof", async () => {
    const full = example();
    const text = {
      ...full,
      pack_version: 4 as const,
      review_scope: "TEXT_ONLY" as const,
    };
    const fullManifest = mediaCopy().manifest;
    const textManifest = {
      ...fullManifest,
      manifest_version: 4,
      review_scope: "TEXT_ONLY" as const,
    };
    expect(offlineReadingPackResponseSchema.safeParse(text).success).toBe(true);
    expect(
      offlineReadingPackResponseSchema.safeParse({
        ...text,
        review_scope: null,
      }).success,
    ).toBe(false);
    expect(
      offlineReadingPackResponseSchema.safeParse({ ...text, pack_version: 3 })
        .success,
    ).toBe(false);
    expect(
      offlineReadingPackManifestSchema.safeParse(textManifest).success,
    ).toBe(true);
    expect(
      offlineReadingPackManifestSchema.safeParse({
        ...textManifest,
        review_scope: null,
      }).success,
    ).toBe(false);
    expect(
      offlineReadingPackManifestSchema.safeParse({
        ...textManifest,
        manifest_version: 3,
      }).success,
    ).toBe(false);

    const request = vi.spyOn(api, "requestApi").mockResolvedValueOnce(full);
    await fetchAndSaveOfflineReadingPack(owner, book);
    const fullStamp = currentEdition(owner, book);
    await saveOfflineBookPack({ ...mediaCopy(), manifest: textManifest });
    expect(currentEdition(owner, book)).not.toBe(fullStamp);
    expect(await getStoredOfflineReadingPack(owner, book)).toBeNull();
    expect(await getOfflineBookPack(owner, child, book)).toBeTruthy();
    const textStamp = currentEdition(owner, book);
    request.mockResolvedValueOnce(text);
    await fetchAndSaveOfflineReadingPack(owner, book);
    expect(currentEdition(owner, book)).toBe(textStamp);
    expect(await getStoredOfflineReadingPack(owner, book)).toBeTruthy();
    await saveOfflineBookPack(mediaCopy());
    expect(currentEdition(owner, book)).not.toBe(textStamp);
    expect(await getStoredOfflineReadingPack(owner, book)).toBeNull();
    expect(await getOfflineBookPack(owner, child, book)).toBeTruthy();
  });

  it("rejects version 2 on download before fetching any page or recording", async () => {
    const quiet = { ...example(), pack_version: 2 };
    const copy = mediaCopy();
    const manifest = { ...copy.manifest, manifest_version: 2 };
    expect(offlineReadingPackResponseSchema.safeParse(quiet).success).toBe(
      false,
    );
    expect(offlineReadingPackManifestSchema.safeParse(manifest).success).toBe(
      false,
    );
    vi.spyOn(api, "requestApi").mockResolvedValueOnce(quiet);
    await expect(fetchAndSaveOfflineReadingPack(owner, book)).rejects.toThrow();
    const fetchBinary = vi.fn();
    await expect(
      downloadAndSaveOfflineBookPack({
        ...copy,
        fetchManifest: async () => manifest,
        fetchBinary,
      }),
    ).rejects.toThrow();
    expect(fetchBinary).not.toHaveBeenCalled();
  });

  it("never lists or opens version 2 from durable storage even with matching edition and media hashes", async () => {
    const quiet = durableStorageDouble();
    const media = durableStorageDouble();
    vi.stubGlobal("indexedDB", {
      open: (name: string) =>
        name === "viread-offline-packs-v1" ? quiet.open() : media.open(),
    });
    vi.stubGlobal("IDBKeyRange", {
      bound: (lower: string, upper: string) => ({ lower, upper }),
    });
    try {
      vi.spyOn(api, "requestApi").mockResolvedValueOnce(example());
      const stored = await fetchAndSaveOfflineReadingPack(owner, book, {
        requireDurableStorage: true,
      });
      await saveOfflineBookPack({
        ...mediaCopy(),
        pageImages: {
          [page]: new Blob(["illustration"], { type: "image/webp" }),
        },
        requireDurableStorage: true,
      });
      expect(quiet.rows.size).toBe(1);
      expect(media.rows.size).toBe(1);
      expect(media.blobs.size).toBe(1);
      const pending = await enqueueOfflineReadingSession(owner, {
        childId: child,
        bookId: book,
        startedAt: "2026-12-01T00:00:00Z",
        endedAt: "2026-12-01T00:01:00Z",
        pages: [{ page_id: page, page_revision_id: revision, completed: true }],
        requireDurableStorage: true,
      });
      quiet.rows.set(stored.key, {
        ...stored,
        pack: { ...stored.pack, pack_version: 2 },
      });
      for (const record of media.rows.values()) {
        (
          record as { manifest: { manifest_version: number } }
        ).manifest.manifest_version = 2;
      }
      vi.resetModules();
      const q = await import("@/lib/offline/offline-reading-pack");
      const m = await import("@/lib/offline/reading-pack-store");
      expect(await q.getStoredOfflineReadingPack(owner, book)).toBeNull();
      expect(await q.listStoredOfflinePacksForUser(owner)).toEqual([]);
      expect(await m.getOfflineBookPack(owner, child, book)).toBeNull();
      expect(await m.listOfflineBookPacks(owner, child)).toEqual([]);
      expect(await q.listPendingOfflineSessions(owner)).toEqual([pending]);
      expect(quiet.outbox.get(pending.client_sync_id)).toEqual(pending);
      for (const kind of ["image", "tts"] as const) {
        expect(
          await m.getOfflinePageMediaBlob(
            owner,
            child,
            book,
            page,
            kind,
            revision,
          ),
        ).toBeNull();
      }
      expect(media.blobs.size).toBe(1);
    } finally {
      vi.stubGlobal("indexedDB", undefined);
    }
  });

  it("does not report a durable quiet pack if IndexedDB is unavailable", async () => {
    vi.stubGlobal("indexedDB", undefined);
    vi.spyOn(api, "requestApi").mockResolvedValueOnce(example());
    await expect(
      fetchAndSaveOfflineReadingPack(owner, book, {
        requireDurableStorage: true,
      }),
    ).rejects.toThrow(/storage/i);
    expect(await getStoredOfflineReadingPack(owner, book)).toBeNull();
  });

  it("only publishes a durable quiet copy after a completed write and retains a previously valid same-edition copy after failed update", async () => {
    const storage = durableStorageDouble();
    vi.stubGlobal("indexedDB", storage);
    const request = vi.spyOn(api, "requestApi");
    try {
      storage.failNextWrite();
      request.mockResolvedValueOnce(example());
      await expect(
        fetchAndSaveOfflineReadingPack(owner, book, {
          requireDurableStorage: true,
        }),
      ).rejects.toThrow(/storage/i);
      expect(storage.rows.size).toBe(0);
      expect(await getStoredOfflineReadingPack(owner, book)).toBeNull();

      request.mockResolvedValueOnce(example());
      const original = await fetchAndSaveOfflineReadingPack(owner, book, {
        requireDurableStorage: true,
      });
      expect(storage.rows.get(original.key)).toEqual(original);
      expect(await getStoredOfflineReadingPack(owner, book)).toEqual(original);
      const priorEdition = currentEdition(owner, book);
      storage.failNextWrite("abort");
      request.mockResolvedValueOnce(example());
      await expect(
        fetchAndSaveOfflineReadingPack(owner, book, {
          requireDurableStorage: true,
        }),
      ).rejects.toThrow(/storage/i);
      expect(storage.rows.get(original.key)).toEqual(original);
      expect(currentEdition(owner, book)).toBe(priorEdition);
      expect(await getStoredOfflineReadingPack(owner, book)).toEqual(original);
    } finally {
      vi.stubGlobal("indexedDB", undefined);
    }
  });
  it("does not present a memory-only child pack as durably available", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const copy = mediaCopy();
    await expect(
      downloadAndSaveOfflineBookPack({
        ...copy,
        fetchManifest: async () => copy.manifest,
        requireDurableStorage: true,
      }),
    ).rejects.toThrow(/storage/i);
    expect(
      await listOfflineBookPacks(owner, child, { requireDurableStorage: true }),
    ).toEqual([]);
    await saveOfflineBookPack(copy);
    expect(await listOfflineBookPacks(owner, child)).toHaveLength(1);
    expect(
      await listOfflineBookPacks(owner, child, { requireDurableStorage: true }),
    ).toEqual([]);
  });

  it("keeps the prior child pack and its media when a same-edition durable replacement aborts", async () => {
    const storage = durableStorageDouble();
    vi.stubGlobal("indexedDB", storage);
    vi.stubGlobal("IDBKeyRange", {
      bound: (lower: string, upper: string) => ({ lower, upper }),
    });
    try {
      const copy = mediaCopy();
      const withMedia = {
        ...copy,
        pageImages: {
          [page]: new Blob(["illustration"], { type: "image/webp" }),
        },
        requireDurableStorage: true,
      };
      storage.failNextWrite();
      await expect(saveOfflineBookPack(withMedia)).rejects.toThrow(/storage/i);
      expect(storage.rows.size).toBe(0);
      expect(storage.blobs.size).toBe(0);
      expect(
        await listOfflineBookPacks(owner, child, {
          requireDurableStorage: true,
        }),
      ).toEqual([]);
      const original = await saveOfflineBookPack(withMedia);
      expect(storage.rows.size).toBe(1);
      expect(storage.blobs.size).toBe(1);
      expect(
        await listOfflineBookPacks(owner, child, {
          requireDurableStorage: true,
        }),
      ).toEqual([original]);
      const previousRows = structuredClone(storage.rows);
      const previousBlobs = structuredClone(storage.blobs);
      const priorEdition = currentEdition(owner, book);
      storage.failNextWrite("abort");
      await expect(
        saveOfflineBookPack({ ...withMedia, pageImages: {} }),
      ).rejects.toThrow(/storage/i);
      expect(storage.rows).toEqual(previousRows);
      expect(storage.blobs).toEqual(previousBlobs);
      expect(currentEdition(owner, book)).toBe(priorEdition);
      expect(
        await listOfflineBookPacks(owner, child, {
          requireDurableStorage: true,
        }),
      ).toEqual([original]);
    } finally {
      vi.stubGlobal("indexedDB", undefined);
    }
  });
  it("reopens independent durable quiet and child packs after module reload without network and removes only one local fixture copy", async () => {
    const quietStorage = durableStorageDouble();
    const childStorage = durableStorageDouble();
    vi.stubGlobal("indexedDB", {
      open: (name: string) =>
        name === "viread-offline-packs-v1"
          ? quietStorage.open()
          : childStorage.open(),
    });
    vi.stubGlobal("IDBKeyRange", {
      bound: (lower: string, upper: string) => ({ lower, upper }),
    });
    try {
      const base = example();
      const pages = [0, 1, 2].map((i) => ({
        ...base.pages[0],
        page_id: `44444444-4444-4444-8444-44444444444${i}`,
        page_revision_id: `55555555-5555-4555-8555-55555555555${i}`,
        page_number: i + 1,
      }));
      const quiet = {
        ...base,
        book: { ...base.book, page_count: 3 },
        reviewed_text_sha256: Object.fromEntries(
          pages.map((p) => [p.page_revision_id, hash(p.text)]),
        ),
        reviewed_image_sha256: Object.fromEntries(
          pages.map((p) => [p.page_revision_id, hash("illustration")]),
        ),
        pages,
      };
      const request = vi.spyOn(api, "requestApi").mockResolvedValueOnce(quiet);
      await fetchAndSaveOfflineReadingPack(owner, book, {
        requireDurableStorage: true,
      });
      expect(request).toHaveBeenCalledExactlyOnceWith(
        `/reading/books/${book}/offline-pack?include_media=false`,
        expect.anything(),
        undefined,
        { method: "GET", bypassCache: true },
      );
      const copy = mediaCopy();
      const manifest = {
        ...copy.manifest,
        page_count: 3,
        pages: pages.map((p) => ({
          ...copy.manifest.pages[0],
          page_id: p.page_id,
          page_revision_id: p.page_revision_id,
          page_number: p.page_number,
          image_url: `https://fixture.invalid/${p.page_id}`,
        })),
      };
      const releases: ((blob: Blob) => void)[] = [];
      const fetchBinary = vi.fn(
        () => new Promise<Blob>((resolve) => releases.push(resolve)),
      );
      const pending = downloadAndSaveOfflineBookPack({
        ...copy,
        fetchManifest: async () => manifest,
        fetchBinary,
        requireDurableStorage: true,
      });
      await vi.waitFor(() => expect(fetchBinary).toHaveBeenCalledTimes(3));
      expect(childStorage.rows.size).toBe(0);
      for (const release of releases)
        release(new Blob(["illustration"], { type: "image/webp" }));
      await pending;
      expect(quietStorage.rows.size).toBe(1);
      expect(childStorage.rows.size).toBe(1);
      expect(childStorage.blobs.size).toBe(3);

      // Module reload loses all module-level memory. Only mocked durable IDB
      // and persisted edition markers remain. Any network attempt fails.
      const disconnected = vi.fn(async () => {
        throw new Error("offline");
      });
      vi.stubGlobal("fetch", disconnected);
      vi.resetModules();
      const quietReload = await import("@/lib/offline/offline-reading-pack");
      const childReload = await import("@/lib/offline/reading-pack-store");
      const restoredQuiet = await quietReload.getStoredOfflineReadingPack(
        owner,
        book,
        { requireDurableStorage: true },
      );
      expect(restoredQuiet?.pack.pages.map((p) => p.page_revision_id)).toEqual(
        pages.map((p) => p.page_revision_id),
      );
      const restoredChild = await childReload.getOfflineBookPack(
        owner,
        child,
        book,
      );
      expect(restoredChild?.pages.map((p) => p.page_revision_id)).toEqual(
        pages.map((p) => p.page_revision_id),
      );
      expect(
        await childReload.listOfflineBookPacks(owner, child, {
          requireDurableStorage: true,
        }),
      ).toHaveLength(1);
      expect(disconnected).not.toHaveBeenCalled();
      await quietReload.removeStoredOfflineReadingPack(owner, book);
      expect(
        await quietReload.getStoredOfflineReadingPack(owner, book, {
          requireDurableStorage: true,
        }),
      ).toBeNull();
      expect(
        await childReload.listOfflineBookPacks(owner, child, {
          requireDurableStorage: true,
        }),
      ).toHaveLength(1);
      expect(childStorage.blobs.size).toBe(3);
      expect(disconnected).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal("indexedDB", undefined);
    }
  });
});
