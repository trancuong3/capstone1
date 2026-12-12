import { expect, test } from "@playwright/test";
import {
  DEFAULT_TIMESTAMP,
  IDS,
  installMockApi,
  seedParentSession,
} from "./vercel-smoothness/fixtures/mock-api";

test("parent can review, rewrite and keep just one private story", async ({
  page,
}, testInfo) => {
  test.setTimeout(150_000);
  const tracker = await installMockApi(page, { includePrivateBooks: false });
  // Match the server's parent fixture so auth hydration does not simulate an
  // account switch and intentionally clear the private form mid-click.
  await seedParentSession(page.context(), {
    userId: "11111111-1111-4111-8111-111111111111",
  });
  const pages = [
    "Gió cuốn chiếc lá đi.\n— Kiến ơi, thuyền trôi rồi!\n— Mình cùng tìm nhé!",
    "Lá mắc bên một hòn sỏi.\n— Mình đẩy thuyền ra nhé?\n— Tớ sẽ giữ mái chèo.",
    "Thuyền lá lướt trên dòng nước.\n— Nhìn kìa, bến ở ngay đây!\n— Chúng mình về đến nhà rồi!",
  ];
  const readability = {
    syllable_count: 54,
    sentence_count: 9,
    avg_syllables_per_sentence: 6,
    complex_phonics_ratio: 0.28,
    multisyllable_ratio: 0.15,
    decodable_syllable_ratio: 1,
    estimated_grade_band: "GRADE_1",
    estimated_min_grade: 1,
    estimated_max_grade: 1,
    grade_match_status: "MATCHED",
    phonics_readiness_score: 96,
  };
  const makeDraft = (version: number) => ({
    draft_id: IDS.privateBook,
    title: version === 1 ? "Thuyền lá đi đâu?" : "Bến đỗ của Kiến",
    pages,
    target_words_used: ["mái chèo"],
    expires_at: 4102444800,
    signature: String(version).repeat(64),
  });
  let versions = 0;
  let saves = 0;
  await page.route("**/books/my-books/storyweaver**", async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.fallback();
    const input = req.postDataJSON();
    expect(input.style_mode).toBe("DUET_DIALOGUE");
    expect(input.custom_words).toEqual(["mái chèo"]);
    if (req.url().endsWith("/preview")) {
      if (versions) expect(input.draft).toEqual(makeDraft(versions));
      versions++;
      return route.fulfill({
        json: { draft: makeDraft(versions), readability },
      });
    }
    saves++;
    expect(input.draft).toEqual(makeDraft(2));
    return route.fulfill({
      status: 201,
      json: {
        generation_source: "AI",
        target_words_used: ["mái chèo"],
        readability,
        book_detail: {
          book: {
            id: IDS.privateBook,
            title: makeDraft(2).title,
            author: "Gia đình",
            min_grade: 1,
            max_grade: 1,
            lifecycle_status: "ACTIVE",
            visibility_scope: "PARENT_PRIVATE",
            moderation_status: "ACTIVE",
            suspended_reason: null,
            source_declaration: null,
            committed_page_count: 3,
            pending_submission_count: 0,
            flagged_submission_count: 0,
            failed_submission_count: 0,
            ready_to_add_count: 0,
            readable_for_children: true,
            has_held_multipage_batch: false,
            privacy_notice: "Sách riêng",
            created_at: DEFAULT_TIMESTAMP,
          },
          pages: pages.map((text, i) => ({
            page_id: [IDS.privatePage1, IDS.page1, IDS.page2][i],
            page_number: i + 1,
            current_verified_revision_id: null,
            verified_text: text,
            verified_text_preview: text,
            image_url: "/books/page.webp",
            created_at: DEFAULT_TIMESTAMP,
          })),
          submissions: [],
        },
      },
    });
  });
  await page.goto("/my-books", { timeout: 100_000 });
  await expect(
    page.getByRole("button", { name: "Tải lại", exact: true }),
  ).toBeEnabled();
  await page.getByTestId("open-storyweaver-modal").click({ timeout: 35_000 });
  const dialog = page.getByRole("dialog");
  const idea = dialog.getByRole("textbox", { name: /Ý tưởng/ });
  await expect(idea).toBeEmpty();
  await idea.fill("Kiến và bạn đi tìm chiếc thuyền lá bị gió cuốn đi");
  await dialog.getByLabel("Hình thức đọc").selectOption("DUET_DIALOGUE");
  await dialog.getByRole("textbox", { name: /Từ luyện đọc/ }).fill("mái chèo");
  await dialog.getByRole("button", { name: "Viết và xem trước" }).click();
  await expect(
    dialog.getByRole("heading", { name: makeDraft(1).title }),
  ).toBeVisible();
  await expect(
    dialog.getByTestId("storyweaver-pages").locator("li"),
  ).toHaveCount(3);
  await expect(dialog.getByText(/Tớ sẽ giữ mái chèo/)).toBeVisible();
  expect(saves).toBe(0);
  await dialog.getByRole("button", { name: "Viết bản khác" }).click();
  await expect(
    dialog.getByRole("heading", { name: makeDraft(2).title }),
  ).toBeVisible();
  expect(versions).toBe(2);
  expect(saves).toBe(0);
  const save = dialog.getByRole("button", { name: "Lưu vào tủ sách" });
  await expect(save).toBeInViewport();
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await page.screenshot({ path: testInfo.outputPath("preview.png") });
  await save.click();
  await expect(
    dialog.getByRole("link", { name: "Đọc cùng bé ngay" }),
  ).toHaveAttribute("href", /reading-preparation\?bookId=/);
  expect(saves).toBe(1);
  expect(tracker.pageErrors).toEqual([]);
});
