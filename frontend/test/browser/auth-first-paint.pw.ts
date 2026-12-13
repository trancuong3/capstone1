import { expect, test } from "@playwright/test";

for (const path of ["/login", "/register", "/forgot-password"]) {
  test(`keeps early input while ${path} becomes interactive`, async ({
    page,
  }) => {
    let release!: () => void;
    const scripts = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.hostname !== "127.0.0.1") return route.abort("blockedbyclient");
      if (url.port === "8000" && url.pathname === "/health") {
        return route.fulfill({
          headers: { "access-control-allow-origin": "*" },
          json: { status: "ok" },
        });
      }
      if (request.resourceType() === "script") await scripts;
      return route.continue();
    });
    try {
      await page.goto(path, { waitUntil: "commit" });
      const submit = page.locator('form button[type="submit"]');
      const email = page.getByLabel("Email của ba mẹ", { exact: true });
      const language = page
        .locator('[data-variant] button[aria-haspopup="dialog"]:visible')
        .first();
      const example = "early-entry@example.invalid";
      await expect(email).toBeVisible();
      await expect(submit).toBeDisabled();
      await email.fill(example);
      await expect(email).toHaveValue(example);
      const password = page.locator('input[type="password"]').first();
      if (path !== "/forgot-password") await password.fill("example-only");
      await expect.soft(language).toBeDisabled({ timeout: 1000 });
      release();
      await expect(submit).toBeEnabled();
      await expect(email).toHaveValue(example);
      if (path !== "/forgot-password")
        await expect(password).toHaveValue("example-only");
      await language.click();
      await expect(language).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("Escape");
      await expect(email).toHaveValue(example);
    } finally {
      release();
    }
  });
}
