import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuthRuntimeContext } from "@/components/auth/auth-service-provider";
import { FamilyStoryweaverModal } from "@/components/books/family-storyweaver-modal";
import { AppStoreContext } from "@/components/providers/app-store-provider";
import {
  apiFetchFixture,
  installApiFetchFixture,
} from "@/test/fixtures/api-test-fixture";

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: { access_token: "test" } },
        error: null,
      }),
    },
  }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

const idea = "Một chú cá heo tìm lại tiếng chuông giữa biển";
const childId = "13000000-0000-4000-8000-000000000001";
const bookId = "14000000-0000-4000-8000-000000000001";
const otherChild = {
  id: "13000000-0000-4000-8000-000000000002",
  parent_id: "story-parent",
  alias: "Bông",
  grade: 4,
  settings: {},
  created_at: "2026-11-01T10:00:00Z",
};
const pages = [
  "Na nhặt một chiếc chuông.",
  "Na lắc chuông. Cát rơi ra.",
  "Chuông ngân dưới biển lấp lánh.",
];
const preview = {
  draft: {
    draft_id: bookId,
    pages,
    title: "Chuông của Na",
    target_words_used: ["lấp lánh"],
    expires_at: 4102444800,
    signature: "a".repeat(64),
  },
};
const reviewed = {
  ...preview.draft,
  title: "Dàn nhạc dưới biển",
  signature: "b".repeat(64),
};
const onCreated = vi.fn();
const onClose = vi.fn();

function openModal(withSelectedReader = false) {
  const user = userEvent.setup();
  const appStore = withSelectedReader
    ? {
        selectedChildId: otherChild.id,
        validatedSelectedChild: otherChild,
        selectChild: vi.fn(),
        clearSelectedChild: vi.fn(),
        setValidatedSelectedChild: vi.fn(),
      }
    : null;
  render(
    <AuthRuntimeContext.Provider
      value={{
        initializationFailure: null,
        isPasswordRecovery: false,
        lastEvent: "SIGNED_IN",
        mode: "supabase",
        status: "ready",
        session: {
          expires_at: null,
          user: {
            id: "story-parent",
            email: "parent@example.test",
            display_name: "Ba",
          },
        },
      }}
    >
      <AppStoreContext.Provider value={appStore}>
        <FamilyStoryweaverModal
          isOpen
          onClose={onClose}
          onCreated={onCreated}
        />
      </AppStoreContext.Provider>
    </AuthRuntimeContext.Provider>,
  );
  return user;
}
const posts: { path: string; body: Record<string, unknown> }[] = [];
let failRewrite = false;
let saveStatus = 201;
let delaySave = false;
let settleSave: (() => void) | undefined;
let getMode:
  "complete" | "not-found" | "partial" | "mismatch" | "not-readable" =
  "complete";
let savedDraft = preview.draft;
const checks: string[] = [];

function savedDetail(draft: typeof preview.draft) {
  return {
    book: {
      id: draft.draft_id,
      title: draft.title,
      author: "Gia đình",
      min_grade: 2,
      max_grade: 2,
      lifecycle_status: "ACTIVE",
      visibility_scope: "PARENT_PRIVATE",
      moderation_status: "ACTIVE",
      suspended_reason: null,
      source_declaration: null,
      committed_page_count: 3,
      pending_submission_count: 0,
      flagged_submission_count: 0,
      failed_submission_count: 0,
      ready_to_add_count: 0,
      readable_for_children: true,
      has_held_multipage_batch: false,
      privacy_notice: "Sách riêng",
      created_at: "2026-11-01T10:00:00Z",
    },
    pages: draft.pages.map((text, i) => ({
      page_id: "15000000-0000-4000-8000-00000000000" + (i + 1),
      page_number: i + 1,
      current_verified_revision_id:
        "16000000-0000-4000-8000-00000000000" + (i + 1),
      verified_text: text,
      verified_text_preview: text,
      image_url: "/books/page.webp",
      created_at: "2026-11-01T10:00:00Z",
    })),
    submissions: [],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  posts.length = 0;
  failRewrite = false;
  saveStatus = 201;
  delaySave = false;
  settleSave = undefined;
  getMode = "complete";
  savedDraft = preview.draft;
  checks.length = 0;
  installApiFetchFixture();
  apiFetchFixture.mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/profiles/children") {
      return Response.json([
        {
          id: childId,
          parent_id: "story-parent",
          alias: "Mít",
          grade: 2,
          created_at: "2026-11-01T10:00:00Z",
        },
        otherChild,
      ]);
    }
    if (
      path === "/books/my-books/" + bookId &&
      (init?.method ?? "GET") === "GET"
    ) {
      checks.push(path);
      if (getMode === "not-found")
        return Response.json({ detail: "Resource not found" }, { status: 404 });
      const detail = savedDetail(savedDraft);
      if (getMode === "partial") detail.pages.pop();
      if (getMode === "mismatch")
        detail.pages[0].verified_text = "Câu chuyện khác.";
      if (getMode === "not-readable") detail.book.readable_for_children = false;
      return Response.json(detail);
    }
    if (init?.method !== "POST") throw Error("Unexpected request");
    const body = JSON.parse(String(init.body));
    posts.push({ path, body });
    if (path.endsWith("/preview")) {
      if (failRewrite && body.draft) {
        return Response.json(
          { detail: "STORYWEAVER_UNAVAILABLE" },
          { status: 503 },
        );
      }
      return Response.json(
        body.draft ? { ...preview, draft: reviewed } : preview,
      );
    }
    savedDraft = body.draft as typeof preview.draft;
    if (delaySave)
      await new Promise<void>((resolve) => {
        settleSave = resolve;
      });
    if (saveStatus !== 201)
      return Response.json(
        { detail: "STORYWEAVER_UNAVAILABLE" },
        { status: saveStatus },
      );
    return Response.json(
      {
        generation_source: "AI",
        target_words_used: savedDraft.target_words_used,
        book_detail: savedDetail(savedDraft),
      },
      { status: 201 },
    );
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("Family Storyweaver", () => {
  it("loads siblings even when one reader is already selected and uses the chosen grade", async () => {
    const user = openModal(true);
    const reader = await screen.findByRole("combobox", { name: /Dành cho bé/ });
    await screen.findByRole("option", { name: /Mít/ });
    expect(reader).toHaveValue(otherChild.id);
    await user.selectOptions(reader, childId);
    await user.type(screen.getByRole("textbox", { name: /Ý tưởng/ }), idea);
    await user.click(screen.getByRole("button", { name: /Viết và xem trước/ }));
    await screen.findByText(preview.draft.title);
    expect(posts[0].body).toMatchObject({ child_id: childId, target_grade: 2 });
    expect(posts[0].body).not.toHaveProperty("alias");
    expect(posts[0].body).not.toHaveProperty("settings");
  });

  it("starts from the parent's own idea, previews, rewrites and saves only the chosen version", async () => {
    const user = openModal();
    await screen.findByRole("option", { name: /Mít/ });
    const theme = screen.getByRole("textbox", { name: /Ý tưởng/ });
    expect(theme).toHaveValue("");
    await user.type(theme, idea);
    await user.type(
      screen.getByRole("textbox", { name: /Từ luyện đọc/ }),
      "lấp lánh, LẤP LÁNH",
    );
    await user.click(screen.getByRole("button", { name: /Viết và xem trước/ }));
    for (const page of pages)
      expect(await screen.findByText(page)).toBeVisible();
    expect(screen.queryByTestId("vietnamese-readability-badge")).toBeNull();
    expect(posts).toEqual([
      {
        path: "/books/my-books/storyweaver/preview",
        body: {
          child_id: childId,
          target_grade: 2,
          theme: idea,
          title: null,
          style_mode: "PROSE",
          page_count: 3,
          custom_words: ["lấp lánh"],
        },
      },
    ]);
    expect(onCreated).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Viết bản khác/ }));
    await screen.findByText(reviewed.title);
    expect(posts[1].body.draft).toEqual(preview.draft);
    expect(onCreated).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Lưu vào tủ sách/ }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("vietnamese-readability-badge")).toBeNull();
    expect(posts[2]).toEqual({
      path: "/books/my-books/storyweaver",
      body: { ...posts[0].body, draft: reviewed },
    });
    expect(screen.getByRole("link", { name: /Đọc cùng bé/ })).toHaveAttribute(
      "href",
      expect.stringContaining(childId),
    );
  });

  it("keeps the last successful draft and the original form when a rewrite fails", async () => {
    const user = openModal();
    failRewrite = true;
    await user.type(screen.getByRole("textbox", { name: /Ý tưởng/ }), idea);
    await user.click(screen.getByRole("button", { name: /Viết và xem trước/ }));
    await user.click(
      await screen.findByRole("button", { name: /Viết bản khác/ }),
    );
    expect(
      await screen.findByText(/Chưa kết nối được dịch vụ viết truyện/),
    ).toBeVisible();
    expect(screen.getByText(preview.draft.title)).toBeVisible();
    await user.click(screen.getByRole("button", { name: /Sửa ý tưởng/ }));
    expect(screen.getByRole("textbox", { name: /Ý tưởng/ })).toHaveValue(idea);
    expect(
      screen.queryByRole("button", { name: /Lưu vào tủ sách/ }),
    ).toBeNull();
    expect(onCreated).not.toHaveBeenCalled();
  });

  async function previewStory() {
    const user = openModal();
    await user.type(screen.getByRole("textbox", { name: /Ý tưởng/ }), idea);
    await user.click(screen.getByRole("button", { name: /Viết và xem trước/ }));
    await screen.findByText(preview.draft.title);
    return user;
  }

  it("shows actual elapsed save time, prevents duplicate clicks and waits for confirmed success", async () => {
    delaySave = true;
    const user = await previewStory();
    const button = screen.getByRole("button", { name: /Lưu vào tủ sách/ });
    await user.click(button);
    expect(await screen.findByTestId("storyweaver-save-status")).toBeVisible();
    expect(
      await screen.findByText(/Đang kiểm tra toàn bộ nội dung/),
    ).toBeVisible();
    expect(button).toBeDisabled();
    await user.click(button);
    await waitFor(
      () => expect(screen.getByText(/Đã chờ [1-9] giây/)).toBeVisible(),
      { timeout: 2500 },
    );
    expect(posts.filter((x) => !x.path.endsWith("/preview"))).toHaveLength(1);
    expect(onCreated).not.toHaveBeenCalled();
    await act(async () => {
      settleSave?.();
    });
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(checks).toHaveLength(0);
  });

  it("reconciles a lost response using one owner-scoped GET of the exact completed draft", async () => {
    saveStatus = 503;
    const user = await previewStory();
    await user.click(screen.getByRole("button", { name: /Lưu vào tủ sách/ }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(checks).toEqual(["/books/my-books/" + bookId]);
    expect(posts.filter((x) => !x.path.endsWith("/preview"))).toHaveLength(1);
    expect(screen.getByTestId("storyweaver-created-card")).toBeVisible();
  });

  it.each(["not-found", "partial", "mismatch", "not-readable"] as const)(
    "keeps save outcome unknown on %s; only repeats a status read, never the POST",
    async (mode) => {
      saveStatus = 503;
      getMode = mode;
      const user = await previewStory();
      await user.click(screen.getByRole("button", { name: /Lưu vào tủ sách/ }));
      const check = await screen.findByRole("button", {
        name: /Kiểm tra sách đã lưu/,
      });
      await waitFor(() => expect(check).toBeEnabled());
      expect(screen.getByText(/Chưa xác nhận được kết quả lưu/)).toBeVisible();
      expect(onCreated).not.toHaveBeenCalled();
      expect(
        screen.queryByRole("button", { name: /Lưu vào tủ sách/ }),
      ).toBeNull();
      getMode = "complete";
      await user.click(check);
      await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
      expect(checks).toHaveLength(2);
      expect(posts.filter((x) => !x.path.endsWith("/preview"))).toHaveLength(1);
    },
  );

  it.each([401, 403])(
    "does not reconcile or falsely claim completion after HTTP %s",
    async (status) => {
      saveStatus = status;
      const user = await previewStory();
      await user.click(screen.getByRole("button", { name: /Lưu vào tủ sách/ }));
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: /Lưu vào tủ sách/ }),
        ).toBeEnabled(),
      );
      expect(onCreated).not.toHaveBeenCalled();
      expect(checks).toHaveLength(0);
    },
  );

  it("does not deliver a late result or check a departed modal after unmount", async () => {
    delaySave = true;
    const user = await previewStory();
    await user.click(screen.getByRole("button", { name: /Lưu vào tủ sách/ }));
    await waitFor(() => expect(settleSave).toBeDefined());
    cleanup();
    await act(async () => {
      settleSave?.();
    });
    expect(onCreated).not.toHaveBeenCalled();
    expect(checks).toHaveLength(0);
  });

  it("explains the six-word limit instead of silently dropping the last word", async () => {
    const user = openModal();
    await user.type(screen.getByRole("textbox", { name: /Ý tưởng/ }), "Cá heo");
    await user.type(
      screen.getByRole("textbox", { name: /Từ luyện đọc/ }),
      "ca, hát, bơi, chạy, bè, cây, lá",
    );
    await user.click(screen.getByRole("button", { name: /Viết và xem trước/ }));
    expect(await screen.findByText(/Chọn tối đa 6/)).toBeVisible();
    expect(posts).toHaveLength(0);
  });
});
