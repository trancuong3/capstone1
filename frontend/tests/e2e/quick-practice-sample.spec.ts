import { expect, test, type Response } from "@playwright/test";
import {
  ids,
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
} from "../../test/browser/real-data-fixture";

const WORDS = [
  "thỏ ăn cà rốt",
  "hai con voi",
  "chim hót",
  "cá heo bơi",
  "bướm bay",
];

test("a direct child link offers five local sample phrases without scoring or generating art", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await installApiFixture(page);
  await page.addInitScript(() => {
    localStorage.setItem(
      "viread:entertainment-preferences.v1",
      JSON.stringify({
        calmSound: false,
        autoPlayFlow: false,
        autopilotEnabled: false,
      }),
    );
  });
  const requests: { path: string; method: string }[] = [];
  const recPath = `/learning/children/${ids.child}/recommendations`;
  const ownershipResponses: Response[] = [];
  const hydrationErrors: string[] = [];
  page.on("pageerror", (error) => {
    if (/hydration failed|didn't match the client/i.test(error.message)) {
      hydrationErrors.push(error.message.split("\n")[0]);
    }
  });
  // A fresh, actor-scoped dashboard summary can legitimately avoid a second profile read.
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (
      url.origin === "http://127.0.0.1:8000" &&
      response.request().method() === "GET" &&
      response.ok() &&
      [
        `/profiles/children/${ids.child}`,
        "/profiles/children",
        "/profiles/dashboard-summary",
      ].includes(url.pathname) &&
      !requests.some((r) => r.method === "GET" && r.path === recPath)
    )
      ownershipResponses.push(response);
  });
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === "http://127.0.0.1:8000")
      requests.push({ path: url.pathname, method: request.method() });
  });
  await page.route(
    `http://127.0.0.1:8000/learning/children/${ids.child}/recommendations**`,
    async (route) => {
      const headers = {
        "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
        "access-control-allow-methods": "GET,OPTIONS",
        "access-control-allow-headers":
          route.request().headers()["access-control-request-headers"] ??
          "authorization,content-type",
      };
      if (route.request().method() === "OPTIONS")
        return route.fulfill({ status: 204, headers });
      return route.fulfill({
        headers,
        json: {
          child_id: ids.child,
          child_alias: "Bé An",
          child_grade: 2,
          focus_difficult_words: [],
          mascot_greeting_vi: "Chào bé!",
          natural_break_reminder_vi: "Nghỉ mắt chút nhé.",
          primary_recommendation: {
            game_key: "MEMORY_GAME",
            zone_title_vi: "Nhớ tranh",
            game_title_vi: "Nhớ tranh",
            reason_vi: "Nhìn tranh",
            suggested_mode: "GUIDED_RECALL",
            suggested_difficulty: 1,
            target_words: [],
            href: "/entertainment/memory-game",
            priority: 1,
          },
          recommendations: [],
        },
      });
    },
  );
  await page.goto(`/entertainment?practice=1&childId=${ids.child}&from=desk`);
  const round = page.getByTestId("word-practice");
  const sampleOffer = page.getByRole("button", { name: "Chơi 5 cụm mẫu" });
  await expect(sampleOffer).toBeVisible({ timeout: 60_000 });
  await expect(round).toHaveCount(0);
  await sampleOffer.click();
  await expect(round.getByText("Cụm mẫu", { exact: true })).toBeVisible({
    timeout: 60_000,
  });
  for (const [i, word] of WORDS.entries()) {
    await expect(round.getByText(`Cụm ${i + 1}/5`)).toBeVisible();
    await expect(round.getByTestId("practice-cue")).not.toContainText(word);
    await expect(
      round.locator("[data-subject][data-effect]").first(),
    ).toBeVisible();
    if (i === 0)
      await page.screenshot({
        path: testInfo.outputPath("quick-practice.png"),
        fullPage: true,
      });
    await round
      .getByTestId("practice-choices")
      .getByRole("button", { name: word, exact: true })
      .click();
    if (i < WORDS.length - 1)
      await round.getByRole("button", { name: "Cụm tiếp theo" }).click();
  }
  await expect(
    round.getByRole("heading", { name: "Con đã ghép đúng 5 cụm!" }),
  ).toBeVisible();
  await expect(round.getByText("Cụm mẫu", { exact: true })).toBeVisible();
  await round.getByRole("button", { name: "Chọn trò khác" }).click();
  await expect(
    page.getByRole("button", { name: "Chơi 5 cụm mẫu" }),
  ).toBeFocused();
  expect(new URL(page.url()).search).toBe("?from=desk");
  expect(requests.some((r) => r.method === "GET" && r.path === recPath)).toBe(
    true,
  );
  const records = await Promise.all(
    ownershipResponses.map((response) => response.json()),
  );
  const profiles = records.flatMap((body) => body.children ?? body);
  expect(profiles).toContainEqual(
    expect.objectContaining({ id: ids.child, parent_id: ids.parent }),
  );
  expect(hydrationErrors).toEqual([]);
  expect(
    requests.filter(
      (r) =>
        r.path.includes("word-illustration") ||
        (r.method === "POST" &&
          /^\/(games|learning|voice|reading)/.test(r.path)),
    ),
  ).toEqual([]);
});

test("an inaccessible child link never starts practice or looks up that child's words", async ({
  page,
}) => {
  await installApiFixture(page);
  const unavailableId = "99999999-9999-4999-8999-999999999999";
  const requested: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.origin === "http://127.0.0.1:8000" &&
      request.method() !== "OPTIONS"
    )
      requested.push(url.pathname);
  });
  await page.goto(`/entertainment?practice=1&childId=${unavailableId}`);
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/dashboard" &&
      url.searchParams.get("reason") === "invalid",
    { timeout: 45_000 },
  );
  await expect(
    page.getByText("Hồ sơ đã thay đổi. Hãy chọn lại.", { exact: true }),
  ).toBeVisible({ timeout: 45_000 });
  expect(requested).toContain(`/profiles/children/${unavailableId}`);
  expect(
    requested.filter(
      (path) =>
        path.includes(unavailableId) && !path.startsWith("/profiles/children/"),
    ),
  ).toEqual([]);
  await expect(page.getByTestId("word-practice")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Chơi 5 cụm mẫu" }),
  ).toHaveCount(0);
});

test("the selected child's dashboard opens actual review words before local examples", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await installApiFixture(page);
  await page.addInitScript(({ parent, child }) => {
    sessionStorage.setItem("viread:selected-child:" + parent, child);
    localStorage.setItem(
      "viread:entertainment-preferences.v1",
      JSON.stringify({
        calmSound: false,
        autoPlayFlow: false,
        autopilotEnabled: false,
      }),
    );
  }, ids);
  await page.goto("/dashboard");
  const practice = page.getByTestId("quick-practice-link");
  await expect(practice).toBeVisible({ timeout: 60_000 });
  await expect(practice).toHaveAttribute(
    "href",
    `/entertainment?practice=1&childId=${ids.child}`,
  );
  await practice.click();
  const round = page.getByTestId("word-practice");
  await expect(round.getByText("Từ 1/1", { exact: true })).toBeVisible({
    timeout: 60_000,
  });
  await expect(round.getByText("Cụm mẫu", { exact: true })).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get("childId")).toBe(ids.child);
  const widths = await page.evaluate(() => ({
    client: document.documentElement.clientWidth,
    scroll: document.documentElement.scrollWidth,
  }));
  expect(widths.scroll).toBeLessThanOrEqual(widths.client);
});
