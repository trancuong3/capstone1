import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Suspense, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { ReadingPreparationScreen } from "@/components/reading/reading-preparation-screen";
import * as runtime from "@/hooks/use-auth-runtime";
import { ServiceError } from "@/lib/api/service-error";
import {
  currentEdition,
  forgetEditions,
  withholdEdition,
} from "@/lib/offline/reviewed-edition";
import { resetApiReadCacheForActorSwitch } from "@/lib/api/read-cache";
import { createDevicePermissionService } from "@/lib/api/device-permission-service";
import * as voice from "@/lib/reading/voice-preloader";
import { setSpeechPreferences } from "@/lib/reading/speech-preferences";
import {
  setVoicePolicyPreferences,
  resetVoiceLockAndPolicyForTests,
} from "@/lib/reading/session-voice-lock";
import { WithSelectedChild } from "@/test/fixtures/selected-child-test-provider";
import {
  apiFetchFixture,
  installApiFetchFixture,
} from "@/test/fixtures/api-test-fixture";
import {
  bookFixture,
  childFixture,
  pagePreviewFixture,
  TEST_BOOK_ID,
  TEST_CHILD_ID,
} from "@/test/fixtures/report-data-fixture";

const {
  pushMock,
  replaceMock,
  requestAccessMock,
  getPermissionStateMock,
  watchPermissionMock,
  createSessionMock,
  getSnapshotMock,
  devicePermissionServiceMock,
  readingServiceMock,
} = vi.hoisted(() => {
  const requestAccessMock = vi.fn();
  const getPermissionStateMock = vi.fn();
  const watchPermissionMock = vi.fn();
  const createSessionMock = vi.fn();
  const getSnapshotMock = vi.fn();
  return {
    pushMock: vi.fn(),
    replaceMock: vi.fn(),
    requestAccessMock,
    getPermissionStateMock,
    watchPermissionMock,
    createSessionMock,
    getSnapshotMock,
    devicePermissionServiceMock: {
      getSnapshot: getSnapshotMock,
      getMicrophonePermissionState: getPermissionStateMock,
      watchMicrophonePermissionState: watchPermissionMock,
      requestAccess: requestAccessMock,
      retry: vi.fn(),
    },
    readingServiceMock: { create: createSessionMock },
  };
});
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, replace: replaceMock }),
}));
vi.mock("@/hooks/use-reading-services", () => ({
  useReadingServices: () => ({
    devicePermissionService: devicePermissionServiceMock,
    readingService: readingServiceMock,
  }),
}));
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

const secondPage = {
  ...pagePreviewFixture,
  page_id: "15000000-0000-4000-8000-000000000002",
  current_verified_revision_id: "14000000-0000-4000-8000-000000000002",
  page_number: 2,
};
const quietPath = `/reading/books/${TEST_BOOK_ID}/offline-pack`;
const quietOpen = "Đọc thử không cần micro";
function pageForTrial(meta = pagePreviewFixture, text = "Bé ngủ. Mẹ về.") {
  return {
    page_id: meta.page_id,
    page_revision_id: meta.current_verified_revision_id,
    page_number: meta.page_number,
    width: 800,
    height: 1100,
    confidence: null,
    text,
    tts_audio_url: "https://media.invalid/voice.mp3",
    image_url: "https://media.invalid/page.jpg",
    words: text.split(" ").map((word, i) => ({
      word_id: `16000000-0000-4000-8000-${String(i + meta.page_number * 100).padStart(12, "0")}`,
      text: word,
      word_index: i,
      line_index: 0,
      bbox: [i * 0.12, 0.1, 0.11, 0.06],
    })),
  };
}
function quietResponse(...pages: ReturnType<typeof pageForTrial>[]) {
  return Response.json({
    pack_version: 2,
    generated_at: "2026-12-01T00:00:00Z",
    book: {
      book_id: TEST_BOOK_ID,
      title: "Vườn nhà",
      visibility_scope: "CATALOG",
      min_grade: 1,
      max_grade: 3,
      page_count: pages.length,
    },
    pages,
  });
}
let permissionChange:
  | ((
      state:
        | "checking"
        | "granted"
        | "prompt"
        | "denied"
        | "unsupported"
        | "no_device"
        | "device_busy"
        | "error",
    ) => void)
  | null = null;
let releaseMicrophone: (() => void) | null = null;

function dataResponse(input: RequestInfo | URL) {
  const path = new URL(String(input)).pathname;
  if (path === `/profiles/children/${TEST_CHILD_ID}`)
    return Response.json(childFixture);
  if (path === `/books/catalog/${TEST_BOOK_ID}`)
    return Response.json(bookFixture);
  if (path === `/books/catalog/${TEST_BOOK_ID}/preview`)
    return Response.json([pagePreviewFixture, secondPage]);
  throw new Error(`Unexpected preparation API route: ${path}`);
}
function renderPreparation(
  overrides: { pageId?: string; endPageId?: string } = {},
) {
  return render(
    <WithSelectedChild childId={TEST_CHILD_ID}>
      <AppServicesProvider>
        <ReadingPreparationScreen
          bookId={TEST_BOOK_ID}
          pageId={overrides.pageId ?? pagePreviewFixture.page_id}
          endPageId={overrides.endPageId ?? secondPage.page_id}
          confidence="0.91"
        />
      </AppServicesProvider>
    </WithSelectedChild>,
  );
}

beforeEach(() => {
  installApiFetchFixture();
  apiFetchFixture.mockImplementation(async (input) => dataResponse(input));
  pushMock.mockReset();
  replaceMock.mockReset();
  requestAccessMock.mockReset().mockResolvedValue({
    status: "granted",
    verified: true,
    message: "Microphone verified",
    mediaRecorderSupported: true,
  });
  getPermissionStateMock.mockReset().mockResolvedValue("granted");
  watchPermissionMock.mockReset().mockImplementation(async (onChange) => {
    permissionChange = onChange;
    onChange("prompt");
    return () => {
      permissionChange = null;
    };
  });
  createSessionMock.mockReset().mockResolvedValue({
    session_id: "15000000-0000-4000-8000-000000000099",
  });
  getSnapshotMock.mockReset();
  releaseMicrophone = null;
  permissionChange = null;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Shared reading preparation", () => {
  describe("when the family loses access to the book", () => {
    const owner = childFixture.parent_id;
    beforeEach(() => {
      vi.spyOn(runtime, "useAuthRuntime").mockReturnValue({
        status: "ready",
        mode: "supabase",
        initializationFailure: null,
        isPasswordRecovery: false,
        lastEvent: null,
        session: {
          user: { id: owner, email: null, display_name: null },
          expires_at: null,
        },
      });
    });
    afterEach(() => forgetEditions(owner));

    it("ignores a late successful preview after another tab has retired this edition", async () => {
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const requested = vi.fn();
      apiFetchFixture.mockImplementation(async (input) => {
        if (String(input).endsWith("/preview")) {
          requested();
          await waiting;
        }
        return dataResponse(input);
      });
      renderPreparation();
      await waitFor(() => expect(requested).toHaveBeenCalled());
      act(() => withholdEdition(owner, TEST_BOOK_ID));
      await act(async () => release());
      expect(screen.queryByText(bookFixture.title)).toBeNull();
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Sách hiện chưa sẵn sàng",
      );
      expect(
        screen.getByRole("link", { name: "Về thư viện sách" }),
      ).toHaveAttribute("href", "/books");
      expect(requestAccessMock).not.toHaveBeenCalled();
    });

    it("retires a saved edition when the preview is refused", async () => {
      apiFetchFixture.mockImplementation(async (input) =>
        String(input).endsWith("/preview")
          ? Response.json({ detail: "Not found" }, { status: 404 })
          : dataResponse(input),
      );
      renderPreparation();
      await screen.findByRole("alert");
      expect(currentEdition(owner, TEST_BOOK_ID)).toMatch(/^held:/);
      expect(screen.queryByText(bookFixture.title)).toBeNull();
    });

    it.each(["withdrawal", "denial"])(
      "does not follow a session after %s",
      async (reason) => {
        const user = userEvent.setup();
        let release!: () => void;
        const waiting = new Promise<void>((resolve) => {
          release = resolve;
        });
        createSessionMock.mockImplementationOnce(async () => {
          await waiting;
          if (reason === "denial")
            throw new ServiceError({
              code: "CONTENT_INACTIVE",
              message: "Book unavailable",
              status: 409,
              request_id: "test-session",
              retryable: false,
            });
          return { session_id: "late-session" };
        });
        renderPreparation();
        await user.click(
          await screen.findByRole("button", {
            name: "Kiểm tra và cấp quyền microphone",
          }),
        );
        act(() => withholdEdition("different-household", TEST_BOOK_ID));
        await user.click(screen.getByRole("button", { name: "Bắt đầu đọc" }));
        await waitFor(() => expect(createSessionMock).toHaveBeenCalledOnce());
        if (reason === "withdrawal")
          act(() => withholdEdition(owner, TEST_BOOK_ID));
        await act(async () => release());
        expect(pushMock).not.toHaveBeenCalled();
        expect(currentEdition(owner, TEST_BOOK_ID)).toMatch(/^held:/);
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Sách hiện chưa sẵn sàng",
        );
        expect(screen.queryByText(bookFixture.title)).toBeNull();
        expect(
          screen.queryByRole("button", { name: "Bắt đầu đọc" }),
        ).toBeNull();
      },
    );
  });

  it("never starts a device voice on mount, reconnect or preference changes in preparation or quiet reading", async () => {
    vi.stubGlobal("Worker", class {});
    const warm = vi.spyOn(voice, "warmWasmTtsIfNeeded").mockResolvedValue(true);
    const preload = vi
      .spyOn(voice, "preloadReadingVoiceEngines")
      .mockResolvedValue(undefined);
    apiFetchFixture.mockImplementation(async (input) =>
      new URL(String(input)).pathname === quietPath
        ? quietResponse(pageForTrial())
        : dataResponse(input),
    );
    const user = userEvent.setup();
    const view = renderPreparation();
    const open = await screen.findByRole("button", { name: quietOpen });
    const reconnect = async (region: "north" | "south") => {
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        setSpeechPreferences({ speed: region === "north" ? 1 : 0.85 });
        setVoicePolicyPreferences({ region });
        await vi.dynamicImportSettled();
      });
      expect(warm).not.toHaveBeenCalled();
      expect(preload).not.toHaveBeenCalled();
    };
    try {
      await reconnect("south");
      await user.click(open);
      expect(await screen.findByRole("button", { name: "ngủ." })).toBeVisible();
      await reconnect("north");
      await user.click(screen.getByRole("button", { name: "Quay lại" }));
      await reconnect("south");
      expect(requestAccessMock).not.toHaveBeenCalled();
      await user.click(
        screen.getByRole("button", {
          name: "Kiểm tra và cấp quyền microphone",
        }),
      );
      expect(preload).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
      resetVoiceLockAndPolicyForTests();
    }
  });

  it("opens only on demand, lets the child browse and spell locally, and creates no recording, audio or score", async () => {
    const preload = vi
      .spyOn(voice, "preloadReadingVoiceEngines")
      .mockResolvedValue(undefined);
    const user = userEvent.setup();
    const packs: URL[] = [];
    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname !== quietPath) return dataResponse(input);
      packs.push(url);
      expect(init?.method).toBe("GET");
      expect(init?.cache).toBe("no-store");
      expect(new Headers(init?.headers).get("authorization")).toBe(
        "Bearer isolated-test-token",
      );
      return quietResponse(
        pageForTrial(),
        pageForTrial(secondPage, "Sân trường."),
      );
    });
    renderPreparation({ endPageId: pagePreviewFixture.page_id });
    const open = await screen.findByRole("button", { name: quietOpen });
    act(() => permissionChange?.("denied"));
    expect(packs).toHaveLength(0);
    await user.click(open);
    const word = await screen.findByRole("button", { name: "ngủ." });
    expect(packs).toHaveLength(1);
    expect(Object.fromEntries(packs[0].searchParams)).toEqual({
      text_only: "true",
      page_id: pagePreviewFixture.page_id,
      page_revision_id: pagePreviewFixture.current_verified_revision_id,
    });
    expect(
      screen.queryByRole("button", { name: "Trang tiếp theo" }),
    ).toBeNull();
    expect(screen.queryByText("Sân")).toBeNull();
    expect(screen.queryByText("Mẹ")).toBeNull();
    expect(
      screen.getByText(/Không ghi âm, không chấm điểm/),
    ).toBeInTheDocument();
    await user.click(word);
    expect(
      await screen.findByRole("list", { name: "Các bước đánh vần" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Tăng cỡ chữ" }));
    expect(word.closest("p")).toHaveClass("text-[36px]");
    await user.click(screen.getByRole("button", { name: "Cụm tiếp theo" }));
    expect(screen.getByRole("button", { name: "Mẹ" })).toBeInTheDocument();
    expect(
      screen.queryByRole("list", { name: "Các bước đánh vần" }),
    ).toBeNull();
    await user.click(screen.getByRole("button", { name: "Quay lại" }));
    expect(
      await screen.findByRole("button", { name: quietOpen }),
    ).toBeEnabled();
    expect(requestAccessMock).not.toHaveBeenCalled();
    expect(createSessionMock).not.toHaveBeenCalled();
    expect(preload).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();
    expect(
      apiFetchFixture.mock.calls.every(
        ([input, init]) =>
          (!init?.method || init.method === "GET") &&
          !/media\.invalid|\/tts|\/sessions|speech/.test(String(input)),
      ),
    ).toBe(true);
  });

  it("keeps no-mic reading unscored on a failed page fetch and retries the same page only", async () => {
    const user = userEvent.setup();
    const preload = vi
      .spyOn(voice, "preloadReadingVoiceEngines")
      .mockResolvedValue(undefined);
    const packs: URL[] = [];
    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname !== quietPath) return dataResponse(input);
      packs.push(url);
      if (packs.length === 1)
        throw new TypeError("Synthetic network unavailable");
      return quietResponse(pageForTrial(secondPage, "Nắng lên."));
    });
    renderPreparation({ pageId: secondPage.page_id });
    await user.click(await screen.findByRole("button", { name: quietOpen }));
    expect(await screen.findByText(/Chưa mở được trang này/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Nắng" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Bé" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Thử lại" }));
    expect(await screen.findByRole("button", { name: "Nắng" })).toBeVisible();
    expect(packs).toHaveLength(2);
    expect(packs[0].search).toBe(packs[1].search);
    expect(packs[0].searchParams.get("page_id")).toBe(secondPage.page_id);
    expect(packs[0].searchParams.get("text_only")).toBe("true");
    expect(requestAccessMock).not.toHaveBeenCalled();
    expect(createSessionMock).not.toHaveBeenCalled();
    expect(preload).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();
  });

  it("rejects stale revisions and retries only the selected page without silently showing the first page", async () => {
    const user = userEvent.setup();
    let attempts = 0;
    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname !== quietPath) return dataResponse(input);
      expect(url.searchParams.get("page_id")).toBe(secondPage.page_id);
      attempts += 1;
      return attempts === 1
        ? quietResponse(pageForTrial(), {
            ...pageForTrial(secondPage, "Bản cũ."),
            page_revision_id: pagePreviewFixture.current_verified_revision_id,
          })
        : quietResponse(pageForTrial(secondPage, "Nắng lên."));
    });
    renderPreparation({ pageId: secondPage.page_id });
    await user.click(await screen.findByRole("button", { name: quietOpen }));
    expect(
      await screen.findByText(/Chưa mở được trang này/),
    ).toBeInTheDocument();
    expect(screen.queryByText("Bản")).toBeNull();
    expect(screen.queryByText("Bé")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Thử lại" }));
    expect(
      await screen.findByRole("button", { name: "Nắng" }),
    ).toBeInTheDocument();
    expect(attempts).toBe(2);
    expect(createSessionMock).not.toHaveBeenCalled();
  });

  it("cancels old page requests on navigation, and closes an open preview on account reset", async () => {
    const user = userEvent.setup();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstSignal: AbortSignal | null | undefined;
    apiFetchFixture.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname !== quietPath) return dataResponse(input);
      if (url.searchParams.get("page_id") === secondPage.page_id)
        return quietResponse(pageForTrial(secondPage, "Nắng lên."));
      firstSignal = init?.signal;
      await pending;
      return quietResponse(pageForTrial());
    });
    renderPreparation();
    await user.click(await screen.findByRole("button", { name: quietOpen }));
    await waitFor(() => expect(firstSignal).toBeTruthy());
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Chọn trang" }),
      "1",
    );
    expect(
      await screen.findByRole("button", { name: "Nắng" }),
    ).toBeInTheDocument();
    expect(firstSignal?.aborted).toBe(true);
    await act(async () => release());
    expect(screen.queryByRole("button", { name: "ngủ." })).toBeNull();
    act(() => resetApiReadCacheForActorSwitch());
    expect(screen.queryByTestId("quiet-reading")).toBeNull();
    expect(screen.queryByText("Nắng")).toBeNull();
    expect(
      await screen.findByRole("button", { name: quietOpen }),
    ).toBeEnabled();
  });

  it("uses one continuous phrase control, with a separate page picker and a reversible last phrase", async () => {
    const user = userEvent.setup();
    let requests = 0;
    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname !== quietPath) return dataResponse(input);
      requests++;
      return quietResponse(
        pageForTrial(),
        pageForTrial(secondPage, "Nắng lên."),
      );
    });
    renderPreparation();
    await user.click(await screen.findByRole("button", { name: quietOpen }));
    const choose = screen.getByRole("combobox", { name: "Chọn trang" });
    expect(
      screen.getByRole("heading", { name: bookFixture.title }),
    ).toBeVisible();
    expect(await screen.findByText("Cụm 1/2")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Trang tiếp theo" }),
    ).toBeNull();
    await user.dblClick(screen.getByRole("button", { name: "Cụm tiếp theo" }));
    expect(choose).toHaveDisplayValue("Trang 1");
    expect(screen.getByText("Cụm 2/2")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Tăng cỡ chữ" }));
    await user.click(screen.getByRole("button", { name: "Trang tiếp theo" }));
    expect(choose).toHaveDisplayValue("Trang 2");
    expect(
      screen.getByRole("button", { name: "Nắng" }).closest("p"),
    ).toHaveClass("text-[36px]");
    expect(
      screen.queryByRole("button", { name: "Trang tiếp theo" }),
    ).toBeNull();
    await user.click(screen.getByRole("button", { name: "Trang trước" }));
    expect(choose).toHaveDisplayValue("Trang 1");
    expect(screen.getByText("Cụm 2/2")).toBeVisible();
    await user.selectOptions(choose, "1");
    expect(screen.getByText(/Con nhớ nhất điều gì/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Đọc lại" }));
    expect(choose).toHaveDisplayValue("Trang 1");
    expect(screen.getByText("Cụm 1/2")).toBeVisible();
    expect(requests).toBe(1);
    expect(requestAccessMock).not.toHaveBeenCalled();
    expect(createSessionMock).not.toHaveBeenCalled();
  });

  it.each(["button", "keyboard"])(
    "allows immediate %s exit from a stalled page turn and ignores a late result",
    async (method) => {
      const user = userEvent.setup();
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      let pendingSignal: AbortSignal | null | undefined;
      let requests = 0;
      apiFetchFixture.mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname !== quietPath) return dataResponse(input);
        if (url.searchParams.get("page_id") === pagePreviewFixture.page_id)
          return quietResponse(pageForTrial(pagePreviewFixture, "Bé ngủ."));
        requests++;
        pendingSignal = init?.signal;
        await waiting;
        return quietResponse(pageForTrial(secondPage, "Nắng lên."));
      });
      renderPreparation();
      await user.click(await screen.findByRole("button", { name: quietOpen }));
      const turn = await screen.findByRole("button", {
        name: "Trang tiếp theo",
      });
      if (method === "keyboard") {
        turn.focus();
        await user.keyboard("{Enter}");
      } else {
        await user.dblClick(turn);
      }
      await waitFor(() => expect(requests).toBe(1));
      expect(screen.getByTestId("quiet-reading-loading")).toBeVisible();
      expect(screen.queryByRole("button", { name: "ngủ." })).toBeNull();
      if (method === "keyboard") {
        expect(screen.getByRole("article")).toHaveFocus();
        await user.keyboard("{Escape}");
      } else {
        await user.click(screen.getByRole("button", { name: "Quay lại" }));
      }
      expect(pendingSignal?.aborted).toBe(true);
      await act(async () => release());
      expect(screen.queryByTestId("quiet-reading")).toBeNull();
      expect(screen.queryByRole("button", { name: "Nắng" })).toBeNull();
      expect(createSessionMock).not.toHaveBeenCalled();
    },
  );

  it("shows a visible status while loading the book and never asks for microphone access automatically", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    apiFetchFixture.mockImplementation(async (input) => {
      if (String(input).includes("/books/catalog/")) await pending;
      return dataResponse(input);
    });
    renderPreparation();
    const status = await screen.findByText("Đang tải thông tin sách…");
    expect(status).not.toHaveClass("sr-only");
    expect(status).toHaveAttribute("role", "status");
    expect(requestAccessMock).not.toHaveBeenCalled();
    await act(async () => release());
    expect(
      await screen.findByRole("heading", { name: "Chuẩn bị đọc sách" }),
    ).toBeInTheDocument();
  });

  it("keeps a slow navigation from creating a second session on repeated taps", async () => {
    const user = userEvent.setup();
    const pendingRoute = new Promise<never>(() => {});
    function PreparationRoute() {
      const [navigating, setNavigating] = useState(false);
      if (navigating) throw pendingRoute;
      pushMock.mockImplementation(() => setNavigating(true));
      return (
        <WithSelectedChild childId={TEST_CHILD_ID}>
          <AppServicesProvider>
            <ReadingPreparationScreen bookId={TEST_BOOK_ID} />
          </AppServicesProvider>
        </WithSelectedChild>
      );
    }
    render(
      <Suspense fallback={<span>Loading route</span>}>
        <PreparationRoute />
      </Suspense>,
    );
    await user.click(
      await screen.findByRole("button", {
        name: "Kiểm tra và cấp quyền microphone",
      }),
    );
    const start = screen.getByRole("button", { name: "Bắt đầu đọc" });
    await user.click(start);
    await waitFor(() => expect(pushMock).toHaveBeenCalledOnce());
    expect(start).toBeDisabled();
    expect(start).toHaveTextContent("Đang chuẩn bị buổi đọc");
    await user.click(start);
    expect(createSessionMock).toHaveBeenCalledOnce();
  });

  it("enables retry after session creation fails without asking for microphone access again", async () => {
    const user = userEvent.setup();
    createSessionMock.mockRejectedValueOnce(new Error("Offline"));
    renderPreparation();
    await user.click(
      await screen.findByRole("button", {
        name: "Kiểm tra và cấp quyền microphone",
      }),
    );
    const start = screen.getByRole("button", { name: "Bắt đầu đọc" });
    await user.click(start);
    expect(await screen.findByText("Chưa thể bắt đầu đọc")).toBeInTheDocument();
    expect(start).toBeEnabled();
    await user.click(start);
    await waitFor(() => expect(pushMock).toHaveBeenCalledOnce());
    expect(createSessionMock).toHaveBeenCalledTimes(2);
    expect(requestAccessMock).toHaveBeenCalledOnce();
  });

  it("shows only microphone status, waits for explicit verification, then creates one session with the validated context", async () => {
    const user = userEvent.setup();
    renderPreparation();
    expect(
      await screen.findByRole("heading", { name: "Chuẩn bị đọc sách" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(new RegExp(childFixture.alias)),
    ).toBeInTheDocument();
    expect(screen.getByText(/Đã nhận diện trang 1 · 91%/)).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Kiểm tra micro" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Camera")).not.toBeInTheDocument();
    expect(getSnapshotMock).not.toHaveBeenCalled();
    expect(requestAccessMock).not.toHaveBeenCalled();
    const start = screen.getByRole("button", {
      name: "Kiểm tra và cấp quyền microphone",
    });
    expect(start).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Bắt đầu đọc" })).toBeNull();
    expect(createSessionMock).not.toHaveBeenCalled();

    await user.dblClick(start);
    await waitFor(() => expect(start).toHaveAccessibleName("Bắt đầu đọc"));
    expect(start).toBeEnabled();
    expect(requestAccessMock).toHaveBeenCalledExactlyOnceWith("microphone");
    expect(getPermissionStateMock).toHaveBeenCalledOnce();
    expect(getSnapshotMock).not.toHaveBeenCalled();
    expect(createSessionMock).not.toHaveBeenCalled();

    await user.click(start);
    await waitFor(() => expect(createSessionMock).toHaveBeenCalledOnce());
    expect(createSessionMock).toHaveBeenCalledWith({
      book_id: TEST_BOOK_ID,
      child_id: TEST_CHILD_ID,
      mode: "realtime",
      selected_page_id: pagePreviewFixture.page_id,
      selected_page_revision_id:
        pagePreviewFixture.current_verified_revision_id,
      end_page_id: secondPage.page_id,
    });
    expect(pushMock).toHaveBeenCalledWith(
      `/reading/15000000-0000-4000-8000-000000000099?state=ready&pageId=${pagePreviewFixture.page_id}`,
    );
  });

  it("blocks session creation when microphone verification fails and handles permission revocation", async () => {
    const user = userEvent.setup();
    requestAccessMock.mockResolvedValueOnce({
      status: "denied",
      verified: false,
      message: "Vui lòng cấp quyền microphone trong cài đặt trình duyệt.",
      mediaRecorderSupported: true,
    });
    renderPreparation();
    const verify = await screen.findByRole("button", {
      name: "Kiểm tra và cấp quyền microphone",
    });
    await user.click(verify);
    expect(
      await screen.findByText(
        "Vui lòng cấp quyền microphone trong cài đặt trình duyệt.",
      ),
    ).toBeInTheDocument();
    expect(verify).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Bắt đầu đọc" })).toBeNull();
    expect(createSessionMock).not.toHaveBeenCalled();

    requestAccessMock.mockResolvedValueOnce({
      status: "granted",
      verified: true,
      message: "Microphone verified",
      mediaRecorderSupported: true,
    });
    await user.click(
      screen.getByRole("button", { name: "Kiểm tra và cấp quyền microphone" }),
    );
    await waitFor(() => expect(verify).toHaveAccessibleName("Bắt đầu đọc"));
    act(() => permissionChange?.("denied"));
    await waitFor(() =>
      expect(verify).toHaveAccessibleName("Kiểm tra và cấp quyền microphone"),
    );
    expect(screen.queryByRole("button", { name: "Bắt đầu đọc" })).toBeNull();
    expect(createSessionMock).not.toHaveBeenCalled();
  });

  it.each(["granted", "denied"] as const)(
    "opens quiet reading before a late %s mic result and never starts voice or a scored session",
    async (outcome) => {
      const user = userEvent.setup();
      const warm = vi
        .spyOn(voice, "warmWasmTtsIfNeeded")
        .mockResolvedValue(true);
      const preload = vi
        .spyOn(voice, "preloadReadingVoiceEngines")
        .mockResolvedValue(undefined);
      vi.stubGlobal("Worker", class {});
      vi.stubGlobal("isSecureContext", true);
      vi.stubGlobal("MediaRecorder", class {});
      const original = Object.getOwnPropertyDescriptor(
        navigator,
        "mediaDevices",
      );
      const track = { kind: "audio", readyState: "live", stop: vi.fn() };
      let settle!: () => void;
      const mic = vi.fn(
        () =>
          new Promise((resolve, reject) => {
            settle = () =>
              outcome === "granted"
                ? resolve({
                    getAudioTracks: () => [track],
                    getTracks: () => [track],
                  })
                : reject(new DOMException("Denied", "NotAllowedError"));
          }),
      );
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: { getUserMedia: mic },
      });
      requestAccessMock.mockImplementationOnce(
        createDevicePermissionService().requestAccess,
      );
      apiFetchFixture.mockImplementation(async (input) =>
        new URL(String(input)).pathname === quietPath
          ? quietResponse(pageForTrial())
          : dataResponse(input),
      );
      try {
        renderPreparation();
        const verify = await screen.findByRole("button", {
          name: "Kiểm tra và cấp quyền microphone",
        });
        const lateWatcher = permissionChange;
        await user.click(verify);
        expect(verify).toBeDisabled();
        expect(mic).toHaveBeenCalledExactlyOnceWith({
          audio: true,
          video: false,
        });
        const entry = screen.getByRole("button", { name: quietOpen });
        expect(entry).toBeEnabled();
        await user.click(entry);
        const word = await screen.findByRole("button", { name: "ngủ." });
        expect(track.stop).not.toHaveBeenCalled();
        expect(
          screen.getByText(/Nếu còn thấy yêu cầu bật micro/),
        ).toBeVisible();
        await act(async () => {
          lateWatcher?.(outcome);
          settle();
          await vi.dynamicImportSettled();
        });
        expect(track.stop).toHaveBeenCalledTimes(outcome === "granted" ? 1 : 0);
        expect(screen.queryByText(/Nếu còn thấy yêu cầu bật micro/)).toBeNull();
        expect(word).toBeVisible();
        expect(getPermissionStateMock).not.toHaveBeenCalled();
        expect(
          screen.queryByRole("button", { name: "Bắt đầu đọc" }),
        ).toBeNull();
        await user.click(screen.getByRole("button", { name: "Quay lại" }));
        expect(
          screen.getByRole("button", {
            name: "Kiểm tra và cấp quyền microphone",
          }),
        ).toBeEnabled();
        expect(preload).not.toHaveBeenCalled();
        expect(warm).not.toHaveBeenCalled();
        expect(createSessionMock).not.toHaveBeenCalled();
        expect(pushMock).not.toHaveBeenCalled();
      } finally {
        if (original)
          Object.defineProperty(navigator, "mediaDevices", original);
        else Reflect.deleteProperty(navigator, "mediaDevices");
      }
    },
  );

  it("allows a new explicit check to reuse the browser dialog after leaving quiet mode", async () => {
    const user = userEvent.setup();
    const preload = vi
      .spyOn(voice, "preloadReadingVoiceEngines")
      .mockResolvedValue(undefined);
    requestAccessMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseMicrophone = () =>
            resolve({ status: "granted", verified: true });
        }),
    );
    apiFetchFixture.mockImplementation(async (input) =>
      new URL(String(input)).pathname === quietPath
        ? quietResponse(pageForTrial())
        : dataResponse(input),
    );
    renderPreparation();
    const verify = { name: "Kiểm tra và cấp quyền microphone" };
    await user.click(await screen.findByRole("button", verify));
    await user.click(screen.getByRole("button", { name: quietOpen }));
    await user.click(await screen.findByRole("button", { name: "Quay lại" }));
    await user.click(screen.getByRole("button", verify));
    expect(requestAccessMock).toHaveBeenCalledOnce();
    expect(preload).not.toHaveBeenCalled();
    await act(async () => releaseMicrophone?.());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Bắt đầu đọc" })).toBeEnabled(),
    );
    expect(getPermissionStateMock).toHaveBeenCalledOnce();
    expect(preload).toHaveBeenCalledOnce();
    expect(createSessionMock).not.toHaveBeenCalled();
  });

  it("prevents concurrent microphone requests", async () => {
    const preload = vi
      .spyOn(voice, "preloadReadingVoiceEngines")
      .mockResolvedValue(undefined);
    const user = userEvent.setup();
    requestAccessMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseMicrophone = () =>
            resolve({
              status: "granted",
              verified: true,
              message: "Microphone verified",
              mediaRecorderSupported: true,
            });
        }),
    );
    renderPreparation();
    const verify = await screen.findByRole("button", {
      name: "Kiểm tra và cấp quyền microphone",
    });
    expect(preload).not.toHaveBeenCalled();
    await user.click(verify);
    await user.click(verify);
    expect(requestAccessMock).toHaveBeenCalledOnce();
    expect(preload).not.toHaveBeenCalled();
    await act(async () => releaseMicrophone?.());
    expect(preload).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        bookId: TEST_BOOK_ID,
        pageId: pagePreviewFixture.page_id,
        pageRevisionId: pagePreviewFixture.current_verified_revision_id,
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Bắt đầu đọc" })).toBeEnabled(),
    );
  });

  it("does not replace an invalid explicit OCR page with the first page", async () => {
    renderPreparation({ pageId: "15000000-0000-4000-8000-000000000099" });
    expect(
      await screen.findByText(
        /Trang vừa nhận diện không nằm trong danh sách trang hợp lệ/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Bắt đầu đọc" })).toBeDisabled();
    expect(
      screen.queryByRole("button", {
        name: "Kiểm tra và cấp quyền microphone",
      }),
    ).toBeNull();
    expect(requestAccessMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: quietOpen })).toBeNull();
    expect(createSessionMock).not.toHaveBeenCalled();
  });
});
