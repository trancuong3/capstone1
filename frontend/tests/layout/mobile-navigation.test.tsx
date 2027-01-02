import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createPortal } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AdminLayout } from "@/components/admin/admin-layout";
import { AppShell } from "@/components/layout/app-shell";
import { useAssistantHeaderSlot } from "@/components/layout/assistant-header-slot";
import { MobileBottomNav } from "@/components/layout/mobile-bottom-nav";
import { AppStoreProvider } from "@/components/providers/app-store-provider";
import {
  clearUserCache,
  readUserCache,
  writeUserCache,
} from "@/lib/cache/user-query-cache";
import {
  createAdminServiceFixture,
  withAdminFixture,
} from "@/test/fixtures/admin-service-fixture";
import {
  authSessionFixture,
  createAuthServiceFixture,
  withAuthFixture,
} from "@/test/fixtures/auth-service-fixture";

const navigationState = vi.hoisted(() => ({
  pathname: "/dashboard",
  refresh: vi.fn(),
  replace: vi.fn(),
}));

const profileServiceMock = vi.hoisted(() => ({
  get: vi.fn(),
  getDashboardSummary: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => navigationState.pathname,
  useRouter: () => ({
    push: vi.fn(),
    refresh: navigationState.refresh,
    replace: navigationState.replace,
  }),
}));

vi.mock("@/hooks/use-profile-service", () => ({
  useProfileService: () => profileServiceMock,
}));

describe("MobileBottomNav, AppShell and AdminLayout mobile UX", () => {
  beforeEach(() => {
    navigationState.pathname = "/dashboard";
    navigationState.refresh.mockReset();
    navigationState.replace.mockReset();
    profileServiceMock.get.mockReset();
    profileServiceMock.getDashboardSummary.mockReset();
    profileServiceMock.getDashboardSummary.mockResolvedValue({
      profile: {
        id: authSessionFixture.user.id,
        display_name: "Phụ huynh Minh",
        role: "parent",
        created_at: "2026-10-01T00:00:00Z",
        email: "parent@example.com",
        contact_phone: null,
        pending_email: null,
        email_verified: true,
        contact_info_status: "available",
        children: [],
      },
      children: [
        {
          id: "child-1",
          parent_id: authSessionFixture.user.id,
          alias: "Bé An",
          grade: 2,
          settings: {},
          created_at: "2026-10-01T00:00:00Z",
        },
      ],
      latest_sessions_by_child: {},
      source: "dashboard-summary",
    });
    clearUserCache();
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  afterEach(() => {
    clearUserCache();
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  it("keeps four child destinations visible and returns focus after closing family tools", async () => {
    const user = userEvent.setup();
    const view = render(
      withAuthFixture(
        <AppStoreProvider>
          <AppShell>
            <div>Bàn đọc</div>
          </AppShell>
        </AppStoreProvider>,
        createAuthServiceFixture(),
        { session: authSessionFixture },
      ),
    );
    const primary = within(
      view.container.querySelector<HTMLElement>(".parent-nav-links")!,
    );
    expect(
      primary.getAllByRole("link").map((link) => link.getAttribute("href")),
    ).toEqual(["/dashboard", "/books", "/book-scanner", "/entertainment"]);
    const trigger = primary.getByRole("button", { name: "Công cụ cho ba mẹ" });
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(primary.getByRole("link", { name: "Từ cần luyện" })).toHaveAttribute(
      "href",
      "/reports/difficult-words",
    );
    await user.tab();
    await user.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await user.click(trigger);
    const selected = primary.getByRole("link", { name: "Từ cần luyện" });
    await user.click(selected);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(
      primary.queryByRole("link", { name: "Từ cần luyện" }),
    ).not.toBeInTheDocument();
    expect(selected.isConnected).toBe(true);
  });

  it("renders 5 primary mobile tabs with >=48dp touch targets and opens the slide-up More sheet", async () => {
    const user = userEvent.setup();
    render(<MobileBottomNav pathname="/dashboard" />);

    const nav = screen.getByRole("navigation", {
      name: "Điều hướng nhanh trên di động",
    });
    const dashboardTab = within(nav).getByRole("link", { name: "Tổng quan" });
    const booksTab = within(nav).getByRole("link", { name: "Sách" });
    const scanTab = within(nav).getByRole("link", { name: "Quét" });
    const playTab = within(nav).getByRole("link", { name: "Chơi" });
    const moreButton = within(nav).getByRole("button", { name: "Thêm" });

    expect(dashboardTab).toHaveAttribute("aria-current", "page");
    expect(booksTab).toHaveAttribute("href", "/books");
    expect(scanTab).toHaveAttribute("href", "/book-scanner");
    expect(playTab).toHaveAttribute("href", "/entertainment");
    for (const control of [
      dashboardTab,
      booksTab,
      scanTab,
      playTab,
      moreButton,
    ]) {
      expect(control.className).toContain("min-h-12");
    }

    await user.click(moreButton);

    const dialog = screen.getByRole("dialog", { name: "Tính năng khác" });
    expect(
      within(dialog).getByRole("link", { name: /Sách của tôi/ }),
    ).toHaveAttribute("href", "/my-books");
    expect(
      within(dialog).getByRole("link", { name: /Quản lý đọc/ }),
    ).toHaveAttribute("href", "/reading-management");
    expect(
      within(dialog).getByRole("link", { name: /Lịch sử/ }),
    ).toHaveAttribute("href", "/sessions");
    expect(
      within(dialog).getByRole("link", { name: "Tiến bộ" }),
    ).toHaveAttribute("href", "/reports");
    expect(within(dialog).queryByRole("link", { name: "Chơi" })).toBeNull();
    expect(
      within(dialog).getByRole("link", { name: /Từ cần luyện/ }),
    ).toHaveAttribute("href", "/reports/difficult-words");

    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("dialog", { name: "Tính năng khác" }),
    ).not.toBeInTheDocument();
  });

  it.each(["/entertainment", "/entertainment/memory-game", "/karaoke/player"])(
    "keeps Play active throughout %s",
    (pathname) => {
      render(<MobileBottomNav pathname={pathname} />);
      expect(screen.getByRole("link", { name: "Chơi" })).toHaveAttribute(
        "aria-current",
        "page",
      );
    },
  );

  it("keeps progress and word practice distinct, and restores keyboard focus", async () => {
    const user = userEvent.setup();
    render(<MobileBottomNav pathname="/reports/difficult-words" />);
    const more = screen.getByRole("button", { name: "Thêm" });
    more.focus();
    await user.keyboard("{Enter}");
    const sheet = within(screen.getByRole("dialog"));
    expect(sheet.getByRole("link", { name: "Tiến bộ" })).not.toHaveAttribute(
      "aria-current",
    );
    expect(sheet.getByRole("link", { name: "Từ cần luyện" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await user.keyboard("{Escape}");
    expect(more).toHaveFocus();
  });

  it.each(["/reports", "/reading-preparation"])(
    "keeps the assistant in the header, clear of the controls on %s",
    (pathname) => {
      navigationState.pathname = pathname;
      function Launcher() {
        const slot = useAssistantHeaderSlot();
        return slot ? createPortal(<button>Trợ lý thử</button>, slot) : null;
      }
      render(
        withAuthFixture(
          <AppStoreProvider>
            <AppShell>
              <div>Nội dung</div>
            </AppShell>
            <Launcher />
          </AppStoreProvider>,
          createAuthServiceFixture(),
          { session: authSessionFixture },
        ),
      );
      expect(
        within(screen.getByRole("banner")).getByRole("button", {
          name: "Trợ lý thử",
        }),
      ).toBeVisible();
    },
  );

  it.each([
    ["/reports", "period_start=2026-01-01&period_end=2026-01-31"],
    ["/reports/difficult-words", "word=tre"],
    ["/sessions", "page=4"],
    ["/reading-management", ""],
  ])(
    "resets the previous reader's filters on %s",
    async (pathname, filters) => {
      navigationState.pathname = pathname;
      const summary = await profileServiceMock.getDashboardSummary();
      profileServiceMock.getDashboardSummary.mockResolvedValue({
        ...summary,
        children: [
          ...summary.children,
          { ...summary.children[0], id: "child-2", alias: "Bé Lan" },
        ],
      });
      const user = userEvent.setup();
      window.history.replaceState(
        null,
        "",
        `${pathname}?childId=child-1&${filters}`,
      );
      try {
        render(
          withAuthFixture(
            <AppStoreProvider initialChildId="child-1">
              <AppShell>
                <div>Tiến bộ của Bé An</div>
              </AppShell>
            </AppStoreProvider>,
            createAuthServiceFixture(),
            { session: authSessionFixture },
          ),
        );
        const toggle = await screen.findByTestId("header-child-switcher");
        await user.click(toggle);
        await user.click(await screen.findByRole("option", { name: /Bé Lan/ }));
        expect(navigationState.replace).toHaveBeenCalledWith(
          `${pathname}?childId=child-2`,
        );
        // The old report is still mounted until the new route is ready.
        expect(toggle).toHaveAccessibleName(/Bé An/);
      } finally {
        window.history.replaceState(null, "", "/");
      }
    },
  );

  it("lets a keyboard user choose a child in the shared header without leaving the game", async () => {
    const user = userEvent.setup();
    navigationState.pathname = "/entertainment";
    render(
      withAuthFixture(
        <AppStoreProvider>
          <AppShell>
            <div>Trò chơi</div>
          </AppShell>
        </AppStoreProvider>,
        createAuthServiceFixture(),
        { session: authSessionFixture },
      ),
    );
    const toggle = await screen.findByRole("button", { name: "Đổi nhanh bé" });
    expect(toggle).toHaveAttribute("data-testid", "header-child-switcher");
    toggle.focus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("option", { name: /Bé An/ })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAccessibleName(/Bé An/);
    expect(navigationState.replace).not.toHaveBeenCalled();
  });

  it("shows newly added profiles in the game header after leaving child management", async () => {
    const user = userEvent.setup();
    const auth = createAuthServiceFixture();
    const shell = () =>
      withAuthFixture(
        <AppStoreProvider initialChildId="child-1">
          <AppShell>
            <div>ViRead</div>
          </AppShell>
        </AppStoreProvider>,
        auth,
        { session: authSessionFixture },
      );
    const original = await profileServiceMock.getDashboardSummary();
    navigationState.pathname = "/children";
    const view = render(shell());
    await waitFor(() =>
      expect(profileServiceMock.getDashboardSummary).toHaveBeenCalledTimes(2),
    );
    profileServiceMock.getDashboardSummary.mockResolvedValue({
      ...original,
      children: [
        ...original.children,
        { ...original.children[0], id: "child-2", alias: "Bé Mai" },
      ],
    });
    clearUserCache();
    navigationState.pathname = "/entertainment";
    view.rerender(shell());
    await user.click(await screen.findByTestId("header-child-switcher"));
    expect(await screen.findByRole("option", { name: /Bé Mai/ })).toBeVisible();
  });

  it("clears the previous child's game and legacy word parameters when changing profiles", async () => {
    navigationState.pathname = "/entertainment/sentence-shooter";
    const summary = await profileServiceMock.getDashboardSummary();
    profileServiceMock.getDashboardSummary.mockResolvedValue({
      ...summary,
      children: [
        ...summary.children,
        { ...summary.children[0], id: "child-2", alias: "Bé Lan" },
      ],
    });
    window.history.replaceState(
      null,
      "",
      navigationState.pathname +
        "?mode=magic-quest&focus=voi&focusWords=voi&targetWords=voi",
    );
    const user = userEvent.setup();
    try {
      render(
        withAuthFixture(
          <AppStoreProvider initialChildId="child-1">
            <AppShell>
              <input aria-label="Câu trả lời" defaultValue="" />
            </AppShell>
          </AppStoreProvider>,
          createAuthServiceFixture(),
          { session: authSessionFixture },
        ),
      );
      const switcher = await screen.findByTestId("header-child-switcher");
      await user.type(
        screen.getByRole("textbox", { name: "Câu trả lời" }),
        "câu của An",
      );
      await user.click(switcher);
      await user.click(await screen.findByRole("option", { name: /Bé Lan/ }));
      expect(switcher).toHaveAccessibleName(/Bé Lan/);
      expect(screen.getByRole("textbox", { name: "Câu trả lời" })).toHaveValue(
        "",
      );
      expect(window.location.search).toBe("?mode=magic-quest");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("collapses AppShell mobile header and bottom nav on viread:immersive-mode and purges user cache on sign-out", async () => {
    const authService = createAuthServiceFixture();
    const user = userEvent.setup();
    writeUserCache(authSessionFixture.user.id, "dashboard-summary", {
      profile: null,
      children: [],
      latest_sessions_by_child: {},
      source: "dashboard-summary",
    });

    render(
      withAuthFixture(
        <AppStoreProvider>
          <AppShell>
            <div>Nội dung chính</div>
          </AppShell>
        </AppStoreProvider>,
        authService,
        { session: authSessionFixture },
      ),
    );

    expect(screen.getByTestId("mobile-bottom-nav")).toBeInTheDocument();
    expect(screen.getByRole("contentinfo").className).toContain("hidden");
    expect(screen.getByRole("contentinfo").className).toContain("lg:block");
    expect(
      screen.getByRole("button", { name: "Mở menu tài khoản" }).className,
    ).toContain("size-12");

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("viread:immersive-mode", {
          detail: { active: true },
        }),
      );
    });
    expect(screen.queryByTestId("mobile-bottom-nav")).not.toBeInTheDocument();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("viread:immersive-mode", {
          detail: { active: false },
        }),
      );
    });
    expect(screen.getByTestId("mobile-bottom-nav")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Mở menu tài khoản" }));
    await user.click(screen.getByRole("menuitem", { name: "Đăng xuất" }));

    await waitFor(() =>
      expect(navigationState.replace).toHaveBeenCalledWith("/login"),
    );
    expect(
      readUserCache(authSessionFixture.user.id, "dashboard-summary"),
    ).toBeNull();
  });

  it("keeps initial AppShell client render identical to SSR when localStorage has cached children (no hydration mismatch)", async () => {
    const authService = createAuthServiceFixture();
    writeUserCache(
      authSessionFixture.user.id,
      "dashboard-summary",
      {
        profile: {
          id: authSessionFixture.user.id,
          display_name: "Phụ huynh Minh",
          role: "parent",
          created_at: "2026-10-01T00:00:00Z",
          email: "parent@example.com",
          contact_phone: null,
          pending_email: null,
          email_verified: true,
          contact_info_status: "available",
          children: [],
        },
        children: [
          {
            id: "child-1",
            parent_id: authSessionFixture.user.id,
            alias: "Bé An",
            grade: 2,
            settings: {},
            created_at: "2026-10-01T00:00:00Z",
          },
        ],
        latest_sessions_by_child: {},
        source: "dashboard-summary",
      },
      { persist: "local" },
    );

    profileServiceMock.getDashboardSummary.mockImplementation(
      () => new Promise(() => {}),
    );

    const { renderToString } = await import("react-dom/server");
    const { hydrateRoot } = await import("react-dom/client");
    const element = withAuthFixture(
      <AppStoreProvider>
        <AppShell>
          <div>Nội dung chính</div>
        </AppShell>
      </AppStoreProvider>,
      authService,
      { initialUserId: authSessionFixture.user.id, session: null },
    );

    const getItemSpy = vi
      .spyOn(Storage.prototype, "getItem")
      .mockReturnValue(null);
    const ssrHtml = renderToString(element);
    getItemSpy.mockRestore();

    const container = document.createElement("div");
    container.innerHTML = ssrHtml;
    document.body.appendChild(container);

    const consoleErrors: unknown[][] = [];
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation((...args) => {
        consoleErrors.push(args);
      });

    let root: ReturnType<typeof hydrateRoot> | null = null;
    try {
      await act(async () => {
        root = hydrateRoot(container, element);
      });
      expect(consoleErrors).toEqual([]);
      await waitFor(() =>
        expect(
          within(container).getByRole("button", { name: "Đổi nhanh bé" }),
        ).toBeInTheDocument(),
      );
    } finally {
      errorSpy.mockRestore();
      await act(async () => {
        root?.unmount();
      });
      container.remove();
    }
  });

  it("renders AdminLayout compact mobile bottom nav and Admin More sheet while hiding footer below lg", async () => {
    navigationState.pathname = "/admin/books";
    const services = createAdminServiceFixture();
    const user = userEvent.setup();

    render(
      withAdminFixture(
        <AdminLayout>
          <div>Admin body</div>
        </AdminLayout>,
        services,
      ),
    );

    const mobileNav = screen.getByRole("navigation", {
      name: "Điều hướng quản trị trên di động",
    });
    expect(
      within(mobileNav).getByRole("link", { name: "Phụ huynh" }),
    ).toHaveAttribute("href", "/admin/parents");
    expect(
      within(mobileNav).getByRole("link", { name: "Kho sách" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      within(mobileNav).getByRole("link", { name: "Chất lượng" }),
    ).toHaveAttribute("href", "/admin/metadata-quality");
    expect(
      within(mobileNav).getByRole("link", { name: "Bài hát" }),
    ).toHaveAttribute("href", "/admin/karaoke");

    await user.click(within(mobileNav).getByRole("button", { name: "Thêm" }));
    const sheet = screen.getByRole("dialog", { name: "Quản trị khác" });
    expect(
      within(sheet).getByRole("link", { name: /Nhật ký/ }),
    ).toHaveAttribute("href", "/admin/audit-logs");
    expect(
      within(sheet).getByRole("link", { name: /^Đọc chữ/ }),
    ).toHaveAttribute("href", "/admin/viread-training");
    expect(
      within(sheet).getByRole("link", { name: /Vận hành/ }),
    ).toHaveAttribute("href", "/admin/health");
    expect(screen.getByRole("contentinfo").className).toContain("hidden");
    expect(screen.getByRole("contentinfo").className).toContain("lg:block");
    expect(mobileNav.className).toContain("lg:hidden");
    expect(mobileNav.className).not.toContain("xl:hidden");
  });

  it("keeps MobileBottomNav visible with bottom padding on /books catalog while keeping /books/[bookId] and /reading/[sessionId] fullscreen", () => {
    const authService = createAuthServiceFixture();

    navigationState.pathname = "/books";
    const { rerender } = render(
      withAuthFixture(
        <AppStoreProvider>
          <AppShell>
            <div>Tủ sách</div>
          </AppShell>
        </AppStoreProvider>,
        authService,
        { session: authSessionFixture },
      ),
    );

    const booksBottomNav = screen.getByTestId("mobile-bottom-nav");
    expect(booksBottomNav).toBeInTheDocument();
    expect(
      within(booksBottomNav).getByRole("link", { name: "Sách" }),
    ).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("main").className).toContain("pb-28");

    navigationState.pathname = "/books/book-123";
    rerender(
      withAuthFixture(
        <AppStoreProvider>
          <AppShell>
            <div>Chi tiết sách</div>
          </AppShell>
        </AppStoreProvider>,
        authService,
        { session: authSessionFixture },
      ),
    );
    expect(screen.queryByTestId("mobile-bottom-nav")).not.toBeInTheDocument();
    expect(screen.getByRole("main").className).not.toContain("pb-28");

    navigationState.pathname = "/reading/session-123";
    rerender(
      withAuthFixture(
        <AppStoreProvider>
          <AppShell>
            <div>Đang đọc</div>
          </AppShell>
        </AppStoreProvider>,
        authService,
        { session: authSessionFixture },
      ),
    );
    expect(screen.queryByTestId("mobile-bottom-nav")).not.toBeInTheDocument();
  });

  it("uses non-sticky mobile parent-topbar and hides MobileBottomNav below sm on /reading-preparation while preserving pb-24", () => {
    const authService = createAuthServiceFixture();
    navigationState.pathname = "/reading-preparation";

    render(
      withAuthFixture(
        <AppStoreProvider>
          <AppShell>
            <div>Chuẩn bị đọc</div>
          </AppShell>
        </AppStoreProvider>,
        authService,
        { session: authSessionFixture },
      ),
    );

    const topbar = screen.getByRole("banner");
    expect(topbar.className).toContain("relative");
    expect(topbar.className).toContain("sm:sticky");
    expect(topbar.className).not.toContain(" sticky ");

    const bottomNav = screen.getByTestId("mobile-bottom-nav");
    expect(bottomNav.parentElement?.className).toContain("hidden");
    expect(bottomNav.parentElement?.className).toContain("sm:block");
    expect(bottomNav.className).toContain("xl:hidden");
    expect(screen.getByRole("main").className).toContain("pb-24");
  });
});
