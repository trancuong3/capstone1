import { expect, test, type Page } from "@playwright/test";
import {
  PLAYWRIGHT_ORIGIN,
  createFixtureSession,
  installApiFixture,
} from "./real-data-fixture";

// Use the real browser auth client against local fixtures. No email is sent.
async function authFixture(page: Page) {
  await installApiFixture(page, { signedIn: false });
  const session = createFixtureSession();
  const firstAttempt = Promise.withResolvers<void>();
  const calls = { credentials: 0, registrations: 0, roles: 0 };
  await page.route("https://example.supabase.co/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = {
      "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
      "access-control-allow-credentials": "true",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers":
        request.headers()["access-control-request-headers"] ?? "content-type",
      "x-supabase-api-version": "2024-01-01",
    };
    if (request.method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    if (url.pathname === "/auth/v1/signup" && request.method() === "POST") {
      calls.registrations++;
      expect(request.postDataJSON().data).toEqual({
        display_name: "Ba mẹ API",
      });
      return route.fulfill({ headers, json: session.user });
    }
    if (
      url.pathname === "/auth/v1/token" &&
      url.searchParams.get("grant_type") === "password"
    ) {
      if (++calls.credentials === 1) {
        await firstAttempt.promise;
        return route.fulfill({
          status: 400,
          headers,
          json: {
            code: "invalid_credentials",
            error_code: "invalid_credentials",
            message: "Invalid login credentials",
          },
        });
      }
      return route.fulfill({ headers, json: session });
    }
    if (url.pathname === "/auth/v1/user")
      return route.fulfill({ headers, json: session.user });
    if (url.pathname === "/rest/v1/profiles") {
      calls.roles++;
      expect(url.searchParams.get("id")).toBe(`eq.${session.user.id}`);
      return route.fulfill({ headers, json: [{ role: "parent", active: 1 }] });
    }
    return route.abort();
  });
  return { calls, firstAttempt };
}

test("Registration validates both passwords and lets parents correct email without retaining passwords", async ({
  page,
}) => {
  const { calls } = await authFixture(page);
  await page.goto("/register");
  const submit = page.getByRole("button", {
    name: "Tạo tài khoản",
    exact: true,
  });
  await expect(submit).toBeEnabled();
  const name = page.locator('input[name="displayName"]');
  const email = page.locator('input[name="email"]');
  const password = page.locator('input[name="password"]');
  const confirmation = page.locator('input[name="confirmPassword"]');
  await name.fill("Ba mẹ API");
  await email.fill("parent@example.test");
  await password.fill("reading-demo-123");
  await confirmation.fill("reading-demo-124");
  await submit.click();
  const mismatch = page.getByText("Hai mật khẩu chưa khớp.");
  await expect(mismatch).toBeVisible();
  expect(calls.registrations).toBe(0);
  await password.fill("reading-demo-124");
  await expect(mismatch).toHaveCount(0);
  await confirmation.press("Enter");
  await expect(
    page.getByRole("heading", { name: "Kiểm tra email nhé" }),
  ).toBeVisible();
  expect(calls.registrations).toBe(1);
  await page.screenshot({
    path: test.info().outputPath("registration-notice.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Quay lại", exact: true }).click();
  await expect(name).toHaveValue("Ba mẹ API");
  await expect(email).toHaveValue("parent@example.test");
  await expect(password).toHaveValue("");
  await expect(confirmation).toHaveValue("");
});

test("Password login locks all methods until the response and retries into the parent dashboard", async ({
  page,
}) => {
  const { calls, firstAttempt } = await authFixture(page);
  await page.goto("/login");
  const submit = page.getByRole("button", { name: "Đăng nhập", exact: true });
  const google = page.getByRole("button", { name: /Google/ });
  await expect(submit).toBeEnabled();
  await page.locator('input[name="email"]').fill("parent@example.test");
  const password = page.locator('input[name="password"]');
  await password.fill("wrong-example");
  await password.press("Enter");
  try {
    await expect.poll(() => calls.credentials).toBe(1);
    await expect(google).toBeDisabled();
    await expect(page.getByRole("button", { name: /Facebook/ })).toBeDisabled();
    await password.press("Enter");
  } finally {
    firstAttempt.resolve();
  }
  await expect(
    page.getByText("Email hoặc mật khẩu chưa đúng. Ba mẹ thử lại nhé."),
  ).toBeVisible();
  expect(calls.credentials).toBe(1);
  await expect(google).toBeEnabled();
  await password.fill("reading-demo-123");
  await submit.click();
  await expect(page).toHaveURL(/\/dashboard(?:\?|$)/);
  expect(calls.credentials).toBe(2);
  expect(calls.roles).toBeGreaterThan(0);
});
