import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  child,
  ids,
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
} from "./real-data-fixture";
import { allowSyntheticSpeechUpload } from "./synthetic-speech-consent";

const words = ["thức", "mây", "hoa"];
const sentences = [
  "Bé thức dậy sớm để ngắm mặt trời mọc.",
  "Bé ngắm mây trắng bay qua những mái nhà.",
  "Bé tưới hoa hồng trước khi tới lớp.",
];
type Game = "quest" | "chant";

function exercise(game: Game, weak = false) {
  const expiry = Math.floor(Date.now() / 1000) + 900;
  const activity = {
    child_id: child.id,
    child_grade: child.grade,
    title_vi:
      game === "quest"
        ? "Cuộn Phép Thuật 60 Giây Của Cú Mèo"
        : "Đồng Dao Phép Thuật Của Cú Mèo",
    intro_vi: "Cùng bé đón ngày mới.",
    ephemeral_badge_vi:
      game === "quest"
        ? "✨ Cuộn Phép Thuật Tức Thì · Chơi xong tự tan biến"
        : "✨ Đồng Dao Phép Thuật 80 BPM · Hát xong tự xóa",
    dissolve_message_template_vi: "{alias} đã ôn {count} từ.",
    source_kind: weak ? "WEAK_WORDS" : "STARTER_FALLBACK",
    provider_tier: "DETERMINISTIC_FALLBACK",
    target_words: words,
    expires_at: new Date(expiry * 1000).toISOString(),
    [game + "_id"]: ids.session,
    [game + "_exp"]: expiry,
    [game + "_sig"]: "a".repeat(64),
  };
  const targets = words.map((word) => ({
    target_word: word,
    normalized_word: word,
    is_weak_target: weak,
  }));
  if (game === "chant") {
    return {
      ...activity,
      lines: targets.map((item, i) => ({
        ...item,
        line_number: i + 1,
        line_text: sentences[i],
        beat_count: 4,
        clap_hint_vi: "Vỗ bốn nhịp.",
      })),
    };
  }
  return {
    ...activity,
    rounds: targets.map((item, i) => ({
      ...item,
      round_number: i + 1,
      sentence_text: sentences[i],
      prompt_hint_vi: "Tìm từ đúng.",
      prompt_slots: sentences[i].split(" ").map((text, position) => ({
        position,
        is_blank: text === item.target_word,
        is_target_word: text === item.target_word,
        text: text === item.target_word ? null : text,
      })),
      choices: [
        { id: ids.page, text: item.target_word, is_target: true },
        { id: ids.book, text: "lá", is_target: false },
      ],
      expected_choice_id: ids.page,
    })),
  };
}

async function installMicrophone(page: Page, volume: number) {
  // Only the input stream is synthetic. Chromium runs its actual recorder, analyser and decoder.
  await page.addInitScript(
    ({ parent, child, volume }) => {
      sessionStorage.setItem("viread:selected-child:" + parent, child);
      localStorage.setItem(
        "viread:entertainment-preferences.v1",
        JSON.stringify({
          reducedMotion: true,
          calmSound: false,
          autoPlayFlow: false,
          autopilotEnabled: false,
        }),
      );
      const tracks: MediaStreamTrack[] = [];
      Object.defineProperty(window, "fixtureMicTracks", { value: tracks });
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        value: async () => {
          const ctx = new AudioContext();
          const destination = ctx.createMediaStreamDestination();
          const source = ctx.createBufferSource();
          const sample = await fetch("/audio/word-samples/thuc-sac.wav");
          source.buffer = await ctx.decodeAudioData(await sample.arrayBuffer());
          const gain = ctx.createGain();
          gain.gain.value = volume;
          source.connect(gain).connect(destination);
          await ctx.resume();
          source.start(ctx.currentTime + 0.25);
          tracks.push(...destination.stream.getAudioTracks());
          const check = setInterval(() => {
            if (destination.stream.active) return;
            clearInterval(check);
            void ctx.close();
          }, 100);
          return destination.stream;
        },
      });
    },
    { ...ids, volume },
  );
}

async function micStates(page: Page) {
  return page.evaluate(() =>
    (
      window as Window & { fixtureMicTracks?: MediaStreamTrack[] }
    ).fixtureMicTracks?.map((track) => track.readyState),
  );
}

for (const variant of [
  "quest",
  "chant",
  "weak-quest",
  "missed-meter",
] as const) {
  test(`Magic ${variant} · real capture, cancellation, no-mic completion and disposal`, async ({
    page,
  }, testInfo) => {
    const weak = variant === "weak-quest";
    test.skip(
      weak && !process.env.VIREAD_TEST_SHERPA_DIR,
      "Recovery after a failed practice write needs the local STT model.",
    );
    const missedMeter = variant === "missed-meter";
    const game = weak || missedMeter ? "quest" : variant;
    const quest = game === "quest";
    const prefix = quest ? "magic-" : "magic-chant-";
    const control = (suffix: string) => page.getByTestId(prefix + suffix);
    const url = quest
      ? "/entertainment/sentence-shooter?mode=magic-quest"
      : "/karaoke?mode=magic-chant";
    const endpoint =
      "/learning/children/" +
      child.id +
      (quest ? "/magic-word-quest" : "/magic-rhythm-chant");
    const headers = { "access-control-allow-origin": PLAYWRIGHT_ORIGIN };
    const submissions: Buffer[] = [];
    const exercises: Record<string, unknown>[] = [];
    const completions: Record<string, unknown>[] = [];
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await installApiFixture(page);
    await allowSyntheticSpeechUpload(page);
    await installMicrophone(page, quest && !weak ? 1 : 0.03);
    if (missedMeter) {
      // The animation thread can miss a syllable while MediaRecorder keeps it.
      // Silence only the live meter, leaving the microphone and codec intact.
      await page.addInitScript(() => {
        AnalyserNode.prototype.getFloatTimeDomainData = (samples) => {
          samples.fill(0);
        };
      });
    }
    // Optional offline integration run. The worker verifies the pinned model hashes.
    const modelDir = process.env.VIREAD_TEST_SHERPA_DIR;
    const modelFiles = new Set([
      "encoder.int8.onnx",
      "decoder.onnx",
      "joiner.int8.onnx",
      "tokens.txt",
    ]);
    const loaded = new Set<string>();
    if (modelDir) {
      await page.context().route("https://huggingface.co/**", async (route) => {
        const name = path.basename(new URL(route.request().url()).pathname);
        if (!modelFiles.has(name)) return route.abort();
        loaded.add(name);
        return route.fulfill({
          path: path.join(modelDir, name),
          headers: { "access-control-allow-origin": "*" },
        });
      });
    }
    await page.route("http://127.0.0.1:8000/**", async (route) => {
      const request = route.request();
      if (request.method() !== "POST") return route.fallback();
      const path = new URL(request.url()).pathname;
      if (path === endpoint) {
        exercises.push(request.postDataJSON());
        return route.fulfill({ headers, json: exercise(game, weak) });
      }
      if (path === endpoint + "/complete") {
        completions.push(request.postDataJSON());
        return route.fulfill({
          headers,
          json: {
            child_id: child.id,
            [game + "_id"]: ids.session,
            stars_earned: 2,
            ephemeral_cleared: true,
          },
        });
      }
      if (
        path === "/voice/speech-to-text" ||
        path === `/system/difficult-words/${child.id}/practice/evaluate`
      ) {
        expect(path.endsWith("/practice/evaluate")).toBe(weak);
        submissions.push(request.postDataBuffer() ?? Buffer.alloc(0));
        if (modelDir) {
          return route.fulfill({
            status: 503,
            headers,
            json: { detail: "STT_TEMPORARILY_UNAVAILABLE" },
          });
        }
        return route.fulfill({
          headers,
          json: {
            text: "thức",
            language_code: "vi",
            language_probability: 0.99,
          },
        });
      }
      return route.fallback();
    });
    await page.goto(url);
    if (quest) {
      await expect(page.getByTestId("magic-quest-deck-card")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await page
        .getByRole("button", { name: "Bắt đầu chơi", exact: true })
        .click();
    }
    const play = async (i: number) => {
      if (quest)
        await control("choice-bank")
          .getByRole("button", { name: words[i], exact: true })
          .click();
      else for (let j = 0; j < 4; j++) await control("beat-pad").click();
    };
    const next = control(quest ? "next-round-btn" : "next-line-btn");
    const stored = () =>
      page.evaluate(
        (key) => Object.keys(sessionStorage).some((k) => k.startsWith(key)),
        "viread:magic-" + game + ":",
      );
    const expectUncovered = async (element: Locator, minHeight: number) => {
      await expect(element).toBeVisible();
      await expect
        .poll(() =>
          element.evaluate((node, minimum) => {
            const box = node.getBoundingClientRect();
            // The floating assistant can cover the end of a retry hint even
            // when the centre of the line is fully visible.
            const assistant = document
              .querySelector('[data-testid="viread-assistant-launcher-wrap"]')
              ?.getBoundingClientRect();
            if (
              assistant &&
              box.right > assistant.left &&
              box.left < assistant.right &&
              box.bottom > assistant.top &&
              box.top < assistant.bottom
            )
              return false;
            return (
              box.height >= minimum &&
              box.bottom <= innerHeight &&
              box.top >= 0 &&
              [box.top + box.height / 2, box.bottom - 2].every((y) =>
                node.contains(
                  document.elementFromPoint(box.left + box.width / 2, y),
                ),
              )
            );
          }, minHeight),
        )
        .toBe(true);
    };
    const expectReachable = (id: string) => expectUncovered(control(id), 44);
    await play(0);
    await expectReachable("speak-btn");
    expect(await stored()).toBe(true);
    expect(await micStates(page)).toEqual([]);
    await control("speak-btn").click();
    await expect(page.getByRole("meter")).toBeVisible();
    await expectReachable("stop-speak-btn");
    await page.evaluate(() =>
      document.dispatchEvent(new Event("viread:android-background")),
    );
    await expect.poll(() => micStates(page)).toEqual(["ended"]);
    await expect(control("speak-btn")).toBeEnabled();
    await expectUncovered(control(quest ? "status-message" : "status"), 1);
    expect(submissions).toHaveLength(0);
    await control("speak-btn").click();
    await expect(page.getByRole("meter")).toBeVisible();
    if (missedMeter) {
      await expect(page.getByRole("meter")).toHaveAttribute(
        "aria-valuenow",
        "0",
      );
    } else {
      // A short syllable can fit between two default assertion retries.
      await page.waitForFunction(
        () => {
          const meter = document.querySelector('[role="meter"]');
          return Number(meter?.getAttribute("aria-valuenow")) > 0;
        },
        undefined,
        { polling: "raf", timeout: 5000 },
      );
    }
    await page.screenshot({
      path: testInfo.outputPath("listening.png"),
    });
    await expectUncovered(control(quest ? "status-message" : "status"), 1);
    await expect(next).toBeVisible({ timeout: modelDir ? 32_000 : 15_000 });
    await expectReachable(quest ? "next-round-btn" : "next-line-btn");
    await expect(page.getByTestId("magic-heard")).toContainText("thức");
    await page.screenshot({
      path: testInfo.outputPath("recognized-viewport.png"),
    });
    await expectUncovered(page.getByTestId("magic-heard"), 1);
    if (weak) {
      await expect(page.getByTestId("magic-practice-notice")).toContainText(
        "chưa xác nhận",
      );
      expect(submissions[0].includes('name="ephemeral_transcript"')).toBe(true);
    }
    await page.screenshot({
      path: testInfo.outputPath("recognized.png"),
      fullPage: true,
    });
    await expect.poll(() => micStates(page)).toEqual(["ended", "ended"]);
    expect(submissions).toHaveLength(1);
    if (modelDir) {
      expect(loaded).toEqual(modelFiles);
      await expect(
        page.getByTestId("voice-engine-status-badge"),
      ).toHaveAttribute("data-stt-tier", "browser_wasm");
    }
    const multipart = submissions[0];
    expect(multipart.includes('name="keyterms"')).toBe(false);
    const wav = multipart.indexOf("RIFF");
    expect(wav).toBeGreaterThan(0);
    expect(multipart.readUInt16LE(wav + 22)).toBe(1);
    expect(multipart.readUInt32LE(wav + 24)).toBe(16000);
    expect(multipart.readUInt32LE(wav + 40)).toBeGreaterThan(3200);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
    ).toBeLessThanOrEqual(0);
    await next.click();
    await control("nomic-toggle").click();
    for (let i = 1; i < words.length; i++) {
      await play(i);
      await control(quest ? "fire-nomic-btn" : "finish-nomic-btn").click();
      await next.click();
    }
    await expect(control("dissolve-btn")).toBeVisible();
    await expect.poll(() => completions.length).toBe(1);
    expect(completions[0]).toMatchObject({
      spoken_correct_count: 1,
      mic_mode: "NO_MIC_FALLBACK",
    });
    expect(await stored()).toBe(false);
    await control("dissolve-btn").click();
    await expect(control("dissolved-card")).toBeVisible();
    if (weak) {
      await expect(page.getByTestId("magic-practice-notice")).toContainText(
        "chưa xác nhận",
      );
      await expect(control("dissolved-card")).not.toContainText(
        /giữ lại tiến bộ/i,
      );
    } else {
      await expect(control("dissolved-card")).toContainText(/giữ lại tiến bộ/i);
    }
    await expect(page.getByText(sentences[0], { exact: true })).toHaveCount(0);
    expect(await micStates(page)).toEqual(["ended", "ended"]);
    expect(submissions).toHaveLength(1);
    await control("play-another-btn").click();
    await expect(page.getByTestId("magic-practice-notice")).toHaveCount(0);
    await expect(control("nomic-toggle")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(exercises.at(-1)).toMatchObject({ refresh: true, replay_index: 1 });
    await control("exit-btn").click();
    expect(await stored()).toBe(false);
    expect(errors).toEqual([]);
  });
}
