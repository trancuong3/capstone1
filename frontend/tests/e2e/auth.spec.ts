import { expect, test } from "@playwright/test";

import {
  installApiMock,
  OPAQUE_PARENT_ID,
} from "./opaque-box/fixtures/session";
import { mockSupabasePasswordAuth } from "./opaque-box/fixtures/tier3-4-data";

const visualRoutes = [
  { name: "login", path: "/login?state=default", heading: "Đăng nhập" },
  {
    name: "register",
    path: "/register?state=default",
    heading: "Tạo tài khoản phụ huynh",
  },
  {
    name: "forgot-submitted",
    path: "/forgot-password?state=submitted",
    heading: "Kiểm tra email nhé",
  },
  {
    name: "reset-success",
    path: "/reset-password?state=success",
    heading: "Đã đổi mật khẩu",
  },
] as const;

test.describe("Group 1 authentication UI", () => {
  test.beforeEach(async ({ page }) => {
    await installApiMock(page);
    await mockSupabasePasswordAuth(page, {
      userId: OPAQUE_PARENT_ID,
      email: "minhanh@example.com",
      role: "parent",
      signUpWithSession: true,
    });
  });

  test("the keyboard shortcut focuses the account form and mobile help clears the footer", async ({
    page,
  }) => {
    await page.goto("/login");
    await page.keyboard.press("Tab");
    const skipLink = page.locator('a[href="#account-content"]');
    await expect(skipLink).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("main")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("Email của ba mẹ")).toBeFocused();

    for (const route of [
      "/login",
      "/register",
      "/forgot-password",
      "/reset-password",
      "/admin/login",
    ]) {
      await page.setViewportSize({ width: 320, height: 640 });
      await page.goto(route);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      const header = await page.getByRole("banner").boundingBox();
      expect(header?.height, route).toBeLessThan(88);
      const help = await page
        .getByTestId("viread-assistant-launcher-wrap")
        .boundingBox();
      const footer = await page
        .getByRole("contentinfo")
        .locator("p")
        .last()
        .boundingBox();
      expect(help).not.toBeNull();
      expect(footer).not.toBeNull();
      expect(footer!.x + footer!.width, route).toBeLessThanOrEqual(help!.x);
    }
  });

  for (const route of visualRoutes) {
    test(`${route.name} is usable without horizontal overflow`, async ({
      page,
    }, testInfo) => {
      await page.goto(route.path);

      await expect(
        page.getByRole("heading", { name: route.heading }),
      ).toBeVisible();
      const widths = await page.evaluate(() => ({
        clientWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
      }));
      expect(widths.scrollWidth).toBeLessThanOrEqual(widths.clientWidth);

      await page.screenshot({
        caret: "initial",
        fullPage: true,
        path: testInfo.outputPath(`${route.name}.png`),
      });
    });
  }

  test("translated confirmation labels fit beside the password toggle at 320px", async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 320, height: 760 });
    for (const locale of ["fr", "es"]) {
      await page
        .context()
        .addCookies([{ name: "viread_locale", value: locale, url: baseURL! }]);
      await page.goto("/register");
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      const confirm = page.locator('input[name="confirmPassword"]');
      await expect(confirm).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const cut = await confirm.evaluate((input: HTMLInputElement) => {
        const label = input.labels![0];
        return label.scrollWidth - label.clientWidth;
      });
      expect(cut, locale).toBeLessThanOrEqual(1);
    }
  });

  test("login validates the password field", async ({ page }) => {
    await page.goto("/login?state=default");
    await page.getByRole("button", { name: "Đăng nhập" }).click();

    await expect(
      page.getByText("Mật khẩu cần có ít nhất 8 ký tự."),
    ).toBeVisible();
  });

  test("login links to parent registration", async ({ page }) => {
    await page.goto("/login?state=default");
    await page
      .getByRole("main")
      .getByRole("link", { name: /Đăng ký/ })
      .click();

    await expect(page).toHaveURL(/\/register$/);
    await expect(
      page.getByRole("heading", {
        name: "Tạo tài khoản phụ huynh",
      }),
    ).toBeVisible();
  });

  test("registration continues to the first child profile", async ({
    page,
  }) => {
    await page.goto("/register?state=default");
    await page.getByLabel("Họ và tên ba mẹ").fill("Nguyễn Minh Anh");
    await page.getByLabel("Email của ba mẹ").fill("minhanh@example.com");
    await page.getByLabel("Mật khẩu", { exact: true }).fill("matkhau123");
    await page.getByLabel("Nhập lại mật khẩu mới").fill("matkhau123");
    await page.getByRole("button", { name: "Tạo tài khoản" }).click();

    await expect(page).toHaveURL(/\/children\/new\?from=register$/);
  });

  test("registration exposes loading without horizontal overflow", async ({
    page,
  }) => {
    await page.goto("/register?state=loading");

    await expect(page.getByRole("status")).toHaveText("Đang tải…");
    const widths = await page.evaluate(() => ({
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    expect(widths.scrollWidth).toBeLessThanOrEqual(widths.clientWidth);
  });

  test("forgot-password completes without account enumeration", async ({
    page,
  }) => {
    await page.goto("/forgot-password?state=default");
    await page.getByLabel("Email của ba mẹ").fill("minhanh@example.com");
    await page.getByRole("button", { name: "Gửi hướng dẫn" }).click();

    await expect(
      page.getByRole("heading", { name: "Kiểm tra email nhé" }),
    ).toBeVisible();
    await expect(page.getByText(/Nếu email này đã được đăng ký/)).toBeVisible();
    await expect(page.locator('a[href^="mailto:"]')).toHaveCount(0);
    await expect(
      page.getByRole("link", { name: "Về đăng nhập" }),
    ).toHaveAttribute("href", "/login");
  });

  test("forgot-password continues through reset success and login", async ({
    page,
  }) => {
    await page.goto("/login?state=default");
    await page.getByRole("link", { name: "Quên mật khẩu?" }).click();
    await expect(page).toHaveURL(/\/forgot-password$/);
    await page.getByLabel("Email của ba mẹ").fill("minhanh@example.com");
    const recoveryRequest = page.waitForRequest(
      (request) => new URL(request.url()).pathname === "/auth/v1/recover",
    );
    await page.getByRole("button", { name: "Gửi hướng dẫn" }).click();

    await expect(
      page.getByRole("heading", { name: "Kiểm tra email nhé" }),
    ).toBeVisible();

    // Follow the app's own recovery URL so the simulated provider completes PKCE.
    const redirect = new URL((await recoveryRequest).url()).searchParams.get(
      "redirect_to",
    );
    expect(redirect).toBeTruthy();
    const recoveryLink = new URL(redirect!);
    expect(recoveryLink.origin).toBe(new URL(page.url()).origin);
    expect(recoveryLink.pathname).toBe("/reset-password");
    recoveryLink.searchParams.set("code", "fixture-recovery-code");
    await page.goto(recoveryLink.href);
    await page
      .getByLabel("Mật khẩu mới", { exact: true })
      .fill("matkhaumoi123");
    await page.getByLabel("Nhập lại mật khẩu mới").fill("matkhaumoi123");
    await page.getByRole("button", { name: "Lưu mật khẩu mới" }).click();

    await expect(
      page.getByRole("heading", { name: "Đã đổi mật khẩu" }),
    ).toBeVisible();
    await page
      .getByRole("main")
      .getByRole("link", { name: "Đăng nhập" })
      .click();
    await expect(page).toHaveURL(/\/login$/);
    await page.getByLabel("Email của ba mẹ").fill("minhanh@example.com");
    await page.getByLabel("Mật khẩu", { exact: true }).fill("matkhaumoi123");
    await page.getByRole("button", { name: "Đăng nhập" }).click();

    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(
      page.getByRole("heading", {
        name: "Góc đọc gia đình",
        level: 1,
      }),
    ).toBeVisible();
  });

  test("reset-password exposes invalid and expired recovery states", async ({
    page,
  }) => {
    await page.goto("/reset-password?state=invalid-token");
    await expect(
      page.getByRole("heading", { name: "Liên kết không hợp lệ" }),
    ).toBeVisible();

    await page.goto("/reset-password?state=expired-token");
    await expect(
      page.getByRole("heading", { name: "Liên kết đã hết hạn" }),
    ).toBeVisible();
  });
});
