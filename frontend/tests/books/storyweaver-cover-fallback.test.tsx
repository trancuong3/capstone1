import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { BookCover } from "@/components/books/book-cover";
import { ParentPrivateBookManager } from "@/components/books/parent-private-book-manager";
import {
  AuthRuntimeContext,
  type AuthRuntimeState,
} from "@/components/auth/auth-service-provider";
import { AppServicesProvider } from "@/components/providers/app-services-provider";
import {
  approvedStoryweaverCover,
  isStoryweaverSourceDeclaration,
} from "@/lib/books/storyweaver-cover";
import {
  apiFetchFixture,
  installApiFetchFixture,
} from "@/test/fixtures/api-test-fixture";
import type { BookListItemDTO } from "@/types/book";
import type {
  BookAssetsSummaryDTO,
  BookPresentationAssetDTO,
} from "@/types/book-assets";

const { coverBlobMock } = vi.hoisted(() => ({
  coverBlobMock: vi.fn<(url: string, signal?: AbortSignal) => Promise<string>>(
    async () => "blob:synthetic-approved-cover",
  ),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: { access_token: "synthetic-token" } },
        error: null,
      }),
    },
  }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));
vi.mock("@/lib/api/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/api-client")>();
  return {
    ...actual,
    fetchAuthenticatedBlobUrl: coverBlobMock,
    revokePrivateBlobUrl: vi.fn(),
  };
});

const book: BookListItemDTO = {
  id: "aa000000-0000-4000-8000-000000000001",
  title: "Mầm xanh nhỏ",
  author: "Gia đình & Trạm Sáng Tạo ViRead",
  min_grade: 2,
  max_grade: 2,
  lifecycle_status: "ACTIVE",
  visibility_scope: "PARENT_PRIVATE",
};
const marker = "[SELF_AUTHORED] Trạm Sáng Tạo Sách Mỏng Gia Đình (PROSE)";
const cover: BookPresentationAssetDTO = {
  id: "bb000000-0000-4000-8000-000000000001",
  book_id: book.id,
  asset_role: "COVER",
  source_type: "USER_UPLOAD",
  media_url: "/studio/assets/bb000000-0000-4000-8000-000000000001/media",
  mime_type: "image/webp",
  asset_hash: "f".repeat(64),
  asset_version: 1,
  is_active: true,
  text_free_verified: false,
  moderation_status: "APPROVED",
  metadata: {},
  created_at: "2026-12-25T00:00:00Z",
  updated_at: "2026-12-25T00:00:00Z",
};
function summary(
  active_cover: BookPresentationAssetDTO | null,
): BookAssetsSummaryDTO {
  return {
    book_id: book.id,
    title: book.title,
    author: book.author,
    min_grade: 2,
    max_grade: 2,
    visibility_scope: "PARENT_PRIVATE",
    active_cover,
    effective_cover_source: active_cover ? "USER_UPLOAD" : "METADATA_RENDER",
    metadata_fallback: {
      palette_id: "plain",
      primary_color: "#fff",
      secondary_color: "#000",
      accent_color: "#080",
      motif: "neutral",
      title: book.title,
      author: book.author,
      grade_label: "2",
      source_type: "METADATA_RENDER",
    },
    page_illustrations: [],
    ai_image_provider_available: false,
    ai_image_provider_message_vi: "",
    v2_storage_degraded: false,
  };
}

function detail(source: string) {
  return {
    book: {
      ...book,
      moderation_status: "ACTIVE",
      suspended_reason: null,
      source_declaration: source,
      committed_page_count: 3,
      pending_submission_count: 0,
      flagged_submission_count: 0,
      failed_submission_count: 0,
      ready_to_add_count: 0,
      readable_for_children: true,
      has_held_multipage_batch: false,
      privacy_notice: "Riêng tư",
      created_at: "2026-12-25T00:00:00Z",
    },
    pages: Array.from({ length: 3 }, (_, i) => ({
      page_id: "cc000000-0000-4000-8000-00000000000" + (i + 1),
      page_number: i + 1,
      current_verified_revision_id:
        "dd000000-0000-4000-8000-00000000000" + (i + 1),
      verified_text: "Mầm xanh ở trong vườn.",
      verified_text_preview: "Mầm xanh ở trong vườn.",
      image_url: "/fixture-reviewed-page.webp",
      created_at: "2026-12-25T00:00:00Z",
    })),
    submissions: [],
  };
}
function auth(userId: string): AuthRuntimeState {
  return {
    initializationFailure: null,
    isPasswordRecovery: false,
    lastEvent: "SIGNED_IN",
    mode: "supabase",
    status: "ready",
    session: {
      expires_at: null,
      user: { id: userId, email: "parent@example.test", display_name: "Ba" },
    },
  };
}
function manager(userId = "story-parent") {
  return (
    <AuthRuntimeContext.Provider value={auth(userId)}>
      <AppServicesProvider>
        <ParentPrivateBookManager bookId={book.id} />
      </AppServicesProvider>
    </AuthRuntimeContext.Provider>
  );
}

describe("Storyweaver neutral cover", () => {
  it("recognizes only the known source marker, never a title or generic self-authored source", () => {
    expect(isStoryweaverSourceDeclaration(marker)).toBe(true);
    for (const source of [
      null,
      "",
      "Mầm xanh nhỏ",
      "[SELF_AUTHORED] Gia đình tự viết",
      marker + "abc",
    ]) {
      expect(isStoryweaverSourceDeclaration(source)).toBe(false);
    }
  });

  it("uses neutral labeled metadata without the previous balloon art; unmarked titles preserve fallback", () => {
    const { container, rerender } = render(
      <BookCover
        book={book}
        coverUrl={null}
        neutralFallbackLabel="Bìa mặc định"
      />,
    );
    expect(
      screen.getByRole("img", { name: /Bìa mặc định: Mầm xanh nhỏ/ }),
    ).toBeVisible();
    expect(
      container.querySelector('[data-cover-scene="neutral"]'),
    ).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[style*="balloon.webp"]')).toBeNull();
    rerender(<BookCover book={book} coverUrl={null} />);
    expect(
      container.querySelector('[data-cover-scene="balloon"]'),
    ).toBeTruthy();
    expect(screen.queryByText("Bìa mặc định")).toBeNull();
  });

  it("keeps a real cover before using neutral fallback on image failure", () => {
    const { container } = render(
      <BookCover
        book={book}
        coverUrl="/fixture-approved-cover.webp"
        coverSourceType="USER_UPLOAD"
        neutralFallbackLabel="Bìa mặc định"
      />,
    );
    const image = screen.getByRole("img", {
      name: /Ảnh bìa sách Mầm xanh nhỏ/,
    });
    expect(image).toHaveAttribute("src", "/fixture-approved-cover.webp");
    expect(screen.queryByText("Bìa mặc định")).toBeNull();
    fireEvent.error(image);
    expect(
      screen.getByRole("img", { name: /Bìa mặc định: Mầm xanh nhỏ/ }),
    ).toBeVisible();
    expect(container.querySelector('[style*="balloon.webp"]')).toBeNull();
  });

  it("accepts only exact, approved, active same-book assets from protected summary", () => {
    expect(approvedStoryweaverCover(book.id, summary(cover))).toEqual(cover);
    expect(approvedStoryweaverCover(book.id, summary(null))).toBeNull();
    for (const changes of [
      { book_id: "cc000000-0000-4000-8000-000000000001" },
      { is_active: false },
      { moderation_status: "PENDING" },
      { asset_role: "PAGE_ILLUSTRATION" },
      { source_type: "AI_GENERATED", text_free_verified: false },
      { media_url: "https://untrusted.example/cover" },
    ] as Partial<BookPresentationAssetDTO>[]) {
      expect(
        approvedStoryweaverCover(book.id, summary({ ...cover, ...changes })),
      ).toBeNull();
    }
    expect(
      approvedStoryweaverCover(book.id, {
        ...summary(cover),
        visibility_scope: "CATALOG",
      }),
    ).toBeNull();
  });
});

describe("owner Storyweaver manager entry point", () => {
  it.each(["missing", "approved", "denied", "unmarked"] as const)(
    "shows correct cover for %s without any write",
    async (kind) => {
      installApiFetchFixture();
      coverBlobMock.mockClear();
      const assetReads: string[] = [];
      apiFetchFixture.mockImplementation(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/books/my-books/" + book.id) {
          return Response.json(
            detail(
              kind === "unmarked" ? "[SELF_AUTHORED] Gia đình tự viết" : marker,
            ),
          );
        }
        if (path === "/studio/books/" + book.id + "/assets") {
          expect(init?.method ?? "GET").toBe("GET");
          assetReads.push(path);
          if (kind === "denied")
            return Response.json({ detail: "Access denied" }, { status: 403 });
          return Response.json(summary(kind === "approved" ? cover : null));
        }
        throw new Error("Unexpected mock request");
      });
      const { container } = render(manager());
      await screen.findByRole("heading", { name: book.title });
      if (kind === "unmarked") {
        expect(
          container.querySelector('[data-cover-scene="balloon"]'),
        ).toBeTruthy();
        expect(assetReads).toHaveLength(0);
        return;
      }
      await waitFor(() => expect(assetReads).toHaveLength(1));
      if (kind === "approved") {
        const image = await screen.findByRole("img", {
          name: /Ảnh bìa sách Mầm xanh nhỏ/,
        });
        expect(image).toHaveAttribute("src", "blob:synthetic-approved-cover");
        expect(coverBlobMock).toHaveBeenCalledWith(
          cover.media_url,
          expect.any(AbortSignal),
        );
        expect(screen.queryByText("Bìa mặc định")).toBeNull();
      } else {
        expect(
          screen.getByRole("img", { name: /Bìa mặc định: Mầm xanh nhỏ/ }),
        ).toBeVisible();
        expect(
          coverBlobMock.mock.calls.filter(([url]) =>
            String(url).startsWith("/studio/assets/"),
          ),
        ).toHaveLength(0);
      }
    },
  );

  it("ignores the old account's late asset response after switching accounts", async () => {
    installApiFetchFixture();
    coverBlobMock.mockClear();
    let owner = "story-parent";
    let resolveOld: ((response: Response) => void) | undefined;
    apiFetchFixture.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/books/my-books/" + book.id) {
        if (owner !== "story-parent")
          return Response.json(
            { detail: "Resource not found" },
            { status: 404 },
          );
        return Response.json(detail(marker));
      }
      if (path === "/studio/books/" + book.id + "/assets") {
        return new Promise<Response>((resolve) => {
          resolveOld = resolve;
        });
      }
      throw new Error("Unexpected mock request");
    });
    const view = render(manager());
    await waitFor(() => expect(resolveOld).toBeDefined());
    owner = "other-parent";
    view.rerender(manager(owner));
    await act(async () => {
      resolveOld?.(Response.json(summary(cover)));
    });
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: book.title })).toBeNull(),
    );
    expect(
      coverBlobMock.mock.calls.filter(([url]) =>
        String(url).startsWith("/studio/assets/"),
      ),
    ).toHaveLength(0);
  });
});
