import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/api/api-client";
import { ServiceError } from "@/lib/api/service-error";
import {
  clearAllOfflineReadingPacks,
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
    pack_version: 2 as const,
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
    manifest_version: 2,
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
});
