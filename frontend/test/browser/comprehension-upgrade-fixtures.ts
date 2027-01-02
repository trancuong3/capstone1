import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  expect,
  type Locator,
  type Page,
  type Route,
  type TestInfo,
} from "@playwright/test";
import {
  ids,
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
  readyVoiceStatus,
  type BrowserApiState,
} from "./real-data-fixture";

export const SCREENSHOT_DIR =
  process.env.COMPREHENSION_SCREENSHOT_DIR?.trim() ||
  "test-results/comprehension-evidence";

export type ChoiceLetter = "A" | "B" | "C" | "D";

export interface QuizChoiceFixture {
  readonly id: ChoiceLetter;
  readonly label: string;
  readonly value: string;
}

export interface QuizQuestionFixture {
  readonly id: string;
  readonly type: "FACTUAL" | "CLOZE" | "VOCABULARY";
  readonly prompt: string;
  readonly correct: string;
  readonly story_hint: string;
  readonly choices: readonly QuizChoiceFixture[];
}

export const DEFAULT_COMPREHENSION_QUESTIONS: readonly QuizQuestionFixture[] = [
  {
    id: "81000000-0000-4000-8000-000000000001",
    type: "FACTUAL",
    prompt: "Khi vừa thức dậy, bé Thỏ nhìn thấy gì ở ngoài cửa sổ?",
    correct: "Ông mặt trời to tròn",
    story_hint:
      "Buổi sáng vừa mở cửa sổ, bé Thỏ thấy ông mặt trời to tròn đang tỏa nắng ấm.",
    choices: [
      { id: "A", label: "Một chú chim nhỏ", value: "Một chú chim nhỏ" },
      { id: "B", label: "Ông mặt trời to tròn", value: "Ông mặt trời to tròn" },
      { id: "C", label: "Những bông hoa hồng", value: "Những bông hoa hồng" },
    ],
  },
  {
    id: "81000000-0000-4000-8000-000000000002",
    type: "FACTUAL",
    prompt: "Trên cành cây đầu ngõ, bé Thỏ nghe thấy tiếng ai hót vang?",
    correct: "Một chú chim nhỏ",
    story_hint:
      "Trên cành cây xanh, một chú chim nhỏ đang cất tiếng hót líu lo.",
    choices: [
      { id: "A", label: "Một chú chim nhỏ", value: "Một chú chim nhỏ" },
      { id: "B", label: "Chú mèo mướp", value: "Chú mèo mướp" },
      { id: "C", label: "Bác gấu nâu", value: "Bác gấu nâu" },
    ],
  },
  {
    id: "81000000-0000-4000-8000-000000000003",
    type: "CLOZE",
    prompt: "Bé Thỏ hái món quà nào ở góc vườn để tặng mẹ?",
    correct: "Những bông hoa hồng",
    story_hint:
      "Ở góc vườn đầy nắng, bé Thỏ chọn những bông hoa hồng thơm ngát tặng mẹ.",
    choices: [
      { id: "A", label: "Quả táo đỏ", value: "Quả táo đỏ" },
      { id: "B", label: "Chiếc lá vàng", value: "Chiếc lá vàng" },
      { id: "C", label: "Những bông hoa hồng", value: "Những bông hoa hồng" },
    ],
  },
];

const STORY_WORDS = [
  "Sáng",
  "sớm",
  "bé",
  "Thỏ",
  "mở",
  "cửa",
  "sổ",
  "ngắm",
  "ông",
  "mặt",
  "trời",
  "to",
  "tròn",
  "và",
  "những",
  "bông",
  "hoa",
  "hồng",
].map((text, index) => ({
  word_id: `91000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  word_index: index,
  text,
  bbox: [
    0.06 + (index % 6) * 0.14,
    0.2 + Math.floor(index / 6) * 0.12,
    0.12,
    0.07,
  ] as const,
  line_index: Math.floor(index / 6),
}));

const FIXTURE_VOICES = [
  {
    voice_id: "local_north_truc_ly",
    name: "Cô Trúc Ly",
    provider: "local",
    region: "north",
    region_label: "Miền Bắc",
    model_version: "vieneu-v3-turbo-onnx-fp32-3.8.5",
    category: "local_neural",
    gender: "female",
    accent: "Miền Bắc",
    use_case: "reading_coach",
    description: "Miền Bắc · Nữ · Tự nhiên, ấm áp",
    preview_url: null,
    is_default: true,
  },
  {
    voice_id: "local_north_thien_minh",
    name: "Thầy Thiện Minh",
    provider: "local",
    region: "north",
    region_label: "Miền Bắc",
    model_version: "vieneu-v3-turbo-onnx-fp32-3.8.5",
    category: "local_neural",
    gender: "male",
    accent: "Miền Bắc",
    use_case: "storytelling",
    description: "Miền Bắc · Nam · Kể chuyện truyền cảm",
    preview_url: null,
    is_default: false,
  },
  {
    voice_id: "local_south_my_duyen",
    name: "Cô Mỹ Duyên",
    provider: "local",
    region: "south",
    region_label: "Miền Nam",
    model_version: "vieneu-v3-turbo-onnx-fp32-3.8.5",
    category: "local_neural",
    gender: "female",
    accent: "Miền Nam",
    use_case: "storytelling",
    description: "Miền Nam · Nữ · Đọc truyện thiếu nhi",
    preview_url: null,
    is_default: false,
  },
] as const;

function buildWavBuffer(durationMs = 100): Buffer {
  const dataBytes = 32 * Math.round(durationMs);
  const audio = Buffer.alloc(44 + dataBytes);
  audio.write("RIFF");
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write("WAVE", 8);
  audio.write("fmt ", 12);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(16000, 24);
  audio.writeUInt32LE(32000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write("data", 36);
  audio.writeUInt32LE(dataBytes, 40);
  return audio;
}

function buildCorsHeaders(route: Route): Record<string, string> {
  const origin = route.request().headers()["origin"] ?? PLAYWRIGHT_ORIGIN;
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-headers":
      "authorization,content-type,accept,x-voice-policy-mode,x-allow-google-stt-fallback,x-allow-google-tts-fallback,x-voice-region,x-voice-session-id,x-voice-page-id,x-voice-turn-id,x-voice-lock-update",
    "access-control-expose-headers":
      "x-voice-provider,x-voice-region,x-voice-fallback-used,x-voice-cache-hit,x-voice-voice-id",
    "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  };
}

export interface SayOptions {
  readonly onsetAt?: number | null;
  readonly audioEndedAt?: number | null;
  readonly turnId?: string;
  readonly segmentId?: string;
}

export interface SpeechAlternativeInput {
  readonly transcript: string;
  readonly confidence?: number;
}

interface QuizSpeechBridge {
  count: () => number;
  activeHasListener: () => boolean;
  activeMaxAlternatives: () => number | null;
  activeStartCount: () => number;
  totalStartCount: () => number;
  say: (transcript: string, confidence?: number, opts?: SayOptions) => void;
  sayFinalBatch: (transcripts: readonly string[]) => void;
  sayAlternatives: (
    alts: readonly SpeechAlternativeInput[],
    opts?: SayOptions,
  ) => void;
  sayInterim: (transcript: string, opts?: SayOptions) => void;
  emitError: (error: string) => void;
  triggerEnd: () => void;
  emitErrorAndEnd: (error: string) => void;
  spoken: () => string[];
}

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function createDeferred(): Deferred {
  let resolveFn: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

export interface ComprehensionHarnessOptions {
  readonly initialState?: "question" | "reading";
  readonly questions?: readonly QuizQuestionFixture[];
  readonly answerDelayMs?: number;
  readonly holdAnswers?: boolean;
  readonly ttsDelayMs?: number;
  /** Give each silent fixture clip a known length to identify actual playback even when answers prefetch. */
  readonly ttsDurationMs?: (text: string) => number;
  readonly holdTts?: boolean;
  readonly failAnswerCount?: number;
  readonly defaultVoiceId?: string;
  readonly skipInitialGoto?: boolean;
}

export interface AnswerRequestLog {
  readonly questionId: string;
  readonly answer: string;
  readonly isCorrect: boolean;
}

export interface ComprehensionHarness {
  readonly apiState: BrowserApiState;
  readonly questions: readonly QuizQuestionFixture[];
  readonly nextPayloads: Array<Record<string, unknown>>;
  readonly answerRequests: AnswerRequestLog[];
  readonly answerResponses: Array<Record<string, unknown>>;
  readonly ttsRequests: string[];
  readonly voiceLockUpdates: Array<Record<string, unknown>>;
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
  setHoldAnswers: (hold: boolean) => void;
  setAnswerDelayMs: (ms: number) => void;
  pendingAnswerCount: () => number;
  waitForPendingAnswer: (
    timeoutMs?: number,
  ) => Promise<{ questionId: string; answer: string }>;
  releasePendingAnswer: () => void;
  setHoldTts: (hold: boolean) => void;
  releasePendingTts: () => void;
  waitForListening: (opts?: {
    minInstances?: number;
    minTotalStarts?: number;
    waitAfterTtsMs?: number;
    timeoutMs?: number;
  }) => Promise<void>;
  speech: {
    count: () => Promise<number>;
    activeHasListener: () => Promise<boolean>;
    activeMaxAlternatives: () => Promise<number | null>;
    activeStartCount: () => Promise<number>;
    totalStartCount: () => Promise<number>;
    say: (
      transcript: string,
      confidence?: number,
      opts?: SayOptions,
    ) => Promise<void>;
    sayAlternatives: (
      alts: readonly SpeechAlternativeInput[],
      opts?: SayOptions,
    ) => Promise<void>;
    sayInterim: (transcript: string, opts?: SayOptions) => Promise<void>;
    sayFinalBatch: (transcripts: readonly string[]) => Promise<void>;
    emitError: (error: string) => Promise<void>;
    triggerEnd: () => Promise<void>;
    emitErrorAndEnd: (error: string) => Promise<void>;
    spoken: () => Promise<string[]>;
  };
}

export async function installComprehensionHarness(
  page: Page,
  options: ComprehensionHarnessOptions = {},
): Promise<ComprehensionHarness> {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

  const apiState = await installApiFixture(page);

  const now = "2026-11-28T10:00:00Z";
  const base = `/reading/sessions/${ids.session}`;
  const questions = options.questions ?? DEFAULT_COMPREHENSION_QUESTIONS;
  const defaultVoiceId = options.defaultVoiceId ?? "local_north_truc_ly";

  const nextPayloads: Array<Record<string, unknown>> = [];
  const answerRequests: AnswerRequestLog[] = [];
  const answerResponses: Array<Record<string, unknown>> = [];
  const ttsRequests: string[] = [];
  const voiceLockUpdates: Array<Record<string, unknown>> = [];

  let quizIndex = 0;
  let failAnswerRemaining = options.failAnswerCount ?? 0;
  let holdAnswers = Boolean(options.holdAnswers);
  let answerDelayMs = options.answerDelayMs ?? 0;
  let holdTts = Boolean(options.holdTts);

  const pendingAnswers: Array<{
    questionId: string;
    answer: string;
    gate: Deferred;
  }> = [];
  let pendingAnswerWaiters: Array<
    (info: { questionId: string; answer: string }) => void
  > = [];
  let pendingTtsGates: Deferred[] = [];

  const drainPendingGates = () => {
    const answerEntries = pendingAnswers.splice(0, pendingAnswers.length);
    for (const entry of answerEntries) {
      entry.gate.resolve();
    }
    const ttsGates = pendingTtsGates.splice(0, pendingTtsGates.length);
    for (const gate of ttsGates) {
      gate.resolve();
    }
  };
  page.on("close", drainPendingGates);

  const respondJson = (route: Route, body: unknown, status = 200) =>
    route.fulfill({
      status,
      headers: buildCorsHeaders(route),
      contentType: "application/json",
      body: JSON.stringify(body),
    });

  const pagePayload = {
    page_id: ids.page,
    page_revision_id: ids.revision,
    page_number: 1,
    confidence: 0.97,
    width: 600,
    height: 800,
    image_overlay_safe: false,
    image_url: null,
    text: STORY_WORDS.map((w) => w.text).join(" "),
    words: STORY_WORDS,
  };

  const progressPayload = {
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
    completed_pages: 1,
    pages: [
      {
        page_id: ids.page,
        page_revision_id: ids.revision,
        page_number: 1,
        page_order: 0,
        status: "COMPLETED",
        started_at: now,
        completed_at: now,
      },
    ],
  };

  await page.route("http://127.0.0.1:8000/reading/**", (route) => {
    if (route.request().method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: buildCorsHeaders(route) });
    }
    const urlPath = new URL(route.request().url()).pathname;
    if (urlPath === base) {
      return respondJson(route, {
        id: ids.session,
        child_id: ids.child,
        book_id: ids.book,
        state: "PAGE_READY",
        started_at: now,
        ended_at: null,
        duration_ms: null,
      });
    }
    if (urlPath === `${base}/page`) {
      return respondJson(route, pagePayload);
    }
    if (urlPath === `${base}/progress`) {
      return respondJson(route, progressPayload);
    }
    if (urlPath === `${base}/practice-state`) {
      return respondJson(route, {
        session_id: ids.session,
        legacy_evidence_present: false,
        pages: [],
        words: [],
      });
    }
    if (urlPath === `${base}/completion-summary`) {
      return respondJson(route, {
        assessment: null,
        duration_minutes: 2,
        pages_explored: 1,
        selected_range_pages: 1,
        practiced_words: STORY_WORDS.length,
        score: 100,
        correct_words: STORY_WORDS.map((w) => w.text),
        mispronounced_words: [],
        skipped_words: [],
        transcripts: [STORY_WORDS.map((w) => w.text).join(" ")],
        spoken_words: STORY_WORDS.map((w) => w.text),
      });
    }
    if (urlPath === `${base}/finish`) {
      return respondJson(route, {
        id: ids.session,
        child_id: ids.child,
        book_id: ids.book,
        state: "FINISHED",
        started_at: now,
        ended_at: now,
        duration_ms: 90_000,
      });
    }
    return route.fallback();
  });

  await page.route("http://127.0.0.1:8000/books/*/pages", (route) => {
    if (route.request().method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: buildCorsHeaders(route) });
    }
    return respondJson(route, [
      {
        page_id: ids.page,
        page_number: 1,
        lifecycle_status: "ACTIVE",
        current_verified_revision_id: ids.revision,
        preview_url: null,
      },
    ]);
  });

  await page.route("http://127.0.0.1:8000/voice/**", async (route) => {
    if (route.request().method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: buildCorsHeaders(route) });
    }
    const urlPath = new URL(route.request().url()).pathname;
    if (urlPath === "/voice/status" && route.request().method() === "GET") {
      return respondJson(route, readyVoiceStatus(defaultVoiceId));
    }
    if (urlPath === "/voice/voices" && route.request().method() === "GET") {
      return respondJson(route, {
        default_voice_id: defaultVoiceId,
        local_worker_ready: true,
        google_tts_available: false,
        cached_voice_ids: FIXTURE_VOICES.map((v) => v.voice_id),
        voices: FIXTURE_VOICES,
      });
    }
    if (
      urlPath === "/voice/session-lock" &&
      route.request().method() === "PUT"
    ) {
      const body = (route.request().postDataJSON() ?? {}) as Record<
        string,
        unknown
      >;
      voiceLockUpdates.push(body);
      const voiceId =
        typeof body.voice_id === "string" && body.voice_id.trim()
          ? body.voice_id.trim()
          : defaultVoiceId;
      return respondJson(route, {
        session_id:
          typeof body.session_id === "string" ? body.session_id : ids.session,
        voice_id: voiceId,
        provider: voiceId.startsWith("google_") ? "google" : "local",
        locked: true,
      });
    }
    if (urlPath === "/voice/text-to-speech") {
      let durationMs: number | undefined;
      try {
        const body = route.request().postDataJSON() as { text?: string } | null;
        if (body?.text) {
          ttsRequests.push(body.text);
          durationMs = options.ttsDurationMs?.(body.text);
        }
      } catch {
        // Ignore non-JSON body
      }
      if (options.ttsDelayMs && options.ttsDelayMs > 0) {
        await new Promise((r) => setTimeout(r, options.ttsDelayMs));
      }
      if (holdTts) {
        const gate = createDeferred();
        pendingTtsGates.push(gate);
        await gate.promise;
        if (route.request().failure() || page.isClosed()) {
          return;
        }
      }
      try {
        await route.fulfill({
          status: 200,
          headers: buildCorsHeaders(route),
          contentType: "audio/wav",
          body: buildWavBuffer(durationMs),
        });
      } catch {
        // Request aborted or page closed while TTS gate was held
      }
      return;
    }
    return route.fallback();
  });

  await page.route(
    "http://127.0.0.1:8000/fluency/children/*/sessions/*/analyze-prosody",
    (route) => {
      if (route.request().method() === "OPTIONS") {
        return route.fulfill({ status: 204, headers: buildCorsHeaders(route) });
      }
      return respondJson(route, {
        child_id: ids.child,
        session_id: ids.session,
        visibility_scope: "PARENT_PRIVATE",
        comma_pause_score: 88,
        period_pause_score: 90,
        intonation_contour_score: 86,
        overall_prosody_score: 88,
        grade_band_verdict: "GOOD",
        coaching_tip_vi: "Bé đọc mạch lạc, ngắt nghỉ tự nhiên lắm!",
        clauses: [],
        median_inter_word_gap_ms: 190,
        noise_floor_rms: 0.01,
        audio_analyzed: true,
        model_version: "prosody-v1",
        persisted: true,
      });
    },
  );

  await page.route(
    "http://127.0.0.1:8000/profiles/children/*/reading-passport",
    (route) => {
      if (route.request().method() === "OPTIONS") {
        return route.fulfill({ status: 204, headers: buildCorsHeaders(route) });
      }
      return respondJson(route, {
        child_id: ids.child,
        child_alias: "Bé API",
        unlocked_stamps_count: 1,
        total_stamps_count: 4,
        streak_days: 2,
        gentle_message_vi: "Bé đang giữ nhịp đọc rất vui!",
        stamps: [],
      });
    },
  );

  await page.route(
    "http://127.0.0.1:8000/profiles/children/*/encouragement-note",
    (route) => {
      if (route.request().method() === "OPTIONS") {
        return route.fulfill({ status: 204, headers: buildCorsHeaders(route) });
      }
      return respondJson(route, null);
    },
  );

  await page.route("http://127.0.0.1:8000/tutor/**", async (route) => {
    if (route.request().method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: buildCorsHeaders(route) });
    }
    const urlPath = new URL(route.request().url()).pathname;

    if (urlPath.endsWith("/questions/generate")) {
      return respondJson(route, {
        session_id: ids.session,
        total: questions.length,
        source: "AI",
        created: true,
      });
    }

    if (urlPath.endsWith("/questions/next")) {
      const q = questions[quizIndex];
      const payload: Record<string, unknown> = q
        ? {
            question: {
              id: q.id,
              type: q.type,
              prompt: q.prompt,
              page_revision_id: ids.revision,
              source_span: {
                start_word_index: 0,
                end_word_index_exclusive: 4,
                sentence_index: 0,
              },
              difficulty: 1,
              answered: false,
            },
            choices: q.choices,
            progress_label: `Câu ${quizIndex + 1}/${questions.length}`,
            position: quizIndex + 1,
            total: questions.length,
            completed: false,
          }
        : {
            question: null,
            choices: [],
            progress_label: "Hoàn thành",
            position: questions.length,
            total: questions.length,
            completed: true,
          };
      nextPayloads.push(payload);
      return respondJson(route, payload);
    }

    if (urlPath.endsWith(`/questions/${questions[quizIndex]?.id}/clue`)) {
      return respondJson(route, {
        question_id: questions[quizIndex]!.id,
        page_revision_id: ids.revision,
        clue: quizIndex === 0 ? "Bé Thỏ thấy … đang tỏa nắng ấm." : null,
      });
    }
    if (urlPath.endsWith("/questions/skip")) {
      quizIndex = questions.length;
      return route.fulfill({ status: 204, headers: buildCorsHeaders(route) });
    }
    if (urlPath.endsWith(`/questions/${questions[quizIndex]?.id}/skip`)) {
      quizIndex += 1;
      return route.fulfill({ status: 204, headers: buildCorsHeaders(route) });
    }
    if (urlPath.includes("/questions/") && urlPath.endsWith("/answer")) {
      if (failAnswerRemaining > 0) {
        failAnswerRemaining -= 1;
        return respondJson(route, { detail: "Temporary 500" }, 500);
      }
      const body = (route.request().postDataJSON() ?? {}) as {
        answer?: string;
      };
      const answer = body.answer ?? "";
      const q = questions[quizIndex] ?? questions[0];
      const isCorrect = answer === q.correct;

      if (holdAnswers) {
        const entry = { questionId: q.id, answer, gate: createDeferred() };
        pendingAnswers.push(entry);
        const waiters = pendingAnswerWaiters;
        pendingAnswerWaiters = [];
        for (const notify of waiters) {
          notify({ questionId: q.id, answer });
        }
        try {
          await entry.gate.promise;
        } finally {
          const idx = pendingAnswers.indexOf(entry);
          if (idx !== -1) {
            pendingAnswers.splice(idx, 1);
          }
        }
        if (route.request().failure() || page.isClosed()) {
          return;
        }
      } else if (answerDelayMs > 0) {
        await new Promise((r) => setTimeout(r, answerDelayMs));
        if (route.request().failure() || page.isClosed()) {
          return;
        }
      }

      answerRequests.push({
        questionId: q.id,
        answer,
        isCorrect,
      });

      quizIndex += 1;

      const responsePayload: Record<string, unknown> = {
        answer_id: `82000000-0000-4000-8000-${String(answerRequests.length).padStart(12, "0")}`,
        question_id: q.id,
        submitted_answer: answer,
        is_correct: isCorrect,
        score: isCorrect ? 1 : 0,
        feedback_code: isCorrect ? "CORRECT" : "TRY_AGAIN",
        story_hint: isCorrect ? null : q.story_hint,
        correct_answer: q.correct,
      };
      answerResponses.push(responsePayload);
      try {
        await respondJson(route, responsePayload);
      } catch {
        // Request aborted or page closed while answer gate was held
      }
      return;
    }

    return route.fallback();
  });

  await page.addInitScript(() => {
    interface StoredAlt {
      transcript: string;
      confidence: number;
    }
    interface StoredResult {
      isFinal: boolean;
      length: number;
      onsetAt?: number | null;
      audioEndedAt?: number | null;
      turnId?: string;
      segmentId?: string;
      [index: number]: StoredAlt;
    }

    const instances: FakeSpeechRecognition[] = [];
    const spoken: string[] = [];

    class FakeSpeechRecognition {
      continuous = true;
      interimResults = true;
      lang = "vi-VN";
      maxAlternatives = 1;
      onresult: ((event: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      results: StoredResult[] = [];
      startCount = 0;

      constructor() {
        instances.push(this);
      }

      start() {
        if (this.startCount > 0) {
          this.results = [];
        }
        this.startCount += 1;
      }

      abort() {
        this.onend?.();
      }

      stop() {
        this.onend?.();
      }

      sayAlternatives(
        alts: ReadonlyArray<{ transcript: string; confidence?: number }>,
        opts?: {
          onsetAt?: number | null;
          audioEndedAt?: number | null;
          turnId?: string;
          segmentId?: string;
        },
      ) {
        const resultObj: StoredResult = {
          isFinal: true,
          length: alts.length,
          ...(opts?.onsetAt !== undefined ? { onsetAt: opts.onsetAt } : {}),
          ...(opts?.audioEndedAt !== undefined
            ? { audioEndedAt: opts.audioEndedAt }
            : {}),
          ...(opts?.turnId ? { turnId: opts.turnId } : {}),
          ...(opts?.segmentId ? { segmentId: opts.segmentId } : {}),
        };
        alts.forEach((alt, idx) => {
          resultObj[idx] = {
            transcript: alt.transcript,
            confidence: alt.confidence ?? 0.95,
          };
        });
        this.results.push(resultObj);
        this.onresult?.({
          resultIndex: this.results.length - 1,
          results: [...this.results],
        });
      }

      say(
        transcript: string,
        confidence = 0.95,
        opts?: {
          onsetAt?: number | null;
          audioEndedAt?: number | null;
          turnId?: string;
          segmentId?: string;
        },
      ) {
        this.sayAlternatives([{ transcript, confidence }], opts);
      }

      sayInterim(
        transcript: string,
        opts?: {
          onsetAt?: number | null;
        },
      ) {
        const interimObj: StoredResult = {
          isFinal: false,
          length: 1,
          ...(opts?.onsetAt !== undefined ? { onsetAt: opts.onsetAt } : {}),
          0: { transcript, confidence: 0 },
        };
        this.onresult?.({
          resultIndex: this.results.length,
          results: [...this.results, interimObj],
        });
      }
    }

    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      value: FakeSpeechRecognition,
    });
    Object.defineProperty(window, "webkitSpeechRecognition", {
      configurable: true,
      value: FakeSpeechRecognition,
    });

    const viVoice = {
      lang: "vi-VN",
      name: "Fixture Vietnamese",
      localService: true,
      default: true,
      voiceURI: "fixture-vi",
    } as SpeechSynthesisVoice;

    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        getVoices: () => [viVoice],
        speak: (utterance: SpeechSynthesisUtterance) => {
          spoken.push(utterance.text);
          setTimeout(() => {
            utterance.onstart?.({} as SpeechSynthesisEvent);
            setTimeout(() => {
              utterance.onend?.({
                elapsedTime: 0.25,
              } as SpeechSynthesisEvent);
            }, 40);
          }, 10);
        },
        cancel: () => {},
        pause: () => {},
        resume: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });

    const getActive = (): FakeSpeechRecognition => {
      for (let i = instances.length - 1; i >= 0; i -= 1) {
        if (instances[i]?.onresult !== null) {
          return instances[i]!;
        }
      }
      const latest = instances[instances.length - 1];
      if (!latest) {
        throw new Error("No active SpeechRecognition instance");
      }
      return latest;
    };

    const bridge = {
      count: () => instances.length,
      activeHasListener: () => {
        const latest = instances[instances.length - 1];
        return Boolean(
          latest && latest.onresult !== null && latest.startCount > 0,
        );
      },
      activeMaxAlternatives: () => {
        const latest = instances[instances.length - 1];
        return latest ? latest.maxAlternatives : null;
      },
      activeStartCount: () => {
        const latest = instances[instances.length - 1];
        return latest ? latest.startCount : 0;
      },
      totalStartCount: () =>
        instances.reduce((sum, item) => sum + item.startCount, 0),
      say: (
        transcript: string,
        confidence = 0.95,
        opts?: {
          onsetAt?: number | null;
          audioEndedAt?: number | null;
          turnId?: string;
          segmentId?: string;
        },
      ) => {
        getActive().say(transcript, confidence, opts);
      },
      sayFinalBatch: (transcripts: readonly string[]) => {
        const rec = getActive();
        const resultIndex = rec.results.length;
        for (const transcript of transcripts) {
          rec.results.push({
            isFinal: true,
            length: 1,
            0: { transcript, confidence: 0.95 },
          });
        }
        rec.onresult?.({ resultIndex, results: [...rec.results] });
      },
      sayAlternatives: (
        alts: ReadonlyArray<{ transcript: string; confidence?: number }>,
        opts?: {
          onsetAt?: number | null;
          audioEndedAt?: number | null;
          turnId?: string;
          segmentId?: string;
        },
      ) => {
        getActive().sayAlternatives(alts, opts);
      },
      sayInterim: (
        transcript: string,
        opts?: {
          onsetAt?: number | null;
        },
      ) => {
        getActive().sayInterim(transcript, opts);
      },
      emitError: (error: string) => {
        getActive().onerror?.({ error });
      },
      triggerEnd: () => {
        getActive().onend?.();
      },
      emitErrorAndEnd: (error: string) => {
        const active = getActive();
        active.onerror?.({ error });
        active.onend?.();
      },
      spoken: () => [...spoken],
    };

    Object.assign(window, { __quizSpeech: bridge });
  });

  if (!options.skipInitialGoto) {
    const stateParam = options.initialState ?? "question";
    await page.goto(`/reading/${ids.session}?state=${stateParam}`, {
      waitUntil: "domcontentloaded",
    });
  }

  const evalBridge = async <T>(fn: (b: QuizSpeechBridge) => T): Promise<T> =>
    page.evaluate((fnStr) => {
      const bridge = (window as unknown as { __quizSpeech?: QuizSpeechBridge })
        .__quizSpeech;
      if (!bridge) {
        throw new Error("Missing window.__quizSpeech bridge");
      }
      const runner = new Function("b", `return (${fnStr})(b);`) as (
        b: QuizSpeechBridge,
      ) => T;
      return runner(bridge);
    }, fn.toString());

  const speech: ComprehensionHarness["speech"] = {
    count: () => evalBridge((b) => b.count()),
    activeHasListener: () => evalBridge((b) => b.activeHasListener()),
    activeMaxAlternatives: () => evalBridge((b) => b.activeMaxAlternatives()),
    activeStartCount: () => evalBridge((b) => b.activeStartCount()),
    totalStartCount: () => evalBridge((b) => b.totalStartCount()),
    say: (transcript, confidence = 0.95, opts) =>
      page.evaluate(
        ([text, conf, sayOpts]) => {
          const b = (window as unknown as { __quizSpeech: QuizSpeechBridge })
            .__quizSpeech;
          b.say(text, conf, sayOpts);
        },
        [transcript, confidence, opts] as const,
      ),
    sayFinalBatch: (transcripts) =>
      page.evaluate((texts) => {
        const b = (window as unknown as { __quizSpeech: QuizSpeechBridge })
          .__quizSpeech;
        b.sayFinalBatch(texts);
      }, transcripts),
    sayAlternatives: (alts, opts) =>
      page.evaluate(
        ([items, sayOpts]) => {
          const b = (window as unknown as { __quizSpeech: QuizSpeechBridge })
            .__quizSpeech;
          b.sayAlternatives(items, sayOpts);
        },
        [alts, opts] as const,
      ),
    sayInterim: (transcript, opts) =>
      page.evaluate(
        ([text, sayOpts]) => {
          const b = (window as unknown as { __quizSpeech: QuizSpeechBridge })
            .__quizSpeech;
          b.sayInterim(text, sayOpts);
        },
        [transcript, opts] as const,
      ),
    emitError: (error) =>
      page.evaluate((err) => {
        const b = (window as unknown as { __quizSpeech: QuizSpeechBridge })
          .__quizSpeech;
        b.emitError(err);
      }, error),
    triggerEnd: () =>
      page.evaluate(() => {
        const b = (window as unknown as { __quizSpeech: QuizSpeechBridge })
          .__quizSpeech;
        b.triggerEnd();
      }),
    emitErrorAndEnd: (error) =>
      page.evaluate((err) => {
        const b = (window as unknown as { __quizSpeech: QuizSpeechBridge })
          .__quizSpeech;
        b.emitErrorAndEnd(err);
      }, error),
    spoken: () => evalBridge((b) => b.spoken()),
  };

  return {
    apiState,
    questions,
    nextPayloads,
    answerRequests,
    answerResponses,
    ttsRequests,
    voiceLockUpdates,
    consoleErrors,
    pageErrors,
    setHoldAnswers: (hold) => {
      holdAnswers = hold;
    },
    setAnswerDelayMs: (ms) => {
      answerDelayMs = ms;
    },
    pendingAnswerCount: () => pendingAnswers.length,
    waitForPendingAnswer: (timeoutMs = 10_000) => {
      if (pendingAnswers.length > 0) {
        const first = pendingAnswers[0]!;
        return Promise.resolve({
          questionId: first.questionId,
          answer: first.answer,
        });
      }
      return new Promise<{ questionId: string; answer: string }>(
        (resolve, reject) => {
          const timer = setTimeout(() => {
            reject(
              new Error(`Timed out after ${timeoutMs}ms waiting for /answer`),
            );
          }, timeoutMs);
          pendingAnswerWaiters.push((info) => {
            clearTimeout(timer);
            resolve(info);
          });
        },
      );
    },
    releasePendingAnswer: () => {
      const current = pendingAnswers.shift();
      if (current) {
        current.gate.resolve();
      }
    },
    setHoldTts: (hold) => {
      holdTts = hold;
    },
    releasePendingTts: () => {
      const gates = pendingTtsGates;
      pendingTtsGates = [];
      for (const gate of gates) {
        gate.resolve();
      }
    },
    waitForListening: async (opts = {}) => {
      const minInstances = opts.minInstances ?? 1;
      const minTotalStarts = opts.minTotalStarts;
      const waitAfterTtsMs = opts.waitAfterTtsMs ?? 1_650;
      const timeoutMs = opts.timeoutMs ?? 15_000;
      await expect
        .poll(
          async () => {
            const state = await evalBridge((b) => ({
              count: b.count(),
              totalStarts: b.totalStartCount(),
              hasListener: b.activeHasListener(),
            }));
            if (state.count < minInstances) return false;
            if (
              minTotalStarts !== undefined &&
              state.totalStarts < minTotalStarts
            ) {
              return false;
            }
            return state.hasListener;
          },
          { timeout: timeoutMs },
        )
        .toBe(true);
      if (waitAfterTtsMs > 0) {
        await page.waitForTimeout(waitAfterTtsMs);
      }
    },
    speech,
  };
}

export async function getChoiceButtons(page: Page): Promise<Locator[]> {
  return [
    page.locator("button[data-choice-state]").nth(0),
    page.locator("button[data-choice-state]").nth(1),
    page.locator("button[data-choice-state]").nth(2),
  ];
}

export function choiceButtonByLabel(page: Page, label: string): Locator {
  return page.locator("button[data-choice-state]", { hasText: label });
}

export function choiceButtonByLetter(
  page: Page,
  letter: ChoiceLetter,
): Locator {
  return page.locator("button[data-choice-state]").filter({
    has: page.getByText(letter, { exact: true }),
  });
}

export interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface ChoiceStyleSnapshot {
  readonly choiceState: string | null;
  readonly backgroundColorRaw: string;
  readonly borderColorRaw: string;
  readonly textColorRaw: string;
  readonly bgRgb: RgbColor;
  readonly borderRgb: RgbColor;
  readonly textRgb: RgbColor;
  readonly contrastRatio: number;
}

export async function getChoiceComputedStyle(
  button: Locator,
): Promise<ChoiceStyleSnapshot> {
  return button.evaluate((el) => {
    const parseToRgb = (
      cssColor: string,
      fallback: { r: number; g: number; b: number },
    ) => {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext("2d");
      if (!ctx) return fallback;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, 1, 1);
      ctx.fillStyle = cssColor;
      ctx.fillRect(0, 0, 1, 1);
      const data = ctx.getImageData(0, 0, 1, 1).data;
      return { r: data[0] ?? 0, g: data[1] ?? 0, b: data[2] ?? 0 };
    };

    const relativeLuminance = (c: { r: number; g: number; b: number }) => {
      const chan = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * chan(c.r) + 0.7152 * chan(c.g) + 0.0722 * chan(c.b);
    };

    const style = window.getComputedStyle(el);
    const labelEl =
      el.querySelector<HTMLElement>('[lang="vi"]') ?? (el as HTMLElement);
    const labelStyle = window.getComputedStyle(labelEl);

    const bgRgb = parseToRgb(style.backgroundColor, { r: 255, g: 255, b: 255 });
    const borderRgb = parseToRgb(style.borderTopColor, {
      r: 206,
      g: 222,
      b: 216,
    });
    const textRgb = parseToRgb(labelStyle.color, { r: 35, g: 62, b: 64 });

    const l1 = relativeLuminance(bgRgb);
    const l2 = relativeLuminance(textRgb);
    const lighter = Math.max(l1, l2);
    const darker = Math.min(l1, l2);
    const contrastRatio = (lighter + 0.05) / (darker + 0.05);

    return {
      choiceState: el.getAttribute("data-choice-state"),
      backgroundColorRaw: style.backgroundColor,
      borderColorRaw: style.borderTopColor,
      textColorRaw: labelStyle.color,
      bgRgb,
      borderRgb,
      textRgb,
      contrastRatio,
    };
  });
}

export async function assertChoiceStateAndColor(
  button: Locator,
  expectedState: "default" | "checking" | "correct" | "wrong",
): Promise<ChoiceStyleSnapshot> {
  await expect(button).toHaveAttribute("data-choice-state", expectedState);
  const snapshot = await getChoiceComputedStyle(button);

  if (expectedState === "checking") {
    const isYellowSurface =
      snapshot.bgRgb.r >= 195 &&
      snapshot.bgRgb.g >= 150 &&
      snapshot.bgRgb.r > snapshot.bgRgb.b + 18;
    const isYellowBorder =
      snapshot.borderRgb.r >= 110 &&
      snapshot.borderRgb.g >= 80 &&
      snapshot.borderRgb.r > snapshot.borderRgb.b + 20;
    expect(
      isYellowSurface || isYellowBorder,
      `Expected yellow/amber highlight for checking state, got bg=${JSON.stringify(snapshot.bgRgb)} border=${JSON.stringify(snapshot.borderRgb)}`,
    ).toBe(true);
  } else if (expectedState === "correct") {
    const isGreenSurface =
      snapshot.bgRgb.g >= snapshot.bgRgb.r &&
      snapshot.bgRgb.g > snapshot.bgRgb.b + 8;
    const isGreenBorder =
      snapshot.borderRgb.g >= snapshot.borderRgb.r &&
      snapshot.borderRgb.g > snapshot.borderRgb.b + 8;
    expect(
      isGreenSurface || isGreenBorder,
      `Expected green highlight for correct state, got bg=${JSON.stringify(snapshot.bgRgb)} border=${JSON.stringify(snapshot.borderRgb)}`,
    ).toBe(true);
  } else if (expectedState === "wrong") {
    const isRedSurface =
      snapshot.bgRgb.r > snapshot.bgRgb.g + 8 &&
      snapshot.bgRgb.r > snapshot.bgRgb.b + 8;
    const isRedBorder =
      snapshot.borderRgb.r > snapshot.borderRgb.g + 12 &&
      snapshot.borderRgb.r > snapshot.borderRgb.b + 12;
    expect(
      isRedSurface || isRedBorder,
      `Expected red/danger highlight for wrong state, got bg=${JSON.stringify(snapshot.bgRgb)} border=${JSON.stringify(snapshot.borderRgb)}`,
    ).toBe(true);
  }

  return snapshot;
}

export async function assertReadableContrast(
  button: Locator,
  minRatio = 4.5,
): Promise<void> {
  const snapshot = await getChoiceComputedStyle(button);
  expect(
    snapshot.contrastRatio,
    `Expected contrast >= ${minRatio}, got ${snapshot.contrastRatio.toFixed(2)} (text=${snapshot.textColorRaw}, bg=${snapshot.backgroundColorRaw})`,
  ).toBeGreaterThanOrEqual(minRatio);
}

export async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const metrics = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth + 2);
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 2);
}

export async function assertInsideViewport(
  locator: Locator,
  page: Page,
  label = "element",
): Promise<void> {
  const vp = page.viewportSize();
  expect(vp, `${label}: viewport size must exist`).not.toBeNull();
  const box = await locator.boundingBox();
  expect(box, `${label}: bounding box must not be null`).not.toBeNull();
  expect(box!.width, `${label}: width must be > 0`).toBeGreaterThan(0);
  expect(box!.height, `${label}: height must be > 0`).toBeGreaterThan(0);
  expect(box!.x, `${label}: left edge clipped`).toBeGreaterThanOrEqual(-1);
  expect(
    box!.x + box!.width,
    `${label}: right edge exceeds viewport ${vp!.width}`,
  ).toBeLessThanOrEqual(vp!.width + 1);
  const clippedText = await locator.evaluate((el) => {
    return el.scrollWidth - el.clientWidth;
  });
  expect(
    clippedText,
    `${label}: internal scrollWidth overflow (${clippedText}px)`,
  ).toBeLessThanOrEqual(2);
}

export async function assertNoOverlap(
  locators: readonly Locator[],
  label = "siblings",
): Promise<void> {
  const boxes = await Promise.all(locators.map((loc) => loc.boundingBox()));
  for (let i = 0; i < boxes.length; i += 1) {
    expect(boxes[i], `${label}[${i}] bounding box missing`).not.toBeNull();
  }
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      const separated =
        a.x + a.width <= b.x + 1 ||
        b.x + b.width <= a.x + 1 ||
        a.y + a.height <= b.y + 1 ||
        b.y + b.height <= a.y + 1;
      expect(
        separated,
        `${label}: elements ${i} and ${j} overlap (${JSON.stringify(a)} vs ${JSON.stringify(b)})`,
      ).toBe(true);
    }
  }
}

export async function assertMinTouchTarget(
  locator: Locator,
  minHeight = 42,
  label = "control",
): Promise<void> {
  const box = await locator.boundingBox();
  expect(box, `${label}: bounding box missing`).not.toBeNull();
  expect(
    box!.height,
    `${label}: touch target height ${box!.height} < ${minHeight}`,
  ).toBeGreaterThanOrEqual(minHeight);
}

export async function assertToolbarRowAligned(
  controls: readonly Locator[],
  isDesktop: boolean,
): Promise<void> {
  const boxes = await Promise.all(controls.map((c) => c.boundingBox()));
  for (let i = 0; i < boxes.length; i += 1) {
    const b = boxes[i];
    expect(b, `Toolbar control ${i} missing bounding box`).not.toBeNull();
    expect(
      b!.height,
      `Toolbar control ${i} height ${b!.height} < 42`,
    ).toBeGreaterThanOrEqual(42);
    expect(
      b!.height,
      `Toolbar control ${i} awkwardly tall (${b!.height}px)`,
    ).toBeLessThanOrEqual(64);
  }
  await assertNoOverlap(controls, "audio-toolbar");

  const heights = boxes.map((b) => b!.height);
  const heightSpread = Math.max(...heights) - Math.min(...heights);
  expect(
    heightSpread,
    `Toolbar control height mismatch (${heights.join(", ")})`,
  ).toBeLessThanOrEqual(12);

  if (isDesktop) {
    const centerYs = boxes.map((b) => b!.y + b!.height / 2);
    const rowSpread = Math.max(...centerYs) - Math.min(...centerYs);
    expect(
      rowSpread,
      `Desktop toolbar controls not aligned on a single row (centers: ${centerYs.join(", ")})`,
    ).toBeLessThanOrEqual(10);
  } else {
    // On mobile (390px), either all 3 sit cleanly on 1 row or wrap evenly with no squished/orphan button.
    const widths = boxes.map((b) => b!.width);
    for (const w of widths) {
      expect(
        w,
        `Mobile toolbar button too narrow (${w}px)`,
      ).toBeGreaterThanOrEqual(72);
    }
  }
}

export async function saveEvidenceScreenshot(
  page: Page,
  testInfo: TestInfo,
  name: string,
): Promise<string> {
  await mkdir(SCREENSHOT_DIR, { recursive: true });
  const filePath = path.resolve(
    SCREENSHOT_DIR,
    `${name}-${testInfo.project.name}.png`,
  );
  await page.screenshot({ path: filePath, fullPage: false });
  return filePath;
}
