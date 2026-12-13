import { expect, test, type Page, type Route } from "@playwright/test";
import {
  child,
  ids,
  installApiFixture,
  readyVoiceStatus,
  PLAYWRIGHT_ORIGIN,
} from "./real-data-fixture";

function fixtureWav(seconds: number, withSignal = false): string {
  const bytes = Math.max(3200, Math.round(16_000 * 2 * seconds));
  const audio = Buffer.alloc(44 + bytes);
  audio.write("RIFF");
  audio.writeUInt32LE(36 + bytes, 4);
  audio.write("WAVE", 8);
  audio.write("fmt ", 12);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(16_000, 24);
  audio.writeUInt32LE(32_000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write("data", 36);
  audio.writeUInt32LE(bytes, 40);
  if (withSignal) {
    for (let i = 0; i < bytes / 2; i++) {
      audio.writeInt16LE(
        Math.round(9000 * Math.sin((2 * Math.PI * 440 * i) / 16_000)),
        44 + 2 * i,
      );
    }
  }
  return audio.toString("base64");
}

async function installVoiceAndPhonicsFixture(
  page: Page,
  withPhonicsSignal = false,
) {
  await installApiFixture(page);

  const corsHeaders = {
    "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
    "access-control-allow-headers":
      "authorization,content-type,accept,x-voice-policy-mode,x-allow-google-stt-fallback,x-allow-google-tts-fallback,x-voice-region,x-voice-session-id,x-voice-page-id,x-voice-turn-id",
    "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
    "access-control-expose-headers":
      "x-voice-provider,x-resolved-voice-id,x-voice-region,x-voice-model-version,x-voice-fallback",
  };
  const respond = (route: Route, body: unknown, status = 200) =>
    route.fulfill({
      status,
      headers: corsHeaders,
      contentType: "application/json",
      body: JSON.stringify(body),
    });

  const phonicsCalls: Array<{
    steps: Array<{ id: string; spoken_text: string; pause_after_ms: number }>;
    voice_id?: string | null;
    speed?: number;
    provider_mode?: string;
  }> = [];

  const pageWords = ["Hai", "mươi", "mốt", "bông", "hoa."];

  await page.route("http://127.0.0.1:8000/reading/**", async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers: corsHeaders });
    const path = new URL(route.request().url()).pathname;
    const base = `/reading/sessions/${ids.session}`;
    if (path === base + "/practice-state")
      return respond(route, {
        session_id: ids.session,
        legacy_evidence_present: false,
        pages: [],
        words: [],
      });
    if (path === base)
      return respond(route, {
        id: ids.session,
        child_id: ids.child,
        book_id: ids.book,
        state: "PAGE_READY",
        started_at: "2026-11-22T00:00:00Z",
        ended_at: null,
        duration_ms: null,
      });
    if (path === base + "/page") {
      return respond(route, {
        page_id: ids.page,
        page_revision_id: ids.revision,
        page_number: 1,
        confidence: 0.96,
        width: 800,
        height: 1000,
        image_url: null,
        text: pageWords.join(" "),
        words: pageWords.map((word, index) => ({
          word_id: `90000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
          word_index: index,
          text: word,
          bbox: [0.05 + index * 0.18, 0.2, 0.14, 0.06],
          line_index: 0,
        })),
      });
    }
    if (path === base + "/progress")
      return respond(route, {
        session_id: ids.session,
        persisted: true,
        start_page_id: ids.page,
        end_page_id: ids.page,
        current_page_id: ids.page,
        start_page_number: 1,
        end_page_number: 1,
        current_page_number: 1,
        current_index: 0,
        total_pages: 1,
        completed_pages: 0,
        pages: [
          {
            page_id: ids.page,
            page_revision_id: ids.revision,
            page_number: 1,
            page_order: 0,
            status: "IN_PROGRESS",
            started_at: null,
            completed_at: null,
          },
        ],
      });
    if (path === base + "/completion-summary")
      return respond(route, {
        duration_minutes: 2,
        pages_explored: 1,
        selected_range_pages: 1,
        practiced_words: 1,
      });
    return respond(route, {}, 404);
  });

  await page.route(
    "http://127.0.0.1:8000/system/difficult-words/**",
    async (route) => {
      if (route.request().method() === "OPTIONS")
        return route.fulfill({ status: 204, headers: corsHeaders });
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/practice/history")) {
        return respond(route, { storage_ready: true, items: [] });
      }
      if (path === `/system/difficult-words/${ids.child}`) {
        return respond(route, [
          {
            normalized_word: "mốt",
            display_text: "mốt",
            difficulty_score: 4,
            omission_count: 0,
            repetition_count: 0,
            long_pause_count: 1,
            read_example_count: 0,
            session_count: 1,
            last_seen_at: "2026-11-22T02:00:00Z",
            evidence_word_ids: [ids.revision],
            mispronunciation_count: 1,
            encounter_count: 1,
            practice_status: "NOT_PRACTICED",
            practice_attempts_count: 0,
            practice_correct_count: 0,
            practice_incorrect_count: 0,
            practice_uncertain_count: 0,
            consecutive_correct_count: 0,
            last_practiced_at: null,
            last_practice_status: null,
            sources: [
              {
                book_id: ids.book,
                book_title: "Bài đọc lớp 1",
                book_author: "ViRead",
                min_grade: 1,
                max_grade: 1,
                session_id: ids.session,
                page_id: ids.page,
                page_revision_id: ids.revision,
                page_number: 1,
                context_phrase: "Hai mươi mốt bông hoa.",
                last_seen_at: "2026-11-22T02:00:00Z",
              },
            ],
          },
        ]);
      }
      return respond(route, {}, 404);
    },
  );

  await page.route("http://127.0.0.1:8000/voice/**", async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers: corsHeaders });
    const path = new URL(route.request().url()).pathname;
    if (path === "/voice/status" && route.request().method() === "GET")
      return respond(route, readyVoiceStatus("local_north_truc_ly"));
    if (path === "/voice/voices") {
      return respond(route, {
        default_voice_id: "local_north_truc_ly",
        local_worker_ready: true,
        google_tts_available: false,
        voices: [
          {
            voice_id: "local_north_truc_ly",
            name: "Cô Trúc Ly",
            provider: "local",
            region: "north",
            region_label: "Miền Bắc",
            gender: "female",
            model_version: "vieneu-v3-turbo-onnx-fp32-3.8.5",
          },
          {
            voice_id: "local_central_ngoc_tran",
            name: "Cô Ngọc Trân",
            provider: "local",
            region: "central",
            region_label: "Miền Trung",
            gender: "female",
            model_version: "vieneu-v3-turbo-onnx-fp32-3.8.5",
          },
          {
            voice_id: "local_south_thuc_doan",
            name: "Cô Thục Đoan",
            provider: "local",
            region: "south",
            region_label: "Miền Nam",
            gender: "female",
            model_version: "vieneu-v3-turbo-onnx-fp32-3.8.5",
          },
        ],
      });
    }
    if (path === "/voice/session-lock" && route.request().method() === "PUT") {
      const body = (route.request().postDataJSON() ?? {}) as {
        session_id?: string;
        voice_id?: string;
      };
      return respond(route, {
        session_id: body.session_id ?? ids.session,
        voice_id: body.voice_id ?? "local_north_truc_ly",
        provider: (body.voice_id ?? "").startsWith("google_")
          ? "google"
          : "local",
        locked: true,
      });
    }
    if (path === "/voice/text-to-speech/phonics") {
      const body = route.request().postDataJSON() as {
        steps: Array<{
          id: string;
          spoken_text: string;
          pause_after_ms: number;
        }>;
        voice_id?: string | null;
        speed?: number;
        provider_mode?: string;
      };
      phonicsCalls.push(body);
      return respond(route, {
        audio_base64: fixtureWav(1.2, withPhonicsSignal),
        content_type: "audio/wav",
        duration_seconds: 1.2,
        step_timings: body.steps.map((s, idx) => ({
          id: s.id,
          index: idx,
          start: idx * 0.2,
          end: (idx + 1) * 0.2,
        })),
        provider: "local",
        resolved_voice_id: body.voice_id ?? "local_north_truc_ly",
        region: "north",
        model_version: "vieneu-v3-turbo-onnx-fp32-3.8.5",
      });
    }
    if (path === "/voice/text-to-speech/timed") {
      const body = route.request().postDataJSON() as { words: string[] };
      return respond(route, {
        audio_base64: fixtureWav(1.0),
        content_type: "audio/wav",
        duration_seconds: 1.0,
        words: body.words.map((_w, i) => ({
          index: i,
          start: i * 0.18,
          end: (i + 1) * 0.18,
        })),
        provider: "local",
        resolved_voice_id: "local_north_truc_ly",
        region: "north",
        model_version: "vieneu-v3-turbo-onnx-fp32-3.8.5",
      });
    }
    if (path === "/voice/text-to-speech") {
      return route.fulfill({
        status: 200,
        headers: {
          ...corsHeaders,
          "x-voice-provider": "local",
          "x-resolved-voice-id": "local_north_truc_ly",
          "x-voice-fallback": "0",
        },
        contentType: "audio/wav",
        body: Buffer.from(fixtureWav(0.4), "base64"),
      });
    }
    return respond(route, {}, 404);
  });

  return { phonicsCalls };
}

interface PhonicsSignalProbe {
  arm(): void;
  elapsedMs: number | null;
  preservesPitch: boolean | null;
}

async function probeFirstDecodedPhonicsAudio(page: Page) {
  await page.addInitScript(() => {
    let clickedAt: number | null = null;
    let context: AudioContext | null = null;
    const attached = new WeakSet<HTMLMediaElement>();
    const probe: PhonicsSignalProbe = {
      arm() {
        context ??= new AudioContext();
        clickedAt = performance.now();
        probe.elapsedMs = null;
        void context.resume();
      },
      elapsedMs: null,
      preservesPitch: null,
    };
    Object.assign(window, { __phonicsSignalProbe: probe });
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (
        context &&
        clickedAt !== null &&
        this.src.startsWith("blob:") &&
        !attached.has(this)
      ) {
        attached.add(this);
        const analyzer = context.createAnalyser();
        context.createMediaElementSource(this).connect(analyzer);
        analyzer.connect(context.destination);
        const samples = new Uint8Array(analyzer.fftSize);
        const measure = () => {
          if (clickedAt === null || probe.elapsedMs !== null) return;
          analyzer.getByteTimeDomainData(samples);
          const elapsed = performance.now() - clickedAt;
          if (samples.some((sample) => Math.abs(sample - 128) > 4)) {
            probe.elapsedMs = elapsed;
            probe.preservesPitch = this.preservesPitch;
          } else if (elapsed < 10_000) {
            requestAnimationFrame(measure);
          }
        };
        requestAnimationFrame(measure);
      }
      return play.call(this);
    };
  });
}

for (const flow of ["reading", "difficult-words"] as const) {
  test(`${flow}: first phonics audio signal starts in under 1s`, async ({
    page,
  }) => {
    await installVoiceAndPhonicsFixture(page, true);
    await probeFirstDecodedPhonicsAudio(page);
    if (flow === "reading") {
      await page.goto(`/reading/${ids.session}?state=reading`);
      await page.getByRole("button", { name: "mốt", exact: true }).click();
    } else {
      await page.goto(
        `/reports/difficult-words?childId=${ids.child}&word=m%E1%BB%91t`,
      );
    }

    const spell = (
      flow === "reading" ? page : page.getByTestId("phonics-lesson-card")
    ).getByRole("button", { name: "Nghe đánh vần", exact: true });
    await expect(spell).toBeEnabled();
    await spell.evaluate((element) => {
      const probe = (
        window as unknown as { __phonicsSignalProbe: PhonicsSignalProbe }
      ).__phonicsSignalProbe;
      element.addEventListener("click", () => probe.arm(), {
        capture: true,
        once: true,
      });
    });
    await spell.click();

    const sample = await page.waitForFunction(() => {
      const probe = (
        window as unknown as { __phonicsSignalProbe: PhonicsSignalProbe }
      ).__phonicsSignalProbe;
      return probe.elapsedMs === null
        ? null
        : { elapsedMs: probe.elapsedMs, preservesPitch: probe.preservesPitch };
    });
    const result = await sample.jsonValue();
    if (!result) throw new Error("Expected a decoded phonics signal");
    const { elapsedMs, preservesPitch } = result;
    console.log(
      `${flow} first decoded phonics signal: ${Math.round(elapsedMs)} ms`,
    );
    expect(elapsedMs).toBeLessThan(1_000);
    expect(preservesPitch).toBe(true);
  });
}

async function installPhonicsOutage(
  page: Page,
  modelAvailable = true,
  serverReady = false,
) {
  await installVoiceAndPhonicsFixture(page);
  const headers = {
    "access-control-allow-origin": `http://127.0.0.1:${process.env.PLAYWRIGHT_PORT ?? "3106"}`,
    "access-control-allow-headers":
      "authorization,content-type,accept,x-voice-policy-mode,x-allow-google-stt-fallback,x-allow-google-tts-fallback,x-voice-region,x-voice-session-id,x-voice-page-id,x-voice-turn-id,x-voice-lock-update",
    "access-control-allow-methods": "GET,POST,OPTIONS",
  };
  await page.route("**/voice/status", (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    return route.fulfill({
      json: serverReady
        ? readyVoiceStatus("local_north_truc_ly")
        : {
            default_mode: "local_only",
            default_voice_id: "local_north_truc_ly",
            local: { available: false, tts_ready: false, stt_ready: false },
            google: { tts_configured: false, stt_configured: false },
          },
      headers,
    });
  });
  await page.route(
    /\/voice\/text-to-speech(?:\/(?:timed|phonics))?$/,
    (route) => {
      if (route.request().method() === "OPTIONS")
        return route.fulfill({ status: 204, headers });
      return route.fulfill({
        status: 503,
        json: { detail: { code: "LOCAL_VOICE_UNAVAILABLE" } },
        headers,
      });
    },
  );
  await page.route("**/workers/sherpa-tts-worker.js*", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: modelAvailable
        ? `
          const wav = Uint8Array.from(atob("${fixtureWav(0.18, true)}"), c => c.charCodeAt(0)).buffer;
          self.onmessage = ({ data }) => {
            const { id, gender } = data;
            const audio = { id, gender, wavBuffer: wav, sampleRate: 16000, durationSeconds: 0.18 };
            if (data.type === "init") {
              setTimeout(() => self.postMessage({ type: "ready", id, gender }), 650);
            } else if (data.type === "synthesize") {
              self.postMessage({ ...audio, type: "result" });
            } else if (data.type === "synthesize_phonics_stream") {
              data.steps.forEach((step, index) => {
                self.postMessage({
                  ...audio, type: "phonics_step", stepIndex: step.index,
                  sequenceIndex: index, totalSteps: data.steps.length, pauseAfterMs: step.pauseAfterMs,
                });
              });
              self.postMessage({ type: "phonics_stream_done", id, gender });
            } else if (data.type === "warm_phonics_units") {
              self.postMessage({ type: "ready", id, gender });
            }
          };`
        : `self.onmessage = ({ data }) => self.postMessage({
          type: "error", id: data.id, message: "Fixture: model download unavailable"
        });`,
    }),
  );
  await page.addInitScript(() => {
    const playback = { browserCalls: 0, audioStarts: 0 };
    Object.assign(window, { __phonicsPlayback: playback });
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (this.src.startsWith("blob:")) playback.audioStarts++;
      return play.call(this);
    };
    localStorage.setItem(
      "viread.speech-preferences.v1",
      JSON.stringify({ voiceId: "local_north_truc_ly", speed: 1 }),
    );
    const voice = {
      lang: "vi-VN",
      name: "Microsoft HoaiMy",
      voiceURI: "offline-vietnamese-female",
      localService: true,
    };
    class Utterance {
      onstart?: () => void;
      onend?: () => void;
      constructor(readonly text: string) {}
    }
    Object.defineProperty(window, "SpeechSynthesisUtterance", {
      configurable: true,
      value: Utterance,
    });
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        getVoices: () => [voice],
        speak: (utterance: Utterance) => {
          playback.browserCalls++;
          setTimeout(() => {
            utterance.onstart?.();
            utterance.onend?.();
          }, 20);
        },
        cancel() {},
        pause() {},
        resume() {},
        addEventListener() {},
        removeEventListener() {},
        speaking: false,
        pending: false,
        paused: false,
      },
    });
  });
}

test("reading completes every spelling step on device even when server TTS is healthy", async ({
  page,
}) => {
  await installPhonicsOutage(page, true, true);
  await page.addInitScript(() => {
    const port = {
      onmessage: null as ((event: { data: string }) => void) | null,
      postMessage(raw: string) {
        const request = JSON.parse(raw) as {
          action: string;
          requestId: string;
        };
        if (request.action !== "getCapabilities") return;
        queueMicrotask(() =>
          port.onmessage?.({
            data: JSON.stringify({
              type: "capabilities",
              requestId: request.requestId,
              ttsAvailable: true,
              hasFemaleViVoice: true,
              hasMaleViVoice: true,
            }),
          }),
        );
      },
    };
    Object.defineProperty(window, "ViReadNativeSpeech", { value: port });
  });
  const serverTts: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (
      request.method() === "POST" &&
      path.startsWith("/voice/text-to-speech")
    ) {
      serverTts.push(path);
    }
  });
  await page.goto(`/reading/${ids.session}?state=reading`);
  const sample = page.getByRole("button", { name: "Nghe đọc mẫu cả trang" });
  await sample.click();
  await expect
    .poll(async () => (await readPlayback(page)).audioStarts)
    .toBeGreaterThan(0);
  await expect(sample).toBeEnabled();
  await page.getByRole("button", { name: "mốt", exact: true }).click();
  const beforeSpelling = (await readPlayback(page)).audioStarts;
  const spell = page.getByRole("button", {
    name: "Nghe đánh vần",
    exact: true,
  });
  await spell.click();
  await expect
    .poll(async () => (await readPlayback(page)).audioStarts - beforeSpelling)
    .toBeGreaterThanOrEqual(4);
  await expect(
    page.getByTestId("phonics-lesson-card").getByRole("button", {
      name: "Nghe đánh vần",
      exact: true,
    }),
  ).toBeEnabled();
  expect(serverTts).toEqual([]);
  expect((await readPlayback(page)).browserCalls).toBe(0);
});

async function readPlayback(page: Page) {
  return page.evaluate(
    () =>
      (
        window as unknown as {
          __phonicsPlayback: { browserCalls: number; audioStarts: number };
        }
      ).__phonicsPlayback,
  );
}

for (const flow of ["reading", "difficult-words"] as const) {
  test(`${flow}: completes every spelling step with the device voice during a server outage`, async ({
    page,
  }) => {
    await installPhonicsOutage(page);
    await page.goto(
      flow === "reading"
        ? `/reading/${ids.session}?state=reading`
        : `/reports/difficult-words?childId=${ids.child}&word=m%E1%BB%91t`,
    );
    if (flow === "reading") {
      const sample = page.getByRole("button", {
        name: "Nghe đọc mẫu cả trang",
      });
      await sample.click();
      await expect
        .poll(async () => (await readPlayback(page)).audioStarts)
        .toBeGreaterThan(0);
      await expect(sample).toBeEnabled();
      await page.getByRole("button", { name: "mốt", exact: true }).click();
    }
    const card = page.getByTestId("phonics-lesson-card");
    const spellTrigger = (flow === "reading" ? page : card).getByRole(
      "button",
      { name: "Nghe đánh vần", exact: true },
    );
    await expect(spellTrigger).toBeEnabled();
    const beforePhonics = (await readPlayback(page)).audioStarts;
    await spellTrigger.click();
    await expect
      .poll(async () => (await readPlayback(page)).audioStarts - beforePhonics)
      .toBeGreaterThanOrEqual(4);
    await expect(
      page.getByText(
        /Bé có thể xem các bước hoặc bấm Nghe đánh vần để thử lại/,
      ),
    ).toHaveCount(0);
    await expect(
      card.getByRole("button", { name: /Nghe đánh vần/ }),
    ).toBeEnabled();
    expect((await readPlayback(page)).browserCalls).toBe(0);
  });
}

test("reading: shows retry when both speech engines are unavailable", async ({
  page,
}) => {
  await installPhonicsOutage(page, false);
  await page.goto(`/reading/${ids.session}?state=reading`);
  await page.getByRole("button", { name: "mốt", exact: true }).click();
  await page
    .getByRole("button", { name: "Nghe đánh vần", exact: true })
    .click();
  await expect(
    page.getByText(/Bé có thể xem các bước hoặc bấm Nghe đánh vần để thử lại/),
  ).toBeVisible();
  expect((await readPlayback(page)).browserCalls).toBe(0);
});

test("reads a page and phonics with the same device model under two seconds", async ({
  page,
}) => {
  await installPhonicsOutage(page);
  await probeFirstDecodedPhonicsAudio(page);
  await page.goto(`/reading/${ids.session}?state=reading`);
  const read = page.getByRole("button", { name: "Nghe đọc mẫu cả trang" });
  const measure = async (button: typeof read) => {
    await expect(button).toBeEnabled();
    await button.evaluate((element) => {
      const probe = (
        window as unknown as { __phonicsSignalProbe: PhonicsSignalProbe }
      ).__phonicsSignalProbe;
      element.addEventListener("click", () => probe.arm(), {
        capture: true,
        once: true,
      });
    });
    await button.click();
    const signal = await page.waitForFunction(
      () => {
        const probe = (
          window as unknown as { __phonicsSignalProbe: PhonicsSignalProbe }
        ).__phonicsSignalProbe;
        return probe.elapsedMs;
      },
      undefined,
      { timeout: 5_000 },
    );
    const milliseconds = await signal.jsonValue();
    expect(milliseconds).toBeLessThan(2_000);
    return Math.round(milliseconds!);
  };
  const readingMs = await measure(read);
  await expect(read).toBeEnabled();
  await page.getByRole("button", { name: "mốt", exact: true }).click();
  const phonicsMs = await measure(
    page.getByRole("button", { name: "Nghe đánh vần", exact: true }),
  );
  console.log(
    `On-device fixture: page ${readingMs} ms, phonics ${phonicsMs} ms`,
  );
  expect((await readPlayback(page)).browserCalls).toBe(0);
});

test("ReadingScreen: Bắc · Trung · Nam selector, local-first Google fallback toggles, and in-place 'mốt' phonics", async ({
  page,
}) => {
  const { phonicsCalls } = await installVoiceAndPhonicsFixture(page);

  await page.goto(`/reading/${ids.session}?state=reading`);
  await expect(
    page.getByRole("button", { name: "Nghe đọc mẫu cả trang" }),
  ).toBeVisible();

  // 1. Verify Bắc · Trung · Nam tabs, speed presets, and separate Google STT/TTS toggles
  await page.getByRole("button", { name: "Giọng đọc", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Giọng đọc mẫu" });
  await expect(dialog).toBeVisible();

  const localOnlyBtn = dialog.getByRole("button", {
    name: /Ưu tiên trên thiết bị|Chỉ máy này/,
  });
  const onlineBackupBtn = dialog.getByRole("button", {
    name: /Tự động linh hoạt|Máy này \+ Google dự phòng/,
  });
  await expect(localOnlyBtn).toHaveAttribute("aria-pressed", "true");
  await expect(onlineBackupBtn).toHaveAttribute("aria-pressed", "false");
  await localOnlyBtn.click();
  await expect(localOnlyBtn).toHaveAttribute("aria-pressed", "true");

  // During an active locked reading session, clicking a region tab filters
  // the list without silently mutating the locked voice; explicit radio click switches voice.
  await dialog.getByRole("button", { name: "Miền Trung" }).click();
  const centralVoiceRadio = dialog.getByRole("radio", { name: /Cô Ngọc Trân/ });
  await expect(centralVoiceRadio).toBeVisible();
  await centralVoiceRadio.click();
  await expect(centralVoiceRadio).toBeChecked();

  await dialog.getByRole("button", { name: "Chậm", exact: true }).click();
  await expect(dialog).toContainText("0,85×");

  await onlineBackupBtn.click();
  await expect(
    dialog.getByLabel(
      /Hỗ trợ nhận diện giọng đọc trực tuyến|Dự phòng Google cho Nhận diện giọng nói \(STT\)/,
    ),
  ).toBeChecked();
  await expect(
    dialog.getByLabel(
      /Hỗ trợ giọng đọc mẫu trực tuyến|Dự phòng Google cho Đọc mẫu \(TTS\)/,
    ),
  ).toBeChecked();

  await localOnlyBtn.click();
  await dialog.getByRole("button", { name: "Đóng hộp thoại" }).click();

  // 2. Select word "mốt" on the book page and click Nghe đánh vần -> in-place PhonicsLessonCard
  await page.getByRole("button", { name: "mốt", exact: true }).click();
  await page.getByRole("button", { name: /Nghe đánh vần/i }).click();

  const card = page.getByTestId("phonics-lesson-card");
  await expect(card).toBeVisible();
  // Selected-voice warmup and playback can each request the lesson. Assert
  // the actual latest lesson/voice, rather than a single network request.
  await expect
    .poll(() => phonicsCalls.at(-1)?.voice_id)
    .toBe("local_central_ngoc_tran");
  expect(phonicsCalls.at(-1)?.steps.map((s) => s.spoken_text)).toEqual([
    "ô, tờ, ốt.",
    "mờ, ốt.",
    "sắc, mốt.",
    "mốt.",
  ]);
  expect(phonicsCalls.at(-1)?.provider_mode ?? "local_only").toBe("local_only");

  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth,
  );
  expect(overflow).toBe(false);
});

test("DifficultWordPracticePanel: shares PhonicsLessonCard for 'mốt' in 'Hai mươi mốt bông hoa' context", async ({
  page,
}) => {
  const { phonicsCalls } = await installVoiceAndPhonicsFixture(page);

  await page.goto(
    `/reports/difficult-words?childId=${ids.child}&word=m%E1%BB%91t`,
  );
  const card = page.getByTestId("phonics-lesson-card");
  await expect(card).toBeVisible();
  await expect(card.getByRole("button", { name: /Nghe từ/ })).toBeVisible();
  await expect(
    card.getByRole("button", { name: /Nghe đánh vần/ }),
  ).toBeVisible();

  await card.getByRole("button", { name: /Nghe đánh vần/ }).click();
  await expect.poll(() => phonicsCalls.length).toBe(1);
  expect(phonicsCalls[0]?.steps.map((s) => s.spoken_text)).toEqual([
    "ô, tờ, ốt.",
    "mờ, ốt.",
    "sắc, mốt.",
    "mốt.",
    "hai mươi mốt bông hoa.",
  ]);

  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth,
  );
  expect(overflow).toBe(false);
});

test("Dashboard AiTeacherVoiceSection: loads /voice/voices and persists PATCH voice-preferences via real-data-fixture", async ({
  page,
}) => {
  const base = await installApiFixture(page);

  await page.goto("/dashboard");
  await page.locator("summary").filter({ hasText: "Giọng đọc cho bé" }).click();
  await expect(page.getByTestId("ai-teacher-voice-section")).toBeVisible();
  await page
    .getByRole("button", { name: `${child.alias}, lớp ${child.grade}` })
    .click();

  const patchResponsePromise = page.waitForResponse(
    (resp) =>
      resp.request().method() === "PATCH" &&
      resp.url().includes(`/profiles/children/${ids.child}/voice-preferences`),
  );

  await page.getByTestId("teacher-card-male").click();
  const patchResponse = await patchResponsePromise;
  expect(patchResponse.status()).toBe(200);
  const updatedChild = (await patchResponse.json()) as {
    settings?: { voice_preferences?: { gender?: string; voice_id?: string } };
  };
  expect(updatedChild.settings?.voice_preferences?.gender).toBe("male");
  expect(updatedChild.settings?.voice_preferences?.voice_id).toBe(
    "local_north_thien_minh",
  );
  await expect(page.getByTestId("teacher-card-male")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  expect(base.unexpected).toEqual([]);
});
