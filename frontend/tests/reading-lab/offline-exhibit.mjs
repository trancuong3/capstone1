import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { resolve, join } from "node:path";

const file = pathToFileURL(resolve(process.argv[2])).href;
const dir = process.argv[3];
assert(file.endsWith(".html"));
const browser = await chromium.launch({ headless: true });
try {
  for (const [width, height] of [
    [1280, 720],
    [1366, 850],
    [390, 844],
    [320, 650],
  ]) {
    const context = await browser.newContext({
      viewport: { width, height },
      permissions: [],
      serviceWorkers: "block",
      offline: true,
      isMobile: width < 500,
      hasTouch: width < 500,
    });
    const page = await context.newPage();
    const faulty = [];
    page.on("pageerror", (e) => faulty.push("Script: " + e.message));
    page.on("console", (e) => {
      if (e.type() === "error") faulty.push(e.text());
    });
    page.on("request", (req) => {
      if (req.url() !== file && !req.url().startsWith("data:"))
        faulty.push("Unexpected request");
    });
    await page.addInitScript(() => {
      if (navigator.mediaDevices)
        Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
          value() {
            throw Error("No sensors in this demo");
          },
        });
    });
    await page.goto(file);
    const check = async (name) => {
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert(overflow <= 1, name + ": Horizontal overflow " + overflow);
      if (dir)
        await page.screenshot({
          path: join(dir, "demo-" + width + "-" + name + ".png"),
          fullPage: true,
          animations: "disabled",
        });
      assert.deepEqual(faulty, []);
    };
    await check("paper");
    const evidence = page.locator("#paperResults");
    await evidence.locator("summary").click();
    assert.match(
      await evidence.innerText(),
      /288 trang[\s\S]+248 trang[\s\S]+40 trang[\s\S]+288\/288/,
    );
    await check("paper-results");
    await evidence.locator("summary").click();
    assert.equal(await page.locator("#position").innerText(), "Dòng 1 / 8");
    await page.locator("#next").click();
    await page.locator("#zoom").click();
    assert.equal(await page.locator("#position").innerText(), "Dòng 2 / 8");
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.locator("#position").innerText(), "Dòng 3 / 8");
    const pageImage = page.locator("#pageTarget");
    const rect = await pageImage.boundingBox();
    await pageImage.click({
      position: { x: rect.width * 0.5, y: rect.height * 0.9 },
    });
    assert.equal(await page.locator("#position").innerText(), "Dòng 8 / 8");
    assert(await page.locator("#next").isDisabled());
    await check("zoom");
    await page.locator('[data-section="sound"]').click();
    assert.match(await page.locator("#listenState").innerText(), /Đã giảm 3/);
    await check("sound");
    for (const hz of ["50", "60", "0"]) {
      await page.locator('[data-hz="' + hz + '"]').click();
      assert.match(
        await page.locator("#listenState").innerText(),
        hz === "0" ? /Giữ nguyên/ : /Đã giảm 3/,
      );
    }
    await page.locator('[data-hz="50"]').click();
    for (const name of ["north", "central", "south"]) {
      await page.locator('[data-voice="' + name + '"]').click();
      await page.waitForFunction(
        () => !document.querySelector('[data-play="0"]').disabled,
      );
      assert.equal(
        await page
          .locator('[data-voice="' + name + '"]')
          .getAttribute("aria-pressed"),
        "true",
      );
      assert.match(await page.locator("#listenState").innerText(), /Đã giảm/);
    }
    await check("voice");
    await page.locator('[data-play="0"]').click();
    await page
      .getByRole("button", { name: "Dừng", exact: true })
      .waitFor({ timeout: 3000 });
    await page.locator('[data-play="1"]').click();
    await page.locator('[data-section="rest"]').click();
    assert.equal(
      await page.locator('[data-play="1"]').textContent(),
      "▶ Nghe sau lọc",
    );
    await check("rest");
    for (const mode of [
      "near",
      "narrow",
      "blink",
      "down",
      "partial",
      "tilted",
      "multiple",
      "lighting",
    ]) {
      await page.locator('[data-mode="' + mode + '"]').click();
      for (const repeat of ["0", "1"]) {
        await page.locator('[data-repeat="' + repeat + '"]').click();
        assert.equal(
          await page.locator("#noteTitle").innerText(),
          ["near", "partial", "narrow"].includes(mode) && repeat === "0"
            ? "Có lời nhắn cho ba mẹ"
            : "Chưa tạo lời nhắn",
        );
      }
    }
    await page.locator('[data-section="evidence"]').click();
    assert.equal(await page.locator("#singleCount").innerText(), "26 / 128");
    assert.equal(await page.locator("#phraseCount").innerText(), "106 / 128");
    assert.equal(
      await page.locator("#otherPhraseCount").innerText(),
      "50 / 128",
    );
    await check("evidence");
    await page.locator('[data-place="edges"]').click();
    assert.equal(
      await page.locator("#otherPhraseCount").innerText(),
      "62 / 128",
    );
    for (const noise of ["clean", "cafeteria10", "hum0", "cafeteria0"]) {
      await page.locator("#sceneNoise").selectOption(noise);
      assert.equal(
        await page.locator("#missingSyllable").innerText(),
        "0 / 32",
      );
      assert.ok(
        (await page.locator("#otherPhraseBar").boundingBox()).width > 0,
      );
    }
    assert.equal(await page.locator("#phraseCount").innerText(), "19 / 32");
    assert.equal(
      await page.locator("#otherPhraseCount").innerText(),
      "13 / 32",
    );
    for (const el of await page.locator("#evidencePanel summary").all())
      await el.click();
    const text = await page.locator("#evidencePanel").innerText();
    assert.match(text, /650 lên 1\.051/);
    assert.match(text, /291 xuống 172/);
    assert.match(text, /5\.713\/5\.930/);
    await check("evidence-expanded");
    await page.locator('[data-section="paper"]').click();
    assert.equal(await page.locator("#position").innerText(), "Dòng 8 / 8");
    assert.deepEqual(faulty, []);
    await context.close();
    console.log("Offline exhibit passed", width);
  }
} finally {
  await browser.close();
}
