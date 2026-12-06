import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/components/i18n/i18n-provider";
import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { AccountSettingsScreen } from "@/components/settings/account-settings-screen";
import { createProfileService } from "@/lib/api/profile-service";
import { LOCALE_COOKIE_NAME } from "@/lib/i18n/locales";
import type { MessagesDictionary } from "@/lib/i18n/types";
import { viMessages } from "@/messages/vi";
import {
  apiFetchFixture,
  installApiFetchFixture,
} from "@/test/fixtures/api-test-fixture";
import {
  authSessionFixture,
  createAuthServiceFixture,
  withAuthFixture,
} from "@/test/fixtures/auth-service-fixture";
import type { ParentProfileDTO } from "@/types/profile";

const supabaseMocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  onAuthStateChange: vi.fn(() => ({
    data: { subscription: { unsubscribe: vi.fn() } },
  })),
}));

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: supabaseMocks,
  }),
}));

vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

vi.mock("@/lib/api/profile-service", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/api/profile-service")>();
  return {
    ...actual,
    createProfileService: vi.fn(
      (...args: Parameters<typeof actual.createProfileService>) =>
        actual.createProfileService(...args),
    ),
  };
});

const profileFixture: ParentProfileDTO = {
  id: authSessionFixture.user.id,
  display_name: "Ba mẹ Minh Anh",
  role: "parent",
  created_at: "2026-10-01T00:00:00Z",
  email: "parent@example.com",
  contact_phone: null,
  pending_email: null,
  email_verified: true,
  contact_info_status: "available",
  children: [],
};

beforeEach(() => {
  document.cookie = `${LOCALE_COOKIE_NAME}=; Path=/; Max-Age=0`;
  window.localStorage.clear();
  document.documentElement.lang = "vi";
  document.documentElement.dir = "ltr";
  installApiFetchFixture();
  apiFetchFixture.mockResolvedValue(Response.json(profileFixture));
  supabaseMocks.getSession.mockResolvedValue({
    data: { session: { access_token: "isolated-test-token" } },
    error: null,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AccountSettingsScreen", () => {
  it("renders UI language settings card with learning-content disclaimer and switches locale live", async () => {
    const user = userEvent.setup();
    const authService = createAuthServiceFixture();
    authService.getCurrentUser.mockResolvedValue({
      ...authSessionFixture.user,
      providers: ["email"],
    });

    const loadMessages = vi.fn(
      async (locale: string): Promise<MessagesDictionary> => {
        if (locale === "ar") {
          return {
            settings: {
              account: {
                title: "إعدادات الحساب",
              },
              language: {
                heading: "لغة العرض",
              },
            },
            notifications: {
              updates: {
                localeChanged: "تم تحديث لغة العرض إلى {language}.",
              },
            },
          };
        }
        return viMessages;
      },
    );

    render(
      withAuthFixture(
        <I18nProvider loadMessages={loadMessages}>
          <AccountSettingsScreen />
        </I18nProvider>,
        authService,
        { session: authSessionFixture },
      ),
    );

    expect(
      await screen.findByRole("heading", { name: "Cài đặt tài khoản" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Ngôn ngữ hiển thị" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Sách.*giọng đọc mẫu vẫn dùng tiếng Việt/),
    ).toBeInTheDocument();

    const trigger = screen.getByRole("button", {
      name: /Chọn ngôn ngữ giao diện/i,
    });
    expect(trigger.closest('[data-variant="settings"]')).not.toBeNull();

    await user.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Chọn ngôn ngữ" });
    await user.click(within(dialog).getByRole("option", { name: /العربية/ }));

    await waitFor(() => {
      expect(document.documentElement.lang).toBe("ar");
      expect(document.documentElement.dir).toBe("rtl");
    });

    expect(
      screen.getByRole("heading", { name: "إعدادات الحساب" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "لغة العرض" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("تم تحديث لغة العرض إلى العربية."),
    ).toBeInTheDocument();
  });

  it("validates and submits password changes in default Vietnamese", async () => {
    const user = userEvent.setup();
    const authService = createAuthServiceFixture();
    authService.getCurrentUser.mockResolvedValue({
      ...authSessionFixture.user,
      providers: ["email"],
    });

    render(
      withAuthFixture(<AccountSettingsScreen />, authService, {
        session: authSessionFixture,
      }),
    );

    await user.click(
      await screen.findByRole("button", { name: "Đổi mật khẩu" }),
    );
    await user.click(screen.getByRole("button", { name: "Lưu mật khẩu mới" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Ba mẹ vui lòng nhập mật khẩu hiện tại.",
    );

    await user.type(screen.getByLabelText("Mật khẩu hiện tại"), "oldpass123");
    await user.type(screen.getByLabelText("Mật khẩu mới"), "newpass123");
    await user.type(
      screen.getByLabelText("Xác nhận mật khẩu mới"),
      "newpass123",
    );
    await user.click(screen.getByRole("button", { name: "Lưu mật khẩu mới" }));

    await waitFor(() => {
      expect(authService.changePassword).toHaveBeenCalledWith({
        currentPassword: "oldpass123",
        newPassword: "newpass123",
      });
    });
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Mật khẩu đã được cập nhật",
    );
  });

  it("renders mobile view without .settings-sheet, preserves >= 44px links, and focuses mobile password editor heading", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query === "(max-width: 767px)",
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: () => true,
      })),
    );

    const user = userEvent.setup();
    const authService = createAuthServiceFixture();
    authService.getCurrentUser.mockResolvedValue({
      ...authSessionFixture.user,
      providers: ["email"],
    });

    const { container } = render(
      withAuthFixture(<AccountSettingsScreen />, authService, {
        session: authSessionFixture,
      }),
    );

    expect(
      await screen.findByRole("heading", { name: "Cài đặt tài khoản" }),
    ).toBeInTheDocument();
    expect(container.querySelector(".settings-sheet")).toBeNull();
    expect(container.querySelector("section")?.className).not.toContain(
      "pb-24",
    );
    expect(
      screen.getByRole("link", { name: "Mở hồ sơ phụ huynh" }).className,
    ).toContain("min-h-11");

    await user.click(screen.getByRole("button", { name: "Đổi mật khẩu" }));

    const passwordHeading = await screen.findByRole("heading", {
      name: "Đổi mật khẩu",
    });
    expect(passwordHeading).toHaveFocus();
    expect(
      screen.getByRole("button", { name: "Quay lại" }).className,
    ).toContain("min-h-11");
    expect(screen.getByRole("button", { name: "Hủy" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Hủy" }));
    expect(
      await screen.findByRole("heading", { name: "Cài đặt tài khoản" }),
    ).toBeInTheDocument();
  });

  it("reuses AppServicesProvider profileService instead of creating a duplicate instance", async () => {
    const authService = createAuthServiceFixture();
    authService.getCurrentUser.mockResolvedValue({
      ...authSessionFixture.user,
      providers: ["email"],
    });
    vi.mocked(createProfileService).mockClear();

    render(
      withAuthFixture(
        <AppServicesProvider>
          <AccountSettingsScreen />
        </AppServicesProvider>,
        authService,
        { session: authSessionFixture },
      ),
    );

    expect(
      await screen.findByRole("heading", { name: "Cài đặt tài khoản" }),
    ).toBeInTheDocument();
    expect(createProfileService).toHaveBeenCalledTimes(1);
  });
});
