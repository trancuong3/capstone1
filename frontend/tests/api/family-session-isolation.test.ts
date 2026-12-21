import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { fetchReviewedPageBlob, requestApi } from "@/lib/api/api-client";
import { resetBrowserAuthCache } from "@/lib/api/browser-auth";
import {
  resetApiReadCacheForActorSwitch,
  setApiReadCacheActorScope,
  setApiReadCacheEnabled,
} from "@/lib/api/read-cache";
import { invalidatesOfflineCopy } from "@/lib/offline/review-proof";
import {
  mayShareEarlierRefresh,
  noteSharedRefresh,
} from "@/lib/supabase/renewal-owner";

const auth = vi.hoisted(() => ({
  getSession: vi.fn(),
  refreshSession: vi.fn(),
  onAuthStateChange: vi.fn(),
}));
vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({ auth }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "https://api.example.com",
}));

const fetchMock = vi.fn();
const book = "11111111-1111-4111-8111-111111111111";
const page = "22222222-2222-4222-8222-222222222222";
const revision = "33333333-3333-4333-8333-333333333333";
const bytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
const digest = createHash("sha256").update(bytes).digest("hex");
const image = (version = revision) =>
  new Response(bytes, {
    headers: {
      "Content-Type": "image/png",
      "X-ViRead-Page-Revision": version,
      "X-ViRead-Image-SHA256": digest,
    },
  });
const session = (id: string, token: string) => ({
  data: { session: { access_token: token, user: { id } } },
  error: null,
});
const preview = (book: string, timeoutMs = 500, signal?: AbortSignal) =>
  requestApi(
    `/books/catalog/${book}/preview`,
    z.object({ title: z.string() }),
    signal,
    { timeoutMs, maxRetries: 0 },
  ).catch((error: unknown) => error);

function signInB() {
  const next = session("family-b", "b");
  auth.getSession.mockResolvedValue(next);
  auth.onAuthStateChange.mock.calls[0]![0]("SIGNED_IN", next.data.session);
}

describe("book access checks on a shared device", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetBrowserAuthCache();
    setApiReadCacheActorScope("family-a");
    auth.onAuthStateChange.mockReset();
    auth.getSession.mockReset().mockResolvedValue(session("family-a", "a"));
    auth.refreshSession.mockReset();
    fetchMock.mockReset().mockImplementation((_url, options) => {
      const token = options.headers.Authorization;
      if (token === "Bearer a-new" || token === "Bearer b-new")
        return Promise.resolve(Response.json({ title: "Cây khế" }));
      return Promise.resolve(new Response(null, { status: 401 }));
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    resetBrowserAuthCache();
    setApiReadCacheActorScope(null);
    setApiReadCacheEnabled(false);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["pending", "timed out"])(
    "lets the new family renew when the previous refresh is %s",
    async (state) => {
      const first = Promise.withResolvers<ReturnType<typeof session>>();
      auth.refreshSession
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce(session("family-b", "b-new"));
      const bookA = preview("first");
      await vi.advanceTimersByTimeAsync(state === "timed out" ? 501 : 1);
      expect(auth.refreshSession).toHaveBeenCalledOnce();
      signInB();
      const bookB = preview("second");
      await vi.advanceTimersByTimeAsync(501);
      expect(await bookB).toEqual({ title: "Cây khế" });
      expect(auth.refreshSession).toHaveBeenCalledTimes(2);
      expect(invalidatesOfflineCopy(await bookA)).toBe(state === "timed out");
      first.resolve(session("family-a", "a-new"));
      await vi.advanceTimersByTimeAsync(1);
      expect(await preview("third")).toEqual({ title: "Cây khế" });
      expect(fetchMock.mock.lastCall?.[1].headers.Authorization).toBe(
        "Bearer b-new",
      );
    },
  );

  it("releases a refused response when another family signs in mid-renewal", async () => {
    const first = Promise.withResolvers<ReturnType<typeof session>>();
    const expired = new Response("expired", { status: 401 });
    const dispose = vi.spyOn(expired.body!, "cancel");
    fetchMock.mockResolvedValueOnce(expired);
    auth.refreshSession.mockReturnValueOnce(first.promise);
    const old = preview("first");
    await vi.advanceTimersByTimeAsync(1);
    signInB();
    first.resolve(session("family-a", "a-new"));
    expect(invalidatesOfflineCopy(await old)).toBe(false);
    expect(dispose).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["current", "replaced", "refused"])(
    "renews a reviewed page once and verifies the retried image (%s)",
    async (state) => {
      vi.stubGlobal("crypto", webcrypto);
      auth.refreshSession.mockResolvedValueOnce(session("family-a", "a-new"));
      fetchMock
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(
          state === "refused"
            ? new Response(null, { status: 401 })
            : image(state === "replaced" ? "previous" : revision),
        );
      const original = fetchReviewedPageBlob(book, page, revision, digest);
      if (state === "current") {
        await expect(original).resolves.toMatchObject({
          size: bytes.length,
          type: "image/png",
        });
      } else {
        await expect(original).rejects.toMatchObject({
          status: state === "refused" ? 401 : 409,
        });
        await expect(original.catch(invalidatesOfflineCopy)).resolves.toBe(
          true,
        );
      }
      expect(auth.refreshSession).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1]?.[0]).toBe(fetchMock.mock.calls[0]?.[0]);
      expect(fetchMock.mock.lastCall?.[1].headers.Authorization).toBe(
        "Bearer a-new",
      );
    },
  );

  it("shares one renewal for the page text and image, even if the first 401 arrives late", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const lateImage = Promise.withResolvers<Response>();
    auth.refreshSession.mockResolvedValueOnce(session("family-a", "a-new"));
    fetchMock
      .mockReturnValueOnce(lateImage.promise)
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ title: "Cây khế" }))
      .mockResolvedValueOnce(image());
    const original = fetchReviewedPageBlob(book, page, revision, digest);
    await vi.advanceTimersByTimeAsync(1);
    expect(await preview("first")).toEqual({ title: "Cây khế" });
    lateImage.resolve(new Response(null, { status: 401 }));
    await expect(original).resolves.toMatchObject({ size: bytes.length });
    expect(auth.refreshSession).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.lastCall?.[1].headers.Authorization).toBe(
      "Bearer a-new",
    );
  });

  it.each(["cancelled", "timed out"])(
    "allows a fresh renewal after the last reader has %s and ignores a late result",
    async (state) => {
      const first = Promise.withResolvers<ReturnType<typeof session>>();
      auth.refreshSession
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce(session("family-a", "a-new"));
      const controller = new AbortController();
      const abandoned = preview("first", 500, controller.signal);
      await vi.advanceTimersByTimeAsync(1);
      if (state === "cancelled") controller.abort();
      await vi.advanceTimersByTimeAsync(500);
      expect(invalidatesOfflineCopy(await abandoned)).toBe(
        state === "timed out",
      );
      const retry = preview("second");
      await vi.advanceTimersByTimeAsync(501);
      expect(await retry).toEqual({ title: "Cây khế" });
      expect(auth.refreshSession).toHaveBeenCalledTimes(2);
      first.resolve(session("family-a", "obsolete"));
      await vi.advanceTimersByTimeAsync(1);
      expect(await preview("third")).toEqual({ title: "Cây khế" });
      expect(fetchMock.mock.lastCall?.[1].headers.Authorization).toBe(
        "Bearer a-new",
      );
    },
  );

  it("keeps the shared renewal alive until its last interested reader leaves", async () => {
    const refresh = Promise.withResolvers<ReturnType<typeof session>>();
    auth.refreshSession.mockReturnValueOnce(refresh.promise);
    const a = preview("one", 50);
    const b = preview("two", 500);
    await vi.advanceTimersByTimeAsync(51);
    expect(invalidatesOfflineCopy(await a)).toBe(true);
    const c = preview("three", 500);
    await vi.advanceTimersByTimeAsync(1);
    refresh.resolve(session("family-a", "a-new"));
    await vi.advanceTimersByTimeAsync(500);
    expect(await Promise.all([b, c])).toEqual([
      { title: "Cây khế" },
      { title: "Cây khế" },
    ]);
    expect(auth.refreshSession).toHaveBeenCalledOnce();
  });

  it("never makes a new family wait for the previous session lookup", async () => {
    const lookup = Promise.withResolvers<ReturnType<typeof session>>();
    auth.getSession
      .mockReturnValueOnce(lookup.promise)
      .mockResolvedValueOnce(session("family-b", "b-new"));
    const old = preview("one");
    await vi.advanceTimersByTimeAsync(1);
    setApiReadCacheActorScope("family-b");
    const current = preview("two");
    await vi.advanceTimersByTimeAsync(501);
    expect(await current).toEqual({ title: "Cây khế" });
    lookup.resolve(session("family-a", "a"));
    expect(invalidatesOfflineCopy(await old)).toBe(false);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.lastCall?.[1].headers.Authorization).toBe(
      "Bearer b-new",
    );
  });

  it("does not send a cached token after the app clears the active account", async () => {
    auth.getSession.mockResolvedValueOnce(session("family-a", "a-new"));
    expect(await preview("one")).toEqual({ title: "Cây khế" });
    resetApiReadCacheForActorSwitch();
    setApiReadCacheActorScope("family-b");
    auth.getSession.mockResolvedValueOnce(session("family-b", "b-new"));
    expect(await preview("two")).toEqual({ title: "Cây khế" });
    expect(fetchMock.mock.lastCall?.[1].headers.Authorization).toBe(
      "Bearer b-new",
    );
  });

  it("does not mistake a refresh broadcast from another tab for the end of this tab's renewal", async () => {
    auth.getSession.mockResolvedValueOnce(session("family-a", "a-new"));
    expect(await preview("one")).toEqual({ title: "Cây khế" });
    noteSharedRefresh();
    auth.onAuthStateChange.mock.calls[0]![0](
      "TOKEN_REFRESHED",
      session("family-a", "other-tab").data.session,
    );
    expect(mayShareEarlierRefresh()).toBe(false);
    signInB();
    expect(mayShareEarlierRefresh()).toBe(true);
    // A retry started by the old SDK after the switch keeps the old owner.
    await vi.advanceTimersByTimeAsync(200);
    noteSharedRefresh();
    expect(mayShareEarlierRefresh()).toBe(true);
    await vi.advanceTimersByTimeAsync(42_000);
    expect(mayShareEarlierRefresh()).toBe(false);
  });
});
