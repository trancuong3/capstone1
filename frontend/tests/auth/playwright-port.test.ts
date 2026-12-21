// @vitest-environment node

import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function loadConfig(port?: string) {
  vi.stubEnv("PLAYWRIGHT_PORT", port);
  vi.stubEnv("PLAYWRIGHT_AUTH_FIXTURE_TOKEN", "x".repeat(64));
  const { default: config } = await import("../../playwright.config");
  return config;
}

it("keeps mock authentication off the regular ViRead server", async () => {
  const config = await loadConfig();
  const origin = config.use?.baseURL;
  expect(origin).toBe("http://127.0.0.1:3107");
  expect(config.webServer).toMatchObject({
    command: expect.stringContaining("--port 3107"),
    env: { PLAYWRIGHT_PORT: "3107" },
    url: origin,
    reuseExistingServer: false,
  });
});

it("uses a custom test port for both browser and server", async () => {
  const config = await loadConfig("3218");
  expect(config.use?.baseURL).toBe("http://127.0.0.1:3218");
  expect(config.webServer).toMatchObject({
    command: expect.stringContaining("--port 3218"),
    url: config.use?.baseURL,
  });
});

it("rejects an override that would serve test credentials on port 3000", async () => {
  await expect(loadConfig("3000")).rejects.toThrow(/3000/);
});
