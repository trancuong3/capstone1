import { expect, test } from "@playwright/test";

// No real credentials, network service, or account is used.
const dummyValue = "fixture-only-value@example.test";
const authPaths = ["/admin/login", "/login", "/register", "/forgot-password"];

test.describe("native forms without hydration", () => {
  test.use({ javaScriptEnabled: false });

  for (const path of authPaths) {
    test(`${path} cannot serialize credentials into a native GET`, async ({
      page,
    }) => {
      await page.goto(path);
      const form = page
        .locator("form")
        .filter({ has: page.locator("input[name]") })
        .first();
      await expect(form).toBeVisible();
      const disabled = await form
        .locator("input[name],button[type=submit]")
        .evaluateAll((controls) =>
          controls.every((control) => (control as HTMLInputElement).disabled),
        );
      // Simulate a filled form, including a password manager or programmatic native submit.
      // Only record transport metadata, not credential values.
      await page.route("**/*", async (route) => {
        if (route.request().isNavigationRequest()) {
          await route.fulfill({ status: 200, body: "Fixture response" });
        } else {
          await route.continue();
        }
      });
      const nextRequest = page.waitForRequest((request) =>
        request.isNavigationRequest(),
      );
      await form.evaluate((element, value) => {
        for (const input of element.querySelectorAll<HTMLInputElement>(
          "input[name]",
        )) {
          input.value = value;
        }
        HTMLFormElement.prototype.submit.call(element);
      }, dummyValue);
      const request = await nextRequest;
      expect(request.method()).toBe("POST");
      expect(new URL(request.url()).pathname).toBe("/api/auth/unhydrated");
      expect(new URL(request.url()).search).toBe("");
      expect(request.postData() ?? "").toBe("");
      expect(disabled).toBe(true);
    });
  }
});

test("direct fallback POST rejects discarded input without reflecting or redirecting", async ({
  request,
}) => {
  const response = await request.post("/api/auth/unhydrated", {
    form: { email: dummyValue, password: "synthetic-fixture-only" },
    maxRedirects: 0,
  });
  expect(response.status()).toBe(400);
  expect(response.headers()["location"]).toBeUndefined();
  expect(response.headers()["cache-control"]).toBe("no-store");
  expect(await response.text()).not.toContain(dummyValue);
  expect(await response.text()).not.toContain("synthetic-fixture-only");
});

test("Admin fields unlock only after delayed React scripts have loaded", async ({
  page,
}) => {
  const scripts = Promise.withResolvers<void>();
  await page.route("**/_next/static/**", async (route) => {
    if (route.request().resourceType() === "script") await scripts.promise;
    await route.continue();
  });
  try {
    await page.goto("/admin/login", { waitUntil: "commit" });
    await expect(page.locator('input[name="email"]')).toBeDisabled();
    await expect(page.locator('input[name="password"]')).toBeDisabled();
    await expect(page.locator('form button[type="submit"]')).toBeDisabled();
  } finally {
    scripts.resolve();
  }
  await expect(page.locator('input[name="email"]')).toBeEnabled();
  await expect(page.locator('input[name="password"]')).toBeEnabled();
  await expect(page.locator('form button[type="submit"]')).toBeEnabled();
  await expect(page).toHaveURL(/\/admin\/login$/);
});

test("direct fallback GET is not a credential-processing endpoint", async ({
  request,
}) => {
  const response = await request.get("/api/auth/unhydrated", {
    maxRedirects: 0,
  });
  expect(response.status()).toBe(405);
  expect(response.headers()["location"]).toBeUndefined();
});
