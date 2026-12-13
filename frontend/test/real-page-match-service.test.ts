import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPageMatchService } from "@/lib/api/page-match-service";
import type { ReadingPageDTO } from "@/types/reading";

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: { access_token: "test-token" } },
        error: null,
      }),
    },
  }),
}));

vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

const sessionId = "11111111-1111-4111-8111-111111111111";
const pageId = "22222222-2222-4222-8222-222222222222";
const revisionId = "33333333-3333-4333-8333-333333333333";
const wordId = "44444444-4444-4444-8444-444444444444";

const page = {
  page_id: pageId,
  page_revision_id: revisionId,
  page_number: 1,
  confidence: 0.91,
  width: 600,
  height: 800,
  image_url: null,
  text: "Chú mèo",
  words: [
    {
      word_id: wordId,
      word_index: 0,
      text: "Chú",
      bbox: [0.1, 0.2, 0.12, 0.04],
    },
  ],
};

const progress = {
  session_id: sessionId,
  persisted: true,
  start_page_id: pageId,
  end_page_id: pageId,
  current_page_id: pageId,
  start_page_number: 1,
  end_page_number: 1,
  current_page_number: 1,
  current_index: 0,
  total_pages: 1,
  completed_pages: 0,
  pages: [
    {
      page_id: pageId,
      page_revision_id: revisionId,
      page_number: 1,
      page_order: 0,
      status: "IN_PROGRESS",
      started_at: null,
      completed_at: null,
    },
  ],
};

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe("real PageMatchService", () => {
  it("preserves the backend geometry decision without inferring safety from valid coordinates", async () => {
    for (const image_overlay_safe of [true, false, undefined]) {
      fetchMock.mockReset();
      fetchMock
        .mockResolvedValueOnce(Response.json(progress))
        .mockResolvedValueOnce(Response.json({ ...page, image_overlay_safe }));
      const selected = await createPageMatchService().selectPage(
        sessionId,
        pageId,
      );
      expect(selected.image_overlay_safe).toBe(image_overlay_safe);
      expect(selected.words).toEqual(page.words);
      expect(selected.page_revision_id).toBe(revisionId);
    }
  });
  it("persists page selection within the session range before loading content", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json(progress))
      .mockResolvedValueOnce(Response.json(page));

    expect(
      await createPageMatchService().selectPage(sessionId, pageId),
    ).toEqual(page);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const navigationUrl = new URL(String(fetchMock.mock.calls[0][0]));
    expect(navigationUrl.origin).toBe("http://127.0.0.1:8000");
    expect(navigationUrl.pathname).toBe(
      `/reading/sessions/${sessionId}/navigate`,
    );
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        Accept: "application/json",
      },
      body: JSON.stringify({ target_page_id: pageId }),
    });

    expect(fetchMock.mock.calls[1][0]).toBe(
      `http://127.0.0.1:8000/reading/sessions/${sessionId}/page`,
    );
  });

  it("retries the current session page", async () => {
    fetchMock.mockResolvedValue(Response.json(page));

    expect(await createPageMatchService().retryCurrentPage(sessionId)).toEqual(
      page,
    );

    expect(fetchMock.mock.calls[0][0]).toBe(
      `http://127.0.0.1:8000/reading/sessions/${sessionId}/page`,
    );
  });

  it.each([
    { session_id: wordId },
    { current_page_id: wordId },
    { current_index: 1 },
    { pages: [{ ...progress.pages[0], page_id: wordId }] },
  ])(
    "rejects inconsistent navigation progress before showing content (%j)",
    async (change) => {
      fetchMock
        .mockResolvedValueOnce(Response.json({ ...progress, ...change }))
        .mockResolvedValueOnce(Response.json(page));
      await expect(
        createPageMatchService().selectPageWithProgress!(sessionId, pageId),
      ).rejects.toThrow();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("does not combine the selected progress with a different revision returned by a later read", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json(progress))
      .mockResolvedValueOnce(
        Response.json({ ...page, page_revision_id: wordId }),
      );
    await expect(
      createPageMatchService().selectPageWithProgress!(sessionId, pageId),
    ).rejects.toThrow();
  });

  it("uses a matching prefetch once navigation is confirmed, including one that finishes during the write", async () => {
    const service = createPageMatchService();
    const prepared: { page: ReadingPageDTO | null } = { page: null };
    fetchMock.mockImplementationOnce(async () => {
      prepared.page = {
        ...page,
        words: [{ ...page.words[0], bbox: [0.1, 0.2, 0.12, 0.04] }],
      };
      return Response.json(progress);
    });

    const result = await service.selectPageWithProgress!(
      sessionId,
      pageId,
      prepared,
      "55555555-5555-4555-8555-555555555555",
    );

    expect(result.progress).toEqual(progress);
    expect(result.page).toBe(prepared.page);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      target_page_id: pageId,
      expected_current_page_id: "55555555-5555-4555-8555-555555555555",
    });
  });

  it("requests the session's current page when the prefetched revision differs", async () => {
    const service = createPageMatchService();
    const controller = new AbortController();
    const stalePage = { ...page, page_revision_id: wordId };
    fetchMock
      .mockResolvedValueOnce(Response.json(stalePage))
      .mockResolvedValueOnce(Response.json(progress))
      .mockResolvedValueOnce(Response.json(page));

    const prefetched = await service.prefetchPage!(
      sessionId,
      pageId,
      wordId,
      controller.signal,
    );
    const result = await service.selectPageWithProgress!(sessionId, pageId, {
      page: prefetched,
    });

    expect(result.page).toEqual(page);
    const urls = fetchMock.mock.calls.map(([url]) => new URL(String(url)));
    expect(urls[0].pathname).toBe(`/reading/pages/${pageId}`);
    expect(urls[0].searchParams.get("session_id")).toBe(sessionId);
    expect(urls[0].searchParams.get("revision_id")).toBe(wordId);
    expect(urls.map((url) => url.pathname)).toEqual([
      `/reading/pages/${pageId}`,
      `/reading/sessions/${sessionId}/navigate`,
      `/reading/sessions/${sessionId}/page`,
    ]);
  });
});
