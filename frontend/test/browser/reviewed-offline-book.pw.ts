import { createHash } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import {
  book,
  ids,
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
} from "./real-data-fixture";

const hash = (source: string) =>
  createHash("sha256").update(source).digest("hex");
const clip = "ID3-reviewed-fixture";

function manifest(withClip: boolean) {
  return {
    manifest_version: 2,
    parent_account_id: ids.parent,
    child_profile_id: ids.child,
    context_sha256: hash([book.title, book.author].join("\n")),
    book_id: ids.book,
    title: book.title,
    author: book.author,
    grade: 2,
    min_grade: 1,
    max_grade: 3,
    visibility_scope: "CATALOG",
    voice_id: "local_north_truc_ly",
    estimated_bytes: 500,
    tts_budget_bytes: 65536,
    generated_at: "2026-12-01T00:00:00Z",
    pages: [
      {
        page_id: ids.page,
        page_revision_id: ids.revision,
        page_number: 1,
        width: 800,
        height: 1000,
        verified_text: "Nắng.",
        text_sha256: hash("Nắng."),
        image_sha256: hash("unused"),
        image_url: null,
        phonics_keyterms: ["nắng"],
        words: [
          {
            word_id: "16000000-0000-4000-8000-000000000001",
            word_index: 0,
            line_index: 0,
            text: "Nắng.",
            normalized_text: "nắng",
            bbox: [0.1, 0.1, 0.15, 0.05],
          },
        ],
        tts_audio: withClip
          ? {
              cached: true,
              cache_scope: "CATALOG",
              voice_id: "local_north_truc_ly",
              speed: 1,
              audio_format: "audio/mpeg",
              byte_size: clip.length,
              audio_sha256: hash(clip),
              inline_audio_base64: Buffer.from(clip).toString("base64"),
              word_timings: [{ index: 0, start: 0, end: 0.5 }],
            }
          : null,
      },
    ],
  };
}

// Inspect only this test's temporary first-party stores. No platform camera,
// microphone, external storage or real account is involved.
async function offlineCounts(page: Page) {
  return page.evaluate(async () => {
    const counts = await new Promise<{ books: number; clips: number }>(
      (resolve, reject) => {
        const request = indexedDB.open("viread-offline-reading-packs-v1");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction(["packs", "blobs"]);
          const books = tx.objectStore("packs").count();
          const clips = tx.objectStore("blobs").count();
          tx.oncomplete = () => {
            db.close();
            resolve({ books: books.result, clips: clips.result });
          };
          tx.onabort = () => reject(tx.error);
        };
      },
    );
    const names = (await caches.keys()).filter((name) =>
      name.startsWith("viread-offline-pack:"),
    );
    const mirrors = (
      await Promise.all(
        names.map(async (name) => (await caches.open(name)).keys()),
      )
    ).flat();
    return { ...counts, mirrored: mirrors.length };
  });
}

for (const denial of [401, 409]) {
  test(`a saved reader rechecks access and drops local audio on HTTP ${denial} when its network returns`, async ({
    page,
  }) => {
    const api = await installApiFixture(page);
    api.previewStatus = 200;
    await page.addInitScript(({ parent, child }) => {
      sessionStorage.setItem(`viread:selected-child:${parent}`, child);
    }, ids);
    await page.route(
      `**/offline/children/${ids.child}/books/${ids.book}/pack-manifest?*`,
      (route) =>
        route.request().method() !== "GET"
          ? route.fallback()
          : route.fulfill({
              headers: { "access-control-allow-origin": PLAYWRIGHT_ORIGIN },
              json: manifest(true),
            }),
    );
    await page.goto(`/books/${ids.book}`, { waitUntil: "domcontentloaded" });
    await page
      .getByTestId("offline-pack-detail-controls")
      .getByTestId("offline-pack-download-btn")
      .click();
    await expect
      .poll(() => offlineCounts(page))
      .toEqual({ books: 1, clips: 1, mirrored: 1 });
    async function connected(value: boolean) {
      await page.evaluate((online) => {
        Object.defineProperty(navigator, "onLine", {
          configurable: true,
          value: online,
        });
        window.dispatchEvent(new Event(online ? "online" : "offline"));
      }, value);
    }
    await connected(false);
    await page.getByTestId("offline-pack-open-reader-btn").click();
    const reader = page.getByTestId("inline-offline-book");
    await expect(reader).toContainText("Nắng");
    api.previewStatus = denial;
    await connected(true);
    await expect(reader).toHaveCount(0);
    await expect(page.getByRole("main").getByRole("alert")).toContainText(
      "Sách hiện chưa sẵn sàng",
    );
    await expect
      .poll(() => offlineCounts(page))
      .toEqual({ books: 0, clips: 0, mirrored: 0 });
    await connected(false);
    await expect(page.getByTestId("offline-pack-open-reader-btn")).toHaveCount(
      0,
    );
    await expect(page.getByText("Nắng", { exact: true })).toHaveCount(0);
  });
}

test("a text-only refresh deletes old audio, a denial closes the saved book after reload", async ({
  page,
}) => {
  const api = await installApiFixture(page);
  api.previewStatus = 200;
  await page.addInitScript(({ parent, child }) => {
    sessionStorage.setItem(`viread:selected-child:${parent}`, child);
  }, ids);
  let step = 0;
  await page.route(
    `**/offline/children/${ids.child}/books/${ids.book}/pack-manifest?*`,
    (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      expect(route.request().headers().authorization).toMatch(/^Bearer /u);
      step++;
      return route.fulfill({
        headers: { "access-control-allow-origin": PLAYWRIGHT_ORIGIN },
        status: step > 2 ? 409 : 200,
        json:
          step > 2
            ? { detail: { code: "CONTENT_INACTIVE" } }
            : manifest(step === 1),
      });
    },
  );
  await page.goto(`/books/${ids.book}`, { waitUntil: "domcontentloaded" });
  const panel = page.getByTestId("offline-pack-detail-controls");
  const download = panel.getByTestId("offline-pack-download-btn");
  const remove = panel.getByTestId("offline-pack-delete-btn");
  await expect(download).toBeEnabled();
  const fitsScreen = () =>
    panel.evaluate((group) => {
      const action = group.querySelector(
        '[data-testid="offline-pack-download-btn"]',
      );
      const rect = group.getBoundingClientRect();
      return (
        rect.left >= 0 &&
        rect.right <= document.documentElement.clientWidth + 1 &&
        group.scrollWidth <= group.clientWidth + 1 &&
        (action?.getBoundingClientRect().height ?? 0) >= 44
      );
    });
  await expect.poll(fitsScreen).toBe(true);
  await download.click();
  await expect(remove).toBeVisible();
  await expect.poll(fitsScreen).toBe(true);
  await expect
    .poll(() => offlineCounts(page))
    .toEqual({ books: 1, clips: 1, mirrored: 1 });
  await download.click();
  await expect
    .poll(() => offlineCounts(page))
    .toEqual({ books: 1, clips: 0, mirrored: 0 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(remove).toBeVisible();
  // A different open tab already has a validated copy in its own memory.
  // It must retire that copy without a reload or a second network request.
  const siblingTab = await page.context().newPage();
  const siblingApi = await installApiFixture(siblingTab);
  siblingApi.previewStatus = 200;
  await siblingTab.addInitScript(({ parent, child }) => {
    sessionStorage.setItem(`viread:selected-child:${parent}`, child);
  }, ids);
  await siblingTab.goto(`/books/${ids.book}`, {
    waitUntil: "domcontentloaded",
  });
  const otherRemove = siblingTab
    .getByTestId("offline-pack-detail-controls")
    .getByTestId("offline-pack-delete-btn");
  await expect(otherRemove).toBeVisible();
  // Only this tab loses its network. The other tab will receive the real
  // denial from the HTTP fixture while this one is inside the reader.
  await siblingTab.evaluate(() => {
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: false,
    });
    window.dispatchEvent(new Event("offline"));
  });
  await siblingTab.getByTestId("offline-pack-open-reader-btn").click();
  const reading = siblingTab.getByTestId("inline-offline-book");
  await expect(reading).toContainText("Nắng");
  await page.bringToFront();
  await download.click();
  await expect
    .poll(() => offlineCounts(page))
    .toEqual({ books: 0, clips: 0, mirrored: 0 });
  await expect(remove).toHaveCount(0);
  await expect(reading).toHaveCount(0);
  await expect(siblingTab.getByRole("main").getByRole("alert")).toContainText(
    "Sách hiện chưa sẵn sàng",
  );
  await expect(
    siblingTab.getByRole("link", { name: "Về thư viện sách" }),
  ).toBeVisible();
  await expect(siblingTab.getByText("Nắng", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("alert")).toContainText(
    "Sách hiện chưa sẵn sàng",
  );
  await expect(otherRemove).toHaveCount(0);
  await siblingTab.close();
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(download).toBeEnabled();
  await expect(remove).toHaveCount(0);
  expect(step).toBe(3);
});
