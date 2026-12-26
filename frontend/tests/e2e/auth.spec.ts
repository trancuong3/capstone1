import { expect, test, type Page } from "@playwright/test";

import {
  createFixtureSession,
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
} from "../../test/browser/real-data-fixture";

const registerHeading = "Tạo tài khoản phụ huynh";

async function recoveryFixture(page: Page) {
  await installApiFixture(page, { signedIn: false });
  const session = createFixtureSession();
  const calls = { emails: 0, exchanges: 0, changes: 0, logins: 0 };
  await page.route("https://example.supabase.co/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = {
      "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
      "access-control-allow-credentials": "true",
      "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
      "access-control-allow-headers":
        request.headers()["access-control-request-headers"] ?? "content-type",
      "x-supabase-api-version": "2024-01-01",
    };
    if (request.method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    if (url.pathname === "/auth/v1/recover" && request.method() === "POST") {
      expect(url.searchParams.get("redirect_to")).toBe(
        PLAYWRIGHT_ORIGIN + "/reset-password",
      );
      expect(request.postDataJSON().code_challenge_method).toBe("s256");
      calls.emails++;
      return route.fulfill({ headers, json: {} });
    }
    if (url.pathname === "/auth/v1/token") {
      const grant = url.searchParams.get("grant_type");
      if (grant === "pkce") {
        expect(request.postDataJSON().auth_code).toBe("recovery-fixture");
        expect(Boolean(request.postDataJSON().code_verifier)).toBe(true);
        calls.exchanges++;
      } else if (grant === "password") calls.logins++;
      else return route.abort();
      return route.fulfill({ headers, json: session });
    }
    if (url.pathname === "/auth/v1/user") {
      if (request.method() === "PUT") {
        expect(calls.exchanges).toBe(1);
        calls.changes++;
      }
      return route.fulfill({ headers, json: session.user });
    }
    if (url.pathname === "/auth/v1/logout")
      return route.fulfill({ headers, status: 204 });
    if (url.pathname === "/rest/v1/profiles")
      return route.fulfill({ headers, json: [{ role: "parent", active: 1 }] });
    return route.abort();
  });
  return calls;
}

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
      const assistant = page
        .getByRole("banner")
        .getByTestId("viread-assistant-launcher");
      await expect(assistant).toBeVisible();
      await expect(page.getByTestId("viread-assistant-launcher")).toHaveCount(
        1,
      );
      expect((await assistant.boundingBox())!.height).toBeGreaterThanOrEqual(
        44,
      );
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

  for (const provider of ["google", "facebook"] as const) {
    test(`registration starts ${provider} OAuth without password signup`, async ({
      page,
    }) => {
      await installApiFixture(page, { signedIn: false });
      let passwordSignups = 0;
      await page.route("**/auth/v1/signup**", (route) => {
        passwordSignups++;
        return route.abort();
      });
      // Terminate the SDK's provider navigation at the test fixture. No real
      // OAuth provider or account is accessed by this browser test.
      await page.route(
        "https://example.supabase.co/auth/v1/authorize**",
        (route) =>
          route.fulfill({
            contentType: "text/html",
            body: "<html><title>OAuth test fixture</title><body>Provider intercepted</body></html>",
          }),
      );
      await page.goto("/register");
      const authorize = page.waitForRequest(
        "https://example.supabase.co/auth/v1/authorize**",
      );
      await page
        .getByRole("button", {
          name:
            provider === "google"
              ? "Tiếp tục với Google"
              : "Tiếp tục với Facebook",
        })
        .click();
      const url = new URL((await authorize).url());
      expect(url.searchParams.get("provider")).toBe(provider);
      expect(url.searchParams.get("redirect_to")).toBe(
        PLAYWRIGHT_ORIGIN + "/auth/callback",
      );
      expect(passwordSignups).toBe(0);
    });
  }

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
    const calls = await recoveryFixture(page);
    await page.goto("/forgot-password?state=default");
    await page.getByLabel("Email của ba mẹ").fill("minhanh@example.com");
    await page.getByRole("button", { name: "Gửi hướng dẫn" }).click();

    await expect(
      page.getByRole("heading", { name: "Kiểm tra email nhé" }),
    ).toBeVisible();
    await expect(page.getByText(/Nếu email này đã được đăng ký/)).toBeVisible();
    expect(calls.emails).toBe(1);
    await expect(page.locator('a[href^="mailto:"]')).toHaveCount(0);
    await expect(
      page.getByRole("link", { name: "Về đăng nhập" }),
    ).toHaveAttribute("href", "/login");
  });

  test("forgot-password continues through reset success and login", async ({
    page,
  }) => {
    const calls = await recoveryFixture(page);
    await page.goto("/login?state=default");
    await page.getByRole("link", { name: "Quên mật khẩu?" }).click();
    await expect(page).toHaveURL(/\/forgot-password$/);
    await page.getByLabel("Email của ba mẹ").fill("minhanh@example.com");
    await page.getByRole("button", { name: "Gửi hướng dẫn" }).click();

    await expect(
      page.getByRole("heading", { name: "Kiểm tra email nhé" }),
    ).toBeVisible();

    // The mock represents opening the provider-owned link from the email.
    await page.goto("/reset-password?code=recovery-fixture");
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
    await page.getByLabel("Mật khẩu", { exact: true }).fill("matkhaumoi123");
    await page.getByRole("button", { name: "Đăng nhập" }).click();

    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(
      page.getByRole("heading", {
        name: "Góc đọc gia đình",
      }),
    ).toBeVisible();
    expect(calls).toEqual({ emails: 1, exchanges: 1, changes: 1, logins: 1 });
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
