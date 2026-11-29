import { expect, test, type Page, type Route } from "@playwright/test";
import { ids, installApiFixture } from "./real-data-fixture";

interface CrossFeatureProbe {
  audios: HTMLAudioElement[];
  utterances: SpeechSynthesisUtterance[];
}

declare global {
  interface Window {
    __crossVoiceProbe?: CrossFeatureProbe;
  }
}

function silentWav48k(seconds: number): Buffer {
  const sampleRate = 48_000;
  const bytes = sampleRate * 2 * seconds;
  const audio = Buffer.alloc(44 + bytes);
  audio.write("RIFF");
  audio.writeUInt32LE(36 + bytes, 4);
  audio.write("WAVE", 8);
  audio.write("fmt ", 12);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(sampleRate, 24);
  audio.writeUInt32LE(sampleRate * 2, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write("data", 36);
  audio.writeUInt32LE(bytes, 40);
  return audio;
}

const CORS_HEADERS = {
  "access-control-allow-origin": "http://127.0.0.1:3106",
  "access-control-allow-headers":
    "authorization,content-type,accept,x-voice-policy-mode,x-allow-google-stt-fallback,x-allow-google-tts-fallback,x-voice-region,x-voice-session-id,x-voice-page-id,x-voice-turn-id",
  "access-control-allow-methods": "GET,POST,PATCH,PUT,DELETE,OPTIONS",
  "access-control-expose-headers":
    "x-voice-provider,x-resolved-voice-id,x-voice-region,x-voice-gender,x-voice-model-version,x-voice-fallback,x-sample-rate,x-audio-format",
};

function respondJson(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    headers: CORS_HEADERS,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function installCrossFeatureHarness(page: Page) {
  await installApiFixture(page);

  const ttsCalls: {
    text: string;
    voice_id?: string;
    speed?: number;
    redact_quiz_blanks?: boolean;
  }[] = [];
  const timedCalls: {
    words: string[];
    structured_text?: string;
    voice_id?: string;
    speed?: number;
    redact_quiz_blanks?: boolean;
  }[] = [];
  const pictureEvaluatePayloads: {
    transcript_text: string;
    input_mode: string;
    voice_id?: string;
  }[] = [];
  let childSettings: Record<string, unknown> = {
    voice: {
      voice_id: "local_north_truc_ly",
      speed: 0.9,
      region: "north",
      updated_at: 1_000,
    },
  };

  await page.addInitScript(() => {
    const probe: CrossFeatureProbe = {
      audios: [],
      utterances: [],
    };
    window.__crossVoiceProbe = probe;
    const OriginalAudio = window.Audio;
    Object.defineProperty(window, "Audio", {
      configurable: true,
      value: function (src?: string) {
        const audio = new OriginalAudio(src);
        probe.audios.push(audio);
        return audio;
      },
    });
    if (navigator.mediaDevices) {
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        configurable: true,
        value: async () => {
          throw new DOMException(
            "No mic hardware in isolated cross-feature E2E",
            "NotAllowedError",
          );
        },
      });
    }
    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(window, "webkitSpeechRecognition", {
      configurable: true,
      value: undefined,
    });
  });

  await page.route("http://127.0.0.1:8000/profiles/**", async (route) => {
    if (route.request().method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(route.request().url());
    const path = url.pathname;
    const childDto = {
      id: ids.child,
      parent_id: ids.parent,
      alias: "Bé API",
      grade: 2,
      settings: childSettings,
      created_at: "2026-10-08T00:00:00Z",
    };
    if (
      route.request().method() === "PATCH" &&
      path === `/profiles/children/${ids.child}/voice-settings`
    ) {
      const patch = route.request().postDataJSON() as Record<string, unknown>;
      const prevVoice =
        (childSettings.voice as Record<string, unknown> | undefined) ?? {};
      childSettings = {
        ...childSettings,
        voice: { ...prevVoice, ...patch },
      };
      return respondJson(route, { ...childDto, settings: childSettings });
    }
    if (path === `/profiles/children/${ids.child}`) {
      return respondJson(route, childDto);
    }
    if (path === "/profiles/children") {
      return respondJson(route, [childDto]);
    }
    if (path === "/profiles/me") {
      return respondJson(route, {
        id: ids.parent,
        role: "parent",
        display_name: "Ba mẹ API",
        created_at: "2026-10-08T00:00:00Z",
        email: "parent@example.test",
        contact_phone: "+84900000000",
        email_verified: true,
        contact_info_status: "available",
        children: [childDto],
      });
    }
    return route.fallback();
  });

  await page.route("http://127.0.0.1:8000/voice/**", async (route) => {
    if (route.request().method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: CORS_HEADERS });
    }
    const path = new URL(route.request().url()).pathname;
    if (path === "/voice/health" || path === "/voice/status") {
      return respondJson(route, {
        default_mode: "local_with_google_fallback",
        default_voice_id: "local_north_truc_ly",
        local: {
          available: true,
          stt_ready: true,
          tts_ready: true,
          stt_mode: "ws",
          tts_model_version: "vieneu-v3-turbo-onnx-hybrid-3.8.5",
        },
        google: {
          stt_configured: false,
          tts_configured: false,
          stt_cooldown: false,
          tts_cooldown: false,
        },
      });
    }
    if (path === "/voice/voices") {
      return respondJson(route, {
        default_voice_id: "local_north_truc_ly",
        voices: [
          {
            voice_id: "local_north_truc_ly",
            name: "Cô Trúc Ly",
            gender: "female",
            region: "north",
          },
          {
            voice_id: "local_central_quang_son",
            name: "Thầy Quang Sơn",
            gender: "male",
            region: "central",
          },
          {
            voice_id: "local_south_thuc_doan",
            name: "Cô Thục Đoan",
            gender: "female",
            region: "south",
          },
        ],
      });
    }
    if (path === "/voice/prewarm") {
      return respondJson(route, { status: "ok", queued: 4 });
    }
    if (path === "/voice/text-to-speech/pcm-stream") {
      // Force HTMLAudioElement WAV path so __crossVoiceProbe inspects real Audio elements.
      return respondJson(route, { detail: "Use WAV in browser probe" }, 404);
    }
    if (path === "/voice/text-to-speech") {
      const body = route.request().postDataJSON() as {
        text: string;
        voice_id?: string;
        speed?: number;
        redact_quiz_blanks?: boolean;
      };
      ttsCalls.push(body);
      const wav = silentWav48k(4);
      return route.fulfill({
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "x-voice-provider": "local",
          "x-resolved-voice-id": body.voice_id ?? "local_north_truc_ly",
          "x-sample-rate": "48000",
        },
        contentType: "audio/wav",
        body: wav,
      });
    }
    if (path === "/voice/text-to-speech/timed") {
      const body = route.request().postDataJSON() as {
        words: string[];
        structured_text?: string;
        voice_id?: string;
        speed?: number;
        redact_quiz_blanks?: boolean;
      };
      timedCalls.push(body);
      const duration = 6;
      return respondJson(route, {
        audio_base64: silentWav48k(duration).toString("base64"),
        content_type: "audio/wav",
        duration_seconds: duration,
        resolved_voice_id: body.voice_id ?? "local_north_truc_ly",
        words: body.words.map((_w, index) => ({
          index,
          start: (index * duration) / Math.max(1, body.words.length),
          end: ((index + 1) * duration) / Math.max(1, body.words.length),
        })),
      });
    }
    if (path === "/voice/text-to-speech/phonics") {
      const body = route.request().postDataJSON() as {
        voice_id?: string;
        speed?: number;
        steps: { id: string; spoken_text: string; pause_after_ms: number }[];
      };
      const wav = silentWav48k(2);
      return respondJson(route, {
        audio_base64: wav.toString("base64"),
        content_type: "audio/wav",
        duration_seconds: 2,
        resolved_voice_id: body.voice_id ?? "local_north_truc_ly",
        step_timings: body.steps.map((s, idx) => ({
          id: s.id,
          index: idx,
          start: idx * 0.4,
          end: (idx + 1) * 0.4,
        })),
      });
    }
    return respondJson(route, {}, 404);
  });

  await page.route("http://127.0.0.1:8000/reading/**", async (route) => {
    if (route.request().method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: CORS_HEADERS });
    }
    const path = new URL(route.request().url()).pathname;
    const base = `/reading/sessions/${ids.session}`;
    const pageText = "Bé mèo nhỏ đang đọc sách cùng mẹ.";
    if (path === base + "/practice-state") {
      return respondJson(route, {
        session_id: ids.session,
        legacy_evidence_present: false,
        pages: [],
        words: [],
      });
    }
    if (path === base) {
      return respondJson(route, {
        id: ids.session,
        child_id: ids.child,
        book_id: ids.book,
        state: "PAGE_READY",
        started_at: "2026-11-11T00:00:00Z",
        ended_at: null,
        duration_ms: null,
      });
    }
    if (path === base + "/page") {
      return respondJson(route, {
        page_id: ids.page,
        page_revision_id: ids.revision,
        page_number: 1,
        confidence: null,
        width: 800,
        height: 1000,
        image_url: null,
        text: pageText,
        words: pageText.split(/\s+/u).map((w, idx) => ({
          word_id: `90000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
          word_index: idx,
          text: w,
          bbox: [0.05 + (idx % 4) * 0.2, 0.12, 0.15, 0.05],
          line_index: 0,
        })),
      });
    }
    if (path === base + "/progress") {
      return respondJson(route, {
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
    }
    if (path === base + "/completion-summary") {
      return respondJson(route, {
        duration_minutes: 2,
        pages_explored: 1,
        selected_range_pages: 1,
        practiced_words: 7,
      });
    }
    return route.fallback();
  });

  const questionId = "71000000-0000-4000-8000-000000000001";
  await page.route("http://127.0.0.1:8000/tutor/sessions/**", async (route) => {
    if (route.request().method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: CORS_HEADERS });
    }
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/questions/generate")) {
      return respondJson(route, {
        session_id: ids.session,
        total: 1,
        source: "RULE_BASED",
        created: true,
      });
    }
    if (path.endsWith("/questions/next")) {
      return respondJson(route, {
        question: {
          id: questionId,
          type: "CLOZE",
          prompt: "Điền từ còn thiếu vào câu: Mi cầm … che mưa cho bạn.",
          page_revision_id: ids.revision,
          source_span: {
            start_word_index: 0,
            end_word_index_exclusive: 5,
            sentence_index: 0,
          },
          difficulty: 1,
          answered: false,
        },
        choices: [
          { id: "a", label: "Quả táo", value: "Quả táo" },
          { id: "b", label: "Chiếc ô", value: "Chiếc ô" },
        ],
        progress_label: "Câu 1 / 1",
        position: 1,
        total: 1,
        completed: false,
      });
    }
    if (path.endsWith(`/questions/${questionId}/answer`)) {
      const body = route.request().postDataJSON() as { answer: string };
      const isCorrect = body.answer === "Chiếc ô";
      return respondJson(route, {
        answer_id: "72000000-0000-4000-8000-000000000001",
        question_id: questionId,
        submitted_answer: body.answer,
        is_correct: isCorrect,
        score: isCorrect ? 1 : 0,
        feedback_code: isCorrect ? "CORRECT" : "TRY_AGAIN",
        story_hint: isCorrect ? null : "Mi cầm … che mưa cho bạn.",
      });
    }
    return respondJson(route, {}, 404);
  });

  const picSessionId = "81000000-0000-4000-8000-000000000001";
  const basePicSession = {
    session_id: picSessionId,
    child_id: ids.child,
    child_grade: 2,
    source_type: "SAMPLE",
    sample_key: "classroom-scene",
    book_id: null,
    book_page_id: null,
    image_url: "/images/picture-description/sunny-garden.jpg",
    scene_title: "Giờ học vui trên lớp",
    status: "ACTIVE",
    best_stars: 0,
    best_score: 0,
    attempts_count: 0,
    guide: {
      is_child_safe: true,
      scene_title: "Giờ học vui trên lớp",
      scene_summary: "Cô giáo đang giảng bài cho các bạn học sinh trong lớp.",
      guiding_questions: ["Trong tranh cô giáo đang làm gì trên bục giảng?"],
      suggested_vocabulary: [
        { word: "cô giáo", hint: "Người dạy học hiền từ trên bục giảng" },
      ],
      model_sample_sentences: ["Cô giáo đang mỉm cười giảng bài cho cả lớp."],
    },
    attempts: [],
    created_at: "2026-11-15T08:00:00Z",
    updated_at: "2026-11-15T08:00:00Z",
  };

  await page.route("http://127.0.0.1:8000/games/**", async (route) => {
    if (route.request().method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === "/games/picture-description/catalog") {
      return respondJson(route, {
        samples: [
          {
            sample_key: "classroom-scene",
            title: "Giờ học vui trên lớp",
            theme: "Trường học",
            description: "Cô giáo giảng bài cho học sinh.",
            image_url: "/images/picture-description/sunny-garden.jpg",
          },
        ],
        book_pages: [],
      });
    }
    if (
      path === "/games/picture-description/sessions" &&
      route.request().method() === "GET"
    ) {
      return respondJson(route, []);
    }
    if (
      path === "/games/picture-description/sessions" &&
      route.request().method() === "POST"
    ) {
      return respondJson(route, basePicSession, 201);
    }
    if (
      path === `/games/picture-description/sessions/${picSessionId}/evaluate`
    ) {
      const payload = route.request().postDataJSON() as {
        transcript_text: string;
        input_mode: string;
        voice_id?: string;
      };
      pictureEvaluatePayloads.push(payload);
      const isMale = payload.voice_id === "local_central_quang_son";
      const attempt = {
        attempt_id: "82000000-0000-4000-8000-000000000001",
        attempt_number: 1,
        input_mode: payload.input_mode,
        transcript_text: payload.transcript_text,
        score_out_of_10: 9,
        stars: 3,
        evaluation_source: "FALLBACK",
        feedback: {
          is_relevant: true,
          score_out_of_10: 9,
          stars: 3,
          matched_details: ["Cô giáo giảng bài trên bục giảng"],
          missed_details: [],
          praise_message: isMale
            ? "Thầy khen bé quan sát rất tinh mắt và viết câu trọn ý!"
            : "Cô khen bé quan sát rất tinh mắt và viết câu trọn ý!",
          improvement_tip: isMale
            ? "Thầy gợi ý lần sau bé kể thêm bảng phấn xanh nhé."
            : "Cô gợi ý lần sau bé kể thêm bảng phấn xanh nhé.",
          upgraded_sentences: [
            "Cô giáo đang dịu dàng giảng bài cho các bạn nhỏ.",
          ],
          vocabulary_highlights: ["cô giáo"],
        },
        created_at: "2026-11-15T08:05:00Z",
      };
      return respondJson(route, {
        session: {
          ...basePicSession,
          status: "COMPLETED",
          best_stars: 3,
          best_score: 9,
          attempts_count: 1,
          attempts: [attempt],
        },
        latest_attempt: attempt,
      });
    }

    const shooterSessionId = "83000000-0000-4000-8000-000000000001";
    const shooterRoundId = "84000000-0000-4000-8000-000000000001";
    const token1 = "85000000-0000-4000-8000-000000000001";
    const token2 = "85000000-0000-4000-8000-000000000002";
    const token3 = "85000000-0000-4000-8000-000000000003";
    const shooterBook = {
      id: ids.book,
      name: "Sách xạ thủ",
      title: "Sách xạ thủ",
      author: "Tác giả API",
      min_grade: 1,
      max_grade: 3,
      available_rounds: 3,
    };
    if (path === "/games/sentence-shooter/books") {
      return respondJson(route, [shooterBook]);
    }
    if (
      path === "/games/sentence-shooter/sessions" &&
      route.request().method() === "POST"
    ) {
      return respondJson(
        route,
        {
          session_id: shooterSessionId,
          book: shooterBook,
          difficulty: "easy",
          total_rounds: 1,
          completed_rounds: 0,
          total_stars: 0,
          round: {
            round_id: shooterRoundId,
            round_number: 1,
            token_count: 3,
            tokens: [
              { id: token3, text: "sách." },
              { id: token2, text: "đọc" },
              { id: token1, text: "Bé" },
            ],
          },
        },
        201,
      );
    }
    if (path === `/games/sentence-shooter/sessions/${shooterSessionId}/shots`) {
      const shot = route.request().postDataJSON() as { token_id: string };
      const pos =
        shot.token_id === token1 ? 1 : shot.token_id === token2 ? 2 : 3;
      const done = pos === 3;
      return respondJson(route, {
        is_correct: true,
        correct_count: pos,
        token_count: 3,
        mistakes_total: 0,
        completed_rounds: done ? 1 : 0,
        total_stars: done ? 3 : 0,
        round_completed: done,
        session_completed: done,
        next_expected_position: pos,
        stars_awarded: done ? 3 : 0,
        completed_sentence: done ? "Bé đọc sách." : null,
        next_round: null,
        message: done ? "Hoàn thành câu!" : "Hay lắm!",
      });
    }
    if (
      path === `/games/sentence-shooter/sessions/${shooterSessionId}/result`
    ) {
      return respondJson(route, {
        session_id: shooterSessionId,
        book: shooterBook,
        difficulty: "easy",
        status: "COMPLETED",
        total_rounds: 1,
        completed_rounds: 1,
        correct_count: 3,
        mistakes_total: 0,
        hint_count: 0,
        total_stars: 3,
        duration_seconds: 12,
        started_at: "2026-11-15T08:00:00Z",
        completed_at: "2026-11-15T08:00:12Z",
      });
    }
    return respondJson(route, {}, 404);
  });

  return { ttsCalls, timedCalls, pictureEvaluatePayloads };
}

test("Cross-feature voice lock, default split-brain reset, Quiz blank redaction, Thầy/Cô persona sync, and android-background stop", async ({
  page,
}) => {
  const harness = await installCrossFeatureHarness(page);

  // 1. Book Reading: select male voice Thầy Quang Sơn, test default reset split-brain fix, then re-lock Thầy Quang Sơn
  await page.goto(`/reading/${ids.session}?state=reading`);
  await expect(
    page.getByRole("button", { name: "Nghe đọc mẫu cả trang" }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Giọng đọc", exact: true }).click();
  await page.getByRole("radio", { name: /Thầy Quang Sơn/ }).click();

  // Verify "Dùng giọng mặc định" resets BOTH voiceId and region to Cô Trúc Ly (north) with zero split-brain
  const defaultRadio = page.getByRole("radio", { name: /Dùng giọng mặc định/ });
  if ((await defaultRadio.count()) > 0) {
    await defaultRadio.click();
    await page.getByRole("button", { name: "Đóng hộp thoại" }).click();
    harness.ttsCalls.length = 0;
    await page.getByRole("button", { name: "Bé", exact: true }).click();
    await expect.poll(() => harness.ttsCalls.length).toBeGreaterThanOrEqual(1);
    expect(harness.ttsCalls.at(-1)?.voice_id).toBe("local_north_truc_ly");

    await page.getByRole("button", { name: "Giọng đọc", exact: true }).click();
    await page.getByRole("radio", { name: /Thầy Quang Sơn/ }).click();
  }
  await page.getByRole("button", { name: "Đóng hộp thoại" }).click();

  // Play page reading in locked Thầy Quang Sơn voice and verify viread:android-background stops audio immediately
  harness.timedCalls.length = 0;
  await page.getByRole("button", { name: "Nghe đọc mẫu cả trang" }).click();
  await expect.poll(() => harness.timedCalls.length).toBeGreaterThanOrEqual(1);
  expect(harness.timedCalls[0]?.voice_id).toBe("local_central_quang_son");
  await expect
    .poll(() =>
      page.evaluate(
        () => window.__crossVoiceProbe?.audios.some((a) => !a.paused) ?? false,
      ),
    )
    .toBe(true);

  await page.evaluate(() => {
    window.dispatchEvent(new Event("viread:android-background"));
  });
  await expect
    .poll(() =>
      page.evaluate(
        () => window.__crossVoiceProbe?.audios.every((a) => a.paused) ?? true,
      ),
    )
    .toBe(true);

  // 2. Comprehension Quiz: inherits Thầy Quang Sơn & passes redact_quiz_blanks=true on story_hint
  harness.ttsCalls.length = 0;
  await page.goto(`/reading/${ids.session}?state=question`);
  await expect(page.getByRole("button", { name: "Giọng đọc" })).toBeVisible();
  await page.getByRole("button", { name: /Quả táo/ }).click();
  await expect
    .poll(() => harness.ttsCalls.some((c) => c.redact_quiz_blanks === true))
    .toBe(true);
  const quizHintCall = harness.ttsCalls.find(
    (c) => c.redact_quiz_blanks === true,
  );
  expect(quizHintCall?.voice_id).toBe("local_central_quang_son");

  // 3. Difficult Words: header mounts Giọng đọc, changing voice in-place never reverts to mount-time child.settings.voice when opening the practice panel!
  await page.goto(`/reports/difficult-words?childId=${ids.child}`);
  await expect(
    page.getByRole("button", { name: "Giọng đọc" }).first(),
  ).toBeVisible();
  await page.getByRole("button", { name: "Giọng đọc" }).first().click();
  await page.getByRole("radio", { name: /Cô Thục Đoan/ }).click();
  await page.getByRole("radio", { name: /Thầy Quang Sơn/ }).click();
  await page.getByRole("button", { name: "Đóng hộp thoại" }).click();
  harness.ttsCalls.length = 0;
  await page.getByRole("button", { name: /Luyện 1 từ cần ôn/ }).click();
  await expect
    .poll(() =>
      harness.ttsCalls.some((c) => c.voice_id === "local_central_quang_son"),
    )
    .toBe(true);
  expect(
    harness.ttsCalls.every((c) => c.voice_id === "local_central_quang_son"),
  ).toBe(true);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("viread:android-background"));
  });

  // 4. Picture Description: Thầy tutor persona active while "cô giáo" picture content stays 100% untouched
  await page.goto(`/entertainment/picture-description?childId=${ids.child}`);
  await expect(page.getByRole("button", { name: "Giọng đọc" })).toBeVisible();
  await expect(page.getByText(/ElevenLabs/i)).toHaveCount(0);
  await page.getByRole("button", { name: "Khám phá tranh này" }).click();
  await expect(page.getByText("Giờ học vui trên lớp")).toBeVisible();

  // Open hints: vocabulary "cô giáo" in the picture must stay "cô giáo" (NEVER turned into "thầy giáo")
  await page.getByRole("button", { name: /Mở gợi ý câu hỏi/i }).click();
  await expect(page.getByRole("button", { name: /cô giáo/i })).toBeVisible();

  // Submit description: button addresses tutor as "thầy giáo AI" and sends voice_id="local_central_quang_son"
  await page
    .getByLabel("Nội dung bé mô tả bức tranh")
    .fill("Trong lớp học cô giáo đang giảng bài rất vui vẻ.");
  const submitBtn = page.getByRole("button", {
    name: /Gửi thầy giáo AI chấm bài/i,
  });
  await expect(submitBtn).toBeVisible();
  await submitBtn.click();

  await expect.poll(() => harness.pictureEvaluatePayloads.length).toBe(1);
  expect(harness.pictureEvaluatePayloads[0]?.voice_id).toBe(
    "local_central_quang_son",
  );
  await expect(
    page.getByText("Thầy khen bé quan sát rất tinh mắt và viết câu trọn ý!"),
  ).toBeVisible();
  await expect(
    page.getByText(/Từ ngữ miêu tả hay thầy tặng bé/i),
  ).toBeVisible();
  await expect(
    page.getByText(/Cô giáo đang dịu dàng giảng bài cho các bạn nhỏ\./),
  ).toBeVisible();

  // Switch back to "Mô tả tranh" tab and verify model sample sentence keeps "Cô giáo" intact
  await page.getByRole("tab", { name: "Mô tả tranh" }).click();
  const sampleToggle = page.getByRole("button", {
    name: /Xem câu mẫu tham khảo/i,
  });
  await expect(sampleToggle).toBeVisible();
  await sampleToggle.click();
  await expect(
    page.getByText(/Cô giáo đang mỉm cười giảng bài cho cả lớp\./),
  ).toBeVisible();

  // 5. Sentence Shooter: mounts Giọng đọc, inherits Thầy Quang Sơn, and prefetches/plays completed sentence
  harness.ttsCalls.length = 0;
  await page.goto(`/entertainment/sentence-shooter?childId=${ids.child}`);
  await expect(page.getByRole("button", { name: "Giọng đọc" })).toBeVisible();
  await page.getByRole("button", { name: /Sách xạ thủ/ }).click();
  await page.getByRole("button", { name: /Bắt đầu chơi/ }).click();
  await page.getByRole("button", { name: "Bé", exact: true }).click();
  await page.getByRole("button", { name: "đọc", exact: true }).click();
  await page.getByRole("button", { name: "sách.", exact: true }).click();
  await expect
    .poll(() =>
      harness.ttsCalls.some((c) => c.voice_id === "local_central_quang_son"),
    )
    .toBe(true);
});
