import { expect, test, type Page, type Route } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PLAYWRIGHT_ORIGIN,
  installApiFixture,
  setRole,
} from "./real-data-fixture";
import {
  previewDetail,
  songDetail,
  songId,
  versionId,
  syllableLyrics,
} from "../karaoke-fixtures";

// Entirely isolated browser API. No request reaches a real DB/Storage account.
function silentWav(seconds = 20) {
  const rate = 8000;
  const data = Buffer.alloc(44 + rate * seconds * 2);
  data.write("RIFF");
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(data.length - 44, 40);
  return data;
}
async function fixture(page: Page) {
  await installApiFixture(page);
  await setRole(page, "admin");
  await page
    .context()
    .route(
      "http://127.0.0.1:8000/karaoke/admin/processing-capabilities",
      async (route) => {
        await route.fulfill({
          status: route.request().method() === "OPTIONS" ? 204 : 404,
          headers: {
            "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
            "access-control-allow-headers": "authorization,content-type,accept",
          },
          contentType: "application/json",
          body:
            route.request().method() === "OPTIONS"
              ? undefined
              : JSON.stringify({ detail: "Old backend fixture" }),
        });
      },
    );
  const data = songDetail();
  const state = {
    data,
    conflict: false,
    requests: [] as string[],
    importKey: "",
    analysisReady: false,
  };
  async function respond(route: Route, json: unknown, status = 200) {
    await route.fulfill({
      status,
      headers: {
        "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
        "access-control-allow-headers": "authorization,content-type,accept",
        "access-control-allow-methods": "GET,POST,PUT,PATCH,OPTIONS",
      },
      contentType: "application/json",
      body: status === 204 ? undefined : JSON.stringify(json),
    });
  }
  await page.context().route("https://media.example.test/**", (route) => {
    const bytes = silentWav();
    const range = /^bytes=(\d+)-(\d*)$/.exec(
      route.request().headers().range ?? "",
    );
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2]
      ? Math.min(bytes.length - 1, Number(range[2]))
      : bytes.length - 1;
    return route.fulfill({
      status: range ? 206 : 200,
      contentType: "audio/wav",
      body: bytes.subarray(start, end + 1),
      headers: {
        "access-control-allow-origin": "*",
        "accept-ranges": "bytes",
        ...(range
          ? { "content-range": `bytes ${start}-${end}/${bytes.length}` }
          : {}),
      },
    });
  });
  await page
    .context()
    .route("http://127.0.0.1:8000/karaoke/admin/songs**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (request.method() === "OPTIONS") return respond(route, null, 204);
      expect(request.headers().authorization).toMatch(/^Bearer /);
      state.requests.push(`${request.method()} ${path}`);
      if (
        path === "/karaoke/admin/songs/simple-import" ||
        (state.importKey &&
          path ===
            `/karaoke/admin/songs/simple-import/${state.importKey}/resume`)
      ) {
        if (path.endsWith("simple-import")) {
          const body = request.postDataBuffer()?.toString("latin1") ?? "";
          state.importKey =
            /name="creation_request_id"\r\n\r\n([a-f0-9-]{36})/i.exec(
              body,
            )?.[1] ?? "";
          if (!state.importKey)
            return respond(route, { detail: "Missing upload intent" }, 422);
        }
        const version = data.draft!;
        const pending = !state.analysisReady;
        return respond(
          route,
          {
            song_id: songId,
            version_id: versionId,
            revision: data.revision,
            title: version.title,
            author: version.author,
            duration_ms: version.duration_ms,
            has_cover: false,
            audio_type: "UNKNOWN",
            lyrics_source: pending ? "NONE" : "LOCAL_TRANSCRIPTION",
            lyrics_line_count: pending ? 0 : version.lyrics.lines.length,
            flagged_lines: [],
            requires_lyrics_input: false,
            guidance_vi: "",
            ready_to_publish: false,
            missing_checks: [],
            lifecycle_state: pending ? "TRANSCRIBING_LYRICS" : "NEEDS_REVIEW",
            pending_analysis: pending,
            song: pending
              ? {
                  ...data,
                  draft: {
                    ...version,
                    lyrics: { format_version: 1, lines: [] },
                  },
                }
              : data,
          },
          path.endsWith("simple-import") ? 201 : 200,
        );
      }
      if (path.endsWith("/validation"))
        return respond(route, {
          valid: true,
          revision: data.revision,
          draft_version_id: versionId,
          issues: [],
        });
      if (path.endsWith("/preview"))
        return respond(route, {
          ...previewDetail(),
          revision: data.revision,
          lyrics: data.draft!.lyrics,
        });
      if (path.endsWith("/draft") && request.method() === "PUT") {
        if (state.conflict)
          return respond(route, { detail: "private database error" }, 409);
        const body = request.postDataJSON();
        expect(body.expected_revision).toBe(data.revision);
        expect(body.draft_version_id).toBe(versionId);
        Object.assign(data.draft!, {
          title: body.title,
          author: body.author,
          min_grade: body.min_grade,
          max_grade: body.max_grade,
          source_note: body.source_note,
          usage_note: body.usage_note,
          lyrics: body.lyrics,
        });
        data.revision++;
        return respond(route, data);
      }
      if (path.endsWith("/publish")) {
        expect(request.postDataJSON()).toEqual({
          expected_revision: data.revision,
          draft_version_id: versionId,
          confirmed_listened: true,
          confirmed_shared_timing: false,
        });
        data.published = { ...data.draft!, state: "PUBLISHED" };
        data.draft = null;
        data.status = "PUBLISHED";
        data.revision++;
        return respond(route, data);
      }
      if (path === "/karaoke/admin/songs" && request.method() === "GET") {
        const version = data.draft ?? data.published!;
        return respond(route, {
          items: [
            {
              ...version,
              song_id: songId,
              revision: data.revision,
              status: data.status,
              draft_version_id: data.draft?.id ?? null,
              published_version_id: data.published?.id ?? null,
            },
          ],
          total: 1,
          limit: 12,
          offset: 0,
        });
      }
      if (
        path === `/karaoke/admin/songs/${songId}` &&
        request.method() === "GET"
      )
        return respond(route, data);
      return respond(route, { detail: "Unexpected test request" }, 500);
    });
  return state;
}
async function assertNoHorizontalOverflow(page: Page) {
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    ),
  ).toBe(true);
}

test("one MP3 upload resumes analysis after reload and opens the recognized lyrics", async ({
  page,
}) => {
  const state = await fixture(page);
  await page
    .context()
    .unroute("http://127.0.0.1:8000/karaoke/admin/processing-capabilities");
  await page.goto("/admin/karaoke/new?mode=simple");
  await page.getByLabel("Chọn file nhạc MP3").setInputFiles({
    name: "sample.mp3",
    mimeType: "audio/mpeg",
    buffer: readFileSync(
      new URL("../../../docs/karaoke-demo/ngoi-sao-nho.mp3", import.meta.url),
    ),
  });
  await expect.poll(() => state.importKey).toMatch(/^[a-f0-9-]{36}$/);
  await expect(page).toHaveURL(new RegExp("upload=" + state.importKey));
  state.analysisReady = true;
  await page.reload();
  await expect(
    page.getByText("Lời nghe từ giọng hát", { exact: false }),
  ).toBeVisible();
  expect(
    state.requests.filter(
      (request) => request === "POST /karaoke/admin/songs/simple-import",
    ),
  ).toHaveLength(1);
  expect(state.requests).toContain(
    `POST /karaoke/admin/songs/simple-import/${state.importKey}/resume`,
  );
  await assertNoHorizontalOverflow(page);
});

test("upgrades a draft to syllables, marks/undoes, saves/reloads and previews before publish", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const NativeAudio = window.Audio;
    const audios: HTMLAudioElement[] = [];
    Object.defineProperty(window, "__karaokeProbe", { value: audios });
    window.Audio = new Proxy(NativeAudio, {
      construct(target, args) {
        const audio = Reflect.construct(target, args) as HTMLAudioElement;
        audios.push(audio);
        return audio;
      },
    });
  });
  const state = await fixture(page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`/admin/karaoke/${songId}/edit`);
  await page
    .getByRole("button", { name: "Căn từng tiếng dòng 1", exact: true })
    .click();
  const region = page.getByRole("region", {
    name: "Căn tiếng dòng 1",
    exact: true,
  });
  await expect(region.getByLabel("Nội dung tiếng đang chọn")).toHaveValue("Em");
  await page
    .getByRole("button", { name: "Lưu lời và thời gian", exact: true })
    .click();
  expect(state.data.draft!.lyrics.format_version).toBe(2);
  await page
    .getByRole("button", {
      name: "Tải bản nghe thử / Căn thời gian",
      exact: true,
    })
    .click();
  await page
    .getByRole("button", { name: "Căn từng tiếng dòng 1", exact: true })
    .click();
  await expect(
    region.getByRole("button", { name: "Nghe câu từ đầu", exact: true }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Phát", exact: true }).click();
  await page.getByRole("button", { name: "Tạm dừng", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as { __karaokeProbe: HTMLAudioElement[] }
          ).__karaokeProbe.at(-1)!.seekable.length,
      ),
    )
    .toBeGreaterThan(0);
  const position = page.getByRole("slider", { name: "Vị trí phát" });
  async function seek(value: number) {
    await position.evaluate((node, value) => {
      (node as HTMLInputElement).value = String(value - 1);
    }, value);
    // Use the browser's range keyboard input, not a synthetic React event.
    await position.press("ArrowRight");
    await expect(position).toHaveValue(String(value));
  }
  for (const time of [1000, 1500, 2000, 2500]) {
    await seek(time);
    await region.focus();
    await page.keyboard.press("Space");
  }
  await seek(3000);
  await region
    .getByRole("button", { name: "Đánh dấu cuối tiếng", exact: true })
    .click();
  await expect(
    region.getByText("4/4 tiếng đã căn · Hợp lệ", { exact: true }),
  ).toBeVisible();
  await region
    .getByRole("button", { name: "Bắt đầu tiếng +50 ms", exact: true })
    .click();
  await expect(
    region.getByLabel("Bắt đầu tiếng (ms)", { exact: true }),
  ).toHaveValue("2550");
  await region
    .getByRole("button", { name: "Hoàn tác căn tiếng", exact: true })
    .click();
  await expect(
    region.getByLabel("Bắt đầu tiếng (ms)", { exact: true }),
  ).toHaveValue("2500");
  await region.getByLabel("Tốc độ căn", { exact: true }).selectOption("0.75");
  await region.getByLabel("Lặp câu", { exact: true }).check();
  await region
    .getByRole("button", { name: "Nghe câu từ đầu", exact: true })
    .click();
  await expect(
    region.getByRole("button", { name: "Dừng nghe câu", exact: true }),
  ).toBeVisible();
  await region
    .getByRole("button", { name: "Dừng nghe câu", exact: true })
    .click();
  await assertNoHorizontalOverflow(page);
  await page.screenshot({
    path: test.info().outputPath("karaoke-syllable-editor.png"),
    fullPage: true,
  });
  await region
    .getByRole("button", { name: "Lưu nháp khi căn", exact: true })
    .click();
  expect(
    state.data.draft!.lyrics.lines[0].syllables!.map((s) => [
      s.start_ms,
      s.end_ms,
    ]),
  ).toEqual([
    [1000, 1500],
    [1500, 2000],
    [2000, 2500],
    [2500, 3000],
  ]);
  await page
    .getByRole("button", { name: "Tải lại bản đã lưu", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Kiểm tra điều kiện xuất bản", exact: true })
    .click();
  await page
    .getByRole("button", {
      name: "Tải bản nghe thử / Căn thời gian",
      exact: true,
    })
    .click();
  await page.getByRole("button", { name: "Phát", exact: true }).click();
  await expect(
    page.locator('[data-testid="karaoke-active-line"] [data-state="active"]'),
  ).toHaveCount(1);
  await page.getByRole("button", { name: "Tạm dừng", exact: true }).click();
  await page.getByLabel(/Tôi đã nghe duyệt nguồn chính/).check();
  await page
    .getByRole("button", { name: "Xuất bản bài hát", exact: true })
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Xác nhận xuất bản", exact: true })
    .click();
  await expect(
    page.getByText("Đã xuất bản bài hát.", { exact: true }),
  ).toBeVisible();
  expect(state.data.published!.lyrics.format_version).toBe(2);
  expect(errors).toEqual([]);
});

test("v2 export reimports losslessly and validation focuses a syllable on another page", async ({
  page,
}) => {
  const state = await fixture(page);
  const data = syllableLyrics();
  const targetId = crypto.randomUUID();
  const targetUnit = crypto.randomUUID();
  state.data.draft!.lyrics = {
    format_version: 2,
    lines: Array.from({ length: 30 }, (_, i) => ({
      ...data.lines[0],
      id: i === 29 ? targetId : crypto.randomUUID(),
      start_ms: i * 500,
      end_ms: i * 500 + 500,
      text: "Bé",
      syllables: [
        {
          id: i === 29 ? targetUnit : crypto.randomUUID(),
          text: "Bé",
          start_ms: null,
          end_ms: null,
        },
      ],
    })),
  };
  await page
    .context()
    .route(
      `http://127.0.0.1:8000/karaoke/admin/songs/${songId}/draft/validation`,
      (route) =>
        route.fulfill({
          contentType: "application/json",
          headers: { "access-control-allow-origin": "*" },
          body: JSON.stringify({
            valid: false,
            revision: state.data.revision,
            draft_version_id: versionId,
            issues: [
              {
                code: "TIMING_REQUIRED",
                field: "lyrics",
                line_id: targetId,
                syllable_id: targetUnit,
              },
            ],
          }),
        }),
    );
  await page.goto(`/admin/karaoke/${songId}/edit`);
  const downloadPromise = page.waitForEvent("download");
  await page
    .getByRole("button", { name: "Xuất lời và mốc thời gian", exact: true })
    .click();
  const download = await downloadPromise;
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
  expect(JSON.parse(Buffer.concat(chunks).toString("utf8"))).toEqual(
    state.data.draft!.lyrics,
  );
  await page.getByLabel("File lời bài hát").setInputFiles({
    name: "roundtrip-v2.json",
    mimeType: "application/json",
    buffer: Buffer.concat(chunks),
  });
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Thay thế lời", exact: true })
    .click();
  await expect(
    page.getByText("Đã nhập lời. Hãy kiểm tra và căn thời gian từng dòng.", {
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Kiểm tra điều kiện xuất bản", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Thiếu mốc thời gian · Dòng 30", exact: true })
    .click();
  await expect(page.getByLabel("Lời dòng 30", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Chọn tiếng 1: Bé", exact: true }),
  ).toBeFocused();
  await assertNoHorizontalOverflow(page);
});
test("imports UTF-8 LRC as editable suggested timing and saves it", async ({
  page,
}) => {
  const state = await fixture(page);
  await page.goto(`/admin/karaoke/${songId}/edit`);
  await expect(page.getByLabel("Lời dòng 1", { exact: true })).toHaveValue(
    "Em vui đến trường",
  );
  await page.getByLabel("File lời bài hát").setInputFiles({
    name: "example.lrc",
    mimeType: "text/plain",
    buffer: Buffer.from(
      "\uFEFF[00:01.00]Bé hát vui\n[00:05.00]Cả nhà hát",
      "utf8",
    ),
  });
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Thay thế lời", exact: true })
    .click();
  await expect(page.getByLabel("Lời dòng 1", { exact: true })).toHaveValue(
    "Bé hát vui",
  );
  await expect(page.getByLabel("Bắt đầu dòng 1 (ms)")).toHaveValue("1000");
  await expect(page.getByLabel("Kết thúc dòng 1 (ms)")).toHaveValue("5000");
  await expect(page.getByText(/Mốc kết thúc chỉ là gợi ý/)).toBeVisible();
  await page
    .getByRole("button", { name: "Lưu lời và thời gian", exact: true })
    .click();
  await expect(
    page.getByText("Trạng thái: Đã đồng bộ", { exact: true }),
  ).toBeVisible();
  expect(state.data.revision).toBe(2);
  expect(state.data.draft!.lyrics.lines.map((l) => l.text)).toEqual([
    "Bé hát vui",
    "Cả nhà hát",
  ]);
  await assertNoHorizontalOverflow(page);
});
test("admin library/editor is navigable on desktop and mobile without writing on GET", async ({
  page,
}) => {
  const state = await fixture(page);
  await page.goto("/admin/karaoke");
  await expect(
    page.getByRole("heading", { name: "Bài hát của bé" }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Bài hát", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await assertNoHorizontalOverflow(page);
  await page.getByRole("link", { name: "Chi tiết / Chỉnh sửa" }).click();
  await expect(page.getByLabel("Tên bài hát", { exact: true })).toHaveValue(
    "Bài hát của bé",
  );
  await expect(
    page.getByRole("button", { name: "Xuất bản bài hát" }),
  ).toBeDisabled();
  await assertNoHorizontalOverflow(page);
  expect(state.requests.every((request) => request.startsWith("GET "))).toBe(
    true,
  );
  await page.screenshot({
    path: test.info().outputPath("karaoke-editor.png"),
    fullPage: true,
  });
});
test("save, validate and listen using native audio before explicit publication", async ({
  page,
}) => {
  const state = await fixture(page);
  await page.goto(`/admin/karaoke/${songId}/edit`);
  await page.getByLabel("Tên bài hát", { exact: true }).fill("Bé hát cùng nhà");
  await expect(
    page.getByRole("button", { name: "Thay nhạc MP3" }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Lưu bản nháp", exact: true }).click();
  await expect(
    page.getByText("Trạng thái: Đã đồng bộ", { exact: true }),
  ).toBeVisible();
  expect(state.data.revision).toBe(2);
  await page
    .getByRole("button", { name: "Kiểm tra điều kiện xuất bản" })
    .click();
  await expect(
    page.getByText("Bản nháp hợp lệ", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Tải bản nghe thử / Căn thời gian" })
    .click();
  await expect(
    page.getByRole("button", { name: "Phát", exact: true }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Phát", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Tạm dừng", exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("karaoke-active-line")).toHaveText(
    "Em vui đến trường",
  );
  await page.getByRole("button", { name: "Tạm dừng", exact: true }).click();
  await page.getByLabel(/Tôi đã nghe duyệt nguồn chính/).check();
  await page.getByRole("button", { name: "Xuất bản bài hát" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Xác nhận xuất bản", exact: true })
    .click();
  await expect(
    page.getByText("Đã xuất bản bài hát.", { exact: true }),
  ).toBeVisible();
  expect(state.data.status).toBe("PUBLISHED");
  expect(state.data.published?.title).toBe("Bé hát cùng nhà");
});
test("keeps unsaved text on conflict and requires reload approval", async ({
  page,
}) => {
  const state = await fixture(page);
  state.conflict = true;
  await page.goto(`/admin/karaoke/${songId}/edit`);
  await page
    .getByLabel("Tên bài hát", { exact: true })
    .fill("Nội dung chưa được lưu");
  await page.getByRole("button", { name: "Lưu bản nháp", exact: true }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText(
    "Bài hát vừa thay đổi",
  );
  await expect(page.getByLabel("Tên bài hát", { exact: true })).toHaveValue(
    "Nội dung chưa được lưu",
  );
  await page.getByRole("button", { name: "Tải lại bản đã lưu" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Hủy", exact: true })
    .click();
  await expect(page.getByLabel("Tên bài hát", { exact: true })).toHaveValue(
    "Nội dung chưa được lưu",
  );
  await assertNoHorizontalOverflow(page);
});

test("edits and previews the 300-line limit with a throttled CPU", async ({
  page,
  context,
}) => {
  const state = await fixture(page);
  await page.goto(`/admin/karaoke/${songId}/edit`);
  await expect(page.getByLabel("Lời dòng 1", { exact: true })).toHaveValue(
    "Em vui đến trường",
  );
  state.data.draft!.lyrics.lines = Array.from({ length: 300 }, (_, index) => ({
    id: crypto.randomUUID(),
    text: `Dòng kiểm tra ${index + 1}`,
    start_ms: index === 0 ? 1000 : 3000 + (index - 1) * 50,
    end_ms: index === 0 ? 3000 : 3050 + (index - 1) * 50,
  }));
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await page
    .getByRole("button", { name: "Tải lại bản đã lưu", exact: true })
    .click();
  await page.getByLabel("Trang chỉnh lời", { exact: true }).selectOption("11");
  await expect(page.getByLabel("Lời dòng 300", { exact: true })).toHaveValue(
    "Dòng kiểm tra 300",
    { timeout: 30_000 },
  );
  await page
    .getByRole("button", {
      name: "Tải bản nghe thử / Căn thời gian",
      exact: true,
    })
    .click();
  await expect(
    page.getByRole("button", { name: "Phát", exact: true }),
  ).toBeEnabled({ timeout: 30_000 });
  await page.getByRole("button", { name: "Phát", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Tạm dừng", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Tạm dừng", exact: true }).click();
  await assertNoHorizontalOverflow(page);
  await cdp.detach();
});

test("an interrupted upload preserves the saved draft and shows a retryable error", async ({
  page,
}) => {
  const state = await fixture(page);
  const before = JSON.stringify(state.data);
  await page
    .context()
    .route(
      `http://127.0.0.1:8000/karaoke/admin/songs/${songId}/draft/audio`,
      (route) => route.abort("internetdisconnected"),
    );
  await page.goto(`/admin/karaoke/${songId}/edit`);
  await page.getByLabel("File nhạc MP3").setInputFiles({
    name: "interrupted.mp3",
    mimeType: "audio/mpeg",
    buffer: Buffer.from("isolated upload request, never sent to Storage"),
  });
  await page.getByRole("button", { name: "Tải nguồn đã chọn" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Thay nhạc", exact: true })
    .click();
  await expect(page.getByRole("main").getByRole("alert")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Thay nhạc MP3", exact: true }),
  ).toBeEnabled();
  await expect(page.getByLabel("Tên bài hát", { exact: true })).toHaveValue(
    "Bài hát của bé",
  );
  expect(JSON.stringify(state.data)).toBe(before);
});

// Tài nguyên riêng chỉ được chọn từ đĩa. Browser test dùng API fixture trong context này.
test("manual editor previews both provided MP3s locally before upload", async ({
  page,
}) => {
  const directory = process.env.KARAOKE_TEST_ASSET_DIR;
  test.skip(!directory, "Cần thư mục MP3 local do người kiểm thử cung cấp.");
  await fixture(page);
  await page.goto(`/admin/karaoke/${songId}/edit?mode=advanced`);
  for (const [file, role] of [
    ["vocal.mp3", "VOCAL_GUIDE"],
    ["beat.mp3", "INSTRUMENTAL"],
  ]) {
    await page.getByLabel("Loại nguồn âm thanh").selectOption(role);
    await page
      .getByLabel("File nhạc MP3")
      .setInputFiles(join(directory!, file));
    const media = page.getByLabel("Nghe file đã chọn trước khi tải");
    await expect
      .poll(() => media.evaluate((el: HTMLAudioElement) => el.readyState))
      .toBeGreaterThanOrEqual(1);
    const position = await media.evaluate(async (el: HTMLAudioElement) => {
      await el.play();
      el.currentTime = 12;
      el.playbackRate = 0.75;
      await new Promise<void>((resolve) =>
        el.addEventListener("seeked", () => resolve(), { once: true }),
      );
      el.pause();
      return {
        position: el.currentTime,
        rate: el.playbackRate,
        duration: el.duration,
      };
    });
    expect(position.position).toBeGreaterThanOrEqual(12);
    expect(position.rate).toBe(0.75);
    expect(position.duration).toBeGreaterThan(200);
  }
  await assertNoHorizontalOverflow(page);
});
