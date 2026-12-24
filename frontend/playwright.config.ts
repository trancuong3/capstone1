import { randomBytes } from "node:crypto";
import { defineConfig } from "@playwright/test";

import { createPlaywrightAuthFixtureHeaders } from "./lib/auth/playwright-auth-fixture";

const authFixtureToken =
  process.env.PLAYWRIGHT_AUTH_FIXTURE_TOKEN ?? randomBytes(32).toString("hex");
process.env.PLAYWRIGHT_AUTH_FIXTURE_TOKEN = authFixtureToken;
// Keep the server with mock Supabase credentials away from the local app.
const port = process.env.PLAYWRIGHT_PORT?.trim() || "3107";
if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535 || port === "3000") {
  throw new Error(
    "Choose a valid PLAYWRIGHT_PORT other than 3000. Port 3000 is reserved for ViRead.",
  );
}
process.env.PLAYWRIGHT_PORT = port;
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  expect: { timeout: 15_000 },
  retries: process.env.CI ? 2 : 0,
  reporter: [
    ["list"],
    ["html", { outputFolder: "playwright-report", open: "never" }],
    ["json", { outputFile: "test-results/e2e-report.json" }],
  ],
  use: {
    baseURL,
    extraHTTPHeaders: createPlaywrightAuthFixtureHeaders(
      "parent",
      authFixtureToken,
    ),
    serviceWorkers: "block",
    trace: "on-first-retry",
  },
  webServer: {
    command: `npm run dev -- --webpack --disable-source-maps --hostname 127.0.0.1 --port ${port}`,
    env: {
      NEXT_DIST_DIR: process.env.NEXT_DIST_DIR ?? ".next-e2e",
      NEXT_PUBLIC_API_URL:
        process.env.NEXT_PUBLIC_API_URL ?? "http://127.0.0.1:8000",
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      PLAYWRIGHT_AUTH_FIXTURES: "1",
      PLAYWRIGHT_AUTH_FIXTURE_TOKEN: authFixtureToken,
      PLAYWRIGHT_PORT: port,
    },
    url: baseURL,
    reuseExistingServer: false,
    timeout: 180_000,
  },
  workers: 2,
  projects: [
    {
      name: "desktop-chromium",
      use: {
        viewport: { width: 1440, height: 1000 },
      },
    },
    {
      name: "mobile-chromium",
      use: {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
    },
  ],
});
