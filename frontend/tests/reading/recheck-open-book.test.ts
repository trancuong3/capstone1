import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ServiceError } from "@/lib/api/service-error";
import {
  currentEdition,
  watchOpenedEdition,
  withholdEdition,
} from "@/lib/offline/reviewed-edition";
import { watchReadingReturn } from "@/lib/reading/recheck-open-book";

const mocked = vi.hoisted(() => ({
  fetch: vi.fn(),
  remove: vi.fn(),
  removeAudio: vi.fn(),
  generation: 17,
}));
vi.mock("@/lib/offline/reading-pack-store", () => ({
  deleteOfflineBookPack: mocked.removeAudio,
}));
vi.mock("@/lib/api/api-client", () => ({ requestApi: mocked.fetch }));
vi.mock("@/lib/api/read-cache", () => ({
  getApiActorGeneration: () => mocked.generation,
}));
vi.mock("@/lib/offline/offline-reading-pack", () => ({
  removeStoredOfflineReadingPack: mocked.remove,
}));

const pages = [
  { page_id: "p1", page_number: 1, current_verified_revision_id: "r1" },
  { page_id: "p2", page_number: 2, current_verified_revision_id: "r2" },
];
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const subscriptions = new Set<() => void>();
function subscribe() {
  const stop = vi.fn();
  subscriptions.add(watchOpenedEdition("owner", "book", stop));
  subscriptions.add(watchReadingReturn("owner", "book", () => pages));
  return stop;
}
function online() {
  window.dispatchEvent(new Event("online"));
}

describe("returning to a reviewed book", () => {
  beforeEach(() => {
    localStorage.clear();
    mocked.generation = 17;
    mocked.fetch.mockReset();
    mocked.remove.mockReset().mockResolvedValue(undefined);
    mocked.removeAudio.mockReset().mockResolvedValue(true);
  });
  afterEach(() => {
    for (const dispose of subscriptions) dispose();
    subscriptions.clear();
    vi.restoreAllMocks();
    localStorage.clear();
  });
  it("deletes only the active child's downloaded audio after a confirmed withdrawal", async () => {
    localStorage.setItem(
      "viread:offline-edition:owner:book",
      "checked:old:version",
    );
    mocked.fetch.mockResolvedValue([]);
    subscriptions.add(
      watchReadingReturn("owner", "book", () => pages, "child"),
    );
    online();
    await vi.waitFor(() =>
      expect(mocked.removeAudio).toHaveBeenCalledExactlyOnceWith(
        "owner",
        "child",
        "book",
      ),
    );
    expect(mocked.remove).toHaveBeenCalledWith("owner", "book");
  });
  it("does no work on open, coalesces wake events and keeps the reader on an unchanged edition", async () => {
    mocked.fetch.mockResolvedValue(pages);
    const stopped = subscribe();
    window.dispatchEvent(new Event("pageshow"));
    expect(mocked.fetch).not.toHaveBeenCalled();
    online();
    document.dispatchEvent(new Event("viread:android-resume"));
    window.dispatchEvent(new Event("viread:android-resume"));
    await tick();
    expect(mocked.fetch).toHaveBeenCalledExactlyOnceWith(
      "/books/catalog/book/preview",
      expect.anything(),
      expect.any(AbortSignal),
      expect.objectContaining({
        method: "GET",
        bypassCache: true,
        maxRetries: 0,
      }),
    );
    expect(stopped).not.toHaveBeenCalled();
    expect(mocked.remove).not.toHaveBeenCalled();
  });
  it.each([
    ["missing", pages.slice(0, 1)],
    ["empty", []],
    ["moved", [pages[0], { ...pages[1], page_number: 3 }]],
    [
      "replaced",
      [pages[0], { ...pages[1], current_verified_revision_id: "new" }],
    ],
    ["duplicate", [pages[0], pages[1], pages[1]]],
  ])(
    "retires all loaded words and audio on a %s revision",
    async (_, reported) => {
      mocked.fetch.mockResolvedValue(reported);
      const stopped = subscribe();
      online();
      await tick();
      expect(stopped).toHaveBeenCalledOnce();
      expect(currentEdition("owner", "book")).toMatch(/^held:/);
      expect(mocked.remove).toHaveBeenCalledWith("owner", "book");
      expect(currentEdition("someoneElse", "book")).toBeNull();
    },
  );
  it.each([401, 403, 404, 409, 410, 200, 503, 0])(
    "handles status %i without accepting a replacement",
    async (status) => {
      mocked.fetch.mockRejectedValue(
        new ServiceError({
          code:
            status === 0
              ? "NETWORK_ERROR"
              : status === 401
                ? "AUTH_REQUIRED"
                : "CONTENT_INACTIVE",
          message: "fixture",
          request_id: "fixture",
          status,
          retryable: false,
        }),
      );
      const stopped = subscribe();
      window.dispatchEvent(
        new PageTransitionEvent("pageshow", { persisted: true }),
      );
      await tick();
      expect(mocked.fetch).toHaveBeenCalledOnce();
      expect(stopped).toHaveBeenCalledTimes([0, 503].includes(status) ? 0 : 1);
    },
  );
  it("runs once after returning to a visible, connected tab, including session-style page references", async () => {
    const visible = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const network = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const stop = vi.fn();
    mocked.fetch.mockResolvedValue(pages);
    subscriptions.add(watchOpenedEdition("owner", "book", stop));
    subscriptions.add(
      watchReadingReturn("owner", "book", () =>
        pages.map((p) => ({
          page_id: p.page_id,
          page_number: p.page_number,
          page_revision_id: p.current_verified_revision_id,
        })),
      ),
    );
    document.dispatchEvent(new Event("visibilitychange"));
    online();
    expect(mocked.fetch).not.toHaveBeenCalled();
    network.mockReturnValue(true);
    visible.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    await tick();
    expect(mocked.fetch).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
  });
  it.each(["android-focus", "android-resume", "history", "freeze"])(
    "checks the current edition even if an older request was pending before %s",
    async (source) => {
      let finishOld!: (value: typeof pages) => void;
      mocked.fetch
        .mockReturnValueOnce(
          new Promise((finish) => {
            finishOld = finish;
          }),
        )
        .mockResolvedValueOnce([]);
      const stopped = subscribe();
      window.dispatchEvent(new Event("focus"));
      expect(mocked.fetch).not.toHaveBeenCalled();
      online();
      const first = mocked.fetch.mock.calls[0][2] as AbortSignal;
      if (source === "history") {
        window.dispatchEvent(
          new PageTransitionEvent("pagehide", { persisted: true }),
        );
        window.dispatchEvent(
          new PageTransitionEvent("pageshow", { persisted: true }),
        );
      } else if (source === "freeze") {
        document.dispatchEvent(new Event("freeze"));
        document.dispatchEvent(new Event("resume"));
      } else {
        document.dispatchEvent(new Event("viread:android-background"));
        if (source === "android-resume")
          document.dispatchEvent(new Event("viread:android-resume"));
        window.dispatchEvent(new Event("focus"));
      }
      expect(first.aborted).toBe(true);
      expect(mocked.fetch).toHaveBeenCalledTimes(2);
      finishOld(pages);
      await tick();
      expect(stopped).toHaveBeenCalledOnce();
      expect(mocked.remove).toHaveBeenCalledExactlyOnceWith("owner", "book");
    },
  );
  it("keeps a pending denial effective when Android only interrupts sound", async () => {
    mocked.fetch.mockResolvedValueOnce([]);
    const stopped = subscribe();
    online();
    document.dispatchEvent(new Event("viread:android-background"));
    await tick();
    expect(stopped).toHaveBeenCalledOnce();
    expect(mocked.fetch).toHaveBeenCalledOnce();
  });
  it("uses a single visible return after Android background and removes listeners on close", async () => {
    mocked.fetch.mockResolvedValue(pages);
    const dispose = watchReadingReturn("owner", "book", () => pages);
    subscriptions.add(dispose);
    document.dispatchEvent(new Event("viread:android-background"));
    document.dispatchEvent(new Event("visibilitychange"));
    await tick();
    window.dispatchEvent(new Event("focus"));
    expect(mocked.fetch).toHaveBeenCalledOnce();
    dispose();
    document.dispatchEvent(new Event("viread:android-background"));
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("resume"));
    expect(mocked.fetch).toHaveBeenCalledOnce();
  });
  it.each(["unmount", "actor", "edition"])(
    "ignores a late denial after %s",
    async (reason) => {
      let resolve!: (data: unknown) => void;
      mocked.fetch.mockReturnValue(
        new Promise((done) => {
          resolve = done;
        }),
      );
      const dispose = watchReadingReturn("owner", "book", () => pages);
      subscriptions.add(dispose);
      online();
      expect(mocked.fetch).toHaveBeenCalledOnce();
      if (reason === "unmount") dispose();
      if (reason === "actor") mocked.generation++;
      if (reason === "edition") withholdEdition("owner", "book");
      const saved = currentEdition("owner", "book");
      resolve([]);
      await tick();
      expect(mocked.remove).not.toHaveBeenCalled();
      expect(currentEdition("owner", "book")).toBe(saved);
    },
  );
});
