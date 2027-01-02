import {
  expect,
  test,
  type Locator,
  type Page,
  type Route,
} from "@playwright/test";
import type { DifficultWordDTO } from "../../types/reports";
import { ids, installApiFixture, PLAYWRIGHT_ORIGIN } from "./real-data-fixture";

type MutableDifficultWord = {
  -readonly [K in keyof DifficultWordDTO]: DifficultWordDTO[K];
};

function wavBuffer(): Buffer {
  const audio = Buffer.alloc(44 + 6400);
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
  audio.writeUInt32LE(6400, 40);
  return audio;
}

async function installDifficultWordsE2EFixture(
  page: Page,
  options?: {
    readonly micMode?: "synthetic" | "synthetic-burst" | "denied";
    readonly speechMode?: "none" | "scripted";
    readonly evaluateMode?: "always-correct" | "scripted";
    readonly failEvaluateOnce?: boolean;
  },
) {
  await installApiFixture(page);

  const fixtureState = {
    wordsStatus: 200,
    emptyWords: false,
    failEvaluateRemaining: options?.failEvaluateOnce ? 1 : 0,
    ttsRequests: [] as string[],
    evaluateRequests: [] as Array<{
      request_id: string;
      normalized_word: string;
      browser_transcript: string;
      context_phrase: string;
      assisted: boolean;
    }>,
  };
  const micMode = options?.micMode ?? "synthetic";
  const speechMode = options?.speechMode ?? "none";
  const evaluateMode = options?.evaluateMode ?? "always-correct";

  const now = "2026-11-18T02:00:00Z";
  const childBId = "22222222-2222-4222-8222-333333333333";
  const children = [
    {
      id: ids.child,
      parent_id: ids.parent,
      alias: "Bé An",
      grade: 2,
      settings: {},
      created_at: now,
    },
    {
      id: childBId,
      parent_id: ids.parent,
      alias: "Bé Bình",
      grade: 1,
      settings: {},
      created_at: now,
    },
  ];

  const bookAId = ids.book;
  const bookBId = "33333333-3333-4333-8333-333333333399";
  const wordListA: MutableDifficultWord[] = [
    {
      normalized_word: "có",
      display_text: "có",
      difficulty_score: 4,
      omission_count: 1,
      repetition_count: 0,
      long_pause_count: 0,
      read_example_count: 0,
      session_count: 1,
      last_seen_at: now,
      evidence_word_ids: [ids.revision],
      mispronunciation_count: 0,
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
          book_id: bookAId,
          book_title: "Chào ngày mới",
          book_author: "Minh Anh",
          min_grade: 1,
          max_grade: 1,
          session_id: ids.session,
          page_id: ids.page,
          page_revision_id: ids.revision,
          page_number: 2,
          context_phrase: "Bé có một bông hoa.",
          last_seen_at: now,
        },
      ],
    },
    {
      normalized_word: "ngập ngừng",
      display_text: "ngập ngừng",
      difficulty_score: 3,
      omission_count: 1,
      repetition_count: 0,
      long_pause_count: 1,
      read_example_count: 0,
      session_count: 2,
      last_seen_at: now,
      evidence_word_ids: [ids.revision],
      mispronunciation_count: 0,
      encounter_count: 2,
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
          book_id: bookAId,
          book_title: "Chào ngày mới",
          book_author: "Minh Anh",
          min_grade: 1,
          max_grade: 1,
          session_id: ids.session,
          page_id: ids.page,
          page_revision_id: ids.revision,
          page_number: 3,
          last_seen_at: now,
        },
      ],
    },
  ];

  const wordListB: MutableDifficultWord[] = [
    {
      normalized_word: "chuyến đi",
      display_text: "chuyến đi",
      difficulty_score: 2,
      omission_count: 0,
      repetition_count: 0,
      long_pause_count: 1,
      read_example_count: 0,
      session_count: 1,
      last_seen_at: now,
      evidence_word_ids: [ids.revision],
      mispronunciation_count: 1,
      encounter_count: 2,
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
          book_id: bookBId,
          book_title: "Chuyến đi mùa thu",
          book_author: "Lan Chi",
          min_grade: 1,
          max_grade: 1,
          session_id: ids.session,
          page_number: 1,
          last_seen_at: now,
        },
      ],
    },
  ];

  const attemptsA: Record<string, unknown>[] = [];
  const corsHeaders = {
    "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
    "access-control-allow-headers": "authorization,content-type,accept",
    "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
  };
  const jsonRespond = (route: Route, data: unknown, status = 200) =>
    route.fulfill({
      status,
      headers: corsHeaders,
      contentType: "application/json",
      body: JSON.stringify(data),
    });

  await page.route("http://127.0.0.1:8000/**", async (route) => {
    if (route.request().method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: corsHeaders });
    }
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    const method = route.request().method();

    if (pathname === "/profiles/children") {
      return jsonRespond(route, children);
    }
    if (pathname === `/profiles/children/${ids.child}`) {
      return jsonRespond(route, children[0]);
    }
    if (pathname === `/profiles/children/${childBId}`) {
      return jsonRespond(route, children[1]);
    }
    if (pathname === "/voice/text-to-speech" && method === "POST") {
      try {
        const body = route.request().postDataJSON() as { text?: string } | null;
        if (body?.text) fixtureState.ttsRequests.push(body.text);
      } catch {
        // ignore non-JSON body
      }
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: "audio/wav",
        body: wavBuffer(),
      });
    }
    if (pathname === `/system/difficult-words/${ids.child}`) {
      if (fixtureState.wordsStatus !== 200) {
        return jsonRespond(
          route,
          { detail: "Backend unavailable" },
          fixtureState.wordsStatus,
        );
      }
      return jsonRespond(route, fixtureState.emptyWords ? [] : wordListA);
    }
    if (pathname === `/system/difficult-words/${childBId}`) {
      return jsonRespond(route, wordListB);
    }
    if (pathname === `/system/difficult-words/${ids.child}/practice/history`) {
      const norm = url.searchParams.get("normalized_word");
      const filtered = norm
        ? attemptsA.filter((item) => item.normalized_word === norm)
        : attemptsA;
      return jsonRespond(route, { storage_ready: true, items: filtered });
    }
    if (
      pathname === `/system/difficult-words/${ids.child}/practice/evaluate` &&
      method === "POST"
    ) {
      const formData = route.request().postData() ?? "";
      const extractField = (name: string) =>
        formData
          .match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r\\n]+)`))?.[1]
          ?.trim() ?? "";
      const norm = extractField("normalized_word") || "có";
      const requestId = extractField("request_id");
      const browserTranscript = extractField("browser_transcript");
      const contextPhrase = extractField("context_phrase");
      const assisted = extractField("assisted") === "true";
      fixtureState.evaluateRequests.push({
        request_id: requestId,
        normalized_word: norm,
        browser_transcript: browserTranscript,
        context_phrase: contextPhrase,
        assisted,
      });

      if (fixtureState.failEvaluateRemaining > 0) {
        fixtureState.failEvaluateRemaining -= 1;
        return jsonRespond(route, { detail: "Offline outage" }, 503);
      }

      const wordEntry = wordListA.find((w) => w.normalized_word === norm);
      const count = (wordEntry?.practice_attempts_count ?? 0) + 1;
      const isCorrect =
        evaluateMode === "always-correct"
          ? true
          : browserTranscript
              .toLocaleLowerCase("vi")
              .includes(norm.toLocaleLowerCase("vi"));
      const assessmentStatus = isCorrect ? "CORRECT" : "INCORRECT";
      const assistedMatch = assisted && isCorrect;
      if (wordEntry) {
        wordEntry.practice_attempts_count = count;
        if (assistedMatch) {
          wordEntry.practice_assisted_count =
            (wordEntry.practice_assisted_count ?? 0) + 1;
          if (wordEntry.practice_status === "NOT_PRACTICED")
            wordEntry.practice_status = "IN_PROGRESS";
        } else if (isCorrect) {
          wordEntry.practice_correct_count =
            (wordEntry.practice_correct_count ?? 0) + 1;
          wordEntry.consecutive_correct_count = 1;
          wordEntry.practice_status = "COMPLETED";
        } else {
          wordEntry.practice_incorrect_count =
            (wordEntry.practice_incorrect_count ?? 0) + 1;
          wordEntry.practice_status = "NEEDS_MORE_PRACTICE";
        }
        wordEntry.last_practiced_at = now;
        wordEntry.last_practice_status = assessmentStatus;
      }
      const attemptId = `77777777-7777-4777-8777-${String(attemptsA.length + 1).padStart(12, "0")}`;
      const attempt = {
        attempt_id: attemptId,
        child_id: ids.child,
        normalized_word: norm,
        display_text: wordEntry?.display_text ?? norm,
        attempt_number: count,
        state: "COMPLETED",
        assessment_status: assessmentStatus,
        recognition_source: "SERVER_STT",
        spoken_transcript: isCorrect
          ? (wordEntry?.display_text ?? norm)
          : browserTranscript || "cò",
        confidence: null,
        audio_duration_ms: 820,
        assessment_version: assistedMatch ? 3 : 1,
        evidence_word_ids: [ids.revision],
        persistence_backend: "READING_EVENT",
        resolved_in_session: isCorrect && !assistedMatch,
        started_at: now,
        completed_at: now,
        feedback_message: isCorrect
          ? "Chính xác rồi! Con giỏi lắm!"
          : "Con nghe lại rồi đọc theo nhé!",
        word_progress: {
          normalized_word: norm,
          practice_status: wordEntry?.practice_status ?? "NEEDS_MORE_PRACTICE",
          practice_attempts_count: count,
          practice_correct_count: wordEntry?.practice_correct_count ?? 0,
          practice_assisted_count: wordEntry?.practice_assisted_count ?? 0,
          practice_incorrect_count: wordEntry?.practice_incorrect_count ?? 0,
          practice_uncertain_count: 0,
          consecutive_correct_count: wordEntry?.consecutive_correct_count ?? 0,
          required_consecutive_correct: 1,
          last_practiced_at: now,
          last_practice_status: assessmentStatus,
        },
        next_recommended_word:
          wordListA.find(
            (w) =>
              w.normalized_word !== norm && w.practice_status !== "COMPLETED",
          )?.normalized_word ?? null,
        evidence_count_unchanged: true,
      };
      attemptsA.unshift(attempt);
      return jsonRespond(route, attempt);
    }
    if (
      pathname === `/system/difficult-words/${ids.child}/practice/start` &&
      method === "POST"
    ) {
      const body = route.request().postDataJSON() as {
        normalized_word: string;
        display_text?: string;
        evidence_word_ids?: string[];
      };
      const attemptId = `77777777-7777-4777-8777-${String(attemptsA.length + 1).padStart(12, "0")}`;
      const attemptNum =
        attemptsA.filter((a) => a.normalized_word === body.normalized_word)
          .length + 1;
      const attempt = {
        attempt_id: attemptId,
        child_id: ids.child,
        normalized_word: body.normalized_word,
        display_text: body.display_text ?? body.normalized_word,
        attempt_number: attemptNum,
        state: "STARTED",
        assessment_status: null,
        recognition_source: null,
        spoken_transcript: null,
        confidence: null,
        audio_duration_ms: null,
        assessment_version: 1,
        evidence_word_ids: body.evidence_word_ids ?? [ids.revision],
        started_at: now,
        completed_at: null,
        feedback_message: null,
        word_progress: {
          normalized_word: body.normalized_word,
          practice_status: "IN_PROGRESS",
          practice_attempts_count: attemptNum - 1,
          practice_correct_count: attemptNum - 1,
          practice_incorrect_count: 0,
          practice_uncertain_count: 0,
          consecutive_correct_count: attemptNum - 1,
          required_consecutive_correct: 2,
          last_practiced_at: null,
          last_practice_status: null,
        },
        next_recommended_word: "ngập ngừng",
        evidence_count_unchanged: true,
      };
      attemptsA.unshift(attempt);
      return jsonRespond(route, attempt);
    }
    if (
      pathname.startsWith(`/system/difficult-words/${ids.child}/practice/`) &&
      pathname.endsWith("/evaluate-audio") &&
      method === "POST"
    ) {
      const attemptId = pathname.split("/")[5];
      const target = attemptsA.find((a) => a.attempt_id === attemptId);
      const norm = String(target?.normalized_word ?? "khu vườn");
      const wordEntry = wordListA.find((w) => w.normalized_word === norm);
      const count = (wordEntry?.practice_attempts_count ?? 0) + 1;
      const consecutive = (wordEntry?.consecutive_correct_count ?? 0) + 1;
      const completed = consecutive >= 2;
      if (wordEntry) {
        wordEntry.practice_attempts_count = count;
        wordEntry.practice_correct_count = count;
        wordEntry.consecutive_correct_count = consecutive;
        wordEntry.practice_status = completed ? "COMPLETED" : "IN_PROGRESS";
        wordEntry.last_practiced_at = now;
        wordEntry.last_practice_status = "CORRECT";
      }
      if (target) {
        target.state = "COMPLETED";
        target.assessment_status = "CORRECT";
        target.recognition_source = "SERVER_STT";
        target.spoken_transcript = norm;
        target.audio_duration_ms = 900;
        target.completed_at = now;
        target.feedback_message = completed
          ? "Tuyệt vời! Con đã đọc đúng từ này 2 lần liên tiếp và hoàn thành bài luyện rồi!"
          : "Giỏi lắm! Con đọc đúng từ này rồi! Con hãy đọc đúng thêm 1 lần nữa để hoàn thành nhé!";
        target.word_progress = {
          normalized_word: norm,
          practice_status: completed ? "COMPLETED" : "IN_PROGRESS",
          practice_attempts_count: count,
          practice_correct_count: count,
          practice_incorrect_count: 0,
          practice_uncertain_count: 0,
          consecutive_correct_count: consecutive,
          required_consecutive_correct: 2,
          last_practiced_at: now,
          last_practice_status: "CORRECT",
        };
      }
      return jsonRespond(route, target);
    }
    return route.fallback();
  });

  // Synthetic Web Audio / MediaRecorder or permission-denied fixture (never touches real hardware)
  await page.addInitScript(
    ({
      mode,
      recMode,
      parentId,
    }: {
      mode: "synthetic" | "synthetic-burst" | "denied";
      recMode: "none" | "scripted";
      parentId: string;
    }) => {
      // This fixture exercises the mocked server scorer with synthetic audio.
      localStorage.setItem(
        "viread.voice-policy.v2",
        JSON.stringify({
          providerMode: "local_with_google_fallback",
          allowGoogleSttFallback: true,
          speechGrantParent: parentId,
          speechGrant: "fixture-grant",
        }),
      );
      const bursts = new WeakMap<MediaStream, () => void>();
      if (mode === "synthetic-burst") {
        const NativeRecorder = window.MediaRecorder;
        window.MediaRecorder = class extends NativeRecorder {
          start(timeslice?: number) {
            super.start(timeslice);
            bursts.get(this.stream)?.();
          }
        };
      }
      if (recMode === "scripted") {
        const instances: Array<{
          onresult: ((e: unknown) => void) | null;
          onend: (() => void) | null;
          onerror: ((e: unknown) => void) | null;
          say: (t: string, conf?: number) => void;
        }> = [];
        class ScriptedSpeechRecognition {
          continuous = true;
          interimResults = true;
          lang = "vi-VN";
          maxAlternatives = 1;
          onresult: ((e: unknown) => void) | null = null;
          onend: (() => void) | null = null;
          onerror: ((e: unknown) => void) | null = null;
          results: Array<{
            isFinal: boolean;
            length: number;
            0: { transcript: string; confidence: number };
          }> = [];
          constructor() {
            instances.push(this);
          }
          start() {}
          abort() {
            this.onend?.();
          }
          stop() {
            this.onend?.();
          }
          say(transcript: string, confidence = 0.95) {
            this.results.push({
              isFinal: true,
              length: 1,
              0: { transcript, confidence },
            });
            this.onresult?.({
              resultIndex: this.results.length - 1,
              results: [...this.results],
            });
          }
        }
        Object.defineProperty(window, "SpeechRecognition", {
          configurable: true,
          value: ScriptedSpeechRecognition,
        });
        Object.defineProperty(window, "webkitSpeechRecognition", {
          configurable: true,
          value: ScriptedSpeechRecognition,
        });
        Object.assign(window, {
          __dwSpeech: {
            count: () => instances.length,
            say: (transcript: string, confidence = 0.95) => {
              const active = instances[instances.length - 1];
              if (!active) throw new Error("No active DW SpeechRecognition");
              active.say(transcript, confidence);
            },
          },
        });
      } else {
        Object.defineProperty(window, "SpeechRecognition", {
          configurable: true,
          value: undefined,
        });
        Object.defineProperty(window, "webkitSpeechRecognition", {
          configurable: true,
          value: undefined,
        });
      }
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        configurable: true,
        value: async () => {
          if (mode === "denied") {
            throw new DOMException("Permission denied", "NotAllowedError");
          }
          const context = new AudioContext();
          await context.resume();
          const oscillator = context.createOscillator();
          const gain = context.createGain();
          const destination = context.createMediaStreamDestination();
          oscillator.frequency.value = 260;
          gain.gain.value = mode === "synthetic-burst" ? 0 : 0.008;
          // Vary the level like syllables until the manual stop. A constant
          // tone is background hum, and trailing silence would stop the VAD.
          let modulation: OscillatorNode | undefined;
          if (mode === "synthetic") {
            modulation = context.createOscillator();
            modulation.frequency.value = 4;
            const depth = context.createGain();
            depth.gain.value = 0.0035;
            modulation.connect(depth).connect(gain.gain);
            modulation.start();
          }
          oscillator.connect(gain);
          gain.connect(destination);
          oscillator.start();
          const stream = destination.stream;
          if (mode === "synthetic-burst") {
            // Preparing the mic can happen before TTS. Aim the synthetic
            // utterance at each actual recording, including reused streams.
            bursts.set(stream, () => {
              const start = context.currentTime;
              gain.gain.cancelScheduledValues(start);
              gain.gain.setValueAtTime(0, start);
              gain.gain.setValueAtTime(0.08, start + 0.12);
              gain.gain.setValueAtTime(0.04, start + 0.26);
              gain.gain.setValueAtTime(0.08, start + 0.4);
              gain.gain.setValueAtTime(0, start + 0.54);
            });
          }
          for (const track of stream.getTracks()) {
            const origStop = track.stop.bind(track);
            track.stop = () => {
              try {
                modulation?.stop();
                oscillator.stop();
                void context.close();
              } catch {
                // Ignore cleanup errors
              }
              origStop();
            };
          }
          return stream;
        },
      });
    },
    { mode: micMode, recMode: speechMode, parentId: ids.parent },
  );

  return { childBId, fixtureState, wordListA, jsonRespond };
}

test("Difficult word hints keep the selected word separate from a seven-word excerpt", async ({
  page,
}, testInfo) => {
  const { wordListA, jsonRespond, fixtureState } =
    await installDifficultWordsE2EFixture(page);
  const context = "...may bị gió làm rách quai nên...";
  const first = wordListA[0]!;
  first.display_text = "làm";
  first.normalized_word = "làm";
  first.sources = [
    {
      ...first.sources![0]!,
      visibility_scope: "CATALOG",
      context_phrase: context,
    },
  ];
  const lookups: unknown[] = [];
  const saves: unknown[] = [];
  const explanation = {
    word: "làm",
    normalized_word: "làm",
    grade_band: "GRADE_1_2",
    part_of_speech_vi: "động từ",
    definition_vi:
      "Làm có thể là thực hiện một việc hoặc khiến một điều xảy ra.",
    example_sentence_vi: "Gió làm chiếc chong chóng quay.",
    spoken_tts_text:
      "Từ làm. Khiến một điều xảy ra. Ví dụ: Gió làm chiếc chong chóng quay.",
    source_provider: "FALLBACK",
    fallback_used: true,
  };
  await page.route(`**/vocabulary/children/${ids.child}/*`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON();
    if (route.request().url().endsWith("/explain")) {
      lookups.push(body);
      if (body.word !== "làm")
        return jsonRespond(route, { detail: "INVALID_GLOSSARY_WORD" }, 422);
      // A legacy response without a safety decision must stay hidden.
      return jsonRespond(
        route,
        lookups.length === 1
          ? explanation
          : { ...explanation, safety_checked: true },
      );
    }
    saves.push(body);
    return jsonRespond(
      route,
      {
        ...explanation,
        id: "50000000-0000-4000-8000-000000000001",
        child_profile_id: ids.child,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
      201,
    );
  });
  await page.goto(
    `/reports/difficult-words?childId=${ids.child}&word=${encodeURIComponent("làm")}`,
  );
  const card = page.getByTestId("phonics-lesson-card");
  await expect(card.getByTestId("phonics-focus-syllable")).toHaveText("làm");
  await expect(card.locator('[data-step-kind="tone_blend"]')).toContainText(
    "huyền → làm",
  );
  await expect(card.locator('[data-step-kind="context_phrase"]')).toContainText(
    "làm rách quai",
  );
  const steps = card.locator("[data-step-kind] > span:last-child");
  await expect(steps).toHaveCount(5);
  await expect(steps.nth(1)).toHaveText("lờ + am → lam");
  await page.evaluate(() => document.fonts.ready);
  expect(
    await steps.evaluateAll((labels) =>
      labels
        .filter((label) => label.scrollWidth > label.clientWidth + 1)
        .map((label) => label.textContent),
    ),
  ).toEqual([]);
  await card.screenshot({
    path: testInfo.outputPath("spelling.png"),
    animations: "disabled",
  });
  await card.getByRole("button", { name: /Nghe đánh vần/i }).click();
  await expect(page.getByText(/đánh vần từng bước tiếng “làm”/i)).toBeVisible();
  await card.getByTestId("phonics-tab-meaning").click();
  await expect(card.getByText("Nghĩa của từ “làm”")).toBeVisible();
  const retry = card.getByTestId("glossary-retry-btn");
  await expect(retry).toBeVisible();
  await expect(card.getByTestId("glossary-definition-text")).toHaveCount(0);
  await expect(card.getByTestId("glossary-example-text")).toHaveCount(0);
  await expect(card.getByTestId("glossary-save-notebook-btn")).toHaveCount(0);
  expect(saves).toHaveLength(0);
  await retry.click();
  await expect(card.getByTestId("glossary-definition-text")).toHaveText(
    explanation.definition_vi,
  );
  await expect(card.getByTestId("glossary-example-text")).toContainText(
    explanation.example_sentence_vi,
  );
  const lookup = { word: "làm", context_sentence: context, grade_override: 2 };
  expect(lookups).toEqual([lookup, lookup]);
  expect(
    await card.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  await card.screenshot({
    path: testInfo.outputPath("meaning.png"),
    animations: "disabled",
  });
  await card.getByTestId("glossary-save-notebook-btn").click();
  await expect(card.getByTestId("glossary-save-notebook-btn")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(saves).toEqual([
    expect.objectContaining({
      word: "làm",
      source_book_id: ids.book,
      source_page_id: ids.page,
    }),
  ]);
  await card.getByTestId("phonics-tab-spelling").click();
  await expect(
    card.getByRole("button", { name: /Nghe đánh vần/i }),
  ).toBeEnabled();
  expect(fixtureState.evaluateRequests).toHaveLength(0);
});

test("Difficult words let children look up a private-book word without a spelling model", async ({
  page,
}) => {
  const { wordListA, jsonRespond, fixtureState } =
    await installDifficultWordsE2EFixture(page);
  const first = wordListA[0]!;
  first.display_text = "robot";
  first.normalized_word = "robot";
  first.sources = [
    {
      ...first.sources![0]!,
      visibility_scope: "PARENT_PRIVATE",
      context_phrase: "Bé thấy robot biết đi.",
    },
  ];
  const lookups: unknown[] = [];
  const analyses: unknown[] = [];
  await page.route("**/voice/phonics/analyze", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    analyses.push(route.request().postDataJSON());
    return jsonRespond(route, { supported: false, source: "none" });
  });
  await page.route(
    `**/vocabulary/children/${ids.child}/explain`,
    async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      lookups.push(route.request().postDataJSON());
      return jsonRespond(route, {
        word: "robot",
        normalized_word: "robot",
        grade_band: "GRADE_1_2",
        definition_vi: "Máy có thể tự làm một số việc.",
        example_sentence_vi: "Robot giúp bé nhặt bóng.",
        spoken_tts_text: "Robot. Máy có thể tự làm một số việc.",
        source_provider: "FALLBACK",
        safety_checked: lookups.length > 1,
      });
    },
  );
  await page.goto(`/reports/difficult-words?childId=${ids.child}&word=robot`);
  const card = page.getByTestId("phonics-lesson-card");
  const notice = card.getByTestId("phonics-lesson-unsupported");
  await expect(notice).toContainText("Chưa có mẫu đánh vần");
  await expect(notice.getByRole("button", { name: /Nghe từ/i })).toBeEnabled();
  await expect(
    card.getByRole("button", { name: /Nghe đánh vần/i }),
  ).toHaveCount(0);
  await card.getByTestId("phonics-tab-meaning").press("Enter");
  const retry = card.getByTestId("glossary-retry-btn");
  await expect(retry).toBeVisible();
  await expect(card.getByTestId("glossary-definition-text")).toHaveCount(0);
  await expect(card.getByTestId("glossary-example-text")).toHaveCount(0);
  await expect(card.getByTestId("glossary-save-notebook-btn")).toHaveCount(0);
  await retry.click();
  await expect(card.getByTestId("glossary-definition-text")).toHaveText(
    "Máy có thể tự làm một số việc.",
  );
  await expect(card.getByTestId("glossary-example-text")).toContainText(
    "Robot giúp bé nhặt bóng.",
  );
  const lookup = { word: "robot", private_source: true, grade_override: 2 };
  expect(lookups).toEqual([lookup, lookup]);
  // Thiết bị chỉ phát tại chỗ có thể bỏ qua bước hỏi AI.
  for (const analysis of analyses) {
    expect(analysis).toMatchObject({ text: "robot" });
    expect(analysis).not.toHaveProperty("context_phrase");
  }
  await card.getByTestId("phonics-tab-spelling").press("Space");
  await expect(notice).toBeVisible();
  expect(fixtureState.evaluateRequests).toHaveLength(0);
});

async function playPracticeSample(page: Page, button: Locator) {
  // The fixture uses silent PCM. Verify the transport entering playback,
  // not sound quality. The player may detach the source before "ended".
  await page.evaluate(() => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      HTMLMediaElement.prototype.play = play;
      this.addEventListener(
        "playing",
        () => Reflect.set(window, "samplePlayed", true),
        { once: true },
      );
      return play.call(this);
    };
  });
  await button.click();
  await expect
    .poll(() => page.evaluate(() => Reflect.get(window, "samplePlayed")))
    .toBe(true);
}

test("Difficult words end-to-end flow: select child, practice, evaluate, persist across reload, and check 4 responsive widths", async ({
  page,
}, testInfo) => {
  const { childBId, fixtureState, wordListA } =
    await installDifficultWordsE2EFixture(page);
  await page.addInitScript(() => {
    const originalPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (this.src.startsWith("blob:"))
        Reflect.set(window, "practiceReplay", this);
      return originalPlay.call(this);
    };
  });

  await page.goto(`/reports/difficult-words?childId=${ids.child}`);
  await expect(
    page.getByRole("heading", { name: "Từ cần luyện của Bé An" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Chào ngày mới", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: /Luyện từ có/ })).toBeVisible();

  // Check responsive widths for list screen (390, 768, 1024, 1440)
  for (const width of [1440, 1024, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);
  }
  await page.setViewportSize({
    width: testInfo.project.name === "mobile" ? 390 : 1440,
    height: 900,
  });
  await page.screenshot({
    fullPage: true,
    path: testInfo.outputPath(
      `difficult-words-list-${testInfo.project.name}.png`,
    ),
  });

  // Switch child profile -> isolates Bé Bình data
  await page.getByLabel("Chọn hồ sơ bé để xem dữ liệu").selectOption(childBId);
  await expect(
    page.getByRole("heading", { name: "Từ cần luyện của Bé Bình" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Chuyến đi mùa thu", exact: true }),
  ).toBeVisible();

  // Switch back to Bé An
  await page.getByLabel("Chọn hồ sơ bé để xem dữ liệu").selectOption(ids.child);
  await expect(
    page.getByRole("heading", { name: "Chào ngày mới", exact: true }),
  ).toBeVisible();

  // Click target word chip 'có' -> opens focused practice stage
  await page.getByRole("button", { name: /Luyện từ có/ }).click();
  await expect(
    page.getByRole("heading", { name: "có", exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/Bé có một bông hoa\./)).toBeVisible();

  // Hear a sample first, then verify a separate independent attempt after reload.
  await page.getByRole("button", { name: "Tạm dừng", exact: true }).click();
  await playPracticeSample(
    page,
    page.getByRole("button", { name: "Nghe phát âm mẫu" }),
  );
  await expect(
    page.getByRole("button", { name: "Nghe đánh vần" }),
  ).toBeEnabled();

  // Check responsive widths inside practice panel
  for (const width of [1440, 1024, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);
  }
  await page.setViewportSize({
    width: testInfo.project.name === "mobile" ? 390 : 1440,
    height: 900,
  });

  // Resume, read once, and save a successful evaluation.
  await page.getByRole("button", { name: "Tiếp tục luyện" }).click();
  await expect(page.getByRole("button", { name: "Dừng ghi âm" })).toBeVisible();
  await page.waitForTimeout(450);
  await page.getByRole("button", { name: "Dừng ghi âm" }).click();

  await expect(page.getByText(/Chính xác rồi! Con giỏi lắm!/)).toBeVisible();
  await expect(page.getByTestId("word-mastery-outcome")).toHaveAttribute(
    "data-mastery-outcome",
    "CORRECT_AFTER_HINT",
  );
  await expect(page.getByText("Hoàn thành từ này")).toHaveCount(0);
  await page.getByRole("button", { name: "Nghe lại giọng bé" }).click();
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const replay = Reflect.get(window, "practiceReplay") as
          HTMLAudioElement | undefined;
        if (!replay || replay.currentTime === 0) return null;
        const response = await fetch(replay.src);
        return response.headers.get("content-type");
      }),
    )
    .toBe("audio/wav");
  await page.screenshot({
    fullPage: true,
    path: testInfo.outputPath(
      `difficult-words-practice-${testInfo.project.name}.png`,
    ),
  });

  // Listening to the example made the first correct reading assisted.
  expect(fixtureState.evaluateRequests).toHaveLength(1);
  expect(fixtureState.evaluateRequests[0]).toMatchObject({
    normalized_word: "có",
    assisted: true,
  });
  expect(wordListA[0]).toMatchObject({
    practice_assisted_count: 1,
    practice_correct_count: 0,
    practice_status: "IN_PROGRESS",
  });
  await page.getByRole("button", { name: "Quay về danh sách" }).click();
  await expect(page.getByText(/Đã luyện đúng 0\/2 từ/)).toBeVisible();
  await page.reload();
  const repeat = page.getByRole("button", { name: "Luyện từ có (Đang luyện)" });
  await expect(repeat).toBeVisible();
  await expect(page.getByText(/Đã luyện đúng 0\/2 từ/)).toBeVisible();

  // Only a new independent reading may increase the completed tally.
  await repeat.click();
  const stop = page.getByRole("button", { name: "Dừng ghi âm" });
  await expect(stop).toBeVisible();
  await page.waitForTimeout(450);
  await stop.click();
  await expect(page.getByTestId("word-mastery-outcome")).toHaveAttribute(
    "data-mastery-outcome",
    "FIRST_PASS_CORRECT",
  );
  await expect(page.getByText("Hoàn thành từ này")).toBeVisible();
  expect(fixtureState.evaluateRequests).toHaveLength(2);
  expect(fixtureState.evaluateRequests[1]).toMatchObject({
    normalized_word: "có",
    assisted: false,
  });
  expect(wordListA[0]).toMatchObject({
    practice_assisted_count: 1,
    practice_correct_count: 1,
    practice_status: "COMPLETED",
  });
  await page.getByRole("button", { name: "Quay về danh sách" }).click();
  await expect(page.getByText(/Đã luyện đúng 1\/2 từ/)).toBeVisible();

  await page.reload();
  await expect(page.getByText(/Đã luyện đúng 1\/2 từ/)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Luyện từ có (Đã đọc đúng)" }),
  ).toBeVisible();
});

for (const hint of ["the sample", "the word in a glossary example"] as const) {
  test(`Difficult words: hearing ${hint} before resuming records assisted practice across reload`, async ({
    page,
  }) => {
    const { fixtureState, jsonRespond } =
      await installDifficultWordsE2EFixture(page);
    const glossary = hint !== "the sample";
    if (glossary) {
      await page.route(`**/vocabulary/children/${ids.child}/explain`, (route) =>
        jsonRespond(route, {
          word: "có",
          normalized_word: "có",
          grade_band: "GRADE_1_2",
          definition_vi: "Nói về điều mình đang giữ.",
          example_sentence_vi: "Bé có một bông hoa.",
          spoken_tts_text: "Bé có một bông hoa.",
          source_provider: "FALLBACK",
          safety_checked: true,
          fallback_used: true,
        }),
      );
    }
    await page.goto(`/reports/difficult-words?childId=${ids.child}`);
    await page.getByRole("button", { name: /Luyện từ có/ }).click();
    await page.getByRole("button", { name: "Tạm dừng", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Tiếp tục luyện" }),
    ).toBeVisible();
    if (glossary) {
      await page.getByTestId("phonics-tab-meaning").click();
      await expect(page.getByTestId("glossary-example-text")).toContainText(
        "Bé có một bông hoa.",
      );
      await playPracticeSample(
        page,
        page.getByTestId("glossary-listen-tts-btn"),
      );
    } else {
      await playPracticeSample(
        page,
        page.getByRole("button", { name: "Nghe phát âm mẫu" }),
      );
    }
    if (glossary) await page.getByTestId("phonics-tab-spelling").click();
    await expect(
      page.getByRole("button", { name: "Nghe đánh vần" }),
    ).toBeEnabled();
    await expect(page.getByRole("button", { name: "Dừng ghi âm" })).toHaveCount(
      0,
    );
    expect(fixtureState.evaluateRequests).toHaveLength(0);
    await page
      .getByRole("button", {
        name: glossary ? "Bắt đầu luyện" : "Tiếp tục luyện",
        exact: true,
      })
      .click();
    const stop = page.getByRole("button", { name: "Dừng ghi âm" });
    await expect(stop).toBeVisible();
    await page.waitForTimeout(450);
    await stop.click();
    await expect(page.getByTestId("word-mastery-outcome")).toHaveAttribute(
      "data-mastery-outcome",
      "CORRECT_AFTER_HINT",
    );
    expect(fixtureState.evaluateRequests).toHaveLength(1);
    expect(fixtureState.evaluateRequests[0]).toMatchObject({
      normalized_word: "có",
      assisted: true,
    });
    await page.getByRole("button", { name: "Quay về danh sách" }).click();
    await expect(
      page.getByRole("button", { name: "Luyện từ có (Đang luyện)" }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Luyện từ có (Đang luyện)" }),
    ).toBeVisible();
    await expect(page.getByText(/Đã luyện đúng 0\/2 từ/)).toBeVisible();
    expect(fixtureState.evaluateRequests).toHaveLength(1);
  });
}

test("Difficult words resilient states: 503 retry, empty state, and microphone permission denied", async ({
  page,
}) => {
  const { fixtureState } = await installDifficultWordsE2EFixture(page, {
    micMode: "denied",
  });

  // 1) Backend 503 -> Retry -> Empty state (never manufactures mock rows)
  fixtureState.wordsStatus = 503;
  fixtureState.emptyWords = true;
  await page.goto(`/reports/difficult-words?childId=${ids.child}`);
  await expect(
    page.getByRole("heading", { name: "Dữ liệu đang chờ bổ sung" }),
  ).toBeVisible();

  fixtureState.wordsStatus = 200;
  await page.getByRole("button", { name: "Thử lại" }).click();
  await expect(
    page.getByRole("heading", { name: "Chưa có từ cần luyện" }),
  ).toBeVisible();

  // 2) Restore real word list -> open practice -> trigger mic denied -> show friendly Vietnamese error
  fixtureState.emptyWords = false;
  await page.getByLabel("Chọn khoảng thời gian").selectOption("180");
  await expect(
    page.getByRole("heading", { name: "Chào ngày mới", exact: true }),
  ).toBeVisible();

  await page.getByRole("button", { name: /Luyện từ có/ }).click();
  await expect(page.getByText(/chưa được cấp quyền Micro/i)).toBeVisible();
});

test("Hands-free short-word sensitivity & zero-extra-tap auto-advance loop in real Chromium VAD", async ({
  page,
}) => {
  await installDifficultWordsE2EFixture(page, { micMode: "synthetic-burst" });
  const evaluateRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/practice/evaluate") && req.method() === "POST") {
      evaluateRequests.push(req.url());
    }
  });

  await page.goto(`/reports/difficult-words?childId=${ids.child}`);
  const startedAt = Date.now();
  await page.getByRole("button", { name: "Luyện cùng bé" }).click();
  await expect(
    page.getByRole("heading", { name: "có", exact: true }),
  ).toBeVisible();

  // The book CTA is the only tap. The analyser stops each capture.

  await expect(page.getByText(/Hoàn thành từ này/)).toBeVisible({
    timeout: 10000,
  });
  const word1ElapsedMs = Date.now() - startedAt;

  // Automatically transitions to word #2 ("ngập ngừng") and auto-completes hands-free
  await expect(
    page.getByRole("heading", { name: "ngập ngừng", exact: true }),
  ).toBeVisible({ timeout: 10000 });
  await expect.poll(() => evaluateRequests.length, { timeout: 10000 }).toBe(2);
  await expect(page.getByText(/Hoàn thành từ này/)).toBeVisible({
    timeout: 10000,
  });
  const totalTwoWordMs = Date.now() - startedAt;

  console.info("[PW HANDSFREE TIMING]", { word1ElapsedMs, totalTwoWordMs });
  expect(evaluateRequests).toHaveLength(2);
  expect(word1ElapsedMs).toBeLessThan(6500);
  expect(totalTwoWordMs).toBeLessThan(13000);

  await page.getByRole("button", { name: "Quay về danh sách" }).click();
  await expect(page.getByText(/Đã luyện đúng 2\/2 từ/)).toBeVisible();
  await expect(page.getByText(/2\/2 từ đã đọc đúng \(100%\)/)).toBeVisible();

  await page.reload();
  await expect(page.getByText(/Đã luyện đúng 2\/2 từ/)).toBeVisible();
  await expect(page.getByText(/2\/2 từ đã đọc đúng \(100%\)/)).toBeVisible();
});

test("AUTO-DW-01: retry, ask for spelling, finish the syllable and preserve assisted progress on reload", async ({
  page,
}) => {
  const { fixtureState, wordListA } = await installDifficultWordsE2EFixture(
    page,
    {
      micMode: "synthetic",
      speechMode: "scripted",
      evaluateMode: "scripted",
    },
  );

  await page.goto(`/reports/difficult-words?childId=${ids.child}`);
  await page.getByRole("button", { name: "Luyện cùng bé" }).click();
  await expect(
    page.getByRole("heading", { name: "có", exact: true }),
  ).toBeVisible();

  // One clear mismatch allows an independent retry, without a phrase prompt.
  await expect(page.getByRole("button", { name: "Dừng ghi âm" })).toBeVisible({
    timeout: 10_000,
  });
  const microphoneTurns = () =>
    page.evaluate(() =>
      (
        window as unknown as { __dwSpeech: { count: () => number } }
      ).__dwSpeech.count(),
    );
  const firstTurn = await microphoneTurns();
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    (
      window as unknown as { __dwSpeech: { say: (t: string) => void } }
    ).__dwSpeech.say("cò");
  });
  await page.getByRole("button", { name: "Dừng ghi âm" }).click();
  await expect
    .poll(microphoneTurns, { timeout: 10_000 })
    .toBeGreaterThan(firstTurn);
  await expect(page.getByTestId("practice-phrase-prompt")).toHaveCount(0);
  expect(fixtureState.evaluateRequests).toHaveLength(1);
  expect(fixtureState.evaluateRequests[0]).toMatchObject({
    browser_transcript: "cò",
    assisted: false,
    // The original source sentence is still attached for recognition.
    context_phrase: "Bé có một bông hoa.",
  });

  // Attempt 2: ask "đánh vần giúp con" -> runs phonics steps & reopens mic
  const countBeforeAttempt2 = await page.evaluate(() =>
    (
      window as unknown as { __dwSpeech: { count: () => number } }
    ).__dwSpeech.count(),
  );
  await expect(page.getByRole("button", { name: "Dừng ghi âm" })).toBeVisible({
    timeout: 10_000,
  });
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    (
      window as unknown as { __dwSpeech: { say: (t: string) => void } }
    ).__dwSpeech.say("đánh vần giúp con");
  });
  await page.getByRole("button", { name: "Dừng ghi âm" }).click();

  // Attempt 3: partial syllable ("cờ o") -> SPELLING_STEP_ONLY (must stay on "có")
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          (
            window as unknown as { __dwSpeech: { count: () => number } }
          ).__dwSpeech.count(),
        ),
      { timeout: 10_000 },
    )
    .toBeGreaterThan(countBeforeAttempt2);
  await expect(page.getByRole("button", { name: "Dừng ghi âm" })).toBeVisible({
    timeout: 10_000,
  });
  const countBeforeAttempt3 = await page.evaluate(() =>
    (
      window as unknown as { __dwSpeech: { count: () => number } }
    ).__dwSpeech.count(),
  );
  await page.waitForTimeout(1700);
  await page.evaluate(() => {
    (
      window as unknown as { __dwSpeech: { say: (t: string) => void } }
    ).__dwSpeech.say("cờ o");
  });
  await page.getByRole("button", { name: "Dừng ghi âm" }).click();
  await expect
    .poll(microphoneTurns, { timeout: 10_000 })
    .toBeGreaterThan(countBeforeAttempt3);
  await expect(
    page.getByRole("heading", { name: "có", exact: true }),
  ).toBeVisible();
  expect(fixtureState.evaluateRequests).toHaveLength(1);
  expect(fixtureState.ttsRequests).toContain("Con thử đọc trọn tiếng nhé.");

  // A whole word after spelling is assisted, even when pronounced correctly.
  await expect(page.getByRole("button", { name: "Dừng ghi âm" })).toBeVisible({
    timeout: 10_000,
  });
  const countBeforeAttempt4 = await page.evaluate(() =>
    (
      window as unknown as { __dwSpeech: { count: () => number } }
    ).__dwSpeech.count(),
  );
  await page.waitForTimeout(1700);
  await page.evaluate(() => {
    (
      window as unknown as { __dwSpeech: { say: (t: string) => void } }
    ).__dwSpeech.say("có");
  });
  await page.getByRole("button", { name: "Dừng ghi âm" }).click();

  await expect(page.getByTestId("word-mastery-outcome")).toHaveAttribute(
    "data-mastery-outcome",
    "CORRECT_AFTER_SPELLING",
  );
  expect(fixtureState.evaluateRequests).toHaveLength(2);
  expect(fixtureState.evaluateRequests[1]).toMatchObject({
    browser_transcript: "có",
    assisted: true,
  });
  expect(wordListA[0]).toMatchObject({
    practice_correct_count: 0,
    practice_assisted_count: 1,
  });
  await expect(
    page.getByRole("heading", { name: "ngập ngừng", exact: true }),
  ).toBeVisible({ timeout: 10_000 });
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          (
            window as unknown as { __dwSpeech: { count: () => number } }
          ).__dwSpeech.count(),
        ),
      { timeout: 10_000 },
    )
    .toBeGreaterThan(countBeforeAttempt4);
  await expect(page.getByRole("button", { name: "Dừng ghi âm" })).toBeVisible({
    timeout: 10_000,
  });
  await page.waitForTimeout(1700);
  await page.evaluate(() => {
    (
      window as unknown as { __dwSpeech: { say: (t: string) => void } }
    ).__dwSpeech.say("ngập ngừng");
  });
  await page.getByRole("button", { name: "Dừng ghi âm" }).click();
  await expect(page.getByText(/Hoàn thành từ này/)).toBeVisible({
    timeout: 10_000,
  });
  expect(fixtureState.evaluateRequests).toHaveLength(3);
  expect(fixtureState.evaluateRequests[2]).toMatchObject({
    normalized_word: "ngập ngừng",
    assisted: false,
  });
  await expect(page.getByTestId("word-mastery-outcome")).toHaveAttribute(
    "data-mastery-outcome",
    "FIRST_PASS_CORRECT",
  );

  await page.getByRole("button", { name: "Quay về danh sách" }).click();
  await expect(page.getByText(/1\/2 từ đã đọc đúng \(50%\)/)).toBeVisible();
  await page.reload();
  await expect(page.getByText(/1\/2 từ đã đọc đúng \(50%\)/)).toBeVisible();
});

test("AUTO-DW-02: max attempts advances, voice 'từ tiếp theo'/'dừng luyện', offline evaluate idempotent request_id, and 100% celebration", async ({
  page,
}) => {
  const { fixtureState } = await installDifficultWordsE2EFixture(page, {
    micMode: "synthetic",
    speechMode: "scripted",
    evaluateMode: "scripted",
    failEvaluateOnce: true,
  });

  await page.goto(`/reports/difficult-words?childId=${ids.child}`);
  await page.getByRole("button", { name: "Luyện cùng bé" }).click();
  await expect(
    page.getByRole("heading", { name: "có", exact: true }),
  ).toBeVisible();

  // 1) Offline/503 on first evaluate -> retry "Lưu lại kết quả" reuses identical request_id!
  await expect(page.getByRole("button", { name: "Dừng ghi âm" })).toBeVisible({
    timeout: 10_000,
  });
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    (
      window as unknown as { __dwSpeech: { say: (t: string) => void } }
    ).__dwSpeech.say("cò");
  });
  await page.getByRole("button", { name: "Dừng ghi âm" }).click();
  await expect(
    page.getByRole("button", { name: "Lưu lại kết quả" }),
  ).toBeVisible({ timeout: 10_000 });
  const recognitionCount = () =>
    page.evaluate(() =>
      (
        window as unknown as { __dwSpeech: { count: () => number } }
      ).__dwSpeech.count(),
    );
  const beforeSave = await recognitionCount();
  const beforePrompts = fixtureState.ttsRequests.length;
  await page.getByRole("button", { name: "Lưu lại kết quả" }).click();
  await expect.poll(() => fixtureState.evaluateRequests.length).toBe(2);
  expect(fixtureState.evaluateRequests[1].request_id).toBe(
    fixtureState.evaluateRequests[0].request_id,
  );

  // Saving the previous turn cannot start another recording or audio cue.
  const resume = page.getByRole("button", { name: "Tiếp tục luyện" });
  await expect(resume).toBeVisible();
  await expect(page.getByRole("button", { name: "Dừng ghi âm" })).toHaveCount(
    0,
  );
  expect(await recognitionCount()).toBe(beforeSave);
  expect(fixtureState.ttsRequests).toHaveLength(beforePrompts);
  expect(fixtureState.evaluateRequests).toHaveLength(2);
  await resume.click();

  // 2) Voice "dừng luyện" pauses cleanly; resume & say "từ tiếp theo" -> advances to "ngập ngừng"
  await expect(page.getByRole("button", { name: "Dừng ghi âm" })).toBeVisible({
    timeout: 10_000,
  });
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    (
      window as unknown as { __dwSpeech: { say: (t: string) => void } }
    ).__dwSpeech.say("dừng luyện");
  });
  await page.getByRole("button", { name: "Dừng ghi âm" }).click();
  await expect(
    page.getByRole("button", { name: "Tiếp tục luyện" }),
  ).toBeVisible({ timeout: 10_000 });

  await page.getByRole("button", { name: "Tiếp tục luyện" }).click();
  await expect(page.getByRole("button", { name: "Dừng ghi âm" })).toBeVisible({
    timeout: 10_000,
  });
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    (
      window as unknown as { __dwSpeech: { say: (t: string) => void } }
    ).__dwSpeech.say("từ tiếp theo");
  });
  await page.getByRole("button", { name: "Dừng ghi âm" }).click();
  await expect(
    page.getByRole("heading", { name: "ngập ngừng", exact: true }),
  ).toBeVisible({ timeout: 10_000 });

  // 3) Complete "ngập ngừng" -> also go back and complete "có" -> 100% completion celebration
  await expect(page.getByRole("button", { name: "Dừng ghi âm" })).toBeVisible({
    timeout: 10_000,
  });
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    (
      window as unknown as { __dwSpeech: { say: (t: string) => void } }
    ).__dwSpeech.say("ngập ngừng");
  });
  await page.getByRole("button", { name: "Dừng ghi âm" }).click();
  await expect(page.getByText(/Hoàn thành từ này/)).toBeVisible({
    timeout: 10_000,
  });

  // Advance to remaining incomplete word "có" via CTA -> complete "có" -> triggers 100% celebration!
  await page.getByRole("button", { name: /Sang từ tiếp theo \(có\)/ }).click();
  await expect(
    page.getByRole("heading", { name: "có", exact: true }),
  ).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("button", { name: "Dừng ghi âm" })).toBeVisible({
    timeout: 10_000,
  });
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    (
      window as unknown as { __dwSpeech: { say: (t: string) => void } }
    ).__dwSpeech.say("có");
  });
  await page.getByRole("button", { name: "Dừng ghi âm" }).click();
  await expect(page.getByText(/Hoàn thành từ này/)).toBeVisible({
    timeout: 10_000,
  });
  await expect
    .poll(
      () =>
        fixtureState.ttsRequests.some((t) =>
          /hoàn thành hết tất cả các từ cần luyện/i.test(t),
        ),
      { timeout: 10_000 },
    )
    .toBe(true);
});
