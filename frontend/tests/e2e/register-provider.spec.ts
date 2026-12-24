import { expect, test } from "@playwright/test";
import {
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
} from "../../test/browser/real-data-fixture";

for (const provider of ["google", "facebook"] as const) {
  test(`registration starts ${provider} OAuth without password signup`, async ({
    page,
  }) => {
    test.setTimeout(90000);
    await installApiFixture(page, { signedIn: false });
    let passwordSignups = 0;
    await page.route("**/auth/v1/signup**", (route) => {
      passwordSignups++;
      return route.abort();
    });
    await page.route(
      "https://example.supabase.co/auth/v1/authorize**",
      (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<html><title>OAuth test fixture</title><body>Provider intercepted</body></html>",
        }),
    );
    await page.goto("/register");
    const button = page.getByRole("button", {
      name:
        provider === "google" ? "Tiếp tục với Google" : "Tiếp tục với Facebook",
    });
    await expect(button).toBeEnabled({ timeout: 60000 });
    const [request] = await Promise.all([
      page.waitForRequest("https://example.supabase.co/auth/v1/authorize**"),
      button.click(),
    ]);
    const target = new URL(request.url());
    expect(target.searchParams.get("provider")).toBe(provider);
    expect(new URL(target.searchParams.get("redirect_to")!).origin).toBe(
      PLAYWRIGHT_ORIGIN,
    );
    expect(new URL(target.searchParams.get("redirect_to")!).pathname).toBe(
      "/auth/callback",
    );
    expect(passwordSignups).toBe(0);
    await expect(page).toHaveTitle("OAuth test fixture");
  });
}
