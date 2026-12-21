import { afterEach, describe, expect, it, vi } from "vitest";
import {
  currentEdition,
  forgetEditions,
  watchCatalogAccess,
  watchOpenedEdition,
  withholdEdition,
} from "@/lib/offline/reviewed-edition";
import { releaseOfflineImages } from "@/lib/offline/reading-pack-store";
import { registerOfflineOriginal } from "@/lib/offline/reviewed-page-blob";
import type { ReadingPageDTO } from "@/types/reading";

const key = "viread:offline-edition:family:book";
const saved = "checked:one:hash";
afterEach(() => {
  forgetEditions(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("an open reader follows the current family edition", () => {
  it.each(["book", null])(
    "keeps the first download but retires a replacement in the catalog (%s)",
    (book) => {
      const retired = vi.fn();
      const dispose = watchCatalogAccess("family", book, retired);
      try {
        localStorage.setItem(key, saved);
        window.dispatchEvent(new StorageEvent("storage", { key }));
        expect(retired).not.toHaveBeenCalled();
        localStorage.setItem(key, "checked:two:changed");
        window.dispatchEvent(new Event("pageshow"));
        expect(retired).toHaveBeenCalledExactlyOnceWith("book");
        document.dispatchEvent(new Event("visibilitychange"));
        expect(retired).toHaveBeenCalledOnce();
      } finally {
        dispose();
      }
      withholdEdition("family", "book");
      expect(retired).toHaveBeenCalledOnce();
    },
  );

  it("remembers a withdrawal on the shelf when local storage is disabled", () => {
    const retired = vi.fn();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage unavailable", "SecurityError");
    });
    const dispose = watchCatalogAccess("family", null, retired);
    try {
      withholdEdition("different", "book");
      withholdEdition("family", "book");
      expect(retired).toHaveBeenCalledExactlyOnceWith("book");
    } finally {
      dispose();
    }
  });

  it.each(["denied", "full"])(
    "remembers a refusal when storage is %s",
    (mode) => {
      const fail = () => {
        throw new DOMException("No storage", "QuotaExceededError");
      };
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(fail);
      if (mode === "denied") {
        vi.spyOn(Storage.prototype, "getItem").mockImplementation(fail);
        vi.spyOn(Storage.prototype, "removeItem").mockImplementation(fail);
      }
      const before = currentEdition("family", "book");
      const stop = vi.fn();
      const dispose = watchOpenedEdition("family", "book", stop);
      try {
        withholdEdition("other", "book");
        expect(stop).not.toHaveBeenCalled();
        withholdEdition("family", "book");
        expect(stop).toHaveBeenCalledOnce();
        const held = currentEdition("family", "book");
        expect(held).not.toBe(before);
        expect(held).toMatch(/^held:/);
        withholdEdition("family", "book");
        expect(currentEdition("family", "book")).not.toBe(held);
      } finally {
        dispose();
      }
    },
  );

  it("stops once for its own book, including before the first download", () => {
    const stop = vi.fn();
    const dispose = watchOpenedEdition("family", "book", stop);
    withholdEdition("other", "book");
    withholdEdition("family", "different");
    expect(stop).not.toHaveBeenCalled();
    withholdEdition("family", "book");
    withholdEdition("family", "book");
    expect(stop).toHaveBeenCalledOnce();
    dispose();
  });

  it("closes after a replacement or logout, including a suspended tab returning from history", () => {
    for (const reason of ["replace", "history", "logout", "return"]) {
      localStorage.setItem(key, saved);
      const stop = vi.fn();
      const dispose = watchOpenedEdition("family", "book", stop);
      window.dispatchEvent(new StorageEvent("storage", { key }));
      expect(stop).not.toHaveBeenCalled();
      if (reason === "logout") forgetEditions("family");
      else {
        localStorage.setItem(key, "checked:two:different");
        if (reason === "history") window.dispatchEvent(new Event("pageshow"));
        if (reason === "return")
          document.dispatchEvent(new Event("visibilitychange"));
        if (reason === "replace")
          window.dispatchEvent(new StorageEvent("storage", { key }));
      }
      expect(stop).toHaveBeenCalledOnce();
      dispose();
    }
  });

  it("rejects a stale asynchronous open immediately and detaches a dismissed one", () => {
    localStorage.setItem(key, saved);
    const opening = currentEdition("family", "book");
    const stop = vi.fn();
    const dispose = watchOpenedEdition("family", "book", stop);
    dispose();
    withholdEdition("family", "book");
    expect(stop).not.toHaveBeenCalled();
    const disposeLate = watchOpenedEdition("family", "book", stop, opening);
    expect(stop).toHaveBeenCalledOnce();
    disposeLate();
    window.dispatchEvent(new Event("pageshow"));
    expect(stop).toHaveBeenCalledOnce();
  });

  it("releases only device object URLs owned by the loaded pages", () => {
    const revoke = vi.fn();
    vi.stubGlobal("URL", { revokeObjectURL: revoke });
    const page = {
      page_id: "one",
      page_revision_id: "rev",
      image_url: "blob:https://app.test/first",
    } as ReadingPageDTO;
    registerOfflineOriginal(page, {
      parentAccountId: "family",
      childProfileId: "child",
      bookId: "book",
      edition: saved,
    });
    releaseOfflineImages([
      { ...page },
      ...[
        "blob:https://app.test/not-ours",
        null,
        "/page",
        "https://app.test/picture",
      ].map((image_url) => ({ image_url }) as ReadingPageDTO),
    ]);
    expect(revoke).not.toHaveBeenCalled();
    releaseOfflineImages([page, page]);
    expect(revoke).toHaveBeenCalledExactlyOnceWith(
      "blob:https://app.test/first",
    );
  });
});
