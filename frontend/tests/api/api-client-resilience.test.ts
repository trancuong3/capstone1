import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const { getSession, initialize, refreshSession, fetchMock } = vi.hoisted(
  () => ({
    getSession: vi.fn(),
    initialize: vi.fn(),
    refreshSession: vi.fn(),
    fetchMock: vi.fn(),
  }),
);

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: { initialize, getSession, refreshSession },
  }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "https://api.example.com",
}));

import { createAdaptiveLearningService } from "@/lib/api/adaptive-learning-service";
import { fetchAuthenticatedBlobUrl, requestApi } from "@/lib/api/api-client";
import { resetBrowserAuthCache } from "@/lib/api/browser-auth";
import {
  clearApiReadCache,
  setApiReadCacheActorScope,
  setApiReadCacheEnabled,
} from "@/lib/api/read-cache";
import { ServiceError } from "@/lib/api/service-error";
import { invalidatesOfflineCopy } from "@/lib/offline/review-proof";
import {
  createSupportService,
  SupportFeedbackError,
} from "@/lib/api/support-service";

const okSchema = z.object({ ok: z.boolean() });

describe("requestApi cold-start resilience, 204 support, scoped cache invalidation & migrated services", () => {
  beforeEach(() => {
    resetBrowserAuthCache();
    clearApiReadCache();
    setApiReadCacheEnabled(false);
    setApiReadCacheActorScope("parent-1");
    initialize.mockReset().mockResolvedValue({ error: null });
    getSession.mockReset().mockResolvedValue({
      data: { session: { access_token: "token-parent-1" } },
      error: null,
    });
    refreshSession.mockReset().mockResolvedValue({
      data: { session: null },
      error: null,
    });
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    resetBrowserAuthCache();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    clearApiReadCache();
  });

  it("cho phép SDK công bố cùng phiên lần đầu trong lúc đọc token", async () => {
    setApiReadCacheActorScope(null);
    getSession.mockImplementationOnce(async () => {
      setApiReadCacheActorScope("parent-first");
      return {
        data: { session: { access_token: "token-first" } },
        error: null,
      };
    });
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true }));
    try {
      await expect(requestApi("/profiles/me", okSchema)).resolves.toMatchObject(
        { ok: true },
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      setApiReadCacheActorScope(null);
    }
  });

  it("dừng yêu cầu của tài khoản cũ nếu đổi người dùng trong lúc SDK khởi tạo", async () => {
    setApiReadCacheActorScope("parent-before");
    let finishInitialization!: () => void;
    initialize.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishInitialization = () => resolve({ error: null });
        }),
    );
    try {
      const result = requestApi("/profiles/me", okSchema, undefined, {
        method: "PATCH",
        body: {},
      });
      await vi.waitFor(() => expect(initialize).toHaveBeenCalled());
      setApiReadCacheActorScope("parent-after");
      finishInitialization();
      await expect(result).rejects.toMatchObject({ status: 401 });
      await expect(result.catch(invalidatesOfflineCopy)).resolves.toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      setApiReadCacheActorScope(null);
    }
  });

  it("retries bounded idempotent GET on 502/504/network without re-calling Supabase auth", async () => {
    vi.useFakeTimers();
    vi.stubEnv("NODE_ENV", "production");

    fetchMock
      .mockResolvedValueOnce(new Response("cold 1", { status: 502 }))
      .mockRejectedValueOnce(new TypeError("network reset"))
      .mockResolvedValueOnce(Response.json({ ok: true }));

    const pending = requestApi("/books/catalog", okSchema, undefined, {
      maxRetries: 2,
      retryDelayMs: 50,
    });

    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(getSession).toHaveBeenCalledTimes(1);
  });

  it("retries 504 gateway timeout GET on cold start and surfaces retryable timeout when attempt hits full deadline", async () => {
    vi.useFakeTimers();
    vi.stubEnv("NODE_ENV", "production");

    fetchMock
      .mockResolvedValueOnce(new Response("Gateway Timeout", { status: 504 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));

    const pending = requestApi("/profiles/me", okSchema, undefined, {
      retryDelayMs: 50,
    });

    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getSession).toHaveBeenCalledTimes(1);

    // Full attempt timeout surfaces a retryable ServiceError without hanging past deadline
    fetchMock.mockClear();
    fetchMock.mockImplementationOnce(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    );
    const stalled = requestApi("/profiles/me", okSchema, undefined, {
      timeoutMs: 500,
      retryDelayMs: 50,
    }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(600);
    expect(await stalled).toMatchObject({
      code: "NETWORK_ERROR",
      status: 0,
      retryable: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry mutations, structured HTTP errors, schema failures, or caller aborts", async () => {
    vi.stubEnv("NODE_ENV", "production");

    // Mutation POST must not retry on 503
    fetchMock.mockResolvedValueOnce(new Response("busy", { status: 503 }));
    await expect(
      requestApi("/reading/sessions", okSchema, undefined, {
        method: "POST",
        body: {},
        retryDelayMs: 1,
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // API errors, including a structured 503, do not indicate a gateway cold start.
    for (const status of [404, 422, 500, 501, 503]) {
      fetchMock.mockClear();
      fetchMock.mockResolvedValueOnce(
        Response.json({ detail: "Request failed" }, { status }),
      );
      await expect(
        requestApi("/books/catalog", okSchema, undefined, { retryDelayMs: 1 }),
      ).rejects.toMatchObject({ status });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }

    // Schema mismatch must not retry
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(Response.json({ unexpected: true }));
    await expect(
      requestApi("/books/catalog", okSchema, undefined, { retryDelayMs: 1 }),
    ).rejects.toBeInstanceOf(ServiceError);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Caller abort during retry backoff aborts without a second fetch
    vi.useFakeTimers();
    const controller = new AbortController();
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(new Response("cold", { status: 502 }));
    const aborted = requestApi("/books/catalog", okSchema, controller.signal, {
      retryDelayMs: 5_000,
    }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    const err = await aborted;
    expect((err as Error).name).toBe("AbortError");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("supports 204 No Content for z.void() while rejecting 204 for object schemas", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(
      requestApi("/profiles/children/c1", z.void(), undefined, {
        method: "DELETE",
      }),
    ).resolves.toBeUndefined();

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(
      requestApi("/profiles/children/c1", okSchema),
    ).rejects.toMatchObject({ status: 204 });
  });

  it("scopes cache invalidation by mutation prefix while preserving unrelated cached reads", async () => {
    setApiReadCacheEnabled(true);
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (init?.method && init.method !== "GET") {
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true, path: new URL(input).pathname });
    });

    const anyObj = z.object({ ok: z.boolean() });
    await requestApi("/books/catalog", anyObj);
    await requestApi("/voice/voices", anyObj);
    await requestApi("/profiles/me", anyObj);
    await requestApi("/profiles/dashboard-summary", anyObj);
    await requestApi("/system/progress/c1", anyObj);
    await requestApi("/system/difficult-words/c1", anyObj);
    await requestApi("/learning/children/c1/recommendations", anyObj);
    expect(fetchMock).toHaveBeenCalledTimes(7);

    // Even without a mutation a withdrawn catalog grant must never replay.
    await requestApi("/books/catalog", anyObj);
    expect(fetchMock).toHaveBeenCalledTimes(8);

    // A completed session invalidates progress and recommendations only.
    await requestApi("/reading/sessions/1/complete", anyObj, undefined, {
      method: "POST",
      body: {},
    });
    fetchMock.mockClear();

    await requestApi("/voice/voices", anyObj);
    await requestApi("/profiles/me", anyObj);
    expect(fetchMock).toHaveBeenCalledTimes(0);
    await requestApi("/books/catalog", anyObj);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toMatch(/\/books\/catalog$/);
    fetchMock.mockClear();

    await requestApi("/profiles/dashboard-summary", anyObj);
    await requestApi("/system/progress/c1", anyObj);
    await requestApi("/system/difficult-words/c1", anyObj);
    await requestApi("/learning/children/c1/recommendations", anyObj);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Updating a child invalidates profiles, while voices stay reusable.
    fetchMock.mockClear();
    await requestApi("/profiles/children/c1", anyObj, undefined, {
      method: "PUT",
      body: { alias: "An" },
    });
    fetchMock.mockClear();
    await requestApi("/voice/voices", anyObj);
    expect(fetchMock).toHaveBeenCalledTimes(0);
    await requestApi("/books/catalog", anyObj);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toMatch(/\/books\/catalog$/);
    await requestApi("/profiles/me", anyObj);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("validates adaptive-learning-service responses via Zod and preserves SupportFeedbackError mapping", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ broken: true }));
    await expect(
      createAdaptiveLearningService().getRecommendations("child-1"),
    ).rejects.toBeInstanceOf(ServiceError);

    fetchMock.mockResolvedValueOnce(
      new Response("unavailable", { status: 503 }),
    );
    await expect(
      createSupportService().submitFeedback({
        category: "technical_issue",
        subject: "Lỗi",
        message: "Chi tiết",
        contact_email: "parent@example.com",
      }),
    ).rejects.toBeInstanceOf(SupportFeedbackError);
  });

  it("preserves V4.1 quick_play_href and reading_misread_words_reinforced in adaptive-learning Zod schemas", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        child_id: "child-1",
        child_alias: "Bé An",
        child_grade: 2,
        mascot_greeting_vi: "Chào Bé An!",
        natural_break_reminder_vi: "Nghỉ 5 phút nhé.",
        today_activities_count: 1,
        focus_difficult_words: ["mèo mướp"],
        primary_recommendation: {
          game_key: "PICTURE_DESCRIPTION",
          zone_title_vi: "Kể chuyện",
          game_title_vi: "Kể chuyện qua tranh",
          reason_vi: "Ôn từ khó",
          suggested_mode: "VOCABULARY",
          suggested_difficulty: 2,
          target_words: ["mèo mướp"],
          href: "/entertainment/picture-description",
          quick_play_href: "/entertainment/picture-description?autoplay=1",
          priority: 1,
        },
        recommendations: [
          {
            game_key: "PICTURE_DESCRIPTION",
            zone_title_vi: "Kể chuyện",
            game_title_vi: "Kể chuyện qua tranh",
            reason_vi: "Ôn từ khó",
            suggested_mode: "VOCABULARY",
            suggested_difficulty: 2,
            target_words: ["mèo mướp"],
            href: "/entertainment/picture-description",
            quick_play_href: "/entertainment/picture-description?autoplay=1",
            priority: 1,
          },
        ],
      }),
    );
    const recs =
      await createAdaptiveLearningService().getRecommendations("child-1");
    expect(recs.primary_recommendation.quick_play_href).toBe(
      "/entertainment/picture-description?autoplay=1",
    );
    expect(recs.recommendations[0]?.quick_play_href).toBe(
      "/entertainment/picture-description?autoplay=1",
    );

    fetchMock.mockResolvedValueOnce(
      Response.json({
        child_id: "child-1",
        child_alias: "Bé An",
        child_grade: 2,
        window_days: 30,
        is_diagnostic: false,
        disclaimer_vi: "Không phải chẩn đoán y khoa.",
        observed_skills_count: 1,
        estimated_skills_count: 0,
        unknown_skills_count: 0,
        skills: [],
        practiced_difficult_words: [],
        module_activities: [],
        karaoke_weak_segments: [],
        home_support_tips_vi: [],
        reading_misread_words_reinforced: 6,
        generated_at: "2026-11-28T10:00:00Z",
      }),
    );
    const analytics = await createAdaptiveLearningService().getParentAnalytics(
      "child-1",
      30,
    );
    expect(analytics.reading_misread_words_reinforced).toBe(6);
  });

  it("không gửi lại thao tác ghi khi đã đổi tài khoản trong lúc chờ 401", async () => {
    fetchMock.mockImplementationOnce(() => {
      setApiReadCacheActorScope("parent-2");
      return Promise.resolve(new Response(null, { status: 401 }));
    });
    await expect(
      requestApi("/profiles/me", okSchema, undefined, {
        method: "PATCH",
        body: {},
      }),
    ).rejects.toMatchObject({ status: 401 });
    expect(refreshSession).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("refreshes the Supabase session once on 401 and retries with the refreshed Bearer token", async () => {
    refreshSession.mockResolvedValueOnce({
      data: { session: { access_token: "refreshed-token-2" } },
      error: null,
    });
    fetchMock
      .mockResolvedValueOnce(
        Response.json({ detail: "expired" }, { status: 401 }),
      )
      .mockResolvedValueOnce(Response.json({ ok: true }));

    await expect(requestApi("/books/catalog", okSchema)).resolves.toEqual({
      ok: true,
    });
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      headers: expect.objectContaining({
        Authorization: "Bearer token-parent-1",
      }),
    });
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      headers: expect.objectContaining({
        Authorization: "Bearer refreshed-token-2",
      }),
    });
  });

  it("does not mistake a local session lookup failure for a server denial", async () => {
    getSession.mockRejectedValueOnce(new TypeError("No connection"));
    const result = requestApi("/profiles/me", okSchema);
    await expect(result).rejects.toMatchObject({
      status: 401,
      code: "AUTH_REQUIRED",
    });
    await expect(result.catch(invalidatesOfflineCopy)).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404, 409, 410, 503])(
    "preserves access decisions if the HTTP %i explanation stalls for a preview or image",
    async (status) => {
      vi.useFakeTimers();
      const book = "33333333-3333-4333-8333-333333333333";
      const page = "55555555-5555-4555-8555-555555555555";
      const revision = "66666666-6666-4666-8666-666666666666";
      fetchMock.mockImplementation(() => {
        const response = new Response(null, {
          status,
          headers: { "x-request-id": "headers-received" },
        });
        const clone = response.clone();
        vi.spyOn(clone, "json").mockReturnValue(
          Promise.withResolvers<never>().promise,
        );
        vi.spyOn(response, "clone").mockReturnValue(clone);
        return Promise.resolve(response);
      });
      const preview = requestApi(
        `/books/catalog/${book}/preview`,
        okSchema,
        undefined,
        {
          timeoutMs: 500,
          maxRetries: 0,
        },
      ).catch((error: unknown) => error);
      const image = fetchAuthenticatedBlobUrl(
        `/books/catalog/${book}/pages/${page}/image?revision_id=${revision}`,
        undefined,
        500,
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(501);
      for (const error of await Promise.all([preview, image])) {
        expect(invalidatesOfflineCopy(error)).toBe(status !== 503);
        if (status === 410)
          expect(error).toMatchObject({ code: "CONTENT_INACTIVE" });
        if (status !== 503)
          expect(error).toMatchObject({
            status,
            request_id: "headers-received",
          });
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps a book endpoint's HTTP 401 when token refresh outlasts the request", async () => {
    vi.useFakeTimers();
    refreshSession.mockReturnValueOnce(Promise.withResolvers<never>().promise);
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 401,
        headers: { "x-request-id": "book-denied" },
      }),
    );
    const result = requestApi(
      "/books/catalog/book/preview",
      okSchema,
      undefined,
      {
        timeoutMs: 12_000,
        maxRetries: 0,
        bypassCache: true,
      },
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(12_001);
    const error = await result;
    expect(error).toMatchObject({
      status: 401,
      code: "AUTH_REQUIRED",
      request_id: "book-denied",
      retryable: false,
    });
    expect(invalidatesOfflineCopy(error)).toBe(true);
    expect(refreshSession).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["account", "abort"] as const)(
    "ignores a stale 401 during a stalled refresh after %s changes",
    async (reason) => {
      vi.useFakeTimers();
      const view = new AbortController();
      refreshSession.mockReturnValueOnce(
        Promise.withResolvers<never>().promise,
      );
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
      const result = requestApi(
        "/books/catalog/book/preview",
        okSchema,
        view.signal,
        {
          timeoutMs: 12_000,
          bypassCache: true,
        },
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1);
      expect(refreshSession).toHaveBeenCalledOnce();
      if (reason === "account") setApiReadCacheActorScope("parent-2");
      else view.abort();
      await vi.advanceTimersByTimeAsync(12_001);
      const error = await result;
      expect(invalidatesOfflineCopy(error)).toBe(false);
      if (reason === "abort")
        expect(error).toMatchObject({ name: "AbortError" });
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it("discards a successful refresh arriving after another family signs in", async () => {
    const refresh = Promise.withResolvers<unknown>();
    refreshSession.mockReturnValueOnce(refresh.promise);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const result = requestApi(
      "/books/catalog/book/preview",
      okSchema,
      undefined,
      {
        bypassCache: true,
      },
    ).catch((error: unknown) => error);
    await vi.waitFor(() => expect(refreshSession).toHaveBeenCalledOnce());
    setApiReadCacheActorScope("parent-2");
    refresh.resolve({
      data: { session: { access_token: "late-token-parent-1" } },
      error: null,
    });
    const error = await result;
    expect(error).toMatchObject({ code: "AUTH_REQUIRED" });
    expect(invalidatesOfflineCopy(error)).toBe(false);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("rechecks access with the new token even if discarding the first 401 stalls", async () => {
    vi.useFakeTimers();
    refreshSession.mockResolvedValueOnce({
      data: { session: { access_token: "refreshed-token-2" } },
      error: null,
    });
    const expired = new Response("expired", { status: 401 });
    const discard = vi
      .spyOn(expired.body!, "cancel")
      .mockReturnValue(Promise.withResolvers<void>().promise);
    fetchMock
      .mockResolvedValueOnce(expired)
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const result = requestApi(
      "/books/catalog/book/preview",
      okSchema,
      undefined,
      {
        timeoutMs: 500,
        bypassCache: true,
      },
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(501);
    expect(await result).toEqual({ ok: true });
    expect(discard).toHaveBeenCalledOnce();
    expect(refreshSession).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retains the denial when refresh completes after the deadline but before the timer runs", async () => {
    vi.useFakeTimers();
    refreshSession.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 501);
      return {
        data: { session: { access_token: "refreshed-token-2" } },
        error: null,
      };
    });
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 401,
        headers: { "x-request-id": "expired-before-replay" },
      }),
    );
    const result = requestApi(
      "/books/catalog/book/preview",
      okSchema,
      undefined,
      {
        timeoutMs: 500,
        bypassCache: true,
      },
    );
    await expect(result).rejects.toMatchObject({
      status: 401,
      request_id: "expired-before-replay",
    });
    await expect(result.catch(invalidatesOfflineCopy)).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("rejects after a single refresh attempt when the retried request also returns 401 (no loop)", async () => {
    refreshSession.mockResolvedValueOnce({
      data: { session: { access_token: "refreshed-token-2" } },
      error: null,
    });
    fetchMock
      .mockResolvedValueOnce(
        Response.json({ detail: "expired-1" }, { status: 401 }),
      )
      .mockResolvedValueOnce(
        Response.json({ detail: "still-invalid" }, { status: 401 }),
      );

    const result = requestApi("/profiles/me", okSchema, undefined, {
      bypassCache: true,
    });
    await expect(result).rejects.toMatchObject({
      status: 401,
      code: "AUTH_REQUIRED",
    });
    await expect(result.catch(invalidatesOfflineCopy)).resolves.toBe(true);
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent 401 refreshes into a single refreshSession() call", async () => {
    let resolveRefresh!: (value: {
      data: { session: { access_token: string } };
      error: null;
    }) => void;
    refreshSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    fetchMock.mockImplementation(async (_url, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      if (headers?.Authorization === "Bearer refreshed-token-shared") {
        return Response.json({ ok: true });
      }
      return Response.json({ detail: "expired" }, { status: 401 });
    });

    const p1 = requestApi("/books/catalog", okSchema);
    const p2 = requestApi("/profiles/me", okSchema);
    const p3 = requestApi("/voice/voices", okSchema);

    await vi.waitFor(() => expect(refreshSession).toHaveBeenCalledTimes(1));
    resolveRefresh({
      data: { session: { access_token: "refreshed-token-shared" } },
      error: null,
    });

    await expect(Promise.all([p1, p2, p3])).resolves.toEqual([
      { ok: true },
      { ok: true },
      { ok: true },
    ]);
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });
});
