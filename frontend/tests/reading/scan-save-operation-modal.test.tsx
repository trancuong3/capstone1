import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { SaveScanToMyBooksModal } from "@/components/reading/save-scan-to-my-books-modal";
import { AuthRuntimeContext } from "@/components/auth/auth-service-provider";
import { resetApiReadCacheForActorSwitch } from "@/lib/api/read-cache";
import {
  scanSaveOperationCache,
  type ScanSaveOperation,
} from "@/lib/reading/scan-save-operation";
import {
  apiFetchFixture,
  installApiFetchFixture,
} from "@/test/fixtures/api-test-fixture";

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: { access_token: "isolated-test-token" } },
        error: null,
      }),
    },
  }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const bookId = "a1000000-0000-4000-8000-000000000001";
const pageId = "a1000000-0000-4000-8000-000000000002";
const revisionId = "a1000000-0000-4000-8000-000000000003";

describe("scan save modal retries", () => {
  beforeEach(() => {
    installApiFetchFixture();
    sessionStorage.clear();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("sends the same operation ID after an unconfirmed result and a new ID only after confirmed success", async () => {
    const operations: string[] = [];
    apiFetchFixture.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/books/my-books") return Response.json([]);
      if (path !== "/books/my-books/from-scan" || init?.method !== "POST") {
        throw new Error("Unexpected isolated route");
      }
      const form = init.body as FormData;
      operations.push(String(form.get("operation_id")));
      expect(form.get("ocr_text")).toBe("Con mèo nhỏ.");
      if (operations.length === 1) {
        return Response.json(
          { detail: { code: "SCAN_SAVE_OUTCOME_UNKNOWN" } },
          { status: 503 },
        );
      }
      return Response.json({
        book_id: bookId,
        page_id: pageId,
        revision_id: revisionId,
        page_number: 1,
        title: "Con mèo nhỏ",
        visibility_scope: "PARENT_PRIVATE",
        reader_href: `/books/${bookId}?pageId=${pageId}`,
      });
    });

    const file = new File(["synthetic"], "page.png", { type: "image/png" });
    const props = {
      file,
      fileName: file.name,
      ocrText: "Con mèo nhỏ.",
      scanJobId: "synthetic-scan-job",
      onClose: vi.fn(),
    };
    const view = (open: boolean) => (
      <AuthRuntimeContext.Provider
        value={{
          hasProvider: true,
          status: "ready",
          mode: "supabase",
          initializationFailure: null,
          isPasswordRecovery: false,
          lastEvent: "SIGNED_IN",
          session: {
            expires_at: null,
            user: { id: "synthetic-parent", email: null, display_name: null },
          },
        }}
      >
        <AppServicesProvider>
          <SaveScanToMyBooksModal {...props} open={open} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>
    );
    const user = userEvent.setup();
    const mounted = render(view(true));
    const save = () =>
      screen.getByRole("button", { name: "Lưu thành sách mới" });
    await user.click(save());
    expect(
      await screen.findByText(/Chưa thể xác nhận kết quả lưu/),
    ).toBeVisible();
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatch(/^[a-f\d-]{36}$/i);
    mounted.rerender(view(false));
    mounted.rerender(view(true));
    await user.click(save());
    await screen.findByText("Đã lưu vào Sách của tôi!");
    expect(operations).toEqual([operations[0], operations[0]]);
    mounted.rerender(view(false));
    mounted.rerender(view(true));
    await user.click(save());
    await waitFor(() => expect(operations).toHaveLength(3));
    expect(operations[2]).not.toBe(operations[0]);
    await screen.findByText("Đã lưu vào Sách của tôi!");
  });

  it("does not upload a prior actor's scan when the actor changes during operation setup", async () => {
    const uploads = vi.fn();
    apiFetchFixture.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/books/my-books") return Response.json([]);
      uploads();
      throw new Error("A stale actor must never upload");
    });
    let resolve!: (operation: ScanSaveOperation) => void;
    const get = vi.spyOn(scanSaveOperationCache, "get").mockImplementation(
      () =>
        new Promise<ScanSaveOperation>((done) => {
          resolve = done;
        }),
    );
    const confirm = vi.fn();
    try {
      render(
        <AuthRuntimeContext.Provider
          value={{
            hasProvider: true,
            status: "ready",
            mode: "supabase",
            initializationFailure: null,
            isPasswordRecovery: false,
            lastEvent: "SIGNED_IN",
            session: {
              expires_at: null,
              user: {
                id: "synthetic-parent-other",
                email: null,
                display_name: null,
              },
            },
          }}
        >
          <AppServicesProvider>
            <SaveScanToMyBooksModal
              open
              file={new File(["synthetic"], "page.png", { type: "image/png" })}
              fileName="page.png"
              ocrText="Con mèo nhỏ."
              scanJobId="synthetic-scan-job-2"
              onClose={vi.fn()}
            />
          </AppServicesProvider>
        </AuthRuntimeContext.Provider>,
      );
      await userEvent
        .setup()
        .click(screen.getByRole("button", { name: "Lưu thành sách mới" }));
      await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
      act(() => resetApiReadCacheForActorSwitch());
      await act(async () => resolve({ id: bookId, confirm }));
      expect(uploads).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expect(
        screen.queryByText("Đã lưu vào Sách của tôi!"),
      ).not.toBeInTheDocument();
    } finally {
      get.mockRestore();
    }
  });
});
