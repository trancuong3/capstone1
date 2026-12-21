import { expect, test, type Page } from "@playwright/test";

import { createFixtureSession } from "../../test/browser/real-data-fixture";

const registerHeading = "Tạo tài khoản phụ huynh";

async function submitRegistration(page: Page, confirmEmail: boolean) {
  const session = createFixtureSession();
  const { user } = session;
  // The registration form uses the Supabase SDK even in development.
  // Intercept before navigating so a test can never send a real signup.
  await page.route("**/auth/v1/signup**", (route) =>
    route.fulfill({ json: confirmEmail ? user : session }),
  );
  if (!confirmEmail) {
    await page.route("**/auth/v1/user", (route) =>
      route.fulfill({ json: user }),
    );
    await page.route("**/rest/v1/profiles?**", (route) =>
      route.fulfill({ json: [{ role: "parent", active: 1 }] }),
    );
  }
  await page.goto("/register");
  await expect(
    page.getByRole("button", { name: "Tạo tài khoản" }),
  ).toBeEnabled();
  await page
    .getByLabel("Họ và tên ba mẹ")
    .fill(user.user_metadata.display_name);
  await page.getByLabel("Email của ba mẹ").fill(user.email);
  await page.getByLabel("Mật khẩu", { exact: true }).fill("matkhau123");
  await page.getByLabel("Nhập lại mật khẩu mới").fill("matkhau123");
  const signup = page.waitForRequest("**/auth/v1/signup**");
  await page.getByRole("button", { name: "Tạo tài khoản" }).click();
  const request = await signup;
  const url = new URL(request.url());
  expect(url.origin).toBe("https://example.supabase.co");
  expect(request.method()).toBe("POST");
  expect(request.postDataJSON().data).toEqual(user.user_metadata);
  expect(url.searchParams.get("redirect_to")).toBe(
    new URL("/login?auth_callback=signup", page.url()).href,
  );
}

const visualRoutes = [
  { name: "login", path: "/login?state=default", heading: "Đăng nhập" },
  {
    name: "register",
    path: "/register?state=default",
    heading: registerHeading,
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
        name: registerHeading,
      }),
    ).toBeVisible();
  });

  test("registration waits for email confirmation without a session", async ({
    page,
  }) => {
    await submitRegistration(page, true);
    await expect(
      page.getByRole("heading", { name: "Kiểm tra email nhé" }),
    ).toBeVisible();
    await expect(page).toHaveURL("/register");
  });

  test("registration continues to the first child profile", async ({
    page,
  }) => {
    await submitRegistration(page, false);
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
    await page.getByRole("button", { name: "Gửi hướng dẫn" }).click();

    await expect(
      page.getByRole("heading", { name: "Kiểm tra email nhé" }),
    ).toBeVisible();

    // The mock represents opening the provider-owned link from the email.
    await page.goto("/reset-password?state=default");
    await page
      .getByRole("textbox", { name: "Mật khẩu mới", exact: true })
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
    await page.getByLabel("Mật khẩu").fill("matkhaumoi123");
    await page.getByRole("button", { name: "Đăng nhập" }).click();

    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(
      page.getByRole("heading", {
        name: /Chào Nguyễn Minh Anh|Hôm nay mình cùng đọc nhé/,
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
