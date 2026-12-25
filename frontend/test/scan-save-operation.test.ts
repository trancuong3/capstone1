import { webcrypto } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";

import { createScanSaveOperationCache } from "@/lib/reading/scan-save-operation";

const actor = "synthetic-parent-a";
const job = "synthetic-scan-job";
const fields = {
  title: "Sách riêng kiểm thử",
  ocr_text: "Văn bản thử nghiệm.",
  mode: "create_book",
};

function image(contents: number[]) {
  const file = new File(["synthetic"], "scan.png", { type: "image/png" });
  Object.defineProperty(file, "arrayBuffer", {
    configurable: true,
    value: async () => Uint8Array.from(contents).buffer,
  });
  return file;
}

function makeCache(getStorage: () => Storage | null = () => sessionStorage) {
  return createScanSaveOperationCache(
    getStorage,
    () => webcrypto as unknown as Crypto,
  );
}

describe("scan save operation identity", () => {
  beforeEach(() => sessionStorage.clear());

  it("reuses the exact intent across modal recreation and tab reload, and clears after confirmed save", async () => {
    const originalFile = image([1, 2, 3]);
    const cache = makeCache();
    const first = await cache.get(originalFile, actor, job, fields);
    const repeated = await cache.get(originalFile, actor, job, fields);
    expect(repeated.id).toBe(first.id);
    // A new File/cache instance models a reload with the same selected bytes.
    const nextCache = makeCache();
    const nextFile = image([1, 2, 3]);
    const reloaded = await nextCache.get(nextFile, actor, job, fields);
    expect(reloaded.id).toBe(first.id);
    expect(sessionStorage.length).toBe(1);
    const key = sessionStorage.key(0)!;
    expect(key).toMatch(/^viread:scan-save-operation:v1:[a-f0-9]{64}$/);
    expect(sessionStorage.getItem(key)).toBe(first.id);
    expect(key + sessionStorage.getItem(key)).not.toMatch(
      /Sách riêng|Văn bản|synthetic-parent|synthetic-scan/,
    );
    reloaded.confirm();
    expect(sessionStorage.length).toBe(0);
    const deliberateNew = await nextCache.get(nextFile, actor, job, fields);
    expect(deliberateNew.id).not.toBe(first.id);
  });

  it("scopes operations to exact image, content, destination, job and actor", async () => {
    const cache = makeCache();
    const file = image([1]);
    const base = await cache.get(file, actor, job, fields);
    const others = await Promise.all([
      cache.get(image([2]), actor, job, fields),
      cache.get(file, "synthetic-parent-b", job, fields),
      cache.get(file, actor, "different-job", fields),
      cache.get(file, actor, job, { ...fields, title: "Khác" }),
      cache.get(file, actor, job, {
        ...fields,
        mode: "append_page",
        target_book_id: "book-b",
      }),
    ]);
    expect(new Set([base.id, ...others.map((entry) => entry.id)]).size).toBe(6);
  });

  it("reuses a memory-only intent when browser storage is blocked", async () => {
    const cache = makeCache(() => {
      throw new Error("storage denied");
    });
    const file = image([1]);
    const [first, other] = await Promise.all([
      cache.get(file, actor, job, fields),
      cache.get(file, actor, job, fields),
    ]);
    expect(other.id).toBe(first.id);
    expect(sessionStorage.length).toBe(0);
    first.confirm();
    expect((await cache.get(file, actor, job, fields)).id).not.toBe(first.id);
  });

  it("clears only scan operation storage on actor reset, including pending digest work", async () => {
    const cache = makeCache();
    sessionStorage.setItem("other-preference", "retained");
    await cache.get(image([1]), actor, job, fields);
    const slow = image([2]);
    let resolve!: (bytes: ArrayBuffer) => void;
    Object.defineProperty(slow, "arrayBuffer", {
      configurable: true,
      value: () =>
        new Promise<ArrayBuffer>((done) => {
          resolve = done;
        }),
    });
    const pending = cache.get(slow, actor, job, fields);
    cache.clear();
    resolve(new Uint8Array([2]).buffer);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(sessionStorage.length).toBe(1);
    expect(sessionStorage.getItem("other-preference")).toBe("retained");
  });
});
